import { useEffect, useRef, useState } from 'react';
import { Folder, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { apiMessage, displayMessage, getLocale, msg, tr, useLocale } from '../i18n';
import type { DriveTrashItem } from '../types';
import { safeDrivePath } from '../utils/applioPicker';
import { formatBytes } from '../utils/sha256';
import { ConfirmDialog } from './ConfirmDialog';

interface Props {
  scope: 'personal' | 'public';
  accountKey: string;
  onRestored: (path: string, filename: string) => void;
  notify: (type: 'ok' | 'err', text: string) => void;
}

export function DriveTrash({ scope, accountKey, onRestored, notify }: Props) {
  useLocale();
  const [items, setItems] = useState<DriveTrashItem[] | null>(null);
  const [retention, setRetention] = useState(7);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<DriveTrashItem | 'all' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const listing = useRef<AbortController | null>(null);
  const operation = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const context = `${accountKey}:${scope}`;
  const contextRef = useRef(context);
  contextRef.current = context;
  const [dataContext, setDataContext] = useState(context);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; listing.current?.abort(); operation.current?.abort(); };
  }, []);
  useEffect(() => { operation.current?.abort(); operation.current = null; setBusy(false); setConfirmation(null); setActionError(null); }, [context]);
  useEffect(() => {
    const controller = new AbortController(); listing.current = controller;
    setItems(null); setError(null); setDataContext(context);
    void (async () => {
      try {
        const response = await fetch('/api/drive/trash?' + new URLSearchParams({ scope }), { signal: controller.signal });
        const data = await response.json();
        if (controller.signal.aborted || contextRef.current !== context) return;
        if (!response.ok) throw new Error(apiMessage(data) || msg('common.unknownError'));
        setItems(data.items); setRetention(data.retention_days);
      } catch (cause: any) { if (!controller.signal.aborted && contextRef.current === context) setError(cause.message || msg('common.unknownError')); }
    })();
    return () => controller.abort();
  }, [context, version]);
  const perform = async (item: DriveTrashItem | 'all', restore = false) => {
    if (operation.current || !mounted.current) return;
    const controller = new AbortController(); operation.current = controller;
    const current = () => mounted.current && !controller.signal.aborted && contextRef.current === context;
    setBusy(true); setActionError(null);
    try {
      const route = '/api/drive/trash' + (item === 'all' ? '' : '/' + encodeURIComponent(item.id));
      const response = await fetch(restore ? route + '/restore' : route + '?' + new URLSearchParams({ scope }), {
        method: restore ? 'POST' : 'DELETE', signal: controller.signal,
        ...(restore ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope }) } : {}),
      });
      const data = await response.json();
      if (!current()) return;
      if (!response.ok) throw new Error(apiMessage(data) || msg('common.unknownError'));
      if (restore) {
        if (!safeDrivePath(data.rel_path)) throw new Error(msg('common.unknownError'));
        onRestored(data.rel_path, data.filename || data.rel_path.split('/').pop());
      } else {
        setConfirmation(null); setVersion(previous => previous + 1); notify('ok', msg('app.trashRemoved'));
      }
    } catch (cause: any) {
      if (current()) {
        setActionError(cause.message || msg('common.unknownError'));
        if (restore) notify('err', cause.message || msg('common.unknownError'));
        else setVersion(previous => previous + 1);
      }
    } finally {
      if (operation.current === controller) { operation.current = null; if (current()) setBusy(false); }
    }
  };
  const visibleItems = dataContext === context ? items : null;
  const visibleError = dataContext === context ? error : null;
  return <section data-testid="drive-trash" className="space-y-4">
    <header className="flex flex-wrap items-center gap-3">
      <span className="mr-auto text-xs text-[#747775]">{tr('app.trashRetention', { days: retention })}</span>
      <button type="button" disabled={busy} aria-label={tr('common.retry')} onClick={() => setVersion(previous => previous + 1)} className="rounded-full p-2 text-[#0B57D0] disabled:opacity-50"><RefreshCw className="h-4 w-4" /></button>
      <button type="button" disabled={busy || !visibleItems?.length} data-testid="drive-trash-clear" onClick={() => { setActionError(null); setConfirmation('all'); }} className="rounded-full px-4 py-2 text-xs text-[#B3261E] hover:bg-[#FCE8E6] disabled:opacity-40">{tr('app.trashClear')}</button>
    </header>
    {visibleError ? <div role="alert" className="rounded-xl bg-[#FCE8E6] p-4 text-sm text-[#B3261E]">{displayMessage(visibleError)}<button type="button" onClick={() => setVersion(previous => previous + 1)} className="ml-3 text-[#0B57D0]">{tr('common.retry')}</button></div>
      : !visibleItems ? <p role="status" className="py-10 text-center text-sm text-[#747775]">{tr('app.emptyLoading')}</p>
      : !visibleItems.length ? <p className="py-14 text-center text-sm text-[#747775]">{tr('app.trashEmpty')}</p>
      : <div className="divide-y divide-[#E1E3E1]">{visibleItems.map(item => <article key={item.id} data-trash-id={item.id} className="flex flex-wrap items-center gap-3 py-4">
        {item.is_dir ? <Folder className="h-5 w-5 shrink-0 text-[#0B57D0]" /> : <Trash2 className="h-5 w-5 shrink-0 text-[#747775]" />}
        <div className="min-w-0 flex-1 basis-32">
          <p className="break-words text-sm font-medium">{item.name}</p>
          <p className="mt-1 break-all text-[11px] text-[#747775]">{item.original_path}</p>
          <p className="mt-1 text-[11px] text-[#747775]">{formatBytes(item.size)} · {tr('app.trashExpires', { date: new Date(item.expires_at * 1000).toLocaleDateString(getLocale()) })}</p>
        </div>
        <div className="ml-auto flex shrink-0 gap-1">
          <button type="button" disabled={busy} data-trash-restore={item.id} aria-label={tr('app.trashRestore') + ' ' + item.name} onClick={() => { void perform(item, true); }} className="inline-flex items-center gap-1.5 rounded-full bg-[#E8F0FE] px-3 py-2 text-xs text-[#0B57D0] disabled:opacity-50"><RotateCcw className="h-4 w-4" />{tr('app.trashRestore')}</button>
          <button type="button" disabled={busy} data-trash-delete={item.id} aria-label={tr('app.trashPermanent') + ' ' + item.name} title={tr('app.trashPermanent')} onClick={() => { setActionError(null); setConfirmation(item); }} className="rounded-full p-2 text-[#B3261E] hover:bg-[#FCE8E6] disabled:opacity-50"><Trash2 className="h-4 w-4" /></button>
        </div>
      </article>)}</div>}
    {confirmation && <ConfirmDialog title={tr(confirmation === 'all' ? 'app.trashClear' : 'app.trashPermanent')}
      description={confirmation === 'all' ? tr('app.trashClearDescription') : tr('app.trashPermanentDescription', { name: confirmation.name })}
      busy={busy} error={actionError ? displayMessage(actionError) : null} onClose={() => { if (!busy) setConfirmation(null); }} onConfirm={() => { void perform(confirmation); }} testId="drive-trash-confirm" />}
  </section>;
}
