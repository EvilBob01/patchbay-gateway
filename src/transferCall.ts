// sftp-upload-file and sftp-download-file on the bundled ssh-mcp: the gateway
// puts the caller's own transfer folder in front of `localPath`, checks there is
// room, and takes the folder's name out of what the client gets back.
import type { CallerIdentity } from './identity.js';
import { gatewayError } from './mcpErrors.js';
import { GATEWAY_PREFIX } from './lazy.js';
import {
  reserveRoom, MAX_FILE_BYTES, prepareTransferPath, resolveTransferName, transferRoot,
  TransferPathError, TransferRoomError,
} from './transferFolder.js';

export const TRANSFER_TOOLS: ReadonlySet<string> = new Set(['sftp-upload-file', 'sftp-download-file']);

/** The link tool's name with the configured separator. */
export const transferLinkToolName = (separator: string) => `${GATEWAY_PREFIX}${separator}transfer_link`;

/** The refusal for a localPath that is not a file in the caller's folder. */
export const notInFolderMessage = (separator: string) =>
  `"localPath" is a file name in your transfer folder on the gateway, not a path on your own computer. ` +
  `To send a file from your computer, get a link with ${transferLinkToolName(separator)}, upload the file to it, ` +
  `then call this tool with the same name.`;

/**
 * The arguments to forward, with `localPath` as `<caller folder>/<name>`, and
 * the folder's name (to take out of the result). Throws an InvalidParams error
 * the client sees. Downloads need room for a file of the largest size.
 */
export async function transferCallArgs(identity: CallerIdentity, tool: string, args: unknown, separator: string)
  : Promise<{ args: Record<string, unknown>; folder: string; release: () => void }> {
  const given = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  try {
    const { relative, absolute } = resolveTransferName(identity, given.localPath);
    await prepareTransferPath(identity, absolute);
    // A download holds room for a file of the largest size until the call is over.
    const release = await reserveRoom(identity, tool === 'sftp-download-file' ? MAX_FILE_BYTES : 0);
    return { args: { ...given, localPath: relative }, folder: relative.slice(0, relative.indexOf('/')), release };
  } catch (err) {
    if (err instanceof TransferPathError) throw gatewayError(-32602, `${notInFolderMessage(separator)} (${err.message})`);
    if (err instanceof TransferRoomError) throw gatewayError(-32602, err.message);
    throw err;
  }
}

/** Whether this call is one the gateway rewrites. */
export function isTransferCall(bundled: boolean, tool: string): boolean {
  return bundled && TRANSFER_TOOLS.has(tool) && transferRoot() !== null;
}

/** `text` without the caller's folder name in front of a file name. */
export function withoutFolder(text: string, folder: string): string {
  return text.split(`${folder}/`).join('').split(folder).join('.');
}

/** A tool result (or error) with the folder's name taken out of every text in it. */
export function scrubTransferResult<T>(result: T, folder: string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return withoutFolder(v, folder);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(result) as T;
}
