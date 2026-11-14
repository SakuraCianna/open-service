import { tr, msg, apiMessage, displayMessage, getLocale, serviceText, useLocale } from "./i18n";
import React, { lazy, useEffect, useRef, useState } from 'react';
import { Select } from './components/Select';
import {
  HardDrive,
  Users,
  Folder,
  FileText,
  Upload,
  FolderPlus,
  FolderInput,
  FolderOpen,
  Download,
  Share2,
  Trash2,
  LogOut,
  KeyRound,
  Play,
  RotateCw,
  Copy,
  Check,
  Pause,
  ChevronRight,
  Activity,
  Mic2,
  Mail,
  CheckCircle2,
  AlertCircle,
  Tv,
  DownloadCloud,
  Wrench,
  Layers,
  Search,
  X,
  Film,
  Music,
  Image as ImageIcon,
  Menu,
} from 'lucide-react';
import {
  AdminUserItem,
  FileItem,
  DriveOperationResult,
  DriveMoveResponse,
  DriveSearchKind,
  DriveSearchResponse,
  ListFilesResponse,
  MonitorSnapshot,
  ServiceStatusView,
  SessionUser,
  ShareItem,
  UploadTaskProgress,
} from './types';
import { computeFileSha256, formatBytes } from './utils/sha256';
import { copyText } from './utils/clipboard';
import { AuthView } from './components/AuthView';
import { LazyPanel } from './components/LazyPanel';
import { LanguageSwitch } from './components/LanguageSwitch';
import { ConfirmDialog } from './components/ConfirmDialog';
import { DriveMoveDialog, DriveOperationResults } from './components/DriveMoveDialog';
import { DrivePreview, isPreviewable } from './components/DrivePreview';
import { DriveRowActions } from './components/DriveRowActions';
import { DriveTrash } from './components/DriveTrash';
import { FirstPasswordDialog } from './components/FirstPasswordDialog';
import { TaskDock } from './components/TaskDock';
import { useDownloadTasks } from './hooks/useDownloadTasks';

const PublicShareView = lazy(() => import('./components/PublicShareView').then((module) => ({ default: module.PublicShareView })));
const WatchPartyView = lazy(() => import('./components/WatchPartyView').then((module) => ({ default: module.WatchPartyView })));
const DownloaderView = lazy(() => import('./components/DownloaderView').then((module) => ({ default: module.DownloaderView })));
const ToolboxView = lazy(() => import('./components/ToolboxView').then((module) => ({ default: module.ToolboxView })));
const ApplioView = lazy(() => import('./components/ApplioView').then((module) => ({ default: module.ApplioView })));

type TabKey =
  | 'drive'
  | 'watch'
  | 'downloader'
  | 'applio'
  | 'toolbox'
  | 'services'
  | 'monitor'
  | 'users';

type ServiceAction = 'start' | 'stop' | 'restart' | 'enable' | 'disable';
type ServiceOperation = { action: ServiceAction; acknowledged: boolean; startedAt: number };
type DeleteConfirmation = { kind: 'files'; items: FileItem[] } | { kind: 'user'; user: AdminUserItem };

function serviceRuntime(service: ServiceStatusView): 'builtin' | 'native' | 'container' {
  return service.runtime_kind || (service.service_id === 'applio' ? 'container' : service.service_id === 'drive' ? 'native' : 'builtin');
}

function readLocation() {
  return { path: window.location.pathname, tab: window.history.state?.openServiceTab as TabKey | undefined };
}

function tabForPath(path: string): TabKey {
  return path.startsWith('/watch/') ? 'watch' : path === '/applio' || path.startsWith('/applio/') ? 'applio' : 'drive';
}

export const App: React.FC = () => {
  useLocale();
  const [location, setLocation] = useState(readLocation);
  useEffect(() => {
    const onPopState = () => setLocation(readLocation());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  const path = location.path;
  if (path.startsWith('/s/')) {
    const shareToken = path.slice(3).split('/')[0];
    if (shareToken) {
      return <LazyPanel key={shareToken}><PublicShareView token={shareToken} /></LazyPanel>;
    }
  }

  return <PortalApp location={location} />;
};

const PortalApp: React.FC<{ location: ReturnType<typeof readLocation> }> = ({ location }) => {
  useLocale();
  const path = location.path;

  const initialWatchRoomCode = path.startsWith('/watch/')
    ? path.slice(7).split('/')[0] || null
    : null;

  const isApplioPath = path === '/applio' || path.startsWith('/applio/');

  const [user, setUser] = useState<SessionUser | null>(null);
  const accountRef = useRef<SessionUser | null>(null);
  const accountGenerationRef = useRef(0);
  const accountRequestsRef = useRef(new Set<AbortController>());
  const registerRequest = () => {
    const controller = new AbortController();
    accountRequestsRef.current.add(controller);
    return controller;
  };
  const [authChecking, setAuthChecking] = useState(true);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const [requestedTab, setActiveTab] = useState<TabKey>(
    location.tab || tabForPath(path)
  );
  const activeTab = requestedTab === 'services' && user?.role !== 'admin' ? 'monitor' : requestedTab;
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const navigateToTab = (tab: TabKey) => {
    if (tab === 'services' && accountRef.current?.role !== 'admin') tab = 'monitor';
    const targetPath = tab === 'applio' ? '/applio' : '/';
    window.history.pushState({ openServiceTab: tab }, '', targetPath);
    window.dispatchEvent(new PopStateEvent('popstate'));
    setActiveTab(tab);
    setMobileNavOpen(false);
  };
  useEffect(() => {
    setActiveTab(location.tab || tabForPath(location.path));
    setMobileNavOpen(false);
  }, [location]);
  useEffect(() => {
    if (!mobileNavOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') setMobileNavOpen(false); };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [mobileNavOpen]);

  // 实时监控数据
  const [monitor, setMonitor] = useState<MonitorSnapshot | null>(null);
  const [serviceOperations, setServiceOperations] = useState<Record<string, ServiceOperation>>({});
  const serviceOperationsRef = useRef<Record<string, ServiceOperation>>({});
  const [serviceErrors, setServiceErrors] = useState<Record<string, string>>({});

  // 网盘状态
  const [driveScope, setDriveScope] = useState<'personal' | 'public'>('personal');
  const [currentPath, setCurrentPath] = useState<string>('');
  const [driveData, setDriveData] = useState<ListFilesResponse | null>(null);
  const [driveLoadError, setDriveLoadError] = useState<{ scope: string; path: string; message: string } | null>(null);
  const driveViewRef = useRef({ scope: driveScope, path: currentPath });
  driveViewRef.current = { scope: driveScope, path: currentPath };
  const driveRequestRef = useRef<AbortController | null>(null);
  const driveRequestSequenceRef = useRef(0);
  const sharesSequenceRef = useRef(0);
  const usersSequenceRef = useRef(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchKind, setSearchKind] = useState<DriveSearchKind>('all');
  const [driveMode, setDriveMode] = useState<'files' | 'trash'>('files');
  const [searchData, setSearchData] = useState<{ key: string; data: DriveSearchResponse } | null>(null);
  const [searchError, setSearchError] = useState<{ key: string; message: string } | null>(null);
  const [searchVersion, setSearchVersion] = useState(0);
  const [shares, setShares] = useState<ShareItem[]>([]);
  const [newFolderName, setNewFolderName] = useState('');
  const [showMkdirModal, setShowMkdirModal] = useState(false);
  const [shareModalFile, setShareModalFile] = useState<string | null>(null);
  const [shareDays, setShareDays] = useState<number>(7);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [confirmation, setConfirmation] = useState<DeleteConfirmation | null>(null);
  const [moveItems, setMoveItems] = useState<FileItem[] | null>(null);
  const [driveBusy, setDriveBusy] = useState(false);
  const [driveActionError, setDriveActionError] = useState<string | null>(null);
  const [driveResults, setDriveResults] = useState<DriveOperationResult[]>([]);
  const mutationRequestRef = useRef<AbortController | null>(null);
  const driveContextKey = `${user?.id ?? ''}:${accountGenerationRef.current}:${driveScope}:${currentPath}:${activeTab}:${driveMode}:${searchQuery.trim()}:${searchKind}`;
  const driveContextRef = useRef(driveContextKey);
  driveContextRef.current = driveContextKey;
  const canWriteDrive = Boolean(user && (driveScope === 'personal' || user.role === 'admin'));
  const searchActive = searchQuery.trim().length > 0 || searchKind !== 'all';
  const openDriveDirectory = (folder: string) => { setCurrentPath(folder); setSearchQuery(''); setSearchKind('all'); setDriveMode('files'); };

  // 网盘重命名与在线预览弹窗状态
  const [renameTarget, setRenameTarget] = useState<FileItem | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [previewItem, setPreviewItem] = useState<FileItem | null>(null);

  // 从网盘直接带视频跳转到放映室
  const [preselectedWatchVideo, setPreselectedWatchVideo] = useState<{
    scope: 'personal' | 'public';
    path: string;
  } | null>(null);
  const [pendingUVRAudio, setPendingUVRAudio] = useState<{ ownerEmail: string; path: string; requestId: string } | null>(null);

  // 分片上传队列
  const [uploadQueue, setUploadQueue] = useState<UploadTaskProgress[]>([]);
  const pausedTasksRef = useRef<Set<string>>(new Set());
  const uploadRequestsRef = useRef(new Map<string, AbortController>());
  const uploadTaskIdRef = useRef(0);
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
  const toastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notify = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    toastTimeoutRef.current = setTimeout(() => setToast(null), 4000);
  };
  const downloadTasks = useDownloadTasks({
    accountKey: user ? `${user.id}:${accountGenerationRef.current}` : null,
    userEmail: user?.email,
    enabled: !!user && !user.must_change_password && (user.role === 'admin' || monitor?.services.find(service => service.service_id === 'downloader')?.enabled !== false),
    notify,
  });

  const setSessionUser = (sessionUser: SessionUser | null) => {
    accountGenerationRef.current += 1;
    accountRef.current = sessionUser;
    setUser(sessionUser);
    setPendingUVRAudio(null);
    setLoginNotice(null);
  };

  const clearAccount = () => {
    setSessionUser(null);
    for (const request of accountRequestsRef.current) request.abort();
    accountRequestsRef.current.clear();
    for (const request of uploadRequestsRef.current.values()) request.abort();
    uploadRequestsRef.current.clear();
    driveRequestRef.current?.abort();
    mutationRequestRef.current?.abort();
    mutationRequestRef.current = null;
    setSelectedPaths(new Set());
    setConfirmation(null);
    setMoveItems(null);
    setDriveBusy(false);
    setDriveActionError(null);
    setDriveResults([]);
    pausedTasksRef.current.clear();
    setUploadQueue([]);
    setMonitor(null);
    serviceOperationsRef.current = {};
    setServiceOperations({});
    setServiceErrors({});
    setDriveData(null);
    setDriveLoadError(null);
    setDriveScope('personal');
    setCurrentPath('');
    setSearchQuery('');
    setSearchKind('all'); setDriveMode('files'); setSearchData(null); setSearchError(null);
    setShares([]);
    setAdminUsers([]);
    setInviteEmail('');
    setInviteQuota(50);
    setInviteResult(null);
    setInviting(false);
    setPreviewItem(null);
    setRenameTarget(null);
    setRenameValue('');
    setNewFolderName('');
    setShowMkdirModal(false);
    setShareModalFile(null);
    setShareDays(7);
    setCopiedToken(null);
    setIsDraggingOver(false);
    setPreselectedWatchVideo(null);
    setShowChangePwd(false);
    setPwdCode('');
    setPwdNew('');
    setPwdMsg(null);
    setToast(null);
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    if (fileInputRef.current) fileInputRef.current.value = '';
    navigateToTab('drive');
  };

  useEffect(() => () => {
    accountGenerationRef.current += 1;
    for (const request of accountRequestsRef.current) request.abort();
    for (const request of uploadRequestsRef.current.values()) request.abort();
    driveRequestRef.current?.abort();
    mutationRequestRef.current?.abort();
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const generation = accountGenerationRef.current;
    fetch('/api/auth/me', { signal: controller.signal })
      .then(async (res) => {
        if (res.ok) {
          const u = await res.json();
          if (controller.signal.aborted || generation !== accountGenerationRef.current) return;
          setSessionUser(u);
          if (initialWatchRoomCode) {
            setActiveTab('watch');
          } else if (isApplioPath) {
            setActiveTab('applio');
          }
        }
      })
      .catch(() => {})
      .finally(() => { if (!controller.signal.aborted) setAuthChecking(false); });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!user || user.must_change_password) return;
    const generation = accountGenerationRef.current;
    const controller = registerRequest();
    let ws: WebSocket | null = null;
    let wsConnected = false;
    let snapshotPending = false;
    const fetchSnapshot = () => {
      if (snapshotPending || controller.signal.aborted) return;
      snapshotPending = true;
      fetch('/api/monitor/snapshot', { signal: controller.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d && !controller.signal.aborted && generation === accountGenerationRef.current) setMonitor(d);
        })
        .catch(() => {})
        .finally(() => { snapshotPending = false; });
    };

    fetchSnapshot();
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    try {
      ws = new WebSocket(`${proto}//${window.location.host}/api/monitor/ws`);
      ws.onopen = () => { wsConnected = true; };
      ws.onclose = () => { wsConnected = false; fetchSnapshot(); };
      ws.onerror = () => { wsConnected = false; fetchSnapshot(); };
      ws.onmessage = (ev) => {
        if (controller.signal.aborted || generation !== accountGenerationRef.current) return;
        try {
          setMonitor(JSON.parse(ev.data));
        } catch {}
      };
    } catch {}

    const timer = setInterval(() => { if (!wsConnected) fetchSnapshot(); }, 4000);
    return () => {
      clearInterval(timer);
      controller.abort();
      accountRequestsRef.current.delete(controller);
      if (ws) ws.close();
    };
  }, [user]);

  const loadDriveFiles = async (scope = driveScope, relPath = currentPath) => {
    if (!accountRef.current || scope !== driveViewRef.current.scope || relPath !== driveViewRef.current.path) return;
    driveRequestRef.current?.abort();
    const controller = registerRequest();
    driveRequestRef.current = controller;
    const sequence = ++driveRequestSequenceRef.current;
    const generation = accountGenerationRef.current;
    setDriveLoadError(null);
    try {
      const res = await fetch(
        `/api/drive/files?scope=${encodeURIComponent(scope)}&path=${encodeURIComponent(relPath)}`,
        { signal: controller.signal }
      );
      const data = await res.json();
      if (controller.signal.aborted || generation !== accountGenerationRef.current || sequence !== driveRequestSequenceRef.current || scope !== driveViewRef.current.scope || relPath !== driveViewRef.current.path) return;
      if (res.ok) {
        setDriveData(data);
      } else {
        const message = apiMessage(data) || msg('app.text_6ae2f82b9d');
        setDriveLoadError({ scope, path: relPath, message });
        if (driveData?.scope === scope && driveData.current_path === relPath) notify('err', message);
      }
    } catch (e: any) {
      if (!controller.signal.aborted && generation === accountGenerationRef.current && sequence === driveRequestSequenceRef.current && scope === driveViewRef.current.scope && relPath === driveViewRef.current.path) {
        const message = e.message || msg('app.text_6ae2f82b9d');
        setDriveLoadError({ scope, path: relPath, message });
        if (driveData?.scope === scope && driveData.current_path === relPath) notify('err', message);
      }
    } finally {
      accountRequestsRef.current.delete(controller);
    }
  };

  const accountJson = async (url: string, options: RequestInit = {}) => {
    if (!accountRef.current) return null;
    const generation = accountGenerationRef.current;
    const controller = registerRequest();
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (controller.signal.aborted || generation !== accountGenerationRef.current) return null;
      return { ok: res.ok, status: res.status, data };
    } catch (err: any) {
      if (!controller.signal.aborted && generation === accountGenerationRef.current) notify('err', err.message || msg("app.text_8407ceab37"));
      return null;
    } finally {
      accountRequestsRef.current.delete(controller);
    }
  };

  const loadShares = async () => {
    const sequence = ++sharesSequenceRef.current;
    const result = await accountJson('/api/drive/shares');
    if (result?.ok && sequence === sharesSequenceRef.current) setShares(result.data);
  };

  const loadAdminUsers = async () => {
    if (!user || user.role !== 'admin') return;
    const sequence = ++usersSequenceRef.current;
    const result = await accountJson('/api/admin/users');
    if (result?.ok && sequence === usersSequenceRef.current) setAdminUsers(result.data);
  };

  useEffect(() => {
    if (!user || user.must_change_password) return;
    setDriveData(null);
    loadDriveFiles(driveScope, currentPath);
    loadShares();
    return () => driveRequestRef.current?.abort();
  }, [user, driveScope, currentPath, driveMode]);

  useEffect(() => {
    mutationRequestRef.current?.abort();
    mutationRequestRef.current = null;
    setSelectedPaths(new Set());
    setConfirmation(null);
    setMoveItems(null);
    setDriveBusy(false);
    setDriveActionError(null);
    setDriveResults([]);
    setIsDraggingOver(false);
    setPreviewItem(null);
    setRenameTarget(null);
    setShareModalFile(null);
    setShowMkdirModal(false);
  }, [user?.id, driveScope, currentPath, activeTab, driveMode, searchQuery, searchKind]);

  useEffect(() => {
    setSearchData(null); setSearchError(null);
    if (!user || user.must_change_password || activeTab !== 'drive' || driveMode !== 'files' || !searchActive) return;
    const controller = registerRequest();
    const context = driveContextKey;
    const generation = accountGenerationRef.current;
    const current = () => !controller.signal.aborted && generation === accountGenerationRef.current && context === driveContextRef.current;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const response = await fetch('/api/drive/search?' + new URLSearchParams({ scope: driveScope, q: searchQuery.trim(), kind: searchKind }), { signal: controller.signal });
          const data: DriveSearchResponse = await response.json();
          if (!current()) return;
          if (!response.ok) throw new Error(apiMessage(data) || msg('app.text_6ae2f82b9d'));
          if (data.scope !== driveScope || data.query !== searchQuery.trim()) throw new Error(msg('app.text_6ae2f82b9d'));
          setSearchData({ key: context, data });
        } catch (cause: any) { if (current()) setSearchError({ key: context, message: cause.message || msg('app.text_8407ceab37') }); }
        finally { accountRequestsRef.current.delete(controller); }
      })();
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); accountRequestsRef.current.delete(controller); };
  }, [user, driveScope, currentPath, activeTab, driveMode, searchQuery, searchKind, searchVersion]);

  useEffect(() => {
    if (user?.role === 'admin' && activeTab === 'users') {
      loadAdminUsers();
    }
  }, [user, activeTab]);

  // 分片上传与校验
  const startOrResumeUploadTask = async (
    file: File,
    scope: 'personal' | 'public',
    targetDir: string,
    existingTaskId?: string
  ) => {
    if (!accountRef.current || (scope === 'public' && accountRef.current.role !== 'admin') || (existingTaskId && uploadRequestsRef.current.has(existingTaskId))) return false;
    const generation = accountGenerationRef.current;
    const taskId = existingTaskId || `${Date.now()}-${++uploadTaskIdRef.current}`;
    const controller = new AbortController();
    uploadRequestsRef.current.set(taskId, controller);
    const ensureCurrent = () => {
      controller.signal.throwIfAborted();
      if (generation !== accountGenerationRef.current) throw new DOMException(tr("app.text_c3a603344c"), 'AbortError');
    };
    pausedTasksRef.current.delete(taskId);

    const updateTask = (patch: Partial<UploadTaskProgress>) => {
      if (generation !== accountGenerationRef.current) return;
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
      }, controller.signal);
      ensureCurrent();

      if (pausedTasksRef.current.has(taskId)) {
        updateTask({ status: 'paused', sha256 });
        return false;
      }

      const initRes = await fetch('/api/drive/upload/init', {
        signal: controller.signal,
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
      ensureCurrent();
      if (!initRes.ok) {
        throw new Error(apiMessage(initData) || msg("app.text_c59364d492"));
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
          return false;
        }

        const startByte = idx * chunk_size;
        const endByte = Math.min(startByte + chunk_size, file.size);
        const chunkBlob = file.slice(startByte, endByte);
        const t0 = performance.now();

        const chunkRes = await fetch(`/api/drive/upload/chunk/${upload_id}/${idx}`, {
          signal: controller.signal,
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: chunkBlob,
        });
        ensureCurrent();

        if (!chunkRes.ok) {
          const errData = await chunkRes.json().catch(() => ({}));
          throw new Error(apiMessage(errData) || msg("app.text_af1242567c", { p0: idx }));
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
        signal: controller.signal,
      });
      const compData = await compRes.json();
      ensureCurrent();
      if (!compRes.ok) {
        throw new Error(apiMessage(compData) || msg("app.text_bd4e9e3e9c"));
      }

      const savedName = compData.filename || compData.rel_path?.split('/').pop() || file.name;
      const intermediate = targetDir.startsWith('.applio-imports/');
      if (intermediate) setUploadQueue(previous => previous.filter(task => task.id !== taskId));
      else {
        updateTask({ status: 'completed', progressPct: 100, speedBytesPerSec: 0,
          savedFilename: savedName, savedRelPath: compData.rel_path });
        notify('ok', msg("app.text_783d4f2c20", { p0: savedName }));
      }
      const view = driveViewRef.current;
      if (!intermediate && scope === view.scope) setSearchVersion(previous => previous + 1);
      if (scope === view.scope && targetDir === view.path) loadDriveFiles(scope, targetDir);
      loadShares();
      return { filename: savedName as string, rel_path: compData.rel_path as string };
    } catch (err: any) {
      if (generation !== accountGenerationRef.current) return false;
      if (controller.signal.aborted) {
        if (pausedTasksRef.current.has(taskId)) updateTask({ status: 'paused', speedBytesPerSec: 0 });
        return false;
      }
      if (targetDir.startsWith('.applio-imports/')) setUploadQueue(previous => previous.filter(task => task.id !== taskId));
      else { updateTask({ status: 'error', errorMsg: err.message, speedBytesPerSec: 0 }); notify('err', err.message); }
      return false;
    } finally {
      if (uploadRequestsRef.current.get(taskId) === controller) uploadRequestsRef.current.delete(taskId);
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
    if (!canWriteDrive || driveBusy || !newFolderName.trim()) return;
    const context = driveContextKey;
    const targetPath = currentPath
      ? `${currentPath}/${newFolderName.trim()}`
      : newFolderName.trim();
    const result = await accountJson('/api/drive/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: driveScope, path: targetPath }),
    });
    if (!result || context !== driveContextRef.current) return;
    const { data } = result;
    if (result.ok) {
      setNewFolderName('');
      setShowMkdirModal(false);
      loadDriveFiles();
      setSearchVersion(previous => previous + 1);
      notify('ok', msg("app.text_f1edc97079"));
    } else {
      notify('err', apiMessage(data) || msg("app.text_7e6a71efbf"));
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWriteDrive || driveBusy || !renameTarget || !renameValue.trim()) return;
    const context = driveContextKey;
    const result = await accountJson('/api/drive/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: driveScope,
        path: renameTarget.rel_path,
        new_name: renameValue.trim(),
      }),
    });
    if (!result || context !== driveContextRef.current) return;
    const { data } = result;
    if (result.ok) {
      setRenameTarget(null);
      loadDriveFiles();
      setSearchVersion(previous => previous + 1);
      loadShares();
      notify('ok', msg("app.text_7a39742f33"));
    } else {
      notify('err', apiMessage(data) || msg("app.text_e367f53aea"));
    }
  };

  const handleCopyToApplio = async (item: FileItem) => {
    const result = await accountJson('/api/drive/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        src_scope: driveScope,
        src_path: item.rel_path,
        target_dir: 'applio/audios',
      }),
    });
    if (!result) return;
    const { data } = result;
    if (result.ok) {
      notify('ok', msg("app.text_24e1ef4085", { p0: data.filename || data.rel_path?.split('/').pop() || item.name }));
      navigateToTab('applio');
    } else {
      notify('err', apiMessage(data) || msg("app.text_753d8bb0da"));
    }
  };

  const openFilePreview = (item: FileItem) => setPreviewItem(item);

  const closeDriveDialogs = () => {
    if (mutationRequestRef.current) return;
    setConfirmation(null);
    setMoveItems(null);
    setDriveActionError(null);
    setDriveResults([]);
  };

  const askDeleteFiles = (items: FileItem[]) => {
    if (!canWriteDrive || mutationRequestRef.current || !items.length) return;
    setDriveActionError(null);
    setDriveResults([]);
    setConfirmation({ kind: 'files', items });
  };

  const askMoveFiles = (items: FileItem[]) => {
    if (!canWriteDrive || mutationRequestRef.current || !items.length) return;
    setDriveActionError(null);
    setDriveResults([]);
    setMoveItems(items);
  };

  const runFileOperation = async (kind: 'delete' | 'move', items: FileItem[], targetDir?: string) => {
    if (!canWriteDrive || mutationRequestRef.current || !items.length) return;
    const controller = registerRequest();
    mutationRequestRef.current = controller;
    const context = driveContextKey;
    const generation = accountGenerationRef.current;
    const scope = driveScope;
    const sourcePath = currentPath;
    const current = () => !controller.signal.aborted && generation === accountGenerationRef.current && context === driveContextRef.current;
    setDriveBusy(true);
    setDriveActionError(null);
    setDriveResults([]);
    try {
      let results: DriveOperationResult[];
      if (kind === 'move') {
        const response = await fetch('/api/drive/move', {
          method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope, paths: items.map((item) => item.rel_path), target_dir: targetDir }),
        });
        const data = await response.json();
        if (!current()) return;
        if (!response.ok) throw new Error(apiMessage(data) || msg('common.unknownError'));
        results = (data as DriveMoveResponse).results;
      } else {
        results = [];
        for (const item of items) {
          if (!current()) return;
          try {
            const response = await fetch(`/api/drive/item?scope=${encodeURIComponent(scope)}&path=${encodeURIComponent(item.rel_path)}`, { method: 'DELETE', signal: controller.signal });
            const data = await response.json().catch(() => ({}));
            results.push({ path: item.rel_path, ok: response.ok, ...(!response.ok ? { error: apiMessage(data) || msg('app.text_c228558cf2') } : {}) });
          } catch (cause) {
            if (controller.signal.aborted) return;
            results.push({ path: item.rel_path, ok: false, error: msg('app.text_8407ceab37') });
          }
        }
      }
      if (!current()) return;
      const failed = new Set(results.filter((result) => !result.ok).map((result) => result.path));
      const remaining = items.filter((item) => failed.has(item.rel_path));
      const succeeded = results.filter((result) => result.ok).length;
      setSelectedPaths((previous) => {
        const next = new Set(previous);
        for (const item of items) next.delete(item.rel_path);
        for (const path of failed) next.add(path);
        return next;
      });
      setDriveResults(results);
      setSearchVersion(previous => previous + 1);
      void loadDriveFiles(scope, sourcePath);
      void loadShares();
      if (remaining.length) {
        if (kind === 'move') setMoveItems(remaining);
        else setConfirmation({ kind: 'files', items: remaining });
      } else {
        setMoveItems(null);
        setConfirmation(null);
        notify('ok', kind === 'move' ? msg('common.movedCount', { count: succeeded }) : msg('common.trashedCount', { count: succeeded }));
      }
    } catch (cause: any) {
      if (current()) setDriveActionError(cause.message || msg('app.text_8407ceab37'));
    } finally {
      accountRequestsRef.current.delete(controller);
      if (mutationRequestRef.current === controller) {
        mutationRequestRef.current = null;
        if (current()) setDriveBusy(false);
      }
    }
  };

  const confirmDelete = async () => {
    if (!confirmation || mutationRequestRef.current) return;
    if (confirmation.kind === 'files') {
      await runFileOperation('delete', confirmation.items);
      return;
    }
    if (accountRef.current?.role !== 'admin') return;
    const controller = registerRequest();
    mutationRequestRef.current = controller;
    const context = driveContextKey;
    const generation = accountGenerationRef.current;
    const current = () => !controller.signal.aborted && generation === accountGenerationRef.current && context === driveContextRef.current;
    setDriveBusy(true);
    setDriveActionError(null);
    try {
      const response = await fetch(`/api/admin/users/${confirmation.user.id}`, { method: 'DELETE', signal: controller.signal });
      const data = await response.json().catch(() => ({}));
      if (!current()) return;
      if (!response.ok) throw new Error(apiMessage(data) || msg('app.text_be9b71df97'));
      setConfirmation(null);
      void loadAdminUsers();
      notify('ok', msg('common.accountDeleted'));
    } catch (cause: any) {
      if (current()) setDriveActionError(cause.message || msg('app.text_8407ceab37'));
    } finally {
      accountRequestsRef.current.delete(controller);
      if (mutationRequestRef.current === controller) {
        mutationRequestRef.current = null;
        if (current()) setDriveBusy(false);
      }
    }
  };
  const handleCreateShare = async () => {
    if (!shareModalFile) return;
    const context = driveContextKey;
    const result = await accountJson('/api/drive/shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: driveScope,
        path: shareModalFile,
        expires_in_days: shareDays,
      }),
    });
    if (!result || context !== driveContextRef.current) return;
    const { data } = result;
    if (result.ok) {
      setShareModalFile(null);
      loadShares();
      const shareUrl = `${window.location.origin}/s/${data.token}`;
      const generation = accountGenerationRef.current;
      const copied = await copyText(shareUrl);
      if (generation === accountGenerationRef.current) notify('ok', copied ? msg("app.text_0858b89eae") : msg("app.text_0c40a40dc2"));
    } else {
      notify('err', apiMessage(data) || msg("app.text_c7afadf0da"));
    }
  };

  const finishServiceOperation = (serviceId: string, error?: string) => {
    const next = { ...serviceOperationsRef.current };
    delete next[serviceId];
    serviceOperationsRef.current = next;
    setServiceOperations(next);
    if (error) {
      setServiceErrors((previous) => ({ ...previous, [serviceId]: error }));
      notify('err', error);
    }
  };

  const handleAdminServiceAction = async (serviceId: string, action: ServiceAction) => {
    if (accountRef.current?.role !== 'admin' || serviceOperationsRef.current[serviceId]) return;
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    setToast(null);
    const generation = accountGenerationRef.current;
    const operation = { action, acknowledged: false, startedAt: Date.now() };
    serviceOperationsRef.current = { ...serviceOperationsRef.current, [serviceId]: operation };
    setServiceOperations(serviceOperationsRef.current);
    setServiceErrors((previous) => { const next = { ...previous }; delete next[serviceId]; return next; });
    const result = await accountJson(`/api/admin/services/${serviceId}/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    if (generation !== accountGenerationRef.current) return;
    if (!result || !result.ok || result.data.ok === false) {
      finishServiceOperation(serviceId, apiMessage(result?.data) || msg("app.text_608e2da1bf"));
      return;
    }
    serviceOperationsRef.current = { ...serviceOperationsRef.current, [serviceId]: { ...operation, acknowledged: true } };
    setServiceOperations(serviceOperationsRef.current);
    const snapshot = await accountJson('/api/monitor/snapshot');
    if (snapshot?.ok) setMonitor(snapshot.data);
  };

  useEffect(() => {
    if (!monitor || !user) return;
    for (const [serviceId, operation] of Object.entries(serviceOperations)) {
      if (!operation.acknowledged) continue;
      const service = monitor.services.find((item) => item.service_id === serviceId);
      if (!service) continue;
      const confirmed = operation.action === 'enable' ? service.enabled
        : operation.action === 'disable' ? !service.enabled
        : operation.action === 'stop' ? !service.container.running && !service.enabled
        : service.container.running && service.enabled;
      if (confirmed) {
        finishServiceOperation(serviceId);
      } else if (/fail|error|timeout/.test(service.container.status_code || '')) {
        finishServiceOperation(serviceId, apiMessage(service.container, 'status'));
      } else if (serviceId === 'applio' && operation.action === 'start' && !service.occupied_by_email && Date.now() - operation.startedAt > 3000) {
        const generation = accountGenerationRef.current;
        void accountJson('/api/applio/workspace').then((result) => {
          if (generation !== accountGenerationRef.current || !serviceOperationsRef.current[serviceId]) return;
          if (result?.ok && result.data.runtime_state === 'failed') finishServiceOperation(serviceId, apiMessage(result.data, 'container_note'));
        });
      }
    }
  }, [monitor, serviceOperations, user]);

  const renderServiceControls = (service: ServiceStatusView, interactive = true) => {
    const canManage = interactive && user?.role === 'admin';
    const runtime = serviceRuntime(service);
    const operation = serviceOperations[service.service_id];
    const running = runtime === 'container' ? service.container.running : service.enabled;
    const action: ServiceAction = runtime === 'container' ? running ? 'stop' : 'start' : running ? 'disable' : 'enable';
    const actionLabel = runtime === 'container' ? running ? tr("app.text_ca4d973c0b") : tr("app.text_56410fc653") : running ? tr("app.text_4e6fd0e28c") : tr("app.text_f4f0ead111");
    const pendingLabels = { start: tr("app.text_33439d2631"), stop: tr("app.text_72eea71385"), restart: tr("app.text_831e7a7a09"), enable: tr("app.text_aa335e8fdd"), disable: tr("app.text_663e1a1ed3") };
    const label = operation ? pendingLabels[operation.action] : running ? runtime === 'container' ? tr("app.text_1f0eb99b7e") : runtime === 'native' ? tr("app.text_dfb802238b") : tr("app.text_4d99c976be") : tr("app.text_6744b4c6a9");
    const statusClass = operation ? 'bg-[#E8F0FE] text-[#0B57D0]' : running ? 'bg-[#E6F4EA] text-[#137333]' : 'bg-[#FCE8E6] text-[#B3261E]';
    const content = <>{operation ? <RotateCw className="w-3.5 h-3.5 motion-safe:animate-spin" /> : <span className={`w-2 h-2 rounded-full ${running ? 'bg-[#34A853]' : 'bg-[#EA4335]'}`} />}{label}</>;
    return (
      <div className="flex flex-wrap items-center gap-2">
        {canManage ? (
          <button type="button" data-service-control={service.service_id} aria-label={tr('common.serviceAction', { action: actionLabel, name: serviceText(service.service_id, service.display_name) })} aria-busy={Boolean(operation)} disabled={Boolean(operation)} onClick={() => { void handleAdminServiceAction(service.service_id, action); }} className={`min-w-24 px-4 py-2 rounded-full text-xs font-medium inline-flex items-center justify-center gap-2 transition disabled:cursor-wait ${statusClass}`} title={operation ? label : tr('common.serviceAction', { action: actionLabel, name: serviceText(service.service_id, service.display_name) })}>
            {content}
          </button>
        ) : <span className={`min-w-24 px-4 py-2 rounded-full text-xs font-medium inline-flex items-center justify-center gap-2 ${statusClass}`}>{content}</span>}
        {canManage && runtime === 'container' && service.container.running && (
          <button type="button" disabled={Boolean(operation)} aria-label={tr("app.text_b6d9c8e285", { p0: serviceText(service.service_id, service.display_name) })} title={tr("app.text_5628228928")} onClick={() => { void handleAdminServiceAction(service.service_id, 'restart'); }} className="p-2 rounded-full hover:bg-[#E9EEF6] text-[#444746] disabled:opacity-40 transition cursor-pointer"><RotateCw className="w-4 h-4" /></button>
        )}
      </div>
    );
  };

  const handleAdminInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim()) return;
    if (!Number.isInteger(inviteQuota) || inviteQuota < 1 || inviteQuota > 700) {
      notify('err', msg("app.text_71a511209e"));
      return;
    }
    const generation = accountGenerationRef.current;
    setInviting(true);
    setInviteResult(null);
    try {
      const result = await accountJson('/api/admin/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: inviteEmail.trim(), quota_gb: inviteQuota }),
      });
      if (!result) return;
      const { data } = result;
      if (!result.ok) {
        throw new Error(apiMessage(data) || msg("app.text_9f127b5ec2"));
      }
      setInviteResult({
        email: data.email,
        password6: data.generated_password_6char,
        message: apiMessage(data, 'message'),
        emailSent: data.email_sent,
      });
      setInviteEmail('');
      loadAdminUsers();
    } catch (err: any) {
      notify('err', err.message);
    } finally {
      if (generation === accountGenerationRef.current) setInviting(false);
    }
  };

  const handleUpdateUserQuota = async (userId: number, quotaGb: number) => {
    if (!Number.isInteger(quotaGb) || quotaGb < 1 || quotaGb > 700) {
      notify('err', msg("app.text_71a511209e"));
      return false;
    }
    const result = await accountJson(`/api/admin/users/${userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ quota_gb: quotaGb }),
    });
    if (!result) return false;
    if (result.ok) {
      notify('ok', msg("app.text_e050f3f55f", { p0: quotaGb }));
      loadAdminUsers();
      return true;
    }
    notify('err', apiMessage(result.data) || msg("app.text_529d32d786"));
    return false;
  };

  const handleToggleUserStatus = async (userId: number, active: boolean) => {
    const result = await accountJson(`/api/admin/users/${userId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: active }),
    });
    if (!result) return;
    if (result.ok) {
      notify('ok', active ? msg("app.text_ed17fdb91f") : msg("app.text_1c91a9d913"));
      loadAdminUsers();
    } else {
      notify('err', apiMessage(result.data) || msg("app.text_87c6ac8272"));
    }
  };

  if (authChecking) {
    return (
      <div className="min-h-screen bg-[#F8FAFD] flex items-center justify-center text-sm text-[#444746]">{tr("app.text_7545b39503")}</div>
    );
  }

  if (!user) {
    return <AuthView onLoginSuccess={setSessionUser} initialNotice={loginNotice} />;
  }

  if (user.must_change_password) {
    const generation = accountGenerationRef.current;
    return <FirstPasswordDialog key={`${user.id}:${generation}`} user={user} onComplete={(profile) => {
      if (generation !== accountGenerationRef.current || accountRef.current?.id !== profile.id) return;
      accountRef.current = profile;
      setUser(profile);
    }} onLogout={() => {
      if (generation === accountGenerationRef.current) clearAccount();
    }} />;
  }

  const breadcrumbs = currentPath ? currentPath.split('/').filter(Boolean) : [];
  const visibleDriveData = driveData?.scope === driveScope && driveData.current_path === currentPath ? driveData : null;
  const visibleDriveError = driveLoadError?.scope === driveScope && driveLoadError.path === currentPath ? driveLoadError.message : null;
  const visibleSearch = searchData?.key === driveContextKey ? searchData.data : null;
  const activeDriveError = searchActive ? searchError?.key === driveContextKey ? searchError.message : null : visibleDriveError;
  const driveReady = searchActive ? !!visibleSearch : !!visibleDriveData;
  const filteredDriveItems = searchActive ? visibleSearch?.items || [] : visibleDriveData?.items || [];
  const selectedItems = filteredDriveItems.filter((item) => selectedPaths.has(item.rel_path));
  const allVisibleSelected = filteredDriveItems.length > 0 && filteredDriveItems.every((item) => selectedPaths.has(item.rel_path));
  const archiveUrl = (items: FileItem[]) => {
    const roots = items.filter(item => !items.some(parent => parent.is_dir && item.rel_path.startsWith(parent.rel_path + '/')));
    return '/api/drive/archive?' + new URLSearchParams({ scope: driveScope, paths: JSON.stringify(roots.map(item => item.rel_path)) });
  };
  const sessionGeneration = accountGenerationRef.current;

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
          className={`fixed bottom-24 right-4 z-50 max-w-[calc(100vw-2rem)] px-5 py-3.5 rounded-2xl shadow-md border text-xs font-medium flex items-center gap-2.5 transition ${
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
          <span>{displayMessage(toast.text)}</span>
        </div>
      )}

      {/* 顶部固定导航栏 */}
      <header className="h-16 px-3 sm:px-6 bg-[#F8FAFD] border-b border-[#E1E3E1] flex items-center justify-between shrink-0 z-30">
        <div className="flex items-center gap-3">
          <button type="button" aria-label={tr("app.text_38e4f2ee1b")} aria-expanded={mobileNavOpen} aria-controls="service-navigation" onClick={() => setMobileNavOpen(true)} className="md:hidden p-2 rounded-full text-[#444746] hover:bg-[#E9EEF6]"><Menu className="w-5 h-5" /></button>
          <div className="w-9 h-9 rounded-xl bg-[#0B57D0] text-white flex items-center justify-center font-semibold text-base">
            O
          </div>
          <span className="hidden sm:inline text-base font-medium text-[#1F1F1F] tracking-tight">
            Open-Service
          </span>
        </div>

        <div className="flex items-center gap-1 sm:gap-3">
          <LanguageSwitch />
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
              <span>{tr("app.text_7d8f8c37ec")}{' '}
                <strong className="font-mono-google text-[#1F1F1F]">
                  {formatBytes(monitor.system.mem_used_bytes)}
                </strong>
              </span>
              <span>•</span>
              <span>{tr("app.text_88551f88fb")}{' '}
                <strong className="font-mono-google text-[#0B57D0]">
                  {monitor.system.gpu.vram_used_mib} / {monitor.system.gpu.vram_total_mib} MiB
                </strong>
              </span>
            </div>
          )}

          <button
            onClick={() => setShowChangePwd(true)}
            aria-label={tr('app.text_08d0080624')}
            className="px-3.5 py-2 rounded-full hover:bg-[#E9EEF6] text-xs font-medium text-[#444746] inline-flex items-center gap-1.5 transition cursor-pointer"
          >
            <KeyRound className="w-3.5 h-3.5 text-[#0B57D0]" />
            <span className="hidden sm:inline">{tr("app.text_08d0080624")}</span>
          </button>

          <div className="bg-white border border-[#E1E3E1] rounded-full px-1 sm:pl-3.5 sm:pr-2 py-1 flex items-center gap-2">
            <div className="text-xs min-w-0 sm:max-w-none hidden sm:flex items-center">
              <span className="font-medium text-[#1F1F1F] truncate">{user.email}</span>
              <span className="hidden sm:inline ml-1.5 px-2 py-0.5 rounded-full text-[10px] font-medium bg-[#E9EEF6] text-[#0B57D0]">
                {user.role === 'admin' ? tr("app.text_e19796712f") : `${user.quota_gb}GB`}
              </span>
            </div>
            <button
              onClick={async () => {
                const previousUser = accountRef.current;
                clearAccount();
                setAuthChecking(true);
                try {
                  const res = await fetch('/api/auth/logout', { method: 'POST', signal: AbortSignal.timeout(15000) });
                  if (!res.ok) throw new Error(msg("app.text_817762ad1f"));
                } catch {
                  setSessionUser(previousUser);
                  notify('err', msg("app.text_af12092e11"));
                } finally {
                  setAuthChecking(false);
                }
              }}
              title={tr("app.text_3ab8cc1593")}
              className="p-1.5 rounded-full hover:bg-[#FCE8E6] text-[#444746] hover:text-[#B3261E] transition cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      {/* 主体：左侧固定侧边栏 + 右侧独立滚动内容区 */}
      <div className="flex-1 flex min-h-0 w-full">
        {mobileNavOpen && <button type="button" aria-label={tr("app.text_efa1777a81")} onClick={() => setMobileNavOpen(false)} className="fixed inset-0 z-40 bg-black/30 md:hidden" />}
        <aside id="service-navigation" aria-label={tr("app.text_9bae680405")} className={`${mobileNavOpen ? 'flex' : 'hidden'} fixed inset-y-0 left-0 z-50 w-72 md:static md:z-auto md:flex md:w-60 shrink-0 h-full overflow-y-auto border-r border-[#E1E3E1]/80 bg-[#F8FAFD] p-3 flex-col gap-4`}>
          <div className="md:hidden flex items-center justify-between px-3 py-2"><span className="font-medium">Open-Service</span><button type="button" aria-label={tr("app.text_baf9f5c82a")} onClick={() => setMobileNavOpen(false)} className="p-2 rounded-full hover:bg-[#E9EEF6]"><X className="w-5 h-5" /></button></div>
          <nav className="space-y-1 flex-1">
            <button
              onClick={() => {
                navigateToTab('drive');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'drive'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <HardDrive className="w-4 h-4" />{tr("app.text_3ea8cb8e71")}</button>

            <button
              onClick={() => {
                navigateToTab('watch');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'watch'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <Tv className="w-4 h-4" />{tr("app.text_524540a004")}</button>

            <button
              onClick={() => {
                navigateToTab('downloader');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'downloader'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <DownloadCloud className="w-4 h-4" />{tr("app.text_098aee1357")}</button>

            <button
              onClick={() => {
                navigateToTab('applio');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'applio'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <Mic2 className="w-4 h-4" />{tr("app.text_e7f09c177a")}</button>

            <button
              onClick={() => {
                navigateToTab('toolbox');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'toolbox'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <Wrench className="w-4 h-4" />{tr("app.text_deebb61dcf")}</button>

            {user.role === 'admin' && <button
              onClick={() => {
                navigateToTab('services');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'services'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <Layers className="w-4 h-4" />{tr("app.text_0b6b975d56")}</button>}

            <button
              onClick={() => {
                navigateToTab('monitor');
              }}
              className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                activeTab === 'monitor'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'text-[#444746] hover:bg-[#E9EEF6]'
              }`}
            >
              <Activity className="w-4 h-4" />{tr("app.text_1c88f09624")}</button>

            {user.role === 'admin' && (
              <button
                onClick={() => {
                  navigateToTab('users');
                }}
                className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-full text-sm font-medium transition cursor-pointer ${
                  activeTab === 'users'
                    ? 'bg-[#D3E3FD] text-[#041E49]'
                    : 'text-[#444746] hover:bg-[#E9EEF6]'
                }`}
              >
                <Users className="w-4 h-4" />{tr("app.text_eba5469093")}</button>
            )}
          </nav>

          {/* 左侧底部存储容量卡片 */}
          {driveData && (
            <div className="pt-4 border-t border-[#E1E3E1] px-3 pb-2 space-y-2">
              <div className="flex items-center justify-between text-xs text-[#444746]">
                <span>{tr("app.text_26de3dd933")}</span>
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
              <div className="text-[11px] text-[#444746] font-mono-google">{tr("app.text_937683da32")}{' '}{formatBytes(driveData.used_bytes)} / {formatBytes(driveData.quota_bytes)}
              </div>
            </div>
          )}
        </aside>

        {/* 工具箱在面板内滚动，其他页面使用主内容区。 */}
        <main className={`min-w-0 flex-1 h-full p-4 md:p-6 ${activeTab === 'toolbox' ? 'overflow-hidden' : 'overflow-y-auto'}`}>
          <LazyPanel key={activeTab}>
          <div className={activeTab === 'applio' ? 'w-full' : activeTab === 'toolbox' ? 'h-full min-h-0 max-w-[1360px] mx-auto' : 'max-w-[1360px] mx-auto'}>
            {/* 网盘 */}
            {activeTab === 'drive' && (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  if (driveMode === 'files' && canWriteDrive && !driveBusy && Array.from(e.dataTransfer.types).includes('Files')) setIsDraggingOver(true);
                }}
                onDragLeave={(e) => { if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setIsDraggingOver(false); }}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingOver(false);
                  if (driveMode !== 'files' || !canWriteDrive || driveBusy) return;
                  const files = e.dataTransfer.files;
                  if (files && files.length > 0) {
                    Array.from(files).forEach((f) =>
                      startOrResumeUploadTask(f, driveScope, currentPath)
                    );
                  }
                }}
                className={`bg-white rounded-3xl border p-3 sm:p-6 space-y-5 transition ${
                  isDraggingOver && canWriteDrive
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
                          openDriveDirectory('');
                        }}
                        className={`px-4 py-1.5 rounded-full text-xs font-medium transition cursor-pointer ${
                          driveScope === 'personal'
                            ? 'bg-white text-[#0B57D0] shadow-2xs'
                            : 'text-[#444746] hover:text-[#1F1F1F]'
                        }`}
                      >{tr("app.text_c0b565a10f")}</button>
                      <button
                        onClick={() => {
                          setDriveScope('public');
                          openDriveDirectory('');
                        }}
                        className={`px-4 py-1.5 rounded-full text-xs font-medium transition cursor-pointer ${
                          driveScope === 'public'
                            ? 'bg-white text-[#0B57D0] shadow-2xs'
                            : 'text-[#444746] hover:text-[#1F1F1F]'
                        }`}
                      >{tr("app.text_c52f78bd2c")}</button>
                    </div>

                    {driveMode === 'files' && <><div className="relative">
                      <Search className="w-3.5 h-3.5 text-[#747775] absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        data-testid="drive-search"
                        aria-label={tr('app.searchDrive')}
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder={tr('app.searchDrive')}
                        className="pl-9 pr-4 py-1.5 rounded-full bg-[#F8FAFD] border border-[#E1E3E1] text-xs outline-none focus:border-[#0B57D0] w-48"
                      />
                    </div>
                    <Select aria-label={tr('app.searchType')} data-testid="drive-search-type" value={searchKind} onChange={event => setSearchKind(event.target.value as DriveSearchKind)}
                      className="rounded-full px-3 py-1.5 text-xs">
                      {(['all', 'audio', 'video', 'image', 'model', 'document', 'folder'] as const).map(kind => <option key={kind} value={kind}>{tr(`app.searchKind_${kind}`)}</option>)}
                    </Select></>}
                    {canWriteDrive && <div className="inline-flex rounded-full bg-[#F0F4F9] p-1" aria-label={tr('app.trashView')}>
                      <button type="button" data-testid="drive-files-tab" aria-pressed={driveMode === 'files'} onClick={() => setDriveMode('files')} className={`rounded-full px-3 py-1.5 text-xs ${driveMode === 'files' ? 'bg-white text-[#0B57D0] shadow-2xs' : 'text-[#444746]'}`}>{tr('app.filesView')}</button>
                      <button type="button" data-testid="drive-trash-tab" aria-pressed={driveMode === 'trash'} onClick={() => setDriveMode('trash')} className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs ${driveMode === 'trash' ? 'bg-white text-[#0B57D0] shadow-2xs' : 'text-[#444746]'}`}><Trash2 className="h-3.5 w-3.5" />{tr('app.trashView')}</button>
                    </div>}
                  </div>

                  {driveMode === 'files' && canWriteDrive && (
                    <div className="flex items-center gap-2.5">
                      <button
                        disabled={driveBusy}
                        onClick={() => setShowMkdirModal(true)}
                        className="px-4 py-2 rounded-full bg-[#F0F4F9] hover:bg-[#E9EEF6] text-[#1F1F1F] text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer"
                      >
                        <FolderPlus className="w-4 h-4 text-[#0B57D0]" />{tr("app.text_84244abc71")}</button>

                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        className="hidden"
                        onChange={handleFileSelect}
                      />
                      <button
                        disabled={driveBusy}
                        onClick={() => fileInputRef.current?.click()}
                        className="px-5 py-2 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer"
                      >
                        <Upload className="w-4 h-4" />{tr("app.text_bb5caa9c59")}</button>
                    </div>
                  )}
                </div>

                {driveMode === 'trash' && canWriteDrive ? <DriveTrash key={`${user.id}:${sessionGeneration}:${driveScope}`} scope={driveScope} accountKey={`${user.id}:${sessionGeneration}`} notify={notify}
                  onRestored={(path, filename) => {
                    if (accountRef.current?.id !== user.id || accountGenerationRef.current !== sessionGeneration) return;
                    notify('ok', msg('app.trashRestored', { name: filename }));
                    openDriveDirectory(path.split('/').slice(0, -1).join('/'));
                  }} /> : <>
                {/* 面包屑导航 */}
                <div className="flex items-center flex-wrap gap-1 text-xs bg-[#F8FAFD] px-4 py-2.5 rounded-2xl border border-[#E1E3E1]">
                  <button
                    onClick={() => openDriveDirectory('')}
                    className="font-medium text-[#0B57D0] hover:underline cursor-pointer"
                  >
                    {driveScope === 'personal' ? tr("app.text_be417b530c") : tr("app.text_c52f78bd2c")}
                  </button>
                  {breadcrumbs.map((part, idx) => {
                    const subPath = breadcrumbs.slice(0, idx + 1).join('/');
                    return (
                      <React.Fragment key={subPath}>
                        <ChevronRight className="w-3.5 h-3.5 text-[#747775]" />
                        <button
                          onClick={() => openDriveDirectory(subPath)}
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
                      <span className="text-xs font-medium text-[#041E49]">{tr("app.text_5caf980e1f")}</span>
                      <button
                        onClick={() =>
                          setUploadQueue((prev) => prev.filter((t) => t.status !== 'completed'))
                        }
                        className="text-xs text-[#0B57D0] hover:underline cursor-pointer"
                      >{tr("app.text_349c4b7eb1")}</button>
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
                                {t.status === 'hashing' && tr("app.text_a407d772b1")}
                                {t.status === 'uploading' &&
                                  tr("app.text_1137a556ce", { p0: t.uploadedChunks, p1: t.totalChunks })}
                                {t.status === 'paused' &&
                                  tr("app.text_719cf7097f", { p0: t.uploadedChunks, p1: t.totalChunks })}
                                {t.status === 'verifying' && tr("app.text_1c7c6202a0")}
                                {t.status === 'completed' && tr("app.text_52c6b886b5")}
                                {t.status === 'error' && displayMessage(t.errorMsg)}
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
                                onClick={() => {
                                  pausedTasksRef.current.add(t.id);
                                  uploadRequestsRef.current.get(t.id)?.abort();
                                }}
                                className="px-3 py-1.5 rounded-full bg-[#E9EEF6] hover:bg-[#D3E3FD] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                              >
                                <Pause className="w-3.5 h-3.5" />{tr("app.text_8d12fc0d4e")}</button>
                            )}
                            {(t.status === 'paused' || t.status === 'error') && (
                              <button
                                onClick={() =>
                                  startOrResumeUploadTask(t.file, t.scope, t.targetDir, t.id)
                                }
                                className="px-3 py-1.5 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                              >
                                <Play className="w-3.5 h-3.5" />{tr("app.text_a7b29de3bd")}</button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {selectedItems.length > 0 && <div data-testid="drive-selection-toolbar" className="flex flex-wrap items-center gap-2 rounded-2xl bg-[#E8F0FE] px-4 py-3 text-sm text-[#0B57D0]">
                  <span className="mr-auto font-medium" role="status">{tr('common.selectedCount', { count: selectedItems.length })}</span>
                  <a data-testid="drive-archive-selected" href={selectedItems.length <= 100 ? selectedItems.length === 1 && !selectedItems[0].is_dir ? `/api/drive/download?${new URLSearchParams({ scope: driveScope, path: selectedItems[0].rel_path })}` : archiveUrl(selectedItems) : undefined}
                    download={selectedItems.length === 1 && !selectedItems[0].is_dir ? selectedItems[0].name : 'files.zip'} aria-disabled={selectedItems.length > 100} title={selectedItems.length > 100 ? tr('app.archiveLimit') : undefined}
                    className={`inline-flex items-center gap-2 rounded-full px-3 py-2 ${selectedItems.length > 100 ? 'cursor-not-allowed opacity-40' : 'hover:bg-white/70'}`}><Download className="h-4 w-4" />{tr(selectedItems.length === 1 && !selectedItems[0].is_dir ? 'common.download' : 'app.archiveSelected')}</a>
                  {canWriteDrive && <><button type="button" disabled={driveBusy} aria-label={tr('common.moveSelected')} onClick={() => askMoveFiles(selectedItems)} className="inline-flex items-center gap-2 rounded-full px-3 py-2 hover:bg-white/70 disabled:opacity-50"><FolderInput className="h-4 w-4" />{tr('common.move')}</button>
                  <button type="button" disabled={driveBusy} aria-label={tr('common.deleteSelected')} onClick={() => askDeleteFiles(selectedItems)} className="inline-flex items-center gap-2 rounded-full px-3 py-2 text-[#B3261E] hover:bg-white/70 disabled:opacity-50"><Trash2 className="h-4 w-4" />{tr('app.text_2f9daa8289')}</button></>}
                  <button type="button" disabled={driveBusy} aria-label={tr('common.clearSelection')} onClick={() => setSelectedPaths(new Set())} className="rounded-full p-2 hover:bg-white/70 disabled:opacity-50"><X className="h-4 w-4" /></button>
                </div>}

                {/* 文件列表 */}
                <div className="overflow-x-auto">
                  <table data-testid="drive-files" className="w-full table-fixed text-left border-collapse sm:table-auto">
                    {Boolean(filteredDriveItems.length) && <thead>
                      <tr className="border-b border-[#E1E3E1] text-xs text-[#444746]">
                        <th className="w-6 py-3 pl-1 sm:w-10 sm:pl-4"><input type="checkbox" data-testid="drive-select-all" aria-label={tr('common.selectVisible')} checked={allVisibleSelected}
                          ref={(element) => { if (element) element.indeterminate = !allVisibleSelected && filteredDriveItems.some((item) => selectedPaths.has(item.rel_path)); }}
                          disabled={driveBusy || !filteredDriveItems.length} onChange={() => setSelectedPaths((old) => {
                            const next = new Set(old); for (const item of filteredDriveItems) { if (allVisibleSelected) next.delete(item.rel_path); else next.add(item.rel_path); } return next;
                          })} className="h-4 w-4 cursor-pointer accent-[#0B57D0]" /></th>
                        <th className="px-1 py-3 font-medium sm:px-4">{tr("app.text_d44e9b3d3b")}</th>
                        <th className="hidden py-3 px-4 font-medium sm:table-cell">{tr("app.text_50db7447b9")}</th>
                        <th className="hidden py-3 px-4 font-medium sm:table-cell">{tr("app.text_257bbcc44c")}</th>
                        <th className={`px-1 py-3 text-right font-medium sm:w-auto sm:px-4 ${canWriteDrive ? 'w-[144px]' : 'w-[110px]'}`}>{tr("app.text_ed31fbb483")}</th>
                      </tr>
                    </thead>}
                    <tbody className="divide-y divide-[#E1E3E1]/60 text-sm">
                      {filteredDriveItems.length === 0 && (
                        <tr>
                          <td colSpan={5} className="py-6 text-center">
                            {!driveReady ? activeDriveError ? <div role="alert" className="space-y-3 py-8 text-sm text-[#B3261E]">{displayMessage(activeDriveError)}<div><button type="button" onClick={() => { if (searchActive) setSearchVersion(previous => previous + 1); else void loadDriveFiles(); }} className="rounded-full px-4 py-2 text-[#0B57D0] hover:bg-[#F0F4F9]">{tr('common.retry')}</button></div></div>
                              : <p role="status" className="py-8 text-sm text-[#747775]">{tr('app.emptyLoading')}</p>
                              : searchActive ? <div data-testid="drive-empty-search" className="space-y-3 py-8 text-sm text-[#747775]"><p>{tr('app.emptyNoMatch')}</p><button type="button" onClick={() => { setSearchQuery(''); setSearchKind('all'); }} className="rounded-full px-4 py-2 text-[#0B57D0] hover:bg-[#F0F4F9]">{tr('app.clearSearch')}</button></div>
                              : canWriteDrive ? <div data-testid="drive-empty-upload" className={`flex min-h-56 flex-col items-center justify-center gap-4 rounded-2xl border-2 border-dashed p-6 transition-colors ${isDraggingOver ? 'border-[#0B57D0] bg-[#E8F0FE]' : 'border-[#DADCE0] bg-[#F8FAFD]'}`}>
                                <Upload className="h-8 w-8 text-[#0B57D0]" /><p className="text-base font-medium text-[#1F1F1F]">{tr('app.emptyUploadTitle')}</p>
                                <div className="flex flex-wrap justify-center gap-2"><button type="button" disabled={driveBusy} onClick={() => fileInputRef.current?.click()} className="rounded-full bg-[#0B57D0] px-5 py-2.5 text-sm font-medium text-white disabled:opacity-50">{tr('app.chooseFiles')}</button><button type="button" disabled={driveBusy} onClick={() => setShowMkdirModal(true)} className="rounded-full px-5 py-2.5 text-sm text-[#0B57D0] hover:bg-[#E8F0FE] disabled:opacity-50">{tr('app.text_84244abc71')}</button></div>
                              </div> : <p data-testid="drive-empty-public" className="py-12 text-sm text-[#747775]">{tr('app.emptyPublic')}</p>}
                          </td>
                        </tr>
                      )}
                      {filteredDriveItems.map((item) => {
                        const isVideo =
                          !item.is_dir && /\.(mp4|webm|mkv|mov|avi)$/i.test(item.name);
                        const isAudio =
                          !item.is_dir && /\.(wav|mp3|flac|ogg|m4a|aac)$/i.test(item.name);

                        return (
                          <tr key={item.rel_path} className={selectedPaths.has(item.rel_path) ? 'bg-[#E8F0FE]/60 transition' : 'hover:bg-[#F8FAFD] transition'}>
                            <td className="py-3 pl-1 sm:pl-4"><input type="checkbox" data-drive-select={item.rel_path} aria-label={tr('common.selectItem', { name: item.name })} checked={selectedPaths.has(item.rel_path)} disabled={driveBusy}
                              onChange={() => setSelectedPaths((old) => { const next = new Set(old); if (next.has(item.rel_path)) next.delete(item.rel_path); else next.add(item.rel_path); return next; })} className="h-4 w-4 cursor-pointer accent-[#0B57D0]" /></td>
                            <td className="min-w-0 px-1 py-3 sm:px-4">
                              {item.is_dir ? (
                                <button
                                  onClick={() => openDriveDirectory(item.rel_path)}
                                  title={item.name}
                                  className="flex w-full min-w-0 items-center gap-1.5 font-medium text-[#1F1F1F] hover:text-[#0B57D0] cursor-pointer sm:inline-flex sm:w-auto sm:gap-2.5"
                                >
                                  {renderFileIcon(item)}
                                  <span className="min-w-0 truncate">{item.name}</span>
                                </button>
                              ) : (
                                <button
                                  onClick={() => openFilePreview(item)}
                                  title={item.name}
                                  className="flex w-full min-w-0 items-center gap-1.5 text-[#1F1F1F] hover:text-[#0B57D0] cursor-pointer text-left sm:inline-flex sm:w-auto sm:gap-2.5"
                                >
                                  {renderFileIcon(item)}
                                  <span className="min-w-0 truncate">{item.name}</span>
                                </button>
                              )}
                              {searchActive && <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[11px] text-[#747775]">
                                <span className="min-w-0 truncate" title={item.rel_path.split('/').slice(0, -1).join('/') || '/'}>{item.rel_path.split('/').slice(0, -1).join('/') || '/'}</span>
                                <button type="button" data-drive-location={item.rel_path} aria-label={tr('app.openFileLocation', { name: item.name })} title={tr('app.openFileLocation', { name: item.name })} onClick={() => openDriveDirectory(item.rel_path.split('/').slice(0, -1).join('/'))} className="shrink-0 rounded-full p-1 text-[#0B57D0] hover:bg-[#E8F0FE]"><FolderOpen className="h-3.5 w-3.5" /></button>
                              </div>}
                            </td>
                            <td className="hidden py-3 px-4 font-mono-google text-xs text-[#444746] sm:table-cell">
                              {item.is_dir ? '—' : formatBytes(item.size)}
                            </td>
                            <td className="hidden py-3 px-4 text-xs text-[#444746] sm:table-cell">
                              {item.modified_at
                                ? new Date(item.modified_at * 1000).toLocaleString(getLocale())
                                : '—'}
                            </td>
                            <td className="px-1 py-3 text-right whitespace-nowrap sm:px-4">
                              <div className="inline-flex items-center gap-0.5 sm:gap-1">
                                {item.is_dir && <a href={archiveUrl([item])} download="files.zip" aria-label={tr('app.archiveFolder', { name: item.name })} title={tr('app.archiveFolder', { name: item.name })}
                                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#444746] hover:bg-[#E9EEF6] sm:h-9 sm:w-9"><Download className="h-4 w-4" /></a>}
                                {isVideo && <button type="button" aria-label={`${tr('app.text_524540a004')} · ${item.name}`} title={`${tr('app.text_524540a004')} · ${item.name}`} onClick={() => {
                                  setPreselectedWatchVideo({ scope: driveScope, path: item.rel_path });
                                  navigateToTab('watch');
                                }} className="inline-flex h-8 w-8 items-center justify-center gap-1.5 rounded-full bg-[#D3E3FD] text-xs font-medium text-[#0B57D0] transition hover:bg-[#C2D7FF] sm:mr-1 sm:h-auto sm:w-auto sm:px-3 sm:py-2"><Tv className="h-3.5 w-3.5" /><span className="hidden sm:inline">{tr('app.text_524540a004')}</span></button>}
                                {isAudio && <button type="button" aria-label={`${tr('app.text_21f71474d4')} · ${item.name}`} title={`${tr('app.text_21f71474d4')} · ${item.name}`} onClick={() => { void handleCopyToApplio(item); }} className="inline-flex h-8 w-8 items-center justify-center gap-1.5 rounded-full bg-[#D3E3FD] text-xs font-medium text-[#0B57D0] transition hover:bg-[#C2D7FF] sm:mr-1 sm:h-auto sm:w-auto sm:px-3 sm:py-2"><Mic2 className="h-3.5 w-3.5" /><span className="hidden sm:inline">{tr('app.text_21f71474d4')}</span></button>}
                                {!item.is_dir && <>
                                  <a href={`/api/drive/download?scope=${encodeURIComponent(driveScope)}&path=${encodeURIComponent(item.rel_path)}`} download={item.name} aria-label={tr('app.downloadFile', { name: item.name })} title={tr('app.downloadFile', { name: item.name })}
                                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#444746] transition hover:bg-[#E9EEF6] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0B57D0] sm:h-9 sm:w-9"><Download className="h-4 w-4" /></a>
                                  <button type="button" aria-label={tr('app.shareFile', { name: item.name })} title={tr('app.shareFile', { name: item.name })} onClick={() => { setShareModalFile(item.rel_path); setShareDays(7); }}
                                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#444746] transition hover:bg-[#E9EEF6] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0B57D0] sm:h-9 sm:w-9"><Share2 className="h-4 w-4" /></button>
                                </>}
                                {canWriteDrive && <DriveRowActions key={`${driveContextKey}:${item.rel_path}`} item={item} disabled={driveBusy}
                                  onMove={() => askMoveFiles([item])} onRename={() => { setRenameTarget(item); setRenameValue(item.name); }} onDelete={() => askDeleteFiles([item])} />}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {searchActive && visibleSearch?.truncated && <p role="status" className="text-xs text-[#747775]">{tr('app.searchTruncated')}</p>}

                {/* 已创建的分享链接 */}
                {shares.length > 0 && (
                  <div className="pt-4 border-t border-[#E1E3E1] space-y-3">
                    <h3 className="text-xs font-medium text-[#444746]">{tr("app.text_2bf5caf145")}</h3>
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
                              <div className="text-[11px] text-[#747775] mt-1">{tr("app.text_4673a23061")}{' '}{s.download_count}{' '}{tr("app.text_03070464a0")}{' '}
                                {new Date(s.expires_at * 1000).toLocaleString(getLocale())}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                onClick={async () => {
                                  const generation = accountGenerationRef.current;
                                  const copied = await copyText(fullLink);
                                  if (generation !== accountGenerationRef.current) return;
                                  if (copied) {
                                    setCopiedToken(s.token);
                                    setTimeout(() => {
                                      if (generation === accountGenerationRef.current) setCopiedToken(null);
                                    }, 2000);
                                  }
                                }}
                                className="px-3 py-1.5 rounded-full bg-[#D3E3FD] text-[#041E49] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                              >
                                {copiedToken === s.token ? (
                                  <Check className="w-3.5 h-3.5" />
                                ) : (
                                  <Copy className="w-3.5 h-3.5" />
                                )}
                                {copiedToken === s.token ? tr("app.text_8f6f8d979c") : tr("app.text_63d90d9773")}
                              </button>
                              <button
                                onClick={async () => {
                                  const result = await accountJson(`/api/drive/shares/${s.token}`, { method: 'DELETE' });
                                  if (result?.ok) loadShares();
                                  else if (result) notify('err', apiMessage(result.data) || msg("app.text_afb83156d1"));
                                }}
                                className="p-1.5 rounded-full hover:bg-[#FCE8E6] text-[#B3261E] cursor-pointer"
                                title={tr("app.text_21d728b666")}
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
                </>}
              </div>
            )}

            {/* 放映室 */}
            {activeTab === 'watch' && (
              <WatchPartyView
                user={user}
                initialRoomCode={initialWatchRoomCode}
                preselectedVideo={preselectedWatchVideo}
                notify={notify}
              />
            )}

            {/* 媒体下载 */}
            {activeTab === 'downloader' && (
              <DownloaderView
                userEmail={user.email}
                controller={downloadTasks}
                onWatchVideo={(path: string) => {
                  if (accountRef.current?.id !== user.id || accountGenerationRef.current !== sessionGeneration) return;
                  setPreselectedWatchVideo({ scope: 'personal', path });
                  navigateToTab('watch');
                }}
                onUseUVR={(path: string) => {
                  if (accountRef.current?.id !== user.id || accountGenerationRef.current !== sessionGeneration) return;
                  setPendingUVRAudio({ ownerEmail: user.email, path, requestId: crypto.randomUUID() });
                  navigateToTab('applio');
                }}
                onOpenDriveFolder={(folder) => {
                  if (accountRef.current?.id !== user.id || accountGenerationRef.current !== sessionGeneration) return;
                  setDriveScope('personal');
                  openDriveDirectory(folder);
                  navigateToTab('drive');
                }}
              />
            )}

            {/* Applio */}
            {activeTab === 'applio' && (
              <ApplioView
                userEmail={user.email}
                notify={notify}
                pendingAudio={pendingUVRAudio?.ownerEmail === user.email ? pendingUVRAudio : null}
                onAudioHandled={(requestId: string) => setPendingUVRAudio((current) => current?.requestId === requestId ? null : current)}
                onQuickUpload={async (file, targetDir) => {
                  const uploaded = await startOrResumeUploadTask(file, 'personal', targetDir);
                  if (!uploaded) throw new Error(msg("app.text_26dabf6b13"));
                  return uploaded;
                }}
              />
            )}

            {/* 工具箱 */}
            {activeTab === 'toolbox' && <ToolboxView notify={notify} onUploadAudio={async (file: File) => {
              const result = await startOrResumeUploadTask(file, 'personal', 'applio/audios');
              if (!result) throw new Error(msg("app.text_26dabf6b13"));
              return result;
            }} />}

            {/* 服务管理 */}
            {activeTab === 'services' && user.role === 'admin' && (
              <div data-testid="service-management" className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-5">
                <div>
                  <h2 className="text-lg font-medium text-[#1F1F1F]">{tr("app.text_0b6b975d56")}</h2>
                  <p className="text-xs text-[#444746] mt-1">{tr("app.text_f5955e7d9f")}</p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {monitor?.services.map((svc: ServiceStatusView) => {
                    return (
                      <div
                        key={svc.service_id}
                        data-service-id={svc.service_id}
                        className="rounded-2xl border border-[#E1E3E1] bg-[#F8FAFD] p-5 flex flex-col justify-between gap-4"
                      >
                        <div className="space-y-2.5">
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <h3 className="text-sm font-medium text-[#1F1F1F]">
                                {serviceText(svc.service_id, svc.display_name)}
                              </h3>
                              <span className="text-[11px] text-[#747775]">
                                {serviceRuntime(svc) === 'container' ? tr("app.text_ba4ddea11c") : serviceRuntime(svc) === 'native' ? tr("app.text_e3cc3d398e") : tr("app.text_659826b6e3")}
                              </span>
                            </div>
                            {renderServiceControls(svc)}
                          </div>

                          <p className="text-xs text-[#444746] leading-relaxed">{serviceText(svc.service_id, svc.description, true)}</p>
                          {svc.occupied_by_email && <p className="text-xs text-[#0B57D0] break-all">{tr("app.text_b4c445e694")}{svc.occupied_by_email}</p>}
                          {serviceErrors[svc.service_id] && <p role="alert" className="text-xs text-[#B3261E]">{displayMessage(serviceErrors[svc.service_id])}</p>}
                        </div>

                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          {svc.service_id === 'drive' && (
                            <button
                              onClick={() => navigateToTab('drive')}
                              className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <HardDrive className="w-3.5 h-3.5" />{tr("app.text_2ab0a35524")}</button>
                          )}

                          {svc.service_id === 'watch_party' && (
                            <button
                              onClick={() => navigateToTab('watch')}
                              className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <Tv className="w-3.5 h-3.5" />{tr("app.text_1136296eac")}</button>
                          )}

                          {svc.service_id === 'downloader' && (
                            <button
                              onClick={() => navigateToTab('downloader')}
                              className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <DownloadCloud className="w-3.5 h-3.5" />{tr("app.text_660747edcd")}</button>
                          )}

                          {svc.service_id === 'toolbox' && (
                            <button
                              onClick={() => navigateToTab('toolbox')}
                              className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                            >
                              <Wrench className="w-3.5 h-3.5" />{tr("app.text_52359d7c76")}</button>
                          )}

                          {svc.service_id === 'applio' && (
                            <>
                              <button
                                disabled={!svc.enabled}
                                onClick={() => navigateToTab('applio')}
                                className="px-4 py-2 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] disabled:opacity-40 text-white text-xs font-medium inline-flex items-center gap-1.5 transition cursor-pointer"
                              >
                                <Mic2 className="w-3.5 h-3.5" />{tr("app.text_2357490dc2")}</button>

                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 系统监控 */}
            {activeTab === 'monitor' && monitor && (
              <div className="space-y-5">
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                  {/* GPU */}
                  <div className="bg-white rounded-3xl border border-[#E1E3E1] p-5 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-[#444746]">{tr("app.text_61d946cea5")}</span>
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
                      <span className="text-xs font-medium text-[#444746]">{tr("app.text_99e43ba3d9")}</span>
                      <span className="text-xs font-mono-google text-[#747775]">
                        {monitor.system.cpu_cores}{' '}{tr("app.text_606f00b167")}</span>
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
                      <span className="text-xs font-medium text-[#444746]">{tr("app.text_3fcc6d0d42")}</span>
                      <span className="text-xs font-mono-google text-[#747775]">{tr("app.text_e8dc871a7f")}{' '}{formatBytes(monitor.system.mem_total_bytes)}
                      </span>
                    </div>
                    <div className="text-sm font-medium text-[#1F1F1F]">{tr("app.text_4d99c976be")}{' '}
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
                      <span className="text-xs font-medium text-[#444746]">{tr("app.text_df34e903b2")}</span>
                      <span className="text-xs font-mono-google text-[#747775]">{tr("app.text_e8dc871a7f")}{' '}{formatBytes(monitor.system.disk_total_bytes)}
                      </span>
                    </div>
                    <div className="text-sm font-medium text-[#1F1F1F]">{tr("app.text_d6822b0417")}{' '}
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

                <div className="rounded-3xl border border-[#E1E3E1] bg-white px-5 py-4">
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <h2 className="text-base font-medium text-[#1F1F1F]">{tr('app.text_e8a4f7c09d')}</h2>
                    {user.role === 'admin' && <button type="button" onClick={() => navigateToTab('services')} className="inline-flex items-center gap-1 rounded-full px-3 py-2 text-xs font-medium text-[#0B57D0] hover:bg-[#F0F4F9]">{tr('app.manageServices')}<ChevronRight className="h-4 w-4" /></button>}
                  </div>
                  <div className="divide-y divide-[#E1E3E1]">
                    {monitor.services.map((service) => {
                      const runtime = serviceRuntime(service);
                      return <div key={service.service_id} data-service-id={service.service_id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 py-3 sm:grid-cols-[minmax(8rem,1fr)_minmax(0,1fr)_auto]">
                        <span className="min-w-0 text-sm font-medium text-[#1F1F1F]">{serviceText(service.service_id, service.display_name)}</span>
                        <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#747775] sm:col-span-1 sm:col-start-2 sm:row-start-1">
                          {runtime === 'container' && (service.container.running ? <><span className="font-mono-google">CPU {service.container.cpu_pct}</span><span className="font-mono-google">{service.container.mem_usage}</span></> : <span>{displayMessage(apiMessage(service.container, 'status'))}</span>)}
                          {runtime === 'native' && <span className={service.container.running ? '' : 'text-[#B3261E]'}>{service.container.running ? tr('app.text_7e8b4e9726') : tr('app.text_5def3fcd60')}</span>}
                          {service.occupied_by_email && <span className="min-w-0 break-all text-[#0B57D0]">{service.occupied_by_email}</span>}
                        </div>
                        <div className="col-start-2 row-start-1 justify-self-end sm:col-start-3">{renderServiceControls(service, false)}</div>
                      </div>;
                    })}
                  </div>
                </div>
                {/* 最近活动 */}
                <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
                  <h2 className="text-base font-medium text-[#1F1F1F]">{tr("app.text_0f9adab2ad")}</h2>
                  {monitor.active_tasks.length === 0 ? (
                    <div className="py-8 text-center text-xs text-[#747775]">{tr("app.text_377b9ec3d3")}</div>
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
                              {serviceText(act.service_id, act.service_id)}
                            </span>
                            <span className="text-[#444746]">{displayMessage(apiMessage(act, 'task'))}</span>
                          </div>
                          <span className="font-mono-google text-[#747775]">
                            {new Date(act.updated_at * 1000).toLocaleTimeString(getLocale())}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* 账号管理 */}
            {activeTab === 'users' && user.role === 'admin' && (
              <div className="space-y-5">
                <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
                  <div>
                    <h2 className="text-base font-medium text-[#1F1F1F]">{tr("app.text_0287335d44")}</h2>
                    <p className="text-xs text-[#444746] mt-1">{tr("app.text_c070422b14")}</p>
                  </div>

                  <form onSubmit={handleAdminInvite} className="flex flex-wrap items-end gap-3">
                    <div className="flex-1 min-w-[240px]">
                      <label className="block text-xs font-medium text-[#444746] mb-1">{tr("app.text_2e412e0383")}</label>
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
                      <label className="block text-xs font-medium text-[#444746] mb-1">{tr("app.text_6b129434d5")}</label>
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
                      {inviting ? tr("app.text_799d20619c") : tr("app.text_e46adf957f")}
                    </button>
                  </form>

                  {inviteResult && (
                    <div className="bg-[#F0F4F9] border border-[#D3E3FD] rounded-2xl p-4 space-y-2 text-xs">
                      <div className="font-medium text-[#041E49]">{displayMessage(inviteResult.message)}</div>
                      <div className="flex flex-wrap items-center gap-4 pt-1">
                        <span>{tr("app.text_b2e2e972cb")}{' '}<strong className="font-mono-google">{inviteResult.email}</strong>
                        </span>
                        <span>{tr("app.text_3d0e75f34e")}{' '}
                          <strong className="font-mono-google text-base text-[#0B57D0] bg-white px-2.5 py-0.5 rounded-lg border border-[#D3E3FD]">
                            {inviteResult.password6}
                          </strong>
                        </span>
                      </div>
                    </div>
                  )}
                </div>

                <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
                  <h2 className="text-base font-medium text-[#1F1F1F]">{tr("app.text_8fa7628721")}</h2>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-[#E1E3E1] text-xs text-[#444746]">
                          <th className="py-3 px-4 font-medium">{tr("app.text_73075237fd")}</th>
                          <th className="py-3 px-4 font-medium">{tr("app.text_aa48fbe252")}</th>
                          <th className="py-3 px-4 font-medium">{tr("app.text_7211735830")}</th>
                          <th className="py-3 px-4 font-medium">{tr("app.text_41f5cada11")}</th>
                          <th className="py-3 px-4 font-medium text-right">{tr("app.text_ed31fbb483")}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E1E3E1]/60 text-xs">
                        {adminUsers.map((u) => (
                          <tr key={u.id} className="hover:bg-[#F8FAFD]">
                            <td className="py-3.5 px-4 font-medium text-[#1F1F1F]">
                              {u.email}
                              {u.role === 'admin' && (
                                <span className="ml-2 px-2 py-0.5 rounded-full bg-[#D3E3FD] text-[#041E49] text-[10px]">{tr("app.text_e19796712f")}</span>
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
                                <input
                                  key={`${u.id}-${u.quota_gb}`}
                                  type="number"
                                  min={1}
                                  max={700}
                                  step={1}
                                  defaultValue={u.quota_gb}
                                  aria-label={tr("app.text_ff21ee4325", { p0: u.email })}
                                  onBlur={async (e) => {
                                    const input = e.currentTarget;
                                    const quota = Number(input.value);
                                    if (quota !== u.quota_gb && !(await handleUpdateUserQuota(u.id, quota))) input.value = String(u.quota_gb);
                                  }}
                                  onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                                  className="w-20 px-2 py-1 rounded-lg border border-[#E1E3E1] bg-white font-mono-google"
                                />
                                <span>GB</span>
                              </div>
                            </td>
                            <td className="py-3.5 px-4 text-[#444746]">
                              {u.current_task ? (
                                <span className="text-[#0B57D0]">
                                  [{serviceText(u.current_task.service_id, u.current_task.service_id)}] {displayMessage(apiMessage(u.current_task, 'task'))}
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
                                    {u.is_active ? tr("app.text_296de0e31f") : tr("app.text_a8c3698b5b")}
                                  </button>
                                  <button
                                    disabled={driveBusy}
                                    onClick={() => {
                                      if (mutationRequestRef.current) return;
                                      setDriveActionError(null);
                                      setDriveResults([]);
                                      setConfirmation({ kind: 'user', user: u });
                                    }}
                                    className="px-3 py-1 rounded-full hover:bg-[#FCE8E6] text-[#B3261E] cursor-pointer"
                                  >{tr("app.text_2f9daa8289")}</button>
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
          </LazyPanel>
        </main>
      </div>

      <TaskDock key={`${user.id}:${sessionGeneration}`} userEmail={user.email} uploads={uploadQueue} downloads={downloadTasks}
        onPause={(id) => { pausedTasksRef.current.add(id); uploadRequestsRef.current.get(id)?.abort(); }}
        onResume={(task) => { void startOrResumeUploadTask(task.file, task.scope, task.targetDir, task.id); }}
        onClearUploads={() => setUploadQueue(previous => previous.filter(task => !['completed', 'error'].includes(task.status)))}
        onOpenFolder={(scope, folder) => {
          if (accountRef.current?.id !== user.id || accountGenerationRef.current !== sessionGeneration) return;
          setDriveScope(scope); openDriveDirectory(folder); navigateToTab('drive');
        }}
        onWatchVideo={(path) => {
          if (accountRef.current?.id !== user.id || accountGenerationRef.current !== sessionGeneration) return;
          setPreselectedWatchVideo({ scope: 'personal', path }); navigateToTab('watch');
        }}
        onUseUVR={(path) => {
          if (accountRef.current?.id !== user.id || accountGenerationRef.current !== sessionGeneration) return;
          setPendingUVRAudio({ ownerEmail: user.email, path, requestId: crypto.randomUUID() }); navigateToTab('applio');
        }} />

      {confirmation && <ConfirmDialog
        key={driveContextKey + confirmation.kind}
        title={confirmation.kind === 'user' ? tr('common.deleteAccountTitle') : tr('common.trashTitle')}
        confirmLabel={confirmation.kind === 'files' ? tr('common.trashTitle') : undefined}
        description={confirmation.kind === 'user' ? tr('app.text_fe9d0c6e09', { p0: confirmation.user.email }) : confirmation.items.length === 1
          ? tr('common.trashItemDescription', { name: confirmation.items[0].name }) : tr('common.trashItemsDescription', { count: confirmation.items.length })}
        busy={driveBusy} error={driveActionError ? displayMessage(driveActionError) : null}
        onClose={closeDriveDialogs} onConfirm={() => { void confirmDelete(); }}
        testId={confirmation.kind === 'user' ? 'admin-delete-confirm' : 'drive-delete-confirm'}>
        {confirmation.kind === 'files' && <DriveOperationResults results={driveResults} />}
      </ConfirmDialog>}
      {moveItems && <DriveMoveDialog key={driveContextKey} items={moveItems} scope={driveScope} accountKey={`${user.id}:${accountGenerationRef.current}`}
        initialPath={currentPath} busy={driveBusy} error={driveActionError} results={driveResults}
        onClose={closeDriveDialogs} onMove={(target) => { void runFileOperation('move', moveItems, target); }} />}
      {previewItem && <DrivePreview key={driveContextKey} item={previewItem}
        items={(visibleDriveData?.items || []).filter(isPreviewable)} scope={driveScope} accountKey={`${user.id}:${accountGenerationRef.current}`}
        onClose={() => setPreviewItem(null)} onNavigate={setPreviewItem} />}
      {renameTarget && (
        <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
          <form
            onSubmit={handleRenameSubmit}
            className="bg-white rounded-3xl p-6 w-full max-w-sm space-y-4 shadow-lg"
          >
            <h3 className="text-base font-medium text-[#1F1F1F]">{tr("app.text_0d0cbac2ee")}</h3>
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
              >{tr("app.text_2cd0f3be87")}</button>
              <button
                type="submit"
                className="px-5 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
              >{tr("app.text_a3030bf8f1")}</button>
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
            <h3 className="text-base font-medium text-[#1F1F1F]">{tr("app.text_84244abc71")}</h3>
            <input
              type="text"
              autoFocus
              required
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder={tr("app.text_0e37bff91e")}
              className="w-full px-4 py-2.5 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowMkdirModal(false)}
                className="px-4 py-2 rounded-full text-xs font-medium text-[#444746] hover:bg-[#F0F4F9] cursor-pointer"
              >{tr("app.text_2cd0f3be87")}</button>
              <button
                type="submit"
                className="px-5 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
              >{tr("app.text_cde2cd071d")}</button>
            </div>
          </form>
        </div>
      )}

      {/* 分享弹窗 */}
      {shareModalFile && (
        <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-6 w-full max-w-sm space-y-4 shadow-lg">
            <h3 className="text-base font-medium text-[#1F1F1F]">{tr("app.text_4c4f2eb53c")}</h3>
            <p className="text-xs text-[#444746]">{tr("app.text_e5f831510d")}</p>
            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">{tr("app.text_9c2a28e8f9")}</label>
              <Select aria-label={tr("app.text_9c2a28e8f9")}
                value={shareDays}
                onChange={(e) => setShareDays(Number(e.target.value))}
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] text-sm"
              >
                <option value={1}>{tr("app.text_30c21284df")}</option>
                <option value={3}>{tr("app.text_0c3f03b977")}</option>
                <option value={7}>{tr("app.text_38eefacbb3")}</option>
              </Select>
            </div>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShareModalFile(null)}
                className="px-4 py-2 rounded-full text-xs font-medium text-[#444746] hover:bg-[#F0F4F9] cursor-pointer"
              >{tr("app.text_2cd0f3be87")}</button>
              <button
                onClick={handleCreateShare}
                className="px-5 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
              >{tr("app.text_8cd754945b")}</button>
            </div>
          </div>
        </div>
      )}

      {/* 修改密码弹窗 */}
      {showChangePwd && (
        <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-6 w-full max-w-md space-y-4 shadow-lg">
            <h3 className="text-base font-medium text-[#1F1F1F]">{tr("app.text_08d0080624")}</h3>
            <p className="text-xs text-[#444746]">{tr("app.text_1b7112d3eb")}{' '}<strong>{user.email}</strong>
            </p>
            {pwdMsg && (
              <div className="p-3 rounded-xl bg-[#F0F4F9] text-xs text-[#041E49]">{displayMessage(pwdMsg)}</div>
            )}
            <div className="flex gap-2">
              <input
                type="text"
                maxLength={6}
                value={pwdCode}
                onChange={(e) => setPwdCode(e.target.value.toUpperCase())}
                placeholder={tr("app.text_f0b7e00f07")}
                className="flex-1 px-3.5 py-2 rounded-xl border border-[#E1E3E1] text-sm font-mono-google tracking-widest uppercase"
              />
              <button
                type="button"
                onClick={async () => {
                  const result = await accountJson('/api/auth/send-code', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email: user.email, purpose: 'change_password' }),
                  });
                  if (result) setPwdMsg(apiMessage(result.data, 'message') || apiMessage(result.data));
                }}
                className="px-4 py-2 rounded-xl bg-[#D3E3FD] text-[#041E49] text-xs font-medium cursor-pointer"
              >{tr("app.text_4656fed515")}</button>
            </div>
            <input
              type="password"
              value={pwdNew}
              onChange={(e) => setPwdNew(e.target.value)}
              placeholder={tr("app.text_92ca0b9f1a")}
              className="w-full px-3.5 py-2 rounded-xl border border-[#E1E3E1] text-sm"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => {
                  setShowChangePwd(false);
                  setPwdMsg(null);
                }}
                className="px-4 py-2 rounded-full text-xs text-[#444746] hover:bg-[#F0F4F9] cursor-pointer"
              >{tr("app.text_3fd47edce4")}</button>
              <button
                onClick={async () => {
                  const result = await accountJson('/api/auth/reset-password', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      email: user.email,
                      code: pwdCode,
                      new_password: pwdNew,
                    }),
                  });
                  if (!result) return;
                  const d = result.data;
                  if (result.ok) {
                    setShowChangePwd(false);
                    setPwdCode('');
                    setPwdNew('');
                    setPwdMsg(null);
                    clearAccount();
                    setLoginNotice(msg("app.text_37a88dd4c7"));
                  } else {
                    setPwdMsg(apiMessage(d) || msg("app.text_11252da5ca"));
                  }
                }}
                className="px-5 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
              >{tr("app.text_a3030bf8f1")}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
