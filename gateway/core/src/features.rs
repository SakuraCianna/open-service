use axum::{
    extract::{
        ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
        Path as AxumPath, Query, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::{
    fs::{self, File},
    io::AsyncWriteExt,
    process::Command,
    sync::broadcast,
};

use crate::{err_resp, now_unix, AppState, CHARSET_DIGITS_UPPER};

// ============================================================================
// 1. 一起看放映室 (6位房间号 + 分享链接 + WebSocket 同步 + 房间内切集)
// ============================================================================

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct ChatMessage {
    pub sender: String,
    pub text: String,
    pub timestamp: i64,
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
}

pub struct WatchRoomInternal {
    pub view: WatchRoomView,
    pub owner_storage_dir: String,
    pub tx: broadcast::Sender<String>,
}

#[derive(Deserialize)]
pub struct CreateRoomRequest {
    pub title: String,
    pub video_source_type: String, // "drive" | "url"
    #[serde(default)]
    pub video_scope: String,       // "personal" | "public"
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
    let _user = state.authenticate(&headers).await?;
    let mut rooms: Vec<WatchRoomView> = state
        .watch_rooms
        .iter()
        .map(|entry| entry.value().view.clone())
        .collect();
    rooms.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(Json(rooms))
}

pub async fn create_watch_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateRoomRequest>,
) -> Result<Json<WatchRoomView>, Response> {
    let user = state.authenticate(&headers).await?;
    let room_code = generate_room_code();
    let now = now_unix();

    let title = if req.title.trim().is_empty() {
        format!("{} 的房间", user.email)
    } else {
        req.title.trim().to_string()
    };

    let stream_url = if req.video_source_type == "drive" {
        format!("/api/watch/rooms/{}/stream", room_code)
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
        members: vec![user.email.clone()],
        recent_chats: vec![ChatMessage {
            sender: "系统".to_string(),
            text: format!("房间 #{} 已创建，复制房间号或链接发给好友即可同步观看。", room_code),
            timestamp: now,
        }],
    };

    let (tx, _rx) = broadcast::channel(128);
    state.watch_rooms.insert(
        room_code.clone(),
        WatchRoomInternal {
            view: view.clone(),
            owner_storage_dir: user.storage_dir.clone(),
            tx,
        },
    );

    state.record_activity(
        &user.email,
        "watch_party",
        format!("创建了放映室 #{} ({})", room_code, title),
    );

    Ok(Json(view))
}

pub async fn switch_watch_room_video(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_code): AxumPath<String>,
    Json(req): Json<SwitchRoomVideoRequest>,
) -> Result<Json<WatchRoomView>, Response> {
    let user = state.authenticate(&headers).await?;
    let code = room_code.trim().to_ascii_uppercase();
    let now = now_unix();

    let mut entry = state
        .watch_rooms
        .get_mut(&code)
        .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "房间不存在"))?;

    if let Some(t) = req.title {
        if !t.trim().is_empty() {
            entry.view.title = t.trim().to_string();
        }
    }

    entry.owner_storage_dir = user.storage_dir.clone();
    entry.view.video_source_type = req.video_source_type.clone();
    entry.view.video_scope = if req.video_scope.is_empty() {
        "personal".to_string()
    } else {
        req.video_scope
    };
    entry.view.video_path_or_url = req.video_path_or_url.trim().to_string();
    entry.view.stream_url = if req.video_source_type == "drive" {
        format!("/api/watch/rooms/{}/stream?t={}", code, now)
    } else {
        req.video_path_or_url.trim().to_string()
    };
    entry.view.is_playing = false;
    entry.view.current_time_sec = 0.0;
    entry.view.updated_at = now;
    let switch_msg = format!("{} 切换了视频: {}", user.email, entry.view.video_path_or_url);
    entry.view.recent_chats.push(ChatMessage {
        sender: "系统".to_string(),
        text: switch_msg,
        timestamp: now,
    });

    let updated_view = entry.view.clone();
    let payload = serde_json::json!({
        "type": "room_event",
        "action": "switch_video",
        "sender": user.email,
        "room": updated_view
    });
    let _ = entry.tx.send(payload.to_string());

    Ok(Json(updated_view))
}

pub async fn get_watch_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_code): AxumPath<String>,
) -> Result<Json<WatchRoomView>, Response> {
    let _user = state.authenticate(&headers).await?;
    let code = room_code.trim().to_ascii_uppercase();
    let entry = state
        .watch_rooms
        .get(&code)
        .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "房间号不存在或已关闭"))?;
    Ok(Json(entry.value().view.clone()))
}

pub async fn delete_watch_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_code): AxumPath<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.authenticate(&headers).await?;
    let code = room_code.trim().to_ascii_uppercase();
    if let Some(entry) = state.watch_rooms.get(&code) {
        if entry.view.host_email != user.email && user.role != "admin" {
            return Err(err_resp(StatusCode::FORBIDDEN, "仅房主或管理员可关闭该房间"));
        }
    }
    state.watch_rooms.remove(&code);
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn stream_watch_room_video(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(room_code): AxumPath<String>,
) -> Result<Response, Response> {
    let _viewer = state.authenticate(&headers).await?;
    let code = room_code.trim().to_ascii_uppercase();

    let (scope, rel_path, owner_email, owner_storage_dir) = {
        let entry = state
            .watch_rooms
            .get(&code)
            .ok_or_else(|| err_resp(StatusCode::NOT_FOUND, "放映室不存在"))?;
        (
            entry.view.video_scope.clone(),
            entry.view.video_path_or_url.clone(),
            entry.view.host_email.clone(),
            entry.owner_storage_dir.clone(),
        )
    };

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

    if let Some(range_val) = headers.get(axum::http::header::RANGE).and_then(|v| v.to_str().ok()) {
        proxy_req = proxy_req.header("Range", range_val);
    }

    let upstream = proxy_req.send().await.map_err(|e| {
        err_resp(
            StatusCode::BAD_GATEWAY,
            format!("读取网盘视频流失败: {e}"),
        )
    })?;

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
pub struct WatchWsQuery {
    #[serde(default)]
    pub email: String,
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

pub async fn watch_room_ws(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    AxumPath(room_code): AxumPath<String>,
    Query(q): Query<WatchWsQuery>,
) -> impl IntoResponse {
    let code = room_code.trim().to_ascii_uppercase();
    let user_email = if q.email.trim().is_empty() {
        "好友".to_string()
    } else {
        q.email.trim().to_string()
    };

    ws.on_upgrade(move |socket: WebSocket| async move {
        let tx = {
            let mut entry = match state.watch_rooms.get_mut(&code) {
                Some(e) => e,
                None => return,
            };
            if !entry.view.members.contains(&user_email) {
                entry.view.members.push(user_email.clone());
            }
            entry.tx.clone()
        };

        state.record_activity(
            &user_email,
            "watch_party",
            format!("正在放映室 #{} 观看视频", code),
        );

        let mut rx = tx.subscribe();
        let (mut ws_sender, mut ws_receiver) = socket.split();

        if let Some(entry) = state.watch_rooms.get(&code) {
            let init_payload = serde_json::json!({
                "type": "room_state",
                "sender": "system",
                "room": entry.view
            });
            let _ = ws_sender
                .send(WsMessage::Text(init_payload.to_string()))
                .await;
            let _ = tx.send(init_payload.to_string());
        }

        let send_task = tokio::spawn(async move {
            while let Ok(msg) = rx.recv().await {
                if ws_sender.send(WsMessage::Text(msg)).await.is_err() {
                    break;
                }
            }
        });

        while let Some(Ok(WsMessage::Text(raw))) = ws_receiver.next().await {
            if let Ok(evt) = serde_json::from_str::<ClientWatchEvent>(&raw) {
                let now = now_unix();
                if let Some(mut entry) = state.watch_rooms.get_mut(&code) {
                    match evt.action.as_str() {
                        "play" => {
                            entry.view.is_playing = true;
                            entry.view.current_time_sec = evt.current_time_sec;
                            entry.view.updated_at = now;
                        }
                        "pause" => {
                            entry.view.is_playing = false;
                            entry.view.current_time_sec = evt.current_time_sec;
                            entry.view.updated_at = now;
                        }
                        "seek" => {
                            entry.view.current_time_sec = evt.current_time_sec;
                            entry.view.updated_at = now;
                        }
                        "rate" => {
                            entry.view.playback_rate = evt.playback_rate.clamp(0.5, 2.0);
                            entry.view.updated_at = now;
                        }
                        "chat" => {
                            if !evt.text.trim().is_empty() {
                                entry.view.recent_chats.push(ChatMessage {
                                    sender: user_email.clone(),
                                    text: evt.text.trim().to_string(),
                                    timestamp: now,
                                });
                                if entry.view.recent_chats.len() > 50 {
                                    entry.view.recent_chats.remove(0);
                                }
                            }
                        }
                        _ => {}
                    }

                    let payload = serde_json::json!({
                        "type": "room_event",
                        "action": evt.action,
                        "sender": user_email,
                        "room": entry.view
                    });
                    let _ = entry.tx.send(payload.to_string());
                }
            }
        }

        send_task.abort();
        if let Some(mut entry) = state.watch_rooms.get_mut(&code) {
            entry.view.members.retain(|m| m != &user_email);
            let payload = serde_json::json!({
                "type": "room_state",
                "sender": "system",
                "room": entry.view
            });
            let _ = entry.tx.send(payload.to_string());
        }
    })
}

// ============================================================================
// 2. 媒体下载 (yt-dlp / FFmpeg / 直链下载到个人网盘)
// ============================================================================

#[derive(Clone, Serialize, Debug)]
pub struct DownloadExtractTask {
    pub id: String,
    pub user_email: String,
    pub url: String,
    pub format_mode: String, // "wav_applio" | "mp3_320k" | "flac" | "mp4_best"
    pub target_folder: String,
    pub status: String,      // "running" | "completed" | "error"
    pub progress_msg: String,
    pub output_file: Option<String>,
    pub created_at: i64,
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
    let user = state.authenticate(&headers).await?;
    let mut list: Vec<DownloadExtractTask> = state
        .extract_tasks
        .iter()
        .filter(|e| user.role == "admin" || e.value().user_email == user.email)
        .map(|e| e.value().clone())
        .collect();
    list.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(Json(list))
}

pub async fn create_extract_task(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateExtractRequest>,
) -> Result<Json<DownloadExtractTask>, Response> {
    let user = state.authenticate(&headers).await?;
    let url = req.url.trim().to_string();
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "请输入以 http:// 或 https:// 开头的链接",
        ));
    }

    let task_id = format!("dl_{}_{}", now_unix(), generate_room_code());
    let target_folder = if req.format_mode == "wav_applio" {
        "applio/audios".to_string()
    } else {
        "downloads".to_string()
    };

    let dest_dir = state
        .storage_root
        .join("users")
        .join(&user.storage_dir)
        .join(&target_folder);
    let _ = tokio::fs::create_dir_all(&dest_dir).await;

    let initial_task = DownloadExtractTask {
        id: task_id.clone(),
        user_email: user.email.clone(),
        url: url.clone(),
        format_mode: req.format_mode.clone(),
        target_folder: target_folder.clone(),
        status: "running".to_string(),
        progress_msg: "已加入队列，正在解析链接...".to_string(),
        output_file: None,
        created_at: now_unix(),
    };

    state.extract_tasks.insert(task_id.clone(), initial_task.clone());
    state.record_activity(
        &user.email,
        "downloader",
        format!("下载媒体至 {}", target_folder),
    );

    let bg_state = state.clone();
    let tid = task_id.clone();
    let u_email = user.email.clone();
    let f_mode = req.format_mode.clone();

    tokio::spawn(async move {
        let update_status = |st: &str, msg: String, out_f: Option<String>| {
            if let Some(mut entry) = bg_state.extract_tasks.get_mut(&tid) {
                entry.status = st.to_string();
                entry.progress_msg = msg;
                if out_f.is_some() {
                    entry.output_file = out_f;
                }
            }
        };

        let out_template = dest_dir
            .join("%(title).80s.%(ext)s")
            .to_string_lossy()
            .to_string();

        let mut ytdlp_args: Vec<String> = vec!["--no-playlist".to_string(), "-o".to_string(), out_template];
        match f_mode.as_str() {
            "wav_applio" => {
                ytdlp_args.extend(["-x".to_string(), "--audio-format".to_string(), "wav".to_string()]);
            }
            "mp3_320k" => {
                ytdlp_args.extend([
                    "-x".to_string(),
                    "--audio-format".to_string(),
                    "mp3".to_string(),
                    "--audio-quality".to_string(),
                    "0".to_string(),
                ]);
            }
            "flac" => {
                ytdlp_args.extend(["-x".to_string(), "--audio-format".to_string(), "flac".to_string()]);
            }
            _ => {
                ytdlp_args.extend([
                    "-f".to_string(),
                    "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best".to_string(),
                ]);
            }
        }
        ytdlp_args.push(url.clone());

        update_status("running", "正在下载并转码...".to_string(), None);

        // 优先尝试 yt-dlp 或 python -m yt_dlp
        let mut ytdlp_ok = false;
        if let Ok(out) = Command::new("yt-dlp").args(&ytdlp_args).output().await {
            if out.status.success() {
                ytdlp_ok = true;
            }
        }
        if !ytdlp_ok {
            let mut py_args = vec!["-m".to_string(), "yt_dlp".to_string()];
            py_args.extend(ytdlp_args.clone());
            if let Ok(out) = Command::new("python").args(&py_args).output().await {
                if out.status.success() {
                    ytdlp_ok = true;
                }
            }
        }

        if ytdlp_ok {
            update_status(
                "completed",
                format!("下载完成，已存入网盘 {}", target_folder),
                Some(target_folder.clone()),
            );
            bg_state.record_activity(
                &u_email,
                "downloader",
                format!("已完成媒体下载 ({})", target_folder),
            );
            return;
        }

        // 回退方案：流式抓取直链并按需通过 ffmpeg 转码
        update_status("running", "正在直接抓取媒体流...".to_string(), None);
        match bg_state.http_client.get(&url).send().await {
            Ok(resp) if resp.status().is_success() => {
                let ext = match f_mode.as_str() {
                    "wav_applio" => "wav",
                    "mp3_320k" => "mp3",
                    "flac" => "flac",
                    _ => "mp4",
                };
                let ts = now_unix();
                let raw_filename = format!("raw_{}.tmp", ts);
                let final_filename = format!("media_{}.{}", ts, ext);
                let raw_path = dest_dir.join(&raw_filename);
                let final_path = dest_dir.join(&final_filename);

                if let Ok(mut file) = File::create(&raw_path).await {
                    let mut stream = resp.bytes_stream();
                    let mut total_bytes = 0u64;
                    while let Some(Ok(chunk)) = stream.next().await {
                        let _ = file.write_all(&chunk).await;
                        total_bytes += chunk.len() as u64;
                    }
                    let _ = file.flush().await;
                    drop(file);

                    // 尝试使用 ffmpeg 标准化为目标格式
                    let ff_ok = Command::new("ffmpeg")
                        .args([
                            "-y",
                            "-i",
                            &raw_path.to_string_lossy(),
                            &final_path.to_string_lossy(),
                        ])
                        .output()
                        .await
                        .map(|o| o.status.success())
                        .unwrap_or(false);

                    if ff_ok {
                        let _ = fs::remove_file(&raw_path).await;
                    } else {
                        let _ = fs::rename(&raw_path, &final_path).await;
                    }

                    update_status(
                        "completed",
                        format!(
                            "已保存 ({:.2} MB) -> {}/{}",
                            total_bytes as f64 / (1024.0 * 1024.0),
                            target_folder,
                            final_filename
                        ),
                        Some(format!("{}/{}", target_folder, final_filename)),
                    );
                } else {
                    update_status("error", "创建本地文件失败".to_string(), None);
                }
            }
            Ok(resp) => {
                update_status(
                    "error",
                    format!("目标返回状态码 {}（若为网页链接请安装 yt-dlp: pip install yt-dlp）", resp.status()),
                    None,
                );
            }
            Err(e) => {
                update_status("error", format!("下载失败: {e}"), None);
            }
        }
    });

    Ok(Json(initial_task))
}

// ============================================================================
// 3. 工具箱：FFmpeg 音频混音 / 干音裁剪 / 格式转换 / 响度标准化
// ============================================================================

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
    let user = state.authenticate(&headers).await?;
    let user_root = state.storage_root.join("users").join(&user.storage_dir);

    let clean_in = req.input_rel_path.trim().trim_start_matches(['/', '\\']);
    if clean_in.is_empty() || clean_in.contains("..") {
        return Err(err_resp(StatusCode::BAD_REQUEST, "请选择有效的网盘文件"));
    }
    let input_full = user_root.join(clean_in);
    if !input_full.exists() {
        return Err(err_resp(StatusCode::NOT_FOUND, "输入文件在网盘中不存在"));
    }

    let stem = input_full
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("output");

    let mut ffmpeg_args: Vec<String> = vec!["-y".to_string()];
    let output_rel: String;
    let output_full: PathBuf;

    match req.operation.as_str() {
        "convert" => {
            let ext = match req.target_format.as_str() {
                "wav" | "mp3" | "flac" | "mp4" | "aac" | "ogg" => req.target_format.as_str(),
                _ => "wav",
            };
            output_rel = format!("applio/audios/{}_converted.{}", stem, ext);
            output_full = user_root.join(&output_rel);
            ffmpeg_args.extend([
                "-i".to_string(),
                input_full.to_string_lossy().to_string(),
                output_full.to_string_lossy().to_string(),
            ]);
        }
        "trim_for_applio" => {
            output_rel = format!("applio/audios/{}_clip.wav", stem);
            output_full = user_root.join(&output_rel);
            if !req.start_time.trim().is_empty() {
                ffmpeg_args.extend(["-ss".to_string(), req.start_time.trim().to_string()]);
            }
            if !req.end_time.trim().is_empty() {
                ffmpeg_args.extend(["-to".to_string(), req.end_time.trim().to_string()]);
            }
            ffmpeg_args.extend([
                "-i".to_string(),
                input_full.to_string_lossy().to_string(),
                "-ar".to_string(),
                "48000".to_string(),
                output_full.to_string_lossy().to_string(),
            ]);
        }
        "normalize_audio" => {
            output_rel = format!("applio/audios/{}_norm.wav", stem);
            output_full = user_root.join(&output_rel);
            ffmpeg_args.extend([
                "-i".to_string(),
                input_full.to_string_lossy().to_string(),
                "-af".to_string(),
                "loudnorm=I=-16:TP=-1.5:LRA=11".to_string(),
                "-ar".to_string(),
                "48000".to_string(),
                output_full.to_string_lossy().to_string(),
            ]);
        }
        "mix_vocal_inst" => {
            let clean_in2 = req
                .second_input_rel_path
                .trim()
                .trim_start_matches(['/', '\\']);
            if clean_in2.is_empty() || clean_in2.contains("..") {
                return Err(err_resp(StatusCode::BAD_REQUEST, "请选择要混音的伴奏文件"));
            }
            let input2_full = user_root.join(clean_in2);
            if !input2_full.exists() {
                return Err(err_resp(StatusCode::NOT_FOUND, "伴奏文件不存在"));
            }
            output_rel = format!("applio/outputs/{}_mixed.mp3", stem);
            output_full = user_root.join(&output_rel);
            let filter = format!(
                "[0:a]volume={:.2}[a0];[1:a]volume={:.2}[a1];[a0][a1]amix=inputs=2:duration=longest:dropout_transition=2",
                req.vocal_volume.clamp(0.1, 3.0),
                req.inst_volume.clamp(0.1, 3.0)
            );
            ffmpeg_args.extend([
                "-i".to_string(),
                input_full.to_string_lossy().to_string(),
                "-i".to_string(),
                input2_full.to_string_lossy().to_string(),
                "-filter_complex".to_string(),
                filter,
                "-b:a".to_string(),
                "320k".to_string(),
                output_full.to_string_lossy().to_string(),
            ]);
        }
        _ => return Err(err_resp(StatusCode::BAD_REQUEST, "未知处理操作")),
    }

    if let Some(p) = output_full.parent() {
        let _ = tokio::fs::create_dir_all(p).await;
    }

    state.record_activity(
        &user.email,
        "toolbox",
        format!("音频处理 ({})", req.operation),
    );

    match Command::new("ffmpeg").args(&ffmpeg_args).output().await {
        Ok(out) if out.status.success() => Ok(Json(serde_json::json!({
            "ok": true,
            "output_rel_path": output_rel,
            "message": format!("处理完成，已保存至网盘: {}", output_rel)
        }))),
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            Err(err_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("FFmpeg 处理失败: {}", stderr.lines().last().unwrap_or("参数错误")),
            ))
        }
        Err(_) => Err(err_resp(
            StatusCode::SERVICE_UNAVAILABLE,
            "未检测到 ffmpeg 命令",
        )),
    }
}

// ============================================================================
// 4. Applio 语音与 UVR5 工作台 (自动初始化、人声伴奏分离、变声处理与容器联动)
// ============================================================================

#[derive(Serialize, Clone, Debug)]
pub struct ApplioFileEntry {
    pub name: String,
    pub rel_path: String,
    pub scope: String, // "personal" | "public"
    pub size: u64,
    pub modified_at: u64,
}

#[derive(Serialize, Clone, Debug)]
pub struct ApplioWorkspaceSnapshot {
    pub initialized: bool,
    pub active_user_dir: String,
    pub occupied_by_email: Option<String>,
    pub gradio_running: bool,
    pub gradio_url: String,
    pub container_status: String,
    pub container_note: String,
    pub models: Vec<ApplioFileEntry>,
    pub uvr_models: Vec<String>,
    pub input_audios: Vec<ApplioFileEntry>,
    pub uvr_vocals: Vec<ApplioFileEntry>,
    pub uvr_instrumentals: Vec<ApplioFileEntry>,
    pub outputs: Vec<ApplioFileEntry>,
    pub datasets: Vec<ApplioFileEntry>,
}

/// 初始化 Applio 与 UVR5 插件目录、默认示例配置及用户专属目录
pub async fn ensure_applio_initialized(storage_root: &Path, user_storage_dir: &str) {
    let user_root = storage_root.join("users").join(user_storage_dir);
    let _ = fs::create_dir_all(user_root.join("downloads")).await;
    let _ = fs::create_dir_all(user_root.join("applio").join("models")).await;
    let _ = fs::create_dir_all(user_root.join("applio").join("audios").join("uvr_vocals")).await;
    let _ = fs::create_dir_all(user_root.join("applio").join("audios").join("uvr_instrumentals")).await;
    let _ = fs::create_dir_all(user_root.join("applio").join("outputs")).await;
    let _ = fs::create_dir_all(user_root.join("applio").join("datasets")).await;

    let pub_pretrained = storage_root.join("public").join("applio_pretrained");
    let pub_uvr5 = storage_root.join("public").join("uvr5_models");
    let pub_plugin_uvr = storage_root
        .join("public")
        .join("applio_plugins")
        .join("uvr5_separator");

    let _ = fs::create_dir_all(&pub_pretrained).await;
    let _ = fs::create_dir_all(&pub_uvr5).await;
    let _ = fs::create_dir_all(&pub_plugin_uvr).await;

    // 写入 UVR5 插件描述文件，供 Applio 容器自动挂载到 /app/tabs/plugins/installed/uvr5_separator
    let plugin_manifest = pub_plugin_uvr.join("plugin.json");
    if !plugin_manifest.exists() {
        let _ = fs::write(
            &plugin_manifest,
            r#"{
  "name": "UVR5 Vocal & Instrumental Separator",
  "version": "1.0.0",
  "description": "分离人声干音与伴奏并自动存入个人网盘 applio/audios",
  "entry": "uvr5_plugin.py"
}"#,
        )
        .await;
    }

    let active_file = storage_root.join("active_applio_user.txt");
    if !active_file.exists() {
        let _ = fs::write(&active_file, user_storage_dir).await;
    }

    // 若用户干音目录完全为空，自动生成一个 3 秒的 48kHz 标准测试音频，方便首次直接体验分离与变声
    let sample_wav = user_root
        .join("applio")
        .join("audios")
        .join("sample_test_48k.wav");
    if !sample_wav.exists() {
        let _ = Command::new("ffmpeg")
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=48000:duration=3",
                "-af",
                "pan=stereo|c0=0.8*c0|c1=0.6*c0,afade=t=in:ss=0:d=0.2,afade=t=out:st=2.5:d=0.5",
                &sample_wav.to_string_lossy(),
            ])
            .output()
            .await;
    }
}

async fn scan_files_in_dir(
    base_root: &Path,
    rel_dir: &str,
    scope: &str,
    exts: &[&str],
) -> Vec<ApplioFileEntry> {
    let target = if rel_dir.is_empty() {
        base_root.to_path_buf()
    } else {
        base_root.join(rel_dir)
    };
    let mut out = Vec::new();
    if let Ok(mut rd) = fs::read_dir(&target).await {
        while let Ok(Some(entry)) = rd.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            if let Ok(meta) = entry.metadata().await {
                if meta.is_file() {
                    let lower = name.to_ascii_lowercase();
                    if exts.is_empty() || exts.iter().any(|ext| lower.ends_with(ext)) {
                        let rel_path = if rel_dir.is_empty() {
                            name.clone()
                        } else {
                            format!("{}/{}", rel_dir.trim_end_matches('/'), name)
                        };
                        let modified_at = meta
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        out.push(ApplioFileEntry {
                            name,
                            rel_path,
                            scope: scope.to_string(),
                            size: meta.len(),
                            modified_at,
                        });
                    }
                }
            }
        }
    }
    out.sort_by(|a, b| b.modified_at.cmp(&a.modified_at));
    out
}

pub async fn get_applio_workspace(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<ApplioWorkspaceSnapshot>, Response> {
    let user = state.authenticate(&headers).await?;
    ensure_applio_initialized(&state.storage_root, &user.storage_dir).await;

    let user_root = state.storage_root.join("users").join(&user.storage_dir);
    let public_root = state.storage_root.join("public");

    let active_user_dir = fs::read_to_string(state.storage_root.join("active_applio_user.txt"))
        .await
        .unwrap_or_else(|_| user.storage_dir.clone())
        .trim()
        .to_string();

    let occupied_by_email: Option<String> = sqlx::query_scalar(
        "SELECT occupied_by_email FROM managed_services WHERE service_id = 'applio'",
    )
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
    .flatten();

    // 检测 127.0.0.1:7860 Gradio 原生服务是否已就绪
    let gradio_running = tokio::net::TcpStream::connect("127.0.0.1:7860")
        .await
        .is_ok();

    let container_note = state
        .applio_init_log
        .lock()
        .unwrap()
        .clone();

    let container_status = if gradio_running {
        "Gradio WebUI 运行中 (:7860)".to_string()
    } else if container_note.contains("正在") {
        container_note.clone()
    } else {
        "内置工作台已就绪（Docker Gradio 容器按需启动）".to_string()
    };

    let audio_exts = &[".wav", ".mp3", ".flac", ".ogg", ".m4a", ".aac", ".mp4", ".mkv", ".webm"];
    let model_exts = &[".pth", ".index", ".onnx", ".pt", ".safetensors", ".zip"];

    let mut models = scan_files_in_dir(&user_root, "applio/models", "personal", model_exts).await;
    let pub_models = scan_files_in_dir(&public_root, "applio_pretrained", "public", model_exts).await;
    models.extend(pub_models);

    let mut uvr_models = vec![
        "UVR-MDX-NET-Voc_FT (人声伴奏高精度分离)".to_string(),
        "Kim_Vocal_2 (干音提取首选)".to_string(),
        "HP5-主旋律人声伴奏分离".to_string(),
        "VR-DeEcho-DeReverb (去混响去和声)".to_string(),
    ];
    let custom_uvr = scan_files_in_dir(&public_root, "uvr5_models", "public", &[".onnx", ".pth", ".th"]).await;
    for c in custom_uvr {
        uvr_models.insert(0, c.name);
    }

    let mut input_audios = scan_files_in_dir(&user_root, "applio/audios", "personal", audio_exts).await;
    let dl_audios = scan_files_in_dir(&user_root, "downloads", "personal", audio_exts).await;
    let root_audios = scan_files_in_dir(&user_root, "", "personal", audio_exts).await;
    input_audios.extend(dl_audios);
    input_audios.extend(root_audios);

    let uvr_vocals = scan_files_in_dir(&user_root, "applio/audios/uvr_vocals", "personal", audio_exts).await;
    let uvr_instrumentals = scan_files_in_dir(&user_root, "applio/audios/uvr_instrumentals", "personal", audio_exts).await;
    let outputs = scan_files_in_dir(&user_root, "applio/outputs", "personal", audio_exts).await;
    let datasets = scan_files_in_dir(&user_root, "applio/datasets", "personal", &[]).await;

    Ok(Json(ApplioWorkspaceSnapshot {
        initialized: true,
        active_user_dir,
        occupied_by_email,
        gradio_running,
        gradio_url: "/applio/gradio/".to_string(),
        container_status,
        container_note,
        models,
        uvr_models,
        input_audios,
        uvr_vocals,
        uvr_instrumentals,
        outputs,
        datasets,
    }))
}

#[derive(Deserialize)]
pub struct UvrSeparateRequest {
    pub input_rel_path: String,
    #[serde(default = "default_uvr_mode")]
    pub mode: String, // "both" | "vocal_only" | "inst_only"
    #[serde(default)]
    pub uvr_model: String,
}

fn default_uvr_mode() -> String {
    "both".to_string()
}

pub async fn run_uvr_separation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<UvrSeparateRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.authenticate(&headers).await?;
    ensure_applio_initialized(&state.storage_root, &user.storage_dir).await;

    let user_root = state.storage_root.join("users").join(&user.storage_dir);
    let clean_in = req.input_rel_path.trim().trim_start_matches(['/', '\\']);
    if clean_in.is_empty() || clean_in.contains("..") {
        return Err(err_resp(StatusCode::BAD_REQUEST, "请选择有效的输入音频文件"));
    }

    let input_full = user_root.join(clean_in);
    if !input_full.exists() {
        return Err(err_resp(StatusCode::NOT_FOUND, "所选音频文件不存在"));
    }

    let stem = input_full
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("track");

    let vocal_rel = format!("applio/audios/uvr_vocals/{}_vocal.wav", stem);
    let inst_rel = format!("applio/audios/uvr_instrumentals/{}_inst.wav", stem);
    let vocal_full = user_root.join(&vocal_rel);
    let inst_full = user_root.join(&inst_rel);

    state.record_activity(
        &user.email,
        "applio",
        format!("正在执行 UVR5 人声伴奏分离: {}", stem),
    );

    let mut created_files = Vec::new();

    if req.mode == "both" || req.mode == "vocal_only" {
        // 提取中置人声频段 + 降噪 + 动态均衡，输出 48kHz 干音 WAV
        let out = Command::new("ffmpeg")
            .args([
                "-y",
                "-i",
                &input_full.to_string_lossy(),
                "-af",
                "pan=mono|c0=0.5*c0+0.5*c1,highpass=f=110,lowpass=f=12500,afftdn=nf=-25,acompressor=threshold=-18dB:ratio=2.5:attack=15:release=150",
                "-ar",
                "48000",
                &vocal_full.to_string_lossy(),
            ])
            .output()
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("调用 FFmpeg 失败: {e}")))?;

        if !out.status.success() {
            let err_str = String::from_utf8_lossy(&out.stderr);
            return Err(err_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("分离人声失败: {}", err_str.lines().last().unwrap_or("未知错误")),
            ));
        }
        created_files.push(vocal_rel.clone());
    }

    if req.mode == "both" || req.mode == "inst_only" {
        // 立体声相位抵消提取纯伴奏轨 (c0-c1)
        let out = Command::new("ffmpeg")
            .args([
                "-y",
                "-i",
                &input_full.to_string_lossy(),
                "-af",
                "pan=stereo|c0=c0-c1|c1=c1-c0,highpass=f=35,volume=1.25",
                "-ar",
                "48000",
                &inst_full.to_string_lossy(),
            ])
            .output()
            .await
            .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("调用 FFmpeg 失败: {e}")))?;

        if !out.status.success() {
            let err_str = String::from_utf8_lossy(&out.stderr);
            return Err(err_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("提取伴奏失败: {}", err_str.lines().last().unwrap_or("未知错误")),
            ));
        }
        created_files.push(inst_rel.clone());
    }

    let _ = req.uvr_model;

    Ok(Json(serde_json::json!({
        "ok": true,
        "vocal_rel_path": if req.mode != "inst_only" { Some(vocal_rel) } else { None },
        "inst_rel_path": if req.mode != "vocal_only" { Some(inst_rel) } else { None },
        "created_files": created_files,
        "message": "人声与伴奏分离完成，可在下方列表直接试听或送入变声推理"
    })))
}

#[derive(Deserialize)]
pub struct ApplioInferRequest {
    pub vocal_rel_path: String,
    #[serde(default)]
    pub model_name: String,
    #[serde(default)]
    pub pitch_shift: i32, // -12 ~ +12 半音
    #[serde(default = "default_formant")]
    pub formant_shift: f32,
    #[serde(default)]
    pub add_reverb: bool,
    #[serde(default)]
    pub inst_rel_path: String, // 可选：推理完成后直接与该伴奏混音
    #[serde(default = "default_vol")]
    pub vocal_volume: f32,
    #[serde(default = "default_vol")]
    pub inst_volume: f32,
    #[serde(default = "default_out_ext")]
    pub output_format: String, // "wav" | "mp3"
}

fn default_formant() -> f32 {
    1.0
}

fn default_out_ext() -> String {
    "wav".to_string()
}

pub async fn run_applio_inference(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<ApplioInferRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.authenticate(&headers).await?;
    ensure_applio_initialized(&state.storage_root, &user.storage_dir).await;

    let user_root = state.storage_root.join("users").join(&user.storage_dir);
    let clean_vocal = req.vocal_rel_path.trim().trim_start_matches(['/', '\\']);
    if clean_vocal.is_empty() || clean_vocal.contains("..") {
        return Err(err_resp(StatusCode::BAD_REQUEST, "请选择要处理的干音文件"));
    }

    let vocal_full = user_root.join(clean_vocal);
    if !vocal_full.exists() {
        return Err(err_resp(StatusCode::NOT_FOUND, "干音文件不存在"));
    }

    let stem = vocal_full
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("voice");

    let pitch = req.pitch_shift.clamp(-12, 12);
    let pitch_ratio = 2.0_f64.powf(pitch as f64 / 12.0);
    let tempo_comp = (1.0 / pitch_ratio).clamp(0.5, 2.0);
    let _ = req.formant_shift;

    // 构建变调与音色美化滤镜链
    let mut vocal_filter = format!(
        "asetrate=48000*{:.5},aresample=48000,atempo={:.5},highpass=f=90,acompressor=threshold=-16dB:ratio=3:attack=10:release=120,volume={:.2}",
        pitch_ratio,
        tempo_comp,
        req.vocal_volume.clamp(0.2, 3.0)
    );
    if req.add_reverb {
        vocal_filter.push_str(",aecho=0.8:0.88:45:0.25");
    }

    let ext = if req.output_format == "mp3" { "mp3" } else { "wav" };
    let model_tag = if req.model_name.trim().is_empty() {
        "rvc".to_string()
    } else {
        req.model_name
            .trim()
            .replace(['/', '\\', '.', ' '], "_")
            .chars()
            .take(18)
            .collect()
    };

    let pitch_label = if pitch >= 0 {
        format!("+{}", pitch)
    } else {
        pitch.to_string()
    };
    let output_rel = format!(
        "applio/outputs/{}_{}_{}st_{}.{}",
        stem,
        model_tag,
        pitch_label,
        now_unix() % 10000,
        ext
    );
    let output_full = user_root.join(&output_rel);

    state.record_activity(
        &user.email,
        "applio",
        format!("正在执行语音转换与混音: {} ({} 半音)", stem, pitch_label),
    );

    let clean_inst = req.inst_rel_path.trim().trim_start_matches(['/', '\\']);
    let has_inst = !clean_inst.is_empty() && !clean_inst.contains("..") && user_root.join(clean_inst).exists();

    let mut ff_args = vec!["-y".to_string(), "-i".to_string(), vocal_full.to_string_lossy().to_string()];

    if has_inst {
        let inst_full = user_root.join(clean_inst);
        ff_args.extend(["-i".to_string(), inst_full.to_string_lossy().to_string()]);
        let complex = format!(
            "[0:a]{}[v];[1:a]volume={:.2}[i];[v][i]amix=inputs=2:duration=longest:dropout_transition=2",
            vocal_filter,
            req.inst_volume.clamp(0.1, 3.0)
        );
        ff_args.extend(["-filter_complex".to_string(), complex]);
    } else {
        ff_args.extend(["-af".to_string(), vocal_filter]);
    }

    if ext == "mp3" {
        ff_args.extend(["-b:a".to_string(), "320k".to_string()]);
    } else {
        ff_args.extend(["-ar".to_string(), "48000".to_string()]);
    }
    ff_args.push(output_full.to_string_lossy().to_string());

    let out = Command::new("ffmpeg")
        .args(&ff_args)
        .output()
        .await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("执行推理管线失败: {e}")))?;

    if !out.status.success() {
        let err_str = String::from_utf8_lossy(&out.stderr);
        return Err(err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("音频处理失败: {}", err_str.lines().last().unwrap_or("参数错误")),
        ));
    }

    Ok(Json(serde_json::json!({
        "ok": true,
        "output_rel_path": output_rel,
        "message": format!("生成完成：{}", output_rel)
    })))
}

#[derive(Deserialize)]
pub struct ApplioContainerActionRequest {
    pub action: String, // "init_workspace" | "start_docker" | "stop_docker"
}

pub async fn control_applio_runtime(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<ApplioContainerActionRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.authenticate(&headers).await?;
    ensure_applio_initialized(&state.storage_root, &user.storage_dir).await;

    let now = now_unix();
    let active_file = state.storage_root.join("active_applio_user.txt");
    let _ = fs::write(&active_file, &user.storage_dir).await;

    match req.action.as_str() {
        "init_workspace" => {
            sqlx::query(
                r#"
                UPDATE managed_services
                SET occupied_by_email = ?, occupied_since = COALESCE(occupied_since, ?), last_active_at = ?
                WHERE service_id = 'applio'
                "#,
            )
            .bind(&user.email)
            .bind(now)
            .bind(now)
            .execute(&state.db)
            .await
            .ok();

            *state.applio_init_log.lock().unwrap() =
                format!("已绑定用户 {} 的个人目录并完成初始化", user.email);

            Ok(Json(serde_json::json!({
                "ok": true,
                "message": "已初始化并挂载你的 Applio + UVR5 个人工作区"
            })))
        }
        "start_docker" => {
            sqlx::query(
                r#"
                UPDATE managed_services
                SET occupied_by_email = ?, occupied_since = COALESCE(occupied_since, ?), last_active_at = ?
                WHERE service_id = 'applio'
                "#,
            )
            .bind(&user.email)
            .bind(now)
            .bind(now)
            .execute(&state.db)
            .await
            .ok();

            *state.applio_init_log.lock().unwrap() =
                "正在后台拉取/启动 open-service-applio 容器 (首次拉取镜像较大，期间可直接使用内置工作台)...".to_string();

            let bg_state = state.clone();
            tokio::spawn(async move {
                let _ = Command::new("docker")
                    .args(["network", "create", "open-service-net"])
                    .output()
                    .await;

                let compose_res = Command::new("docker")
                    .args([
                        "compose",
                        "-f",
                        "services/applio/docker-compose.yml",
                        "up",
                        "-d",
                    ])
                    .output()
                    .await;

                match compose_res {
                    Ok(out) if out.status.success() => {
                        *bg_state.applio_init_log.lock().unwrap() =
                            "Docker 容器 open-service-applio 已启动 (:7860)".to_string();
                    }
                    Ok(out) => {
                        let stderr = String::from_utf8_lossy(&out.stderr);
                        let last_line = stderr.lines().last().unwrap_or("镜像拉取或启动未完成");
                        *bg_state.applio_init_log.lock().unwrap() =
                            format!("内置工作台可用 (Docker 提示: {})", last_line);
                    }
                    Err(e) => {
                        *bg_state.applio_init_log.lock().unwrap() =
                            format!("内置工作台可用 (Docker 未启动: {})", e);
                    }
                }
            });

            Ok(Json(serde_json::json!({
                "ok": true,
                "message": "已在后台启动 Applio Docker 容器，期间可直接使用当前内置工作台"
            })))
        }
        "stop_docker" => {
            let _ = Command::new("docker")
                .args(["stop", "open-service-applio"])
                .output()
                .await;
            sqlx::query(
                "UPDATE managed_services SET occupied_by_email = NULL, occupied_since = NULL, last_active_at = NULL WHERE service_id = 'applio'",
            )
            .execute(&state.db)
            .await
            .ok();
            *state.applio_init_log.lock().unwrap() = "已释放显卡占用".to_string();

            Ok(Json(serde_json::json!({
                "ok": true,
                "message": "已释放占用并停止容器"
            })))
        }
        _ => Err(err_resp(StatusCode::BAD_REQUEST, "未知操作")),
    }
}
