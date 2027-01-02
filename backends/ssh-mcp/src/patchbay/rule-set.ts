/**
 * Patchbay: the admin-controlled SSH rule set (config/ssh_rules.json).
 *
 * The gateway admin decides which never-allowed rules apply, layered default list ->
 * rule group -> host, and may add custom `command` (regex) and `write-path` (prefix)
 * rules. The gateway imports the built copy of this module (build/patchbay/rule-set.js)
 * to validate and preview the same file, so the exported names are an interface.
 *
 * Fail closed everywhere: a file that is missing, unreadable or invalid at start means
 * every built-in rule on; a file that turns invalid or disappears later keeps the last
 * good rules.
 *
 * The fixed protection of the gateway's own paths is not a rule in the file: no layer can
 * switch it off. It applies to the hosts marked `gatewayHost: true` (the gateway's own
 * machine) and, failing closed, whenever that cannot be known: no valid file loaded yet,
 * or no host name.
 */
import { readFileSync, statSync } from 'node:fs';
import { BUILTIN_RULE_IDS, builtinRuleLabel, type BuiltinRuleId } from '../policy/classifier.js';
import { normalizeRemotePath, normalizeRemotePathForWindows } from '../policy/remote-path.js';
import { OperatorError } from '../errors.js';
import { CommandMatcher } from './command-matcher.js';

export const RULES_FILE_VERSION = 1;

export type RuleSource =
  | { layer: 'default' }
  | { layer: 'group'; name: string }
  | { layer: 'host'; name: string }
  | { layer: 'fixed' };

export interface CustomRule { id: string; kind: 'command' | 'write-path'; pattern?: string; path?: string; label: string; enabled: boolean }
export interface LayerRules { builtin?: Partial<Record<BuiltinRuleId, boolean>>; custom?: Array<CustomRule | { id: string; enabled: boolean }> }
/** `gatewayHost`: this host is the gateway's own machine, so the fixed protection applies to it. */
export type HostEntry = { group?: string; gatewayHost?: boolean } & LayerRules;
export interface RulesFile { version: 1; defaults: LayerRules; groups: Record<string, LayerRules>; hosts: Record<string, HostEntry> }
export interface EffectiveRule { id: string; kind: 'builtin' | 'command' | 'write-path'; label: string; enabled: boolean; source: RuleSource; pattern?: string; path?: string }
export interface EffectiveRules { host: string | null; group: string | null; rules: EffectiveRule[] }

/** The id of the fixed protection; no file can name, define or switch it. */
export const PROTECTED_PATHS_RULE_ID = 'patchbay-protected-paths';
/** The largest rules file read, in bytes. */
export const MAX_RULES_FILE_BYTES = 256 * 1024;
/**
 * The most entries in one layer's custom list, and the most rule groups. The gateway lists
 * every group with the defaults merged in, so the two multiply: a file inside the size
 * limit could otherwise block it.
 */
export const MAX_CUSTOM_PER_LAYER = 200;
export const MAX_GROUPS = 100;

/** Group names. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_HOST_NAME = 200;
/** Never in a host name: control characters, `"` (a refusal quotes the name) and lone surrogates (lost in the environment). */
const HOST_NAME_FORBIDDEN_RE = /[\u0000-\u001f\u007f-\u009f"]|\p{Surrogate}/u;
const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** A group whose body holds a quantifier and is itself quantified: `(a+)+`, `(x*)*`, `(a+){2,}`. */
const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*][^()]*\)[+*{]/;
const ABSOLUTE_PATH_RE = /^(?:\/|[A-Za-z]:\\)/;
/**
 * Never in a label, pattern or path: characters nobody can see, which would make a rule
 * read as something it is not. Control, format, surrogate and private-use characters, the
 * line and paragraph separators, the blank fillers and the variation selectors. Not
 * `\p{C}`: that includes unassigned code points, which differ between Node versions, and
 * the gateway and ssh-mcp must agree on every file.
 */
const INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\u2028\u2029\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;
/** Shell wildcards, braces and expansions: a path is matched literally, so a rule holding one would protect nothing it seems to. */
const PATH_EXPANSION_RE = /[*?[\]{}$`]/;
/** Custom ids may not start with this: it is kept for Patchbay's own fixed rules. */
const RESERVED_ID_PREFIX = 'patchbay-';
const MAX_PATTERN = 300;
const MAX_PATH = 300;
const MAX_LABEL = 120;

const BUILTIN_SET: ReadonlySet<string> = new Set(BUILTIN_RULE_IDS);

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** `$.a.b` for identifier-like keys, `$.a["b c"]` otherwise. */
function at(base: string, key: string | number): string {
  if (typeof key === 'number') return `${base}[${key}]`;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

function fail(path: string, message: string): never {
  throw new Error(`ssh_rules.json ${path}: ${message}`);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function expectObject(v: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(v)) fail(path, 'must be an object');
  return v;
}

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(at(path, key), `unknown key (allowed: ${allowed.join(', ')})`);
  }
}

function expectString(v: unknown, path: string): string {
  if (typeof v !== 'string') fail(path, 'must be a string');
  return v;
}

function expectBoolean(v: unknown, path: string): boolean {
  if (typeof v !== 'boolean') fail(path, 'must be true or false');
  return v;
}

/**
 * Whether a group that is itself repeated (`+`, `*` or `{`) holds a quantifier, an
 * alternation `|` or a nested group: the shapes behind catastrophic backtracking
 * (`(a+)+`, `(a|aa)+`, `((a+))+`). Escapes and character classes are stepped over.
 * Over-refuses some harmless patterns (`(foo|bar)+`); the admin can rewrite those.
 */
function hasRiskyQuantifiedGroup(pattern: string): boolean {
  const stack: Array<{ risky: boolean }> = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    const top = stack[stack.length - 1];
    if (ch === '(') {
      if (top) top.risky = true;
      stack.push({ risky: false });
    } else if (ch === ')') {
      const group = stack.pop();
      const next = pattern[i + 1];
      if (group?.risky && (next === '+' || next === '*' || next === '{')) return true;
    } else if (top && (ch === '|' || ch === '+' || ch === '*' || ch === '{')) {
      top.risky = true;
    }
  }
  return false;
}

/** Refuses invisible and control characters, naming the code point and never the character. */
function checkVisible(text: string, path: string): void {
  const found = INVISIBLE_RE.exec(text)?.[0].codePointAt(0);
  if (found === undefined) return;
  fail(path, `holds U+${found.toString(16).toUpperCase().padStart(4, '0')}, an invisible or control character` +
    ' (a pattern can write it as an escape such as \\t or \\n)');
}

/** Why a pattern does not compile, without the pattern itself, which V8 quotes. */
function regexError(err: unknown, pattern: string): string {
  const message = err instanceof Error ? err.message : '';
  const end = message.lastIndexOf(`/${pattern}/`);
  const reason = end === -1 ? '' : message.slice(end + pattern.length + 2).replace(/^[a-z]*: /, '');
  return reason === '' ? '' : `: ${reason}`;
}

/** Whether a pattern is one this module will compile and run against every command. */
function checkPattern(pattern: string, path: string): void {
  if (pattern.length === 0) fail(path, 'must not be empty');
  if (pattern.length > MAX_PATTERN) fail(path, `must be at most ${MAX_PATTERN} characters`);
  checkVisible(pattern, path);
  if (NESTED_QUANTIFIER_RE.test(pattern) || hasRiskyQuantifiedGroup(pattern)) {
    fail(path, 'repeats a group that holds a quantifier, an alternation or another group, such as (a+)+, (a|aa)+ or ((a+))+, which can run for a very long time');
  }
  try {
    new RegExp(pattern);
  } catch (err) {
    fail(path, `is not a valid regular expression${regexError(err, pattern)}`);
  }
}

/**
 * Whether `name` can be a key under `hosts`. Host names are the gateway's backend names,
 * which it hardly restricts, so nearly anything goes: a backend that cannot be named here
 * could be given no rules and never be marked as the gateway's own machine.
 */
export function isValidHostName(name: string): boolean {
  return name.length >= 1 && name.length <= MAX_HOST_NAME && name.trim() === name &&
    name !== '__proto__' && !HOST_NAME_FORBIDDEN_RE.test(name);
}

function validateBuiltin(raw: unknown, path: string): Partial<Record<BuiltinRuleId, boolean>> {
  const obj = expectObject(raw, path);
  const out: Partial<Record<BuiltinRuleId, boolean>> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!BUILTIN_SET.has(key)) fail(at(path, key), `is not a built-in rule id (known: ${BUILTIN_RULE_IDS.join(', ')})`);
    out[key as BuiltinRuleId] = expectBoolean(value, at(path, key));
  }
  return out;
}

/**
 * One layer's custom list. `inherited` holds the ids defined in the layers above; a
 * reference (`{id, enabled}`) must name one of them, and a full rule must not.
 * Returns the ids this layer defines.
 */
function validateCustom(
  raw: unknown,
  path: string,
  inherited: ReadonlySet<string>,
): { list: Array<CustomRule | { id: string; enabled: boolean }>; defined: string[] } {
  if (!Array.isArray(raw)) fail(path, 'must be an array');
  if (raw.length > MAX_CUSTOM_PER_LAYER) {
    fail(path, `holds ${raw.length} custom rules, over the limit of ${MAX_CUSTOM_PER_LAYER} for one list (on/off switches for inherited rules count too)`);
  }
  const list: Array<CustomRule | { id: string; enabled: boolean }> = [];
  const seen = new Set<string>();
  const defined: string[] = [];
  raw.forEach((entry, i) => {
    const p = at(path, i);
    const obj = expectObject(entry, p);
    const id = expectString(obj.id, at(p, 'id'));
    if (!CUSTOM_ID_RE.test(id)) fail(at(p, 'id'), 'must be lowercase letters, digits and -, 1 to 64 characters, starting with a letter or digit');
    if (BUILTIN_SET.has(id) || id === PROTECTED_PATHS_RULE_ID) fail(at(p, 'id'), `"${id}" is a built-in rule id; pick another`);
    if (id.startsWith(RESERVED_ID_PREFIX)) fail(at(p, 'id'), `ids starting with "${RESERVED_ID_PREFIX}" are reserved for the gateway; pick another`);
    if (seen.has(id)) fail(at(p, 'id'), `"${id}" appears twice in this list`);
    seen.add(id);

    const keys = Object.keys(obj);
    const isReference = keys.length === 2 && keys.includes('id') && keys.includes('enabled');
    if (isReference) {
      const enabled = expectBoolean(obj.enabled, at(p, 'enabled'));
      if (!inherited.has(id)) fail(at(p, 'id'), `switches rule "${id}" on or off, but no layer above defines it`);
      list.push({ id, enabled });
      return;
    }

    if (inherited.has(id)) {
      fail(p, `redefines rule "${id}" from a layer above; here it may only appear as {"id": "${id}", "enabled": true|false}`);
    }
    onlyKeys(obj, ['id', 'kind', 'pattern', 'path', 'label', 'enabled'], p);
    const kind = obj.kind;
    if (kind !== 'command' && kind !== 'write-path') fail(at(p, 'kind'), 'must be "command" or "write-path"');
    const label = expectString(obj.label, at(p, 'label'));
    if (label.length < 1 || label.length > MAX_LABEL) fail(at(p, 'label'), `must be 1 to ${MAX_LABEL} characters`);
    checkVisible(label, at(p, 'label'));
    if (label.includes('"')) fail(at(p, 'label'), 'must not contain "');
    const enabled = expectBoolean(obj.enabled, at(p, 'enabled'));
    if (kind === 'command') {
      if ('path' in obj) fail(at(p, 'path'), 'is only for kind "write-path"');
      const pattern = expectString(obj.pattern, at(p, 'pattern'));
      checkPattern(pattern, at(p, 'pattern'));
      list.push({ id, kind, pattern, label, enabled });
    } else {
      if ('pattern' in obj) fail(at(p, 'pattern'), 'is only for kind "command"');
      const target = expectString(obj.path, at(p, 'path'));
      if (!ABSOLUTE_PATH_RE.test(target)) fail(at(p, 'path'), 'must be an absolute path (/… or X:\\…)');
      if (target.length > MAX_PATH) fail(at(p, 'path'), `must be at most ${MAX_PATH} characters`);
      checkVisible(target, at(p, 'path'));
      if (PATH_EXPANSION_RE.test(target)) {
        fail(at(p, 'path'), 'must not contain * ? [ ] { } $ or `: a path is matched as written, wildcards and variables are not expanded; name the folder that holds the files instead');
      }
      list.push({ id, kind, path: target, label, enabled });
    }
    defined.push(id);
  });
  return { list, defined };
}

function validateLayer(
  raw: unknown,
  path: string,
  inherited: ReadonlySet<string>,
  extraKeys: readonly string[] = [],
): { layer: LayerRules; defined: string[] } {
  const obj = expectObject(raw, path);
  onlyKeys(obj, ['builtin', 'custom', ...extraKeys], path);
  const layer: LayerRules = {};
  let defined: string[] = [];
  if ('builtin' in obj) layer.builtin = validateBuiltin(obj.builtin, at(path, 'builtin'));
  if ('custom' in obj) {
    const custom = validateCustom(obj.custom, at(path, 'custom'), inherited);
    layer.custom = custom.list;
    defined = custom.defined;
  }
  return { layer, defined };
}

/**
 * Check a parsed ssh_rules.json and return a clean copy (unknown keys never survive).
 * Throws an Error whose message names the JSON path of the first problem.
 */
export function validateRulesFile(raw: unknown): RulesFile {
  const top = expectObject(raw, '$');
  onlyKeys(top, ['version', 'defaults', 'groups', 'hosts'], '$');
  for (const key of ['version', 'defaults', 'groups', 'hosts']) {
    if (!(key in top)) fail(at('$', key), 'is missing');
  }
  if (top.version !== RULES_FILE_VERSION) fail('$.version', `must be ${RULES_FILE_VERSION}`);

  const defaults = validateLayer(top.defaults, '$.defaults', new Set());
  const fromDefaults = new Set(defaults.defined);

  const groupsRaw = expectObject(top.groups, '$.groups');
  const groupCount = Object.keys(groupsRaw).length;
  if (groupCount > MAX_GROUPS) fail('$.groups', `holds ${groupCount} rule groups, over the limit of ${MAX_GROUPS}`);
  const groups: Record<string, LayerRules> = Object.create(null);
  const groupDefined = new Map<string, string[]>();
  for (const [name, value] of Object.entries(groupsRaw)) {
    const p = at('$.groups', name);
    if (!NAME_RE.test(name)) fail(p, 'group names are letters, digits, _ . -, 1 to 64 characters, starting with a letter or digit');
    const v = validateLayer(value, p, fromDefaults);
    groups[name] = v.layer;
    groupDefined.set(name, v.defined);
  }

  const hostsRaw = expectObject(top.hosts, '$.hosts');
  const hosts: Record<string, HostEntry> = Object.create(null);
  for (const [name, value] of Object.entries(hostsRaw)) {
    const p = at('$.hosts', name);
    if (!isValidHostName(name)) {
      fail(p, `host names are 1 to ${MAX_HOST_NAME} characters without control characters or ", with no space at the start or end, and not __proto__`);
    }
    const obj = expectObject(value, p);
    let group: string | undefined;
    if ('group' in obj) {
      group = expectString(obj.group, at(p, 'group'));
      if (!Object.prototype.hasOwnProperty.call(groups, group)) fail(at(p, 'group'), `names group "${group}", which is not defined under $.groups`);
    }
    const inherited = new Set([...fromDefaults, ...(group === undefined ? [] : groupDefined.get(group) ?? [])]);
    const v = validateLayer(obj, p, inherited, ['group', 'gatewayHost']);
    const entry: HostEntry = {};
    if (group !== undefined) entry.group = group;
    if ('gatewayHost' in obj) entry.gatewayHost = expectBoolean(obj.gatewayHost, at(p, 'gatewayHost'));
    hosts[name] = { ...entry, ...v.layer };
  }

  return { version: 1, defaults: defaults.layer, groups, hosts };
}

// ---------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------

/** A built-in rule's label: the text findForbiddenRule returns for it. */
export function builtinLabel(id: BuiltinRuleId): string {
  return builtinRuleLabel(id);
}

function own<T>(map: Record<string, T>, key: string | null): T | undefined {
  return key !== null && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

function merge(layers: Array<{ rules: LayerRules; source: RuleSource }>): EffectiveRule[] {
  const builtins = new Map<BuiltinRuleId, EffectiveRule>();
  for (const id of BUILTIN_RULE_IDS) {
    builtins.set(id, { id, kind: 'builtin', label: builtinLabel(id), enabled: true, source: { layer: 'default' } });
  }
  const custom = new Map<string, EffectiveRule>();
  for (const { rules, source } of layers) {
    for (const [id, enabled] of Object.entries(rules.builtin ?? {})) {
      const rule = builtins.get(id as BuiltinRuleId);
      if (rule === undefined || typeof enabled !== 'boolean') continue;
      rule.enabled = enabled;
      rule.source = source;
    }
    for (const entry of rules.custom ?? []) {
      const existing = custom.get(entry.id);
      if ('kind' in entry) {
        // A redefinition is a validation error; if one reached here anyway, keep the
        // first definition rather than let a lower layer rewrite it.
        if (existing !== undefined) continue;
        const rule: EffectiveRule = { id: entry.id, kind: entry.kind, label: entry.label, enabled: entry.enabled, source };
        if (entry.kind === 'command') rule.pattern = entry.pattern;
        else rule.path = entry.path;
        custom.set(entry.id, rule);
      } else if (existing !== undefined) {
        existing.enabled = entry.enabled;
        existing.source = source;
      }
    }
  }
  return [...builtins.values(), ...custom.values()];
}

/**
 * The rules in force for `host`: built-ins all on, then the defaults, the host's group
 * (if it has one) and the host laid over in turn. A host not in the file gets the
 * defaults; `null` means no host (the defaults alone).
 */
export function effectiveRules(file: RulesFile, host: string | null): EffectiveRules {
  const hostEntry = own(file.hosts, host);
  const group = hostEntry?.group ?? null;
  const groupEntry = own(file.groups, group);
  const layers: Array<{ rules: LayerRules; source: RuleSource }> = [{ rules: file.defaults, source: { layer: 'default' } }];
  if (groupEntry !== undefined && group !== null) layers.push({ rules: groupEntry, source: { layer: 'group', name: group } });
  if (hostEntry !== undefined && host !== null) layers.push({ rules: hostEntry, source: { layer: 'host', name: host } });
  return { host, group: groupEntry === undefined ? null : group, rules: merge(layers) };
}

/**
 * The rules a group's hosts start from (defaults, then the group), for the gateway's
 * group views. An unknown group name, or null, gives the defaults with group null.
 */
export function groupEffectiveRules(file: RulesFile, group: string | null): EffectiveRules {
  const groupEntry = own(file.groups, group);
  const layers: Array<{ rules: LayerRules; source: RuleSource }> = [{ rules: file.defaults, source: { layer: 'default' } }];
  if (groupEntry !== undefined && group !== null) layers.push({ rules: groupEntry, source: { layer: 'group', name: group } });
  return { host: null, group: groupEntry === undefined ? null : group, rules: merge(layers) };
}

/**
 * Whether the fixed protection applies to `host` under a loaded file: it is marked as the
 * gateway's own machine, or its name is unknown (then it may be).
 */
function fixedProtectionApplies(file: RulesFile, host: string | null): boolean {
  return host === null || own(file.hosts, host)?.gatewayHost === true;
}

function allBuiltinsOn(host: string | null): EffectiveRules {
  return { host, group: null, rules: merge([]) };
}

// ---------------------------------------------------------------------------
// Wording
// ---------------------------------------------------------------------------

function sourceText(source: RuleSource): string {
  switch (source.layer) {
    case 'default': return 'the default list';
    case 'group': return `group "${source.name}"`;
    case 'host': return `host "${source.name}"`;
    case 'fixed': return 'the fixed gateway protection';
  }
}

/** The refusal for a rule from the rule set. */
export function refusalText(rule: EffectiveRule): string {
  return `Refused by SSH rule "${rule.id}" (from ${sourceText(rule.source)}): ${rule.label}. ` +
    'The gateway admin can change this rule on the admin page (SSH rules tab) or in ssh_rules.json.';
}

/** The refusal for a write under one of the gateway's own protected paths. */
export function protectedPathRefusal(prefix: string): string {
  return `Refused by SSH rule "${PROTECTED_PATHS_RULE_ID}" (from the fixed gateway protection): ` +
    `writing to the gateway's own config, state or install folder (${prefix}). This rule cannot be switched off.`;
}

// ---------------------------------------------------------------------------
// Matching (used by the policy engine)
// ---------------------------------------------------------------------------

/**
 * The readings a path is matched in: as given, lexically normalized, and the Windows
 * reading lowercased — the three findNeverAllowedWriteTarget uses.
 */
export function pathReadings(path: string): string[] {
  const readings = [path, normalizeRemotePath(path), normalizeRemotePathForWindows(path).toLowerCase()];
  return [...new Set(readings)];
}

/** A prefix rule, its readings computed once. */
export interface PrefixMatcher {
  prefix: string;
  readings: string[];
  /**
   * Every ancestor directory of the prefix (`/`, `/var`, `/var/lib` for
   * `/var/lib/patchbay`; `c:`, `c:/`, … for a drive path), each with and without a
   * trailing `/`, from the normalized and the Windows-lowercased readings: moving or
   * deleting an ancestor moves the folder too.
   */
  ancestors: ReadonlySet<string>;
  /** For a drive path, the lowercase path without its drive (`/data/app`), which a target may start with; else null. */
  driveless: string | null;
  /** The components of every spelling of the path from its root, for wildcard words. */
  spellings: string[][];
}

/**
 * Other spellings of a drive path: without the drive letter (`\\Data\\App`), and as Git
 * Bash, Cygwin and WSL write it (`/c/Data`, `/cygdrive/c/Data`, `/mnt/c/Data`). In
 * lowercase, for the Windows reading. A bare `/c` is left out: it is a cmd switch.
 */
function driveSpellings(prefix: string): { readings: string[]; ancestors: string[]; driveless: string | null; roots: string[] } {
  const reading = normalizeRemotePathForWindows(prefix).toLowerCase();
  if (!/^[a-z]:/.test(reading)) return { readings: [], ancestors: [], driveless: null, roots: [] };
  const letter = reading[0];
  const rest = reading.slice(2);
  // Above the folder in each spelling; `/`, `/mnt` and `/cygdrive` only as the drive's own root `/`.
  const mounts = [`/${letter}`, `/cygdrive/${letter}`, `/mnt/${letter}`];
  const above = ancestorsOf(rest).filter((dir) => dir !== '/');
  const ancestors = ['/', ...above, ...mounts.flatMap((m) => [m, `${m}/`, ...above.map((dir) => m + dir)])].filter((dir) => dir !== `/${letter}`);
  // `/c/data/app` is part of the two longer forms.
  return { readings: [`/${letter}${rest}`], ancestors, driveless: rest === '/' ? null : rest, roots: ['', ...mounts].map((m) => m + rest) };
}

function ancestorsOf(normalized: string): string[] {
  const out: string[] = [];
  const drive = /^[A-Za-z]:/.exec(normalized)?.[0];
  const root = drive !== undefined ? `${drive}/` : normalized.startsWith('/') ? '/' : null;
  if (root === null) return out;
  const parts = normalized.slice(root.length).split('/').filter((x) => x !== '');
  out.push(root);
  if (drive !== undefined) out.push(drive);
  for (let i = 1; i < parts.length; i++) {
    const dir = root + parts.slice(0, i).join('/');
    out.push(dir, `${dir}/`);
  }
  return out;
}

export function prefixMatcher(prefix: string): PrefixMatcher {
  const drive = driveSpellings(prefix);
  const ancestors = new Set<string>([
    ...ancestorsOf(normalizeRemotePath(prefix)),
    ...ancestorsOf(normalizeRemotePathForWindows(prefix).toLowerCase()),
    ...drive.ancestors,
  ]);
  const spellings = [...new Set([normalizeRemotePath(prefix), normalizeRemotePathForWindows(prefix).toLowerCase(), ...drive.roots])]
    .map((path) => path.split('/').filter((c) => c !== ''));
  return { prefix, readings: [...pathReadings(prefix), ...drive.readings], ancestors, driveless: drive.driveless, spellings };
}

/**
 * Whether any reading of `target` starts with any reading of the prefix. No boundary:
 * `/srv/backup2` sits under `/srv/backup`, over-refusal in the fail-closed direction.
 */
export function prefixMatches(matcher: PrefixMatcher, targetReadings: readonly string[]): boolean {
  return targetReadings.some((t) => matcher.readings.some((p) => t.startsWith(p)));
}

/** Effective rules ready to run on: regexes compiled once per loaded file. */
export interface RuleSnapshot {
  readonly effective: EffectiveRules;
  readonly builtinEnabled: ReadonlyMap<BuiltinRuleId, EffectiveRule>;
  /** The enabled custom `command` rules, matched in a time budget (command-matcher.ts). */
  readonly commandMatcher: CommandMatcher<EffectiveRule>;
  /** The enabled custom `write-path` rules, checked like the fixed protection. */
  readonly pathRules: ReadonlyArray<{ rule: EffectiveRule; matcher: PrefixMatcher }>;
  /**
   * The paths the fixed protection covers on this host; empty when it does not apply. Every
   * part of the fixed protection reads this list, so the decision is made in one place.
   */
  readonly protectedPaths: ReadonlyArray<PrefixMatcher>;
}

function compileSnapshot(effective: EffectiveRules, protectedPaths: ReadonlyArray<PrefixMatcher>, log: (m: string) => void): RuleSnapshot {
  const builtinEnabled = new Map<BuiltinRuleId, EffectiveRule>();
  const commandRules: Array<{ item: EffectiveRule; id: string; re: RegExp }> = [];
  const pathRules: Array<{ rule: EffectiveRule; matcher: PrefixMatcher }> = [];
  for (const rule of effective.rules) {
    if (rule.kind === 'builtin') {
      if (rule.enabled) builtinEnabled.set(rule.id as BuiltinRuleId, rule);
    } else if (!rule.enabled) {
      continue;
    } else if (rule.kind === 'command') {
      // Validated already; a throw here propagates to the loader, which treats the
      // file as invalid.
      commandRules.push({ item: rule, id: rule.id, re: new RegExp(rule.pattern ?? '') });
    } else {
      pathRules.push({ rule, matcher: prefixMatcher(rule.path ?? '') });
    }
  }
  return { effective, builtinEnabled, commandMatcher: new CommandMatcher(commandRules, log), pathRules, protectedPaths };
}

const NO_COMMAND_RULES = new CommandMatcher<EffectiveRule>([], () => {});

/**
 * The same snapshot with the SSH rules lifted, for a call the gateway marked `rulesOff`
 * (call-meta.ts): no built-ins, no custom command or write-path rules. The fixed
 * protection of the gateway's own paths (`protectedPaths`) stays as it is.
 */
export function withoutRules(s: RuleSnapshot): RuleSnapshot {
  return { effective: s.effective, builtinEnabled: new Map(), commandMatcher: NO_COMMAND_RULES, pathRules: [], protectedPaths: s.protectedPaths };
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export class RuleSetProvider {
  private readonly file: string | undefined;
  private readonly host: string | null;
  private readonly protectedList: string[];
  private readonly protectedMatchers: PrefixMatcher[];
  private readonly log: (m: string) => void;
  /** The stat key (mtime:size, or 'missing') of the last read attempt. */
  private lastKey: string | null = null;
  private lastGood: RuleSnapshot | null = null;
  private active: RuleSnapshot;

  /**
   * `file` is re-read when its mtime or size changes. `rules` installs a fixed, already
   * parsed file instead (tests and previews); it is validated the same way, and an
   * invalid one throws.
   */
  constructor(opts: { file?: string; host?: string; protectedPaths?: string[]; log?: (m: string) => void; rules?: RulesFile }) {
    this.file = opts.file;
    this.host = opts.host === undefined || opts.host.trim() === '' ? null : opts.host;
    this.protectedList = [...(opts.protectedPaths ?? [])];
    for (const p of this.protectedList) {
      if (typeof p !== 'string' || !ABSOLUTE_PATH_RE.test(p)) {
        throw new OperatorError(`ssh-mcp: protected path ${JSON.stringify(p)} must be an absolute path`);
      }
    }
    this.protectedMatchers = this.protectedList.map(prefixMatcher);
    this.log = opts.log ?? ((m) => console.error(m));
    this.active = this.unloadedSnapshot();
    if (opts.rules !== undefined) {
      const file = validateRulesFile(opts.rules);
      this.active = this.loadedSnapshot(file);
      this.lastGood = this.active;
      this.lastKey = 'fixed';
    }
  }

  /** The rules in force now, re-reading the file if it changed. */
  current(): EffectiveRules {
    return this.snapshot().effective;
  }

  /** The rules of a validated file for this host, with the fixed protection when it applies. */
  private loadedSnapshot(file: RulesFile): RuleSnapshot {
    return compileSnapshot(effectiveRules(file, this.host), fixedProtectionApplies(file, this.host) ? this.protectedMatchers : [], this.log);
  }

  /** Before any valid file was loaded: every built-in rule on, and the fixed protection applies. */
  private unloadedSnapshot(): RuleSnapshot {
    return compileSnapshot(allBuiltinsOn(this.host), this.protectedMatchers, this.log);
  }

  /** The gateway's own paths as configured; snapshot().protectedPaths says whether they apply now. */
  protectedPaths(): string[] {
    return [...this.protectedList];
  }

  /** The compiled rules in force now. Never throws: any failure keeps a fail-closed answer. */
  snapshot(): RuleSnapshot {
    if (this.lastKey === 'fixed' || this.file === undefined) return this.active;
    try {
      this.refresh(this.file);
    } catch (err) {
      // Unreachable by design; if it happens, keep what is active (all built-ins on or
      // the last good rules) rather than throw into the policy engine.
      this.log(`ssh-mcp: SSH rules: unexpected error, keeping the current rules: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.active;
  }

  private refresh(file: string): void {
    let key: string;
    let size: number;
    try {
      const st = statSync(file);
      size = st.size;
      key = `${st.mtimeMs}:${st.size}`;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        if (this.lastKey === 'missing') return;
        this.lastKey = 'missing';
        if (this.lastGood !== null) {
          // Deleted after a good load: treated like a broken file (ruling R12). The
          // admin's custom rules and overrides stay in force until a file is back.
          this.active = this.lastGood;
          this.log(`ssh-mcp: WARNING: SSH rules file ${file} has disappeared. This host is running on the LAST GOOD COPY ` +
            'of the rules loaded earlier (custom rules and overrides included) until the file is restored.');
          return;
        }
        this.active = this.unloadedSnapshot();
        this.log(`ssh-mcp: SSH rules file ${file} not found: every built-in rule is on, no custom rules.`);
        return;
      }
      this.failed(`stat:${code ?? 'error'}`, file, err);
      return;
    }
    if (key === this.lastKey) return;

    try {
      if (size > MAX_RULES_FILE_BYTES) throw new Error(`is ${size} bytes, over the 256 KiB limit`);
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch (err) {
        // Not remembered as this version of the file: chmod and chown change neither its
        // time nor its size, so the next command tries again.
        this.failed(`read:${(err as NodeJS.ErrnoException).code ?? 'error'}`, file, err);
        return;
      }
      if (Buffer.byteLength(text, 'utf8') > MAX_RULES_FILE_BYTES) throw new Error('is over the 256 KiB limit');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        throw new Error(`is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
      const valid = validateRulesFile(parsed);
      const snapshot = this.loadedSnapshot(valid);
      this.lastKey = key;
      this.lastGood = snapshot;
      this.active = snapshot;
    } catch (err) {
      this.failed(key, file, err);
    }
  }

  private failed(key: string, file: string, err: unknown): void {
    if (key === this.lastKey) return;
    this.lastKey = key;
    const why = err instanceof Error ? err.message : String(err);
    if (this.lastGood !== null) {
      this.active = this.lastGood;
      this.log(`ssh-mcp: SSH rules file ${file} could not be used (${why}); keeping the last good rules.`);
    } else {
      this.active = this.unloadedSnapshot();
      this.log(`ssh-mcp: SSH rules file ${file} could not be used (${why}); every built-in rule is on, no custom rules.`);
    }
  }
}

/**
 * The provider the environment asks for, or null when neither PATCHBAY_SSH_RULES_FILE
 * nor PATCHBAY_SSH_PROTECTED_PATHS is set (then ssh-mcp is exactly upstream's).
 * Throws on a malformed PATCHBAY_SSH_PROTECTED_PATHS: the gateway asked for a
 * protection that cannot be honoured, so the server must not start without it.
 */
export function ruleSetFromEnv(env: NodeJS.ProcessEnv, log?: (m: string) => void): RuleSetProvider | null {
  const file = env.PATCHBAY_SSH_RULES_FILE;
  const rawProtected = env.PATCHBAY_SSH_PROTECTED_PATHS;
  const hasFile = file !== undefined && file !== '';
  const hasProtected = rawProtected !== undefined && rawProtected !== '';
  if (!hasFile && !hasProtected) return null;

  let protectedPaths: string[] = [];
  if (hasProtected) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawProtected);
    } catch {
      throw new OperatorError('PATCHBAY_SSH_PROTECTED_PATHS must be a JSON array of absolute paths (it is not valid JSON)');
    }
    if (!Array.isArray(parsed) || parsed.some((p) => typeof p !== 'string' || !ABSOLUTE_PATH_RE.test(p))) {
      throw new OperatorError('PATCHBAY_SSH_PROTECTED_PATHS must be a JSON array of absolute paths');
    }
    protectedPaths = parsed as string[];
  }
  return new RuleSetProvider({
    file: hasFile ? file : undefined,
    host: env.PATCHBAY_SSH_HOST,
    protectedPaths,
    log,
  });
}
