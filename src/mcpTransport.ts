// MCP transport: the northbound MCP endpoints and their per-session state.
//
//   GET  /sse      legacy HTTP+SSE (2024-11-05) stream
//   POST /message  legacy HTTP+SSE client messages
//   ALL  /mcp      Streamable HTTP, both protocol eras:
//                  2025-era (initialize, Mcp-Session-Id): the session path below
//                  2026-07-28 (per-request _meta envelope): stateless, one
//                  Server instance per request (createMcpHandler)
//
// This is the only module that knows about MCP transports and session ids,
// and the one the SDK 2.x dual-era port is meant to replace. Its interface to
// the rest of the gateway is deliberately narrow:
//
//   initMcpSessions()              build the proxy (createServer) and start the idle reaper
//   registerMcpTransportRoutes()   mount the three endpoints; credential check,
//                                  identity and HTTP rate limit come in as McpTransportDeps
//   closeMcpSessions()             close every per-session Server (shutdown)
//   cleanupBackends()              close the backend clients (shutdown)
//
// Moved verbatim out of sse.ts. State owned here, and nowhere else: the two
// transport maps, activeSessions (one MCP Server per client session), the
// idle reaper timer, and the proxy's createServerInstance/cleanup handles.
import { NodeStreamableHTTPServerTransport, StreamableHTTPServerTransportOptions, toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { SSEServerTransport } from "@modelcontextprotocol/server-legacy/sse";
import { createMcpHandler, isLegacyRequest, type AuthInfo, type McpHttpHandler } from "@modelcontextprotocol/server";
import type { Express, Request, Response } from "express";
import crypto from 'crypto';
import { createServer, setSessionIdentity, clearSessionIdentity, getSessionIdentity, setModernNotifier, type ServerInstanceOptions } from "./mcp-proxy.js";
import { UNKNOWN_IDENTITY, type CallerIdentity } from './identity.js';
import { clearSessionTrifecta } from './trifecta.js';
import { logger } from './logger.js';
import { mcpMaxBodyBytes, createMcpBodyParser } from './bodyLimits.js';
import { originFromRequest } from './transferLinks.js';

/**
 * What the transport needs from the rest of the gateway, per request. Each
 * endpoint runs them in this order: credential check (sends 401 and returns
 * false on failure), identity of the authenticated caller, then the HTTP rate
 * limit (sends 429 and returns true when the caller is over it). Only then is
 * the request body read and parsed (bodyLimits.ts; POST /message: after its
 * session-id lookup and the rate limit).
 */
export interface McpTransportDeps {
  /** GET /sse credential check (httpAuth.ts). */
  authenticateSseRequest(req: Request, res: Response, clientId: string): boolean;
  /** /mcp credential check (httpAuth.ts). */
  authenticateMcpRequest(req: Request, res: Response, clientId: string): boolean;
  /** Caller identity behind an already-authenticated request (httpAuth.ts). */
  identityForRequest(req: Request): Promise<CallerIdentity>;
  /** Per-identity HTTP throttle (httpRateLimit.ts). */
  rejectIfHttpRateLimited(req: Request, res: Response, identity: CallerIdentity, sessionId?: string, era?: 'legacy' | 'modern'): Promise<boolean>;
}

const sseTransports = new Map<string, SSEServerTransport>();
const streamableHttpTransports = new Map<string, NodeStreamableHTTPServerTransport>();

// Set once by initMcpSessions().
type ProxyServer = Awaited<ReturnType<typeof createServer>>;
let cleanup: ProxyServer['cleanup'];
let createServerInstance: ProxyServer['createServerInstance'];

interface ManagedSession {
    server: Awaited<ReturnType<typeof createServerInstance>>;
    lastActivity: number;
}
const activeSessions = new Map<string, ManagedSession>();

// --- 2026-07-28 (modern) requests --------------------------------------------
//
// The SDK's modern entry, strict (legacy: 'reject'): 2025-era requests never
// reach it, they are routed to the session path below first. NOT legacy:
// 'stateless', which would serve 2025 clients without their sessions (and so
// without per-session lazy activation and trifecta). The caller is resolved
// by this module's own auth check before the handler runs, and handed to the
// factory as pass-through authInfo; the SDK never derives it from headers.
let modernHandler: McpHttpHandler | undefined;
let modernNodeHandler: ReturnType<typeof toNodeHandler> | undefined;
const MODERN_SCOPE = 'patchbay.caller';

// One body limit for every layer that might read an MCP body: the gateway's
// own parser (the only one that reads it in practice: the body is always
// handed on as parsedBody) and the SDK's maxRequestBodySize, set to the same
// value so a future path that lets the SDK read the stream behaves alike.
// Read at module load, like the other env settings of this module.
const MCP_MAX_BODY_BYTES = mcpMaxBodyBytes();
const parseMcpBody = createMcpBodyParser(MCP_MAX_BODY_BYTES);

/** A protocol version header newer than the last 2025-era revision (2025-11-25). Dates compare as strings. */
const isModernProtocolHeader = (v: unknown): boolean => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && v > '2025-11-25';

/** The pass-through authInfo for one modern request. Carries no credential. */
function modernAuthInfo(scope: NonNullable<ServerInstanceOptions['modern']>): AuthInfo {
  return { token: '', clientId: `${scope.identity.kind}:${scope.identity.username}`, scopes: [], extra: { [MODERN_SCOPE]: scope } };
}

// Drop a session's server instance and forget it. Safe to call for an unknown id.
const disposeSession = (sessionId: string | undefined, reason: string) => {
    if (!sessionId) return;
    // Unconditional, and before the early return below: an identity must never
    // outlive the session it was resolved for, nor accumulate for sessions whose
    // server instance has already gone.
    clearSessionIdentity(sessionId);
    // Same rule for lethal-trifecta state: it belongs to this session id only.
    clearSessionTrifecta(sessionId);
    const session = activeSessions.get(sessionId);
    if (!session) return;
    activeSessions.delete(sessionId);
    session.server.close().catch((e: any) =>
        logger.warn(`Error closing server for session ${sessionId} (${reason}): ${e?.message || e}`));
};

const touchSession = (sessionId: string | undefined) => {
    if (!sessionId) return;
    const session = activeSessions.get(sessionId);
    if (session) session.lastActivity = Date.now();
};

// Reap sessions whose client vanished without a clean close. Without this, every
// dropped connection leaks a Server instance for the life of the process.
const SESSION_IDLE_TIMEOUT_MS = (Number(process.env.MCP_SESSION_IDLE_MINUTES) || 30) * 60 * 1000;
const SESSION_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/** Build the proxy (backend connections, handlers) and start the idle reaper. Call once, at startup. */
export async function initMcpSessions(): Promise<void> {
    // One Server (protocol) instance per client session, not one shared across all of
    // them. A shared instance silently misroutes responses: Protocol.connect() sets
    // `this._transport` and replies go back out through it, so the most recently
    // connected client receives every other client's responses. On SDK 1.12.0 there is
    // no guard against connecting twice, so this failed silently rather than throwing.
    // Both gateways are multi-user, so this was live. See repro-session-bleed.mjs.
    ({ cleanup, createServerInstance } = await createServer());

    modernHandler = createMcpHandler((ctx) => {
        const scope = ctx.authInfo?.extra?.[MODERN_SCOPE] as ServerInstanceOptions['modern'] | undefined;
        // Only this module calls the handler, always with a scope; anything
        // else is a wiring bug, and must not be served as some default caller.
        if (!scope) throw new Error('modern MCP request without a resolved caller');
        return createServerInstance({ modern: scope });
    }, {
        legacy: 'reject',
        maxRequestBodySize: MCP_MAX_BODY_BYTES,
        onerror: (e) => logger.warn(`/mcp (2026-07-28): ${e?.message || e}`),
    });
    modernNodeHandler = toNodeHandler(modernHandler, {
        maxRequestBodySize: MCP_MAX_BODY_BYTES,
        onerror: (e) => logger.error(`/mcp (2026-07-28): ${e?.message || e}`),
    });
    setModernNotifier(modernHandler.notify);
    logger.log(`MCP request body limit: ${MCP_MAX_BODY_BYTES} bytes (PATCHBAY_MCP_MAX_BODY_MB).`);

    setInterval(() => {
        const now = Date.now();
        for (const [sessionId, session] of [...activeSessions.entries()]) {
            if (now - session.lastActivity <= SESSION_IDLE_TIMEOUT_MS) continue;
            logger.log(`Session ${sessionId} idle for over ${SESSION_IDLE_TIMEOUT_MS / 60000} minutes; cleaning up.`);
            disposeSession(sessionId, 'idle');
            sseTransports.get(sessionId)?.close?.().catch(() => {});
            sseTransports.delete(sessionId);
            streamableHttpTransports.get(sessionId)?.close?.().catch(() => {});
            streamableHttpTransports.delete(sessionId);
        }
    }, SESSION_SWEEP_INTERVAL_MS).unref();
}

/**
 * Close every MCP session opened anonymously (auth was off when it connected).
 * Called when authentication switches on at runtime: /mcp re-checks the
 * credential on every request, but a /sse session is authorised by its session
 * id alone on POST /message, so it would otherwise stay usable without one.
 */
export function closeAnonymousSessions(): void {
    const anonymous = (id: string) => getSessionIdentity(id)?.kind === 'anonymous';
    let closed = 0;
    for (const [sessionId, transport] of [...sseTransports.entries()]) {
        if (!anonymous(sessionId)) continue;
        sseTransports.delete(sessionId);
        disposeSession(sessionId, 'authentication enabled');
        transport.close?.().catch(() => {});
        closed++;
    }
    for (const [sessionId, transport] of [...streamableHttpTransports.entries()]) {
        if (!anonymous(sessionId)) continue;
        streamableHttpTransports.delete(sessionId);
        disposeSession(sessionId, 'authentication enabled');
        transport.close?.().catch(() => {});
        closed++;
    }
    if (closed) logger.log(`Closed ${closed} anonymous MCP session(s): authentication is now on.`);
}

/** Close every per-session MCP Server (graceful shutdown). */
export async function closeMcpSessions(): Promise<void> {
    await modernHandler?.close().catch((e: any) => logger.warn(`Error closing the 2026-07-28 handler: ${e?.message || e}`));
    logger.log(`Closing ${activeSessions.size} active session server(s)...`);
    await Promise.all([...activeSessions.entries()].map(([sessionId, session]) =>
        session.server.close().catch((e: any) =>
            logger.warn(`Error closing session ${sessionId}: ${e?.message || e}`))));
    activeSessions.clear();
    logger.log("MCP Server closed.");
}

/** Close the backend clients (graceful shutdown, after closeMcpSessions()). */
export async function cleanupBackends(): Promise<void> {
    await cleanup();
}

/** Mount GET /sse, ALL /mcp and POST /message, in that order. */
export function registerMcpTransportRoutes(app: Express, deps: McpTransportDeps): void {
  const { authenticateSseRequest, authenticateMcpRequest, identityForRequest, rejectIfHttpRateLimited } = deps;

  // No longer creating a single mainHttpTransport at startup for /mcp.
  // Transports for /mcp will be created dynamically per session.

  app.get("/sse", async (req, res) => {
    const clientId = req.ip || `client-${Date.now()}`;
    logger.log(`[${clientId}] SSE connection received`);

    if (!authenticateSseRequest(req, res, clientId)) return;


    // Resolved once per connection, after the auth check above has passed.
    const reqIdentity = await identityForRequest(req);
    if (await rejectIfHttpRateLimited(req, res, reqIdentity)) return;

    let clientTransport: SSEServerTransport | null = null;
    const sessionIdFromClientQuery = req.query.session_id as string | undefined;
    let actualTransportSessionId: string | undefined; // The ID generated and used by the SSEServerTransport instance

    try {
      // If client provides a session_id in query, and it exists on the server,
      // it implies an attempt to reconnect or a stale client. Clean up the old one.
      if (sessionIdFromClientQuery && sseTransports.has(sessionIdFromClientQuery)) {
        logger.log(`[${clientId}] Client provided existing session ID: ${sessionIdFromClientQuery}. Closing and removing old transport.`);
        const existingTransport = sseTransports.get(sessionIdFromClientQuery)!;
        sseTransports.delete(sessionIdFromClientQuery); // Remove old one from map
        if (typeof existingTransport.close === 'function') {
          existingTransport.close().catch(err =>
            logger.warn(`[${clientId}] Non-critical error closing existing transport for session ${sessionIdFromClientQuery}:`, err)
          );
        }
        logger.log(`[${clientId}] Old transport for session ${sessionIdFromClientQuery} removed. Active sessions: ${sseTransports.size}`);
      } else if (sessionIdFromClientQuery) {
        logger.log(`[${clientId}] Client provided session ID ${sessionIdFromClientQuery}, but no active session found for it. A new session will be created.`);
      }

      // Always create a new SSEServerTransport.
      // It will generate its own internal sessionId, which will be sent to the client via the 'endpoint' event.
      // The client is expected to use this server-provided sessionId for subsequent POST /message requests.
      logger.log(`[${clientId}] Creating new SSEServerTransport...`);
      clientTransport = new SSEServerTransport("/message", res);
      actualTransportSessionId = clientTransport.sessionId; // Get the ID generated by the transport itself

      if (!actualTransportSessionId) {
        throw new Error("Failed to obtain session ID from new SSE transport instance.");
      }
      
      sseTransports.set(actualTransportSessionId, clientTransport); // Store the new transport with its own generated ID
      logger.log(`[${clientId}] New SSE transport created. Actual Session ID for this connection: ${actualTransportSessionId}. Client initially provided: ${sessionIdFromClientQuery || 'none'}. Active sessions: ${sseTransports.size}`);
      
      const currentTransport = clientTransport; // To use in closures for onclose/onerror
      const currentSessionId = actualTransportSessionId; // To use in closures

      // Bind the caller to this session, so request handlers can attribute calls
      // to it via extra.sessionId.
      setSessionIdentity(currentSessionId, reqIdentity, originFromRequest(req));

      currentTransport.onerror = (err: any) => {
        logger.error(`[${clientId}] SSE transport error for session ${currentSessionId}: ${err?.stack || err?.message || err}`);
        sseTransports.delete(currentSessionId);
        disposeSession(currentSessionId, 'transport error');
        logger.log(`[${clientId}] Session ${currentSessionId} removed due to error. Active sessions: ${activeSessions.size}`);
      };

      currentTransport.onclose = () => {
        logger.log(`[${clientId}] SSE client disconnected for session ${currentSessionId}.`);
        sseTransports.delete(currentSessionId);
        disposeSession(currentSessionId, 'transport close');
        logger.log(`[${clientId}] Session ${currentSessionId} removed on close. Active sessions: ${activeSessions.size}`);
      };

      logger.log(`[${clientId}] Creating per-session server instance for session ${currentSessionId}...`);
      const sessionServer = createServerInstance();
      await sessionServer.connect(currentTransport);
      activeSessions.set(currentSessionId, { server: sessionServer, lastActivity: Date.now() });
      logger.log(`[${clientId}] SSE client connected successfully for session ${currentSessionId}. Active sessions: ${activeSessions.size}`);

    } catch (error: any) {
      const logSessionIdOnError = actualTransportSessionId || sessionIdFromClientQuery || "unknown_during_error_handling";
      logger.error(`[${clientId}] Failed during SSE setup or connection for session attempt related to ${logSessionIdOnError}:`, error);
      
      // If a transport was created and added to the map, ensure it's cleaned up on error.
      if (actualTransportSessionId && sseTransports.has(actualTransportSessionId)) {
         sseTransports.delete(actualTransportSessionId);
         logger.log(`[${clientId}] Transport for session ${actualTransportSessionId} removed due to setup/connection error. Active sessions: ${sseTransports.size}`);
      }
      // Ensure clientTransport (if partially created) is closed on error.
      if (clientTransport && typeof clientTransport.close === 'function') {
        clientTransport.close().catch((e: any) => logger.error(`[${clientId}] Error closing transport for session ${logSessionIdOnError} after connection failure:`, e));
      }
      if (!res.headersSent) {
        res.status(500).send('Failed to establish SSE connection');
      }
    }
  });

  // Removed GET /message?action=new_session endpoint as it's deemed unnecessary.
  // The client should rely on the sessionId provided by the 'endpoint' event from the /sse connection.

  app.all("/mcp", async (req, res) => { // Changed to app.all to handle GET for SSE and POST for messages
    const clientId = req.ip || `client-http-${Date.now()}`;
    logger.log(`[${clientId}] Received ${req.method} request on /mcp`);

    // Authentication check (similar to /sse)
    if (!authenticateMcpRequest(req, res, clientId)) return;

    // Resolved once per request, after the auth check above has passed. Re-bound
    // below on every request, not just at session creation, so the attribution
    // always reflects the credential that authenticated *this* request.
    const reqIdentity = await identityForRequest(req);
    const clientSessionHeader = req.headers['mcp-session-id'] as string | undefined;

    // 2026-07-28 has no sessions, so no GET stream and no DELETE: a client
    // that says it speaks it (MCP-Protocol-Version) gets 405, not the
    // 2025-era "Server not initialized". Without the header, unchanged.
    if (!clientSessionHeader && modernNodeHandler && (req.method === 'GET' || req.method === 'DELETE')
        && isModernProtocolHeader(req.headers['mcp-protocol-version'])) {
      res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
      return;
    }

    // HTTP rate limit before the body is read. The era is not known yet (the
    // SDK classifies on the body), so the audit record takes it from the
    // headers: a 2026-07-28 client sends its MCP-Protocol-Version on every
    // request, and Mcp-Session-Id means a 2025-era session.
    const eraHint = !clientSessionHeader && isModernProtocolHeader(req.headers['mcp-protocol-version']) ? 'modern' : 'legacy';
    if (await rejectIfHttpRateLimited(req, res, reqIdentity, clientSessionHeader, eraHint)) return;

    // Only now read and parse the body (bounded; 413 / 400 answered here).
    if (!await parseMcpBody(req, res)) return;

    // Era routing. A request with Mcp-Session-Id belongs to a 2025-era session
    // whatever else it carries; otherwise the SDK's own classifier decides
    // (initialize, claim-less POSTs and body-less GET/DELETE are legacy). The
    // body was parsed just above, so it is passed in.
    if (!clientSessionHeader && modernNodeHandler) {
      let legacy = true;
      try {
        legacy = await isLegacyRequest(await toWebRequest(req as any, req.body, { maxRequestBodySize: MCP_MAX_BODY_BYTES }), req.body,
          { maxRequestBodySize: MCP_MAX_BODY_BYTES });
      } catch (e: any) {
        logger.warn(`[${clientId}] /mcp: could not classify the request (${e?.message || e}); serving it as 2025-era.`);
      }
      if (!legacy) {
        logger.log(`[${clientId}] /mcp: 2026-07-28 request (${(req.body as any)?.method ?? req.method}); stateless.`);
        (req as any).auth = modernAuthInfo({ identity: reqIdentity, clientIp: req.ip || req.socket.remoteAddress, origin: originFromRequest(req) });
        await modernNodeHandler(req as any, res, req.body);
        return;
      }
    }

    let httpTransport: NodeStreamableHTTPServerTransport | undefined;
    const clientProvidedSessionId = req.headers['mcp-session-id'] as string | undefined;
    let transportSessionIdToUse: string | undefined = clientProvidedSessionId;

    if (clientProvidedSessionId) {
      httpTransport = streamableHttpTransports.get(clientProvidedSessionId);
      if (!httpTransport) {
        logger.warn(`[${clientId}] /mcp: Client provided Mcp-Session-Id '${clientProvidedSessionId}', but no active transport found. Responding 404.`);
        if (!res.headersSent) {
          res.status(404).json({
              jsonrpc: "2.0",
              error: { code: -32000, message: `Session not found for Mcp-Session-Id: ${clientProvidedSessionId}` },
              id: (req.body as any)?.id ?? null
          });
        }
        return;
      }
      logger.log(`[${clientId}] /mcp: Using existing transport for Mcp-Session-Id: ${clientProvidedSessionId}`);
      setSessionIdentity(clientProvidedSessionId, reqIdentity, originFromRequest(req));
      touchSession(clientProvidedSessionId); // keep the idle sweep from reaping an active session
    } else {
      // No Mcp-Session-Id from client, or it's an InitializeRequest that might not have one yet.
      // Create a new transport. The transport itself will generate a session ID.
      logger.log(`[${clientId}] /mcp: No Mcp-Session-Id from client, or new session. Creating new StreamableHTTPServerTransport.`);
      const tempGeneratedIdForEarlyMap = `pending-${crypto.randomBytes(8).toString('hex')}`;
      let capturedHttpTransportInstance: NodeStreamableHTTPServerTransport | null = null; // To ensure closure captures the correct instance

      const newTransportOptions: StreamableHTTPServerTransportOptions = {
          sessionIdGenerator: () => crypto.randomUUID(), // Use crypto.randomUUID for session ID generation
          enableJsonResponse: false,
          maxRequestBodySize: MCP_MAX_BODY_BYTES,
          onsessioninitialized: (sdkGeneratedSessionId: string) => {
              logger.log(`[${clientId}] /mcp: SDK 'onsessioninitialized' called. SDK Session ID: ${sdkGeneratedSessionId}`);
              if (capturedHttpTransportInstance) {
                  // The SDK has now initialized the session and `capturedHttpTransportInstance.sessionId` should be set.
                  // Verify it matches sdkGeneratedSessionId for sanity.
                  if (capturedHttpTransportInstance.sessionId !== sdkGeneratedSessionId) {
                      logger.warn(`[${clientId}] /mcp: Discrepancy! sdkGeneratedSessionId (${sdkGeneratedSessionId}) vs transport.sessionId (${capturedHttpTransportInstance.sessionId}). Using sdkGeneratedSessionId.`);
                  }
                  const finalSessionId = sdkGeneratedSessionId; // Use the ID from the callback
                  // Bound against the FINAL id only. Nothing is ever registered
                  // against the temp id, so the remap below cannot orphan an
                  // identity entry.
                  setSessionIdentity(finalSessionId, reqIdentity, originFromRequest(req));

                  // Keep the per-session server registry in step with the transport map.
                  // The instance was registered under the temp ID at connect time,
                  // before the SDK had issued the real one.
                  const managedSession = activeSessions.get(tempGeneratedIdForEarlyMap);
                  if (managedSession && finalSessionId !== tempGeneratedIdForEarlyMap) {
                      activeSessions.delete(tempGeneratedIdForEarlyMap);
                      activeSessions.set(finalSessionId, managedSession);
                      logger.log(`[${clientId}] /mcp: Session server remapped from temp '${tempGeneratedIdForEarlyMap}' to final '${finalSessionId}'.`);
                  }

                  if (streamableHttpTransports.has(tempGeneratedIdForEarlyMap)) {
                      const transportInstanceFromMap = streamableHttpTransports.get(tempGeneratedIdForEarlyMap);
                      if (transportInstanceFromMap === capturedHttpTransportInstance) {
                          streamableHttpTransports.delete(tempGeneratedIdForEarlyMap);
                          streamableHttpTransports.set(finalSessionId, capturedHttpTransportInstance);
                          if (transportSessionIdToUse === tempGeneratedIdForEarlyMap) {
                              transportSessionIdToUse = finalSessionId;
                          }
                          logger.log(`[${clientId}] /mcp: Transport map updated. Temp ID '${tempGeneratedIdForEarlyMap}' replaced with final '${finalSessionId}'. Active: ${streamableHttpTransports.size}`);
                      } else {
                          logger.error(`[${clientId}] /mcp: Mismatch during onsessioninitialized! Temp ID ${tempGeneratedIdForEarlyMap} found but instance differs.`);
                          if (!streamableHttpTransports.has(finalSessionId) || streamableHttpTransports.get(finalSessionId) !== capturedHttpTransportInstance) {
                             streamableHttpTransports.set(finalSessionId, capturedHttpTransportInstance);
                             logger.warn(`[${clientId}] /mcp: Force-mapped transport with final ID '${finalSessionId}' due to instance mismatch.`);
                          }
                      }
                  } else {
                      if (!streamableHttpTransports.has(finalSessionId) || streamableHttpTransports.get(finalSessionId) !== capturedHttpTransportInstance) {
                          streamableHttpTransports.set(finalSessionId, capturedHttpTransportInstance);
                          if (transportSessionIdToUse === tempGeneratedIdForEarlyMap) {
                             transportSessionIdToUse = finalSessionId;
                          }
                          logger.log(`[${clientId}] /mcp: Transport (re)added to map with final ID '${finalSessionId}' (temp not found or instance check). Active: ${streamableHttpTransports.size}`);
                      }
                  }
              } else {
                   logger.error(`[${clientId}] /mcp: onsessioninitialized called but capturedHttpTransportInstance is null. SDK SessionId: ${sdkGeneratedSessionId}`);
              }
          },
      };

      httpTransport = new NodeStreamableHTTPServerTransport(newTransportOptions);
      capturedHttpTransportInstance = httpTransport; // Capture for the onsessioninitialized closure
      
      // Store with a temporary ID. This will be updated by onsessioninitialized when the SDK provides the actual session ID.
      transportSessionIdToUse = tempGeneratedIdForEarlyMap;
      streamableHttpTransports.set(tempGeneratedIdForEarlyMap, httpTransport);
      logger.log(`[${clientId}] /mcp: New transport created. Stored with temp ID: ${tempGeneratedIdForEarlyMap}. Active transports: ${streamableHttpTransports.size}`);

      const currentTransportForHandlers = httpTransport; // Use this specific instance in handlers

      currentTransportForHandlers.onerror = (error: Error) => {
        // Use currentTransportForHandlers.sessionId if available, otherwise fallback to transportSessionIdToUse (which might be temp or final)
        const idToClean = currentTransportForHandlers.sessionId || transportSessionIdToUse;
        logger.error(`[${clientId}] /mcp: StreamableHTTPServerTransport error for session related to ${idToClean}:`, error);
        
        if (streamableHttpTransports.get(tempGeneratedIdForEarlyMap) === currentTransportForHandlers) {
          streamableHttpTransports.delete(tempGeneratedIdForEarlyMap);
        }
        if (currentTransportForHandlers.sessionId && streamableHttpTransports.get(currentTransportForHandlers.sessionId) === currentTransportForHandlers) {
          streamableHttpTransports.delete(currentTransportForHandlers.sessionId);
        }
        disposeSession(tempGeneratedIdForEarlyMap, 'transport error');
        disposeSession(currentTransportForHandlers.sessionId, 'transport error');
        logger.log(`[${clientId}] /mcp: Session ${idToClean} removed due to error. Active transports: ${streamableHttpTransports.size}, sessions: ${activeSessions.size}`);
      };

      currentTransportForHandlers.onclose = () => {
        const idToClean = currentTransportForHandlers.sessionId || transportSessionIdToUse;
        logger.log(`[${clientId}] /mcp: StreamableHTTPServerTransport closed for session related to ${idToClean}.`);
        if (streamableHttpTransports.get(tempGeneratedIdForEarlyMap) === currentTransportForHandlers) {
          streamableHttpTransports.delete(tempGeneratedIdForEarlyMap);
        }
        if (currentTransportForHandlers.sessionId && streamableHttpTransports.get(currentTransportForHandlers.sessionId) === currentTransportForHandlers) {
          streamableHttpTransports.delete(currentTransportForHandlers.sessionId);
        }
        disposeSession(tempGeneratedIdForEarlyMap, 'transport close');
        disposeSession(currentTransportForHandlers.sessionId, 'transport close');
        logger.log(`[${clientId}] /mcp: Session ${idToClean} removed on close. Active transports: ${streamableHttpTransports.size}, sessions: ${activeSessions.size}`);
      };

      try {
        // Registered under the temp ID; onsessioninitialized remaps it to the real one.
        const sessionServer = createServerInstance();
        await sessionServer.connect(currentTransportForHandlers);
        activeSessions.set(tempGeneratedIdForEarlyMap, { server: sessionServer, lastActivity: Date.now() });
        logger.log(`[${clientId}] /mcp: New transport (temp ID: ${transportSessionIdToUse}, awaiting final SDK sessionId) connected. Active sessions: ${activeSessions.size}`);
      } catch (connectError: any) {
        logger.error(`[${clientId}] /mcp: Failed to connect new transport to server:`, connectError);
        streamableHttpTransports.delete(tempGeneratedIdForEarlyMap); // Clean up temp entry
        if (!res.headersSent) {
          res.status(500).json({
              jsonrpc: "2.0",
              error: { code: -32001, message: `Failed to connect new MCP transport: ${connectError.message}` },
              id: (req.body as any)?.id ?? null
          });
        }
        return;
      }
    }

    if (!httpTransport) {
      // This case should ideally be caught earlier if clientProvidedSessionId was present but not found.
      // If it's a new session and httpTransport somehow didn't get created.
      logger.error(`[${clientId}] /mcp: Transport is unexpectedly undefined before handling request.`);
      if (!res.headersSent) {
          res.status(500).json({
              jsonrpc: "2.0",
              error: { code: -32002, message: "MCP transport not available for session." },
              id: (req.body as any)?.id ?? null
          });
      }
      return;
    }

    logger.log(`[${clientId}] /mcp: About to call transport.handleRequest for session ${transportSessionIdToUse || httpTransport.sessionId} - Method: ${req.method}`);
    try {
      // The SDK's StreamableHTTPServerTransport.handleRequest should:
      // - For new sessions (e.g., on InitializeRequest), establish the session,
      //   generate/obtain a session ID, and ensure Mcp-Session-Id header is in the response.
      // - For existing sessions, use the provided Mcp-Session-Id.
      // - Handle both POST (for client messages) and GET (for server-initiated SSE streams).
      await httpTransport.handleRequest(req, res, req.body);
      logger.log(`[${clientId}] /mcp: transport.handleRequest completed for session ${transportSessionIdToUse || httpTransport.sessionId}. Response stream managed by transport.`);
    } catch (error: any) {
      const idToLog = transportSessionIdToUse || httpTransport.sessionId;
      logger.error(`[${clientId}] /mcp: Error during transport.handleRequest for session ${idToLog}:`, error);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32603, message: `Internal server error during MCP request handling: ${error.message || error}` },
          id: (req.body as any)?.id ?? null
        }) + '\n');
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
  app.post("/message", async (req, res) => {
    const sessionId = req.query.sessionId as string;
    logger.log(`Received POST /message for Session ID: ${sessionId}`);

    if (!sessionId) {
      logger.error("POST /message error: Missing sessionId query parameter.");
      return res.status(400).send({ error: "Missing sessionId query parameter" });
    }

    const transport = sseTransports.get(sessionId);

    if (!transport) {
      logger.error(`POST /message error: No active transport found for Session ID: ${sessionId}`);
      return res.status(404).send({ error: `No active session found for ID ${sessionId}` });
    }

    if (await rejectIfHttpRateLimited(req, res, getSessionIdentity(sessionId) || UNKNOWN_IDENTITY, sessionId)) return;
    // The session id is this endpoint's credential: parse only after it and the rate limit.
    if (!await parseMcpBody(req, res)) return;

    logger.log(`Found transport for session ${sessionId}. Handling POST message...`);
    try {
      await transport.handlePostMessage(req, res, req.body);
      logger.log(`Successfully handled POST for session ${sessionId}`);
    } catch (error: any) {
      logger.error(`Error in transport.handlePostMessage for session ${sessionId}:`, error);
      if (!res.headersSent) {
        res.status(500).send({ error: "Failed to process message via transport" });
      }
    }
  });

}
