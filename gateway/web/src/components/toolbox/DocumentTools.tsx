import { tr, msg, apiMessage, displayMessage, useLocale } from "../../i18n";
import React, { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowRight, Check, FileText, FileUp, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { formatBytes } from '../../utils/sha256';

interface Props { notify: (type: 'ok' | 'err', text: string) => void }
type Format = 'docx' | 'pdf' | 'md';
const names: Record<Format, string> = { docx: 'Word', pdf: 'PDF', md: 'Markdown' };
interface Result { filename: string; output_rel_path: string; size: number; notice?: string }
interface Capabilities { available: boolean; max_input_bytes: number; notice?: string; message?: string; message_code?: string; message_params?: Record<string, unknown> }
const formatOf = (file: File | null): Format | null => {
  const extension = file?.name.split('.').pop()?.toLowerCase();
  return extension === 'docx' || extension === 'pdf' || extension === 'md' || extension === 'markdown' ? (extension === 'markdown' ? 'md' : extension) : null;
};

export const DocumentTools: React.FC<Props> = ({ notify }) => {
  useLocale();
  const [file, setFile] = useState<File | null>(null);
  const [target, setTarget] = useState<Format>('pdf');
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [checking, setChecking] = useState(true);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [preview, setPreview] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const xhr = useRef<XMLHttpRequest | null>(null);
  const alive = useRef(true);
  const capabilityRequest = useRef<AbortController | null>(null);
  const capabilitySequence = useRef(0);
  const source = formatOf(file);
  const check = async () => {
    capabilityRequest.current?.abort();
    const controller = new AbortController();
    capabilityRequest.current = controller;
    const sequence = ++capabilitySequence.current;
    let timedOut = false;
    setChecking(true);
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 10000);
    try {
      const response = await fetch('/api/toolbox/documents/capabilities', { signal: controller.signal });
      const data = await response.json(); if (!response.ok) throw new Error(apiMessage(data) || msg("documenttools.text_b597354a06"));
      controller.signal.throwIfAborted();
      if (alive.current && sequence === capabilitySequence.current) setCapabilities(data);
    } catch (error: any) {
      if (alive.current && sequence === capabilitySequence.current && (!controller.signal.aborted || timedOut)) {
        setCapabilities({ available: false, max_input_bytes: 32 * 1024 * 1024, message: timedOut ? msg("documenttools.text_7f3f9ba6f5") : error.name === 'SyntaxError' ? msg("documenttools.text_3cc9fd9db9") : error.message });
      }
    } finally {
      clearTimeout(timer);
      if (capabilityRequest.current === controller) capabilityRequest.current = null;
      if (alive.current && sequence === capabilitySequence.current) setChecking(false);
    }
  };
  useEffect(() => {
    alive.current = true;
    void check();
    return () => { alive.current = false; capabilitySequence.current++; capabilityRequest.current?.abort(); xhr.current?.abort(); };
  }, []);
  const choose = (next: File | undefined) => {
    if (!next) return;
    const kind = formatOf(next);
    if (!kind) { notify('err', msg("documenttools.text_584bd72799")); return; }
    if (next.size > (capabilities?.max_input_bytes || 32 * 1024 * 1024)) { notify('err', msg("documenttools.text_39bdf87a01")); return; }
    setFile(next); setResult(null); setPreview(false); setProgress(0);
    setTarget(kind === 'pdf' ? 'docx' : 'pdf');
  };
  const convert = () => {
    if (!file || !source || source === target) return;
    const body = new FormData(); body.append('file', file); body.append('target_format', target);
    const request = new XMLHttpRequest(); xhr.current = request;
    setRunning(true); setProgress(0); setResult(null);
    request.open('POST', '/api/toolbox/documents'); request.responseType = 'json'; request.timeout = 180000;
    request.upload.onprogress = (event) => { if (event.lengthComputable && alive.current) setProgress(Math.round(event.loaded / event.total * 100)); };
    request.onload = () => {
      if (!alive.current) return;
      setRunning(false);
      const data = request.response || {};
      if (request.status < 200 || request.status >= 300) { notify('err', apiMessage(data) || msg("documenttools.text_8f7e939e15")); return; }
      setResult(data); notify('ok', msg("documenttools.text_f13959cc0e"));
    };
    request.onerror = () => { if (alive.current) { setRunning(false); notify('err', msg("documenttools.text_bdcd002482")); } };
    request.ontimeout = () => { if (alive.current) { setRunning(false); notify('err', msg("documenttools.text_96c862a20e")); } };
    request.onabort = () => { if (alive.current) setRunning(false); };
    request.send(body);
  };
  const url = result ? '/api/drive/download?scope=personal&path=' + encodeURIComponent(result.output_rel_path) : '';
  return <div className="space-y-6">
    <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_minmax(260px,0.75fr)]">
      <section className={'flex min-h-72 flex-col justify-center rounded-2xl border-2 border-dashed p-6 sm:p-8 ' + (dragging ? 'border-[#0B57D0] bg-[#E8F0FE]' : 'border-[#D7DFEB] bg-[#F8FAFD]')}
        onDragOver={(event) => { event.preventDefault(); if (!running) setDragging(true); }} onDragLeave={() => setDragging(false)}
        onDrop={(event) => { event.preventDefault(); setDragging(false); if (!running) choose(event.dataTransfer.files[0]); }}>
        <input ref={input} type="file" accept=".docx,.pdf,.md,.markdown" className="hidden" onChange={(event) => { choose(event.target.files?.[0]); event.target.value = ''; }} />
        {!file ? <button disabled={running} onClick={() => input.current?.click()} className="flex flex-col items-center gap-3 text-center">
          <span className="mb-1 rounded-2xl bg-[#E8F0FE] p-4"><FileUp className="h-7 w-7 text-[#0B57D0]" /></span>
          <span className="text-lg font-medium">{tr("documenttools.text_f81c95741d")}</span><span className="text-sm text-[#5F6368]">{tr("documenttools.text_2423956db0")}</span>
          <span className="mt-3 text-xs text-[#80868B]">{tr("documenttools.text_ef881937f3")}</span>
        </button> : <div className="space-y-5">
          <div className="flex items-start gap-4"><span className="rounded-2xl bg-[#E8F0FE] p-3.5"><FileText className="h-7 w-7 text-[#0B57D0]" /></span>
            <div className="min-w-0 flex-1"><h3 className="break-words text-base font-medium">{file.name}</h3><p className="mt-2 text-sm text-[#80868B]">{source && names[source]} · {formatBytes(file.size)}</p></div>
            <button disabled={running} onClick={() => { setFile(null); setResult(null); }} className="rounded-full p-2 text-[#80868B] hover:bg-white disabled:opacity-30" aria-label={tr("documenttools.text_f31ecf6820")}><X className="h-4 w-4" /></button>
          </div>
          <div className="flex items-center gap-3 text-sm text-[#5F6368]"><span className="rounded-full bg-white px-4 py-2">{source && names[source]}</span><ArrowRight className="h-4 w-4 text-[#80868B]" /><span className="rounded-full bg-[#E8F0FE] px-4 py-2 font-medium text-[#0B57D0]">{names[target]}</span></div>
          <button disabled={running} onClick={() => input.current?.click()} className="text-sm text-[#0B57D0] disabled:opacity-40">{tr("documenttools.text_5f32fef901")}</button>
        </div>}
      </section>
      <section className="rounded-2xl border border-[#E0E4EB] p-5 sm:p-6">
        <h3 className="mb-4 text-sm font-medium">{tr("documenttools.text_1e51da33ee")}</h3>
        <div className="space-y-2">{(['pdf', 'docx', 'md'] as const).map((kind) => <button key={kind} disabled={kind === source || running} onClick={() => { setTarget(kind); setResult(null); }}
          className={'flex w-full items-center justify-between rounded-xl border px-4 py-3.5 text-left disabled:opacity-35 ' + (target === kind ? 'border-[#0B57D0] bg-[#E8F0FE] text-[#0B57D0]' : 'border-[#E0E4EB] bg-white text-[#444746]')}>
          <span className="text-sm font-medium">{names[kind]}</span><span className="font-mono-google text-xs">{kind === source ? tr("documenttools.text_d269b54916") : '.' + kind}</span>
        </button>)}</div>
        <button disabled={checking || !capabilities?.available || !file || running || source === target} onClick={convert}
          className="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-full bg-[#0B57D0] px-5 py-3 text-sm font-medium text-white hover:bg-[#0842A0] disabled:opacity-40">
          {running ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <ArrowRight className="h-4 w-4" />}{running ? progress < 100 ? tr("documenttools.text_3b91af90e9") + progress + '%' : tr("documenttools.text_88bbfb5a91") : tr("documenttools.text_e1312a9442")}
        </button>
        {running && <button onClick={() => xhr.current?.abort()} className="mt-3 w-full py-1 text-xs text-[#80868B]">{tr("documenttools.text_fdc423587f")}</button>}
      </section>
    </div>
    {checking && <p role="status" className="inline-flex items-center gap-2 text-xs text-[#80868B]"><LoaderCircle className="h-3.5 w-3.5 animate-spin" />{tr("documenttools.text_e642091d61")}</p>}
    {!checking && !capabilities?.available && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[#FFF8E6] p-4 text-sm text-[#7C5E10]"><p className="min-w-0 flex-1 basis-48 break-words">{displayMessage(apiMessage(capabilities, 'message')) || tr("documenttools.text_b597354a06")}</p><button type="button" className="inline-flex shrink-0 items-center gap-1" onClick={() => void check()}><RefreshCw className="h-3.5 w-3.5" />{tr("documenttools.text_b8784c8dd5")}</button></div>}
    <p className="text-xs leading-6 text-[#80868B]">{tr("documenttools.text_b79c991bd3")}</p>
    {result && <section className="rounded-2xl border border-[#CEEAD6] bg-[#F3FAF5] p-5">
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex w-full min-w-0 items-start gap-3 sm:w-auto sm:flex-1">
          <span className="shrink-0 rounded-full bg-[#CEEAD6] p-2"><Check className="h-5 w-5 text-[#188038]" /></span>
          <div className="min-w-0 flex-1"><h3 className="break-words text-sm font-medium">{result.filename}</h3><p className="mt-1 text-xs text-[#5F6368]">{formatBytes(result.size)}{' '}{tr("documenttools.text_ad04f80791")}</p></div>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {target === 'pdf' && <button onClick={() => setPreview((old) => !old)} className="rounded-full bg-white px-4 py-2.5 text-sm text-[#188038]">{preview ? tr("documenttools.text_d625638c3e") : tr("documenttools.text_13d61fea9f")}</button>}
          <a href={url} download={result.filename} className="inline-flex items-center gap-2 rounded-full bg-[#188038] px-5 py-2.5 text-sm text-white"><ArrowDownToLine className="h-4 w-4" />{tr("documenttools.text_4673a23061")}</a>
        </div>
      </div>
      {preview && target === 'pdf' && <iframe title={tr("documenttools.text_1e5ce0d0c1")} src={url + '&inline=1#view=FitH'} className="mt-5 h-[520px] w-full rounded-xl border border-[#DADCE0] bg-white" />}
    </section>}
  </div>;
};
