// Users tab: lethal trifecta for 2026-07-28 clients (GET/POST /admin/trifecta*).
// Shows each caller's remembered axes, resets one (audited by the gateway),
// and sets the idle window, which is stored in tool_policy.json.
const AXIS_LABEL = { privateData: 'private data', untrustedContent: 'untrusted content', externalComm: 'sends data out' };

function trifectaStatus(text, color) {
    const el = document.getElementById('trifecta-status');
    if (!el) return;
    el.style.color = color || '';
    el.textContent = text;
}

/** "modern:user:alice" -> "alice"; "modern:static:static" -> "shared key". */
function trifectaCaller(key) {
    const [, kind, ...rest] = key.split(':');
    return kind === 'static' ? 'shared key' : rest.join(':');
}

async function loadTrifecta() {
    const box = document.getElementById('trifecta-states');
    if (!box) return;
    try {
        const response = await fetch('/admin/trifecta');
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        const input = document.getElementById('trifecta-idle-minutes');
        if (input && document.activeElement !== input) input.value = data.modern.idleMinutes;
        box.textContent = '';
        const mode = document.createElement('p');
        mode.textContent = `Mode for newer clients: ${data.modern.mode}.`;
        box.appendChild(mode);
        if (!data.states.length) {
            const p = document.createElement('p');
            p.textContent = 'No user has trifecta state right now.';
            box.appendChild(p);
            return;
        }
        const table = document.createElement('table');
        table.innerHTML = '<thead><tr><th>User</th><th>Recently did</th><th>Last call</th><th>Clears at</th><th></th></tr></thead>';
        const body = document.createElement('tbody');
        for (const s of data.states) {
            const tr = document.createElement('tr');
            const cells = [
                trifectaCaller(s.key),
                s.axes.map(a => `${AXIS_LABEL[a.axis] || a.axis} (via ${a.via})`).join('; ') || 'nothing yet',
                new Date(s.lastSeen).toLocaleString(),
                new Date(s.expiresAt).toLocaleString(),
            ];
            for (const c of cells) {
                const td = document.createElement('td');
                td.textContent = c;
                tr.appendChild(td);
            }
            const td = document.createElement('td');
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'cleanup-button';
            button.textContent = 'Reset';
            button.addEventListener('click', () => resetTrifecta(s.key));
            td.appendChild(button);
            tr.appendChild(td);
            body.appendChild(tr);
        }
        table.appendChild(body);
        box.appendChild(table);
    } catch (error) {
        trifectaStatus(`Error loading trifecta state: ${error.message}`, 'red');
    }
}

async function resetTrifecta(key) {
    if (!confirm(`Clear the lethal-trifecta memory of ${trifectaCaller(key)}? Their next calls start from a clean slate.`)) return;
    try {
        const response = await fetch('/admin/trifecta/reset', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
        trifectaStatus(`Reset ${trifectaCaller(key)}.`, 'green');
    } catch (error) {
        trifectaStatus(`Not reset: ${error.message}`, 'red');
    }
    await loadTrifecta();
}

async function saveTrifectaWindow() {
    const input = document.getElementById('trifecta-idle-minutes');
    const idleMinutes = Number(input?.value);
    if (!Number.isInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > 1440) {
        trifectaStatus('The window must be a whole number of minutes, 1 to 1440.', 'red');
        return;
    }
    try {
        const response = await fetch('/admin/trifecta/settings', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idleMinutes }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
        trifectaStatus(`Idle window set to ${idleMinutes} minute(s). It applies to the next call.`, 'green');
        // The window is stored in tool_policy.json: reload the policy editor so
        // its copy (and the revision it saves against) includes the change.
        if (typeof window.loadUserList === 'function') await window.loadUserList();
    } catch (error) {
        trifectaStatus(`Not saved: ${error.message}`, 'red');
    }
    await loadTrifecta();
}

document.getElementById('save-trifecta-window-button')?.addEventListener('click', saveTrifectaWindow);
document.getElementById('refresh-trifecta-button')?.addEventListener('click', loadTrifecta);
window.loadTrifecta = loadTrifecta;
