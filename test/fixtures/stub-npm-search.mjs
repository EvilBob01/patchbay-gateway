// Preloaded (`node --import`) into the catalog-server under test: no network. The
// npm search answers with one package whose description is the URL asked for, and
// one that the curated list already has.
globalThis.fetch = async (url) => ({
  ok: true,
  json: async () => ({ objects: [
    { package: { name: '@y/ext-one', description: String(url) } },
    { package: { name: '@X/Server-GitHub' } },
  ] }),
});
