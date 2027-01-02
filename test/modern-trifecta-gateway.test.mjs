// Lethal trifecta for 2026-07-28 clients over the real HTTP gateway: per
// identity across separate connections (no sessions), enforce by default,
// separate from 2025-era sessions, not applied to anonymous callers, and the
// admin view / reset / idle-window setting (/admin/trifecta*).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';
import { connect, auditLines, until } from './fixtures/eras.mjs';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-backend.mjs');
const ssh = (name) => ({ type: 'stdio', command: process.execPath, args: [FAKE, 'ssh-mcp', `--name=${name}`] });
const servers = { inbox: ssh('inbox'), web01: ssh('web01') };
// inbox: untrusted content only. web01 (ssh-mcp defaults): read-command private, run-command private + external.
const trifecta = { classify: { 'inbox/*': { untrustedContent: true, privateData: false, externalComm: false } } };

const ALICE = { authorization: 'Bearer alice-token' };
const BOB = { authorization: 'Bearer bob-token' };

const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD }, {
  prefix: 'modern-trifecta-',
  mcpServers: servers,
  files: {
    'config/users.json': [
      { username: 'alice', token: 'alice-token', createdAt: '2026-01-01T00:00:00.000Z' },
      { username: 'bob', token: 'bob-token', createdAt: '2026-01-01T00:00:00.000Z' },
    ],
    'config/tool_policy.json': { default: { allow: ['*'] }, trifecta },
  },
});
const open = await startHttpGateway({}, { prefix: 'modern-trifecta-anon-', mcpServers: servers, files: { 'config/tool_policy.json': { default: { allow: ['*'] }, trifecta } } });
after(async () => { await gw.stop(); await open.stop(); });

const call = (c, name, command = 'id') => c.client.callTool({ name, arguments: { command } }).then(r => ({ ok: true, r }), e => ({ ok: false, code: e.code, message: e.message }));

/** One call on a fresh 2026-07-28 connection: nothing is shared between them but the caller. */
async function once(base, headers, name) {
  const c = await connect(base, 'pinned', headers);
  try { return await call(c, name); } finally { await c.close(); }
}

test('2026 clients: one identity accumulates across separate connections and is refused (enforce by default)', async () => {
  assert.equal((await once(gw.base, ALICE, 'inbox__read-command')).ok, true);
  const refused = await once(gw.base, ALICE, 'web01__run-command');
  assert.equal(refused.ok, false);
  assert.equal(refused.code, -32010);
  assert.match(refused.message, /clears after 30 minute\(s\)/);
});

test('other identities, and the same user on a 2025-era session, keep their own state', async () => {
  assert.equal((await once(gw.base, BOB, 'web01__run-command')).ok, true, 'bob never read the inbox');
  const legacy = await connect(gw.base, 'legacy', ALICE);
  try {
    assert.equal((await call(legacy, 'web01__run-command')).ok, true, "alice's new 2025 session starts clean");
  } finally { await legacy.close(); }
});

test('admin: view, audited reset, and the idle window saved into tool_policy.json', async () => {
  assert.notEqual((await gw.request('GET', '/admin/trifecta')).status, 200, 'login required');
  assert.equal((await gw.login()).status, 200);
  const view = await gw.request('GET', '/admin/trifecta');
  assert.equal(view.status, 200);
  assert.deepEqual({ mode: view.json.modern.mode, idleMinutes: view.json.modern.idleMinutes }, { mode: 'enforce', idleMinutes: 30 });
  const aliceState = view.json.states.find(s => s.key === 'modern:user:alice');
  assert.ok(aliceState.axes.some(a => a.axis === 'untrustedContent'), JSON.stringify(view.json.states));

  assert.equal((await gw.request('POST', '/admin/trifecta/reset', { key: 'some-session-id' })).status, 400);
  const reset = await gw.request('POST', '/admin/trifecta/reset', { key: 'modern:user:alice' });
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.json.cleared, ['untrustedContent']);
  assert.equal((await gw.request('POST', '/admin/trifecta/reset', { key: 'modern:user:alice' })).status, 404);
  assert.equal((await once(gw.base, ALICE, 'web01__run-command')).ok, true, 'clean slate after the reset');
  await until(() => auditLines(gw.dir).find(l => l.event === 'trifecta-reset' && l.key === 'modern:user:alice' && l.admin === 'admin'));

  assert.equal((await gw.request('POST', '/admin/trifecta/settings', { idleMinutes: 0 })).status, 400);
  assert.equal((await gw.request('POST', '/admin/trifecta/settings', { idleMinutes: '45' })).status, 400);
  const saved = await gw.request('POST', '/admin/trifecta/settings', { idleMinutes: 45 });
  assert.equal(saved.status, 200);
  const onDisk = JSON.parse(readFileSync(path.join(gw.dir, 'config', 'tool_policy.json'), 'utf8'));
  assert.equal(onDisk.trifecta.modern.idleMinutes, 45);
  assert.deepEqual(onDisk.trifecta.classify, trifecta.classify, 'the rest of the policy is kept');
  assert.deepEqual(onDisk.default, { allow: ['*'] });
  assert.equal((await gw.request('GET', '/admin/trifecta')).json.modern.idleMinutes, 45);
  // The new window is in the next refusal's message (from a clean slate:
  // the run-command above already gave alice private data + external).
  assert.equal((await gw.request('POST', '/admin/trifecta/reset', { key: 'modern:user:alice' })).status, 200);
  assert.equal((await once(gw.base, ALICE, 'inbox__read-command')).ok, true);
  assert.match((await once(gw.base, ALICE, 'web01__run-command')).message, /clears after 45 minute\(s\)/);
});

test('anonymous 2026 callers (authentication off) are not checked; said once in the log', async () => {
  assert.equal((await once(open.base, {}, 'inbox__read-command')).ok, true);
  assert.equal((await once(open.base, {}, 'web01__run-command')).ok, true);
  assert.equal((await once(open.base, {}, 'web01__run-command')).ok, true);
  const warnings = open.output().split('\n').filter(l => l.includes('not applied to anonymous 2026-07-28 callers'));
  assert.equal(warnings.length, 1);
  // A 2025-era anonymous session is still checked per session, as before.
  const legacy = await connect(open.base, 'legacy', {});
  try {
    assert.equal((await call(legacy, 'inbox__read-command')).ok, true);
    assert.equal((await call(legacy, 'web01__run-command')).code, -32010);
  } finally { await legacy.close(); }
});

// --- the trifecta switch for one person (people and limits, part 2) ----------
// `trifecta.allow` with only an identity, as a production gateway uses it: every call of that
// person passes in enforce mode, and the audit line says why.
const lifted = await startHttpGateway({}, {
  prefix: 'modern-trifecta-lifted-',
  mcpServers: servers,
  files: {
    'config/users.json': [
      { username: 'alice', token: 'alice-token', createdAt: '2026-01-01T00:00:00.000Z' },
      { username: 'bob', token: 'bob-token', createdAt: '2026-01-01T00:00:00.000Z' },
    ],
    'config/tool_policy.json': { default: { allow: ['*'] }, trifecta: { ...trifecta, mode: 'enforce', allow: [{ identity: 'alice', reason: 'x' }] } },
  },
});
after(() => lifted.stop());

for (const mode of ['legacy', 'pinned']) {
  test(`person off (${mode} client): private read, outside read, send out all pass, and the last audit line says why`, async () => {
    const c = await connect(lifted.base, mode, ALICE);
    try {
      assert.equal((await call(c, 'web01__read-command')).ok, true);
      assert.equal((await call(c, 'inbox__read-command')).ok, true);
      const last = await call(c, 'web01__run-command');
      assert.equal(last.ok, true, last.message);
    } finally { await c.close(); }
    const line = await until(() => auditLines(lifted.dir).filter(l => l.event === 'tools/call' && l.user === 'alice'
      && l.toolKey === 'web01__run-command' && l.era === (mode === 'legacy' ? 'legacy' : 'modern')).at(-1));
    assert.equal(line.trifecta.blocked, false);
    assert.equal(line.trifecta.override.reason, 'x');
    assert.deepEqual(line.trifecta.completing, ['externalComm']);
  });
}

test('person off: another person doing the same is refused with -32010', async () => {
  const c = await connect(lifted.base, 'legacy', BOB);
  try {
    assert.equal((await call(c, 'web01__read-command')).ok, true);
    assert.equal((await call(c, 'inbox__read-command')).ok, true);
    assert.equal((await call(c, 'web01__run-command')).code, -32010);
  } finally { await c.close(); }
});
