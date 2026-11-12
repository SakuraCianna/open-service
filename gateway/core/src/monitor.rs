use serde::Serialize;
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
};
use sysinfo::{Disks, System};
use tokio::process::Command;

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
        let output = Command::new("nvidia-smi")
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

/// 采集 Docker 容器实时运行状态与资源占用
pub async fn collect_docker_container_stats() -> HashMap<String, ContainerLiveStats> {
    let mut map = HashMap::new();

    // 1. 获取所有容器状态 (docker ps -a)
    if let Ok(ps_out) = Command::new("docker")
        .args(["ps", "-a", "--format", "{{.Names}}|{{.State}}|{{.Status}}"])
        .output()
        .await
    {
        if ps_out.status.success() {
            let text = String::from_utf8_lossy(&ps_out.stdout);
            for line in text.lines() {
                let cols: Vec<&str> = line.split('|').collect();
                if cols.len() >= 3 {
                    let name = cols[0].trim().to_string();
                    let state = cols[1].trim();
                    let status_text = cols[2].trim().to_string();
                    map.insert(
                        name,
                        ContainerLiveStats {
                            running: state == "running",
                            status_text,
                            cpu_pct: "0.00%".to_string(),
                            mem_usage: "0MiB".to_string(),
                            net_io: "0B / 0B".to_string(),
                        },
                    );
                }
            }
        }
    }

    // 2. 获取运行中容器的实时 CPU / 内存 / 网络吞吐 (docker stats --no-stream)
    if let Ok(st_out) = Command::new("docker")
        .args([
            "stats",
            "--no-stream",
            "--format",
            "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.NetIO}}",
        ])
        .output()
        .await
    {
        if st_out.status.success() {
            let text = String::from_utf8_lossy(&st_out.stdout);
            for line in text.lines() {
                let cols: Vec<&str> = line.split('|').collect();
                if cols.len() >= 4 {
                    let name = cols[0].trim().to_string();
                    let entry = map.entry(name).or_insert_with(|| ContainerLiveStats {
                        running: true,
                        status_text: "Up".to_string(),
                        ..Default::default()
                    });
                    entry.running = true;
                    entry.cpu_pct = cols[1].trim().to_string();
                    entry.mem_usage = cols[2].trim().to_string();
                    entry.net_io = cols[3].trim().to_string();
                }
            }
        }
    }

    map
}

/// 控制指定子服务容器（start / stop / restart）
pub async fn control_docker_container(container_name: &str, action: &str) -> Result<String, String> {
    let valid_action = match action {
        "start" | "stop" | "restart" => action,
        _ => return Err("不支持的容器操作指令".to_string()),
    };

    let out = Command::new("docker")
        .args([valid_action, container_name])
        .output()
        .await
        .map_err(|e| format!("调用 Docker CLI 失败: {e}"))?;

    if out.status.success() {
        Ok(format!(
            "容器 {} 已执行 {}",
            container_name, valid_action
        ))
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if stderr.is_empty() {
            format!("容器 {} 执行 {} 未成功（可能尚未创建容器）", container_name, valid_action)
        } else {
            stderr
        })
    }
}
