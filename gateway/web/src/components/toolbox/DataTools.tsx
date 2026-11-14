import { tr, msg, displayMessage, getLocale, useLocale } from "../../i18n";
import React, { useEffect, useRef, useState } from 'react';
import { Braces, Check, Clock3, Copy, FileCheck2, Fingerprint, KeyRound, Link2, Rows3, TextCursorInput, Upload } from 'lucide-react';
import { computeFileSha256, formatBytes } from '../../utils/sha256';
import { copyText } from '../../utils/clipboard';

type Tool = 'json' | 'base64' | 'url' | 'jwt' | 'timestamp' | 'hash' | 'lines' | 'random';
interface Props { notify: (type: 'ok' | 'err', text: string) => void }
const tools = [
  { id: 'json', name: 'JSON', icon: Braces }, { id: 'base64', name: 'Base64', icon: TextCursorInput },
  { id: 'url', name: msg("datatools.text_d52e06a123"), icon: Link2 }, { id: 'jwt', name: 'JWT', icon: Fingerprint },
  { id: 'timestamp', name: msg("datatools.text_90dba12191"), icon: Clock3 }, { id: 'hash', name: msg("datatools.text_0797085a21"), icon: FileCheck2 },
  { id: 'lines', name: msg("datatools.text_98744988dd"), icon: Rows3 }, { id: 'random', name: msg("datatools.text_f79017cf19"), icon: KeyRound },
] as const;
const textarea = 'min-h-60 w-full resize-y rounded-xl border border-[#DADCE0] bg-white p-4 font-mono-google text-xs leading-6 outline-none focus:border-[#0B57D0]';
const field = 'w-full rounded-xl border border-[#DADCE0] bg-white px-3 py-2.5 text-sm outline-none focus:border-[#0B57D0]';
function encode(text: string) {
  const bytes = new TextEncoder().encode(text); let binary = '';
  for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(binary);
}
function decode(text: string) {
  const binary = atob(text.trim().replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}
function randomPassword(length: number, symbols: boolean) {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz' + (symbols ? '!@#$%&*?' : '');
  const limit = Math.floor(256 / alphabet.length) * alphabet.length;
  let result = '';
  while (result.length < length) {
    const values = crypto.getRandomValues(new Uint8Array(64));
    for (const value of values) { if (value < limit) result += alphabet[value % alphabet.length]; if (result.length === length) break; }
  }
  return result;
}
function uuid() {
  const bytes = crypto.getRandomValues(new Uint8Array(16)); bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function HashTool({ notify }: Props) {
  useLocale();
  const [file, setFile] = useState<File | null>(null);
  const [hash, setHash] = useState(''); const [expected, setExpected] = useState('');
  const [progress, setProgress] = useState(0); const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const calculate = async (next: File | undefined) => {
    if (!next) return;
    controller.current?.abort(); const active = new AbortController(); controller.current = active;
    setFile(next); setHash(''); setProgress(0); setBusy(true);
    try { const value = await computeFileSha256(next, (percent) => { if (!active.signal.aborted) setProgress(percent); }, active.signal); if (!active.signal.aborted) setHash(value); }
    catch (error: any) { if (!active.signal.aborted) notify('err', error.message || msg("datatools.text_4d57aabef3")); }
    finally { if (!active.signal.aborted) setBusy(false); }
  };
  const validExpected = /^[0-9a-f]{64}$/i.test(expected.trim());
  const match = validExpected && hash.toLowerCase() === expected.trim().toLowerCase();
  return <div className="space-y-5">
    <label className="flex cursor-pointer items-center gap-4 rounded-2xl border border-dashed border-[#CBD5E2] bg-[#F8FAFD] p-5 hover:border-[#0B57D0]"
      onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); void calculate(e.dataTransfer.files[0]); }}>
      <span className="rounded-xl bg-[#E8F0FE] p-3"><Upload className="h-5 w-5 text-[#0B57D0]" /></span>
      <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{file?.name || tr("datatools.text_918efb4169")}</span><span className="mt-1 block text-xs text-[#80868B]">{file ? formatBytes(file.size) : tr("datatools.text_91fb518789")}</span></span>
      <input type="file" className="hidden" onChange={(e) => { void calculate(e.target.files?.[0]); e.target.value = ''; }} />
    </label>
    {busy && <div><div className="mb-2 flex justify-between text-xs text-[#5F6368]"><span>{tr("datatools.text_b40822c739")}</span><span>{progress}%</span></div><div className="h-1.5 overflow-hidden rounded-full bg-[#E8F0FE]"><div className="h-full rounded-full bg-[#0B57D0]" style={{ width: progress + '%' }} /></div></div>}
    <div><div className="mb-2 flex justify-between text-xs font-medium text-[#5F6368]"><span>{tr("datatools.text_5d5c13733e")}</span><button disabled={!hash} onClick={async () => { if (await copyText(hash)) notify('ok', msg("datatools.text_37b0d6f7a3")); }} className="inline-flex items-center gap-1 text-[#0B57D0] disabled:opacity-30"><Copy className="h-3.5 w-3.5" />{tr("datatools.text_63d90d9773")}</button></div>
      <div className="min-h-20 break-all rounded-xl bg-[#F0F4F9] p-4 font-mono-google text-xs leading-6 text-[#0B57D0]">{hash || tr("datatools.text_f9e56fd7c7")}</div>
    </div>
    <label className="block"><span className="mb-2 block text-xs font-medium text-[#5F6368]">{tr("datatools.text_1cd365fda1")}</span><input className={field + ' font-mono-google text-xs'} value={expected} onChange={(e) => setExpected(e.target.value)} placeholder={tr("datatools.text_a1fa6a56c3")} /></label>
    {expected.trim() && (!validExpected ? <p className="text-sm text-[#B3261E]">{tr("datatools.text_2121ad4404")}</p> : hash && <div className={'flex items-center gap-2 rounded-xl p-3 text-sm ' + (match ? 'bg-[#E6F4EA] text-[#137333]' : 'bg-[#FCE8E6] text-[#B3261E]')}>{match && <Check className="h-4 w-4" />}{match ? tr("datatools.text_a69247f8d0") : tr("datatools.text_3bd6f94db4")}</div>)}
  </div>;
}

function TimestampTool({ notify }: Props) {
  useLocale();
  const [stamp, setStamp] = useState(String(Math.floor(Date.now() / 1000)));
  const [unit, setUnit] = useState<'seconds' | 'milliseconds'>('seconds');
  const [dateInput, setDateInput] = useState('');
  const milliseconds = /^-?\d+$/.test(stamp.trim()) ? Number(stamp) * (unit === 'seconds' ? 1000 : 1) : NaN;
  const date = new Date(milliseconds); const valid = Number.isFinite(date.getTime());
  useEffect(() => {
    if (!valid) { setDateInput(''); return; }
    const offset = date.getTimezoneOffset() * 60000;
    setDateInput(new Date(milliseconds - offset).toISOString().slice(0, 19));
  }, [stamp, unit]);
  const row = (name: string, value: string) => <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[#F7F9FC] p-4"><span className="text-xs text-[#80868B]">{name}</span><span className="break-all font-mono-google text-sm text-[#202124]">{value}</span><button aria-label={tr("datatools.text_63d90d9773") + name} onClick={async () => { if (await copyText(value)) notify('ok', msg("datatools.text_8f6f8d979c")); }} className="rounded-full p-1.5 text-[#0B57D0] hover:bg-[#E8F0FE]"><Copy className="h-3.5 w-3.5" /></button></div>;
  return <div className="space-y-5">
    <div className="grid gap-4 sm:grid-cols-2"><label><span className="mb-2 block text-xs font-medium text-[#5F6368]">{tr("datatools.text_90dba12191")}</span><div className="flex overflow-hidden rounded-xl border border-[#DADCE0] bg-white">
      <input aria-label={tr("datatools.text_90dba12191")} value={stamp} onChange={(e) => setStamp(e.target.value)} className="w-full min-w-0 px-3 py-2.5 font-mono-google text-sm outline-none" />
      <select aria-label={tr("datatools.text_868bf123e0")} value={unit} onChange={(e) => { const next = e.target.value as typeof unit; if (valid) setStamp(String(Math.floor(milliseconds / (next === 'seconds' ? 1000 : 1)))); setUnit(next); }} className="border-l border-[#DADCE0] px-3 text-xs"><option value="seconds">{tr("datatools.text_9dcdc2b289")}</option><option value="milliseconds">{tr("datatools.text_9659733917")}</option></select>
    </div></label>
    <label><span className="mb-2 block text-xs font-medium text-[#5F6368]">{tr("datatools.text_45e30de660")}</span><input aria-label={tr("datatools.text_75bc054e14")} type="datetime-local" step="1" value={dateInput} className={field + ' font-mono-google text-xs'}
      onChange={(event) => { setDateInput(event.target.value); const value = new Date(event.target.value).getTime(); if (Number.isFinite(value)) setStamp(String(Math.floor(value / (unit === 'seconds' ? 1000 : 1)))); }} /></label></div>
    <button onClick={() => setStamp(String(Math.floor(Date.now() / (unit === 'seconds' ? 1000 : 1))))} className="rounded-full bg-[#E8F0FE] px-4 py-2 text-xs font-medium text-[#0B57D0]">{tr("datatools.text_8595bf43ea")}</button>
    {valid ? <div className="space-y-2">{row(tr("datatools.text_9f457338b7"), date.toLocaleString(getLocale(), { hour12: false }))}{row('UTC', date.toISOString())}{row(tr("datatools.text_9dcdc2b289"), String(Math.floor(milliseconds / 1000)))}{row(tr("datatools.text_9659733917"), String(milliseconds))}</div> : <p className="text-sm text-[#B3261E]">{tr("datatools.text_30b6b977d1")}</p>}
  </div>;
}

function RandomTool({ notify }: Props) {
  useLocale();
  const [length, setLength] = useState(16); const [symbols, setSymbols] = useState(true);
  const [password, setPassword] = useState(() => randomPassword(16, true)); const [identifier, setIdentifier] = useState(uuid);
  return <div className="space-y-6">
    <div className="rounded-2xl bg-[#F7F9FC] p-5"><label className="mb-5 block text-sm"><span className="mb-3 flex justify-between"><span>{tr("datatools.text_63f4d70584")}</span><span className="font-mono-google">{length}{' '}{tr("datatools.text_1aa9c4170b")}</span></span><input aria-label={tr("datatools.text_63f4d70584")} type="range" min="6" max="40" value={length} onChange={(e) => { const next = Number(e.target.value); setLength(next); setPassword(randomPassword(next, symbols)); }} className="w-full accent-[#0B57D0]" /></label>
      <label className="flex items-center gap-2 text-sm text-[#5F6368]"><input type="checkbox" checked={symbols} onChange={(e) => { const next = e.target.checked; setSymbols(next); setPassword(randomPassword(length, next)); }} className="accent-[#0B57D0]" />{tr("datatools.text_5f21592d66")}</label></div>
    <div><div className="mb-2 flex justify-between text-xs text-[#80868B]"><span>{tr("datatools.text_d7a101216e")}</span><button onClick={() => setPassword(randomPassword(length, symbols))} className="text-[#0B57D0]">{tr("datatools.text_3221a042ea")}</button></div><div className="flex items-center gap-3 rounded-xl border border-[#DADCE0] p-4"><span className="min-w-0 flex-1 break-all font-mono-google text-lg text-[#0B57D0]">{password}</span><button aria-label={tr("datatools.text_c49aca3e41")} onClick={async () => { if (await copyText(password)) notify('ok', msg("datatools.text_4c6ed50852")); }}><Copy className="h-4 w-4 text-[#0B57D0]" /></button></div></div>
    <div><div className="mb-2 flex justify-between text-xs text-[#80868B]"><span>UUID v4</span><button onClick={() => setIdentifier(uuid())} className="text-[#0B57D0]">{tr("datatools.text_3221a042ea")}</button></div><div className="flex items-center gap-3 rounded-xl border border-[#DADCE0] p-4"><span className="min-w-0 flex-1 break-all font-mono-google text-sm">{identifier}</span><button aria-label={tr("datatools.text_1cff2ff46b")} onClick={async () => { if (await copyText(identifier)) notify('ok', msg("datatools.text_b11221509c")); }}><Copy className="h-4 w-4 text-[#0B57D0]" /></button></div></div>
    <p className="text-xs text-[#80868B]">{tr("datatools.text_6fb706a90a")}</p>
  </div>;
}

export const DataTools: React.FC<Props> = ({ notify }) => {
  useLocale();
  const [tool, setTool] = useState<Tool>('json');
  const [input, setInput] = useState(''); const [direction, setDirection] = useState<'encode' | 'decode'>('encode');
  const [compact, setCompact] = useState(false); const [trim, setTrim] = useState(false); const [ignoreEmpty, setIgnoreEmpty] = useState(true);
  const [copied, setCopied] = useState(false);
  let output = ''; let error = ''; let details = ''; let jwt: { header: string; payload: string } | null = null;
  try {
    if (input) {
      if (tool === 'json') output = JSON.stringify(JSON.parse(input), null, compact ? undefined : 2);
      if (tool === 'base64') output = direction === 'encode' ? encode(input) : decode(input);
      if (tool === 'url') output = direction === 'encode' ? encodeURIComponent(input) : decodeURIComponent(input);
      if (tool === 'jwt') {
        const parts = input.trim().split('.'); if (parts.length !== 3) throw new Error(msg("datatools.text_5126b48cc7"));
        jwt = { header: JSON.stringify(JSON.parse(decode(parts[0])), null, 2), payload: JSON.stringify(JSON.parse(decode(parts[1])), null, 2) };
        output = JSON.stringify({ header: JSON.parse(jwt.header), payload: JSON.parse(jwt.payload) }, null, 2);
      }
      if (tool === 'lines') {
        const seen = new Set<string>(); const lines = input.split(/\r?\n/);
        const result = lines.filter((line) => { const key = trim ? line.trim() : line; if (ignoreEmpty && !key.trim()) return false; if (seen.has(key)) return false; seen.add(key); return true; });
        output = result.map((line) => trim ? line.trim() : line).join('\n'); details = lines.length + tr("datatools.text_089ce21828") + result.length + tr("datatools.text_05198195b9");
      }
    }
  } catch (reason: any) { error = reason.message || tr("datatools.text_1429748120"); }
  const active = tools.find((item) => item.id === tool)!;
  return <div className="grid min-w-0 gap-5 lg:grid-cols-[174px_minmax(0,1fr)]">
    <nav aria-label={tr("datatools.text_4d5b5d2e93")} className="grid grid-cols-2 gap-1 rounded-2xl bg-[#F7F9FC] p-2 sm:grid-cols-4 lg:block lg:space-y-1">
      {tools.map((item) => <button key={item.id} onClick={() => { setTool(item.id); setCopied(false); }} aria-current={tool === item.id ? 'page' : undefined} className={'inline-flex min-w-0 items-center gap-2 whitespace-nowrap rounded-xl px-2.5 py-3 text-xs lg:flex lg:w-full lg:gap-3 lg:px-3.5 lg:text-sm ' + (tool === item.id ? 'bg-[#D3E3FD] font-medium text-[#041E49]' : 'text-[#5F6368] hover:bg-[#EDF1F7]')}>
        <item.icon className="h-4 w-4" />{displayMessage(item.name)}
      </button>)}
    </nav>
    <section className="min-w-0 rounded-2xl border border-[#E0E4EB] p-4 sm:p-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3"><h3 className="text-base font-medium">{displayMessage(active.name)}</h3>
        {(tool === 'base64' || tool === 'url') && <div className="flex rounded-full bg-[#F0F4F9] p-1">{(['encode', 'decode'] as const).map((value) => <button key={value} onClick={() => setDirection(value)} className={'rounded-full px-4 py-1.5 text-xs ' + (direction === value ? 'bg-white text-[#0B57D0] shadow-sm' : 'text-[#5F6368]')}>{value === 'encode' ? tr("datatools.text_e66883ffd1") : tr("datatools.text_233fbf3cec")}</button>)}</div>}
        {tool === 'json' && <div className="flex rounded-full bg-[#F0F4F9] p-1">{[false, true].map((value) => <button key={String(value)} onClick={() => setCompact(value)} className={'rounded-full px-4 py-1.5 text-xs ' + (compact === value ? 'bg-white text-[#0B57D0] shadow-sm' : 'text-[#5F6368]')}>{value ? tr("datatools.text_a22879cda6") : tr("datatools.text_f69273dbbe")}</button>)}</div>}
      </div>
      {tool === 'timestamp' ? <TimestampTool notify={notify} /> : tool === 'hash' ? <HashTool notify={notify} /> : tool === 'random' ? <RandomTool notify={notify} /> : <>
        {tool === 'lines' && <div className="mb-4 flex flex-wrap gap-5 text-xs text-[#5F6368]"><label className="flex items-center gap-2"><input type="checkbox" checked={ignoreEmpty} onChange={(e) => setIgnoreEmpty(e.target.checked)} />{tr("datatools.text_89014e5c46")}</label><label className="flex items-center gap-2"><input type="checkbox" checked={trim} onChange={(e) => setTrim(e.target.checked)} />{tr("datatools.text_6c03ffdaec")}</label></div>}
        <div className="grid min-w-0 gap-4 xl:grid-cols-2">
          <div className="min-w-0"><div className="mb-2 flex justify-between text-xs text-[#80868B]"><span>{tr("datatools.text_2087c777c0")}</span><button onClick={() => setInput('')} className="hover:text-[#0B57D0]">{tr("datatools.text_1ef3de06b3")}</button></div><textarea aria-label={tr("datatools.text_ccb1a530a4")} value={input} onChange={(e) => setInput(e.target.value)} spellCheck={false} placeholder={tool === 'json' ? '{\n  "hello": "world"\n}' : tool === 'jwt' ? tr("datatools.text_565093e916") : tr("datatools.text_81d4da6a23")} className={textarea} /></div>
          <div className="min-w-0"><div className="mb-2 flex justify-between text-xs text-[#80868B]"><span>{tr("datatools.text_bb7ef73495")}</span><button disabled={!output} onClick={async () => { if (await copyText(output)) { setCopied(true); window.setTimeout(() => setCopied(false), 1500); } }} className="inline-flex items-center gap-1 text-[#0B57D0] disabled:opacity-30">{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied ? tr("datatools.text_8f6f8d979c") : tr("datatools.text_63d90d9773")}</button></div><textarea aria-label={tr("datatools.text_26c4095737")} value={error ? '' : output} readOnly spellCheck={false} placeholder={tr("datatools.text_3d8b1a30cb")} className={textarea + ' bg-[#F7F9FC]'} /></div>
        </div>
        {error && <p role="status" className="mt-3 break-words text-xs text-[#B3261E]">{displayMessage(error)}</p>}
        {details && <p className="mt-3 text-xs text-[#80868B]">{details}</p>}
        {tool === 'jwt' && <p className="mt-3 text-xs text-[#80868B]">{tr("datatools.text_d75930f491")}</p>}
      </>}
    </section>
  </div>;
};
