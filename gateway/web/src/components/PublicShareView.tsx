import { tr, msg, apiMessage, displayMessage, useLocale } from "../i18n";
import React, { useEffect, useState } from 'react';
import { Download, ShieldCheck, Clock, Copy, Check, FileText, AlertCircle, ArrowLeft } from 'lucide-react';
import { ShareItem } from '../types';
import { formatBytes } from '../utils/sha256';
import { LanguageSwitch } from './LanguageSwitch';

interface Props {
  token: string;
}

export const PublicShareView: React.FC<Props> = ({ token }) => {
  useLocale();
  const [info, setInfo] = useState<ShareItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [copiedSha, setCopiedSha] = useState(false);

  useEffect(() => {
    fetch(`/api/public/share/${encodeURIComponent(token)}/info`)
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) {
          throw new Error(apiMessage(data) || msg("publicshare.text_95e359c84d"));
        }
        setInfo(data);
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [token]);

  const copySha256 = () => {
    if (!info) return;
    navigator.clipboard.writeText(info.file_sha256);
    setCopiedSha(true);
    setTimeout(() => setCopiedSha(false), 2000);
  };

  const getRemainingText = (expiresAt: number) => {
    const diffSec = expiresAt - Math.floor(Date.now() / 1000);
    if (diffSec <= 0) return tr("publicshare.text_2fe0e3339a");
    const days = Math.floor(diffSec / 86400);
    const hours = Math.floor((diffSec % 86400) / 3600);
    if (days > 0) return tr("publicshare.text_c2e345ab94", { p0: days, p1: hours });
    const mins = Math.floor((diffSec % 3600) / 60);
    return tr("publicshare.text_a85f3535d9", { p0: hours, p1: mins });
  };

  return (
    <div className="min-h-screen bg-[#F8FAFD] flex flex-col justify-center items-center px-4 py-12">
      <div className="absolute right-4 top-4"><LanguageSwitch /></div>
      <div className="w-full max-w-lg bg-white rounded-[28px] border border-[#E1E3E1] shadow-sm p-8">
        <div className="flex items-center justify-between mb-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-full bg-[#D3E3FD] flex items-center justify-center text-[#0B57D0] font-semibold text-lg">
              O
            </div>
            <div>
              <h1 className="text-lg font-medium text-[#1F1F1F]">{tr("publicshare.text_72821271ca")}</h1>
              <p className="text-xs text-[#444746]">{tr("publicshare.text_512017df9f")}</p>
            </div>
          </div>
          <a
            href="/"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[#0B57D0] hover:bg-[#F0F4F9] px-3 py-1.5 rounded-full transition"
          >
            <ArrowLeft className="w-3.5 h-3.5" />{tr("publicshare.text_d66f4359da")}</a>
        </div>

        {loading && (
          <div className="py-12 text-center text-sm text-[#444746]">{tr("publicshare.text_51dea870fe")}</div>
        )}

        {error && (
          <div className="bg-[#FCE8E6] border border-[#F9DEDC] text-[#B3261E] rounded-2xl p-5 flex items-start gap-3">
            <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
            <div>
              <div className="font-medium text-sm">{tr("publicshare.text_db26ec2cc0")}</div>
              <div className="text-xs mt-1 opacity-90">{displayMessage(error)}</div>
            </div>
          </div>
        )}

        {info && (
          <div className="space-y-6">
            <div className="bg-[#F0F4F9] rounded-2xl p-5 flex items-center gap-4">
              <div className="w-12 h-12 rounded-2xl bg-[#D3E3FD] text-[#0B57D0] flex items-center justify-center shrink-0">
                <FileText className="w-6 h-6" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="font-medium text-base text-[#1F1F1F] truncate" title={info.filename}>
                  {info.filename}
                </div>
                <div className="text-xs text-[#444746] mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-mono-google font-medium text-[#0B57D0]">
                    {formatBytes(info.file_size)}
                  </span>
                  <span>•</span>
                  <span>{tr("publicshare.text_3991b7c433")}{' '}{info.owner_email}</span>
                  <span>•</span>
                  <span>{tr('common.downloads', { count: info.download_count })}</span>
                </div>
              </div>
            </div>

            <div className="space-y-3 text-xs">
              <div className="flex items-center justify-between text-[#444746] bg-[#F8FAFD] px-4 py-3 rounded-xl border border-[#E1E3E1]">
                <span className="inline-flex items-center gap-1.5">
                  <Clock className="w-4 h-4 text-[#0B57D0]" />{tr("publicshare.text_9c2a28e8f9")}</span>
                <span className="font-medium text-[#1F1F1F]">{getRemainingText(info.expires_at)}</span>
              </div>

              <div className="bg-[#F8FAFD] p-4 rounded-xl border border-[#E1E3E1] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-[#444746] font-medium">
                    <ShieldCheck className="w-4 h-4 text-[#146C2E]" />{tr("publicshare.text_c719a7c2a2")}</span>
                  <button
                    onClick={copySha256}
                    className="inline-flex items-center gap-1 text-[#0B57D0] hover:underline cursor-pointer"
                  >
                    {copiedSha ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedSha ? tr("publicshare.text_8f6f8d979c") : tr("publicshare.text_63d90d9773")}
                  </button>
                </div>
                <div className="font-mono-google text-[11px] text-[#1F1F1F] break-all bg-white px-3 py-2 rounded-lg border border-[#E1E3E1]">
                  {info.file_sha256}
                </div>
              </div>
            </div>

            <a
              href={`/api/public/share/${encodeURIComponent(info.token)}/download`}
              download={info.filename}
              className="w-full py-3.5 px-6 rounded-full bg-[#0B57D0] hover:bg-[#0842A0] text-white font-medium text-sm flex items-center justify-center gap-2 shadow-sm transition"
            >
              <Download className="w-4 h-4" />{tr("publicshare.text_3926d1bb98")}</a>
          </div>
        )}
      </div>
    </div>
  );
};
