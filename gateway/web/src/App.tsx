import React, { useEffect, useRef, useState } from 'react';
import {
  HardDrive,
  Users,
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
  Mic2,
  Mail,
  CheckCircle2,
  AlertCircle,
  Lock,
  Unlock,
  Tv,
  DownloadCloud,
  Wrench,
  Layers,
  Eye,
  Edit3,
  Search,
  X,
  Film,
  Music,
  Image as ImageIcon,
} from 'lucide-react';
import {
  AdminUserItem,
  FileItem,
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
import { ApplioView } from './components/ApplioView';

type TabKey =
  | 'drive'
  | 'watch'
  | 'downloader'
  | 'applio'
  | 'toolbox'
  | 'services'
  | 'monitor'
  | 'users';

export const App: React.FC = () => {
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

  const isApplioPath = path === '/applio' || path.startsWith('/applio/');

  const [user, setUser] = useState<SessionUser | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [activeTab, setActiveTab] = useState<TabKey>(
    initialWatchRoomCode ? 'watch' : isApplioPath ? 'applio' : 'drive'
  );

  // 实时监控数据
  const [monitor, setMonitor] = useState<MonitorSnapshot | null>(null);

  // 网盘状态
  const [driveScope, setDriveScope] = useState<'personal' | 'public'>('personal');
  const [currentPath, setCurrentPath] = useState<string>('');
  const [driveData, setDriveData] = useState<ListFilesResponse | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [shares, setShares] = useState<ShareItem[]>([]);
  const [newFolderName, setNewFolderName] = useState('');
  const [showMkdirModal, setShowMkdirModal] = useState(false);
  const [shareModalFile, setShareModalFile] = useState<string | null>(null);
  const [shareDays, setShareDays] = useState<number>(7);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);
  const [isDraggingOver, setIsDraggingOver] = useState(false);

  // 网盘重命名与在线预览弹窗状态
  const [renameTarget, setRenameTarget] = useState<FileItem | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [previewItem, setPreviewItem] = useState<FileItem | null>(null);
  const [previewText, setPreviewText] = useState<string>('');

  // 从网盘直接带视频跳转到放映室
  const [preselectedWatchVideo, setPreselectedWatchVideo] = useState<{
    scope: 'personal' | 'public';
    path: string;
  } | null>(null);

  // 分片上传队列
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

  // 顶栏修改密码弹窗
  const [showChangePwd, setShowChangePwd] = useState(false);
  const [pwdCode, setPwdCode] = useState('');
  const [pwdNew, setPwdNew] = useState('');
  const [pwdMsg, setPwdMsg] = useState<string | null>(null);

  // 通知提示
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const notify = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 4000);
  };

  useEffect(() => {
    fetch('/api/auth/me')
      .then(async (res) => {
        if (res.ok) {
          const u = await res.json();
          setUser(u);
          if (initialWatchRoomCode) {
            setActiveTab('watch');
          } else if (isApplioPath) {
            setActiveTab('applio');
          }
        }
      })
      .finally(() => setAuthChecking(false));
  }, []);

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
        notify('err', data.error || '读取目录失败');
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
  // 分片上传与 SHA-256 校验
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
        throw new Error(initData.error || '初始化上传失败');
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
          throw new Error(errData.error || `分片 #${idx} 上传中断，可点击继续`);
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

      updateTask({ status: 'verifying', progressPct: 99, speedBytesPerSec: 0 });
      const compRes = await fetch(`/api/drive/upload/complete/${upload_id}`, {
        method: 'POST',
      });
      const compData = await compRes.json();
      if (!compRes.ok) {
        throw new Error(compData.error || '文件校验未通过');
      }

      updateTask({ status: 'completed', progressPct: 100, speedBytesPerSec: 0 });
      notify('ok', `已上传 ${file.name}`);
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
      notify('ok', '文件夹已创建');
    } else {
      notify('err', data.error || '创建失败');
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget || !renameValue.trim()) return;
    const res = await fetch('/api/drive/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: driveScope,
        path: renameTarget.rel_path,
        new_name: renameValue.trim(),
      }),
    });
    const data = await res.json();
    if (res.ok) {
      setRenameTarget(null);
      loadDriveFiles();
      notify('ok', '重命名成功');
    } else {
      notify('err', data.error || '重命名失败');
    }
  };

  const handleCopyToApplio = async (item: FileItem) => {
    const res = await fetch('/api/drive/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        src_scope: driveScope,
        src_path: item.rel_path,
        target_dir: 'applio/audios',
      }),
    });
    const data = await res.json();
    if (res.ok) {
      notify('ok', '已复制到 Applio 音频目录');
      setActiveTab('applio');
    } else {
      notify('err', data.error || '复制失败');
    }
  };

  const openFilePreview = async (item: FileItem) => {
    setPreviewItem(item);
    setPreviewText('');
    if (
      /\.(txt|md|json|toml|yaml|yml|log|csv|ini|conf|rs|py|ts|tsx|js|sh|ps1)$/i.test(
        item.name
      )
    ) {
      try {
        const res = await fetch(
          `/api/drive/download?inline=1&scope=${encodeURIComponent(
            driveScope
          )}&path=${encodeURIComponent(item.rel_path)}`
        );
        if (res.ok) {
          const txt = await res.text();
          setPreviewText(txt.slice(0, 100000));
        }
      } catch {}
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
      notify('ok', '分享链接已生成并复制到剪贴板');
    } else {
      notify('err', data.error || '创建分享失败');
    }
  };

  const handleAcquireService = async (serviceId: string) => {
    const res = await fetch(`/api/services/${serviceId}/acquire`, { method: 'POST' });
    const data = await res.json();
    if (res.ok) {
      notify('ok', data.message);
      if (serviceId === 'applio') {
        setActiveTab('applio');
      }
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
      notify('err', data.error || '操作失败');
    }
  };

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
        throw new Error(data.error || '添加账号失败');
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
      notify('ok', active ? '已启用该账号' : '已停用该账号');
      loadAdminUsers();
    }
  };

  if (authChecking) {
    return (
      <div className="min-h-screen bg-[#F8FAFD] flex items-center justify-center text-sm text-[#444746]">
        正在加载...
      </div>
    );
  }

  if (!user) {
    return <AuthView onLoginSuccess={(u) => setUser(u)} />;
  }

  const breadcrumbs = currentPath ? currentPath.split('/').filter(Boolean) : [];
  const filteredDriveItems = (driveData?.items || []).filter((item) =>
    searchQuery.trim()
      ? item.name.toLowerCase().includes(searchQuery.trim().toLowerCase())
      : true
  );

  const renderFileIcon = (item: FileItem) => {
    if (item.is_dir) {
      return <Folder className="w-5 h-5 text-[#0B57D0] fill-[#D3E3FD] shrink-0" />;
    }
    if (/\.(mp4|webm|mkv|mov|avi)$/i.test(item.name)) {
      return <Film className="w-5 h-5 text-[#EA4335] shrink-0" />;
    }
    if (/\.(wav|mp3|flac|ogg|m4a|aac)$/i.test(item.name)) {
      return <Music className="w-5 h-5 text-[#0B57D0] shrink-0" />;
    }
    if (/\.(png|jpg|jpeg|webp|gif|svg)$/i.test(item.name)) {
      return <ImageIcon className="w-5 h-5 text-[#34A853] shrink-0" />;
    }
    return <FileText className="w-5 h-5 text-[#444746] shrink-0" />;
  };

  return (
    <div className="h-screen overflow-hidden bg-[#F8FAFD] flex flex-col">
      {/* 通知提示 */}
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

      {/* 顶部固定导航栏 */}
      <header className="h-16 px-6 bg-[#F8FAFD] border-b border-[#E1E3E1] flex items-center justify-between shrink-0 z-30">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-[#0B57D0] text-white flex items-center justify-center font-semibold text-base">
            O
          </div>
          <span className="text-base font-medium text-[#1F1F1F] tracking-tight">
            Open-Service
          </span>
        </div>

        <div className="flex items-center gap-3">
          {monitor && (
            <div className="hidden lg:flex items-center gap-4 bg-[#F0F4F9] px-4 py-1.5 rounded-full text-xs text-[#444746]">
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-[#34A853]" />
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
                显存{' '}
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
            <span className="hidden sm:inline">修改密码</span>
          </button>

          <div className="bg-white border border-[#E1E3E1] rounded-full pl-3.5 pr-2 py-1 flex items-center gap-2">
            <div className="text-xs">
              <span className="font-medium text-[#1F1F1F]">{user.email}</span>
              <span className="ml-1.5 px-2 py-0.5 rounded-full text-[10px] font-medium bg-[#E9EEF6] text-[#0B57D0]">
                {user.role === 'admin' ? '管理员' : `${user.quota_gb}GB`}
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

      {/* 主体：左侧固定侧边栏 + 右侧独立滚动内容区 */}
      <div className="flex-1 flex min-h-0 w-full">
        <aside className="w-56 md:w-60 shrink-0 h-full overflow-y-auto border-r border-[#E1E3E1]/80 bg-[#F8FAFD] p-3 flex flex-col justify-between">
          <nav className="space-y-1">
            <button
              onClick={() => {
                window.history.pushState({}, '', '/');
                setActiveTab('drive');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'drive'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <HardDrive className="w-4 h-4" />
              我的网盘
            </button>

            <button
              onClick={() => {
                window.history.pushState({}, '', '/');
                setActiveTab('watch');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'watch'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <Tv className="w-4 h-4" />
              一起看
            </button>

            <button
              onClick={() => {
                window.history.pushState({}, '', '/');
                setActiveTab('downloader');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'downloader'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <DownloadCloud className="w-4 h-4" />
              媒体下载
            </button>

            <button
              onClick={() => {
                window.history.pushState({}, '', '/applio');
                setActiveTab('applio');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'applio'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <Mic2 className="w-4 h-4" />
              Applio 语音
            </button>

            <button
              onClick={() => {
                window.history.pushState({}, '', '/');
                setActiveTab('toolbox');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'toolbox'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <Wrench className="w-4 h-4" />
              工具箱
            </button>

            <button
              onClick={() => {
                window.history.pushState({}, '', '/');
                setActiveTab('services');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'services'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <Layers className="w-4 h-4" />
              服务列表
            </button>

            <button
              onClick={() => {
                window.history.pushState({}, '', '/');
                setActiveTab('monitor');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'monitor'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <Activity className="w-4 h-4" />
              系统监控
            </button>

            {user.role === 'admin' && (
              <button
                onClick={() => {
                  window.history.pushState({}, '', '/');
                  setActiveTab('users');
                }}
                className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                  activeTab === 'users'
                    ? 'bg-[#D3E3FD] text-[#041E49]'
                    : 'text-[#444746] hover:bg-[#E9EEF6]'
                }`}
              >
                <Users className="w-4 h-4" />
                账号管理
              </button>
            )}
          </nav>

          {/* 左侧底部存储容量卡片 */}
          {driveData && (
            <div className="pt-4 border-t border-[#E1E3E1] px-3 pb-2 space-y-2">
              <div className="flex items-center justify-between text-xs text-[#444746]">
                <span>存储空间</span>
                <span className="font-mono-google font-medium text-[#1F1F1F]">
                  {Math.min(
                    100,
                    Math.round((driveData.used_bytes / Math.max(driveData.quota_bytes, 1)) * 100)
                  )}
                  %
                </span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-[#E9EEF6] overflow-hidden">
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
                已用 {formatBytes(driveData.used_bytes)} / {formatBytes(driveData.quota_bytes)}
              </div>
            </div>
          )}
        </aside>

        {/* 右侧独立滚动主内容区 */}
        <main className="flex-1 h-full overflow-y-auto p-4 md:p-6">
          <div className="max-w-[1360px] mx-auto">
            {/* ================================================================
                TAB: 我的网盘
               ================================================================ */}
            {activeTab === 'drive' && (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingOver(true);
                }}
                onDragLeave={() => setIsDraggingOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingOver(false);
                  if (driveScope === 'public' && user.role !== 'admin') return;
                  const files = e.dataTransfer.files;
                  if (files && files.length > 0) {
                    Array.from(files).forEach((f) =>
                      startOrResumeUploadTask(f, driveScope, currentPath)
                    );
                  }
                }}
                className={`bg-white rounded-3xl border p-6 space-y-5 transition ${
                  isDraggingOver
                    ? 'border-[#0B57D0] ring-2 ring-[#D3E3FD]'
                    : 'border-[#E1E3E1]'
                }`}
              >
                {/* 顶部切换与操作栏 */}
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="inline-flex rounded-full bg-[#F0F4F9] p-1">
                      <button
                        onClick={() => {
                          setDriveScope('personal');
                          setCurrentPath('');
                        }}
                        className={`px-4 py-1.5 rounded-full text-xs font-medium transition cursor-pointer ${
                          driveScope === 'personal'
                            ? 'bg-white text-[#0B57D0] shadow-2xs'
                            : 'text-[#444746] hover:text-[#1F1F1F]'
                        }`}
                      >
                        个人文件
                      </button>
                      <button
                        onClick={() => {
                          setDriveScope('public');
                          setCurrentPath('');
                        }}
                        className={`px-4 py-1.5 rounded-full text-xs font-medium transition cursor-pointer ${
                          driveScope === 'public'
                            ? 'bg-white text-[#0B57D0] shadow-2xs'
                            : 'text-[#444746] hover:text-[#1F1F1F]'
                        }`}
                      >
                        公共目录
                      </button>
                    </div>

                    {/* 目录内搜索框 */}
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-[#747775] absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="搜索当前目录..."
                        className="pl-9 pr-4 py-1.5 rounded-full bg-[#F8FAFD] border border-[#E1E3E1] text-xs outline-none focus:border-[#0B57D0] w-48"
                      />
                    </div>
                  </div>

                  {(driveScope === 'personal' || user.role === 'admin') && (
                    <div className="flex items-center gap-2.5">
                      <button
                        onClick={() => setShowMkdirModal(true)}
                        className="px-4 py-2 rounded-full bg-[#F0F4F9] hover:bg-[#E9EEF6] text-[#1F1F1F] text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer"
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
                        className="px-5 py-2 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer"
                      >
                        <Upload className="w-4 h-4" />
                        上传文件
                      </button>
                    </div>
                  )}
                </div>

                {/* 面包屑导航 */}
                <div className="flex items-center flex-wrap gap-1 text-xs bg-[#F8FAFD] px-4 py-2.5 rounded-2xl border border-[#E1E3E1]">
                  <button
                    onClick={() => setCurrentPath('')}
                    className="font-medium text-[#0B57D0] hover:underline cursor-pointer"
                  >
                    {driveScope === 'personal' ? '全部文件' : '公共目录'}
                  </button>
                  {breadcrumbs.map((part, idx) => {
                    const subPath = breadcrumbs.slice(0, idx + 1).join('/');
                    return (
                      <React.Fragment key={subPath}>
                        <ChevronRight className="w-3.5 h-3.5 text-[#747775]" />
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

                {/* 上传队列面板 */}
                {uploadQueue.length > 0 && (
                  <div className="bg-[#F0F4F9] rounded-2xl p-4 space-y-3 border border-[#D3E3FD]">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-[#041E49]">上传队列</span>
                      <button
                        onClick={() =>
                          setUploadQueue((prev) => prev.filter((t) => t.status !== 'completed'))
                        }
                        className="text-xs text-[#0B57D0] hover:underline cursor-pointer"
                      >
                        清除已完成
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
                                {t.status === 'hashing' && '正在计算文件校验值...'}
                                {t.status === 'uploading' &&
                                  `上传中 (${t.uploadedChunks}/${t.totalChunks} 分片)`}
                                {t.status === 'paused' &&
                                  `已暂停 (${t.uploadedChunks}/${t.totalChunks})`}
                                {t.status === 'verifying' && '正在合并并校验文件...'}
                                {t.status === 'completed' && '上传完成'}
                                {t.status === 'error' && t.errorMsg}
                              </span>
                              {t.speedBytesPerSec > 0 && (
                                <span className="font-mono-google text-[#0B57D0]">
                                  {formatBytes(t.speedBytesPerSec)}/s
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
                                继续上传
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* 文件列表 */}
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
                      {filteredDriveItems.length === 0 && (
                        <tr>
                          <td colSpan={4} className="py-12 text-center text-xs text-[#747775]">
                            当前文件夹为空（支持直接拖拽文件到此处上传）
                          </td>
                        </tr>
                      )}
                      {filteredDriveItems.map((item) => {
                        const isVideo =
                          !item.is_dir && /\.(mp4|webm|mkv|mov|avi)$/i.test(item.name);
                        const isAudio =
                          !item.is_dir && /\.(wav|mp3|flac|ogg|m4a|aac)$/i.test(item.name);

                        return (
                          <tr key={item.rel_path} className="hover:bg-[#F8FAFD] transition">
                            <td className="py-3 px-4">
                              {item.is_dir ? (
                                <button
                                  onClick={() => setCurrentPath(item.rel_path)}
                                  className="inline-flex items-center gap-2.5 font-medium text-[#1F1F1F] hover:text-[#0B57D0] cursor-pointer"
                                >
                                  {renderFileIcon(item)}
                                  <span>{item.name}</span>
                                </button>
                              ) : (
                                <button
                                  onClick={() => openFilePreview(item)}
                                  className="inline-flex items-center gap-2.5 text-[#1F1F1F] hover:text-[#0B57D0] cursor-pointer text-left"
                                >
                                  {renderFileIcon(item)}
                                  <span>{item.name}</span>
                                </button>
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
                            <td className="py-3 px-4 text-right space-x-1 whitespace-nowrap">
                              {!item.is_dir && (
                                <>
                                  <button
                                    onClick={() => openFilePreview(item)}
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full hover:bg-[#E9EEF6] text-[#444746] text-xs font-medium transition cursor-pointer"
                                  >
                                    <Eye className="w-3.5 h-3.5" />
                                    预览
                                  </button>

                                  {isVideo && (
                                    <button
                                      onClick={() => {
                                        setPreselectedWatchVideo({
                                          scope: driveScope,
                                          path: item.rel_path,
                                        });
                                        setActiveTab('watch');
                                      }}
                                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full hover:bg-[#D3E3FD] text-[#0B57D0] text-xs font-medium transition cursor-pointer"
                                    >
                                      <Tv className="w-3.5 h-3.5" />
                                      一起看
                                    </button>
                                  )}

                                  {isAudio && (
                                    <button
                                      onClick={() => handleCopyToApplio(item)}
                                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full hover:bg-[#D3E3FD] text-[#0B57D0] text-xs font-medium transition cursor-pointer"
                                    >
                                      <Mic2 className="w-3.5 h-3.5" />
                                      送入 Applio
                                    </button>
                                  )}

                                  <a
                                    href={`/api/drive/download?scope=${encodeURIComponent(
                                      driveScope
                                    )}&path=${encodeURIComponent(item.rel_path)}`}
                                    download={item.name}
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full hover:bg-[#D3E3FD] text-[#0B57D0] text-xs font-medium transition"
                                  >
                                    <Download className="w-3.5 h-3.5" />
                                    下载
                                  </a>

                                  <button
                                    onClick={() => {
                                      setShareModalFile(item.rel_path);
                                      setShareDays(7);
                                    }}
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full hover:bg-[#D3E3FD] text-[#0B57D0] text-xs font-medium transition cursor-pointer"
                                  >
                                    <Share2 className="w-3.5 h-3.5" />
                                    分享
                                  </button>
                                </>
                              )}

                              {(driveScope === 'personal' || user.role === 'admin') && (
                                <>
                                  <button
                                    onClick={() => {
                                      setRenameTarget(item);
                                      setRenameValue(item.name);
                                    }}
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full hover:bg-[#E9EEF6] text-[#444746] text-xs font-medium transition cursor-pointer"
                                  >
                                    <Edit3 className="w-3.5 h-3.5" />
                                    重命名
                                  </button>
                                  <button
                                    onClick={() => handleDeleteItem(item.rel_path, item.name)}
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full hover:bg-[#FCE8E6] text-[#B3261E] text-xs font-medium transition cursor-pointer"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                    删除
                                  </button>
                                </>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* 已创建的分享链接 */}
                {shares.length > 0 && (
                  <div className="pt-4 border-t border-[#E1E3E1] space-y-3">
                    <h3 className="text-xs font-medium text-[#444746]">已创建的分享链接</h3>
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
                                下载 {s.download_count} 次 · 过期:{' '}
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
                TAB: 一起看放映室
               ================================================================ */}
            {activeTab === 'watch' && (
              <WatchPartyView
                user={user}
                initialRoomCode={initialWatchRoomCode}
                preselectedVideo={preselectedWatchVideo}
                notify={notify}
              />
            )}

            {/* ================================================================
                TAB: 媒体下载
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
                TAB: Applio 语音与 UVR5 工作台
               ================================================================ */}
            {activeTab === 'applio' && (
              <ApplioView
                userEmail={user.email}
                notify={notify}
                onOpenDriveFolder={(folder) => {
                  setDriveScope('personal');
                  setCurrentPath(folder);
                  setActiveTab('drive');
                }}
                onQuickUpload={async (file, targetDir) => {
                  await startOrResumeUploadTask(file, 'personal', targetDir);
                }}
              />
            )}

            {/* ================================================================
                TAB: 工具箱
               ================================================================ */}
            {activeTab === 'toolbox' && <ToolboxView notify={notify} />}

            {/* ================================================================
                TAB: 服务列表与显卡独占锁
               ================================================================ */}
            {activeTab === 'services' && (
              <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-5">
                <div>
                  <h2 className="text-lg font-medium text-[#1F1F1F]">服务列表</h2>
                  <p className="text-xs text-[#444746] mt-1">
                    查看各模块运行状态。Applio 语音模块采用单人独占显卡机制，闲置满 30 分钟自动休眠释放显存。
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {monitor?.services.map((svc: ServiceStatusView) => {
                    const isMine = svc.occupied_by_email === user.email;
                    const isOccupiedByOther =
                      Boolean(svc.occupied_by_email) && svc.occupied_by_email !== user.email;

                    return (
                      <div
                        key={svc.service_id}
                        className="rounded-2xl border border-[#E1E3E1] bg-[#F8FAFD] p-5 flex flex-col justify-between gap-4"
                      >
                        <div className="space-y-2.5">
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <h3 className="text-sm font-medium text-[#1F1F1F]">
                                {svc.display_name}
                              </h3>
                              <span className="text-[11px] font-mono-google text-[#747775]">
                                {svc.container_name}
                              </span>
                            </div>
                            <span
                              className={`px-2.5 py-0.5 rounded-full text-xs font-medium ${
                                !svc.enabled
                                  ? 'bg-[#FCE8E6] text-[#B3261E]'
                                  : isOccupiedByOther
                                  ? 'bg-[#FEF7E0] text-[#B06000]'
                                  : 'bg-[#E6F4EA] text-[#137333]'
                              }`}
                            >
                              {!svc.enabled
                                ? '已停用'
                                : svc.is_exclusive
                                ? svc.occupied_by_email
                                  ? `使用中: ${svc.occupied_by_email}`
                                  : '空闲'
                                : '运行中'}
                            </span>
                          </div>

                          <p className="text-xs text-[#444746] leading-relaxed">{svc.description}</p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          {svc.service_id === 'drive' && (
                            <button
                              onClick={() => setActiveTab('drive')}
                              className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <HardDrive className="w-3.5 h-3.5" />
                              打开网盘
                            </button>
                          )}

                          {svc.service_id === 'watch_party' && (
                            <button
                              onClick={() => setActiveTab('watch')}
                              className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <Tv className="w-3.5 h-3.5" />
                              进入放映室
                            </button>
                          )}

                          {svc.service_id === 'downloader' && (
                            <button
                              onClick={() => setActiveTab('downloader')}
                              className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <DownloadCloud className="w-3.5 h-3.5" />
                              打开媒体下载
                            </button>
                          )}

                          {svc.service_id === 'toolbox' && (
                            <button
                              onClick={() => setActiveTab('toolbox')}
                              className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <Wrench className="w-3.5 h-3.5" />
                              打开工具箱
                            </button>
                          )}

                          {svc.service_id === 'applio' && (
                            <>
                              <button
                                disabled={!svc.enabled}
                                onClick={() => setActiveTab('applio')}
                                className="px-4 py-2 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] disabled:opacity-40 text-white text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer"
                              >
                                <Mic2 className="w-3.5 h-3.5" />
                                打开 Applio 工作台
                              </button>

                              {!isOccupiedByOther && !isMine && (
                                <button
                                  disabled={!svc.enabled}
                                  onClick={() => handleAcquireService(svc.service_id)}
                                  className="px-3.5 py-2 rounded-full bg-[#D3E3FD] text-[#041E49] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                                >
                                  <Lock className="w-3.5 h-3.5" />
                                  锁定显卡占用
                                </button>
                              )}

                              {isMine && (
                                <button
                                  onClick={() => handleReleaseService(svc.service_id)}
                                  className="px-3.5 py-2 rounded-full bg-[#FCE8E6] text-[#B3261E] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                                >
                                  <Unlock className="w-3.5 h-3.5" />
                                  释放占用
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* ================================================================
                TAB: 系统监控与服务开关
               ================================================================ */}
            {activeTab === 'monitor' && monitor && (
              <div className="space-y-5">
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                  {/* GPU */}
                  <div className="bg-white rounded-3xl border border-[#E1E3E1] p-5 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-[#444746]">GPU 显卡</span>
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-mono-google bg-[#D3E3FD] text-[#041E49]">
                        {monitor.system.gpu.temperature_c}°C ·{' '}
                        {monitor.system.gpu.power_draw_w.toFixed(0)}W
                      </span>
                    </div>
                    <div className="text-sm font-medium text-[#1F1F1F] truncate">
                      {monitor.system.gpu.name}
                    </div>
                    <div className="flex items-baseline justify-between">
                      <span className="text-2xl font-semibold font-mono-google text-[#0B57D0]">
                        {monitor.system.gpu.utilization_pct.toFixed(0)}%
                      </span>
                      <span className="text-xs font-mono-google text-[#444746]">
                        {monitor.system.gpu.vram_used_mib} / {monitor.system.gpu.vram_total_mib} MiB
                      </span>
                    </div>
                    <div className="w-full h-1.5 rounded-full bg-[#E9EEF6] overflow-hidden">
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

                  {/* CPU */}
                  <div className="bg-white rounded-3xl border border-[#E1E3E1] p-5 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-[#444746]">处理器 (CPU)</span>
                      <span className="text-xs font-mono-google text-[#747775]">
                        {monitor.system.cpu_cores} 线程
                      </span>
                    </div>
                    <div className="text-sm font-medium text-[#1F1F1F] truncate">
                      {monitor.system.cpu_brand}
                    </div>
                    <div className="text-2xl font-semibold font-mono-google text-[#1F1F1F]">
                      {monitor.system.cpu_usage_pct.toFixed(1)}%
                    </div>
                    <div className="w-full h-1.5 rounded-full bg-[#E9EEF6] overflow-hidden">
                      <div
                        className="h-full bg-[#34A853] transition-all"
                        style={{ width: `${Math.min(100, monitor.system.cpu_usage_pct)}%` }}
                      />
                    </div>
                  </div>

                  {/* 内存 */}
                  <div className="bg-white rounded-3xl border border-[#E1E3E1] p-5 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-[#444746]">系统内存</span>
                      <span className="text-xs font-mono-google text-[#747775]">
                        总计 {formatBytes(monitor.system.mem_total_bytes)}
                      </span>
                    </div>
                    <div className="text-sm font-medium text-[#1F1F1F]">
                      可用{' '}
                      {formatBytes(
                        Math.max(0, monitor.system.mem_total_bytes - monitor.system.mem_used_bytes)
                      )}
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
                    <div className="w-full h-1.5 rounded-full bg-[#E9EEF6] overflow-hidden">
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

                  {/* 磁盘 */}
                  <div className="bg-white rounded-3xl border border-[#E1E3E1] p-5 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-[#444746]">磁盘容量 (F:\)</span>
                      <span className="text-xs font-mono-google text-[#747775]">
                        总计 {formatBytes(monitor.system.disk_total_bytes)}
                      </span>
                    </div>
                    <div className="text-sm font-medium text-[#1F1F1F]">
                      剩余{' '}
                      {formatBytes(
                        Math.max(
                          0,
                          monitor.system.disk_total_bytes - monitor.system.disk_used_bytes
                        )
                      )}
                    </div>
                    <div className="flex items-baseline justify-between">
                      <span className="text-2xl font-semibold font-mono-google text-[#1F1F1F]">
                        {formatBytes(monitor.system.disk_used_bytes)}
                      </span>
                      <span className="text-xs font-mono-google text-[#444746]">
                        {(
                          (monitor.system.disk_used_bytes /
                            Math.max(monitor.system.disk_total_bytes, 1)) *
                          100
                        ).toFixed(1)}
                        %
                      </span>
                    </div>
                    <div className="w-full h-1.5 rounded-full bg-[#E9EEF6] overflow-hidden">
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

                {/* 服务状态与开关 */}
                <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
                  <div>
                    <h2 className="text-base font-medium text-[#1F1F1F]">服务状态与控制</h2>
                    <p className="text-xs text-[#444746] mt-0.5">
                      查看各服务资源占用，管理员可在此开启、关闭或重启服务。
                    </p>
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
                              className={`w-2 h-2 rounded-full ${
                                svc.enabled ? 'bg-[#34A853]' : 'bg-[#EA4335]'
                              }`}
                            />
                            <span className="font-medium text-sm text-[#1F1F1F]">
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
                                当前使用: {svc.occupied_by_email}
                              </span>
                            )}
                          </div>
                        </div>

                        {user.role === 'admin' && (
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              onClick={() =>
                                handleAdminServiceAction(
                                  svc.service_id,
                                  svc.enabled ? 'disable' : 'enable'
                                )
                              }
                              className={`px-4 py-1.5 rounded-full text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer ${
                                svc.enabled
                                  ? 'bg-[#E6F4EA] text-[#137333] hover:bg-[#CEEAD6]'
                                  : 'bg-[#FCE8E6] text-[#B3261E] hover:bg-[#F9DEDC]'
                              }`}
                            >
                              {svc.enabled ? '已开启 (点击关闭)' : '已关闭 (点击开启)'}
                            </button>

                            <button
                              onClick={() => handleAdminServiceAction(svc.service_id, 'start')}
                              className="px-3 py-1.5 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#F0F4F9] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Play className="w-3.5 h-3.5 text-[#137333]" />
                              启动
                            </button>

                            <button
                              onClick={() => handleAdminServiceAction(svc.service_id, 'stop')}
                              className="px-3 py-1.5 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#F0F4F9] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Square className="w-3.5 h-3.5 text-[#B3261E]" />
                              停止
                            </button>

                            <button
                              onClick={() => handleAdminServiceAction(svc.service_id, 'restart')}
                              className="px-3 py-1.5 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#F0F4F9] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                            >
                              <RotateCw className="w-3.5 h-3.5 text-[#0B57D0]" />
                              重启
                            </button>

                            {svc.is_exclusive && svc.occupied_by_email && (
                              <button
                                onClick={() =>
                                  handleAdminServiceAction(svc.service_id, 'force_evict')
                                }
                                className="px-3 py-1.5 rounded-full bg-[#FCE8E6] text-[#B3261E] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                              >
                                <ShieldAlert className="w-3.5 h-3.5" />
                                强制释放
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                {/* 最近活动 */}
                <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
                  <h2 className="text-base font-medium text-[#1F1F1F]">在线用户与最近活动</h2>
                  {monitor.active_tasks.length === 0 ? (
                    <div className="py-8 text-center text-xs text-[#747775]">暂无活动记录</div>
                  ) : (
                    <div className="divide-y divide-[#E1E3E1]/60">
                      {monitor.active_tasks.map((act) => (
                        <div
                          key={act.email}
                          className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                        >
                          <div className="flex items-center gap-3">
                            <span className="w-2 h-2 rounded-full bg-[#34A853]" />
                            <span className="font-medium text-[#1F1F1F]">{act.email}</span>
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
                TAB: 账号管理
               ================================================================ */}
            {activeTab === 'users' && user.role === 'admin' && (
              <div className="space-y-5">
                <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
                  <div>
                    <h2 className="text-base font-medium text-[#1F1F1F]">添加好友账号</h2>
                    <p className="text-xs text-[#444746] mt-1">
                      输入好友邮箱，自动创建个人目录、生成 6 位初始密码并发送邮件通知。
                    </p>
                  </div>

                  <form onSubmit={handleAdminInvite} className="flex flex-wrap items-end gap-3">
                    <div className="flex-1 min-w-[240px]">
                      <label className="block text-xs font-medium text-[#444746] mb-1">
                        邮箱地址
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
                        网盘配额 (GB)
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
                      className="px-6 py-2.5 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white text-xs font-medium disabled:opacity-50 transition cursor-pointer"
                    >
                      {inviting ? '正在创建...' : '创建账号并发送邮件'}
                    </button>
                  </form>

                  {inviteResult && (
                    <div className="bg-[#F0F4F9] border border-[#D3E3FD] rounded-2xl p-4 space-y-2 text-xs">
                      <div className="font-medium text-[#041E49]">{inviteResult.message}</div>
                      <div className="flex flex-wrap items-center gap-4 pt-1">
                        <span>
                          账号: <strong className="font-mono-google">{inviteResult.email}</strong>
                        </span>
                        <span>
                          初始密码:{' '}
                          <strong className="font-mono-google text-base text-[#0B57D0] bg-white px-2.5 py-0.5 rounded-lg border border-[#D3E3FD]">
                            {inviteResult.password6}
                          </strong>
                        </span>
                      </div>
                    </div>
                  )}
                </div>

                <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
                  <h2 className="text-base font-medium text-[#1F1F1F]">账号列表</h2>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-[#E1E3E1] text-xs text-[#444746]">
                          <th className="py-3 px-4 font-medium">邮箱</th>
                          <th className="py-3 px-4 font-medium">存储目录</th>
                          <th className="py-3 px-4 font-medium">已用 / 配额</th>
                          <th className="py-3 px-4 font-medium">最近活动</th>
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
                                  管理员
                                </span>
                              )}
                            </td>
                            <td className="py-3.5 px-4 font-mono-google text-[#444746]">
                              users/{u.storage_dir}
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
                                '—'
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
                                    {u.is_active ? '正常' : '已停用'}
                                  </button>
                                  <button
                                    onClick={async () => {
                                      if (!window.confirm(`确定删除账号 ${u.email} 吗？`)) return;
                                      await fetch(`/api/admin/users/${u.id}`, {
                                        method: 'DELETE',
                                      });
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
          </div>
        </main>
      </div>

      {/* 在线文件预览弹窗 */}
      {previewItem && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-6 w-full max-w-3xl space-y-4 shadow-xl max-h-[90vh] flex flex-col">
            <div className="flex items-center justify-between border-b border-[#E1E3E1] pb-3">
              <div className="min-w-0">
                <h3 className="text-sm font-medium text-[#1F1F1F] truncate">
                  {previewItem.name}
                </h3>
                <span className="text-[11px] font-mono-google text-[#747775]">
                  {formatBytes(previewItem.size)}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <a
                  href={`/api/drive/download?scope=${encodeURIComponent(
                    driveScope
                  )}&path=${encodeURIComponent(previewItem.rel_path)}`}
                  download={previewItem.name}
                  className="px-3.5 py-1.5 rounded-full bg-[#D3E3FD] text-[#041E49] text-xs font-medium inline-flex items-center gap-1"
                >
                  <Download className="w-3.5 h-3.5" />
                  下载
                </a>
                <button
                  onClick={() => setPreviewItem(null)}
                  className="p-1.5 rounded-full hover:bg-[#F0F4F9] text-[#444746] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto flex items-center justify-center bg-[#F8FAFD] rounded-2xl p-4 min-h-[240px]">
              {/\.(mp4|webm|mov|mkv)$/i.test(previewItem.name) ? (
                <video
                  controls
                  autoPlay
                  src={`/api/drive/download?inline=1&scope=${encodeURIComponent(
                    driveScope
                  )}&path=${encodeURIComponent(previewItem.rel_path)}`}
                  className="max-h-[65vh] w-full rounded-xl bg-black"
                />
              ) : /\.(wav|mp3|flac|ogg|m4a|aac)$/i.test(previewItem.name) ? (
                <div className="w-full max-w-md space-y-3 text-center py-8">
                  <Music className="w-10 h-10 text-[#0B57D0] mx-auto" />
                  <div className="text-xs font-medium text-[#1F1F1F]">{previewItem.name}</div>
                  <audio
                    controls
                    autoPlay
                    src={`/api/drive/download?inline=1&scope=${encodeURIComponent(
                      driveScope
                    )}&path=${encodeURIComponent(previewItem.rel_path)}`}
                    className="w-full"
                  />
                </div>
              ) : /\.(png|jpg|jpeg|webp|gif|svg)$/i.test(previewItem.name) ? (
                <img
                  src={`/api/drive/download?inline=1&scope=${encodeURIComponent(
                    driveScope
                  )}&path=${encodeURIComponent(previewItem.rel_path)}`}
                  alt={previewItem.name}
                  className="max-h-[65vh] object-contain rounded-xl"
                />
              ) : previewText ? (
                <pre className="w-full text-xs font-mono-google text-[#1F1F1F] whitespace-pre-wrap break-all self-start p-2">
                  {previewText}
                </pre>
              ) : (
                <div className="text-xs text-[#747775] py-12">
                  该文件格式暂不支持直接在线渲染，请点击右上角「下载」查看。
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 重命名弹窗 */}
      {renameTarget && (
        <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
          <form
            onSubmit={handleRenameSubmit}
            className="bg-white rounded-3xl p-6 w-full max-w-sm space-y-4 shadow-lg"
          >
            <h3 className="text-base font-medium text-[#1F1F1F]">重命名</h3>
            <input
              type="text"
              autoFocus
              required
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              className="w-full px-4 py-2.5 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="px-4 py-2 rounded-full text-xs font-medium text-[#444746] hover:bg-[#F0F4F9] cursor-pointer"
              >
                取消
              </button>
              <button
                type="submit"
                className="px-5 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
              >
                保存
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 新建文件夹弹窗 */}
      {showMkdirModal && (
        <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
          <form
            onSubmit={handleCreateFolder}
            className="bg-white rounded-3xl p-6 w-full max-w-sm space-y-4 shadow-lg"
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

      {/* 分享弹窗 */}
      {shareModalFile && (
        <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-6 w-full max-w-sm space-y-4 shadow-lg">
            <h3 className="text-base font-medium text-[#1F1F1F]">创建分享链接</h3>
            <p className="text-xs text-[#444746]">
              拿到链接的人无需登录即可直接下载，到期后自动失效。
            </p>
            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">有效期</label>
              <select
                value={shareDays}
                onChange={(e) => setShareDays(Number(e.target.value))}
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] text-sm"
              >
                <option value={1}>1 天</option>
                <option value={3}>3 天</option>
                <option value={7}>7 天</option>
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
                生成并复制
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 修改密码弹窗 */}
      {showChangePwd && (
        <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-6 w-full max-w-md space-y-4 shadow-lg">
            <h3 className="text-base font-medium text-[#1F1F1F]">修改密码</h3>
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
                placeholder="6 位验证码"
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
                发送验证码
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
                    notify('ok', '密码已更新');
                  } else {
                    setPwdMsg(d.error || '修改失败');
                  }
                }}
                className="px-5 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
