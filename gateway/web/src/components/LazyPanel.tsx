import { tr, useLocale } from "../i18n";
import React, { Component, Suspense, useEffect, useState } from 'react';

function LoadingState() {
  useLocale();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 8000);
    return () => clearTimeout(timer);
  }, []);
  return <div role="status" className="p-6 text-sm text-[#444746]">
    <p>{slow ? tr("lazypanel.text_ab2aeb407c") : tr("lazypanel.text_21bd738e0d")}</p>
    {slow && <>
      <p className="mt-2 text-xs leading-6 text-[#747775]">{tr("lazypanel.text_4e2befd86c")}</p>
      <button type="button" onClick={() => window.location.reload()} className="mt-3 rounded-full bg-[#0B57D0] px-4 py-2 text-xs font-medium text-white">{tr("lazypanel.text_9366e1784d")}</button>
    </>}
  </div>;
}

class LoadBoundary extends Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    if (this.state.failed) return <div role="alert" className="rounded-2xl border border-[#E1E3E1] bg-white p-6 text-sm text-[#444746]">
      <p>{tr("lazypanel.text_90ebbf59a2")}</p>
      <p className="mt-2 text-xs text-[#747775]">{tr("lazypanel.text_5163bbacd7")}</p>
      <button type="button" onClick={() => window.location.reload()} className="mt-4 rounded-full bg-[#0B57D0] px-4 py-2 text-xs font-medium text-white">{tr("lazypanel.text_9e6320b91e")}</button>
    </div>;
    return this.props.children;
  }
}

export function LazyPanel({ children }: { children: React.ReactNode }) {
  useLocale();
  return <LoadBoundary><Suspense fallback={<LoadingState />}>
    {children}
  </Suspense></LoadBoundary>;
}
