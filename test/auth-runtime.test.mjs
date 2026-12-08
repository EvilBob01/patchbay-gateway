// MCP endpoint authentication switches on at runtime (src/httpAuth.ts).
// A gateway started with no ALLOWED_KEYS / ALLOWED_TOKENS and no users is open
// (documented fresh-install behaviour). It used to stay open after an admin
// created the first user, until a restart. Now the first credential closes it
// at once, anonymous sessions opened earlier are dropped, and revoking that
// user again does not reopen it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startHttpGateway } from './fixtures/httpGateway.mjs';

test('no credentials at startup: open; first user created: /mcp and /sse refuse anonymous callers without a restart', async (t) => {
  const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: 'a-real-test-password' }, { prefix: 'auth-runtime-' });
  t.after(gw.stop);
  assert.match(gw.output(), /MCP Endpoint Authentication: Disabled\./);

  // Fresh install: open, as documented.
  assert.equal((await gw.mcpInitialize()).status, 200);
  const anonSse = await gw.openStream('/sse');
  assert.equal(anonSse.status, 200);
  const endpoint = await anonSse.waitFor('endpoint');
  const messageUrl = endpoint.data; // /message?sessionId=...

  assert.equal((await gw.login()).status, 200);
  const created = await gw.request('POST', '/admin/users', { username: 'alice' });
  assert.equal(created.status, 200);
  const token = created.json.user.token;

  // No restart: anonymous callers are refused on both transports...
  assert.equal((await gw.mcpInitialize()).status, 401);
  const refused = await fetch(gw.base + '/sse', { headers: { accept: 'text/event-stream' } });
  assert.equal(refused.status, 401);
  await refused.text();
  // ...the anonymous /sse session opened before is gone, so its session id no
  // longer works on POST /message...
  await anonSse.done;
  const msg = await fetch(gw.base + messageUrl, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(msg.status, 404);
  await msg.text();
  // ...and the new token works.
  assert.equal((await gw.mcpInitialize({ authorization: `Bearer ${token}` })).status, 200);
  assert.equal((await gw.mcpInitialize({ 'x-api-key': token })).status, 200);
  assert.match(gw.output(), /first credential created at runtime/);

  // Revoking the only user does not reopen the gateway to anonymous callers.
  assert.equal((await gw.request('DELETE', '/admin/users/alice')).status, 200);
  assert.equal((await gw.mcpInitialize()).status, 401);
  assert.equal((await gw.mcpInitialize({ authorization: `Bearer ${token}` })).status, 401);
});

test('a gateway started with a static token still refuses anonymous callers', async (t) => {
  const gw = await startHttpGateway({ ALLOWED_TOKENS: 'a-test-token' }, { prefix: 'auth-static-' });
  t.after(gw.stop);
  assert.equal((await gw.mcpInitialize()).status, 401);
  assert.equal((await gw.mcpInitialize({ authorization: 'Bearer a-test-token' })).status, 200);
});
