import { useEffect, useRef, useState, type FormEvent } from 'react';
import { apiMessage, displayMessage, msg, tr, useLocale } from '../i18n';
import type { SessionUser } from '../types';
import { DialogFrame } from './ConfirmDialog';
import { LanguageSwitch } from './LanguageSwitch';

interface Props {
  user: SessionUser;
  onComplete: (user: SessionUser) => void;
  onLogout: () => void;
}

export function FirstPasswordDialog({ user, onComplete, onLogout }: Props) {
  useLocale();
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState<'save' | 'logout' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => { request.current?.abort(); }, []);

  const send = async (action: 'save' | 'logout') => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(action);
    setError(null);
    try {
      const response = await fetch(action === 'save' ? '/api/auth/initial-password' : '/api/auth/logout', {
        method: 'POST', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        ...(action === 'save' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ new_password: password }) } : {}),
      });
      const data = await response.json().catch(() => ({}));
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(apiMessage(data) || msg(action === 'save' ? 'common.initialPasswordFailed' : 'app.text_af12092e11'));
      if (action === 'save') onComplete(data.user);
      else onLogout();
    } catch (cause: any) {
      if (!controller.signal.aborted) setError(cause.message || msg('app.text_8407ceab37'));
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (!controller.signal.aborted) setBusy(null);
      }
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (request.current) return;
    if (password.trim().length < 6) { setError(msg('common.passwordMinimum')); return; }
    if (password.trim() === '123456') { setError(msg('common.passwordInitialRejected')); return; }
    if (password !== confirmation) { setError(msg('common.passwordMismatch')); return; }
    void send('save');
  };

  return <DialogFrame title={tr('common.firstPasswordTitle')} busy={Boolean(busy)} onClose={() => {}} testId="first-password-dialog">
    <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
      <p className="min-w-0 break-all text-sm text-[#444746]">{user.email}</p>
      <LanguageSwitch />
    </div>
    <p className="mt-4 text-sm leading-6 text-[#444746]">{tr('common.firstPasswordDescription')}</p>
    <form onSubmit={submit} noValidate className="mt-5 space-y-4">
      <label className="block text-sm font-medium text-[#444746]">
        {tr('common.newPasswordLabel')}
        <input type="password" name="new_password" autoComplete="new-password" data-dialog-initial aria-label={tr('common.newPasswordLabel')} disabled={Boolean(busy)}
          value={password} onChange={(event) => setPassword(event.target.value)}
          className="mt-2 w-full min-w-0 rounded-xl border border-[#747775]/50 px-4 py-3 font-normal text-[#1F1F1F] outline-none focus:border-[#0B57D0] focus:ring-2 focus:ring-[#D3E3FD] disabled:opacity-50" />
      </label>
      <label className="block text-sm font-medium text-[#444746]">
        {tr('common.confirmPasswordLabel')}
        <input type="password" name="confirm_password" autoComplete="new-password" aria-label={tr('common.confirmPasswordLabel')} disabled={Boolean(busy)}
          value={confirmation} onChange={(event) => setConfirmation(event.target.value)}
          className="mt-2 w-full min-w-0 rounded-xl border border-[#747775]/50 px-4 py-3 font-normal text-[#1F1F1F] outline-none focus:border-[#0B57D0] focus:ring-2 focus:ring-[#D3E3FD] disabled:opacity-50" />
      </label>
      {error && <p role="alert" className="rounded-xl bg-[#FCE8E6] p-3 text-sm leading-6 text-[#B3261E]">{displayMessage(error)}</p>}
      <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
        <button type="button" disabled={Boolean(busy)} onClick={() => { void send('logout'); }} className="rounded-full px-5 py-2.5 text-sm text-[#444746] hover:bg-[#F0F4F9] disabled:opacity-50">{busy === 'logout' ? tr('common.signingOut') : tr('app.text_3ab8cc1593')}</button>
        <button type="submit" disabled={Boolean(busy)} className="rounded-full bg-[#0B57D0] px-5 py-2.5 text-sm font-medium text-white disabled:opacity-50">{busy === 'save' ? tr('common.savingPassword') : tr('common.savePassword')}</button>
      </div>
    </form>
  </DialogFrame>;
}
