import { tr, msg, apiMessage, displayMessage, getLocale, useLocale } from "../i18n";
import React, { useEffect, useRef, useState } from 'react';
import {
  Tv,
  Plus,
  Users,
  Copy,
  Check,
  Send,
  LogOut,
  Play,
  Film,
  Link as LinkIcon,
  Trash2,
  Share2,
  RefreshCw,
  Crown,
} from 'lucide-react';
import { FileItem, SessionUser } from '../types';
import { copyText } from '../utils/clipboard';
import { Select } from './Select';
import { parseRoomEntry } from '../utils/roomEntry';
import { reconnectDelay } from '../utils/watchConnection';

function RoomMembers({ members, host }: { members: string[]; host: string }) {
  const online = [...new Set(members)].sort((a, b) => Number(b === host) - Number(a === host));
  return <div className="flex items-center gap-2.5">
    <div className="flex -space-x-2" data-testid="watch-member-avatars">
      {online.slice(0, 4).map((email, index) => <span key={email} title={`${email}${email === host ? ` · ${tr('watchparty.roomHost')}` : ''}`}
        aria-label={`${email}${email === host ? ` · ${tr('watchparty.roomHost')}` : ''}`} data-member-email={email} data-room-host={email === host}
        className={`relative flex h-8 w-8 items-center justify-center rounded-full border-2 border-white text-[10px] font-medium ${['bg-[#D3E3FD] text-[#0B57D0]', 'bg-[#CEEAD6] text-[#137333]', 'bg-[#FEEFC3] text-[#7A5900]', 'bg-[#FAD2CF] text-[#A50E0E]'][index]}`}>
        {email.slice(0, 2).toUpperCase()}
        {email === host && <Crown aria-hidden="true" className="absolute -right-1 -top-1 h-3.5 w-3.5 rounded-full bg-white p-0.5 text-[#9A6700]" />}
      </span>)}
      {online.length > 4 && <span className="flex h-8 w-8 items-center justify-center rounded-full border-2 border-white bg-[#E9EEF6] text-[10px] text-[#444746]">{tr('watchparty.moreMembers', { count: online.length - 4 })}</span>}
    </div>
    <span className="text-xs text-[#5F6368]">{tr('watchparty.onlineCount', { count: online.length })}</span>
  </div>;
}

export interface WatchRoomView {
  room_code: string;
  title: string;
  host_email: string;
  video_source_type: 'drive' | 'url';
  video_scope: 'personal' | 'public';
  video_path_or_url: string;
  stream_url: string;
  is_playing: boolean;
  current_time_sec: number;
  playback_rate: number;
  updated_at: number;
  members: string[];
  recent_chats: { sender: string; text: string; timestamp: number; text_code?: string | null; text_params?: Record<string, unknown> }[];
  invite_url?: string;
  host_only: boolean;
  media_revision: number;
  subtitle_path: string | null;
  subtitle_url: string | null;
}

interface SubtitleItem { name: string; rel_path: string }

interface Props {
  user: SessionUser;
  initialRoomCode?: string | null;
  preselectedVideo?: { scope: 'personal' | 'public'; path: string } | null;
  notify: (type: 'ok' | 'err', text: string) => void;
}

export const WatchPartyView: React.FC<Props> = ({
  user,
  initialRoomCode,
  preselectedVideo,
  notify,
}) => {
  useLocale();
  const [rooms, setRooms] = useState<WatchRoomView[]>([]);
  const [activeRoom, setActiveRoom] = useState<WatchRoomView | null>(null);
  const [joinCodeInput, setJoinCodeInput] = useState(initialRoomCode || '');

  // 创建房间表单
  const [title, setTitle] = useState('');
  const [sourceType, setSourceType] = useState<'drive' | 'url'>('drive');
  const [videoScope, setVideoScope] = useState<'personal' | 'public'>(
    preselectedVideo?.scope || 'personal'
  );
  const [videoPathOrUrl, setVideoPathOrUrl] = useState(preselectedVideo?.path || '');
  const [videoUrl, setVideoUrl] = useState('');
  const [driveVideos, setDriveVideos] = useState<FileItem[]>([]);

  // 房间内切换视频
  const [showSwitchModal, setShowSwitchModal] = useState(false);
  const [switchPath, setSwitchPath] = useState('');

  // 聊天与复制状态
  const [chatInput, setChatInput] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [joining, setJoining] = useState(false);
  const [creating, setCreating] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [connection, setConnection] = useState<'connecting' | 'reconnecting' | 'open' | 'closed'>('connecting');
  const [playbackSync, setPlaybackSync] = useState<'waiting' | 'applying' | 'ready' | 'play-required' | 'unavailable'>('waiting');
  const [stale, setStale] = useState(false);
  const [remoteAction, setRemoteAction] = useState<{ action: string; name: string } | null>(null);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [subtitleBusy, setSubtitleBusy] = useState(false);
  const [subtitleItems, setSubtitleItems] = useState<SubtitleItem[]>([]);
  const [subtitleLoading, setSubtitleLoading] = useState(false);
  const [subtitleListError, setSubtitleListError] = useState<string | null>(null);
  const [subtitleReload, setSubtitleReload] = useState(0);
  const [subtitleFailed, setSubtitleFailed] = useState(false);
  const [subtitleRetry, setSubtitleRetry] = useState(0);
  const [subtitleRetryPending, setSubtitleRetryPending] = useState(false);
  const settingsSequenceRef = useRef(0);
  const subtitleSequenceRef = useRef(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const trackRef = useRef<HTMLTrackElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const suppressSyncRef = useRef(false);
  const pendingSyncRef = useRef<WatchRoomView | null>(null);
  const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remoteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSnapshotRef = useRef(0);
  const receivedSnapshotRef = useRef(false);
  const activeRoomRef = useRef(activeRoom);
  activeRoomRef.current = activeRoom;
  const applyRevisionRef = useRef(0);
  const mountedRef = useRef(false);
  const ownerRef = useRef(user.id);
  ownerRef.current = user.id;
  const requestsRef = useRef(new Set<AbortController>());
  const navigationRef = useRef(0);
  const candidateRequestRef = useRef<AbortController | null>(null);
  const candidateSequenceRef = useRef(0);
  const scopeRef = useRef(videoScope);
  scopeRef.current = videoScope;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      applyRevisionRef.current += 1;
      navigationRef.current += 1;
      for (const controller of requestsRef.current) controller.abort();
      requestsRef.current.clear();
      if (remoteTimerRef.current) clearTimeout(remoteTimerRef.current);
    };
  }, [user.id]);

  const requestJson = async (url: string, options: RequestInit = {}) => {
    if (!mountedRef.current || ownerRef.current !== user.id) throw new DOMException('Aborted', 'AbortError');
    const controller = new AbortController();
    requestsRef.current.add(controller);
    const owner = user.id;
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      const data = await response.json();
      if (controller.signal.aborted || !mountedRef.current || ownerRef.current !== owner) throw new DOMException('Aborted', 'AbortError');
      if (!response.ok) throw new Error(apiMessage(data) || msg('watchparty.text_501dead8fc'));
      return data;
    } finally { requestsRef.current.delete(controller); }
  };

  const showRoomInAddress = (code: string) => {
    const path = `/watch/${encodeURIComponent(code)}`;
    if (window.location.pathname !== path) {
      window.history.pushState({ openServiceTab: 'watch' }, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  };

  const navigationCurrent = (generation: number) => mountedRef.current && ownerRef.current === user.id && navigationRef.current === generation;
  const beginNavigation = () => {
    const generation = ++navigationRef.current;
    setCreating(false);
    setJoining(false);
    setSwitching(false);
    setShowSwitchModal(false);
    return generation;
  };
  const clearRoom = () => {
    beginNavigation();
    activeRoomRef.current = null;
    pendingSyncRef.current = null;
    setActiveRoom(null);
  };

  const applyPlaybackState = (room: WatchRoomView, force = false) => {
    const revision = ++applyRevisionRef.current;
    const video = videoRef.current;
    if (!video || video.readyState < 1) {
      pendingSyncRef.current = room;
      setPlaybackSync('waiting');
      return;
    }
    pendingSyncRef.current = null;
    setPlaybackSync('applying');
    suppressSyncRef.current = true;
    if (suppressTimerRef.current) clearTimeout(suppressTimerRef.current);
    const elapsed = room.is_playing ? Math.max(0, Date.now() / 1000 - room.updated_at) * room.playback_rate : 0;
    const time = room.current_time_sec + Math.min(elapsed, 3);
    try {
      if (Math.abs(video.currentTime - time) > (force ? 0.01 : 1.5)) video.currentTime = time;
      video.playbackRate = room.playback_rate;
      if (room.is_playing && video.paused) {
        void video.play().then(() => {
          if (mountedRef.current && revision === applyRevisionRef.current) setPlaybackSync('ready');
        }).catch((error: Error) => {
          if (mountedRef.current && revision === applyRevisionRef.current) setPlaybackSync(error.name === 'NotAllowedError' ? 'play-required' : 'unavailable');
        });
      } else {
        if (!room.is_playing && !video.paused) video.pause();
        setPlaybackSync('ready');
      }
    } catch { setPlaybackSync('unavailable'); }
    suppressTimerRef.current = setTimeout(() => { suppressSyncRef.current = false; }, 500);
  };

  const loadRooms = async () => {
    try {
      setRooms(await requestJson('/api/watch/rooms'));
    } catch {}
  };

  const loadCandidateVideos = async (scope: 'personal' | 'public') => {
    candidateRequestRef.current?.abort();
    const controller = new AbortController();
    candidateRequestRef.current = controller;
    const sequence = ++candidateSequenceRef.current;
    requestsRef.current.add(controller);
    const owner = user.id;
    try {
      const [rootRes, dlRes] = await Promise.all([
        fetch(`/api/drive/files?scope=${scope}&path=`, { signal: controller.signal }),
        scope === 'personal'
          ? fetch(`/api/drive/files?scope=personal&path=downloads`, { signal: controller.signal })
          : Promise.resolve(null),
      ]);
      let items: FileItem[] = [];
      if (rootRes.ok) {
        const d = await rootRes.json();
        items = items.concat(d.items || []);
      }
      if (dlRes && dlRes.ok) {
        const d2 = await dlRes.json();
        items = items.concat(d2.items || []);
      }
      const vids = items.filter(
        (i) => !i.is_dir && /\.(mp4|webm|mkv|mov|m4v|avi)$/i.test(i.name)
      );
      if (controller.signal.aborted || !mountedRef.current || ownerRef.current !== owner || scopeRef.current !== scope || sequence !== candidateSequenceRef.current) return;
      setDriveVideos(vids);
    } catch {} finally {
      requestsRef.current.delete(controller);
      if (candidateRequestRef.current === controller) candidateRequestRef.current = null;
    }
  };

  useEffect(() => {
    if (preselectedVideo) {
      setSourceType('drive');
      setVideoScope(preselectedVideo.scope);
      setVideoPathOrUrl(preselectedVideo.path);
    }
  }, [preselectedVideo]);

  useEffect(() => {
    loadRooms();
    loadCandidateVideos(videoScope);
  }, [videoScope, user.id]);

  useEffect(() => {
    if (initialRoomCode) {
      void handleJoinRoom(`${window.location.origin}/watch/${encodeURIComponent(initialRoomCode)}${window.location.hash}`);
    } else {
      clearRoom();
    }
  }, [initialRoomCode]);

  useEffect(() => {
    if (!activeRoom) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/api/watch/ws/${encodeURIComponent(
      activeRoom.room_code
    )}`;

    const media = videoRef.current;
    if (media && media.getAttribute('src') !== activeRoom.stream_url) media.src = activeRoom.stream_url;
    const code = activeRoom.room_code;
    const owner = user.id;
    let disposed = false;
    let socket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    let preflightController: AbortController | null = null;
    const alive = () => !disposed && mountedRef.current && ownerRef.current === owner;
    setConnection('connecting');
    setPlaybackSync('waiting');
    setRemoteAction(null);
    if (remoteTimerRef.current) clearTimeout(remoteTimerRef.current);
    setStale(false);
    lastSnapshotRef.current = Date.now();
    receivedSnapshotRef.current = false;
    const schedule = () => {
      if (!alive() || retryTimer) return;
      wsRef.current = null;
      receivedSnapshotRef.current = false;
      pendingSyncRef.current = null;
      applyRevisionRef.current += 1;
      suppressSyncRef.current = true;
      setConnection('reconnecting');
      retryTimer = setTimeout(() => { retryTimer = null; void connect(true); }, reconnectDelay(attempts++));
    };
    const connect = async (preflight: boolean) => {
      if (!alive()) return;
      if (preflight) {
        const controller = new AbortController();
        preflightController = controller;
        requestsRef.current.add(controller);
        try {
          const response = await fetch(`/api/watch/rooms/${encodeURIComponent(code)}`, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
          });
          if (!alive() || controller.signal.aborted) return;
          if ([401, 403, 404].includes(response.status)) {
            const data = await response.json().catch(() => ({}));
            if (!alive()) return;
            disposed = true;
            setConnection('closed');
            clearRoom();
            notify('err', apiMessage(data) || msg('watchparty.text_501dead8fc'));
            return;
          }
          if (!response.ok) { schedule(); return; }
        } catch { if (alive() && !controller.signal.aborted) schedule(); return; }
        finally {
          requestsRef.current.delete(controller);
          if (preflightController === controller) preflightController = null;
        }
      }
      if (!alive()) return;
      let ws: WebSocket;
      try { ws = new WebSocket(wsUrl); } catch { schedule(); return; }
      socket = ws;
      wsRef.current = ws;
      receivedSnapshotRef.current = false;
      lastSnapshotRef.current = Date.now();
      const current = () => alive() && wsRef.current === ws && activeRoomRef.current?.room_code === code;
      ws.onopen = () => { if (current()) setConnection('open'); };
      ws.onerror = () => { if (current()) { try { ws.close(); } finally { schedule(); } } };
      ws.onclose = () => { if (current()) schedule(); };
      ws.onmessage = (ev) => {
        if (!current()) return;
        try {
          const data = JSON.parse(ev.data);
          if (data.type === 'room_closed') {
            disposed = true;
            setConnection('closed');
            clearRoom();
            void loadRooms();
            notify('err', msg('watchparty.text_9803f8baad'));
            return;
          }
          if (data.type === 'room_error') {
            notify('err', apiMessage(data) || msg('watchparty.roomOperationFailed'));
            if (!data.room && activeRoomRef.current) applyPlaybackState(activeRoomRef.current, true);
          }
          if (data.room?.room_code !== code) return;
          const rm: WatchRoomView = data.room;
          const previous = activeRoomRef.current;
          if ((rm.media_revision ?? 1) < (previous?.media_revision ?? 1)) return;
          const sourceChanged = (previous?.media_revision ?? 1) !== (rm.media_revision ?? 1)
            || previous?.stream_url !== rm.stream_url || videoRef.current?.getAttribute('src') !== rm.stream_url;
          activeRoomRef.current = rm;
          lastSnapshotRef.current = Date.now();
          receivedSnapshotRef.current = true;
          attempts = 0;
          setStale(false);
          setActiveRoom((old) => ({ ...rm, invite_url: old?.invite_url }));
          if (data.type === 'room_event' && data.sender && data.sender !== user.email
            && ['play', 'pause', 'seek', 'rate', 'switch_video'].includes(data.action)) {
            setRemoteAction({ action: data.action, name: data.sender.split('@')[0] });
            if (remoteTimerRef.current) clearTimeout(remoteTimerRef.current);
            remoteTimerRef.current = setTimeout(() => setRemoteAction(null), 3500);
          }
          if (sourceChanged) {
            applyRevisionRef.current += 1;
            pendingSyncRef.current = rm;
            suppressSyncRef.current = true;
            setPlaybackSync('waiting');
          } else {
            applyPlaybackState(rm, data.type === 'room_error');
          }
        } catch {}
      };
    };
    void connect(false);
    const freshness = setInterval(() => {
      if (alive() && wsRef.current && Date.now() - lastSnapshotRef.current > 25000) {
        setStale(true);
        const expired = wsRef.current;
        schedule();
        expired.close();
      }
    }, 1000);

    return () => {
      disposed = true;
      preflightController?.abort();
      receivedSnapshotRef.current = false;
      if (retryTimer) clearTimeout(retryTimer);
      clearInterval(freshness);
      applyRevisionRef.current += 1;
      suppressSyncRef.current = true;
      if (media) {
        media.pause();
        media.removeAttribute('src');
        media.load();
      }
      socket?.close();
      if (wsRef.current === socket) wsRef.current = null;
      if (suppressTimerRef.current) clearTimeout(suppressTimerRef.current);
    };
  }, [activeRoom?.room_code, user.id]);

  const live = connection === 'open' && receivedSnapshotRef.current && !stale;
  const canControl = live && Boolean(activeRoom && (!activeRoom.host_only || activeRoom.host_email === user.email));
  const liveNow = () => wsRef.current?.readyState === WebSocket.OPEN && receivedSnapshotRef.current;
  const canControlNow = () => liveNow() && Boolean(activeRoomRef.current && (!activeRoomRef.current.host_only || activeRoomRef.current.host_email === user.email));
  const subtitleSrc = activeRoom?.video_source_type === 'drive' && activeRoom.subtitle_path && activeRoom.subtitle_url
    ? activeRoom.subtitle_url + (subtitleRetry ? `${activeRoom.subtitle_url.includes('?') ? '&' : '?'}retry=${subtitleRetry}` : '') : null;
  const subtitleSrcRef = useRef(subtitleSrc);
  subtitleSrcRef.current = subtitleSrc;

  useEffect(() => {
    if (!activeRoom || !live || activeRoom.video_source_type !== 'drive') {
      setSubtitleLoading(false);
      return;
    }
    const controller = new AbortController();
    requestsRef.current.add(controller);
    const code = activeRoom.room_code;
    const revision = activeRoom.media_revision ?? 1;
    const owner = user.id;
    setSubtitleItems([]);
    setSubtitleListError(null);
    setSubtitleLoading(true);
    void (async () => {
      try {
        const response = await fetch(`/api/watch/rooms/${encodeURIComponent(code)}/subtitles`, { signal: controller.signal });
        const data = await response.json();
        if (controller.signal.aborted || !mountedRef.current || ownerRef.current !== owner
          || activeRoomRef.current?.room_code !== code || (activeRoomRef.current.media_revision ?? 1) !== revision) return;
        if (!response.ok) throw new Error(apiMessage(data) || msg('watchparty.subtitleListFailed'));
        if (data.media_revision !== revision) throw new Error(msg('watchparty.subtitleChanged'));
        setSubtitleItems(data.items);
      } catch (error: any) {
        if (!controller.signal.aborted && mountedRef.current && ownerRef.current === owner) setSubtitleListError(error.message || msg('watchparty.subtitleListFailed'));
      } finally {
        requestsRef.current.delete(controller);
        if (!controller.signal.aborted && mountedRef.current && ownerRef.current === owner) setSubtitleLoading(false);
      }
    })();
    return () => { controller.abort(); requestsRef.current.delete(controller); };
  }, [activeRoom?.room_code, activeRoom?.media_revision, activeRoom?.video_source_type, live, subtitleReload, user.id]);

  useEffect(() => { setSubtitleFailed(false); setSubtitleRetry(0); setSubtitleRetryPending(false); }, [activeRoom?.room_code, activeRoom?.media_revision, activeRoom?.subtitle_url]);
  useEffect(() => {
    const track = trackRef.current;
    if (!track || !subtitleSrc) return;
    const owner = user.id;
    const current = () => mountedRef.current && ownerRef.current === owner && trackRef.current === track && subtitleSrcRef.current === subtitleSrc;
    const loaded = () => {
      if (!current()) return;
      clearTimeout(timeout);
      track.track.mode = 'showing';
      setSubtitleFailed(false);
      setSubtitleRetryPending(false);
    };
    const failed = () => {
      if (!current()) return;
      clearTimeout(timeout);
      setSubtitleFailed(true);
      setSubtitleRetryPending(false);
    };
    // Track load/error do not bubble, so observe the current native node directly.
    const timeout = setTimeout(failed, 10000);
    track.addEventListener('load', loaded);
    track.addEventListener('error', failed);
    if (track.readyState === 2) loaded();
    else if (track.readyState === 3) failed();
    return () => {
      clearTimeout(timeout);
      track.removeEventListener('load', loaded);
      track.removeEventListener('error', failed);
    };
  }, [subtitleSrc, user.id]);
  useEffect(() => {
    settingsSequenceRef.current += 1;
    subtitleSequenceRef.current += 1;
    setSettingsBusy(false);
    setSubtitleBusy(false);
    setSubtitleItems([]);
    setSubtitleListError(null);
  }, [activeRoom?.room_code]);

  const setHostOnly = async () => {
    const room = activeRoomRef.current;
    if (!room || !liveNow() || room.host_email !== user.email || settingsBusy) return;
    const sequence = ++settingsSequenceRef.current;
    const generation = navigationRef.current;
    setSettingsBusy(true);
    try {
      await requestJson(`/api/watch/rooms/${encodeURIComponent(room.room_code)}/settings`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host_only: !room.host_only }),
      });
    } catch (error: any) {
      if (error.name !== 'AbortError' && navigationCurrent(generation) && activeRoomRef.current?.room_code === room.room_code) notify('err', error.message || msg('watchparty.roomOperationFailed'));
    } finally { if (mountedRef.current && sequence === settingsSequenceRef.current) setSettingsBusy(false); }
  };

  const selectSubtitle = async (path: string) => {
    const room = activeRoomRef.current;
    if (!room || !canControlNow() || subtitleBusy || room.video_source_type !== 'drive') return;
    const sequence = ++subtitleSequenceRef.current;
    const generation = navigationRef.current;
    setSubtitleBusy(true);
    try {
      await requestJson(`/api/watch/rooms/${encodeURIComponent(room.room_code)}/subtitles`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ media_revision: room.media_revision ?? 1, path: path || null }),
      });
    } catch (error: any) {
      if (error.name !== 'AbortError' && navigationCurrent(generation) && activeRoomRef.current?.room_code === room.room_code) notify('err', error.message || msg('watchparty.roomOperationFailed'));
    } finally { if (mountedRef.current && sequence === subtitleSequenceRef.current) setSubtitleBusy(false); }
  };

  const sendWatchEvent = (
    action: 'play' | 'pause' | 'seek' | 'rate' | 'chat',
    extra?: any
  ) => {
    const room = activeRoomRef.current;
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN || !receivedSnapshotRef.current) return;
    if (action !== 'chat' && room?.host_only && room.host_email !== user.email) {
      applyPlaybackState(room, true);
      return;
    }
    const v = videoRef.current;
    wsRef.current.send(
      JSON.stringify({
        action,
        current_time_sec: v ? v.currentTime : 0,
        playback_rate: v ? v.playbackRate : 1,
        ...extra,
      })
    );
  };

  const handlePlayerAction = (action: 'play' | 'pause' | 'seek' | 'rate') => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN || !receivedSnapshotRef.current || pendingSyncRef.current) return;
    const room = activeRoomRef.current;
    if (room?.host_only && room.host_email !== user.email) {
      applyPlaybackState(room, true);
    } else if (!suppressSyncRef.current) sendWatchEvent(action);
  };

  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    const selectedSource = sourceType === 'url' ? videoUrl : videoPathOrUrl;
    if (!selectedSource.trim()) {
      notify('err', msg("watchparty.text_bb54c18f2d"));
      return;
    }
    const generation = beginNavigation();
    setCreating(true);
    try {
    const data = await requestJson('/api/watch/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title,
        video_source_type: sourceType,
        video_scope: videoScope,
        video_path_or_url: selectedSource.trim(),
      }),
    });
      if (!navigationCurrent(generation)) return;
      pendingSyncRef.current = data;
      activeRoomRef.current = data;
      setActiveRoom(data);
      showRoomInAddress(data.room_code);
      loadRooms();
      notify('ok', msg("watchparty.text_98da34906c", { p0: data.room_code }));
    } catch (error: any) {
      if (error.name !== 'AbortError' && navigationCurrent(generation)) notify('err', error.message || msg('watchparty.text_fd83eda79d'));
    } finally { if (navigationCurrent(generation)) setCreating(false); }
  };

  const chooseScope = (scope: 'personal' | 'public') => {
    if (scope === videoScope) return;
    candidateRequestRef.current?.abort();
    candidateSequenceRef.current += 1;
    setDriveVideos([]);
    setVideoPathOrUrl('');
    setSwitchPath('');
    setVideoScope(scope);
  };
  const candidatesWith = (selected: string) => {
    const safe = selected && !/[\\:\0]/.test(selected) && selected.split('/').every((part) => part && part !== '.' && part !== '..');
    return safe && !driveVideos.some((item) => item.rel_path === selected)
      ? [...driveVideos, { name: selected.split('/').pop()!, rel_path: selected, is_dir: false, size: 0, modified_at: 0 }]
      : driveVideos;
  };
  const createCandidates = candidatesWith(videoPathOrUrl);
  const switchCandidates = candidatesWith(switchPath);

  const handleSwitchVideo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRoom || !switchPath.trim() || switching || !canControlNow() || activeRoomRef.current?.room_code !== activeRoom.room_code) return;
    const isUrl = switchPath.startsWith('http://') || switchPath.startsWith('https://');
    const generation = navigationRef.current;
    const code = activeRoom.room_code;
    setSwitching(true);
    try {
    await requestJson(`/api/watch/rooms/${activeRoom.room_code}/video`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        video_source_type: isUrl ? 'url' : 'drive',
        video_scope: videoScope,
        video_path_or_url: switchPath.trim(),
      }),
    });
      if (!navigationCurrent(generation) || activeRoomRef.current?.room_code !== code) return;
      setShowSwitchModal(false);
      notify('ok', msg("watchparty.text_eb293c1423"));
    } catch (error: any) {
      if (error.name !== 'AbortError' && navigationCurrent(generation) && activeRoomRef.current?.room_code === code) notify('err', error.message || msg('watchparty.text_d08fd4224a'));
    } finally { if (navigationCurrent(generation)) setSwitching(false); }
  };

  const handleJoinRoom = async (codeRaw: string) => {
    const parsed = parseRoomEntry(codeRaw, window.location.origin);
    if (!parsed) { notify('err', msg('watchparty.joinInvalid')); return; }
    const generation = beginNavigation();
    setJoining(true);
    const { code, inviteToken } = parsed;
    try {
      const data = inviteToken
        ? await requestJson(`/api/watch/rooms/${encodeURIComponent(code)}/join`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ invite_token: inviteToken }),
          })
        : await requestJson(`/api/watch/rooms/${encodeURIComponent(code)}`);
      if (!navigationCurrent(generation)) return;
      if (inviteToken && parseRoomEntry(window.location.href, window.location.origin)?.code === code) {
        window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
      }
      if (activeRoomRef.current?.room_code !== code || !receivedSnapshotRef.current) {
        activeRoomRef.current = data;
        setActiveRoom(data);
        pendingSyncRef.current = data;
      }
      showRoomInAddress(code);
      loadRooms();
    } catch (error) {
      if (navigationCurrent(generation) && !(error instanceof Error && error.name === 'AbortError')) notify('err', error instanceof Error ? error.message : msg("watchparty.text_501dead8fc"));
    } finally {
      if (navigationCurrent(generation)) setJoining(false);
    }
  };

  if (activeRoom) {
    const shareUrl = activeRoom.invite_url ? `${window.location.origin}${activeRoom.invite_url}` : '';
    const syncState = connection === 'closed' ? 'closed' : connection === 'reconnecting' ? 'reconnecting' : connection === 'connecting' ? 'connecting' : stale ? 'stale' : !receivedSnapshotRef.current ? 'waiting' : playbackSync;
    const syncLabel = syncState === 'closed' ? tr('watchparty.syncDisconnected') : syncState === 'connecting' ? tr('watchparty.syncConnecting')
      : syncState === 'reconnecting' ? tr('watchparty.reconnecting')
      : syncState === 'stale' ? tr('watchparty.syncStale') : syncState === 'waiting' ? tr('watchparty.syncWaiting')
      : syncState === 'play-required' ? tr('watchparty.syncPlayRequired') : syncState === 'unavailable' ? tr('watchparty.syncUnavailable')
      : syncState === 'applying' ? tr('watchparty.syncApplying') : tr('watchparty.syncConnected');
    const remoteText = remoteAction?.action === 'play' ? tr('watchparty.remotePlay', { name: remoteAction.name })
      : remoteAction?.action === 'pause' ? tr('watchparty.remotePause', { name: remoteAction.name })
      : remoteAction?.action === 'seek' ? tr('watchparty.remoteSeek', { name: remoteAction.name })
      : remoteAction?.action === 'rate' ? tr('watchparty.remoteRate', { name: remoteAction.name })
      : remoteAction ? tr('watchparty.remoteVideo', { name: remoteAction.name }) : null;
    return (
      <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-5">
        {/* 房间顶栏 */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E1E3E1] pb-4">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="px-3 py-1 rounded-full bg-[#D3E3FD] text-[#041E49] font-mono-google font-bold text-xs">{tr("watchparty.text_e79e3b2654")}{' '}{activeRoom.room_code}
              </span>
              <h2 className="text-base font-medium text-[#1F1F1F]">{activeRoom.title}</h2>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <RoomMembers members={activeRoom.members} host={activeRoom.host_email} />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {activeRoom.host_email === user.email
              ? <button type="button" role="switch" aria-checked={Boolean(activeRoom.host_only)} disabled={!live || settingsBusy} onClick={() => { void setHostOnly(); }}
                  className="inline-flex items-center gap-2 rounded-full bg-[#F0F4F9] px-3.5 py-2 text-xs text-[#444746] disabled:opacity-40">
                  <span className={`relative h-4 w-7 rounded-full ${activeRoom.host_only ? 'bg-[#0B57D0]' : 'bg-[#747775]'}`}><span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all ${activeRoom.host_only ? 'left-3.5' : 'left-0.5'}`} /></span>
                  {tr(activeRoom.host_only ? 'watchparty.hostOnlyControl' : 'watchparty.sharedControl')}
                </button>
              : <span className="rounded-full bg-[#F0F4F9] px-3 py-2 text-xs text-[#5F6368]">{tr(activeRoom.host_only ? 'watchparty.hostOnlyControl' : 'watchparty.sharedControl')}</span>}
            <button
              disabled={!canControl}
              onClick={() => setShowSwitchModal(true)}
              className="px-3.5 py-2 rounded-full bg-[#F0F4F9] hover:bg-[#E9EEF6] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5 text-[#0B57D0]" />{tr("watchparty.text_dc2daf25de")}</button>

            <button
              onClick={async () => {
                const generation = navigationRef.current;
                const copied = await copyText(activeRoom.room_code);
                if (!navigationCurrent(generation)) return;
                setCopiedCode(copied);
                setTimeout(() => { if (navigationCurrent(generation)) setCopiedCode(false); }, 2000);
              }}
              className="px-3.5 py-2 rounded-full bg-[#F0F4F9] hover:bg-[#E9EEF6] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              {copiedCode ? (
                <Check className="w-3.5 h-3.5 text-[#137333]" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              {copiedCode ? tr("watchparty.text_8f6f8d979c") : tr("watchparty.text_ff5f1a2573")}
            </button>

            {shareUrl && <button
              onClick={async () => {
                const generation = navigationRef.current;
                const copied = await copyText(shareUrl);
                if (!navigationCurrent(generation)) return;
                setCopiedLink(copied);
                setTimeout(() => { if (navigationCurrent(generation)) setCopiedLink(false); }, 2000);
              }}
              className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              {copiedLink ? <Check className="w-3.5 h-3.5" /> : <Share2 className="w-3.5 h-3.5" />}
              {copiedLink ? tr("watchparty.text_6ce7dfa5ec") : tr("watchparty.text_16b16e2e3c")}
            </button>}

            <button
              onClick={() => {
                clearRoom();
                window.history.pushState({ openServiceTab: 'watch' }, '', '/');
                window.dispatchEvent(new PopStateEvent('popstate'));
                loadRooms();
              }}
              className="px-3.5 py-2 rounded-full bg-[#FCE8E6] text-[#B3261E] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />{tr("watchparty.text_7345ed45ce")}</button>
          </div>
        </div>

        {/* 播放器 + 聊天栏 */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 space-y-3">
            <div className="bg-black rounded-2xl overflow-hidden aspect-video flex items-center justify-center">
              <video
                data-testid="watch-video"
                ref={videoRef}
                src={activeRoom.stream_url}
                controls
                className="w-full h-full"
                onLoadedMetadata={() => {
                  const pending = pendingSyncRef.current;
                  if (pending) { pendingSyncRef.current = null; applyPlaybackState(pending); }
                }}
                onPlay={() => {
                  setPlaybackSync('ready');
                  handlePlayerAction('play');
                }}
                onError={() => setPlaybackSync('unavailable')}
                onWaiting={() => setPlaybackSync((old) => old === 'play-required' ? old : 'waiting')}
                onCanPlay={() => {
                  if (pendingSyncRef.current) applyPlaybackState(pendingSyncRef.current);
                  else setPlaybackSync((old) => old === 'play-required' || old === 'unavailable' ? old : 'ready');
                }}
                onPause={() => {
                  handlePlayerAction('pause');
                }}
                onSeeked={() => {
                  handlePlayerAction('seek');
                }}
                onRateChange={() => {
                  handlePlayerAction('rate');
                }}
              >
                {subtitleSrc && <track ref={trackRef} key={`${activeRoom.room_code}:${activeRoom.media_revision}:${subtitleSrc}`} kind="subtitles" srcLang="und"
                  label={activeRoom.subtitle_path?.split('/').pop()} src={subtitleSrc} default />}
              </video>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#444746] bg-[#F8FAFD] px-4 py-2.5 rounded-xl border border-[#E1E3E1]">
              <span role="status" data-testid="watch-sync-status" data-sync-state={syncState} className="inline-flex items-center gap-2">
                <span className={`h-2 w-2 rounded-full ${syncState === 'ready' ? 'bg-[#34A853]' : syncState === 'closed' || syncState === 'unavailable' ? 'bg-[#EA4335]' : 'bg-[#F9AB00]'}`} />{syncLabel}
              </span>
              {syncState === 'play-required' && <button type="button" onClick={() => applyPlaybackState(activeRoom)} className="font-medium text-[#0B57D0]">{tr('watchparty.playVideo')}</button>}
              <button
                type="button" disabled={!canControl || playbackSync === 'waiting' || playbackSync === 'unavailable'} title={tr('watchparty.alignToMeHint')}
                onClick={() => sendWatchEvent('seek')}
                className="text-[#0B57D0] font-medium hover:underline disabled:opacity-40"
              >{tr('watchparty.alignToMe')}</button>
            </div>
            {activeRoom.video_source_type === 'drive' && <div className="flex flex-wrap items-center gap-2 px-1 text-xs text-[#5F6368]">
              <label className="flex min-w-0 items-center gap-2">{tr('watchparty.subtitleLabel')}
                <Select aria-label={tr('watchparty.subtitleLabel')} data-testid="watch-subtitle-select" value={activeRoom.subtitle_path || ''}
                  disabled={!canControl || subtitleBusy || subtitleLoading} onChange={(event) => { void selectSubtitle(event.target.value); }}
                  className="min-w-0 max-w-64 rounded-full border border-[#DADCE0] bg-white px-3 py-2 text-[#444746] disabled:opacity-40">
                  <option value="">{tr('watchparty.subtitleOff')}</option>
                  {activeRoom.subtitle_path && !subtitleItems.some((item) => item.rel_path === activeRoom.subtitle_path)
                    && <option value={activeRoom.subtitle_path}>{activeRoom.subtitle_path.split('/').pop()}</option>}
                  {subtitleItems.map((item) => <option key={item.rel_path} value={item.rel_path}>{item.name}</option>)}
                </Select>
              </label>
              {subtitleLoading ? <span role="status">{tr('watchparty.subtitleLoading')}</span>
                : subtitleListError ? <span role="alert">{displayMessage(subtitleListError)} <button type="button" disabled={!live} onClick={() => setSubtitleReload((value) => value + 1)} className="text-[#0B57D0]">{tr('common.retry')}</button></span>
                : !subtitleItems.length && <span>{tr('watchparty.subtitleEmpty')}</span>}
              {subtitleFailed && <span role="alert" data-testid="watch-subtitle-error">{tr('watchparty.subtitleLoadFailed')} <button type="button" disabled={!live || subtitleRetryPending} onClick={() => { setSubtitleRetryPending(true); setSubtitleRetry((value) => value + 1); }} className="text-[#0B57D0]">{tr(subtitleRetryPending ? 'watchparty.subtitleLoading' : 'common.retry')}</button></span>}
            </div>}
            {remoteText && <p role="status" data-testid="watch-remote-action" className="px-1 text-xs text-[#5F6368]">{remoteText}</p>}
          </div>

          {/* 聊天面板 */}
          <div className="bg-[#F8FAFD] rounded-2xl border border-[#E1E3E1] p-4 flex flex-col h-[430px]">
            <div className="text-xs font-medium text-[#1F1F1F] pb-3 border-b border-[#E1E3E1] flex items-center justify-between">
              <span>{tr("watchparty.text_1b33f1ce29")}</span>
              <span className="text-[#0B57D0]">{activeRoom.members.length}{' '}{tr("watchparty.text_2b1960b298")}</span>
            </div>

            <div className="flex-1 overflow-y-auto py-3 space-y-2.5 text-xs">
              {activeRoom.recent_chats.map((c, idx) => (
                <div key={idx} className="bg-white rounded-xl p-2.5 border border-[#E1E3E1]">
                  <div className="flex items-center justify-between text-[11px] text-[#747775]">
                    <span className="font-medium text-[#0B57D0]">{c.text_code ? tr('common.system') : c.sender}</span>
                    <span>{new Date(c.timestamp * 1000).toLocaleTimeString(getLocale())}</span>
                  </div>
                  <div className="text-[#1F1F1F] mt-1 break-words">{c.text_code ? displayMessage(apiMessage(c, 'text')) : c.text}</div>
                </div>
              ))}
            </div>

            <div className="flex items-center gap-1.5 pb-2">
              {['👍', '😂', '🔥', tr("watchparty.text_a1bf33b90a")].map((quick) => (
                <button
                  key={quick}
                  type="button"
                  disabled={!live}
                  onClick={() => sendWatchEvent('chat', { text: quick })}
                  className="px-2.5 py-1 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#E9EEF6] text-[11px] cursor-pointer"
                >
                  {quick}
                </button>
              ))}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!chatInput.trim() || !liveNow()) return;
                sendWatchEvent('chat', { text: chatInput.trim() });
                setChatInput('');
              }}
              className="flex gap-2"
            >
              <input
                type="text"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder={tr("watchparty.text_a7ccfe1279")}
                className="flex-1 px-3.5 py-2 rounded-full bg-white border border-[#E1E3E1] text-xs outline-none focus:border-[#0B57D0]"
              />
              <button
                type="submit"
                disabled={!live}
                className="p-2 rounded-full bg-[#0B57D0] text-white cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
              </button>
            </form>
          </div>
        </div>

        {/* 房间内切换视频弹窗 */}
        {showSwitchModal && (
          <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
            <form
              onSubmit={handleSwitchVideo}
              className="bg-white rounded-3xl p-6 w-full max-w-md space-y-4 shadow-lg"
            >
              <h3 className="text-base font-medium text-[#1F1F1F]">{tr("watchparty.text_fa4785ef31")}</h3>
              {driveVideos.length > 0 && (
                <div>
                  <label className="block text-xs text-[#444746] mb-1">{tr("watchparty.text_eead5babc7")}</label>
                  <Select aria-label={tr('watchparty.text_eead5babc7')}
                    value={switchCandidates.some((item) => item.rel_path === switchPath) ? switchPath : ''}
                    onChange={(e) => setSwitchPath(e.target.value)}
                    className="w-full px-3.5 py-2 rounded-xl border border-[#E1E3E1] text-xs"
                  >
                    <option value="" disabled>{tr('watchparty.text_eead5babc7')}</option>
                    {switchCandidates.map((v) => (
                      <option key={v.rel_path} value={v.rel_path}>
                        {v.rel_path}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
              <div>
                <label className="block text-xs text-[#444746] mb-1">{tr("watchparty.text_ef2c5a3f5c")}</label>
                <input
                  type="text"
                  value={switchPath}
                  onChange={(e) => setSwitchPath(e.target.value)}
                  placeholder={tr("watchparty.text_93b779a417")}
                  className="w-full px-3.5 py-2 rounded-xl border border-[#E1E3E1] text-xs"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowSwitchModal(false)}
                  className="px-4 py-2 rounded-full text-xs text-[#444746] hover:bg-[#F0F4F9] cursor-pointer"
                >{tr("watchparty.text_2cd0f3be87")}</button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
                  disabled={switching || !canControl}
                >{switching ? tr('watchparty.switching') : tr("watchparty.text_8d56750262")}</button>
              </div>
            </form>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* 顶部输入房间号加入 */}
      <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-medium text-[#1F1F1F] flex items-center gap-2">
            <Tv className="w-5 h-5 text-[#0B57D0]" />{tr('watchparty.joinTitle')}</h2>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleJoinRoom(joinCodeInput);
          }}
          className="flex min-w-0 flex-1 items-center gap-2 md:max-w-xl"
        >
          <input
            type="text"
            value={joinCodeInput}
            disabled={joining} aria-label={tr('watchparty.joinPlaceholder')} data-testid="watch-join-entry"
            onChange={(e) => setJoinCodeInput(e.target.value)}
            placeholder={tr('watchparty.joinPlaceholder')}
            className="min-w-0 flex-1 px-4 py-2.5 rounded-full border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm"
          />
          <button
            type="submit"
            disabled={joining}
            className="px-5 py-2.5 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white text-xs font-medium cursor-pointer"
          >{joining ? tr('watchparty.joining') : tr('watchparty.joinButton')}</button>
        </form>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* 创建新房间 */}
        <form
          onSubmit={handleCreateRoom}
          className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4"
        >
          <h3 className="text-base font-medium text-[#1F1F1F] flex items-center gap-2">
            <Plus className="w-4 h-4 text-[#0B57D0]" />{tr("watchparty.text_294e868dd0")}</h3>

          <div>
            <label className="block text-xs font-medium text-[#444746] mb-1">{tr("watchparty.text_723034bec9")}</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={tr("watchparty.text_45836813e1")}
              className="w-full px-4 py-2.5 rounded-xl border border-[#E1E3E1] text-sm outline-none focus:border-[#0B57D0]"
            />
          </div>

          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setSourceType('drive')}
              className={`flex-1 py-2 rounded-xl text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer ${
                sourceType === 'drive'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'bg-[#F0F4F9] text-[#444746]'
              }`}
            >
              <Film className="w-3.5 h-3.5" />{tr("watchparty.text_1f5d34d568")}</button>
            <button
              type="button"
              onClick={() => setSourceType('url')}
              className={`flex-1 py-2 rounded-xl text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer ${
                sourceType === 'url'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'bg-[#F0F4F9] text-[#444746]'
              }`}
            >
              <LinkIcon className="w-3.5 h-3.5" />{tr("watchparty.text_794c96c4fb")}</button>
          </div>

          {sourceType === 'drive' ? (
            <div className="space-y-3">
              <div className="flex gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => chooseScope('personal')} data-watch-scope="personal"
                  className={`px-3 py-1 rounded-full cursor-pointer ${
                    videoScope === 'personal' ? 'bg-[#0B57D0] text-white' : 'bg-[#F0F4F9]'
                  }`}
                >{tr("watchparty.text_b11bacbb92")}</button>
                <button
                  type="button"
                  onClick={() => chooseScope('public')} data-watch-scope="public"
                  className={`px-3 py-1 rounded-full cursor-pointer ${
                    videoScope === 'public' ? 'bg-[#0B57D0] text-white' : 'bg-[#F0F4F9]'
                  }`}
                >{tr("watchparty.text_c52f78bd2c")}</button>
              </div>

              {driveVideos.length > 0 ? (
                <Select aria-label={tr('watchparty.text_eead5babc7')}
                  data-testid="watch-create-source"
                  value={videoPathOrUrl}
                  onChange={(e) => setVideoPathOrUrl(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] text-xs"
                >
                  <option value="" disabled>{tr('watchparty.text_eead5babc7')}</option>
                  {createCandidates.map((v) => (
                    <option key={v.rel_path} value={v.rel_path}>
                      {v.rel_path}
                    </option>
                  ))}
                </Select>
              ) : (
                <input
                  type="text"
                  data-testid="watch-create-source"
                  value={videoPathOrUrl}
                  onChange={(e) => setVideoPathOrUrl(e.target.value)}
                  placeholder={tr("watchparty.text_198a3e686c")}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] text-xs"
                />
              )}
            </div>
          ) : (
            <input
              type="url"
              data-testid="watch-create-source"
              value={videoUrl}
              onChange={(e) => setVideoUrl(e.target.value)}
              placeholder="https://example.com/video.mp4"
              className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] text-xs"
            />
          )}

          <button
            type="submit"
            disabled={creating}
            className="w-full py-3 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white text-xs font-medium cursor-pointer"
          >{creating ? tr('watchparty.creating') : tr("watchparty.text_b41dbc57d7")}</button>
        </form>

        {/* 当前在线房间 */}
        <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
          <h3 className="text-base font-medium text-[#1F1F1F] flex items-center gap-2">
            <Users className="w-4 h-4 text-[#0B57D0]" />{tr('watchparty.invitedRooms')}
          </h3>
          {rooms.length === 0 ? (
            <div className="py-12 text-center text-xs text-[#747775]">{tr("watchparty.text_28dbfbec20")}</div>
          ) : (
            <div className="space-y-3">
              {rooms.map((r) => (
                <div
                  key={r.room_code}
                  className="rounded-2xl border border-[#E1E3E1] bg-[#F8FAFD] p-4 flex items-center justify-between gap-3"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="px-2.5 py-0.5 rounded-full bg-[#D3E3FD] text-[#041E49] font-mono-google font-bold text-xs">
                        #{r.room_code}
                      </span>
                      <span className="font-medium text-sm text-[#1F1F1F]">{r.title}</span>
                    </div>
                    <div className="mt-3"><RoomMembers members={r.members} host={r.host_email} /></div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => { void handleJoinRoom(r.room_code); }}
                      className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" />{tr("watchparty.text_f88182fcd5")}</button>
                    {(r.host_email === user.email || user.role === 'admin') && (
                      <button
                        onClick={async () => {
                          await fetch(`/api/watch/rooms/${r.room_code}`, { method: 'DELETE' });
                          loadRooms();
                        }}
                        className="p-2 rounded-full hover:bg-[#FCE8E6] text-[#B3261E] cursor-pointer"
                        title={tr("watchparty.text_99446221db")}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
