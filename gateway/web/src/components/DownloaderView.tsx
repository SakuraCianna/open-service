import React, { useEffect, useState } from 'react';
import { DownloadCloud, Music, Video, Sparkles, RefreshCw, FolderOpen } from 'lucide-react';

interface ExtractTask {
  id: string;
  user_email: string;
  url: string;
  format_mode: string;
  target_folder: string;
  status: 'running' | 'completed' | 'error';
  progress_msg: string;
  output_file: string | null;
  created_at: number;
}

interface Props {
  notify: (type: 'ok' | 'err', text: string) => void;
  onOpenDriveFolder: (folder: string) => void;
}

export const DownloaderView: React.FC<Props> = ({ notify, onOpenDriveFolder }) => {
  const [url, setUrl] = useState('');
  const [formatMode, setFormatMode] = useState<'wav_applio' | 'mp3_320k' | 'flac' | 'mp4_best'>('wav_applio');
  const [tasks, setTasks] = useState<ExtractTask[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const loadTasks = async () => {
    try {
      const res = await fetch('/api/downloader/tasks');
      if (res.ok) {
        setTasks(await res.json());
      }
    } catch {}
  };

  useEffect(() => {
    loadTasks();
    const timer = setInterval(loadTasks, 3000);
    return () => clearInterval(timer);
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;
    setSubmitting(true);
    try {
      const res = await fetch('/api/downloader/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.trim(), format_mode: formatMode }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || '提交提取任务失败');
      }
      setUrl('');
      loadTasks();
      notify('ok', '已加入提取队列，完成后将自动存入你的隔离网盘！');
    } catch (err: any) {
      notify('err', err.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-[28px] border border-[#E1E3E1] p-6 space-y-5">
        <div>
          <h2 className="text-lg font-medium text-[#1F1F1F] flex items-center gap-2">
            <DownloadCloud className="w-5 h-5 text-[#0B57D0]" />
            全网音视频无损提取直存网盘（联动 Applio & UVR5 & 一起看）
          </h2>
          <p className="text-xs text-[#444746] mt-1">
            粘贴 B站、YouTube、SoundCloud 或任意音视频直链，服务端自动提取无损音频或高清视频并直接落入你的个人隔离网盘（免除本地下载再上传的麻烦）。
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <button
              type="button"
              onClick={() => setFormatMode('wav_applio')}
              className={`p-3.5 rounded-2xl border text-left transition cursor-pointer ${
                formatMode === 'wav_applio'
                  ? 'border-[#0B57D0] bg-[#D3E3FD]/40'
                  : 'border-[#E1E3E1] bg-[#F8FAFD]'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-[#041E49]">
                <Sparkles className="w-4 h-4 text-[#0B57D0]" />
                无损 WAV 直存 Applio
              </div>
              <p className="text-[11px] text-[#444746] mt-1">
                直接存入 <code className="font-mono-google">applio/audios</code>，供 UVR5 分离或 RVC 翻唱
              </p>
            </button>

            <button
              type="button"
              onClick={() => setFormatMode('mp3_320k')}
              className={`p-3.5 rounded-2xl border text-left transition cursor-pointer ${
                formatMode === 'mp3_320k'
                  ? 'border-[#0B57D0] bg-[#D3E3FD]/40'
                  : 'border-[#E1E3E1] bg-[#F8FAFD]'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-[#1F1F1F]">
                <Music className="w-4 h-4 text-[#0B57D0]" />
                320kbps 高音质 MP3
              </div>
              <p className="text-[11px] text-[#444746] mt-1">
                提取音频存入个人网盘 <code className="font-mono-google">downloads/</code>
              </p>
            </button>

            <button
              type="button"
              onClick={() => setFormatMode('flac')}
              className={`p-3.5 rounded-2xl border text-left transition cursor-pointer ${
                formatMode === 'flac'
                  ? 'border-[#0B57D0] bg-[#D3E3FD]/40'
                  : 'border-[#E1E3E1] bg-[#F8FAFD]'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-[#1F1F1F]">
                <Music className="w-4 h-4 text-[#34A853]" />
                FLAC 母带级无损音频
              </div>
              <p className="text-[11px] text-[#444746] mt-1">
                无损封装存入个人网盘 <code className="font-mono-google">downloads/</code>
              </p>
            </button>

            <button
              type="button"
              onClick={() => setFormatMode('mp4_best')}
              className={`p-3.5 rounded-2xl border text-left transition cursor-pointer ${
                formatMode === 'mp4_best'
                  ? 'border-[#0B57D0] bg-[#D3E3FD]/40'
                  : 'border-[#E1E3E1] bg-[#F8FAFD]'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-[#1F1F1F]">
                <Video className="w-4 h-4 text-[#EA4335]" />
                最高画质 MP4 视频
              </div>
              <p className="text-[11px] text-[#444746] mt-1">
                存入 <code className="font-mono-google">downloads/</code>，可直接开【一起看房间】
              </p>
            </button>
          </div>

          <div className="flex flex-col sm:flex-row gap-3">
            <input
              type="url"
              required
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="粘贴 B站 / YouTube / SoundCloud 网页链接或音视频直链 (https://...)"
              className="flex-1 px-4 py-3 rounded-full border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm"
            />
            <button
              type="submit"
              disabled={submitting}
              className="px-7 py-3 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white text-xs font-medium shrink-0 cursor-pointer"
            >
              {submitting ? '正在创建任务...' : '一键提取并直存我的网盘'}
            </button>
          </div>
        </form>
      </div>

      {/* 提取任务列表 */}
      <div className="bg-white rounded-[28px] border border-[#E1E3E1] p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold text-[#1F1F1F]">提取任务队列</h3>
          <button
            onClick={loadTasks}
            className="text-xs text-[#0B57D0] inline-flex items-center gap-1 hover:underline cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            刷新状态
          </button>
        </div>

        {tasks.length === 0 ? (
          <div className="py-10 text-center text-xs text-[#747775]">暂无提取记录</div>
        ) : (
          <div className="space-y-3">
            {tasks.map((t) => (
              <div
                key={t.id}
                className="rounded-2xl border border-[#E1E3E1] bg-[#F8FAFD] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2 text-xs">
                    <span
                      className={`px-2.5 py-0.5 rounded-full font-medium ${
                        t.status === 'completed'
                          ? 'bg-[#E6F4EA] text-[#137333]'
                          : t.status === 'error'
                          ? 'bg-[#FCE8E6] text-[#B3261E]'
                          : 'bg-[#D3E3FD] text-[#041E49]'
                      }`}
                    >
                      {t.status === 'completed' ? '已完成' : t.status === 'error' ? '提示' : '提取中'}
                    </span>
                    <span className="font-mono-google text-[#444746] truncate">{t.url}</span>
                  </div>
                  <div className="text-xs text-[#1F1F1F]">{t.progress_msg}</div>
                </div>

                <button
                  onClick={() => onOpenDriveFolder(t.target_folder)}
                  className="px-4 py-2 rounded-full bg-white border border-[#E1E3E1] hover:bg-[#F0F4F9] text-xs font-medium inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-[#0B57D0]" />
                  打开网盘 {t.target_folder}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
