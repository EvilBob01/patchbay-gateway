import { describe, expect, it } from 'vitest';
import { DEFAULT_RULES, PolicyEngine } from '../../../src/policy/engine.js';
import { CommandMatcher } from '../../../src/patchbay/command-matcher.js';
import { RuleSetProvider, validateRulesFile, type CustomRule, type RulesFile } from '../../../src/patchbay/rule-set.js';
import { makeProfile } from '../../fixtures/profile.js';

// Patchbay: custom command patterns run inside a time budget; running out of it
// refuses the command (never "no match").

const profile = makeProfile({ role: 'admin', name: 'dev', group: 'dev', approvalPolicy: 'auto' });
const HANGS = '.*'.repeat(9) + '~~';
const COMMAND = 'systemctl status nginx --no-pager';
const LONG = 'kubectl get pods -n prod && docker ps -a && ls /srv/data '.repeat(100).slice(0, 5000);

const custom = (pattern: string, id = 'c1'): CustomRule => ({ id, kind: 'command', pattern, label: `label of ${id}`, enabled: true });
const file = (...rules: CustomRule[]): RulesFile => ({ version: 1, defaults: { custom: rules }, groups: {}, hosts: {} });
function setup(rules: RulesFile) {
  const log: string[] = [];
  const engine = new PolicyEngine(DEFAULT_RULES);
  engine.setRuleSet(new RuleSetProvider({ rules, host: 'h', log: (m) => log.push(m) }));
  return { engine, log };
}
function timed<T>(fn: () => T): { value: T; ms: number } {
  const start = performance.now();
  const value = fn();
  return { value, ms: performance.now() - start };
}

describe('custom command patterns are time-boxed', () => {
  const slow: Array<[string, string, string]> = [
    ['nine .* and a tail', HANGS, COMMAND],
    ['adjacent stars', 'a*'.repeat(12) + 'b', 'echo ' + 'a'.repeat(200)],
    ['a lookahead', '(?=(.*.*.*.*.*.*~))x', LONG],
    ['three .* on a 5,000-character command', '.*.*.*~~', LONG],
  ];
  for (const [name, pattern, command] of slow) {
    it(`${name}: refused within a second, with the rule's normal text and one log line`, () => {
      expect(() => validateRulesFile(file(custom(pattern)))).not.toThrow();
      const { engine, log } = setup(file(custom(pattern)));
      const { value, ms } = timed(() => engine.evaluate(command, profile));
      expect(value.decision).toBe('deny');
      expect(value.reason).toBe('Refused by SSH rule "c1" (from the default list): label of c1. ' +
        'The gateway admin can change this rule on the admin page (SSH rules tab) or in ssh_rules.json.');
      expect(ms).toBeLessThan(1000);
      expect(log).toHaveLength(1);
      expect(log[0]).toContain('"c1"');
      expect(log[0]).not.toContain(command);
    });
  }

  it('the alternation form (a|a)*b is still refused by the validator', () => {
    expect(() => validateRulesFile(file(custom('(a|a)*b')))).toThrow(/\.pattern/);
  });

  it('many slow rules share one budget', () => {
    const { engine, log } = setup(file(...Array.from({ length: 40 }, (_, i) => custom(HANGS, `slow-${i}`))));
    const { value, ms } = timed(() => engine.evaluate(LONG, profile));
    expect(value.decision).toBe('deny');
    expect(ms).toBeLessThan(1000);
    expect(log).toHaveLength(1);
  });

  it('the rule being matched when time runs out is the one named', () => {
    const { engine, log } = setup(file(custom('nomatch', 'quick'), custom(HANGS, 'slow'), custom('systemctl', 'later')));
    expect(engine.evaluate(COMMAND, profile).reason).toContain('"slow"');
    expect(log[0]).toContain('"slow"');
  });

  it('works again after a timeout, and matches exactly like the pattern itself', () => {
    const { engine, log } = setup(file(custom('^terraform\\s+destroy', 'tf'), custom('~~~' + HANGS, 'never-starts')));
    expect(engine.evaluate('terraform destroy', profile).reason).toContain('"tf"');
    expect(engine.evaluate('terraform plan', profile).reason ?? '').not.toContain('SSH rule');
    expect(engine.evaluate('terraform destroy', profile).reason).toContain('"tf"');
    expect(log).toEqual([]);
  });

  it('a pattern that fails while running counts as matched', () => {
    const log: string[] = [];
    const broken = { test: () => { throw new Error('boom'); } } as unknown as RegExp;
    const matcher = new CommandMatcher([{ item: 'r1', id: 'r1', re: broken }], (m) => log.push(m));
    expect(matcher.match('ls')).toBe('r1');
    expect(log).toHaveLength(1);
  });

  it('50 ordinary rules on a 5,000-character command stay far from the budget', () => {
    const forms = ['\\bterraform#\\s+destroy\\b', 'rm\\s+-rf\\s+/data#', 'docker .*prune#', '(foo|bar)#', 'kubectl.*delete.*ns#'];
    const rules = Array.from({ length: 50 }, (_, i) => ({ item: i, id: `r${i}`, re: new RegExp(forms[i % 5].replace('#', String(i))) }));
    const matcher = new CommandMatcher(rules, () => {});
    matcher.match(LONG);
    const { value, ms } = timed(() => { for (let i = 0; i < 9; i++) if (matcher.match(LONG) !== null) return false; return matcher.match(LONG) === null; });
    expect(value).toBe(true);
    expect(ms / 10).toBeLessThan(100);
  });
});

describe('invisible and control characters', () => {
  const rule = (field: 'label' | 'pattern' | 'path', text: string): RulesFile => file(field === 'path'
    ? { id: 'c1', kind: 'write-path', path: `/srv/${text}x`, label: 'ok', enabled: true }
    : { ...custom('ok'), [field]: `a${text}b` });
  const points = [0x00, 0x09, 0x0a, 0x7f, 0x85, 0xad, 0x61c, 0x115f, 0x1160, 0x180e, 0x200b, 0x200d, 0x202e, 0x2028, 0x2029, 0x2060, 0x3164,
    0xd800, 0xe000, 0xfe00, 0xfe0f, 0xfeff, 0xffa0, 0xe0001, 0xe0020, 0xe0100, 0xe01ef, 0xf0000];
  for (const field of ['label', 'pattern', 'path'] as const) {
    it(`${field}: refused, naming the field and the code point, never the character`, () => {
      for (const cp of points) {
        const ch = String.fromCodePoint(cp);
        const hex = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
        let message = '';
        try { validateRulesFile(rule(field, ch)); } catch (e) { message = (e as Error).message; }
        expect(message, hex).toContain(`custom[0].${field}`);
        expect(message, hex).toContain(hex);
        expect(message.includes(ch), hex).toBe(false);
      }
    });
    it(`${field}: visible non-ASCII and unassigned code points pass`, () => {
      for (const ok of ['é', '日本', '😀', 'ß', '\u00a0', '\u0378']) expect(() => validateRulesFile(rule(field, ok)), ok).not.toThrow();
    });
  }
  it('a pattern writes a tab or newline as an escape', () => {
    expect(() => validateRulesFile(file(custom('a\\tb\\nc\\u200b')))).not.toThrow();
  });
  it('a pattern that does not compile is refused without quoting it', () => {
    let message = '';
    try { validateRulesFile(file(custom('(secret-ish'))); } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/custom\[0\]\.pattern: is not a valid regular expression: Unterminated group/);
    expect(message).not.toContain('secret-ish');
  });
});
