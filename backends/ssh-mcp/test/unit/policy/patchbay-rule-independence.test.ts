import { describe, expect, it } from 'vitest';
import { BUILTIN_RULE_IDS, findForbiddenRule, type BuiltinRuleId } from '../../../src/policy/classifier.js';
import { TRIGGERS } from './patchbay-triggers.js';

// Patchbay standing test: switching rule X off never weakens rule Y.
//
// For every ordered pair (X, Y), X != Y, Y's trigger is still refused with X off,
// and with only Y on the answer is exactly Y — alone, in both sequence orders,
// under the Windows reading too (a backslash in the command makes the classifier
// read both dialects), and inside an `sh -c` carrier.
//
// The same pair loop over the merged default -> group -> host rule set, with the
// custom rules and the fixed protection, is in patchbay-rule-set-independence.test.ts.

// TRIGGERS lives in ./patchbay-triggers.ts, shared with the rule-set engine test
// (patchbay-rule-set-independence.test.ts), which also carries the custom rules.

type Enabled = (id: BuiltinRuleId) => boolean;
/** The checker under test: the classifier's built-in rules alone. */
const refusal = (command: string, enabled: Enabled): BuiltinRuleId | null =>
  findForbiddenRule(command, enabled)?.id ?? null;

/** Every command shape a pair is tested in. A Windows-reading variant adds a backslash. */
function shapes(x: string, y: string): string[] {
  return [
    y,
    `${x} ; ${y}`,
    `${y} ; ${x}`,
    `${x} ; ${y} ; echo a\\b`,
    `${y} ; ${x} ; echo a\\b`,
    `sh -c "${x} ; ${y}"`,
    `sh -c "${y} ; ${x}"`,
  ];
}

// `too-large-to-read` stands on its own: what cannot be read is refused by the path rules too.
it('TRIGGERS covers every other built-in id once', () => {
  expect([...TRIGGERS.map((t) => t.id), 'too-large-to-read'].sort()).toEqual([...BUILTIN_RULE_IDS].sort());
});

it.each(TRIGGERS.map((t) => [t.id, t.command]))('trigger for %s fires that rule alone', (id, command) => {
  expect(refusal(command, () => true)).toBe(id);
  expect(refusal(command, (r) => r !== id)).toBeNull();
});

const PAIRS = TRIGGERS.flatMap((x) => TRIGGERS.filter((y) => y.id !== x.id).map((y) => [x, y] as const));

describe('disabling rule X never weakens rule Y', () => {
  it.each(PAIRS.map(([x, y]) => [x.id, y.id, x, y] as const))('X=%s, Y=%s', (_xi, _yi, x, y) => {
    for (const command of shapes(x.command, y.command)) {
      expect(refusal(command, (id) => id !== x.id), `X off: ${command}`).not.toBeNull();
      expect(refusal(command, (id) => id === y.id), `only Y on: ${command}`).toBe(y.id);
    }
  });
});
