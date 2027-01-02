// backends/ssh-mcp/UPSTREAM-FILES.sha256 is the record of what upstream shipped;
// the guard trusts it to skip files. It must never change after the verbatim
// import, or a patched vendored file could be re-certified. Its own hash is pinned
// below, so this test needs no git history (a shallow clone or an export works).
//
// Every vendored file must still match its manifest hash unless UPSTREAM.md's
// "Patched files" section lists it; every file listed there must really differ.
//
// Run from the repo root:  node --test test/vendored-manifest.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = path.join(ROOT, 'backends', 'ssh-mcp');
const MANIFEST = path.join(VENDOR, 'UPSTREAM-FILES.sha256');
const UPSTREAM_MD = path.join(VENDOR, 'UPSTREAM.md');

// sha256 of UPSTREAM-FILES.sha256 as committed in the verbatim import of v2.35.0.
// .gitattributes marks backends/ssh-mcp/** -text, so the checkout is byte-exact.
const MANIFEST_SHA256 = '78ec62534c62f70f80d915657d8986e10fe5368287818a8c440fc49bea99b538';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** `<sha256>  <path>` lines -> Map(path -> sha256). */
function readManifest() {
  const entries = new Map();
  for (const line of readFileSync(MANIFEST, 'utf8').split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    assert.ok(m, `malformed manifest line: ${JSON.stringify(line)}`);
    entries.set(m[2], m[1]);
  }
  return entries;
}

/** The "## Patched files" table of UPSTREAM.md -> Map(path -> commit subjects). */
function readPatchedFiles() {
  const text = readFileSync(UPSTREAM_MD, 'utf8').replace(/\r\n/g, '\n');
  const start = text.indexOf('\n## Patched files\n');
  assert.ok(start !== -1, 'UPSTREAM.md has no "## Patched files" section');
  const rest = text.slice(start + 1);
  const next = rest.indexOf('\n## ', 1);
  const section = next === -1 ? rest : rest.slice(0, next);
  const patched = new Map();
  for (const line of section.split('\n')) {
    const m = /^\| `([^`]+)` \| (.+?) \|\s*$/.exec(line);
    if (!m) continue;
    assert.ok(!patched.has(m[1]), `"Patched files" lists ${m[1]} twice`);
    patched.set(m[1], m[2]);
  }
  return patched;
}

test('UPSTREAM-FILES.sha256 is byte-equal to the verbatim import (pinned hash)', () => {
  assert.equal(sha256(readFileSync(MANIFEST)), MANIFEST_SHA256, 'UPSTREAM-FILES.sha256 changed since the verbatim import');
});

test('every vendored file matches its manifest hash unless UPSTREAM.md lists it as patched', () => {
  const manifest = readManifest();
  const patched = readPatchedFiles();
  assert.ok(manifest.size > 0);
  const drifted = [];
  for (const [rel, expected] of manifest) {
    const file = path.join(VENDOR, rel);
    assert.ok(existsSync(file), `vendored file ${rel} is missing`);
    if (patched.has(rel)) continue;
    if (sha256(readFileSync(file)) !== expected) drifted.push(rel);
  }
  assert.deepEqual(drifted, [], 'changed vendored files not listed under "Patched files" in UPSTREAM.md');
});

test('every file listed as patched is vendored, exists and really differs from upstream', () => {
  const manifest = readManifest();
  const patched = readPatchedFiles();
  assert.ok(patched.size > 0, '"Patched files" table is empty or unparsed');
  for (const [rel, subjects] of patched) {
    assert.ok(manifest.has(rel), `${rel} is listed as patched but is not in UPSTREAM-FILES.sha256`);
    assert.ok(subjects.trim() !== '', `${rel} names no Patchbay commit`);
    const file = path.join(VENDOR, rel);
    assert.ok(existsSync(file), `${rel} is listed as patched but missing`);
    assert.notEqual(sha256(readFileSync(file)), manifest.get(rel), `${rel} is listed as patched but matches upstream`);
  }
});

test('vendored files keep upstream\'s LF line endings, so a patch diffs as its real lines', () => {
  // backends/ssh-mcp is `-text` in .gitattributes: git never fixes a CRLF written
  // on Windows, and one would turn a ten-line patch into a whole-file change.
  const withCr = [...readManifest().keys(), 'UPSTREAM.md']
    .filter(rel => existsSync(path.join(VENDOR, rel)))
    .filter(rel => readFileSync(path.join(VENDOR, rel)).includes(0x0d));
  assert.deepEqual(withCr, []);
});
