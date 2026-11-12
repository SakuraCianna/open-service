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
} from 'lucide-react';
import { FileItem, SessionUser } from '../types';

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
  recent_chats: { sender: string; text: string; timestamp: number }[];
}

interface Props {
  user: SessionUser;
  initialRoomCode?: string | null;
  notify: (type: 'ok' | 'err', text: string) => void;
}

export const WatchPartyView: React.FC<Props> = ({ user, initialRoomCode, notify }) => {
  const [rooms, setRooms] = useState<WatchRoomView[]>([]);
  const [activeRoom, setActiveRoom] = useState<WatchRoomView | null>(null);
  const [joinCodeInput, setJoinCodeInput] = useState(initialRoomCode || '');

  // 创建房间表单
  const [title, setTitle] = useState('');
  const [sourceType, setSourceType] = useState<'drive' | 'url'>('drive');
  const [videoScope, setVideoScope] = useState<'personal' | 'public'>('personal');
  const [videoPathOrUrl, setVideoPathOrUrl] = useState('');
  const [driveVideos, setDriveVideos] = useState<FileItem[]>([]);

  // 聊天与复制状态
  const [chatInput, setChatInput] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const suppressSyncRef = useRef(false);

  const loadRooms = async () => {
    try {
      const res = await fetch('/api/watch/rooms');
      if (res.ok) {
        setRooms(await res.json());
      }
    } catch {}
  };

  // 加载网盘可选视频文件（含根目录与 downloads 目录）
  const loadCandidateVideos = async (scope: 'personal' | 'public') => {
    try {
      const [rootRes, dlRes] = await Promise.all([
        fetch(`/api/drive/files?scope=${scope}&path=`),
        scope === 'personal' ? fetch(`/api/drive/files?scope=personal&path=downloads`) : Promise.resolve(null),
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
        (i) =>
          !i.is_dir &&
          /\.(mp4|webm|mkv|mov|m4v|avi)$/i.test(i.name)
      );
      setDriveVideos(vids);
      if (vids.length > 0 && !videoPathOrUrl) {
        setVideoPathOrUrl(vids[0].rel_path);
      }
    } catch {}
  };

  useEffect(() => {
    loadRooms();
    loadCandidateVideos(videoScope);
  }, [videoScope]);

  useEffect(() => {
    if (initialRoomCode) {
      handleJoinRoom(initialRoomCode);
    }
  }, [initialRoomCode]);

  // 建立房间 WebSocket 同步连接
  useEffect(() => {
    if (!activeRoom) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/api/watch/ws/${encodeURIComponent(
      activeRoom.room_code
    )}?email=${encodeURIComponent(user.email)}`;

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.room) {
          const rm: WatchRoomView = data.room;
          setActiveRoom(rm);

          const v = videoRef.current;
          if (v && data.sender !== user.email) {
            suppressSyncRef.current = true;
            if (Math.abs(v.currentTime - rm.current_time_sec) > 1.5) {
              v.currentTime = rm.current_time_sec;
            }
            if (v.playbackRate !== rm.playback_rate) {
              v.playbackRate = rm.playback_rate;
            }
            if (rm.is_playing && v.paused) {
              v.play().catch(() => {});
            } else if (!rm.is_playing && !v.paused) {
              v.pause();
            }
            setTimeout(() => {
              suppressSyncRef.current = false;
            }, 250);
          }
        }
      } catch {}
    };

    return () => {
      ws.close();
      wsRef.current = null;
    };
  }, [activeRoom?.room_code]);

  const sendWatchEvent = (action: 'play' | 'pause' | 'seek' | 'rate' | 'chat', extra?: any) => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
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

  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!videoPathOrUrl.trim()) {
      notify('err', '请选择网盘视频或输入视频链接');
      return;
    }
    const res = await fetch('/api/watch/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title,
        video_source_type: sourceType,
        video_scope: videoScope,
        video_path_or_url: videoPathOrUrl.trim(),
      }),
    });
    const data = await res.json();
    if (res.ok) {
      setActiveRoom(data);
      loadRooms();
      notify('ok', `已创建放映室 #${data.room_code}，快复制房间链接发给好友吧！`);
    } else {
      notify('err', data.error || '创建放映室失败');
    }
  };

  const handleJoinRoom = async (codeRaw: string) => {
    const code = codeRaw.trim().toUpperCase();
    if (!code) return;
    const res = await fetch(`/api/watch/rooms/${encodeURIComponent(code)}`);
    const data = await res.json();
    if (res.ok) {
      setActiveRoom(data);
    } else {
      notify('err', data.error || '未找到该房间号');
    }
  };

  if (activeRoom) {
    const shareUrl = `${window.location.origin}/watch/${activeRoom.room_code}`;

    return (
      <div className="bg-white rounded-[28px] border border-[#E1E3E1] p-6 space-y-5">
        {/* 房间顶栏：房间号 + 分享链接 + 退出 */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E1E3E1] pb-4">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="px-3 py-1 rounded-full bg-[#D3E3FD] text-[#041E49] font-mono-google font-bold text-xs">
                房间号: {activeRoom.room_code}
              </span>
              <h2 className="text-base font-semibold text-[#1F1F1F]">{activeRoom.title}</h2>
            </div>
            <p className="text-xs text-[#444746] mt-1">
              房主: {activeRoom.host_email} · 在线好友 ({activeRoom.members.length} 人):{' '}
              {activeRoom.members.join(', ')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => {
                navigator.clipboard.writeText(activeRoom.room_code);
                setCopiedCode(true);
                setTimeout(() => setCopiedCode(false), 2000);
              }}
              className="px-3.5 py-2 rounded-full bg-[#F0F4F9] hover:bg-[#E9EEF6] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              {copiedCode ? <Check className="w-3.5 h-3.5 text-[#137333]" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedCode ? '已复制房间号' : '复制 6 位房间号'}
            </button>

            <button
              onClick={() => {
                navigator.clipboard.writeText(shareUrl);
                setCopiedLink(true);
                setTimeout(() => setCopiedLink(false), 2000);
              }}
              className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              {copiedLink ? <Check className="w-3.5 h-3.5" /> : <Share2 className="w-3.5 h-3.5" />}
              {copiedLink ? '分享链接已复制！' : '复制房间邀请链接'}
            </button>

            <button
              onClick={() => {
                window.history.pushState({}, '', '/');
                setActiveRoom(null);
                loadRooms();
              }}
              className="px-3.5 py-2 rounded-full bg-[#FCE8E6] text-[#B3261E] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              离开房间
            </button>
          </div>
        </div>

        {/* 播放器 + 实时同步聊天栏 */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 space-y-3">
            <div className="bg-black rounded-2xl overflow-hidden aspect-video flex items-center justify-center">
              <video
                ref={videoRef}
                src={activeRoom.stream_url}
                controls
                className="w-full h-full"
                onPlay={() => {
                  if (!suppressSyncRef.current) sendWatchEvent('play');
                }}
                onPause={() => {
                  if (!suppressSyncRef.current) sendWatchEvent('pause');
                }}
                onSeeked={() => {
                  if (!suppressSyncRef.current) sendWatchEvent('seek');
                }}
                onRateChange={() => {
                  if (!suppressSyncRef.current) sendWatchEvent('rate');
                }}
              />
            </div>
            <div className="flex items-center justify-between text-xs text-[#444746] bg-[#F8FAFD] px-4 py-2.5 rounded-xl border border-[#E1E3E1]">
              <span>
                同步状态：任何成员点击播放、暂停或拖动进度条，将通过 WebSocket 自动同步给全员
              </span>
              <button
                onClick={() => sendWatchEvent('seek')}
                className="text-[#0B57D0] font-medium hover:underline cursor-pointer"
              >
                手动对齐全员进度到此时间点
              </button>
            </div>
          </div>

          {/* 右侧聊天与互动面板 */}
          <div className="bg-[#F8FAFD] rounded-2xl border border-[#E1E3E1] p-4 flex flex-col h-[420px]">
            <div className="text-xs font-semibold text-[#1F1F1F] pb-3 border-b border-[#E1E3E1] flex items-center justify-between">
              <span>房间实时互动聊天</span>
              <span className="text-[#0B57D0]">{activeRoom.members.length} 人在线</span>
            </div>

            <div className="flex-1 overflow-y-auto py-3 space-y-2.5 text-xs">
              {activeRoom.recent_chats.map((c, idx) => (
                <div key={idx} className="bg-white rounded-xl p-2.5 border border-[#E1E3E1]">
                  <div className="flex items-center justify-between text-[11px] text-[#747775]">
                    <span className="font-semibold text-[#0B57D0]">{c.sender}</span>
                    <span>{new Date(c.timestamp * 1000).toLocaleTimeString('zh-CN')}</span>
                  </div>
                  <div className="text-[#1F1F1F] mt-1 break-words">{c.text}</div>
                </div>
              ))}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!chatInput.trim()) return;
                sendWatchEvent('chat', { text: chatInput.trim() });
                setChatInput('');
              }}
              className="pt-2 flex gap-2"
            >
              <input
                type="text"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="发消息和好友边看边聊..."
                className="flex-1 px-3.5 py-2 rounded-full bg-white border border-[#E1E3E1] text-xs outline-none focus:border-[#0B57D0]"
              />
              <button
                type="submit"
                className="p-2 rounded-full bg-[#0B57D0] text-white cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
              </button>
            </form>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* 顶部快速输入 6 位房间号加入 */}
      <div className="bg-white rounded-[28px] border border-[#E1E3E1] p-6 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-medium text-[#1F1F1F] flex items-center gap-2">
            <Tv className="w-5 h-5 text-[#0B57D0]" />
            好友一起看同步放映室（Watch Party）
          </h2>
          <p className="text-xs text-[#444746] mt-1">
            输入好友分享的 6 位房间号（或直接点开房间分享链接），即可与好友毫秒级同步看番、看电影、看高光回放。
          </p>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleJoinRoom(joinCodeInput);
          }}
          className="flex items-center gap-2"
        >
          <input
            type="text"
            maxLength={6}
            value={joinCodeInput}
            onChange={(e) => setJoinCodeInput(e.target.value.toUpperCase())}
            placeholder="输入 6 位房间号"
            className="w-40 px-4 py-2.5 rounded-full border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-xs font-mono-google tracking-widest uppercase text-center"
          />
          <button
            type="submit"
            className="px-5 py-2.5 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white text-xs font-medium cursor-pointer"
          >
            加入房间
          </button>
        </form>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* 创建新放映室 */}
        <form
          onSubmit={handleCreateRoom}
          className="bg-white rounded-[28px] border border-[#E1E3E1] p-6 space-y-4"
        >
          <h3 className="text-base font-semibold text-[#1F1F1F] flex items-center gap-2">
            <Plus className="w-4 h-4 text-[#0B57D0]" />
            创建新放映室（自动生成 6 位房间号与分享链接）
          </h3>

          <div>
            <label className="block text-xs font-medium text-[#444746] mb-1">房间名称</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：周末一起看番 / 游戏复盘"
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
              <Film className="w-3.5 h-3.5" />
              从网盘选择视频文件
            </button>
            <button
              type="button"
              onClick={() => setSourceType('url')}
              className={`flex-1 py-2 rounded-xl text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer ${
                sourceType === 'url'
                  ? 'bg-[#D3E3FD] text-[#041E49]'
                  : 'bg-[#F0F4F9] text-[#444746]'
              }`}
            >
              <LinkIcon className="w-3.5 h-3.5" />
              粘贴外部视频直链 (.mp4)
            </button>
          </div>

          {sourceType === 'drive' ? (
            <div className="space-y-3">
              <div className="flex gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => setVideoScope('personal')}
                  className={`px-3 py-1 rounded-full cursor-pointer ${
                    videoScope === 'personal' ? 'bg-[#0B57D0] text-white' : 'bg-[#F0F4F9]'
                  }`}
                >
                  我的私人网盘
                </button>
                <button
                  type="button"
                  onClick={() => setVideoScope('public')}
                  className={`px-3 py-1 rounded-full cursor-pointer ${
                    videoScope === 'public' ? 'bg-[#0B57D0] text-white' : 'bg-[#F0F4F9]'
                  }`}
                >
                  公共共享资源区
                </button>
              </div>

              {driveVideos.length > 0 ? (
                <select
                  value={videoPathOrUrl}
                  onChange={(e) => setVideoPathOrUrl(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] text-xs"
                >
                  {driveVideos.map((v) => (
                    <option key={v.rel_path} value={v.rel_path}>
                      {v.rel_path}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={videoPathOrUrl}
                  onChange={(e) => setVideoPathOrUrl(e.target.value)}
                  placeholder="输入网盘内视频相对路径，例如 downloads/movie.mp4"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] text-xs"
                />
              )}
            </div>
          ) : (
            <input
              type="url"
              value={videoPathOrUrl}
              onChange={(e) => setVideoPathOrUrl(e.target.value)}
              placeholder="https://example.com/video.mp4"
              className="w-full px-3.5 py-2.5 rounded-xl border border-[#E1E3E1] text-xs"
            />
          )}

          <button
            type="submit"
            className="w-full py-3 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white text-xs font-medium cursor-pointer"
          >
            立即创建放映室并生成分享链接
          </button>
        </form>

        {/* 当前活跃房间列表 */}
        <div className="bg-white rounded-[28px] border border-[#E1E3E1] p-6 space-y-4">
          <h3 className="text-base font-semibold text-[#1F1F1F] flex items-center gap-2">
            <Users className="w-4 h-4 text-[#0B57D0]" />
            当前正在放映的房间 ({rooms.length})
          </h3>
          {rooms.length === 0 ? (
            <div className="py-12 text-center text-xs text-[#747775]">
              当前暂无活跃房间，在左侧创建一个即可邀请好友加入
            </div>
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
                      <span className="font-semibold text-sm text-[#1F1F1F]">{r.title}</span>
                    </div>
                    <div className="text-xs text-[#444746] mt-1">
                      房主: {r.host_email} · {r.members.length} 人在看
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => setActiveRoom(r)}
                      className="px-4 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" />
                      进入
                    </button>
                    {(r.host_email === user.email || user.role === 'admin') && (
                      <button
                        onClick={async () => {
                          await fetch(`/api/watch/rooms/${r.room_code}`, { method: 'DELETE' });
                          loadRooms();
                        }}
                        className="p-2 rounded-full hover:bg-[#FCE8E6] text-[#B3261E] cursor-pointer"
                        title="关闭房间"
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
