// The backend transport factory (client.ts createTransport): first connects and
// reconnects build their stdio / SSE / Streamable HTTP transports in one place,
// so auth headers and the stdio environment cannot drift between the two.
// Offline: fetch is stubbed, no transport is connected to anything real.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { authHeaders, stdioEnv, sseTransportOptions, httpTransportOptions, createTransport } =
  await import(pathToFileURL(path.join(root, 'build', 'client.js')).href);

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Replace fetch with a recorder; `respond` makes each response. */
function stubFetch(respond = () => new Response(null, { status: 202 })) {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', headers: new Headers(init?.headers) });
    return respond();
  };
  return calls;
}

const sse = (extra = {}) => ({ type: 'sse', url: 'http://backend.invalid/sse', ...extra });
const http = (extra = {}) => ({ type: 'http', url: 'http://backend.invalid/mcp', ...extra });

test('authHeaders: Bearer for bearerToken, X-Api-Key for apiKey, Bearer wins when both, none when neither', () => {
  assert.deepEqual(authHeaders({ bearerToken: 't1' }), { Authorization: 'Bearer t1' });
  assert.deepEqual(authHeaders({ apiKey: 'k1' }), { 'X-Api-Key': 'k1' });
  assert.deepEqual(authHeaders({ bearerToken: 't1', apiKey: 'k1' }), { Authorization: 'Bearer t1' });
  assert.equal(authHeaders({}), undefined);
  assert.equal(authHeaders({ bearerToken: '', apiKey: '' }), undefined);
});

test('SSE options: the header goes on POSTs (requestInit) and on the stream GET (eventSourceInit.fetch keeps its own headers)', async () => {
  for (const [headers, name, value] of [[{ Authorization: 'Bearer t1' }, 'authorization', 'Bearer t1'], [{ 'X-Api-Key': 'k1' }, 'x-api-key', 'k1']]) {
    const opts = sseTransportOptions(headers);
    assert.deepEqual(opts.requestInit, { headers });
    const calls = stubFetch();
    await opts.eventSourceInit.fetch('http://backend.invalid/sse', { headers: { Accept: 'text/event-stream' } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.get(name), value);
    assert.equal(calls[0].headers.get('accept'), 'text/event-stream');
  }
  assert.deepEqual(sseTransportOptions(undefined), {});
});

test('HTTP options: the header goes on requestInit only; none when no credential', () => {
  assert.deepEqual(httpTransportOptions({ Authorization: 'Bearer t1' }), { requestInit: { headers: { Authorization: 'Bearer t1' } } });
  assert.deepEqual(httpTransportOptions({ 'X-Api-Key': 'k1' }), { requestInit: { headers: { 'X-Api-Key': 'k1' } } });
  assert.deepEqual(httpTransportOptions(undefined), {});
});

test('stdio env: the gateway env overlaid by the config env, undefined values dropped', () => {
  const env = stdioEnv({ B: 'cfg', C: undefined, D: 'new' }, { A: '1', B: 'base', U: undefined });
  assert.deepEqual(env, { A: '1', B: 'cfg', D: 'new' });
  assert.deepEqual(stdioEnv(undefined, { A: '1', U: undefined }), { A: '1' });
  process.env.PATCHBAY_CLIENT_TRANSPORT_TEST = 'from-process';
  try {
    assert.equal(stdioEnv({})['PATCHBAY_CLIENT_TRANSPORT_TEST'], 'from-process', 'defaults to process.env');
  } finally {
    delete process.env.PATCHBAY_CLIENT_TRANSPORT_TEST;
  }
});

test('createTransport: one transport class and type per config, the same for a reconnect; unknown type throws', () => {
  for (const reconnect of [false, true]) {
    const s = createTransport('s', sse({ apiKey: 'k1' }), reconnect);
    assert.equal(s.transportType, 'sse');
    assert.equal(s.transport.constructor.name, 'SSEClientTransport');
    const h = createTransport('h', http({ bearerToken: 't1' }), reconnect);
    assert.equal(h.transportType, 'http');
    assert.equal(h.transport.constructor.name, 'StreamableHTTPClientTransport');
    const o = createTransport('o', { type: 'stdio', command: process.execPath, args: ['-v'] }, reconnect);
    assert.equal(o.transportType, 'stdio');
    assert.equal(o.transport.constructor.name, 'StdioClientTransport');
  }
  assert.throws(() => createTransport('bad', { type: 'carrier-pigeon' }), /Invalid or unknown transport type in configuration for server: bad/);
});

test('createTransport HTTP: a sent message carries the configured header (bearer vs api key)', async () => {
  for (const [cfg, name, value] of [[http({ bearerToken: 't1' }), 'authorization', 'Bearer t1'], [http({ apiKey: 'k1' }), 'x-api-key', 'k1']]) {
    const calls = stubFetch();
    const { transport } = createTransport('h', cfg);
    await transport.start();
    await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await transport.close();
    const post = calls.find(c => c.method === 'POST');
    assert.ok(post, 'a POST was sent');
    assert.equal(post.headers.get(name), value);
    assert.equal(post.headers.get(name === 'authorization' ? 'x-api-key' : 'authorization'), null, 'only one credential header');
  }
});

test('createTransport SSE: the event-stream GET carries the configured header (bearer vs api key)', async () => {
  for (const [cfg, name, value] of [[sse({ bearerToken: 't1' }), 'authorization', 'Bearer t1'], [sse({ apiKey: 'k1' }), 'x-api-key', 'k1']]) {
    // A 401 ends start() without a live stream; we only need the request it made.
    const calls = stubFetch(() => new Response('no', { status: 401 }));
    const { transport } = createTransport('s', cfg);
    await transport.start().catch(() => {});
    await transport.close().catch(() => {});
    const get = calls.find(c => c.method === 'GET');
    assert.ok(get, 'the event stream was requested');
    assert.equal(get.headers.get(name), value);
  }
});
