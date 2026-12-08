// The gateway and the bundled catalog-server run on the SDK 2.x packages.
// @modelcontextprotocol/sdk (1.x) is only a devDependency, for test fixtures and
// the demo that play 2025-era backends and clients: nothing that ships under
// src/ or catalog-server/ may import it, or a production install breaks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

for (const dir of ['src', 'catalog-server']) {
  test(`${dir}/ imports no @modelcontextprotocol/sdk (1.x) module`, () => {
    const files = readdirSync(path.join(ROOT, dir), { recursive: true }).filter(n => /\.(ts|[cm]?js)$/.test(n));
    assert.ok(files.length > 0, `no source files found in ${dir}/`);
    const offenders = [];
    for (const f of files) {
      const text = readFileSync(path.join(ROOT, dir, f), 'utf8');
      for (const m of text.matchAll(/(?:from|import\(|require\()\s*['"](@modelcontextprotocol\/sdk[^'"]*)['"]/g)) offenders.push(`${f}: ${m[1]}`);
    }
    assert.deepEqual(offenders, []);
  });
}

test('@modelcontextprotocol/sdk (1.x) is not a runtime dependency', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies['@modelcontextprotocol/sdk'], undefined);
  assert.equal(pkg.optionalDependencies?.['@modelcontextprotocol/sdk'], undefined);
});
