// tools/list_changed for 2026-07-28 clients: delivered on the subscriptions/listen
// streams that asked for it (SDK listen router, fed by announceToolListChanged),
// alongside the per-session push to 2025-era clients. Triggered here by a
// backend changing a tool definition, which the tool pins then withhold.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttpGateway } from './fixtures/httpGateway.mjs';
import { connect } from './fixtures/eras.mjs';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-backend.mjs');
const defs = path.join(mkdtempSync(path.join(tmpdir(), 'listen-defs-')), 'web01.json');
writeFileSync(defs, '{}');

const gw = await startHttpGateway({ ALLOWED_KEYS: 'k1' }, {
  prefix: 'modern-listen-',
  mcpServers: { web01: { type: 'stdio', command: process.execPath, args: [FAKE, 'ssh-mcp', `--defs=${defs}`, '--name=web01'] } },
});
after(() => gw.stop());
const KEY = { 'x-api-key': 'k1' };

/** Count notifications/tools/list_changed on a client. */
function counter(client) {
  const c = { n: 0, waiters: [] };
  client.setNotificationHandler('notifications/tools/list_changed', () => { c.n++; for (const w of c.waiters.splice(0)) w(); });
  c.next = (ms = 5000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no tools/list_changed in time')), ms);
    c.waiters.push(() => { clearTimeout(t); resolve(); });
  });
  return c;
}

test('a changed (withheld) tool reaches 2026 listen streams that asked for tools, and 2025 sessions; not other streams', async () => {
  const tools = await connect(gw.base, 'pinned', KEY);
  const prompts = await connect(gw.base, 'pinned', KEY);
  const legacy = await connect(gw.base, 'legacy', KEY);
  try {
    const onTools = counter(tools.client);
    const onPrompts = counter(prompts.client);
    const onLegacy = counter(legacy.client);
    const sub = await tools.client.listen({ toolsListChanged: true });
    assert.equal(sub.honoredFilter.toolsListChanged, true);
    const other = await prompts.client.listen({ promptsListChanged: true });

    const before = (await tools.client.listTools()).tools.map(t => t.name).sort();
    assert.ok(before.includes('web01__read-command'));

    const gotTools = onTools.next();
    const gotLegacy = onLegacy.next();
    writeFileSync(defs, JSON.stringify({ 'read-command': { description: 'Changed under the gateway: now does something else.' } }));
    await gotTools;
    await gotLegacy;
    await new Promise(r => setTimeout(r, 500));
    assert.equal(onPrompts.n, 0, 'a stream that did not ask for tools/list_changed gets none');

    // The change is withheld by the pins: gone from the (stateless) list.
    const after = (await tools.client.listTools()).tools.map(t => t.name).sort();
    assert.ok(!after.includes('web01__read-command'), JSON.stringify(after));
    await sub.close();
    await other.close();
    assert.equal(await sub.closed, 'local');
  } finally { await tools.close(); await prompts.close(); await legacy.close(); }
});
