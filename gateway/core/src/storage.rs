use std::{
    path::{Component, Path, PathBuf},
    sync::OnceLock,
};

use axum::{http::StatusCode, response::Response};
use serde::Deserialize;
use tokio::fs;

use crate::{err_resp, AppState, SessionUser};

pub const LOCAL_MEDIA_FORMATS: &str =
    "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,wav,mp3,flac,aac,avi,flv,mpegts";

struct RuntimePaths {
    project_root: PathBuf,
    runtime_dir: PathBuf,
}

static RUNTIME_PATHS: OnceLock<RuntimePaths> = OnceLock::new();

pub fn project_root() -> PathBuf {
    RUNTIME_PATHS
        .get()
        .map(|paths| paths.project_root.clone())
        .unwrap_or_else(|| {
            let source = Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .and_then(Path::parent)
                .expect("core must be inside the project workspace")
                .to_path_buf();
            if source.is_dir() {
                source
            } else {
                std::env::current_exe()
                    .ok()
                    .and_then(|exe| exe.parent().map(Path::to_path_buf))
                    .unwrap_or(source)
            }
        })
}

fn runtime_dir() -> PathBuf {
    RUNTIME_PATHS
        .get()
        .map(|paths| paths.runtime_dir.clone())
        .unwrap_or_else(|| {
            if cfg!(test) {
                project_root().join("target").join("test-data")
            } else {
                project_root().join("storage").join("runtime")
            }
        })
}

fn boundary_error(message: &str) -> Response {
    err_resp(StatusCode::FORBIDDEN, message)
}

pub fn is_link_metadata(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}

fn absolute_path(path: &Path, anchor: &Path) -> Result<PathBuf, Response> {
    let path = if path.is_absolute() {
        path.to_path_buf()
    } else {
        anchor.join(path)
    };
    if path
        .components()
        .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(boundary_error("目录路径不能包含上级目录"));
    }
    let path: PathBuf = path
        .components()
        .filter(|part| !matches!(part, Component::CurDir))
        .collect();
    if !path.starts_with(anchor) {
        return Err(boundary_error("业务目录必须位于项目目录内"));
    }
    Ok(path)
}

fn relative_parts(relative: &str, allow_empty: bool) -> Result<Vec<&str>, Response> {
    if relative.split('/').any(|part| part.eq_ignore_ascii_case(".trash")) {
        return Err(crate::i18n::error_code(StatusCode::FORBIDDEN, "drive.trash_protected", serde_json::json!({})));
    }
    if relative.is_empty() && allow_empty {
        return Ok(Vec::new());
    }
    if relative.is_empty()
        || relative.contains(['\\', ':', '\0'])
        || relative
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        || Path::new(relative)
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(err_resp(
            StatusCode::BAD_REQUEST,
            "请输入项目内的有效相对路径",
        ));
    }
    Ok(relative.split('/').collect())
}

async fn checked_directory_chain(path: &Path) -> Result<(), Response> {
    // Check from the volume root toward the target. Checking only the last
    // component would already follow a junction in an earlier component.
    let ancestors: Vec<_> = path.ancestors().collect();
    for ancestor in ancestors.into_iter().rev() {
        let metadata = fs::symlink_metadata(ancestor)
            .await
            .map_err(|_| err_resp(StatusCode::NOT_FOUND, "业务目录不存在或不可访问"))?;
        if is_link_metadata(&metadata) || !metadata.is_dir() {
            return Err(boundary_error("业务路径不能经过链接、目录联接或非目录节点"));
        }
    }
    Ok(())
}

async fn checked_root(root: &Path) -> Result<PathBuf, Response> {
    let root = absolute_path(root, &project_root())?;
    checked_directory_chain(&root).await?;
    Ok(root)
}

async fn create_relative_dirs(root: PathBuf, parts: &[&str]) -> Result<PathBuf, Response> {
    let mut path = root;
    for part in parts {
        path.push(part);
        let metadata = match fs::symlink_metadata(&path).await {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                match fs::create_dir(&path).await {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(_) => {
                        return Err(err_resp(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "无法创建业务子目录",
                        ))
                    }
                }
                fs::symlink_metadata(&path)
                    .await
                    .map_err(|_| err_resp(StatusCode::INTERNAL_SERVER_ERROR, "无法验证新建目录"))?
            }
            Err(_) => return Err(boundary_error("无法检查业务子目录")),
        };
        if is_link_metadata(&metadata) || !metadata.is_dir() {
            return Err(boundary_error("业务子目录不能是链接或目录联接"));
        }
    }
    Ok(path)
}

pub async fn ensure_safe_dir(root: &Path, relative: &str) -> Result<PathBuf, Response> {
    let parts = relative_parts(relative, true)?;
    create_relative_dirs(checked_root(root).await?, &parts).await
}

#[cfg(test)]
pub async fn safe_existing_dir(root: &Path, relative: &str) -> Result<PathBuf, Response> {
    let parts = relative_parts(relative, true)?;
    let mut path = checked_root(root).await?;
    for part in parts {
        path.push(part);
        let metadata = fs::symlink_metadata(&path)
            .await
            .map_err(|_| err_resp(StatusCode::NOT_FOUND, "业务子目录不存在"))?;
        if is_link_metadata(&metadata) || !metadata.is_dir() {
            return Err(boundary_error("业务路径不能经过链接或目录联接"));
        }
    }
    Ok(path)
}

pub async fn ensure_safe_file(root: &Path, relative: &str) -> Result<PathBuf, Response> {
    let parts = relative_parts(relative, false)?;
    let parent = create_relative_dirs(checked_root(root).await?, &parts[..parts.len() - 1]).await?;
    let file = parent.join(parts[parts.len() - 1]);
    match fs::symlink_metadata(&file).await {
        Ok(metadata) if is_link_metadata(&metadata) || !metadata.is_file() => {
            Err(boundary_error("业务文件不能是链接或目录联接"))
        }
        Ok(_) => Ok(file),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(file),
        Err(_) => Err(boundary_error("无法检查业务文件路径")),
    }
}

pub async fn configure_runtime(project: PathBuf, runtime: PathBuf) -> Result<(), Response> {
    if !project.is_absolute() {
        return Err(boundary_error("项目目录必须是绝对路径"));
    }
    let project: PathBuf = project
        .components()
        .filter(|part| !matches!(part, Component::CurDir))
        .collect();
    if project
        .components()
        .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(boundary_error("项目目录不能包含上级目录"));
    }
    checked_directory_chain(&project).await?;
    let runtime = absolute_path(&runtime, &project)?;
    if let Some(paths) = RUNTIME_PATHS.get() {
        return if paths.project_root == project && paths.runtime_dir == runtime {
            Ok(())
        } else {
            Err(boundary_error("运行时目录已初始化，不能改绑项目边界"))
        };
    }
    let relative = runtime
        .strip_prefix(&project)
        .map_err(|_| boundary_error("临时目录超出项目目录"))?
        .components()
        .map(|part| {
            part.as_os_str()
                .to_str()
                .ok_or_else(|| boundary_error("临时目录编码无效"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let runtime = create_relative_dirs(project.clone(), &relative).await?;
    for child in [
        "home",
        "config",
        "cache",
        "python-cache",
        "cache/node",
        "cache/huggingface",
        "cache/torch",
    ] {
        create_relative_dirs(runtime.clone(), &relative_parts(child, false)?).await?;
    }
    RUNTIME_PATHS
        .set(RuntimePaths {
            project_root: project,
            runtime_dir: runtime,
        })
        .map_err(|_| boundary_error("运行时目录初始化冲突"))
}

pub fn scoped_command(program: &str) -> tokio::process::Command {
    #[cfg(windows)]
    let executable = if program == "yt-dlp" {
        project_root()
            .join("tools")
            .join("yt-dlp")
            .join("yt-dlp.exe")
    } else {
        PathBuf::from(program)
    };
    #[cfg(not(windows))]
    let executable = PathBuf::from(program);
    let mut command = tokio::process::Command::new(executable);
    let runtime = runtime_dir();
    command
        .current_dir(project_root())
        .kill_on_drop(true)
        .env_remove("FFREPORT")
        .env("TMP", &runtime)
        .env("TEMP", &runtime)
        .env("TMPDIR", &runtime)
        .env("HOME", runtime.join("home"))
        .env("XDG_CONFIG_HOME", runtime.join("config"))
        .env("XDG_CACHE_HOME", runtime.join("cache"))
        .env("PYTHONPYCACHEPREFIX", runtime.join("python-cache"))
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env("NODE_COMPILE_CACHE", runtime.join("cache").join("node"))
        .env("HF_HOME", runtime.join("cache").join("huggingface"))
        .env("TORCH_HOME", runtime.join("cache").join("torch"));
    command
}

pub fn local_media_command(program: &str) -> tokio::process::Command {
    let mut command = scoped_command(program);
    command.kill_on_drop(true).args([
        "-protocol_whitelist",
        "file,pipe",
        "-format_whitelist",
        LOCAL_MEDIA_FORMATS,
    ]);
    command
}

pub async fn safe_user_input(root: &Path, relative: &str) -> Result<PathBuf, Response> {
    let parts = relative_parts(relative, false)?;
    let mut path = checked_root(root).await?;
    for (index, part) in parts.iter().enumerate() {
        path.push(part);
        let metadata = fs::symlink_metadata(&path)
            .await
            .map_err(|_| err_resp(StatusCode::NOT_FOUND, "输入文件不存在"))?;
        if is_link_metadata(&metadata) {
            return Err(boundary_error("文件路径不能经过链接或目录联接"));
        }
        if index == parts.len() - 1 {
            if !metadata.is_file() {
                return Err(err_resp(StatusCode::BAD_REQUEST, "请选择文件"));
            }
        } else if !metadata.is_dir() {
            return Err(err_resp(StatusCode::BAD_REQUEST, "文件父路径不是目录"));
        }
    }
    Ok(path)
}

pub async fn create_job_dir(storage_root: &Path) -> Result<(String, PathBuf), Response> {
    let root = ensure_safe_dir(storage_root, "jobs_tmp").await?;
    for _ in 0..8 {
        let id = crate::generate_session_token();
        let path = root.join(&id);
        match fs::create_dir(&path).await {
            Ok(()) => return Ok((id.clone(), ensure_safe_dir(&root, &id).await?)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => {
                return Err(err_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "无法分配任务目录",
                ))
            }
        }
    }
    Err(err_resp(
        StatusCode::INTERNAL_SERVER_ERROR,
        "无法分配任务编号",
    ))
}

#[derive(Debug, Deserialize)]
pub struct CommittedFile {
    pub filename: String,
    pub rel_path: String,
    pub size: u64,
}

pub async fn commit_staged(
    state: &AppState,
    user: &SessionUser,
    job_id: &str,
    filename: &str,
    target_dir: &str,
) -> Result<CommittedFile, Response> {
    if job_id.len() != 64
        || !job_id.bytes().all(|byte| byte.is_ascii_hexdigit())
        || filename.is_empty()
        || filename.contains(['/', '\\', ':', '\0'])
        || matches!(filename, "." | "..")
    {
        return Err(err_resp(StatusCode::BAD_REQUEST, "无效的任务产物路径"));
    }
    let response = state
        .http_client
        .post(format!(
            "{}/api/drive/internal/commit",
            state.drive_internal_url
        ))
        .header("X-Auth-Email", &user.email)
        .header("X-Auth-Role", &user.role)
        .header("X-Auth-Storage-Dir", &user.storage_dir)
        .header("X-Auth-Quota-GB", user.quota_gb.to_string())
        .header("x-open-service-locale", crate::i18n::current().as_str())
        .json(&serde_json::json!({
            "staged_rel_path": format!("jobs_tmp/{job_id}/{filename}"),
            "target_dir": target_dir,
            "filename": filename,
            "scope": "personal"
        }))
        .send()
        .await
        .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "无法将任务产物存入网盘"))?;
    let status = response.status();
    if !status.is_success() {
        let body = response
            .json::<serde_json::Value>()
            .await
            .unwrap_or_else(|_| serde_json::json!({"error":"无法将任务产物存入网盘"}));
        return Err(crate::i18n::upstream_error(
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
            body,
        ));
    }
    response
        .json::<CommittedFile>()
        .await
        .map_err(|_| err_resp(StatusCode::BAD_GATEWAY, "网盘返回的产物信息无效"))
}

#[cfg(test)]
pub async fn test_dir(label: &str) -> PathBuf {
    ensure_safe_dir(
        &project_root(),
        &format!(
            "target/test-data/{label}-{}",
            crate::generate_session_token()
        ),
    )
    .await
    .unwrap()
}

#[cfg(test)]
pub async fn test_directory_link(target: &Path, link: &Path) {
    #[cfg(windows)]
    {
        let output = scoped_command("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "cannot create test junction: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
}

#[cfg(test)]
pub async fn remove_test_directory_link(link: &Path) {
    #[cfg(windows)]
    fs::remove_dir(link).await.unwrap();
    #[cfg(unix)]
    fs::remove_file(link).await.unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_windows_absolute_and_traversing_paths() {
        for path in [
            "F:/other/audio.wav",
            "C:audio.wav",
            "//server/share/a.wav",
            "\\\\server\\a.wav",
            "../a.wav",
            "folder/../a.wav",
            "a.wav:stream",
            "/a.wav",
            "folder\\a.wav",
            ".trash/item/payload",
            "folder/.TrAsH/item",
        ] {
            assert!(
                safe_user_input(Path::new("."), path).await.is_err(),
                "accepted {path}"
            );
        }
    }

    #[tokio::test]
    async fn accepts_existing_file_but_rejects_outside_symlink() {
        let base = test_dir("path").await;
        let root = ensure_safe_dir(&base, "user").await.unwrap();
        fs::write(root.join("audio.wav"), b"data").await.unwrap();
        assert!(safe_user_input(&root, "audio.wav").await.is_ok());
        assert!(safe_user_input(&root, "missing.wav").await.is_err());
        #[cfg(unix)]
        {
            fs::write(base.join("outside.wav"), b"private")
                .await
                .unwrap();
            std::os::unix::fs::symlink(base.join("outside.wav"), root.join("escape.wav")).unwrap();
            assert!(safe_user_input(&root, "escape.wav").await.is_err());
        }
        fs::remove_dir_all(base).await.unwrap();
    }

    #[tokio::test]
    async fn rejects_junctions_before_creating_children_or_job_directories() {
        let base = test_dir("junction").await;
        let root = ensure_safe_dir(&base, "storage").await.unwrap();
        let outside = ensure_safe_dir(&base, "outside/real-user").await.unwrap();
        fs::write(outside.join("audio.wav"), b"private")
            .await
            .unwrap();
        let users_link = root.join("users");
        test_directory_link(outside.parent().unwrap(), &users_link).await;
        assert!(ensure_safe_dir(&root, "users/real-user/new/child")
            .await
            .is_err());
        assert!(
            safe_user_input(&root.join("users").join("real-user"), "audio.wav")
                .await
                .is_err()
        );
        assert!(
            ensure_safe_file(&root, "users/real-user/new/child/file.wav")
                .await
                .is_err()
        );
        assert!(!outside.join("new").exists());
        remove_test_directory_link(&users_link).await;
        let jobs_link = root.join("jobs_tmp");
        test_directory_link(&outside, &jobs_link).await;
        assert!(create_job_dir(&root).await.is_err());
        let mut entries = fs::read_dir(&outside).await.unwrap();
        assert_eq!(
            entries.next_entry().await.unwrap().unwrap().file_name(),
            "audio.wav"
        );
        assert!(entries.next_entry().await.unwrap().is_none());
        remove_test_directory_link(&jobs_link).await;
        fs::remove_dir_all(base).await.unwrap();
    }

    #[tokio::test]
    async fn final_file_links_and_external_roots_are_rejected() {
        let base = test_dir("file-link").await;
        let outside = ensure_safe_dir(&base, "outside").await.unwrap();
        let link = base.join("plugin.json");
        test_directory_link(&outside, &link).await;
        assert!(ensure_safe_file(&base, "plugin.json").await.is_err());
        assert!(safe_user_input(&base, "plugin.json").await.is_err());
        assert!(
            ensure_safe_dir(project_root().parent().unwrap(), "should-not-be-created")
                .await
                .is_err()
        );
        remove_test_directory_link(&link).await;
        fs::remove_dir_all(base).await.unwrap();
    }

    #[tokio::test]
    async fn job_and_command_temporary_paths_stay_in_the_project() {
        let base = test_dir("job").await;
        let (_, path) = create_job_dir(&base).await.unwrap();
        assert!(path.starts_with(project_root()));
        assert!(path.starts_with(base.join("jobs_tmp")));
        let command = scoped_command("ffmpeg");
        assert_eq!(
            command.as_std().get_current_dir(),
            Some(project_root().as_path())
        );
        for name in [
            "TMP",
            "TEMP",
            "TMPDIR",
            "HOME",
            "XDG_CONFIG_HOME",
            "XDG_CACHE_HOME",
            "PYTHONPYCACHEPREFIX",
            "NODE_COMPILE_CACHE",
            "HF_HOME",
            "TORCH_HOME",
        ] {
            let (_, value) = command
                .as_std()
                .get_envs()
                .find(|(key, _)| key.to_str() == Some(name))
                .unwrap_or_else(|| panic!("Missing scoped environment: {name}"));
            assert!(Path::new(value.unwrap()).starts_with(project_root()));
        }
        fs::remove_dir_all(base).await.unwrap();
    }
}
