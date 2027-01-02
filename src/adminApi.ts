// Admin UI and admin API: everything mounted when ENABLE_ADMIN_UI is on and
// ADMIN_PASSWORD is real. Session cookie and login (httpAuth.ts), security
// headers, /admin/* JSON routes (config, tools, policy, tool pins review,
// users, mailboxes, deploy keys, import, plugins, catalog, version, info, features,
// SSH rules, locks),
// the admin SSE update stream, the optional terminal and install runner,
// and the static admin pages.
//
// Moved verbatim out of sse.ts: registerAdminRoutes() is the body of the old
// `if (enableAdminUI) { ... }` block, called at the same point in the
// middleware order (after the body parsers and /healthz, before /readyz and
// the MCP endpoints). State owned here: the admin SSE connections map.
import express, { type Express, type Request, type Response } from 'express';
import { ServerResponse } from 'node:http';
import { existsSync } from 'fs';
import { chmod, readFile, realpath, stat, unlink, writeFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { reloadBackends, withReloadLock, stopBackends, getCurrentProxyState, refreshBackendConnection,
    getToolPinState, approveToolPin, rejectToolPin, approveBackendToolPins, recheckToolPins, onToolPinsChanged,
    getBackendStatus, reconnectBackendNow, onBackendStateChanged } from './mcp-proxy.js';
import { currentActiveServersConfig } from './backends.js';
import { PinError } from './toolPins.js';
import { compilePolicy, readPolicyFile, writePolicyFile, currentPolicy, policyFileState, TOOL_POLICY_PATH } from './policy.js';
import { withoutExemptions } from './policyChanges.js';
import { listWindowedTrifecta, resetWindowedTrifecta, effectiveModernMode, MAX_MODERN_IDLE_MINUTES } from './trifecta.js';
import { recordTrifectaReset } from './audit.js';
import { loadConfig } from './config.js';
import { logger } from './logger.js';
import { callTimeoutProblems } from './callTimeout.js';
import { VERSION } from './version.js';
import { configPath } from './paths.js';
import { describeAdminFeatures, disabledMessage, FEATURE_ENV, type AdminFeatures } from './adminFeatures.js';
import { loadUsers, saveUsers, generateToken, UserRecord } from './users.js';
import { REVISION_HEADER, revisionOf, readWithRevision, expectedRevision, assertFresh, withFileLock, StaleRevisionError } from './fileRevision.js';
import { listMailAccountsSafe, upsertMailAccount, deleteMailAccount, testMailAccountConnection, validateAccountName } from './mailAccounts.js';
import { listPlugins } from './plugins.js';
import { deployKeyToHost, getGatewayPublicKey, PRIVATE_KEY_PATH } from './deployKey.js';
import { maskConfigSecrets, mergeConfigSecrets, MaskedSecretError, ORIGINAL_KEY_FIELD } from './configSecrets.js';
import { describeTomlPolicies } from './sshPolicy.js';
import { BUNDLED_SSH_MCP_ENTRY, BUNDLED_SSH_MCP_VERSION, isBundledSshMcp, sshBackends } from './bundledSshMcp.js';
import { readSshRules, readSshRulesView, hostEntry, writeSshRules, renameWithRetry, SSH_RULES_PATH, orphanHosts, onSshRulesChanged, ruleSetModule,
    sshRulesSaveFailure, type RulesFile, type EffectiveRules } from './sshRules.js';
import { onSshRuleBlocked } from './sshRuleBlocked.js';
import { selfHostArg } from './selfHost.js';
import { visibleText } from './visibleText.js';
import { parseClientConfig, defaultImportContext, maskCandidate, storePreview, takePreview, dropPreview, applySelections } from './importConfig.js';
import { addUserToken, revokeUserToken, mountAdminSession, isAuthenticated, registerAdminLoginRoutes } from './httpAuth.js';
import { registerClientInstallerRoute } from './clientInstaller.js';
import { removeCallerFolder } from './transferFolder.js';
import { dropLinksOf } from './transferLinks.js';
import { createAdminBodyParsers, createSshRulesBodyParser } from './bodyLimits.js';
import { registerInstallRunnerRoute } from './adminInstallRunner.js';
import { readLocks, setAiRuleEdits, onLocksChanged, AdminLockValidationError } from './adminLocks.js';
import { loadCurated, saveCurated, addToCurated, fetchExternalCatalog, getIconBuffer, loadRequests, saveRequests, clearExternalCatalogCache } from './adminCatalog.js';

// Default MCP server name used in generated client configs / installers -- lets
// each gateway self-brand (e.g. 'lab' vs 'prod'). The admin UI reads this
// via /admin/environment and pre-fills the "Server name" box; the installer
// endpoint uses it when no explicit ?name= is given.
const GATEWAY_CLIENT_NAME = process.env.GATEWAY_CLIENT_NAME || 'patchbay';

// Optional accent color (any CSS color, e.g. "#842029") for the admin UI header,
// so admins juggling several IP-only gateway tabs can tell them apart at a glance.
const GATEWAY_UI_COLOR = process.env.GATEWAY_UI_COLOR || '';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_PATH = configPath('mcp_server.json');
const TOOL_CONFIG_PATH = configPath('tool_config.json');
// Cosmetic admin-UI layout (server/tool ordering + collapsible groups). Display-only,
// does not affect MCP operation. Per-gateway.
const UI_LAYOUT_PATH = configPath('ui_layout.json');
const publicPath = path.join(__dirname, '..', 'public');

// Active Admin UI SSE connections, keyed by Express session ID. One login can
// have several open (one per browser tab), so each session holds a set.
const adminSseConnections = new Map<string, Set<ServerResponse>>();

const countAdminStreams = () => {
    let n = 0;
    for (const streams of adminSseConnections.values()) n += streams.size;
    return n;
};

const isPlainObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The backend names of a gateway config. */
const serverNames = (config: any): string[] => (isPlainObject(config?.mcpServers) ? Object.keys(config.mcpServers) : []);

/**
 * mcp_server.json for the SSH rules view. An absent file has no backends; one
 * that cannot be read or parsed, or has no mcpServers object, gives `error`, which never quotes the file (it
 * holds secrets, and JSON.parse's own message includes a piece of the text).
 */
async function readConfigForRules(): Promise<{ config: any; error?: string }> {
    let text: string;
    try {
        text = await readFile(CONFIG_PATH, 'utf-8');
    } catch (error: any) {
        if (error?.code === 'ENOENT') return { config: {} };
        return { config: {}, error: `mcp_server.json cannot be read (${error?.code || 'unknown error'}).` };
    }
    let config: any;
    try {
        config = JSON.parse(text);
    } catch {
        return { config: {}, error: 'mcp_server.json is not valid JSON.' };
    }
    // A missing mcpServers is an error too, as it is for loadConfig (config.ts).
    if (!isPlainObject(config?.mcpServers)) return { config: {}, error: 'mcp_server.json has no "mcpServers" object.' };
    return { config };
}

interface HostMove { from: string; to: string }
/** What a config save did to the ssh_rules.json hosts entries; empty lists are left out. */
interface SshRulesCleanup {
    removedHosts?: string[];
    movedHosts?: HostMove[];
    /** Names whose entry belonged to no backend and was overwritten by that of a backend renamed to it. */
    replacedHosts?: string[];
    /** New names that cannot be a hosts entry: the entries of the backends renamed to them are dropped. */
    refusedHosts?: string[];
}

/** What a config save did to the backends that were there before it. */
interface BackendChanges {
    /** Every backend name before the save. */
    before: Set<string>;
    /** Old name -> name after the save (the same one when not renamed). */
    successor: Map<string, string>;
    renamed: string[];
    removed: string[];
}

/**
 * Follow each stored backend into the saved config. `posted` is the request
 * body: a form entry whose key changed names its old key in _originalKey (the
 * merge strips it). That key can also be one the page generated for a new
 * server, never stored: such an entry is a new backend, even under a name a
 * stored one had. When two entries claim one backend (a copy), the one still
 * under its own name is the successor, else the first.
 */
function backendChanges(stored: any, posted: any, merged: any): BackendChanges {
    // Without a proper backend list nothing can be called renamed or removed.
    const before = new Set(isPlainObject(merged?.mcpServers) ? serverNames(stored) : []);
    const successor = new Map<string, string>();
    if (before.size) {
        for (const [to, entry] of Object.entries<any>(posted.mcpServers)) {
            const hint = entry?.[ORIGINAL_KEY_FIELD];
            const origin = typeof hint === 'string' ? hint : to;
            if (before.has(origin) && (origin === to || !successor.has(origin))) successor.set(origin, to);
        }
    }
    return {
        before,
        successor,
        renamed: [...successor].filter(([from, to]) => from !== to).map(([from, to]) => `${from} -> ${to}`),
        removed: [...before].filter(n => !successor.has(n)),
    };
}

/**
 * The hosts entries after `changes`, worked out from the entries as they were
 * before all of them. A backend's entry always follows the backend. An entry
 * that belonged to no backend stays, unless a renamed backend brings its own
 * entry to that name. A name the rules file would refuse costs only the entry
 * moving to it, not the whole write.
 */
function planHosts(hosts: RulesFile['hosts'], { before, successor }: BackendChanges): { hosts: RulesFile['hosts']; result: SshRulesCleanup } {
    const names = Object.keys(hosts);
    const removedHosts = names.filter(n => before.has(n) && !successor.has(n));
    const nameOk = ruleSetModule().isValidHostName;
    const refused = names.filter(n => successor.has(n) && !nameOk(successor.get(n)!));
    const owned = names.filter(n => successor.has(n) && !refused.includes(n));
    const arriving = new Set(owned.map(n => successor.get(n)!));
    const replacedHosts = names.filter(n => !before.has(n) && arriving.has(n));
    const movedHosts = owned.map(from => ({ from, to: successor.get(from)! })).filter(m => m.from !== m.to);
    const gone = new Set([...removedHosts, ...replacedHosts, ...refused]);
    return {
        hosts: Object.fromEntries(Object.entries(hosts)
            .filter(([n]) => !gone.has(n))
            .map(([n, entry]) => [successor.get(n) ?? n, entry])),
        result: {
            ...(removedHosts.length ? { removedHosts } : {}),
            ...(movedHosts.length ? { movedHosts } : {}),
            ...(replacedHosts.length ? { replacedHosts } : {}),
            ...(refused.length ? { refusedHosts: refused.map(n => successor.get(n)!) } : {}),
        },
    };
}

/** A config save that could not move the SSH rules of the backends it renames or removes; `message` is for the page. */
class SshHostsMoveError extends Error {}

/**
 * What a config save must do to the ssh_rules.json hosts entries: the whole new
 * file and the revision it is made from; `error` when the file is invalid or
 * was deleted, so they cannot be updated; undefined when there is nothing to do. Throws when
 * the file cannot be read: whether entries must move is not known then.
 */
async function planSshHosts(changes: BackendChanges): Promise<{ rules: RulesFile; revision: string; result: SshRulesCleanup } | { error: string } | undefined> {
    if (!changes.renamed.length && !changes.removed.length) return undefined;
    const current = await readSshRules();
    if (current.text === null) {
        // Deleted, maybe: not written again behind the admin's back, but the entries of the last good copy stay behind.
        const { file, fileMissing } = await readSshRulesView();
        if (!fileMissing || !file) return undefined;
        const entries = Object.keys(file.hosts);
        const renamed = entries.filter(n => (changes.successor.get(n) ?? n) !== n).map(n => `${n} -> ${changes.successor.get(n)}`);
        const removed = entries.filter(n => changes.before.has(n) && !changes.successor.has(n));
        const which = [renamed.length && `renamed: ${renamed.join(', ')}`, removed.length && `removed: ${removed.join(', ')}`].filter(Boolean).join('; ');
        if (!which) return undefined;
        return { error: visibleText(`The SSH rules of these hosts were not updated, because ssh_rules.json is missing (${which}). The configuration was saved. `
            + 'Save the SSH rules again to restore the file, then set the rules of the renamed hosts and delete the entries of the removed ones.') };
    }
    if (!current.file) {
        return { error: visibleText(`SSH rules cleanup failed: the hosts entries of renamed or removed backends (${[...changes.renamed, ...changes.removed].join(', ')}) `
            + `were not updated in ssh_rules.json: ssh_rules.json is invalid (${current.error}). The configuration was saved.`) };
    }
    const { hosts, result } = planHosts(current.file.hosts, changes);
    return Object.keys(result).length ? { rules: { ...current.file, hosts }, revision: current.revision, result } : undefined;
}

/** Replace mcp_server.json in one step, keeping its mode, and a link to it. `commit` runs once the new text is on the disk, and calls `replace`. */
async function replaceConfigFile(text: string, commit: (replace: () => Promise<void>) => Promise<void>): Promise<void> {
    const target = await realpath(CONFIG_PATH);
    const tmp = `${target}.tmp-${process.pid}`;
    try {
        const mode = (await stat(target)).mode & 0o777;
        await writeFile(tmp, text, { encoding: 'utf-8', mode });
        await chmod(tmp, mode); // the umask may have taken bits away
        await commit(() => renameWithRetry(tmp, target));
    } finally {
        await unlink(tmp).catch(() => undefined); // gone already when it was put in place
    }
}

/**
 * Save the config and move the hosts entries that go with it, all or nothing.
 * Call inside withReloadLock and the config file's lock. Both new files are on
 * the disk before anything changes. Then the old hosts stop (a running ssh-mcp
 * would find neither rules nor the gateway host mark under its old name), and
 * the two files are replaced right after each other. When that fails, the old
 * config is put back and the old hosts start again. A hand edit made while the
 * hosts stopped fails it too, and stays.
 */
async function saveMovingHosts(text: string, oldText: string, plan: { rules: RulesFile; revision: string }, changes: BackendChanges, admin: string): Promise<void> {
    let resume: (() => void) | undefined;
    let replaced = false;
    const assertUnedited = async (file: string, revision: string) => {
        // Not a StaleRevisionError: that one means nothing was touched yet.
        if ((await readWithRevision(file)).revision !== revision) throw new Error(`${path.basename(file)} was changed on the gateway meanwhile. Reload the page, then make your change again`);
    };
    try {
        await replaceConfigFile(text, async (replace) => {
            await writeSshRules(plan.rules, plan.revision, { via: 'admin', admin }, async () => {
                resume = await stopBackends([...changes.before].filter(n => changes.successor.get(n) !== n), isBundledSshMcp);
                // Stopping takes seconds, and a hand edit takes no lock.
                await assertUnedited(CONFIG_PATH, revisionOf(oldText));
                await assertUnedited(SSH_RULES_PATH, plan.revision);
                await replace();
                replaced = true;
            });
        });
    } catch (error: any) {
        if (error instanceof StaleRevisionError) throw error; // refused before anything was touched
        const why = visibleText(`the SSH rules of renamed or removed backends (${[...changes.renamed, ...changes.removed].join(', ')}) could not be moved with them: ${error?.message || error}`);
        if (replaced) {
            try {
                if ((await readWithRevision(CONFIG_PATH)).revision !== revisionOf(text)) {
                    // Edited since: that edit is not ours to undo. The old rules are still there for the old hosts.
                    resume?.();
                    throw new SshHostsMoveError(`The SSH rules were not saved: ${why}. mcp_server.json was changed on the gateway meanwhile and is left as it is. `
                        + 'Check that the names in it and in ssh_rules.json match before you reload the server configuration.');
                }
                await replaceConfigFile(oldText, replace => replace());
            } catch (e: any) {
                if (e instanceof SshHostsMoveError) throw e;
                // The old hosts stay stopped: their names are not in the config any more.
                throw new SshHostsMoveError(`The configuration was saved, but ${why}. Putting the old configuration back failed too (${e?.message || e}). `
                    + 'The old backends are stopped. Correct the names in ssh_rules.json before you reload the server configuration.');
            }
        }
        resume?.();
        throw new SshHostsMoveError(`Nothing was saved: ${why}`);
    }
}

function logSshRulesCleanup(result: SshRulesCleanup): void {
    if (result.removedHosts) logger.log(`SSH rules: dropped the hosts entries of removed backends: ${visibleText(result.removedHosts.join(', '))}.`);
    if (result.movedHosts) logger.log(`SSH rules: moved the hosts entries of renamed backends: ${visibleText(result.movedHosts.map(m => `${m.from} -> ${m.to}`).join(', '))}.`);
    if (result.replacedHosts) logger.warn(`SSH rules: overwrote hosts entries that belonged to no backend with those of the backends renamed to them: ${visibleText(result.replacedHosts.join(', '))}.`);
    if (result.refusedHosts) logger.warn(`SSH rules: dropped the hosts entries of backends renamed to a name ssh_rules.json cannot hold: ${visibleText(result.refusedHosts.map(n => JSON.stringify(n)).join(', '))}.`);
}

interface SavedConfig { config: any; revision: string; sshRulesCleanup?: SshRulesCleanup | { error: string } }

/**
 * Save the config the admin page posted. Only a save that must move hosts
 * entries waits for a running reload and keeps the next one out until it is
 * done; `gone` tells whether the page has given up by then.
 */
async function saveServerConfig(posted: any, expected: string | undefined, admin: string, gone: () => boolean): Promise<SavedConfig> {
    const attempt = (reloadLocked: boolean) => withFileLock(CONFIG_PATH, async (): Promise<SavedConfig | null> => {
        const stored = await readWithRevision(CONFIG_PATH);
        assertFresh(expected, stored.revision);
        // Masked values from GET mean "keep what's stored": swap them back in.
        const storedConfig: any = stored.text === null ? {} : JSON.parse(stored.text);
        const config = mergeConfigSecrets(posted, storedConfig);
        const text = JSON.stringify(config, null, 2);
        const revision = revisionOf(text);
        const changes = backendChanges(storedConfig, posted, config);
        // Made again when the rules changed between the plan and the write: that save is kept, not overwritten.
        for (let tries = 1; ; tries++) {
            let plan: Awaited<ReturnType<typeof planSshHosts>>;
            try {
                plan = await planSshHosts(changes);
            } catch (error: any) {
                throw new SshHostsMoveError(`Nothing was saved: ssh_rules.json could not be read, and backends were renamed or removed: ${error?.message || error}`);
            }
            if (!plan || 'error' in plan) {
                await writeFile(CONFIG_PATH, text, 'utf-8');
                if (plan) logger.warn(plan.error);
                return { config, revision, ...(plan ? { sshRulesCleanup: plan } : {}) };
            }
            if (!reloadLocked) return null;
            if (gone()) throw new SshHostsMoveError('Nothing was saved: the page did not wait for the answer.');
            try {
                await saveMovingHosts(text, stored.text!, plan, changes, admin);
            } catch (error) {
                if (!(error instanceof StaleRevisionError)) throw error;
                if (tries < 4) continue;
                // Not passed on: the page would take it for a change of the config.
                throw new SshHostsMoveError('Nothing was saved: ssh_rules.json kept changing meanwhile. Try again.');
            }
            logSshRulesCleanup(plan.result);
            return { config, revision, sshRulesCleanup: plan.result };
        }
    });
    // Outside the config file's lock, which the reload takes inside its own.
    return await attempt(false) ?? (await withReloadLock(() => attempt(true)))!;
}

/**
 * The ssh-mcp policy tier ("--group", prod/staging/dev) of a quick-start
 * backend, as ssh-mcp reads it (`--name=value`, last wins; none means prod).
 * null for --config=<file> backends (a tier per profile, see /admin/ssh-policy),
 * backends with neither --host nor --user (ssh-mcp's own config file), and an
 * invalid --group (ssh-mcp refuses to start).
 */
export function sshMcpTier(conf: any): string | null {
    const flags: Record<string, string | null> = {};
    for (const a of Array.isArray(conf?.args) ? conf.args : []) {
        if (typeof a !== 'string' || !a.startsWith('--')) continue;
        const eq = a.indexOf('=');
        if (eq === -1) flags[a.slice(2)] = null; else flags[a.slice(2, eq)] = a.slice(eq + 1);
    }
    if ('config' in flags || (!('host' in flags) && !('user' in flags))) return null;
    const g = flags.group;
    if (g === undefined || g === null) return 'prod';
    return ['prod', 'staging', 'dev'].includes(g) ? g : null;
}

/**
 * ssh-mcp backends whose --host is this gateway itself (selfHost.ts): their commands run on the gateway
 * host, where the bundled ssh-mcp protects the gateway's own files only if the
 * hosts entry says `gatewayHost: true`. One line per backend not marked so.
 * `neverValid`: no valid rules file has existed yet (none, or an invalid one),
 * so every bundled host is protected for now. With `file` null (invalid) after
 * a good copy the marks are unknown: every such backend is listed, without the
 * advice to mark it. A backend that is
 * not the bundled ssh-mcp has no protection to switch on, so it stays listed.
 */
export function selfHostWarnings(backends: Array<{ name: string; conf: any }>, file: RulesFile | null, neverValid: boolean): string[] {
    const out: string[] = [];
    for (const { name: rawName, conf } of backends) {
        const name = visibleText(rawName);
        const h = selfHostArg(conf?.args);
        if (!h) continue;
        const line = `${name}: ${h.from} is this gateway`;
        if (!isBundledSshMcp(conf)) {
            out.push(`${line}, but it does not run the bundled ssh-mcp. The protection of the gateway's files works only with the bundled ssh-mcp.`);
        } else if (!file && !neverValid) {
            out.push(`${name}: ${h.written} is this gateway (${h.reason})`);
        } else if (!file || hostEntry(file, rawName)?.gatewayHost !== true) {
            const now = neverValid ? " The gateway's files are protected now." : '';
            const goal = neverValid ? 'to keep them protected once SSH rules are saved.' : "to protect the gateway's files.";
            out.push(ruleSetModule().isValidHostName(rawName)
                ? `${line}.${now} Mark it as the gateway's own machine ${goal}`
                : `${line}.${now} Its name cannot be used in the SSH rules: rename it, then mark it as the gateway's own machine ${goal}`);
        }
    }
    return out;
}

/**
 * Whether a backend runs the bundled ssh-mcp: what runs now, which is the config of
 * the last reload, or the saved one when it does not run. `bundledAfterReload`
 * only when a reload changes it.
 */
function bundledState(name: string, conf: any): { bundled: boolean; bundledAfterReload?: boolean } {
    const saved = isBundledSshMcp(conf);
    const active = Object.prototype.hasOwnProperty.call(currentActiveServersConfig, name) ? currentActiveServersConfig[name] : undefined;
    const running = active ? isBundledSshMcp(active) : saved;
    return { bundled: running, ...(running !== saved ? { bundledAfterReload: saved } : {}) };
}

/** A backend whose --host is this gateway itself. */
interface SelfHost {
    name: string;
    bundled: boolean;
    /** Marked `gatewayHost: true`; null while the rules file is invalid (unknown). */
    marked: boolean | null;
    /** False when ssh_rules.json refuses the name, so it cannot be marked until it is renamed. */
    markable: boolean;
}

/** Every ssh-mcp backend whose --host is this gateway, marked or not, whatever state the rules file is in. */
function selfHosts(backends: Array<{ name: string; conf: any }>, file: RulesFile | null): SelfHost[] {
    return backends.filter(({ conf }) => selfHostArg(conf?.args)).map(({ name, conf }) => ({
        name,
        bundled: isBundledSshMcp(conf),
        marked: file ? hostEntry(file, name)?.gatewayHost === true : null,
        markable: ruleSetModule().isValidHostName(name),
    }));
}

/**
 * Mount the admin UI and every /admin/* route, in the original order.
 * Returns the terminal module when PATCHBAY_ENABLE_TERMINAL loaded it, so the
 * shutdown handler in sse.ts can kill its PTYs; null otherwise.
 */
export async function registerAdminRoutes(app: Express, adminFeatures: AdminFeatures): Promise<typeof import('./terminal.js') | null> {
    // Loaded only when PATCHBAY_ENABLE_TERMINAL is on; the shutdown handler kills its PTYs.
    let terminalModule: typeof import('./terminal.js') | null = null;

    logger.log("Admin UI is ENABLED.");
    logger.log(`Admin features: ${describeAdminFeatures(adminFeatures)}`);

    await mountAdminSession(app);

    // Security response headers. Hand-rolled rather than pulling in helmet: the
    // gateway already carries a backlog of transitive npm advisories and this is
    // the whole useful subset for an admin UI on a trusted network. No CSP --
    // the admin pages rely on inline handlers and adding one here would break
    // them without buying much on a same-origin, auth-gated UI.
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');           // no clickjacking the root terminal
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
        next();
    });

    // Admin request bodies (JSON and form-encoded, 100 KB), parsed only for
    // the login itself or a request carrying a logged-in admin session. The
    // session cookie is checked above without reading the body, so a stranger's
    // POST to any other admin route is refused by isAuthenticated (401) unread.
    // Login has to parse before it can authenticate; it sits behind its own
    // per-IP throttle and the same small limit. Saving the SSH rules is the one
    // route with a larger limit (a whole rules file), for a session only.
    const [adminJson, adminForm] = createAdminBodyParsers();
    const sshRulesJson = createSshRulesBodyParser();
    app.use('/admin', (req, res, next) => {
        if (req.path !== '/login' && !req.session?.user) return next();
        if (req.method === 'POST' && req.path === '/ssh-rules') return sshRulesJson(req, res, next);
        adminJson(req, res, (err?: any) => err ? next(err) : adminForm(req, res, next));
    });


    // Public (no auth): lets the login page identify which gateway this is, so an
    // admin with several identical IP-only tabs open doesn't type creds into the
    // wrong one. Name and accent only: the release version is behind login
    // (/admin/version) so the login page doesn't tell scanners what to target.
    app.get('/admin/info', (req, res) => {
        res.json({ name: GATEWAY_CLIENT_NAME, color: GATEWAY_UI_COLOR });
    });

    // Release version for the feedback links in the admin footer.
    app.get('/admin/version', isAuthenticated, (req, res) => {
        res.json({ version: VERSION });
    });

    // Which opt-in admin features are on, so the UI can hide the rest. A feature
    // that is off has no routes at all; hiding its button is only cosmetic.
    app.get('/admin/features', isAuthenticated, (req, res) => {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(FEATURE_ENV) as (keyof typeof FEATURE_ENV)[]) {
            out[k] = { enabled: adminFeatures[k], env: FEATURE_ENV[k], ...(adminFeatures[k] ? {} : { message: disabledMessage(k) }) };
        }
        // Not a toggle: where the bundled ssh-mcp is and whether it is built.
        out.bundledSshMcp = { entry: BUNDLED_SSH_MCP_ENTRY, version: BUNDLED_SSH_MCP_VERSION, built: existsSync(BUNDLED_SSH_MCP_ENTRY) };
        res.json(out);
    });

    // Per-gateway favicon (public): a rounded tile in the gateway's accent color
    // stamped with its initial, so browser tabs are color/letter-coded too.
    app.get('/admin/favicon.svg', (req, res) => {
        const color = GATEWAY_UI_COLOR || '#4f46e5';
        const initial = (GATEWAY_CLIENT_NAME.trim().charAt(0) || '?').toUpperCase()
            .replace(/[<>&"']/g, '?'); // never break the SVG
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
            `<rect width="64" height="64" rx="14" fill="${color}"/>` +
            `<text x="32" y="34" font-family="Segoe UI,Helvetica,Arial,sans-serif" font-size="38" ` +
            `font-weight="700" fill="#ffffff" text-anchor="middle" dominant-baseline="central">${initial}</text>` +
            `</svg>`;
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(svg);
    });

    // Backend plugins installed on this host (each ships a manifest); the Add
    // Server wizard offers each one as a choice. See src/plugins.ts.
    app.get('/admin/plugins', isAuthenticated, async (req, res) => {
        try {
            res.json({ plugins: await listPlugins() });
        } catch (error: any) {
            logger.error('Error listing plugins:', error);
            res.status(500).json({ error: 'Failed to list plugins.' });
        }
    });

    // Browsable catalog of known MCP servers (from config/catalog.json if present,
    // otherwise the built-in starter list). Used by the admin UI's "Browse Catalog".
    // Curated (installable allowlist) + external (browse-only, live npm search).
    app.get('/admin/catalog', isAuthenticated, async (req, res) => {
        try {
            if (req.query.refresh) clearExternalCatalogCache();
            const [curated, external] = await Promise.all([loadCurated(), fetchExternalCatalog()]);
            // Hide external entries already on the curated allowlist to avoid dupes.
            const curatedKeys = new Set(curated.map((c: any) => (c.package || c.name || '').toLowerCase()));
            const externalFiltered = external.filter((e: any) => !curatedKeys.has((e.package || e.name || '').toLowerCase()));
            res.json({ curated, external: externalFiltered });
        } catch (error: any) {
            logger.error('Error serving catalog:', error);
            res.status(500).json({ error: 'Failed to load catalog.' });
        }
    });

    // Cached connector icon (GitHub owner avatar), served same-origin.
    app.get('/admin/catalog/icon/:owner', isAuthenticated, async (req, res) => {
        try {
            const buf = await getIconBuffer(req.params.owner || '');
            if (!buf) return res.status(404).end();
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Cache-Control', 'public, max-age=86400');
            res.end(buf);
        } catch { res.status(404).end(); }
    });

    // Admin: promote an external entry onto the curated allowlist (makes it installable).
    app.post('/admin/catalog/approve', isAuthenticated, async (req, res) => {
        try {
            const entry = req.body;
            if (!entry || !entry.package) return res.status(400).json({ error: 'package is required.' });
            const { added, catalog } = await addToCurated(entry);
            logger.log(`Admin '${req.session.user?.username}' ${added ? 'added' : 'kept'} '${entry.package}' on the curated catalog.`);
            res.json({ success: true, added, catalog });
        } catch (error: any) {
            logger.error('Error approving catalog entry:', error);
            res.status(500).json({ error: 'Failed to update curated catalog.' });
        }
    });

    // Admin: remove an entry from the curated allowlist.
    app.post('/admin/catalog/remove', isAuthenticated, async (req, res) => {
        try {
            const key = ((req.body && (req.body.package || req.body.name)) || '').toLowerCase();
            if (!key) return res.status(400).json({ error: 'package or name required.' });
            const curated = await loadCurated();
            const next = curated.filter((c: any) => (c.package || c.name || '').toLowerCase() !== key);
            await saveCurated(next);
            logger.log(`Admin '${req.session.user?.username}' removed '${key}' from the curated catalog.`);
            res.json({ success: true, catalog: next });
        } catch (error: any) {
            logger.error('Error removing catalog entry:', error);
            res.status(500).json({ error: 'Failed to update curated catalog.' });
        }
    });

    // Admin: review connector requests filed by end-users.
    app.get('/admin/requests', isAuthenticated, async (req, res) => {
        try {
            res.json({ requests: await loadRequests() });
        } catch (error: any) {
            logger.error('Error listing requests:', error);
            res.status(500).json({ error: 'Failed to list requests.' });
        }
    });

    app.post('/admin/requests/:id/:decision', isAuthenticated, async (req, res) => {
        const { id, decision } = req.params;
        if (decision !== 'approve' && decision !== 'deny') {
            return res.status(400).json({ error: 'decision must be approve or deny.' });
        }
        try {
            const requests = await loadRequests();
            const reqitem = requests.find((r: any) => r.id === id);
            if (!reqitem) return res.status(404).json({ error: 'Request not found.' });
            reqitem.status = decision === 'approve' ? 'approved' : 'denied';
            reqitem.decidedBy = req.session.user?.username || 'admin';
            reqitem.decidedAt = new Date().toISOString();
            let added = false;
            if (decision === 'approve') {
                const r = await addToCurated({
                    name: reqitem.name, package: reqitem.package, description: reqitem.description,
                    needsConfig: reqitem.needsConfig, category: 'Requested'
                });
                added = r.added;
            }
            await saveRequests(requests);
            logger.log(`Admin '${req.session.user?.username}' ${decision}d request ${id} (${reqitem.package}).`);
            res.json({ success: true, added });
        } catch (error: any) {
            logger.error('Error deciding request:', error);
            res.status(500).json({ error: 'Failed to update request.' });
        }
    });

    registerAdminLoginRoutes(app);

    app.get('/admin/config', isAuthenticated, async (req, res) => {
        try {
            logger.log("Admin request: GET /admin/config");
            // Backend secrets go out masked (configSecrets.ts); POST puts them back.
            const { text, revision } = await readWithRevision(CONFIG_PATH);
            if (text === null) return res.status(404).json({ error: 'Configuration file not found.' });
            const configData = JSON.parse(text);
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader(REVISION_HEADER, revision);
            res.json(maskConfigSecrets(configData));
        } catch (error: any) {
            logger.error(`Error reading config file at ${CONFIG_PATH}:`, error);
            if (error.code === 'ENOENT') {
                 res.status(404).json({ error: 'Configuration file not found.' });
            } else {
                 res.status(500).json({ error: 'Failed to read configuration file.' });
            }
        }
    });

    app.post('/admin/config', isAuthenticated, async (req, res) => {
        try {
            logger.log("Admin request: POST /admin/config");
            const newConfigData = req.body;

            if (typeof newConfigData !== 'object' || newConfigData === null) {
                return res.status(400).json({ error: 'Invalid configuration format: Expected a JSON object.' });
            }
            const timeoutProblems = callTimeoutProblems(newConfigData);
            if (timeoutProblems.length) {
                return res.status(400).json({ error: `Invalid call timeout: ${timeoutProblems.join('; ')}.` });
            }

            const admin = req.session.user?.username || 'unknown';
            const saved = await saveServerConfig(newConfigData, expectedRevision(req), admin, () => req.socket.destroyed);
            logger.log(`Configuration file updated successfully by admin '${admin}'.`);
            res.setHeader(REVISION_HEADER, saved.revision);
            res.json({ success: true, config: maskConfigSecrets(saved.config), ...(saved.sshRulesCleanup ? { sshRulesCleanup: saved.sshRulesCleanup } : {}) });
        } catch (error) {
            if (error instanceof MaskedSecretError) return res.status(400).json({ error: error.message });
            if (error instanceof StaleRevisionError) {
                logger.warn(`Refused a stale save of ${CONFIG_PATH} by admin '${req.session.user?.username}' (the page's copy is older than the file).`);
                return res.status(409).json({ error: error.message, code: 'STALE_REVISION' });
            }
            if (error instanceof SshHostsMoveError) {
                logger.error(`Config save by admin '${req.session.user?.username}' failed. ${error.message}`);
                return res.status(500).json({ error: error.message });
            }
            logger.error(`Error writing config file at ${CONFIG_PATH}:`, error);
            res.status(500).json({ error: 'Failed to write configuration file.' });
        }
    });


    // --- SSH rules (sshRules.ts, config/ssh_rules.json) ---
    // The whole file plus what the rules tab shows with it: the built-in rules,
    // each group's and each ssh-mcp backend's rules in force, hosts entries with
    // no backend, backends pointed at this gateway itself, and the locks. Saves
    // take the whole file with X-Config-Revision (409 when stale), like the
    // other whole-file admin saves. Logged-in admin session only (isAuthenticated):
    // a user token never reaches these routes.
    app.get('/admin/ssh-rules', isAuthenticated, async (req, res) => {
        let rs;
        try {
            rs = ruleSetModule();
        } catch (error: any) {
            const f = sshRulesSaveFailure(error);
            return res.status(f.status).json(f.body);
        }
        try {
            const current = await readSshRulesView();
            const file: RulesFile | null = current.file;
            const { config, error: configError } = await readConfigForRules();
            if (configError) logger.error(`SSH rules: ${configError}`);
            const backends = sshBackends(config);
            const empty: RulesFile = { version: 1, defaults: {}, groups: {}, hosts: {} };
            const builtins = rs.groupEffectiveRules(empty, null).rules
                .filter(r => r.kind === 'builtin').map(r => ({ id: r.id, label: r.label }));
            const groups: Record<string, EffectiveRules> = {};
            if (file) for (const name of Object.keys(file.groups)) groups[name] = rs.groupEffectiveRules(file, name);
            const hosts = backends.map(({ name, conf }) => ({
                name,
                ...bundledState(name, conf),
                tier: sshMcpTier(conf),
                group: (file && hostEntry(file, name)?.group) ?? null,
                gatewayHost: file ? hostEntry(file, name)?.gatewayHost === true : null,
                effective: file ? rs.effectiveRules(file, name) : null,
            }));
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader(REVISION_HEADER, current.revision);
            res.json({
                exists: current.text !== null,
                fileMissing: current.fileMissing,
                // No valid file and no earlier valid copy: `rules` is empty, not a last good copy.
                neverValid: current.neverValid,
                rules: file,
                ...(current.error !== undefined ? { fileError: current.error, text: current.text } : {}),
                builtins,
                defaults: file ? rs.groupEffectiveRules(file, null) : null,
                groups,
                hosts,
                // Without the config no entry can be called an orphan.
                ...(configError ? { configError } : {}),
                orphans: file && !configError ? orphanHosts(file, backends.map(b => b.name)) : [],
                // For display; `selfHosts` has the same hosts as data.
                selfHostWarnings: selfHostWarnings(backends, file, current.neverValid),
                selfHosts: selfHosts(backends, file),
                locks: readLocks(),
            });
        } catch (error: any) {
            logger.error('SSH rules: GET failed:', error?.message || error);
            res.status(500).json({ error: `Failed to read SSH rules: ${error?.message || error}` });
        }
    });

    app.post('/admin/ssh-rules', isAuthenticated, async (req, res) => {
        const admin = req.session.user?.username || 'unknown';
        try {
            const revision = await writeSshRules(req.body, expectedRevision(req), { via: 'admin', admin });
            res.setHeader(REVISION_HEADER, revision);
            res.json({ success: true, revision });
        } catch (error: any) {
            const f = sshRulesSaveFailure(error);
            if (f.status === 409) logger.warn(`Refused a stale save of ssh_rules.json by admin '${admin}' (the page's copy is older than the file).`);
            else if (f.status >= 500) logger.error('SSH rules: save failed:', error?.message || error);
            res.status(f.status).json(f.body);
        }
    });

    // ssh-mcp host groups of TOML-configured backends (read-only). Returns only
    // each profile's name and group, never other file content; see sshPolicy.ts.
    app.get('/admin/ssh-policy', isAuthenticated, async (req, res) => {
        try {
            const config = JSON.parse(await readFile(CONFIG_PATH, 'utf-8'));
            res.json({ toml: await describeTomlPolicies(config?.mcpServers || {}) });
        } catch (error: any) {
            logger.error('Admin ssh-policy: failed to read config:', error?.message || error);
            res.status(500).json({ error: 'Failed to read server configuration.' });
        }
    });

    // Updated to use getCurrentProxyState
    app.get('/admin/tools/list', isAuthenticated, async (req, res) => {
        logger.log("Admin request: GET /admin/tools/list");
        try {
            // Get the current tool state from the proxy module
            const { tools } = getCurrentProxyState();
            // The tools returned are already simplified for the UI
            logger.log(`Admin tools/list: Returning ${tools.length} discovered tools from proxy state.`);
            res.json({ tools }); // Return the simplified list directly
        } catch (error: any) {
            logger.error(`Admin tools/list: Error getting proxy state:`, error?.message || error);
            res.status(500).json({ error: 'Failed to retrieve tool list from proxy state.' });
        }
    });

    app.get('/admin/tools/config', isAuthenticated, async (req, res) => {
        try {
            logger.log("Admin request: GET /admin/tools/config");
            const { text, revision } = await readWithRevision(TOOL_CONFIG_PATH);
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader(REVISION_HEADER, revision);
            if (text === null) {
                 logger.log(`Tool config file ${TOOL_CONFIG_PATH} not found, returning empty config.`);
                 return res.json({ tools: {} });
            }
            res.setHeader('Content-Type', 'application/json');
            res.send(text);
        } catch (error: any) {
            logger.error(`Error reading tool config file at ${TOOL_CONFIG_PATH}:`, error);
            res.status(500).json({ error: 'Failed to read tool configuration file.' });
        }
    });

    app.post('/admin/tools/config', isAuthenticated, async (req, res) => {
        try {
            logger.log("Admin request: POST /admin/tools/config");
            const newToolConfigData = req.body;

            if (typeof newToolConfigData !== 'object' || newToolConfigData === null || typeof newToolConfigData.tools !== 'object') {
                return res.status(400).json({ error: 'Invalid tool configuration format: Expected { "tools": { ... } }.' });
            }

            const configString = JSON.stringify(newToolConfigData, null, 2);
            await withFileLock(TOOL_CONFIG_PATH, async () => {
                assertFresh(expectedRevision(req), (await readWithRevision(TOOL_CONFIG_PATH)).revision);
                await writeFile(TOOL_CONFIG_PATH, configString, 'utf-8');
            });
            logger.log(`Tool configuration file updated successfully by admin '${req.session.user?.username}'.`);
            res.setHeader(REVISION_HEADER, revisionOf(configString));
            res.json({ success: true, message: "Configuration saved. Restart proxy server to apply changes." });
        } catch (error) {
            if (error instanceof StaleRevisionError) {
                logger.warn(`Refused a stale save of ${TOOL_CONFIG_PATH} by admin '${req.session.user?.username}' (the page's copy is older than the file).`);
                return res.status(409).json({ error: error.message, code: 'STALE_REVISION' });
            }
            logger.error(`Error writing tool config file at ${TOOL_CONFIG_PATH}:`, error);
            res.status(500).json({ error: 'Failed to write tool configuration file.' });
        }
    });

    // --- Cosmetic admin-UI layout (server/tool ordering + collapsible groups) ---
    // Display-only preference shared by everyone logging into this gateway. Does NOT
    // touch mcp_server.json / tool_config.json or change any MCP behaviour.
    app.get('/admin/ui-layout', isAuthenticated, async (req, res) => {
        try {
            const raw = await readFile(UI_LAYOUT_PATH, 'utf-8');
            res.setHeader('Content-Type', 'application/json');
            res.send(raw);
        } catch (error: any) {
            if (error.code === 'ENOENT') {
                res.json({}); // no layout saved yet
            } else {
                logger.error(`Error reading UI layout at ${UI_LAYOUT_PATH}:`, error);
                res.status(500).json({ error: 'Failed to read UI layout.' });
            }
        }
    });

    app.post('/admin/ui-layout', isAuthenticated, async (req, res) => {
        try {
            const layout = req.body;
            if (typeof layout !== 'object' || layout === null || Array.isArray(layout)) {
                return res.status(400).json({ error: 'Invalid layout: expected an object.' });
            }
            await writeFile(UI_LAYOUT_PATH, JSON.stringify(layout, null, 2), 'utf-8');
            res.json({ success: true });
        } catch (error) {
            logger.error(`Error writing UI layout at ${UI_LAYOUT_PATH}:`, error);
            res.status(500).json({ error: 'Failed to write UI layout.' });
        }
    });

    // Renamed endpoint and updated logic for in-process reload
    app.post('/admin/server/reload', isAuthenticated, async (req, res) => {
        logger.log(`Admin request: POST /admin/server/reload by user '${req.session.user?.username}'`);
        try {
            await reloadBackends();
            logger.log("Configuration reload completed successfully.");
            res.json({ success: true, message: 'Server configuration reloaded successfully.' });

        } catch (error: any) {
            logger.error("Error during configuration reload:", error);
            res.status(500).json({ success: false, error: 'Failed to reload server configuration.', details: error.message });
        }
    });

    // --- Backend health (backendHealth.ts): per-backend up / reconnecting / failed ---
    // Admin-only: lastError can name paths and hosts, so it never goes to MCP clients.
    app.get('/admin/server/status', isAuthenticated, (req, res) => {
        res.json(getBackendStatus());
    });

    // Reconnect one backend now, whatever its state; clears its flap history.
    app.post('/admin/server/reconnect/:serverKey', isAuthenticated, async (req, res) => {
        const { serverKey } = req.params;
        const admin = req.session.user?.username || 'admin';
        logger.log(`Admin request: POST /admin/server/reconnect/${serverKey} by user '${admin}'`);
        try {
            const status = await reconnectBackendNow(serverKey, admin);
            res.status(status.state === 'up' ? 200 : 502).json({ success: status.state === 'up', status });
        } catch (error: any) {
            res.status(error?.status === 404 ? 404 : 500).json({ success: false, error: error?.message || String(error) });
        }
    });

    // --- Import backends from a client config (claude_desktop_config.json etc.) ---
    // Two steps so secrets never travel back to the browser: preview parses the
    // pasted file and returns entries with every secret masked, keeping the full
    // entries server-side under an id bound to this admin session; import takes
    // that id plus the admin's choices, writes mcp_server.json and reloads.
    // JSON bodies only: a cross-site form post cannot send application/json, on
    // top of the sameSite=strict session cookie every admin route relies on.
    const readServerConfigForImport = async (): Promise<any> => {
        try {
            const parsed = JSON.parse(await readFile(CONFIG_PATH, 'utf-8'));
            if (typeof parsed !== 'object' || parsed === null) throw new Error('mcp_server.json is not a JSON object');
            if (typeof parsed.mcpServers !== 'object' || parsed.mcpServers === null) parsed.mcpServers = {};
            return parsed;
        } catch (error: any) {
            if (error.code === 'ENOENT') return { mcpServers: {} };
            throw error;
        }
    };

    app.post('/admin/import/preview', isAuthenticated, async (req, res) => {
        if (!req.is('application/json')) return res.status(415).json({ error: 'Expected application/json.' });
        try {
            const current = await readServerConfigForImport();
            const { format, candidates } = parseClientConfig(req.body?.text, defaultImportContext(Object.keys(current.mcpServers)));
            if (candidates.length === 0) return res.status(400).json({ error: 'The config lists no servers.' });
            const previewId = storePreview(req.sessionID, candidates);
            logger.log(`Admin '${req.session.user?.username}' previewed an import of ${candidates.length} backend(s) (${format}).`);
            res.json({ previewId, format, entries: candidates.map(maskCandidate) });
        } catch (error: any) {
            res.status(400).json({ error: error.message || 'Could not parse the config.' });
        }
    });

    app.post('/admin/import/apply', isAuthenticated, async (req, res) => {
        if (!req.is('application/json')) return res.status(415).json({ error: 'Expected application/json.' });
        const { previewId, selections } = req.body || {};
        const candidates = takePreview(previewId, req.sessionID);
        if (!candidates) return res.status(410).json({ error: 'This preview has expired or belongs to another session; paste the config again.' });
        let imported: string[];
        try {
            imported = await withFileLock(CONFIG_PATH, async () => {
                const current = await readServerConfigForImport();
                const names = applySelections(current.mcpServers, candidates, selections);
                await writeFile(CONFIG_PATH, JSON.stringify(current, null, 2), 'utf-8');
                return names;
            });
            dropPreview(previewId);
            logger.log(`Admin '${req.session.user?.username}' imported backend(s): ${imported.join(', ')}`);
        } catch (error: any) {
            return res.status(400).json({ error: error.message || 'Import failed.' });
        }
        try {
            await reloadBackends();
            res.json({ success: true, imported, reloaded: true });
        } catch (error: any) {
            logger.error('Reload after import failed:', error);
            res.json({ success: true, imported, reloaded: false, error: `Saved, but the reload failed: ${error.message}` });
        }
    });

    // New endpoint to provide environment info like TOOLS_FOLDER to the frontend
    app.get('/admin/environment', isAuthenticated, async (req, res) => {
        try {
            // Load config to get the current separator
            const config = await loadConfig();
            res.json({
                toolsFolder: process.env.TOOLS_FOLDER || "",
                serverToolnameSeparator: config.serverToolnameSeparator, // Expose the separator
                clientName: GATEWAY_CLIENT_NAME, // Default server name for generated client configs
                sshKeyPath: PRIVATE_KEY_PATH // Default --key for new SSH backends
            });
        } catch (error: any) {
            logger.error("Error fetching environment info for admin UI:", error);
            res.status(500).json({ error: "Failed to fetch environment information." });
        }
    });


    // --- User/token management ---
    // Per-user tokens work via either the Bearer-token or ?key= query-param auth
    // path (same value registered in both allowedTokens and allowedKeys), since
    // Windows clients need the query-param form (see docs) while others may use
    // the header form.
    app.get('/admin/users', isAuthenticated, async (req, res) => {
        try {
            const users = await loadUsers();
            res.json({ users });
        } catch (error: any) {
            logger.error('Error listing users:', error);
            res.status(500).json({ error: 'Failed to list users.' });
        }
    });

    app.post('/admin/users', isAuthenticated, async (req, res) => {
        try {
            const { username } = req.body;
            if (typeof username !== 'string' || username.trim().length === 0) {
                return res.status(400).json({ error: 'A non-empty username is required.' });
            }
            const trimmedUsername = username.trim();
            // "static" in tool_policy.json means the shared key; an account with
            // that name would be confused with it.
            if (trimmedUsername === 'static') {
                return res.status(400).json({ error: "'static' is the name of the shared key." });
            }
            const users = await loadUsers();
            if (users.some(u => u.username === trimmedUsername)) {
                return res.status(409).json({ error: `User '${trimmedUsername}' already exists.` });
            }
            const token = generateToken();
            const newUser: UserRecord = { username: trimmedUsername, token, createdAt: new Date().toISOString() };
            users.push(newUser);
            await saveUsers(users);
            addUserToken(token);
            logger.log(`Admin '${req.session.user?.username}' created user '${trimmedUsername}'.`);
            // Exemptions in force for this name apply to the new account. Deleting an
            // account removes them, so they are either set up on purpose or left over
            // from a delete that could not remove them (a broken file): say which apply.
            const exempt = await exemptionsInForce(newUser);
            const warning = exempt.length === 0 ? undefined
                : `'${trimmedUsername}' has exemptions in tool_policy.json, which apply to this account: ${exempt.join(', ')}. `
                  + 'Remove them in the Tool access policy if they were meant for someone else.';
            if (warning) logger.warn(`User '${trimmedUsername}' was created with exemptions in force: ${exempt.join(', ')}.`);
            res.json({ success: true, user: newUser, ...(warning ? { warning } : {}) });
        } catch (error: any) {
            logger.error('Error creating user:', error);
            res.status(500).json({ error: 'Failed to create user.' });
        }
    });

    app.delete('/admin/users/:username', isAuthenticated, async (req, res) => {
        try {
            const { username } = req.params;
            const users = await loadUsers();
            const target = users.find(u => u.username === username);
            if (!target) {
                return res.status(404).json({ error: `User '${username}' not found.` });
            }
            const remaining = users.filter(u => u.username !== username);
            await saveUsers(remaining);
            revokeUserToken(target.token);
            // Their open transfer links and files go with the account. A failure here does
            // not undo the revoke: the files are out of reach, and the sweep takes them.
            const gone = { kind: 'user', username: target.username, source: 'users.json', createdAt: target.createdAt } as const;
            dropLinksOf(gone);
            await removeCallerFolder(gone).catch((err: any) =>
                logger.warn(`Transfer files of revoked user '${username}' could not be removed: ${err?.message ?? err}`));
            // Exemptions go with the account (people, trifecta.allow), so a new
            // account given the same name starts with every limit on. Its `users`
            // entry stays: it may hold restrictions. Not undone on failure: the
            // account is gone either way, and the answer says what is left.
            const warning = await dropExemptions(username, req.session.user?.username || 'unknown');
            logger.log(`Admin '${req.session.user?.username}' revoked user '${username}'.`);
            res.json({ success: true, ...(warning ? { warning } : {}) });
        } catch (error: any) {
            logger.error('Error revoking user:', error);
            res.status(500).json({ error: 'Failed to revoke user.' });
        }
    });

    /** The exemptions the policy in force gives an account, in words; empty when it has none. */
    async function exemptionsInForce(user: UserRecord): Promise<string[]> {
        const policy = await currentPolicy();
        const identity = { kind: 'user', username: user.username, source: 'users.json', createdAt: user.createdAt } as const;
        const limits = policy.limitsFor(identity);
        const out: string[] = [];
        if (!limits.sshRules) out.push(`people.${user.username}.sshRules off`);
        if (!limits.rateLimit) out.push(`people.${user.username}.rateLimit off`);
        if (policy.trifecta.allow.some(r => r.identity === user.username)) out.push('trifecta.allow');
        return out;
    }

    /** Remove a deleted account's exemptions from tool_policy.json; a warning when it could not. */
    async function dropExemptions(username: string, admin: string): Promise<string | undefined> {
        try {
            await withFileLock(TOOL_POLICY_PATH, async () => {
                const raw = await readPolicyFile();
                if (raw === null) return;
                const next = withoutExemptions(JSON.parse(raw), username);
                if (next === null) return;
                await writePolicyFile(next, { via: 'admin', actor: admin });
            });
            return undefined;
        } catch (error: any) {
            const why = error?.message || String(error);
            logger.error(`User '${username}' was deleted, but their exemptions in ${TOOL_POLICY_PATH} could not be removed: ${why}`);
            return `The account was deleted, but its exemptions in tool_policy.json (people, trifecta.allow) could not be removed: ${why}. `
                + 'Fix the file and remove them by hand before giving the name to someone else.';
        }
    }

    // --- Per-tool authorization policy (config/tool_policy.json) ---
    // Takes effect on the next tools/list or tools/call; no restart, no reload,
    // same as user add/revoke. See policy.ts for the format.
    app.get('/admin/tool-policy', isAuthenticated, async (req, res) => {
        let raw: string | null;
        try {
            raw = await readPolicyFile();
        } catch (error: any) {
            logger.error('Error reading tool policy:', error?.message || error);
            return res.status(500).json({ error: `Failed to read tool policy: ${error?.message || error}` });
        }
        // `state` says whether the file on disk is in force (policy.ts): a
        // broken one is not, and the last good version, if any, still is.
        await currentPolicy();
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader(REVISION_HEADER, revisionOf(raw));
        let policy: unknown = null;
        let parsed = raw !== null;
        if (raw !== null) {
            try { policy = JSON.parse(raw); } catch { parsed = false; }
        }
        // Unparseable on disk (hand edit): the raw text, so the page can repair it.
        res.json({ exists: raw !== null, policy, ...(raw !== null && !parsed ? { text: raw } : {}), state: policyFileState() });
    });

    app.post('/admin/tool-policy', isAuthenticated, async (req, res) => {
        try {
            compilePolicy(req.body);
        } catch (error: any) {
            return res.status(400).json({ error: `Invalid tool policy: ${error?.message || error}` });
        }
        let revision: string;
        try {
            revision = await withFileLock(TOOL_POLICY_PATH, async () => {
                assertFresh(expectedRevision(req), revisionOf(await readPolicyFile()));
                await writePolicyFile(req.body, { via: 'admin', actor: req.session.user?.username || 'unknown' });
                return revisionOf(await readPolicyFile());
            });
        } catch (error: any) {
            if (error instanceof StaleRevisionError) {
                logger.warn(`Refused a stale save of ${TOOL_POLICY_PATH} by admin '${req.session.user?.username}' (the page's copy is older than the file).`);
                return res.status(409).json({ error: error.message, code: 'STALE_REVISION' });
            }
            logger.error('Error writing tool policy:', error?.message || error);
            return res.status(500).json({ error: 'Failed to write tool policy file.' });
        }
        logger.log(`Admin '${req.session.user?.username}' updated the tool policy (${TOOL_POLICY_PATH}).`);
        res.setHeader(REVISION_HEADER, revision);
        res.json({ success: true });
    });

    // --- Lethal trifecta for 2026-07-28 clients (trifecta.ts, "trifecta.modern") ---
    // Those clients have no session, so their state is kept per caller and
    // forgotten after an idle window. These routes show it, reset one caller's
    // (audited) and set the window, which lives in tool_policy.json.
    app.get('/admin/trifecta', isAuthenticated, async (req, res) => {
        const cfg = (await currentPolicy()).trifecta;
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            modern: { mode: effectiveModernMode(cfg), idleMinutes: cfg.modern.idleMinutes, maxIdleMinutes: MAX_MODERN_IDLE_MINUTES },
            states: listWindowedTrifecta(),
        });
    });

    app.post('/admin/trifecta/reset', isAuthenticated, (req, res) => {
        const key = req.body?.key;
        if (typeof key !== 'string' || !key.startsWith('modern:')) {
            return res.status(400).json({ error: 'Give "key": the key of one entry from GET /admin/trifecta.' });
        }
        const admin = req.session.user?.username || 'unknown';
        const axes = resetWindowedTrifecta(key);
        if (!axes) return res.status(404).json({ error: `No trifecta state for ${key} (it may have expired already).` });
        recordTrifectaReset({ admin, key, axes });
        logger.log(`Admin '${admin}' reset the lethal-trifecta state of ${key} (held: ${axes.join(', ') || 'none'}).`);
        res.json({ success: true, cleared: axes });
    });

    app.post('/admin/trifecta/settings', isAuthenticated, async (req, res) => {
        const idleMinutes = req.body?.idleMinutes;
        if (!Number.isInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > MAX_MODERN_IDLE_MINUTES) {
            return res.status(400).json({ error: `"idleMinutes" must be a whole number, 1 to ${MAX_MODERN_IDLE_MINUTES}.` });
        }
        let revision: string;
        try {
            revision = await withFileLock(TOOL_POLICY_PATH, async () => {
                const raw = await readPolicyFile();
                const policy = raw === null ? {} : JSON.parse(raw);
                const trifecta = policy.trifecta && typeof policy.trifecta === 'object' ? policy.trifecta : {};
                const modern = trifecta.modern && typeof trifecta.modern === 'object' ? trifecta.modern : {};
                const next = { ...policy, trifecta: { ...trifecta, modern: { ...modern, idleMinutes } } };
                compilePolicy(next);
                await writePolicyFile(next, { via: 'admin', actor: req.session.user?.username || 'unknown' });
                return revisionOf(await readPolicyFile());
            });
        } catch (error: any) {
            logger.error('Error saving the trifecta window:', error?.message || error);
            return res.status(400).json({ error: `Not saved: ${error?.message || error}` });
        }
        logger.log(`Admin '${req.session.user?.username}' set the 2026-07-28 trifecta idle window to ${idleMinutes} minute(s).`);
        res.setHeader(REVISION_HEADER, revision);
        res.json({ success: true, idleMinutes });
    });

    // --- SSH settings ("ssh" in tool_policy.json, sshCallMeta.ts) ---
    // One switch for now: commands with more than one line on the bundled
    // ssh-mcp. Saved like the trifecta window: under the file lock, only that
    // key changes, every other key keeps its place.
    app.get('/admin/ssh-settings', isAuthenticated, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const raw = await readPolicyFile();
        if (raw !== null) res.setHeader(REVISION_HEADER, revisionOf(raw));
        res.json({ multiLineCommands: (await currentPolicy()).ssh.multiLineCommands });
    });

    app.post('/admin/ssh-settings', isAuthenticated, async (req, res) => {
        const multiLineCommands = req.body?.multiLineCommands;
        if (typeof multiLineCommands !== 'boolean') {
            return res.status(400).json({ error: '"multiLineCommands" must be true or false.' });
        }
        let revision: string;
        try {
            revision = await withFileLock(TOOL_POLICY_PATH, async () => {
                const raw = await readPolicyFile();
                const policy = raw === null ? {} : JSON.parse(raw);
                const ssh = policy.ssh && typeof policy.ssh === 'object' && !Array.isArray(policy.ssh) ? policy.ssh : {};
                const next = { ...policy, ssh: { ...ssh, multiLineCommands } };
                compilePolicy(next);
                await writePolicyFile(next, { via: 'admin', actor: req.session.user?.username || 'unknown' });
                return revisionOf(await readPolicyFile());
            });
        } catch (error: any) {
            logger.error('Error saving the SSH settings:', error?.message || error);
            return res.status(400).json({ error: `Not saved: ${error?.message || error}` });
        }
        logger.log(`Admin '${req.session.user?.username}' ${multiLineCommands ? 'allowed' : 'stopped'} SSH commands with more than one line.`);
        res.setHeader(REVISION_HEADER, revision);
        res.json({ success: true, multiLineCommands });
    });

    // --- Admin locks (adminLocks.ts, in memory only) ---
    // "Allow AI rule edits": while locked, AI callers cannot change the SSH
    // rules. Both routes are isAuthenticated, which accepts only a logged-in
    // admin session (req.session.user, set by POST /admin/login alone): a user
    // token, as Bearer, X-Api-Key or ?key=, never reaches them.
    app.get('/admin/locks', isAuthenticated, (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json(readLocks());
    });

    app.post('/admin/locks', isAuthenticated, (req, res) => {
        const a = req.body?.aiRuleEdits;
        const minutes = a?.relockAfterMinutes === undefined ? null : a.relockAfterMinutes;
        if (!a || typeof a !== 'object' || Array.isArray(a) || typeof a.locked !== 'boolean'
            || (minutes !== null && typeof minutes !== 'number')) {
            return res.status(400).json({ error: 'Give {"aiRuleEdits":{"locked":true|false,"relockAfterMinutes":1-1440|null}}.' });
        }
        const admin = req.session.user?.username || 'unknown';
        try {
            res.json(setAiRuleEdits(a.locked, minutes, admin));
        } catch (error: any) {
            if (error instanceof AdminLockValidationError) return res.status(400).json({ error: error.message });
            logger.error('Admin locks: change failed:', error?.message || error);
            res.status(500).json({ error: `Not changed: ${error?.message || error}` });
        }
    });

    // --- Rug-pull protection: tool pins review (toolPins.ts) ---
    // Approve/reject carry the hash the admin reviewed; a definition that changed
    // again since the page loaded is refused (409), never approved unseen.
    const pinBody = (req: Request) => {
        const { backend, tool, hash } = req.body ?? {};
        return [backend, tool, hash].every(v => typeof v === 'string' && v) ? { backend, tool, hash } : undefined;
    };
    const pinFailure = (res: Response, error: any) => {
        const status = error instanceof PinError ? error.status : (error?.status === 400 ? 400 : 500);
        if (status === 500) logger.error('Tool pins:', error?.message || error);
        res.status(status).json({ error: error?.message || String(error) });
    };

    app.get('/admin/tool-pins', isAuthenticated, (req, res) => {
        res.json(getToolPinState());
    });

    app.post('/admin/tool-pins/approve', isAuthenticated, async (req, res) => {
        const b = pinBody(req);
        if (!b) return res.status(400).json({ error: 'backend, tool and hash are required.' });
        try {
            await approveToolPin(b.backend, b.tool, b.hash, req.session.user?.username || 'admin');
            res.json({ success: true });
        } catch (error: any) { pinFailure(res, error); }
    });

    app.post('/admin/tool-pins/reject', isAuthenticated, async (req, res) => {
        const b = pinBody(req);
        if (!b) return res.status(400).json({ error: 'backend, tool and hash are required.' });
        try {
            await rejectToolPin(b.backend, b.tool, b.hash, req.session.user?.username || 'admin');
            res.json({ success: true });
        } catch (error: any) { pinFailure(res, error); }
    });

    app.post('/admin/tool-pins/approve-backend', isAuthenticated, async (req, res) => {
        const { backend, hashes } = req.body ?? {};
        if (typeof backend !== 'string' || !backend || !hashes || typeof hashes !== 'object'
            || !Object.values(hashes).every(h => typeof h === 'string')) {
            return res.status(400).json({ error: 'backend and hashes ({tool: hash}) are required.' });
        }
        try {
            await approveBackendToolPins(backend, hashes, req.session.user?.username || 'admin');
            res.json({ success: true });
        } catch (error: any) { pinFailure(res, error); }
    });

    app.post('/admin/tool-pins/recheck', isAuthenticated, async (req, res) => {
        const backend = typeof req.body?.backend === 'string' && req.body.backend ? req.body.backend : undefined;
        try {
            await recheckToolPins(backend);
            res.json({ success: true, state: getToolPinState() });
        } catch (error: any) { pinFailure(res, error); }
    });

    registerClientInstallerRoute(app, isAuthenticated, GATEWAY_CLIENT_NAME);


    // --- Mailboxes (imap-mcp accounts) ---
    // Credentials are encrypted at rest (config/mail_accounts.json, AES-256-GCM)
    // and never sent back to the browser; the connector's own plaintext file
    // (/etc/imap-mcp-accounts.json) is regenerated server-side on every change.
    app.get('/admin/mail-accounts', isAuthenticated, async (req, res) => {
        try {
            const accounts = await listMailAccountsSafe();
            res.json({ accounts });
        } catch (error: any) {
            logger.error('Error listing mail accounts:', error);
            res.status(500).json({ error: 'Failed to list mailboxes.' });
        }
    });

    async function refreshMailBackend(): Promise<string | undefined> {
        try {
            const cfg = await loadConfig();
            const mailCfg = cfg.mcpServers['mail'];
            if (!mailCfg) return 'No "mail" entry in mcp_server.json -- add one pointing at /opt/imap-mcp/index.js, or restart the gateway manually.';
            const ok = await refreshBackendConnection('mail', mailCfg);
            if (!ok) return 'The mail connector did not come back up cleanly -- check its credentials and gateway logs.';
            return undefined;
        } catch (error: any) {
            return `Reconnect failed: ${error.message}`;
        }
    }

    app.post('/admin/mail-accounts', isAuthenticated, async (req, res) => {
        const { name, ...fields } = req.body || {};
        if (typeof name !== 'string' || validateAccountName(name)) {
            return res.status(400).json({ error: validateAccountName(name || '') || 'A valid name is required.' });
        }
        try {
            const account = await upsertMailAccount(name, fields);
            logger.log(`Admin '${req.session.user?.username}' saved mail account '${name}'.`);
            const connectionWarning = await refreshMailBackend();
            res.json({ success: true, account, connectionWarning });
        } catch (error: any) {
            // Deliberately not logging req.body anywhere -- it may carry a password.
            logger.error(`Error saving mail account '${name}': ${error.message}`);
            res.status(400).json({ error: error.message || 'Failed to save mailbox.' });
        }
    });

    app.delete('/admin/mail-accounts/:name', isAuthenticated, async (req, res) => {
        try {
            const deleted = await deleteMailAccount(req.params.name);
            if (!deleted) return res.status(404).json({ error: `Mailbox '${req.params.name}' not found.` });
            logger.log(`Admin '${req.session.user?.username}' deleted mail account '${req.params.name}'.`);
            const connectionWarning = await refreshMailBackend();
            res.json({ success: true, connectionWarning });
        } catch (error: any) {
            logger.error(`Error deleting mail account '${req.params.name}': ${error.message}`);
            res.status(500).json({ error: 'Failed to delete mailbox.' });
        }
    });

    app.post('/admin/mail-accounts/test', isAuthenticated, async (req, res) => {
        try {
            const result = await testMailAccountConnection(req.body || {});
            res.json(result);
        } catch (error: any) {
            // Deliberately not logging req.body anywhere -- it may carry a password.
            res.status(500).json({ ok: false, error: error.message || 'Test failed.' });
        }
    });

    // --- Deploy this gateway's SSH public key to a new host ---
    app.get('/admin/deploy-key/public-key', isAuthenticated, async (req, res) => {
        try {
            const publicKey = await getGatewayPublicKey();
            res.json({ publicKey });
        } catch (error: any) {
            logger.error('Error reading gateway public key:', error);
            res.status(500).json({ error: `Failed to read gateway public key: ${error.message}` });
        }
    });

    // Pushing the key logs in to another host with a password: opt-in. Reading
    // the public key above stays available for a manual ssh-copy-id.
    if (adminFeatures.deployKeys) app.post('/admin/deploy-key', isAuthenticated, async (req, res) => {
        const { host, port, username, password } = req.body;
        if (!host || !username || !password) {
            return res.status(400).json({ error: 'host, username, and password are required.' });
        }
        logger.log(`Admin '${req.session.user?.username}' deploying gateway key to ${username}@${host}:${port || 22}.`);
        try {
            const result = await deployKeyToHost({ host, port: Number(port) || 22, username, password });
            res.json({ success: true, message: result.message });
        } catch (error: any) {
            // Deliberately not logging `password` anywhere, including in this error path.
            logger.error(`Failed to deploy key to ${username}@${host}: ${error.message}`);
            res.status(500).json({ error: `Failed to deploy key: ${error.message}` });
        }
    });

    // Runs a backend's installCommands on the gateway host: opt-in.
    if (adminFeatures.installRunner) registerInstallRunnerRoute(app, isAuthenticated, adminSseConnections);

    // Add Admin SSE endpoint only if Admin UI is enabled
    app.get('/admin/sse/updates', isAuthenticated, (req, res) => {
        const sessionId = req.session.id; // Get Express session ID
        if (!sessionId) {
            res.status(400).send("Session not found");
            return;
        }

        logger.log(`[Admin SSE] Connection received for session: ${sessionId}`);

        // Set SSE headers
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
        });

        // Send connected event
        res.write(`event: connected\ndata: ${JSON.stringify({ message: "Admin SSE connected" })}\n\n`);

        // Store connection (alongside any other tab of the same login)
        let streams = adminSseConnections.get(sessionId);
        if (!streams) adminSseConnections.set(sessionId, streams = new Set());
        streams.add(res);
        logger.log(`[Admin SSE] Connection stored for session ${sessionId} (${streams.size} for this session). Total admin connections: ${countAdminStreams()}`);

        // Remove only this connection on close
        req.on('close', () => {
            const current = adminSseConnections.get(sessionId);
            current?.delete(res);
            if (current && current.size === 0) adminSseConnections.delete(sessionId);
            logger.log(`[Admin SSE] Connection closed for session ${sessionId}. Total admin connections: ${countAdminStreams()}`);
        });
    });

    // A proxy in front may cut a stream that stays silent. A named event, not an SSE comment:
    // the page sees it, and takes a longer silence for a dead connection (script.js).
    setInterval(() => {
        for (const streams of adminSseConnections.values()) {
            for (const res of streams) { try { res.write('event: keep_alive\ndata: {}\n\n'); } catch { /* closed */ } }
        }
    }, 25_000).unref();

    const broadcastAdminSse = (event: string, data: unknown) => {
        const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const streams of adminSseConnections.values()) {
            for (const res of streams) { try { res.write(frame); } catch { /* closed */ } }
        }
    };
    onBackendStateChanged((status) => broadcastAdminSse('backend_state', status));
    onLocksChanged((locks) => broadcastAdminSse('locks_changed', locks));
    // Every rules change, once: an admin or AI save (writeSshRules) or a hand
    // edit found by the watcher started in sse.ts.
    onSshRulesChanged((revision) => broadcastAdminSse('ssh_rules_changed', { revision }));
    // A command the bundled ssh-mcp refused because of a rule (rate-limited there).
    onSshRuleBlocked((blocked) => broadcastAdminSse('ssh_rule_blocked', blocked));
    onToolPinsChanged(() => {
        const s = getToolPinState();
        broadcastAdminSse('tool_pins_changed', { pending: 'pending' in s ? s.pending.length : 0 });
    });

    // A shell in the browser (as the service user): opt-in. When off, /admin/terminal/* is not
    // mounted and the terminal module (and node-pty) is never loaded.
    if (adminFeatures.terminal) {
        terminalModule = await import('./terminal.js');
        app.use('/admin/terminal', isAuthenticated, terminalModule.terminalRouter);
    }


    // Static file serving for admin UI should also be inside the if block.
    // It also answers the bare paths: GET /admin is a 301 to /admin/, and
    // GET /admin/ serves index.html (the login form when signed out).
    logger.log(`Serving static admin files from: ${publicPath}`);
    app.use('/admin', express.static(publicPath));
    return terminalModule;
}
