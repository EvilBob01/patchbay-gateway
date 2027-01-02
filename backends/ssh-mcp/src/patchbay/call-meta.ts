import type { ServerContext } from '@modelcontextprotocol/server';

// Patchbay: per-call settings from the gateway, in the request's _meta under one key.
// The gateway removes any value a client sends under this key and sets its own
// (src/sshCallMeta.ts in the gateway). It is honoured only when this server runs
// under the gateway, which sets PATCHBAY_SSH_HOST; without it ssh-mcp is upstream's.

export const SSH_CALL_META_KEY = 'io.patchbay/ssh';

/** The gateway allowed several lines for this call's command. */
export function multiLineAllowed(ctx: ServerContext | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.PATCHBAY_SSH_HOST) return false;
  const meta = (ctx?.mcpReq as { _meta?: Record<string, unknown> } | undefined)?._meta;
  const entry = meta?.[SSH_CALL_META_KEY];
  return typeof entry === 'object' && entry !== null && (entry as { multiLine?: unknown }).multiLine === true;
}

/**
 * The gateway turned the SSH rules off for this call: the person who made it is exempt
 * (`people` in the gateway's tool_policy.json). Only `rulesOff: true` counts. Lifts the
 * built-in and custom rules only (withoutRules in rule-set.ts), for this call only.
 */
export function sshRulesOff(ctx: ServerContext | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.PATCHBAY_SSH_HOST) return false;
  const meta = (ctx?.mcpReq as { _meta?: Record<string, unknown> } | undefined)?._meta;
  const entry = meta?.[SSH_CALL_META_KEY];
  return typeof entry === 'object' && entry !== null && (entry as { rulesOff?: unknown }).rulesOff === true;
}
