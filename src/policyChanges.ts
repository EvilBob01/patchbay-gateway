// What changed in tool_policy.json, for the `tool-policy` audit event
// (policy.ts), and the removal of a deleted account's exemptions (adminApi.ts).
//
// Every change is recorded: who made it (an admin, an AI caller, or a hand edit
// of the file), and what changed, as lines such as
//   people.alice.sshRules: (none) -> "off"
// Objects are compared key by key, arrays as a whole.

const MAX_LINES = 50;
const MAX_LINE = 200;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const show = (v: unknown): string => v === undefined ? '(none)' : JSON.stringify(v);
const cut = (line: string): string => line.length <= MAX_LINE ? line : `${line.slice(0, MAX_LINE - 1)}…`;

function walk(a: unknown, b: unknown, at: string, out: string[]): void {
  if (isObject(a) && isObject(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const k of keys) walk(a[k], b[k], at ? `${at}.${k}` : k, out);
    return;
  }
  if (JSON.stringify(a) === JSON.stringify(b)) return;
  out.push(`${at || '(file)'}: ${show(a)} -> ${show(b)}`);
}

/**
 * The changes from `before` to `after`, one line each. A value that is not an
 * object (a missing or broken file) counts as empty. At most 50 lines of 200
 * characters, then `… and N more`.
 */
export function diffPolicy(before: unknown, after: unknown): string[] {
  const out: string[] = [];
  walk(isObject(before) ? before : {}, isObject(after) ? after : {}, '', out);
  const lines = out.slice(0, MAX_LINES).map(cut);
  if (out.length > MAX_LINES) lines.push(`… and ${out.length - MAX_LINES} more`);
  return lines;
}

/**
 * The policy without the exemptions of a deleted account: its `people` entry
 * and the `trifecta.allow` rules whose `identity` is that name. null when there
 * is nothing to remove. The `users` entry stays: it may hold restrictions, and
 * removing those would widen the access of the next person given the name.
 * "static" is the shared key, not an account, and is never removed here.
 */
export function withoutExemptions(policy: unknown, username: string): unknown | null {
  if (!isObject(policy) || username === 'static') return null;
  let changed = false;
  const next: Record<string, unknown> = { ...policy };
  if (isObject(policy.people) && Object.prototype.hasOwnProperty.call(policy.people, username)) {
    const people = { ...policy.people };
    delete people[username];
    next.people = people;
    changed = true;
  }
  const trifecta = policy.trifecta;
  if (isObject(trifecta) && Array.isArray(trifecta.allow)) {
    const allow = trifecta.allow.filter(r => !(isObject(r) && r.identity === username));
    if (allow.length !== trifecta.allow.length) {
      next.trifecta = { ...trifecta, allow };
      changed = true;
    }
  }
  return changed ? next : null;
}
