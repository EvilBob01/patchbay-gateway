// The transfer folder: one private folder per caller on the gateway, where the
// bundled ssh-mcp's sftp-upload-file reads from and sftp-download-file writes to.
//
// The gateway makes the root (PATCHBAY_TRANSFER_DIR, default
// <PATCHBAY_STATE_DIR or /var/lib/patchbay>/transfer, mode 0700) and hands it to
// the bundled ssh-mcp as PATCHBAY_SSH_TRANSFER_ROOT. A client names only a file
// in its own folder: the gateway puts the folder in front of the name
// (resolveTransferName) and refuses names that lead out of it. Files are removed
// after 24 hours (sweepTransfers). Not on a Windows gateway: ssh-mcp refuses
// these tools there, so no root is made and the tools are not offered.
import { createHash } from 'crypto';
import { chmod, lstat, mkdir, readdir, realpath, rm, rmdir, statfs, unlink } from 'fs/promises';
import path from 'path';
import type { CallerIdentity } from './identity.js';
import { logger } from './logger.js';

/** Largest file a transfer may hold: ssh-mcp's own default maxTransferBytes. */
export const MAX_FILE_BYTES = 268_435_456;
/** All of one caller's files together. */
export const MAX_CALLER_BYTES = 2_147_483_648;
/** Files and .part files older than this are removed. */
export const KEEP_MS = 24 * 60 * 60 * 1000;
/** Disk space a transfer must leave free. */
export const MIN_FREE_BYTES = 1_073_741_824;
/** Longest file name a caller may give, folders included. */
export const MAX_NAME_CHARS = 200;

/** A name that is not a file in the caller's own transfer folder. */
export class TransferPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransferPathError';
  }
}

/** A transfer that would go over a limit. */
export class TransferRoomError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransferRoomError';
  }
}

/** The root as configured: PATCHBAY_TRANSFER_DIR, or `transfer` in the state folder. */
export function configuredTransferDir(env: NodeJS.ProcessEnv = process.env): string {
  const own = env.PATCHBAY_TRANSFER_DIR?.trim();
  if (own) return path.resolve(own);
  return path.join(env.PATCHBAY_STATE_DIR?.trim() || '/var/lib/patchbay', 'transfer');
}

let root: string | null = null;
let rootChecked = false;

/** The transfer root ensureTransferRoot made, or null (none, or not made yet). */
export function transferRoot(): string | null {
  return root;
}

/**
 * Make the transfer root, private to this account (0700), and remember it.
 * Null on Windows, or when it can't be made private (logged once); then the
 * bundled ssh-mcp is not told about one and does not offer the file tools.
 */
export async function ensureTransferRoot(): Promise<string | null> {
  if (rootChecked) return root;
  rootChecked = true;
  if (process.platform === 'win32') return (root = null);
  const dir = configuredTransferDir();
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir);
    if (!info.isDirectory()) throw new Error('it is not a folder');
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== uid) throw new Error('it belongs to another account');
    if ((info.mode & 0o077) !== 0) await chmod(dir, 0o700);
    root = await realpath(dir);
  } catch (err: any) {
    logger.error(`Transfer folder ${dir} can't be used (${err?.message ?? err}); sftp-upload-file and sftp-download-file are not offered.`);
    root = null;
  }
  return root;
}

/** Tests only: forget the root, so ensureTransferRoot reads the env again. */
export function resetTransferRootForTests(): void {
  root = null;
  rootChecked = false;
}

/**
 * The caller's own folder's name: `user-` or `static-` plus the first 16 hex
 * digits of a SHA-256 over the name and, for a user, when the account was made:
 * an account deleted and made again under the same name does not get the old one's
 * files. A new token keeps the folder. Null for unknown and anonymous callers.
 */
export function callerFolder(identity: CallerIdentity): string | null {
  if (identity.kind !== 'user' && identity.kind !== 'static') return null;
  const hash = createHash('sha256').update(JSON.stringify([identity.username, identity.createdAt ?? null]), 'utf8').digest('hex').slice(0, 16);
  return `${identity.kind}-${hash}`;
}

function requireRoot(): string {
  if (!root) throw new TransferPathError('This gateway has no transfer folder.');
  return root;
}

function requireFolder(identity: CallerIdentity): string {
  const folder = callerFolder(identity);
  if (!folder) throw new TransferPathError('File transfers need a user or shared key: this caller has no transfer folder.');
  return folder;
}

// The characters ssh-mcp refuses in paths (PATH_CONTROL_CHARS in its guard/sanitizer.ts;
// test/transfer-folder.test.mjs compares the two), so that a file a link accepts can
// be sent on. U+200C and U+200D are allowed, as there: some scripts and emoji need them.
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
// Half of a surrogate pair: it has no UTF-8 form, so different names would be one file.
const HALF_PAIR = /\p{Surrogate}/u;

/**
 * The caller's file `input`: `relative` is `<folder>/<name>` (what the bundled
 * ssh-mcp is given, against its root), `absolute` the path on this gateway.
 * Throws TransferPathError for anything but a plain name in the caller's folder:
 * absolute, drive or UNC paths, `..`, empty parts, control characters, too long.
 */
export function resolveTransferName(identity: CallerIdentity, input: unknown): { relative: string; absolute: string } {
  const folder = requireFolder(identity);
  if (typeof input !== 'string' || input.length === 0) throw new TransferPathError('The file name is empty.');
  if (input.length > MAX_NAME_CHARS) throw new TransferPathError(`The file name is longer than ${MAX_NAME_CHARS} characters.`);
  if (BAD_CHARS.test(input) || HALF_PAIR.test(input)) throw new TransferPathError('The file name holds a control or formatting character.');
  if (input.includes('\\') || input.includes(':')) throw new TransferPathError('The file name holds "\\" or ":".');
  if (input.startsWith('/')) throw new TransferPathError('The file name is an absolute path.');
  const parts = input.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') throw new TransferPathError('The file name has an empty, "." or ".." part.');
    if (part.trim() !== part) throw new TransferPathError('A part of the file name starts or ends with a space.');
  }
  const relative = [folder, ...parts].join('/');
  const absolute = path.join(requireRoot(), folder, ...parts);
  return { relative, absolute };
}

/**
 * Make the caller's folder and the folders `relative` names (all 0700), and
 * check that none of them is a link: the file then stays in the caller's folder.
 */
export async function prepareTransferPath(identity: CallerIdentity, absolute: string): Promise<void> {
  const base = path.join(requireRoot(), requireFolder(identity));
  const parent = path.dirname(absolute);
  const out = () => new TransferPathError('The file name leads out of your transfer folder.');
  // Each folder from the caller's own down to the file's, as far as they exist:
  // a link or a file where a folder should be leads elsewhere.
  const below = path.relative(base, parent);
  if (below.startsWith('..') || path.isAbsolute(below)) throw out();
  let dir = base;
  for (const part of ['', ...(below ? below.split(path.sep) : [])]) {
    dir = part ? path.join(dir, part) : dir;
    let info;
    try {
      info = await lstat(dir);
    } catch (err: any) {
      if (err?.code === 'ENOENT') break;
      throw err;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) throw out();
  }
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const real = await realpath(parent);
  const realBase = await realpath(base);
  if (real !== realBase && !real.startsWith(realBase + path.sep)) throw out();
  const there = await lstat(absolute).catch(() => undefined);
  if (there?.isDirectory()) throw new TransferPathError('There is a folder with that name.');
}

/** Remove everything in the folder of an account that was deleted. */
export async function removeCallerFolder(identity: CallerIdentity): Promise<void> {
  const folder = callerFolder(identity);
  if (!root || !folder) return;
  await rm(path.join(root, folder), { recursive: true, force: true });
}

/** Bytes in the caller's folder (links are not followed). */
export async function usage(identity: CallerIdentity): Promise<number> {
  return folderBytes(path.join(requireRoot(), requireFolder(identity)));
}

async function folderBytes(dir: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err: any) {
    if (err?.code === 'ENOENT') return 0;
    throw err;
  }
  let total = 0;
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await folderBytes(p);
    else if (e.isFile()) {
      // Another transfer may finish or be cleaned up meanwhile, and its .part file is gone.
      total += await lstat(p).then((i) => i.size, (err) => { if (err?.code === 'ENOENT') return 0; throw err; });
    }
  }
  return total;
}

/** Free bytes on the disk that holds the root, or Infinity when the system can't say. */
async function freeBytes(dir: string): Promise<number> {
  try {
    const s = await statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Refuses (TransferRoomError) when `bytes` more would take the caller over
 * MAX_CALLER_BYTES, or leave less than MIN_FREE_BYTES free on the disk.
 */
export async function assertRoom(identity: CallerIdentity, bytes: number): Promise<void> {
  (await reserveRoom(identity, bytes))();
}

/** Room held by transfers still running, per caller folder: counted as used until they are over. */
const reserved = new Map<string, number>();

/**
 * Check there is room for `bytes` more, counting what transfers still running hold, and
 * hold it until the returned function is called (once is enough; more do nothing). The
 * check and the hold happen together, after the last await: two transfers at once
 * cannot both take the same room.
 */
export async function reserveRoom(identity: CallerIdentity, bytes: number): Promise<() => void> {
  const folder = requireFolder(identity);
  const used = await usage(identity);
  const free = await freeBytes(requireRoot());
  const held = reserved.get(folder) ?? 0;
  if (used + held + bytes > MAX_CALLER_BYTES) {
    const running = held > 0 ? ` and transfers still running hold ${held} more` : '';
    throw new TransferRoomError(`Your transfer folder holds ${used} bytes${running}; with ${bytes} more it would go over its limit of ${MAX_CALLER_BYTES} bytes. Files are removed after 24 hours.`);
  }
  let heldByAll = 0;
  for (const n of reserved.values()) heldByAll += n;
  if (free - heldByAll - bytes < MIN_FREE_BYTES) {
    throw new TransferRoomError('The gateway is short of disk space for this transfer; try again later or with a smaller file.');
  }
  if (bytes === 0) return () => {};
  reserved.set(folder, held + bytes);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (reserved.get(folder) ?? 0) - bytes;
    if (left > 0) reserved.set(folder, left);
    else reserved.delete(folder);
  };
}

/** Test hook: the room held for a caller now. */
export function heldBytesForTests(identity: CallerIdentity): number {
  return reserved.get(requireFolder(identity)) ?? 0;
}

/**
 * Remove files and .part files older than KEEP_MS, then folders left empty
 * (the root itself stays). Returns how many files went.
 */
export async function sweepTransfers(now: number = Date.now()): Promise<number> {
  if (!root) return 0;
  const sweep = async (dir: string): Promise<number> => {
    let removed = 0;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      try {
        if (e.isDirectory()) {
          removed += await sweep(p);
          if ((await readdir(p)).length === 0) await rmdir(p);
        } else {
          const info = await lstat(p);
          if (now - info.mtimeMs > KEEP_MS) {
            await unlink(p);
            removed++;
          }
        }
      } catch {
        // Gone already, or in use: the next sweep tries again.
      }
    }
    return removed;
  };
  return sweep(root);
}

let sweepTimer: NodeJS.Timeout | null = null;

/** Sweep now and then every hour, while a root exists. */
export function startTransferSweep(everyMs = 60 * 60 * 1000): void {
  if (!root || sweepTimer) return;
  const run = () => {
    sweepTransfers().then(
      (n) => { if (n > 0) logger.log(`Transfer folder: removed ${n} file(s) older than 24 hours.`); },
      (err) => logger.warn(`Transfer folder sweep failed: ${err?.message ?? err}`),
    );
  };
  run();
  sweepTimer = setInterval(run, everyMs);
  sweepTimer.unref();
}

export function stopTransferSweep(): void {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}
