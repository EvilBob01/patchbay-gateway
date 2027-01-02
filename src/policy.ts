// Per-tool authorization: which identities may see and call which tools.
//
// Identity (identity.ts) answers "who is this?"; this module answers "may they
// do this?". They are deliberately separate steps -- resolve identity, decide
// access, then write the audit record -- so that later checks (lethal-trifecta
// classification, per-session state) slot in as further steps in authorize()
// without touching how identity is resolved.
//
// Model ported from the capability scoping in a sibling fork of this gateway, adapted:
//   - Keyed off the CallerIdentity we already resolve, not a second token lookup.
//   - Rules name a backend and a tool separately ("backend/tool" globs) rather
//     than prefix-matching the qualified name, so a backend called "web" cannot
//     accidentally match "webhooks__..." and the separator never matters.
//   - Evaluated on every request, not frozen into the session at connect time,
//     so a policy edit applies to sessions that are already open.
//   - Opt-in. No policy file means every identity keeps every enabled tool,
//     exactly as before this module existed.
//
// Policy lives in its own file, config/tool_policy.json, and NOT in users.json
// or tool_config.json:
//   - users.json holds live secrets and is rewritten wholesale on every user
//     add/revoke; policy must be reviewable and diffable without exposing tokens.
//   - tool_config.json is global presentation config (enable/rename/describe)
//     that the admin Tools tab posts back verbatim; it would clobber keys it does
//     not know about.
//
// File format (all keys optional; unknown top-level keys are ignored so later
// features can extend the file without breaking older builds):
//
//   {
//     "default": { "allow": ["*"] },              // anyone without an entry below
//     "static":  { "allow": ["*"] },              // the ALLOWED_TOKENS/KEYS credential
//     "roles":   { "readonly": { "allow": ["*/read-command", "*/list-*"] } },
//     "users": {
//       "alice": { "allow": ["forgejo/*"] },
//       "bob":   { "role": "readonly", "deny": ["billing/*"] }
//     },
//     "toolClass": { "read": ["hv/get_*", "hv/list_*"], "write": ["hv/get_secret"] },
//     "ssh": { "multiLineCommands": true },
//     "people": { "alice": { "sshRules": "off", "rateLimit": "off" } }
//   }
//
// "people" lifts limits for one person (people.ts): the SSH rules on the
// bundled ssh-mcp and the call rate limit. It grants no tool.
//
// "ssh" holds settings for servers on the bundled ssh-mcp (sshCallMeta.ts).
// "multiLineCommands" (default false) lets run-command, destructive-command and
// privileged-command hold several lines; the SSH rules check every line.
// Never put such keys inside "users": older versions reject unknown keys there.
//
// "toolClass" sorts tools into read and write for the gateway's call_read /
// call_write meta-tools (lazy.ts). A tool is read only if a "read" pattern or
// the backend's own `readOnlyHint: true` says so; "write" patterns beat both.
// Anything unclassified is write.
//
// A pattern is "*" (everything) or "<backend-glob>/<tool-glob>", where "*"
// matches any run of characters. Backend and tool are the ORIGINAL names from
// mcp_server.json and the backend's own tools/list -- exposed-name overrides in
// tool_config.json are cosmetic and do not affect policy. deny beats allow. A
// rule with no "allow" key allows nothing; a missing "default" means allow all.
//
// Resources, resource templates and prompts (decideBackend) are authorized per
// backend, from the same rules and with no extra keys. A backend's resources
// and prompts are visible to an identity only when its rule holds a
// WHOLE-BACKEND allow for it -- "*" or "<backend-glob>/*", i.e. a pattern whose
// tool part is only "*" -- and no whole-backend deny. Tool-level patterns
// ("*/read-command", "billing/get_secret") neither grant nor take away
// resources and prompts: a resource is not a tool, and a tool glob such as
// "*-command" must not accidentally match one. So "alice: allow forgejo/*"
// sees forgejo's resources and prompts and nobody else's, "deny billing/*"
// hides billing's, and a role made only of tool patterns sees none.
import { readFile, stat, writeFile, rename } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from './logger.js';
import { configPath } from './paths.js';
import type { CallerIdentity } from './identity.js';
import { compileTrifecta, DEFAULT_TRIFECTA, type TrifectaConfig } from './trifecta.js';
import { GATEWAY_PREFIX } from './lazy.js';
import { compileSshSettings, DEFAULT_SSH_SETTINGS, type SshSettings } from './sshCallMeta.js';
import { ALL_LIMITS, compilePeople, type PersonLimits } from './people.js';
import { diffPolicy } from './policyChanges.js';
import { recordPolicyChange } from './audit.js';
import { readWithRevision, revisionOf, withFileLock } from './fileRevision.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const TOOL_POLICY_PATH = process.env.MCP_TOOL_POLICY_PATH
  || configPath('tool_policy.json');

/** JSON-RPC error code returned for a tools/call the policy rejects. */
export const AUTHZ_DENIED_CODE = -32003;

export interface PolicyRule {
  allow?: string[];
  deny?: string[];
  /** users.* only: inherit a named role's allow/deny, then add this entry's. */
  role?: string;
}

export interface ToolPolicyFile {
  default?: PolicyRule;
  static?: PolicyRule;
  roles?: Record<string, PolicyRule>;
  users?: Record<string, PolicyRule>;
  [extension: string]: unknown;
}

/** The thing being authorized. Extend here, not in callers' argument lists. */
export interface AuthzRequest {
  identity: CallerIdentity;
  backend: string;
  tool: string;
  sessionId?: string;
}

/** Read/write class of a tool, for call_read / call_write (lazy.ts). */
export type ToolClass = 'read' | 'write';

export interface ToolClassDecision {
  toolClass: ToolClass;
  /** Why: "toolClass.write", "toolClass.read", "readOnlyHint" or "default". */
  source: string;
}

/** A backend-level request: resources, resource templates and prompts. */
export interface BackendAuthzRequest {
  identity: CallerIdentity;
  backend: string;
  sessionId?: string;
}

export interface AuthzDecision {
  allowed: boolean;
  /** Which part of the policy decided, for the audit trail, e.g. "users.alice". */
  rule: string;
  reason: string;
}

interface CompiledRule {
  name: string;
  allow: Matcher[];
  deny: Matcher[];
}

interface Matcher {
  backend: RegExp;
  tool: RegExp;
  /** The tool part is "*" (or only stars): the pattern names the whole backend. */
  wholeBackend: boolean;
  /** The pattern names one gateway tool outright: "patchbay/<tool>", no "*". */
  gatewayTool: boolean;
}

/** What the rest of the gateway asks. Pure; safe to call many times per request. */
export interface CompiledPolicy {
  /** False when no policy file exists -- the "nothing configured" fast path. */
  configured: boolean;
  decide(req: AuthzRequest): AuthzDecision;
  /**
   * Is the request allowed by an allow pattern that names the gateway tool
   * outright ("patchbay/ssh_rules_set")? "*", "patchbay/*" and any other
   * pattern with a "*" do not count, nor does having no policy at all. A
   * wildcard allow beside the explicit one takes nothing away; deny still wins.
   */
  explicitlyAllows(req: AuthzRequest): boolean;
  /**
   * May this identity see and use the backend's resources, resource templates
   * and prompts? Whole-backend rules only; see the note at the top of the file.
   */
  decideBackend(req: BackendAuthzRequest): AuthzDecision;
  /**
   * The "trifecta" section (lethal-trifecta classification and per-session
   * blocking, see trifecta.ts), compiled with the rest of the file so that it
   * shares its live reload, admin-API validation and fail-closed handling.
   * Built-in defaults when the section or the whole file is absent.
   */
  trifecta: TrifectaConfig;
  /**
   * Read or write, from the "toolClass" section and the backend's own
   * annotations. Unknown is write.
   */
  classifyTool(backend: string, tool: string, annotations?: { readOnlyHint?: unknown } | null): ToolClassDecision;
  /**
   * The "ssh" section: settings for servers on the bundled ssh-mcp, passed
   * per call (sshCallMeta.ts). All off when the section or the file is absent,
   * and when the file is invalid.
   */
  ssh: SshSettings;
  /**
   * The `people` section (people.ts): which limits apply to this caller. Every
   * limit when the section, the person or the whole file is absent, and when
   * the file is invalid.
   */
  limitsFor(identity: CallerIdentity): PersonLimits;
}

/** The backend's own hint only; used when there is no "toolClass" section. */
function classifyByHint(annotations?: { readOnlyHint?: unknown } | null): ToolClassDecision {
  return annotations?.readOnlyHint === true
    ? { toolClass: 'read', source: 'readOnlyHint' }
    : { toolClass: 'write', source: 'default' };
}

// --- compilation -----------------------------------------------------------

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function compilePattern(p: unknown, where: string): Matcher {
  if (typeof p !== 'string' || p.length === 0) {
    throw new Error(`${where}: patterns must be non-empty strings`);
  }
  if (p === '*') return { backend: /^.*$/, tool: /^.*$/, wholeBackend: true, gatewayTool: false };
  const slash = p.indexOf('/');
  // Require the separator: a bare "forgejo" is ambiguous (backend? tool?) and
  // the safe reading of an ambiguous security rule is "reject the file".
  if (slash <= 0 || slash === p.length - 1) {
    throw new Error(`${where}: pattern "${p}" must be "*" or "<backend>/<tool>" (use "${p}/*" for a whole backend)`);
  }
  const toolGlob = p.slice(slash + 1);
  return {
    backend: globToRegExp(p.slice(0, slash)), tool: globToRegExp(toolGlob), wholeBackend: /^\*+$/.test(toolGlob),
    gatewayTool: p.slice(0, slash) === GATEWAY_PREFIX && !toolGlob.includes('*'),
  };
}

function compileList(list: unknown, where: string): Matcher[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error(`${where}: must be an array of patterns`);
  return list.map((p, i) => compilePattern(p, `${where}[${i}]`));
}

function assertRuleShape(rule: unknown, where: string, allowRole: boolean): asserts rule is PolicyRule {
  if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) {
    throw new Error(`${where}: must be an object`);
  }
  for (const k of Object.keys(rule)) {
    if (k !== 'allow' && k !== 'deny' && !(allowRole && k === 'role')) {
      throw new Error(`${where}: unknown key "${k}"`);
    }
  }
}

function compileRule(name: string, rule: unknown, roles: Record<string, CompiledRule>, allowRole: boolean): CompiledRule {
  assertRuleShape(rule, name, allowRole);
  const out: CompiledRule = { name, allow: compileList(rule.allow, `${name}.allow`), deny: compileList(rule.deny, `${name}.deny`) };
  if (rule.role !== undefined) {
    const base = typeof rule.role === 'string' ? roles[rule.role] : undefined;
    if (!base) throw new Error(`${name}.role: unknown role ${JSON.stringify(rule.role)}`);
    out.allow = [...base.allow, ...out.allow];
    out.deny = [...base.deny, ...out.deny];
  }
  return out;
}

function matchesAny(ms: Matcher[], backend: string, tool: string): boolean {
  return ms.some(m => m.backend.test(backend) && m.tool.test(tool));
}

function matchesWholeBackend(ms: Matcher[], backend: string): boolean {
  return ms.some(m => m.wholeBackend && m.backend.test(backend));
}

const ALLOW_ALL_RULE: CompiledRule = { name: 'default(implicit)', allow: [compilePattern('*', '')], deny: [] };

/** No file: everyone keeps everything. This is the pre-authz behaviour. */
export const NO_POLICY: CompiledPolicy = Object.freeze({
  configured: false,
  decide: (): AuthzDecision => ({ allowed: true, rule: 'none', reason: 'no tool policy configured' }),
  explicitlyAllows: () => false,
  decideBackend: (): AuthzDecision => ({ allowed: true, rule: 'none', reason: 'no tool policy configured' }),
  trifecta: DEFAULT_TRIFECTA,
  classifyTool: (_b: string, _t: string, annotations?: { readOnlyHint?: unknown } | null) => classifyByHint(annotations),
  ssh: DEFAULT_SSH_SETTINGS,
  limitsFor: () => ALL_LIMITS,
});

/** Unreadable/invalid file: nobody gets anything until it is fixed. */
const denyAllPolicy = (why: string): CompiledPolicy => ({
  configured: true,
  decide: () => ({ allowed: false, rule: 'invalid-policy', reason: `tool policy is invalid: ${why}` }),
  explicitlyAllows: () => false,
  decideBackend: () => ({ allowed: false, rule: 'invalid-policy', reason: `tool policy is invalid: ${why}` }),
  trifecta: DEFAULT_TRIFECTA,
  classifyTool: () => ({ toolClass: 'write', source: 'invalid-policy' }),
  ssh: DEFAULT_SSH_SETTINGS,
  limitsFor: () => ALL_LIMITS,
});

/**
 * Validate and compile a parsed policy file. Throws with a human-readable
 * message on anything malformed; callers decide what failure means.
 */
export function compilePolicy(raw: unknown): CompiledPolicy {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('policy must be a JSON object');
  }
  const file = raw as ToolPolicyFile;

  // No prototype: a user or role called "constructor" or "__proto__" is an ordinary name.
  const roles: Record<string, CompiledRule> = Object.create(null);
  if (file.roles !== undefined) {
    if (typeof file.roles !== 'object' || file.roles === null || Array.isArray(file.roles)) throw new Error('roles: must be an object');
    for (const [name, rule] of Object.entries(file.roles)) roles[name] = compileRule(`roles.${name}`, rule, roles, false);
  }

  const users: Record<string, CompiledRule> = Object.create(null);
  if (file.users !== undefined) {
    if (typeof file.users !== 'object' || file.users === null || Array.isArray(file.users)) throw new Error('users: must be an object');
    for (const [name, rule] of Object.entries(file.users)) users[name] = compileRule(`users.${name}`, rule, roles, true);
  }

  const dflt = file.default !== undefined ? compileRule('default', file.default, roles, false) : ALLOW_ALL_RULE;
  const staticRule = file.static !== undefined ? compileRule('static', file.static, roles, false) : undefined;
  const trifecta = compileTrifecta(file.trifecta);
  const ssh = compileSshSettings(file.ssh);
  const limitsFor = compilePeople(file.people);

  let classRead: Matcher[] = [];
  let classWrite: Matcher[] = [];
  if (file.toolClass !== undefined) {
    const tc = file.toolClass as Record<string, unknown>;
    if (typeof tc !== 'object' || tc === null || Array.isArray(tc)) throw new Error('toolClass: must be an object');
    for (const k of Object.keys(tc)) if (k !== 'read' && k !== 'write') throw new Error(`toolClass: unknown key "${k}"`);
    classRead = compileList(tc.read, 'toolClass.read');
    classWrite = compileList(tc.write, 'toolClass.write');
  }

  const ruleFor = (id: CallerIdentity): CompiledRule | null => {
    switch (id.kind) {
      case 'user': return users[id.username] ?? dflt;
      case 'static': return staticRule ?? dflt;
      case 'anonymous': return dflt; // auth disabled entirely: nobody to tell apart
      // A request whose session has no resolved identity. Unreachable in normal
      // operation (every session is bound at connect); if it ever happens with a
      // policy in force, fail closed rather than hand out the default.
      default: return null;
    }
  };

  return {
    configured: true,
    trifecta,
    ssh,
    limitsFor,
    classifyTool(backend, tool, annotations) {
      // An explicit write rule beats everything, so a backend cannot promote its
      // own tools to read; then an explicit read rule; then the backend's hint.
      if (matchesAny(classWrite, backend, tool)) return { toolClass: 'write', source: 'toolClass.write' };
      if (matchesAny(classRead, backend, tool)) return { toolClass: 'read', source: 'toolClass.read' };
      return classifyByHint(annotations);
    },
    decide({ identity, backend, tool }: AuthzRequest): AuthzDecision {
      const rule = ruleFor(identity);
      if (!rule) return { allowed: false, rule: 'unknown-identity', reason: 'caller identity could not be resolved' };
      if (matchesAny(rule.deny, backend, tool)) return { allowed: false, rule: rule.name, reason: 'matched deny' };
      if (matchesAny(rule.allow, backend, tool)) return { allowed: true, rule: rule.name, reason: 'matched allow' };
      return { allowed: false, rule: rule.name, reason: 'not in allow list' };
    },
    explicitlyAllows({ identity, backend, tool }: AuthzRequest): boolean {
      const rule = ruleFor(identity);
      if (!rule || matchesAny(rule.deny, backend, tool)) return false;
      return matchesAny(rule.allow.filter(m => m.gatewayTool), backend, tool);
    },
    decideBackend({ identity, backend }: BackendAuthzRequest): AuthzDecision {
      const rule = ruleFor(identity);
      if (!rule) return { allowed: false, rule: 'unknown-identity', reason: 'caller identity could not be resolved' };
      if (matchesWholeBackend(rule.deny, backend)) return { allowed: false, rule: rule.name, reason: 'matched whole-backend deny' };
      if (matchesWholeBackend(rule.allow, backend)) return { allowed: true, rule: rule.name, reason: 'matched whole-backend allow' };
      return { allowed: false, rule: rule.name, reason: 'no whole-backend allow' };
    },
  };
}

// --- live loading ----------------------------------------------------------
//
// Same live-edit property as users.json: no restart, no reload button. The file
// is stat()ed on each lookup and only re-parsed when its mtime or size moves,
// so the steady-state cost is one stat per tools/list or tools/call.
// A read error is never cached; a file whose content is broken is kept for at
// most a second (brokenCache), so a read that lands mid-write is soon retried.
//
// A broken file (invalid, or unreadable) keeps the last good version in force:
// a typo by the admin must not stop everyone's work, and the admin page and the
// log say that the edit is not in force. With no good version since the gateway
// started (or since the file was deleted and stayed away for 5 seconds), a broken
// file blocks every tool, as before. A missing file still means no policy.

let cache: { mtimeMs: number; size: number; policy: CompiledPolicy } | null = null;
/** The last version that compiled, since the start or since the file was deleted (see goneSince). */
let lastGood: CompiledPolicy | null = null;
let lastState = '';
/**
 * A file whose content did not compile, so a flood of calls (each refused
 * request asks whether the caller is exempt) does not re-read it every time.
 * Kept for the same mtime and size, and for at most a second in case a write
 * landed within one mtime tick. Never a read error: those are retried at once.
 */
let brokenCache: { mtimeMs: number; size: number; error: string; at: number } | null = null;
const BROKEN_CACHE_MS = 1000;
/**
 * When the file was first found missing, while it still is. Some editors save by
 * deleting the file and writing it again: a call in between gets no policy (as
 * for any missing file), and the last good version is forgotten only once the
 * file has stayed away this long, so a half-written file right after is not
 * taken as "broken with nothing to fall back on".
 */
let goneSince: number | null = null;
const GONE_GRACE_MS = 5000;

/** Whether tool_policy.json is in force as it is on disk (GET /admin/tool-policy). */
export type PolicyFileState =
  | { ok: true }
  | { ok: false; error: string; since: string; using: 'last-good' | 'nothing' };

let fileState: PolicyFileState = { ok: true };

/** The state found by the last currentPolicy(). */
export function policyFileState(): PolicyFileState {
  return fileState;
}

function logTransition(state: string, msg: string, level: 'log' | 'warn' | 'error' = 'log') {
  if (state === lastState) return; // say it once per change, not once per request
  lastState = state;
  logger[level](msg);
}

/** A broken file: the last good version, or nothing at all. */
function broken(error: string, key: string): CompiledPolicy {
  if (goneSince !== null && Date.now() - goneSince >= GONE_GRACE_MS) lastGood = null;
  goneSince = null;
  fileState = {
    ok: false, error,
    since: fileState.ok ? new Date().toISOString() : fileState.since,
    using: lastGood ? 'last-good' : 'nothing',
  };
  // With a last good version the watcher reports it, once the file has stayed
  // broken for two looks (startPolicyWatcher). Blocking everyone is said at once.
  if (!lastGood) {
    logTransition(`bad:${key}`, `Tool policy: ${TOOL_POLICY_PATH} is invalid (${error}) and there is no earlier version to use; denying all tool access until fixed.`, 'error');
  }
  return lastGood ?? denyAllPolicy(error);
}

export async function currentPolicy(): Promise<CompiledPolicy> {
  let st;
  try {
    st = await stat(TOOL_POLICY_PATH);
  } catch (e: any) {
    if (e?.code === 'ENOENT') {
      cache = null;
      brokenCache = null;
      const now = Date.now();
      if (goneSince === null) goneSince = now;
      else if (now - goneSince >= GONE_GRACE_MS) lastGood = null;
      fileState = { ok: true };
      logTransition('absent', `Tool policy: ${TOOL_POLICY_PATH} not present -- all identities may use all enabled tools.`);
      return NO_POLICY;
    }
    cache = null;
    return broken(`cannot stat file: ${e?.code || e?.message}`, `staterr:${e?.code}`);
  }

  if (cache && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.policy;
  if (brokenCache && brokenCache.mtimeMs === st.mtimeMs && brokenCache.size === st.size
      && Date.now() - brokenCache.at < BROKEN_CACHE_MS) {
    return broken(brokenCache.error, `${st.mtimeMs}:${st.size}`);
  }
  brokenCache = null;

  let text: string;
  try {
    text = await readFile(TOOL_POLICY_PATH, 'utf-8');
  } catch (e: any) {
    cache = null;
    return broken(`cannot read file: ${e?.code || e?.message}`, `${st.mtimeMs}:${st.size}`);
  }
  try {
    const policy = compilePolicy(JSON.parse(text));
    cache = { mtimeMs: st.mtimeMs, size: st.size, policy };
    lastGood = policy;
    goneSince = null;
    fileState = { ok: true };
    logTransition(`ok:${st.mtimeMs}:${st.size}`, `Tool policy: loaded ${TOOL_POLICY_PATH}.`);
    return policy;
  } catch (e: any) {
    cache = null;
    const error = e?.message || String(e);
    brokenCache = { mtimeMs: st.mtimeMs, size: st.size, error, at: Date.now() };
    return broken(error, `${st.mtimeMs}:${st.size}`);
  }
}

// --- change log and hand-edit watcher ----------------------------------------
//
// Every change to the file is audited (`tool-policy`, audit.ts): a save through
// writePolicyFile with who made it, and a change found on disk (`via: 'file'`)
// by the watcher. The watcher's baseline is the last revision it reported or
// this process wrote, so a save is not reported again as a hand edit.

/** The last revision reported or written; null before the watcher's first look. */
let seenRevision: string | null = null;
/** The parsed last good version, for the diff; null with no file. */
let seenGood: unknown = null;
/** A broken revision seen once and not reported yet. */
let unsettled: string | null = null;

type FileLook = { revision: string; raw?: unknown; error?: string; absent?: true };

async function lookAtFile(): Promise<FileLook> {
  let found;
  try {
    found = await readWithRevision(TOOL_POLICY_PATH);
  } catch (e: any) {
    return { revision: `unreadable:${e?.code || 'error'}`, error: `cannot read file: ${e?.code || e?.message}` };
  }
  if (found.text === null) return { revision: found.revision, absent: true };
  try {
    const raw = JSON.parse(found.text);
    compilePolicy(raw);
    return { revision: found.revision, raw };
  } catch (e: any) {
    return { revision: found.revision, error: e?.message || String(e) };
  }
}

/** Audit a revision on disk that differs from the last seen one, and take it as seen. */
function reportDiskChange(look: FileLook): void {
  seenRevision = look.revision;
  if (look.absent) {
    const changes = diffPolicy(seenGood, {});
    seenGood = null;
    logger.warn(`Tool policy: ${TOOL_POLICY_PATH} was deleted -- all identities may use all enabled tools.`);
    recordPolicyChange({ via: 'file', actor: null, changes, revision: look.revision });
    return;
  }
  if (look.error !== undefined) {
    const using = policyFileState();
    const still = !using.ok && using.using === 'nothing'
      ? 'all tools are blocked until it is fixed'
      : 'the gateway keeps using the previous version until it is fixed';
    logger.error(`Tool policy: ${TOOL_POLICY_PATH} was changed and has a mistake (${look.error}); ${still}.`);
    recordPolicyChange({ via: 'file', actor: null, changes: [], revision: look.revision, error: look.error });
    return;
  }
  const changes = diffPolicy(seenGood, look.raw);
  seenGood = look.raw;
  logger.log(`Tool policy: ${TOOL_POLICY_PATH} was changed on disk (${changes.length} change${changes.length === 1 ? '' : 's'}).`);
  recordPolicyChange({ via: 'file', actor: null, changes, revision: look.revision });
}

/** One look: compare the file with what this process last wrote or saw. Under the file lock. */
async function checkPolicyFile(): Promise<void> {
  await withFileLock(TOOL_POLICY_PATH, async () => {
    await currentPolicy(); // notices a deletion, so no version from before it is kept
    const look = await lookAtFile();
    if (seenRevision === null) {
      // First look: what is there now is the starting point, not a change.
      seenRevision = look.revision;
      if (look.raw !== undefined) seenGood = look.raw;
      return;
    }
    const before = unsettled;
    unsettled = null;
    if (look.revision === seenRevision) return;
    // An editor may be saving it right now: a broken file counts once two looks
    // in a row found the same one. Calls do not wait for this (currentPolicy).
    if (look.error !== undefined && before !== look.revision) {
      unsettled = look.revision;
      return;
    }
    reportDiskChange(look);
  });
}

/**
 * Watch tool_policy.json for hand edits (every 3 s; the timer never holds the
 * process open) and audit each as `via: 'file'`. Returns a function that stops it.
 */
export function startPolicyWatcher(opts: { intervalMs?: number } = {}): () => void {
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    checkPolicyFile()
      .catch((e: any) => logger.error(`Tool policy: watcher check failed: ${e?.message || e}`))
      .finally(() => { busy = false; });
  };
  tick();
  const timer = setInterval(tick, opts.intervalMs ?? 3000);
  timer.unref();
  return () => clearInterval(timer);
}

/** Read the raw file for the admin API. null when absent. */
export async function readPolicyFile(): Promise<string | null> {
  try {
    return await readFile(TOOL_POLICY_PATH, 'utf-8');
  } catch (e: any) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
}

/** Who changed the file through writePolicyFile: an admin on the page, or an AI caller (part 4). */
export type PolicyWriter = { via: 'admin'; actor: string } | { via: 'ai'; actor: string };

/**
 * Validate, then write atomically (tmp + rename) so a concurrent reader never
 * sees a half-written file. Throws on invalid input without touching the file.
 * Audits the change (`tool-policy`) with `by`. Call under
 * withFileLock(TOOL_POLICY_PATH), like the watcher.
 */
export async function writePolicyFile(raw: unknown, by: PolicyWriter): Promise<void> {
  compilePolicy(raw);
  // What the change is measured against: the file as it is now when it is
  // valid (a hand edit the watcher has not seen yet is reported first), else
  // the last good version.
  const now = await lookAtFile();
  if (now.raw !== undefined && seenRevision !== null && now.revision !== seenRevision) reportDiskChange(now);
  const before = now.raw !== undefined ? now.raw : now.absent ? {} : seenGood;
  const text = JSON.stringify(raw, null, 2) + '\n';
  const tmp = `${TOOL_POLICY_PATH}.tmp-${process.pid}`;
  await writeFile(tmp, text, { encoding: 'utf-8', mode: 0o600 });
  await rename(tmp, TOOL_POLICY_PATH);
  const revision = revisionOf(text);
  seenRevision = revision;
  seenGood = raw;
  unsettled = null;
  recordPolicyChange({ via: by.via, actor: by.actor, changes: diffPolicy(before, raw), revision });
}
