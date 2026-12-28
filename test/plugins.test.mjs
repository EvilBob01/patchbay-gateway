// Offline tests for backend plugin manifests and discovery (src/plugins.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateManifest, listPlugins, compareVersions } from '../build/plugins.js';

const good = (over = {}) => ({
  schema: 1, id: 'example', title: 'Example', command: 'node',
  args: ['{pluginDir}/index.js', '--host', '{host}', { when: 'port', args: ['--port', '{port}'] }],
  env: { TOKEN: '{token}' },
  fields: [
    { id: 'host', label: 'Host', required: true },
    { id: 'port', label: 'Port', type: 'number' },
    { id: 'token', label: 'Token', type: 'password' },
  ],
  ...over,
});

test('a valid manifest is accepted and normalised', () => {
  const m = validateManifest(good());
  assert.equal(m.defaultName, 'example');
  assert.equal(m.fields[0].type, 'text');
  assert.equal(m.fields[0].required, true);
  assert.equal(m.fields[1].required, false);
  assert.equal(m.installDirectory, '');
});

test('bad manifests are refused with a reason', () => {
  const bad = (over, re) => assert.throws(() => validateManifest(good(over)), re);
  bad({ schema: 2 }, /schema/);
  bad({ id: 'Has Space' }, /id/);
  bad({ title: '' }, /title/);
  bad({ command: '' }, /command/);
  bad({ args: ['{nope}'] }, /unknown placeholder \{nope\}/);
  bad({ env: { 'bad key': 'x' } }, /env/);
  bad({ env: { A: '{ghost}' } }, /unknown placeholder/);
  bad({ args: [{ when: 'ghost', args: ['x'] }] }, /when/);
  bad({ fields: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }], args: [], env: {} }, /duplicate/);
  bad({ fields: [{ id: 'pluginDir', label: 'x' }], args: [], env: {} }, /field id/);
  bad({ fields: [{ id: 'a', label: 'A', type: 'select' }], args: [], env: {} }, /options/);
  bad({ fields: [{ id: 'a', label: 'A', type: 'file' }], args: [], env: {} }, /type/);
  assert.throws(() => validateManifest([]), /object/);
});

test('versions compare numerically', () => {
  assert.ok(compareVersions('0.10.0', '0.9.0') > 0);
  assert.ok(compareVersions('1.0.0', '1.0.0') === 0);
  assert.ok(compareVersions('0.1.0', '0.1.1') < 0);
});

test('discovery: highest version wins, unversioned works, bad manifests are skipped', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'plugins-'));
  try {
    const put = (rel, obj) => {
      const f = path.join(root, rel, 'patchbay-plugin.json');
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj));
    };
    put('example/0.9.0', good({ title: 'Example old' }));
    put('example/0.10.0', good({ title: 'Example new' }));
    put('flat', good({ id: 'flat', title: 'Flat' }));
    put('broken/1.0.0', '{ not json');
    put('invalid/1.0.0', good({ id: 'invalid', command: '' }));
    mkdirSync(path.join(root, 'no-manifest/1.0.0'), { recursive: true });
    const list = await listPlugins(root);
    assert.deepEqual(list.map((p) => [p.id, p.title, p.version]), [
      ['example', 'Example new', '0.10.0'],
      ['flat', 'Flat', ''],
    ]);
    assert.equal(list[0].pluginDir, path.join(root, 'example', '0.10.0'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('discovery: a missing directory means no plugins', async () => {
  assert.deepEqual(await listPlugins(path.join(tmpdir(), 'plugins-does-not-exist-xyz')), []);
});
