import { useEffect, useId, useRef, type ReactNode } from 'react';
import { tr, useLocale } from '../i18n';

interface DialogProps {
  title: string;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
  testId?: string;
}

export function DialogFrame({ title, busy, onClose, children, testId }: DialogProps) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const state = useRef({ busy, onClose });
  state.current = { busy, onClose };
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = panel.current;
    const controls = () => Array.from(root?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]') || []);
    (root?.querySelector<HTMLElement>('[data-dialog-initial]:not(:disabled)') || controls()[0] || root)?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!state.current.busy) state.current.onClose();
      } else if (event.key === 'Tab') {
        const targets = controls();
        const first = targets[0];
        const last = targets[targets.length - 1];
        if (!first) { event.preventDefault(); root?.focus(); }
        else if (event.shiftKey && (document.activeElement === first || document.activeElement === root)) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && (document.activeElement === last || !root?.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onMouseDown={(event) => {
    if (event.target === event.currentTarget && !busy) onClose();
  }}>
    <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={busy} tabIndex={-1} data-testid={testId}
      className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-3xl bg-white p-6 shadow-xl focus:outline-none">
      <h2 id={titleId} className="text-lg font-medium text-[#1F1F1F]">{title}</h2>
      {children}
    </div>
  </div>;
}

interface ConfirmProps extends Omit<DialogProps, 'children'> {
  description: string;
  error?: string | null;
  onConfirm: () => void;
  children?: ReactNode;
  confirmLabel?: string;
}

export function ConfirmDialog({ description, error, onConfirm, children, confirmLabel, ...dialog }: ConfirmProps) {
  useLocale();
  return <DialogFrame {...dialog}>
    <p className="mt-3 whitespace-pre-wrap break-words text-sm leading-6 text-[#444746]">{description}</p>
    {children}
    {error && <p role="alert" className="mt-4 rounded-xl bg-[#FCE8E6] p-3 text-sm text-[#B3261E]">{error}</p>}
    <div className="mt-6 flex justify-end gap-2">
      <button type="button" data-dialog-initial disabled={dialog.busy} onClick={dialog.onClose} className="rounded-full px-5 py-2.5 text-sm text-[#444746] hover:bg-[#F0F4F9] disabled:opacity-50">{tr('app.text_3fd47edce4')}</button>
      <button type="button" disabled={dialog.busy} onClick={onConfirm} className="rounded-full bg-[#B3261E] px-5 py-2.5 text-sm font-medium text-white disabled:opacity-50">{dialog.busy ? tr('common.deleting') : confirmLabel || tr('common.deleteConfirm')}</button>
    </div>
  </DialogFrame>;
}
