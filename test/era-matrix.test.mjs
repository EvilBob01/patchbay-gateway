// Dual-era /mcp (SDK 2.x): 2025-era clients keep the session path, 2026-07-28
// clients are served statelessly. Era matrix over the real HTTP gateway with
// SDK 2.4 clients in auto, pinned and legacy modes and an SDK 1.x client, then
// the modern path's enforcement parity and wire details (research doc §4.5).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttpGateway } from './fixtures/httpGateway.mjs';
import { connect, rawModern, auditLines, until, MODERN } from './fixtures/eras.mjs';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-backend.mjs');
const backend = (name, ...flags) => ({ type: 'stdio', command: process.execPath, args: [FAKE, 'ssh-mcp', ...flags, `--name=${name}`] });

const ALICE = { authorization: 'Bearer alice-token' };
const BOB = { authorization: 'Bearer bob-token' };

const gw = await startHttpGateway({}, {
  prefix: 'era-matrix-',
  mcpServers: {
    web01: backend('web01'),
    pve: { ...backend('pve', '--extra', '--annotated'), lazy: true, description: 'Hypervisor management' },
  },
  files: {
    'config/users.json': [
      { username: 'alice', token: 'alice-token', createdAt: '2026-01-01T00:00:00.000Z' },
      { username: 'bob', token: 'bob-token', createdAt: '2026-01-01T00:00:00.000Z' },
    ],
    'config/tool_policy.json': {
      default: { allow: [] },
      users: {
        alice: { allow: ['web01/*', 'pve/read-command', 'pve/tail-log'] },
        bob: { allow: ['web01/read-command'] },
      },
    },
  },
});
after(() => gw.stop());

const names = (tools) => tools.map(t => t.name).sort();

test('era matrix: SDK 2.4 auto and pinned negotiate 2026-07-28; legacy and SDK 1.x get a 2025-era session', async () => {
  const seen = {};
  for (const mode of ['auto', 'pinned', 'legacy', 'v1']) {
    const c = await connect(gw.base, mode, ALICE);
    try {
      const tools = names((await c.client.listTools()).tools);
      const call = await c.client.callTool({ name: 'web01__read-command', arguments: { command: 'id' } });
      seen[mode] = {
        era: c.era,
        version: c.client.getNegotiatedProtocolVersion?.() ?? null,
        session: !!c.transport.sessionId,
        tools,
        echoed: JSON.parse(call.content[0].text).tool,
      };
    } finally { await c.close(); }
  }
  for (const m of ['auto', 'pinned']) {
    assert.equal(seen[m].era, 'modern', m);
    assert.equal(seen[m].version, MODERN, m);
    assert.equal(seen[m].session, false, `${m}: no Mcp-Session-Id is minted`);
  }
  assert.equal(seen.legacy.era, 'legacy');
  assert.equal(seen.legacy.version, '2025-11-25');
  assert.equal(seen.legacy.session, true);
  assert.equal(seen.v1.session, true);
  for (const m of Object.keys(seen)) assert.equal(seen[m].echoed, 'read-command', m);
  // Same policy view on every era, except lazy activation (legacy only).
  assert.deepEqual(seen.auto.tools, seen.pinned.tools);
  assert.deepEqual(seen.legacy.tools, seen.v1.tools);
  assert.ok(seen.legacy.tools.includes('pve__activate'));
  assert.ok(!seen.auto.tools.includes('pve__activate'), 'no activate tool for 2026-07-28 clients');
  assert.deepEqual(seen.auto.tools, seen.legacy.tools.filter(n => n !== 'pve__activate'));
});

test('modern: identity is resolved per request from the credential; the tool policy filters per identity', async () => {
  const a = await connect(gw.base, 'pinned', ALICE);
  const b = await connect(gw.base, 'pinned', BOB);
  try {
    assert.deepEqual(names((await b.client.listTools()).tools), ['web01__read-command']);
    assert.ok(names((await a.client.listTools()).tools).includes('web01__run-command'));
    const denied = await b.client.callTool({ name: 'web01__run-command', arguments: { command: 'id' } }).then(() => null, e => e);
    assert.equal(denied?.code, -32003, 'authorization is enforced on the call, not only in the list');
  } finally { await a.close(); await b.close(); }
});

test('modern: no credential is 401 before any routing, server/discover included', async () => {
  for (const method of ['server/discover', 'tools/list']) {
    const r = await rawModern(gw.base, method);
    assert.equal(r.status, 401, method);
  }
});

test('modern: server/discover exposes what initialize already does to an authenticated caller, nothing more', async () => {
  const r = await rawModern(gw.base, 'server/discover', {}, { headers: ALICE });
  assert.equal(r.status, 200);
  const res = r.body.result;
  assert.deepEqual(res.supportedVersions, [MODERN]);
  assert.deepEqual(res.capabilities, { prompts: {}, resources: {}, tools: { listChanged: true } });
  assert.equal(res._meta['io.modelcontextprotocol/serverInfo'].name, 'patchbay-gateway');
  assert.deepEqual(Object.keys(res).sort(), ['_meta', 'cacheScope', 'capabilities', 'resultType', 'supportedVersions', 'ttlMs']);
  assert.equal(r.headers.get('mcp-session-id'), null);
});

test('modern: list results are cacheScope private with a short ttl; every gateway-built result has resultType', async () => {
  const list = await rawModern(gw.base, 'tools/list', {}, { headers: ALICE });
  assert.equal(list.body.result.cacheScope, 'private');
  assert.ok(list.body.result.ttlMs > 0 && list.body.result.ttlMs <= 60_000, `ttlMs ${list.body.result.ttlMs}`);
  assert.equal(list.body.result.resultType, 'complete');
  for (const m of ['prompts/list', 'resources/list', 'resources/templates/list']) {
    const r = await rawModern(gw.base, m, {}, { headers: ALICE });
    assert.equal(r.body.result.cacheScope, 'private', m);
    assert.equal(r.body.result.resultType, 'complete', m);
  }
  // Gateway-built tool results: the lazy meta-tools and a forwarded call.
  const calls = [
    ['patchbay__search_tools', { query: 'log' }],
    ['patchbay__describe_tool', { tool: 'pve/tail-log' }],
    ['patchbay__call_read', { tool: 'pve/read-command', arguments: { command: 'id' } }],
    ['pve__activate', {}],
    ['web01__read-command', { command: 'id' }],
  ];
  for (const [name, args] of calls) {
    const r = await rawModern(gw.base, 'tools/call', { name, arguments: args }, { headers: ALICE, name });
    assert.equal(r.status, 200, name);
    assert.equal(r.body.result?.resultType, 'complete', `${name}: ${r.text.slice(0, 300)}`);
  }
});

test('modern: lazy backends only through the gateway tools; activate by name routes, changes nothing', async () => {
  const c = await connect(gw.base, 'pinned', ALICE);
  try {
    const before = names((await c.client.listTools()).tools);
    assert.ok(before.includes('patchbay__call_read') && before.includes('patchbay__search_tools'));
    assert.ok(!before.some(n => n.startsWith('pve__')), 'no pve tool or activate tool is listed');
    const act = await c.client.callTool({ name: 'pve__activate', arguments: {} });
    assert.match(act.content[0].text, /pve\/read-command/);
    assert.match(act.content[0].text, /patchbay__call_read/);
    assert.deepEqual(names((await c.client.listTools()).tools), before, 'tools/list does not vary');
    const search = await c.client.callTool({ name: 'patchbay__search_tools', arguments: { query: 'log', backend: 'pve' } });
    assert.ok(!/activate/.test(search.content[0].text), 'search hints never offer activate to a 2026-07-28 client');
    const r = await c.client.callTool({ name: 'patchbay__call_read', arguments: { tool: 'pve/read-command', arguments: { command: 'uptime' } } });
    assert.equal(JSON.parse(r.content[0].text).backend, 'pve');
  } finally { await c.close(); }
});

test('modern: Mcp-Name must match the body (-32020); policy decides on the body', async () => {
  const r = await rawModern(gw.base, 'tools/call', { name: 'web01__run-command', arguments: { command: 'id' } },
    { headers: BOB, name: 'web01__read-command' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, -32020);
  // Matching header, but a tool bob may not use: denied on the body's name.
  const d = await rawModern(gw.base, 'tools/call', { name: 'web01__run-command', arguments: { command: 'id' } },
    { headers: BOB, name: 'web01__run-command' });
  assert.equal(d.body.error.code, -32003);
});

test('modern: unsupported protocol version is -32022 with data.supported', async () => {
  const r = await rawModern(gw.base, 'tools/list', {},
    { headers: { ...ALICE, 'mcp-protocol-version': '2099-01-01' }, meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } });
  assert.equal(r.body.error.code, -32022);
  assert.deepEqual(r.body.error.data.supported, [MODERN]);
});

test('GET/DELETE /mcp: 405 for a 2026-07-28 client; the 2025-era GET stream still works', async () => {
  for (const method of ['GET', 'DELETE']) {
    const r = await fetch(gw.base + '/mcp', { method, headers: { ...ALICE, 'mcp-protocol-version': MODERN, accept: 'text/event-stream' } });
    assert.equal(r.status, 405, method);
    await r.text();
  }
  const { sessionId } = await gw.mcpInitialize(ALICE);
  assert.ok(sessionId);
  const stream = await gw.openStream('/mcp', { ...ALICE, 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-03-26' });
  assert.equal(stream.status, 200);
  await stream.close();
});

test('audit: modern lines carry era "modern" and no session; legacy lines era "legacy" and their session', async () => {
  const m = await connect(gw.base, 'pinned', ALICE);
  const l = await connect(gw.base, 'legacy', ALICE);
  try {
    await m.client.callTool({ name: 'web01__read-command', arguments: { command: 'echo modern' } });
    await l.client.callTool({ name: 'web01__read-command', arguments: { command: 'echo legacy' } });
    const sid = l.transport.sessionId;
    const lines = await until(() => {
      const ls = auditLines(gw.dir).filter(x => x.event === 'tools/call' && x.user === 'alice');
      return ls.some(x => x.sessionId === sid) && ls.some(x => x.era === 'modern') ? ls : null;
    });
    for (const x of lines.filter(x => x.era === 'modern')) assert.equal(x.sessionId, null);
    assert.ok(lines.filter(x => x.sessionId === sid).every(x => x.era === 'legacy'));
  } finally { await m.close(); await l.close(); }
});
