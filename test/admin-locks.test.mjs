// Admin lock "allow AI rule edits" (src/adminLocks.ts, routes in src/adminApi.ts,
// badge in public/locks.js). Kept in memory only: every start begins locked, and
// no file can change it. Only a logged-in admin session can: never a user token.
//
// Needs the build (npm run build), then:  node --test test/admin-locks.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';

// Both are read when the modules load: set them before the imports.
const configDir = mkdtempSync(path.join(tmpdir(), 'admin-locks-cfg-'));
const auditDir = mkdtempSync(path.join(tmpdir(), 'admin-locks-audit-'));
process.env.PATCHBAY_CONFIG_DIR = configDir;
process.env.MCP_AUDIT_DIR = auditDir;
delete process.env.MCP_AUDIT_DISABLE;

const locks = await import('../build/adminLocks.js');
const { auditDrained } = await import('../build/audit.js');
const { readLocks, setAiRuleEdits, isAiRuleEditUnlocked, onLocksChanged, __setClocks } = locks;
// Where the lock was once kept. Nothing may read or write it.
const OLD_FILE = path.join(configDir, 'admin_locks.json');
const UNLOCKED_FILE = { version: 1, aiRuleEdits: { locked: false, relockAt: null, changedBy: 'admin', changedAt: '2026-12-01T00:00:00.000Z' } };

test.after(() => {
  rmSync(configDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const LOCKED = { locked: true, relockAt: null, changedBy: null, changedAt: null };

function lockAuditLines(dir = auditDir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    for (const line of readFileSync(path.join(dir, f), 'utf8').split('\n').slice(0, -1)) { // whole lines only
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out.filter(l => l.event === 'admin-lock');
}

/** Fake clocks, in ms: `wall` (the system clock) and `mono` (the monotonic one). Either can end an unlock. */
function fakeClocks(t, wallIso) {
  const clock = { wall: Date.parse(wallIso), mono: 5_000, pass(ms) { this.wall += ms; this.mono += ms; } };
  __setClocks({ wall: () => clock.wall, mono: () => clock.mono });
  t.after(() => __setClocks());
  return clock;
}

test('starts locked', () => {
  assert.deepEqual(readLocks(), { aiRuleEdits: LOCKED });
  assert.equal(isAiRuleEditUnlocked(), false);
});

test('an admin_locks.json is never read, written or removed', () => {
  const text = JSON.stringify(UNLOCKED_FILE);
  writeFileSync(OLD_FILE, text);
  assert.deepEqual(readLocks(), { aiRuleEdits: LOCKED });
  assert.equal(isAiRuleEditUnlocked(), false);
  setAiRuleEdits(false, null, 'alice');
  assert.equal(isAiRuleEditUnlocked(), true);
  setAiRuleEdits(true, null, 'alice');
  assert.equal(isAiRuleEditUnlocked(), false);
  assert.equal(readFileSync(OLD_FILE, 'utf8'), text);
  rmSync(OLD_FILE);
  setAiRuleEdits(false, 5, 'alice');
  setAiRuleEdits(true, null, 'alice');
  assert.deepEqual(readdirSync(configDir), [], 'nothing written to the config dir');
});

test('setAiRuleEdits refuses bad values and leaves the state unchanged', () => {
  for (const start of [true, false]) {
    const before = setAiRuleEdits(start, null, 'alice');
    for (const [locked, minutes] of [['false', null], [0, null], [false, 0], [false, 1441], [false, 1.5], [false, '5'], [false, -1], [false, NaN], [false, Infinity]]) {
      assert.throws(() => setAiRuleEdits(locked, minutes, 'mallory'), (e) => e.status === 400, `${locked}/${minutes}`);
      assert.deepEqual(readLocks(), before);
    }
  }
  setAiRuleEdits(true, null, 'alice');
});

test('a returned state is a copy: changing it does not change the lock', (t) => {
  const seen = [];
  t.after(onLocksChanged((s) => { seen.push(s); s.aiRuleEdits.locked = false; }));
  setAiRuleEdits(true, null, 'alice').aiRuleEdits.locked = false;
  readLocks().aiRuleEdits.locked = false;
  assert.equal(seen.length, 1);
  assert.equal(isAiRuleEditUnlocked(), false);
});

test('unlock with relock after 1 minute relocks after expiry and audits it', async (t) => {
  const clock = fakeClocks(t, '2026-12-20T10:00:00.000Z');
  const seen = [];
  t.after(onLocksChanged((s) => seen.push(s)));

  const set = setAiRuleEdits(false, 1, 'alice');
  assert.deepEqual(set.aiRuleEdits, { locked: false, relockAt: '2026-12-20T10:01:00.000Z', changedBy: 'alice', changedAt: '2026-12-20T10:00:00.000Z' });
  assert.deepEqual(readLocks(), set);
  assert.equal(isAiRuleEditUnlocked(), true);

  clock.pass(59_000);
  assert.equal(isAiRuleEditUnlocked(), true, 'still unlocked before the relock time');

  await auditDrained();
  const auditBefore = lockAuditLines().length;
  clock.pass(2_000); // past relockAt
  // Two reads after the expiry: both see locked, one audit line.
  const relocked = { aiRuleEdits: { locked: true, relockAt: null, changedBy: null, changedAt: '2026-12-20T10:01:01.000Z' } };
  assert.deepEqual(readLocks(), relocked);
  clock.pass(1_000);
  assert.deepEqual(readLocks(), relocked);
  assert.equal(isAiRuleEditUnlocked(), false);

  await auditDrained();
  const added = lockAuditLines().slice(auditBefore);
  assert.equal(added.length, 1, `one relock audit line, got ${JSON.stringify(added)}`);
  assert.equal(added[0].lock, 'aiRuleEdits');
  assert.equal(added[0].locked, true);
  assert.equal(added[0].relockAt, null);
  assert.equal(added[0].reason, 'timer');
  assert.equal(added[0].admin, null);
  assert.deepEqual(seen.filter(s => s.aiRuleEdits.locked), [relocked], 'one locks_changed for the relock');
});

test('either clock ends an unlock: set back, set forward, or suspended', (t) => {
  const clock = fakeClocks(t, '2026-12-20T10:00:00.000Z');
  setAiRuleEdits(false, 10, 'alice');
  clock.wall -= 24 * 3600_000; // set back a day
  clock.pass(9 * 60_000);
  assert.equal(isAiRuleEditUnlocked(), true);
  clock.pass(60_000);
  assert.equal(isAiRuleEditUnlocked(), false, 'relocks after 10 real minutes');

  setAiRuleEdits(false, 10, 'alice');
  clock.wall += 24 * 3600_000; // set forward a day, past relockAt
  assert.equal(isAiRuleEditUnlocked(), false, 'relockAt has passed');

  // Suspended (Linux): the monotonic clock stands still, the system clock does not.
  setAiRuleEdits(false, 10, 'alice');
  clock.wall += 10 * 60_000 - 1;
  assert.equal(isAiRuleEditUnlocked(), true);
  clock.wall += 1;
  assert.equal(isAiRuleEditUnlocked(), false, 'time asleep counts');
  clock.wall -= 3600_000;
  assert.equal(isAiRuleEditUnlocked(), false, 'setting the clock back does not unlock again');
});

test('an unlock that ran out unread is audited and announced before the next change', async (t) => {
  for (const next of [false, true]) {
    const clock = fakeClocks(t, '2026-12-20T10:00:00.000Z');
    setAiRuleEdits(false, 1, 'alice');
    await auditDrained();
    const auditBefore = lockAuditLines().length;
    const seen = [];
    const off = onLocksChanged((s) => seen.push(s.aiRuleEdits));
    clock.pass(120_000); // nothing reads the lock
    assert.throws(() => setAiRuleEdits('no', null, 'bob'));
    assert.equal(seen.length, 0, 'a refused change does nothing');
    const set = setAiRuleEdits(next, null, 'bob');
    off();
    assert.deepEqual(readLocks(), set);
    assert.deepEqual(seen.map(s => [s.locked, s.changedBy]), [[true, null], [next, 'bob']]);
    await auditDrained();
    assert.deepEqual(lockAuditLines().slice(auditBefore).map(l => [l.locked, l.admin, l.reason]),
      [[true, null, 'timer'], [next, 'bob', undefined]]);
  }
  setAiRuleEdits(true, null, 'alice');
});

test('locking ignores relockAfterMinutes; unlocking without it never relocks', (t) => {
  const clock = fakeClocks(t, '2026-12-20T12:00:00.000Z');
  const l = setAiRuleEdits(true, 30, 'alice');
  assert.equal(l.aiRuleEdits.locked, true);
  assert.equal(l.aiRuleEdits.relockAt, null);
  const u = setAiRuleEdits(false, null, 'alice');
  assert.equal(u.aiRuleEdits.relockAt, null);
  clock.pass(10 * 24 * 3600_000);
  assert.equal(isAiRuleEditUnlocked(), true);
  setAiRuleEdits(true, null, 'alice');
});

// ---------------------------------------------------------------------------
// HTTP: admin session only
// ---------------------------------------------------------------------------

const USER_TOKEN = 'admin-locks-test-user-token';
const usersFile = [{ username: 'bob', token: USER_TOKEN, createdAt: '2026-12-01T00:00:00.000Z' }];

test('bearer token cannot reach /admin/locks', async (t) => {
  const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD },
    { prefix: 'admin-locks-bearer-', files: { 'config/users.json': usersFile } });
  t.after(gw.stop);

  // The token is a real, working user token...
  assert.equal((await gw.mcpInitialize({ authorization: `Bearer ${USER_TOKEN}` })).status, 200);

  // ...and it gets nowhere on the lock, by any of the ways a token is sent.
  const unlock = { aiRuleEdits: { locked: false, relockAfterMinutes: 60 } };
  const ways = [
    ['', { authorization: `Bearer ${USER_TOKEN}` }],
    ['', { 'x-api-key': USER_TOKEN }],
    [`?key=${USER_TOKEN}`, {}],
  ];
  for (const [query, headers] of ways) {
    const h = { ...headers, accept: 'application/json' };
    const g = await gw.request('GET', `/admin/locks${query}`, undefined, h);
    assert.equal(g.status, 401, `GET ${JSON.stringify(headers)}${query}`);
    const p = await gw.request('POST', `/admin/locks${query}`, unlock, h);
    assert.equal(p.status, 401, `POST ${JSON.stringify(headers)}${query}`);
  }
  // No session at all: also 401.
  assert.equal((await gw.request('GET', '/admin/locks')).status, 401);
  assert.equal((await gw.request('POST', '/admin/locks', unlock)).status, 401);

  await sleep(200);
  assert.deepEqual(lockAuditLines(path.join(gw.dir, 'audit')).map(l => l.reason), ['start'], 'nothing audited but the start');
  assert.equal((await gw.login()).status, 200);
  assert.deepEqual((await gw.request('GET', '/admin/locks')).json, { aiRuleEdits: LOCKED }, 'still as it started');
});

test('admin session can lock and unlock; audit has admin name', async (t) => {
  const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD }, { prefix: 'admin-locks-session-' });
  t.after(gw.stop);
  const audit = () => lockAuditLines(path.join(gw.dir, 'audit'));
  assert.equal((await gw.login()).status, 200);

  const g0 = await gw.request('GET', '/admin/locks');
  assert.equal(g0.status, 200);
  assert.deepEqual(g0.json, { aiRuleEdits: LOCKED });

  const stream = await gw.openStream('/admin/sse/updates');
  await stream.waitFor('connected');

  const t0 = Date.now();
  const u = await gw.request('POST', '/admin/locks', { aiRuleEdits: { locked: false, relockAfterMinutes: 30 } });
  assert.equal(u.status, 200, u.text);
  assert.equal(u.json.aiRuleEdits.locked, false);
  assert.equal(u.json.aiRuleEdits.changedBy, 'admin');
  const relockAt = Date.parse(u.json.aiRuleEdits.relockAt);
  assert.ok(relockAt >= t0 + 30 * 60_000 - 1000 && relockAt <= Date.now() + 30 * 60_000 + 1000, `relockAt ~ +30 min: ${u.json.aiRuleEdits.relockAt}`);
  const frame = await stream.waitFor('locks_changed');
  assert.deepEqual(JSON.parse(frame.data), u.json);
  assert.deepEqual((await gw.request('GET', '/admin/locks')).json, u.json);

  const l = await gw.request('POST', '/admin/locks', { aiRuleEdits: { locked: true } });
  assert.equal(l.status, 200, l.text);
  assert.equal(l.json.aiRuleEdits.locked, true);
  assert.equal(l.json.aiRuleEdits.relockAt, null);

  // Unlock with no relock (null), then lock again with relockAfterMinutes present but ignored.
  assert.equal((await gw.request('POST', '/admin/locks', { aiRuleEdits: { locked: false, relockAfterMinutes: null } })).json.aiRuleEdits.relockAt, null);
  const l2 = await gw.request('POST', '/admin/locks', { aiRuleEdits: { locked: true, relockAfterMinutes: 5 } });
  assert.equal(l2.status, 200);
  assert.equal(l2.json.aiRuleEdits.relockAt, null);

  // Bad bodies: 400, state unchanged.
  const bad = [
    {},
    { aiRuleEdits: null },
    { aiRuleEdits: 'unlock' },
    { aiRuleEdits: {} },
    { aiRuleEdits: { locked: 'false' } },
    { aiRuleEdits: { locked: 0 } },
    { aiRuleEdits: { locked: false, relockAfterMinutes: 0 } },
    { aiRuleEdits: { locked: false, relockAfterMinutes: 1441 } },
    { aiRuleEdits: { locked: false, relockAfterMinutes: 2.5 } },
    { aiRuleEdits: { locked: false, relockAfterMinutes: '10' } },
    { aiRuleEdits: { locked: true, relockAfterMinutes: 'soon' } },
  ];
  for (const body of bad) {
    const r = await gw.request('POST', '/admin/locks', body);
    assert.equal(r.status, 400, `${JSON.stringify(body)} -> ${r.status} ${r.text}`);
  }
  assert.deepEqual((await gw.request('GET', '/admin/locks')).json, l2.json, 'unchanged after bad bodies');

  // Audit: the start, then one line per accepted change, each naming the admin.
  let lines = [];
  const end = Date.now() + 3000;
  while (Date.now() < end && (lines = audit()).length < 5) await sleep(25);
  assert.equal(lines.length, 5, JSON.stringify(lines));
  assert.equal(lines.shift().reason, 'start');
  assert.deepEqual(lines.map(x => [x.admin, x.lock, x.locked]), [
    ['admin', 'aiRuleEdits', false], ['admin', 'aiRuleEdits', true], ['admin', 'aiRuleEdits', false], ['admin', 'aiRuleEdits', true],
  ]);
  assert.equal(lines[0].relockAt, u.json.aiRuleEdits.relockAt);
  assert.equal(lines[0].reason, undefined);
  await stream.close();
});

test('a restart locks again; an unlocked admin_locks.json, at start or written while running, changes nothing', async (t) => {
  // One config dir and one audit dir for all runs: what a restart would find.
  const shared = mkdtempSync(path.join(tmpdir(), 'admin-locks-restart-'));
  t.after(() => rmSync(shared, { recursive: true, force: true }));
  writeFileSync(path.join(shared, 'mcp_server.json'), JSON.stringify({ mcpServers: {} }));
  const file = path.join(shared, 'admin_locks.json');
  const text = JSON.stringify(UNLOCKED_FILE);
  const audit = path.join(shared, 'audit');
  /** The lock audit lines so far, once there are `n` (stop() kills the gateway, queued lines and all). */
  const audited = async (n) => {
    const end = Date.now() + 10_000;
    while (lockAuditLines(audit).length < n && Date.now() < end) await sleep(25);
    return lockAuditLines(audit).map(({ ts, event, ...rest }) => rest);
  };
  const STARTED = { admin: null, lock: 'aiRuleEdits', locked: true, relockAt: null, reason: 'start' };
  const UNLOCKED = { admin: 'admin', lock: 'aiRuleEdits', locked: false, relockAt: null };
  const start = async () => {
    const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD, PATCHBAY_CONFIG_DIR: shared, MCP_AUDIT_DIR: audit }, { prefix: 'admin-locks-restart-' });
    t.after(gw.stop);
    assert.equal((await gw.login()).status, 200);
    return { gw, get: async () => (await gw.request('GET', '/admin/locks')).json };
  };

  const one = await start();
  assert.deepEqual(await one.get(), { aiRuleEdits: LOCKED });
  writeFileSync(file, text); // while running
  assert.deepEqual(await one.get(), { aiRuleEdits: LOCKED });
  rmSync(file);
  assert.equal((await one.gw.request('POST', '/admin/locks', { aiRuleEdits: { locked: false } })).status, 200);
  assert.equal((await one.get()).aiRuleEdits.locked, false);
  assert.equal(existsSync(file), false, 'an unlock writes no file');
  assert.deepEqual(await audited(2), [STARTED, UNLOCKED]);
  await one.gw.stop();

  const two = await start();
  assert.deepEqual(await two.get(), { aiRuleEdits: LOCKED }, 'locked after a restart');
  assert.deepEqual(await audited(3), [STARTED, UNLOCKED, STARTED], 'the log does not end on unlocked');
  await two.gw.stop();

  writeFileSync(file, text); // before the start
  const three = await start();
  assert.deepEqual(await three.get(), { aiRuleEdits: LOCKED });
  assert.equal(readFileSync(file, 'utf8'), text, 'left as it was');
});

// ---------------------------------------------------------------------------
// Header badge (public/locks.js) in jsdom
// ---------------------------------------------------------------------------

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

function badgePage(respond) {
  const dom = new JSDOM('<!doctype html><body><header><a id="ai-lock-badge" href="#ssh-rules" style="display:none"></a></header></body>',
    { runScripts: 'outside-only', url: 'http://127.0.0.1/admin/' });
  const w = dom.window;
  w.fetch = async (url) => respond(url);
  w.console.log = () => {};
  w.eval(readFileSync(path.join(PUBLIC, 'locks.js'), 'utf8'));
  w.setLocksLive(true); // script.js says so once the stream is up
  return { w, badge: w.document.getElementById('ai-lock-badge') };
}
const okJson = (data) => ({ ok: true, status: 200, json: async () => data });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); };

test('badge text: locked, unlocked with local relock time, unlocked without; links to the SSH rules tab', async () => {
  const relock = new Date(2026, 11, 20, 14, 5, 0); // local 14:05
  const p = badgePage(() => okJson({ aiRuleEdits: { locked: false, relockAt: relock.toISOString(), changedBy: 'admin', changedAt: null } }));
  await flush();
  assert.equal(p.badge.textContent, 'AI rule edits: Unlocked (relocks 14:05)');
  assert.notEqual(p.badge.style.display, 'none');
  assert.equal(p.badge.getAttribute('href'), '#ssh-rules');

  p.w.updateLocksBadge({ aiRuleEdits: { locked: true, relockAt: null, changedBy: 'admin', changedAt: null } });
  assert.equal(p.badge.textContent, 'AI rule edits: Locked');
  p.w.updateLocksBadge({ aiRuleEdits: { locked: false, relockAt: null, changedBy: 'admin', changedAt: null } });
  assert.equal(p.badge.textContent, 'AI rule edits: Unlocked');
  const early = new Date(2026, 11, 20, 7, 3, 0);
  p.w.updateLocksBadge({ aiRuleEdits: { locked: false, relockAt: early.toISOString(), changedBy: 'admin', changedAt: null } });
  assert.equal(p.badge.textContent, 'AI rule edits: Unlocked (relocks 07:03)');
  // Anything malformed is unknown: Locked is never claimed without the gateway saying so.
  for (const junk of [null, {}, { aiRuleEdits: null }, { aiRuleEdits: { locked: 'false' } }]) {
    p.w.updateLocksBadge(junk);
    assert.equal(p.badge.textContent, 'AI rule edits: Unknown');
    assert.equal(p.badge.classList.contains('unlocked'), false);
  }
});

test('badge shows Unknown when the fetch fails', async () => {
  for (const respond of [
    () => { throw new Error('network down'); },
    () => ({ ok: false, status: 500, json: async () => ({}) }),
    () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } }),
  ]) {
    const p = badgePage(respond);
    await flush();
    assert.equal(p.badge.textContent, 'AI rule edits: Unknown');
    assert.notEqual(p.badge.style.display, 'none');
  }
});

test('index.html has the badge in the shared header and loads locks.js; script.js listens for locks_changed', () => {
  const html = readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.match(header, /<a id="ai-lock-badge"[^>]*href="#ssh-rules"/);
  assert.match(html, /<script src="locks\.js"><\/script>/);
  const script = readFileSync(path.join(PUBLIC, 'script.js'), 'utf8');
  assert.match(script, /\bon\('locks_changed'/);
});
