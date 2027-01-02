// --- Global State Variables ---
var currentServerConfig = {};
var currentToolConfig = { tools: {} };
var discoveredTools = [];
var toolDataLoaded = false;
var adminEventSource = null; // This is the local variable for the current EventSource instance
var effectiveToolsFolder = 'tools'; // Default value if not fetched or empty
window.effectiveToolsFolder = effectiveToolsFolder; // Expose globally
window.adminEventSource = null; // Expose adminEventSource globally from the start and keep it as a data property
window.isServerConfigDirty = false; // Initialize and expose globally

// --- DOM Elements (Commonly used) ---
const loginSection = document.getElementById('login-section');
const mainContent = document.getElementById('main-content');
const mainNav = document.getElementById('main-nav');
const loginForm = document.getElementById('login-form');
const loginError = document.getElementById('login-error');
const navServersButton = document.getElementById('nav-servers');
const navToolsButton = document.getElementById('nav-tools');
const navUsersButton = document.getElementById('nav-users');
const navMailboxesButton = document.getElementById('nav-mailboxes');
const navDeployKeyButton = document.getElementById('nav-deploykey');
const navTerminalButton = document.getElementById('nav-terminal');
const navHelpButton = document.getElementById('nav-help');
const navRequestsButton = document.getElementById('nav-requests');
const navReviewButton = document.getElementById('nav-review');
const navSshRulesButton = document.getElementById('nav-sshrules');
const navCatalogButton = document.getElementById('nav-catalog');
const logoutButton = document.getElementById('logout-button');
const serversSection = document.getElementById('servers-section');
const toolsSection = document.getElementById('tools-section');
const saveStatus = document.getElementById('save-status');
const saveToolStatus = document.getElementById('save-tool-status');
const addStdioButton = document.getElementById('add-stdio-server-button');
const addSseButton = document.getElementById('add-sse-server-button');

// Elements for Parse Config Modal
const parseServerConfigButton = document.getElementById('parse-server-config-button');
const parseConfigModal = document.getElementById('parse-config-modal');
const closeParseModalButton = document.getElementById('close-parse-modal');
const jsonConfigInput = document.getElementById('json-config-input');
const executeParseConfigButton = document.getElementById('execute-parse-config-button');
const cancelParseConfigButton = document.getElementById('cancel-parse-config-button');
const parseConfigError = document.getElementById('parse-config-error');


// --- Admin SSE Connection & Handlers (Common) ---
let adminSseRetry = null;     // the timer of the next attempt after a break
let adminSseRetryMs = 0;      // how long the last wait was; 0: none since a connection that held
let adminSseEnded = false;    // the session has ended: no more attempts until the page is used again
let adminSseMissed = false;   // there was a break, and nothing has been read again since
let adminSseSilence = null;   // runs out when nothing at all arrives
let adminSseStable = null;    // runs out when the connection has held
// The gateway sends keep_alive every 25 s: two are missing by then. A connection
// can die without the browser noticing (a laptop that slept, a dropped NAT entry).
const ADMIN_SSE_SILENCE_MS = 60_000;
const ADMIN_SSE_STABLE_MS = 30_000;

/** After a break nothing said meanwhile arrived: read again what the page shows live. */
async function resyncAfterBreak() {
    window.loadBackendStatus?.();
    window.loadToolPins?.();
    try {
        const { response } = await window.adminRequest('/admin/ssh-rules');
        const revision = response.headers.get('X-Config-Revision');
        if (!response.ok) return;
        // 'none' says nothing: the last good copy may differ or not, so the tab compares the rules themselves.
        if (revision === 'none') window.SshRules?.recheck();
        else if (revision !== window.SshRules?.revision) window.SshRules?.onRulesChanged(revision);
    } catch { /* the next event or opening the tab reads it */ }
}

/** Close the connection, if any; what is shown live is not certain from now on. */
function closeAdminSSE() {
    for (const timer of [adminSseRetry, adminSseSilence, adminSseStable]) clearTimeout(timer);
    if (adminEventSource) adminEventSource.close();
    adminEventSource = null;
    window.adminEventSource = null;
    adminSseRetry = null;
    adminSseEnded = false;
    window.setLocksLive?.(false);
}

function stopAdminSSE() {
    closeAdminSSE();
    adminSseRetryMs = 0;
    adminSseMissed = false;
}

/** The connection broke, or is silent for too long: open a new one after a wait that grows. */
function retryAdminSSE() {
    closeAdminSSE();
    adminSseMissed = true;
    adminSseRetryMs = Math.min(adminSseRetryMs * 2 || 2000, 60_000);
    const retry = adminSseRetry = setTimeout(connectAdminSSE, adminSseRetryMs);
    // An EventSource doesn't say why it failed. When the session has ended (every gateway
    // restart does that) asking again is no use; what is typed on the page stays.
    window.adminRequest?.('/admin/locks').then(({ response }) => {
        if (response.status !== 401 || adminSseRetry !== retry || adminEventSource) return;
        clearTimeout(retry);
        adminSseEnded = true;
        window.updateLocksBadge?.(null);
    }).catch(() => { /* not reachable: the next attempt */ });
}

// Back on the page: the admin may have signed in again in another tab.
window.addEventListener('focus', () => {
    if (adminSseEnded) { adminSseEnded = false; connectAdminSSE(); }
});

/** Something arrived (or a connection was just asked for): wait for the next sign of life. */
function adminSseAlive() {
    clearTimeout(adminSseSilence);
    adminSseSilence = setTimeout(() => {
        console.error(`Admin SSE: nothing arrived for ${ADMIN_SSE_SILENCE_MS / 1000} s; connecting again.`);
        retryAdminSSE();
    }, ADMIN_SSE_SILENCE_MS);
}

function connectAdminSSE() {
    clearTimeout(adminSseRetry);
    if (window.adminEventSource && window.adminEventSource.readyState !== EventSource.CLOSED) { 
        console.log("Admin SSE connection already open or connecting.");
        return;
    }
    console.log("Attempting to connect Admin SSE...");
    adminEventSource = new EventSource('/admin/sse/updates'); 
    window.adminEventSource = adminEventSource; 
    adminSseAlive();
    /** Every event is a sign of life, whatever it says. */
    const on = (name, handler) => adminEventSource.addEventListener(name, (ev) => { adminSseAlive(); handler(ev); });

    adminEventSource.onopen = function() { console.log("Admin SSE connection opened successfully."); };
    adminEventSource.onerror = function(err) {
        console.error("Admin SSE error:", err);
        retryAdminSSE();
        console.log("Admin SSE connection closed due to error.");
    };
    on('tool_pins_changed', (ev) => {
        try { window.updateToolPinsBadge?.(JSON.parse(ev.data).pending); } catch { /* ignore */ }
        if (document.getElementById('review-section')?.style.display !== 'none') window.loadToolPins?.();
    });
    on('backend_state', () => { window.loadBackendStatus?.(); });
    // Admin lock badge in the header (locks.js); unreadable data shows Unknown.
    on('locks_changed', (ev) => {
        let data = null;
        try { data = JSON.parse(ev.data); } catch { /* shown as Unknown */ }
        window.updateLocksBadge?.(data);
    });
    on('ssh_rules_changed', (ev) => {
        let revision = null;
        try { revision = JSON.parse(ev.data).revision; } catch { /* unknown: read again */ }
        window.SshRules?.onRulesChanged(revision);
    });
    on('ssh_rule_blocked', (ev) => {
        try { window.SshRulesMap?.onRuleBlocked(JSON.parse(ev.data)); } catch { /* only the 3D map shows it */ }
    });
    on('connected', function(event) {
        try {
            const data = JSON.parse(event.data);
            console.log("Admin SSE connected message:", data.message);
        } catch (e) {
            console.error("Error parsing 'connected' event data:", e, event.data);
        }
        // Not at once: a proxy that lets it connect and then cuts it would be asked every 2 s.
        clearTimeout(adminSseStable);
        adminSseStable = setTimeout(() => { adminSseRetryMs = 0; }, ADMIN_SSE_STABLE_MS);
        window.setLocksLive?.(true); // reads the lock again
        if (adminSseMissed) { adminSseMissed = false; resyncAfterBreak(); }
    });
    on('keep_alive', () => {});
    on('install_info', handleInstallUpdate);
    on('install_stdout', handleInstallUpdate);
    on('install_stderr', handleInstallUpdate);
    on('install_error', handleInstallError);
    on('install_complete', handleInstallComplete);
    console.log("Admin SSE event listeners added.");
}

function getInstallOutputElement(serverKey) {
     return document.getElementById(`install-output-${serverKey}`);
}

function appendToInstallOutput(serverKey, text, isError = false) {
    const outputElement = getInstallOutputElement(serverKey);
    if (outputElement) {
        const span = document.createElement('span');
        const formattedText = text.replace(/\\n/g, '\n');
        span.textContent = formattedText.endsWith('\n') ? formattedText : formattedText + '\n';
        if (isError) {
            span.style.color = '#ff6b6b'; span.style.fontWeight = 'bold';
        } else if (event && event.type === 'install_stderr') { 
             span.style.color = '#ffa07a';
        } else if (event && event.type === 'install_info') { 
             span.style.color = '#87cefa';
        }
        outputElement.appendChild(span);
        requestAnimationFrame(() => { outputElement.scrollTop = outputElement.scrollHeight; });
    }
}

function handleInstallUpdate(event) { 
    try {
        const data = JSON.parse(event.data);
        const textToAdd = data.output || data.message || '';
        const isStdErr = event.type === 'install_stderr';
        appendToInstallOutput(data.serverKey, textToAdd, isStdErr);
    } catch (e) { console.error("Error parsing install update event data:", e, event.data); }
}

function handleInstallError(event) {
    try {
        const data = JSON.parse(event.data);
        const errorText = `\n--- ERROR ---\n${data.error}\n-------------\n`;
        appendToInstallOutput(data.serverKey, errorText, true);
        const installButton = document.querySelector(`.install-button[data-server-key="${data.serverKey}"]`);
        if (installButton) { installButton.textContent = 'Install Failed'; installButton.disabled = false; }
    } catch (e) { console.error("Error parsing install error event data:", e, event.data); }
}

function handleInstallComplete(event) {
     try {
        const data = JSON.parse(event.data);
        const completeText = `\n--- Installation Complete (Exit Code: ${data.code}) ---\n${data.message}\n-------------\n`;
        appendToInstallOutput(data.serverKey, completeText, data.code !== 0);
        const installButton = document.querySelector(`.install-button[data-server-key="${data.serverKey}"]`);
        if (installButton) { installButton.textContent = data.code === 0 ? 'Install Complete' : 'Install Failed'; installButton.disabled = false; }
    } catch (e) { console.error("Error parsing install complete event data:", e, event.data); }
}

async function triggerReload(statusElement) {
    if (!statusElement) return;
    statusElement.textContent += ' Reloading configuration...';
    statusElement.style.color = 'orange';
    try {
        const reloadResponse = await fetch('/admin/server/reload', { method: 'POST' });
        const reloadResult = await reloadResponse.json();
        if (reloadResponse.ok && reloadResult.success) {
            statusElement.textContent = 'Configuration Saved & Reloaded Successfully!';
            statusElement.style.color = 'green';
             if (toolsSection && toolsSection.style.display === 'block' && typeof loadToolData === 'function') {
                toolDataLoaded = false; loadToolData();
            }
        } else {
             statusElement.textContent = `Save successful, but failed to reload: ${reloadResult.error || reloadResponse.statusText}`;
             statusElement.style.color = 'red';
        }
    } catch (reloadError) {
        const errorMessage = (reloadError instanceof Error) ? reloadError.message : String(reloadError);
        statusElement.textContent = `Save successful, but network error during reload: ${errorMessage}`;
        statusElement.style.color = 'red';
    } finally {
         clearStatusLater(statusElement, 7000, 'green');
    }
}
window.triggerReload = triggerReload;
window.connectAdminSSE = connectAdminSSE;
window.appendToInstallOutput = appendToInstallOutput;
window.getInstallOutputElement = getInstallOutputElement;

// --- Opt-in admin features (terminal, install runner, deploy keys) ---
// The server does not mount a feature's routes when it is off; this only hides
// the controls that would hit them. Anything not reported as on counts as off.
window.adminFeatures = {};
const featureOn = (name) => window.adminFeatures[name]?.enabled === true;
const featureOffMessage = (name) => window.adminFeatures[name]?.message || 'Disabled by the administrator.';
window.featureOn = featureOn;
window.featureOffMessage = featureOffMessage;

async function loadAdminFeatures() {
    try {
        const response = await fetch('/admin/features');
        window.adminFeatures = response.ok ? await response.json() : {};
    } catch (err) {
        console.error("Error fetching admin features:", err);
        window.adminFeatures = {};
    }
    applyAdminFeatures();
}

function applyAdminFeatures() {
    if (navTerminalButton) {
        navTerminalButton.style.display = featureOn('terminal') ? '' : 'none';
        navTerminalButton.title = featureOn('terminal') ? '' : featureOffMessage('terminal');
    }
    const deployOn = featureOn('deployKeys');
    const deployForm = document.getElementById('deploy-key-form');
    const deployDisabled = document.getElementById('deploy-key-disabled');
    if (deployForm) deployForm.style.display = deployOn ? '' : 'none';
    if (deployDisabled) {
        deployDisabled.style.display = deployOn ? 'none' : 'block';
        deployDisabled.querySelector('.feature-disabled-message').textContent = featureOffMessage('deployKeys');
    }
    const wizardNo = document.getElementById('wz-trust-no-choice');
    const wizardNote = document.getElementById('wz-deploy-disabled');
    if (wizardNo) wizardNo.style.display = deployOn ? '' : 'none';
    if (wizardNote) {
        wizardNote.style.display = deployOn ? 'none' : 'block';
        wizardNote.textContent = `Installing the key from here is off. ${featureOffMessage('deployKeys')} ` +
            'Add the gateway key to the host yourself (Deploy Key tab shows it), then continue.';
    }
}

const showSection = (sectionId) => {
    document.querySelectorAll('.admin-section').forEach(section => {
        section.style.display = 'none';
    });
    document.querySelectorAll('#main-nav .nav-button').forEach(button => {
        button.classList.remove('active');
    });
    const targetSection = document.getElementById(sectionId);
    if (targetSection) {
        targetSection.style.display = 'block';
        const sectionPrefix = sectionId.split('-')[0];
        const activeButton = document.getElementById(`nav-${sectionPrefix}`);
        if (activeButton) {
            activeButton.classList.add('active');
        }
    } else {
        console.warn(`Section with ID "${sectionId}" not found.`);
    }
};

const checkLoginStatus = async () => {
    try {
        const response = await fetch('/admin/config');
        if (response.ok) {
            handleLoginSuccess();
        } else if (response.status === 401) {
            handleLogoutSuccess();
        } else {
             loginError.textContent = `Error connecting (${response.status}). Server running?`;
             handleLogoutSuccess();
        }
    } catch (error) {
        loginError.textContent = 'Network error connecting to server.';
        handleLogoutSuccess();
    }
};

const handleLoginSuccess = async () => { 
    if (logoutButton) logoutButton.style.display = 'inline-block'; 
    loginSection.style.display = 'none';
    mainNav.style.display = 'flex';
    mainContent.style.display = 'block';
    
    try {
        const envResponse = await fetch('/admin/environment');
        if (envResponse.ok) {
            const envData = await envResponse.json();
            window.effectiveToolsFolder = (envData.toolsFolder && envData.toolsFolder.trim() !== '') ? envData.toolsFolder.trim() : 'tools';
            console.log("Effective TOOLS_FOLDER set to:", window.effectiveToolsFolder);
            if (envData.sshKeyPath) window.gatewaySshKeyPath = envData.sshKeyPath;
            // Pre-fill the "Server name" box (Users tab) with this gateway's own name.
            if (envData.clientName) {
                window.gatewayClientName = envData.clientName;
                const nameInput = document.getElementById('config-server-name');
                if (nameInput) nameInput.value = envData.clientName;
            }
        } else {
            console.warn("Failed to fetch environment info, defaulting effectiveToolsFolder to 'tools'.");
            window.effectiveToolsFolder = 'tools';
        }
    } catch (err) {
        console.error("Error fetching environment info (TOOLS_FOLDER):", err);
        window.effectiveToolsFolder = 'tools';
    }
    // Before the server list renders: it decides whether to show Install buttons.
    await loadAdminFeatures();
    applyFeedbackVersion();

    window.startPolicyBanner?.();
    showSection('servers-section');
    if (typeof loadServerConfig === 'function') {
        await loadServerConfig(); 
        window.isServerConfigDirty = false; 
    } else { console.error("loadServerConfig function not found."); }
    toolDataLoaded = false;
    loginError.textContent = '';
    connectAdminSSE();

    if (typeof initializeServerSaveListener === 'function') {
        initializeServerSaveListener();
    } else { console.error("initializeServerSaveListener function not found."); }
     if (typeof initializeToolSaveListener === 'function') {
        initializeToolSaveListener();
    } else { console.error("initializeToolSaveListener function not found."); }
    if (typeof window.initializeResetAllToolOverridesListener === 'function') { // Call the new initializer
        window.initializeResetAllToolOverridesListener();
    } else { console.error("initializeResetAllToolOverridesListener function not found on window."); }
    if (typeof window.initializeUsersSection === 'function') {
        window.initializeUsersSection();
    } else { console.error("initializeUsersSection function not found on window."); }
    if (typeof window.initializeMailAccountsSection === 'function') {
        window.initializeMailAccountsSection();
    } else { console.error("initializeMailAccountsSection function not found on window."); }
    if (typeof window.initializeDeployKeySection === 'function') {
        window.initializeDeployKeySection();
    } else { console.error("initializeDeployKeySection function not found on window."); }
    // Pending tool reviews (tool-pins.js): show the count on the Review tab from the start.
    window.loadToolPins?.();
    // The "AI rule edits" lock badge in the header (locks.js).
    window.loadLocksBadge?.();
};

const handleLogoutSuccess = () => {
    if (logoutButton) logoutButton.style.display = 'none'; 
    window.SshRules?.reset(); // the lock badge too
    window.stopPolicyBanner?.();
    window.showServerNote?.('');
    loginSection.style.display = 'block';
    mainNav.style.display = 'none';
    document.querySelectorAll('.admin-section').forEach(section => { section.style.display = 'none'; });
    const serverList = document.getElementById('server-list'); if (serverList) serverList.innerHTML = '';
    const toolList = document.getElementById('tool-list'); if (toolList) toolList.innerHTML = '';
    currentServerConfig = {}; currentToolConfig = { tools: {} }; discoveredTools = []; toolDataLoaded = false;
    loginError.textContent = '';
    if (adminEventSource || adminSseRetry || adminSseEnded) {
        stopAdminSSE();
        console.log("Admin SSE closed on logout."); 
    }
    window.isServerConfigDirty = false; 
};

function handleParseConfigExecute() {
    if (!jsonConfigInput || !parseConfigError) return;
    const jsonString = jsonConfigInput.value;
    parseConfigError.textContent = '';

    try {
        const parsed = JSON.parse(jsonString);
        let serversToAdd = {};

        if (parsed.mcpServers && typeof parsed.mcpServers === 'object') {
            serversToAdd = parsed.mcpServers;
        } else if (typeof parsed === 'object') {
            const keys = Object.keys(parsed);
            let allValuesAreServerConfs = keys.length > 0; 
            for (const key of keys) {
                if (!(typeof parsed[key] === 'object' && parsed[key] !== null && (parsed[key].command || parsed[key].url))) {
                    allValuesAreServerConfs = false;
                    break;
                }
            }
            if (allValuesAreServerConfs) { 
                serversToAdd = parsed;
            } else if (parsed.command || parsed.url) { 
                const newKey = `parsed_server_${Date.now()}`;
                serversToAdd[newKey] = parsed;
            } else {
                throw new Error("Invalid JSON. Expected 'mcpServers' object, an object of server configurations, or a single server config object.");
            }
        } else {
            throw new Error("Invalid JSON input. Not an object.");
        }

        let serversAddedCount = 0;
        for (const key in serversToAdd) {
            if (Object.prototype.hasOwnProperty.call(serversToAdd, key)) {
                const serverConf = serversToAdd[key];
                if (typeof serverConf !== 'object' || serverConf === null) {
                    console.warn(`Skipping invalid server entry for key ${key} in parsed JSON.`);
                    continue;
                }

                // If URL is provided but type is missing, default to SSE
                if (serverConf.url && !serverConf.type) {
                    serverConf.type = 'sse';
                    console.log(`Auto-filled type 'sse' for server ${key} based on URL presence.`);
                }

                // Auto-fill installDirectory for Stdio servers if missing
                if (serverConf.type === 'stdio' && !serverConf.installDirectory) {
                    serverConf.installDirectory = `${window.effectiveToolsFolder || 'tools'}/${key}`;
                     console.log(`Auto-filled installDirectory for ${key}: ${serverConf.installDirectory}`);
                }

                if (typeof window.renderServerEntry === 'function') {
                    window.renderServerEntry(key, serverConf, true);
                    serversAddedCount++;
                } else {
                    console.error("renderServerEntry function not found.");
                    parseConfigError.textContent = "Error: UI function to add server not found.";
                    return;
                }
            }
        }

        if (serversAddedCount > 0) {
            if (typeof window.addInstallButtonListeners === 'function') window.addInstallButtonListeners();
            window.isServerConfigDirty = true; 
            jsonConfigInput.value = ''; 
            parseConfigModal.style.display = 'none'; 
            alert(`${serversAddedCount} server(s) parsed and added to the UI. Remember to save the configuration.`);
        } else if (Object.keys(serversToAdd).length > 0) {
             parseConfigError.textContent = "No valid server entries found in the provided JSON.";
        } else {
            parseConfigError.textContent = "No servers found in the provided JSON to add.";
        }
    } catch (error) {
        console.error("Error parsing JSON config:", error);
        parseConfigError.textContent = `Error parsing JSON: ${error.message}`;
    }
}

// Identify this gateway on the page (incl. the login screen, before auth) so an
// admin with several IP-only tabs open can tell them apart. Sets the browser tab
// title, the header text, and an optional accent color.
// After login: put the release version into the feedback links. Only the
// version goes in; GitHub shows an editable draft and never submits on its own.
async function applyFeedbackVersion() {
    try {
        const r = await fetch('/admin/version');
        if (!r.ok) return;
        const { version } = await r.json();
        if (typeof version !== 'string') return;
        for (const id of ['report-problem-link', 'suggest-feature-link']) {
            const link = document.getElementById(id);
            if (!link) continue;
            const url = new URL(link.href);
            url.searchParams.set('version', version);
            link.href = url.href;
        }
    } catch (_) { /* links still work without the version */ }
}
window.applyFeedbackVersion = applyFeedbackVersion;

async function applyGatewayBranding() {
    try {
        const r = await fetch('/admin/info');
        if (!r.ok) return;
        const info = await r.json();
        if (info.name) {
            document.title = `${info.name} · Patchbay Gateway`;
            const h1 = document.getElementById('app-title');
            if (h1) h1.textContent = `Patchbay Gateway · ${info.name}`;
        }
        if (info.color) {
            // Drive the whole theme (header, active tab, buttons, focus rings)
            // off the gateway's accent color.
            document.documentElement.style.setProperty('--accent', info.color);
        }
    } catch (e) { /* non-fatal: fall back to the generic title */ }
}

document.addEventListener('DOMContentLoaded', () => {
    applyGatewayBranding();
    if (navServersButton) navServersButton.addEventListener('click', () => showSection('servers-section'));
    if (navToolsButton) {
        navToolsButton.addEventListener('click', () => {
            showSection('tools-section');
            if (!toolDataLoaded && typeof loadToolData === 'function') loadToolData();
            else if (typeof loadToolData !== 'function') console.error("loadToolData not found.");
        });
    }
    if (navUsersButton) {
        navUsersButton.addEventListener('click', () => {
            showSection('users-section');
            if (typeof window.loadUserList === 'function') window.loadUserList();
            else console.error("loadUserList not found.");
        });
    }
    if (navMailboxesButton) {
        navMailboxesButton.addEventListener('click', () => {
            showSection('mailboxes-section');
            if (typeof window.loadMailAccountList === 'function') window.loadMailAccountList();
            else console.error("loadMailAccountList not found.");
        });
    }
    if (navDeployKeyButton) {
        navDeployKeyButton.addEventListener('click', () => {
            showSection('deploykey-section');
            if (typeof window.loadGatewayPublicKey === 'function') window.loadGatewayPublicKey();
            else console.error("loadGatewayPublicKey not found.");
        });
    }
    if (navHelpButton) navHelpButton.addEventListener('click', () => showSection('help-section'));
    if (navReviewButton) {
        navReviewButton.addEventListener('click', () => {
            showSection('review-section');
            if (typeof window.initializeToolPinsSection === 'function') window.initializeToolPinsSection();
            if (typeof window.loadToolPins === 'function') window.loadToolPins();
        });
    }
    const openSshRulesTab = () => {
        showSection('sshrules-section');
        window.SshRules?.open();
    };
    if (navSshRulesButton) navSshRulesButton.addEventListener('click', openSshRulesTab);
    document.getElementById('ai-lock-badge')?.addEventListener('click', (e) => {
        e.preventDefault();
        openSshRulesTab();
    });
    if (navRequestsButton) {
        navRequestsButton.addEventListener('click', () => {
            showSection('requests-section');
            if (typeof window.loadConnectorRequests === 'function') window.loadConnectorRequests();
        });
    }
    const openCatalogTab = () => {
        showSection('catalog-section');
        if (typeof window.loadCatalog === 'function') window.loadCatalog();
    };
    if (navCatalogButton) navCatalogButton.addEventListener('click', openCatalogTab);
    const openCatalogBtn = document.getElementById('open-catalog-button');
    if (openCatalogBtn) openCatalogBtn.addEventListener('click', openCatalogTab);
    if (navTerminalButton) navTerminalButton.addEventListener('click', () => window.location.href = 'terminal.html');
    if (logoutButton) {
        logoutButton.addEventListener('click', async () => {
            try {
                const response = await fetch('/admin/logout', { method: 'POST' });
                if (response.ok) handleLogoutSuccess(); else alert('Logout failed.');
            } catch (error) { console.error("Logout error:", error); alert('An error occurred during logout.'); }
        });
    }

    if (loginForm) {
        loginForm.addEventListener('submit', async (e) => {
            e.preventDefault(); loginError.textContent = '';
            const username = loginForm.username.value; const password = loginForm.password.value;
            try {
                const response = await fetch('/admin/login', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username, password })
                });
                const result = await response.json();
                if (response.ok && result.success) handleLoginSuccess();
                else loginError.textContent = result.error || 'Login failed.';
            } catch (error) { loginError.textContent = 'An error occurred during login.'; }
        });
    }

    const addHttpButton = document.getElementById('add-http-server-button'); // Get the new button

    if (addStdioButton) {
        addStdioButton.addEventListener('click', () => {
             if (typeof window.renderServerEntry !== 'function' || typeof window.addInstallButtonListeners !== 'function') {
                 console.error("renderServerEntry or addInstallButtonListeners not found."); return;
             }
             const newKey = `new_stdio_server_${Date.now()}`;
             const bundled = window.bundledSshMcp?.();
             const newServerConf = {
                 type: "stdio", // Specify type
                 name: "New Stdio Server", active: true, command: bundled ? "node" : "npx", args: [...(bundled ? [bundled.entry] : ["-y", "ssh-mcp@2.19.0", "--"]), "--host=CHANGEME", "--port=22", "--user=CHANGEME", `--key=${window.gatewaySshKeyPath || "CHANGEME"}`, "--maxChars=none", "--timeout=600000", "--group=staging", "--disableApproval"], env: {},
                 installDirectory: `${window.effectiveToolsFolder || 'tools'}/${newKey}`
             };
             window.renderServerEntry(newKey, newServerConf, true);
             window.addInstallButtonListeners();
             window.isServerConfigDirty = true;
             const serverList = document.getElementById('server-list');
             serverList?.lastChild?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
    }
    if (addSseButton) {
        addSseButton.addEventListener('click', () => {
             if (typeof window.renderServerEntry !== 'function' || typeof window.addInstallButtonListeners !== 'function') {
                 console.error("renderServerEntry or addInstallButtonListeners not found."); return;
             }
             const newKey = `new_sse_server_${Date.now()}`;
             const newServerConf = { type: "sse", name: "New SSE Server", active: true, url: "http://localhost:3663/sse" }; // Specify type
             window.renderServerEntry(newKey, newServerConf, true);
             window.addInstallButtonListeners();
             window.isServerConfigDirty = true;
             const serverList = document.getElementById('server-list');
             serverList?.lastChild?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
    }
    // Add event listener for the new HTTP button
    if (addHttpButton) {
        addHttpButton.addEventListener('click', () => {
             if (typeof window.renderServerEntry !== 'function' || typeof window.addInstallButtonListeners !== 'function') {
                 console.error("renderServerEntry or addInstallButtonListeners not found."); return;
             }
             const newKey = `new_http_server_${Date.now()}`;
             const newServerConf = { type: "http", name: "New HTTP Server", active: true, url: "http://localhost:3663/mcp" }; // Specify type
             window.renderServerEntry(newKey, newServerConf, true);
             window.addInstallButtonListeners();
             window.isServerConfigDirty = true;
             const serverList = document.getElementById('server-list');
             serverList?.lastChild?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
    }

    if (parseServerConfigButton) parseServerConfigButton.addEventListener('click', () => {
        if(parseConfigModal) parseConfigModal.style.display = 'block';
        if(parseConfigError) parseConfigError.textContent = '';
    });
    if (closeParseModalButton) closeParseModalButton.addEventListener('click', () => {
        if(parseConfigModal) parseConfigModal.style.display = 'none';
        if(parseConfigError) parseConfigError.textContent = '';
        if(jsonConfigInput) jsonConfigInput.value = '';
    });
    if (cancelParseConfigButton) cancelParseConfigButton.addEventListener('click', () => {
        if(parseConfigModal) parseConfigModal.style.display = 'none';
        if(parseConfigError) parseConfigError.textContent = '';
        if(jsonConfigInput) jsonConfigInput.value = '';
    });
    if (executeParseConfigButton) executeParseConfigButton.addEventListener('click', handleParseConfigExecute);

    checkLoginStatus();

}); 

console.log("script.js loaded and initialized.");
