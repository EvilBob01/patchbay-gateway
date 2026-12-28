// Admin locks, kept in this process's memory only. One lock so far: "allow AI
// rule edits" (aiRuleEdits). While it is locked, AI callers cannot change the
// SSH command rules (the patchbay/ssh_rules_set tool refuses); only an admin can
// unlock it, from a logged-in admin session (POST /admin/locks, adminApi.ts),
// optionally with a relock timer.
//
// Every start begins locked, and nothing on disk can unlock it: a caller that
// can write files on this machine must not be able to give itself the unlock.
// (An admin_locks.json left by an earlier build is ignored.)
//
// The relock timer has no timeout of its own: the first read after the deadline
// locks, audits it once (`reason: 'timer'`) and tells the listeners. Whichever
// clock gets there first ends the unlock: the monotonic one, so setting the
// system clock back cannot extend it, or the system clock at `relockAt`, because
// on Linux the monotonic clock stands still while the machine is suspended.
import { recordLockChange } from './audit.js';
import { logger } from './logger.js';

/** Longest relock timer an admin can set: one day. */
export const MAX_RELOCK_MINUTES = 1440;

export interface LockState {
  locked: boolean;
  /** When an unlocked lock locks itself again (ISO time); null: never. Always null while locked. */
  relockAt: string | null;
  changedBy: string | null;
  changedAt: string | null;
}
export interface AdminLocks { aiRuleEdits: LockState }

/** A change refused because a value is not allowed (HTTP 400). */
export class AdminLockValidationError extends Error {
  readonly status = 400;
}

interface Clocks { wall: () => number; mono: () => number }
const realClocks: Clocks = { wall: () => Date.now(), mono: () => performance.now() };
let clocks = realClocks;
/** Test hook: replace the clocks (ms); one left out is the real one. */
export function __setClocks(fake: Partial<Clocks> = {}): void {
  clocks = { ...realClocks, ...fake };
}

let state: LockState = { locked: true, relockAt: null, changedBy: null, changedAt: null };
/** When the unlock ends, on the monotonic clock; null: never, or locked. */
let relockDeadline: number | null = null;

/** The state as a copy, so nothing a caller does to it reaches the lock. */
const snapshot = (): AdminLocks => ({ aiRuleEdits: { ...state } });

const listeners: Array<(locks: AdminLocks) => void> = [];

/**
 * Called with the new state after every change: an admin's change, or a relock
 * by the timer. For the admin SSE feed (`locks_changed`). Returns a function
 * that removes the listener.
 */
export function onLocksChanged(cb: (locks: AdminLocks) => void): () => void {
  listeners.push(cb);
  return () => {
    const i = listeners.indexOf(cb);
    if (i >= 0) listeners.splice(i, 1);
  };
}

function broadcast(): void {
  for (const cb of [...listeners]) {
    try { cb(snapshot()); } catch (e: any) { logger.error(`Admin locks: change listener failed: ${e?.message || e}`); }
  }
}

/** Whether a timed unlock has run out, on either clock. */
const expired = (): boolean => relockDeadline !== null
  && (clocks.mono() >= relockDeadline || (state.relockAt !== null && clocks.wall() >= Date.parse(state.relockAt)));

/** Every lock's state, after relocking one whose time has run out. */
export function readLocks(): AdminLocks {
  if (expired()) {
    relockDeadline = null;
    state = { locked: true, relockAt: null, changedBy: null, changedAt: new Date(clocks.wall()).toISOString() };
    recordLockChange({ admin: null, lock: 'aiRuleEdits', locked: true, relockAt: null, reason: 'timer' });
    logger.log('Admin locks: AI rule edits relocked (timer).');
    broadcast();
  }
  return snapshot();
}

/** True only while AI callers may change the SSH rules. */
export function isAiRuleEditUnlocked(): boolean {
  return readLocks().aiRuleEdits.locked === false;
}

/**
 * Lock or unlock AI rule edits. `relockAfterMinutes` (a whole number,
 * 1 to MAX_RELOCK_MINUTES, or null for no timer) is checked always but used
 * only when unlocking. Audited and announced to onLocksChanged listeners. Two
 * admins at once: the last change wins. Throws AdminLockValidationError for a
 * bad value; the state is untouched then.
 */
export function setAiRuleEdits(isLocked: boolean, relockAfterMinutes: number | null, admin: string): AdminLocks {
  if (typeof isLocked !== 'boolean') throw new AdminLockValidationError('"locked" must be true or false.');
  if (relockAfterMinutes !== null
    && !(Number.isInteger(relockAfterMinutes) && relockAfterMinutes >= 1 && relockAfterMinutes <= MAX_RELOCK_MINUTES)) {
    throw new AdminLockValidationError(`"relockAfterMinutes" must be a whole number, 1 to ${MAX_RELOCK_MINUTES}, or null.`);
  }
  readLocks(); // an unlock that ran out unread is audited and announced first
  const relockMs = !isLocked && relockAfterMinutes !== null ? relockAfterMinutes * 60_000 : null;
  const wall = clocks.wall();
  relockDeadline = relockMs === null ? null : clocks.mono() + relockMs;
  state = {
    locked: isLocked,
    relockAt: relockMs === null ? null : new Date(wall + relockMs).toISOString(),
    changedBy: admin,
    changedAt: new Date(wall).toISOString(),
  };
  const locks = snapshot();
  recordLockChange({ admin, lock: 'aiRuleEdits', locked: isLocked, relockAt: state.relockAt });
  logger.log(`Admin locks: admin '${admin}' ${isLocked ? 'locked' : 'unlocked'} AI rule edits${state.relockAt ? ` (relocks at ${state.relockAt})` : ''}.`);
  broadcast();
  return locks;
}
