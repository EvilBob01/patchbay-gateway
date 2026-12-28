// Backend state shared by every protocol server instance (mcp-proxy.ts):
// the connections, the tool map and resource/prompt registries, the tool pins,
// crash recovery (backendHealth.ts), connection locks, config reloads, and the
// admin operations on them. Process-wide by design; see buildServerInstance.
import { Server, Tool, Prompt, Resource, ProtocolError, SdkErrorCode } from "@modelcontextprotocol/server";
import { gatewayError, backendErrorKind } from './mcpErrors.js';
import { createClients, ConnectedClient, reconnectSingleClient } from './client.js';
import { logger } from './logger.js';
import { configPath } from './paths.js';
import { withFileLock } from './fileRevision.js';
import { Config, loadConfig, TransportConfig, ToolConfig, loadToolConfig, DEFAULT_SERVER_TOOLNAME_SEPERATOR, isRequiredConfig, isProbeConfig } from './config.js';
import { recordToolPinEvent, recordBackendEvent } from './audit.js';
import { BackendSupervisor, BACKEND_UNAVAILABLE_CODE, unavailableMessage, replaceLabel, type BackendStatus, type BackendTransition, type ReplaceCause } from './backendHealth.js';
import { ToolPinStore, PIN_TOOLS_ENABLED, PIN_NEW_BACKENDS, TOOL_PINS_PATH, type PinEvent, type PinSnapshot } from './toolPins.js';
import { currentPolicy } from './policy.js';
import { configureTrifecta, summarizeClassification, selfCompletingTools } from './trifecta.js';
import { isLazyConfig } from './lazy.js';
import { DEFAULT_CALL_TIMEOUT_MS, DEFAULT_CALL_MAX_TOTAL_MS } from './callTimeout.js';

// --- Shared State ---
// Keep track of connected clients and the maps globally within this module
export let currentConnectedClients: ConnectedClient[] = [];
export const toolToClientMap = new Map<string, { client: ConnectedClient, toolInfo: Tool }>(); // Store full tool info
// Resources (by URI) and prompts (by name), per backend. Two backends may
// serve the same URI or prompt name: both entries are kept, a warning is
// logged, and each caller is routed to the first such backend, by name, that
// policy lets them use (pickAllowed). A flat key -> client map used to let the
// later backend silently replace the earlier one.
export interface Listed<T> { client: ConnectedClient; item: T }
export type Registry<T> = Map<string, Map<string, Listed<T>>>;
export const resourceRegistry: Registry<Resource> = new Map();
export const promptRegistry: Registry<Prompt> = new Map();

function registryAdd<T>(reg: Registry<T>, kind: 'resource' | 'prompt', key: string, client: ConnectedClient, item: T): void {
  let byBackend = reg.get(key);
  if (!byBackend) { byBackend = new Map(); reg.set(key, byBackend); }
  if (byBackend.size > 0 && !byBackend.has(client.name)) {
    logger.warn(`Duplicate ${kind} ${JSON.stringify(key)} is served by more than one backend (${[...byBackend.keys(), client.name].sort().join(', ')}); `
      + `each caller gets the first of these, by backend name, that the tool policy lets them use.`);
  }
  byBackend.set(client.name, { client, item });
}

function registryDropBackend<T>(reg: Registry<T>, backend: string): void {
  for (const [key, byBackend] of reg) {
    byBackend.delete(backend);
    if (byBackend.size === 0) reg.delete(key);
  }
}

/** The entry this caller is routed to: the first backend, by name, they may use. */
export function pickAllowed<T>(byBackend: Map<string, Listed<T>> | undefined, allowed: (backend: string) => boolean): Listed<T> | undefined {
  if (!byBackend) return undefined;
  for (const b of [...byBackend.keys()].sort()) if (allowed(b)) return byBackend.get(b);
  return undefined;
}

export const isMethodNotFound = (error: any): boolean => error instanceof ProtocolError && error.code === -32601;

/** Upper bound on pages fetched from one backend's list method, per call. */
const MAX_LIST_PAGES = 100;

/**
 * Every page of a backend's resources/list, prompts/list or
 * resources/templates/list. Stops on a repeated cursor (a backend that loops)
 * and after MAX_LIST_PAGES, with a warning either way.
 */
export async function listAllPages<T>(c: ConnectedClient, method: 'resources/list' | 'prompts/list' | 'resources/templates/list',
    field: string, meta?: unknown): Promise<T[]> {
  const out: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 1; page <= MAX_LIST_PAGES; page++) {
    const params: Record<string, unknown> = {};
    if (cursor !== undefined) params.cursor = cursor;
    if (meta !== undefined) params._meta = meta;
    const result: any = await c.client.request({ method, params } as any);
    if (Array.isArray(result?.[field])) out.push(...result[field]);
    const next = result?.nextCursor;
    if (typeof next !== 'string' || next === '') return out;
    if (seen.has(next)) {
      logger.warn(`${c.name}: ${method} returned a cursor it had already returned; stopping after ${page} page(s).`);
      return out;
    }
    seen.add(next);
    cursor = next;
  }
  logger.warn(`${c.name}: ${method} still had more after ${MAX_LIST_PAGES} pages; the rest is not listed.`);
  return out;
}

/** (Re)load one backend's resources and prompts into the registries. */
async function loadResourcesAndPrompts(c: ConnectedClient, when: string): Promise<void> {
  registryDropBackend(resourceRegistry, c.name);
  registryDropBackend(promptRegistry, c.name);
  try {
    for (const r of await listAllPages<Resource>(c, 'resources/list', 'resources')) {
      if (typeof r?.uri === 'string') registryAdd(resourceRegistry, 'resource', r.uri, c, r);
    }
  } catch (error: any) {
    if (!isMethodNotFound(error)) logger.error(`Error fetching resources from ${c.name} ${when}:`, error?.message || error);
  }
  try {
    for (const pr of await listAllPages<Prompt>(c, 'prompts/list', 'prompts')) {
      if (typeof pr?.name === 'string') registryAdd(promptRegistry, 'prompt', pr.name, c, pr);
    }
  } catch (error: any) {
    if (!isMethodNotFound(error)) logger.error(`Error fetching prompts from ${c.name} ${when}:`, error?.message || error);
  }
}
export let currentToolConfig: ToolConfig = { tools: {} }; // Store loaded tool config
export let currentActiveServersConfig: Record<string, TransportConfig> = {}; // Added for retry logic
export let currentSeparator: string = DEFAULT_SERVER_TOOLNAME_SEPERATOR; // Store the current separator
// Bumped whenever toolToClientMap is rebuilt or a backend's entries change, so
// the collapse plan (collapse.ts) is recomputed after any reload or reconnect.
export let toolMapVersion = 0;

// Rug-pull protection (toolPins.ts). Undefined when MCP_PIN_TOOLS=false.
export const toolPins: ToolPinStore | undefined = PIN_TOOLS_ENABLED
    ? new ToolPinStore({ path: TOOL_PINS_PATH, mode: PIN_NEW_BACKENDS })
    : undefined;
if (toolPins) {
    toolPins.load();
    if (toolPins.failClosedError) logger.error(`Tool pins: ${toolPins.failClosedError}`);
}

// Live 2025-era protocol servers, one per client session, so a change to the
// approved tool set can be announced with tools/list_changed on each session.
export const liveServers = new Set<Server>();

// 2026-07-28 clients have no session to push to: they open a
// subscriptions/listen stream, and the SDK's listen router (createMcpHandler,
// mcpTransport.ts) keeps the registry of open streams and delivers each event
// only to the streams that asked for that notification type.
let modernNotifier: { toolsChanged(): void } | undefined;

/** mcpTransport.ts: where tools/list_changed goes for 2026-07-28 clients. */
export function setModernNotifier(n: { toolsChanged(): void } | undefined): void {
    modernNotifier = n;
}

function announceToolListChanged(): void {
    for (const s of liveServers) s.sendToolListChanged().catch(() => { /* session gone or not initialised */ });
    try { modernNotifier?.toolsChanged(); } catch (e: any) { logger.warn(`Could not announce tools/list_changed to 2026-07-28 listeners: ${e?.message || e}`); }
}

// --- Backend crash recovery (backendHealth.ts) ------------------------------
//
// Every backend connection is watched (watchClient): when a stdio child exits
// or a transport closes, the supervisor marks the backend down and reconnects
// it with backoff through connectBackend -- the same path an admin reconnect
// and a reload take, so tools always come back through the tool pins.
// A down backend's last-known tools stay listed; calls to them get
// BACKEND_UNAVAILABLE_CODE (backendUnavailableError) instead of a retry storm.

// Clients the gateway closes on purpose (reload, refresh, shutdown): their
// onclose is not a crash.
const retiring = new WeakSet<object>();
const backendStateListeners: ((s: BackendStatus) => void)[] = [];

function logBackendTransition(t: BackendTransition): void {
    switch (t.action) {
        case 'down':
            logger.warn(`Backend "${t.backend}" is DOWN (${t.reason}); reconnecting with backoff (${t.recentCrashes} crash(es) in the flap window).`);
            break;
        case 'connect-failed':
            logger.warn(`Backend "${t.backend}" could not be connected (${t.reason}); retrying with backoff.`);
            break;
        case 'reconnected':
            logger.log(`Backend "${t.backend}" reconnected after ${t.attempts} attempt(s); it was down ${(t.downMs / 1000).toFixed(1)}s.`);
            break;
        case 'failed':
            logger.error(`Backend "${t.backend}" FAILED: it went down ${t.recentCrashes} times within ${t.windowMin} min, so automatic reconnects have STOPPED. ` +
                `Its tools return an error until an admin reconnects it (Servers tab, or POST /admin/server/reconnect/${t.backend}) or reloads the config. Last error: ${t.reason}`);
            break;
        case 'admin-reconnect':
            logger.log(`Backend "${t.backend}": admin reconnect by ${t.admin} ${t.ok ? 'succeeded' : `failed: ${t.error}`}.`);
            break;
        case 'replacing':
            logger.log(`Backend "${t.backend}": replacing its connection (${replaceLabel(t.by)}); calls get "reconnecting" until the new one is up.`);
            break;
        case 'replaced':
            logger.log(`Backend "${t.backend}": new connection up after ${(t.ms / 1000).toFixed(1)}s (${replaceLabel(t.by)}).`);
            break;
    }
}

export const backendHealth = new BackendSupervisor({
    reconnect: (backend, stillWanted, by) => reconnectBackend(backend, stillWanted, by),
    alive: (backend) => isConnected(currentConnectedClients.find(c => c.name === backend)),
    probe: (backend, timeoutMs) => probeBackend(backend, timeoutMs),
    probeEnabled: (backend) => isProbeConfig(currentActiveServersConfig[backend]),
    onTransition: (t, status) => {
        logBackendTransition(t);
        recordBackendEvent(t);
        for (const fn of backendStateListeners) {
            try { fn(status); } catch { /* a listener's own problem */ }
        }
    },
});

// --- Connection locks --------------------------------------------------------
//
// Everything that opens or closes a backend's connection holds that backend's
// lock: automatic recovery and the admin reconnect (both through
// connectBackend), the SSE per-call refresh and the mailbox editor
// (refreshBackendConnection), the tool-pin re-list, and a reload, which holds
// the locks of every backend it may touch for its whole run. Two of them can
// therefore never each spawn a connection and install one over the other
// without retiring it (a leaked child process). Tool calls do not take it.
const backendLocks = new Map<string, Promise<void>>();
// Serialises reloads. Not a valid backend key, so it never meets a real one.
const RELOAD_LOCK = '\u0000reload';

async function withBackendLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = backendLocks.get(name) ?? Promise.resolve();
    let release!: () => void;
    const tail = prev.then(() => new Promise<void>(r => { release = r; }));
    backendLocks.set(name, tail);
    await prev;
    try {
        return await fn();
    } finally {
        release();
        if (backendLocks.get(name) === tail) backendLocks.delete(name);
    }
}

/** Several backends' locks, taken in sorted order, so two holders never deadlock. */
function withBackendLocks<T>(names: string[], fn: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(names)].sort();
    const take = (i: number): Promise<T> => i === sorted.length ? fn() : withBackendLock(sorted[i], () => take(i + 1));
    return take(0);
}

/** Close a client on purpose, so its onclose is not taken for a crash. */
async function retire(c: ConnectedClient): Promise<void> {
    retiring.add(c.client);
    await c.cleanup();
}

/** Report this client's backend down when its transport closes on its own. */
function watchClient(cc: ConnectedClient): void {
    const c = cc.client;
    c.onclose = () => {
        if (retiring.has(c)) return;
        // Only the backend's current connection counts; a replaced one is history.
        if (currentConnectedClients.find(x => x.name === cc.name) !== cc) return;
        backendHealth.reportDown(cc.name, cc.transportType === 'stdio' ? 'stdio process exited' : `${cc.transportType} transport closed`,
            cc.transportType === 'stdio' ? 'exit' : 'transport');
    };
    c.onerror = (e: any) => { logger.debug(`Backend "${cc.name}" transport error: ${e?.message || e}`); };
}

/** Is this client's transport still open? (The SDK drops it on close.) */
const isConnected = (c: ConnectedClient | undefined): boolean => !!c && c.client.transport !== undefined;

/**
 * Mark a just-connected backend up -- or down at once, if it already exited
 * before watchClient was attached (its close would otherwise go unnoticed).
 */
function markConnected(c: ConnectedClient): void {
    backendHealth.markUp(c.name);
    if (!isConnected(c)) backendHealth.reportDown(c.name, 'exited right after connecting', 'exit');
}

/** Clients whose backend is up: the ones worth sending a request to. */
export const liveClients = (): ConnectedClient[] => currentConnectedClients.filter(c => backendHealth.isUp(c.name));

/** The error for a call to a backend that is down or failed; undefined while it is up. */
export function backendUnavailableError(backend: string): ProtocolError | undefined {
    if (backendHealth.isUp(backend)) return undefined;
    const s = backendHealth.status(backend)!;
    return gatewayError(BACKEND_UNAVAILABLE_CODE, unavailableMessage(s, Math.round(backendHealth.settings.flapWindowMs / 60_000)),
        { backendUnavailable: { backend, state: s.state, since: s.since, attempt: s.attempt, ...(s.nextRetryAt ? { nextRetryAt: s.nextRetryAt } : {}),
            ...(s.replacing ? { replacing: s.replacing } : {}) } });
}

/** One backend's served tools, as a string that changes when any of them does. */
function backendToolSignature(backend: string): string {
    const entries = [...toolToClientMap.entries()].filter(([, v]) => v.client.name === backend)
        .map(([k, v]) => [k, v.toolInfo] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    return JSON.stringify(entries);
}

/**
 * (Re)connect one backend and load its tools through the pins. Throws on
 * failure, and then leaves its last-known tools in the map (stable tool lists).
 * `checkStale`: give up if the backend's config changed while connecting.
 * `stillWanted`: the supervisor's check that its attempt is not stale.
 * `by`: who replaces the connection, if it is a working one (beginReplace:
 * not up until the caller's markUp after this resolves).
 * Runs under the backend's connection lock, so a fresh connection never
 * replaces another one without retiring it.
 */
async function connectBackend(serverKey: string, cfg: TransportConfig, checkStale: boolean, stillWanted?: () => boolean,
    by: ReplaceCause = 'refresh'): Promise<void> {
  await withBackendLock(serverKey, async () => {
    // Checked once the lock is ours: whoever held it may have removed the
    // backend, changed its config or reconnected it already.
    if (stillWanted && !stillWanted()) throw new Error(`the reconnect of "${serverKey}" was superseded`);
    if (!currentActiveServersConfig[serverKey]) throw new Error(`backend "${serverKey}" is no longer configured`);
    if (checkStale && connectionConfigString(currentActiveServersConfig[serverKey]) !== connectionConfigString(cfg)) {
        throw new Error(`the configuration of "${serverKey}" changed while it was reconnecting`);
    }
    const old = currentConnectedClients.find(c => c.name === serverKey);
    const parts = await reconnectSingleClient(serverKey, cfg, old ? () => { backendHealth.beginReplace(serverKey, by); return retire(old); } : undefined);
    const fresh: ConnectedClient = { ...parts, name: serverKey };
    if (!currentActiveServersConfig[serverKey]
        || (checkStale && connectionConfigString(currentActiveServersConfig[serverKey]) !== connectionConfigString(cfg))) {
        await retire(fresh).catch(() => {});
        throw new Error(`the configuration of "${serverKey}" changed while it was reconnecting`);
    }
    const before = backendToolSignature(serverKey);
    if (!(await loadBackendTools(fresh))) {
        await retire(fresh).catch(() => {});
        throw new Error(`tools/list failed on "${serverKey}" after connecting`);
    }
    const i = currentConnectedClients.findIndex(c => c.name === serverKey);
    if (i !== -1) {
        // Under the lock this is `old`, already retired; anything else would leak.
        const current = currentConnectedClients[i];
        if (current !== old) await retire(current).catch(() => {});
        currentConnectedClients[i] = fresh;
    } else {
        currentConnectedClients.push(fresh);
    }
    watchClient(fresh);

    await loadResourcesAndPrompts(fresh, 'after connecting');
    toolPins?.endBaseline();
    // Map entries now point at the new client: rebuild the collapse/lazy/search caches.
    toolMapVersion++;
    // Same tools as before the crash: no tools/list_changed, so client tool lists stay put.
    if (backendToolSignature(serverKey) !== before) announceToolListChanged();
  });
}

/** The supervisor's reconnect: the backend's current config, or an error if it was removed. */
async function reconnectBackend(serverKey: string, stillWanted?: () => boolean, by?: ReplaceCause): Promise<void> {
    const cfg = currentActiveServersConfig[serverKey];
    if (!cfg) throw new Error(`backend "${serverKey}" is no longer configured`);
    await connectBackend(serverKey, cfg, true, stillWanted, by);
}

// Connections that cannot be pinged, probed with tools/list instead: the
// backend answered ping with "method not found", or the connection speaks MCP
// 2026-07-28, which removed ping (the SDK refuses it locally with
// MethodNotSupportedByProtocolVersion before anything is sent).
const pingUnsupported = new WeakSet<object>();

// Backend clients rethrow SDK errors as gateway errors (client.ts, mcpErrors.backendError),
// so the SDK code is read through backendErrorKind(), not from the error itself.
const pingIsUnsupported = (e: any): boolean =>
    e?.code === -32601 || backendErrorKind(e)?.code === SdkErrorCode.MethodNotSupportedByProtocolVersion;

/**
 * Is the backend behind this client answering? An MCP ping, or tools/list on
 * a connection that cannot be pinged (see pingUnsupported). Throws when it
 * does not answer within `timeoutMs`.
 */
export async function checkBackendAlive(client: { ping(o?: any): Promise<unknown>; request(r: any, o?: any): Promise<unknown> }, timeoutMs: number): Promise<void> {
    if (!pingUnsupported.has(client)) {
        try {
            await client.ping({ timeout: timeoutMs });
            return;
        } catch (e: any) {
            if (!pingIsUnsupported(e)) throw e;
            pingUnsupported.add(client);
        }
    }
    await client.request({ method: 'tools/list', params: {} }, { timeout: timeoutMs });
}

/**
 * One health probe (backendHealth.ts): an MCP ping to the backend's current
 * connection, or tools/list where ping is not supported. True when it
 * answered; false when it was skipped because a reconnect, reload or pin
 * re-check holds the backend's connection lock (a probe never waits for one,
 * and never runs alongside one), or the backend has no live connection.
 * Throws when it did not answer.
 */
export async function probeBackend(name: string, timeoutMs: number = backendHealth.settings.probeTimeoutMs): Promise<boolean> {
    if (backendLocks.has(name) || backendLocks.has(RELOAD_LOCK)) return false;
    return withBackendLock(name, async () => {
        const c = currentConnectedClients.find(x => x.name === name);
        if (!currentActiveServersConfig[name] || !c || !isConnected(c) || !backendHealth.isUp(name)) return false;
        await checkBackendAlive(c.client, timeoutMs);
        return true;
    });
}

// The first config load has finished: before that, readiness is false (a
// gateway still connecting its backends must not look like "0 of 0 required").
let initialized = false;

/** Per-backend health in readiness terms: which backends count, which are not up. */
export function getReadiness() {
    const required = { up: 0, total: 0 };
    const optional = { up: 0, total: 0 };
    const notUp: { backend: string; state: string; required: boolean }[] = [];
    for (const name of Object.keys(currentActiveServersConfig).sort()) {
        const req = isRequiredConfig(currentActiveServersConfig[name]);
        const s = backendHealth.status(name);
        const up = s ? s.state === 'up' : false;
        const bucket = req ? required : optional;
        bucket.total++;
        if (up) bucket.up++;
        else notUp.push({ backend: name, state: s?.state ?? 'connecting', required: req });
    }
    return { ready: initialized && required.up === required.total, initialized, required, optional, notUp };
}

/** Per-backend state for the admin API (GET /admin/server/status). */
export function getBackendStatus() {
    const now = new Date().toISOString();
    const backends = Object.keys(currentActiveServersConfig).sort().map(name => {
        const s = backendHealth.status(name);
        const client = currentConnectedClients.find(c => c.name === name);
        const cfg = currentActiveServersConfig[name];
        let tools = 0;
        for (const v of toolToClientMap.values()) if (v.client.name === name) tools++;
        return {
            ...(s ?? { backend: name, state: client ? 'up' : 'reconnecting', since: now, attempt: 0, recentCrashes: 0,
                probe: { enabled: false, consecutiveFailures: 0 } }),
            transport: client?.transportType ?? (cfg as any).type ?? null,
            tools,
            required: isRequiredConfig(cfg),
            lazy: isLazyConfig(cfg),
        };
    });
    const { baseMs, maxMs, flapMax, flapWindowMs, maxConcurrent, probeIntervalMs, probeTimeoutMs, probeFailures, probeConcurrency } = backendHealth.settings;
    const { ready } = getReadiness();
    return {
        ready,
        initialized,
        backends,
        settings: {
            reconnectBaseMs: baseMs, reconnectMaxMs: maxMs, flapMax, flapWindowMin: Math.round(flapWindowMs / 60_000), reconnectConcurrency: maxConcurrent,
            probeIntervalS: probeIntervalMs / 1000, probeTimeoutMs, probeFailures, probeConcurrency,
        },
    };
}

/** Admin "reconnect this backend": now, whatever its state; clears its flap history. */
export async function reconnectBackendNow(serverKey: string, admin: string): Promise<BackendStatus> {
    const notActive = () => Object.assign(new Error(`No active backend "${serverKey}".`), { status: 404 });
    if (!currentActiveServersConfig[serverKey]) throw notActive();
    const status = await backendHealth.reconnectNow(serverKey, admin);
    // A reload removed it while the reconnect waited.
    if (!status || !currentActiveServersConfig[serverKey]) throw notActive();
    return status;
}

export function onBackendStateChanged(fn: (s: BackendStatus) => void): void {
    backendStateListeners.push(fn);
}

function logPinEvents(events: PinEvent[]): void {
    for (const e of events) {
        recordToolPinEvent(e);
        if (e.event === 'held') {
            logger.warn(`Tool pins: ${e.backend}/${e.tool} withheld pending admin review (${e.reason}${e.oldHash ? `, was ${e.oldHash.slice(0, 12)}` : ''}, now ${e.newHash?.slice(0, 12)}).`);
        } else if (e.event !== 'baseline') {
            logger.log(`Tool pins: ${e.backend}/${e.tool} ${e.event}${e.admin ? ` by ${e.admin}` : ''}.`);
        }
    }
    const baseline = events.filter(e => e.event === 'baseline').length;
    if (baseline) logger.log(`Tool pins: pinned ${baseline} tool(s) of ${events[0].backend} as the baseline.`);
}

// Define Global Default Proxy Settings
const defaultProxySettingsFull: Required<NonNullable<Config['proxy']>> = {
    retrySseToolCall: true, // Renamed from retrySseToolCallOnDisconnect
    sseToolCallMaxRetries: 2,
    sseToolCallRetryDelayBaseMs: 300,
    retryHttpToolCall: true,
    httpToolCallMaxRetries: 2,
    httpToolCallRetryDelayBaseMs: 300,
    retryStdioToolCall: true,
    stdioToolCallMaxRetries: 2,
    stdioToolCallRetryDelayBaseMs: 300,
    toolCallTimeoutMs: DEFAULT_CALL_TIMEOUT_MS,
    toolCallMaxTotalMs: DEFAULT_CALL_MAX_TOTAL_MS,
};

export let currentProxyConfig: Required<NonNullable<Config['proxy']>> = { ...defaultProxySettingsFull }; // Initialize with full defaults

/**
 * Serialise a server config with object keys sorted at every level, so two
 * configs that differ only in key order (e.g. re-saved by the admin UI) compare
 * equal. Array order is preserved -- `args` order is significant.
 */
const stableConfigString = (value: unknown): string =>
    JSON.stringify(value, (_key, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
            ? Object.fromEntries(Object.keys(v).sort().map(k => [k, (v as Record<string, unknown>)[k]]))
            : v);

/**
 * Backend config keys read per call, from currentActiveServersConfig, never
 * from the connection's own copy: editing one does not reconnect the backend.
 */
const PER_CALL_CONFIG_KEYS = ['callTimeoutMs'];

/** stableConfigString of the parts of a backend config that need a reconnect when they change. */
const connectionConfigString = (conf: unknown): string => {
    if (!conf || typeof conf !== 'object') return stableConfigString(conf);
    const rest = { ...(conf as Record<string, unknown>) };
    for (const k of PER_CALL_CONFIG_KEYS) delete rest[k];
    return stableConfigString(rest);
};

// --- Function to update backend connections and maps ---
const listChangedHooked = new WeakSet<object>();

/**
 * THE way backend tools enter toolToClientMap: fetch the backend's tools/list,
 * drop tools disabled in tool_config.json, pass the rest through the tool pins
 * (toolPins.ts) and map only what is served. Replaces this backend's previous
 * entries. Returns false (and leaves the map alone) when tools/list failed, so
 * a backend that is down is not recorded as "all tools removed".
 */
async function loadBackendTools(connectedClient: ConnectedClient): Promise<boolean> {
    let tools: Tool[];
    try {
        const result = await connectedClient.client.request({ method: 'tools/list', params: {} });
        tools = result.tools ?? [];
    } catch (error: any) {
        if (isMethodNotFound(error)) {
            tools = []; // backend has no tools
        } else {
            logger.error(`Error fetching tools from ${connectedClient.name}:`, error?.message || error);
            return false;
        }
    }
    const enabled = tools.filter(tool => currentToolConfig.tools[`${connectedClient.name}${currentSeparator}${tool.name}`]?.enabled !== false);
    let served = enabled;
    if (toolPins) {
        const r = toolPins.admit(connectedClient.name, enabled);
        served = r.served;
        logPinEvents(r.events);
    }
    for (const [key, value] of toolToClientMap.entries()) {
        if (value.client.name === connectedClient.name) toolToClientMap.delete(key);
    }
    for (const tool of served) {
        toolToClientMap.set(`${connectedClient.name}${currentSeparator}${tool.name}`, { client: connectedClient, toolInfo: tool });
    }
    hookBackendListChanged(connectedClient);
    return true;
}

/**
 * A backend's own notifications/tools/list_changed re-lists that backend
 * (debounced), so a remote backend that changes a definition while connected
 * is caught without a reconnect.
 */
function hookBackendListChanged(connectedClient: ConnectedClient): void {
    if (listChangedHooked.has(connectedClient.client)) return;
    listChangedHooked.add(connectedClient.client);
    let timer: NodeJS.Timeout | undefined;
    connectedClient.client.setNotificationHandler('notifications/tools/list_changed', () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            recheckToolPins(connectedClient.name).catch(e => logger.error(`Re-check of ${connectedClient.name} failed: ${e?.message || e}`));
        }, 200);
        timer.unref?.();
    });
}

/**
 * Run `fn` while no reload runs. Lock order: this one, then the config file's
 * (withFileLock), then ssh_rules.json's, then the backends' connection locks.
 * Not re-entrant: `fn` must not start a reload.
 */
export const withReloadLock = <T>(fn: () => Promise<T>): Promise<T> => withBackendLock(RELOAD_LOCK, fn);

/** Apply a config, holding the connection lock of every backend it may touch
 * (configured before or after), so no reconnect runs alongside it. */
function applyUnderBackendLocks(newServerConfig: Config, newToolConfig: ToolConfig): Promise<void> {
    const names = [
        ...Object.keys(newServerConfig.mcpServers || {}),
        ...Object.keys(currentActiveServersConfig),
        ...currentConnectedClients.map(c => c.name),
        ...backendHealth.list().map(s => s.backend),
    ];
    return withBackendLocks(names, () => applyBackendConnections(newServerConfig, newToolConfig));
}

/** Apply a config the caller has loaded: at startup. Later on, use reloadBackends. */
export const updateBackendConnections = (newServerConfig: Config, newToolConfig: ToolConfig): Promise<void> =>
    withReloadLock(() => applyUnderBackendLocks(newServerConfig, newToolConfig));

/**
 * Load the config files and apply them, one reload at a time. They are read
 * inside the reload lock: a config read before a save that renamed a backend
 * would start the old name again, whose SSH rules have moved away. The file
 * lock keeps a save from being read half written.
 */
export const reloadBackends = (): Promise<void> => withReloadLock(async () => {
    const serverConfig = await withFileLock(configPath('mcp_server.json'), loadConfig);
    await applyUnderBackendLocks(serverConfig, await loadToolConfig());
});

async function applyBackendConnections(newServerConfig: Config, newToolConfig: ToolConfig): Promise<void> {
    logger.log("Starting update of backend connections...");
    currentToolConfig = newToolConfig; // Update stored tool config
    currentProxyConfig = { // Update currentProxyConfig using full defaults
        ...defaultProxySettingsFull,
        ...(newServerConfig.proxy || {}),
    };
    // Update the current separator from the new config
    currentSeparator = newServerConfig.serverToolnameSeparator || DEFAULT_SERVER_TOOLNAME_SEPERATOR;
    logger.log(`Using server toolname separator: "${currentSeparator}"`);

    const activeServersConfigLocal: Record<string, TransportConfig> = {}; // Renamed to avoid conflict with module-level
    for (const serverKey in newServerConfig.mcpServers) {
        if (Object.prototype.hasOwnProperty.call(newServerConfig.mcpServers, serverKey)) {
            const serverConf = newServerConfig.mcpServers[serverKey];
            const isActive = !(serverConf.active === false || String(serverConf.active).toLowerCase() === 'false');
            if (isActive) {
                activeServersConfigLocal[serverKey] = serverConf;
            } else {
                 const serverName = serverKey;
                 logger.log(`Skipping inactive server during update: ${serverName}`);
            }
        }
    }
    currentActiveServersConfig = activeServersConfigLocal; // Update module-level variable

    const newClientKeys = new Set(Object.keys(activeServersConfigLocal));
    const currentClientKeys = new Set(currentConnectedClients.map(c => c.name));

    // A server whose config was edited (command, args, env, url, ...) must be
    // torn down and reconnected, or the edit silently does nothing until restart.
    // So must one that is down or failed (backendHealth.ts): a reload is how an
    // admin revives it. Every other still-configured, healthy client is kept.
    const configChanged = (c: ConnectedClient) => connectionConfigString(c.config) !== connectionConfigString(activeServersConfigLocal[c.name]);
    const clientsToReplace = currentConnectedClients.filter(c =>
        newClientKeys.has(c.name) && (configChanged(c) || !backendHealth.isUp(c.name)));
    const replaceKeys = new Set(clientsToReplace.map(c => c.name));

    const clientsToRemove = currentConnectedClients.filter(c => !newClientKeys.has(c.name) || replaceKeys.has(c.name));
    const clientsToKeep = currentConnectedClients.filter(c => newClientKeys.has(c.name) && !replaceKeys.has(c.name));
    const keysToAdd = Object.keys(activeServersConfigLocal).filter(key => !currentClientKeys.has(key) || replaceKeys.has(key));

    logger.log(`Clients to replace (config changed): ${clientsToReplace.map(c => c.name).join(', ') || 'None'}`);
    logger.log(`Clients to remove: ${clientsToRemove.map(c => c.name).join(', ') || 'None'}`);
    logger.log(`Clients to keep: ${clientsToKeep.map(c => c.name).join(', ') || 'None'}`);
    logger.log(`Server keys to add: ${keysToAdd.join(', ') || 'None'}`);

    // Backends this reload connects stop retrying on their own (no second
    // connection racing this one); removed backends are forgotten. Not reset():
    // an attempt in flight may be waiting for a lock this reload holds.
    for (const key of keysToAdd) backendHealth.invalidate(key);
    for (const s of backendHealth.list()) {
        if (!newClientKeys.has(s.backend)) backendHealth.forget(s.backend);
    }

    // A working backend replaced here is not up from now until its new
    // connection and tools are (markConnected below): not ready, and calls get
    // "reconnecting" instead of reaching the retired connection.
    for (const c of clientsToReplace) backendHealth.beginReplace(c.name, 'reload');

    // 1. Cleanup removed clients
    if (clientsToRemove.length > 0) {
        logger.log(`Cleaning up ${clientsToRemove.length} removed clients...`);
        await Promise.all(clientsToRemove.map(async (c) => {
            try {
                await retire(c);
                logger.log(`  Cleaned up client: ${c.name}`);
            } catch (error: any) {
                logger.error(`  Error cleaning up client ${c.name}: ${error.message}`);
            }
        }));
    }

    // 2. Connect new clients
    let newlyConnectedClients: ConnectedClient[] = [];
    const connectFailures = new Map<string, string>();
    if (keysToAdd.length > 0) {
        const configToAdd: Record<string, TransportConfig> = {};
        keysToAdd.forEach(key => { configToAdd[key] = activeServersConfigLocal[key]; });
        logger.log(`Connecting ${keysToAdd.length} new clients...`);
        newlyConnectedClients = await createClients(configToAdd, connectFailures);
        logger.log(`Successfully connected to ${newlyConnectedClients.length} out of ${keysToAdd.length} new clients.`);
    }

    // A backend that was down before this reload, still can't be connected and
    // whose config is unchanged keeps its old (closed) client as a placeholder,
    // so its last-known tools stay listed while it is retried.
    const connectedNames = new Set(newlyConnectedClients.map(c => c.name));
    const placeholders = clientsToReplace.filter(c => !connectedNames.has(c.name) && !configChanged(c));

    // 3. Update the main list
    currentConnectedClients = [...clientsToKeep, ...newlyConnectedClients, ...placeholders];
    logger.log(`Total active clients after update: ${currentConnectedClients.length}`);
    for (const c of newlyConnectedClients) watchClient(c);
    for (const key of keysToAdd) {
        if (!connectedNames.has(key)) backendHealth.reportConnectFailed(key, connectFailures.get(key) || 'could not connect');
    }

    // 4. Clear and repopulate maps immediately (important for consistency)
    logger.log("Clearing and repopulating internal maps (tools, resources, prompts)...");
    const previousTools = new Map(toolToClientMap);
    toolToClientMap.clear();
    resourceRegistry.clear();
    promptRegistry.clear();

    // Repopulate Tools Map (through the tool pins: only approved definitions).
    // A backend that is down, or whose tools/list fails now, keeps its last-known
    // tools if its config is unchanged: calls get the "backend down" error and
    // client tool lists stay stable.
    const keepPrevious = (c: ConnectedClient) => {
        for (const [key, value] of previousTools) {
            if (value.client.name === c.name && connectionConfigString(value.client.config) === connectionConfigString(activeServersConfigLocal[c.name])) {
                toolToClientMap.set(key, value);
            }
        }
    };
    // A newly connected backend is up only once its tools are loaded.
    const fresh = new Set(newlyConnectedClients);
    for (const connectedClient of currentConnectedClients) {
        if (fresh.has(connectedClient)) {
            if (await loadBackendTools(connectedClient)) {
                markConnected(connectedClient);
            } else {
                keepPrevious(connectedClient);
                backendHealth.reportConnectFailed(connectedClient.name, 'tools/list failed after connecting');
            }
        } else if (!backendHealth.isUp(connectedClient.name) || !(await loadBackendTools(connectedClient))) {
            keepPrevious(connectedClient);
        }
    }
    toolPins?.endBaseline();
    toolMapVersion++;
    logger.log(`  Updated tool map with ${toolToClientMap.size} enabled tools.`);

    // Repopulate the resource and prompt registries (all pages, duplicates logged).
    for (const connectedClient of liveClients()) {
        await loadResourcesAndPrompts(connectedClient, 'during map update');
    }
    logger.log(`  Updated resource map with ${resourceRegistry.size} resources and prompt map with ${promptRegistry.size} prompts.`);

    // Lethal-trifecta classification follows the backend set (kinds are detected
    // from each backend's command line); log how the current tools classify.
    configureTrifecta(currentActiveServersConfig, currentSeparator);
    const classified = Array.from(toolToClientMap.values()).map(
        ({ client, toolInfo }) => ({ backend: client.name, tool: toolInfo.name }));
    const trifectaCfg = (await currentPolicy()).trifecta;
    logger.log(summarizeClassification(classified, trifectaCfg));
    const selfCompleting = selfCompletingTools(classified, trifectaCfg);
    if (selfCompleting.length) {
        logger.warn(`trifecta: ${selfCompleting.length} tool(s) are classified on all three axes and will be refused in every session ` +
            `unless an allow rule exempts the caller; reclassify them in the trifecta section of tool_policy.json: ${selfCompleting.join(', ')}`);
    }
    logger.log("Backend connections update finished.");
    announceToolListChanged();
}

/**
 * Stop the running connections of backends that a config save removes or renames, before
 * the reload does it, and forget their configuration so nothing brings them back. Only those
 * whose running configuration `which` accepts. Call inside withReloadLock, or a reload could
 * start them again. Returns a function that brings them back, for a save that fails after
 * this; it too belongs inside the same withReloadLock.
 */
export const stopBackends = (names: string[], which: (config: TransportConfig) => boolean): Promise<() => void> =>
    withBackendLocks(names, async () => {
        const stopped = names.filter(name => {
            const config = currentConnectedClients.find(c => c.name === name)?.config ?? currentActiveServersConfig[name];
            return config !== undefined && which(config);
        });
        if (!stopped.length) return () => undefined;
        const configs = Object.fromEntries(stopped.filter(name => currentActiveServersConfig[name]).map(name => [name, currentActiveServersConfig[name]]));
        currentActiveServersConfig = Object.fromEntries(Object.entries(currentActiveServersConfig).filter(([name]) => !stopped.includes(name)));
        const clients = currentConnectedClients.filter(c => stopped.includes(c.name));
        currentConnectedClients = currentConnectedClients.filter(c => !stopped.includes(c.name));
        for (const [key, value] of toolToClientMap) if (stopped.includes(value.client.name)) toolToClientMap.delete(key);
        for (const c of clients) {
            registryDropBackend(resourceRegistry, c.name);
            registryDropBackend(promptRegistry, c.name);
        }
        for (const name of stopped) backendHealth.forget(name);
        toolMapVersion++; // before the wait: the caches built on the map must not offer these tools meanwhile
        await Promise.all(clients.map(c => retire(c).catch((error: any) => logger.error(`Error stopping backend ${c.name}: ${error?.message || error}`))));
        configureTrifecta(currentActiveServersConfig, currentSeparator);
        logger.log(`Stopped until the next reload: ${stopped.join(', ')}`);
        announceToolListChanged();
        return () => {
            currentActiveServersConfig = { ...currentActiveServersConfig, ...configs };
            configureTrifecta(currentActiveServersConfig, currentSeparator);
            // The supervisor connects them, through the same path as after a crash.
            for (const name of Object.keys(configs)) backendHealth.reportConnectFailed(name, 'stopped for a config save that failed');
        };
    });

/**
 * Reconnect one backend now (the SSE per-call reconnect, the mailbox editor).
 * On failure its last-known tools stay listed and the backend is retried with
 * backoff (backendHealth.ts); calls get the "backend down" error meanwhile.
 */
export async function refreshBackendConnection(serverKey: string, serverConfig: TransportConfig): Promise<boolean> {
  logger.log(`Attempting to refresh backend connection for server: ${serverKey}`);
  const configToUse = serverConfig || currentActiveServersConfig[serverKey] || currentConnectedClients.find(c => c.name === serverKey)?.config;
  if (!configToUse) {
    logger.error(`Configuration for server ${serverKey} not found. Cannot refresh.`);
    return false;
  }
  try {
    await connectBackend(serverKey, configToUse, false);
    markConnected(currentConnectedClients.find(c => c.name === serverKey)!);
    logger.log(`Repopulated maps for ${serverKey}.`);
    return true;
  } catch (error: any) {
    logger.error(`Failed to refresh backend connection for ${serverKey}: ${error.message}`);
    // A backend removed meanwhile is not retried.
    if (currentActiveServersConfig[serverKey]) backendHealth.reportConnectFailed(serverKey, error?.message || String(error));
    return false;
  }
}

// --- Tool pins: admin operations (adminApi.ts /admin/tool-pins*) ---

export function getToolPinState(): PinSnapshot | { enabled: false } {
    return toolPins ? toolPins.snapshot() : { enabled: false };
}

export function onToolPinsChanged(fn: () => void): void {
    toolPins?.onChange(fn);
}

/**
 * Re-list one backend (or all) through the pins. After an approval this is how
 * the tool comes back: from the backend's CURRENT definition, so a definition
 * that changed again since the admin looked is held again, never served.
 */
export async function recheckToolPins(backend?: string): Promise<void> {
    if (toolPins && !backend) toolPins.load(); // picks up a deleted/fixed pin file
    // A backend that is down is re-checked when it reconnects (connectBackend).
    const targets = liveClients().filter(c => backend === undefined || c.name === backend).map(c => c.name);
    for (const name of targets) {
        await withBackendLock(name, async () => {
            // The connection current once the lock is ours, not one a reconnect replaced.
            const c = liveClients().find(x => x.name === name);
            if (c) await loadBackendTools(c);
        });
    }
    toolPins?.endBaseline();
    toolMapVersion++;
    announceToolListChanged();
}

function requirePins(): ToolPinStore {
    if (!toolPins) throw Object.assign(new Error('Tool pinning is off (MCP_PIN_TOOLS=false).'), { status: 400 });
    return toolPins;
}

export async function approveToolPin(backend: string, tool: string, hash: string, admin: string): Promise<void> {
    logPinEvents([requirePins().approve(backend, tool, hash, admin)]);
    await recheckToolPins(backend);
}

export async function rejectToolPin(backend: string, tool: string, hash: string, admin: string): Promise<void> {
    logPinEvents([requirePins().reject(backend, tool, hash, admin)]);
}

export async function approveBackendToolPins(backend: string, hashes: Record<string, string>, admin: string): Promise<void> {
    logPinEvents(requirePins().approveBackend(backend, hashes, admin));
    await recheckToolPins(backend);
}

// --- Function to get current proxy state ---
export const getCurrentProxyState = () => {
    // Return copies or relevant info to avoid direct mutation
    const tools = Array.from(toolToClientMap.entries()).map(([qualifiedName, { client: connectedClient, toolInfo }]) => {
        // Return structure expected by the frontend (tools.js)
        return {
            // Frontend expects original tool name here
            name: toolInfo.name,
            // Frontend expects snake_case server name here
            serverName: connectedClient?.name || 'Unknown',
            // Frontend expects original description here
            description: toolInfo.description
            // qualifiedName is not directly used by the frontend display logic,
            // but could be added if needed: qualified_name: qualifiedName
        };
    });
    // Could add resources and prompts here if needed by admin UI later
    // Also return the current separator for the frontend
    return { tools, serverToolnameSeparator: currentSeparator };
};

/** The first config load and backend connections (createServer, mcp-proxy.ts). */
export async function startBackends(): Promise<void> {
  // Load initial config
  const initialServerConfig = await loadConfig(); // This now includes proxy settings
  const initialToolConfig = await loadToolConfig();

  // Initialize currentActiveServersConfig AND currentProxyConfig from the initial load
  const initialActiveServers: Record<string, TransportConfig> = {};
    for (const serverKey in initialServerConfig.mcpServers) {
        if (Object.prototype.hasOwnProperty.call(initialServerConfig.mcpServers, serverKey)) {
            const serverConf = initialServerConfig.mcpServers[serverKey];
            const isActive = !(serverConf.active === false || String(serverConf.active).toLowerCase() === 'false');
            if (isActive) {
                initialActiveServers[serverKey] = serverConf;
            }
        }
    }
  currentActiveServersConfig = initialActiveServers;
  // Update currentProxyConfig using initialServerConfig and global defaults
  currentProxyConfig = {
      ...defaultProxySettingsFull,
      ...(initialServerConfig.proxy || {}),
  };


  // Perform initial connection and map population
  await updateBackendConnections(initialServerConfig, initialToolConfig);
  initialized = true;
}

/** Close every backend connection (shutdown). */
export const cleanupBackends = async () => {
    logger.log(`Cleaning up ${currentConnectedClients.length} connected clients...`);
    backendHealth.stop();
    await Promise.all(currentConnectedClients.map(async (c) => {
        const name = c.name;
        try {
            await retire(c);
             logger.log(`  Cleaned up client: ${name}`);
        } catch(error: any) {
             logger.error(`  Error cleaning up client ${name}: ${error.message}`);
        }
    }));
    currentConnectedClients = []; // Clear the list after cleanup
};
