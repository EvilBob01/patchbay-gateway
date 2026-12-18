// How long the gateway waits for a backend to answer a tools/call.
//
// mcp_server.json:
//   "proxy": { "toolCallTimeoutMs": 60000, "toolCallMaxTotalMs": 3600000 }
//   "mcpServers": { "<backend>": { ..., "callTimeoutMs": 600000 } }
//
// callTimeoutMs (per backend), else an ssh-mcp backend's own --timeout=<ms>
// plus a short grace, else proxy.toolCallTimeoutMs, else 60 s. The timer
// restarts whenever the backend reports progress for the call, but the whole
// call never runs past toolCallMaxTotalMs (or its own timeout, if longer).
// Values are whole milliseconds from MIN_CALL_TIMEOUT_MS to MAX_CALL_TIMEOUT_MS.
import { isSshMcpBackend } from './sshPolicy.js';

export const DEFAULT_CALL_TIMEOUT_MS = 60_000;
export const MIN_CALL_TIMEOUT_MS = 1_000;
export const MAX_CALL_TIMEOUT_MS = 3_600_000;
export const DEFAULT_CALL_MAX_TOTAL_MS = MAX_CALL_TIMEOUT_MS;
/**
 * Added to an ssh-mcp backend's --timeout: ssh-mcp's own timeout fires first
 * and returns its own answer, rather than the gateway giving up at the same
 * instant.
 */
export const SSH_MCP_TIMEOUT_GRACE_MS = 5_000;

/** Why a timeout value is not usable, or undefined when it is. */
export function callTimeoutProblem(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return 'must be a whole number of milliseconds';
  if (value < MIN_CALL_TIMEOUT_MS || value > MAX_CALL_TIMEOUT_MS) {
    return `must be from ${MIN_CALL_TIMEOUT_MS} to ${MAX_CALL_TIMEOUT_MS} ms (1 s to 1 h)`;
  }
  return undefined;
}

/** Every unusable timeout setting in an mcp_server.json object, as "<where> <problem>" lines. */
export function callTimeoutProblems(config: any): string[] {
  const out: string[] = [];
  const check = (where: string, v: unknown) => {
    if (v === undefined) return;
    const p = callTimeoutProblem(v);
    if (p) out.push(`${where} ${p} (got ${JSON.stringify(v)})`);
  };
  if (config?.proxy && typeof config.proxy === 'object') {
    check('proxy.toolCallTimeoutMs', config.proxy.toolCallTimeoutMs);
    check('proxy.toolCallMaxTotalMs', config.proxy.toolCallMaxTotalMs);
  }
  const servers = config?.mcpServers;
  if (servers && typeof servers === 'object') {
    for (const [key, conf] of Object.entries(servers)) {
      if (conf && typeof conf === 'object') check(`mcpServers.${key}.callTimeoutMs`, (conf as any).callTimeoutMs);
    }
  }
  return out;
}

/**
 * Remove every unusable timeout setting from a loaded config (in place), so
 * the defaults apply; returns what was removed, for the log. A bad value in
 * the file never stops the gateway.
 */
export function dropInvalidCallTimeouts(config: any): string[] {
  const problems = callTimeoutProblems(config);
  if (!problems.length) return problems;
  const proxy = config?.proxy;
  if (proxy && typeof proxy === 'object') {
    for (const k of ['toolCallTimeoutMs', 'toolCallMaxTotalMs']) {
      if (proxy[k] !== undefined && callTimeoutProblem(proxy[k])) delete proxy[k];
    }
  }
  for (const conf of Object.values(config?.mcpServers ?? {})) {
    if (conf && typeof conf === 'object' && (conf as any).callTimeoutMs !== undefined && callTimeoutProblem((conf as any).callTimeoutMs)) {
      delete (conf as any).callTimeoutMs;
    }
  }
  return problems;
}

/** An ssh-mcp backend's own --timeout=<ms> (last one wins, as in its parser), when usable. */
export function sshMcpTimeoutMs(conf: any): number | undefined {
  if (!isSshMcpBackend(conf)) return undefined;
  let value: string | undefined;
  for (const a of Array.isArray(conf.args) ? conf.args : []) {
    if (typeof a === 'string' && a.startsWith('--timeout=')) value = a.slice('--timeout='.length);
  }
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const ms = Number(value);
  return ms > 0 ? ms : undefined;
}

export type CallTimeoutSource = 'backend' | 'ssh-mcp' | 'gateway' | 'default';

export interface CallTimeout {
  /** Longest wait for an answer, restarted by each progress report. */
  timeoutMs: number;
  /** Longest the call may run in all, progress or not. */
  maxTotalMs: number;
  /** Where timeoutMs came from. */
  source: CallTimeoutSource;
}

/** The timeouts for a tools/call to the backend with this config, under these proxy settings. */
export function resolveCallTimeout(conf: any, proxy: { toolCallTimeoutMs?: number; toolCallMaxTotalMs?: number } | undefined): CallTimeout {
  const usable = (v: unknown): v is number => callTimeoutProblem(v) === undefined;
  let timeoutMs: number;
  let source: CallTimeoutSource;
  const ssh = sshMcpTimeoutMs(conf);
  if (usable(conf?.callTimeoutMs)) { timeoutMs = conf.callTimeoutMs; source = 'backend'; }
  else if (ssh !== undefined) { timeoutMs = Math.min(ssh + SSH_MCP_TIMEOUT_GRACE_MS, MAX_CALL_TIMEOUT_MS); source = 'ssh-mcp'; }
  else if (usable(proxy?.toolCallTimeoutMs)) { timeoutMs = proxy.toolCallTimeoutMs; source = 'gateway'; }
  else { timeoutMs = DEFAULT_CALL_TIMEOUT_MS; source = 'default'; }
  const maxTotal = usable(proxy?.toolCallMaxTotalMs) ? proxy.toolCallMaxTotalMs : DEFAULT_CALL_MAX_TOTAL_MS;
  return { timeoutMs, maxTotalMs: Math.max(maxTotal, timeoutMs), source };
}

/** "75 s", "10 min", "1 h 30 s", for messages. */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return [h ? `${h} h` : '', m ? `${m} min` : '', r ? `${r} s` : ''].filter(Boolean).join(' ');
}
