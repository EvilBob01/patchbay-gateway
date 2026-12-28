import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Client, SSEClientTransport, SSEClientTransportOptions, StreamableHTTPClientTransport, StreamableHTTPClientTransportOptions, Transport, type PriorDiscovery } from "@modelcontextprotocol/client";
import { TransportConfig, isSSEConfig, isStdioConfig, isHttpConfig } from './config.js';
import { EventSource } from 'eventsource';
import { logger } from './logger.js'; // Import logger functions
import { VERSION } from './version.js';
import { backendError } from './mcpErrors.js';
import { bundledEnv, isBundledSshMcp, warnIfMissedBundled, withGatewayEnv } from './bundledSshMcp.js';

// --- Protocol era per backend ------------------------------------------------
//
// Backends are asked which era they speak (versionNegotiation 'auto': a
// server/discover probe, falling back to the 2025-era initialize). Most of
// them (ssh-mcp, anything on SDK 1.x) are 2025-era; a 2026-07-28 backend is
// then served statelessly, and the gateway translates between the eras.
//
// The verdict is cached per backend and config, and given back to the next
// connect as `prior`, so a reconnect does not probe again (on stdio the probe
// costs a short-lived extra child process). A verdict is re-probed after
// ERA_VERDICT_MAX_AGE_MS, so a backend upgraded to 2026-07-28 is noticed, and
// forgotten when a connect that used it fails.
type BackendProtocol = 'auto' | 'legacy';
const DEFAULT_BACKEND_PROTOCOL: BackendProtocol = process.env.PATCHBAY_BACKEND_PROTOCOL === 'legacy' ? 'legacy' : 'auto';
const ERA_VERDICT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** A silent stdio backend is a 2025-era one; a silent HTTP backend is down. Either way, do not wait a minute. */
const ERA_PROBE_TIMEOUT_MS = 10_000;

interface EraVerdict { config: string; prior: PriorDiscovery; at: number }
const eraVerdicts = new Map<string, EraVerdict>();

const backendProtocol = (cfg: TransportConfig): BackendProtocol =>
  isSSEConfig(cfg) ? 'legacy' : cfg.protocol === 'legacy' || cfg.protocol === 'auto' ? cfg.protocol : DEFAULT_BACKEND_PROTOCOL;

/** The era a connected backend speaks ('legacy' | 'modern'), for logs and the admin API. */
export const backendEra = (c: Client): 'legacy' | 'modern' | undefined => c.getProtocolEra();

/**
 * Connect `client` to backend `name` over `transport`, reusing a cached era
 * verdict when there is a fresh one for this exact config, and caching the
 * outcome. Throws what connect() throws (the caller retries).
 */
async function connectWithEra(name: string, cfg: TransportConfig, client: Client, transport: Transport): Promise<void> {
  const key = JSON.stringify(cfg);
  const cached = eraVerdicts.get(name);
  const prior = cached && cached.config === key && Date.now() - cached.at < ERA_VERDICT_MAX_AGE_MS ? cached.prior : undefined;
  try {
    await client.connect(transport, prior ? { prior } : undefined);
  } catch (e) {
    if (prior) eraVerdicts.delete(name);
    throw e;
  }
  if (backendProtocol(cfg) === 'legacy') return;
  const era = client.getProtocolEra();
  const discover = client.getDiscoverResult();
  if (era === 'modern' && discover) eraVerdicts.set(name, { config: key, prior: { kind: 'modern', discover }, at: prior ? cached!.at : Date.now() });
  else if (era === 'legacy') eraVerdicts.set(name, { config: key, prior: { kind: 'legacy' }, at: prior ? cached!.at : Date.now() });
  if (!prior) logger.log(`Backend "${name}" speaks ${era === 'modern' ? `MCP ${client.getNegotiatedProtocolVersion()} (stateless)` : `the 2025-era protocol (${client.getNegotiatedProtocolVersion()})`}.`);
}

/**
 * A backend Client whose request(), ping() and callTool() fail the way the
 * gateway's call path expects (mcpErrors.backendError): numeric JSON-RPC
 * codes, the v1 timeout / connection-closed codes, never an SdkError.
 *
 * MRTR (2026-07-28 multi-round-trip: a backend answering `input_required`)
 * is not relayed yet: autoFulfill is off, so such an answer is an error the
 * caller sees (backendError), never dropped or fulfilled by the gateway itself.
 */
function newBackendClient(name: string, cfg: TransportConfig): Client {
  const protocol = backendProtocol(cfg);
  const client = new Client({ name, version: VERSION }, {
    // prompts/resources/tools are server capabilities; a client has none of them to declare.
    capabilities: {},
    versionNegotiation: protocol === 'auto' ? { mode: 'auto', probe: { timeoutMs: ERA_PROBE_TIMEOUT_MS } } : { mode: 'legacy' },
    inputRequired: { autoFulfill: false },
  });
  for (const m of ['request', 'ping', 'callTool'] as const) {
    const original = (client as any)[m].bind(client);
    (client as any)[m] = (...args: unknown[]) => original(...args).catch((e: unknown) => { throw backendError(e); });
  }
  return client;
}

const sleep = (time: number) => new Promise<void>(resolve => setTimeout(() => resolve(), time))
export interface ConnectedClient {
  client: Client;
  cleanup: () => Promise<void>;
  name: string;
  config: TransportConfig; // Added config
  transportType: 'sse' | 'stdio' | 'http'; // Added transportType
}

type TransportType = ConnectedClient['transportType'];

/** The auth header a backend's config asks for: Bearer wins over X-Api-Key; none when neither is set. */
export function authHeaders(cfg: { bearerToken?: string; apiKey?: string }): Record<string, string> | undefined {
  if (cfg.bearerToken) return { 'Authorization': `Bearer ${cfg.bearerToken}` };
  if (cfg.apiKey) return { 'X-Api-Key': cfg.apiKey };
  return undefined;
}

/** The environment a stdio backend runs with: the gateway's own, overlaid by the config's, minus undefined values. */
export function stdioEnv(configEnv: Record<string, string | undefined> | undefined, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const mergedEnv: Record<string, string | undefined> = { ...baseEnv, ...configEnv };
  const filteredEnv: Record<string, string> = {};
  for (const key in mergedEnv) {
    if (Object.prototype.hasOwnProperty.call(mergedEnv, key) && mergedEnv[key] !== undefined) {
      filteredEnv[key] = mergedEnv[key] as string;
    }
  }
  return filteredEnv;
}

/** SSE options: the auth header on POSTs (requestInit) and on the event stream's GET (eventSourceInit.fetch). */
export function sseTransportOptions(headers: Record<string, string> | undefined): SSEClientTransportOptions {
  const transportOptions: SSEClientTransportOptions = {};
  if (headers) {
    transportOptions.requestInit = { headers };
    transportOptions.eventSourceInit = {
      fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        const originalHeaders = new Headers(init?.headers || {});
        for (const key in headers) originalHeaders.set(key, headers[key]);
        return fetch(input, { ...init, headers: originalHeaders });
      },
    } as any;
  }
  return transportOptions;
}

/** Streamable HTTP options: the auth header on every request (requestInit). */
export function httpTransportOptions(headers: Record<string, string> | undefined): StreamableHTTPClientTransportOptions {
  const transportOptions: StreamableHTTPClientTransportOptions = {};
  if (headers) transportOptions.requestInit = { headers };
  return transportOptions;
}

/**
 * Build the transport for backend `name` (not started). The one place a
 * backend's transport is made, for the first connect and for reconnects.
 * `reconnect` only adds " (reconnect)" to the debug lines. Throws for a
 * config of no known transport type.
 */
export function createTransport(name: string, cfg: TransportConfig, reconnect = false): { transport: Transport; transportType: TransportType } {
  const tag = reconnect ? ' (reconnect)' : '';
  if (isSSEConfig(cfg)) {
    const headers = authHeaders(cfg);
    if (headers) logger.debug(`  Using ${cfg.bearerToken ? 'Bearer Token' : 'X-Api-Key'} for SSE connection to ${name}${tag}`);
    return { transport: new SSEClientTransport(new URL(cfg.url), sseTransportOptions(headers)), transportType: 'sse' };
  }
  if (isStdioConfig(cfg)) {
    // The bundled ssh-mcp gets the gateway's PATCHBAY_SSH_* vars; they win over cfg.env.
    const bundled = isBundledSshMcp(cfg);
    if (!bundled) warnIfMissedBundled(name, cfg);
    const env = bundled ? withGatewayEnv(stdioEnv(cfg.env), bundledEnv(name, cfg)) : stdioEnv(cfg.env);
    const transport = new StdioClientTransport({ command: cfg.command, args: cfg.args, env });
    logger.debug(`  Configured Stdio transport for ${name}${tag}`);
    return { transport, transportType: 'stdio' };
  }
  if (isHttpConfig(cfg)) {
    const headers = authHeaders(cfg);
    if (headers) logger.debug(`  Using ${cfg.bearerToken ? 'Bearer Token' : 'X-Api-Key'} for StreamableHTTP connection to ${name}${tag}`);
    // StreamableHTTPClientTransport handles the session ID itself.
    return { transport: new StreamableHTTPClientTransport(new URL(cfg.url), httpTransportOptions(headers)), transportType: 'http' };
  }
  throw new Error(`Invalid or unknown transport type in configuration for server: ${name}`);
}

/** A backend's transport and client, made but not yet connected. */
interface BackendAttempt { client: Client; transport: Transport; transportType: TransportType }

/** One connect attempt: negotiate the era and connect. Throws what connect() throws; closing on failure is the caller's call. */
async function connectBackend(name: string, cfg: TransportConfig, a: BackendAttempt): Promise<Omit<ConnectedClient, 'name'>> {
  await connectWithEra(name, cfg, a.client, a.transport);
  return { client: a.client, config: cfg, transportType: a.transportType, cleanup: async () => { await a.transport.close(); } };
}

const createClient = (name: string, transportConfig: TransportConfig): BackendAttempt | undefined => {
  try {
    const { transport, transportType } = createTransport(name, transportConfig);
    return { client: newBackendClient('patchbay-gateway', transportConfig), transport, transportType };
  } catch (error) {
    let transportType = 'unknown';
    if (isSSEConfig(transportConfig)) transportType = 'sse';
    else if (isStdioConfig(transportConfig)) transportType = 'stdio';
    else if (isHttpConfig(transportConfig)) transportType = 'http';
    logger.error(`Failed to create transport ${transportType} to ${name}:`, error);
    logger.warn(`Transport or transportType for ${name} not available.`);
    return undefined;
  }
}

/**
 * Connect each server (3 tries). Servers that could not be connected are left
 * out of the result; `failures`, when given, gets each one's last error.
 */
export const createClients = async (mcpServers: Record<string, TransportConfig>, failures?: Map<string, string>): Promise<ConnectedClient[]> => {
  const clients: ConnectedClient[] = [];

  for (const [name, transportConfig] of Object.entries(mcpServers)) {
    logger.log(`Connecting to server: ${name}`); // Changed to log

    const waitFor = 2500;
    const retries = 3;
    let count = 0
    let retry = true

    while (retry) {

      const attempt = createClient(name, transportConfig);
      if (!attempt) {
        logger.warn(`Skipping client ${name} due to failed client/transport creation.`);
        failures?.set(name, 'could not create the transport');
        break;
      }
      const { client } = attempt;

      try {
        const connected = await connectBackend(name, transportConfig, attempt);
        logger.log(`Connected to server: ${name}`);
        clients.push({ name, ...connected });

        failures?.delete(name);
        break

      } catch (error: any) {
        logger.error(`Failed to connect to ${name}: ${error.message}`); // Log error message
        failures?.set(name, error?.message || String(error));
        count++;
        retry = (count < retries);
        if (retry) {
          try {
            await client.close();
          } catch { }
          logger.log(`Retry connection to ${name} in ${waitFor}ms (${count}/${retries})`); // Changed to log
          await sleep(waitFor);
        }
      }

    }

  }

  return clients;
};

// No longer using ReconnectedClientResult, returning full ConnectedClient-like structure
// but as a direct object, which refreshBackendConnection will use to create a full ConnectedClient.

export async function reconnectSingleClient(
  name: string,
  transportConfig: TransportConfig,
  existingCleanup?: () => Promise<void>
): Promise<Omit<ConnectedClient, 'name'>> { // Returns the parts needed to reconstruct a ConnectedClient
  logger.log(`Attempting to reconnect client: ${name}`); // Changed to log

  if (existingCleanup) {
    try {
      await existingCleanup();
      logger.log(`Existing client ${name} cleaned up before reconnecting.`); // Changed to log
    } catch (e: any) {
      logger.warn(`Error during cleanup of existing client ${name} before reconnect: ${e.message}`); // Changed to warn
    }
  }

  let attempt: BackendAttempt;
  try {
    const { transport, transportType } = createTransport(name, transportConfig, true);
    attempt = { client: newBackendClient('patchbay-gateway-reconnect', transportConfig), transport, transportType };
  } catch (error: any) {
    logger.error(`Failed to create transport for ${name} during reconnect: ${error.message}`);
    throw error;
  }

  try {
    const connected = await connectBackend(name, transportConfig, attempt);
    logger.log(`Successfully reconnected to server: ${name}`);
    return connected;
  } catch (error: any) {
    logger.error(`Failed to connect to ${name} during reconnect attempt: ${error.message}`);
    try {
      await attempt.transport.close();
    } catch (closeError: any) {
      logger.warn(`Failed to close transport for ${name} after reconnect failure: ${closeError.message}`);
    }
    throw error;
  }
}
