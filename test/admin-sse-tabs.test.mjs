// Admin live-update stream (/admin/sse/updates), several per login (src/adminApi.ts).
// It used to be one stream per Express session: a second tab replaced the
// first, and closing either removed the entry, so install-runner output went
// nowhere while another tab was still open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';

test('two tabs of one login both get install-runner events; closing one keeps the other', async (t) => {
  const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD, PATCHBAY_ENABLE_INSTALL_RUNNER: 'true' }, { prefix: 'admin-sse-' });
  t.after(gw.stop);
  assert.equal((await gw.login()).status, 200);

  const tabA = await gw.openStream('/admin/sse/updates');
  const tabB = await gw.openStream('/admin/sse/updates');
  assert.equal(tabA.status, 200);
  assert.equal(tabB.status, 200);
  await tabA.waitFor('connected');
  await tabB.waitFor('connected');

  // Both open: an install for an unknown key reports its error on both.
  assert.equal((await gw.request('POST', '/admin/server/install/not-configured', {})).status, 200);
  const [a, b] = await Promise.all([tabA.waitFor('install_error'), tabB.waitFor('install_error')]);
  assert.match(a.data, /not-configured/);
  assert.match(b.data, /not-configured/);

  // Close the first tab: the second still receives the output.
  await tabA.close();
  await new Promise(r => setTimeout(r, 200)); // let the server see the close
  const before = tabB.frames.filter(f => f.event === 'install_error').length;
  assert.equal((await gw.request('POST', '/admin/server/install/other-missing', {})).status, 200);
  const deadline = Date.now() + 5000;
  while (tabB.frames.filter(f => f.event === 'install_error').length === before && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }
  const last = tabB.frames.filter(f => f.event === 'install_error').at(-1);
  assert.equal(tabB.frames.filter(f => f.event === 'install_error').length, before + 1, 'tab B got the second install_error');
  assert.match(last.data, /other-missing/);
  assert.doesNotMatch(gw.output(), /No active admin SSE connection found/);
  await tabB.close();
});

test('the keep-alive is an event a page can see', { timeout: 60_000 }, async (t) => {
  // The interval of 25 s, shortened in the gateway's own process.
  const preload = `const real = globalThis.setInterval; globalThis.setInterval = (fn, ms, ...a) => real(fn, ms === 25000 ? 50 : ms, ...a);`;
  const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD,
    NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}` }, { prefix: 'admin-sse-' });
  t.after(gw.stop);
  assert.equal((await gw.login()).status, 200);
  const tab = await gw.openStream('/admin/sse/updates');
  // Without data a browser does not deliver an event.
  assert.equal((await tab.waitFor('keep_alive')).data, '{}');
  await tab.close();
});
