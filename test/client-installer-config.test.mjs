// The Windows client installer (installer-base/install.ps1) must change the config
// that the installed Claude Desktop reads, wherever that version keeps it.
// Runs the real script under Windows PowerShell with APPDATA and LOCALAPPDATA
// pointed at a temporary folder, so the live Claude config is never touched.
//
// Run from the repo root:  node --test test/client-installer-config.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'installer-base', 'install.ps1');
const skip = process.platform === 'win32' ? false : 'needs Windows PowerShell';
const CFG = 'claude_desktop_config.json';
const ROAMING = 'Roaming/Claude';
const MOVED = 'Local/Claude-Data/claude_pzs8sxrjxfjjc';
const PACKAGE = 'Local/Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude';
const URL_ = 'http://gateway.example:3663/mcp?key=tok';

/** dirs: { relativeFolder: config text, or null for a folder without a config } */
function setup(t, dirs) {
  const root = mkdtempSync(path.join(tmpdir(), 'client-installer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (rel, text) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  };
  put('bundle/node/node.exe', 'x');
  put('bundle/mcp-remote/node_modules/mcp-remote/dist/proxy.js', 'x');
  put('bundle/params.json', JSON.stringify({ url: URL_, serverName: 'gw', username: 'u' }));
  copyFileSync(SCRIPT, path.join(root, 'bundle', 'install.ps1'));
  for (const d of ['Roaming', 'Local', ...Object.keys(dirs)]) mkdirSync(path.join(root, d), { recursive: true });
  for (const [d, text] of Object.entries(dirs)) if (text !== null) put(`${d}/${CFG}`, text);
  return {
    run: () => spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'bundle', 'install.ps1')], {
      input: '\n\n', encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, APPDATA: path.join(root, 'Roaming'), LOCALAPPDATA: path.join(root, 'Local') },
    }),
    has: rel => existsSync(path.join(root, rel, CFG)),
    text: rel => readFileSync(path.join(root, rel, CFG), 'utf8'),
    json: rel => JSON.parse(readFileSync(path.join(root, rel, CFG), 'utf8')),
    backups: rel => readdirSync(path.join(root, rel)).filter(f => f.endsWith('.bak')).map(f => readFileSync(path.join(root, rel, f), 'utf8')),
  };
}
const ok = r => { assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout; };

test('no Claude folder yet: creates the config in %APPDATA%\\Claude', { skip }, t => {
  const s = setup(t, {});
  ok(s.run());
  assert.equal(s.json(ROAMING).mcpServers.gw.args[1], URL_);
});

test('moved Store profile: writes there, names the file, leaves the emptied old folder alone', { skip }, t => {
  const s = setup(t, { [MOVED]: '{"a":1}', [ROAMING]: null });
  const out = ok(s.run());
  assert.equal(s.json(MOVED).mcpServers.gw.args[1], URL_);
  assert.equal(s.json(MOVED).a, 1);
  assert.ok(out.replace(/\s+/g, '').includes(`claude_pzs8sxrjxfjjc\\${CFG}`), out);
  assert.equal(s.has(ROAMING), false);
});

test('Store profile inside the package folder: writes there', { skip }, t => {
  const s = setup(t, { [PACKAGE]: '{}' });
  ok(s.run());
  assert.ok(s.json(PACKAGE).mcpServers.gw);
  assert.equal(s.has(ROAMING), false);
});

test('several configs: updates each and keeps the content of each', { skip }, t => {
  const s = setup(t, { [MOVED]: '{"which":"new"}', [ROAMING]: '{"which":"old","mcpServers":{"other":{"command":"c","args":["one"]}}}' });
  ok(s.run());
  assert.equal(s.json(MOVED).which, 'new');
  assert.ok(s.json(MOVED).mcpServers.gw);
  assert.equal(s.json(ROAMING).which, 'old');
  assert.ok(s.json(ROAMING).mcpServers.gw);
  assert.deepEqual(s.json(ROAMING).mcpServers.other, { command: 'c', args: ['one'] });
});

test('normal version installed next to the Store one: its folder gets a config too', { skip }, t => {
  const s = setup(t, { [MOVED]: '{}', [ROAMING]: null, 'Local/AnthropicClaude': null });
  ok(s.run());
  assert.ok(s.json(MOVED).mcpServers.gw);
  assert.ok(s.json(ROAMING).mcpServers.gw);
});

test('unfinished copies and other apps in Claude-Data are ignored', { skip }, t => {
  const other = ['Local/Claude-Data/~copying.claude_pzs8sxrjxfjjc', 'Local/Claude-Data/claudenestbeta_pzs8sxrjxfjjc'];
  const s = setup(t, { [other[0]]: '{}', [other[1]]: '{}', [ROAMING]: '{}' });
  ok(s.run());
  for (const d of other) assert.equal(s.text(d), '{}');
  assert.ok(s.json(ROAMING).mcpServers.gw);
});

test('non-ASCII text survives, and a second run keeps the first backup', { skip }, t => {
  const original = '{"name":"Zo\u00eb \u65e5\u672c"}';
  const s = setup(t, { [ROAMING]: original });
  ok(s.run());
  ok(s.run());
  assert.equal(s.json(ROAMING).name, 'Zo\u00eb \u65e5\u672c');
  assert.equal(s.backups(ROAMING).length, 2);
  assert.ok(s.backups(ROAMING).includes(original));
});

test('one unreadable config: fails and changes none of them', { skip }, t => {
  const s = setup(t, { [MOVED]: '{"a":1}', [ROAMING]: '{broken' });
  const r = s.run();
  assert.equal(r.status, 1, r.stdout);
  assert.ok(r.stdout.replace(/\s+/g, '').includes(`Roaming\\Claude\\${CFG}`), r.stdout);
  assert.equal(s.text(MOVED), '{"a":1}');
  assert.equal(s.text(ROAMING), '{broken');
});
