// Request bodies are parsed only after the caller is authenticated and past
// the HTTP rate limit, never globally (src/bodyLimits.ts). The MCP limit is
// PATCHBAY_MCP_MAX_BODY_MB (default 4 MiB, the SDK's own); the admin API keeps
// a small parser of its own under /admin.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client as V1Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport as V1SseTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { startHttpGateway, BUILD, PASSWORD } from './fixtures/httpGateway.mjs';
import { connect, MODERN } from './fixtures/eras.mjs';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-backend.mjs');
const TOKEN = 'body-limits-test-token';
const AUTH = { authorization: `Bearer ${TOKEN}` };
const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const mcpServers = { web01: { type: 'stdio', command: process.execPath, args: [FAKE, 'ssh-mcp', '--name=web01'] } };

// 1 MiB limit, so "over the limit" stays a small upload in the test.
const gw = await startHttpGateway({ ALLOWED_TOKENS: TOKEN, ALLOWED_KEYS: TOKEN, PATCHBAY_MCP_MAX_BODY_MB: '1', ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD },
  { prefix: 'body-limits-', mcpServers });
after(() => gw.stop());

const post = async (url, body, headers = {}) => {
  const res = await fetch(gw.base + url, { method: 'POST', headers: { ...MCP_HEADERS, ...headers }, body });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
};
const ARG = 'x'.repeat(150 * 1024); // over express's old 100 KB default
const BIG = 'y'.repeat(1536 * 1024); // over the 1 MiB test limit
const echoed = (result) => JSON.parse(result.content[0].text).args.command;

test('the limit: default 4 MiB (the SDK default), PATCHBAY_MCP_MAX_BODY_MB in MiB, invalid falls back', async () => {
  const { mcpMaxBodyBytes, DEFAULT_MCP_MAX_BODY_MB } = await import(pathToFileURL(path.join(BUILD, 'bodyLimits.js')).href);
  assert.equal(DEFAULT_MCP_MAX_BODY_MB, 4);
  assert.equal(mcpMaxBodyBytes({}), 4 * 1024 * 1024);
  assert.equal(mcpMaxBodyBytes({ PATCHBAY_MCP_MAX_BODY_MB: '16' }), 16 * 1024 * 1024);
  assert.equal(mcpMaxBodyBytes({ PATCHBAY_MCP_MAX_BODY_MB: '0.5' }), 512 * 1024);
  for (const bad of ['0', '-1', 'lots', 'Infinity']) assert.equal(mcpMaxBodyBytes({ PATCHBAY_MCP_MAX_BODY_MB: bad }), 4 * 1024 * 1024, bad);
  assert.match(gw.output(), /MCP request body limit: 1048576 bytes/);
});

test('unauthenticated POST /mcp: 401 before the body is parsed (malformed or oversize)', async () => {
  // Malformed JSON gives 401, not the parser's 400: the body was never parsed.
  const garbage = await post('/mcp', '{this is not json');
  assert.equal(garbage.status, 401);
  const oversize = await post('/mcp', '{' + BIG);
  assert.equal(oversize.status, 401);
  const wrongToken = await post('/mcp', '{this is not json', { authorization: 'Bearer nope' });
  assert.equal(wrongToken.status, 401);
  // The same malformed body with a valid credential reaches the parser.
  const authed = await post('/mcp', '{this is not json', AUTH);
  assert.equal(authed.status, 400);
  assert.equal(authed.json.error.code, -32700);
  assert.equal(authed.json.id, null);
});

test('POST /message with an unknown session id: 404 before the body is parsed', async () => {
  const r = await post('/message?sessionId=no-such-session', '{this is not json');
  assert.equal(r.status, 404);
});

test('authenticated 150 KB tool call succeeds on both eras', async () => {
  for (const mode of ['legacy', 'pinned']) {
    const c = await connect(gw.base, mode, AUTH);
    try {
      assert.equal(c.era, mode === 'pinned' ? 'modern' : 'legacy');
      const result = await c.client.callTool({ name: 'web01__read-command', arguments: { command: ARG } });
      assert.equal(echoed(result).length, ARG.length, mode);
    } finally { await c.close(); }
  }
});

test('authenticated 150 KB tool call succeeds over /sse + /message (SDK 1.x client)', async () => {
  const client = new V1Client({ name: 'body-limits-sse', version: '0' });
  await client.connect(new V1SseTransport(new URL(`${gw.base}/sse?key=${TOKEN}`)));
  try {
    const result = await client.callTool({ name: 'web01__read-command', arguments: { command: ARG } });
    assert.equal(echoed(result).length, ARG.length);
  } finally { await client.close().catch(() => {}); }
});

test('over the limit: 413 with a JSON-RPC error, on both eras and on /message', async () => {
  const expect413 = (r, what) => {
    assert.equal(r.status, 413, what);
    assert.equal(r.json?.jsonrpc, '2.0', what);
    assert.equal(r.json.error.code, -32000, what);
    assert.match(r.json.error.message, /Payload Too Large: Request body must not exceed 1048576 bytes/, what);
    assert.equal(r.json.id, null, what);
  };
  // 2025-era shape: initialize with an oversize field.
  expect413(await post('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: BIG, version: '0' } } }), AUTH), '2025-era');
  // 2026-07-28 shape: a stateless tools/call.
  expect413(await post('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
    name: 'web01__read-command', arguments: { command: BIG },
    _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {},
      'io.modelcontextprotocol/clientInfo': { name: 't', version: '0' } } } }),
  { ...AUTH, 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': 'web01__read-command' }), '2026-07-28');
  // /message: a live /sse session, then an oversize message on it.
  const sse = await gw.openStream(`/sse?key=${TOKEN}`);
  try {
    const endpoint = (await sse.waitFor('endpoint')).data;
    expect413(await post(endpoint, JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping', params: { pad: BIG } })), '/message');
  } finally { await sse.close(); }
  // Just under the limit still goes through (legacy session, then a large call).
  const c = await connect(gw.base, 'legacy', AUTH);
  try {
    const near = 'z'.repeat(900 * 1024);
    assert.equal(echoed(await c.client.callTool({ name: 'web01__read-command', arguments: { command: near } })).length, near.length);
  } finally { await c.close(); }
});

test('admin: unauthenticated bodies are not parsed; login and a config save still work', async () => {
  // Not logged in: refused before parsing (401, not the parser's 400).
  const anon = await fetch(gw.base + '/admin/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
  assert.equal(anon.status, 401);
  await anon.text();
  // Login parses its own body (JSON) and works.
  assert.equal((await gw.login()).status, 200);
  const loaded = await gw.request('GET', '/admin/config');
  assert.equal(loaded.status, 200);
  const saved = await gw.request('POST', '/admin/config', loaded.json);
  assert.equal(saved.status, 200, saved.text);
  // The admin limit stays small (100 KB).
  const big = await gw.request('POST', '/admin/ui-layout', { pad: 'a'.repeat(200 * 1024) });
  assert.equal(big.status, 413);
});

test('rate limit runs before the body is parsed', async (t) => {
  const rl = await startHttpGateway({ ALLOWED_TOKENS: TOKEN, MCP_RATE_LIMIT_HTTP_BURST: '1', MCP_RATE_LIMIT_HTTP_PER_MINUTE: '1' },
    { prefix: 'body-limits-rl-' });
  t.after(rl.stop);
  assert.equal((await rl.mcpInitialize(AUTH)).status, 200);
  const res = await fetch(rl.base + '/mcp', { method: 'POST', headers: { ...MCP_HEADERS, ...AUTH }, body: '{this is not json' });
  assert.equal(res.status, 429, 'throttled before the parser could answer 400');
  await res.text();
});
