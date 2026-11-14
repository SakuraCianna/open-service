import { type Locale, translator } from '../helpers/i18n';
import { Text } from './text';
export const Header = ({ webroot = "", locale = 'zh-CN' }: {
  loggedIn?: boolean; accountRegistration?: boolean; allowUnauthenticated?: boolean;
  hideHistory?: boolean; webroot?: string; branding?: string; locale?: Locale;
}) => (
  <header class="worker-toolbar">
    <nav data-i18n-aria-label="navigation" aria-label={translator(locale)('navigation')}><a href={`${webroot}/`}><Text k="new" locale={locale} /></a><a href={`${webroot}/history`}><Text k="history" locale={locale} /></a><button type="button" data-language="true" data-i18n-aria-label="language" aria-label={translator(locale)('language')} hidden>EN</button></nav>
  </header>
);
