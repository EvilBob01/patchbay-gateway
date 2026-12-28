// The admin SSE event `ssh_rule_blocked` {host, ruleId, source}
// (src/sshRuleBlocked.ts): one per call the bundled ssh-mcp refused because of
// an SSH rule, on the direct and the lazy routes; none for another backend or
// for command output that looks like a refusal; at most 10 per second.
//
// Needs the build and the bundled ssh-mcp build (npm run build), then:
//   node --test test/ssh-rule-blocked-sse.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeBackend, fakeBundled } from './fixtures/gateway.mjs';
import { startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';

process.env.LOGGING = 'error';
const TOKEN = 'ssh-rule-blocked-user-token-0123456789';
const EVENT = 'ssh_rule_blocked';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const SERVERS = {
  web01: fakeBundled(['--name=web01', '--annotated']),
  lazy01: fakeBundled(['--name=lazy01', '--annotated'], { lazy: true }),
  other01: fakeBackend('other01', 'ssh-mcp'), // an ssh-mcp, but not the bundled one
};
const refusal = (id, from = 'group "cluster"') =>
  `POLICY_DENIED: Refused by SSH rule "${id}" (from ${from}): the secret label. The gateway admin can change this rule on the admin page (SSH rules tab) or in ssh_rules.json.`;

let gw, sessionId, stream;
let rpcId = 10;
async function call(name, args) {
  const id = ++rpcId;
  const res = await fetch(`${gw.base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${TOKEN}`, 'mcp-session-id': sessionId },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  if (text.trimStart().startsWith('{')) return JSON.parse(text);
  return text.split('\n').filter(l => l.startsWith('data: ') && l.trim().length > 5).map(l => JSON.parse(l.slice(6))).find(m => m.id === id);
}
const events = () => stream.frames.filter(f => f.event === EVENT).map(f => JSON.parse(f.data));

/** The events `run` causes. Ends with a marker refusal: frames arrive in order, so once it is here nothing is missing. */
let markers = 0;
async function eventsOf(run) {
  const before = events().length;
  await run();
  const ruleId = `marker-${++markers}`;
  await call('web01__run-command', { command: `fail:${refusal(ruleId)}` });
  for (let i = 0; i < 100 && !events().some(e => e.ruleId === ruleId); i++) await sleep(50);
  const got = events().slice(before);
  assert.equal(got.pop()?.ruleId, ruleId, 'the marker arrived, last');
  return got;
}

test.before(async () => {
  gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD, MCP_RATE_LIMIT_TOOL_CALL_BURST: '1000' }, {
    prefix: 'ssh-rule-blocked-',
    mcpServers: SERVERS,
    files: { 'config/users.json': [{ username: 'bot', token: TOKEN }] },
  });
  assert.equal((await gw.login()).status, 200);
  const init = await gw.mcpInitialize({ authorization: `Bearer ${TOKEN}` });
  assert.equal(init.status, 200);
  sessionId = init.sessionId;
  stream = await gw.openStream('/admin/sse/updates');
  await stream.waitFor('connected');
});
test.after(async () => { await stream?.close(); await gw?.stop(); });
// Keep one test's events out of the next one's 10-per-second window.
test.beforeEach(() => sleep(1100));

test('a refused call on a bundled backend emits ssh_rule_blocked once; a non-bundled ssh-mcp refusal emits nothing', async () => {
  let r;
  const got = await eventsOf(async () => { r = await call('web01__run-command', { command: `fail:${refusal('no-reboot')}` }); });
  assert.deepEqual(got, [{ host: 'web01', ruleId: 'no-reboot', source: 'group "cluster"' }], 'exactly these three fields');
  assert.equal(r.result.isError, true);
  assert.equal(r.result.content[0].text, refusal('no-reboot'), 'the caller still gets the refusal unchanged');

  assert.deepEqual(await eventsOf(async () => {
    const o = await call('other01__run-command', { command: `fail:${refusal('no-reboot')}` });
    assert.equal(o.result.content[0].text, refusal('no-reboot'));
  }), []);
});

test('the lazy routes call_write and call_read emit once each, with the real backend as host', async () => {
  assert.deepEqual(await eventsOf(async () => {
    const w = await call('patchbay__call_write', { tool: 'lazy01/run-command', arguments: { command: `fail:${refusal('via-write', 'the default list')}` } });
    assert.equal(w.result?.isError, true, JSON.stringify(w));
    const r = await call('patchbay__call_read', { tool: 'lazy01/read-command', arguments: { command: `fail:${refusal('via-read', 'host "lazy01"')}` } });
    assert.equal(r.result?.isError, true, JSON.stringify(r));
  }), [
    { host: 'lazy01', ruleId: 'via-write', source: 'the default list' },
    { host: 'lazy01', ruleId: 'via-read', source: 'host "lazy01"' },
  ]);
});

test('a refusal thrown as an error emits once; thrown by another backend, or by the gateway, nothing', async () => {
  assert.deepEqual(await eventsOf(async () => {
    const r = await call('web01__run-command', { command: `throw:${refusal('thrown')}` });
    assert.ok(r.error?.message.includes(refusal('thrown')), JSON.stringify(r));
    assert.ok((await call('other01__run-command', { command: `throw:${refusal('thrown')}` })).error);
    assert.ok((await call(refusal('thrown'), {})).error, 'an unknown tool named like a refusal');
  }), [{ host: 'web01', ruleId: 'thrown', source: 'group "cluster"' }]);
});

test('a refusal thrown with a retried code on a read tool emits once, not once per attempt', async () => {
  assert.deepEqual(await eventsOf(async () => {
    const r = await call('web01__read-command', { command: `throw:-32001:${refusal('retried')}` });
    assert.match(r.error?.message ?? JSON.stringify(r), /after 2 retries/, 'it was sent 3 times');
  }), [{ host: 'web01', ruleId: 'retried', source: 'group "cluster"' }]);
});

test('a refusal by the fixed protection of the gateway files emits an event', async () => {
  const text = 'POLICY_DENIED: Refused by SSH rule "patchbay-protected-paths" (from the fixed gateway protection): '
    + "writing to the gateway's own config, state or install folder (/var/lib/patchbay). This rule cannot be switched off.";
  assert.deepEqual(await eventsOf(async () => {
    const r = await call('web01__run-command', { command: `fail:${text}` });
    assert.equal(r.result.content[0].text, text);
  }), [{ host: 'web01', ruleId: 'patchbay-protected-paths', source: 'the fixed gateway protection' }]);
});

test('command output that contains the refusal text emits nothing', async () => {
  assert.deepEqual(await eventsOf(async () => {
    const r = await call('web01__run-command', { command: `fail:${refusal('no-reboot')}\n\n[exit 1]` });
    assert.equal(r.result.isError, true);
    assert.equal(r.result.content[0].text, `${refusal('no-reboot')}\n\n[exit 1]`);
    await call('web01__run-command', { command: refusal('no-reboot') }); // echoed, not an error
  }), []);
});

// --- The emitter alone, in this process ---

const tick = () => new Promise(r => setImmediate(r));
const conf = SERVERS.web01;
const refused = (id) => ({ isError: true, content: [{ type: 'text', text: refusal(id) }] });

test('at most 10 events in any second, the rest dropped', async (t) => {
  const E = await import('../build/sshRuleBlocked.js');
  let now = 1_000_000;
  t.mock.method(performance, 'now', () => now);
  const seen = [];
  const off = E.onSshRuleBlocked(e => seen.push(e.ruleId));
  const burst = async (label, n) => { for (let i = 0; i < n; i++) E.reportIfRuleRefusal(`h${i}`, conf, refused(`${label}-${i}`)); await tick(); };
  try {
    await burst('a', 4);
    now += 900;
    await burst('b', 30);
    assert.deepEqual(seen, [0, 1, 2, 3].map(i => `a-${i}`).concat([0, 1, 2, 3, 4, 5].map(i => `b-${i}`)), 'all hosts share one limit');
    now += 100; // the first 4 are now a second old
    await burst('c', 30);
    assert.equal(seen.length, 14, 'a sliding second, not a fixed one');
    now += 5000;
    await burst('d', 1);
    assert.equal(seen.at(-1), 'd-0', 'dropped events are not sent later');
    assert.equal(seen.length, 15);
  } finally { off(); }
});

test('a failing listener does not reach the caller or the other listeners, and is not waited for', async (t) => {
  const E = await import('../build/sshRuleBlocked.js');
  t.mock.method(performance, 'now', () => 9_000_000);
  const seen = [];
  const offs = [
    E.onSshRuleBlocked(() => { throw new Error('listener failed'); }),
    E.onSshRuleBlocked(async () => { throw new Error('async listener failed'); }),
    E.onSshRuleBlocked(() => new Promise(() => {})),
    E.onSshRuleBlocked(e => seen.push(e)),
  ];
  try {
    assert.equal(E.reportIfRuleRefusal('web01', conf, refused('x')), true);
    assert.deepEqual(seen, [], 'listeners run after the call path has moved on');
    await tick();
    assert.deepEqual(seen, [{ host: 'web01', ruleId: 'x', source: 'group "cluster"' }]);
    await tick(); // an unhandled rejection would fail this test
  } finally { for (const off of offs) off(); }
  E.reportIfRuleRefusal('web01', conf, refused('y'));
  await tick();
  assert.equal(seen.length, 1, 'removed listeners are not called');
});
