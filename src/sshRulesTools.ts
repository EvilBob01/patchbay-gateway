// The gateway's own tools for AI callers to read and, when an admin permits it,
// change the SSH command rules (sshRules.ts, config/ssh_rules.json):
//
//   patchbay<sep>ssh_rules_list  the rules in force per layer, and the lock.
//   patchbay<sep>ssh_rules_set   one change to the default list or one group.
//
// They exist only while a bundled ssh-mcp backend is configured. list follows
// the normal tool policy. set needs all of:
//   1. an allow that names it outright, "patchbay/ssh_rules_set": "*" and
//      "patchbay/*" are not enough, nor is having no policy file;
//   2. the admin lock "allow AI rule edits" open (adminLocks.ts), checked first
//      and again inside the save, right before the file is replaced;
//   3. a valid rules file on disk, with the gateway's own machine marked in it.
//      Until then ssh-mcp protects every bundled host, and an AI caller's save
//      must never be what ends that;
//   4. a result the bundled rule set accepts, with the host entries untouched.
// Every refusal of set is audited (recordSshRulesRefused).
//
// tools/call reaches handleSshRulesTool directly (toolHandlers.ts) or through
// call_write / call_read (lazyTools.ts); all checks live in the handler, so both
// routes get the same ones. call_read never runs set.
//
// Descriptions and schemas are static: they do not depend on the lock, the
// rules or the hosts, so a client that pins tool definitions sees no change.
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import { readFile } from 'fs/promises';
import { isDeepStrictEqual } from 'util';
import { isAiRuleEditUnlocked, readLocks } from './adminLocks.js';
import { recordSshRulesRefused } from './audit.js';
import { currentActiveServersConfig, currentSeparator, toolToClientMap } from './backends.js';
import { isBundledSshMcp } from './bundledSshMcp.js';
import { StaleRevisionError } from './fileRevision.js';
import type { CallerIdentity } from './identity.js';
import { GATEWAY_PREFIX, gatewayToolName } from './lazy.js';
import { logger } from './logger.js';
import { gatewayError } from './mcpErrors.js';
import { workingConfigPath } from './paths.js';
import { AUTHZ_DENIED_CODE, currentPolicy, type AuthzDecision, type CompiledPolicy } from './policy.js';
import { selfHostArg } from './selfHost.js';
import { SshRulesValidationError, diffRules, hostEntry, readSshRules, readSshRulesView, ruleSetModule, writeSshRules,
  type CustomRef, type CustomRule, type EffectiveRule, type LayerRules, type RulesFile } from './sshRules.js';
import type { ToolCallAuditCtx } from './toolCall.js';
import { mayUse } from './toolViews.js';
import { visibleText } from './visibleText.js';

export type SshRulesAction = 'ssh_rules_list' | 'ssh_rules_set';
const ACTIONS: readonly SshRulesAction[] = ['ssh_rules_list', 'ssh_rules_set'];

const SET_ACTIONS = ['enable_builtin', 'disable_builtin', 'add_custom', 'update_custom', 'remove_custom'] as const;
type SetAction = typeof SET_ACTIONS[number];

export const sshRulesToolName = (action: SshRulesAction, separator: string) => `${GATEWAY_PREFIX}${separator}${action}`;

const NOTHING_CHANGED = 'Nothing was changed.';
const LOCKED_MESSAGE = 'AI rule edits are locked. The gateway admin must unlock them on the admin page (SSH rules tab) '
  + `before rules can be changed this way. ${NOTHING_CHANGED}`;
const NO_FILE_MESSAGE = 'There is no valid SSH rules file yet. The gateway admin must save the rules once on the admin page '
  + `(SSH rules tab) first. ${NOTHING_CHANGED}`;
const NOT_MARKED_MESSAGE = "The gateway's own machine is not marked in the SSH rules. The gateway admin must mark it on the "
  + `admin page (SSH rules tab) first. ${NOTHING_CHANGED}`;

/** The two tools' definitions. Static on purpose (see the top of the file). */
export function renderSshRulesTools(separator: string): Tool[] {
  return [
    {
      name: sshRulesToolName('ssh_rules_list', separator),
      description: 'List the SSH command rules the gateway admin has set (default list, rule groups, hosts) and whether AI rule edits are currently allowed.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'List SSH command rules', readOnlyHint: true, openWorldHint: false },
    },
    {
      name: sshRulesToolName('ssh_rules_set', separator),
      description: 'Change one SSH command rule for the default list or one rule group, as the user directs. Works only while the gateway admin has unlocked AI rule edits on the admin page.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', pattern: '^(defaults|group:.+)$', description: '"defaults" for the default list, or "group:<name>" for an existing rule group.' },
          action: { type: 'string', enum: [...SET_ACTIONS], description: 'What to do with the rule.' },
          rule_id: { type: 'string', description: 'The rule\'s id. For add_custom, a new one: lowercase letters, digits and "-".' },
          kind: { type: 'string', enum: ['command', 'write-path'], description: 'Custom rules: refuse commands matching a pattern, or writes under a path.' },
          pattern: { type: 'string', description: 'Custom rules of kind "command": a regular expression.' },
          path: { type: 'string', description: 'Custom rules of kind "write-path": an absolute path.' },
          label: { type: 'string', description: 'Custom rules: one line saying what the rule refuses.' },
          enabled: { type: 'boolean', description: 'Custom rules: on or off (add_custom: default on). In a group, update_custom with only this switches a rule from the default list for that group.' },
        },
        required: ['scope', 'action', 'rule_id'],
        additionalProperties: false,
      },
      annotations: { title: 'Change an SSH command rule', readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
  ];
}

/** Whether the tools exist at all: a bundled ssh-mcp backend is configured and active. */
const available = (): boolean => Object.values(currentActiveServersConfig).some(isBundledSshMcp);

/**
 * The action behind a tool name (`patchbay<sep>ssh_rules_set`) or a call_read /
 * call_write ref (`patchbay/ssh_rules_set`); undefined for anything else, and
 * while the tools do not exist.
 */
export function sshRulesActionOf(name: string): SshRulesAction | undefined {
  const action = ACTIONS.find(a => name === sshRulesToolName(a, currentSeparator) || name === `${GATEWAY_PREFIX}/${a}`);
  return action && available() ? action : undefined;
}

/** The tool policy's answer, with set's need for an explicit allow. */
function decide(policy: CompiledPolicy, action: SshRulesAction, identity: CallerIdentity): AuthzDecision {
  const request = { identity, backend: GATEWAY_PREFIX, tool: action };
  const decision = policy.decide(request);
  if (action === 'ssh_rules_set' && decision.allowed && !policy.explicitlyAllows(request)) {
    return { allowed: false, rule: decision.rule, reason: `needs an explicit "${GATEWAY_PREFIX}/${action}" allow` };
  }
  return decision;
}

/** The tools this caller gets in tools/list. */
export function visibleSshRulesTools(policy: CompiledPolicy, identity: CallerIdentity): Tool[] {
  if (!available()) return [];
  const allowed = ACTIONS.filter(a => decide(policy, a, identity).allowed).map(a => sshRulesToolName(a, currentSeparator));
  return renderSshRulesTools(currentSeparator).filter(t => allowed.includes(t.name));
}

/** Throws the usual denial unless this caller may use the tool; a denied set is audited as not-granted too. */
export async function authorizeSshRulesTool(action: SshRulesAction, identity: CallerIdentity, audit: ToolCallAuditCtx = {}): Promise<CompiledPolicy> {
  const name = sshRulesToolName(action, currentSeparator);
  audit.backend = GATEWAY_PREFIX;
  audit.toolKey = name;
  const policy = await currentPolicy();
  const decision = decide(policy, action, identity);
  audit.authz = decision;
  if (!decision.allowed) {
    logger.warn(`Denied tools/call '${name}' for ${identity.kind}:${identity.username} -- ${decision.rule}: ${decision.reason}`);
    if (action === 'ssh_rules_set') recordSshRulesRefused({ identity, reason: 'not-granted', detail: `${decision.rule}: ${decision.reason}` });
    throw gatewayError(AUTHZ_DENIED_CODE, `Tool "${name}" is not permitted for this caller.`
      + (action === 'ssh_rules_set' ? ` The gateway admin must allow "${GATEWAY_PREFIX}/${action}" by name in the tool policy.` : ''));
  }
  return policy;
}

/** call_read on set, by a caller who may use set: refused and audited. Always throws. */
export function refuseSetThroughRead(identity: CallerIdentity, metaName: string): never {
  recordSshRulesRefused({ identity, reason: 'invalid', detail: `${GATEWAY_PREFIX}/ssh_rules_set called through call_read, which only runs read tools` });
  throw gatewayError(-32602, `${GATEWAY_PREFIX}/ssh_rules_set is a write tool; ${metaName} only runs read tools. `
    + `Use ${gatewayToolName('call_write', currentSeparator)} for it.`);
}

/** Run one of the two tools for a caller: every check, then the work. */
export async function handleSshRulesTool(action: SshRulesAction, args: unknown, identity: CallerIdentity, audit: ToolCallAuditCtx = {}): Promise<CallToolResult> {
  const policy = await authorizeSshRulesTool(action, identity, audit);
  return action === 'ssh_rules_list' ? listRules(policy, identity) : setRule(args, identity);
}

const text = (t: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

/**
 * May this caller know the backend exists? As in tools/list: only when it may
 * use one of its tools. A backend that has listed no tools (down, or all held
 * for review) is shown to callers with a whole-backend allow.
 */
function mayKnowBackend(policy: CompiledPolicy, identity: CallerIdentity, backend: string): boolean {
  const own = [...toolToClientMap.values()].filter(v => v.client.name === backend);
  return own.length ? own.some(v => mayUse(policy, identity, backend, v.toolInfo.name)) : policy.decideBackend({ identity, backend }).allowed;
}

async function listRules(policy: CompiledPolicy, identity: CallerIdentity): Promise<CallToolResult> {
  let rs;
  try {
    rs = ruleSetModule();
  } catch {
    return text('The SSH rules are unavailable on this gateway: its bundled ssh-mcp is not built. Tell the gateway admin.', true);
  }
  const { file, fileMissing, neverValid } = await readSshRulesView();
  const { locked, relockAt } = readLocks().aiRuleEdits;
  const rulesFile = !file ? 'invalid' : fileMissing && !neverValid ? 'missing' : neverValid ? 'none' : 'ok';
  const note = {
    ok: undefined,
    none: 'No rules file has been saved yet: every built-in rule is on.',
    missing: 'The rules file is missing; hosts keep running on the last good copy, shown here.',
    invalid: 'The rules file is invalid, so its rules cannot be shown; hosts keep their last good rules, or every built-in rule. The gateway admin must fix it.',
  }[rulesFile];
  const hosts = Object.entries(currentActiveServersConfig)
    .filter(([name, conf]) => isBundledSshMcp(conf) && mayKnowBackend(policy, identity, name))
    .map(([name]) => {
      const entry = file ? hostEntry(file, name) : undefined;
      return {
        name,
        group: entry?.group ?? null,
        gatewayHost: file ? entry?.gatewayHost === true : null,
        // Only what the host sets itself; the rest is its group's list, or the defaults.
        hostRules: file ? rs.effectiveRules(file, name).rules.filter(r => r.source.layer === 'host') : null,
      };
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const groups: Record<string, EffectiveRule[]> = {};
  // A group none of the caller's hosts use is left out like the hosts it is for,
  // except for a caller who holds the grant to change groups.
  const allGroups = policy.explicitlyAllows({ identity, backend: GATEWAY_PREFIX, tool: 'ssh_rules_set' });
  if (file) for (const name of Object.keys(file.groups)) {
    if (allGroups || hosts.some(h => h.group === name)) groups[name] = rs.groupEffectiveRules(file, name).rules;
  }
  return text(JSON.stringify({
    aiRuleEdits: { locked, relockAt },
    rulesFile,
    ...(note ? { note } : {}),
    defaults: file ? rs.groupEffectiveRules(file, null).rules : null,
    groups: file ? groups : null,
    hosts,
    about: "Each list holds the rules in force at that layer. A host follows its group's list (the defaults without a group), with its own hostRules on top.",
  }, null, 1));
}

// ---------------------------------------------------------------------------
// set
// ---------------------------------------------------------------------------

/** A refusal of set: the message for the caller, and the audit's detail when the message may repeat input. */
class Refused extends Error {
  constructor(readonly reason: 'locked' | 'invalid', message: string, readonly detail: string = message) { super(message); }
}
const invalid = (message: string): never => { throw new Refused('invalid', `${message} ${NOTHING_CHANGED}`); };

const TEXT_FIELDS = ['scope', 'action', 'rule_id', 'kind', 'pattern', 'path', 'label'] as const;
const CUSTOM_FIELDS = ['kind', 'pattern', 'path', 'label', 'enabled'] as const;
/** Input longer than this is named, not repeated, in a message. */
const MAX_ECHO = 64;
const MAX_MESSAGE = 500;

/** A validator message made safe to return: no long input repeated, no host named. */
function safeMessage(message: string, args: Record<string, unknown>): string {
  // The change itself is in the defaults or a group; an error at a host means the
  // id is in use there. The path names the host, which the caller may not see.
  if (message.startsWith('ssh_rules.json $.hosts')) {
    return 'A host has its own entry for this rule_id, which conflicts with this change. Only the gateway admin can change host entries.';
  }
  let out = message;
  const long = TEXT_FIELDS.flatMap(f => {
    const v = args[f];
    return typeof v === 'string' && v.length > MAX_ECHO ? [[f, v], [f, JSON.stringify(v).slice(1, -1)]] : [];
  }).sort((a, b) => b[1].length - a[1].length);
  for (const [field, value] of long) out = out.split(value).join(`<${field}>`);
  out = visibleText(out);
  return out.length > MAX_MESSAGE ? `${out.slice(0, MAX_MESSAGE)}…` : out;
}

/** The argument a validator message is about, from its JSON path; rule_id for a rule as a whole. */
function fieldOf(message: string): string {
  const key = /^ssh_rules\.json \$\S*\.custom\[\d+\]\.(kind|pattern|path|label|enabled): /.exec(message);
  return key ? key[1] : 'rule_id';
}

/** The refusal for a change the shared validator turned down. */
function notValid(e: unknown, args: Record<string, unknown>): Refused {
  const message = (e as Error)?.message || String(e);
  return new Refused('invalid', `The change is not valid: ${safeMessage(message, args)} ${NOTHING_CHANGED}`,
    `The change is not valid: ${fieldOf(message)}`);
}

/** The arguments, checked against the tool's own schema (clients need not have done so). */
function parseArgs(raw: unknown): { args: Record<string, unknown>; action: SetAction; id: string; group: string | null } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) invalid('The arguments must be an object with scope, action and rule_id.');
  const args = raw as Record<string, unknown>;
  const known: readonly string[] = [...TEXT_FIELDS, 'enabled'];
  if (Object.keys(args).some(k => !known.includes(k))) invalid(`There is an unknown argument (allowed: ${known.join(', ')}).`);
  const action = SET_ACTIONS.find(a => a === args.action) ?? invalid(`action must be one of ${SET_ACTIONS.join(', ')}.`);
  if (typeof args.rule_id !== 'string' || !args.rule_id) invalid('rule_id must be a non-empty string.');
  const { scope } = args;
  if (typeof scope !== 'string' || (scope !== 'defaults' && !scope.startsWith('group:'))) {
    invalid('scope must be "defaults" or "group:<name>". Hosts can only be changed by the gateway admin.');
  }
  if (action !== 'add_custom' && action !== 'update_custom') {
    const extra = CUSTOM_FIELDS.filter(f => f in args);
    if (extra.length) invalid(`${extra.join(', ')} can only be used with add_custom and update_custom.`);
  }
  return { args, action, id: args.rule_id as string, group: scope === 'defaults' ? null : (scope as string).slice('group:'.length) };
}

/** `layer` with the change made. Rule content is not checked here: the shared validator does that. */
function changeLayer(layer: LayerRules, action: SetAction, id: string, args: Record<string, unknown>): LayerRules {
  if (action === 'enable_builtin' || action === 'disable_builtin') {
    return { ...layer, builtin: { ...layer.builtin, [id]: action === 'enable_builtin' } };
  }
  const given = Object.fromEntries(CUSTOM_FIELDS.filter(f => f in args).map(f => [f, args[f]]));
  const custom: Array<CustomRule | CustomRef> = [...(layer.custom ?? [])];
  const index = custom.findIndex(r => r.id === id);
  const existing = custom[index];
  const withCustom = (list: unknown[]): LayerRules => {
    const { custom: _old, ...rest } = layer;
    return list.length ? { ...rest, custom: list as LayerRules['custom'] } : rest;
  };

  if (action === 'remove_custom') {
    if (!existing) invalid('rule_id names no custom rule set in this scope.');
    return withCustom(custom.filter(r => r.id !== id));
  }
  if (action === 'add_custom') {
    // Without a kind, {id, enabled} would read as a switch for an inherited rule.
    if (!('kind' in given)) invalid('add_custom needs kind, label, and pattern (kind "command") or path (kind "write-path").');
    return withCustom([...custom, { id, enabled: true, ...given }]);
  }
  if (!Object.keys(given).length) invalid(`update_custom needs at least one of ${CUSTOM_FIELDS.join(', ')}.`);
  if (existing && 'kind' in existing) {
    const next: Record<string, unknown> = { ...existing, ...given };
    // A new kind drops the old kind's own field.
    if (next.kind !== existing.kind) for (const f of ['pattern', 'path']) if (!(f in given)) delete next[f];
    return withCustom(custom.map((r, i) => (i === index ? next : r)));
  }
  // Not defined in this scope: it can only be switched on or off here.
  if (Object.keys(given).some(f => f !== 'enabled')) {
    invalid('rule_id names no custom rule defined in this scope. A rule from the default list can only be switched for a group, with enabled alone.');
  }
  const ref = { id, enabled: given.enabled };
  return withCustom(existing ? custom.map((r, i) => (i === index ? ref : r)) : [...custom, ref]);
}

/** Whether a bundled backend, running or only configured, is this gateway's own machine and not marked so. */
async function gatewayHostUnmarked(file: RulesFile): Promise<boolean> {
  // The config on disk too: it has the inactive backends, which an admin can switch on later.
  let stored: unknown;
  try {
    stored = JSON.parse(await readFile(workingConfigPath('mcp_server.json'), 'utf-8'))?.mcpServers;
  } catch { /* refused below */ }
  if (typeof stored !== 'object' || stored === null) {
    return invalid("The gateway's configuration could not be read, so it is not known whether its own machine is marked in the SSH rules. Tell the gateway admin.");
  }
  return [...Object.entries<any>(currentActiveServersConfig), ...Object.entries<any>(stored)]
    .some(([name, conf]) => isBundledSshMcp(conf) && selfHostArg(conf.args) !== null && hostEntry(file, name)?.gatewayHost !== true);
}

async function assertUnlocked(): Promise<void> {
  if (!isAiRuleEditUnlocked()) throw new Refused('locked', LOCKED_MESSAGE);
}

/** Everything after authorization; returns what changed. Throws Refused. */
async function applyChange(raw: unknown, identity: CallerIdentity): Promise<string> {
  await assertUnlocked();

  let rs;
  try {
    rs = ruleSetModule();
  } catch {
    return invalid('The SSH rules are unavailable on this gateway: its bundled ssh-mcp is not built. Tell the gateway admin.');
  }
  const { text: onDisk, file, revision } = await readSshRules();
  if (onDisk === null || !file) throw new Refused('invalid', NO_FILE_MESSAGE);
  if (await gatewayHostUnmarked(file)) throw new Refused('invalid', NOT_MARKED_MESSAGE);

  const { args, action, id, group } = parseArgs(raw);
  if (group !== null && !Object.prototype.hasOwnProperty.call(file.groups, group)) invalid('scope names no existing rule group.');
  const layer = changeLayer(group === null ? file.defaults : file.groups[group], action, id, args);
  const candidate = group === null ? { ...file, defaults: layer } : { ...file, groups: { ...file.groups, [group]: layer } };

  let next: RulesFile;
  try {
    next = rs.validateRulesFile(candidate);
  } catch (e: any) {
    throw notValid(e, args);
  }
  // The schema cannot name hosts, and nothing above touches them. Checked anyway:
  // a host entry says which machine is the gateway.
  if (!isDeepStrictEqual(next.hosts, file.hosts)) invalid('The change would alter host entries, which only the gateway admin can change.');
  if (isDeepStrictEqual(next, file)) return 'The rule is already set that way; nothing needed to change.';

  await writeSshRules(next, revision, { via: 'ai', identity }, assertUnlocked);
  return `Saved: ${diffRules(file, next).join('; ')}. SSH hosts pick it up on their own.`;
}

async function setRule(raw: unknown, identity: CallerIdentity): Promise<CallToolResult> {
  try {
    return text(await applyChange(raw, identity));
  } catch (e: any) {
    let refusal: Refused;
    if (e instanceof Refused) refusal = e;
    // The new file is too large: the only thing writeSshRules can still object to.
    else if (e instanceof SshRulesValidationError) refusal = new Refused('invalid', `${e.message} ${NOTHING_CHANGED}`);
    else if (e instanceof StaleRevisionError) {
      refusal = new Refused('invalid', `The SSH rules changed meanwhile (someone else saved them). List them again before retrying. ${NOTHING_CHANGED}`);
    } else {
      // An I/O error can hold paths: logged, not returned.
      logger.error(`SSH rules: a change by ${identity.kind}:${identity.username} could not be saved: ${e?.message || e}`);
      return text(`The SSH rules could not be saved; the gateway log says why. ${NOTHING_CHANGED}`, true);
    }
    logger.warn(`SSH rules: refused a change by ${identity.kind}:${identity.username} (${refusal.reason}).`);
    recordSshRulesRefused({ identity, reason: refusal.reason, detail: refusal.detail });
    return text(refusal.message, true);
  }
}
