// The bundled ssh-mcp (backends/ssh-mcp) is built by `npm run build`
// (scripts/build-ssh-mcp.mjs). Run after a build, from the repo root:
//   node --test test/bundled-ssh-mcp-build.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const BUILD = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'backends', 'ssh-mcp', 'build');

// ssh-mcp's entry has no --version flag (running it starts a server on stdio),
// so check the built entry exists and the built version module reports 2.35.0.
test('bundled entry exists after build and reports its version', async () => {
  assert.ok(existsSync(path.join(BUILD, 'index.js')), 'backends/ssh-mcp/build/index.js is missing: run npm run build');
  const { SERVER_VERSION } = await import(pathToFileURL(path.join(BUILD, 'version.js')).href);
  assert.match(SERVER_VERSION, /^2\.35\.0$/);
});

// A copy of the script beside a package whose build writes its output and then
// fails, as tsc does with a type error.
test('a failed rebuild does not count as up to date the next time', { timeout: 120_000 }, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'ssh-mcp-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'backends', 'ssh-mcp');
  mkdirSync(path.join(root, 'scripts'));
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  copyFileSync(path.join(BUILD, '..', '..', '..', 'scripts', 'build-ssh-mcp.mjs'), path.join(root, 'scripts', 'build-ssh-mcp.mjs'));
  const pkg = { name: 'fake', version: '1.0.0' };
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, scripts: { build: 'node build.cjs' } }));
  writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, requires: true, packages: { '': pkg } }, null, 2) + '\n'); // as npm writes it
  writeFileSync(path.join(dir, 'build.cjs'), `const fs = require('fs'); fs.mkdirSync('build', { recursive: true });
    fs.writeFileSync('build/index.js', ''); process.exit(fs.existsSync('broken') ? 2 : 0);`);
  const source = path.join(dir, 'src', 'a.ts');
  const touch = (ago) => { writeFileSync(source, ''); const at = new Date(Date.now() - ago); utimesSync(source, at, at); };
  const run = () => spawnSync(process.execPath, [path.join(root, 'scripts', 'build-ssh-mcp.mjs')], { encoding: 'utf8' });

  touch(60_000);
  let r = run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(run().stdout, /build is up to date/);
  writeFileSync(path.join(dir, 'broken'), '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(path.join(dir, 'build', 'index.js'), old, old);
  touch(30_000);
  assert.notEqual(run().status, 0);
  r = run();
  assert.doesNotMatch(r.stdout, /build is up to date/);
  assert.notEqual(r.status, 0);
});
