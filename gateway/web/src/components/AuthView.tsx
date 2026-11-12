import React, { useState } from 'react';
import { Mail, Lock, KeyRound, ArrowRight, CheckCircle2, AlertCircle } from 'lucide-react';
import { SessionUser } from '../types';

interface Props {
  onLoginSuccess: (user: SessionUser) => void;
}

export const AuthView: React.FC<Props> = ({ onLoginSuccess }) => {
  const [mode, setMode] = useState<'login' | 'reset'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [sendingCode, setSendingCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || '登录失败');
      }
      onLoginSuccess(data.user);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleSendCode = async () => {
    if (!email.trim()) {
      setError('请先输入你的登录邮箱');
      return;
    }
    setError(null);
    setNotice(null);
    setSendingCode(true);
    try {
      const res = await fetch('/api/auth/send-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, purpose: 'reset_password' }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || '发送验证码失败');
      }
      setNotice(data.message);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setSendingCode(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code, new_password: newPassword }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || '重置密码失败');
      }
      setNotice('密码重置成功！请使用新密码登录。');
      setPassword('');
      setCode('');
      setNewPassword('');
      setMode('login');
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F0F4F9] flex flex-col justify-center items-center px-4 py-12">
      <div className="w-full max-w-[440px] bg-white rounded-[28px] p-8 md:p-10 shadow-sm border border-[#E1E3E1]">
        {/* Google 标志性多色顶栏徽章 */}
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
          {mode === 'login' ? '登录服务中心' : '邮箱验证码找回密码'}
        </h1>
        <p className="text-sm text-[#444746] mt-2">
          {mode === 'login'
            ? '使用管理员发送至你邮箱的账号与 6 位初始密码登录'
            : '向你的注册邮箱发送 6 位验证码以重置登录密码'}
        </p>

        {error && (
          <div className="mt-5 bg-[#FCE8E6] text-[#B3261E] text-xs rounded-2xl p-3.5 flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {notice && (
          <div className="mt-5 bg-[#E6F4EA] text-[#137333] text-xs rounded-2xl p-3.5 flex items-start gap-2.5">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{notice}</span>
          </div>
        )}

        {mode === 'login' ? (
          <form onSubmit={handleLogin} className="mt-6 space-y-4">
            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">
                邮箱账号（唯一凭证）
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-[#747775] absolute left-4 top-1/2 -translate-y-1/2" />
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="friend@qq.com"
                  className="w-full pl-11 pr-4 py-3 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] focus:ring-2 focus:ring-[#D3E3FD] outline-none text-sm transition"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">登录密码</label>
              <div className="relative">
                <Lock className="w-4 h-4 text-[#747775] absolute left-4 top-1/2 -translate-y-1/2" />
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="输入 6 位初始密码或自设密码"
                  className="w-full pl-11 pr-4 py-3 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] focus:ring-2 focus:ring-[#D3E3FD] outline-none text-sm transition"
                />
              </div>
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setNotice(null);
                  setMode('reset');
                }}
                className="text-sm font-medium text-[#0B57D0] hover:bg-[#F0F4F9] px-3 py-2 rounded-full transition cursor-pointer"
              >
                忘记密码 / 修改密码？
              </button>

              <button
                type="submit"
                disabled={loading}
                className="px-6 py-2.5 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white font-medium text-sm inline-flex items-center gap-2 shadow-sm disabled:opacity-50 transition cursor-pointer"
              >
                {loading ? '正在验证...' : '登录'}
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleResetPassword} className="mt-6 space-y-4">
            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">你的注册邮箱</label>
              <div className="flex gap-2">
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="friend@qq.com"
                  className="flex-1 px-4 py-2.5 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm"
                />
                <button
                  type="button"
                  onClick={handleSendCode}
                  disabled={sendingCode}
                  className="px-4 py-2.5 rounded-xl bg-[#D3E3FD] hover:bg-[#C2E7FF] text-[#041E49] font-medium text-xs shrink-0 transition cursor-pointer"
                >
                  {sendingCode ? '发送中...' : '获取 6 位验证码'}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">
                邮箱 6 位验证码
              </label>
              <div className="relative">
                <KeyRound className="w-4 h-4 text-[#747775] absolute left-4 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  required
                  maxLength={6}
                  value={code}
                  onChange={(e) => setCode(e.target.value.toUpperCase())}
                  placeholder="6 位验证码"
                  className="w-full pl-11 pr-4 py-2.5 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm font-mono-google tracking-widest uppercase"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#444746] mb-1.5">
                设置新密码（至少 6 位）
              </label>
              <input
                type="password"
                required
                minLength={6}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="输入新密码"
                className="w-full px-4 py-2.5 rounded-xl border border-[#747775]/50 focus:border-[#0B57D0] outline-none text-sm"
              />
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setNotice(null);
                  setMode('login');
                }}
                className="text-sm font-medium text-[#0B57D0] hover:bg-[#F0F4F9] px-3 py-2 rounded-full transition cursor-pointer"
              >
                返回登录
              </button>

              <button
                type="submit"
                disabled={loading}
                className="px-6 py-2.5 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white font-medium text-sm shadow-sm disabled:opacity-50 transition cursor-pointer"
              >
                {loading ? '提交中...' : '确认重置密码'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
