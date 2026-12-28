#!/usr/bin/env node
// Builds the bundled ssh-mcp (backends/ssh-mcp) so build/index.js exists.
//
//   node scripts/build-ssh-mcp.mjs [--force] [--keep-dev] [--node <path-to-node>]
//
//   npm ci --ignore-scripts, then npm run build, then npm prune --omit=dev
//   (--keep-dev leaves the dev dependencies for the test run).
//
// Skipped when build/index.js is newer than every src/** file, package-lock.json
// matches the stamp the last build left in build/.lock-sha256, and (with
// --keep-dev) the dev dependencies are installed. --force always rebuilds.
//
// --node puts that node (and the npm beside it) first on PATH for the install.
// The test run needs it: vitest's native binding is an optional dependency
// that npm silently skips when the npm in use runs on a Node older than the
// binding requires, even if the tests themselves will run on a newer one.
//
// This runs inside a parent npm lifecycle (`prepare` during the gateway's own
// `npm ci`), where npm exports settings such as omit=dev and ignore-scripts for
// that install. They must not leak into this separate install, so they are
// removed from the child's environment and the flags are passed explicitly.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'backends', 'ssh-mcp');
const force = process.argv.includes('--force');
const keepDev = process.argv.includes('--keep-dev');
const nodeAt = process.argv.indexOf('--node');
const nodeBin = nodeAt > 0 ? process.argv[nodeAt + 1] : '';

const entry = path.join(DIR, 'build', 'index.js');
const stamp = path.join(DIR, 'build', '.lock-sha256');
const lockSha = createHash('sha256').update(readFileSync(path.join(DIR, 'package-lock.json'))).digest('hex');

function newestMtime(dir) {
  let newest = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    newest = Math.max(newest, e.isDirectory() ? newestMtime(p) : statSync(p).mtimeMs);
  }
  return newest;
}

function upToDate() {
  if (force || !existsSync(entry) || !existsSync(stamp)) return false;
  if (readFileSync(stamp, 'utf8').trim() !== lockSha) return false;
  if (keepDev && !existsSync(path.join(DIR, 'node_modules', 'vitest'))) return false;
  return statSync(entry).mtimeMs > newestMtime(path.join(DIR, 'src'));
}

if (upToDate()) {
  console.log('ssh-mcp: build is up to date (use --force to rebuild)');
  process.exit(0);
}

const env = {};
for (const [k, v] of Object.entries(process.env)) {
  if (/^npm_config_(omit|production|ignore_scripts|global)$/i.test(k)) continue;
  env[k] = v;
}

if (nodeBin) {
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
  env[key] = path.dirname(path.resolve(nodeBin)) + path.delimiter + (env[key] || '');
}

function step(name, args) {
  console.log(`ssh-mcp: ${name}`);
  // npm is npm.cmd on Windows, which needs a shell to be spawned.
  const r = spawnSync('npm', args, { cwd: DIR, env, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error(`ssh-mcp: step "${name}" failed (${r.error ? r.error.message : `exit ${r.status}`})`);
    process.exit(r.status || 1);
  }
}

// Gone until this build is complete: tsc writes its output even when it fails, and
// that would look up to date the next time.
rmSync(stamp, { force: true });
// --include=dev: the compiler is a dev dependency, and NODE_ENV=production would otherwise drop it.
step('npm ci', ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund']);
step('npm run build', ['run', 'build']);
// --no-save: an older npm would rewrite the vendored package-lock.json.
if (!keepDev) step('npm prune', ['prune', '--omit=dev', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund']);
writeFileSync(stamp, lockSha + '\n');
console.log('ssh-mcp: built backends/ssh-mcp/build/index.js');
