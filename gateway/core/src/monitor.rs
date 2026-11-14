use serde::Serialize;
use std::{
    collections::HashMap,
    future::Future,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use sysinfo::{Disks, System};

#[derive(Serialize, Clone, Debug)]
pub struct GpuMetrics {
    pub available: bool,
    pub name: String,
    pub utilization_pct: f32,
    pub vram_used_mib: u64,
    pub vram_total_mib: u64,
    pub temperature_c: u32,
    pub power_draw_w: f32,
}

#[derive(Serialize, Clone, Debug)]
pub struct SystemMetrics {
    pub cpu_brand: String,
    pub cpu_cores: usize,
    pub cpu_usage_pct: f32,
    pub mem_used_bytes: u64,
    pub mem_total_bytes: u64,
    pub disk_used_bytes: u64,
    pub disk_total_bytes: u64,
    pub gpu: GpuMetrics,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct ContainerLiveStats {
    pub running: bool,
    pub status_text: String,
    pub status_code: String,
    pub status_params: serde_json::Value,
    pub cpu_pct: String,
    pub mem_usage: String,
    pub net_io: String,
}

pub struct HardwareMonitor {
    sys: Mutex<System>,
}

impl HardwareMonitor {
    pub fn new() -> Arc<Self> {
        let mut sys = System::new_all();
        sys.refresh_all();
        Arc::new(Self {
            sys: Mutex::new(sys),
        })
    }

    pub async fn collect_system_metrics(&self, storage_root: &Path) -> SystemMetrics {
        let (cpu_brand, cpu_cores, cpu_usage_pct, mem_used_bytes, mem_total_bytes) = {
            let mut sys = self.sys.lock().unwrap();
            sys.refresh_cpu_usage();
            sys.refresh_memory();

            let cpus = sys.cpus();
            let brand = cpus
                .first()
                .map(|c| c.brand().trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "x86_64 Processor".to_string());
            let cores = cpus.len();
            let usage = sys.global_cpu_usage();
            let mem_used = sys.used_memory();
            let mem_total = sys.total_memory();
            (brand, cores, usage, mem_used, mem_total)
        };

        let (disk_used_bytes, disk_total_bytes) = Self::find_storage_disk_usage(storage_root);
        let gpu = Self::query_nvidia_gpu().await;

        SystemMetrics {
            cpu_brand,
            cpu_cores,
            cpu_usage_pct,
            mem_used_bytes,
            mem_total_bytes,
            disk_used_bytes,
            disk_total_bytes,
            gpu,
        }
    }

    fn find_storage_disk_usage(storage_root: &Path) -> (u64, u64) {
        let disks = Disks::new_with_refreshed_list();
        let canonical = storage_root
            .canonicalize()
            .unwrap_or_else(|_| storage_root.to_path_buf());
        let mut best_match: Option<(usize, u64, u64)> = None;

        for d in disks.list() {
            let mount = d.mount_point();
            if canonical.starts_with(mount) || storage_root.starts_with(mount) {
                let len = mount.as_os_str().len();
                let total = d.total_space();
                let avail = d.available_space();
                let used = total.saturating_sub(avail);
                if best_match.map(|(b_len, _, _)| len >= b_len).unwrap_or(true) {
                    best_match = Some((len, used, total));
                }
            }
        }

        if let Some((_, used, total)) = best_match {
            return (used, total);
        }

        if let Some(first) = disks.list().first() {
            let total = first.total_space();
            let used = total.saturating_sub(first.available_space());
            return (used, total);
        }

        (0, 700 * 1024 * 1024 * 1024)
    }

    async fn query_nvidia_gpu() -> GpuMetrics {
        let output = crate::storage::scoped_command("nvidia-smi")
            .args([
                "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
                "--format=csv,noheader,nounits",
            ])
            .output()
            .await;

        if let Ok(out) = output {
            if out.status.success() {
                let stdout = String::from_utf8_lossy(&out.stdout);
                if let Some(line) = stdout.lines().next() {
                    let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
                    if parts.len() >= 6 {
                        return GpuMetrics {
                            available: true,
                            name: parts[0].to_string(),
                            utilization_pct: parts[1].parse::<f32>().unwrap_or(0.0),
                            vram_used_mib: parts[2].parse::<f32>().unwrap_or(0.0) as u64,
                            vram_total_mib: parts[3].parse::<f32>().unwrap_or(8188.0) as u64,
                            temperature_c: parts[4].parse::<f32>().unwrap_or(0.0) as u32,
                            power_draw_w: parts[5].parse::<f32>().unwrap_or(0.0),
                        };
                    }
                }
            }
        }

        GpuMetrics {
            available: false,
            name: "NVIDIA GeForce RTX 4060 Laptop GPU (未检测到直通)".to_string(),
            utilization_pct: 0.0,
            vram_used_mib: 0,
            vram_total_mib: 8188,
            temperature_c: 0,
            power_draw_w: 0.0,
        }
    }
}

const DOCKER_CACHE_TTL: Duration = Duration::from_secs(2);
const DOCKER_CLI_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Default)]
struct CachedDockerStats {
    names: Vec<String>,
    generation: u64,
    collected_at: Option<Instant>,
    values: HashMap<String, ContainerLiveStats>,
}

#[derive(Default)]
struct DockerStatsCache {
    generation: AtomicU64,
    refresh: tokio::sync::Mutex<CachedDockerStats>,
}

impl DockerStatsCache {
    fn invalidate(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
    }

    async fn collect_with<F, Fut>(
        &self,
        managed_names: &[String],
        execute: F,
        timeout: Duration,
    ) -> HashMap<String, ContainerLiveStats>
    where
        F: Fn(Vec<String>) -> Fut,
        Fut: Future<Output = Result<String, ()>>,
    {
        let mut names: Vec<String> = managed_names
            .iter()
            .filter(|name| {
                name.as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphanumeric)
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
            })
            .cloned()
            .collect();
        names.sort();
        names.dedup();
        if names.is_empty() {
            return HashMap::new();
        }

        // Hold one asynchronous refresh lock so concurrent HTTP/WS clients share the sample.
        let mut cache = self.refresh.lock().await;
        loop {
            let generation = self.generation.load(Ordering::Acquire);
            if cache.names == names
                && cache.generation == generation
                && cache
                    .collected_at
                    .is_some_and(|at| at.elapsed() < DOCKER_CACHE_TTL)
            {
                return cache.values.clone();
            }
            let values = collect_docker_stats_with(&names, &execute, timeout).await;
            // A start/stop may complete while the old CLI query is still in flight.
            if generation != self.generation.load(Ordering::Acquire) {
                continue;
            }
            *cache = CachedDockerStats {
                names: names.clone(),
                generation,
                collected_at: Some(Instant::now()),
                values,
            };
            return cache.values.clone();
        }
    }
}

fn docker_stats_cache() -> &'static DockerStatsCache {
    static CACHE: OnceLock<DockerStatsCache> = OnceLock::new();
    CACHE.get_or_init(DockerStatsCache::default)
}

pub fn invalidate_docker_stats_cache() {
    docker_stats_cache().invalidate();
}

async fn execute_docker(args: Vec<String>) -> Result<String, ()> {
    let output = crate::storage::scoped_command("docker")
        .args(args)
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|_| ())?;
    if !output.status.success() {
        return Err(());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Cache only container observations; account permissions and GPU ownership stay in the core DB.
pub async fn collect_docker_container_stats(
    managed_names: &[String],
) -> HashMap<String, ContainerLiveStats> {
    docker_stats_cache()
        .collect_with(managed_names, execute_docker, DOCKER_CLI_TIMEOUT)
        .await
}

async fn collect_docker_stats_with<F, Fut>(
    names: &[String],
    execute: &F,
    timeout: Duration,
) -> HashMap<String, ContainerLiveStats>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: Future<Output = Result<String, ()>>,
{
    let pattern = names
        .iter()
        .map(|name| name.replace('.', "\\."))
        .collect::<Vec<_>>()
        .join("|");
    let args = vec![
        "ps".into(),
        "-a".into(),
        "--filter".into(),
        format!("name=^/({pattern})$"),
        "--format".into(),
        "{{.Names}}|{{.State}}|{{.Status}}".into(),
    ];
    let Ok(Ok(output)) = tokio::time::timeout(timeout, execute(args)).await else {
        // A failed fresh query must never resurrect previously cached Running values.
        return HashMap::new();
    };
    let mut map = HashMap::new();
    for line in output.lines() {
        let columns: Vec<&str> = line.splitn(3, '|').collect();
        if columns.len() != 3 {
            continue;
        }
        let name = columns[0].trim();
        if !names.iter().any(|requested| requested == name) {
            continue;
        }
        let running = columns[1].trim() == "running";
        map.insert(
            name.to_string(),
            ContainerLiveStats {
                running,
                status_text: columns[2].trim().into(),
                status_code: "container.raw".into(),
                status_params: serde_json::json!({"detail":columns[2].trim()}),
                cpu_pct: if running { "—" } else { "0.00%" }.into(),
                mem_usage: if running { "—" } else { "0MiB" }.into(),
                net_io: if running { "—" } else { "0B / 0B" }.into(),
            },
        );
    }
    let mut running: Vec<String> = map
        .iter()
        .filter(|(_, value)| value.running)
        .map(|(name, _)| name.clone())
        .collect();
    running.sort();
    if running.is_empty() {
        return map;
    }
    let mut args = vec![
        "stats".into(),
        "--no-stream".into(),
        "--format".into(),
        "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.NetIO}}".into(),
    ];
    args.extend(running);
    let stats = tokio::time::timeout(timeout, execute(args)).await;
    if let Ok(Ok(output)) = stats {
        for line in output.lines() {
            let columns: Vec<&str> = line.splitn(4, '|').collect();
            if columns.len() != 4 {
                continue;
            }
            if let Some(entry) = map.get_mut(columns[0].trim()).filter(|entry| entry.running) {
                entry.cpu_pct = columns[1].trim().into();
                entry.mem_usage = columns[2].trim().into();
                entry.net_io = columns[3].trim().into();
            }
        }
    } else {
        for entry in map.values_mut().filter(|entry| entry.running) {
            entry.status_text.push_str("（资源统计暂不可用）");
        }
    }
    map
}

/// 控制指定子服务容器（start / stop / restart）
pub async fn control_docker_container(
    container_name: &str,
    action: &str,
) -> Result<String, String> {
    let valid_action = match action {
        "start" | "stop" | "restart" => action,
        _ => return Err("不支持的容器操作指令".to_string()),
    };

    let out = crate::storage::scoped_command("docker")
        .args([valid_action, container_name])
        .output()
        .await
        .map_err(|e| format!("调用 Docker CLI 失败: {e}"))?;

    if out.status.success() {
        invalidate_docker_stats_cache();
        Ok(format!("容器 {} 已执行 {}", container_name, valid_action))
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if stderr.is_empty() {
            format!(
                "容器 {} 执行 {} 未成功（可能尚未创建容器）",
                container_name, valid_action
            )
        } else {
            stderr
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use tokio::sync::Notify;

    fn managed_names() -> Vec<String> {
        vec!["open-service-drive".into(), "open-service-applio".into()]
    }

    #[tokio::test]
    async fn no_running_managed_containers_never_invokes_stats() {
        let calls = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let recorded = calls.clone();
        let result = DockerStatsCache::default().collect_with(&managed_names(), move |args| {
            let recorded = recorded.clone();
            async move {
                recorded.lock().await.push(args);
                Ok("open-service-drive|exited|Exited (0)\nunrelated-service|running|Up 1 hour".into())
            }
        }, DOCKER_CLI_TIMEOUT).await;
        assert!(!result["open-service-drive"].running);
        assert_eq!(result["open-service-drive"].status_text, "Exited (0)");
        assert!(!result.contains_key("unrelated-service"));
        let calls = calls.lock().await;
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0][0], "ps");
    }

    #[tokio::test]
    async fn stats_only_queries_confirmed_running_managed_names() {
        let calls = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let recorded = calls.clone();
        let result = DockerStatsCache::default().collect_with(&managed_names(), move |args| {
            let recorded = recorded.clone();
            async move {
                let is_stats = args[0] == "stats";
                recorded.lock().await.push(args);
                Ok(if is_stats {
                    "open-service-drive|1.25%|12MiB / 1GiB|1MB / 2MB\nunrelated-service|99%|99GiB|99GB"
                } else {
                    "open-service-drive|running|Up 1 hour\nopen-service-applio|exited|Exited (0)\nunrelated-service|running|Up 1 hour"
                }.into())
            }
        }, DOCKER_CLI_TIMEOUT).await;
        assert!(result["open-service-drive"].running);
        assert_eq!(result["open-service-drive"].cpu_pct, "1.25%");
        assert!(!result["open-service-applio"].running);
        assert!(!result.contains_key("unrelated-service"));
        let calls = calls.lock().await;
        assert_eq!(calls.len(), 2);
        assert_eq!(&calls[1][4..], &["open-service-drive"]);
    }

    #[tokio::test]
    async fn concurrent_clients_share_one_cli_refresh() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counted = calls.clone();
        let cache = DockerStatsCache::default();
        let names = managed_names();
        let execute = move |_args| {
            let counted = counted.clone();
            async move {
                counted.fetch_add(1, Ordering::SeqCst);
                tokio::task::yield_now().await;
                Ok("open-service-drive|exited|Exited (0)".into())
            }
        };
        let results = futures_util::future::join_all(
            (0..12).map(|_| cache.collect_with(&names, &execute, DOCKER_CLI_TIMEOUT)),
        )
        .await;
        assert!(results.iter().all(|map| !map["open-service-drive"].running));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn invalidation_after_stop_does_not_return_cached_running() {
        let running = Arc::new(AtomicBool::new(true));
        let observed = running.clone();
        let cache = DockerStatsCache::default();
        let execute = move |args: Vec<String>| {
            let observed = observed.clone();
            async move {
                Ok(if args[0] == "stats" {
                    "open-service-drive|2%|1MiB|0B".into()
                } else if observed.load(Ordering::SeqCst) {
                    "open-service-drive|running|Up 1 hour".into()
                } else {
                    "open-service-drive|exited|Exited (0)".into()
                })
            }
        };
        assert!(
            cache
                .collect_with(&managed_names(), &execute, DOCKER_CLI_TIMEOUT)
                .await["open-service-drive"]
                .running
        );
        running.store(false, Ordering::SeqCst);
        cache.invalidate();
        assert!(
            !cache
                .collect_with(&managed_names(), &execute, DOCKER_CLI_TIMEOUT)
                .await["open-service-drive"]
                .running
        );
    }

    #[tokio::test]
    async fn in_flight_old_refresh_is_discarded_when_control_completes() {
        let running = Arc::new(AtomicBool::new(true));
        let calls = Arc::new(AtomicUsize::new(0));
        let stats_started = Arc::new(Notify::new());
        let release_stats = Arc::new(Notify::new());
        let cache = Arc::new(DockerStatsCache::default());
        let task_cache = cache.clone();
        let observed = running.clone();
        let counted = calls.clone();
        let started = stats_started.clone();
        let released = release_stats.clone();
        let task = tokio::spawn(async move {
            task_cache
                .collect_with(
                    &managed_names(),
                    move |args: Vec<String>| {
                        let observed = observed.clone();
                        let counted = counted.clone();
                        let started = started.clone();
                        let released = released.clone();
                        async move {
                            if args[0] == "stats" {
                                started.notify_one();
                                released.notified().await;
                                Ok("open-service-drive|2%|1MiB|0B".into())
                            } else {
                                counted.fetch_add(1, Ordering::SeqCst);
                                Ok(if observed.load(Ordering::SeqCst) {
                                    "open-service-drive|running|Up 1 hour"
                                } else {
                                    "open-service-drive|exited|Exited (0)"
                                }
                                .into())
                            }
                        }
                    },
                    DOCKER_CLI_TIMEOUT,
                )
                .await
        });
        stats_started.notified().await;
        running.store(false, Ordering::SeqCst);
        cache.invalidate();
        release_stats.notify_one();
        let result = task.await.unwrap();
        assert!(!result["open-service-drive"].running);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn ps_timeout_cannot_fall_back_to_old_running_state() {
        let cache = DockerStatsCache::default();
        let execute = |args: Vec<String>| async move {
            Ok(if args[0] == "ps" {
                "open-service-drive|running|Up 1 hour"
            } else {
                "open-service-drive|2%|1MiB|0B"
            }
            .into())
        };
        assert!(
            cache
                .collect_with(&managed_names(), execute, DOCKER_CLI_TIMEOUT)
                .await["open-service-drive"]
                .running
        );
        cache.invalidate();
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            cache.collect_with(
                &managed_names(),
                |_args| std::future::pending::<Result<String, ()>>(),
                Duration::from_millis(20),
            ),
        )
        .await
        .expect("CLI timeout must return promptly");
        assert!(result.is_empty());
    }

    #[tokio::test]
    async fn stats_failure_keeps_only_ps_confirmed_running_with_unknown_metrics() {
        let result = DockerStatsCache::default()
            .collect_with(
                &managed_names(),
                |args: Vec<String>| async move {
                    if args[0] == "stats" {
                        Err(())
                    } else {
                        Ok("open-service-drive|running|Up 1 hour".into())
                    }
                },
                DOCKER_CLI_TIMEOUT,
            )
            .await;
        assert!(result["open-service-drive"].running);
        assert_eq!(result["open-service-drive"].cpu_pct, "—");
        assert!(result["open-service-drive"]
            .status_text
            .contains("资源统计暂不可用"));
    }
}
