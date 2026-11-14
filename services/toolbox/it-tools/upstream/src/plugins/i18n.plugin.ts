import { get } from '@vueuse/core';
import { merge } from 'es-toolkit/compat';
import type { Plugin } from 'vue';
import { watch } from 'vue';
import { createI18n } from 'vue-i18n';
import enBaseMessages from '../../locales/en.yml';
import { portalMessages } from '@/portal/messages';

const DEFAULT_LOCALE = String(import.meta.env.VITE_LANGUAGE || 'en');
const FALLBACK_LOCALE = 'en';

// English is available at startup; Chinese tool messages use the same explicit
// build pool as the tool entry so hidden tools do not trigger locale downloads.
const eagerToolMessages = import.meta.glob('../tools/{json-viewer,json-editor,json-minify,json-diff,json-to-yaml-converter,yaml-to-json-converter,json-to-toml,toml-to-json,json-to-csv,csv-to-json,jwt-generator,jwt-parser,base64-string-converter,base64-hex-converter,url-encoder,date-time-converter,hash-text,uuid-generator,token-generator}/locales/en.yml', { eager: true, import: 'default' });
const lazyBaseMessages = import.meta.glob('../../locales/zh.yml', { import: 'default' });
const lazyToolMessages = import.meta.glob('../tools/{json-viewer,json-editor,json-minify,json-diff,json-to-yaml-converter,yaml-to-json-converter,json-to-toml,toml-to-json,json-to-csv,csv-to-json,jwt-generator,jwt-parser,base64-string-converter,base64-hex-converter,url-encoder,date-time-converter,hash-text,uuid-generator,token-generator}/locales/zh.yml', {
  import: 'default',
});

function localeOfPath(path: string): string {
  return path.replace(/^.*\/([^/]+)\.yml$/, '$1');
}

// Cast: es-toolkit's merge infers a deeply recursive mapped type from the full message
// tree, which makes vue-i18n's generics exceed TS's instantiation depth.
const enMessages = merge({}, enBaseMessages, ...Object.values(eagerToolMessages), portalMessages.en) as Record<string, unknown>;

// The portal builds English and Chinese; this setting may narrow that pair.
export const appLocales = (() => {
  const allLocales = [FALLBACK_LOCALE, ...Object.keys(lazyBaseMessages).map(localeOfPath)].sort();
  const available = String(import.meta.env.VITE_AVAILABLE_LOCALES || '*');
  if (available === '*' || available === 'all') {
    return allLocales;
  }
  const wantedLocales = available.split(',').map((locale) => locale.trim());
  return allLocales.filter((locale) => wantedLocales.includes(locale) || locale === FALLBACK_LOCALE);
})();

const i18n = createI18n({
  legacy: false,
  locale: DEFAULT_LOCALE,
  fallbackLocale: FALLBACK_LOCALE,
  fallbackWarn: false,
  missingWarn: false,
  // Cast: without the unplugin-vue-i18n type shim (absent in tsconfig.vitest.json)
  // vue-i18n's generics reject runtime-shaped message records.
  messages: { [FALLBACK_LOCALE]: enMessages } as Record<string, any>,
});

const loadedLocales = new Set([FALLBACK_LOCALE]);

export async function loadLocaleMessages(locale: string) {
  if (loadedLocales.has(locale)) {
    return;
  }

  const loaders = [
    lazyBaseMessages[`../../locales/${locale}.yml`],
    ...Object.entries(lazyToolMessages)
      .filter(([path]) => localeOfPath(path) === locale)
      .map(([, loader]) => loader),
  ].filter(Boolean);

  if (loaders.length === 0) {
    return;
  }

  const messageParts = await Promise.all(loaders.map((loader) => loader()));
  i18n.global.setLocaleMessage(locale, merge({}, ...messageParts, portalMessages[locale as keyof typeof portalMessages]));
  loadedLocales.add(locale);
}

export const i18nPlugin: Plugin = {
  install: (app) => {
    app.use(i18n);
    // Messages arrive after the switch; vue-i18n falls back to English until
    // setLocaleMessage triggers a reactive re-render. Watching through the getter
    // avoids depending on vue-i18n's locale ref generics.
    watch(
      () => getCurrentLocale(),
      (locale) => loadLocaleMessages(locale),
      { immediate: true },
    );
  },
};

export function getCurrentLocale(): string {
  return get(i18n.global.locale);
}

export function setCurrentLocale(locale: string) {
  i18n.global.locale.value = locale;
}

export const translate = i18n.global.t as typeof i18n.global.t;

