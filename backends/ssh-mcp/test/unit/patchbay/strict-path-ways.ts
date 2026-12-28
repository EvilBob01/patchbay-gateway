import { expect } from 'vitest';
import { DEFAULT_RULES, PolicyEngine, type PolicyResource } from '../../../src/policy/engine.js';
import { BUILTIN_RULE_IDS } from '../../../src/policy/classifier.js';
import { RuleSetProvider } from '../../../src/patchbay/rule-set.js';
import { makeProfile } from '../../fixtures/profile.js';

// Patchbay: runs one call against the strict path check in the three ways it can be in
// force, every built-in off: a custom rule, the fixed protection, and both.

const profile = makeProfile({ role: 'admin', name: 'dev', group: 'dev', approvalPolicy: 'auto' });

export type Verdict = 'allow' | 'custom' | 'fixed';

function engineFor(path: string, custom: boolean, fixed: boolean): PolicyEngine {
  const engine = new PolicyEngine(DEFAULT_RULES);
  engine.setRuleSet(new RuleSetProvider({
    host: 'h',
    protectedPaths: [path],
    log: () => {},
    rules: {
      version: 1,
      defaults: {
        builtin: Object.fromEntries(BUILTIN_RULE_IDS.map((id) => [id, false])),
        custom: custom ? [{ id: 'mine', kind: 'write-path', path, label: 'mine', enabled: true }] : [],
      },
      groups: {},
      hosts: { h: { gatewayHost: fixed } },
    },
  }));
  return engine;
}

/** The verdict of each way: a custom rule on `path`, the fixed protection of it, both. */
export function verdicts(path: string): (command: string, resource?: PolicyResource) => { custom: Verdict; fixed: Verdict; both: Verdict } {
  const engines = { custom: engineFor(path, true, false), fixed: engineFor(path, false, true), both: engineFor(path, true, true) };
  const one = (engine: PolicyEngine, command: string, resource: PolicyResource): Verdict => {
    const { reason, ruleId } = engine.evaluate(command, profile, resource);
    if (ruleId !== 'denylist') return 'allow';
    return reason?.startsWith('Refused by SSH rule "mine"') ? 'custom' : 'fixed';
  };
  return (command, resource = {}) => ({
    custom: one(engines.custom, command, resource), fixed: one(engines.fixed, command, resource), both: one(engines.both, command, resource),
  });
}

export const REFUSED = { custom: 'custom', fixed: 'fixed', both: 'fixed' } as const;
export const ALLOWED = { custom: 'allow', fixed: 'allow', both: 'allow' } as const;
/** Allowed by a custom rule only; the fixed protection stays strict. */
export const READ = { custom: 'allow', fixed: 'fixed', both: 'fixed' } as const;

export function expectAll(path: string, commands: readonly string[], want: ReturnType<ReturnType<typeof verdicts>>): void {
  const of = verdicts(path);
  for (const command of commands) expect(of(command), command).toEqual(want);
}

export function expectUploads(path: string, targets: readonly string[], want: ReturnType<ReturnType<typeof verdicts>>): void {
  const of = verdicts(path);
  for (const remotePath of targets) expect(of('sftp:upload f', { remotePath, remoteWrite: true }), `upload ${remotePath}`).toEqual(want);
}
