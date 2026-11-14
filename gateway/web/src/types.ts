export interface SessionUser {
  id: number;
  email: string;
  storage_dir: string;
  role: 'admin' | 'user';
  quota_gb: number;
  must_change_password?: boolean;
}

export interface GpuMetrics {
  available: boolean;
  name: string;
  utilization_pct: number;
  vram_used_mib: number;
  vram_total_mib: number;
  temperature_c: number;
  power_draw_w: number;
}

export interface SystemMetrics {
  cpu_brand: string;
  cpu_cores: number;
  cpu_usage_pct: number;
  mem_used_bytes: number;
  mem_total_bytes: number;
  disk_used_bytes: number;
  disk_total_bytes: number;
  gpu: GpuMetrics;
}

export interface ContainerLiveStats {
  running: boolean;
  status_text: string;
  status_code?: string;
  status_params?: Record<string, unknown>;
  cpu_pct: string;
  mem_usage: string;
  net_io: string;
}

export interface ServiceStatusView {
  service_id: string;
  display_name: string;
  description: string;
  container_name: string;
  enabled: boolean;
  is_exclusive: boolean;
  idle_timeout_minutes: number;
  occupied_by_email: string | null;
  occupied_since: number | null;
  last_active_at: number | null;
  container: ContainerLiveStats;
  runtime_kind?: 'builtin' | 'native' | 'container';
  container_exists?: boolean;
}

export interface ActiveTaskInfo {
  email: string;
  service_id: string;
  task: string;
  task_code?: string;
  task_params?: Record<string, unknown>;
  updated_at: number;
}

export interface MonitorSnapshot {
  timestamp: number;
  system: SystemMetrics;
  services: ServiceStatusView[];
  active_tasks: ActiveTaskInfo[];
}

export interface FileItem {
  name: string;
  rel_path: string;
  is_dir: boolean;
  size: number;
  modified_at: number;
}

export interface ListFilesResponse {
  scope: 'personal' | 'public';
  current_path: string;
  used_bytes: number;
  quota_bytes: number;
  items: FileItem[];
}

export type DriveSearchKind = 'all' | 'audio' | 'video' | 'image' | 'model' | 'document' | 'folder';
export interface DriveSearchResponse {
  scope: 'personal' | 'public';
  query: string;
  items: FileItem[];
  truncated: boolean;
  scanned_entries: number;
}
export interface DriveTrashItem {
  id: string;
  name: string;
  original_path: string;
  is_dir: boolean;
  size: number;
  deleted_at: number;
  expires_at: number;
}

export interface DriveOperationResult {
  path: string;
  ok: boolean;
  rel_path?: string;
  filename?: string;
  error?: string;
  code?: string;
  params?: Record<string, unknown>;
}

export interface DriveMoveResponse {
  results: DriveOperationResult[];
  succeeded: number;
  failed: number;
}

export interface ShareItem {
  token: string;
  owner_email: string;
  scope: string;
  filename: string;
  file_rel_path: string;
  file_size: number;
  file_sha256: string;
  download_count: number;
  created_at: number;
  expires_at: number;
}

export interface AdminUserItem {
  id: number;
  email: string;
  storage_dir: string;
  role: string;
  quota_gb: number;
  used_bytes: number;
  is_active: boolean;
  created_at: number;
  current_task: ActiveTaskInfo | null;
}

export interface UploadTaskProgress {
  id: string;
  file: File;
  scope: 'personal' | 'public';
  targetDir: string;
  status: 'hashing' | 'uploading' | 'paused' | 'verifying' | 'completed' | 'error';
  progressPct: number;
  uploadedChunks: number;
  totalChunks: number;
  speedBytesPerSec: number;
  sha256?: string;
  errorMsg?: string;
  savedFilename?: string;
  savedRelPath?: string;
}

export interface DownloadTask {
  id: string;
  user_email: string;
  url: string;
  format_mode: string;
  target_folder: string;
  status: 'queued' | 'running' | 'cancelling' | 'cancelled' | 'completed' | 'error';
  phase?: 'queued' | 'resolving' | 'downloading' | 'processing' | 'saving' | 'completed' | 'cancelling' | 'cancelled' | 'error';
  progress_percent?: number | null;
  downloaded_bytes?: number;
  total_bytes?: number | null;
  speed_bytes_per_sec?: number | null;
  eta_seconds?: number | null;
  cancellable?: boolean;
  progress_msg: string;
  progress_code?: string;
  progress_params?: Record<string, unknown>;
  output_file: string | null;
  created_at: number;
}

export interface DownloadTasksController {
  tasks: DownloadTask[];
  pendingCancels: Set<string>;
  submitting: boolean;
  refresh: (force?: boolean) => Promise<void>;
  submit: (input: { url: string; format_mode: string }) => Promise<boolean>;
  cancel: (task: DownloadTask) => Promise<void>;
}
