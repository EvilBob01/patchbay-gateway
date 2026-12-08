// Helpers for the protocol-era tests: SDK 2.4 clients in each negotiation
// mode, an SDK 1.x client, and raw 2026-07-28 requests (for wire details the
// client hides: headers, resultType, cache hints, error codes).
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Client as V1Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as V1Transport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export const MODERN = '2026-07-28';

/** Mode names for the era matrix: SDK 2.4 `auto`, pinned 2026-07-28, `legacy`, and an SDK 1.x client. */
export const MODES = {
  auto: { mode: 'auto' },
  pinned: { mode: { pin: MODERN } },
  legacy: { mode: 'legacy' },
};

/** Connect an SDK 2.4 client in `mode` ('auto' | 'pinned' | 'legacy'), or an SDK 1.x client ('v1'). */
export async function connect(base, mode, headers = {}) {
  const url = new URL(base + '/mcp');
  if (mode === 'v1') {
    const client = new V1Client({ name: 'era-test-v1', version: '0' });
    const transport = new V1Transport(url, { requestInit: { headers } });
    await client.connect(transport);
    return { client, transport, era: 'legacy', close: () => client.close().catch(() => {}) };
  }
  const client = new Client({ name: `era-test-${mode}`, version: '0' }, { versionNegotiation: MODES[mode] });
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  await client.connect(transport);
  return { client, transport, era: client.getProtocolEra(), close: () => client.close().catch(() => {}) };
}

const ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'raw-era-test', version: '0' },
};

let rawId = 0;
/**
 * One raw 2026-07-28 POST /mcp. `name` sets Mcp-Name (tools/call, prompts/get,
 * resources/read); `headers` adds or overrides headers. Returns status,
 * headers and the parsed JSON-RPC body (or SSE frames' last message).
 */
export async function rawModern(base, method, params = {}, { headers = {}, name, meta = {} } = {}) {
  const id = ++rawId;
  const res = await fetch(base + '/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MODERN, 'mcp-method': method, ...(name !== undefined ? { 'mcp-name': name } : {}), ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: { ...ENVELOPE, ...meta } } }),
  });
  const text = await res.text();
  let body = null;
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    const datas = [...text.matchAll(/^data: (.*)$/gm)].map(m => JSON.parse(m[1]));
    body = datas.find(d => d.id === id) ?? datas.at(-1) ?? null;
  } else {
    try { body = JSON.parse(text); } catch { body = null; }
  }
  return { status: res.status, headers: res.headers, body, text };
}

/** Every audit line the gateway wrote (tools-call-*.jsonl), parsed, oldest first. */
export function auditLines(dir) {
  const auditDir = path.join(dir, 'audit');
  if (!existsSync(auditDir)) return [];
  return readdirSync(auditDir).filter(f => f.endsWith('.jsonl')).sort()
    .flatMap(f => readFileSync(path.join(auditDir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)));
}

/** Poll until `fn()` is truthy (audit lines are written asynchronously). */
export async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise(r => setTimeout(r, 50));
  }
}
