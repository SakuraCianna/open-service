import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { createHead } from '@vueuse/head';
import { LoadingPlugin } from 'vue-loading-overlay';

import { installAbortSignalPolyfill } from 'abort-signal-polyfill';

import shadow from 'vue-shadow-dom';
import { plausible } from './plugins/plausible.plugin';
import { requestManualUpdate } from '@/portal/update-state';
import { appBaseUrl } from '@/utils/base-url';
import '@/portal/portal.css';
import '@/utils/json5-bigint';
import '@/utils/json5-bignum';

import 'virtual:uno.css';

import { naive } from './plugins/naive.plugin';

import App from './App.vue';
import router from './router';
import { i18nPlugin } from './plugins/i18n.plugin';
import { toolsSettings } from './tools-settings';
import { initializePortalLocale } from '@/portal/locale';

// Keep the current input alive after a deployment or a failed chunk request.
window.addEventListener('vite:preloadError', (event: Event) => {
  event.preventDefault();
  requestManualUpdate();
});
installAbortSignalPolyfill();

// Clean up only the legacy content fields used by this upstream application.
for (const key of [
  'json-prettify:raw-json',
  'json-prettify:schema-data',
  'json-prettify:schema',
  'json-editor:data',
  'json-editor:schema-data',
  'json-editor:schema',
]) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* Storage may be disabled. */
  }
}
if ('serviceWorker' in navigator) {
  const scope = new URL(appBaseUrl, window.location.origin).href;
  navigator.serviceWorker
    .getRegistrations()
    .then((registrations) => {
      for (const registration of registrations) {
        if (registration.scope === scope) {
          void registration.unregister();
        }
      }
    })
    .catch(() => {});
}
async function mountApp() {
await initializePortalLocale();
const app = createApp(App);

app.config.globalProperties.$itToolsSettings = toolsSettings;

app.use(LoadingPlugin);
app.use(createPinia());
app.use(createHead());
app.use(i18nPlugin);
app.use(router);
app.use(naive);
app.use(plausible);
app.use(shadow);

app.mount('#app');
}
void mountApp();
