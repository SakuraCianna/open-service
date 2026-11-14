use std::{sync::Arc, time::Duration};

use axum::{
    extract::{Path as AxumPath, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::{require_room_control, require_room_member, room_snapshot, room_view_for, urlencoding_simple, WatchRoomView};
use crate::{AppState, SessionUser};

const MAX_SUBTITLE_BYTES: usize = 2 * 1024 * 1024;

fn error(status: StatusCode, code: &str) -> Response {
    crate::i18n::error_code(status, code, json!({}))
}

#[derive(Clone)]
struct MediaContext {
    code: String,
    revision: u64,
    source_type: String,
    scope: String,
    video: String,
    owner_email: String,
    storage_dir: String,
}

async fn media_context(state: &AppState, headers: &HeaderMap, code: &str) -> Result<(SessionUser, MediaContext), Response> {
    let user = state.require_service(headers, "watch_party").await?;
    let code = code.trim().to_ascii_uppercase();
    let context = {
        let room = state.watch_rooms.get(&code)
            .ok_or_else(|| crate::err_resp(StatusCode::NOT_FOUND, "放映室不存在"))?;
        require_room_member(&room, user.id)?;
        MediaContext {
            code, revision: room.view.media_revision, source_type: room.view.video_source_type.clone(),
            scope: room.view.video_scope.clone(), video: room.view.video_path_or_url.clone(),
            owner_email: room.source_owner_email.clone(), storage_dir: room.owner_storage_dir.clone(),
        }
    };
    let active: Option<i64> = sqlx::query_scalar("SELECT id FROM users WHERE email=? AND storage_dir=? AND is_active=1")
        .bind(&context.owner_email).bind(&context.storage_dir).fetch_optional(&state.db).await
        .map_err(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "room.subtitle_read_failed"))?;
    if active.is_none() { return Err(error(StatusCode::FORBIDDEN, "room.source_owner_disabled")); }
    if context.source_type == "drive" {
        state.require_service(headers, "drive").await?;
        if !valid_relative(&context.video) || !matches!(context.scope.as_str(), "personal" | "public") {
            return Err(error(StatusCode::BAD_REQUEST, "room.subtitle_path_invalid"));
        }
        crate::storage::safe_user_input(&source_root(state, &context), &context.video).await?;
    }
    Ok((user, context))
}

fn check_current(state: &AppState, context: &MediaContext, user: &SessionUser) -> Result<(), Response> {
    let room = state.watch_rooms.get(&context.code)
        .ok_or_else(|| crate::err_resp(StatusCode::NOT_FOUND, "放映室不存在"))?;
    require_room_member(&room, user.id)?;
    if room.view.media_revision != context.revision {
        return Err(error(StatusCode::CONFLICT, "room.media_changed"));
    }
    Ok(())
}

fn valid_relative(path: &str) -> bool {
    !path.is_empty() && !path.contains(['\\', ':', '\0']) && !path.chars().any(char::is_control)
        && path.split('/').all(|part| !part.is_empty() && part != "." && part != "..")
}

fn parent(path: &str) -> &str { path.rsplit_once('/').map(|(parent, _)| parent).unwrap_or("") }

fn source_root(state: &AppState, context: &MediaContext) -> std::path::PathBuf {
    if context.scope == "public" { state.storage_root.join("public") }
    else { state.storage_root.join("users").join(&context.storage_dir) }
}

fn subtitle_format(path: &str) -> Option<&'static str> {
    match path.rsplit('.').next()?.to_ascii_lowercase().as_str() {
        "srt" => Some("srt"), "vtt" => Some("vtt"), _ => None,
    }
}

fn same_directory(context: &MediaContext, path: &str) -> bool {
    valid_relative(path) && parent(path) == parent(&context.video) && subtitle_format(path).is_some()
}

fn drive_request(state: &AppState, context: &MediaContext, endpoint: &str, path: &str) -> reqwest::RequestBuilder {
    state.http_client.get(format!("{}/api/drive/{}?scope={}&path={}", state.drive_internal_url.trim_end_matches('/'),
        endpoint, urlencoding_simple(&context.scope), urlencoding_simple(path)))
        .header("X-Auth-Email", &context.owner_email).header("X-Auth-Role", "user")
        .header("X-Auth-Storage-Dir", &context.storage_dir).header("X-Auth-Quota-GB", "200")
        .header("x-open-service-locale", crate::i18n::current().as_str()).timeout(Duration::from_secs(15))
}

#[derive(Deserialize)]
struct DriveFile { name: String, rel_path: String, is_dir: bool, size: u64 }

#[derive(Deserialize)]
struct DriveListing { scope: String, current_path: String, items: Vec<DriveFile> }

async fn listed_files(state: &AppState, context: &MediaContext) -> Result<Vec<DriveFile>, Response> {
    if context.source_type != "drive" { return Ok(Vec::new()); }
    let response = drive_request(state, context, "files", parent(&context.video)).send().await
        .map_err(|_| error(StatusCode::BAD_GATEWAY, "room.subtitle_read_failed"))?;
    if !response.status().is_success() {
        return Err(error(StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY), "room.subtitle_unavailable"));
    }
    let listing: DriveListing = response.json().await.map_err(|_| error(StatusCode::BAD_GATEWAY, "room.subtitle_read_failed"))?;
    if listing.scope != context.scope || listing.current_path != parent(&context.video) {
        return Err(error(StatusCode::BAD_GATEWAY, "room.subtitle_read_failed"));
    }
    let mut files = Vec::new();
    for file in listing.items.into_iter().filter(|file| !file.is_dir && same_directory(context, &file.rel_path)
        && file.rel_path.rsplit('/').next() == Some(file.name.as_str())) {
        if crate::storage::safe_user_input(&source_root(state, context), &file.rel_path).await.is_ok() { files.push(file); }
    }
    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(files)
}

#[derive(Serialize)]
pub struct WatchSubtitleItem { name: String, rel_path: String }

#[derive(Serialize)]
pub struct WatchSubtitleList { media_revision: u64, items: Vec<WatchSubtitleItem> }

pub async fn list_watch_subtitles(
    State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(code): AxumPath<String>,
) -> Result<Json<WatchSubtitleList>, Response> {
    let (user, context) = media_context(&state, &headers, &code).await?;
    let files = listed_files(&state, &context).await?;
    check_current(&state, &context, &user)?;
    Ok(Json(WatchSubtitleList { media_revision: context.revision,
        items: files.into_iter().map(|file| WatchSubtitleItem { name: file.name, rel_path: file.rel_path }).collect() }))
}

#[derive(Deserialize)]
pub struct SelectWatchSubtitleRequest { pub media_revision: u64, pub path: Option<String> }

pub async fn select_watch_subtitle(
    State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(code): AxumPath<String>,
    Json(request): Json<SelectWatchSubtitleRequest>,
) -> Result<Json<WatchRoomView>, Response> {
    let (user, context) = media_context(&state, &headers, &code).await?;
    {
        let room = state.watch_rooms.get(&context.code)
            .ok_or_else(|| crate::err_resp(StatusCode::NOT_FOUND, "放映室不存在"))?;
        require_room_control(&room, &user)?;
    }
    if request.media_revision != context.revision { return Err(error(StatusCode::CONFLICT, "room.media_changed")); }
    if let Some(path) = &request.path {
        if context.source_type != "drive" || !same_directory(&context, path) {
            return Err(error(StatusCode::BAD_REQUEST, "room.subtitle_path_invalid"));
        }
        let file = listed_files(&state, &context).await?.into_iter().find(|file| &file.rel_path == path)
            .ok_or_else(|| error(StatusCode::NOT_FOUND, "room.subtitle_unavailable"))?;
        if file.size > MAX_SUBTITLE_BYTES as u64 { return Err(error(StatusCode::PAYLOAD_TOO_LARGE, "room.subtitle_too_large")); }
    }
    let mut room = state.watch_rooms.get_mut(&context.code)
        .ok_or_else(|| crate::err_resp(StatusCode::NOT_FOUND, "放映室不存在"))?;
    require_room_control(&room, &user)?;
    if room.view.media_revision != request.media_revision { return Err(error(StatusCode::CONFLICT, "room.media_changed")); }
    room.subtitle_revision += 1;
    room.view.subtitle_path = request.path;
    room.view.subtitle_url = room.view.subtitle_path.as_ref().map(|_| format!(
        "/api/watch/rooms/{}/subtitle?revision={}&subtitle_revision={}", context.code, room.view.media_revision, room.subtitle_revision));
    let _ = room.tx.send(json!({"type":"room_event", "action":"subtitle", "sender":user.email, "room":room_snapshot(&room)}).to_string());
    Ok(Json(room_view_for(&room, &user)))
}

#[derive(Deserialize)]
pub struct WatchSubtitleQuery { pub revision: u64, pub subtitle_revision: Option<u64> }

pub async fn stream_watch_subtitle(
    State(state): State<Arc<AppState>>, headers: HeaderMap, AxumPath(code): AxumPath<String>, Query(query): Query<WatchSubtitleQuery>,
) -> Result<Response, Response> {
    let (user, context) = media_context(&state, &headers, &code).await?;
    let (path, selected_revision) = {
        let room = state.watch_rooms.get(&context.code)
            .ok_or_else(|| crate::err_resp(StatusCode::NOT_FOUND, "放映室不存在"))?;
        if query.revision != room.view.media_revision || query.subtitle_revision.is_some_and(|revision| revision != room.subtitle_revision) {
            return Err(error(StatusCode::CONFLICT, "room.media_changed"));
        }
        (room.view.subtitle_path.clone().ok_or_else(|| error(StatusCode::NOT_FOUND, "room.subtitle_unavailable"))?, room.subtitle_revision)
    };
    if context.source_type != "drive" || !same_directory(&context, &path) {
        return Err(error(StatusCode::BAD_REQUEST, "room.subtitle_path_invalid"));
    }
    let file = listed_files(&state, &context).await?.into_iter().find(|file| file.rel_path == path)
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "room.subtitle_unavailable"))?;
    if file.size > MAX_SUBTITLE_BYTES as u64 { return Err(error(StatusCode::PAYLOAD_TOO_LARGE, "room.subtitle_too_large")); }
    crate::storage::safe_user_input(&source_root(&state, &context), &path).await?;
    let response = drive_request(&state, &context, "download", &path).send().await
        .map_err(|_| error(StatusCode::BAD_GATEWAY, "room.subtitle_read_failed"))?;
    if !response.status().is_success() {
        return Err(error(StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY), "room.subtitle_unavailable"));
    }
    if response.content_length().is_some_and(|length| length > MAX_SUBTITLE_BYTES as u64) {
        return Err(error(StatusCode::PAYLOAD_TOO_LARGE, "room.subtitle_too_large"));
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(block) = stream.next().await {
        let block = block.map_err(|_| error(StatusCode::BAD_GATEWAY, "room.subtitle_read_failed"))?;
        if block.len() > MAX_SUBTITLE_BYTES - bytes.len() { return Err(error(StatusCode::PAYLOAD_TOO_LARGE, "room.subtitle_too_large")); }
        bytes.extend_from_slice(&block);
    }
    let converted = webvtt(&bytes, subtitle_format(&path).unwrap())?;
    check_current(&state, &context, &user)?;
    {
        let room = state.watch_rooms.get(&context.code)
            .ok_or_else(|| crate::err_resp(StatusCode::NOT_FOUND, "放映室不存在"))?;
        if room.subtitle_revision != selected_revision || room.view.subtitle_path.as_ref() != Some(&path) {
            return Err(error(StatusCode::CONFLICT, "room.media_changed"));
        }
    }
    Ok(([("Content-Type", "text/vtt; charset=utf-8"), ("Cache-Control", "private, no-store"), ("X-Content-Type-Options", "nosniff")], converted).into_response())
}

fn timestamp(value: &str) -> Option<(u64, String)> {
    let parts: Vec<_> = value.split(':').collect();
    if parts.len() != 3 || parts[0].len() < 2 || parts[1].len() != 2 { return None; }
    let (seconds, millis) = parts[2].split_once(',').or_else(|| parts[2].split_once('.'))?;
    if seconds.len() != 2 || millis.len() != 3 || ![parts[0], parts[1], seconds, millis].iter().all(|part| part.bytes().all(|byte| byte.is_ascii_digit())) { return None; }
    let hours: u64 = parts[0].parse().ok()?;
    let minutes: u64 = parts[1].parse().ok()?;
    let seconds_value: u64 = seconds.parse().ok()?;
    let millis_value: u64 = millis.parse().ok()?;
    if minutes >= 60 || seconds_value >= 60 { return None; }
    let total = hours.checked_mul(3_600_000)?.checked_add(minutes * 60_000 + seconds_value * 1_000 + millis_value)?;
    Some((total, format!("{hours:02}:{minutes:02}:{seconds_value:02}.{millis_value:03}")))
}

fn webvtt(bytes: &[u8], format: &str) -> Result<String, Response> {
    let text = std::str::from_utf8(bytes).map_err(|_| error(StatusCode::UNPROCESSABLE_ENTITY, "room.subtitle_encoding"))?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text).replace("\r\n", "\n").replace('\r', "\n");
    if format == "vtt" {
        let header = text.lines().next().unwrap_or("");
        if header != "WEBVTT" && !header.starts_with("WEBVTT ") && !header.starts_with("WEBVTT\t") {
            return Err(error(StatusCode::UNPROCESSABLE_ENTITY, "room.subtitle_invalid"));
        }
        return Ok(text);
    }
    let lines: Vec<_> = text.lines().collect();
    let mut output = String::from("WEBVTT\n\n");
    let mut cues = 0;
    for block in lines.split(|line| line.trim().is_empty()).filter(|block| !block.is_empty()) {
        let indexed = !block[0].contains("-->");
        if indexed && !block[0].trim().bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(error(StatusCode::UNPROCESSABLE_ENTITY, "room.subtitle_invalid"));
        }
        let offset = usize::from(indexed);
        let timing = block.get(offset).and_then(|line| line.split_once("-->"))
            .and_then(|(start, end)| Some((timestamp(start.trim())?, timestamp(end.trim())?)));
        let Some((start, end)) = timing else { return Err(error(StatusCode::UNPROCESSABLE_ENTITY, "room.subtitle_invalid")); };
        if end.0 <= start.0 || block.len() <= offset + 1 { return Err(error(StatusCode::UNPROCESSABLE_ENTITY, "room.subtitle_invalid")); }
        if indexed { output.push_str(block[0].trim()); output.push('\n'); }
        output.push_str(&format!("{} --> {}\n{}\n\n", start.1, end.1, block[offset + 1..].join("\n")));
        cues += 1;
    }
    if cues == 0 { return Err(error(StatusCode::UNPROCESSABLE_ENTITY, "room.subtitle_invalid")); }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::{header, HeaderValue}, routing::get, Router};
    use tokio::fs;
    use super::super::{create_watch_room, switch_watch_room_video, update_watch_room_settings, CreateRoomRequest, SwitchRoomVideoRequest, WatchSettingsRequest};

    #[test]
    fn srt_conversion_preserves_text_and_normalizes_bom_crlf_and_timestamps() {
        let source = "\u{feff}1\r\n00:00:01,250 --> 00:00:03,500\r\n你好, friend\r\n第二行\r\n\r\n2\r\n00:01:00,000 --> 00:01:02,000\r\n<i>next</i>\r\n";
        assert_eq!(webvtt(source.as_bytes(), "srt").unwrap(), "WEBVTT\n\n1\n00:00:01.250 --> 00:00:03.500\n你好, friend\n第二行\n\n2\n00:01:00.000 --> 00:01:02.000\n<i>next</i>\n\n");
        assert_eq!(webvtt(b"\xef\xbb\xbfWEBVTT\r\n\r\n00:00:00.000 --> 00:00:01.000\r\nhello\r\n", "vtt").unwrap(), "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nhello\n");
        for invalid in ["", "1\nnot a timeline\ntext", "1\n00:00:02,000 --> 00:00:01,000\ntext", "1\n00:60:00,000 --> 01:00:01,000\ntext", "1\n00:00:00,000 --> 00:00:01,000"] {
            assert_eq!(webvtt(invalid.as_bytes(), "srt").unwrap_err().status(), StatusCode::UNPROCESSABLE_ENTITY);
        }
        assert_eq!(webvtt(&[0xff, 0xfe], "srt").unwrap_err().status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(webvtt(b"<html>not VTT</html>", "vtt").unwrap_err().status(), StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[test]
    fn subtitle_paths_cannot_change_folder_or_use_links_through_path_syntax() {
        let context = MediaContext { code:"ABC123".into(), revision:1, source_type:"drive".into(), scope:"personal".into(), video:"films/movie.mp4".into(), owner_email:String::new(), storage_dir:String::new() };
        assert!(same_directory(&context, "films/中文.SRT"));
        assert!(same_directory(&context, "films/en.vtt"));
        for path in ["../secret.srt", "films/../secret.srt", "films//secret.srt", "films/./x.srt", "films\\x.srt", "films/C:x.srt", "/films/x.srt", "films/child/x.srt", "other/x.srt", "films/x.txt", "films/x.srt\0"] {
            assert!(!same_directory(&context, path), "{path:?}");
        }
    }

    #[derive(Clone)]
    struct DriveFixture { root: std::path::PathBuf, owner_email: String, storage_dir: String }
    #[derive(Deserialize)]
    struct FileQuery { scope: String, path: String }

    fn fixture_root(fixture: &DriveFixture, headers: &HeaderMap, scope: &str) -> std::path::PathBuf {
        assert_eq!(headers["x-auth-email"], fixture.owner_email);
        assert_eq!(headers["x-auth-storage-dir"], fixture.storage_dir);
        assert_eq!(headers["x-auth-role"], "user");
        assert!(!headers.contains_key(header::AUTHORIZATION));
        if scope == "public" { fixture.root.join("public") }
        else { assert_eq!(scope, "personal"); fixture.root.join("users").join(&fixture.storage_dir) }
    }

    async fn files(State(fixture): State<DriveFixture>, headers: HeaderMap, Query(query): Query<FileQuery>) -> Json<serde_json::Value> {
        let root = fixture_root(&fixture, &headers, &query.scope);
        let mut entries = fs::read_dir(root.join(&query.path)).await.unwrap();
        let mut items = Vec::new();
        while let Some(entry) = entries.next_entry().await.unwrap() {
            let name = entry.file_name().to_string_lossy().to_string();
            let metadata = fs::symlink_metadata(entry.path()).await.unwrap();
            let rel = if query.path.is_empty() {name.clone()} else {format!("{}/{name}",query.path)};
            // A forged listing must still fail Core's own path and regular-file checks.
            items.push(json!({"name":name,"rel_path":rel,"is_dir":metadata.is_dir(),"size":metadata.len()}));
        }
        items.push(json!({"name":"escape.srt","rel_path":"../escape.srt","is_dir":false,"size":1}));
        Json(json!({"scope":query.scope,"current_path":query.path,"items":items}))
    }

    async fn download(State(fixture): State<DriveFixture>, headers: HeaderMap, Query(query): Query<FileQuery>) -> Response {
        let root = fixture_root(&fixture, &headers, &query.scope);
        match crate::storage::safe_user_input(&root, &query.path).await {
            Ok(file) => Body::from(fs::read(file).await.unwrap()).into_response(),
            Err(response) => response,
        }
    }

    async fn guest(state: &AppState) -> HeaderMap {
        let email = format!("subtitle-{}@example.test", crate::generate_session_token());
        let row = sqlx::query("INSERT INTO users(email,storage_dir,password_hash,role,quota_gb,is_active,created_at) VALUES(?,?,'unused','user',1,1,?)")
            .bind(&email).bind(crate::sanitize_email_to_dir(&email)).bind(crate::now_unix()).execute(&state.db).await.unwrap();
        let token = crate::generate_session_token();
        sqlx::query("INSERT INTO sessions(token_hash,user_id,email,role,created_at,expires_at,last_seen_at) VALUES(?,?,?,'user',?,?,?)")
            .bind(crate::hash_token(&token)).bind(row.last_insert_rowid()).bind(email).bind(crate::now_unix()).bind(crate::now_unix()+600).bind(crate::now_unix()).execute(&state.db).await.unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, HeaderValue::from_str(&format!("Bearer {token}")).unwrap());
        headers
    }

    #[tokio::test]
    async fn subtitles_require_membership_owner_source_whitelist_and_current_revision() {
        let mut state = crate::tests::test_state().await;
        let host = crate::tests::authenticated_headers(&state).await;
        let owner = state.authenticate(&host).await.unwrap();
        let friend = guest(&state).await;
        let viewer = state.authenticate(&friend).await.unwrap();
        let user_root = crate::storage::ensure_safe_dir(&state.storage_root, &format!("users/{}",owner.storage_dir)).await.unwrap();
        let folder = crate::storage::ensure_safe_dir(&user_root, "films").await.unwrap();
        fs::write(folder.join("movie.mp4"), b"video fixture").await.unwrap();
        fs::write(folder.join("中文.srt"), b"1\r\n00:00:00,000 --> 00:00:01,500\r\nhello, friend\r\n").await.unwrap();
        fs::write(folder.join("english.vtt"), b"WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nhello\n").await.unwrap();
        fs::write(folder.join("notes.txt"), b"not a subtitle").await.unwrap();
        fs::write(folder.join("large.srt"), vec![b'x';MAX_SUBTITLE_BYTES+1]).await.unwrap();
        crate::storage::test_directory_link(&state.storage_root, &folder.join("linked.srt")).await;
        let fixture = DriveFixture { root:state.storage_root.clone(),owner_email:owner.email.clone(),storage_dir:owner.storage_dir.clone() };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}",listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, Router::new().route("/api/drive/files",get(files)).route("/api/drive/download",get(download)).with_state(fixture)).await.unwrap(); });
        Arc::get_mut(&mut state).unwrap().drive_internal_url = url;
        let created = create_watch_room(State(state.clone()),host.clone(),Json(CreateRoomRequest {title:"字幕".into(),video_source_type:"drive".into(),video_scope:"personal".into(),video_path_or_url:"films/movie.mp4".into()})).await.unwrap().0;
        let code = created.room_code.clone();
        assert_eq!(created.media_revision,1); assert!(!created.host_only);
        let value = serde_json::to_value(&created).unwrap();
        assert!(value["subtitle_path"].is_null() && value["subtitle_url"].is_null());
        assert_eq!(list_watch_subtitles(State(state.clone()),friend.clone(),AxumPath(code.clone())).await.err().unwrap().status(),StatusCode::FORBIDDEN);
        state.watch_rooms.get_mut(&code).unwrap().authorized_users.insert(viewer.id);
        let list = list_watch_subtitles(State(state.clone()),friend.clone(),AxumPath(code.clone())).await.unwrap().0;
        assert_eq!(list.items.iter().map(|item|item.name.as_str()).collect::<Vec<_>>(),vec!["english.vtt","large.srt","中文.srt"]);
        let mut events = state.watch_rooms.get(&code).unwrap().tx.subscribe();
        let selected = select_watch_subtitle(State(state.clone()),friend.clone(),AxumPath(code.clone()),Json(SelectWatchSubtitleRequest {media_revision:1,path:Some("films/中文.srt".into())})).await.unwrap().0;
        assert!(selected.invite_url.is_none());
        assert!(selected.subtitle_url.as_ref().unwrap().contains("revision=1&subtitle_revision=1"));
        let event: serde_json::Value = serde_json::from_str(&events.recv().await.unwrap()).unwrap();
        assert_eq!(event["action"],"subtitle"); assert!(event["room"].get("invite_url").is_none());
        let response = stream_watch_subtitle(State(state.clone()),friend.clone(),AxumPath(code.clone()),Query(WatchSubtitleQuery {revision:1,subtitle_revision:Some(1)})).await.unwrap();
        assert_eq!(response.headers()["content-type"],"text/vtt; charset=utf-8");
        assert_eq!(response.headers()["cache-control"],"private, no-store");
        assert_eq!(response.headers()["x-content-type-options"],"nosniff");
        let body = axum::body::to_bytes(response.into_body(),MAX_SUBTITLE_BYTES).await.unwrap();
        assert_eq!(body.as_ref(),b"WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.500\nhello, friend\n\n");
        let policy = update_watch_room_settings(State(state.clone()),host.clone(),AxumPath(code.clone()),Json(WatchSettingsRequest {host_only:true})).await.unwrap().0;
        assert!(policy.host_only);
        assert_eq!(select_watch_subtitle(State(state.clone()),friend.clone(),AxumPath(code.clone()),Json(SelectWatchSubtitleRequest {media_revision:1,path:None})).await.err().unwrap().status(),StatusCode::FORBIDDEN);
        let selected = select_watch_subtitle(State(state.clone()),host.clone(),AxumPath(code.clone()),Json(SelectWatchSubtitleRequest {media_revision:1,path:Some("films/english.vtt".into())})).await.unwrap().0;
        assert_ne!(selected.subtitle_url,created.subtitle_url);
        assert_eq!(stream_watch_subtitle(State(state.clone()),friend.clone(),AxumPath(code.clone()),Query(WatchSubtitleQuery {revision:1,subtitle_revision:Some(1)})).await.err().unwrap().status(),StatusCode::CONFLICT);
        for path in ["../outside.srt","films/../outside.srt","films/linked.srt","elsewhere/subtitle.srt","films/notes.txt"] {
            assert!(select_watch_subtitle(State(state.clone()),host.clone(),AxumPath(code.clone()),Json(SelectWatchSubtitleRequest {media_revision:1,path:Some(path.into())})).await.is_err(),"{path}");
        }
        assert_eq!(select_watch_subtitle(State(state.clone()),host.clone(),AxumPath(code.clone()),Json(SelectWatchSubtitleRequest {media_revision:1,path:Some("films/large.srt".into())})).await.err().unwrap().status(),StatusCode::PAYLOAD_TOO_LARGE);
        let cleared = select_watch_subtitle(State(state.clone()),host.clone(),AxumPath(code.clone()),Json(SelectWatchSubtitleRequest {media_revision:1,path:None})).await.unwrap().0;
        assert!(cleared.subtitle_path.is_none() && cleared.subtitle_url.is_none());
        let restored = select_watch_subtitle(State(state.clone()),host.clone(),AxumPath(code.clone()),Json(SelectWatchSubtitleRequest {media_revision:1,path:Some("films/english.vtt".into())})).await.unwrap().0;
        assert_eq!(restored.subtitle_path.as_deref(),Some("films/english.vtt"));
        let switched = switch_watch_room_video(State(state.clone()),host.clone(),AxumPath(code.clone()),Json(SwitchRoomVideoRequest {title:None,video_source_type:"drive".into(),video_scope:"personal".into(),video_path_or_url:"films/movie.mp4".into()})).await.unwrap().0;
        assert_eq!(switched.media_revision,2); assert_ne!(created.stream_url,switched.stream_url);
        assert!(switched.subtitle_path.is_none() && switched.subtitle_url.is_none());
        assert_eq!(stream_watch_subtitle(State(state.clone()),friend.clone(),AxumPath(code.clone()),Query(WatchSubtitleQuery {revision:1,subtitle_revision:None})).await.err().unwrap().status(),StatusCode::CONFLICT);
        sqlx::query("UPDATE users SET is_active=0 WHERE id=?").bind(owner.id).execute(&state.db).await.unwrap();
        assert_eq!(list_watch_subtitles(State(state.clone()),friend,AxumPath(code)).await.err().unwrap().status(),StatusCode::FORBIDDEN);
        server.abort();
        crate::storage::remove_test_directory_link(&folder.join("linked.srt")).await;
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }
}
