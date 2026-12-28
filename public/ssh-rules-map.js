// The switch for the 3D map on the SSH rules tab. Off by default, remembered per
// browser. While it is off, nothing of the map or Three.js is requested: the module
// (ssh-rules-3d.js) is loaded the first time it is switched on.
//
// The map shows what ssh-rules.js has loaded (window.SshRules.data) and follows its
// `patchbay:ssh-rules` events; it asks the gateway for nothing itself. Whatever goes
// wrong here switches the map off and leaves the editor alone.
(function () {
    const KEY = 'patchbay.sshRules3d';
    const toggle = document.getElementById('ssh-rules-3d-toggle');
    const view = document.getElementById('ssh-rules-3d-view');
    const note = document.getElementById('ssh-rules-3d-note');
    if (!toggle || !view || !note) return;

    const EDITOR = 'the 2D editor above has everything';
    const LOADING = 'Loading the 3D map…';
    const OFF = 'It cannot be opened now: the rules are being saved, or could not be loaded. See the messages of the editor.';
    let map = null;
    let loading = null; // the module's promise; it is loaded once, and again only after a failure
    let loaded = false;

    // A browser may refuse localStorage; the switch then works until the page is closed.
    function remembered() {
        try { return window.localStorage.getItem(KEY) === '1'; } catch { return false; }
    }
    function remember(on) {
        try {
            if (on) window.localStorage.setItem(KEY, '1');
            else window.localStorage.removeItem(KEY);
        } catch { /* not remembered */ }
    }

    function unmount() {
        const old = map;
        map = null;
        try { old?.dispose(); } catch (e) { console.error('SSH rules map: closing it failed', e); }
        view.replaceChildren();
        view.hidden = true;
    }

    /** The map cannot go on: say why, and switch it off. */
    function fail(text) {
        unmount();
        toggle.checked = false;
        remember(false);
        note.textContent = text;
    }
    const noWebGL = () => fail(`3D view needs WebGL; ${EDITOR}`);
    function stopped(error) {
        console.error('SSH rules map: stopped', error);
        fail(`The 3D view stopped (${error?.message ?? error}); ${EDITOR}`);
    }

    /** Take back a note of ours, not a later one. */
    function clearNote(text) {
        if (note.textContent === text) note.textContent = '';
    }

    const wanted = () => toggle.checked && window.SshRules.data !== null;

    /** Bring the view in line with the switch and the loaded rules. */
    async function sync() {
        if (window.SshRules.selectable) clearNote(OFF);
        if (!wanted()) { clearNote(LOADING); unmount(); return; }
        if (map) {
            try { map.update(window.SshRules.data); } catch (e) { stopped(e); }
            return;
        }
        if (typeof window.WebGLRenderingContext === 'undefined') { noWebGL(); return; }
        loading ??= import('./ssh-rules-3d.js');
        if (!loaded) note.textContent = LOADING;
        const mine = loading;
        let module;
        try {
            module = await mine;
            loaded = true;
        } catch (e) {
            if (loading === mine) loading = null;
            console.error('SSH rules map: loading failed', e);
            if (toggle.checked) fail(`The 3D view could not be loaded; ${EDITOR}`);
            return;
        }
        clearNote(LOADING);
        if (!wanted() || map) return; // switched off, signed out or mounted meanwhile
        view.hidden = false; // it needs its size
        try {
            map = module.mount3d(view, window.SshRules.data, { onPick, onError: stopped });
        } catch (e) {
            if (e?.code === 'NO_WEBGL') noWebGL();
            else stopped(e);
        }
    }

    /** A click in the map: the same as the button of that layer, and off when that is. */
    function onPick(kind, name) {
        if (!window.SshRules.selectable) { note.textContent = OFF; return; }
        clearNote(OFF);
        if (window.SshRules.selectLayer(kind === 'defaults' ? 'default' : kind, name)) {
            document.getElementById('ssh-rules-layers')?.scrollIntoView?.({ block: 'start' });
        }
    }

    /** Admin SSE `ssh_rule_blocked` ({host, ruleId, source}). */
    function onRuleBlocked(event) {
        if (!map || typeof event?.host !== 'string') return;
        try { map.flash(event.host); } catch (e) { stopped(e); }
    }

    toggle.checked = remembered();
    view.hidden = true;
    toggle.addEventListener('change', () => {
        note.textContent = '';
        remember(toggle.checked);
        sync();
    });
    document.addEventListener(window.SshRules.CHANGE_EVENT, (e) => {
        if (e.detail.reason === 'data') sync();
        else if (window.SshRules.selectable) clearNote(OFF);
    });
    window.SshRulesMap = { onRuleBlocked };
    sync();
})();
