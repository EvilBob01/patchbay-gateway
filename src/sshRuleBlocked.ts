// Tells listeners (the admin SSE feed, `ssh_rule_blocked`) that the bundled
// ssh-mcp refused a command because of an SSH rule. Reported by the call path
// (toolCall.ts), where every tools/call to a backend is sent.
import { isBundledSshMcp, parseRuleRefusal } from './bundledSshMcp.js';
import { logger } from './logger.js';

/** What a listener gets. Never the command, the rule's label, the caller or any other text of the result. */
export interface SshRuleBlocked {
  /** The backend's name. */
  host: string;
  ruleId: string;
  /** Where the rule comes from, as the refusal words it (`group "cluster"`, `the default list`). */
  source: string;
}

/** An AI can cause refusals in a loop: at most this many events in any WINDOW_MS, over all hosts. */
const MAX_EVENTS = 10;
const WINDOW_MS = 1000;
/** When the last (at most MAX_EVENTS) events were sent, oldest first. */
const sentAt: number[] = [];

const listeners: Array<(blocked: SshRuleBlocked) => unknown> = [];

/** Called for each refused call, up to the limit above. Returns a function that removes the listener. */
export function onSshRuleBlocked(cb: (blocked: SshRuleBlocked) => unknown): () => void {
  listeners.push(cb);
  return () => {
    const i = listeners.indexOf(cb);
    if (i >= 0) listeners.splice(i, 1);
  };
}

function broadcast(blocked: SshRuleBlocked): void {
  const now = performance.now(); // monotonic: a clock change cannot stall the feed
  if (sentAt.length >= MAX_EVENTS) {
    if (now - sentAt[0] < WINDOW_MS) return; // dropped; the audit log has the call
    sentAt.shift();
  }
  sentAt.push(now);
  const failed = (e: any) => logger.error(`SSH rules: blocked-command listener failed: ${e?.message || e}`);
  for (const cb of [...listeners]) {
    try { Promise.resolve(cb(blocked)).catch(failed); } catch (e) { failed(e); }
  }
}

/**
 * Report a backend's answer to a tools/call when it is a rule refusal by the
 * bundled ssh-mcp. `answer`: the whole tool result (never its text alone, which
 * a remote command could have printed), or the message of an error the backend
 * answered with. `conf`: the config the backend was launched with. Listeners
 * run later, so they cannot change or delay the call. True when it was a refusal.
 */
export function reportIfRuleRefusal(backend: string, conf: unknown, answer: unknown): boolean {
  const refusal = parseRuleRefusal(answer);
  if (!refusal || !isBundledSshMcp(conf)) return false;
  const blocked = { host: backend, ruleId: refusal.ruleId, source: refusal.source };
  setImmediate(() => broadcast(blocked));
  return true;
}
