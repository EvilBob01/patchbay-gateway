// The tools/call timeout (callTimeout.ts): the gateway default, a backend's
// own callTimeoutMs, an ssh-mcp backend's --timeout, progress restarting the
// wait up to the maximum, and what the client and the audit see when the
// gateway gives up. Before this, every call was cut at the SDK's 60 s with a
// bare "Request timed out", whatever the backend was configured for.
//
// Run from the fork root after a build:  node --test test/call-timeout.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { readFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startGateway, fakeBackend, who } from './fixtures/gateway.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CT = await import(pathToFileURL(path.join(here, '..', 'build', 'callTimeout.js')).href);

// --- Resolution and validation (no gateway) ---------------------------------

const ssh = (...extra) => ({ type: 'stdio', command: 'npx', args: ['-y', 'ssh-mcp@2.18.0', '--', '--host=h', ...extra] });

test('default: 60 s, from the built-in default', () => {
  assert.deepEqual(CT.resolveCallTimeout({ type: 'stdio', command: 'node' }, {}),
    { timeoutMs: 60000, maxTotalMs: 3600000, source: 'default' });
  assert.equal(CT.resolveCallTimeout(undefined, undefined).timeoutMs, 60000);
});

test('the gateway-wide proxy.toolCallTimeoutMs replaces the default', () => {
  assert.deepEqual(CT.resolveCallTimeout({ type: 'stdio', command: 'node' }, { toolCallTimeoutMs: 90000 }),
    { timeoutMs: 90000, maxTotalMs: 3600000, source: 'gateway' });
});

test("a backend's callTimeoutMs overrides the gateway default and the ssh-mcp --timeout", () => {
  assert.equal(CT.resolveCallTimeout({ callTimeoutMs: 120000 }, { toolCallTimeoutMs: 90000 }).timeoutMs, 120000);
  assert.deepEqual(CT.resolveCallTimeout({ ...ssh('--timeout=600000'), callTimeoutMs: 30000 }, {}),
    { timeoutMs: 30000, maxTotalMs: 3600000, source: 'backend' });
});

test('an ssh-mcp backend without callTimeoutMs gets its own --timeout plus the grace', () => {
  assert.deepEqual(CT.resolveCallTimeout(ssh('--timeout=600000'), { toolCallTimeoutMs: 90000 }),
    { timeoutMs: 605000, maxTotalMs: 3600000, source: 'ssh-mcp' });
  // Last flag wins, as in ssh-mcp's parser.
  assert.equal(CT.sshMcpTimeoutMs(ssh('--timeout=1000', '--timeout=20000')), 20000);
  // No --timeout, a bad one, or not ssh-mcp at all: no inference.
  assert.equal(CT.resolveCallTimeout(ssh(), {}).source, 'default');
  assert.equal(CT.resolveCallTimeout(ssh('--timeout=10m'), {}).source, 'default');
  assert.equal(CT.resolveCallTimeout({ type: 'stdio', command: 'other-mcp', args: ['--timeout=600000'] }, {}).source, 'default');
  // Capped at the maximum.
  assert.equal(CT.resolveCallTimeout(ssh('--timeout=99999999'), {}).timeoutMs, CT.MAX_CALL_TIMEOUT_MS);
});

test('the maximum total is never below the timeout', () => {
  assert.deepEqual(CT.resolveCallTimeout({ callTimeoutMs: 600000 }, { toolCallMaxTotalMs: 300000 }),
    { timeoutMs: 600000, maxTotalMs: 600000, source: 'backend' });
});

test('validation: whole milliseconds from 1 s to 1 h', () => {
  for (const ok of [1000, 60000, 3600000]) assert.equal(CT.callTimeoutProblem(ok), undefined, String(ok));
  for (const bad of [0, -5, 999, 3600001, 1500.5, '60000', null, true, NaN]) assert.ok(CT.callTimeoutProblem(bad), String(bad));
  assert.deepEqual(CT.callTimeoutProblems({
    proxy: { toolCallTimeoutMs: 500, toolCallMaxTotalMs: 7200000 },
    mcpServers: { a: { callTimeoutMs: '600000' }, b: { callTimeoutMs: 600000 }, c: {} },
  }).map(p => p.split(' ')[0]), ['proxy.toolCallTimeoutMs', 'proxy.toolCallMaxTotalMs', 'mcpServers.a.callTimeoutMs']);
});

test('an unusable value in the file is dropped at load, so the default applies', () => {
  const cfg = { proxy: { toolCallTimeoutMs: 'x', toolCallMaxTotalMs: 7200000 }, mcpServers: { a: { callTimeoutMs: 0 }, b: { callTimeoutMs: 120000 } } };
  assert.equal(CT.dropInvalidCallTimeouts(cfg).length, 3);
  assert.deepEqual(cfg, { proxy: {}, mcpServers: { a: {}, b: { callTimeoutMs: 120000 } } });
  assert.equal(CT.resolveCallTimeout(cfg.mcpServers.a, cfg.proxy).timeoutMs, 60000);
});

test('formatDuration', () => {
  assert.equal(CT.formatDuration(45000), '45 s');
  assert.equal(CT.formatDuration(60002), '1 min');
  assert.equal(CT.formatDuration(75000), '1 min 15 s');
  assert.equal(CT.formatDuration(605000), '10 min 5 s');
  assert.equal(CT.formatDuration(3600000), '1 h');
});

// --- End to end through the gateway -----------------------------------------

const work = mkdtempSync(path.join(tmpdir(), 'call-timeout-pids-'));
const pidfile = path.join(work, 'patient.pid');
const SERVERS = {
  // read-command is classed read here, so a timeout would be retried if
  // timeouts were still retryable: it must not be.
  quick: fakeBackend('quick', 'ssh-mcp', '--progress'),
  patient: { ...fakeBackend('patient', 'ssh-mcp', `--pidfile=${pidfile}`), callTimeoutMs: 4000 },
  sshish: fakeBackend('sshish', 'ssh-mcp', '--timeout=2000'),
};
const PROXY = { toolCallTimeoutMs: 1000, toolCallMaxTotalMs: 2000 };
const gw = await startGateway({
  prefix: 'call-timeout-',
  servers: SERVERS,
  proxy: PROXY,
  policy: { default: { allow: ['*'] }, toolClass: { read: ['*/read-command'] } },
  env: { RETRY_STDIO_TOOL_CALL: 'true', STDIO_TOOL_CALL_MAX_RETRIES: '2', STDIO_TOOL_CALL_RETRY_DELAY_BASE_MS: '10' },
});
const { P } = gw;
test.after(async () => { await gw.stop(); rmSync(work, { recursive: true, force: true }); });

const lastCall = async (sessionId) => (await gw.auditFor(sessionId)).filter(l => l.event === 'tools/call').at(-1);
const text = (res) => JSON.parse(res.result.content[0].text);

test('the gateway default (here 1 s) cuts a slow call with a plain message, once, not retried', async () => {
  const s = await gw.session(who('matt'));
  const t0 = Date.now();
  const res = await s.call('quick__read-command', { command: 'sleep:2500' });
  const took = Date.now() - t0;
  assert.ok(res.error, JSON.stringify(res));
  assert.equal(res.error.code, -32001);
  assert.match(res.error.message, /^Patchbay Gateway timed out after 1 s waiting for backend "quick" to answer tool "quick__read-command" \(1 s without an answer\)/);
  assert.match(res.error.message, /the command may still be running on the backend/);
  assert.match(res.error.message, /callTimeoutMs on backend "quick"/);
  assert.equal(res.error.data.timeout.backend, 'quick');
  assert.equal(res.error.data.timeout.limit, 'timeout');
  assert.ok(took < 2000, `gave up after ${took} ms`);

  const line = await lastCall(s.sessionId);
  assert.equal(line.ok, false);
  assert.equal(line.errorCode, -32001);
  assert.match(line.errorMessage, /Patchbay Gateway timed out after 1 s .* may still be running on the backend/);
  assert.equal(line.attempts, 1, 'a gateway timeout is never retried');
  assert.equal(line.timedOut.limit, 'timeout');
  assert.equal(line.timedOut.timeoutMs, 1000);
  assert.equal(line.timedOut.source, 'gateway');
  assert.ok(line.timedOut.afterMs >= 1000 && line.timedOut.afterMs < 2000, String(line.timedOut.afterMs));
});

test('the backend is not marked down by a timeout, and answers the next call', async () => {
  const s = await gw.session(who('matt'));
  assert.equal(P.getBackendStatus().backends.find(b => b.backend === 'quick').state, 'up');
  const res = await s.call('quick__read-command', { command: 'uptime' });
  assert.equal(text(res).backend, 'quick');
});

test("a backend's callTimeoutMs (4 s) lets the same call finish", async () => {
  const s = await gw.session(who('matt'));
  const res = await s.call('patient__run-command', { command: 'sleep:2500' });
  assert.ok(res.result, JSON.stringify(res.error));
  assert.equal(text(res).backend, 'patient');
  const line = await lastCall(s.sessionId);
  assert.equal(line.ok, true);
  assert.equal('timedOut' in line, false);
});

test("an ssh-mcp backend's --timeout (2 s + 5 s grace) lets it finish too", async () => {
  const s = await gw.session(who('matt'));
  const res = await s.call('sshish__run-command', { command: 'sleep:2500' });
  assert.ok(res.result, JSON.stringify(res.error));
});

test('progress restarts the wait: 1.5 s of work reporting every 0.5 s passes a 1 s timeout', async () => {
  const s = await gw.session(who('matt'));
  const res = await s.rpc('tools/call', { name: 'quick__run-command', arguments: { command: 'tick:3:500' }, _meta: { progressToken: 'p1' } });
  assert.ok(res.result, JSON.stringify(res.error));
  const progress = s.transport.notifications.filter(n => n.msg.method === 'notifications/progress');
  assert.ok(progress.length >= 2, 'progress was still relayed');
});

test('the same work without progress times out', async () => {
  const s = await gw.session(who('matt'));
  const res = await s.call('quick__run-command', { command: 'tick:3:500' });
  assert.equal(res.error?.code, -32001);
});

test('progress never carries a call past the maximum total (2 s)', async () => {
  const s = await gw.session(who('matt'));
  const res = await s.rpc('tools/call', { name: 'quick__run-command', arguments: { command: 'tick:8:500' }, _meta: { progressToken: 'p2' } });
  assert.equal(res.error?.code, -32001);
  assert.match(res.error.message, /\(the maximum of 2 s for one call\)/);
  assert.match(res.error.message, /proxy\.toolCallMaxTotalMs/);
  const line = await lastCall(s.sessionId);
  assert.equal(line.timedOut.limit, 'maxTotal');
});

test('a reload that changes only callTimeoutMs applies it without reconnecting the backend', async () => {
  const pidBefore = readFileSync(pidfile, 'utf-8');
  await P.updateBackendConnections({ mcpServers: { ...SERVERS, patient: { ...SERVERS.patient, callTimeoutMs: 1000 } }, proxy: PROXY }, { tools: {} });
  assert.equal(readFileSync(pidfile, 'utf-8'), pidBefore, 'same backend process');
  const s = await gw.session(who('matt'));
  const res = await s.call('patient__run-command', { command: 'sleep:2500' });
  assert.equal(res.error?.code, -32001);
  assert.match(res.error.message, /after 1 s waiting for backend "patient"/);
  assert.equal((await lastCall(s.sessionId)).timedOut.source, 'backend');
});
