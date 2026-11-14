import { tr, apiMessage, displayMessage, useLocale } from "../i18n";
import React, { useEffect, useState } from 'react';
import { DownloadCloud, Music, Video, Mic2, RefreshCw, FolderOpen, AudioLines, Tv } from 'lucide-react';
import { formatBytes } from '../utils/sha256';
import { Select } from './Select';

import type { DownloadTasksController } from '../types';
import { isDownloadActive as isActive, downloadStatusLabel } from '../hooks/useDownloadTasks';

const validNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const remainingTime = (seconds: number) => {
  const value = Math.ceil(seconds);
  return [Math.floor(value / 3600), Math.floor(value / 60) % 60, value % 60]
    .slice(value >= 3600 ? 0 : 1).map((part) => String(part).padStart(2, '0')).join(':');
};
interface Props {
  userEmail: string;
  controller: DownloadTasksController;
  onOpenDriveFolder: (folder: string) => void;
  onWatchVideo: (path: string) => void;
  onUseUVR: (path: string) => void;
}

export const DownloaderView: React.FC<Props> = ({ userEmail, controller, onOpenDriveFolder, onWatchVideo, onUseUVR }) => {
  useLocale();
  const [url, setUrl] = useState('');
  const [formatMode, setFormatMode] = useState<
    'audio_original' | 'wav_applio' | 'mp3_320k' | 'flac' | 'mp4_best'
  >('audio_original');
  const [mp3Bitrate, setMp3Bitrate] = useState(320);
  const { tasks, pendingCancels, submitting, refresh: loadTasks, cancel: cancelTask } = controller;
  useEffect(() => { setUrl(''); }, [userEmail]);
  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!url.trim() || submitting) return;
    const saved = await controller.submit({ url: url.trim(), format_mode: formatMode === 'mp3_320k' ? `mp3_${mp3Bitrate}k` : formatMode });
    if (saved) setUrl('');
  };
  return (
    <div className="space-y-5">
      <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-5">
        <div>
          <h2 className="text-lg font-medium text-[#1F1F1F] flex items-center gap-2">
            <DownloadCloud className="w-5 h-5 text-[#0B57D0]" />{tr("downloader.text_098aee1357")}</h2>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div data-testid="download-formats" className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            <button type="button" aria-pressed={formatMode === 'audio_original'} onClick={() => setFormatMode('audio_original')}
              className={`rounded-2xl border p-3.5 text-left transition ${formatMode === 'audio_original' ? 'border-[#0B57D0] bg-[#D3E3FD]/40' : 'border-[#E1E3E1] bg-[#F8FAFD]'}`}>
              <span className="flex items-center gap-2 text-xs font-medium text-[#041E49]"><AudioLines className="h-4 w-4 text-[#0B57D0]" />{tr('downloader.formatOriginal')}</span>
            </button>
            <button
              type="button"
              aria-pressed={formatMode === 'wav_applio'}
              onClick={() => setFormatMode('wav_applio')}
              className={`p-3.5 rounded-2xl border text-left transition cursor-pointer ${
                formatMode === 'wav_applio'
                  ? 'border-[#0B57D0] bg-[#D3E3FD]/40'
                  : 'border-[#E1E3E1] bg-[#F8FAFD]'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-medium text-[#041E49]">
                <Mic2 className="w-4 h-4 text-[#0B57D0]" />{tr('downloader.formatWav')}</div>
            </button>

            <button
              type="button"
              aria-pressed={formatMode === 'mp3_320k'}
              onClick={() => setFormatMode('mp3_320k')}
              className={`p-3.5 rounded-2xl border text-left transition cursor-pointer ${
                formatMode === 'mp3_320k'
                  ? 'border-[#0B57D0] bg-[#D3E3FD]/40'
                  : 'border-[#E1E3E1] bg-[#F8FAFD]'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-medium text-[#1F1F1F]">
                <Music className="w-4 h-4 text-[#0B57D0]" />{tr('downloader.formatMp3')}</div>
            </button>

            <button
              type="button"
              aria-pressed={formatMode === 'flac'}
              onClick={() => setFormatMode('flac')}
              className={`p-3.5 rounded-2xl border text-left transition cursor-pointer ${
                formatMode === 'flac'
                  ? 'border-[#0B57D0] bg-[#D3E3FD]/40'
                  : 'border-[#E1E3E1] bg-[#F8FAFD]'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-medium text-[#1F1F1F]">
                <Music className="w-4 h-4 text-[#34A853]" />{tr('downloader.formatFlac')}</div>
            </button>

            <button
              type="button"
              aria-pressed={formatMode === 'mp4_best'}
              onClick={() => setFormatMode('mp4_best')}
              className={`p-3.5 rounded-2xl border text-left transition cursor-pointer ${
                formatMode === 'mp4_best'
                  ? 'border-[#0B57D0] bg-[#D3E3FD]/40'
                  : 'border-[#E1E3E1] bg-[#F8FAFD]'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-medium text-[#1F1F1F]">
                <Video className="w-4 h-4 text-[#EA4335]" />{tr('downloader.formatMp4')}</div>
            </button>
          </div>

          {formatMode === 'mp3_320k' && <label className="flex flex-wrap items-center gap-3 text-xs text-[#444746]">
            {tr('downloader.mp3Bitrate')}
            <Select aria-label={tr('downloader.mp3Bitrate')} value={mp3Bitrate} onChange={(event) => setMp3Bitrate(Number(event.target.value))}
              className="rounded-xl border border-[#C4C7C5] bg-white px-3 py-2.5 text-sm outline-none focus:border-[#0B57D0] focus:ring-2 focus:ring-[#D3E3FD]">
              {[128, 192, 256, 320].map((bitrate) => <option key={bitrate} value={bitrate}>{bitrate} kbps</option>)}
            </Select>
          </label>}
          <div className="flex flex-col sm:flex-row gap-3">
            <input
              type="url"
              required
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={tr("downloader.text_074007364e")}
              className="flex-1 px-4 py-3 rounded-full border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm"
            />
            <button
              type="submit"
              disabled={submitting}
              className="px-6 py-3 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white text-xs font-medium shrink-0 cursor-pointer"
            >
              {submitting ? tr("downloader.text_c86ead96a8") : tr("downloader.text_541961415c")}
            </button>
          </div>
        </form>
      </div>

      {/* 任务列表 */}
      <div className="bg-white rounded-3xl border border-[#E1E3E1] p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-medium text-[#1F1F1F]">{tr("downloader.text_2f3104ef7d")}</h3>
          <button
            onClick={() => { void loadTasks(true); }}
            className="text-xs text-[#0B57D0] inline-flex items-center gap-1 hover:underline cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />{tr("downloader.text_aee8874341")}</button>
        </div>

        {tasks.length === 0 ? (
          <div className="py-10 text-center text-xs text-[#747775]">{tr("downloader.text_c5cd70380d")}</div>
        ) : (
          <div className="space-y-3">
            {tasks.map((t) => {
              const downloading = t.status === 'running' && t.phase === 'downloading';
              const downloaded = validNumber(t.downloaded_bytes) ? t.downloaded_bytes : 0;
              const total = validNumber(t.total_bytes) && t.total_bytes > 0 ? t.total_bytes : null;
              const percent = total !== null && validNumber(t.progress_percent) && t.progress_percent <= 100 ? t.progress_percent : null;
              const pendingCancel = pendingCancels.has(t.id);
              const output = t.status === 'completed' && t.user_email === userEmail && t.output_file
                && !/[\\:\0]/.test(t.output_file) && t.output_file.split('/').every((part) => part && part !== '.' && part !== '..') ? t.output_file : null;
              return (
              <div
                key={t.id}
                data-download-id={t.id} data-download-phase={t.phase || t.status}
                className="rounded-2xl border border-[#E1E3E1] bg-[#F8FAFD] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex items-center gap-2 text-xs">
                    <span
                      className={`shrink-0 whitespace-nowrap px-2.5 py-0.5 rounded-full font-medium ${
                        t.status === 'completed'
                          ? 'bg-[#E6F4EA] text-[#137333]'
                          : t.status === 'error'
                          ? 'bg-[#FCE8E6] text-[#B3261E]'
                          : t.status === 'cancelled' || t.status === 'cancelling'
                          ? 'bg-[#E8EAED] text-[#5F6368]'
                          : 'bg-[#D3E3FD] text-[#041E49]'
                      }`}
                    >
                      {downloadStatusLabel(t)}
                    </span>
                    <span title={t.url} className="text-[#444746] truncate">{t.output_file?.split('/').pop() || t.url}</span>
                  </div>
                  {downloading ? <div className="space-y-2">
                    <div role="progressbar" aria-label={tr('downloader.progressLabel')} aria-valuemin={0} aria-valuemax={100}
                      aria-valuenow={percent ?? undefined} aria-valuetext={percent === null ? tr('downloader.downloadedSize', { size: formatBytes(downloaded) }) : `${Math.round(percent)}%`}
                      className="h-1.5 overflow-hidden rounded-full bg-[#DDE5F3]">
                      <div className={`h-full rounded-full bg-[#0B57D0] ${percent === null ? 'w-1/3 opacity-60 motion-safe:animate-pulse' : 'transition-[width] duration-300 motion-reduce:transition-none'}`}
                        style={percent === null ? undefined : { width: `${percent}%` }} />
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] tabular-nums text-[#5F6368]">
                      {percent !== null && <span className="font-medium text-[#0B57D0]">{Math.round(percent)}%</span>}
                      <span>{formatBytes(downloaded)}{total !== null && ` / ${formatBytes(total)}`}</span>
                      {validNumber(t.speed_bytes_per_sec) && t.speed_bytes_per_sec > 0 && <span>{formatBytes(t.speed_bytes_per_sec)}/s</span>}
                      {validNumber(t.eta_seconds) && <span>{tr('downloader.timeRemaining', { time: remainingTime(t.eta_seconds) })}</span>}
                    </div>
                  </div> : (!t.phase || t.status === 'error' || t.status === 'completed') && <div className="text-xs text-[#1F1F1F] break-words">{displayMessage(apiMessage(t, 'progress'))}</div>}
                  {t.user_email !== userEmail && <p className="truncate text-[11px] text-[#747775]">{t.user_email}</p>}
                </div>

                {isActive(t) && (t.cancellable || pendingCancel || t.status === 'cancelling') && <button type="button"
                  data-testid="download-cancel" aria-label={tr('downloader.cancel')}
                  disabled={pendingCancel || t.status === 'cancelling' || !t.cancellable} onClick={() => { void cancelTask(t); }}
                  className="self-end shrink-0 rounded-full border border-[#DADCE0] bg-white px-4 py-2 text-xs font-medium text-[#5F6368] hover:bg-[#E8EAED] disabled:cursor-wait disabled:opacity-60 sm:self-center">
                  {pendingCancel || t.status === 'cancelling' ? tr('downloader.cancelling') : tr('downloader.cancel')}
                </button>}

                {output && <div className="flex shrink-0 items-center gap-2 self-end sm:self-auto">
                  {t.format_mode === 'wav_applio' && output.startsWith('applio/audios/') && /\.wav$/i.test(output)
                    && <button type="button" onClick={() => onUseUVR(output)} className="inline-flex items-center gap-1.5 rounded-full bg-[#D3E3FD] px-3.5 py-2 text-xs font-medium text-[#041E49]"><AudioLines className="h-4 w-4" />{tr('downloader.useUVR')}</button>}
                  {t.format_mode === 'mp4_best' && /\.mp4$/i.test(output)
                    && <button type="button" onClick={() => onWatchVideo(output)} className="inline-flex items-center gap-1.5 rounded-full bg-[#D3E3FD] px-3.5 py-2 text-xs font-medium text-[#041E49]"><Tv className="h-4 w-4" />{tr('downloader.watchVideo')}</button>}
                  <button type="button" title={tr('downloader.openFolder')} aria-label={tr('downloader.openFolder')}
                    onClick={() => onOpenDriveFolder(output.split('/').slice(0, -1).join('/'))}
                    className="rounded-full p-2.5 text-[#0B57D0] hover:bg-[#E8F0FE]"><FolderOpen className="h-4 w-4" /></button>
                </div>}
              </div>
            );})}
          </div>
        )}
      </div>
    </div>
  );
};
