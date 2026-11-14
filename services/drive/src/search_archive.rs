use super::*;
use async_zip::{base::write::ZipFileWriter, Compression, ZipEntryBuilder};
use std::{future::Future, io, pin::Pin, task::{Context, Poll}};
use tokio_util::compat::FuturesAsyncWriteCompatExt;

const MAX_RESULTS: usize = 200;
const MAX_ENTRIES: usize = 10_000;
const MAX_DEPTH: usize = 32;

#[derive(Deserialize)]
pub(super) struct ArchiveQuery {
    #[serde(default = "default_scope")]
    scope: String,
    paths: String,
}

struct ArchiveEntry {
    relative: PathBuf,
    name: String,
    metadata: std::fs::Metadata,
}

fn archive_paths(raw: &str) -> Result<Vec<PathBuf>, Response> {
    let paths: Vec<String> = serde_json::from_str(raw).map_err(|_| failure(StatusCode::BAD_REQUEST, "drive.archive_paths_invalid"))?;
    if paths.is_empty() || paths.len() > 100 {
        return Err(failure(StatusCode::BAD_REQUEST, "drive.archive_paths_invalid"));
    }
    let mut relative = Vec::new();
    for path in paths {
        if path.split('/').any(|part| !visible(part) || matches!(part, "." | "..")) {
            return Err(failure(StatusCode::BAD_REQUEST, "drive.archive_paths_invalid"));
        }
        let path = sanitize_rel_path(&path)?;
        if path.as_os_str().is_empty() || path.components().count() > MAX_DEPTH {
            return Err(failure(StatusCode::BAD_REQUEST, "drive.archive_paths_invalid"));
        }
        relative.push(path);
    }
    relative.sort();
    let mut folded = relative.iter().map(|path| path.to_string_lossy().to_lowercase()).collect::<Vec<_>>();
    folded.sort();
    for (index, path) in folded.iter().enumerate() {
        if folded[..index].iter().any(|earlier| path == earlier || path.starts_with(&(earlier.clone() + "/"))) {
            return Err(failure(StatusCode::BAD_REQUEST, "drive.archive_paths_overlap"));
        }
    }
    Ok(relative)
}

async fn prepare_archive(root: &Path, selected: Vec<PathBuf>, limit: usize, depth_limit: usize) -> Result<Vec<ArchiveEntry>, Response> {
    let mut scanned = selected.len();
    let mut pending = selected.into_iter().rev().collect::<Vec<_>>();
    let mut entries = Vec::new();
    let mut names = HashSet::new();
    while let Some(relative) = pending.pop() {
        if relative.components().count() > depth_limit || scanned > limit {
            return Err(failure(StatusCode::PAYLOAD_TOO_LARGE, "drive.archive_too_large"));
        }
        let full = checked_path(root, &relative).await?;
        let metadata = fs::symlink_metadata(&full).await.map_err(|_| failure(StatusCode::CONFLICT, "drive.archive_read_failed"))?;
        if is_link_or_reparse(&metadata) || !(metadata.is_dir() || metadata.is_file()) {
            return Err(failure(StatusCode::FORBIDDEN, "drive.archive_unsafe"));
        }
        let mut name = relative.to_str().ok_or_else(|| failure(StatusCode::BAD_REQUEST, "drive.archive_paths_invalid"))?.replace('\\', "/");
        if !names.insert(name.to_lowercase()) { return Err(failure(StatusCode::BAD_REQUEST, "drive.archive_paths_overlap")); }
        if metadata.is_dir() {
            name.push('/');
            let mut children = Vec::new();
            let mut reader = fs::read_dir(full).await.map_err(|_| failure(StatusCode::CONFLICT, "drive.archive_read_failed"))?;
            while let Some(entry) = reader.next_entry().await.map_err(|_| failure(StatusCode::CONFLICT, "drive.archive_read_failed"))? {
                scanned += 1;
                if scanned > limit { return Err(failure(StatusCode::PAYLOAD_TOO_LARGE, "drive.archive_too_large")); }
                let name = entry.file_name();
                let name = name.to_str().ok_or_else(|| failure(StatusCode::BAD_REQUEST, "drive.archive_paths_invalid"))?;
                if !visible(name) { continue; }
                children.push(relative.join(name));
            }
            children.sort();
            pending.extend(children.into_iter().rev());
        }
        entries.push(ArchiveEntry { relative, name, metadata });
    }
    Ok(entries)
}

fn unchanged(before: &std::fs::Metadata, after: &std::fs::Metadata) -> bool {
    #[cfg(unix)] {
        use std::os::unix::fs::MetadataExt;
        if before.dev() != after.dev() || before.ino() != after.ino() { return false; }
    }
    before.is_file() == after.is_file() && before.is_dir() == after.is_dir()
        && before.len() == after.len() && before.modified().ok() == after.modified().ok()
}

async fn write_archive(state: Arc<DriveState>, root: PathBuf, lock_key: String, entries: Vec<ArchiveEntry>, output: tokio::io::DuplexStream) -> io::Result<()> {
    let mut archive = ZipFileWriter::with_tokio(output).force_zip64();
    for entry in entries {
        if entry.metadata.is_dir() {
            archive.write_entry_whole(ZipEntryBuilder::new(entry.name.into(), Compression::Stored).unix_permissions(0o40755), &[]).await.map_err(io::Error::other)?;
            continue;
        }
        // Keep the mutation lock only until the next checked file is open. A slow
        // download must not reserve every file descriptor or block all uploads.
        let file = {
            let _guard = state.root_locks.lock(&lock_key).await;
            let full = checked_path(&root, &entry.relative).await.map_err(|_| io::Error::other("Archive source changed"))?;
            let mut options = fs::OpenOptions::new(); options.read(true);
            #[cfg(target_os = "linux")] options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
            let file = options.open(full).await?;
            let metadata = file.metadata().await?;
            if !metadata.is_file() || !unchanged(&entry.metadata, &metadata) { return Err(io::Error::other("Archive source changed")); }
            file
        };
        let size = entry.metadata.len();
        let mut source = file.take(size);
        let mut writer = archive.write_entry_stream(ZipEntryBuilder::new(entry.name.into(), Compression::Stored).size(size, size).unix_permissions(0o100644)).await.map_err(io::Error::other)?.compat_write();
        let mut buffer = [0u8; STREAM_BUF_SIZE];
        let mut copied = 0u64;
        loop {
            let amount = source.read(&mut buffer).await?;
            if amount == 0 { break; }
            writer.write_all(&buffer[..amount]).await?;
            copied += amount as u64;
        }
        if copied != size || !unchanged(&entry.metadata, &source.get_ref().metadata().await?) {
            return Err(io::Error::other("Archive source changed"));
        }
        writer.into_inner().close().await.map_err(io::Error::other)?;
    }
    archive.close().await.map_err(io::Error::other)?;
    Ok(())
}

struct ArchiveStream {
    reader: ReaderStream<tokio::io::DuplexStream>,
    task: tokio::task::JoinHandle<io::Result<()>>,
    finished: bool,
}

impl futures_util::Stream for ArchiveStream {
    type Item = io::Result<bytes::Bytes>;
    fn poll_next(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        if this.finished { return Poll::Ready(None); }
        match Pin::new(&mut this.reader).poll_next(context) {
            Poll::Ready(None) => match Pin::new(&mut this.task).poll(context) {
                Poll::Ready(result) => {
                    this.finished = true;
                    match result {
                        Ok(Ok(())) => Poll::Ready(None),
                        Ok(Err(error)) => Poll::Ready(Some(Err(error))),
                        Err(error) => Poll::Ready(Some(Err(io::Error::other(error)))),
                    }
                }
                Poll::Pending => Poll::Pending,
            },
            other => other,
        }
    }
}

impl Drop for ArchiveStream { fn drop(&mut self) { self.task.abort(); } }

fn archive_stream(state: Arc<DriveState>, root: PathBuf, key: String, entries: Vec<ArchiveEntry>) -> ArchiveStream {
    let (input, output) = tokio::io::duplex(STREAM_BUF_SIZE);
    ArchiveStream { reader: ReaderStream::with_capacity(input, STREAM_BUF_SIZE), task: tokio::spawn(write_archive(state, root, key, entries, output)), finished: false }
}

pub(super) async fn archive(
    State(state): State<Arc<DriveState>>, headers: HeaderMap, Query(query): Query<ArchiveQuery>,
) -> Result<Response, Response> {
    let user = extract_auth_user(&headers)?;
    let selected = archive_paths(&query.paths)?;
    let key = scope_lock_key(&user.storage_dir, &query.scope);
    let (root, entries) = {
        let _guard = state.root_locks.lock(&key).await;
        let root = state.resolve_scope_root(&user, &query.scope, false).await?;
        let entries = prepare_archive(&root, selected, MAX_ENTRIES, MAX_DEPTH).await?;
        (root, entries)
    };
    let stream = archive_stream(state, root, key, entries);
    Ok(Response::builder().header(header::CONTENT_TYPE, "application/zip")
        .header(header::CONTENT_DISPOSITION, "attachment; filename=\"open-service.zip\"")
        .header(header::CACHE_CONTROL, "no-store").header("x-content-type-options", "nosniff")
        .body(Body::from_stream(stream)).unwrap())
}

#[derive(Default, Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    #[default]
    All,
    Audio,
    Video,
    Image,
    Model,
    Document,
    Folder,
}

#[derive(Deserialize)]
pub(super) struct SearchQuery {
    #[serde(default = "default_scope")]
    scope: String,
    #[serde(default)]
    q: String,
    #[serde(default)]
    kind: Kind,
}

#[derive(Serialize)]
pub(super) struct SearchResponse {
    scope: String,
    query: String,
    items: Vec<FileItem>,
    truncated: bool,
    scanned_entries: usize,
}

fn failure(status: StatusCode, code: &str) -> Response {
    i18n::error_code(status, code, serde_json::json!({}))
}

fn visible(name: &str) -> bool {
    !name.starts_with('.') && !name.ends_with(".assembling") && validate_filename(name).is_ok()
}

impl Kind {
    fn matches(self, name: &str, directory: bool) -> bool {
        if matches!(self, Self::All) { return true; }
        if directory { return matches!(self, Self::Folder); }
        let extension = name.rsplit_once('.').map(|(_, extension)| extension).unwrap_or("").to_ascii_lowercase();
        let extensions: &[&str] = match self {
            Self::Audio => &["wav", "mp3", "flac", "ogg", "opus", "m4a", "aac", "alac", "wma", "aiff", "ac3"],
            Self::Video => &["mp4", "webm", "mkv", "mov", "avi", "m4v", "mpeg", "mpg", "wmv"],
            Self::Image => &["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "svg", "tif", "tiff", "ico", "heic"],
            Self::Model => &["pth", "pt", "onnx", "index", "ckpt", "safetensors"],
            Self::Document => &["pdf", "doc", "docx", "odt", "rtf", "txt", "md", "csv", "tsv", "json", "yaml", "yml", "xml", "html", "xls", "xlsx", "ods", "ppt", "pptx", "odp", "epub"],
            _ => &[],
        };
        extensions.contains(&extension.as_str())
    }
}

pub(super) async fn search(
    State(state): State<Arc<DriveState>>, headers: HeaderMap, Query(query): Query<SearchQuery>,
) -> Result<Json<SearchResponse>, Response> {
    let user = extract_auth_user(&headers)?;
    let text = query.q.trim().to_string();
    if text.chars().count() > 120 {
        return Err(failure(StatusCode::BAD_REQUEST, "drive.search_query_long"));
    }
    let _guard = state.root_locks.lock(&scope_lock_key(&user.storage_dir, &query.scope)).await;
    let root = state.resolve_scope_root(&user, &query.scope, false).await?;
    Ok(Json(search_tree(&root, query.scope, text, query.kind, MAX_ENTRIES, MAX_DEPTH).await?))
}

async fn search_tree(root: &Path, scope: String, query: String, kind: Kind, entry_limit: usize, depth_limit: usize) -> Result<SearchResponse, Response> {
    verify_existing_chain(root).await?;
    let needle = query.to_lowercase();
    let mut result = SearchResponse { scope, query, items: Vec::new(), truncated: false, scanned_entries: 0 };
    let mut pending = vec![(PathBuf::new(), 0usize)];
    while let Some((relative, depth)) = pending.pop() {
        let Ok(directory) = checked_path(root, &relative).await else { result.truncated = true; continue; };
        let Ok(mut reader) = fs::read_dir(directory).await else { result.truncated = true; continue; };
        let mut children = Vec::new();
        loop {
            let entry = match reader.next_entry().await {
                Ok(Some(entry)) => entry,
                Ok(None) => break,
                Err(_) => { result.truncated = true; break; }
            };
            if result.scanned_entries >= entry_limit { result.truncated = true; break; }
            result.scanned_entries += 1;
            if let Some(name) = entry.file_name().to_str().filter(|name| visible(name)) {
                children.push((name.to_string(), relative.join(name)));
            }
        }
        children.sort_by(|a, b| a.0.cmp(&b.0));
        let mut directories = Vec::new();
        for (name, item_relative) in children {
            let Ok(full) = checked_path(root, &item_relative).await else { continue; };
            let Ok(meta) = fs::symlink_metadata(&full).await else { continue; };
            if is_link_or_reparse(&meta) || !(meta.is_dir() || meta.is_file()) { continue; }
            if name.to_lowercase().contains(&needle) && kind.matches(&name, meta.is_dir()) {
                if result.items.len() == MAX_RESULTS { result.truncated = true; break; }
                result.items.push(FileItem {
                    name, rel_path: item_relative.to_string_lossy().replace('\\', "/"), is_dir: meta.is_dir(),
                    size: if meta.is_dir() { 0 } else { meta.len() },
                    modified_at: meta.modified().ok().and_then(|value| value.duration_since(UNIX_EPOCH).ok()).map(|value| value.as_secs()).unwrap_or(0),
                });
            }
            if meta.is_dir() {
                if depth + 1 >= depth_limit {
                    match fs::read_dir(&full).await {
                        Ok(mut entries) => if !matches!(entries.next_entry().await, Ok(None)) { result.truncated = true; },
                        Err(_) => result.truncated = true,
                    }
                } else { directories.push((item_relative, depth + 1)); }
            }
        }
        pending.extend(directories.into_iter().rev());
        if result.scanned_entries >= entry_limit {
            result.truncated |= !pending.is_empty();
            break;
        }
        if result.items.len() == MAX_RESULTS && result.truncated { break; }
    }
    result.items.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.rel_path.to_lowercase().cmp(&b.rel_path.to_lowercase())).then_with(|| a.rel_path.cmp(&b.rel_path)));
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::TryStreamExt;

    struct Fixture { root: PathBuf, state: Arc<DriveState> }
    impl Fixture {
        async fn new() -> Self {
            let root = project_root().join("target/drive-tests").join(format!("search-archive-{}", rand::random::<u64>()));
            ensure_safe_dir(&project_root(), root.strip_prefix(project_root()).unwrap()).await.unwrap();
            let db = SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
            init_drive_db(&db).await.unwrap();
            let storage_root = ensure_safe_dir(&root, Path::new("storage")).await.unwrap();
            let chunks_dir = ensure_safe_dir(&root, Path::new("chunks")).await.unwrap();
            Self {root, state:Arc::new(DriveState {db,storage_root,chunks_dir,chunk_size:8,max_share_days:7,
                root_locks:Arc::new(KeyedLocks::default()),session_locks:Arc::new(KeyedLocks::default()),display_usage_cache:Arc::new(DisplayUsageCache::default())})}
        }
        async fn user(&self, scope: &str) -> PathBuf {
            self.state.resolve_scope_root(&extract_auth_user(&headers()).unwrap(),scope,false).await.unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            if self.root.starts_with(project_root().join("target/drive-tests")) && self.root.file_name().unwrap().to_string_lossy().starts_with("search-archive-") {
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
    fn query(scope: &str, q: &str, kind: Kind) -> Query<SearchQuery> { Query(SearchQuery{scope:scope.into(),q:q.into(),kind}) }

    #[tokio::test]
    async fn search_is_recursive_typed_and_scoped_without_exposing_hidden_or_links() {
        let fixture = Fixture::new().await;
        let personal = fixture.user("personal").await;
        let public = fixture.user("public").await;
        fs::create_dir_all(personal.join("music/deep")).await.unwrap();
        fs::create_dir(personal.join(".trash")).await.unwrap();
        fs::create_dir_all(fixture.state.storage_root.join("users/bob")).await.unwrap();
        for (path, data) in [(personal.join("music/deep/人声.WAV"),b"audio".as_slice()),(personal.join("music/人声.pdf"),b"pdf"),(personal.join(".trash/人声.wav"),b"trash"),
            (personal.join("人声.assembling"),b"temporary"),(public.join("人声-public.mp3"),b"public"),(fixture.state.storage_root.join("users/bob/人声-bob.wav"),b"bob")] {
            fs::write(path,data).await.unwrap();
        }
        #[cfg(unix)] std::os::unix::fs::symlink(public.join("人声-public.mp3"),personal.join("人声-link.wav")).unwrap();
        let result = search(State(fixture.state.clone()),headers(),query("personal"," 人声 ",Kind::Audio)).await.unwrap().0;
        assert_eq!(result.query,"人声"); assert_eq!(result.items.len(),1); assert_eq!(result.items[0].rel_path,"music/deep/人声.WAV"); assert!(!result.truncated);
        fs::write(personal.join("wav"),b"no extension").await.unwrap();
        assert_eq!(search(State(fixture.state.clone()),headers(),query("personal","",Kind::Audio)).await.unwrap().0.items.len(),1);
        let shared = search(State(fixture.state.clone()),headers(),query("public","",Kind::Audio)).await.unwrap().0;
        assert_eq!(shared.items.len(),1); assert_eq!(shared.items[0].rel_path,"人声-public.mp3");
        assert_eq!(search(State(fixture.state.clone()),HeaderMap::new(),query("personal","",Kind::All)).await.err().unwrap().status(),StatusCode::UNAUTHORIZED);
        assert_eq!(search(State(fixture.state.clone()),headers(),query("other","",Kind::All)).await.err().unwrap().status(),StatusCode::BAD_REQUEST);
        assert_eq!(search(State(fixture.state.clone()),headers(),query("personal",&"界".repeat(121),Kind::All)).await.err().unwrap().status(),StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn search_reports_result_traversal_and_depth_limits() {
        let fixture=Fixture::new().await; let root=fixture.user("personal").await;
        for index in 0..201 { fs::write(root.join(format!("{index:03}.txt")),b"data").await.unwrap(); }
        let result=search_tree(&root,"personal".into(),"".into(),Kind::Document,MAX_ENTRIES,MAX_DEPTH).await.unwrap();
        assert_eq!(result.items.len(),MAX_RESULTS); assert!(result.truncated);
        assert_eq!(result.items[0].name,"000.txt"); assert_eq!(result.items[199].name,"199.txt");
        let result=search_tree(&root,"personal".into(),"absent".into(),Kind::All,3,MAX_DEPTH).await.unwrap();
        assert_eq!(result.scanned_entries,3); assert!(result.truncated);
        let deep=root.join("nested"); fs::create_dir_all(deep.join("one/two")).await.unwrap(); fs::write(deep.join("one/two/deep.wav"),b"audio").await.unwrap();
        let result=search_tree(&deep,"personal".into(),"deep".into(),Kind::All,MAX_ENTRIES,2).await.unwrap();
        assert!(result.items.is_empty()); assert!(result.truncated);
    }

    fn archive_query(scope: &str, paths: &[&str]) -> Query<ArchiveQuery> {
        Query(ArchiveQuery { scope:scope.into(), paths:serde_json::to_string(paths).unwrap() })
    }

    fn decode_zip(data: &[u8]) -> std::process::Output {
        use std::io::Write;
        let script = r#"import io,json,sys,zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    assert archive.testzip() is None
    print(json.dumps([{'name':entry.filename,'data':archive.read(entry).hex(),'directory':entry.is_dir(),'compression':entry.compress_type,'utf8':bool(entry.flag_bits&2048),'version':entry.extract_version} for entry in archive.infolist()]))
"#;
        let mut child = std::process::Command::new("python3").args(["-B","-c",script])
            .current_dir(project_root()).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(data).unwrap();
        child.wait_with_output().unwrap()
    }

    #[tokio::test]
    async fn zip_is_store_zip64_and_decodes_unicode_empty_folders_and_crc_independently() {
        let fixture=Fixture::new().await; let root=fixture.user("personal").await;
        fs::create_dir_all(root.join("专辑/空目录")).await.unwrap();
        fs::create_dir(root.join("专辑/.trash")).await.unwrap();
        let payload=b"CRC independent audio payload 123456789";
        fs::write(root.join("专辑/人声.wav"),payload).await.unwrap();
        fs::write(root.join("专辑/.trash/secret.txt"),b"hidden").await.unwrap();
        fs::write(root.join("说明.md"),"说明".as_bytes()).await.unwrap();
        let response=archive(State(fixture.state.clone()),headers(),archive_query("personal",&["专辑","说明.md"])).await.unwrap();
        assert_eq!(response.headers()[header::CONTENT_TYPE],"application/zip");
        assert!(response.headers()[header::CONTENT_DISPOSITION].to_str().unwrap().contains("attachment"));
        let bytes=axum::body::to_bytes(response.into_body(),1024*1024).await.unwrap();
        let decoded=decode_zip(&bytes); assert!(decoded.status.success(),"{}",String::from_utf8_lossy(&decoded.stderr));
        let rows:serde_json::Value=serde_json::from_slice(&decoded.stdout).unwrap();
        assert_eq!(rows.as_array().unwrap().iter().map(|row|row["name"].as_str().unwrap()).collect::<Vec<_>>(),["专辑/","专辑/人声.wav","专辑/空目录/","说明.md"]);
        assert_eq!(rows[1]["data"],hex::encode(payload)); assert_eq!(rows[2]["directory"],true);
        for row in rows.as_array().unwrap() { assert_eq!(row["compression"],0); assert_eq!(row["utf8"],true); }
        assert!(bytes.windows(4).any(|value| value==b"PK\x06\x06"),"The library must emit a Zip64 end record");
        let mut damaged=bytes.to_vec(); let index=damaged.windows(payload.len()).position(|part|part==payload).unwrap(); damaged[index]^=1;
        assert!(!decode_zip(&damaged).status.success(),"The independent decoder must reject a payload with a bad CRC");
        let public=fixture.user("public").await; fs::write(public.join("shared.txt"),b"shared").await.unwrap();
        let response=archive(State(fixture.state.clone()),headers(),archive_query("public",&["shared.txt"])).await.unwrap();
        assert!(decode_zip(&axum::body::to_bytes(response.into_body(),1024*1024).await.unwrap()).status.success(),"Ordinary friends may archive public files");
    }

    #[tokio::test]
    async fn zip_rejects_traversal_overlap_aliases_hidden_and_unbounded_selections_before_streaming() {
        for raw in [r#"[]"#,r#"["../escape"]"#,r#"["/absolute"]"#,r#"[".trash"]"#,r#"["folder/.trash/secret"]"#,
            r#"["folder//file"]"#,r#"["folder/./file"]"#,r#"["folder\\file"]"#,r#"["file:stream"]"#,
            r#"["folder","folder/one.wav"]"#,r#"["a","a-b","a/child"]"#,r#"["Folder","folder"]"#,r#"["same","same"]"#,"not-json"] {
            assert!(archive_paths(raw).is_err(),"{raw}");
        }
        assert!(archive_paths(&serde_json::to_string(&vec!["item";101]).unwrap()).is_err());
        let fixture=Fixture::new().await; let root=fixture.user("personal").await;
        fs::create_dir(root.join("folder")).await.unwrap(); fs::write(root.join("folder/one.wav"),b"one").await.unwrap(); fs::write(root.join("folder/two.wav"),b"two").await.unwrap();
        assert_eq!(prepare_archive(&root,vec!["folder".into()],2,MAX_DEPTH).await.err().unwrap().status(),StatusCode::PAYLOAD_TOO_LARGE);
        fs::create_dir_all(root.join("folder/deep/next")).await.unwrap();
        assert_eq!(prepare_archive(&root,vec!["folder".into()],MAX_ENTRIES,2).await.err().unwrap().status(),StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(archive(State(fixture.state.clone()),HeaderMap::new(),archive_query("personal",&["folder"])).await.err().unwrap().status(),StatusCode::UNAUTHORIZED);
        assert_eq!(archive(State(fixture.state.clone()),headers(),archive_query("other",&["folder"])).await.err().unwrap().status(),StatusCode::BAD_REQUEST);
        #[cfg(unix)] {
            let external=fixture.root.join("external.txt"); fs::write(&external,b"private external content").await.unwrap();
            std::os::unix::fs::symlink(&external,root.join("folder/link.wav")).unwrap();
            assert!(archive(State(fixture.state.clone()),headers(),archive_query("personal",&["folder"])).await.is_err());
            assert!(archive(State(fixture.state.clone()),headers(),archive_query("personal",&["folder/link.wav"])).await.is_err());
            fs::remove_file(root.join("folder/link.wav")).await.unwrap();
            fs::write(root.join("folder/One.wav"),b"case alias").await.unwrap();
            let names=std::fs::read_dir(root.join("folder")).unwrap().map(|entry|entry.unwrap().file_name()).collect::<Vec<_>>();
            // Docker Desktop may bind the fixture directory from Windows.
            if names.contains(&"One.wav".into()) && names.contains(&"one.wav".into()) {
                assert_eq!(archive(State(fixture.state.clone()),headers(),archive_query("personal",&["folder"])).await.err().unwrap().status(),StatusCode::BAD_REQUEST);
            }
            fs::remove_file(root.join("folder/One.wav")).await.unwrap();
            if let Ok(_socket)=std::os::unix::net::UnixListener::bind(root.join("folder/socket")) {
                assert_eq!(archive(State(fixture.state.clone()),headers(),archive_query("personal",&["folder"])).await.err().unwrap().status(),StatusCode::FORBIDDEN);
            }
            assert_eq!(fs::read(external).await.unwrap(),b"private external content");
        }
    }

    #[tokio::test]
    async fn zip_disconnect_stops_large_file_producer_without_holding_the_scope_lock() {
        let fixture=Fixture::new().await; let root=fixture.user("personal").await;
        let large=root.join("large.wav"); let size=u32::MAX as u64+4096;
        File::create(&large).await.unwrap().set_len(size).await.unwrap();
        let entries=prepare_archive(&root,vec!["large.wav".into()],MAX_ENTRIES,MAX_DEPTH).await.unwrap();
        let key=scope_lock_key("alice","personal");
        let mut stream=archive_stream(fixture.state.clone(),root.clone(),key.clone(),entries);
        let mut prefix=Vec::new();
        while prefix.len()<128 { prefix.extend(stream.next().await.unwrap().unwrap()); }
        assert!(prefix.windows(8).any(|bytes|bytes==size.to_le_bytes()),"The large file's size must survive the Zip64 local-header hint");
        assert!(!stream.task.is_finished(),"Bounded output must apply backpressure instead of reading the whole file");
        let guard=tokio::time::timeout(Duration::from_secs(1),fixture.state.root_locks.lock(&key)).await.expect("A slow archive must not block uploads"); drop(guard);
        let producer=stream.task.abort_handle(); drop(stream);
        tokio::time::timeout(Duration::from_secs(1),async { while !producer.is_finished() { tokio::task::yield_now().await; } }).await.expect("Disconnect must abort the producer");
        #[cfg(target_os="linux")] {
            let mut descriptors=fs::read_dir("/proc/self/fd").await.unwrap();
            while let Some(descriptor)=descriptors.next_entry().await.unwrap() { assert_ne!(fs::read_link(descriptor.path()).await.ok(),Some(large.clone()),"The cancelled archive must release its current file"); }
        }
        assert_eq!(fs::metadata(&large).await.unwrap().len(),size);
    }

    #[tokio::test]
    async fn zip_source_changes_fail_the_stream_instead_of_publishing_a_complete_archive() {
        let fixture=Fixture::new().await; let root=fixture.user("personal").await;
        fs::write(root.join("one.txt"),b"original").await.unwrap();
        let entries=prepare_archive(&root,vec!["one.txt".into()],MAX_ENTRIES,MAX_DEPTH).await.unwrap();
        fs::write(root.join("one.txt"),b"changed length").await.unwrap();
        let stream=archive_stream(fixture.state.clone(),root,scope_lock_key("alice","personal"),entries);
        assert!(stream.try_collect::<Vec<_>>().await.is_err());
    }

    #[tokio::test]
    async fn http_queries_decode_unicode_and_json_and_reject_unknown_kinds() {
        use tower::ServiceExt;
        let fixture=Fixture::new().await; let root=fixture.user("personal").await;
        fs::write(root.join("人声.wav"),b"encoded query audio").await.unwrap();
        let router=Router::new().route("/search",get(search)).route("/archive",get(archive)).with_state(fixture.state.clone());
        let encode=|value:&str| value.as_bytes().iter().map(|byte|format!("%{byte:02X}")).collect::<String>();
        let call=|url:String| {
            let mut request=Request::builder().uri(url).body(Body::empty()).unwrap();
            *request.headers_mut()=headers(); request
        };
        let response=router.clone().oneshot(call(format!("/search?scope=personal&kind=audio&q={}",encode("人声")))).await.unwrap();
        assert_eq!(response.status(),StatusCode::OK);
        let data:serde_json::Value=serde_json::from_slice(&axum::body::to_bytes(response.into_body(),1024*1024).await.unwrap()).unwrap();
        assert_eq!(data["items"][0]["rel_path"],"人声.wav");
        assert_eq!(router.clone().oneshot(call("/search?kind=unknown".into())).await.unwrap().status(),StatusCode::BAD_REQUEST);
        let response=router.clone().oneshot(call(format!("/archive?scope=personal&paths={}",encode(r#"["人声.wav"]"#)))).await.unwrap();
        assert_eq!(response.status(),StatusCode::OK);
        assert!(decode_zip(&axum::body::to_bytes(response.into_body(),1024*1024).await.unwrap()).status.success());
        assert_eq!(router.oneshot(call("/archive?paths=not-json".into())).await.unwrap().status(),StatusCode::BAD_REQUEST);
    }
}
