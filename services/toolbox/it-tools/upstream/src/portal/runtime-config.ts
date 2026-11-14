import { reactive } from 'vue';
import defaultFilter from '../../public/tools-filter.json';
import defaultSettings from '../../public/tools-settings.json';
import { appBaseUrl } from '@/utils/base-url';
import type { ToolsFilter } from '@/tools/tools.types';
import type { ToolsSettings } from '@/utils/tools-settings';

const files = ['tools-filter.json', 'tools-settings.json', 'external-tools.json'] as const;
type ConfigFile = (typeof files)[number];
const defaults = {
  'tools-filter.json': defaultFilter,
  'tools-settings.json': defaultSettings,
  'external-tools.json': [],
};

export const runtimeConfig = reactive({
  filter: defaultFilter as ToolsFilter,
  settings: { ...defaultSettings } as ToolsSettings,
  failures: [] as ConfigFile[],
  retrying: false,
});

function validate(file: ConfigFile, value: unknown) {
  if (file === 'external-tools.json') {
    if (!Array.isArray(value) || value.length !== 0) {
      throw new Error('External tools are disabled');
    }
    return;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid configuration');
  }
  if (file === 'tools-filter.json') {
    for (const expression of Object.values(value)) {
      if (expression !== undefined && typeof expression !== 'string') {
        throw new Error('Invalid filter');
      }
      if (expression) {
        new RegExp(String(expression), 'i');
      }
    }
  }
}

async function loadFile(file: ConfigFile) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const request = fetch(`${appBaseUrl}${file}`, { signal: controller.signal, cache: 'no-store' }).then(
      async (response) => {
        if (!response.ok) {
          throw new Error('Configuration unavailable');
        }
        const value: unknown = await response.json();
        validate(file, value);
        return value;
      },
    );
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Configuration timeout'));
      }, 10_000);
    });
    return { file, value: await Promise.race([request, timeout]), failed: false };
  } catch {
    return { file, value: defaults[file], failed: true };
  } finally {
    clearTimeout(timer);
  }
}

export async function loadRuntimeConfig(retry = false) {
  if (runtimeConfig.retrying) {
    return;
  }
  runtimeConfig.retrying = true;
  try {
    const results = await Promise.all((retry ? [...runtimeConfig.failures] : files).map(loadFile));
    for (const { file, value, failed } of results) {
      runtimeConfig.failures = runtimeConfig.failures.filter((item) => item !== file);
      if (failed) {
        runtimeConfig.failures.push(file);
      }
      if (file === 'tools-filter.json') {
        runtimeConfig.filter = value as ToolsFilter;
      }
      if (file === 'tools-settings.json') {
        // Offline browser tools and private input handling are deployment boundaries.
        Object.assign(runtimeConfig.settings, defaultSettings, value, { offline: true });
      }
    }
  } finally {
    runtimeConfig.retrying = false;
  }
}

await loadRuntimeConfig();
