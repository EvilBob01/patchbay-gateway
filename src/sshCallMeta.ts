// Per-call settings the gateway passes to the bundled ssh-mcp in the request's
// _meta, under one key that only the gateway may set. The client's own value
// under that key is always removed, whatever the backend: a client must never
// be able to grant itself a setting by sending the key itself.
//
// The bundled ssh-mcp reads the key only when it runs under the gateway
// (PATCHBAY_SSH_HOST set; backends/ssh-mcp/src/patchbay/call-meta.ts).

/** The _meta key, in the reverse-DNS form MCP reserves for implementations. */
export const SSH_CALL_META_KEY = 'io.patchbay/ssh';

/** The `ssh` section of tool_policy.json, compiled (policy.ts). */
export interface SshSettings {
  /** run-command, destructive-command and privileged-command may hold several lines. */
  multiLineCommands: boolean;
}

export const DEFAULT_SSH_SETTINGS: SshSettings = Object.freeze({ multiLineCommands: false });

/** Validate the `ssh` section of tool_policy.json. Throws a readable message. */
export function compileSshSettings(raw: unknown): SshSettings {
  if (raw === undefined) return DEFAULT_SSH_SETTINGS;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('ssh: must be an object');
  for (const k of Object.keys(raw)) {
    if (k !== 'multiLineCommands') throw new Error(`ssh: unknown key "${k}"`);
  }
  const v = (raw as { multiLineCommands?: unknown }).multiLineCommands;
  if (v !== undefined && typeof v !== 'boolean') throw new Error('ssh.multiLineCommands: must be true or false');
  return Object.freeze({ multiLineCommands: v === true });
}

/**
 * The _meta to send to a backend: the client's, without any value of its own
 * under SSH_CALL_META_KEY, plus the gateway's settings when the backend is the
 * bundled ssh-mcp and a setting is on. The entry holds only the settings that
 * are on: `multiLine` from the `ssh` section, `rulesOff` when the caller's SSH
 * rules are off (`people`, people.ts).
 */
export function sshCallMeta(clientMeta: Record<string, unknown>, bundled: boolean, ssh: SshSettings, rulesOff = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(clientMeta)) if (k !== SSH_CALL_META_KEY) out[k] = v;
  if (!bundled) return out;
  const entry: { multiLine?: true; rulesOff?: true } = {};
  if (ssh.multiLineCommands) entry.multiLine = true;
  if (rulesOff) entry.rulesOff = true;
  if (Object.keys(entry).length) out[SSH_CALL_META_KEY] = entry;
  return out;
}
