// The transfer folder per caller (src/transferFolder.ts, src/transferCall.ts):
// names, limits, the sweep, and sftp-upload-file / sftp-download-file forwarded
// to the bundled ssh-mcp with the caller's folder in front of `localPath`.
//
// Not on a Windows gateway (no folder is made there), so most of this runs on
// Linux only.  Needs the build (npm run build), then:
//   node --test test/transfer-folder.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, statSync, writeFileSync, utimesSync, rmSync, symlinkSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startGateway, fakeBackend, fakeBundled, who } from './fixtures/gateway.mjs';

const onWindows = process.platform === 'win32';
const linuxOnly = { skip: onWindows ? 'no transfer folder on a Windows gateway' : false };

const work = mkdtempSync(path.join(tmpdir(), 'transfer-folder-'));
const ROOT = path.join(work, 'state', 'transfer');
const RECORD = path.join(work, 'calls.jsonl');

// The gateway first: it sets MCP_TOOL_POLICY_PATH, which policy.js reads when it is first imported.
const gw = await startGateway({
  prefix: 'transfer-folder-',
  env: { PATCHBAY_TRANSFER_DIR: ROOT },
  servers: {
    web01: fakeBundled(['--name=web01', '--transfer', `--record=${RECORD}`]),
    // A lazy backend, so the gateway offers call_read / call_write.
    lazy01: fakeBundled(['--name=lazy01', '--transfer', `--record=${RECORD}`], { lazy: true }),
    other01: fakeBackend('other01', 'ssh-mcp', '--transfer', `--record=${RECORD}`),
  },
  policy: { default: { allow: ['*'] } },
});
test.after(async () => { await gw.stop(); rmSync(work, { recursive: true, force: true }); });

const F = await import('../build/transferFolder.js');
const C = await import('../build/transferCall.js');
const B = await import('../build/bundledSshMcp.js');

const alice = who('alice'), bob = who('bob');
const shared = { kind: 'static', username: 'static', source: 'env' };
const userStatic = who('static');

test('callerFolder: user- or static- and 16 hex digits; none for unknown and anonymous callers', () => {
  assert.match(F.callerFolder(alice), /^user-[0-9a-f]{16}$/);
  assert.match(F.callerFolder(shared), /^static-[0-9a-f]{16}$/);
  assert.notEqual(F.callerFolder(alice), F.callerFolder(bob));
  assert.notEqual(F.callerFolder(userStatic), F.callerFolder(shared));
  assert.equal(F.callerFolder({ kind: 'unknown', username: 'unknown', source: 'none' }), null);
  assert.equal(F.callerFolder({ kind: 'anonymous', username: 'anonymous', source: 'none' }), null);
});

test('callerFolder: an account made again under the same name gets a folder of its own', () => {
  const first = who('dave', { createdAt: '2026-12-01T00:00:00.000Z' });
  const again = who('dave', { createdAt: '2026-12-02T00:00:00.000Z' });
  assert.match(F.callerFolder(first), /^user-[0-9a-f]{16}$/);
  assert.notEqual(F.callerFolder(first), F.callerFolder(again));
  assert.equal(F.callerFolder(first), F.callerFolder({ ...first, collapseTools: true }), 'the same account keeps it');
});

test('names: the gateway takes and refuses the same characters as the bundled ssh-mcp', async () => {
  const { PATH_CONTROL_CHARS } = await import('../backends/ssh-mcp/build/guard/sanitizer.js');
  const refused = (name) => {
    // Without a root every name ends in an error; this one means the name itself passed.
    try { F.resolveTransferName(alice, name); return false; } catch (e) { return !/has no transfer folder/.test(e.message); }
  };
  const differ = [];
  for (let c = 0; c <= 0xffff; c++) {
    const ch = String.fromCharCode(c);
    // Not a character of a name (path separators, drive colon), or half of a pair (below).
    if ('/\\:'.includes(ch) || (c >= 0xd800 && c <= 0xdfff)) continue;
    if (refused(`a${ch}b`) !== PATH_CONTROL_CHARS.test(ch)) differ.push(`U+${c.toString(16)}`);
  }
  assert.deepEqual(differ, []);
  assert.equal(refused('a\u{1f468}\u200d\u{1f4bb}.txt'), false, 'an emoji joined with U+200D');
  // Half a pair has no UTF-8 form: two such names would be one file on disk.
  for (const half of ['a\ud800b', 'a\udc00', '\udc00\ud800']) assert.equal(refused(half), true, JSON.stringify(half));
});

test('the gateway and the bundled ssh-mcp have the same largest file', async () => {
  const { GATEWAY_MAX_FILE_BYTES } = await import('../backends/ssh-mcp/build/patchbay/transfer-root.js');
  assert.equal(GATEWAY_MAX_FILE_BYTES, F.MAX_FILE_BYTES);
});

test('resolveTransferName refuses anything but a plain name in the caller folder', () => {
  for (const bad of ['..', 'a/../../b', '/etc/passwd', 'C:\\Users\\x\\a', '\\\\srv\\a', '', 'a\u0000b', 'x'.repeat(201),
    './a', 'a//b', 'a/', ' a', 'a\u202eb', 42, undefined]) {
    assert.throws(() => F.resolveTransferName(alice, bad), F.TransferPathError, JSON.stringify(bad));
  }
  assert.throws(() => F.resolveTransferName({ kind: 'anonymous', username: 'anonymous', source: 'none' }, 'a'), F.TransferPathError);
});

test('the root is made, mode 0700, and handed to the bundled ssh-mcp', linuxOnly, () => {
  const real = F.transferRoot();
  assert.ok(real && existsSync(real));
  assert.equal(statSync(real).mode & 0o777, 0o700);
  assert.equal(B.bundledEnv('web01').PATCHBAY_SSH_TRANSFER_ROOT, real);
  assert.ok(B.BUNDLED_ENV_KEYS.includes('PATCHBAY_SSH_TRANSFER_ROOT'));
});

test('no root on Windows: the env value is empty', { skip: onWindows ? false : 'Windows only' }, () => {
  assert.equal(F.transferRoot(), null);
  assert.equal(B.bundledEnv('web01').PATCHBAY_SSH_TRANSFER_ROOT, '');
});

test('names are accepted under the caller folder; one name for two callers gives two files', linuxOnly, () => {
  const a = F.resolveTransferName(alice, 'build.tar.gz');
  assert.equal(a.relative, `${F.callerFolder(alice)}/build.tar.gz`);
  assert.equal(a.absolute, path.join(F.transferRoot(), F.callerFolder(alice), 'build.tar.gz'));
  assert.equal(F.resolveTransferName(alice, 'sub/a.bin').relative, `${F.callerFolder(alice)}/sub/a.bin`);
  assert.notEqual(F.resolveTransferName(bob, 'build.tar.gz').absolute, a.absolute);
});

test('the sweep removes old files, .part files and empty folders, and keeps newer ones', linuxOnly, async () => {
  const dir = path.join(F.transferRoot(), F.callerFolder(bob));
  mkdirSync(path.join(dir, 'old'), { recursive: true });
  mkdirSync(path.join(dir, 'empty'), { recursive: true });
  const old = path.join(dir, 'old', 'x.bin'), part = path.join(dir, 'y.part'), fresh = path.join(dir, 'z.bin');
  for (const f of [old, part, fresh]) writeFileSync(f, 'data');
  const past = (Date.now() - 25 * 3600 * 1000) / 1000;
  utimesSync(old, past, past);
  utimesSync(part, past, past);
  assert.equal(await F.sweepTransfers(), 2);
  assert.ok(!existsSync(old) && !existsSync(part) && !existsSync(path.join(dir, 'old')) && !existsSync(path.join(dir, 'empty')));
  assert.ok(existsSync(fresh));
  assert.equal(await F.sweepTransfers(Date.now() + 25 * 3600 * 1000), 1);
  assert.ok(existsSync(F.transferRoot()), 'the root stays');
});

test('assertRoom: the per-caller limit and the free disk space', linuxOnly, async () => {
  const dir = path.join(F.transferRoot(), F.callerFolder(alice));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'ten.bin'), Buffer.alloc(10));
  assert.equal(await F.usage(alice), 10);
  await F.assertRoom(alice, 0);
  await assert.rejects(F.assertRoom(alice, F.MAX_CALLER_BYTES - 9), F.TransferRoomError);
  // Far more than any test disk has free, inside the per-caller limit: refused for the disk.
  const freeRefusal = await F.assertRoom(alice, F.MAX_CALLER_BYTES - 20).then(() => null, e => e);
  if (freeRefusal) assert.match(freeRefusal.message, /disk space/);
  await assert.rejects(F.assertRoom(alice, Number.MAX_SAFE_INTEGER / 2), F.TransferRoomError);
  rmSync(path.join(dir, 'ten.bin'));
});

test('room held by transfers still running counts against the limit, and two at once cannot take the same room', linuxOnly, async () => {
  const half = Math.floor(F.MAX_CALLER_BYTES / 2) + 1;
  const both = await Promise.allSettled([F.reserveRoom(alice, half), F.reserveRoom(alice, half)]);
  assert.deepEqual(both.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  const refused = both.find(r => r.status === 'rejected').reason;
  assert.ok(refused instanceof F.TransferRoomError);
  assert.match(refused.message, /transfers still running hold \d+ more/);
  const release = both.find(r => r.status === 'fulfilled').value;
  assert.equal(F.heldBytesForTests(alice), half);
  assert.equal(F.heldBytesForTests(bob), 0, 'one caller holds nothing of another');
  await assert.rejects(F.assertRoom(alice, half), F.TransferRoomError);
  release();
  release();
  assert.equal(F.heldBytesForTests(alice), 0);
  (await F.reserveRoom(alice, half))();
});

test('counting a folder is not upset by a file that goes away meanwhile', linuxOnly, async () => {
  const erin = who('erin');
  const folder = path.join(ROOT, F.callerFolder(erin));
  mkdirSync(folder, { recursive: true });
  for (let round = 0; round < 20; round++) {
    const files = Array.from({ length: 50 }, (_, i) => path.join(folder, `f${i}.part`));
    for (const f of files) writeFileSync(f, 'x');
    const counted = F.usage(erin);
    await Promise.all(files.map(f => unlink(f)));
    assert.ok(await counted <= 50);
  }
  rmSync(folder, { recursive: true });
});

// --- through the gateway ----------------------------------------------------

const calls = () => existsSync(RECORD) ? readFileSync(RECORD, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
const lastCall = () => calls().at(-1);

test('a forwarded sftp-upload-file reaches the bundled ssh-mcp with the caller folder in front', linuxOnly, async () => {
  const s = await gw.session(alice);
  const res = await s.call('web01__sftp-upload-file', { localPath: 'build.tar.gz', remotePath: '/tmp/b' });
  assert.ok(res.result, JSON.stringify(res));
  assert.deepEqual(lastCall(), { tool: 'sftp-upload-file', args: { localPath: `${F.callerFolder(alice)}/build.tar.gz`, remotePath: '/tmp/b' } });
  assert.ok(!JSON.stringify(res).includes(F.callerFolder(alice)), 'the folder name stays out of the answer');
  assert.match(res.result.content[0].text, /"localPath":"build.tar.gz"/);
});

test('sftp-download-file too, and through patchbay__call_write', linuxOnly, async () => {
  const s = await gw.session(bob);
  const res = await s.call('patchbay__call_write', { tool: 'lazy01/sftp-download-file', arguments: { localPath: 'sub/a.bin', remotePath: '/tmp/a' } });
  assert.ok(res.result, JSON.stringify(res));
  assert.equal(lastCall().args.localPath, `${F.callerFolder(bob)}/sub/a.bin`);
  assert.ok(existsSync(path.join(F.transferRoot(), F.callerFolder(bob), 'sub')), 'the sub-folder is made');
  assert.equal(F.heldBytesForTests(bob), 0, 'the room held for the download is given back');
});

test('an unbundled backend gets localPath unchanged', linuxOnly, async () => {
  const s = await gw.session(alice);
  const res = await s.call('other01__sftp-upload-file', { localPath: '/home/x/a', remotePath: '/tmp/b' });
  assert.ok(res.result, JSON.stringify(res));
  assert.equal(lastCall().args.localPath, '/home/x/a');
});

test('a path from the caller computer is refused with the explanation, and nothing is forwarded', linuxOnly, async () => {
  const s = await gw.session(alice);
  const before = calls().length;
  for (const localPath of ['C:\\Users\\x\\file', '/etc/passwd', '../b', 'a\u0000b']) {
    const res = await s.call('web01__sftp-upload-file', { localPath, remotePath: '/tmp/b' });
    const text = res.error?.message ?? res.result?.content?.[0]?.text ?? '';
    assert.match(text, /^"localPath" is a file name in your transfer folder on the gateway, not a path on your own computer\. To send a file from your computer, get a link with patchbay__transfer_link, upload the file to it, then call this tool with the same name\./, JSON.stringify(res));
  }
  assert.equal(calls().length, before);
});

test('a link inside the caller folder is refused, whether its target exists or not', linuxOnly, async () => {
  const dir = path.join(F.transferRoot(), F.callerFolder(alice));
  const target = path.join(work, 'elsewhere');
  mkdirSync(dir, { recursive: true });
  const s = await gw.session(alice);
  for (const make of [false, true]) {
    if (make) mkdirSync(target, { recursive: true });
    symlinkSync(target, path.join(dir, 'other'));
    const before = calls().length;
    const res = await s.call('web01__sftp-download-file', { localPath: 'other/deeper/x.bin', remotePath: '/tmp/a' });
    assert.match(res.error?.message ?? '', /leads out of your transfer folder/, JSON.stringify(res));
    assert.equal(calls().length, before);
    assert.ok(!existsSync(path.join(target, 'deeper')), 'nothing made outside the folder');
    rmSync(path.join(dir, 'other'));
  }
});

test('a caller without a name gets no folder', linuxOnly, async () => {
  const s = await gw.session({ kind: 'anonymous', username: 'anonymous', source: 'none' });
  const res = await s.call('web01__sftp-upload-file', { localPath: 'a', remotePath: '/tmp/b' });
  assert.match(res.error?.message ?? '', /no transfer folder/, JSON.stringify(res));
});

test('the refusal names the link tool with the configured separator', () => {
  assert.match(C.notInFolderMessage('--'), /patchbay--transfer_link/);
});
