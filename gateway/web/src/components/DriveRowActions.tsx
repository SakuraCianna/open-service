import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Edit3, FolderInput, MoreHorizontal, Trash2 } from 'lucide-react';
import { tr, useLocale } from '../i18n';
import type { FileItem } from '../types';

interface Props {
  item: FileItem;
  disabled: boolean;
  onMove: () => void;
  onRename: () => void;
  onDelete: () => void;
}

export function DriveRowActions({ item, disabled, onMove, onRename, onDelete }: Props) {
  useLocale();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const focusLast = useRef(false);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const show = (last = false) => {
    const rect = trigger.current?.getBoundingClientRect();
    if (!rect || disabled) return;
    focusLast.current = last;
    setPosition({ left: Math.max(8, Math.min(innerWidth - 200, rect.right - 192)), top: innerHeight - rect.bottom < 156 ? Math.max(8, rect.top - 148) : rect.bottom + 4 });
    setOpen(true);
  };
  const close = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
  useEffect(() => {
    if (!open) return;
    const buttons = menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    if (buttons?.length) buttons[focusLast.current ? buttons.length - 1 : 0].focus({ preventScroll: true });
    const outside = (event: Event) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) setOpen(false);
    };
    const hide = () => setOpen(false);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('click', outside);
    window.addEventListener('resize', hide);
    window.addEventListener('scroll', hide, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('click', outside);
      window.removeEventListener('resize', hide);
      window.removeEventListener('scroll', hide, true);
    };
  }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') || []);
    const index = buttons.findIndex((button) => button === document.activeElement);
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    else if (event.key === 'Tab') close();
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const target = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length;
      buttons[target]?.focus({ preventScroll: true });
    }
  };
  const select = (action: () => void) => { close(); action(); };
  const label = tr('app.fileMore', { name: item.name });
  return <>
    <button ref={trigger} type="button" data-drive-more={item.rel_path} aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} disabled={disabled}
      onClick={() => { if (open) close(); else show(); }} onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); show(event.key === 'ArrowUp'); }
      }} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#444746] transition hover:bg-[#E9EEF6] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0B57D0] disabled:opacity-50 sm:h-9 sm:w-9"><MoreHorizontal className="h-4 w-4" /></button>
    {open && createPortal(<div ref={menu} id={id} role="menu" aria-label={label} data-drive-actions={item.rel_path} onKeyDown={keydown}
      style={position} className="fixed z-[60] w-48 max-w-[calc(100vw-1rem)] rounded-2xl border border-[#E1E3E1] bg-white p-1 shadow-lg">
      <button type="button" role="menuitem" tabIndex={-1} data-drive-action="move" onClick={() => select(onMove)} className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm text-[#444746] hover:bg-[#F0F4F9] focus:bg-[#E8F0FE] focus:outline-none"><FolderInput className="h-4 w-4" />{tr('common.move')}</button>
      <button type="button" role="menuitem" tabIndex={-1} data-drive-action="rename" onClick={() => select(onRename)} className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm text-[#444746] hover:bg-[#F0F4F9] focus:bg-[#E8F0FE] focus:outline-none"><Edit3 className="h-4 w-4" />{tr('app.text_0d0cbac2ee')}</button>
      <button type="button" role="menuitem" tabIndex={-1} data-drive-action="delete" onClick={() => select(onDelete)} className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm text-[#B3261E] hover:bg-[#FCE8E6] focus:bg-[#FCE8E6] focus:outline-none"><Trash2 className="h-4 w-4" />{tr('app.text_2f9daa8289')}</button>
    </div>, document.body)}
  </>;
}
