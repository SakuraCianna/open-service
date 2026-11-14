import { useEffect, useId, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, Music, X } from 'lucide-react';
import { tr, useLocale } from '../i18n';
import type { FileItem } from '../types';
import { readTextPreview, TEXT_PREVIEW_LIMIT } from '../utils/preview';
import { formatBytes } from '../utils/sha256';

type PreviewKind = 'video' | 'audio' | 'image' | 'pdf' | 'text' | 'unsupported';

function previewKind(name: string): PreviewKind {
  if (/\.(mp4|webm|mov|mkv)$/i.test(name)) return 'video';
  if (/\.(wav|mp3|flac|ogg|m4a|aac)$/i.test(name)) return 'audio';
  if (/\.(png|jpg|jpeg|webp|gif|svg|avif|bmp)$/i.test(name)) return 'image';
  if (/\.pdf$/i.test(name)) return 'pdf';
  if (/\.(txt|md|json|toml|yaml|yml|log|csv|ini|conf|rs|py|ts|tsx|js|sh|ps1)$/i.test(name)) return 'text';
  return 'unsupported';
}

export function isPreviewable(item: FileItem) {
  return !item.is_dir && previewKind(item.name) !== 'unsupported';
}

interface Props {
  item: FileItem;
  items: readonly FileItem[];
  scope: 'personal' | 'public';
  accountKey: string;
  onClose: () => void;
  onNavigate: (item: FileItem) => void;
}

function PreviewContent({ item, source, download }: { item: FileItem; source: string; download: string }) {
  const kind = previewKind(item.name);
  const [text, setText] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(kind === 'text' || kind === 'pdf');
  const [failed, setFailed] = useState(false);
  const media = useRef<HTMLMediaElement | null>(null);

  useEffect(() => {
    const element = media.current;
    if (element && element.getAttribute('src') !== source) element.src = source;
    return () => {
      if (!element) return;
      element.pause();
      element.removeAttribute('src');
      element.load();
    };
  }, [source]);

  useEffect(() => {
    if (kind !== 'text') return;
    const controller = new AbortController();
    let current = true;
    void (async () => {
      try {
        const response = await fetch(source, { signal: controller.signal, headers: { Range: `bytes=0-${TEXT_PREVIEW_LIMIT - 1}` } });
        if (!response.ok) throw new Error('Preview request failed');
        const preview = await readTextPreview(response, controller.signal);
        if (current && !controller.signal.aborted) {
          setText(preview.text);
          setTruncated(preview.truncated || item.size > TEXT_PREVIEW_LIMIT);
        }
      } catch {
        if (current && !controller.signal.aborted) setFailed(true);
      } finally {
        if (current && !controller.signal.aborted) setLoading(false);
      }
    })();
    return () => { current = false; controller.abort(); };
  }, [kind, source, item.size]);

  useEffect(() => {
    if (kind !== 'pdf' || !loading) return;
    const timer = setTimeout(() => { setFailed(true); setLoading(false); }, 15000);
    return () => clearTimeout(timer);
  }, [kind, loading]);

  const fallback = <div role={failed ? 'alert' : undefined} className="w-full space-y-4 px-2 py-12 text-center text-sm text-[#5F6368]">
    <p>{tr('common.previewUnavailable')}</p>
    <a href={download} download={item.name} className="inline-flex items-center gap-2 rounded-full bg-[#D3E3FD] px-4 py-2 text-xs font-medium text-[#041E49]">
      <Download aria-hidden="true" className="h-4 w-4" />{tr('app.text_4673a23061')}
    </a>
  </div>;

  if (failed || kind === 'unsupported') return fallback;
  if (kind === 'video') return <video ref={(element) => { media.current = element; }} controls autoPlay src={source} onError={() => setFailed(true)} className="max-h-[65dvh] w-full min-w-0 rounded-xl bg-black" />;
  if (kind === 'audio') return <div className="w-full min-w-0 max-w-md space-y-4 py-8 text-center">
    <Music aria-hidden="true" className="mx-auto h-10 w-10 text-[#0B57D0]" />
    <audio ref={(element) => { media.current = element; }} controls autoPlay src={source} onError={() => setFailed(true)} className="block w-full min-w-0 max-w-full" />
  </div>;
  if (kind === 'image') return <img src={source} alt={item.name} onError={() => setFailed(true)} className="max-h-[65dvh] max-w-full rounded-xl object-contain" />;
  if (kind === 'pdf') return <div className="w-full min-w-0 space-y-2">
    {loading && <p role="status" className="py-2 text-center text-xs text-[#747775]">{tr('common.previewLoading')}</p>}
    <iframe src={source} title={tr('common.previewPdfTitle', { name: item.name })}
      onError={() => { setFailed(true); setLoading(false); }}
      onLoad={(event) => {
        const document = event.currentTarget.contentDocument;
        if (document?.URL === 'about:blank') return;
        if (document && document.contentType !== 'application/pdf'
          && !document.querySelector('embed[type="application/pdf"], object[type="application/pdf"]')) setFailed(true);
        setLoading(false);
      }}
      className="block h-[min(65dvh,44rem)] w-full min-w-0 rounded-xl border-0" />
  </div>;
  if (loading) return <p role="status" className="py-12 text-xs text-[#747775]">{tr('common.previewLoading')}</p>;
  return <div className="w-full min-w-0 self-start space-y-3">
    {truncated && <p className="text-xs text-[#747775]">{tr('app.text_b90c3fb762')}</p>}
    <pre className="whitespace-pre-wrap break-all p-2 font-mono-google text-xs text-[#1F1F1F]">{text || tr('app.text_4348cd94ac')}</pre>
  </div>;
}

export function DrivePreview({ item, items, scope, accountKey, onClose, onNavigate }: Props) {
  useLocale();
  const title = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const actions = useRef({ onClose, onNavigate });
  actions.current = { onClose, onNavigate };
  const candidates = items.filter(isPreviewable);
  const index = candidates.findIndex((candidate) => candidate.rel_path === item.rel_path);
  const previous = index > 0 ? candidates[index - 1] : undefined;
  const next = index >= 0 ? candidates[index + 1] : undefined;
  const base = `/api/drive/download?scope=${encodeURIComponent(scope)}&path=${encodeURIComponent(item.rel_path)}`;

  useEffect(() => {
    const previousFocus = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    close.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); actions.current.onClose(); return; }
      if (event.key === 'Tab') {
        const nodes = Array.from(dialog.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), video[controls], audio[controls], iframe, [tabindex="0"]') ?? []);
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        return;
      }
      const target = event.target;
      if (event.altKey || event.ctrlKey || event.metaKey || target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT|AUDIO|VIDEO)$/.test(target.tagName))) return;
      const targetItem = event.key === 'ArrowLeft' ? previous : event.key === 'ArrowRight' ? next : undefined;
      if (targetItem) { event.preventDefault(); actions.current.onNavigate(targetItem); }
    };
    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [previous, next]);

  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 sm:p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={title} data-testid="drive-preview" className="flex max-h-[calc(100dvh-1.5rem)] w-full min-w-0 max-w-4xl flex-col gap-3 overflow-hidden rounded-3xl bg-white p-3 shadow-xl sm:p-6">
      <header className="min-w-0 space-y-2 border-b border-[#E1E3E1] pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <div className="min-w-0 flex-1">
            <h3 id={title} title={item.name} className="truncate text-sm font-medium text-[#1F1F1F]">{item.name}</h3>
            <span className="font-mono-google text-[11px] text-[#747775]">{formatBytes(item.size)}</span>
          </div>
          <button ref={close} type="button" onClick={onClose} aria-label={tr('app.text_3fd47edce4')} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[#444746] hover:bg-[#F0F4F9]">
            <X aria-hidden="true" className="h-5 w-5" />
          </button>
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1">
            <button type="button" disabled={!previous} onClick={() => previous && onNavigate(previous)} aria-label={tr('common.previewPrevious')} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[#444746] hover:bg-[#F0F4F9] disabled:opacity-30"><ChevronLeft aria-hidden="true" className="h-5 w-5" /></button>
            {index >= 0 && <span aria-live="polite" className="min-w-10 text-center text-xs tabular-nums text-[#5F6368]">{tr('common.previewPosition', { current: index + 1, total: candidates.length })}</span>}
            <button type="button" disabled={!next} onClick={() => next && onNavigate(next)} aria-label={tr('common.previewNext')} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[#444746] hover:bg-[#F0F4F9] disabled:opacity-30"><ChevronRight aria-hidden="true" className="h-5 w-5" /></button>
          </div>
          <a href={base} download={item.name} className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[#D3E3FD] px-3.5 py-2 text-xs font-medium text-[#041E49]"><Download aria-hidden="true" className="h-3.5 w-3.5" />{tr('app.text_4673a23061')}</a>
        </div>
      </header>
      <div className="flex min-h-60 min-w-0 flex-1 items-center justify-center overflow-x-hidden overflow-y-auto rounded-2xl bg-[#F8FAFD] p-2 sm:p-4">
        <PreviewContent key={`${accountKey}:${scope}:${item.rel_path}:${item.modified_at}`} item={item} source={`${base}&inline=1`} download={base} />
      </div>
    </div>
  </div>;
}
