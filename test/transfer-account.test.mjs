// An account deleted and made again under the same name does not get the old
// account's transfer files, and the old account's links stop working. Through
// the real gateway: the admin API, MCP over HTTP, and /transfer/<token>.
//
// Not on a Windows gateway (no transfer folder there). Needs the build, then:
//   node --test test/transfer-account.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fakeBundled } from './fixtures/gateway.mjs';
import { startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';

const linuxOnly = { skip: process.platform === 'win32' ? 'no transfer folder on a Windows gateway' : false };

test('a deleted account leaves nothing for a new one with its name', linuxOnly, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'transfer-account-'));
  const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD, PATCHBAY_TRANSFER_DIR: root }, {
    prefix: 'transfer-account-gw-',
    mcpServers: { web01: fakeBundled(['--name=web01', '--transfer']) },
    // Somebody else, so the gateway keeps asking for a token throughout.
    files: { 'config/users.json': [{ username: 'other', token: 'other-token-0123456789', createdAt: '2026-01-01T00:00:00.000Z' }],
      'config/tool_policy.json': { default: { allow: ['*'] } } },
  });
  t.after(async () => { await gw.stop(); rmSync(root, { recursive: true, force: true }); });
  assert.equal((await gw.login()).status, 200);

  const addUser = async () => {
    const r = await gw.request('POST', '/admin/users', { username: 'alice' });
    assert.equal(r.status, 200, r.text);
    return r.json.user.token;
  };
  /** Ask for a link as the holder of `token`; the tool's text. */
  const askLink = async (token, direction, name) => {
    const auth = { authorization: `Bearer ${token}` };
    const { status, sessionId } = await gw.mcpInitialize(auth);
    assert.equal(status, 200);
    const res = await fetch(`${gw.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sessionId, ...auth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'patchbay__transfer_link', arguments: { direction, name } } }),
    });
    const text = await res.text();
    const data = text.startsWith('{') ? text : text.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).find(l => l.includes('"id":2'));
    const msg = JSON.parse(data);
    assert.ok(msg.result, data);
    return msg.result.content[0].text;
  };
  const urlIn = (text) => text.match(/https?:\/\/[^"\s]+\/transfer\/[\w-]+/)?.[0];

  const first = await addUser();
  const up = urlIn(await askLink(first, 'upload', 'sample.txt'));
  assert.equal((await fetch(up, { method: 'PUT', body: 'private' })).status, 201);
  const oldDownload = urlIn(await askLink(first, 'download', 'sample.txt'));
  const oldUpload = urlIn(await askLink(first, 'upload', 'later.txt'));
  assert.ok(oldDownload && oldUpload);
  assert.equal(readdirSync(root).length, 1);

  assert.equal((await gw.request('DELETE', '/admin/users/alice')).status, 200);
  assert.deepEqual(readdirSync(root), [], 'the files go with the account');
  assert.equal((await fetch(oldDownload)).status, 404, 'an old download link');
  assert.equal((await fetch(oldUpload, { method: 'PUT', body: 'x' })).status, 404, 'an old upload link');

  const second = await addUser();
  assert.match(await askLink(second, 'download', 'sample.txt'), /There is no file "sample\.txt"/);
  // The new account's own transfers work.
  assert.equal((await fetch(urlIn(await askLink(second, 'upload', 'sample.txt')), { method: 'PUT', body: 'mine' })).status, 201);
  assert.equal(await (await fetch(urlIn(await askLink(second, 'download', 'sample.txt')))).text(), 'mine');
});
