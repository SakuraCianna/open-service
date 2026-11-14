import { tr, msg, apiMessage, displayMessage, useLocale } from "../../i18n";
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Download, FileAudio, GripVertical, LoaderCircle, Music2, Pause, Play, Scissors, Upload, Volume2 } from 'lucide-react';
import type { ListFilesResponse } from '../../types';

type Notify = (type: 'ok' | 'err', text: string) => void;
type Operation = 'trim_for_applio' | 'mix_vocal_inst' | 'convert' | 'normalize_audio';
interface Wave { duration: number; peaks: number[]; name: string }
interface Props { notify: Notify; onUploadAudio: (file: File) => Promise<{ filename: string; rel_path: string }>; active?: boolean }
const sourceUrl = (path: string) => '/api/drive/download?inline=1&scope=personal&path=' + encodeURIComponent(path);
const nameOf = (path: string) => path.split('/').pop() || path;
const time = (seconds: number) => {
  if (!Number.isFinite(seconds)) return '00:00';
  const whole = Math.floor(Math.max(0, seconds));
  return String(Math.floor(whole / 60)).padStart(2, '0') + ':' + String(whole % 60).padStart(2, '0');
};
export function suggestedAudioName(path: string, operation: Operation, format: string) {
  const name = nameOf(path);
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const safe = Array.from(`${stem}_${operation}`)
    .filter((character) => !/[\p{Cc}/\\:<>|"?*]/u.test(character)).slice(0, 100).join('')
    .replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '').replace(/^\.+|\.+$/g, '');
  const extension = operation === 'mix_vocal_inst' ? 'mp3' : operation === 'convert' ? format : 'wav';
  return `${safe || 'media'}.${extension}`;
}
const field = 'w-full rounded-xl border border-[#DADCE0] bg-white px-3 py-2.5 text-sm outline-none focus:border-[#0B57D0]';

function useWave(path: string) {
  const [wave, setWave] = useState<Wave | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    setWave(null); setError('');
    if (!path) { setLoading(false); return; }
    const controller = new AbortController();
    setLoading(true);
    fetch('/api/toolbox/audio/preview?path=' + encodeURIComponent(path), { signal: controller.signal })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(apiMessage(data) || msg("audiotools.text_a39e45f1f3"));
        if (!controller.signal.aborted) setWave(data);
      })
      .catch((reason) => { if (!controller.signal.aborted) setError(reason.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [path]);
  return { wave, loading, error };
}

function Waveform({ wave, total, start, end, current, selectable, loading, error, onRange, onSeek, accent = '#0B57D0' }: {
  wave: Wave | null; total: number; start: number; end: number; current: number; selectable: boolean;
  loading: boolean; error: string; onRange: (start: number, end: number) => void;
  onSeek: (value: number) => void; accent?: string;
}) {
  useLocale();
  const dragging = useRef<'start' | 'end' | null>(null);
  const clipId = React.useId().replace(/:/g, '');
  const duration = total || wave?.duration || 1;
  const shape = useMemo(() => {
    if (!wave) return '';
    const scale = Math.min(1, wave.duration / duration);
    return wave.peaks.map((peak, i) => {
      const x = 800 * i / wave.peaks.length * scale;
      const amplitude = Math.max(1, Math.min(1, peak) * 57);
      return 'M' + x.toFixed(1) + ' ' + (70 - amplitude).toFixed(1) + 'V' + (70 + amplitude).toFixed(1);
    }).join('');
  }, [wave, duration]);
  const ratio = (value: number) => Math.max(0, Math.min(100, value / duration * 100));
  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const value = Math.max(0, Math.min(duration, (event.clientX - bounds.left) / bounds.width * duration));
    if (dragging.current === 'start') onRange(Math.min(value, end - 0.05), end);
    else if (dragging.current === 'end') onRange(start, Math.max(start + 0.05, value));
    else onSeek(value);
  };
  return <div>
    <div className="relative h-40 touch-none overflow-hidden rounded-xl border border-[#E1E5EB] bg-[#F7F9FC]"
      onPointerDown={(event) => {
        const target = (event.target as HTMLElement).closest<HTMLElement>('[data-handle]');
        dragging.current = target?.dataset.handle === 'start' ? 'start' : target?.dataset.handle === 'end' ? 'end' : null;
        event.currentTarget.setPointerCapture(event.pointerId); move(event);
      }}
      onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) move(event); }}
      onPointerUp={(event) => { dragging.current = null; event.currentTarget.releasePointerCapture(event.pointerId); }}>
      <svg className="absolute inset-0 h-full w-full" viewBox="0 0 800 140" preserveAspectRatio="none" aria-label={tr("audiotools.text_51bdce9641")}>
        <defs><clipPath id={clipId}><rect x={800 * start / duration} y="0" width={800 * (end - start) / duration} height="140" /></clipPath></defs>
        {[0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => <line key={i} x1={i * 100} x2={i * 100} y1="0" y2="140" stroke="#E7EBF1" />)}
        {selectable && <rect x={800 * start / duration} y="0" width={800 * (end - start) / duration} height="140" fill="#E8F0FE" />}
        <path d={shape} stroke="#C1CAD8" strokeWidth="1.7" />
        <path d={shape} stroke={accent} strokeWidth="1.7" clipPath={selectable ? 'url(#' + clipId + ')' : undefined} />
        {selectable && total > 0 && <g fill="#202124" opacity="0.16" pointerEvents="none" data-testid="audio-selection-shades">
          <rect data-selection-side="before" x="0" y="0" width={800 * ratio(start) / 100} height="140" />
          <rect data-selection-side="after" x={800 * ratio(end) / 100} y="0" width={800 * (1 - ratio(end) / 100)} height="140" />
        </g>}
        {!selectable && <line data-wave-origin="0" x1="0" x2="0" y1="0" y2="140" stroke={accent} strokeWidth="2" />}
      </svg>
      <span className="pointer-events-none absolute inset-y-0 w-px bg-[#202124]" style={{ left: ratio(current) + '%' }} />
      {selectable && total > 0 && (['start', 'end'] as const).map((side) => <button key={side} type="button" data-handle={side}
        className="absolute inset-y-0 z-10 w-4 -translate-x-1/2 cursor-col-resize touch-none border-0 bg-transparent p-0"
        style={{ left: ratio(side === 'start' ? start : end) + '%' }} aria-label={side === 'start' ? tr("audiotools.text_1e492450f6") : tr("audiotools.text_8f53c373cd")}
        onKeyDown={(event) => {
          const delta = event.key === 'ArrowLeft' ? -0.1 : event.key === 'ArrowRight' ? 0.1 : 0;
          if (!delta) return; event.preventDefault();
          onRange(side === 'start' ? Math.max(0, Math.min(end - 0.05, start + delta)) : start,
            side === 'end' ? Math.min(duration, Math.max(start + 0.05, end + delta)) : end);
        }}>
        <span className="mx-auto block h-full w-0.5 bg-[#0B57D0]" />
        <span className="absolute left-0 top-1/2 flex h-10 w-4 -translate-y-1/2 items-center justify-center rounded-full bg-[#0B57D0] text-white shadow-sm"><GripVertical aria-hidden="true" className="h-4 w-3" /></span>
      </button>)}
      {(loading || !wave) && <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 px-8 text-center text-xs text-[#6B7280]">
        {loading ? <><LoaderCircle className="h-4 w-4 animate-spin" />{tr("audiotools.text_9d963bb68a")}</> : displayMessage(error) || tr("audiotools.text_d176f6b65f")}
      </div>}
    </div>
    <div data-wave-timeline className="mt-2 flex justify-between font-mono-google text-[11px] text-[#80868B]">
      {[0, 1, 2, 3, 4].map((step) => <span key={step}>{time(duration * step / 4)}</span>)}
    </div>
  </div>;
}

export const AudioTools: React.FC<Props> = ({ notify, onUploadAudio, active = true }) => {
  useLocale();
  const [operation, setOperation] = useState<Operation>('trim_for_applio');
  const [files, setFiles] = useState<string[]>([]);
  const [primary, setPrimary] = useState('');
  const [secondary, setSecondary] = useState('');
  const [uploading, setUploading] = useState<number | null>(null);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [current, setCurrent] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [vocal, setVocal] = useState(1);
  const [instrumental, setInstrumental] = useState(0.8);
  const [format, setFormat] = useState('mp3');
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState('');
  const [metadataDuration, setMetadataDuration] = useState(0);
  const first = useWave(primary);
  const second = useWave(operation === 'mix_vocal_inst' ? secondary : '');
  const audio = useRef<HTMLAudioElement>(null);
  const backing = useRef<HTMLAudioElement>(null);
  const outputAudio = useRef<HTMLAudioElement>(null);
  const inputs = [useRef<HTMLInputElement>(null), useRef<HTMLInputElement>(null)];
  const graph = useRef<{ context: AudioContext; first: GainNode; second: GainNode } | null>(null);
  const alive = useRef(true);
  const request = useRef<AbortController | null>(null);
  const mixing = operation === 'mix_vocal_inst';
  const duration = first.wave?.duration || metadataDuration;
  const timeline = mixing ? Math.max(duration, second.wave?.duration || 0) : duration;
  const suggestedName = primary ? suggestedAudioName(primary, operation, format) : '';
  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    const folders = ['applio/audios', 'applio/outputs', 'applio/audios/uvr_vocals', 'applio/audios/uvr_instrumentals', 'downloads'];
    Promise.all(folders.map((folder) => fetch('/api/drive/files?scope=personal&path=' + encodeURIComponent(folder), { signal: controller.signal })
      .then((r) => r.ok ? r.json() as Promise<ListFilesResponse> : null).catch(() => null)))
      .then((lists) => {
        if (controller.signal.aborted) return;
        const paths = Array.from(new Set(lists.flatMap((list) => list?.items.filter((item) => !item.is_dir && /\.(wav|mp3|flac|m4a|aac|ogg|opus|mp4|webm)$/i.test(item.name)).map((item) => item.rel_path) || [])));
        setFiles(paths); setPrimary((value) => value || paths[0] || ''); setSecondary((value) => value || paths[1] || '');
      });
    return () => { alive.current = false; controller.abort(); request.current?.abort(); audio.current?.pause(); backing.current?.pause(); outputAudio.current?.pause(); void graph.current?.context.close(); graph.current = null; };
  }, []);
  useEffect(() => { setStart(0); setEnd(duration); setCurrent(0); setPlaying(false); audio.current?.pause(); backing.current?.pause(); }, [primary, duration]);
  useEffect(() => { setMetadataDuration(0); }, [primary]);
  useEffect(() => {
    audio.current?.pause(); backing.current?.pause(); setPlaying(false); setCurrent(0);
    for (const element of [audio.current, backing.current]) {
      if (element && Number.isFinite(element.duration)) element.currentTime = 0;
    }
  }, [secondary]);
  useEffect(() => { if (!active) {audio.current?.pause();backing.current?.pause();outputAudio.current?.pause();setPlaying(false);void graph.current?.context.suspend();} }, [active]);
  useEffect(() => {
    if (graph.current) { graph.current.first.gain.value = mixing ? vocal * 0.5 : 1; graph.current.second.gain.value = mixing ? instrumental * 0.5 : 0; }
    if (!mixing) backing.current?.pause();
  }, [mixing, vocal, instrumental]);
  const seek = (value: number) => {
    const at = operation === 'trim_for_applio' ? Math.max(start, Math.min(end || duration, value)) : Math.max(0, Math.min(timeline, value));
    setCurrent(at);
    if (audio.current && Number.isFinite(audio.current.duration)) audio.current.currentTime = Math.min(at, audio.current.duration);
    if (mixing && backing.current && Number.isFinite(backing.current.duration)) backing.current.currentTime = Math.min(at, backing.current.duration);
  };
  const toggle = async () => {
    if (!audio.current || !primary) return;
    if (playing) { audio.current.pause(); backing.current?.pause(); setPlaying(false); return; }
    try {
      outputAudio.current?.pause();
      if (mixing && !secondary) throw new Error(msg("audiotools.text_a96672c3f0"));
      if (!graph.current) {
        const context = new AudioContext();
        const firstGain = context.createGain(); const secondGain = context.createGain();
        context.createMediaElementSource(audio.current).connect(firstGain).connect(context.destination);
        context.createMediaElementSource(backing.current!).connect(secondGain).connect(context.destination);
        graph.current = { context, first: firstGain, second: secondGain };
      }
      graph.current.first.gain.value = mixing ? vocal * 0.5 : 1;
      graph.current.second.gain.value = mixing ? instrumental * 0.5 : 0;
      await graph.current.context.resume();
      if (operation === 'trim_for_applio' && (current < start || current >= end)) seek(start);
      if (mixing) seek(current >= timeline ? 0 : current);
      await Promise.all([...(audio.current.currentTime < audio.current.duration || !mixing ? [audio.current.play()] : []),
        ...(mixing && backing.current && backing.current.currentTime < backing.current.duration ? [backing.current.play()] : [])]);
      setPlaying(true);
    } catch (error: any) { audio.current?.pause(); backing.current?.pause(); setPlaying(false); notify('err', error.message || msg("audiotools.text_d0a277c100")); }
  };
  const upload = async (file: File | undefined, slot: number) => {
    if (!file) return;
    setUploading(slot);
    try {
      const saved = await onUploadAudio(file);
      if (!alive.current) return;
      setFiles((old) => Array.from(new Set([...old, saved.rel_path])));
      if (slot === 0) setPrimary(saved.rel_path); else setSecondary(saved.rel_path);
    } catch (error: any) { if (alive.current) notify('err', error.message || msg("audiotools.text_98a0015f29")); }
    finally { if (alive.current) setUploading(null); }
  };
  const exportAudio = async () => {
    if (!primary || (mixing && !secondary)) return;
    if (operation === 'trim_for_applio' && !(end > start)) { notify('err', msg("audiotools.text_687cc431f3")); return; }
    setRunning(true); setOutput('');
    const controller = new AbortController(); request.current = controller;
    try {
      const response = await fetch('/api/toolbox/media', { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation, input_rel_path: primary, second_input_rel_path: secondary, target_format: format,
          start_time: start.toFixed(3), end_time: end.toFixed(3), vocal_volume: vocal, inst_volume: instrumental }) });
      const data = await response.json(); if (!response.ok) throw new Error(apiMessage(data) || msg("audiotools.text_6e4445df69"));
      if (alive.current) { setOutput(data.output_rel_path); notify('ok', msg("audiotools.text_43184d4e82")); }
    } catch (error: any) { if (alive.current && !controller.signal.aborted) notify('err', error.message); }
    finally { if (alive.current) setRunning(false); }
  };
  const operations = [
    { id: 'trim_for_applio', name: tr("audiotools.text_184506303b"), icon: Scissors }, { id: 'mix_vocal_inst', name: tr("audiotools.text_f4379dffcf"), icon: Music2 },
    { id: 'convert', name: tr("audiotools.text_f719d9f54f"), icon: FileAudio }, { id: 'normalize_audio', name: tr("audiotools.text_252c450e64"), icon: Volume2 },
  ] as const;
  const picker = (slot: number) => <div className="flex min-w-0 flex-1 gap-2">
    <select aria-label={slot === 0 ? tr("audiotools.text_be5627dc43") : tr("audiotools.text_43c08ce827")} className={field + ' min-w-0'} value={slot === 0 ? primary : secondary}
      onChange={(event) => slot === 0 ? setPrimary(event.target.value) : setSecondary(event.target.value)}>
      <option value="">{tr("audiotools.text_e67bd363cf")}</option>{files.map((path) => <option value={path} key={path}>{nameOf(path)}</option>)}
    </select>
    <input ref={inputs[slot]} type="file" accept="audio/*,video/mp4,video/webm" className="hidden" onChange={(event) => { void upload(event.target.files?.[0], slot); event.target.value = ''; }} />
    <button type="button" className="inline-flex shrink-0 items-center gap-2 rounded-xl border border-[#DADCE0] px-3 text-xs hover:bg-[#F1F4F9] disabled:opacity-50"
      disabled={uploading !== null} onClick={() => inputs[slot].current?.click()} aria-label={slot === 0 ? tr("audiotools.text_2a3fab291a") : tr("audiotools.text_e3720f2d44")}>
      {uploading === slot ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}<span className="hidden sm:inline">{tr("audiotools.text_2cb8764bf4")}</span>
    </button>
  </div>;
  return <div className="space-y-5">
    <div className="flex flex-wrap gap-1 rounded-2xl bg-[#F0F4F9] p-1.5">
      {operations.map((item) => <button type="button" key={item.id} onClick={() => { audio.current?.pause(); backing.current?.pause(); outputAudio.current?.pause(); setPlaying(false); setOperation(item.id); }}
        className={'inline-flex flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-xl px-4 py-2.5 text-sm ' + (operation === item.id ? 'bg-white text-[#0B57D0] shadow-sm' : 'text-[#5F6368] hover:bg-white/60')}>
        <item.icon className="h-4 w-4" />{item.name}
      </button>)}
    </div>
    <section className="rounded-2xl border border-[#E0E4EB] bg-white p-4 sm:p-6">
      <div className="mb-5 flex flex-wrap items-center gap-3"><span className="text-sm font-medium">{mixing ? tr("audiotools.text_b6914447e7") : tr("audiotools.text_d84378e7c2")}</span>{picker(0)}
        {operation === 'normalize_audio' && <span data-testid="audio-normalization-target" className="rounded-full bg-[#E8F0FE] px-3 py-1.5 text-xs font-medium text-[#0B57D0]">{tr('audiotools.normalizationTarget')}</span>}
      </div>
      <Waveform wave={first.wave} total={timeline} start={operation === 'trim_for_applio' ? start : 0} end={operation === 'trim_for_applio' ? end : timeline}
        current={current} selectable={operation === 'trim_for_applio'} loading={first.loading} error={apiMessage(first)} onRange={(a, b) => { setStart(Math.max(0, a)); setEnd(b); }} onSeek={seek} />
      {mixing && <div className="mt-6 border-t border-[#EDF0F4] pt-5">
        <div className="mb-4 flex flex-wrap items-center gap-3"><span className="text-sm font-medium">{tr("audiotools.text_9c94ae6f2a")}</span>{picker(1)}</div>
        <Waveform wave={second.wave} total={timeline} start={0} end={timeline} current={current} selectable={false} loading={second.loading} error={apiMessage(second)} onRange={() => {}} onSeek={seek} accent="#188038" />
      </div>}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-4 border-t border-[#EDF0F4] pt-5">
        <div className="flex items-center gap-3"><button type="button" onClick={() => void toggle()} disabled={!primary}
          className="flex h-11 w-11 items-center justify-center rounded-full bg-[#E8F0FE] text-[#0B57D0] disabled:opacity-40" aria-label={playing ? tr("audiotools.text_879f568f3b") : mixing ? tr("audiotools.text_6b82aedd6b") : tr("audiotools.text_7f0a0fda74")}>
          {playing ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}</button>
          <span className="font-mono-google text-sm text-[#5F6368]">{time(current)} / {time(timeline)}</span>
          <span className="text-xs text-[#80868B]">{mixing ? tr("audiotools.text_6b82aedd6b") : operation === 'trim_for_applio' ? tr("audiotools.text_71547b1f51") : tr("audiotools.text_1a35e7c61f")}</span>
        </div>
        {operation === 'trim_for_applio' && <div className="flex flex-wrap items-center gap-2 text-xs text-[#5F6368]">
          <label>{tr("audiotools.text_2719a8ea30")}{' '}<input aria-label={tr("audiotools.text_07af6024bd")} type="number" min="0" max={Math.max(0, end - 0.05)} step="0.1" value={Number(start.toFixed(2))}
            onChange={(e) => setStart(Math.max(0, Math.min(end - 0.05, Number(e.target.value))))} className="ml-1 w-20 rounded-lg border border-[#DADCE0] p-2 font-mono-google" />{' '}{tr("audiotools.text_9dcdc2b289")}</label>
          <label>{tr("audiotools.text_b56f36b529")}{' '}<input aria-label={tr("audiotools.text_8f87cfbe50")} type="number" min={start + 0.05} max={duration || undefined} step="0.1" value={Number(end.toFixed(2))}
            onChange={(e) => setEnd(Math.max(start + 0.05, Math.min(duration || Infinity, Number(e.target.value))))} className="ml-1 w-20 rounded-lg border border-[#DADCE0] p-2 font-mono-google" />{' '}{tr("audiotools.text_9dcdc2b289")}</label>
          <span className="rounded-full bg-[#E8F0FE] px-3 py-2 text-[#0B57D0]">{tr("audiotools.text_670ec25af8")}{' '}{time(Math.max(0, end - start))}</span>
        </div>}
      </div>
      <audio ref={audio} src={primary ? sourceUrl(primary) : undefined} preload="metadata" onLoadedMetadata={() => setMetadataDuration(audio.current?.duration || 0)}
        onTimeUpdate={() => {
          const value = audio.current?.currentTime || 0; setCurrent(value);
          if (operation === 'trim_for_applio' && end > start && value >= end) { audio.current?.pause(); backing.current?.pause(); setPlaying(false); }
        }} onEnded={() => { if (!mixing || backing.current?.ended) setPlaying(false); }} />
      <audio ref={backing} src={secondary ? sourceUrl(secondary) : undefined} preload="metadata"
        onTimeUpdate={() => { if (mixing && backing.current && backing.current.currentTime >= (audio.current?.duration || 0)) setCurrent(backing.current.currentTime); }}
        onEnded={() => {if (mixing && audio.current?.ended) setPlaying(false);}} />
    </section>
    {mixing && <section className="grid gap-5 rounded-2xl bg-[#F5F8FD] p-5 sm:grid-cols-2">
      {[[vocal, setVocal, tr("audiotools.text_1f270ddf15")], [instrumental, setInstrumental, tr("audiotools.text_a2902b1e55")]].map(([value, setter, label], index) => <label key={index} className="text-sm text-[#444746]">
        <span className="mb-3 flex justify-between"><span>{tr('common.audioVolume', { name: label })}</span><span className="font-mono-google">{Math.round((value as number) * 100)}%</span></span>
        <input aria-label={tr('common.audioVolume', { name: label })} type="range" min="0" max="2.5" step="0.05" value={value as number} className="w-full accent-[#0B57D0]" onChange={(e) => (setter as (v: number) => void)(Number(e.target.value))} />
      </label>)}
    </section>}
    <div className="flex flex-wrap items-end justify-between gap-4">
      {suggestedName && <div className="min-w-0 flex-1 basis-48 space-y-1">
        <p className="text-[11px] text-[#747775]">{tr('audiotools.suggestedName')}</p>
        <p data-testid="audio-suggested-name" className="break-all font-mono-google text-xs text-[#444746]">{suggestedName}</p>
      </div>}
      <div className="flex flex-wrap items-center gap-3">
        {operation === 'convert' && <select aria-label={tr("audiotools.text_17eb875115")} className="rounded-full border border-[#DADCE0] px-4 py-2.5 text-sm" value={format} onChange={(e) => setFormat(e.target.value)}>
          {['mp3', 'wav', 'flac', 'aac', 'ogg'].map((value) => <option key={value} value={value}>{value.toUpperCase()}</option>)}</select>}
        <button type="button" data-testid="audio-save-file" onClick={() => void exportAudio()} disabled={running || !primary || uploading !== null || (mixing && !secondary)}
          className="inline-flex items-center gap-2 rounded-full bg-[#0B57D0] px-6 py-3 text-sm font-medium text-white hover:bg-[#0842A0] disabled:opacity-40">
          {running ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
          {running ? tr("audiotools.text_9aaf679623") : tr('audiotools.saveNewFile')}
        </button>
      </div>
    </div>
    {output && <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-[#CEEAD6] bg-[#F0F9F2] p-4">
      <Check className="h-5 w-5 text-[#188038]" /><div className="min-w-0 flex-1"><p data-testid="audio-output-name" className="break-all text-sm font-medium">{nameOf(output)}</p><p className="mt-1 break-all font-mono-google text-[11px] text-[#5F6368]">{output}</p></div>
      <audio ref={outputAudio} controls src={sourceUrl(output)} className="h-9 max-w-full" onPlay={() => { audio.current?.pause(); backing.current?.pause(); setPlaying(false); }} />
      <a href={sourceUrl(output).replace('inline=1&', '')} download className="rounded-full bg-white px-4 py-2 text-sm text-[#188038]">{tr("audiotools.text_4673a23061")}</a>
    </div>}
  </div>;
};
