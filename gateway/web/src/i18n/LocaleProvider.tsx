import { useEffect, type ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { getLocale, i18n, localeEvent, localeKey, persistLocale, syncLocale, validLocale } from './index';

export function LocaleProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const locale = getLocale();
    persistLocale(locale);
    syncLocale(locale);
    const storage = (event: StorageEvent) => {
      if (event.key === localeKey && validLocale(event.newValue)) syncLocale(event.newValue);
    };
    const sameDocument = (event: Event) => {
      const value = (event as CustomEvent).detail?.locale;
      if (validLocale(value)) syncLocale(value);
    };
    window.addEventListener('storage', storage);
    window.addEventListener(localeEvent, sameDocument);
    return () => {
      window.removeEventListener('storage', storage);
      window.removeEventListener(localeEvent, sameDocument);
    };
  }, []);
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}
