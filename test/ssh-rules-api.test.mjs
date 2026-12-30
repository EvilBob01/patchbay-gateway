// Admin API for config/ssh_rules.json (GET/POST /admin/ssh-rules in
// src/adminApi.ts) and the config-save hygiene that drops a removed backend's
// hosts entry. Runs the real HTTP gateway (test/fixtures/httpGateway.mjs).
//
// Needs the build and the bundled ssh-mcp build (npm run build), then:
//   node --test test/ssh-rules-api.test.mjs
import http from 'node:http';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeBackend, fakeBundled } from './fixtures/gateway.mjs';
import { startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';
import { rulesOfSize } from './fixtures/rulesOfSize.mjs';

const USER_TOKEN = 'ssh-rules-api-user-token-0123456789';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// The tests need these only in the config, but the gateway connects to every
// backend at startup, `lazy` ones too: so they all run the fake backend.
const SERVERS = {
  web01: fakeBundled(['--host=192.0.2.10', '--user=ops', '--group=dev'], { lazy: true }),
  // An ssh-mcp by its command line (the bare word), but not the bundled one.
  db01: { ...fakeBackend('db01', 'ssh-mcp', '--host', '192.0.2.11', '--user=ops'), lazy: true },
  selfie: fakeBundled(['--host=127.0.0.1', '--user=root'], { lazy: true }),
  tomlhost: fakeBundled(['--config=/nonexistent/ssh.toml'], { lazy: true }),
  other: { ...fakeBackend('other'), lazy: true },
};

let gw;
let rulesPath;
test.before(async () => {
  gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD }, {
    prefix: 'ssh-rules-api-',
    mcpServers: SERVERS,
    files: { 'config/users.json': [{ username: 'bot', token: USER_TOKEN }] },
  });
  rulesPath = path.join(gw.dir, 'config', 'ssh_rules.json');
  assert.equal((await gw.login()).status, 200);
});
test.after(async () => { await gw?.stop(); });

const get = () => gw.request('GET', '/admin/ssh-rules');
const post = (body, rev) => gw.request('POST', '/admin/ssh-rules', body, rev ? { 'X-Config-Revision': rev } : {});
const fileOnDisk = () => JSON.parse(readFileSync(rulesPath, 'utf8'));

test('GET on no file returns empty rules, builtins list of 14, revision none', async () => {
  assert.equal(existsSync(rulesPath), false);
  const r = await get();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers.get('x-config-revision'), 'none');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const b = r.json;
  assert.equal(b.exists, false);
  assert.equal(b.fileMissing, false);
  assert.equal(b.neverValid, true, 'no valid file so far');
  assert.deepEqual(b.rules, { version: 1, defaults: {}, groups: {}, hosts: {} });
  assert.equal(b.fileError, undefined);
  assert.equal(b.text, undefined);
  assert.equal(b.builtins.length, 14);
  for (const x of b.builtins) {
    assert.equal(typeof x.id, 'string');
    assert.ok(x.label && typeof x.label === 'string');
  }
  assert.deepEqual(b.groups, {});
  assert.equal(b.defaults.group, null);
  assert.equal(b.defaults.rules.filter(r => r.kind === 'builtin' && r.enabled).length, 14);
  assert.deepEqual(b.orphans, []);
  assert.equal(b.locks.aiRuleEdits.locked, true);

  const hosts = Object.fromEntries(b.hosts.map(h => [h.name, h]));
  assert.deepEqual(Object.keys(hosts).sort(), ['db01', 'selfie', 'tomlhost', 'web01'], 'ssh-mcp backends only');
  assert.equal(hosts.web01.bundled, true);
  assert.equal(hosts.web01.tier, 'dev');
  assert.equal(hosts.db01.bundled, false);
  assert.equal(hosts.db01.tier, 'prod', 'no --group: ssh-mcp treats the host as prod');
  assert.equal(hosts.tomlhost.tier, null, '--config: tiers live per profile in the TOML file');
  assert.equal(hosts.web01.group, null);
  assert.ok(b.hosts.every(h => h.gatewayHost === false), 'nothing is marked as the gateway by default');
  // No valid rules file has existed yet: every bundled host is protected.
  assert.deepEqual(b.selfHostWarnings, ["selfie: --host=127.0.0.1 is this gateway. The gateway's files are protected now. "
    + "Mark it as the gateway's own machine to keep them protected once SSH rules are saved."]);
  assert.equal(hosts.web01.effective.host, 'web01');
  assert.equal(hosts.web01.effective.rules.filter(r => r.kind === 'builtin').length, 14);
});

test('POST then GET shows the change (API -> file parity)', async () => {
  const rev0 = (await get()).headers.get('x-config-revision');
  const body = {
    version: 1,
    defaults: { builtin: { 'fork-bomb': false } },
    groups: { cluster: { builtin: { mkfs: false } } },
    hosts: { web01: { group: 'cluster' } },
  };
  const p = await post(body, rev0);
  assert.equal(p.status, 200, p.text);
  const rev1 = p.headers.get('x-config-revision');
  assert.ok(rev1 && rev1 !== 'none');
  assert.equal(p.json.revision, rev1);
  assert.deepEqual(fileOnDisk(), body);

  const g = await get();
  assert.equal(g.headers.get('x-config-revision'), rev1);
  assert.deepEqual(g.json.rules, body);
  assert.equal(g.json.exists, true);
  assert.deepEqual(Object.keys(g.json.groups), ['cluster']);
  assert.equal(g.json.groups.cluster.group, 'cluster');
  const mkfs = g.json.groups.cluster.rules.find(r => r.id === 'mkfs');
  assert.equal(mkfs.enabled, false);
  assert.deepEqual(mkfs.source, { layer: 'group', name: 'cluster' });
  assert.equal(g.json.defaults.rules.find(r => r.id === 'fork-bomb').enabled, false);
  const web = g.json.hosts.find(h => h.name === 'web01');
  assert.equal(web.group, 'cluster');
  assert.equal(web.effective.rules.find(r => r.id === 'mkfs').enabled, false);
});

test('hand edit is visible in GET (file -> API parity)', async () => {
  const hand = { version: 1, defaults: {}, groups: { dmz: { builtin: { mkfs: false } } }, hosts: { db01: { group: 'dmz' } } };
  writeFileSync(rulesPath, JSON.stringify(hand));
  const g = await get();
  assert.deepEqual(g.json.rules, hand);
  assert.equal(g.json.hosts.find(h => h.name === 'db01').group, 'dmz');
  assert.notEqual(g.headers.get('x-config-revision'), 'none');
});

test('GET returns fileError and text for an unparseable file', async () => {
  writeFileSync(rulesPath, '{ "version": 1, oops');
  const g = await get();
  assert.equal(g.status, 200, g.text);
  assert.equal(g.json.exists, true);
  assert.equal(g.json.rules, null);
  assert.match(g.json.fileError, /not valid JSON/);
  assert.equal(g.json.text, '{ "version": 1, oops');
  assert.equal(g.json.builtins.length, 14, 'builtins come from the rule set, not the file');
  assert.deepEqual(g.json.orphans, []);
  // hosts are still listed, without effective rules
  assert.ok(g.json.hosts.every(h => h.effective === null));
  assert.ok(g.json.hosts.every(h => h.gatewayHost === null), 'unknown, not false');
  // the marks are unknown too: warned as before, without the advice to mark the host
  assert.equal(g.json.selfHostWarnings.length, 1);
  assert.match(g.json.selfHostWarnings[0], /^selfie: --host=127\.0\.0\.1 is this gateway \(.+\)$/);
  // a valid POST over it with the current revision fixes it
  const p = await post({ version: 1, defaults: {}, groups: {}, hosts: {} }, g.headers.get('x-config-revision'));
  assert.equal(p.status, 200, p.text);
  assert.equal((await get()).json.fileError, undefined);
});

test('invalid POST body is 400 and the file is untouched', async () => {
  const before = readFileSync(rulesPath, 'utf8');
  const p = await post({ version: 1, defaults: { builtin: { 'no-such-rule': true } }, groups: {}, hosts: {} });
  assert.equal(p.status, 400, p.text);
  assert.match(p.json.error, /no-such-rule/);
  assert.equal(readFileSync(rulesPath, 'utf8'), before);
});

test('custom rules and groups are capped: 200 per layer and 100 groups save and list quickly, one over is a 400 naming the limit', async () => {
  const custom = (n) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, kind: 'command', pattern: 'a'.repeat(300), label: 'cap', enabled: true }));
  const groups = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`g${i}`, {}]));
  const rules = (c, g) => ({ version: 1, defaults: { custom: custom(c) }, groups: groups(g), hosts: {} });
  assert.equal((await post(rules(200, 100))).status, 200);
  const g = await get();
  assert.equal(g.status, 200);
  assert.equal(Object.keys(g.json.groups).length, 100);
  assert.ok(g.text.length < 15e6, `${g.text.length} bytes`);
  const before = readFileSync(rulesPath, 'utf8');
  for (const [body, message] of [
    [rules(201, 100), /\$\.defaults\.custom: holds 201 custom rules, over the limit of 200/],
    [rules(200, 101), /\$\.groups: holds 101 rule groups, over the limit of 100/],
  ]) {
    const p = await post(body);
    assert.equal(p.status, 400);
    assert.match(p.json.error, message);
  }
  assert.equal(readFileSync(rulesPath, 'utf8'), before);
  assert.equal((await post({ version: 1, defaults: {}, groups: {}, hosts: {} })).status, 200);
});

test('stale POST is 409', async () => {
  const g = await get();
  const old = g.headers.get('x-config-revision');
  assert.equal((await post({ version: 1, defaults: {}, groups: { a: {} }, hosts: {} }, old)).status, 200);
  const before = readFileSync(rulesPath, 'utf8');
  const p = await post({ version: 1, defaults: {}, groups: { b: {} }, hosts: {} }, old);
  assert.equal(p.status, 409, p.text);
  assert.equal(p.json.code, 'STALE_REVISION');
  assert.equal(readFileSync(rulesPath, 'utf8'), before);
});

test('bearer token cannot GET or POST /admin/ssh-rules', async () => {
  const before = readFileSync(rulesPath, 'utf8');
  for (const headers of [{ authorization: `Bearer ${USER_TOKEN}` }, { 'x-api-key': USER_TOKEN }]) {
    const g = await fetch(`${gw.base}/admin/ssh-rules`, { headers });
    assert.equal(g.status, 401);
    const p = await fetch(`${gw.base}/admin/ssh-rules`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, defaults: {}, groups: {}, hosts: {} }),
    });
    assert.equal(p.status, 401);
  }
  const q = await fetch(`${gw.base}/admin/ssh-rules?key=${USER_TOKEN}`);
  assert.equal(q.status, 401);
  assert.equal(readFileSync(rulesPath, 'utf8'), before);
});

test('orphans listed', async () => {
  const p = await post({ version: 1, defaults: {}, groups: {}, hosts: { web01: {}, gone01: {}, gone02: { builtin: { mkfs: false } } } });
  assert.equal(p.status, 200, p.text);
  const g = await get();
  assert.deepEqual(g.json.orphans, ['gone01', 'gone02']);
});

test('selfHostWarnings lists a --host=127.0.0.1 backend until it is marked as the gateway', async () => {
  const WARNING = "selfie: --host=127.0.0.1 is this gateway. Mark it as the gateway's own machine to protect the gateway's files.";
  const flagOf = (g, name) => g.json.hosts.find(h => h.name === name).gatewayHost;
  const rules = (hosts) => ({ version: 1, defaults: {}, groups: {}, hosts });
  assert.deepEqual((await get()).json.selfHostWarnings, [WARNING], 'no entry');

  assert.equal((await post(rules({ selfie: { gatewayHost: true } }))).status, 200);
  let g = await get();
  assert.deepEqual(g.json.selfHostWarnings, []);
  assert.equal(flagOf(g, 'selfie'), true);
  assert.equal(flagOf(g, 'web01'), false);
  assert.equal(g.json.rules.hosts.selfie.gatewayHost, true);

  assert.equal((await post(rules({ selfie: { gatewayHost: false }, web01: { gatewayHost: true } }))).status, 200);
  g = await get();
  assert.deepEqual(g.json.selfHostWarnings, [WARNING], 'marked false, and another host marked');
  assert.equal(flagOf(g, 'selfie'), false);
  assert.equal(flagOf(g, 'web01'), true);

  const bad = await post({ ...rules({}), defaults: { gatewayHost: true } });
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.json.error, /\$\.defaults\.gatewayHost/);
  assert.equal((await post(rules({}))).status, 200);
});

test('a self-host backend that is not the bundled ssh-mcp is warned about even when marked', async () => {
  const saved = readFileSync(configFile(), 'utf8');
  // Only written to the file, never launched.
  const npx = { type: 'stdio', command: 'npx', args: ['-y', 'ssh-mcp', '--host', '127.0.0.1', '--user=root'], lazy: true };
  const WARNING = 'ext: --host=127.0.0.1 is this gateway, but it does not run the bundled ssh-mcp. '
    + "The protection of the gateway's files works only with the bundled ssh-mcp.";
  try {
    writeFileSync(configFile(), JSON.stringify({ mcpServers: { ext: npx } }));
    for (const hosts of [{}, { ext: { gatewayHost: true } }]) {
      assert.equal((await post({ version: 1, defaults: {}, groups: {}, hosts })).status, 200);
      assert.deepEqual((await get()).json.selfHostWarnings, [WARNING], JSON.stringify(hosts));
    }
  } finally { writeFileSync(configFile(), saved); }
});

test('selfHostWarnings when the rules file was invalid from the start: protected now, marking keeps it so', async (t) => {
  const g2 = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD }, {
    prefix: 'ssh-rules-api-bad-',
    mcpServers: { selfie: SERVERS.selfie, 'gw\u200b': SERVERS.selfie },
    files: { 'config/ssh_rules.json': { version: 99 } },
  });
  t.after(() => g2.stop());
  await g2.login();
  const warnings = async () => (await g2.request('GET', '/admin/ssh-rules')).json.selfHostWarnings;
  const text = (name) => `${name}: --host=127.0.0.1 is this gateway. The gateway's files are protected now. `
    + "Mark it as the gateway's own machine to keep them protected once SSH rules are saved.";
  assert.deepEqual(await warnings(), [text('selfie'), text('gw\\u200b')]);
  const neverValid = async () => (await g2.request('GET', '/admin/ssh-rules')).json.neverValid;
  assert.equal(await neverValid(), true);
  // Once a good copy existed, an invalid file says nothing about marks again.
  const saved = await g2.request('POST', '/admin/ssh-rules', { version: 1, defaults: {}, groups: {}, hosts: { selfie: { gatewayHost: true } } });
  assert.equal(saved.status, 200, saved.text);
  writeFileSync(path.join(g2.dir, 'config', 'ssh_rules.json'), '{ nope');
  assert.equal(await neverValid(), false);
  assert.match((await warnings())[0], /^selfie: --host=127\.0\.0\.1 is this gateway \(.+\)$/);
});

test('selfHosts lists every backend on this gateway as data, in every state of the file', async (t) => {
  const refusedName = 'gw"x';
  const g2 = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD }, {
    prefix: 'ssh-rules-api-self-',
    mcpServers: {
      selfie: SERVERS.selfie, [refusedName]: SERVERS.selfie, web01: SERVERS.web01,
      ext: { ...fakeBackend('ext', 'ssh-mcp', '--host', '127.0.0.1', '--user=root'), lazy: true },
    },
  });
  t.after(() => g2.stop());
  await g2.login();
  const file = path.join(g2.dir, 'config', 'ssh_rules.json');
  const view = async () => (await g2.request('GET', '/admin/ssh-rules')).json;
  const expected = (selfie, others) => [
    { name: 'selfie', bundled: true, marked: selfie, markable: true },
    { name: refusedName, bundled: true, marked: others, markable: false },
    { name: 'ext', bundled: false, marked: others, markable: true },
  ];
  assert.deepEqual((await view()).selfHosts, expected(false, false), 'no file');
  writeFileSync(file, '{ nope');
  assert.deepEqual((await view()).selfHosts, expected(null, null), 'invalid, never valid');
  const saved = await g2.request('POST', '/admin/ssh-rules', { version: 1, defaults: {}, groups: {}, hosts: { selfie: { gatewayHost: true } } });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual((await view()).selfHosts, expected(true, false), 'valid: marked hosts are listed too');
  writeFileSync(file, '{ nope');
  assert.deepEqual((await view()).selfHosts, expected(null, null), 'invalid after a good copy');
  unlinkSync(file);
  const missing = await view();
  assert.equal(missing.fileMissing, true);
  assert.deepEqual(missing.selfHosts, expected(true, false), 'the last good copy');
});

test('while the file is missing GET gives the last good copy, and saving it back works', async () => {
  const good = {
    version: 1, defaults: { builtin: { mkfs: false } }, groups: { cluster: {} },
    hosts: { selfie: { group: 'cluster', gatewayHost: true }, gone01: {} },
  };
  assert.equal((await post(good)).status, 200);
  unlinkSync(rulesPath);
  const g = await get(); // at once, before the watcher has seen it
  assert.equal(g.json.exists, false);
  assert.equal(g.json.fileMissing, true);
  assert.equal(g.json.neverValid, false, 'there is a last good copy');
  assert.deepEqual(g.json.rules, good);
  assert.equal(g.json.defaults.rules.find(r => r.id === 'mkfs').enabled, false);
  assert.deepEqual(Object.keys(g.json.groups), ['cluster']);
  assert.deepEqual(g.json.orphans, ['gone01']);
  const selfie = g.json.hosts.find(h => h.name === 'selfie');
  assert.equal(selfie.gatewayHost, true);
  assert.equal(selfie.group, 'cluster');
  assert.equal(selfie.effective.rules.find(r => r.id === 'mkfs').enabled, false);
  assert.deepEqual(g.json.selfHostWarnings, []);
  const p = await post(g.json.rules, g.headers.get('x-config-revision'));
  assert.equal(p.status, 200, p.text);
  assert.deepEqual(fileOnDisk(), good);
  const after = (await get()).json;
  assert.equal(after.exists, true);
  assert.equal(after.fileMissing, false);
  assert.equal((await post({ version: 1, defaults: {}, groups: {}, hosts: {} })).status, 200);
});

test('body size: a rules file up to 256 KiB saves; other admin routes and signed-out callers keep the small limit', async () => {
  const KIB = 1024;
  const maxFile = 256 * KIB; // MAX_RULES_FILE_BYTES
  for (const size of [200 * KIB, maxFile]) {
    const rules = rulesOfSize(size);
    const p = await post(rules, (await get()).headers.get('x-config-revision'));
    assert.equal(p.status, 200, p.text.slice(0, 300));
    assert.deepEqual(fileOnDisk(), rules);
  }
  const before = readFileSync(rulesPath, 'utf8');

  // A little over the file limit: the validator's own message.
  const slightlyOver = rulesOfSize(maxFile + 1);
  const over = await post(slightlyOver);
  assert.equal(over.status, 400);
  assert.match(over.json.error, /over the limit of 262144/);
  // Over the request limit: 413 as JSON, not express's HTML error page.
  const huge = await post(rulesOfSize(600 * KIB));
  assert.equal(huge.status, 413);
  assert.match(huge.json?.error ?? huge.text, /too large.*256 KiB/i);
  // Malformed JSON on this route: a message too.
  const cookie = (await gw.login()).headers.get('set-cookie').split(';')[0];
  const raw = (url, body, headers) => fetch(gw.base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  const bad = await raw('/admin/ssh-rules', '{nope', { cookie });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /not valid JSON/);

  // Every other admin route still refuses 200 KiB, a path below this one included.
  for (const url of ['/admin/ui-layout', '/admin/config', '/admin/locks', '/admin/ssh-rules/x']) {
    assert.equal((await gw.request('POST', url, { pad: 'a'.repeat(200 * KIB) })).status, 413, url);
  }
  // Signed out: refused unread (401, not the parser's 400 or 413).
  for (const body of [JSON.stringify(rulesOfSize(200 * KIB)), '{' + 'a'.repeat(600 * KIB)]) {
    const anon = await raw('/admin/ssh-rules', body, {});
    assert.equal(anon.status, 401);
    await anon.text();
  }
  // The login route parses before it can authenticate: still the small limit.
  const login = await raw('/admin/login', JSON.stringify({ pad: 'a'.repeat(200 * KIB) }), {});
  assert.equal(login.status, 413);
  await login.text();
  assert.equal(readFileSync(rulesPath, 'utf8'), before);
  assert.equal((await post({ version: 1, defaults: {}, groups: {}, hosts: {} })).status, 200);
});

test('an idle connection stays open longer than a stalled upload takes to recover (about 5 s)', async () => {
  // See KEEP_ALIVE_MS in src/sse.ts. Checked on a real connection, not only in the header.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const info = () => new Promise((resolve, reject) => {
    const req = http.get(`${gw.base}/admin/info`, { agent }, (res) => { res.resume(); res.on('end', () => resolve({ keepAlive: res.headers['keep-alive'], reused: req.reusedSocket })); });
    req.on('error', reject);
  });
  try {
    const first = await info();
    await sleep(6500);
    const second = await info();
    assert.equal(second.reused, true, 'the same connection');
    assert.equal(first.keepAlive, 'timeout=20');
  } finally { agent.destroy(); }
});

test('one POST gives exactly one ssh_rules_changed SSE event', async () => {
  const s = await gw.openStream('/admin/sse/updates');
  try {
    assert.equal(s.status, 200);
    await s.waitFor('connected');
    const p = await post({ version: 1, defaults: { builtin: { mkfs: false } }, groups: {}, hosts: { web01: {} } });
    assert.equal(p.status, 200, p.text);
    const f = await s.waitFor('ssh_rules_changed');
    assert.deepEqual(JSON.parse(f.data), { revision: p.headers.get('x-config-revision') });
    await sleep(3500); // past one watcher poll: it must not report the save again
    assert.equal(s.frames.filter(fr => fr.event === 'ssh_rules_changed').length, 1);
  } finally { await s.close(); }
});

test('a hand edit reaches admin SSE through the startup watcher', async () => {
  const s = await gw.openStream('/admin/sse/updates');
  try {
    await s.waitFor('connected');
    writeFileSync(rulesPath, JSON.stringify({ version: 1, defaults: {}, groups: { hand: {} }, hosts: {} }));
    const f = await s.waitFor('ssh_rules_changed', 8000);
    assert.equal(JSON.parse(f.data).revision, (await get()).headers.get('x-config-revision'));
    await sleep(3500);
    assert.equal(s.frames.filter(fr => fr.event === 'ssh_rules_changed').length, 1);
  } finally { await s.close(); }
});

test('config save that drops a backend drops its hosts entry', async () => {
  const rules = { version: 1, defaults: {}, groups: { cluster: {} }, hosts: { web01: { group: 'cluster' }, db01: { builtin: { mkfs: false } } } };
  assert.equal((await post(rules)).status, 200);
  const cfg = await gw.request('GET', '/admin/config');
  assert.equal(cfg.status, 200);
  const next = structuredClone(cfg.json);
  delete next.mcpServers.db01;
  const p = await gw.request('POST', '/admin/config', next, { 'X-Config-Revision': cfg.headers.get('x-config-revision') });
  assert.equal(p.status, 200, p.text);
  assert.deepEqual(p.json.sshRulesCleanup, { removedHosts: ['db01'] });
  assert.deepEqual(fileOnDisk().hosts, { web01: { group: 'cluster' } });
  assert.deepEqual(fileOnDisk().groups, { cluster: {} });
});

test('config save still succeeds when the rules cleanup fails (invalid rules file)', async () => {
  writeFileSync(rulesPath, '{ broken');
  const cfg = await gw.request('GET', '/admin/config');
  const next = structuredClone(cfg.json);
  delete next.mcpServers.web01;
  const p = await gw.request('POST', '/admin/config', next, { 'X-Config-Revision': cfg.headers.get('x-config-revision') });
  assert.equal(p.status, 200, p.text);
  assert.equal(p.json.success, true);
  assert.match(p.json.sshRulesCleanup.error, /web01/);
  const saved = JSON.parse(readFileSync(path.join(gw.dir, 'config', 'mcp_server.json'), 'utf8'));
  assert.equal(saved.mcpServers.web01, undefined, 'the config was saved');
  assert.equal(readFileSync(rulesPath, 'utf8'), '{ broken', 'the broken rules file is left alone');
  assert.match(gw.output(), /SSH rules cleanup failed/);
});

test('config save without a removed backend leaves the rules file alone', async () => {
  unlinkSync(rulesPath);
  const cfg = await gw.request('GET', '/admin/config');
  const p = await gw.request('POST', '/admin/config', cfg.json, { 'X-Config-Revision': cfg.headers.get('x-config-revision') });
  assert.equal(p.status, 200, p.text);
  assert.equal(p.json.sshRulesCleanup, undefined);
  assert.equal(existsSync(rulesPath), false);
});

// --- Backend renames (the admin UI sends _originalKey on a renamed entry) ---

const configFile = () => path.join(gw.dir, 'config', 'mcp_server.json');
const sshConf = (ip) => fakeBundled([`--host=${ip}`, '--user=ops'], { lazy: true });
const RULE = { builtin: { mkfs: false } };
const RULE2 = { builtin: { 'fork-bomb': false } };

/** Store backends `names` and rules `hosts`, then save a config of {name: originalKey|null}. */
async function saveConfig(names, hosts, after) {
  writeFileSync(configFile(), JSON.stringify({ mcpServers: Object.fromEntries(names.map((n, i) => [n, sshConf(`192.0.2.${i + 20}`)])) }));
  const saved = await post({ version: 1, defaults: {}, groups: {}, hosts });
  assert.equal(saved.status, 200, saved.text);
  const mcpServers = Object.fromEntries(Object.entries(after).map(([n, from]) => [n, { ...sshConf('192.0.2.30'), ...(from ? { _originalKey: from } : {}) }]));
  const p = await gw.request('POST', '/admin/config', { mcpServers });
  assert.equal(p.status, 200, p.text);
  return p.json.sshRulesCleanup;
}

// Whole lines only: the last one may be half written.
const rulesAudit = () => readdirSync(path.join(gw.dir, 'audit'))
  .flatMap(f => readFileSync(path.join(gw.dir, 'audit', f), 'utf8').split('\n').slice(0, -1))
  .map(l => JSON.parse(l)).filter(l => l.event === 'ssh-rules');
/** The audit line of the file as it is now. A save's response does not wait for its line, so this does. */
async function lastRulesAudit() {
  const revision = (await get()).headers.get('x-config-revision');
  const end = Date.now() + 15_000;
  for (;;) {
    const last = rulesAudit().at(-1);
    if (last?.revision === revision) return last;
    assert.ok(Date.now() < end, `no audit line for revision ${revision} within 15 s; the last one: ${JSON.stringify(last)}`);
    await sleep(10);
  }
}

test('renaming a backend moves its hosts entry: one write, one SSE event, audited', async () => {
  const s = await gw.openStream('/admin/sse/updates');
  try {
    await s.waitFor('connected');
    const cleanup = await saveConfig(['a', 'keep'], { a: RULE, keep: RULE2 }, { b: 'a', keep: null });
    assert.deepEqual(cleanup, { movedHosts: [{ from: 'a', to: 'b' }] });
    assert.deepEqual(fileOnDisk().hosts, { b: RULE, keep: RULE2 });
    await sleep(300);
    // One for the setup POST in saveConfig, one for the move.
    assert.equal(s.frames.filter(f => f.event === 'ssh_rules_changed').length, 2);
    const last = await lastRulesAudit();
    assert.equal(last.via, 'admin');
    assert.ok(last.changes.includes('host a: removed') && last.changes.includes('host b: added'), JSON.stringify(last.changes));
  } finally { await s.close(); }
});

test('a renamed or removed backend stops at the save, before its rules move; the reload starts it again', async () => {
  const running = async () => (await gw.request('GET', '/admin/server/status')).json.backends.filter(b => b.state === 'up').map(b => b.backend).sort();
  const reload = async () => assert.equal((await gw.request('POST', '/admin/server/reload')).status, 200);
  const before = readFileSync(configFile(), 'utf8');
  try {
    const conf = (n, i) => sshConf(`192.0.2.${i + 20}`);
    const names = ['box', 'gone', 'keep', 'left', 'right'];
    writeFileSync(configFile(), JSON.stringify({ mcpServers: { ...Object.fromEntries(names.map((n, i) => [n, conf(n, i)])), other: SERVERS.other } }));
    await reload();
    assert.deepEqual(await running(), [...names, 'other'].sort());
    // Only the page's own next step, the reload, is missing here.
    const cleanup = await saveConfig(names, { box: { gatewayHost: true }, gone: RULE, left: RULE, right: RULE2 },
      { box2: 'box', keep: null, left: 'right', right: 'left' });
    assert.deepEqual(cleanup.removedHosts, ['gone']);
    assert.deepEqual(await running(), ['keep', 'other'], 'nothing runs under a name whose rules went elsewhere');
    await reload();
    assert.deepEqual(await running(), ['box2', 'keep', 'left', 'right']);
  } finally {
    writeFileSync(configFile(), before);
    await reload();
  }
});

test('a renamed backend keeps its gateway-host flag, and the audit shows both sides', async () => {
  const cleanup = await saveConfig(['a'], { a: { gatewayHost: true, ...RULE } }, { b: 'a' });
  assert.deepEqual(cleanup, { movedHosts: [{ from: 'a', to: 'b' }] });
  assert.deepEqual(fileOnDisk().hosts, { b: { gatewayHost: true, ...RULE } });
  assert.equal((await get()).json.hosts.find(h => h.name === 'b').gatewayHost, true);
  const { changes } = await lastRulesAudit();
  for (const want of ['host a: removed', 'host a: gateway host off', 'host b: added', 'host b: gateway host on']) {
    assert.ok(changes.includes(want), `missing "${want}" in ${JSON.stringify(changes)}`);
  }
});

test('a rename while the rules file is missing is saved, and the answer says the rules did not move', async () => {
  const renamed = async (hosts, after) => {
    writeFileSync(configFile(), JSON.stringify({ mcpServers: { a: sshConf('192.0.2.20') } }));
    assert.equal((await post({ version: 1, defaults: {}, groups: {}, hosts })).status, 200);
    unlinkSync(rulesPath);
    const p = await gw.request('POST', '/admin/config', { mcpServers: after });
    assert.equal(p.status, 200, p.text);
    assert.equal(existsSync(rulesPath), false, 'not written behind the admin\'s back');
    return p.json.sshRulesCleanup;
  };
  const b = { ...sshConf('192.0.2.20'), _originalKey: 'a' };
  const { error } = await renamed({ a: RULE }, { b });
  assert.match(error, /renamed: a -> b\)/);
  assert.match(error, /ssh_rules\.json is missing/);
  assert.match((await renamed({ a: RULE }, {})).error, /removed: a\)/, 'removed');
  assert.equal(await renamed({}, { b }), undefined, 'nothing to say when it had no entry');
  assert.equal((await post({ version: 1, defaults: {}, groups: {}, hosts: {} })).status, 200);
});

test('GET says which copy is running, and what a reload changes', async () => {
  const before = readFileSync(configFile(), 'utf8');
  const reload = async () => assert.equal((await gw.request('POST', '/admin/server/reload')).status, 200);
  const other = { ...fakeBackend('box', 'ssh-mcp', '--host', '192.0.2.20', '--user=ops'), lazy: true };
  const save = (box) => writeFileSync(configFile(), JSON.stringify({ mcpServers: { box } }));
  const box = async () => { const h = (await get()).json.hosts.find(x => x.name === 'box'); return [h.bundled, h.bundledAfterReload]; };
  try {
    save(other);
    await reload();
    assert.deepEqual(await box(), [false, undefined]);
    save(sshConf('192.0.2.20'));
    assert.deepEqual(await box(), [false, true], 'saved, not running yet');
    await reload();
    assert.deepEqual(await box(), [true, undefined]);
    save(other);
    assert.deepEqual(await box(), [true, false]);
    save({ ...sshConf('192.0.2.20'), active: false });
    await reload();
    assert.deepEqual(await box(), [true, undefined], 'not running: as saved');
  } finally {
    writeFileSync(configFile(), before);
    await reload();
  }
});

test('a rename to a name with spaces and punctuation keeps the entry', async () => {
  const cleanup = await saveConfig(['a'], { a: { gatewayHost: true } }, { 'web (prod): x': 'a' });
  assert.deepEqual(cleanup, { movedHosts: [{ from: 'a', to: 'web (prod): x' }] });
  assert.deepEqual(fileOnDisk().hosts, { 'web (prod): x': { gatewayHost: true } });
});

test('a rename to a name the rules file refuses loses only that entry', async () => {
  const cleanup = await saveConfig(['a', 'b', 'gone', 'keep'],
    { a: { gatewayHost: true }, b: { gatewayHost: true }, gone: {}, keep: { gatewayHost: true } },
    { 'a "x"': 'a', c: 'b', keep: null });
  assert.deepEqual(cleanup, { removedHosts: ['gone'], movedHosts: [{ from: 'b', to: 'c' }], refusedHosts: ['a "x"'] });
  assert.deepEqual(fileOnDisk().hosts, { c: { gatewayHost: true }, keep: { gatewayHost: true } });
  const { changes } = await lastRulesAudit();
  assert.ok(changes.includes('host a: removed') && changes.includes('host a: gateway host off'), JSON.stringify(changes));
});

test('a self-host backend whose name the rules file refuses is told to be renamed', async () => {
  writeFileSync(configFile(), JSON.stringify({ mcpServers: { 'my "gw"': sshConf('127.0.0.1') } }));
  assert.equal((await post({ version: 1, defaults: {}, groups: {}, hosts: {} })).status, 200);
  const g = await get();
  assert.deepEqual(g.json.selfHostWarnings, ['my "gw": --host=127.0.0.1 is this gateway. '
    + "Its name cannot be used in the SSH rules: rename it, then mark it as the gateway's own machine to protect the gateway's files."]);
  assert.equal(g.json.hosts[0].gatewayHost, false);
});

test('delete B and rename A to B in one save: B has the rules of A', async () => {
  const cleanup = await saveConfig(['a', 'b'], { a: RULE, b: RULE2 }, { b: 'a' });
  assert.deepEqual(cleanup, { removedHosts: ['b'], movedHosts: [{ from: 'a', to: 'b' }] });
  assert.deepEqual(fileOnDisk().hosts, { b: RULE });
});

test('delete B and rename A (no entry) to B: the old entry of B does not pass to A', async () => {
  const cleanup = await saveConfig(['a', 'b'], { b: RULE2 }, { b: 'a' });
  assert.deepEqual(cleanup, { removedHosts: ['b'] });
  assert.deepEqual(fileOnDisk().hosts, {});
});

test('rename A to B plus a new server named A (generated-key hint): the new A gets no rules', async () => {
  const cleanup = await saveConfig(['a'], { a: RULE }, { b: 'a', a: 'new_stdio_server_1' });
  assert.deepEqual(cleanup, { movedHosts: [{ from: 'a', to: 'b' }] });
  assert.deepEqual(fileOnDisk().hosts, { b: RULE });
});

test('delete A plus a new server named A (generated-key hint): the old rules are dropped', async () => {
  const cleanup = await saveConfig(['a'], { a: RULE }, { a: 'new_stdio_server_1' });
  assert.deepEqual(cleanup, { removedHosts: ['a'] });
  assert.deepEqual(fileOnDisk().hosts, {});
});

test('renaming onto an orphan entry: replaced when the backend brings rules, adopted when it brings none', async () => {
  assert.deepEqual(await saveConfig(['a'], { a: RULE, b: RULE2, far: {} }, { b: 'a' }),
    { movedHosts: [{ from: 'a', to: 'b' }], replacedHosts: ['b'] });
  assert.deepEqual(fileOnDisk().hosts, { b: RULE, far: {} }, 'an orphan at an untouched name stays');

  assert.equal(await saveConfig(['a'], { b: RULE2 }, { b: 'a' }), undefined);
  assert.deepEqual(fileOnDisk().hosts, { b: RULE2 });
});

test('swapping two backend names swaps their entries', async () => {
  const cleanup = await saveConfig(['a', 'b'], { a: RULE, b: RULE2 }, { b: 'a', a: 'b' });
  assert.deepEqual(cleanup.movedHosts.map(m => `${m.from}>${m.to}`).sort(), ['a>b', 'b>a']);
  assert.deepEqual(fileOnDisk().hosts, { a: RULE2, b: RULE });
});

test('a swap where only one backend has an entry moves just that one', async () => {
  await saveConfig(['a', 'b'], { a: RULE }, { b: 'a', a: 'b' });
  assert.deepEqual(fileOnDisk().hosts, { b: RULE });
});

test('a rename chain and a real removal in one save', async () => {
  const cleanup = await saveConfig(['a', 'b', 'gone'], { a: RULE, b: RULE2, gone: {} }, { b: 'a', c: 'b' });
  assert.deepEqual(cleanup.removedHosts, ['gone']);
  assert.equal(cleanup.movedHosts.length, 2);
  assert.deepEqual(fileOnDisk().hosts, { b: RULE, c: RULE2 });
});

test('a rename chain ending on an orphan entry: every entry follows its backend', async () => {
  const cleanup = await saveConfig(['a', 'b'], { a: RULE, b: RULE2, c: {} }, { b: 'a', c: 'b' });
  assert.deepEqual(cleanup, { movedHosts: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }], replacedHosts: ['c'] });
  assert.deepEqual(fileOnDisk().hosts, { b: RULE, c: RULE2 });
});

test('two backends claiming one origin: the first gets the entry', async () => {
  const cleanup = await saveConfig(['a'], { a: RULE }, { b: 'a', c: 'a' });
  assert.deepEqual(cleanup, { movedHosts: [{ from: 'a', to: 'b' }] });
  assert.deepEqual(fileOnDisk().hosts, { b: RULE });
});

test('two claimants, one still under its own name: that one keeps the entry, whatever the order', async () => {
  assert.equal(await saveConfig(['a'], { a: RULE }, { b: 'a', a: null }), undefined);
  assert.deepEqual(fileOnDisk().hosts, { a: RULE });
});

test('an _originalKey whose backend is still there is a copy, not a rename', async () => {
  assert.equal(await saveConfig(['a'], { a: RULE }, { a: null, b: 'a' }), undefined);
  assert.deepEqual(fileOnDisk().hosts, { a: RULE });
});

test('config save whose mcpServers is not a plain object skips the cleanup', async () => {
  for (const mcpServers of [[], null, 'x', undefined]) {
    writeFileSync(configFile(), JSON.stringify({ mcpServers: { a: sshConf('192.0.2.20') } }));
    assert.equal((await post({ version: 1, defaults: {}, groups: {}, hosts: { a: RULE } })).status, 200);
    const p = await gw.request('POST', '/admin/config', { mcpServers });
    if (p.status === 200) assert.equal(p.json.sshRulesCleanup, undefined);
    assert.deepEqual(fileOnDisk().hosts, { a: RULE }, JSON.stringify(mcpServers));
  }
});

test('GET with an unparseable mcp_server.json gives configError, no orphans, and no config text', async () => {
  assert.equal((await post({ version: 1, defaults: {}, groups: {}, hosts: { a: RULE } })).status, 200);
  writeFileSync(configFile(), '{"mcpServers": hunter2secret }');
  const g = await get();
  assert.equal(g.status, 200, g.text);
  assert.match(g.json.configError, /mcp_server\.json/);
  assert.deepEqual(g.json.orphans, []);
  assert.deepEqual(g.json.hosts, []);
  assert.deepEqual(g.json.rules.hosts, { a: RULE });
  assert.ok(!g.text.includes('hunter2') && !gw.output().includes('hunter2'), 'config text is never quoted');
  unlinkSync(configFile()); // absent: no backends, not an error
  const none = await get();
  assert.equal(none.json.configError, undefined);
  assert.deepEqual(none.json.orphans, ['a']);
});

test('GET with a missing or non-object mcpServers gives configError and no orphans', async () => {
  assert.equal((await post({ version: 1, defaults: {}, groups: {}, hosts: { a: RULE } })).status, 200);
  for (const config of [{ mcpServers: [] }, { mcpServers: null }, { mcpServers: 'x' }, {}, null, []]) {
    writeFileSync(configFile(), JSON.stringify(config));
    const g = await get();
    assert.equal(g.status, 200, g.text);
    assert.match(g.json.configError ?? '', /mcpServers/, JSON.stringify(config));
    assert.deepEqual(g.json.orphans, []);
  }
  writeFileSync(configFile(), JSON.stringify({ mcpServers: {} }));
  const empty = await get();
  assert.equal(empty.json.configError, undefined);
  assert.deepEqual(empty.json.orphans, ['a']);
});

test('isSelfHost recognises every spelling of this gateway', async (t) => {
  const real = { hostname: os.hostname, networkInterfaces: os.networkInterfaces };
  t.after(() => Object.assign(os, real));
  const { isSelfHost } = await import('../build/selfHost.js');
  os.hostname = () => 'GwBox';
  os.networkInterfaces = () => ({ eth0: [{ address: '192.0.2.77' }, { address: 'fe80::abcd%eth0' }, { address: '2001:db8::5' }] });
  for (const h of ['localhost', 'LOCALHOST.', '127.0.0.1', '127.8.9.10', '127.1', '0.0.0.0', '::', '::1', '[::1]', '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:192.0.2.77', '192.0.2.77', 'fe80::abcd', 'fe80::abcd%eth1', '2001:0db8:0:0:0:0:0:5',
    'gwbox', 'gwbox.example.com', 'GWBOX.']) assert.equal(isSelfHost(h), true, h);
  for (const h of ['localhost.localdomain', 'ip6-localhost', 'ip6-loopback', 'db.localhost']) assert.equal(isSelfHost(h), true, h);
  for (const h of [undefined, null, 5, {}, ['localhost']]) assert.equal(isSelfHost(h), false, String(h));
  for (const h of ['notlocalhost', 'localhost.example.com', '', ' ', '192.0.2.78', '::ffff:192.0.2.78', '2001:db8::6', 'gwbox2', 'web.gwbox', '128.0.0.1', 'example.com']) assert.equal(isSelfHost(h), false, h);

  os.hostname = () => 'gwbox.example.com';
  assert.equal(isSelfHost('gwbox'), true);
  assert.equal(isSelfHost('gwbox.example.org'), false);

  os.networkInterfaces = () => { throw new Error('denied'); };
  assert.equal(isSelfHost('127.0.0.1'), true);
  assert.equal(isSelfHost('gwbox'), true);
  assert.equal(isSelfHost('192.0.2.77'), false);

  os.hostname = () => { throw new Error('denied'); };
  assert.equal(isSelfHost('gwbox'), false);
  assert.equal(isSelfHost('localhost'), true);
});

test('selfHostArg finds this gateway among the profiles of a --config file', async (t) => {
  const { selfHostArg } = await import('../build/selfHost.js');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'self-toml-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ssh.toml');
  const profile = (name, host) => `[[profiles]]\nname = "${name}"\nhost = ${host}\nuser = "ops"\n`;
  const found = (text, args = [`--config=${file}`]) => { writeFileSync(file, text); return selfHostArg(args); };
  const self = found(profile('a', '"192.0.2.9"') + profile('b', "'127.0.0.1' # here"));
  assert.equal(self.value, '127.0.0.1');
  assert.equal(self.written, `--config=${file} with host 127.0.0.1`);
  assert.equal(self.reason, 'loopback');
  assert.equal(found(profile('a', '"192.0.2.9"')), null);
  assert.equal(found('host = "127.0.0.1"\n[other]\nhost = "127.0.0.1"\n' + profile('a', '"192.0.2.9"') + '[profiles.jump]\nhost = "127.0.0.1"\n'), null, 'only the host of a profile');
  assert.equal(found(profile('a', '"127.0.0.1"') + '#'.repeat(256 * 1024)), null, 'too large: not read');
  assert.equal(found(profile('a', '"192.0.2.9"'), ['--host=127.0.0.1', `--config=${file}`]), null, '--config wins, as in ssh-mcp');
  assert.equal(selfHostArg(['--config=/nonexistent/ssh.toml']), null);
  assert.equal(selfHostArg(['--config']), null);
});

// --- POST /admin/ssh-settings: "ssh" in tool_policy.json ---------------------

const policyPath = () => path.join(gw.dir, 'config', 'tool_policy.json');

test('ssh-settings: without a policy file, a save makes one holding only "ssh"', async () => {
  if (existsSync(policyPath())) unlinkSync(policyPath());
  const r = await gw.request('POST', '/admin/ssh-settings', { multiLineCommands: true });
  assert.equal(r.status, 200, r.text);
  assert.ok(r.headers.get('x-config-revision'));
  assert.deepEqual(JSON.parse(readFileSync(policyPath(), 'utf8')), { ssh: { multiLineCommands: true } });
  const g = await gw.request('GET', '/admin/ssh-settings');
  assert.equal(g.headers.get('cache-control'), 'no-store');
  assert.deepEqual(g.json, { multiLineCommands: true });
});

test('ssh-settings: a save keeps every other key and its order', async () => {
  const before = { default: { allow: ['*'] }, ssh: { multiLineCommands: true }, users: { bot: { deny: ['x/*'] } }, trifecta: { mode: 'off' } };
  writeFileSync(policyPath(), JSON.stringify(before, null, 2));
  await sleep(30);
  const r = await gw.request('POST', '/admin/ssh-settings', { multiLineCommands: false });
  assert.equal(r.status, 200, r.text);
  const after = JSON.parse(readFileSync(policyPath(), 'utf8'));
  assert.deepEqual(Object.keys(after), Object.keys(before));
  assert.deepEqual(after, { ...before, ssh: { multiLineCommands: false } });
  assert.deepEqual((await gw.request('GET', '/admin/ssh-settings')).json, { multiLineCommands: false });
});

test('ssh-settings: anything but true or false is refused, and nothing is written', async () => {
  const text = readFileSync(policyPath(), 'utf8');
  for (const body of [{ multiLineCommands: 'true' }, { multiLineCommands: 1 }, {}, { multiLineCommands: null }]) {
    const r = await gw.request('POST', '/admin/ssh-settings', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, /"multiLineCommands" must be true or false/);
  }
  assert.equal(readFileSync(policyPath(), 'utf8'), text);
});

test('ssh-settings: admins only', async () => {
  const r = await fetch(`${gw.base}/admin/ssh-settings`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Api-Key': USER_TOKEN }, body: '{"multiLineCommands":true}' });
  assert.ok(r.status === 401 || r.status === 403, String(r.status));
});
