// Admin login throttle (src/httpAuth.ts createLoginThrottle). Its blocking rule
// is unchanged; what is new is that IPs which never come back are forgotten
// (sweep) and the map has a size cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUILD, startHttpGateway, PASSWORD } from './fixtures/httpGateway.mjs';

const A = await import(pathToFileURL(path.join(BUILD, 'httpAuth.js')).href);

function clocked(opts) {
  let t = 1_000_000;
  const th = A.createLoginThrottle({ ...opts, now: () => t });
  return { th, advance: (ms) => { t += ms; } };
}

test('blocks after maxAttempts failures within the window, until the window ends', () => {
  const { th, advance } = clocked({ maxAttempts: 3, windowMs: 60_000 });
  for (let i = 0; i < 3; i++) { assert.equal(th.check('1.1.1.1'), null); th.fail('1.1.1.1'); }
  const blocked = th.check('1.1.1.1');
  assert.deepEqual(blocked, { retryAfterMs: 60_000, count: 3 });
  assert.equal(th.check('2.2.2.2'), null, 'per IP');
  advance(59_999);
  assert.equal(th.check('1.1.1.1').retryAfterMs, 1);
  advance(1);
  assert.equal(th.check('1.1.1.1'), null, 'window over');
  assert.equal(th.size(), 0, 'expired record dropped on return');
});

test('a successful login clears the record', () => {
  const { th } = clocked({ maxAttempts: 2, windowMs: 60_000 });
  th.fail('1.1.1.1');
  th.succeed('1.1.1.1');
  th.fail('1.1.1.1');
  assert.equal(th.check('1.1.1.1'), null, 'counting restarted');
});

test('IPs that never come back are forgotten by sweep()', () => {
  const { th, advance } = clocked({ maxAttempts: 3, windowMs: 60_000 });
  for (let i = 0; i < 50; i++) th.fail(`192.0.2.${i}`);
  advance(30_000);
  th.fail('198.51.100.1');
  assert.equal(th.size(), 51);
  advance(30_000);
  th.sweep();
  assert.equal(th.size(), 1, 'only the record still inside its window is kept');
  advance(30_000);
  th.sweep();
  assert.equal(th.size(), 0);
});

test('the map is capped: a new IP past the cap evicts the oldest record, never a live one if an expired one exists', () => {
  const { th, advance } = clocked({ maxAttempts: 3, windowMs: 60_000, maxEntries: 3 });
  th.fail('a');
  advance(61_000);
  th.fail('b'); th.fail('c');
  th.fail('d'); // full: the sweep drops expired 'a' first
  assert.equal(th.size(), 3);
  for (let i = 0; i < 3; i++) th.fail('b');
  assert.ok(th.check('b'), 'b blocked');
  th.fail('e'); // full, nothing expired: oldest ('b') evicted
  assert.equal(th.size(), 3);
  assert.equal(th.check('b'), null);
  assert.equal(A.LOGIN_THROTTLE_MAX_ENTRIES, 10_000);
});

test('HTTP: the login endpoint still answers 429 with Retry-After after too many failures', async (t) => {
  const gw = await startHttpGateway({ ENABLE_ADMIN_UI: 'true', ADMIN_PASSWORD: PASSWORD, ADMIN_LOGIN_MAX_ATTEMPTS: '3' }, { prefix: 'login-throttle-' });
  t.after(gw.stop);
  for (let i = 0; i < 3; i++) assert.equal((await gw.login('wrong-password')).status, 401);
  const blocked = await gw.login(); // even the right password
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '900');
  assert.match(blocked.json.error, /Try again in 15 minute/);
});
