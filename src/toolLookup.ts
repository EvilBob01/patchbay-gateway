// Tool lookups shared by the tools/call path (toolCall.ts) and the gateway
// meta-tools (lazyTools.ts): the tools a caller may use, the "not found" and
// "pending review" errors, and name/ref resolution against the tool map.
import { Tool, ProtocolError } from "@modelcontextprotocol/server";
import { gatewayError } from './mcpErrors.js';
import { logger } from './logger.js';
import { TOOL_PENDING_REVIEW_CODE } from './toolPins.js';
import type { CallerIdentity } from './identity.js';
import { currentPolicy, type CompiledPolicy } from './policy.js';
import { currentConnectedClients, toolToClientMap, currentToolConfig, currentActiveServersConfig, currentSeparator, toolPins, backendHealth } from './backends.js';
import { currentLazyIndex, mayUse } from './toolViews.js';

/** `<backend><sep><tool>` for a configured backend that is down, if the name is one. */
export const downBackendKey = (name: string): { backend: string; tool: string } | undefined => {
  const renamed = Object.entries(currentToolConfig.tools || {}).find(([, o]) => o?.exposedName === name);
  const key = renamed ? renamed[0] : name;
  let best: { backend: string; tool: string } | undefined;
  for (const backend of Object.keys(currentActiveServersConfig)) {
    const prefix = `${backend}${currentSeparator}`;
    if (key.startsWith(prefix) && key.length > prefix.length && !backendHealth.isUp(backend)
        && (!best || backend.length > best.backend.length)) {
      best = { backend, tool: key.slice(prefix.length) };
    }
  }
  return best;
};

/** One backend tool this caller may use. */
export interface VisibleTool { key: string; backend: string; toolName: string; tool: Tool; lazy: boolean }

/**
 * Every backend tool this caller may use (mayUse), optionally one backend's
 * only, with exposed-description overrides applied as in tools/list.
 */
export const visibleTools = (policy: CompiledPolicy, identity: CallerIdentity, onlyBackend?: string): VisibleTool[] => {
  const overrides = currentToolConfig.tools || {};
  const lazy = currentLazyIndex();
  const out: VisibleTool[] = [];
  for (const [key, { client, toolInfo }] of toolToClientMap.entries()) {
    if (onlyBackend !== undefined && client.name !== onlyBackend) continue;
    if (!mayUse(policy, identity, client.name, toolInfo.name)) continue;
    const description = overrides[key]?.exposedDescription || toolInfo.description;
    out.push({ key, backend: client.name, toolName: toolInfo.name, tool: { ...toolInfo, description }, lazy: lazy.backends.has(client.name) });
  }
  return out;
};

export const notFound = (name: string) => {
  const errorMessage = `Attempted to call tool with exposed name "${name}", but no corresponding enabled tool or override configuration found.`;
  logger.error(errorMessage);
  return gatewayError(-32601, errorMessage);
};

/**
 * A call to a tool withheld by the tool pins (toolPins.ts) gets a clear
 * "pending review" error -- but only for a caller who may use that tool;
 * anyone else gets the same not-found as for a tool that doesn't exist.
 */
export const pendingReviewError = async (backend: string, toolName: string, identity: CallerIdentity): Promise<ProtocolError | undefined> =>
  pendingReviewErrorFor(await currentPolicy(), backend, toolName, identity);

/** pendingReviewError against a policy already in hand. */
export const pendingReviewErrorFor = (policy: CompiledPolicy, backend: string, toolName: string, identity: CallerIdentity): ProtocolError | undefined => {
  const p = toolPins?.pendingFor(backend, toolName);
  if (!p) return undefined;
  if (!mayUse(policy, identity, backend, toolName)) return undefined;
  const why = p.reason === 'changed' ? 'its definition changed' : p.reason === 'pin-file-unreadable' ? 'the gateway cannot read its tool pins' : 'it is new';
  return gatewayError(TOOL_PENDING_REVIEW_CODE,
    `Tool "${backend}/${toolName}" is withheld: ${why} and it is pending admin review (rug-pull protection). Ask the gateway admin to review it.`,
    { pendingReview: { backend, tool: toolName, reason: p.reason } });
};

/** Qualified key (or a tool_config.json exposedName) -> held backend/tool. */
export const heldByKey = (name: string): { backend: string; tool: string } | undefined => {
  if (!toolPins) return undefined;
  const renamed = Object.entries(currentToolConfig.tools || {}).find(([, o]) => o?.exposedName === name);
  const key = renamed ? renamed[0] : name;
  for (const c of currentConnectedClients) {
    const prefix = `${c.name}${currentSeparator}`;
    if (key.startsWith(prefix) && toolPins.pendingFor(c.name, key.slice(prefix.length))) {
      return { backend: c.name, tool: key.slice(prefix.length) };
    }
  }
  return undefined;
};

/** For a `backend/tool` ref or qualified key that resolves to nothing: the pending-review error, if it is held. */
export const heldRefError = async (ref: unknown, identity: CallerIdentity): Promise<ProtocolError | undefined> => {
  if (typeof ref !== 'string' || !ref) return undefined;
  const slash = ref.indexOf('/');
  if (slash > 0) return pendingReviewError(ref.slice(0, slash), ref.slice(slash + 1), identity);
  const k = heldByKey(ref);
  return k ? pendingReviewError(k.backend, k.tool, identity) : undefined;
};

/** `backend/tool` (as search returns it) or a qualified key -> the tool, if it exists. */
export const resolveRef = (ref: unknown): { key: string; backend: string; toolName: string } | undefined => {
  if (typeof ref !== 'string' || !ref) return undefined;
  const slash = ref.indexOf('/');
  if (slash > 0) {
    const backend = ref.slice(0, slash), toolName = ref.slice(slash + 1);
    const key = `${backend}${currentSeparator}${toolName}`;
    const entry = toolToClientMap.get(key);
    // Backend names may contain the separator: a ref never lands on another backend.
    return entry && entry.client.name === backend && entry.toolInfo.name === toolName ? { key, backend, toolName } : undefined;
  }
  const entry = toolToClientMap.get(ref);
  return entry ? { key: ref, backend: entry.client.name, toolName: entry.toolInfo.name } : undefined;
};
