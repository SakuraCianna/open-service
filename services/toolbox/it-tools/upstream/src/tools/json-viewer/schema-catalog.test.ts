import { describe, expect, it, vi } from 'vitest';
import { fetchSchemaCatalog, resolveSchemaCatalogUrl } from './schema-catalog';

describe('schema-catalog', () => {
  const mirror = { 'json-schemas': { 'catalog-url': ' https://intranet.example/schemastore/catalog.json ' } };

  it('does not contact a public catalog without an explicit mirror', () => {
    expect(resolveSchemaCatalogUrl({}, false)).to.equal('');
    expect(resolveSchemaCatalogUrl({}, true)).to.equal('');
  });

  it('uses the configured mirror online and offline', () => {
    expect(resolveSchemaCatalogUrl(mirror, false)).to.equal('https://intranet.example/schemastore/catalog.json');
    expect(resolveSchemaCatalogUrl(mirror, true)).to.equal('https://intranet.example/schemastore/catalog.json');
  });

  it('does not fetch without a catalog URL', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(await fetchSchemaCatalog('')).to.deep.equal([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

