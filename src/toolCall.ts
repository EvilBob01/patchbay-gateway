// The tools/call path to a backend: name resolution, authorization, backend
// state, lethal trifecta, the check before every dispatch, retries, progress
// relay, and the backend's result or error.
import { Tool, ProtocolError } from "@modelcontextprotocol/server";
import { randomUUID } from 'crypto';
import { gatewayError, bareError, stripMcpPrefix, isConnectionError, isTransportFailure } from './mcpErrors.js';
import { ConnectedClient } from './client.js';
import { logger } from './logger.js';
import { hashDefinition, TOOL_PENDING_REVIEW_CODE } from './toolPins.js';
import type { CallerIdentity } from './identity.js';
import { currentPolicy, AUTHZ_DENIED_CODE, type AuthzDecision, type CompiledPolicy } from './policy.js';
import { TRIFECTA_BLOCKED_CODE, type TrifectaDecision } from './trifecta.js';
import { resolveCollapsedCall, shouldCollapseTools, HOST_PARAM } from './collapse.js';
import { gatewayToolName } from './lazy.js';
import { currentConnectedClients, toolToClientMap, currentToolConfig, currentActiveServersConfig, currentSeparator, backendHealth,
  backendUnavailableError, currentProxyConfig, refreshBackendConnection, checkBackendAlive } from './backends.js';
import { mayUse, currentCollapsePlan } from './toolViews.js';
import { asGatewayResult, type InstanceContext } from './instanceContext.js';
import { notFound, pendingReviewError, pendingReviewErrorFor, heldByKey, downBackendKey } from './toolLookup.js';
import { resolveCallTimeout, formatDuration, type CallTimeout } from './callTimeout.js';
import { reportIfRuleRefusal } from './sshRuleBlocked.js';
import { isBundledSshMcp } from './bundledSshMcp.js';
import { sshCallMeta } from './sshCallMeta.js';
import { isTransferCall, transferCallArgs, scrubTransferResult, withoutFolder } from './transferCall.js';

// --- Progress relay ---------------------------------------------------------
//
// A backend's notifications/progress for a forwarded tools/call is routed here
// by the gateway's own progress token and relayed to the calling client under
// the client's token. Not the SDK's request(onprogress): its Protocol runs
// notification handlers on a microtask but handles a response synchronously and
// drops the progress callback there, so a backend's last progress update that
// arrives in the same chunk as its result was lost as "unknown token". Routes
// are removed only after already-queued notifications have run (setImmediate).
const progressRoutes = new Map<string, (p: { progress: number; total?: number; message?: string }) => void>();
const progressRouted = new WeakSet<object>();

function routeBackendProgress(client: ConnectedClient['client']): void {
    if (progressRouted.has(client)) return;
    progressRouted.add(client);
    client.setNotificationHandler('notifications/progress', (n) => {
        const { progressToken, ...p } = n.params as any;
        progressRoutes.get(String(progressToken))?.(p);
    });
}

const HTTP_PROBE_TIMEOUT_MS = 5000;

/**
 * A call to a streamable-HTTP backend failed at the transport level (its
 * server restarted and dropped our session, or it is gone): confirm with an
 * MCP ping (tools/list where ping is not supported, e.g. a 2026-07-28 backend); no answer marks it down, so it is reconnected, and returns the
 * "backend down" error.
 */
async function probeHttpAfterFailure(c: ConnectedClient, err: any): Promise<ProtocolError | undefined> {
    if (c.transportType !== 'http' || !isTransportFailure(err)) return undefined;
    try {
        await checkBackendAlive(c.client, HTTP_PROBE_TIMEOUT_MS);
        return undefined;
    } catch (probeError: any) {
        // Only the backend's current connection counts: a reload may have
        // removed or replaced it during the ping, and reportDown would then
        // recreate its health record and retry a backend that is gone.
        if (currentConnectedClients.find(x => x.name === c.name) !== c) return backendUnavailableError(c.name);
        backendHealth.reportDown(c.name, `no answer to ping after a failed call: ${probeError?.message || probeError}`, 'call');
        return backendUnavailableError(c.name);
    }
}

/** The proxy settings (config `proxy`) that govern tool-call retries, per backend transport. */
const RETRY_SETTING_KEYS = {
  sse: { enabled: 'retrySseToolCall', maxRetries: 'sseToolCallMaxRetries', delayBaseMs: 'sseToolCallRetryDelayBaseMs' },
  stdio: { enabled: 'retryStdioToolCall', maxRetries: 'stdioToolCallMaxRetries', delayBaseMs: 'stdioToolCallRetryDelayBaseMs' },
  http: { enabled: 'retryHttpToolCall', maxRetries: 'httpToolCallMaxRetries', delayBaseMs: 'httpToolCallRetryDelayBaseMs' },
} as const satisfies Record<string, Record<'enabled' | 'maxRetries' | 'delayBaseMs', keyof typeof currentProxyConfig>>;

/**
 * Tool-call retries for a backend on this transport, from the current proxy
 * settings: off (no retries, no delay) when its retry switch is off or the
 * transport has no settings.
 */
function retrySettings(transportType: string): { enabled: boolean; maxRetries: number; delayBaseMs: number } {
  const keys = (RETRY_SETTING_KEYS as Record<string, (typeof RETRY_SETTING_KEYS)[keyof typeof RETRY_SETTING_KEYS] | undefined>)[transportType];
  if (!keys || !currentProxyConfig[keys.enabled]) return { enabled: false, maxRetries: 0, delayBaseMs: 0 };
  return { enabled: true, maxRetries: currentProxyConfig[keys.maxRetries], delayBaseMs: currentProxyConfig[keys.delayBaseMs] };
}

/** Why a retry of a tool call was not sent (audit `retryRefused`). */
type RetryRefusal = 'not-read' | 'held' | 'removed' | 'definition-changed' | 'denied' | 'backend-down' | 'trifecta';

// Filled in as the call is resolved, so an audit line can still name the tool
// key and backend for a call that resolved and then failed.
// `tool`/`arguments`/`via`/`meta` are set by the lazy meta-tools: call_read /
// call_write audit the real tool (via), the others are gateway meta-calls.
export interface ToolCallAuditCtx {
  toolKey?: string; backend?: string; authz?: AuthzDecision; trifecta?: TrifectaDecision['detail'];
  tool?: string; arguments?: unknown; via?: string; meta?: string;
  /** tools/call requests actually sent to the backend. */
  attempts?: number;
  /** Set when a failed call was not retried, or a retry was refused before it was sent. */
  retryRefused?: RetryRefusal;
  /** Set when the gateway stopped waiting for the backend's answer (callTimeout.ts). */
  timedOut?: CallTimedOut;
  /**
   * Limits that were off for this call because the person is exempt (people.ts):
   * `rateLimit` when the call passed only because of it, `sshRules` when it was
   * sent to the bundled ssh-mcp with the SSH rules off.
   */
  limitsOff?: LimitOff[];
}

/** A limit that can be lifted for one person (people.ts). */
export type LimitOff = 'rateLimit' | 'sshRules';

/** The audit's record of a call the gateway gave up waiting for. */
export interface CallTimedOut {
  /** How long the call had run when the gateway gave up. */
  afterMs: number;
  /** The limit that was hit: the wait for an answer, or the whole call's maximum. */
  limit: 'timeout' | 'maxTotal';
  timeoutMs: number;
  maxTotalMs: number;
  source: CallTimeout['source'];
}

/** JSON-RPC code of the gateway's own timeout error (the SDK's RequestTimeout code). */
export const CALL_TIMEOUT_CODE = -32001;

/**
 * The error for a call the gateway stopped waiting for. Plain about what it
 * means: the gateway gave up, the backend was asked to cancel, and the work
 * may still be running there.
 */
export const callTimeoutError = (exposedName: string, backend: string, t: CallTimedOut): ProtocolError => {
  const limit = t.limit === 'maxTotal'
    ? `the maximum of ${formatDuration(t.maxTotalMs)} for one call`
    : `${formatDuration(t.timeoutMs)} without an answer`;
  const setting = t.limit === 'maxTotal' ? 'proxy.toolCallMaxTotalMs'
    : `callTimeoutMs on backend "${backend}" (or proxy.toolCallTimeoutMs)`;
  return gatewayError(CALL_TIMEOUT_CODE,
    `Patchbay Gateway timed out after ${formatDuration(t.afterMs)} waiting for backend "${backend}" to answer tool "${exposedName}" ` +
    `(${limit}). The gateway asked the backend to cancel, but the command may still be running on the backend: check before ` +
    `running it again. An admin can raise the limit with ${setting} in mcp_server.json.`,
    { timeout: { backend, afterMs: t.afterMs, limit: t.limit, timeoutMs: t.timeoutMs, maxTotalMs: t.maxTotalMs } });
};

/**
 * `resolvedKey`: the qualified key is already known (a lazy `call`), so skip
 * name resolution and collapsing. Everything from authorization on is the same.
 * `extra`: the client request's handler context, to relay backend progress.
 * `requireRead`: call_read -- the tool must still be classed read when sent.
 */
export const forwardToolCall = async (inst: InstanceContext, request: any, audit: ToolCallAuditCtx, identity: CallerIdentity, sessionId: string | undefined,
                               extra: any, resolvedKey?: string, requireRead = false): Promise<any> => {
  // Room a transfer holds in the caller's folder until the call is over (transferFolder.ts).
  const held: { release?: () => void } = {};
  try {
    return await forwardHeld(inst, request, audit, identity, sessionId, extra, resolvedKey, requireRead, held);
  } finally {
    held.release?.();
  }
};

const forwardHeld = async (inst: InstanceContext, request: any, audit: ToolCallAuditCtx, identity: CallerIdentity, sessionId: string | undefined,
                           extra: any, resolvedKey: string | undefined, requireRead: boolean, held: { release?: () => void }): Promise<any> => {
  const { trifectaCheck, sleep } = inst;
  let { name: requestedExposedName, arguments: args } = request.params;
  let originalQualifiedName: string | undefined;
  let mapEntry: { client: ConnectedClient, toolInfo: Tool } | undefined;

  // Need to find the original tool based on the potentially overridden exposed name
  const toolOverrides = currentToolConfig.tools || {};

  if (resolvedKey !== undefined) {
      const entry = toolToClientMap.get(resolvedKey);
      if (entry) {
          originalQualifiedName = resolvedKey;
          mapEntry = entry;
      }
      requestedExposedName = toolOverrides[resolvedKey]?.exposedName || resolvedKey;
  } else {

      // A collapsed name (collapse.ts) is rewritten to the real per-host tool and
      // `host` is dropped from the arguments, before anything else reads either.
      // From here on the call is exactly a call to `<host><sep><tool>`: same
      // authorization, trifecta, audit key and backend, retries and shaping.
      if (shouldCollapseTools(identity)) {
          const collapsePolicy = await currentPolicy();
          const routed = resolveCollapsedCall(currentCollapsePlan(collapsePolicy.trifecta), requestedExposedName, args);
          if (routed.kind === 'bad-host') {
              if (typeof routed.host === 'string') {
                  const held = await pendingReviewError(routed.host, routed.tool.toolName, identity);
                  if (held) throw held;
              }
              // Name only the hosts this caller may use, as tools/list does.
              const hosts = [...routed.tool.members.keys()].filter(backend => mayUse(collapsePolicy, identity, backend, routed.tool.toolName));
              throw gatewayError(-32602, `Tool "${requestedExposedName}" needs "${HOST_PARAM}" set to one of: ${hosts.join(', ') || '(none available)'}.`);
          }
          if (routed.kind === 'route') {
              logger.log(`Collapsed tool '${requestedExposedName}' with ${HOST_PARAM}='${routed.backend}' -> '${routed.key}'`);
              requestedExposedName = routed.key;
              args = routed.args;
          }
      }

      // Iterate through the live tool map to find which original tool corresponds
      // to the requested exposed name.
      for (const [key, { client, toolInfo: currentToolInfo }] of toolToClientMap.entries()) { // Renamed toolInfo to currentToolInfo to avoid conflict
          const overrideSettings = toolOverrides[key];
          const currentExposedName = overrideSettings?.exposedName || key; // Calculate the exposed name for this tool

          if (currentExposedName === requestedExposedName) {
              originalQualifiedName = key; // Found the original key
              mapEntry = { client, toolInfo: currentToolInfo }; // Get the corresponding entry
              break;
          }
      }
  }

  // If no entry was found after checking all enabled tools and their potential overrides
  if (!mapEntry || !originalQualifiedName) {
      const heldKey = heldByKey(resolvedKey ?? requestedExposedName);
      if (heldKey) {
          const held = await pendingReviewError(heldKey.backend, heldKey.tool, identity);
          if (held) throw held;
      }
      // A backend that is down and has never listed its tools (it failed to
      // connect at startup): say so, to a caller who may use that tool.
      const downKey = downBackendKey(resolvedKey ?? requestedExposedName);
      if (downKey && mayUse(await currentPolicy(), identity, downKey.backend, downKey.tool)) {
          audit.backend = downKey.backend;
          throw backendUnavailableError(downKey.backend)!;
      }
      const errorMessage = `Attempted to call tool with exposed name "${requestedExposedName}", but no corresponding enabled tool or override configuration found.`;
      logger.error(errorMessage);
      throw gatewayError(-32601, errorMessage); // Method not found error code
  }

  // Now we have the correct mapEntry and the originalQualifiedName
  let { client: clientForTool, toolInfo } = mapEntry; // toolInfo here is the correct one from the found mapEntry
  const originalToolNameForBackend = toolInfo.name; // The actual name the backend server expects (from the original toolInfo)
  const backendName = clientForTool.name;
  // The definition this call was approved against. Every dispatch, retries
  // included, must still find exactly this definition (checkBeforeDispatch).
  const approvedHash = hashDefinition(toolInfo);

  audit.toolKey = originalQualifiedName;
  audit.backend = clientForTool.name;

  // Authorization. Enforced here, not only in tools/list: hiding a tool is not
  // a boundary, since a client can call any name it knows. Decided on the
  // ORIGINAL backend and tool names, so exposed-name overrides cannot be used
  // to step around a rule.
  const policy = await currentPolicy();
  const decision = policy.decide({ identity, backend: clientForTool.name, tool: originalToolNameForBackend, sessionId });
  audit.authz = decision;
  if (!decision.allowed) {
      logger.warn(`Denied tools/call '${requestedExposedName}' (${originalQualifiedName}) for ${identity.kind}:${identity.username} -- ${decision.rule}: ${decision.reason}`);
      throw gatewayError(AUTHZ_DENIED_CODE, `Tool "${requestedExposedName}" is not permitted for this caller.`);
  }

  // Backend down or failed (backendHealth.ts): a clear error, not a retry
  // storm against a dead connection. After authz, so a caller who may not use
  // the tool still gets the denial; before trifecta, so a call that never
  // reaches a backend does not count against the session.
  const unavailable = backendUnavailableError(clientForTool.name);
  if (unavailable) throw unavailable;

  // Lethal trifecta (trifecta.ts): authorization says this caller may use the
  // tool; this says whether this *session* may use it now, given what it has
  // already touched. After authz, so a call the caller may not make at all is
  // never counted against the session. Before forwarding, so a refused call
  // never reaches the backend. Synchronous from here to the check-and-record.
  const trifecta = trifectaCheck(sessionId, identity, clientForTool.name, originalToolNameForBackend, policy.trifecta);
  audit.trifecta = trifecta.detail;
  if (!trifecta.allowed) {
      throw gatewayError(TRIFECTA_BLOCKED_CODE, trifecta.message || 'Blocked by lethal-trifecta policy', { trifecta: trifecta.detail });
  }

  // sftp-upload-file / sftp-download-file on the bundled ssh-mcp: `localPath` is a
  // file in the caller's own transfer folder (transferCall.ts). Its name is taken
  // out of the answer again.
  let transferFolder: string | null = null;
  if (isTransferCall(isBundledSshMcp(currentActiveServersConfig[backendName]), originalToolNameForBackend)) {
      const rewritten = await transferCallArgs(identity, originalToolNameForBackend, args, currentSeparator);
      args = rewritten.args;
      transferFolder = rewritten.folder;
      held.release = rewritten.release;
  }

  // --- Retry Logic ---
  // The backend's transport decides how often and how fast (retrySettings).
  const { maxRetries, delayBaseMs: retryDelayBaseMs } = retrySettings(clientForTool.transportType);

  let lastError: any = null;
  let attempts = 0;
  let refusalReported = false; // one report per call, whatever is retried

  // Loop includes the initial attempt (attempt 0) plus maxRetries. Only a
  // tool classed read is retried (see the catch below): a timeout or a lost
  // connection does not prove a write did not run, and replaying it could
  // repeat its side effects.
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
          const delay = retryDelayBaseMs * Math.pow(2, attempt - 1) + (Math.random() * retryDelayBaseMs * 0.5);
          logger.log(`Tool call failed for '${requestedExposedName}'. Attempt ${attempt}/${maxRetries}. Retrying in ${delay.toFixed(0)}ms...`);
          await sleep(delay);
      }
      // For SSE, reconnect before the first attempt, or before a retry after a connection error.
      if (clientForTool.transportType === 'sse' && (attempt === 0 || isConnectionError(lastError))) {
          logger.log(`SSE connection handling for tool '${requestedExposedName}' on server '${backendName}'. Attempting reconnect.`);
          const clientTransportConfig = currentActiveServersConfig[backendName];
          if (!clientTransportConfig) {
              logger.error(`Cannot proceed with SSE: TransportConfig for server '${backendName}' not found.`);
              throw gatewayError(-32000, `SSE TransportConfig for server '${backendName}' not found for tool '${requestedExposedName}'.`);
          }
          if (!(await refreshBackendConnection(backendName, clientTransportConfig))) {
              logger.error(`SSE Reconnection to server '${backendName}' failed.`);
              throw backendUnavailableError(backendName)
                  ?? gatewayError(-32000, `SSE Reconnection to server '${backendName}' failed for tool '${requestedExposedName}'.`);
          }
          logger.log(`Successfully reconnected to server '${backendName}' via SSE.`);
      }

      // Checked again right before EVERY dispatch, retries included: the
      // tool may have been held, removed or changed, the caller de-authorized
      // or the backend taken down while this call waited. The connection is
      // the tool's current one, never the one captured above.
      const policyNow = await currentPolicy();
      const check = checkBeforeDispatch(inst, policyNow, {
          key: originalQualifiedName, backend: backendName, tool: originalToolNameForBackend, approvedHash,
          exposedName: requestedExposedName, identity, sessionId, attempt, requireRead, lastError, audit,
      });
      if ('refused' in check) {
          if (attempt > 0) audit.retryRefused = check.refused;
          logger.warn(`tools/call '${requestedExposedName}' (${originalQualifiedName}): attempt ${attempt + 1} not sent (${check.refused}).`);
          throw check.error;
      }
      clientForTool = check.entry.client;
      toolInfo = check.entry.toolInfo;
      audit.backend = clientForTool.name;
      // Synchronous from the check above to the request below.

      try {
          logger.log(`Forwarding tool call for exposed name '${requestedExposedName}' (original qualified name: '${originalQualifiedName}'). Forwarding to server '${clientForTool.name}' as tool '${originalToolNameForBackend}' (Attempt ${attempt + 1})`);
          // The client's _meta goes to the backend whole, except progressToken
          // and the gateway's own per-call key (sshCallMeta.ts): the backend
          // gets a gateway token instead, and its progress is relayed to the
          // client under the client's token, on the client's request stream
          // (see "Progress relay" above). The per-call settings come from the
          // policy read for this attempt.
          const { progressToken: clientProgressToken, ...clientMeta } = (request.params._meta ?? {}) as Record<string, unknown>;
          const gatewayToken = clientProgressToken !== undefined && extra?.mcpReq?.notify ? `patchbay-progress-${randomUUID()}` : undefined;
          if (gatewayToken) {
              routeBackendProgress(clientForTool.client);
              progressRoutes.set(gatewayToken, (p) => {
                  extra.mcpReq.notify({ method: 'notifications/progress', params: { ...p, progressToken: clientProgressToken } })
                      .catch((e: any) => logger.warn(`Could not relay progress for '${requestedExposedName}': ${e?.message || e}`));
              });
          }
          // The person's SSH rules (people.ts), from this attempt's policy like
          // the rest: a switch turned back on applies to the next attempt.
          const bundled = isBundledSshMcp(currentActiveServersConfig[clientForTool.name]);
          const rulesOff = bundled && !policyNow.limitsFor(identity).sshRules;
          if (rulesOff && !audit.limitsOff?.includes('sshRules')) audit.limitsOff = [...(audit.limitsOff ?? []), 'sshRules'];
          const ownMeta = sshCallMeta(clientMeta, bundled, policyNow.ssh, rulesOff);
          const upstreamMeta = { ...ownMeta, ...(gatewayToken ? { progressToken: gatewayToken } : {}) };
          // The gateway keeps the call's clock itself (callTimeout.ts): the
          // SDK's resetTimeoutOnProgress only sees progress under its own
          // token, and the relay above uses the gateway's. Each relayed
          // progress report restarts the wait, up to maxTotalMs in all. On
          // expiry the signal aborts the request, which sends the backend
          // notifications/cancelled.
          const limits = resolveCallTimeout(currentActiveServersConfig[clientForTool.name], currentProxyConfig);
          const clock = callClock(limits);
          if (gatewayToken) {
              const relay = progressRoutes.get(gatewayToken)!;
              progressRoutes.set(gatewayToken, (p) => { clock.progress(); relay(p); });
          }
          let backendResponse;
          try {
              audit.attempts = ++attempts;
              backendResponse = await clientForTool.client.request(
                  {
                      method: 'tools/call',
                      params: { name: originalToolNameForBackend, arguments: args || {}, ...(Object.keys(upstreamMeta).length ? { _meta: upstreamMeta } : {}) }
                  },
                  // The SDK's own timer is only a backstop behind the gateway's.
                  { timeout: limits.maxTotalMs + SDK_TIMEOUT_BACKSTOP_MS, signal: clock.signal }
              );
          } catch (error: any) {
              if (clock.expired) {
                  audit.timedOut = clock.expired;
                  logger.warn(`tools/call '${requestedExposedName}' on '${clientForTool.name}': gateway timed out after ${clock.expired.afterMs} ms (${clock.expired.limit}; timeout ${limits.timeoutMs} ms from ${limits.source}, max ${limits.maxTotalMs} ms).`);
                  throw new GatewayCallTimeout(callTimeoutError(requestedExposedName, clientForTool.name, clock.expired));
              }
              if (!refusalReported && typeof error?.message === 'string') {
                  refusalReported = reportIfRuleRefusal(clientForTool.name, clientForTool.config, stripMcpPrefix(error.message));
              }
              throw error;
          } finally {
              clock.stop();
              if (gatewayToken) setImmediate(() => progressRoutes.delete(gatewayToken));
          }
          logger.log(`[Tool Call] Backend response received for '${requestedExposedName}'. Passing to SDK Server.`);
          if (!refusalReported) reportIfRuleRefusal(clientForTool.name, clientForTool.config, backendResponse);
          const answer = asGatewayResult(backendResponse); // Success! Return the response.
          return transferFolder ? scrubTransferResult(answer, transferFolder) : answer;
      } catch (error: any) {
          // The gateway's own timeout is final: the call ran its full time and
          // may still be running, so it is never replayed. Its backend is not
          // marked down either: a slow backend is not a dead one.
          if (error instanceof GatewayCallTimeout) throw error.error;
          if (transferFolder && typeof error?.message === 'string') {
              error.message = withoutFolder(error.message, transferFolder);
              if (error.data !== undefined) error.data = scrubTransferResult(error.data, transferFolder);
          }
          lastError = error;
          logger.warn(`Attempt ${attempt + 1} to call tool '${requestedExposedName}' failed: ${error.message}`);

          // The backend went down under this call (its transport closed):
          // retrying a dead connection only delays the clear error.
          const died = backendUnavailableError(clientForTool.name);
          if (died) throw died;

          // Check if this error warrants a retry based on type and configuration
          const isRetryableError = isConnectionError(error) || (error instanceof ProtocolError && error.code === -32001); // Consider timeout as retryable
          // Read again here, as before: the setting current when the call failed.
          const shouldRetry = retrySettings(clientForTool.transportType).enabled && isRetryableError;

          if (!shouldRetry) {
               logger.error(`Tool call for '${requestedExposedName}' failed with non-retryable error${attempt > 0 ? ' after retries' : ' on first attempt'}: ${error.message}`, error);
               // If the error is already an McpError, re-throw it directly. Otherwise, wrap it.
               if (error instanceof ProtocolError) {
                   throw bareError(error);
               } else {
                   throw gatewayError(error?.code || -32000, error.message || 'An unknown error occurred', error?.data);
               }
          }

          // Retryable, but only a tool classed read is replayed (the class
          // call_read uses: toolClass, then readOnlyHint, else write). The
          // transport is still recovered: a closed stdio transport was
          // reported down above, an HTTP backend is probed here, and an SSE
          // backend is refreshed before its next call.
          if ((await currentPolicy()).classifyTool(clientForTool.name, toolInfo.name, toolInfo.annotations as any).toolClass !== 'read') {
              audit.retryRefused = 'not-read';
              const down = await probeHttpAfterFailure(clientForTool, error);
              if (down) throw down;
              logger.warn(`Tool call for '${requestedExposedName}' failed (${error.message}) and is not retried: the tool is not classed read.`);
              throw notRetriedError(requestedExposedName, error);
          }

          // If it's a retryable error and we are within maxRetries, the loop continues.
          // If it's a retryable error but we are at maxRetries, the loop will exit after this iteration.
      }
  }

  // All retries failed at the transport level on a streamable-HTTP backend:
  // the ping probe marks it down, so it is reconnected.
  const down = await probeHttpAfterFailure(clientForTool, lastError);
  if (down) throw down;

  // If the loop finishes without returning, it means all retries failed.
  const errorMessage = `Error calling tool '${requestedExposedName}' after ${maxRetries} retries (on backend server '${clientForTool.name}', original tool name '${originalToolNameForBackend}'): ${stripMcpPrefix(lastError?.message || 'An unknown error occurred')}`;
  logger.error(errorMessage, lastError);
  // Ensure a structured McpError is returned to the client
  throw gatewayError(lastError?.code || -32000, errorMessage, lastError?.data);
};

/** Extra time on the SDK's own request timer, so the gateway's clock always fires first. */
const SDK_TIMEOUT_BACKSTOP_MS = 5_000;

/** Carries the gateway's timeout error out of the attempt, past the retry handling. */
class GatewayCallTimeout extends Error {
  constructor(readonly error: ProtocolError) { super(error.message); }
}

/**
 * One attempt's clock: aborts `signal` when the backend has not answered
 * within timeoutMs since the start or its last progress report, or when the
 * attempt reaches maxTotalMs. `expired` says which, and when.
 */
function callClock(limits: CallTimeout) {
  const controller = new AbortController();
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const clock = {
    signal: controller.signal,
    expired: undefined as CallTimedOut | undefined,
    progress: () => arm(),
    stop: () => { stopped = true; if (timer) clearTimeout(timer); },
  };
  const arm = () => {
    if (stopped || clock.expired) return;
    if (timer) clearTimeout(timer);
    const elapsed = Date.now() - startedAt;
    const leftInTotal = limits.maxTotalMs - elapsed;
    const limit: CallTimedOut["limit"] = leftInTotal < limits.timeoutMs ? 'maxTotal' : 'timeout';
    timer = setTimeout(() => {
      if (stopped) return;
      clock.expired = { afterMs: Date.now() - startedAt, limit, timeoutMs: limits.timeoutMs, maxTotalMs: limits.maxTotalMs, source: limits.source };
      controller.abort(new Error(`Patchbay Gateway call timeout (${limit})`));
    }, Math.max(0, Math.min(limits.timeoutMs, leftInTotal)));
  };
  arm();
  return clock;
}

/** The error for a failed call that is not replayed because the tool is not classed read. */
const notRetriedError = (exposedName: string, error: any): ProtocolError => {
  const data = error?.data && typeof error.data === 'object' && !Array.isArray(error.data) ? error.data : {};
  return gatewayError(error?.code || -32000,
    `Tool call '${exposedName}' failed and was not retried: the tool is not classed read, and a timeout or lost connection ` +
    `does not prove it did not run. ${stripMcpPrefix(error?.message || 'An unknown error occurred')}`,
    { ...data, notRetried: { reason: 'not-read' } });
};

/**
 * The check before every dispatch of a tools/call to a backend (attempt 0
 * and each retry), on the direct, collapsed and lazy paths alike. Nothing
 * decided before the call waited is carried over: the tool is looked up
 * again, must still have the definition it was approved with, and the
 * caller, the backend's state, the read class (call_read, and any retry)
 * and, on a retry, the lethal trifecta are decided again. Synchronous, so
 * the caller can send the request with nothing in between.
 */
const checkBeforeDispatch = (inst: InstanceContext, policy: CompiledPolicy, c: {
  key: string; backend: string; tool: string; approvedHash: string; exposedName: string;
  identity: CallerIdentity; sessionId: string | undefined; attempt: number; requireRead: boolean; lastError: any; audit: ToolCallAuditCtx;
}): { entry: { client: ConnectedClient; toolInfo: Tool } } | { refused: RetryRefusal; error: ProtocolError } => {
  const { trifectaCheck } = inst;
  const entry = toolToClientMap.get(c.key);
  const held = () => pendingReviewErrorFor(policy, c.backend, c.tool, c.identity);
  if (!entry || entry.client.name !== c.backend || entry.toolInfo.name !== c.tool) {
    const h = held();
    if (h) return { refused: 'held', error: h };
    const down = backendUnavailableError(c.backend);
    if (down) return { refused: 'backend-down', error: down };
    return { refused: 'removed', error: notFound(c.exposedName) };
  }
  if (hashDefinition(entry.toolInfo) !== c.approvedHash) {
    const h = held();
    if (h) return { refused: 'held', error: h };
    return { refused: 'definition-changed', error: gatewayError(TOOL_PENDING_REVIEW_CODE,
      `Tool "${c.backend}/${c.tool}" changed its definition while this call was in progress, so the call was not sent again. List the tools and call it again.`,
      { pendingReview: { backend: c.backend, tool: c.tool, reason: 'definition-changed' } }) };
  }
  const decision = policy.decide({ identity: c.identity, backend: c.backend, tool: c.tool, sessionId: c.sessionId });
  c.audit.authz = decision;
  if (!decision.allowed) {
    logger.warn(`Denied tools/call '${c.exposedName}' (${c.key}) for ${c.identity.kind}:${c.identity.username} -- ${decision.rule}: ${decision.reason}`);
    return { refused: 'denied', error: gatewayError(AUTHZ_DENIED_CODE, `Tool "${c.exposedName}" is not permitted for this caller.`) };
  }
  const down = backendUnavailableError(c.backend);
  if (down) return { refused: 'backend-down', error: down };
  if (c.requireRead || c.attempt > 0) {
    if (policy.classifyTool(c.backend, c.tool, entry.toolInfo.annotations as any).toolClass !== 'read') {
      const via = gatewayToolName('call_read', currentSeparator);
      return { refused: 'not-read', error: c.attempt > 0
        ? notRetriedError(c.exposedName, c.lastError)
        : gatewayError(-32602, `${c.backend}/${c.tool} is a write tool; ${via} only runs read tools. Use ${gatewayToolName('call_write', currentSeparator)} for it.`) };
    }
  }
  if (c.attempt > 0) {
    const trifecta = trifectaCheck(c.sessionId, c.identity, c.backend, c.tool, policy.trifecta);
    if (trifecta.detail) c.audit.trifecta = trifecta.detail;
    if (!trifecta.allowed) {
      return { refused: 'trifecta', error: gatewayError(TRIFECTA_BLOCKED_CODE, trifecta.message || 'Blocked by lethal-trifecta policy', { trifecta: trifecta.detail }) };
    }
  }
  return { entry };
};
