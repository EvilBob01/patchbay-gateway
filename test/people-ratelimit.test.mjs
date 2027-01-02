// No rate limit for a person whose `rateLimit` is "off" in the `people` section
// of tool_policy.json (src/people.ts), through the real HTTP gateway: the
// tools/call limit (toolHandlers.ts) and the HTTP limit on /mcp and /message
// (httpRateLimit.ts).
//
// Needs the build (npm run build), then:  node --test test/people-ratelimit.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttpGateway } from './fixtures/httpGateway.mjs';
import { auditLines, until } from './fixtures/eras.mjs';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-backend.mjs');
const TOKENS = { alice: 'alice-token-for-tests', bob: 'bob-token-for-tests' };
const POLICY = (aliceRate) => ({ people: { alice: { rateLimit: aliceRate } } });

const gw = await startHttpGateway({
  MCP_RATE_LIMIT_TOOL_CALL_BURST: '3', MCP_RATE_LIMIT_TOOL_CALL_PER_MINUTE: '1',
  MCP_RATE_LIMIT_HTTP_BURST: '8', MCP_RATE_LIMIT_HTTP_PER_MINUTE: '1',
}, {
  prefix: 'people-ratelimit-',
  mcpServers: { web01: { type: 'stdio', command: process.execPath, args: [FAKE, 'ssh-mcp', '--name=web01'] } },
  files: {
    'config/users.json': Object.entries(TOKENS).map(([username, token]) => ({ username, token, createdAt: '2026-01-01T00:00:00.000Z' })),
    'config/tool_policy.json': POLICY('off'),
  },
});
after(() => gw.stop());

const setPolicy = async (p) => {
  writeFileSync(path.join(gw.dir, 'config', 'tool_policy.json'), JSON.stringify(p));
  await new Promise(r => setTimeout(r, 30)); // a new mtime for the stat check
};

/** A 2025-era session on /mcp, by raw requests, so a 429 is seen as it is. */
async function session(who) {
  const headers = { authorization: `Bearer ${TOKENS[who]}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  let id = 0;
  const post = async (body, sid) => {
    const res = await fetch(gw.base + '/mcp', { method: 'POST', headers: { ...headers, ...(sid ? { 'mcp-session-id': sid } : {}) }, body: JSON.stringify(body) });
    const text = await res.text();
    let msg = null;
    if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
      const datas = [...text.matchAll(/^data: (.*)$/gm)].map(m => JSON.parse(m[1]));
      msg = datas.find(d => d.id === body.id) ?? datas.at(-1) ?? null;
    } else if (text) {
      msg = JSON.parse(text);
    }
    return { status: res.status, msg, sid: res.headers.get('mcp-session-id') };
  };
  const init = await post({ jsonrpc: '2.0', id: ++id, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  assert.equal(init.status, 200, JSON.stringify(init.msg));
  const sid = init.sid;
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid);
  return {
    call: () => post({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'web01__read-command', arguments: { command: 'id' } } }, sid),
    list: () => post({ jsonrpc: '2.0', id: ++id, method: 'tools/list', params: {} }, sid),
  };
}

const errCode = (r) => r.msg?.error?.code;

test('a person with rateLimit off: 20 calls in a row pass, marked past the burst; another person is limited; switched back on, the next call is limited', async () => {
  const alice = await session('alice');
  for (let i = 0; i < 20; i++) {
    const r = await alice.call();
    assert.equal(r.status, 200, `call ${i + 1}: ${JSON.stringify(r.msg)}`);
    assert.ok(r.msg.result, `call ${i + 1}: ${JSON.stringify(r.msg)}`);
  }

  const bob = await session('bob');
  for (let i = 0; i < 3; i++) assert.ok((await bob.call()).msg.result, `bob call ${i + 1}`);
  const fourth = await bob.call();
  assert.equal(errCode(fourth), -32011, JSON.stringify(fourth.msg));
  assert.equal(fourth.msg.error.data.scope, 'tools/call');

  const lines = await until(() => {
    const l = auditLines(gw.dir);
    return l.filter(x => x.event === 'tools/call' && x.user === 'alice').length === 20
      && l.some(x => x.event === 'rate-limit' && x.user === 'bob') ? l : null;
  });
  const aliceCalls = lines.filter(l => l.event === 'tools/call' && l.user === 'alice');
  assert.deepEqual(aliceCalls.slice(0, 3).map(l => l.limitsOff), [undefined, undefined, undefined], 'the first three were within the burst');
  for (const l of aliceCalls.slice(3)) assert.deepEqual(l.limitsOff, ['rateLimit']);
  assert.equal(lines.filter(l => l.event === 'rate-limit' && l.user === 'alice').length, 0, 'no rate-limit event for alice');
  assert.ok(lines.filter(l => l.event === 'tools/call' && l.user === 'bob').every(l => l.limitsOff === undefined));

  // Back on: the same session, no reconnect, is limited on its next request.
  // Both of alice's buckets are empty by now, so the HTTP limit answers first.
  await setPolicy(POLICY('on'));
  const again = await alice.call();
  assert.equal(again.status, 429);
  assert.equal(errCode(again), -32011);
  await setPolicy(POLICY('off'));
});

test('20 tools/list requests on /mcp and on /message: no 429 for a person with rateLimit off', async () => {
  const alice = await session('alice');
  for (let i = 0; i < 20; i++) {
    const r = await alice.list();
    assert.equal(r.status, 200, `/mcp request ${i + 1}`);
  }
  const sse = await gw.openStream(`/sse?key=${TOKENS.alice}`);
  try {
    const endpoint = (await sse.waitFor('endpoint')).data;
    for (let i = 0; i < 20; i++) {
      const res = await fetch(gw.base + endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 100 + i, method: 'ping', params: {} }) });
      await res.text();
      assert.notEqual(res.status, 429, `/message request ${i + 1}`);
    }
  } finally {
    await sse.close();
  }
});
