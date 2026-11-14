use std::{path::{Path, PathBuf}, sync::Arc, time::Duration};

use axum::{extract::State, http::{HeaderMap, StatusCode}, response::Response, Json};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::fs;

use crate::{storage, AppState, SessionUser};

const AUDIO_EXTENSIONS: &[&str] = &["wav", "mp3", "flac", "ogg", "opus", "m4a", "mp4", "aac", "alac", "wma", "aiff", "webm", "ac3"];
const AUDIO_FORMATS: &str = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,wav,mp3,flac,aac,avi,flv,mpegts,aiff,asf,ac3";

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ImportKind { VoiceModel, Index, Audio, Dataset, BatchInput }

impl ImportKind {
    fn directory(self) -> bool { matches!(self, Self::Dataset | Self::BatchInput) }
    fn audio(self) -> bool { matches!(self, Self::Audio | Self::Dataset | Self::BatchInput) }
    fn target(self) -> &'static str {
        match self { Self::VoiceModel | Self::Index => "applio/models", Self::Dataset => "applio/datasets", _ => "applio/audios" }
    }
    fn accepts(self, name: &str) -> bool {
        let lower = name.to_ascii_lowercase();
        let extension = lower.rsplit('.').next().unwrap_or("");
        match self {
            Self::VoiceModel => matches!(extension, "pth" | "onnx") && !lower.starts_with("g_") && !lower.starts_with("d_"),
            Self::Index => extension == "index",
            _ => AUDIO_EXTENSIONS.contains(&extension),
        }
    }
}

#[derive(Deserialize)]
pub struct ImportRequest { pub kind: ImportKind, pub path: String }

#[derive(Debug, Serialize, Deserialize)]
pub struct ImportedFile {
    pub ok: bool,
    pub kind: ImportKind,
    pub rel_path: String,
    pub path: String,
    pub is_dir: bool,
    pub file_count: usize,
    pub size: u64,
}

fn error(status: StatusCode, code: &str, name: &str) -> Response {
    crate::i18n::error_code(status, code, json!({"name": name}))
}

fn valid_relative(path: &str) -> bool {
    !path.is_empty() && !path.contains(['\\', ':', '\0']) && !path.chars().any(char::is_control)
        && path.split('/').all(|part| !part.is_empty() && part != "." && part != ".." && !part.eq_ignore_ascii_case(".trash"))
}

#[derive(Debug)]
struct SnapshotError { code: &'static str, name: String }

impl SnapshotError {
    fn new(code: &'static str, name: impl Into<String>) -> Self { Self { code, name: name.into() } }
    fn response(self) -> Response {
        let status = match self.code {
            "applio.import_unsafe" => StatusCode::FORBIDDEN,
            "applio.import_changed" => StatusCode::CONFLICT,
            "applio.import_too_many" => StatusCode::PAYLOAD_TOO_LARGE,
            _ => StatusCode::BAD_REQUEST,
        };
        error(status, self.code, &self.name)
    }
}

#[derive(Debug)]
struct Snapshot { files: Vec<PathBuf>, size: u64 }

struct StagingCleanup(PathBuf);
impl Drop for StagingCleanup {
    fn drop(&mut self) {
        let path = self.0.clone();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move { let _ = fs::remove_dir_all(path).await; });
        }
    }
}

#[cfg(target_os = "linux")]
fn snapshot(root: &Path, relative: &Path, destination: &Path, kind: ImportKind) -> Result<Snapshot, SnapshotError> {
    use std::{ffi::CString, fs::{File, Metadata, OpenOptions}, io, os::{fd::{AsRawFd, FromRawFd}, unix::fs::{MetadataExt, OpenOptionsExt}}};
    #[derive(PartialEq, Eq)]
    struct Entry { path: PathBuf, directory: bool, dev: u64, inode: u64, size: u64, modified: Option<std::time::SystemTime> }
    fn stamp(path: PathBuf, meta: Metadata) -> Entry {
        Entry { path, directory: meta.is_dir(), dev: meta.dev(), inode: meta.ino(), size: meta.len(), modified: meta.modified().ok() }
    }
    fn open_at(root: &File, path: &Path) -> io::Result<File> {
        let mut file = root.try_clone()?;
        let components = path.components().collect::<Vec<_>>();
        for (index, component) in components.iter().enumerate() {
            use std::os::unix::ffi::OsStrExt;
            let name = CString::new(component.as_os_str().as_bytes()).map_err(|_| io::ErrorKind::InvalidInput)?;
            let directory = if index + 1 < components.len() { libc::O_DIRECTORY } else { 0 };
            let fd = unsafe { libc::openat(file.as_raw_fd(), name.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK | directory) };
            if fd == -1 { return Err(io::Error::last_os_error()); }
            file = unsafe { File::from_raw_fd(fd) };
        }
        Ok(file)
    }
    fn collect(root: &File, relative: &Path, kind: ImportKind) -> Result<Vec<Entry>, SnapshotError> {
        let mut pending = vec![PathBuf::new()];
        let mut entries = Vec::new();
        while let Some(path) = pending.pop() {
            let full_relative = relative.join(&path);
            let file = open_at(root, &full_relative).map_err(|_| SnapshotError::new("applio.import_unsafe", full_relative.to_string_lossy()))?;
            let meta = file.metadata().map_err(|_| SnapshotError::new("applio.import_read_failed", full_relative.to_string_lossy()))?;
            if !(meta.is_dir() || meta.is_file()) { return Err(SnapshotError::new("applio.import_unsafe", full_relative.to_string_lossy())); }
            if path.as_os_str().is_empty() && meta.is_dir() != kind.directory() { return Err(SnapshotError::new("applio.import_type", full_relative.to_string_lossy())); }
            if entries.len() >= 4096 || path.components().count() > 32 { return Err(SnapshotError::new("applio.import_too_many", full_relative.to_string_lossy())); }
            if meta.is_dir() {
                // Enumerate the already opened directory, rather than following
                // a mutable source path a second time during the copy.
                for entry in std::fs::read_dir(format!("/proc/self/fd/{}", file.as_raw_fd())).map_err(|_| SnapshotError::new("applio.import_read_failed", full_relative.to_string_lossy()))? {
                    let entry = entry.map_err(|_| SnapshotError::new("applio.import_read_failed", full_relative.to_string_lossy()))?;
                    let name = entry.file_name();
                    let text = name.to_str().filter(|name| valid_relative(name)).ok_or_else(|| SnapshotError::new("applio.import_unsafe", full_relative.to_string_lossy()))?;
                    pending.push(path.join(text));
                }
            } else if !kind.accepts(full_relative.file_name().and_then(|name| name.to_str()).unwrap_or("")) {
                return Err(SnapshotError::new("applio.import_type", full_relative.to_string_lossy()));
            }
            entries.push(stamp(path, meta));
        }
        entries.sort_by(|left, right| left.path.cmp(&right.path));
        if !entries.iter().any(|entry| !entry.directory) { return Err(SnapshotError::new("applio.import_empty", relative.to_string_lossy())); }
        Ok(entries)
    }
    let root_file = OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC).open(root)
        .map_err(|_| SnapshotError::new("applio.import_unsafe", relative.to_string_lossy()))?;
    let entries = collect(&root_file, relative, kind)?;
    let mut files = Vec::new();
    let mut size = 0u64;
    for entry in &entries {
        let target = if entry.path.as_os_str().is_empty() { destination.to_path_buf() } else { destination.join(&entry.path) };
        if entry.directory {
            std::fs::create_dir(&target).map_err(|_| SnapshotError::new("applio.import_read_failed", relative.to_string_lossy()))?;
        } else {
            let mut input = open_at(&root_file, &relative.join(&entry.path)).map_err(|_| SnapshotError::new("applio.import_unsafe", relative.join(&entry.path).to_string_lossy()))?;
            if stamp(entry.path.clone(), input.metadata().map_err(|_| SnapshotError::new("applio.import_read_failed", relative.to_string_lossy()))?) != *entry {
                return Err(SnapshotError::new("applio.import_changed", relative.to_string_lossy()));
            }
            let mut output = OpenOptions::new().write(true).create_new(true).open(&target).map_err(|_| SnapshotError::new("applio.import_read_failed", relative.to_string_lossy()))?;
            let copied = io::copy(&mut input, &mut output).map_err(|_| SnapshotError::new("applio.import_read_failed", relative.to_string_lossy()))?;
            if copied != entry.size { return Err(SnapshotError::new("applio.import_changed", relative.to_string_lossy())); }
            size = size.checked_add(copied).ok_or_else(|| SnapshotError::new("applio.import_too_many", relative.to_string_lossy()))?;
            files.push(target);
        }
    }
    if entries != collect(&root_file, relative, kind)? { return Err(SnapshotError::new("applio.import_changed", relative.to_string_lossy())); }
    Ok(Snapshot { files, size })
}

#[cfg(not(target_os = "linux"))]
fn snapshot(_: &Path, relative: &Path, _: &Path, _: ImportKind) -> Result<Snapshot, SnapshotError> {
    Err(SnapshotError::new("applio.import_read_failed", relative.to_string_lossy()))
}

async fn verify_audio(path: &Path, name: &str) -> Result<(), Response> {
    let mut command = storage::scoped_command("ffprobe");
    command.args(["-protocol_whitelist", "file,pipe", "-format_whitelist", AUDIO_FORMATS,
        "-v", "error", "-show_entries", "stream=codec_type:stream_disposition=attached_pic", "-of", "json"]).arg(path);
    let output = tokio::time::timeout(Duration::from_secs(30), command.output()).await
        .map_err(|_| error(StatusCode::UNPROCESSABLE_ENTITY, "applio.import_audio_invalid", name))?
        .map_err(|_| error(StatusCode::BAD_GATEWAY, "applio.import_probe_unavailable", name))?;
    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| error(StatusCode::UNPROCESSABLE_ENTITY, "applio.import_audio_invalid", name))?;
    let streams = parsed.get("streams").and_then(|value| value.as_array());
    if !output.status.success() || !streams.is_some_and(|streams| {
        streams.iter().any(|stream| stream["codec_type"] == "audio")
            && !streams.iter().any(|stream| stream["codec_type"] == "video" && stream["disposition"]["attached_pic"] != 1)
    }) { return Err(error(StatusCode::UNPROCESSABLE_ENTITY, "applio.import_audio_invalid", name)); }
    Ok(())
}

fn drive_request(state: &AppState, user: &SessionUser, endpoint: &str) -> reqwest::RequestBuilder {
    state.http_client.post(format!("{}/api/drive/{}", state.drive_internal_url.trim_end_matches('/'), endpoint))
        .header("X-Auth-Email", &user.email).header("X-Auth-Role", &user.role)
        .header("X-Auth-Storage-Dir", &user.storage_dir).header("X-Auth-Quota-GB", user.quota_gb.to_string())
        .header("x-open-service-locale", crate::i18n::current().as_str()).timeout(Duration::from_secs(120))
}

pub async fn import(State(state): State<Arc<AppState>>, headers: HeaderMap, Json(request): Json<ImportRequest>) -> Result<Json<ImportedFile>, Response> {
    let user = state.require_service(&headers, "applio").await?;
    state.require_service(&headers, "drive").await?;
    if !valid_relative(&request.path) { return Err(error(StatusCode::BAD_REQUEST, "applio.import_path", "")); }
    let user_root = storage::ensure_safe_dir(&state.storage_root, &format!("users/{}", user.storage_dir)).await?;
    // The descriptor-based snapshot checks every component without following
    // links, and accepts a directory only for the two directory import kinds.
    let source = user_root.join(&request.path);
    let name = source.file_name().and_then(|name| name.to_str()).ok_or_else(|| error(StatusCode::BAD_REQUEST, "applio.import_path", ""))?.to_string();
    let (job_id, job_dir) = storage::create_job_dir(&state.storage_root).await?;
    let cleanup = Arc::new(StagingCleanup(job_dir.clone()));
    let staged_name = if request.kind.directory() { "payload".to_string() } else { name.clone() };
    let staged = job_dir.join(&staged_name);
    let result = async {
        let root = user_root.clone(); let relative = PathBuf::from(&request.path); let copied = staged.clone(); let kind = request.kind;
        let copy_cleanup = cleanup.clone();
        let snapshot = tokio::task::spawn_blocking(move || { let _cleanup = copy_cleanup; snapshot(&root, &relative, &copied, kind) }).await
            .map_err(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "applio.import_read_failed", &name))?.map_err(SnapshotError::response)?;
        if request.kind.audio() {
            for file in &snapshot.files {
                let relative = file.strip_prefix(&staged).ok().filter(|path| !path.as_os_str().is_empty())
                    .map(|path| path.to_string_lossy().into_owned()).unwrap_or_else(|| name.clone());
                verify_audio(file, &relative).await?;
            }
        }
        let current = state.require_service(&headers, "applio").await?;
        state.require_service(&headers, "drive").await?;
        if current.id != user.id || current.storage_dir != user.storage_dir { return Err(error(StatusCode::FORBIDDEN, "request.forbidden", "")); }
        let target = request.kind.target();
        let rel_path = if request.path.starts_with(&format!("{target}/")) || request.kind.directory() && request.path == target {
            request.path.clone()
        } else if request.kind.directory() {
            fs::write(job_dir.join(".applio-import.json"), serde_json::to_vec(&json!({"email":current.email,"storage_dir":current.storage_dir,"kind":request.kind})).unwrap()).await
                .map_err(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "applio.import_read_failed", &name))?;
            let response = drive_request(&state, &current, "internal/commit-directory").json(&json!({
                "staged_rel_path":format!("jobs_tmp/{job_id}/payload"), "kind":request.kind, "filename":name
            })).send().await.map_err(|_| error(StatusCode::BAD_GATEWAY, "applio.import_save_failed", &name))?;
            let status = response.status();
            let value: serde_json::Value = response.json().await.map_err(|_| error(StatusCode::BAD_GATEWAY, "applio.import_save_failed", &name))?;
            if !status.is_success() { return Err(crate::i18n::upstream_error(StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY), value)); }
            value["rel_path"].as_str().ok_or_else(|| error(StatusCode::BAD_GATEWAY, "applio.import_save_failed", &name))?.to_string()
        } else {
            storage::commit_staged(&state, &current, &job_id, &name, target).await?.rel_path
        };
        if !valid_relative(&rel_path) || !(rel_path.starts_with(&format!("{target}/")) || request.kind.directory() && rel_path == target) {
            return Err(error(StatusCode::BAD_GATEWAY, "applio.import_save_failed", &name));
        }
        Ok(Json(ImportedFile { ok:true, kind:request.kind, path:format!("/workspace/{}", &rel_path["applio/".len()..]),
            rel_path, is_dir:request.kind.directory(), file_count:snapshot.files.len(), size:snapshot.size }))
    }.await;
    let _ = fs::remove_dir_all(&job_dir).await;
    result
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    fn wav() -> Vec<u8> {
        let samples = 1600u32;
        let bytes = samples * 2;
        let mut output = b"RIFF".to_vec();
        output.extend((36 + bytes).to_le_bytes());
        output.extend(b"WAVEfmt ");
        output.extend(16u32.to_le_bytes());
        output.extend(1u16.to_le_bytes());
        output.extend(1u16.to_le_bytes());
        output.extend(8000u32.to_le_bytes());
        output.extend(16000u32.to_le_bytes());
        output.extend(2u16.to_le_bytes());
        output.extend(16u16.to_le_bytes());
        output.extend(b"data");
        output.extend(bytes.to_le_bytes());
        output.resize(44 + bytes as usize, 0);
        output
    }

    #[tokio::test]
    async fn snapshot_preserves_nested_tree_and_rejects_mixed_empty_and_linked_sources() {
        let root = storage::test_dir("applio-import-snapshot").await;
        fs::create_dir_all(root.join("source/nested")).await.unwrap();
        fs::write(root.join("source/nested/sample.WAV"), wav()).await.unwrap();
        let output = snapshot(&root, Path::new("source"), &root.join("copied"), ImportKind::Dataset).unwrap();
        assert_eq!(output.files.len(), 1);
        assert_eq!(fs::read(root.join("copied/nested/sample.WAV")).await.unwrap(), wav());

        fs::write(root.join("source/notes.pdf"), b"document").await.unwrap();
        let mixed = snapshot(&root, Path::new("source"), &root.join("mixed"), ImportKind::Dataset).unwrap_err();
        assert_eq!(mixed.code, "applio.import_type");
        assert!(mixed.name.ends_with("notes.pdf"));
        assert!(!root.join("mixed").exists(), "preflight must precede any output");
        fs::remove_file(root.join("source/notes.pdf")).await.unwrap();
        fs::create_dir(root.join("empty")).await.unwrap();
        assert_eq!(snapshot(&root, Path::new("empty"), &root.join("empty-copy"), ImportKind::BatchInput).unwrap_err().code, "applio.import_empty");

        std::os::unix::fs::symlink(root.join("source/nested/sample.WAV"), root.join("source/link.wav")).unwrap();
        assert_eq!(snapshot(&root, Path::new("source"), &root.join("linked-copy"), ImportKind::Dataset).unwrap_err().code, "applio.import_unsafe");
        assert!(!root.join("linked-copy").exists());
        fs::remove_file(root.join("source/link.wav")).await.unwrap();
        std::os::unix::fs::symlink(root.join("source"), root.join("linked-directory")).unwrap();
        assert_eq!(snapshot(&root, Path::new("linked-directory/nested/sample.WAV"), &root.join("linked-file.wav"), ImportKind::Audio).unwrap_err().code, "applio.import_unsafe");
        let single = snapshot(&root, Path::new("source/nested/sample.WAV"), &root.join("single.wav"), ImportKind::Audio).unwrap();
        assert_eq!(single.size, wav().len() as u64);
        fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn probe_accepts_audio_containers_and_rejects_disguised_documents_and_video() {
        let root = storage::test_dir("applio-import-probe").await;
        let source = root.join("source.wav");
        fs::write(&source, wav()).await.unwrap();
        verify_audio(&source, "source.wav").await.unwrap();
        for (filename, codec, format) in [
            ("sample.aiff", "pcm_s16be", "aiff"),
            ("sample.ac3", "ac3", "ac3"),
            ("sample.wma", "wmav2", "asf"),
            ("sample.m4a", "aac", "mp4"),
            ("sample.webm", "libopus", "webm"),
        ] {
            let path = root.join(filename);
            let output = storage::scoped_command("ffmpeg").args(["-v", "error", "-y", "-i"]).arg(&source)
                .args(["-ar", "48000", "-c:a", codec, "-f", format]).arg(&path).output().await.unwrap();
            assert!(output.status.success(), "{filename}: {}", String::from_utf8_lossy(&output.stderr));
            verify_audio(&path, filename).await.unwrap();
        }
        fs::write(root.join("document.wav"), b"%PDF-1.7\nThis is not audio").await.unwrap();
        assert_eq!(verify_audio(&root.join("document.wav"), "document.wav").await.unwrap_err().status(), StatusCode::UNPROCESSABLE_ENTITY);
        let video = root.join("video.mp4");
        let output = storage::scoped_command("ffmpeg").args(["-v", "error", "-y", "-f", "lavfi", "-i", "color=size=16x16:rate=10", "-i"])
            .arg(&source).args(["-t", "0.1", "-c:v", "mpeg4", "-c:a", "aac"]).arg(&video).output().await.unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert_eq!(verify_audio(&video, "video.mp4").await.unwrap_err().status(), StatusCode::UNPROCESSABLE_ENTITY);
        fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn canonical_directory_is_validated_without_copying_or_starting_gpu() {
        let state = crate::tests::test_state().await;
        let headers = crate::tests::authenticated_headers(&state).await;
        let user = state.authenticate(&headers).await.unwrap();
        let root = state.storage_root.join("users").join(&user.storage_dir);
        fs::create_dir_all(root.join("applio/datasets/nested")).await.unwrap();
        fs::write(root.join("applio/datasets/nested/sample.wav"), wav()).await.unwrap();
        let result = import(State(state.clone()), headers.clone(), Json(ImportRequest {kind:ImportKind::Dataset,path:"applio/datasets".into()})).await.unwrap().0;
        assert_eq!(result.path, "/workspace/datasets");
        assert_eq!(result.file_count, 1);
        assert_eq!(result.size, wav().len() as u64);
        assert!(result.is_dir);
        assert_eq!(fs::read_dir(state.storage_root.join("jobs_tmp")).await.unwrap().next_entry().await.unwrap().is_none(), true);
        fs::write(root.join("applio/datasets/nested/fake.wav"), b"%PDF document").await.unwrap();
        let invalid = import(State(state.clone()), headers.clone(), Json(ImportRequest {kind:ImportKind::Dataset,path:"applio/datasets".into()})).await.unwrap_err();
        assert_eq!(invalid.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let mixed = import(State(state.clone()), headers.clone(), Json(ImportRequest {kind:ImportKind::Dataset,path:"applio".into()})).await.unwrap_err();
        assert_eq!(mixed.status(), StatusCode::UNPROCESSABLE_ENTITY);
        for path in ["../outside.wav", "/etc/passwd", "C:/outside.wav", "applio\\models\\x.pth", "applio//audios", "users/../other", ".trash/record/payload.wav", "folder/.TrAsH/record"] {
            assert_eq!(import(State(state.clone()), headers.clone(), Json(ImportRequest {kind:ImportKind::Audio,path:path.into()})).await.unwrap_err().status(), StatusCode::BAD_REQUEST);
        }
        assert_eq!(import(State(state.clone()), HeaderMap::new(), Json(ImportRequest {kind:ImportKind::Dataset,path:"applio/datasets".into()})).await.unwrap_err().status(), StatusCode::UNAUTHORIZED);
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }

    #[tokio::test]
    async fn disabled_services_and_inactive_accounts_block_before_staging() {
        use sqlx::Row;
        let state = crate::tests::test_state().await;
        let email = format!("import-{}@example.test", crate::generate_session_token());
        let storage_dir = crate::sanitize_email_to_dir(&email);
        let row = sqlx::query("INSERT INTO users(email,storage_dir,password_hash,role,quota_gb,is_active,created_at) VALUES(?,?,'unused','user',1,1,?)")
            .bind(&email).bind(&storage_dir).bind(crate::now_unix()).execute(&state.db).await.unwrap();
        let token = crate::generate_session_token();
        sqlx::query("INSERT INTO sessions(token_hash,user_id,email,role,created_at,expires_at,last_seen_at) VALUES(?,?,?,'user',?,?,?)")
            .bind(crate::hash_token(&token)).bind(row.last_insert_rowid()).bind(&email).bind(crate::now_unix()).bind(crate::now_unix()+600).bind(crate::now_unix()).execute(&state.db).await.unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(axum::http::header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        for service in ["applio", "drive"] {
            sqlx::query("UPDATE managed_services SET enabled=0 WHERE service_id=?").bind(service).execute(&state.db).await.unwrap();
            let response = import(State(state.clone()),headers.clone(),Json(ImportRequest {kind:ImportKind::VoiceModel,path:"model.pth".into()})).await.unwrap_err();
            assert_eq!(response.status(),StatusCode::FORBIDDEN,"{service}");
            assert!(!state.storage_root.join("jobs_tmp").exists());
            sqlx::query("UPDATE managed_services SET enabled=1 WHERE service_id=?").bind(service).execute(&state.db).await.unwrap();
        }
        let admin_headers = crate::tests::authenticated_headers(&state).await;
        let admin = state.authenticate(&admin_headers).await.unwrap();
        fs::create_dir_all(state.storage_root.join("users").join(&admin.storage_dir)).await.unwrap();
        fs::write(state.storage_root.join("users").join(&admin.storage_dir).join("model.pth"),b"other user private model").await.unwrap();
        let response = import(State(state.clone()),headers.clone(),Json(ImportRequest {kind:ImportKind::VoiceModel,path:format!("users/{}/model.pth",admin.storage_dir)})).await.unwrap_err();
        assert_eq!(response.status(),StatusCode::FORBIDDEN);
        assert!(!state.storage_root.join("users").join(&storage_dir).join("applio/models").exists());
        sqlx::query("UPDATE users SET is_active=0 WHERE email=?").bind(email).execute(&state.db).await.unwrap();
        assert_eq!(import(State(state.clone()),headers,Json(ImportRequest {kind:ImportKind::VoiceModel,path:"model.pth".into()})).await.unwrap_err().status(),StatusCode::UNAUTHORIZED);
        let session = sqlx::query("SELECT COUNT(*) AS count FROM sessions WHERE token_hash=?").bind(crate::hash_token(&token)).fetch_one(&state.db).await.unwrap();
        assert_eq!(session.get::<i64,_>("count"),0);
        fs::remove_dir_all(&state.storage_root).await.unwrap();
    }
}
