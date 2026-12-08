// The bundled catalog-server: its tool definitions as the gateway pins them
// (src/toolPins.ts), and its behaviour. A dependency update or a rewrite can
// change the advertised definition with no visible intent (zod 4's converter
// drops `additionalProperties:false`), and every installed gateway would then
// withhold both tools until an admin approves them. If a change here is intended,
// update the hashes and say so in the CHANGELOG.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const { hashDefinition } = await import('../build/toolPins.js');
const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(here, '..', 'catalog-server', 'index.js');
const STUB = pathToFileURL(path.join(here, 'fixtures', 'stub-npm-search.mjs')).href;

const PINNED = {
  list_available_connectors: '1bf5a6ceaabf88645e0e051b9b915d83ed639a4463fa06e1f1f13b42bc83eada',
  request_connector: '055d7ea903e9efb79ae0de1600bce0560a11db67f757e0848960e774a433eaba',
};

// tools/list exactly as it has gone over the wire since the server's first release
// (key order included). Wider than the pins: `execution` is not pinned.
const SCHEMA = '"additionalProperties":false,"$schema":"http://json-schema.org/draft-07/schema#"},"execution":{"taskSupport":"forbidden"}}';
const WIRE_TOOLS = '['
  + '{"name":"list_available_connectors","title":"List available connectors","description":"Browse MCP connectors for this gateway. \'available\' = curated and ready for an admin to install; \'external\' = published on npm but not yet approved (use request_connector to ask for one).",'
  + '"inputSchema":{"type":"object","properties":{"search":{"type":"string","description":"Filter by name/description substring"}},' + SCHEMA + ','
  + '{"name":"request_connector","title":"Request a connector","description":"Ask an admin to add an MCP connector to this gateway. Use a package name from list_available_connectors.",'
  + '"inputSchema":{"type":"object","properties":{"package":{"type":"string","description":"npm package name, e.g. @modelcontextprotocol/server-github"},"name":{"type":"string","description":"Friendly name"},"reason":{"type":"string","description":"Why you need it"},"requester":{"type":"string","description":"Your name, so the admin knows who asked"}},"required":["package"],' + SCHEMA
  + ']';

function setup(t, env = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'catalog-server-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const catalog = path.join(dir, 'catalog.json');
  const requests = path.join(dir, 'requests.json');
  writeFileSync(catalog, JSON.stringify([{ name: 'gh', package: '@x/server-github', description: 'GitHub', extra: 'not shown' }]));
  const full = { ...process.env, CATALOG_FILE: catalog, REQUESTS_FILE: requests, ...env };
  for (const k of ['EXTERNAL_REGISTRY_QUERY', 'EXTERNAL_REGISTRY_SIZE']) if (!(k in env)) delete full[k];
  return { dir, requests, env: full, args: ['--import', STUB, SERVER] };
}

/** A client as the gateway builds it (src/client.ts) for the given backend protocol. */
async function connect(t, mode, env) {
  const s = setup(t, env);
  const client = new Client({ name: 'catalog-test', version: '1.0.0' }, { capabilities: {}, versionNegotiation: { mode } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: s.args, env: s.env, stderr: 'ignore' }));
  t.after(() => client.close());
  return { ...s, client, call: (name, args) => client.callTool({ name, arguments: args }) };
}

/** Raw JSON-RPC over stdio, so nothing between the server and the assertion rewrites a field. */
async function raw(t, requests, s = setup(t)) {
  const child = spawn(process.execPath, s.args, { env: s.env, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  const replies = [];
  let buffer = '';
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no reply: ${JSON.stringify(replies)}`)), 10_000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) replies.push(JSON.parse(buffer.slice(0, end)));
      // In request order: an error can overtake an earlier request's answer.
      if (replies.length === requests.filter(r => r.id !== undefined).length) { clearTimeout(timer); resolve(replies.sort((a, b) => a.id - b.id)); }
    });
  });
  for (const r of requests) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...r }) + '\n');
  return done;
}

const INITIALIZE = [
  { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } },
  { method: 'notifications/initialized' },
];

for (const mode of ['auto', 'legacy']) {
  test(`catalog-server tool definitions still match their pins (${mode} client)`, async (t) => {
    const { client } = await connect(t, mode);
    const { tools } = await client.listTools();
    assert.deepEqual(Object.fromEntries(tools.map(x => [x.name, hashDefinition(x)])), PINNED);
  });
}

test('tools/list is unchanged on the wire, key for key', async (t) => {
  const [init, list] = await raw(t, [...INITIALIZE, { id: 2, method: 'tools/list', params: {} }]);
  assert.deepEqual(init.result, { protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'connectors', version: '1.0.0' } });
  assert.equal(JSON.stringify(list.result.tools), WIRE_TOOLS);
});

// A 2026-07-28 listing has no `execution` field, so serving that era would show
// newer clients a different definition. The server stays 2025-era: a probe is
// told "method not found" and the client falls back.
test('a 2026-07-28 probe is refused, so every client gets the same 2025-era definitions', async (t) => {
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
  const [probe] = await raw(t, [{ id: 1, method: 'server/discover', params: { _meta: meta } }]);
  assert.equal(probe.error?.code, -32601, JSON.stringify(probe));
  const { client } = await connect(t, 'auto');
  assert.equal(client.getProtocolEra(), 'legacy');
});

test('list_available_connectors: curated and npm results, filtered by search, curated ones not repeated', async (t) => {
  const { call } = await connect(t, 'auto', { EXTERNAL_REGISTRY_QUERY: 'a b', EXTERNAL_REGISTRY_SIZE: '7' });
  const all = await call('list_available_connectors', {});
  assert.deepEqual(JSON.parse(all.content[0].text), {
    available: [{ name: 'gh', package: '@x/server-github', description: 'GitHub' }],
    external: [{ name: 'ext-one', package: '@y/ext-one', description: 'https://registry.npmjs.org/-/v1/search?text=a%20b&size=7' }],
    note: "To use an 'external' connector, call request_connector with its package name — an admin reviews and approves it.",
  });
  const filtered = await call('list_available_connectors', { search: 'GITHUB', unknown: 1 });
  assert.equal(filtered.isError, undefined);
  assert.equal(JSON.parse(filtered.content[0].text).available.length, 1);
  assert.deepEqual(JSON.parse(filtered.content[0].text).external, []);
});

test('request_connector appends a pending request to REQUESTS_FILE', async (t) => {
  const { call, requests } = await connect(t, 'auto');
  const first = await call('request_connector', { package: '@a/server-b', reason: 'r', unknown: true });
  await call('request_connector', { package: 'plain', name: 'N', requester: 'me' });
  const stored = JSON.parse(readFileSync(requests, 'utf-8'));
  assert.deepEqual(stored.map(({ id, createdAt, ...rest }) => rest), [
    { package: '@a/server-b', name: 'server-b', description: '', reason: 'r', requester: '', status: 'pending' },
    { package: 'plain', name: 'N', description: '', reason: '', requester: 'me', status: 'pending' },
  ]);
  assert.match(stored[0].id, /^[0-9a-f]{8}$/);
  assert.ok(!Number.isNaN(Date.parse(stored[0].createdAt)));
  assert.deepEqual(first.content, [{ type: 'text', text: `Request filed (id ${stored[0].id}) for "@a/server-b". An admin will review it in the gateway's Requests tab.` }]);
});

test('bad arguments and unknown tools are isError results with the same text as before', async (t) => {
  const { call, requests } = await connect(t, 'auto');
  const error = async (name, args) => {
    const r = await call(name, args);
    assert.equal(r.isError, true, JSON.stringify(r));
    return r.content[0].text;
  };
  const invalid = (tool) => `MCP error -32602: Input validation error: Invalid arguments for tool ${tool}: `;
  assert.equal(await error('request_connector', undefined), invalid('request_connector') + 'Required at package');
  assert.equal(await error('request_connector', { package: 5, name: {}, reason: null, requester: [] }),
    invalid('request_connector') + 'Expected string, received number at package\nExpected string, received object at name\n'
    + 'Expected string, received null at reason\nExpected string, received array at requester');
  assert.equal(await error('list_available_connectors', { search: true }), invalid('list_available_connectors') + 'Expected string, received boolean at search');
  assert.equal(await error('nope', {}), 'MCP error -32602: Tool nope not found');
  assert.throws(() => readFileSync(requests), { code: 'ENOENT' }, 'nothing was filed');
});

// Both tools say taskSupport "forbidden". A task-augmented call must not run
// (request_connector writes a file the caller would then not be told about).
test('a task-augmented call is refused and files nothing', async (t) => {
  const s = setup(t);
  const [, reply] = await raw(t, [...INITIALIZE,
    { id: 2, method: 'tools/call', params: { name: 'request_connector', arguments: { package: 'x' }, task: { ttl: 1000 } } }], s);
  assert.deepEqual(reply.error, { code: -32603, message: 'Server does not support task creation (required for tools/call)' }, JSON.stringify(reply));
  assert.throws(() => readFileSync(s.requests), { code: 'ENOENT' });
});

test('request_connector without a usable REQUESTS_FILE is an isError result', async (t) => {
  const off = await connect(t, 'auto', { REQUESTS_FILE: '' });
  const refused = await off.call('request_connector', { package: 'x' });
  assert.deepEqual([refused.isError, refused.content[0].text], [true, "Requests aren't configured on this gateway."]);
  const missing = path.join(off.dir, 'no-such-dir', 'requests.json');
  const broken = await connect(t, 'auto', { REQUESTS_FILE: missing });
  const failed = await broken.call('request_connector', { package: 'x' });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /^ENOENT: no such file or directory/);
});
