import { version } from "../../package.json";
import { type Locale, translator } from '../helpers/i18n';
import { Text } from './text';
import { coreMessages } from '../helpers/coreMessages';
export const BaseHtml = ({ children, title, titleKey = 'title', webroot = "", locale = 'zh-CN' }: {
  children: JSX.Element; title?: string; titleKey?: string; webroot?: string; locale?: Locale;
}) => (
  <html lang={locale}>
    <head>
      <meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <meta name="webroot" content={webroot} /><title data-i18n={titleKey} safe>{title ?? translator(locale)(titleKey)}</title>
      <link rel="stylesheet" href={`${webroot}/fonts.css`} />
      <link rel="stylesheet" href={`${webroot}/generated.css`} />
      <link rel="icon" href={`${webroot}/favicon.svg`} />
    </head>
    <body class="flex min-h-screen w-full flex-col bg-neutral-900 text-neutral-200">
      {children}
      <script id="core-messages" type="application/json">{JSON.stringify(coreMessages).replaceAll('<', '\\u003c')}</script>
      <footer><details><summary><Text k="license" locale={locale} /></summary><a href="https://github.com/C4illin/ConvertX" target="_blank" rel="noreferrer">ConvertX v{version}</a> · AGPL-3.0 · <a href={`${webroot}/LICENSE`}><Text k="fullLicense" locale={locale} /></a></details></footer>
      <script type="module" src={`${webroot}/locale-init.js`} />
    </body>
  </html>
);
