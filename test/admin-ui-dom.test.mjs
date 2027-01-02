// Offline DOM tests for the admin UI's Servers and Tools tabs (public/*.js),
// run in jsdom: config values must render as text, never as markup (B2), and
// saving the Servers tab must keep every backend's argv exactly (B5).
//
// Run from the repo root after a build:  node --test test/admin-ui-dom.test.mjs
// Nothing here is real: payloads are inert markup, servers are fake.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { parseClientConfig, applySelections } from '../build/importConfig.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const SCRIPTS = ['html.js', 'ssh-policy.js', 'servers.js', 'tools.js', 'users.js', 'mail-accounts.js'];

const PAGE = `<!doctype html><body>
  <div id="save-status"></div><button id="save-config-button">Save</button><div id="server-list"></div>
  <div id="tool-list"></div><div id="user-list"></div><div id="mail-account-list"></div>
</body>`;

/** A page with the admin scripts loaded; fetch answers from `routes` and records POSTs. */
function page(routes = {}) {
  const dom = new JSDOM(PAGE, { runScripts: 'outside-only', url: 'http://127.0.0.1/admin/' });
  const w = dom.window;
  const posts = [];
  w.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    if (opts.method === 'POST') posts.push({ url, body });
    const r = routes[url];
    const data = typeof r === 'function' ? r(body) : r;
    return { ok: data !== undefined, status: data !== undefined ? 200 : 404, statusText: '', headers: { get: (n) => (n.toLowerCase() === 'x-config-revision' ? 'test-rev' : null) }, json: async () => data ?? {} };
  };
  w.triggerReload = async () => {};
  w.console.log = () => {};
  for (const f of SCRIPTS) {
    const file = path.join(PUBLIC, f);
    if (existsSync(file)) w.eval(readFileSync(file, 'utf8'));
  }
  return { w, doc: w.document, posts };
}

const PAYLOADS = [
  '<img src=x onerror="window.__pwned=1">',
  '" autofocus onfocus="window.__pwned=2" x="',
  "' onmouseover='window.__pwned=3' x='",
  '</textarea><img src=x onerror="window.__pwned=4">',
  '<script>window.__pwned=5</script>',
];

/** Fails when markup from a payload became an element or attribute. */
function assertNoInjection(root) {
  for (const el of root.querySelectorAll('*')) {
    assert.ok(!['IMG', 'SCRIPT'].includes(el.tagName), `payload created <${el.tagName.toLowerCase()}>`);
    for (const a of el.attributes) {
      assert.ok(!(/^on/i.test(a.name) && a.value.includes('__pwned')), `payload created attribute ${a.name} on <${el.tagName.toLowerCase()}>`);
      assert.ok(!['autofocus', 'x'].includes(a.name), `payload created attribute ${a.name}`);
    }
  }
}

const flush = () => new Promise(r => setTimeout(r, 0));

async function save(p) {
  // These tests render the entries themselves, standing in for a completed
  // load; Save is refused on a page with no loaded revision (tested below).
  if (!p.w.serverConfigRevision) p.w.serverConfigRevision = 'test-rev';
  p.w.initializeServerSaveListener();
  p.doc.getElementById('save-config-button').click();
  await flush(); await flush();
  const post = p.posts.find(x => x.url === '/admin/config');
  return post?.body;
}

const echoSave = { '/admin/config': (body) => ({ success: true, config: body }) };

test('B2: a crafted imported name renders as text on the saved Servers tab', () => {
  for (const payload of PAYLOADS) {
    const { candidates } = parseClientConfig(JSON.stringify({ mcpServers: { [payload]: { command: 'npx', args: ['-y', '@example/fake-mcp'] } } }), {
      existingKeys: [], platform: 'linux', commandExists: () => true, pathExists: () => true,
    });
    const servers = {};
    const [key] = applySelections(servers, candidates, [{ id: candidates[0].id, key: candidates[0].key, }]);
    servers[key].active = false; // an inactive entry is enough
    const p = page();
    p.w.renderServerConfig({ mcpServers: servers });
    const list = p.doc.getElementById('server-list');
    assertNoInjection(list);
    const entry = list.querySelector('.server-entry');
    assert.ok(entry.querySelector('.server-header h3').textContent.includes(payload), 'name shown literally');
    assert.equal(entry.querySelector('.server-name-input').value, payload);
    assert.equal(p.w.__pwned, undefined);
  }
});

test('B2: every config field on the Servers tab is shown as text', () => {
  for (const payload of PAYLOADS) {
    const p = page();
    p.w.renderServerConfig({
      mcpServers: {
        s: {
          type: 'stdio', name: payload, description: payload, command: payload, args: [payload],
          env: { [payload]: payload }, installDirectory: payload, installCommands: [payload],
        },
        h: { type: 'http', name: payload, url: 'https://192.0.2.1/' + payload, apiKey: payload, bearerToken: payload },
        u: { type: payload, name: payload },
      },
    });
    const list = p.doc.getElementById('server-list');
    assertNoInjection(list);
    const s = list.querySelector('.server-entry[data-server-key="s"]');
    for (const cls of ['server-name-input', 'server-description-input', 'server-command-input', 'server-install-dir-input', 'env-key-input', 'env-value-input']) {
      assert.equal(s.querySelector('.' + cls).value, payload, cls);
    }
    assert.equal(s.querySelector('.server-install-cmds-input').value, payload);
    const h = list.querySelector('.server-entry[data-server-key="h"]');
    assert.equal(h.querySelector('.server-apikey-input').value, payload);
    assert.equal(h.querySelector('.server-bearertoken-input').value, payload);
    const u = list.querySelector('.server-entry[data-server-key="u"]');
    assert.ok(u.textContent.includes(payload), 'unknown type shown literally');
  }
});

test('B2: tool names and backend-supplied descriptions render as text on the Tools tab', () => {
  for (const payload of PAYLOADS) {
    const p = page();
    p.w.renderToolEntry('fake__' + payload, { description: payload }, { exposedName: payload, exposedDescription: payload });
    const list = p.doc.getElementById('tool-list');
    assertNoInjection(list);
    assert.ok(list.querySelector('.tool-header h3').textContent.includes(payload));
    assert.ok(list.querySelector('.tool-original-description').textContent.includes(payload));
    assert.equal(list.querySelector('.tool-exposedname-input').value, payload);
    assert.equal(list.querySelector('.tool-exposeddescription-input').value, payload);
  }
});

test('B2: the shared escaper covers text and attribute contexts', () => {
  const p = page();
  assert.equal(p.w.escapeHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
  assert.equal(p.w.escapeHtml(null), '');
});

test('B2: usernames and mailbox fields render safely', async () => {
  for (const payload of PAYLOADS) {
    const p = page({
      '/admin/users': { users: [{ username: payload, token: 'fake-token', createdAt: '2026-01-01T00:00:00Z' }] },
      '/admin/mail-accounts': { accounts: [{ name: 'box', user: payload, imapHost: payload, imapPort: 993, smtpHost: payload, smtpPort: 587, updatedAt: '2026-01-01T00:00:00Z' }] },
    });
    await p.w.fetchUserList();
    await p.w.loadMailAccountList();
    assertNoInjection(p.doc.body);
    const btn = p.doc.querySelector('#user-list .delete-button');
    if (btn) assert.equal(btn.getAttribute('data-username'), payload);
  }
});

const ODD_ARGS = ['--label', '  two spaces  ', '', '--mode'];

test('B5: an unchanged import followed by save keeps argv byte-identical', async () => {
  const { candidates } = parseClientConfig(JSON.stringify({ mcpServers: { odd: { command: 'npx', args: ODD_ARGS } } }), {
    existingKeys: [], platform: 'linux', commandExists: () => true, pathExists: () => true,
  });
  const servers = {};
  applySelections(servers, candidates, [{ id: candidates[0].id, key: 'odd' }]);
  assert.deepEqual(servers.odd.args, ODD_ARGS, 'import keeps argv');
  const p = page(echoSave);
  p.w.currentServerConfig = { mcpServers: servers };
  p.w.renderServerConfig(p.w.currentServerConfig);
  const body = await save(p);
  assert.ok(body, 'saved');
  assert.deepEqual(body.mcpServers.odd.args, ODD_ARGS);
  assert.equal(JSON.stringify(body.mcpServers.odd.args), JSON.stringify(ODD_ARGS));
});

test('B5: args that lines cannot show open as JSON and round-trip edits exactly', async () => {
  const p = page(echoSave);
  p.w.currentServerConfig = { mcpServers: { odd: { type: 'stdio', command: 'npx', args: ODD_ARGS }, plain: { type: 'stdio', command: 'npx', args: ['-y', 'pkg'] } } };
  p.w.renderServerConfig(p.w.currentServerConfig);
  const odd = p.doc.querySelector('.server-entry[data-server-key="odd"] .server-args-input');
  const plain = p.doc.querySelector('.server-entry[data-server-key="plain"] .server-args-input');
  assert.equal(odd.dataset.argsMode, 'json');
  assert.deepEqual(JSON.parse(odd.value), ODD_ARGS);
  assert.equal(plain.dataset.argsMode, 'lines');
  assert.equal(plain.value, '-y\npkg');

  odd.value = JSON.stringify(['multi\nline', '', '  pad  ']);
  odd.dispatchEvent(new p.w.Event('input', { bubbles: true }));
  plain.value = '-y\npkg\n--extra\n';
  plain.dispatchEvent(new p.w.Event('input', { bubbles: true }));
  const body = await save(p);
  assert.deepEqual(body.mcpServers.odd.args, ['multi\nline', '', '  pad  ']);
  assert.deepEqual(body.mcpServers.plain.args, ['-y', 'pkg', '--extra']);
});

test('B5: switching modes never loses data; bad JSON is refused on save', async () => {
  const p = page(echoSave);
  p.w.currentServerConfig = { mcpServers: { odd: { type: 'stdio', command: 'npx', args: ODD_ARGS } } };
  p.w.renderServerConfig(p.w.currentServerConfig);
  const entry = p.doc.querySelector('.server-entry[data-server-key="odd"]');
  const ta = entry.querySelector('.server-args-input');
  const toggle = entry.querySelector('.server-args-mode-button');
  toggle.click();
  assert.equal(ta.dataset.argsMode, 'json', 'refuses to switch to lines when that would lose data');
  assert.deepEqual(JSON.parse(ta.value), ODD_ARGS);

  ta.value = '["a", 1]';
  ta.dispatchEvent(new p.w.Event('input', { bubbles: true }));
  assert.equal(await save(p), undefined, 'not saved');
  assert.match(p.doc.getElementById('save-status').textContent, /JSON array of strings/);
});

test('B5: ssh-mcp policy controls rewrite args through the editor without losing odd args', async () => {
  const p = page(echoSave);
  const args = ['-y', 'ssh-mcp', '--', '--host=192.0.2.40', '--user=root', '  keep me  '];
  p.w.currentServerConfig = { mcpServers: { box: { type: 'stdio', command: 'npx', args } } };
  p.w.renderServerConfig(p.w.currentServerConfig);
  const entry = p.doc.querySelector('.server-entry[data-server-key="box"]');
  const select = entry.querySelector('.ssh-group-select');
  assert.ok(select, 'ssh-mcp policy section rendered');
  select.value = 'dev';
  select.dispatchEvent(new p.w.Event('change', { bubbles: true }));
  const body = await save(p);
  assert.deepEqual(body.mcpServers.box.args, [...args, '--group=dev']);
});

test('R1: empty credential args survive GET (masked) and an unchanged save', async () => {
  const { maskConfigSecrets, mergeConfigSecrets } = await import('../build/configSecrets.js');
  const stored = { mcpServers: { x: { type: 'stdio', command: 'node', args: ['--password', '', '--token='] } } };
  const p = page(echoSave);
  p.w.currentServerConfig = maskConfigSecrets(stored);
  p.w.renderServerConfig(p.w.currentServerConfig);
  const body = await save(p);
  assert.ok(body, 'saved');
  assert.deepEqual(mergeConfigSecrets(body, stored).mcpServers.x.args, stored.mcpServers.x.args);
});

// Review finding 1 (v1.2.0-rc1): the save rebuilt each backend from the form's
// fields only, so required, probe and any other key the form doesn't edit were
// dropped. Each case runs the whole round trip: stored file -> GET (masked) ->
// render -> save -> mergeConfigSecrets, the way POST /admin/config does it.
const ROUND_TRIP_STORED = () => ({
  mcpServers: {
    stdio_opt: { name: 'Optional stdio', active: true, type: 'stdio', command: 'node', args: ['server.js'], env: { API_TOKEN: 'stdio-secret-value-123' }, installDirectory: 'tools/stdio_opt', installCommands: [], required: false, probe: false },
    http_lazy: { name: 'Lazy http', active: true, type: 'http', url: 'https://mcp.example.test/mcp', bearerToken: 'http-secret-value-456', lazy: true, required: true, description: 'lazy but required' },
    sse_extra: { active: false, type: 'sse', url: 'https://sse.example.test/sse', apiKey: 'sse-secret-value-789', probe: true, x_future: { nested: [1, 'two'] } },
  },
});

async function roundTrip(edit = () => {}) {
  const { maskConfigSecrets, mergeConfigSecrets } = await import('../build/configSecrets.js');
  const stored = ROUND_TRIP_STORED();
  const p = page(echoSave);
  p.w.currentServerConfig = maskConfigSecrets(stored);
  p.w.renderServerConfig(p.w.currentServerConfig);
  edit(p);
  const body = await save(p);
  assert.ok(body, 'saved');
  return { stored, saved: mergeConfigSecrets(body, stored).mcpServers };
}

const entryOf = (p, key) => p.doc.querySelector(`.server-entry[data-server-key="${key}"]`);

test('R4: an unchanged save keeps required, probe and unknown keys on stdio, http and sse entries', async () => {
  const { stored, saved } = await roundTrip();
  assert.deepEqual(saved, stored.mcpServers);
  assert.equal(saved.stdio_opt.required, false);
  assert.equal(saved.stdio_opt.probe, false);
  assert.equal(saved.http_lazy.lazy, true);
  assert.equal(saved.http_lazy.required, true, 'lazy + required stays required');
  assert.deepEqual(saved.sse_extra.x_future, { nested: [1, 'two'] });
});

test('R4: a renamed entry keeps its unmanaged keys and its secrets', async () => {
  const { stored, saved } = await roundTrip((p) => { entryOf(p, 'stdio_opt').querySelector('.server-key-input').value = 'stdio_renamed'; });
  assert.ok(!('stdio_opt' in saved));
  assert.deepEqual(saved.stdio_renamed, stored.mcpServers.stdio_opt);
  assert.ok(!('_originalKey' in saved.stdio_renamed));
});

test('R4: a managed field the admin cleared stays cleared', async () => {
  const { saved } = await roundTrip((p) => {
    const e = entryOf(p, 'http_lazy');
    e.querySelector('.server-lazy-input').checked = false;
    e.querySelector('.server-description-input').value = '';
    e.querySelector('.server-bearertoken-input').value = '';
    e.querySelector('.server-name-input').value = '';
    const s = entryOf(p, 'sse_extra');
    s.querySelector('.server-apikey-input').value = '';
  });
  for (const f of ['lazy', 'description', 'bearerToken', 'name']) assert.ok(!(f in saved.http_lazy), `${f} was resurrected`);
  assert.equal(saved.http_lazy.required, true, 'the unmanaged key is still carried over');
  assert.ok(!('apiKey' in saved.sse_extra), 'apiKey was resurrected');
  assert.deepEqual(saved.sse_extra.x_future, { nested: [1, 'two'] });
});

// A save that adds a field changes the entry's config, and a reload then
// reconnects a backend nobody touched. Hand-written and imported entries often
// lack the fields the form shows with a default.
test('R5: an unchanged save adds no default fields to entries that lack them', async () => {
  const { maskConfigSecrets, mergeConfigSecrets } = await import('../build/configSecrets.js');
  const stored = { mcpServers: {
    bare_stdio: { command: 'node', args: ['server.js'] },
    bare_typed: { type: 'stdio', command: 'npx', args: ['-y', 'some-mcp'], required: false },
    bare_http: { type: 'http', url: 'https://mcp.example.test/mcp' },
    // rc2 review: an explicit empty command list still gained a default directory.
    empty_cmds: { type: 'stdio', command: 'node', args: ['fake.mjs'], installCommands: [] },
  } };
  const p = page(echoSave);
  p.w.currentServerConfig = maskConfigSecrets(JSON.parse(JSON.stringify(stored)));
  p.w.renderServerConfig(p.w.currentServerConfig);
  const body = await save(p);
  assert.ok(body, 'saved');
  assert.deepEqual(mergeConfigSecrets(body, stored).mcpServers, stored.mcpServers);
});

test('R5: an edited bare entry gains only what the admin set', async () => {
  const { maskConfigSecrets, mergeConfigSecrets } = await import('../build/configSecrets.js');
  const stored = { mcpServers: { bare_stdio: { command: 'node', args: ['server.js'] } } };
  const p = page(echoSave);
  p.w.currentServerConfig = maskConfigSecrets(JSON.parse(JSON.stringify(stored)));
  p.w.renderServerConfig(p.w.currentServerConfig);
  const e = entryOf(p, 'bare_stdio');
  e.querySelector('.server-active-input').checked = false;
  const dir = e.querySelector('.server-install-dir-input');
  dir.value = 'tools/custom';
  dir.dispatchEvent(new p.w.Event('input', { bubbles: true })); // as typing does
  const saved = mergeConfigSecrets(await save(p), stored).mcpServers.bare_stdio;
  assert.equal(saved.active, false, 'a deliberate change is saved');
  assert.equal(saved.installDirectory, 'tools/custom');
  assert.ok(!('env' in saved), 'no empty env added');
});

test('R5: a directory the admin typed is kept even when it equals the default; an untouched one after a rename is not added', async () => {
  const { maskConfigSecrets, mergeConfigSecrets } = await import('../build/configSecrets.js');
  const stored = { mcpServers: {
    typed: { type: 'stdio', command: 'node', args: ['a.js'] },
    renamed: { type: 'stdio', command: 'node', args: ['b.js'], required: false },
  } };
  const p = page(echoSave);
  p.w.currentServerConfig = maskConfigSecrets(JSON.parse(JSON.stringify(stored)));
  p.w.renderServerConfig(p.w.currentServerConfig);
  const t = entryOf(p, 'typed').querySelector('.server-install-dir-input');
  const shownDefault = t.value;
  t.value = shownDefault; // the admin re-types the default: deliberate
  t.dispatchEvent(new p.w.Event('input', { bubbles: true }));
  const k = entryOf(p, 'renamed').querySelector('.server-key-input');
  k.value = 'renamed2';
  k.dispatchEvent(new p.w.Event('input', { bubbles: true })); // moves the untouched directory default along
  const saved = mergeConfigSecrets(await save(p), stored).mcpServers;
  assert.equal(saved.typed.installDirectory, shownDefault, 'an edited directory is saved');
  assert.deepEqual(saved.renamed2, stored.mcpServers.renamed, 'a rename alone adds nothing');
});

test('R4: a removed env var stays removed; a new entry gets no stray keys', async () => {
  const { saved } = await roundTrip((p) => {
    for (const row of entryOf(p, 'stdio_opt').querySelectorAll('.env-var-row')) row.remove();
    p.w.HTMLElement.prototype.scrollIntoView = () => {};
    p.w.addNewServerEntry('stdio');
    const added = p.doc.querySelector('.server-entry[data-server-key="new_stdio_server_1"]');
    added.querySelector('.server-command-input').value = 'node';
  });
  assert.deepEqual(saved.stdio_opt.env, {});
  assert.equal(saved.stdio_opt.required, false);
  assert.deepEqual(Object.keys(saved.new_stdio_server_1).sort(), ['active', 'args', 'command', 'env', 'installCommands', 'installDirectory', 'name', 'type']);
});

// A bare "mcp-remote" makes npx update its shared cache folder whenever npm has a
// newer release; two servers starting together then broke that folder on a Windows
// client. The generated config pins an exact version, and the docs and the
// installer build pin the same one.
test('Copy Desktop Config pins an exact mcp-remote version, the same as the docs and installer build', () => {
  const p = page();
  const args = JSON.parse(p.w.generateDesktopConfig('tok')).mcpServers.patchbay.args;
  assert.match(args[1], /^mcp-remote@\d+\.\d+\.\d+$/, `pinned spec, got ${args[1]}`);
  assert.equal(args[2], 'http://127.0.0.1/mcp?key=tok');
  const version = args[1].split('@')[1];
  const root = path.join(PUBLIC, '..');
  const docs = readFileSync(path.join(root, 'docs', 'client-setup.md'), 'utf8');
  assert.equal(docs.match(/"mcp-remote"/g), null, 'no unpinned mcp-remote in docs/client-setup.md');
  assert.deepEqual([...new Set(docs.match(/mcp-remote@\d+\.\d+\.\d+/g))], [args[1]]);
  const html = readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  assert.deepEqual([...new Set(html.match(/mcp-remote@\d+\.\d+\.\d+/g))], [args[1]], 'the Users tab names the same version');
  const build = readFileSync(path.join(root, 'installer-base', 'build-base.sh'), 'utf8');
  assert.ok(build.includes(`MCP_REMOTE_VERSION="\${MCP_REMOTE_VERSION:-${version}}"`), 'build-base.sh defaults to the same version');
});

// The Servers, Tools and Users tabs send back the revision they loaded, so the
// gateway can refuse a save from an outdated page (src/fileRevision.ts), and a
// refused save says so, stays on screen and does not reload the backends.
function revisionPage(routes, revision, saveStatus = 200) {
  const p = page(routes);
  const seen = [];
  const inner = p.w.fetch;
  p.w.fetch = async (url, opts = {}) => {
    seen.push({ url, method: opts.method || 'GET', rev: opts.headers?.['X-Config-Revision'] });
    const r = await inner(url, opts);
    const status = opts.method === 'POST' ? saveStatus : r.status;
    const body = status === 409 ? { error: 'This file changed on the gateway after this page loaded it. Reload the page.', code: 'STALE_REVISION' } : await r.json();
    return { ...r, ok: status < 400, status, headers: { get: (n) => (n.toLowerCase() === 'x-config-revision' ? (opts.method === 'POST' ? 'rev-after-save' : revision) : null) }, json: async () => body };
  };
  return { ...p, seen };
}

test('Servers tab: Save sends the loaded revision, then the one the save returned', async () => {
  const cfg = { mcpServers: { box: { type: 'stdio', command: 'node', args: ['a.js'] } } };
  const p = revisionPage({ '/admin/config': (b) => b ? { success: true, config: b } : cfg }, 'rev-loaded');
  await p.w.loadServerConfig();
  p.w.initializeServerSaveListener();
  p.doc.getElementById('save-config-button').click();
  await flush(); await flush();
  p.doc.getElementById('save-config-button').click();
  await flush(); await flush();
  const posts = p.seen.filter(x => x.method === 'POST' && x.url === '/admin/config');
  assert.deepEqual(posts.map(x => x.rev), ['rev-loaded', 'rev-after-save']);
});

test('Servers tab: a refused (409) save says "Not saved", keeps the message, and does not reload', async () => {
  const cfg = { mcpServers: { box: { type: 'stdio', command: 'node', args: ['a.js'] } } };
  const p = revisionPage({ '/admin/config': (b) => b ? { success: true, config: b } : cfg }, 'rev-loaded', 409);
  let reloads = 0;
  p.w.triggerReload = async () => { reloads++; };
  await p.w.loadServerConfig();
  p.w.initializeServerSaveListener();
  p.doc.getElementById('save-config-button').click();
  await flush(); await flush();
  const status = p.doc.getElementById('save-status');
  assert.match(status.textContent, /^Not saved: .*Reload the page/);
  assert.equal(reloads, 0);
  assert.ok(p.doc.querySelector('.server-entry[data-server-key="box"]'), 'the edits stay on screen');
});

// --- Save after a failed or unfinished load ---
// Save replaces a whole file with what the page shows. A failed load leaves an
// error placeholder (or an older copy) on the page, and before this fix Save
// still ran, without a revision, and replaced tool_config.json with {"tools":{}}.
// Now each tab saves only after a complete load with its revision.
const UI_PAGE = `<!doctype html><body>
  <div id="save-status"></div><button id="save-config-button">Save</button><div id="server-list"></div>
  <div id="save-tool-status"></div><button id="save-tool-config-button">Save</button><div id="tool-list"></div>
  <textarea id="tool-policy-editor"></textarea><div id="tool-policy-status"></div><button id="save-tool-policy-button">Save</button>
  <div id="user-list"></div><div id="mail-account-list"></div>
</body>`;

/** `respond(url, opts)` returns { status, body, revision } or a promise of one. Timers are queued, run with runTimers(). */
function uiPage(respond) {
  const dom = new JSDOM(UI_PAGE, { runScripts: 'outside-only', url: 'http://127.0.0.1/admin/' });
  const w = dom.window;
  const posts = [];
  const timers = [];
  let reloads = 0;
  w.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') posts.push({ url, rev: opts.headers?.['X-Config-Revision'], body: JSON.parse(opts.body) });
    const r = await respond(url, opts);
    return {
      ok: r.status < 400, status: r.status, statusText: '',
      headers: { get: (n) => (n.toLowerCase() === 'x-config-revision' ? (r.revision ?? null) : null) },
      json: async () => r.body ?? {},
    };
  };
  w.triggerReload = async () => { reloads++; };
  w.setTimeout = (fn) => { timers.push(fn); return timers.length; };
  for (const k of ['log', 'warn', 'error']) w.console[k] = () => {};
  w.eval('var saveToolStatus = document.getElementById("save-tool-status");');
  for (const f of SCRIPTS) {
    const file = path.join(PUBLIC, f);
    if (existsSync(file)) w.eval(readFileSync(file, 'utf8'));
  }
  w.initializeServerSaveListener();
  w.initializeToolSaveListener();
  const $ = (id) => w.document.getElementById(id);
  return { w, $, posts, reloads: () => reloads, runTimers: () => timers.splice(0).forEach(fn => fn()) };
}

const SERVERS = { mcpServers: { box: { type: 'stdio', command: 'node', args: ['a.js'] } } };
const TOOL_CONFIG = { tools: { box__run: { enabled: false, exposedName: 'run_box' } } };
const ok = (body, revision) => ({ status: 200, body, revision });
const fail = { status: 500, body: { error: 'temporarily unavailable' } };

/** Clicks Save even when the button is disabled: the handler must refuse on its own. */
async function forceSave(p, id) {
  p.$(id).disabled = false;
  p.$(id).click();
  await flush(); await flush();
}

test('Servers tab: a save without a usable answer says that it may have been saved, a failed one why; both stay up', async () => {
  const cases = [
    [async () => { throw new TypeError('Failed to fetch'); }, /no usable answer.*Failed to fetch.*may have been saved.*reload/i],
    [async () => ({ ok: false, status: 504, statusText: 'Gateway Timeout', headers: { get: () => null }, json: async () => JSON.parse('<html>') }), /no usable answer.*may have been saved/i],
    [async () => ({ ok: false, status: 500, statusText: '', headers: { get: () => null }, json: async () => ({ error: 'Nothing was saved: disk full' }) }), /^Error saving: Nothing was saved: disk full$/],
  ];
  for (const [answer, text] of cases) {
    const p = page();
    const reloads = [];
    p.w.triggerReload = async () => { reloads.push(1); };
    const timers = [];
    p.w.setTimeout = (f, ms) => { timers.push(ms); };
    p.w.fetch = answer;
    p.w.currentServerConfig = { mcpServers: {} };
    await save(p);
    assert.match(p.doc.getElementById('save-status').textContent, text);
    assert.deepEqual([reloads, timers], [[], []]);
  }
});

test('Servers tab: no save after a failed first load, a failed reload, a pending load, or a load without a revision', async () => {
  const cases = [
    ['failed first load', async (p, state) => { state.get = () => fail; await p.w.loadServerConfig(); }],
    ['load without a revision', async (p, state) => { state.get = () => ok(SERVERS, null); await p.w.loadServerConfig(); }],
    ['failed reload after a good load', async (p, state) => {
      state.get = () => ok(SERVERS, 'r1'); await p.w.loadServerConfig();
      assert.equal(p.$('save-config-button').disabled, false, 'enabled after a good load');
      state.get = () => fail; await p.w.loadServerConfig();
    }],
    ['load still pending', async (p, state) => { state.get = () => new Promise(() => {}); p.w.loadServerConfig(); await flush(); }],
  ];
  for (const [label, setup] of cases) {
    const state = {};
    const p = uiPage((url, opts) => (opts.method === 'POST' ? ok({ success: true }, 'r2') : state.get()));
    await setup(p, state);
    assert.equal(p.$('save-config-button').disabled, true, `${label}: Save is disabled`);
    await forceSave(p, 'save-config-button');
    assert.deepEqual(p.posts, [], `${label}: nothing is posted`);
    assert.equal(p.reloads(), 0, `${label}: no reload`);
    assert.match(p.$('save-status').textContent, /^Not saved: The server configuration has not loaded/, label);
  }
});

test('Add Server wizard: Finish refuses while the server list has not loaded', async () => {
  const p = uiPage(() => fail);
  await p.w.loadServerConfig();
  assert.match(p.w.serverSaveBlockedReason(), /has not loaded/);
  // wizard.js asks the same question before it renders the entry and clicks Save.
  assert.match(readFileSync(path.join(PUBLIC, 'wizard.js'), 'utf8'), /serverSaveBlockedReason\(\)/);
});

test('Tools tab: a failed load (one GET failing) never saves {"tools":{}}', async () => {
  const failing = [['tools list', '/admin/tools/list'], ['tool config', '/admin/tools/config'], ['environment', '/admin/environment']];
  for (const [label, failingUrl] of failing) {
    const p = uiPage((url, opts) => {
      if (opts.method === 'POST') return ok({ success: true }, 'r2');
      if (url === failingUrl) return fail;
      if (url === '/admin/tools/list') return ok({ tools: [{ name: 'box__run', serverName: 'box', description: 'd' }] });
      if (url === '/admin/tools/config') return ok(TOOL_CONFIG, 'r1');
      return ok({ serverToolnameSeparator: '__' });
    });
    await p.w.loadToolData();
    assert.equal(p.$('save-tool-config-button').disabled, true, `${label}: Save is disabled`);
    await forceSave(p, 'save-tool-config-button');
    assert.deepEqual(p.posts, [], `${label}: nothing is posted`);
    assert.equal(p.reloads(), 0, `${label}: no reload`);
    assert.match(p.$('save-tool-status').textContent, /^Not saved: The tool configuration has not loaded/, label);
  }
});

test('Tools tab: a pending load, or a failed reload after a good one, refuses Save; a missing file ("none") saves', async () => {
  const state = {};
  const p = uiPage((url, opts) => {
    if (opts.method === 'POST') return ok({ success: true }, 'r2');
    if (url === '/admin/tools/config') return state.config();
    if (url === '/admin/tools/list') return ok({ tools: [] });
    return ok({ serverToolnameSeparator: '__' });
  });
  state.config = () => ok({ tools: {} }, 'none');
  await p.w.loadToolData();
  assert.equal(p.$('save-tool-config-button').disabled, false);
  p.$('save-tool-config-button').click();
  await flush(); await flush();
  assert.deepEqual(p.posts.map(x => x.rev), ['none'], 'a missing file loads as revision "none" and saves with it');

  state.config = () => new Promise(() => {});
  p.w.loadToolData(); await flush();
  await forceSave(p, 'save-tool-config-button');
  assert.equal(p.posts.length, 1, 'no save while loading');

  state.config = () => fail;
  await p.w.loadToolData();
  await forceSave(p, 'save-tool-config-button');
  assert.equal(p.posts.length, 1, 'no save after a failed reload');
});

test('Tool policy: no save after a failed load or while loading; a missing policy ("none") saves', async () => {
  const state = {};
  const p = uiPage((url, opts) => (opts.method === 'POST' ? ok({ success: true }, 'r2') : state.get()));
  state.get = () => ok({ exists: false, policy: null }, 'none');
  await p.w.loadToolPolicy();
  assert.equal(p.$('save-tool-policy-button').disabled, false);
  await p.w.saveToolPolicy();
  assert.deepEqual(p.posts.map(x => x.rev), ['none']);

  state.get = () => fail;
  await p.w.loadToolPolicy();
  assert.equal(p.$('save-tool-policy-button').disabled, true);
  await p.w.saveToolPolicy();
  assert.equal(p.posts.length, 1, 'no save after a failed reload, though the editor still holds the old text');
  assert.match(p.$('tool-policy-status').textContent, /^Not saved: The tool policy has not loaded/);

  state.get = () => new Promise(() => {});
  p.w.loadToolPolicy(); await flush();
  await p.w.saveToolPolicy();
  assert.equal(p.posts.length, 1, 'no save while loading');
});

test('a refused save keeps its "Not saved" message when the load\'s earlier status timer fires', async () => {
  const tabs = [
    ['Servers', 'loadServerConfig', 'save-config-button', 'save-status', '/admin/config', SERVERS],
    ['Tools', 'loadToolData', 'save-tool-config-button', 'save-tool-status', '/admin/tools/config', TOOL_CONFIG],
  ];
  for (const [tab, load, button, status, url, body] of tabs) {
    const p = uiPage((u, opts) => {
      if (opts.method === 'POST') return { status: 409, body: { error: 'Changed elsewhere', code: 'STALE_REVISION' } };
      if (u === url) return ok(body, 'r1');
      if (u === '/admin/tools/list') return ok({ tools: [] });
      return ok({ serverToolnameSeparator: '__' });
    });
    await p.w[load]();          // schedules "clear the 'loaded' message"
    p.$(button).click();
    await flush(); await flush();
    assert.equal(p.$(status).textContent, 'Not saved: Changed elsewhere', tab);
    p.runTimers();              // the load's timer fires late
    assert.equal(p.$(status).textContent, 'Not saved: Changed elsewhere', `${tab}: the message stays`);
    assert.equal(p.reloads(), 0, tab);
  }
});

test('clearStatusLater clears only the message it was scheduled for', () => {
  const p = uiPage(() => ok({}));
  const el = p.$('save-status');
  el.textContent = 'loaded';
  p.w.clearStatusLater(el, 3000, 'green');
  p.runTimers();
  assert.equal(el.textContent, '');
  assert.equal(el.style.color, 'green');
  el.textContent = 'loaded';
  p.w.clearStatusLater(el, 3000);
  el.textContent = 'Not saved: …';
  p.runTimers();
  assert.equal(el.textContent, 'Not saved: …');
});

// --- Overlapping loads ---
// Loads can overlap (a tab click while one is running). Before this fix they
// shared the page's state: load A succeeding after load B started enabled Save
// with A's revision, then B failing replaced the rows with an error, and Save
// posted {"tools":{}} with a current revision, which the gateway accepted. Now
// only the newest load may render, enable Save or report a failure.

/** A response the test settles later: d.ok(body, rev) / d.fail(). */
function deferred() {
  let settle;
  const promise = new Promise(r => { settle = r; });
  return { promise, ok: (body, revision) => settle(ok(body, revision)), fail: () => settle(fail) };
}

const TOOLS_LIST = { tools: [{ name: 'run', serverName: 'box', description: 'd' }] }; // key box__run
const POLICY = { exists: true, policy: { users: { alice: { allow: ['box/*'] } } } };

// One case per tab: how to start a load, which GET to hold, and what the page
// shows when it holds the loaded snapshot.
const TABS = [
  {
    tab: 'Servers', load: 'loadServerConfig', held: '/admin/config', body: SERVERS, button: 'save-config-button',
    save: async (p) => { p.$('save-config-button').click(); await flush(); await flush(); },
    shows: (p) => p.$('server-list').querySelectorAll('.server-entry').length === 1,
  },
  {
    tab: 'Tools', load: 'loadToolData', held: '/admin/tools/list', body: TOOLS_LIST, button: 'save-tool-config-button',
    save: async (p) => { p.$('save-tool-config-button').click(); await flush(); await flush(); },
    shows: (p) => p.$('tool-list').querySelectorAll('.tool-entry').length === 1,
  },
  {
    tab: 'Tool policy', load: 'loadToolPolicy', held: '/admin/tool-policy', body: POLICY, button: 'save-tool-policy-button',
    save: async (p) => { await p.w.saveToolPolicy(); },
    shows: (p) => p.$('tool-policy-editor').value.includes('alice'),
  },
];

function overlapPage(held) {
  const pending = [];
  const p = uiPage((url, opts) => {
    if (opts.method === 'POST') return ok({ success: true }, 'r9');
    if (url === held) { const d = deferred(); pending.push(d); return d.promise; }
    if (url === '/admin/tools/config') return ok(TOOL_CONFIG, 'r1');
    if (url === '/admin/tools/list') return ok(TOOLS_LIST);
    return ok({ serverToolnameSeparator: '__' });
  });
  return { p, pending };
}

for (const t of TABS) {
  test(`${t.tab}: two overlapping loads, the older succeeding after the newer fails or before it fails: no save`, async () => {
    for (const order of ['older ok, then newer fails', 'newer fails, then older ok']) {
      const { p, pending } = overlapPage(t.held);
      const a = p.w[t.load]();   // older load
      await flush();
      const b = p.w[t.load]();   // newer load, e.g. a second tab click
      await flush();
      assert.equal(pending.length, 2, `${t.tab}: both loads are waiting`);
      const revision = t.tab === 'Tools' ? undefined : 'r1';
      if (order.startsWith('older')) { pending[0].ok(t.body, revision); await a; pending[1].fail(); await b; }
      else { pending[1].fail(); await b; pending[0].ok(t.body, revision); await a; }
      assert.equal(p.$(t.button).disabled, true, `${t.tab}, ${order}: Save is disabled`);
      assert.ok(!t.shows(p), `${t.tab}, ${order}: the older load did not render over the newer failure`);
      await t.save(p);
      assert.deepEqual(p.posts, [], `${t.tab}, ${order}: nothing is posted`);
      assert.equal(p.reloads(), 0, `${t.tab}, ${order}: no reload`);
    }
  });

  test(`${t.tab}: two overlapping loads, the newer succeeding: the older's late result changes nothing`, async () => {
    for (const order of ['newer ok, then older fails', 'newer ok, then older ok']) {
      const { p, pending } = overlapPage(t.held);
      const a = p.w[t.load]();
      await flush();
      const b = p.w[t.load]();
      await flush();
      const revision = t.tab === 'Tools' ? undefined : 'r-new';
      pending[1].ok(t.body, revision); await b;
      assert.equal(p.$(t.button).disabled, false, `${t.tab}: the newer load enabled Save`);
      if (order.endsWith('fails')) pending[0].fail(); else pending[0].ok(t.body, t.tab === 'Tools' ? undefined : 'r-old');
      await a;
      assert.equal(p.$(t.button).disabled, false, `${t.tab}, ${order}: Save stays enabled`);
      assert.ok(t.shows(p), `${t.tab}, ${order}: the newer load's view stays`);
      await t.save(p);
      assert.equal(p.posts.length, 1, `${t.tab}, ${order}: the save goes through`);
      assert.equal(p.posts[0].rev, t.tab === 'Tools' ? 'r1' : 'r-new', `${t.tab}, ${order}: with the newer load's revision`);
    }
  });
}

// Call timeout (callTimeout.ts): seconds in the form, callTimeoutMs in the file.
test('Servers tab: call timeout round-trips, edits in seconds, clears, and refuses a bad value', async () => {
  const { maskConfigSecrets, mergeConfigSecrets } = await import('../build/configSecrets.js');
  const stored = () => ({ mcpServers: {
    slow: { type: 'stdio', command: 'node', args: ['s.js'], callTimeoutMs: 600000 },
    bare: { type: 'stdio', command: 'node', args: ['b.js'] },
  } });
  const run = async (edit) => {
    const p = page(echoSave);
    p.w.currentServerConfig = maskConfigSecrets(stored());
    p.w.renderServerConfig(p.w.currentServerConfig);
    edit(p);
    const body = await save(p);
    return { p, saved: body && mergeConfigSecrets(body, stored()).mcpServers };
  };
  const input = (p, key) => entryOf(p, key).querySelector('.server-call-timeout-input');

  let { saved } = await run((p) => assert.equal(input(p, 'slow').value, '600'));
  assert.deepEqual(saved, stored().mcpServers, 'unchanged save keeps it, adds none');

  ({ saved } = await run((p) => { input(p, 'slow').value = ''; input(p, 'bare').value = '90'; }));
  assert.ok(!('callTimeoutMs' in saved.slow), 'cleared stays cleared');
  assert.equal(saved.bare.callTimeoutMs, 90000);

  for (const bad of ['0', '3601', '-5']) {
    const r = await run((p) => { input(p, 'bare').value = bad; });
    assert.equal(r.saved, undefined, `${bad} was saved`);
    assert.match(r.p.doc.getElementById('save-status').textContent, /Call timeout for "bare" must be from 1 to 3600 seconds/);
  }
});

// --- Add Server wizard: Custom command ---
async function wizard(plugins) {
  const html = readFileSync(path.join(PUBLIC, 'index.html'), 'utf8').replace(/<script[^>]*src=[^>]*><\/script>/g, '');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://127.0.0.1/admin/' });
  const w = dom.window;
  w.eval(readFileSync(path.join(PUBLIC, 'wizard.js'), 'utf8'));
  const doc = w.document;
  const $ = (id) => doc.getElementById(id);
  const click = (id) => $(id).dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  const pickType = (t) => {
    const r = doc.querySelector(`input[name="wz-type"][value="${t}"]`);
    r.checked = true;
    r.dispatchEvent(new w.Event('change', { bubbles: true }));
  };
  const entered = [];
  w.renderServerEntry = (key, conf) => entered.push({ key, conf });
  // admin.js is not loaded here: report the server list as loaded so Finish goes on.
  w.serverSaveBlockedReason = () => '';
  doc.getElementById('save-config-button') || doc.body.insertAdjacentHTML('beforeend', '<button id="save-config-button"></button>');
  if (doc.readyState === "loading") await new Promise((r) => doc.addEventListener("DOMContentLoaded", r));
  if (plugins) w.fetch = async (url) => ({ ok: url === '/admin/plugins', json: async () => ({ plugins }) });
  w.openWizard();
  await new Promise((r) => setTimeout(r, 0));
  return { w, doc, $, click, pickType, entered };
}

test('Wizard: Custom command builds a stdio entry with one argument per line', async () => {
  const t = await wizard();
  t.pickType('custom');
  t.$('wz-name').value = 'tool1';
  t.click('wz-next');
  assert.equal(t.$('wizard-error').textContent, '');
  t.$('wz-custom-command').value = ' node ';
  t.$('wz-custom-args').value = '/opt/x/index.js\r\n--name "Site A (lab)"\n\n  --verbose  \n';
  t.$('wz-custom-env').value = 'API_TOKEN=s3cret=1\nnot a pair\n  MODE = fast \n';
  t.$('wz-custom-dir').value = ' /opt/x ';
  t.click('wz-next'); t.click('wz-next');
  t.click('wz-finish');
  assert.equal(t.entered.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(t.entered[0])), {
    key: 'tool1',
    conf: {
      type: 'stdio', name: 'tool1', active: true, command: 'node',
      args: ['/opt/x/index.js', '--name "Site A (lab)"', '--verbose'],
      env: { API_TOKEN: 's3cret=1', MODE: 'fast ' },
      installDirectory: '/opt/x',
    },
  });
});

test('Wizard: Custom command requires a command', async () => {
  const t = await wizard();
  t.pickType('custom');
  t.$('wz-name').value = 'tool1';
  t.click('wz-next');
  t.$('wz-custom-command').value = '   ';
  t.click('wz-next');
  assert.match(t.$('wizard-error').textContent, /command/i);
  assert.equal(t.doc.querySelector('.wizard-pane[data-pane="2"]').style.display, 'block', 'stays on step 2');
});

test('Wizard: Custom command review hides env values; the saved entry keeps them', async () => {
  const t = await wizard();
  t.pickType('custom');
  t.$('wz-name').value = 'tool1';
  t.click('wz-next');
  t.$('wz-custom-command').value = 'node';
  t.$('wz-custom-env').value = 'API_TOKEN=hunter2';
  t.click('wz-next'); t.click('wz-next');
  const review = t.$('wz-review').value;
  assert.ok(review.includes('API_TOKEN'), 'key shown');
  assert.ok(!review.includes('hunter2'), 'value not shown');
  t.click('wz-finish');
  assert.equal(t.entered[0].conf.env.API_TOKEN, 'hunter2');
});

test('Wizard: Custom command fields show only for that type and reset on reopen', async () => {
  const t = await wizard();
  const shown = () => t.doc.querySelector('.wz-custom-fields').style.display;
  assert.equal(shown(), 'none');
  t.pickType('custom');
  assert.equal(shown(), 'block');
  assert.equal(t.doc.querySelector('.wz-npm-fields').style.display, 'none');
  t.$('wz-custom-command').value = 'node';
  t.$('wz-custom-args').value = 'a';
  t.w.openWizard();
  assert.equal(t.$('wz-custom-command').value, '');
  assert.equal(t.$('wz-custom-args').value, '');
  assert.equal(t.doc.querySelector('input[name="wz-type"]:checked').value, 'ssh');
});

// --- Add Server wizard: installed backend plugins ---
const GAM = {
  schema: 1, id: 'positron-gam', title: 'Positron GAM', description: 'Positron GAM over SSH (prompt-driven CLI)',
  defaultName: 'gam', version: '0.1.1', pluginDir: '/opt/patchbay-backends/cli-mcp/0.1.1',
  command: 'node',
  args: ['{pluginDir}/index.js', '--host', '{host}', '--user', '{user}', '--name', 'Positron GAM ({host})',
    { when: 'port', args: ['--port', '{port}'] }],
  env: { CLI_MCP_PASSWORD: '{password}' },
  installDirectory: '{pluginDir}',
  fields: [
    { id: 'host', label: 'Device IP', type: 'text', required: true },
    { id: 'user', label: 'Username', type: 'text', required: true, default: 'admin' },
    { id: 'port', label: 'SSH port', type: 'number', required: false },
    { id: 'password', label: 'Password', type: 'password', required: true },
  ],
};

test('Wizard: an installed plugin is its own type choice, built from its manifest', async () => {
  const t = await wizard([GAM]);
  const radio = t.doc.querySelector('input[name="wz-type"][value="plugin:positron-gam"]');
  assert.ok(radio, 'plugin offered as a choice');
  assert.match(radio.closest('label').textContent, /Positron GAM/);
  t.pickType('plugin:positron-gam');
  assert.equal(t.$('wz-name').value, 'gam', 'name defaults from the manifest');
  t.click('wz-next');
  assert.equal(t.doc.querySelector('.wz-plugin-fields').style.display, 'block');
  assert.equal(t.doc.querySelector('.wz-custom-fields').style.display, 'none');
  assert.equal(t.$('wz-pf-user').value, 'admin', 'field default');
  assert.equal(t.$('wz-pf-password').type, 'password');
  t.$('wz-pf-host').value = '192.0.2.9';
  t.$('wz-pf-password').value = 'hunter2';
  t.click('wz-next'); t.click('wz-next');
  const review = t.$('wz-review').value;
  assert.ok(!review.includes('hunter2'), 'secret not in the review');
  assert.ok(review.includes('192.0.2.9'));
  t.click('wz-finish');
  assert.deepEqual(JSON.parse(JSON.stringify(t.entered[0])), {
    key: 'gam',
    conf: {
      type: 'stdio', name: 'gam', active: true, command: 'node',
      args: ['/opt/patchbay-backends/cli-mcp/0.1.1/index.js', '--host', '192.0.2.9', '--user', 'admin', '--name', 'Positron GAM (192.0.2.9)'],
      env: { CLI_MCP_PASSWORD: 'hunter2' },
      installDirectory: '/opt/patchbay-backends/cli-mcp/0.1.1',
    },
  });
});

test('Wizard: plugin required fields are enforced; an optional group appears when filled', async () => {
  const t = await wizard([GAM]);
  t.pickType('plugin:positron-gam');
  t.click('wz-next');
  t.$('wz-pf-password').value = 'x';
  t.click('wz-next');
  assert.match(t.$('wizard-error').textContent, /Device IP/);
  t.$('wz-pf-host').value = '192.0.2.9';
  t.$('wz-pf-port').value = '2222';
  t.click('wz-next'); t.click('wz-next'); t.click('wz-finish');
  assert.deepEqual(JSON.parse(JSON.stringify(t.entered[0].conf.args.slice(-2))), ['--port', '2222']);
});

test('Wizard: manifest text is shown as text, and no plugins leaves the built-in choices alone', async () => {
  const evil = { ...GAM, id: 'evil', title: '<img src=x onerror="window.__pwned=1">', description: '</small><script>window.__pwned=2</script>' };
  const t = await wizard([evil]);
  assert.equal(t.doc.querySelector('.wz-plugin-choice img'), null);
  assert.equal(t.doc.querySelector('.wz-plugin-choice script'), null);
  const none = await wizard([]);
  assert.deepEqual(
    [...none.doc.querySelectorAll('input[name="wz-type"]')].map((r) => r.value),
    ['ssh', 'npm', 'custom', 'sse', 'http'],
  );
});

// --- Servers tab: ssh-mcp backends that don't run the bundled copy ---
const BUNDLED = '/opt/patchbay/backends/ssh-mcp/build/index.js';
const SSH_FLAGS = ['--host=192.0.2.40', '--user=root', '--key=/keys/a b/id', '--timeout=600000', '--group=dev', '--disableApproval', '--', '--legacy-algorithms'];

/** The Servers tab with these servers; the bundled copy is built unless `features` says otherwise. */
function bundledPage(servers, features = {}, routes = echoSave) {
  const p = page(routes);
  p.w.adminFeatures = { bundledSshMcp: { built: true, entry: BUNDLED, version: '2.35.0', ...features } };
  p.w.currentServerConfig = { mcpServers: servers };
  p.w.serverConfigRevision = 'test-rev';
  p.w.renderServerConfig(p.w.currentServerConfig);
  p.w.isServerConfigDirty = false;
  p.w.initializeServerSaveListener();
  p.dialogs = [];
  p.alerts = [];
  p.yes = true;
  p.w.confirm = (text) => { p.dialogs.push(text); return p.yes; };
  p.w.alert = (text) => { p.alerts.push(text); };
  p.badge = (key) => entryOf(p, key).querySelector('.server-header .ssh-bundled .ssh-badge')?.textContent ?? null;
  p.button = (key) => entryOf(p, key).querySelector('.switch-bundled-button');
  p.press = async (key) => { p.button(key).click(); await flush(); await flush(); await flush(); };
  p.saves = () => p.posts.filter(x => x.url === '/admin/config').map(x => x.body);
  return p;
}
const sshServer = (command, args, more = {}) => ({ type: 'stdio', command, args, ...more });

test('switch to bundled keeps every flag exactly and drops npx/-y/spec/--', async () => {
  const pinned = '/opt/backends/ssh-mcp/2.19.0/node_modules/ssh-mcp/build/index.js';
  const forms = [
    ['npx', ['-y', 'ssh-mcp@2.19.0', '--']], ['npx.cmd', ['--yes', 'ssh-mcp@2.35.0', '--']], ['npx', ['ssh-mcp@2.0.0']],
    ['npx', ['-y', 'ssh-mcp', '--']], ['npx', ['-y', 'ssh-mcp@latest']],
    ['node', [pinned]], ['/usr/bin/node', [pinned]], ['C:\\node\\node.exe', ['C:\\b\\node_modules\\ssh-mcp\\build\\index.js']],
  ];
  for (const [command, head] of forms) {
    const label = JSON.stringify([command, ...head]);
    const env = { SSH_MCP_PASSWORD: 'x  y' };
    const other = { type: 'stdio', command: 'npx', args: ['-y', 'ssh-mcp@2.19.0', '--', '--host=192.0.2.41'] };
    const p = bundledPage({ box: sshServer(command, [...head, ...SSH_FLAGS], { env, required: false, callTimeoutMs: 5000 }), other });
    assert.equal(p.badge('box'), 'not bundled', label);
    assert.equal(p.button('box').textContent, 'Switch to bundled');
    await p.press('box');
    assert.equal(p.saves().length, 1, label);
    assert.deepEqual(p.saves()[0].mcpServers, { box: { type: 'stdio', command: 'node', args: [BUNDLED, ...SSH_FLAGS], env, required: false, callTimeoutMs: 5000 }, other }, label);
    assert.equal(p.badge('box'), null, 'no badge once bundled');
    assert.equal(p.button('box'), null);
  }
});

test('switch to bundled: arguments that lines cannot show stay exact', async () => {
  const odd = ['--host=192.0.2.40', '', '  --user=x ', 'a\nb'];
  const p = bundledPage({ box: sshServer('npx', ['-y', 'ssh-mcp@2.19.0', '--', ...odd]) });
  await p.press('box');
  assert.deepEqual(p.saves()[0].mcpServers.box.args, [BUNDLED, ...odd]);
});

test('switch to bundled: a shape it does not know gets the badge without a button', () => {
  const unknown = {
    wrapper: ['/opt/run-ssh.sh', ['ssh-mcp@2.19.0', '--host=192.0.2.40']], cmd: ['cmd', ['/c', 'npx', '-y', 'ssh-mcp@2.19.0', '--host=192.0.2.40']],
    v1: ['npx', ['-y', 'ssh-mcp@1.5.0', '--']], newer: ['npx', ['-y', 'ssh-mcp@2.36.0', '--']], v3: ['npx', ['ssh-mcp@3.0.0']], range: ['npx', ['ssh-mcp@^2.19.0']], tag: ['npx', ['ssh-mcp@next']],
    fork: ['npx', ['-y', '@someone/ssh-mcp@2.19.0']], option: ['npx', ['--registry', 'x', 'ssh-mcp@2.19.0']], pkg: ['npx', ['-p', 'ssh-mcp@2.19.0', 'ssh-mcp']], bare: ['npx', ['-y']],
    checkout: ['node', ['/src/ssh-mcp/build/index.js']], nodeflag: ['node', ['--inspect', '/x/node_modules/ssh-mcp/build/index.js']], oldpin: ['node', ['/opt/ssh-mcp/1.5.0/node_modules/ssh-mcp/build/index.js']],
  };
  const p = bundledPage(Object.fromEntries(Object.entries(unknown).map(([k, [c, a]]) => [k, sshServer(c, a)])));
  for (const key of Object.keys(unknown)) {
    assert.equal(p.badge(key), key === 'bare' ? null : 'not bundled', key);
    assert.equal(p.button(key), null, key);
  }
  assert.match(entryOf(p, 'wrapper').querySelector('.ssh-bundled .ssh-badge').title, /by hand/);
});

test('not-bundled badge: only for ssh-mcp, and only as far as the gateway says what is bundled', () => {
  const old = sshServer('npx', ['-y', 'ssh-mcp@2.19.0', '--', '--host=192.0.2.40']);
  const servers = { old, run: sshServer('/usr/bin/node', [BUNDLED, '--host=192.0.2.41']), env: sshServer('/usr/bin/env', ['node', BUNDLED]), else: sshServer('npx', ['-y', 'some-mcp']), web: { type: 'http', url: 'https://192.0.2.1/ssh-mcp/' } };
  let p = bundledPage(servers);
  assert.deepEqual(Object.keys(servers).map(k => p.badge(k)), ['not bundled', null, null, null, null]);
  p = bundledPage({ old }, { built: false });
  assert.equal(p.badge('old'), 'not bundled');
  assert.equal(p.button('old'), null, 'nothing to switch to');
  assert.match(entryOf(p, 'old').querySelector('.ssh-bundled .ssh-badge').title, /not built/);
  p = bundledPage({ old }, { entry: undefined });
  assert.equal(p.badge('old'), null, 'an older gateway');
  // Another path to a copy in backends/ssh-mcp may be a link to the bundled one.
  p = bundledPage({ link: sshServer('node', ['/srv/current/backends/ssh-mcp/build/index.js']) });
  assert.equal(p.badge('link'), 'other path');
  assert.equal(p.button('link'), null);
});

test('switch to bundled: the dialog says what changes; Cancel changes nothing', async () => {
  const p = bundledPage({
    box: sshServer('npx', ['-y', 'ssh-mcp@2.19.0', '--', '--host=192.0.2.40', '--password=hunter2', '--nope', '--group=dev']),
    any: sshServer('npx', ['-y', 'ssh-mcp', '--', '--host=192.0.2.41', '--legacy-algorithms']),
  });
  p.yes = false;
  await p.press('box');
  await p.press('any');
  const [box, any] = p.dialogs;
  assert.match(box, /^Switch "box" to the ssh-mcp bundled with this gateway \(2\.35\.0\)\?/);
  assert.match(box, /tools are pinned and may need approval again/);
  assert.match(box, /refuses more by default: the built-in SSH rules.*protected paths/);
  assert.match(box, /does not know: --password, --nope\. It will not start/);
  assert.ok(!box.includes('hunter2'), 'flag names only');
  assert.match(box, /--legacy-algorithms/);
  assert.doesNotMatch(box, /no fixed version/);
  assert.match(any, /no fixed version/);
  assert.doesNotMatch(any, /does not know|OpenSSH 5/);
  assert.deepEqual(p.saves(), []);
  assert.equal(p.w.isServerConfigDirty, false);
  assert.equal(entryOf(p, 'box').querySelector('.server-command-input').value, 'npx');
});

test('switch to bundled: the flags it knows are the ones the bundled copy reads', () => {
  const src = readFileSync(path.join(PUBLIC, '..', 'backends', 'ssh-mcp', 'src', 'cli.ts'), 'utf8');
  const list = /export const KNOWN_FLAGS = \[([\s\S]*?)\] as const;/.exec(src)[1].replace(/\/\/.*/g, '');
  const read = [...list.matchAll(/'([^']+)'/g)].map(m => m[1]);
  assert.ok(read.length > 30);
  assert.deepEqual([...page().w.BUNDLED_SSH_MCP_FLAGS].sort(), read.sort());
});

test('switch to bundled: other unsaved edits are not saved along with it', async () => {
  const p = bundledPage({ box: sshServer('npx', ['-y', 'ssh-mcp@2.19.0', '--', '--host=192.0.2.40']) });
  const name = entryOf(p, 'box').querySelector('.server-name-input');
  name.value = 'typed';
  name.dispatchEvent(new p.w.Event('input', { bubbles: true }));
  await p.press('box');
  assert.match(p.alerts[0], /unsaved changes/);
  assert.deepEqual([p.dialogs, p.saves()], [[], []]);
  assert.equal(name.value, 'typed');
});

test('switch to bundled: a refused save puts the entry back', async () => {
  const args = ['-y', 'ssh-mcp@2.19.0', '--', '--host=192.0.2.40'];
  const p = bundledPage({ box: sshServer('npx', args) }, {}, { '/admin/config': () => ({ error: 'no' }) });
  await p.press('box');
  assert.equal(p.saves().length, 1);
  assert.match(p.doc.getElementById('save-status').textContent, /Error saving: no/);
  const e = entryOf(p, 'box');
  assert.equal(e.querySelector('.server-command-input').value, 'npx');
  assert.deepEqual([...p.w.ServerArgs.read(e)], args);
  assert.equal(p.badge('box'), 'not bundled');
  assert.equal(p.w.isServerConfigDirty, false);
  assert.ok(p.button('box'), 'can be tried again');
});

test('switch to bundled: names and paths go in as text', async () => {
  for (const payload of PAYLOADS) {
    const p = bundledPage({ [payload]: sshServer('npx', ['ssh-mcp@2.19.0', '--host=' + payload]) }, { entry: '/x/' + payload + '/ssh-mcp/index.js', version: payload });
    assertNoInjection(p.doc.getElementById('server-list'));
    const q = bundledPage({ s: sshServer('npx', ['ssh-mcp', '--host=192.0.2.4']) }, { entry: '/x/' + payload });
    await q.press('s');
    assertNoInjection(q.doc.getElementById('server-list'));
    assert.equal(q.saves()[0].mcpServers.s.args[0], '/x/' + payload);
  }
});

// --- a switch saves only itself, and the page knows what is not saved ---
const NPX_SSH = (host) => sshServer('npx', ['-y', 'ssh-mcp@2.19.0', '--', `--host=${host}`]);
const OTHER = () => ({ type: 'stdio', command: 'npx', args: ['x'] });
const typeIn = (p, key, cls, value) => {
  const input = entryOf(p, key).querySelector(cls);
  input.value = value;
  input.dispatchEvent(new p.w.Event('input', { bubbles: true }));
  return input;
};
/** The next POST /admin/config is answered (echoed) only when the returned function is called. */
function holdSave(p, answer = (body) => ({ success: true, config: body })) {
  const real = p.w.fetch;
  let release;
  p.w.fetch = async (url, opts = {}) => {
    if (url !== '/admin/config' || opts.method !== 'POST') return real(url, opts);
    p.w.fetch = real;
    const body = JSON.parse(opts.body);
    p.posts.push({ url, body });
    await new Promise(r => { release = r; });
    return { ok: true, status: 200, statusText: '', headers: { get: () => 'rev-2' }, json: async () => answer(body) };
  };
  return async () => { release(); await flush(); await flush(); await flush(); };
}

test('switch to bundled: an unticked Active box elsewhere counts as an unsaved edit', async () => {
  const p = bundledPage({ box: NPX_SSH('192.0.2.1'), other: OTHER() });
  const active = entryOf(p, 'other').querySelector('.server-active-input');
  active.click();
  assert.equal(p.w.isServerConfigDirty, true);
  await p.press('box');
  assert.match(p.alerts[0], /unsaved changes/);
  assert.deepEqual([p.dialogs, p.saves()], [[], []]);
  assert.equal(active.checked, false, 'the edit stays');
});

test('switch to bundled: the POST is the confirmed config with only this command and args changed', async () => {
  const servers = { box: { ...NPX_SSH('192.0.2.1'), probe: false }, other: OTHER(), odd: { type: 'weird', x: 1 } };
  const p = bundledPage(servers);
  p.w.currentServerConfig.proxy = { a: 1 };
  // Whatever the form shows, even when nothing marked the page as changed.
  entryOf(p, 'other').querySelector('.server-active-input').checked = false;
  entryOf(p, 'box').querySelector('.server-name-input').value = 'unseen';
  await p.press('box');
  assert.deepEqual(p.saves(), [{ proxy: { a: 1 }, mcpServers: { ...servers, box: { type: 'stdio', command: 'node', args: [BUNDLED, '--host=192.0.2.1'], probe: false } } }]);
});

test('switch to bundled: text typed elsewhere while it saves is still there and still unsaved', async () => {
  const p = bundledPage({ a: NPX_SSH('192.0.2.1'), b: NPX_SSH('192.0.2.2'), c: OTHER() });
  const release = holdSave(p);
  await p.press('a');
  typeIn(p, 'c', '.server-command-input', 'typed');
  await release();
  assert.equal(p.saves()[0].mcpServers.c.command, 'npx');
  assert.equal(entryOf(p, 'c').querySelector('.server-command-input').value, 'typed');
  assert.equal(p.w.isServerConfigDirty, true);
  assert.equal(entryOf(p, 'a').querySelector('.server-command-input').value, 'node', 'the switched server shows what is saved');
  assert.equal(p.badge('a'), null);
  await p.press('b');
  assert.match(p.alerts[0], /unsaved changes/);
  p.doc.getElementById('save-config-button').click();
  await flush(); await flush();
  assert.deepEqual(Object.values(p.saves()[1].mcpServers).map(s => s.command), ['node', 'npx', 'typed']);
  assert.equal(p.w.isServerConfigDirty, false);
});

test('switch to bundled: a refused save keeps what was typed elsewhere meanwhile, and its mark', async () => {
  const p = bundledPage({ a: NPX_SSH('192.0.2.1'), c: OTHER() });
  const release = holdSave(p, () => ({ error: 'no' }));
  await p.press('a');
  typeIn(p, 'c', '.server-command-input', 'typed');
  await release();
  assert.equal(entryOf(p, 'c').querySelector('.server-command-input').value, 'typed');
  assert.equal(p.w.isServerConfigDirty, true);
  assert.equal(entryOf(p, 'a').querySelector('.server-command-input').value, 'npx');
  assert.equal(entryOf(p, 'a').hasAttribute('inert'), false);
});

test('switch to bundled: a double click saves once', async () => {
  const p = bundledPage({ a: NPX_SSH('192.0.2.1') });
  const b = p.button('a');
  b.click(); b.click();
  await flush(); await flush(); await flush();
  assert.deepEqual([p.saves().length, p.dialogs.length], [1, 1]);
});

test('Save: edits made while it runs stay on the page and stay unsaved, renames and deletions included', async () => {
  const p = bundledPage({ a: OTHER(), b: OTHER(), c: OTHER(), d: OTHER() });
  typeIn(p, 'b', '.server-key-input', 'b2');
  const release = holdSave(p);
  p.doc.getElementById('save-config-button').click();
  await flush();
  typeIn(p, 'a', '.server-command-input', 'typed');
  typeIn(p, 'b', '.server-name-input', 'late');
  entryOf(p, 'c').querySelector('.server-header .delete-button').click();
  entryOf(p, 'd').querySelector('.add-env-var-button').click();
  await release();
  assert.equal(p.w.isServerConfigDirty, true);
  assert.equal(entryOf(p, 'a').querySelector('.server-command-input').value, 'typed');
  assert.equal(entryOf(p, 'c'), null);
  assert.equal(entryOf(p, 'd').querySelectorAll('.env-var-row').length, 1);
  p.doc.getElementById('save-config-button').click();
  await flush(); await flush();
  const servers = p.saves()[1].mcpServers;
  assert.deepEqual(Object.keys(servers), ['a', 'b2', 'd']);
  assert.equal(servers.a.command, 'typed');
  assert.equal(servers.b2.name, 'late');
  assert.equal('_originalKey' in servers.b2, false, 'the rename is saved already');
  assert.equal(p.w.isServerConfigDirty, false);
});

test('Save: a blank added to an environment value while it runs is kept', async () => {
  const p = bundledPage({ a: { ...OTHER(), env: { TOKEN: 'example-value' } } });
  const release = holdSave(p, (body) => {
    const config = structuredClone(body);
    config.mcpServers.a.env.TOKEN = '********';
    return { success: true, config };
  });
  p.doc.getElementById('save-config-button').click();
  await flush();
  typeIn(p, 'a', '.env-value-input', 'example-value ');
  await release();
  assert.equal(entryOf(p, 'a').querySelector('.env-value-input').value, 'example-value ');
  assert.equal(p.w.isServerConfigDirty, true);
});

test('not-bundled badge: follows the rule of the gateway (isBundledSshMcp)', () => {
  const shapes = {
    plain: ['node', [BUNDLED], null], options: ['node', ['--import', '/x.mjs', '--inspect', BUNDLED], null], dashes: ['node', ['--', BUNDLED], null], env: ['/usr/bin/env', ['node', BUNDLED], null],
    wrapper: ['node', ['/w.js', BUNDLED], 'not bundled'], split: ['/usr/bin/env', ['-S', 'node', BUNDLED], 'not bundled'], upper: ['NODE', [BUNDLED], 'not bundled'], exe: ['node.exe', [BUNDLED], 'not bundled'],
    value: ['node', ['-r', BUNDLED, '/w.js'], 'not bundled'], later: ['node', ['/w.js', '/srv/backends/ssh-mcp/build/index.js'], 'not bundled'],
  };
  const p = bundledPage(Object.fromEntries(Object.entries(shapes).map(([k, [c, a]]) => [k, sshServer(c, a)])));
  for (const [key, [, , badge]] of Object.entries(shapes)) assert.equal(p.badge(key), badge, key);
  const win = 'C:\\gw\\backends\\ssh-mcp\\build\\index.js';
  const q = bundledPage({ w: sshServer('C:\\Program Files\\nodejs\\Node.EXE', ['c:/gw/Backends/ssh-mcp/build/index.js', '--host=192.0.2.1']) }, { entry: win });
  assert.equal(q.badge('w'), null, 'Windows paths ignore case and slashes');
});

test('a broken tool_policy.json: the banner says which version is in force, and the editor gets the raw text', async () => {
  const BROKEN = '{ "users": { "alice": ';
  const answer = (using) => ({ exists: true, policy: null, text: BROKEN, state: { ok: false, error: 'Unexpected end of JSON input', since: '2027-01-01T00:00:00.000Z', using } });
  let current = answer('last-good');
  const { w, doc, posts } = page({ '/admin/tool-policy': () => current });
  doc.body.insertAdjacentHTML('afterbegin', `
    <div id="policy-banner" hidden><span id="policy-banner-text"></span><code id="policy-banner-error"></code></div>
    <textarea id="tool-policy-editor"></textarea><button id="save-tool-policy-button">Save</button><p id="tool-policy-status"></p>`);
  await w.loadToolPolicy();
  const banner = doc.getElementById('policy-banner');
  assert.equal(banner.hidden, false);
  assert.equal(doc.getElementById('policy-banner-text').textContent,
    'The access rules file has a mistake, so the gateway is still using the previous version. Your last edit is not in force.');
  assert.equal(doc.getElementById('policy-banner-error').textContent, 'Unexpected end of JSON input');
  assert.equal(doc.getElementById('tool-policy-editor').value, BROKEN, 'the raw text, to repair');
  assert.equal(doc.getElementById('save-tool-policy-button').disabled, false);

  // Save refuses until the text is valid, then sends it.
  await w.saveToolPolicy();
  assert.equal(posts.length, 0);
  assert.match(doc.getElementById('tool-policy-status').textContent, /Not valid JSON/);
  doc.getElementById('tool-policy-editor').value = '{ "users": { "alice": { "allow": ["*"] } } }';
  current = { exists: true, policy: { users: { alice: { allow: ['*'] } } }, state: { ok: true } };
  await w.saveToolPolicy();
  assert.deepEqual(posts.map(p => p.url), ['/admin/tool-policy']);

  current = answer('nothing');
  await w.loadPolicyBanner();
  assert.equal(doc.getElementById('policy-banner-text').textContent,
    'The access rules file has a mistake and there is no earlier version to use, so all tools are blocked.');
  current = { exists: true, policy: {}, state: { ok: true } };
  await w.loadPolicyBanner();
  assert.equal(banner.hidden, true);
  // The error is shown as text, never as markup.
  current = { ...answer('last-good'), state: { ...answer('last-good').state, error: '<img src=x onerror="window.__pwned=1">' } };
  await w.loadPolicyBanner();
  assertNoInjection(doc.body);
});

test('the Users tab shows the warning a delete or a create comes back with', async () => {
  const WARN = 'The account was deleted, but its exemptions could not be removed.';
  const MADE = "'alice' still has exemptions in tool_policy.json: people.alice.";
  const { w, doc } = page({
    '/admin/users': () => ({ users: [{ username: 'alice', token: 't', createdAt: '2026-01-01T00:00:00.000Z' }] }),
  });
  const alerts = [];
  w.alert = (m) => alerts.push(m);
  w.confirm = () => true;
  doc.body.insertAdjacentHTML('beforeend', `
    <form id="add-user-form"><input id="new-username" value="alice"></form><p id="add-user-status"></p>`);
  const real = w.fetch;
  w.fetch = async (url, opts = {}) => {
    if (opts.method === 'DELETE') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ success: true, warning: WARN }) };
    if (opts.method === 'POST' && url === '/admin/users') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ success: true, user: { username: 'alice' }, warning: MADE }) };
    return real(url, opts);
  };
  await w.loadUserList();
  doc.querySelector('.delete-button').click();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(alerts, [WARN]);
  w.initializeUsersSection();
  doc.getElementById('add-user-form').dispatchEvent(new w.Event('submit', { cancelable: true }));
  await new Promise(r => setTimeout(r, 20));
  const status = doc.getElementById('add-user-status');
  assert.match(status.textContent, /created/);
  assert.ok(status.textContent.includes(MADE));
  assert.equal(status.style.color, 'red');
});
