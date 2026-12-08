// Southbound protocol eras (client.ts): the gateway negotiates with each backend
// ('auto': server/discover, falling back to initialize), so an SDK 1.x backend
// stays 2025-era and an SDK 2.4 backend is spoken to as 2026-07-28; "protocol":
// "legacy" in the backend's config skips the probe. Both northbound eras reach
// both kinds of backend. A backend's MRTR input_required is not relayed yet: it
// must surface as a clear error, never as an empty or partial result.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttpGateway } from './fixtures/httpGateway.mjs';
import { connect, rawModern } from './fixtures/eras.mjs';

const here = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const node = (file, ...args) => ({ type: 'stdio', command: process.execPath, args: [path.join(here, file), ...args] });

const gw = await startHttpGateway({ ALLOWED_KEYS: 'k1' }, {
  prefix: 'southbound-eras-',
  mcpServers: {
    old: node('fake-backend.mjs', '--name=old'),
    neu: node('modern-backend.mjs', '--name=neu'),
    pinned: { ...node('modern-backend.mjs', '--name=pinned'), protocol: 'legacy' },
  },
});
after(() => gw.stop());
const KEY = { 'x-api-key': 'k1' };

test('each backend is spoken to in its own era: SDK 1.x 2025-era, SDK 2.4 2026-07-28, "protocol": "legacy" honoured', () => {
  const out = gw.output();
  assert.match(out, /Backend "old" speaks the 2025-era protocol/);
  assert.match(out, /Backend "neu" speaks MCP 2026-07-28 \(stateless\)/);
  assert.doesNotMatch(out, /Backend "pinned" speaks/, 'no probe for a backend configured legacy');
});

test('both northbound eras reach a 2026-07-28 and a 2025-era backend', async () => {
  for (const mode of ['pinned', 'legacy']) {
    const c = await connect(gw.base, mode, KEY);
    try {
      const hello = await c.client.callTool({ name: 'neu__hello', arguments: {} });
      assert.equal(hello.content[0].text, 'hello from neu (modern)', mode);
      const legacyServed = await c.client.callTool({ name: 'pinned__hello', arguments: {} });
      assert.equal(legacyServed.content[0].text, 'hello from pinned (legacy)', mode);
      const old = await c.client.callTool({ name: 'old__read-command', arguments: { command: 'id' } });
      assert.equal(JSON.parse(old.content[0].text).backend, 'old', mode);
    } finally { await c.close(); }
  }
});

test('MRTR is not relayed yet: a backend input_required is a clear error on both northbound eras', async () => {
  for (const mode of ['pinned', 'legacy']) {
    const c = await connect(gw.base, mode, KEY);
    try {
      const e = await c.client.callTool({ name: 'neu__confirm', arguments: {} }).then(r => ({ result: r }), err => err);
      assert.ok(!e.result, `${mode}: no result may be passed on, got ${JSON.stringify(e.result)}`);
      assert.equal(e.code, -32603, mode);
      assert.match(e.message, /asked for more input/);
      assert.match(e.message, /does not relay multi-round-trip/);
      // The same backend on a 2025-era connection: its SDK's legacy shim
      // answers in-band (isError) itself; the gateway passes that on as is.
      const shim = await c.client.callTool({ name: 'pinned__confirm', arguments: {} });
      assert.equal(shim.isError, true, mode);
      assert.match(shim.content[0].text, /did not declare the required capability/);
    } finally { await c.close(); }
  }
});

test("a 2026-07-28 backend's own cache hints never reach the caller: the gateway's answer is private", async () => {
  const r = await rawModern(gw.base, 'resources/read', { uri: 'res://neu/doc' }, { headers: KEY, name: 'res://neu/doc' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.result.contents[0].text, 'doc from neu');
  assert.equal(r.body.result.cacheScope, 'private');
  assert.equal(r.body.result.ttlMs, 0);
  assert.equal(r.body.result._meta['io.modelcontextprotocol/serverInfo'].name, 'patchbay-gateway');
});
