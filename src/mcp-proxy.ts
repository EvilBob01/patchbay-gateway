import { ensureTransferRoot } from './transferFolder.js';
import type { RequestOrigin } from './transferLinks.js';
import { Server } from "@modelcontextprotocol/server";
import { logger } from './logger.js';
import * as eventsource from 'eventsource';
import path from 'path';
import { fileURLToPath } from 'url';

import { UNKNOWN_IDENTITY, type CallerIdentity } from './identity.js';
import { checkTrifecta, trifectaStateKey, modernTrifectaKey, effectiveModernMode, type TrifectaDecision, type TrifectaConfig } from './trifecta.js';
import { rateKey } from './ratelimit.js';
import { VERSION } from './version.js';
import { type InstanceContext, type ProtocolEra } from './instanceContext.js';
import { registerToolHandlers } from './toolHandlers.js';
import { registerResourcesAndPrompts } from './resourcesPrompts.js';
import { liveServers, startBackends, cleanupBackends } from './backends.js';

// The backend side's public API (backends.ts), for sse.ts, adminApi.ts and the tests.
export { setModernNotifier, probeBackend, getReadiness, getBackendStatus, reconnectBackendNow, onBackendStateChanged,
  updateBackendConnections, reloadBackends, withReloadLock, stopBackends, refreshBackendConnection, getToolPinState, onToolPinsChanged, recheckToolPins,
  approveToolPin, rejectToolPin, approveBackendToolPins, getCurrentProxyState } from './backends.js';

global.EventSource = eventsource.EventSource;

// --- Caller identity, keyed by MCP transport session id -------------------
//
// mcpTransport.ts resolves the credential on each request and registers the resulting
// identity here against the transport's session id; request handlers read it
// back out of `extra.sessionId`.
//
// This is only sound because each client session gets its own Server instance
// (see buildServerInstance). Before that, `extra.sessionId` was derived from a
// single shared `_transport`, so this lookup would have resolved every caller
// to whichever session connected last -- i.e. it would have attributed calls to
// the wrong user. Do not reintroduce a shared server.
const sessionIdentities = new Map<string, CallerIdentity>();
// Where each session's requests came from (Host, X-Forwarded-Proto): the base of
// a transfer link (transferLinks.ts). None for stdio.
const sessionOrigins = new Map<string, RequestOrigin>();

export const setSessionIdentity = (sessionId: string, identity: CallerIdentity, origin?: RequestOrigin): void => {
  sessionIdentities.set(sessionId, identity);
  if (origin) sessionOrigins.set(sessionId, origin);
};

/** Identity bound to a session, if any. Used by mcpTransport.ts for the legacy /message route. */
export const getSessionIdentity = (sessionId: string): CallerIdentity | undefined => sessionIdentities.get(sessionId);

export const clearSessionIdentity = (sessionId: string): void => {
  sessionIdentities.delete(sessionId);
  sessionOrigins.delete(sessionId);
};

/**
 * Identity of the caller behind a request. Falls back to the explicit
 * UNKNOWN_IDENTITY rather than undefined, so the audit trail can never record a
 * null caller or crash trying to read one.
 */
const identityFor = (extra: any): CallerIdentity => {
  const sid = extra?.sessionId as string | undefined;
  return (sid && sessionIdentities.get(sid)) || UNKNOWN_IDENTITY;
};

const __mcpProxyDirname = path.dirname(fileURLToPath(import.meta.url));

// --- Server Creation ---
export const createServer = async () => {
  // Before the backends start: the bundled ssh-mcp is told where the folder is (bundledEnv).
  await ensureTransferRoot();
  await startBackends();

  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms)); // Define sleep

  // Cleanup function needs to handle the *current* list of clients
  const cleanup = cleanupBackends;

  // Backend connections are process-wide and shared; the *protocol* server is not.
  // Callers get a factory instead of a single instance -- see buildServerInstance.
  // `singleUser`: the stdio entry point (index.ts). Its requests carry no
  // session id; this gives its lethal-trifecta state a key of its own.
  return { cleanup, createServerInstance: (opts: ServerInstanceOptions = {}) => buildServerInstance(sleep, opts) };
};

/**
 * Build a fresh Server (protocol) instance with every request handler registered.
 *
 * One of these per client session. They deliberately share the process-wide
 * backend state (backends.ts: currentConnectedClients, toolToClientMap, ...) -- the backends
 * are a process-wide resource -- but each gets its own Protocol, and therefore
 * its own `_transport`.
 *
 * That last part is the whole point. Protocol.connect() assigns `this._transport`
 * and _onrequest() replies via `this._transport`, so a *shared* Server connected
 * to a second transport silently starts sending the first client's responses to
 * the second client. On @modelcontextprotocol/sdk 1.12.0 there is no guard against
 * this at all (later versions throw "Already connected to a transport" instead),
 * so the failure mode here was silent cross-session response delivery rather than
 * an error. Reproduced in repro-session-bleed.mjs before this change.
 */
export interface ServerInstanceOptions {
  /** One process, one user: the stdio entry point. See trifectaStateKey. */
  singleUser?: boolean;
  /**
   * A 2026-07-28 (stateless) instance: built for exactly one request
   * (mcpTransport.ts), so the caller is known when it is built and there is
   * no session. `clientIp` keys anonymous callers' state (rate limit,
   * lethal trifecta) instead of a session id.
   */
  modern?: { identity: CallerIdentity; clientIp?: string; origin?: RequestOrigin };
}

export type { ProtocolEra } from './instanceContext.js';

/**
 * Cache hints on 2026-07-28 results. Always `private`: every list is filtered
 * per identity by the tool policy, so a shared cache must never serve one
 * caller's list to another. Lists live briefly (pin approvals, policy edits
 * and backend reloads change them; clients on a subscriptions/listen stream
 * hear about it at once). resources/read is per identity too, and passes
 * backend content on, so it is not cached at all.
 */
const MODERN_LIST_TTL_MS = 30_000;
const MODERN_CACHE_HINTS = {
  'tools/list': { ttlMs: MODERN_LIST_TTL_MS, cacheScope: 'private' },
  'prompts/list': { ttlMs: MODERN_LIST_TTL_MS, cacheScope: 'private' },
  'resources/list': { ttlMs: MODERN_LIST_TTL_MS, cacheScope: 'private' },
  'resources/templates/list': { ttlMs: MODERN_LIST_TTL_MS, cacheScope: 'private' },
  'resources/read': { ttlMs: 0, cacheScope: 'private' },
  'server/discover': { ttlMs: 0, cacheScope: 'private' },
} as const;

let warnedAnonymousTrifecta = false;
function warnAnonymousTrifectaOnce(): void {
  if (warnedAnonymousTrifecta) return;
  warnedAnonymousTrifecta = true;
  logger.warn('trifecta: not applied to anonymous 2026-07-28 callers (authentication is off on this gateway). Configure a key or users to have it applied.');
}

function buildServerInstance(sleep: (ms: number) => Promise<unknown>, opts: ServerInstanceOptions = {}) {
  // Create the per-session proxy server instance
  const server = new Server(
    {
      name: "patchbay-gateway",
      version: VERSION,
    },
    {
      capabilities: {
        prompts: {},
        // No `subscribe`: there is no resources/subscribe handler, and the
        // gateway does not forward backends' resources/updated notifications.
        resources: {},
        // Sent when a lazy backend is activated in this session (lazy.ts), and
        // when the approved tool set changes (toolPins.ts).
        tools: { listChanged: true },
      },
      // 2026-07-28 results only (2025-era responses never carry these).
      cacheHints: MODERN_CACHE_HINTS,
    },
  );

  // A modern instance lives for one request; its client hears about changes
  // on its own subscriptions/listen stream (setModernNotifier), not here.
  if (!opts.modern) {
    liveServers.add(server);
    server.onclose = () => { liveServers.delete(server); };
  }

  // --- Per-caller state keys -------------------------------------------------
  //
  // Every enforcement step in the handler modules (toolHandlers.ts, toolCall.ts,
  // lazyTools.ts, resourcesPrompts.ts: authorization, tool pins, collapse, lethal
  // trifecta, rate limit, audit) is the same code for both eras. The eras
  // differ only in where the caller and the keys of their state come from:
  //   legacy  identity bound to the transport session (identityFor), state
  //           keyed by session id (trifectaStateKey) as before;
  //   modern  identity fixed when this one-request instance was built, no
  //           session; trifecta state keyed by identity with a sliding idle
  //           window (trifecta.modern in tool_policy.json), anonymous callers
  //           not checked (auth off), unknown ones refused; rate limit of
  //           anonymous callers keyed by client IP. Never a shared bucket.
  const era: ProtocolEra = opts.modern ? 'modern' : 'legacy';
  const identityOf = (ctx: any): CallerIdentity => opts.modern ? opts.modern.identity : identityFor(ctx);
  const sessionOf = (ctx: any): string | undefined => opts.modern ? undefined : ctx?.sessionId as string | undefined;
  const originOf = (ctx: any): RequestOrigin | undefined => {
    if (opts.modern) return opts.modern.origin;
    const sid = ctx?.sessionId as string | undefined;
    return sid ? sessionOrigins.get(sid) : undefined;
  };
  const trifectaCheck = (sessionId: string | undefined, identity: CallerIdentity, backend: string, tool: string,
      cfg: TrifectaConfig): TrifectaDecision => {
    if (!opts.modern) return checkTrifecta(trifectaStateKey(sessionId, identity, opts.singleUser), identity, backend, tool, cfg);
    // Anonymous callers exist only while authentication is off; by decision,
    // the 2026-07-28 path does not apply the trifecta to them (there is no
    // caller to key the state on). Said once in the log.
    if (identity.kind === 'anonymous') { warnAnonymousTrifectaOnce(); return { allowed: true }; }
    return checkTrifecta(modernTrifectaKey(identity), identity, backend, tool, cfg,
      { idleMs: cfg.modern.idleMinutes * 60_000, mode: effectiveModernMode(cfg) });
  };
  const callRateKey = (identity: CallerIdentity, sessionId: string | undefined): string =>
    rateKey(identity, opts.modern ? (opts.modern.clientIp && `ip:${opts.modern.clientIp}`) : sessionId);

  // Lazy backends (lazy.ts) this session has activated. Per session by
  // construction: one Server instance per client session, gone when it ends.
  const activatedLazy = new Set<string>();

  // What the handler modules get from this instance.
  const inst: InstanceContext = { era, identityOf, sessionOf, originOf, trifectaCheck, callRateKey, activatedLazy, sleep };

  registerToolHandlers(server, inst);

  registerResourcesAndPrompts(server, inst);

  return server;
}
