// SSH rules tab (GET/POST /admin/ssh-rules, src/adminApi.ts): the command rules
// the bundled ssh-mcp enforces, layered default list -> rule group -> host.
//
// Every change edits a copy of the loaded file and posts the whole file with the
// revision it was loaded at. The gateway validates it; this page only shows the
// gateway's message. A control shows the saved state: a change that could not be
// saved is listed at the bottom of the tab, with "Try again", and typed text (and
// a picked group) stays where it is, marked as not saved.
//
// An edit is always saved against the revision the admin was looking at. After a
// reload, "Try again" applies the one change to the fresh file; a whole file (the
// last good copy, the JSON text) is only ever sent with the revision it came from.
//
// A save without an answer may have arrived. It stays in state.unsure, and each
// time the rules are read settleUnsure() compares them with what it sent. What the
// page says about a change that is not confirmed is worked out from that list when
// it is shown (outcome()), so it cannot go out of date.
//
// Names, labels, patterns, paths and errors come from files: they only ever go
// in as text. Group and host names can be anything ("constructor"), so lookups
// use own() and nothing builds a selector or an id from a name.
//
// For other scripts (the map): window.SshRules has `data` (the last GET body),
// `revision`, `layer` ({kind: 'default'|'group'|'host', name}), `selectable` (the
// layer buttons are on) and selectLayer(kind, name). The document gets one `patchbay:ssh-rules` event
// (detail {reason: 'data'|'layer'|'ready', data, revision, layer}) when either changes, and
// 'ready' when a save has ended.
(function () {
    const CHANGE_EVENT = 'patchbay:ssh-rules';
    const EVERY_HOST_NOTE = "Applies to every host that doesn't override it.";
    const NOT_BUNDLED_NOTE = 'Only works with the bundled ssh-mcp.';
    const PATH_HELP = "Refuses commands that aren't read-only when they name this path, anything under it, or a folder above it, also through ~ or a wildcard, and SFTP uploads there. "
        + 'Reading still works with commands like cat, ls, grep and stat, also with sudo, joined by pipes, after cd, or with 2>/dev/null. In an interactive session, cd into the path is refused. Copying out (cp, tar) is refused, and so are dir, type and Get-Content on Windows. '
        + 'A rule on /srv/app also refuses write commands that name /srv or /srv/*.';
    const UNMARK_QUESTION = "AI commands on this host will be able to change the gateway's own files. Continue?";
    const NO_CONFIG_QUESTION = "The server configuration could not be read, so this page cannot check whether one of the hosts is this gateway. "
        + "Until now there is no valid rules file. After this save, the gateway's own files are protected only on hosts marked as the gateway's own machine. Continue?";
    const CHANGED_TEXT = 'The rules changed on the gateway — reload.';

    const $ = (id) => document.getElementById(id);
    const own = (obj, key) => obj !== null && obj !== undefined && Object.hasOwn(obj, key);
    const get = (obj, key) => (own(obj, key) ? obj[key] : undefined);
    /** Set an own key, `__proto__` included, so the gateway sees (and refuses) exactly what was typed. */
    const put = (obj, key, value) => Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
    const copy = (value) => JSON.parse(JSON.stringify(value));
    const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

    /** Characters nobody can see, written out: the same as src/visibleText.ts. */
    function visible(text) {
        return String(text ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => {
            const hex = c.codePointAt(0).toString(16);
            return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, '0')}`;
        });
    }

    const initialState = () => ({
        data: null,
        revision: null,
        version: null,      // versionOf(): what `data` was read from
        unsure: [],         // saves without an answer, as send() got them, until it is known what became of them
        loadError: null,
        layer: { kind: 'default', name: null },
        saving: null,       // the save that is on its way, as send() got it
        stale: false,       // the file changed on the gateway while there are unsaved edits here
        events: 0,          // how many ssh_rules_changed events came, and the last one's revision
        eventRevision: null,
        pending: [],        // [{op, message}]: changes that are not known to be saved
        notes: [],          // what this page dropped by itself, until the admin closes it
        picks: new Map(),   // host -> {value, error}: a group picked but not saved
        form: null,         // the open rule or group form; `error` in all three: {op, message}
        json: null,         // {text, base, error}: edited JSON and the revision it started from
        prompt: null,       // {op, file, hosts}: the "mark the gateway host" question
    });
    let state = initialState();
    let closePrompt = null;
    let loadSeq = 0;

    // ---------------------------------------------------------------- DOM helpers

    /** An element; strings among the children go in as text. */
    function el(tag, props = {}, ...children) {
        const node = document.createElement(tag);
        for (const [key, value] of Object.entries(props)) {
            if (value === undefined || value === null || value === false) continue;
            if (key === 'class') node.className = value;
            else if (key === 'fkey') node.dataset.fkey = value;
            else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
            else if (key === 'spellcheck') node.setAttribute(key, value);
            else if (key in node && key !== 'role' && !key.startsWith('aria')) node[key] = value;
            else node.setAttribute(key, value === true ? 'true' : String(value));
        }
        node.append(...children.filter(c => c !== null && c !== undefined && c !== false));
        return node;
    }
    const button = (text, fkey, onclick, props = {}) => el('button', { type: 'button', fkey, onclick, ...props }, text);
    const small = (text, fkey, onclick, props = {}) => button(text, fkey, onclick, { class: 'config-button', ...props });

    let idCounter = 0;
    /** A label tied to its control by a generated id (never one made from a name). */
    function field(text, control) {
        control.id = control.id || `ssh-rules-field-${++idCounter}`;
        return el('div', { class: 'ssh-rules-field' }, el('label', { htmlFor: control.id }, text), control);
    }

    /**
     * Without a file the revision is always `none`, while the last good copy shown for it can change.
     */
    const versionOf = (revision, data) => (revision === 'none' ? `none ${JSON.stringify(data.rules)}` : revision);

    /** Did the file change since `events` were counted, as far as events tell? */
    const movedSince = (events) => state.events !== events && (state.eventRevision !== state.revision || state.eventRevision === 'none');

    /** Equal as JSON, whatever the order of the keys. */
    function sameJson(a, b) {
        const sorted = (v) => JSON.stringify(v, (_, x) => (isObject(x) ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : 1))) : x));
        return sorted(a) === sorted(b);
    }

    const editable = () => !!(state.data && state.data.rules && state.revision && !state.loadError);

    let refused = null; // the op whose refusal the status line points at

    function status(text, kind = '') {
        refused = null;
        const line = $('ssh-rules-status');
        if (!line) return;
        line.className = `ssh-rules-status ${kind}`;
        line.textContent = text;
        if (kind === 'ok') window.clearStatusLater?.(line, 10000);
    }

    // -------------------------------------------------------------- the rules file

    const layerTitle = (l) => (l.kind === 'default' ? 'the default list' : `${l.kind} ${visible(l.name)}`);
    const layerKey = (l) => JSON.stringify([l.kind, l.name]);
    const sameLayer = (a, b) => a.kind === b.kind && a.name === b.name;

    function layerRules(file, l) {
        if (!file) return undefined;
        if (l.kind === 'default') return file.defaults;
        return get(l.kind === 'group' ? file.groups : file.hosts, l.name);
    }

    /** The layer in `file`, for editing: a host without an entry gets one, a group must exist. */
    function editLayer(file, l) {
        const found = layerRules(file, l);
        if (found) return found;
        if (l.kind !== 'host') throw new Error(`There is no ${layerTitle(l)} any more.`);
        if (!state.data.hosts.some(h => h.name === l.name)) throw new Error(`There is no ${layerTitle(l)} any more. Nothing was changed.`);
        put(file.hosts, l.name, {});
        return file.hosts[l.name];
    }

    /** Drop what an edit left empty, down to a host entry that says nothing. */
    function tidy(file, l) {
        const rules = layerRules(file, l);
        if (!rules) return;
        if (rules.builtin && !Object.keys(rules.builtin).length) delete rules.builtin;
        if (rules.custom && !rules.custom.length) delete rules.custom;
        if (l.kind === 'host' && !Object.keys(rules).length) delete file.hosts[l.name];
    }

    const isDefinition = (entry) => 'kind' in entry;
    const definedIds = (rules) => (rules?.custom ?? []).filter(isDefinition).map(e => e.id);

    /**
     * Drop on/off settings of custom rules that no layer above defines any more,
     * after a rule was removed or a host changed group (the gateway refuses a file
     * that holds one). Returns what was dropped, as text.
     */
    function dropOrphanSwitches(file) {
        const dropped = [];
        const base = definedIds(file.defaults);
        const clean = (l, inherited) => {
            const rules = layerRules(file, l);
            if (!rules.custom) return;
            rules.custom = rules.custom.filter((e) => {
                const keep = isDefinition(e) || inherited.has(e.id);
                if (!keep) dropped.push(`${visible(e.id)} (${e.enabled ? 'on' : 'off'}) on ${layerTitle(l)}`);
                return keep;
            });
            tidy(file, l);
        };
        for (const name of Object.keys(file.groups)) clean({ kind: 'group', name }, new Set(base));
        for (const name of Object.keys(file.hosts)) {
            clean({ kind: 'host', name }, new Set([...base, ...definedIds(own(file.hosts[name], 'group') ? get(file.groups, file.hosts[name].group) : undefined)]));
        }
        return dropped;
    }

    /** An id for a new custom rule, from its label, used nowhere else in the file. */
    function newRuleId(file, label) {
        const layers = [file.defaults, ...Object.values(file.groups), ...Object.values(file.hosts)];
        const taken = new Set([...state.data.builtins.map(b => b.id), ...layers.flatMap(l => (l.custom ?? []).map(e => e.id))]);
        let stem = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48).replace(/^-+|-+$/g, '') || 'rule';
        if (stem.startsWith('patchbay-')) stem = `custom-${stem}`; // a prefix kept for the gateway
        let id = stem;
        for (let n = 2; taken.has(id); n++) id = `${stem}-${n}`;
        return id;
    }

    /** Every hosts entry that uses the group, entries without a backend included. */
    const groupUsers = (file, group) => Object.keys(file.hosts).filter(h => file.hosts[h].group === group);

    // ----------------------------------------------------------------------- saving
    //
    // An op is one change: {key, text, build(file)} edits a copy of the loaded
    // file, or {raw, base, version} is a whole file: the JSON text or the last good
    // copy, with the revision and version it came from. `draft` is the
    // form that holds its typed text; onSaved runs before the reload. `askDrops`
    // words the question to ask when the change also drops settings.

    function unsaved() {
        return !!(state.pending.length || state.picks.size || state.prompt || state.json || (state.form && formDirty(state.form)));
    }

    async function commit(op) {
        // The controls are off during a save; whatever still gets here is kept, not lost.
        if (state.saving) { failed(op, 'Another change was still being saved.'); return; }
        if (state.prompt) { failed(op, 'The question about another change was still open.'); return; }
        if (op.draft) op.draft.error = null;
        const base = op.base ?? state.revision;
        if (!base || state.loadError) { failed(op, 'The rules have not loaded, so there is nothing this page can safely save. Reload first.'); return; }
        // The gateway cannot refuse this one: a missing file has the same revision every time.
        if (base === 'none' && (state.stale || (op.version && op.version !== state.version))) {
            failed(op, 'The rules changed on the gateway after this page loaded them. Reload first.');
            return;
        }
        let file;
        let dropped = [];
        try {
            if ('raw' in op) {
                file = copy(op.raw);
            } else {
                if (!state.data.rules) throw new Error('The rules file is invalid. Fix it in the JSON editor first.');
                file = copy(state.data.rules);
                op.build(file);
                dropped = dropOrphanSwitches(file);
            }
        } catch (e) { failed(op, e.message); return; }
        if (op.askDrops && dropped.length && !confirm(op.askDrops(dropped))) { renderAll(); return; }
        if (noValidFile() && state.data.configError && !confirm(NO_CONFIG_QUESTION)) { status(''); renderAll(); return; }
        const change = { op, file, base, dropped };
        const hosts = unmarkedGatewayHosts(file);
        if (hosts.length) { openMarkPrompt(change, hosts); return; }
        await send(change);
    }

    async function send(change) {
        const session = state;
        const focus = focusedKey();
        state.saving = change;
        try {
            await post(change, session, focus);
        } catch (e) {
            console.error('SSH rules: the save stopped on an error in the page', e);
            if (state === session) state.loadError = `this page stopped on an error (${e.message}). Reload to see what was saved.`;
        } finally {
            // Whatever happened, the controls come back.
            if (state === session && state.saving) {
                state.saving = null;
                setBusy(false);
                status('');
                renderAll(focus);
            }
        }
    }

    async function post(change, session, focus) {
        const { op, file, base } = change;
        const events = state.events;
        change.seen = state.version;
        loadSeq++; // a load still on its way would bring the state from before this save
        setBusy(true);
        status('Saving…');
        let error = null;
        let answered = true;
        try {
            const { response, body } = await window.adminRequest('/admin/ssh-rules', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Config-Revision': base },
                body: JSON.stringify(file),
            });
            if (!response.ok && (response.status < 500 || body?.error)) {
                error = body?.error || `the gateway answered HTTP ${response.status}`;
                if (response.status === 409 || movedSince(events)) session.stale = true;
            } else if (!response.ok || !body?.success) {
                throw new Error(`the answer of the gateway could not be read (HTTP ${response.status})`);
            }
        } catch (e) {
            error = e.message;
            answered = false;
        }
        if (state !== session) return; // signed out meanwhile
        if (error === null) {
            // Saves that saw the same rules as this one had not arrived, and the gateway refuses them from now on.
            state.unsure = state.unsure.filter(u => u.seen !== change.seen);
            saved(op, true);
        } else {
            if (!answered) state.unsure.push(change);
            keep(op, error);
            if (!answered) { renderAll(focus); status('No answer to the save. Reading the rules again…'); }
        }
        if (error === null || !answered) {
            await load(); // the new revision and the rules in force come together
            if (state !== session) return;
        }
        state.saving = null;
        setBusy(false);
        renderAll(focus);
        if (error !== null && !change.saved) showRefused(op);
        else if (state.loadError) status('Saved, but the rules could not be read back.', 'error');
        else status(`Saved: ${savedText(change)}`, 'ok');
        announce('ready'); // 'data' came while this save still held the editor
    }

    const savedText = ({ op, dropped }) => `${op.text}.${op.note ? ` ${op.note}` : ''}${
        dropped.length ? ` Also dropped on/off settings of rules that no longer apply: ${dropped.join(', ')}.` : ''}`;

    /** The same change, made again: with `sent`, what was typed for it is the same too. */
    const sameChange = (a, b) => a.key === b.key && a.text === b.text && a.sent === b.sent;

    /**
     * `op` is on the gateway: it is no longer pending. When it was the last change
     * made (`latest`), nor is an earlier change of the same setting.
     */
    function saved(op, latest) {
        state.unsure = state.unsure.filter(u => !sameChange(u.op, op));
        state.pending = state.pending.filter((p) => {
            if (sameChange(p.op, op)) return false;
            if (!latest || p.op.key !== op.key) return true;
            state.notes.push(`${outcome(p.op).title}, and no longer offered: ${p.op.text}. A later change of the same setting was saved: ${op.text}.`);
            return false;
        });
        // Its old message goes, also when other text was typed there since.
        if (op.draft?.error && sameChange(op.draft.error.op, op)) op.draft.error = null;
        op.onSaved?.();
    }

    /**
     * What is known about a change the gateway did not confirm: "Not saved", unless an
     * unanswered save of it may have arrived, by the rules as they were read last.
     */
    function outcome(op) {
        const u = state.unsure.findLast(x => sameChange(x.op, op));
        if (!u) return { title: 'Not saved', advice: '' };
        if (!u.read || state.loadError || state.stale) return { title: 'Not known whether it was saved', advice: 'It may have been saved: reload to see.' };
        if (u.seen === state.version) {
            return { title: 'Not saved', advice: 'The rules were read again and are not what this page sent. Check them before you try again: the change can still arrive.' };
        }
        return { title: 'Not known whether it was saved', advice: 'The rules were read again. They have changed, but are not what this page sent. Check them before you try again.' };
    }

    /** The message of a refused or unanswered change, with what is known about it. */
    function problemText({ op, message }) {
        const { advice } = outcome(op);
        return advice ? `${visible(message).replace(/\.$/, '')}. ${advice}` : visible(message);
    }
    const draftProblem = (draft) => (draft?.error ? `${outcome(draft.error.op).title}: ${problemText(draft.error)}` : '');

    /** Keep a change that is not confirmed: next to what was typed, or in the bar at the bottom. */
    function keep(op, message) {
        if (op.draft) { op.draft.error = { op, message }; return; }
        // Two different changes are both kept; the same one refused again is one entry.
        state.pending = state.pending.filter(p => !sameChange(p.op, op));
        state.pending.push({ op, message });
    }

    /** Refused before it was sent. Every control goes back to the saved state. */
    function failed(op, message) {
        keep(op, message);
        renderAll();
        showRefused(op);
    }

    function showRefused(op) {
        status(op.draft ? `${outcome(op).title}: see the message next to what you typed.` : '', 'error');
        if (op.draft) refused = op;
    }

    /** What the status line says about a refused change: as it is known now, and nothing once its message is gone. */
    function renderRefused() {
        if (!refused) return;
        const { draft } = refused;
        const shown = [state.form, state.json, ...state.picks.values()].includes(draft) && draft.error?.op === refused;
        // Written only when it changed: a screen reader reads it out each time.
        if (!shown) status('');
        else if (!$('ssh-rules-status')?.textContent.startsWith(`${outcome(refused).title}:`)) showRefused(refused);
    }

    function setBusy(busy) {
        const section = $('sshrules-section');
        if (!section) return;
        section.classList.toggle('ssh-rules-busy', busy);
        section.setAttribute('aria-busy', String(busy));
        if (busy) {
            // Rendering puts new controls in place, so this runs again after each render.
            for (const control of section.querySelectorAll('button, input, select, textarea')) {
                if (control.closest('.ssh-rules-lock')) continue; // AI edits can be locked at any time
                if (!control.disabled) { control.disabled = true; turnedOff.push(control); }
            }
        } else {
            for (const control of turnedOff.splice(0)) control.disabled = false;
        }
    }
    const turnedOff = [];

    // ---------------------------------------------------------- the gateway's own host

    const noValidFile = () => !state.data.exists || !!state.data.fileError;
    const warningPrefix = (host) => `${visible(host.name)}: --`;
    const warningsFor = (host) => (state.data.selfHostWarnings ?? []).filter(w => w.startsWith(warningPrefix(host)));

    /**
     * Until a valid rules file exists, every bundled host has the fixed protection;
     * the first save ends that for unmarked hosts. The bundled hosts that are this
     * gateway and would lose it with `file`. A name the file refuses cannot be marked.
     */
    function unmarkedGatewayHosts(file) {
        if (!noValidFile() || !isObject(file)) return [];
        return (state.data.selfHosts ?? []).filter(h => h.bundled && get(get(file.hosts, h.name), 'gatewayHost') !== true);
    }

    function openMarkPrompt(change, hosts) {
        state.prompt = { ...change, hosts };
        const focus = focusedKey();
        renderAll(focus); // the control that was used shows the saved state while the question is open
        const markable = hosts.filter(h => h.markable);
        const behind = [...document.body.children].filter(n => !n.hasAttribute('inert'));
        const close = closePrompt = () => {
            closePrompt = null;
            state.prompt = null;
            document.removeEventListener('keydown', onKey, true);
            for (const node of behind) node.removeAttribute('inert');
            modal.remove();
            restoreFocus(focus);
        };
        const mark = markable.length > 0 && button('Mark and save', null, () => {
            if (!isObject(change.file.hosts)) put(change.file, 'hosts', {});
            for (const { name } of markable) {
                if (!isObject(get(change.file.hosts, name))) put(change.file.hosts, name, {});
                change.file.hosts[name].gatewayHost = true;
            }
            close();
            send(change);
        }, { id: 'ssh-rules-mark-save' });
        const without = button('Save without marking', null, () => { close(); send(change); }, { id: 'ssh-rules-mark-skip' });
        const cancel = button('Cancel', null, () => { close(); status(''); renderAll(focus); }, { id: 'ssh-rules-mark-cancel' });
        const modal = el('div', { id: 'ssh-rules-mark-modal', class: 'modal' },
            el('div', { class: 'modal-content', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ssh-rules-mark-title' },
                el('h2', { id: 'ssh-rules-mark-title' }, "Is this the gateway's own machine?"),
                el('p', {}, "Right now there is no valid rules file. After this save, the gateway's own files are protected only on hosts "
                    + "marked as the gateway's own machine. These hosts point at this gateway and are not marked:"),
                el('ul', {}, ...hosts.map(h => el('li', {}, visible(h.name) + (h.markable ? '' : ' (cannot be marked: its name cannot be used in the SSH rules. Rename it on the Servers tab first.)')))),
                el('div', { class: 'modal-actions ssh-rules-modal-actions' }, cancel, without, mark)));
        // On the document: a click on the backdrop leaves the focus on the page, not in the dialog.
        function onKey(e) {
            if (e.key === 'Escape') { e.preventDefault(); cancel.click(); return; }
            if (e.key !== 'Tab') return;
            const stops = [cancel, without, mark].filter(Boolean);
            const at = stops.indexOf(document.activeElement);
            e.preventDefault();
            stops[at < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
        }
        document.addEventListener('keydown', onKey, true);
        for (const node of behind) node.setAttribute('inert', '');
        document.body.append(modal);
        (mark || cancel).focus();
    }

    // ---------------------------------------------------------------------- loading

    /** Read the rules. `auto` (not asked for by the admin): never replaces unsaved edits. */
    async function load({ auto = false } = {}) {
        const seq = ++loadSeq;
        const events = state.events;
        const locks = lockUpdates;
        let error = null;
        let data = null;
        let revision = null;
        try {
            const answer = await window.adminRequest('/admin/ssh-rules', { headers: { accept: 'application/json' } });
            const { response } = answer;
            data = answer.body;
            revision = response.headers.get('X-Config-Revision');
            if (!response.ok) error = data?.error || `the gateway answered HTTP ${response.status}`;
            else if (!Array.isArray(data?.hosts)) error = 'the answer of the gateway could not be read';
            else if (!revision) error = 'the gateway sent no revision';
        } catch (e) { error = e.message; }
        if (seq !== loadSeq) return;
        if (error !== null) {
            state.loadError = error;
            renderAll();
            showLockAnswer(null, locks);
            return;
        }
        const version = versionOf(revision, data);
        if (auto && unsaved() && state.data && version !== state.version) {
            state.stale = true;
            renderOutcomes();
            showLockAnswer(data.locks, locks);
            return;
        }
        // Nothing new: the field being typed in is not replaced.
        const same = (d) => ({ ...d, locks: null });
        if (auto && unsaved() && !state.loadError && !state.unsure.length && sameJson(same(data), same(state.data))) {
            state.stale = false;
            renderOutcomes();
            showLockAnswer(data.locks, locks);
            // The notice taken away here may be of a change made while this was being read.
            if (movedSince(events)) await load({ auto: true });
            return;
        }
        const changed = state.version !== null && state.version !== version;
        state.data = data;
        state.revision = revision;
        state.version = version;
        state.loadError = null;
        state.stale = false;
        settleUnsure();
        if (data.rules && !layerExists(state.layer)) state.layer = { kind: 'default', name: null };
        if (changed) dropOldCopies();
        refreshPicks(changed);
        refreshForm(changed);
        renderAll();
        showLockAnswer(data.locks, locks);
        announce('data');
        // The file changed again while this was being read.
        if (movedSince(events)) await load({ auto: true });
    }

    /**
     * The rules were read: every save without an answer that sent just these was saved.
     * For the others outcome() says what is known.
     */
    function settleUnsure() {
        for (const u of state.unsure) u.read = true;
        // `rules` without a valid file on disk is only the last good copy, or empty: nothing was saved.
        if (!state.data.exists || state.data.fileError) return;
        const found = state.unsure.filter(u => sameJson(u.file, state.data.rules));
        state.unsure = state.unsure.filter(u => !found.includes(u));
        for (const u of found) {
            u.saved = true;
            saved(u.op, u === state.saving);
        }
        // The one on its way is reported by post().
        const told = new Set(found.filter(u => u === state.saving).map(u => u.op.text));
        for (const u of found) {
            if (!told.has(u.op.text)) state.notes.push(`Saved after all: ${savedText(u)}`);
            told.add(u.op.text);
        }
    }

    /** A refused save of a whole file belongs to the revision it was made for: never offer it for a newer one. */
    function dropOldCopies() {
        for (const p of state.pending.filter(x => 'raw' in x.op && x.op.version !== state.version)) {
            state.pending.splice(state.pending.indexOf(p), 1);
            noteOldCopy(p.op);
        }
    }

    function noteOldCopy(op) {
        state.notes.push(`${outcome(op).title}, and no longer offered: ${op.text}. The rules file on the gateway has changed since, and saving it would replace the newer rules.`);
    }

    /** After the rules changed, what was refused before may be fine now; a save that may have arrived stays marked. */
    function forgetError(draft) {
        if (draft.error && !state.unsure.some(u => sameChange(u.op, draft.error.op))) draft.error = null;
    }

    function refreshPicks(changed) {
        if (!state.data.rules) return;
        for (const [host, pick] of state.picks) {
            if (changed) forgetError(pick);
            const now = state.data.hosts.find(h => h.name === host);
            if (now && (now.group ?? '') === pick.value) { state.picks.delete(host); continue; }
            if (now && (pick.value === '' || own(state.data.rules.groups, pick.value))) continue;
            state.picks.delete(host);
            state.notes.push(`The group picked for ${visible(host)} was not saved: ${now ? `there is no group ${visible(pick.value)} any more` : 'the host is gone'}.`);
        }
    }

    /** What an edit form changes of a rule; on/off is not part of it and is kept as it is on the gateway. */
    const definition = (e) => JSON.stringify([e.kind, e.pattern ?? '', e.path ?? '', e.label]);
    const currentRule = (file, form) => (layerRules(file, form.layer)?.custom ?? []).find(e => e.id === form.id && isDefinition(e));

    /** After a load: an untouched edit form takes the new version; a changed one shows it beside its own. */
    function refreshForm(changed) {
        const { form } = state;
        if (!form || !state.data.rules) return;
        if (changed) forgetError(form);
        if (form.type !== 'rule' || form.id === null) return;
        const now = currentRule(state.data.rules, form);
        if (now && definition(now) === form.original) { form.conflict = null; return; }
        if (formDirty(form)) { form.conflict = { now }; return; }
        if (now) { fillRule(form, now); return; }
        state.form = null;
        state.notes.push(`Rule ${visible(form.id)} was removed on the gateway, so its form was closed.`);
    }

    function fillRule(form, entry) {
        Object.assign(form, { kind: entry.kind, pattern: entry.pattern ?? '', path: entry.path ?? '', label: entry.label, original: definition(entry), conflict: null, error: null });
        form.initial = formValues(form);
    }

    function layerExists({ kind, name }) {
        if (kind === 'default') return true;
        if (kind === 'group') return own(state.data?.rules?.groups, name);
        return kind === 'host' && !!state.data?.hosts.some(h => h.name === name);
    }

    function announce(reason) {
        document.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { reason, data: state.data, revision: state.revision, layer: { ...state.layer } } }));
    }

    /** Show a layer's rules. False when it does not exist, or the admin kept an unsaved form instead. */
    function selectLayer(kind, name = null) {
        const next = { kind, name: kind === 'default' ? null : name };
        if (!layerExists(next)) return false;
        if (sameLayer(next, state.layer)) return true;
        if (!closeForm()) return false;
        state.layer = next;
        renderAll();
        announce('layer');
        return true;
    }

    /** The Reload button: typed form text and a refused change are kept, edited JSON is replaced. */
    async function reload() {
        if (state.saving) return;
        if (state.json && !confirm('Reloading replaces the JSON text you edited. Continue?')) return;
        state.json = null;
        status('');
        await load();
    }

    /** Admin SSE `ssh_rules_changed`: reload, unless that would touch unsaved edits. */
    function onRulesChanged(revision) {
        state.events++;
        state.eventRevision = revision;
        if (state.saving) return; // the load after the save looks at it
        if (revision && revision === state.revision && revision !== 'none') return;
        if (!isOpen()) return; // read again when the tab is opened
        if (unsaved()) {
            state.stale = true;
            renderOutcomes();
        } else {
            load({ auto: true });
        }
    }

    const isOpen = () => { const s = $('sshrules-section'); return !!s && s.style.display !== 'none'; };

    // ------------------------------------------------------------------------ forms

    const FORM_FIELDS = { rule: ['kind', 'pattern', 'path', 'label'], group: ['name'] };
    const formValues = (form) => JSON.stringify(FORM_FIELDS[form.type].map(k => form[k]));
    const formDirty = (form) => formValues(form) !== form.initial;

    /** Close the open form, asking first when it holds typed text. False: kept open. */
    function closeForm() {
        if (state.form && formDirty(state.form) && !confirm('Discard what you typed in the open form?')) return false;
        state.form = null;
        return true;
    }

    function openForm(form) {
        if (!closeForm()) return;
        form.initial = formValues(form);
        form.error = null;
        state.form = form;
        renderAll();
        const first = $('ssh-rules-form')?.querySelector('select, input');
        first?.focus();
        first?.scrollIntoView?.({ block: 'center' });
    }

    const openRuleForm = (layer, entry) => openForm({
        type: 'rule', layer, id: entry?.id ?? null,
        original: entry ? definition(entry) : null, conflict: null,
        kind: entry?.kind ?? 'command', pattern: entry?.pattern ?? '', path: entry?.path ?? '', label: entry?.label ?? '',
    });

    function submitRule(form) {
        const { layer, id } = form;
        const sent = formValues(form);
        commit({
            key: 'form', draft: form, sent,
            text: `custom rule "${visible(form.label)}" ${id === null ? 'added to' : 'changed on'} ${layerTitle(layer)}`,
            build(file) {
                const rules = editLayer(file, layer);
                const fields = { kind: form.kind, ...(form.kind === 'command' ? { pattern: form.pattern } : { path: form.path }), label: form.label };
                if (id === null) {
                    (rules.custom ??= []).push({ id: newRuleId(file, form.label), ...fields, enabled: true });
                    return;
                }
                const at = (rules.custom ?? []).findIndex(e => e.id === id && isDefinition(e));
                if (at < 0) throw new Error(`Rule ${id} is no longer on ${layerTitle(layer)}.`);
                if (definition(rules.custom[at]) !== form.original) {
                    form.conflict = { now: rules.custom[at] };
                    throw new Error('the rule changed on the gateway while you were editing it. Choose which version to go on with.');
                }
                rules.custom[at] = { id, ...fields, enabled: rules.custom[at].enabled };
            },
            // Also run when the save turns out later to have arrived: text typed since then stays.
            onSaved: () => { if (state.form === form && formValues(form) === sent) state.form = null; },
        });
    }

    function submitGroup(form) {
        const { from } = form;
        const to = form.name;
        commit({
            key: 'form', draft: form,
            text: from === null ? `group ${visible(to)} added` : `group ${visible(from)} renamed to ${visible(to)}`,
            build(file) {
                // The gateway cannot see this one: the other group would be overwritten here.
                if (to !== from && own(file.groups, to)) throw new Error(`There is already a group called ${visible(to)}.`);
                if (from === null) { put(file.groups, to, {}); return; }
                if (!own(file.groups, from)) throw new Error(`There is no group ${visible(from)} any more.`);
                const groups = {};
                for (const name of Object.keys(file.groups)) put(groups, name === from ? to : name, file.groups[name]);
                for (const host of groupUsers(file, from)) file.hosts[host].group = to;
                file.groups = groups;
            },
            onSaved: () => { if (state.form === form && form.name === to) { state.form = null; state.layer = { kind: 'group', name: to }; } },
        });
    }

    // -------------------------------------------------------------------- the changes

    /** Is the custom rule still there to be switched at the layer: defined on it, or on a layer above? */
    function ruleExists(file, layer, rule) {
        const layers = [layerRules(file, layer)];
        if (!rule.definedHere) {
            layers.push(file.defaults);
            const group = layer.kind === 'host' ? get(layers[0], 'group') : undefined;
            if (group !== undefined) layers.push(get(file.groups, group));
        }
        return layers.some(rules => definedIds(rules).includes(rule.id));
    }

    /** `value` true, false, or null for "inherit" (on the default list: back to on). */
    function setRule(layer, rule, value) {
        const what = value === null ? 'inherited' : value ? 'on' : 'off';
        commit({
            key: JSON.stringify(['rule', layerKey(layer), rule.id]),
            text: `${rule.id} ${what} for ${layerTitle(layer)}`,
            note: layer.kind === 'default' && value === false ? EVERY_HOST_NOTE : '',
            build(file) {
                const rules = editLayer(file, layer);
                if (rule.kind !== 'builtin' && !ruleExists(file, layer, rule)) {
                    throw new Error(`Rule ${rule.id} is gone: it no longer exists for ${layerTitle(layer)}. Nothing was changed.`);
                }
                if (rule.kind === 'builtin') {
                    rules.builtin ??= {};
                    if (value === null || (value && layer.kind === 'default')) delete rules.builtin[rule.id];
                    else rules.builtin[rule.id] = value;
                } else {
                    const list = rules.custom ??= [];
                    const at = list.findIndex(e => e.id === rule.id);
                    if (value === null) { if (at >= 0) list.splice(at, 1); }
                    else if (at >= 0) list[at].enabled = value;
                    else list.push({ id: rule.id, enabled: value });
                }
                tidy(file, layer);
            },
        });
    }

    function removeRule(layer, rule) {
        if (!confirm(`Remove custom rule "${visible(rule.label)}" from ${layerTitle(layer)}? On/off settings for it on other layers go too.`)) return;
        commit({
            key: JSON.stringify(['remove-rule', layerKey(layer), rule.id]),
            text: `custom rule ${rule.id} removed from ${layerTitle(layer)}`,
            build(file) {
                const rules = editLayer(file, layer);
                if (!rules.custom?.some(e => e.id === rule.id)) throw new Error(`Rule ${rule.id} is no longer on ${layerTitle(layer)}.`);
                rules.custom = rules.custom.filter(e => e.id !== rule.id);
                tidy(file, layer);
            },
        });
    }

    function deleteGroup(name) {
        if (!confirm(`Delete group ${visible(name)} and its settings?`)) return;
        commit({
            key: JSON.stringify(['group', name]),
            text: `group ${visible(name)} deleted`,
            build(file) {
                if (!own(file.groups, name)) throw new Error(`There is no group ${visible(name)} any more.`);
                if (groupUsers(file, name).length) throw new Error(`Group ${visible(name)} is in use.`);
                delete file.groups[name];
            },
        });
    }

    function saveHostGroup(host) {
        const pick = state.picks.get(host);
        if (!pick) return;
        const group = pick.value;
        const layer = { kind: 'host', name: host };
        commit({
            draft: pick,
            askDrops: (dropped) => `${visible(host)} has its own settings for rules of its old group. Changing the group drops them: ${dropped.join(', ')}. Continue?`,
            onSaved: () => { if (state.picks.get(host)?.value === group) state.picks.delete(host); },
            key: JSON.stringify(['host-group', host]),
            text: group ? `host ${visible(host)} is in group ${visible(group)}` : `host ${visible(host)} is in no group`,
            build(file) {
                const entry = editLayer(file, layer);
                if (group) entry.group = group; else delete entry.group;
                tidy(file, layer);
            },
        });
    }

    function setGatewayHost(host, on) {
        const layer = { kind: 'host', name: host };
        commit({
            key: JSON.stringify(['host-gateway', host]),
            text: on ? `host ${visible(host)} marked as the gateway's own machine` : `host ${visible(host)} no longer marked as the gateway's own machine`,
            build(file) {
                const entry = editLayer(file, layer);
                if (on) entry.gatewayHost = true; else delete entry.gatewayHost;
                tidy(file, layer);
            },
        });
    }

    function removeOrphan(host) {
        commit({
            key: JSON.stringify(['orphan', host]),
            text: `entry of ${visible(host)} removed`,
            build(file) {
                if (!state.data.orphans.includes(host)) throw new Error(`${visible(host)} is no longer an entry without a server.`);
                delete file.hosts[host];
            },
        });
    }

    function saveJson() {
        const area = $('ssh-rules-json-text');
        const draft = state.json ?? { text: area.value, base: state.revision, version: state.version };
        draft.text = area.value;
        state.json = draft;
        const sent = draft.text;
        let raw;
        try {
            raw = JSON.parse(draft.text);
        } catch (e) {
            failed({ draft }, `This is not valid JSON: ${visible(e.message)}`);
            return;
        }
        if (!isObject(raw)) { failed({ draft }, 'The rules file must be a JSON object.'); return; }
        commit({ key: 'json', draft, sent, raw, base: draft.base, version: draft.version, text: 'the whole file', onSaved: () => { if (state.json === draft && draft.text === sent) state.json = null; } });
    }

    // --------------------------------------------------------------------- rendering

    const focusedKey = () => document.activeElement?.dataset?.fkey ?? null;

    /** Rendering replaces the controls: put the keyboard focus back on the same one. */
    function restoreFocus(key) {
        if (state.saving || state.prompt) return; // done again at the end
        if (!key || (document.activeElement && document.activeElement !== document.body)) return;
        for (const node of $('sshrules-section')?.querySelectorAll('[data-fkey]') ?? []) {
            if (node.dataset.fkey !== key) continue;
            node.focus({ preventScroll: true });
            if (node.tagName === 'INPUT' && node.type === 'text') node.setSelectionRange(node.value.length, node.value.length);
            return;
        }
    }

    function renderAll(focus = focusedKey()) {
        if (!$('sshrules-section')) return;
        renderBanners();
        renderLayers();
        renderForm();
        renderRules();
        renderHosts();
        renderJson();
        renderDock();
        renderLock();
        renderSettings();
        renderRefused();
        if (state.saving) setBusy(true);
        restoreFocus(focus);
    }

    let formNote = null;  // redraws the message in the open form
    let pickNotes = [];   // the same for each host's picked group

    /** Everything that says whether a change was saved, without replacing the field being typed in. */
    function renderOutcomes() {
        formNote?.();
        for (const show of pickNotes) show();
        renderJsonNote();
        renderDock();
        renderRefused();
    }

    const banner = (kind, ...children) => el('div', { class: `ssh-rules-banner ${kind}` }, ...children);

    function renderBanners() {
        const box = $('ssh-rules-banners');
        const d = state.data;
        const out = [];
        if (state.loadError) {
            out.push(banner('danger', el('p', {}, `The SSH rules could not be loaded: ${visible(state.loadError)}`), button('Reload', 'reload-error', reload)));
        }
        if (d) {
            if (d.fileError) {
                out.push(banner('danger',
                    el('p', {}, el('strong', {}, 'The rules file is invalid: '), visible(d.fileError)),
                    el('p', {}, 'Fix the text under "Edit as JSON" and save it. The other controls are off until then.')));
            } else if (d.fileMissing && d.neverValid !== true) {
                out.push(banner('warn',
                    el('p', {}, 'Rules file missing: hosts that were running before it went are on the last good copy, shown below. A host started since then has '
                        + 'the built-in rules only and none of the custom rules, until the file is back.'),
                    button('Save this copy back', 'save-copy', () => commit({ key: 'copy', raw: state.data.rules, base: state.revision, version: state.version, text: 'the last good copy' }), { disabled: !editable() })));
            } else if (!d.exists) {
                out.push(banner('info', el('p', {}, 'No rules file yet: the built-in rules apply, and every bundled host has the fixed protection.')));
            }
            if (d.configError) {
                out.push(banner('danger', el('p', {}, `The server configuration could not be read, so hosts cannot be listed: ${visible(d.configError)}`)));
            } else if (d.orphans?.length) {
                out.push(banner('warn',
                    el('p', {}, 'The rules file has entries for hosts that have no ssh-mcp server here:'),
                    el('ul', {}, ...d.orphans.map(name => el('li', {}, `${visible(name)} `,
                        small('Remove', JSON.stringify(['orphan', name]), () => removeOrphan(name), { disabled: !editable(), 'aria-label': `Remove the entry of ${visible(name)}` }))))));
            }
            if (d.selfHostWarnings?.length) {
                out.push(banner('warn',
                    el('ul', {}, ...d.selfHostWarnings.map(w => el('li', {}, visible(w)))),
                    el('p', {}, "The protection covers AI commands sent through the bundled ssh-mcp. An AI with root on the gateway's host, or on its hypervisor, can still get around it.")));
            }
        }
        box.replaceChildren(...out);
    }

    function renderLayers() {
        const box = $('ssh-rules-layers');
        const d = state.data;
        if (!d) { box.replaceChildren(state.loadError ? '' : el('p', { class: 'wizard-hint' }, 'Loading…')); return; }
        const pick = (kind, name, text) => {
            const on = sameLayer(state.layer, { kind, name });
            return button(text, JSON.stringify(['layer', kind, name]), () => selectLayer(kind, name),
                { class: 'ssh-rules-layer', 'aria-pressed': String(on), disabled: !editable() });
        };
        const groups = Object.keys(d.rules?.groups ?? {});
        const row = (title, ...items) => el('div', { class: 'ssh-rules-layer-row', role: 'group', 'aria-label': title }, el('span', { class: 'ssh-rules-layer-title' }, title), ...items);
        box.replaceChildren(
            row('All hosts', pick('default', null, 'Default list')),
            row('Groups', ...groups.map(name => {
                const n = groupUsers(d.rules, name).length;
                return pick('group', name, `${visible(name)} (${n} host${n === 1 ? '' : 's'})`);
            }), small('New group', 'new-group', () => openForm({ type: 'group', from: null, name: '' }), { disabled: !editable() })),
            row('Hosts', ...(d.hosts.length ? d.hosts.map(h => pick('host', h.name, visible(h.name)))
                : [el('span', { class: 'ssh-policy-note' }, d.configError ? 'unknown' : 'no ssh-mcp servers')])));
    }

    function renderForm() {
        const box = $('ssh-rules-form');
        const form = state.form;
        formNote = null;
        if (!form) { box.replaceChildren(); return; }
        const text = (key, props = {}) => el('input', { type: 'text', fkey: `form:${key}`, value: form[key], autocomplete: 'off', spellcheck: 'false', ...props, oninput: (e) => { form[key] = e.target.value; } });
        const rows = [];
        let title;
        if (form.type === 'rule') {
            title = form.id === null ? `Add a custom rule to ${layerTitle(form.layer)}` : `Edit rule ${form.id} on ${layerTitle(form.layer)}`;
            const kind = el('select', { fkey: 'form:kind', onchange: (e) => { form.kind = e.target.value; renderAll('form:kind'); } },
                el('option', { value: 'command' }, 'Refuse commands that match a pattern'),
                el('option', { value: 'write-path' }, 'Protect a path'));
            kind.value = form.kind;
            rows.push(field('Kind', kind));
            rows.push(form.kind === 'command'
                ? field('Pattern (regular expression)', text('pattern', { class: 'ssh-rules-mono' }))
                : field('Path', text('path', { class: 'ssh-rules-mono', placeholder: '/srv/app', 'aria-describedby': 'ssh-rules-path-help' })));
            if (form.kind !== 'command') rows.push(el('p', { id: 'ssh-rules-path-help', class: 'wizard-hint' }, PATH_HELP));
            rows.push(field('Label (shown when a command is refused)', text('label')));
        } else {
            title = form.from === null ? 'New group' : `Rename group ${visible(form.from)}`;
            rows.push(field('Group name', text('name')));
        }
        const problem = form.error && el('p', { class: 'error-message', role: 'alert' }, draftProblem(form));
        if (problem) formNote = () => { const now = draftProblem(form); if (problem.textContent !== now) problem.textContent = now; };
        box.replaceChildren(el('form', {
            class: 'ssh-rules-panel', 'aria-label': title,
            onsubmit: (e) => { e.preventDefault(); (form.type === 'rule' ? submitRule : submitGroup)(form); },
        },
        el('h3', {}, title), conflictNote(form), ...rows,
        problem,
        el('div', { class: 'ssh-rules-actions' },
            el('button', { type: 'submit', fkey: 'form:submit', disabled: !editable() }, form.type === 'group' && form.from !== null ? 'Rename' : form.type === 'rule' && form.id !== null ? 'Save rule' : 'Add'),
            small('Cancel', 'form:cancel', () => { state.form = null; status(''); renderAll(); }))));
    }

    /** Both versions of a rule that changed on the gateway under a changed form, and the choice. */
    function conflictNote(form) {
        if (!form.conflict) return null;
        const { now } = form.conflict;
        const line = (title, e) => el('p', {}, el('strong', {}, title), `${visible(e.label)}: ${e.kind === 'command' ? 'pattern' : 'path'} `, el('code', {}, visible(e.kind === 'command' ? e.pattern : e.path)));
        if (!now) return banner('warn', el('p', {}, 'This rule was removed on the gateway while you were editing it. Your text is still below.'));
        return banner('warn',
            el('p', {}, 'This rule changed on the gateway while you were editing it.'),
            line('On the gateway: ', now), line('Yours: ', form),
            el('div', { class: 'ssh-rules-actions' },
                small("Use the gateway's version", 'form:theirs', () => { fillRule(form, now); renderAll('form:submit'); }),
                small('Keep mine', 'form:mine', () => { form.original = definition(now); form.conflict = null; form.error = null; renderAll('form:submit'); })));
    }

    function sourceText(source, layer) {
        if (source.layer === 'default') return layer.kind === 'default' ? 'Default list' : 'Inherited from the default list';
        if (source.layer === layer.kind && source.name === layer.name) return 'Set here';
        return `Inherited from ${source.layer} ${visible(source.name)}`;
    }

    function renderRules() {
        const box = $('ssh-rules-table');
        const d = state.data;
        if (!d) { box.replaceChildren(); return; }
        if (!d.rules) {
            box.replaceChildren(el('p', { class: 'ssh-policy-note warn' },
                'The rules cannot be shown while the file is invalid. Rules still apply: a running host keeps its last good rules, '
                + 'and a host that starts now has every built-in rule on and none of the custom rules.'));
            return;
        }
        const layer = state.layer;
        const isDefault = layer.kind === 'default';
        const effective = isDefault ? d.defaults : layer.kind === 'group' ? get(d.groups, layer.name) : d.hosts.find(h => h.name === layer.name)?.effective;
        const here = layerRules(d.rules, layer);
        const off = !editable();
        const head = [el('h3', {}, isDefault ? 'Default list' : `Rules for ${layerTitle(layer)}`)];
        const actions = [small('Add custom rule', 'add-rule', () => openRuleForm(layer), { disabled: off })];
        if (isDefault) {
            head.push(el('p', { class: 'ssh-policy-note' }, EVERY_HOST_NOTE));
        } else if (layer.kind === 'group') {
            const users = groupUsers(d.rules, layer.name);
            head.push(el('p', { class: 'ssh-policy-note' }, users.length
                ? `Used by ${users.map(visible).join(', ')}. A group can be deleted when no host uses it.` : 'No host uses this group.'));
            actions.push(small('Rename group', 'rename-group', () => openForm({ type: 'group', from: layer.name, name: layer.name }), { disabled: off }));
            if (!users.length) actions.push(button('Delete group', 'delete-group', () => deleteGroup(layer.name), { class: 'delete-button', disabled: off }));
        } else {
            const host = d.hosts.find(h => h.name === layer.name);
            head.push(el('p', { class: 'ssh-policy-note' }, host?.group ? `In group ${visible(host.group)}.` : 'In no group: it follows the default list.'));
            if (host?.bundled && host.gatewayHost) {
                head.push(el('p', { class: 'ssh-policy-note' }, "Marked as the gateway's own machine: the gateway's own folders are also protected here, whatever the rules say."));
            } else if (host && !host.bundled) {
                head.push(el('p', { class: 'ssh-policy-note warn' }, `This server does not run the bundled ssh-mcp, so these rules are not enforced on it${host.bundledAfterReload ? ' until the servers are reloaded' : ''}.`));
            }
        }
        const rows = (effective?.rules ?? []).map(rule => ruleRow(rule, layer, here, off));
        box.replaceChildren(...head, el('div', { class: 'ssh-rules-actions' }, ...actions),
            el('table', { class: 'ssh-rules-table' },
                el('thead', {}, el('tr', {}, ...['Rule', 'In force', 'Setting'].map(t => el('th', { scope: 'col' }, t)))),
                el('tbody', {}, ...rows)));
    }

    function ruleRow(rule, layer, here, off) {
        const isBuiltin = rule.kind === 'builtin';
        const entry = isBuiltin ? undefined : (here?.custom ?? []).find(e => e.id === rule.id);
        const definedHere = !!entry && isDefinition(entry);
        const set = isBuiltin ? get(here?.builtin, rule.id) : entry?.enabled;
        const from = sourceText(rule.source, layer);
        const key = (what) => JSON.stringify(['rule', layerKey(layer), rule.id, what]);
        // A built-in rule's label is often a bare regex: its id reads better as the name.
        const name = visible(isBuiltin ? rule.id : rule.label);
        const [matchTitle, match] = isBuiltin ? ['Refuses: ', rule.label] : rule.kind === 'command' ? ['Pattern: ', rule.pattern] : ['Path: ', rule.path];

        let control;
        if (definedHere) {
            control = el('div', { class: 'ssh-rules-actions', role: 'group', 'aria-label': `Custom rule ${name}` },
                small('Edit', key('edit'), () => openRuleForm(layer, entry), { disabled: off }),
                small(entry.enabled ? 'Disable' : 'Enable', key('toggle'), () => setRule(layer, { ...rule, definedHere: true }, !entry.enabled), { disabled: off }),
                button('Remove', key('remove'), () => removeRule(layer, rule), { class: 'delete-button', disabled: off }));
        } else {
            const isDefault = layer.kind === 'default';
            const current = isDefault ? rule.enabled : set ?? null;
            const choices = isDefault ? [['On', true], ['Off', false]] : [['Inherit', null], ['On', true], ['Off', false]];
            control = el('div', { class: 'ssh-rules-choice', role: 'group', 'aria-label': `Setting for ${name}` },
                ...choices.map(([text, value]) => button(text, key(text), () => { if (value !== current) setRule(layer, rule, value); },
                    { 'aria-pressed': String(value === current), disabled: off })));
        }
        const row = el('tr', { class: rule.enabled ? 'is-on' : 'is-off' },
            el('td', {},
                el('span', { class: 'ssh-rules-label' }, name),
                !isBuiltin && el('code', {}, visible(rule.id)),
                !isBuiltin && el('span', { class: 'ssh-badge' }, 'custom'),
                el('span', { class: 'ssh-rules-match' }, matchTitle, el('code', {}, visible(match)))),
            el('td', {}, el('strong', { class: 'ssh-rules-state' }, rule.enabled ? 'On' : 'Off'),
                el('span', { class: `ssh-rules-source${from.startsWith('Inherited') ? ' inherited' : ''}` }, from)),
            el('td', {}, control));
        row.dataset.ruleId = rule.id;
        return row;
    }

    function renderHosts() {
        const box = $('ssh-rules-hosts');
        const d = state.data;
        pickNotes = [];
        if (!d) { box.replaceChildren(); return; }
        const off = !editable();
        const groups = Object.keys(d.rules?.groups ?? {});
        const cards = d.hosts.map((h) => {
            const group = el('select', {
                fkey: JSON.stringify(['host-group', h.name]), disabled: off,
                onchange: (e) => {
                    // Only picked: arrow keys pass every group, so saving is a step of its own.
                    if (e.target.value === (h.group ?? '')) state.picks.delete(h.name);
                    else state.picks.set(h.name, { value: e.target.value, error: null });
                    showPick();
                    renderRefused();
                },
            }, el('option', { value: '' }, d.rules ? 'No group' : 'Unknown'), ...groups.map(g => el('option', { value: g }, visible(g))));
            group.value = state.picks.get(h.name)?.value ?? h.group ?? '';
            const saveGroup = small('Save group', JSON.stringify(['save-group', h.name]), () => saveHostGroup(h.name), { 'aria-label': `Save group of ${visible(h.name)}` });
            const pickNote = el('span', { class: 'ssh-policy-note warn', role: 'status' });
            const showPick = () => {
                const pick = state.picks.get(h.name);
                saveGroup.disabled = off || !pick;
                pickNote.textContent = !pick ? '' : pick.error ? draftProblem(pick)
                    : `Not saved yet. Saved now: ${h.group ? visible(h.group) : 'no group'}.`;
            };
            showPick();
            pickNotes.push(showPick);
            const self = (d.selfHosts ?? []).find(s => s.name === h.name);
            const unmarkable = !!self && !self.markable;
            const mark = el('input', {
                type: 'checkbox', fkey: JSON.stringify(['host-gateway', h.name]), checked: h.gatewayHost === true, disabled: off || !(h.bundled || h.bundledAfterReload) || unmarkable,
                'aria-describedby': 'ssh-rules-gateway-help',
                onchange: (e) => {
                    if (!e.target.checked && !confirm(UNMARK_QUESTION)) { e.target.checked = true; return; }
                    setGatewayHost(h.name, e.target.checked);
                },
            });
            mark.indeterminate = h.gatewayHost === null;
            const card = el('li', { class: 'ssh-rules-host' },
                el('div', { class: 'ssh-rules-host-head' },
                    el('strong', {}, visible(h.name)),
                    el('span', { class: 'ssh-badge' }, h.bundled ? 'bundled' : 'npx'),
                    h.bundled && h.gatewayHost === true && el('span', { class: 'ssh-badge g-staging' }, 'gateway'),
                    el('span', { class: 'ssh-policy-note' }, h.tier ? `Tier: ${h.tier}` : 'Tier: set in its own config file')),
                field('Rule group', group),
                el('div', { class: 'ssh-rules-actions ssh-rules-pick' }, saveGroup, pickNote),
                el('label', { class: 'ssh-rules-check' }, mark, " This is the gateway's own machine"),
                !h.bundled && !h.bundledAfterReload && el('p', { class: 'ssh-policy-note' }, NOT_BUNDLED_NOTE),
                h.bundledAfterReload !== undefined && el('p', { class: 'ssh-policy-note warn' },
                    `Runs ${h.bundledAfterReload ? 'the bundled' : 'another'} ssh-mcp after the next reload (Servers tab).`),
                (h.bundled || h.bundledAfterReload) && unmarkable && el('p', { class: 'ssh-policy-note warn' }, 'Its name cannot be used in the SSH rules. Rename it on the Servers tab first.'),
                ...warningsFor(h).map(w => el('p', { class: 'ssh-policy-note warn' }, visible(w))));
            card.dataset.host = h.name;
            return card;
        });
        box.replaceChildren(
            el('h3', {}, 'Hosts'),
            el('p', { id: 'ssh-rules-gateway-help', class: 'ssh-policy-note' },
                el('strong', {}, "This is the gateway's own machine: "),
                "Protects the gateway's own config, state, log and install folders from AI commands on this host."),
            cards.length ? el('ul', { class: 'ssh-rules-host-list' }, ...cards)
                : el('p', {}, d.configError ? 'Hosts cannot be listed: the server configuration could not be read.' : 'No ssh-mcp servers yet. Add one on the Servers tab.'));
    }

    function renderJson() {
        const box = $('ssh-rules-json');
        const area = $('ssh-rules-json-text');
        const d = state.data;
        box.style.display = d ? '' : 'none';
        if (!d) return;
        if (state.json) {
            if (area.value !== state.json.text) area.value = state.json.text;
        } else {
            area.value = d.rules ? JSON.stringify(d.rules, null, 2) : d.text ?? '';
        }
        if (!d.rules) box.open = true;
        $('ssh-rules-json-save').disabled = !state.revision || !!state.loadError;
        renderJsonNote();
    }

    function renderJsonNote() {
        $('ssh-rules-json-note').textContent = state.json?.error ? draftProblem(state.json)
            : state.json && state.json.version !== state.version ? 'The rules were saved after you started editing this text. Reload to get the current version before you save.' : '';
    }

    /** The bar at the bottom of the tab: changes that were not saved, what was dropped, and the reload notice. */
    function renderDock() {
        const box = $('ssh-rules-dock');
        const out = [];
        for (const entry of state.pending) {
            const { op } = entry;
            const key = (what) => JSON.stringify(['pending', op.key, op.text, what]);
            out.push(banner('danger',
                el('p', {}, el('strong', {}, `${outcome(op).title}: `), `${op.text}.`),
                el('p', {}, problemText(entry)),
                el('div', { class: 'ssh-rules-actions' },
                    !state.stale && !state.loadError && small('Try again', key('retry'), () => commit(op)),
                    small('Discard', key('discard'), () => { state.pending = state.pending.filter(p => p !== entry); renderAll(); }))));
        }
        for (const note of state.notes) {
            out.push(banner('info', el('p', {}, note), small('Close', JSON.stringify(['note', note]), () => { state.notes = state.notes.filter(n => n !== note); renderAll(); })));
        }
        const oldJson = state.json && state.json.version !== state.version;
        if (state.stale || oldJson) {
            out.push(banner('warn', el('p', {}, state.stale ? CHANGED_TEXT : 'The JSON text you edited is based on older rules, so it cannot be saved. Reloading replaces it.'), button('Reload', 'reload', reload)));
        }
        box.replaceChildren(...out);
    }

    // -------------------------------------------------------------------- the AI lock
    //
    // locks.js owns the lock state and its words; this is only the switch for it.

    let lock = null; // {locked, text} from locks.js; locked null: unknown or not confirmed; null: signed out
    let lockUpdates = 0;
    let lockProblem = null; // {text, asked}: why the lock was not changed; asked: the gateway was asked

    /** Show the lock state in an answer to something asked at `since`; null: that failed. */
    function showLockAnswer(data, since) {
        const latest = since === lockUpdates; // else it was switched meanwhile, and only a new read tells
        if (latest) window.updateLocksBadge(data);
        if (!latest || data === null) window.loadLocksBadge();
    }

    function renderLock() {
        const toggle = $('ssh-rules-lock-toggle');
        if (!toggle) return;
        // Unknown: drawn as neither, and a click locks, never unlocks.
        const unknown = !!lock && lock.locked === null;
        toggle.checked = lock?.locked === false || unknown;
        toggle.indeterminate = unknown;
        // With an invalid rules file only locking stays possible.
        toggle.disabled = !lock || (lock.locked && !editable());
        $('ssh-rules-relock').disabled = !lock || !lock.locked || !editable();
        $('ssh-rules-lock-state').textContent = lock?.text ?? '';
        $('ssh-rules-lock-unsure').textContent = unknown
            ? 'While the state is not confirmed, this switch only locks. To unlock, open this tab again, then switch it on.' : '';
        const line = !lockProblem ? '' : !lockProblem.asked ? lockProblem.text
            : `${lockProblem.text} ${unknown ? 'The state could not be confirmed.' : 'The state shown was read from the gateway after that.'}`;
        if ($('ssh-rules-lock-error').textContent !== line) $('ssh-rules-lock-error').textContent = line;
    }

    async function changeLock() {
        const input = $('ssh-rules-relock');
        const locked = !$('ssh-rules-lock-toggle').checked;
        const badMinutes = !locked && input.validity.badInput;
        lockProblem = badMinutes ? { text: 'Not changed: relock after how many minutes? Give a number, or leave it empty.' } : null;
        renderLock(); // the known state until the gateway confirms
        if (badMinutes) return;
        const relockAfterMinutes = locked || input.value.trim() === '' ? null : Number(input.value);
        const session = state;
        const since = lockUpdates;
        let text;
        let signedOut = false;
        try {
            const { response, body } = await window.adminRequest('/admin/locks', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ aiRuleEdits: { locked, relockAfterMinutes } }),
            });
            if (state !== session) return;
            if (response.ok && typeof body?.aiRuleEdits?.locked === 'boolean') {
                showLockAnswer(body, since);
                return;
            }
            signedOut = response.status === 401;
            if (signedOut) text = 'Not changed: your session has ended. Sign in again.';
            else if (response.status >= 400 && body?.error) text = `Not changed: ${visible(body.error)}`;
            else text = `It is not known whether the lock was changed: the answer of the gateway could not be read (HTTP ${response.status}).`;
        } catch (e) {
            text = `It is not known whether the lock was changed: ${e.message}.`;
        }
        if (state !== session) return;
        lockProblem = { text, asked: true };
        if (signedOut) window.updateLocksBadge(null);
        else window.loadLocksBadge({ keep: true });
    }

    // ------------------------------------------------------------ SSH settings
    //
    // "ssh" in tool_policy.json: one switch, commands with more than one line.
    // It shows what the file says; a failed save leaves the saved state shown.

    let settings = null; // {multiLineCommands} as saved; null: not loaded
    let settingsSeq = 0;

    /** Draw the switch; `problem`: the line under it ('' clears it, null keeps it). */
    function renderSettings(problem = null) {
        const toggle = $('ssh-settings-multiline');
        if (!toggle) return;
        toggle.checked = settings?.multiLineCommands === true;
        // Like the lock: with an invalid rules file it can still be turned off, not on.
        toggle.disabled = settings === null || (!settings.multiLineCommands && !editable());
        if (problem !== null) $('ssh-settings-error').textContent = problem;
    }

    async function loadSettings() {
        const seq = ++settingsSeq;
        try {
            const { response, body } = await window.adminRequest('/admin/ssh-settings');
            if (seq !== settingsSeq) return;
            if (response.ok && typeof body?.multiLineCommands === 'boolean') {
                settings = { multiLineCommands: body.multiLineCommands };
                renderSettings('');
                return;
            }
            settings = null;
            renderSettings(`The setting could not be read (HTTP ${response.status}).`);
        } catch (e) {
            if (seq !== settingsSeq) return;
            settings = null;
            renderSettings(`The setting could not be read: ${e.message}.`);
        }
    }

    async function changeSettings() {
        const toggle = $('ssh-settings-multiline');
        const multiLineCommands = toggle.checked;
        const seq = ++settingsSeq;
        toggle.disabled = true;
        let problem;
        try {
            const { response, body } = await window.adminRequest('/admin/ssh-settings', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ multiLineCommands }),
            });
            if (seq !== settingsSeq) return;
            if (response.ok && typeof body?.multiLineCommands === 'boolean') {
                settings = { multiLineCommands: body.multiLineCommands };
                $('ssh-settings-state').textContent = 'Saved.';
                renderSettings('');
                return;
            }
            problem = response.status === 401 ? 'Not saved: your session has ended. Sign in again.'
                : `Not saved: ${visible(body?.error ?? `HTTP ${response.status}`)}`;
        } catch (e) {
            if (seq !== settingsSeq) return;
            problem = `It is not known whether the setting was saved: ${e.message}.`;
        }
        $('ssh-settings-state').textContent = '';
        renderSettings(problem);
    }

    // ---------------------------------------------------------------- server saves

    /** What a server save did to the rules file (`sshRulesCleanup`), as one sentence; '' for nothing. */
    function cleanupText(c) {
        if (!isObject(c)) return '';
        if (c.error) return visible(c.error);
        const names = (list) => list.map(visible).join(', ');
        const parts = [];
        if (c.removedHosts?.length) parts.push(`removed the entries of ${names(c.removedHosts)}`);
        if (c.movedHosts?.length) parts.push(`moved ${c.movedHosts.map(m => `${visible(m.from)} to ${visible(m.to)}`).join(', ')}`);
        if (c.replacedHosts?.length) parts.push(`replaced the old entries of ${names(c.replacedHosts)}`);
        if (c.refusedHosts?.length) parts.push(`dropped the entries of servers renamed to ${names(c.refusedHosts)} (a name the SSH rules cannot use)`);
        return parts.length ? `SSH rules updated with this save: ${parts.join('; ')}.` : '';
    }

    function showCleanup(cleanup) {
        const line = $('ssh-rules-cleanup');
        if (line) line.textContent = cleanupText(cleanup);
    }

    // ------------------------------------------------------------------------- setup

    /** The tab was opened: show what is saved now, without touching unsaved edits. */
    async function open() {
        loadSettings();
        if (!state.saving) await load({ auto: true });
    }

    /** Events may have been missed: read the rules again if the tab is open (opening it does so anyway). */
    async function recheck() {
        if (isOpen()) await open();
    }

    /** Signed out: forget everything that was loaded or typed. */
    function reset() {
        loadSeq++;
        closePrompt?.();
        state = initialState();
        lockProblem = null;
        settingsSeq++;
        settings = null;
        renderSettings('');
        const settingsState = $('ssh-settings-state');
        if (settingsState) settingsState.textContent = '';
        window.hideLocksBadge();
        for (const id of ['ssh-rules-banners', 'ssh-rules-layers', 'ssh-rules-form', 'ssh-rules-table', 'ssh-rules-hosts', 'ssh-rules-dock']) $(id)?.replaceChildren();
        const area = $('ssh-rules-json-text');
        if (area) area.value = '';
        setBusy(false);
        status('');
        showCleanup(null);
        announce('data');
    }

    $('ssh-rules-lock-toggle')?.addEventListener('change', changeLock);
    $('ssh-settings-multiline')?.addEventListener('change', changeSettings);
    $('ssh-rules-json-save')?.addEventListener('click', saveJson);
    $('ssh-rules-json-text')?.addEventListener('input', (e) => {
        if (state.json) state.json.text = e.target.value;
        else state.json = { text: e.target.value, base: state.revision, version: state.version };
    });
    $('ssh-rules-json-revert')?.addEventListener('click', () => {
        state.json = null;
        status('');
        renderAll();
    });
    document.addEventListener('patchbay:locks', (e) => { lock = e.detail; lockUpdates++; renderLock(); });

    window.SshRules = {
        get data() { return state.data; },
        get revision() { return state.revision; },
        get layer() { return { ...state.layer }; },
        get selectable() { return editable() && !state.saving; },
        selectLayer, open, recheck, reload, reset, onRulesChanged, showCleanup, cleanupText, visible,
        CHANGE_EVENT,
    };
})();
