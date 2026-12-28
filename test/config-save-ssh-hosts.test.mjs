// A server-config save that renames or removes SSH backends (POST /admin/config,
// src/adminApi.ts): no reload running beside it, and no write that fails, may let
// a host run without its own SSH rules or gateway mark. Faults and races are
// placed with test/fixtures/fs-hooks.mjs.
//
// Needs the build and the bundled ssh-mcp build (npm run build), then:
//   node --test test/config-save-ssh-hosts.test.mjs
import http from 'node:http';
import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { fakeBundled } from './fixtures/gateway.mjs';
import { startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';

const HOOKS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fs-hooks.mjs');
const LIMIT = { timeout: 60_000 }; // a deadlock must fail, not hang
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const conf = (ip) => fakeBundled([`--host=${ip}`, '--user=ops'], { lazy: true });
const SERVERS = { box: conf('192.0.2.10'), keep: conf('192.0.2.11') };
const MARK = { gatewayHost: true, builtin: { mkfs: false } };

const hooks = mkdtempSync(path.join(tmpdir(), 'cfg-hooks-'));
const hook = (name) => path.join(hooks, name);
let gw;
const configFile = () => path.join(gw.dir, 'config', 'mcp_server.json');
const rulesFile = () => path.join(gw.dir, 'config', 'ssh_rules.json');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

test.before(async () => {
  gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD, PATCHBAY_TEST_HOOKS: hooks,
    MCP_BACKEND_RECONNECT_BASE_MS: '50', NODE_OPTIONS: `--import=${pathToFileURL(HOOKS).href}` }, { prefix: 'cfg-save-', mcpServers: SERVERS });
  assert.equal((await gw.login()).status, 200);
});
test.after(async () => {
  await gw?.stop();
  rmSync(hooks, { recursive: true, force: true });
});

const reload = () => gw.request('POST', '/admin/server/reload');
const running = async () => (await gw.request('GET', '/admin/server/status')).json.backends.filter(b => b.state === 'up').map(b => b.backend).sort();
async function until(what, ok, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    assert.ok(Date.now() < end, `${what} did not happen within ${ms} ms`);
    await sleep(20);
  }
}

/** Both hosts running, `box` marked and with a rule of its own. */
async function start() {
  for (const f of readdirSync(hooks)) unlinkSync(hook(f));
  writeFileSync(configFile(), JSON.stringify({ mcpServers: SERVERS }));
  const saved = await gw.request('POST', '/admin/ssh-rules', { version: 1, defaults: {}, groups: {}, hosts: { box: MARK } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal((await reload()).status, 200);
  assert.deepEqual(await running(), ['box', 'keep']);
}
/** The save the page sends when `box` is renamed to `box2`. */
const rename = () => gw.request('POST', '/admin/config', { mcpServers: { box2: { ...SERVERS.box, _originalKey: 'box' }, keep: SERVERS.keep } });
const hold = (point) => writeFileSync(hook(`hold-${point}`), '');
const release = (point) => unlinkSync(hook(`hold-${point}`));
const held = (point) => until(`reaching ${point}`, () => existsSync(hook(`at-${point}`)));

/** The rule of this file: whatever runs under a name of that machine has its entry there. */
async function assertCovered(when) {
  const { hosts } = readJson(rulesFile());
  for (const name of await running()) if (name.startsWith('box')) assert.deepEqual(hosts[name], MARK, `${name} runs without its rules ${when}`);
}
async function assertRenamed() {
  assert.deepEqual(readJson(rulesFile()).hosts, { box2: MARK });
  assert.deepEqual(Object.keys(readJson(configFile()).mcpServers), ['box2', 'keep']);
  assert.equal((await reload()).status, 200);
  assert.deepEqual(await running(), ['box2', 'keep']);
}

test('order: the new rules are ready, then the old host stops, then the rules move; only then a reload runs', LIMIT, async () => {
  await start();
  hold('rules-commit');
  const save = rename();
  await held('rules-commit');
  assert.deepEqual(await running(), ['keep'], 'stopped before its rules move');
  assert.deepEqual(readJson(rulesFile()).hosts, { box: MARK });
  let reloaded = false;
  const during = reload().then(() => { reloaded = true; });
  await sleep(300);
  assert.equal(reloaded, false, 'the reload waits for the save');
  assert.deepEqual(await running(), ['keep']);
  release('rules-commit');
  assert.equal((await save).status, 200);
  await during;
  assert.deepEqual(await running(), ['box2', 'keep']);
  await assertRenamed();
});

test('a reload that read the config before the rename does not bring the old name back', LIMIT, async () => {
  await start();
  hold('reload-read');
  const slow = reload();
  await held('reload-read');
  const save = rename();
  await sleep(300);
  release('reload-read');
  assert.equal((await slow).status, 200);
  const saved = await save;
  assert.equal(saved.status, 200, saved.text);
  await assertCovered('after both');
  assert.deepEqual(await running(), ['keep'], 'the reload the page asks for next starts the new name');
  await assertRenamed();
});

test('a reload while the save looks up its rules does not start the new name before they moved', LIMIT, async () => {
  await start();
  hold('rules-read');
  const save = rename();
  await held('rules-read');
  // It may finish now, or wait for the save: both are fine.
  const during = reload();
  await Promise.race([during, sleep(1500)]);
  await assertCovered('during the save');
  release('rules-read');
  assert.equal((await save).status, 200);
  assert.equal((await during).status, 200);
  await assertCovered('after the save');
  await assertRenamed();
});

test('a save without a rename does not wait for a slow reload', LIMIT, async () => {
  await start();
  hold('reload-read');
  const slow = reload();
  await held('reload-read');
  const saved = await gw.request('POST', '/admin/config', { mcpServers: { ...SERVERS, extra: conf('192.0.2.12') } });
  assert.equal(saved.status, 200, saved.text);
  assert.ok(existsSync(hook('hold-reload-read')), 'answered while the reload still runs');
  release('reload-read');
  assert.equal((await slow).status, 200);
});

for (const [point, what] of [['rules-write', 'the new rules cannot be written'], ['rules-commit', 'the new rules cannot replace the old ones'],
  ['config-write', 'the config cannot be written'], ['config-commit', 'the config cannot be replaced']]) {
  test(`${what}: the save says so, nothing is changed, and the old host runs with its rules`, LIMIT, async () => {
    await start();
    const before = [readFileSync(configFile(), 'utf8'), readFileSync(rulesFile(), 'utf8')];
    writeFileSync(hook(`fail-${point}`), '');
    const saved = await rename();
    assert.equal(saved.status, 500, saved.text);
    assert.match(saved.json.error, /not saved|nothing was saved/i);
    assert.match(saved.json.error, /no space left/);
    assert.deepEqual([readFileSync(configFile(), 'utf8'), readFileSync(rulesFile(), 'utf8')], before);
    if (point.endsWith('write')) assert.deepEqual(await running(), ['box', 'keep'], 'never stopped');
    else await until('box running again', async () => (await running()).includes('box'));
    assert.deepEqual(readdirSync(path.join(gw.dir, 'config')).filter(f => f.includes('.tmp')), [], 'no temp file is left');
    unlinkSync(hook(`fail-${point}`));
    assert.equal((await rename()).status, 200, 'the same save works once the disk does');
    await assertRenamed();
  });
}

// Held after the save has checked both files and before it stops the old host.
for (const [what, file, edited] of [
  ['mcp_server.json', configFile, { mcpServers: { ...SERVERS, extra: conf('192.0.2.12') } }],
  ['ssh_rules.json', rulesFile, { version: 1, defaults: { builtin: { 'fork-bomb': false } }, groups: {}, hosts: { box: MARK } }],
]) {
  test(`${what} edited by hand while the old host stops: the edit stays, nothing is saved, the host runs again`, LIMIT, async () => {
    await start();
    const other = file === configFile ? rulesFile : configFile;
    const before = readFileSync(other(), 'utf8');
    hold('rules-write');
    const save = rename();
    await held('rules-write');
    const text = JSON.stringify(edited);
    writeFileSync(file(), text);
    release('rules-write');
    const saved = await save;
    assert.equal(readFileSync(file(), 'utf8'), text, 'the edit is still there');
    assert.equal(readFileSync(other(), 'utf8'), before);
    assert.equal(saved.status, 500, saved.text);
    assert.match(saved.json.error, /^Nothing was saved: /);
    assert.ok(saved.json.error.includes(`${what} was changed on the gateway meanwhile`), saved.json.error);
    await until('box running again', async () => (await running()).includes('box'));
    await assertCovered('after the refused save');
    assert.equal((await reload()).status, 200);
    await assertCovered('after a reload');
  });
}

test('mcp_server.json edited by hand just before a failed save puts the old one back: the edit stays', LIMIT, async () => {
  await start();
  hold('rules-commit');
  const save = rename();
  await held('rules-commit');
  const text = JSON.stringify({ mcpServers: { ...SERVERS, extra: conf('192.0.2.12') } });
  writeFileSync(configFile(), text);
  writeFileSync(hook('fail-rules-commit'), '');
  release('rules-commit');
  const saved = await save;
  assert.equal(readFileSync(configFile(), 'utf8'), text);
  assert.equal(saved.status, 500, saved.text);
  assert.match(saved.json.error, /mcp_server\.json was changed on the gateway meanwhile and is left as it is/);
  await until('box running again', async () => (await running()).includes('box'));
  await assertCovered('after the failed save');
});

test('the rules cannot be replaced and the old config cannot be put back: the error says so, and the old host stays stopped', LIMIT, async () => {
  await start();
  hold('rules-commit');
  const save = rename();
  await held('rules-commit'); // the config has been replaced
  for (const point of ['rules-commit', 'config-write']) writeFileSync(hook(`fail-${point}`), '');
  release('rules-commit');
  const saved = await save;
  assert.equal(saved.status, 500, saved.text);
  assert.match(saved.json.error, /^The configuration was saved, but .*Putting the old configuration back failed too.*old backends are stopped/);
  assert.deepEqual(Object.keys(readJson(configFile()).mcpServers), ['box2', 'keep']);
  assert.deepEqual(readJson(rulesFile()).hosts, { box: MARK });
  await sleep(500); // ten times the wait before a reconnect
  assert.deepEqual(await running(), ['keep']);
});

test('a mcp_server.json that is a link stays one, and its file keeps its mode', { ...LIMIT, skip: process.platform === 'win32' && 'POSIX links and modes' }, async () => {
  await start();
  const target = path.join(gw.dir, 'linked.json');
  renameSync(configFile(), target);
  symlinkSync(target, configFile());
  chmodSync(target, 0o640);
  try {
    assert.equal((await rename()).status, 200);
    assert.ok(lstatSync(configFile()).isSymbolicLink());
    assert.equal(statSync(target).mode & 0o777, 0o640);
    assert.deepEqual(Object.keys(readJson(target).mcpServers), ['box2', 'keep']);
  } finally {
    unlinkSync(configFile());
    renameSync(target, configFile());
  }
});

test('rules saved while the rename waits are kept: they move too', LIMIT, async () => {
  await start();
  hold('reload-read');
  const slow = reload();
  await held('reload-read');
  const save = rename();
  await sleep(200);
  const rules = { version: 1, defaults: { builtin: { 'fork-bomb': false } }, groups: {}, hosts: { box: MARK } };
  assert.equal((await gw.request('POST', '/admin/ssh-rules', rules)).status, 200);
  release('reload-read');
  await slow;
  assert.equal((await save).status, 200);
  assert.deepEqual(readJson(rulesFile()), { ...rules, hosts: { box2: MARK } });
});

test('a config changed while the rename waits: 409, and nothing is changed', LIMIT, async () => {
  await start();
  const revision = (await gw.request('GET', '/admin/config')).headers.get('x-config-revision');
  hold('reload-read');
  const slow = reload();
  await held('reload-read');
  const save = gw.request('POST', '/admin/config', { mcpServers: { box2: { ...SERVERS.box, _originalKey: 'box' }, keep: SERVERS.keep } }, { 'X-Config-Revision': revision });
  await sleep(200);
  const other = { mcpServers: { ...SERVERS, extra: conf('192.0.2.12') } };
  writeFileSync(configFile(), JSON.stringify(other));
  release('reload-read');
  await slow;
  const saved = await save;
  assert.equal(saved.status, 409, saved.text);
  assert.deepEqual(readJson(configFile()), other);
  assert.deepEqual(readJson(rulesFile()).hosts, { box: MARK });
  assert.ok((await running()).includes('box'));
});

test('a rename whose page has gone while it waited changes nothing', LIMIT, async () => {
  await start();
  const cookie = (await gw.login()).headers.get('set-cookie').split(';')[0];
  hold('reload-read');
  const slow = reload();
  await held('reload-read');
  // Not fetch: on Windows its hang-up sometimes never reached the gateway, which still had the
  // connection as open, so it could not know. This one, like a browser's, does.
  const save = http.request(`${gw.base}/admin/config`, { method: 'POST', agent: false, headers: { cookie, 'content-type': 'application/json' } });
  save.on('error', () => undefined);
  save.end(JSON.stringify({ mcpServers: { box2: { ...SERVERS.box, _originalKey: 'box' }, keep: SERVERS.keep } }));
  await sleep(300);
  save.destroy();
  await sleep(100);
  release('reload-read');
  await slow;
  await until('the save giving up', () => /the page did not wait/.test(gw.output()));
  assert.deepEqual(readJson(rulesFile()).hosts, { box: MARK });
  assert.ok('box' in readJson(configFile()).mcpServers);
  assert.deepEqual(await running(), ['box', 'keep']);
});
