// The `people` section of tool_policy.json: limits the admin can lift for one
// person.
//
//   "people": {
//     "alice":  { "sshRules": "off", "rateLimit": "off" },
//     "static": { "rateLimit": "off" }
//   }
//
// A name is a user name from users.json, or "static" for the shared key
// (ALLOWED_TOKENS / ALLOWED_KEYS). "static" means the shared key only: an
// account that happens to be named "static" gets nothing from it. Unknown and
// anonymous callers are never exempt. A missing person or key means "on".
//
// - sshRules "off": the bundled ssh-mcp skips its built-in and custom SSH rules
//   for this person's calls (sshCallMeta.ts). Nothing else is lifted.
// - rateLimit "off": the tools/call and HTTP rate limits skip this person
//   (toolHandlers.ts, httpRateLimit.ts).
//
// The trifecta switch is not here: it is `trifecta.allow` with an `identity`
// (trifecta.ts), which already existed.
//
// Top level, never inside "users": older versions reject unknown keys there and
// then block everyone.
import type { CallerIdentity } from './identity.js';

/** Which limits apply to a caller. `true` = the limit applies. */
export type PersonLimits = Readonly<{ sshRules: boolean; rateLimit: boolean }>;

/** Everyone without an entry: every limit applies. */
export const ALL_LIMITS: PersonLimits = Object.freeze({ sshRules: true, rateLimit: true });

const KEYS = ['sshRules', 'rateLimit'] as const;

/** Validate the `people` section; throws a readable message. Returns the lookup. */
export function compilePeople(raw: unknown): (identity: CallerIdentity) => PersonLimits {
  if (raw === undefined) return () => ALL_LIMITS;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('people: must be an object');
  // A Map, so a person called "constructor" or "__proto__" is an ordinary name.
  const users = new Map<string, PersonLimits>();
  let shared: PersonLimits = ALL_LIMITS;
  for (const [name, entry] of Object.entries(raw)) {
    if (name === '' || name === '*') throw new Error(`people: ${JSON.stringify(name)} is not a person`);
    const where = `people.${name}`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new Error(`${where}: must be an object`);
    for (const k of Object.keys(entry)) {
      if (!(KEYS as readonly string[]).includes(k)) throw new Error(`${where}: unknown key "${k}"`);
    }
    const limits: Record<string, boolean> = {};
    for (const k of KEYS) {
      const v = (entry as Record<string, unknown>)[k];
      if (v !== undefined && v !== 'on' && v !== 'off') throw new Error(`${where}.${k}: must be "on" or "off"`);
      limits[k] = v !== 'off';
    }
    const compiled: PersonLimits = Object.freeze(limits as { sshRules: boolean; rateLimit: boolean });
    if (name === 'static') shared = compiled;
    else users.set(name, compiled);
  }
  return (identity) => {
    switch (identity.kind) {
      case 'user': return users.get(identity.username) ?? ALL_LIMITS;
      case 'static': return shared;
      default: return ALL_LIMITS;
    }
  };
}
