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
  preselectedVideo?: { scope: 'personal' | 'public'; path: string } | null;
  notify: (type: 'ok' | 'err', text: string) => void;
}

export const WatchPartyView: React.FC<Props> = ({
  user,
  initialRoomCode,
  preselectedVideo,
  notify,
}) => {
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
  const [driveVideos, setDriveVideos] = useState<FileItem[]>([]);

  // 房间内切换视频
  const [showSwitchModal, setShowSwitchModal] = useState(false);
  const [switchPath, setSwitchPath] = useState('');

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

  const loadCandidateVideos = async (scope: 'personal' | 'public') => {
    try {
      const [rootRes, dlRes] = await Promise.all([
        fetch(`/api/drive/files?scope=${scope}&path=`),
        scope === 'personal'
          ? fetch(`/api/drive/files?scope=personal&path=downloads`)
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
      setDriveVideos(vids);
      if (vids.length > 0 && !videoPathOrUrl) {
        setVideoPathOrUrl(vids[0].rel_path);
      }
      if (vids.length > 0 && !switchPath) {
        setSwitchPath(vids[0].rel_path);
      }
    } catch {}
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
  }, [videoScope]);

  useEffect(() => {
    if (initialRoomCode) {
      handleJoinRoom(initialRoomCode);
    }
  }, [initialRoomCode]);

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

  const sendWatchEvent = (
    action: 'play' | 'pause' | 'seek' | 'rate' | 'chat',
    extra?: any
  ) => {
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
      notify('ok', `已创建房间 #${data.room_code}`);
    } else {
      notify('err', data.error || '创建房间失败');
    }
  };

  const handleSwitchVideo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRoom || !switchPath.trim()) return;
    const isUrl = switchPath.startsWith('http://') || switchPath.startsWith('https://');
    const res = await fetch(`/api/watch/rooms/${activeRoom.room_code}/video`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        video_source_type: isUrl ? 'url' : 'drive',
        video_scope: videoScope,
        video_path_or_url: switchPath.trim(),
      }),
    });
    const data = await res.json();
    if (res.ok) {
      setActiveRoom(data);
      setShowSwitchModal(false);
      notify('ok', '已切换房间播放视频');
    } else {
      notify('err', data.error || '切换失败');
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
      <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-5">
        {/* 房间顶栏 */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E1E3E1] pb-4">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="px-3 py-1 rounded-full bg-[#D3E3FD] text-[#041E49] font-mono-google font-bold text-xs">
                房间号: {activeRoom.room_code}
              </span>
              <h2 className="text-base font-medium text-[#1F1F1F]">{activeRoom.title}</h2>
            </div>
            <p className="text-xs text-[#444746] mt-1">
              房主: {activeRoom.host_email} · 在线 ({activeRoom.members.length}):{' '}
              {activeRoom.members.join(', ')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setShowSwitchModal(true)}
              className="px-3.5 py-2 rounded-full bg-[#F0F4F9] hover:bg-[#E9EEF6] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5 text-[#0B57D0]" />
              更换视频
            </button>

            <button
              onClick={() => {
                navigator.clipboard.writeText(activeRoom.room_code);
                setCopiedCode(true);
                setTimeout(() => setCopiedCode(false), 2000);
              }}
              className="px-3.5 py-2 rounded-full bg-[#F0F4F9] hover:bg-[#E9EEF6] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              {copiedCode ? (
                <Check className="w-3.5 h-3.5 text-[#137333]" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              {copiedCode ? '已复制' : '复制房间号'}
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
              {copiedLink ? '链接已复制' : '复制邀请链接'}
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
              离开
            </button>
          </div>
        </div>

        {/* 播放器 + 聊天栏 */}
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
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#444746] bg-[#F8FAFD] px-4 py-2.5 rounded-xl border border-[#E1E3E1]">
              <span>播放、暂停和进度条会自动与房间内成员保持一致</span>
              <button
                onClick={() => sendWatchEvent('seek')}
                className="text-[#0B57D0] font-medium hover:underline cursor-pointer"
              >
                将所有人进度对齐到当前位置
              </button>
            </div>
          </div>

          {/* 聊天面板 */}
          <div className="bg-[#F8FAFD] rounded-2xl border border-[#E1E3E1] p-4 flex flex-col h-[430px]">
            <div className="text-xs font-medium text-[#1F1F1F] pb-3 border-b border-[#E1E3E1] flex items-center justify-between">
              <span>房间聊天</span>
              <span className="text-[#0B57D0]">{activeRoom.members.length} 人在线</span>
            </div>

            <div className="flex-1 overflow-y-auto py-3 space-y-2.5 text-xs">
              {activeRoom.recent_chats.map((c, idx) => (
                <div key={idx} className="bg-white rounded-xl p-2.5 border border-[#E1E3E1]">
                  <div className="flex items-center justify-between text-[11px] text-[#747775]">
                    <span className="font-medium text-[#0B57D0]">{c.sender}</span>
                    <span>{new Date(c.timestamp * 1000).toLocaleTimeString('zh-CN')}</span>
                  </div>
                  <div className="text-[#1F1F1F] mt-1 break-words">{c.text}</div>
                </div>
              ))}
            </div>

            <div className="flex items-center gap-1.5 pb-2">
              {['👍', '😂', '🔥', '⏸ 等一下'].map((quick) => (
                <button
                  key={quick}
                  type="button"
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
                if (!chatInput.trim()) return;
                sendWatchEvent('chat', { text: chatInput.trim() });
                setChatInput('');
              }}
              className="flex gap-2"
            >
              <input
                type="text"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="发送消息..."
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

        {/* 房间内切换视频弹窗 */}
        {showSwitchModal && (
          <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
            <form
              onSubmit={handleSwitchVideo}
              className="bg-white rounded-3xl p-6 w-full max-w-md space-y-4 shadow-lg"
            >
              <h3 className="text-base font-medium text-[#1F1F1F]">更换房间播放视频</h3>
              {driveVideos.length > 0 && (
                <div>
                  <label className="block text-xs text-[#444746] mb-1">从网盘快速选择</label>
                  <select
                    value={switchPath}
                    onChange={(e) => setSwitchPath(e.target.value)}
                    className="w-full px-3.5 py-2 rounded-xl border border-[#E1E3E1] text-xs"
                  >
                    {driveVideos.map((v) => (
                      <option key={v.rel_path} value={v.rel_path}>
                        {v.rel_path}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div>
                <label className="block text-xs text-[#444746] mb-1">
                  或输入网盘路径 / 外部视频直链
                </label>
                <input
                  type="text"
                  value={switchPath}
                  onChange={(e) => setSwitchPath(e.target.value)}
                  placeholder="downloads/video.mp4 或 https://..."
                  className="w-full px-3.5 py-2 rounded-xl border border-[#E1E3E1] text-xs"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowSwitchModal(false)}
                  className="px-4 py-2 rounded-full text-xs text-[#444746] hover:bg-[#F0F4F9] cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-full bg-[#0B57D0] text-white text-xs font-medium cursor-pointer"
                >
                  确认更换
                </button>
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
            <Tv className="w-5 h-5 text-[#0B57D0]" />
            一起看放映室
          </h2>
          <p className="text-xs text-[#444746] mt-1">
            输入 6 位房间号或打开好友分享的链接，即可同步播放网盘视频并实时聊天。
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
            placeholder="6 位房间号"
            className="w-36 px-4 py-2.5 rounded-full border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-xs font-mono-google tracking-widest uppercase text-center"
          />
          <button
            type="submit"
            className="px-5 py-2.5 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white text-xs font-medium cursor-pointer"
          >
            加入房间
          </button>
        </form>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* 创建新房间 */}
        <form
          onSubmit={handleCreateRoom}
          className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4"
        >
          <h3 className="text-base font-medium text-[#1F1F1F] flex items-center gap-2">
            <Plus className="w-4 h-4 text-[#0B57D0]" />
            创建房间
          </h3>

          <div>
            <label className="block text-xs font-medium text-[#444746] mb-1">房间名称</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：周末看剧"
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
              选择网盘视频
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
              外部视频直链 (.mp4)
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
                  个人网盘
                </button>
                <button
                  type="button"
                  onClick={() => setVideoScope('public')}
                  className={`px-3 py-1 rounded-full cursor-pointer ${
                    videoScope === 'public' ? 'bg-[#0B57D0] text-white' : 'bg-[#F0F4F9]'
                  }`}
                >
                  公共目录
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
                  placeholder="输入网盘内视频路径，如 downloads/movie.mp4"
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
            创建并进入房间
          </button>
        </form>

        {/* 当前在线房间 */}
        <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
          <h3 className="text-base font-medium text-[#1F1F1F] flex items-center gap-2">
            <Users className="w-4 h-4 text-[#0B57D0]" />
            当前房间 ({rooms.length})
          </h3>
          {rooms.length === 0 ? (
            <div className="py-12 text-center text-xs text-[#747775]">
              暂无正在播放的房间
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
                      <span className="font-medium text-sm text-[#1F1F1F]">{r.title}</span>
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
