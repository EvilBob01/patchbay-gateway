// What the handler modules (toolHandlers.ts, toolCall.ts, lazyTools.ts,
// resourcesPrompts.ts) get from the one protocol server instance they serve
// (buildServerInstance, mcp-proxy.ts), and the helpers they share.
import type { CallerIdentity } from './identity.js';
import type { TrifectaConfig, TrifectaDecision } from './trifecta.js';
import type { RequestOrigin } from './transferLinks.js';

/**
 * The protocol era a request arrived in. 'legacy': the 2025-era session
 * protocol (initialize + Mcp-Session-Id on /mcp, or /sse + /message).
 * 'modern': 2026-07-28, stateless, one Server instance per request.
 */
export type ProtocolEra = 'legacy' | 'modern';

/**
 * A backend's result, ready to be returned as the gateway's own. Drops the
 * 2026-07-28 envelope fields a modern backend sets for itself: its cache
 * hints (a backend may say `public`, but the gateway's answer is per
 * identity; see MODERN_CACHE_HINTS in mcp-proxy.ts), its resultType (the gateway's codec
 * sets it) and its serverInfo stamp (the caller is talking to the gateway).
 * Everything else, other _meta included, passes through unchanged.
 */
export function asGatewayResult<T>(result: T): T {
  if (!result || typeof result !== 'object') return result;
  const { ttlMs: _t, cacheScope: _c, resultType: _r, ...rest } = result as any;
  const meta = rest._meta;
  if (meta && typeof meta === 'object' && 'io.modelcontextprotocol/serverInfo' in meta) {
    const { ['io.modelcontextprotocol/serverInfo']: _s, ...otherMeta } = meta;
    if (Object.keys(otherMeta).length) rest._meta = otherMeta; else delete rest._meta;
  }
  return rest as T;
}

/**
 * One protocol server instance, as its handlers see it. Every enforcement
 * step is the same code for both eras; the eras differ only in where the
 * caller and the keys of their state come from (see buildServerInstance).
 */
export interface InstanceContext {
  /** The protocol era this instance serves. */
  era: ProtocolEra;
  /** The caller behind a request (the handler's context). */
  identityOf(ctx: any): CallerIdentity;
  /** The transport session of a request; undefined on the 2026-07-28 path. */
  sessionOf(ctx: any): string | undefined;
  /** Where the request came from, for a transfer link's base URL; undefined for stdio. */
  originOf(ctx: any): RequestOrigin | undefined;
  /** The lethal-trifecta check and record, keyed for this era. */
  trifectaCheck(sessionId: string | undefined, identity: CallerIdentity, backend: string, tool: string,
    cfg: TrifectaConfig): TrifectaDecision;
  /** The rate-limit key for a tools/call. */
  callRateKey(identity: CallerIdentity, sessionId: string | undefined): string;
  /** Lazy backends (lazy.ts) this session has activated. */
  activatedLazy: Set<string>;
  sleep(ms: number): Promise<unknown>;
}
