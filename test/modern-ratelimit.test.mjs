// tools/call rate limit on the 2026-07-28 path: same limiter and error as
// 2025-era sessions (-32011); anonymous callers have no session to key on, so
// they are keyed by client IP; named callers by identity, as before.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttpGateway } from './fixtures/httpGateway.mjs';
import { connect, auditLines, until } from './fixtures/eras.mjs';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-backend.mjs');
const gw = await startHttpGateway({ MCP_RATE_LIMIT_TOOL_CALL_BURST: '2', MCP_RATE_LIMIT_TOOL_CALL_PER_MINUTE: '1' }, {
  prefix: 'modern-ratelimit-',
  mcpServers: { web01: { type: 'stdio', command: process.execPath, args: [FAKE, 'ssh-mcp', '--name=web01'] } },
});
after(() => gw.stop());

test('anonymous 2026 callers share one bucket per client IP, across connections; -32011 with retry data', async () => {
  const results = [];
  for (let i = 0; i < 3; i++) {
    const c = await connect(gw.base, 'pinned', {});
    try {
      results.push(await c.client.callTool({ name: 'web01__read-command', arguments: { command: 'id' } }).then(() => 'ok', e => e));
    } finally { await c.close(); }
  }
  assert.deepEqual(results.slice(0, 2), ['ok', 'ok']);
  assert.equal(results[2].code, -32011);
  assert.equal(results[2].data.scope, 'tools/call');
  const line = await until(() => auditLines(gw.dir).find(l => l.event === 'rate-limit' && l.scope === 'tools/call'));
  assert.equal(line.era, 'modern');
  assert.equal(line.sessionId, null);
  // (The audit line does not carry the bucket key. Three separate connections
  // sharing one bucket is what shows it is not per connection; per-IP rather
  // than one global bucket is rateKey(identity, "ip:<addr>"), not testable
  // from a single loopback address.)
});
