use crate::{err_resp, now_unix, AppState, SessionUser};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Response,
    Json,
};
use serde::Deserialize;
use sqlx::Row;
use std::{
    future::Future,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, OnceLock,
    },
    time::Duration,
};

const DEFAULT_IMAGE: &str = "open-service-applio:3.7.1";
const COMPOSE_LABELS: [(&str, &str); 2] = [
    ("com.docker.compose.project", "open-service"),
    ("com.docker.compose.service", "open-service-applio"),
];

fn daemon_host_path(value: &str) -> String {
    let value = value.replace('\\', "/");
    if let Some(rest) = value.strip_prefix("//?/UNC/") {
        return format!("//{}", rest.trim_end_matches('/'));
    }
    let value = value.strip_prefix("//?/").unwrap_or(&value);
    if value == "/" {
        value.into()
    } else {
        value.trim_end_matches('/').into()
    }
}

fn host_project_root(storage: &str) -> Result<String, String> {
    let storage = daemon_host_path(storage);
    let (parent, leaf) = storage.rsplit_once('/').ok_or("无法确定宿主机项目目录")?;
    if leaf.is_empty() {
        return Err("无法确定宿主机项目目录".into());
    }
    Ok(if parent.is_empty() {
        "/".into()
    } else if parent.ends_with(':') {
        format!("{parent}/")
    } else {
        parent.into()
    })
}

fn normalized_host_path(value: &str) -> String {
    let value = daemon_host_path(value);
    for prefix in ["/run/desktop/mnt/host/", "/host_mnt/"] {
        if let Some(rest) = value.strip_prefix(prefix) {
            if rest.as_bytes().get(1) == Some(&b'/') {
                return format!("{}:/{}", &rest[..1], &rest[2..]).to_ascii_lowercase();
            }
        }
    }
    if value.as_bytes().get(1) == Some(&b':') {
        value.to_ascii_lowercase()
    } else {
        value
    }
}

fn valid_mounts(container: &serde_json::Value, mounts: &[(String, &str, bool)]) -> bool {
    let Some(actual) = container.get("Mounts").and_then(|v| v.as_array()) else {
        return false;
    };
    actual.len() == mounts.len()
        && mounts.iter().all(|(source, target, readonly)| {
            actual.iter().any(|mount| {
                mount.get("Type").and_then(|v| v.as_str()) == Some("bind")
                    && mount.get("Destination").and_then(|v| v.as_str()) == Some(*target)
                    && mount.get("RW").and_then(|v| v.as_bool()) == Some(!readonly)
                    && mount
                        .get("Source")
                        .and_then(|v| v.as_str())
                        .is_some_and(|value| {
                            normalized_host_path(value) == normalized_host_path(source)
                        })
            })
        })
        && container
            .pointer("/HostConfig/Privileged")
            .and_then(|v| v.as_bool())
            == Some(false)
        && container
            .pointer("/HostConfig/PortBindings")
            .is_some_and(|ports| {
                ports.is_null() || ports.as_object().is_some_and(|ports| ports.is_empty())
            })
        && container
            .pointer("/HostConfig/NetworkMode")
            .and_then(|v| v.as_str())
            == Some("open-service-net")
        && COMPOSE_LABELS.iter().all(|(label, expected)| {
            container
                .pointer("/Config/Labels")
                .and_then(|labels| labels.get(*label))
                .and_then(|value| value.as_str())
                == Some(*expected)
        })
}

pub async fn authorize(state: &AppState, user: &SessionUser) -> Result<(), Response> {
    let row = sqlx::query(
        "SELECT enabled, occupied_by_email FROM managed_services WHERE service_id = 'applio'",
    )
    .fetch_one(&state.db)
    .await
    .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "无法确认工坊占用状态"))?;
    let owner: Option<String> = row.get("occupied_by_email");
    if row.get::<i64, _>("enabled") == 0 && user.role != "admin" {
        return Err(err_resp(StatusCode::FORBIDDEN, "Applio 已由管理员停用"));
    }
    if owner.as_deref() != Some(&user.email) && user.role != "admin" {
        return Err(err_resp(StatusCode::CONFLICT, "请先申请独占使用工坊"));
    }
    if owner.is_none() {
        return Err(err_resp(StatusCode::CONFLICT, "工坊尚未启动"));
    }
    sqlx::query("UPDATE managed_services SET last_active_at = ? WHERE service_id = 'applio'")
        .bind(now_unix())
        .execute(&state.db)
        .await
        .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "无法更新工坊状态"))?;
    Ok(())
}

#[derive(Deserialize)]
pub struct RuntimeAction {
    action: String,
}

pub async fn control_runtime(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<RuntimeAction>,
) -> Result<Json<serde_json::Value>, Response> {
    let user = state.require_service(&headers, "applio").await?;
    match req.action.as_str() {
        "init_workspace" => {
            crate::features::ensure_applio_initialized(&state.storage_root, &user.storage_dir)
                .await?;
            Ok(Json(
                crate::i18n::localize_message_body(serde_json::json!({"ok":true,"message":"个人工作区已初始化"})),
            ))
        }
        "start_docker" => {
            start(state, user).await?;
            Ok(Json(
                crate::i18n::localize_message_body(serde_json::json!({"ok":true,"message":"正在启动 Applio 独立容器"})),
            ))
        }
        "stop_docker" => {
            stop(&state, &user).await?;
            Ok(Json(
                crate::i18n::localize_message_body(serde_json::json!({"ok":true,"message":"工坊已停止并释放占用"})),
            ))
        }
        _ => Err(err_resp(StatusCode::BAD_REQUEST, "未知操作")),
    }
}

async fn docker(args: &[String]) -> Result<String, String> {
    let mut cmd = crate::storage::scoped_command("docker");
    cmd.args(args).kill_on_drop(true);
    let timeout = if args
        .first()
        .is_some_and(|action| matches!(action.as_str(), "build" | "pull"))
    {
        12 * 3600
    } else {
        1800
    };
    let out = tokio::time::timeout(Duration::from_secs(timeout), cmd.output())
        .await
        .map_err(|_| "Docker 操作超时".to_string())?
        .map_err(|e| format!("无法调用 Docker: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr)
            .lines()
            .last()
            .unwrap_or("Docker 操作失败")
            .to_string());
    }
    if args.first().is_some_and(|action| {
        matches!(
            action.as_str(),
            "create" | "start" | "stop" | "restart" | "rm"
        )
    }) {
        crate::monitor::invalidate_docker_stats_cache();
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

async fn host_storage_root(state: &AppState) -> Result<String, String> {
    if Path::new("/app/open-service-core").exists() {
        let source = docker(&[
            "inspect".into(),
            "open-service-core".into(),
            "--format".into(),
            "{{range .Mounts}}{{if eq .Destination \"/app/storage\"}}{{.Source}}{{end}}{{end}}"
                .into(),
        ])
        .await?;
        if source.is_empty() {
            return Err("主容器未配置 /app/storage 宿主机挂载".into());
        }
        Ok(daemon_host_path(&source))
    } else {
        Ok(daemon_host_path(
            &state
                .storage_root
                .canonicalize()
                .map_err(|e| e.to_string())?
                .to_string_lossy(),
        ))
    }
}

fn host_join(root: &str, relative: &str) -> String {
    format!(
        "{}/{}",
        daemon_host_path(root).trim_end_matches('/'),
        relative
    )
}

fn workspace_mounts(
    host_storage: &str,
    user_storage_dir: &str,
) -> Result<Vec<(String, &'static str, bool)>, String> {
    let host_project = host_project_root(host_storage)?;
    Ok(vec![
        (
            host_join(host_storage, &format!("users/{user_storage_dir}/applio")),
            "/workspace",
            false,
        ),
        (
            host_join(
                host_storage,
                &format!("users/{user_storage_dir}/applio/models"),
            ),
            "/app/logs",
            false,
        ),
        (host_join(host_storage, "public"), "/public", true),
        (
            host_join(&host_project, "services/applio/entrypoint-sandbox.sh"),
            "/app/entrypoint-sandbox.sh",
            true,
        ),
        (
            host_join(&host_project, "services/applio/bootstrap.py"),
            "/app/open_service_bootstrap.py",
            true,
        ),
    ])
}

async fn prepare_image() -> Result<String, String> {
    let configured = std::env::var("APPLIO_IMAGE").unwrap_or_default();
    let image = if configured.is_empty() || configured == "iahispano/applio:latest" {
        DEFAULT_IMAGE.to_string()
    } else {
        configured
    };
    static BUILD_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    let _build = BUILD_LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    if docker(&["image".into(), "inspect".into(), image.clone()])
        .await
        .is_err()
    {
        if image == DEFAULT_IMAGE {
            crate::storage::safe_user_input(
                &crate::storage::project_root(),
                "services/applio/Dockerfile",
            )
            .await
            .map_err(|_| "Applio 构建文件不存在或路径不安全")?;
            docker(&[
                "build".into(),
                "--file".into(),
                "services/applio/Dockerfile".into(),
                "--tag".into(),
                image.clone(),
                ".".into(),
            ])
            .await?;
        } else {
            docker(&["pull".into(), image.clone()]).await?;
        }
    }
    Ok(image)
}

fn reusable_runtime_image(container: &serde_json::Value, image_id: &str) -> bool {
    // Starting an already-running workspace is a no-op. An explicit stop/start
    // applies a rebuilt tag without interrupting an active operation.
    container.pointer("/State/Running").and_then(|v| v.as_bool()) == Some(true)
        || container.get("Image").and_then(|v| v.as_str()) == Some(image_id)
}

async fn start_container(
    state: &AppState,
    user: &SessionUser,
    image: String,
) -> Result<(), String> {
    crate::storage::ensure_safe_dir(
        &state.storage_root,
        &format!("users/{}/applio/models", user.storage_dir),
    )
    .await
    .map_err(|_| "个人工作区路径不安全")?;
    crate::storage::ensure_safe_dir(&state.storage_root, "public")
        .await
        .map_err(|_| "公共模型库路径不安全")?;
    let host_storage = host_storage_root(state).await?;
    let image_id = docker(&[
        "image".into(), "inspect".into(), image.clone(),
        "--format".into(), "{{.Id}}".into(),
    ]).await?;
    if !image_id.starts_with("sha256:") || image_id.len() != 71 {
        return Err("无法核对 Applio 镜像版本".into());
    }
    let name = "open-service-applio";
    let mounts = workspace_mounts(&host_storage, &user.storage_dir)?;
    for relative in [
        "services/applio/entrypoint-sandbox.sh",
        "services/applio/bootstrap.py",
    ] {
        crate::storage::safe_user_input(&crate::storage::project_root(), relative)
            .await
            .map_err(|_| "Applio 启动文件不存在或路径不安全")?;
    }
    let existing = docker(&["inspect".into(), name.into()]).await;
    if let Ok(existing) = existing {
        let inspection: serde_json::Value =
            serde_json::from_str(&existing).map_err(|_| "无法核对工坊容器挂载")?;
        let container = &inspection[0];
        if container
            .pointer("/Config/Labels/open-service.managed")
            .and_then(|v| v.as_str())
            != Some("true")
        {
            return Err("已有同名容器不受本项目管理，未修改该容器".into());
        }
        let owner = container
            .pointer("/Config/Labels/open-service.user")
            .and_then(|v| v.as_str());
        if owner == Some(user.storage_dir.as_str())
            && valid_mounts(container, &mounts)
            && reusable_runtime_image(container, &image_id)
        {
            docker(&["start".into(), name.into()]).await?;
            return Ok(());
        }
        // 容器只承载运行时，用户数据保存在宿主机独立目录中。
        docker(&["rm".into(), "-f".into(), name.into()]).await?;
    }
    if docker(&[
        "network".into(),
        "inspect".into(),
        "open-service-net".into(),
    ])
    .await
    .is_err()
    {
        docker(&["network".into(), "create".into(), "open-service-net".into()]).await?;
    }
    let mut args = vec![
        "create".into(),
        "--pull=never".into(),
        "--name".into(),
        name.into(),
        "--gpus".into(),
        "all".into(),
        "--cap-drop".into(),
        "ALL".into(),
        "--security-opt".into(),
        "no-new-privileges:true".into(),
        "--network".into(),
        "open-service-net".into(),
        "--label".into(),
        format!("open-service.user={}", user.storage_dir),
        "--label".into(),
        "open-service.managed=true".into(),
        "--env".into(),
        "GRADIO_ROOT_PATH=/applio/gradio".into(),
        "--entrypoint".into(),
        "/bin/sh".into(),
    ];
    for (label, value) in COMPOSE_LABELS {
        args.extend(["--label".into(), format!("{label}={value}")]);
    }
    for (source, destination, readonly) in mounts {
        args.extend([
            "--mount".into(),
            format!(
                "type=bind,source={source},target={destination}{}",
                if readonly { ",readonly" } else { "" }
            ),
        ]);
    }
    args.extend([image, "/app/entrypoint-sandbox.sh".into()]);
    docker(&args).await?;
    docker(&["start".into(), name.into()]).await?;
    Ok(())
}

struct StartupRequest {
    pending: Arc<AtomicU64>,
    generation: u64,
}

struct LifecycleWriteGuard {
    _lifecycle: tokio::sync::OwnedMutexGuard<()>,
    _requests: tokio::sync::OwnedRwLockWriteGuard<()>,
}

async fn lifecycle_write(state: &AppState) -> LifecycleWriteGuard {
    let requests = state.applio_request_lock.clone().write_owned().await;
    let lifecycle = state.service_lifecycle_lock.clone().lock_owned().await;
    LifecycleWriteGuard {
        _lifecycle: lifecycle,
        _requests: requests,
    }
}

impl Drop for StartupRequest {
    fn drop(&mut self) {
        let _ =
            self.pending
                .compare_exchange(self.generation, 0, Ordering::AcqRel, Ordering::Acquire);
    }
}

#[derive(Debug, Deserialize)]
struct ContainerRuntime {
    #[serde(rename = "Status")]
    status: String,
    #[serde(rename = "Running")]
    running: bool,
    #[serde(rename = "ExitCode")]
    exit_code: i64,
    #[serde(rename = "OOMKilled", default)]
    oom_killed: bool,
    #[serde(rename = "Error", default)]
    error: String,
    #[serde(rename = "StartedAt")]
    started_at: String,
}

#[derive(Debug, Deserialize)]
struct RuntimeInspection {
    id: String,
    state: ContainerRuntime,
    owner: Option<String>,
    managed: Option<String>,
}

async fn inspect_runtime() -> Result<Option<RuntimeInspection>, String> {
    let result = tokio::time::timeout(Duration::from_secs(5), docker(&[
        "inspect".into(), "open-service-applio".into(), "--format".into(),
        "{\"id\":{{json .Id}},\"state\":{{json .State}},\"owner\":{{json (index .Config.Labels \"open-service.user\")}},\"managed\":{{json (index .Config.Labels \"open-service.managed\")}}}".into(),
    ])).await.map_err(|_| "读取 Applio 容器状态超时".to_string())?;
    match result {
        Ok(value) => serde_json::from_str(&value)
            .map(Some)
            .map_err(|_| "无法解析 Applio 容器状态".into()),
        Err(error) if error.contains("No such container") || error.contains("No such object") => {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

fn gradio_config_ready(config: &serde_json::Value) -> bool {
    config
        .get("components")
        .is_some_and(|value| value.is_array())
        && config
            .get("dependencies")
            .is_some_and(|value| value.is_array())
}

async fn gradio_ready(state: &AppState) -> bool {
    let base = state.applio_internal_url.trim_end_matches('/');
    let (page, config) = tokio::join!(
        state
            .http_client
            .get(format!("{base}/"))
            .header("x-open-service-locale", crate::i18n::current().as_str())
            .timeout(Duration::from_secs(2))
            .send(),
        state
            .http_client
            .get(format!("{base}/config"))
            .header("x-open-service-locale", crate::i18n::current().as_str())
            .timeout(Duration::from_secs(2))
            .send(),
    );
    if !page.is_ok_and(|response| response.status().is_success()) {
        return false;
    }
    match config {
        Ok(response) if response.status().is_success() => response
            .json::<serde_json::Value>()
            .await
            .is_ok_and(|config| gradio_config_ready(&config)),
        _ => false,
    }
}

pub struct RuntimeSnapshot {
    pub occupied_by_email: Option<String>,
    pub gradio_running: bool,
    pub runtime_state: &'static str,
    pub runtime_id: Option<String>,
    pub container_status: String,
    pub container_note: String,
}

fn pending_snapshot(state: &AppState, owner: Option<String>) -> RuntimeSnapshot {
    let note = state.applio_init_log.lock().unwrap().clone();
    RuntimeSnapshot {
        occupied_by_email: owner,
        gradio_running: false,
        runtime_state: "starting",
        runtime_id: None,
        container_status: "正在启动 Applio".into(),
        container_note: note,
    }
}

async fn workspace_owner(state: &AppState) -> Result<Option<String>, Response> {
    sqlx::query_scalar("SELECT occupied_by_email FROM managed_services WHERE service_id='applio'")
        .fetch_one(&state.db)
        .await
        .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "无法确认工坊占用状态"))
}

pub async fn runtime_snapshot(state: &AppState) -> Result<RuntimeSnapshot, Response> {
    let generation = state.applio_start_generation.load(Ordering::Acquire);
    let owner = workspace_owner(state).await?;
    if state.applio_pending_generation.load(Ordering::Acquire) != 0 {
        return Ok(pending_snapshot(state, owner));
    }
    let inspection = inspect_runtime().await;
    let ready = if inspection.as_ref().is_ok_and(|runtime| {
        runtime
            .as_ref()
            .is_some_and(|runtime| runtime.state.running)
    }) {
        gradio_ready(state).await
    } else {
        false
    };
    reconcile_runtime(state, generation, owner, inspection, ready).await
}

async fn reconcile_runtime(
    state: &AppState,
    generation: u64,
    owner: Option<String>,
    inspection: Result<Option<RuntimeInspection>, String>,
    ready: bool,
) -> Result<RuntimeSnapshot, Response> {
    if generation != state.applio_start_generation.load(Ordering::Acquire)
        || state.applio_pending_generation.load(Ordering::Acquire) != 0
        || workspace_owner(state).await? != owner
    {
        return Ok(pending_snapshot(state, workspace_owner(state).await?));
    }
    let mut snapshot = RuntimeSnapshot {
        occupied_by_email: owner.clone(),
        gradio_running: false,
        runtime_state: "stopped",
        runtime_id: None,
        container_status: "Applio 尚未启动".into(),
        container_note: state.applio_init_log.lock().unwrap().clone(),
    };
    let inspection = match inspection {
        Ok(inspection) => inspection,
        Err(error) => {
            snapshot.runtime_state = "unknown";
            snapshot.container_status = "无法确认 Applio 状态".into();
            snapshot.container_note = error;
            return Ok(snapshot);
        }
    };
    if owner.is_none() {
        if snapshot.container_note.starts_with("Applio 启动失败：") {
            snapshot.runtime_state = "failed";
            snapshot.container_status = "Applio 启动失败".into();
        }
        return Ok(snapshot);
    }
    let expected_storage: Option<String> =
        sqlx::query_scalar("SELECT storage_dir FROM users WHERE email=?")
            .bind(owner.as_deref())
            .fetch_optional(&state.db)
            .await
            .map_err(|_| err_resp(StatusCode::SERVICE_UNAVAILABLE, "无法核对工坊所属工作区"))?;
    let failure = match inspection {
        None => Some("工坊容器不存在，已释放残留占用，请重试启动".into()),
        Some(runtime)
            if runtime.managed.as_deref() != Some("true")
                || expected_storage.is_none()
                || runtime.owner != expected_storage =>
        {
            Some("工坊容器与当前个人工作区不匹配，已释放占用，请重试启动".into())
        }
        Some(runtime)
            if matches!(
                runtime.state.status.as_str(),
                "exited" | "dead" | "removing"
            ) =>
        {
            Some(if runtime.state.oom_killed {
                "工坊容器因内存不足退出，已释放占用，请重试启动".into()
            } else if !runtime.state.error.is_empty() {
                format!("工坊容器已退出：{}", runtime.state.error)
            } else {
                format!(
                    "工坊容器已退出（退出码 {}），已释放占用，请重试启动",
                    runtime.state.exit_code
                )
            })
        }
        Some(runtime) if !runtime.state.running => Some(format!(
            "工坊容器未运行（{}），已释放占用，请重试启动",
            runtime.state.status
        )),
        Some(runtime) => {
            snapshot.runtime_id = Some(format!("{}:{}", runtime.id, runtime.state.started_at));
            snapshot.gradio_running = ready;
            snapshot.runtime_state = if ready { "ready" } else { "initializing" };
            snapshot.container_status = if ready {
                "Applio 运行中"
            } else {
                "正在初始化 Applio 界面"
            }
            .into();
            snapshot.container_note = if ready {
                "Applio 已就绪"
            } else {
                "容器已运行，正在下载必要资源或等待界面就绪"
            }
            .into();
            None
        }
    };
    if let Some(error) = failure {
        // Only reconciliation mutates ownership. Probes and normal reads must not
        // contend with Gradio requests or turn a busy, ready UI into a loading page.
        let Ok(_guard) = state.service_lifecycle_lock.try_lock() else {
            return Ok(pending_snapshot(state, workspace_owner(state).await?));
        };
        if generation != state.applio_start_generation.load(Ordering::Acquire)
            || state.applio_pending_generation.load(Ordering::Acquire) != 0
            || workspace_owner(state).await? != owner
        {
            return Ok(pending_snapshot(state, workspace_owner(state).await?));
        }
        clear_owner(state).await?;
        snapshot.occupied_by_email = None;
        snapshot.runtime_state = "failed";
        snapshot.container_status = "Applio 启动失败".into();
        snapshot.container_note = format!("Applio 启动失败：{error}");
        *state.applio_init_log.lock().unwrap() = snapshot.container_note.clone();
    }
    Ok(snapshot)
}

pub async fn start(state: Arc<AppState>, user: SessionUser) -> Result<(), Response> {
    runtime_snapshot(&state).await?;
    let owner = workspace_owner(&state).await?;
    if owner.as_deref().is_some_and(|email| email != user.email) {
        return Err(err_resp(StatusCode::CONFLICT, "另一位好友正在独占使用工坊"));
    }
    if owner.as_deref() == Some(&user.email)
        && state.applio_pending_generation.load(Ordering::Acquire) != 0
    {
        return Ok(());
    }
    let guard = lifecycle_write(&state).await;
    let row = sqlx::query(
        "SELECT enabled, occupied_by_email FROM managed_services WHERE service_id = 'applio'",
    )
    .fetch_one(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if row.get::<i64, _>("enabled") == 0 && user.role != "admin" {
        return Err(err_resp(StatusCode::FORBIDDEN, "Applio 已停用"));
    }
    let owner: Option<String> = row.get("occupied_by_email");
    if owner.as_deref().is_some_and(|email| email != user.email) {
        return Err(err_resp(StatusCode::CONFLICT, "另一位好友正在独占使用工坊"));
    }
    if owner.as_deref() == Some(&user.email)
        && state.applio_pending_generation.load(Ordering::Acquire) != 0
    {
        return Ok(());
    }
    crate::features::ensure_applio_initialized(&state.storage_root, &user.storage_dir).await?;
    sqlx::query("UPDATE managed_services SET occupied_by_email = ?, occupied_since = COALESCE(occupied_since, ?), last_active_at = ? WHERE service_id = 'applio'")
        .bind(&user.email).bind(now_unix()).bind(now_unix()).execute(&state.db).await
        .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    *state.applio_init_log.lock().unwrap() =
        "正在准备 Applio 镜像，首次构建或下载可能需要较长时间".into();
    let generation = state.applio_start_generation.fetch_add(1, Ordering::AcqRel) + 1;
    state
        .applio_pending_generation
        .store(generation, Ordering::Release);
    let startup = StartupRequest {
        pending: state.applio_pending_generation.clone(),
        generation,
    };
    drop(guard);
    tokio::spawn(async move {
        let _startup = startup;
        let Some((_guard, image)) =
            prepared_start(&state, &user, generation, prepare_image()).await
        else {
            return;
        };
        let result = match image {
            Ok(image) => {
                *state.applio_init_log.lock().unwrap() = "正在启动 Applio 容器".into();
                start_container(&state, &user, image).await
            }
            Err(error) => Err(error),
        };
        match result {
            Ok(()) => {
                *state.applio_init_log.lock().unwrap() =
                    "Applio 容器已启动，正在初始化模型和界面".into();
            }
            Err(error) => {
                *state.applio_init_log.lock().unwrap() = format!("Applio 启动失败：{error}");
                let _ = clear_owner(&state).await;
            }
        }
    });
    Ok(())
}

async fn prepared_start<F>(
    state: &AppState,
    user: &SessionUser,
    generation: u64,
    prepare: F,
) -> Option<(LifecycleWriteGuard, Result<String, String>)>
where
    F: Future<Output = Result<String, String>>,
{
    // Image preparation is shared work; stopping a workspace must not wait for it.
    let image = prepare.await;
    if state.applio_start_generation.load(Ordering::Acquire) != generation {
        return None;
    }
    let guard = lifecycle_write(state).await;
    if state.applio_start_generation.load(Ordering::Acquire) != generation {
        return None;
    }
    let row = sqlx::query("SELECT s.enabled,s.occupied_by_email,u.is_active,u.role FROM managed_services s LEFT JOIN users u ON u.id=? WHERE s.service_id='applio'")
        .bind(user.id).fetch_optional(&state.db).await.ok().flatten()?;
    if row.get::<Option<String>, _>("occupied_by_email").as_deref() != Some(&user.email) {
        return None;
    }
    if row.get::<Option<i64>, _>("is_active").unwrap_or(0) == 0
        || (row.get::<i64, _>("enabled") == 0
            && row.get::<Option<String>, _>("role").as_deref() != Some("admin"))
    {
        let _ = clear_owner(state).await;
        return None;
    }
    Some((guard, image))
}

pub async fn clear_owner(state: &AppState) -> Result<(), Response> {
    sqlx::query("UPDATE managed_services SET occupied_by_email = NULL, occupied_since = NULL, last_active_at = NULL WHERE service_id = 'applio'")
        .execute(&state.db).await.map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    state.applio_start_generation.fetch_add(1, Ordering::AcqRel);
    state.applio_pending_generation.store(0, Ordering::Release);
    Ok(())
}

pub async fn stop(state: &AppState, user: &SessionUser) -> Result<(), Response> {
    let owner = workspace_owner(state).await?;
    if owner.as_deref() != Some(&user.email) && user.role != "admin" {
        return Err(err_resp(
            StatusCode::FORBIDDEN,
            "仅占用者或管理员可以停止工坊",
        ));
    }
    let _guard = lifecycle_write(state).await;
    let owner: Option<String> = sqlx::query_scalar(
        "SELECT occupied_by_email FROM managed_services WHERE service_id = 'applio'",
    )
    .fetch_one(&state.db)
    .await
    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if owner.as_deref() != Some(&user.email) && user.role != "admin" {
        return Err(err_resp(
            StatusCode::FORBIDDEN,
            "仅占用者或管理员可以停止工坊",
        ));
    }
    stop_container().await?;
    clear_owner(state).await?;
    *state.applio_init_log.lock().unwrap() = "工坊已停止，显存已释放".into();
    Ok(())
}

async fn stop_container() -> Result<(), Response> {
    match docker(&["stop".into(), "open-service-applio".into()]).await {
        Ok(_) => Ok(()),
        Err(error) if error.contains("No such container") || error.contains("No such object") => {
            Ok(())
        }
        Err(error) => Err(err_resp(StatusCode::BAD_GATEWAY, error)),
    }
}

pub async fn admin_control(
    state: Arc<AppState>,
    user: &SessionUser,
    action: &str,
) -> Result<String, Response> {
    match action {
        "start" => {
            sqlx::query("UPDATE managed_services SET enabled=1 WHERE service_id='applio'")
                .execute(&state.db)
                .await
                .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            start(state, user.clone()).await?;
            Ok("正在启动个人工坊".into())
        }
        "stop" | "enable" | "disable" | "force_evict" | "restart" => {
            let _guard = lifecycle_write(&state).await;
            if action == "restart" {
                if state.applio_pending_generation.load(Ordering::Acquire) != 0 {
                    return Err(err_resp(
                        StatusCode::CONFLICT,
                        "工坊正在启动，请等待启动完成或先停止工坊",
                    ));
                }
                let owner: Option<String> = sqlx::query_scalar(
                    "SELECT occupied_by_email FROM managed_services WHERE service_id='applio'",
                )
                .fetch_one(&state.db)
                .await
                .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
                if owner.is_none() {
                    return Err(err_resp(
                        StatusCode::CONFLICT,
                        "工坊当前无人占用，请先申请并启动个人工作区",
                    ));
                }
                state.applio_start_generation.fetch_add(1, Ordering::AcqRel);
                docker(&["restart".into(), "open-service-applio".into()])
                    .await
                    .map_err(|e| err_resp(StatusCode::BAD_GATEWAY, e))?;
                *state.applio_init_log.lock().unwrap() =
                    "Applio 容器已重启，正在等待界面就绪".into();
                return Ok("工坊已重启".into());
            }
            if action != "enable" {
                stop_container().await?;
                clear_owner(&state).await?;
            }
            if action != "force_evict" {
                sqlx::query("UPDATE managed_services SET enabled=? WHERE service_id='applio'")
                    .bind(if action == "enable" { 1 } else { 0 })
                    .execute(&state.db)
                    .await
                    .map_err(|e| err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            }
            Ok(match action {
                "stop" => "工坊已停止",
                "enable" => "已允许申请工坊",
                "disable" => "工坊已停用并释放占用",
                _ => "已结束当前工坊占用",
            }
            .into())
        }
        _ => Err(err_resp(StatusCode::BAD_REQUEST, "未知控制动作")),
    }
}

pub async fn has_active_jobs() -> bool {
    let probe = tokio::time::timeout(
        Duration::from_secs(5),
        docker(&[
            "exec".into(),
            "open-service-applio".into(),
            "python".into(),
            "/app/open_service_bootstrap.py".into(),
            "--busy".into(),
        ]),
    )
    .await;
    match probe {
        Ok(Ok(output)) => output.trim() != "idle",
        // 无法确认任务状态时保留运行中的工坊，管理员仍可主动停止。
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime(storage: &str, status: &str, running: bool) -> RuntimeInspection {
        RuntimeInspection {
            id: "test-applio-container".into(),
            owner: Some(storage.into()),
            managed: Some("true".into()),
            state: ContainerRuntime {
                status: status.into(),
                running,
                exit_code: 17,
                oom_killed: false,
                error: String::new(),
                started_at: "2026-11-13T00:00:00Z".into(),
            },
        }
    }

    async fn claimed_workspace() -> (Arc<AppState>, SessionUser) {
        let state = crate::tests::test_state().await;
        let user = state
            .authenticate(&crate::tests::authenticated_headers(&state).await)
            .await
            .unwrap();
        sqlx::query("UPDATE managed_services SET occupied_by_email=? WHERE service_id='applio'")
            .bind(&user.email)
            .execute(&state.db)
            .await
            .unwrap();
        (state, user)
    }

    #[test]
    fn workspace_mounts_preserve_daemon_sources_for_windows_desktop_and_linux() {
        for (storage, project) in [
            (r"F:\open-service\storage", "F:/open-service"),
            ("F:/open-service/storage/", "F:/open-service"),
            (r"\\?\F:\open-service\storage", "F:/open-service"),
            (
                "/run/desktop/mnt/host/f/Open-Service/storage",
                "/run/desktop/mnt/host/f/Open-Service",
            ),
            (
                "/host_mnt/f/Open-Service/storage",
                "/host_mnt/f/Open-Service",
            ),
            ("/srv/Open-Service/storage", "/srv/Open-Service"),
            (r"\\?\UNC\server\share\storage", "//server/share"),
        ] {
            let mounts = workspace_mounts(storage, "friend").unwrap();
            assert_eq!(host_project_root(storage).unwrap(), project);
            assert_eq!(mounts.len(), 5);
            assert_eq!(
                mounts[0],
                (
                    host_join(storage, "users/friend/applio"),
                    "/workspace",
                    false
                )
            );
            assert_eq!(
                mounts[1],
                (
                    host_join(storage, "users/friend/applio/models"),
                    "/app/logs",
                    false
                )
            );
            assert_eq!(mounts[2], (host_join(storage, "public"), "/public", true));
            assert_eq!(
                mounts[3],
                (
                    host_join(project, "services/applio/entrypoint-sandbox.sh"),
                    "/app/entrypoint-sandbox.sh",
                    true
                )
            );
            assert_eq!(
                mounts[4],
                (
                    host_join(project, "services/applio/bootstrap.py"),
                    "/app/open_service_bootstrap.py",
                    true
                )
            );
        }
        assert_eq!(host_project_root("F:/storage").unwrap(), "F:/");
        assert_eq!(host_project_root("/storage").unwrap(), "/");
        assert!(host_project_root("storage").is_err());
    }

    #[test]
    fn existing_container_with_published_ports_or_extra_mounts_is_not_reused() {
        let mounts = workspace_mounts("F:/open-service/storage", "friend").unwrap();
        let actual: Vec<_> = mounts
            .iter()
            .map(|(source, target, readonly)| {
                serde_json::json!({
                    "Type":"bind", "Source":source, "Destination":target, "RW":!readonly,
                })
            })
            .collect();
        let mut container = serde_json::json!({ "Mounts":actual, "Config": {"Labels": {
            "com.docker.compose.project":"open-service", "com.docker.compose.service":"open-service-applio",
        }}, "HostConfig": {
            "Privileged":false, "PortBindings":{}, "NetworkMode":"open-service-net",
        }});
        assert!(valid_mounts(&container, &mounts));
        for label in ["com.docker.compose.project", "com.docker.compose.service"] {
            let mut legacy = container.clone();
            legacy["Config"]["Labels"]
                .as_object_mut()
                .unwrap()
                .remove(label);
            assert!(
                !valid_mounts(&legacy, &mounts),
                "A missing Compose label must trigger managed container recreation"
            );
            legacy["Config"]["Labels"][label] = "another-project-or-service".into();
            assert!(
                !valid_mounts(&legacy, &mounts),
                "An incorrect Compose label must not be reused"
            );
        }
        container["HostConfig"]["PortBindings"] =
            serde_json::json!({"7860/tcp":[{"HostIp":"127.0.0.1","HostPort":"7860"}]});
        assert!(!valid_mounts(&container, &mounts));
        container["HostConfig"]["PortBindings"] = serde_json::json!({});
        container["Mounts"].as_array_mut().unwrap().push(serde_json::json!({"Type":"bind","Source":"/var/run/docker.sock","Destination":"/var/run/docker.sock","RW":true}));
        assert!(!valid_mounts(&container, &mounts));
    }

    #[test]
    fn a_rebuilt_tag_updates_stopped_workspaces_without_interrupting_running_ones() {
        let mut container = serde_json::json!({
            "Config":{"Image":"open-service-applio:3.7.1"},
            "Image":"sha256:old-runtime", "State":{"Running":false},
        });
        assert!(!reusable_runtime_image(&container, "sha256:new-runtime"));
        assert!(reusable_runtime_image(&container, "sha256:old-runtime"));
        container["State"]["Running"] = true.into();
        assert!(reusable_runtime_image(&container, "sha256:new-runtime"));
    }

    #[test]
    fn only_the_current_startup_can_clear_its_pending_marker() {
        let pending = Arc::new(AtomicU64::new(2));
        drop(StartupRequest {
            pending: pending.clone(),
            generation: 1,
        });
        assert_eq!(pending.load(Ordering::Acquire), 2);
        drop(StartupRequest {
            pending: pending.clone(),
            generation: 2,
        });
        assert_eq!(pending.load(Ordering::Acquire), 0);
    }

    #[tokio::test]
    async fn lifecycle_changes_wait_for_all_request_leases_without_holding_the_mutex() {
        let state = crate::tests::test_state().await;
        let first = state.applio_request_lock.clone().read_owned().await;
        let second = state
            .applio_request_lock
            .clone()
            .try_read_owned()
            .expect("Proxy requests may run concurrently");
        let (started, ready) = tokio::sync::oneshot::channel();
        let waiting = state.clone();
        let writer = tokio::spawn(async move {
            started.send(()).unwrap();
            lifecycle_write(&waiting).await
        });
        ready.await.unwrap();
        let mutex = tokio::time::timeout(
            Duration::from_millis(200),
            state.service_lifecycle_lock.lock(),
        )
        .await
        .expect("A queued lifecycle change must not hold the mutex while waiting for uploads");
        assert!(!writer.is_finished());
        drop(mutex);
        drop(first);
        assert!(
            !writer.is_finished(),
            "Every in-flight request must finish before switching workspaces"
        );
        drop(second);
        let guard = tokio::time::timeout(Duration::from_millis(200), writer)
            .await
            .unwrap()
            .unwrap();
        assert!(state.applio_request_lock.clone().try_read_owned().is_err());
        drop(guard);
        assert!(state.applio_request_lock.clone().try_read_owned().is_ok());
    }

    #[test]
    fn readiness_requires_a_gradio_configuration() {
        assert!(gradio_config_ready(
            &serde_json::json!({"components":[],"dependencies":[]})
        ));
        for invalid in [
            serde_json::json!({"status":"ok"}),
            serde_json::json!({"components":[]}),
            serde_json::json!({"components":{},"dependencies":[]}),
        ] {
            assert!(!gradio_config_ready(&invalid));
        }
    }

    #[tokio::test]
    async fn a_successful_page_without_a_ready_config_does_not_open_the_ui() {
        async fn config(State(ready): State<Arc<AtomicU64>>) -> Json<serde_json::Value> {
            Json(if ready.load(Ordering::Acquire) == 1 {
                serde_json::json!({"components":[],"dependencies":[]})
            } else {
                serde_json::json!({"status":"loading"})
            })
        }
        let ready = Arc::new(AtomicU64::new(0));
        let app = axum::Router::new()
            .route("/", axum::routing::get(|| async { "<html>loading</html>" }))
            .route("/config", axum::routing::get(config))
            .with_state(ready.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let mut state = crate::tests::test_state().await;
        Arc::get_mut(&mut state).unwrap().applio_internal_url = format!("http://{address}");
        assert!(!gradio_ready(&state).await);
        ready.store(1, Ordering::Release);
        assert!(gradio_ready(&state).await);
        server.abort();
    }

    #[tokio::test]
    async fn admin_restart_cannot_cancel_a_pending_startup() {
        let (state, user) = claimed_workspace().await;
        state.applio_pending_generation.store(1, Ordering::Release);
        state.applio_start_generation.store(1, Ordering::Release);
        let response = admin_control(state.clone(), &user, "restart")
            .await
            .unwrap_err();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(state.applio_pending_generation.load(Ordering::Acquire), 1);
        assert_eq!(state.applio_start_generation.load(Ordering::Acquire), 1);
        assert_eq!(workspace_owner(&state).await.unwrap(), Some(user.email));
    }

    #[tokio::test]
    async fn restarted_core_releases_claims_for_missing_or_exited_containers() {
        for missing in [true, false] {
            let (state, user) = claimed_workspace().await;
            *state.applio_init_log.lock().unwrap() = "正在启动旧进程".into();
            let inspection = if missing {
                None
            } else {
                Some(runtime(&user.storage_dir, "exited", false))
            };
            let snapshot = reconcile_runtime(&state, 0, Some(user.email), Ok(inspection), false)
                .await
                .unwrap();
            assert_eq!(snapshot.runtime_state, "failed");
            assert!(snapshot.occupied_by_email.is_none());
            assert!(!snapshot.gradio_running);
            assert!(workspace_owner(&state).await.unwrap().is_none());
        }
    }

    #[tokio::test]
    async fn status_does_not_clear_pending_or_newer_startups() {
        let (state, user) = claimed_workspace().await;
        state.applio_start_generation.store(1, Ordering::Release);
        state.applio_pending_generation.store(1, Ordering::Release);
        let snapshot = reconcile_runtime(&state, 1, Some(user.email.clone()), Ok(None), false)
            .await
            .unwrap();
        assert_eq!(snapshot.runtime_state, "starting");
        assert_eq!(
            workspace_owner(&state).await.unwrap().as_deref(),
            Some(user.email.as_str())
        );
        state.applio_pending_generation.store(0, Ordering::Release);
        state.applio_start_generation.store(2, Ordering::Release);
        let snapshot = reconcile_runtime(&state, 1, Some(user.email.clone()), Ok(None), false)
            .await
            .unwrap();
        assert_eq!(snapshot.runtime_state, "starting");
        assert_eq!(snapshot.occupied_by_email, Some(user.email));
    }

    #[tokio::test]
    async fn status_does_not_wait_for_or_mutate_an_active_lifecycle_operation() {
        let (state, user) = claimed_workspace().await;
        let _guard = state.service_lifecycle_lock.lock().await;
        let snapshot = tokio::time::timeout(
            Duration::from_millis(200),
            reconcile_runtime(&state, 0, Some(user.email.clone()), Ok(None), false),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(snapshot.runtime_state, "starting");
        assert_eq!(workspace_owner(&state).await.unwrap(), Some(user.email));
    }

    #[tokio::test]
    async fn a_ready_workspace_remains_ready_while_gradio_holds_the_lifecycle_lock() {
        let (state, user) = claimed_workspace().await;
        let _guard = state.service_lifecycle_lock.lock().await;
        let snapshot = tokio::time::timeout(
            Duration::from_millis(200),
            reconcile_runtime(
                &state,
                0,
                Some(user.email.clone()),
                Ok(Some(runtime(&user.storage_dir, "running", true))),
                true,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(snapshot.runtime_state, "ready");
        assert!(snapshot.gradio_running);
        assert_eq!(snapshot.occupied_by_email, Some(user.email));
    }

    #[tokio::test]
    async fn running_container_needs_ui_readiness_and_matching_workspace() {
        for ready in [false, true] {
            let (state, user) = claimed_workspace().await;
            let snapshot = reconcile_runtime(
                &state,
                0,
                Some(user.email.clone()),
                Ok(Some(runtime(&user.storage_dir, "running", true))),
                ready,
            )
            .await
            .unwrap();
            assert_eq!(
                snapshot.runtime_state,
                if ready { "ready" } else { "initializing" }
            );
            assert_eq!(snapshot.gradio_running, ready);
            assert_eq!(
                snapshot.runtime_id.as_deref(),
                Some("test-applio-container:2026-11-13T00:00:00Z")
            );
            assert_eq!(snapshot.occupied_by_email, Some(user.email));
        }
        let (state, user) = claimed_workspace().await;
        let snapshot = reconcile_runtime(
            &state,
            0,
            Some(user.email),
            Ok(Some(runtime("another-friend", "running", true))),
            true,
        )
        .await
        .unwrap();
        assert_eq!(snapshot.runtime_state, "failed");
        assert!(!snapshot.gradio_running);
    }

    #[tokio::test]
    async fn runtime_identity_survives_slow_health_checks_and_changes_after_restart() {
        let (state, user) = claimed_workspace().await;
        let mut previous = None;
        for ready in [true, false, true] {
            let snapshot = reconcile_runtime(
                &state,
                0,
                Some(user.email.clone()),
                Ok(Some(runtime(&user.storage_dir, "running", true))),
                ready,
            )
            .await
            .unwrap();
            if let Some(previous) = &previous {
                assert_eq!(&snapshot.runtime_id, previous);
            }
            previous = Some(snapshot.runtime_id);
        }
        let mut restarted = runtime(&user.storage_dir, "running", true);
        restarted.state.started_at = "2026-11-13T00:01:00Z".into();
        let snapshot = reconcile_runtime(&state, 0, Some(user.email), Ok(Some(restarted)), false)
            .await
            .unwrap();
        assert_ne!(Some(snapshot.runtime_id), previous);
    }

    #[tokio::test]
    async fn docker_probe_failure_preserves_the_current_claim() {
        let (state, user) = claimed_workspace().await;
        let snapshot = reconcile_runtime(
            &state,
            0,
            Some(user.email.clone()),
            Err("Docker 暂时不可用".into()),
            false,
        )
        .await
        .unwrap();
        assert_eq!(snapshot.runtime_state, "unknown");
        assert_eq!(snapshot.container_note, "Docker 暂时不可用");
        assert_eq!(workspace_owner(&state).await.unwrap(), Some(user.email));
    }

    #[tokio::test]
    async fn stopping_during_image_preparation_does_not_wait_or_reclaim_the_workspace() {
        let state = crate::tests::test_state().await;
        let user = state
            .authenticate(&crate::tests::authenticated_headers(&state).await)
            .await
            .unwrap();
        sqlx::query("UPDATE managed_services SET occupied_by_email=? WHERE service_id='applio'")
            .bind(&user.email)
            .execute(&state.db)
            .await
            .unwrap();
        let generation = state.applio_start_generation.fetch_add(1, Ordering::AcqRel) + 1;
        let (ready, ready_rx) = tokio::sync::oneshot::channel();
        let (finish, finish_rx) = tokio::sync::oneshot::channel();
        let waiting = state.clone();
        let job = tokio::spawn(async move {
            prepared_start(&waiting, &user, generation, async {
                ready.send(()).unwrap();
                finish_rx.await.unwrap();
                Ok(DEFAULT_IMAGE.into())
            })
            .await
            .is_some()
        });
        ready_rx.await.unwrap();
        {
            let _guard = tokio::time::timeout(Duration::from_millis(200), lifecycle_write(&state))
                .await
                .expect("Stop must not wait for image preparation");
            clear_owner(&state).await.unwrap();
        }
        finish.send(()).unwrap();
        assert!(
            !job.await.unwrap(),
            "A cancelled startup must not launch a container"
        );
        let owner: Option<String> = sqlx::query_scalar(
            "SELECT occupied_by_email FROM managed_services WHERE service_id='applio'",
        )
        .fetch_one(&state.db)
        .await
        .unwrap();
        assert!(owner.is_none());
        tokio::fs::remove_dir_all(&state.storage_root)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn an_older_startup_cannot_overwrite_a_newer_request_for_the_same_user() {
        let state = crate::tests::test_state().await;
        let user = state
            .authenticate(&crate::tests::authenticated_headers(&state).await)
            .await
            .unwrap();
        sqlx::query("UPDATE managed_services SET occupied_by_email=? WHERE service_id='applio'")
            .bind(&user.email)
            .execute(&state.db)
            .await
            .unwrap();
        state.applio_start_generation.store(2, Ordering::Release);
        let request = state.applio_request_lock.clone().read_owned().await;
        assert!(tokio::time::timeout(
            Duration::from_millis(200),
            prepared_start(&state, &user, 1, async {
                Err("old download failed".into())
            })
        )
        .await
        .expect("A cancelled startup must not queue behind the current workspace's uploads")
        .is_none());
        drop(request);
        {
            let (_guard, image) =
                prepared_start(&state, &user, 2, async { Ok(DEFAULT_IMAGE.into()) })
                    .await
                    .unwrap();
            assert_eq!(image.unwrap(), DEFAULT_IMAGE);
        }
        tokio::fs::remove_dir_all(&state.storage_root)
            .await
            .unwrap();
    }
    #[tokio::test]
    async fn waiting_startup_releases_the_workspace_when_its_account_is_deleted_or_disabled() {
        for deleted in [true, false] {
            let state = crate::tests::test_state().await;
            let id: i64 = sqlx::query_scalar("INSERT INTO users(email,storage_dir,password_hash,role,quota_gb,is_active,created_at) VALUES('waiting@example.invalid','waiting','unused','user',1,1,0) RETURNING id")
                .fetch_one(&state.db).await.unwrap();
            let user = SessionUser {
                id,
                email: "waiting@example.invalid".into(),
                storage_dir: "waiting".into(),
                role: "user".into(),
                quota_gb: 1,
            };
            sqlx::query(
                "UPDATE managed_services SET occupied_by_email=? WHERE service_id='applio'",
            )
            .bind(&user.email)
            .execute(&state.db)
            .await
            .unwrap();
            state.applio_start_generation.store(1, Ordering::Release);
            if deleted {
                sqlx::query("DELETE FROM users WHERE id=?")
                    .bind(id)
                    .execute(&state.db)
                    .await
                    .unwrap();
            } else {
                sqlx::query("UPDATE users SET is_active=0 WHERE id=?")
                    .bind(id)
                    .execute(&state.db)
                    .await
                    .unwrap();
            }
            assert!(
                prepared_start(&state, &user, 1, async { Ok(DEFAULT_IMAGE.into()) })
                    .await
                    .is_none()
            );
            let owner: Option<String> = sqlx::query_scalar(
                "SELECT occupied_by_email FROM managed_services WHERE service_id='applio'",
            )
            .fetch_one(&state.db)
            .await
            .unwrap();
            assert!(
                owner.is_none(),
                "An unavailable account must not block other friends"
            );
            tokio::fs::remove_dir_all(&state.storage_root)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn workspace_initialization_does_not_steal_an_existing_lock() {
        let state = crate::tests::test_state().await;
        let headers = crate::tests::authenticated_headers(&state).await;
        sqlx::query("UPDATE managed_services SET occupied_by_email='other@example.invalid' WHERE service_id='applio'")
            .execute(&state.db).await.unwrap();
        let _ = control_runtime(
            State(state.clone()),
            headers,
            Json(RuntimeAction {
                action: "init_workspace".into(),
            }),
        )
        .await
        .unwrap();
        let owner: Option<String> = sqlx::query_scalar(
            "SELECT occupied_by_email FROM managed_services WHERE service_id='applio'",
        )
        .fetch_one(&state.db)
        .await
        .unwrap();
        assert_eq!(owner.as_deref(), Some("other@example.invalid"));
        tokio::fs::remove_dir_all(&state.storage_root)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn non_owner_cannot_stop_the_container() {
        let state = crate::tests::test_state().await;
        let headers = crate::tests::authenticated_headers(&state).await;
        sqlx::query("UPDATE users SET role='user'")
            .execute(&state.db)
            .await
            .unwrap();
        sqlx::query("UPDATE managed_services SET occupied_by_email='other@example.invalid' WHERE service_id='applio'")
            .execute(&state.db).await.unwrap();
        let _request = state.applio_request_lock.clone().read_owned().await;
        let response = tokio::time::timeout(
            Duration::from_millis(200),
            control_runtime(
                State(state.clone()),
                headers,
                Json(RuntimeAction {
                    action: "stop_docker".into(),
                }),
            ),
        )
        .await
        .expect("Unauthorized control must not queue a writer behind another friend's upload")
        .unwrap_err();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        tokio::fs::remove_dir_all(&state.storage_root)
            .await
            .unwrap();
    }

    #[test]
    fn desktop_host_mount_paths_are_normalized_without_accepting_unrelated_roots() {
        assert_eq!(
            normalized_host_path("F:/open-service/storage"),
            normalized_host_path("/run/desktop/mnt/host/f/open-service/storage")
        );
        assert_ne!(
            normalized_host_path("F:/open-service/storage"),
            normalized_host_path("F:/other/storage")
        );
    }
}
