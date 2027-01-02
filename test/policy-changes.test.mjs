// Every change to tool_policy.json is recorded (src/policyChanges.ts, the
// `tool-policy` audit event), and deleting an account drops its exemptions.
//
// Needs the build (npm run build), then:  node --test test/policy-changes.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';
import { auditLines, until } from './fixtures/eras.mjs';

const { diffPolicy, withoutExemptions } = await import('../build/policyChanges.js');

// --- diffPolicy -------------------------------------------------------------

test('diffPolicy: added, changed and removed keys, arrays as a whole, equal input', () => {
  assert.deepEqual(diffPolicy({}, { people: { alice: { sshRules: 'off' } } }), ['people: (none) -> {"alice":{"sshRules":"off"}}']);
  assert.deepEqual(diffPolicy({ people: {} }, { people: { alice: { sshRules: 'off' } } }), ['people.alice: (none) -> {"sshRules":"off"}']);
  assert.deepEqual(diffPolicy({ people: { alice: {} } }, { people: { alice: { sshRules: 'off' } } }), ['people.alice.sshRules: (none) -> "off"']);
  assert.deepEqual(diffPolicy({ people: { alice: { sshRules: 'off' } } }, { people: { alice: { sshRules: 'on' } } }), ['people.alice.sshRules: "off" -> "on"']);
  assert.deepEqual(diffPolicy({ ssh: { multiLineCommands: true }, users: {} }, { users: {} }), ['ssh: {"multiLineCommands":true} -> (none)']);
  assert.deepEqual(
    diffPolicy({ trifecta: { allow: [{ identity: 'alice', reason: 'x' }] } }, { trifecta: { allow: [] } }),
    ['trifecta.allow: [{"identity":"alice","reason":"x"}] -> []']);
  assert.deepEqual(diffPolicy({ a: 1, b: [1, 2] }, { a: 1, b: [1, 2] }), []);
  assert.deepEqual(diffPolicy(null, {}), []);
  assert.deepEqual(diffPolicy({}, null), []);
});

test('diffPolicy: at most 50 lines of 200 characters', () => {
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`u${String(i).padStart(2, '0')}`, { allow: ['*'] }]));
  const lines = diffPolicy({ users: {} }, { users: many });
  assert.equal(lines.length, 51);
  assert.equal(lines[50], '… and 10 more');
  const long = diffPolicy({}, { note: 'x'.repeat(500) });
  assert.equal(long.length, 1);
  assert.ok(long[0].length <= 200);
  assert.ok(long[0].endsWith('…'));
});

test('withoutExemptions: drops the person and their trifecta rules, keeps the rest', () => {
  const policy = {
    users: { alice: { allow: ['web01/*'] }, bob: { allow: ['*'] } },
    people: { alice: { sshRules: 'off' }, bob: { rateLimit: 'off' } },
    trifecta: { mode: 'enforce', allow: [
      { identity: 'alice', reason: 'x' },
      { identity: 'alice', tool: 'mail/send_email', reason: 'y' },
      { identity: 'bob', reason: 'z' },
      { tool: 'mail/list_emails', reason: 'everyone' },
    ] },
  };
  const next = withoutExemptions(policy, 'alice');
  assert.deepEqual(next, {
    users: { alice: { allow: ['web01/*'] }, bob: { allow: ['*'] } },
    people: { bob: { rateLimit: 'off' } },
    trifecta: { mode: 'enforce', allow: [{ identity: 'bob', reason: 'z' }, { tool: 'mail/list_emails', reason: 'everyone' }] },
  });
  assert.equal(policy.people.alice.sshRules, 'off', 'the input is not changed');
  assert.equal(withoutExemptions(policy, 'carol'), null, 'nothing to remove');
  assert.equal(withoutExemptions({}, 'alice'), null);
  assert.equal(withoutExemptions({ people: { static: { rateLimit: 'off' } } }, 'static'), null, 'the shared key is not an account');
});

// --- through the gateway ----------------------------------------------------

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-backend.mjs');
const START = {
  users: { alice: { allow: ['*'] }, bob: { allow: ['*'] } },
  people: { alice: { sshRules: 'off' }, bob: { rateLimit: 'off' } },
  trifecta: { allow: [{ identity: 'alice', reason: 'x' }, { identity: 'bob', reason: 'y' }] },
};
const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD }, {
  prefix: 'policy-changes-',
  mcpServers: { web01: { type: 'stdio', command: process.execPath, args: [FAKE, 'ssh-mcp', '--name=web01'] } },
  files: {
    'config/users.json': [
      { username: 'alice', token: 'alice-token', createdAt: '2026-01-01T00:00:00.000Z' },
      { username: 'bob', token: 'bob-token', createdAt: '2026-01-01T00:00:00.000Z' },
    ],
    'config/tool_policy.json': START,
  },
});
after(() => gw.stop());
const FILE = path.join(gw.dir, 'config', 'tool_policy.json');
const policyLines = () => auditLines(gw.dir).filter(l => l.event === 'tool-policy');
// The watcher looks every 3 s; a broken file counts at the second look.
const settle = (ms = 3500) => new Promise(r => setTimeout(r, ms));
await gw.login();

test('starting the gateway writes no line', async () => {
  await settle();
  assert.deepEqual(policyLines(), []);
});

test('each admin save writes one line with the admin and the change; the watcher does not report it again', async () => {
  const get = await gw.request('GET', '/admin/tool-policy');
  const next = { ...get.json.policy, people: { ...get.json.policy.people, carol: { rateLimit: 'off' } } };
  assert.equal((await gw.request('POST', '/admin/tool-policy', next, { 'X-Config-Revision': get.headers.get('x-config-revision') })).status, 200);
  assert.equal((await gw.request('POST', '/admin/trifecta/settings', { idleMinutes: 20 })).status, 200);
  assert.equal((await gw.request('POST', '/admin/ssh-settings', { multiLineCommands: true })).status, 200);
  await settle();
  const lines = policyLines();
  assert.equal(lines.length, 3, JSON.stringify(lines));
  for (const l of lines) {
    assert.equal(l.via, 'admin');
    assert.equal(l.actor, 'admin');
    assert.ok(l.revision);
  }
  assert.deepEqual(lines[0].changes, ['people.carol: (none) -> {"rateLimit":"off"}']);
  assert.deepEqual(lines[1].changes, ['trifecta.modern: (none) -> {"idleMinutes":20}']);
  assert.deepEqual(lines[2].changes, ['ssh: (none) -> {"multiLineCommands":true}']);
});

test('a hand edit writes one line via file, without any call being made', async () => {
  const before = policyLines().length;
  const cur = JSON.parse(readFileSync(FILE, 'utf8'));
  writeFileSync(FILE, JSON.stringify({ ...cur, people: { ...cur.people, carol: { rateLimit: 'on' } } }));
  const line = await until(() => policyLines().slice(before).find(l => l.via === 'file'), 4000);
  assert.equal(line.actor, null);
  assert.deepEqual(line.changes, ['people.carol.rateLimit: "off" -> "on"']);
  await settle();
  assert.equal(policyLines().length, before + 1);
});

test('a broken hand edit writes one line with its error; the fix is diffed against the last good version', async () => {
  const before = policyLines().length;
  const good = JSON.parse(readFileSync(FILE, 'utf8'));
  writeFileSync(FILE, '{ "users": ');
  const broken = await until(() => policyLines().slice(before).find(l => l.error), 8000);
  assert.equal(broken.via, 'file');
  assert.deepEqual(broken.changes, []);
  await settle();
  assert.equal(policyLines().length, before + 1, 'reported once');
  writeFileSync(FILE, JSON.stringify({ ...good, ssh: { multiLineCommands: false } }));
  const fixed = await until(() => policyLines().slice(before + 1).find(l => l.via === 'file'), 8000);
  assert.equal(fixed.error, undefined);
  assert.deepEqual(fixed.changes, ['ssh.multiLineCommands: true -> false']);
});

test('name reuse: deleting an account drops its exemptions, not its users entry; a new account with the name starts with every limit on', async () => {
  writeFileSync(FILE, JSON.stringify(START));
  await settle();
  const before = policyLines().length;
  const del = await gw.request('DELETE', '/admin/users/alice');
  assert.equal(del.status, 200, JSON.stringify(del.json));
  assert.equal(del.json.warning, undefined);
  const onDisk = JSON.parse(readFileSync(FILE, 'utf8'));
  assert.deepEqual(onDisk.users, START.users, 'the users entry stays: it may hold restrictions');
  assert.deepEqual(onDisk.people, { bob: { rateLimit: 'off' } });
  assert.deepEqual(onDisk.trifecta.allow, [{ identity: 'bob', reason: 'y' }]);
  const line = await until(() => policyLines().slice(before).find(l => l.via === 'admin'));
  assert.deepEqual(line.changes.sort(), [
    'people.alice: {"sshRules":"off"} -> (none)',
    'trifecta.allow: [{"identity":"alice","reason":"x"},{"identity":"bob","reason":"y"}] -> [{"identity":"bob","reason":"y"}]',
  ].sort());
  const made = await gw.request('POST', '/admin/users', { username: 'alice' });
  assert.equal(made.status, 200);
  assert.equal(made.json.warning, undefined, 'nothing left over: no warning');
  await settle();
  assert.equal(policyLines().length, before + 1, 'creating the account changes nothing in the file');
});

test('deleting an account while the file is broken still deletes it, with a warning', async () => {
  assert.equal((await gw.request('POST', '/admin/users', { username: 'dave' })).status, 200);
  writeFileSync(FILE, '{ "people": ');
  const del = await gw.request('DELETE', '/admin/users/dave');
  assert.equal(del.status, 200);
  assert.match(del.json.warning, /exemptions .* could not be removed/);
  const users = (await gw.request('GET', '/admin/users')).json.users.map(u => u.username);
  assert.ok(!users.includes('dave'));
  writeFileSync(FILE, JSON.stringify(START));
});

test('an account named static is refused', async () => {
  const r = await gw.request('POST', '/admin/users', { username: 'static' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, "'static' is the name of the shared key.");
  const r2 = await gw.request('POST', '/admin/users', { username: ' static ' });
  assert.equal(r2.status, 400);
});

test('a name whose exemptions could not be removed: the new account is created with a warning that names them', async () => {
  writeFileSync(FILE, JSON.stringify(START));
  await settle();
  // alice exists, and START exempts her. The file breaks; the last good version keeps her exemptions.
  writeFileSync(FILE, '{ "people": ');
  const del = await gw.request('DELETE', '/admin/users/alice');
  assert.equal(del.status, 200);
  assert.ok(del.json.warning);
  const made = await gw.request('POST', '/admin/users', { username: 'alice' });
  assert.equal(made.status, 200);
  assert.match(made.json.warning, /exemptions/);
  assert.match(made.json.warning, /people\.alice/);
  assert.match(made.json.warning, /trifecta\.allow/);
  // With a valid file that exempts nobody by that name, no warning.
  writeFileSync(FILE, JSON.stringify({ users: START.users }));
  assert.equal((await gw.request('DELETE', '/admin/users/alice')).status, 200);
  const again = await gw.request('POST', '/admin/users', { username: 'alice' });
  assert.equal(again.json.warning, undefined);
  writeFileSync(FILE, JSON.stringify(START));
});
