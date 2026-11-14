#[path = "../../../shared/i18n.rs"]
mod i18n;
mod import_directory;

use axum::{
    body::Body,
    extract::{Path as AxumPath, Query, Request, State},
    http::{header, HeaderMap, StatusCode},
    response::Response,
    routing::{delete, get, post, put},
    Json, Router,
};
use futures_util::StreamExt;
use rand::{distributions::Alphanumeric, Rng};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqlitePoolOptions, SqliteRow},
    Row, SqlitePool,
};
use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    io::SeekFrom,
    net::SocketAddr,
    path::{Component, Path, PathBuf},
    str::FromStr,
    sync::{Arc, Weak},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    fs::{self, File},
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    sync::{Mutex, OwnedMutexGuard},
};
use tokio_util::io::ReaderStream;
use tower_http::cors::CorsLayer;
use tracing::{error, info};

const STREAM_BUF_SIZE: usize = 64 * 1024; // 64KB 固定流式缓冲区，彻底防止大文件 OOM
const DISPLAY_USAGE_TTL: Duration = Duration::from_secs(2);

#[derive(Clone)]
struct DriveState {
    db: SqlitePool,
    storage_root: PathBuf,
    chunks_dir: PathBuf,
    chunk_size: u64,
    max_share_days: u64,
    root_locks: Arc<KeyedLocks>,
    session_locks: Arc<KeyedLocks>,
    display_usage_cache: Arc<DisplayUsageCache>,
}

#[derive(Default)]
struct DisplayUsageCache {
    entries: Mutex<HashMap<String, UsageSnapshot>>,
    #[cfg(test)]
    scans: std::sync::atomic::AtomicUsize,
}

struct UsageSnapshot {
    captured_at: Instant,
    bytes: u64,
}

#[derive(Default)]
struct KeyedLocks {
    entries: Mutex<HashMap<String, Weak<Mutex<()>>>>,
}

impl KeyedLocks {
    async fn lock(&self, key: &str) -> OwnedMutexGuard<()> {
        let lock = {
            let mut entries = self.entries.lock().await;
            entries.retain(|_, value| value.strong_count() > 0);
            if let Some(lock) = entries.get(key).and_then(Weak::upgrade) {
                lock
            } else {
                let lock = Arc::new(Mutex::new(()));
                entries.insert(key.to_string(), Arc::downgrade(&lock));
                lock
            }
        };
        lock.lock_owned().await
    }
}

fn scope_lock_key(storage_dir: &str, scope: &str) -> String {
    if scope == "public" {
        "public".to_string()
    } else {
        format!("personal:{storage_dir}")
    }
}

#[derive(Debug, Clone)]
struct AuthUser {
    email: String,
    role: String,
    storage_dir: String,
    quota_gb: u64,
}

fn err_resp(status: StatusCode, msg: impl Into<String>) -> Response { i18n::error(status, msg) }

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

    validate_filename(&storage_dir)?;
    if !storage_dir
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        || !matches!(role.as_str(), "admin" | "user")
        || !(1..=700).contains(&quota_gb)
    {
        return Err(err_resp(StatusCode::UNAUTHORIZED, "无效的网关身份信息"));
    }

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

fn validate_filename(name: &str) -> Result<(), Response> {
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'));
    if name.is_empty()
        || matches!(name, "." | "..")
        || name.ends_with(['.', ' '])
        || name.chars().any(|c| {
            c.is_control() || matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*')
        })
        || reserved
    {
        return Err(err_resp(StatusCode::BAD_REQUEST, "非法文件或目录名称"));
    }
    Ok(())
}

/// 同时拒绝 Windows 与 Unix 路径前缀，避免跨部署环境产生不同解释。
fn sanitize_rel_path(raw: &str) -> Result<PathBuf, Response> {
    if raw.is_empty() {
        return Ok(PathBuf::new());
    }
    if raw.starts_with('/') || raw.contains('\\') || raw.contains(':') || raw.contains('\0') {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "禁止绝对路径或非法路径字符",
        ));
    }
    let path = Path::new(raw);
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(part) => {
                let s = part.to_string_lossy();
                validate_filename(&s)?;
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

fn is_link_or_reparse(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

async fn verify_existing_chain(path: &Path) -> Result<(), Response> {
    let mut current = PathBuf::new();
    for component in path.components() {
        if component == Component::ParentDir {
            return Err(err_resp(StatusCode::BAD_REQUEST, "路径不可包含上级目录"));
        }
        current.push(component);
        if matches!(component, Component::Prefix(_)) {
            continue;
        }
        let meta = fs::symlink_metadata(&current)
            .await
            .map_err(|e| err_resp(StatusCode::NOT_FOUND, e.to_string()))?;
        if is_link_or_reparse(&meta) {
            return Err(err_resp(
                StatusCode::FORBIDDEN,
                "路径包含符号链接或重解析点",
            ));
        }
    }
    Ok(())
}

fn project_root() -> PathBuf {
    if cfg!(unix) && Path::new("/app/open-service-drive").is_file() {
        PathBuf::from("/app")
    } else {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf()
    }
}

fn anchored_path(anchor: &Path, configured: &Path) -> Result<PathBuf, Response> {
    let relative = if configured.is_absolute() {
        configured
            .strip_prefix(anchor)
            .map_err(|_| err_resp(StatusCode::FORBIDDEN, "配置路径必须位于项目目录"))?
    } else {
        configured
    };
    let mut clean = PathBuf::new();
    for component in relative.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => {
                validate_filename(&part.to_string_lossy())?;
                clean.push(part);
            }
            _ => return Err(err_resp(StatusCode::FORBIDDEN, "配置路径不能逃离项目目录")),
        }
    }
    Ok(anchor.join(clean))
}

async fn checked_path(base: &Path, rel: &Path) -> Result<PathBuf, Response> {
    verify_existing_chain(base).await?;
    let mut full = base.to_path_buf();
    for component in rel.components() {
        if !matches!(component, Component::Normal(_)) {
            return Err(err_resp(StatusCode::BAD_REQUEST, "无效的相对路径组件"));
        }
        full.push(component);
        let meta = fs::symlink_metadata(&full)
            .await
            .map_err(|_| err_resp(StatusCode::NOT_FOUND, "文件或目录不存在"))?;
        if is_link_or_reparse(&meta) {
            return Err(err_resp(
                StatusCode::FORBIDDEN,
                "不允许访问符号链接或目录联接",
            ));
        }
    }
    let canonical_base = fs::canonicalize(base)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let canonical_full = fs::canonicalize(&full)
        .await
        .map_err(|_| err_resp(StatusCode::NOT_FOUND, "文件或目录不存在"))?;
    if !canonical_full.starts_with(canonical_base) {
        return Err(err_resp(StatusCode::FORBIDDEN, "路径超出存储目录"));
    }
    Ok(full)
}

async fn ensure_safe_dir(base: &Path, rel: &Path) -> Result<PathBuf, Response> {
    verify_existing_chain(base).await?;
    let mut full = base.to_path_buf();
    for component in rel.components() {
        if !matches!(component, Component::Normal(_)) {
            return Err(err_resp(StatusCode::BAD_REQUEST, "无效的目录组件"));
        }
        full.push(component);
        match fs::symlink_metadata(&full).await {
            Ok(meta) if is_link_or_reparse(&meta) || !meta.is_dir() => {
                return Err(err_resp(
                    StatusCode::FORBIDDEN,
                    "目标目录包含重解析点或非目录文件",
                ))
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                match fs::create_dir(&full).await {
                    Ok(()) => {}
                    // Concurrent initialization may create this component first.
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(e) => {
                        return Err(err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
                    }
                }
            }
            Err(e) => return Err(err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())),
        }
        let meta = fs::symlink_metadata(&full)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        if is_link_or_reparse(&meta) || !meta.is_dir() {
            return Err(err_resp(
                StatusCode::FORBIDDEN,
                "目标目录包含符号链接或非目录文件",
            ));
        }
    }
    checked_path(base, rel).await
}

fn file_version(meta: &std::fs::Metadata) -> String {
    let modified = meta
        .modified()
        .ok()
        .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
        .map(|v| v.as_nanos())
        .unwrap_or(0);
    let created = meta
        .created()
        .ok()
        .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
        .map(|v| v.as_nanos())
        .unwrap_or(0);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!(
            "{}:{modified}:{created}:{}:{}",
            meta.len(),
            meta.dev(),
            meta.ino()
        )
    }
    #[cfg(not(unix))]
    {
        format!("{}:{modified}:{created}", meta.len())
    }
}

fn numbered_filename(filename: &str, suffix: u64) -> String {
    if suffix == 0 {
        return filename.to_string();
    }
    let path = Path::new(filename);
    let stem = path
        .file_stem()
        .and_then(|v| v.to_str())
        .unwrap_or(filename);
    match path.extension().and_then(|v| v.to_str()) {
        Some(ext) => format!("{stem}({suffix}).{ext}"),
        None => format!("{filename}({suffix})"),
    }
}

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

async fn publish_staged(
    state: &DriveState,
    user: &AuthUser,
    scope: &str,
    root: &Path,
    dir: &Path,
    filename: &str,
    staged: &Path,
    excluded_upload: &str,
) -> Result<(String, PathBuf), Response> {
    loop {
        let (name, rel) = state
            .available_target(user, scope, root, dir, filename, excluded_upload)
            .await?;
        let destination = root.join(&rel);
        // Hard-link publication is atomic and, unlike rename, never replaces an existing file.
        match fs::hard_link(staged, &destination).await {
            Ok(()) => {
                if let Err(e) = fs::remove_file(staged).await {
                    let _ = fs::remove_file(&destination).await;
                    return Err(err_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("清理暂存文件失败: {e}"),
                    ));
                }
                return Ok((name, rel));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(err_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("发布文件失败（暂存和目标需支持同盘硬链接）: {e}"),
                ))
            }
        }
    }
}

impl DriveState {
    async fn display_used_bytes(&self, user: &AuthUser) -> Result<u64, Response> {
        let key = scope_lock_key(&user.storage_dir, "personal");
        // Share the mutation lock so concurrent lists scan once and cannot repopulate
        // a stale snapshot after a write has invalidated it.
        let _guard = self.root_locks.lock(&key).await;
        let root = self.resolve_scope_root(user, "personal", false).await?;
        {
            let mut entries = self.display_usage_cache.entries.lock().await;
            entries.retain(|_, snapshot| snapshot.captured_at.elapsed() < DISPLAY_USAGE_TTL);
            if let Some(snapshot) = entries.get(&key) {
                return Ok(snapshot.bytes);
            }
        }
        #[cfg(test)]
        self.display_usage_cache
            .scans
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let bytes = compute_dir_size(&root).await;
        self.display_usage_cache.entries.lock().await.insert(
            key,
            UsageSnapshot {
                captured_at: Instant::now(),
                bytes,
            },
        );
        Ok(bytes)
    }

    // Call while holding this scope's root lock, before the first filesystem write;
    // a failed recursive operation may still have changed part of the directory.
    async fn invalidate_display_usage(&self, user: &AuthUser, scope: &str) {
        self.display_usage_cache
            .entries
            .lock()
            .await
            .remove(&scope_lock_key(&user.storage_dir, scope));
    }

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
                ensure_safe_dir(&self.storage_root, Path::new("public")).await
            }
            "personal" => {
                validate_filename(&user.storage_dir)?;
                ensure_safe_dir(
                    &self.storage_root,
                    &Path::new("users").join(&user.storage_dir),
                )
                .await
            }
            _ => Err(err_resp(StatusCode::BAD_REQUEST, "无效的存储区域")),
        }
    }

    async fn check_quota(
        &self,
        user: &AuthUser,
        additional: u64,
        excluded_upload: &str,
    ) -> Result<(), Response> {
        let root = self.resolve_scope_root(user, "personal", false).await?;
        let used = compute_dir_size(&root).await;
        let row = sqlx::query("SELECT COALESCE(SUM(total_size), 0) AS reserved FROM upload_sessions WHERE storage_dir = ? AND scope = 'personal' AND expires_at > ? AND upload_id != ?")
            .bind(&user.storage_dir).bind(now_unix()).bind(excluded_upload)
            .fetch_one(&self.db).await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let reserved = row.get::<i64, _>("reserved").max(0) as u64;
        let quota = user.quota_gb.saturating_mul(1024 * 1024 * 1024);
        if used.saturating_add(reserved).saturating_add(additional) > quota {
            return Err(err_resp(
                StatusCode::PAYLOAD_TOO_LARGE,
                "个人网盘空间不足（包含未完成上传的预留空间）",
            ));
        }
        Ok(())
    }

    async fn available_target(
        &self,
        user: &AuthUser,
        scope: &str,
        root: &Path,
        dir: &Path,
        filename: &str,
        excluded_upload: &str,
    ) -> Result<(String, PathBuf), Response> {
        validate_filename(filename)?;
        let full_dir = ensure_safe_dir(root, dir).await?;
        let reservations = sqlx::query("SELECT target_rel_path FROM upload_sessions WHERE scope = ? AND (? = 'public' OR storage_dir = ?) AND expires_at > ? AND upload_id != ?")
            .bind(scope).bind(scope).bind(&user.storage_dir).bind(now_unix()).bind(excluded_upload)
            .fetch_all(&self.db).await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        for suffix in 0..u64::MAX {
            let name = numbered_filename(filename, suffix);
            let rel = dir.join(&name);
            let rel_text = rel.to_string_lossy().replace('\\', "/");
            // Windows host binds may be case insensitive even when the service runs on Linux.
            let reserved = reservations.iter().any(|r| {
                r.get::<String, _>("target_rel_path")
                    .eq_ignore_ascii_case(&rel_text)
            });
            match fs::symlink_metadata(full_dir.join(&name)).await {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && !reserved => {
                    return Ok((name, rel))
                }
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    return Err(err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
                }
                _ => {}
            }
        }
        Err(err_resp(StatusCode::CONFLICT, "无法分配可用文件名称"))
    }

    async fn revoke_path_shares(
        &self,
        user: &AuthUser,
        scope: &str,
        rel: &str,
    ) -> Result<(), Response> {
        sqlx::query("DELETE FROM share_links WHERE scope = ? AND (? = 'public' OR storage_dir = ?) AND (file_rel_path = ? COLLATE NOCASE OR substr(file_rel_path, 1, length(?) + 1) = (? || '/') COLLATE NOCASE)")
            .bind(scope).bind(scope).bind(&user.storage_dir).bind(rel).bind(rel).bind(rel)
            .execute(&self.db).await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        Ok(())
    }
}

/// 递归计算目录已使用字节数
async fn compute_dir_size(root: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if let Ok(mut entries) = fs::read_dir(&dir).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                if let Ok(meta) = fs::symlink_metadata(entry.path()).await {
                    if is_link_or_reparse(&meta) {
                        continue;
                    }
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
    let target_dir = checked_path(&base_root, &rel).await?;

    if !target_dir.exists() {
        return Err(err_resp(StatusCode::NOT_FOUND, "目录不存在"));
    }

    let mut items = Vec::new();
    let mut rd = fs::read_dir(&target_dir).await.map_err(|e| {
        err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("读取目录失败: {e}"),
        )
    })?;

    while let Ok(Some(entry)) = rd.next_entry().await {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name.ends_with(".assembling") {
            continue;
        }
        if let Ok(meta) = fs::symlink_metadata(entry.path()).await {
            if is_link_or_reparse(&meta) {
                continue;
            }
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

    let used_bytes = state.display_used_bytes(&user).await?;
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
    let _guard = state
        .root_locks
        .lock(&scope_lock_key(&user.storage_dir, &req.scope))
        .await;
    let base_root = state.resolve_scope_root(&user, &req.scope, true).await?;
    let rel = sanitize_rel_path(&req.path)?;
    if rel.as_os_str().is_empty() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "文件夹路径不能为空"));
    }
    state.invalidate_display_usage(&user, &req.scope).await;
    ensure_safe_dir(&base_root, &rel).await?;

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
    let _guard = state
        .root_locks
        .lock(&scope_lock_key(&user.storage_dir, &q.scope))
        .await;
    let base_root = state.resolve_scope_root(&user, &q.scope, true).await?;
    let rel = sanitize_rel_path(&q.path)?;
    if rel.as_os_str().is_empty() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "不可删除根目录"));
    }
    let full = checked_path(&base_root, &rel).await?;
    if !full.exists() {
        return Err(err_resp(StatusCode::NOT_FOUND, "目标文件或文件夹不存在"));
    }
    // Revoke first so recreating a path can never revive an old public link.
    state
        .revoke_path_shares(&user, &q.scope, &rel.to_string_lossy().replace('\\', "/"))
        .await?;
    let meta = fs::metadata(&full)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    state.invalidate_display_usage(&user, &q.scope).await;
    if meta.is_dir() {
        fs::remove_dir_all(&full).await.map_err(|e| {
            err_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("删除目录失败: {e}"),
            )
        })?;
    } else {
        fs::remove_file(&full).await.map_err(|e| {
            err_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("删除文件失败: {e}"),
            )
        })?;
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
    filename: String,
    rel_path: String,
}

async fn upload_init(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    Json(req): Json<UploadInitRequest>,
) -> Result<Json<UploadInitResponse>, Response> {
    let user = extract_auth_user(&headers)?;
    let _root_guard = state
        .root_locks
        .lock(&scope_lock_key(&user.storage_dir, &req.scope))
        .await;
    let base_root = state.resolve_scope_root(&user, &req.scope, true).await?;
    validate_filename(&req.filename)?;
    let clean_filename = req.filename.clone();
    if req.total_size > i64::MAX as u64 || state.chunk_size == 0 {
        return Err(err_resp(StatusCode::BAD_REQUEST, "无效的文件或分片大小"));
    }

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
    let _session_guard = state.session_locks.lock(&upload_id).await;
    let now = now_unix();
    let mut existing = sqlx::query("SELECT filename, target_rel_path, chunk_size, expires_at FROM upload_sessions WHERE upload_id = ?")
        .bind(&upload_id).fetch_optional(&state.db).await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if existing
        .as_ref()
        .is_some_and(|r| r.get::<i64, _>("expires_at") <= now)
    {
        if let Ok(path) = checked_path(&state.chunks_dir, Path::new(&upload_id)).await {
            let _ = fs::remove_dir_all(path).await;
        }
        sqlx::query("DELETE FROM upload_sessions WHERE upload_id = ?")
            .bind(&upload_id)
            .execute(&state.db)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        existing = None;
    }
    if req.scope == "personal" {
        state.check_quota(&user, req.total_size, &upload_id).await?;
    }
    let (clean_filename, target_rel_path) = if let Some(row) = &existing {
        (
            row.get::<String, _>("filename"),
            row.get::<String, _>("target_rel_path"),
        )
    } else {
        state.invalidate_display_usage(&user, &req.scope).await;
        let (name, rel) = state
            .available_target(
                &user,
                &req.scope,
                &base_root,
                &dir_rel,
                &clean_filename,
                &upload_id,
            )
            .await?;
        (name, rel.to_string_lossy().replace('\\', "/"))
    };
    let chunk_size = existing
        .as_ref()
        .map(|r| r.get::<i64, _>("chunk_size") as u64)
        .unwrap_or(state.chunk_size);
    let total_chunks = if req.total_size == 0 {
        1
    } else {
        u32::try_from(req.total_size.div_ceil(chunk_size))
            .map_err(|_| err_resp(StatusCode::PAYLOAD_TOO_LARGE, "文件分片数量超出限制"))?
    };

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
    .map_err(|e| {
        err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("保存上传会话失败: {e}"),
        )
    })?;

    let session_chunk_dir = ensure_safe_dir(&state.chunks_dir, Path::new(&upload_id)).await?;

    // 检查已上传成功的分片索引
    let mut uploaded_chunks = Vec::new();
    for idx in 0..total_chunks {
        let part_path = session_chunk_dir.join(format!("{idx}.part"));
        if let Ok(meta) = fs::symlink_metadata(&part_path).await {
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
            if meta.is_file() && !is_link_or_reparse(&meta) && meta.len() == expected_len {
                uploaded_chunks.push(idx);
            }
        }
    }

    Ok(Json(UploadInitResponse {
        upload_id,
        chunk_size,
        total_chunks,
        uploaded_chunks,
        filename: clean_filename,
        rel_path: target_rel_path,
    }))
}

async fn upload_chunk(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    AxumPath((upload_id, chunk_index)): AxumPath<(String, u32)>,
    req: Request,
) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    if upload_id.len() != 24 || !upload_id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(err_resp(StatusCode::BAD_REQUEST, "无效的上传会话编号"));
    }
    let _session_guard = state.session_locks.lock(&upload_id).await;
    let row = sqlx::query(
        "SELECT user_email, total_chunks, chunk_size, total_size FROM upload_sessions WHERE upload_id = ? AND expires_at > ?",
    )
    .bind(&upload_id)
    .bind(now_unix())
    .fetch_optional(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "上传会话不存在或已过期"))?;

    let owner_email: String = row.get("user_email");
    if owner_email != user.email {
        return Err(err_resp(StatusCode::FORBIDDEN, "无权操作他人的上传会话"));
    }

    let total_chunks: i64 = row.get("total_chunks");
    let max_chunk_size: i64 = row.get("chunk_size");
    let total_size: i64 = row.get("total_size");

    if chunk_index as i64 >= total_chunks {
        return Err(err_resp(StatusCode::BAD_REQUEST, "分片索引超出范围"));
    }
    let expected_size = if chunk_index as i64 + 1 == total_chunks {
        (total_size as u64).saturating_sub(chunk_index as u64 * max_chunk_size as u64)
    } else {
        max_chunk_size as u64
    };

    let session_chunk_dir = ensure_safe_dir(&state.chunks_dir, Path::new(&upload_id)).await?;

    let tmp_part_path =
        session_chunk_dir.join(format!("{chunk_index}.part-{}.tmp", rand::random::<u64>()));
    let final_part_path = session_chunk_dir.join(format!("{chunk_index}.part"));

    let _temp_guard = TempFileGuard(tmp_part_path.clone());
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_part_path)
        .await
        .map_err(|e| {
            err_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("创建分片失败: {e}"),
            )
        })?;

    let mut body_stream = req.into_body().into_data_stream();
    let mut written: u64 = 0;

    while let Some(chunk_res) = body_stream.next().await {
        let bytes = chunk_res
            .map_err(|e| err_resp(StatusCode::BAD_REQUEST, format!("读取网络流中断: {e}")))?;
        written = written.saturating_add(bytes.len() as u64);
        if written > expected_size {
            drop(file);
            let _ = fs::remove_file(&tmp_part_path).await;
            return Err(err_resp(
                StatusCode::PAYLOAD_TOO_LARGE,
                "单个分片大小超出限制",
            ));
        }
        file.write_all(&bytes).await.map_err(|e| {
            err_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("写入分片失败: {e}"),
            )
        })?;
    }
    file.flush()
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    drop(file);
    if written != expected_size {
        let _ = fs::remove_file(&tmp_part_path).await;
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "分片长度与上传会话不一致",
        ));
    }

    fs::rename(&tmp_part_path, &final_part_path)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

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
    if upload_id.len() != 24 || !upload_id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(err_resp(StatusCode::BAD_REQUEST, "无效的上传会话编号"));
    }
    let scope_row = sqlx::query("SELECT scope FROM upload_sessions WHERE upload_id = ?")
        .bind(&upload_id)
        .fetch_optional(&state.db)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "上传会话不存在"))?;
    let scope: String = scope_row.get("scope");
    let _root_guard = state
        .root_locks
        .lock(&scope_lock_key(&user.storage_dir, &scope))
        .await;
    let _session_guard = state.session_locks.lock(&upload_id).await;

    let row = sqlx::query(
        r#"
        SELECT user_email, scope, filename, target_rel_path, total_size, total_chunks, file_sha256
        FROM upload_sessions WHERE upload_id = ? AND expires_at > ?
        "#,
    )
    .bind(&upload_id)
    .bind(now_unix())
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
    let dir = rel.parent().unwrap_or_else(|| Path::new(""));
    state.invalidate_display_usage(&user, &scope).await;
    let parent = ensure_safe_dir(&base_root, dir).await?;
    if scope == "personal" {
        state
            .check_quota(&user, total_size as u64, &upload_id)
            .await?;
    }
    let assembling_path = parent.join(format!(
        ".upload-{upload_id}-{}.assembling",
        rand::random::<u64>()
    ));
    let _temp_guard = TempFileGuard(assembling_path.clone());
    let session_chunk_dir = checked_path(&state.chunks_dir, Path::new(&upload_id)).await?;

    let mut out_file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&assembling_path)
        .await
        .map_err(|e| {
            err_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("创建目标文件失败: {e}"),
            )
        })?;

    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; STREAM_BUF_SIZE];
    let mut merged_bytes: u64 = 0;

    for idx in 0..(total_chunks as u32) {
        let part_path = checked_path(&session_chunk_dir, Path::new(&format!("{idx}.part"))).await?;
        if !part_path.exists() {
            let _ = fs::remove_file(&assembling_path).await;
            return Err(i18n::error_code(
                StatusCode::BAD_REQUEST,
                "upload.chunk_missing", serde_json::json!({"index":idx}),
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
        return Err(i18n::error_code(
            StatusCode::BAD_REQUEST,
            "upload.hash_mismatch", serde_json::json!({"expected":expected_sha256,"actual":actual_sha256}),
        ));
    }

    let (filename, final_rel) = publish_staged(
        &state,
        &user,
        &scope,
        &base_root,
        dir,
        &filename,
        &assembling_path,
        &upload_id,
    )
    .await?;
    let target_rel_path = final_rel.to_string_lossy().replace('\\', "/");

    let _ = fs::remove_dir_all(&session_chunk_dir).await;
    let _ = sqlx::query("DELETE FROM upload_sessions WHERE upload_id = ?")
        .bind(&upload_id)
        .execute(&state.db)
        .await;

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

fn parse_single_range(raw: &str, total: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(raw) = raw.strip_prefix("bytes=") else {
        return Ok(None);
    };
    // Multi-range responses require multipart framing; ignore those ranges as HTTP permits.
    if raw.contains(',') {
        return Ok(None);
    }
    let (first, last) = raw.split_once('-').ok_or(())?;
    if total == 0 {
        return Err(());
    }
    if first.is_empty() {
        let suffix = last.parse::<u64>().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        return Ok(Some((total.saturating_sub(suffix), total - 1)));
    }
    let start = first.parse::<u64>().map_err(|_| ())?;
    let end = if last.is_empty() {
        total - 1
    } else {
        last.parse::<u64>().map_err(|_| ())?.min(total - 1)
    };
    if start >= total || start > end {
        return Err(());
    }
    Ok(Some((start, end)))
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

    if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        match parse_single_range(range_val, total_size) {
            Ok(Some((start, end))) => {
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
            Ok(None) => {}
            Err(()) => {
                return Err(Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{total_size}"))
                    .header(header::ACCEPT_RANGES, "bytes")
                    .body(Body::empty())
                    .unwrap())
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
    let full = checked_path(&base_root, &rel).await?;
    let filename = full
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("download.bin")
        .to_string();

    let is_inline = q.inline.unwrap_or(0) == 1;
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
    let _guard = state
        .root_locks
        .lock(&scope_lock_key(&user.storage_dir, &req.scope))
        .await;
    let base_root = state.resolve_scope_root(&user, &req.scope, true).await?;
    let rel = sanitize_rel_path(&req.path)?;
    if rel.as_os_str().is_empty() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "不能重命名根目录"));
    }
    let clean_new = req.new_name.trim();
    validate_filename(clean_new)?;

    let src = checked_path(&base_root, &rel).await?;
    if !src.exists() {
        return Err(err_resp(StatusCode::NOT_FOUND, "原文件或目录不存在"));
    }
    let parent = src.parent().unwrap_or(&base_root);
    let dst = parent.join(clean_new);
    if fs::symlink_metadata(&dst).await.is_ok() {
        return Err(err_resp(StatusCode::CONFLICT, "同名文件或目录已存在"));
    }

    state
        .revoke_path_shares(&user, &req.scope, &rel.to_string_lossy().replace('\\', "/"))
        .await?;

    state.invalidate_display_usage(&user, &req.scope).await;
    fs::rename(&src, &dst).await.map_err(|e| {
        err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("重命名失败: {e}"),
        )
    })?;

    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
struct CopyItemRequest {
    #[serde(default = "default_scope")]
    src_scope: String,
    src_path: String,
    target_dir: String,
}

#[derive(Deserialize)]
struct MoveItemsRequest {
    #[serde(default = "default_scope")]
    scope: String,
    paths: Vec<String>,
    target_dir: String,
}

fn normalized_move_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/").to_ascii_lowercase()
}

fn path_is_within(path: &str, ancestor: &str) -> bool {
    path == ancestor || path.strip_prefix(ancestor).is_some_and(|tail| tail.starts_with('/'))
}

async fn checked_exact_move_path(
    root: &Path, relative: &Path, listings: &mut HashMap<PathBuf, HashSet<OsString>>,
) -> Result<PathBuf, Response> {
    let full = checked_path(root, relative).await?;
    let mut parent = root.to_path_buf();
    for component in relative.components() {
        if !listings.contains_key(&parent) {
            verify_existing_chain(&parent).await?;
            let mut entries = fs::read_dir(&parent).await
                .map_err(|_| err_resp(StatusCode::NOT_FOUND, "文件或目录不存在"))?;
            let mut names = HashSet::new();
            while let Some(entry) = entries.next_entry().await
                .map_err(|_| err_resp(StatusCode::NOT_FOUND, "文件或目录不存在"))? {
                names.insert(entry.file_name());
            }
            listings.insert(parent.clone(), names);
        }
        // Bind mounts can resolve Unicode case aliases that Rust's ASCII path
        // checks and SQLite NOCASE cannot compare. Accept only actual spellings.
        if !listings[&parent].contains(component.as_os_str()) {
            return Err(err_resp(StatusCode::NOT_FOUND, "文件或目录不存在"));
        }
        parent.push(component);
    }
    Ok(full)
}

#[cfg(target_os = "linux")]
async fn move_source_contains_path(root: &Path, relative: &Path, source_id: (u64, u64)) -> bool {
    let mut candidate = relative;
    while !candidate.as_os_str().is_empty() {
        if let Ok(full) = checked_path(root, candidate).await {
            if let Ok(meta) = fs::symlink_metadata(full).await {
                if !is_link_or_reparse(&meta) && move_inode(&meta) == source_id { return true; }
            }
        }
        let Some(parent) = candidate.parent() else { break };
        candidate = parent;
    }
    false
}

#[cfg(target_os = "linux")]
async fn revoke_move_alias_shares(
    state: &DriveState, user: &AuthUser, scope: &str, root: &Path, source_id: (u64, u64),
) -> Result<(), Response> {
    let shares = sqlx::query("SELECT token, file_rel_path FROM share_links WHERE scope = ? AND (? = 'public' OR storage_dir = ?)")
        .bind(scope).bind(scope).bind(&user.storage_dir).fetch_all(&state.db).await
        .map_err(|error| err_resp(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    for share in shares {
        let path: String = share.get("file_rel_path");
        let Ok(relative) = sanitize_rel_path(&path) else { continue };
        if move_source_contains_path(root, &relative, source_id).await {
            sqlx::query("DELETE FROM share_links WHERE token = ?")
                .bind(share.get::<String, _>("token")).execute(&state.db).await
                .map_err(|error| err_resp(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
        }
    }
    Ok(())
}

async fn validate_move_tree(source: &Path) -> Result<(), Response> {
    let mut pending = vec![source.to_path_buf()];
    while let Some(path) = pending.pop() {
        let meta = fs::symlink_metadata(&path)
            .await
            .map_err(|_| err_resp(StatusCode::NOT_FOUND, "文件或目录不存在"))?;
        if is_link_or_reparse(&meta) || !(meta.is_file() || meta.is_dir()) {
            return Err(i18n::error_code(StatusCode::FORBIDDEN, "drive.move_unsafe_tree", serde_json::json!({})));
        }
        if meta.is_dir() {
            let mut entries = fs::read_dir(path).await
                .map_err(|_| i18n::error_code(StatusCode::FORBIDDEN, "drive.move_unreadable_tree", serde_json::json!({})))?;
            while let Some(entry) = entries.next_entry().await
                .map_err(|_| i18n::error_code(StatusCode::FORBIDDEN, "drive.move_unreadable_tree", serde_json::json!({})))? {
                pending.push(entry.path());
            }
        }
    }
    Ok(())
}

async fn atomic_move_without_replace(source: &Path, destination: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        let source = CString::new(source.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
        let destination = CString::new(destination.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
        tokio::task::spawn_blocking(move || {
            // The kernel must reject a destination created after the name check,
            // including existing empty directories. Ordinary rename can replace it.
            let result = unsafe {
                libc::renameat2(libc::AT_FDCWD, source.as_ptr(), libc::AT_FDCWD,
                    destination.as_ptr(), libc::RENAME_NOREPLACE)
            };
            if result == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
        }).await.map_err(std::io::Error::other)?
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (source, destination);
        Err(std::io::Error::from(std::io::ErrorKind::Unsupported))
    }
}

#[cfg(target_os = "linux")]
struct MoveTreeEntry {
    source: PathBuf,
    destination: PathBuf,
    source_id: (u64, u64),
    destination_id: (u64, u64),
    is_dir: bool,
}

#[cfg(target_os = "linux")]
fn move_inode(meta: &std::fs::Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (meta.dev(), meta.ino())
}

#[cfg(target_os = "linux")]
async fn rollback_move_targets(entries: &[MoveTreeEntry]) {
    for entry in entries.iter().rev() {
        let Some(parent) = entry.destination.parent() else { continue };
        if verify_existing_chain(parent).await.is_err() { continue; }
        let Ok(meta) = fs::symlink_metadata(&entry.destination).await else { continue };
        if move_inode(&meta) != entry.destination_id || meta.is_dir() != entry.is_dir { continue; }
        // Only remove identities created by this attempt, and only empty directories.
        // Never recursively delete a destination that another writer may have changed.
        if entry.is_dir { let _ = fs::remove_dir(&entry.destination).await; }
        else { let _ = fs::remove_file(&entry.destination).await; }
    }
}

#[cfg(target_os = "linux")]
async fn publish_move_tree(source: &Path, destination: &Path) -> std::io::Result<Vec<MoveTreeEntry>> {
    let mut entries = Vec::new();
    let mut pending = vec![(source.to_path_buf(), destination.to_path_buf())];
    let build = async {
        while let Some((source, destination)) = pending.pop() {
            verify_existing_chain(&source).await
                .map_err(|_| std::io::Error::from(std::io::ErrorKind::PermissionDenied))?;
            let meta = fs::symlink_metadata(&source).await?;
            if is_link_or_reparse(&meta) || !(meta.is_file() || meta.is_dir()) {
                return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
            }
            verify_existing_chain(destination.parent().ok_or(std::io::ErrorKind::InvalidInput)?).await
                .map_err(|_| std::io::Error::from(std::io::ErrorKind::PermissionDenied))?;
            if meta.is_dir() { fs::create_dir(&destination).await?; }
            else { fs::hard_link(&source, &destination).await?; }
            let destination_meta = fs::symlink_metadata(&destination).await?;
            entries.push(MoveTreeEntry {
                source: source.clone(), destination: destination.clone(),
                source_id: move_inode(&meta),
                destination_id: if meta.is_file() { move_inode(&meta) } else { move_inode(&destination_meta) },
                is_dir: meta.is_dir(),
            });
            if is_link_or_reparse(&destination_meta) || destination_meta.is_dir() != meta.is_dir()
                || (meta.is_file() && move_inode(&meta) != move_inode(&destination_meta)) {
                return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
            }
            if meta.is_dir() {
                let mut children = fs::read_dir(&source).await?;
                while let Some(child) = children.next_entry().await? {
                    pending.push((child.path(), destination.join(child.file_name())));
                }
            }
        }
        Ok(())
    }.await;
    if let Err(error) = build {
        rollback_move_targets(&entries).await;
        // Only retry a name collision if the destination root was never claimed.
        // A deeper conflict may leave externally created entries at this name.
        return Err(if entries.is_empty() { error } else { std::io::Error::other(error) });
    }
    Ok(entries)
}

#[cfg(target_os = "linux")]
async fn remove_move_sources(entries: &[MoveTreeEntry]) -> bool {
    for entry in entries.iter().rev() {
        let (Some(source_parent), Some(destination_parent)) = (entry.source.parent(), entry.destination.parent()) else { return false };
        if verify_existing_chain(source_parent).await.is_err() || verify_existing_chain(destination_parent).await.is_err() { return false; }
        let (Ok(source_meta), Ok(destination_meta)) = (
            fs::symlink_metadata(&entry.source).await,
            fs::symlink_metadata(&entry.destination).await,
        ) else { return false };
        if is_link_or_reparse(&source_meta) || is_link_or_reparse(&destination_meta)
            || move_inode(&source_meta) != entry.source_id || move_inode(&destination_meta) != entry.destination_id
            || source_meta.is_dir() != entry.is_dir || destination_meta.is_dir() != entry.is_dir
            || (!entry.is_dir && move_inode(&source_meta) != move_inode(&destination_meta)) { return false; }
        let removed = if entry.is_dir { fs::remove_dir(&entry.source).await }
            else { fs::remove_file(&entry.source).await };
        if removed.is_err() { return false; }
    }
    true
}

async fn finish_move_without_replace(
    source: &Path, destination: &Path, atomic_result: std::io::Result<()>,
) -> std::io::Result<bool> {
    match atomic_result {
        Ok(()) => Ok(true),
        #[cfg(target_os = "linux")]
        Err(error) if matches!(error.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS | libc::EOPNOTSUPP)) => {
            // Windows Docker bind mounts can reject renameat2 flags. Publish an
            // exclusive hard-link tree first, then unlink only matching source inodes.
            let entries = publish_move_tree(source, destination).await?;
            Ok(remove_move_sources(&entries).await)
        }
        Err(error) => Err(error),
    }
}

async fn move_without_replace(source: &Path, destination: &Path) -> std::io::Result<bool> {
    let atomic_result = atomic_move_without_replace(source, destination).await;
    finish_move_without_replace(source, destination, atomic_result).await
}

async fn move_one_item(
    state: &DriveState,
    user: &AuthUser,
    scope: &str,
    root: &Path,
    source_rel: &Path,
    target_dir: &Path,
    reservations: &[String],
) -> Result<(String, PathBuf), Response> {
    let source = checked_path(root, source_rel).await?;
    validate_move_tree(&source).await?;
    let source_key = normalized_move_path(source_rel);
    if reservations.iter().any(|path| path_is_within(&path.to_ascii_lowercase(), &source_key)) {
        return Err(i18n::error_code(StatusCode::CONFLICT, "drive.move_upload_active", serde_json::json!({})));
    }
    #[cfg(target_os = "linux")]
    let source_id = move_inode(&fs::symlink_metadata(&source).await
        .map_err(|_| err_resp(StatusCode::NOT_FOUND, "文件或目录不存在"))?);
    #[cfg(target_os = "linux")]
    for reservation in reservations {
        if let Ok(relative) = sanitize_rel_path(reservation) {
            if move_source_contains_path(root, &relative, source_id).await {
                return Err(i18n::error_code(StatusCode::CONFLICT, "drive.move_upload_active", serde_json::json!({})));
            }
        }
    }
    let filename = source_rel.file_name().and_then(|value| value.to_str())
        .ok_or_else(|| err_resp(StatusCode::BAD_REQUEST, "无效文件名"))?;
    if source_rel.parent().is_some_and(|parent| normalized_move_path(parent) == normalized_move_path(target_dir)) {
        return Ok((filename.to_string(), source_rel.to_path_buf()));
    }
    // Delete the records first, so even moving the same inode back cannot revive
    // an old share. A filesystem failure deliberately leaves those shares revoked.
    state.revoke_path_shares(user, scope, &source_rel.to_string_lossy().replace('\\', "/")).await?;
    #[cfg(target_os = "linux")]
    revoke_move_alias_shares(state, user, scope, root, source_id).await?;
    state.invalidate_display_usage(user, scope).await;
    loop {
        let (name, rel) = state.available_target(user, scope, root, target_dir, filename, "").await?;
        // Recheck the directory chain immediately before the atomic rename.
        checked_path(root, target_dir).await?;
        checked_path(root, source_rel).await?;
        match move_without_replace(&source, &root.join(&rel)).await {
            Ok(true) => return Ok((name, rel)),
            Ok(false) => return Err(i18n::error_code(StatusCode::CONFLICT, "drive.move_cleanup_incomplete", serde_json::json!({"path":rel.to_string_lossy().replace('\\', "/")}))),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(i18n::error_code(StatusCode::CONFLICT, "drive.move_failed", serde_json::json!({}))),
        }
    }
}

async fn move_items(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    Json(req): Json<MoveItemsRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    let _guard = state.root_locks.lock(&scope_lock_key(&user.storage_dir, &req.scope)).await;
    let root = state.resolve_scope_root(&user, &req.scope, true).await?;
    if req.paths.is_empty() {
        return Err(i18n::error_code(StatusCode::BAD_REQUEST, "drive.move_empty", serde_json::json!({})));
    }
    let target_dir = sanitize_rel_path(&req.target_dir)?;
    let mut listings = HashMap::new();
    let target = checked_exact_move_path(&root, &target_dir, &mut listings).await?;
    if !fs::symlink_metadata(&target).await
        .map_err(|_| err_resp(StatusCode::NOT_FOUND, "目录不存在"))?.is_dir() {
        return Err(i18n::error_code(StatusCode::BAD_REQUEST, "drive.move_target_directory", serde_json::json!({})));
    }
    let paths = req.paths.iter().map(|path| sanitize_rel_path(path)).collect::<Result<Vec<_>, _>>()?;
    let keys = paths.iter().map(|path| normalized_move_path(path)).collect::<Vec<_>>();
    let target_key = normalized_move_path(&target_dir);
    // Reject ambiguous batches before mutating any source; canonical components
    // also catch ./ aliases and case aliases on Windows bind mounts.
    for (index, key) in keys.iter().enumerate() {
        if key.is_empty() || path_is_within(&target_key, key) {
            return Err(i18n::error_code(StatusCode::BAD_REQUEST, "drive.move_invalid_destination", serde_json::json!({})));
        }
        if keys[..index].iter().any(|previous| path_is_within(key, previous) || path_is_within(previous, key)) {
            return Err(i18n::error_code(StatusCode::BAD_REQUEST, "drive.move_overlapping_sources", serde_json::json!({})));
        }
    }
    let mut source_checks = Vec::with_capacity(paths.len());
    for path in &paths {
        source_checks.push(checked_exact_move_path(&root, path, &mut listings).await.map(|_| ()));
    }
    let reservations: Vec<String> = sqlx::query_scalar("SELECT target_rel_path FROM upload_sessions WHERE scope = ? AND (? = 'public' OR storage_dir = ?) AND expires_at > ?")
        .bind(&req.scope).bind(&req.scope).bind(&user.storage_dir).bind(now_unix())
        .fetch_all(&state.db).await
        .map_err(|error| err_resp(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    let mut results = Vec::with_capacity(paths.len());
    let mut succeeded = 0usize;
    for ((original, path), source_check) in req.paths.iter().zip(paths.iter()).zip(source_checks) {
        let outcome = match source_check {
            Ok(()) => move_one_item(&state, &user, &req.scope, &root, path, &target_dir, &reservations).await,
            Err(response) => Err(response),
        };
        match outcome {
            Ok((filename, rel)) => {
                succeeded += 1;
                results.push(serde_json::json!({"path":original,"ok":true,"rel_path":rel.to_string_lossy().replace('\\', "/"),"filename":filename}));
            }
            Err(response) => {
                let body = axum::body::to_bytes(response.into_body(), 65536).await.unwrap_or_default();
                let body: serde_json::Value = serde_json::from_slice(&body).unwrap_or_else(|_| i18n::error_value(StatusCode::INTERNAL_SERVER_ERROR, "移动失败".into()));
                results.push(serde_json::json!({"path":original,"ok":false,"error":body["error"],"code":body["code"],"params":body["params"]}));
            }
        }
    }
    Ok(Json(serde_json::json!({"failed":results.len()-succeeded,"succeeded":succeeded,"results":results})))
}

async fn copy_to_personal_dir(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    Json(req): Json<CopyItemRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    let dst_key = scope_lock_key(&user.storage_dir, "personal");
    let src_key = scope_lock_key(&user.storage_dir, &req.src_scope);
    let mut keys = vec![dst_key, src_key];
    keys.sort();
    keys.dedup();
    let mut _guards = Vec::new();
    for key in keys {
        _guards.push(state.root_locks.lock(&key).await);
    }
    let src_root = state
        .resolve_scope_root(&user, &req.src_scope, false)
        .await?;
    let dst_root = state.resolve_scope_root(&user, "personal", true).await?;

    let src_rel = sanitize_rel_path(&req.src_path)?;
    let dst_dir_rel = sanitize_rel_path(&req.target_dir)?;

    let src_full = checked_path(&src_root, &src_rel).await?;
    if !src_full.is_file() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "仅支持复制单个文件"));
    }
    let fname = src_full
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| err_resp(StatusCode::BAD_REQUEST, "无效文件名"))?;

    let size = fs::metadata(&src_full)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .len();
    state.check_quota(&user, size, "").await?;
    state.invalidate_display_usage(&user, "personal").await;
    let dst_dir_full = ensure_safe_dir(&dst_root, &dst_dir_rel).await?;
    let staged = dst_dir_full.join(format!(".copy-{}.assembling", rand::random::<u64>()));
    let _temp_guard = TempFileGuard(staged.clone());
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&staged)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    fs::copy(&src_full, &staged).await.map_err(|e| {
        err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("复制文件失败: {e}"),
        )
    })?;
    let (filename, rel) = publish_staged(
        &state,
        &user,
        "personal",
        &dst_root,
        &dst_dir_rel,
        fname,
        &staged,
        "",
    )
    .await?;
    let out_rel = rel.to_string_lossy().replace('\\', "/");

    Ok(Json(crate::i18n::localize_message_body(serde_json::json!({
        "ok": true,
        "rel_path": out_rel,
        "filename": filename,
        "size": size,
        "message": format!("已复制到个人网盘: {}", out_rel)
    }))))
}

#[derive(Deserialize)]
struct CommitStagedRequest {
    staged_rel_path: String,
    target_dir: String,
    filename: String,
    #[serde(default = "default_scope")]
    scope: String,
}

async fn commit_staged_file(
    State(state): State<Arc<DriveState>>,
    headers: HeaderMap,
    Json(req): Json<CommitStagedRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    if req.scope != "personal" {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "任务产物仅可保存到个人目录",
        ));
    }
    validate_filename(&req.filename)?;
    let staged_rel = sanitize_rel_path(&req.staged_rel_path)?;
    if !staged_rel.starts_with("jobs_tmp") || staged_rel.components().count() < 3 {
        return Err(err_resp(StatusCode::BAD_REQUEST, "无效的任务暂存路径"));
    }
    let dir = sanitize_rel_path(&req.target_dir)?;
    if !dir.starts_with("downloads") && !dir.starts_with("applio") {
        return Err(err_resp(StatusCode::BAD_REQUEST, "无效的任务输出目录"));
    }
    let _guard = state
        .root_locks
        .lock(&scope_lock_key(&user.storage_dir, "personal"))
        .await;
    let staged = checked_path(&state.storage_root, &staged_rel).await?;
    let meta = fs::symlink_metadata(&staged)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if !meta.is_file() || is_link_or_reparse(&meta) {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "任务暂存文件必须是普通文件",
        ));
    }
    state.check_quota(&user, meta.len(), "").await?;
    let root = state.resolve_scope_root(&user, "personal", true).await?;
    state.invalidate_display_usage(&user, "personal").await;
    let (filename, rel) = publish_staged(
        &state,
        &user,
        "personal",
        &root,
        &dir,
        &req.filename,
        &staged,
        "",
    )
    .await?;
    Ok(Json(
        serde_json::json!({"ok": true, "filename": filename, "rel_path": rel.to_string_lossy().replace('\\', "/"), "size": meta.len()}),
    ))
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
    let _guard = state
        .root_locks
        .lock(&scope_lock_key(&user.storage_dir, &req.scope))
        .await;
    let base_root = state.resolve_scope_root(&user, &req.scope, false).await?;
    let rel = sanitize_rel_path(&req.path)?;
    let full = checked_path(&base_root, &rel).await?;

    let meta = fs::metadata(&full)
        .await
        .map_err(|_| err_resp(StatusCode::NOT_FOUND, "要分享的文件不存在"))?;
    if !meta.is_file() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "仅支持分享单个文件"));
    }

    let days = req
        .expires_in_days
        .clamp(1, state.max_share_days.clamp(1, 7));
    let now = now_unix();
    let expires_at = now + (days as i64) * 86400;

    let filename = full
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();

    let file_sha256 = compute_file_sha256(&full).await.map_err(|e| {
        err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("计算文件校验值失败: {e}"),
        )
    })?;
    let version = file_version(&meta);
    let after = fs::metadata(&full)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if version != file_version(&after) {
        return Err(err_resp(
            StatusCode::CONFLICT,
            "文件正在变化，请稍后创建分享",
        ));
    }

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
            filename, file_size, file_sha256, download_count, created_at, expires_at, file_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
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
    .bind(version)
    .execute(&state.db)
    .await
    .map_err(|e| {
        err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("创建分享链接失败: {e}"),
        )
    })?;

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

async fn validated_share(
    state: &DriveState,
    token: &str,
) -> Result<(SqliteRow, PathBuf, OwnedMutexGuard<()>), Response> {
    let row = sqlx::query("SELECT token, owner_email, scope, storage_dir, filename, file_rel_path, file_size, file_sha256, download_count, created_at, expires_at, file_version FROM share_links WHERE token = ?")
        .bind(token).fetch_optional(&state.db).await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "分享链接不存在或已被取消"))?;
    let scope: String = row.get("scope");
    let storage_dir: String = row.get("storage_dir");
    let guard = state
        .root_locks
        .lock(&scope_lock_key(&storage_dir, &scope))
        .await;
    let expires_at: i64 = row.get("expires_at");
    let path_result = async {
        if now_unix() >= expires_at { return Err(err_resp(StatusCode::GONE, "分享链接已过期")); }
        let base_rel = match scope.as_str() {
            "public" => PathBuf::from("public"),
            "personal" => { validate_filename(&storage_dir)?; Path::new("users").join(&storage_dir) },
            _ => return Err(err_resp(StatusCode::GONE, "无效的分享目录")),
        };
        let base = checked_path(&state.storage_root, &base_rel).await?;
        let rel: String = row.get("file_rel_path");
        let full = checked_path(&base, &sanitize_rel_path(&rel)?).await?;
        let meta = fs::metadata(&full).await
            .map_err(|_| err_resp(StatusCode::GONE, "分享文件已不存在"))?;
        if !meta.is_file() || meta.len() != row.get::<i64, _>("file_size") as u64 {
            return Err(err_resp(StatusCode::GONE, "分享文件已被替换"));
        }
        let version = file_version(&meta);
        match row.get::<Option<String>, _>("file_version") {
            Some(saved) if saved != version => return Err(err_resp(StatusCode::GONE, "分享文件已被替换或修改")),
            Some(_) => {}
            None => {
                // Old databases have only a checksum; verify it before adopting a version.
                let hash = compute_file_sha256(&full).await
                    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
                let after = fs::metadata(&full).await
                    .map_err(|_| err_resp(StatusCode::GONE, "分享文件已不存在"))?;
                if hash != row.get::<String, _>("file_sha256") || file_version(&after) != version {
                    return Err(err_resp(StatusCode::GONE, "原分享文件已变化"));
                }
                sqlx::query("UPDATE share_links SET file_version = ? WHERE token = ? AND file_version IS NULL")
                    .bind(&version).bind(token).execute(&state.db).await
                    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            }
        }
        Ok(full)
    }.await;
    match path_result {
        Ok(full) => Ok((row, full, guard)),
        Err(resp) if resp.status().is_server_error() => Err(resp),
        Err(_) => {
            sqlx::query("DELETE FROM share_links WHERE token = ?")
                .bind(token)
                .execute(&state.db)
                .await
                .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            Err(err_resp(
                StatusCode::GONE,
                "分享已失效：文件已变化、移除或链接已过期",
            ))
        }
    }
}

async fn public_share_info(
    State(state): State<Arc<DriveState>>,
    AxumPath(token): AxumPath<String>,
) -> Result<Json<ShareItem>, Response> {
    let (row, _full, _guard) = validated_share(&state, &token).await?;

    let expires_at: i64 = row.get("expires_at");
    if now_unix() > expires_at {
        return Err(err_resp(
            StatusCode::GONE,
            "该分享链接已超过有效期（最长 7 天）",
        ));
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
    let (row, full, _guard) = validated_share(&state, &token).await?;

    let expires_at: i64 = row.get("expires_at");
    if now_unix() > expires_at {
        return Err(err_resp(StatusCode::GONE, "该分享链接已过期"));
    }

    let filename: String = row.get("filename");

    // 仅在非 Range 或 Range 起始为 0 时累加下载次数
    let is_initial_request = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.starts_with("bytes=0-"))
        .unwrap_or(true);
    if is_initial_request {
        let _ = sqlx::query(
            "UPDATE share_links SET download_count = download_count + 1 WHERE token = ?",
        )
        .bind(&token)
        .execute(&state.db)
        .await;
    }

    stream_file_with_range(&full, &filename, &headers, false).await
}

async fn init_drive_db(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query("PRAGMA journal_mode = WAL;")
        .execute(pool)
        .await?;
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
            file_version TEXT,
            download_count INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
        );
        "#,
    )
    .execute(pool)
    .await?;

    let columns = sqlx::query("PRAGMA table_info(share_links)")
        .fetch_all(pool)
        .await?;
    if !columns
        .iter()
        .any(|row| row.get::<String, _>("name") == "file_version")
    {
        sqlx::query("ALTER TABLE share_links ADD COLUMN file_version TEXT")
            .execute(pool)
            .await?;
    }

    Ok(())
}

async fn cleanup_expired(state: &DriveState) -> Result<(), sqlx::Error> {
    let now = now_unix();
    let rows = sqlx::query("SELECT upload_id FROM upload_sessions WHERE expires_at <= ?")
        .bind(now)
        .fetch_all(&state.db)
        .await?;
    for row in rows {
        let id: String = row.get("upload_id");
        let _guard = state.session_locks.lock(&id).await;
        let result =
            sqlx::query("DELETE FROM upload_sessions WHERE upload_id = ? AND expires_at <= ?")
                .bind(&id)
                .bind(now)
                .execute(&state.db)
                .await?;
        if result.rows_affected() > 0 && id.len() == 24 && id.bytes().all(|c| c.is_ascii_hexdigit())
        {
            if let Ok(path) = checked_path(&state.chunks_dir, Path::new(&id)).await {
                let _ = fs::remove_dir_all(path).await;
            }
        }
    }
    sqlx::query("DELETE FROM share_links WHERE expires_at <= ?")
        .bind(now)
        .execute(&state.db)
        .await?;
    Ok(())
}

fn drive_router(state: Arc<DriveState>) -> Router {
    Router::new()
        .route(
            "/api/drive/health",
            get(|| async { Json(serde_json::json!({"status": "ok", "service": "drive"})) }),
        )
        .route("/api/drive/files", get(list_files))
        .route("/api/drive/mkdir", post(create_folder))
        .route("/api/drive/rename", post(rename_item))
        .route("/api/drive/move", post(move_items))
        .route("/api/drive/copy", post(copy_to_personal_dir))
        .route("/api/drive/internal/commit", post(commit_staged_file))
        .route("/api/drive/internal/commit-directory", post(import_directory::commit))
        .route("/api/drive/item", delete(delete_item))
        .route("/api/drive/upload/init", post(upload_init))
        .route(
            "/api/drive/upload/chunk/:upload_id/:chunk_index",
            put(upload_chunk),
        )
        .route(
            "/api/drive/upload/complete/:upload_id",
            post(upload_complete),
        )
        .route("/api/drive/download", get(download_file))
        .route(
            "/api/drive/shares",
            get(list_my_shares).post(create_share_link),
        )
        .route("/api/drive/shares/:token", delete(delete_share_link))
        .route("/api/public/share/:token/info", get(public_share_info))
        .route(
            "/api/public/share/:token/download",
            get(public_share_download),
        )
        .layer(CorsLayer::permissive())
        .layer(axum::middleware::from_fn(i18n::internal_middleware))
        .with_state(state)
}

#[tokio::main]
async fn main() {
    let project = project_root();
    verify_existing_chain(&project)
        .await
        .expect("Project root cannot contain links");
    std::env::set_current_dir(&project).expect("Failed to enter project directory");
    let env_file = project.join(".env");
    if env_file.exists() {
        verify_existing_chain(&env_file)
            .await
            .expect(".env must be a regular project file");
        dotenvy::from_path(&env_file).expect("Failed to load project .env");
    }
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let storage_root = anchored_path(
        &project,
        &PathBuf::from(
            std::env::var("STORAGE_ROOT_PATH").unwrap_or_else(|_| "./storage".to_string()),
        ),
    )
    .expect("Storage must stay within project");
    let data_dir = anchored_path(
        &project,
        &PathBuf::from(
            std::env::var("DRIVE_DATA_DIR").unwrap_or_else(|_| "./services/drive/data".to_string()),
        ),
    )
    .expect("Drive data must stay within project");
    let storage_root = ensure_safe_dir(&project, storage_root.strip_prefix(&project).unwrap())
        .await
        .expect("Failed to create safe storage root");
    let data_dir = ensure_safe_dir(&project, data_dir.strip_prefix(&project).unwrap())
        .await
        .expect("Failed to create safe drive data directory");
    let chunks_dir = ensure_safe_dir(&data_dir, Path::new("chunks_tmp"))
        .await
        .expect("Failed to create chunks directory");
    let temp_dir = ensure_safe_dir(&data_dir, Path::new("tmp"))
        .await
        .expect("Failed to create drive temp directory");
    for name in ["TMPDIR", "TMP", "TEMP", "SQLITE_TMPDIR"] {
        std::env::set_var(name, &temp_dir);
    }

    let db_url = std::env::var("DRIVE_DATABASE_URL").unwrap_or_else(|_| {
        let db_file = data_dir.join("drive.db");
        format!(
            "sqlite://{}?mode=rwc",
            db_file.to_string_lossy().replace('\\', "/")
        )
    });

    let options = SqliteConnectOptions::from_str(&db_url).expect("Invalid DRIVE_DATABASE_URL");
    let db_file =
        anchored_path(&project, options.get_filename()).expect("Database must stay within project");
    let parent = db_file
        .parent()
        .expect("Database requires a parent directory");
    ensure_safe_dir(&project, parent.strip_prefix(&project).unwrap())
        .await
        .expect("Unsafe database directory");
    if fs::symlink_metadata(&db_file).await.is_ok() {
        verify_existing_chain(&db_file)
            .await
            .expect("Unsafe database file");
    }
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut name = db_file.as_os_str().to_os_string();
        name.push(suffix);
        let side_file = PathBuf::from(name);
        if fs::symlink_metadata(&side_file).await.is_ok() {
            verify_existing_chain(&side_file)
                .await
                .expect("Unsafe SQLite side file");
        }
    }
    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .connect_with(options.filename(db_file))
        .await
        .expect("Failed to connect to drive.db");

    init_drive_db(&pool).await.expect("Failed to init drive.db");

    let chunk_size = std::env::var("UPLOAD_CHUNK_SIZE_BYTES")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|size| *size > 0)
        .unwrap_or(8 * 1024 * 1024);

    let max_share_days = std::env::var("MAX_SHARE_LINK_DAYS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(7)
        .clamp(1, 7);

    let port = std::env::var("DRIVE_INTERNAL_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(3001);

    let state = Arc::new(DriveState {
        db: pool,
        storage_root,
        chunks_dir,
        chunk_size,
        max_share_days,
        root_locks: Arc::new(KeyedLocks::default()),
        session_locks: Arc::new(KeyedLocks::default()),
        display_usage_cache: Arc::new(DisplayUsageCache::default()),
    });

    // 后台定时清理过期未完成的分片与过期分享记录
    let clean_state = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(1800));
        loop {
            interval.tick().await;
            if let Err(e) = cleanup_expired(&clean_state).await {
                error!("drive cleanup failed: {e}");
            }
        }
    });

    let app = drive_router(state);

    let bind_ip = std::env::var("DRIVE_BIND_ADDR")
        .unwrap_or_else(|_| "127.0.0.1".to_string())
        .parse::<std::net::IpAddr>()
        .expect("Invalid DRIVE_BIND_ADDR");
    let addr = SocketAddr::from((bind_ip, port));
    info!("open-service-drive listening on {}", addr);
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    if let Err(e) = axum::serve(listener, app).await {
        error!("drive server error: {}", e);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use tower::ServiceExt;

    struct TestEnv {
        root: PathBuf,
        state: Arc<DriveState>,
    }

    impl TestEnv {
        async fn new(chunk_size: u64) -> Self {
            let root = project_root()
                .join("target/drive-tests")
                .join(format!("open-service-drive-test-{}", rand::random::<u64>()));
            let project = project_root();
            ensure_safe_dir(&project, root.strip_prefix(&project).unwrap())
                .await
                .unwrap();
            ensure_safe_dir(&root, Path::new("storage")).await.unwrap();
            ensure_safe_dir(&root, Path::new("chunks")).await.unwrap();
            let db = SqlitePoolOptions::new()
                .max_connections(1)
                .connect("sqlite::memory:")
                .await
                .unwrap();
            init_drive_db(&db).await.unwrap();
            let state = Arc::new(DriveState {
                db,
                storage_root: root.join("storage"),
                chunks_dir: root.join("chunks"),
                chunk_size,
                max_share_days: 7,
                root_locks: Arc::new(KeyedLocks::default()),
                session_locks: Arc::new(KeyedLocks::default()),
                display_usage_cache: Arc::new(DisplayUsageCache::default()),
            });
            Self { root, state }
        }

        fn personal(&self) -> PathBuf {
            self.state.storage_root.join("users/alice")
        }
    }

    impl Drop for TestEnv {
        fn drop(&mut self) {
            if self
                .root
                .starts_with(project_root().join("target/drive-tests"))
                && self
                    .root
                    .file_name()
                    .is_some_and(|v| v.to_string_lossy().starts_with("open-service-drive-test-"))
            {
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }
    }

    fn auth_headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("x-auth-email", "alice@example.test"),
            ("x-auth-role", "user"),
            ("x-auth-storage-dir", "alice"),
            ("x-auth-quota-gb", "1"),
        ] {
            headers.insert(name, HeaderValue::from_static(value));
        }
        headers
    }

    async fn call(
        state: &Arc<DriveState>,
        method: &str,
        path: &str,
        headers: HeaderMap,
        body: Vec<u8>,
    ) -> Response {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .body(Body::from(body))
            .unwrap();
        *request.headers_mut() = headers;
        drive_router(state.clone()).oneshot(request).await.unwrap()
    }

    async fn api(env: &TestEnv, method: &str, path: &str, data: serde_json::Value) -> Response {
        let mut headers = auth_headers();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        call(
            &env.state,
            method,
            path,
            headers,
            serde_json::to_vec(&data).unwrap(),
        )
        .await
    }

    async fn json(resp: Response, expected: StatusCode) -> serde_json::Value {
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        assert_eq!(status, expected, "{}", String::from_utf8_lossy(&bytes));
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn init(env: &TestEnv, filename: &str, bytes: &[u8]) -> serde_json::Value {
        json(api(env, "POST", "/api/drive/upload/init", serde_json::json!({
            "filename": filename, "total_size": bytes.len(), "file_sha256": hex::encode(Sha256::digest(bytes)),
        })).await, StatusCode::OK).await
    }

    async fn prepare(env: &TestEnv, filename: &str, bytes: &[u8]) -> String {
        let info = init(env, filename, bytes).await;
        let id = info["upload_id"].as_str().unwrap();
        let chunks = bytes
            .chunks(env.state.chunk_size as usize)
            .collect::<Vec<_>>();
        let chunks = if chunks.is_empty() {
            vec![&[][..]]
        } else {
            chunks
        };
        for (index, chunk) in chunks.iter().enumerate() {
            json(
                call(
                    &env.state,
                    "PUT",
                    &format!("/api/drive/upload/chunk/{id}/{index}"),
                    auth_headers(),
                    chunk.to_vec(),
                )
                .await,
                StatusCode::OK,
            )
            .await;
        }
        id.into()
    }

    async fn finish(env: &TestEnv, id: &str) -> serde_json::Value {
        json(
            api(
                env,
                "POST",
                &format!("/api/drive/upload/complete/{id}"),
                serde_json::Value::Null,
            )
            .await,
            StatusCode::OK,
        )
        .await
    }

    async fn share(env: &TestEnv, path: &str) -> String {
        json(
            api(
                env,
                "POST",
                "/api/drive/shares",
                serde_json::json!({"path": path}),
            )
            .await,
            StatusCode::OK,
        )
        .await["token"]
            .as_str()
            .unwrap()
            .into()
    }

    fn display_scans(env: &TestEnv) -> usize {
        env.state
            .display_usage_cache
            .scans
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    async fn listing(env: &TestEnv, uri: &str, headers: HeaderMap) -> serde_json::Value {
        json(
            call(&env.state, "GET", uri, headers, Vec::new()).await,
            StatusCode::OK,
        )
        .await
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_directory_initialization_keeps_boundary_checks() {
        let env = TestEnv::new(8).await;
        for round in 0..3 {
            let barrier = Arc::new(tokio::sync::Barrier::new(32));
            let tasks = (0..32).map(|index| {
                let barrier = barrier.clone();
                let root = env.state.storage_root.clone();
                tokio::spawn(async move {
                    barrier.wait().await;
                    let relative =
                        PathBuf::from(format!("cold-{round}/shared/nested/child-{index}"));
                    ensure_safe_dir(&root, &relative)
                        .await
                        .map_err(|response| response.status())
                })
            });
            for result in futures_util::future::join_all(tasks).await {
                let path = result.unwrap().unwrap();
                assert!(path.is_dir());
            }
        }

        let root = &env.state.storage_root;
        fs::write(root.join("not-a-directory"), b"kept")
            .await
            .unwrap();
        let response = ensure_safe_dir(root, Path::new("not-a-directory/child"))
            .await
            .unwrap_err();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(fs::read(root.join("not-a-directory")).await.unwrap(), b"kept");
    }

    #[tokio::test]
    async fn concurrent_lists_reuse_usage_scan_and_expire_without_caching_items() {
        let env = TestEnv::new(8).await;
        fs::create_dir_all(env.personal().join("nested"))
            .await
            .unwrap();
        fs::write(env.personal().join("root.txt"), b"abc")
            .await
            .unwrap();
        fs::write(env.personal().join("nested/child.txt"), b"data")
            .await
            .unwrap();
        fs::create_dir_all(env.state.storage_root.join("public"))
            .await
            .unwrap();
        let paths = [
            "/api/drive/files",
            "/api/drive/files?path=nested",
            "/api/drive/files?scope=public",
        ];
        let responses = futures_util::future::join_all(
            (0..12).map(|i| listing(&env, paths[i % paths.len()], auth_headers())),
        )
        .await;
        assert!(responses.iter().all(|r| r["used_bytes"] == 7));
        assert_eq!(display_scans(&env), 1);

        // An external writer is outside Drive's locks: only the usage estimate
        // may lag for the TTL; directory entries must still be read immediately.
        fs::write(env.personal().join("nested/new.txt"), b"fresh")
            .await
            .unwrap();
        let fresh_items = listing(&env, paths[1], auth_headers()).await;
        assert_eq!(fresh_items["used_bytes"], 7);
        assert!(fresh_items["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["name"] == "new.txt"));
        assert_eq!(display_scans(&env), 1);

        tokio::time::sleep(DISPLAY_USAGE_TTL + Duration::from_millis(30)).await;
        let expired = listing(&env, paths[0], auth_headers()).await;
        assert_eq!(expired["used_bytes"], 12);
        assert_eq!(display_scans(&env), 2);
    }

    #[tokio::test]
    async fn display_usage_is_isolated_by_user_and_public_mutations() {
        let env = TestEnv::new(8).await;
        let bob_root = env.state.storage_root.join("users/bob");
        let public_root = env.state.storage_root.join("public");
        for path in [&env.personal(), &bob_root, &public_root] {
            fs::create_dir_all(path).await.unwrap();
        }
        fs::write(env.personal().join("alice.txt"), b"abc")
            .await
            .unwrap();
        fs::write(bob_root.join("bob.txt"), b"1234567")
            .await
            .unwrap();
        fs::write(public_root.join("common.txt"), b"public data")
            .await
            .unwrap();
        let mut bob = auth_headers();
        bob.insert("x-auth-email", HeaderValue::from_static("bob@example.test"));
        bob.insert("x-auth-storage-dir", HeaderValue::from_static("bob"));
        bob.insert("x-auth-quota-gb", HeaderValue::from_static("2"));
        let uri = "/api/drive/files?scope=public";
        let alice_view = listing(&env, uri, auth_headers()).await;
        let bob_view = listing(&env, uri, bob.clone()).await;
        assert_eq!(alice_view["used_bytes"], 3);
        assert_eq!(bob_view["used_bytes"], 7);
        assert_eq!(bob_view["quota_bytes"], 2u64 * 1024 * 1024 * 1024);
        assert_eq!(
            listing(&env, "/api/drive/files", auth_headers()).await["used_bytes"],
            3
        );
        assert_eq!(display_scans(&env), 2);

        let mut admin = auth_headers();
        admin.insert("x-auth-role", HeaderValue::from_static("admin"));
        admin.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        json(
            call(
                &env.state,
                "POST",
                "/api/drive/mkdir",
                admin,
                serde_json::to_vec(&serde_json::json!({"scope": "public", "path": "new"})).unwrap(),
            )
            .await,
            StatusCode::OK,
        )
        .await;
        let updated_public = listing(&env, uri, auth_headers()).await;
        assert!(updated_public["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["name"] == "new"));
        assert_eq!(updated_public["used_bytes"], 3);
        assert_eq!(display_scans(&env), 2);

        json(
            call(
                &env.state,
                "DELETE",
                "/api/drive/item?path=bob.txt",
                bob.clone(),
                Vec::new(),
            )
            .await,
            StatusCode::OK,
        )
        .await;
        assert_eq!(listing(&env, uri, auth_headers()).await["used_bytes"], 3);
        assert_eq!(display_scans(&env), 2);
        assert_eq!(listing(&env, uri, bob).await["used_bytes"], 0);
        assert_eq!(display_scans(&env), 3);
    }

    #[tokio::test]
    async fn file_mutations_invalidate_display_usage_before_the_ttl() {
        let env = TestEnv::new(8).await;
        fs::create_dir_all(env.personal()).await.unwrap();
        fs::write(env.personal().join("original.txt"), b"abc")
            .await
            .unwrap();
        let uri = "/api/drive/files";
        assert_eq!(listing(&env, uri, auth_headers()).await["used_bytes"], 3);
        let mut expected_scans = 1;

        json(
            api(
                &env,
                "POST",
                "/api/drive/mkdir",
                serde_json::json!({"path": "empty"}),
            )
            .await,
            StatusCode::OK,
        )
        .await;
        let dirs = listing(&env, uri, auth_headers()).await;
        assert!(dirs["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["name"] == "empty"));
        expected_scans += 1;
        assert_eq!(display_scans(&env), expected_scans);

        let id = prepare(&env, "uploaded.txt", b"data").await;
        assert_eq!(listing(&env, uri, auth_headers()).await["used_bytes"], 3);
        expected_scans += 1;
        assert_eq!(display_scans(&env), expected_scans);
        finish(&env, &id).await;
        assert_eq!(listing(&env, uri, auth_headers()).await["used_bytes"], 7);
        expected_scans += 1;
        assert_eq!(display_scans(&env), expected_scans);

        json(
            api(
                &env,
                "POST",
                "/api/drive/rename",
                serde_json::json!({"path": "uploaded.txt", "new_name": "renamed.txt"}),
            )
            .await,
            StatusCode::OK,
        )
        .await;
        let renamed = listing(&env, uri, auth_headers()).await;
        assert!(renamed["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["name"] == "renamed.txt"));
        expected_scans += 1;
        assert_eq!(display_scans(&env), expected_scans);

        json(
            api(
                &env,
                "POST",
                "/api/drive/copy",
                serde_json::json!({"src_path": "renamed.txt", "target_dir": ""}),
            )
            .await,
            StatusCode::OK,
        )
        .await;
        assert_eq!(listing(&env, uri, auth_headers()).await["used_bytes"], 11);
        expected_scans += 1;
        assert_eq!(display_scans(&env), expected_scans);

        let jobs = env.state.storage_root.join("jobs_tmp/cache-test");
        fs::create_dir_all(&jobs).await.unwrap();
        fs::write(jobs.join("output.txt"), b"task").await.unwrap();
        json(api(&env, "POST", "/api/drive/internal/commit", serde_json::json!({"staged_rel_path": "jobs_tmp/cache-test/output.txt", "target_dir": "downloads", "filename": "output.txt"})).await, StatusCode::OK).await;
        assert_eq!(listing(&env, uri, auth_headers()).await["used_bytes"], 15);
        expected_scans += 1;
        assert_eq!(display_scans(&env), expected_scans);

        json(
            api(
                &env,
                "DELETE",
                "/api/drive/item?path=original.txt",
                serde_json::Value::Null,
            )
            .await,
            StatusCode::OK,
        )
        .await;
        assert_eq!(listing(&env, uri, auth_headers()).await["used_bytes"], 12);
        expected_scans += 1;
        assert_eq!(display_scans(&env), expected_scans);
    }

    #[tokio::test]
    async fn stale_display_usage_never_bypasses_live_usage_and_reservations() {
        let env = TestEnv::new(8 * 1024 * 1024).await;
        let id = prepare(&env, "complete.txt", b"data").await;
        let quota = 1024u64 * 1024 * 1024;
        let pending = serde_json::json!({"filename": "pending.bin", "total_size": quota - 10, "file_sha256": "a".repeat(64)});
        json(
            api(&env, "POST", "/api/drive/upload/init", pending).await,
            StatusCode::OK,
        )
        .await;
        assert_eq!(
            listing(&env, "/api/drive/files", auth_headers()).await["used_bytes"],
            0
        );
        let request = |name, size| serde_json::json!({"filename": name, "total_size": size, "file_sha256": "b".repeat(64)});
        json(
            api(
                &env,
                "POST",
                "/api/drive/upload/init",
                request("reserved-only.bin", 7),
            )
            .await,
            StatusCode::PAYLOAD_TOO_LARGE,
        )
        .await;

        // Small real files plus a real large reservation exercise the quota edge
        // without allocating gigabytes of test data.
        fs::write(env.personal().join("external.txt"), b"12345678")
            .await
            .unwrap();
        assert_eq!(
            listing(&env, "/api/drive/files", auth_headers()).await["used_bytes"],
            0
        );
        json(
            api(
                &env,
                "POST",
                "/api/drive/upload/init",
                request("new.bin", 1),
            )
            .await,
            StatusCode::PAYLOAD_TOO_LARGE,
        )
        .await;
        json(
            api(
                &env,
                "POST",
                "/api/drive/copy",
                serde_json::json!({"src_path": "external.txt", "target_dir": ""}),
            )
            .await,
            StatusCode::PAYLOAD_TOO_LARGE,
        )
        .await;
        let jobs = env.state.storage_root.join("jobs_tmp/quota-test");
        fs::create_dir_all(&jobs).await.unwrap();
        fs::write(jobs.join("output.txt"), b"x").await.unwrap();
        json(api(&env, "POST", "/api/drive/internal/commit", serde_json::json!({"staged_rel_path": "jobs_tmp/quota-test/output.txt", "target_dir": "downloads", "filename": "output.txt"})).await, StatusCode::PAYLOAD_TOO_LARGE).await;
        json(
            api(
                &env,
                "POST",
                &format!("/api/drive/upload/complete/{id}"),
                serde_json::Value::Null,
            )
            .await,
            StatusCode::PAYLOAD_TOO_LARGE,
        )
        .await;
        assert_eq!(display_scans(&env), 1);
        assert!(!env.personal().join("complete.txt").exists());
        assert!(jobs.join("output.txt").exists());
    }

    #[test]
    fn validates_cross_platform_paths_and_names() {
        for path in [
            "../x",
            "/etc/passwd",
            "C:/file",
            "x\\y",
            "file:stream",
            "a/../../b",
            "NUL.txt",
            "dir/COM1",
            "a\0b",
            "trailing.",
        ] {
            assert!(sanitize_rel_path(path).is_err(), "accepted {path:?}");
        }
        assert_eq!(
            sanitize_rel_path("a/b.txt").unwrap(),
            PathBuf::from("a/b.txt")
        );
        assert_eq!(numbered_filename("archive.tar.gz", 2), "archive.tar(2).gz");
        let mut headers = auth_headers();
        for value in ["../alice", "F:\\private", "alice:stream", ".."] {
            headers.insert("x-auth-storage-dir", HeaderValue::from_str(value).unwrap());
            assert!(extract_auth_user(&headers).is_err());
        }
    }

    #[test]
    fn range_parser_covers_suffix_open_and_invalid_ranges() {
        assert_eq!(parse_single_range("bytes=-4", 10), Ok(Some((6, 9))));
        assert_eq!(parse_single_range("bytes=-100", 10), Ok(Some((0, 9))));
        assert_eq!(parse_single_range("bytes=4-", 10), Ok(Some((4, 9))));
        assert_eq!(parse_single_range("bytes=4-100", 10), Ok(Some((4, 9))));
        for range in ["bytes=10-", "bytes=5-3", "bytes=-0", "bytes=-", "bytes=a-4"] {
            assert!(parse_single_range(range, 10).is_err(), "{range}");
        }
        assert!(parse_single_range("bytes=0-", 0).is_err());
        assert_eq!(parse_single_range("bytes=0-1,4-5", 10), Ok(None));
    }

    #[tokio::test]
    async fn same_name_uploads_reserve_names_and_never_overwrite() {
        let env = TestEnv::new(8).await;
        let (a, b) = tokio::join!(
            prepare(&env, "a.txt", b"first"),
            prepare(&env, "a.txt", b"second")
        );
        let (a, b) = tokio::join!(finish(&env, &a), finish(&env, &b));
        assert_ne!(a["rel_path"], b["rel_path"]);
        let mut names = vec![
            a["filename"].as_str().unwrap(),
            b["filename"].as_str().unwrap(),
        ];
        names.sort();
        assert_eq!(names, vec!["a(1).txt", "a.txt"]);
        assert_eq!(
            fs::read(env.personal().join(a["rel_path"].as_str().unwrap()))
                .await
                .unwrap(),
            b"first"
        );
        assert_eq!(
            fs::read(env.personal().join(b["rel_path"].as_str().unwrap()))
                .await
                .unwrap(),
            b"second"
        );
        let id = prepare(&env, "a.txt", b"third").await;
        assert_eq!(finish(&env, &id).await["filename"], "a(2).txt");
    }

    #[tokio::test]
    async fn resume_retains_reserved_name_and_completed_chunks() {
        let env = TestEnv::new(4).await;
        let id = prepare(&env, "a.txt", b"existing").await;
        finish(&env, &id).await;
        let first = init(&env, "a.txt", b"newbytes").await;
        let id = first["upload_id"].as_str().unwrap();
        json(
            call(
                &env.state,
                "PUT",
                &format!("/api/drive/upload/chunk/{id}/0"),
                auth_headers(),
                b"newb".to_vec(),
            )
            .await,
            StatusCode::OK,
        )
        .await;
        let second = init(&env, "a.txt", b"newbytes").await;
        assert_eq!(first["upload_id"], second["upload_id"]);
        assert_eq!(second["filename"], "a(1).txt");
        assert_eq!(second["uploaded_chunks"], serde_json::json!([0]));
        json(
            call(
                &env.state,
                "PUT",
                &format!("/api/drive/upload/chunk/{id}/1"),
                auth_headers(),
                b"ytes".to_vec(),
            )
            .await,
            StatusCode::OK,
        )
        .await;
        assert_eq!(finish(&env, id).await["filename"], "a(1).txt");
    }

    #[tokio::test]
    async fn simultaneous_completions_do_not_corrupt_files_or_existing_assembling_file() {
        let env = TestEnv::new(4).await;
        let mp3 = prepare(&env, "sound.mp3", b"audio one").await;
        let wav = prepare(&env, "sound.wav", b"audio two").await;
        fs::write(env.personal().join("sound.assembling"), b"keep")
            .await
            .unwrap();
        tokio::join!(finish(&env, &mp3), finish(&env, &wav));
        assert_eq!(
            fs::read(env.personal().join("sound.assembling"))
                .await
                .unwrap(),
            b"keep"
        );
        assert_eq!(
            fs::read(env.personal().join("sound.mp3")).await.unwrap(),
            b"audio one"
        );
        assert_eq!(
            fs::read(env.personal().join("sound.wav")).await.unwrap(),
            b"audio two"
        );
        let id = prepare(&env, "once.txt", b"once").await;
        let uri = format!("/api/drive/upload/complete/{id}");
        let (one, two) = tokio::join!(
            api(&env, "POST", &uri, serde_json::Value::Null),
            api(&env, "POST", &uri, serde_json::Value::Null)
        );
        let mut statuses = vec![one.status().as_u16(), two.status().as_u16()];
        statuses.sort();
        assert_eq!(statuses, vec![200, 404]);
        assert_eq!(
            fs::read(env.personal().join("once.txt")).await.unwrap(),
            b"once"
        );
    }

    #[tokio::test]
    async fn reservations_enforce_quota_and_cleanup_releases_space() {
        let env = TestEnv::new(8 * 1024 * 1024).await;
        let data = |name| serde_json::json!({"filename": name, "total_size": 600 * 1024 * 1024, "file_sha256": "a".repeat(64)});
        let (a, b) = tokio::join!(
            api(&env, "POST", "/api/drive/upload/init", data("a.bin")),
            api(&env, "POST", "/api/drive/upload/init", data("b.bin"))
        );
        let mut statuses = vec![a.status().as_u16(), b.status().as_u16()];
        statuses.sort();
        assert_eq!(statuses, vec![200, 413]);
        sqlx::query("UPDATE upload_sessions SET expires_at = ?")
            .bind(now_unix() - 1)
            .execute(&env.state.db)
            .await
            .unwrap();
        cleanup_expired(&env.state).await.unwrap();
        json(
            api(&env, "POST", "/api/drive/upload/init", data("c.bin")).await,
            StatusCode::OK,
        )
        .await;
    }

    #[tokio::test]
    async fn completion_and_copy_recheck_space_and_copy_uses_new_name() {
        let env = TestEnv::new(8 * 1024 * 1024).await;
        let id = prepare(&env, "a.txt", b"contents").await;
        let reserved = init(&env, "pending.bin", b"pending").await;
        let reservation_id = reserved["upload_id"].as_str().unwrap();
        sqlx::query("UPDATE upload_sessions SET total_size = ? WHERE upload_id = ?")
            .bind(1024i64 * 1024 * 1024)
            .bind(reservation_id)
            .execute(&env.state.db)
            .await
            .unwrap();
        json(
            api(
                &env,
                "POST",
                &format!("/api/drive/upload/complete/{id}"),
                serde_json::Value::Null,
            )
            .await,
            StatusCode::PAYLOAD_TOO_LARGE,
        )
        .await;
        sqlx::query("DELETE FROM upload_sessions WHERE upload_id = ?")
            .bind(reservation_id)
            .execute(&env.state.db)
            .await
            .unwrap();
        finish(&env, &id).await;
        let copy = serde_json::json!({"src_path": "a.txt", "target_dir": ""});
        assert_eq!(
            json(
                api(&env, "POST", "/api/drive/copy", copy.clone()).await,
                StatusCode::OK
            )
            .await["filename"],
            "a(1).txt"
        );
        let pending = init(&env, "pending.bin", b"pending").await;
        sqlx::query("UPDATE upload_sessions SET total_size = ? WHERE upload_id = ?")
            .bind(1024i64 * 1024 * 1024 - 16)
            .bind(pending["upload_id"].as_str().unwrap())
            .execute(&env.state.db)
            .await
            .unwrap();
        json(
            api(&env, "POST", "/api/drive/copy", copy).await,
            StatusCode::PAYLOAD_TOO_LARGE,
        )
        .await;
        assert_eq!(
            fs::read(env.personal().join("a.txt")).await.unwrap(),
            b"contents"
        );
    }

    #[tokio::test]
    async fn staged_commit_is_confined_and_preserves_existing_files() {
        let env = TestEnv::new(8).await;
        let jobs = env.state.storage_root.join("jobs_tmp/job-a");
        fs::create_dir_all(&jobs).await.unwrap();
        fs::write(jobs.join("out.wav"), b"result").await.unwrap();
        fs::create_dir_all(env.personal().join("downloads"))
            .await
            .unwrap();
        fs::write(env.personal().join("downloads/out.wav"), b"original")
            .await
            .unwrap();
        let request = serde_json::json!({"staged_rel_path": "jobs_tmp/job-a/out.wav", "target_dir": "downloads", "filename": "out.wav", "scope": "personal"});
        let response = json(
            api(&env, "POST", "/api/drive/internal/commit", request.clone()).await,
            StatusCode::OK,
        )
        .await;
        assert_eq!(response["filename"], "out(1).wav");
        assert_eq!(response["size"], 6);
        assert!(!jobs.join("out.wav").exists());
        assert_eq!(
            fs::read(env.personal().join("downloads/out.wav"))
                .await
                .unwrap(),
            b"original"
        );
        let mut bad = request.clone();
        bad["staged_rel_path"] = serde_json::json!("users/alice/downloads/out.wav");
        json(
            api(&env, "POST", "/api/drive/internal/commit", bad).await,
            StatusCode::BAD_REQUEST,
        )
        .await;
        let mut bad = request;
        bad["target_dir"] = serde_json::json!("../public");
        json(
            api(&env, "POST", "/api/drive/internal/commit", bad).await,
            StatusCode::BAD_REQUEST,
        )
        .await;
    }

    #[tokio::test]
    async fn replacement_revokes_public_share_permanently() {
        let env = TestEnv::new(8).await;
        let id = prepare(&env, "a.txt", b"first").await;
        finish(&env, &id).await;
        let token = share(&env, "a.txt").await;
        let uri = format!("/api/public/share/{token}/info");
        json(
            api(&env, "GET", &uri, serde_json::Value::Null).await,
            StatusCode::OK,
        )
        .await;
        let replacement = env.personal().join("replacement.txt");
        fs::write(&replacement, b"other").await.unwrap();
        fs::remove_file(env.personal().join("a.txt")).await.unwrap();
        fs::rename(&replacement, env.personal().join("a.txt"))
            .await
            .unwrap();
        json(
            api(&env, "GET", &uri, serde_json::Value::Null).await,
            StatusCode::GONE,
        )
        .await;
        json(
            api(
                &env,
                "GET",
                &format!("/api/public/share/{token}/download"),
                serde_json::Value::Null,
            )
            .await,
            StatusCode::NOT_FOUND,
        )
        .await;
    }

    #[tokio::test]
    async fn rename_and_delete_revoke_shares_in_subdirectories() {
        let env = TestEnv::new(8).await;
        fs::create_dir_all(env.personal().join("dir"))
            .await
            .unwrap();
        fs::write(env.personal().join("dir/a.txt"), b"data")
            .await
            .unwrap();
        let token = share(&env, "dir/a.txt").await;
        json(
            api(
                &env,
                "POST",
                "/api/drive/rename",
                serde_json::json!({"path": "dir", "new_name": "renamed"}),
            )
            .await,
            StatusCode::OK,
        )
        .await;
        json(
            api(
                &env,
                "GET",
                &format!("/api/public/share/{token}/info"),
                serde_json::Value::Null,
            )
            .await,
            StatusCode::NOT_FOUND,
        )
        .await;
        let token = share(&env, "renamed/a.txt").await;
        json(
            api(
                &env,
                "DELETE",
                "/api/drive/item?path=renamed",
                serde_json::Value::Null,
            )
            .await,
            StatusCode::OK,
        )
        .await;
        json(
            api(
                &env,
                "GET",
                &format!("/api/public/share/{token}/info"),
                serde_json::Value::Null,
            )
            .await,
            StatusCode::NOT_FOUND,
        )
        .await;
    }

    #[tokio::test]
    async fn legacy_share_schema_is_upgraded_without_discarding_links() {
        let env = TestEnv::new(8).await;
        let id = prepare(&env, "a.txt", b"original").await;
        finish(&env, &id).await;
        let good = share(&env, "a.txt").await;
        let bad = share(&env, "a.txt").await;
        sqlx::query("ALTER TABLE share_links DROP COLUMN file_version")
            .execute(&env.state.db)
            .await
            .unwrap();
        sqlx::query("UPDATE share_links SET file_sha256 = ? WHERE token = ?")
            .bind("0".repeat(64))
            .bind(&bad)
            .execute(&env.state.db)
            .await
            .unwrap();
        init_drive_db(&env.state.db).await.unwrap();
        json(
            api(
                &env,
                "GET",
                &format!("/api/public/share/{good}/info"),
                serde_json::Value::Null,
            )
            .await,
            StatusCode::OK,
        )
        .await;
        let version: Option<String> =
            sqlx::query("SELECT file_version FROM share_links WHERE token = ?")
                .bind(&good)
                .fetch_one(&env.state.db)
                .await
                .unwrap()
                .get("file_version");
        assert!(version.is_some());
        json(
            api(
                &env,
                "GET",
                &format!("/api/public/share/{bad}/info"),
                serde_json::Value::Null,
            )
            .await,
            StatusCode::GONE,
        )
        .await;
    }

    #[tokio::test]
    async fn range_http_response_contains_the_requested_tail_and_416_metadata() {
        let env = TestEnv::new(8).await;
        let id = prepare(&env, "a.txt", b"0123456789").await;
        finish(&env, &id).await;
        let mut headers = auth_headers();
        headers.insert(header::RANGE, HeaderValue::from_static("bytes=-4"));
        let response = call(
            &env.state,
            "GET",
            "/api/drive/download?path=a.txt",
            headers.clone(),
            vec![],
        )
        .await;
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 6-9/10");
        assert_eq!(
            axum::body::to_bytes(response.into_body(), 100)
                .await
                .unwrap()
                .as_ref(),
            b"6789"
        );
        headers.insert(header::RANGE, HeaderValue::from_static("bytes=10-"));
        let response = call(
            &env.state,
            "GET",
            "/api/drive/download?path=a.txt",
            headers,
            vec![],
        )
        .await;
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes */10");
        let denied = call(
            &env.state,
            "GET",
            "/api/drive/files",
            HeaderMap::new(),
            vec![],
        )
        .await;
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn invalid_chunk_length_and_checksum_leave_no_final_file() {
        let env = TestEnv::new(4).await;
        let info = init(&env, "a.txt", b"data").await;
        let id = info["upload_id"].as_str().unwrap();
        json(
            call(
                &env.state,
                "PUT",
                &format!("/api/drive/upload/chunk/{id}/0"),
                auth_headers(),
                b"bad".to_vec(),
            )
            .await,
            StatusCode::BAD_REQUEST,
        )
        .await;
        json(
            call(
                &env.state,
                "PUT",
                &format!("/api/drive/upload/chunk/{id}/0"),
                auth_headers(),
                b"evil".to_vec(),
            )
            .await,
            StatusCode::OK,
        )
        .await;
        json(
            api(
                &env,
                "POST",
                &format!("/api/drive/upload/complete/{id}"),
                serde_json::Value::Null,
            )
            .await,
            StatusCode::BAD_REQUEST,
        )
        .await;
        assert!(!env.personal().join("a.txt").exists());
        let mut entries = fs::read_dir(env.personal()).await.unwrap();
        assert!(entries.next_entry().await.unwrap().is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn symlinked_paths_are_rejected_for_reads_writes_and_commits() {
        let env = TestEnv::new(8).await;
        fs::create_dir_all(env.personal()).await.unwrap();
        let outside = env.root.join("outside");
        fs::create_dir(&outside).await.unwrap();
        fs::write(outside.join("secret.txt"), b"secret")
            .await
            .unwrap();
        std::os::unix::fs::symlink(&outside, env.personal().join("link")).unwrap();
        assert!(checked_path(&env.personal(), Path::new("link/secret.txt"))
            .await
            .is_err());
        assert!(ensure_safe_dir(&env.personal(), Path::new("link/new"))
            .await
            .is_err());
        fs::create_dir_all(env.state.storage_root.join("jobs_tmp/job"))
            .await
            .unwrap();
        std::os::unix::fs::symlink(
            outside.join("secret.txt"),
            env.state.storage_root.join("jobs_tmp/job/out"),
        )
        .unwrap();
        json(api(&env, "POST", "/api/drive/internal/commit", serde_json::json!({"staged_rel_path": "jobs_tmp/job/out", "target_dir": "downloads", "filename": "out.txt"})).await, StatusCode::FORBIDDEN).await;
    }

    #[cfg(target_os = "linux")]
    mod move_tests {
        use super::*;

        fn make_move_fifo(path: &Path) {
            use std::{ffi::CString, os::unix::ffi::OsStrExt};
            let path = CString::new(path.as_os_str().as_bytes()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        }

        async fn move_as(env: &TestEnv, mut headers: HeaderMap, scope: &str, paths: &[&str], target: &str) -> Response {
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
            call(&env.state, "POST", "/api/drive/move", headers,
                serde_json::to_vec(&serde_json::json!({"scope":scope,"paths":paths,"target_dir":target})).unwrap()).await
        }

        #[tokio::test]
        async fn move_batch_preserves_trees_reservations_and_quota() {
            let env = TestEnv::new(8 * 1024 * 1024).await;
            for dir in ["album/disc", "dest/album"] {
                fs::create_dir_all(env.personal().join(dir)).await.unwrap();
            }
            for (path, bytes) in [("album/disc/song.wav", b"song".as_slice()), ("report.txt", b"report"),
                ("dest/album/keep.txt", b"keep"), ("dest/report.txt", b"existing")] {
                fs::write(env.personal().join(path), bytes).await.unwrap();
            }
            let reserved = json(api(&env, "POST", "/api/drive/upload/init", serde_json::json!({
                "filename":"report.txt","target_dir":"dest","total_size":3,"file_sha256":"a".repeat(64)
            })).await, StatusCode::OK).await;
            assert_eq!(reserved["filename"], "report(1).txt");
            let used = compute_dir_size(&env.personal()).await;
            json(api(&env, "POST", "/api/drive/upload/init", serde_json::json!({
                "filename":"remaining.bin","total_size":1024u64*1024*1024-used-3,"file_sha256":"b".repeat(64)
            })).await, StatusCode::OK).await;
            assert_eq!(listing(&env, "/api/drive/files", auth_headers()).await["used_bytes"], used);
            let scans = display_scans(&env);
            let result = json(move_as(&env, auth_headers(), "personal", &["album", "report.txt", "missing.txt"], "dest").await, StatusCode::OK).await;
            assert_eq!((result["succeeded"].as_u64(), result["failed"].as_u64()), (Some(2), Some(1)));
            assert_eq!(result["results"][0]["rel_path"], "dest/album(1)");
            assert_eq!(result["results"][1]["filename"], "report(2).txt");
            assert_eq!(result["results"][2]["path"], "missing.txt");
            assert_eq!(result["results"][2]["ok"], false);
            assert_eq!(fs::read(env.personal().join("dest/album(1)/disc/song.wav")).await.unwrap(), b"song");
            assert_eq!(fs::read(env.personal().join("dest/album/keep.txt")).await.unwrap(), b"keep");
            assert_eq!(fs::read(env.personal().join("dest/report.txt")).await.unwrap(), b"existing");
            assert_eq!(fs::read(env.personal().join("dest/report(2).txt")).await.unwrap(), b"report");
            assert!(!env.personal().join("album").exists());
            assert!(!env.personal().join("report.txt").exists());
            assert!(!env.personal().join("dest/report(1).txt").exists());
            let pending: String = sqlx::query_scalar("SELECT target_rel_path FROM upload_sessions WHERE upload_id = ?")
                .bind(reserved["upload_id"].as_str().unwrap()).fetch_one(&env.state.db).await.unwrap();
            assert_eq!(pending, "dest/report(1).txt");
            assert_eq!(listing(&env, "/api/drive/files", auth_headers()).await["used_bytes"], used);
            assert_eq!(display_scans(&env), scans + 1);
        }

        #[tokio::test]
        async fn move_rejects_ambiguous_batches_and_active_upload_sources() {
            let env = TestEnv::new(8 * 1024 * 1024).await;
            fs::create_dir_all(env.personal().join("tree/sub")).await.unwrap();
            fs::create_dir(env.personal().join("dest")).await.unwrap();
            fs::write(env.personal().join("tree/sub/a.txt"), b"kept").await.unwrap();
            for paths in [vec![], vec![""], vec!["tree", "tree/sub/a.txt"], vec!["tree", "tree"],
                vec!["tree/./sub/a.txt", "tree/sub/a.txt"], vec!["../bob/private.txt"], vec!["/etc/passwd"]] {
                json(move_as(&env, auth_headers(), "personal", &paths, "dest").await, StatusCode::BAD_REQUEST).await;
                assert_eq!(fs::read(env.personal().join("tree/sub/a.txt")).await.unwrap(), b"kept");
            }
            for target in ["tree", "tree/sub", "../public"] {
                json(move_as(&env, auth_headers(), "personal", &["tree"], target).await, StatusCode::BAD_REQUEST).await;
            }
            json(move_as(&env, auth_headers(), "personal", &["tree"], "missing").await, StatusCode::NOT_FOUND).await;
            assert!(!env.personal().join("missing").exists());
            json(move_as(&env, auth_headers(), "personal", &["tree"], "tree/sub/a.txt").await, StatusCode::BAD_REQUEST).await;
            json(api(&env, "POST", "/api/drive/upload/init", serde_json::json!({
                "filename":"pending.txt","target_dir":"tree/sub","total_size":1,"file_sha256":"c".repeat(64)
            })).await, StatusCode::OK).await;
            let mut headers = auth_headers();
            headers.insert("x-open-service-locale", HeaderValue::from_static("en"));
            let result = json(move_as(&env, headers, "personal", &["tree"], "dest").await, StatusCode::OK).await;
            assert_eq!(result["failed"], 1);
            assert_eq!(result["results"][0]["code"], "drive.move_upload_active");
            assert!(result["results"][0]["error"].as_str().unwrap().starts_with("The selection has an active upload"));
            assert!(!env.personal().join("dest/tree").exists());
            assert_eq!(fs::read(env.personal().join("tree/sub/a.txt")).await.unwrap(), b"kept");
        }

        #[tokio::test]
        async fn move_isolates_accounts_and_requires_admin_for_public_writes() {
            let env = TestEnv::new(8).await;
            let bob_root = env.state.storage_root.join("users/bob");
            let public_root = env.state.storage_root.join("public");
            for root in [&env.personal(), &bob_root, &public_root] {
                fs::create_dir_all(root.join("dest")).await.unwrap();
                fs::write(root.join("same.txt"), root.to_string_lossy().as_bytes()).await.unwrap();
            }
            let alice_bytes = fs::read(env.personal().join("same.txt")).await.unwrap();
            let bob_bytes = fs::read(bob_root.join("same.txt")).await.unwrap();
            let public_bytes = fs::read(public_root.join("same.txt")).await.unwrap();
            let mut bob = auth_headers();
            bob.insert("x-auth-email", HeaderValue::from_static("bob@example.test"));
            bob.insert("x-auth-storage-dir", HeaderValue::from_static("bob"));
            let first = json(move_as(&env, auth_headers(), "personal", &["same.txt"], "dest").await, StatusCode::OK).await;
            assert_eq!(first["succeeded"], 1);
            assert_eq!(fs::read(env.personal().join("dest/same.txt")).await.unwrap(), alice_bytes);
            assert_eq!(fs::read(bob_root.join("same.txt")).await.unwrap(), bob_bytes);
            let second = json(move_as(&env, bob.clone(), "personal", &["same.txt"], "dest").await, StatusCode::OK).await;
            assert_eq!(second["succeeded"], 1);
            assert_eq!(fs::read(bob_root.join("dest/same.txt")).await.unwrap(), bob_bytes);
            json(move_as(&env, auth_headers(), "public", &["same.txt"], "dest").await, StatusCode::FORBIDDEN).await;
            assert_eq!(fs::read(public_root.join("same.txt")).await.unwrap(), public_bytes);
            bob.insert("x-auth-role", HeaderValue::from_static("admin"));
            bob.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
            json(call(&env.state, "POST", "/api/drive/upload/init", bob,
                serde_json::to_vec(&serde_json::json!({"scope":"public","filename":"same.txt","target_dir":"dest","total_size":1,"file_sha256":"d".repeat(64)})).unwrap()).await, StatusCode::OK).await;
            let mut admin = auth_headers();
            admin.insert("x-auth-role", HeaderValue::from_static("admin"));
            let result = json(move_as(&env, admin, "public", &["same.txt"], "dest").await, StatusCode::OK).await;
            assert_eq!(result["results"][0]["rel_path"], "dest/same(1).txt");
            assert_eq!(fs::read(public_root.join("dest/same(1).txt")).await.unwrap(), public_bytes);
            assert_eq!(fs::read(env.personal().join("dest/same.txt")).await.unwrap(), alice_bytes);
        }

        #[tokio::test]
        async fn move_revokes_directory_shares_permanently_but_keeps_noop_shares() {
            let env = TestEnv::new(8).await;
            fs::create_dir_all(env.personal().join("tree/sub")).await.unwrap();
            fs::create_dir(env.personal().join("dest")).await.unwrap();
            fs::write(env.personal().join("tree/sub/a.txt"), b"data").await.unwrap();
            let token = share(&env, "tree/sub/a.txt").await;
            let uri = format!("/api/public/share/{token}/info");
            let noop = json(move_as(&env, auth_headers(), "personal", &["tree/sub/a.txt"], "tree/sub").await, StatusCode::OK).await;
            assert_eq!(noop["results"][0]["rel_path"], "tree/sub/a.txt");
            json(api(&env, "GET", &uri, serde_json::Value::Null).await, StatusCode::OK).await;
            let moved = json(move_as(&env, auth_headers(), "personal", &["tree"], "dest").await, StatusCode::OK).await;
            assert_eq!(moved["succeeded"], 1);
            json(api(&env, "GET", &uri, serde_json::Value::Null).await, StatusCode::NOT_FOUND).await;
            let returned = json(move_as(&env, auth_headers(), "personal", &["dest/tree"], "").await, StatusCode::OK).await;
            assert_eq!(returned["succeeded"], 1);
            assert_eq!(fs::read(env.personal().join("tree/sub/a.txt")).await.unwrap(), b"data");
            json(api(&env, "GET", &uri, serde_json::Value::Null).await, StatusCode::NOT_FOUND).await;
            let replacement = share(&env, "tree/sub/a.txt").await;
            assert_ne!(token, replacement);
        }

        #[tokio::test]
        async fn move_unicode_case_aliases_are_rejected_before_writing_or_revoking_shares() {
            let env = TestEnv::new(8).await;
            fs::create_dir_all(env.personal().join("DÉR/child")).await.unwrap();
            fs::create_dir(env.personal().join("dest")).await.unwrap();
            fs::write(env.personal().join("DÉR/child/a.txt"), b"kept").await.unwrap();
            if let Ok(alias) = fs::symlink_metadata(env.personal().join("dér")).await {
                let actual = fs::symlink_metadata(env.personal().join("DÉR")).await.unwrap();
                assert_eq!(move_inode(&alias), move_inode(&actual));
            }
            let token = share(&env, "DÉR/child/a.txt").await;
            let used = compute_dir_size(&env.personal()).await;
            json(move_as(&env, auth_headers(), "personal", &["DÉR"], "dér/child").await, StatusCode::NOT_FOUND).await;
            assert!(!env.personal().join("DÉR/child/DÉR").exists());
            assert_eq!(compute_dir_size(&env.personal()).await, used);
            let result = json(move_as(&env, auth_headers(), "personal", &["dér", "missing.txt"], "dest").await, StatusCode::OK).await;
            assert_eq!(result["succeeded"], 0);
            assert_eq!(result["failed"], 2);
            assert!(!env.personal().join("dest/DÉR").exists());
            assert!(!env.personal().join("dest/dér").exists());
            assert_eq!(fs::read(env.personal().join("DÉR/child/a.txt")).await.unwrap(), b"kept");
            json(api(&env, "GET", &format!("/api/public/share/{token}/info"), serde_json::Value::Null).await, StatusCode::OK).await;
        }

        #[tokio::test]
        async fn move_revokes_legacy_unicode_alias_shares_without_revoking_unrelated_shares() {
            let env = TestEnv::new(8).await;
            fs::create_dir_all(env.personal().join("DÉR/child")).await.unwrap();
            fs::create_dir(env.personal().join("dest")).await.unwrap();
            fs::write(env.personal().join("DÉR/child/a.txt"), b"data").await.unwrap();
            fs::write(env.personal().join("unrelated.txt"), b"other").await.unwrap();
            let unrelated = share(&env, "unrelated.txt").await;
            let token = if fs::symlink_metadata(env.personal().join("dér/child/a.txt")).await.is_ok() {
                // On the actual Windows bind this creates a legacy differently
                // spelled record through the unchanged public share API.
                share(&env, "dér/child/a.txt").await
            } else {
                json(api(&env, "POST", "/api/drive/shares", serde_json::json!({"path":"dér/child/a.txt"})).await, StatusCode::NOT_FOUND).await;
                share(&env, "DÉR/child/a.txt").await
            };
            for (source, target) in [("DÉR", "dest"), ("dest/DÉR", "")] {
                let result = json(move_as(&env, auth_headers(), "personal", &[source], target).await, StatusCode::OK).await;
                assert_eq!(result["succeeded"], 1);
                json(api(&env, "GET", &format!("/api/public/share/{token}/info"), serde_json::Value::Null).await, StatusCode::NOT_FOUND).await;
                json(api(&env, "GET", &format!("/api/public/share/{unrelated}/info"), serde_json::Value::Null).await, StatusCode::OK).await;
            }
            let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM share_links WHERE token = ?")
                .bind(&token).fetch_one(&env.state.db).await.unwrap();
            assert_eq!(remaining, 0);
            assert_eq!(fs::read(env.personal().join("DÉR/child/a.txt")).await.unwrap(), b"data");
        }

        #[tokio::test]
        async fn move_physical_file_identity_revokes_hardlink_shares_permanently() {
            let env = TestEnv::new(8).await;
            fs::create_dir_all(env.personal().join("dest")).await.unwrap();
            fs::write(env.personal().join("original.txt"), b"data").await.unwrap();
            fs::hard_link(env.personal().join("original.txt"), env.personal().join("alias.txt")).await.unwrap();
            let token = share(&env, "alias.txt").await;
            for (source, target) in [("original.txt", "dest"), ("dest/original.txt", "")] {
                let result = json(move_as(&env, auth_headers(), "personal", &[source], target).await, StatusCode::OK).await;
                assert_eq!(result["succeeded"], 1);
                json(api(&env, "GET", &format!("/api/public/share/{token}/info"), serde_json::Value::Null).await, StatusCode::NOT_FOUND).await;
            }
            assert_eq!(fs::read(env.personal().join("alias.txt")).await.unwrap(), b"data");
        }

        #[tokio::test]
        async fn move_active_uploads_match_physical_unicode_alias_ancestors() {
            let env = TestEnv::new(8).await;
            fs::create_dir_all(env.personal().join("DÉR/child")).await.unwrap();
            fs::create_dir(env.personal().join("dest")).await.unwrap();
            fs::write(env.personal().join("DÉR/child/a.txt"), b"data").await.unwrap();
            let upload_target = if fs::symlink_metadata(env.personal().join("dér/child")).await.is_ok() { "dér/child" } else { "DÉR/child" };
            json(api(&env, "POST", "/api/drive/upload/init", serde_json::json!({
                "filename":"pending.txt","target_dir":upload_target,"total_size":1,"file_sha256":"e".repeat(64)
            })).await, StatusCode::OK).await;
            let result = json(move_as(&env, auth_headers(), "personal", &["DÉR"], "dest").await, StatusCode::OK).await;
            assert_eq!(result["failed"], 1);
            assert_eq!(result["results"][0]["code"], "drive.move_upload_active");
            assert!(!env.personal().join("dest/DÉR").exists());
            assert_eq!(fs::read(env.personal().join("DÉR/child/a.txt")).await.unwrap(), b"data");
        }

        #[tokio::test]
        async fn move_rejects_links_in_sources_subtrees_and_destination_and_special_files() {
            let env = TestEnv::new(8).await;
            fs::create_dir_all(env.personal().join("tree")).await.unwrap();
            fs::create_dir(env.personal().join("dest")).await.unwrap();
            let outside = env.root.join("outside");
            fs::create_dir(&outside).await.unwrap();
            fs::write(outside.join("keep.txt"), b"outside").await.unwrap();
            std::os::unix::fs::symlink(&outside, env.personal().join("tree/linked")).unwrap();
            std::os::unix::fs::symlink(&outside, env.personal().join("linked-target")).unwrap();
            make_move_fifo(&env.personal().join("special.pipe"));
            let result = json(move_as(&env, auth_headers(), "personal", &["tree", "linked-target/keep.txt", "special.pipe"], "dest").await, StatusCode::OK).await;
            assert_eq!(result["failed"], 3);
            assert_eq!(result["results"][0]["code"], "drive.move_unsafe_tree");
            assert_eq!(result["results"][2]["code"], "drive.move_unsafe_tree");
            json(move_as(&env, auth_headers(), "personal", &["tree"], "linked-target").await, StatusCode::FORBIDDEN).await;
            assert!(env.personal().join("tree").is_dir());
            assert!(!env.personal().join("dest/tree").exists());
            assert_eq!(fs::read(outside.join("keep.txt")).await.unwrap(), b"outside");
            assert!(!outside.join("tree").exists());
        }

        #[tokio::test]
        async fn move_noreplace_rejects_existing_files_and_empty_directories() {
            let env = TestEnv::new(8).await;
            fs::create_dir_all(env.personal()).await.unwrap();
            let source = env.personal().join("source.txt");
            let destination = env.personal().join("existing.txt");
            fs::write(&source, b"source").await.unwrap();
            fs::write(&destination, b"existing").await.unwrap();
            assert_eq!(move_without_replace(&source, &destination).await.unwrap_err().kind(), std::io::ErrorKind::AlreadyExists);
            assert_eq!(fs::read(&destination).await.unwrap(), b"existing");
            assert_eq!(fs::read(&source).await.unwrap(), b"source");
            let source = env.personal().join("source-dir");
            let destination = env.personal().join("existing-dir");
            fs::create_dir(&source).await.unwrap();
            fs::create_dir(&destination).await.unwrap();
            fs::write(source.join("a.txt"), b"source").await.unwrap();
            assert_eq!(move_without_replace(&source, &destination).await.unwrap_err().kind(), std::io::ErrorKind::AlreadyExists);
            assert_eq!(fs::read(source.join("a.txt")).await.unwrap(), b"source");
            assert!(fs::read_dir(&destination).await.unwrap().next_entry().await.unwrap().is_none());
        }

        #[tokio::test]
        async fn move_forced_unsupported_atomic_rename_publishes_files_and_trees_without_overwrite() {
            let env = TestEnv::new(8).await;
            fs::create_dir_all(env.personal().join("source/sub")).await.unwrap();
            fs::write(env.personal().join("source/sub/a.txt"), b"data").await.unwrap();
            let moved = finish_move_without_replace(&env.personal().join("source"), &env.personal().join("destination"),
                Err(std::io::Error::from_raw_os_error(libc::EINVAL))).await.unwrap();
            assert!(moved);
            assert!(!env.personal().join("source").exists());
            assert_eq!(fs::read(env.personal().join("destination/sub/a.txt")).await.unwrap(), b"data");
            fs::write(env.personal().join("file.txt"), b"single").await.unwrap();
            assert!(finish_move_without_replace(&env.personal().join("file.txt"), &env.personal().join("moved.txt"),
                Err(std::io::Error::from_raw_os_error(libc::EOPNOTSUPP))).await.unwrap());
            fs::write(env.personal().join("other.txt"), b"other").await.unwrap();
            let conflict = finish_move_without_replace(&env.personal().join("other.txt"), &env.personal().join("moved.txt"),
                Err(std::io::Error::from_raw_os_error(libc::EINVAL))).await.unwrap_err();
            assert_eq!(conflict.kind(), std::io::ErrorKind::AlreadyExists);
            assert_eq!(fs::read(env.personal().join("moved.txt")).await.unwrap(), b"single");
            assert_eq!(fs::read(env.personal().join("other.txt")).await.unwrap(), b"other");
        }

        #[tokio::test]
        async fn move_partial_build_failure_keeps_sources_and_rollback_preserves_other_writers() {
            let env = TestEnv::new(8).await;
            fs::create_dir_all(env.personal().join("source")).await.unwrap();
            fs::write(env.personal().join("source/a.txt"), b"source").await.unwrap();
            let special_path = env.personal().join("source/special.pipe");
            make_move_fifo(&special_path);
            let destination = env.personal().join("destination");
            assert!(publish_move_tree(&env.personal().join("source"), &destination).await.is_err());
            assert!(!destination.exists());
            assert_eq!(fs::read(env.personal().join("source/a.txt")).await.unwrap(), b"source");
            fs::remove_file(special_path).await.unwrap();
            let entries = publish_move_tree(&env.personal().join("source"), &destination).await.unwrap();
            fs::write(destination.join("external.txt"), b"external").await.unwrap();
            rollback_move_targets(&entries).await;
            assert_eq!(fs::read(destination.join("external.txt")).await.unwrap(), b"external");
            assert!(!destination.join("a.txt").exists());
            assert_eq!(fs::read(env.personal().join("source/a.txt")).await.unwrap(), b"source");
        }

        #[tokio::test]
        async fn move_source_cleanup_failure_retains_the_complete_published_tree() {
            let env = TestEnv::new(8).await;
            fs::create_dir_all(env.personal().join("source")).await.unwrap();
            for name in ["a.txt", "b.txt"] { fs::write(env.personal().join("source").join(name), name.as_bytes()).await.unwrap(); }
            let destination = env.personal().join("destination");
            let entries = publish_move_tree(&env.personal().join("source"), &destination).await.unwrap();
            let files = entries.iter().rev().filter(|entry| !entry.is_dir).collect::<Vec<_>>();
            let first = files[0];
            let changed = files[1];
            fs::remove_file(&changed.source).await.unwrap();
            fs::write(&changed.source, b"new external content").await.unwrap();
            assert!(!remove_move_sources(&entries).await);
            assert!(!first.source.exists());
            assert_eq!(fs::read(&changed.source).await.unwrap(), b"new external content");
            for name in ["a.txt", "b.txt"] { assert_eq!(fs::read(destination.join(name)).await.unwrap(), name.as_bytes()); }
        }

        #[tokio::test]
        async fn move_rollback_never_follows_a_redirected_target_directory() {
            let env = TestEnv::new(8).await;
            fs::create_dir_all(env.personal().join("source")).await.unwrap();
            fs::write(env.personal().join("source/a.txt"), b"source").await.unwrap();
            let destination = env.personal().join("destination");
            let entries = publish_move_tree(&env.personal().join("source"), &destination).await.unwrap();
            let outside = env.root.join("outside");
            fs::create_dir(&outside).await.unwrap();
            fs::hard_link(env.personal().join("source/a.txt"), outside.join("a.txt")).await.unwrap();
            fs::rename(&destination, env.personal().join("detached")).await.unwrap();
            std::os::unix::fs::symlink(&outside, &destination).unwrap();
            rollback_move_targets(&entries).await;
            assert_eq!(fs::read(outside.join("a.txt")).await.unwrap(), b"source");
            assert_eq!(fs::read(env.personal().join("source/a.txt")).await.unwrap(), b"source");
            assert!(fs::symlink_metadata(destination).await.unwrap().file_type().is_symlink());
        }
    }

    #[test]
    fn configured_paths_are_anchored_to_the_project() {
        let root = project_root();
        assert_eq!(
            anchored_path(&root, Path::new("./storage")).unwrap(),
            root.join("storage")
        );
        assert!(anchored_path(&root, Path::new("../outside")).is_err());
        assert!(anchored_path(&root, &root.parent().unwrap().join("outside")).is_err());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn ntfs_junction_is_rejected_before_any_child_is_created() {
        let env = TestEnv::new(8).await;
        fs::create_dir_all(env.personal()).await.unwrap();
        let external = env.root.join("outside-personal-scope");
        fs::create_dir(&external).await.unwrap();
        fs::write(external.join("keep.txt"), b"unchanged")
            .await
            .unwrap();
        let junction = env.personal().join("link");
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(junction.to_string_lossy().replace('/', "\\"))
            .arg(external.to_string_lossy().replace('/', "\\"))
            .current_dir(project_root())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let meta = fs::symlink_metadata(&junction).await.unwrap();
        assert!(is_link_or_reparse(&meta));
        assert!(ensure_safe_dir(&env.personal(), Path::new("link/new"))
            .await
            .is_err());
        assert!(!external.join("new").exists());
        assert!(checked_path(&env.personal(), Path::new("link/keep.txt"))
            .await
            .is_err());
        assert!(ensure_safe_dir(&junction, Path::new("new")).await.is_err());
        assert_eq!(
            fs::read(external.join("keep.txt")).await.unwrap(),
            b"unchanged"
        );
        fs::remove_dir(junction).await.unwrap();
    }
}
