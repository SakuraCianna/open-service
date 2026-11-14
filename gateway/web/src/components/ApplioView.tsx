import { tr, msg, apiMessage, displayMessage, useLocale } from "../i18n";
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, ExternalLink, Globe, LoaderCircle, Lock, Share2, Upload, X } from 'lucide-react';
import { formatBytes } from '../utils/sha256';
import { copyText } from '../utils/clipboard';
import { ApplioFilePicker, type ApplioUploadResult } from './ApplioFilePicker';
import { importedPathMatches, readPickRequest, type ApplioPickRequest } from '../utils/applioPicker';

interface ModelEntry {
  name: string;
  rel_path: string;
  scope: string;
  size: number;
  origin?: 'downloaded' | 'private';
  published?: boolean;
  can_publish?: boolean;
  model_id?: string;
}

interface Workspace {
  occupied_by_email: string | null;
  gradio_running: boolean;
  runtime_state?: 'starting' | 'initializing' | 'ready' | 'stopped' | 'failed' | 'unknown';
  runtime_id?: string | null;
  container_status: string;
  container_note: string;
  container_status_code?: string;
  container_status_params?: Record<string, unknown>;
  container_note_code?: string;
  container_note_params?: Record<string, unknown>;
  models: ModelEntry[];
}

interface Props {
  userEmail: string;
  notify: (type: 'ok' | 'err', text: string) => void;
  onQuickUpload: (file: File, targetDir: string) => Promise<ApplioUploadResult>;
  pendingAudio?: { ownerEmail: string; path: string; requestId: string } | null;
  onAudioHandled?: (requestId: string) => void;
}

type RuntimeAction = 'start_docker' | 'stop_docker';
const gradioUrl = '/applio/gradio/';

export const ApplioView: React.FC<Props> = ({ userEmail, notify, onQuickUpload, pendingAudio, onAudioHandled }) => {
  useLocale();
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [loading, setLoading] = useState(true);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [runtimeAction, setRuntimeAction] = useState<RuntimeAction | null>(null);
  const [frameRuntime, setFrameRuntime] = useState<{ ownerEmail: string; runtimeId: string } | null>(null);
  const [sharingOpen, setSharingOpen] = useState(false);
  const [modelUrl, setModelUrl] = useState('');
  const [modelOperation, setModelOperation] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [picker, setPicker] = useState<(ApplioPickRequest & { owner: string; runtime: string }) | null>(null);
  const pickerRef = useRef(picker);
  pickerRef.current = picker;
  const pickerDelivery = useRef<{ finish: (ok: boolean) => void; cancel: () => void } | null>(null);
  const mounted = useRef(true);
  const requests = useRef(new Set<AbortController>());
  const workspaceRequest = useRef<AbortController | null>(null);
  const actionInFlight = useRef(false);
  const autoStartAttempted = useRef(false);
  const frameSuppressed = useRef(false);
  const modelUpload = useRef<HTMLInputElement>(null);
  const nativeFrame = useRef<HTMLIFrameElement>(null);
  const handoffCallbacks = useRef({ notify, onAudioHandled });
  handoffCallbacks.current = { notify, onAudioHandled };
  const ownsRuntime = workspace?.occupied_by_email === userEmail;
  const occupiedByOther = Boolean(workspace?.occupied_by_email && !ownsRuntime);

  const requestJson = useCallback(async (url: string, options: RequestInit = {}, controller = new AbortController()) => {
    requests.current.add(controller);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      const data = await response.json().catch(() => { throw new Error(msg("applio.text_2bedc2db6f")); });
      controller.signal.throwIfAborted();
      if (!mounted.current) throw new DOMException(tr("applio.text_2bc1a443c8"), 'AbortError');
      if (!response.ok || data.ok === false) throw new Error(apiMessage(data) || msg("applio.text_ef10fc2a95", { p0: response.status }));
      return data;
    } finally {
      requests.current.delete(controller);
    }
  }, []);

  const loadWorkspace = useCallback(async (force = false) => {
    if (workspaceRequest.current && !force) return;
    workspaceRequest.current?.abort();
    const controller = new AbortController();
    workspaceRequest.current = controller;
    try {
      const data: Workspace = await requestJson('/api/applio/workspace', {}, controller);
      setFrameRuntime((previous) => {
        if (frameSuppressed.current || data.occupied_by_email !== userEmail || data.runtime_state === 'stopped' || data.runtime_state === 'failed') return null;
        if (data.gradio_running) {
          const runtimeId = data.runtime_id || previous?.runtimeId || 'legacy';
          return previous?.ownerEmail === userEmail && previous.runtimeId === runtimeId ? previous : { ownerEmail: userEmail, runtimeId };
        }
        // A slow health probe must not discard the native app's inputs or queue connection.
        if (data.runtime_id && data.runtime_id !== previous?.runtimeId) return null;
        return previous?.ownerEmail === userEmail ? previous : null;
      });
      setWorkspace(data);
      setWorkspaceError(null);
    } catch (error: any) {
      if (mounted.current && !controller.signal.aborted) setWorkspaceError(error.message || msg("applio.text_1d0cdf7e25"));
    } finally {
      if (workspaceRequest.current === controller) workspaceRequest.current = null;
      if (mounted.current && !controller.signal.aborted) setLoading(false);
    }
  }, [requestJson, userEmail]);

  useEffect(() => {
    mounted.current = true;
    void loadWorkspace();
    const timer = setInterval(() => { void loadWorkspace(); }, 5000);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      for (const controller of requests.current) controller.abort();
      requests.current.clear();
      workspaceRequest.current = null;
    };
  }, [loadWorkspace]);

  const controlRuntime = useCallback(async (action: RuntimeAction) => {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    // A deliberate release must not be undone by the next workspace poll.
    autoStartAttempted.current = true;
    setRuntimeAction(action);
    setRuntimeError(null);
    frameSuppressed.current = action === 'stop_docker';
    if (action === 'stop_docker') setFrameRuntime(null);
    try {
      await requestJson('/api/applio/runtime', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (action === 'stop_docker') setFrameRuntime(null);
      await loadWorkspace(true);
    } catch (error: any) {
      if (action === 'stop_docker') frameSuppressed.current = false;
      if (mounted.current && error.name !== 'AbortError') setRuntimeError(error.message || msg("applio.text_608e2da1bf"));
    } finally {
      actionInFlight.current = false;
      if (mounted.current) setRuntimeAction(null);
    }
  }, [loadWorkspace, requestJson]);

  useEffect(() => {
    if (!workspace || workspaceError || workspace.runtime_state === 'unknown' || workspace.occupied_by_email || autoStartAttempted.current) return;
    void controlRuntime('start_docker');
  }, [workspace, workspaceError, controlRuntime]);

  const modelAction = async (action: 'download' | 'publish' | 'unpublish', model?: ModelEntry) => {
    setModelError(null);
    setModelOperation(action === 'download' ? 'download' : `${model?.scope}:${model?.rel_path}`);
    try {
      const body = action === 'download' ? { url: modelUrl.trim() } : action === 'publish' ? { rel_path: model?.rel_path } : { model_id: model?.model_id };
      const data = await requestJson(`/api/applio/models/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (action === 'download') setModelUrl('');
      notify('ok', apiMessage(data, 'message') || (action === 'download' ? msg("applio.text_ae3d5c8827") : action === 'publish' ? msg("applio.text_d6541130cd") : msg("applio.text_c9e3e95e58")));
      await loadWorkspace(true);
    } catch (error: any) {
      if (mounted.current && error.name !== 'AbortError') setModelError(error.message || msg("applio.text_4c1015026d"));
    } finally {
      if (mounted.current) setModelOperation(null);
    }
  };

  const uploadPrivateModel = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true); setModelError(null);
    try {
      await onQuickUpload(file, 'applio/models');
      if (mounted.current) await loadWorkspace(true);
    } catch (error: any) {
      if (mounted.current && error.name !== 'AbortError') setModelError(error.message || msg("applio.text_219481a6dd"));
    } finally {
      if (mounted.current) setUploading(false);
    }
  };

  const startupError = !workspace?.gradio_running && (workspace?.runtime_state === 'failed' || workspace?.runtime_state === 'unknown')
    ? apiMessage(workspace, 'container_note') || apiMessage(workspace, 'container_status') : null;
  const error = runtimeError || workspaceError || startupError;
  const busy = Boolean(runtimeAction || modelOperation || uploading);
  const running = ownsRuntime && workspace?.gradio_running;
  const showFrame = ownsRuntime && frameRuntime?.ownerEmail === userEmail;
  const pickerContext = useRef({ owner: userEmail, runtime: frameRuntime?.runtimeId, show: showFrame });
  pickerContext.current = { owner: userEmail, runtime: frameRuntime?.runtimeId, show: showFrame };
  const retryStatus = Boolean(workspaceError || workspace?.runtime_state === 'unknown');
  const canStart = !loading && !occupiedByOther && !runtimeAction && (retryStatus || !ownsRuntime || startupError || workspace?.runtime_state === 'stopped');

  useEffect(() => {
    setPicker(null);
    const receive = (event: MessageEvent) => {
      if (!showFrame || !frameRuntime?.runtimeId || event.origin !== location.origin || event.source !== nativeFrame.current?.contentWindow) return;
      const request = readPickRequest(event.data);
      if (request && !pickerRef.current) {
        const next = { ...request, owner: userEmail, runtime: frameRuntime.runtimeId };
        pickerRef.current = next;
        setPicker(next);
      } else if (event.data?.type === 'open-service:file-selected' && pickerRef.current
        && event.data.requestId === pickerRef.current.requestId && event.data.target === pickerRef.current.target && typeof event.data.ok === 'boolean') {
        pickerDelivery.current?.finish(event.data.ok);
      }
    };
    window.addEventListener('message', receive);
    return () => {
      window.removeEventListener('message', receive);
      pickerDelivery.current?.cancel();
      pickerDelivery.current = null;
      pickerRef.current = null;
    };
  }, [userEmail, frameRuntime?.runtimeId, showFrame]);

  const pickerIsCurrent = (selected: NonNullable<typeof picker>) => mounted.current && pickerContext.current.show
    && pickerContext.current.owner === selected.owner && pickerContext.current.runtime === selected.runtime;
  const closePicker = () => {
    const selected = pickerRef.current;
    if (selected && pickerIsCurrent(selected)) nativeFrame.current?.contentWindow?.postMessage({
      type: 'open-service:file-picked', requestId: selected.requestId, target: selected.target, cancelled: true,
    }, location.origin);
    pickerDelivery.current?.cancel(); pickerDelivery.current = null;
    pickerRef.current = null; setPicker(null);
  };
  const deliverPickedFile = (path: string) => {
    const selected = pickerRef.current;
    if (!selected || !pickerIsCurrent(selected) || !importedPathMatches(selected.target, path)) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (ok: boolean, aborted = false) => {
        if (done) return;
        done = true; clearInterval(timer); clearTimeout(timeout); pickerDelivery.current = null;
        if (ok && pickerIsCurrent(selected)) {
          pickerRef.current = null; setPicker(null); void loadWorkspace(true); resolve();
        } else reject(aborted ? new DOMException('Aborted', 'AbortError') : new Error(msg('applio.pickerSelectionFailed')));
      };
      const send = () => {
        if (!pickerIsCurrent(selected)) { finish(false, true); return; }
        nativeFrame.current?.contentWindow?.postMessage({ type: 'open-service:file-picked', requestId: selected.requestId, target: selected.target, path }, location.origin);
      };
      const timer = setInterval(send, 700);
      const timeout = setTimeout(() => finish(false), 30000);
      pickerDelivery.current = { finish, cancel: () => finish(false, true) };
      send();
    });
  };

  useEffect(() => {
    if (!pendingAudio || pendingAudio.ownerEmail !== userEmail || !showFrame || !running) return;
    const request = pendingAudio;
    let finished = false;
    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      clearTimeout(timeout);
      handoffCallbacks.current.notify(ok ? 'ok' : 'err', msg(ok ? 'applio.uvrAudioSelected' : 'applio.uvrAudioFailed'));
      handoffCallbacks.current.onAudioHandled?.(request.requestId);
    };
    const send = () => nativeFrame.current?.contentWindow?.postMessage({
      type: 'open-service:uvr-select', requestId: request.requestId, path: request.path,
    }, window.location.origin);
    const receive = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== nativeFrame.current?.contentWindow) return;
      if (event.data?.type === 'open-service:uvr-selected' && event.data.requestId === request.requestId && typeof event.data.ok === 'boolean') finish(event.data.ok);
    };
    window.addEventListener('message', receive);
    const timer = setInterval(send, 700);
    const timeout = setTimeout(() => finish(false), 30000);
    send();
    return () => { finished = true; clearInterval(timer); clearTimeout(timeout); window.removeEventListener('message', receive); };
  }, [pendingAudio, userEmail, showFrame, running, frameRuntime?.runtimeId]);
  const modelGroups = [
    { scope: 'personal', title: tr('applio.myModels'), empty: tr('applio.myModelsEmpty'), icon: Lock },
    { scope: 'public', title: tr('applio.publicLibrary'), empty: tr('applio.publicLibraryEmpty'), icon: Globe },
  ];

  return <section className="flex h-[calc(100dvh-96px)] min-h-[560px] flex-col gap-3 md:h-[calc(100dvh-112px)]" aria-label={tr("applio.text_19a80c81ff")}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <h2 className="text-base font-medium text-[#1F1F1F]">Applio</h2>
        <span className={'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] ' + (running ? 'bg-[#E6F4EA] text-[#137333]' : error ? 'bg-[#FCE8E6] text-[#B3261E]' : 'bg-[#E8F0FE] text-[#0B57D0]')}>
          <span className={'h-1.5 w-1.5 rounded-full ' + (running ? 'bg-[#34A853]' : error ? 'bg-[#EA4335]' : 'bg-[#0B57D0]')} />
          {runtimeAction === 'start_docker' ? tr("applio.text_33439d2631") : runtimeAction === 'stop_docker' ? tr("applio.text_da71203eca") : running ? tr("applio.text_1f0eb99b7e") : occupiedByOther ? tr("applio.text_fa48e89389") : loading ? tr("applio.text_694186911a") : workspace?.container_status || tr("applio.text_5f2ed701d8")}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button type="button" aria-expanded={sharingOpen} aria-controls="applio-model-sharing" onClick={() => setSharingOpen((open) => !open)} className="inline-flex items-center gap-1.5 rounded-full bg-white px-3.5 py-2 text-[#444746] hover:bg-[#E8F0FE]"><Share2 className="h-3.5 w-3.5" />{tr("applio.text_c5a654372c")}</button>
        {ownsRuntime && <button type="button" disabled={Boolean(runtimeAction)} onClick={() => { void controlRuntime('stop_docker'); }} className="rounded-full bg-white px-3.5 py-2 text-[#B3261E] disabled:opacity-40">{tr("applio.text_cc3d94550a")}</button>}
        {showFrame && <a href="/applio" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-full bg-[#D3E3FD] px-3.5 py-2 text-[#041E49]"><ExternalLink className="h-3.5 w-3.5" />{tr("applio.text_1a1281a5e5")}</a>}
      </div>
    </div>

    {sharingOpen && <section id="applio-model-sharing" className="max-h-[65dvh] shrink-0 space-y-4 overflow-y-auto rounded-2xl border border-[#E1E3E1] bg-white p-4 sm:p-5" aria-label={tr("applio.text_c5a654372c")}>
      <div className="flex items-start justify-between gap-3">
        <h3 className="text-sm font-medium text-[#1F1F1F]">{tr("applio.text_c5a654372c")}</h3>
        <button type="button" aria-label={tr("applio.text_33d0d8d3f3")} onClick={() => setSharingOpen(false)} className="rounded-full p-1 text-[#747775]"><X className="h-4 w-4" /></button>
      </div>
      <form onSubmit={(event) => { event.preventDefault(); void modelAction('download'); }} className="flex flex-wrap gap-2">
        <label htmlFor="applio-model-url" className="w-full text-xs text-[#444746]">{tr("applio.text_231d381a77")}</label>
        <input id="applio-model-url" type="url" required value={modelUrl} onChange={(event) => setModelUrl(event.target.value)} placeholder={tr("applio.text_5f67b241b4")} className="min-w-0 flex-1 basis-52 rounded-xl border border-[#E1E3E1] bg-[#F8FAFD] px-3 py-2.5 text-xs" />
        <button type="submit" disabled={!modelUrl.trim() || !running || busy} className="rounded-full bg-[#0B57D0] px-4 py-2.5 text-xs text-white disabled:opacity-40">{modelOperation === 'download' ? tr("applio.text_369ca5e19c") : tr("applio.text_bac3414011")}</button>
      </form>
      <div className="flex flex-wrap items-center gap-3">
        <input ref={modelUpload} type="file" accept=".pth,.index" className="hidden" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; void uploadPrivateModel(file); }} />
        <button type="button" disabled={busy} onClick={() => modelUpload.current?.click()} className="inline-flex items-center gap-1.5 text-xs text-[#0B57D0] disabled:opacity-40"><Upload className="h-3.5 w-3.5" />{uploading ? tr("applio.text_6148b38691") : tr("applio.text_2af889e140")}</button>
      </div>
      {modelError && <p role="alert" className="rounded-xl bg-[#FCE8E6] p-3 text-xs text-[#B3261E] break-words">{displayMessage(modelError)}</p>}
      <div className="grid gap-5 md:grid-cols-2">
        {modelGroups.map((group) => <section key={group.scope} data-model-group={group.scope} className="min-w-0 space-y-3" aria-label={group.title}>
          <h4 className="flex items-center gap-2 text-xs font-medium text-[#444746]"><group.icon aria-hidden="true" className="h-4 w-4" />{group.title}</h4>
          {!workspace?.models.some((model) => model.scope === group.scope) && <p className="py-5 text-center text-xs text-[#747775]">{group.empty}</p>}
          {workspace?.models.filter((model) => model.scope === group.scope).map((model) => {
            const shared = model.scope === 'public' || Boolean(model.published);
            const status = model.scope === 'public' ? tr('applio.text_9e96dbfd9f') : model.published ? tr('applio.text_fe57286e76') : model.origin === 'downloaded' ? tr('applio.text_c1c9410e39') : tr('applio.text_e57dff6a1a');
            const canToggle = model.scope === 'personal' && (model.can_publish || model.published && model.model_id);
            return <div key={`${model.scope}:${model.rel_path}`} data-model-key={`${model.scope}:${model.rel_path}`} className="space-y-3 rounded-xl border border-[#E1E3E1] bg-[#F8FAFD] p-3">
              <div className="flex min-w-0 items-start gap-2">
                <span role="img" aria-label={status} title={status} className={'mt-0.5 shrink-0 ' + (shared ? 'text-[#0B57D0]' : 'text-[#747775]')}>{shared ? <Globe aria-hidden="true" className="h-4 w-4" /> : <Lock aria-hidden="true" className="h-4 w-4" />}</span>
                <span className="min-w-0 flex-1 break-words text-xs font-medium text-[#1F1F1F]">{model.name}</span>
                <span className="shrink-0 text-[11px] text-[#747775]">{formatBytes(model.size)}</span>
              </div>
              <div className="flex min-w-0 items-center gap-2">
                <code className="min-w-0 flex-1 break-all text-[11px] text-[#5F6368]">{model.rel_path}</code>
                <button type="button" aria-label={tr('applio.copyModelPath', { name: model.name })} title={tr('applio.text_dc55b16987')}
                  onClick={async () => { if (await copyText(model.rel_path)) notify('ok', msg('applio.text_33bda1973e')); }} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#0B57D0] hover:bg-[#E8F0FE]"><Copy aria-hidden="true" className="h-3.5 w-3.5" /></button>
              </div>
              {canToggle && <div className="flex items-center justify-end gap-2">
                <span className="text-[11px] text-[#5F6368]">{tr('applio.publicAccess')}</span>
                <button type="button" role="switch" aria-checked={Boolean(model.published)} aria-label={tr('applio.publishModel', { name: model.name })}
                  title={model.published ? tr('applio.text_08d6149de2') : tr('applio.text_2428d14c8f')}
                  disabled={busy || Boolean(model.published && !model.model_id) || !model.published && !model.can_publish}
                  onClick={() => { void modelAction(model.published ? 'unpublish' : 'publish', model); }}
                  className={'flex h-6 w-10 shrink-0 items-center rounded-full p-0.5 transition-colors disabled:opacity-40 ' + (model.published ? 'bg-[#0B57D0]' : 'bg-[#DADCE0]')}>
                  <span className={'h-5 w-5 rounded-full bg-white shadow-sm transition-transform ' + (model.published ? 'translate-x-4' : '')} />
                </button>
              </div>}
            </div>;
          })}
        </section>)}
      </div>
    </section>}

    {showFrame ? <>
      {error && <p role="alert" className="rounded-xl bg-[#FCE8E6] p-3 text-xs text-[#B3261E]">{displayMessage(error)}</p>}
      {!running && !error && <p role="status" className="rounded-xl bg-[#E8F0FE] p-3 text-xs text-[#0B57D0]">{displayMessage(apiMessage(workspace, 'container_note')) || tr("applio.text_22cd2e8c5c")}</p>}
      {pendingAudio?.ownerEmail === userEmail && <p role="status" className="flex items-center gap-2 text-xs text-[#0B57D0]"><LoaderCircle aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />{tr('applio.uvrSelectingAudio')}</p>}
      <iframe ref={nativeFrame} key={frameRuntime?.runtimeId} src={gradioUrl} title="Applio Gradio WebUI" className="min-h-[420px] w-full flex-1 rounded-2xl border border-[#E1E3E1] bg-white" />
    </> : <div role={error ? 'alert' : 'status'} className="flex min-h-[420px] flex-1 flex-col items-center justify-center gap-3 rounded-2xl border border-[#E1E3E1] bg-white p-6 text-center">
      {!error && !occupiedByOther && (loading || runtimeAction || ownsRuntime) && <LoaderCircle className="h-6 w-6 animate-spin text-[#0B57D0]" />}
      <h3 className="text-base font-medium text-[#1F1F1F]">{loading ? tr("applio.text_bba765959d") : occupiedByOther ? tr("applio.text_44f8820374") : error ? tr("applio.text_e6cce570e8") : runtimeAction === 'stop_docker' ? tr("applio.text_8695d5a5aa") : ownsRuntime || runtimeAction === 'start_docker' ? tr("applio.text_9eaefd2f1a") : tr("applio.text_b7f2fdfd92")}</h3>
      <p className="max-w-lg break-words text-xs leading-6 text-[#5F6368]">{occupiedByOther ? tr("applio.text_cc2115c876", { p0: workspace?.occupied_by_email }) : displayMessage(error || apiMessage(workspace, 'container_note')) || tr("applio.text_ff18d397f8")}</p>
      {canStart && <button type="button" disabled={busy} onClick={() => { if (retryStatus) void loadWorkspace(true); else void controlRuntime('start_docker'); }} className="mt-1 rounded-full bg-[#0B57D0] px-5 py-2.5 text-xs text-white disabled:opacity-40">{error ? tr("applio.text_b8784c8dd5") : tr("applio.text_0285c3077a")}</button>}
    </div>}
    {picker && pickerIsCurrent(picker) && <ApplioFilePicker key={`${picker.owner}:${picker.runtime}:${picker.requestId}`} request={picker}
      accountKey={`${picker.owner}:${picker.runtime}`} isCurrent={() => pickerIsCurrent(picker)} onUpload={onQuickUpload}
      onSelected={deliverPickedFile} onClose={closePicker} />}
  </section>;
};
