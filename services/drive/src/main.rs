use axum::{
    body::Body,
    extract::{Path as AxumPath, Query, Request, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Json, Router,
};
use futures_util::StreamExt;
use rand::{distributions::Alphanumeric, Rng};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{sqlite::SqlitePoolOptions, Row, SqlitePool};
use std::{
    io::SeekFrom,
    net::SocketAddr,
    path::{Component, Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::{
    fs::{self, File},
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
};
use tokio_util::io::ReaderStream;
use tower_http::cors::CorsLayer;
use tracing::{error, info};

const STREAM_BUF_SIZE: usize = 64 * 1024; // 64KB 固定流式缓冲区，彻底防止大文件 OOM

#[derive(Clone)]
struct DriveState {
    db: SqlitePool,
    storage_root: PathBuf,
    chunks_dir: PathBuf,
    chunk_size: u64,
    max_share_days: u64,
    core_internal_url: String,
    http_client: reqwest::Client,
}

#[derive(Debug, Clone)]
struct AuthUser {
    email: String,
    role: String,
    storage_dir: String,
    quota_gb: u64,
}

#[derive(Serialize)]
struct ApiError {
    error: String,
}

fn err_resp(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(ApiError { error: msg.into() })).into_response()
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn extract_auth_user(headers: &HeaderMap) -> Result<AuthUser, Response> {
    let email = headers
        .get("x-auth-email")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err_resp(StatusCode::UNAUTHORIZED, "未登录或网关凭证缺失"))?;

    let role = headers
        .get("x-auth-role")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("user")
        .to_string();

    let storage_dir = headers
        .get("x-auth-storage-dir")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| sanitize_email_to_dir(&email));

    let quota_gb = headers
        .get("x-auth-quota-gb")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(50);

    Ok(AuthUser {
        email,
        role,
        storage_dir,
        quota_gb,
    })
}

fn sanitize_email_to_dir(email: &str) -> String {
    email
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect()
}

/// 严格校验相对路径，禁止任何 `..` 或根路径穿越
fn sanitize_rel_path(raw: &str) -> Result<PathBuf, Response> {
    let trimmed = raw.trim().trim_start_matches(['/', '\\']);
    if trimmed.is_empty() {
        return Ok(PathBuf::new());
    }
    let path = Path::new(trimmed);
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(part) => {
                let s = part.to_string_lossy();
                if s.contains('\0') {
                    return Err(err_resp(StatusCode::BAD_REQUEST, "非法路径字符"));
                }
                clean.push(part);
            }
            Component::CurDir => {}
            _ => {
                return Err(err_resp(
                    StatusCode::BAD_REQUEST,
                    "禁止跨目录访问或路径穿越",
                ))
            }
        }
    }
    Ok(clean)
}

impl DriveState {
    async fn resolve_scope_root(
        &self,
        user: &AuthUser,
        scope: &str,
        write_access: bool,
    ) -> Result<PathBuf, Response> {
        match scope {
            "public" => {
                if write_access && user.role != "admin" {
                    return Err(err_resp(
                        StatusCode::FORBIDDEN,
                        "公共资源区仅管理员可上传或修改，好友仅可浏览与下载",
                    ));
                }
                let root = self.storage_root.join("public");
                fs::create_dir_all(&root).await.map_err(|e| {
                    err_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("创建公共目录失败: {e}"),
                    )
                })?;
                Ok(root)
            }
            _ => {
                let root = self.storage_root.join("users").join(&user.storage_dir);
                fs::create_dir_all(&root).await.map_err(|e| {
                    err_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("创建用户隔离目录失败: {e}"),
                    )
                })?;
                // 确保 Applio 预留联动目录也初始化好
                let _ = fs::create_dir_all(root.join("applio").join("audios")).await;
                let _ = fs::create_dir_all(root.join("applio").join("models")).await;
                let _ = fs::create_dir_all(root.join("applio").join("outputs")).await;
                Ok(root)
            }
        }
    }

    /// 向主服务上报当前用户的实时活动状态（用于管理员面板展示“谁在干什么”）
    fn report_activity(&self, email: &str, task_desc: String) {
        let client = self.http_client.clone();
        let url = format!("{}/internal/activity", self.core_internal_url);
        let email = email.to_string();
        tokio::spawn(async move {
            let _ = client
                .post(&url)
                .json(&serde_json::json!({
                    "email": email,
                    "service_id": "drive",
                    "task": task_desc,
                }))
                .send()
                .await;
        });
    }
}

/// 递归计算目录已使用字节数
async fn compute_dir_size(root: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if let Ok(mut entries) = fs::read_dir(&dir).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                if let Ok(meta) = entry.metadata().await {
                    if meta.is_dir() {
                        stack.push(entry.path());
                    } else if meta.is_file() {
                        total = total.saturating_add(meta.len());
                    }
                }
            }
        }
    }
    total
}

/// 流式计算文件的 SHA-256（固定 64KB 缓冲区，零内存膨胀）
async fn compute_file_sha256(path: &Path) -> Result<String, std::io::Error> {
    let mut file = File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; STREAM_BUF_SIZE];
    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

#[derive(Deserialize)]
struct ListQuery {
    #[serde(default = "default_scope")]
    scope: String,
    #[serde(default)]
    path: String,
}

fn default_scope() -> String {
    "personal".to_string()
}

#[derive(Serialize)]
struct FileItem {
    name: String,
    rel_path: String,
    is_dir: bool,
    size: u64,
    modified_at: u64,
}

#[derive(Serialize)]
struct ListFilesResponse {
    scope: String,
    current_path: String,
    used_bytes: u64,
    quota_bytes: u64,
    items: Vec<FileItem>,
}

async fn list_files(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    Query(q): Query<ListQuery>,
) -> Result<Json<ListFilesResponse>, Response> {
    let user = extract_auth_user(&headers)?;
    let base_root = state.resolve_scope_root(&user, &q.scope, false).await?;
    let rel = sanitize_rel_path(&q.path)?;
    let target_dir = base_root.join(&rel);

    if !target_dir.exists() {
        return Err(err_resp(StatusCode::NOT_FOUND, "目录不存在"));
    }

    let mut items = Vec::new();
    let mut rd = fs::read_dir(&target_dir)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("读取目录失败: {e}")))?;

    while let Ok(Some(entry)) = rd.next_entry().await {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name.ends_with(".assembling") {
            continue;
        }
        if let Ok(meta) = entry.metadata().await {
            let item_rel = if rel.as_os_str().is_empty() {
                name.clone()
            } else {
                format!("{}/{}", rel.to_string_lossy().replace('\\', "/"), name)
            };
            let modified_at = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            items.push(FileItem {
                name,
                rel_path: item_rel,
                is_dir: meta.is_dir(),
                size: if meta.is_dir() { 0 } else { meta.len() },
                modified_at,
            });
        }
    }

    items.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });

    let personal_root = state.resolve_scope_root(&user, "personal", false).await?;
    let used_bytes = compute_dir_size(&personal_root).await;
    let quota_bytes = user.quota_gb.saturating_mul(1024 * 1024 * 1024);

    Ok(Json(ListFilesResponse {
        scope: q.scope,
        current_path: rel.to_string_lossy().replace('\\', "/"),
        used_bytes,
        quota_bytes,
        items,
    }))
}

#[derive(Deserialize)]
struct MkdirRequest {
    #[serde(default = "default_scope")]
    scope: String,
    path: String,
}

async fn create_folder(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    Json(req): Json<MkdirRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    let base_root = state.resolve_scope_root(&user, &req.scope, true).await?;
    let rel = sanitize_rel_path(&req.path)?;
    if rel.as_os_str().is_empty() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "文件夹路径不能为空"));
    }
    let full = base_root.join(&rel);
    fs::create_dir_all(&full)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("创建文件夹失败: {e}")))?;

    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
struct DeleteQuery {
    #[serde(default = "default_scope")]
    scope: String,
    path: String,
}

async fn delete_item(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    Query(q): Query<DeleteQuery>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    let base_root = state.resolve_scope_root(&user, &q.scope, true).await?;
    let rel = sanitize_rel_path(&q.path)?;
    if rel.as_os_str().is_empty() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "不可删除根目录"));
    }
    let full = base_root.join(&rel);
    if !full.exists() {
        return Err(err_resp(StatusCode::NOT_FOUND, "目标文件或文件夹不存在"));
    }
    let meta = fs::metadata(&full)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if meta.is_dir() {
        fs::remove_dir_all(&full)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("删除目录失败: {e}")))?;
    } else {
        fs::remove_file(&full)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("删除文件失败: {e}")))?;
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

// ============================================================================
// 分片断点续传 + SHA-256 完整性校验
// ============================================================================

#[derive(Deserialize)]
struct UploadInitRequest {
    #[serde(default = "default_scope")]
    scope: String,
    #[serde(default)]
    target_dir: String,
    filename: String,
    total_size: u64,
    file_sha256: String,
}

#[derive(Serialize)]
struct UploadInitResponse {
    upload_id: String,
    chunk_size: u64,
    total_chunks: u32,
    uploaded_chunks: Vec<u32>,
}

async fn upload_init(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    Json(req): Json<UploadInitRequest>,
) -> Result<Json<UploadInitResponse>, Response> {
    let user = extract_auth_user(&headers)?;
    let _base_root = state.resolve_scope_root(&user, &req.scope, true).await?;

    let clean_filename = Path::new(&req.filename)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty() && !s.contains(".."))
        .ok_or_else(|| err_resp(StatusCode::BAD_REQUEST, "非法文件名"))?
        .to_string();

    let dir_rel = sanitize_rel_path(&req.target_dir)?;
    let target_rel_path = if dir_rel.as_os_str().is_empty() {
        clean_filename.clone()
    } else {
        format!(
            "{}/{}",
            dir_rel.to_string_lossy().replace('\\', "/"),
            clean_filename
        )
    };

    // 检查用户配额
    if req.scope != "public" {
        let personal_root = state.resolve_scope_root(&user, "personal", false).await?;
        let used = compute_dir_size(&personal_root).await;
        let quota_bytes = user.quota_gb.saturating_mul(1024 * 1024 * 1024);
        if used.saturating_add(req.total_size) > quota_bytes {
            return Err(err_resp(
                StatusCode::PAYLOAD_TOO_LARGE,
                format!(
                    "个人网盘剩余空间不足（配额 {} GB，已用 {:.2} GB）",
                    user.quota_gb,
                    used as f64 / (1024.0 * 1024.0 * 1024.0)
                ),
            ));
        }
    }

    let normalized_sha = req.file_sha256.trim().to_ascii_lowercase();
    if normalized_sha.len() != 64 || !normalized_sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "无效的 SHA-256 校验值（需为 64 位十六进制字符串）",
        ));
    }

    // 生成确定性的 upload_id，确保断网后重新选同一文件能自动命中之前的分片
    let mut id_hasher = Sha256::new();
    id_hasher.update(
        format!(
            "{}:{}:{}:{}:{}",
            user.email, req.scope, target_rel_path, normalized_sha, req.total_size
        )
        .as_bytes(),
    );
    let upload_id = hex::encode(id_hasher.finalize())[..24].to_string();

    let chunk_size = state.chunk_size;
    let total_chunks = if req.total_size == 0 {
        1
    } else {
        req.total_size.div_ceil(chunk_size) as u32
    };

    let now = now_unix();
    let expires_at = now + 24 * 3600;

    sqlx::query(
        r#"
        INSERT INTO upload_sessions (
            upload_id, user_email, storage_dir, scope, filename, target_rel_path,
            total_size, chunk_size, total_chunks, file_sha256, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(upload_id) DO UPDATE SET expires_at = excluded.expires_at
        "#,
    )
    .bind(&upload_id)
    .bind(&user.email)
    .bind(&user.storage_dir)
    .bind(&req.scope)
    .bind(&clean_filename)
    .bind(&target_rel_path)
    .bind(req.total_size as i64)
    .bind(chunk_size as i64)
    .bind(total_chunks as i64)
    .bind(&normalized_sha)
    .bind(now)
    .bind(expires_at)
    .execute(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("保存上传会话失败: {e}")))?;

    let session_chunk_dir = state.chunks_dir.join(&upload_id);
    fs::create_dir_all(&session_chunk_dir)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    // 检查已上传成功的分片索引
    let mut uploaded_chunks = Vec::new();
    for idx in 0..total_chunks {
        let part_path = session_chunk_dir.join(format!("{idx}.part"));
        if let Ok(meta) = fs::metadata(&part_path).await {
            let expected_len = if idx + 1 == total_chunks {
                let rem = req.total_size % chunk_size;
                if rem == 0 && req.total_size > 0 {
                    chunk_size
                } else {
                    rem
                }
            } else {
                chunk_size
            };
            if meta.len() == expected_len {
                uploaded_chunks.push(idx);
            }
        }
    }

    state.report_activity(
        &user.email,
        format!(
            "准备上传文件 {} (已续传 {}/{} 分片)",
            clean_filename,
            uploaded_chunks.len(),
            total_chunks
        ),
    );

    Ok(Json(UploadInitResponse {
        upload_id,
        chunk_size,
        total_chunks,
        uploaded_chunks,
    }))
}

async fn upload_chunk(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    AxumPath((upload_id, chunk_index)): AxumPath<(String, u32)>,
    req: Request,
) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;

    let row = sqlx::query(
        "SELECT user_email, filename, total_chunks, chunk_size FROM upload_sessions WHERE upload_id = ?",
    )
    .bind(&upload_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "上传会话不存在或已过期"))?;

    let owner_email: String = row.get("user_email");
    if owner_email != user.email {
        return Err(err_resp(StatusCode::FORBIDDEN, "无权操作他人的上传会话"));
    }

    let filename: String = row.get("filename");
    let total_chunks: i64 = row.get("total_chunks");
    let max_chunk_size: i64 = row.get("chunk_size");

    if chunk_index as i64 >= total_chunks {
        return Err(err_resp(StatusCode::BAD_REQUEST, "分片索引超出范围"));
    }

    let session_chunk_dir = state.chunks_dir.join(&upload_id);
    fs::create_dir_all(&session_chunk_dir)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let tmp_part_path = session_chunk_dir.join(format!("{chunk_index}.part.tmp"));
    let final_part_path = session_chunk_dir.join(format!("{chunk_index}.part"));

    let mut file = File::create(&tmp_part_path)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("创建分片失败: {e}")))?;

    let mut body_stream = req.into_body().into_data_stream();
    let mut written: u64 = 0;

    while let Some(chunk_res) = body_stream.next().await {
        let bytes = chunk_res
            .map_err(|e| err_resp(StatusCode::BAD_REQUEST, format!("读取网络流中断: {e}")))?;
        written = written.saturating_add(bytes.len() as u64);
        if written > (max_chunk_size as u64).saturating_add(1024 * 1024) {
            let _ = fs::remove_file(&tmp_part_path).await;
            return Err(err_resp(StatusCode::PAYLOAD_TOO_LARGE, "单个分片大小超出限制"));
        }
        file.write_all(&bytes)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("写入分片失败: {e}")))?;
    }
    file.flush()
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    drop(file);

    fs::rename(&tmp_part_path, &final_part_path)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let pct = ((chunk_index + 1) as f64 / (total_chunks.max(1) as f64) * 100.0).min(99.0);
    state.report_activity(
        &user.email,
        format!("正在分片上传 {} ({:.0}%)", filename, pct),
    );

    Ok(Json(serde_json::json!({
        "ok": true,
        "chunk_index": chunk_index,
        "written": written
    })))
}

async fn upload_complete(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    AxumPath(upload_id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;

    let row = sqlx::query(
        r#"
        SELECT user_email, scope, filename, target_rel_path, total_size, total_chunks, file_sha256
        FROM upload_sessions WHERE upload_id = ?
        "#,
    )
    .bind(&upload_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "上传会话不存在"))?;

    let owner_email: String = row.get("user_email");
    if owner_email != user.email {
        return Err(err_resp(StatusCode::FORBIDDEN, "无权操作他人的上传会话"));
    }

    let scope: String = row.get("scope");
    let filename: String = row.get("filename");
    let target_rel_path: String = row.get("target_rel_path");
    let total_size: i64 = row.get("total_size");
    let total_chunks: i64 = row.get("total_chunks");
    let expected_sha256: String = row.get("file_sha256");

    let base_root = state.resolve_scope_root(&user, &scope, true).await?;
    let rel = sanitize_rel_path(&target_rel_path)?;
    let final_path = base_root.join(&rel);

    if let Some(parent) = final_path.parent() {
        fs::create_dir_all(parent)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    }

    let assembling_path = final_path.with_extension("assembling");
    let session_chunk_dir = state.chunks_dir.join(&upload_id);

    state.report_activity(
        &user.email,
        format!("正在合并分片并校验 SHA-256: {}", filename),
    );

    let mut out_file = File::create(&assembling_path)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("创建目标文件失败: {e}")))?;

    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; STREAM_BUF_SIZE];
    let mut merged_bytes: u64 = 0;

    for idx in 0..(total_chunks as u32) {
        let part_path = session_chunk_dir.join(format!("{idx}.part"));
        if !part_path.exists() {
            let _ = fs::remove_file(&assembling_path).await;
            return Err(err_resp(
                StatusCode::BAD_REQUEST,
                format!("缺失分片 #{idx}，请继续上传剩余分片"),
            ));
        }
        let mut part_file = File::open(&part_path)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        loop {
            let n = part_file
                .read(&mut buf)
                .await
                .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            out_file
                .write_all(&buf[..n])
                .await
                .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            merged_bytes = merged_bytes.saturating_add(n as u64);
        }
    }

    out_file
        .flush()
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    drop(out_file);

    let actual_sha256 = hex::encode(hasher.finalize());
    if actual_sha256 != expected_sha256.to_ascii_lowercase() || merged_bytes != (total_size as u64)
    {
        let _ = fs::remove_file(&assembling_path).await;
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            format!(
                "文件 SHA-256 完整性校验失败！预期: {}, 实际: {}",
                expected_sha256, actual_sha256
            ),
        ));
    }

    fs::rename(&assembling_path, &final_path)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("落盘重命名失败: {e}")))?;

    let _ = fs::remove_dir_all(&session_chunk_dir).await;
    let _ = sqlx::query("DELETE FROM upload_sessions WHERE upload_id = ?")
        .bind(&upload_id)
        .execute(&state.db)
        .await;

    state.report_activity(
        &user.email,
        format!("已完成上传并校验通过: {}", filename),
    );

    Ok(Json(serde_json::json!({
        "ok": true,
        "filename": filename,
        "rel_path": target_rel_path,
        "size": merged_bytes,
        "file_sha256": actual_sha256
    })))
}

// ============================================================================
// HTTP Range (206 Partial Content) 断点续传流式下载
// ============================================================================

fn guess_mime_type(filename: &str) -> &'static str {
    let lower = filename.to_ascii_lowercase();
    if lower.ends_with(".mp4") || lower.ends_with(".m4v") {
        "video/mp4"
    } else if lower.ends_with(".webm") {
        "video/webm"
    } else if lower.ends_with(".mov") {
        "video/quicktime"
    } else if lower.ends_with(".mkv") {
        "video/x-matroska"
    } else if lower.ends_with(".wav") {
        "audio/wav"
    } else if lower.ends_with(".mp3") {
        "audio/mpeg"
    } else if lower.ends_with(".flac") {
        "audio/flac"
    } else if lower.ends_with(".ogg") {
        "audio/ogg"
    } else if lower.ends_with(".m4a") || lower.ends_with(".aac") {
        "audio/mp4"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".pdf") {
        "application/pdf"
    } else if lower.ends_with(".json") {
        "application/json; charset=utf-8"
    } else if lower.ends_with(".txt")
        || lower.ends_with(".md")
        || lower.ends_with(".log")
        || lower.ends_with(".csv")
        || lower.ends_with(".toml")
        || lower.ends_with(".yaml")
        || lower.ends_with(".yml")
        || lower.ends_with(".ini")
        || lower.ends_with(".conf")
        || lower.ends_with(".rs")
        || lower.ends_with(".py")
        || lower.ends_with(".ts")
        || lower.ends_with(".tsx")
        || lower.ends_with(".js")
        || lower.ends_with(".sh")
        || lower.ends_with(".ps1")
    {
        "text/plain; charset=utf-8"
    } else {
        "application/octet-stream"
    }
}

async fn stream_file_with_range(
    file_path: &Path,
    download_name: &str,
    headers: &HeaderMap,
    inline: bool,
) -> Result<Response, Response> {
    let meta = fs::metadata(file_path)
        .await
        .map_err(|_| err_resp(StatusCode::NOT_FOUND, "文件不存在"))?;
    if !meta.is_file() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "目标不是普通文件"));
    }

    let total_size = meta.len();
    let escaped_name = download_name.replace('"', "_");
    let content_disposition = if inline {
        format!("inline; filename=\"{escaped_name}\"")
    } else {
        format!("attachment; filename=\"{escaped_name}\"")
    };
    let content_type = if inline {
        guess_mime_type(download_name)
    } else {
        "application/octet-stream"
    };

    // 解析 HTTP Range: bytes=start-end
    if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some(bytes_range) = range_val.strip_prefix("bytes=") {
            let parts: Vec<&str> = bytes_range.split('-').collect();
            if parts.len() == 2 {
                let start = parts[0].parse::<u64>().unwrap_or(0);
                let end = if parts[1].is_empty() {
                    total_size.saturating_sub(1)
                } else {
                    parts[1]
                        .parse::<u64>()
                        .unwrap_or(total_size.saturating_sub(1))
                        .min(total_size.saturating_sub(1))
                };

                if start < total_size && start <= end {
                    let length = end - start + 1;
                    let mut file = File::open(file_path)
                        .await
                        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
                    file.seek(SeekFrom::Start(start))
                        .await
                        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

                    let limited = file.take(length);
                    let stream = ReaderStream::with_capacity(limited, STREAM_BUF_SIZE);
                    let body = Body::from_stream(stream);

                    let resp = Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header(header::CONTENT_TYPE, content_type)
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(
                            header::CONTENT_RANGE,
                            format!("bytes {start}-{end}/{total_size}"),
                        )
                        .header(header::CONTENT_LENGTH, length.to_string())
                        .header(header::CONTENT_DISPOSITION, content_disposition)
                        .body(body)
                        .unwrap();
                    return Ok(resp);
                }
            }
        }
    }

    let file = File::open(file_path)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let stream = ReaderStream::with_capacity(file, STREAM_BUF_SIZE);
    let body = Body::from_stream(stream);

    let resp = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, total_size.to_string())
        .header(header::CONTENT_DISPOSITION, content_disposition)
        .body(body)
        .unwrap();

    Ok(resp)
}

#[derive(Deserialize)]
struct DownloadQuery {
    #[serde(default = "default_scope")]
    scope: String,
    path: String,
    #[serde(default)]
    inline: Option<u8>,
}

async fn download_file(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    Query(q): Query<DownloadQuery>,
) -> Result<Response, Response> {
    let user = extract_auth_user(&headers)?;
    let base_root = state.resolve_scope_root(&user, &q.scope, false).await?;
    let rel = sanitize_rel_path(&q.path)?;
    let full = base_root.join(&rel);
    let filename = full
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("download.bin")
        .to_string();

    let is_inline = q.inline.unwrap_or(0) == 1;
    if !is_inline {
        state.report_activity(&user.email, format!("正在下载文件: {}", filename));
    }

    stream_file_with_range(&full, &filename, &headers, is_inline).await
}

#[derive(Deserialize)]
struct RenameItemRequest {
    #[serde(default = "default_scope")]
    scope: String,
    path: String,
    new_name: String,
}

async fn rename_item(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    Json(req): Json<RenameItemRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    let base_root = state.resolve_scope_root(&user, &req.scope, true).await?;
    let rel = sanitize_rel_path(&req.path)?;
    if rel.as_os_str().is_empty() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "不能重命名根目录"));
    }
    let clean_new = req.new_name.trim();
    if clean_new.is_empty()
        || clean_new.contains('/')
        || clean_new.contains('\\')
        || clean_new.contains("..")
    {
        return Err(err_resp(StatusCode::BAD_REQUEST, "新名称包含非法字符"));
    }

    let src = base_root.join(&rel);
    if !src.exists() {
        return Err(err_resp(StatusCode::NOT_FOUND, "原文件或目录不存在"));
    }
    let parent = src.parent().unwrap_or(&base_root);
    let dst = parent.join(clean_new);
    if dst.exists() {
        return Err(err_resp(StatusCode::CONFLICT, "同名文件或目录已存在"));
    }

    fs::rename(&src, &dst)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("重命名失败: {e}")))?;

    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
struct CopyItemRequest {
    #[serde(default = "default_scope")]
    src_scope: String,
    src_path: String,
    target_dir: String,
}

async fn copy_to_personal_dir(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    Json(req): Json<CopyItemRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    let src_root = state.resolve_scope_root(&user, &req.src_scope, false).await?;
    let dst_root = state.resolve_scope_root(&user, "personal", true).await?;

    let src_rel = sanitize_rel_path(&req.src_path)?;
    let dst_dir_rel = sanitize_rel_path(&req.target_dir)?;

    let src_full = src_root.join(&src_rel);
    if !src_full.is_file() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "仅支持复制单个文件"));
    }
    let fname = src_full
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| err_resp(StatusCode::BAD_REQUEST, "无效文件名"))?;

    let dst_dir_full = dst_root.join(&dst_dir_rel);
    fs::create_dir_all(&dst_dir_full)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let dst_full = dst_dir_full.join(fname);
    fs::copy(&src_full, &dst_full)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("复制文件失败: {e}")))?;

    let out_rel = if dst_dir_rel.as_os_str().is_empty() {
        fname.to_string()
    } else {
        format!(
            "{}/{}",
            dst_dir_rel.to_string_lossy().replace('\\', "/"),
            fname
        )
    };

    Ok(Json(serde_json::json!({
        "ok": true,
        "rel_path": out_rel,
        "message": format!("已复制到个人网盘: {}", out_rel)
    })))
}

// ============================================================================
// 免登录公开分享链接（最长 7 天过期）
// ============================================================================

#[derive(Deserialize)]
struct CreateShareRequest {
    #[serde(default = "default_scope")]
    scope: String,
    path: String,
    #[serde(default = "default_share_days")]
    expires_in_days: u64,
}

fn default_share_days() -> u64 {
    7
}

#[derive(Serialize)]
struct ShareItem {
    token: String,
    owner_email: String,
    scope: String,
    filename: String,
    file_rel_path: String,
    file_size: u64,
    file_sha256: String,
    download_count: i64,
    created_at: i64,
    expires_at: i64,
}

async fn create_share_link(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    Json(req): Json<CreateShareRequest>,
) -> Result<Json<ShareItem>, Response> {
    let user = extract_auth_user(&headers)?;
    let base_root = state.resolve_scope_root(&user, &req.scope, false).await?;
    let rel = sanitize_rel_path(&req.path)?;
    let full = base_root.join(&rel);

    let meta = fs::metadata(&full)
        .await
        .map_err(|_| err_resp(StatusCode::NOT_FOUND, "要分享的文件不存在"))?;
    if !meta.is_file() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "仅支持分享单个文件"));
    }

    let days = req.expires_in_days.clamp(1, state.max_share_days);
    let now = now_unix();
    let expires_at = now + (days as i64) * 86400;

    let filename = full
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();

    let file_sha256 = compute_file_sha256(&full)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("计算文件校验值失败: {e}")))?;

    let token: String = rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(10)
        .map(char::from)
        .collect();

    let rel_str = rel.to_string_lossy().replace('\\', "/");

    sqlx::query(
        r#"
        INSERT INTO share_links (
            token, owner_email, scope, storage_dir, file_rel_path,
            filename, file_size, file_sha256, download_count, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        "#,
    )
    .bind(&token)
    .bind(&user.email)
    .bind(&req.scope)
    .bind(&user.storage_dir)
    .bind(&rel_str)
    .bind(&filename)
    .bind(meta.len() as i64)
    .bind(&file_sha256)
    .bind(now)
    .bind(expires_at)
    .execute(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("创建分享链接失败: {e}")))?;

    state.report_activity(
        &user.email,
        format!("创建了公开分享链接: {} ({}天有效)", filename, days),
    );

    Ok(Json(ShareItem {
        token,
        owner_email: user.email,
        scope: req.scope,
        filename,
        file_rel_path: rel_str,
        file_size: meta.len(),
        file_sha256,
        download_count: 0,
        created_at: now,
        expires_at,
    }))
}

async fn list_my_shares(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
) -> Result<Json<Vec<ShareItem>>, Response> {
    let user = extract_auth_user(&headers)?;
    let now = now_unix();

    let rows = if user.role == "admin" {
        sqlx::query(
            "SELECT token, owner_email, scope, filename, file_rel_path, file_size, file_sha256, download_count, created_at, expires_at FROM share_links WHERE expires_at > ? ORDER BY created_at DESC",
        )
        .bind(now)
        .fetch_all(&state.db)
        .await
    } else {
        sqlx::query(
            "SELECT token, owner_email, scope, filename, file_rel_path, file_size, file_sha256, download_count, created_at, expires_at FROM share_links WHERE owner_email = ? AND expires_at > ? ORDER BY created_at DESC",
        )
        .bind(&user.email)
        .bind(now)
        .fetch_all(&state.db)
        .await
    }
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let mut list = Vec::new();
    for r in rows {
        list.push(ShareItem {
            token: r.get("token"),
            owner_email: r.get("owner_email"),
            scope: r.get("scope"),
            filename: r.get("filename"),
            file_rel_path: r.get("file_rel_path"),
            file_size: r.get::<i64, _>("file_size") as u64,
            file_sha256: r.get("file_sha256"),
            download_count: r.get("download_count"),
            created_at: r.get("created_at"),
            expires_at: r.get("expires_at"),
        });
    }

    Ok(Json(list))
}

async fn delete_share_link(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    AxumPath(token): AxumPath<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    if user.role == "admin" {
        sqlx::query("DELETE FROM share_links WHERE token = ?")
            .bind(&token)
            .execute(&state.db)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    } else {
        sqlx::query("DELETE FROM share_links WHERE token = ? AND owner_email = ?")
            .bind(&token)
            .bind(&user.email)
            .execute(&state.db)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn public_share_info(
    State(state): State<Arc<DriveState>>,
    AxumPath(token): AxumPath<String>,
) -> Result<Json<ShareItem>, Response> {
    let row = sqlx::query(
        "SELECT token, owner_email, scope, filename, file_rel_path, file_size, file_sha256, download_count, created_at, expires_at FROM share_links WHERE token = ?",
    )
    .bind(&token)
    .fetch_optional(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "分享链接不存在或已被取消"))?;

    let expires_at: i64 = row.get("expires_at");
    if now_unix() > expires_at {
        return Err(err_resp(StatusCode::GONE, "该分享链接已超过有效期（最长 7 天）"));
    }

    Ok(Json(ShareItem {
        token: row.get("token"),
        owner_email: row.get("owner_email"),
        scope: row.get("scope"),
        filename: row.get("filename"),
        file_rel_path: row.get("file_rel_path"),
        file_size: row.get::<i64, _>("file_size") as u64,
        file_sha256: row.get("file_sha256"),
        download_count: row.get("download_count"),
        created_at: row.get("created_at"),
        expires_at,
    }))
}

async fn public_share_download(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    AxumPath(token): AxumPath<String>,
) -> Result<Response, Response> {
    let row = sqlx::query(
        "SELECT scope, storage_dir, file_rel_path, filename, expires_at FROM share_links WHERE token = ?",
    )
    .bind(&token)
    .fetch_optional(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "分享链接不存在"))?;

    let expires_at: i64 = row.get("expires_at");
    if now_unix() > expires_at {
        return Err(err_resp(StatusCode::GONE, "该分享链接已过期"));
    }

    let scope: String = row.get("scope");
    let storage_dir: String = row.get("storage_dir");
    let file_rel_path: String = row.get("file_rel_path");
    let filename: String = row.get("filename");

    let rel = sanitize_rel_path(&file_rel_path)?;
    let full = if scope == "public" {
        state.storage_root.join("public").join(&rel)
    } else {
        state
            .storage_root
            .join("users")
            .join(&storage_dir)
            .join(&rel)
    };

    // 仅在非 Range 或 Range 起始为 0 时累加下载次数
    let is_initial_request = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.starts_with("bytes=0-"))
        .unwrap_or(true);
    if is_initial_request {
        let _ = sqlx::query("UPDATE share_links SET download_count = download_count + 1 WHERE token = ?")
            .bind(&token)
            .execute(&state.db)
            .await;
    }

    stream_file_with_range(&full, &filename, &headers, false).await
}

async fn init_drive_db(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query("PRAGMA journal_mode = WAL;").execute(pool).await?;
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS upload_sessions (
            upload_id TEXT PRIMARY KEY,
            user_email TEXT NOT NULL,
            storage_dir TEXT NOT NULL,
            scope TEXT NOT NULL DEFAULT 'personal',
            filename TEXT NOT NULL,
            target_rel_path TEXT NOT NULL,
            total_size INTEGER NOT NULL,
            chunk_size INTEGER NOT NULL,
            total_chunks INTEGER NOT NULL,
            file_sha256 TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
        );
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS share_links (
            token TEXT PRIMARY KEY,
            owner_email TEXT NOT NULL,
            scope TEXT NOT NULL DEFAULT 'personal',
            storage_dir TEXT NOT NULL,
            file_rel_path TEXT NOT NULL,
            filename TEXT NOT NULL,
            file_size INTEGER NOT NULL,
            file_sha256 TEXT NOT NULL,
            download_count INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
        );
        "#,
    )
    .execute(pool)
    .await?;

    Ok(())
}

#[tokio::main]
async fn main() {
    let _ = dotenvy::dotenv();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info".into()),
        )
        .init();

    let storage_root = PathBuf::from(
        std::env::var("STORAGE_ROOT_PATH").unwrap_or_else(|_| "./storage".to_string()),
    );
    let data_dir = PathBuf::from(
        std::env::var("DRIVE_DATA_DIR").unwrap_or_else(|_| "./services/drive/data".to_string()),
    );
    let chunks_dir = data_dir.join("chunks_tmp");
    std::fs::create_dir_all(&storage_root).expect("Failed to create storage root");
    std::fs::create_dir_all(&chunks_dir).expect("Failed to create drive chunks dir");

    let db_url = std::env::var("DRIVE_DATABASE_URL").unwrap_or_else(|_| {
        let db_file = data_dir.join("drive.db");
        format!("sqlite://{}?mode=rwc", db_file.to_string_lossy().replace('\\', "/"))
    });

    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .connect(&db_url)
        .await
        .expect("Failed to connect to drive.db");

    init_drive_db(&pool).await.expect("Failed to init drive.db");

    let chunk_size = std::env::var("UPLOAD_CHUNK_SIZE_BYTES")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(8 * 1024 * 1024);

    let max_share_days = std::env::var("MAX_SHARE_LINK_DAYS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(7);

    let port = std::env::var("DRIVE_INTERNAL_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(3001);

    let core_internal_url = std::env::var("CORE_INTERNAL_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:21021".to_string());

    let state = Arc::new(DriveState {
        db: pool,
        storage_root,
        chunks_dir,
        chunk_size,
        max_share_days,
        core_internal_url,
        http_client: reqwest::Client::new(),
    });

    // 后台定时清理过期未完成的分片与过期分享记录
    let clean_state = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(1800));
        loop {
            interval.tick().await;
            let now = now_unix();
            if let Ok(rows) = sqlx::query("SELECT upload_id FROM upload_sessions WHERE expires_at < ?")
                .bind(now)
                .fetch_all(&clean_state.db)
                .await
            {
                for r in rows {
                    let uid: String = r.get("upload_id");
                    let _ = fs::remove_dir_all(clean_state.chunks_dir.join(&uid)).await;
                }
            }
            let _ = sqlx::query("DELETE FROM upload_sessions WHERE expires_at < ?")
                .bind(now)
                .execute(&clean_state.db)
                .await;
        }
    });

    let app = Router::new()
        .route("/api/drive/health", get(|| async { Json(serde_json::json!({"status": "ok", "service": "drive"})) }))
        .route("/api/drive/files", get(list_files))
        .route("/api/drive/mkdir", post(create_folder))
        .route("/api/drive/rename", post(rename_item))
        .route("/api/drive/copy", post(copy_to_personal_dir))
        .route("/api/drive/item", delete(delete_item))
        .route("/api/drive/upload/init", post(upload_init))
        .route("/api/drive/upload/chunk/:upload_id/:chunk_index", put(upload_chunk))
        .route("/api/drive/upload/complete/:upload_id", post(upload_complete))
        .route("/api/drive/download", get(download_file))
        .route("/api/drive/shares", get(list_my_shares).post(create_share_link))
        .route("/api/drive/shares/:token", delete(delete_share_link))
        .route("/api/public/share/:token/info", get(public_share_info))
        .route("/api/public/share/:token/download", get(public_share_download))
        .layer(CorsLayer::permissive())
        .with_state(state);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    info!("open-service-drive listening on {}", addr);
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    if let Err(e) = axum::serve(listener, app).await {
        error!("drive server error: {}", e);
    }
}
