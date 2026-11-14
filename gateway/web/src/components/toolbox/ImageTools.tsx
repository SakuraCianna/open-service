import { tr, msg, displayMessage, useLocale } from "../../i18n";
import React, { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ImagePlus, LoaderCircle, Lock, X } from 'lucide-react';
import { formatBytes } from '../../utils/sha256';
import { Select } from '../Select';

interface Props { notify: (type: 'ok' | 'err', text: string) => void }
interface ImageSource { file: File; url: string; width: number; height: number }
interface ImageResult { url: string; size: number; width: number; height: number; extension: string }
const formats = [{ value: 'image/webp', name: 'WebP', detail: msg('imagetools.webpFeatures') }, { value: 'image/jpeg', name: 'JPEG', detail: msg('imagetools.jpegFeatures') }, { value: 'image/png', name: 'PNG', detail: msg('imagetools.pngFeatures') }] as const;

export const ImageTools: React.FC<Props> = ({ notify }) => {
  useLocale();
  const [source, setSource] = useState<ImageSource | null>(null);
  const [result, setResult] = useState<ImageResult | null>(null);
  const [format, setFormat] = useState('image/webp');
  const [quality, setQuality] = useState(85);
  const [width, setWidth] = useState(0);
  const [compare, setCompare] = useState(50);
  const [working, setWorking] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [zoom, setZoom] = useState(false);
  const resolution = (value: number) => {
    if (!source) return value ? `${value} px` : tr('imagetools.text_3453afe7a9');
    const targetWidth = value > 0 ? Math.min(source.width, Math.max(1, Math.round(value))) : source.width;
    return `${targetWidth} × ${Math.max(1, Math.round(source.height * targetWidth / source.width))}`;
  };
  const fileInput = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  const currentSource = useRef<ImageSource | null>(null);
  const currentResult = useRef<ImageResult | null>(null);
  const pendingImages = useRef<HTMLImageElement[]>([]);
  const releaseImage = (image: HTMLImageElement) => {
    pendingImages.current = pendingImages.current.filter((entry) => entry !== image);
    image.onload = null; image.onerror = null; image.src = '';
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false; generation.current++;
      if (currentSource.current) URL.revokeObjectURL(currentSource.current.url);
      if (currentResult.current) URL.revokeObjectURL(currentResult.current.url);
      pendingImages.current.forEach((image) => { image.onload = null; image.onerror = null; image.src = ''; });
    };
  }, []);
  const choose = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) { notify('err', msg("imagetools.text_35fc560913")); return; }
    if (file.size > 50 * 1024 * 1024) { notify('err', msg("imagetools.text_b9eac57138")); return; }
    const version = ++generation.current;
    const url = URL.createObjectURL(file);
    const image = new Image();
    pendingImages.current.push(image);
    image.onload = () => {
      if (!alive.current || version !== generation.current) { URL.revokeObjectURL(url); releaseImage(image); return; }
      if (image.naturalWidth * image.naturalHeight > 64_000_000) { URL.revokeObjectURL(url); releaseImage(image); notify('err', msg("imagetools.text_755f674460")); return; }
      if (currentSource.current) URL.revokeObjectURL(currentSource.current.url);
      if (currentResult.current) URL.revokeObjectURL(currentResult.current.url);
      const next = { file, url, width: image.naturalWidth, height: image.naturalHeight };
      currentSource.current = next; currentResult.current = null;
      setSource(next); setResult(null); setWidth(0); setCompare(50); setZoom(false);
      releaseImage(image);
    };
    image.onerror = () => { URL.revokeObjectURL(url); releaseImage(image); if (alive.current && version === generation.current) notify('err', msg("imagetools.text_c3c66799d9")); };
    image.src = url;
  };
  useEffect(() => {
    if (!source) return;
    const version = ++generation.current;
    setWorking(true);
    const timer = window.setTimeout(() => {
      const image = new Image();
      pendingImages.current.push(image);
      image.onload = () => {
        if (!alive.current || version !== generation.current) { releaseImage(image); return; }
        const targetWidth = width > 0 ? Math.min(source.width, Math.max(1, Math.round(width))) : source.width;
        const targetHeight = Math.max(1, Math.round(source.height * targetWidth / source.width));
        const canvas = document.createElement('canvas'); canvas.width = targetWidth; canvas.height = targetHeight;
        const context = canvas.getContext('2d');
        if (!context) { releaseImage(image); setWorking(false); notify('err', msg("imagetools.text_cdeaa83096")); return; }
        if (format === 'image/jpeg') { context.fillStyle = '#fff'; context.fillRect(0, 0, targetWidth, targetHeight); }
        context.drawImage(image, 0, 0, targetWidth, targetHeight);
        releaseImage(image);
        try {
          canvas.toBlob((blob) => {
            canvas.width = 0; canvas.height = 0;
            if (!alive.current || version !== generation.current) return;
            if (!blob) { setWorking(false); notify('err', msg("imagetools.text_7fe489bbef")); return; }
            const extension = blob.type === 'image/jpeg' ? 'jpg' : blob.type.split('/')[1];
            const next = { url: URL.createObjectURL(blob), size: blob.size, width: targetWidth, height: targetHeight, extension };
            if (currentResult.current) URL.revokeObjectURL(currentResult.current.url);
            currentResult.current = next; setResult(next); setWorking(false);
          }, format, quality / 100);
        } catch { setWorking(false); notify('err', msg("imagetools.text_867748464f")); }
      };
      image.onerror = () => { releaseImage(image); if (alive.current && version === generation.current) { setWorking(false); notify('err', msg("imagetools.text_572993f582")); } };
      image.src = source.url;
    }, 220);
    return () => window.clearTimeout(timer);
  }, [source, format, quality, width]);
  const clear = () => {
    generation.current++;
    if (currentSource.current) URL.revokeObjectURL(currentSource.current.url);
    if (currentResult.current) URL.revokeObjectURL(currentResult.current.url);
    currentSource.current = null; currentResult.current = null; setSource(null); setResult(null); setWorking(false);
  };
  const saved = source && result ? (1 - result.size / source.file.size) * 100 : 0;
  return <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_280px]">
    <div className="min-w-0 space-y-4">
      {!source ? <label className={'flex min-h-96 cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed p-8 text-center transition-colors ' + (dragging ? 'border-[#0B57D0] bg-[#E8F0FE]' : 'border-[#D7DFEB] bg-[#F8FAFD] hover:border-[#0B57D0]')}
        onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
        onDrop={(event) => { event.preventDefault(); setDragging(false); choose(event.dataTransfer.files[0]); }}>
        <span className="mb-5 flex h-16 w-16 items-center justify-center rounded-2xl bg-[#E8F0FE]"><ImagePlus className="h-8 w-8 text-[#0B57D0]" /></span>
        <span className="text-lg font-medium">{tr("imagetools.text_c1478817eb")}</span>
        <span className="mt-2 text-sm text-[#6B7280]">{tr("imagetools.text_d20f3a2330")}</span>
        <span className="mt-6 text-xs text-[#80868B]">{tr("imagetools.text_8517325756")}</span>
        <input ref={fileInput} type="file" accept="image/*" className="hidden" onChange={(event) => { choose(event.target.files?.[0]); event.target.value = ''; }} />
      </label> : <>
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1"><h3 className="truncate text-sm font-medium">{source.file.name}</h3><p className="mt-1 text-xs text-[#80868B]">{source.width} × {source.height} · {formatBytes(source.file.size)}</p></div>
          <button onClick={() => fileInput.current?.click()} className="rounded-full px-3 py-2 text-xs text-[#0B57D0] hover:bg-[#E8F0FE]">{tr("imagetools.text_fa28ea9127")}</button>
          <button onClick={clear} className="rounded-full p-2 text-[#80868B] hover:bg-[#F0F4F9]" aria-label={tr("imagetools.text_86d72aaba8")}><X className="h-4 w-4" /></button>
          <input ref={fileInput} type="file" accept="image/*" className="hidden" onChange={(event) => { choose(event.target.files?.[0]); event.target.value = ''; }} />
        </div>
        <div className={'min-w-0 rounded-2xl border border-[#E0E4EB] ' + (zoom ? 'h-[440px] overflow-auto' : 'h-[400px] overflow-hidden sm:h-[440px]')}
          style={{ backgroundImage: 'linear-gradient(45deg,#EDF0F5 25%,transparent 25%),linear-gradient(-45deg,#EDF0F5 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#EDF0F5 75%),linear-gradient(-45deg,transparent 75%,#EDF0F5 75%)', backgroundSize: '20px 20px', backgroundPosition: '0 0,0 10px,10px -10px,-10px 0' }}>
          <div className={'relative ' + (zoom ? '' : 'h-full w-full')} style={zoom ? { width: source.width, height: source.height } : undefined}>
          <img src={source.url} alt={tr("imagetools.text_fef198a6a6")} className="absolute inset-0 h-full w-full object-contain" draggable={false} />
          {result && <div className="pointer-events-none absolute inset-0" style={{ clipPath: 'inset(0 0 0 ' + compare + '%)' }}>
            <img src={result.url} alt={tr("imagetools.text_299cb19414")} className="h-full w-full object-contain" draggable={false} />
          </div>}
          {result && <span className="pointer-events-none absolute inset-y-0 z-10 w-px bg-white shadow" style={{ left: compare + '%' }}><span className="absolute left-0 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-[#DADCE0] bg-white px-2 py-2.5 text-xs text-[#5F6368]">↔</span></span>}
          <span className="absolute left-3 top-3 rounded-full bg-white/95 px-3 py-1.5 text-xs text-[#444746] shadow-sm">{tr("imagetools.text_4b1db520af")}</span>
          <span className="absolute right-3 top-3 inline-flex items-center gap-1.5 rounded-full bg-white/95 px-3 py-1.5 text-xs text-[#0B57D0] shadow-sm">{working && <LoaderCircle className="h-3 w-3 animate-spin" />}{tr("imagetools.text_299cb19414")}</span>
          {result && !zoom && <input aria-label={tr("imagetools.text_93b96406fe")} type="range" min="0" max="100" value={compare} onChange={(e) => setCompare(Number(e.target.value))} className="absolute inset-0 z-20 h-full w-full cursor-col-resize opacity-0" />}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-3 text-xs text-[#80868B]">{zoom && result && <input aria-label={tr("imagetools.text_93b96406fe")} type="range" min="0" max="100" value={compare} onChange={(e) => setCompare(Number(e.target.value))} className="w-28 accent-[#0B57D0]" />}<button onClick={() => setZoom((value) => !value)} className="rounded-full border border-[#DADCE0] bg-white px-3 py-1.5 text-[#5F6368]">{zoom ? tr("imagetools.text_f8d01c881e") : tr("imagetools.text_ba70b0060b")}</button></div>
      </>}
    </div>
    <aside className="h-fit space-y-6 rounded-2xl bg-[#F7F9FC] p-5">
      <div><h3 className="mb-3 text-sm font-medium">{tr("imagetools.text_42a85b8d80")}</h3><div className="space-y-2">{formats.map((item) => <button key={item.value} type="button" data-image-format={item.value} aria-pressed={format === item.value} onClick={() => setFormat(item.value)}
        className={'flex w-full items-center justify-between gap-3 rounded-xl border p-3 text-left ' + (format === item.value ? 'border-[#0B57D0] bg-[#E8F0FE]' : 'border-[#E0E4EB] bg-white')}>
        <span className={'shrink-0 text-sm font-medium ' + (format === item.value ? 'text-[#0B57D0]' : 'text-[#202124]')}>{item.name}</span><span className="text-right text-[11px] text-[#6B7280]">{displayMessage(item.detail)}</span>
      </button>)}</div></div>
      {format !== 'image/png' && <label className="block text-sm"><span className="mb-3 flex justify-between"><span>{tr("imagetools.text_77ccdb7ba8")}</span><span className="font-mono-google text-[#0B57D0]">{quality}%</span></span>
        <input aria-label={tr("imagetools.text_c22b230c49")} type="range" min="10" max="100" step="1" value={quality} onChange={(e) => setQuality(Number(e.target.value))} className="w-full accent-[#0B57D0]" />
        <span className="mt-1 flex justify-between text-[11px] text-[#80868B]"><span>{tr("imagetools.text_c8ce9fef10")}</span><span>{tr("imagetools.text_5740b6136c")}</span></span>
      </label>}
      <div><h3 className="mb-3 text-sm font-medium">{tr('imagetools.targetResolution')}</h3>
        <div className="flex min-w-0 items-center gap-2">
          <Select data-testid="image-target-resolution" value={width} onChange={(e) => setWidth(Number(e.target.value))} aria-label={tr("imagetools.text_38b7ed608d")} className="min-w-0 flex-1 rounded-xl border border-[#DADCE0] bg-white px-3 py-2.5 font-mono-google text-sm">
            <option value="0">{source ? resolution(0) : tr('imagetools.text_3453afe7a9')}</option>{[2560, 1920, 1280, 800].filter((value) => !source || value < source.width).map((value) => <option key={value} value={value}>{resolution(value)}</option>)}
          </Select>
          <span role="img" aria-label={tr('imagetools.ratioLocked')} title={tr('imagetools.ratioLocked')} className="flex h-10 w-8 shrink-0 items-center justify-center text-[#747775]"><Lock aria-hidden="true" className="h-4 w-4" /></span>
        </div>
      </div>
      {source && result && <div className="space-y-3 border-t border-[#E0E4EB] pt-5">
        <div className="flex justify-between text-xs text-[#6B7280]"><span>{tr("imagetools.text_299cb19414")}</span><span className="font-mono-google text-[#202124]">{formatBytes(result.size)}</span></div>
        <div className="flex justify-between text-xs text-[#6B7280]"><span>{tr("imagetools.text_246df7d8db")}</span><span className="font-mono-google">{result.width} × {result.height}</span></div>
        <p className={'text-sm font-medium ' + (saved >= 0 ? 'text-[#188038]' : 'text-[#5F6368]')}>{saved >= 0 ? tr("imagetools.text_29c1d50743") + Math.round(saved) + '%' : tr("imagetools.text_4389d0d626") + Math.round(-saved) + '%'}</p>
      </div>}
      <a href={result?.url || undefined} download={source && result ? source.file.name.replace(/\.[^.]+$/, '') + '.' + result.extension : undefined} title={tr('imagetools.text_2e5acee172')} aria-description={tr('imagetools.text_2e5acee172')}
        onClick={(event) => { if (!result || working) event.preventDefault(); }} aria-disabled={!result || working}
        className={'flex items-center justify-center gap-2 rounded-full bg-[#0B57D0] px-5 py-3 text-sm font-medium text-white ' + (!result || working ? 'cursor-not-allowed opacity-40' : 'hover:bg-[#0842A0]')}>
        {working ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <ArrowDownToLine className="h-4 w-4" />}{working ? tr("imagetools.text_3b7e27cb43") : tr("imagetools.text_8894375c40")}
      </a>
    </aside>
  </div>;
};
