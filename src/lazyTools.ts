// The lazy-backend meta-tools (lazy.ts): <backend>__activate, and the
// gateway tools search_tools, describe_tool, call_read and call_write.
import { gatewayError } from './mcpErrors.js';
import { logger } from './logger.js';
import type { CallerIdentity } from './identity.js';
import { currentPolicy } from './policy.js';
import { shouldCollapseTools } from './collapse.js';
import { activateText, modernActivateText, searchText, describeText, isMetaName, gatewayToolName,
  SEARCH_DEFAULT_K, SEARCH_MAX_K, SEARCH_TIE_CEILING, type GatewayAction, type SearchHit } from './lazy.js';
import { rankBM25, firstSentence } from './tool-search.js';
import { toolToClientMap, currentToolConfig, currentSeparator } from './backends.js';
import { currentLazyIndex, mayUse, searchTokensFor, currentCollapsePlan } from './toolViews.js';
import type { InstanceContext } from './instanceContext.js';
import { visibleTools, notFound, heldRefError, resolveRef, type VisibleTool } from './toolLookup.js';
import { forwardToolCall, type ToolCallAuditCtx } from './toolCall.js';
import { authorizeSshRulesTool, handleSshRulesTool, refuseSetThroughRead, sshRulesActionOf, sshRulesToolName } from './sshRulesTools.js';
import { handleTransferLink, isTransferLinkName, refuseTransferLinkThroughRead, transferLinkToolName } from './transferLinks.js';

/** How this caller uses a tool from here: by name, or through call_read/call_write. */
const howToUse = (inst: InstanceContext, v: VisibleTool, toolClass: 'read' | 'write'): string => {
  const { era, activatedLazy } = inst;
  const exposed = currentToolConfig.tools?.[v.key]?.exposedName || v.key;
  if (v.lazy && !activatedLazy.has(v.backend)) {
    const via = gatewayToolName(toolClass === 'read' ? 'call_read' : 'call_write', currentSeparator);
    const call = `${via} {"tool": "${v.backend}/${v.toolName}"}`;
    return era === 'modern' ? call : `${call} — or ${v.backend}${currentSeparator}activate, then call ${exposed}`;
  }
  return `call ${exposed} directly`;
};

/** Lazy backend activation (lazy.ts): per session, plus tools/list_changed. */
export const handleActivate = async (inst: InstanceContext, backend: string, audit: ToolCallAuditCtx, identity: CallerIdentity,
                              sessionId: string | undefined, extra: any): Promise<any> => {
  const { era, activatedLazy } = inst;
  audit.backend = backend;
  audit.meta = 'activate';
  const policy = await currentPolicy();
  const allowed = visibleTools(policy, identity, backend);
  // With nothing allowed the meta-tool answers exactly like a tool that doesn't exist.
  if (allowed.length === 0) throw notFound(`${backend}${currentSeparator}activate`);
  const overrides = currentToolConfig.tools || {};
  const lazy = currentLazyIndex();
  const published = allowed.map(v => overrides[v.key]?.exposedName || v.key).filter(n => !isMetaName(lazy, n) && !sshRulesActionOf(n)).sort();
  if (era === 'modern') {
    // Not listed for 2026-07-28 clients (see tools/list), but a client may
    // still call it by name: describe and route, change nothing.
    logger.log(`Lazy backend '${backend}': activate called by a 2026-07-28 client (${identity.kind}:${identity.username}); answered with routing help.`);
    return { content: [{ type: 'text', text: modernActivateText(backend, allowed.map(v => v.toolName).sort(), currentSeparator) }] };
  }
  activatedLazy.add(backend);
  logger.log(`Lazy backend '${backend}' activated for session ${sessionId ?? '?'} (${identity.kind}:${identity.username}): ${published.length} tool(s).`);
  // On the activate request's own response stream (relatedRequestId), so it
  // reaches a streamable-HTTP client that never opened the optional GET stream.
  try {
    await extra.mcpReq.notify({ method: 'notifications/tools/list_changed' });
  } catch (e: any) {
    logger.warn(`Could not send tools/list_changed for '${backend}': ${e?.message || e}`);
  }
  return { content: [{ type: 'text', text: activateText(backend, published, currentSeparator) }] };
};

/**
 * The gateway meta-tools (lazy.ts). search_tools and describe_tool only ever
 * reveal tools the caller may use. call_read / call_write are a direct call
 * to the real tool in every respect that matters: forwardToolCall does
 * authorization, trifecta and the backend call; the tools/call handler
 * (toolHandlers.ts) does rate limiting, audit and result shaping.
 */
export const handleGatewayTool = async (inst: InstanceContext, action: GatewayAction, request: any, audit: ToolCallAuditCtx,
                                 identity: CallerIdentity, sessionId: string | undefined, extra: any): Promise<any> => {
  const metaName: string = request.params.name;
  const args = request.params.arguments ?? {};
  const policy = await currentPolicy();
  const visible = visibleTools(policy, identity);
  // Listed only for callers who can reach a lazy tool; answer the rest like an unknown tool.
  if (!visible.some(v => v.lazy)) throw notFound(metaName);
  const classOf = (key: string) => {
    const entry = toolToClientMap.get(key)!;
    return policy.classifyTool(entry.client.name, entry.toolInfo.name, entry.toolInfo.annotations as any).toolClass;
  };

  if (action === 'call_read' || action === 'call_write') {
    audit.via = action;
    const inner = args.arguments;
    if (inner !== undefined && (inner === null || typeof inner !== 'object' || Array.isArray(inner))) {
      throw gatewayError(-32602, `${metaName}: "arguments" must be an object.`);
    }
    if (typeof args.tool !== 'string' || !args.tool) {
      throw gatewayError(-32602, `${metaName} needs "tool": "<backend>/<tool>", as ${gatewayToolName('search_tools', currentSeparator)} returns it.`);
    }
    // The gateway's own SSH rule tools: the same handler, so the same checks, as
    // a direct call. set is a write tool whatever "toolClass" says.
    const own = sshRulesActionOf(args.tool);
    if (own) {
      audit.tool = sshRulesToolName(own, currentSeparator);
      audit.arguments = inner ?? {};
      if (own === 'ssh_rules_set' && action === 'call_read') {
        await authorizeSshRulesTool(own, identity, audit);
        refuseSetThroughRead(identity, metaName);
      }
      return handleSshRulesTool(own, inner, identity, audit);
    }
    // The transfer link tool: the same handler as a direct call. A write tool.
    if (isTransferLinkName(args.tool)) {
      audit.tool = transferLinkToolName(currentSeparator);
      audit.arguments = inner ?? {};
      if (action === 'call_read') {
        await handleTransferLink(undefined, identity, inst.originOf(extra), audit, { checkOnly: true });
        refuseTransferLinkThroughRead(metaName);
      }
      return handleTransferLink(inner, identity, inst.originOf(extra), audit);
    }
    const ref = resolveRef(args.tool);
    // Unknown: exactly the error a direct call to that name gets.
    const key = ref?.key ?? (args.tool.includes('/') ? args.tool.replace('/', currentSeparator) : args.tool);
    audit.tool = key;
    audit.arguments = inner ?? {};
    if (!ref) throw (await heldRefError(args.tool, identity)) ?? notFound(key);
    // call_read refuses a write tool -- but only once the caller may use it at
    // all, so a denied tool gets the direct call's denial, not its class.
    if (action === 'call_read' && mayUse(policy, identity, ref.backend, ref.toolName) && classOf(ref.key) === 'write') {
      audit.backend = ref.backend;
      audit.toolKey = ref.key;
      throw gatewayError(-32602, `${ref.backend}/${ref.toolName} is a write tool; ${metaName} only runs read tools. ` +
        `Use ${gatewayToolName('call_write', currentSeparator)} for it.`);
    }
    logger.log(`Gateway ${action} '${args.tool}' -> '${ref.key}'`);
    return forwardToolCall(inst, { ...request, params: { ...request.params, name: ref.key, arguments: inner ?? {} } }, audit, identity, sessionId, extra, ref.key,
      action === 'call_read');
  }

  audit.meta = action;

  if (action === 'describe_tool') {
    const ref = resolveRef(args.tool);
    const v = ref && visible.find(x => x.key === ref.key);
    // Denied and nonexistent read the same, so describe can't probe the policy.
    if (!v && !ref) {
      const held = await heldRefError(args.tool, identity);
      if (held) throw held;
    }
    if (!v) throw gatewayError(-32602, `No tool "${String(args.tool ?? '')}" is available to you. ${gatewayToolName('search_tools', currentSeparator)} finds them.`);
    audit.backend = v.backend;
    const cls = classOf(v.key);
    return { content: [{ type: 'text', text: describeText(`${v.backend}/${v.toolName}`, v.tool, cls, howToUse(inst, v, cls)) }] };
  }

  // search_tools
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const onlyBackend = typeof args.backend === 'string' && args.backend ? args.backend : undefined;
  const k = Math.min(SEARCH_MAX_K, Math.max(1, Number.isInteger(args.limit) ? args.limit : SEARCH_DEFAULT_K));
  const pool = onlyBackend ? visible.filter(v => v.backend === onlyBackend) : visible;
  const hit = (v: VisibleTool, score: number): SearchHit => {
    const cls = classOf(v.key);
    return { tool: `${v.backend}/${v.toolName}`, summary: `${v.backend}: ${firstSentence(v.tool.description)}`, class: cls, score, use: howToUse(inst, v, cls) };
  };
  if (!query) {
    if (!onlyBackend) throw gatewayError(-32602, `${metaName} needs "query", or "backend" to list one backend's tools.`);
    // Listing one backend: every tool, name order, capped like a search with ties.
    const sorted = [...pool].sort((a, b) => (a.toolName < b.toolName ? -1 : a.toolName > b.toolName ? 1 : 0));
    const shown = sorted.slice(0, SEARCH_TIE_CEILING * 2);
    return { content: [{ type: 'text', text: searchText(`(all tools on ${onlyBackend})`, shown.map(v => hit(v, 0)), shown.length < sorted.length ? shown.length : undefined) }] };
  }
  // A collapsed tool (collapse.ts) is one hit, not one per host: rank one
  // document per collapsed name, carrying the host names this caller may use.
  const collapse = shouldCollapseTools(identity) ? currentCollapsePlan(policy.trifecta) : undefined;
  const units = new Map<string, { v: VisibleTool; hosts: string[] }>();
  for (const v of pool) {
    const collapsedName = collapse?.memberOf.get(v.key);
    const id = collapsedName ?? v.key;
    const unit = units.get(id);
    if (unit) unit.hosts.push(v.backend); else units.set(id, { v, hosts: collapsedName ? [v.backend] : [] });
  }
  const ranked = rankBM25(query, [...units.entries()].map(([id, u]) => ({
    item: { id, ...u },
    tokens: u.hosts.length > 1 ? [...searchTokensFor(u.v.key, u.v.backend, u.v.tool), ...u.hosts] : searchTokensFor(u.v.key, u.v.backend, u.v.tool),
  })), k, SEARCH_TIE_CEILING);
  const hits = ranked.map(({ item, score }) => {
    const h = hit(item.v, score);
    if (item.hosts.length > 1) {
      const hosts = [...item.hosts].sort();
      h.summary = firstSentence(item.v.tool.description);
      h.use = `call ${item.id} directly, with "host": one of ${hosts.slice(0, 10).join(', ')}${hosts.length > 10 ? `, … (${hosts.length})` : ''}`;
    }
    return h;
  });
  return { content: [{ type: 'text', text: searchText(query, hits, undefined) }] };
};
