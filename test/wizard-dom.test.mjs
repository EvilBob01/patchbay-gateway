// Offline DOM test for the Add Server wizard (public/wizard.js), run in jsdom on
// the real admin page: the SSH host entry it builds must start a pinned ssh-mcp
// with --disableApproval. A bare "ssh-mcp" started npm's latest, which asks the
// client to approve destructive commands and uploads; the gateway doesn't pass
// that on, so those calls always failed with APPROVAL_UNAVAILABLE.
//
// Run from the repo root:  node --test test/wizard-dom.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { maskConfigSecrets, mergeConfigSecrets } from '../build/configSecrets.js';
import * as rs from '../backends/ssh-mcp/build/patchbay/rule-set.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/** The admin page with only the wizard script loaded; returns the Review step's JSON. */
async function reviewFor(fields) {
  const html = readFileSync(path.join(PUBLIC, 'index.html'), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://127.0.0.1/admin/' });
  const w = dom.window;
  w.HTMLElement.prototype.focus = () => {};
  w.eval(readFileSync(path.join(PUBLIC, 'wizard.js'), 'utf8'));
  // wizard.js wires its buttons on DOMContentLoaded.
  if (w.document.readyState === 'loading') await new Promise(r => w.document.addEventListener('DOMContentLoaded', r));
  const $ = (id) => w.document.getElementById(id);
  w.openWizard();
  $('wz-name').value = 'web01';
  $('wz-next').click();
  for (const [id, v] of Object.entries(fields)) $(id).value = v;
  $('wz-next').click();
  $('wz-next').click();
  assert.equal($('wizard-error').textContent, '', 'no validation error');
  return JSON.parse($('wz-review').value).web01;
}

test('wizard: an SSH host runs a pinned ssh-mcp with --disableApproval', async () => {
  const conf = await reviewFor({ 'wz-host': '192.0.2.10', 'wz-user': 'ops', 'wz-key': '/var/lib/patchbay/.ssh/id_ed25519', 'wz-group': 'dev' });
  assert.equal(conf.command, 'npx');
  assert.equal(conf.args[0], '-y');
  assert.match(conf.args[1], /^ssh-mcp@\d+\.\d+\.\d+$/, `pinned spec, got ${conf.args[1]}`);
  assert.ok(conf.args.includes('--disableApproval'), 'approval prompts off');
  assert.ok(conf.args.includes('--group=dev'));
  assert.ok(conf.args.includes('--host=192.0.2.10'));
});

test('the Servers tab blank SSH template pins the same ssh-mcp version', async () => {
  const conf = await reviewFor({ 'wz-host': 'h', 'wz-user': 'u', 'wz-key': '/k', 'wz-group': 'prod' });
  const script = readFileSync(path.join(PUBLIC, 'script.js'), 'utf8');
  assert.ok(script.includes(`"${conf.args[1]}"`), `script.js template uses ${conf.args[1]}`);
  assert.equal(script.match(/"ssh-mcp"/g), null, 'no unpinned ssh-mcp in script.js');
});

// --- The bundled ssh-mcp: entry, legacy flag, rule group ---
// The real scripts on the real page, with a fake gateway that validates the
// rules file with the bundled ssh-mcp's own module.
const ENTRY = '/opt/patchbay/backends/ssh-mcp/build/index.js';
const EMPTY = { version: 1, defaults: {}, groups: {}, hosts: {} };
const SSH = { 'wz-host': '192.0.2.10', 'wz-user': 'ops', 'wz-key': '/keys/id_ed25519', 'wz-group': 'dev' };
const FLAGS = ['--host=192.0.2.10', '--port=22', '--user=ops', '--key=/keys/id_ed25519', '--maxChars=none', '--timeout=600000', '--group=dev', '--disableApproval'];
const clone = (v) => JSON.parse(JSON.stringify(v));
const flush = async () => { for (let i = 0; i < 15; i++) await new Promise(r => setImmediate(r)); };

async function gatewayPage({ built = true, rules = { ...EMPTY, groups: { cluster: {} } }, view = {}, scripts = [] } = {}) {
  const g = { config: { mcpServers: {} }, rules: clone(rules), rev: 1, view, log: [], onConfigSave: null, rulesAnswer: null };
  const answer = (method, url, body, headers) => {
    if (url === '/admin/config') {
      if (method === 'GET') return { body: g.config };
      if (g.saveHeld) return g.saveHeld.then(() => { g.config = mergeConfigSecrets(body, g.config); return { body: { success: true, config: maskConfigSecrets(g.config) } }; });
      if (g.configStatus) return { status: g.configStatus, body: { error: 'This file changed on the gateway.' } };
      g.config = body; g.onConfigSave?.();
      return { body: { success: true, config: body } };
    }
    if (url === '/admin/server/reload') return g.onReload?.() ?? { body: { success: true } };
    if (url === '/admin/features') return { body: { bundledSshMcp: { built, entry: ENTRY, version: '2.35.0' } } };
    if (url === '/admin/ssh-rules') {
      const special = g.rulesAnswer?.(method);
      if (special instanceof Error) throw special;
      if (special) return special;
      if (method === 'GET') return { body: { exists: true, rules: g.rules, hosts: [], ...g.view } };
      if (headers['X-Config-Revision'] !== String(g.rev)) return { status: 409, body: { error: 'This file changed on the gateway after this page loaded it. Reload the page.' } };
      try { g.rules = clone(rs.validateRulesFile(body)); } catch (e) { return { status: 400, body: { error: e.message } }; }
      g.rev++;
      return { body: { success: true, revision: String(g.rev) } };
    }
    return { status: 404, body: {} };
  };
  const dom = new JSDOM(readFileSync(path.join(PUBLIC, 'index.html'), 'utf8'), { runScripts: 'outside-only', url: 'http://127.0.0.1/admin/' });
  const w = dom.window;
  const $ = (id) => w.document.getElementById(id);
  w.console.log = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.EventSource = class { addEventListener() {} close() {} };
  if (scripts.includes('script.js')) test.after(() => w.close()); // it waits for its live connection
  w.adminFeatures = { bundledSshMcp: { built, entry: ENTRY, version: '2.35.0' } };
  w.fetch = async (url, opts = {}) => {
    const method = opts.method ?? 'GET';
    const body = opts.body === undefined ? undefined : JSON.parse(opts.body);
    g.log.push({ method, url: String(url), body });
    const r = await answer(method, String(url), body, opts.headers ?? {});
    const status = r.status ?? 200;
    const text = JSON.stringify(r.body);
    return { ok: status < 300, status, statusText: '', headers: { get: (n) => (/x-config-revision/i.test(n) ? (String(url) === '/admin/ssh-rules' ? String(g.rev) : 'cfg-rev') : null) }, json: async () => JSON.parse(text) };
  };
  await flush(); // DOMContentLoaded
  for (const f of ['html.js', 'ssh-policy.js', 'servers.js', 'wizard.js', 'locks.js', 'ssh-rules.js', ...scripts]) w.eval(readFileSync(path.join(PUBLIC, f), 'utf8'));
  const reloads = [];
  if (!scripts.includes('script.js')) {
    w.triggerReload = async () => { reloads.push(g.log.length); };
    await w.loadServerConfig();
    w.initializeServerSaveListener();
  }
  await flush();
  const p = {
    g, w, $, reloads,
    posts: (url) => g.log.filter(x => x.method === 'POST' && x.url === url),
    note: () => $('server-save-note').textContent,
    pick(value) { $('wz-rule-group').value = value; $('wz-rule-group').dispatchEvent(new w.Event('change', { bubbles: true })); },
    /** Open the wizard and fill steps 1 and 2; `more` runs on step 2. */
    async fill(more = () => {}, name = 'web01') {
      w.openWizard();
      await flush();
      $('wz-name').value = name;
      $('wz-next').click();
      for (const [id, v] of Object.entries(SSH)) $(id).value = v;
      more();
      $('wz-next').click();
    },
    review() { $('wz-next').click(); return JSON.parse($('wz-review').value); },
    async finish() { $('wz-next').click(); $('wz-finish').click(); await flush(); },
  };
  return p;
}

test('wizard writes the bundled entry and flags, no npx', async () => {
  const p = await gatewayPage();
  await p.fill();
  assert.match(p.$('wz-ssh-copy').textContent, /bundled.*2\.35\.0/);
  const shown = p.review().web01;
  assert.equal(shown.command, 'node');
  assert.deepEqual(shown.args, [ENTRY, ...FLAGS]);
  await p.finish();
  const saved = p.posts('/admin/config')[0].body.mcpServers.web01;
  assert.equal(saved.command, 'node');
  assert.deepEqual(saved.args, [ENTRY, ...FLAGS]);
  assert.equal(p.posts('/admin/ssh-rules').length, 0, 'no group picked: the rules are not touched');
  assert.equal(p.note(), '');
});

test('wizard legacy checkbox adds --legacy-algorithms', async () => {
  const p = await gatewayPage();
  await p.fill(() => { p.$('wz-legacy').checked = true; });
  assert.deepEqual(p.review().web01.args, [ENTRY, ...FLAGS, '--legacy-algorithms']);
  p.w.openWizard();
  assert.equal(p.$('wz-legacy').checked, false, 'reset for the next server');
});

test('wizard falls back to npx when bundled is not built', async () => {
  const p = await gatewayPage({ built: false });
  await p.fill(() => {
    assert.equal(p.w.document.querySelector('.wz-bundled-fields').style.display, 'none');
    p.$('wz-legacy').checked = true; // hidden: must not reach a copy that has no such flag
  });
  assert.match(p.$('wz-ssh-copy').textContent, /2\.19\.0/);
  const conf = p.review().web01;
  assert.equal(conf.command, 'npx');
  assert.deepEqual(conf.args, ['-y', 'ssh-mcp@2.19.0', '--', ...FLAGS]);
  assert.equal(p.g.log.filter(x => x.url === '/admin/ssh-rules').length, 0);
});

test('wizard rule group posts hosts entry', async () => {
  const p = await gatewayPage({ rules: { ...EMPTY, groups: { cluster: {} }, hosts: { web01: { builtin: { mkfs: false } }, db01: { group: 'cluster' } } } });
  await p.fill(() => {
    assert.deepEqual([...p.$('wz-rule-group').options].map(o => o.textContent), ['None', 'cluster', 'New group…']);
    p.pick('group:cluster');
  });
  p.$('wz-next').click();
  assert.match(p.$('wz-review-group').textContent, /cluster/);
  // Another admin's change between opening the wizard and saving must survive.
  p.g.onConfigSave = () => { p.g.rules.defaults = { builtin: { 'fork-bomb': false } }; p.g.rev = 7; };
  p.$('wz-finish').click(); await flush();
  const at = (m, u) => p.g.log.findLastIndex(x => x.method === m && x.url === u);
  assert.ok(at('POST', '/admin/config') < at('GET', '/admin/ssh-rules'), 'the rules are read after the server save');
  assert.ok(at('GET', '/admin/ssh-rules') < at('POST', '/admin/ssh-rules'));
  assert.deepEqual(p.posts('/admin/ssh-rules').map(x => x.body), [{
    version: 1, defaults: { builtin: { 'fork-bomb': false } }, groups: { cluster: {} },
    hosts: { web01: { builtin: { mkfs: false }, group: 'cluster' }, db01: { group: 'cluster' } },
  }]);
  assert.ok(p.reloads[0] > at('POST', '/admin/ssh-rules'), 'the group is set before the backend starts');
  assert.match(p.note(), /web01 is in rule group cluster/);
});

test('wizard rule group: a new name is created with the host in it', async () => {
  const p = await gatewayPage();
  await p.fill(() => {
    assert.equal(p.$('wz-rule-group-new-field').style.display, 'none');
    p.pick('new');
    assert.equal(p.$('wz-rule-group-new-field').style.display, 'block');
    p.$('wz-next').click();
    assert.match(p.$('wizard-error').textContent, /name for the new rule group/);
    p.$('wz-rule-group-new').value = 'cluster';
    p.$('wz-next').click();
    assert.match(p.$('wizard-error').textContent, /already a rule group cluster/);
    p.$('wz-rule-group-new').value = ' new ';
  });
  await p.finish();
  assert.deepEqual(p.g.rules, { ...EMPTY, groups: { cluster: {}, new: {} }, hosts: { web01: { group: 'new' } } });
});

test('wizard rule group: a name the validator refuses shows its message; the server stays saved', async () => {
  const full = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`g${i}`, {}]));
  for (const [name, message, groups] of [['__proto__', /group names are letters, digits/], ['a b', /group names are letters, digits/], ['x'.repeat(65), /1 to 64 characters/], ['one-more', /over the limit of 100/, full]]) {
    const p = await gatewayPage({ rules: { ...EMPTY, groups: groups ?? {} } });
    await p.fill(() => { p.pick('new'); p.$('wz-rule-group-new').value = name; });
    await p.finish();
    assert.ok(p.g.config.mcpServers.web01, 'server saved');
    assert.match(p.note(), message, name);
    assert.match(p.note(), /web01 is saved.*was not set.*SSH rules tab/, name);
    assert.deepEqual(p.g.rules.hosts, {});
    assert.equal(p.reloads.length, 1, 'the server is still started');
  }
});

test('wizard rule group: every failed rules save leaves the server saved and says where to set the group', async () => {
  const cases = {
    '409': [(m) => (m === 'POST' ? { status: 409, body: { error: 'stale' } } : null), /was not set.*changed/],
    'read fails': [() => ({ status: 503, body: { error: 'rule set unavailable' } }), /was not set.*rule set unavailable/],
    'no answer to the read': [() => new Error('gone'), /was not set.*gone/],
    'no answer to the save': [(m) => (m === 'POST' ? new Error('gone') : null), /not known whether.*gone/],
    'a 502 page for the save': [(m) => (m === 'POST' ? { status: 502, body: null } : null), /not known whether.*502/],
    'file gone': [(m) => (m === 'GET' ? { body: { exists: false, neverValid: true, rules: EMPTY, hosts: [] } } : null), /was not set.*no valid rules file/],
    'file invalid, last good copy shown': [(m) => (m === 'GET' ? { body: { exists: true, fileError: 'bad', rules: EMPTY, hosts: [] } } : null), /was not set.*no valid rules file/],
    'group gone': [(m) => (m === 'GET' ? { body: { exists: true, rules: EMPTY, hosts: [] } } : null), /was not set.*no rule group cluster any more/],
  };
  for (const [label, [rulesAnswer, message]] of Object.entries(cases)) {
    const p = await gatewayPage();
    await p.fill(() => p.pick('group:cluster'));
    p.g.rulesAnswer = rulesAnswer;
    await p.finish();
    assert.ok(p.g.config.mcpServers.web01, `${label}: server saved`);
    assert.match(p.note(), message, label);
    assert.match(p.note(), /web01 is saved.*SSH rules tab/, label);
    assert.deepEqual(p.g.rules.hosts, {}, label);
    if (/file|gone$|read/.test(label)) assert.equal(p.posts('/admin/ssh-rules').length, 0, `${label}: nothing posted`);
    assert.equal(p.reloads.length, 1, `${label}: reloaded`);
  }
});

test('wizard rule group: without a valid rules file nothing can be picked, and the wizard says where to go', async () => {
  for (const view of [{ exists: false, neverValid: true, rules: EMPTY }, { fileError: 'bad' }, { rules: null, fileError: 'bad' }]) {
    const p = await gatewayPage({ view });
    await p.fill(() => {
      assert.equal(p.$('wz-rule-group').disabled, true);
      assert.match(p.$('wz-rule-group-hint').textContent, /no valid rules file.*SSH rules tab/);
    });
    await p.finish();
    assert.ok(p.g.config.mcpServers.web01);
    assert.equal(p.posts('/admin/ssh-rules').length, 0);
  }
});

test('wizard rule group: a server that was not saved gets no group, and the page says so', async () => {
  const p = await gatewayPage();
  await p.fill(() => p.pick('group:cluster'));
  p.g.configStatus = 409;
  await p.finish();
  assert.equal(p.posts('/admin/ssh-rules').length, 0);
  assert.match(p.$('save-status').textContent, /^Not saved/);
  assert.match(p.note(), /web01.*rule group cluster was not set.*SSH rules tab/);
  p.g.configStatus = 0;
  p.$('save-config-button').click(); await flush();
  assert.equal(p.note(), '', 'the next save clears the old note');
});

test('wizard rule group: a group picked for an SSH host is not used for another type', async () => {
  const p = await gatewayPage();
  await p.fill(() => p.pick('group:cluster'));
  p.$('wz-back').click(); p.$('wz-back').click();
  const http = p.w.document.querySelector('input[name="wz-type"][value="http"]');
  http.checked = true; http.dispatchEvent(new p.w.Event('change', { bubbles: true }));
  p.$('wz-next').click();
  p.$('wz-url').value = 'https://192.0.2.1/mcp';
  p.$('wz-next').click();
  await p.finish();
  assert.equal(p.g.config.mcpServers.web01.type, 'http');
  assert.equal(p.posts('/admin/ssh-rules').length, 0);
});

test('New Stdio Server template: the bundled copy when built, else the pinned npx one', async () => {
  for (const built of [true, false]) {
    const p = await gatewayPage({ built, scripts: ['script.js'] });
    p.w.document.dispatchEvent(new p.w.Event('DOMContentLoaded'));
    await flush();
    p.$('add-stdio-server-button').click();
    const entry = p.w.document.querySelector('#server-list .server-entry');
    const args = p.w.ServerArgs.read(entry);
    assert.equal(entry.querySelector('.server-command-input').value, built ? 'node' : 'npx');
    assert.deepEqual([...args].slice(0, built ? 1 : 3), built ? [ENTRY] : ['-y', 'ssh-mcp@2.19.0', '--']);
    assert.equal(args[built ? 1 : 3], '--host=CHANGEME');
    assert.equal(args.includes('--'), !built);
  }
});

test('Servers tab: an edit made while the reload runs stays marked as unsaved', async () => {
  const p = await gatewayPage({ scripts: ['script.js'] });
  p.g.config = { mcpServers: { a: { type: 'stdio', command: 'npx', args: ['x'] } } };
  p.w.document.dispatchEvent(new p.w.Event('DOMContentLoaded'));
  await flush();
  let done;
  p.g.onReload = () => new Promise(r => { done = () => r({ body: { success: true } }); });
  p.$('save-config-button').click();
  await flush();
  assert.ok(done, 'reloading');
  const command = p.w.document.querySelector('.server-command-input');
  command.value = 'typed';
  command.dispatchEvent(new p.w.Event('input', { bubbles: true }));
  done();
  await flush();
  assert.match(p.$('save-status').textContent, /Reloaded Successfully/);
  assert.equal(p.w.isServerConfigDirty, true);
  assert.equal(p.w.document.querySelector('.server-command-input').value, 'typed');
});

test('wizard rule group: an entry the rules file already has for this name is kept, and the wizard says so', async () => {
  const rules = { ...EMPTY, groups: { lax: {} }, hosts: { web01: { group: 'lax', builtin: { mkfs: false } }, db01: { builtin: { mkfs: false } } } };
  for (const [name, says] of [['web01', /already has an entry for web01, in rule group lax\. With None it stays as it is/], ['db01', /already has an entry for db01, in no rule group\. With None it stays as it is/]]) {
    const p = await gatewayPage({ rules });
    await p.fill(() => {
      const hint = p.$('wz-rule-group-hint').textContent;
      assert.match(hint, says);
      assert.doesNotMatch(hint, /follows the default list/);
      assert.equal(p.$('wz-rule-group').value, '', 'nothing is picked by itself');
    }, name);
    p.$('wz-next').click();
    assert.match(p.$('wz-review-group').textContent, says);
    p.$('wz-finish').click(); await flush();
    assert.deepEqual(p.g.rules.hosts, rules.hosts);
  }
  const p = await gatewayPage({ rules });
  await p.fill(() => assert.match(p.$('wz-rule-group-hint').textContent, /With None it follows the default list/), 'new01');
});

test('wizard rule group: signed out during the group save', async () => {
  for (const at of ['GET', 'POST']) {
    const p = await gatewayPage();
    await p.fill(() => p.pick('group:cluster'));
    p.g.rulesAnswer = (m) => (m === at ? { status: 401, body: { error: 'Unauthorized' } } : null);
    await p.finish();
    assert.match(p.note(), /web01 is saved.*was not set.*Your session has ended\. Sign in again\..*SSH rules tab/, at);
  }
});

test('wizard: a name that is already on the page is refused, and no second entry is added', async () => {
  // Saved, but the group failed: the retry must not add it again.
  let p = await gatewayPage();
  await p.fill(() => p.pick('group:cluster'));
  p.g.rulesAnswer = (m) => (m === 'POST' ? { status: 409, body: { error: 'x' } } : null);
  await p.finish();
  const note = p.note();
  p.g.rulesAnswer = null;
  await p.fill(() => p.pick('group:cluster'));
  assert.match(p.$('wizard-error').textContent, /already exists.*SSH rules tab/);
  p.$('wz-finish').click(); await flush();
  assert.match(p.$('wizard-error').textContent, /already exists/);
  assert.equal(p.w.document.querySelectorAll('.server-entry').length, 1);
  assert.equal(p.posts('/admin/config').length, 1);
  assert.equal(p.note(), note, 'still true');

  // Not saved: it is on the page already.
  p = await gatewayPage();
  await p.fill(() => p.pick('group:cluster'));
  p.g.configStatus = 409;
  await p.finish();
  p.g.configStatus = 0;
  await p.fill();
  assert.match(p.$('wizard-error').textContent, /on this page and not saved yet/);
  assert.equal(p.w.document.querySelectorAll('.server-entry').length, 1);
});

// --- edits made while a save runs, on the whole page ---
const URL_SERVER = (type) => ({ type, url: 'http://192.0.2.30/mcp' });
const NPX_SSH = (host) => ({ type: 'stdio', command: 'npx', args: ['-y', 'ssh-mcp@2.19.0', '--', `--host=${host}`, '--group=dev'] });

/** The Servers tab as signed in, with groups, search and import; saves can be held. */
async function serversTab(servers) {
  const p = await gatewayPage({ scripts: ['layout.js', 'import.js', 'script.js'] });
  p.g.config = { mcpServers: clone(servers) };
  p.alerts = []; p.dialogs = [];
  p.w.alert = (t) => { p.alerts.push(t); };
  p.w.confirm = (t) => { p.dialogs.push(t); return true; };
  p.w.document.dispatchEvent(new p.w.Event('DOMContentLoaded'));
  await flush();
  p.entry = (key) => [...p.w.document.querySelectorAll('.server-entry')].find(e => e.dataset.serverKey === key);
  p.field = (key, cls) => p.entry(key).querySelector(cls);
  p.type = (input, value) => { input.value = value; input.dispatchEvent(new p.w.Event('input', { bubbles: true })); };
  p.switch = async (key) => { p.field(key, '.switch-bundled-button').click(); await flush(); };
  p.save = async () => { p.$('save-config-button').click(); await flush(); };
  p.hold = () => { let release; p.g.saveHeld = new Promise(r => { release = r; }); return async () => { p.g.saveHeld = null; release(); await flush(); }; };
  return p;
}

for (const type of ['http', 'sse']) {
  test(`Servers tab: renaming an ${type} server is an unsaved edit`, async () => {
    const servers = { box: NPX_SSH('192.0.2.20'), web: URL_SERVER(type), other: URL_SERVER(type) };
    let p = await serversTab(servers);
    p.type(p.field('web', '.server-key-input'), 'web2');
    assert.equal(p.w.isServerConfigDirty, true);
    await p.switch('box');
    assert.match(p.alerts[0], /unsaved changes/);
    assert.equal(p.posts('/admin/config').length, 0);
    p.$('open-import-button').click();
    assert.match(p.dialogs[0], /unsaved changes/);

    for (const start of ['save', 'switch']) {
      p = await serversTab(servers);
      const release = p.hold();
      if (start === 'save') { p.type(p.field('other', '.server-name-input'), 'n'); await p.save(); } else await p.switch('box');
      assert.equal(p.posts('/admin/config').length, 1);
      p.type(p.field('web', '.server-key-input'), 'web2');
      await release();
      assert.equal(p.field('web', '.server-key-input').value, 'web2', start);
      assert.equal(p.w.isServerConfigDirty, true, start);
      await p.save();
      assert.deepEqual(Object.keys(p.g.config.mcpServers).sort(), ['box', 'other', 'web2'], start);
      assert.equal(p.w.isServerConfigDirty, false, start);
    }
  });
}

test('Servers tab: a switch, or a save with edits made meanwhile, keeps the search and the group filter', async () => {
  for (const start of ['save', 'switch']) {
    const p = await serversTab({ box: NPX_SSH('192.0.2.20'), web: URL_SERVER('http'), boxprod: NPX_SSH('192.0.2.21') });
    const search = () => p.w.document.querySelector('.layout-search');
    p.type(search(), 'box');
    const filter = p.$('ssh-group-filter');
    filter.value = 'dev'; filter.dispatchEvent(new p.w.Event('change'));
    p.type(p.field('box', '.server-args-input'), p.field('box', '.server-args-input').value); // as an edit
    p.w.isServerConfigDirty = false;
    const shown = () => [...p.w.document.querySelectorAll('.server-entry')].map(e => [e.dataset.serverKey, e.style.display !== 'none', !e.classList.contains('ssh-filter-hidden')]);
    const before = shown();
    assert.deepEqual(before.filter(e => e[1]).map(e => e[0]).sort(), ['box', 'boxprod']);
    const release = p.hold();
    if (start === 'save') await p.save(); else await p.switch('box');
    if (start === 'save') p.type(p.field('boxprod', '.server-name-input'), 'typed');
    search().focus();
    await release();
    assert.equal(search().value, 'box', start);
    assert.equal(p.w.document.activeElement, search(), `${start}: the search keeps the focus`);
    assert.equal(p.$('ssh-group-filter').value, 'dev');
    assert.deepEqual(shown(), before, start);
  }
});

test('import asks while a save is running', async () => {
  const p = await serversTab({ web: URL_SERVER('http') });
  p.$('open-import-button').click();
  assert.equal(p.dialogs.length, 0);
  p.$('import-close').click();
  p.type(p.field('web', '.server-name-input'), 'n');
  const release = p.hold();
  await p.save();
  p.w.confirm = (t) => { p.dialogs.push(t); return false; };
  p.$('open-import-button').click();
  assert.match(p.dialogs[0], /being saved/);
  assert.equal(p.$('import-modal').style.display, 'none');
  await release();
  p.$('open-import-button').click();
  assert.equal(p.dialogs.length, 1, 'saved: nothing to ask');
});

test('Save: a secret in an entry edited meanwhile is masked again, one changed since stays', async () => {
  const p = await serversTab({ web: { ...URL_SERVER('http'), apiKey: 'old-api-key-000001' }, box: { ...NPX_SSH('192.0.2.20'), env: { A_TOKEN: 'old-token-000001', B_TOKEN: 'old-token-000002' } } });
  const env = (i) => p.entry('box').querySelectorAll('.env-value-input')[i];
  const args = () => p.field('box', '.server-args-input');
  p.type(p.field('web', '.server-bearertoken-input'), 'new-bearer-000001');
  p.type(p.field('web', '.server-apikey-input'), 'new-api-key-000001');
  p.type(env(0), 'new-token-000001');
  p.type(env(1), 'new-token-000002');
  p.type(args(), `${args().value}\n--bearerToken=new-arg-secret-01`);
  const release = p.hold();
  await p.save();
  p.type(p.field('web', '.server-apikey-input'), 'later-api-key-0001');
  p.type(p.field('box', '.server-name-input'), 'late');
  env(1).focus();
  await release();
  assert.match(p.field('web', '.server-bearertoken-input').value, /^••••••/);
  assert.equal(p.field('web', '.server-apikey-input').value, 'later-api-key-0001');
  assert.match(env(0).value, /^••••••/);
  assert.match(args().value, /--bearerToken=••••••/);
  assert.equal(env(1).value, 'new-token-000002', 'not while the cursor is in it');
  env(1).blur();
  assert.match(env(1).value, /^••••••/);
  assert.equal(p.w.isServerConfigDirty, true);
  const finish = p.hold();
  await p.save();
  await finish();
  const { web, box } = p.g.config.mcpServers;
  assert.deepEqual([web.bearerToken, web.apiKey, box.env, box.args.at(-1), box.name],
    ['new-bearer-000001', 'later-api-key-0001', { A_TOKEN: 'new-token-000001', B_TOKEN: 'new-token-000002' }, '--bearerToken=new-arg-secret-01', 'late']);
});
