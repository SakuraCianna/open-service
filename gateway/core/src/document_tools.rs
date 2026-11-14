use std::{
    path::Path,
    sync::{Arc, OnceLock},
    time::Duration,
};

use axum::{
    extract::{multipart::Field, Multipart, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    Json,
};
use serde_json::{json, Value};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Semaphore,
};

use crate::{err_resp, storage, AppState};

pub const MAX_INPUT_BYTES: u64 = 32 * 1024 * 1024;
const MAX_OUTPUT_BYTES: u64 = 64 * 1024 * 1024;
const NOTICE: &str = "保留文字和基本标题、段落、列表、表格；图片、复杂版式、页眉页脚及精细样式可能改变。Word 仅支持 DOCX；扫描 PDF 不支持 OCR。";

fn conversion_slots() -> Arc<Semaphore> {
    static SLOTS: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SLOTS.get_or_init(|| Arc::new(Semaphore::new(2))).clone()
}

fn normalize_format(value: &str) -> Option<&'static str> {
    match value.trim().to_ascii_lowercase().as_str() {
        "docx" => Some("docx"),
        "pdf" => Some("pdf"),
        "md" | "markdown" => Some("md"),
        _ => None,
    }
}

fn input_format(filename: &str) -> Result<&'static str, Response> {
    if filename.is_empty()
        || filename.contains(['/', '\\', ':', '\0'])
        || filename.chars().any(char::is_control)
        || filename.trim_end_matches([' ', '.']) != filename
    {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "文档文件名不能包含路径或控制字符",
        ));
    }
    let extension = Path::new(filename)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    normalize_format(extension).ok_or_else(|| {
        err_resp(
            StatusCode::BAD_REQUEST,
            "仅支持 DOCX、PDF 和 UTF-8 Markdown 文档",
        )
    })
}

fn output_filename(original: &str, target: &str) -> String {
    let stem = Path::new(original)
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("document");
    let stem: String = stem
        .chars()
        .filter(|character| !character.is_control() && !"/\\:<>|\"?*".contains(*character))
        .take(80)
        .collect();
    let stem = stem.trim().trim_matches('.');
    format!(
        "{}_converted.{target}",
        if stem.is_empty() { "document" } else { stem }
    )
}

async fn python_command() -> Result<Command, Response> {
    #[cfg(windows)]
    let interpreter = "tools/.venv-docs/Scripts/python.exe";
    #[cfg(not(windows))]
    let interpreter = "tools/.venv-docs/bin/python";
    let program = storage::safe_user_input(&storage::project_root(), interpreter)
        .await
        .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "项目文档转换环境未就绪"))?;
    let script = storage::safe_user_input(&storage::project_root(), "tools/document_convert.py")
        .await
        .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "文档转换器尚未安装"))?;
    let mut command = storage::scoped_command(
        program
            .to_str()
            .ok_or_else(|| err_resp(StatusCode::SERVICE_UNAVAILABLE, "文档解释器路径无效"))?,
    );
    command
        .arg("-B")
        .arg(script)
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8");
    Ok(command)
}

fn conversion_environment(command: &mut Command, job: &Path) {
    for name in [
        "TMP",
        "TEMP",
        "TMPDIR",
        "XDG_CACHE_HOME",
        "PYTHONPYCACHEPREFIX",
    ] {
        command.env(name, job);
    }
}

async fn run_converter(mut command: Command, timeout: Duration) -> Result<Value, Response> {
    let output = tokio::time::timeout(timeout, command.output())
        .await
        .map_err(|_| {
            err_resp(
                StatusCode::GATEWAY_TIMEOUT,
                "文档转换超时，请缩小文档后重试",
            )
        })?
        .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "无法启动项目文档转换环境"))?;
    let value: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "文档转换器返回无效结果"))?;
    if !output.status.success() || value.get("ok").and_then(Value::as_bool) != Some(true) {
        let message = value
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("文档转换失败，原文件已保留");
        let status = if output.status.code() == Some(3) {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::BAD_REQUEST
        };
        return Err(err_resp(status, message));
    }
    Ok(value)
}

pub async fn capabilities(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, Response> {
    state.require_service(&headers, "toolbox").await?;
    state.require_service(&headers, "drive").await?;
    let base = crate::i18n::localize_message_body(json!({
        "ok": true, "available": false, "input_formats": ["docx", "pdf", "md"],
        "output_formats": ["docx", "pdf", "md"], "max_input_bytes": MAX_INPUT_BYTES,
        "max_pdf_pages": 500, "notice": NOTICE,
        "message": "项目文档转换环境未就绪，请安装项目文档依赖。"
    }));
    let Ok(mut command) = python_command().await else {
        return Ok(Json(base));
    };
    let (_, job) = storage::create_job_dir(&state.storage_root).await?;
    conversion_environment(&mut command, &job);
    command.arg("--capabilities");
    let result = run_converter(command, Duration::from_secs(15)).await;
    let _ = fs::remove_dir_all(&job).await;
    match result {
        Ok(mut value) => {
            value["notice"] = json!(NOTICE);
            Ok(Json(crate::i18n::localize_message_body(value)))
        }
        Err(_) => Ok(Json(base)),
    }
}

async fn small_text(field: &mut Field<'_>, maximum: usize) -> Result<String, Response> {
    let mut bytes = Vec::new();
    while let Some(chunk) = field
        .chunk()
        .await
        .map_err(|_| err_resp(StatusCode::BAD_REQUEST, "表单内容不完整"))?
    {
        if bytes.len().saturating_add(chunk.len()) > maximum {
            return Err(err_resp(StatusCode::BAD_REQUEST, "文档表单字段过长"));
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes)
        .map_err(|_| err_resp(StatusCode::BAD_REQUEST, "表单字段必须使用 UTF-8"))
}

async fn copy_input(source: &Path, destination: &Path) -> Result<(), Response> {
    let metadata = fs::metadata(source)
        .await
        .map_err(|_| err_resp(StatusCode::NOT_FOUND, "网盘文档不存在"))?;
    if metadata.len() == 0 || metadata.len() > MAX_INPUT_BYTES {
        return Err(err_resp(
            StatusCode::PAYLOAD_TOO_LARGE,
            "文档为空或超过 32 MiB 限制",
        ));
    }
    let mut input = fs::File::open(source)
        .await
        .map_err(|_| err_resp(StatusCode::BAD_REQUEST, "无法读取网盘文档"))?;
    let mut output = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .await
        .map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, "无法创建任务输入文件"))?;
    let mut buffer = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let count = input
            .read(&mut buffer)
            .await
            .map_err(|_| err_resp(StatusCode::BAD_REQUEST, "读取文档失败"))?;
        if count == 0 {
            break;
        }
        total += count as u64;
        if total > MAX_INPUT_BYTES {
            return Err(err_resp(
                StatusCode::PAYLOAD_TOO_LARGE,
                "文档超过 32 MiB 限制",
            ));
        }
        output
            .write_all(&buffer[..count])
            .await
            .map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, "暂存文档失败"))?;
    }
    output
        .flush()
        .await
        .map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, "暂存文档失败"))?;
    if total == 0 {
        return Err(err_resp(StatusCode::BAD_REQUEST, "文档没有内容"));
    }
    Ok(())
}

async fn convert_in_job(
    state: &Arc<AppState>,
    headers: &HeaderMap,
    mut multipart: Multipart,
    job_id: &str,
    job: &Path,
) -> Result<Json<Value>, Response> {
    let mut uploaded: Option<(String, &'static str)> = None;
    let mut input_rel_path: Option<String> = None;
    let mut target: Option<&'static str> = None;
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|_| err_resp(StatusCode::BAD_REQUEST, "上传表单不完整"))?
    {
        match field.name().unwrap_or("") {
            "file" => {
                if uploaded.is_some() {
                    return Err(err_resp(StatusCode::BAD_REQUEST, "一次只能转换一个文档"));
                }
                let filename = field
                    .file_name()
                    .ok_or_else(|| err_resp(StatusCode::BAD_REQUEST, "上传文档缺少文件名"))?
                    .to_string();
                let format = input_format(&filename)?;
                let path = storage::ensure_safe_file(job, &format!("input.{format}")).await?;
                let mut output = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(path)
                    .await
                    .map_err(|_| {
                        err_resp(StatusCode::INTERNAL_SERVER_ERROR, "无法创建上传暂存文件")
                    })?;
                let mut total = 0u64;
                while let Some(chunk) = field
                    .chunk()
                    .await
                    .map_err(|_| err_resp(StatusCode::BAD_REQUEST, "上传中断，请重试"))?
                {
                    total += chunk.len() as u64;
                    if total > MAX_INPUT_BYTES {
                        return Err(err_resp(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "文档超过 32 MiB 限制",
                        ));
                    }
                    output.write_all(&chunk).await.map_err(|_| {
                        err_resp(StatusCode::INTERNAL_SERVER_ERROR, "写入上传文件失败")
                    })?;
                }
                if total == 0 {
                    return Err(err_resp(StatusCode::BAD_REQUEST, "上传文档没有内容"));
                }
                output
                    .flush()
                    .await
                    .map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, "保存上传文件失败"))?;
                uploaded = Some((filename, format));
            }
            "input_rel_path" => {
                if input_rel_path.is_some() {
                    return Err(err_resp(StatusCode::BAD_REQUEST, "网盘输入路径重复"));
                }
                input_rel_path = Some(small_text(&mut field, 4096).await?);
            }
            "target_format" => {
                if target.is_some() {
                    return Err(err_resp(StatusCode::BAD_REQUEST, "目标格式重复"));
                }
                let value = small_text(&mut field, 16).await?;
                target = Some(normalize_format(&value).ok_or_else(|| {
                    err_resp(
                        StatusCode::BAD_REQUEST,
                        "目标格式只支持 DOCX、PDF 和 Markdown",
                    )
                })?);
            }
            _ => return Err(err_resp(StatusCode::BAD_REQUEST, "不支持的文档表单字段")),
        }
    }
    let target = target.ok_or_else(|| err_resp(StatusCode::BAD_REQUEST, "请选择目标格式"))?;
    let (original, source_format) = match (uploaded, input_rel_path) {
        (Some(uploaded), None) => uploaded,
        (None, Some(relative)) => {
            let user = state.require_service(headers, "toolbox").await?;
            let root = state.storage_root.join("users").join(&user.storage_dir);
            let source = storage::safe_user_input(&root, relative.trim()).await?;
            let filename = source
                .file_name()
                .and_then(|value| value.to_str())
                .ok_or_else(|| err_resp(StatusCode::BAD_REQUEST, "文档名称无效"))?
                .to_string();
            let format = input_format(&filename)?;
            let destination = storage::ensure_safe_file(job, &format!("input.{format}")).await?;
            copy_input(&source, &destination).await?;
            (filename, format)
        }
        _ => {
            return Err(err_resp(
                StatusCode::BAD_REQUEST,
                "请上传一个文档，或选择个人网盘文档；两者不能同时提供",
            ))
        }
    };
    if source_format == target {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "输入和目标格式相同，无需转换",
        ));
    }
    let filename = output_filename(&original, target);
    storage::ensure_safe_file(job, &filename).await?;
    let mut command = python_command().await?;
    conversion_environment(&mut command, job);
    command
        .arg("--job-dir")
        .arg(job)
        .arg("--input")
        .arg(format!("input.{source_format}"))
        .arg("--output")
        .arg(&filename)
        .arg("--target")
        .arg(target);
    run_converter(command, Duration::from_secs(180)).await?;
    let output = storage::safe_user_input(job, &filename).await?;
    let size = fs::metadata(output)
        .await
        .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "转换产物不存在"))?
        .len();
    if size == 0 || size > MAX_OUTPUT_BYTES {
        return Err(err_resp(
            StatusCode::BAD_GATEWAY,
            "转换产物为空或超过 64 MiB 限制",
        ));
    }
    let user = state.require_service(headers, "toolbox").await?;
    state.require_service(headers, "drive").await?;
    let committed = storage::commit_staged(state, &user, job_id, &filename, "downloads").await?;
    state.record_activity(
        &user.email,
        "toolbox",
        format!("完成文档转换：{}", committed.filename),
    );
    Ok(Json(crate::i18n::localize_message_body(json!({
        "ok": true, "output_rel_path": committed.rel_path, "filename": committed.filename,
        "size": committed.size, "message": "文档转换完成，已保存至个人网盘 downloads。", "notice": NOTICE
    }))))
}

pub async fn convert(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    multipart: Multipart,
) -> Result<Json<Value>, Response> {
    state.require_service(&headers, "toolbox").await?;
    state.require_service(&headers, "drive").await?;
    let _permit = conversion_slots()
        .try_acquire_owned()
        .map_err(|_| err_resp(StatusCode::TOO_MANY_REQUESTS, "文档转换繁忙，请稍后重试"))?;
    let (job_id, job) = storage::create_job_dir(&state.storage_root).await?;
    let result = convert_in_job(&state, &headers, multipart, &job_id, &job).await;
    let _ = fs::remove_dir_all(&job).await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::DefaultBodyLimit,
        routing::{get, post},
    };
    use bytes::Bytes;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn test_lock() -> &'static tokio::sync::Mutex<()> {
        static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
    }

    #[derive(Clone)]
    struct CommitState {
        root: PathBuf,
        count: Arc<AtomicUsize>,
    }

    async fn test_commit(
        State(state): State<CommitState>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        assert!(headers.contains_key("X-Auth-Storage-Dir"));
        assert_eq!(body["target_dir"], "downloads");
        let path = storage::safe_user_input(&state.root, body["staged_rel_path"].as_str().unwrap())
            .await
            .unwrap();
        let size = fs::metadata(path).await.unwrap().len();
        assert!(size > 0);
        state.count.fetch_add(1, Ordering::SeqCst);
        let filename = body["filename"].as_str().unwrap();
        let extension = Path::new(filename).extension().unwrap().to_str().unwrap();
        let stem = Path::new(filename).file_stem().unwrap().to_str().unwrap();
        let filename = format!("{stem}(1).{extension}");
        Json(
            json!({"ok":true,"filename":filename,"rel_path":format!("downloads/{filename}"),"size":size}),
        )
    }

    async fn servers() -> (
        Arc<AppState>,
        HeaderMap,
        String,
        Arc<AtomicUsize>,
        Vec<tokio::task::JoinHandle<()>>,
    ) {
        let mut state = crate::tests::test_state().await;
        let count = Arc::new(AtomicUsize::new(0));
        let drive_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        Arc::get_mut(&mut state).unwrap().drive_internal_url =
            format!("http://{}", drive_listener.local_addr().unwrap());
        let drive = axum::Router::new()
            .route("/api/drive/internal/commit", post(test_commit))
            .with_state(CommitState {
                root: state.storage_root.clone(),
                count: count.clone(),
            });
        let drive_task = tokio::spawn(async move {
            axum::serve(drive_listener, drive).await.unwrap();
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let router = axum::Router::new()
            .route(
                "/api/toolbox/documents",
                post(convert).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
            )
            .route("/api/toolbox/documents/capabilities", get(capabilities))
            .with_state(state.clone());
        let task = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let headers = crate::tests::authenticated_headers(&state).await;
        (state, headers, url, count, vec![drive_task, task])
    }

    fn multipart(fields: &[(&str, &str)], file: Option<(&str, &[u8])>) -> Vec<u8> {
        let mut body = Vec::new();
        for (name, value) in fields {
            body.extend_from_slice(format!("--document-test\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").as_bytes());
        }
        if let Some((filename, bytes)) = file {
            body.extend_from_slice(format!("--document-test\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes());
            body.extend_from_slice(bytes);
            body.extend_from_slice(b"\r\n");
        }
        body.extend_from_slice(b"--document-test--\r\n");
        body
    }

    async fn cleanup(state: Arc<AppState>, tasks: Vec<tokio::task::JoinHandle<()>>) {
        for task in tasks {
            task.abort();
        }
        if let Ok(mut entries) = fs::read_dir(state.storage_root.join("jobs_tmp")).await {
            assert!(
                entries.next_entry().await.unwrap().is_none(),
                "document jobs must be cleaned"
            );
        }
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn multipart_conversion_runs_python_and_returns_actual_drive_filename() {
        let _guard = test_lock().lock().await;
        let (state, headers, url, count, tasks) = servers().await;
        let client = reqwest::Client::new();
        let capabilities: Value = client
            .get(format!("{url}/api/toolbox/documents/capabilities"))
            .headers(headers.clone())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(capabilities["available"], true);
        assert_eq!(capabilities["max_input_bytes"], MAX_INPUT_BYTES);
        let body = multipart(
            &[("target_format", "docx")],
            Some((
                "中文文档.md",
                "# 中文标题\n\n文档正文。\n\n|列名|内容|\n|---|---|\n|中文|表格|\n".as_bytes(),
            )),
        );
        let response = client
            .post(format!("{url}/api/toolbox/documents"))
            .headers(headers)
            .header(
                "Content-Type",
                "multipart/form-data; boundary=document-test",
            )
            .body(body)
            .send()
            .await
            .unwrap();
        let status = response.status();
        let result: Value = response.json().await.unwrap();
        assert_eq!(status, reqwest::StatusCode::OK, "{result}");
        assert_eq!(
            result["output_rel_path"],
            "downloads/中文文档_converted(1).docx"
        );
        assert!(result["size"].as_u64().unwrap() > 0);
        assert_eq!(count.load(Ordering::SeqCst), 1);
        cleanup(state, tasks).await;
    }

    #[tokio::test]
    async fn personal_drive_input_is_staged_and_original_is_preserved() {
        let _guard = test_lock().lock().await;
        let (state, headers, url, count, tasks) = servers().await;
        let user = state.authenticate(&headers).await.unwrap();
        let root = state.storage_root.join("users").join(user.storage_dir);
        let original = storage::ensure_safe_file(&root, "notes.md").await.unwrap();
        let content = "# 网盘文档\n\n保留原文件。\n";
        fs::write(&original, content).await.unwrap();
        let body = multipart(
            &[("target_format", "pdf"), ("input_rel_path", "notes.md")],
            None,
        );
        let response = reqwest::Client::new()
            .post(format!("{url}/api/toolbox/documents"))
            .headers(headers)
            .header(
                "Content-Type",
                "multipart/form-data; boundary=document-test",
            )
            .body(body)
            .send()
            .await
            .unwrap();
        let status = response.status();
        let result: Value = response.json().await.unwrap();
        assert_eq!(status, reqwest::StatusCode::OK, "{result}");
        assert_eq!(result["filename"], "notes_converted(1).pdf");
        assert_eq!(fs::read_to_string(original).await.unwrap(), content);
        assert_eq!(count.load(Ordering::SeqCst), 1);
        cleanup(state, tasks).await;
    }

    #[tokio::test]
    async fn invalid_documents_paths_and_ambiguous_inputs_never_commit() {
        let _guard = test_lock().lock().await;
        let (state, headers, url, count, tasks) = servers().await;
        let client = reqwest::Client::new();
        let cases = [
            multipart(
                &[("target_format", "pdf")],
                Some(("broken.docx", b"not a zip")),
            ),
            multipart(
                &[("target_format", "pdf")],
                Some(("../outside.md", b"text")),
            ),
            multipart(
                &[
                    ("target_format", "pdf"),
                    ("input_rel_path", "C:/private.md"),
                ],
                None,
            ),
            multipart(
                &[
                    ("target_format", "pdf"),
                    ("input_rel_path", "../private.md"),
                ],
                None,
            ),
            multipart(
                &[("target_format", "pdf"), ("input_rel_path", "notes.md")],
                Some(("notes.md", b"text")),
            ),
            multipart(&[("target_format", "md")], Some(("notes.md", b"text"))),
        ];
        for body in cases {
            let response = client
                .post(format!("{url}/api/toolbox/documents"))
                .headers(headers.clone())
                .header(
                    "Content-Type",
                    "multipart/form-data; boundary=document-test",
                )
                .body(body)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);
            assert!(response.json::<Value>().await.unwrap()["error"].is_string());
        }
        assert_eq!(count.load(Ordering::SeqCst), 0);
        cleanup(state, tasks).await;
    }

    #[tokio::test]
    async fn upload_size_limit_is_enforced_while_streaming() {
        let _guard = test_lock().lock().await;
        let (state, headers, url, count, tasks) = servers().await;
        let mut chunks = vec![Ok::<Bytes, std::io::Error>(Bytes::from_static(b"--document-test\r\nContent-Disposition: form-data; name=\"target_format\"\r\n\r\npdf\r\n--document-test\r\nContent-Disposition: form-data; name=\"file\"; filename=\"large.md\"\r\n\r\n"))];
        let chunk = Bytes::from(vec![b'x'; 64 * 1024]);
        chunks.extend((0..(MAX_INPUT_BYTES / (64 * 1024) + 1)).map(|_| Ok(chunk.clone())));
        chunks.push(Ok(Bytes::from_static(b"\r\n--document-test--\r\n")));
        let response = reqwest::Client::new()
            .post(format!("{url}/api/toolbox/documents"))
            .headers(headers)
            .header(
                "Content-Type",
                "multipart/form-data; boundary=document-test",
            )
            .body(reqwest::Body::wrap_stream(futures_util::stream::iter(
                chunks,
            )))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(count.load(Ordering::SeqCst), 0);
        cleanup(state, tasks).await;
    }
}
