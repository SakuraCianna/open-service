import { useEffect, useRef, useState } from 'react';
import { Copy, FolderOpen, Upload } from 'lucide-react';
import { msg, tr } from '../i18n';
import { copyText } from '../utils/clipboard';
import { importedPathMatches, type ApplioPickRequest, type ApplioTarget } from '../utils/applioPicker';
import { ApplioFilePicker, type ApplioUploadResult } from './ApplioFilePicker';
import { Select } from './Select';

interface Props {
  userEmail: string;
  onUpload: (file: File, targetDir: string) => Promise<ApplioUploadResult>;
  onImported: () => Promise<void>;
  notify: (type: 'ok' | 'err', text: string) => void;
}

const targets = ['voice-model', 'index', 'inference-audio', 'dataset', 'batch-input'] as const;

export function ApplioImportPanel({ userEmail, onUpload, onImported, notify }: Props) {
  const [target, setTarget] = useState<ApplioTarget>('voice-model');
  const [request, setRequest] = useState<ApplioPickRequest | null>(null);
  const [imported, setImported] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const labels = {
    'voice-model': tr('applio.importModel'), index: tr('applio.importIndex'),
    'inference-audio': tr('applio.importAudio'), dataset: tr('applio.importDataset'),
    'batch-input': tr('applio.importBatch'),
  };
  const open = (source: 'drive' | 'upload') => setRequest({ target, source, requestId: crypto.randomUUID() });
  return <div data-testid="applio-offline-import" className="space-y-3">
    <div className="flex flex-wrap items-center gap-2">
      <Select aria-label={tr('applio.importType')} value={target} onChange={event => setTarget(event.target.value as ApplioTarget)}
        className="min-w-0 flex-1 basis-44 rounded-xl px-3 py-2 text-xs">
        {targets.map(value => <option key={value} value={value}>{labels[value]}</option>)}
      </Select>
      <button type="button" data-testid="applio-import-drive" onClick={() => open('drive')} className="inline-flex items-center gap-1.5 rounded-full bg-[#E8F0FE] px-3.5 py-2.5 text-xs text-[#0B57D0]">
        <FolderOpen className="h-3.5 w-3.5" />{tr('applio.importDrive')}</button>
      <button type="button" data-testid="applio-import-computer" onClick={() => open('upload')} className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2.5 text-xs text-[#0B57D0] hover:bg-[#E8F0FE]">
        <Upload className="h-3.5 w-3.5" />{tr('applio.pickerComputer')}</button>
    </div>
    {imported && <div className="flex min-w-0 items-center gap-2 rounded-xl bg-[#F0F4F9] px-3 py-2">
      <code data-testid="applio-import-result" className="min-w-0 flex-1 break-all text-[11px] text-[#444746]">{imported}</code>
      <button type="button" aria-label={tr('applio.copyImportedPath')} onClick={async () => { if (await copyText(imported)) notify('ok', msg('applio.text_33bda1973e')); }}
        className="shrink-0 rounded-full p-1.5 text-[#0B57D0]"><Copy className="h-3.5 w-3.5" /></button>
    </div>}
    {request && <ApplioFilePicker key={request.requestId} request={request} accountKey={`offline:${userEmail}`} isCurrent={() => mounted.current}
      onUpload={onUpload} onClose={() => setRequest(null)} onSelected={async path => {
        if (!mounted.current || !importedPathMatches(request.target, path)) throw new DOMException('Aborted', 'AbortError');
        setImported(path); setRequest(null);
        notify('ok', msg('applio.importComplete', { name: path.split('/').pop() || path }));
        await onImported();
      }} />}
  </div>;
}
