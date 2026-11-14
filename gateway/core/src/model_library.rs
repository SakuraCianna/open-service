use crate::{err_resp, AppState};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Response,
    Json,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::SystemTime,
};
use tokio::{fs, io::AsyncReadExt};

#[derive(Clone, Debug, Serialize)]
pub struct ModelEntry {
    pub name: String,
    pub rel_path: String,
    pub scope: String,
    pub size: u64,
    pub modified_at: u64,
    pub model_id: String,
    pub origin: String,
    pub published: bool,
    pub can_publish: bool,
}

#[derive(Deserialize, Serialize)]
struct Publication {
    owner: String,
    source: String,
    sha256: String,
}

pub async fn file_hash(path: &Path) -> Result<String, std::io::Error> {
    let mut file = fs::File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

async fn model_files(root: &Path) -> Vec<PathBuf> {
    if !root.exists() || crate::storage::ensure_safe_dir(root, "").await.is_err() {
        return Vec::new();
    }
    let mut stack = vec![root.to_path_buf()];
    let mut files = Vec::new();
    while let Some(dir) = stack.pop() {
        let Ok(mut entries) = fs::read_dir(&dir).await else {
            continue;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let Ok(meta) = fs::symlink_metadata(entry.path()).await else {
                continue;
            };
            if is_link(&meta) {
                continue;
            }
            if meta.is_dir() {
                stack.push(entry.path());
            } else if meta.is_file()
                && entry
                    .path()
                    .extension()
                    .and_then(|x| x.to_str())
                    .is_some_and(|ext| {
                        matches!(
                            ext.to_ascii_lowercase().as_str(),
                            "pth" | "index" | "onnx" | "pt" | "safetensors"
                        )
                    })
            {
                files.push(entry.path());
            }
        }
    }
    files.sort();
    files
}

fn is_link(metadata: &std::fs::Metadata) -> bool {
    let mut redirected = metadata.file_type().is_symlink();
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        redirected |= metadata.file_attributes() & 0x400 != 0;
    }
    redirected
}

async fn cached_hash(path: &Path, metadata: &std::fs::Metadata) -> Option<String> {
    static CACHE: OnceLock<dashmap::DashMap<PathBuf, (u64, SystemTime, String)>> = OnceLock::new();
    let cache = CACHE.get_or_init(dashmap::DashMap::new);
    let modified = metadata.modified().ok()?;
    if let Some(entry) = cache.get(path) {
        if entry.0 == metadata.len() && entry.1 == modified {
            return Some(entry.2.clone());
        }
    }
    let hash = file_hash(path).await.ok()?;
    cache.insert(path.to_path_buf(), (metadata.len(), modified, hash.clone()));
    Some(hash)
}

async fn origins(user_root: &Path) -> HashMap<String, String> {
    let Ok(path) =
        crate::storage::ensure_safe_file(user_root, "applio/.downloaded_models.json").await
    else {
        return HashMap::new();
    };
    if fs::metadata(&path)
        .await
        .map(|m| m.len() > 1024 * 1024)
        .unwrap_or(false)
    {
        return HashMap::new();
    }
    fs::read(path)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub async fn scan(storage_root: &Path, storage_dir: &str) -> Vec<ModelEntry> {
    let user_root = storage_root.join("users").join(storage_dir);
    if crate::storage::ensure_safe_dir(&user_root, "")
        .await
        .is_err()
    {
        return Vec::new();
    }
    let origins = origins(&user_root).await;
    let public_root = storage_root.join("public");
    let mut result = Vec::new();
    for (root, scope, base) in [
        (
            user_root.join("applio/models"),
            "personal",
            user_root.clone(),
        ),
        (
            public_root.join("applio_models"),
            "public",
            public_root.clone(),
        ),
    ] {
        for file in model_files(&root).await {
            let Ok(meta) = fs::metadata(&file).await else {
                continue;
            };
            let Ok(relative) = file.strip_prefix(&base) else {
                continue;
            };
            let rel_path = relative.to_string_lossy().replace('\\', "/");
            let model_id = hex::encode(Sha256::digest(format!("{storage_dir}:{scope}:{rel_path}")))
                [..24]
                .to_string();
            let expected = origins.get(&rel_path);
            let downloaded = if scope == "personal" {
                match expected {
                    Some(hash) => cached_hash(&file, &meta).await.as_ref() == Some(hash),
                    None => false,
                }
            } else {
                true
            };
            let published = scope == "public"
                || crate::storage::safe_user_input(
                    &public_root,
                    &format!("applio_models/{storage_dir}/{model_id}/publication.json"),
                )
                .await
                .is_ok();
            result.push(ModelEntry {
                name: file
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into(),
                rel_path,
                scope: scope.into(),
                size: meta.len(),
                modified_at: meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|t| t.as_secs())
                    .unwrap_or(0),
                model_id,
                origin: if downloaded { "downloaded" } else { "private" }.into(),
                published,
                can_publish: scope == "personal" && downloaded,
            });
        }
    }
    result
}

#[derive(Deserialize)]
pub struct PublishRequest {
    rel_path: String,
}

pub async fn publish(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<PublishRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.require_service(&headers, "applio").await?;
    let _guard = state.service_lifecycle_lock.lock().await;
    let entry = scan(&state.storage_root, &user.storage_dir)
        .await
        .into_iter()
        .find(|e| e.scope == "personal" && e.rel_path == req.rel_path)
        .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "模型不存在"))?;
    if !entry.can_publish {
        return Err(err_resp(
            StatusCode::FORBIDDEN,
            "仅已记录来源的下载模型可以公开，训练模型保持私有",
        ));
    }
    let user_root = state.storage_root.join("users").join(&user.storage_dir);
    let source = crate::storage::safe_user_input(&user_root, &entry.rel_path).await?;
    let expected = origins(&user_root)
        .await
        .remove(&entry.rel_path)
        .ok_or_else(|| err_resp(StatusCode::FORBIDDEN, "模型来源记录不存在"))?;
    if file_hash(&source).await.ok().as_ref() != Some(&expected) {
        return Err(err_resp(
            StatusCode::CONFLICT,
            "模型内容已变化，训练或替换后的模型保持私有",
        ));
    }
    let root = crate::storage::ensure_safe_dir(
        &state.storage_root,
        &format!(
            "public/applio_models/{}/{}",
            user.storage_dir, entry.model_id
        ),
    )
    .await?;
    let destination = crate::storage::ensure_safe_file(&root, &entry.name).await?;
    let manifest = crate::storage::ensure_safe_file(&root, "publication.json").await?;
    if destination.exists() {
        return Err(err_resp(
            StatusCode::CONFLICT,
            "模型已经公开，请先撤回再重新发布",
        ));
    }
    let (_job_id, job_dir) = crate::storage::create_job_dir(&state.storage_root).await?;
    let staged = job_dir.join(&entry.name);
    fs::copy(&source, &staged)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if file_hash(&staged).await.ok().as_ref() != Some(&expected) {
        let _ = fs::remove_dir_all(&job_dir).await;
        return Err(err_resp(
            StatusCode::CONFLICT,
            "模型正在变化，请待下载或训练结束后重试",
        ));
    }
    fs::hard_link(&staged, &destination)
        .await
        .map_err(|e| err_resp(StatusCode::CONFLICT, format!("无法发布模型：{e}")))?;
    let publication = Publication {
        owner: user.email,
        source: entry.rel_path,
        sha256: expected,
    };
    fs::write(manifest, serde_json::to_vec(&publication).unwrap())
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let _ = fs::remove_dir_all(&job_dir).await;
    Ok(Json(
        crate::i18n::localize_message_body(serde_json::json!({"ok":true,"message":"模型已加入公共模型库，其他用户只读使用"})),
    ))
}

#[derive(Deserialize)]
pub struct UnpublishRequest {
    model_id: String,
}

pub async fn unpublish(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<UnpublishRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.require_service(&headers, "applio").await?;
    if req.model_id.len() != 24 || !req.model_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(err_resp(StatusCode::BAD_REQUEST, "模型标识无效"));
    }
    let _guard = state.service_lifecycle_lock.lock().await;
    let root = crate::storage::ensure_safe_dir(
        &state.storage_root,
        &format!("public/applio_models/{}/{}", user.storage_dir, req.model_id),
    )
    .await?;
    let manifest = crate::storage::safe_user_input(&root, "publication.json").await?;
    let bytes = fs::read(manifest)
        .await
        .map_err(|_| err_resp(StatusCode::NOT_FOUND, "公开模型不存在"))?;
    let publication: Publication = serde_json::from_slice(&bytes)
        .map_err(|_| err_resp(StatusCode::CONFLICT, "模型记录无效"))?;
    if publication.owner != user.email {
        return Err(err_resp(StatusCode::FORBIDDEN, "仅模型发布者可以撤回"));
    }
    // root 由已验证的用户目录和24位十六进制标识组成，严格位于公共模型库内。
    fs::remove_dir_all(&root)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(
        crate::i18n::localize_message_body(serde_json::json!({"ok":true,"message":"已撤回公开，个人模型保留"})),
    ))
}

#[derive(Deserialize)]
pub struct DownloadRequest {
    url: String,
}

fn checked_download_container(inspection: &str, storage_dir: &str) -> Result<String, Response> {
    let fields: Vec<_> = inspection.trim().split('|').collect();
    if fields.len() != 4
        || fields[0].len() != 64
        || !fields[0].bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(err_resp(StatusCode::BAD_GATEWAY, "无法确认模型下载容器"));
    }
    if fields[1] != "true" || fields[2] != storage_dir {
        return Err(err_resp(
            StatusCode::FORBIDDEN,
            "模型下载容器不属于当前工作区",
        ));
    }
    if fields[3] != "true" {
        return Err(err_resp(
            StatusCode::CONFLICT,
            "工坊尚未就绪，请等待启动完成",
        ));
    }
    Ok(fields[0].to_owned())
}

async fn owned_download_container(
    state: &AppState,
    user: &crate::SessionUser,
) -> Result<String, Response> {
    crate::applio::authorize(state, user).await?;
    let owner: Option<String> = sqlx::query_scalar(
        "SELECT occupied_by_email FROM managed_services WHERE service_id='applio'",
    )
    .fetch_one(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if owner.as_deref() != Some(&user.email) {
        return Err(err_resp(
            StatusCode::FORBIDDEN,
            "请在自己的独占工作区中下载模型",
        ));
    }
    let output = tokio::time::timeout(std::time::Duration::from_secs(10),
        crate::storage::scoped_command("docker").args(["inspect", "--format",
            "{{.Id}}|{{index .Config.Labels \"open-service.managed\"}}|{{index .Config.Labels \"open-service.user\"}}|{{.State.Running}}",
            "open-service-applio"]).output()).await
        .map_err(|_| err_resp(StatusCode::GATEWAY_TIMEOUT, "查询工坊状态超时"))?
        .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "无法查询工坊状态"))?;
    if !output.status.success() {
        return Err(err_resp(
            StatusCode::CONFLICT,
            "工坊尚未就绪，请等待启动完成",
        ));
    }
    checked_download_container(&String::from_utf8_lossy(&output.stdout), &user.storage_dir)
}

pub async fn download(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<DownloadRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let _ = state.require_service(&headers, "applio").await?;
    let guard = state.service_lifecycle_lock.lock().await;
    let user = state.require_service(&headers, "applio").await?;
    let url = reqwest::Url::parse(req.url.trim())
        .map_err(|_| err_resp(StatusCode::BAD_REQUEST, "模型链接无效"))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "请提供 Applio 支持的 HTTP 或 HTTPS 模型下载链接",
        ));
    }
    let container_id = owned_download_container(&state, &user).await?;
    // Bind the job to the immutable container ID before releasing the lifecycle lock.
    // A later workspace with the same container name must never receive this download.
    drop(guard);
    let mut command = crate::storage::scoped_command("docker");
    command
        .args([
            "exec",
            &container_id,
            "python",
            "/app/open_service_bootstrap.py",
            "--download",
            url.as_str(),
        ])
        .kill_on_drop(true);
    let out = tokio::time::timeout(std::time::Duration::from_secs(1800), command.output())
        .await
        .map_err(|_| err_resp(StatusCode::GATEWAY_TIMEOUT, "模型下载超时"))?
        .map_err(|e| {
            err_resp(
                StatusCode::BAD_GATEWAY,
                format!("无法调用 Applio 模型下载器：{e}"),
            )
        })?;
    if !out.status.success() {
        return Err(err_resp(
            StatusCode::BAD_GATEWAY,
            "模型下载中断或失败，请检查工坊状态和容器日志",
        ));
    }
    let _guard = state.service_lifecycle_lock.lock().await;
    let current = state.require_service(&headers, "applio").await?;
    if owned_download_container(&state, &current).await? != container_id {
        return Err(err_resp(
            StatusCode::CONFLICT,
            "工坊已切换，已下载文件保留在原工作区",
        ));
    }
    Ok(Json(
        crate::i18n::localize_message_body(serde_json::json!({"ok":true,"message":"模型已下载到个人工作区，可在模型库中主动设为公开"})),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn model_download_requires_a_running_owned_container_and_binds_its_id() {
        let id = "a".repeat(64);
        assert_eq!(
            checked_download_container(&format!("{id}|true|friend|true\n"), "friend").unwrap(),
            id
        );
        for fields in [
            format!("{id}|true|other|true"),
            format!("{id}|false|friend|true"),
            format!("{id}|true|friend|false"),
            "open-service-applio|true|friend|true".into(),
        ] {
            assert!(checked_download_container(&fields, "friend").is_err());
        }
    }
    #[tokio::test]
    async fn training_and_untracked_files_are_private() {
        let state = crate::tests::test_state().await;
        let folder = state.storage_root.join("users/test/applio/models/voice");
        fs::create_dir_all(&folder).await.unwrap();
        fs::write(folder.join("voice.pth"), b"private trained weights")
            .await
            .unwrap();
        let files = scan(&state.storage_root, "test").await;
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].origin, "private");
        assert!(!files[0].can_publish);
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }
    #[tokio::test]
    async fn changing_downloaded_model_makes_it_private() {
        let state = crate::tests::test_state().await;
        let root = state.storage_root.join("users/test/applio");
        fs::create_dir_all(root.join("models")).await.unwrap();
        let file = root.join("models/download.pth");
        fs::write(&file, b"download").await.unwrap();
        let origins = HashMap::from([(
            "applio/models/download.pth",
            file_hash(&file).await.unwrap(),
        )]);
        fs::write(
            root.join(".downloaded_models.json"),
            serde_json::to_vec(&origins).unwrap(),
        )
        .await
        .unwrap();
        assert!(scan(&state.storage_root, "test").await[0].can_publish);
        fs::write(&file, b"trained replacement").await.unwrap();
        assert!(!scan(&state.storage_root, "test").await[0].can_publish);
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn only_verified_downloads_can_be_published_and_retracted() {
        let state = crate::tests::test_state().await;
        let headers = crate::tests::authenticated_headers(&state).await;
        let user = state.authenticate(&headers).await.unwrap();
        let user_root = state.storage_root.join("users").join(&user.storage_dir);
        let relative = "applio/models/downloaded.pth";
        let source = user_root.join(relative);
        fs::write(&source, b"downloaded weights").await.unwrap();
        let records = HashMap::from([(relative, file_hash(&source).await.unwrap())]);
        fs::write(
            user_root.join("applio/.downloaded_models.json"),
            serde_json::to_vec(&records).unwrap(),
        )
        .await
        .unwrap();
        let _ = publish(
            State(state.clone()),
            headers.clone(),
            Json(PublishRequest {
                rel_path: relative.into(),
            }),
        )
        .await
        .unwrap();
        let entries = scan(&state.storage_root, &user.storage_dir).await;
        assert!(entries
            .iter()
            .any(|e| e.scope == "public" && e.name == "downloaded.pth"));
        let own = entries
            .iter()
            .find(|e| e.scope == "personal" && e.rel_path == relative)
            .unwrap();
        assert!(own.published);
        let _ = unpublish(
            State(state.clone()),
            headers.clone(),
            Json(UnpublishRequest {
                model_id: own.model_id.clone(),
            }),
        )
        .await
        .unwrap();
        assert!(source.is_file());
        assert!(!scan(&state.storage_root, &user.storage_dir)
            .await
            .iter()
            .any(|e| e.scope == "public"));
        fs::write(&source, b"private trained replacement")
            .await
            .unwrap();
        assert_eq!(
            publish(
                State(state.clone()),
                headers,
                Json(PublishRequest {
                    rel_path: relative.into()
                })
            )
            .await
            .unwrap_err()
            .status(),
            StatusCode::FORBIDDEN
        );
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }
}
