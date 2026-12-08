// Health probes against a backend spoken to as MCP 2026-07-28. That protocol
// removed ping, and the SDK refuses it locally (MethodNotSupportedByProtocolVersion),
// so the probe must fall back to tools/list like it does for a backend that
// answers ping with "method not found". Before this fix every probe failed and
// such a backend was marked DOWN and reconnected in a loop (seen live with a
// 2026-era Python backend on a test gateway, 2026-11-30).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttpGateway } from './fixtures/httpGateway.mjs';

const here = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const node = (file, ...args) => ({ type: 'stdio', command: process.execPath, args: [path.join(here, file), ...args] });

const gw = await startHttpGateway({
  ALLOWED_KEYS: 'k1',
  MCP_BACKEND_PROBE_INTERVAL_S: '0.3',
  MCP_BACKEND_PROBE_FAILURES: '2',
  MCP_BACKEND_PROBE_TIMEOUT_MS: '2000',
}, {
  prefix: 'modern-probe-',
  mcpServers: {
    neu: node('modern-backend.mjs', '--name=neu'),
    old: node('fake-backend.mjs', '--name=old'),
  },
});
after(() => gw.stop());

test('a 2026-07-28 backend is probed with tools/list and stays up', async () => {
  assert.match(gw.output(), /Backend "neu" speaks MCP 2026-07-28/);
  // Many probe rounds at 0.3 s; two misses in a row would mark it down.
  await new Promise(r => setTimeout(r, 3000));
  const out = gw.output();
  assert.doesNotMatch(out, /Backend "neu": health probe failed/, 'no failed probe for the 2026-07-28 backend');
  assert.doesNotMatch(out, /Backend "neu" is DOWN/);
  assert.doesNotMatch(out, /Backend "old": health probe failed/, 'the 2025-era backend is still pinged fine');
  const ready = await fetch(`${gw.base}/readyz`).then(r => r.json());
  assert.equal(ready.ready, true);
});
