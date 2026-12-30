// How long a request's body may take to arrive (src/bodyDeadline.ts): a limit on
// every route, lifted only while an accepted upload to a transfer link runs.
//
// Needs the build (npm run build), then:
//   node --test test/body-deadline.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';

const onWindows = process.platform === 'win32';
const root = mkdtempSync(path.join(tmpdir(), 'body-deadline-'));
process.env.PATCHBAY_TRANSFER_DIR = root;
process.env.MCP_AUDIT_DISABLE = 'true';

const D = await import('../build/bodyDeadline.js');
const L = await import('../build/transferLinks.js');
const F = await import('../build/transferFolder.js');
await F.ensureTransferRoot();

const LIMIT = 400;
const app = express();
app.use(D.bodyDeadline(LIMIT));
L.registerTransferRoutes(app);
app.post('/slow', express.json(), (req, res) => { res.json({ got: req.body }); });
app.get('/stream', (_req, res) => { res.write('a'); setTimeout(() => res.end('b'), LIMIT * 2.5); });
app.use((_err, _req, res, _next) => { if (!res.headersSent) res.status(400).end(); });
const server = http.createServer(app);
await new Promise(r => server.listen(0, '127.0.0.1', r));
const { port } = server.address();
test.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); rmSync(root, { recursive: true, force: true }); });

/** Send a head, then one byte every 50 ms for `ms`; { cutAfter } when the gateway hangs up, and what it answered. */
function trickle(head, ms, end = '') {
  return new Promise((resolve) => {
    const started = Date.now();
    let answer = '';
    const s = net.connect(port, '127.0.0.1', () => s.write(head));
    const byte = setInterval(() => s.write('1'), 50);
    const stop = setTimeout(() => { clearInterval(byte); if (end) s.write(end); setTimeout(() => s.destroy(), 300); }, ms);
    s.on('data', (d) => { answer += d; });
    s.on('error', () => {});
    s.on('close', () => { clearInterval(byte); clearTimeout(stop); resolve({ after: Date.now() - started, answer }); });
  });
}

test('a body that trickles in past the limit is cut off', async () => {
  const r = await trickle('POST /slow HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100000\r\n\r\n', 3000);
  assert.ok(r.after >= LIMIT - 50 && r.after < 2000, `cut off after ${r.after} ms`);
});

test('a refused transfer link does not lift the limit', async () => {
  const r = await trickle('PUT /transfer/nope HTTP/1.1\r\nHost: x\r\nContent-Length: 100000\r\n\r\n', 3000);
  assert.ok(r.after < 2000, `cut off after ${r.after} ms`);
});

test('a body that arrived in time is answered; a long answer is not cut off', async () => {
  const ok = await fetch(`http://127.0.0.1:${port}/slow`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
  assert.deepEqual(await ok.json(), { got: { a: 1 } });
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/stream`)).text(), 'ab');
});

test('an accepted upload may take longer than the limit', { skip: onWindows ? 'no transfer folder on a Windows gateway' : false }, async () => {
  const alice = { kind: 'user', username: 'alice', source: 'users.json' };
  const { url } = await L.createLink(alice, 'upload', 'slow.txt', `http://127.0.0.1:${port}`);
  const body = 30; // bytes at 50 ms each: well past the limit
  const status = await new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'PUT', headers: { 'content-length': body } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    let sent = 0;
    const byte = setInterval(() => { req.write('1'); if (++sent === body) { clearInterval(byte); req.end(); } }, 50);
  });
  assert.equal(status, 201);
  assert.equal(readFileSync(path.join(root, F.callerFolder(alice), 'slow.txt'), 'utf8'), '1'.repeat(body));
});
