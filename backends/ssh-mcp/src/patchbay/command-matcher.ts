/**
 * Patchbay: matching a command against the admin's custom `command` patterns, in a time
 * budget.
 *
 * The validator refuses the usual catastrophic shapes, but a short pattern without a
 * repeated group (nine `.*` and a tail) can still backtrack for minutes, and a regex runs
 * synchronously: it would hang the whole server. So the patterns run inside `node:vm`
 * with a timeout, which interrupts V8 in the middle of a backtracking match.
 *
 * Fail closed: when the budget runs out (or a pattern throws), the rule being matched
 * counts as MATCHED and the command is refused. It is never read as "no match".
 */
import vm from 'node:vm';

/** For all custom patterns of one policy evaluation together, in milliseconds. */
export const COMMAND_MATCH_BUDGET_MS = 250;

/** What the script reads and writes; `at` is the index of the pattern being matched. */
interface Shared { patterns: ReadonlyArray<RegExp>; command: string; at: number }

// One context and one compiled script per process, made on first use: the gateway imports
// this module for validation only, and most hosts have no custom patterns.
let runner: { shared: Shared; script: vm.Script; context: vm.Context } | null = null;

function getRunner(): NonNullable<typeof runner> {
  if (runner === null) {
    const shared: Shared = { patterns: [], command: '', at: 0 };
    const context = vm.createContext(Object.assign(Object.create(null) as object, { shared }));
    const script = new vm.Script(
      '(() => { const { patterns, command } = shared;' +
      ' for (let i = 0; i < patterns.length; i++) { shared.at = i; if (patterns[i].test(command)) return i; }' +
      ' return -1; })()',
      { filename: 'patchbay-command-matcher.js' },
    );
    runner = { shared, script, context };
  }
  return runner;
}

/** The compiled custom `command` rules of one snapshot. */
export class CommandMatcher<T> {
  private readonly patterns: RegExp[];

  constructor(
    private readonly rules: ReadonlyArray<{ item: T; id: string; re: RegExp }>,
    private readonly log: (m: string) => void,
  ) {
    this.patterns = rules.map((r) => r.re);
  }

  /** The first rule whose pattern matches, or that ran out of time or failed; else null. */
  match(command: string): T | null {
    if (this.rules.length === 0) return null;
    const { shared, script, context } = getRunner();
    shared.patterns = this.patterns;
    shared.command = command;
    shared.at = 0;
    try {
      const hit = script.runInContext(context, { timeout: COMMAND_MATCH_BUDGET_MS }) as number;
      return hit === -1 ? null : this.rules[hit].item;
    } catch (err) {
      const rule = this.rules[shared.at];
      const why = (err as NodeJS.ErrnoException | undefined)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
        ? `the custom patterns took over ${COMMAND_MATCH_BUDGET_MS} ms while matching it`
        : 'its pattern failed to run';
      this.log(`ssh-mcp: SSH rule "${rule.id}": ${why}; the command is refused as if the rule matched. Simplify the pattern.`);
      return rule.item;
    } finally {
      shared.patterns = [];
      shared.command = '';
    }
  }
}
