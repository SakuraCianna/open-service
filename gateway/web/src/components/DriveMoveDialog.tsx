import { useEffect, useState } from 'react';
import { ArrowUp, ChevronRight, Folder } from 'lucide-react';
import { apiMessage, displayMessage, msg, tr, useLocale } from '../i18n';
import type { DriveOperationResult, FileItem, ListFilesResponse } from '../types';
import { DialogFrame } from './ConfirmDialog';

interface Props {
  items: readonly FileItem[];
  scope: 'personal' | 'public';
  accountKey: string;
  initialPath: string;
  busy: boolean;
  error: string | null;
  results: readonly DriveOperationResult[];
  onClose: () => void;
  onMove: (target: string) => void;
}

export function DriveOperationResults({ results }: { results: readonly DriveOperationResult[] }) {
  useLocale();
  if (!results.length) return null;
  const succeeded = results.filter((result) => result.ok).length;
  return <div data-testid="drive-operation-results" className="mt-4 space-y-2 text-sm">
    <p role="status" className="text-[#444746]">{tr('common.operationSummary', { succeeded, failed: results.length - succeeded })}</p>
    {results.filter((result) => !result.ok).map((result) => <p key={result.path} className="break-words text-[#B3261E]">
      <span className="font-medium">{result.path.split('/').pop()}</span>{' · '}{displayMessage(apiMessage(result) || msg('common.unknownError'))}
    </p>)}
  </div>;
}

export function DriveMoveDialog({ items, scope, accountKey, initialPath, busy, error, results, onClose, onMove }: Props) {
  useLocale();
  const [path, setPath] = useState(initialPath);
  const [listing, setListing] = useState<ListFilesResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const blocked = (target: string) => items.some((item) => item.is_dir && (target === item.rel_path || target.startsWith(item.rel_path + '/')));
  useEffect(() => {
    const controller = new AbortController();
    setListing(null);
    setLoadError(null);
    fetch(`/api/drive/files?scope=${encodeURIComponent(scope)}&path=${encodeURIComponent(path)}`, { signal: controller.signal })
      .then(async (response) => {
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok) throw new Error(apiMessage(data) || msg('app.text_6ae2f82b9d'));
        if (data.scope !== scope || data.current_path !== path) throw new Error(msg('app.text_6ae2f82b9d'));
        setListing(data);
      })
      .catch((cause: Error) => { if (!controller.signal.aborted) setLoadError(cause.message || msg('app.text_8407ceab37')); });
    return () => controller.abort();
  }, [scope, accountKey, path, retry]);
  const ready = listing?.scope === scope && listing.current_path === path;
  const alreadyHere = items.every(item => item.rel_path.split('/').slice(0, -1).join('/') === path);
  const folders = ready ? listing.items.filter((item) => item.is_dir && !blocked(item.rel_path)) : [];
  return <DialogFrame title={tr('common.moveTitle', { count: items.length })} busy={busy} onClose={onClose} testId="drive-move-picker">
    <div className="mt-5 flex min-w-0 items-center gap-2 text-sm">
      <button type="button" data-dialog-initial aria-label={tr('common.moveRoot')} disabled={busy || !path} onClick={() => setPath('')} className="shrink-0 rounded-full px-3 py-2 text-[#0B57D0] hover:bg-[#E8F0FE] disabled:opacity-50">{tr('common.moveRoot')}</button>
      <ChevronRight className="h-4 w-4 shrink-0 text-[#747775]" />
      <span className="min-w-0 flex-1 break-all text-[#444746]">{path || '/'}</span>
      <button type="button" aria-label={tr('common.moveParent')} disabled={busy || !path} onClick={() => setPath(path.split('/').slice(0, -1).join('/'))} className="shrink-0 rounded-full p-2 text-[#444746] hover:bg-[#F0F4F9] disabled:opacity-50"><ArrowUp className="h-5 w-5" /></button>
    </div>
    <div className="mt-3 max-h-64 min-h-36 overflow-y-auto rounded-2xl border border-[#E1E3E1] p-2">
      {loadError ? <div role="alert" className="p-3 text-sm text-[#B3261E]">{displayMessage(loadError)}<button type="button" onClick={() => setRetry((old) => old + 1)} className="ml-3 text-[#0B57D0]">{tr('common.retry')}</button></div>
        : !ready ? <p role="status" className="p-3 text-sm text-[#747775]">{tr('app.text_7545b39503')}</p>
        : folders.length ? folders.map((folder) => <button key={folder.rel_path} type="button" data-drive-target={folder.rel_path} aria-label={folder.name} disabled={busy} onClick={() => setPath(folder.rel_path)} className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-sm text-[#1F1F1F] hover:bg-[#F0F4F9] disabled:opacity-50"><Folder className="h-5 w-5 shrink-0 text-[#0B57D0]" /><span className="min-w-0 flex-1 break-words">{folder.name}</span><ChevronRight className="h-4 w-4 shrink-0 text-[#747775]" /></button>)
        : <p className="p-3 text-sm text-[#747775]">{tr('common.noSubfolders')}</p>}
    </div>
    <DriveOperationResults results={results} />
    {error && <p role="alert" className="mt-4 rounded-xl bg-[#FCE8E6] p-3 text-sm text-[#B3261E]">{displayMessage(error)}</p>}
    <div className="mt-6 flex justify-end gap-2">
      <button type="button" disabled={busy} onClick={onClose} className="rounded-full px-5 py-2.5 text-sm text-[#444746] hover:bg-[#F0F4F9] disabled:opacity-50">{tr('app.text_3fd47edce4')}</button>
      <button type="button" disabled={busy || !ready || blocked(path) || alreadyHere} onClick={() => onMove(path)} className="rounded-full bg-[#0B57D0] px-5 py-2.5 text-sm font-medium text-white disabled:opacity-50">{busy ? tr('common.moving') : tr('common.moveHere')}</button>
    </div>
  </DialogFrame>;
}
