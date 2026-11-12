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
    path::PathBuf,
    sync::Arc,
};
use tokio::{
    fs::File,
    io::AsyncWriteExt,
    process::Command,
    sync::broadcast,
};

use crate::{err_resp, now_unix, AppState, CHARSET_DIGITS_UPPER};

// ============================================================================
// 1. 好友一起看同步放映室 (Watch Party: 6位房间号 + 分享链接 + WebSocket 同步)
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
        format!("{} 的放映室", user.email)
    } else {
        req.title.trim().to_string()
    };

    let stream_url = if req.video_source_type == "drive" {
        format!(
            "/api/watch/rooms/{}/stream",
            room_code
        )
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
            text: format!("房间 #{} 已创建，复制房间号或分享链接即可邀请好友同步观看！", room_code),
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
        format!("创建了一起看放映室 #{} ({})", room_code, title),
    );

    Ok(Json(view))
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

/// 为房间内所有已登录好友代理流式播放房主选定的网盘视频（原生支持 HTTP Range 拖动进度条）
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
        "{}/api/drive/download?scope={}&path={}",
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
            continue; // 允许浏览器内联播放而非强制下载
        }
        if let Ok(hv) = axum::http::HeaderValue::from_bytes(v.as_bytes()) {
            builder = builder.header(k.as_str(), hv);
        }
    }
    builder = builder.header("Content-Type", "video/mp4");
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
            format!("正在【一起看放映室 #{}】与好友同步观影", code),
        );

        let mut rx = tx.subscribe();
        let (mut ws_sender, mut ws_receiver) = socket.split();

        // 发送初始房间状态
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
// 2. 全网音视频无损提取直存网盘 (Downloader: yt-dlp / FFmpeg / 直链流式落盘)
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
    pub format_mode: String, // "wav_applio" | "mp3_320k" | "flac" | "mp4_best"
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
        return Err(err_resp(StatusCode::BAD_REQUEST, "请输入以 http:// 或 https:// 开头的有效音视频或网页链接"));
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
        progress_msg: "已加入提取队列，正在解析媒体流...".to_string(),
        output_file: None,
        created_at: now_unix(),
    };

    state.extract_tasks.insert(task_id.clone(), initial_task.clone());
    state.record_activity(
        &user.email,
        "downloader",
        format!("正在提取全网音视频至个人网盘 ({})", target_folder),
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

        // 优先尝试调用 yt-dlp 提取 (支持 B站/YouTube/SoundCloud/抖音等上千站点)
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

        update_status("running", "正在通过 yt-dlp / 流媒体引擎提取并转码...".to_string(), None);

        let ytdlp_res = Command::new("yt-dlp").args(&ytdlp_args).output().await;
        if let Ok(out) = ytdlp_res {
            if out.status.success() {
                update_status(
                    "completed",
                    format!("提取成功！已自动存入你的网盘 [{}] 目录", target_folder),
                    Some(target_folder.clone()),
                );
                bg_state.record_activity(
                    &u_email,
                    "downloader",
                    format!("已完成音视频提取并存入 {}", target_folder),
                );
                return;
            }
        }

        // 回退方案：针对直链音视频 URL 使用 Rust 64KB 异步流直接高速落盘（无需外部依赖即可完成直链抓取）
        update_status("running", "正在使用内置流式引擎高速抓取媒体文件...".to_string(), None);
        match bg_state.http_client.get(&url).send().await {
            Ok(resp) if resp.status().is_success() => {
                let ext = match f_mode.as_str() {
                    "wav_applio" => "wav",
                    "mp3_320k" => "mp3",
                    "flac" => "flac",
                    _ => "mp4",
                };
                let filename = format!("media_{}.{}", now_unix(), ext);
                let full_path = dest_dir.join(&filename);
                if let Ok(mut file) = File::create(&full_path).await {
                    let mut stream = resp.bytes_stream();
                    let mut total_bytes = 0u64;
                    while let Some(Ok(chunk)) = stream.next().await {
                        let _ = file.write_all(&chunk).await;
                        total_bytes += chunk.len() as u64;
                    }
                    let _ = file.flush().await;
                    update_status(
                        "completed",
                        format!(
                            "抓取完成 ({:.2} MB) -> 已存入网盘 {}/{}",
                            total_bytes as f64 / (1024.0 * 1024.0),
                            target_folder,
                            filename
                        ),
                        Some(format!("{}/{}", target_folder, filename)),
                    );
                    bg_state.record_activity(
                        &u_email,
                        "downloader",
                        format!("已抓取媒体文件 {} 至个人网盘", filename),
                    );
                } else {
                    update_status("error", "创建网盘目标文件失败".to_string(), None);
                }
            }
            Ok(resp) => {
                update_status(
                    "error",
                    format!("目标链接返回状态码 {}（非直链网页请确保容器/宿主机已启用 open-service-downloader 或安装 yt-dlp）", resp.status()),
                    None,
                );
            }
            Err(e) => {
                update_status("error", format!("网络抓取失败: {e}"), None);
            }
        }
    });

    Ok(Json(initial_task))
}

// ============================================================================
// 3. 全能私享工具箱：网盘音视频转码 / 干音切片 / 人声伴奏混音合成器 (FFmpeg 工作台)
// ============================================================================

#[derive(Deserialize)]
pub struct MediaToolboxRequest {
    pub operation: String, // "convert" | "trim_for_applio" | "mix_vocal_inst"
    pub input_rel_path: String,
    #[serde(default)]
    pub second_input_rel_path: String, // 混音时的伴奏文件路径
    #[serde(default)]
    pub target_format: String,         // "wav" | "mp3" | "flac" | "mp4"
    #[serde(default)]
    pub start_time: String,            // 如 "00:00:10"
    #[serde(default)]
    pub end_time: String,              // 如 "00:01:30"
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
        return Err(err_resp(StatusCode::BAD_REQUEST, "请选择有效的网盘输入文件"));
    }
    let input_full = user_root.join(clean_in);
    if !input_full.exists() {
        return Err(err_resp(StatusCode::NOT_FOUND, "输入文件在你的网盘中不存在"));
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
                "wav" | "mp3" | "flac" | "mp4" | "aac" => req.target_format.as_str(),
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
            output_rel = format!("applio/outputs/{}_mixed_final.mp3", stem);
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
        _ => return Err(err_resp(StatusCode::BAD_REQUEST, "未知的媒体处理操作")),
    }

    if let Some(p) = output_full.parent() {
        let _ = tokio::fs::create_dir_all(p).await;
    }

    state.record_activity(
        &user.email,
        "toolbox",
        format!("正在使用工具箱执行音视频处理 ({})", req.operation),
    );

    match Command::new("ffmpeg").args(&ffmpeg_args).output().await {
        Ok(out) if out.status.success() => Ok(Json(serde_json::json!({
            "ok": true,
            "output_rel_path": output_rel,
            "message": format!("处理完成！文件已保存至你的个人网盘: {}", output_rel)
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
            "宿主机或容器尚未安装 ffmpeg 命令（Docker 部署时将自动内置）",
        )),
    }
}
