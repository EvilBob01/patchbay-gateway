// End-to-end tests for resources/*, resource templates and prompts/* through
// the gateway's real handlers (src/mcp-proxy.ts), against fake stdio backends
// (test/fixtures/fake-backend.mjs): per-identity backend-level policy, audit
// lines, -32602 for unknown (and denied) targets, metadata passthrough,
// backend pagination, duplicate URIs, the templates cursor and capabilities.
//
// Run from the fork root after a build:  node --test test/resources-prompts-policy.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, 'fixtures', 'fake-backend.mjs');
const BUILD = path.join(here, '..', 'build');

const dir = mkdtempSync(path.join(tmpdir(), 'res-policy-'));
mkdirSync(path.join(dir, 'config'));
const AUDIT_DIR = path.join(dir, 'audit');
process.env.MCP_TOOL_POLICY_PATH = path.join(dir, 'config', 'tool_policy.json');
process.env.MCP_AUDIT_DIR = AUDIT_DIR;
process.env.MCP_USERS_PATH = path.join(dir, 'config', 'users.json');
process.env.LOGGING = 'error';
delete process.env.MCP_AUDIT_DISABLE;
delete process.env.MCP_AUDIT_LOG_ARGUMENTS;

const backend = (name, ...flags) => ({ type: 'stdio', command: process.execPath, args: [FIXTURE, ...flags, `--name=${name}`] });
writeFileSync(path.join(dir, 'config', 'mcp_server.json'), JSON.stringify({ mcpServers: {
  alpha: backend('alpha', '--resources=3', '--prompts', '--templates'),  // 4 resources over 2 pages
  beta: backend('beta', '--resources=1', '--prompts', '--templates'),
  gamma: backend('gamma', '--resources=0', '--loop-cursor'),            // a backend whose cursor never ends
  plain: backend('plain'),                                              // no resources or prompts at all
} }));
writeFileSync(process.env.MCP_TOOL_POLICY_PATH, JSON.stringify({
  default: { allow: ['*'] },
  roles: { reader: { allow: ['*/read-command', '*/list-*'] } },
  users: {
    alice: { allow: ['alpha/*'] },                       // one backend
    bob: { allow: ['*'], deny: ['beta/*'] },             // everything but one backend
    betaonly: { allow: ['beta/*'] },
    tooly: { role: 'reader' },                           // tool-level patterns only
    partial: { allow: ['*'], deny: ['alpha/run-command'] }, // a tool-level deny keeps the backend
    starglob: { allow: ['al*/*'] },                      // backend glob, whole backend
  },
}));

process.chdir(dir);
const P = await import(pathToFileURL(path.join(BUILD, 'mcp-proxy.js')).href);
const { auditDrained } = await import(pathToFileURL(path.join(BUILD, 'audit.js')).href);
const { cleanup, createServerInstance } = await P.createServer();

test.after(async () => {
  await cleanup();
  process.chdir(here);
  rmSync(dir, { recursive: true, force: true });
});

const who = (username) => ({ kind: 'user', username, source: 'users.json' });

class MockTransport {
  constructor(sessionId) { this.sessionId = sessionId; this.waiting = new Map(); }
  async start() {}
  async close() { this.onclose?.(); }
  async send(msg) { const w = this.waiting.get(msg.id); if (w) { this.waiting.delete(msg.id); w(msg); } }
}
let nextSession = 0, nextId = 0;
async function session(identity) {
  const t = new MockTransport(`rp-sess-${++nextSession}`);
  if (identity) P.setSessionIdentity(t.sessionId, identity);
  await createServerInstance().connect(t);
  const rpc = (method, params) => new Promise(resolve => {
    const id = ++nextId;
    t.waiting.set(id, resolve);
    t.onmessage({ jsonrpc: '2.0', id, method, params });
  });
  return {
    sessionId: t.sessionId,
    rpc,
    resources: async () => (await rpc('resources/list', {})).result.resources,
    read: (uri) => rpc('resources/read', { uri }),
    prompts: async () => (await rpc('prompts/list', {})).result.prompts,
    get: (name, args) => rpc('prompts/get', { name, arguments: args }),
    templates: (cursor) => rpc('resources/templates/list', cursor ? { cursor } : {}),
  };
}

async function auditLines() {
  await new Promise(r => setTimeout(r, 150)); // lines are queued around the answer
  await auditDrained();
  const file = path.join(AUDIT_DIR, `tools-call-${new Date().toISOString().slice(0, 10)}.jsonl`);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf-8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
}
const uris = (list) => list.map(r => r.uri);

test('capabilities: resources is advertised without subscribe', async () => {
  const s = await session(who('carol'));
  const res = await s.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.deepEqual(res.result.capabilities.resources, {});
  assert.ok(res.result.capabilities.prompts);
  assert.equal(res.result.capabilities.resources.subscribe, undefined);
});

test('resources/list: every page from every backend, metadata passed through, one entry per URI', async () => {
  const s = await session(who('carol')); // default: allow all
  const list = await s.resources();
  assert.deepEqual(uris(list), ['res://alpha/0', 'res://alpha/1', 'res://alpha/2', 'res://beta/0', 'shared://common']);
  const r1 = list.find(r => r.uri === 'res://alpha/1');
  assert.equal(r1.name, 'alpha-res-1');
  assert.equal(r1.description, 'Resource 1 of alpha.');
  assert.equal(r1.mimeType, 'text/plain');
  assert.deepEqual(r1._meta, { origin: 'alpha' });
  // shared://common is served by alpha, beta and gamma: listed once, from the
  // first backend by name. gamma's endless cursor did not hang the gateway.
  assert.equal(list.find(r => r.uri === 'shared://common').name, 'alpha-common');
  assert.equal((await s.rpc('resources/list', {})).result.nextCursor, undefined);
});

test('resources: a denied identity can neither list nor read a hidden backend', async () => {
  const alice = await session(who('alice'));
  assert.deepEqual(uris(await alice.resources()), ['res://alpha/0', 'res://alpha/1', 'res://alpha/2', 'shared://common']);

  const ok = await alice.read('res://alpha/2');
  assert.deepEqual(JSON.parse(ok.result.contents[0].text), { backend: 'alpha', uri: 'res://alpha/2' });

  const denied = await alice.read('res://beta/0');
  const unknown = await alice.read('res://nowhere/0');
  assert.equal(denied.error.code, -32602);
  assert.equal(unknown.error.code, -32602);
  // Denied and nonexistent read the same, so the error cannot probe the policy.
  assert.equal(denied.error.message.replace('res://beta/0', 'X'), unknown.error.message.replace('res://nowhere/0', 'X'));
  assert.match(unknown.error.message, /^Unknown resource: /);

  const bob = await session(who('bob'));
  assert.ok(!uris(await bob.resources()).includes('res://beta/0'));
  assert.equal((await bob.read('res://beta/0')).error.code, -32602);
});

test('resources: a duplicate URI routes to the first backend the caller may use', async () => {
  const carol = await session(who('carol'));
  assert.equal(JSON.parse((await carol.read('shared://common')).result.contents[0].text).backend, 'alpha');
  const betaonly = await session(who('betaonly'));
  const list = await betaonly.resources();
  assert.deepEqual(uris(list), ['res://beta/0', 'shared://common']);
  assert.equal(list.find(r => r.uri === 'shared://common').name, 'beta-common');
  assert.equal(JSON.parse((await betaonly.read('shared://common')).result.contents[0].text).backend, 'beta');
});

test('resources: whole-backend rules only -- tool patterns neither grant nor hide', async () => {
  const tooly = await session(who('tooly'));
  assert.deepEqual(await tooly.resources(), []);
  assert.deepEqual(await tooly.prompts(), []);
  assert.equal((await tooly.read('res://alpha/0')).error.code, -32602);

  const partial = await session(who('partial'));
  assert.ok(uris(await partial.resources()).includes('res://alpha/0'));

  const starglob = await session(who('starglob'));
  assert.deepEqual(uris(await starglob.resources()), ['res://alpha/0', 'res://alpha/1', 'res://alpha/2', 'shared://common']);
});

test('resources and prompts: an unresolved identity sees nothing while a policy is in force', async () => {
  const anon = await session(undefined); // no identity bound to the session
  assert.deepEqual(await anon.resources(), []);
  assert.deepEqual(await anon.prompts(), []);
  assert.equal((await anon.read('res://alpha/0')).error.code, -32602);
  assert.deepEqual((await anon.templates()).result.resourceTemplates, []);
});

test('prompts: list passes metadata through and is filtered; get is routed and refused like unknown', async () => {
  const carol = await session(who('carol'));
  const list = await carol.prompts();
  assert.deepEqual(list.map(p => p.name), ['greet-alpha', 'greet-beta', 'shared-prompt']);
  const g = list.find(p => p.name === 'greet-beta');
  assert.equal(g.title, 'Greet from beta');
  assert.equal(g.description, 'Say hello from beta.');
  assert.deepEqual(g.arguments, [{ name: 'who', description: 'Whom to greet', required: true }]);
  assert.deepEqual(g._meta, { origin: 'beta' });

  const alice = await session(who('alice'));
  assert.deepEqual((await alice.prompts()).map(p => p.name), ['greet-alpha', 'shared-prompt']);
  const got = await alice.get('greet-alpha', { who: 'world' });
  assert.deepEqual(JSON.parse(got.result.messages[0].content.text), { backend: 'alpha', prompt: 'greet-alpha', args: { who: 'world' } });
  const denied = await alice.get('greet-beta', { who: 'x' });
  const unknown = await alice.get('no-such-prompt', {});
  assert.equal(denied.error.code, -32602);
  assert.equal(unknown.error.code, -32602);
  assert.match(denied.error.message, /^Unknown prompt: greet-beta$/);

  const betaonly = await session(who('betaonly'));
  assert.equal(JSON.parse((await betaonly.get('shared-prompt', {})).result.messages[0].content.text).backend, 'beta');
});

test('resources/templates/list: all backend pages, filtered, and never echoes the cursor', async () => {
  const carol = await session(who('carol'));
  const all = await carol.templates();
  assert.deepEqual(all.result.resourceTemplates.map(t => t.uriTemplate).sort(),
    ['tpl://alpha/{a}', 'tpl://alpha/{b}/x', 'tpl://beta/{a}', 'tpl://beta/{b}/x']);
  assert.equal(all.result.nextCursor, undefined);
  const withCursor = await carol.templates('some-cursor');
  assert.equal(withCursor.result.nextCursor, undefined);
  assert.equal(withCursor.result.resourceTemplates.length, 4);

  const alice = await session(who('alice'));
  assert.deepEqual((await alice.templates()).result.resourceTemplates.map(t => t.uriTemplate).sort(),
    ['tpl://alpha/{a}', 'tpl://alpha/{b}/x']);
});

test('audit: reads, gets and lists are recorded, denies with the rule that decided', async () => {
  const alice = await session(who('alice'));
  await alice.resources();
  await alice.read('res://alpha/0');
  await alice.read('res://beta/0');
  await alice.get('greet-beta', { who: 'x' });
  await alice.templates();
  const mine = (await auditLines()).filter(l => l.sessionId === alice.sessionId);

  const list = mine.find(l => l.event === 'resources/list');
  assert.equal(list.user, 'alice');
  assert.equal(list.returned, 4);
  assert.equal(list.hidden, 1);
  assert.deepEqual(list.hiddenBackends, ['beta', 'gamma']);

  const okRead = mine.find(l => l.event === 'resources/read' && l.target === 'res://alpha/0');
  assert.equal(okRead.ok, true);
  assert.equal(okRead.backend, 'alpha');
  assert.equal(okRead.decision, 'allow');
  assert.equal(okRead.authzRule, 'users.alice');

  const deniedRead = mine.find(l => l.event === 'resources/read' && l.target === 'res://beta/0');
  assert.equal(deniedRead.ok, false);
  assert.equal(deniedRead.backend, 'beta');
  assert.equal(deniedRead.decision, 'deny');
  assert.equal(deniedRead.authzRule, 'users.alice');
  assert.equal(deniedRead.errorCode, -32602);

  const deniedGet = mine.find(l => l.event === 'prompts/get' && l.target === 'greet-beta');
  assert.equal(deniedGet.decision, 'deny');
  assert.equal(deniedGet.arguments, undefined); // arguments only with MCP_AUDIT_LOG_ARGUMENTS=true

  const tpl = mine.find(l => l.event === 'resources/templates/list');
  assert.equal(tpl.returned, 2);
  assert.deepEqual(tpl.hiddenBackends, ['beta', 'gamma', 'plain']);
});
