// tools/list and tools/call for one protocol server instance
// (buildServerInstance, mcp-proxy.ts). tools/call: rate limit, dispatch to a
// meta-tool (lazyTools.ts) or a backend tool (toolCall.ts), audit, shaping.
import { Server, Tool } from "@modelcontextprotocol/server";
import { readFile } from 'fs/promises';
import { gatewayError } from './mcpErrors.js';
import { logger } from './logger.js';
import { configPath } from './paths.js';
import { recordToolCall, recordRateLimit, auditErrorText } from './audit.js';
import { currentPolicy } from './policy.js';
import { renderCollapsedTool, shouldCollapseTools } from './collapse.js';
import { shapeToolResult } from './tool-result.js';
import { renderActivateTool, renderGatewayTools, isMetaName } from './lazy.js';
import { RATE_LIMIT_ENABLED, RATE_LIMITED_CODE, TOOL_CALL_LIMIT, toolCallLimiter, rateLimitErrorData, rateLimitMessage } from './ratelimit.js';
import { toolToClientMap, currentToolConfig, currentSeparator } from './backends.js';
import { currentLazyIndex, mayUse, currentCollapsePlan } from './toolViews.js';
import type { InstanceContext } from './instanceContext.js';
import { forwardToolCall, type ToolCallAuditCtx } from './toolCall.js';
import { handleActivate, handleGatewayTool } from './lazyTools.js';
import { handleSshRulesTool, sshRulesActionOf, visibleSshRulesTools } from './sshRulesTools.js';
import { handleTransferLink, isTransferLinkName, visibleTransferLinkTool } from './transferLinks.js';

// Cosmetic admin-UI layout, reused here as the canonical tool ordering.
const UI_LAYOUT_PATH = configPath('ui_layout.json');

/**
 * Build a rank map (toolKey -> position) from the admin UI's saved Tools layout.
 * Tools are emitted from tools/list in this order, which (a) lets the admin control
 * how tools are presented to clients from the Tools tab, and (b) keeps the ordering
 * STABLE across restarts. Without this, order follows backend connection order --
 * which varies run to run and needlessly busts LLM prompt caches.
 * Anything not in the layout (or if no layout exists) falls back to alphabetical.
 */
async function loadToolOrderRanks(): Promise<Map<string, number>> {
  const ranks = new Map<string, number>();
  try {
    const layout = JSON.parse(await readFile(UI_LAYOUT_PATH, 'utf-8'));
    const page = layout?.tools;
    if (!page) return ranks;
    let i = 0;
    for (const g of (Array.isArray(page.groups) ? page.groups : [])) {
      for (const k of (Array.isArray(g?.keys) ? g.keys : [])) {
        if (typeof k === 'string' && !ranks.has(k)) ranks.set(k, i++);
      }
    }
    for (const k of (Array.isArray(page.ungrouped) ? page.ungrouped : [])) {
      if (typeof k === 'string' && !ranks.has(k)) ranks.set(k, i++);
    }
  } catch {
    // No layout saved yet (or unreadable) -- alphabetical fallback still applies.
  }
  return ranks;
}

export function registerToolHandlers(server: Server, inst: InstanceContext): void {
  const { era, identityOf, sessionOf, callRateKey, activatedLazy } = inst;
  // --- Request Handlers ---
  // These handlers now rely on the maps populated by updateBackendConnections
  // Note: InitializeRequest is handled by the SDK's Server default behavior.

  server.setRequestHandler('tools/list', async (request, ctx) => {
    logger.log("Received tools/list request - applying overrides from config");
    // Hide what the caller may not call. This is presentation only -- the
    // tools/call handler re-checks, because a client can call any name it likes.
    const identity = identityOf(ctx);
    const policy = await currentPolicy();
    let hidden = 0;
    // Collect alongside the ORIGINAL qualified name -- that's the key the admin UI
    // layout is stored under, and what we sort by (the exposed name may be overridden).
    const collected: { key: string; tool: Tool }[] = [];
    // Access the globally stored tool config which includes overrides
    const toolOverrides = currentToolConfig.tools || {};
    // Tool collapsing (collapse.ts): members of a collapsed tool are listed once,
    // under the collapsed name, with `host` limited to the members this caller
    // may use. Each member is still decided individually by the policy below.
    const collapse = shouldCollapseTools(identity) ? currentCollapsePlan(policy.trifecta) : undefined;
    const allowedHosts = new Map<string, string[]>();
    // Lazy backends (lazy.ts) not activated in this session: their allowed tools
    // are only counted, and the backend is published as its activate tool.
    const lazy = currentLazyIndex();
    const lazyAllowed = new Map<string, number>();
    let lazyReachable = 0; // allowed tools on any lazy backend, activated or not

    for (const [originalQualifiedName, { client: connectedClient, toolInfo }] of toolToClientMap.entries()) {
        if (!mayUse(policy, identity, connectedClient.name, toolInfo.name)) {
            hidden++;
            continue;
        }
        if (lazy.backends.has(connectedClient.name)) lazyReachable++;
        if (lazy.backends.has(connectedClient.name) && !activatedLazy.has(connectedClient.name)) {
            lazyAllowed.set(connectedClient.name, (lazyAllowed.get(connectedClient.name) ?? 0) + 1);
            continue;
        }
        const collapsedName = collapse?.memberOf.get(originalQualifiedName);
        if (collapsedName) {
            const hosts = allowedHosts.get(collapsedName);
            if (hosts) hosts.push(connectedClient.name); else allowedHosts.set(collapsedName, [connectedClient.name]);
            continue;
        }
        const overrideSettings = toolOverrides[originalQualifiedName];

        // Determine the final name and description to expose
        // Use override if present, otherwise use original value
        const exposedName = overrideSettings?.exposedName || originalQualifiedName;
        const exposedDescription = overrideSettings?.exposedDescription || toolInfo.description;
        // A meta-tool name wins over a real tool of the same name (warned at
        // startup); listing both would publish one name twice.
        if (isMetaName(lazy, exposedName) || sshRulesActionOf(exposedName)) continue;

        // Construct the Tool object for the response
        collected.push({
            key: originalQualifiedName,
            tool: {
                name: exposedName, // Use the final exposed name
                description: exposedDescription, // Use the final exposed description
                inputSchema: toolInfo.inputSchema, // Schema is never overridden
                // Passed through as the backend declares them, so clients can show
                // a title, apply read-only/destructive hints to approval prompts and
                // validate structured results. Never overridden either.
                ...(toolInfo.title !== undefined ? { title: toolInfo.title } : {}),
                ...(toolInfo.annotations !== undefined ? { annotations: toolInfo.annotations } : {}),
                ...(toolInfo.outputSchema !== undefined ? { outputSchema: toolInfo.outputSchema } : {}),
            },
        });
    }

    for (const [name, hosts] of allowedHosts) {
        hosts.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        collected.push({ key: name, tool: renderCollapsedTool(collapse!.tools.get(name)!, hosts) });
    }

    // A caller with no allowed tool on a lazy backend never sees it at all, and
    // one who can reach no lazy tool doesn't get the gateway meta-tools either.
    // 2026-07-28: tools/list must not vary per connection, and there is no
    // session to activate into, so lazy backends are reached only through the
    // gateway tools (search_tools, describe_tool, call_read, call_write); no
    // activate tool is listed.
    if (era === 'legacy') for (const [backend, count] of lazyAllowed) {
        const tool = renderActivateTool(backend, lazy.backends.get(backend) ?? '', count, currentSeparator);
        collected.push({ key: tool.name, tool });
    }
    if (lazyReachable > 0) {
        const notLoaded = [...lazyAllowed.values()].reduce((a, n) => a + n, 0);
        for (const tool of renderGatewayTools(currentSeparator, lazyAllowed.size, notLoaded)) collected.push({ key: tool.name, tool });
    }

    // The SSH rule tools (sshRulesTools.ts), for callers the policy allows them.
    for (const tool of visibleSshRulesTools(policy, identity)) collected.push({ key: tool.name, tool });
    // The transfer link tool (transferLinks.ts), where it can work and the policy allows it.
    for (const tool of visibleTransferLinkTool(policy, identity, inst.originOf(ctx))) collected.push({ key: tool.name, tool });

    // Deterministic ordering: admin-defined layout first, then anything else
    // alphabetically. Plain code-unit compare (not localeCompare) so the result
    // doesn't depend on the host's locale.
    const ranks = await loadToolOrderRanks();
    const UNRANKED = Number.MAX_SAFE_INTEGER;
    collected.sort((a, b) => {
        const ra = ranks.has(a.key) ? ranks.get(a.key)! : UNRANKED;
        const rb = ranks.has(b.key) ? ranks.get(b.key)! : UNRANKED;
        if (ra !== rb) return ra - rb;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });

    const enabledTools: Tool[] = collected.map(c => c.tool);
    logger.log(`Returning ${enabledTools.length} enabled tools with applied overrides (ordered: ${ranks.size} from layout, rest alphabetical)${collapse ? `; ${allowedHosts.size} collapsed` : ''}${lazyAllowed.size ? `; ${lazyAllowed.size} lazy backend(s) not activated` : ''}${policy.configured ? `; ${hidden} hidden by tool policy for ${identity.kind}:${identity.username}` : ''}.`);
    return { tools: enabledTools };
  });

  // Every tools/call is recorded, success or failure. recordToolCall is
  // fire-and-forget and swallows its own errors, so auditing cannot fail a call
  // -- but it is called on both paths before the result or error leaves here.
  server.setRequestHandler('tools/call', async (request, ctx) => {
    const audit: ToolCallAuditCtx = {};
    const identity = identityOf(ctx);
    const sessionId = sessionOf(ctx);
    const startedAt = Date.now();
    const toolName = request.params.name;

    // Per-identity throttle (ratelimit.ts), before authorization and before
    // anything reaches a backend. Recorded as an `event: 'rate-limit'` audit
    // line (coalesced) rather than a tools/call line, so a throttled loop
    // cannot flood the audit log.
    if (RATE_LIMIT_ENABLED) {
      const key = callRateKey(identity, sessionId);
      const decision = toolCallLimiter.take(key);
      // A token is taken first, and the policy read only on a refusal: ordinary
      // calls cost nothing extra, and limitsOff marks exactly the calls that
      // passed because the person's rate limit is off (people.ts).
      if (!decision.allowed && !(await currentPolicy()).limitsFor(identity).rateLimit) {
        audit.limitsOff = ['rateLimit'];
      } else if (!decision.allowed) {
        const data = rateLimitErrorData('tools/call', decision, TOOL_CALL_LIMIT);
        recordRateLimit({
          identity, sessionId, era, scope: 'tools/call', key, tool: toolName,
          errorCode: RATE_LIMITED_CODE, retryAfterMs: decision.retryAfterMs,
          burst: data.burst, perMinute: data.perMinute,
        });
        throw gatewayError(RATE_LIMITED_CODE, rateLimitMessage(identity, data), data);
      }
    }

    // The audit line describes the real tool where there is one: call_read /
    // call_write set audit.tool/arguments to the tool they routed to (and via).
    const lazyAuditFields = () => ({
      ...(audit.via ? { via: audit.via } : {}),
      ...(audit.meta ? { meta: audit.meta } : {}),
      ...(audit.attempts !== undefined ? { attempts: audit.attempts } : {}),
      ...(audit.retryRefused ? { retryRefused: audit.retryRefused } : {}),
      ...(audit.timedOut ? { timedOut: audit.timedOut } : {}),
      ...(audit.limitsOff?.length ? { limitsOff: audit.limitsOff } : {}),
    });

    try {
      const lazy = currentLazyIndex();
      const activateBackend = lazy.activate.get(toolName);
      const gatewayAction = lazy.gateway.get(toolName);
      const sshRulesAction = sshRulesActionOf(toolName);
      const result = activateBackend !== undefined
        ? await handleActivate(inst, activateBackend, audit, identity, sessionId, ctx)
        : gatewayAction !== undefined
          ? await handleGatewayTool(inst, gatewayAction, request, audit, identity, sessionId, ctx)
          : sshRulesAction !== undefined
            ? await handleSshRulesTool(sshRulesAction, request.params.arguments, identity, audit)
          : isTransferLinkName(toolName)
            ? await handleTransferLink(request.params.arguments, identity, inst.originOf(ctx), audit)
          : await forwardToolCall(inst, request, audit, identity, sessionId, ctx);
      // A backend can report failure in-band via isError rather than throwing.
      const inBandError = result?.isError === true;
      recordToolCall({
        identity, sessionId, era, tool: audit.tool ?? toolName, toolKey: audit.toolKey, backend: audit.backend,
        ok: !inBandError,
        durationMs: Date.now() - startedAt,
        authz: audit.authz,
        ...(audit.trifecta ? { trifecta: audit.trifecta } : {}),
        ...(inBandError ? { errorMessage: 'backend returned isError', errorText: auditErrorText(result) } : {}),
        ...lazyAuditFields(),
        arguments: audit.arguments !== undefined ? audit.arguments : request.params.arguments,
      });
      // Last, so the audit record above describes what the backend returned.
      return shapeToolResult(result, identity);
    } catch (err: any) {
      recordToolCall({
        identity, sessionId, era, tool: audit.tool ?? toolName, toolKey: audit.toolKey, backend: audit.backend,
        ok: false,
        durationMs: Date.now() - startedAt,
        authz: audit.authz,
        ...(audit.trifecta ? { trifecta: audit.trifecta } : {}),
        ...lazyAuditFields(),
        errorCode: err?.code,
        errorMessage: err?.message,
        arguments: audit.arguments !== undefined ? audit.arguments : request.params.arguments,
      });
      throw err;
    }
  });
}
