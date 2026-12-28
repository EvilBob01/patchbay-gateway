// The admin lock "allow AI rule edits" (GET /admin/locks, src/adminLocks.ts).
// This file owns what the page knows about it: locked, unlocked or unknown. The
// header badge (a link to the SSH rules tab) and the switch on that tab both
// show this one state, and only showLock() changes it, so they always agree.
//
// The badge reads "AI rule edits: Locked", "… Unlocked (relocks HH:MM)" (local
// time, 24 h), "… Unlocked" or "… Unknown". Neither Locked nor Unlocked is ever
// shown without the gateway saying so; after a lock request that failed, or while the live
// connection is down, the last known state stays with ", not confirmed". script.js feeds the admin SSE
// `locks_changed` event to updateLocksBadge(), and tells setLocksLive() whether that connection is up.

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * An admin request: the response and its JSON body (null when it is not JSON).
 * Gives up after REQUEST_TIMEOUT_MS, so a gateway that never answers cannot leave
 * the page waiting for good.
 */
async function adminRequest(url, options = {}) {
    const abort = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`the gateway did not answer within ${REQUEST_TIMEOUT_MS / 1000} s`));
            abort.abort();
        }, REQUEST_TIMEOUT_MS);
    });
    const answer = (async () => {
        let response;
        try {
            response = await fetch(url, { ...options, headers: { accept: 'application/json', ...options.headers }, signal: abort.signal });
        } catch (e) { throw new Error(`network error (${e.message})`); }
        return { response, body: await response.json().catch(() => null) };
    })();
    try {
        return await Promise.race([answer, timeout]);
    } finally { clearTimeout(timer); }
}

const aiLock = {
    known: null,        // what the gateway said last, {locked, text, relockAt}; null: unknown
    confirmed: true,    // false: a lock request failed since then
    live: false,        // the live connection is up, so a change from now on would show
    current: false,     // what is known was said while it was up. Only for the words, not for the switch
    signedIn: false,    // while false there is nothing to show
    updates: 0,         // how often this changed: an answer asked for before the last change is old
    session: 0,         // how often somebody signed out
    relockTimer: null,
};

/** What a GET /admin/locks body says; null when it cannot be read. */
function parseLock(data) {
    const { locked, relockAt } = data?.aiRuleEdits ?? {};
    if (typeof locked !== 'boolean') return null;
    if (locked) return { locked, text: 'Locked', relockAt: null };
    if (relockAt === null || relockAt === undefined) return { locked, text: 'Unlocked', relockAt: null };
    const at = new Date(relockAt);
    if (typeof relockAt !== 'string' || Number.isNaN(at.getTime())) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return { locked, text: `Unlocked (relocks ${pad(at.getHours())}:${pad(at.getMinutes())})`, relockAt: at.getTime() };
}

/** The only place that changes the lock state, and shows it everywhere. */
function showLock(known, { confirmed = true, signedIn = true, current = aiLock.live } = {}) {
    Object.assign(aiLock, { known, confirmed, signedIn, current });
    aiLock.updates++;
    clearTimeout(aiLock.relockTimer);
    if (known?.relockAt) {
        // The gateway relocks on the first read after the relock time. From then on
        // the unlock is not known any more: read again. Past it already (this clock is
        // ahead of the gateway's): the gateway has just said unlocked, so that stays
        // until the next answer; and not at once, or this would go round and round.
        const wait = known.relockAt - Date.now();
        aiLock.relockTimer = wait > 0
            ? setTimeout(() => { showLock(null); loadLocksBadge(); }, wait + 1000)
            : setTimeout(() => { loadLocksBadge(); }, 5000);
    }
    const text = `AI rule edits: ${known ? known.text : 'Unknown'}${known && !(confirmed && current) ? ', not confirmed' : ''}`;
    const badge = document.getElementById('ai-lock-badge');
    if (badge) {
        badge.textContent = text;
        badge.classList.toggle('unlocked', known?.locked === false);
        badge.style.display = signedIn ? '' : 'none';
    }
    // For the switch on the SSH rules tab. `locked` is null when it is unknown or not
    // confirmed: a click locks then. An answer without a live connection counts as confirmed here,
    // or a proxy that blocks that connection would keep the admin from unlocking. No detail at all when signed out.
    document.dispatchEvent(new CustomEvent('patchbay:locks', { detail: signedIn ? { locked: known && confirmed ? known.locked : null, text } : null }));
}

/** Show what the gateway said: a GET /admin/locks body, or anything unreadable for unknown. */
function updateLocksBadge(data) {
    showLock(parseLock(data));
}

/**
 * The live connection came up or broke. While it is down a change would not show, so
 * what is shown is not certain; once it is up only a new read tells what was missed.
 */
function setLocksLive(live) {
    const was = aiLock.live;
    aiLock.live = live;
    // Only the words change: the switch goes on with the last answer. It counts as a change,
    // though: an answer asked for before this may be older than the connection.
    if (live || was) showLock(aiLock.known, { confirmed: aiLock.confirmed, signedIn: aiLock.signedIn, current: false });
    if (live) loadLocksBadge();
}

/** Signed out: nothing is known, and nothing is shown. An answer still on its way is dropped. */
function hideLocksBadge() {
    aiLock.session++;
    showLock(null, { signedIn: false });
}

/**
 * Read the lock state. When that fails it is unknown, or with `keep` (after a
 * failed lock request) the last known state stays, marked as not confirmed.
 */
async function loadLocksBadge({ keep = false } = {}) {
    if (keep) showLock(aiLock.known, { confirmed: false });
    const { updates, session } = aiLock;
    let known = null;
    let status = 0;
    try {
        const { response, body } = await adminRequest('/admin/locks');
        status = response.status;
        if (response.ok) known = parseLock(body);
    } catch { /* unknown */ }
    if (session !== aiLock.session) return;
    if (updates !== aiLock.updates) {
        // Something newer is shown, so this answer may be the older one.
        if (known) await loadLocksBadge();
        return;
    }
    if (known) showLock(known);
    else if (status === 401) showLock(null, { signedIn: aiLock.signedIn }); // before the login: stays hidden
    else if (!keep) showLock(null);
}

if (typeof window !== 'undefined') {
    window.adminRequest = adminRequest;
    window.updateLocksBadge = updateLocksBadge;
    window.loadLocksBadge = loadLocksBadge;
    window.hideLocksBadge = hideLocksBadge;
    window.setLocksLive = setLocksLive;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => loadLocksBadge());
    else loadLocksBadge();
}
