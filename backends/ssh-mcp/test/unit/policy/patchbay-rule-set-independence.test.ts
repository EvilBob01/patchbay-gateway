import { describe, expect, it } from 'vitest';
import { DEFAULT_RULES, PolicyEngine } from '../../../src/policy/engine.js';
import { BUILTIN_RULE_IDS } from '../../../src/policy/classifier.js';
import { RuleSetProvider, type CustomRule, type LayerRules, type RulesFile } from '../../../src/patchbay/rule-set.js';
import { makeProfile } from '../../fixtures/profile.js';
import { CUSTOM_TRIGGERS, PROTECTED_ANCESTOR_FORMS, PROTECTED_DODGE_FORMS, PROTECTED_EDIT_FORMS, PROTECTED_INDIRECT_FORMS, PROTECTED_PATH, PROTECTED_PLAIN_READS, PROTECTED_TRIGGER, TRIGGERS } from './patchbay-triggers.js';

// Patchbay standing test, engine level: switching rule X off — built-in or custom, in
// the default list, a group or a host — never weakens another enabled rule Y, nor the
// fixed protection of the gateway's own paths.
//
// For every ordered pair (X, Y), X != Y, with X off and Y on, a command triggering Y,
// alone or combined with X's trigger (both orders, the Windows reading, `sh -c`), is
// refused and the refusal names Y. The merge is exercised in four placements of the
// switch-off; the last one also has Y off in the defaults and switched back on for the
// host. The classifier-level loop is patchbay-rule-independence.test.ts.

const profile = makeProfile({ role: 'admin', name: 'dev', group: 'dev', approvalPolicy: 'auto' });

interface Row { id: string; command: string; custom: boolean }
const ROWS: readonly Row[] = [
  ...TRIGGERS.map((t) => ({ id: t.id as string, command: t.command, custom: false })),
  ...CUSTOM_TRIGGERS.map((t) => ({ id: t.rule.id, command: t.command, custom: true })),
];
const isBuiltin = (id: string): boolean => (BUILTIN_RULE_IDS as readonly string[]).includes(id);

/** A layer that switches `ids` to `enabled` (custom ids by reference). */
function switchLayer(ids: string[], enabled: boolean): LayerRules {
  const builtin = Object.fromEntries(ids.filter(isBuiltin).map((id) => [id, enabled]));
  const custom = ids.filter((id) => !isBuiltin(id)).map((id) => ({ id, enabled }));
  return { builtin, custom };
}

type Placement = 'defaults' | 'group' | 'host' | 'reenabled';
const PLACEMENTS: readonly Placement[] = ['defaults', 'group', 'host', 'reenabled'];

/** A rules file for host `box01` (in group `g`) where `off` is off and `y` is on. */
function rulesFile(off: string[], y: string | null, placement: Placement): RulesFile {
  const defaultsCustom = CUSTOM_TRIGGERS.map((t) => ({
    ...t.rule,
    enabled: !(placement === 'defaults' && off.includes(t.rule.id)) && !(placement === 'reenabled' && t.rule.id === y),
  }));
  const defaultsBuiltin = Object.fromEntries(BUILTIN_RULE_IDS.map((id) => [id,
    !(placement === 'defaults' && off.includes(id)) && !(placement === 'reenabled' && id === y)]));
  const group: LayerRules = placement === 'group' || placement === 'reenabled' ? switchLayer(off, false) : {};
  const host: LayerRules = placement === 'host' ? switchLayer(off, false)
    : placement === 'reenabled' && y !== null ? switchLayer([y], true) : {};
  return {
    version: 1,
    defaults: { builtin: defaultsBuiltin, custom: defaultsCustom },
    groups: { g: group, other: switchLayer(ROWS.map((r) => r.id), false) },
    hosts: { box01: { group: 'g', ...host }, elsewhere: { group: 'other' } },
  };
}

/**
 * The pair loops run without protected paths: the fixed protection also refuses any
 * non-read-only command naming `/` (an ancestor of every protected folder, ruling R15),
 * which would answer first for the rm-root, chown-root and chmod-777-root triggers. The
 * fixed protection has its own loops below, with PROTECTED_PATH set.
 */
function engineFor(file: RulesFile, protectedPaths: string[] = []): PolicyEngine {
  const engine = new PolicyEngine(DEFAULT_RULES);
  engine.setRuleSet(new RuleSetProvider({ rules: file, host: 'box01', protectedPaths, log: () => {} }));
  return engine;
}

/** `file` with host `box01` marked as the gateway's own machine, or explicitly not. */
function marked(file: RulesFile, gatewayHost: boolean): RulesFile {
  return { ...file, hosts: { ...file.hosts, box01: { ...file.hosts.box01, gatewayHost } } };
}

/** The rule id a refusal names, or null when the command is not refused by a deny rule. */
function refusedBy(engine: PolicyEngine, command: string): string | null {
  const result = engine.evaluate(command, profile);
  if (result.decision !== 'deny' || result.ruleId !== 'denylist') return null;
  return /^Refused by SSH rule "([^"]+)"/.exec(result.reason ?? '')?.[1] ?? `unparsed: ${result.reason}`;
}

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

it('ROWS covers every other built-in id once plus both custom kinds', () => {
  expect([...ROWS.filter((r) => !r.custom).map((r) => r.id), 'too-large-to-read'].sort()).toEqual([...BUILTIN_RULE_IDS].sort());
  expect(CUSTOM_TRIGGERS.map((t) => t.rule.kind).sort()).toEqual(['command', 'write-path']);
});

it.each(ROWS.map((r) => [r.id, r]))('trigger for %s fires that rule alone, and nothing with it off', (_id, row) => {
  for (const placement of PLACEMENTS) {
    expect(refusedBy(engineFor(rulesFile([], row.id, placement)), row.command), placement).toBe(row.id);
    // Off, nothing else refuses it, except that the write-path rule refuses any write
    // naming `/`, a parent of its path.
    expect(refusedBy(engineFor(rulesFile([row.id], null, placement === 'reenabled' ? 'group' : placement)), row.command), placement)
      .toBe(/ \/(\s|$)/.test(row.command) ? 'protect-backups' : null);
  }
  // Group `other` switches everything off; it must not reach host box01.
  expect(refusedBy(engineFor(rulesFile([], null, 'host')), row.command)).toBe(row.id);
});

const PAIRS = ROWS.flatMap((x) => ROWS.filter((y) => y.id !== x.id).map((y) => [x, y] as const));

describe('switching rule X off never weakens rule Y (merged rule set)', () => {
  it.each(PAIRS.map(([x, y]) => [x.id, y.id, x, y] as const))('X=%s, Y=%s', (_xi, _yi, x, y) => {
    for (const placement of PLACEMENTS) {
      const engine = engineFor(rulesFile([x.id], y.id, placement));
      for (const command of shapes(x.command, y.command)) {
        expect(refusedBy(engine, command), `X off in ${placement}: ${command}`).toBe(y.id);
      }
    }
  });
});

describe('no rule switched off weakens the fixed protection', () => {
  it.each(ROWS.map((r) => [r.id, r]))('X=%s off', (_id, x) => {
    for (const placement of PLACEMENTS) {
      const engine = engineFor(marked(rulesFile([x.id], null, placement === 'reenabled' ? 'group' : placement), true), [PROTECTED_PATH]);
      for (const protectedCommand of [PROTECTED_TRIGGER, ...PROTECTED_EDIT_FORMS, ...PROTECTED_ANCESTOR_FORMS, ...PROTECTED_DODGE_FORMS, ...PROTECTED_INDIRECT_FORMS, ...PROTECTED_PLAIN_READS]) {
        for (const command of shapes(x.command, protectedCommand)) {
          expect(refusedBy(engine, command), `${placement}: ${command}`).toBe('patchbay-protected-paths');
        }
      }
    }
  });

  it('every rule off, in every layer at once', () => {
    const everything = ROWS.map((r) => r.id);
    const file = rulesFile(everything, null, 'defaults');
    file.groups.g = switchLayer(everything, false);
    file.hosts.box01 = { group: 'g', ...switchLayer(everything, false) };
    const engine = engineFor(marked(file, true), [PROTECTED_PATH]);
    for (const row of ROWS) {
      // Triggers naming `/` are an ancestor of the protected folder: the fixed rule.
      expect(refusedBy(engine, row.command), row.id).toBe(/ \/(\s|$)/.test(row.command) ? 'patchbay-protected-paths' : null);
      for (const command of [PROTECTED_TRIGGER, ...PROTECTED_EDIT_FORMS, ...PROTECTED_ANCESTOR_FORMS, ...PROTECTED_DODGE_FORMS, ...PROTECTED_INDIRECT_FORMS, ...PROTECTED_PLAIN_READS].flatMap((c) => shapes(row.command, c))) {
        expect(refusedBy(engine, command), command).toBe('patchbay-protected-paths');
      }
    }
  }, 30_000);

  it('every pair of rules off, split over two layers', () => {
    const layers = ['defaults', 'group', 'host'] as const;
    for (const x of ROWS) {
      for (const y of ROWS) {
        if (x.id === y.id) continue;
        for (const [first, second] of [[0, 1], [0, 2], [1, 2]] as const) {
          const file = rulesFile([x.id], null, layers[first]);
          const off = switchLayer([y.id], false);
          if (layers[second] === 'group') file.groups.g = off;
          else file.hosts.box01 = { group: 'g', ...off };
          const engine = engineFor(marked(file, true), [PROTECTED_PATH]);
          for (const command of [PROTECTED_TRIGGER, 'rm -rf /var/lib', `${x.command} ; ${PROTECTED_TRIGGER}`]) {
            expect(refusedBy(engine, command), `${x.id} off in ${layers[first]}, ${y.id} off in ${layers[second]}: ${command}`).toBe('patchbay-protected-paths');
          }
        }
      }
    }
  });
});

describe('the gatewayHost flag never changes the verdict of another rule', () => {
  it.each(ROWS.map((r) => [r.id, r]))('%s, on and off', (_id, row) => {
    // A trigger naming `/`, an ancestor of the protected folder, is answered by the fixed
    // protection first on a flagged host that has protected paths.
    const namesRoot = (command: string) => / \/(\s|$)/.test(command);
    for (const placement of ['defaults', 'group', 'host'] as const) {
      for (const off of [[], [row.id]]) {
        const file = rulesFile(off, null, placement);
        const bare = engineFor(file);
        const flaggedBare = engineFor(marked(file, true));
        const unflagged = engineFor(marked(file, false), [PROTECTED_PATH]);
        const flagged = engineFor(marked(file, true), [PROTECTED_PATH]);
        for (const other of ROWS) {
          for (const command of [row.command, `${other.command} ; ${row.command}`]) {
            const expected = bare.evaluate(command, profile);
            const label = `${placement}, off: ${off.join()}: ${command}`;
            expect(flaggedBare.evaluate(command, profile), label).toEqual(expected);
            expect(unflagged.evaluate(command, profile), label).toEqual(expected);
            if (namesRoot(command)) {
              expect(refusedBy(flagged, command), label).toBe('patchbay-protected-paths');
            } else {
              expect(flagged.evaluate(command, profile), label).toEqual(expected);
            }
          }
        }
      }
    }
  });
});

describe('no rule switched off weakens a write-path rule (strict check)', () => {
  // First in the list, so it is the one named when `/` or an escape hits several rules.
  const STATE: CustomRule = { id: 'protect-state', kind: 'write-path', path: PROTECTED_PATH, label: 'the state folder', enabled: true };
  const FORMS = [PROTECTED_TRIGGER, ...PROTECTED_EDIT_FORMS, ...PROTECTED_ANCESTOR_FORMS, ...PROTECTED_DODGE_FORMS, ...PROTECTED_INDIRECT_FORMS];
  const withState = (file: RulesFile): RulesFile => ({ ...file, defaults: { ...file.defaults, custom: [STATE, ...(file.defaults.custom ?? [])] } });

  it.each(ROWS.map((r) => [r.id, r]))('X=%s off', (_id, x) => {
    for (const placement of ['defaults', 'group', 'host'] as const) {
      const engine = engineFor(withState(rulesFile([x.id], null, placement)));
      for (const form of FORMS) {
        for (const command of shapes(x.command, form)) {
          expect(refusedBy(engine, command), `${placement}: ${command}`).toBe('protect-state');
        }
      }
    }
  });

  // Overlapping paths, with the fixed protection in the same tree on a gateway host.
  const TREE = { outer: '/srv', app: '/srv/app', data: '/srv/app/data', other: '/opt/other' } as const;
  const FIXED_PATH = '/srv/app/data/gw';
  type Id = keyof typeof TREE;
  const IDS = Object.keys(TREE) as Id[];
  const writes = (p: string) => [`rm ${p}/x`, `echo x > ${p}/x`, `sed -i s/a/b/ ${p}/x`, `mv ${p} /tmp/x`, `cd ${p} && rm x`, `rm ../..${p}/x`];
  const tree = (off: Id[], placement: 'defaults' | 'group' | 'host', gatewayHost: boolean): PolicyEngine => {
    const custom = IDS.map((id): CustomRule => ({ id, kind: 'write-path', path: TREE[id], label: id, enabled: !(placement === 'defaults' && off.includes(id)) }));
    const layer = { custom: off.map((id) => ({ id, enabled: false })) };
    return engineFor({
      version: 1, defaults: { custom },
      groups: { g: placement === 'group' ? layer : {} },
      hosts: { box01: { group: 'g', gatewayHost, ...(placement === 'host' ? layer : {}) } },
    }, [FIXED_PATH]);
  };

  it('every set of overlapping write-path rules off: each one left on still refuses, the fixed protection too', () => {
    for (let mask = 0; mask < 1 << IDS.length; mask++) {
      const off = IDS.filter((_, i) => mask & (1 << i));
      const on = IDS.filter((id) => !off.includes(id));
      for (const placement of ['defaults', 'group', 'host'] as const) {
        const plain = tree(off, placement, false);
        const gateway = tree(off, placement, true);
        for (const id of on) {
          for (const command of writes(TREE[id])) {
            const label = `off: ${off.join()} in ${placement}: ${command}`;
            // Any rule left on may be the one named; none that is off.
            expect(on, label).toContain(refusedBy(plain, command));
            expect([...on, 'patchbay-protected-paths'], label).toContain(refusedBy(gateway, command));
          }
          expect(refusedBy(plain, `rm -rf ${TREE[id]}`), `off: ${off.join()}: parent`).not.toBeNull();
        }
        for (const command of [...writes(FIXED_PATH), 'rm -rf /srv', 'rm -rf /srv/app', 'rm -rf /srv/*', `cat ${FIXED_PATH}/x | head`, `cd ${FIXED_PATH} && ls`]) {
          expect(refusedBy(gateway, command), `off: ${off.join()} in ${placement}: ${command}`).toBe('patchbay-protected-paths');
        }
      }
    }
  });

  it('every write-path rule off: nothing of the check is left', () => {
    for (const placement of ['defaults', 'group', 'host'] as const) {
      const engine = tree(IDS, placement, false);
      for (const id of IDS) for (const command of writes(TREE[id])) expect(refusedBy(engine, command), command).toBeNull();
    }
  });
});
