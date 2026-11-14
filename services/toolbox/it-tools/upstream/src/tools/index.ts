import { shallowReactive, watch } from 'vue';
import type { ToolCategory, ToolWithCategory } from './tools.types';
import { runtimeConfig } from '@/portal/runtime-config';

// The build pool is explicit and separate from the runtime filter. Unselected
// upstream sources remain in the repository but are not imported by this entry.
const modules = import.meta.glob<true, string, ToolWithCategory>(
  [
    './json-viewer/index.ts',
    './json-editor/index.ts',
    './json-minify/index.ts',
    './json-diff/index.ts',
    './json-to-yaml-converter/index.ts',
    './yaml-to-json-converter/index.ts',
    './json-to-toml/index.ts',
    './toml-to-json/index.ts',
    './json-to-csv/index.ts',
    './csv-to-json/index.ts',
    './jwt-generator/index.ts',
    './jwt-parser/index.ts',
    './base64-string-converter/index.ts',
    './base64-hex-converter/index.ts',
    './url-encoder/index.ts',
    './date-time-converter/index.ts',
    './hash-text/index.ts',
    './uuid-generator/index.ts',
    './token-generator/index.ts',
  ],
  { eager: true, import: 'tool' },
);

export const availableTools: ToolWithCategory[] = Object.values(modules);
export const tools = shallowReactive<ToolWithCategory[]>([]);
export const toolsByCategory = shallowReactive<ToolCategory[]>([]);

watch(
  [() => runtimeConfig.filter, () => runtimeConfig.settings],
  () => {
    const filter = runtimeConfig.filter;
    const regex = (value?: string) => (value ? new RegExp(value, 'i') : null);
    const includeTool = regex(filter.includeToolsFilterRegex);
    const excludeTool = regex(filter.excludeToolsFilterRegex);
    const includeCategory = regex(filter.includeCategoryFilterRegex);
    const excludeCategory = regex(filter.excludeCategoryFilterRegex);
    const selected = availableTools.filter((tool) => {
      const needsInternet =
        typeof tool.requiresInternet === 'function'
          ? tool.requiresInternet(runtimeConfig.settings)
          : tool.requiresInternet;
      if (needsInternet) {
        return false;
      }
      // Upstream include rules take precedence over exclude rules.
      if (includeTool?.test(tool.path) || includeCategory?.test(tool.category)) {
        return true;
      }
      if (excludeTool?.test(tool.path) || excludeCategory?.test(tool.category)) {
        return false;
      }
      return true;
    });
    tools.splice(0, tools.length, ...selected);
    const categories: ToolCategory[] = [];
    for (const tool of selected) {
      let group = categories.find((group) => group.name === tool.category);
      if (!group) {
        group = { name: tool.category, components: [] };
        categories.push(group);
      }
      group.components.push(tool);
    }
    toolsByCategory.splice(0, toolsByCategory.length, ...categories);
  },
  { immediate: true, deep: true },
);
