// The 3D map of the SSH rules: the default list in the middle, the groups on a ring
// around it, each group's hosts on a ring around the group. ssh-rules-map.js loads
// this file when the map is switched on, and gives it the body of
// GET /admin/ssh-rules.
//
// It draws only when something changed: no permanent loop, nothing while the page or
// the tab is hidden. Names come from files; they go in as text, with invisible
// characters written out.
import * as THREE from './vendor/three/three.module.js';

const GROUP_RING = 6;
const HOST_RING = 2.5;
const UNGROUPED_RING = 3.5;
const FLASH_MS = 1200;
const STEADY_MS = 4000; // with prefers-reduced-motion
const SAY_MS = 5000;    // at most one spoken refusal in this time
const GLOW = 1.6;
const NEAR_PX = 14;     // a click this close to a node counts
const FOV = 45;

const own = (obj, key) => (key !== null && obj && Object.hasOwn(obj, key) ? obj[key] : undefined);

/** How many rules of `effective` differ from the default list; null while the rules are unknown. */
function countDiffering(effective, defaults) {
    if (!effective || !defaults) return null;
    const base = new Map(defaults.rules.map(r => [r.id, r.enabled]));
    // A rule the default list doesn't have counts when it is on.
    return effective.rules.filter(r => r.enabled !== (base.get(r.id) ?? false)).length;
}

export function colorOf(differ) {
    if (!differ) return '#8a8f98';
    return differ < 3 ? '#e0a030' : '#d0503a';
}

/** A radius for `count` nodes on a ring that keeps neighbours apart. */
const fitSize = (base, ring, count) => (count < 2 ? base : Math.min(base, 0.4 * 2 * ring * Math.sin(Math.PI / count)));

/**
 * Where everything goes: [{kind, name, parent, position, size, differ, enforced}], the
 * default list first. `enforced` is false for a host without the bundled ssh-mcp: the
 * gateway works out its rules too, but nothing there applies them, so `differ` is null.
 */
export function layout(model) {
    const root = { kind: 'defaults', name: null, parent: null, position: [0, 0, 0], size: 0.8, differ: model.defaults ? 0 : null, enforced: true };
    const nodes = [root];
    const groups = new Map();
    const names = Object.keys(model.groups ?? {});
    const groupSize = fitSize(0.5, GROUP_RING, names.length);
    names.forEach((name, i) => {
        const angle = 0.4 + 2 * Math.PI * i / names.length;
        const node = {
            kind: 'group', name, parent: root, size: groupSize,
            position: [GROUP_RING * Math.cos(angle), 0, GROUP_RING * Math.sin(angle)],
            differ: countDiffering(own(model.groups, name), model.defaults), enforced: true,
        };
        nodes.push(node);
        groups.set(name, { node, angle, hosts: [] });
    });
    const ungrouped = [];
    for (const host of model.hosts) (groups.get(host.group)?.hosts ?? ungrouped).push(host);
    const add = (host, parent, size, position) => nodes.push({
        kind: 'host', name: host.name, parent, position, size, enforced: host.bundled === true,
        differ: host.bundled === true ? countDiffering(host.effective, model.defaults) : null,
    });
    ungrouped.forEach((host, i) => {
        const angle = 2 * Math.PI * i / ungrouped.length;
        add(host, root, fitSize(0.32, UNGROUPED_RING, ungrouped.length), [UNGROUPED_RING * Math.cos(angle), 0, UNGROUPED_RING * Math.sin(angle)]);
    });
    // The ring of a group stands upright, turned 45 degrees from the line to the middle.
    // That way no two rings meet, however many groups there are, nor the inner ring.
    for (const { node, angle, hosts } of groups.values()) {
        const size = Math.min(fitSize(0.32, HOST_RING, hosts.length), groupSize);
        const [x, , z] = node.position;
        hosts.forEach((host, i) => {
            const turn = Math.PI / 2 + 2 * Math.PI * i / hosts.length;
            const out = HOST_RING * Math.cos(turn);
            add(host, node, size, [x + out * Math.cos(angle + Math.PI / 4), HOST_RING * Math.sin(turn), z + out * Math.sin(angle + Math.PI / 4)]);
        });
    }
    // In the order of the lists on the page.
    const order = new Map(model.hosts.map((h, i) => [h.name, i]));
    return [root, ...nodes.filter(n => n.kind === 'group'), ...nodes.filter(n => n.kind === 'host').sort((a, b) => order.get(a.name) - order.get(b.name))];
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The map in words, for those who cannot see it. */
function describe(nodes, title, hostsUnread) {
    const count = (kind) => nodes.filter(n => n.kind === kind).length;
    const start = `3D map of the SSH rules: ${plural(count('group'), 'group')} and ${plural(count('host'), 'host')}.`;
    const end = 'Everything in it can be read and changed in the editor above.';
    if (nodes[0].differ === null) return `${start} The rules cannot be shown while the rules file is invalid. ${end}`;
    const list = (some, text) => [...some.slice(0, 40).map(text), ...(some.length > 40 ? [`and ${some.length - 40} more`] : [])].join('; ');
    const differing = nodes.filter(n => n.differ);
    const unknown = nodes.filter(n => n.enforced && n.differ === null);
    const loose = nodes.filter(n => !n.enforced);
    const parts = [
        hostsUnread && 'The hosts could not be listed.',
        differing.length && `Different from the default list: ${list(differing, n => `${title(n)}: ${plural(n.differ, 'rule')} differ${n.differ === 1 ? 's' : ''}`)}.`,
        unknown.length && `Rules unknown: ${list(unknown, title)}.`,
        loose.length && `Rules not enforced, because the host does not run the bundled ssh-mcp: ${list(loose, n => title(n).replace(/^host /, ''))}.`,
    ].filter(Boolean);
    return `${start} ${parts.length ? parts.join(' ') : 'All follow the default list.'} ${end}`;
}

function webglRenderer(canvas) {
    const context = canvas.getContext('webgl2', { alpha: true, antialias: true });
    if (!context) throw Object.assign(new Error('no WebGL context'), { code: 'NO_WEBGL' });
    try {
        return new THREE.WebGLRenderer({ canvas, context, alpha: true, antialias: true });
    } catch (e) {
        context.getExtension('WEBGL_lose_context')?.loseContext(); // browsers allow only a few
        throw e;
    }
}

/**
 * Show the map in `container`. onPick(kind, name): a node was clicked. onError(error):
 * the map cannot go on; the caller disposes it. Throws an error with code NO_WEBGL when
 * the browser gives no WebGL context.
 */
export function mount3d(container, model, { onPick, onError, createRenderer = webglRenderer } = {}) {
    const doc = container.ownerDocument;
    const win = doc.defaultView;
    const visible = win.SshRules.visible;
    const title = (n) => (n.kind === 'defaults' ? 'Default list' : `${n.kind} ${visible(n.name)}`);
    const make = (tag, className) => Object.assign(doc.createElement(tag), { className });

    const canvas = make('canvas', 'ssh-rules-3d-canvas');
    canvas.setAttribute('role', 'img');
    const renderer = createRenderer(canvas); // throws before anything is in the page
    renderer.setPixelRatio(Math.min(win.devicePixelRatio || 1, 2));
    const labelBox = make('div', 'ssh-rules-3d-labels');
    labelBox.setAttribute('aria-hidden', 'true'); // the canvas says it in words
    const tip = make('p', 'ssh-rules-3d-tip');
    tip.setAttribute('aria-hidden', 'true');
    const controls = make('div', 'ssh-rules-3d-controls');
    const spoken = make('p', 'ssh-rules-3d-spoken'); // refusals, for a screen reader
    spoken.setAttribute('role', 'status');
    container.append(canvas, labelBox, tip, controls, spoken);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 500);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x777788, 2.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(5, 10, 7);
    scene.add(sun);
    // The kind of a node shows in its shape as well.
    const shapes = {
        defaults: new THREE.IcosahedronGeometry(1, 0),
        group: new THREE.BoxGeometry(1.5, 1.5, 1.5),
        host: new THREE.SphereGeometry(1, 20, 14),
    };

    let nodes = [];
    let items = [];       // {node, mesh, label, name, suffix, text, width}
    let lines = null;
    let disposed = false;
    let frame = null;     // the animation frame asked for
    let width = 0;
    let height = 0;
    let hover = null;
    let refusals = 0;
    const unsaid = new Set(); // hosts refused since the last spoken line
    let sayTimer = null;
    let extent = GROUP_RING;
    const start = { azimuth: 2.55, elevation: 0.55, zoom: 1 }; // few groups: no ring is seen from its edge
    const view = { ...start };
    const flashes = new Map(); // host -> {since} or {timer} (steady)

    // -------------------------------------------------------------------- content

    function clear() {
        for (const item of items) { scene.remove(item.mesh); item.mesh.material.dispose(); }
        if (lines) { scene.remove(lines); lines.geometry.dispose(); lines.material.dispose(); lines = null; }
        labelBox.replaceChildren();
        items = [];
        hover = null;
    }

    function build(data) {
        clear();
        nodes = layout(data);
        extent = Math.max(...nodes.map(n => Math.hypot(...n.position))) + 1.2;
        items = nodes.map((node) => {
            if (!node.enforced) shapes.loose ??= new THREE.OctahedronGeometry(1.4, 0); // hollow, few edges: no rule holds there
            const mesh = new THREE.Mesh(shapes[node.enforced ? node.kind : 'loose'], new THREE.MeshStandardMaterial({
                color: colorOf(node.differ), emissive: 0xff5a3c, emissiveIntensity: 0, roughness: 0.55, flatShading: node.kind === 'defaults',
                wireframe: !node.enforced,
            }));
            mesh.position.set(...node.position);
            mesh.scale.setScalar(node.size);
            scene.add(mesh);
            const label = make('span', `ssh-rules-3d-label ${node.kind}`);
            const name = make('span', 'ssh-rules-3d-name');
            const suffix = make('span', 'ssh-rules-3d-suffix');
            name.textContent = node.kind === 'defaults' ? 'Default list' : visible(node.name);
            label.append(name, suffix);
            labelBox.append(label);
            return { node, mesh, label, name, suffix, text: null, width: 0 };
        });
        const points = nodes.filter(n => n.parent).flatMap(n => [...n.position, ...n.parent.position]);
        if (points.length) {
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
            lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0x8a8f98, transparent: true, opacity: 0.55 }));
            scene.add(lines);
        }
        canvas.setAttribute('aria-label', describe(nodes, title, !!data.configError));
        for (const host of unsaid) if (!nodes.some(n => n.kind === 'host' && n.name === host)) unsaid.delete(host);
        for (const host of [...flashes.keys()]) if (!nodes.some(n => n.kind === 'host' && n.name === host)) endFlash(host);
    }

    const isBlocked = (n) => n.kind === 'host' && flashes.has(n.name);
    const differText = (n) => (!n.enforced ? 'rules not enforced' : n.differ === null ? 'rules unknown' : n.differ ? `${n.differ} differ${n.differ === 1 ? 's' : ''}` : '');

    /** What stands after the name. It is never cut off: a long name is. */
    const suffixText = (node) => [differText(node), isBlocked(node) && 'blocked'].filter(Boolean).map(t => ` · ${t}`).join('');

    function tipText({ node }) {
        if (node.kind === 'defaults') return 'Default list: applies to every host that does not override it';
        const where = node.kind === 'host' && node.parent.kind === 'group' ? ` (${title(node.parent)})` : '';
        const what = !node.enforced ? 'rules not enforced, it does not run the bundled ssh-mcp'
            : node.differ === null ? 'rules unknown'
            : node.differ ? `${plural(node.differ, 'rule')} differ${node.differ === 1 ? 's' : ''} from the default list` : 'follows the default list';
        const text = `${title(node)}${where}: ${what}${isBlocked(node) ? '. A command was just refused' : ''}`;
        return text[0].toUpperCase() + text.slice(1);
    }

    // -------------------------------------------------------------------- drawing

    const shown = () => !doc.hidden && container.clientWidth > 0 && container.clientHeight > 0;

    /** Ask for one picture. While nothing can be seen, the next event that shows it asks again. */
    function request() {
        if (disposed || frame !== null || !shown()) return;
        frame = win.requestAnimationFrame(draw);
    }

    function draw() {
        frame = null;
        if (disposed || !shown()) return;
        try {
            const moving = glow();
            resize();
            placeCamera();
            scene.updateMatrixWorld();
            renderer.render(scene, camera);
            placeLabels();
            showTip();
            if (moving) request();
        } catch (e) {
            onError?.(e);
        }
    }

    /** Set the light of blocked hosts; true while one still fades. */
    function glow() {
        const now = win.performance.now();
        for (const [host, flash] of [...flashes]) if ('since' in flash && now - flash.since >= FLASH_MS) flashes.delete(host);
        let moving = false;
        for (const { node, mesh } of items) {
            const flash = node.kind === 'host' ? flashes.get(node.name) : undefined;
            const fading = !!flash && 'since' in flash;
            mesh.material.emissiveIntensity = !flash ? 0 : fading ? GLOW * (1 - Math.max(0, now - flash.since) / FLASH_MS) : GLOW;
            moving ||= fading;
        }
        return moving;
    }

    function resize() {
        const w = container.clientWidth;
        const h = container.clientHeight;
        if (w === width && h === height) return;
        width = w;
        height = h;
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
    }

    function placeCamera() {
        const half = Math.tan(FOV * Math.PI / 360);
        const distance = Math.max(extent / (half * camera.aspect), extent * 0.92 / half) * view.zoom;
        const flat = Math.cos(view.elevation) * distance;
        camera.position.set(flat * Math.cos(view.azimuth), Math.sin(view.elevation) * distance, flat * Math.sin(view.azimuth));
        camera.lookAt(0, 0, 0);
        camera.updateMatrixWorld();
    }

    const point = new THREE.Vector3();
    /** A node on the screen: {x, y, r} in pixels and its depth; null behind the camera. */
    function onScreen({ node }) {
        point.set(...node.position);
        const depth = point.distanceTo(camera.position);
        point.project(camera);
        if (point.z > 1) return null;
        const r = node.size * height / (2 * Math.tan(FOV * Math.PI / 360) * depth);
        return { x: (point.x + 1) / 2 * width, y: (1 - point.y) / 2 * height, r, depth };
    }

    /** Labels under their nodes. Where two would overlap, the more important one stays. */
    function placeLabels() {
        const rank = (item) => (item === hover ? 0 : isBlocked(item.node) ? 1 : !item.node.enforced ? 2 : item.node.kind === 'defaults' ? 3 : item.node.kind === 'group' ? 4 : 5);
        const placed = [];
        const list = items.map(item => ({ item, at: onScreen(item), rank: rank(item) }));
        list.sort((a, b) => a.rank - b.rank || (a.at?.depth ?? Infinity) - (b.at?.depth ?? Infinity));
        for (const { item, at } of list) {
            const text = suffixText(item.node);
            if (text !== item.text) {
                item.text = text;
                item.suffix.textContent = text;
                item.width = 14 + Math.min(130, item.name.textContent.length * 7) + text.length * 6.5; // near enough, without measuring each one
            }
            item.label.classList.toggle('blocked', isBlocked(item.node));
            let hide = !at;
            if (at) {
                // Kept inside the view, as far as it fits.
                const x = Math.max(item.width / 2, Math.min(width - item.width / 2, at.x));
                const box = { left: x - item.width / 2, right: x + item.width / 2, top: at.y + at.r + 2, bottom: at.y + at.r + 22 };
                hide = placed.some(p => p.left < box.right && box.left < p.right && p.top < box.bottom && box.top < p.bottom);
                if (!hide) {
                    placed.push(box);
                    item.label.style.transform = `translate(${Math.round(x)}px, ${Math.round(box.top)}px) translateX(-50%)`;
                }
            }
            item.label.style.visibility = hide ? 'hidden' : 'visible';
        }
    }

    // --------------------------------------------------------------------- blocked

    function endFlash(host) {
        const flash = flashes.get(host);
        if (flash && 'timer' in flash) win.clearTimeout(flash.timer);
        flashes.delete(host);
    }

    function flash(host) {
        if (disposed || !nodes.some(n => n.kind === 'host' && n.name === host)) return;
        endFlash(host);
        if (win.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            flashes.set(host, { timer: win.setTimeout(() => { flashes.delete(host); request(); }, STEADY_MS) });
        } else {
            flashes.set(host, { since: win.performance.now() });
        }
        refusals++;
        unsaid.add(host);
        if (sayTimer === null) say();
        request();
    }

    // --------------------------------------------------------------------- pointer

    const ray = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let press = null; // {id, x, y, lastX, lastY, moved}

    function itemAt(event) {
        const box = canvas.getBoundingClientRect();
        const x = event.clientX - box.left;
        const y = event.clientY - box.top;
        pointer.set(x / box.width * 2 - 1, 1 - y / box.height * 2);
        ray.setFromCamera(pointer, camera);
        const hit = ray.intersectObjects(items.map(i => i.mesh), false)[0];
        if (hit) return items.find(i => i.mesh === hit.object);
        // Small nodes are hard to hit: take the nearest one close by.
        let best = null;
        let bestDistance = NEAR_PX;
        for (const item of items) {
            const at = onScreen(item);
            const distance = at ? Math.hypot(at.x - x, at.y - y) : Infinity;
            if (distance < bestDistance) { best = item; bestDistance = distance; }
        }
        return best;
    }

    function showTip() {
        const text = hover ? tipText(hover) : '';
        if (tip.textContent !== text) tip.textContent = text;
    }

    function setHover(item) {
        if (item === hover) return;
        hover = item;
        showTip();
        canvas.style.cursor = item ? 'pointer' : '';
        request();
    }

    const zoom = (factor) => { view.zoom = Math.min(2.5, Math.max(0.2, view.zoom * factor)); request(); };

    const listeners = [];
    const on = (target, type, fn, options) => { target.addEventListener(type, fn, options); listeners.push([target, type, fn, options]); };

    on(canvas, 'pointerdown', (e) => {
        if (e.button !== 0 || press) return;
        press = { id: e.pointerId, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false };
        try { canvas.setPointerCapture?.(e.pointerId); } catch { /* the pointer is gone already */ }
    });
    on(canvas, 'pointermove', (e) => {
        if (!press) { setHover(itemAt(e)); return; }
        if (e.pointerId !== press.id) return;
        if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 5) press.moved = true;
        if (!press.moved) return;
        view.azimuth += (e.clientX - press.lastX) * 0.008;
        view.elevation = Math.min(1.5, Math.max(-1.5, view.elevation + (e.clientY - press.lastY) * 0.008));
        press.lastX = e.clientX;
        press.lastY = e.clientY;
        request();
    });
    on(canvas, 'pointerup', (e) => {
        if (!press || e.pointerId !== press.id) return;
        const click = !press.moved;
        press = null;
        const item = click ? itemAt(e) : null;
        if (item) onPick?.(item.node.kind, item.node.name);
    });
    on(canvas, 'pointercancel', () => { press = null; });
    on(canvas, 'pointerleave', () => { if (!press) setHover(null); });
    // The plain wheel goes on scrolling the page; with Ctrl, or a pinch, it zooms.
    on(canvas, 'wheel', (e) => { if (e.ctrlKey) { e.preventDefault(); zoom(Math.exp(e.deltaY * 0.002)); } }, { passive: false });
    on(canvas, 'webglcontextlost', (e) => { e.preventDefault(); onError?.(new Error('the browser ended its WebGL context')); });
    on(doc, 'visibilitychange', request);
    for (const [text, name, act] of [['+', 'Zoom in', () => zoom(0.8)], ['−', 'Zoom out', () => zoom(1.25)], ['Reset', 'Reset the view', () => { Object.assign(view, start); request(); }]]) {
        const button = Object.assign(make('button', 'config-button'), { type: 'button', textContent: text, title: name });
        button.setAttribute('aria-label', name);
        on(button, 'click', act);
        controls.append(button);
    }
    const observer = win.ResizeObserver ? new win.ResizeObserver(request) : null;

    // ------------------------------------------------------------------- lifecycle

    function update(data) {
        if (disposed) return;
        const kept = hover?.node;
        build(data);
        hover = kept ? items.find(i => i.node.kind === kept.kind && i.node.name === kept.name) ?? null : null;
        showTip();
        request();
    }

    /** Say which hosts refused something; what comes in the next SAY_MS is said together. Then empty the line. */
    function say() {
        sayTimer = null;
        const hosts = [...unsaid].map(visible);
        unsaid.clear();
        if (!hosts.length) { spoken.textContent = ''; return; }
        const names = hosts.slice(0, 5).join(', ') + (hosts.length > 5 ? ` and ${hosts.length - 5} more` : '');
        spoken.textContent = `${hosts.length === 1 ? `Host ${names}: a command was` : `Hosts ${names}: commands were`} refused (${refusals} refused since the map was opened).`;
        sayTimer = win.setTimeout(say, SAY_MS);
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        if (sayTimer !== null) win.clearTimeout(sayTimer);
        if (frame !== null) win.cancelAnimationFrame(frame);
        frame = null;
        observer?.disconnect();
        for (const [target, type, fn, options] of listeners) target.removeEventListener(type, fn, options);
        for (const host of [...flashes.keys()]) endFlash(host);
        clear();
        for (const shape of Object.values(shapes)) shape.dispose();
        renderer.dispose();
        renderer.forceContextLoss(); // give the context back now, not when the canvas is collected
        for (const node of [canvas, labelBox, tip, controls, spoken]) node.remove();
    }

    try {
        build(model);
        observer?.observe(container);
        request();
    } catch (e) {
        dispose();
        throw e;
    }
    return { update, flash, dispose };
}
