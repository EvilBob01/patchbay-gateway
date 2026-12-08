// resources/*, resources/templates/list and prompts/* for one protocol
// server instance (buildServerInstance, mcp-proxy.ts): policy-filtered lists
// from the registries (backends.ts), reads and gets forwarded to the backend
// the caller is routed to, every request audited.
import { Server, ResourceTemplateType } from "@modelcontextprotocol/server";
import { gatewayError, stripMcpPrefix } from './mcpErrors.js';
import { logger } from './logger.js';
import { recordAccess, type AccessMethod } from './audit.js';
import { BACKEND_UNAVAILABLE_CODE } from './backendHealth.js';
import type { CallerIdentity } from './identity.js';
import { currentPolicy, type AuthzDecision } from './policy.js';
import { resourceRegistry, promptRegistry, pickAllowed, isMethodNotFound, listAllPages, liveClients, backendUnavailableError,
  type Listed, type Registry } from './backends.js';
import { asGatewayResult, type InstanceContext, type ProtocolEra } from './instanceContext.js';

export function registerResourcesAndPrompts(server: Server, inst: InstanceContext): void {
  const { era, identityOf, sessionOf } = inst;
  // --- Resources, resource templates and prompts ---------------------------
  //
  // Authorized per backend (policy.decideBackend: whole-backend allow/deny rules
  // from tool_policy.json), on every request, and audited (recordAccess). A
  // backend the caller may not use contributes nothing to a list, and reading
  // or getting from it answers exactly like a URI or prompt that does not exist
  // (-32602), so the error cannot be used to probe what is hidden. The audit
  // line still records the deny.

  /** Who is asking, and a per-request memo of which backends they may use. */
  const accessFor = async (extra: any) => {
    const identity = identityOf(extra);
    const sessionId = sessionOf(extra);
    const policy = await currentPolicy();
    const decisions = new Map<string, AuthzDecision>();
    const decide = (backend: string): AuthzDecision => {
      let d = decisions.get(backend);
      if (!d) { d = policy.decideBackend({ identity, backend, sessionId }); decisions.set(backend, d); }
      return d;
    };
    return { identity, sessionId, era, decide, allowed: (backend: string) => decide(backend).allowed };
  };

  /** Backends with an entry in `reg` that this caller may not use, sorted. */
  const hiddenBackendsOf = <T,>(reg: Registry<T>, allowed: (b: string) => boolean): string[] => {
    const names = new Set<string>();
    for (const byBackend of reg.values()) for (const b of byBackend.keys()) names.add(b);
    return [...names].filter(b => !allowed(b)).sort();
  };

  /** The policy-filtered view of one registry, ordered by key for stable output. */
  const visibleEntries = <T,>(reg: Registry<T>, allowed: (b: string) => boolean) => {
    const out: T[] = [];
    let hidden = 0;
    for (const key of [...reg.keys()].sort()) {
      const pick = pickAllowed(reg.get(key), allowed);
      if (pick) out.push(pick.item); else hidden++;
    }
    return { out, hidden };
  };

  const listAudit = (method: AccessMethod, a: { identity: CallerIdentity; sessionId?: string; era: ProtocolEra }, t0: number,
      returned: number, hidden: number, hiddenBackends: string[]) => {
    recordAccess({ method, identity: a.identity, sessionId: a.sessionId, era: a.era, ok: true, durationMs: Date.now() - t0, returned, hidden, hiddenBackends });
    if (hiddenBackends.length) {
      logger.log(`${method}: ${hidden} entr${hidden === 1 ? 'y' : 'ies'} from ${hiddenBackends.join(', ')} hidden by tool policy for ${a.identity.kind}:${a.identity.username}.`);
    }
  };

  /**
   * Resolve a resources/read or prompts/get target to the backend the caller is
   * routed to, or throw -32602 (unknown and denied answer the same). Audits the
   * refusal itself; the caller audits the forwarded outcome.
   */
  const resolveTarget = <T,>(reg: Registry<T>, method: AccessMethod, kind: string, key: string,
      a: Awaited<ReturnType<typeof accessFor>>, t0: number, args?: unknown): { entry: Listed<T>; authz: AuthzDecision } => {
    const byBackend = reg.get(key);
    const entry = pickAllowed(byBackend, a.allowed);
    if (entry) return { entry, authz: a.decide(entry.client.name) };
    const message = `Unknown ${kind}: ${key}`;
    // Denied: name the first backend that has it, and the rule that hid it.
    const first = byBackend ? [...byBackend.keys()].sort()[0] : undefined;
    const authz = first !== undefined ? a.decide(first) : undefined;
    if (authz) logger.warn(`Denied ${method} '${key}' (${first}) for ${a.identity.kind}:${a.identity.username} -- ${authz.rule}: ${authz.reason}`);
    recordAccess({ method, identity: a.identity, sessionId: a.sessionId, era: a.era, target: key, backend: first, ok: false, durationMs: Date.now() - t0,
      errorCode: -32602, errorMessage: message, ...(authz ? { authz } : {}), arguments: args });
    throw gatewayError(-32602, message);
  };

  /** Forward a read/get to its backend, auditing the outcome either way. */
  const forwardAccess = async <R,>(method: AccessMethod, kind: string, key: string, entry: Listed<unknown>, authz: AuthzDecision,
      a: Awaited<ReturnType<typeof accessFor>>, t0: number, send: () => Promise<R>, args?: unknown): Promise<R> => {
    const backend = entry.client.name;
    const base = { method, identity: a.identity, sessionId: a.sessionId, era: a.era, target: key, backend, authz, arguments: args };
    try {
      const down = backendUnavailableError(backend);
      if (down) throw down;
      const result = asGatewayResult(await send());
      recordAccess({ ...base, ok: true, durationMs: Date.now() - t0 });
      return result;
    } catch (error: any) {
      const code = typeof error?.code === 'number' ? error.code : -32603;
      const message = error?.code === BACKEND_UNAVAILABLE_CODE
        ? error.message
        : `Error ${method === 'prompts/get' ? 'getting' : 'reading'} ${kind} '${key}' from backend server '${backend}': ${stripMcpPrefix(error?.message || 'An unknown error occurred')}`;
      recordAccess({ ...base, ok: false, durationMs: Date.now() - t0, errorCode: code, errorMessage: message });
      if (error?.code === BACKEND_UNAVAILABLE_CODE) throw error;
      logger.error(message);
      throw gatewayError(code, message, error?.data);
    }
  };

  server.setRequestHandler('prompts/list', async (_request, ctx) => {
    const t0 = Date.now();
    const a = await accessFor(ctx);
    const { out, hidden } = visibleEntries(promptRegistry, a.allowed);
    listAudit('prompts/list', a, t0, out.length, hidden, hiddenBackendsOf(promptRegistry, a.allowed));
    // The backend's own entry: title, description, arguments, icons and _meta
    // pass through. Every page was fetched at load time, so there is no cursor.
    return { prompts: out };
  });

  server.setRequestHandler('prompts/get', async (request, ctx) => {
    const t0 = Date.now();
    const { name } = request.params;
    const args = request.params.arguments || {};
    const a = await accessFor(ctx);
    const { entry, authz } = resolveTarget(promptRegistry, 'prompts/get', 'prompt', name, a, t0, args);
    return forwardAccess('prompts/get', 'prompt', name, entry, authz, a, t0, () => entry.client.client.request(
      { method: 'prompts/get' as const, params: { name, arguments: args, ...(request.params._meta ? { _meta: request.params._meta } : {}) } }
    ), args);
  });

  server.setRequestHandler('resources/list', async (_request, ctx) => {
    const t0 = Date.now();
    const a = await accessFor(ctx);
    const { out, hidden } = visibleEntries(resourceRegistry, a.allowed);
    listAudit('resources/list', a, t0, out.length, hidden, hiddenBackendsOf(resourceRegistry, a.allowed));
    // The backend's own entry: name, title, description, mimeType, size,
    // annotations and _meta pass through. All pages were fetched at load time.
    return { resources: out };
  });

  server.setRequestHandler('resources/read', async (request, ctx) => {
    const t0 = Date.now();
    const { uri } = request.params;
    const a = await accessFor(ctx);
    const { entry, authz } = resolveTarget(resourceRegistry, 'resources/read', 'resource', uri, a, t0);
    return forwardAccess('resources/read', 'resource', uri, entry, authz, a, t0, () => entry.client.client.request(
      { method: 'resources/read', params: { uri, ...(request.params._meta ? { _meta: request.params._meta } : {}) } }
    ));
  });

  server.setRequestHandler('resources/templates/list', async (request, ctx) => {
    const t0 = Date.now();
    const a = await accessFor(ctx);
    const allTemplates: ResourceTemplateType[] = [];
    const hiddenBackends: string[] = [];

    // Fetched live, every page from every backend the caller may use; a backend
    // they may not use is not asked at all. The client's cursor is not
    // forwarded: it would be the gateway's (there is none, the answer is always
    // one page), not any one backend's.
    for (const connectedClient of liveClients()) {
      if (!a.allowed(connectedClient.name)) { hiddenBackends.push(connectedClient.name); continue; }
      try {
        const templates = await listAllPages<ResourceTemplateType>(connectedClient, 'resources/templates/list',
          'resourceTemplates', request.params?._meta);
        allTemplates.push(...templates.map((template: ResourceTemplateType) => ({
          ...template,
          name: `[${connectedClient.name}] ${template.name || ''}`,
          description: template.description ? `[${connectedClient.name}] ${template.description}` : undefined,
        })));
      } catch (error: any) {
        if (isMethodNotFound(error)) {
          logger.warn(`Warning: Method 'resources/templates/list' not found on server ${connectedClient.name}. Proceeding without templates from this source.`);
        } else {
          // Log and carry on with the other backends; if all fail, the list is empty.
          logger.error(`Error fetching resource templates from backend server '${connectedClient.name}': ${error?.message || 'An unknown error occurred'}`);
        }
      }
    }

    // `hidden` counts backends here: their templates were never fetched.
    listAudit('resources/templates/list', a, t0, allTemplates.length, hiddenBackends.length, hiddenBackends.sort());
    return { resourceTemplates: allTemplates };
  });
}
