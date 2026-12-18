// Admin UI and admin API: everything mounted when ENABLE_ADMIN_UI is on and
// ADMIN_PASSWORD is real. Session cookie and login (httpAuth.ts), security
// headers, /admin/* JSON routes (config, tools, policy, tool pins review,
// users, mailboxes, deploy keys, import, catalog, version, info, features),
// the admin SSE update stream, the optional terminal and install runner,
// and the static admin pages.
//
// Moved verbatim out of sse.ts: registerAdminRoutes() is the body of the old
// `if (enableAdminUI) { ... }` block, called at the same point in the
// middleware order (after the body parsers and /healthz, before /readyz and
// the MCP endpoints). State owned here: the admin SSE connections map.
import express, { type Express, type Request, type Response } from 'express';
import { ServerResponse } from 'node:http';
import { readFile, writeFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { updateBackendConnections, getCurrentProxyState, refreshBackendConnection,
    getToolPinState, approveToolPin, rejectToolPin, approveBackendToolPins, recheckToolPins, onToolPinsChanged,
    getBackendStatus, reconnectBackendNow, onBackendStateChanged } from './mcp-proxy.js';
import { PinError } from './toolPins.js';
import { compilePolicy, readPolicyFile, writePolicyFile, currentPolicy, TOOL_POLICY_PATH } from './policy.js';
import { listWindowedTrifecta, resetWindowedTrifecta, effectiveModernMode, MAX_MODERN_IDLE_MINUTES } from './trifecta.js';
import { recordTrifectaReset } from './audit.js';
import { loadConfig, loadToolConfig } from './config.js';
import { logger } from './logger.js';
import { callTimeoutProblems } from './callTimeout.js';
import { VERSION } from './version.js';
import { configPath } from './paths.js';
import { describeAdminFeatures, disabledMessage, FEATURE_ENV, type AdminFeatures } from './adminFeatures.js';
import { loadUsers, saveUsers, generateToken, UserRecord } from './users.js';
import { REVISION_HEADER, revisionOf, readWithRevision, expectedRevision, assertFresh, withFileLock, StaleRevisionError } from './fileRevision.js';
import { listMailAccountsSafe, upsertMailAccount, deleteMailAccount, testMailAccountConnection, validateAccountName } from './mailAccounts.js';
import { deployKeyToHost, getGatewayPublicKey, PRIVATE_KEY_PATH } from './deployKey.js';
import { maskConfigSecrets, mergeConfigSecrets, MaskedSecretError } from './configSecrets.js';
import { describeTomlPolicies } from './sshPolicy.js';
import { parseClientConfig, defaultImportContext, maskCandidate, storePreview, takePreview, dropPreview, applySelections } from './importConfig.js';
import { addUserToken, revokeUserToken, mountAdminSession, isAuthenticated, registerAdminLoginRoutes } from './httpAuth.js';
import { registerClientInstallerRoute } from './clientInstaller.js';
import { createAdminBodyParsers } from './bodyLimits.js';
import { registerInstallRunnerRoute } from './adminInstallRunner.js';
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
    // per-IP throttle and the same small limit.
    const [adminJson, adminForm] = createAdminBodyParsers();
    app.use('/admin', (req, res, next) => {
        if (req.path !== '/login' && !req.session?.user) return next();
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
        const out: Record<string, { enabled: boolean; env: string; message?: string }> = {};
        for (const k of Object.keys(FEATURE_ENV) as (keyof typeof FEATURE_ENV)[]) {
            out[k] = { enabled: adminFeatures[k], env: FEATURE_ENV[k], ...(adminFeatures[k] ? {} : { message: disabledMessage(k) }) };
        }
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

            const saved = await withFileLock(CONFIG_PATH, async () => {
                const stored = await readWithRevision(CONFIG_PATH);
                assertFresh(expectedRevision(req), stored.revision);
                // Masked values from GET mean "keep what's stored": swap them back in.
                const storedConfig: any = stored.text === null ? {} : JSON.parse(stored.text);
                const mergedConfig = mergeConfigSecrets(newConfigData, storedConfig);
                const configString = JSON.stringify(mergedConfig, null, 2);
                await writeFile(CONFIG_PATH, configString, 'utf-8');
                return { mergedConfig, revision: revisionOf(configString) };
            });
            logger.log(`Configuration file updated successfully by admin '${req.session.user?.username}'.`);
            res.setHeader(REVISION_HEADER, saved.revision);
            res.json({ success: true, config: maskConfigSecrets(saved.mergedConfig) });
        } catch (error) {
            if (error instanceof MaskedSecretError) return res.status(400).json({ error: error.message });
            if (error instanceof StaleRevisionError) {
                logger.warn(`Refused a stale save of ${CONFIG_PATH} by admin '${req.session.user?.username}' (the page's copy is older than the file).`);
                return res.status(409).json({ error: error.message, code: 'STALE_REVISION' });
            }
            logger.error(`Error writing config file at ${CONFIG_PATH}:`, error);
            res.status(500).json({ error: 'Failed to write configuration file.' });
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
            // Load the latest configurations
            const latestServerConfig = await loadConfig();
            const latestToolConfig = await loadToolConfig();

            // Trigger the update process in mcp-proxy
            await updateBackendConnections(latestServerConfig, latestToolConfig);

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
            await updateBackendConnections(await loadConfig(), await loadToolConfig());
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
            res.json({ success: true, user: newUser });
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
            logger.log(`Admin '${req.session.user?.username}' revoked user '${username}'.`);
            res.json({ success: true });
        } catch (error: any) {
            logger.error('Error revoking user:', error);
            res.status(500).json({ error: 'Failed to revoke user.' });
        }
    });

    // --- Per-tool authorization policy (config/tool_policy.json) ---
    // Takes effect on the next tools/list or tools/call; no restart, no reload,
    // same as user add/revoke. See policy.ts for the format.
    app.get('/admin/tool-policy', isAuthenticated, async (req, res) => {
        try {
            const raw = await readPolicyFile();
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader(REVISION_HEADER, revisionOf(raw));
            res.json({ exists: raw !== null, policy: raw === null ? null : JSON.parse(raw) });
        } catch (error: any) {
            // Unparseable on disk (hand edit): return the text so it can be fixed.
            logger.error('Error reading tool policy:', error?.message || error);
            res.status(500).json({ error: `Failed to read tool policy: ${error?.message || error}` });
        }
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
                await writePolicyFile(req.body);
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
                await writePolicyFile(next);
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

    const broadcastAdminSse = (event: string, data: unknown) => {
        const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const streams of adminSseConnections.values()) {
            for (const res of streams) { try { res.write(frame); } catch { /* closed */ } }
        }
    };
    onBackendStateChanged((status) => broadcastAdminSse('backend_state', status));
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
