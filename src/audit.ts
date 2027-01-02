// Append-only tools/call audit trail (plus `event: 'rate-limit'` lines for
// throttled requests, see recordRateLimit, `event: 'tool-pin'` lines for
// rug-pull protection, see recordToolPinEvent, `event: 'backend'` lines for
// backend crash recovery, see recordBackendEvent, `event: 'ssh-rules'` lines
// for ssh_rules.json changes, see recordSshRulesChange, `event: 'admin-lock'`
// lines for admin lock changes, see recordLockChange,
// `event: 'ssh-rules-refused'` lines for rule changes refused to an AI caller,
// see recordSshRulesRefused, and one line per resources/* and prompts/*
// request, see recordAccess).
//
// Deliberately NOT part of logger.ts. That is a 65-line console wrapper whose
// output goes to the journal and is shaped for humans reading a tail; this has
// different requirements -- a stable machine-readable schema, its own file
// outside the repo, retention, and the property that a write failure can never
// surface in a tool call. Overloading the console logger would compromise both.
//
// Format: JSON Lines, one object per tools/call, appended never rewritten.
// Location: $MCP_AUDIT_DIR (default /var/log/patchbay-gateway/audit; an existing
// pre-rename /var/log/mcp-gateway-audit is still used when unset), consistent with
// where the gateway drift check writes.
//
// Arguments are NOT recorded unless MCP_AUDIT_LOG_ARGUMENTS=true is set
// explicitly. Tool arguments on this gateway carry shell command lines, file
// paths, mailbox contents and, on a bad day, credentials. Tokens and anything
// from ALLOWED_* are never recorded at all, opt-in or not.
import { appendFile, mkdir, readdir, stat, unlink, rename } from 'fs/promises';
import path from 'path';
import { logger } from './logger.js';
import { pathDefault } from './paths.js';
import type { CallerIdentity } from './identity.js';
import type { AuthzDecision } from './policy.js';
import type { RateLimitScope } from './ratelimit.js';
import type { PinEvent } from './toolPins.js';
import type { BackendTransition } from './backendHealth.js';
import { maskSecretsInText } from './configSecrets.js';

export const AUDIT_DIR = pathDefault('MCP_AUDIT_DIR', '/var/log/patchbay-gateway/audit', '/var/log/mcp-gateway-audit');
const ENABLED = process.env.MCP_AUDIT_DISABLE !== 'true';
// Off by default; see the note above before turning this on.
const LOG_ARGUMENTS = process.env.MCP_AUDIT_LOG_ARGUMENTS === 'true';
const MAX_FILE_BYTES = (Number(process.env.MCP_AUDIT_MAX_FILE_MB) || 64) * 1024 * 1024;
const RETENTION_DAYS = Number(process.env.MCP_AUDIT_RETENTION_DAYS) || 14;

export interface ToolCallAuditEntry {
  /** Identity resolved from the calling session. Never undefined. */
  identity: CallerIdentity;
  /** MCP transport session id the call arrived on, if resolvable. */
  sessionId?: string;
  /**
   * Protocol era of the request: 'legacy' (2025-era session protocol) or
   * 'modern' (2026-07-28, stateless; sessionId is then null). Default legacy.
   */
  era?: 'legacy' | 'modern';
  /** Tool name as the client asked for it (post-override exposed name). */
  tool: string;
  /** Internal qualified key (server + separator + tool), when resolved. */
  toolKey?: string;
  /** Backend server the call routed to, when resolved. */
  backend?: string;
  ok: boolean;
  durationMs: number;
  errorCode?: number | string;
  errorMessage?: string;
  /**
   * What the backend said when it returned a result flagged isError: its text
   * content, secrets masked, cut to ERROR_TEXT_MAX characters (see
   * auditErrorText). Absent with MCP_AUDIT_ERROR_TEXT=false.
   */
  errorText?: string;
  /**
   * Authorization outcome, once the call resolved to a tool. A denied call is
   * recorded like any other, with decision 'deny' and the rule that decided,
   * so access decisions are attributable to an identity.
   */
  authz?: AuthzDecision;
  /** Only populated when MCP_AUDIT_LOG_ARGUMENTS=true. */
  arguments?: unknown;
  /**
   * Set when the call would have completed the lethal trifecta: blocked, let
   * through by an allow rule (with its reason), or let through in monitor mode.
   */
  trifecta?: unknown;
  /**
   * How the call reached the tool, when not by its own name: `call_read` or
   * `call_write` for the gateway meta-tools of that name (lazy.ts). `tool`,
   * `toolKey` and `arguments` then describe the real tool.
   */
  via?: string;
  /**
   * A gateway meta-call with no backend tool behind it: `activate` (backend
   * set), `search_tools`, `describe_tool`.
   */
  meta?: string;
  /** tools/call requests actually sent to the backend (1 + retries). */
  attempts?: number;
  /**
   * Why a failed call was not retried, or a retry was not sent: `not-read`
   * (only tools classed read are retried), `held`, `removed`,
   * `definition-changed`, `denied`, `backend-down`, `trifecta`.
   */
  retryRefused?: string;
  /**
   * The gateway stopped waiting for the backend (callTimeout.ts): after how
   * long, which limit, the limits and where the timeout came from. The
   * backend may still be running the call.
   */
  timedOut?: { afterMs: number; limit: string; timeoutMs: number; maxTotalMs: number; source: string };
  /**
   * Limits that were off for this call because the person is exempt
   * (people.ts): "rateLimit" when it passed only because of that, "sshRules"
   * when it was sent to the bundled ssh-mcp with the SSH rules off (not that a
   * rule would have refused it). Written only when not empty.
   */
  limitsOff?: Array<'rateLimit' | 'sshRules'>;
}

function currentFile(): string {
  // One file per UTC day. Date-stamped files are the primary rotation; the size
  // cap below only exists to stop a single runaway day from filling the disk.
  const day = new Date().toISOString().slice(0, 10);
  return path.join(AUDIT_DIR, `tools-call-${day}.jsonl`);
}

let dirReady: Promise<boolean> | null = null;
function ensureDir(): Promise<boolean> {
  if (!dirReady) {
    dirReady = mkdir(AUDIT_DIR, { recursive: true }).then(() => true).catch((e: any) => {
      // A gateway that cannot write its audit trail must still serve tool calls.
      // Warn once, loudly, and degrade -- do not retry per request.
      logger.error(`Audit log disabled: cannot create ${AUDIT_DIR}: ${e?.message || e}`);
      return false;
    });
  }
  return dirReady;
}

// Writes are serialised through this chain so concurrent tool calls cannot
// interleave partial lines, and so a slow disk cannot reorder entries.
let writeChain: Promise<void> = Promise.resolve();

async function rollIfOversized(file: string): Promise<void> {
  try {
    const { size } = await stat(file);
    if (size < MAX_FILE_BYTES) return;
    // tools-call-2026-10-02.jsonl -> tools-call-2026-10-02.jsonl.<epoch>
    await rename(file, `${file}.${Date.now()}`);
  } catch { /* missing file is the normal first-write case */ }
}

async function pruneOldFiles(): Promise<void> {
  const cutoff = Date.now() - RETENTION_DAYS * 86400_000;
  try {
    for (const name of await readdir(AUDIT_DIR)) {
      if (!name.startsWith('tools-call-')) continue;
      const full = path.join(AUDIT_DIR, name);
      const { mtimeMs } = await stat(full);
      if (mtimeMs < cutoff) await unlink(full);
    }
  } catch { /* best effort */ }
}

let lastPrune = 0;

/** Longest errorText recorded, in characters (an ellipsis marks a cut). */
export const ERROR_TEXT_MAX = 300;

/**
 * The audit errorText for a tool result flagged isError: its text content
 * joined, whitespace collapsed, likely secrets masked (maskSecretsInText),
 * cut to ERROR_TEXT_MAX. Without it, an in-band failure is recorded only as
 * "backend returned isError" and the reason is lost (the gateway's console log
 * does not carry result content either). Undefined when there is no text, or
 * when MCP_AUDIT_ERROR_TEXT=false (read per call, so it applies at once).
 */
export function auditErrorText(result: unknown): string | undefined {
  if (process.env.MCP_AUDIT_ERROR_TEXT === 'false') return undefined;
  const content = (result as any)?.content;
  if (!Array.isArray(content)) return undefined;
  const raw = content
    .filter((c: any) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c: any) => c.text)
    .join(' ')
    // Mask before cutting, on a bounded prefix: a secret straddling the cut
    // must not survive half-masked, and a huge result must not cost much.
    .slice(0, ERROR_TEXT_MAX * 4)
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return undefined;
  const masked = maskSecretsInText(raw);
  return masked.length > ERROR_TEXT_MAX ? `${masked.slice(0, ERROR_TEXT_MAX - 1)}…` : masked;
}

/**
 * Record one tools/call. Fire-and-forget: never awaited by the request path and
 * never throws into it.
 */
export function recordToolCall(entry: ToolCallAuditEntry): void {
  if (!ENABLED) return;

  const line = JSON.stringify({
    ts: new Date().toISOString(),
    event: 'tools/call',
    // Flattened so the common case (`who called what`) is greppable without jq.
    user: entry.identity.username,
    identityKind: entry.identity.kind,
    identitySource: entry.identity.source,
    ...(entry.identity.tier ? { tier: entry.identity.tier } : {}),
    sessionId: entry.sessionId ?? null,
    era: entry.era ?? 'legacy',
    tool: entry.tool,
    toolKey: entry.toolKey ?? null,
    backend: entry.backend ?? null,
    ok: entry.ok,
    ...(entry.authz ? { decision: entry.authz.allowed ? 'allow' : 'deny', authzRule: entry.authz.rule, authzReason: entry.authz.reason } : {}),
    durationMs: entry.durationMs,
    ...(entry.errorCode !== undefined ? { errorCode: entry.errorCode } : {}),
    ...(entry.errorMessage ? { errorMessage: entry.errorMessage } : {}),
    ...(entry.errorText ? { errorText: entry.errorText } : {}),
    ...(entry.trifecta ? { trifecta: entry.trifecta } : {}),
    ...(entry.via ? { via: entry.via } : {}),
    ...(entry.meta ? { meta: entry.meta } : {}),
    ...(entry.attempts !== undefined ? { attempts: entry.attempts } : {}),
    ...(entry.retryRefused ? { retryRefused: entry.retryRefused } : {}),
    ...(entry.timedOut ? { timedOut: entry.timedOut } : {}),
    ...(entry.limitsOff?.length ? { limitsOff: entry.limitsOff } : {}),
    ...(LOG_ARGUMENTS ? { arguments: entry.arguments ?? null } : {}),
  }) + '\n';

  appendLine(line);
}

/** The resource and prompt methods recordAccess writes a line for. */
export type AccessMethod =
  | 'resources/list' | 'resources/read' | 'resources/templates/list'
  | 'prompts/list' | 'prompts/get';

export interface AccessAuditEntry {
  method: AccessMethod;
  identity: CallerIdentity;
  sessionId?: string;
  /**
   * Protocol era of the request: 'legacy' (2025-era session protocol) or
   * 'modern' (2026-07-28, stateless; sessionId is then null). Default legacy.
   */
  era?: 'legacy' | 'modern';
  /** resources/read and prompts/get: the backend it routed to, once resolved. */
  backend?: string;
  /** resources/read: the URI. prompts/get: the prompt name. */
  target?: string;
  ok: boolean;
  durationMs: number;
  errorCode?: number | string;
  errorMessage?: string;
  /** read/get: the backend-level decision (policy.decideBackend). */
  authz?: AuthzDecision;
  /** list methods: entries returned, and entries withheld by policy. */
  returned?: number;
  hidden?: number;
  /** list methods: backends withheld by policy, by name. */
  hiddenBackends?: string[];
  /** prompts/get arguments. Only populated when MCP_AUDIT_LOG_ARGUMENTS=true. */
  arguments?: unknown;
}

/**
 * Record one resources/* or prompts/* request, in the same file and the same
 * flattened shape as tools/call lines, with `event` set to the method.
 * Fire-and-forget like recordToolCall. A read or get the policy refuses is
 * recorded with decision 'deny' even though the caller is told only "unknown".
 */
export function recordAccess(entry: AccessAuditEntry): void {
  if (!ENABLED) return;
  appendLine(JSON.stringify({
    ts: new Date().toISOString(),
    event: entry.method,
    user: entry.identity.username,
    identityKind: entry.identity.kind,
    identitySource: entry.identity.source,
    ...(entry.identity.tier ? { tier: entry.identity.tier } : {}),
    sessionId: entry.sessionId ?? null,
    era: entry.era ?? 'legacy',
    ...(entry.target !== undefined ? { target: entry.target } : {}),
    backend: entry.backend ?? null,
    ok: entry.ok,
    ...(entry.authz ? { decision: entry.authz.allowed ? 'allow' : 'deny', authzRule: entry.authz.rule, authzReason: entry.authz.reason } : {}),
    ...(entry.returned !== undefined ? { returned: entry.returned } : {}),
    ...(entry.hidden !== undefined ? { hidden: entry.hidden } : {}),
    ...(entry.hiddenBackends?.length ? { hiddenBackends: entry.hiddenBackends } : {}),
    durationMs: entry.durationMs,
    ...(entry.errorCode !== undefined ? { errorCode: entry.errorCode } : {}),
    ...(entry.errorMessage ? { errorMessage: entry.errorMessage } : {}),
    ...(LOG_ARGUMENTS && entry.method === 'prompts/get' ? { arguments: entry.arguments ?? null } : {}),
  }) + '\n');
}

function appendLine(line: string): void {
  writeChain = writeChain.then(async () => {
    if (!(await ensureDir())) return;
    const file = currentFile();
    await rollIfOversized(file);
    await appendFile(file, line, { mode: 0o600 });
    if (Date.now() - lastPrune > 3600_000) {
      lastPrune = Date.now();
      await pruneOldFiles();
    }
  }).catch((e: any) => {
    logger.error(`Audit log write failed: ${e?.message || e}`);
  });
}

export interface RateLimitAuditEntry {
  identity: CallerIdentity;
  sessionId?: string;
  /**
   * Protocol era of the request: 'legacy' (2025-era session protocol) or
   * 'modern' (2026-07-28, stateless; sessionId is then null). Default legacy.
   */
  era?: 'legacy' | 'modern';
  scope: RateLimitScope;
  /** Bucket key the request was charged to. */
  key: string;
  /** tools/call scope: the tool asked for. */
  tool?: string;
  /** http scope: request method and path. */
  method?: string;
  path?: string;
  errorCode: number;
  retryAfterMs: number;
  burst: number;
  perMinute: number;
}

// A throttled loop can be rejected thousands of times a second; writing every
// rejection would turn the rate limiter into a way to fill the audit disk. The
// first rejection per (scope, bucket) is written immediately; after that at
// most one line per interval, carrying `suppressed` = how many rejections
// since the previous rate-limit line were not written individually.
const RATE_LIMIT_AUDIT_INTERVAL_MS = 10_000;
const rateLimitAudit = new Map<string, { lastWritten: number; suppressed: number; last: RateLimitAuditEntry }>();

function writeRateLimitLine(entry: RateLimitAuditEntry, suppressed: number): void {
  appendLine(JSON.stringify({
    ts: new Date().toISOString(),
    event: 'rate-limit',
    user: entry.identity.username,
    identityKind: entry.identity.kind,
    identitySource: entry.identity.source,
    ...(entry.identity.tier ? { tier: entry.identity.tier } : {}),
    sessionId: entry.sessionId ?? null,
    era: entry.era ?? 'legacy',
    scope: entry.scope,
    ...(entry.tool ? { tool: entry.tool } : {}),
    ...(entry.method ? { method: entry.method, path: entry.path } : {}),
    ok: false,
    errorCode: entry.errorCode,
    retryAfterMs: entry.retryAfterMs,
    limit: { burst: entry.burst, perMinute: entry.perMinute },
    suppressed,
  }) + '\n');
}

/** Record a throttled request (coalesced, see above). Never throws. */
export function recordRateLimit(entry: RateLimitAuditEntry, now: number = Date.now()): void {
  if (!ENABLED) return;
  const id = `${entry.scope}|${entry.key}`;
  const state = rateLimitAudit.get(id);
  if (state && now - state.lastWritten < RATE_LIMIT_AUDIT_INTERVAL_MS) {
    state.suppressed++;
    state.last = entry;
    return;
  }
  writeRateLimitLine(entry, state?.suppressed ?? 0);
  rateLimitAudit.set(id, { lastWritten: now, suppressed: 0, last: entry });
}

/**
 * Record a tool-pin event (toolPins.ts): a tool held for review, approved,
 * rejected, removed, or pinned on first sight. Rare by construction (one line
 * per definition change), so not coalesced. Never throws.
 */
/** An admin cleared one 2026-07-28 caller's lethal-trifecta state (POST /admin/trifecta/reset). */
export function recordTrifectaReset(e: { admin: string; key: string; axes: string[] }): void {
  if (!ENABLED) return;
  appendLine(JSON.stringify({
    ts: new Date().toISOString(),
    event: 'trifecta-reset',
    admin: e.admin,
    key: e.key,
    axes: e.axes,
  }) + '\n');
}

/**
 * Record a change to config/ssh_rules.json (sshRules.ts): a save by an admin or
 * an AI caller, or a change found on disk (`via: 'file'`, actor null). `changes`
 * is diffRules' list; `error` says why a file found on disk was not taken
 * (invalid, deleted, or unreadable: `revision` is 'unknown' then).
 */
export function recordSshRulesChange(e: {
  via: 'admin' | 'ai' | 'file';
  actor: string | null;
  changes: string[];
  revision: string;
  error?: string;
}): void {
  if (!ENABLED) return;
  appendLine(JSON.stringify({
    ts: new Date().toISOString(),
    event: 'ssh-rules',
    via: e.via,
    actor: e.actor,
    changes: e.changes,
    revision: e.revision,
    ...(e.error ? { error: e.error } : {}),
  }) + '\n');
}

/**
 * Record a change to config/tool_policy.json (policy.ts): a save by an admin
 * or an AI caller, or a change found on disk (`via: 'file'`, actor null).
 * `changes` is diffPolicy's list (policyChanges.ts); `error` says why a file
 * found on disk is not in force (the last good version, if any, still is).
 */
export function recordPolicyChange(e: {
  via: 'admin' | 'ai' | 'file';
  actor: string | null;
  changes: string[];
  revision: string;
  error?: string;
}): void {
  if (!ENABLED) return;
  appendLine(JSON.stringify({
    ts: new Date().toISOString(),
    event: 'tool-policy',
    via: e.via,
    actor: e.actor,
    changes: e.changes,
    revision: e.revision,
    ...(e.error ? { error: e.error } : {}),
  }) + '\n');
}

/**
 * Record one file transfer through the transfer folder (transferLinks.ts): a
 * link made, an upload or a download through one. The file's name as the
 * caller gave it and its size; never its contents, the link or its token.
 */
export function recordTransfer(e: {
  identity: CallerIdentity;
  direction: 'upload' | 'download';
  name: string;
  bytes?: number;
  ok: boolean;
  reason?: string;
}): void {
  if (!ENABLED) return;
  appendLine(JSON.stringify({
    ts: new Date().toISOString(),
    event: 'transfer',
    user: e.identity.username,
    identityKind: e.identity.kind,
    direction: e.direction,
    name: e.name,
    ...(e.bytes !== undefined ? { bytes: e.bytes } : {}),
    ok: e.ok,
    ...(e.reason ? { reason: e.reason } : {}),
  }) + '\n');
}

/**
 * Record a rule change refused to an AI caller (the patchbay/ssh_rules_set
 * tool, sshRulesTools.ts), beside the call's own tools/call line. `detail` is a
 * short reason, not always the caller's message; it never repeats long input.
 */
export function recordSshRulesRefused(e: {
  identity: CallerIdentity;
  reason: 'locked' | 'not-granted' | 'invalid';
  detail: string;
}): void {
  if (!ENABLED) return;
  appendLine(JSON.stringify({
    ts: new Date().toISOString(),
    event: 'ssh-rules-refused',
    user: e.identity.username,
    identityKind: e.identity.kind,
    reason: e.reason,
    detail: e.detail,
  }) + '\n');
}

/**
 * Record a change to an admin lock (adminLocks.ts): an admin locking or
 * unlocking it, or, with admin null, the relock timer running out (`reason:
 * 'timer'`) or a gateway start, which always begins locked (`reason: 'start'`).
 */
export function recordLockChange(e: {
  admin: string | null;
  lock: 'aiRuleEdits';
  locked: boolean;
  relockAt: string | null;
  reason?: 'timer' | 'start';
}): void {
  if (!ENABLED) return;
  appendLine(JSON.stringify({
    ts: new Date().toISOString(),
    event: 'admin-lock',
    admin: e.admin,
    lock: e.lock,
    locked: e.locked,
    relockAt: e.relockAt,
    ...(e.reason ? { reason: e.reason } : {}),
  }) + '\n');
}

export function recordToolPinEvent(e: PinEvent): void {
  if (!ENABLED) return;
  appendLine(JSON.stringify({
    ts: new Date().toISOString(),
    event: 'tool-pin',
    action: e.event,
    backend: e.backend,
    tool: e.tool,
    ...(e.oldHash ? { oldHash: e.oldHash } : {}),
    ...(e.newHash ? { newHash: e.newHash } : {}),
    ...(e.reason ? { reason: e.reason } : {}),
    ...(e.admin ? { admin: e.admin } : {}),
  }) + '\n');
}

/**
 * Record a backend state transition (backendHealth.ts): down, connect-failed,
 * reconnected, failed, or an admin reconnect. Rare by construction (backoff and
 * flap protection bound them), so not coalesced. Never throws.
 */
export function recordBackendEvent(t: BackendTransition): void {
  if (!ENABLED) return;
  const { action, backend, ...rest } = t;
  appendLine(JSON.stringify({ ts: new Date().toISOString(), event: 'backend', action, backend, ...rest }) + '\n');
}

/**
 * Write out suppressed counts whose interval has passed, so the tail of a burst
 * is recorded even if no further request arrives. Call periodically.
 */
export function flushRateLimitAudit(now: number = Date.now()): void {
  for (const [id, state] of rateLimitAudit) {
    if (now - state.lastWritten < RATE_LIMIT_AUDIT_INTERVAL_MS) continue;
    if (state.suppressed > 0) {
      writeRateLimitLine(state.last, state.suppressed);
      state.suppressed = 0;
      state.lastWritten = now;
    } else {
      rateLimitAudit.delete(id);
    }
  }
}

/**
 * Resolves once every queued audit line has been written (or `timeoutMs` has
 * passed -- a stuck disk must not hold up shutdown). For the shutdown path.
 */
export function auditDrained(timeoutMs = 2000): Promise<void> {
  return Promise.race([
    writeChain,
    new Promise<void>(resolve => setTimeout(resolve, timeoutMs).unref()),
  ]);
}

export function auditConfigSummary(): string {
  if (!ENABLED) return 'tools/call audit: DISABLED (MCP_AUDIT_DISABLE=true)';
  return `tools/call audit -> ${AUDIT_DIR} (arguments: ${LOG_ARGUMENTS ? 'RECORDED (opt-in)' : 'not recorded'}, retention: ${RETENTION_DAYS}d, max ${MAX_FILE_BYTES / 1048576}MB/file)`;
}
