import { changeLocale, tr, useLocale } from '../i18n';

export function LanguageSwitch({ className = '' }: { className?: string }) {
  const locale = useLocale();
  return <div role="group" aria-label={tr('common.language')} className={`inline-flex shrink-0 rounded-full border border-[#DADCE0] bg-white p-0.5 text-xs ${className}`}>
    {(['zh-CN', 'en'] as const).map((value) => <button key={value} type="button" lang={value}
      aria-pressed={locale === value}
      aria-label={tr(value === 'en' ? 'common.languageEnglishAction' : 'common.languageChineseAction')}
      onClick={() => changeLocale(value)}
      className={`rounded-full px-2.5 py-1.5 transition-colors ${locale === value ? 'bg-[#D3E3FD] text-[#0B57D0]' : 'text-[#444746] hover:bg-[#F0F4F9]'}`}>
      {tr(value === 'en' ? 'common.languageEnglish' : 'common.languageChinese')}
    </button>)}
  </div>;
}
