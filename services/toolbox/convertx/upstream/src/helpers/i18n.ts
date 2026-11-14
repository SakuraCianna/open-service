import { canonicalLocale, messages, translate } from '../../public/i18n.js';
export type Locale = 'zh-CN' | 'en';
export function requestLocale(request: Request): Locale {
  return canonicalLocale(request.headers.get('x-open-service-locale')) ?? 'zh-CN';
}
export function translator(locale: Locale) { return (key: string, params: Record<string, unknown> = {}) => translate(locale, key, params); }
export function messageKey(message: string): string | undefined {
  return Object.entries(messages).find(([key, values]) => key.startsWith('error.') && (values['zh-CN'] === message || values.en === message))?.[0];
}
export function errorInfo(error: unknown, fallback = 'error.generic'): {code: string; params: Record<string, unknown>; detail?: string} {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const code = messageKey(message);
  if (code) return { code, params: {} };
  const engine = message.match(/^([a-zA-Z0-9_-]+) 转换失败（([^）]+)）。(?: (.*))?$/s);
  if (engine) return { code: 'error.engine', params: {engine: engine[1], exit: engine[2]}, ...(engine[3] ? {detail: engine[3]} : {}) };
  return { code: fallback, params: {}, ...(message ? {detail: message} : {}) };
}
export function errorBody(locale: Locale, error: unknown, fallback = 'error.generic') {
  const info = errorInfo(error, fallback);
  return { ...info, message: translate(locale, info.code, info.params) };
}
