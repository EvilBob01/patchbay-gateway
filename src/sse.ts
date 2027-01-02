// Patchbay Gateway HTTP entry point (build/sse.js): builds the Express app and
// mounts everything in a fixed order, then listens and handles shutdown.
//
//   1. GET /healthz
//   2. MCP proxy + per-session reaper        mcpTransport.ts  initMcpSessions()
//   3. MCP credentials, config summaries     httpAuth.ts      loadApiCredentials()
//   4. HTTP rate-limit sweep                 httpRateLimit.ts startRateLimitSweep()
//      ssh_rules.json hand-edit watcher      sshRules.ts      startSshRulesWatcher()
//      tool_policy.json hand-edit watcher    policy.ts        startPolicyWatcher()
//   5. admin UI and /admin/* (if enabled)    adminApi.ts      registerAdminRoutes()
//   6. GET /readyz
//   7. /sse, /mcp, /message                  mcpTransport.ts  registerMcpTransportRoutes()
//
// The order is load-bearing: the admin session cookie middleware runs before
// /readyz (which reads it) and before the MCP endpoints. There is no global
// body parser: the MCP endpoints parse after their credential check and rate
// limit, the admin API under /admin (bodyLimits.ts). Keep new routes in the
// module that owns their area.
import express from "express";
import { pinsConfigSummary } from './toolPins.js';
import { auditConfigSummary, flushRateLimitAudit, auditDrained, recordLockChange } from './audit.js';
import { mergeTextContentConfigSummary } from './tool-result.js';
import { collapseToolsConfigSummary } from './collapse.js';
import { rateLimitConfigSummary } from './ratelimit.js';
import { getReadiness } from "./mcp-proxy.js";
import http from 'http';
import { logger } from './logger.js';
// The terminal module (a shell PTY in the browser) is imported by adminApi.ts,
// and only when PATCHBAY_ENABLE_TERMINAL is on.
import { envFlag, readAdminFeatures, adminPasswordProblem } from './adminFeatures.js';
import { loadApiCredentials, onAuthEnabled, isAuthEnabled, hasAllowedKeys, identityForRequest, authenticateSseRequest, authenticateMcpRequest } from './httpAuth.js';
import { rejectIfHttpRateLimited, startRateLimitSweep } from './httpRateLimit.js';
import { initMcpSessions, registerMcpTransportRoutes, closeMcpSessions, cleanupBackends, closeAnonymousSessions } from './mcpTransport.js';
import { registerAdminRoutes } from './adminApi.js';
import { startSshRulesWatcher } from './sshRules.js';
import { startPolicyWatcher } from './policy.js';
import { startTransferSweep, stopTransferSweep } from './transferFolder.js';
import { registerTransferRoutes } from './transferLinks.js';
import { bodyDeadline } from './bodyDeadline.js';

const app = express();

// Readiness probe for installers and supervisors. Always mounted (it does not
// depend on the optional admin UI), needs no credentials, and says nothing but
// "the process is up and routing". Backend health is reported elsewhere.
app.get('/healthz', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ status: 'ok' });
});
// Every request must arrive whole within five minutes; accepted uploads below may take longer.
app.use(bodyDeadline());
// PUT|GET /transfer/<token>: one-time links to the transfer folder (transferLinks.ts).
// Before every other route and body parser: the token is the credential, and the
// upload body is streamed to disk as it arrives.
registerTransferRoutes(app);
const expressServer = http.createServer(app);
// Node closes a connection 5 s after its last response, also when the next request
// is already on its way but nothing of it has been received yet. On Windows (127.0.0.1)
// a large upload on a reused connection was seen to stall for 5.03 s before its
// first byte arrived, so such a save was cut off just before it would have worked.
const KEEP_ALIVE_MS = 20_000;
expressServer.keepAliveTimeout = KEEP_ALIVE_MS;
// Node cuts off a request that takes longer than 5 minutes to arrive: too short for a
// large file over a slow line (transferLinks.ts cuts off a stalled one itself). For
// every other request bodyDeadline.ts keeps the five minutes.
expressServer.requestTimeout = 60 * 60 * 1000;

await initMcpSessions();

await loadApiCredentials();
// Auth can switch on later (first user created in the admin UI); sessions
// opened anonymously before that must not outlive it.
onAuthEnabled(closeAnonymousSessions);
logger.log(auditConfigSummary());
logger.log(rateLimitConfigSummary());
logger.log(mergeTextContentConfigSummary());
logger.log(collapseToolsConfigSummary());
logger.log(pinsConfigSummary());

startRateLimitSweep();
// Files in the transfer folder go after 24 hours (transferFolder.ts); no-op without one.
startTransferSweep();
// Audits hand edits of ssh_rules.json and tells the onSshRulesChanged listeners
// (the admin SSE feed subscribes in adminApi.ts); nothing more to do here.
const stopSshRulesWatcher = startSshRulesWatcher(() => undefined);
const stopPolicyWatcher = startPolicyWatcher();

// Enable Admin UI if ENABLE_ADMIN_UI is 'true', '1' or 'yes' (case-insensitive)
// AND ADMIN_PASSWORD is a real password. The MCP endpoints run either way.
const adminUIRequested = envFlag(process.env.ENABLE_ADMIN_UI);
const adminPasswordIssue = adminPasswordProblem(process.env.ADMIN_PASSWORD);
const enableAdminUI = adminUIRequested && adminPasswordIssue === null;
if (adminUIRequested && adminPasswordIssue) {
    logger.error(`ERROR: Admin UI NOT enabled: ${adminPasswordIssue}. Set a real ADMIN_PASSWORD in the env file and restart. The MCP endpoints are running.`);
}
// The risky admin features, each opt-in on top of the admin UI.
const adminFeatures = readAdminFeatures();

// Loaded only when PATCHBAY_ENABLE_TERMINAL is on; the shutdown handler kills its PTYs.
let terminalModule: typeof import('./terminal.js') | null = null;

if (enableAdminUI) {
    // The lock is in memory only, so this start locked it (adminLocks.ts). Said in
    // the audit log, which would otherwise end on an unlock from before a restart.
    recordLockChange({ admin: null, lock: 'aiRuleEdits', locked: true, relockAt: null, reason: 'start' });
    terminalModule = await registerAdminRoutes(app, adminFeatures);
} else if (!adminUIRequested) {
     logger.log("Admin UI is DISABLED. Set ENABLE_ADMIN_UI=true to enable.");
} // End of the main if (enableAdminUI) block

// Readiness: 200 while every *required* backend is up (mcp_server.json
// `required`; default true, false for lazy backends), else 503. Always mounted,
// like /healthz, which stays liveness-only. Mounted after the admin session
// middleware so it can tell an admin apart: without an admin session it gives
// counts only, never a backend name; with one it also lists the backends that
// are not up (never their last error, which can name hosts and paths).
app.get('/readyz', (req, res) => {
    const { ready, initialized, required, optional, notUp } = getReadiness();
    const admin = Boolean((req as any).session?.user);
    res.set('Cache-Control', 'no-store').status(ready ? 200 : 503)
        .json({ ready, initialized, required, optional, ...(admin ? { notUp } : {}) });
});


// GET /sse, ALL /mcp, POST /message (mcpTransport.ts). Each one checks credentials,
// then resolves the caller and applies the HTTP rate limit, before any MCP work.
registerMcpTransportRoutes(app, { authenticateSseRequest, authenticateMcpRequest, identityForRequest, rejectIfHttpRateLimited });

const PORT = Number(process.env.PORT) || 3663;
// Optional bind address (default: all interfaces). The npx launcher sets
// 127.0.0.1 so a trial gateway is not reachable from the network.
const BIND_HOST = process.env.BIND_HOST?.trim() || undefined;

const onListening = () => {
  const shownHost = !BIND_HOST || BIND_HOST === '0.0.0.0' || BIND_HOST === '::' ? 'localhost'
    : BIND_HOST.includes(':') ? `[${BIND_HOST}]` : BIND_HOST;
  const baseUrl = `http://${shownHost}:${PORT}`;
  logger.log(`Patchbay Gateway is running.`);
  logger.log(`SSE endpoint: ${baseUrl}/sse`);
  logger.log(`Streamable HTTP (MCP) endpoint: ${baseUrl}/mcp`);

  if (isAuthEnabled() && hasAllowedKeys()) {
    // Endpoint shape only -- never log a real key (it would land in journald).
    logger.log(`Example authenticated SSE endpoint: ${baseUrl}/sse?key=<your key>`);
    logger.log(`Example authenticated MCP endpoint: ${baseUrl}/mcp?key=<your key> (or use X-Api-Key header)`);
  }

  if (enableAdminUI) {
      logger.log(`Admin UI available at ${baseUrl}/admin`);
  }
};
if (BIND_HOST) expressServer.listen(PORT, BIND_HOST, onListening);
else expressServer.listen(PORT, onListening);

const shutdown = async (signal: string) => {
  logger.log(`\nReceived ${signal}. Shutting down gracefully...`);
  stopSshRulesWatcher();
  stopPolicyWatcher();
  stopTransferSweep();
  // Coalesced rate-limit counts live in memory; write them out now rather
  // than lose the tail of a throttled burst on restart. The writes are async,
  // so wait for them -- process.exit() below would otherwise drop them.
  flushRateLimitAudit(Number.POSITIVE_INFINITY);
  await auditDrained();
  try {
    await closeMcpSessions();

    logger.log("Cleaning up backend clients...");
    await cleanupBackends();
    logger.log("Backend clients cleaned up.");

    // Kill any active terminal processes
    if (terminalModule) {
        const { activeTerminals, TERMINAL_OUTPUT_SSE_CONNECTIONS } = terminalModule;
        logger.log("Killing active terminal sessions...");
        activeTerminals.forEach((term, id) => {
            logger.log(`Killing terminal ${id} (PID: ${term.ptyProcess.pid})`);
            term.ptyProcess.kill();
        });
        activeTerminals.clear();
        TERMINAL_OUTPUT_SSE_CONNECTIONS.clear(); // Also clear SSE connections for terminals
        logger.log("Active terminal sessions killed.");
    }


    logger.log("Closing HTTP server...");
    expressServer.close((err) => {
      if (err) {
        logger.error("Error closing HTTP server:", err);
        process.exit(1);
      } else {
        logger.log("HTTP server closed.");
        process.exit(0);
      }
    });

    setTimeout(() => {
      logger.error("Graceful shutdown timed out. Forcing exit.");
      process.exit(1);
    }, 10000); // Increased timeout slightly

  } catch (error) {
    logger.error("Error during graceful shutdown:", error);
    process.exit(1);
  }
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
