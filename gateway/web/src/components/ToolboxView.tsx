import { tr, msg, displayMessage, useLocale } from "../i18n";
import React, { lazy, useRef, useState } from 'react';
import { ArrowLeftRight, Braces, Image as ImageIcon, Music2 } from 'lucide-react';
import { LazyPanel } from './LazyPanel';
import { EmbeddedTool } from './toolbox/EmbeddedTool';

const AudioTools = lazy(() => import('./toolbox/AudioTools').then((module) => ({ default: module.AudioTools })));
const ImageTools = lazy(() => import('./toolbox/ImageTools').then((module) => ({ default: module.ImageTools })));

interface Props {
  notify: (type: 'ok' | 'err', text: string) => void;
  onUploadAudio: (file: File) => Promise<{ filename: string; rel_path: string }>;
}
const tabs = [
  { id: 'convert', name: msg("toolbox.text_aa28ba7640"), icon: ArrowLeftRight },
  { id: 'audio', name: msg("toolbox.text_255ac986c1"), icon: Music2 },
  { id: 'image', name: msg("toolbox.text_3b8e67c024"), icon: ImageIcon },
  { id: 'data', name: msg("toolbox.text_4d5b5d2e93"), icon: Braces },
] as const;
type Tab = typeof tabs[number]['id'];

export const ToolboxView: React.FC<Props> = ({ notify, onUploadAudio }) => {
  useLocale();
  const [active, setActive] = useState<Tab>('convert');
  const [visited, setVisited] = useState<Set<Tab>>(() => new Set(['convert']));
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const select = (id: Tab) => { setActive(id); setVisited((old) => new Set([...old, id])); };
  return <div className="flex h-full min-h-0 min-w-0 flex-col rounded-3xl border border-[#E0E4EB] bg-white p-4 sm:p-7" aria-label={tr("toolbox.text_deebb61dcf")}>
    <div role="tablist" aria-label={tr("toolbox.text_4a4890026b")} className="mb-7 grid shrink-0 grid-cols-2 gap-2 rounded-2xl bg-[#F0F4F9] p-1.5 sm:grid-cols-4">
      {tabs.map((tab, index) => <button key={tab.id} type="button" role="tab" aria-selected={active === tab.id} aria-controls={'tool-' + tab.id} id={'tab-' + tab.id}
        ref={(element) => { buttons.current[index] = element; }} tabIndex={active === tab.id ? 0 : -1}
        onClick={() => select(tab.id)} onKeyDown={(event) => {
          let target = index;
          if (event.key === 'ArrowRight') target = (index + 1) % tabs.length;
          else if (event.key === 'ArrowLeft') target = (index + tabs.length - 1) % tabs.length;
          else if (event.key === 'Home') target = 0;
          else if (event.key === 'End') target = tabs.length - 1;
          else return;
          event.preventDefault(); select(tabs[target].id); buttons.current[target]?.focus();
        }}
        className={'flex items-center justify-center gap-2 rounded-xl px-3 py-3 text-sm font-medium transition-colors ' + (active === tab.id ? 'bg-white text-[#0B57D0] shadow-sm' : 'text-[#5F6368] hover:bg-white/60')}>
        <tab.icon className="h-4 w-4" />{displayMessage(tab.name)}
      </button>)}
    </div>
    {tabs.filter((tab) => visited.has(tab.id)).map((tab) => <section key={tab.id} id={'tool-' + tab.id} role="tabpanel" aria-labelledby={'tab-' + tab.id} hidden={active !== tab.id}
      className={`min-h-0 min-w-0 flex-1 ${tab.id === 'convert' || tab.id === 'data' ? 'overflow-hidden' : 'overflow-y-auto'}`}>
      <LazyPanel>
      {tab.id === 'audio' ? <AudioTools notify={notify} onUploadAudio={onUploadAudio} active={active === 'audio'} />
        : tab.id === 'image' ? <ImageTools notify={notify} />
        : <EmbeddedTool tool={tab.id === 'convert' ? 'convert' : 'data'} />}
      </LazyPanel>
    </section>)}
  </div>;
};
