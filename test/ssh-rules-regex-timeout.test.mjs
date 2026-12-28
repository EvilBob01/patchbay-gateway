// The bundled ssh-mcp's time budget for custom command patterns, on the Node
// version this gateway runs on (its own suite needs a newer one): V8 must
// really interrupt a backtracking match, and the command must then be refused.
//
//   node --test test/ssh-rules-regex-timeout.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

const SCRIPT = `
  const { PolicyEngine, DEFAULT_RULES } = await import(process.env.ENGINE);
  const { RuleSetProvider } = await import(process.env.RULES);
  const { patterns, command } = JSON.parse(process.env.CASE);
  const log = [];
  const engine = new PolicyEngine(DEFAULT_RULES);
  engine.setRuleSet(new RuleSetProvider({ host: 'h', log: (m) => log.push(m), rules: { version: 1, groups: {}, hosts: {},
    defaults: { custom: patterns.map((pattern, i) => ({ id: 'c' + i, kind: 'command', pattern, label: 'custom', enabled: true })) } } }));
  const start = performance.now();
  const r = engine.evaluate(command, { name: 'dev', host: 'h', role: 'admin', group: 'dev', approvalPolicy: 'auto', readOnly: false });
  console.log(JSON.stringify({ decision: r.decision, reason: r.reason, ms: performance.now() - start, log }));
`;
const built = (p) => new URL('../backends/ssh-mcp/build/' + p, import.meta.url).href;
/** In a child process, so a match that is not interrupted fails the test instead of hanging it. */
function evaluate(patterns, command) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', SCRIPT], { encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, SSH_MCP_DISABLE_MAIN: '1', ENGINE: built('policy/engine.js'), RULES: built('patchbay/rule-set.js'), CASE: JSON.stringify({ patterns, command }) } });
  assert.equal(r.status, 0, `status ${r.status}, signal ${r.signal}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}
const SLOW = '.*'.repeat(9) + '~~';

test(`a backtracking pattern is interrupted and the command refused (${process.version})`, () => {
  for (const [patterns, command] of [
    [[SLOW], 'systemctl status nginx --no-pager'],
    [['a*'.repeat(12) + 'b'], 'echo ' + 'a'.repeat(200)],
    [['.*.*.*~~'], 'echo ' + 'x'.repeat(4995)],
    [Array(40).fill(SLOW), 'systemctl status nginx --no-pager'],
  ]) {
    const r = evaluate(patterns, command);
    assert.equal(r.decision, 'deny');
    assert.match(r.reason, /^Refused by SSH rule "c0" /);
    assert.ok(r.ms < 1500, `${r.ms} ms`);
    assert.equal(r.log.length, 1);
  }
});

test('an ordinary command passes ordinary patterns', () => {
  const r = evaluate(['^terraform\\s+destroy', 'docker .*prune'], 'uptime');
  assert.equal(r.decision, 'allow', r.reason);
  assert.deepEqual(r.log, []);
});
