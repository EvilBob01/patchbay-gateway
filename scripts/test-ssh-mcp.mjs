#!/usr/bin/env node
// Runs the bundled ssh-mcp's own test suite (backends/ssh-mcp) and compares the
// failures with the known-failure baseline for this platform.
//
//   node scripts/test-ssh-mcp.mjs [--write-baseline]
//
// Failures are environmental on some machines (Windows ACL checks, localhost
// sockets). backends/ssh-mcp/test-baseline.<platform>.txt lists the failing test
// ids ("<file> > <full name>", one per line, # comments allowed). A failure not
// in the baseline fails the run; a baseline entry that now passes is only
// reported, so the file can shrink. --write-baseline rewrites the ids from the
// current failures and keeps the file's leading # comment lines.
//
// vitest 5 needs Node 20.19 or later. It runs under $PATCHBAY_SSH_MCP_TEST_NODE
// when set, else the node running this script; the install and build also use the former
// (see --node in build-ssh-mcp.mjs).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'backends', 'ssh-mcp');
const baselineFile = path.join(DIR, `test-baseline.${process.platform}.txt`);
const writeBaseline = process.argv.includes('--write-baseline');
const nodeBin = process.env.PATCHBAY_SSH_MCP_TEST_NODE || process.execPath;

// Upstream test files that cannot pass in the vendored copy because they read
// upstream files this copy omits (see UPSTREAM.md), so they fail on every OS.
// Excluded here instead of baselined; the baseline holds environmental failures only.
const EXCLUDE = [
  'test/unit/sync-lockfile-version.test.ts', // runs scripts/sync-lockfile-version.mjs
  'test/unit/sync-server-json.test.ts',      // runs scripts/sync-server-json.mjs, reads server.json
  'test/e2e/packaging.e2e.test.ts',          // reads the Dockerfile
  'test/unit/e2e-coverage.test.ts',          // runs scripts/e2e-coverage.mjs
];

const ver = spawnSync(nodeBin, ['--version'], { encoding: 'utf8' });
const m = /^v(\d+)\.(\d+)/.exec((ver.stdout || '').trim());
if (!m) {
  console.error(`test-ssh-mcp: cannot run "${nodeBin}" to get its version (${ver.error ? ver.error.message : 'no output'})`);
  process.exit(2);
}
if (+m[1] < 20 || (+m[1] === 20 && +m[2] < 19)) {
  console.error(`test-ssh-mcp: ssh-mcp's test suite needs Node 20.19 or later, but ${nodeBin} is ${ver.stdout.trim()}. Set PATCHBAY_SSH_MCP_TEST_NODE to a newer node.`);
  process.exit(2);
}

const build = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-ssh-mcp.mjs'), '--keep-dev', '--node', nodeBin], { stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status || 1);

const tmp = mkdtempSync(path.join(tmpdir(), 'pb-ssh-mcp-test-'));
const outFile = path.join(tmp, 'results.json');
let report;
try {
  const r = spawnSync(nodeBin, [path.join('node_modules', 'vitest', 'vitest.mjs'), '--run', '--reporter=json', `--outputFile=${outFile}`, ...EXCLUDE.flatMap(f => ['--exclude', f])], {
    cwd: DIR, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, SSH_MCP_DISABLE_MAIN: '1' },
  });
  if (!existsSync(outFile)) {
    console.error(`test-ssh-mcp: vitest produced no results (exit ${r.status}${r.error ? `, ${r.error.message}` : ''})`);
    process.exit(1);
  }
  report = JSON.parse(readFileSync(outFile, 'utf8'));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

let passed = 0, skipped = 0;
const failed = new Set();
for (const file of report.testResults) {
  const rel = path.relative(DIR, file.name).split(path.sep).join('/');
  for (const t of file.assertionResults) {
    if (t.status === 'passed') passed++;
    else if (t.status === 'failed') failed.add(`${rel} > ${t.fullName}`);
    else skipped++;
  }
  // A file that failed to load has no failed tests of its own.
  if (file.status === 'failed' && !file.assertionResults.some(t => t.status === 'failed')) failed.add(`${rel} > (file failed to run)`);
}
console.log(`ssh-mcp tests: ${passed} passed, ${failed.size} failed, ${skipped} skipped`);

if (writeBaseline) {
  const header = existsSync(baselineFile)
    ? readFileSync(baselineFile, 'utf8').split(/\r?\n/).filter(l => l.startsWith('#'))
    : [];
  writeFileSync(baselineFile, [...header, ...[...failed].sort()].join('\n') + '\n');
  console.log(`test-ssh-mcp: wrote ${failed.size} ids to ${path.relative(ROOT, baselineFile)}`);
  process.exit(0);
}

const baseline = new Set(existsSync(baselineFile)
  ? readFileSync(baselineFile, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))
  : []);
const fresh = [...failed].filter(id => !baseline.has(id)).sort();
const fixed = [...baseline].filter(id => !failed.has(id)).sort();
if (fixed.length) {
  console.log(`test-ssh-mcp: ${fixed.length} baseline entries no longer fail (the baseline can shrink):`);
  for (const id of fixed) console.log(`  ${id}`);
}
if (fresh.length) {
  console.error(`test-ssh-mcp: ${fresh.length} failures are not in ${path.relative(ROOT, baselineFile)}:`);
  for (const id of fresh) console.error(`  ${id}`);
  process.exit(1);
}
console.log(`test-ssh-mcp: ok (${failed.size} known failures in the baseline)`);
