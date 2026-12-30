// Offline DOM tests for the admin page's SSH rules tab (public/ssh-rules.js),
// run in jsdom on the real index.html. A fake gateway answers the routes; it
// validates and merges with the bundled ssh-mcp's own rule-set module, as
// src/sshRules.ts does.
//
// Run from the repo root after a build:  node --test test/ssh-rules-dom.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import * as rs from '../backends/ssh-mcp/build/patchbay/rule-set.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const HTML = readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const EMPTY = { version: 1, defaults: {}, groups: {}, hosts: {} };
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined);
const clone = (v) => JSON.parse(JSON.stringify(v));
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };

const custom = (id, over = {}) => ({ id, kind: 'command', pattern: `run-${id}`, label: `Label of ${id}`, enabled: true, ...over });
const bundled = (name, over = {}) => ({ name, bundled: true, tier: 'prod', ...over });
const self = (name, over = {}) => ({ name, bundled: true, marked: false, markable: true, ...over });
const selfWarning = (name) => `${name}: --host=127.0.0.1 is this gateway. The gateway's files are protected now. Mark it as the gateway's own machine to keep them protected once SSH rules are saved.`;

/** What the gateway holds, and its answers to the routes the tab uses. */
function fakeGateway({ rules = EMPTY, exists = true, hosts = [bundled('web01'), bundled('db01')], extra = {} } = {}) {
  const g = {
    rules: clone(rules), rev: exists ? 1 : 'none', exists, hosts, extra, log: [], fail: null, ssh: { multiLineCommands: false },
    locks: { aiRuleEdits: { locked: true, relockAt: null, changedBy: null, changedAt: null } },
    posts: () => g.log.filter(x => x.method === 'POST' && x.url === '/admin/ssh-rules'),
    view() {
      const f = g.rules;
      return {
        exists: g.exists, fileMissing: false, neverValid: !g.exists, rules: f,
        builtins: rs.groupEffectiveRules(EMPTY, null).rules.map(r => ({ id: r.id, label: r.label })),
        defaults: rs.groupEffectiveRules(f, null),
        groups: Object.fromEntries(Object.keys(f.groups).map(n => [n, rs.groupEffectiveRules(f, n)])),
        hosts: g.hosts.map(h => ({ ...h, group: own(f.hosts, h.name)?.group ?? null, gatewayHost: own(f.hosts, h.name)?.gatewayHost === true, effective: rs.effectiveRules(f, h.name) })),
        orphans: Object.keys(f.hosts).filter(n => !g.hosts.some(h => h.name === n)),
        selfHostWarnings: [], selfHosts: [], locks: g.locks, ...g.extra,
      };
    },
    answer(method, url, body, headers) {
      if (g.fail && method === 'POST') { const f = g.fail; g.fail = null; if (f instanceof Error) throw f; return f; }
      if (url === '/admin/ssh-settings') {
        if (method === 'POST') {
          if (typeof body.multiLineCommands !== 'boolean') return { status: 400, body: { error: '"multiLineCommands" must be true or false.' } };
          g.ssh = { multiLineCommands: body.multiLineCommands };
          return { status: 200, body: { success: true, ...g.ssh } };
        }
        return { status: 200, body: g.ssh };
      }
      if (url === '/admin/locks') {
        if (method === 'POST') g.locks = { aiRuleEdits: { locked: body.aiRuleEdits.locked, relockAt: null, changedBy: 'admin', changedAt: null } };
        return { status: 200, body: g.locks };
      }
      if (url !== '/admin/ssh-rules') return { status: 404, body: {} };
      if (method === 'GET') return { status: 200, body: g.view() };
      if (headers['X-Config-Revision'] !== String(g.rev)) return { status: 409, body: { error: 'This file changed on the gateway after this page loaded it. Reload the page.', code: 'STALE_REVISION' } };
      try { g.rules = clone(rs.validateRulesFile(body)); } catch (e) { return { status: 400, body: { error: e.message } }; }
      g.rev = (Number(g.rev) || 0) + 1; g.exists = true; g.extra = {};
      return { status: 200, body: { success: true, revision: String(g.rev) } };
    },
    async fetch(url, opts = {}) {
      const method = opts.method ?? 'GET';
      const body = opts.body === undefined ? undefined : JSON.parse(opts.body);
      g.log.push({ method, url: String(url), body, headers: opts.headers ?? {} });
      const r = g.answer(method, String(url), body, opts.headers ?? {});
      const text = JSON.stringify(r.body);
      return { ok: r.status < 300, status: r.status, headers: { get: (n) => (/x-config-revision/i.test(n) ? String(g.rev) : null) }, json: async () => JSON.parse(text) };
    },
  };
  return g;
}

/** A page script. jsdom cannot import a module from a classic script: the map's import goes to `window.importModule`. */
const source = (f) => readFileSync(path.join(PUBLIC, f), 'utf8').replace(/\bimport\(/g, 'window.importModule(');

async function page(options, scripts = ['html.js', 'locks.js', 'ssh-rules.js']) {
  const g = options?.fetch ? options : fakeGateway(options);
  const dom = new JSDOM(HTML, { runScripts: 'outside-only', url: 'http://127.0.0.1/admin/' });
  const w = dom.window;
  const doc = w.document;
  w.fetch = g.fetch;
  w.console.log = () => {};
  const confirms = [];
  const p = { g, w, doc, confirms, yes: true };
  w.confirm = (text) => { confirms.push(text); return p.yes; };
  await flush();
  for (const f of scripts) if (existsSync(path.join(PUBLIC, f))) w.eval(source(f));
  assert.ok(w.SshRules, 'ssh-rules.js is loaded');
  w.setLocksLive(true); // script.js says so once the stream is up
  doc.getElementById('sshrules-section').style.display = 'block';
  await w.SshRules.open();
  await flush();

  p.section = doc.getElementById('sshrules-section');
  p.text = (id) => doc.getElementById(id).textContent;
  p.rows = () => [...doc.querySelectorAll('#ssh-rules-table tbody tr')];
  p.row = (id) => p.rows().find(r => r.dataset.ruleId === id);
  p.host = (name) => [...doc.querySelectorAll('.ssh-rules-host')].find(c => c.dataset.host === name);
  p.button = (text, root = p.section) => [...root.querySelectorAll('button')].find(b => b.textContent === text);
  p.pressed = (root) => [...root.querySelectorAll('.ssh-rules-choice button')].find(b => b.getAttribute('aria-pressed') === 'true')?.textContent;
  p.click = async (text, root) => { const b = p.button(text, root); assert.ok(b, `button "${text}"`); assert.equal(b.disabled, false, `"${text}" enabled`); b.click(); await flush(); };
  p.change = async (node, value) => { if (node.type === 'checkbox') node.checked = value; else node.value = value; node.dispatchEvent(new w.Event('change', { bubbles: true })); await flush(); };
  p.type = (node, value) => { node.value = value; node.dispatchEvent(new w.Event('input', { bubbles: true })); };
  p.field = (label, root = doc.getElementById('ssh-rules-form')) => {
    const l = [...root.querySelectorAll('label')].find(x => x.textContent.startsWith(label));
    assert.ok(l, `label "${label}"`);
    return doc.getElementById(l.htmlFor);
  };
  p.pick = (name, value) => p.change(p.host(name).querySelector('select'), value);
  p.group = async (name, value) => { await p.pick(name, value); await p.click('Save group', p.host(name)); };
  p.key = (key, over = {}) => { const e = new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...over }); (doc.activeElement ?? doc.body).dispatchEvent(e); return e; };
  p.submit = async () => { doc.querySelector('#ssh-rules-form button[type="submit"]').click(); await flush(); };
  p.lastPost = () => g.posts().at(-1)?.body;
  return p;
}

// ------------------------------------------------------------------- the brief

test('renders 14 built-ins and the custom rules for the defaults', async () => {
  const p = await page({ rules: { ...EMPTY, defaults: { builtin: { mkfs: false }, custom: [custom('no-tf'), custom('backup', { kind: 'write-path', pattern: undefined, path: '/srv/backup' })] } } });
  assert.equal(p.rows().length, 16);
  assert.equal(p.rows().filter(r => !r.querySelector('td .ssh-badge')).length, 14);
  assert.match(p.row('mkfs').textContent, /Off/);
  assert.equal(p.pressed(p.row('mkfs')), 'Off');
  assert.deepEqual([...p.row('mkfs').querySelectorAll('.ssh-rules-choice button')].map(b => b.textContent), ['On', 'Off'], 'two states on the default list');
  assert.match(p.row('no-tf').textContent, /run-no-tf/);
  assert.match(p.row('backup').textContent, /\/srv\/backup/);
  for (const text of ['Edit', 'Disable', 'Remove']) assert.ok(p.button(text, p.row('no-tf')), text);
  assert.ok(p.button('Add custom rule'));
});

test('toggling a built-in on group cluster POSTs a file whose groups.cluster.builtin has only that key', async () => {
  const p = await page({ rules: { ...EMPTY, defaults: { builtin: { 'fork-bomb': false } }, groups: { cluster: {} } } });
  assert.equal(p.w.SshRules.selectLayer('group', 'cluster'), true);
  assert.equal(p.pressed(p.row('mkfs')), 'Inherit');
  assert.ok(p.row('fork-bomb').querySelector('.ssh-rules-source.inherited'), 'an inherited source is greyed');
  await p.click('Off', p.row('mkfs'));
  const post = p.g.posts()[0];
  assert.deepEqual(post.body.groups.cluster.builtin, { mkfs: false });
  assert.deepEqual(post.body.defaults, { builtin: { 'fork-bomb': false } });
  assert.equal(post.headers['X-Config-Revision'], '1');
  assert.equal(p.pressed(p.row('mkfs')), 'Off');
  assert.match(p.row('mkfs').textContent, /Set here/);
  assert.match(p.text('ssh-rules-status'), /^Saved/);
});

test('Inherit removes the key', async () => {
  const p = await page({ rules: { ...EMPTY, defaults: { custom: [custom('c1')] }, groups: { cluster: { builtin: { mkfs: false, 'rm-root': true }, custom: [{ id: 'c1', enabled: false }] } } } });
  p.w.SshRules.selectLayer('group', 'cluster');
  await p.click('Inherit', p.row('mkfs'));
  assert.deepEqual(p.lastPost().groups.cluster.builtin, { 'rm-root': true });
  assert.equal(p.pressed(p.row('c1')), 'Off');
  await p.click('Inherit', p.row('c1'));
  assert.equal(p.lastPost().groups.cluster.custom, undefined);
});

test('assigning a host to a group POSTs hosts[name].group', async () => {
  const p = await page({ rules: { ...EMPTY, groups: { dmz: {} } } });
  await p.group('web01', 'dmz');
  assert.deepEqual(p.lastPost().hosts, { web01: { group: 'dmz' } });
  await p.group('web01', '');
  assert.deepEqual(p.lastPost().hosts, {}, 'an entry that says nothing is dropped');
});

test('rule names and labels render as text, not markup', async () => {
  const evil = '<img src=x onerror=window.__pwned=1>';
  const p = await page({
    rules: { ...EMPTY, defaults: { custom: [custom('e1', { label: evil, pattern: evil }), custom('e2', { kind: 'write-path', pattern: undefined, path: `/${evil}` })] }, hosts: { [`gone${evil}`]: {} } },
    hosts: [bundled(evil), bundled(`x${evil}`, { bundled: false })],
    extra: { selfHostWarnings: [`${evil}: --host=127.0.0.1 is this gateway`] },
  });
  for (const step of [() => {}, () => p.w.SshRules.selectLayer('host', evil), () => p.button('Edit', p.row('e1'))?.click()]) {
    step();
    assert.equal(p.section.querySelectorAll('img, script').length, 0);
    assert.ok(p.row('e1').textContent.includes(evil));
  }
  p.w.SshRules.selectLayer('default');
  await p.click('Edit', p.row('e1'));
  assert.equal(p.field('Label').value, evil);
  p.g.fail = { status: 400, body: { error: evil } };
  await p.submit();
  assert.ok(p.text('ssh-rules-form').includes(evil));
  p.g.extra = { rules: null, defaults: null, groups: {}, fileError: evil, text: evil, hosts: [] };
  await p.w.SshRules.reload();
  assert.ok(p.text('ssh-rules-banners').includes(evil));
  assert.equal(p.doc.querySelectorAll('main img, main script').length, 0);
  assert.equal(p.w.__pwned, undefined);
});

test('409 shows the reload message', async () => {
  const p = await page();
  p.g.rev = 7; // someone else saved
  p.g.rules.defaults = { builtin: { 'rm-root': false } };
  await p.click('Off', p.row('mkfs'));
  assert.match(p.text('ssh-rules-dock'), /This file changed on the gateway/);
  assert.match(p.text('ssh-rules-dock'), /changed on the gateway — reload/);
  assert.equal(p.pressed(p.row('mkfs')), 'On', 'the control shows the saved state');
  assert.equal(p.button('Try again'), undefined, 'reload first');
  await p.click('Reload');
  assert.equal(p.pressed(p.row('rm-root')), 'Off', 'the other change is shown');
  await p.click('Try again');
  assert.deepEqual(p.lastPost().defaults.builtin, { 'rm-root': false, mkfs: false }, 'both changes are kept');
  assert.equal(p.text('ssh-rules-dock'), '');
});

test('with 3D off, three is never requested and the page is fully usable', async () => {
  const p = await page({ rules: { ...EMPTY, defaults: { custom: [custom('c1')] }, groups: { cluster: {} } } });
  assert.ok(!p.g.log.some(x => /three|vendor/i.test(x.url)));
  assert.doesNotMatch(HTML, /<script[^>]*(three|vendor)/i);
  assert.doesNotMatch(readFileSync(path.join(PUBLIC, 'ssh-rules.js'), 'utf8'), /\bimport\s*\(|vendor\/three/);
  for (const text of ['Default list', 'New group', 'Add custom rule', 'Edit', 'Disable', 'Remove', 'Save JSON']) assert.equal(p.button(text)?.disabled, false, text);
  p.w.SshRules.selectLayer('group', 'cluster');
  for (const text of ['Inherit', 'On', 'Off', 'Rename group', 'Delete group']) assert.equal(p.button(text)?.disabled, false, text);
  assert.equal(p.doc.getElementById('ssh-rules-lock-toggle').disabled, false);
  assert.match(p.section.textContent, /While unlocked, any AI client with the ssh_rules_set permission can change the default list and groups\./);
});

test("JSON editor save sends the textarea's JSON with the revision", async () => {
  const p = await page();
  const area = p.doc.getElementById('ssh-rules-json-text');
  assert.deepEqual(JSON.parse(area.value), EMPTY);
  const next = { ...EMPTY, groups: { lab: { builtin: { mkfs: false } } } };
  p.type(area, JSON.stringify(next));
  await p.click('Save JSON');
  assert.deepEqual(p.lastPost(), next);
  assert.equal(p.g.posts()[0].headers['X-Config-Revision'], '1');
  // Refused text stays in the editor, with the message.
  for (const bad of ['{ nope', JSON.stringify({ ...next, defaults: { builtin: { nothing: true } } }), '[1]']) {
    p.type(area, bad);
    await p.click('Save JSON');
    assert.equal(area.value, bad);
    assert.match(p.text('ssh-rules-json-note'), /^Not saved: ./);
  }
  assert.equal(p.g.posts().length, 2, 'only valid JSON objects are sent');
  // Another save from the page must not make old JSON text look current.
  await p.click('Off', p.row('mkfs'));
  assert.match(p.text('ssh-rules-json-note'), /Not saved|Reload/);
  p.type(area, JSON.stringify(next));
  await p.click('Save JSON');
  assert.equal(p.g.posts().at(-1).headers['X-Config-Revision'], '2', 'the revision the text started from');
  assert.deepEqual(p.g.rules.defaults, { builtin: { mkfs: false } }, 'not overwritten');
});

// --------------------------------------------------------------- the additions

const INVALID = { rules: null, defaults: null, groups: {}, orphans: [], neverValid: false, fileError: 'ssh_rules.json is not valid JSON: oops', text: '{ "version": 1, oops' };

test('1: an invalid file shows the error and its text; everything else is off, and nothing reads as allowed', async () => {
  const g = fakeGateway();
  g.extra = { ...INVALID, hosts: g.hosts.map(h => ({ ...h, group: null, gatewayHost: null, effective: null })) };
  const p = await page(g);
  assert.match(p.text('ssh-rules-banners'), /not valid JSON: oops/);
  const area = p.doc.getElementById('ssh-rules-json-text');
  assert.equal(area.value, INVALID.text);
  assert.equal(p.doc.getElementById('ssh-rules-json').open, true);
  const json = p.doc.getElementById('ssh-rules-json');
  for (const c of p.section.querySelectorAll('button, select, input')) if (!json.contains(c) && c.id !== 'ssh-rules-3d-toggle') assert.equal(c.disabled, true, c.outerHTML);
  assert.equal(p.rows().length, 0);
  assert.match(p.text('ssh-rules-table'), /Rules still apply/);
  assert.doesNotMatch(p.text('ssh-rules-hosts') + p.text('ssh-rules-table'), /\bOff\b/);
  assert.equal(p.host('web01').querySelector('input').indeterminate, true);
  p.type(area, JSON.stringify(EMPTY));
  await p.click('Save JSON');
  assert.equal(p.rows().length, 14, 'usable again');
});

test('2: configError is shown and no orphan removal is offered', async () => {
  const p = await page({ rules: { ...EMPTY, hosts: { gone01: {} } }, extra: { configError: 'mcp_server.json is not valid JSON.', orphans: [], hosts: [] } });
  assert.match(p.text('ssh-rules-banners'), /mcp_server\.json is not valid JSON/);
  assert.equal(p.button('Remove'), undefined);
});

test('orphans: each has a Remove button that drops its entry', async () => {
  const p = await page({ rules: { ...EMPTY, hosts: { gone01: {}, constructor: {}, web01: { builtin: { mkfs: false } } } } });
  await p.click('Remove', [...p.doc.querySelectorAll('#ssh-rules-banners li')].find(li => li.textContent.startsWith('constructor')));
  assert.deepEqual(Object.keys(p.lastPost().hosts), ['gone01', 'web01']);
});

test('3: a missing file: the last good copy can be saved back; without one the built-in rules apply', async () => {
  const good = { ...EMPTY, defaults: { builtin: { mkfs: false } } };
  const p = await page({ rules: good, exists: false, extra: { fileMissing: true, neverValid: false } });
  assert.ok(p.doc.querySelector('.ssh-rules-banner').textContent.startsWith('Rules file missing: hosts that were running before it went are on the last good copy, shown below. A host started since then has the built-in rules only and none of the custom rules'));
  await p.click('Save this copy back');
  assert.deepEqual(p.g.posts()[0].body, good);
  assert.equal(p.g.posts()[0].headers['X-Config-Revision'], 'none');
  assert.equal(p.text('ssh-rules-banners'), '');

  const TEXT = 'No rules file yet: the built-in rules apply, and every bundled host has the fixed protection.';
  for (const extra of [{}, { fileMissing: true }]) { // deleted, but never valid: still no copy
    const q = await page({ exists: false, extra });
    assert.equal(q.text('ssh-rules-banners'), TEXT);
    assert.equal(q.button('Save this copy back'), undefined);
  }
});

test('4: a server save that changed the rules file shows one notice', async () => {
  const p = await page();
  p.w.SshRules.showCleanup({ removedHosts: ['a'], movedHosts: [{ from: 'b', to: 'c\u200b' }], replacedHosts: ['d'], refusedHosts: ['e'] });
  const text = p.text('ssh-rules-cleanup');
  for (const part of ['removed the entries of a', 'b to c\\u200b', 'd', 'e']) assert.ok(text.includes(part), part);
  p.w.SshRules.showCleanup({ error: 'SSH rules cleanup failed: x' });
  assert.equal(p.text('ssh-rules-cleanup'), 'SSH rules cleanup failed: x');
  p.w.SshRules.showCleanup(undefined);
  assert.equal(p.text('ssh-rules-cleanup'), '');
  // The Servers tab hands it over on save.
  p.w.eval(readFileSync(path.join(PUBLIC, 'servers.js'), 'utf8'));
  p.w.triggerReload = async () => {};
  p.w.currentServerConfig = { mcpServers: {} };
  p.w.serverConfigRevision = 'r1';
  p.w.initializeServerSaveListener();
  p.g.fail = { status: 200, body: { success: true, config: { mcpServers: {} }, sshRulesCleanup: { removedHosts: ['old1'] } } };
  p.doc.getElementById('save-config-button').click();
  await flush();
  assert.match(p.text('ssh-rules-cleanup'), /removed the entries of old1/);
});

test('5, 6, 8: the gateway-host checkbox: help, disabled for npx, a badge when marked, a question when unticked', async () => {
  const warning = 'gw: --host=127.0.0.1 is this gateway.';
  const p = await page({ rules: { ...EMPTY, hosts: { web01: { gatewayHost: true } } }, hosts: [bundled('web01'), bundled('gw'), bundled('ext', { bundled: false })], extra: { selfHostWarnings: [warning] } });
  assert.match(p.text('ssh-rules-hosts'), /Protects the gateway's own config, state, log and install folders from AI commands on this host\./);
  assert.match(p.host('web01').textContent, /This is the gateway's own machine/);
  assert.match(p.text('ssh-rules-banners'), /gw: --host=127\.0\.0\.1.*root on the gateway's host/);
  assert.ok(p.host('gw').textContent.includes(warning));
  const badges = (n) => [...p.host(n).querySelectorAll('.ssh-badge')].map(b => b.textContent);
  assert.deepEqual(badges('web01'), ['bundled', 'gateway']);
  assert.deepEqual(badges('gw'), ['bundled']);
  assert.deepEqual(badges('ext'), ['npx']);
  p.w.SshRules.selectLayer('host', 'gw');
  assert.doesNotMatch(p.text('ssh-rules-table'), /protected/, 'no claim on an unmarked host');
  const ext = p.host('ext').querySelector('input');
  assert.equal(ext.disabled, true);
  assert.match(p.host('ext').textContent, /Only works with the bundled ssh-mcp\./);

  const box = () => p.host('web01').querySelector('input');
  p.yes = false;
  await p.change(box(), false);
  assert.deepEqual(p.confirms, ["AI commands on this host will be able to change the gateway's own files. Continue?"]);
  assert.equal(box().checked, true);
  assert.equal(p.g.posts().length, 0);
  p.yes = true;
  await p.change(box(), false);
  assert.deepEqual(p.lastPost().hosts, {});
  await p.change(p.host('gw').querySelector('input'), true);
  assert.equal(p.confirms.length, 2, 'no question for ticking');
  assert.deepEqual(p.lastPost().hosts, { gw: { gatewayHost: true } });
});

test('7: the first save asks about unmarked hosts that are this gateway', async () => {
  const open = () => page({ exists: false, hosts: [bundled('gw'), bundled('web01'), bundled('ext', { bundled: false })], extra: { selfHostWarnings: ['any wording'], selfHosts: [self('gw'), self('ext', { bundled: false })] } });
  const modal = (p) => p.doc.getElementById('ssh-rules-mark-modal');

  let p = await open();
  await p.click('Off', p.row('mkfs'));
  assert.equal(p.g.posts().length, 0);
  assert.deepEqual([...modal(p).querySelectorAll('li')].map(x => x.textContent), ['gw']);
  assert.equal(p.pressed(p.row('mkfs')), 'On', 'not saved yet');
  await p.click('Cancel', modal(p));
  assert.equal(modal(p), null);
  assert.equal(p.g.posts().length, 0);

  await p.click('Off', p.row('mkfs'));
  await p.click('Mark and save', modal(p));
  assert.equal(p.g.posts().length, 1);
  assert.deepEqual(p.lastPost(), { ...EMPTY, defaults: { builtin: { mkfs: false } }, hosts: { gw: { gatewayHost: true } } });
  assert.equal(modal(p), null);

  p = await open();
  p.type(p.doc.getElementById('ssh-rules-json-text'), JSON.stringify(EMPTY)); // any control, the JSON editor too
  await p.click('Save JSON');
  await p.click('Save without marking', modal(p));
  assert.deepEqual(p.lastPost(), EMPTY);
  await p.click('Off', p.row('mkfs'));
  assert.equal(modal(p), null, 'only the first save asks');

  p = await open();
  await p.change(p.host('gw').querySelector('input'), true);
  assert.equal(modal(p), null, 'nothing to ask when this save marks it');
  assert.equal(p.g.posts().length, 1);
});

test('the multi-line switch shows the saved value, saves it, and keeps the saved state when a save fails', async () => {
  const g = fakeGateway();
  g.ssh = { multiLineCommands: true };
  const p = await page(g);
  const toggle = p.doc.getElementById('ssh-settings-multiline');
  assert.equal(toggle.checked, true, 'the file says on');
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.closest('label').textContent.trim(), 'Allow commands with more than one line');
  assert.equal(p.doc.getElementById(toggle.getAttribute('aria-describedby')).textContent, 'The SSH rules check every line.');
  await p.change(toggle, false);
  assert.deepEqual(p.g.log.at(-1), { method: 'POST', url: '/admin/ssh-settings', body: { multiLineCommands: false }, headers: p.g.log.at(-1).headers });
  assert.deepEqual(p.g.ssh, { multiLineCommands: false });
  assert.equal(toggle.checked, false);
  p.g.fail = { status: 400, body: { error: 'Not saved: disk full' } };
  await p.change(toggle, true);
  assert.equal(toggle.checked, false, 'still the saved state');
  assert.match(p.text('ssh-settings-error'), /disk full/);
  p.w.SshRules.reset();
  assert.equal(toggle.checked, false);
  assert.equal(toggle.disabled, true, 'signed out: nothing to show');
});

test('9: the lock switch uses /admin/locks and shows what locks.js says', async () => {
  const p = await page();
  const toggle = p.doc.getElementById('ssh-rules-lock-toggle');
  assert.equal(toggle.checked, false);
  const note = p.doc.getElementById(toggle.getAttribute('aria-describedby')).textContent;
  assert.ok(note.includes('Restarting the gateway locks it again.'));
  p.doc.getElementById('ssh-rules-relock').value = '15';
  await p.change(toggle, true);
  assert.deepEqual(p.g.log.at(-1).body, { aiRuleEdits: { locked: false, relockAfterMinutes: 15 } });
  assert.equal(toggle.checked, true);
  assert.equal(p.text('ssh-rules-lock-state'), p.text('ai-lock-badge'));
  p.g.fail = { status: 500, body: { error: 'Not saved: disk full' } };
  await p.change(toggle, false);
  assert.equal(toggle.checked, true, 'still the saved state');
  assert.match(p.text('ssh-rules-lock-error'), /disk full/);
  p.w.updateLocksBadge({ aiRuleEdits: { locked: true } }); // SSE, or the relock timer
  assert.equal(toggle.checked, false);
  // An invalid rules file never stops the admin from locking again.
  p.w.updateLocksBadge({ aiRuleEdits: { locked: false, relockAt: null } });
  p.g.locks = { aiRuleEdits: { locked: false, relockAt: null } };
  p.g.extra = INVALID;
  await p.w.SshRules.reload();
  assert.equal(toggle.disabled, false);
});

test('10: an invisible character in a host name is shown escaped, and its warning is matched', async () => {
  const name = 'gw\u200b\u202e';
  const shown = 'gw\\u200b\\u202e';
  const p = await page({ rules: { ...EMPTY, hosts: { 'gone\u200b': {} } }, hosts: [bundled(name)], extra: { selfHostWarnings: [selfWarning(shown)] } });
  assert.ok(p.host(name).textContent.includes(shown));
  assert.ok(p.host(name).textContent.includes('is this gateway'));
  assert.ok(p.button(shown), 'layer button');
  assert.ok(p.text('ssh-rules-banners').includes('gone\\u200b'));
  assert.doesNotMatch(p.section.textContent, /[\u200b\u202e]/);
  await p.change(p.host(name).querySelector('input'), true);
  assert.equal(p.lastPost().hosts[name].gatewayHost, true, 'saved under the real name');
});

test('11: groups and hosts called constructor, toString, "my server" and a:b/c@d', async () => {
  const names = ['constructor', 'toString', 'my server', 'a:b/c@d'];
  const p = await page({ hosts: names.map(n => bundled(n)) });
  assert.ok(names.every(n => p.host(n).querySelector('select').value === ''));
  assert.equal(p.w.SshRules.selectLayer('group', 'constructor'), false, 'there is no such group yet');
  await p.click('New group');
  p.type(p.field('Group name'), 'constructor');
  await p.submit();
  assert.ok(Object.hasOwn(p.lastPost().groups, 'constructor'));
  assert.deepEqual({ ...p.w.SshRules.layer }, { kind: 'group', name: 'constructor' });
  await p.click('Off', p.row('mkfs'));
  assert.deepEqual(own(p.lastPost().groups, 'constructor'), { builtin: { mkfs: false } });
  for (const n of names) {
    await p.group(n, 'constructor');
    assert.deepEqual(own(p.lastPost().hosts, n), { group: 'constructor' });
    assert.equal(p.w.SshRules.selectLayer('host', n), true);
    assert.match(p.row('mkfs').textContent, /Inherited from group constructor/);
    await p.click('On', p.row('mkfs'));
    assert.deepEqual(own(p.lastPost().hosts, n), { group: 'constructor', builtin: { mkfs: true } });
  }
});

test('12: a failed save (400, 413, 503, network) keeps the edit, shows the message, and the control shows the saved state', async () => {
  const p = await page();
  const failures = [
    [{ status: 400, body: { error: 'ssh_rules.json $.defaults: no' } }, /\$\.defaults: no/],
    [{ status: 413, body: { error: 'too large' } }, /too large/],
    [{ status: 503, body: { error: 'rule set unavailable' } }, /rule set unavailable/],
    [{ status: 502, body: null }, /HTTP 502/],
    [new Error('connection refused'), /network error \(connection refused\)/],
  ];
  for (const [fail, message] of failures) {
    p.g.fail = fail;
    await p.click('Off', p.row('mkfs'));
    assert.match(p.text('ssh-rules-dock'), message);
    assert.match(p.text('ssh-rules-dock'), /mkfs off for the default list/);
    assert.equal(p.pressed(p.row('mkfs')), 'On');
  }
  await p.click('Try again');
  assert.equal(p.pressed(p.row('mkfs')), 'Off');
  assert.equal(p.text('ssh-rules-dock'), '');

  // A form keeps what was typed.
  await p.click('Add custom rule');
  p.type(p.field('Pattern'), '(a+)+');
  p.type(p.field('Label'), 'Bad idea');
  await p.submit();
  assert.match(p.text('ssh-rules-form'), /Not saved: .*\$\.defaults\.custom\[0\]\.pattern/);
  assert.equal(p.field('Pattern').value, '(a+)+');
  assert.equal(p.field('Label').value, 'Bad idea');
  p.type(p.field('Pattern'), '^terraform destroy');
  await p.submit();
  assert.deepEqual(p.lastPost().defaults.custom, [{ id: 'bad-idea', kind: 'command', pattern: '^terraform destroy', label: 'Bad idea', enabled: true }]);
  assert.equal(p.text('ssh-rules-form'), '');
});

test('the form shows the limit on custom rules, and why a path with a wildcard is refused', async () => {
  const full = Array.from({ length: 200 }, (_, i) => custom(`cap-${i}`));
  const p = await page({ rules: { ...EMPTY, defaults: { custom: full } } });
  await p.click('Add custom rule');
  p.type(p.field('Pattern'), 'x');
  p.type(p.field('Label'), 'One more');
  await p.submit();
  assert.match(p.text('ssh-rules-form'), /Not saved: .*holds 201 custom rules, over the limit of 200/);

  const q = await page();
  await q.click('Add custom rule');
  await q.change(q.field('Kind'), 'write-path');
  q.type(q.field('Path'), '/srv/*');
  q.type(q.field('Label'), 'Wild');
  await q.submit();
  assert.match(q.text('ssh-rules-form'), /Not saved: .*wildcards and variables are not expanded/);
});

test('13: turning a rule off at the default list says it applies to every host, without a question', async () => {
  const p = await page();
  await p.click('Off', p.row('mkfs'));
  assert.match(p.text('ssh-rules-status'), /Applies to every host that doesn't override it\./);
  assert.equal(p.confirms.length, 0);
});

test('14: renaming a group moves every host in one POST; delete only when unused', async () => {
  const p = await page({ rules: { ...EMPTY, groups: { lab: { builtin: { mkfs: false } }, dmz: {} }, hosts: { web01: { group: 'lab' }, db01: { group: 'lab', gatewayHost: true }, gone01: { group: 'lab' } } } });
  p.w.SshRules.selectLayer('group', 'lab');
  assert.equal(p.button('Delete group'), undefined);
  await p.click('Rename group');
  p.type(p.field('Group name'), 'dmz');
  await p.submit();
  assert.match(p.text('ssh-rules-form'), /already a group called dmz/);
  assert.equal(p.g.posts().length, 0);
  p.type(p.field('Group name'), 'cluster');
  await p.submit();
  assert.equal(p.g.posts().length, 1);
  assert.deepEqual(p.lastPost(), { ...EMPTY, groups: { cluster: { builtin: { mkfs: false } }, dmz: {} }, hosts: { web01: { group: 'cluster' }, db01: { group: 'cluster', gatewayHost: true }, gone01: { group: 'cluster' } } });
  assert.equal(p.w.SshRules.layer.name, 'cluster');
  p.w.SshRules.selectLayer('group', 'dmz');
  await p.click('Delete group');
  assert.deepEqual(Object.keys(p.lastPost().groups), ['cluster']);
  assert.equal(p.w.SshRules.layer.kind, 'default');
});

// ------------------------------------------------------------ custom rules, events

test('custom rules: edit, disable, remove; switches of a removed rule go with it', async () => {
  const p = await page({ rules: { ...EMPTY, defaults: { custom: [custom('c1')] }, groups: { lab: { custom: [custom('g1'), { id: 'c1', enabled: false }] } }, hosts: { web01: { group: 'lab', custom: [{ id: 'c1', enabled: true }, { id: 'g1', enabled: false }] } } } });
  await p.click('Edit', p.row('c1'));
  const HELP = "Refuses commands that aren't read-only when they name this path, anything under it, or a folder above it, also through ~ or a wildcard, and SFTP uploads there. "
    + 'Reading still works with commands like cat, ls, grep and stat, also with sudo, joined by pipes, after cd, or with 2>/dev/null. In an interactive session, cd into the path is refused. Copying out (cp, tar) is refused, and so are dir, type and Get-Content on Windows. '
    + 'A rule on /srv/app also refuses write commands that name /srv or /srv/*.';
  assert.ok(!p.text('ssh-rules-form').includes(HELP), 'only for paths');
  await p.change(p.field('Kind'), 'write-path');
  assert.equal(p.doc.getElementById(p.field('Path').getAttribute('aria-describedby')).textContent, HELP);
  p.type(p.field('Path'), '/srv/data');
  await p.submit();
  assert.deepEqual(p.lastPost().defaults.custom, [{ id: 'c1', kind: 'write-path', path: '/srv/data', label: 'Label of c1', enabled: true }]);
  await p.click('Disable', p.row('c1'));
  assert.equal(p.lastPost().defaults.custom[0].enabled, false);
  await p.click('Remove', p.row('c1'));
  assert.deepEqual(p.lastPost().defaults, {});
  assert.deepEqual(p.lastPost().groups.lab.custom.map(e => e.id), ['g1']);
  assert.deepEqual(p.lastPost().hosts.web01.custom, [{ id: 'g1', enabled: false }]);
  // Leaving the group drops the switch of the group's rule, and says so.
  await p.group('web01', '');
  assert.deepEqual(p.lastPost().hosts, {});
  assert.match(p.text('ssh-rules-status'), /g1 \(off\) on host web01/);
});

test("an ssh_rules_changed event with unsaved edits doesn't overwrite them", async () => {
  const p = await page();
  const gets = () => p.g.log.filter(x => x.method === 'GET' && x.url === '/admin/ssh-rules').length;
  const elsewhere = () => { p.g.rev = Number(p.g.rev) + 1; p.g.rules = { ...EMPTY, defaults: { builtin: { mkfs: false } } }; };
  const before = gets();
  p.w.SshRules.onRulesChanged(String(p.g.rev));
  await flush();
  assert.equal(gets(), before, 'our own revision: nothing to read');

  await p.click('Add custom rule');
  p.type(p.field('Label'), 'half typed');
  elsewhere();
  p.w.SshRules.onRulesChanged(String(p.g.rev));
  await flush();
  assert.equal(gets(), before);
  assert.equal(p.field('Label').value, 'half typed');
  assert.match(p.text('ssh-rules-dock'), /changed on the gateway — reload/);
  await p.click('Reload');
  assert.equal(p.pressed(p.row('mkfs')), 'Off');
  assert.equal(p.field('Label').value, 'half typed', 'typed text survives the reload');
  await p.click('Cancel', p.doc.getElementById('ssh-rules-form'));

  const area = p.doc.getElementById('ssh-rules-json-text');
  p.type(area, '{"my":"edit"}');
  elsewhere();
  p.w.SshRules.onRulesChanged(String(p.g.rev));
  await flush();
  assert.equal(area.value, '{"my":"edit"}');
  await p.w.SshRules.open(); // coming back to the tab does not overwrite either
  assert.equal(area.value, '{"my":"edit"}');
  p.yes = false;
  await p.click('Reload');
  assert.equal(area.value, '{"my":"edit"}');
  await p.click('Undo my edits');
  await p.click('Reload');

  elsewhere();
  p.w.SshRules.onRulesChanged(String(p.g.rev));
  await flush();
  assert.equal(p.w.SshRules.revision, String(p.g.rev), 'without edits it reloads by itself');
});

test('a second click while a save is on its way sends nothing; a failed load turns the controls off', async () => {
  const p = await page();
  p.button('Off', p.row('mkfs')).click();
  p.button('Off', p.row('rm-root')).click();
  await flush();
  assert.equal(p.g.posts().length, 1);
  assert.deepEqual(p.g.rules.defaults.builtin, { mkfs: false });
  const real = p.w.fetch;
  p.w.fetch = async () => ({ ok: false, status: 503, headers: { get: () => null }, json: async () => ({ error: 'rule set unavailable' }) });
  await p.w.SshRules.reload();
  assert.match(p.text('ssh-rules-banners'), /could not be loaded: rule set unavailable/);
  assert.ok([...p.row('mkfs').querySelectorAll('button')].every(b => b.disabled));
  p.w.fetch = real;
  await p.click('Reload');
  assert.equal(p.button('Off', p.row('mkfs')).disabled, false);
});

test('keyboard focus stays on the control after a save; every control has a name', async () => {
  const p = await page({ rules: { ...EMPTY, groups: { lab: {} } } });
  p.w.SshRules.selectLayer('group', 'lab');
  p.button('Off', p.row('mkfs')).focus();
  await p.click('Off', p.row('mkfs'));
  assert.equal(p.doc.activeElement, p.button('Off', p.row('mkfs')));
  await p.click('Add custom rule');
  for (const c of p.section.querySelectorAll('input, select, textarea')) {
    assert.ok(c.closest('label') || [...p.doc.querySelectorAll('label')].some(l => l.htmlFor && l.htmlFor === c.id), c.outerHTML);
  }
  const ids = [...p.doc.querySelectorAll('[id]')].map(e => e.id);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
});

test('other scripts: the data, selectLayer, one change event and one when the save has ended', async () => {
  const p = await page({ rules: { ...EMPTY, groups: { lab: {} } } });
  const events = [];
  p.doc.addEventListener('patchbay:ssh-rules', (e) => events.push(e.detail));
  p.w.SshRules.selectLayer('group', 'lab');
  p.w.SshRules.selectLayer('group', 'lab');
  assert.equal(p.w.SshRules.selectLayer('group', 'nope'), false);
  assert.deepEqual(events.map(e => [e.reason, e.layer.kind, e.layer.name]), [['layer', 'group', 'lab']]);
  await p.click('Off', p.row('mkfs'));
  assert.deepEqual(events.map(e => e.reason), ['layer', 'data', 'ready']);
  assert.equal(events[1].data, p.w.SshRules.data);
  assert.equal(events[1].revision, '2');
});

test('script.js: when the live connection breaks the lock is not confirmed, and it is read again once it is back', async () => {
  const g = fakeGateway();
  const answer = g.answer;
  g.answer = (m, url, b, h) => (/ssh-rules|locks/.test(url) ? answer(m, url, b, h) : { status: 200, body: { success: true, mcpServers: {}, pending: [], pinned: {}, states: [] } });
  const w = new JSDOM(HTML, { runScripts: 'outside-only', url: 'http://127.0.0.1/admin/' }).window;
  const doc = w.document;
  w.fetch = g.fetch;
  w.console.log = () => {}; w.console.error = () => {};
  const streams = [];
  w.EventSource = class { constructor() { this.on = {}; this.readyState = 1; streams.push(this); } addEventListener(n, f) { this.on[n] = f; } close() { this.readyState = 2; } };
  w.EventSource.OPEN = 1; w.EventSource.CLOSED = 2;
  // The waits before a new attempt, run by hand.
  const waits = [];
  const realTimeout = w.setTimeout.bind(w);
  w.setTimeout = (f, ms) => (f.name === 'connectAdminSSE' ? waits.push({ f, ms }) : realTimeout(f, ms));
  await flush();
  for (const f of ['html.js', 'servers.js', 'locks.js', 'ssh-rules.js', 'script.js']) w.eval(readFileSync(path.join(PUBLIC, f), 'utf8'));
  doc.dispatchEvent(new w.Event('DOMContentLoaded'));
  await flush(); await flush();
  const badge = doc.getElementById('ai-lock-badge');
  badge.click();
  await flush();
  streams[0].on.connected({ data: '{}' });
  await flush();
  assert.equal(badge.textContent, 'AI rule edits: Locked');

  streams[0].onerror({});
  assert.equal(badge.textContent, 'AI rule edits: Locked, not confirmed');
  assert.equal(streams[0].readyState, 2);
  // Meanwhile, without an event reaching this page:
  g.locks = { aiRuleEdits: { locked: false, relockAt: null } };
  g.rev = 7; g.rules.defaults = { builtin: { mkfs: false } };
  waits[0].f();
  streams[1].onerror({});
  waits[1].f();
  assert.deepEqual(waits.map(x => x.ms), [2000, 4000], 'the wait grows');
  assert.equal(badge.textContent, 'AI rule edits: Locked, not confirmed');
  streams[2].on.connected({ data: '{}' });
  await flush();
  assert.equal(badge.textContent, 'AI rule edits: Unlocked');
  assert.equal(w.SshRules.revision, '7');

  streams[2].onerror({});
  assert.equal(waits[2].ms, 8000, 'still growing: it broke at once');
  doc.getElementById('logout-button').click();
  await flush();
  assert.equal(badge.style.display, 'none', 'signed out: not shown');
});

test('script.js: the nav button and the lock badge open the tab; the one SSE connection feeds it; sign-out clears it', async () => {
  const g = fakeGateway();
  const answer = g.answer;
  g.answer = (m, url, b, h) => (/ssh-rules|locks/.test(url) ? answer(m, url, b, h) : { status: 200, body: { success: true, mcpServers: {}, pending: [], pinned: {}, states: [] } });
  const dom = new JSDOM(HTML, { runScripts: 'outside-only', url: 'http://127.0.0.1/admin/' });
  const w = dom.window;
  const doc = w.document;
  w.fetch = g.fetch;
  w.console.log = () => {}; w.console.error = () => {};
  const streams = [];
  w.EventSource = class { constructor(url) { this.url = url; this.on = {}; this.readyState = 1; streams.push(this); } addEventListener(n, f) { this.on[n] = f; } close() { this.readyState = 2; } };
  w.EventSource.OPEN = 1; w.EventSource.CLOSED = 2;
  await flush();
  for (const f of ['html.js', 'servers.js', 'locks.js', 'ssh-rules.js', 'script.js']) w.eval(readFileSync(path.join(PUBLIC, f), 'utf8'));
  doc.dispatchEvent(new w.Event('DOMContentLoaded'));
  await flush(); await flush();
  const section = doc.getElementById('sshrules-section');
  assert.equal(section.style.display, 'none');
  doc.getElementById('ai-lock-badge').click();
  await flush();
  assert.equal(section.style.display, 'block');
  assert.ok(doc.getElementById('nav-sshrules').classList.contains('active'));
  assert.equal(doc.querySelectorAll('#ssh-rules-table tbody tr').length, 14);
  assert.equal(streams.length, 1);
  g.rev = 9; g.rules.defaults = { builtin: { mkfs: false } };
  streams[0].on.ssh_rules_changed({ data: '{"revision":"9"}' });
  await flush();
  assert.equal(w.SshRules.revision, '9');
  doc.getElementById('nav-servers').click();
  doc.getElementById('nav-sshrules').click();
  await flush();
  assert.equal(section.style.display, 'block');
  doc.getElementById('logout-button').click();
  await flush();
  assert.equal(w.SshRules.data, null);
  assert.equal(doc.getElementById('ssh-rules-table').textContent, '');
});

test('a host whose saved copy is not the running one says what a reload changes', async () => {
  const p = await page({ hosts: [bundled('soon', { bundled: false, bundledAfterReload: true }), bundled('until', { bundledAfterReload: false }), bundled('ext', { bundled: false })] });
  const badge = (name) => p.host(name).querySelector('.ssh-badge').textContent;
  const mark = (name) => p.host(name).querySelector('input[type="checkbox"]').disabled;
  assert.deepEqual(['soon', 'until', 'ext'].map(badge), ['npx', 'bundled', 'npx']);
  assert.match(p.host('soon').textContent, /Runs the bundled ssh-mcp after the next reload/);
  assert.match(p.host('until').textContent, /Runs another ssh-mcp after the next reload/);
  assert.doesNotMatch(p.host('ext').textContent, /after the next reload/);
  assert.deepEqual(['soon', 'until', 'ext'].map(mark), [false, false, true], 'can be marked before the reload that needs it');
  p.w.SshRules.selectLayer('host', 'soon');
  assert.match(p.section.textContent, /not enforced on it until the servers are reloaded/);
});

/** The whole signed-in page with script.js, the SSH rules tab open, live streams run by hand and a clock that only `tick` moves. */
async function livePage(options) {
  const g = fakeGateway(options);
  const answer = g.answer;
  g.answer = (m, url, b, h) => (/ssh-rules|locks/.test(url) ? answer(m, url, b, h) : { status: 200, body: { success: true, mcpServers: {}, pending: [], pinned: {}, states: [] } });
  const w = new JSDOM(HTML, { runScripts: 'outside-only', url: 'http://127.0.0.1/admin/' }).window;
  const doc = w.document;
  w.fetch = g.fetch;
  w.console.log = () => {}; w.console.error = () => {};
  w.confirm = () => true;
  const streams = [];
  w.EventSource = class { constructor() { this.on = {}; this.readyState = 1; streams.push(this); } addEventListener(n, f) { this.on[n] = f; } close() { this.readyState = 2; } };
  w.EventSource.OPEN = 1; w.EventSource.CLOSED = 2;
  await flush();
  let now = 0;
  let ids = 0;
  const timers = new Map();
  w.setTimeout = (fn, ms = 0) => { timers.set(++ids, { fn, at: now + ms }); return ids; };
  w.clearTimeout = (id) => { timers.delete(id); };
  const tick = async (ms) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
      await flush();
    }
    now = end;
  };
  for (const f of ['html.js', 'servers.js', 'locks.js', 'ssh-rules.js', 'script.js']) w.eval(readFileSync(path.join(PUBLIC, f), 'utf8'));
  doc.dispatchEvent(new w.Event('DOMContentLoaded'));
  await flush(); await flush();
  const badge = doc.getElementById('ai-lock-badge');
  badge.click();
  await flush();
  const send = async (event, data = {}) => { streams.at(-1).on[event]?.({ data: JSON.stringify(data) }); await flush(); };
  return { g, w, doc, streams, tick, send, badge, connect: () => send('connected'), fail: async () => { streams.at(-1).onerror({}); await flush(); } };
}

test('an expired session stops the live connection until the page is used again, and keeps what was typed', async () => {
  const p = await livePage();
  await p.connect();
  const json = p.doc.getElementById('ssh-rules-json-text');
  json.value = 'being typed';
  json.dispatchEvent(new p.w.Event('input', { bubbles: true }));
  const signedIn = p.g.answer;
  p.g.answer = () => ({ status: 401, body: { error: 'Unauthorized' } });
  await p.fail();
  await p.tick(600_000);
  assert.equal(p.streams.length, 1, 'no more attempts');
  assert.equal(p.badge.textContent, 'AI rule edits: Unknown');
  assert.equal(json.value, 'being typed');
  assert.equal(p.doc.getElementById('main-content').style.display, 'block');

  p.w.dispatchEvent(new p.w.Event('focus'));
  assert.equal(p.streams.length, 2, 'one attempt when the page is used again');
  await p.fail();
  await p.tick(600_000);
  assert.equal(p.streams.length, 2);

  p.g.answer = signedIn; // signed in again, in another tab
  p.w.dispatchEvent(new p.w.Event('focus'));
  await p.connect();
  assert.equal(p.badge.textContent, 'AI rule edits: Locked');
  p.w.dispatchEvent(new p.w.Event('focus'));
  assert.equal(p.streams.length, 3, 'a working connection is left alone');

  p.g.answer = () => ({ status: 502, body: {} });
  await p.fail();
  await p.tick(8000);
  assert.equal(p.streams.length, 4, 'any other failure is tried again');
});

test('signing out while the page asks whether the session has ended: nothing comes back afterwards', async () => {
  const p = await livePage();
  await p.connect();
  const fetch = p.w.fetch;
  let answer;
  p.w.fetch = (url, opts) => (String(url) === '/admin/locks' ? new Promise(r => { answer = r; }) : fetch(url, opts));
  await p.fail();
  assert.ok(answer, 'asked');
  p.doc.getElementById('logout-button').click();
  await flush();
  assert.equal(p.badge.style.display, 'none');
  answer({ ok: false, status: 401, headers: { get: () => null }, json: async () => ({ error: 'Unauthorized' }) });
  await flush();
  assert.equal(p.badge.style.display, 'none', 'the badge stays hidden');
  p.w.dispatchEvent(new p.w.Event('focus'));
  await p.tick(600_000);
  assert.equal(p.streams.length, 1, 'no connection while signed out');
});

test('without a rules file a reconnect keeps unsaved edits, and they can be saved; a real change is still noticed', async () => {
  const changed = 'The rules changed on the gateway';
  const setup = async () => {
    const p = await livePage({ exists: false });
    await p.connect();
    p.dock = () => p.doc.getElementById('ssh-rules-dock').textContent;
    p.type = (node, value) => { node.value = value; node.dispatchEvent(new p.w.Event('input', { bubbles: true })); };
    p.press = async (text) => { [...p.doc.querySelectorAll('#sshrules-section button')].find(b => b.textContent === text).click(); await flush(); };
    p.reconnect = async () => { await p.fail(); await p.tick(2000); await p.connect(); };
    return p;
  };
  const json = JSON.stringify({ ...EMPTY, defaults: { builtin: { mkfs: false } } });

  let p = await setup();
  await p.press('Add custom rule');
  const [pattern, label] = p.doc.querySelectorAll('#ssh-rules-form input');
  p.type(pattern, 'wipe-it');
  p.type(label, 'No wiping');
  await p.reconnect();
  assert.doesNotMatch(p.dock(), new RegExp(changed));
  assert.equal(p.doc.querySelector('#ssh-rules-form input'), pattern, 'not even redrawn under the cursor');
  p.doc.querySelector('#ssh-rules-form button[type="submit"]').click();
  await flush();
  assert.equal(p.g.rules.defaults.custom?.[0].pattern, 'wipe-it', p.dock());

  p = await setup();
  p.type(p.doc.getElementById('ssh-rules-json-text'), json);
  await p.reconnect();
  assert.equal(p.doc.getElementById('ssh-rules-json-text').value, json);
  assert.doesNotMatch(p.dock(), new RegExp(changed));
  await p.press('Save JSON');
  assert.deepEqual(p.g.rules, JSON.parse(json));

  // Still no file, but the last good copy shown for it is another one; and a file that has appeared.
  for (const change of [(g) => { g.rules = JSON.parse(json); }, (g) => { g.rules = JSON.parse(json); g.exists = true; g.rev = 4; }]) {
    p = await setup();
    p.type(p.doc.getElementById('ssh-rules-json-text'), '{"mine":1}');
    change(p.g);
    await p.reconnect();
    assert.match(p.dock(), new RegExp(changed));
    assert.equal(p.doc.getElementById('ssh-rules-json-text').value, '{"mine":1}');
  }
});

test('a change event during a read that finds nothing new is not lost', async () => {
  const p = await livePage();
  await p.connect();
  const area = p.doc.getElementById('ssh-rules-json-text');
  area.value = '{"mine":1}';
  area.dispatchEvent(new p.w.Event('input', { bubbles: true }));
  // The answer is from before another admin's save; its event overtakes it.
  const real = p.w.fetch;
  let answer;
  p.w.fetch = async (url, opts) => { const r = await real(url, opts); p.w.fetch = real; const headers = { get: () => '1' }; await new Promise(go => { answer = go; }); return { ...r, headers }; };
  const reading = p.w.SshRules.open();
  await flush();
  p.g.rev = 5; p.g.rules = { ...EMPTY, defaults: { builtin: { mkfs: false } } };
  await p.send('ssh_rules_changed', { revision: '5' });
  answer();
  await reading;
  await flush();
  assert.match(p.doc.getElementById('ssh-rules-dock').textContent, /The rules changed on the gateway/);
  assert.equal(area.value, '{"mine":1}');
});

const BADGE_LOCKED = 'AI rule edits: Locked';
const BADGE_UNSURE = 'AI rule edits: Locked, not confirmed';

test('live stream: the lock is confirmed only while the stream is up, also when the tab is opened during a break', async () => {
  const p = await livePage();
  assert.equal(p.badge.textContent, BADGE_UNSURE, 'read, but nothing would tell of a change yet');
  await p.connect();
  assert.equal(p.badge.textContent, BADGE_LOCKED);
  await p.fail();
  p.doc.getElementById('nav-servers').click();
  p.badge.click();
  await flush();
  assert.equal(p.badge.textContent, BADGE_UNSURE);
  assert.equal(p.doc.getElementById('ssh-rules-lock-state').textContent, BADGE_UNSURE);
  await p.tick(2000);
  // Switched between the last read and the connection.
  p.g.locks = clone(UNLOCKED);
  await p.connect();
  assert.equal(p.badge.textContent, 'AI rule edits: Unlocked');
});

test('live stream: locking and unlocking work while a proxy blocks it', async () => {
  const p = await livePage(); // never connected
  const toggle = p.doc.getElementById('ssh-rules-lock-toggle');
  const flip = async (on) => { toggle.checked = on; toggle.dispatchEvent(new p.w.Event('change', { bubbles: true })); await flush(); };
  assert.deepEqual([toggle.disabled, toggle.indeterminate, toggle.checked], [false, false, false]);
  await flip(true);
  assert.equal(p.g.locks.aiRuleEdits.locked, false);
  assert.equal(p.badge.textContent, 'AI rule edits: Unlocked, not confirmed');
  assert.deepEqual([toggle.indeterminate, toggle.checked], [false, true]);
  await flip(false);
  assert.equal(p.g.locks.aiRuleEdits.locked, true);
  assert.equal(p.badge.textContent, BADGE_UNSURE);
  // Each attempt that fails leaves the switch as it is.
  await p.fail();
  await p.tick(2000);
  await p.fail();
  assert.equal(toggle.indeterminate, false);
  await flip(true);
  assert.equal(p.g.locks.aiRuleEdits.locked, false);
});

test('live stream: 60 s without any event counts as a break; a keep-alive or any other event does not let it come to that', async () => {
  const p = await livePage();
  await p.connect();
  for (const event of ['keep_alive', 'backend_state', 'keep_alive']) {
    await p.tick(59_000);
    await p.send(event);
  }
  await p.tick(59_000);
  assert.equal(p.streams.length, 1);
  assert.equal(p.badge.textContent, BADGE_LOCKED);
  await p.tick(1_000);
  assert.equal(p.streams[0].readyState, 2, 'the silent one is closed');
  assert.equal(p.badge.textContent, BADGE_UNSURE);
  await p.tick(2_000);
  assert.equal(p.streams.length, 2);
  await p.connect();
  assert.equal(p.badge.textContent, BADGE_LOCKED);
  // One that never even opens is given up too.
  await p.fail();
  await p.tick(4_000);
  assert.equal(p.streams.length, 3);
  await p.tick(60_000);
  assert.equal(p.streams[2].readyState, 2);
  // Signed out: no timer opens it again.
  p.doc.getElementById('logout-button').click();
  await flush();
  const { length } = p.streams;
  await p.tick(600_000);
  assert.equal(p.streams.length, length);
});

test('live stream: the wait before a new attempt is short again only after 30 s of good connection', async () => {
  const p = await livePage();
  await p.connect();
  /** Seconds until the next attempt. */
  const wait = async () => { const { length } = p.streams; for (let s = 1; ; s++) { await p.tick(1000); if (p.streams.length > length) return s; assert.ok(s < 100); } };
  for (const seconds of [2, 4, 8]) { // a proxy that lets it connect, then cuts it
    await p.fail();
    assert.equal(await wait(), seconds);
    await p.connect();
  }
  await p.tick(29_000);
  await p.fail();
  assert.equal(await wait(), 16);
  await p.connect();
  await p.tick(30_000);
  await p.fail();
  assert.equal(await wait(), 2);
});

// ------------------------------------------------------------------ fix round 1

/** Another admin's save: the gateway has `rules` at a new revision. */
const elsewhere = (p, rules) => { p.g.rev = (Number(p.g.rev) || 0) + 1; p.g.exists = true; p.g.extra = {}; p.g.rules = clone(rules); };
const announce = async (p) => { p.w.SshRules.onRulesChanged(String(p.g.rev)); await flush(); };

test('F1: a refused "Save this copy back" is dropped, and says so, once the file has changed', async () => {
  const p = await page({ rules: { ...EMPTY, defaults: { builtin: { mkfs: false } } }, exists: false, extra: { fileMissing: true, neverValid: false } });
  const newer = { ...EMPTY, defaults: { builtin: { 'rm-root': false } }, groups: { newer: {} } };
  elsewhere(p, newer);
  await p.click('Save this copy back');
  assert.match(p.text('ssh-rules-dock'), /Not saved: the last good copy/);
  await p.click('Reload');
  assert.equal(p.button('Try again'), undefined);
  assert.match(p.text('ssh-rules-dock'), /no longer offered: the last good copy/);
  assert.deepEqual(p.g.rules, newer);
  await p.click('Close', p.doc.getElementById('ssh-rules-dock'));
  assert.equal(p.text('ssh-rules-dock'), '');
  // Refused for another reason, the file unchanged: it can be tried again, at its own revision.
  const q = await page({ rules: { ...EMPTY, defaults: { builtin: { mkfs: false } } }, exists: false, extra: { fileMissing: true, neverValid: false } });
  q.g.fail = { status: 503, body: { error: 'busy' } };
  await q.click('Save this copy back');
  await q.click('Try again');
  assert.equal(q.g.posts().at(-1).headers['X-Config-Revision'], 'none');
  assert.equal(q.g.exists, true);
});

test('F1: other refused changes are applied again to the fresh file, or refused when their target is gone', async () => {
  const p = await page({ rules: { ...EMPTY, defaults: { custom: [custom('c1')] }, groups: { old: {} }, hosts: { gone01: {} } } });
  const refuse = async (act) => { p.g.fail = { status: 503, body: { error: 'busy' } }; await act(); };
  await refuse(() => p.click('Disable', p.row('c1')));
  await refuse(() => p.click('Remove', p.row('c1')));
  await refuse(() => p.click('Remove', p.doc.getElementById('ssh-rules-banners')));
  p.w.SshRules.selectLayer('group', 'old');
  await refuse(() => p.click('Delete group'));
  assert.equal(p.doc.querySelectorAll('#ssh-rules-dock .danger').length, 4);
  const newer = { ...EMPTY, defaults: { builtin: { mkfs: false } } };
  elsewhere(p, newer);
  await p.w.SshRules.reload();
  const posts = p.g.posts().length;
  for (let i = 0; i < 4; i++) { p.doc.querySelectorAll('#ssh-rules-dock .danger')[0].querySelector('button').click(); await flush(); }
  assert.equal(p.g.posts().length, posts, 'nothing to send: every target is gone');
  assert.equal(p.doc.querySelectorAll('#ssh-rules-dock .danger').length, 4, 'and nothing is dropped silently');
  assert.deepEqual(p.g.rules, newer);
});

test('F2: an untouched edit form takes the new version; a changed one never reverts the other change', async () => {
  const start = { ...EMPTY, defaults: { custom: [custom('c1')] } };
  const stronger = { ...EMPTY, defaults: { custom: [custom('c1', { pattern: 'STRONGER' })] } };
  let p = await page({ rules: start });
  await p.click('Edit', p.row('c1'));
  elsewhere(p, stronger);
  await announce(p);
  assert.equal(p.field('Pattern').value, 'STRONGER');
  p.type(p.field('Label'), 'mine');
  await p.submit();
  assert.deepEqual(p.g.rules.defaults.custom, [custom('c1', { pattern: 'STRONGER', label: 'mine' })]);

  const conflict = async () => {
    p = await page({ rules: start });
    await p.click('Edit', p.row('c1'));
    p.type(p.field('Label'), 'mine');
    elsewhere(p, stronger);
    await announce(p);
    await p.click('Reload');
    const posts = p.g.posts().length;
    for (const part of ['changed on the gateway', 'STRONGER', 'run-c1', 'mine']) assert.ok(p.text('ssh-rules-form').includes(part), part);
    await p.submit();
    assert.equal(p.g.posts().length, posts, 'refused');
    assert.match(p.text('ssh-rules-form'), /Not saved: the rule changed on the gateway/);
    assert.equal(p.field('Label').value, 'mine');
  };
  await conflict();
  await p.click("Use the gateway's version");
  assert.equal(p.field('Pattern').value, 'STRONGER');
  assert.equal(p.field('Label').value, 'Label of c1');
  await conflict();
  await p.click('Keep mine');
  await p.submit();
  assert.deepEqual(p.g.rules.defaults.custom, [custom('c1', { label: 'mine' })]);

  // On/off changed elsewhere is not a conflict, and is kept.
  p = await page({ rules: start });
  await p.click('Edit', p.row('c1'));
  p.type(p.field('Label'), 'mine');
  elsewhere(p, { ...EMPTY, defaults: { custom: [custom('c1', { enabled: false })] } });
  await announce(p);
  await p.click('Reload');
  await p.submit();
  assert.deepEqual(p.g.rules.defaults.custom, [custom('c1', { label: 'mine', enabled: false })]);

  // Removed elsewhere.
  p = await page({ rules: start });
  await p.click('Edit', p.row('c1'));
  elsewhere(p, EMPTY);
  await announce(p);
  assert.equal(p.text('ssh-rules-form'), '');
  assert.match(p.text('ssh-rules-dock'), /Rule c1 was removed on the gateway/);
});

test('F3: during a save every control is really off; what still gets through is kept, not lost', async () => {
  const p = await page({ hosts: [bundled('gw')], rules: { ...EMPTY, groups: { lab: {} } } });
  const real = p.w.fetch;
  let go;
  p.w.fetch = async (u, o = {}) => { if (o.method === 'POST') await new Promise(r => { go = r; }); return real(u, o); };
  const before = [...p.section.querySelectorAll('button, input, select, textarea')].map(c => c.disabled);
  const off = p.button('Off', p.row('mkfs'));
  const box = p.host('gw').querySelector('input');
  off.focus();
  off.click();
  await flush();
  // The AI lock stays usable, so AI edits can be locked at any time.
  const live = () => [...p.section.querySelectorAll('button, input, select, textarea')].filter(c => !c.disabled && !c.closest('.ssh-rules-lock'));
  assert.deepEqual(live().map(c => c.outerHTML), []);
  p.w.SshRules.selectLayer('group', 'lab'); // another script renders during the save
  assert.deepEqual(live().map(c => c.outerHTML), []);
  p.w.SshRules.selectLayer('default');
  await p.change(box, true); // an event that was already on its way
  go();
  await flush();
  assert.deepEqual(p.g.rules.defaults, { builtin: { mkfs: false } });
  assert.match(p.text('ssh-rules-dock'), /Not saved: host gw marked.*still being saved/);
  assert.equal(p.host('gw').querySelector('input').checked, false);
  assert.equal(p.doc.activeElement, p.button('Off', p.row('mkfs')), 'focus is back');
  p.w.fetch = real;
  await p.click('Try again');
  assert.equal(p.g.rules.hosts.gw.gatewayHost, true);
  assert.equal(p.text('ssh-rules-dock'), '');
  assert.deepEqual([...p.section.querySelectorAll('button, input, select, textarea')].map(c => c.disabled), before, 'every control is as it was');
});

test('F4: a change event during the reload after a save is not dropped', async () => {
  const p = await page();
  const real = p.w.fetch;
  let go;
  p.w.fetch = async (u, o = {}) => {
    const r = await real(u, o);
    if (o.method) return r;
    const rev = String(p.g.rev);
    await new Promise(q => { go = q; });
    return { ...r, headers: { get: () => rev } };
  };
  p.button('Off', p.row('mkfs')).click();
  await flush();
  p.w.fetch = real;
  elsewhere(p, { ...EMPTY, defaults: { builtin: { 'rm-root': false } } });
  p.w.SshRules.onRulesChanged(String(p.g.rev));
  go();
  await flush();
  assert.equal(p.w.SshRules.revision, String(p.g.rev));
  assert.equal(p.pressed(p.row('rm-root')), 'Off');
  assert.equal(p.pressed(p.row('mkfs')), 'On');
});

test('F5: the first-save prompt uses selfHosts, in every state, and never offers to mark a refused name', async () => {
  const name = 'gw"x';
  const p = await page({ hosts: [bundled(name)], extra: { ...INVALID, selfHosts: [self(name, { marked: null, markable: false })], selfHostWarnings: [] } });
  p.type(p.doc.getElementById('ssh-rules-json-text'), JSON.stringify(EMPTY));
  await p.click('Save JSON');
  const modal = p.doc.getElementById('ssh-rules-mark-modal');
  assert.match(modal.textContent, /gw"x \(cannot be marked: .*Rename it on the Servers tab first/);
  assert.equal(p.button('Mark and save', modal), undefined);
  await p.click('Save without marking', modal);
  assert.deepEqual(p.lastPost(), EMPTY);
  // The card does not offer it either.
  const q = await page({ hosts: [bundled(name)], extra: { selfHosts: [self(name, { markable: false })] } });
  assert.equal(q.host(name).querySelector('input').disabled, true);
  assert.match(q.host(name).textContent, /Rename it on the Servers tab first/);
  // The wording of the warnings decides nothing.
  const r = await page({ exists: false, hosts: [bundled('gw')], extra: { selfHostWarnings: [selfWarning('gw')], selfHosts: [] } });
  await r.click('Off', r.row('mkfs'));
  assert.equal(r.doc.getElementById('ssh-rules-mark-modal'), null);
});

test('F6: invisible characters are escaped in the JSON note and in change texts', async () => {
  const p = await page();
  p.type(p.doc.getElementById('ssh-rules-json-text'), JSON.stringify({ ...EMPTY, hosts: { 'a\u202e': 3 } }));
  await p.click('Save JSON');
  assert.ok(p.text('ssh-rules-json-note').includes('a\\u202e'));
  await p.click('Undo my edits');
  await p.click('Add custom rule');
  p.type(p.field('Label'), 'x\u202ey');
  p.type(p.field('Pattern'), 'x');
  const real = p.w.fetch; // a gateway that takes it, to see the text of the saved change
  p.w.fetch = async (u, o = {}) => (o.method ? { ok: true, status: 200, headers: { get: () => '1' }, json: async () => ({ success: true }) } : real(u, o));
  await p.submit();
  assert.ok(p.text('ssh-rules-status').includes('x\\u202ey'), p.text('ssh-rules-status'));
});

test('F7: two refused changes are both kept', async () => {
  const p = await page();
  for (const id of ['mkfs', 'rm-root']) { p.g.fail = { status: 503, body: { error: `no ${id}` } }; await p.click('Off', p.row(id)); }
  const entries = () => [...p.doc.querySelectorAll('#ssh-rules-dock .danger')];
  assert.deepEqual(entries().map(e => /mkfs|rm-root/.exec(e.textContent)[0]), ['mkfs', 'rm-root']);
  await p.click('Try again', entries()[1]);
  assert.deepEqual(p.g.rules.defaults.builtin, { 'rm-root': false });
  assert.equal(entries().length, 1);
  await p.click('Try again', entries()[0]);
  assert.deepEqual(p.g.rules.defaults.builtin, { 'rm-root': false, mkfs: false });
  assert.equal(entries().length, 0);
});

test('F8: a group is saved on its own step, and asks before it drops settings', async () => {
  const rules = { ...EMPTY, groups: { a: { custom: [custom('g1', { enabled: false })] }, b: {}, c: {} }, hosts: { web01: { group: 'a', custom: [{ id: 'g1', enabled: true }] } } };
  const p = await page({ rules });
  const save = () => p.button('Save group', p.host('web01'));
  assert.equal(save().disabled, true);
  await p.pick('web01', 'b'); // arrow keys
  await p.pick('web01', 'c');
  assert.equal(p.g.posts().length, 0);
  assert.match(p.host('web01').textContent, /Not saved yet\. Saved now: a\./);
  // A pick survives another save, and counts as an unsaved edit.
  await p.click('Off', p.row('mkfs'));
  assert.equal(p.host('web01').querySelector('select').value, 'c');
  p.yes = false;
  await p.click('Save group', p.host('web01'));
  assert.match(p.confirms.at(-1), /g1 \(on\) on host web01/);
  assert.equal(p.g.posts().length, 1);
  assert.equal(p.host('web01').querySelector('select').value, 'c');
  p.yes = true;
  p.g.fail = { status: 503, body: { error: 'busy' } };
  await p.click('Save group', p.host('web01'));
  assert.match(p.host('web01').textContent, /Not saved: busy/);
  await p.click('Save group', p.host('web01'));
  assert.deepEqual(p.g.rules.hosts, { web01: { group: 'c' } });
  assert.doesNotMatch(p.host('web01').textContent, /Not saved/);
  const asked = p.confirms.length;
  await p.group('web01', 'b');
  assert.equal(p.confirms.length, asked, 'nothing to drop, nothing to ask');
  await p.pick('web01', 'c');
  elsewhere(p, { ...EMPTY, groups: { a: {} } });
  await announce(p);
  assert.match(p.text('ssh-rules-dock'), /changed on the gateway/);
  await p.click('Reload');
  assert.match(p.text('ssh-rules-dock'), /group picked for web01 was not saved: there is no group c/);
});

test('F9: the prompt keeps the keyboard after a click on the backdrop, and Escape always closes it', async () => {
  const p = await page({ exists: false, hosts: [bundled('gw')], extra: { selfHosts: [self('gw')] } });
  const off = p.button('Off', p.row('mkfs'));
  off.focus();
  off.click();
  await flush();
  const modal = () => p.doc.getElementById('ssh-rules-mark-modal');
  const behind = () => [...p.doc.body.children].filter(n => n !== modal());
  assert.ok(behind().every(n => n.hasAttribute('inert')));
  // A change that still gets through does not replace the question; it is kept.
  p.button('Off', p.row('rm-root')).click();
  await flush();
  assert.equal(p.doc.querySelectorAll('#ssh-rules-mark-modal').length, 1);
  assert.match(p.text('ssh-rules-dock'), /Not saved: .*rm-root/);
  p.doc.activeElement.blur(); // what a click on the backdrop does
  assert.equal(p.doc.activeElement, p.doc.body);
  assert.equal(p.key('Tab').defaultPrevented, true);
  assert.ok(modal().contains(p.doc.activeElement));
  p.doc.activeElement.blur();
  p.key('Tab', { shiftKey: true });
  assert.ok(modal().contains(p.doc.activeElement));
  p.doc.activeElement.blur();
  p.key('Escape');
  assert.equal(modal(), null);
  assert.ok(behind().every(n => !n.hasAttribute('inert')));
  assert.equal(p.doc.activeElement, p.button('Off', p.row('mkfs')));
  assert.equal(p.g.posts().length, 0);
  assert.equal(p.key('Tab').defaultPrevented, false, 'the page has its keyboard back');
});

// ------------------------------------------------------------------- follow-up

/** Catch the page's 30 s timers, to let them run out without waiting. */
function timeouts(p) {
  const real = p.w.setTimeout.bind(p.w);
  const due = new Map();
  p.w.setTimeout = (fn, ms, ...rest) => { const id = real(ms === 30_000 ? () => {} : fn, ms === 30_000 ? 0 : ms, ...rest); if (ms === 30_000) due.set(id, fn); return id; };
  const clear = p.w.clearTimeout.bind(p.w);
  p.w.clearTimeout = (id) => { due.delete(id); clear(id); };
  return { due, runOut: async () => { const all = [...due.values()]; due.clear(); assert.ok(all.length, 'a 30 s timer is running'); for (const fn of all) fn(); await flush(); } };
}
const never = () => new Promise(() => {});
const danger = (p) => [...p.doc.querySelectorAll('#ssh-rules-dock .danger')];

test('G-B: a saved change does not silently remove a different refused one on the same rule', async () => {
  const p = await page({ rules: { ...EMPTY, defaults: { custom: [custom('c1')] } } });
  p.g.fail = { status: 503, body: { error: 'busy' } };
  await p.click('Remove', p.row('c1'));
  await p.click('Disable', p.row('c1'));
  assert.equal(danger(p).length, 1);
  assert.match(p.text('ssh-rules-dock'), /Not saved: custom rule c1 removed/);
  // The same setting: the later change replaces the refused one, and the page says so.
  p.g.fail = { status: 503, body: { error: 'busy' } };
  await p.click('Off', p.row('mkfs'));
  p.w.SshRules.selectLayer('default');
  await p.click('Discard', danger(p)[0]);
  p.g.rules.defaults.builtin = { mkfs: false };
  await p.w.SshRules.reload();
  await p.click('On', p.row('mkfs'));
  assert.equal(danger(p).length, 0);
  assert.match(p.text('ssh-rules-dock'), /no longer offered: mkfs off for the default list\. A later change of the same setting was saved: mkfs on/);
});

test('G-A: an old copy is not offered again when the file is missing both times but the last good copy is newer', async () => {
  const old = { ...EMPTY, defaults: { builtin: { mkfs: false } } };
  const newer = { ...EMPTY, defaults: { builtin: { 'rm-root': false } } };
  const missing = { exists: false, extra: { fileMissing: true, neverValid: false } };
  const p = await page({ rules: old, ...missing });
  p.g.fail = { status: 503, body: { error: 'busy' } };
  await p.click('Save this copy back');
  await p.w.SshRules.reload();
  assert.ok(p.button('Try again'), 'the same copy stays');
  p.g.rules = clone(newer);
  await p.w.SshRules.reload();
  assert.equal(p.button('Try again'), undefined);
  assert.match(p.text('ssh-rules-dock'), /no longer offered: the last good copy/);
  await p.click('Save this copy back');
  assert.deepEqual(p.lastPost(), newer);

  // Not reloaded yet: the event alone stops both the banner's button and the JSON text.
  const q = await page({ rules: old, ...missing });
  q.type(q.doc.getElementById('ssh-rules-json-text'), JSON.stringify(EMPTY));
  q.g.rules = clone(newer);
  q.w.SshRules.onRulesChanged('none');
  await flush();
  await q.click('Save this copy back');
  await q.click('Save JSON');
  assert.equal(q.g.posts().length, 0);
  assert.match(q.text('ssh-rules-dock'), /Reload first/);
  assert.match(q.text('ssh-rules-json-note'), /Reload first/);
});

test('G-C: a save without an answer ends after 30 s, reads the rules again, and only then offers a retry', async () => {
  const start = async () => { const p = await page(); return { p, real: p.w.fetch, t: timeouts(p) }; };
  // Not saved.
  let { p, real, t } = await start();
  p.w.fetch = (u, o = {}) => (o.method === 'POST' ? never() : real(u, o));
  await p.click('Off', p.row('mkfs'));
  assert.equal(p.button('Off', p.row('mkfs')).disabled, true);
  const gets = p.g.log.length;
  await t.runOut();
  assert.equal(p.g.log.length, gets + 1, 'read again');
  assert.match(p.text('ssh-rules-dock'), /mkfs off.*did not answer within 30 s.*Check them before you try again/);
  p.w.fetch = real;
  await p.click('Try again');
  assert.deepEqual(p.g.rules.defaults, { builtin: { mkfs: false } });

  // Not there at first, but it arrives later.
  ({ p, real, t } = await start());
  p.w.fetch = (u, o = {}) => (o.method === 'POST' ? never() : real(u, o));
  await p.click('Off', p.row('mkfs'));
  await t.runOut();
  elsewhere(p, { ...EMPTY, defaults: { builtin: { mkfs: false } } });
  await announce(p);
  assert.equal(p.button('Try again'), undefined);
  await p.click('Reload');
  assert.equal(danger(p).length, 0);
  assert.match(p.text('ssh-rules-dock'), /Saved after all: mkfs off/);

  // Saved, only the answer was lost: a new rule must not be added twice.
  ({ p, real, t } = await start());
  const lost = async (u, o = {}) => { const r = await real(u, o); return o.method === 'POST' ? never() : r; };
  const add = async () => { await p.click('Add custom rule'); p.type(p.field('Pattern'), 'x'); p.type(p.field('Label'), 'mine'); await p.submit(); };
  p.w.fetch = lost;
  await add();
  await t.runOut();
  assert.equal(p.text('ssh-rules-form'), '');
  assert.match(p.text('ssh-rules-status'), /^Saved: custom rule "mine"/);
  assert.equal(p.g.rules.defaults.custom.length, 1);

  // The same, and the read-back hangs too: no retry until the rules were read.
  ({ p, real, t } = await start());
  p.w.fetch = async (u, o = {}) => { if (o.method === 'POST') await real(u, o); return never(); };
  await p.click('Off', p.row('mkfs'));
  await t.runOut();
  await t.runOut();
  assert.match(p.text('ssh-rules-dock'), /may have been saved: reload to see/);
  assert.equal(p.button('Try again'), undefined);
  const reload = p.button('Reload');
  assert.equal(reload.disabled, false);
  p.w.fetch = real;
  reload.click();
  await flush();
  assert.equal(danger(p).length, 0);
  assert.match(p.text('ssh-rules-dock'), /Saved after all: mkfs off/);
  assert.equal(p.pressed(p.row('mkfs')), 'Off');
});

test('G-C: the controls come back when the page itself fails during a save', async () => {
  const p = await page();
  p.w.console.error = () => {};
  const badge = p.w.updateLocksBadge;
  p.w.updateLocksBadge = () => { throw new Error('boom'); };
  p.button('Off', p.row('mkfs')).click();
  await flush();
  p.w.updateLocksBadge = badge;
  assert.match(p.text('ssh-rules-banners'), /boom/);
  assert.equal(p.doc.getElementById('sshrules-section').getAttribute('aria-busy'), 'false');
  await p.click('Reload', p.doc.getElementById('ssh-rules-banners'));
  assert.equal(p.button('Off', p.row('rm-root')).disabled, false);
});

test('G-C: AI edits can be locked while a save runs, and an older answer does not show them unlocked again', async () => {
  const p = await page();
  p.g.locks = { aiRuleEdits: { locked: false, relockAt: null, changedBy: 'admin', changedAt: null } };
  p.w.updateLocksBadge(p.g.locks);
  const real = p.w.fetch;
  let go;
  p.w.fetch = async (u, o = {}) => { const r = await real(u, o); if (u === '/admin/ssh-rules' && !o.method) await new Promise(q => { go = q; }); return r; };
  p.button('Off', p.row('mkfs')).click();
  await flush();
  const toggle = p.doc.getElementById('ssh-rules-lock-toggle');
  assert.equal(p.button('Off', p.row('mkfs')).disabled, true, 'the save is still running');
  assert.equal(toggle.disabled, false);
  await p.change(toggle, false);
  assert.equal(p.g.locks.aiRuleEdits.locked, true);
  go();
  await flush();
  assert.equal(toggle.checked, false);
  assert.match(p.text('ssh-rules-lock-state'), /Locked/);
});

test('G-D: a retried on/off setting of a rule that is gone says so instead of "Saved"', async () => {
  const p = await page({ rules: { ...EMPTY, defaults: { custom: [custom('c1')] } } });
  p.w.SshRules.selectLayer('host', 'web01');
  p.g.fail = { status: 503, body: { error: 'busy' } };
  await p.click('Off', p.row('c1'));
  elsewhere(p, EMPTY);
  await p.w.SshRules.reload();
  const posts = p.g.posts().length;
  await p.click('Try again');
  assert.equal(p.g.posts().length, posts);
  assert.match(p.text('ssh-rules-dock'), /Rule c1 is gone.*Nothing was changed/);
  assert.doesNotMatch(p.text('ssh-rules-status'), /Saved/);
});

test('G: without a readable server list the first save says it cannot check for the gateway, and asks', async () => {
  const extra = { configError: 'mcp_server.json is not valid JSON.', orphans: [], hosts: [], selfHosts: [] };
  const p = await page({ exists: false, extra });
  p.yes = false;
  await p.click('Off', p.row('mkfs'));
  assert.match(p.confirms.at(-1), /cannot check whether one of the hosts is this gateway/);
  assert.equal(p.g.posts().length, 0);
  assert.equal(p.pressed(p.row('mkfs')), 'On');
  p.yes = true;
  await p.click('Off', p.row('mkfs'));
  assert.equal(p.g.posts().length, 1);
  const q = await page({ extra });
  await q.click('Off', q.row('mkfs'));
  assert.deepEqual(q.confirms, [], 'a valid file: nothing to ask');
});

// ---------------------------------------------- never report an unconfirmed save or lock

const noAnswer = (p, real) => { p.w.fetch = (u, o = {}) => (o.method === 'POST' ? never() : real(u, o)); };
const MISSING = { exists: false, extra: { fileMissing: true, neverValid: false } };
const MKFS_OFF = { ...EMPTY, defaults: { builtin: { mkfs: false } } };

test('H1: without a rules file on disk a lost save is never reported as saved', async () => {
  for (const [options, press] of [[{ rules: MKFS_OFF, ...MISSING }, 'Save this copy back'], [{ exists: false }, 'Save JSON']]) {
    const p = await page(options);
    const t = timeouts(p);
    noAnswer(p, p.w.fetch);
    await p.click(press);
    await t.runOut();
    assert.doesNotMatch(p.section.textContent, /Saved:|Saved after all/, press);
    assert.match(p.section.textContent, /Not saved: .*did not answer within 30 s/, press);
    assert.equal(p.g.exists, false);
  }
});

const UNLOCKED = { aiRuleEdits: { locked: false, relockAt: null, changedBy: 'admin', changedAt: null } };
async function unlockedPage() {
  const p = await page();
  p.g.locks = clone(UNLOCKED);
  p.w.updateLocksBadge(p.g.locks);
  return { p, real: p.w.fetch, toggle: p.doc.getElementById('ssh-rules-lock-toggle'), error: () => p.text('ssh-rules-lock-error') };
}

test('H2: a failed lock request keeps the last known state and says it is not confirmed', async () => {
  const { p, real, toggle, error } = await unlockedPage();
  // Both requests fail.
  p.w.fetch = async () => { throw new Error('Failed to fetch'); };
  await p.change(toggle, false);
  assert.equal(toggle.checked, true);
  assert.match(p.text('ai-lock-badge'), /Unlocked/);
  assert.match(error(), /not known whether the lock was changed.*could not be confirmed/);
  // The request is refused, and only the re-read fails.
  p.w.fetch = async (u, o = {}) => (o.method === 'POST' ? { ok: false, status: 500, json: async () => ({ error: 'disk full' }) } : { ok: false, status: 502, json: async () => ({}) });
  await p.change(toggle, false);
  assert.equal(toggle.checked, true);
  assert.match(error(), /^Not changed: disk full.*could not be confirmed/);
  // Recovery.
  p.w.fetch = real;
  await p.change(toggle, false);
  assert.equal(toggle.checked, false);
  assert.equal(p.text('ssh-rules-lock-state'), 'AI rule edits: Locked');
  assert.equal(error(), '');
});

test('H2: an unreadable state is Unknown everywhere, and the switch can still lock', async () => {
  const { p, real, toggle } = await unlockedPage();
  p.w.fetch = async () => { throw new Error('Failed to fetch'); };
  await p.w.loadLocksBadge();
  assert.equal(p.text('ai-lock-badge'), 'AI rule edits: Unknown');
  assert.equal(p.text('ssh-rules-lock-state'), 'AI rule edits: Unknown');
  assert.equal(toggle.indeterminate, true);
  assert.equal(toggle.disabled, false);
  p.w.fetch = real;
  toggle.click();
  await flush();
  assert.equal(p.g.locks.aiRuleEdits.locked, true, 'a click locks');
  assert.equal(toggle.indeterminate, false);
  assert.equal(p.text('ai-lock-badge'), 'AI rule edits: Locked');
});

test('H3: a timed-out copy that is older than the rules now is not offered again; outdated JSON gets a Reload button', async () => {
  const p = await page({ rules: MKFS_OFF, ...MISSING });
  let real = p.w.fetch;
  let t = timeouts(p);
  noAnswer(p, real);
  await p.click('Save this copy back');
  elsewhere(p, EMPTY);
  await t.runOut();
  assert.equal(p.button('Try again'), undefined);
  assert.match(p.text('ssh-rules-dock'), /no longer offered: the last good copy/);

  const q = await page({ rules: MKFS_OFF, ...MISSING });
  real = q.w.fetch;
  t = timeouts(q);
  noAnswer(q, real);
  q.type(q.doc.getElementById('ssh-rules-json-text'), JSON.stringify(EMPTY));
  await q.click('Save JSON');
  q.g.rules = { ...EMPTY, groups: { newer: {} } }; // still missing, newer last good copy
  await t.runOut();
  q.w.fetch = real;
  await q.click('Save JSON');
  assert.match(q.text('ssh-rules-json-note'), /Reload first/);
  assert.equal(q.g.posts().length, 0);
  await q.click('Reload', q.doc.getElementById('ssh-rules-dock'));
  assert.match(q.doc.getElementById('ssh-rules-json-text').value, /newer/);
  assert.equal(q.text('ssh-rules-dock'), '');
});

test('H4: a rule whose save arrives late is not added twice, also when it was submitted again first', async () => {
  for (const retyped of [false, true]) {
    const p = await page();
    const real = p.w.fetch;
    const t = timeouts(p);
    let late;
    p.w.fetch = (u, o = {}) => { if (o.method !== 'POST') return real(u, o); late = () => real(u, o); return never(); };
    await p.click('Add custom rule');
    p.type(p.field('Pattern'), 'x');
    p.type(p.field('Label'), 'mine');
    await p.submit();
    await t.runOut();
    p.w.fetch = real;
    await late();
    await announce(p);
    await p.submit(); // refused: 409
    if (retyped) p.type(p.field('Label'), 'another');
    await p.click('Reload');
    assert.match(p.text('ssh-rules-dock'), /Saved after all: custom rule "mine"/);
    assert.equal(p.g.rules.defaults.custom.length, 1);
    if (retyped) assert.equal(p.field('Label').value, 'another', 'text typed since then stays');
    else assert.equal(p.text('ssh-rules-form'), '');
  }
});

test('H5: a lock request without an answer says it is not known, then shows what was read', async () => {
  const { p, real, toggle, error } = await unlockedPage();
  const t = timeouts(p);
  p.w.fetch = async (u, o = {}) => { const r = await real(u, o); return o.method === 'POST' ? never() : r; };
  await p.change(toggle, false);
  await t.runOut();
  assert.doesNotMatch(error(), /Not changed/);
  assert.match(error(), /not known whether the lock was changed.*did not answer within 30 s.*was read from the gateway/);
  assert.equal(toggle.checked, false);
  assert.equal(p.text('ai-lock-badge'), 'AI rule edits: Locked');
  // A 200 whose body is cut off is no confirmation either, and the re-read can hang too.
  p.g.locks = clone(UNLOCKED);
  p.w.updateLocksBadge(p.g.locks);
  p.w.fetch = async (u, o = {}) => (o.method === 'POST' ? { ok: true, status: 200, json: async () => { throw new Error('cut'); } } : never());
  await p.change(toggle, false);
  await t.runOut();
  assert.match(error(), /not known.*could not be confirmed/);
  assert.equal(toggle.checked, true);
});

test('H6: a 200 answer to a save that is cut off counts as unanswered', async () => {
  for (const arrives of [true, false]) {
    const p = await page();
    const real = p.w.fetch;
    p.w.fetch = async (u, o = {}) => {
      if (o.method !== 'POST') return real(u, o);
      if (arrives) await real(u, o);
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new Error('cut'); } };
    };
    await p.click('Off', p.row('mkfs'));
    if (arrives) {
      assert.match(p.text('ssh-rules-status'), /^Saved: mkfs off/);
      assert.equal(p.text('ssh-rules-dock'), '');
    } else assert.match(p.text('ssh-rules-dock'), /could not be read.*Check them before you try again/);
  }
});

// ------------------------------------------------- every outcome of a save without an answer

const INVALID_FILE = { fileError: 'not valid JSON', text: '{bad', rules: null, defaults: null, groups: {} };
const FILES = {
  valid: {},
  missing: { rules: MKFS_OFF, ...MISSING },
  invalid: { extra: INVALID_FILE },
  'never existed': { exists: false },
};
/** Each kind of save: how it is made (again), what the page calls it, and the rules files it exists for. */
const SAVES = {
  'on/off': {
    text: 'rm-root off for the default list', files: ['valid', 'missing', 'never existed'],
    first: (p) => p.click('Off', p.row('rm-root')), again: (p) => p.click('Try again'),
  },
  form: {
    text: 'custom rule "mine" added to the default list', files: ['valid', 'missing', 'never existed'],
    first: async (p) => { await p.click('Add custom rule'); p.type(p.field('Pattern'), 'x'); p.type(p.field('Label'), 'mine'); await p.submit(); },
    again: (p) => p.submit(),
  },
  JSON: {
    text: 'the whole file', files: Object.keys(FILES),
    first: async (p) => { p.type(p.doc.getElementById('ssh-rules-json-text'), JSON.stringify({ ...EMPTY, groups: { mine: {} } })); await p.click('Save JSON'); },
    again: (p) => p.click('Save JSON'),
  },
  copy: {
    text: 'the last good copy', files: ['missing'],
    first: (p) => p.click('Save this copy back'), again: (p) => p.click('Try again'),
  },
};
const UNSURE = /Not known whether it was saved/;

for (const [kind, save] of Object.entries(SAVES)) for (const file of save.files) for (const outcome of ['arrived', 'not arrived', "someone else's change", 're-read fails']) for (const repeated of [false, true]) {
  test(`no answer to a save: ${kind}, file ${file}, ${outcome}, ${repeated ? 'repeated' : 'first try'}`, async () => {
    const p = await page(clone(FILES[file]));
    const real = p.w.fetch;
    const t = timeouts(p);
    if (repeated) {
      noAnswer(p, real);
      await save.first(p);
      await t.runOut();
      assert.match(p.section.textContent, /Not saved: /);
    }
    p.w.fetch = async (u, o = {}) => {
      if (o.method === 'POST') { if (/arrived|fails/.test(outcome) && outcome !== 'not arrived') await real(u, o); return never(); }
      if (outcome === 're-read fails') throw new Error('Failed to fetch');
      return real(u, o);
    };
    await (repeated ? save.again : save.first)(p);
    if (outcome === "someone else's change") elsewhere(p, { ...EMPTY, groups: { theirs: {} } });
    await t.runOut();
    const all = p.section.textContent;
    const settled = () => {
      assert.doesNotMatch(p.section.textContent, /Not saved|Not known/);
      assert.equal(danger(p).length, 0);
      assert.equal(p.text('ssh-rules-form'), '');
      assert.equal(p.text('ssh-rules-json-note'), '');
      assert.equal((p.g.rules.defaults.custom ?? []).length, kind === 'form' ? 1 : 0);
    };
    if (outcome === 'arrived') {
      assert.ok(p.text('ssh-rules-status').startsWith(`Saved: ${save.text}.`), p.text('ssh-rules-status'));
      assert.equal(p.text('ssh-rules-dock'), '');
      settled();
      return;
    }
    assert.doesNotMatch(all, /Saved:|Saved after all/);
    if (outcome === 'not arrived') {
      assert.match(all, /Not saved: .*did not answer within 30 s.*Check them before you try again: the change can still arrive/);
      assert.doesNotMatch(all, UNSURE);
      p.w.fetch = real;
      await save.again(p);
      assert.ok(p.text('ssh-rules-status').startsWith(`Saved: ${save.text}.`), p.text('ssh-rules-status'));
      settled();
    } else if (outcome === "someone else's change") {
      assert.match(all, UNSURE);
      assert.doesNotMatch(all, /Not saved/);
      if (kind === 'copy') assert.equal(p.button('Try again'), undefined);
      assert.deepEqual(p.g.rules.groups, { theirs: {} });
    } else {
      assert.match(all, UNSURE);
      assert.match(all, /may have been saved: reload to see/);
      assert.doesNotMatch(all, /Not saved/);
      assert.equal(p.button('Try again'), undefined);
      p.w.fetch = real;
      await p.click('Reload', p.doc.getElementById('ssh-rules-banners'));
      assert.equal(p.text('ssh-rules-dock').split(`Saved after all: ${save.text}`).length, 2, 'said once');
      settled();
    }
  });
}

test('a lost save that turns up while another one is sent is reported too', async () => {
  const p = await page();
  const real = p.w.fetch;
  const t = timeouts(p);
  let late;
  p.w.fetch = (u, o = {}) => { if (o.method !== 'POST') return real(u, o); late ??= () => real(u, o); return never(); };
  await p.click('Off', p.row('mkfs'));
  await t.runOut();
  await p.click('Off', p.row('rm-root'));
  await late();
  await t.runOut();
  assert.match(p.text('ssh-rules-dock'), /Saved after all: mkfs off/);
  assert.equal(danger(p).length, 1);
  assert.match(danger(p)[0].textContent, /Not known whether it was saved: rm-root off/);
  p.w.fetch = real;
  await p.click('Try again');
  assert.deepEqual(p.g.rules.defaults.builtin, { mkfs: false, 'rm-root': false });
  assert.equal(danger(p).length, 0);
});

// ------------------------------------------------------------------- one lock state

const LOCKED = { aiRuleEdits: { locked: true, relockAt: null, changedBy: null, changedAt: null } };
const LOCK_ANSWERS = {
  '200 locked': LOCKED, '200 unlocked': UNLOCKED,
  401: { status: 401, body: { error: 'Unauthorized' } }, '5xx': { status: 502, body: null },
  'network error': new Error('Failed to fetch'), junk: { aiRuleEdits: { locked: 'no' } },
};
/** The badge, its colour, the tab's text and the switch all say the same; returns the text. */
function lockViews(p) {
  const badge = p.doc.getElementById('ai-lock-badge');
  const toggle = p.doc.getElementById('ssh-rules-lock-toggle');
  const text = p.text('ssh-rules-lock-state');
  assert.equal(badge.textContent, text);
  assert.equal(badge.classList.contains('unlocked'), /Unlocked/.test(text), 'the colour');
  const sure = !/Unknown|not confirmed/.test(text);
  assert.equal(toggle.indeterminate, !sure);
  assert.equal(toggle.checked, !sure || /Unlocked/.test(text));
  if (!sure) assert.equal(toggle.disabled, false, 'locking stays possible');
  assert.notEqual(badge.style.display, 'none');
  return text.replace('AI rule edits: ', '');
}

for (const trigger of ['badge', 'tab', 'switch', 'timer']) for (const [name, answer] of Object.entries(LOCK_ANSWERS)) for (const from of ['Locked', 'Unlocked']) {
  if (trigger === 'timer' && from === 'Locked') continue; // only an unlock has one
  test(`lock state: ${trigger} answered ${name}, from ${from}: every view says the same`, async () => {
    const p = await page();
    const timers = [];
    const setTimer = p.w.setTimeout.bind(p.w);
    p.w.setTimeout = (fn, ms, ...rest) => { if (ms > 30_000) { timers.push(fn); return 0; } return setTimer(fn, ms, ...rest); };
    const start = clone(from === 'Locked' ? LOCKED : UNLOCKED);
    if (trigger === 'timer') start.aiRuleEdits.relockAt = new Date(Date.now() + 60_000).toISOString();
    p.w.updateLocksBadge(start);
    const before = lockViews(p);
    p.w.fetch = async (u) => {
      if (answer instanceof Error) throw answer;
      if (answer.status) return { ok: false, status: answer.status, headers: { get: () => null }, json: async () => { if (!answer.body) throw new Error('not JSON'); return answer.body; } };
      return { ok: true, status: 200, headers: { get: () => '1' }, json: async () => clone(u === '/admin/locks' ? answer : { ...p.g.view(), locks: answer }) };
    };
    if (trigger === 'badge') await p.w.loadLocksBadge();
    if (trigger === 'tab') await p.w.SshRules.open();
    if (trigger === 'switch') p.doc.getElementById('ssh-rules-lock-toggle').click();
    if (trigger === 'timer') { assert.equal(timers.length, 1); timers[0](); }
    await flush();
    const now = lockViews(p);
    const said = p.text('ssh-rules-lock-error');
    if (name.startsWith('200')) { assert.equal(now, name === '200 locked' ? 'Locked' : 'Unlocked'); assert.equal(said, ''); }
    else if (trigger !== 'switch') assert.equal(now, 'Unknown');
    else if (name === '401') { assert.equal(now, 'Unknown'); assert.match(said, /Not changed: your session has ended/); }
    else { assert.equal(now, `${before}, not confirmed`); assert.match(said, /not known whether the lock was changed.*could not be confirmed/); }
  });
}

test('lock state: at the relock time the unlock is not shown any longer, also when the gateway hangs', async () => {
  const p = await page();
  const timers = [];
  const setTimer = p.w.setTimeout.bind(p.w);
  p.w.setTimeout = (fn, ms, ...rest) => { if (ms > 30_000) { timers.push(fn); return 0; } return setTimer(fn, Math.min(ms, 5), ...rest); };
  p.w.updateLocksBadge({ aiRuleEdits: { locked: false, relockAt: new Date(Date.now() + 60_000).toISOString() } });
  p.w.fetch = never;
  timers[0]();
  assert.equal(lockViews(p), 'Unknown');
});

test('lock state: once the state is confirmed later, the message beside the switch does not contradict it', async () => {
  const { p, toggle, error } = await unlockedPage();
  p.w.fetch = async () => { throw new Error('Failed to fetch'); };
  toggle.click();
  await flush();
  assert.match(error(), /could not be confirmed/);
  p.w.updateLocksBadge(LOCKED);
  assert.equal(lockViews(p), 'Locked');
  assert.doesNotMatch(error(), /could not be confirmed/);
});

test('lock state: an answer older than another change is read again, not shown', async () => {
  const { p, toggle } = await unlockedPage();
  const real = p.w.fetch;
  let go;
  p.w.fetch = async (u, o = {}) => { const r = await real(u, o); if (o.method === 'POST') await new Promise(q => { go = q; }); return r; };
  toggle.click();
  await flush();
  p.g.locks = clone(UNLOCKED); // another admin, after this one
  p.w.updateLocksBadge(p.g.locks);
  go();
  await flush();
  assert.equal(lockViews(p), 'Unlocked');
});

test('signing out while a lock request or a badge read hangs: hidden, cleared, and nothing comes back', async () => {
  for (const [what, end] of [['switch', 'timeout'], ['switch', 'answer'], ['badge', 'network'], ['badge', 'answer']]) {
    const { p, toggle, error } = await unlockedPage();
    const t = timeouts(p);
    let settle;
    p.w.fetch = () => new Promise((ok, fail) => { settle = { ok, fail }; });
    if (what === 'switch') toggle.click(); else p.w.loadLocksBadge();
    await flush();
    p.w.SshRules.reset();
    const session = { ok: false, status: 401, headers: { get: () => null }, json: async () => ({ error: 'Unauthorized' }) };
    p.w.fetch = async () => session;
    if (end === 'timeout') await t.runOut();
    else if (end === 'network') settle.fail(new Error('Failed to fetch'));
    else settle.ok({ ok: true, status: 200, headers: { get: () => null }, json: async () => clone(UNLOCKED) });
    await flush();
    assert.equal(p.doc.getElementById('ai-lock-badge').style.display, 'none', `${what} ${end}`);
    assert.equal(p.text('ssh-rules-lock-state'), '');
    assert.equal(error(), '');
    assert.deepEqual([toggle.disabled, toggle.checked, toggle.indeterminate], [true, false, false]);
  }
});

// --------------------------------------------- messages after a change arrived later

const RELOCK_UNSURE = /switch only locks.*open this tab again, then switch it on/;

test('M1: with the browser clock ahead, an unlock stays shown while it is read again every 5 s', async () => {
  const p = await page();
  p.g.locks = { aiRuleEdits: { locked: false, relockAt: new Date(Date.now() - 60_000).toISOString() } };
  const setTimer = p.w.setTimeout.bind(p.w);
  const rereads = [];
  p.w.setTimeout = (fn, ms, ...rest) => { if (ms === 5000) { rereads.push(fn); return 0; } return setTimer(fn, ms, ...rest); };
  p.w.updateLocksBadge(p.g.locks);
  for (let i = 0; i < 3; i++) {
    assert.equal(rereads.length, 1, 'one timer');
    rereads.shift()();
    assert.match(lockViews(p), /^Unlocked/);
    await flush();
    assert.match(lockViews(p), /^Unlocked/);
  }
  p.g.locks = clone(LOCKED);
  rereads.shift()();
  await flush();
  assert.equal(lockViews(p), 'Locked');
});

/** Hold every save back: the page gets no answer, and each one can still arrive later. */
function holdSaves(p) {
  const real = p.w.fetch;
  const late = [];
  p.w.fetch = (u, o = {}) => { if (o.method !== 'POST') return real(u, o); late.push(() => real(u, o)); return never(); };
  return { real, late };
}
const typeJson = (p, value) => p.type(p.doc.getElementById('ssh-rules-json-text'), JSON.stringify(value));

test('M2: "Saved after all" takes the old message away from the text typed since then', async () => {
  const p = await page();
  const t = timeouts(p);
  const { real, late } = holdSaves(p);
  typeJson(p, { ...EMPTY, groups: { a: {} } });
  await p.click('Save JSON');
  await t.runOut();
  assert.match(p.text('ssh-rules-json-note'), /^Not saved: .*did not answer/);
  typeJson(p, { ...EMPTY, groups: { b: {} } });
  await late[0]();
  p.w.fetch = real;
  await p.click('Off', p.row('mkfs')); // refused (409), and the next save reads the rules again
  p.w.fetch = async (u, o = {}) => { if (o.method === 'POST') throw new Error('down'); return real(u, o); };
  await p.click('Off', p.row('rm-root'));
  assert.match(p.text('ssh-rules-dock'), /Saved after all: the whole file/);
  assert.doesNotMatch(p.text('ssh-rules-json-note'), /did not answer|Not saved/);
  assert.match(p.doc.getElementById('ssh-rules-json-text').value, /"b"/, 'the text stays');
  assert.equal(p.text('ssh-rules-status'), '', 'nothing points at a message that is gone');
});

/** Every place that shows the result of a save which holds typed text or a pick. */
const DRAFTS = {
  form: {
    make: async (p) => { await p.click('Add custom rule'); p.type(p.field('Pattern'), 'x'); p.type(p.field('Label'), 'mine'); await p.submit(); },
    note: (p) => p.doc.querySelector('#ssh-rules-form .error-message').textContent,
  },
  pick: { make: (p) => p.group('web01', 'lab'), note: (p) => p.host('web01').querySelector('[role="status"]').textContent },
  JSON: { make: async (p) => { typeJson(p, { ...EMPTY, groups: { mine: {} } }); await p.click('Save JSON'); }, note: (p) => p.text('ssh-rules-json-note') },
};
for (const [kind, draft] of Object.entries(DRAFTS)) {
  const lostSave = async () => {
    const p = await page({ rules: { ...EMPTY, groups: { lab: {} } } });
    const t = timeouts(p);
    const held = holdSaves(p);
    await draft.make(p);
    await t.runOut();
    assert.match(draft.note(p), /^Not saved: .*did not answer/);
    assert.match(p.text('ssh-rules-status'), /^Not saved: see the message/);
    return { p, ...held };
  };
  const unsure = (p) => {
    assert.match(draft.note(p), /^Not known whether it was saved: .*reload to see/);
    assert.match(p.text('ssh-rules-status'), /^Not known whether it was saved: see the message/);
    assert.doesNotMatch(p.section.textContent, /Not saved: /);
  };

  test(`M3: a live event after a lost save: the message beside the ${kind} and the status line follow`, async () => {
    const { p, late } = await lostSave();
    const typing = p.doc.querySelector('#ssh-rules-form input');
    await late[0]();
    await announce(p);
    unsure(p);
    assert.equal(p.doc.querySelector('#ssh-rules-form input'), typing, 'the field that is being typed in stays the same one');
  });

  test(`M3: the tab opened again after a lost save: the message beside the ${kind} and the status line follow`, async () => {
    const { p, late } = await lostSave();
    await late[0]();
    await p.w.SshRules.open();
    await flush();
    unsure(p);
  });

  test(`M3: a later read fails after a lost save: the message beside the ${kind} and the status line follow`, async () => {
    const { p, real } = await lostSave();
    p.w.fetch = async () => { throw new Error('down'); };
    await p.w.SshRules.open();
    await flush();
    unsure(p);
    p.w.fetch = real;
    await p.w.SshRules.open();
    await flush();
    assert.match(draft.note(p), /^Not saved: /);
    assert.match(p.text('ssh-rules-status'), /^Not saved: see the message/);
  });
}

test('M4: while the lock state is not confirmed, the tab says that the switch locks and how to unlock', async () => {
  const p = await page();
  const real = p.w.fetch;
  const toggle = p.doc.getElementById('ssh-rules-lock-toggle');
  const hint = () => p.text('ssh-rules-lock-unsure');
  assert.equal(hint(), '');
  p.w.fetch = async () => { throw new Error('down'); };
  toggle.click(); // wants to unlock
  await flush();
  assert.match(hint(), RELOCK_UNSURE);
  assert.match(p.text(toggle.getAttribute('aria-describedby')), RELOCK_UNSURE, 'read out with the switch');
  // What it says is true: the switch locks, and after opening the tab again it unlocks.
  p.w.fetch = real;
  toggle.click();
  await flush();
  assert.equal(p.g.log.at(-1).body.aiRuleEdits.locked, true);
  assert.equal(hint(), '');
  p.w.fetch = async () => { throw new Error('down'); };
  await p.w.loadLocksBadge();
  assert.match(hint(), RELOCK_UNSURE);
  p.w.fetch = real;
  await p.w.SshRules.open();
  await flush();
  assert.equal(hint(), '');
  toggle.click();
  await flush();
  assert.equal(p.g.locks.aiRuleEdits.locked, false);
  p.w.SshRules.reset();
  assert.equal(hint(), '');
});

test('the tab opened again with unsaved edits while the rules changed: the lock state is confirmed all the same', async () => {
  const p = await page();
  const real = p.w.fetch;
  const toggle = p.doc.getElementById('ssh-rules-lock-toggle');
  await p.click('Add custom rule');
  p.type(p.field('Label'), 'my rule');
  p.w.fetch = async () => { throw new Error('down'); };
  toggle.click();
  await flush();
  assert.match(p.text('ssh-rules-lock-unsure'), RELOCK_UNSURE);
  p.w.fetch = real;
  p.g.rules.groups.elsewhere = {};
  p.g.rev++;
  await p.w.SshRules.open();
  await flush();
  assert.equal(p.text('ssh-rules-lock-unsure'), '');
  assert.equal(p.text('ai-lock-badge'), 'AI rule edits: Locked');
  assert.equal(p.field('Label').value, 'my rule', 'the typed text is kept');
  assert.match(p.section.textContent, /The rules changed on the gateway/);
  toggle.click();
  await flush();
  assert.equal(p.g.log.at(-1).body.aiRuleEdits.locked, false, 'the switch unlocks');
});

test('another group picked after a refused pick: the status line no longer points at the message that is gone', async () => {
  const p = await page({ rules: { ...EMPTY, groups: { a: {}, b: {} } } });
  p.g.fail = { status: 400, body: { error: 'no such luck' } };
  await p.group('web01', 'a');
  assert.match(p.text('ssh-rules-status'), /^Not saved: see the message/);
  await p.pick('web01', 'b');
  assert.doesNotMatch(p.host('web01').textContent, /no such luck/);
  assert.equal(p.text('ssh-rules-status'), '');
});

// ------------------------------------------------------------------- the 3D map

const MAP_KEY = 'patchbay.sshRules3d';
const NO_WEBGL_TEXT = '3D view needs WebGL; the 2D editor above has everything';

/** The tab with the map's switch. `imports` counts the module's loads; `maps` holds each map mounted from the stub. */
async function mapPage(options = {}, { on = false, webgl = true, load = null, mount = null } = {}) {
  const imports = [];
  const maps = [];
  const module = {
    mount3d(container, model, handlers) {
      if (mount) mount();
      const canvas = container.ownerDocument.createElement('canvas');
      container.append(canvas);
      const m = { model, handlers, updates: [], flashes: [], disposed: 0, update: (d) => m.updates.push(d), flash: (h) => m.flashes.push(h), dispose() { m.disposed++; canvas.remove(); } };
      maps.push(m);
      return m;
    },
  };
  const p = await page(options, ['html.js', 'locks.js', 'ssh-rules.js']);
  const { w, doc } = p;
  w.console.error = () => {};
  if (webgl) w.WebGLRenderingContext = class {};
  w.importModule = async (url) => { imports.push(url); return load ? load(module) : module; };
  if (on) w.localStorage.setItem(MAP_KEY, '1');
  w.eval(source('ssh-rules-map.js'));
  await flush();
  const toggle = doc.getElementById('ssh-rules-3d-toggle');
  return Object.assign(p, { imports, maps, module, toggle, note: () => p.text('ssh-rules-3d-note'), stored: () => w.localStorage.getItem(MAP_KEY), canvases: () => doc.querySelectorAll('canvas').length, turn: async (v) => { assert.notEqual(toggle.checked, v); toggle.click(); await flush(); } });
}

test('3D is off by default: nothing is imported, and the switch says so', async () => {
  const p = await mapPage();
  assert.equal(p.toggle.checked, false);
  assert.deepEqual(p.imports, []);
  assert.equal(p.canvases(), 0);
  const scripts = [...p.doc.querySelectorAll('script[src]')].map(s => s.getAttribute('src'));
  assert.ok(scripts.includes('ssh-rules-map.js'));
  assert.ok(!scripts.some(s => /3d|three/.test(s)));
  assert.equal(p.doc.querySelectorAll('link[rel*="preload"]').length, 0);
});

test('turning 3D on imports ssh-rules-3d.js once; turning it off disposes', async () => {
  const p = await mapPage();
  await p.turn(true);
  assert.deepEqual(p.imports, ['./ssh-rules-3d.js']);
  assert.equal(p.maps.length, 1);
  assert.equal(p.maps[0].model, p.w.SshRules.data);
  assert.equal(p.stored(), '1');
  await p.turn(false);
  assert.equal(p.maps[0].disposed, 1);
  assert.equal(p.canvases(), 0);
  assert.notEqual(p.stored(), '1');
  for (let i = 0; i < 20; i++) { await p.turn(true); await p.turn(false); }
  assert.equal(p.imports.length, 1, 'once');
  assert.equal(p.maps.length, 21);
  assert.ok(p.maps.every(m => m.disposed === 1));
});

test('3D: switched off, or signed out, while the module still loads: nothing is mounted', async () => {
  let go;
  const p = await mapPage({}, { load: (m) => new Promise(r => { go = () => r(m); }) });
  await p.turn(true);
  await p.turn(false);
  go();
  await flush();
  assert.equal(p.maps.length, 0);
  for (let i = 0; i < 3; i++) p.toggle.click();
  await flush();
  assert.equal(p.maps.length, 1, 'one map after quick clicks');
  p.w.SshRules.reset();
  await flush();
  assert.equal(p.maps[0].disposed, 1);
});

test('no WebGL shows the fallback and resets the switch', async () => {
  let p = await mapPage({}, { webgl: false });
  await p.turn(true);
  assert.equal(p.note(), NO_WEBGL_TEXT);
  assert.deepEqual([p.toggle.checked, p.stored() === '1', p.imports.length], [false, false, 0]);
  // The class is there, but no context can be made.
  p = await mapPage({}, { mount: () => { throw Object.assign(new Error('no context'), { code: 'NO_WEBGL' }); } });
  await p.turn(true);
  assert.equal(p.note(), NO_WEBGL_TEXT);
  assert.deepEqual([p.toggle.checked, p.stored() === '1', p.canvases()], [false, false, 0]);
  await p.click('Off', p.row('mkfs'));
  assert.match(p.text('ssh-rules-status'), /^Saved: mkfs off/);
});

test('3D: a missing file or an error in the map says so, turns the switch off, and leaves the editor alone', async () => {
  const works = async (p) => { await p.click('Off', p.row('mkfs')); assert.match(p.text('ssh-rules-status'), /^Saved: mkfs off/); };
  let missing = true;
  let p = await mapPage({}, { load: (m) => { if (missing) throw new TypeError('Failed to fetch dynamically imported module'); return m; } });
  await p.turn(true);
  assert.match(p.note(), /could not be loaded.*2D editor above has everything/);
  assert.deepEqual([p.toggle.checked, p.stored() === '1'], [false, false]);
  await works(p);
  missing = false;
  await p.turn(true);
  assert.equal(p.maps.length, 1, 'it can be tried again');
  assert.equal(p.note(), '');

  for (const broken of ['update', 'flash', 'dispose']) {
    p = await mapPage();
    await p.turn(true);
    p.maps[0][broken] = () => { throw new Error('boom'); };
    if (broken === 'flash') p.w.SshRulesMap.onRuleBlocked({ host: 'web01' });
    if (broken === 'dispose') await p.turn(false);
    await works(p);
    assert.equal(p.toggle.checked, false, broken);
    assert.equal(p.doc.getElementById('ssh-rules-3d-view').childElementCount, 0, broken);
    if (broken !== 'dispose') assert.match(p.note(), /stopped.*2D editor above has everything/, broken);
  }
  // Later, from the map itself: the browser took the WebGL context away, or drawing failed.
  p = await mapPage();
  await p.turn(true);
  p.maps[0].handlers.onError(new Error('the browser ended its WebGL context'));
  assert.match(p.note(), /stopped.*WebGL context/);
  assert.deepEqual([p.toggle.checked, p.maps[0].disposed, p.canvases()], [false, 1, 0]);
  await works(p);
});

test('3D: a pick opens the layer in the 2D editor, and nothing while the editor is off', async () => {
  const p = await mapPage({ rules: { ...EMPTY, groups: { lab: {} } } });
  await p.turn(true);
  const { onPick } = p.maps[0].handlers;
  const layer = () => { const l = p.w.SshRules.layer; return [l.kind, l.name]; };
  onPick('group', 'lab');
  assert.deepEqual(layer(), ['group', 'lab']);
  onPick('host', 'web01');
  assert.deepEqual(layer(), ['host', 'web01']);
  onPick('defaults', null);
  assert.deepEqual(layer(), ['default', null]);
  // Typed text is asked about, as with the buttons.
  await p.click('Add custom rule');
  p.type(p.field('Label'), 'typed');
  p.yes = false;
  onPick('host', 'web01');
  assert.deepEqual(layer(), ['default', null]);
  assert.equal(p.field('Label').value, 'typed');
  p.yes = true;
  onPick('host', 'web01');
  // During a save, and after a failed read, the layer buttons are off: so is this.
  const real = p.w.fetch;
  p.w.fetch = never;
  await p.click('Off', p.row('mkfs'));
  onPick('defaults', null);
  assert.deepEqual(layer(), ['host', 'web01']);
  p.w.fetch = real;
});

test('3D: the map follows the data of the page and never asks the gateway itself', async () => {
  const p = await mapPage();
  await p.turn(true);
  const before = p.g.log.length;
  elsewhere(p, MKFS_OFF);
  await announce(p);
  assert.equal(p.g.log.length, before + 1, 'the read of the page only');
  assert.equal(p.maps[0].updates.at(-1), p.w.SshRules.data);
  assert.equal(p.maps.length, 1, 'updated, not mounted again');
});

test('3D: the setting survives signing out; the map goes and comes back', async () => {
  const p = await mapPage({}, { on: true });
  assert.equal(p.toggle.checked, true);
  assert.equal(p.maps.length, 1);
  p.w.SshRules.reset();
  await flush();
  assert.equal(p.maps[0].disposed, 1);
  assert.equal(p.canvases(), 0);
  assert.deepEqual([p.toggle.checked, p.stored()], [true, '1']);
  await p.w.SshRules.open();
  await flush();
  assert.equal(p.maps.length, 2);
});

test('3D: a browser that refuses localStorage still has a working switch', async () => {
  const p = await page();
  Object.defineProperty(p.w, 'localStorage', { get() { throw new Error('denied'); } });
  p.w.WebGLRenderingContext = class {};
  let mounted = 0;
  p.w.importModule = async () => ({ mount3d: () => { mounted++; return { update() {}, flash() {}, dispose() {} }; } });
  p.w.eval(source('ssh-rules-map.js'));
  p.doc.getElementById('ssh-rules-3d-toggle').click();
  await flush();
  assert.equal(mounted, 1);
});

test('ssh_rule_blocked calls flash for that host', async (t) => {
  const p = await mapPage();
  const { w } = p;
  t.after(() => w.close()); // script.js waits for the next event
  const streams = [];
  w.EventSource = class { constructor() { this.on = {}; streams.push(this); } addEventListener(n, f) { this.on[n] = f; } close() {} };
  w.eval(source('script.js'));
  w.connectAdminSSE();
  const send = (data) => streams[0].on.ssh_rule_blocked({ data });
  const blocked = JSON.stringify({ host: 'web01', ruleId: 'mkfs', source: 'the default list' });
  send(blocked); // 3D is off: nothing happens
  await p.turn(true);
  const { length } = p.g.log;
  send(blocked);
  for (const junk of ['nonsense', 'null', '{}', '{"host":5}']) send(junk);
  assert.deepEqual(p.maps[0].flashes, ['web01']);
  assert.equal(p.g.log.length, length, 'nothing is read for it');
});

// ------------------------------------------------- the map itself (ssh-rules-3d.js), without WebGL

const map3d = await import('../public/ssh-rules-3d.js').catch((e) => ({ missing: e }));

/** Mount the real module with a renderer that only counts. */
async function realMap(options, { reducedMotion = false } = {}) {
  assert.ifError(map3d.missing);
  const p = await page(options);
  const { w, doc } = p;
  const counts = { renders: 0, disposed: 0, lost: 0, observers: 0, listeners: 0 };
  const frames = [];
  w.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
  w.cancelAnimationFrame = (id) => { frames[id - 1] = null; };
  w.matchMedia = (q) => ({ matches: /reduced-motion/.test(q) && reducedMotion, addEventListener() {} });
  w.ResizeObserver = class { constructor(fn) { this.fn = fn; } observe() { counts.observers++; this.fn(); } disconnect() { counts.observers--; } };
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => false }); // jsdom says a page is hidden
  const view = doc.getElementById('ssh-rules-3d-view');
  Object.defineProperty(w.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => p.width ?? 800 });
  Object.defineProperty(w.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 });
  let scene;
  const createRenderer = () => ({ setPixelRatio() {}, setSize() {}, render(s) { scene = s; counts.renders++; }, dispose() { counts.disposed++; }, forceContextLoss() { counts.lost++; } });
  const picks = [];
  const errors = [];
  const map = map3d.mount3d(view, w.SshRules.data, { onPick: (...a) => picks.push(a), onError: (e) => errors.push(e), createRenderer });
  const pump = () => { let n = 0; while (frames.some(Boolean) && n < 500) { const at = frames.findIndex(Boolean); const fn = frames[at]; frames[at] = null; fn(w.performance.now()); n++; } return n; };
  pump();
  return Object.assign(p, { map, view, counts, picks, errors, frames, pump, scene: () => scene, labels: () => [...view.querySelectorAll('.ssh-rules-3d-label')], label: (name) => [...view.querySelectorAll('.ssh-rules-3d-label')].find(l => l.textContent.startsWith(name)) });
}
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is ${b}`);
const distance = (a, b = [0, 0, 0]) => Math.hypot(...a.map((v, i) => v - b[i]));

test('3D layout: rings of 6, 2.5 and 3.5, each host at its group, nothing on the same spot', async () => {
  assert.ifError(map3d.missing);
  for (const [groups, hosts, perGroup] of [[0, 0, 0], [0, 1, 0], [1, 1, 1], [3, 9, 2], [8, 20, 2], [100, 200, 1]]) {
    const rules = { ...EMPTY, groups: Object.fromEntries(Array.from({ length: groups }, (_, i) => [`g${i}`, {}])), hosts: {} };
    for (let i = 0; i < groups * perGroup; i++) rules.hosts[`h${i}`] = { group: `g${i % groups}` };
    const g = fakeGateway({ rules, hosts: Array.from({ length: hosts }, (_, i) => bundled(`h${i}`)) });
    const nodes = map3d.layout(g.view());
    assert.equal(nodes.length, 1 + groups + hosts);
    const at = new Map(nodes.map(n => [`${n.kind} ${n.name}`, n]));
    assert.deepEqual(at.get('defaults null').position, [0, 0, 0]);
    for (const n of nodes) {
      assert.ok(n.size > 0 && n.position.every(Number.isFinite));
      if (n.kind === 'group') near(distance(n.position), 6);
      if (n.kind !== 'host') continue;
      const parent = at.get(rules.hosts[n.name] ? `group ${rules.hosts[n.name].group}` : 'defaults null');
      assert.equal(n.parent, parent);
      near(distance(n.position, parent.position), rules.hosts[n.name] ? 2.5 : 3.5);
    }
    for (const [i, a] of nodes.entries()) for (const b of nodes.slice(i + 1)) assert.ok(distance(a.position, b.position) > 0.02, `${a.name} and ${b.name}`);
  }
});

test('3D: the colour and the words both say how many rules differ from the default list', async () => {
  const off = (...ids) => ({ builtin: Object.fromEntries(ids.map(i => [i, false])) });
  const rules = {
    version: 1, defaults: { builtin: { mkfs: false } },
    groups: { same: { builtin: { mkfs: false } }, one: off('rm-root'), three: { ...off('rm-root', 'write-etc-cron'), custom: [custom('c1')] } },
    hosts: { h0: { group: 'same' }, h1: { group: 'one' }, h2: { builtin: { mkfs: true, 'rm-root': false } }, h3: { group: 'three' }, h4: { custom: [custom('c2', { enabled: false })] } },
  };
  const hosts = ['h0', 'h1', 'h2', 'h3', 'h4'].map(n => bundled(n));
  const nodes = map3d.layout(fakeGateway({ rules, hosts }).view());
  assert.deepEqual(nodes.map(n => [n.name, n.differ]), [[null, 0], ['same', 0], ['one', 1], ['three', 3], ['h0', 0], ['h1', 1], ['h2', 2], ['h3', 3], ['h4', 0]]);
  assert.deepEqual([0, 1, 2, 3, 13].map(map3d.colorOf), ['#8a8f98', '#e0a030', '#e0a030', '#d0503a', '#d0503a']);
  const p = await realMap({ rules, hosts });
  assert.match(p.label('h1').textContent, /1 differs/);
  assert.match(p.label('h3').textContent, /3 differ/);
  assert.doesNotMatch(p.label('h0').textContent, /differ/);
  const summary = p.view.querySelector('[role="img"]').getAttribute('aria-label');
  assert.match(summary, /3 groups and 5 hosts.*host h3: 3 rules differ/s);
});

test('3D: names are text, with invisible characters escaped, whatever they are', async () => {
  const names = ['<img src=x onerror=alert(1)>', 'a‮b', 'x'.repeat(200), 'constructor', 'toString', 'my server'];
  const p = await realMap({ rules: { ...EMPTY, groups: { constructor: {}, toString: {} }, hosts: { constructor: { group: 'constructor' } } }, hosts: names.map(n => bundled(n)) });
  assert.equal(p.view.querySelectorAll('img').length, 0);
  const text = p.labels().map(l => l.textContent);
  assert.ok(text.includes(names[0]));
  assert.ok(text.includes('a\\u202eb'));
  assert.ok(!p.view.innerHTML.includes('‮') && !p.view.querySelector('[role="img"]').getAttribute('aria-label').includes('‮'));
  assert.equal(text.length, 1 + 2 + names.length);
});

test('3D: an invalid file, no hosts, and rules that come back', async () => {
  const p = await realMap({ hosts: [bundled('web01')], extra: { rules: null, defaults: null, groups: {}, fileError: 'x', hosts: [{ ...bundled('web01'), group: null, gatewayHost: null, effective: null }] } });
  assert.match(p.label('web01').textContent, /rules unknown/);
  assert.match(p.view.querySelector('[role="img"]').getAttribute('aria-label'), /cannot be shown while the rules file is invalid/);
  p.map.update(fakeGateway({ hosts: [] }).view());
  p.pump();
  assert.equal(p.labels().length, 1);
  p.map.update(fakeGateway({ rules: { ...EMPTY, groups: { lab: {} } } }).view());
  p.pump();
  assert.equal(p.labels().length, 4);
  assert.deepEqual(p.errors, []);
});

test('3D: a picture is drawn only when something changed, not while hidden', async () => {
  const p = await realMap();
  const { renders } = p.counts;
  assert.ok(renders >= 1);
  assert.equal(p.pump(), 0, 'no loop');
  p.map.update(p.w.SshRules.data);
  p.map.update(p.w.SshRules.data);
  assert.equal(p.pump(), 1, 'one frame for both');
  let hidden = true;
  Object.defineProperty(p.doc, 'hidden', { configurable: true, get: () => hidden });
  p.map.update(p.w.SshRules.data);
  p.map.flash('web01');
  assert.equal(p.pump(), 0);
  hidden = false;
  p.doc.dispatchEvent(new p.w.Event('visibilitychange'));
  assert.ok(p.pump() >= 1);
  // Another tab of the page is open: the view has no size.
  p.width = 0;
  const before = p.counts.renders;
  p.map.update(p.w.SshRules.data);
  p.map.flash('web01');
  assert.ok(p.pump() < 5);
  assert.equal(p.counts.renders, before);
});

test('3D: flash pulses for 1.2 s, or stays steady with reduced motion, and says "blocked"', async () => {
  for (const reducedMotion of [false, true]) {
    const p = await realMap(undefined, { reducedMotion });
    let now = 1000;
    p.w.performance.now = () => now;
    const timers = [];
    p.w.setTimeout = (fn, ms) => { timers.push([fn, ms]); return timers.length; };
    const step = () => { const at = p.frames.findIndex(Boolean); if (at < 0) return false; const fn = p.frames[at]; p.frames[at] = null; fn(now); return true; };
    const glow = () => { let v = 0; p.scene().traverse((o) => { v = Math.max(v, o.material?.emissiveIntensity ?? 0); }); return v; };
    p.map.flash('nobody');
    assert.equal(step(), false, 'an unknown host is ignored');
    p.map.flash('web01');
    assert.ok(step());
    const first = glow();
    assert.ok(first > 0);
    assert.match(p.label('web01').textContent, /blocked/);
    assert.doesNotMatch(p.label('db01').textContent, /blocked/);
    now += 600;
    if (reducedMotion) {
      assert.equal(step(), false, 'no animation');
      p.map.update(p.w.SshRules.data);
      assert.ok(step());
      assert.equal(glow(), first, 'steady, also through an update');
      now += 5000;
      assert.deepEqual(timers.map(([, ms]) => ms), [4000, 5000], 'the glow, and the spoken line');
      timers[0][0]();
    } else {
      assert.ok(step());
      assert.ok(glow() > 0 && glow() < first);
      now += 601;
    }
    assert.ok(step());
    assert.equal(glow(), 0);
    assert.doesNotMatch(p.label('web01').textContent, /blocked/);
    assert.equal(step(), false, 'and then it is still');
  }
});

test('3D: a click on a node picks it; a drag or a click beside it does not', async () => {
  const p = await realMap();
  const canvas = p.view.querySelector('canvas');
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 400 });
  const send = (type, x, y) => { const e = new p.w.MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 }); Object.defineProperty(e, 'pointerId', { value: 1 }); canvas.dispatchEvent(e); };
  send('pointerdown', 400, 200); send('pointerup', 400, 200);
  assert.deepEqual(p.picks, [['defaults', null]]);
  send('pointerdown', 5, 5); send('pointerup', 5, 5);
  send('pointerdown', 400, 200); send('pointermove', 460, 200); send('pointerup', 400, 200);
  assert.equal(p.picks.length, 1);
  send('pointermove', 400, 200);
  p.pump();
  assert.match(p.view.querySelector('.ssh-rules-3d-tip').textContent, /^Default list/);
});

test('3D: dispose gives everything back, 20 times over, and on a lost context', async () => {
  const p = await realMap();
  const three = await import('../public/vendor/three/three.module.js');
  let open = 0;
  for (const type of [three.BufferGeometry, three.Material]) {
    const { dispose } = type.prototype;
    type.prototype.dispose = function () { open--; return dispose.call(this); };
  }
  p.map.dispose();
  for (let i = 0; i < 20; i++) {
    open = 0;
    const q = await realMap({ rules: { ...EMPTY, groups: { lab: {} } } });
    q.map.update(q.w.SshRules.data);
    q.pump();
    const used = new Set();
    q.scene().traverse((o) => { if (o.geometry) used.add(o.geometry); if (o.material) used.add(o.material); });
    const before = open;
    const canvas = q.view.querySelector('canvas');
    q.map.dispose();
    q.map.dispose();
    assert.equal(before - open, used.size, 'each geometry and material once');
    assert.deepEqual([q.counts.disposed, q.counts.lost, q.counts.observers, q.view.childElementCount], [1, 1, 0, 0]);
    canvas.dispatchEvent(new q.w.Event('webglcontextlost'));
    assert.deepEqual(q.errors, [], 'its own end is not an error');
    q.map.flash('web01'); q.map.update(q.w.SshRules.data);
    assert.equal(q.pump(), 0);
  }
  const q = await realMap();
  q.view.querySelector('canvas').dispatchEvent(new q.w.Event('webglcontextlost'));
  assert.equal(q.errors.length, 1);
});

test('3D: without a WebGL context mount3d throws NO_WEBGL and leaves nothing behind', async () => {
  assert.ifError(map3d.missing);
  const p = await page();
  p.w.HTMLCanvasElement.prototype.getContext = () => null;
  const view = p.doc.getElementById('ssh-rules-3d-view');
  assert.throws(() => map3d.mount3d(view, p.w.SshRules.data, { onPick() {} }), { code: 'NO_WEBGL' });
  assert.equal(view.childElementCount, 0);
});

test('3D: a host without the bundled ssh-mcp never looks covered by the rules', async () => {
  const p = await realMap({ hosts: [bundled('web01'), { name: 'ext', bundled: false, tier: 'prod' }] });
  assert.equal(p.label('ext').textContent, 'ext · rules not enforced');
  assert.equal(p.label('web01').textContent, 'web01');
  const summary = () => p.view.querySelector('canvas').getAttribute('aria-label');
  assert.match(summary(), /Rules not enforced, because the host does not run the bundled ssh-mcp: ext\./);
  assert.doesNotMatch(summary(), /All follow/);
  const looks = [];
  p.scene().traverse((o) => { if (o.isMesh) looks.push([o.geometry.type, o.material.wireframe]); });
  assert.deepEqual(looks, [['IcosahedronGeometry', false], ['SphereGeometry', false], ['OctahedronGeometry', true]], 'another shape, and hollow');
  // Where labels meet, the one that says so stays: 40 hosts on one ring, half of them not covered.
  const many = Array.from({ length: 40 }, (_, i) => ({ name: `host-number-${i}`, bundled: i % 2 === 0, tier: 'prod' }));
  p.map.update(fakeGateway({ hosts: many }).view());
  p.pump();
  const shown = p.labels().filter(l => l.style.visibility === 'visible').map(l => l.textContent);
  assert.ok(shown.some(t => /not enforced/.test(t)));
  assert.ok(shown.filter(t => /not enforced/.test(t)).length > shown.filter(t => /^host-number-\d+$/.test(t)).length, shown.join());
});

test('3D: the words say "all follow the default list" only when that is known', async () => {
  const p = await realMap();
  const words = (view) => { p.map.update(view); return p.view.querySelector('canvas').getAttribute('aria-label'); };
  const view = (o) => fakeGateway(o).view();
  assert.match(words(view()), /All follow the default list/);
  const mixed = view();
  mixed.hosts[0].effective = null;
  assert.doesNotMatch(words(mixed), /All follow/);
  assert.match(words(mixed), /Rules unknown: host web01\./);
  const unread = words(view({ hosts: [], extra: { configError: 'broken' } }));
  assert.doesNotMatch(unread, /All follow/);
  assert.match(unread, /The hosts could not be listed/);
});

test('3D: with a long name only the name is shortened, and "blocked" is in the tooltip and said in words', async () => {
  const long = 'production-database-server-eu-west-01';
  const p = await realMap({ rules: { ...EMPTY, hosts: { [long]: { builtin: { mkfs: false } } } }, hosts: [bundled(long)] });
  const parts = () => [...p.label(long).children].map(c => c.textContent);
  assert.deepEqual(parts(), [long, ' · 1 differs']);
  const css = readFileSync(path.join(PUBLIC, 'style.css'), 'utf8');
  assert.match(css, /\.ssh-rules-3d-name \{[^}]*text-overflow: ellipsis/);
  assert.doesNotMatch(css.match(/\.ssh-rules-3d-label \{[^}]*\}/)[0], /ellipsis|max-width/);
  const said = () => p.view.querySelector('[role="status"]').textContent;
  assert.equal(said(), '');
  p.map.flash(long);
  assert.match(said(), new RegExp(`Host ${long}: a command was refused`));
  p.pump();
  assert.deepEqual(parts(), [long, ' · 1 differs · blocked']);
  p.map.flash(long);
  const canvas = p.view.querySelector('canvas');
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 400 });
  const tip = p.view.querySelector('.ssh-rules-3d-tip');
  for (let i = 0; i < 5000 && !tip.textContent.startsWith('Host'); i++) canvas.dispatchEvent(new p.w.MouseEvent('pointermove', { clientX: (i % 100) * 8, clientY: Math.floor(i / 100) * 8 }));
  assert.match(tip.textContent, /1 rule differs from the default list\. A command was just refused$/);
});

test('3D: every refused host is said, at most one line in 5 seconds, and the line goes away', async () => {
  const p = await realMap({ hosts: ['a1', 'b1', 'c1'].map(n => bundled(n)) });
  const timers = new Map();
  let id = 0;
  p.w.setTimeout = (fn, ms) => { timers.set(++id, { fn, ms }); return id; };
  p.w.clearTimeout = (i) => timers.delete(i);
  const tick = () => { const [[i, t]] = timers; assert.equal(timers.size, 1); assert.equal(t.ms, 5000); timers.delete(i); t.fn(); };
  const said = () => p.view.querySelector('[role="status"]').textContent;
  p.map.flash('a1');
  assert.equal(said(), 'Host a1: a command was refused (1 refused since the map was opened).');
  p.map.flash('b1');
  p.map.flash('c1');
  p.map.flash('b1');
  assert.match(said(), /^Host a1: /, 'not yet');
  tick();
  assert.equal(said(), 'Hosts b1, c1: commands were refused (4 refused since the map was opened).');
  tick();
  assert.equal(said(), '');
  assert.equal(timers.size, 0);
  // A host that has gone meanwhile is not named.
  p.map.flash('a1');
  p.map.flash('b1');
  p.map.update(fakeGateway({ hosts: [bundled('a1')] }).view());
  tick();
  assert.equal(said(), '');
  p.map.flash('a1');
  p.map.dispose();
  assert.equal(timers.size, 0);
});

test('3D: the note about a click during a save goes when the save has ended, saved or refused', async () => {
  for (const refused of [false, true]) {
    const p = await mapPage();
    await p.turn(true);
    if (refused) p.g.fail = { status: 400, body: { error: 'no' } };
    const real = p.w.fetch;
    let go;
    p.w.fetch = async (url, o) => { if (o?.method === 'POST') await new Promise(r => { go = r; }); return real(url, o); };
    p.row('mkfs').querySelector('button:not([aria-pressed="true"]):not([disabled]), input').click();
    await flush();
    assert.ok(go, 'a save is running');
    p.maps[0].handlers.onPick('host', 'web01');
    assert.match(p.note(), /cannot be opened/);
    go();
    await flush();
    await flush();
    assert.equal(p.w.SshRules.selectable, true);
    assert.equal(p.note(), '');
  }
});

test('3D: switched off and on again while it loads, it still says that it is loading', async () => {
  let go;
  const p = await mapPage({}, { load: (m) => new Promise(r => { go = () => r(m); }) });
  await p.turn(true);
  await p.turn(false);
  assert.equal(p.note(), '');
  await p.turn(true);
  assert.equal(p.note(), 'Loading the 3D map…');
  go();
  await flush();
  assert.equal(p.note(), '');
  assert.equal(p.maps.length, 1);
  await p.turn(false);
  await p.turn(true);
  assert.equal(p.note(), '');
});

test('3D: the switch says that it is loading, and why a click opens nothing while the editor is off', async () => {
  let go;
  const p = await mapPage({}, { load: (m) => new Promise(r => { go = () => r(m); }) });
  await p.turn(true);
  assert.equal(p.note(), 'Loading the 3D map…');
  go();
  await flush();
  assert.equal(p.note(), '');
  const real = p.w.fetch;
  p.w.fetch = async () => { throw new Error('down'); };
  await p.w.SshRules.reload();
  p.maps[0].handlers.onPick('host', 'web01');
  assert.match(p.note(), /cannot be opened/);
  p.w.fetch = real;
  await p.w.SshRules.reload();
  await flush();
  assert.equal(p.note(), '');
  p.maps[0].handlers.onPick('host', 'web01');
  assert.equal(p.w.SshRules.layer.name, 'web01');
  // Signed out while it loads: no note stays behind.
  const q = await mapPage({}, { load: (m) => new Promise(r => { go = () => r(m); }) });
  await q.turn(true);
  q.w.SshRules.reset();
  go();
  await flush();
  assert.equal(q.note(), '');
});

test('3D: a renderer that cannot be made gives its WebGL context back', async () => {
  assert.ifError(map3d.missing);
  const p = await page();
  let lost = 0;
  // A context on which Three.js stops with an error.
  p.w.HTMLCanvasElement.prototype.getContext = () => ({ getExtension: (n) => (n === 'WEBGL_lose_context' ? { loseContext() { lost++; } } : null) });
  assert.throws(() => map3d.mount3d(p.doc.getElementById('ssh-rules-3d-view'), p.w.SshRules.data, { onPick() {} }));
  assert.equal(lost, 1);
});

test('the vendored Three.js files are the ones in NOTICE, and load nothing from elsewhere', () => {
  const dir = path.join(PUBLIC, 'vendor', 'three');
  const notice = readFileSync(path.join(PUBLIC, '..', 'NOTICE'), 'utf8');
  const files = readdirSync(dir).sort();
  assert.ok(files.includes('LICENSE') && files.length === 3, files.join());
  assert.match(notice, /three@0\.187\.0/);
  for (const f of files) {
    const text = readFileSync(path.join(dir, f));
    assert.ok(notice.includes(`${createHash('sha256').update(text).digest('hex')}  public/vendor/three/${f}`), f);
    if (!f.endsWith('.js')) continue;
    for (const [, from] of text.toString('utf8').matchAll(/^(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/gm)) {
      assert.ok(from.startsWith('./') && files.includes(from.slice(2)), `${f} loads ${from}`);
    }
  }
  const own = readFileSync(path.join(PUBLIC, 'ssh-rules-3d.js'), 'utf8') + readFileSync(path.join(PUBLIC, 'ssh-rules-map.js'), 'utf8');
  assert.doesNotMatch(own, /https?:\/\//);
});
