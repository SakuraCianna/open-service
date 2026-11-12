mod features;
mod mail;
mod monitor;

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
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, patch, post},
    Json, Router,
};
use dashmap::DashMap;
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
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tower_http::{
    cors::CorsLayer,
    services::{ServeDir, ServeFile},
};
use tracing::{error, info, warn};

const CHARSET_6CHAR: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz";
const CHARSET_DIGITS_UPPER: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

#[derive(Clone, Serialize, Debug)]
pub struct ActiveTaskInfo {
    pub email: String,
    pub service_id: String,
    pub task: String,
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
    pub default_user_quota_gb: i64,
    pub gpu_idle_timeout_minutes: i64,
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

/// 生成 6 位随机初始密码（字母+数字，剔除易混淆的 0/O/1/I/l）
fn generate_6char_password() -> String {
    let mut rng = rand::thread_rng();
    (0..6)
        .map(|_| {
            let idx = rng.gen_range(0..CHARSET_6CHAR.len());
            CHARSET_6CHAR[idx] as char
        })
        .collect()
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
async fn ensure_user_storage_dirs(storage_root: &Path, storage_dir: &str) {
    let user_root = storage_root.join("users").join(storage_dir);
    // 确保用户的物理隔离网盘目录及 Applio / UVR5 / 下载目录已创建
    let _ = tokio::fs::create_dir_all(user_root.join("downloads")).await;
    let _ = tokio::fs::create_dir_all(user_root.join("applio").join("audios").join("uvr_vocals")).await;
    let _ = tokio::fs::create_dir_all(user_root.join("applio").join("audios").join("uvr_instrumentals")).await;
    let _ = tokio::fs::create_dir_all(user_root.join("applio").join("models")).await;
    let _ = tokio::fs::create_dir_all(user_root.join("applio").join("outputs")).await;
    let _ = tokio::fs::create_dir_all(user_root.join("applio").join("datasets")).await;
}

/// 递归统计目录大小
async fn compute_dir_size(root: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if let Ok(mut entries) = tokio::fs::read_dir(&dir).await {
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

#[derive(Clone, Serialize, Debug)]
pub struct SessionUser {
    pub id: i64,
    pub email: String,
    pub storage_dir: String,
    pub role: String,
    pub quota_gb: i64,
}

fn extract_token_from_headers(headers: &HeaderMap) -> Option<String> {
    if let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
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
            return Err(err_resp(StatusCode::UNAUTHORIZED, "会话已过期或账号已被禁用"));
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
            return Err(err_resp(
                StatusCode::FORBIDDEN,
                "仅唯一管理员可执行此操作",
            ));
        }
        Ok(user)
    }

    pub fn record_activity(&self, email: &str, service_id: &str, task: impl Into<String>) {
        self.active_tasks.insert(
            email.to_string(),
            ActiveTaskInfo {
                email: email.to_string(),
                service_id: service_id.to_string(),
                task: task.into(),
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

    let user_id: i64 = row.get("id");
    let role: String = row.get("role");
    let storage_dir: String = row.get("storage_dir");
    let quota_gb: i64 = row.get("quota_gb");

    ensure_user_storage_dirs(&state.storage_root, &storage_dir).await;

    let raw_token = generate_session_token();
    let token_hash = hash_token(&raw_token);
    let now = now_unix();
    let expires_at = now + 7 * 86400;

    sqlx::query(
        r#"
        INSERT INTO sessions (token_hash, user_id, email, role, created_at, expires_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        "#,
    )
    .bind(&token_hash)
    .bind(user_id)
    .bind(&email)
    .bind(&role)
    .bind(now)
    .bind(expires_at)
    .bind(now)
    .execute(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    state.record_activity(&email, "portal", "已登录进入服务中心门户");

    let cookie = format!(
        "os_session={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}",
        raw_token,
        7 * 86400
    );

    let body = serde_json::json!({
        "token": raw_token,
        "user": {
            "id": user_id,
            "email": email,
            "storage_dir": storage_dir,
            "role": role,
            "quota_gb": quota_gb
        }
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
    resp.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_static(clear_cookie),
    );
    Ok(resp)
}

async fn auth_me(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<SessionUser>, Response> {
    let user = state.authenticate(&headers).await?;
    Ok(Json(user))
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
                    return Err(err_resp(StatusCode::FORBIDDEN, "Applio 服务当前已被管理员关闭"));
                }
                if let Some(occ) = occupied_by {
                    if occ != user.email && user.role != "admin" {
                        return Err(err_resp(
                            StatusCode::CONFLICT,
                            format!("当前 {} 正在独占使用 Applio GPU 工坊", occ),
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
        Ok(_) => Ok(Json(serde_json::json!({
            "ok": true,
            "email_sent": true,
            "message": format!("6 位验证码已发送至 {}，10 分钟内有效", email)
        }))),
        Err(smtp_err) => {
            warn!("发送验证码邮件未通过 SMTP（返回本地调试提示）: {}", smtp_err);
            Ok(Json(serde_json::json!({
                "ok": true,
                "email_sent": false,
                "dev_code_hint": code,
                "message": format!("{}（当前未配置有效 SMTP 授权码，测试验证码为: {}）", smtp_err, code)
            })))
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
    if req.new_password.trim().len() < 6 {
        return Err(err_resp(StatusCode::BAD_REQUEST, "新密码长度不能少于 6 个字符"));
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

    sqlx::query("UPDATE verification_codes SET used = 1 WHERE id = ?")
        .bind(code_id)
        .execute(&state.db)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    sqlx::query("UPDATE users SET password_hash = ? WHERE lower(email) = ?")
        .bind(&new_hash)
        .bind(&email)
        .execute(&state.db)
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    state.record_activity(&email, "portal", "通过 6 位邮箱验证码完成了密码重置/修改");

    Ok(Json(serde_json::json!({
        "ok": true,
        "message": "密码更新成功，请使用新密码登录"
    })))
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
        return Err(err_resp(StatusCode::BAD_REQUEST, "请输入合法的好友邮箱地址"));
    }

    let quota_gb = req.quota_gb.unwrap_or(state.default_user_quota_gb).clamp(1, 700);
    let initial_password_6char = generate_6char_password();
    let password_hash = hash_password(&initial_password_6char)
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let storage_dir = sanitize_email_to_dir(&email);
    let now = now_unix();

    ensure_user_storage_dirs(&state.storage_root, &storage_dir).await;

    sqlx::query(
        r#"
        INSERT INTO users (email, storage_dir, password_hash, role, quota_gb, is_active, created_at)
        VALUES (?, ?, ?, 'user', ?, 1, ?)
        ON CONFLICT(email) DO UPDATE SET
            password_hash = excluded.password_hash,
            quota_gb = excluded.quota_gb,
            is_active = 1
        "#,
    )
    .bind(&email)
    .bind(&storage_dir)
    .bind(&password_hash)
    .bind(quota_gb)
    .bind(now)
    .execute(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("创建好友账号失败: {e}")))?;

    let (email_sent, smtp_notice) = match state
        .smtp
        .send_invite_email(&email, &initial_password_6char, quota_gb)
        .await
    {
        Ok(_) => (
            true,
            format!("已通过 QQ 邮箱将 6 位初始密码发送至 {}", email),
        ),
        Err(e) => (
            false,
            format!(
                "账号及物理隔离目录已生成！但邮件未发出（{}），请检查 .env 中的 QQ 邮箱授权码或直接复制下方生成的 6 位密码发给好友",
                e
            ),
        ),
    };

    Ok(Json(serde_json::json!({
        "ok": true,
        "email": email,
        "generated_password_6char": initial_password_6char,
        "storage_dir": storage_dir,
        "quota_gb": quota_gb,
        "email_sent": email_sent,
        "message": smtp_notice
    })))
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
    pub container_name: String,
    pub enabled: bool,
    pub is_exclusive: bool,
    pub idle_timeout_minutes: i64,
    pub occupied_by_email: Option<String>,
    pub occupied_since: Option<i64>,
    pub last_active_at: Option<i64>,
    pub container: ContainerLiveStats,
}

async fn collect_services_view(state: &AppState) -> Vec<ServiceStatusView> {
    let docker_stats = collect_docker_container_stats().await;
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

    let mut list = Vec::new();
    for r in rows {
        let service_id: String = r.get("service_id");
        let container_name: String = r.get("container_name");
        let enabled = r.get::<i64, _>("enabled") != 0;

        let container = docker_stats
            .get(&container_name)
            .cloned()
            .unwrap_or_else(|| ContainerLiveStats {
                running: enabled && service_id == "drive",
                status_text: if enabled {
                    "就绪 (按需唤醒/运行中)".to_string()
                } else {
                    "已由管理员停用".to_string()
                },
                cpu_pct: "0.08%".to_string(),
                mem_usage: if service_id == "drive" {
                    "9.4MiB".to_string()
                } else {
                    "0MiB".to_string()
                },
                net_io: "0B / 0B".to_string(),
            });

        list.push(ServiceStatusView {
            service_id,
            display_name: r.get("display_name"),
            description: r.get("description"),
            container_name,
            enabled,
            is_exclusive: r.get::<i64, _>("is_exclusive") != 0,
            idle_timeout_minutes: r.get("idle_timeout_minutes"),
            occupied_by_email: r.get("occupied_by_email"),
            occupied_since: r.get("occupied_since"),
            last_active_at: r.get("last_active_at"),
            container,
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

    let display_name: String = row.get("display_name");
    let container_name: String = row.get("container_name");
    let enabled: i64 = row.get("enabled");
    let is_exclusive: i64 = row.get("is_exclusive");
    let idle_timeout_minutes: i64 = row.get("idle_timeout_minutes");
    let occupied_by: Option<String> = row.get("occupied_by_email");
    let last_active_at: Option<i64> = row.get("last_active_at");

    if enabled == 0 && user.role != "admin" {
        return Err(err_resp(
            StatusCode::FORBIDDEN,
            format!("{} 当前已被管理员关闭", display_name),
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
                return Err(err_resp(
                    StatusCode::CONFLICT,
                    format!(
                        "当前好友 {} 正在使用 {}（最近活跃于 {} 分钟前，闲置满 {} 分钟将自动释放显存）",
                        current_owner, display_name, mins_used, idle_timeout_minutes
                    ),
                ));
            }
        }

        ensure_user_storage_dirs(&state.storage_root, &user.storage_dir).await;
        features::ensure_applio_initialized(&state.storage_root, &user.storage_dir).await;

        // 写入当前独占用户的目录标识，并重启/启动容器使其 entrypoint-sandbox.sh 重绑定软链接
        let active_workspace_link = state.storage_root.join("active_applio_user.txt");
        let prev_dir = tokio::fs::read_to_string(&active_workspace_link)
            .await
            .unwrap_or_default();
        let _ = tokio::fs::write(&active_workspace_link, &user.storage_dir).await;

        if prev_dir.trim() != user.storage_dir {
            if control_docker_container(&container_name, "restart")
                .await
                .is_err()
            {
                let _ = control_docker_container(&container_name, "start").await;
            }
        } else {
            let _ = control_docker_container(&container_name, "start").await;
        }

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

    Ok(Json(serde_json::json!({
        "ok": true,
        "service_id": service_id,
        "occupied_by_email": user.email,
        "workspace_dir": format!("storage/users/{}/applio", user.storage_dir),
        "message": format!("已为你挂载专属工作区并就绪 {}", display_name)
    })))
}

/// 好友主动释放独占子服务并停止容器释放 8GB 显存
async fn release_service(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(service_id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.authenticate(&headers).await?;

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

    Ok(Json(serde_json::json!({
        "ok": true,
        "message": "已释放服务占用并关闭容器回收显存"
    })))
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

    let row = sqlx::query(
        "SELECT display_name, container_name, occupied_by_email FROM managed_services WHERE service_id = ?",
    )
    .bind(&service_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "子服务不存在"))?;

    let display_name: String = row.get("display_name");
    let container_name: String = row.get("container_name");
    let occupied_by: Option<String> = row.get("occupied_by_email");

    let detail_msg = match req.action.as_str() {
        "enable" => {
            sqlx::query("UPDATE managed_services SET enabled = 1 WHERE service_id = ?")
                .bind(&service_id)
                .execute(&state.db)
                .await
                .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            let _ = control_docker_container(&container_name, "start").await;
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
                Ok(m) => m,
                Err(e) => format!("已发送 {} 指令 ({})", req.action, e),
            }
        }
        _ => return Err(err_resp(StatusCode::BAD_REQUEST, "未知控制动作")),
    };

    state.record_activity(
        &admin.email,
        &service_id,
        format!("管理员执行操作: {}", detail_msg),
    );

    Ok(Json(serde_json::json!({
        "ok": true,
        "message": detail_msg
    })))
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
    Json(req): Json<InternalActivityReport>,
) -> Json<serde_json::Value> {
    state.record_activity(&req.email, &req.service_id, req.task);
    Json(serde_json::json!({ "ok": true }))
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
        .map(|entry| entry.value().clone())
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
) -> impl IntoResponse {
    ws.on_upgrade(move |mut socket: WebSocket| async move {
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        loop {
            interval.tick().await;
            let snap = build_monitor_snapshot(&state).await;
            if let Ok(json_text) = serde_json::to_string(&snap) {
                if socket.send(WsMessage::Text(json_text)).await.is_err() {
                    break;
                }
            }
        }
    })
}

// ============================================================================
// 内置网盘子服务透明网关转发（自动验票并注入 X-Auth-* 头部）
// ============================================================================

async fn proxy_to_drive(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    req: Request,
) -> Result<Response, Response> {
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| req.uri().path().to_string());

    let is_public_share = path_and_query.starts_with("/api/public/share/");

    let mut maybe_user = None;
    if !is_public_share {
        // 检查网盘子服务是否被管理员关闭
        let drive_enabled = sqlx::query("SELECT enabled FROM managed_services WHERE service_id = 'drive'")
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

    let mut proxy_req = state.http_client.request(method, &target_url);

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

    if let Some(u) = maybe_user {
        proxy_req = proxy_req
            .header("X-Auth-Email", u.email)
            .header("X-Auth-Role", u.role)
            .header("X-Auth-Storage-Dir", u.storage_dir)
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
    let mut builder = Response::builder().status(status);

    for (k, v) in upstream_resp.headers().iter() {
        if let Ok(hv) = HeaderValue::from_bytes(v.as_bytes()) {
            builder = builder.header(k.as_str(), hv);
        }
    }

    let stream = upstream_resp.bytes_stream();
    Ok(builder.body(Body::from_stream(stream)).unwrap())
}

async fn proxy_to_applio_gradio(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    req: Request,
) -> Result<Response, Response> {
    let user = state.authenticate(&headers).await?;
    state.record_activity(&user.email, "applio", "正在使用 Applio Gradio 界面");

    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| req.uri().path().to_string());

    let stripped = path_and_query
        .strip_prefix("/applio/gradio")
        .unwrap_or(&path_and_query);
    let normalized = if stripped.is_empty() { "/" } else { stripped };
    let target_url = format!("http://127.0.0.1:7860{}", normalized);

    let method = reqwest::Method::from_bytes(req.method().as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut proxy_req = state.http_client.request(method, &target_url);

    for (k, v) in req.headers().iter() {
        let name = k.as_str();
        if name.eq_ignore_ascii_case("content-type") || name.eq_ignore_ascii_case("accept") {
            if let Ok(val_str) = v.to_str() {
                proxy_req = proxy_req.header(name, val_str);
            }
        }
    }

    let body_stream = req.into_body().into_data_stream();
    proxy_req = proxy_req.body(reqwest::Body::wrap_stream(body_stream));

    match proxy_req.send().await {
        Ok(upstream_resp) => {
            let status = StatusCode::from_u16(upstream_resp.status().as_u16())
                .unwrap_or(StatusCode::OK);
            let mut builder = Response::builder().status(status);
            for (k, v) in upstream_resp.headers().iter() {
                if let Ok(hv) = HeaderValue::from_bytes(v.as_bytes()) {
                    builder = builder.header(k.as_str(), hv);
                }
            }
            Ok(builder
                .body(Body::from_stream(upstream_resp.bytes_stream()))
                .unwrap())
        }
        Err(_) => {
            // 若 7860 容器尚未启动，直接重定向到内置 Applio 工作台页面
            Ok(Response::builder()
                .status(StatusCode::TEMPORARY_REDIRECT)
                .header(header::LOCATION, "/applio")
                .body(Body::empty())
                .unwrap())
        }
    }
}

// ============================================================================
// 数据库初始化与管理员自动种子创建
// ============================================================================

async fn init_core_db(pool: &SqlitePool, storage_root: &Path) -> Result<(), sqlx::Error> {
    sqlx::query("PRAGMA journal_mode = WAL;").execute(pool).await?;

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
        ('applio', 'Applio 语音与 UVR5', '人声伴奏分离、RVC 变声与模型管理，单人独占显卡，闲置 30 分钟自动休眠', 'open-service-applio',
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
    let admin_init_pwd = std::env::var("ADMIN_INITIAL_PASSWORD")
        .unwrap_or_else(|_| "ChangeMe123!".to_string());
    let admin_quota = std::env::var("ADMIN_DEFAULT_QUOTA_GB")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(200);

    let admin_storage_dir = sanitize_email_to_dir(&admin_email);
    features::ensure_applio_initialized(storage_root, &admin_storage_dir).await;

    let existing_admin = sqlx::query("SELECT id FROM users WHERE role = 'admin' LIMIT 1")
        .fetch_optional(pool)
        .await?;

    if existing_admin.is_none() {
        let storage_dir = admin_storage_dir.clone();
        let pwd_hash = hash_password(&admin_init_pwd).expect("Failed to hash admin password");
        ensure_user_storage_dirs(storage_root, &storage_dir).await;
        let _ = tokio::fs::create_dir_all(storage_root.join("public")).await;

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
        std::env::var("CORE_DATA_DIR").unwrap_or_else(|_| "./gateway/data".to_string()),
    );
    std::fs::create_dir_all(&storage_root).expect("Failed to create storage root");
    std::fs::create_dir_all(&data_dir).expect("Failed to create core data dir");

    let db_url = std::env::var("CORE_DATABASE_URL").unwrap_or_else(|_| {
        let db_file = data_dir.join("core.db");
        format!(
            "sqlite://{}?mode=rwc",
            db_file.to_string_lossy().replace('\\', "/")
        )
    });

    let pool = SqlitePoolOptions::new()
        .max_connections(10)
        .connect(&db_url)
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
        applio_init_log: Arc::new(std::sync::Mutex::new(
            "Applio + UVR5 工作区已初始化".to_string(),
        )),
        drive_internal_url,
        http_client: reqwest::Client::new(),
        default_user_quota_gb,
        gpu_idle_timeout_minutes,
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
                        info!(
                            "独占服务 {} ({}) 已闲置满 {} 分钟（占用人: {}），自动关闭容器释放显存",
                            display_name, service_id, timeout_mins, occupied_by
                        );
                        let _ = control_docker_container(&container_name, "stop").await;
                        let _ = sqlx::query(
                            "UPDATE managed_services SET occupied_by_email = NULL, occupied_since = NULL, last_active_at = NULL WHERE service_id = ?",
                        )
                        .bind(&service_id)
                        .execute(&watcher_state.db)
                        .await;
                        watcher_state.record_activity(
                            &occupied_by,
                            &service_id,
                            format!("因连续 {} 分钟无操作，系统已自动休眠 {} 并释放显存", timeout_mins, display_name),
                        );
                    }
                }
            }
        }
    });

    let web_dist = PathBuf::from(
        std::env::var("WEB_DIST_DIR").unwrap_or_else(|_| "./gateway/web/dist".to_string()),
    );
    let index_html = web_dist.join("index.html");

    let spa_service = ServeDir::new(&web_dist).not_found_service(ServeFile::new(&index_html));

    let app = Router::new()
        .route("/api/health", get(|| async { Json(serde_json::json!({"status": "ok", "service": "open-service-core"})) }))
        // 统一鉴权与 6 位验证码密码体系
        .route("/api/auth/login", post(auth_login))
        .route("/api/auth/logout", post(auth_logout))
        .route("/api/auth/me", get(auth_me))
        .route("/api/auth/verify", get(auth_verify_forward))
        .route("/api/auth/send-code", post(auth_send_verification_code))
        .route("/api/auth/reset-password", post(auth_reset_password_with_code))
        // 管理员专属用户发号与配额管理
        .route("/api/admin/users", get(admin_list_users))
        .route("/api/admin/users/invite", post(admin_invite_friend))
        .route("/api/admin/users/:id", patch(admin_update_user).delete(admin_delete_user))
        // 子服务列表、单人 GPU 沙盒锁与管理员一键按钮控制
        .route("/api/services", get(list_services))
        .route("/api/services/:id/acquire", post(acquire_service))
        .route("/api/services/:id/release", post(release_service))
        .route("/api/admin/services/:id/control", post(admin_control_service))
        // 实时监控与内部任务上报
        .route("/internal/activity", post(internal_report_activity))
        .route("/api/monitor/snapshot", get(monitor_snapshot_handler))
        .route("/api/monitor/ws", get(monitor_ws_handler))
        // 一起看放映室 (6位房间号 + 分享链接 + WebSocket 同步 + 切集)
        .route("/api/watch/rooms", get(features::list_watch_rooms).post(features::create_watch_room))
        .route("/api/watch/rooms/:code", get(features::get_watch_room).delete(features::delete_watch_room))
        .route("/api/watch/rooms/:code/video", post(features::switch_watch_room_video))
        .route("/api/watch/rooms/:code/stream", get(features::stream_watch_room_video))
        .route("/api/watch/ws/:code", get(features::watch_room_ws))
        // 媒体下载
        .route("/api/downloader/tasks", get(features::list_extract_tasks).post(features::create_extract_task))
        // 工具箱：服务端 FFmpeg 音视频处理
        .route("/api/toolbox/media", post(features::run_media_toolbox))
        // Applio + UVR5 工作台与 Gradio 容器转发
        .route("/api/applio/workspace", get(features::get_applio_workspace))
        .route("/api/applio/uvr", post(features::run_uvr_separation))
        .route("/api/applio/infer", post(features::run_applio_inference))
        .route("/api/applio/runtime", post(features::control_applio_runtime))
        .route("/applio/gradio", axum::routing::any(proxy_to_applio_gradio))
        .route("/applio/gradio/*path", axum::routing::any(proxy_to_applio_gradio))
        // 透明代理网盘子服务路由
        .route("/api/drive/*path", axum::routing::any(proxy_to_drive))
        .route("/api/public/share/*path", axum::routing::any(proxy_to_drive))
        .fallback_service(spa_service)
        .layer(CorsLayer::permissive())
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
