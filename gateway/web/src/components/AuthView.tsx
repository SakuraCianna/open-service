import { tr, msg, apiMessage, displayMessage, useLocale } from "../i18n";
import React, { useEffect, useRef, useState } from 'react';
import { Mail, Lock, KeyRound, ArrowRight, CheckCircle2, AlertCircle } from 'lucide-react';
import { SessionUser } from '../types';
import { LanguageSwitch } from './LanguageSwitch';

interface Props {
  onLoginSuccess: (user: SessionUser) => void;
  initialNotice?: string | null;
}

export const AuthView: React.FC<Props> = ({ onLoginSuccess, initialNotice }) => {
  useLocale();
  const [mode, setMode] = useState<'login' | 'reset'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [sendingCode, setSendingCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(initialNotice || null);
  const requestsRef = useRef(new Set<AbortController>());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const request of requestsRef.current) request.abort();
      requestsRef.current.clear();
    };
  }, []);

  const authRequest = async (url: string, body: unknown) => {
    const controller = new AbortController();
    requestsRef.current.add(controller);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const data = await response.json();
      if (controller.signal.aborted || !mountedRef.current) return null;
      if (!response.ok) throw new Error(apiMessage(data) || msg("auth.text_126fbf59cf"));
      return data;
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current) return null;
      throw err;
    } finally {
      requestsRef.current.delete(controller);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      const data = await authRequest('/api/auth/login', { email: email.trim(), password });
      if (!data) return;
      onLoginSuccess(data.user);
    } catch (err: any) {
      setError(err.message);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  const handleSendCode = async () => {
    if (!email.trim()) {
      setError(msg("auth.text_7f83cdaa77"));
      return;
    }
    setError(null);
    setNotice(null);
    setSendingCode(true);
    try {
      const data = await authRequest('/api/auth/send-code', { email: email.trim(), purpose: 'reset_password' });
      if (!data) return;
      setNotice(apiMessage(data, 'message'));
    } catch (err: any) {
      setError(err.message);
    } finally {
      if (mountedRef.current) setSendingCode(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      const data = await authRequest('/api/auth/reset-password', { email: email.trim(), code: code.trim(), new_password: newPassword });
      if (!data) return;
      setNotice(msg("auth.text_73f38d2bb3"));
      setPassword('');
      setCode('');
      setNewPassword('');
      setMode('login');
    } catch (err: any) {
      setError(err.message);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F0F4F9] flex flex-col justify-center items-center px-4 py-12">
      <div className="absolute right-4 top-4"><LanguageSwitch /></div>
      <div className="w-full max-w-[420px] bg-white rounded-[28px] p-6 sm:p-8 md:p-10 shadow-sm border border-[#E1E3E1]">
        <div className="flex items-center gap-2.5 mb-6">
          <div className="flex gap-1">
            <span className="w-2.5 h-2.5 rounded-full bg-[#4285F4]" />
            <span className="w-2.5 h-2.5 rounded-full bg-[#EA4335]" />
            <span className="w-2.5 h-2.5 rounded-full bg-[#FBBC05]" />
            <span className="w-2.5 h-2.5 rounded-full bg-[#34A853]" />
          </div>
          <span className="text-sm font-medium text-[#444746] tracking-tight">Open-Service</span>
        </div>

        <h1 className="text-2xl font-normal text-[#1F1F1F]">
          {mode === 'login' ? tr("auth.text_1e2df9c307") : tr("auth.text_a724003001")}
        </h1>
        <p className="text-xs text-[#444746] mt-2">
          {mode === 'login'
            ? tr("auth.text_3d0f0e1ff6")
            : tr("auth.text_e4476357ab")}
        </p>

        {error && (
          <div className="mt-5 bg-[#FCE8E6] text-[#B3261E] text-xs rounded-2xl p-3.5 flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{displayMessage(error)}</span>
          </div>
        )}

        {notice && (
          <div className="mt-5 bg-[#E6F4EA] text-[#137333] text-xs rounded-2xl p-3.5 flex items-start gap-2.5">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{displayMessage(notice)}</span>
          </div>
        )}

        {mode === 'login' ? (
          <form onSubmit={handleLogin} className="mt-6 space-y-4">
            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">{tr("auth.text_73075237fd")}</label>
              <div className="relative">
                <Mail className="w-4 h-4 text-[#747775] absolute left-4 top-1/2 -translate-y-1/2" />
                <input
                  type="email"
                  aria-label={tr('auth.text_73075237fd')}
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@qq.com"
                  className="w-full pl-11 pr-4 py-3 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] focus:ring-2 focus:ring-[#D3E3FD] outline-none text-sm transition"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">{tr("auth.text_a621ab606d")}</label>
              <div className="relative">
                <Lock className="w-4 h-4 text-[#747775] absolute left-4 top-1/2 -translate-y-1/2" />
                <input
                  type="password"
                  aria-label={tr('auth.text_a621ab606d')}
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={tr("auth.text_7673702e6f")}
                  className="w-full pl-11 pr-4 py-3 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] focus:ring-2 focus:ring-[#D3E3FD] outline-none text-sm transition"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setNotice(null);
                  setMode('reset');
                }}
                className="whitespace-nowrap text-xs font-medium text-[#0B57D0] hover:bg-[#F0F4F9] px-1 sm:px-3 py-2 rounded-full transition cursor-pointer"
              >{tr("auth.text_1d02d7f1c5")}</button>

              <button
                type="submit"
                disabled={loading}
                className="ml-auto shrink-0 whitespace-nowrap px-6 py-2.5 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white font-medium text-sm inline-flex items-center gap-2 shadow-sm disabled:opacity-50 transition cursor-pointer"
              >
                {loading ? tr("auth.text_c0b692e4f5") : tr("auth.text_1e2df9c307")}
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleResetPassword} className="mt-6 space-y-4">
            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">{tr("auth.text_73075237fd")}</label>
              <div className="flex gap-2">
                <input
                  type="email"
                  aria-label={tr('auth.text_73075237fd')}
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@qq.com"
                  className="flex-1 px-4 py-2.5 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm"
                />
                <button
                  type="button"
                  onClick={handleSendCode}
                  disabled={sendingCode}
                  className="px-4 py-2.5 rounded-xl bg-[#D3E3FD] hover:bg-[#C2E7FF] text-[#041E49] font-medium text-xs shrink-0 transition cursor-pointer"
                >
                  {sendingCode ? tr("auth.text_9d2ee1e4d8") : tr("auth.text_3b91d186d4")}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">{tr("auth.text_f0b7e00f07")}</label>
              <div className="relative">
                <KeyRound className="w-4 h-4 text-[#747775] absolute left-4 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  aria-label={tr('auth.text_f0b7e00f07')}
                  required
                  maxLength={6}
                  value={code}
                  onChange={(e) => setCode(e.target.value.toUpperCase())}
                  placeholder={tr("auth.text_2e5612c198")}
                  className="w-full pl-11 pr-4 py-2.5 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm font-mono-google tracking-widest uppercase"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">{tr("auth.text_50d7074834")}</label>
              <input
                type="password"
                required
                minLength={6}
                aria-label={tr('auth.text_50d7074834')}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder={tr("auth.text_db8d780342")}
                className="w-full px-4 py-2.5 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setNotice(null);
                  setMode('login');
                }}
                className="whitespace-nowrap text-xs font-medium text-[#0B57D0] hover:bg-[#F0F4F9] px-1 sm:px-3 py-2 rounded-full transition cursor-pointer"
              >{tr("auth.text_747b0f9082")}</button>

              <button
                type="submit"
                disabled={loading}
                className="ml-auto shrink-0 whitespace-nowrap px-6 py-2.5 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white font-medium text-sm shadow-sm disabled:opacity-50 transition cursor-pointer"
              >
                {loading ? tr("auth.text_2fb1db2875") : tr("auth.text_abacb1a0c3")}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
