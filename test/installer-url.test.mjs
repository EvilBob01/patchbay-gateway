// Gateway URL written into the client installer ZIP (src/clientInstaller.ts).
// It used to be `${X-Forwarded-Proto || 'http'}://${Host}` as sent by the
// client. Now PATCHBAY_PUBLIC_URL wins when set, and otherwise only a
// well-formed Host and an "http"/"https" X-Forwarded-Proto are used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUILD, startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';

const C = await import(pathToFileURL(path.join(BUILD, 'clientInstaller.js')).href);
const url = (o) => { const r = C.installerBaseUrl(o); return r.ok ? r.url : `ERR ${r.error}`; };

test('today\'s installs: the URL is built from Host, with X-Forwarded-Proto honoured', () => {
  assert.equal(url({ host: 'gateway.example.internal:3663' }), 'http://gateway.example.internal:3663');
  assert.equal(url({ host: '192.0.2.10:3663' }), 'http://192.0.2.10:3663');
  assert.equal(url({ host: '[2001:db8::1]:3663' }), 'http://[2001:db8::1]:3663');
  assert.equal(url({ host: 'web_01.example.internal' }), 'http://web_01.example.internal');
  assert.equal(url({ host: 'gw.example.com', forwardedProto: 'https' }), 'https://gw.example.com');
  assert.equal(url({ host: 'gw.example.com', forwardedProto: 'HTTPS, http' }), 'https://gw.example.com');
  assert.equal(url({ host: 'gw.example.com', forwardedProto: ['https'] }), 'https://gw.example.com');
  assert.equal(url({ host: 'gw.example.com', encrypted: true }), 'https://gw.example.com');
});

test('malformed Host or X-Forwarded-Proto is refused, not written into the installer', () => {
  for (const host of [undefined, '', 'evil.example\r\nX: y', 'a b', 'user@host', 'host/path', 'host:99999', 'host:', 'host:12a', 'ho"st', '[::1', 'x'.repeat(300)]) {
    assert.match(url({ host }), /^ERR .*Host header/, JSON.stringify(host));
  }
  for (const forwardedProto of ['javascript', 'ftp', 'https://evil', 'http https']) {
    assert.match(url({ host: 'gw.example.com', forwardedProto }), /^ERR .*X-Forwarded-Proto/, forwardedProto);
  }
});

test('PATCHBAY_PUBLIC_URL overrides the request headers', () => {
  assert.equal(url({ publicUrl: 'https://gw.example.com', host: 'evil.example', forwardedProto: 'http' }), 'https://gw.example.com');
  assert.equal(url({ publicUrl: 'https://gw.example.com/patchbay/', host: undefined }), 'https://gw.example.com/patchbay');
  assert.equal(url({ publicUrl: ' http://192.0.2.10:3663 ' }), 'http://192.0.2.10:3663');
  for (const publicUrl of ['not a url', 'ftp://gw.example.com', 'https://u:p@gw.example.com', 'https://gw.example.com/?x=1', 'https://gw.example.com/#f']) {
    assert.match(url({ publicUrl, host: 'gw.example.com' }), /^ERR PATCHBAY_PUBLIC_URL/, publicUrl);
  }
});

test('HTTP: the installer route builds the ZIP from a good request and refuses a bad X-Forwarded-Proto', async (t) => {
  // A minimal installer base so the route gets as far as building the URL.
  const baseDir = mkdtempSync(path.join(tmpdir(), 'installer-base-'));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  for (const d of ['node', 'mcp-remote']) mkdirSync(path.join(baseDir, d), { recursive: true });
  for (const f of ['node/node.exe', 'install.ps1', 'Install.bat', 'README.txt']) writeFileSync(path.join(baseDir, f), 'x');

  const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD, INSTALLER_BASE_DIR: baseDir }, { prefix: 'installer-url-' });
  t.after(gw.stop);
  const login = await gw.login();
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await gw.request('POST', '/admin/users', { username: 'alice' })).status, 200);
  const get = (headers = {}) => fetch(`${gw.base}/admin/users/alice/installer`, { headers: { cookie, ...headers } });
  const good = await get();
  assert.equal(good.status, 200);
  assert.match(good.headers.get('content-type'), /application\/zip/);
  const zip = Buffer.from(await good.arrayBuffer());
  assert.equal(zip.subarray(0, 2).toString(), 'PK');
  assert.doesNotMatch(gw.output(), /Installer archive error|Installer for 'alice' refused/);

  // A malformed Host header is covered by the unit test above: fetch() will
  // not send one, and a raw socket test was not reliable on Windows.
  const badProto = await get({ 'x-forwarded-proto': 'javascript' });
  assert.equal(badProto.status, 400);
  assert.match((await badProto.json()).error, /X-Forwarded-Proto/);
  assert.match(gw.output(), /Installer for 'alice' refused: The X-Forwarded-Proto header/);
});
