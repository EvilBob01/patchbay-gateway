// A broken tool_policy.json keeps the last good version (src/policy.ts), and the
// admin page can repair it (GET/POST /admin/tool-policy). Through the real HTTP
// gateway, plus one in-process case for a file that cannot be read.
//
// Needs the build (npm run build), then:  node --test test/policy-file.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';
import { connect } from './fixtures/eras.mjs';

// --- in process: a file that cannot be read ----------------------------------
// policy.js takes readFile from fs/promises when it is imported, so the stub
// goes in first and is switched on per test.
const localDir = mkdtempSync(path.join(tmpdir(), 'policy-file-'));
const LOCAL = path.join(localDir, 'tool_policy.json');
process.env.MCP_TOOL_POLICY_PATH = LOCAL;
let unreadable = false;
let reads = 0;
const realReadFile = fs.promises.readFile;
fs.promises.readFile = async (file, ...rest) => {
  if (path.resolve(String(file)) === path.resolve(LOCAL)) reads++;
  if (unreadable && path.resolve(String(file)) === path.resolve(LOCAL)) {
    throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES' });
  }
  return realReadFile(file, ...rest);
};
syncBuiltinESMExports();
const { currentPolicy, policyFileState } = await import('../build/policy.js');
after(() => rmSync(localDir, { recursive: true, force: true }));

const alice = { kind: 'user', username: 'alice', source: 'users.json' };

test('good file, then unreadable: the last good version decides', async () => {
  writeFileSync(LOCAL, JSON.stringify({ default: { allow: [] }, users: { alice: { allow: ['one/*'] } } }));
  assert.equal((await currentPolicy()).decide({ identity: alice, backend: 'one', tool: 't' }).allowed, true);
  unreadable = true;
  try {
    writeFileSync(LOCAL, JSON.stringify({ default: { allow: [] } })); // a new size: the file is read again
    const p = await currentPolicy();
    assert.equal(p.decide({ identity: alice, backend: 'one', tool: 't' }).allowed, true);
    const state = policyFileState();
    assert.equal(state.ok, false);
    assert.equal(state.using, 'last-good');
    assert.match(state.error, /EACCES/);
  } finally {
    unreadable = false;
  }
  assert.equal((await currentPolicy()).decide({ identity: alice, backend: 'one', tool: 't' }).allowed, false, 'readable again: the new file applies');
  assert.deepEqual(policyFileState(), { ok: true });
});

test('a broken file is read once, not on every call; a fix is read at once', async () => {
  writeFileSync(LOCAL, JSON.stringify({ default: { allow: [] }, users: { alice: { allow: ['one/*'] } } }));
  await currentPolicy();
  writeFileSync(LOCAL, '{ "users": ');
  reads = 0;
  for (let i = 0; i < 50; i++) {
    const p = await currentPolicy(); // e.g. a flood of refused requests asking whether the caller is exempt
    assert.equal(p.decide({ identity: alice, backend: 'one', tool: 't' }).allowed, true, 'the last good version');
  }
  assert.equal(reads, 1, 'read once for 50 calls');
  assert.equal(policyFileState().using, 'last-good');
  writeFileSync(LOCAL, JSON.stringify({ default: { allow: [] } }));
  assert.equal((await currentPolicy()).decide({ identity: alice, backend: 'one', tool: 't' }).allowed, false, 'the fix applies on the next call');
  assert.deepEqual(policyFileState(), { ok: true });
});

// --- through the gateway ----------------------------------------------------

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-backend.mjs');
const ALICE = { authorization: 'Bearer alice-token' };
const BROKEN = '{ "users": { "alice": { "allow": ["*"] } ';

const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD }, {
  prefix: 'policy-file-',
  mcpServers: { web01: { type: 'stdio', command: process.execPath, args: [FAKE, 'ssh-mcp', '--name=web01'] } },
  files: {
    'config/users.json': [{ username: 'alice', token: 'alice-token', createdAt: '2026-01-01T00:00:00.000Z' }],
  },
});
after(() => gw.stop());
const POLICY_FILE = path.join(gw.dir, 'config', 'tool_policy.json');
const write = async (text) => { writeFileSync(POLICY_FILE, text); await new Promise(r => setTimeout(r, 30)); };

const callAsAlice = async () => {
  const c = await connect(gw.base, 'legacy', ALICE);
  try {
    return await c.client.callTool({ name: 'web01__read-command', arguments: { command: 'id' } }).then(() => ({ ok: true }), e => ({ ok: false, code: e.code, message: e.message }));
  } finally { await c.close(); }
};

test('a broken edit after a good file: calls keep working, the page says the edit is not in force', async () => {
  await write(JSON.stringify({ users: { alice: { allow: ['*'] } } }));
  assert.equal((await callAsAlice()).ok, true);
  await write(BROKEN);
  assert.equal((await callAsAlice()).ok, true, 'nobody is blocked');
  assert.equal((await gw.login()).status, 200);
  const got = await gw.request('GET', '/admin/tool-policy');
  assert.equal(got.status, 200);
  assert.equal(got.json.policy, null);
  assert.equal(got.json.text, BROKEN);
  assert.equal(got.json.state.ok, false);
  assert.equal(got.json.state.using, 'last-good');
  assert.ok(got.headers.get('x-config-revision'));
});

test('the two other saves of this file refuse while it is broken, with its error', async () => {
  await write(BROKEN);
  await gw.login();
  const trif = await gw.request('POST', '/admin/trifecta/settings', { idleMinutes: 10 });
  const ssh = await gw.request('POST', '/admin/ssh-settings', { multiLineCommands: true });
  for (const r of [trif, ssh]) {
    assert.equal(r.status, 400);
    assert.match(r.json.error, /Not saved: .*JSON/);
  }
  assert.equal(readFileSync(POLICY_FILE, 'utf8'), BROKEN, 'not touched');
});

test('repair through the admin API: GET gives text and revision, POST with it saves, an old revision gets 409', async () => {
  await write(BROKEN);
  await gw.login();
  const got = await gw.request('GET', '/admin/tool-policy');
  const revision = got.headers.get('x-config-revision');
  const stale = await gw.request('POST', '/admin/tool-policy', { users: { alice: { allow: ['*'] } } }, { 'X-Config-Revision': 'an-old-revision' });
  assert.equal(stale.status, 409);
  const saved = await gw.request('POST', '/admin/tool-policy', { users: { alice: { allow: ['web01/*'] } } }, { 'X-Config-Revision': revision });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const after = await gw.request('GET', '/admin/tool-policy');
  assert.deepEqual(after.json.state, { ok: true });
  assert.deepEqual(after.json.policy, { users: { alice: { allow: ['web01/*'] } } });
});

test('broken at startup: every call is refused; fixing the file unblocks without a restart', async () => {
  const cold = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD }, {
    prefix: 'policy-file-cold-',
    mcpServers: { web01: { type: 'stdio', command: process.execPath, args: [FAKE, 'ssh-mcp', '--name=web01'] } },
    files: { 'config/users.json': [{ username: 'alice', token: 'alice-token', createdAt: '2026-01-01T00:00:00.000Z' }] },
  });
  try {
    const file = path.join(cold.dir, 'config', 'tool_policy.json');
    writeFileSync(file, BROKEN);
    const c = await connect(cold.base, 'legacy', ALICE);
    try {
      const call = () => c.client.callTool({ name: 'web01__read-command', arguments: { command: 'id' } }).then(() => ({ ok: true }), e => ({ ok: false, code: e.code }));
      assert.deepEqual(await call(), { ok: false, code: -32003 });
      await cold.login();
      const state = (await cold.request('GET', '/admin/tool-policy')).json.state;
      assert.equal(state.ok, false);
      assert.equal(state.using, 'nothing');
      writeFileSync(file, JSON.stringify({ users: { alice: { allow: ['*'] } } }));
      await new Promise(r => setTimeout(r, 30));
      assert.deepEqual(await call(), { ok: true });
    } finally { await c.close(); }
  } finally { await cold.stop(); }
});
