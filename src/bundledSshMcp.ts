// Where the ssh-mcp bundled with the gateway lives (backends/ssh-mcp, built by
// scripts/build-ssh-mcp.mjs during `npm run build`), and how the gateway
// launches it: a backend running the bundled copy gets PATCHBAY_SSH_* env vars
// so it reads config/ssh_rules.json for its host and refuses writes to the
// gateway's own folders.
import { readFileSync, realpathSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { AUDIT_DIR } from './audit.js';
import { logger } from './logger.js';
import { CONFIG_DIR, configPath, workingConfigPath } from './paths.js';
import { isSshMcpBackend } from './sshPolicy.js';
import { transferRoot } from './transferFolder.js';
import { visibleText } from './visibleText.js';

/** The gateway install root: the parent of build/, where this module runs from. */
export const INSTALL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The bundled ssh-mcp's entry point. */
export const BUNDLED_SSH_MCP_ENTRY = path.join(INSTALL_DIR, 'backends', 'ssh-mcp', 'build', 'index.js');

/** The bundled ssh-mcp's rule-set module, which validates and merges ssh_rules.json. */
export const BUNDLED_RULESET_JS = path.join(INSTALL_DIR, 'backends', 'ssh-mcp', 'build', 'patchbay', 'rule-set.js');

/** The bundled ssh-mcp's version (backends/ssh-mcp/package.json, read once), or null when unreadable. */
export const BUNDLED_SSH_MCP_VERSION: string | null = (() => {
  try {
    const v = JSON.parse(readFileSync(path.join(INSTALL_DIR, 'backends', 'ssh-mcp', 'package.json'), 'utf8')).version;
    return typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
})();

/** config/ssh_rules.json (re-exported by sshRules.ts, which reads and writes it). */
export const SSH_RULES_PATH = configPath('ssh_rules.json');

/** The service's env file (deploy/patchbay-gateway.service EnvironmentFile, scripts/install.sh ENV_FILE). */
export const GATEWAY_ENV_FILE = '/etc/patchbay-gateway.env';

/** The env vars the gateway sets for a bundled ssh-mcp. */
export const BUNDLED_ENV_KEYS = ['PATCHBAY_SSH_RULES_FILE', 'PATCHBAY_SSH_HOST', 'PATCHBAY_SSH_PROTECTED_PATHS', 'PATCHBAY_SSH_TRANSFER_ROOT'] as const;

const isWin = process.platform === 'win32';
const pathKey = (p: string) => (isWin ? p.toLowerCase() : p);

/** The real path where it exists, else the resolved one. */
function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const NODE_NAMES = isWin ? /^(node|nodejs)(\.exe)?$/i : /^(node|nodejs)$/;

/** True for node / nodejs (node.exe on win32) or this process's own node binary. */
function isNodeCommand(command: unknown): boolean {
  if (typeof command !== 'string' || !command) return false;
  if (pathKey(path.resolve(command)) === pathKey(process.execPath)) return true;
  return NODE_NAMES.test(path.basename(command));
}

// Node options that take their value as the next argument (`-r x`, not `-r=x`).
const NODE_VALUE_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader',
  '--conditions', '-C', '--input-type', '--title', '--env-file']);

/** The script node would run: the first argument that is not a node option (or an option's value). */
function scriptArg(args: unknown[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (typeof a !== 'string') return undefined;
    if (a === '--') return typeof args[i + 1] === 'string' ? (args[i + 1] as string) : undefined;
    if (a.startsWith('-')) {
      if (NODE_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    return a;
  }
  return undefined;
}

/** The script a stdio config would run under node, or undefined when it does not run node. */
function nodeScript(conf: any): string | undefined {
  const args: unknown[] = Array.isArray(conf.args) ? conf.args : [];
  if (isNodeCommand(conf.command)) return scriptArg(args);
  // `/usr/bin/env node <script>` (env options are not followed).
  if (typeof conf.command === 'string' && path.basename(conf.command) === 'env' && isNodeCommand(args[0])) {
    return scriptArg(args.slice(1));
  }
  return undefined;
}

/**
 * A stdio backend that runs the bundled ssh-mcp: node (directly or via env)
 * running a script whose real path is BUNDLED_SSH_MCP_ENTRY's (case-insensitive on win32).
 */
export function isBundledSshMcp(conf: any): boolean {
  if (!conf || typeof conf !== 'object' || conf.type !== 'stdio') return false;
  const script = nodeScript(conf);
  if (!script) return false;
  return pathKey(realOrResolved(script)) === pathKey(realOrResolved(BUNDLED_SSH_MCP_ENTRY));
}

const BUNDLED_ENTRY_HINT = /backends[\\/]ssh-mcp[\\/]build[\\/]index\.js/i;
const warnedMissed = new Set<string>();

/**
 * Warn (once per backend name) when a backend's command line mentions the bundled
 * entry but is not detected as the bundled copy, so it runs without the rules.
 */
export function warnIfMissedBundled(name: string, conf: any): void {
  if (!conf || typeof conf !== 'object' || isBundledSshMcp(conf) || warnedMissed.has(name)) return;
  const words = [conf.command, ...(Array.isArray(conf.args) ? conf.args : [])].filter((w: unknown) => typeof w === 'string');
  if (!words.some((w: string) => BUNDLED_ENTRY_HINT.test(w))) return;
  warnedMissed.add(name);
  logger.warn(`Backend "${visibleText(name)}" mentions backends/ssh-mcp/build/index.js but is not launched as the bundled ssh-mcp ` +
    `(expected node with the bundled entry ${BUNDLED_SSH_MCP_ENTRY}); it runs without the gateway's SSH rules.`);
}

/**
 * Where a file lives, for protecting it: its folder, unless that folder is a root
 * or a top-level folder (`/etc`, `C:\`), which would protect far too much; then the file itself.
 */
function folderOrFile(file: string): string {
  const dir = path.dirname(path.resolve(file));
  const parsed = path.parse(dir);
  const depth = dir.slice(parsed.root.length).split(/[\\/]/).filter(Boolean).length;
  return depth >= 2 ? dir : path.resolve(file);
}

/** The audit folder: the parent of the audit dir when it is the default `<folder>/audit` layout, else the dir. */
function auditFolder(): string {
  return path.basename(AUDIT_DIR) === 'audit' ? path.dirname(AUDIT_DIR) : AUDIT_DIR;
}

/**
 * The gateway's own files and folders, which the bundled ssh-mcp never lets a
 * command write to on a host marked `gatewayHost`: config dir, working config dir, install dir, state dir,
 * audit folder, env file, and (when set) the tool-pins and plaintext mail
 * account folders, the installer base and the tools folder. Each path as
 * resolved and, when different, as its real path; unique (case-insensitive on win32).
 */
export function protectedPaths(): string[] {
  const env = (k: string) => process.env[k]?.trim() || undefined;
  const candidates: string[] = [
    CONFIG_DIR,
    path.dirname(workingConfigPath('x')),
    INSTALL_DIR,
    env('PATCHBAY_STATE_DIR') ?? '/var/lib/patchbay',
    auditFolder(),
    GATEWAY_ENV_FILE,
  ];
  const pins = env('MCP_TOOL_PINS_PATH');
  if (pins) candidates.push(folderOrFile(pins));
  const mail = env('MAIL_ACCOUNTS_PLAINTEXT_PATH');
  if (mail) candidates.push(folderOrFile(mail));
  const installerBase = env('INSTALLER_BASE_DIR');
  if (installerBase) candidates.push(installerBase);
  const tools = env('TOOLS_FOLDER');
  if (tools) candidates.push(tools);

  const seen = new Set<string>();
  const out: string[] = [];
  const add = (p: string) => {
    if (seen.has(pathKey(p))) return;
    seen.add(pathKey(p));
    out.push(p);
  };
  for (const c of candidates) {
    add(path.resolve(c));
    add(realOrResolved(c));
  }
  return out;
}

/** The env the gateway injects into a bundled ssh-mcp backend named `name`. */
export function bundledEnv(name: string, _conf?: unknown): Record<string, string> {
  return {
    PATCHBAY_SSH_RULES_FILE: SSH_RULES_PATH,
    PATCHBAY_SSH_HOST: name,
    PATCHBAY_SSH_PROTECTED_PATHS: JSON.stringify(protectedPaths()),
    // The transfer folder (transferFolder.ts), or empty when there is none, so a
    // value from mcp_server.json never reaches ssh-mcp.
    PATCHBAY_SSH_TRANSFER_ROOT: transferRoot() ?? '',
  };
}

/**
 * `base` with the gateway's values on top. On win32 env names are
 * case-insensitive, so any case variant of a gateway key is dropped first
 * (otherwise a `patchbay_ssh_host` from the config could win in the child).
 */
export function withGatewayEnv(base: Record<string, string>, gateway: Record<string, string>, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const out = { ...base };
  if (platform === 'win32') {
    const upper = new Set(Object.keys(gateway).map(k => k.toUpperCase()));
    for (const k of Object.keys(out)) if (upper.has(k.toUpperCase())) delete out[k];
  }
  return { ...out, ...gateway };
}

// The two refusal wordings of backends/ssh-mcp/src/patchbay/rule-set.ts (refusalText,
// protectedPathRefusal), matched whole. ssh-mcp throws them as
// `POLICY_DENIED: <refusal>` (tools/pipeline.ts PolicyRefusedError) and the SDK
// returns the message as the only text of an isError result. Rule ids are
// [a-z0-9-]; a group or host name never contains `"` or a line break, so the
// closing `")` is unambiguous (host names may hold `)` and `:`); nothing spans lines,
// so command output (which ends in `[exit N]` on failure) cannot pass for a refusal.
const RULE_REFUSAL_RE = /^(?:POLICY_DENIED: )?Refused by SSH rule "([a-z0-9-]+)" \(from (the default list|group "[^"\n)]*"|host "[^"\n]*")\): [^\n]*\. The gateway admin can change this rule on the admin page \(SSH rules tab\) or in ssh_rules\.json\.$/;
const FIXED_REFUSAL_RE = /^(?:POLICY_DENIED: )?Refused by SSH rule "(patchbay-protected-paths)" \(from (the fixed gateway protection)\): writing to the gateway's own config, state or install folder \([^\n]*\)\. This rule cannot be switched off\.$/;

/**
 * The rule behind an ssh-mcp refusal, or null when `input` is not one. Takes
 * the refusal text (the whole text must be the refusal), or a tool result,
 * which must have isError: true and whose first text content is read.
 */
export function parseRuleRefusal(input: unknown): { ruleId: string; source: string } | null {
  let text: unknown = input;
  if (input && typeof input === 'object') {
    if ((input as { isError?: unknown }).isError !== true) return null;
    const content = (input as { content?: unknown }).content;
    const first = Array.isArray(content) ? content.find((c: any) => c && c.type === 'text') : undefined;
    text = first ? (first as { text?: unknown }).text : undefined;
  }
  if (typeof text !== 'string') return null;
  const m = RULE_REFUSAL_RE.exec(text) ?? FIXED_REFUSAL_RE.exec(text);
  return m ? { ruleId: m[1], source: m[2] } : null;
}

/** Every backend in the gateway config that is an ssh-mcp (the bundled copy or another one). */
export function sshBackends(config: { mcpServers?: Record<string, any> } | null | undefined): Array<{ name: string; conf: any }> {
  const servers = config?.mcpServers;
  if (!servers || typeof servers !== 'object') return [];
  return Object.entries(servers)
    .filter(([, conf]) => isSshMcpBackend(conf))
    .map(([name, conf]) => ({ name, conf }));
}
