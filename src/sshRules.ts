// The gateway's side of config/ssh_rules.json: the admin-controlled SSH command
// rules the bundled ssh-mcp enforces (default list -> rule group -> host).
//
// ssh-mcp reads the file itself; the gateway reads and writes it for the admin
// API and the AI tools, previews it, and audits every change. Validation and
// merging are NOT reimplemented here: the bundled ssh-mcp's own rule-set module
// (backends/ssh-mcp/build/patchbay/rule-set.js) is imported once and used, so
// the gateway can never accept a file ssh-mcp would refuse.
//
// Saves go through withFileLock + assertFresh (stale-save protection, see
// fileRevision.ts) and are written atomically. A watcher polls the file so hand
// edits are audited too, and notices when the file is deleted after it existed:
// ssh-mcp then keeps running on its last good copy, which the admin must know.
import { mkdir, rename, unlink, writeFile } from 'fs/promises';
import path from 'path';
import { pathToFileURL } from 'url';
import { recordSshRulesChange } from './audit.js';
import { BUNDLED_RULESET_JS, SSH_RULES_PATH } from './bundledSshMcp.js';
import { NO_FILE_REVISION, StaleRevisionError, assertFresh, readWithRevision, revisionOf, withFileLock } from './fileRevision.js';
import type { CallerIdentity } from './identity.js';
import { logger } from './logger.js';
import { visibleText } from './visibleText.js';

// ---------------------------------------------------------------------------
// Types mirroring backends/ssh-mcp/src/patchbay/rule-set.ts
// ---------------------------------------------------------------------------

export interface CustomRule { id: string; kind: 'command' | 'write-path'; pattern?: string; path?: string; label: string; enabled: boolean }
export type CustomRef = { id: string; enabled: boolean };
export interface LayerRules { builtin?: Record<string, boolean>; custom?: Array<CustomRule | CustomRef> }
/** `gatewayHost`: the host is the gateway's own machine, so ssh-mcp's fixed protection of the gateway's files applies to it. */
export type HostEntry = { group?: string; gatewayHost?: boolean } & LayerRules;
export interface RulesFile { version: 1; defaults: LayerRules; groups: Record<string, LayerRules>; hosts: Record<string, HostEntry> }
export type RuleSource =
  | { layer: 'default' }
  | { layer: 'group'; name: string }
  | { layer: 'host'; name: string }
  | { layer: 'fixed' };
export interface EffectiveRule { id: string; kind: 'builtin' | 'command' | 'write-path'; label: string; enabled: boolean; source: RuleSource; pattern?: string; path?: string }
export interface EffectiveRules { host: string | null; group: string | null; rules: EffectiveRule[] }

/** The exports of the bundled rule-set module this gateway uses. */
export interface RuleSetModule {
  RULES_FILE_VERSION: number;
  /** The largest rules file ssh-mcp reads, in bytes. */
  MAX_RULES_FILE_BYTES: number;
  validateRulesFile(raw: unknown): RulesFile;
  effectiveRules(file: RulesFile, host: string | null): EffectiveRules;
  groupEffectiveRules(file: RulesFile, group: string | null): EffectiveRules;
  builtinLabel(id: string): string;
  /** Whether a backend name can be a key under `hosts`. */
  isValidHostName(name: string): boolean;
}

/** Who changed the rules. */
export type RuleActor = { via: 'admin'; admin: string } | { via: 'ai'; identity: CallerIdentity } | { via: 'file' };

// Defined in bundledSshMcp.ts (the launch env needs it, and importing this module
// from there would be a cycle through the top-level rule-set import).
export { SSH_RULES_PATH };

/** A save refused because the body is not a valid rules file (HTTP 400). */
export class SshRulesValidationError extends Error {
  readonly status = 400;
}

/**
 * The bundled ssh-mcp rule set could not be loaded (not built, or broken), so
 * the rules can be neither validated nor saved (HTTP 503).
 */
export class SshRulesUnavailableError extends Error {
  readonly status = 503;
}

// Loaded once. A missing bundled build must not stop the gateway from starting:
// the error is kept and thrown by whatever needs the module.
let ruleSet: RuleSetModule | null = null;
let ruleSetError: string | null = null;
try {
  ruleSet = await import(pathToFileURL(BUNDLED_RULESET_JS).href) as RuleSetModule;
} catch (e: any) {
  ruleSetError = e?.message || String(e);
  logger.error(`SSH rules: cannot load the bundled ssh-mcp rule set (${BUNDLED_RULESET_JS}): ${ruleSetError}. ssh_rules.json cannot be read or saved until the bundled ssh-mcp is built.`);
}
const loadedRuleSet = { ruleSet, ruleSetError };

/** Tests only: pretend the rule set failed to load (`mod` null), or restore the loaded one (no arguments). */
export function __setRuleSet(...args: [] | [RuleSetModule | null, string?]): void {
  if (args.length === 0) {
    ruleSet = loadedRuleSet.ruleSet;
    ruleSetError = loadedRuleSet.ruleSetError;
  } else {
    ruleSet = args[0];
    ruleSetError = args[0] ? null : (args[1] ?? 'not loaded');
  }
}

/** The bundled rule-set module; throws SshRulesUnavailableError when it could not be loaded. */
export function ruleSetModule(): RuleSetModule {
  if (!ruleSet) {
    throw new SshRulesUnavailableError(`SSH rules are unavailable: the bundled ssh-mcp rule set could not be loaded (${BUNDLED_RULESET_JS}): ${ruleSetError}. `
      + 'Rebuild the gateway (npm run build builds the bundled ssh-mcp) and restart it.');
  }
  return ruleSet;
}

/**
 * How the admin API answers a failed save: 400 invalid body, 409 stale
 * revision, 503 rule set unavailable, else 500.
 */
export function sshRulesSaveFailure(error: unknown): { status: number; body: { error: string; code?: string } } {
  const message = (error as any)?.message || String(error);
  if (error instanceof SshRulesValidationError) return { status: 400, body: { error: message } };
  if (error instanceof StaleRevisionError) return { status: 409, body: { error: message, code: 'STALE_REVISION' } };
  if (error instanceof SshRulesUnavailableError) return { status: 503, body: { error: message, code: 'SSH_RULES_UNAVAILABLE' } };
  return { status: 500, body: { error: `Failed to write ssh_rules.json: ${message}` } };
}

function emptyRules(): RulesFile {
  return { version: 1, defaults: {}, groups: {}, hosts: {} };
}

/** Parse and validate a file's text; throws with a message naming the problem. */
function parseRules(text: string): RulesFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e: any) {
    throw new Error(`ssh_rules.json is not valid JSON: ${e?.message || e}`);
  }
  const rs = ruleSetModule();
  // ssh-mcp refuses a larger file, however valid its rules are.
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > rs.MAX_RULES_FILE_BYTES) throw new Error(`ssh_rules.json is ${bytes} bytes, over the limit of ${rs.MAX_RULES_FILE_BYTES}`);
  return rs.validateRulesFile(raw);
}

// ---------------------------------------------------------------------------
// Read / write
// ---------------------------------------------------------------------------

/**
 * The file as it is on disk. An absent file reads as the empty default (every
 * built-in rule on); an invalid one gives `file: null` and `error`.
 */
export async function readSshRules(): Promise<{ text: string | null; revision: string; file: RulesFile | null; error?: string }> {
  const { text, revision } = await readWithRevision(SSH_RULES_PATH);
  if (text === null) return { text, revision, file: emptyRules() };
  try {
    return { text, revision, file: parseRules(text) };
  } catch (e: any) {
    return { text, revision, file: null, error: e?.message || String(e) };
  }
}

/**
 * The rules as the admin page shows them. While the file is missing, ssh-mcp
 * keeps running on its last good copy, so that copy is returned if this process
 * has one, with the revision of the missing file (saving it back restores it).
 * `neverValid`: there is no valid file and no earlier valid copy, so ssh-mcp's
 * fixed protection still covers every bundled host.
 */
export async function readSshRulesView(): Promise<Awaited<ReturnType<typeof readSshRules>> & { fileMissing: boolean; neverValid: boolean }> {
  const current = await readSshRules();
  if (current.text !== null) return { ...current, fileMissing: false, neverValid: !current.file && !lastGood };
  if (lastGood) return { ...current, file: lastGood, fileMissing: true, neverValid: false };
  return { ...current, fileMissing: missing, neverValid: true };
}

/** The entry of host `name`, or undefined. */
export function hostEntry(file: RulesFile, name: string): HostEntry | undefined {
  return Object.prototype.hasOwnProperty.call(file.hosts, name) ? file.hosts[name] : undefined;
}

// What this process last wrote or saw on disk, so the watcher reports only
// changes made by someone else. lastRevision null: never looked yet.
let lastRevision: string | null = null;
// The last valid file this process saw or wrote; null when there was none.
let lastGood: RulesFile | null = null;
let missing = false;

/** True when ssh_rules.json was deleted after this process saw or wrote it. */
export function sshRulesFileMissing(): boolean {
  return missing;
}

const listeners: Array<(revision: string) => void> = [];

/**
 * Called with the new revision after every change: a save through
 * writeSshRules, or a change the watcher found on disk. For the admin SSE feed.
 * Returns a function that removes the listener.
 */
export function onSshRulesChanged(cb: (revision: string) => void): () => void {
  listeners.push(cb);
  return () => {
    const i = listeners.indexOf(cb);
    if (i >= 0) listeners.splice(i, 1);
  };
}

function broadcast(revision: string): void {
  for (const cb of [...listeners]) {
    try { cb(revision); } catch (e: any) { logger.error(`SSH rules: change listener failed: ${e?.message || e}`); }
  }
}

function actorName(actor: RuleActor): string | null {
  if (actor.via === 'admin') return actor.admin;
  if (actor.via === 'ai') return actor.identity.username;
  return null;
}

/** Rename, retrying briefly on Windows, where a reader holding the target open makes rename fail. */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (e: any) {
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(e?.code)) throw e;
      await new Promise(r => setTimeout(r, 20 * (attempt + 1)));
    }
  }
}

/**
 * Validate `raw`, then save it if the file is still at `expected` (undefined:
 * not checked). Written atomically (tmp + rename, mode 0600), audited, and
 * announced to onSshRulesChanged listeners. Returns the new revision.
 * Throws SshRulesValidationError for an invalid body and StaleRevisionError
 * for a stale one; the file is untouched in both cases. `beforeCommit` runs
 * inside the file lock as the last step before the new file replaces the old
 * one; when it throws, nothing is saved and its error is passed on.
 */
export async function writeSshRules(raw: unknown, expected: string | undefined, actor: RuleActor,
  beforeCommit?: () => Promise<void>): Promise<string> {
  const rs = ruleSetModule(); // SshRulesUnavailableError when the rule set is not loaded
  let clean: RulesFile;
  try {
    clean = rs.validateRulesFile(raw);
  } catch (e: any) {
    throw new SshRulesValidationError(e?.message || String(e));
  }
  const text = JSON.stringify(clean, null, 2) + '\n';
  // ssh-mcp would refuse the file: hosts would keep their old rules, and lose
  // every custom rule at their next start.
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > rs.MAX_RULES_FILE_BYTES) {
    throw new SshRulesValidationError(`ssh_rules.json would be ${bytes} bytes, over the limit of ${rs.MAX_RULES_FILE_BYTES}. Remove or shorten custom rules first.`);
  }
  // withFileLock orders this process's saves and polls, but a hand edit on the
  // gateway (an editor, a script) takes no lock. One that lands between the read
  // below and the rename is overwritten unseen: assertFresh cannot catch it and
  // no audit line records it. Closing that would need an OS-level lock every
  // editor honours; the window is a few milliseconds and the save's own audit
  // line still shows the result. A `beforeCommit` that takes longer must check
  // the revision again itself (saveMovingHosts in adminApi.ts does).
  let handEdit: string | null = null;
  const { revision, changes } = await withFileLock(SSH_RULES_PATH, async () => {
    const current = await readSshRules();
    assertFresh(expected, current.revision);
    // A hand edit the watcher has not polled yet: audit it (via 'file') before
    // this save replaces it, so it is not lost from the record.
    if (lastRevision !== null && current.revision !== lastRevision && auditDiskChange(current.text, current.revision)) handEdit = current.revision;
    // A missing file reads as empty rules, but ssh-mcp still runs on the last good copy.
    const base = current.text === null ? lastGood : current.file ?? lastGood;
    // Worked out first: nothing may fail once the new file is in place.
    const changes = changesFrom(base, clean, current.text !== null);
    await mkdir(path.dirname(SSH_RULES_PATH), { recursive: true });
    const tmp = `${SSH_RULES_PATH}.tmp-${process.pid}`;
    try {
      await writeFile(tmp, text, { encoding: 'utf-8', mode: 0o600 });
      await beforeCommit?.();
      await renameWithRetry(tmp, SSH_RULES_PATH);
    } catch (e) {
      await unlink(tmp).catch(() => undefined);
      throw e;
    }
    const revision = revisionOf(text);
    lastRevision = revision;
    lastGood = clean;
    if (missing) logger.log(`SSH rules: ${SSH_RULES_PATH} is back (saved via ${actor.via}).`);
    missing = false;
    return { revision, changes };
  }).catch((e) => {
    // Nothing replaced that hand edit, and the watcher takes it as seen: announce it here.
    if (handEdit !== null) broadcast(handEdit);
    throw e;
  });
  recordSshRulesChange({ via: actor.via, actor: actorName(actor), changes, revision });
  logger.log(`SSH rules: saved ${SSH_RULES_PATH} via ${actor.via}${actorName(actor) ? ` by ${actorName(actor)}` : ''} (${changes.length} change${changes.length === 1 ? '' : 's'}).`);
  broadcast(revision);
  return revision;
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

type Layer = { kind: 'defaults' } | { kind: 'group'; name: string } | { kind: 'host'; name: string };

function layerTitle(l: Layer): string {
  return l.kind === 'defaults' ? 'defaults' : `${l.kind} ${visibleText(l.name)}`;
}

function layerOf(file: RulesFile, l: Layer): LayerRules | undefined {
  if (l.kind === 'defaults') return file.defaults;
  const map: Record<string, LayerRules> = l.kind === 'group' ? file.groups : file.hosts;
  return Object.prototype.hasOwnProperty.call(map, l.name) ? map[l.name] : undefined;
}

/** The rules in force at a layer (the layers above it included). */
function effectiveAt(file: RulesFile, l: Layer): Map<string, EffectiveRule> {
  const rs = ruleSetModule();
  const eff = l.kind === 'defaults' ? rs.groupEffectiveRules(file, null)
    : l.kind === 'group' ? rs.groupEffectiveRules(file, l.name)
    : rs.effectiveRules(file, l.name);
  return new Map(eff.rules.map(r => [r.id, r]));
}

const onOff = (b: boolean | undefined) => (b ? 'on' : 'off');
const isDefinition = (e: CustomRule | CustomRef): e is CustomRule => 'kind' in e;

function sameDefinition(a: CustomRule, b: CustomRule): boolean {
  return a.kind === b.kind && a.pattern === b.pattern && a.path === b.path && a.label === b.label;
}

function diffLayer(a: RulesFile, b: RulesFile, l: Layer, out: string[]): void {
  const title = layerTitle(l);
  const la = layerOf(a, l) ?? {};
  const lb = layerOf(b, l) ?? {};
  const effA = effectiveAt(a, l);
  const effB = effectiveAt(b, l);

  // Built-ins set at this layer, shown as the value in force at the layer.
  const builtinIds = new Set([...Object.keys(la.builtin ?? {}), ...Object.keys(lb.builtin ?? {})]);
  for (const id of [...effB.keys(), ...effA.keys()].filter((id, i, all) => builtinIds.has(id) && all.indexOf(id) === i)) {
    const sa = la.builtin?.[id];
    const sb = lb.builtin?.[id];
    if (sa === sb) continue;
    const va = effA.get(id)?.enabled;
    const vb = effB.get(id)?.enabled;
    const note = va !== vb ? '' : sb === undefined ? ' (now inherited)' : ' (now set here)';
    out.push(`${title}: builtin ${id} ${onOff(va)} → ${onOff(vb)}${note}`);
  }

  // Custom rules defined or switched at this layer.
  const ca = new Map((la.custom ?? []).map(e => [e.id, e]));
  const cb = new Map((lb.custom ?? []).map(e => [e.id, e]));
  const ids = [...cb.keys(), ...[...ca.keys()].filter(id => !cb.has(id))];
  for (const id of ids) {
    const ea = ca.get(id);
    const eb = cb.get(id);
    const ra = effA.get(id);
    const rb = effB.get(id);
    if (!ra && rb) { out.push(`${title}: custom ${id} added`); continue; }
    if (ra && !rb) { out.push(`${title}: custom ${id} removed`); continue; }
    if (!ra || !rb) continue;
    if (ea && eb && isDefinition(ea) && isDefinition(eb) && !sameDefinition(ea, eb)) {
      out.push(`${title}: custom ${id} changed`);
    }
    const state = rb.enabled ? 'enabled' : 'disabled';
    if (ra.enabled !== rb.enabled) {
      out.push(`${title}: custom ${id} ${state}`);
    } else if (JSON.stringify(ea) !== JSON.stringify(eb) && !(ea && eb && isDefinition(ea) && isDefinition(eb))) {
      // A switch set or dropped here that happens to match what is inherited.
      out.push(`${title}: custom ${id} ${state}${eb ? '' : ' (now inherited)'}`);
    }
  }
}

/**
 * What changed from `a` to `b`, one line per change, e.g.
 * `group cluster: builtin write-etc-systemd on → off`,
 * `defaults: custom no-terraform-destroy added`, `host web01: group cluster → dmz`.
 * Only settings made at a layer are listed there; a change to the defaults is
 * not repeated for every group and host that inherits it.
 */
export function diffRules(a: RulesFile, b: RulesFile): string[] {
  const out: string[] = [];
  diffLayer(a, b, { kind: 'defaults' }, out);

  const names = (x: Record<string, unknown>, y: Record<string, unknown>) => [...new Set([...Object.keys(x), ...Object.keys(y)])].sort();
  for (const name of names(a.groups, b.groups)) {
    const l: Layer = { kind: 'group', name };
    const inA = layerOf(a, l) !== undefined;
    const inB = layerOf(b, l) !== undefined;
    if (!inB) { out.push(`group ${name}: removed`); continue; }
    if (!inA) out.push(`group ${name}: added`);
    diffLayer(a, b, l, out);
  }
  for (const name of names(a.hosts, b.hosts)) {
    const l: Layer = { kind: 'host', name };
    const ha = layerOf(a, l) as HostEntry | undefined;
    const hb = layerOf(b, l) as HostEntry | undefined;
    // Shown for an added or removed entry too: it switches the fixed protection.
    const gatewayA = ha?.gatewayHost === true;
    const gatewayB = hb?.gatewayHost === true;
    const title = layerTitle(l);
    const gatewayLine = gatewayA === gatewayB ? [] : [`${title}: gateway host ${onOff(gatewayB)}`];
    if (!hb) { out.push(`${title}: removed`, ...gatewayLine); continue; }
    if (!ha) out.push(`${title}: added`);
    else if (ha.group !== hb.group) out.push(`${title}: group ${ha.group ?? '(none)'} → ${hb.group ?? '(none)'}`);
    out.push(...gatewayLine);
    diffLayer(a, b, l, out);
  }
  return out;
}

/** Host entries in the file with no ssh-mcp backend of that name, sorted. */
export function orphanHosts(file: RulesFile, sshBackendNames: string[]): string[] {
  const known = new Set(sshBackendNames);
  return Object.keys(file.hosts).filter(h => !known.has(h)).sort();
}

// ---------------------------------------------------------------------------
// Watcher
// ---------------------------------------------------------------------------

const MISSING_ERROR = 'ssh_rules.json is missing; ssh-mcp hosts keep running on their last good copy';

/** The audit note for a valid file when no earlier valid copy is known to diff against. */
const FIRST_VALID_NOTE = 'first valid version (no earlier valid copy to compare with)';

/**
 * The audit lines for `file` replacing `base`. Without a base this is the first
 * valid version: until now the fixed protection covered every bundled host, so
 * the lines say where it applies from here on. `hadFile`: an (invalid) file was
 * there, whose settings are unknown; with no file at all the rules were empty.
 */
function changesFrom(base: RulesFile | null, file: RulesFile, hadFile: boolean): string[] {
  if (base) return diffRules(base, file);
  const marked = Object.keys(file.hosts).filter(h => file.hosts[h].gatewayHost === true).sort();
  return [
    ...(hadFile ? [FIRST_VALID_NOTE] : diffRules(emptyRules(), file)),
    "the fixed protection of the gateway's files now applies only to hosts marked as the gateway's own machine "
      + `(marked: ${marked.length ? marked.map(h => `"${visibleText(h)}"`).join(', ') : 'none'})`,
  ];
}

/**
 * Audit (via 'file') a revision on disk that this process did not write or see,
 * and take it as the last seen one. Call inside the file lock, only when
 * lastRevision is set and differs from `revision`. Returns false when there is
 * nothing to report (a file that never existed is still absent).
 */
function auditDiskChange(text: string | null, revision: string): boolean {
  const existed = lastRevision !== NO_FILE_REVISION;
  lastRevision = revision;

  if (text === null) {
    if (!existed) return false;
    missing = true;
    logger.error(`SSH rules: ${SSH_RULES_PATH} was deleted. ssh-mcp hosts keep running on their last good copy; save the rules again (admin page, SSH rules tab) to restore the file.`);
    recordSshRulesChange({ via: 'file', actor: null, changes: [], revision, error: MISSING_ERROR });
    return true;
  }

  if (missing) logger.log(`SSH rules: ${SSH_RULES_PATH} is back.`);
  missing = false;
  let file: RulesFile;
  try {
    file = parseRules(text);
  } catch (e: any) {
    const error = visibleText(e?.message || String(e));
    logger.error(`SSH rules: ${SSH_RULES_PATH} was changed on disk and is invalid (${error}); ssh-mcp keeps its last good rules until it is fixed.`);
    recordSshRulesChange({ via: 'file', actor: null, changes: [], revision, error });
    return true;
  }
  const changes = changesFrom(lastGood, file, existed);
  lastGood = file;
  logger.log(`SSH rules: ${SSH_RULES_PATH} was changed on disk (${changes.length} change${changes.length === 1 ? '' : 's'}).`);
  recordSshRulesChange({ via: 'file', actor: null, changes, revision });
  return true;
}

function isValidRules(text: string | null): boolean {
  if (text === null) return false;
  try { parseRules(text); return true; } catch { return false; }
}

/** The revision of a broken or missing file that the last poll found, not reported yet. */
let unsettled: string | null = null;

/** How many polls in a row could not read the file. */
let unreadable = 0;

/**
 * The file for a poll; null while it cannot be read (permissions, a busy file).
 * Like a broken one that counts at the second poll, and is reported once.
 */
async function readForPoll(): Promise<{ text: string | null; revision: string } | null> {
  let found;
  try {
    found = await readWithRevision(SSH_RULES_PATH);
  } catch (e: any) {
    if (++unreadable !== 2) return null;
    const error = `ssh_rules.json cannot be read (${visibleText(e?.code || e?.message || String(e))}); ssh-mcp keeps its last good rules until it can be`;
    logger.error(`SSH rules: ${error}.`);
    recordSshRulesChange({ via: 'file', actor: null, changes: [], revision: 'unknown', error });
    return null;
  }
  if (unreadable >= 2) logger.log(`SSH rules: ${SSH_RULES_PATH} can be read again.`);
  unreadable = 0;
  return found;
}

/** One poll: compare the file with what this process last wrote or saw. */
async function checkForChange(onChange: (revision: string) => void): Promise<void> {
  const found = await withFileLock(SSH_RULES_PATH, async () => {
    const read = await readForPoll();
    if (!read) return null;
    const { text, revision } = read;
    if (lastRevision === null) {
      // First look: whatever is there now is the starting point, not a change.
      // No file, or an invalid one, leaves lastGood null: no valid copy yet.
      lastRevision = revision;
      if (text !== null) { try { lastGood = parseRules(text); } catch { /* ssh-mcp reports it */ } }
      return null;
    }
    // An editor may be saving it right now, so the file can be empty, cut off or gone for a
    // moment: a broken or missing one counts once two polls in a row found the same.
    const before = unsettled;
    unsettled = null;
    if (revision === lastRevision) return null;
    if (!isValidRules(text) && before !== revision) {
      unsettled = revision;
      return null;
    }
    return auditDiskChange(text, revision) ? revision : null;
  });
  if (found === null) return;
  try { onChange(found); } catch (e: any) { logger.error(`SSH rules: watcher callback failed: ${e?.message || e}`); }
  broadcast(found);
}

/**
 * Poll ssh_rules.json (every 3 s; the timer never holds the process open). A
 * revision this process did not write or see is audited `via: 'file'` with the
 * diff, or with `error` when the new file is invalid or the file was deleted
 * or cannot be read, and (all but the last) reported to `onChange` and the onSshRulesChanged listeners. Returns a
 * function that stops the watcher.
 */
export function startSshRulesWatcher(onChange: (revision: string) => void, opts: { intervalMs?: number } = {}): () => void {
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    checkForChange(onChange)
      .catch((e: any) => logger.error(`SSH rules: watcher check failed: ${e?.message || e}`))
      .finally(() => { busy = false; });
  };
  tick();
  const timer = setInterval(tick, opts.intervalMs ?? 3000);
  timer.unref();
  return () => clearInterval(timer);
}
