// How the call path classifies a failed backend request (mcpErrors.ts):
// isConnectionError (retry a read tool; reconnect an SSE backend first) and
// isTransportFailure (probe an HTTP backend, which may be marked down).
// Type and code first; the message only where they decide nothing.
//
// Run from the fork root after a build:  node --test test/backend-failure-kind.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SdkError, SdkHttpError, SdkErrorCode, ProtocolError } from '@modelcontextprotocol/client';

const BUILD = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build');
const E = await import(pathToFileURL(path.join(BUILD, 'mcpErrors.js')).href);

/** What the call path sees: the request failure after client.ts's backendError mapping. */
const seen = (err) => E.backendError(err);
const verdict = (err) => ({ connection: E.isConnectionError(err), transport: E.isTransportFailure(err) });

const networkError = (code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`connect ${code} 127.0.0.1:1`), { code }) });

test('SDK failures keep their kind through the mapping; nothing of it reaches the wire', () => {
  const closed = seen(new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed'));
  assert.ok(closed instanceof ProtocolError);
  assert.equal(closed.code, -32000);
  assert.deepEqual(E.backendErrorKind(closed), { code: SdkErrorCode.ConnectionClosed, status: undefined });
  const plain = E.gatewayError(-32000, 'Connection closed');
  assert.deepEqual(Object.keys(closed), Object.keys(plain), 'no extra fields');
  assert.equal(JSON.stringify(closed), JSON.stringify(plain));
  const http = seen(new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Error POSTing to endpoint: gone', { status: 404, statusText: 'Not Found', text: '' }));
  assert.deepEqual(E.backendErrorKind(http), { code: SdkErrorCode.ClientHttpNotImplemented, status: 404 });
  assert.equal(E.backendErrorKind(new ProtocolError(-32602, 'bad')), undefined);
});

test('unchanged: connection closed, not connected, timeouts', () => {
  assert.deepEqual(verdict(seen(new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed'))), { connection: true, transport: true });
  assert.deepEqual(verdict(seen(new SdkError(SdkErrorCode.NotConnected, 'Not connected'))), { connection: true, transport: true });
  assert.deepEqual(verdict(seen(new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out', { timeout: 1 }))), { connection: true, transport: false });
});

test('unchanged: an HTTP 404 whose body says the session is not found', () => {
  const e = seen(new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented,
    'Error POSTing to endpoint: {"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"},"id":null}', { status: 404, text: '' }));
  assert.deepEqual(verdict(e), { connection: true, transport: true });
});

test('unchanged: errors the codes do not decide fall back to the message keywords', () => {
  // An HTTP status other than 404: as before, the body text decides.
  assert.deepEqual(verdict(seen(new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Error POSTing to endpoint: Bad Gateway', { status: 502 }))),
    { connection: false, transport: false });
  assert.deepEqual(verdict(seen(new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Error POSTing to endpoint: upstream timeout', { status: 504 }))),
    { connection: true, transport: false });
  // Errors from outside the SDK, without a network code.
  assert.deepEqual(verdict(new Error('transport is closed')), { connection: true, transport: true });
  assert.deepEqual(verdict(new Error('read timed out')), { connection: true, transport: false });
  assert.deepEqual(verdict(new Error('boom')), { connection: false, transport: false });
  assert.deepEqual(verdict(undefined), { connection: false, transport: false });
});

test('unchanged: a backend error the backend answered with, whose text has no keyword', () => {
  assert.deepEqual(verdict(new ProtocolError(-32602, 'Invalid arguments')), { connection: false, transport: false });
});

test('CHANGED: a JSON-RPC error the backend answered with is never a connection failure, whatever its text', () => {
  // Before: "not found", "404", "timeout", "eof", "tls", ... anywhere in the
  // backend's own error message made it a connection error (a read tool was
  // retried, an HTTP backend probed). The backend answered: the connection works.
  for (const message of ['File not found: /etc/x', 'GET /api returned 404', 'ssh: command timed out', 'unexpected EOF in input', 'tls: bad certificate'])
    assert.deepEqual(verdict(new ProtocolError(-32000, message)), { connection: false, transport: false }, message);
  // A backend's own -32001 is still retried by its code (toolCall.ts), not by this.
  assert.deepEqual(verdict(new ProtocolError(-32001, 'Request timed out')), { connection: false, transport: false });
  // A backend protocol error re-issued by backendError (-32020..-32099) is an answer too.
  assert.deepEqual(verdict(seen(new ProtocolError(-32022, 'Unsupported protocol version: not found'))), { connection: false, transport: false });
});

test('CHANGED: SDK refusals that are not about the connection never count as one', () => {
  assert.deepEqual(verdict(seen(new SdkError(SdkErrorCode.InvalidResult, 'Invalid result: field not found'))), { connection: false, transport: false });
  assert.deepEqual(verdict(seen(new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, 'Server returned 401 after re-authentication (token not found)', { status: 401 }))),
    { connection: false, transport: false });
  assert.deepEqual(verdict(seen(new SdkError(SdkErrorCode.CapabilityNotSupported, 'Server does not support tools (required for tools/call)'))), { connection: false, transport: false });
});

test('CHANGED: an HTTP 404 is a lost connection even when its body does not say so', () => {
  assert.deepEqual(verdict(seen(new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Error POSTing to endpoint: ', { status: 404, text: '' }))),
    { connection: true, transport: true });
});

test('CHANGED: network failures (Node/undici codes on the error or its cause) are connection failures', () => {
  // Before: Node says "fetch failed", the list had the browser's "failed to fetch": no match.
  for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT'])
    assert.deepEqual(verdict(networkError(code)), { connection: true, transport: true }, code);
  assert.deepEqual(verdict(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })), { connection: true, transport: true });
  // The server took too long to answer: a timeout, not a lost connection.
  assert.deepEqual(verdict(networkError('UND_ERR_HEADERS_TIMEOUT')), { connection: true, transport: false });
  // An unknown code decides nothing: the message does.
  assert.deepEqual(verdict(networkError('ESOMETHING')), { connection: false, transport: false });
});
