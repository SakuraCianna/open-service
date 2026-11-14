import { getCurrentLocale, loadLocaleMessages, setCurrentLocale } from '@/plugins/i18n.plugin';

export type PortalLocale = 'zh-CN' | 'en';
const key = 'open-service:locale';

export function canonicalLocale(value: unknown): PortalLocale | undefined {
  return value === 'zh-CN' || value === 'en' ? value : undefined;
}

export function readPortalLocale(): PortalLocale {
  try {
    const saved = canonicalLocale(localStorage.getItem(key));
    if (saved) { return saved; }
  } catch { /* Storage may be disabled. */ }
  const cookie = canonicalLocale(document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith('os_locale='))?.slice(10));
  if (cookie) { return cookie; }
  for (const language of navigator.languages || [navigator.language]) {
    if (/^en(?:-|$)/i.test(language)) { return 'en'; }
    if (/^zh(?:-|$)/i.test(language)) { return 'zh-CN'; }
  }
  return 'zh-CN';
}

let requestId = 0;
export async function applyPortalLocale(locale: PortalLocale) {
  const request = ++requestId;
  const internal = locale === 'zh-CN' ? 'zh' : 'en';
  await loadLocaleMessages(internal);
  if (request !== requestId) { return; }
  setCurrentLocale(internal);
  document.documentElement.lang = locale;
}

export async function initializePortalLocale() {
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) { void applyPortalLocale(readPortalLocale()); }
  });
  window.addEventListener('open-service:locale', (event) => {
    const value = canonicalLocale((event as CustomEvent<{ locale?: unknown }>).detail?.locale);
    if (value) { void applyPortalLocale(value); }
  });
  await applyPortalLocale(readPortalLocale());
}

export function selectPortalLocale(locale: PortalLocale) {
  try { localStorage.setItem(key, locale); } catch { /* Keep the current page usable. */ }
  document.cookie = `os_locale=${locale}; Path=/; SameSite=Lax; Max-Age=31536000${location.protocol === 'https:' ? '; Secure' : ''}`;
  window.dispatchEvent(new CustomEvent('open-service:locale', { detail: { locale } }));
}

export function currentPortalLocale(): PortalLocale {
  return getCurrentLocale() === 'en' ? 'en' : 'zh-CN';
}
