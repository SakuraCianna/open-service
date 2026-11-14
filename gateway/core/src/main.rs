#[path = "../../../shared/i18n.rs"]
mod i18n;

mod applio;
mod applio_import;
mod audio_preview;
mod drive_activity;
mod features;
mod initial_password;
mod mail;
mod model_library;
mod monitor;
mod storage;
mod toolbox_conversion;
mod toolbox_proxy;
mod web_assets;

use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use axum::{
    body::Body,
    extract::{
        ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
        Path as AxumPath, Request, State,
    },
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, patch, post},
    Json, Router,
};
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use mail::SmtpConfig;
use monitor::{
    collect_docker_container_stats, control_docker_container, ContainerLiveStats, HardwareMonitor,
    SystemMetrics,
};
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{sqlite::SqlitePoolOptions, Row, SqlitePool};
use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    str::FromStr,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tower_http::cors::CorsLayer;
use tracing::{error, info, warn};

const INITIAL_FRIEND_PASSWORD: &str = "123456";
const CHARSET_DIGITS_UPPER: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

#[derive(Clone, Serialize, Debug)]
pub struct ActiveTaskInfo {
    pub email: String,
    pub service_id: String,
    pub task: String,
    pub task_code: String,
    pub task_params: serde_json::Value,
    pub updated_at: i64,
}

#[derive(Clone)]
pub struct AppState {
    pub db: SqlitePool,
    pub storage_root: PathBuf,
    pub smtp: SmtpConfig,
    pub hw_monitor: Arc<HardwareMonitor>,
    pub active_tasks: Arc<DashMap<String, ActiveTaskInfo>>,
    pub watch_rooms: Arc<DashMap<String, features::WatchRoomInternal>>,
    pub extract_tasks: Arc<DashMap<String, features::DownloadExtractTask>>,
    pub applio_init_log: Arc<std::sync::Mutex<String>>,
    pub drive_internal_url: String,
    pub http_client: reqwest::Client,
    pub applio_http_client: reqwest::Client,
    pub default_user_quota_gb: i64,
    pub gpu_idle_timeout_minutes: i64,
    pub service_lifecycle_lock: Arc<tokio::sync::Mutex<()>>,
    pub applio_request_lock: Arc<tokio::sync::RwLock<()>>,
    pub applio_start_generation: Arc<std::sync::atomic::AtomicU64>,
    pub applio_pending_generation: Arc<std::sync::atomic::AtomicU64>,
    pub auth_attempts: Arc<DashMap<String, (i64, u32)>>,
    pub applio_internal_url: String,
    pub convertx_internal_url: String,
    pub it_tools_internal_url: String,
}

fn err_resp(status: StatusCode, msg: impl Into<String>) -> Response { i18n::error(status, msg) }

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

/// 生成 6 位随机邮箱验证码（大写字母+数字）
fn generate_6char_code() -> String {
    let mut rng = rand::thread_rng();
    (0..6)
        .map(|_| {
            let idx = rng.gen_range(0..CHARSET_DIGITS_UPPER.len());
            CHARSET_DIGITS_UPPER[idx] as char
        })
        .collect()
}

fn generate_session_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill(&mut bytes);
    hex::encode(bytes)
}

fn hash_token(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

fn sanitize_email_to_dir(email: &str) -> String {
    email
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn hash_password(raw: &str) -> Result<String, String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(raw.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| format!("密码加密失败: {e}"))
}

fn verify_password(raw: &str, hash_str: &str) -> bool {
    if let Ok(parsed) = PasswordHash::new(hash_str) {
        Argon2::default()
            .verify_password(raw.as_bytes(), &parsed)
            .is_ok()
    } else {
        false
    }
}

/// 确保用户的物理隔离网盘目录及 Applio 联动目录已创建
async fn ensure_user_storage_dirs(storage_root: &Path, storage_dir: &str) -> Result<(), Response> {
    if storage_dir.is_empty()
        || matches!(storage_dir, "." | "..")
        || storage_dir.contains(['/', '\\', ':', '\0'])
    {
        return Err(err_resp(StatusCode::BAD_REQUEST, "用户目录无效"));
    }
    let user_root = storage::ensure_safe_dir(storage_root, &format!("users/{storage_dir}")).await?;
    for relative in [
        "downloads",
        "applio/audios/uvr_vocals",
        "applio/audios/uvr_instrumentals",
        "applio/models",
        "applio/outputs",
        "applio/datasets",
    ] {
        storage::ensure_safe_dir(&user_root, relative).await?;
    }
    Ok(())
}

/// 递归统计目录大小
async fn compute_dir_size(root: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if let Ok(mut entries) = tokio::fs::read_dir(&dir).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                if let Ok(meta) = tokio::fs::symlink_metadata(entry.path()).await {
                    let mut linked = meta.file_type().is_symlink();
                    #[cfg(windows)]
                    {
                        use std::os::windows::fs::MetadataExt;
                        linked |= meta.file_attributes() & 0x400 != 0;
                    }
                    if linked {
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

#[derive(Clone, Serialize, Debug)]
pub struct SessionUser {
    pub id: i64,
    pub email: String,
    pub storage_dir: String,
    pub role: String,
    pub quota_gb: i64,
}

fn extract_token_from_headers(headers: &HeaderMap) -> Option<String> {
    if let Some(auth) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(bearer) = auth.strip_prefix("Bearer ") {
            if !bearer.trim().is_empty() {
                return Some(bearer.trim().to_string());
            }
        }
    }
    if let Some(cookie_str) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) {
        for part in cookie_str.split(';') {
            let trimmed = part.trim();
            if let Some(val) = trimmed.strip_prefix("os_session=") {
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

impl AppState {
    fn rate_limit(&self, key: String, maximum: u32, window_seconds: i64) -> Result<(), Response> {
        let now = now_unix();
        self.auth_attempts
            .retain(|_, (start, _)| now - *start < 900);
        let mut entry = self.auth_attempts.entry(key).or_insert((now, 0));
        if now - entry.0 >= window_seconds {
            *entry = (now, 0);
        }
        if entry.1 >= maximum {
            return Err(err_resp(
                StatusCode::TOO_MANY_REQUESTS,
                "操作过于频繁，请稍后再试",
            ));
        }
        entry.1 += 1;
        Ok(())
    }

    pub async fn require_service(
        &self,
        headers: &HeaderMap,
        service_id: &str,
    ) -> Result<SessionUser, Response> {
        let user = self.authenticate(headers).await?;
        let enabled: Option<i64> =
            sqlx::query_scalar("SELECT enabled FROM managed_services WHERE service_id = ?")
                .bind(service_id)
                .fetch_optional(&self.db)
                .await
                .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "无法确认服务状态"))?;
        if enabled != Some(1) && user.role != "admin" {
            return Err(err_resp(StatusCode::FORBIDDEN, "此服务已由管理员停用"));
        }
        Ok(user)
    }

    async fn authenticate(&self, headers: &HeaderMap) -> Result<SessionUser, Response> {
        let token = extract_token_from_headers(headers)
            .ok_or_else(|| err_resp(StatusCode::UNAUTHORIZED, "请先登录账号"))?;
        let token_hash = hash_token(&token);
        let now = now_unix();

        let row = sqlx::query(
            r#"
            SELECT u.id, u.email, u.storage_dir, u.role, u.quota_gb, u.is_active, s.expires_at
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ?
            "#,
        )
        .bind(&token_hash)
        .fetch_optional(&self.db)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| err_resp(StatusCode::UNAUTHORIZED, "登录会话无效或已退出"))?;

        let expires_at: i64 = row.get("expires_at");
        let is_active: i64 = row.get("is_active");
        if now > expires_at || is_active == 0 {
            let _ = sqlx::query("DELETE FROM sessions WHERE token_hash = ?")
                .bind(&token_hash)
                .execute(&self.db)
                .await;
            return Err(err_resp(
                StatusCode::UNAUTHORIZED,
                "会话已过期或账号已被禁用",
            ));
        }

        // 异步刷新活跃时间
        let db = self.db.clone();
        let th = token_hash.clone();
        tokio::spawn(async move {
            let _ = sqlx::query("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?")
                .bind(now)
                .bind(th)
                .execute(&db)
                .await;
        });

        Ok(SessionUser {
            id: row.get("id"),
            email: row.get("email"),
            storage_dir: row.get("storage_dir"),
            role: row.get("role"),
            quota_gb: row.get("quota_gb"),
        })
    }

    async fn require_admin(&self, headers: &HeaderMap) -> Result<SessionUser, Response> {
        let user = self.authenticate(headers).await?;
        if user.role != "admin" {
            return Err(err_resp(StatusCode::FORBIDDEN, "仅唯一管理员可执行此操作"));
        }
        Ok(user)
    }

    pub fn record_activity(&self, email: &str, service_id: &str, task: impl Into<String>) {
        let task = task.into();
        let (task_code, task_params) = i18n::describe(&task);
        self.record_activity_code(email, service_id, &task_code, task_params);
    }

    pub fn record_activity_code(&self, email: &str, service_id: &str, task_code: &str, task_params: serde_json::Value) {
        self.active_tasks.insert(
            email.to_string(),
            ActiveTaskInfo {
                email: email.to_string(),
                service_id: service_id.to_string(),
                task: i18n::render(i18n::Locale::ZhCn, task_code, &task_params),
                task_code: task_code.to_string(),
                task_params,
                updated_at: now_unix(),
            },
        );
    }
}

// ============================================================================
// 认证、6位验证码修改密码与找回密码接口
// ============================================================================

#[derive(Deserialize)]
struct LoginRequest {
    email: String,
    password: String,
}

async fn auth_login(
    State(state): State<Arc<AppState>>,
    Json(req): Json<LoginRequest>,
) -> Result<Response, Response> {
    let email = req.email.trim().to_ascii_lowercase();
    state.rate_limit(format!("login:{email}"), 10, 900)?;
    let row = sqlx::query(
        "SELECT id, email, storage_dir, password_hash, role, quota_gb, is_active FROM users WHERE lower(email) = ?",
    )
    .bind(&email)
    .fetch_optional(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .ok_or_else(|| err_resp(StatusCode::UNAUTHORIZED, "邮箱账号或密码错误"))?;

    let is_active: i64 = row.get("is_active");
    if is_active == 0 {
        return Err(err_resp(StatusCode::FORBIDDEN, "该账号已被管理员停用"));
    }

    let password_hash: String = row.get("password_hash");
    if !verify_password(&req.password, &password_hash) {
        return Err(err_resp(StatusCode::UNAUTHORIZED, "邮箱账号或密码错误"));
    }
    state.auth_attempts.remove(&format!("login:{email}"));

    let user_id: i64 = row.get("id");
    let role: String = row.get("role");
    let storage_dir: String = row.get("storage_dir");
    let quota_gb: i64 = row.get("quota_gb");
    let must_change_password = role == "user" && req.password == INITIAL_FRIEND_PASSWORD;

    ensure_user_storage_dirs(&state.storage_root, &storage_dir).await?;

    let raw_token = generate_session_token();
    let token_hash = hash_token(&raw_token);
    let now = now_unix();
    let expires_at = now + 7 * 86400;

    let session_user = SessionUser { id: user_id, email: email.clone(), storage_dir, role, quota_gb };
    initial_password::persist_login_session(&state, &session_user, &password_hash, &token_hash, now, expires_at).await?;

    state.record_activity(&email, "portal", "已登录进入服务中心门户");

    let cookie = format!(
        "os_session={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}{}",
        raw_token,
        7 * 86400,
        if state.smtp.public_base_url.starts_with("https://") {
            "; Secure"
        } else {
            ""
        }
    );

    let body = serde_json::json!({
        "token": raw_token,
        "user": initial_password::user_view(&session_user, must_change_password)
    });

    let mut resp = Json(body).into_response();
    resp.headers_mut()
        .insert(header::SET_COOKIE, HeaderValue::from_str(&cookie).unwrap());
    Ok(resp)
}

async fn auth_logout(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    if let Some(token) = extract_token_from_headers(&headers) {
        let th = hash_token(&token);
        let _ = sqlx::query("DELETE FROM sessions WHERE token_hash = ?")
            .bind(&th)
            .execute(&state.db)
            .await;
    }
    let clear_cookie = "os_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0";
    let mut resp = Json(serde_json::json!({ "ok": true })).into_response();
    resp.headers_mut()
        .insert(header::SET_COOKIE, HeaderValue::from_static(clear_cookie));
    Ok(resp)
}

async fn auth_me(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.authenticate(&headers).await?;
    let must_change_password = initial_password::must_change_password(&state, &user).await?;
    Ok(Json(initial_password::user_view(&user, must_change_password)))
}

/// Caddy `forward_auth` 统一验票接口
async fn auth_verify_forward(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let user = state.authenticate(&headers).await?;

    // 检查是否访问受控子服务（如 /applio）
    if let Some(uri) = headers.get("x-forwarded-uri").and_then(|v| v.to_str().ok()) {
        if uri.starts_with("/applio") {
            let row = sqlx::query(
                "SELECT enabled, occupied_by_email FROM managed_services WHERE service_id = 'applio'",
            )
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten();

            if let Some(r) = row {
                let enabled: i64 = r.get("enabled");
                let occupied_by: Option<String> = r.get("occupied_by_email");
                if enabled == 0 && user.role != "admin" {
                    return Err(err_resp(
                        StatusCode::FORBIDDEN,
                        "Applio 服务当前已被管理员关闭",
                    ));
                }
                if let Some(occ) = occupied_by {
                    if occ != user.email && user.role != "admin" {
                        return Err(i18n::error_code(
                            StatusCode::CONFLICT,
                            "applio.occupied_by", serde_json::json!({"email":occ}),
                        ));
                    }
                }
                // 更新最后活跃时间，防止 30 分钟自动休眠误杀
                let now = now_unix();
                let _ = sqlx::query(
                    "UPDATE managed_services SET last_active_at = ? WHERE service_id = 'applio'",
                )
                .bind(now)
                .execute(&state.db)
                .await;
                state.record_activity(&user.email, "applio", "正在使用 Applio GPU 语音工坊");
            }
        }
    }

    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .body(Body::empty())
        .unwrap();

    let h = resp.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&user.email) {
        h.insert("X-Auth-Email", v);
    }
    if let Ok(v) = HeaderValue::from_str(&user.role) {
        h.insert("X-Auth-Role", v);
    }
    if let Ok(v) = HeaderValue::from_str(&user.storage_dir) {
        h.insert("X-Auth-Storage-Dir", v);
    }
    if let Ok(v) = HeaderValue::from_str(&user.quota_gb.to_string()) {
        h.insert("X-Auth-Quota-GB", v);
    }
    Ok(resp)
}

#[derive(Deserialize)]
struct SendCodeRequest {
    email: String,
    #[serde(default = "default_purpose")]
    purpose: String, // "reset_password" | "change_password"
}

fn default_purpose() -> String {
    "reset_password".to_string()
}

async fn auth_send_verification_code(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SendCodeRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let email = req.email.trim().to_ascii_lowercase();
    if !matches!(req.purpose.as_str(), "reset_password" | "change_password") {
        return Err(err_resp(StatusCode::BAD_REQUEST, "验证码用途无效"));
    }
    state.rate_limit(format!("send-code:{email}"), 1, 60)?;
    let user_row = sqlx::query("SELECT id, is_active FROM users WHERE lower(email) = ?")
        .bind(&email)
        .fetch_optional(&state.db)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "该邮箱尚未在系统中开通账号"))?;

    let is_active: i64 = user_row.get("is_active");
    if is_active == 0 {
        return Err(err_resp(StatusCode::FORBIDDEN, "该邮箱账号已被禁用"));
    }

    let code = generate_6char_code();
    let now = now_unix();
    let expires_at = now + 600; // 10分钟有效

    sqlx::query(
        r#"
        INSERT INTO verification_codes (email, code, purpose, expires_at, used, created_at)
        VALUES (?, ?, ?, ?, 0, ?)
        "#,
    )
    .bind(&email)
    .bind(&code)
    .bind(&req.purpose)
    .bind(expires_at)
    .bind(now)
    .execute(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    match state
        .smtp
        .send_verification_code_email(&email, &code, &req.purpose)
        .await
    {
        Ok(_) => Ok(Json(crate::i18n::localize_message_body(serde_json::json!({
            "ok": true,
            "email_sent": true,
            "message": format!("6 位验证码已发送至 {}，10 分钟内有效", email)
        })))),
        Err(_) => {
            let _ = sqlx::query("DELETE FROM verification_codes WHERE email = ? AND code = ?")
                .bind(&email)
                .bind(&code)
                .execute(&state.db)
                .await;
            warn!("验证码邮件发送失败，已撤销验证码");
            Err(err_resp(
                StatusCode::SERVICE_UNAVAILABLE,
                "验证码邮件发送失败，请稍后重试或联系管理员",
            ))
        }
    }
}

#[derive(Deserialize)]
struct ResetPasswordWithCodeRequest {
    email: String,
    code: String,
    new_password: String,
}

async fn auth_reset_password_with_code(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ResetPasswordWithCodeRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let email = req.email.trim().to_ascii_lowercase();
    let code = req.code.trim().to_ascii_uppercase();
    state.rate_limit(format!("reset:{email}"), 10, 600)?;
    if req.new_password.trim().len() < 6 {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "新密码长度不能少于 6 个字符",
        ));
    }

    let now = now_unix();
    let row = sqlx::query(
        r#"
        SELECT id FROM verification_codes
        WHERE lower(email) = ? AND upper(code) = ? AND used = 0 AND expires_at >= ?
        ORDER BY created_at DESC LIMIT 1
        "#,
    )
    .bind(&email)
    .bind(&code)
    .bind(now)
    .fetch_optional(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .ok_or_else(|| err_resp(StatusCode::BAD_REQUEST, "6 位验证码无效或已过期"))?;

    let code_id: i64 = row.get("id");
    let new_hash = hash_password(req.new_password.trim())
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e))?;

    let mut tx = state
        .db
        .begin()
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let consumed = sqlx::query("UPDATE verification_codes SET used = 1 WHERE id = ? AND used = 0")
        .bind(code_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if consumed.rows_affected() != 1 {
        return Err(err_resp(StatusCode::BAD_REQUEST, "验证码已被使用"));
    }

    sqlx::query("UPDATE users SET password_hash = ? WHERE lower(email) = ? AND is_active = 1")
        .bind(&new_hash)
        .bind(&email)
        .execute(&mut *tx)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    sqlx::query(
        "DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE lower(email) = ?)",
    )
    .bind(&email)
    .execute(&mut *tx)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    sqlx::query("DELETE FROM verification_codes WHERE lower(email) = ?")
        .bind(&email)
        .execute(&mut *tx)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    tx.commit()
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    state.record_activity(&email, "portal", "通过 6 位邮箱验证码完成了密码重置/修改");

    Ok(Json(crate::i18n::localize_message_body(serde_json::json!({
        "ok": true,
        "message": "密码更新成功，请使用新密码登录"
    }))))
}

// ============================================================================
// 管理员专属：输入好友邮箱自动生成 6 位密码并发信、配额管理
// ============================================================================

#[derive(Serialize)]
struct AdminUserItem {
    id: i64,
    email: String,
    storage_dir: String,
    role: String,
    quota_gb: i64,
    used_bytes: u64,
    is_active: bool,
    created_at: i64,
    current_task: Option<ActiveTaskInfo>,
}

async fn admin_list_users(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Vec<AdminUserItem>>, Response> {
    let _admin = state.require_admin(&headers).await?;

    let rows = sqlx::query(
        "SELECT id, email, storage_dir, role, quota_gb, is_active, created_at FROM users ORDER BY role ASC, created_at DESC",
    )
    .fetch_all(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let mut users = Vec::new();
    for r in rows {
        let email: String = r.get("email");
        let storage_dir: String = r.get("storage_dir");
        let user_path = state.storage_root.join("users").join(&storage_dir);
        let used_bytes = compute_dir_size(&user_path).await;
        let current_task = state.active_tasks.get(&email).map(|v| v.clone());

        users.push(AdminUserItem {
            id: r.get("id"),
            email,
            storage_dir,
            role: r.get("role"),
            quota_gb: r.get("quota_gb"),
            used_bytes,
            is_active: r.get::<i64, _>("is_active") != 0,
            created_at: r.get("created_at"),
            current_task,
        });
    }

    Ok(Json(users))
}

#[derive(Deserialize)]
struct AdminInviteRequest {
    email: String,
    quota_gb: Option<i64>,
}

async fn admin_invite_friend(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<AdminInviteRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let _admin = state.require_admin(&headers).await?;

    let email = req.email.trim().to_ascii_lowercase();
    if !email.contains('@') || !email.contains('.') {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "请输入合法的好友邮箱地址",
        ));
    }

    let quota_gb = req
        .quota_gb
        .unwrap_or(state.default_user_quota_gb)
        .clamp(1, 700);
    let initial_password_6char = INITIAL_FRIEND_PASSWORD.to_string();
    let password_hash = hash_password(&initial_password_6char)
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let storage_dir = sanitize_email_to_dir(&email);
    let now = now_unix();

    ensure_user_storage_dirs(&state.storage_root, &storage_dir).await?;

    let inserted = sqlx::query(
        r#"
        INSERT INTO users (email, storage_dir, password_hash, role, quota_gb, is_active, created_at)
        VALUES (?, ?, ?, 'user', ?, 1, ?)
        ON CONFLICT(email) DO NOTHING
        "#,
    )
    .bind(&email)
    .bind(&storage_dir)
    .bind(&password_hash)
    .bind(quota_gb)
    .bind(now)
    .execute(&state.db)
    .await
    .map_err(|e| {
        err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("创建好友账号失败: {e}"),
        )
    })?;
    if inserted.rows_affected() == 0 {
        return Err(err_resp(StatusCode::CONFLICT, "该邮箱账号已存在，请在账号管理中操作"));
    }

    let (email_sent, notice_code, mail_detail) = match state
        .smtp
        .send_invite_email(&email, &initial_password_6char, quota_gb)
        .await
    {
        Ok(_) => (true, "auth.invite_sent", None),
        Err(e) => (false, "auth.invite_mail_failed", Some(e)),
    };

    Ok(Json(crate::i18n::localize_message_body(serde_json::json!({
        "ok": true,
        "email": email,
        "generated_password_6char": initial_password_6char,
        "storage_dir": storage_dir,
        "quota_gb": quota_gb,
        "email_sent": email_sent,
        "message": i18n::text(notice_code, &serde_json::json!({"email":email})),
        "message_code": notice_code,
        "message_params": {"email":email},
        "detail": mail_detail
    }))))
}

#[derive(Deserialize)]
struct UpdateUserRequest {
    quota_gb: Option<i64>,
    is_active: Option<bool>,
}

async fn admin_update_user(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(user_id): AxumPath<i64>,
    Json(req): Json<UpdateUserRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let _admin = state.require_admin(&headers).await?;

    if let Some(q) = req.quota_gb {
        let clamped = q.clamp(1, 700);
        sqlx::query("UPDATE users SET quota_gb = ? WHERE id = ?")
            .bind(clamped)
            .bind(user_id)
            .execute(&state.db)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    }

    if let Some(active) = req.is_active {
        sqlx::query("UPDATE users SET is_active = ? WHERE id = ? AND role != 'admin'")
            .bind(if active { 1 } else { 0 })
            .bind(user_id)
            .execute(&state.db)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        if !active {
            let _ = sqlx::query("DELETE FROM sessions WHERE user_id = ?")
                .bind(user_id)
                .execute(&state.db)
                .await;
        }
    }

    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn admin_delete_user(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(user_id): AxumPath<i64>,
) -> Result<Json<serde_json::Value>, Response> {
    let _admin = state.require_admin(&headers).await?;
    sqlx::query("DELETE FROM users WHERE id = ? AND role != 'admin'")
        .bind(user_id)
        .execute(&state.db)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

// ============================================================================
// 子服务管理、单人 GPU 沙盒锁（先到先得 + 30分钟自动休眠）与管理员一键按钮控制
// ============================================================================

#[derive(Serialize, Clone, Debug)]
pub struct ServiceStatusView {
    pub service_id: String,
    pub display_name: String,
    pub description: String,
    pub display_name_code: String,
    pub description_code: String,
    pub container_name: String,
    pub enabled: bool,
    pub is_exclusive: bool,
    pub idle_timeout_minutes: i64,
    pub occupied_by_email: Option<String>,
    pub occupied_since: Option<i64>,
    pub last_active_at: Option<i64>,
    pub container: ContainerLiveStats,
    pub runtime_kind: String,
    pub container_exists: bool,
}

async fn collect_services_view(state: &AppState) -> Vec<ServiceStatusView> {
    let rows = sqlx::query(
        r#"
        SELECT service_id, display_name, description, container_name, enabled,
               is_exclusive, idle_timeout_minutes, occupied_by_email, occupied_since, last_active_at
        FROM managed_services ORDER BY service_id ASC
        "#,
    )
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();

    let managed_names: Vec<String> = rows
        .iter()
        .filter(|row| {
            !matches!(
                row.get::<&str, _>("service_id"),
                "watch_party" | "downloader" | "toolbox"
            )
        })
        .map(|row| row.get("container_name"))
        .collect();
    let (docker_stats, native_drive_running) =
        tokio::join!(collect_docker_container_stats(&managed_names), async {
            state
                .http_client
                .get(format!("{}/api/drive/health", state.drive_internal_url))
                .header("x-open-service-locale", i18n::current().as_str())
                .timeout(Duration::from_secs(1))
                .send()
                .await
                .is_ok_and(|response| response.status().is_success())
        });

    let mut list = Vec::new();
    for r in rows {
        let service_id: String = r.get("service_id");
        let container_name: String = r.get("container_name");
        let enabled = r.get::<i64, _>("enabled") != 0;
        let builtin = matches!(
            service_id.as_str(),
            "watch_party" | "downloader" | "toolbox"
        );
        let container_exists = !builtin && docker_stats.contains_key(&container_name);
        let runtime_kind = if builtin {
            "builtin"
        } else if service_id == "drive" && !container_exists {
            "native"
        } else {
            "container"
        };

        let mut container = (if builtin {
            None
        } else {
            docker_stats.get(&container_name)
        })
        .cloned()
        .unwrap_or_else(|| ContainerLiveStats {
            running: if builtin {
                enabled
            } else {
                service_id == "drive" && native_drive_running
            },
            status_text: if builtin {
                "由主服务提供".into()
            } else if service_id == "drive" {
                if native_drive_running {
                    "宿主机运行中"
                } else {
                    "宿主机未运行"
                }
                .into()
            } else {
                "容器尚未创建".into()
            },
            status_code: String::new(),
            status_params: serde_json::json!({}),
            cpu_pct: "—".into(),
            mem_usage: "—".into(),
            net_io: "—".into(),
        });

        let (status_code, status_params) = if let Some(code) = i18n::code_for(&container.status_text) {
            (code.to_string(), serde_json::json!({}))
        } else if let Some(status) = container.status_text.strip_suffix("（资源统计暂不可用）") {
            ("container.stats_unavailable".into(), serde_json::json!({"status":status}))
        } else { ("container.raw".into(), serde_json::json!({"detail":container.status_text})) };
        container.status_text = i18n::text(&status_code, &status_params);
        container.status_code = status_code;
        container.status_params = status_params;

        list.push(ServiceStatusView {
            display_name_code: format!("service.{service_id}.name"),
            description_code: format!("service.{service_id}.description"),
            service_id,
            display_name: i18n::original_text(r.get::<&str, _>("display_name")),
            description: i18n::original_text(r.get::<&str, _>("description")),
            container_name,
            enabled,
            is_exclusive: r.get::<i64, _>("is_exclusive") != 0,
            idle_timeout_minutes: r.get("idle_timeout_minutes"),
            occupied_by_email: r.get("occupied_by_email"),
            occupied_since: r.get("occupied_since"),
            last_active_at: r.get("last_active_at"),
            container,
            runtime_kind: runtime_kind.into(),
            container_exists,
        });
    }
    list
}

async fn list_services(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Vec<ServiceStatusView>>, Response> {
    let _user = state.authenticate(&headers).await?;
    Ok(Json(collect_services_view(&state).await))
}

/// 好友请求启动/占用某个子服务（如 Applio 单人 GPU 工坊）
async fn acquire_service(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(service_id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.authenticate(&headers).await?;
    if service_id == "applio" {
        applio::start(state.clone(), user.clone()).await?;
        return Ok(Json(
            crate::i18n::localize_message_body(serde_json::json!({"ok":true,"service_id":"applio","message":"正在启动独立工坊容器"})),
        ));
    }

    let row = sqlx::query(
        r#"
        SELECT display_name, container_name, enabled, is_exclusive, idle_timeout_minutes,
               occupied_by_email, last_active_at
        FROM managed_services WHERE service_id = ?
        "#,
    )
    .bind(&service_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "子服务不存在"))?;

    let display_name = i18n::original_text(row.get::<&str, _>("display_name"));
    let container_name: String = row.get("container_name");
    let enabled: i64 = row.get("enabled");
    let is_exclusive: i64 = row.get("is_exclusive");
    let idle_timeout_minutes: i64 = row.get("idle_timeout_minutes");
    let occupied_by: Option<String> = row.get("occupied_by_email");
    let last_active_at: Option<i64> = row.get("last_active_at");

    if enabled == 0 && user.role != "admin" {
        return Err(i18n::error_code(
            StatusCode::FORBIDDEN,
            "service.closed", serde_json::json!({"service":display_name}),
        ));
    }

    let now = now_unix();

    if is_exclusive != 0 {
        if let Some(ref current_owner) = occupied_by {
            let expired = last_active_at
                .map(|last| now - last >= idle_timeout_minutes * 60)
                .unwrap_or(false);

            if current_owner != &user.email && !expired {
                let mins_used = last_active_at
                    .map(|last| ((now - last) / 60).max(0))
                    .unwrap_or(0);
                return Err(i18n::error_code(
                    StatusCode::CONFLICT,
                    "service.occupied", serde_json::json!({"email":current_owner,"service":display_name,"minutes":mins_used,"timeout":idle_timeout_minutes}),
                ));
            }
        }

        ensure_user_storage_dirs(&state.storage_root, &user.storage_dir).await?;
        control_docker_container(&container_name, "start")
            .await
            .map_err(|error| err_resp(StatusCode::BAD_GATEWAY, error))?;

        sqlx::query(
            r#"
            UPDATE managed_services
            SET occupied_by_email = ?, occupied_since = COALESCE(occupied_since, ?), last_active_at = ?
            WHERE service_id = ?
            "#,
        )
        .bind(&user.email)
        .bind(now)
        .bind(now)
        .bind(&service_id)
        .execute(&state.db)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

        state.record_activity(
            &user.email,
            &service_id,
            format!(
                "已锁定并挂载个人工作区 (storage/users/{}/applio)",
                user.storage_dir
            ),
        );
    }

    Ok(Json(crate::i18n::localize_message_body(serde_json::json!({
        "ok": true,
        "service_id": service_id,
        "occupied_by_email": user.email,
        "workspace_dir": format!("storage/users/{}/applio", user.storage_dir),
        "message": format!("{} 已就绪", display_name)
    }))))
}

/// 好友主动释放独占子服务并停止容器释放 8GB 显存
async fn release_service(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(service_id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.authenticate(&headers).await?;
    if service_id == "applio" {
        applio::stop(&state, &user).await?;
        return Ok(Json(
            crate::i18n::localize_message_body(serde_json::json!({"ok":true,"message":"工坊已停止并释放占用"})),
        ));
    }

    let row = sqlx::query(
        "SELECT container_name, occupied_by_email FROM managed_services WHERE service_id = ?",
    )
    .bind(&service_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "子服务不存在"))?;

    let container_name: String = row.get("container_name");
    let occupied_by: Option<String> = row.get("occupied_by_email");

    if occupied_by.as_deref() != Some(&user.email) && user.role != "admin" {
        return Err(err_resp(StatusCode::FORBIDDEN, "你当前并未占用该服务"));
    }

    let _ = control_docker_container(&container_name, "stop").await;

    sqlx::query(
        "UPDATE managed_services SET occupied_by_email = NULL, occupied_since = NULL, last_active_at = NULL WHERE service_id = ?",
    )
    .bind(&service_id)
    .execute(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    state.record_activity(
        &user.email,
        "portal",
        format!("已主动结束 {} 并释放显卡显存", service_id),
    );

    Ok(Json(crate::i18n::localize_message_body(serde_json::json!({
        "ok": true,
        "message": "已释放服务占用并关闭容器回收显存"
    }))))
}

#[derive(Deserialize)]
struct AdminServiceControlRequest {
    action: String, // "enable" | "disable" | "start" | "stop" | "restart" | "force_evict"
}

async fn admin_control_service(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(service_id): AxumPath<String>,
    Json(req): Json<AdminServiceControlRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let admin = state.require_admin(&headers).await?;
    if service_id == "applio" {
        let message = applio::admin_control(state.clone(), &admin, &req.action).await?;
        return Ok(Json(crate::i18n::localize_message_body(serde_json::json!({"ok":true,"message":message}))));
    }

    let row = sqlx::query(
        "SELECT display_name, container_name, occupied_by_email FROM managed_services WHERE service_id = ?",
    )
    .bind(&service_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "子服务不存在"))?;

    let display_name = i18n::original_text(row.get::<&str, _>("display_name"));
    let container_name: String = row.get("container_name");
    let occupied_by: Option<String> = row.get("occupied_by_email");

    let detail_msg = match req.action.as_str() {
        "enable" => {
            sqlx::query("UPDATE managed_services SET enabled = 1 WHERE service_id = ?")
                .bind(&service_id)
                .execute(&state.db)
                .await
                .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            if service_id != "applio" {
                let _ = control_docker_container(&container_name, "start").await;
            }
            format!("已开启子服务【{}】", display_name)
        }
        "disable" => {
            sqlx::query(
                "UPDATE managed_services SET enabled = 0, occupied_by_email = NULL, occupied_since = NULL, last_active_at = NULL WHERE service_id = ?",
            )
            .bind(&service_id)
            .execute(&state.db)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            let _ = control_docker_container(&container_name, "stop").await;
            format!("已关闭子服务【{}】并回收资源", display_name)
        }
        "force_evict" => {
            sqlx::query(
                "UPDATE managed_services SET occupied_by_email = NULL, occupied_since = NULL, last_active_at = NULL WHERE service_id = ?",
            )
            .bind(&service_id)
            .execute(&state.db)
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            let _ = control_docker_container(&container_name, "stop").await;
            if let Some(occ) = occupied_by {
                state.active_tasks.remove(&occ);
                format!("已强制中断 {} 的占用并停止容器释放显存", occ)
            } else {
                format!("已重置【{}】占用锁并停止容器", display_name)
            }
        }
        "start" | "stop" | "restart" => {
            match control_docker_container(&container_name, &req.action).await {
                Ok(m) => {
                    if req.action != "restart" {
                        sqlx::query("UPDATE managed_services SET enabled=? WHERE service_id=?")
                            .bind(if req.action == "start" { 1 } else { 0 })
                            .bind(&service_id)
                            .execute(&state.db)
                            .await
                            .map_err(|e| {
                                err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
                            })?;
                    }
                    m
                }
                Err(e) => return Err(err_resp(StatusCode::BAD_GATEWAY, e)),
            }
        }
        _ => return Err(err_resp(StatusCode::BAD_REQUEST, "未知控制动作")),
    };

    state.record_activity_code(
        &admin.email,
        &service_id,
        "activity.admin_controlled", serde_json::json!({"action":req.action,"service":service_id}),
    );

    Ok(Json(crate::i18n::localize_message_body(serde_json::json!({
        "ok": true,
        "message": detail_msg
    }))))
}

// ============================================================================
// 实时监控快照与 WebSocket 推送（GPU / CPU / 32G内存 / 700G磁盘 / 子服务 / 在线任务）
// ============================================================================

#[derive(Deserialize)]
struct InternalActivityReport {
    email: String,
    service_id: String,
    task: String,
}

async fn internal_report_activity(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<InternalActivityReport>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.authenticate(&headers).await?;
    if user.email != req.email {
        return Err(err_resp(StatusCode::FORBIDDEN, "活动身份无效"));
    }
    state.record_activity(&req.email, &req.service_id, req.task);
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Serialize)]
pub struct MonitorSnapshot {
    pub timestamp: i64,
    pub system: SystemMetrics,
    pub services: Vec<ServiceStatusView>,
    pub active_tasks: Vec<ActiveTaskInfo>,
}

async fn build_monitor_snapshot(state: &AppState) -> MonitorSnapshot {
    let system = state
        .hw_monitor
        .collect_system_metrics(&state.storage_root)
        .await;
    let services = collect_services_view(state).await;
    let now = now_unix();

    let mut active_tasks: Vec<ActiveTaskInfo> = state
        .active_tasks
        .iter()
        .filter(|entry| now - entry.value().updated_at <= 1800)
        .map(|entry| {
            let mut task = entry.value().clone();
            task.task = i18n::text(&task.task_code, &task.task_params);
            task
        })
        .collect();
    active_tasks.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

    MonitorSnapshot {
        timestamp: now,
        system,
        services,
        active_tasks,
    }
}

async fn monitor_snapshot_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<MonitorSnapshot>, Response> {
    let _user = state.authenticate(&headers).await?;
    Ok(Json(build_monitor_snapshot(&state).await))
}

async fn monitor_ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    state.authenticate(&headers).await?;
    let locale = i18n::current();
    Ok(ws.on_upgrade(move |mut socket: WebSocket| i18n::scope(locale, async move {
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        loop {
            interval.tick().await;
            if state.authenticate(&headers).await.is_err() {
                break;
            }
            let snap = build_monitor_snapshot(&state).await;
            if let Ok(json_text) = serde_json::to_string(&snap) {
                if socket.send(WsMessage::Text(json_text)).await.is_err() {
                    break;
                }
            }
        }
    })))
}

// ============================================================================
// 内置网盘子服务透明网关转发（自动验票并注入 X-Auth-* 头部）
// ============================================================================

async fn proxy_to_drive(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    req: Request,
) -> Result<Response, Response> {
    let activity_method = req.method().clone();
    let activity_uri = req.uri().clone();
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| req.uri().path().to_string());

    let is_public_share = path_and_query.starts_with("/api/public/share/");
    if req.uri().path().starts_with("/api/drive/internal/") {
        return Err(err_resp(StatusCode::NOT_FOUND, "接口不存在"));
    }

    let mut maybe_user = None;
    if !is_public_share {
        // 检查网盘子服务是否被管理员关闭
        let drive_enabled =
            sqlx::query("SELECT enabled FROM managed_services WHERE service_id = 'drive'")
                .fetch_optional(&state.db)
                .await
                .ok()
                .flatten()
                .map(|r| r.get::<i64, _>("enabled") != 0)
                .unwrap_or(true);

        let u = state.authenticate(&headers).await?;
        if !drive_enabled && u.role != "admin" {
            return Err(err_resp(
                StatusCode::FORBIDDEN,
                "网盘子服务当前已被管理员暂时关闭",
            ));
        }
        maybe_user = Some(u);
    }

    let target_url = format!("{}{}", state.drive_internal_url, path_and_query);
    let method = reqwest::Method::from_bytes(req.method().as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);

    let mut proxy_req = state.http_client.request(method, &target_url)
        .header("x-open-service-locale", i18n::current().as_str());

    // 透传 Range / Content-Type 等关键请求头
    for (k, v) in req.headers().iter() {
        let name = k.as_str();
        if name.eq_ignore_ascii_case("range")
            || name.eq_ignore_ascii_case("content-type")
            || name.eq_ignore_ascii_case("content-length")
        {
            if let Ok(val_str) = v.to_str() {
                proxy_req = proxy_req.header(name, val_str);
            }
        }
    }

    if let Some(u) = maybe_user.as_ref() {
        proxy_req = proxy_req
            .header("X-Auth-Email", &u.email)
            .header("X-Auth-Role", &u.role)
            .header("X-Auth-Storage-Dir", &u.storage_dir)
            .header("X-Auth-Quota-GB", u.quota_gb.to_string());
    }

    let body_stream = req.into_body().into_data_stream();
    proxy_req = proxy_req.body(reqwest::Body::wrap_stream(body_stream));

    let upstream_resp = proxy_req.send().await.map_err(|e| {
        err_resp(
            StatusCode::BAD_GATEWAY,
            format!("连接网盘子服务 (open-service-drive) 失败: {e}"),
        )
    })?;

    let status = StatusCode::from_u16(upstream_resp.status().as_u16())
        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    if let Some(user) = maybe_user.as_ref() {
        drive_activity::record_success(&state, user, &activity_method, &activity_uri, status);
    }
    let mut builder = Response::builder().status(status);

    for (k, v) in upstream_resp.headers().iter() {
        if let Ok(hv) = HeaderValue::from_bytes(v.as_bytes()) {
            builder = builder.header(k.as_str(), hv);
        }
    }

    let stream = upstream_resp.bytes_stream();
    Ok(builder.body(Body::from_stream(stream)).unwrap())
}

fn applio_public_origin(base_url: &str) -> Result<(String, String), Response> {
    let url = reqwest::Url::parse(base_url)
        .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "PUBLIC_BASE_URL 地址无效"))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(err_resp(
            StatusCode::SERVICE_UNAVAILABLE,
            "PUBLIC_BASE_URL 需为 HTTP 或 HTTPS 地址",
        ));
    }
    let origin = url.origin().ascii_serialization();
    let (_, host) = origin
        .split_once("://")
        .ok_or_else(|| err_resp(StatusCode::SERVICE_UNAVAILABLE, "PUBLIC_BASE_URL 地址无效"))?;
    Ok((url.scheme().to_owned(), host.to_owned()))
}

fn applio_proxy_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        // Keep Content-Encoding, Content-Length and byte ranges consistent with the body.
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .build()
        .expect("Failed to create Applio proxy client")
}

fn applio_gradio_routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/applio/gradio", axum::routing::any(proxy_to_applio_gradio))
        .route(
            "/applio/gradio/",
            axum::routing::any(proxy_to_applio_gradio),
        )
        .route(
            "/applio/gradio/*path",
            axum::routing::any(proxy_to_applio_gradio),
        )
}

fn applio_target_url(base: &str, uri: &axum::http::Uri) -> String {
    let path = uri
        .path()
        .strip_prefix("/applio/gradio")
        .unwrap_or(uri.path());
    let path = if path.is_empty() { "/" } else { path };
    let query = uri
        .query()
        .map(|query| format!("?{query}"))
        .unwrap_or_default();
    format!("{}{path}{query}", base.trim_end_matches('/'))
}

fn applio_redirect_location(
    location: &HeaderValue,
    target_url: &str,
    public_scheme: &str,
    public_host: &str,
) -> HeaderValue {
    let rewritten = (|| {
        let upstream = reqwest::Url::parse(target_url).ok()?;
        let resolved = upstream.join(location.to_str().ok()?).ok()?;
        if resolved.origin() != upstream.origin() {
            return None;
        }
        let path = resolved.path();
        let prefix = if path == "/applio/gradio" || path.starts_with("/applio/gradio/") {
            ""
        } else {
            "/applio/gradio"
        };
        let query = resolved
            .query()
            .map(|query| format!("?{query}"))
            .unwrap_or_default();
        let fragment = resolved
            .fragment()
            .map(|part| format!("#{part}"))
            .unwrap_or_default();
        HeaderValue::from_str(&format!(
            "{public_scheme}://{public_host}{prefix}{path}{query}{fragment}"
        ))
        .ok()
    })();
    rewritten.unwrap_or_else(|| location.clone())
}

fn applio_hop_header(name: &axum::http::HeaderName, headers: &HeaderMap) -> bool {
    matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    ) || headers.get_all(header::CONNECTION).iter().any(|value| {
        value.to_str().is_ok_and(|value| {
            value
                .split(',')
                .any(|token| token.trim().eq_ignore_ascii_case(name.as_str()))
        })
    })
}

async fn proxy_to_applio_gradio(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ws: Option<WebSocketUpgrade>,
    req: Request,
) -> Result<Response, Response> {
    let (_workspace_lease, lifecycle) = tokio::time::timeout(Duration::from_secs(5), async {
        let lease = state.applio_request_lock.clone().read_owned().await;
        let lifecycle = state.service_lifecycle_lock.clone().lock_owned().await;
        (lease, lifecycle)
    })
    .await
    .map_err(|_| {
        err_resp(
            StatusCode::SERVICE_UNAVAILABLE,
            "工坊正在切换或执行模型操作，请稍后重试",
        )
    })?;
    let user = state.require_service(&headers, "applio").await?;
    applio::authorize(&state, &user).await?;
    state.record_activity(&user.email, "applio", "正在使用 Applio Gradio 界面");

    if req.uri().path() == "/applio/gradio"
        && matches!(req.method(), &Method::GET | &Method::HEAD)
        && ws.is_none()
    {
        // Gradio's document uses ./assets URLs, which require the directory URL.
        let query = req
            .uri()
            .query()
            .map(|query| format!("?{query}"))
            .unwrap_or_default();
        return Ok(Response::builder()
            .status(StatusCode::TEMPORARY_REDIRECT)
            .header(header::LOCATION, format!("/applio/gradio/{query}"))
            .body(Body::empty())
            .unwrap());
    }

    let target_url = applio_target_url(&state.applio_internal_url, req.uri());
    // Gradio constructs asset and queue URLs from the external origin.
    let (public_scheme, public_host) = applio_public_origin(&state.smtp.public_base_url)?;
    // The read lease prevents workspace replacement while requests run concurrently.
    drop(lifecycle);

    if let Some(ws) = ws {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let ws_url = target_url
            .replacen("http://", "ws://", 1)
            .replacen("https://", "wss://", 1);
        let mut upstream_request = ws_url
            .into_client_request()
            .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "工坊 WebSocket 地址无效"))?;
        upstream_request.headers_mut().insert("x-open-service-locale", HeaderValue::from_static(i18n::current().as_str()));
        upstream_request.headers_mut().insert(
            "x-forwarded-host",
            HeaderValue::from_str(&public_host).unwrap(),
        );
        upstream_request.headers_mut().insert(
            "x-forwarded-proto",
            HeaderValue::from_str(&public_scheme).unwrap(),
        );
        let (upstream, _) = tokio_tungstenite::connect_async(upstream_request)
            .await
            .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "无法连接工坊 WebSocket"))?;
        return Ok(ws.on_upgrade(move |socket| async move {
            use tokio_tungstenite::tungstenite::Message as UpstreamMessage;
            let (mut client_tx, mut client_rx) = socket.split();
            let (mut upstream_tx, mut upstream_rx) = upstream.split();
            let to_upstream = async {
                while let Some(Ok(message)) = client_rx.next().await {
                    if state.authenticate(&headers).await.is_err()
                        || applio::authorize(&state, &user).await.is_err()
                    {
                        break;
                    }
                    let converted = match message {
                        WsMessage::Text(s) => UpstreamMessage::Text(s),
                        WsMessage::Binary(b) => UpstreamMessage::Binary(b),
                        WsMessage::Ping(b) => UpstreamMessage::Ping(b),
                        WsMessage::Pong(b) => UpstreamMessage::Pong(b),
                        WsMessage::Close(_) => UpstreamMessage::Close(None),
                    };
                    if upstream_tx.send(converted).await.is_err() {
                        break;
                    }
                }
            };
            let to_client = async {
                while let Some(Ok(message)) = upstream_rx.next().await {
                    let converted = match message {
                        UpstreamMessage::Text(s) => WsMessage::Text(s),
                        UpstreamMessage::Binary(b) => WsMessage::Binary(b),
                        UpstreamMessage::Ping(b) => WsMessage::Ping(b),
                        UpstreamMessage::Pong(b) => WsMessage::Pong(b),
                        UpstreamMessage::Close(_) => WsMessage::Close(None),
                        UpstreamMessage::Frame(_) => continue,
                    };
                    if client_tx.send(converted).await.is_err() {
                        break;
                    }
                }
            };
            tokio::select! { _ = to_upstream => {}, _ = to_client => {} }
        }));
    }

    let method = reqwest::Method::from_bytes(req.method().as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut proxy_req = state
        .applio_http_client
        .request(method, &target_url)
        .header("x-open-service-locale", i18n::current().as_str())
        .header("x-forwarded-host", &public_host)
        .header("x-forwarded-proto", &public_scheme);

    let range = req.headers().contains_key(header::RANGE);
    for (k, v) in req.headers().iter() {
        let name = k.as_str();
        if !(range && k == header::ACCEPT_ENCODING)
            && !applio_hop_header(k, req.headers())
            && [
                "content-type",
                "accept",
                "range",
                "content-length",
                "accept-encoding",
                "if-range",
                "if-none-match",
                "if-modified-since",
                "last-event-id",
            ]
            .iter()
            .any(|allowed| name.eq_ignore_ascii_case(allowed))
        {
            proxy_req = proxy_req.header(k, v);
        }
    }
    if range {
        proxy_req = proxy_req.header(header::ACCEPT_ENCODING, "identity");
    }

    let body_stream = req.into_body().into_data_stream();
    proxy_req = proxy_req.body(reqwest::Body::wrap_stream(body_stream));

    match proxy_req.send().await {
        Ok(upstream_resp) => {
            let status =
                StatusCode::from_u16(upstream_resp.status().as_u16()).unwrap_or(StatusCode::OK);
            let mut builder = Response::builder().status(status);
            for (k, v) in upstream_resp.headers().iter() {
                if applio_hop_header(k, upstream_resp.headers()) {
                    continue;
                }
                let value = if k == header::LOCATION {
                    applio_redirect_location(v, &target_url, &public_scheme, &public_host)
                } else {
                    v.clone()
                };
                builder = builder.header(k, value);
            }
            Ok(builder
                .body(Body::from_stream(upstream_resp.bytes_stream()))
                .unwrap())
        }
        Err(_) => Err(err_resp(
            StatusCode::SERVICE_UNAVAILABLE,
            "工坊正在启动，请稍后刷新",
        )),
    }
}

// ============================================================================
// 数据库初始化与管理员自动种子创建
// ============================================================================

async fn init_core_db(pool: &SqlitePool, storage_root: &Path) -> Result<(), sqlx::Error> {
    sqlx::query("PRAGMA journal_mode = WAL;")
        .execute(pool)
        .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT UNIQUE NOT NULL,
            storage_dir TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'user',
            quota_gb INTEGER NOT NULL DEFAULT 50,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL
        );
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS verification_codes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT NOT NULL,
            code TEXT NOT NULL,
            purpose TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            used INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
        );
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS sessions (
            token_hash TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL,
            email TEXT NOT NULL,
            role TEXT NOT NULL,
            ip_addr TEXT,
            user_agent TEXT,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            last_seen_at INTEGER NOT NULL,
            FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
        );
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS managed_services (
            service_id TEXT PRIMARY KEY,
            display_name TEXT NOT NULL,
            description TEXT NOT NULL,
            container_name TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            is_exclusive INTEGER NOT NULL DEFAULT 0,
            idle_timeout_minutes INTEGER NOT NULL DEFAULT 30,
            occupied_by_email TEXT,
            occupied_since INTEGER,
            last_active_at INTEGER
        );
        "#,
    )
    .execute(pool)
    .await?;

    let idle_timeout = std::env::var("GPU_EXCLUSIVE_IDLE_TIMEOUT_MINUTES")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(30);

    // 注册 5 个子服务
    sqlx::query(
        r#"
        INSERT OR REPLACE INTO managed_services (
            service_id, display_name, description, container_name, enabled, is_exclusive, idle_timeout_minutes,
            occupied_by_email, occupied_since, last_active_at
        ) VALUES
        ('drive', '个人网盘', '日常文件存储、大文件分片续传与短期分享链接', 'open-service-drive',
            COALESCE((SELECT enabled FROM managed_services WHERE service_id = 'drive'), 1), 0, 0, NULL, NULL, NULL),
        ('applio', 'Applio', '原生语音转换、模型训练与模型共享，一次供一人使用', 'open-service-applio',
            COALESCE((SELECT enabled FROM managed_services WHERE service_id = 'applio'), 1), 1, ?,
            (SELECT occupied_by_email FROM managed_services WHERE service_id = 'applio'),
            (SELECT occupied_since FROM managed_services WHERE service_id = 'applio'),
            (SELECT last_active_at FROM managed_services WHERE service_id = 'applio')),
        ('downloader', '媒体下载', '解析网页音视频或直链，直接保存到网盘或 Applio 音频目录', 'open-service-downloader',
            COALESCE((SELECT enabled FROM managed_services WHERE service_id = 'downloader'), 1), 0, 0, NULL, NULL, NULL),
        ('watch_party', '一起看放映室', '通过 6 位房间号或链接邀请好友，同步播放网盘视频并实时聊天', 'open-service-watch-party',
            COALESCE((SELECT enabled FROM managed_services WHERE service_id = 'watch_party'), 1), 0, 0, NULL, NULL, NULL),
        ('toolbox', '常用工具箱', '音频混音裁剪、格式转换、图片压缩去隐私、二维码生成与日常编码工具', 'open-service-toolbox',
            COALESCE((SELECT enabled FROM managed_services WHERE service_id = 'toolbox'), 1), 0, 0, NULL, NULL, NULL)
        "#,
    )
    .bind(idle_timeout)
    .execute(pool)
    .await?;

    // 自动根据 .env 初始化唯一管理员账号
    let admin_email = std::env::var("ADMIN_EMAIL")
        .unwrap_or_else(|_| "admin@qq.com".to_string())
        .trim()
        .to_ascii_lowercase();
    let admin_init_pwd =
        std::env::var("ADMIN_INITIAL_PASSWORD").unwrap_or_else(|_| "ChangeMe123!".to_string());
    let admin_quota = std::env::var("ADMIN_DEFAULT_QUOTA_GB")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(200);

    let admin_storage_dir = sanitize_email_to_dir(&admin_email);
    features::ensure_applio_initialized(storage_root, &admin_storage_dir)
        .await
        .map_err(|_| sqlx::Error::Protocol("用户存储目录不安全或无法访问".into()))?;

    let existing_admin = sqlx::query("SELECT id FROM users WHERE role = 'admin' LIMIT 1")
        .fetch_optional(pool)
        .await?;

    if existing_admin.is_none() {
        let storage_dir = admin_storage_dir.clone();
        let pwd_hash = hash_password(&admin_init_pwd).expect("Failed to hash admin password");
        ensure_user_storage_dirs(storage_root, &storage_dir)
            .await
            .map_err(|_| sqlx::Error::Protocol("用户存储目录不安全或无法访问".into()))?;
        storage::ensure_safe_dir(storage_root, "public")
            .await
            .map_err(|_| sqlx::Error::Protocol("公共存储目录不安全或无法访问".into()))?;

        sqlx::query(
            r#"
            INSERT INTO users (email, storage_dir, password_hash, role, quota_gb, is_active, created_at)
            VALUES (?, ?, ?, 'admin', ?, 1, ?)
            "#,
        )
        .bind(&admin_email)
        .bind(&storage_dir)
        .bind(&pwd_hash)
        .bind(admin_quota)
        .bind(now_unix())
        .execute(pool)
        .await?;

        info!(
            "已从 .env 初始化唯一管理员账号: {} (隔离目录: storage/users/{})",
            admin_email, storage_dir
        );
    }

    Ok(())
}

fn configured_relative_path(project_root: &Path, configured: &Path) -> Result<String, String> {
    let relative = if configured.is_absolute() {
        configured
            .strip_prefix(project_root)
            .map_err(|_| "路径超出项目目录")?
    } else {
        configured
    };
    let mut parts = Vec::new();
    for component in relative.components() {
        match component {
            std::path::Component::Normal(part) => {
                let value = part.to_str().ok_or("路径编码无效")?;
                if value.contains([':', '\0']) {
                    return Err("路径包含非法字符".into());
                }
                parts.push(value);
            }
            std::path::Component::CurDir => {}
            _ => return Err("路径超出项目目录".into()),
        }
    }
    Ok(parts.join("/"))
}

#[tokio::main]
async fn main() {
    let source_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let project_root = if source_root.is_dir() {
        source_root.to_path_buf()
    } else {
        std::env::current_exe()
            .expect("无法定位程序")
            .parent()
            .unwrap()
            .to_path_buf()
    };
    std::env::set_current_dir(&project_root).expect("无法进入项目目录");
    storage::ensure_safe_dir(&project_root, "")
        .await
        .expect("项目根目录不能包含链接或目录联接");
    let env_file = storage::ensure_safe_file(&project_root, ".env")
        .await
        .expect("环境配置路径不安全");
    let _ = dotenvy::from_path(&env_file);
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let storage_value = std::env::var("STORAGE_ROOT_PATH").unwrap_or_else(|_| "./storage".into());
    let storage_relative = configured_relative_path(&project_root, Path::new(&storage_value))
        .expect("存储目录必须位于项目目录内");
    let storage_root = storage::ensure_safe_dir(&project_root, &storage_relative)
        .await
        .expect("存储目录不安全");
    let data_value = std::env::var("CORE_DATA_DIR").unwrap_or_else(|_| "./gateway/data".into());
    let data_relative = configured_relative_path(&project_root, Path::new(&data_value))
        .expect("数据库目录必须位于项目目录内");
    let data_dir = storage::ensure_safe_dir(&project_root, &data_relative)
        .await
        .expect("数据库目录不安全");
    let runtime_dir = storage::ensure_safe_dir(&storage_root, "runtime")
        .await
        .expect("运行时目录不安全");
    storage::configure_runtime(project_root.clone(), runtime_dir.clone())
        .await
        .expect("无法初始化运行时目录");
    for variable in ["TMP", "TEMP", "TMPDIR", "SQLITE_TMPDIR"] {
        std::env::set_var(variable, &runtime_dir);
    }

    let db_url = std::env::var("CORE_DATABASE_URL").unwrap_or_else(|_| {
        let db_file = data_dir.join("core.db");
        format!(
            "sqlite://{}?mode=rwc",
            db_file.to_string_lossy().replace('\\', "/")
        )
    });

    let options = sqlx::sqlite::SqliteConnectOptions::from_str(&db_url).expect("数据库地址无效");
    let db_relative = configured_relative_path(&project_root, options.get_filename())
        .expect("数据库文件必须位于项目目录内");
    let safe_database = storage::ensure_safe_file(&project_root, &db_relative)
        .await
        .expect("数据库路径不安全");
    for suffix in ["-wal", "-shm", "-journal"] {
        storage::ensure_safe_file(&project_root, &format!("{db_relative}{suffix}"))
            .await
            .expect("数据库辅助文件路径不安全");
    }
    let pool = SqlitePoolOptions::new()
        .max_connections(10)
        .connect_with(options.filename(safe_database))
        .await
        .expect("Failed to connect to core.db");

    init_core_db(&pool, &storage_root)
        .await
        .expect("Failed to initialize core.db");

    let drive_port = std::env::var("DRIVE_INTERNAL_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(3001);
    let drive_internal_url = std::env::var("DRIVE_INTERNAL_URL")
        .unwrap_or_else(|_| format!("http://127.0.0.1:{drive_port}"));

    let default_user_quota_gb = std::env::var("USER_DEFAULT_QUOTA_GB")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(50);

    let gpu_idle_timeout_minutes = std::env::var("GPU_EXCLUSIVE_IDLE_TIMEOUT_MINUTES")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(30);

    let state = Arc::new(AppState {
        db: pool,
        storage_root,
        smtp: SmtpConfig::from_env(),
        hw_monitor: HardwareMonitor::new(),
        active_tasks: Arc::new(DashMap::new()),
        watch_rooms: Arc::new(DashMap::new()),
        extract_tasks: Arc::new(DashMap::new()),
        applio_init_log: Arc::new(std::sync::Mutex::new("Applio 工作区目录已准备".to_string())),
        drive_internal_url,
        http_client: reqwest::Client::new(),
        applio_http_client: applio_proxy_client(),
        default_user_quota_gb,
        gpu_idle_timeout_minutes,
        service_lifecycle_lock: Arc::new(tokio::sync::Mutex::new(())),
        applio_request_lock: Arc::new(tokio::sync::RwLock::new(())),
        applio_start_generation: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        applio_pending_generation: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        auth_attempts: Arc::new(DashMap::new()),
        applio_internal_url: std::env::var("APPLIO_INTERNAL_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:7860".to_string()),
        convertx_internal_url: std::env::var("CONVERTX_INTERNAL_URL")
            .unwrap_or_else(|_| "http://open-service-convertx:3000".into()),
        it_tools_internal_url: std::env::var("IT_TOOLS_INTERNAL_URL")
            .unwrap_or_else(|_| "http://open-service-it-tools:8080".into()),
    });

    // 后台守护任务：每 30 秒检查一次单人独占 GPU 子服务（如 Applio），若闲置满 30 分钟自动关闭容器释放 8GB 显存
    let watcher_state = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        loop {
            interval.tick().await;
            let now = now_unix();
            if let Ok(rows) = sqlx::query(
                r#"
                SELECT service_id, display_name, container_name, occupied_by_email, last_active_at, idle_timeout_minutes
                FROM managed_services
                WHERE is_exclusive = 1 AND occupied_by_email IS NOT NULL
                "#,
            )
            .fetch_all(&watcher_state.db)
            .await
            {
                for r in rows {
                    let service_id: String = r.get("service_id");
                    let display_name: String = r.get("display_name");
                    let container_name: String = r.get("container_name");
                    let occupied_by: String = r.get("occupied_by_email");
                    let last_active: i64 = r.get::<Option<i64>, _>("last_active_at").unwrap_or(0);
                    let timeout_mins: i64 = r.get("idle_timeout_minutes");

                    if now - last_active >= timeout_mins * 60 {
                        let _request_gate = if service_id == "applio" {
                            let Ok(gate) = watcher_state.applio_request_lock.clone().try_write_owned() else { continue };
                            Some(gate)
                        } else {
                            None
                        };
                        let Ok(_lifecycle) = watcher_state.service_lifecycle_lock.try_lock() else { continue };
                        let fresh: Option<(Option<String>, Option<i64>)> = sqlx::query_as("SELECT occupied_by_email,last_active_at FROM managed_services WHERE service_id = ?")
                            .bind(&service_id).fetch_optional(&watcher_state.db).await.ok().flatten();
                        if fresh != Some((Some(occupied_by.clone()), Some(last_active))) || applio::has_active_jobs().await { continue; }
                        info!(
                            "独占服务 {} ({}) 已闲置满 {} 分钟（占用人: {}），自动关闭容器释放显存",
                            display_name, service_id, timeout_mins, occupied_by
                        );
                        if control_docker_container(&container_name, "stop").await.is_err() { continue; }
                        if service_id == "applio" {
                            let _ = applio::clear_owner(&watcher_state).await;
                        } else {
                            let _ = sqlx::query(
                                "UPDATE managed_services SET occupied_by_email = NULL, occupied_since = NULL, last_active_at = NULL WHERE service_id = ?",
                            )
                            .bind(&service_id)
                            .execute(&watcher_state.db)
                            .await;
                        }
                        watcher_state.record_activity_code(
                            &occupied_by,
                            &service_id,
                            "activity.auto_suspended", serde_json::json!({"minutes":timeout_mins}),
                        );
                    }
                }
            }
        }
    });

    let web_value = std::env::var("WEB_DIST_DIR").unwrap_or_else(|_| "./gateway/web/dist".into());
    let web_relative = configured_relative_path(&project_root, Path::new(&web_value))
        .expect("静态文件目录必须位于项目目录内");
    let web_dist = storage::ensure_safe_dir(&project_root, &web_relative)
        .await
        .expect("静态文件目录不安全");
    let spa_service = web_assets::service(&web_dist);

    let app = Router::new()
        .route(
            "/api/health",
            get(|| async {
                Json(serde_json::json!({"status": "ok", "service": "open-service-core"}))
            }),
        )
        // 统一鉴权与 6 位验证码密码体系
        .route("/api/auth/login", post(auth_login))
        .route("/api/auth/logout", post(auth_logout))
        .route("/api/auth/me", get(auth_me))
        .route("/api/auth/initial-password", post(initial_password::change))
        .route("/api/auth/verify", get(auth_verify_forward))
        .route("/api/auth/send-code", post(auth_send_verification_code))
        .route(
            "/api/auth/reset-password",
            post(auth_reset_password_with_code),
        )
        // 管理员专属用户发号与配额管理
        .route("/api/admin/users", get(admin_list_users))
        .route("/api/admin/users/invite", post(admin_invite_friend))
        .route(
            "/api/admin/users/:id",
            patch(admin_update_user).delete(admin_delete_user),
        )
        // 子服务列表、单人 GPU 沙盒锁与管理员一键按钮控制
        .route("/api/services", get(list_services))
        .route("/api/services/:id/acquire", post(acquire_service))
        .route("/api/services/:id/release", post(release_service))
        .route(
            "/api/admin/services/:id/control",
            post(admin_control_service),
        )
        // 实时监控与内部任务上报
        .route("/internal/activity", post(internal_report_activity))
        .route("/api/monitor/snapshot", get(monitor_snapshot_handler))
        .route("/api/monitor/ws", get(monitor_ws_handler))
        // 一起看放映室 (6位房间号 + 分享链接 + WebSocket 同步 + 切集)
        .route(
            "/api/watch/rooms",
            get(features::list_watch_rooms).post(features::create_watch_room),
        )
        .route(
            "/api/watch/rooms/:code",
            get(features::get_watch_room).delete(features::delete_watch_room),
        )
        .route(
            "/api/watch/rooms/:code/join",
            post(features::join_watch_room),
        )
        .route(
            "/api/watch/rooms/:code/video",
            post(features::switch_watch_room_video),
        )
        .route(
            "/api/watch/rooms/:code/stream",
            get(features::stream_watch_room_video),
        )
        .route("/api/watch/ws/:code", get(features::watch_room_ws))
        .route("/api/watch/rooms/:code/settings", axum::routing::patch(features::update_watch_room_settings))
        .route("/api/watch/rooms/:code/subtitles", get(features::list_watch_subtitles).put(features::select_watch_subtitle))
        .route("/api/watch/rooms/:code/subtitle", get(features::stream_watch_subtitle))
        // 媒体下载
        .route(
            "/api/downloader/tasks",
            get(features::list_extract_tasks).post(features::create_extract_task),
        )
        .route("/api/downloader/tasks/:id", axum::routing::delete(features::cancel_extract_task))
        // 工具箱：服务端 FFmpeg 音视频处理
        .route("/api/toolbox/media", post(features::run_media_toolbox))
        .route("/api/toolbox/audio/preview", get(audio_preview::waveform))
        // Applio 原生应用、独占容器与模型共享
        .route("/api/applio/workspace", get(features::get_applio_workspace))
        .route("/api/applio/import", post(applio_import::import))
        .route("/api/applio/runtime", post(applio::control_runtime))
        .route("/api/applio/models/download", post(model_library::download))
        .route("/api/applio/models/publish", post(model_library::publish))
        .route(
            "/api/applio/models/unpublish",
            post(model_library::unpublish),
        )
        .merge(applio_gradio_routes())
        .merge(toolbox_proxy::routes())
        // 透明代理网盘子服务路由
        .route("/api/drive/*path", axum::routing::any(proxy_to_drive))
        .route(
            "/api/public/share/*path",
            axum::routing::any(proxy_to_drive),
        )
        .fallback_service(spa_service)
        .layer(CorsLayer::permissive())
        .layer(axum::middleware::from_fn(i18n::public_middleware))
        .with_state(state);

    let port = std::env::var("CORE_INTERNAL_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(21021);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("Failed to bind open-service-core port");
    info!("open-service-core listening on http://localhost:{}", port);
    if let Err(e) = axum::serve(listener, app).await {
        error!("core server error: {}", e);
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    struct GradioProxyFixture {
        state: Arc<AppState>,
        base: String,
        server: tokio::task::JoinHandle<()>,
        upstream: tokio::task::JoinHandle<()>,
    }

    impl GradioProxyFixture {
        async fn start(upstream_app: Router) -> Self {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let upstream_url = format!("http://{}", listener.local_addr().unwrap());
            let upstream =
                tokio::spawn(async move { axum::serve(listener, upstream_app).await.unwrap() });
            let mut state = test_state().await;
            let mutable = Arc::get_mut(&mut state).unwrap();
            mutable.applio_internal_url = upstream_url;
            mutable.smtp.public_base_url = "https://portal.example:8443".into();
            sqlx::query("UPDATE managed_services SET occupied_by_email=(SELECT email FROM users WHERE role='admin') WHERE service_id='applio'")
                .execute(&state.db).await.unwrap();
            let app = applio_gradio_routes().layer(axum::middleware::from_fn(i18n::public_middleware)).with_state(state.clone());
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            Self {
                state,
                base,
                server,
                upstream,
            }
        }

        async fn close(self) {
            self.server.abort();
            self.upstream.abort();
            let _ = self.server.await;
            let _ = self.upstream.await;
            tokio::fs::remove_dir_all(&self.state.storage_root)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn gradio_receives_validated_locale_without_auth_cookies() {
        async fn worker(headers: HeaderMap) -> Json<serde_json::Value> {
            Json(serde_json::json!({"locale":headers.get("x-open-service-locale").unwrap().to_str().unwrap(),"cookie":headers.contains_key(header::COOKIE),"authorization":headers.contains_key(header::AUTHORIZATION)}))
        }
        let fixture = GradioProxyFixture::start(Router::new().fallback(worker)).await;
        let headers = authenticated_headers(&fixture.state).await;
        let response = reqwest::Client::new().get(format!("{}/applio/gradio/config", fixture.base))
            .headers(headers).header(header::COOKIE, "os_locale=en; os_session=untrusted")
            .header("x-open-service-locale", "zh-CN").send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: serde_json::Value = response.json().await.unwrap();
        assert_eq!(body["locale"], "en");
        assert_eq!(body["cookie"], false);
        assert_eq!(body["authorization"], false);
        fixture.close().await;
    }

    #[test]
    fn gradio_target_preserves_root_queries_and_encoded_paths() {
        for (path, expected) in [
            ("/applio/gradio", "/"),
            ("/applio/gradio?session_hash=a%2Fb", "/?session_hash=a%2Fb"),
            ("/applio/gradio/?theme=light", "/?theme=light"),
            (
                "/applio/gradio/gradio_api/queue/data?session_hash=a%2Fb&x=1",
                "/gradio_api/queue/data?session_hash=a%2Fb&x=1",
            ),
            (
                "/applio/gradio/gradio_api/file=%2Fapp%2Fvoice.wav",
                "/gradio_api/file=%2Fapp%2Fvoice.wav",
            ),
        ] {
            assert_eq!(
                applio_target_url("http://upstream:7860/", &path.parse().unwrap()),
                format!("http://upstream:7860{expected}")
            );
        }
    }

    #[test]
    fn gradio_redirects_stay_under_the_public_prefix() {
        for (location, expected) in [
            (
                "/config?x=%2F",
                "https://portal.example:8443/applio/gradio/config?x=%2F",
            ),
            (
                "http://upstream:7860/config",
                "https://portal.example:8443/applio/gradio/config",
            ),
            (
                "./?theme=light",
                "https://portal.example:8443/applio/gradio/?theme=light",
            ),
            (
                "/applio/gradio/config",
                "https://portal.example:8443/applio/gradio/config",
            ),
            (
                "https://external.example/file",
                "https://external.example/file",
            ),
        ] {
            assert_eq!(
                applio_redirect_location(
                    &HeaderValue::from_str(location).unwrap(),
                    "http://upstream:7860/",
                    "https",
                    "portal.example:8443"
                ),
                expected
            );
        }
    }

    #[tokio::test]
    async fn gradio_entry_routes_authenticate_and_forward_requests_without_portal_credentials() {
        let upstream = Router::new().fallback(axum::routing::any(|request: Request| async move {
            let method = request.method().to_string();
            let uri = request.uri().to_string();
            let headers = request.headers().clone();
            let body = axum::body::to_bytes(request.into_body(), 4096)
                .await
                .unwrap();
            Json(serde_json::json!({
                "method": method, "uri": uri, "body": String::from_utf8_lossy(&body),
                "host": headers.get("x-forwarded-host").and_then(|v| v.to_str().ok()),
                "proto": headers.get("x-forwarded-proto").and_then(|v| v.to_str().ok()),
                "cookie": headers.contains_key(header::COOKIE),
                "authorization": headers.contains_key(header::AUTHORIZATION),
                "if_range": headers.get(header::IF_RANGE).and_then(|v| v.to_str().ok()),
            }))
        }));
        let fixture = GradioProxyFixture::start(upstream).await;
        let client = reqwest::Client::new();
        for path in ["/applio/gradio", "/applio/gradio/", "/applio/gradio/config"] {
            let response = client
                .get(format!("{}{path}", fixture.base))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
        }
        let headers = authenticated_headers(&fixture.state).await;
        for method in [Method::GET, Method::HEAD] {
            let redirect = applio_proxy_client()
                .request(method, format!("{}/applio/gradio?entry=a%2Fb", fixture.base))
                .headers(headers.clone())
                .send()
                .await
                .unwrap();
            assert_eq!(redirect.status(), StatusCode::TEMPORARY_REDIRECT);
            assert_eq!(
                redirect.headers()[header::LOCATION],
                "/applio/gradio/?entry=a%2Fb"
            );
        }
        for path in ["/applio/gradio?entry=a%2Fb", "/applio/gradio/?entry=a%2Fb"] {
            let response = client
                .get(format!("{}{path}", fixture.base))
                .headers(headers.clone())
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let body: serde_json::Value = response.json().await.unwrap();
            assert_eq!(body["uri"], "/?entry=a%2Fb");
        }
        let response = client
            .post(format!(
                "{}/applio/gradio/gradio_api/queue/join?session_hash=a%2Fb",
                fixture.base
            ))
            .headers(headers)
            .header(header::COOKIE, "os_session=do-not-forward")
            .header("x-forwarded-host", "spoofed.example")
            .header("x-forwarded-proto", "http")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::IF_RANGE, "\"revision\"")
            .body("{\"session_hash\":\"a/b\",\"data\":[]}")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: serde_json::Value = response.json().await.unwrap();
        assert_eq!(body["method"], "POST");
        assert_eq!(body["uri"], "/gradio_api/queue/join?session_hash=a%2Fb");
        assert_eq!(body["body"], "{\"session_hash\":\"a/b\",\"data\":[]}");
        assert_eq!(body["host"], "portal.example:8443");
        assert_eq!(body["proto"], "https");
        assert_eq!(body["cookie"], false);
        assert_eq!(body["authorization"], false);
        assert_eq!(body["if_range"], "\"revision\"");
        fixture.close().await;
    }

    #[tokio::test]
    async fn gradio_preserves_redirects_compressed_bytes_and_ranges() {
        let upstream = Router::new()
            .route(
                "/redirect",
                get(|| async {
                    (
                        StatusCode::TEMPORARY_REDIRECT,
                        [(header::LOCATION, "/config?x=%2F")],
                    )
                }),
            )
            .route(
                "/asset",
                get(|| async {
                    (
                        [
                            (header::CONTENT_ENCODING, "gzip"),
                            (header::CONNECTION, "x-private"),
                            (axum::http::HeaderName::from_static("x-private"), "internal"),
                        ],
                        "encoded payload",
                    )
                }),
            )
            .route(
                "/file",
                get(|headers: HeaderMap| async move {
                    (
                        StatusCode::PARTIAL_CONTENT,
                        [
                            (header::CONTENT_RANGE, "bytes 0-3/10".to_owned()),
                            (
                                axum::http::HeaderName::from_static("x-upstream-range"),
                                headers[header::RANGE].to_str().unwrap().to_owned(),
                            ),
                            (
                                axum::http::HeaderName::from_static("x-upstream-encoding"),
                                headers[header::ACCEPT_ENCODING]
                                    .to_str()
                                    .unwrap()
                                    .to_owned(),
                            ),
                        ],
                        "data",
                    )
                }),
            );
        let fixture = GradioProxyFixture::start(upstream).await;
        let client = applio_proxy_client();
        let headers = authenticated_headers(&fixture.state).await;
        let redirect = client
            .get(format!("{}/applio/gradio/redirect", fixture.base))
            .headers(headers.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(redirect.status(), StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(
            redirect.headers()[header::LOCATION],
            "https://portal.example:8443/applio/gradio/config?x=%2F"
        );
        let encoded = client
            .get(format!("{}/applio/gradio/asset", fixture.base))
            .headers(headers.clone())
            .header(header::ACCEPT_ENCODING, "gzip")
            .send()
            .await
            .unwrap();
        assert_eq!(encoded.status(), StatusCode::OK);
        assert_eq!(encoded.headers()[header::CONTENT_ENCODING], "gzip");
        assert_eq!(encoded.headers()[header::CONTENT_LENGTH], "15");
        assert!(!encoded.headers().contains_key("x-private"));
        assert_eq!(encoded.bytes().await.unwrap().as_ref(), b"encoded payload");
        let range = client
            .get(format!("{}/applio/gradio/file", fixture.base))
            .headers(headers)
            .header(header::RANGE, "bytes=0-3")
            .header(header::ACCEPT_ENCODING, "br,gzip")
            .send()
            .await
            .unwrap();
        assert_eq!(range.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(range.headers()[header::CONTENT_RANGE], "bytes 0-3/10");
        assert_eq!(range.headers()["x-upstream-range"], "bytes=0-3");
        assert_eq!(range.headers()["x-upstream-encoding"], "identity");
        assert!(!range.headers().contains_key(header::CONTENT_ENCODING));
        assert_eq!(range.text().await.unwrap(), "data");
        fixture.close().await;
    }

    #[tokio::test]
    async fn gradio_slow_headers_allow_parallel_config_and_cancel_but_block_workspace_switch() {
        let first_started = Arc::new(tokio::sync::Notify::new());
        let first_release = Arc::new(tokio::sync::Notify::new());
        let started = first_started.clone();
        let release = first_release.clone();
        let upstream = Router::new()
            .route("/config", get(|| async { "config" }))
            .route("/gradio_api/cancel", post(|| async { "cancelled" }))
            .route(
                "/asset",
                get(move || {
                    let started = started.clone();
                    let release = release.clone();
                    async move {
                        started.notify_one();
                        release.notified().await;
                        "asset"
                    }
                }),
            );
        let fixture = GradioProxyFixture::start(upstream).await;
        let client = reqwest::Client::new();
        let headers = authenticated_headers(&fixture.state).await;
        let asset = client
            .get(format!("{}/applio/gradio/asset", fixture.base))
            .headers(headers.clone());
        let asset = tokio::spawn(async move { asset.send().await.unwrap() });
        tokio::time::timeout(Duration::from_secs(5), first_started.notified())
            .await
            .unwrap();
        let config = tokio::time::timeout(
            Duration::from_millis(200),
            client
                .get(format!("{}/applio/gradio/config", fixture.base))
                .headers(headers.clone())
                .send(),
        )
        .await
        .expect("config must not wait for another request's response headers")
        .unwrap();
        let cancel = tokio::time::timeout(
            Duration::from_millis(200),
            client
                .post(format!("{}/applio/gradio/gradio_api/cancel", fixture.base))
                .headers(headers)
                .send(),
        )
        .await
        .expect("cancel must not wait for another request's response headers")
        .unwrap();
        assert_eq!(config.status(), StatusCode::OK);
        assert_eq!(cancel.status(), StatusCode::OK);
        assert!(!asset.is_finished());
        assert!(fixture.state.service_lifecycle_lock.try_lock().is_ok());
        let switching_state = fixture.state.clone();
        let mut switch = tokio::spawn(async move {
            let _lease = switching_state
                .applio_request_lock
                .clone()
                .write_owned()
                .await;
            let _lifecycle = switching_state.service_lifecycle_lock.lock().await;
            applio::clear_owner(&switching_state).await.unwrap();
        });
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut switch)
            .await
            .is_err());
        assert!(fixture.state.service_lifecycle_lock.try_lock().is_ok());
        first_release.notify_one();
        let asset = tokio::time::timeout(Duration::from_secs(5), asset)
            .await
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), switch)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(asset.status(), StatusCode::OK);
        assert_eq!(asset.text().await.unwrap(), "asset");
        assert_eq!(config.text().await.unwrap(), "config");
        assert_eq!(cancel.text().await.unwrap(), "cancelled");
        fixture.close().await;
    }

    #[tokio::test]
    async fn gradio_slow_upload_allows_parallel_config_and_cancel() {
        let upload_started = Arc::new(tokio::sync::Notify::new());
        let started = upload_started.clone();
        let upstream = Router::new()
            .route("/config", get(|| async { "config" }))
            .route("/gradio_api/cancel", post(|| async { "cancelled" }))
            .route(
                "/gradio_api/upload",
                post(move |request: Request| {
                    let started = started.clone();
                    async move {
                        let mut stream = request.into_body().into_data_stream();
                        let mut initial = Vec::new();
                        while initial.len() < b"first chunk".len() {
                            initial.extend_from_slice(&stream.next().await.unwrap().unwrap());
                        }
                        assert_eq!(initial, b"first chunk");
                        started.notify_one();
                        let mut remaining = Vec::new();
                        while let Some(chunk) = stream.next().await {
                            remaining.extend_from_slice(&chunk.unwrap());
                        }
                        assert_eq!(remaining, b"last chunk");
                        "uploaded"
                    }
                }),
            );
        let fixture = GradioProxyFixture::start(upstream).await;
        let client = reqwest::Client::new();
        let headers = authenticated_headers(&fixture.state).await;
        let (sender, receiver) =
            tokio::sync::mpsc::channel::<Result<bytes::Bytes, std::io::Error>>(2);
        sender
            .send(Ok(bytes::Bytes::from_static(b"first chunk")))
            .await
            .unwrap();
        let stream = futures_util::stream::unfold(receiver, |mut receiver| async move {
            receiver.recv().await.map(|chunk| (chunk, receiver))
        });
        let upload = client
            .post(format!("{}/applio/gradio/gradio_api/upload", fixture.base))
            .headers(headers.clone())
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .body(reqwest::Body::wrap_stream(stream));
        let upload = tokio::spawn(async move { upload.send().await.unwrap() });
        tokio::time::timeout(Duration::from_secs(5), upload_started.notified())
            .await
            .unwrap();
        let config = tokio::time::timeout(
            Duration::from_millis(200),
            client
                .get(format!("{}/applio/gradio/config", fixture.base))
                .headers(headers.clone())
                .send(),
        )
        .await
        .expect("config must finish while the upload is still streaming")
        .unwrap();
        let cancel = tokio::time::timeout(
            Duration::from_millis(200),
            client
                .post(format!("{}/applio/gradio/gradio_api/cancel", fixture.base))
                .headers(headers)
                .send(),
        )
        .await
        .expect("cancel must finish while the upload is still streaming")
        .unwrap();
        assert_eq!(config.status(), StatusCode::OK);
        assert_eq!(cancel.status(), StatusCode::OK);
        assert!(!upload.is_finished());
        assert!(fixture.state.applio_request_lock.try_write().is_err());
        sender
            .send(Ok(bytes::Bytes::from_static(b"last chunk")))
            .await
            .unwrap();
        drop(sender);
        let upload = tokio::time::timeout(Duration::from_secs(5), upload)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(upload.status(), StatusCode::OK);
        assert_eq!(upload.text().await.unwrap(), "uploaded");
        fixture.close().await;
    }

    #[tokio::test]
    async fn gradio_queue_stream_delivers_before_completion_and_releases_the_lifecycle_lock() {
        let upstream = Router::new()
            .route("/config", get(|| async { "config" }))
            .route(
                "/gradio_api/queue/data",
                get(|| async {
                    let stream = futures_util::stream::once(async {
                        Ok::<_, std::io::Error>("data: {\"msg\":\"process_starts\"}\n\n")
                    })
                    .chain(futures_util::stream::pending());
                    (
                        [(header::CONTENT_TYPE, "text/event-stream")],
                        Body::from_stream(stream),
                    )
                }),
            );
        let fixture = GradioProxyFixture::start(upstream).await;
        let client = reqwest::Client::new();
        let headers = authenticated_headers(&fixture.state).await;
        let mut response = tokio::time::timeout(
            Duration::from_secs(5),
            client
                .get(format!(
                    "{}/applio/gradio/gradio_api/queue/data?session_hash=test",
                    fixture.base
                ))
                .headers(headers.clone())
                .send(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/event-stream"
        );
        let first = tokio::time::timeout(Duration::from_secs(5), response.chunk())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(first.as_ref(), b"data: {\"msg\":\"process_starts\"}\n\n");
        assert!(fixture.state.service_lifecycle_lock.try_lock().is_ok());
        assert!(fixture.state.applio_request_lock.try_write().is_ok());
        let config = client
            .get(format!("{}/applio/gradio/config", fixture.base))
            .headers(headers)
            .send()
            .await
            .unwrap();
        assert_eq!(config.status(), StatusCode::OK);
        assert_eq!(config.text().await.unwrap(), "config");
        drop(response);
        fixture.close().await;
    }

    #[test]
    fn gradio_uses_the_configured_public_origin() {
        assert_eq!(
            applio_public_origin("https://preview.example:8443/portal/").unwrap(),
            ("https".into(), "preview.example:8443".into())
        );
        assert_eq!(
            applio_public_origin("http://[::1]:21021").unwrap(),
            ("http".into(), "[::1]:21021".into())
        );
        assert!(applio_public_origin("file:///app").is_err());
    }

    pub async fn test_state() -> Arc<AppState> {
        let storage_root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("target/test-data")
            .join(format!("open-service-test-{}", generate_session_token()));
        tokio::fs::create_dir_all(&storage_root).await.unwrap();
        let db = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        init_core_db(&db, &storage_root).await.unwrap();
        Arc::new(AppState {
            db,
            storage_root,
            smtp: SmtpConfig {
                host: "smtp.invalid".into(),
                port: 465,
                username: String::new(),
                auth_code: String::new(),
                from_name: "Test".into(),
                public_base_url: "http://localhost".into(),
            },
            hw_monitor: HardwareMonitor::new(),
            active_tasks: Arc::new(DashMap::new()),
            watch_rooms: Arc::new(DashMap::new()),
            extract_tasks: Arc::new(DashMap::new()),
            applio_init_log: Arc::new(std::sync::Mutex::new(String::new())),
            drive_internal_url: "http://127.0.0.1:1".into(),
            http_client: reqwest::Client::new(),
            applio_http_client: applio_proxy_client(),
            default_user_quota_gb: 50,
            gpu_idle_timeout_minutes: 30,
            service_lifecycle_lock: Arc::new(tokio::sync::Mutex::new(())),
            applio_request_lock: Arc::new(tokio::sync::RwLock::new(())),
            applio_start_generation: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            applio_pending_generation: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            auth_attempts: Arc::new(DashMap::new()),
            applio_internal_url: "http://127.0.0.1:1".into(),
            convertx_internal_url: "http://127.0.0.1:1".into(),
            it_tools_internal_url: "http://127.0.0.1:1".into(),
        })
    }

    pub async fn authenticated_headers(state: &AppState) -> HeaderMap {
        let row = sqlx::query("SELECT id,email FROM users WHERE role = 'admin'")
            .fetch_one(&state.db)
            .await
            .unwrap();
        let token = generate_session_token();
        sqlx::query("INSERT INTO sessions(token_hash,user_id,email,role,created_at,expires_at,last_seen_at) VALUES(?,?,?,'admin',?,?,?)")
            .bind(hash_token(&token)).bind(row.get::<i64,_>("id")).bind(row.get::<String,_>("email"))
            .bind(now_unix()).bind(now_unix()+600).bind(now_unix()).execute(&state.db).await.unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        headers
    }

    #[tokio::test]
    async fn smtp_failure_never_returns_reset_code() {
        let state = test_state().await;
        let email: String = sqlx::query_scalar("SELECT email FROM users WHERE role='admin'")
            .fetch_one(&state.db)
            .await
            .unwrap();
        let result = auth_send_verification_code(
            State(state.clone()),
            Json(SendCodeRequest {
                email,
                purpose: "reset_password".into(),
            }),
        )
        .await;
        let response = result.err().expect("SMTP failure must fail closed");
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        assert!(!String::from_utf8_lossy(&body).contains("dev_code_hint"));
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM verification_codes")
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(count, 0);
        tokio::fs::remove_dir_all(&state.storage_root)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn password_reset_revokes_sessions_and_consumes_all_codes() {
        let state = test_state().await;
        let headers = authenticated_headers(&state).await;
        let user = state.authenticate(&headers).await.unwrap();
        sqlx::query("INSERT INTO verification_codes(email,code,purpose,expires_at,used,created_at) VALUES(?,'ABC234','reset_password',?,0,?)")
            .bind(&user.email).bind(now_unix()+600).bind(now_unix()).execute(&state.db).await.unwrap();
        let _ = auth_reset_password_with_code(
            State(state.clone()),
            Json(ResetPasswordWithCodeRequest {
                email: user.email,
                code: "ABC234".into(),
                new_password: "test-new-password".into(),
            }),
        )
        .await
        .unwrap();
        assert!(state.authenticate(&headers).await.is_err());
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM verification_codes")
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(count, 0);
        tokio::fs::remove_dir_all(&state.storage_root)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn auth_rate_limit_exhaustion_is_rejected() {
        let state = test_state().await;
        assert!(state.rate_limit("test".into(), 1, 60).is_ok());
        assert_eq!(
            state.rate_limit("test".into(), 1, 60).unwrap_err().status(),
            StatusCode::TOO_MANY_REQUESTS
        );
        tokio::fs::remove_dir_all(&state.storage_root)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn inviting_an_existing_account_does_not_change_its_password_or_settings() {
        let state = test_state().await;
        let headers = authenticated_headers(&state).await;
        let _ = admin_invite_friend(State(state.clone()), headers.clone(), Json(AdminInviteRequest {
            email:"existing@example.invalid".into(), quota_gb:Some(4),
        })).await.unwrap();
        let existing_hash = hash_password("existing-password-keep-me").unwrap();
        sqlx::query("UPDATE users SET password_hash=?,is_active=0 WHERE email='existing@example.invalid'")
            .bind(&existing_hash).execute(&state.db).await.unwrap();
        let response = admin_invite_friend(State(state.clone()), headers, Json(AdminInviteRequest {
            email:"EXISTING@example.invalid".into(), quota_gb:Some(10),
        })).await.unwrap_err();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let row = sqlx::query("SELECT password_hash,quota_gb,is_active FROM users WHERE email='existing@example.invalid'")
            .fetch_one(&state.db).await.unwrap();
        assert_eq!(row.get::<String,_>("password_hash"), existing_hash);
        assert_eq!(row.get::<i64,_>("quota_gb"), 4);
        assert_eq!(row.get::<i64,_>("is_active"), 0);
        let body:serde_json::Value = serde_json::from_slice(&axum::body::to_bytes(response.into_body(),65536).await.unwrap()).unwrap();
        assert_eq!(body["code"], "auth.account_exists");
        assert!(verify_password("existing-password-keep-me", &existing_hash));
        assert!(!verify_password(INITIAL_FRIEND_PASSWORD, &existing_hash));
        tokio::fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn invited_friend_can_login_without_an_activation_step() {
        let state = test_state().await;
        let invited = admin_invite_friend(
            State(state.clone()),
            authenticated_headers(&state).await,
            Json(AdminInviteRequest {
                email: "Friend@Example.invalid".into(),
                quota_gb: Some(1),
            }),
        )
        .await
        .unwrap();
        let password = invited.0["generated_password_6char"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(password, "123456");
        let stored_hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE email='friend@example.invalid'")
            .fetch_one(&state.db).await.unwrap();
        assert!(verify_password("123456", &stored_hash));
        for locale in [i18n::Locale::ZhCn, i18n::Locale::En] {
            let preview = mail::preview_invite(locale, "friend@example.invalid", &password, 1, "https://example.invalid/").unwrap();
            assert!(preview.plain_text.contains("123456"));
            assert!(preview.html.contains("123456"));
        }
        let active: i64 =
            sqlx::query_scalar("SELECT is_active FROM users WHERE email='friend@example.invalid'")
                .fetch_one(&state.db)
                .await
                .unwrap();
        assert_eq!(active, 1);
        let response = auth_login(
            State(state.clone()),
            Json(LoginRequest {
                email: "  FRIEND@example.invalid  ".into(),
                password: password.clone(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        sqlx::query("UPDATE users SET is_active=0 WHERE email='friend@example.invalid'")
            .execute(&state.db)
            .await
            .unwrap();
        let response = auth_login(
            State(state.clone()),
            Json(LoginRequest {
                email: "friend@example.invalid".into(),
                password,
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        tokio::fs::remove_dir_all(&state.storage_root)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn internal_commit_cannot_be_forwarded_from_public_gateway() {
        let state = test_state().await;
        let request = Request::builder()
            .uri("/api/drive/internal/commit")
            .body(Body::empty())
            .unwrap();
        let response = proxy_to_drive(State(state.clone()), HeaderMap::new(), request)
            .await
            .unwrap_err();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        tokio::fs::remove_dir_all(&state.storage_root)
            .await
            .unwrap();
    }
}
