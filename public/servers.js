// --- DOM Elements (Assumed to be globally accessible or passed) ---
const serverListDiv = document.getElementById('server-list');
// saveConfigButton and saveStatus are obtained within initializeServerSaveListener

// --- Server Configuration Management ---
// Save replaces the whole file with what this page shows, so it is allowed only
// while the page shows the result of one complete load, with that load's
// revision. Loads can overlap (a tab click or an import while one is still
// running), so each load takes a generation number and only the newest may
// render, enable Save or report an error; an older load's late result changes
// nothing.
let serverLoadGeneration = 0;

function invalidateServerSnapshot() {
    window.serverConfigRevision = null;
    setServerSaveEnabled(false);
}

async function loadServerConfig() {
    const localSaveStatus = document.getElementById('save-status');
    if (!localSaveStatus || !serverListDiv) {
        console.error("loadServerConfig: Missing essential DOM elements (saveStatus or serverListDiv).");
        return;
    }
    const generation = ++serverLoadGeneration;
    const isCurrent = () => generation === serverLoadGeneration;
    localSaveStatus.textContent = 'Loading server configuration...';
    invalidateServerSnapshot();
    try {
        const response = await fetch('/admin/config');
        if (!response.ok) throw new Error(`Failed to fetch server config: ${response.status} ${response.statusText}`);
        // Sent back on Save: the gateway refuses a save from an older copy (409).
        const revision = response.headers.get('X-Config-Revision');
        if (!revision) throw new Error('the gateway sent no configuration revision');
        const config = await response.json();
        if (!config || typeof config !== 'object' || !config.mcpServers || typeof config.mcpServers !== 'object') {
            throw new Error('the configuration has no mcpServers object');
        }
        if (!isCurrent()) return; // a newer load owns the page
        window.currentServerConfig = config;
        renderServerConfig(window.currentServerConfig);
        window.serverConfigRevision = revision;
        setServerSaveEnabled(true);
        // addInstallButtonListeners is called within renderServerConfig after rendering all entries
        localSaveStatus.textContent = 'Server configuration loaded.';
        window.isServerConfigDirty = false; // Reset dirty flag after successful load
        clearStatusLater(localSaveStatus, 3000);
    } catch (error) {
        if (!isCurrent()) return; // a newer load owns the page
        console.error("Error loading server config:", error);
        invalidateServerSnapshot();
        if(localSaveStatus) localSaveStatus.textContent = `Error loading server configuration: ${error.message}`;
        if(serverListDiv) serverListDiv.innerHTML = '<p class="error-message">Could not load server configuration.</p>';
    }
}

function setServerSaveEnabled(on) {
    const button = document.getElementById('save-config-button');
    if (button) button.disabled = !on;
}

// Why a Save must not run now, or '' when it may: the page must show a config it
// loaded completely (see loadServerConfig).
function serverSaveBlockedReason() {
    return window.serverConfigRevision ? '' : 'The server configuration has not loaded, so this page has nothing it can safely save. Reload the page.';
}
window.serverSaveBlockedReason = serverSaveBlockedReason;

function renderServerConfig(config) {
    if (!serverListDiv) return; 
    serverListDiv.innerHTML = '';
    if (!config || typeof config !== 'object' || !config.mcpServers) {
         serverListDiv.innerHTML = '<p class="error-message">Invalid server configuration format received.</p>';
         return;
    }
    const servers = config.mcpServers;
    Object.keys(servers).sort().forEach(key => {
         renderServerEntry(key, servers[key]);
    });
     addInstallButtonListeners(); // Ensure listeners are (re-)added after full render
     // Cosmetic: apply saved ordering/groups + search/drag toolbar (does not affect MCP).
     if (window.LayoutEnhancer) window.LayoutEnhancer.apply('servers');
     // ssh-mcp host-group filter (public/ssh-policy.js).
     if (window.SshPolicy) window.SshPolicy.afterRender(serverListDiv);
     loadBackendStatus();
}

// --- Backend state (GET /admin/server/status): a dot per backend, plus Reconnect ---
// Deliberately plain; the admin UI redesign will replace it.
async function loadBackendStatus() {
    if (!serverListDiv) return;
    let data;
    try {
        const response = await fetch('/admin/server/status');
        if (!response.ok) return;
        data = await response.json();
    } catch { return; }
    const byName = new Map((data.backends || []).map(b => [b.backend, b]));
    serverListDiv.querySelectorAll('.server-entry').forEach(entry => {
        const badge = entry.querySelector('.backend-state');
        if (!badge) return;
        const s = byName.get(entry.dataset.serverKey);
        entry.dataset.backendState = s ? s.state : 'inactive';
        badge.className = 'backend-state' + (s ? ` backend-state-${s.state}` : '');
        const req = entry.querySelector('.backend-required');
        if (req) {
            req.textContent = s ? (s.required ? 'required' : 'optional') : '';
            req.className = 'backend-required' + (s && !s.required ? ' backend-optional' : '');
            req.title = s ? (s.required ? 'Readiness (/readyz) waits for this backend' : 'Optional: reported separately, does not make the gateway unready') : '';
        }
        if (!s) { badge.textContent = ''; badge.title = ''; return; }
        const replacing = { reload: 'config reload', admin: 'admin reconnect', refresh: 'connection refresh' }[s.replacing];
        badge.textContent = s.state === 'up' ? '' : s.state === 'failed' ? 'failed'
            : replacing ? `reconnecting (${replacing})` : `reconnecting (attempt ${Math.max(1, s.attempt)})`;
        const p = s.probe || {};
        const probeLine = !p.enabled ? 'health probe: off'
            : !p.lastAt ? 'health probe: not yet run'
            : `health probe ${p.lastOk ? 'ok' : 'FAILED'} at ${new Date(p.lastAt).toLocaleTimeString()}` +
              (typeof p.lastMs === 'number' ? ` (${p.lastMs} ms)` : '') +
              (p.consecutiveFailures ? `, ${p.consecutiveFailures} failure(s) in a row` : '') +
              (!p.lastOk && p.lastError ? `: ${p.lastError}` : '');
        entry.querySelector('.server-header h3').title = badge.title = [
            `${s.state} since ${new Date(s.since).toLocaleString()}`,
            `${s.tools} tool(s)`,
            probeLine,
            s.recentCrashes ? `${s.recentCrashes} crash(es) in the last ${data.settings?.flapWindowMin ?? '?'} min` : '',
            s.nextRetryAt ? `next try ${new Date(s.nextRetryAt).toLocaleTimeString()}` : '',
            s.lastError ? `last error: ${s.lastError}` : '',
        ].filter(Boolean).join('\n');
    });
}
window.loadBackendStatus = loadBackendStatus;
// State changes arrive as backend_state events; the last-probe details in the
// tooltips change without one, so refresh them (at most every 10 s) when the
// pointer moves onto a server header, before its tooltip shows.
let backendStatusLoadedAt = 0;
serverListDiv?.addEventListener('mouseover', (e) => {
    if (!e.target.closest?.('.server-header') || Date.now() - backendStatusLoadedAt < 10_000) return;
    backendStatusLoadedAt = Date.now();
    loadBackendStatus();
});

async function reconnectBackend(key, button) {
    const status = document.getElementById('save-status');
    button.disabled = true;
    if (status) status.textContent = `Reconnecting ${key}...`;
    try {
        const response = await fetch(`/admin/server/reconnect/${encodeURIComponent(key)}`, { method: 'POST' });
        const body = await response.json().catch(() => ({}));
        if (status) {
            status.textContent = body.success ? `${key} reconnected.`
                : `${key} did not reconnect: ${body.error || body.status?.lastError || response.status}. It will keep retrying.`;
        }
    } catch (error) {
        if (status) status.textContent = `Reconnect failed: ${error.message}`;
    } finally {
        button.disabled = false;
        loadBackendStatus();
    }
}

function renderServerEntry(key, serverConf, startExpanded = false) {
    if (!serverListDiv) return; 
    const entryDiv = document.createElement('div');
    entryDiv.classList.add('server-entry');
    if (!startExpanded) {
        entryDiv.classList.add('collapsed');
    }
    entryDiv.dataset.serverKey = key;
    // Every caller that starts an entry expanded is adding a new one (Add server,
    // catalog, import, wizard); save() keeps the loaded shape of the others only.
    if (startExpanded) entryDiv.dataset.newEntry = 'true';
    entryDiv.dataset.installDirManuallyEdited = 'false'; // Initialize flag

    let type = serverConf.type;
    if (!type) { // Infer type if not explicitly set (for backward compatibility or manual JSON editing)
        if (serverConf.url && !serverConf.command) type = 'sse';
        else if (serverConf.command && !serverConf.url) type = 'stdio';
        else type = 'unknown'; // Or handle as error
    }

    let displayType = 'Unknown';
    if (type === 'sse') displayType = 'SSE';
    else if (type === 'stdio') displayType = 'Stdio';
    else if (type === 'http') displayType = 'HTTP';
    else displayType = String(type).toUpperCase(); // Fallback for unknown but specified types

    entryDiv.dataset.serverType = type; // Store the actual type

    // The templates below are fixed markup only. Every config value goes in
    // afterwards through textContent / .value: an imported display name is
    // untrusted text, and it must never become HTML.
    const headerDiv = document.createElement('div');
    headerDiv.classList.add('server-header');
    // Move Active checkbox to the header, at the beginning
    headerDiv.innerHTML = `
        <label class="inline-label server-active-label" title="Activate/Deactivate Server">
            <input type="checkbox" class="server-active-input">
        </label>
        <h3><span class="server-display-name"></span> (<span class="server-type"></span>)</h3>
        <span class="backend-required" title=""></span>
        <span class="backend-state" title=""></span>
        <button type="button" class="reconnect-button" title="Close this backend's connection and connect it again">Reconnect</button>
        <button class="delete-button">Delete</button>
    `;
    headerDiv.querySelector('.server-active-input').checked = serverConf.active !== false;
    headerDiv.querySelector('.server-active-input').addEventListener('change', () => { window.isServerConfigDirty = true; });
    headerDiv.querySelector('.server-display-name').textContent = serverConf.name || key;
    headerDiv.querySelector('.server-type').textContent = displayType;
    entryDiv.appendChild(headerDiv);

    const detailsDiv = document.createElement('div');
    detailsDiv.classList.add('server-details');

    // Remove Active checkbox from detailsHtml
    let detailsHtml = `
        <div><label>Server Key (Unique ID):</label><input type="text" class="server-key-input" required></div>
        <div><label>Display Name:</label><input type="text" class="server-name-input"></div>
        <div><label class="inline-label" title="List only an activate meta-tool for this backend until a session activates it; the gateway search_tools / call_read / call_write reach it meanwhile"><input type="checkbox" class="server-lazy-input"> Lazy: hide its tools until a session activates them</label></div>
        <div><label>Description (one line, shown in the lazy meta-tools):</label><input type="text" class="server-description-input"></div>
        <div><label title="How long the gateway waits for this backend to answer one tool call before it gives up (the timer restarts when the backend reports progress). Blank: an ssh-mcp backend's own --timeout plus 5 s, else the gateway default (proxy.toolCallTimeoutMs, 60 s).">Call timeout in seconds (blank = default, 1 to 3600):</label><input type="number" min="1" max="3600" step="any" class="server-call-timeout-input" placeholder="default"></div>
    `;

    let installDirValue = '';
    if (type === 'sse' || type === 'http') {
        detailsHtml += `
            <div><label>URL:</label><input type="url" class="server-url-input" required></div>
            <div><label>API Key (X-Api-Key Header):</label><input type="text" class="server-apikey-input secret-input" title="${SECRET_INPUT_HINT}"></div>
            <div><label>Bearer Token (Authorization Header):</label><input type="text" class="server-bearertoken-input secret-input" title="${SECRET_INPUT_HINT}"></div>
        `;
        // Add any type-specific fields for 'http' if they differ from 'sse' in the future
    } else if (type === 'stdio') {
        const baseInstallPath = (typeof window.effectiveToolsFolder === 'string' && window.effectiveToolsFolder.trim() !== '') ? window.effectiveToolsFolder.trim() : 'tools';
        const defaultInstallDir = `${baseInstallPath}/${key}`;
        installDirValue = String(serverConf.installDirectory !== undefined ? serverConf.installDirectory : defaultInstallDir);

        detailsHtml += `
            <div><label>Command:</label><input type="text" class="server-command-input" required></div>
            <div>
                <label>Arguments:</label> <button type="button" class="server-args-mode-button"></button>
                <textarea class="server-args-input" spellcheck="false"></textarea>
                <small class="server-args-note"></small>
            </div>
            <div>
                <label>Environment Variables:</label>
                <div class="env-vars-container"></div>
                <button type="button" class="add-env-var-button">+ Add Variable</button>
            </div>
            <hr style="margin: 10px 0;">
            <div><label>Install Directory (optional):</label><input type="text" class="server-install-dir-input"></div>
            <div><label>Install Commands (optional, one per line):</label><textarea class="server-install-cmds-input"></textarea></div>
            ${window.featureOn?.('installRunner')
                ? `<button class="install-button">Check/Run Install</button>`
                : `<p class="feature-disabled feature-disabled-message">Running install commands: <span class="feature-off-reason"></span></p>`}
            <div class="install-output" style="display: none; white-space: pre-wrap; background-color: #222; color: #eee; padding: 10px; margin-top: 10px; max-height: 300px; overflow-y: auto; font-family: monospace;"></div>
        `;
    } else {
         detailsHtml += `<p class="error-message server-unknown-type"></p>`;
    }

    detailsDiv.innerHTML = detailsHtml;
    const setValue = (selector, value) => {
        const el = detailsDiv.querySelector(selector);
        if (el) el.value = value === undefined || value === null ? '' : String(value);
    };
    setValue('.server-key-input', key);
    setValue('.server-name-input', serverConf.name);
    detailsDiv.querySelector('.server-lazy-input').checked = serverConf.lazy === true;
    setValue('.server-description-input', serverConf.description);
    setValue('.server-call-timeout-input', typeof serverConf.callTimeoutMs === 'number' ? serverConf.callTimeoutMs / 1000 : '');
    if (type === 'sse' || type === 'http') {
        setValue('.server-url-input', serverConf.url);
        setValue('.server-apikey-input', serverConf.apiKey);
        setValue('.server-bearertoken-input', serverConf.bearerToken);
    } else if (type === 'stdio') {
        setValue('.server-command-input', serverConf.command);
        ServerArgs.setup(detailsDiv, Array.isArray(serverConf.args) ? serverConf.args : []);
        setValue('.server-install-dir-input', installDirValue);
        setValue('.server-install-cmds-input', (serverConf.installCommands || []).join('\n'));
        const button = detailsDiv.querySelector('.install-button');
        if (button) {
            button.dataset.serverKey = key;
            button.disabled = !installDirValue.trim();
            if (button.disabled) button.title = 'Install directory must be set to enable install button';
        }
        const reason = detailsDiv.querySelector('.feature-off-reason');
        if (reason) reason.textContent = window.featureOffMessage?.('installRunner') || 'Disabled by the administrator.';
        detailsDiv.querySelector('.install-output').id = `install-output-${key}`;
    } else {
        detailsDiv.querySelector('.server-unknown-type').textContent = `Warning: Unknown server type configuration ('${type}').`;
    }
    entryDiv.appendChild(detailsDiv);
    detailsDiv.querySelectorAll('.secret-input').forEach(selectMaskedOnFocus);

    const envVarsContainer = detailsDiv.querySelector('.env-vars-container');
    if (envVarsContainer && serverConf.env && typeof serverConf.env === 'object') {
        Object.entries(serverConf.env).forEach(([envKey, envValue]) => {
            addEnvVarRow(envVarsContainer, envKey, String(envValue));
        });
    }

    const addEnvVarButton = detailsDiv.querySelector('.add-env-var-button');
    if (addEnvVarButton) {
        addEnvVarButton.addEventListener('click', () => {
            addEnvVarRow(envVarsContainer);
            window.isServerConfigDirty = true;
        });
    }

    headerDiv.querySelector('h3').addEventListener('click', () => entryDiv.classList.toggle('collapsed'));
    headerDiv.querySelector('h3').style.cursor = 'pointer';

    headerDiv.querySelector('.reconnect-button').addEventListener('click', (e) => {
        e.stopPropagation();
        reconnectBackend(entryDiv.dataset.serverKey, e.currentTarget); // a rename saved meanwhile changes it
    });

    headerDiv.querySelector('.delete-button').addEventListener('click', (e) => {
        e.stopPropagation();
        if (confirm(`Are you sure you want to delete server "${serverConf.name || key}"?`)) {
            entryDiv.remove();
            window.isServerConfigDirty = true; 
        }
    });

    const installButton = detailsDiv.querySelector('.install-button');
    const installDirInput = detailsDiv.querySelector('.server-install-dir-input');

    const serverTypeFromDataset = entryDiv.dataset.serverType;
    if (serverTypeFromDataset === 'stdio' && installDirInput) {
        installDirInput.addEventListener('input', () => {
            entryDiv.dataset.installDirManuallyEdited = 'true'; // User is manually editing
            window.isServerConfigDirty = true; 
            if (installButton) {
                const hasDir = !!installDirInput.value.trim();
                installButton.disabled = !hasDir;
                installButton.title = installButton.disabled ? 'Install directory must be set to enable install button' : '';
            }
        });
    }
    
    const keyInput = detailsDiv.querySelector('.server-key-input');
    keyInput.addEventListener('input', () => { window.isServerConfigDirty = true; });
    if (serverTypeFromDataset === 'stdio' && keyInput && installDirInput) {
        keyInput.addEventListener('input', () => {
            const currentKey = keyInput.value.trim();
            
            if (entryDiv.dataset.installDirManuallyEdited !== 'true') {
                if (currentKey) {
                    const currentBaseInstallPath = (typeof window.effectiveToolsFolder === 'string' && window.effectiveToolsFolder.trim() !== '') ? window.effectiveToolsFolder.trim() : 'tools';
                    const newDynamicDefaultInstallDir = `${currentBaseInstallPath}/${currentKey}`;
                    installDirInput.value = newDynamicDefaultInstallDir;
                    if (installButton) {
                         installButton.disabled = !newDynamicDefaultInstallDir.trim();
                         installButton.title = installButton.disabled ? 'Install directory must be set to enable install button' : '';
                   }
                } else { 
                    installDirInput.value = '';
                    if (installButton) {
                        installButton.disabled = true;
                        installButton.title = 'Install directory must be set to enable install button';
                    }
                }
            }
        });
    }
    
    detailsDiv.querySelectorAll('input:not(.server-key-input):not(.server-install-dir-input), textarea').forEach(input => {
        input.addEventListener('input', () => { window.isServerConfigDirty = true; });
    });
    detailsDiv.querySelectorAll('input[type="checkbox"]').forEach(input => {
        input.addEventListener('change', () => { window.isServerConfigDirty = true; });
    });
    // Server key and install dir already have specific listeners that set dirty flag

    // ssh-mcp backends: host-group badges and policy section (public/ssh-policy.js).
    if (window.SshPolicy) window.SshPolicy.decorate(entryDiv, serverConf);
    if (type === 'stdio') {
        const bundledState = document.createElement('span');
        bundledState.className = 'ssh-bundled';
        headerDiv.querySelector('.backend-required').before(bundledState);
        renderBundledState(entryDiv);
        for (const input of detailsDiv.querySelectorAll('.server-command-input, .server-args-input')) {
            input.addEventListener('input', () => renderBundledState(entryDiv));
        }
    }

    serverListDiv.appendChild(entryDiv);
}

// --- ssh-mcp backends that don't run the copy bundled with the gateway ---
// GET /admin/features says where the bundled copy is and whether it is built.
// Only that copy follows the SSH rules, so other ssh-mcp entries get a badge, and
// the ones whose command line is fully understood a button that switches them.

/** {entry, version} of the bundled ssh-mcp when it can be used, else null. */
function bundledSshMcp() {
    const b = window.adminFeatures?.bundledSshMcp;
    return b?.built === true && typeof b.entry === 'string' && b.entry ? b : null;
}
window.bundledSshMcp = bundledSshMcp;

// Every flag the bundled ssh-mcp reads (KNOWN_FLAGS in its src/cli.ts; a test compares
// them). It has all flags of ssh-mcp 2.19 plus legacy-algorithms.
const BUNDLED_SSH_MCP_FLAGS = ['allowUncheckedConfigAcl', 'allowedHosts', 'approvalGrantTtl', 'auditEntropyScan', 'auditTamperEvident',
    'authFailureLimit', 'bearerToken', 'commandQuota', 'config', 'disableApproval', 'dumpToolHashes', 'group', 'host', 'hostKeyMode',
    'httpHost', 'httpPort', 'httpSessionTtl', 'insecureHostKey', 'key', 'legacy-algorithms', 'maxChars', 'opaFailClosed', 'opaTimeoutMs',
    'opaUrl', 'otelEndpoint', 'otelServiceName', 'port', 'rateLimit', 'sessionMax', 'sessionTtl', 'strictConfigAcl', 'timeout',
    'transport', 'trustProxy', 'trustedProxies', 'user', 'workdir'];
window.BUNDLED_SSH_MCP_FLAGS = BUNDLED_SSH_MCP_FLAGS;

const NPX_OPTIONS = ['-y', '--yes', '-q', '--quiet', '--prefer-offline', '--prefer-online'];
const NODE_COMMAND = /^(.*[\\/])?node(js)?(\.exe)?$/i;
// Node options that take their value as the next argument (src/bundledSshMcp.ts).
const NODE_VALUE_FLAGS = ['-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions', '-C', '--input-type', '--title', '--env-file'];
const INSTALLED_SSH_MCP = /^([A-Za-z]:)?[\\/](.*[\\/])?node_modules[\\/]ssh-mcp[\\/]build[\\/]index\.js$/;

/** An exact 2.x version, not newer than the bundled one. */
function replaceableVersion(version) {
    const parse = (v) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v ?? '')?.slice(1).map(Number);
    const v = parse(version);
    if (!v || v[0] !== 2) return false;
    const max = parse(bundledSshMcp()?.version);
    if (!max) return true;
    const at = [0, 1, 2].find(i => v[i] !== max[i]);
    return at === undefined || v[at] < max[at];
}

/**
 * What the bundled copy can take over from this command line: {version, flags},
 * version null when nothing in it fixes one; null when the shape is not known.
 */
function replaceableSshMcp(command, args) {
    let version;
    let flags;
    if (command === 'npx' || command === 'npx.cmd') {
        const at = args.findIndex(a => !NPX_OPTIONS.includes(a));
        const spec = /^ssh-mcp(?:@(.+))?$/.exec(args[at] ?? '');
        if (!spec) return null;
        version = spec[1] === 'latest' ? undefined : spec[1];
        flags = args.slice(at + 1);
    } else if (NODE_COMMAND.test(command) && INSTALLED_SSH_MCP.test(args[0] ?? '')) {
        version = /[\\/@](\d+\.\d+\.\d+[^\\/]*)[\\/]node_modules[\\/]ssh-mcp[\\/]/.exec(args[0])?.[1];
        flags = args.slice(1);
    } else {
        return null;
    }
    if (version !== undefined && !replaceableVersion(version)) return null;
    if (flags[0] === '--') flags.shift();
    return { version: version ?? null, flags };
}

/** The script this command line has node run, or undefined: the rule of the gateway's isBundledSshMcp. */
function nodeScript(command, args, windows) {
    const isNode = (word) => (windows ? /^(.*[\\/])?node(js)?(\.exe)?$/i : /^(.*\/)?node(js)?$/).test(word ?? '');
    let at = 0;
    if (!isNode(command)) {
        if (!/^(.*\/)?env$/.test(command) || !isNode(args[0])) return undefined;
        at = 1;
    }
    for (; at < args.length; at++) {
        if (args[at] === '--') return args[at + 1];
        if (!args[at].startsWith('-')) return args[at];
        if (NODE_VALUE_FLAGS.includes(args[at])) at++;
    }
    return undefined;
}

/** The badge (and, when possible, the button) of an ssh-mcp entry that is not the bundled copy. */
function renderBundledState(entryDiv) {
    const box = entryDiv.querySelector('.ssh-bundled');
    const entry = window.adminFeatures?.bundledSshMcp?.entry;
    if (!box) return;
    let args;
    try { args = ServerArgs.read(entryDiv); } catch { return; } // JSON being typed
    const command = entryDiv.querySelector('.server-command-input').value.trim();
    box.replaceChildren();
    if (typeof entry !== 'string' || !entry || !window.SshPolicy?.isSshMcp({ command, args })) return;
    const windows = /^([A-Za-z]:[\\/]|\\\\)/.test(entry); // the gateway's platform, by its own path
    const pathKey = (p) => (windows ? p.replaceAll('/', '\\').toLowerCase() : p);
    const script = nodeScript(command, args, windows);
    if (script !== undefined && pathKey(script) === pathKey(entry)) return;

    const badge = document.createElement('span');
    badge.className = 'ssh-badge warn';
    badge.textContent = 'not bundled';
    box.append(badge);
    if (/[\\/]backends[\\/]ssh-mcp[\\/]build[\\/]index\.js$/i.test(script ?? '')) {
        // The gateway compares real paths, this page can't.
        badge.textContent = 'other path';
        badge.title = `Runs an ssh-mcp from another path than the bundled one (${entry}). If it is a link to the same file, the SSH rules apply; the SSH rules tab shows which hosts they apply to.`;
        return;
    }
    const why = 'This server does not run the ssh-mcp bundled with the gateway, so the SSH rules do not apply to it.';
    if (!bundledSshMcp()) { badge.title = `${why} The bundled copy is not built on this gateway.`; return; }
    if (!replaceableSshMcp(command, args)) {
        badge.title = `${why} Its command line or version is not one this page can switch. Change it by hand: command node, first argument ${entry}, then the flags.`;
        return;
    }
    badge.title = why;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'switch-bundled-button';
    button.textContent = 'Switch to bundled';
    button.title = 'Run the ssh-mcp bundled with the gateway instead, with the same flags';
    button.addEventListener('click', (e) => { e.stopPropagation(); switchToBundled(entryDiv); });
    box.append(button);
}

function switchQuestion(name, { version, flags }) {
    const bundled = bundledSshMcp();
    const visible = window.SshRules?.visible ?? String;
    const names = flags.filter(a => a.startsWith('--') && a !== '--').map(a => a.slice(2).split('=')[0]);
    const unknown = [...new Set(names)].filter(n => !BUNDLED_SSH_MCP_FLAGS.includes(n));
    const points = [
        'Environment variables, the key and every flag stay as they are.',
        'Its tools are pinned and may need approval again (Review tab).',
        'The bundled copy refuses more by default: the built-in SSH rules, and write commands on protected paths.',
    ];
    if (version === null) points.push('This server has no fixed version, so it may be running a newer ssh-mcp than the bundled one.');
    if (unknown.length) points.push(`It uses flags the bundled copy does not know: ${unknown.map(n => `--${visible(n)}`).join(', ')}. It will not start until they are removed.`);
    if (!names.includes('legacy-algorithms')) points.push('A host from the OpenSSH 5.x era also needs the argument --legacy-algorithms, which you can add afterwards.');
    return `Switch "${visible(name)}" to the ssh-mcp bundled with this gateway${bundled.version ? ` (${visible(bundled.version)})` : ''}?\n\n${
        points.map(p => `- ${p}`).join('\n')}\n\nThis saves the server configuration and reconnects only this server.`;
}

/**
 * Saves the configuration the gateway last confirmed with only this server's command
 * and args changed, so nothing else on the page is saved with it.
 */
async function switchToBundled(entryDiv) {
    if (serverPost) {
        alert('The server configuration is being saved. Try again when that has finished.');
        return;
    }
    const key = entryDiv.dataset.serverKey;
    const config = window.currentServerConfig;
    if (window.isServerConfigDirty === true || !Object.hasOwn(config?.mcpServers ?? {}, key)) {
        alert('Configuration has unsaved changes. Please save the server configuration before switching.');
        return;
    }
    const conf = config.mcpServers[key];
    const found = replaceableSshMcp(String(conf.command ?? '').trim(), Array.isArray(conf.args) ? conf.args : []);
    const bundled = bundledSshMcp();
    if (!found || !bundled || !confirm(switchQuestion(key, found))) return;
    showServerNote('');
    const switched = { ...conf, command: 'node', args: [bundled.entry, ...found.flags] };
    const focus = (entry) => {
        if (document.activeElement === document.body) entry?.querySelector('.switch-bundled-button, .reconnect-button')?.focus();
    };
    entryDiv.inert = true; // the saved entry replaces it; the rest of the page can be edited meanwhile
    const saved = await sendServerConfig({ ...config, mcpServers: { ...config.mcpServers, [key]: switched } }, {
        onSaved: async () => {
            const [entry] = await showSavedEntries([{ entryDiv, key }]);
            focus(entry); // the button that was pressed is gone: keep the keyboard on this server
        },
    });
    entryDiv.inert = false;
    if (!saved && entryDiv.isConnected) focus(entryDiv);
}

// --- Sending the configuration ---
let serverPost = null; // the POST /admin/config that is running
window.isServerSaveRunning = () => serverPost !== null;

/**
 * POST the whole configuration, then reload. True once it is saved. `onSaved` shows the
 * saved config (window.currentServerConfig), unless a newer load owns the page;
 * `afterSave` runs between the save and the reload that starts the servers.
 */
async function sendServerConfig(newConfig, { onSaved, onNotSaved, afterSave } = {}) {
    const status = document.getElementById('save-status');
    const say = (text, color) => { status.textContent = text; status.style.color = color; };
    const blocked = serverSaveBlockedReason();
    if (blocked) { say(`Not saved: ${blocked}`, 'red'); return false; }
    const generation = serverLoadGeneration; // a load started meanwhile owns the page's state
    let saved = false;
    say('Saving server configuration...', 'orange');
    try {
        const post = (async () => {
            const response = await fetch('/admin/config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Config-Revision': window.serverConfigRevision },
                body: JSON.stringify(newConfig),
            });
            const result = await response.json();
            saved = response.ok && result.success === true;
            if (saved && generation === serverLoadGeneration) {
                // The server answers with the saved config re-masked, so freshly
                // typed secrets don't stay on screen in full; its revision is now the page's.
                window.serverConfigRevision = response.headers.get('X-Config-Revision') || window.serverConfigRevision;
                window.currentServerConfig = result.config || newConfig;
                await onSaved?.();
            }
            return { response, result };
        })();
        serverPost = post;
        let response, result;
        try { ({ response, result } = await post); } finally { serverPost = null; }
        if (response.status === 409) {
            // Someone else changed the file after this page loaded it. Keep the
            // message up (no timeout) and leave the edits on screen.
            say(`Not saved: ${result.error}`, 'red');
        } else if (!saved) {
            say(`Error saving: ${result.error || response.statusText}`, 'red');
        } else {
            window.SshRules?.showCleanup(result.sshRulesCleanup);
            say('Server configuration saved successfully.', 'green');
            await afterSave?.();
            if (typeof window.triggerReload === 'function') {
                await window.triggerReload(status);
            } else {
                console.error("triggerReload function not found.");
                say(`${status.textContent} Reload trigger function not found!`, 'red');
                clearStatusLater(status, 7000, 'green');
            }
        }
    } catch (error) {
        // A rename waits for a running reload, longer than a proxy may wait for it.
        say(`No usable answer to the save (${error.message}). It may have been saved: reload the page to see before you change anything.`, 'red');
    }
    if (!saved && generation === serverLoadGeneration) onNotSaved?.();
    return saved;
}

/** What the form of an entry holds, to see whether it was edited since. */
function formState(entryDiv) {
    return JSON.stringify([...entryDiv.querySelectorAll('input, textarea, select')].map(i => (i.type === 'checkbox' ? i.checked : i.value)));
}

/**
 * In an entry that keeps its content after a save: show each value that is still the
 * one `sent` as the gateway shows it now (secrets masked). One changed since stays.
 */
function maskSentValues(entryDiv, sent, saved) {
    const focused = document.activeElement;
    const put = (input, isSent, write) => {
        const run = () => { if (isSent()) write(); };
        // Not under the cursor: what is typed next would be added to the mask.
        if (input === focused) input.addEventListener('blur', run, { once: true }); else run();
    };
    // `exact`: blanks count in an environment value; the other fields are saved without those around them.
    const value = (input, before, now, exact = false) => {
        if (input && typeof now === 'string' && now !== before) put(input, () => input.value === before || (!exact && input.value.trim() === before), () => { input.value = now; });
    };
    value(entryDiv.querySelector('.server-url-input'), sent.url, saved.url);
    value(entryDiv.querySelector('.server-apikey-input'), sent.apiKey, saved.apiKey);
    value(entryDiv.querySelector('.server-bearertoken-input'), sent.bearerToken, saved.bearerToken);
    entryDiv.querySelectorAll('.env-var-row').forEach(row => {
        const name = row.querySelector('.env-key-input').value.trim();
        if (Object.hasOwn(sent.env ?? {}, name)) value(row.querySelector('.env-value-input'), sent.env[name], saved.env?.[name], true);
    });
    const argsInput = entryDiv.querySelector('.server-args-input');
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (argsInput && Array.isArray(saved.args) && !same(sent.args, saved.args)) {
        const isSent = () => { try { return same(ServerArgs.read(entryDiv), sent.args); } catch { return false; } }; // JSON being typed
        put(argsInput, isSent, () => ServerArgs.write(entryDiv, saved.args));
    }
}

/**
 * Show the saved config in these entries only ({entryDiv, key it was saved as, its
 * formState at the save and the config sent}). One edited since, or in use, keeps what is in it. Returns
 * the entry now on the page for each, null when it was deleted meanwhile.
 */
async function showSavedEntries(entries) {
    const focused = document.activeElement;
    const servers = window.currentServerConfig.mcpServers;
    const kept = [];
    const shown = entries.map(({ entryDiv, key, state, sent }) => {
        if (!entryDiv.isConnected) return null;
        const keep = state !== undefined && (state !== formState(entryDiv) || entryDiv.contains(focused));
        if (keep || !Object.hasOwn(servers, key)) {
            entryDiv.dataset.serverKey = key;
            delete entryDiv.dataset.newEntry;
            if (sent && Object.hasOwn(servers, key)) kept.push([entryDiv, sent, servers[key]]);
            return entryDiv;
        }
        renderServerEntry(key, servers[key]);
        const fresh = serverListDiv.lastElementChild;
        fresh.classList.toggle('collapsed', entryDiv.classList.contains('collapsed'));
        entryDiv.replaceWith(fresh);
        return fresh;
    });
    addInstallButtonListeners();
    // Puts the entries in their groups again, which takes the focus from a field being typed in.
    const range = [focused?.selectionStart, focused?.selectionEnd];
    // It also makes a new, empty search box: put the search back.
    const oldSearch = serverListDiv.querySelector('.layout-search');
    if (window.LayoutEnhancer) await window.LayoutEnhancer.apply('servers');
    const search = serverListDiv.querySelector('.layout-search');
    if (search && oldSearch && search !== oldSearch) {
        search.value = oldSearch.value;
        search.dispatchEvent(new Event('input'));
        if (focused === oldSearch) {
            search.focus();
            search.setSelectionRange(...range);
        }
    }
    if (focused !== document.activeElement && focused?.isConnected && serverListDiv.contains(focused)) {
        focused.focus();
        if (typeof range[0] === 'number') focused.setSelectionRange(...range);
    }
    for (const args of kept) maskSentValues(...args); // after the focus is back: it looks at the focused field
    if (window.SshPolicy) window.SshPolicy.afterRender(serverListDiv);
    loadBackendStatus();
    return shown;
}

/** A message about the last server save that stays until the next one. */
function showServerNote(text) {
    const line = document.getElementById('server-save-note');
    if (line) line.textContent = text;
}
window.showServerNote = showServerNote;

function addInstallButtonListeners() {
    document.querySelectorAll('.install-button').forEach(button => {
        const newButton = button.cloneNode(true); 
        button.parentNode.replaceChild(newButton, button);
        newButton.addEventListener('click', () => {
            const serverKey = newButton.dataset.serverKey;
            if (serverKey) {
                handleInstallClick(serverKey); 
            } else {
                console.error("Install button clicked but serverKey is missing.");
            }
        });
    });
}

// Secrets arrive masked from GET /admin/config ("••••••abcd (40 chars)"). Saving
// a masked value unchanged keeps the stored secret; to change it, replace the
// whole value -- so focusing a masked field selects it all for overtyping.
const SECRET_INPUT_HINT = 'Masked: leave as is to keep the stored value, or replace it entirely';

function selectMaskedOnFocus(input) {
    if (!input) return;
    input.addEventListener('focus', () => { if (input.value.includes('••••••')) input.select(); });
}

// --- Arguments editor ---
// A backend's argv must survive a save exactly: an empty argument, or one with
// leading or trailing spaces, can mean something to it. So:
//  - untouched, the editor saves the very array it was rendered from;
//  - "lines" mode (one per line, trimmed, blank lines skipped) is offered only
//    for lists it can show without loss;
//  - anything else is edited as a JSON array of strings, which also carries a
//    line break inside an argument (written "\n").
// ssh-policy.js reads and rewrites args through read()/write() as well.
const ServerArgs = (() => {
    const JSON_NOTE = 'Shown as a JSON array: an argument is empty, has leading or trailing spaces, or contains a line break, which one-per-line cannot show.';
    const fitsLines = (args) => args.every(a => typeof a === 'string' && a !== '' && a.trim() === a && !/[\r\n]/.test(a));
    const format = (args, mode) => mode === 'lines' ? args.join('\n') : JSON.stringify(args, null, 2);

    function parse(ta) {
        if (ta.dataset.argsMode === 'lines') return ta.value.split(/\r?\n/).map(a => a.trim()).filter(a => a);
        let args;
        try { args = JSON.parse(ta.value.trim() || '[]'); } catch (e) { throw new Error(`must be a JSON array of strings (${e.message})`); }
        if (!Array.isArray(args) || !args.every(a => typeof a === 'string')) throw new Error('must be a JSON array of strings');
        return args;
    }

    function show(container, args, mode) {
        const ta = container.querySelector('.server-args-input');
        ta.dataset.argsMode = mode;
        ta.value = format(args, mode);
        ta.rows = Math.min(12, Math.max(2, ta.value.split('\n').length));
        const button = container.querySelector('.server-args-mode-button');
        if (button) button.textContent = mode === 'lines' ? 'Edit as JSON' : 'Edit as lines';
        const label = button?.previousElementSibling;
        if (label) label.textContent = mode === 'lines' ? 'Arguments (one per line):' : 'Arguments (JSON array of strings):';
    }

    function note(container, text) {
        const el = container.querySelector('.server-args-note');
        if (el) el.textContent = text;
    }

    /** Fill the editor in `container` (an entry's details) with `args`. */
    function setup(container, args) {
        const ta = container.querySelector('.server-args-input');
        if (!ta) return;
        ta._originalArgs = args.slice();
        ta.dataset.argsEdited = 'false';
        const mode = fitsLines(args) ? 'lines' : 'json';
        show(container, args, mode);
        note(container, mode === 'json' ? JSON_NOTE : '');
        ta.addEventListener('input', () => { ta.dataset.argsEdited = 'true'; });
        const button = container.querySelector('.server-args-mode-button');
        if (button) button.addEventListener('click', () => {
            let args;
            try { args = parse(ta); } catch (e) { note(container, `Fix the arguments first: they ${e.message}.`); return; }
            if (ta.dataset.argsMode === 'json') {
                if (!fitsLines(args)) { note(container, JSON_NOTE); return; }
                show(container, args, 'lines');
                note(container, '');
            } else {
                show(container, args, 'json');
                note(container, '');
            }
        });
    }

    /** The entry's args: the original array if untouched, else parsed. Throws on bad JSON. */
    function read(entryDiv) {
        const ta = entryDiv.querySelector('.server-args-input');
        if (!ta) return [];
        if (ta.dataset.argsEdited !== 'true' && Array.isArray(ta._originalArgs)) return ta._originalArgs.slice();
        return parse(ta);
    }

    /** Replace the entry's args (as an edit: marks it changed). */
    function write(entryDiv, args) {
        const ta = entryDiv.querySelector('.server-args-input');
        if (!ta) return;
        const mode = ta.dataset.argsMode === 'lines' && fitsLines(args) ? 'lines' : 'json';
        show(ta.closest('.server-details') || entryDiv, args, mode);
        if (mode === 'json') note(ta.closest('.server-details') || entryDiv, JSON_NOTE);
        ta.dispatchEvent(new Event('input', { bubbles: true }));
    }

    return { setup, read, write, fitsLines };
})();
window.ServerArgs = ServerArgs;

function addEnvVarRow(container, key = '', value = '') {
    if (!container) return;
    const rowDiv = document.createElement('div');
    rowDiv.classList.add('env-var-row');
    rowDiv.innerHTML = `
        <input type="text" class="env-key-input" placeholder="Key">
        <span>=</span>
        <input type="text" class="env-value-input secret-input" placeholder="Value" title="${SECRET_INPUT_HINT}">
        <button type="button" class="delete-env-var-button">X</button>
    `;
    rowDiv.querySelector('.env-key-input').value = key;
    rowDiv.querySelector('.env-value-input').value = value;
    selectMaskedOnFocus(rowDiv.querySelector('.env-value-input'));
    rowDiv.querySelector('.delete-env-var-button').addEventListener('click', () => {
        rowDiv.remove();
        window.isServerConfigDirty = true; 
    });
    rowDiv.querySelectorAll('input').forEach(input => {
        input.addEventListener('input', () => { window.isServerConfigDirty = true; });
    });
    container.appendChild(rowDiv);
}

async function handleInstallClick(serverKey) {
    if (window.isServerConfigDirty === true) { 
        alert("Configuration has unsaved changes. Please save the server configuration before installing.");
        return;
    }

    const installButton = [...document.querySelectorAll('.install-button')].find(b => b.dataset.serverKey === serverKey);
    const outputElement = typeof window.getInstallOutputElement === 'function' ? window.getInstallOutputElement(serverKey) : document.getElementById(`install-output-${serverKey}`);

    if (!outputElement || !installButton) {
        console.error(`Could not find install button or output area for ${serverKey}`);
        return;
    }

    if (!window.adminEventSource || window.adminEventSource.readyState !== EventSource.OPEN) {
         console.log("Admin SSE not connected, attempting to connect before install...");
         if (typeof window.connectAdminSSE === 'function') {
            window.connectAdminSSE(); 
         } else {
             console.error("connectAdminSSE function not found.");
             if(typeof window.appendToInstallOutput === 'function') {
                window.appendToInstallOutput(serverKey, "Error: Cannot establish connection for live updates.\n", true);
             }
             return;
         }
    }

    outputElement.innerHTML = ''; 
    outputElement.style.display = 'block'; 
    if(typeof window.appendToInstallOutput === 'function') {
        window.appendToInstallOutput(serverKey, `Starting installation check for ${serverKey}...\n`);
    }
    installButton.disabled = true;
    installButton.textContent = 'Installing...';

    try {
        const response = await fetch(`/admin/server/install/${encodeURIComponent(serverKey)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
        });
        const result = await response.json();

        if (!response.ok || !result.success) {
            const errorMsg = `Error starting installation process: ${result.error || response.statusText}\n`;
            if(typeof window.appendToInstallOutput === 'function') window.appendToInstallOutput(serverKey, errorMsg, true);
            installButton.disabled = false; 
            installButton.textContent = 'Install Failed';
            return;
        }
        if(typeof window.appendToInstallOutput === 'function') {
            window.appendToInstallOutput(serverKey, `Installation process initiated. Waiting for live output via SSE...\n`);
        }
    } catch (error) {
        console.error(`Error initiating installation for ${serverKey}:`, error);
        const errorMsg = `Network error initiating installation: ${error.message}\n`;
        if(typeof window.appendToInstallOutput === 'function') window.appendToInstallOutput(serverKey, errorMsg, true);
        installButton.disabled = false; 
        installButton.textContent = 'Install Failed';
    }
}


// Every backend field the Servers form edits, for any transport. On save these
// come from the form only; every other field is carried over unchanged.
const FORM_MANAGED_FIELDS = ['name', 'active', 'type', 'lazy', 'description', 'callTimeoutMs', 'url', 'apiKey', 'bearerToken',
    'command', 'args', 'env', 'installDirectory', 'installCommands'];

function initializeServerSaveListener() {
    const localSaveConfigButton = document.getElementById('save-config-button');
    const localServerListDiv = document.getElementById('server-list');
    const localSaveStatus = document.getElementById('save-status');

    if (!localSaveConfigButton || !localServerListDiv || !localSaveStatus) {
        console.error("Save listener setup failed: Missing crucial DOM elements for servers section.");
        return;
    }

    // Resolves to true once the configuration is saved. `afterSave` runs between
    // the save and the reload that starts the servers (the wizard's rule group).
    const save = async ({ afterSave } = {}) => {
        while (serverPost) await serverPost.catch(() => {}); // then this one starts from its result
        showServerNote('');
        const blocked = serverSaveBlockedReason();
        if (blocked) {
            // A failed or unfinished load: never turn an error page into a file.
            localSaveStatus.textContent = `Not saved: ${blocked}`;
            localSaveStatus.style.color = 'red';
            return;
        }
        localSaveStatus.textContent = 'Saving server configuration...';
        localSaveStatus.style.color = 'orange';
        // POST /admin/config replaces the whole file, so carry over the top-level
        // settings this tab doesn't edit (proxy retries, serverToolnameSeparator,
        // ...); only mcpServers is rebuilt from the form.
        const newConfig = { ...(window.currentServerConfig || {}), mcpServers: {} };
        const entries = localServerListDiv.querySelectorAll('.server-entry');
        const sent = [];
        let isValid = true;
        let errorMsg = '';

        entries.forEach(entryDiv => {
            if (!isValid) return;

            const newKeyInput = entryDiv.querySelector('.server-key-input');
            const newKey = newKeyInput.value.trim();

            if (!newKey) {
                isValid = false; errorMsg = 'Server Key cannot be empty.'; newKeyInput.style.border = '1px solid red'; return;
            } else { newKeyInput.style.border = ''; }

            if (newConfig.mcpServers.hasOwnProperty(newKey)) {
                 isValid = false; errorMsg = `Duplicate Server Key: "${newKey}".`; newKeyInput.style.border = '1px solid red'; return;
            }

            const nameInput = entryDiv.querySelector('.server-name-input');
            const activeInput = entryDiv.querySelector('.server-active-input');
            const urlInput = entryDiv.querySelector('.server-url-input');
            const apiKeyInput = entryDiv.querySelector('.server-apikey-input');
            const bearerTokenInput = entryDiv.querySelector('.server-bearertoken-input');
            const commandInput = entryDiv.querySelector('.server-command-input');
            const argsInput = entryDiv.querySelector('.server-args-input');
            const envVarsContainer = entryDiv.querySelector('.env-vars-container');
            const installDirInputFromForm = entryDiv.querySelector('.server-install-dir-input'); // Renamed to avoid conflict
            const installCmdsInput = entryDiv.querySelector('.server-install-cmds-input');

            const serverType = entryDiv.dataset.serverType || (urlInput ? 'sse' : (commandInput ? 'stdio' : 'unknown'));
            const serverData = {
                name: nameInput.value.trim() || undefined,
                active: activeInput.checked,
                type: serverType
            };
            // Lets the server find a renamed backend's stored secrets; not saved.
            if (entryDiv.dataset.serverKey && entryDiv.dataset.serverKey !== newKey) serverData._originalKey = entryDiv.dataset.serverKey;
            const lazyInput = entryDiv.querySelector('.server-lazy-input');
            const descriptionInput = entryDiv.querySelector('.server-description-input');
            if (lazyInput && lazyInput.checked) serverData.lazy = true;
            const description = descriptionInput ? descriptionInput.value.trim() : '';
            if (description) serverData.description = description;
            // Seconds in the form, milliseconds in the config (callTimeoutMs).
            const callTimeoutInput = entryDiv.querySelector('.server-call-timeout-input');
            const callTimeoutText = callTimeoutInput ? callTimeoutInput.value.trim() : '';
            if (callTimeoutText) {
                const ms = Math.round(Number(callTimeoutText) * 1000);
                if (!Number.isFinite(ms) || ms < 1000 || ms > 3600000) {
                    isValid = false; errorMsg = `Call timeout for "${newKey}" must be from 1 to 3600 seconds.`;
                    callTimeoutInput.style.border = '1px solid red'; return;
                }
                callTimeoutInput.style.border = '';
                serverData.callTimeoutMs = ms;
            } else if (callTimeoutInput) { callTimeoutInput.style.border = ''; }

            if (serverType === 'sse' || serverType === 'http') {
                serverData.url = urlInput.value.trim();
                if (!serverData.url) { isValid = false; errorMsg = `URL required for ${serverType.toUpperCase()} server "${newKey}".`; urlInput.style.border = '1px solid red'; }
                else { urlInput.style.border = ''; }
                const apiKey = apiKeyInput.value.trim();
                const bearerToken = bearerTokenInput.value.trim();
                if (apiKey) serverData.apiKey = apiKey;
                if (bearerToken) serverData.bearerToken = bearerToken;
            } else if (serverType === 'stdio') {
                serverData.command = commandInput.value.trim();
                if (!serverData.command) { isValid = false; errorMsg = `Command required for Stdio server "${newKey}".`; commandInput.style.border = '1px solid red'; }
                else { commandInput.style.border = ''; }
                // Exactly as entered, or the original array if untouched (ServerArgs above).
                try {
                    serverData.args = ServerArgs.read(entryDiv);
                    argsInput.style.border = '';
                } catch (e) {
                    isValid = false; errorMsg = `Arguments for "${newKey}" ${e.message}.`; argsInput.style.border = '1px solid red'; return;
                }
                serverData.env = {};
                if (envVarsContainer) {
                    envVarsContainer.querySelectorAll('.env-var-row').forEach(row => {
                        const envKeyInput = row.querySelector('.env-key-input');
                        const envValueInput = row.querySelector('.env-value-input');
                        const key = envKeyInput.value.trim();
                        const value = envValueInput.value; // Keep value as is, don't trim
                        if (key) {
                            if (serverData.env.hasOwnProperty(key)) {
                                isValid = false; errorMsg = `Duplicate env key "${key}" for server "${newKey}".`;
                                envKeyInput.style.border = '1px solid red';
                            } else { serverData.env[key] = value; envKeyInput.style.border = '';}
                        } else if (value) { // Only error if value is present but key is not
                             isValid = false; errorMsg = `Env key cannot be empty if value is set for server "${newKey}".`;
                             envKeyInput.style.border = '1px solid red';
                        } else {
                            envKeyInput.style.border = ''; // Clear border if both are empty
                        }
                    });
                }
                if (!isValid) return; // Exit early if env var validation failed
                if (installDirInputFromForm && installCmdsInput) {
                    const installDir = installDirInputFromForm.value.trim();
                    const installCmds = installCmdsInput.value.trim().split('\n').map(cmd => cmd.trim()).filter(cmd => cmd);
                    if (installDir) {
                         serverData.installDirectory = installDir;
                         serverData.installCommands = installCmds; // Can be empty array
                    } else if (installCmds.length > 0) { // Only error if commands exist but dir doesn't
                         isValid = false; errorMsg = `Install Directory required if Install Commands provided for "${newKey}".`;
                         installDirInputFromForm.style.border = '1px solid red';
                    } else {
                        if (installDirInputFromForm) installDirInputFromForm.style.border = ''; // Clear border if both are empty
                    }
                }
            } else {
                 isValid = false; errorMsg = `Unknown or unhandled server type "${serverType}" for server "${newKey}".`;
                 const header = entryDiv.querySelector('.server-header');
                 if(header) header.style.border = '1px solid red';
            }

            if (isValid) {
                 // Keys this form doesn't edit (required, probe, ...) come from the
                 // entry as loaded, found by its original key so a rename keeps them.
                 // The form's own fields always come from the form, so one the admin
                 // cleared stays cleared.
                 const loaded = window.currentServerConfig && window.currentServerConfig.mcpServers;
                 const original = loaded && Object.prototype.hasOwnProperty.call(loaded, entryDiv.dataset.serverKey) ? loaded[entryDiv.dataset.serverKey] : null;
                 if (original && typeof original === 'object') {
                     for (const [k, v] of Object.entries(original)) {
                         if (!FORM_MANAGED_FIELDS.includes(k) && k !== '_originalKey') serverData[k] = v;
                     }
                     // An existing entry keeps the shape it was loaded with: a
                     // managed field it didn't have, whose form value is only the
                     // default the form shows for it, is left out. Adding it would
                     // change the entry's config, and the next reload would
                     // reconnect a backend nobody touched. The type isn't editable
                     // here, so an entry without one keeps it absent.
                     const lacks = (k) => entryDiv.dataset.newEntry !== 'true' && !Object.prototype.hasOwnProperty.call(original, k);
                     const isEmpty = (v) => v == null || (Array.isArray(v) ? v.length === 0 : typeof v === 'object' && Object.keys(v).length === 0);
                     if (lacks('active') && serverData.active === true) delete serverData.active;
                     if (lacks('type')) delete serverData.type;
                     for (const k of ['env', 'args', 'installCommands']) if (lacks(k) && isEmpty(serverData[k])) delete serverData[k];
                     // The directory field holds a form default unless the admin
                     // typed in it (installDirManuallyEdited, set by its input
                     // listener); a value they typed is kept even if it equals the
                     // default. An empty command list counts as no commands.
                     if (lacks('installDirectory') && isEmpty(serverData.installCommands) && entryDiv.dataset.installDirManuallyEdited !== 'true') delete serverData.installDirectory;
                 }
                 newConfig.mcpServers[newKey] = serverData;
                 sent.push({ entryDiv, key: newKey, state: formState(entryDiv), sent: serverData });
                 const header = entryDiv.querySelector('.server-header');
                 if(header) header.style.border = '';
            }
        });

        if (!isValid) {
            localSaveStatus.textContent = `Error: ${errorMsg}`;
            localSaveStatus.style.color = 'red';
            clearStatusLater(localSaveStatus, 5000, 'green');
            return;
        }

        // Cleared before the save, so an edit made while it runs marks the page again.
        const wasDirty = window.isServerConfigDirty;
        window.isServerConfigDirty = false;
        return sendServerConfig(newConfig, {
            afterSave,
            onSaved: () => (window.isServerConfigDirty ? showSavedEntries(sent) : renderServerConfig(window.currentServerConfig)),
            onNotSaved: () => { window.isServerConfigDirty ||= wasDirty; },
        });
    };
    localSaveConfigButton.addEventListener('click', () => save());
    window.saveServerConfig = save;
}

// Expose functions to be called from script.js
window.loadServerConfig = loadServerConfig;
window.renderServerEntry = renderServerEntry; // Keep this exposed if script.js uses it directly
window.addInstallButtonListeners = addInstallButtonListeners;
window.handleInstallClick = handleInstallClick;
window.initializeServerSaveListener = initializeServerSaveListener;

// --- Helper function to add a new server entry of a specific type ---
// This can be called by buttons in index.html (via script.js)
window.addNewServerEntry = function(type) {
    if (!serverListDiv) {
        console.error("Cannot add new server: serverListDiv not found.");
        return;
    }
    let newKeyNumber = 1;
    // On the page counts too: an entry added while a save ran is not in the config it returned.
    const taken = (name) => Object.hasOwn(window.currentServerConfig?.mcpServers ?? {}, name)
        || [...serverListDiv.querySelectorAll('.server-entry')].some(e => e.dataset.serverKey === name);
    while (taken(`new_${type}_server_${newKeyNumber}`)) {
        newKeyNumber++;
    }
    const newKey = `new_${type}_server_${newKeyNumber}`;

    const defaultConfig = {
        name: `New ${type.toUpperCase()} Server`,
        active: true,
        type: type
    };

    if (type === 'stdio') {
        defaultConfig.command = "";
        defaultConfig.args = [];
        defaultConfig.env = {};
    } else if (type === 'sse' || type === 'http') {
        defaultConfig.url = "";
    }
    
    // Add to current config in memory (optional, but good for consistency if not saving immediately)
    if (!window.currentServerConfig) window.currentServerConfig = { mcpServers: {} };
    if (!window.currentServerConfig.mcpServers) window.currentServerConfig.mcpServers = {};
    window.currentServerConfig.mcpServers[newKey] = defaultConfig;

    renderServerEntry(newKey, defaultConfig, true); // Render expanded
    window.isServerConfigDirty = true;
    const newEntryDiv = serverListDiv.querySelector(`.server-entry[data-server-key="${newKey}"]`);
    if (newEntryDiv) {
        newEntryDiv.scrollIntoView({ behavior: 'smooth', block: 'center' });
        const keyInput = newEntryDiv.querySelector('.server-key-input');
        if(keyInput) keyInput.focus();
    }
}

console.log("servers.js loaded");