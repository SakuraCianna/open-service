import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, ChevronRight, File, Folder, LoaderCircle, Upload } from 'lucide-react';
import { apiMessage, displayMessage, msg, tr, useLocale } from '../i18n';
import type { FileItem, ListFilesResponse } from '../types';
import { DialogFrame } from './ConfirmDialog';
import { allowedPickerFile, audioExtensions, importedPathMatches, importKind, isDirectoryTarget, safeDrivePath, type ApplioPickRequest } from '../utils/applioPicker';

export interface ApplioUploadResult { rel_path: string; filename?: string }
interface Props {
  request: ApplioPickRequest;
  accountKey: string;
  isCurrent: () => boolean;
  onUpload: (file: File, target: string) => Promise<ApplioUploadResult>;
  onSelected: (path: string) => Promise<void>;
  onClose: () => void;
}

export function ApplioFilePicker({ request, accountKey, isCurrent, onUpload, onSelected, onClose }: Props) {
  useLocale();
  const directory = isDirectoryTarget(request.target);
  const [source, setSource] = useState(request.source);
  const [path, setPath] = useState('');
  const [listing, setListing] = useState<ListFilesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [uploadCount, setUploadCount] = useState<{ current: number; total: number } | null>(null);
  const mounted = useRef(true);
  const pending = useRef(false);
  const operation = useRef<AbortController | null>(null);
  const localInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const current = () => mounted.current && isCurrent();
  useEffect(() => {
    mounted.current = true;
    folderInput.current?.setAttribute('webkitdirectory', '');
    return () => { mounted.current = false; operation.current?.abort(); };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setListing(null); setLoadError(null);
    if (source !== 'drive') return;
    void fetch(`/api/drive/files?scope=personal&path=${encodeURIComponent(path)}`, { signal: controller.signal })
      .then(async response => {
        const data = await response.json();
        if (controller.signal.aborted || !current()) return;
        if (!response.ok) throw new Error(apiMessage(data) || msg('app.text_6ae2f82b9d'));
        if (data.scope !== 'personal' || data.current_path !== path) throw new Error(msg('app.text_6ae2f82b9d'));
        setListing(data);
      }).catch(cause => { if (!controller.signal.aborted && current()) setLoadError(cause.message); });
    return () => controller.abort();
  }, [path, accountKey, source, retry]);

  const json = async (url: string, options: RequestInit, signal?: AbortSignal) => {
    const response = await fetch(url, { ...options, signal });
    const data = await response.json();
    if (!response.ok || data.ok === false) throw new Error(apiMessage(data) || msg('applio.pickerFailed'));
    return data;
  };
  const importAndSelect = async (sourcePath: string, controller: AbortController) => {
    const result = await json('/api/applio/import', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: importKind(request.target), path: sourcePath }) }, controller.signal);
    if (!current() || controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!importedPathMatches(request.target, result.rel_path) || Boolean(result.is_dir) !== directory) throw new Error(msg('applio.pickerFailed'));
    return result.rel_path as string;
  };
  const perform = async (work: (controller: AbortController) => Promise<string>) => {
    if (pending.current || !current()) return;
    pending.current = true;
    const controller = new AbortController(); operation.current = controller;
    setBusy(true); setError(null);
    try {
      const selected = await work(controller);
      if (current() && !controller.signal.aborted) await onSelected(selected);
    } catch (cause: any) {
      if (current() && cause.name !== 'AbortError') setError(cause.message || msg('applio.pickerFailed'));
    } finally {
      pending.current = false;
      if (operation.current === controller) operation.current = null;
      if (current()) { setBusy(false); setUploadCount(null); }
    }
  };
  const choose = (itemPath: string) => {
    if (!safeDrivePath(itemPath)) return;
    void perform(controller => importAndSelect(itemPath, controller));
  };
  const upload = (files: File[]) => {
    if (!files.length) return;
    const names = files.map(file => directory ? file.webkitRelativePath : file.name);
    const invalid = names.find(name => !safeDrivePath(name) || !allowedPickerFile(request.target, name));
    if (invalid || new Set(names).size !== names.length || (!directory && files.length !== 1)) {
      setError(msg(directory ? 'applio.pickerInvalidFolder' : 'applio.pickerInvalidFile', { name: invalid || names[0] })); return;
    }
    if (directory && (names.some(name => name.split('/').length < 2) || new Set(names.map(name => name.split('/')[0])).size !== 1)) {
      setError(msg('applio.pickerInvalidFolder', { name: names[0] })); return;
    }
    void perform(async controller => {
      const scratch = `.applio-imports/${crypto.randomUUID()}`;
      let sourcePath = '';
      try {
        for (let index = 0; index < files.length; index++) {
          if (!current() || controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          setUploadCount({ current: index + 1, total: files.length });
          const parent = directory ? names[index].split('/').slice(0, -1).join('/') : '';
          const saved = await onUpload(files[index], scratch + (parent ? '/' + parent : ''));
          if (!safeDrivePath(saved.rel_path) || !saved.rel_path.startsWith(scratch + '/')) throw new Error(msg('applio.pickerFailed'));
          if (!directory) sourcePath = saved.rel_path;
        }
        setUploadCount(null);
        if (directory) sourcePath = scratch + '/' + names[0].split('/')[0];
        if (!current() || controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        return await importAndSelect(sourcePath, controller);
      } finally {
        // Delete only this request's own temporary uploads, with the same account.
        if (isCurrent()) {
          await fetch('/api/drive/item?' + new URLSearchParams({ scope: 'personal', path: scratch }),
            { method: 'DELETE' }).catch(() => {});
        }
      }
    });
  };
  const title = request.target === 'index' ? tr('applio.pickerIndex') : directory ? tr('applio.pickerFolder')
    : request.target === 'inference-audio' ? tr('applio.pickerAudio') : tr('applio.pickerModel');
  const ready = listing?.scope === 'personal' && listing.current_path === path;
  const entries = ready ? [...listing.items].sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name)) : [];
  const extensions = request.target === 'index' ? ['index'] : request.target === 'voice-model' ? ['pth', 'onnx']
    : request.target === 'blend-a' || request.target === 'blend-b' ? ['pth'] : audioExtensions;
  return <DialogFrame title={title} busy={busy} onClose={onClose} testId="applio-file-picker">
    <div className="mt-4 flex gap-1 rounded-full bg-[#F0F4F9] p-1">
      {(['drive', 'upload'] as const).map(mode => <button key={mode} type="button" disabled={busy} aria-pressed={source === mode}
        onClick={() => { setSource(mode); setError(null); }} className={`flex-1 rounded-full px-4 py-2 text-sm ${source === mode ? 'bg-white font-medium text-[#0B57D0] shadow-sm' : 'text-[#444746]'}`}>
        {tr(mode === 'drive' ? 'applio.pickerDrive' : 'applio.pickerComputer')}</button>)}
    </div>
    {source === 'drive' ? <>
      <div className="mt-4 flex min-w-0 items-center gap-2 text-sm">
        <button type="button" data-dialog-initial disabled={busy || !path} onClick={() => setPath('')} className="shrink-0 rounded-full px-2 py-2 text-[#0B57D0] disabled:opacity-50">{tr('applio.pickerDrive')}</button>
        <ChevronRight className="h-4 w-4 shrink-0 text-[#747775]" /><span className="min-w-0 flex-1 break-all text-[#444746]">{path || '/'}</span>
        <button type="button" disabled={busy || !path} aria-label={tr('common.moveParent')} onClick={() => setPath(path.split('/').slice(0, -1).join('/'))} className="shrink-0 rounded-full p-2 text-[#444746] disabled:opacity-50"><ArrowUp className="h-5 w-5" /></button>
      </div>
      <div className="mt-2 max-h-72 min-h-40 overflow-y-auto rounded-2xl border border-[#C4C7C5] p-2">
        {loadError ? <div role="alert" className="p-3 text-sm text-[#B3261E]">{displayMessage(loadError)} <button type="button" onClick={() => setRetry(value => value + 1)} className="text-[#0B57D0]">{tr('common.retry')}</button></div>
          : !ready ? <p role="status" className="p-3 text-sm text-[#747775]">{tr('app.text_7545b39503')}</p>
          : entries.length ? entries.map((item: FileItem) => {
            const available = safeDrivePath(item.rel_path) && (item.is_dir || !directory && allowedPickerFile(request.target, item.name));
            return <button key={item.rel_path} type="button" data-picker-path={item.rel_path} disabled={busy || !available}
              onClick={() => item.is_dir ? setPath(item.rel_path) : choose(item.rel_path)}
              className="flex w-full min-w-0 items-center gap-3 rounded-xl px-3 py-3 text-left text-sm text-[#1F1F1F] hover:bg-[#F0F4F9] disabled:opacity-40">
              {item.is_dir ? <Folder className="h-5 w-5 shrink-0 text-[#0B57D0]" /> : <File className="h-5 w-5 shrink-0 text-[#5F6368]" />}
              <span className="min-w-0 flex-1 break-words">{item.name}</span>{item.is_dir && <ChevronRight className="h-4 w-4 shrink-0 text-[#747775]" />}
            </button>;
          }) : <p className="p-3 text-sm text-[#747775]">{tr('applio.pickerEmpty')}</p>}
      </div>
    </> : <div className="mt-4 flex min-h-44 flex-col items-center justify-center rounded-2xl border border-dashed border-[#8895A7] p-6">
      <Upload className="h-7 w-7 text-[#0B57D0]" />
      <button type="button" disabled={busy} onClick={() => directory ? folderInput.current?.click() : localInput.current?.click()}
        className="mt-4 rounded-full bg-[#D3E3FD] px-5 py-2.5 text-sm font-medium text-[#041E49] disabled:opacity-50">{tr(directory ? 'applio.pickerUploadFolder' : 'app.chooseFiles')}</button>
    </div>}
    <input ref={localInput} type="file" accept={extensions.map(extension => '.' + extension).join(',')} className="hidden" onChange={event => { upload(Array.from(event.target.files || [])); event.target.value = ''; }} />
    <input ref={folderInput} type="file" multiple className="hidden" onChange={event => { upload(Array.from(event.target.files || [])); event.target.value = ''; }} />
    {error && <p role="alert" className="mt-4 break-words rounded-xl bg-[#FCE8E6] p-3 text-sm text-[#B3261E]">{displayMessage(error)}</p>}
    <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
      {busy && <span role="status" className="mr-auto inline-flex items-center gap-2 text-sm text-[#5F6368]"><LoaderCircle className="h-4 w-4 animate-spin" />{uploadCount ? tr('applio.pickerUploading', uploadCount) : tr('applio.pickerChecking')}</span>}
      <button type="button" disabled={busy} onClick={onClose} className="rounded-full px-4 py-2.5 text-sm text-[#444746] disabled:opacity-50">{tr('app.text_3fd47edce4')}</button>
      {source === 'drive' && directory && <button type="button" disabled={busy || !ready || !safeDrivePath(path)} onClick={() => choose(path)} className="inline-flex items-center gap-2 rounded-full bg-[#0B57D0] px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50"><Check className="h-4 w-4" />{tr('applio.pickerUseFolder')}</button>}
    </div>
  </DialogFrame>;
}
