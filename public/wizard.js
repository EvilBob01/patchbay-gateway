// --- Add Server wizard ---
// Guided flow that builds a server config entry, optionally deploys the gateway's
// SSH key to the target host, then hands off to the existing renderServerEntry +
// Save & Reload machinery in servers.js.
(function () {
    let step = 1;
    const TOTAL = 4;

    // ssh-mcp version new SSH hosts run when the copy bundled with the gateway is
    // not built (window.bundledSshMcp in servers.js). A bare "ssh-mcp" starts whatever npm has
    // as latest, and newer releases ask for approval of destructive commands and
    // uploads through the MCP client by default. This gateway doesn't pass that
    // request on, so those calls would always be refused (APPROVAL_UNAVAILABLE);
    // hence also --disableApproval. The gateway's own policy and trifecta still apply.
    const SSH_MCP_SPEC = 'ssh-mcp@2.19.0';
    const bundledCopy = () => window.bundledSshMcp?.() ?? null;

    const $ = (id) => document.getElementById(id);
    const modal = () => $('wizard-modal');

    function wzType() {
        const r = document.querySelector('input[name="wz-type"]:checked');
        return r ? r.value : 'ssh';
    }
    function isSsh() { return wzType() === 'ssh'; }
    function isNpm() { return wzType() === 'npm'; }
    function isCustom() { return wzType() === 'custom'; }

    // Backend plugins installed on the gateway host (GET /admin/plugins). Each one
    // ships a manifest and shows up as a type of its own, value "plugin:<id>".
    let plugins = [];
    let renderedPlugin = '';   // plugin whose fields are in the form now
    let lastDefaultName = '';
    function currentPlugin() {
        const t = wzType();
        return t.indexOf('plugin:') === 0 ? plugins.find(p => 'plugin:' + p.id === t) || null : null;
    }
    function isPlugin() { return currentPlugin() !== null; }
    function fieldEl(f) { return $('wz-pf-' + f.id); }

    function renderPluginChoices() {
        const box = document.querySelector('.wizard-choices');
        const keep = (document.querySelector('input[name="wz-type"]:checked') || {}).value;
        box.querySelectorAll('.wz-plugin-choice').forEach(el => el.remove());
        const anchor = document.querySelector('input[name="wz-type"][value="custom"]').closest('label');
        plugins.forEach(p => {
            const label = document.createElement('label');
            label.className = 'choice wz-plugin-choice';
            const radio = document.createElement('input');
            radio.type = 'radio'; radio.name = 'wz-type'; radio.value = 'plugin:' + p.id;
            radio.addEventListener('change', onTypeChange);
            const span = document.createElement('span');
            const strong = document.createElement('strong'); strong.textContent = p.title;
            const small = document.createElement('small'); small.textContent = p.description || 'Installed backend';
            span.append(strong, document.createElement('br'), small);
            label.append(radio, ' ', span);
            box.insertBefore(label, anchor);
        });
        const again = keep && document.querySelector('input[name="wz-type"][value="' + keep + '"]');
        if (again) again.checked = true;
    }

    async function loadPlugins() {
        try {
            const res = await fetch('/admin/plugins');
            if (!res.ok) return;
            const data = await res.json();
            plugins = Array.isArray(data.plugins) ? data.plugins : [];
        } catch (e) { plugins = []; }
        renderPluginChoices();
    }

    // Builds the form for the chosen plugin's fields (labels and values as text).
    function renderPluginFields() {
        const p = currentPlugin();
        const form = $('wz-plugin-form');
        if (!p || renderedPlugin === p.id) return;
        renderedPlugin = p.id;
        form.textContent = '';
        $('wz-plugin-desc').textContent = p.description || '';
        p.fields.forEach(f => {
            const label = document.createElement('label');
            label.htmlFor = 'wz-pf-' + f.id;
            label.textContent = f.label + (f.required ? '' : ' (optional)');
            let input;
            if (f.type === 'select') {
                input = document.createElement('select');
                (f.options || []).forEach(o => { const opt = document.createElement('option'); opt.value = o; opt.textContent = o; input.appendChild(opt); });
            } else {
                input = document.createElement('input');
                input.type = f.type === 'password' ? 'password' : (f.type === 'number' ? 'number' : 'text');
                if (f.type === 'password') input.autocomplete = 'off';
                if (f.placeholder) input.placeholder = f.placeholder;
            }
            input.id = 'wz-pf-' + f.id;
            if (f.default !== undefined) input.value = f.default;
            form.append(label, input);
            if (f.help) { const h = document.createElement('p'); h.className = 'wizard-hint'; h.textContent = f.help; form.appendChild(h); }
        });
    }

    function onTypeChange() {
        const p = currentPlugin();
        const name = $('wz-name');
        if (p && (!name.value.trim() || name.value === lastDefaultName)) { name.value = p.defaultName; lastDefaultName = p.defaultName; }
        syncTypeFields();
    }

    // {field} and {pluginDir} placeholders -> values.
    function expand(s, vals) {
        return s.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (m, k) => (k in vals ? vals[k] : m));
    }
    function pluginConfig(p, key, maskSecrets) {
        const vals = { pluginDir: p.pluginDir };
        p.fields.forEach(f => {
            const v = fieldEl(f).value.trim();
            vals[f.id] = (maskSecrets && f.type === 'password' && v) ? '********' : v;
        });
        const args = [];
        p.args.forEach(a => {
            if (typeof a === 'string') args.push(expand(a, vals));
            else if (vals[a.when]) a.args.forEach(x => args.push(expand(x, vals)));
        });
        const env = {};
        Object.keys(p.env).forEach(k => { env[k] = expand(p.env[k], vals); });
        return {
            type: 'stdio', name: key, active: true,
            command: expand(p.command, vals), args, env,
            installDirectory: expand(p.installDirectory, vals)
        };
    }

    // KEY=value lines -> object (lines that are not a pair are ignored).
    function parseEnvLines(text) {
        const env = {};
        text.split('\n').forEach(line => {
            const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
            if (m) env[m[1]] = m[2];
        });
        return env;
    }
    // One argument per non-blank line; spaces inside a line are kept.
    function parseArgLines(text) {
        return text.split('\n').map(l => l.trim()).filter(Boolean);
    }

    // --- Rule group (config/ssh_rules.json, edited in the SSH rules tab) ---
    // Only the bundled ssh-mcp follows the rules, so it is offered only with it.
    const NEW_GROUP = 'new';
    const GROUP = 'group:';   // option values: a group itself can be called "new"
    const own = (obj, key) => Object.hasOwn(obj ?? {}, key);
    const visible = (text) => (window.SshRules?.visible ?? String)(text);
    let groupNames = [];
    let groupHint = '';
    let hostEntries = {};     // the rules file's hosts
    let groupsAsked = 0;

    /** Until a valid file exists, the SSH rules tab must make it: it asks for the gateway's own host first. */
    const validRules = (body) => body?.exists === true && !body.fileError && !!body.rules;

    const SIGNED_OUT = 'Your session has ended. Sign in again.';

    async function readRules() {
        const { response, body } = await window.adminRequest('/admin/ssh-rules');
        if (response.status === 401) throw new Error(SIGNED_OUT);
        if (!response.ok || !body) throw new Error(body?.error || `the gateway answered HTTP ${response.status}`);
        return { body, revision: response.headers.get('X-Config-Revision') };
    }

    function renderRuleGroups(names, hint) {
        groupNames = names ?? [];
        const select = $('wz-rule-group');
        const option = (value, text) => { const o = document.createElement('option'); o.value = value; o.textContent = text; return o; };
        select.replaceChildren(option('', 'None'), ...groupNames.map(n => option(GROUP + n, visible(n))), ...(names ? [option(NEW_GROUP, 'New group…')] : []));
        select.disabled = !names;
        groupHint = hint;
        syncGroupHint();
        syncNewGroup();
    }

    /** What the rules file already says about a host with the typed name (left from an earlier server), or ''. */
    function existingEntry() {
        const host = $('wz-name').value.trim();
        if (!own(hostEntries, host)) return '';
        const group = hostEntries[host]?.group;
        return `The rules file already has an entry for ${visible(host)}, in ${group ? `rule group ${visible(group)}` : 'no rule group'}. With None it stays as it is; picking a group changes only its group.`;
    }

    function syncGroupHint() {
        $('wz-rule-group-hint').textContent = existingEntry() || groupHint;
    }

    function syncNewGroup() {
        $('wz-rule-group-new-field').style.display = $('wz-rule-group').value === NEW_GROUP ? 'block' : 'none';
    }

    async function loadRuleGroups() {
        const asked = ++groupsAsked;
        hostEntries = {};
        renderRuleGroups(null, 'Reading the rule groups…');
        let names = null;
        let hosts = {};
        let hint;
        try {
            const { body } = await readRules();
            if (validRules(body)) {
                names = Object.keys(body.rules.groups);
                hosts = body.rules.hosts;
                hint = 'Which commands this host refuses. With None it follows the default list. You can change it later in the SSH rules tab.';
            } else {
                hint = 'There is no valid rules file yet, so no group can be picked here. After saving the server, set its group in the SSH rules tab.';
            }
        } catch (e) {
            hint = `The rule groups could not be read (${visible(e.message)}). After saving the server, set its group in the SSH rules tab.`;
        }
        if (asked !== groupsAsked) return;
        hostEntries = hosts;
        renderRuleGroups(names, hint);
    }

    /** The rule group picked for this SSH host: {name, isNew}, or null for none. */
    function pickedGroup() {
        if (!isSsh() || !bundledCopy()) return null;
        const value = $('wz-rule-group').value;
        if (value === NEW_GROUP) return { name: $('wz-rule-group-new').value.trim(), isNew: true };
        return value ? { name: value.slice(GROUP.length), isNew: false } : null;
    }

    /**
     * Put the saved server `host` in its rule group: read the file as it is now, change
     * only that, and save it against that revision. The gateway validates the names.
     * Returns the message for the Servers tab; the server stays saved whatever happens.
     */
    async function setRuleGroup(host, { name, isNew }) {
        const failed = (why) => `${host} is saved, but its rule group ${visible(name)} was not set: ${visible(why).replace(/\.$/, '')}. Set it in the SSH rules tab.`;
        // Set as own keys, `__proto__` included, so the gateway sees (and refuses) exactly what was typed.
        const put = (obj, key, value) => Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
        let file, revision;
        try {
            const read = await readRules();
            if (!validRules(read.body)) return failed('there is no valid rules file');
            file = read.body.rules;
            revision = read.revision;
        } catch (e) { return failed(e.message); }
        if (!revision) return failed('the gateway sent no revision');
        if (isNew && own(file.groups, name)) return failed('there is already a group with that name');
        if (!isNew && !own(file.groups, name)) return failed(`there is no rule group ${visible(name)} any more`);
        if (isNew) put(file.groups, name, {});
        if (!own(file.hosts, host)) put(file.hosts, host, {});
        file.hosts[host].group = name;
        let problem;
        try {
            const { response, body } = await window.adminRequest('/admin/ssh-rules', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Config-Revision': revision },
                body: JSON.stringify(file),
            });
            if (response.ok && body?.success) return `${host} is in rule group ${visible(name)}.`;
            if (response.status === 401) return failed(SIGNED_OUT);
            if (response.status === 409) return failed('the rules changed on the gateway at the same moment');
            if (!response.ok && (body?.error || response.status < 500)) return failed(body?.error || `the gateway answered HTTP ${response.status}`);
            problem = `HTTP ${response.status}`;
        } catch (e) { problem = e.message; }
        return `${host} is saved, but it is not known whether its rule group ${visible(name)} was set: no usable answer (${visible(problem)}). Check it in the SSH rules tab.`;
    }

    function setError(msg) {
        const e = $('wizard-error');
        if (e) e.textContent = msg || '';
    }

    function showPane(n) {
        document.querySelectorAll('.wizard-pane').forEach(p => {
            p.style.display = (Number(p.dataset.pane) === n) ? 'block' : 'none';
        });
        document.querySelectorAll('.wstep').forEach(s => {
            const sn = Number(s.dataset.step);
            s.classList.toggle('active', sn === n);
            s.classList.toggle('done', sn < n);
        });
        // Back button
        $('wz-back').style.visibility = (n === 1) ? 'hidden' : 'visible';
        // Next vs Finish
        $('wz-next').style.display = (n === TOTAL) ? 'none' : 'inline-flex';
        $('wz-finish').style.display = (n === TOTAL) ? 'inline-flex' : 'none';
    }

    // Toggle field groups on step 2/3 based on chosen type.
    function syncTypeFields() {
        const ssh = isSsh(), npm = isNpm(), custom = isCustom(), plugin = isPlugin();
        const url = !ssh && !npm && !custom && !plugin; // sse / http
        if (plugin) renderPluginFields();
        document.querySelectorAll('.wz-plugin-fields').forEach(el => el.style.display = plugin ? 'block' : 'none');
        document.querySelectorAll('.wz-ssh-fields').forEach(el => el.style.display = ssh ? 'block' : 'none');
        const bundled = bundledCopy();
        document.querySelectorAll('.wz-bundled-fields').forEach(el => el.style.display = bundled ? 'block' : 'none');
        $('wz-ssh-copy').textContent = bundled
            ? `the ssh-mcp bundled with the gateway${bundled.version ? ` (${bundled.version})` : ''}`
            : `${SSH_MCP_SPEC.replace('@', ' ')} through npx (the bundled copy is not built, so the SSH rules don't apply)`;
        document.querySelectorAll('.wz-npm-fields').forEach(el => el.style.display = npm ? 'block' : 'none');
        document.querySelectorAll('.wz-custom-fields').forEach(el => el.style.display = custom ? 'block' : 'none');
        document.querySelectorAll('.wz-url-fields').forEach(el => el.style.display = url ? 'block' : 'none');
        document.querySelectorAll('.wz-ssh-access').forEach(el => el.style.display = ssh ? 'block' : 'none');
        document.querySelectorAll('.wz-url-access').forEach(el => el.style.display = ssh ? 'none' : 'block');
    }

    /** Why a new server can't have this name, or '' when it can. */
    function takenName(name) {
        const taken = [...document.querySelectorAll('.server-entry')]
            .find(e => e.dataset.serverKey === name || e.querySelector('.server-key-input')?.value.trim() === name);
        if (!taken) return '';
        return taken.dataset.newEntry !== 'true' && own(window.currentServerConfig?.mcpServers, name)
            ? `A server named "${name}" already exists. Pick another name, or change that server on the Servers tab (an SSH host's rule group: SSH rules tab).`
            : `A server named "${name}" is on this page and not saved yet. Save it there, or pick another name.`;
    }

    function validate(n) {
        setError('');
        if (n === 1) {
            const name = $('wz-name').value.trim();
            if (!name) { setError('Give the server a name.'); return false; }
            if (!/^[a-zA-Z0-9._-]+$/.test(name)) { setError('Name can only use letters, numbers, dot, dash, underscore (no spaces).'); return false; }
            const taken = takenName(name);
            if (taken) { setError(taken); return false; }
            return true;
        }
        if (n === 2) {
            if (isSsh()) {
                if (!$('wz-host').value.trim()) { setError('Enter the host / IP.'); return false; }
                if (!$('wz-user').value.trim()) { setError('Enter the SSH username.'); return false; }
                if (!$('wz-key').value.trim()) { setError('Enter the SSH key path.'); return false; }
                if (!$('wz-group').value) { setError('Choose a host group (dev, staging or prod).'); return false; }
                const group = pickedGroup();
                if (group?.isNew && !group.name) { setError('Enter a name for the new rule group.'); return false; }
                if (group?.isNew && groupNames.includes(group.name)) { setError(`There is already a rule group ${group.name}. Pick it in the list.`); return false; }
            } else if (isPlugin()) {
                syncTypeFields();
                for (const f of currentPlugin().fields) {
                    const v = fieldEl(f).value.trim();
                    if (f.required && !v) { setError('Fill in: ' + f.label + '.'); return false; }
                    if (v && f.type === 'number' && !Number.isFinite(Number(v))) { setError(f.label + ' must be a number.'); return false; }
                }
            } else if (isCustom()) {
                if (!$('wz-custom-command').value.trim()) { setError('Enter the command to run.'); return false; }
            } else if (isNpm()) {
                if (!$('wz-npm-package').value.trim()) { setError('Enter the npm package name.'); return false; }
            } else {
                if (!$('wz-url').value.trim()) { setError('Enter the server URL.'); return false; }
            }
            return true;
        }
        return true;
    }

    // Build { key, conf } from the current inputs.
    function buildConfig(maskSecrets) {
        const key = $('wz-name').value.trim();
        const plugin = currentPlugin();
        if (plugin) { syncTypeFields(); return { key, conf: pluginConfig(plugin, key, maskSecrets) }; }
        if (isSsh()) {
            const host = $('wz-host').value.trim();
            const port = ($('wz-port').value.trim() || '22');
            const user = $('wz-user').value.trim();
            const keyPath = $('wz-key').value.trim();
            const group = $('wz-group').value;
            const bundled = bundledCopy();
            const flags = [`--host=${host}`, `--port=${port}`, `--user=${user}`, `--key=${keyPath}`, '--maxChars=none', '--timeout=600000', `--group=${group}`, '--disableApproval'];
            if (bundled && $('wz-legacy').checked) flags.push('--legacy-algorithms');
            return {
                key,
                conf: {
                    type: 'stdio',
                    name: key,
                    active: true,
                    command: bundled ? 'node' : 'npx',
                    args: bundled ? [bundled.entry, ...flags] : ['-y', SSH_MCP_SPEC, '--', ...flags],
                    env: {},
                    installDirectory: '' // ssh-mcp needs no install dir; keep config clean
                }
            };
        }
        if (isNpm()) {
            const pkg = $('wz-npm-package').value.trim();
            const extra = $('wz-npm-args').value.trim() ? $('wz-npm-args').value.trim().split(/\s+/) : [];
            const env = parseEnvLines($('wz-npm-env').value);
            return {
                key,
                conf: {
                    type: 'stdio', name: key, active: true,
                    command: 'npx', args: ['-y', pkg, ...extra],
                    env, installDirectory: ''
                }
            };
        }
        if (isCustom()) {
            return {
                key,
                conf: {
                    type: 'stdio', name: key, active: true,
                    command: $('wz-custom-command').value.trim(),
                    args: parseArgLines($('wz-custom-args').value),
                    env: parseEnvLines($('wz-custom-env').value),
                    installDirectory: $('wz-custom-dir').value.trim()
                }
            };
        }
        const conf = { type: wzType(), name: key, active: true, url: $('wz-url').value.trim() };
        const bearer = $('wz-bearer').value.trim();
        if (bearer) conf.bearerToken = bearer;
        return { key, conf };
    }

    function updateReview() {
        const { key, conf } = buildConfig(true);
        // Secrets are not echoed here; the saved entry keeps the real values.
        const shown = Object.assign({}, conf);
        if (conf.env && Object.keys(conf.env).length) {
            shown.env = {};
            Object.keys(conf.env).forEach(k => { shown.env[k] = '********'; });
        }
        if (conf.bearerToken) shown.bearerToken = '********';
        $('wz-review').value = JSON.stringify({ [key]: shown }, null, 2);
        const group = pickedGroup();
        $('wz-review-group').textContent = group ? `Rule group: ${visible(group.name)}${group.isNew ? ' (new)' : ''}. It is set in the SSH rules once the server is saved.`
            : isSsh() && bundledCopy() ? existingEntry() : '';
    }

    function goStep(n) {
        if (n > step && !validate(step)) return;   // validate when advancing
        step = Math.max(1, Math.min(TOTAL, n));
        if (step === 2 || step === 3) syncTypeFields();
        if (step === 2) syncGroupHint();
        if (step === 3 && !isSsh()) { /* url: nothing to do */ }
        if (step === 4) updateReview();
        showPane(step);
    }

    function openWizard() {
        step = 1;
        setError('');
        // reset fields
        ['wz-name', 'wz-host', 'wz-user', 'wz-url', 'wz-bearer', 'wz-password', 'wz-npm-package', 'wz-npm-args', 'wz-npm-env', 'wz-custom-command', 'wz-custom-args', 'wz-custom-env', 'wz-custom-dir', 'wz-rule-group-new'].forEach(id => { const el = $(id); if (el) el.value = ''; });
        $('wz-port').value = '22';
        $('wz-group').value = '';
        $('wz-key').value = window.gatewaySshKeyPath || '';
        const sshRadio = document.querySelector('input[name="wz-type"][value="ssh"]');
        if (sshRadio) sshRadio.checked = true;
        const trustYes = document.querySelector('input[name="wz-trust"][value="yes"]');
        if (trustYes) trustYes.checked = true;
        $('wz-deploy-fields').style.display = 'none';
        $('wz-deploy-status').textContent = '';
        renderedPlugin = '';
        lastDefaultName = '';
        $('wz-plugin-form').textContent = '';
        $('wz-legacy').checked = false;
        syncTypeFields();
        if (bundledCopy()) loadRuleGroups();
        loadPlugins();   // installed backends join the type choices when the list arrives
        showPane(1);
        modal().style.display = 'flex';
        $('wz-name').focus();
    }
    function closeWizard() { modal().style.display = 'none'; }

    async function runDeployKey() {
        const host = $('wz-host').value.trim();
        const port = $('wz-port').value.trim() || '22';
        const username = $('wz-user').value.trim();
        const password = $('wz-password').value;
        const status = $('wz-deploy-status');
        if (!password) { status.style.color = 'var(--danger)'; status.textContent = 'Enter the password first.'; return; }
        status.style.color = 'var(--warning)';
        status.textContent = `Installing key on ${username}@${host}…`;
        try {
            const res = await fetch('/admin/deploy-key', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ host, port, username, password })
            });
            const result = await res.json();
            if (res.ok && result.success) {
                status.style.color = 'var(--success)';
                status.textContent = '✓ ' + (result.message || 'Key installed.');
                $('wz-password').value = '';
            } else {
                status.style.color = 'var(--danger)';
                status.textContent = 'Failed: ' + (result.error || res.statusText);
            }
        } catch (e) {
            status.style.color = 'var(--danger)';
            status.textContent = 'Network error: ' + e.message;
        }
    }

    async function finish() {
        const { key, conf } = buildConfig();
        if (typeof window.renderServerEntry !== 'function') { setError('Internal error: server list not ready.'); return; }
        // Finish saves the Servers tab; that needs a server list loaded completely.
        const blocked = typeof window.serverSaveBlockedReason === 'function' ? window.serverSaveBlockedReason() : 'Internal error: server list not ready.';
        if (blocked) { setError(blocked); return; }
        // Guard against clobbering an existing server key.
        const taken = takenName(key);
        if (taken) { setError(taken); goStep(1); return; }
        window.renderServerEntry(key, conf, true);
        if (typeof window.addInstallButtonListeners === 'function') window.addInstallButtonListeners();
        window.isServerConfigDirty = true;
        const group = pickedGroup();
        closeWizard();
        // Hand off to the existing Save & Reload flow.
        const saved = await window.saveServerConfig?.({
            afterSave: async () => { if (group) window.showServerNote(await setRuleGroup(key, group)); },
        });
        if (group && !saved) window.showServerNote(`The save of ${key} is not confirmed, so its rule group ${visible(group.name)} was not set. Once the server is saved, set the group in the SSH rules tab.`);
    }

    // Open the wizard pre-filled for a catalog (npm) entry, landing on step 2 so
    // the admin can set any required options (a path, an API token) before saving.
    function openWizardWithPackage(entry) {
        openWizard();
        if (entry.installType === 'sse' || entry.installType === 'http') {
            const radio = document.querySelector('input[name="wz-type"][value="' + entry.installType + '"]');
            if (radio) radio.checked = true;
            $('wz-name').value = entry.name || '';
            $('wz-url').value = entry.url || '';
            syncTypeFields();
            goStep(2);
            return;
        }
        const npmRadio = document.querySelector('input[name="wz-type"][value="npm"]');
        if (npmRadio) npmRadio.checked = true;
        $('wz-name').value = entry.name || (entry.package || '').split('/').pop();
        $('wz-npm-package').value = entry.package || '';
        $('wz-npm-args').value = (entry.args || []).join(' ');
        $('wz-npm-env').value = (entry.env || []).map(e => (typeof e === 'string' ? e : e.key) + '=').join('\n');
        syncTypeFields();
        goStep(2);
    }

    // --- Catalog (full page: official registry + npm, cached icons) ---
    function escapeHtmlW(s) { const d = document.createElement('div'); d.textContent = (s == null ? '' : s); return d.innerHTML; }

    const catState = { curated: [], external: [], page: 0, perPage: 24 };

    // Self-contained letter-avatar (no external image) — used as the fallback.
    function letterIconEl(label, seed) {
        const ch = ((label || '?').trim()[0] || '?').toUpperCase();
        let h = 0; const s = seed || label || '';
        for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
        const d = document.createElement('div');
        d.className = 'catalog-icon';
        d.style.background = 'hsl(' + (Math.abs(h) % 360) + ' 52% 46%)';
        d.textContent = ch;
        return d;
    }
    // Cached GitHub-avatar icon served same-origin; falls back to the letter tile.
    function iconEl(entry) {
        const label = entry.name || entry.package || '?';
        const seed = entry.package || entry.url || label;
        if (entry.repoOwner) {
            const img = document.createElement('img');
            img.className = 'catalog-icon';
            img.loading = 'lazy';
            img.alt = '';
            img.src = '/admin/catalog/icon/' + encodeURIComponent(entry.repoOwner);
            img.addEventListener('error', () => img.replaceWith(letterIconEl(label, seed)));
            return img;
        }
        return letterIconEl(label, seed);
    }

    async function loadCatalog(force) {
        const status = $('catalog-status');
        if (status) { status.style.color = ''; status.textContent = 'Loading from the official registry + npm…'; }
        try {
            const res = await fetch('/admin/catalog' + (force ? '?refresh=1' : ''));
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            catState.curated = data.curated || [];
            catState.external = data.external || [];
            catState.page = 0;
            renderCatalog();
        } catch (e) {
            if (status) { status.style.color = 'var(--danger)'; status.textContent = 'Failed to load catalog: ' + e.message; }
        }
    }

    function filteredCatalog() {
        const q = ($('catalog-search') && $('catalog-search').value.trim().toLowerCase()) || '';
        const src = ($('catalog-filter') && $('catalog-filter').value) || 'all';
        let items = [];
        if (src === 'all' || src === 'curated') items = items.concat(catState.curated.map(e => ({ e, kind: 'curated' })));
        if (src !== 'curated') {
            let ext = catState.external;
            if (src === 'registry') ext = ext.filter(e => e.source === 'registry');
            else if (src === 'npm') ext = ext.filter(e => e.source === 'npm');
            items = items.concat(ext.map(e => ({ e, kind: 'external' })));
        }
        if (q) items = items.filter(({ e }) => (e.name + ' ' + e.package + ' ' + e.description).toLowerCase().includes(q));
        return items;
    }

    function renderCatalog() {
        const grid = $('catalog-grid'); const pager = $('catalog-pager'); const status = $('catalog-status');
        if (!grid) return;
        const items = filteredCatalog();
        const pages = Math.max(1, Math.ceil(items.length / catState.perPage));
        if (catState.page >= pages) catState.page = 0;
        const start = catState.page * catState.perPage;
        const pageItems = items.slice(start, start + catState.perPage);
        grid.innerHTML = '';
        if (!pageItems.length) grid.innerHTML = '<p class="wizard-hint">No connectors match.</p>';
        pageItems.forEach(({ e, kind }) => grid.appendChild(catalogCard(e, kind)));
        if (status) { status.style.color = ''; status.textContent = items.length + ' connector' + (items.length === 1 ? '' : 's') + ' shown (' + catState.curated.length + ' curated · ' + catState.external.length + ' external available)'; }
        pager.innerHTML = '';
        if (pages > 1) {
            const mk = (label, disabled, fn) => { const b = document.createElement('button'); b.className = 'add-button'; b.textContent = label; b.disabled = disabled; if (!disabled) b.addEventListener('click', fn); return b; };
            pager.appendChild(mk('← Prev', catState.page === 0, () => { catState.page--; renderCatalog(); window.scrollTo({ top: 0, behavior: 'smooth' }); }));
            const info = document.createElement('span'); info.className = 'catalog-pageinfo'; info.textContent = 'Page ' + (catState.page + 1) + ' / ' + pages; pager.appendChild(info);
            pager.appendChild(mk('Next →', catState.page >= pages - 1, () => { catState.page++; renderCatalog(); window.scrollTo({ top: 0, behavior: 'smooth' }); }));
        }
    }

    function catalogCard(entry, kind) {
        const card = document.createElement('div');
        card.className = 'catalog-card';
        const srcBadge = kind === 'external' ? ' <span class="catalog-badge ext">' + escapeHtmlW(entry.source || 'external') + '</span>' : '';
        const typeBadge = (entry.installType && entry.installType !== 'npm') ? ' <span class="catalog-badge">' + escapeHtmlW(entry.installType) + '</span>' : '';
        const actions = kind === 'curated'
            ? '<div class="catalog-actions"><button class="add-button catalog-add">Add</button><button class="delete-button catalog-remove" title="Remove from the curated list">Remove</button></div>'
            : '<button class="add-button catalog-add">Approve &amp; add</button>';
        card.innerHTML =
            '<div class="catalog-info">' +
            '<div class="catalog-name">' + escapeHtmlW(entry.name || entry.package || entry.url) +
            (entry.needsConfig ? ' <span class="catalog-badge">needs setup</span>' : '') + srcBadge + typeBadge + '</div>' +
            '<div class="catalog-desc">' + escapeHtmlW(entry.description || '') + '</div>' +
            '<code class="catalog-pkg">' + escapeHtmlW(entry.package || entry.url || '') + '</code>' +
            '</div>' + actions;
        card.insertBefore(iconEl(entry), card.firstChild);

        card.querySelector('.catalog-add').addEventListener('click', async (ev) => {
            const btn = ev.currentTarget;
            if (kind === 'external') {
                btn.disabled = true; btn.textContent = 'Adding…';
                try {
                    const r = await fetch('/admin/catalog/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entry) });
                    if (!r.ok) throw new Error('HTTP ' + r.status);
                    await loadCatalog();
                } catch (err) { btn.disabled = false; btn.textContent = 'Approve & add'; alert('Failed to add: ' + err.message); }
                return;
            }
            openWizardWithPackage(entry); // curated → install via wizard
        });
        const rm = card.querySelector('.catalog-remove');
        if (rm) rm.addEventListener('click', async () => {
            if (!confirm('Remove "' + (entry.name || entry.package) + '" from the curated catalog? (Only removes it from the list — does not uninstall a running server.)')) return;
            rm.disabled = true; rm.textContent = 'Removing…';
            try {
                const r = await fetch('/admin/catalog/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ package: entry.package, name: entry.name }) });
                if (!r.ok) throw new Error('HTTP ' + r.status);
                await loadCatalog();
            } catch (err) { rm.disabled = false; rm.textContent = 'Remove'; alert('Failed to remove: ' + err.message); }
        });
        return card;
    }

    // --- Connector requests (admin review) ---
    async function loadConnectorRequests() {
        const list = $('requests-list');
        if (!list) return;
        list.innerHTML = '<p class="wizard-hint">Loading…</p>';
        try {
            const res = await fetch('/admin/requests');
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            renderRequests(data.requests || []);
        } catch (e) {
            list.innerHTML = '<p class="error-message">Failed to load requests: ' + e.message + '</p>';
        }
    }
    function renderRequests(items) {
        const list = $('requests-list');
        const pending = items.filter(r => r.status === 'pending');
        const decided = items.filter(r => r.status !== 'pending').slice(-10).reverse();
        list.innerHTML = '';
        if (!pending.length) { const p = document.createElement('p'); p.className = 'wizard-hint'; p.textContent = 'No pending requests.'; list.appendChild(p); }
        pending.forEach(r => list.appendChild(requestCard(r, true)));
        if (decided.length) {
            const h = document.createElement('div'); h.className = 'catalog-section'; h.innerHTML = '<h4>Recently decided</h4>'; list.appendChild(h);
            decided.forEach(r => list.appendChild(requestCard(r, false)));
        }
    }
    function requestCard(r, actionable) {
        const card = document.createElement('div');
        card.className = 'catalog-card';
        let meta = escapeHtmlW(r.package);
        if (r.requester) meta += ' · by ' + escapeHtmlW(r.requester);
        card.innerHTML =
            '<div class="catalog-info">' +
            '<div class="catalog-name">' + escapeHtmlW(r.name || r.package) +
            (!actionable ? ' <span class="catalog-badge">' + escapeHtmlW(r.status) + '</span>' : '') + '</div>' +
            (r.reason ? '<div class="catalog-desc">“' + escapeHtmlW(r.reason) + '”</div>' : '') +
            '<code class="catalog-pkg">' + meta + '</code>' +
            '</div>' +
            (actionable
                ? '<div class="req-actions"><button class="installer-button req-approve">Approve</button><button class="delete-button req-deny">Deny</button></div>'
                : '');
        if (actionable) {
            card.querySelector('.req-approve').addEventListener('click', () => decideRequest(r.id, 'approve'));
            card.querySelector('.req-deny').addEventListener('click', () => decideRequest(r.id, 'deny'));
        }
        return card;
    }
    async function decideRequest(id, decision) {
        try {
            const res = await fetch('/admin/requests/' + encodeURIComponent(id) + '/' + decision, { method: 'POST' });
            const result = await res.json();
            if (res.ok && result.success) {
                loadConnectorRequests();
            } else {
                alert('Failed: ' + (result.error || res.statusText));
            }
        } catch (e) { alert('Error: ' + e.message); }
    }

    function init() {
        const openBtn = $('open-wizard-button');
        if (openBtn) openBtn.addEventListener('click', openWizard);
        const searchInput = $('catalog-search');
        if (searchInput) searchInput.addEventListener('input', () => { catState.page = 0; renderCatalog(); });
        const filterSel = $('catalog-filter');
        if (filterSel) filterSel.addEventListener('change', () => { catState.page = 0; renderCatalog(); });
        const catRefresh = $('catalog-refresh');
        if (catRefresh) catRefresh.addEventListener('click', () => loadCatalog(true));
        const refreshReq = $('refresh-requests-button');
        if (refreshReq) refreshReq.addEventListener('click', loadConnectorRequests);
        $('wizard-close').addEventListener('click', closeWizard);
        $('wz-next').addEventListener('click', () => goStep(step + 1));
        $('wz-back').addEventListener('click', () => goStep(step - 1));
        $('wz-finish').addEventListener('click', finish);
        $('wz-deploy-run').addEventListener('click', runDeployKey);
        $('wz-rule-group').addEventListener('change', syncNewGroup);

        document.querySelectorAll('input[name="wz-type"]').forEach(r => r.addEventListener('change', syncTypeFields));
        document.querySelectorAll('input[name="wz-trust"]').forEach(r => r.addEventListener('change', () => {
            const no = document.querySelector('input[name="wz-trust"]:checked').value === 'no';
            $('wz-deploy-fields').style.display = no ? 'block' : 'none';
            $('wz-deploy-who').textContent = ($('wz-user').value.trim() || 'the account') + '@' + ($('wz-host').value.trim() || 'host');
        }));
        // close on backdrop click
        modal().addEventListener('click', (e) => { if (e.target === modal()) closeWizard(); });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    window.openWizard = openWizard;
    window.openWizardWithPackage = openWizardWithPackage;
    window.loadConnectorRequests = loadConnectorRequests;
    window.loadCatalog = loadCatalog;
})();
