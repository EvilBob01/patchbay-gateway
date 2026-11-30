// The lethal trifecta on requests that carry no session id, through the
// gateway's real tools/call handler (src/mcp-proxy.ts). There used to be one
// shared '(no-session)' bucket for all of them; now the stdio entry point
// (createServerInstance({ singleUser: true })) has a fixed key of its own, and
// any other session-less request without an attributable identity fails closed.
//
// No tool_policy.json here: the stdio entry point has no credential, so with a
// policy in force its unresolved identity is denied every tool anyway.
//
// Run from the fork root after a build:  node --test test/stdio-trifecta.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, 'fixtures', 'fake-backend.mjs');
const BUILD = path.join(here, '..', 'build');

const dir = mkdtempSync(path.join(tmpdir(), 'stdio-trifecta-'));
mkdirSync(path.join(dir, 'config'));
process.env.MCP_TOOL_POLICY_PATH = path.join(dir, 'config', 'tool_policy.json'); // absent
process.env.MCP_AUDIT_DIR = path.join(dir, 'audit');
process.env.MCP_USERS_PATH = path.join(dir, 'config', 'users.json');
process.env.LOGGING = 'error';
delete process.env.MCP_COLLAPSE_TOOLS;

const backend = (name, ...flags) => ({ type: 'stdio', command: process.execPath, args: [FIXTURE, ...flags, `--name=${name}`] });
writeFileSync(path.join(dir, 'config', 'mcp_server.json'), JSON.stringify({ mcpServers: {
  web01: backend('web01', 'ssh-mcp'), // ssh-mcp: read-command is privateData
  misc: backend('misc'),              // unknown kind: untrustedContent + externalComm
} }));

process.chdir(dir);
const P = await import(pathToFileURL(path.join(BUILD, 'mcp-proxy.js')).href);
const { cleanup, createServerInstance } = await P.createServer();

test.after(async () => {
  await cleanup();
  process.chdir(here);
  rmSync(dir, { recursive: true, force: true });
});

class SessionlessTransport {
  constructor() { this.waiting = new Map(); } // no sessionId, like stdio
  async start() {}
  async close() { this.onclose?.(); }
  async send(msg) { const w = this.waiting.get(msg.id); if (w) { this.waiting.delete(msg.id); w(msg); } }
}
let nextId = 0;
async function connect(opts) {
  const t = new SessionlessTransport();
  await createServerInstance(opts).connect(t);
  return (name, args) => new Promise(resolve => {
    const id = ++nextId;
    t.waiting.set(id, resolve);
    t.onmessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  });
}

test('no session and no identity, not single-user: calls with an axis fail closed', async () => {
  const call = await connect();
  const res = await call('web01__read-command', { command: 'id' });
  assert.equal(res.error?.code, -32010);
  assert.match(res.error.message, /no session and no attributable identity/);
});

test('stdio single-user: calls work and the trifecta still accumulates and blocks', async () => {
  const call = await connect({ singleUser: true });
  const first = await call('web01__read-command', { command: 'id' });
  assert.equal(first.error, undefined);
  assert.equal(JSON.parse(first.result.content[0].text).backend, 'web01');
  // privateData (web01) + untrustedContent and externalComm (misc) completes it.
  const second = await call('misc__read-command', { command: 'id' });
  assert.equal(second.error?.code, -32010);
  assert.doesNotMatch(second.error.message, /no session and no attributable identity/);
});
