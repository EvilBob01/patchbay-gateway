// Offline tests for the per-tool authorization policy (src/policy.ts).
//
// Run from the fork root after a build:  node test/tool-policy.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'tool-policy-'));
const POLICY = path.join(dir, 'tool_policy.json');
process.env.MCP_TOOL_POLICY_PATH = POLICY; // must be set before the import
const { compilePolicy, currentPolicy, policyFileState, NO_POLICY } = await import('../build/policy.js');

const user = (username) => ({ kind: 'user', username, source: 'users.json' });
const STATIC = { kind: 'static', username: 'static', source: 'env' };
const UNKNOWN = { kind: 'unknown', username: 'unknown', source: 'none' };
const ANON = { kind: 'anonymous', username: 'anonymous', source: 'none' };
const ok = (p, identity, backend, tool) => p.decide({ identity, backend, tool }).allowed;

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log(`ok - ${name}`); };

await test('no policy: everyone, including unknown, keeps everything', () => {
  for (const id of [user('a'), STATIC, UNKNOWN, ANON]) assert.equal(ok(NO_POLICY, id, 'x', 'y'), true);
});

await test('empty policy object preserves current behaviour for known identities', () => {
  const p = compilePolicy({});
  assert.equal(ok(p, user('a'), 'srv', 't'), true);
  assert.equal(ok(p, STATIC, 'srv', 't'), true);
  assert.equal(ok(p, ANON, 'srv', 't'), true);
});

await test('unknown identity fails closed once a policy is in force', () => {
  assert.equal(ok(compilePolicy({}), UNKNOWN, 'srv', 't'), false);
});

await test('per-server restriction', () => {
  const p = compilePolicy({ users: { alice: { allow: ['forgejo/*'] } } });
  assert.equal(ok(p, user('alice'), 'forgejo', 'run-command'), true);
  assert.equal(ok(p, user('alice'), 'haproxy', 'run-command'), false);
  assert.equal(ok(p, user('bob'), 'haproxy', 'run-command'), true, 'unlisted user falls to implicit default');
  assert.equal(ok(p, STATIC, 'haproxy', 'run-command'), true);
});

await test('backend glob is anchored: "web/*" does not match backend "webhooks"', () => {
  const p = compilePolicy({ users: { a: { allow: ['web/*'] } } });
  assert.equal(ok(p, user('a'), 'web', 't'), true);
  assert.equal(ok(p, user('a'), 'webhooks', 't'), false);
});

await test('per-tool wildcards, and deny beats allow', () => {
  const p = compilePolicy({ users: { a: { allow: ['*/read-*', 'mail/*'], deny: ['mail/delete_email'] } } });
  assert.equal(ok(p, user('a'), 'any', 'read-command'), true);
  assert.equal(ok(p, user('a'), 'any', 'run-command'), false);
  assert.equal(ok(p, user('a'), 'mail', 'list_emails'), true);
  assert.equal(ok(p, user('a'), 'mail', 'delete_email'), false);
});

await test('regex metacharacters in names are literal', () => {
  const p = compilePolicy({ users: { a: { allow: ['a.b/x+y'] } } });
  assert.equal(ok(p, user('a'), 'a.b', 'x+y'), true);
  assert.equal(ok(p, user('a'), 'aXb', 'xxy'), false);
});

await test('roles are inherited and extended', () => {
  const p = compilePolicy({
    roles: { ro: { allow: ['*/list-*'] } },
    users: { a: { role: 'ro', allow: ['x/run'], deny: ['secret/*'] } },
  });
  assert.equal(ok(p, user('a'), 'srv', 'list-sessions'), true);
  assert.equal(ok(p, user('a'), 'x', 'run'), true);
  assert.equal(ok(p, user('a'), 'secret', 'list-sessions'), false);
  assert.equal(ok(p, user('a'), 'srv', 'run'), false);
});

await test('explicit default flips to allowlist mode; static has its own entry', () => {
  const p = compilePolicy({ default: { allow: [] }, static: { allow: ['*'] }, users: { a: { allow: ['s/*'] } } });
  assert.equal(ok(p, user('nobody'), 's', 't'), false);
  assert.equal(ok(p, user('a'), 's', 't'), true);
  assert.equal(ok(p, STATIC, 'z', 't'), true);
  assert.equal(p.decide({ identity: user('nobody'), backend: 's', tool: 't' }).rule, 'default');
});

await test('a rule with no allow key allows nothing', () => {
  assert.equal(ok(compilePolicy({ users: { a: { deny: [] } } }), user('a'), 's', 't'), false);
});

await test('malformed policies are rejected', () => {
  const bads = [
    [], null, 'x',
    { users: { a: { allow: ['forgejo'] } } },   // bare name is ambiguous
    { users: { a: { allow: ['/t'] } } },
    { users: { a: { allow: ['s/'] } } },
    { users: { a: { allow: 'x/*' } } },          // not an array
    { users: { a: { alow: ['x/*'] } } },         // typo'd key
    { users: { a: { role: 'missing' } } },
    { default: { role: 'x' } },                  // role only valid under users
    { users: [] },
  ];
  for (const bad of bads) assert.throws(() => compilePolicy(bad), Error, JSON.stringify(bad));
});

await test('unknown top-level keys are tolerated (room for later features)', () => {
  assert.doesNotThrow(() => compilePolicy({ someFutureFeature: { anything: true } }));
  // "trifecta" was the placeholder here; it is now a real, validated section (see trifecta.test.mjs).
  assert.throws(() => compilePolicy({ trifecta: { anything: true } }), /trifecta/);
});

await test('live file: absent -> allow, edit -> applies, invalid -> last good version, removed -> allow', async () => {
  rmSync(POLICY, { force: true });
  assert.equal((await currentPolicy()).configured, false);

  writeFileSync(POLICY, JSON.stringify({ users: { a: { allow: ['one/*'] } } }));
  let p = await currentPolicy();
  assert.equal(ok(p, user('a'), 'two', 't'), false);

  writeFileSync(POLICY, JSON.stringify({ users: { a: { allow: ['one/*', 'two/*'] } } }));
  const later = new Date(Date.now() + 5000);
  utimesSync(POLICY, later, later); // guarantee a visible mtime change
  p = await currentPolicy();
  assert.equal(ok(p, user('a'), 'two', 't'), true, 'edit picked up without restart');

  writeFileSync(POLICY, '{ not json');
  p = await currentPolicy();
  assert.equal(ok(p, user('a'), 'two', 't'), true, 'invalid file: the last good version still decides');
  assert.equal(ok(p, user('a'), 'three', 't'), false);
  assert.equal(policyFileState().ok, false);
  assert.equal(policyFileState().using, 'last-good');

  rmSync(POLICY);
  assert.equal((await currentPolicy()).configured, false);
  assert.deepEqual(policyFileState(), { ok: true });
});

await test('last good version: an invalid edit, then a valid file with a mistake in it, then a fix', async () => {
  rmSync(POLICY, { force: true });
  await currentPolicy();
  const good = {
    default: { allow: [] },
    users: { a: { allow: ['one/*'] } },
    people: { a: { sshRules: 'off' } },
    trifecta: { mode: 'monitor' },
    ssh: { multiLineCommands: true },
  };
  writeFileSync(POLICY, JSON.stringify(good));
  const first = await currentPolicy();
  const same = (p, label) => {
    assert.equal(ok(p, user('a'), 'one', 't'), true, label);
    assert.equal(ok(p, user('a'), 'two', 't'), false, label);
    assert.equal(ok(p, user('b'), 'one', 't'), false, label);
    assert.deepEqual(p.limitsFor(user('a')), { sshRules: false, rateLimit: true }, label);
    assert.equal(p.trifecta.mode, 'monitor', label);
    assert.equal(p.ssh.multiLineCommands, true, label);
  };
  same(first, 'good');

  writeFileSync(POLICY, '{ "users": { "a": { "allow": ["*"] ');
  same(await currentPolicy(), 'half saved');
  const broken = policyFileState();
  assert.equal(broken.ok, false);
  assert.equal(broken.using, 'last-good');
  assert.match(broken.error, /JSON/);
  assert.ok(!Number.isNaN(Date.parse(broken.since)));

  writeFileSync(POLICY, JSON.stringify({ users: { a: { allow: ['*'], sshRules: 'off' } } }));
  same(await currentPolicy(), 'unknown key in users');
  assert.match(policyFileState().error, /users\.a: unknown key "sshRules"/);
  assert.equal(policyFileState().since, broken.since, 'still broken since the first mistake');

  writeFileSync(POLICY, JSON.stringify({ users: { a: { allow: ['*'] } } }));
  const fixed = await currentPolicy();
  assert.equal(ok(fixed, user('a'), 'two', 't'), true, 'the fix applies on the next look');
  assert.deepEqual(fixed.limitsFor(user('a')), { sshRules: true, rateLimit: true });
  assert.deepEqual(policyFileState(), { ok: true });
  rmSync(POLICY);
  await currentPolicy();
});

const okB = (p, identity, backend) => p.decideBackend({ identity, backend }).allowed;

await test('broken with no earlier version: every call is refused; a fix unblocks without a restart', async () => {
  rmSync(POLICY, { force: true });
  await currentPolicy();
  writeFileSync(POLICY, JSON.stringify({ users: { a: { allow: ['one/*'] } } }));
  await currentPolicy();
  rmSync(POLICY);
  await currentPolicy(); // the deletion is seen
  await new Promise(r => setTimeout(r, 5200)); // and the file stays away: no earlier version any more
  await currentPolicy();
  writeFileSync(POLICY, '{ not json');
  const p = await currentPolicy();
  assert.equal(ok(p, user('a'), 'one', 't'), false, 'not answered with the version from before the deletion');
  assert.equal(p.decide({ identity: user('a'), backend: 'one', tool: 't' }).rule, 'invalid-policy');
  assert.equal(policyFileState().using, 'nothing');
  assert.deepEqual(p.limitsFor(user('a')), { sshRules: true, rateLimit: true });
  // Resources and prompts too: nobody gets a backend.
  assert.equal(okB(p, user('a'), 'x'), false);
  assert.equal(p.decideBackend({ identity: user('a'), backend: 'x' }).rule, 'invalid-policy');
  writeFileSync(POLICY, JSON.stringify({ users: { a: { allow: ['one/*'] } } }));
  assert.equal(ok(await currentPolicy(), user('a'), 'one', 't'), true);
  assert.deepEqual(policyFileState(), { ok: true });
  rmSync(POLICY);
  await currentPolicy();
});

await test('an editor that deletes the file and then writes it: the last good version stays in force meanwhile', async () => {
  writeFileSync(POLICY, JSON.stringify({ default: { allow: [] }, users: { a: { allow: ['one/*'] } } }));
  assert.equal(ok(await currentPolicy(), user('a'), 'one', 't'), true);
  rmSync(POLICY);
  assert.equal(await currentPolicy(), NO_POLICY, 'while it is missing: no policy, as before');
  writeFileSync(POLICY, '{ "default": '); // caught half-written
  const p = await currentPolicy();
  assert.equal(ok(p, user('a'), 'one', 't'), true, 'not blocked: the version from before the save');
  assert.equal(ok(p, user('a'), 'two', 't'), false);
  assert.equal(policyFileState().using, 'last-good');
  writeFileSync(POLICY, JSON.stringify({ default: { allow: [] }, users: { a: { allow: ['two/*'] } } }));
  assert.equal(ok(await currentPolicy(), user('a'), 'two', 't'), true, 'the finished save applies');
  assert.deepEqual(policyFileState(), { ok: true });
  rmSync(POLICY);
  await currentPolicy();
});

// --- backend-level decisions: resources, resource templates and prompts ----

// An invalid policy with nothing to fall back on allows nobody a backend: checked
// in "broken with no earlier version" above, where that state is reached.
await test('decideBackend: no policy allows everyone', async () => {
  for (const id of [user('a'), STATIC, UNKNOWN, ANON]) assert.equal(okB(NO_POLICY, id, 'x'), true);
});

await test('decideBackend: whole-backend allow grants, whole-backend deny hides', () => {
  const p = compilePolicy({
    default: { allow: ['*'] },
    users: {
      alice: { allow: ['forgejo/*'] },
      bob: { allow: ['*'], deny: ['billing/*'] },
      glob: { allow: ['web*/**'] },
    },
  });
  assert.equal(okB(p, user('alice'), 'forgejo'), true);
  assert.equal(okB(p, user('alice'), 'billing'), false);
  assert.equal(p.decideBackend({ identity: user('alice'), backend: 'billing' }).reason, 'no whole-backend allow');
  assert.equal(okB(p, user('bob'), 'forgejo'), true);
  assert.equal(okB(p, user('bob'), 'billing'), false);
  assert.equal(p.decideBackend({ identity: user('bob'), backend: 'billing' }).reason, 'matched whole-backend deny');
  assert.equal(okB(p, user('glob'), 'web01'), true, '"**" is still whole-backend');
  assert.equal(okB(p, user('glob'), 'db01'), false);
  assert.equal(okB(p, user('carol'), 'anything'), true, 'default "*" covers every backend');
  assert.equal(p.decideBackend({ identity: user('carol'), backend: 'x' }).rule, 'default');
});

await test('decideBackend: tool-level patterns neither grant nor take away a backend', () => {
  const p = compilePolicy({
    roles: { reader: { allow: ['*/read-command', '*/list-*'] } },
    users: {
      tooly: { role: 'reader' },
      partial: { allow: ['*'], deny: ['alpha/run-command', '*-command/*x'] },
    },
  });
  assert.equal(okB(p, user('tooly'), 'alpha'), false);
  assert.equal(ok(p, user('tooly'), 'alpha', 'read-command'), true, 'the tool itself is still allowed');
  assert.equal(okB(p, user('partial'), 'alpha'), true);
  assert.equal(ok(p, user('partial'), 'alpha', 'run-command'), false);
});

await test('decideBackend: unknown fails closed; static and anonymous follow their rules', () => {
  const p = compilePolicy({ default: { allow: ['open/*'] }, static: { allow: ['*'] } });
  assert.equal(okB(p, UNKNOWN, 'open'), false);
  assert.equal(p.decideBackend({ identity: UNKNOWN, backend: 'open' }).rule, 'unknown-identity');
  assert.equal(okB(p, STATIC, 'secret'), true);
  assert.equal(okB(p, ANON, 'open'), true);
  assert.equal(okB(p, ANON, 'secret'), false);
});

rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed`);
