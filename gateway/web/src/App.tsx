import React, { useEffect, useRef, useState } from 'react';
import {
  HardDrive,
  Cpu,
  Users,
  Layers,
  Folder,
  FileText,
  Upload,
  FolderPlus,
  Download,
  Share2,
  Trash2,
  LogOut,
  KeyRound,
  Play,
  Square,
  RotateCw,
  ShieldAlert,
  Copy,
  Check,
  Pause,
  ChevronRight,
  Activity,
  Sparkles,
  Mail,
  CheckCircle2,
  AlertCircle,
  ExternalLink,
  Lock,
  Unlock,
  Tv,
  DownloadCloud,
  Wrench,
} from 'lucide-react';
import {
  AdminUserItem,
  ListFilesResponse,
  MonitorSnapshot,
  ServiceStatusView,
  SessionUser,
  ShareItem,
  UploadTaskProgress,
} from './types';
import { computeFileSha256, formatBytes } from './utils/sha256';
import { AuthView } from './components/AuthView';
import { PublicShareView } from './components/PublicShareView';
import { WatchPartyView } from './components/WatchPartyView';
import { DownloaderView } from './components/DownloaderView';
import { ToolboxView } from './components/ToolboxView';

type TabKey = 'drive' | 'watch' | 'downloader' | 'toolbox' | 'services' | 'monitor' | 'users';

export const App: React.FC = () => {
  // 检查当前 URL 是否为免登录公开分享提取页 `/s/:token`
  const path = window.location.pathname;
  if (path.startsWith('/s/')) {
    const shareToken = path.slice(3).split('/')[0];
    if (shareToken) {
      return <PublicShareView token={shareToken} />;
    }
  }

  const initialWatchRoomCode = path.startsWith('/watch/')
    ? path.slice(7).split('/')[0] || null
    : null;

  const [user, setUser] = useState<SessionUser | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [activeTab, setActiveTab] = useState<TabKey>(
    initialWatchRoomCode ? 'watch' : 'drive'
  );

  // 实时监控快照
  const [monitor, setMonitor] = useState<MonitorSnapshot | null>(null);

  // 网盘状态
  const [driveScope, setDriveScope] = useState<'personal' | 'public'>('personal');
  const [currentPath, setCurrentPath] = useState<string>('');
  const [driveData, setDriveData] = useState<ListFilesResponse | null>(null);
  const [shares, setShares] = useState<ShareItem[]>([]);
  const [newFolderName, setNewFolderName] = useState('');
  const [showMkdirModal, setShowMkdirModal] = useState(false);
  const [shareModalFile, setShareModalFile] = useState<string | null>(null);
  const [shareDays, setShareDays] = useState<number>(7);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);

  // 分片断点续传队列与暂停控制
  const [uploadQueue, setUploadQueue] = useState<UploadTaskProgress[]>([]);
  const pausedTasksRef = useRef<Set<string>>(new Set());
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // 管理员用户管理状态
  const [adminUsers, setAdminUsers] = useState<AdminUserItem[]>([]);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteQuota, setInviteQuota] = useState(50);
  const [inviteResult, setInviteResult] = useState<{
    email: string;
    password6: string;
    message: string;
    emailSent: boolean;
  } | null>(null);
  const [inviting, setInviting] = useState(false);

  // 顶栏修改密码弹窗（6位邮箱验证码）
  const [showChangePwd, setShowChangePwd] = useState(false);
  const [pwdCode, setPwdCode] = useState('');
  const [pwdNew, setPwdNew] = useState('');
  const [pwdMsg, setPwdMsg] = useState<string | null>(null);

  // 全局提示
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const notify = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 4500);
  };

  // 初始化校验会话
  useEffect(() => {
    fetch('/api/auth/me')
      .then(async (res) => {
        if (res.ok) {
          const u = await res.json();
          setUser(u);
          if (initialWatchRoomCode) {
            setActiveTab('watch');
          } else if (u.role === 'admin') {
            setActiveTab('monitor');
          }
        }
      })
      .finally(() => setAuthChecking(false));
  }, []);

  // 建立实时监控 WebSocket + 轮询兜底
  useEffect(() => {
    if (!user) return;
    let ws: WebSocket | null = null;
    const fetchSnapshot = () => {
      fetch('/api/monitor/snapshot')
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d) setMonitor(d);
        })
        .catch(() => {});
    };

    fetchSnapshot();
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    try {
      ws = new WebSocket(`${proto}//${window.location.host}/api/monitor/ws`);
      ws.onmessage = (ev) => {
        try {
          setMonitor(JSON.parse(ev.data));
        } catch {}
      };
    } catch {}

    const timer = setInterval(fetchSnapshot, 4000);
    return () => {
      clearInterval(timer);
      if (ws) ws.close();
    };
  }, [user]);

  // 加载网盘文件列表与分享列表
  const loadDriveFiles = async (scope = driveScope, relPath = currentPath) => {
    if (!user) return;
    try {
      const res = await fetch(
        `/api/drive/files?scope=${encodeURIComponent(scope)}&path=${encodeURIComponent(relPath)}`
      );
      const data = await res.json();
      if (res.ok) {
        setDriveData(data);
      } else {
        notify('err', data.error || '加载网盘目录失败');
      }
    } catch (e: any) {
      notify('err', e.message);
    }
  };

  const loadShares = async () => {
    if (!user) return;
    try {
      const res = await fetch('/api/drive/shares');
      if (res.ok) {
        setShares(await res.json());
      }
    } catch {}
  };

  const loadAdminUsers = async () => {
    if (!user || user.role !== 'admin') return;
    try {
      const res = await fetch('/api/admin/users');
      if (res.ok) {
        setAdminUsers(await res.json());
      }
    } catch {}
  };

  useEffect(() => {
    if (!user) return;
    loadDriveFiles(driveScope, currentPath);
    loadShares();
  }, [user, driveScope, currentPath]);

  useEffect(() => {
    if (user?.role === 'admin' && activeTab === 'users') {
      loadAdminUsers();
    }
  }, [user, activeTab]);

  // ==========================================================================
  // 8MB 分片断点续传 + SHA-256 完整性校验核心逻辑
  // ==========================================================================
  const startOrResumeUploadTask = async (
    file: File,
    scope: 'personal' | 'public',
    targetDir: string,
    existingTaskId?: string
  ) => {
    const taskId = existingTaskId || `${file.name}-${file.size}-${Date.now()}`;
    pausedTasksRef.current.delete(taskId);

    const updateTask = (patch: Partial<UploadTaskProgress>) => {
      setUploadQueue((prev) => {
        const exists = prev.some((t) => t.id === taskId);
        if (!exists) {
          return [
            {
              id: taskId,
              file,
              scope,
              targetDir,
              status: 'hashing',
              progressPct: 0,
              uploadedChunks: 0,
              totalChunks: 1,
              speedBytesPerSec: 0,
              ...patch,
            },
            ...prev,
          ];
        }
        return prev.map((t) => (t.id === taskId ? { ...t, ...patch } : t));
      });
    };

    try {
      updateTask({ status: 'hashing', errorMsg: undefined });
      const sha256 = await computeFileSha256(file, (pct) => {
        updateTask({ status: 'hashing', progressPct: pct });
      });

      if (pausedTasksRef.current.has(taskId)) {
        updateTask({ status: 'paused', sha256 });
        return;
      }

      // 1. 初始化/查询断点续传会话
      const initRes = await fetch('/api/drive/upload/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope,
          target_dir: targetDir,
          filename: file.name,
          total_size: file.size,
          file_sha256: sha256,
        }),
      });
      const initData = await initRes.json();
      if (!initRes.ok) {
        throw new Error(initData.error || '初始化分片上传失败');
      }

      const {
        upload_id,
        chunk_size,
        total_chunks,
        uploaded_chunks,
      }: {
        upload_id: string;
        chunk_size: number;
        total_chunks: number;
        uploaded_chunks: number[];
      } = initData;

      const doneSet = new Set<number>(uploaded_chunks);
      updateTask({
        status: 'uploading',
        sha256,
        totalChunks: total_chunks,
        uploadedChunks: doneSet.size,
        progressPct: Math.round((doneSet.size / Math.max(total_chunks, 1)) * 100),
      });

      // 2. 逐个上传未完成的分片（已上传成功的分片直接跳过，实现秒级断点续传）
      for (let idx = 0; idx < total_chunks; idx++) {
        if (doneSet.has(idx)) continue;
        if (pausedTasksRef.current.has(taskId)) {
          updateTask({ status: 'paused', speedBytesPerSec: 0 });
          return;
        }

        const startByte = idx * chunk_size;
        const endByte = Math.min(startByte + chunk_size, file.size);
        const chunkBlob = file.slice(startByte, endByte);
        const t0 = performance.now();

        const chunkRes = await fetch(`/api/drive/upload/chunk/${upload_id}/${idx}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: chunkBlob,
        });

        if (!chunkRes.ok) {
          const errData = await chunkRes.json().catch(() => ({}));
          throw new Error(errData.error || `分片 #${idx} 上传中断，可点击继续续传`);
        }

        const elapsedSec = Math.max((performance.now() - t0) / 1000, 0.05);
        const speed = chunkBlob.size / elapsedSec;
        doneSet.add(idx);

        updateTask({
          status: 'uploading',
          uploadedChunks: doneSet.size,
          progressPct: Math.round((doneSet.size / Math.max(total_chunks, 1)) * 100),
          speedBytesPerSec: speed,
        });
      }

      // 3. 请求服务端合并分片并核验完整文件 SHA-256
      updateTask({ status: 'verifying', progressPct: 99, speedBytesPerSec: 0 });
      const compRes = await fetch(`/api/drive/upload/complete/${upload_id}`, {
        method: 'POST',
      });
      const compData = await compRes.json();
      if (!compRes.ok) {
        throw new Error(compData.error || '服务端 SHA-256 校验未通过');
      }

      updateTask({ status: 'completed', progressPct: 100, speedBytesPerSec: 0 });
      notify('ok', `文件 ${file.name} 已完成分片上传并通过 SHA-256 校验`);
      loadDriveFiles(scope, targetDir);
    } catch (err: any) {
      updateTask({ status: 'error', errorMsg: err.message, speedBytesPerSec: 0 });
      notify('err', err.message);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    Array.from(files).forEach((f) => {
      startOrResumeUploadTask(f, driveScope, currentPath);
    });
    e.target.value = '';
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    const targetPath = currentPath
      ? `${currentPath}/${newFolderName.trim()}`
      : newFolderName.trim();
    const res = await fetch('/api/drive/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: driveScope, path: targetPath }),
    });
    const data = await res.json();
    if (res.ok) {
      setNewFolderName('');
      setShowMkdirModal(false);
      loadDriveFiles();
      notify('ok', '文件夹创建成功');
    } else {
      notify('err', data.error || '创建失败');
    }
  };

  const handleDeleteItem = async (relPath: string, name: string) => {
    if (!window.confirm(`确定要删除 "${name}" 吗？`)) return;
    const res = await fetch(
      `/api/drive/item?scope=${encodeURIComponent(driveScope)}&path=${encodeURIComponent(relPath)}`,
      { method: 'DELETE' }
    );
    if (res.ok) {
      loadDriveFiles();
      notify('ok', `已删除 ${name}`);
    } else {
      const d = await res.json().catch(() => ({}));
      notify('err', d.error || '删除失败');
    }
  };

  const handleCreateShare = async () => {
    if (!shareModalFile) return;
    const res = await fetch('/api/drive/shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: driveScope,
        path: shareModalFile,
        expires_in_days: shareDays,
      }),
    });
    const data = await res.json();
    if (res.ok) {
      setShareModalFile(null);
      loadShares();
      const shareUrl = `${window.location.origin}/s/${data.token}`;
      navigator.clipboard.writeText(shareUrl);
      notify('ok', `已生成 ${shareDays} 天免密分享链接并复制到剪贴板！`);
    } else {
      notify('err', data.error || '创建分享失败');
    }
  };

  // ==========================================================================
  // 子服务控制与单人 GPU 独占锁操作
  // ==========================================================================
  const handleAcquireService = async (serviceId: string) => {
    const res = await fetch(`/api/services/${serviceId}/acquire`, { method: 'POST' });
    const data = await res.json();
    if (res.ok) {
      notify('ok', data.message);
    } else {
      notify('err', data.error || '无法申请该服务');
    }
  };

  const handleReleaseService = async (serviceId: string) => {
    const res = await fetch(`/api/services/${serviceId}/release`, { method: 'POST' });
    const data = await res.json();
    if (res.ok) {
      notify('ok', data.message);
    } else {
      notify('err', data.error || '释放失败');
    }
  };

  const handleAdminServiceAction = async (serviceId: string, action: string) => {
    const res = await fetch(`/api/admin/services/${serviceId}/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    const data = await res.json();
    if (res.ok) {
      notify('ok', data.message);
    } else {
      notify('err', data.error || '执行控制指令失败');
    }
  };

  // ==========================================================================
  // 管理员输入邮箱一键生成 6 位随机密码并发送 QQ 邮件
  // ==========================================================================
  const handleAdminInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim()) return;
    setInviting(true);
    setInviteResult(null);
    try {
      const res = await fetch('/api/admin/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: inviteEmail.trim(), quota_gb: inviteQuota }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || '生成账号失败');
      }
      setInviteResult({
        email: data.email,
        password6: data.generated_password_6char,
        message: data.message,
        emailSent: data.email_sent,
      });
      setInviteEmail('');
      loadAdminUsers();
    } catch (err: any) {
      notify('err', err.message);
    } finally {
      setInviting(false);
    }
  };

  const handleUpdateUserQuota = async (userId: number, quotaGb: number) => {
    const res = await fetch(`/api/admin/users/${userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ quota_gb: quotaGb }),
    });
    if (res.ok) {
      notify('ok', `已更新配额为 ${quotaGb} GB`);
      loadAdminUsers();
    }
  };

  const handleToggleUserStatus = async (userId: number, active: boolean) => {
    const res = await fetch(`/api/admin/users/${userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: active }),
    });
    if (res.ok) {
      notify('ok', active ? '已启用该好友账号' : '已停用该好友账号');
      loadAdminUsers();
    }
  };

  if (authChecking) {
    return (
      <div className="min-h-screen bg-[#F8FAFD] flex items-center justify-center text-sm text-[#444746]">
        正在加载 Open-Service...
      </div>
    );
  }

  if (!user) {
    return <AuthView onLoginSuccess={(u) => setUser(u)} />;
  }

  const breadcrumbs = currentPath ? currentPath.split('/').filter(Boolean) : [];

  return (
    <div className="min-h-screen bg-[#F8FAFD] flex flex-col">
      {/* 全局 Google Material 3 通知横幅 */}
      {toast && (
        <div
          className={`fixed bottom-6 right-6 z-50 px-5 py-3.5 rounded-2xl shadow-md border text-xs font-medium flex items-center gap-2.5 transition ${
            toast.type === 'ok'
              ? 'bg-[#041E49] text-[#D3E3FD] border-[#0B57D0]/30'
              : 'bg-[#B3261E] text-white border-[#B3261E]'
          }`}
        >
          {toast.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0" />
          )}
          <span>{toast.text}</span>
        </div>
      )}

      {/* 顶部 Google Workspace 风格导航栏 */}
      <header className="h-16 px-6 bg-[#F8FAFD] border-b border-[#E1E3E1] flex items-center justify-between sticky top-0 z-30">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-[#D3E3FD] text-[#0B57D0] flex items-center justify-center font-semibold text-lg shadow-2xs">
            O
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-lg font-medium text-[#1F1F1F] tracking-tight">
                Open-Service
              </span>
              <span className="text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-[#D3E3FD] text-[#041E49]">
                Tailscale Funnel Gateway
              </span>
            </div>
            <p className="text-xs text-[#444746] hidden sm:block">
              Rust 低内存总控网关 · 独立网盘子服务 · RTX 4060 GPU 沙盒工坊
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {monitor && (
            <div className="hidden lg:flex items-center gap-4 bg-[#F0F4F9] px-4 py-1.5 rounded-full text-xs text-[#444746]">
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-[#34A853] animate-pulse" />
                CPU{' '}
                <strong className="font-mono-google text-[#1F1F1F]">
                  {monitor.system.cpu_usage_pct.toFixed(1)}%
                </strong>
              </span>
              <span>•</span>
              <span>
                内存{' '}
                <strong className="font-mono-google text-[#1F1F1F]">
                  {formatBytes(monitor.system.mem_used_bytes)}
                </strong>
              </span>
              <span>•</span>
              <span>
                RTX 4060 显存{' '}
                <strong className="font-mono-google text-[#0B57D0]">
                  {monitor.system.gpu.vram_used_mib} / {monitor.system.gpu.vram_total_mib} MiB
                </strong>
              </span>
            </div>
          )}

          <button
            onClick={() => setShowChangePwd(true)}
            className="px-3.5 py-2 rounded-full hover:bg-[#E9EEF6] text-xs font-medium text-[#444746] inline-flex items-center gap-1.5 transition cursor-pointer"
          >
            <KeyRound className="w-3.5 h-3.5 text-[#0B57D0]" />
            <span className="hidden sm:inline">验证码改密</span>
          </button>

          <div className="bg-white border border-[#E1E3E1] rounded-full pl-3.5 pr-2 py-1 flex items-center gap-2">
            <div className="text-xs">
              <span className="font-medium text-[#1F1F1F]">{user.email}</span>
              <span className="ml-1.5 px-2 py-0.5 rounded-full text-[10px] font-medium bg-[#E9EEF6] text-[#0B57D0]">
                {user.role === 'admin' ? '唯一管理员' : `${user.quota_gb}GB`}
              </span>
            </div>
            <button
              onClick={async () => {
                await fetch('/api/auth/logout', { method: 'POST' });
                setUser(null);
              }}
              title="退出登录"
              className="p-1.5 rounded-full hover:bg-[#FCE8E6] text-[#444746] hover:text-[#B3261E] transition cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      {/* 主体：左侧 Google Material 3 胶囊导航栏 + 右侧内容画布 */}
      <div className="flex-1 flex flex-col md:flex-row max-w-[1600px] w-full mx-auto">
        <aside className="w-full md:w-64 p-4 space-y-1.5 shrink-0">
          <button
            onClick={() => setActiveTab('drive')}
            className={`w-full flex items-center gap-3 px-4 py-3 rounded-full text-sm font-medium transition cursor-pointer ${
              activeTab === 'drive'
                ? 'bg-[#D3E3FD] text-[#041E49]'
                : 'text-[#444746] hover:bg-[#E9EEF6]'
            }`}
          >
            <HardDrive className="w-4 h-4" />
            我的云端硬盘 (Drive)
          </button>

          <button
            onClick={() => setActiveTab('watch')}
            className={`w-full flex items-center gap-3 px-4 py-3 rounded-full text-sm font-medium transition cursor-pointer ${
              activeTab === 'watch'
                ? 'bg-[#D3E3FD] text-[#041E49]'
                : 'text-[#444746] hover:bg-[#E9EEF6]'
            }`}
          >
            <Tv className="w-4 h-4" />
            好友一起看放映室
          </button>

          <button
            onClick={() => setActiveTab('downloader')}
            className={`w-full flex items-center gap-3 px-4 py-3 rounded-full text-sm font-medium transition cursor-pointer ${
              activeTab === 'downloader'
                ? 'bg-[#D3E3FD] text-[#041E49]'
                : 'text-[#444746] hover:bg-[#E9EEF6]'
            }`}
          >
            <DownloadCloud className="w-4 h-4" />
            音视频提取直存网盘
          </button>

          <button
            onClick={() => setActiveTab('toolbox')}
            className={`w-full flex items-center gap-3 px-4 py-3 rounded-full text-sm font-medium transition cursor-pointer ${
              activeTab === 'toolbox'
                ? 'bg-[#D3E3FD] text-[#041E49]'
                : 'text-[#444746] hover:bg-[#E9EEF6]'
            }`}
          >
            <Wrench className="w-4 h-4" />
            全能私享工具箱
          </button>

          <button
            onClick={() => setActiveTab('services')}
            className={`w-full flex items-center gap-3 px-4 py-3 rounded-full text-sm font-medium transition cursor-pointer ${
              activeTab === 'services'
                ? 'bg-[#D3E3FD] text-[#041E49]'
                : 'text-[#444746] hover:bg-[#E9EEF6]'
            }`}
          >
            <Sparkles className="w-4 h-4" />
            Applio + UVR5 工坊
          </button>

          <button
            onClick={() => setActiveTab('monitor')}
            className={`w-full flex items-center gap-3 px-4 py-3 rounded-full text-sm font-medium transition cursor-pointer ${
              activeTab === 'monitor'
                ? 'bg-[#D3E3FD] text-[#041E49]'
                : 'text-[#444746] hover:bg-[#E9EEF6]'
            }`}
          >
            <Activity className="w-4 h-4" />
            实时监控与服务开关
          </button>

          {user.role === 'admin' && (
            <button
              onClick={() => setActiveTab('users')}
              className={`w-full flex items-center gap-3 px-4 py-3 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'users'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <Users className="w-4 h-4" />
              好友发号与配额管理
            </button>
          )}

          {/* 左侧底部个人网盘容量卡片 */}
          {driveData && (
            <div className="mt-6 pt-6 border-t border-[#E1E3E1] px-3 space-y-2">
              <div className="flex items-center justify-between text-xs text-[#444746]">
                <span>个人隔离存储空间</span>
                <span className="font-mono-google font-medium text-[#1F1F1F]">
                  {Math.min(
                    100,
                    Math.round((driveData.used_bytes / Math.max(driveData.quota_bytes, 1)) * 100)
                  )}
                  %
                </span>
              </div>
              <div className="w-full h-2 rounded-full bg-[#E9EEF6] overflow-hidden">
                <div
                  className="h-full bg-[#0B57D0] rounded-full transition-all"
                  style={{
                    width: `${Math.min(
                      100,
                      (driveData.used_bytes / Math.max(driveData.quota_bytes, 1)) * 100
                    )}%`,
                  }}
                />
              </div>
              <div className="text-[11px] text-[#444746] font-mono-google">
                已用 {formatBytes(driveData.used_bytes)} / 共 {formatBytes(driveData.quota_bytes)}
              </div>
              <div className="text-[11px] text-[#747775]">
                物理隔离路径: <code className="font-mono-google">users/{user.storage_dir}</code>
              </div>
            </div>
          )}
        </aside>

        {/* 右侧主视图区 */}
        <main className="flex-1 p-4 md:p-6">
          {/* ================================================================
              TAB 1: Google Drive 风格个人隔离网盘 + 公共资源池
             ================================================================ */}
          {activeTab === 'drive' && (
            <div className="bg-white rounded-[28px] border border-[#E1E3E1] p-6 shadow-2xs space-y-6">
              {/* 顶部空间切换与操作按钮 */}
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="inline-flex rounded-full bg-[#F0F4F9] p-1">
                  <button
                    onClick={() => {
                      setDriveScope('personal');
                      setCurrentPath('');
                    }}
                    className={`px-4 py-2 rounded-full text-xs font-medium transition cursor-pointer ${
                      driveScope === 'personal'
                        ? 'bg-white text-[#0B57D0] shadow-2xs'
                        : 'text-[#444746] hover:text-[#1F1F1F]'
                    }`}
                  >
                    我的私人网盘（物理隔离）
                  </button>
                  <button
                    onClick={() => {
                      setDriveScope('public');
                      setCurrentPath('');
                    }}
                    className={`px-4 py-2 rounded-full text-xs font-medium transition cursor-pointer ${
                      driveScope === 'public'
                        ? 'bg-white text-[#0B57D0] shadow-2xs'
                        : 'text-[#444746] hover:text-[#1F1F1F]'
                    }`}
                  >
                    公共共享资源区（全员可读）
                  </button>
                </div>

                {(driveScope === 'personal' || user.role === 'admin') && (
                  <div className="flex items-center gap-2.5">
                    <button
                      onClick={() => setShowMkdirModal(true)}
                      className="px-4 py-2.5 rounded-full bg-[#F0F4F9] hover:bg-[#E9EEF6] text-[#1F1F1F] text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer"
                    >
                      <FolderPlus className="w-4 h-4 text-[#0B57D0]" />
                      新建文件夹
                    </button>

                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      className="hidden"
                      onChange={handleFileSelect}
                    />
                    <button
                      onClick={() => fileInputRef.current?.click()}
                      className="px-5 py-2.5 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white text-xs font-medium inline-flex items-center gap-2 shadow-xs transition cursor-pointer"
                    >
                      <Upload className="w-4 h-4" />
                      上传文件（8MB 分片断点续传 + SHA-256 校验）
                    </button>
                  </div>
                )}
              </div>

              {/* 面包屑多级目录导航 */}
              <div className="flex items-center flex-wrap gap-1 text-sm bg-[#F8FAFD] px-4 py-2.5 rounded-2xl border border-[#E1E3E1]">
                <button
                  onClick={() => setCurrentPath('')}
                  className="font-medium text-[#0B57D0] hover:underline cursor-pointer"
                >
                  {driveScope === 'personal' ? '我的根目录' : '公共资源池'}
                </button>
                {breadcrumbs.map((part, idx) => {
                  const subPath = breadcrumbs.slice(0, idx + 1).join('/');
                  return (
                    <React.Fragment key={subPath}>
                      <ChevronRight className="w-4 h-4 text-[#747775]" />
                      <button
                        onClick={() => setCurrentPath(subPath)}
                        className="font-medium text-[#1F1F1F] hover:text-[#0B57D0] cursor-pointer"
                      >
                        {part}
                      </button>
                    </React.Fragment>
                  );
                })}
              </div>

              {/* 实时分片断点续传队列面板 */}
              {uploadQueue.length > 0 && (
                <div className="bg-[#F0F4F9] rounded-2xl p-4 space-y-3 border border-[#D3E3FD]">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-[#041E49]">
                      分片断点续传与 SHA-256 完整性校验队列
                    </span>
                    <button
                      onClick={() =>
                        setUploadQueue((prev) => prev.filter((t) => t.status !== 'completed'))
                      }
                      className="text-xs text-[#0B57D0] hover:underline cursor-pointer"
                    >
                      清理已完成记录
                    </button>
                  </div>
                  <div className="space-y-2">
                    {uploadQueue.map((t) => (
                      <div
                        key={t.id}
                        className="bg-white rounded-xl p-3 border border-[#E1E3E1] flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 text-xs font-medium text-[#1F1F1F]">
                            <span className="truncate">{t.file.name}</span>
                            <span className="font-mono-google text-[#444746]">
                              ({formatBytes(t.file.size)})
                            </span>
                          </div>
                          <div className="text-[11px] text-[#444746] mt-1 flex flex-wrap items-center gap-x-3">
                            <span>
                              状态:{' '}
                              {t.status === 'hashing' && '正在预计算文件 SHA-256...'}
                              {t.status === 'uploading' &&
                                `分片上传中 (${t.uploadedChunks}/${t.totalChunks} 分片)`}
                              {t.status === 'paused' &&
                                `已暂停在 ${t.uploadedChunks}/${t.totalChunks} 分片（点击继续可断点续传）`}
                              {t.status === 'verifying' && '服务端正在合并分片并核验 SHA-256...'}
                              {t.status === 'completed' && '✅ 已完成并通过 SHA-256 校验'}
                              {t.status === 'error' && `❌ ${t.errorMsg}`}
                            </span>
                            {t.speedBytesPerSec > 0 && (
                              <span className="font-mono-google text-[#0B57D0]">
                                {formatBytes(t.speedBytesPerSec)}/s
                              </span>
                            )}
                            {t.sha256 && (
                              <span className="font-mono-google text-[10px] text-[#747775]">
                                SHA-256: {t.sha256.slice(0, 16)}...
                              </span>
                            )}
                          </div>
                          <div className="w-full h-1.5 bg-[#E9EEF6] rounded-full mt-2 overflow-hidden">
                            <div
                              className={`h-full transition-all ${
                                t.status === 'completed'
                                  ? 'bg-[#34A853]'
                                  : t.status === 'error'
                                  ? 'bg-[#EA4335]'
                                  : 'bg-[#0B57D0]'
                              }`}
                              style={{ width: `${t.progressPct}%` }}
                            />
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {t.status === 'uploading' && (
                            <button
                              onClick={() => pausedTasksRef.current.add(t.id)}
                              className="px-3 py-1.5 rounded-full bg-[#E9EEF6] hover:bg-[#D3E3FD] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Pause className="w-3.5 h-3.5" />
                              暂停
                            </button>
                          )}
                          {(t.status === 'paused' || t.status === 'error') && (
                            <button
                              onClick={() =>
                                startOrResumeUploadTask(t.file, t.scope, t.targetDir, t.id)
                              }
                              className="px-3 py-1.5 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Play className="w-3.5 h-3.5" />
                              继续断点续传
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 文件与目录表格 */}
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#E1E3E1] text-xs text-[#444746]">
                      <th className="py-3 px-4 font-medium">名称</th>
                      <th className="py-3 px-4 font-medium">大小</th>
                      <th className="py-3 px-4 font-medium">修改时间</th>
                      <th className="py-3 px-4 font-medium text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E1E3E1]/60 text-sm">
                    {driveData?.items.length === 0 && (
                      <tr>
                        <td colSpan={4} className="py-12 text-center text-xs text-[#747775]">
                          当前文件夹为空，可点击右上角新建文件夹或上传文件
                        </td>
                      </tr>
                    )}
                    {driveData?.items.map((item) => (
                      <tr key={item.rel_path} className="hover:bg-[#F8FAFD] transition">
                        <td className="py-3 px-4">
                          {item.is_dir ? (
                            <button
                              onClick={() => setCurrentPath(item.rel_path)}
                              className="inline-flex items-center gap-2.5 font-medium text-[#1F1F1F] hover:text-[#0B57D0] cursor-pointer"
                            >
                              <Folder className="w-5 h-5 text-[#0B57D0] fill-[#D3E3FD]" />
                              <span>{item.name}</span>
                            </button>
                          ) : (
                            <div className="inline-flex items-center gap-2.5 text-[#1F1F1F]">
                              <FileText className="w-5 h-5 text-[#444746]" />
                              <span>{item.name}</span>
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 font-mono-google text-xs text-[#444746]">
                          {item.is_dir ? '—' : formatBytes(item.size)}
                        </td>
                        <td className="py-3 px-4 text-xs text-[#444746]">
                          {item.modified_at
                            ? new Date(item.modified_at * 1000).toLocaleString('zh-CN')
                            : '—'}
                        </td>
                        <td className="py-3 px-4 text-right space-x-1">
                          {!item.is_dir && (
                            <>
                              <a
                                href={`/api/drive/download?scope=${encodeURIComponent(
                                  driveScope
                                )}&path=${encodeURIComponent(item.rel_path)}`}
                                download={item.name}
                                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full hover:bg-[#D3E3FD] text-[#0B57D0] text-xs font-medium transition"
                                title="支持 HTTP Range 断点续传下载"
                              >
                                <Download className="w-3.5 h-3.5" />
                                下载
                              </a>
                              <button
                                onClick={() => {
                                  setShareModalFile(item.rel_path);
                                  setShareDays(7);
                                }}
                                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full hover:bg-[#D3E3FD] text-[#0B57D0] text-xs font-medium transition cursor-pointer"
                              >
                                <Share2 className="w-3.5 h-3.5" />
                                分享
                              </button>
                            </>
                          )}
                          {(driveScope === 'personal' || user.role === 'admin') && (
                            <button
                              onClick={() => handleDeleteItem(item.rel_path, item.name)}
                              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full hover:bg-[#FCE8E6] text-[#B3261E] text-xs font-medium transition cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              删除
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* 已创建的免密分享链接列表（最晚7天过期） */}
              {shares.length > 0 && (
                <div className="pt-4 border-t border-[#E1E3E1] space-y-3">
                  <h3 className="text-xs font-semibold text-[#444746] uppercase tracking-wider">
                    当前有效的免登录公开分享链接（拿到链接即可直接下载，最晚 7 天自动过期）
                  </h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {shares.map((s) => {
                      const fullLink = `${window.location.origin}/s/${s.token}`;
                      return (
                        <div
                          key={s.token}
                          className="bg-[#F8FAFD] border border-[#E1E3E1] rounded-2xl p-4 flex items-center justify-between gap-3"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-[#1F1F1F] truncate">
                              {s.filename}{' '}
                              <span className="font-mono-google text-[#444746]">
                                ({formatBytes(s.file_size)})
                              </span>
                            </div>
                            <div className="text-[11px] font-mono-google text-[#0B57D0] truncate mt-0.5">
                              {fullLink}
                            </div>
                            <div className="text-[11px] text-[#747775] mt-1">
                              已下载 {s.download_count} 次 · 过期时间:{' '}
                              {new Date(s.expires_at * 1000).toLocaleString('zh-CN')}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              onClick={() => {
                                navigator.clipboard.writeText(fullLink);
                                setCopiedToken(s.token);
                                setTimeout(() => setCopiedToken(null), 2000);
                              }}
                              className="px-3 py-1.5 rounded-full bg-[#D3E3FD] text-[#041E49] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                            >
                              {copiedToken === s.token ? (
                                <Check className="w-3.5 h-3.5" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                              {copiedToken === s.token ? '已复制' : '复制'}
                            </button>
                            <button
                              onClick={async () => {
                                await fetch(`/api/drive/shares/${s.token}`, { method: 'DELETE' });
                                loadShares();
                              }}
                              className="p-1.5 rounded-full hover:bg-[#FCE8E6] text-[#B3261E] cursor-pointer"
                              title="取消分享"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ================================================================
              TAB: 好友一起看同步放映室 (6位房间号 + 分享直达 + WebSocket 同步)
             ================================================================ */}
          {activeTab === 'watch' && (
            <WatchPartyView
              user={user}
              initialRoomCode={initialWatchRoomCode}
              notify={notify}
            />
          )}

          {/* ================================================================
              TAB: 全网音视频无损提取直存网盘
             ================================================================ */}
          {activeTab === 'downloader' && (
            <DownloaderView
              notify={notify}
              onOpenDriveFolder={(folder) => {
                setDriveScope('personal');
                setCurrentPath(folder);
                setActiveTab('drive');
              }}
            />
          )}

          {/* ================================================================
              TAB: 全能私享工具箱
             ================================================================ */}
          {activeTab === 'toolbox' && <ToolboxView notify={notify} />}

          {/* ================================================================
              TAB 2: 子服务与 Applio AI 语音工坊（单人沙盒锁 + 网盘联动）
             ================================================================ */}
          {activeTab === 'services' && (
            <div className="space-y-6">
              <div className="bg-white rounded-[28px] border border-[#E1E3E1] p-6">
                <h2 className="text-lg font-medium text-[#1F1F1F]">子服务工坊与 GPU 沙盒调度</h2>
                <p className="text-xs text-[#444746] mt-1">
                  像 Applio 这类原本为单人设计的 GPU 应用，启动时会自动将你的个人网盘目录（
                  <code className="font-mono-google text-[#0B57D0]">
                    storage/users/{user.storage_dir}/applio
                  </code>
                  ）挂载为专属工作区，实现好友间 100% 物理数据隔离，并在连续 30 分钟无操作后自动关停容器释放 8GB 显存。
                </p>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-5 mt-6">
                  {monitor?.services.map((svc: ServiceStatusView) => {
                    const isMine = svc.occupied_by_email === user.email;
                    const isOccupiedByOther =
                      Boolean(svc.occupied_by_email) && svc.occupied_by_email !== user.email;

                    return (
                      <div
                        key={svc.service_id}
                        className="rounded-3xl border border-[#E1E3E1] bg-[#F8FAFD] p-6 flex flex-col justify-between gap-5"
                      >
                        <div className="space-y-3">
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <h3 className="text-base font-semibold text-[#1F1F1F]">
                                {svc.display_name}
                              </h3>
                              <span className="text-[11px] font-mono-google text-[#747775]">
                                容器: {svc.container_name}
                              </span>
                            </div>
                            <span
                              className={`px-3 py-1 rounded-full text-xs font-medium ${
                                !svc.enabled
                                  ? 'bg-[#FCE8E6] text-[#B3261E]'
                                  : isOccupiedByOther
                                  ? 'bg-[#FEF7E0] text-[#B06000]'
                                  : 'bg-[#E6F4EA] text-[#137333]'
                              }`}
                            >
                              {!svc.enabled
                                ? '管理员已关闭'
                                : svc.is_exclusive
                                ? svc.occupied_by_email
                                  ? `独占中: ${svc.occupied_by_email}`
                                  : 'GPU 空闲可申请'
                                : '多用户并发运行中'}
                            </span>
                          </div>

                          <p className="text-xs text-[#444746] leading-relaxed">{svc.description}</p>

                          {svc.is_exclusive && (
                            <div className="bg-white rounded-2xl p-3.5 border border-[#E1E3E1] text-xs space-y-1.5">
                              <div className="flex items-center justify-between">
                                <span className="text-[#444746]">当前状态锁：</span>
                                <span className="font-medium text-[#1F1F1F]">
                                  {svc.occupied_by_email
                                    ? `${svc.occupied_by_email} 正在使用`
                                    : '无人占用（显卡已休眠）'}
                                </span>
                              </div>
                              <div className="flex items-center justify-between">
                                <span className="text-[#444746]">自动释放策略：</span>
                                <span className="font-mono-google text-[#0B57D0]">
                                  闲置满 {svc.idle_timeout_minutes} 分钟自动关停释放显存
                                </span>
                              </div>
                            </div>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2.5 pt-2">
                          {svc.service_id === 'drive' ? (
                            <button
                              onClick={() => setActiveTab('drive')}
                              className="px-5 py-2.5 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <HardDrive className="w-4 h-4" />
                              打开我的网盘
                            </button>
                          ) : (
                            <>
                              {!isOccupiedByOther && (
                                <button
                                  disabled={!svc.enabled}
                                  onClick={() => handleAcquireService(svc.service_id)}
                                  className="px-5 py-2.5 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] disabled:opacity-40 text-white text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer"
                                >
                                  <Lock className="w-3.5 h-3.5" />
                                  {isMine ? '刷新续期并挂载我的网盘目录' : '申请独占并启动服务'}
                                </button>
                              )}

                              {isMine && (
                                <>
                                  <a
                                    href="/applio/"
                                    target="_blank"
                                    rel="noreferrer"
                                    className="px-4 py-2.5 rounded-full bg-[#D3E3FD] text-[#041E49] text-xs font-medium inline-flex items-center gap-1.5"
                                  >
                                    <ExternalLink className="w-3.5 h-3.5" />
                                    进入 Applio WebUI
                                  </a>
                                  <button
                                    onClick={() => handleReleaseService(svc.service_id)}
                                    className="px-4 py-2.5 rounded-full bg-[#FCE8E6] text-[#B3261E] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                                  >
                                    <Unlock className="w-3.5 h-3.5" />
                                    结束使用并释放显存
                                  </button>
                                </>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* ================================================================
              TAB 3: 实时硬件监控 (GPU/CPU/32G内存/700G磁盘) + 谁在使用 + 管理员一键开关
             ================================================================ */}
          {activeTab === 'monitor' && monitor && (
            <div className="space-y-6">
              {/* 四大硬件实时指标卡片 */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                {/* GPU 卡片 */}
                <div className="bg-white rounded-3xl border border-[#E1E3E1] p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-[#444746]">GPU 显卡实时负载</span>
                    <span className="px-2.5 py-0.5 rounded-full text-[11px] font-mono-google bg-[#D3E3FD] text-[#041E49]">
                      {monitor.system.gpu.temperature_c}°C · {monitor.system.gpu.power_draw_w.toFixed(0)}W
                    </span>
                  </div>
                  <div className="text-sm font-semibold text-[#1F1F1F] truncate">
                    {monitor.system.gpu.name}
                  </div>
                  <div className="flex items-baseline justify-between">
                    <span className="text-2xl font-semibold font-mono-google text-[#0B57D0]">
                      {monitor.system.gpu.utilization_pct.toFixed(0)}%
                    </span>
                    <span className="text-xs font-mono-google text-[#444746]">
                      显存: {monitor.system.gpu.vram_used_mib} / {monitor.system.gpu.vram_total_mib} MiB
                    </span>
                  </div>
                  <div className="w-full h-2 rounded-full bg-[#E9EEF6] overflow-hidden">
                    <div
                      className="h-full bg-[#0B57D0] transition-all"
                      style={{
                        width: `${Math.min(
                          100,
                          (monitor.system.gpu.vram_used_mib /
                            Math.max(monitor.system.gpu.vram_total_mib, 1)) *
                            100
                        )}%`,
                      }}
                    />
                  </div>
                </div>

                {/* CPU 卡片 */}
                <div className="bg-white rounded-3xl border border-[#E1E3E1] p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-[#444746]">处理器 (CPU)</span>
                    <span className="text-xs font-mono-google text-[#747775]">
                      {monitor.system.cpu_cores} 逻辑核心
                    </span>
                  </div>
                  <div className="text-sm font-semibold text-[#1F1F1F] truncate">
                    {monitor.system.cpu_brand}
                  </div>
                  <div className="text-2xl font-semibold font-mono-google text-[#1F1F1F]">
                    {monitor.system.cpu_usage_pct.toFixed(1)}%
                  </div>
                  <div className="w-full h-2 rounded-full bg-[#E9EEF6] overflow-hidden">
                    <div
                      className="h-full bg-[#34A853] transition-all"
                      style={{ width: `${Math.min(100, monitor.system.cpu_usage_pct)}%` }}
                    />
                  </div>
                </div>

                {/* 内存卡片 */}
                <div className="bg-white rounded-3xl border border-[#E1E3E1] p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-[#444746]">系统内存占用 (RAM)</span>
                    <span className="text-xs font-mono-google text-[#0B57D0]">Rust 防 OOM 守护</span>
                  </div>
                  <div className="text-sm font-semibold text-[#1F1F1F]">
                    共 {formatBytes(monitor.system.mem_total_bytes)}
                  </div>
                  <div className="flex items-baseline justify-between">
                    <span className="text-2xl font-semibold font-mono-google text-[#1F1F1F]">
                      {formatBytes(monitor.system.mem_used_bytes)}
                    </span>
                    <span className="text-xs font-mono-google text-[#444746]">
                      {(
                        (monitor.system.mem_used_bytes /
                          Math.max(monitor.system.mem_total_bytes, 1)) *
                        100
                      ).toFixed(1)}
                      %
                    </span>
                  </div>
                  <div className="w-full h-2 rounded-full bg-[#E9EEF6] overflow-hidden">
                    <div
                      className="h-full bg-[#FBBC05] transition-all"
                      style={{
                        width: `${Math.min(
                          100,
                          (monitor.system.mem_used_bytes /
                            Math.max(monitor.system.mem_total_bytes, 1)) *
                            100
                        )}%`,
                      }}
                    />
                  </div>
                </div>

                {/* 700G 存储池卡片 */}
                <div className="bg-white rounded-3xl border border-[#E1E3E1] p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-[#444746]">存储池磁盘容量 (F:\)</span>
                    <span className="text-xs font-mono-google text-[#747775]">物理隔离池</span>
                  </div>
                  <div className="text-sm font-semibold text-[#1F1F1F]">
                    总容量 {formatBytes(monitor.system.disk_total_bytes)}
                  </div>
                  <div className="flex items-baseline justify-between">
                    <span className="text-2xl font-semibold font-mono-google text-[#1F1F1F]">
                      {formatBytes(monitor.system.disk_used_bytes)}
                    </span>
                    <span className="text-xs font-mono-google text-[#444746]">
                      剩余{' '}
                      {formatBytes(
                        Math.max(0, monitor.system.disk_total_bytes - monitor.system.disk_used_bytes)
                      )}
                    </span>
                  </div>
                  <div className="w-full h-2 rounded-full bg-[#E9EEF6] overflow-hidden">
                    <div
                      className="h-full bg-[#0B57D0] transition-all"
                      style={{
                        width: `${Math.min(
                          100,
                          (monitor.system.disk_used_bytes /
                            Math.max(monitor.system.disk_total_bytes, 1)) *
                            100
                        )}%`,
                      }}
                    />
                  </div>
                </div>
              </div>

              {/* 子服务占用监控与唯一管理员一键开关面板 */}
              <div className="bg-white rounded-[28px] border border-[#E1E3E1] p-6 space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-base font-semibold text-[#1F1F1F]">
                      子服务容器监控与管理员总控开关
                    </h2>
                    <p className="text-xs text-[#444746] mt-0.5">
                      实时查看各子服务 CPU / 内存占用、当前占用者，唯一管理员可随时一键开启/关闭服务或强制释放显存
                    </p>
                  </div>
                </div>

                <div className="space-y-3">
                  {monitor.services.map((svc) => (
                    <div
                      key={svc.service_id}
                      className="rounded-2xl border border-[#E1E3E1] bg-[#F8FAFD] p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2.5">
                          <span
                            className={`w-2.5 h-2.5 rounded-full ${
                              svc.enabled ? 'bg-[#34A853]' : 'bg-[#EA4335]'
                            }`}
                          />
                          <span className="font-semibold text-sm text-[#1F1F1F]">
                            {svc.display_name}
                          </span>
                          <span className="font-mono-google text-xs text-[#747775]">
                            [{svc.container_name}]
                          </span>
                        </div>
                        <div className="text-xs text-[#444746] flex flex-wrap items-center gap-x-4 gap-y-1">
                          <span>状态: {svc.container.status_text}</span>
                          <span className="font-mono-google">CPU: {svc.container.cpu_pct}</span>
                          <span className="font-mono-google">内存: {svc.container.mem_usage}</span>
                          {svc.occupied_by_email && (
                            <span className="text-[#0B57D0] font-medium">
                              当前使用者: {svc.occupied_by_email}
                            </span>
                          )}
                        </div>
                      </div>

                      {user.role === 'admin' && (
                        <div className="flex flex-wrap items-center gap-2">
                          {/* Google M3 风格开关按钮 */}
                          <button
                            onClick={() =>
                              handleAdminServiceAction(
                                svc.service_id,
                                svc.enabled ? 'disable' : 'enable'
                              )
                            }
                            className={`px-4 py-2 rounded-full text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer ${
                              svc.enabled
                                ? 'bg-[#E6F4EA] text-[#137333] hover:bg-[#CEEAD6]'
                                : 'bg-[#FCE8E6] text-[#B3261E] hover:bg-[#F9DEDC]'
                            }`}
                          >
                            {svc.enabled ? '● 服务已开启（点击关闭）' : '○ 服务已关闭（点击开启）'}
                          </button>

                          <button
                            onClick={() => handleAdminServiceAction(svc.service_id, 'start')}
                            className="px-3 py-2 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#F0F4F9] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Play className="w-3.5 h-3.5 text-[#137333]" />
                            启动容器
                          </button>

                          <button
                            onClick={() => handleAdminServiceAction(svc.service_id, 'stop')}
                            className="px-3 py-2 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#F0F4F9] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Square className="w-3.5 h-3.5 text-[#B3261E]" />
                            停止容器
                          </button>

                          <button
                            onClick={() => handleAdminServiceAction(svc.service_id, 'restart')}
                            className="px-3 py-2 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#F0F4F9] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                          >
                            <RotateCw className="w-3.5 h-3.5 text-[#0B57D0]" />
                            重启
                          </button>

                          {svc.is_exclusive && svc.occupied_by_email && (
                            <button
                              onClick={() => handleAdminServiceAction(svc.service_id, 'force_evict')}
                              className="px-3.5 py-2 rounded-full bg-[#FCE8E6] text-[#B3261E] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                            >
                              <ShieldAlert className="w-3.5 h-3.5" />
                              强制踢出并释放显存
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* 实时在线好友与任务看板（谁正在使用、在进行什么任务） */}
              <div className="bg-white rounded-[28px] border border-[#E1E3E1] p-6 space-y-4">
                <h2 className="text-base font-semibold text-[#1F1F1F]">
                  实时用户活动与任务追踪（谁正在使用 · 正在执行什么任务）
                </h2>
                {monitor.active_tasks.length === 0 ? (
                  <div className="py-8 text-center text-xs text-[#747775]">
                    当前暂无活跃任务记录
                  </div>
                ) : (
                  <div className="divide-y divide-[#E1E3E1]/60">
                    {monitor.active_tasks.map((act) => (
                      <div
                        key={act.email}
                        className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                      >
                        <div className="flex items-center gap-3">
                          <span className="w-2 h-2 rounded-full bg-[#34A853]" />
                          <span className="font-semibold text-[#1F1F1F]">{act.email}</span>
                          <span className="px-2.5 py-0.5 rounded-full bg-[#D3E3FD] text-[#041E49] font-medium">
                            {act.service_id}
                          </span>
                          <span className="text-[#444746]">{act.task}</span>
                        </div>
                        <span className="font-mono-google text-[#747775]">
                          {new Date(act.updated_at * 1000).toLocaleTimeString('zh-CN')}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ================================================================
              TAB 4: 唯一管理员专属 —— 输入好友邮箱生成 6 位随机密码并发 QQ 邮件 + 配额调整
             ================================================================ */}
          {activeTab === 'users' && user.role === 'admin' && (
            <div className="space-y-6">
              {/* 一键输入邮箱发号卡片 */}
              <div className="bg-white rounded-[28px] border border-[#E1E3E1] p-6 space-y-4">
                <div>
                  <h2 className="text-base font-semibold text-[#1F1F1F]">
                    为好朋友生成专属账号（QQ 邮箱自动发送 6 位随机初始密码）
                  </h2>
                  <p className="text-xs text-[#444746] mt-1">
                    只需输入好友邮箱，系统将自动创建物理隔离目录、生成 6 位随机字符密码并通过 QQ 邮箱 SMTP 发送给他（无用户名，直接用邮箱登录）。
                  </p>
                </div>

                <form onSubmit={handleAdminInvite} className="flex flex-wrap items-end gap-3">
                  <div className="flex-1 min-w-[240px]">
                    <label className="block text-xs font-medium text-[#444746] mb-1">
                      好友邮箱地址
                    </label>
                    <div className="relative">
                      <Mail className="w-4 h-4 text-[#747775] absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="email"
                        required
                        value={inviteEmail}
                        onChange={(e) => setInviteEmail(e.target.value)}
                        placeholder="friend@qq.com"
                        className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm"
                      />
                    </div>
                  </div>

                  <div className="w-40">
                    <label className="block text-xs font-medium text-[#444746] mb-1">
                      初始网盘配额 (GB)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={700}
                      value={inviteQuota}
                      onChange={(e) => setInviteQuota(Number(e.target.value))}
                      className="w-full px-3.5 py-2.5 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm font-mono-google"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={inviting}
                    className="px-6 py-2.5 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white text-xs font-medium shadow-xs disabled:opacity-50 transition cursor-pointer"
                  >
                    {inviting ? '正在生成并发信...' : '生成账号并发送 QQ 邮件'}
                  </button>
                </form>

                {inviteResult && (
                  <div className="bg-[#F0F4F9] border border-[#D3E3FD] rounded-2xl p-4 space-y-2 text-xs">
                    <div className="font-semibold text-[#041E49]">{inviteResult.message}</div>
                    <div className="flex flex-wrap items-center gap-4 pt-1">
                      <span>
                        登录邮箱: <strong className="font-mono-google">{inviteResult.email}</strong>
                      </span>
                      <span>
                        生成的 6 位初始密码:{' '}
                        <strong className="font-mono-google text-base text-[#0B57D0] bg-white px-2.5 py-0.5 rounded-lg border border-[#D3E3FD]">
                          {inviteResult.password6}
                        </strong>
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* 全部用户与配额列表 */}
              <div className="bg-white rounded-[28px] border border-[#E1E3E1] p-6 space-y-4">
                <h2 className="text-base font-semibold text-[#1F1F1F]">
                  已开通账号与独立物理存储空间管理
                </h2>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#E1E3E1] text-xs text-[#444746]">
                        <th className="py-3 px-4 font-medium">邮箱账号</th>
                        <th className="py-3 px-4 font-medium">物理隔离目录</th>
                        <th className="py-3 px-4 font-medium">已用空间 / 配额调整</th>
                        <th className="py-3 px-4 font-medium">当前实时任务</th>
                        <th className="py-3 px-4 font-medium text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E1E3E1]/60 text-xs">
                      {adminUsers.map((u) => (
                        <tr key={u.id} className="hover:bg-[#F8FAFD]">
                          <td className="py-3.5 px-4 font-medium text-[#1F1F1F]">
                            {u.email}
                            {u.role === 'admin' && (
                              <span className="ml-2 px-2 py-0.5 rounded-full bg-[#D3E3FD] text-[#041E49] text-[10px]">
                                唯一管理员
                              </span>
                            )}
                          </td>
                          <td className="py-3.5 px-4 font-mono-google text-[#444746]">
                            storage/users/{u.storage_dir}
                          </td>
                          <td className="py-3.5 px-4">
                            <div className="flex items-center gap-2">
                              <span className="font-mono-google">
                                {formatBytes(u.used_bytes)} /
                              </span>
                              <select
                                value={u.quota_gb}
                                onChange={(e) =>
                                  handleUpdateUserQuota(u.id, Number(e.target.value))
                                }
                                className="px-2 py-1 rounded-lg border border-[#E1E3E1] bg-white font-mono-google"
                              >
                                {[10, 20, 50, 100, 200, 300, 500].map((q) => (
                                  <option key={q} value={q}>
                                    {q} GB
                                  </option>
                                ))}
                              </select>
                            </div>
                          </td>
                          <td className="py-3.5 px-4 text-[#444746]">
                            {u.current_task ? (
                              <span className="text-[#0B57D0]">
                                [{u.current_task.service_id}] {u.current_task.task}
                              </span>
                            ) : (
                              '空闲'
                            )}
                          </td>
                          <td className="py-3.5 px-4 text-right space-x-2">
                            {u.role !== 'admin' && (
                              <>
                                <button
                                  onClick={() => handleToggleUserStatus(u.id, !u.is_active)}
                                  className={`px-3 py-1 rounded-full font-medium cursor-pointer ${
                                    u.is_active
                                      ? 'bg-[#E6F4EA] text-[#137333]'
                                      : 'bg-[#FCE8E6] text-[#B3261E]'
                                  }`}
                                >
                                  {u.is_active ? '正常（点击封禁）' : '已禁用（点击恢复）'}
                                </button>
                                <button
                                  onClick={async () => {
                                    if (!window.confirm(`确定删除好友账号 ${u.email} 吗？`)) return;
                                    await fetch(`/api/admin/users/${u.id}`, { method: 'DELETE' });
                                    loadAdminUsers();
                                  }}
                                  className="px-3 py-1 rounded-full hover:bg-[#FCE8E6] text-[#B3261E] cursor-pointer"
                                >
                                  删除
                                </button>
                              </>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* 新建文件夹弹窗 */}
      {showMkdirModal && (
        <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
          <form
            onSubmit={handleCreateFolder}
            className="bg-white rounded-[28px] p-6 w-full max-w-sm space-y-4 shadow-lg"
          >
            <h3 className="text-base font-medium text-[#1F1F1F]">新建文件夹</h3>
            <input
              type="text"
              autoFocus
              required
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder="输入文件夹名称"
              className="w-full px-4 py-2.5 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowMkdirModal(false)}
                className="px-4 py-2 rounded-full text-xs font-medium text-[#444746] hover:bg-[#F0F4F9] cursor-pointer"
              >
                取消
              </button>
              <button
                type="submit"
                className="px-5 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
              >
                创建
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 生成免密分享链接弹窗（最长 7 天过期） */}
      {shareModalFile && (
        <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-[28px] p-6 w-full max-w-sm space-y-4 shadow-lg">
            <h3 className="text-base font-medium text-[#1F1F1F]">生成免登录公开分享链接</h3>
            <p className="text-xs text-[#444746]">
              任何人拿到链接即可直接下载该文件（支持断点续传与 SHA-256 核验），最晚 7 天后自动过期失效。
            </p>
            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">
                选择链接有效期（上限 7 天）
              </label>
              <select
                value={shareDays}
                onChange={(e) => setShareDays(Number(e.target.value))}
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] text-sm"
              >
                <option value={1}>1 天后过期</option>
                <option value={3}>3 天后过期</option>
                <option value={7}>7 天后过期（最长上限）</option>
              </select>
            </div>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShareModalFile(null)}
                className="px-4 py-2 rounded-full text-xs font-medium text-[#444746] hover:bg-[#F0F4F9] cursor-pointer"
              >
                取消
              </button>
              <button
                onClick={handleCreateShare}
                className="px-5 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
              >
                生成并复制链接
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 6位邮箱验证码修改密码弹窗 */}
      {showChangePwd && (
        <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-[28px] p-6 w-full max-w-md space-y-4 shadow-lg">
            <h3 className="text-base font-medium text-[#1F1F1F]">通过邮箱 6 位验证码修改密码</h3>
            <p className="text-xs text-[#444746]">
              当前账号: <strong>{user.email}</strong>
            </p>
            {pwdMsg && (
              <div className="p-3 rounded-xl bg-[#F0F4F9] text-xs text-[#041E49]">{pwdMsg}</div>
            )}
            <div className="flex gap-2">
              <input
                type="text"
                maxLength={6}
                value={pwdCode}
                onChange={(e) => setPwdCode(e.target.value.toUpperCase())}
                placeholder="输入 6 位验证码"
                className="flex-1 px-3.5 py-2 rounded-xl border border-[#E1E3E1] text-sm font-mono-google tracking-widest uppercase"
              />
              <button
                type="button"
                onClick={async () => {
                  const res = await fetch('/api/auth/send-code', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email: user.email, purpose: 'change_password' }),
                  });
                  const d = await res.json();
                  setPwdMsg(d.message || d.error);
                }}
                className="px-4 py-2 rounded-xl bg-[#D3E3FD] text-[#041E49] text-xs font-medium cursor-pointer"
              >
                发送 6 位验证码
              </button>
            </div>
            <input
              type="password"
              value={pwdNew}
              onChange={(e) => setPwdNew(e.target.value)}
              placeholder="输入新密码（至少 6 位）"
              className="w-full px-3.5 py-2 rounded-xl border border-[#E1E3E1] text-sm"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => {
                  setShowChangePwd(false);
                  setPwdMsg(null);
                }}
                className="px-4 py-2 rounded-full text-xs text-[#444746] hover:bg-[#F0F4F9] cursor-pointer"
              >
                关闭
              </button>
              <button
                onClick={async () => {
                  const res = await fetch('/api/auth/reset-password', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      email: user.email,
                      code: pwdCode,
                      new_password: pwdNew,
                    }),
                  });
                  const d = await res.json();
                  if (res.ok) {
                    setShowChangePwd(false);
                    setPwdCode('');
                    setPwdNew('');
                    setPwdMsg(null);
                    notify('ok', '密码修改成功！');
                  } else {
                    setPwdMsg(d.error || '修改失败');
                  }
                }}
                className="px-5 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
              >
                确认修改
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
