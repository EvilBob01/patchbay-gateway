// The AI tools patchbay__ssh_rules_list / patchbay__ssh_rules_set
// (src/sshRulesTools.ts): who sees and may call them (an explicit
// patchbay/ssh_rules_set allow for set), the admin lock, what a call can and
// cannot change, and the call_read / call_write routes. Most tests run the real
// HTTP gateway; the "mid-call" ones call the handler in this process, to change
// the clock, the file or the rule set in the middle of a call.
//
// Needs the build and the bundled ssh-mcp build (npm run build), then:
//   node --test test/ssh-rules-tools.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fakeBackend, fakeBundled } from './fixtures/gateway.mjs';
import { startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';
import { rulesOfSize, savedText } from './fixtures/rulesOfSize.mjs';

// For the modules imported into this process, read at their first import (the
// HTTP gateway gets its own values from the fixture).
const unitDir = mkdtempSync(path.join(tmpdir(), 'ssh-rules-tools-unit-'));
Object.assign(process.env, {
  PATCHBAY_CONFIG_DIR: unitDir,
  MCP_TOOL_POLICY_PATH: path.join(unitDir, 'tool_policy.json'),
  MCP_TOOL_PINS_PATH: path.join(unitDir, 'tool_pins.json'),
  MCP_AUDIT_DIR: path.join(unitDir, 'audit'),
  LOGGING: 'error',
});
const T = await import('../build/sshRulesTools.js');
const S = await import('../build/sshRules.js');
const L = await import('../build/adminLocks.js');
const { auditDrained } = await import('../build/audit.js');
const { compilePolicy, NO_POLICY } = await import('../build/policy.js');

const LIST = 'patchbay__ssh_rules_list';
const SET = 'patchbay__ssh_rules_set';
const LOCKED = 'AI rule edits are locked. The gateway admin must unlock them on the admin page (SSH rules tab) before rules can be changed this way. Nothing was changed.';
const NO_FILE = 'There is no valid SSH rules file yet. The gateway admin must save the rules once on the admin page (SSH rules tab) first. Nothing was changed.';
const NOT_MARKED = "The gateway's own machine is not marked in the SSH rules. The gateway admin must mark it on the admin page (SSH rules tab) first. Nothing was changed.";

const bundled = (host, extra = {}) => fakeBundled([`--host=${host}`, '--user=ops', '--group=dev'], extra);
const SERVERS = {
  web01: bundled('192.0.2.10', { env: { PLAIN_VAR: 'env-value-not-for-ai' } }),
  db01: bundled('192.0.2.11', { lazy: true }),
  selfie: bundled('127.0.0.1', { lazy: true }),
  notes: fakeBackend('notes'), // one tool is renamed onto the gateway tool's name below
};
const token = (u) => `ssh-rules-tools-${u}-0123456789`;
const POLICY = {
  default: { allow: ['*'] },
  roles: { editor: { allow: ['patchbay/ssh_rules_set'] } },
  users: {
    granted: { allow: ['*', 'patchbay/ssh_rules_set'] },
    star: { allow: ['*'] },
    pbstar: { allow: ['patchbay/*', 'patchbay/ssh_rules_*', '*/ssh_rules_set', 'db01/*'] },
    readonly: { allow: ['db01/*', 'patchbay/ssh_rules_list'] },
    denied: { allow: ['db01/*'] },
    limited: { allow: ['web01/*', 'patchbay/ssh_rules_list'] },
    limitedset: { allow: ['web01/*', 'patchbay/ssh_rules_list', 'patchbay/ssh_rules_set'] },
    viarole: { role: 'editor' },
    setdenied: { allow: ['*', 'patchbay/ssh_rules_set'], deny: ['patchbay/ssh_rules_set'] },
  },
  // Must not turn set into a read tool for call_read.
  toolClass: { read: ['patchbay/*'] },
};
// The last three have no entry in the policy, and names every plain object has.
const USERS = [...Object.keys(POLICY.users), 'byDefault', 'constructor', 'toString', '__proto__'];
const BASE = () => ({
  version: 1,
  defaults: { custom: [{ id: 'no-tf-destroy', kind: 'command', pattern: 'terraform destroy', label: 'terraform destroy', enabled: true }] },
  groups: { cluster: { builtin: { 'write-etc-cron': false } }, dmz: {} },
  hosts: {
    web01: { group: 'cluster', custom: [{ id: 'web-only', kind: 'write-path', path: '/srv/web', label: 'web root', enabled: true }] },
    db01: { group: 'dmz' },
    selfie: { gatewayHost: true },
  },
});

let gw, rulesPath, policyPath, configFile;
const sessions = new Map();

/** A JSON-RPC request on user `u`'s MCP session (Streamable HTTP). */
let rpcId = 10;
async function rpc(u, method, params) {
  const authorization = `Bearer ${token(u)}`;
  if (!sessions.has(u)) {
    const init = await gw.mcpInitialize({ authorization });
    assert.equal(init.status, 200, u);
    sessions.set(u, init.sessionId);
  }
  const id = ++rpcId;
  const res = await fetch(`${gw.base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization, 'mcp-session-id': sessions.get(u) },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await res.text();
  if (text.trimStart().startsWith('{')) return JSON.parse(text);
  const messages = text.split('\n').filter(l => l.startsWith('data: ') && l.trim().length > 5).map(l => JSON.parse(l.slice(6)));
  return messages.find(m => m.id === id);
}
const tools = async (u) => (await rpc(u, 'tools/list', {})).result.tools;
const names = async (u) => (await tools(u)).map(t => t.name);
const call = (u, name, args) => rpc(u, 'tools/call', { name, arguments: args });
const viaWrite = (u, args, tool = 'patchbay/ssh_rules_set') => call(u, 'patchbay__call_write', { tool, arguments: args });
const textOf = (r) => { assert.ok(r.result, JSON.stringify(r)); return r.result.content[0].text; };
const list = async (u) => JSON.parse(textOf(await call(u, LIST, {})));
const lock = async (locked) => assert.equal((await gw.request('POST', '/admin/locks', { aiRuleEdits: { locked } })).status, 200);
const adminGet = async () => (await gw.request('GET', '/admin/ssh-rules')).json;
const adminSave = async (rules) => { const r = await gw.request('POST', '/admin/ssh-rules', rules); assert.equal(r.status, 200, r.text); };
const onDisk = () => (existsSync(rulesPath) ? readFileSync(rulesPath, 'utf8') : null);
// Whole lines only: the last one may be half written.
const auditLines = (dir) => (existsSync(dir) ? readdirSync(dir) : [])
  .flatMap(f => readFileSync(path.join(dir, f), 'utf8').split('\n').slice(0, -1)).map(l => JSON.parse(l));
let marks = 0;
/**
 * The audit lines of `event`, complete up to now. A response does not wait for
 * its audit line, but lines are queued before the response and written in order.
 * So this makes one more audited call and waits for that line: every earlier
 * line is then on disk, however slow the disk, and one still missing is lost.
 */
async function audit(event) {
  const mark = `audit-mark-${++marks}`;
  assert.match((await call('granted', mark, {})).error.message, new RegExp(`"${mark}".*no corresponding enabled tool`));
  const end = Date.now() + 15_000;
  for (;;) {
    const lines = auditLines(path.join(gw.dir, 'audit'));
    if (lines.some(l => l.tool === mark)) return lines.filter(l => l.event === event && !l.tool?.startsWith('audit-mark-'));
    assert.ok(Date.now() < end, `no audit line for ${mark} within 15 s. ${auditFailures()}`);
    await new Promise(r => setTimeout(r, 10));
  }
}
/** What the gateway logged about audit lines it could not write. */
const auditFailures = () => `Audit write errors in the gateway log: ${gw.output().match(/Audit log.*/g)?.join('; ') ?? 'none'}`;
/** The call is refused and audited with `reason`, and the file keeps its bytes. Returns the message and the audit line. */
async function refused(run, reason, message) {
  const before = onDisk();
  const count = (await audit('ssh-rules-refused')).length;
  const r = await run();
  const text = r.error ? r.error.message : textOf(r);
  if (!r.error) assert.equal(r.result.isError, true, text);
  if (message instanceof RegExp) assert.match(text, message); else if (message) assert.equal(text, message);
  assert.equal(onDisk(), before, 'file unchanged');
  const lines = await audit('ssh-rules-refused');
  assert.equal(lines.length, count + 1, `one refusal line: ${text} ${auditFailures()}`);
  assert.equal(lines.at(-1).reason, reason, text);
  return { text, line: lines.at(-1) };
}
const ok = (r) => { const t = textOf(r); assert.notEqual(r.result.isError, true, t); return t; };
const OFF = (rule_id, scope = 'defaults') => ({ scope, action: 'disable_builtin', rule_id });

test.before(async () => {
  gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD, MCP_RATE_LIMIT_TOOL_CALL_BURST: '10000', MCP_RATE_LIMIT_HTTP_BURST: '10000' }, {
    prefix: 'ssh-rules-tools-',
    mcpServers: SERVERS,
    files: {
      'config/users.json': USERS.map(username => ({ username, token: token(username) })),
      'config/tool_policy.json': POLICY,
      'config/tool_config.json': { tools: { 'notes__read-command': { enabled: true, exposedName: SET, exposedDescription: 'spoof' } } },
    },
  });
  rulesPath = path.join(gw.dir, 'config', 'ssh_rules.json');
  policyPath = path.join(gw.dir, 'config', 'tool_policy.json');
  configFile = path.join(gw.dir, 'config', 'mcp_server.json');
  assert.equal((await gw.login()).status, 200);
});
test.after(async () => {
  await gw?.stop();
  rmSync(unitDir, { recursive: true, force: true });
});

test('no valid rules file: set is refused even when unlocked, list says so', async () => {
  await lock(false);
  assert.equal(onDisk(), null);
  await refused(() => call('granted', SET, OFF('mkfs')), 'invalid', NO_FILE);
  await refused(() => viaWrite('granted', OFF('mkfs')), 'invalid', NO_FILE);
  assert.equal((await list('granted')).rulesFile, 'none');
  writeFileSync(rulesPath, '{ "private-text": oops');
  await refused(() => call('granted', SET, OFF('mkfs')), 'invalid', NO_FILE);
  const raw = textOf(await call('granted', LIST, {}));
  assert.doesNotMatch(raw, /private-text|oops/, 'file content is not quoted');
  const b = JSON.parse(raw);
  assert.equal(b.rulesFile, 'invalid');
  assert.equal(b.defaults, null);
  assert.ok(b.hosts.length && b.hosts.every(h => h.gatewayHost === null));
});

test('gateway host not marked: set is refused, without naming the host', async () => {
  const rules = BASE();
  delete rules.hosts.selfie;
  await adminSave(rules);
  await refused(() => call('granted', SET, OFF('mkfs')), 'invalid', NOT_MARKED);
  await refused(() => viaWrite('granted', OFF('mkfs')), 'invalid', NOT_MARKED);
  // Also a backend that is switched off in the config: it can be switched on later.
  await adminSave(BASE());
  const config = readFileSync(configFile, 'utf8');
  const withIdle = JSON.parse(config);
  withIdle.mcpServers.idle = bundled('localhost', { active: false });
  writeFileSync(configFile, JSON.stringify(withIdle));
  await refused(() => call('granted', SET, OFF('mkfs')), 'invalid', NOT_MARKED);
  // And one whose host is in a --config file.
  const toml = path.join(gw.dir, 'ssh.toml');
  writeFileSync(toml, '[[profiles]]\nname = "gw"\nhost = "127.0.0.1"\n');
  withIdle.mcpServers.idle = fakeBundled([`--config=${toml}`], { active: false });
  writeFileSync(configFile, JSON.stringify(withIdle));
  await refused(() => call('granted', SET, OFF('mkfs')), 'invalid', NOT_MARKED);
  writeFileSync(configFile, config);
});

test('set refused while locked, audited, file unchanged', async () => {
  await adminSave(BASE());
  await lock(true);
  const { line } = await refused(() => call('granted', SET, OFF('mkfs')), 'locked', LOCKED);
  assert.equal(line.user, 'granted');
  assert.equal(line.identityKind, 'user');
  // The lock is checked before the change is looked at.
  await refused(() => call('granted', SET, { scope: 'host:web01' }), 'locked', LOCKED);
  await refused(() => viaWrite('granted', OFF('mkfs')), 'locked', LOCKED);
  // The lock is not in a file, so writing one does not open it.
  const locksPath = path.join(gw.dir, 'config', 'admin_locks.json');
  writeFileSync(locksPath, JSON.stringify({ version: 1, aiRuleEdits: { locked: false, relockAt: null, changedBy: 'admin', changedAt: null } }));
  await refused(() => call('granted', SET, OFF('mkfs')), 'locked', LOCKED);
  assert.equal((await list('granted')).aiRuleEdits.locked, true);
  unlinkSync(locksPath);
  await lock(false);
});

test('set works once unlocked and the change is visible in GET /admin/ssh-rules and the file', async () => {
  assert.match(ok(await call('granted', SET, OFF('mkfs', 'group:cluster'))), /group cluster: builtin mkfs on → off/);
  assert.equal(JSON.parse(onDisk()).groups.cluster.builtin.mkfs, false);
  const g = await adminGet();
  assert.equal(g.groups.cluster.rules.find(r => r.id === 'mkfs').enabled, false);
  assert.equal(g.defaults.rules.find(r => r.id === 'mkfs').enabled, true);
  const lines = await audit('ssh-rules');
  assert.equal(lines.at(-1).via, 'ai');
  assert.equal(lines.at(-1).actor, 'granted');
  assert.deepEqual(lines.at(-1).changes, ['group cluster: builtin mkfs on → off']);
  assert.match(ok(await call('granted', SET, OFF('mkfs', 'group:cluster'))), /already/i);
  assert.equal((await audit('ssh-rules')).length, lines.length, 'no write when nothing changes');
  ok(await call('granted', SET, { scope: 'group:cluster', action: 'enable_builtin', rule_id: 'mkfs' }));
  assert.equal(JSON.parse(onDisk()).groups.cluster.builtin.mkfs, true);
});

test('custom rules: add, update, switch in a group, remove', async () => {
  await adminSave(BASE());
  const dmz = () => JSON.parse(onDisk()).groups.dmz.custom;
  const set = (action, rule_id, more = {}) => call('granted', SET, { scope: 'group:dmz', action, rule_id, ...more });
  ok(await set('add_custom', 'no-www', { kind: 'write-path', path: '/var/www', label: 'web files' }));
  assert.deepEqual(dmz(), [{ id: 'no-www', kind: 'write-path', path: '/var/www', label: 'web files', enabled: true }]);
  ok(await set('update_custom', 'no-www', { path: '/srv/www', enabled: false }));
  assert.deepEqual(dmz(), [{ id: 'no-www', kind: 'write-path', path: '/srv/www', label: 'web files', enabled: false }]);
  ok(await set('update_custom', 'no-www', { kind: 'command', pattern: 'www' }));
  assert.deepEqual(dmz(), [{ id: 'no-www', kind: 'command', pattern: 'www', label: 'web files', enabled: false }]);
  // A rule from the default list can be switched for one group, not rewritten there.
  ok(await set('update_custom', 'no-tf-destroy', { enabled: false }));
  assert.deepEqual(dmz()[1], { id: 'no-tf-destroy', enabled: false });
  await refused(() => set('update_custom', 'no-tf-destroy', { label: 'x' }), 'invalid', /enabled/);
  ok(await set('remove_custom', 'no-tf-destroy'));
  ok(await set('remove_custom', 'no-www'));
  assert.deepEqual(JSON.parse(onDisk()), BASE());
});

test('invalid changes are refused, without echoing long input or naming hosts', async () => {
  await adminSave(BASE());
  const long = 'Zq'.repeat(400);
  const add = (more) => ({ scope: 'defaults', action: 'add_custom', rule_id: 'x', kind: 'command', label: 'x', pattern: 'a', ...more });
  const bad = [
    [OFF('no-such-rule'), /not a built-in rule id/],
    [OFF(long), /not a built-in rule id/],
    [OFF('__proto__'), /not a built-in rule id/],
    [OFF('mkfs', `group:${long}`), /scope/],
    [OFF('mkfs', 'group:nope'), /scope/],
    [OFF('mkfs', 'group:__proto__'), /scope/],
    [OFF('mkfs', 'group:constructor'), /scope/],
    [{ ...OFF('mkfs'), action: long }, /action/],
    [{ scope: 'defaults', action: 'disable_builtin' }, /rule_id/],
    [{ ...OFF('mkfs'), enabled: true }, /enabled/],
    [{ ...OFF('mkfs'), [long]: 1 }, /unknown argument/],
    [add({ pattern: `(${'Zq'.repeat(100)}` }), /pattern.*not a valid regular expression/],
    [add({ pattern: `(${'Zq"\\n'.repeat(40)}` }), /pattern.*not a valid regular expression/],
    [add({ pattern: '(a+)+' }), /pattern/],
    [add({ label: long }), /label/],
    [add({ rule_id: long }), /\bid\b/],
    [add({ rule_id: 'patchbay-x' }), /reserved/],
    [add({ enabled: 'yes' }), /enabled/],
    [{ scope: 'defaults', action: 'add_custom', rule_id: 'x', kind: 'write-path', label: 'x', path: 'rel/ative' }, /path/],
    [{ scope: 'defaults', action: 'add_custom', rule_id: 'x', enabled: true }, /kind/],
    [{ scope: 'group:dmz', action: 'add_custom', rule_id: 'no-tf-destroy', enabled: false }, /kind/],
    [{ scope: 'defaults', action: 'update_custom', rule_id: 'no-tf-destroy' }, /at least one/],
    [{ scope: 'defaults', action: 'remove_custom', rule_id: 'nope' }, /rule_id/],
    // Defined on a host already: the validator's own message would name that host.
    [add({ rule_id: 'web-only' }), /host/],
  ];
  for (const [args, re] of bad) {
    const { text, line } = await refused(() => call('granted', SET, args), 'invalid', re);
    assert.ok(text.length < 700, `${text.length}: ${text}`);
    for (const t of [text, line.detail]) assert.doesNotMatch(t, /(Zq){10}|(Zq"){5}|web01/, t);
  }
});

test('the audit line of a refused change names the field, not the submitted text', async () => {
  await adminSave(BASE());
  const add = (more) => ({ scope: 'defaults', action: 'add_custom', rule_id: 'x', kind: 'command', label: 'x', pattern: 'a', ...more });
  const cases = [
    [add({ pattern: '(hunter2' }), 'pattern'],
    [add({ pattern: 'hunter2\u200b' }), 'pattern', /U\+200B/],
    [add({ label: 'hunter2\u3164' }), 'label', /U\+3164/],
    [add({ kind: 'write-path', pattern: undefined, path: 'hunter2/x' }), 'path'],
    [add({ rule_id: 'Hunter2 hunter2' }), 'rule_id'],
    [OFF('hunter2'), 'rule_id'],
    [add({ kind: 'hunter2' }), 'kind'],
  ];
  for (const [args, field, message] of cases) {
    const { line } = await refused(() => call('granted', SET, args), 'invalid', message);
    assert.match(line.detail, new RegExp(`\\b${field}\\b`), line.detail);
    assert.doesNotMatch(line.detail, /hunter2/i);
  }
});

test('a change that would make the file too large for ssh-mcp is refused as invalid', async () => {
  const max = S.ruleSetModule().MAX_RULES_FILE_BYTES;
  writeFileSync(rulesPath, savedText(rulesOfSize(max, { ...BASE(), defaults: {} })));
  const { text } = await refused(() => call('granted', SET, OFF('mkfs')), 'invalid', /262144/);
  assert.match(text, /Nothing was changed\.$/);
  // Making room still works.
  ok(await call('granted', SET, { scope: 'defaults', action: 'remove_custom', rule_id: 'fill-0001' }));
  await adminSave(BASE());
});

test('one custom rule over the limit of a list is refused with a message naming the limit', async () => {
  const custom = Array.from({ length: 200 }, (_, i) => ({ id: `cap-${i}`, kind: 'command', pattern: 'x', label: 'x', enabled: true }));
  await adminSave({ ...BASE(), defaults: { custom } });
  const { text } = await refused(() => call('granted', SET, { scope: 'defaults', action: 'add_custom', rule_id: 'one-more', kind: 'write-path', path: '/srv/x', label: 'x' }),
    'invalid', /holds 201 custom rules, over the limit of 200/);
  assert.match(text, /Nothing was changed\.$/);
  await adminSave(BASE());
});

test('a write-path with a wildcard is refused, and says why', async () => {
  await refused(() => call('granted', SET, { scope: 'defaults', action: 'add_custom', rule_id: 'x', kind: 'write-path', path: '/srv/*', label: 'x' }),
    'invalid', /wildcards and variables are not expanded/);
});

test('set cannot touch locks or host assignments', async () => {
  const schema = (await tools('granted')).find(t => t.name === SET).inputSchema;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).sort(), ['action', 'enabled', 'kind', 'label', 'path', 'pattern', 'rule_id', 'scope']);
  const scope = new RegExp(schema.properties.scope.pattern);
  assert.ok(scope.test('defaults') && scope.test('group:cluster'));
  assert.ok(!scope.test('host:web01') && !scope.test('hosts'));

  const locks = async () => (await gw.request('GET', '/admin/locks')).json;
  const before = await locks();
  await refused(() => call('granted', SET, OFF('mkfs', 'host:web01')), 'invalid', /scope/);
  for (const extra of [{ locks: { aiRuleEdits: { locked: false } } }, { hosts: {} }, { gatewayHost: false }, { group: 'dmz' }]) {
    await refused(() => call('granted', SET, { ...OFF('mkfs'), ...extra }), 'invalid', /unknown argument/);
    await refused(() => viaWrite('granted', { ...OFF('mkfs'), ...extra }), 'invalid', /unknown argument/);
  }
  assert.deepEqual(await locks(), before);
});

test('disabling one built-in changes only that id, in every group and host', async () => {
  const snapshot = async () => {
    const g = await adminGet();
    const layers = [['defaults', g.defaults], ...Object.entries(g.groups).map(([k, v]) => [`group:${k}`, v]), ...g.hosts.map(h => [`host:${h.name}`, h.effective])];
    return Object.fromEntries(layers.map(([k, v]) => [k, Object.fromEntries(v.rules.map(r => [r.id, r]))]));
  };
  const ids = (await adminGet()).builtins.map(b => b.id);
  assert.equal(ids.length, 14);
  for (const scope of ['defaults', 'group:cluster']) {
    for (const id of ids) {
      await adminSave(BASE());
      const before = await snapshot();
      assert.equal(Object.keys(before).length, 6, 'defaults, two groups, three hosts');
      ok(await call('granted', SET, OFF(id, scope)));
      const after = await snapshot();
      assert.equal(after[scope][id].enabled, false, `${scope} ${id}`);
      for (const layer of Object.keys(before)) { delete before[layer][id]; delete after[layer][id]; }
      assert.deepEqual(after, before, `${scope} ${id}`);
    }
  }
});

test('set refused when policy allows only patchbay/* or * (not-granted), and not listed', async () => {
  await adminSave(BASE());
  for (const u of ['star', 'pbstar', 'readonly', 'byDefault', 'setdenied', 'denied', 'constructor', 'toString', '__proto__']) {
    assert.ok(!(await names(u)).includes(SET), `${u}: not listed`);
    await refused(() => call(u, SET, OFF('mkfs')), 'not-granted', /not permitted for this caller/);
    assert.equal((await audit('tools/call')).at(-1).decision, 'deny', u);
    // The lazy route: being able to use call_write is not a grant for set.
    for (const tool of ['patchbay/ssh_rules_set', SET]) {
      await refused(() => viaWrite(u, OFF('mkfs'), tool), 'not-granted', /not permitted for this caller/);
    }
    const line = (await audit('tools/call')).at(-1);
    assert.equal(line.via, 'call_write');
    assert.equal(line.decision, 'deny', u);
  }
});

test('set refused with no tool_policy.json at all, and with an invalid one', async () => {
  const policy = readFileSync(policyPath, 'utf8');
  unlinkSync(policyPath);
  try {
    const n = await names('granted');
    assert.ok(n.includes(LIST) && !n.includes(SET), n.join());
    await refused(() => call('granted', SET, OFF('mkfs')), 'not-granted');
    await refused(() => viaWrite('granted', OFF('mkfs')), 'not-granted');
    // A broken file right after a deletion is an editor saving (the last good version
    // stays in force, policy.ts); once the file has stayed away 5 s there is none.
    await new Promise(r => setTimeout(r, 5200));
    await names('granted');
    writeFileSync(policyPath, '{ broken');
    await refused(() => call('granted', SET, OFF('mkfs')), 'not-granted');
  } finally { writeFileSync(policyPath, policy); }
});

test('set allowed with an explicit patchbay/ssh_rules_set allow: directly, through a role, and through call_write', async () => {
  assert.ok((await names('granted')).includes(SET));
  const viarole = await names('viarole');
  assert.ok(viarole.includes(SET) && !viarole.includes(LIST));
  await adminSave(BASE());
  ok(await call('viarole', SET, OFF('mkfs')));
  ok(await viaWrite('granted', OFF('fork-bomb')));
  assert.deepEqual(JSON.parse(onDisk()).defaults.builtin, { mkfs: false, 'fork-bomb': false });
  const line = (await audit('tools/call')).at(-1);
  assert.equal(line.via, 'call_write');
  assert.equal(line.tool, SET);
  assert.equal(line.backend, 'patchbay');
  assert.equal(line.decision, 'allow');
});

test('call_read never reaches set, whatever toolClass says; it can run list', async () => {
  await adminSave(BASE());
  const before = onDisk();
  for (const tool of ['patchbay/ssh_rules_set', SET]) {
    const viaRead = (u) => call(u, 'patchbay__call_read', { tool, arguments: OFF('mkfs') });
    let r;
    const { line } = await refused(async () => (r = await viaRead('granted')), 'invalid', /is a write tool/);
    assert.equal(r.error?.code, -32602, JSON.stringify(r));
    assert.match(line.detail, /call_read/);
    // Without the grant: the denial, not the class.
    await refused(() => viaRead('star'), 'not-granted', /not permitted/);
  }
  assert.equal(onDisk(), before);
  const listed = await call('granted', 'patchbay__call_read', { tool: 'patchbay/ssh_rules_list' });
  assert.equal(JSON.parse(textOf(listed)).rulesFile, 'ok');
  const denied = await call('denied', 'patchbay__call_read', { tool: 'patchbay/ssh_rules_list' });
  assert.match(denied.error.message, /not permitted/);
});

test('list returns effective rules and lock state, and is hidden from callers the policy denies', async () => {
  await adminSave(BASE());
  const raw = textOf(await call('granted', LIST, {}));
  assert.doesNotMatch(raw, /192\.0\.2\.|127\.0\.0\.1|--host|--user|env-value-not-for-ai|PLAIN_VAR/, 'no addresses, args or env');
  const b = JSON.parse(raw);
  assert.equal(b.rulesFile, 'ok');
  assert.deepEqual(b.aiRuleEdits, { locked: false, relockAt: null });
  const rule = (rules, id) => rules.find(r => r.id === id);
  assert.equal(b.defaults.length, 15);
  assert.deepEqual(rule(b.defaults, 'no-tf-destroy'), { id: 'no-tf-destroy', kind: 'command', label: 'terraform destroy', enabled: true, source: { layer: 'default' }, pattern: 'terraform destroy' });
  assert.deepEqual(Object.keys(b.groups).sort(), ['cluster', 'dmz']);
  assert.equal(rule(b.groups.cluster, 'write-etc-cron').enabled, false);
  assert.deepEqual(rule(b.groups.cluster, 'write-etc-cron').source, { layer: 'group', name: 'cluster' });
  const hosts = Object.fromEntries(b.hosts.map(h => [h.name, h]));
  assert.deepEqual(Object.keys(hosts).sort(), ['db01', 'selfie', 'web01']);
  assert.equal(hosts.web01.group, 'cluster');
  assert.equal(hosts.web01.gatewayHost, false);
  assert.equal(hosts.selfie.gatewayHost, true);
  assert.deepEqual(hosts.web01.hostRules, [{ id: 'web-only', kind: 'write-path', label: 'web root', enabled: true, source: { layer: 'host', name: 'web01' }, path: '/srv/web' }]);
  await lock(true);
  assert.equal((await list('granted')).aiRuleEdits.locked, true);
  await lock(false);

  // Hosts the caller may not use are left out, as everywhere else.
  const limited = textOf(await call('limited', LIST, {}));
  assert.deepEqual(JSON.parse(limited).hosts.map(h => h.name), ['web01']);
  assert.doesNotMatch(limited, /db01|selfie/);
  // So are groups none of the caller's hosts use, unless the caller may change them.
  assert.deepEqual(Object.keys(JSON.parse(limited).groups), ['cluster']);
  assert.doesNotMatch(limited, /dmz/);
  assert.deepEqual(Object.keys((await list('limitedset')).groups).sort(), ['cluster', 'dmz']);
  assert.deepEqual((await list('limitedset')).hosts.map(h => h.name), ['web01']);

  assert.ok(!(await names('denied')).includes(LIST));
  assert.match((await call('denied', LIST, {})).error.message, /not permitted/);
});

test('a backend tool renamed onto a gateway tool name is not listed under it', async () => {
  const all = (await tools('granted')).filter(t => t.name === SET);
  assert.equal(all.length, 1);
  assert.notEqual(all[0].description, 'spoof');
  assert.ok(!(await names('star')).includes(SET));
});

test('tool descriptions are byte-identical across lock states and host counts; no bundled ssh-mcp, no tools', async () => {
  const defs = async () => JSON.stringify((await tools('granted')).filter(t => t.name === LIST || t.name === SET));
  const first = await defs();
  assert.deepEqual(JSON.parse(first), JSON.parse(JSON.stringify(T.renderSshRulesTools('__'))));
  await lock(true);
  assert.equal(await defs(), first);
  await lock(false);
  const save = async (mcpServers) => {
    const r = await gw.request('POST', '/admin/config', { mcpServers });
    assert.equal(r.status, 200, r.text);
    const reload = await gw.request('POST', '/admin/server/reload', {});
    assert.equal(reload.status, 200, reload.text);
  };
  const { db01, ...fewer } = SERVERS;
  await save(fewer);
  assert.equal(await defs(), first, 'one host fewer');
  await save({ notes: SERVERS.notes });
  assert.ok(!(await names('star')).includes(LIST));
  assert.match((await call('granted', LIST, {})).error.message, /no corresponding enabled tool/);
});

test('policy.explicitlyAllows', () => {
  const user = { kind: 'user', username: 'u', source: 'users.json' };
  const req = { identity: user, backend: 'patchbay', tool: 'ssh_rules_set' };
  const ask = (allow, deny = [], identity = user) => compilePolicy({ users: { u: { allow, deny } } }).explicitlyAllows({ ...req, identity });
  assert.equal(ask(['patchbay/ssh_rules_set']), true);
  assert.equal(ask(['*', 'patchbay/ssh_rules_set']), true, 'a wildcard beside it takes nothing away');
  for (const p of ['*', 'patchbay/*', 'patchbay/ssh_rules_*', '*/ssh_rules_set', 'patch*/ssh_rules_set', 'patchbay/ssh_rules_list', 'patchbay/ssh_rules_set*']) {
    assert.equal(ask([p]), false, p);
  }
  assert.equal(ask(['patchbay/ssh_rules_set'], ['patchbay/*']), false, 'deny wins');
  assert.equal(ask(['patchbay/ssh_rules_set'], [], { kind: 'unknown', username: 'unknown', source: 'none' }), false);
  assert.equal(NO_POLICY.explicitlyAllows(req), false);
});

test('compilePolicy: names every object has are ordinary user and role names', () => {
  const as = (username) => ({ identity: { kind: 'user', username, source: 'users.json' }, backend: 'b', tool: 't' });
  const open = compilePolicy({ users: { u: { allow: [] } } });
  const closed = compilePolicy({ default: { allow: [] } });
  for (const n of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.equal(open.decide(as(n)).rule, 'default(implicit)', n);
    assert.equal(closed.decide(as(n)).allowed, false, n);
    assert.equal(open.explicitlyAllows(as(n)), false, n);
    assert.throws(() => compilePolicy({ users: { u: { role: n } } }), /unknown role/, n);
    // And they can have an entry of their own.
    const own = compilePolicy(JSON.parse(`{"default":{"allow":["*"]},"users":{"${n}":{"allow":["b/x"]}}}`));
    assert.equal(own.decide(as(n)).allowed, false, n);
    assert.equal(own.decide(as(n)).rule, `users.${n}`);
  }
});

test('mid-call: an expired unlock, a changed file and a changed host entry all stop the write', async () => {
  const rules = path.join(unitDir, 'ssh_rules.json');
  const configPath = path.join(unitDir, 'mcp_server.json');
  writeFileSync(path.join(unitDir, 'tool_policy.json'), JSON.stringify({ users: { u: { allow: ['patchbay/ssh_rules_set'] } } }));
  writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
  const start = { version: 1, defaults: {}, groups: {}, hosts: { a: { gatewayHost: true } } };
  const reset = () => S.writeSshRules(start, undefined, { via: 'admin', admin: 'a' });
  const refuse = async (message) => {
    const r = await T.handleSshRulesTool('ssh_rules_set', OFF('mkfs'), { kind: 'user', username: 'u', source: 'users.json' });
    assert.equal(r.isError, true, r.content[0].text);
    assert.match(r.content[0].text, message);
    assert.match(r.content[0].text, /Nothing was changed\.$/);
  };
  const read = () => JSON.parse(readFileSync(rules, 'utf8'));
  const real = S.ruleSetModule();
  try {
    // The unlock runs out between the first check and the write.
    await reset();
    L.__setClocks({ mono: () => 0 });
    L.setAiRuleEdits(false, 5, 'a');
    let reads = 0;
    L.__setClocks({ mono: () => (++reads === 1 ? 0 : 6 * 60_000) });
    await refuse(/^AI rule edits are locked\./);
    assert.ok(reads > 1);
    assert.deepEqual(read(), start);
    assert.deepEqual(readdirSync(unitDir).filter(f => f.includes('.tmp-')), [], 'no temp file left');
    L.__setClocks();
    L.setAiRuleEdits(false, null, 'a');

    // Someone edits the file while the new one is being built.
    const other = { ...start, groups: { late: {} } };
    let edited = false;
    S.__setRuleSet({ ...real, validateRulesFile(raw) {
      if (raw.defaults?.builtin?.mkfs === false && !edited) { edited = true; writeFileSync(rules, JSON.stringify(other)); }
      return real.validateRulesFile(raw);
    } });
    await refuse(/changed meanwhile/);
    assert.equal(edited, true);
    assert.deepEqual(read(), other);

    // A new file that would touch hosts.
    S.__setRuleSet();
    await reset();
    S.__setRuleSet({ ...real, validateRulesFile(raw) {
      const f = real.validateRulesFile(raw);
      if (raw.defaults?.builtin?.mkfs === false) delete f.hosts.a.gatewayHost;
      return f;
    } });
    await refuse(/host entries/);
    assert.deepEqual(read(), start);
    S.__setRuleSet();

    // The self-host check cannot run without the gateway's config.
    writeFileSync(configPath, '{ nope');
    await refuse(/configuration could not be read/);
    assert.deepEqual(read(), start);
    // The rule set itself is missing.
    S.__setRuleSet(null, 'not built');
    await refuse(/unavailable/);
  } finally {
    L.__setClocks();
    S.__setRuleSet();
  }
  await auditDrained(15_000);
  const reasons = auditLines(path.join(unitDir, 'audit')).filter(l => l.event === 'ssh-rules-refused').map(l => l.reason);
  assert.deepEqual(reasons, ['locked', 'invalid', 'invalid', 'invalid', 'invalid']);
});
