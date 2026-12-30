// One-time links between a person's computer and their transfer folder
// (src/transferLinks.ts): PUT|GET /transfer/<token> and the patchbay__transfer_link tool.
//
// Not on a Windows gateway (no transfer folder there), so most of this runs on
// Linux only.  Needs the build (npm run build), then:
//   node --test test/transfer-links.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, writeFileSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { startGateway, fakeBundled, fakeBackend, who } from './fixtures/gateway.mjs';

const onWindows = process.platform === 'win32';
const linuxOnly = { skip: onWindows ? 'no transfer folder on a Windows gateway' : false };

const work = mkdtempSync(path.join(tmpdir(), 'transfer-links-'));
const ROOT = path.join(work, 'transfer');

// Everything the gateway logs while this file runs, to look for tokens in.
const logged = [];
for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
  const orig = console[k].bind(console);
  console[k] = (...a) => { logged.push(a.map(String).join(' ')); orig(...a); };
}

// The gateway first: it sets MCP_TOOL_POLICY_PATH, which policy.js reads when it is first imported.
const POLICY = { default: { allow: ['*'] }, users: { carol: { deny: ['patchbay/transfer_link'] } } };
const gw = await startGateway({
  prefix: 'transfer-links-',
  env: { PATCHBAY_TRANSFER_DIR: ROOT, LOGGING: 'debug', MCP_AUDIT_LOG_ARGUMENTS: 'true' },
  servers: {
    web01: fakeBundled(['--name=web01', '--transfer']),
    lazy01: fakeBundled(['--name=lazy01', '--transfer'], { lazy: true }),
  },
  policy: POLICY,
});

const L = await import('../build/transferLinks.js');
const F = await import('../build/transferFolder.js');

// The link routes on a port of their own, as sse.ts mounts them.
const app = express();
L.registerTransferRoutes(app);
const server = http.createServer(app);
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const ORIGIN = { host: `127.0.0.1:${port}` };
const BASE = `http://127.0.0.1:${port}`;

test.after(async () => {
  await new Promise(r => server.close(r));
  await gw.stop();
  rmSync(work, { recursive: true, force: true });
});

const alice = who('alice'), carol = who('carol');
const folderOf = (id) => path.join(F.transferRoot(), F.callerFolder(id));

/** One HTTP request: { status, body (Buffer), headers }. `body` may be a Buffer, or a function that writes to the request. */
function request(method, url, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks), headers: res.headers }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (typeof body === 'function') body(req);
    else req.end(body);
  });
}

const tokenOf = (url) => url.slice(url.lastIndexOf('/') + 1);
const link = (id, direction, name) => L.createLink(id, direction, name, BASE);

test('upload, then download, gives the same bytes back (5 MB)', linuxOnly, async () => {
  const data = randomBytes(5 * 1024 * 1024);
  const up = await link(alice, 'upload', 'big.bin');
  const put = await request('PUT', up.url, { body: data });
  assert.equal(put.status, 201, put.body.toString());
  assert.equal(put.headers['cache-control'], 'no-store');
  assert.deepEqual(readFileSync(path.join(folderOf(alice), 'big.bin')), data);
  const down = await link(alice, 'download', 'big.bin');
  const get = await request('GET', down.url);
  assert.equal(get.status, 200);
  assert.equal(get.headers['cache-control'], 'no-store');
  assert.match(get.headers['content-disposition'], /^attachment; filename="big\.bin"/);
  assert.ok(get.body.equals(data));
});

test('a used, expired or unknown link, and the wrong method, all get the same 404', linuxOnly, async () => {
  const up = await link(alice, 'upload', 'once.txt');
  assert.equal((await request('PUT', up.url, { body: 'a' })).status, 201);
  const again = await request('PUT', up.url, { body: 'b' });
  const unknown = await request('PUT', `${BASE}/transfer/${randomBytes(32).toString('base64url')}`, { body: 'c' });
  const wrongMethod = await request('GET', (await link(alice, 'upload', 'x.txt')).url);
  const expiring = await link(alice, 'upload', 'late.txt');
  L.setClockForTests(() => Date.now() + 11 * 60 * 1000);
  const expired = await request('PUT', expiring.url, { body: 'd' });
  L.setClockForTests(null);
  for (const r of [again, unknown, wrongMethod, expired]) {
    assert.equal(r.status, 404);
    assert.equal(r.body.toString(), unknown.body.toString());
  }
  assert.equal(readFileSync(path.join(folderOf(alice), 'once.txt'), 'utf8'), 'a');
  assert.ok(!existsSync(path.join(folderOf(alice), 'late.txt')));
});

test('two uploads at once on one link: exactly one wins', linuxOnly, async () => {
  const up = await link(alice, 'upload', 'race.txt');
  const results = await Promise.all(['first', 'second'].map(b => request('PUT', up.url, { body: b })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 404]);
  const won = results.findIndex(r => r.status === 201);
  assert.equal(readFileSync(path.join(folderOf(alice), 'race.txt'), 'utf8'), ['first', 'second'][won]);
});

test('an upload holds its room while it runs, and gives it back however it ends', linuxOnly, async () => {
  const other = await F.reserveRoom(alice, F.MAX_CALLER_BYTES - (await F.usage(alice)) - 100);
  const refused = await request('PUT', (await link(alice, 'upload', 'squeezed.bin')).url, { body: Buffer.alloc(200) });
  assert.equal(refused.status, 507, refused.body.toString());
  assert.match(JSON.parse(refused.body).error, /transfers still running hold/);
  other();
  const before = F.heldBytesForTests(alice);
  let seen = -1;
  const up = await link(alice, 'upload', 'held.bin');
  const put = await request('PUT', up.url, {
    headers: { 'Content-Length': '2000' },
    body: (req) => { req.write(Buffer.alloc(1000)); setTimeout(() => { seen = F.heldBytesForTests(alice); req.end(Buffer.alloc(1000)); }, 150); },
  });
  assert.equal(put.status, 201);
  assert.equal(seen - before, 2000, 'the declared size is held while it runs');
  assert.equal(F.heldBytesForTests(alice), before);
  const broken = await link(alice, 'upload', 'held2.bin');
  await request('PUT', broken.url, {
    headers: { 'Content-Length': '1000000' },
    body: (req) => { req.write(Buffer.alloc(1000)); setTimeout(() => req.destroy(), 100); },
  }).catch(() => {});
  await new Promise(r => setTimeout(r, 200));
  assert.equal(F.heldBytesForTests(alice), before, 'and after it is broken off');
});

const partFiles = (id) => readdirSync(folderOf(id), { recursive: true }).filter(f => String(f).endsWith('.part'));

test('an upload broken off halfway leaves no file, and the link is spent', linuxOnly, async () => {
  const up = await link(alice, 'upload', 'broken.bin');
  await request('PUT', up.url, {
    headers: { 'Content-Length': '1000000' },
    body: (req) => { req.write(Buffer.alloc(1000)); setTimeout(() => req.destroy(), 100); },
  }).catch(() => {});
  await new Promise(r => setTimeout(r, 200));
  assert.ok(!existsSync(path.join(folderOf(alice), 'broken.bin')));
  assert.deepEqual(partFiles(alice), []);
  assert.equal((await request('PUT', up.url, { body: 'x' })).status, 404);
});

test('a body over the limit gets 413 and leaves no file, with and without Content-Length', linuxOnly, async () => {
  L.setMaxFileBytesForTests(1000);
  try {
    const declared = await request('PUT', (await link(alice, 'upload', 'big1.bin')).url, { body: Buffer.alloc(2000) });
    assert.equal(declared.status, 413);
    const chunked = await request('PUT', (await link(alice, 'upload', 'big2.bin')).url, {
      headers: { 'Transfer-Encoding': 'chunked' },
      body: (req) => { req.write(Buffer.alloc(600)); req.write(Buffer.alloc(600)); req.end(); },
    }).catch(e => ({ status: 'reset', e }));
    assert.ok(chunked.status === 413 || chunked.status === 'reset', String(chunked.status));
    await new Promise(r => setTimeout(r, 100));
    for (const n of ['big1.bin', 'big2.bin']) assert.ok(!existsSync(path.join(folderOf(alice), n)), n);
    assert.deepEqual(partFiles(alice), []);
  } finally {
    L.setMaxFileBytesForTests(null);
  }
});

test('a download link for a file that is not there is refused when it is made', linuxOnly, async () => {
  await assert.rejects(link(alice, 'download', 'nothing-here.bin'), F.TransferPathError);
  await assert.rejects(link(alice, 'upload', '../escape'), F.TransferPathError);
});

test('an upload over an existing name replaces it only once complete', linuxOnly, async () => {
  const file = path.join(folderOf(alice), 'replace.txt');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, 'old');
  const up = await link(alice, 'upload', 'replace.txt');
  let seenMidway;
  const put = await request('PUT', up.url, {
    headers: { 'Content-Length': '6' },
    body: (req) => {
      req.write('new');
      setTimeout(() => { seenMidway = readFileSync(file, 'utf8'); req.end('new'); }, 150);
    },
  });
  assert.equal(put.status, 201);
  assert.equal(seenMidway, 'old');
  assert.equal(readFileSync(file, 'utf8'), 'newnew');
});

const openFiles = () => readdirSync('/proc/self/fd').length;
const settle = async (done) => { for (let i = 0; i < 50 && !done(); i++) await new Promise(r => setTimeout(r, 100)); };

/** Sends the request line and headers on a raw socket, then hangs up after `waitMs`. */
async function hangUp(method, url, headers, waitMs) {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  await new Promise(r => socket.on('connect', r));
  socket.write(`${method} ${new URL(url).pathname} HTTP/1.1\r\nHost: x\r\n${headers}\r\n`);
  await new Promise(r => setTimeout(r, waitMs));
  socket.destroy();
}

test('a sender that hangs up right after the headers leaves no file, no open file and no held room', linuxOnly, async () => {
  const before = openFiles();
  for (let i = 0; i < 40; i++) {
    await hangUp('PUT', (await link(alice, 'upload', `gone${i}.bin`)).url, 'Content-Length: 1000\r\n', i % 5);
  }
  await settle(() => partFiles(alice).length === 0 && F.heldBytesForTests(alice) === 0);
  assert.deepEqual(partFiles(alice), []);
  assert.equal(F.heldBytesForTests(alice), 0);
  await settle(() => openFiles() <= before + 5);
  assert.ok(openFiles() <= before + 5, `open files: ${before} before, ${openFiles()} after`);
});

test('a receiver that hangs up at once leaves no open file', linuxOnly, async () => {
  writeFileSync(path.join(folderOf(alice), 'large.bin'), Buffer.alloc(32 * 1024 * 1024));
  const before = openFiles();
  for (let i = 0; i < 20; i++) {
    await hangUp('GET', (await link(alice, 'download', 'large.bin')).url, '', i % 5);
  }
  await settle(() => openFiles() <= before + 5);
  assert.ok(openFiles() <= before + 5, `open files: ${before} before, ${openFiles()} after`);
  rmSync(path.join(folderOf(alice), 'large.bin'));
});

test('a sender that stops sending is cut off; the room comes back', linuxOnly, async () => {
  L.setUploadIdleForTests(300);
  try {
    const up = await link(alice, 'upload', 'stalled.bin');
    const started = Date.now();
    const put = await request('PUT', up.url, { headers: { 'Content-Length': '1000' }, body: (req) => req.write('x') })
      .catch((err) => ({ status: 'cut', err }));
    assert.ok(Date.now() - started < 5000);
    assert.ok(put.status === 'cut' || put.status === 400, String(put.status));
    await settle(() => F.heldBytesForTests(alice) === 0);
    assert.equal(F.heldBytesForTests(alice), 0);
    assert.deepEqual(partFiles(alice), []);
    assert.ok(!existsSync(path.join(folderOf(alice), 'stalled.bin')));
  } finally {
    L.setUploadIdleForTests(null);
  }
});

test('uploads side by side stay within the limit of one caller; the room comes back', linuxOnly, async () => {
  const dave = who('dave');
  mkdirSync(folderOf(dave), { recursive: true });
  const fill = path.join(folderOf(dave), 'fill');
  writeFileSync(fill, '');
  truncateSync(fill, F.MAX_CALLER_BYTES - 1500); // takes no disk space
  const send = async (n) => request('PUT', (await link(dave, 'upload', `side${n}`)).url, {
    headers: { 'Content-Length': '1000' },
    body: (req) => { req.write('x'); setTimeout(() => req.end(Buffer.alloc(999)), 200); },
  }).then(r => r.status);
  const statuses = await Promise.all([1, 2, 3].map(send));
  assert.ok(await F.usage(dave) <= F.MAX_CALLER_BYTES, String(statuses));
  assert.equal(statuses.filter(s => s === 507).length, 2, String(statuses));
  assert.equal(F.heldBytesForTests(dave), 0);
  rmSync(folderOf(dave), { recursive: true });
  assert.equal(await send(4), 201);
});

test('an upload to the name of a folder says so; a malformed link is the usual 404', linuxOnly, async () => {
  mkdirSync(path.join(folderOf(alice), 'logs'), { recursive: true });
  const put = await request('PUT', (await link(alice, 'upload', 'logs')).url, { body: 'x' });
  assert.equal(put.status, 400);
  assert.match(put.body.toString(), /There is a folder with that name/);
  const bad = await request('GET', `${BASE}/transfer/%E0%A4%A`);
  assert.equal(bad.status, 404);
  assert.match(bad.body.toString(), /does not exist, was used already, or has expired/);
});

// --- the tool ----------------------------------------------------------------

const TOOL = 'patchbay__transfer_link';
const textOf = (res) => res.result?.content?.[0]?.text ?? '';

test('the tool: listed and working for a caller over HTTP; the link it gives works', linuxOnly, async () => {
  const s = await gw.session(alice, ORIGIN);
  assert.ok((await s.list()).some(t => t.name === TOOL));
  const res = await s.call(TOOL, { direction: 'upload', name: 'from-tool.txt' });
  assert.ok(res.result && !res.result.isError, JSON.stringify(res));
  const url = /"(http:\/\/127\.0\.0\.1:\d+\/transfer\/[A-Za-z0-9_-]{43})"/.exec(textOf(res))?.[1];
  assert.ok(url, textOf(res));
  assert.match(textOf(res), /curl\.exe -fsS -T "<your file>" "http:/);
  assert.match(textOf(res), /\ncurl -fsS -T|macOS \/ Linux: curl -fsS -T/);
  assert.equal((await request('PUT', url, { body: 'via tool' })).status, 201);
  const down = await s.call(TOOL, { direction: 'download', name: 'from-tool.txt' });
  assert.match(textOf(down), /curl\.exe -fsS -o "<your file>"/);
});

test('the tool: through call_write it works, call_read refuses it', linuxOnly, async () => {
  const s = await gw.session(alice, ORIGIN);
  const w = await s.call('patchbay__call_write', { tool: 'patchbay/transfer_link', arguments: { direction: 'upload', name: 'cw.txt' } });
  assert.match(textOf(w), /One-time upload link/, JSON.stringify(w));
  const r = await s.call('patchbay__call_read', { tool: 'patchbay/transfer_link', arguments: { direction: 'upload', name: 'cr.txt' } });
  assert.match(r.error?.message ?? '', /is a write tool/, JSON.stringify(r));
});

test('the tool: hidden and refused when the policy denies it', linuxOnly, async () => {
  const s = await gw.session(carol, ORIGIN);
  assert.ok(!(await s.list()).some(t => t.name === TOOL));
  const res = await s.call(TOOL, { direction: 'upload', name: 'a.txt' });
  assert.match(res.error?.message ?? '', /not permitted/, JSON.stringify(res));
});

test('the tool: hidden and unknown without an HTTP origin (stdio) or for an unnamed caller', linuxOnly, async () => {
  for (const [id, origin] of [[alice, undefined], [{ kind: 'anonymous', username: 'anonymous', source: 'none' }, ORIGIN]]) {
    const s = await gw.session(id, origin);
    assert.ok(!(await s.list()).some(t => t.name === TOOL));
    const res = await s.call(TOOL, { direction: 'upload', name: 'a.txt' });
    assert.equal(res.error?.code, -32601, JSON.stringify(res));
  }
});

test('the tool: hidden and unknown without a transfer folder (Windows)', { skip: onWindows ? false : 'Windows only' }, async () => {
  const s = await gw.session(alice, ORIGIN);
  assert.ok(!(await s.list()).some(t => t.name === TOOL));
  assert.equal((await s.call(TOOL, { direction: 'upload', name: 'a.txt' })).error?.code, -32601);
});

test('no token in the gateway log or the audit log', linuxOnly, async () => {
  const s = await gw.session(alice, ORIGIN);
  const res = await s.call(TOOL, { direction: 'upload', name: 'secret.txt' });
  const url = /"(http:\/\/[^"]+\/transfer\/[^"]+)"/.exec(textOf(res))[1];
  await request('PUT', url, { body: 'x' });
  await request('PUT', url, { body: 'x' });
  const token = tokenOf(url);
  const audit = (await gw.auditLines()).map(l => JSON.stringify(l)).join('\n');
  assert.ok(audit.includes('"event":"transfer"'));
  assert.ok(audit.includes(TOOL));
  assert.ok(!audit.includes(token), 'audit log');
  assert.ok(!logged.join('\n').includes(token), 'gateway log');
});

test('the tool is unknown without a bundled backend', linuxOnly, async () => {
  // A gateway of its own would be needed to drop the bundled backends; the check is
  // the same function the tool uses: no bundled backend in the active config.
  const { currentActiveServersConfig } = await import('../build/backends.js');
  const saved = { ...currentActiveServersConfig };
  for (const k of Object.keys(currentActiveServersConfig)) currentActiveServersConfig[k] = fakeBackend(k, 'ssh-mcp');
  try {
    const s = await gw.session(alice, ORIGIN);
    assert.ok(!(await s.list()).some(t => t.name === TOOL));
    assert.equal((await s.call(TOOL, { direction: 'upload', name: 'a.txt' })).error?.code, -32601);
  } finally {
    Object.assign(currentActiveServersConfig, saved);
  }
});
