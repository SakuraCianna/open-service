use std::{sync::Arc, time::Duration};

use axum::{extract::State, http::{HeaderMap, StatusCode}, response::Response, Json};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::json;
use tokio::{fs, io::AsyncWriteExt};

use crate::{err_resp, storage, toolbox_proxy, AppState};

const MAX_RESULT_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Deserialize)]
pub struct SaveRequest {
    job_id: i64,
    file_id: i64,
}

#[derive(Deserialize)]
struct FileMeta {
    job_id: i64,
    file_id: i64,
    filename: String,
    size: u64,
}

fn valid_filename(name: &str) -> bool {
    !name.is_empty() && name.len() <= 255 && !matches!(name, "." | "..")
        && !name.contains(['/', '\\', ':', '\0']) && !name.chars().any(char::is_control)
}

pub async fn save(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(request): Json<SaveRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.require_service(&headers, "toolbox").await?;
    state.require_service(&headers, "drive").await?;
    toolbox_proxy::check_origin(&state, &headers)?;
    if request.job_id <= 0 || request.file_id <= 0 {
        return Err(err_resp(StatusCode::BAD_REQUEST, "转换任务或文件编号无效"));
    }
    let client = toolbox_proxy::client();
    let file_url = format!("{}{}/api/jobs/{}/files/{}", state.convertx_internal_url.trim_end_matches('/'),
        toolbox_proxy::CONVERT_PREFIX, request.job_id, request.file_id);
    let response = toolbox_proxy::trusted_request(&client, reqwest::Method::GET, &file_url, &user)
        .timeout(Duration::from_secs(10)).send().await
        .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "无法读取转换结果，请重试"))?;
    if !response.status().is_success() {
        return Err(err_resp(StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
            "转换结果不存在或不属于当前账号"));
    }
    let metadata: FileMeta = response.json().await
        .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "转换结果信息无效"))?;
    if metadata.job_id != request.job_id || metadata.file_id != request.file_id
        || !valid_filename(&metadata.filename) || metadata.size == 0 || metadata.size > MAX_RESULT_BYTES {
        return Err(err_resp(StatusCode::BAD_GATEWAY, "转换结果的文件名或大小无效"));
    }
    let response = toolbox_proxy::trusted_request(&client, reqwest::Method::GET, &format!("{file_url}/download"), &user)
        .timeout(Duration::from_secs(120)).send().await
        .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "无法获取转换文件，请重试"))?;
    if !response.status().is_success() || response.content_length().is_some_and(|size| size != metadata.size) {
        return Err(err_resp(StatusCode::BAD_GATEWAY, "转换文件大小或状态不符"));
    }
    let (job_id, job_dir) = storage::create_job_dir(&state.storage_root).await?;
    let result = async {
        let output = storage::ensure_safe_file(&job_dir, &metadata.filename).await?;
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&output).await
            .map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, "无法暂存转换文件"))?;
        let mut stream = response.bytes_stream();
        let mut written = 0u64;
        while let Some(block) = stream.next().await {
            let block = block.map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "转换文件传输中断，请重试"))?;
            written = written.checked_add(block.len() as u64)
                .filter(|size| *size <= metadata.size && *size <= MAX_RESULT_BYTES)
                .ok_or_else(|| err_resp(StatusCode::BAD_GATEWAY, "转换文件超过声明大小"))?;
            file.write_all(&block).await
                .map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, "无法写入转换文件"))?;
        }
        file.flush().await.map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, "无法完成暂存文件"))?;
        drop(file);
        if written != metadata.size { return Err(err_resp(StatusCode::BAD_GATEWAY, "转换文件不完整，请重试")); }
        let current = state.require_service(&headers, "toolbox").await?;
        state.require_service(&headers, "drive").await?;
        let committed = storage::commit_staged(&state, &current, &job_id, &metadata.filename, "downloads").await?;
        Ok(Json(crate::i18n::localize_message_body(json!({"ok":true,"filename":committed.filename,"rel_path":committed.rel_path,
            "size":committed.size,"message":"已保存到网盘"}))))
    }.await;
    let _ = fs::remove_dir_all(&job_dir).await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, extract::Request, routing::post, Router};

    async fn server(router: Router) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        (base, task)
    }

    async fn worker(State(expected): State<(String, String)>, headers: HeaderMap, request: Request) -> Response {
        use axum::response::IntoResponse;
        assert_eq!(headers["x-open-service-user-id"], expected.0);
        assert_eq!(headers["x-open-service-storage-dir"], expected.1);
        assert!(!headers.contains_key("authorization"));
        let path = request.uri().path();
        if path.ends_with("/download") { return Body::from("converted").into_response(); }
        let id = path.rsplit('/').next().unwrap();
        Json(json!({"job_id":1,"file_id":id.parse::<i64>().unwrap(),
            "filename":if id=="3" { "../escape.pdf" } else { "中文.pdf" },
            "size":if id=="4" { 10 } else { 9 }})).into_response()
    }

    async fn drive(State(root): State<std::path::PathBuf>, Json(body): Json<serde_json::Value>) -> Json<serde_json::Value> {
        assert_eq!(body["filename"], "中文.pdf");
        assert_eq!(body["target_dir"], "downloads");
        let source = root.join(body["staged_rel_path"].as_str().unwrap());
        assert_eq!(fs::read(source).await.unwrap(), b"converted");
        Json(json!({"filename":"中文(1).pdf","rel_path":"downloads/中文(1).pdf","size":9}))
    }

    #[tokio::test]
    async fn conversion_save_respects_the_drive_switch_for_friends() {
        let state = crate::tests::test_state().await;
        let headers = crate::tests::authenticated_headers(&state).await;
        let user = state.authenticate(&headers).await.unwrap();
        sqlx::query("UPDATE users SET role='user' WHERE id=?")
            .bind(user.id).execute(&state.db).await.unwrap();
        sqlx::query("UPDATE managed_services SET enabled=0 WHERE service_id='drive'")
            .execute(&state.db).await.unwrap();
        let response = save(State(state.clone()), headers, Json(SaveRequest {job_id:1,file_id:2}))
            .await.unwrap_err();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn conversion_save_streams_through_drive_and_rejects_bad_metadata_and_partial_files() {
        let mut state = crate::tests::test_state().await;
        let headers = crate::tests::authenticated_headers(&state).await;
        let user = state.authenticate(&headers).await.unwrap();
        let (worker_url, worker_task) = server(Router::new().fallback(worker)
            .with_state((user.id.to_string(), user.storage_dir))).await;
        let (drive_url, drive_task) = server(Router::new()
            .route("/api/drive/internal/commit", post(drive)).with_state(state.storage_root.clone())).await;
        Arc::get_mut(&mut state).unwrap().convertx_internal_url = worker_url;
        Arc::get_mut(&mut state).unwrap().drive_internal_url = drive_url;
        let result = save(State(state.clone()), headers.clone(), Json(SaveRequest {job_id:1,file_id:2})).await.unwrap();
        assert_eq!(result.0["rel_path"], "downloads/中文(1).pdf");
        assert_eq!(result.0["size"], 9);
        for file_id in [3,4] {
            let result = save(State(state.clone()), headers.clone(), Json(SaveRequest {job_id:1,file_id})).await.unwrap_err();
            assert_eq!(result.status(), StatusCode::BAD_GATEWAY);
        }
        assert!(fs::read_dir(state.storage_root.join("jobs_tmp")).await.unwrap().next_entry().await.unwrap().is_none());
        assert!(!state.storage_root.join("jobs_tmp/escape.pdf").exists());
        let result = save(State(state.clone()), HeaderMap::new(), Json(SaveRequest {job_id:1,file_id:2})).await.unwrap_err();
        assert_eq!(result.status(), StatusCode::UNAUTHORIZED);
        let result = save(State(state.clone()), headers, Json(SaveRequest {job_id:-1,file_id:2})).await.unwrap_err();
        assert_eq!(result.status(), StatusCode::BAD_REQUEST);
        worker_task.abort(); drive_task.abort();
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }
}
