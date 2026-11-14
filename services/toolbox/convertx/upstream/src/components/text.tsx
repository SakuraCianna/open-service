import { translator, type Locale } from '../helpers/i18n';
export const Text = ({ k, locale, params = {} }: {k: string; locale: Locale; params?: Record<string, unknown>}) =>
  <span data-i18n={k} data-i18n-params={JSON.stringify(params)} safe>{translator(locale)(k, params)}</span>;
