import i18next, { type TOptions } from 'i18next';
import { initReactI18next, useTranslation } from 'react-i18next';
import messages from '../../../../shared/i18n/messages.json';
import { en, zh } from './resources';

export type Locale = 'zh-CN' | 'en';
export const localeKey = 'open-service:locale';
export const localeEvent = 'open-service:locale';
const marker = '@open-service/message:';
type Namespaces = typeof zh;
export type TranslationKey = { [N in keyof Namespaces]: `${N & string}.${keyof Namespaces[N] & string}` }[keyof Namespaces];
type Value<K extends TranslationKey> = K extends `${infer N}.${infer T}`
  ? N extends keyof Namespaces ? T extends keyof Namespaces[N] ? Namespaces[N][T] : never : never : never;
type Variables<S> = S extends `${string}{{${infer P}}}${infer Rest}` ? P | Variables<Rest> : never;
type Arguments<K extends TranslationKey> = [Variables<Value<K>>] extends [never]
  ? [params?: Record<string, unknown>]
  : [params: Record<Variables<Value<K>>, unknown>];

export function validLocale(value: unknown): value is Locale { return value === 'zh-CN' || value === 'en'; }

export function initialLocale(): Locale {
  let saved: string | null = null;
  try { saved = localStorage.getItem(localeKey); } catch { /* A disabled preference store must not prevent sign-in. */ }
  if (validLocale(saved)) return saved;
  const cookie = document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith('os_locale='))?.slice(10);
  if (validLocale(cookie)) return cookie;
  for (const language of navigator.languages || [navigator.language]) {
    if (/^en(?:-|$)/i.test(language)) return 'en';
    if (/^zh(?:-|$)/i.test(language)) return 'zh-CN';
  }
  return 'zh-CN';
}

function apiResources(locale: Locale) {
  return Object.fromEntries(Object.entries(messages).map(([code, text]) => [code, text[locale]]));
}

export const i18n = i18next.createInstance();
void i18n.use(initReactI18next).init({
  lng: initialLocale(), fallbackLng: 'zh-CN', supportedLngs: ['zh-CN', 'en'],
  resources: { 'zh-CN': { ...zh, api: apiResources('zh-CN') }, en: { ...en, api: apiResources('en') } },
  ns: [...Object.keys(zh), 'api'], defaultNS: 'common', keySeparator: false,
  initAsync: false, interpolation: { escapeValue: false }, react: { useSuspense: false },
});

export const getLocale = (): Locale => i18n.resolvedLanguage === 'en' ? 'en' : 'zh-CN';
export function useLocale(): Locale {
  useTranslation('common');
  return getLocale();
}

export function persistLocale(locale: Locale) {
  try { localStorage.setItem(localeKey, locale); } catch { /* The cookie still shares the preference with embedded tools. */ }
  document.cookie = `os_locale=${locale}; Path=/; SameSite=Lax; Max-Age=31536000${location.protocol === 'https:' ? '; Secure' : ''}`;
}

export function syncLocale(locale: Locale) {
  if (getLocale() !== locale) void i18n.changeLanguage(locale);
  document.documentElement.lang = locale;
}

export function changeLocale(locale: Locale) {
  persistLocale(locale);
  syncLocale(locale);
  window.dispatchEvent(new CustomEvent(localeEvent, { detail: { locale } }));
}

export function tr<K extends TranslationKey>(key: K, ...[params]: Arguments<K>): string {
  const separator = key.indexOf('.');
  const options: TOptions = { ns: key.slice(0, separator), ...(params as Record<string, unknown> | undefined) };
  return String(i18n.t(key.slice(separator + 1), options));
}

// Store a message identity so an existing notice follows a later language switch.
export function msg<K extends TranslationKey>(key: K, ...[params]: Arguments<K>): string {
  return marker + JSON.stringify({ kind: 'ui', key, params });
}

export function apiMessage(payload: unknown, kind: 'error' | 'message' | 'progress' | 'task' | 'status' | 'container_note' | 'container_status' | 'text' = 'error'): string {
  if (!payload || typeof payload !== 'object') return '';
  const data = payload as Record<string, unknown>;
  const code = data[kind === 'error' ? 'code' : `${kind}_code`];
  const params = data[kind === 'error' ? 'params' : `${kind}_params`];
  const fallback = data[kind === 'progress' ? 'progress_msg' : kind === 'status' ? 'status_text' : kind];
  if (typeof code === 'string' && Object.hasOwn(messages, code)) {
    return marker + JSON.stringify({ kind: 'api', key: code, params, fallback });
  }
  return typeof fallback === 'string' ? fallback : '';
}

export function displayMessage(value: unknown): string {
  if (typeof value !== 'string') return value instanceof Error ? displayMessage(value.message) : '';
  if (value.startsWith(marker)) {
    try {
      const data = JSON.parse(value.slice(marker.length));
      const params = data.params && typeof data.params === 'object' ? Object.fromEntries(
        Object.entries(data.params).map(([name, item]) => [name, typeof item === 'string' ? displayMessage(item) : item])
      ) : {};
      if (data.kind === 'api' && Object.hasOwn(messages, data.key)) return String(i18n.t(data.key, { ns: 'api', ...params }));
      if (data.kind === 'ui' && typeof data.key === 'string') return tr(data.key as TranslationKey, params as never);
    } catch { return tr('common.unknownError'); }
    return tr('common.unknownError');
  }
  return value;
}

const serviceKeys = {
  drive: ['common.serviceDrive', 'common.descriptionDrive'],
  watch: ['common.serviceWatch', 'common.descriptionWatch'],
  watch_party: ['common.serviceWatch', 'common.descriptionWatch'],
  downloader: ['common.serviceDownloader', 'common.descriptionDownloader'],
  applio: ['common.serviceApplio', 'common.descriptionApplio'],
  toolbox: ['common.serviceToolbox', 'common.descriptionToolbox'],
} as const;
export function serviceText(id: string, fallback: string, description = false) {
  const code = `service.${id}.${description ? 'description' : 'name'}`;
  if (Object.hasOwn(messages, code)) return String(i18n.t(code, { ns: 'api' }));
  const keys = serviceKeys[id as keyof typeof serviceKeys];
  return keys ? tr(keys[description ? 1 : 0]) : fallback;
}
