use axum::{
    extract::{
        ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
        Path as AxumPath, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::{fs, io::AsyncWriteExt, sync::broadcast};

use crate::storage::{local_media_command, LOCAL_MEDIA_FORMATS};
use crate::{err_resp, now_unix, AppState, CHARSET_DIGITS_UPPER};

#[path = "media_proxy.rs"]
mod media_proxy;
#[path = "download_modes.rs"]
mod download_modes;
#[path = "download_jobs.rs"]
mod download_jobs;
#[path = "watch_subtitles.rs"]
mod watch_subtitles;
pub use watch_subtitles::{list_watch_subtitles, select_watch_subtitle, stream_watch_subtitle};

// 放映室与播放同步

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct ChatMessage {
    pub sender: String,
    pub text: String,
    pub timestamp: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_code: Option<String>,
    #[serde(default)]
    pub text_params: serde_json::Value,
}

#[derive(Clone, Serialize, Debug)]
pub struct WatchRoomView {
    pub room_code: String,
    pub title: String,
    pub host_email: String,
    pub video_source_type: String, // "drive" | "url"
    pub video_scope: String,       // "personal" | "public"
    pub video_path_or_url: String,
    pub stream_url: String,
    pub is_playing: bool,
    pub current_time_sec: f64,
    pub playback_rate: f64,
    pub updated_at: i64,
    pub members: Vec<String>,
    pub recent_chats: Vec<ChatMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invite_url: Option<String>,
    pub host_only: bool,
    pub media_revision: u64,
    pub subtitle_path: Option<String>,
    pub subtitle_url: Option<String>,
}

pub struct WatchRoomInternal {
    pub view: WatchRoomView,
    pub owner_storage_dir: String,
    pub tx: broadcast::Sender<String>,
    pub authorized_users: HashSet<i64>,
    pub invite_token: String,
    pub source_owner_email: String,
    pub connections: HashMap<String, usize>,
    pub subtitle_revision: u64,
}

fn room_snapshot(room: &WatchRoomInternal) -> WatchRoomView {
    let mut view = room.view.clone();
    if view.is_playing {
        view.current_time_sec += (now_unix() - view.updated_at).max(0) as f64 * view.playback_rate;
    }
    view.updated_at = now_unix();
    view.invite_url = None;
    for chat in &mut view.recent_chats {
        if let Some(code) = &chat.text_code { chat.text = crate::i18n::text(code, &chat.text_params); }
    }
    view
}

fn room_view_for(room: &WatchRoomInternal, user: &crate::SessionUser) -> WatchRoomView {
    let mut view = room_snapshot(room);
    if view.host_email == user.email {
        view.invite_url = Some(format!(
            "/watch/{}#invite={}",
            view.room_code, room.invite_token
        ));
    }
    view
}

fn require_room_member(room: &WatchRoomInternal, user_id: i64) -> Result<(), Response> {
    if !room.authorized_users.contains(&user_id) {
        return Err(err_resp(
            StatusCode::FORBIDDEN,
            "请先通过房主的邀请链接加入放映室",
        ));
    }
    Ok(())
}

fn can_control_room(room: &WatchRoomInternal, user: &crate::SessionUser) -> bool {
    !room.view.host_only || room.view.host_email == user.email
}

fn require_room_control(room: &WatchRoomInternal, user: &crate::SessionUser) -> Result<(), Response> {
    require_room_member(room, user.id)?;
    if !can_control_room(room, user) {
        return Err(crate::i18n::error_code(StatusCode::FORBIDDEN, "room.host_only", serde_json::json!({})));
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct WatchSettingsRequest {
    pub host_only: bool,
}

pub async fn update_watch_room_settings(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_code): AxumPath<String>,
    Json(request): Json<WatchSettingsRequest>,
) -> Result<Json<WatchRoomView>, Response> {
    let user = state.require_service(&headers, "watch_party").await?;
    let code = room_code.trim().to_ascii_uppercase();
    let mut room = state.watch_rooms.get_mut(&code)
        .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "放映室不存在"))?;
    require_room_member(&room, user.id)?;
    if room.view.host_email != user.email {
        return Err(crate::i18n::error_code(StatusCode::FORBIDDEN, "room.host_required", serde_json::json!({})));
    }
    room.view.host_only = request.host_only;
    let _ = room.tx.send(serde_json::json!({
        "type":"room_event", "action":"settings", "sender":user.email, "room":room_snapshot(&room)
    }).to_string());
    Ok(Json(room_view_for(&room, &user)))
}

fn validate_watch_source(source: &str, scope: &str, path: &str) -> Result<(), Response> {
    if path.trim().is_empty() || !matches!(source, "drive" | "url") {
        return Err(err_resp(StatusCode::BAD_REQUEST, "请选择有效片源"));
    }
    if source == "drive" && !matches!(scope, "" | "personal" | "public") {
        return Err(err_resp(StatusCode::BAD_REQUEST, "无效的网盘区域"));
    }
    if source == "url" && !(path.starts_with("https://") || path.starts_with("http://")) {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "外部片源必须使用 HTTP 或 HTTPS 链接",
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct CreateRoomRequest {
    pub title: String,
    pub video_source_type: String, // "drive" | "url"
    #[serde(default)]
    pub video_scope: String, // "personal" | "public"
    pub video_path_or_url: String,
}

#[derive(Deserialize)]
pub struct SwitchRoomVideoRequest {
    pub title: Option<String>,
    pub video_source_type: String,
    #[serde(default)]
    pub video_scope: String,
    pub video_path_or_url: String,
}

fn generate_room_code() -> String {
    let mut rng = rand::thread_rng();
    (0..6)
        .map(|_| {
            let idx = rng.gen_range(0..CHARSET_DIGITS_UPPER.len());
            CHARSET_DIGITS_UPPER[idx] as char
        })
        .collect()
}

pub async fn list_watch_rooms(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Vec<WatchRoomView>>, Response> {
    let user = state.require_service(&headers, "watch_party").await?;
    let mut rooms: Vec<WatchRoomView> = state
        .watch_rooms
        .iter()
        .filter(|entry| entry.authorized_users.contains(&user.id))
        .map(|entry| room_view_for(entry.value(), &user))
        .collect();
    rooms.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(Json(rooms))
}

pub async fn create_watch_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateRoomRequest>,
) -> Result<Json<WatchRoomView>, Response> {
    let user = state.require_service(&headers, "watch_party").await?;
    validate_watch_source(
        &req.video_source_type,
        &req.video_scope,
        req.video_path_or_url.trim(),
    )?;
    let room_code = loop {
        let code = generate_room_code();
        if !state.watch_rooms.contains_key(&code) {
            break code;
        }
    };
    let now = now_unix();

    let title = if req.title.trim().is_empty() {
        crate::i18n::text("room.default_title", &serde_json::json!({"email":user.email}))
    } else {
        req.title.trim().to_string()
    };

    let stream_url = if req.video_source_type == "drive" {
        format!("/api/watch/rooms/{}/stream?revision=1", room_code)
    } else {
        req.video_path_or_url.trim().to_string()
    };

    let view = WatchRoomView {
        room_code: room_code.clone(),
        title: title.clone(),
        host_email: user.email.clone(),
        video_source_type: req.video_source_type,
        video_scope: if req.video_scope.is_empty() {
            "personal".to_string()
        } else {
            req.video_scope
        },
        video_path_or_url: req.video_path_or_url,
        stream_url,
        is_playing: false,
        current_time_sec: 0.0,
        playback_rate: 1.0,
        updated_at: now,
        members: Vec::new(),
        recent_chats: vec![ChatMessage {
            sender: "系统".to_string(),
            text: format!(
                "房间 #{} 已创建，复制房间号或链接发给好友即可同步观看。",
                room_code
            ),
            timestamp: now,
            text_code: Some("room.created".into()),
            text_params: serde_json::json!({"room":room_code}),
        }],
        invite_url: None,
        host_only: false,
        media_revision: 1,
        subtitle_path: None,
        subtitle_url: None,
    };

    let (tx, _rx) = broadcast::channel(128);
    let room = WatchRoomInternal {
        view,
        owner_storage_dir: user.storage_dir.clone(),
        tx,
        authorized_users: HashSet::from([user.id]),
        invite_token: crate::generate_session_token(),
        source_owner_email: user.email.clone(),
        connections: HashMap::new(),
        subtitle_revision: 0,
    };
    let view = room_view_for(&room, &user);
    state.watch_rooms.insert(room_code.clone(), room);

    state.record_activity_code(
        &user.email,
        "watch_party",
        "activity.room_created", serde_json::json!({"room":room_code,"title":title}),
    );

    Ok(Json(view))
}

#[derive(Deserialize)]
pub struct JoinWatchRoomRequest {
    pub invite_token: String,
}

pub async fn join_watch_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_code): AxumPath<String>,
    Json(req): Json<JoinWatchRoomRequest>,
) -> Result<Json<WatchRoomView>, Response> {
    let user = state.require_service(&headers, "watch_party").await?;
    let code = room_code.trim().to_ascii_uppercase();
    let mut room = state
        .watch_rooms
        .get_mut(&code)
        .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "放映室不存在或已关闭"))?;
    if !room.authorized_users.contains(&user.id) {
        if req.invite_token.len() != 64
            || crate::hash_token(&req.invite_token) != crate::hash_token(&room.invite_token)
        {
            return Err(err_resp(
                StatusCode::FORBIDDEN,
                "邀请链接无效，请向房主获取完整邀请链接",
            ));
        }
        room.authorized_users.insert(user.id);
    }
    Ok(Json(room_view_for(&room, &user)))
}

pub async fn switch_watch_room_video(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_code): AxumPath<String>,
    Json(req): Json<SwitchRoomVideoRequest>,
) -> Result<Json<WatchRoomView>, Response> {
    let user = state.require_service(&headers, "watch_party").await?;
    validate_watch_source(
        &req.video_source_type,
        &req.video_scope,
        req.video_path_or_url.trim(),
    )?;
    let code = room_code.trim().to_ascii_uppercase();
    let now = now_unix();

    let mut entry = state
        .watch_rooms
        .get_mut(&code)
        .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "房间不存在"))?;
    require_room_control(&entry, &user)?;

    if let Some(t) = req.title {
        if !t.trim().is_empty() {
            entry.view.title = t.trim().to_string();
        }
    }

    entry.owner_storage_dir = user.storage_dir.clone();
    entry.source_owner_email = user.email.clone();
    entry.view.video_source_type = req.video_source_type.clone();
    entry.view.video_scope = if req.video_scope.is_empty() {
        "personal".to_string()
    } else {
        req.video_scope
    };
    entry.view.video_path_or_url = req.video_path_or_url.trim().to_string();
    entry.view.media_revision += 1;
    entry.view.subtitle_path = None;
    entry.view.subtitle_url = None;
    entry.subtitle_revision += 1;
    entry.view.stream_url = if req.video_source_type == "drive" {
        format!("/api/watch/rooms/{}/stream?revision={}", code, entry.view.media_revision)
    } else {
        req.video_path_or_url.trim().to_string()
    };
    entry.view.is_playing = false;
    entry.view.current_time_sec = 0.0;
    entry.view.updated_at = now;
    let switch_msg = format!(
        "{} 切换了视频: {}",
        user.email, entry.view.video_path_or_url
    );
    let switch_params = serde_json::json!({"email":user.email,"source":entry.view.video_path_or_url});
    entry.view.recent_chats.push(ChatMessage {
        sender: "系统".to_string(),
        text: switch_msg,
        timestamp: now,
        text_code: Some("room.video_switched".into()),
        text_params: switch_params,
    });

    let updated_view = room_snapshot(&entry);
    let payload = serde_json::json!({
        "type": "room_event",
        "action": "switch_video",
        "sender": user.email,
        "room": updated_view
    });
    let _ = entry.tx.send(payload.to_string());

    Ok(Json(room_view_for(&entry, &user)))
}

pub async fn get_watch_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_code): AxumPath<String>,
) -> Result<Json<WatchRoomView>, Response> {
    let user = state.require_service(&headers, "watch_party").await?;
    let code = room_code.trim().to_ascii_uppercase();
    let entry = state
        .watch_rooms
        .get(&code)
        .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "房间号不存在或已关闭"))?;
    require_room_member(&entry, user.id)?;
    Ok(Json(room_view_for(entry.value(), &user)))
}

pub async fn delete_watch_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_code): AxumPath<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.require_service(&headers, "watch_party").await?;
    let code = room_code.trim().to_ascii_uppercase();
    if let Some(entry) = state.watch_rooms.get(&code) {
        if entry.view.host_email != user.email && user.role != "admin" {
            return Err(err_resp(
                StatusCode::FORBIDDEN,
                "仅房主或管理员可关闭该房间",
            ));
        }
    }
    if let Some((_, room)) = state.watch_rooms.remove(&code) {
        let _ = room
            .tx
            .send(serde_json::json!({"type": "room_closed"}).to_string());
    }
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn stream_watch_room_video(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_code): AxumPath<String>,
) -> Result<Response, Response> {
    let viewer = state.require_service(&headers, "watch_party").await?;
    let code = room_code.trim().to_ascii_uppercase();

    let (scope, rel_path, owner_email, owner_storage_dir) = {
        let entry = state
            .watch_rooms
            .get(&code)
            .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "放映室不存在"))?;
        require_room_member(&entry, viewer.id)?;
        (
            entry.view.video_scope.clone(),
            entry.view.video_path_or_url.clone(),
            entry.source_owner_email.clone(),
            entry.owner_storage_dir.clone(),
        )
    };
    let active_owner: Option<i64> = sqlx::query_scalar(
        "SELECT id FROM users WHERE email = ? AND storage_dir = ? AND is_active = 1",
    )
    .bind(&owner_email)
    .bind(&owner_storage_dir)
    .fetch_optional(&state.db)
    .await
    .map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, "无法校验片源权限"))?;
    if active_owner.is_none() {
        return Err(err_resp(StatusCode::FORBIDDEN, "片源所有者账号已不可用"));
    }
    state.require_service(&headers, "drive").await?;

    let target_url = format!(
        "{}/api/drive/download?inline=1&scope={}&path={}",
        state.drive_internal_url,
        urlencoding_simple(&scope),
        urlencoding_simple(&rel_path)
    );

    let mut proxy_req = state
        .http_client
        .get(&target_url)
        .header("X-Auth-Email", owner_email)
        .header("X-Auth-Role", "user")
        .header("X-Auth-Storage-Dir", owner_storage_dir)
        .header("X-Auth-Quota-GB", "200");

    if let Some(range_val) = headers
        .get(axum::http::header::RANGE)
        .and_then(|v| v.to_str().ok())
    {
        proxy_req = proxy_req.header("Range", range_val);
    }

    let upstream = proxy_req
        .send()
        .await
        .map_err(|e| err_resp(StatusCode::BAD_GATEWAY, format!("读取网盘视频流失败: {e}")))?;

    let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::OK);
    let mut builder = Response::builder().status(status);
    for (k, v) in upstream.headers().iter() {
        if k.as_str().eq_ignore_ascii_case("content-disposition") {
            continue;
        }
        if let Ok(hv) = axum::http::HeaderValue::from_bytes(v.as_bytes()) {
            builder = builder.header(k.as_str(), hv);
        }
    }
    Ok(builder
        .body(axum::body::Body::from_stream(upstream.bytes_stream()))
        .unwrap())
}

fn urlencoding_simple(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.' || b == b'/' {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

#[derive(Deserialize)]
struct ClientWatchEvent {
    pub action: String, // "play" | "pause" | "seek" | "rate" | "chat"
    #[serde(default)]
    pub current_time_sec: f64,
    #[serde(default = "default_rate")]
    pub playback_rate: f64,
    #[serde(default)]
    pub text: String,
}

fn default_rate() -> f64 {
    1.0
}

fn fresh_watch_payload(state: &AppState, code: &str, user_id: i64, payload: &str) -> Option<String> {
    let mut event: serde_json::Value = serde_json::from_str(payload).ok()?;
    if event.get("room").is_some() {
        let room = state.watch_rooms.get(code)?;
        if !room.authorized_users.contains(&user_id) { return None; }
        // Queued actions are hints; every outgoing state reflects the room now.
        event["room"] = serde_json::to_value(room_snapshot(&room)).ok()?;
    }
    Some(event.to_string())
}

fn remove_watch_connection(state: &AppState, code: &str, user_email: &str) {
    if let Some(mut entry) = state.watch_rooms.get_mut(code) {
        if let Some(count) = entry.connections.get_mut(user_email) { *count = count.saturating_sub(1); }
        if entry.connections.get(user_email).copied().unwrap_or(0) == 0 {
            entry.connections.remove(user_email);
            entry.view.members.retain(|member| member != user_email);
        }
        let _ = entry.tx.send(serde_json::json!({
            "type":"room_event", "action":"members", "sender":"system", "room":room_snapshot(&entry)
        }).to_string());
    }
}

pub async fn watch_room_ws(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    AxumPath(room_code): AxumPath<String>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let user = state.require_service(&headers, "watch_party").await?;
    let code = room_code.trim().to_ascii_uppercase();
    {
        let room = state
            .watch_rooms
            .get(&code)
            .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "放映室不存在"))?;
        require_room_member(&room, user.id)?;
    }
    let user_email = user.email.clone();

    Ok(ws.on_upgrade(move |socket: WebSocket| async move {
        let (tx, initial_view) = {
            let mut entry = match state.watch_rooms.get_mut(&code) {
                Some(e) => e,
                None => return,
            };
            if !entry.authorized_users.contains(&user.id) { return; }
            *entry.connections.entry(user_email.clone()).or_default() += 1;
            if !entry.view.members.contains(&user_email) {
                entry.view.members.push(user_email.clone());
            }
            (entry.tx.clone(), room_snapshot(&entry))
        };

        state.record_activity(
            &user_email,
            "watch_party",
            format!("正在放映室 #{} 观看视频", code),
        );

        let mut rx = tx.subscribe();
        let (mut ws_sender, mut ws_receiver) = socket.split();

        let init_payload = serde_json::json!({
            "type": "room_state", "action": "initial", "sender": "system", "room": initial_view
        });
        let Some(init_payload) = fresh_watch_payload(&state, &code, user.id, &init_payload.to_string()) else {
            remove_watch_connection(&state, &code, &user_email);
            let _ = ws_sender.send(WsMessage::Close(None)).await;
            return;
        };
        if ws_sender.send(WsMessage::Text(init_payload)).await.is_err() {
            remove_watch_connection(&state, &code, &user_email);
            return;
        }
        let _ = tx.send(serde_json::json!({
            "type": "room_event", "action": "members", "sender": "system", "room": initial_view
        }).to_string());

        let (error_tx, mut error_rx) = tokio::sync::mpsc::channel::<String>(8);
        let send_state = state.clone();
        let send_code = code.clone();
        let send_headers = headers.clone();
        let send_task = tokio::spawn(async move {
            let mut heartbeat = tokio::time::interval(std::time::Duration::from_secs(10));
            heartbeat.tick().await;
            loop {
                let payload = tokio::select! {
                    Some(error) = error_rx.recv() => error,
                    received = rx.recv() => match received {
                        Ok(msg) => msg,
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            let snapshot = send_state.watch_rooms.get(&send_code).map(|r| room_snapshot(&r));
                            match snapshot {
                                Some(room) => serde_json::json!({"type":"room_state","action":"sync","room":room}).to_string(),
                                None => break,
                            }
                        }
                        Err(_) => break,
                    },
                    _ = heartbeat.tick() => {
                        if send_state.require_service(&send_headers, "watch_party").await.is_err() { break; }
                        let snapshot = send_state.watch_rooms.get(&send_code)
                            .filter(|r| r.authorized_users.contains(&user.id))
                            .map(|r| room_snapshot(&r));
                        match snapshot {
                            Some(room) => serde_json::json!({"type":"room_state","action":"sync","room":room}).to_string(),
                            None => break,
                        }
                    }
                };
                let Some(payload) = fresh_watch_payload(&send_state, &send_code, user.id, &payload) else { break; };
                let is_closed = payload == "{\"type\":\"room_closed\"}";
                if ws_sender.send(WsMessage::Text(payload)).await.is_err() || is_closed { break; }
            }
            let _ = ws_sender.send(WsMessage::Close(None)).await;
        });

        while let Some(Ok(message)) = ws_receiver.next().await {
            let raw = match message {
                WsMessage::Text(raw) => raw,
                WsMessage::Close(_) => break,
                _ => continue,
            };
            if state.require_service(&headers, "watch_party").await.is_err() { break; }
            if let Ok(evt) = serde_json::from_str::<ClientWatchEvent>(&raw) {
                if !matches!(evt.action.as_str(), "play" | "pause" | "seek" | "rate" | "chat")
                    || !evt.current_time_sec.is_finite() || evt.current_time_sec < 0.0
                    || !evt.playback_rate.is_finite() || evt.text.len() > 4000 {
                    continue;
                }
                let now = now_unix();
                if let Some(mut entry) = state.watch_rooms.get_mut(&code) {
                    if !entry.authorized_users.contains(&user.id) { break; }
                    if evt.action != "chat" && !can_control_room(&entry, &user) {
                        let params = serde_json::json!({});
                        let _ = error_tx.try_send(serde_json::json!({
                            "type":"room_error", "code":"room.host_only", "params":params,
                            "error":crate::i18n::text("room.host_only", &params), "room":room_snapshot(&entry)
                        }).to_string());
                        continue;
                    }
                    if evt.action != "chat" {
                        entry.view.current_time_sec = evt.current_time_sec;
                        entry.view.updated_at = now;
                    }
                    match evt.action.as_str() {
                        "play" => entry.view.is_playing = true,
                        "pause" => entry.view.is_playing = false,
                        "seek" => {},
                        "rate" => entry.view.playback_rate = evt.playback_rate.clamp(0.5, 2.0),
                        "chat" => {
                            if !evt.text.trim().is_empty() {
                                entry.view.recent_chats.push(ChatMessage {
                                    sender: user_email.clone(), text: evt.text.trim().to_string(), timestamp: now,
                                    text_code: None, text_params: serde_json::json!({}),
                                });
                                if entry.view.recent_chats.len() > 50 { entry.view.recent_chats.remove(0); }
                            }
                        }
                        _ => unreachable!(),
                    }
                    let payload = serde_json::json!({
                        "type": "room_event", "action": evt.action,
                        "sender": user_email, "room": room_snapshot(&entry)
                    });
                    let _ = entry.tx.send(payload.to_string());
                } else { break; }
            }
        }

        send_task.abort();
        remove_watch_connection(&state, &code, &user_email);
    }).into_response())
}

// 媒体下载与任务管理

#[derive(Clone, Serialize, Debug)]
pub struct DownloadExtractTask {
    pub id: String,
    pub user_email: String,
    pub url: String,
    pub format_mode: String, // audio_original | wav_applio | mp3_{128,192,256,320}k | flac | mp4_best
    pub target_folder: String,
    pub status: String, // queued | running | cancelling | cancelled | completed | error
    pub phase: String,
    pub progress_percent: Option<f64>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub speed_bytes_per_sec: Option<f64>,
    pub eta_seconds: Option<f64>,
    pub cancellable: bool,
    #[serde(skip)]
    control: Arc<download_jobs::DownloadControl>,
    pub progress_msg: String,
    pub progress_code: String,
    pub progress_params: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub output_file: Option<String>,
    pub created_at: i64,
}

impl DownloadExtractTask {
    fn localized(mut self) -> Self {
        let (code, params) = match self.status.as_str() {
            "queued" => ("download.queued".to_string(), serde_json::json!({})),
            "running" => (match self.phase.as_str() {
                "resolving" => "download.resolving",
                "downloading" => "download.downloading",
                "saving" => "download.saving",
                _ => "download.converting",
            }.to_string(), serde_json::json!({})),
            "cancelling" => ("download.cancelling".to_string(), serde_json::json!({})),
            "cancelled" => ("download.cancelled".to_string(), serde_json::json!({})),
            "completed" => ("download.saved".to_string(), serde_json::json!({"path":self.output_file})),
            _ => {
                let (code, params) = crate::i18n::describe(&self.progress_msg);
                if code == "activity.custom" {
                    self.detail = Some(self.progress_msg.clone());
                    ("download.failed".to_string(), serde_json::json!({}))
                } else { (code, params) }
            }
        };
        self.progress_msg = crate::i18n::text(&code, &params);
        self.progress_code = code;
        self.progress_params = params;
        self
    }
}

#[cfg(test)]
mod download_i18n_tests {
    use super::*;

    fn pending_task(email: &str) -> DownloadExtractTask {
        DownloadExtractTask {
            id:crate::generate_session_token(), user_email:email.into(), url:"https://example.test/audio".into(),
            format_mode:"audio_original".into(), target_folder:"downloads".into(), status:"queued".into(), phase:"queued".into(),
            progress_percent:None, downloaded_bytes:0, total_bytes:None, speed_bytes_per_sec:None, eta_seconds:None,
            cancellable:true, control:download_jobs::DownloadControl::new(), progress_msg:String::new(),
            progress_code:String::new(), progress_params:serde_json::json!({}), detail:None, output_file:None, created_at:1,
        }
    }

    #[tokio::test]
    async fn maintenance_counts_active_downloads_without_returning_private_task_details() {
        let state = crate::tests::test_state().await;
        for (status, phase) in [("queued", "queued"), ("running", "resolving"),
            ("running", "downloading"), ("running", "processing"), ("running", "saving"),
            ("cancelling", "cancelling"), ("unknown", "unknown"),
            ("completed", "completed"), ("error", "error"), ("cancelled", "cancelled")] {
            let mut task = pending_task("private@example.test");
            task.status = status.into();
            task.phase = phase.into();
            state.extract_tasks.insert(task.id.clone(), task);
        }
        let value = crate::runtime_busy::get(State(state)).await.0;
        assert_eq!(serde_json::to_value(value).unwrap(),
            serde_json::json!({"active_downloads":7,"applio_start_pending":false}));
    }

    async fn friend_headers(state: &AppState) -> HeaderMap {
        let email = format!("download-{}@example.test",crate::generate_session_token());
        let id = sqlx::query("INSERT INTO users(email,storage_dir,password_hash,role,quota_gb,is_active,created_at) VALUES(?,?,'unused','user',1,1,?)")
            .bind(&email).bind(crate::sanitize_email_to_dir(&email)).bind(now_unix()).execute(&state.db).await.unwrap().last_insert_rowid();
        let token = crate::generate_session_token();
        sqlx::query("INSERT INTO sessions(token_hash,user_id,email,role,created_at,expires_at,last_seen_at) VALUES(?,?,?,'user',?,?,?)")
            .bind(crate::hash_token(&token)).bind(id).bind(email).bind(now_unix()).bind(now_unix()+600).bind(now_unix()).execute(&state.db).await.unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("authorization",format!("Bearer {token}").parse().unwrap());
        headers
    }

    #[tokio::test]
    async fn cancellation_authentication_service_disable_and_saving_are_exclusive() {
        let state = crate::tests::test_state().await;
        let owner_headers = friend_headers(&state).await;
        let foreign_headers = friend_headers(&state).await;
        let admin_headers = crate::tests::authenticated_headers(&state).await;
        let owner = state.authenticate(&owner_headers).await.unwrap();
        let saving = pending_task(&owner.email);
        let run = download_jobs::TaskRun::new(state.extract_tasks.clone(), &saving);
        state.extract_tasks.insert(saving.id.clone(),saving.clone());
        run.phase("saving").unwrap();
        assert_eq!(cancel_extract_task(State(state.clone()),owner_headers.clone(),AxumPath(saving.id.clone())).await.err().unwrap().status(),StatusCode::CONFLICT);
        assert!(!run.control.is_cancelled());
        assert!(!state.extract_tasks.get(&saving.id).unwrap().cancellable);

        let task = pending_task(&owner.email);
        let run = download_jobs::TaskRun::new(state.extract_tasks.clone(),&task);
        state.extract_tasks.insert(task.id.clone(),task.clone());
        assert_eq!(cancel_extract_task(State(state.clone()),HeaderMap::new(),AxumPath(task.id.clone())).await.err().unwrap().status(),StatusCode::UNAUTHORIZED);
        assert_eq!(cancel_extract_task(State(state.clone()),foreign_headers,AxumPath(task.id.clone())).await.err().unwrap().status(),StatusCode::NOT_FOUND);
        sqlx::query("UPDATE managed_services SET enabled=0 WHERE service_id='downloader'").execute(&state.db).await.unwrap();
        assert!(state.require_service(&owner_headers,"downloader").await.is_err());
        let cancelled = cancel_extract_task(State(state.clone()),owner_headers.clone(),AxumPath(task.id.clone())).await.unwrap().0;
        assert_eq!(cancelled.status,"cancelling");
        assert!(!cancelled.cancellable && run.control.is_cancelled());
        assert!(run.phase("saving").is_err());
        assert!(serde_json::to_value(&cancelled).unwrap().get("control").is_none());
        state.extract_tasks.get_mut(&task.id).unwrap().status = "cancelled".into();
        assert_eq!(cancel_extract_task(State(state.clone()),owner_headers.clone(),AxumPath(task.id.clone())).await.unwrap().0.status,"cancelled");
        let another = pending_task(&owner.email);
        state.extract_tasks.insert(another.id.clone(),another.clone());
        assert_eq!(cancel_extract_task(State(state.clone()),admin_headers.clone(),AxumPath(another.id.clone())).await.unwrap().0.status,"cancelling");
        for status in ["completed","error"] {
            let mut task = pending_task(&owner.email); task.status=status.into(); task.cancellable=false;
            state.extract_tasks.insert(task.id.clone(),task.clone());
            assert_eq!(cancel_extract_task(State(state.clone()),admin_headers.clone(),AxumPath(task.id.clone())).await.err().unwrap().status(),StatusCode::CONFLICT);
        }
        tokio::fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn active_download_phases_and_cancellation_translate_without_resetting_progress() {
        for (status,phase,code) in [("running","resolving","download.resolving"),("running","downloading","download.downloading"),
            ("running","processing","download.converting"),("running","saving","download.saving"),
            ("cancelling","cancelling","download.cancelling"),("cancelled","cancelled","download.cancelled")] {
            let mut task = pending_task("owner@example.test"); task.status=status.into(); task.phase=phase.into();
            task.downloaded_bytes=100; task.total_bytes=Some(400); task.progress_percent=Some(25.0);
            let en=crate::i18n::scope(crate::i18n::Locale::En,async {task.clone().localized()}).await;
            let zh=crate::i18n::scope(crate::i18n::Locale::ZhCn,async {task.clone().localized()}).await;
            assert_eq!(en.progress_code,code); assert_eq!(zh.progress_code,code);
            assert_ne!(en.progress_msg,zh.progress_msg);
            assert_eq!(en.downloaded_bytes,100); assert_eq!(en.progress_percent,Some(25.0));
        }
    }

    #[tokio::test]
    async fn completed_and_failed_tasks_can_change_language_without_changing_results() {
        let task = DownloadExtractTask {
            id:"dl_keep-id".into(), user_email:"friend@example.invalid".into(), url:"https://example.invalid/song".into(),
            format_mode:"wav_applio".into(), target_folder:"applio/audios".into(), status:"completed".into(),
            progress_msg:"已保存至 applio/audios/歌曲(1).wav".into(), progress_code:String::new(), progress_params:serde_json::json!({}),
            detail:None, output_file:Some("applio/audios/歌曲(1).wav".into()), created_at:1,
            phase:"completed".into(), progress_percent:Some(100.0), downloaded_bytes:42, total_bytes:Some(42),
            speed_bytes_per_sec:None, eta_seconds:None, cancellable:false, control:download_jobs::DownloadControl::new(),
        };
        let en = crate::i18n::scope(crate::i18n::Locale::En, async { task.clone().localized() }).await;
        let zh = crate::i18n::scope(crate::i18n::Locale::ZhCn, async { task.clone().localized() }).await;
        assert_eq!(en.id, zh.id);
        assert_eq!(en.output_file, zh.output_file);
        assert_eq!(en.progress_code, "download.saved");
        assert_eq!(en.progress_params, zh.progress_params);
        assert!(en.progress_msg.starts_with("Saved to "));
        assert!(zh.progress_msg.starts_with("已保存至 "));
        let mut failed = task;
        failed.status = "error".into();
        failed.progress_msg = "engine error 17".into();
        let failed = crate::i18n::scope(crate::i18n::Locale::En, async { failed.localized() }).await;
        assert_eq!(failed.progress_code, "download.failed");
        assert_eq!(failed.detail.as_deref(), Some("engine error 17"));
    }
}

#[derive(Deserialize)]
pub struct CreateExtractRequest {
    pub url: String,
    pub format_mode: String,
}

pub async fn list_extract_tasks(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Vec<DownloadExtractTask>>, Response> {
    let user = state.require_service(&headers, "downloader").await?;
    let mut list: Vec<DownloadExtractTask> = state
        .extract_tasks
        .iter()
        .filter(|e| user.role == "admin" || e.value().user_email == user.email)
        .map(|e| e.value().clone().localized())
        .collect();
    list.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(Json(list))
}

pub async fn cancel_extract_task(
    State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(id): AxumPath<String>,
) -> Result<Json<DownloadExtractTask>, Response> {
    let user = state.authenticate(&headers).await?;
    let mut task = state.extract_tasks.get_mut(&id)
        .filter(|task| task.user_email == user.email || user.role == "admin")
        .ok_or_else(|| crate::i18n::error_code(StatusCode::NOT_FOUND, "download.task_missing", serde_json::json!({})))?;
    if matches!(task.status.as_str(), "cancelled" | "cancelling") { return Ok(Json(task.clone().localized())); }
    if !task.cancellable || !matches!(task.status.as_str(), "queued" | "running") {
        return Err(crate::i18n::error_code(StatusCode::CONFLICT, "download.cannot_cancel", serde_json::json!({})));
    }
    task.status = "cancelling".into();
    task.phase = "cancelling".into();
    task.cancellable = false;
    task.speed_bytes_per_sec = None;
    task.eta_seconds = None;
    task.control.cancel();
    Ok(Json(task.clone().localized()))
}

fn download_slots() -> Arc<tokio::sync::Semaphore> {
    static SLOTS: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> = std::sync::OnceLock::new();
    SLOTS
        .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(2)))
        .clone()
}

async fn response_message(response: Response) -> String {
    let body = axum::body::to_bytes(response.into_body(), 65536)
        .await
        .unwrap_or_default();
    serde_json::from_slice::<serde_json::Value>(&body)
        .ok()
        .and_then(|value| {
            value
                .get("error")
                .and_then(|v| v.as_str())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "无法保存任务产物".to_string())
}

async fn verify_media(path: &Path, require_video: bool) -> Result<(), String> {
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        local_media_command("ffprobe")
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type",
                "-of",
                "json",
            ])
            .arg(path)
            .output(),
    )
    .await
    .map_err(|_| "媒体校验超时".to_string())?
    .map_err(|_| "未检测到 ffprobe，无法校验媒体文件".to_string())?;
    let data: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "下载内容不是有效音视频文件".to_string())?;
    let valid = data
        .get("streams")
        .and_then(|streams| streams.as_array())
        .map(|streams| {
            streams.iter().any(|stream| {
                let kind = stream
                    .get("codec_type")
                    .and_then(|value| value.as_str())
                    .unwrap_or("");
                kind == if require_video { "video" } else { "audio" }
            })
        })
        .unwrap_or(false);
    if !output.status.success() || !valid {
        return Err("媒体文件无效或不包含所需音视频轨道".to_string());
    }
    Ok(())
}

async fn download_media_probe(run: &download_jobs::TaskRun, path: &Path, require_video: bool) -> Result<serde_json::Value, String> {
    let mut command = local_media_command("ffprobe");
    command.args(["-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json"]).arg(path);
    let output = download_jobs::run_process(&mut command, run, std::time::Duration::from_secs(30), false).await
        .map_err(|error| match error {
            download_jobs::ProcessError::Cancelled => download_jobs::CANCELLED.to_string(),
            download_jobs::ProcessError::TimedOut => "媒体校验超时".into(),
            download_jobs::ProcessError::TerminationFailed => "无法清理媒体输入临时文件".into(),
            download_jobs::ProcessError::Io(_) => "未检测到 ffprobe，无法校验媒体文件".into(),
        })?;
    let data: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "下载内容不是有效音视频文件".to_string())?;
    if !output.status.success() { return Err("媒体文件无效或不包含所需音视频轨道".to_string()); }
    let valid = data.get("streams").and_then(|streams| streams.as_array()).is_some_and(|streams|
        streams.iter().any(|stream| stream["codec_type"] == if require_video {"video"} else {"audio"}));
    if !valid { return Err("媒体文件无效或不包含所需音视频轨道".into()); }
    Ok(data)
}

fn safe_media_filename(stem: &str, extension: &str) -> String {
    let stem: String = stem
        .chars()
        .filter(|ch| !ch.is_control() && !"/\\:<>|\"?*".contains(*ch))
        .take(100)
        .collect();
    let stem = stem.trim().trim_matches('.');
    format!(
        "{}.{}",
        if stem.is_empty() { "media" } else { stem },
        extension
    )
}

enum ExtractFailure { Cancelled, Failed(String), CleanupFailed }

async fn execute_extract(
    state: &AppState,
    user: &crate::SessionUser,
    headers: &HeaderMap,
    url: &str,
    mode: &str,
    target_folder: &str,
    run: &download_jobs::TaskRun,
) -> Result<crate::storage::CommittedFile, ExtractFailure> {
    if !download_modes::supported(mode) { return Err(ExtractFailure::Failed("不支持的媒体格式".to_string())); }
    let (job_id, job_dir) = match crate::storage::create_job_dir(&state.storage_root).await {
        Ok(job) => job,
        Err(response) => return Err(ExtractFailure::Failed(response_message(response).await)),
    };
    let result = async {
        run.phase("resolving")?;
        let proxy = media_proxy::MediaProxy::start().await.map_err(|_| "无法启动媒体出网代理".to_string())?;
        let user_root = state.storage_root.join("users").join(&user.storage_dir);
        let used = run.wait(crate::compute_dir_size(&user_root)).await?;
        let budget = (user.quota_gb.max(0) as u64).saturating_mul(1024 * 1024 * 1024).saturating_sub(used);
        if budget == 0 { return Err("个人网盘配额已用完".to_string()); }
        let source_template = job_dir.join("%(title).80s.%(ext)s");
        let format = if mode == "mp4_best" {
            "bestvideo[protocol^=http]+bestaudio[protocol^=http]/best[protocol^=http]/best[protocol^=m3u8]"
        } else {
            "bestaudio[protocol^=http]/bestaudio[protocol^=m3u8]/best[protocol^=http]/best[protocol^=m3u8]"
        };
        let mut args = vec![
            "--ignore-config".to_string(), "--encoding".to_string(), "utf-8".to_string(), "--no-playlist".to_string(), "--no-cache-dir".to_string(),
            "--no-plugin-dirs".to_string(), "--js-runtimes".to_string(), "node".to_string(),
            "--newline".to_string(), "--progress".to_string(), "--no-colors".to_string(),
            "--progress-delta".to_string(), "0.25".to_string(),
            "--progress-template".to_string(), download_jobs::YTDLP_TEMPLATE.to_string(),
            "--no-simulate".to_string(), "--proxy".to_string(), proxy.url.clone(),
            "--socket-timeout".to_string(), "30".to_string(), "--retries".to_string(), "2".to_string(),
            "--fragment-retries".to_string(), "2".to_string(), "--downloader".to_string(), "native".to_string(),
            "--max-filesize".to_string(), budget.to_string(), "--print".to_string(), "after_move:filepath".to_string(),
            "-f".to_string(), format.to_string(),
            "-o".to_string(), source_template.to_string_lossy().to_string(),
        ];
        if mode == "mp4_best" { args.extend(["--merge-output-format".into(), "mp4".into()]); }
        args.push(url.to_string());
        let mut source: Option<PathBuf> = None;
        for (program, prefix) in [("yt-dlp", Vec::<&str>::new()), ("python", vec!["-m", "yt_dlp"])] {
            let mut command = crate::storage::scoped_command(program);
            command.kill_on_drop(true).args(prefix).args(&args);
            for name in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "ftp_proxy"] {
                command.env(name, &proxy.url);
            }
            command.env_remove("NO_PROXY").env_remove("no_proxy");
            match download_jobs::run_process(&mut command, run, std::time::Duration::from_secs(7200), true).await {
                Ok(output) if output.status.success() => {
                    if let Some(path) = String::from_utf8_lossy(&output.stdout).lines().rev().find(|line| !line.trim().is_empty()) {
                        let file_name = Path::new(path.trim()).file_name().and_then(|name| name.to_str())
                            .ok_or_else(|| "下载器返回的文件名无效".to_string())?;
                        source = Some(match crate::storage::safe_user_input(&job_dir, file_name).await { Ok(path) => path, Err(response) => return Err(response_message(response).await) });
                    }
                    break;
                }
                Err(download_jobs::ProcessError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(download_jobs::ProcessError::Cancelled) => return Err(download_jobs::CANCELLED.into()),
                Err(download_jobs::ProcessError::TimedOut) => return Err("下载任务超时".into()),
                Err(download_jobs::ProcessError::TerminationFailed) => return Err("无法清理媒体输入临时文件".into()),
                _ => break,
            }
        }
        let source = if let Some(path) = source {
            path
        } else {
            run.phase("downloading")?;
            let client = reqwest::Client::builder().no_proxy()
                .proxy(reqwest::Proxy::all(&proxy.url).map_err(|_| "代理配置无效".to_string())?)
                .connect_timeout(std::time::Duration::from_secs(30))
                .timeout(std::time::Duration::from_secs(7200))
                .redirect(reqwest::redirect::Policy::limited(8)).build()
                .map_err(|_| "无法创建下载客户端".to_string())?;
            let response = run.wait(client.get(url).send()).await?.map_err(|_| "无法下载媒体，请检查链接和网络连接".to_string())?
                .error_for_status().map_err(|error| format!("媒体地址请求失败：{}", error.status().map(|s| s.to_string()).unwrap_or_default()))?;
            let content_type = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("");
            if content_type.contains("text/html") || content_type.contains("application/json") {
                return Err("网页解析失败；请确认 yt-dlp 已安装、网站受支持且链接可访问".to_string());
            }
            if response.content_length().map(|size| size > budget).unwrap_or(false) { return Err("媒体文件超过剩余配额".to_string()); }
            let response_length = response.content_length();
            let path = match crate::storage::ensure_safe_file(&job_dir, "source.download").await {
                Ok(path) => path, Err(response) => return Err(response_message(response).await),
            };
            let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&path).await.map_err(|_| "无法创建下载临时文件".to_string())?;
            let mut stream = response.bytes_stream();
            let mut size = 0u64;
            let mut meter = download_jobs::TransferMeter::new(response_length);
            while let Some(chunk) = run.wait(stream.next()).await? {
                let chunk = chunk.map_err(|_| "媒体下载中断，文件未保存".to_string())?;
                size = size.saturating_add(chunk.len() as u64);
                if size > budget { return Err("媒体文件超过剩余配额".to_string()); }
                file.write_all(&chunk).await.map_err(|_| "写入媒体文件失败".to_string())?;
                meter.publish(run, size, false);
            }
            if size == 0 { return Err("媒体地址返回空文件".to_string()); }
            file.flush().await.map_err(|_| "保存媒体文件失败".to_string())?;
            meter.publish(run, size, true);
            path
        };
        run.phase("processing")?;
        let probe = download_media_probe(run, &source, mode == "mp4_best").await?;
        let source_codec = if mode == "audio_original" {
            probe["streams"].as_array().and_then(|streams| streams.iter().find(|stream| stream["codec_type"] == "audio"))
                .and_then(|stream| stream["codec_name"].as_str()).map(str::to_owned)
        } else { None };
        if mode == "audio_original" && source_codec.is_none() { return Err("媒体文件无效或不包含所需音视频轨道".into()); }
        let extension = if let Some(codec) = source_codec.as_deref() {
            download_modes::original_extension(codec)
        } else if download_modes::mp3_bitrate(mode).is_some() {
            "mp3"
        } else { match mode { "wav_applio" => "wav", "flac" => "flac", _ => "mp4" } };
        let stem = source.file_stem().and_then(|name| name.to_str()).unwrap_or("media");
        let filename = safe_media_filename(stem, extension);
        let staged_name = format!("converted_{filename}");
        let output_path = match crate::storage::ensure_safe_file(&job_dir, &staged_name).await {
            Ok(path) => path, Err(response) => return Err(response_message(response).await),
        };
        let mut command = local_media_command("ffmpeg");
        command.args(["-v", "error", "-nostdin", "-n", "-i"]).arg(&source);
        match mode {
            "wav_applio" => { command.args(["-vn", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le"]); }
            "audio_original" => { command.args(["-map", "0:a:0", "-vn", "-c:a", "copy"]); }
            mode if download_modes::mp3_bitrate(mode).is_some() => {
                command.args(["-vn", "-c:a", "libmp3lame", "-b:a", download_modes::mp3_bitrate(mode).unwrap()]);
            }
            "flac" => { command.args(["-vn", "-c:a", "flac"]); }
            _ => { command.args(["-map", "0:v:0", "-map", "0:a:0?", "-c:v", "copy", "-c:a", "aac", "-movflags", "+faststart"]); }
        }
        command.arg(&output_path);
        let output = download_jobs::run_process(&mut command, run, std::time::Duration::from_secs(7200), false).await
            .map_err(|error| match error {
                download_jobs::ProcessError::Cancelled => download_jobs::CANCELLED.into(),
                download_jobs::ProcessError::TimedOut => "媒体转码超时".to_string(),
                download_jobs::ProcessError::TerminationFailed => "无法清理媒体输入临时文件".to_string(),
                download_jobs::ProcessError::Io(_) => "未检测到 ffmpeg".to_string(),
            })?;
        if !output.status.success() { return Err("媒体转码失败，未保存为成功任务".to_string()); }
        download_media_probe(run, &output_path, mode == "mp4_best").await?;
        let size = fs::metadata(&output_path).await.map_err(|_| "转码产物不存在".to_string())?.len();
        if size == 0 || size > budget { return Err("转码产物为空或超过剩余配额".to_string()); }
        // Rename inside the private staging directory only; drive chooses the
        // final destination name and checks the quota under its commit lock.
        fs::remove_file(&source).await.map_err(|_| "无法清理媒体输入临时文件".to_string())?;
        let final_staged_path = match crate::storage::ensure_safe_file(&job_dir, &filename).await {
            Ok(path) => path, Err(response) => return Err(response_message(response).await),
        };
        fs::rename(&output_path, final_staged_path).await.map_err(|_| "无法准备转码产物".to_string())?;
        let current_user = match state.require_service(headers, "downloader").await {
            Ok(user) => user,
            Err(response) => return Err(response_message(response).await),
        };
        if let Err(response) = state.require_service(headers, "drive").await {
            return Err(response_message(response).await);
        }
        // This transition shares the cancellation endpoint's task lock. Once
        // Drive receives the commit, cancellation must not orphan a saved file.
        run.phase("saving")?;
        match crate::storage::commit_staged(state, &current_user, &job_id, &filename, target_folder).await {
            Ok(file) => Ok(file),
            Err(response) => Err(response_message(response).await),
        }
    }.await;
    if run.control.cleanup_failed() { return Err(ExtractFailure::CleanupFailed); }
    if let Err(error) = fs::remove_dir_all(&job_dir).await {
        if error.kind() != std::io::ErrorKind::NotFound {
            if result.is_ok() { run.cleanup_warning(); }
            else { return Err(ExtractFailure::CleanupFailed); }
        }
    }
    if run.control.is_cancelled() { Err(ExtractFailure::Cancelled) } else { result.map_err(ExtractFailure::Failed) }
}

pub async fn create_extract_task(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateExtractRequest>,
) -> Result<Json<DownloadExtractTask>, Response> {
    let user = state.require_service(&headers, "downloader").await?;
    let url = req.url.trim().to_string();
    media_proxy::validate_url(&url)
        .map_err(|error| err_resp(StatusCode::BAD_REQUEST, error.to_string()))?;
    if !download_modes::supported(&req.format_mode) {
        return Err(err_resp(StatusCode::BAD_REQUEST, "不支持的媒体格式"));
    }
    let target_folder = if req.format_mode == "wav_applio" {
        "applio/audios"
    } else {
        "downloads"
    }
    .to_string();
    let task = DownloadExtractTask {
        id: format!("dl_{}", crate::generate_session_token()),
        user_email: user.email.clone(),
        url: url.clone(),
        format_mode: req.format_mode.clone(),
        target_folder: target_folder.clone(),
        status: "queued".to_string(),
        phase: "queued".to_string(),
        progress_percent: None,
        downloaded_bytes: 0,
        total_bytes: None,
        speed_bytes_per_sec: None,
        eta_seconds: None,
        cancellable: true,
        control: download_jobs::DownloadControl::new(),
        progress_msg: "已加入队列，等待可用处理资源".to_string(),
        progress_code: "download.queued".to_string(),
        progress_params: serde_json::json!({}),
        detail: None,
        output_file: None,
        created_at: now_unix(),
    };
    {
        static ADMISSION: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = ADMISSION.lock().unwrap();
        let active = state
            .extract_tasks
            .iter()
            .filter(|entry| matches!(entry.status.as_str(), "queued" | "running" | "cancelling"));
        let mut own_count = 0usize;
        let mut total = 0usize;
        for entry in active {
            total += 1;
            if entry.user_email == user.email {
                own_count += 1;
            }
        }
        if own_count >= 4 || total >= 32 {
            return Err(err_resp(
                StatusCode::TOO_MANY_REQUESTS,
                "下载队列已满，请等待已有任务完成",
            ));
        }
        state.extract_tasks.insert(task.id.clone(), task.clone());
    }
    state.record_activity(
        &user.email,
        "downloader",
        format!("媒体下载排队至 {target_folder}"),
    );
    let background = state.clone();
    let task_id = task.id.clone();
    let run = download_jobs::TaskRun::new(state.extract_tasks.clone(), &task);
    let mode = req.format_mode;
    tokio::spawn(async move {
        let result = async {
            let _permit = match run.wait(download_slots().acquire_owned()).await {
                Ok(Ok(permit)) => permit,
                _ => return Err(ExtractFailure::Cancelled),
            };
            match background.require_service(&headers, "downloader").await {
                Ok(current_user) => {
                    execute_extract(&background, &current_user, &headers, &url, &mode, &target_folder, &run).await
                }
                Err(response) => Err(ExtractFailure::Failed(response_message(response).await)),
            }
        }.await;
        if let Some(mut entry) = background.extract_tasks.get_mut(&task_id) {
            entry.cancellable = false;
            entry.speed_bytes_per_sec = None;
            entry.eta_seconds = None;
            let result = if entry.status == "cancelling" && !matches!(result, Err(ExtractFailure::CleanupFailed)) {
                Err(ExtractFailure::Cancelled)
            } else { result };
            match result {
                Ok(file) => {
                    entry.status = "completed".to_string();
                    entry.phase = "completed".into();
                    entry.progress_percent = Some(100.0);
                    entry.progress_msg = format!("已保存至 {}", file.rel_path);
                    entry.output_file = Some(file.rel_path);
                }
                Err(ExtractFailure::Cancelled) => {
                    entry.status = "cancelled".into();
                    entry.phase = "cancelled".into();
                    entry.progress_percent = None;
                    entry.progress_msg = download_jobs::CANCELLED.into();
                }
                Err(failure) => {
                    entry.status = "error".to_string();
                    entry.phase = "error".into();
                    entry.progress_percent = None;
                    entry.progress_msg = match failure {
                        ExtractFailure::Failed(message) => message,
                        _ => "无法清理媒体输入临时文件".into(),
                    };
                }
            }
        }
    });
    Ok(Json(task.localized()))
}

// 工具箱音频处理

#[derive(Deserialize)]
pub struct MediaToolboxRequest {
    pub operation: String, // "convert" | "trim_for_applio" | "mix_vocal_inst" | "normalize_audio"
    pub input_rel_path: String,
    #[serde(default)]
    pub second_input_rel_path: String,
    #[serde(default)]
    pub target_format: String,
    #[serde(default)]
    pub start_time: String,
    #[serde(default)]
    pub end_time: String,
    #[serde(default = "default_vol")]
    pub vocal_volume: f32,
    #[serde(default = "default_vol")]
    pub inst_volume: f32,
}

fn default_vol() -> f32 {
    1.0
}

pub async fn run_media_toolbox(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<MediaToolboxRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.require_service(&headers, "toolbox").await?;
    let user_root = state.storage_root.join("users").join(&user.storage_dir);
    let input = crate::storage::safe_user_input(&user_root, &req.input_rel_path).await?;
    if !req.vocal_volume.is_finite() || !req.inst_volume.is_finite() {
        return Err(err_resp(StatusCode::BAD_REQUEST, "音量参数无效"));
    }
    let second = if req.operation == "mix_vocal_inst" {
        Some(crate::storage::safe_user_input(&user_root, &req.second_input_rel_path).await?)
    } else {
        None
    };
    if !matches!(
        req.operation.as_str(),
        "convert" | "trim_for_applio" | "normalize_audio" | "mix_vocal_inst"
    ) {
        return Err(err_resp(StatusCode::BAD_REQUEST, "未知处理操作"));
    }
    let extension = if req.operation == "mix_vocal_inst" {
        "mp3"
    } else if req.operation == "convert" {
        if !matches!(
            req.target_format.as_str(),
            "wav" | "mp3" | "flac" | "mp4" | "aac" | "ogg"
        ) {
            return Err(err_resp(StatusCode::BAD_REQUEST, "不支持的输出格式"));
        }
        req.target_format.as_str()
    } else {
        "wav"
    };
    let _permit = download_slots()
        .try_acquire_owned()
        .map_err(|_| err_resp(StatusCode::TOO_MANY_REQUESTS, "媒体处理繁忙，请稍后重试"))?;
    verify_media(&input, false)
        .await
        .map_err(|message| err_resp(StatusCode::BAD_REQUEST, message))?;
    if let Some(second) = &second {
        verify_media(second, false)
            .await
            .map_err(|message| err_resp(StatusCode::BAD_REQUEST, message))?;
    }
    let stem = input
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or("audio");
    let filename = safe_media_filename(&format!("{}_{}", stem, req.operation), extension);
    let target_dir = if req.operation == "mix_vocal_inst" {
        "applio/outputs"
    } else {
        "applio/audios"
    };
    let (job_id, job_dir) = crate::storage::create_job_dir(&state.storage_root).await?;
    let result = async {
        let output_path = crate::storage::ensure_safe_file(&job_dir, &filename).await?;
        let mut command = local_media_command("ffmpeg");
        command.args(["-v", "error", "-nostdin", "-n"]);
        if req.operation == "trim_for_applio" {
            if !req.start_time.trim().is_empty() { command.args(["-ss", req.start_time.trim()]); }
            if !req.end_time.trim().is_empty() { command.args(["-to", req.end_time.trim()]); }
        }
        command.arg("-i").arg(&input);
        match req.operation.as_str() {
            "normalize_audio" => { command.args(["-vn", "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-ar", "48000"]); }
            "trim_for_applio" => { command.args(["-vn", "-ar", "48000"]); }
            "mix_vocal_inst" => {
                command.args(["-protocol_whitelist", "file,pipe", "-format_whitelist", LOCAL_MEDIA_FORMATS, "-i"])
                    .arg(second.as_ref().unwrap());
                let filter = format!(
                    "[0:a]volume={:.2}[v];[1:a]volume={:.2}[i];[v][i]amix=inputs=2:duration=longest:dropout_transition=2",
                    req.vocal_volume.clamp(0.0, 3.0), req.inst_volume.clamp(0.0, 3.0));
                command.args(["-filter_complex", &filter, "-b:a", "320k"]);
            }
            "convert" if extension == "mp3" => { command.args(["-vn", "-b:a", "320k"]); }
            "convert" if extension == "wav" => { command.args(["-vn", "-ar", "48000"]); }
            "convert" if extension != "mp4" => { command.arg("-vn"); }
            _ => {},
        }
        let output = tokio::time::timeout(std::time::Duration::from_secs(1800), command.arg(&output_path).output()).await
            .map_err(|_| err_resp(StatusCode::GATEWAY_TIMEOUT, "音频处理超时"))?
            .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "未检测到 ffmpeg"))?;
        if !output.status.success() {
            return Err(err_resp(StatusCode::BAD_REQUEST, "FFmpeg 处理失败，请检查输入文件和处理参数"));
        }
        verify_media(&output_path, false).await.map_err(|message| err_resp(StatusCode::BAD_REQUEST, message))?;
        let current_user = state.require_service(&headers, "toolbox").await?;
        state.require_service(&headers, "drive").await?;
        let committed = crate::storage::commit_staged(&state, &current_user, &job_id, &filename, target_dir).await?;
        state.record_activity(&user.email, "toolbox", format!("完成音频处理 {}", committed.filename));
        Ok(Json(crate::i18n::localize_message_body(serde_json::json!({
            "ok": true, "output_rel_path": committed.rel_path,
            "message": crate::i18n::text("media.saved", &serde_json::json!({"path":committed.rel_path,"size":committed.size})),
            "message_code":"media.saved",
            "message_params":{"path":committed.rel_path,"size":committed.size}
        }))))
    }.await;
    let _ = fs::remove_dir_all(&job_dir).await;
    result
}

#[cfg(test)]
mod feature_tests {
    use super::*;
    use axum::http::{header, HeaderValue};

    async fn audio_fixture(storage_root: &Path, user_storage_dir: &str) -> String {
        let relative = "applio/audios/fixture.wav";
        let user_root = storage_root.join("users").join(user_storage_dir);
        let path = crate::storage::ensure_safe_file(&user_root, relative)
            .await
            .unwrap();
        let sample_rate = 48_000_u32;
        let data_size = sample_rate * 4;
        let mut wav = Vec::with_capacity((44 + data_size) as usize);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_size).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16_u32.to_le_bytes());
        wav.extend_from_slice(&1_u16.to_le_bytes());
        wav.extend_from_slice(&2_u16.to_le_bytes());
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&(sample_rate * 4).to_le_bytes());
        wav.extend_from_slice(&4_u16.to_le_bytes());
        wav.extend_from_slice(&16_u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_size.to_le_bytes());
        for index in 0..sample_rate {
            let phase = index as f64 * 440.0 * std::f64::consts::TAU / sample_rate as f64;
            let left = (phase.sin() * 12_000.0) as i16;
            let right = left / 2;
            wav.extend_from_slice(&left.to_le_bytes());
            wav.extend_from_slice(&right.to_le_bytes());
        }
        fs::write(path, wav).await.unwrap();
        relative.into()
    }

    async fn guest_headers(state: &AppState) -> HeaderMap {
        let email = format!("guest-{}@example.test", crate::generate_session_token());
        let result = sqlx::query("INSERT INTO users(email,storage_dir,password_hash,role,quota_gb,is_active,created_at) VALUES(?,?,'unused','user',1,1,?)")
            .bind(&email).bind(crate::sanitize_email_to_dir(&email)).bind(now_unix()).execute(&state.db).await.unwrap();
        let token = crate::generate_session_token();
        sqlx::query("INSERT INTO sessions(token_hash,user_id,email,role,created_at,expires_at,last_seen_at) VALUES(?,?,?,'user',?,?,?)")
            .bind(crate::hash_token(&token)).bind(result.last_insert_rowid()).bind(email)
            .bind(now_unix()).bind(now_unix()+600).bind(now_unix()).execute(&state.db).await.unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        headers
    }

    #[tokio::test]
    async fn queued_watch_frames_use_current_state_before_send_without_leaking_invites() {
        let state = crate::tests::test_state().await;
        let host = crate::tests::authenticated_headers(&state).await;
        let user = state.authenticate(&host).await.unwrap();
        let initial = create_watch_room(State(state.clone()),host,Json(CreateRoomRequest {
            title:"Fresh send".into(),video_source_type:"url".into(),video_scope:"personal".into(),
            video_path_or_url:"https://example.test/old.mp4".into(),
        })).await.unwrap().0;
        let code = initial.room_code.clone();
        assert!(initial.invite_url.is_some());
        let mut events = state.watch_rooms.get(&code).unwrap().tx.subscribe();
        {
            let mut room = state.watch_rooms.get_mut(&code).unwrap();
            room.view.media_revision = 7;
            room.view.stream_url = "https://example.test/current.mp4".into();
            room.view.video_path_or_url = "https://example.test/current.mp4".into();
            room.view.host_only = true;
            room.view.subtitle_path = Some("films/current.vtt".into());
            room.view.subtitle_url = Some(format!("/api/watch/rooms/{code}/subtitle?revision=7&subtitle_revision=9"));
            room.view.is_playing = false;
            room.view.current_time_sec = 42.0;
            room.view.playback_rate = 1.5;
        }
        for kind in ["room_state", "room_event", "room_error"] {
            let queued = serde_json::json!({
                "type":kind, "action":"switch_video", "sender":"previous@example.test",
                "code":"room.host_only", "params":{}, "error":"historical denial", "room":initial
            }).to_string();
            let refreshed: serde_json::Value = serde_json::from_str(&fresh_watch_payload(&state,&code,user.id,&queued).unwrap()).unwrap();
            assert_eq!(refreshed["type"],kind);
            assert_eq!(refreshed["action"],"switch_video");
            assert_eq!(refreshed["sender"],"previous@example.test");
            assert_eq!(refreshed["code"],"room.host_only");
            assert_eq!(refreshed["error"],"historical denial");
            assert_eq!(refreshed["room"]["media_revision"],7);
            assert_eq!(refreshed["room"]["host_only"],true);
            assert_eq!(refreshed["room"]["stream_url"],"https://example.test/current.mp4");
            assert_eq!(refreshed["room"]["subtitle_path"],"films/current.vtt");
            assert!(refreshed["room"]["subtitle_url"].as_str().unwrap().contains("subtitle_revision=9"));
            assert_eq!(refreshed["room"]["current_time_sec"],42.0);
            assert_eq!(refreshed["room"]["playback_rate"],1.5);
            assert_eq!(refreshed["room"]["is_playing"],false);
            assert!(refreshed["room"].get("invite_url").is_none());
        }
        assert!(events.try_recv().is_err(), "Refreshing a private error must not publish it");
        let queued = serde_json::json!({"type":"room_event","action":"seek","room":initial}).to_string();
        {
            let mut room = state.watch_rooms.get_mut(&code).unwrap();
            room.view.current_time_sec = 80.0;
            room.view.host_only = false;
            room.view.subtitle_path = None;
            room.view.subtitle_url = None;
        }
        let next: serde_json::Value = serde_json::from_str(&fresh_watch_payload(&state,&code,user.id,&queued).unwrap()).unwrap();
        assert_eq!(next["room"]["media_revision"],7);
        assert_eq!(next["room"]["current_time_sec"],80.0);
        assert_eq!(next["room"]["host_only"],false);
        assert!(next["room"]["subtitle_path"].is_null() && next["room"]["subtitle_url"].is_null());
        state.watch_rooms.get_mut(&code).unwrap().authorized_users.remove(&user.id);
        assert!(fresh_watch_payload(&state,&code,user.id,&queued).is_none());
        state.watch_rooms.remove(&code);
        assert!(fresh_watch_payload(&state,&code,user.id,&queued).is_none());
        assert_eq!(fresh_watch_payload(&state,&code,user.id,"{\"type\":\"room_closed\"}").as_deref(),Some("{\"type\":\"room_closed\"}"));
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn host_only_settings_gate_members_before_any_video_mutation() {
        let state = crate::tests::test_state().await;
        let host = crate::tests::authenticated_headers(&state).await;
        let friend = guest_headers(&state).await;
        let viewer = state.authenticate(&friend).await.unwrap();
        let room = create_watch_room(State(state.clone()), host.clone(), Json(CreateRoomRequest {
            title:"Host control".into(),video_source_type:"url".into(),video_scope:"personal".into(),
            video_path_or_url:"https://example.test/first.mp4".into(),
        })).await.unwrap().0;
        let code = room.room_code.clone();
        state.watch_rooms.get_mut(&code).unwrap().authorized_users.insert(viewer.id);
        assert_eq!(update_watch_room_settings(State(state.clone()),friend.clone(),AxumPath(code.clone()),Json(WatchSettingsRequest {host_only:true})).await.err().unwrap().status(),StatusCode::FORBIDDEN);
        {
            let mut internal = state.watch_rooms.get_mut(&code).unwrap();
            internal.view.is_playing = true;
            internal.view.current_time_sec = 12.0;
            internal.view.updated_at = 123456;
        }
        let mut events = state.watch_rooms.get(&code).unwrap().tx.subscribe();
        let updated = update_watch_room_settings(State(state.clone()),host.clone(),AxumPath(code.clone()),Json(WatchSettingsRequest {host_only:true})).await.unwrap().0;
        assert_eq!(updated.invite_url,room.invite_url);
        let event: serde_json::Value = serde_json::from_str(&events.recv().await.unwrap()).unwrap();
        assert_eq!(event["action"],"settings"); assert_eq!(event["room"]["host_only"],true);
        assert!(event["room"].get("invite_url").is_none());
        assert_eq!(switch_watch_room_video(State(state.clone()),friend.clone(),AxumPath(code.clone()),Json(SwitchRoomVideoRequest {
            title:Some("forbidden title".into()),video_source_type:"url".into(),video_scope:"public".into(),video_path_or_url:"https://example.test/other.mp4".into(),
        })).await.err().unwrap().status(),StatusCode::FORBIDDEN);
        {
            let internal = state.watch_rooms.get(&code).unwrap();
            assert!(!can_control_room(&internal,&viewer));
            assert_eq!(internal.view.title,"Host control");
            assert_eq!(internal.view.video_path_or_url,"https://example.test/first.mp4");
            assert_eq!(internal.view.media_revision,1);
            assert_eq!(internal.view.current_time_sec,12.0);
            assert_eq!(internal.view.updated_at,123456);
            assert!(internal.view.is_playing);
        }
        let policy = update_watch_room_settings(State(state.clone()),host,AxumPath(code.clone()),Json(WatchSettingsRequest {host_only:false})).await.unwrap().0;
        assert!(!policy.host_only);
        assert!(can_control_room(&state.watch_rooms.get(&code).unwrap(),&viewer));
        let switched = switch_watch_room_video(State(state.clone()),friend,AxumPath(code),Json(SwitchRoomVideoRequest {
            title:None,video_source_type:"url".into(),video_scope:"personal".into(),video_path_or_url:"https://example.test/second.mp4".into(),
        })).await.unwrap().0;
        assert_eq!(switched.media_revision,2);
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn invitation_is_required_for_every_room_endpoint() {
        let state = crate::tests::test_state().await;
        let host_headers = crate::tests::authenticated_headers(&state).await;
        let guest = guest_headers(&state).await;
        let Json(room) = create_watch_room(
            State(state.clone()),
            host_headers.clone(),
            Json(CreateRoomRequest {
                title: "Private room".into(),
                video_source_type: "url".into(),
                video_scope: "personal".into(),
                video_path_or_url: "https://example.test/movie.mp4".into(),
            }),
        )
        .await
        .unwrap();
        let code = room.room_code.clone();
        let invitation = room
            .invite_url
            .as_ref()
            .unwrap()
            .split("#invite=")
            .nth(1)
            .unwrap()
            .to_string();
        assert_eq!(invitation.len(), 64);
        assert!(list_watch_rooms(State(state.clone()), guest.clone())
            .await
            .unwrap()
            .0
            .is_empty());
        assert_eq!(
            get_watch_room(State(state.clone()), guest.clone(), AxumPath(code.clone()))
                .await
                .unwrap_err()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            stream_watch_room_video(State(state.clone()), guest.clone(), AxumPath(code.clone()))
                .await
                .unwrap_err()
                .status(),
            StatusCode::FORBIDDEN
        );
        let switch = SwitchRoomVideoRequest {
            title: None,
            video_source_type: "url".into(),
            video_scope: "personal".into(),
            video_path_or_url: "https://example.test/next.mp4".into(),
        };
        assert_eq!(
            switch_watch_room_video(
                State(state.clone()),
                guest.clone(),
                AxumPath(code.clone()),
                Json(switch)
            )
            .await
            .unwrap_err()
            .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            join_watch_room(
                State(state.clone()),
                guest.clone(),
                AxumPath(code.clone()),
                Json(JoinWatchRoomRequest {
                    invite_token: "bad".into()
                })
            )
            .await
            .unwrap_err()
            .status(),
            StatusCode::FORBIDDEN
        );
        let joined = join_watch_room(
            State(state.clone()),
            guest.clone(),
            AxumPath(code.clone()),
            Json(JoinWatchRoomRequest {
                invite_token: invitation,
            }),
        )
        .await
        .unwrap()
        .0;
        assert!(joined.invite_url.is_none());
        assert_eq!(
            list_watch_rooms(State(state.clone()), guest.clone())
                .await
                .unwrap()
                .0
                .len(),
            1
        );
        assert!(
            get_watch_room(State(state.clone()), guest, AxumPath(code.clone()))
                .await
                .unwrap()
                .0
                .invite_url
                .is_none()
        );
        let mut events = state.watch_rooms.get(&code).unwrap().tx.subscribe();
        let _ = delete_watch_room(State(state.clone()), host_headers, AxumPath(code))
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&events.recv().await.unwrap()).unwrap()
                ["type"],
            "room_closed"
        );
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn room_snapshots_advance_playback_and_never_reveal_invites() {
        let state = crate::tests::test_state().await;
        let headers = crate::tests::authenticated_headers(&state).await;
        let room = create_watch_room(
            State(state.clone()),
            headers,
            Json(CreateRoomRequest {
                title: "Test".into(),
                video_source_type: "url".into(),
                video_scope: "personal".into(),
                video_path_or_url: "https://example.test/movie.mp4".into(),
            }),
        )
        .await
        .unwrap()
        .0;
        {
            let mut internal = state.watch_rooms.get_mut(&room.room_code).unwrap();
            internal.view.is_playing = true;
            internal.view.current_time_sec = 12.0;
            internal.view.playback_rate = 1.5;
            internal.view.updated_at = now_unix() - 60;
            let snapshot = room_snapshot(&internal);
            assert!(snapshot.current_time_sec >= 102.0 && snapshot.current_time_sec <= 104.0);
            assert_eq!(internal.view.current_time_sec, 12.0);
            assert!(snapshot.invite_url.is_none());
        }
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn websocket_handshake_rejects_anonymous_and_uninvited_users() {
        let state = crate::tests::test_state().await;
        let headers = crate::tests::authenticated_headers(&state).await;
        let guest = guest_headers(&state).await;
        let room = create_watch_room(
            State(state.clone()),
            headers.clone(),
            Json(CreateRoomRequest {
                title: "Test".into(),
                video_source_type: "url".into(),
                video_scope: "personal".into(),
                video_path_or_url: "https://example.test/movie.mp4".into(),
            }),
        )
        .await
        .unwrap()
        .0;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = axum::Router::new()
            .route("/api/watch/ws/:code", axum::routing::get(watch_room_ws))
            .with_state(state.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let client = reqwest::Client::new();
        for (authentication, expected) in [
            (None, StatusCode::UNAUTHORIZED),
            (
                guest.get(header::AUTHORIZATION).cloned(),
                StatusCode::FORBIDDEN,
            ),
            (
                headers.get(header::AUTHORIZATION).cloned(),
                StatusCode::SWITCHING_PROTOCOLS,
            ),
        ] {
            let mut request = client
                .get(format!("http://{address}/api/watch/ws/{}", room.room_code))
                .header("Connection", "upgrade")
                .header("Upgrade", "websocket")
                .header("Sec-WebSocket-Version", "13")
                .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==");
            if let Some(authentication) = authentication {
                request = request.header(header::AUTHORIZATION, authentication);
            }
            assert_eq!(
                request.send().await.unwrap().status().as_u16(),
                expected.as_u16()
            );
        }
        server.abort();
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn media_probe_rejects_html_and_local_file_playlists() {
        let base = crate::storage::test_dir("media").await;
        let html = base.join("pretend.mp3");
        fs::write(&html, b"<html>not media</html>").await.unwrap();
        assert!(verify_media(&html, false).await.is_err());
        let playlist = base.join("pretend.wav");
        fs::write(
            &playlist,
            b"#EXTM3U\n#EXTINF:10,\nfile:///other-user/private.wav\n",
        )
        .await
        .unwrap();
        assert!(verify_media(&playlist, false).await.is_err());
        fs::remove_dir_all(base).await.unwrap();
    }

    #[tokio::test]
    async fn applio_initialization_and_scanning_reject_junctions_before_writing() {
        let base = crate::storage::test_dir("applio-boundary").await;
        let storage = crate::storage::ensure_safe_dir(&base, "storage")
            .await
            .unwrap();
        let other = crate::storage::ensure_safe_dir(&base, "other")
            .await
            .unwrap();
        let users_link = storage.join("users");
        crate::storage::test_directory_link(&other, &users_link).await;
        assert!(ensure_applio_initialized(&storage, "friend").await.is_err());
        assert!(!other.join("friend").exists());
        assert!(crate::model_library::scan(&storage, "friend")
            .await
            .is_empty());
        crate::storage::remove_test_directory_link(&users_link).await;
        let workspace = crate::storage::ensure_safe_dir(&storage, "users/friend/applio")
            .await
            .unwrap();
        fs::write(other.join("private.pth"), b"private model weights")
            .await
            .unwrap();
        let models_link = workspace.join("models");
        crate::storage::test_directory_link(&other, &models_link).await;
        assert!(ensure_applio_initialized(&storage, "friend").await.is_err());
        assert!(crate::model_library::scan(&storage, "friend")
            .await
            .is_empty());
        assert_eq!(
            fs::read(other.join("private.pth")).await.unwrap(),
            b"private model weights"
        );
        assert!(!other.join("audios").exists());
        crate::storage::remove_test_directory_link(&models_link).await;
        fs::remove_dir_all(base).await.unwrap();
    }

    #[tokio::test]
    async fn applio_initialization_creates_only_directories_and_preserves_existing_files() {
        let root = crate::storage::test_dir("applio-empty-workspace").await;
        ensure_applio_initialized(&root, "friend").await.unwrap();
        for directory in [
            "users/friend/downloads",
            "users/friend/applio/models",
            "users/friend/applio/audios/uvr_vocals",
            "users/friend/applio/audios/uvr_instrumentals",
            "users/friend/applio/outputs",
            "users/friend/applio/datasets",
            "public/applio_pretrained",
            "public/uvr5_models",
            "public/applio_plugins",
        ] {
            assert!(crate::storage::safe_existing_dir(&root, directory)
                .await
                .is_ok());
        }
        assert!(!root
            .join("users/friend/applio/audios/sample_test_48k.wav")
            .exists());
        assert!(!root.join("public/applio_plugins/uvr5_separator").exists());
        assert!(!root.join("active_applio_user.txt").exists());
        let existing = [
            (
                "users/friend/applio/audios/sample_test_48k.wav",
                b"user audio content".as_slice(),
            ),
            (
                "public/applio_plugins/uvr5_separator/plugin.json",
                b"user plugin configuration".as_slice(),
            ),
            (
                "public/uvr5_models/custom.onnx",
                b"user model content".as_slice(),
            ),
        ];
        for (relative, content) in existing {
            let path = crate::storage::ensure_safe_file(&root, relative)
                .await
                .unwrap();
            fs::write(path, content).await.unwrap();
        }
        ensure_applio_initialized(&root, "friend").await.unwrap();
        for (relative, content) in existing {
            assert_eq!(fs::read(root.join(relative)).await.unwrap(), content);
        }
        fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn native_workspace_snapshot_has_no_lightweight_workbench_or_placeholder_models() {
        let state = crate::tests::test_state().await;
        let headers = crate::tests::authenticated_headers(&state).await;
        let snapshot = get_applio_workspace(State(state.clone()), headers)
            .await
            .unwrap()
            .0;
        let value = serde_json::to_value(snapshot).unwrap();
        assert!(value["models"].as_array().unwrap().is_empty());
        assert_eq!(value["gradio_url"], "/applio/gradio/");
        for removed in [
            "initialized",
            "active_user_dir",
            "uvr_models",
            "input_audios",
            "uvr_vocals",
            "uvr_instrumentals",
            "outputs",
            "datasets",
        ] {
            assert!(
                value.get(removed).is_none(),
                "Removed workbench field: {removed}"
            );
        }
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn toolbox_commits_staged_media_and_uses_the_drive_result() {
        async fn commit(
            State(root): State<PathBuf>,
            headers: HeaderMap,
            Json(body): Json<serde_json::Value>,
        ) -> Json<serde_json::Value> {
            assert!(headers.contains_key("X-Auth-Email"));
            let relative = body["staged_rel_path"].as_str().unwrap();
            assert!(relative.starts_with("jobs_tmp/"));
            let file = crate::storage::safe_user_input(&root, relative)
                .await
                .unwrap();
            verify_media(&file, false).await.unwrap();
            if body["filename"]
                .as_str()
                .unwrap()
                .contains("mix_vocal_inst")
            {
                let decoded = local_media_command("ffmpeg")
                    .args(["-v", "error", "-i"])
                    .arg(&file)
                    .args(["-f", "s16le", "-ac", "1", "pipe:1"])
                    .output()
                    .await
                    .unwrap();
                assert!(decoded.status.success());
                assert!(!decoded.stdout.is_empty());
                assert!(
                    decoded
                        .stdout
                        .chunks_exact(2)
                        .all(
                            |sample| i16::from_le_bytes([sample[0], sample[1]]).unsigned_abs() < 20
                        ),
                    "Two muted tracks must export silence"
                );
            }
            Json(
                serde_json::json!({"ok":true,"filename":"clip(1).wav","rel_path":"applio/audios/clip(1).wav","size":fs::metadata(file).await.unwrap().len()}),
            )
        }
        let mut state = crate::tests::test_state().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        Arc::get_mut(&mut state).unwrap().drive_internal_url = format!("http://{address}");
        let router = axum::Router::new()
            .route("/api/drive/internal/commit", axum::routing::post(commit))
            .with_state(state.storage_root.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let headers = crate::tests::authenticated_headers(&state).await;
        let user = state.authenticate(&headers).await.unwrap();
        let input_rel_path = audio_fixture(&state.storage_root, &user.storage_dir).await;
        let result = run_media_toolbox(
            State(state.clone()),
            headers,
            Json(MediaToolboxRequest {
                operation: "trim_for_applio".into(),
                input_rel_path: input_rel_path.clone(),
                second_input_rel_path: String::new(),
                target_format: "wav".into(),
                start_time: "0".into(),
                end_time: "0.1".into(),
                vocal_volume: 1.0,
                inst_volume: 1.0,
            }),
        )
        .await;
        let result = match result {
            Ok(result) => result,
            Err(response) => panic!(
                "toolbox pipeline failed: {}",
                response_message(response).await
            ),
        };
        assert_eq!(result.0["output_rel_path"], "applio/audios/clip(1).wav");
        let _ = run_media_toolbox(
            State(state.clone()),
            crate::tests::authenticated_headers(&state).await,
            Json(MediaToolboxRequest {
                operation: "mix_vocal_inst".into(),
                input_rel_path: input_rel_path.clone(),
                second_input_rel_path: input_rel_path,
                target_format: "mp3".into(),
                start_time: String::new(),
                end_time: String::new(),
                vocal_volume: 0.0,
                inst_volume: 0.0,
            }),
        )
        .await
        .unwrap();
        assert!(fs::read_dir(state.storage_root.join("jobs_tmp"))
            .await
            .unwrap()
            .next_entry()
            .await
            .unwrap()
            .is_none());
        server.abort();
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }
}

// Applio 工作区与模型共享

#[derive(Serialize, Clone, Debug)]
pub struct ApplioWorkspaceSnapshot {
    pub occupied_by_email: Option<String>,
    pub gradio_running: bool,
    pub gradio_url: String,
    pub runtime_state: String,
    pub runtime_id: Option<String>,
    pub container_status: String,
    pub container_note: String,
    pub container_status_code: String,
    pub container_status_params: serde_json::Value,
    pub container_note_code: String,
    pub container_note_params: serde_json::Value,
    pub models: Vec<crate::model_library::ModelEntry>,
}

/// Create the private workspace and shared model directories used by native Applio.
pub async fn ensure_applio_initialized(
    storage_root: &Path,
    user_storage_dir: &str,
) -> Result<(), Response> {
    if user_storage_dir.is_empty()
        || matches!(user_storage_dir, "." | "..")
        || !user_storage_dir
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
    {
        return Err(err_resp(StatusCode::BAD_REQUEST, "用户存储目录无效"));
    }
    for relative in [
        format!("users/{user_storage_dir}/downloads"),
        format!("users/{user_storage_dir}/applio/models"),
        format!("users/{user_storage_dir}/applio/audios/uvr_vocals"),
        format!("users/{user_storage_dir}/applio/audios/uvr_instrumentals"),
        format!("users/{user_storage_dir}/applio/outputs"),
        format!("users/{user_storage_dir}/applio/datasets"),
        "public/applio_pretrained".to_string(),
        "public/uvr5_models".to_string(),
        "public/applio_plugins".to_string(),
    ] {
        crate::storage::ensure_safe_dir(storage_root, &relative).await?;
    }
    Ok(())
}

pub async fn get_applio_workspace(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<ApplioWorkspaceSnapshot>, Response> {
    let user = state.require_service(&headers, "applio").await?;
    ensure_applio_initialized(&state.storage_root, &user.storage_dir).await?;

    let runtime = crate::applio::runtime_snapshot(&state).await?;
    let models = crate::model_library::scan(&state.storage_root, &user.storage_dir).await;
    let (container_status_code, container_status_params) = crate::i18n::describe(&runtime.container_status);
    let (container_note_code, container_note_params) = crate::i18n::describe(&runtime.container_note);

    Ok(Json(ApplioWorkspaceSnapshot {
        occupied_by_email: runtime.occupied_by_email,
        gradio_running: runtime.gradio_running,
        gradio_url: "/applio/gradio/".to_string(),
        runtime_state: runtime.runtime_state.into(),
        runtime_id: runtime.runtime_id,
        container_status: crate::i18n::text(&container_status_code, &container_status_params),
        container_note: crate::i18n::text(&container_note_code, &container_note_params),
        container_status_code,
        container_status_params,
        container_note_code,
        container_note_params,
        models,
    }))
}
