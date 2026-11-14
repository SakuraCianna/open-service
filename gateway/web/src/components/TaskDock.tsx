import { useEffect, useId, useRef, useState } from 'react';
import { AlertCircle, ArrowDownToLine, ArrowUpFromLine, AudioLines, Check, FolderOpen, ListTodo, Pause, Play, Tv, X } from 'lucide-react';
import { apiMessage, displayMessage, tr, useLocale } from '../i18n';
import type { DownloadTasksController, UploadTaskProgress } from '../types';
import { downloadStatusLabel, isDownloadActive } from '../hooks/useDownloadTasks';
import { safeDrivePath } from '../utils/applioPicker';
import { formatBytes } from '../utils/sha256';

interface Props {
  userEmail: string;
  uploads: UploadTaskProgress[];
  downloads: DownloadTasksController;
  onPause: (id: string) => void;
  onResume: (task: UploadTaskProgress) => void;
  onClearUploads: () => void;
  onOpenFolder: (scope: 'personal' | 'public', path: string) => void;
  onWatchVideo: (path: string) => void;
  onUseUVR: (path: string) => void;
}

const activeUpload = (task: UploadTaskProgress) => ['hashing', 'uploading', 'verifying'].includes(task.status);
function uploadStatus(task: UploadTaskProgress) {
  if (task.status === 'hashing') return tr('taskDock.hashing');
  if (task.status === 'uploading') return tr('taskDock.uploading');
  if (task.status === 'verifying') return tr('taskDock.verifying');
  if (task.status === 'paused') return tr('taskDock.paused');
  if (task.status === 'error') return tr('taskDock.failed');
  return tr('taskDock.completed');
}

export function TaskDock({ userEmail, uploads, downloads, onPause, onResume, onClearUploads, onOpenFolder, onWatchVideo, onUseUVR }: Props) {
  useLocale();
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(new Set<string>());
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const ownDownloads = downloads.tasks.filter(task => task.user_email === userEmail && !dismissed.has(task.id));
  const visibleUploads = uploads.filter(task => !task.targetDir.startsWith('.applio-imports/') || activeUpload(task));
  const count = visibleUploads.filter(activeUpload).length + ownDownloads.filter(isDownloadActive).length;
  const total = visibleUploads.length + ownDownloads.length;
  const hasFinished = visibleUploads.some(task => ['completed', 'error'].includes(task.status)) || ownDownloads.some(task => !isDownloadActive(task));
  const attention = visibleUploads.some(task => ['paused', 'error'].includes(task.status)) || ownDownloads.some(task => task.status === 'error');
  const close = (focus = false) => { setOpen(false); if (focus) trigger.current?.focus(); };
  useEffect(() => { if (!total) setOpen(false); }, [total]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); close(true); } };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [open]);
  if (!total) return null;
  const folder = (scope: 'personal' | 'public', path: string) => { close(); onOpenFolder(scope, path.split('/').slice(0, -1).join('/')); };
  const resultActions = (scope: 'personal' | 'public', output: string | undefined) => !output || !safeDrivePath(output) ? null : <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
    {scope === 'personal' && /\.(mp4|webm|mkv|mov|m4v)$/i.test(output) && <button type="button" onClick={() => { close(); onWatchVideo(output); }} className="inline-flex items-center gap-1 rounded-full bg-[#D3E3FD] px-3 py-1.5 text-xs text-[#041E49]"><Tv className="h-3.5 w-3.5" />{tr('downloader.watchVideo')}</button>}
    {scope === 'personal' && /\.(wav|mp3|flac|ogg|opus|m4a|aac|aiff)$/i.test(output) && <button type="button" onClick={() => { close(); onUseUVR(output); }} className="inline-flex items-center gap-1 rounded-full bg-[#D3E3FD] px-3 py-1.5 text-xs text-[#041E49]"><AudioLines className="h-3.5 w-3.5" />{tr('downloader.useUVR')}</button>}
    <button type="button" aria-label={tr('downloader.openFolder')} title={tr('downloader.openFolder')} onClick={() => folder(scope, output)} className="rounded-full p-2 text-[#0B57D0] hover:bg-[#E8F0FE]"><FolderOpen className="h-4 w-4" /></button>
  </div>;
  return <div ref={root} data-testid="task-dock" className="fixed bottom-4 right-4 z-40 sm:bottom-6 sm:right-6">
    {open && <section role="dialog" aria-labelledby={titleId} id={`${titleId}-panel`} className="mb-3 max-h-[min(70dvh,36rem)] w-[min(24rem,calc(100vw-2rem))] overflow-y-auto rounded-2xl border border-[#C4C7C5] bg-white p-4 shadow-lg">
      <header className="mb-3 flex items-center gap-2">
        <h2 id={titleId} className="min-w-0 flex-1 text-sm font-medium text-[#1F1F1F]">{tr('taskDock.title')}</h2>
        {hasFinished && <button type="button" onClick={() => { onClearUploads(); setDismissed(previous => new Set([...previous, ...ownDownloads.filter(task => !isDownloadActive(task)).map(task => task.id)])); }} className="rounded-full px-2 py-1 text-xs text-[#0B57D0]">{tr('taskDock.clearFinished')}</button>}
        <button type="button" aria-label={tr('taskDock.close')} onClick={() => close(true)} className="rounded-full p-1.5 text-[#444746]"><X className="h-4 w-4" /></button>
      </header>
      <div className="space-y-2">
        {visibleUploads.map(task => <article key={'upload-' + task.id} data-task-upload={task.id} className="rounded-xl border border-[#E1E3E1] bg-[#F8FAFD] p-3">
          <div className="flex items-start gap-2"><ArrowUpFromLine className="mt-0.5 h-4 w-4 shrink-0 text-[#0B57D0]" /><span className="min-w-0 flex-1 break-words text-xs font-medium">{task.savedFilename || task.file.name}</span><span className="shrink-0 text-[11px] text-[#5F6368]">{uploadStatus(task)}</span></div>
          {activeUpload(task) && <><progress aria-label={tr('taskDock.uploadProgress')} value={task.progressPct} max={100} className="mt-2 h-1.5 w-full appearance-none overflow-hidden rounded-full [&::-webkit-progress-bar]:bg-[#DDE5F3] [&::-webkit-progress-value]:bg-[#0B57D0] [&::-moz-progress-bar]:bg-[#0B57D0]" /><div className="mt-1 flex justify-between gap-2 text-[11px] text-[#5F6368]"><span>{task.progressPct}%</span>{task.speedBytesPerSec > 0 && <span>{formatBytes(task.speedBytesPerSec)}/s</span>}</div></>}
          {task.status === 'error' && <p role="alert" className="mt-2 break-words text-xs text-[#B3261E]">{displayMessage(task.errorMsg)}</p>}
          <div className="mt-2 flex justify-end">
            {task.status === 'uploading' && !task.targetDir.startsWith('.applio-imports/') && <button type="button" onClick={() => onPause(task.id)} className="inline-flex items-center gap-1 rounded-full bg-[#E9EEF6] px-3 py-1.5 text-xs"><Pause className="h-3.5 w-3.5" />{tr('taskDock.pause')}</button>}
            {!task.targetDir.startsWith('.applio-imports/') && ['paused', 'error'].includes(task.status) && <button type="button" onClick={() => onResume(task)} className="inline-flex items-center gap-1 rounded-full bg-[#D3E3FD] px-3 py-1.5 text-xs text-[#041E49]"><Play className="h-3.5 w-3.5" />{tr(task.status === 'error' ? 'taskDock.retry' : 'taskDock.resume')}</button>}
          </div>
          {task.status === 'completed' && resultActions(task.scope, task.savedRelPath)}
        </article>)}
        {ownDownloads.map(task => {
          const pending = downloads.pendingCancels.has(task.id) || task.status === 'cancelling';
          const downloading = task.status === 'running' && task.phase === 'downloading';
          const percent = downloading && (task.total_bytes || 0) > 0 && typeof task.progress_percent === 'number' ? task.progress_percent : null;
          return <article key={'download-' + task.id} data-task-download={task.id} className="rounded-xl border border-[#E1E3E1] bg-[#F8FAFD] p-3">
            <div className="flex items-start gap-2"><ArrowDownToLine className="mt-0.5 h-4 w-4 shrink-0 text-[#0B57D0]" /><span className="min-w-0 flex-1 break-words text-xs font-medium">{task.output_file?.split('/').pop() || task.url}</span><span className="shrink-0 text-[11px] text-[#5F6368]">{downloadStatusLabel(task)}</span></div>
            {downloading && <><progress aria-label={tr('taskDock.downloadProgress')} {...(percent === null ? {} : { value: percent })} max={100} className="mt-2 h-1.5 w-full appearance-none overflow-hidden rounded-full [&::-webkit-progress-bar]:bg-[#DDE5F3] [&::-webkit-progress-value]:bg-[#0B57D0] [&::-moz-progress-bar]:bg-[#0B57D0]" /><div className="mt-1 flex flex-wrap justify-between gap-2 text-[11px] text-[#5F6368]"><span>{formatBytes(task.downloaded_bytes || 0)}{task.total_bytes ? ' / ' + formatBytes(task.total_bytes) : ''}</span>{!!task.speed_bytes_per_sec && <span>{formatBytes(task.speed_bytes_per_sec)}/s</span>}{typeof task.eta_seconds === 'number' && <span>{tr('taskDock.remaining', { seconds: Math.ceil(task.eta_seconds) })}</span>}</div></>}
            {isDownloadActive(task) && (task.cancellable || pending) && <div className="mt-2 flex justify-end"><button type="button" disabled={pending || !task.cancellable} onClick={() => { void downloads.cancel(task); }} className="rounded-full border border-[#DADCE0] px-3 py-1.5 text-xs disabled:opacity-50">{tr(pending ? 'downloader.cancelling' : 'downloader.cancel')}</button></div>}
            {task.status === 'error' && <p role="alert" className="mt-2 break-words text-xs text-[#B3261E]">{displayMessage(apiMessage(task, 'progress'))}</p>}
            {task.status === 'completed' && resultActions('personal', task.output_file || undefined)}
          </article>;
        })}
      </div>
    </section>}
    <button ref={trigger} type="button" data-testid="task-dock-toggle" aria-expanded={open} aria-controls={open ? `${titleId}-panel` : undefined} onClick={() => setOpen(value => !value)} className="ml-auto flex items-center gap-2 rounded-full border border-[#C4C7C5] bg-white px-4 py-3 text-sm font-medium text-[#0B57D0] shadow-md">
      {count ? <ListTodo className="h-4 w-4" /> : attention ? <AlertCircle className="h-4 w-4" /> : <Check className="h-4 w-4" />}{tr('taskDock.title')}{count > 0 && <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-[#D3E3FD] px-1 text-xs">{count}</span>}
    </button>
  </div>;
}
