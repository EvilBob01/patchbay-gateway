// One-time links between a person's computer and their transfer folder
// (transferFolder.ts), and the gateway tool that makes them:
//
//   patchbay<sep>transfer_link  { direction: 'upload' | 'download', name }
//
// A link works once, for one named file, for one caller, for 10 minutes. The
// token is 32 random bytes; only its SHA-256 is kept, in memory. PUT
// /transfer/<token> stores the body as the file (through a .part file, renamed
// when complete); GET /transfer/<token> sends the file. A used, expired or
// unknown token, or the wrong method, all get the same 404. The token is never
// logged: not by the routes, not in the audit log, not with the tool result.
//
// The tool exists only where it can work: a transfer folder, a bundled ssh-mcp
// backend, and a call that came over HTTP (the link's base URL is
// PATCHBAY_PUBLIC_URL, else the address the client used). It follows the tool
// policy as `patchbay/transfer_link`, and is a write tool.
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import { createHash, randomBytes } from 'crypto';
import type { Request, Response, Express } from 'express';
import { constants as fsConstants } from 'fs';
import { lstat, open, rename, unlink } from 'fs/promises';
import path from 'path';
import { pipeline } from 'stream/promises';
import { recordTransfer } from './audit.js';
import { currentActiveServersConfig, currentSeparator } from './backends.js';
import { liftBodyDeadline } from './bodyDeadline.js';
import { isBundledSshMcp } from './bundledSshMcp.js';
import { installerBaseUrl } from './clientInstaller.js';
import type { CallerIdentity } from './identity.js';
import { GATEWAY_PREFIX, gatewayToolName } from './lazy.js';
import { logger } from './logger.js';
import { gatewayError } from './mcpErrors.js';
import { AUTHZ_DENIED_CODE, currentPolicy, type CompiledPolicy } from './policy.js';
import { RATE_LIMIT_ENABLED, httpLimiter } from './ratelimit.js';
import type { ToolCallAuditCtx } from './toolCall.js';
import { notFound as unknownTool } from './toolLookup.js';
import {
  reserveRoom, callerFolder, MAX_FILE_BYTES, prepareTransferPath, resolveTransferName, transferRoot,
  TransferPathError, TransferRoomError,
} from './transferFolder.js';

/** How long a link works. */
export const LINK_TTL_MS = 10 * 60 * 1000;
/** An upload that sends nothing for this long is cut off. */
const UPLOAD_IDLE_MS = 60 * 1000;
let uploadIdleMs = UPLOAD_IDLE_MS;
const ACTION = 'transfer_link';

export type TransferDirection = 'upload' | 'download';

/** Where a request came from, for the link's base URL (installerBaseUrl). */
export interface RequestOrigin {
  host?: string;
  forwardedProto?: string | string[];
  encrypted?: boolean;
}

/** The origin of an HTTP request, as installerBaseUrl reads it. */
export function originFromRequest(req: any): RequestOrigin {
  return {
    host: req?.headers?.host,
    forwardedProto: req?.headers?.['x-forwarded-proto'],
    encrypted: Boolean(req?.socket?.encrypted),
  };
}

interface Link {
  identity: CallerIdentity;
  direction: TransferDirection;
  /** The caller's name for the file. */
  name: string;
  absolute: string;
  expiresAt: number;
}

/** sha256(token) -> link. Only the hash is kept. */
const links = new Map<string, Link>();

const hashToken = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

function dropExpired(now: number): void {
  for (const [k, l] of links) if (l.expiresAt <= now) links.delete(k);
}

/** Forget the links of an account that was deleted. */
export function dropLinksOf(identity: CallerIdentity): void {
  const folder = callerFolder(identity);
  for (const [k, l] of links) if (callerFolder(l.identity) === folder) links.delete(k);
}

/** Tests only: forget every link. */
export function clearLinksForTests(): void {
  links.clear();
}

/**
 * A link for one file of this caller. Throws TransferPathError for a bad name,
 * or for a download of a file that is not there.
 */
export async function createLink(identity: CallerIdentity, direction: TransferDirection, name: string, baseUrl: string,
    now: number = Date.now()): Promise<{ url: string; expiresAt: string }> {
  const { absolute } = resolveTransferName(identity, name);
  if (direction === 'download') {
    let info;
    try { info = await lstat(absolute); } catch { info = undefined; }
    if (!info || !info.isFile()) throw new TransferPathError(`There is no file "${name}" in your transfer folder.`);
  }
  dropExpired(now);
  const token = randomBytes(32).toString('base64url');
  const expiresAt = now + LINK_TTL_MS;
  links.set(hashToken(token), { identity, direction, name, absolute, expiresAt });
  return { url: `${baseUrl.replace(/\/+$/, '')}/transfer/${token}`, expiresAt: new Date(expiresAt).toISOString() };
}

// --- the routes --------------------------------------------------------------

const NOT_FOUND = { error: 'This transfer link does not exist, was used already, or has expired.' };

function notFound(res: Response): void {
  res.status(404).set('Cache-Control', 'no-store').json(NOT_FOUND);
}

let maxFileBytes = MAX_FILE_BYTES;
/** Tests only: a smaller file limit for uploads (null: back to MAX_FILE_BYTES). */
export function setMaxFileBytesForTests(n: number | null): void {
  maxFileBytes = n ?? MAX_FILE_BYTES;
}

let clock: () => number = () => Date.now();
/** Tests only: a fake clock for expiry. */
export function setClockForTests(fn: (() => number) | null): void {
  clock = fn ?? (() => Date.now());
}

/** For tests: how long an upload may send nothing; null puts back the default. */
export function setUploadIdleForTests(ms: number | null): void {
  uploadIdleMs = ms ?? UPLOAD_IDLE_MS;
}

/**
 * Take the link for this request: found, not expired, the right method. Removed
 * at once, before anything is awaited, so a second request finds nothing.
 */
function claim(token: string, method: string): Link | undefined {
  const key = hashToken(token);
  const link = links.get(key);
  if (!link) return undefined;
  if (link.expiresAt <= clock()) { links.delete(key); return undefined; }
  const wanted = link.direction === 'upload' ? 'PUT' : 'GET';
  if (method !== wanted) return undefined;
  links.delete(key);
  return link;
}

/** PUT|GET /transfer/:token. Mounted before the MCP routes, without a body parser. */
export function registerTransferRoutes(app: Express): void {
  // Not '/transfer/:token': Express answers a malformed %-code in a parameter with an error page of its own.
  app.use('/transfer', (req: Request, res: Response) => {
    if (RATE_LIMIT_ENABLED) {
      const decision = httpLimiter.take(`transfer@${req.ip || req.socket.remoteAddress || 'none'}`);
      if (!decision.allowed) {
        res.status(429).set('Retry-After', String(Math.ceil(decision.retryAfterMs / 1000))).set('Cache-Control', 'no-store')
          .json({ error: 'Too many requests; try again shortly.' });
        return;
      }
    }
    const link = claim(req.path.slice(1), req.method);
    if (!link) { notFound(res); req.resume(); return; }
    const run = link.direction === 'upload' ? receive(link, req, res) : send(link, res);
    run.catch((err) => {
      logger.warn(`Transfer ${link.direction} failed for ${link.identity.kind}:${link.identity.username}: ${err?.message ?? err}`);
      if (!res.headersSent) res.status(500).set('Cache-Control', 'no-store').json({ error: 'The transfer failed.' });
      else res.destroy();
    });
  });
}

class TooLargeError extends Error {}

async function receive(link: Link, req: Request, res: Response): Promise<void> {
  const record = (ok: boolean, bytes?: number, reason?: string) =>
    recordTransfer({ identity: link.identity, direction: 'upload', name: link.name, bytes, ok, reason });
  const declared = req.headers['content-length'] !== undefined ? Number(req.headers['content-length']) : undefined;
  const tooLarge = () => {
    res.status(413).set('Cache-Control', 'no-store').set('Connection', 'close')
      .json({ error: `The file is larger than ${maxFileBytes} bytes.` });
  };
  if (declared !== undefined && declared > maxFileBytes) {
    record(false, declared, 'too-large');
    tooLarge();
    req.resume();
    return;
  }
  // A sender that stops sending is cut off; a slow one is not. Set before the first
  // await, so a sender that stalls while the folder is checked is cut off too.
  req.setTimeout(uploadIdleMs, () => req.destroy());
  // A large file over a slow line may take longer than other requests (bodyDeadline.ts).
  const restoreDeadline = liftBodyDeadline(req);
  try {
    // Room for the whole upload is held until it is over: the declared size, else the largest.
    const holding = declared ?? maxFileBytes;
    let release: () => void;
    try {
      await prepareTransferPath(link.identity, link.absolute);
      release = await reserveRoom(link.identity, holding);
    } catch (err) {
      if (!(err instanceof TransferPathError || err instanceof TransferRoomError)) throw err;
      record(false, declared, err instanceof TransferRoomError ? 'no-room' : 'bad-path');
      res.status(err instanceof TransferRoomError ? 507 : 400).set('Cache-Control', 'no-store').json({ error: err.message });
      req.resume();
      return;
    }
    try {
      await receiveInto(link, req, res, holding, record, tooLarge);
    } finally {
      release();
    }
  } finally {
    req.setTimeout(0);
    restoreDeadline();
  }
}

async function receiveInto(
  link: Link, req: Request, res: Response, holding: number,
  record: (ok: boolean, bytes?: number, reason?: string) => void, tooLarge: () => void,
): Promise<void> {
  const part = `${link.absolute}.${randomBytes(6).toString('hex')}.part`;
  let bytes = 0;
  try {
    const handle = await open(part, 'wx', 0o600);
    try {
      // The iterator reads the stream's state, so it also throws for a sender that hung
      // up while the folder was being checked, before any listener could have heard it.
      // destroyOnReturn: false keeps the connection, to answer 413 on it.
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        if (bytes > holding) throw new TooLargeError();
        await handle.writeFile(chunk);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(part, link.absolute);
  } catch (err) {
    await unlink(part).catch(() => {});
    if (err instanceof TooLargeError) {
      record(false, bytes, 'too-large');
      tooLarge();
      return;
    }
    if (req.complete || !req.destroyed) {
      // The sender is still there: the trouble is on this side (disk full, no permission).
      record(false, bytes, 'write-failed');
      res.set('Connection', 'close');
      throw err;
    }
    record(false, bytes, 'broken-off');
    if (!res.headersSent && !res.destroyed) {
      res.status(400).set('Cache-Control', 'no-store').set('Connection', 'close').json({ error: 'The upload was broken off.' });
    }
    return;
  }
  record(true, bytes);
  res.status(201).set('Cache-Control', 'no-store').json({ ok: true, name: link.name, bytes });
}

async function send(link: Link, res: Response): Promise<void> {
  const missing = () => {
    recordTransfer({ identity: link.identity, direction: 'download', name: link.name, ok: false, reason: 'missing' });
    notFound(res);
  };
  let info;
  try { info = await lstat(link.absolute); } catch { info = undefined; }
  if (!info || !info.isFile()) { missing(); return; }
  // O_NOFOLLOW: a link put in the file's place after the lstat is not followed.
  let fh;
  try { fh = await open(link.absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)); } catch { missing(); return; }
  let size: number;
  try {
    const st = await fh.stat();
    if (!st.isFile()) { await fh.close(); missing(); return; }
    size = st.size;
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
  const ascii = path.basename(link.name).replace(/[^\x20-\x7e]|["\\]/g, '_');
  res.status(200).set({
    'Cache-Control': 'no-store',
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(size),
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(path.basename(link.name))}`,
    'X-Content-Type-Options': 'nosniff',
  });
  // pipeline also ends, and closes the file, when the receiver is gone already.
  const ok = await pipeline(fh.createReadStream(), res).then(() => true, () => false);
  recordTransfer({ identity: link.identity, direction: 'download', name: link.name, bytes: size, ok });
}

// --- the tool ----------------------------------------------------------------

export const transferLinkToolName = (separator: string) => `${GATEWAY_PREFIX}${separator}${ACTION}`;

/** The tool's definition. Static: it does not depend on the caller or the folder. */
export function renderTransferLinkTool(separator: string): Tool {
  return {
    name: transferLinkToolName(separator),
    description: 'Get a one-time link to move a file between the computer you run commands on and your transfer folder on the gateway. '
      + 'Upload: run the returned command on that computer, then call sftp-upload-file with the same name as localPath. '
      + 'Download: first call sftp-download-file with the name as localPath, then get a download link and run its command. '
      + 'A link works once, for 10 minutes. Needs an AI app that can run commands on your computer.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['upload', 'download'], description: 'upload: computer to gateway. download: gateway to computer.' },
        name: { type: 'string', description: 'The file name in your transfer folder, such as build.tar.gz or logs/app.log.' },
      },
      required: ['direction', 'name'],
      additionalProperties: false,
    },
    annotations: { title: 'Transfer link', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  };
}

/** The base URL for this request, or null (stdio, or a host the gateway can't vouch for). */
export function linkBaseUrl(origin: RequestOrigin | undefined): string | null {
  if (!origin) return null;
  const base = installerBaseUrl({ publicUrl: process.env.PATCHBAY_PUBLIC_URL, ...origin });
  return base.ok ? base.url : null;
}

/** Whether the tool exists for this request: a folder, a bundled backend, an HTTP call, a named caller. */
function available(identity: CallerIdentity, origin: RequestOrigin | undefined): boolean {
  return transferRoot() !== null
    && Object.values(currentActiveServersConfig).some(isBundledSshMcp)
    && origin !== undefined
    && callerFolder(identity) !== null;
}

const allowed = (policy: CompiledPolicy, identity: CallerIdentity) =>
  policy.decide({ identity, backend: GATEWAY_PREFIX, tool: ACTION });

/** Whether `name` is this tool (directly, or `patchbay/transfer_link` through call_read / call_write). */
export function isTransferLinkName(name: string): boolean {
  return name === transferLinkToolName(currentSeparator) || name === `${GATEWAY_PREFIX}/${ACTION}`;
}

/** The tool for this caller's tools/list, or none. */
export function visibleTransferLinkTool(policy: CompiledPolicy, identity: CallerIdentity, origin: RequestOrigin | undefined): Tool[] {
  if (!available(identity, origin) || !allowed(policy, identity).allowed) return [];
  return [renderTransferLinkTool(currentSeparator)];
}

/** call_read on this write tool: refused. Always throws. */
export function refuseTransferLinkThroughRead(metaName: string): never {
  throw gatewayError(-32602, `${GATEWAY_PREFIX}/${ACTION} is a write tool; ${metaName} only runs read tools. `
    + `Use ${gatewayToolName('call_write', currentSeparator)} for it.`);
}

const text = (t: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

/** The command that uses a link, for PowerShell and a Unix shell alike. */
export function linkCommand(direction: TransferDirection, url: string): string {
  const flag = direction === 'upload' ? '-T' : '-o';
  return `Windows: curl.exe -fsS ${flag} "<your file>" "${url}"\nmacOS / Linux: curl -fsS ${flag} "<your file>" "${url}"`;
}

/**
 * Run the tool: every check, then a link. Where the tool does not exist it is an
 * unknown tool, as for any other name. `checkOnly`: the checks, and no link.
 */
export async function handleTransferLink(args: unknown, identity: CallerIdentity, origin: RequestOrigin | undefined,
    audit: ToolCallAuditCtx = {}, opts: { checkOnly?: boolean } = {}): Promise<CallToolResult> {
  const name = transferLinkToolName(currentSeparator);
  if (!available(identity, origin)) throw unknownTool(name);
  audit.backend = GATEWAY_PREFIX;
  audit.toolKey = name;
  const policy = await currentPolicy();
  const decision = allowed(policy, identity);
  audit.authz = decision;
  if (!decision.allowed) {
    logger.warn(`Denied tools/call '${name}' for ${identity.kind}:${identity.username} -- ${decision.rule}: ${decision.reason}`);
    throw gatewayError(AUTHZ_DENIED_CODE, `Tool "${name}" is not permitted for this caller.`);
  }
  if (opts.checkOnly) return text('');
  const base = linkBaseUrl(origin);
  if (!base) throw gatewayError(-32603, 'The gateway cannot tell its own address for this request; the admin must set PATCHBAY_PUBLIC_URL.');
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  if (a.direction !== 'upload' && a.direction !== 'download') throw gatewayError(-32602, `${name}: "direction" must be "upload" or "download".`);
  if (typeof a.name !== 'string') throw gatewayError(-32602, `${name}: "name" must be a file name.`);
  let link;
  try {
    link = await createLink(identity, a.direction, a.name, base);
  } catch (err) {
    if (err instanceof TransferPathError) return text(err.message, true);
    throw err;
  }
  recordTransfer({ identity, direction: a.direction, name: a.name, ok: true, reason: 'link-created' });
  const steps = a.direction === 'upload'
    ? `Run this on the computer that has the file, then call sftp-upload-file with localPath "${a.name}":`
    : 'Run this on the computer that should get the file:';
  return text(`One-time ${a.direction} link for "${a.name}", valid until ${link.expiresAt} (once).\n${steps}\n${linkCommand(a.direction, link.url)}`);
}
