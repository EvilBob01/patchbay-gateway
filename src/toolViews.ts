// Per-caller views of the backend tool map (backends.ts), cached until the
// map, the separator or the trifecta section changes: the lazy-backend index,
// the collapse plan, search tokens, and the one visibility check (mayUse).
import { Tool } from "@modelcontextprotocol/server";
import { logger } from './logger.js';
import type { CallerIdentity } from './identity.js';
import type { CompiledPolicy } from './policy.js';
import { backendKind, type TrifectaConfig } from './trifecta.js';
import { buildCollapsePlan, type CollapsePlan } from './collapse.js';
import { buildLazyIndex, type LazyIndex } from './lazy.js';
import { toolTokens } from './tool-search.js';
import { toolToClientMap, currentToolConfig, currentActiveServersConfig, currentSeparator, toolMapVersion } from './backends.js';

let collapseCache: { version: number; trifecta: TrifectaConfig; separator: string; plan: CollapsePlan } | undefined;
let lazyCache: { version: number; separator: string; index: LazyIndex } | undefined;

/**
 * The lazy backends (lazy.ts) among the active ones, and their meta-tool names.
 * Rebuilt when the tool map or separator changes; a config reload goes through
 * updateBackendConnections, which bumps toolMapVersion.
 */
export function currentLazyIndex(): LazyIndex {
    if (lazyCache && lazyCache.version === toolMapVersion && lazyCache.separator === currentSeparator) {
        return lazyCache.index;
    }
    const index = buildLazyIndex(currentActiveServersConfig, currentSeparator, toolToClientMap.keys());
    if (index.backends.size) logger.log(`Lazy backends: ${[...index.backends.keys()].join(', ')}.`);
    for (const w of index.warnings) logger.warn(`Lazy backends: ${w}`);
    lazyCache = { version: toolMapVersion, separator: currentSeparator, index };
    return index;
}

/**
 * THE visibility check: may this caller see and use this backend tool? Every
 * listing, count, search, describe and activation goes through here, so a
 * later condition (e.g. "definition approved", for rug-pull protection) is
 * added in one place. tools/call re-checks authorization in forwardToolCall.
 */
export function mayUse(policy: CompiledPolicy, identity: CallerIdentity, backend: string, tool: string): boolean {
    return !policy.configured || policy.decide({ identity, backend, tool }).allowed;
}

let searchTokenCache: { version: number; tokens: Map<string, string[]> } | undefined;

/** search_tools tokens per qualified key, rebuilt whenever the tool map changes. */
export function searchTokensFor(key: string, backend: string, tool: Tool): string[] {
    if (!searchTokenCache || searchTokenCache.version !== toolMapVersion) {
        searchTokenCache = { version: toolMapVersion, tokens: new Map() };
    }
    let t = searchTokenCache.tokens.get(key);
    if (!t) {
        t = toolTokens(backend, currentLazyIndex().backends.get(backend) ?? '', tool);
        searchTokenCache.tokens.set(key, t);
    }
    return t;
}

/**
 * The collapse plan for the current tool map. Rebuilt lazily when the map, the
 * separator or the policy's trifecta section (backendKinds) has changed.
 */
export function currentCollapsePlan(trifectaCfg: TrifectaConfig): CollapsePlan {
    if (collapseCache && collapseCache.version === toolMapVersion && collapseCache.trifecta === trifectaCfg
        && collapseCache.separator === currentSeparator) {
        return collapseCache.plan;
    }
    const overrides = currentToolConfig.tools || {};
    // Lazy backends never collapse: behind their meta-tools there is nothing to
    // save, and once activated their tools must keep their own names.
    const lazy = currentLazyIndex();
    const candidates = Array.from(toolToClientMap.entries()).filter(([, { client }]) => !lazy.backends.has(client.name)).map(([key, { client, toolInfo }]) => ({
        key,
        backend: client.name,
        tool: toolInfo,
        kind: backendKind(client.name, trifectaCfg),
        exposedName: overrides[key]?.exposedName || key,
        overridden: !!(overrides[key]?.exposedName || overrides[key]?.exposedDescription),
    }));
    const plan = buildCollapsePlan(candidates, currentSeparator);
    logger.log(`Tool collapsing: ${plan.tools.size} collapsed tool(s) covering ${plan.memberOf.size} backend tools.`);
    for (const w of plan.warnings) logger.warn(`Tool collapsing: ${w}`);
    collapseCache = { version: toolMapVersion, trifecta: trifectaCfg, separator: currentSeparator, plan };
    return plan;
}
