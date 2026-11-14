import { tr, msg, apiMessage, displayMessage, useLocale } from "../../i18n";
import React, { useEffect, useRef, useState } from 'react';
import { ExternalLink, LoaderCircle } from 'lucide-react';

type Tool = 'convert' | 'data';
const applications = {
  convert: { name: msg("embeddedtool.text_aa28ba7640"), url: '/toolbox/convert/' },
  data: { name: msg("embeddedtool.text_4d5b5d2e93"), url: '/toolbox/data/' },
} as const;

export function EmbeddedTool({ tool }: { tool: Tool }) {
  useLocale();
  const application = applications[tool];
  const [attempt, setAttempt] = useState(0);
  const [opened, setOpened] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);
  const [slow, setSlow] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    let mounted = true;
    setChecking(true);
    setError(null);
    void (async () => {
      try {
        const response = await fetch('/api/toolbox/apps', { cache: 'no-store', signal: controller.signal });
        const result = await response.json();
        if (!response.ok) throw new Error(response.status === 401 ? msg("embeddedtool.text_9b9681c3f5") : apiMessage(result) || msg("embeddedtool.text_72497ddc58"));
        if (!result[tool]?.available) throw new Error(msg("embeddedtool.text_e007e33679", { p0: application.name }));
        if (mounted) setOpened(true);
      } catch (failure) {
        if (mounted) setError(controller.signal.aborted ? msg("embeddedtool.text_1ae8cfa907") : failure instanceof Error ? failure.message : msg("embeddedtool.text_72497ddc58"));
      } finally {
        clearTimeout(timeout);
        if (mounted) setChecking(false);
      }
    })();
    return () => { mounted = false; controller.abort(); clearTimeout(timeout); };
  }, [tool, attempt, application.name]);

  useEffect(() => {
    if (!opened || loaded) { setSlow(false); return; }
    const timer = setTimeout(() => setSlow(true), 10000);
    return () => clearTimeout(timer);
  }, [opened, loaded]);

  const retry = () => {
    if (opened && error) { setOpened(false); setLoaded(false); }
    setAttempt((value) => value + 1);
  };
  const onLoad = () => {
    const document = frame.current?.contentDocument;
    if (!document || document.URL === 'about:blank') return;
    if (document.contentType === 'application/json') {
      try { setError(apiMessage(JSON.parse(document.body.innerText)) || msg("embeddedtool.text_c378da2079")); }
      catch { setError(msg("embeddedtool.text_c378da2079")); }
    }
    setLoaded(true);
  };

  return <div className="flex h-full min-h-0 min-w-0 flex-col">
    {opened && <div className="mb-2 flex shrink-0 justify-end">
      <a href={application.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs text-[#0B57D0] hover:bg-[#E8F0FE]">
        <ExternalLink className="h-3.5 w-3.5" />{tr("embeddedtool.text_1a1281a5e5")}</a>
    </div>}
    {error && <div role="alert" className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl bg-[#FCE8E6] px-4 py-3 text-sm text-[#B3261E]">
      <span>{displayMessage(error)}</span>
      <button type="button" disabled={checking} onClick={retry} className="rounded-full bg-white px-4 py-2 text-xs disabled:opacity-40">{tr("embeddedtool.text_b8784c8dd5")}</button>
    </div>}
    {!opened && !error && <div role="status" className="flex min-h-64 items-center justify-center gap-2 text-sm text-[#5F6368]">
      <LoaderCircle className="h-4 w-4 animate-spin" />{tr('common.openingTool', { name: displayMessage(application.name) })}
    </div>}
    {opened && <div className="relative min-h-0 flex-1">
      {!loaded && <div role="status" className="absolute inset-x-0 top-5 flex justify-center gap-2 text-sm text-[#5F6368]">
        <LoaderCircle className="h-4 w-4 animate-spin" />{slow ? tr("embeddedtool.text_5d92d1536f") : tr("embeddedtool.text_f020e4630a")}
        {slow && <button type="button" onClick={() => { setError(''); setOpened(false); setLoaded(false); setAttempt((value) => value + 1); }} className="text-[#0B57D0]">{tr("embeddedtool.text_9f24062367")}</button>}
      </div>}
      <iframe ref={frame} src={application.url} title={displayMessage(application.name)} onLoad={onLoad}
        onError={() => setError(msg("embeddedtool.text_c378da2079"))}
        className="block h-full min-h-0 w-full rounded-2xl border border-[#E1E3E1] bg-white" />
    </div>}
  </div>;
}
