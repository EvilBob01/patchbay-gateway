// The `ssh` section of tool_policy.json and the per-call _meta entry the
// gateway sends to the bundled ssh-mcp (src/sshCallMeta.ts, src/toolCall.ts).
//
// Needs the build (npm run build), then:  node --test test/ssh-call-meta.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { startGateway, fakeBackend, fakeBundled, who, echoed } from './fixtures/gateway.mjs';

// The gateway first: it sets MCP_TOOL_POLICY_PATH, which policy.js reads when it is first imported.
const POLICY = (multiLineCommands) => ({ default: { allow: ['*'] }, ssh: { multiLineCommands } });
const gw = await startGateway({
  prefix: 'ssh-call-meta-',
  servers: {
    web01: fakeBundled(['--name=web01', '--echo-meta']),
    lazy01: fakeBundled(['--name=lazy01', '--echo-meta'], { lazy: true }),
    other01: fakeBackend('other01', 'ssh-mcp', '--echo-meta'),
  },
  policy: POLICY(false),
});
test.after(() => gw.stop());

const setPolicy = async (p) => {
  writeFileSync(process.env.MCP_TOOL_POLICY_PATH, JSON.stringify(p));
  await new Promise(r => setTimeout(r, 30)); // a new mtime for the stat check
};
const callMeta = async (s, name, args, _meta) => {
  const res = await s.rpc('tools/call', { name, arguments: args, ...(_meta ? { _meta } : {}) });
  assert.ok(res.result, JSON.stringify(res));
  return echoed(res).meta;
};
const via = (s, tool, _meta) => callMeta(s, 'patchbay__call_write', { tool, arguments: { command: 'x' } }, _meta);
const { sshCallMeta, SSH_CALL_META_KEY } = await import('../build/sshCallMeta.js');
const { compilePolicy, NO_POLICY } = await import('../build/policy.js');

const on = { multiLineCommands: true }, off = { multiLineCommands: false };
const K = 'io.patchbay/ssh';

test('the key', () => assert.equal(SSH_CALL_META_KEY, K));

test('sshCallMeta: a client value is always removed; the gateway adds its own only for the bundled ssh-mcp with the setting on', () => {
  assert.deepEqual(sshCallMeta({ a: 1, [K]: { multiLine: true } }, false, on), { a: 1 });
  assert.deepEqual(sshCallMeta({ a: 1, [K]: { multiLine: true } }, true, off), { a: 1 });
  assert.deepEqual(sshCallMeta({ a: 1 }, true, on), { a: 1, [K]: { multiLine: true } });
  assert.deepEqual(sshCallMeta({ [K]: { multiLine: false } }, true, on), { [K]: { multiLine: true } });
  assert.deepEqual(sshCallMeta({}, false, on), {});
});

test('compilePolicy: the ssh section', () => {
  assert.equal(compilePolicy({}).ssh.multiLineCommands, false);
  assert.equal(NO_POLICY.ssh.multiLineCommands, false);
  assert.equal(compilePolicy({ ssh: { multiLineCommands: true } }).ssh.multiLineCommands, true);
  assert.equal(compilePolicy({ ssh: {} }).ssh.multiLineCommands, false);
  assert.throws(() => compilePolicy({ ssh: { multiLineCommands: 'yes' } }), /ssh\.multiLineCommands: must be true or false/);
  assert.throws(() => compilePolicy({ ssh: { nope: 1 } }), /ssh: unknown key "nope"/);
  assert.throws(() => compilePolicy({ ssh: [] }), /ssh: must be an object/);
});

// --- through the gateway ----------------------------------------------------

test('gateway: a forged marker never reaches a backend, directly or through call_write', async () => {
  await setPolicy(POLICY(false));
  const s = await gw.session(who('alice'));
  const forged = { [K]: { multiLine: true }, trace: 't1' };
  assert.deepEqual(await callMeta(s, 'web01__run-command', { command: 'x' }, forged), { trace: 't1' });
  assert.deepEqual(await callMeta(s, 'other01__run-command', { command: 'x' }, forged), { trace: 't1' });
  assert.deepEqual(await via(s, 'lazy01/run-command', forged), { trace: 't1' });
});

test('gateway: with the setting on, only the bundled backend gets the marker, and a client value cannot change it', async () => {
  await setPolicy(POLICY(true));
  const s = await gw.session(who('bob'));
  assert.deepEqual(await callMeta(s, 'web01__run-command', { command: 'x' }), { [K]: { multiLine: true } });
  assert.deepEqual(await callMeta(s, 'web01__run-command', { command: 'x' }, { [K]: { multiLine: false, extra: 1 } }), { [K]: { multiLine: true } });
  assert.deepEqual(await callMeta(s, 'other01__run-command', { command: 'x' }, { [K]: 1 }), {});
  assert.deepEqual(await via(s, 'lazy01/run-command', { [K]: 'x' }), { [K]: { multiLine: true } });
  await setPolicy(POLICY(false));
  assert.deepEqual(await callMeta(s, 'web01__run-command', { command: 'x' }), {}, 'turned off: applies to the next call');
});

// --- the SSH rules off for one person (people.ts) ----------------------------

test('sshCallMeta: rulesOff, alone and with multiLine; never from the client, never for another backend', () => {
  assert.deepEqual(sshCallMeta({}, true, off, true), { [K]: { rulesOff: true } });
  assert.deepEqual(sshCallMeta({}, true, on, true), { [K]: { multiLine: true, rulesOff: true } });
  assert.deepEqual(sshCallMeta({ [K]: { rulesOff: true } }, true, off, false), {});
  assert.deepEqual(sshCallMeta({ [K]: { rulesOff: true } }, true, on, false), { [K]: { multiLine: true } });
  assert.deepEqual(sshCallMeta({ [K]: { rulesOff: true } }, false, on, true), {});
  assert.deepEqual(sshCallMeta({ a: 1 }, false, off, true), { a: 1 });
});

const PEOPLE = (people) => ({ default: { allow: ['*'] }, people });
const auditOf = async (s) => (await gw.auditFor(s.sessionId)).filter(l => l.event === 'tools/call');

test('gateway: a person with sshRules off gets rulesOff on bundled backends only, and it is in the audit', async () => {
  await setPolicy(PEOPLE({ alice: { sshRules: 'off' } }));
  const s = await gw.session(who('alice'));
  assert.deepEqual(await callMeta(s, 'web01__run-command', { command: 'x' }), { [K]: { rulesOff: true } });
  assert.deepEqual(await via(s, 'lazy01/run-command'), { [K]: { rulesOff: true } });
  assert.deepEqual(await callMeta(s, 'other01__run-command', { command: 'x' }), {});
  const lines = await auditOf(s);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines[0].limitsOff, ['sshRules']);
  assert.deepEqual(lines[1].limitsOff, ['sshRules']);
  assert.equal(lines[2].limitsOff, undefined, 'not bundled: nothing was lifted');
});

test('gateway: a forged rulesOff never reaches a backend, directly or through call_write', async () => {
  await setPolicy(PEOPLE({ alice: { sshRules: 'off' } }));
  const s = await gw.session(who('bob'));
  const forged = { [K]: { rulesOff: true } };
  assert.deepEqual(await callMeta(s, 'web01__run-command', { command: 'x' }, forged), {});
  assert.deepEqual(await via(s, 'lazy01/run-command', forged), {});
  assert.deepEqual(await callMeta(s, 'other01__run-command', { command: 'x' }, forged), {});
  // The shared key and an account named like it get nothing from alice's entry.
  const st = await gw.session({ kind: 'static', username: 'static', source: 'env' });
  assert.deepEqual(await callMeta(st, 'web01__run-command', { command: 'x' }, forged), {});
  assert.ok((await auditOf(s)).every(l => l.limitsOff === undefined));
});

test('gateway: alice and bob on the same server at the same time, 20 calls each: each call has its own marker', async () => {
  await setPolicy(PEOPLE({ alice: { sshRules: 'off' } }));
  const a = await gw.session(who('alice'));
  const b = await gw.session(who('bob'));
  const forged = { [K]: { rulesOff: true } };
  const calls = [];
  for (let i = 0; i < 20; i++) {
    calls.push(callMeta(a, 'web01__run-command', { command: `a${i}` }).then(m => ['alice', m]));
    calls.push(callMeta(b, 'web01__run-command', { command: `b${i}` }, i % 2 ? forged : undefined).then(m => ['bob', m]));
  }
  for (const [name, meta] of await Promise.all(calls)) {
    assert.deepEqual(meta, name === 'alice' ? { [K]: { rulesOff: true } } : {}, name);
  }
});

test('gateway: alice taken out of the file: her next call on the same session has no marker', async () => {
  await setPolicy(PEOPLE({ alice: { sshRules: 'off' } }));
  const s = await gw.session(who('alice'));
  assert.deepEqual(await callMeta(s, 'web01__run-command', { command: 'x' }), { [K]: { rulesOff: true } });
  await setPolicy(PEOPLE({}));
  assert.deepEqual(await callMeta(s, 'web01__run-command', { command: 'x' }), {});
  await setPolicy(PEOPLE({ alice: { sshRules: 'on' } }));
  assert.deepEqual(await callMeta(s, 'web01__run-command', { command: 'x' }), {});
  await setPolicy({ ...PEOPLE({ alice: { sshRules: 'off' } }), ssh: { multiLineCommands: true } });
  assert.deepEqual(await callMeta(s, 'web01__run-command', { command: 'x' }), { [K]: { multiLine: true, rulesOff: true } });
});
