import { type Schema, Validator } from 'jsonschema';
import { computed, isRef, onBeforeMount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { type MaybeRef, get } from '@vueuse/core';
import { type SchemaStore, fetchSchemaCatalog, resolveSchemaCatalogUrl } from './schema-catalog';
import { isOfflineMode, toolsSettings } from '@/tools-settings';

export function useJsonSchemaValidation({
  json,
  schemaUrl,
  schemaData,
}: {
  json: MaybeRef<string>;
  schemaUrl: MaybeRef<string>;
  schemaData: MaybeRef<string>;
}) {
  const schemas = ref<SchemaStore[]>([]);
  const schema = ref<Schema | null>(null);
  const { t } = useI18n();
  const issues = ref<{ code?: string; detail: string }[]>([]);
  const errors = computed(() => issues.value.map(({code, detail}) => `${code ? t(code) : ''}${detail}`));

  // Offline without a configured catalog mirror there is no catalog to pick from: only custom or user-entered schemas
  const catalogUrl = resolveSchemaCatalogUrl(toolsSettings, isOfflineMode);
  const catalogAvailable = catalogUrl !== '';

  onBeforeMount(async () => {
    schemas.value = await fetchSchemaCatalog(catalogUrl);
  });

  watch(
    [schemaUrl, schemaData].filter(isRef),
    async () => {
      if (get(schemaUrl) === '') {
        schema.value = null;
        issues.value = [];
      }
      if (get(schemaUrl) === 'custom') {
        try {
          schema.value = JSON.parse(get(schemaData)) as Schema;
        } catch (e: any) {
          issues.value = [{code: 'portal.schemaParse', detail: e.toString()}];
        }
        return;
      }
      if (get(schemaUrl)) {
        try {
          const response = await fetch(get(schemaUrl));
          const schemaJson = await response.json();
          schema.value = schemaJson;
        } catch (e: any) {
          issues.value = [{code: 'portal.schemaFetch', detail: e.toString()}];
        }
      }
    },
    { immediate: true },
  );

  watch(
    [json, schema].filter(isRef),
    () => {
      const schemaValue = get(schema);
      const jsonValue = get(json);
      if (!schemaValue) {
        issues.value = [];
        return;
      }
      if (!jsonValue) {
        issues.value = [];
        return;
      }
      try {
        const validator = new Validator();
        const validationResult = validator.validate(JSON.parseBigNum(jsonValue), schemaValue);
        issues.value = validationResult.errors.map((error) => ({code: 'portal.jsonValidation', detail: error.stack ?? ''}));
      } catch (e: any) {
        issues.value = [{code: 'portal.jsonValidation', detail: e.toString()}];
      }
    },
    { immediate: true },
  );

  return { schemas, errors, catalogAvailable };
}
