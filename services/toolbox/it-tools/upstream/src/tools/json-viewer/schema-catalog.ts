import { type ToolsSettings, getToolsSettingString } from '@/utils/tools-settings';

export interface SchemaStore {
  name: string;
  description: string;
  url: string;
  fileMatch: string[];
  versions?: string[];
}



// Only an explicitly configured catalog is fetched; the default stays local.
export function resolveSchemaCatalogUrl(settings: ToolsSettings, _offline: boolean): string {
  return getToolsSettingString(settings, 'json-schemas', 'catalog-url');
}

export async function fetchSchemaCatalog(catalogUrl: string): Promise<SchemaStore[]> {
  if (!catalogUrl) {
    return [];
  }
  const catalog = await fetch(catalogUrl);
  const catalogJson: { $schemaUrl: string; schemas: SchemaStore[]; version: number } = await catalog.json();
  return catalogJson.schemas;
}


