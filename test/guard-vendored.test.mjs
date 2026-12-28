// scripts/guard.mjs: the identifier scan skips a vendored ssh-mcp file only
// while its content still matches backends/ssh-mcp/UPSTREAM-FILES.sha256;
// gitleaks always scans it. Runs the guard in a throwaway git repo with a
// stand-in for gitleaks (and, at the end, the real one).
//
// Run from the repo root:  node --test test/guard-vendored.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD = path.join(ROOT, 'scripts', 'guard.mjs');
const VENDORED = 'backends/ssh-mcp/x.ts';
const BODY = 'export const host = "10.1.2.3";\n'; // guard:allow (fixture)
const sha = (s) => createHash('sha256').update(s).digest('hex');

// The guard runs `$GITLEAKS version` and `$GITLEAKS dir <path> ...`. With
// GITLEAKS set to node itself and the guard run from the repo root, those run
// the (gitignored) scripts `version` and `dir` there. `dir` records every
// file it is asked to scan.
function fixture(t, { content = BODY, manifestSha = sha(BODY) } = {}) {
  const repo = mkdtempSync(path.join(tmpdir(), 'pb-guard-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  mkdirSync(path.join(repo, 'backends', 'ssh-mcp'), { recursive: true });
  writeFileSync(path.join(repo, '.gitignore'), '/version\n/dir\n/denylist\n/scanned.log\n');
  writeFileSync(path.join(repo, VENDORED), content);
  writeFileSync(path.join(repo, 'backends', 'ssh-mcp', 'UPSTREAM-FILES.sha256'), `${manifestSha}  x.ts\n`);
  writeFileSync(path.join(repo, 'version'), '');
  writeFileSync(path.join(repo, 'dir'), `
const fs = require('node:fs'), path = require('node:path');
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const root = process.argv[2];
fs.writeFileSync(process.env.PB_STUB_LOG, walk(root).map(f => path.relative(root, f).split(path.sep).join('/')).join('\\n'));
`);
  const log = path.join(repo, 'scanned.log'); // gitignored
  const empty = path.join(repo, 'denylist');
  writeFileSync(empty, '');
  const run = () => {
    const r = spawnSync(process.execPath, [GUARD], {
      cwd: repo, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, GITLEAKS: process.execPath, PB_STUB_LOG: log, PATCHBAY_DENYLIST: empty },
    });
    return { status: r.status, out: r.stdout + r.stderr, scanned: () => readFileSync(log, 'utf8').split('\n') };
  };
  return { run };
}

test('identifier scan skips a vendored file whose sha matches UPSTREAM-FILES.sha256', (t) => {
  const r = fixture(t).run();
  assert.equal(r.status, 0, r.out);
});

test('identifier scan still flags a vendored file once it is modified', (t) => {
  const r = fixture(t, { content: BODY.replace('1.2.3', '1.2.4'), manifestSha: sha(BODY) }).run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /backends\/ssh-mcp\/x\.ts:1: private IPv4 10\/8/);
});

test('gitleaks still runs on vendored files', (t) => {
  const r = fixture(t).run();
  assert.equal(r.status, 0, r.out);
  assert.ok(r.scanned().includes(VENDORED), `scanned: ${r.scanned().join(', ')}`);
});

// The synthetic secrets in ssh-mcp's redactor test are exempt only while that
// file is unmodified. Uses the real gitleaks and the repo's .gitleaksignore.
const REDACTOR = 'backends/ssh-mcp/test/unit/guard/redactor.test.ts';
const realGitleaks = process.env.GITLEAKS || 'gitleaks';
const haveGitleaks = spawnSync(realGitleaks, ['version'], { stdio: 'ignore' }).status === 0;

function redactorRun(t, edit) {
  const repo = mkdtempSync(path.join(tmpdir(), 'pb-guard-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const original = readFileSync(path.join(ROOT, REDACTOR));
  mkdirSync(path.dirname(path.join(repo, REDACTOR)), { recursive: true });
  writeFileSync(path.join(repo, REDACTOR), edit ? Buffer.concat([original, Buffer.from('// patched\n')]) : original);
  writeFileSync(path.join(repo, 'backends', 'ssh-mcp', 'UPSTREAM-FILES.sha256'), `${createHash('sha256').update(original).digest('hex')}  test/unit/guard/redactor.test.ts\n`);
  writeFileSync(path.join(repo, '.gitleaksignore'), readFileSync(path.join(ROOT, '.gitleaksignore')));
  const empty = path.join(repo, 'denylist');
  writeFileSync(empty, '');
  const r = spawnSync(process.execPath, [GUARD], { cwd: repo, encoding: 'utf8', timeout: 60000, env: { ...process.env, GITLEAKS: realGitleaks, PATCHBAY_DENYLIST: empty } });
  return { status: r.status, out: r.stdout + r.stderr };
}

test('gitleaks exempts the known synthetic secrets in the unmodified redactor test', { skip: !haveGitleaks && 'gitleaks not installed' }, (t) => {
  const r = redactorRun(t, false);
  assert.equal(r.status, 0, r.out);
});

test('gitleaks scans the redactor test in full once it is modified', { skip: !haveGitleaks && 'gitleaks not installed' }, (t) => {
  const r = redactorRun(t, true);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /gitleaks reported findings/);
});
