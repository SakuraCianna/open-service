import {
  type MaybeRef,
  type RemovableRef,
  type StorageLike,
  type UseStorageOptions,
  get,
  useStorage,
} from '@vueuse/core';
import { getCurrentInstance, ref } from 'vue';

export { useQueryParam, useQueryParamOrStorage, useITStorage, getITToolsSetting };

// Inputs never enter location/history or browser storage in the portal build.
// Preferences are deliberately allowlisted; new tool fields default to memory.
const preferenceKeys = new Set([
  'favoriteToolsName',
  'isMenuCollapsed',
  'json-prettify:indent-size',
  'json-prettify:sort-keys',
  'json-prettify:unescape-unicode',
  'json-prettify:unescape-json',
  'json-prettify:repair-json',
  'json-editor:indent-size',
  'json-editor:auto-height',
  'base64-string-converter:encode-url-safe',
  'base64-string-converter:decode-url-safe',
  'base64-string-converter:encoding',
  'url-encode:enc',
  'hash-text:encoding',
  'uuid-generator:version',
  'uuid-generator:quantity',
  'uuid-generator:bare',
  'uuid-generator:upper',
  'token-generator:count',
  'token-generator:length',
  'token-generator:uppercase',
  'token-generator:lowercase',
  'token-generator:numbers',
  'token-generator:symbols',
  'token-generator:ambiguous',
  'jwt-gen:alg',
]);

function useQueryParam<T>({
  tool,
  name,
  defaultValue,
}: {
  tool: string;
  name: string;
  defaultValue: T;
}): RemovableRef<T> {
  return ref(get(getITToolsSetting(`${tool}:${name}`, defaultValue))) as RemovableRef<T>;
}

function useQueryParamOrStorage<T>({
  name,
  storageName,
  defaultValue,
}: {
  name: string;
  storageName: string;
  defaultValue: T;
}): RemovableRef<T> {
  return useITStorage(storageName, getITToolsSetting(`${storageName.split(':')[0]}:${name}`, defaultValue));
}

function useITStorage<T>(
  key: string,
  defaults: MaybeRef<T>,
  storage?: StorageLike,
  options?: UseStorageOptions<T>,
): RemovableRef<T> {
  const value = getITToolsSetting(key, defaults);
  if (!preferenceKeys.has(key)) {
    return ref(get(value)) as RemovableRef<T>;
  }
  return useStorage<T>(`open-service:it-tools:${key}`, value, storage, options);
}

function getITToolsSetting<T>(key: string, defaultValue: MaybeRef<T>): MaybeRef<T> {
  const settings = getCurrentInstance()?.appContext.config.globalProperties.$itToolsSettings;
  if (!settings) {
    return defaultValue;
  }
  if (key.includes(':')) {
    const [tool, subkey] = key.split(':');
    return settings[tool]?.[subkey] ?? defaultValue;
  }
  return settings[key] ?? defaultValue;
}
