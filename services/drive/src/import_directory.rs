use super::*;

#[derive(Deserialize)]
pub(super) struct Request { staged_rel_path: String, kind: String, filename: String }

#[derive(Deserialize)]
struct Owner { email: String, storage_dir: String, kind: String }

fn import_error(status: StatusCode, code: &str, name: &str) -> Response {
    i18n::error_code(status, code, serde_json::json!({"name": name}))
}

async fn directory_size(root: &Path) -> Result<(u64, usize), Response> {
    let mut pending = vec![root.to_path_buf()];
    let mut size = 0u64;
    let mut count = 0usize;
    let mut entries_seen = 0usize;
    while let Some(path) = pending.pop() {
        verify_existing_chain(&path).await?;
        let meta = fs::symlink_metadata(&path).await.map_err(|_| import_error(StatusCode::BAD_REQUEST, "applio.import_read_failed", ""))?;
        if is_link_or_reparse(&meta) || !(meta.is_dir() || meta.is_file()) {
            return Err(import_error(StatusCode::FORBIDDEN, "applio.import_unsafe", ""));
        }
        entries_seen += 1;
        if entries_seen > 4096 || path.strip_prefix(root).unwrap().components().count() > 32 {
            return Err(import_error(StatusCode::PAYLOAD_TOO_LARGE, "applio.import_too_many", ""));
        }
        if meta.is_dir() {
            let mut entries = fs::read_dir(&path).await.map_err(|_| import_error(StatusCode::BAD_REQUEST, "applio.import_read_failed", ""))?;
            while let Some(entry) = entries.next_entry().await.map_err(|_| import_error(StatusCode::BAD_REQUEST, "applio.import_read_failed", ""))? {
                pending.push(entry.path());
            }
        } else {
            let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("");
            let extension = path.extension().and_then(|extension| extension.to_str()).unwrap_or("").to_ascii_lowercase();
            if !["wav", "mp3", "flac", "ogg", "opus", "m4a", "mp4", "aac", "alac", "wma", "aiff", "webm", "ac3"].contains(&extension.as_str()) {
                return Err(import_error(StatusCode::BAD_REQUEST, "applio.import_type", name));
            }
            count += 1;
            size = size.checked_add(meta.len()).ok_or_else(|| import_error(StatusCode::PAYLOAD_TOO_LARGE, "applio.import_too_many", name))?;
        }
    }
    if count == 0 { return Err(import_error(StatusCode::BAD_REQUEST, "applio.import_empty", "")); }
    Ok((size, count))
}

pub(super) async fn commit(State(state): State<Arc<DriveState>>, headers: HeaderMap, Json(request): Json<Request>) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    let target = match request.kind.as_str() {
        "dataset" => "applio/datasets",
        "batch-input" => "applio/audios",
        _ => return Err(import_error(StatusCode::BAD_REQUEST, "applio.import_type", "")),
    };
    validate_filename(&request.filename)?;
    let staged_rel = sanitize_rel_path(&request.staged_rel_path)?;
    let parts = staged_rel.components().map(|part| part.as_os_str().to_str().unwrap_or("")).collect::<Vec<_>>();
    if parts.len() != 3 || parts[0] != "jobs_tmp" || parts[1].len() != 64
        || !parts[1].bytes().all(|byte| byte.is_ascii_hexdigit()) || parts[2] != "payload" {
        return Err(import_error(StatusCode::BAD_REQUEST, "applio.import_path", ""));
    }
    let _guard = state.root_locks.lock(&scope_lock_key(&user.storage_dir, "personal")).await;
    let owner_path = checked_path(&state.storage_root, &Path::new("jobs_tmp").join(parts[1]).join(".applio-import.json")).await?;
    let owner_meta = fs::symlink_metadata(&owner_path).await.map_err(|_| import_error(StatusCode::FORBIDDEN, "applio.import_unsafe", ""))?;
    if !owner_meta.is_file() || is_link_or_reparse(&owner_meta) || owner_meta.len() > 4096 {
        return Err(import_error(StatusCode::FORBIDDEN, "applio.import_unsafe", ""));
    }
    let owner: Owner = serde_json::from_slice(&fs::read(&owner_path).await.map_err(|_| import_error(StatusCode::FORBIDDEN, "applio.import_unsafe", ""))?)
        .map_err(|_| import_error(StatusCode::FORBIDDEN, "applio.import_unsafe", ""))?;
    if owner.email != user.email || owner.storage_dir != user.storage_dir || owner.kind != request.kind {
        return Err(import_error(StatusCode::FORBIDDEN, "request.forbidden", ""));
    }
    let staged = checked_path(&state.storage_root, &staged_rel).await?;
    if !fs::symlink_metadata(&staged).await.map_err(|_| import_error(StatusCode::BAD_REQUEST, "applio.import_read_failed", ""))?.is_dir() {
        return Err(import_error(StatusCode::BAD_REQUEST, "applio.import_type", ""));
    }
    let (size, count) = directory_size(&staged).await?;
    state.check_quota(&user, size, "").await?;
    let root = state.resolve_scope_root(&user, "personal", true).await?;
    let target = sanitize_rel_path(target)?;
    state.invalidate_display_usage(&user, "personal").await;
    loop {
        let (filename, relative) = state.available_target(&user, "personal", &root, &target, &request.filename, "").await?;
        checked_path(&root, &target).await?;
        checked_path(&state.storage_root, &staged_rel).await?;
        match move_without_replace(&staged, &root.join(&relative)).await {
            Ok(cleaned) => return Ok(Json(serde_json::json!({"ok":true,"filename":filename,"rel_path":relative.to_string_lossy().replace('\\',"/"),
                "size":size,"file_count":count,"is_dir":true,"staging_cleanup_complete":cleaned}))),
            Err(cause) if cause.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(import_error(StatusCode::CONFLICT, "applio.import_save_failed", &request.filename)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture { root: PathBuf, state: Arc<DriveState> }
    impl Fixture {
        async fn new() -> Self {
            let root = project_root().join("target/drive-tests").join(format!("applio-import-{}", rand::random::<u64>()));
            ensure_safe_dir(&project_root(), root.strip_prefix(project_root()).unwrap()).await.unwrap();
            let db = SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
            init_drive_db(&db).await.unwrap();
            let storage_root = ensure_safe_dir(&root, Path::new("storage")).await.unwrap();
            let chunks_dir = ensure_safe_dir(&root, Path::new("chunks")).await.unwrap();
            Self {root, state:Arc::new(DriveState {db,storage_root,chunks_dir,chunk_size:8,max_share_days:7,
                root_locks:Arc::new(KeyedLocks::default()),session_locks:Arc::new(KeyedLocks::default()),display_usage_cache:Arc::new(DisplayUsageCache::default())})}
        }
        fn personal(&self) -> PathBuf { self.state.storage_root.join("users/alice") }
        async fn job(&self, kind: &str) -> (String, PathBuf) {
            let id = format!("{:064x}", rand::random::<u128>());
            let folder = ensure_safe_dir(&self.state.storage_root, &Path::new("jobs_tmp").join(&id)).await.unwrap();
            fs::write(folder.join(".applio-import.json"), serde_json::to_vec(&serde_json::json!({"email":"alice@example.test","storage_dir":"alice","kind":kind})).unwrap()).await.unwrap();
            fs::create_dir(folder.join("payload")).await.unwrap();
            (format!("jobs_tmp/{id}/payload"),folder.join("payload"))
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            if self.root.starts_with(project_root().join("target/drive-tests")) && self.root.file_name().unwrap().to_string_lossy().starts_with("applio-import-") {
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }
    }
    fn headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name,value) in [("x-auth-email","alice@example.test"),("x-auth-role","user"),("x-auth-storage-dir","alice"),("x-auth-quota-gb","1")] {
            headers.insert(name, value.parse().unwrap());
        }
        headers
    }
    fn request(path: String, kind: &str, filename: &str) -> Json<Request> {
        Json(Request {staged_rel_path:path,kind:kind.into(),filename:filename.into()})
    }

    #[tokio::test]
    async fn commits_complete_private_directory_with_numbered_name_and_preserves_old_files() {
        let fixture = Fixture::new().await;
        let old = fixture.personal().join("applio/datasets/session");
        fs::create_dir_all(&old).await.unwrap();
        fs::write(old.join("keep.wav"),b"old original").await.unwrap();
        let (relative, payload) = fixture.job("dataset").await;
        fs::create_dir(payload.join("nested")).await.unwrap();
        fs::write(payload.join("one.wav"),b"one").await.unwrap();
        fs::write(payload.join("nested/two.FLAC"),b"two").await.unwrap();
        let value = commit(State(fixture.state.clone()),headers(),request(relative,"dataset","session")).await.unwrap().0;
        assert_eq!(value["rel_path"],"applio/datasets/session(1)");
        assert_eq!(value["size"],6);
        assert_eq!(value["file_count"],2);
        assert_eq!(fs::read(old.join("keep.wav")).await.unwrap(),b"old original");
        assert_eq!(fs::read(fixture.personal().join("applio/datasets/session(1)/nested/two.FLAC")).await.unwrap(),b"two");
        assert!(!payload.exists());
        assert!(!fixture.personal().join("applio/.downloaded_models.json").exists());
        assert!(!fixture.state.storage_root.join("public/applio").exists());
    }

    #[tokio::test]
    async fn rejects_wrong_owner_mixed_empty_and_linked_directories_before_publication() {
        let fixture = Fixture::new().await;
        let (relative,payload) = fixture.job("dataset").await;
        fs::write(payload.join("sample.wav"),b"sample").await.unwrap();
        let mut other = headers();
        other.insert("x-auth-storage-dir","bob".parse().unwrap());
        assert_eq!(commit(State(fixture.state.clone()),other,request(relative.clone(),"dataset","samples")).await.unwrap_err().status(),StatusCode::FORBIDDEN);
        fs::write(payload.join("notes.docx"),b"document").await.unwrap();
        assert_eq!(commit(State(fixture.state.clone()),headers(),request(relative.clone(),"dataset","samples")).await.unwrap_err().status(),StatusCode::BAD_REQUEST);
        assert!(!fixture.personal().join("applio/datasets/samples").exists());
        assert!(payload.join("sample.wav").exists());
        fs::remove_file(payload.join("notes.docx")).await.unwrap();
        fs::remove_file(payload.join("sample.wav")).await.unwrap();
        assert_eq!(commit(State(fixture.state.clone()),headers(),request(relative.clone(),"dataset","samples")).await.unwrap_err().status(),StatusCode::BAD_REQUEST);
        #[cfg(unix)] {
            let outside = fixture.root.join("outside.wav");
            fs::write(&outside,b"outside").await.unwrap();
            std::os::unix::fs::symlink(&outside,payload.join("link.wav")).unwrap();
            assert_eq!(commit(State(fixture.state.clone()),headers(),request(relative.clone(),"dataset","samples")).await.unwrap_err().status(),StatusCode::FORBIDDEN);
            assert_eq!(fs::read(outside).await.unwrap(),b"outside");
        }
        assert!(!fixture.personal().join("applio/datasets/samples").exists());
        assert_eq!(commit(State(fixture.state.clone()),headers(),request("users/bob/private".into(),"dataset","samples")).await.unwrap_err().status(),StatusCode::BAD_REQUEST);
        assert_eq!(commit(State(fixture.state.clone()),headers(),request(relative,"voice-model","samples")).await.unwrap_err().status(),StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn quota_failure_keeps_staged_tree_and_publishes_nothing() {
        let fixture = Fixture::new().await;
        fs::create_dir_all(fixture.personal()).await.unwrap();
        let existing = fs::File::create(fixture.personal().join("full.bin")).await.unwrap();
        existing.set_len(1024 * 1024 * 1024).await.unwrap();
        let (relative,payload) = fixture.job("batch-input").await;
        fs::write(payload.join("sample.wav"),b"sample").await.unwrap();
        assert_eq!(commit(State(fixture.state.clone()),headers(),request(relative,"batch-input","samples")).await.unwrap_err().status(),StatusCode::PAYLOAD_TOO_LARGE);
        assert!(payload.join("sample.wav").exists());
        assert!(!fixture.personal().join("applio/audios/samples").exists());
    }
}
