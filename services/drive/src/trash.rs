use crate::*;

const RETENTION_DAYS: i64 = 7;
const RETENTION_SECONDS: i64 = RETENTION_DAYS * 24 * 60 * 60;
const MAX_RECORDS: usize = 4096;
const MAX_TREE_ENTRIES: usize = 100_000;
const MAX_META_BYTES: u64 = 16 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Metadata {
    version: u8,
    id: String,
    original_path: String,
    is_dir: bool,
    size: u64,
    entry_count: usize,
    deleted_at: i64,
}

struct Record {
    directory: PathBuf,
    payload: PathBuf,
    meta: Metadata,
}

#[derive(Debug, PartialEq, Eq)]
struct TreeStats {
    is_dir: bool,
    size: u64,
    entries: usize,
}

#[derive(Deserialize)]
pub(crate) struct ScopeQuery {
    #[serde(default = "default_scope")]
    scope: String,
}

#[derive(Deserialize)]
pub(crate) struct RestoreRequest {
    #[serde(default = "default_scope")]
    scope: String,
}

fn failure(status: StatusCode, code: &str) -> Response {
    i18n::error_code(status, code, serde_json::json!({}))
}

fn invalid_record() -> Response {
    failure(StatusCode::CONFLICT, "drive.trash_invalid_record")
}

fn io_failure(_: std::io::Error) -> Response {
    failure(StatusCode::CONFLICT, "drive.trash_unavailable")
}

fn valid_id(id: &str) -> bool {
    id.len() == 24 && id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn original_path(raw: &str) -> Result<PathBuf, Response> {
    if raw.len() > 4096 {
        return Err(invalid_record());
    }
    let relative = sanitize_rel_path(raw)?;
    if relative.as_os_str().is_empty()
        || relative.components().count() > 128
        || relative.components().any(|part| part.as_os_str().to_string_lossy().eq_ignore_ascii_case(".trash"))
        || relative.to_string_lossy().replace('\\', "/") != raw
    {
        return Err(invalid_record());
    }
    Ok(relative)
}

async fn scope_root(state: &DriveState, user: &AuthUser, scope: &str) -> Result<PathBuf, Response> {
    if scope == "public" && user.role != "admin" {
        return Err(failure(StatusCode::FORBIDDEN, "drive.trash_public_forbidden"));
    }
    state.resolve_scope_root(user, scope, true).await
}

async fn container(root: &Path, create: bool) -> Result<Option<PathBuf>, Response> {
    if create {
        return ensure_safe_dir(root, Path::new(".trash")).await.map(Some);
    }
    match fs::symlink_metadata(root.join(".trash")).await {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io_failure(error)),
        Ok(meta) if is_link_or_reparse(&meta) || !meta.is_dir() => Err(invalid_record()),
        Ok(_) => checked_path(root, Path::new(".trash")).await.map(Some),
    }
}

async fn record_ids(directory: &Path) -> Result<(Vec<String>, usize), Response> {
    verify_existing_chain(directory).await?;
    let mut entries = fs::read_dir(directory).await.map_err(io_failure)?;
    let mut ids = Vec::new();
    let mut scanned = 0;
    while let Some(entry) = entries.next_entry().await.map_err(io_failure)? {
        scanned += 1;
        if scanned > MAX_RECORDS {
            return Err(failure(StatusCode::PAYLOAD_TOO_LARGE, "drive.trash_limit"));
        }
        let Some(id) = entry.file_name().to_str().map(str::to_string) else { continue };
        if valid_id(&id) { ids.push(id); }
    }
    Ok((ids, scanned))
}

async fn inspect_tree(path: &Path) -> Result<TreeStats, Response> {
    let mut pending = vec![path.to_path_buf()];
    let mut result = TreeStats { is_dir: false, size: 0, entries: 0 };
    while let Some(current) = pending.pop() {
        verify_existing_chain(&current).await?;
        let meta = fs::symlink_metadata(&current).await.map_err(io_failure)?;
        if is_link_or_reparse(&meta) || !(meta.is_file() || meta.is_dir()) {
            return Err(failure(StatusCode::FORBIDDEN, "drive.trash_unsafe_tree"));
        }
        if result.entries == 0 { result.is_dir = meta.is_dir(); }
        result.entries += 1;
        if result.entries > MAX_TREE_ENTRIES {
            return Err(failure(StatusCode::PAYLOAD_TOO_LARGE, "drive.trash_limit"));
        }
        if meta.is_file() { result.size = result.size.checked_add(meta.len()).ok_or_else(invalid_record)?; }
        else {
            let mut children = fs::read_dir(&current).await.map_err(io_failure)?;
            while let Some(child) = children.next_entry().await.map_err(io_failure)? {
                if pending.len() + result.entries >= MAX_TREE_ENTRIES {
                    return Err(failure(StatusCode::PAYLOAD_TOO_LARGE, "drive.trash_limit"));
                }
                pending.push(child.path());
            }
        }
    }
    Ok(result)
}

async fn read_record(root: &Path, id: &str) -> Result<Record, Response> {
    if !valid_id(id) { return Err(failure(StatusCode::BAD_REQUEST, "drive.trash_invalid_id")); }
    let relative = Path::new(".trash").join(id);
    let directory = checked_path(root, &relative).await
        .map_err(|_| failure(StatusCode::NOT_FOUND, "drive.trash_not_found"))?;
    let directory_meta = fs::symlink_metadata(&directory).await.map_err(io_failure)?;
    if is_link_or_reparse(&directory_meta) || !directory_meta.is_dir() { return Err(invalid_record()); }
    let mut children = fs::read_dir(&directory).await.map_err(io_failure)?;
    let mut names = HashSet::new();
    while let Some(entry) = children.next_entry().await.map_err(io_failure)? {
        let name = entry.file_name();
        if name != "meta.json" && name != "payload" { return Err(invalid_record()); }
        names.insert(name);
    }
    if names.len() != 2 { return Err(invalid_record()); }
    let meta_path = checked_path(root, &relative.join("meta.json")).await?;
    let meta_stat = fs::symlink_metadata(&meta_path).await.map_err(io_failure)?;
    if !meta_stat.is_file() || meta_stat.len() > MAX_META_BYTES { return Err(invalid_record()); }
    let mut bytes = Vec::with_capacity(meta_stat.len() as usize);
    File::open(&meta_path).await.map_err(io_failure)?.take(MAX_META_BYTES + 1)
        .read_to_end(&mut bytes).await.map_err(io_failure)?;
    if bytes.len() as u64 > MAX_META_BYTES { return Err(invalid_record()); }
    let meta: Metadata = serde_json::from_slice(&bytes).map_err(|_| invalid_record())?;
    original_path(&meta.original_path)?;
    if meta.version != 1 || meta.id != id || meta.deleted_at <= 0
        || meta.deleted_at > now_unix().saturating_add(300)
        || meta.entry_count == 0 || meta.entry_count > MAX_TREE_ENTRIES
        || meta.deleted_at.checked_add(RETENTION_SECONDS).is_none()
    { return Err(invalid_record()); }
    let payload = checked_path(root, &relative.join("payload")).await?;
    let payload_meta = fs::symlink_metadata(&payload).await.map_err(io_failure)?;
    if is_link_or_reparse(&payload_meta) || !(payload_meta.is_file() || payload_meta.is_dir())
        || payload_meta.is_dir() != meta.is_dir
        || (payload_meta.is_file() && payload_meta.len() != meta.size)
    { return Err(invalid_record()); }
    Ok(Record { directory, payload, meta })
}

async fn validate_payload(record: &Record) -> Result<(), Response> {
    let stats = inspect_tree(&record.payload).await?;
    if stats.is_dir != record.meta.is_dir || stats.size != record.meta.size
        || stats.entries != record.meta.entry_count { return Err(invalid_record()); }
    Ok(())
}

async fn remove_wrapper(directory: &Path) -> Result<(), Response> {
    verify_existing_chain(directory).await?;
    let meta = checked_path(directory, Path::new("meta.json")).await?;
    fs::remove_file(meta).await.map_err(io_failure)?;
    fs::remove_dir(directory).await.map_err(io_failure)
}

async fn purge_record(state: &DriveState, user: &AuthUser, scope: &str, record: Record) -> Result<(), Response> {
    validate_payload(&record).await?;
    state.invalidate_display_usage(user, scope).await;
    if record.meta.is_dir { fs::remove_dir_all(&record.payload).await.map_err(io_failure)?; }
    else { fs::remove_file(&record.payload).await.map_err(io_failure)?; }
    remove_wrapper(&record.directory).await
}

async fn cleanup_locked(state: &DriveState, user: &AuthUser, scope: &str, root: &Path) -> Result<(), Response> {
    let Some(directory) = container(root, false).await? else { return Ok(()) };
    for id in record_ids(&directory).await?.0 {
        let Ok(record) = read_record(root, &id).await else { continue };
        if record.meta.deleted_at + RETENTION_SECONDS <= now_unix() {
            // Malformed or externally modified entries are left for manual inspection.
            let _ = purge_record(state, user, scope, record).await;
        }
    }
    Ok(())
}

async fn check_uploads(state: &DriveState, user: &AuthUser, scope: &str, root: &Path, rel: &Path, source: &Path) -> Result<(), Response> {
    let reservations: Vec<String> = sqlx::query_scalar("SELECT target_rel_path FROM upload_sessions WHERE scope = ? AND (? = 'public' OR storage_dir = ?) AND expires_at > ?")
        .bind(scope).bind(scope).bind(&user.storage_dir).bind(now_unix())
        .fetch_all(&state.db).await.map_err(|_| failure(StatusCode::CONFLICT, "drive.trash_unavailable"))?;
    let key = normalized_move_path(rel);
    #[cfg(target_os = "linux")]
    let identity = move_inode(&fs::symlink_metadata(source).await.map_err(io_failure)?);
    for reservation in reservations {
        let reserved = reservation.to_ascii_lowercase();
        if path_is_within(&reserved, &key) || path_is_within(&key, &reserved) {
            return Err(failure(StatusCode::CONFLICT, "drive.trash_upload_active"));
        }
        #[cfg(target_os = "linux")]
        if let Ok(relative) = sanitize_rel_path(&reservation) {
            if move_source_contains_path(root, &relative, identity).await {
                return Err(failure(StatusCode::CONFLICT, "drive.trash_upload_active"));
            }
        }
    }
    Ok(())
}

fn is_import_scratch(scope: &str, relative: &Path) -> bool {
    if scope != "personal" { return false; }
    let mut components = relative.components();
    if components.next() != Some(Component::Normal(std::ffi::OsStr::new(".applio-imports"))) { return false; }
    let Some(Component::Normal(identifier)) = components.next() else { return false };
    if components.next().is_some() { return false; }
    let Some(identifier) = identifier.to_str() else { return false };
    identifier.len() == 36 && identifier.bytes().enumerate().all(|(index, byte)| {
        if matches!(index, 8 | 13 | 18 | 23) { byte == b'-' } else { byte.is_ascii_hexdigit() }
    })
}

async fn remove_import_scratch(state: &DriveState, user: &AuthUser, root: &Path, relative: &Path, source: &Path) -> Result<Json<serde_json::Value>, Response> {
    let prefix = relative.to_string_lossy().replace('\\', "/");
    let sessions: Vec<String> = sqlx::query_scalar("SELECT upload_id FROM upload_sessions WHERE user_email = ? AND storage_dir = ? AND scope = 'personal' AND substr(target_rel_path, 1, length(?) + 1) = (? || '/')")
        .bind(&user.email).bind(&user.storage_dir).bind(&prefix).bind(&prefix)
        .fetch_all(&state.db).await.map_err(|_| failure(StatusCode::CONFLICT, "drive.trash_unavailable"))?;
    let mut first_failure = None;
    for id in sessions {
        // Upload initialization and completion also take root before session;
        // a chunk only takes session, so it can finish while cleanup waits.
        let _guard = state.session_locks.lock(&id).await;
        let removed = sqlx::query("DELETE FROM upload_sessions WHERE upload_id = ? AND user_email = ? AND storage_dir = ? AND scope = 'personal' AND substr(target_rel_path, 1, length(?) + 1) = (? || '/')")
            .bind(&id).bind(&user.email).bind(&user.storage_dir).bind(&prefix).bind(&prefix)
            .execute(&state.db).await.map_err(|_| failure(StatusCode::CONFLICT, "drive.trash_unavailable"))?;
        if removed.rows_affected() == 0 || id.len() != 24 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) { continue; }
        let clear_chunks = async {
            match fs::symlink_metadata(state.chunks_dir.join(&id)).await {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(error) => return Err(io_failure(error)),
                Ok(_) => {},
            }
            let chunks = checked_path(&state.chunks_dir, Path::new(&id)).await?;
            if !inspect_tree(&chunks).await?.is_dir { return Err(invalid_record()); }
            fs::remove_dir_all(chunks).await.map_err(io_failure)
        }.await;
        if let Err(error) = clear_chunks {
            if first_failure.is_none() { first_failure = Some(error); }
        }
    }
    checked_path(root, relative).await?;
    if !inspect_tree(source).await?.is_dir { return Err(invalid_record()); }
    state.revoke_path_shares(user, "personal", &prefix).await?;
    #[cfg(target_os = "linux")]
    revoke_move_alias_shares(state, user, "personal", root, move_inode(&fs::symlink_metadata(source).await.map_err(io_failure)?)).await?;
    state.invalidate_display_usage(user, "personal").await;
    fs::remove_dir_all(source).await.map_err(io_failure)?;
    if let Some(error) = first_failure { return Err(error); }
    Ok(Json(serde_json::json!({"ok":true})))
}

// The item endpoint already holds the scope lock; taking it here would deadlock.
pub(crate) async fn put(state: &DriveState, user: &AuthUser, scope: &str, rel: &Path) -> Result<Json<serde_json::Value>, Response> {
    let root = scope_root(state, user, scope).await?;
    let text = rel.to_str().ok_or_else(invalid_record)?.replace('\\', "/");
    let relative = original_path(&text)?;
    let source = checked_exact_move_path(&root, &relative, &mut HashMap::new()).await?;
    if is_import_scratch(scope, &relative) && inspect_tree(&source).await?.is_dir {
        return remove_import_scratch(state, user, &root, &relative, &source).await;
    }
    check_uploads(state, user, scope, &root, &relative, &source).await?;
    let stats = inspect_tree(&source).await?;
    let directory = container(&root, true).await?.ok_or_else(invalid_record)?;
    if record_ids(&directory).await?.1 >= MAX_RECORDS {
        return Err(failure(StatusCode::PAYLOAD_TOO_LARGE, "drive.trash_limit"));
    }
    state.revoke_path_shares(user, scope, &text).await?;
    #[cfg(target_os = "linux")]
    revoke_move_alias_shares(state, user, scope, &root, move_inode(&fs::symlink_metadata(&source).await.map_err(io_failure)?)).await?;
    state.invalidate_display_usage(user, scope).await;
    let (id, entry) = loop {
        let id = hex::encode(rand::random::<[u8; 12]>());
        let entry = directory.join(&id);
        match fs::create_dir(&entry).await {
            Ok(()) => break (id, entry),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(io_failure(error)),
        }
    };
    let meta = Metadata { version: 1, id: id.clone(), original_path: text, is_dir: stats.is_dir,
        size: stats.size, entry_count: stats.entries, deleted_at: now_unix() };
    let prepared = async {
        checked_path(&directory, Path::new(&id)).await?;
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(entry.join("meta.json")).await.map_err(io_failure)?;
        file.write_all(&serde_json::to_vec(&meta).map_err(|_| invalid_record())?).await.map_err(io_failure)?;
        file.sync_all().await.map_err(io_failure)?;
        checked_path(&root, &relative).await?;
        checked_path(&directory, Path::new(&id)).await?;
        move_without_replace(&source, &entry.join("payload")).await.map_err(io_failure)
    }.await;
    match prepared {
        Ok(true) => Ok(Json(serde_json::json!({"ok":true,"trash_id":id}))),
        Ok(false) => Err(i18n::error_code(StatusCode::CONFLICT, "drive.trash_cleanup_incomplete", serde_json::json!({"id":id}))),
        Err(response) => {
            // A failed compatibility move may have left data at the destination.
            // Never discard that copy while cleaning up an unsuccessful attempt.
            if matches!(fs::symlink_metadata(entry.join("payload")).await, Err(error) if error.kind() == std::io::ErrorKind::NotFound) {
                let _ = remove_wrapper(&entry).await;
                let _ = fs::remove_dir(&entry).await;
            }
            Err(response)
        }
    }
}

pub(crate) async fn list(State(state): State<Arc<DriveState>>, headers: HeaderMap, Query(query): Query<ScopeQuery>) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    let _guard = state.root_locks.lock(&scope_lock_key(&user.storage_dir, &query.scope)).await;
    let root = scope_root(&state, &user, &query.scope).await?;
    cleanup_locked(&state, &user, &query.scope, &root).await?;
    let mut items = Vec::new();
    if let Some(directory) = container(&root, false).await? {
        for id in record_ids(&directory).await?.0 {
            let Ok(record) = read_record(&root, &id).await else { continue };
            let relative = original_path(&record.meta.original_path)?;
            items.push(serde_json::json!({"id":id,"name":relative.file_name().unwrap().to_string_lossy(),
                "original_path":record.meta.original_path,"is_dir":record.meta.is_dir,"size":record.meta.size,
                "deleted_at":record.meta.deleted_at,"expires_at":record.meta.deleted_at+RETENTION_SECONDS}));
        }
    }
    items.sort_by_key(|item| std::cmp::Reverse(item["deleted_at"].as_i64().unwrap_or(0)));
    Ok(Json(serde_json::json!({"items":items,"retention_days":RETENTION_DAYS})))
}

pub(crate) async fn restore(State(state): State<Arc<DriveState>>, headers: HeaderMap, AxumPath(id): AxumPath<String>, Json(request): Json<RestoreRequest>) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    let _guard = state.root_locks.lock(&scope_lock_key(&user.storage_dir, &request.scope)).await;
    let root = scope_root(&state, &user, &request.scope).await?;
    let record = read_record(&root, &id).await?;
    if record.meta.deleted_at + RETENTION_SECONDS <= now_unix() {
        return Err(failure(StatusCode::GONE, "drive.trash_expired"));
    }
    validate_payload(&record).await?;
    let relative = original_path(&record.meta.original_path)?;
    let parent = relative.parent().unwrap_or_else(|| Path::new(""));
    let filename = relative.file_name().and_then(|part| part.to_str()).ok_or_else(invalid_record)?;
    ensure_safe_dir(&root, parent).await?;
    state.invalidate_display_usage(&user, &request.scope).await;
    loop {
        let (name, target) = state.available_target(&user, &request.scope, &root, parent, filename, "").await?;
        checked_path(&root, parent).await?;
        checked_path(&record.directory, Path::new("payload")).await?;
        match move_without_replace(&record.payload, &root.join(&target)).await {
            Ok(true) => {
                remove_wrapper(&record.directory).await?;
                return Ok(Json(serde_json::json!({"ok":true,"filename":name,"rel_path":target.to_string_lossy().replace('\\', "/")})));
            }
            Ok(false) => return Err(i18n::error_code(StatusCode::CONFLICT, "drive.trash_cleanup_incomplete", serde_json::json!({"id":id}))),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(io_failure(error)),
        }
    }
}

pub(crate) async fn purge(State(state): State<Arc<DriveState>>, headers: HeaderMap, AxumPath(id): AxumPath<String>, Query(query): Query<ScopeQuery>) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    let _guard = state.root_locks.lock(&scope_lock_key(&user.storage_dir, &query.scope)).await;
    let root = scope_root(&state, &user, &query.scope).await?;
    purge_record(&state, &user, &query.scope, read_record(&root, &id).await?).await?;
    Ok(Json(serde_json::json!({"ok":true})))
}

pub(crate) async fn empty(State(state): State<Arc<DriveState>>, headers: HeaderMap, Query(query): Query<ScopeQuery>) -> Result<Json<serde_json::Value>, Response> {
    let user = extract_auth_user(&headers)?;
    let _guard = state.root_locks.lock(&scope_lock_key(&user.storage_dir, &query.scope)).await;
    let root = scope_root(&state, &user, &query.scope).await?;
    let mut purged = 0;
    let mut first_failure = None;
    if let Some(directory) = container(&root, false).await? {
        for id in record_ids(&directory).await?.0 {
            let record = match read_record(&root, &id).await {
                Ok(record) => record,
                Err(error) => {
                    if first_failure.is_none() { first_failure = Some(error); }
                    continue;
                }
            };
            match purge_record(&state, &user, &query.scope, record).await {
                Ok(()) => purged += 1,
                Err(error) if first_failure.is_none() => first_failure = Some(error),
                Err(_) => {},
            }
        }
    }
    if let Some(error) = first_failure { return Err(error); }
    Ok(Json(serde_json::json!({"ok":true,"purged":purged})))
}

pub(crate) async fn cleanup_for_scope(state: &DriveState, user: &AuthUser, scope: &str) -> Result<(), Response> {
    let _guard = state.root_locks.lock(&scope_lock_key(&user.storage_dir, scope)).await;
    let root = scope_root(state, user, scope).await?;
    cleanup_locked(state, user, scope, &root).await
}

pub(crate) async fn cleanup_expired(state: &DriveState) -> Result<(), Response> {
    let mut first_error = None;
    if let Ok(users) = checked_path(&state.storage_root, Path::new("users")).await {
        let mut entries = fs::read_dir(users).await.map_err(io_failure)?;
        let mut scanned = 0;
        while let Some(entry) = entries.next_entry().await.map_err(io_failure)? {
            scanned += 1;
            if scanned > MAX_RECORDS { return Err(failure(StatusCode::PAYLOAD_TOO_LARGE, "drive.trash_limit")); }
            let Some(storage_dir) = entry.file_name().to_str().map(str::to_string) else { continue };
            if validate_filename(&storage_dir).is_err()
                || !storage_dir.chars().all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-')) { continue; }
            let meta = fs::symlink_metadata(entry.path()).await.map_err(io_failure)?;
            if is_link_or_reparse(&meta) || !meta.is_dir() { continue; }
            let user = AuthUser { email: String::new(), role: "user".into(), storage_dir, quota_gb: 50 };
            if let Err(error) = cleanup_for_scope(state, &user, "personal").await {
                if first_error.is_none() { first_error = Some(error); }
            }
        }
    }
    if checked_path(&state.storage_root, Path::new("public")).await.is_ok() {
        let user = AuthUser { email: String::new(), role: "admin".into(), storage_dir: "maintenance".into(), quota_gb: 50 };
        if let Err(error) = cleanup_for_scope(state, &user, "public").await {
            if first_error.is_none() { first_error = Some(error); }
        }
    }
    match first_error { Some(error) => Err(error), None => Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        directory: PathBuf,
        state: Arc<DriveState>,
    }

    impl Fixture {
        async fn new() -> Self {
            let project = project_root();
            let relative = Path::new("target/drive-trash-tests").join(hex::encode(rand::random::<[u8; 12]>()));
            let directory = ensure_safe_dir(&project, &relative).await.unwrap();
            let storage_root = ensure_safe_dir(&directory, Path::new("storage")).await.unwrap();
            let chunks_dir = ensure_safe_dir(&directory, Path::new("chunks")).await.unwrap();
            let db = SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
            init_drive_db(&db).await.unwrap();
            Self { directory, state: Arc::new(DriveState { db, storage_root, chunks_dir, chunk_size: 4,
                max_share_days: 7, root_locks: Arc::new(KeyedLocks::default()),
                session_locks: Arc::new(KeyedLocks::default()), display_usage_cache: Arc::new(DisplayUsageCache::default()) }) }
        }

        fn user(&self, storage_dir: &str, admin: bool) -> AuthUser {
            AuthUser { email: format!("{storage_dir}@example.test"), storage_dir: storage_dir.into(),
                role: if admin { "admin" } else { "user" }.into(), quota_gb: 1 }
        }

        async fn write(&self, user: &AuthUser, scope: &str, relative: &str, bytes: &[u8]) -> PathBuf {
            let root = scope_root(&self.state, user, scope).await.unwrap();
            let path = Path::new(relative);
            ensure_safe_dir(&root, path.parent().unwrap()).await.unwrap();
            fs::write(root.join(path), bytes).await.unwrap();
            root
        }

        async fn trash(&self, user: &AuthUser, scope: &str, relative: &str) -> Result<String, Response> {
            let _guard = self.state.root_locks.lock(&scope_lock_key(&user.storage_dir, scope)).await;
            put(&self.state, user, scope, Path::new(relative)).await.map(|result| result.0["trash_id"].as_str().unwrap().to_string())
        }

        async fn items(&self, user: &AuthUser, scope: &str) -> serde_json::Value {
            list(State(self.state.clone()), headers(user), Query(ScopeQuery { scope: scope.into() })).await.unwrap().0
        }

        async fn restore(&self, user: &AuthUser, scope: &str, id: &str) -> Result<Json<serde_json::Value>, Response> {
            restore(State(self.state.clone()), headers(user), AxumPath(id.into()), Json(RestoreRequest { scope: scope.into() })).await
        }

        async fn expire(&self, root: &Path, id: &str) {
            let path = root.join(".trash").join(id).join("meta.json");
            let mut meta: Metadata = serde_json::from_slice(&fs::read(&path).await.unwrap()).unwrap();
            meta.deleted_at = now_unix() - RETENTION_SECONDS - 1;
            fs::write(path, serde_json::to_vec(&meta).unwrap()).await.unwrap();
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            assert!(self.directory.starts_with(project_root().join("target/drive-trash-tests")));
            let _ = std::fs::remove_dir_all(&self.directory);
        }
    }

    fn headers(user: &AuthUser) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in [("x-auth-email", user.email.clone()), ("x-auth-role", user.role.clone()),
            ("x-auth-storage-dir", user.storage_dir.clone()), ("x-auth-quota-gb", user.quota_gb.to_string())] {
            headers.insert(name, value.parse().unwrap());
        }
        headers
    }

    #[tokio::test]
    async fn record_survives_restart_and_keeps_payload_in_the_quota_root() {
        let mut fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let root = fixture.write(&user, "personal", "album/song.wav", b"audio data").await;
        let id = fixture.trash(&user, "personal", "album/song.wav").await.unwrap();
        assert!(!root.join("album/song.wav").exists());
        assert_eq!(fs::read(root.join(".trash").join(&id).join("payload")).await.unwrap(), b"audio data");
        assert!(compute_dir_size(&root).await >= 10);
        let previous = fixture.state.clone();
        fixture.state = Arc::new(DriveState { root_locks: Arc::new(KeyedLocks::default()),
            session_locks: Arc::new(KeyedLocks::default()), display_usage_cache: Arc::new(DisplayUsageCache::default()),
            ..(*previous).clone() });
        let listed = fixture.items(&user, "personal").await;
        assert_eq!(listed["retention_days"], 7);
        assert_eq!(listed["items"][0]["id"], id);
        assert_eq!(listed["items"][0]["original_path"], "album/song.wav");
        assert_eq!(listed["items"][0]["size"], 10);
        assert_eq!(listed["items"][0]["expires_at"].as_i64().unwrap() - listed["items"][0]["deleted_at"].as_i64().unwrap(), RETENTION_SECONDS);
        let _ = fixture.restore(&user, "personal", &id).await.unwrap();
        assert_eq!(compute_dir_size(&root).await, 10);
    }

    #[tokio::test]
    async fn restore_rebuilds_missing_parents_and_preserves_name_collisions_and_upload_reservations() {
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let root = fixture.write(&user, "personal", "missing/deep/song.mp3", b"old").await;
        let id = fixture.trash(&user, "personal", "missing/deep/song.mp3").await.unwrap();
        fs::remove_dir_all(root.join("missing")).await.unwrap();
        let restored = fixture.restore(&user, "personal", &id).await.unwrap().0;
        assert_eq!(restored["rel_path"], "missing/deep/song.mp3");
        let second = fixture.trash(&user, "personal", "missing/deep/song.mp3").await.unwrap();
        fs::write(root.join("missing/deep/song.mp3"), b"new").await.unwrap();
        sqlx::query("INSERT INTO upload_sessions VALUES('reservation', ?, ?, 'personal', 'song(1).mp3', 'missing/deep/song(1).mp3', 3, 4, 1, 'unused', ?, ?)")
            .bind(&user.email).bind(&user.storage_dir).bind(now_unix()).bind(now_unix() + 60)
            .execute(&fixture.state.db).await.unwrap();
        let restored = fixture.restore(&user, "personal", &second).await.unwrap().0;
        assert_eq!(restored["filename"], "song(2).mp3");
        assert_eq!(fs::read(root.join("missing/deep/song.mp3")).await.unwrap(), b"new");
        assert_eq!(fs::read(root.join("missing/deep/song(2).mp3")).await.unwrap(), b"old");
    }

    #[tokio::test]
    async fn putting_a_directory_revokes_descendant_shares_and_restore_never_recreates_them() {
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let root = fixture.write(&user, "personal", "album/song.wav", b"song").await;
        sqlx::query("INSERT INTO share_links(token,owner_email,storage_dir,file_rel_path,filename,file_size,file_sha256,created_at,expires_at) VALUES('old-share', ?, ?, 'album/song.wav', 'song.wav', 4, 'unused', ?, ?)")
            .bind(&user.email).bind(&user.storage_dir).bind(now_unix()).bind(now_unix()+60)
            .execute(&fixture.state.db).await.unwrap();
        let id = fixture.trash(&user, "personal", "album").await.unwrap();
        assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM share_links").fetch_one(&fixture.state.db).await.unwrap(), 0);
        let _ = fixture.restore(&user, "personal", &id).await.unwrap();
        assert_eq!(fs::read(root.join("album/song.wav")).await.unwrap(), b"song");
        assert_eq!(sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM share_links").fetch_one(&fixture.state.db).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn account_scope_and_public_administrator_boundaries_are_enforced() {
        let fixture = Fixture::new().await;
        let alice = fixture.user("alice", false);
        let bob = fixture.user("bob", false);
        let admin = fixture.user("admin", true);
        fixture.write(&alice, "personal", "private.txt", b"alice").await;
        let id = fixture.trash(&alice, "personal", "private.txt").await.unwrap();
        assert_eq!(fixture.items(&bob, "personal").await["items"], serde_json::json!([]));
        assert!(fixture.restore(&bob, "personal", &id).await.is_err());
        fixture.write(&admin, "public", "public.txt", b"public").await;
        let public_id = fixture.trash(&admin, "public", "public.txt").await.unwrap();
        assert!(fixture.items(&admin, "public").await["items"].as_array().unwrap().iter().any(|item| item["id"] == public_id));
        assert_eq!(list(State(fixture.state.clone()), headers(&alice), Query(ScopeQuery { scope: "public".into() })).await.unwrap_err().status(), StatusCode::FORBIDDEN);
        assert_eq!(fixture.restore(&alice, "public", &public_id).await.unwrap_err().status(), StatusCode::FORBIDDEN);
        assert!(fixture.restore(&admin, "personal", &public_id).await.is_err());
        assert_eq!(fixture.items(&alice, "personal").await["items"][0]["id"], id);
    }

    #[tokio::test]
    async fn active_uploads_inside_or_above_a_source_prevent_put_without_revoking_shares() {
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let root = fixture.write(&user, "personal", "album/song.wav", b"audio").await;
        sqlx::query("INSERT INTO upload_sessions VALUES('active', ?, ?, 'personal', 'new.wav', 'album/new.wav', 5, 4, 2, 'unused', ?, ?)")
            .bind(&user.email).bind(&user.storage_dir).bind(now_unix()).bind(now_unix()+60)
            .execute(&fixture.state.db).await.unwrap();
        assert_eq!(fixture.trash(&user, "personal", "album").await.unwrap_err().status(), StatusCode::CONFLICT);
        assert!(root.join("album/song.wav").is_file());
        assert!(!root.join(".trash").exists());
        sqlx::query("UPDATE upload_sessions SET target_rel_path='ALBUM'").execute(&fixture.state.db).await.unwrap();
        assert_eq!(fixture.trash(&user, "personal", "album/song.wav").await.unwrap_err().status(), StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn malformed_ids_and_metadata_cannot_restore_paths_outside_the_scope() {
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let root = fixture.write(&user, "personal", "file.txt", b"private").await;
        let id = fixture.trash(&user, "personal", "file.txt").await.unwrap();
        for bad in ["../public", "/tmp", "1234", "FFFFFFFFFFFFFFFFFFFFFFFF", "aaaaaaaaaaaaaaaaaaaaaaa/"] {
            assert_eq!(fixture.restore(&user, "personal", bad).await.unwrap_err().status(), StatusCode::BAD_REQUEST);
        }
        let meta_path = root.join(".trash").join(&id).join("meta.json");
        let original = fs::read(&meta_path).await.unwrap();
        for malicious in ["../outside.txt", "/outside.txt", "safe/.TRASH/item", "C:/outside.txt", "safe/../../outside.txt"] {
            let mut meta: serde_json::Value = serde_json::from_slice(&original).unwrap();
            meta["original_path"] = malicious.into();
            fs::write(&meta_path, serde_json::to_vec(&meta).unwrap()).await.unwrap();
            assert!(fixture.restore(&user, "personal", &id).await.is_err());
            assert!(root.join(".trash").join(&id).join("payload").is_file());
        }
        let mut meta: serde_json::Value = serde_json::from_slice(&original).unwrap();
        meta["storage_dir"] = "bob".into();
        fs::write(&meta_path, serde_json::to_vec(&meta).unwrap()).await.unwrap();
        assert!(fixture.restore(&user, "personal", &id).await.is_err());
        meta.as_object_mut().unwrap().remove("storage_dir");
        meta["id"] = "aaaaaaaaaaaaaaaaaaaaaaaa".into();
        fs::write(&meta_path, serde_json::to_vec(&meta).unwrap()).await.unwrap();
        assert!(fixture.restore(&user, "personal", &id).await.is_err());
        fs::write(&meta_path, vec![b' '; MAX_META_BYTES as usize + 1]).await.unwrap();
        assert!(fixture.restore(&user, "personal", &id).await.is_err());
        assert!(!root.join("file.txt").exists());
    }

    #[tokio::test]
    async fn expiry_and_empty_only_remove_valid_managed_entries() {
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let root = fixture.write(&user, "personal", "expired.txt", b"old").await;
        let expired = fixture.trash(&user, "personal", "expired.txt").await.unwrap();
        fixture.expire(&root, &expired).await;
        fixture.write(&user, "personal", "keep.txt", b"recent").await;
        let recent = fixture.trash(&user, "personal", "keep.txt").await.unwrap();
        let unrelated = root.join(".trash/not-a-managed-id");
        fs::create_dir(&unrelated).await.unwrap();
        fs::write(unrelated.join("notes.txt"), b"leave alone").await.unwrap();
        let malformed = root.join(".trash/aaaaaaaaaaaaaaaaaaaaaaaa");
        fs::create_dir(&malformed).await.unwrap();
        fs::write(malformed.join("meta.json"), b"{}").await.unwrap();
        fs::write(malformed.join("payload"), b"leave alone too").await.unwrap();
        cleanup_expired(&fixture.state).await.unwrap();
        assert!(!root.join(".trash").join(expired).exists());
        assert!(root.join(".trash").join(&recent).exists());
        assert_eq!(fixture.items(&user, "personal").await["items"].as_array().unwrap().len(), 1);
        let result = empty(State(fixture.state.clone()), headers(&user), Query(ScopeQuery { scope: "personal".into() })).await;
        assert_eq!(result.unwrap_err().status(), StatusCode::CONFLICT);
        assert!(!root.join(".trash").join(recent).exists());
        assert_eq!(fs::read(unrelated.join("notes.txt")).await.unwrap(), b"leave alone");
        assert_eq!(fs::read(malformed.join("payload")).await.unwrap(), b"leave alone too");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn links_in_source_payload_metadata_or_restore_parent_never_escape_the_root() {
        use std::os::unix::fs::symlink;
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let outside = ensure_safe_dir(&fixture.directory, Path::new("outside")).await.unwrap();
        fs::write(outside.join("sentinel"), b"outside").await.unwrap();
        let root = fixture.write(&user, "personal", "folder/file.txt", b"private").await;
        symlink(&outside, root.join("folder/link")).unwrap();
        assert!(fixture.trash(&user, "personal", "folder").await.is_err());
        fs::remove_file(root.join("folder/link")).await.unwrap();
        let id = fixture.trash(&user, "personal", "folder/file.txt").await.unwrap();
        let directory = root.join(".trash").join(&id);
        fs::remove_dir(root.join("folder")).await.unwrap();
        symlink(&outside, root.join("folder")).unwrap();
        assert!(fixture.restore(&user, "personal", &id).await.is_err());
        fs::remove_file(root.join("folder")).await.unwrap();
        let metadata_bytes = fs::read(directory.join("meta.json")).await.unwrap();
        fs::remove_file(directory.join("meta.json")).await.unwrap();
        symlink(outside.join("sentinel"), directory.join("meta.json")).unwrap();
        assert!(fixture.restore(&user, "personal", &id).await.is_err());
        fs::remove_file(directory.join("meta.json")).await.unwrap();
        fs::write(directory.join("meta.json"), metadata_bytes).await.unwrap();
        fs::remove_file(directory.join("payload")).await.unwrap();
        symlink(&outside, directory.join("payload")).unwrap();
        assert!(purge(State(fixture.state.clone()), headers(&user), AxumPath(id), Query(ScopeQuery { scope: "personal".into() })).await.is_err());
        assert_eq!(fs::read(outside.join("sentinel")).await.unwrap(), b"outside");
        assert!(!outside.join("file.txt").exists());
    }

    #[tokio::test]
    async fn purge_reclaims_payload_and_does_not_follow_unknown_children() {
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let root = fixture.write(&user, "personal", "folder/file.txt", b"data").await;
        let id = fixture.trash(&user, "personal", "folder").await.unwrap();
        let directory = root.join(".trash").join(&id);
        fs::write(directory.join("unexpected.txt"), b"keep").await.unwrap();
        assert!(purge(State(fixture.state.clone()), headers(&user), AxumPath(id.clone()), Query(ScopeQuery { scope: "personal".into() })).await.is_err());
        assert!(directory.join("payload/file.txt").is_file());
        fs::remove_file(directory.join("unexpected.txt")).await.unwrap();
        let _ = purge(State(fixture.state.clone()), headers(&user), AxumPath(id), Query(ScopeQuery { scope: "personal".into() })).await.unwrap();
        assert_eq!(compute_dir_size(&root).await, 0);
    }

    #[tokio::test]
    async fn empty_reports_failure_for_a_changed_payload_instead_of_claiming_success() {
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let root = fixture.write(&user, "personal", "folder/file.txt", b"data").await;
        let id = fixture.trash(&user, "personal", "folder").await.unwrap();
        let payload = root.join(".trash").join(id).join("payload");
        fs::write(payload.join("added.txt"), b"new content").await.unwrap();
        let result = empty(State(fixture.state.clone()), headers(&user), Query(ScopeQuery { scope: "personal".into() })).await;
        assert_eq!(result.unwrap_err().status(), StatusCode::CONFLICT);
        assert_eq!(fs::read(payload.join("file.txt")).await.unwrap(), b"data");
        assert_eq!(fs::read(payload.join("added.txt")).await.unwrap(), b"new content");
    }

    #[tokio::test]
    async fn empty_preserves_a_changed_file_and_reports_read_record_failure() {
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let root = fixture.write(&user, "personal", "file.txt", b"original").await;
        let id = fixture.trash(&user, "personal", "file.txt").await.unwrap();
        let payload = root.join(".trash").join(&id).join("payload");
        fs::write(&payload, b"changed length").await.unwrap();
        let response = empty(State(fixture.state.clone()), headers(&user), Query(ScopeQuery { scope: "personal".into() })).await;
        assert_eq!(response.unwrap_err().status(), StatusCode::CONFLICT);
        assert_eq!(fs::read(&payload).await.unwrap(), b"changed length");
        assert!(root.join(".trash").join(id).join("meta.json").exists());
    }

    #[tokio::test]
    async fn expiration_is_scoped_and_incomplete_prepared_entries_are_not_recursively_removed() {
        let fixture = Fixture::new().await;
        let alice = fixture.user("alice", false);
        let bob = fixture.user("bob", false);
        let alice_root = fixture.write(&alice, "personal", "old.txt", b"alice").await;
        let alice_id = fixture.trash(&alice, "personal", "old.txt").await.unwrap();
        fixture.expire(&alice_root, &alice_id).await;
        let bob_root = fixture.write(&bob, "personal", "old.txt", b"bob").await;
        let bob_id = fixture.trash(&bob, "personal", "old.txt").await.unwrap();
        fixture.expire(&bob_root, &bob_id).await;
        let incomplete = alice_root.join(".trash/bbbbbbbbbbbbbbbbbbbbbbbb");
        fs::create_dir(&incomplete).await.unwrap();
        let metadata = Metadata { version: 1, id: "bbbbbbbbbbbbbbbbbbbbbbbb".into(), original_path: "original.txt".into(),
            is_dir: false, size: 5, entry_count: 1, deleted_at: now_unix()-RETENTION_SECONDS-10 };
        fs::write(incomplete.join("meta.json"), serde_json::to_vec(&metadata).unwrap()).await.unwrap();
        fs::write(alice_root.join("original.txt"), b"still at original path").await.unwrap();
        assert_eq!(fixture.restore(&alice, "personal", &alice_id).await.unwrap_err().status(), StatusCode::GONE);
        cleanup_for_scope(&fixture.state, &alice, "personal").await.unwrap();
        assert!(!alice_root.join(".trash").join(alice_id).exists());
        assert!(bob_root.join(".trash").join(bob_id).exists());
        assert!(incomplete.join("meta.json").exists());
        assert_eq!(fs::read(alice_root.join("original.txt")).await.unwrap(), b"still at original path");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn linked_trash_roots_and_nested_expired_payload_links_are_never_followed() {
        use std::os::unix::fs::symlink;
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let outside = ensure_safe_dir(&fixture.directory, Path::new("outside")).await.unwrap();
        fs::write(outside.join("sentinel"), b"outside").await.unwrap();
        let root = fixture.write(&user, "personal", "folder/file.txt", b"private").await;
        symlink(&outside, root.join(".trash")).unwrap();
        assert!(fixture.trash(&user, "personal", "folder").await.is_err());
        assert!(root.join("folder/file.txt").exists());
        assert!(!outside.join("meta.json").exists());
        fs::remove_file(root.join(".trash")).await.unwrap();
        let id = fixture.trash(&user, "personal", "folder").await.unwrap();
        fixture.expire(&root, &id).await;
        let entry = root.join(".trash").join(&id);
        symlink(&outside, entry.join("payload/link")).unwrap();
        cleanup_for_scope(&fixture.state, &user, "personal").await.unwrap();
        assert!(entry.join("payload/file.txt").exists());
        assert!(entry.join("payload/link").symlink_metadata().unwrap().file_type().is_symlink());
        assert_eq!(fs::read(outside.join("sentinel")).await.unwrap(), b"outside");
        let saved = root.join("saved-entry");
        fs::rename(&entry, &saved).await.unwrap();
        symlink(&outside, &entry).unwrap();
        assert!(fixture.restore(&user, "personal", &id).await.is_err());
        cleanup_for_scope(&fixture.state, &user, "personal").await.unwrap();
        assert_eq!(fs::read(outside.join("sentinel")).await.unwrap(), b"outside");
        assert!(saved.join("payload/file.txt").exists());
    }

    #[tokio::test]
    async fn completed_import_scratch_is_removed_without_trashing_the_formal_result_or_parent() {
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let scratch = ".applio-imports/12345678-1234-1234-1234-123456789abc";
        let root = fixture.write(&user, "personal", &format!("{scratch}/input.wav"), b"temporary audio").await;
        fixture.write(&user, "personal", "applio/audios/imported.wav", b"formal result").await;
        fixture.write(&user, "personal", ".applio-imports/keep.txt", b"keep parent contents").await;
        let _guard = fixture.state.root_locks.lock(&scope_lock_key(&user.storage_dir, "personal")).await;
        let result = put(&fixture.state, &user, "personal", Path::new(scratch)).await.unwrap().0;
        assert_eq!(result, serde_json::json!({"ok":true}));
        assert!(!root.join(scratch).exists());
        assert!(!root.join(".trash").exists());
        assert_eq!(fs::read(root.join("applio/audios/imported.wav")).await.unwrap(), b"formal result");
        assert_eq!(fs::read(root.join(".applio-imports/keep.txt")).await.unwrap(), b"keep parent contents");
    }

    #[tokio::test]
    async fn interrupted_import_clears_only_its_owned_reservations_and_chunks_in_root_then_session_order() {
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let bob = fixture.user("bob", false);
        let scratch = ".applio-imports/12345678-1234-1234-1234-123456789abc";
        let root = fixture.write(&user, "personal", &format!("{scratch}/first.wav"), b"uploaded").await;
        let bob_root = fixture.write(&bob, "personal", &format!("{scratch}/bob.wav"), b"bob file").await;
        let active = "111111111111111111111111";
        let bob_active = "222222222222222222222222";
        let unrelated = "333333333333333333333333";
        for (id, owner, target) in [(active, &user, format!("{scratch}/pending.wav")),
            (bob_active, &bob, format!("{scratch}/pending.wav")),
            (unrelated, &user, ".applio-imports/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/pending.wav".into())] {
            sqlx::query("INSERT INTO upload_sessions VALUES(?, ?, ?, 'personal', 'pending.wav', ?, 8, 4, 2, 'unused', ?, ?)")
                .bind(id).bind(&owner.email).bind(&owner.storage_dir).bind(target).bind(now_unix()).bind(now_unix()+60)
                .execute(&fixture.state.db).await.unwrap();
            let chunks = ensure_safe_dir(&fixture.state.chunks_dir, Path::new(id)).await.unwrap();
            fs::write(chunks.join("0.part"), b"part").await.unwrap();
        }
        let session_guard = fixture.state.session_locks.lock(active).await;
        let state = fixture.state.clone();
        let cleanup_user = user.clone();
        let mut cleanup = tokio::spawn(async move {
            let _root = state.root_locks.lock(&scope_lock_key(&cleanup_user.storage_dir, "personal")).await;
            put(&state, &cleanup_user, "personal", Path::new(scratch)).await
        });
        assert!(tokio::time::timeout(Duration::from_millis(30), &mut cleanup).await.is_err());
        drop(session_guard);
        let result = tokio::time::timeout(Duration::from_secs(5), cleanup).await.unwrap().unwrap().unwrap().0;
        assert_eq!(result, serde_json::json!({"ok":true}));
        assert!(!root.join(scratch).exists());
        assert!(!root.join(".trash").exists());
        assert!(!fixture.state.chunks_dir.join(active).exists());
        assert!(fixture.state.chunks_dir.join(bob_active).join("0.part").exists());
        assert!(fixture.state.chunks_dir.join(unrelated).join("0.part").exists());
        assert_eq!(fs::read(bob_root.join(scratch).join("bob.wav")).await.unwrap(), b"bob file");
        let remaining: Vec<String> = sqlx::query_scalar("SELECT upload_id FROM upload_sessions ORDER BY upload_id")
            .fetch_all(&fixture.state.db).await.unwrap();
        assert_eq!(remaining, vec![bob_active.to_string(), unrelated.to_string()]);
        assert_eq!(compute_dir_size(&root).await, 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn scratch_exception_rejects_parent_deeper_public_and_linked_paths() {
        use std::os::unix::fs::symlink;
        let scratch = ".applio-imports/12345678-1234-1234-1234-123456789abc";
        assert!(is_import_scratch("personal", Path::new(scratch)));
        for relative in [".applio-imports", ".applio-imports/../outside", ".applio-imports/not-a-uuid",
            ".applio-imports/12345678-1234-1234-1234-123456789abc/child",
            ".applio-imports/12345678_1234-1234-1234-123456789abc", "other/12345678-1234-1234-1234-123456789abc"] {
            assert!(!is_import_scratch("personal", Path::new(relative)));
        }
        assert!(!is_import_scratch("public", Path::new(scratch)));
        let fixture = Fixture::new().await;
        let user = fixture.user("alice", false);
        let admin = fixture.user("admin", true);
        let root = fixture.write(&user, "personal", &format!("{scratch}/child.wav"), b"normal child").await;
        let child_id = fixture.trash(&user, "personal", &format!("{scratch}/child.wav")).await.unwrap();
        assert!(root.join(".trash").join(child_id).join("payload").is_file());
        assert!(root.join(scratch).is_dir());
        fixture.write(&user, "personal", ".other/file.wav", b"other hidden folder").await;
        let hidden_id = fixture.trash(&user, "personal", ".other").await.unwrap();
        assert!(root.join(".trash").join(hidden_id).join("payload/file.wav").is_file());
        let ordinary = ".applio-imports/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        fixture.write(&user, "personal", ordinary, b"ordinary file").await;
        let ordinary_id = fixture.trash(&user, "personal", ordinary).await.unwrap();
        assert_eq!(fs::read(root.join(".trash").join(ordinary_id).join("payload")).await.unwrap(), b"ordinary file");
        let public_root = fixture.write(&admin, "public", &format!("{scratch}/public.wav"), b"public").await;
        let public_id = fixture.trash(&admin, "public", scratch).await.unwrap();
        assert!(public_root.join(".trash").join(public_id).join("payload/public.wav").is_file());
        let outside = ensure_safe_dir(&fixture.directory, Path::new("outside-scratch")).await.unwrap();
        fs::write(outside.join("sentinel"), b"outside").await.unwrap();
        symlink(&outside, root.join(scratch).join("link")).unwrap();
        let _guard = fixture.state.root_locks.lock(&scope_lock_key(&user.storage_dir, "personal")).await;
        assert!(put(&fixture.state, &user, "personal", Path::new(scratch)).await.is_err());
        assert!(root.join(scratch).join("link").symlink_metadata().unwrap().file_type().is_symlink());
        assert_eq!(fs::read(outside.join("sentinel")).await.unwrap(), b"outside");
    }
}
