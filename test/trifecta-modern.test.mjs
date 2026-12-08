// Lethal trifecta for 2026-07-28 (stateless) callers, unit level: per-identity
// keys, the sliding idle window, the mode for these callers, the
// "trifecta.modern" config section, and the admin view/reset/sweep.
import test from 'node:test';
import assert from 'node:assert/strict';

const T = await import('../build/trifecta.js');
const { checkTrifecta, compileTrifecta, effectiveModernMode, modernTrifectaKey, listWindowedTrifecta, resetWindowedTrifecta,
  sweepWindowedTrifecta, sessionAxes, TRIFECTA_BLOCKED_CODE } = T;

const alice = { kind: 'user', username: 'alice', source: 'users.json' };
const cfg = compileTrifecta({
  classify: {
    'inbox/*': { untrustedContent: true, privateData: false, externalComm: false },
    'vault/*': { privateData: true, untrustedContent: false, externalComm: false },
    'net/*': { externalComm: true, privateData: false, untrustedContent: false },
  },
});
const MIN = 60_000;
const win = (now, extra = {}) => ({ idleMs: 30 * MIN, mode: 'enforce', now, ...extra });

test('keys: named callers get modern:<kind>:<user>; anonymous and unknown get none', () => {
  assert.equal(modernTrifectaKey(alice), 'modern:user:alice');
  assert.equal(modernTrifectaKey({ kind: 'static', username: 'static', source: 'env' }), 'modern:static:static');
  assert.equal(modernTrifectaKey({ kind: 'anonymous', username: 'anonymous', source: 'none' }), undefined);
  assert.equal(modernTrifectaKey({ kind: 'unknown', username: 'unknown', source: 'none' }), undefined);
});

test('an unknown 2026 caller has no key: a classified call fails closed', () => {
  const d = checkTrifecta(undefined, { kind: 'unknown', username: 'unknown', source: 'none' }, 'vault', 'get', cfg, win(0));
  assert.equal(d.allowed, false);
  assert.equal(d.detail.reason, 'no-state-key');
});

test('separate requests of one identity accumulate; the completing call is refused with the window in the message', () => {
  const key = 'modern:user:w1';
  const t0 = 1_000_000;
  assert.equal(checkTrifecta(key, alice, 'inbox', 'read', cfg, win(t0)).allowed, true);
  assert.equal(checkTrifecta(key, alice, 'vault', 'get', cfg, win(t0 + MIN)).allowed, true);
  const d = checkTrifecta(key, alice, 'net', 'post', cfg, win(t0 + 2 * MIN));
  assert.equal(d.allowed, false);
  assert.deepEqual(d.detail.completing, ['externalComm']);
  assert.match(d.message, /clears after 30 minute\(s\)/);
  assert.doesNotMatch(d.message, /new session/);
  assert.equal(TRIFECTA_BLOCKED_CODE, -32010);
});

test('the window is sliding: state clears only after idleMs with no classified call; a refused call keeps it alive', () => {
  const key = 'modern:user:w2';
  const t0 = 5_000_000;
  checkTrifecta(key, alice, 'inbox', 'read', cfg, win(t0));
  checkTrifecta(key, alice, 'vault', 'get', cfg, win(t0 + 20 * MIN));
  // 29 min after the last call: still held, and the refused call restarts the clock.
  assert.equal(checkTrifecta(key, alice, 'net', 'post', cfg, win(t0 + 49 * MIN)).allowed, false);
  assert.equal(checkTrifecta(key, alice, 'net', 'post', cfg, win(t0 + 78 * MIN)).allowed, false);
  // 31 idle minutes after that: forgotten, the same call passes.
  assert.equal(checkTrifecta(key, alice, 'net', 'post', cfg, win(t0 + 109 * MIN)).allowed, true);
  assert.deepEqual(sessionAxes(key), ['externalComm']);
});

test('a call with no axis neither keeps the window alive nor creates state', () => {
  const key = 'modern:user:w3';
  const plain = compileTrifecta({ classify: { 'docs/*': { privateData: false, untrustedContent: false, externalComm: false } } });
  checkTrifecta(key, alice, 'docs', 'search', plain, win(0));
  assert.equal(listWindowedTrifecta(0).some(s => s.key === key), false);
});

test('mode for 2026 callers: trifecta.modern.mode, never stricter than the top-level mode; default enforce', () => {
  assert.equal(effectiveModernMode(compileTrifecta(undefined)), 'enforce');
  assert.equal(effectiveModernMode(compileTrifecta({ modern: { mode: 'monitor' } })), 'monitor');
  assert.equal(effectiveModernMode(compileTrifecta({ mode: 'monitor' })), 'monitor');
  assert.equal(effectiveModernMode(compileTrifecta({ mode: 'monitor', modern: { mode: 'enforce' } })), 'monitor');
  assert.equal(effectiveModernMode(compileTrifecta({ mode: 'off', modern: { mode: 'enforce' } })), 'off');
  const key = 'modern:user:w4';
  checkTrifecta(key, alice, 'inbox', 'read', cfg, win(0, { mode: 'monitor' }));
  checkTrifecta(key, alice, 'vault', 'get', cfg, win(0, { mode: 'monitor' }));
  const d = checkTrifecta(key, alice, 'net', 'post', cfg, win(0, { mode: 'monitor' }));
  assert.equal(d.allowed, true);
  assert.equal(d.detail.blocked, false);
});

test('config: trifecta.modern takes mode and idleMinutes (1..1440, default 30); anything else is refused', () => {
  assert.equal(compileTrifecta(undefined).modern.idleMinutes, 30);
  assert.equal(compileTrifecta({ modern: { idleMinutes: 45 } }).modern.idleMinutes, 45);
  for (const bad of [{ idleMinutes: 0 }, { idleMinutes: 1441 }, { idleMinutes: 2.5 }, { idleMinutes: '30' }, { mode: 'block' }, { window: 30 }]) {
    assert.throws(() => compileTrifecta({ modern: bad }), /trifecta\.modern/, JSON.stringify(bad));
  }
});

test('admin view lists live 2026 state only; reset clears one modern key and refuses others; the sweep forgets expired state', () => {
  const t0 = 9_000_000;
  checkTrifecta('modern:user:carol', alice, 'inbox', 'read', cfg, win(t0));
  checkTrifecta('session-uuid-1', alice, 'inbox', 'read', cfg); // a 2025 session: not windowed, never listed
  const listed = listWindowedTrifecta(t0 + MIN);
  const carol = listed.find(s => s.key === 'modern:user:carol');
  assert.deepEqual(carol.axes, [{ axis: 'untrustedContent', via: 'inbox__read' }]);
  assert.equal(carol.expiresAt, new Date(t0 + 30 * MIN).toISOString());
  assert.ok(!listed.some(s => s.key === 'session-uuid-1'));
  assert.equal(resetWindowedTrifecta('session-uuid-1'), undefined, 'only modern keys can be reset');
  assert.deepEqual(resetWindowedTrifecta('modern:user:carol'), ['untrustedContent']);
  assert.equal(resetWindowedTrifecta('modern:user:carol'), undefined);
  checkTrifecta('modern:user:dave', alice, 'inbox', 'read', cfg, win(t0));
  assert.ok(sweepWindowedTrifecta(t0 + 31 * MIN) >= 1);
  assert.deepEqual(sessionAxes('modern:user:dave'), []);
  assert.deepEqual(sessionAxes('session-uuid-1'), ['untrustedContent'], 'the sweep leaves 2025 sessions alone');
});
