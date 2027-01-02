// The `people` section of tool_policy.json (src/people.ts): limits that can be
// lifted for one person.
//
// Needs the build (npm run build), then:  node --test test/people.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

const { compilePolicy, NO_POLICY } = await import('../build/policy.js');
const { ALL_LIMITS, compilePeople } = await import('../build/people.js');

const user = (username) => ({ kind: 'user', username, source: 'users.json' });
const shared = { kind: 'static', username: 'static', source: 'env' };

test('ALL_LIMITS: every limit applies', () => {
  assert.deepEqual(ALL_LIMITS, { sshRules: true, rateLimit: true });
  assert.ok(Object.isFrozen(ALL_LIMITS));
});

test('limitsFor: named people, the shared key, everyone else', () => {
  const p = compilePolicy({ people: { alice: { sshRules: 'off' }, static: { rateLimit: 'off' } } });
  assert.deepEqual(p.limitsFor(user('alice')), { sshRules: false, rateLimit: true });
  assert.deepEqual(p.limitsFor(user('bob')), ALL_LIMITS);
  assert.deepEqual(p.limitsFor(shared), { sshRules: true, rateLimit: false });
  assert.deepEqual(p.limitsFor(user('static')), ALL_LIMITS, 'an account named static gets nothing from the shared entry');
  assert.deepEqual(p.limitsFor({ kind: 'unknown', username: 'alice', source: 'none' }), ALL_LIMITS);
  assert.deepEqual(p.limitsFor({ kind: 'anonymous', username: 'alice', source: 'none' }), ALL_LIMITS);
  assert.deepEqual(p.limitsFor(user('constructor')), ALL_LIMITS);
  assert.deepEqual(p.limitsFor(user('__proto__')), ALL_LIMITS);
  assert.deepEqual(NO_POLICY.limitsFor(user('alice')), ALL_LIMITS);
  assert.deepEqual(compilePolicy({}).limitsFor(user('alice')), ALL_LIMITS);
});

test('limitsFor: "on" and a missing key both mean the limit applies', () => {
  const p = compilePolicy({ people: { alice: { sshRules: 'on', rateLimit: 'off' }, bob: {} } });
  assert.deepEqual(p.limitsFor(user('alice')), { sshRules: true, rateLimit: false });
  assert.deepEqual(p.limitsFor(user('bob')), ALL_LIMITS);
});

test('compilePolicy: a mistake in people makes the file invalid', () => {
  assert.throws(() => compilePolicy({ people: [] }), /people: must be an object/);
  assert.throws(() => compilePolicy({ people: null }), /people: must be an object/);
  assert.throws(() => compilePolicy({ people: { alice: 'off' } }), /people\.alice: must be an object/);
  assert.throws(() => compilePolicy({ people: { alice: { ssh: 'off' } } }), /people\.alice: unknown key "ssh"/);
  assert.throws(() => compilePolicy({ people: { alice: { sshRules: false } } }), /people\.alice\.sshRules: must be "on" or "off"/);
  assert.throws(() => compilePolicy({ people: { alice: { rateLimit: 'OFF' } } }), /people\.alice\.rateLimit: must be "on" or "off"/);
  assert.throws(() => compilePolicy({ people: { '*': { sshRules: 'off' } } }), /people: "\*" is not a person/);
  assert.throws(() => compilePolicy({ people: { '': { sshRules: 'off' } } }), /people: "" is not a person/);
});

test('a people entry says nothing about tools: everyone keeps what they had', () => {
  const p = compilePolicy({ people: { alice: { sshRules: 'off' }, static: { rateLimit: 'off' } } });
  assert.equal(p.decide({ identity: user('bob'), backend: 'x', tool: 'y' }).allowed, true);
  assert.equal(p.decide({ identity: user('alice'), backend: 'x', tool: 'y' }).allowed, true);
  const narrow = compilePolicy({ default: { allow: [] }, people: { alice: { sshRules: 'off' } } });
  assert.equal(narrow.decide({ identity: user('alice'), backend: 'x', tool: 'y' }).allowed, false, 'an exemption grants no tool');
});

test('compilePeople on its own', () => {
  const f = compilePeople(undefined);
  assert.deepEqual(f(user('alice')), ALL_LIMITS);
  const g = compilePeople({ alice: { rateLimit: 'off' } });
  assert.deepEqual(g(user('alice')), { sshRules: true, rateLimit: false });
  assert.ok(Object.isFrozen(g(user('alice'))));
});
