// Connector catalog for the admin UI's "Browse Catalog": the curated
// (installable) allowlist, the browse-only external catalog (official MCP
// registry + npm search, cached), cached connector icons, and the connector
// requests end-users file for admin review. Helpers only; the /admin/catalog*
// and /admin/requests* routes that use them live in adminApi.ts.
//
// Moved verbatim out of sse.ts. Owns one piece of state: the external-catalog
// cache (cleared through clearExternalCatalogCache()).
import { readFile, writeFile, mkdir, stat } from 'fs/promises';
import path from 'path';
import { logger } from './logger.js';
import { configPath } from './paths.js';

const CATALOG_PATH = configPath('catalog.json');
const REQUESTS_PATH = configPath('requests.json');
// npm registry search that powers the "external" (browse-only) catalog. Everything
// it returns is npx-runnable. Query is overridable; results are cached.
const EXTERNAL_REGISTRY_QUERY = process.env.EXTERNAL_REGISTRY_QUERY || 'mcp server';
const EXTERNAL_REGISTRY_SIZE = parseInt(process.env.EXTERNAL_REGISTRY_SIZE || '50', 10);
let externalCache: { fetchedAt: number; items: any[] } | null = null;
const EXTERNAL_TTL_MS = 60 * 60 * 1000; // 1h
const REGISTRY_URL = process.env.MCP_REGISTRY_URL || 'https://registry.modelcontextprotocol.io/v0/servers';
const REGISTRY_MAX_PAGES = parseInt(process.env.MCP_REGISTRY_MAX_PAGES || '6', 10); // ~600 entries
const ICON_CACHE_DIR = configPath('icon-cache');
const ICON_TTL_MS = 7 * 24 * 60 * 60 * 1000; // refresh weekly

/** Drop the cached external catalog so the next fetch goes to the network (?refresh). */
export function clearExternalCatalogCache(): void {
    externalCache = null;
}

// Starter registry of well-known, npx-runnable MCP servers surfaced in the admin
// UI's "Browse Catalog". Editable per-gateway by dropping a config/catalog.json
// (same shape) next to the other config files; that overrides this default.
const DEFAULT_CATALOG = [
    {
        name: 'filesystem', package: '@modelcontextprotocol/server-filesystem',
        description: 'Read and write files under directories you explicitly allow.',
        args: ['/path/to/allow'], env: [], needsConfig: true, category: 'Files', repoOwner: 'modelcontextprotocol'
    },
    {
        name: 'memory', package: '@modelcontextprotocol/server-memory',
        description: 'A persistent knowledge-graph memory the model can read and update.',
        args: [], env: [], needsConfig: false, category: 'Knowledge', repoOwner: 'modelcontextprotocol'
    },
    {
        name: 'sequential-thinking', package: '@modelcontextprotocol/server-sequential-thinking',
        description: 'A structured scratchpad for step-by-step reasoning.',
        args: [], env: [], needsConfig: false, category: 'Reasoning', repoOwner: 'modelcontextprotocol'
    },
    {
        name: 'everything', package: '@modelcontextprotocol/server-everything',
        description: 'Reference server that exercises every MCP feature — handy for testing the gateway.',
        args: [], env: [], needsConfig: false, category: 'Testing', repoOwner: 'modelcontextprotocol'
    }
];

// Curated allowlist (config/catalog.json, else the built-in default). These are the
// only connectors that can actually be installed — the governance gate.
export async function loadCurated(): Promise<any[]> {
    try {
        const raw = await readFile(CATALOG_PATH, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
    } catch { /* fall through to default */ }
    return DEFAULT_CATALOG;
}
export async function saveCurated(items: any[]): Promise<void> {
    await writeFile(CATALOG_PATH, JSON.stringify(items, null, 2), 'utf-8');
}
export async function addToCurated(entry: any): Promise<{ added: boolean; catalog: any[] }> {
    const curated = await loadCurated();
    const key = (entry.package || entry.name || '').toLowerCase();
    if (curated.some(c => (c.package || c.name || '').toLowerCase() === key)) {
        return { added: false, catalog: curated };
    }
    const clean: any = {
        name: entry.name || (entry.package || '').split('/').pop(),
        package: entry.package || '',
        description: entry.description || '',
        args: Array.isArray(entry.args) ? entry.args : [],
        env: Array.isArray(entry.env) ? entry.env : [],
        needsConfig: !!entry.needsConfig,
        category: entry.category || 'External'
    };
    if (entry.repoOwner) clean.repoOwner = entry.repoOwner;
    if (entry.installType) clean.installType = entry.installType;
    if (entry.url) clean.url = entry.url;
    const next = [...curated, clean];
    await saveCurated(next);
    return { added: true, catalog: next };
}

// Extract a GitHub owner from a repository URL (for the cached-avatar icon).
function ghOwnerFromRepo(url?: string): string | undefined {
    if (!url) return undefined;
    const m = url.match(/github\.com[/:]([^/]+)/i);
    if (!m) return undefined;
    const owner = m[1].replace(/[^A-Za-z0-9-]/g, '');
    return owner || undefined;
}
async function fetchJson(url: string, ms = 8000): Promise<any> {
    const doFetch: any = (globalThis as any).fetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
        const resp = await doFetch(url, { signal: ctrl.signal });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return await resp.json();
    } finally { clearTimeout(timer); }
}

// Official MCP registry — installable entries (npm packages + remote URLs), paged.
async function fetchRegistry(): Promise<any[]> {
    const out: any[] = [];
    let cursor = '';
    for (let i = 0; i < REGISTRY_MAX_PAGES; i++) {
        const url = `${REGISTRY_URL}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        let data: any;
        try { data = await fetchJson(url); } catch { break; }
        for (const e of (data.servers || [])) {
            const s = e.server || {};
            const npmPkg = (s.packages || []).find((p: any) => p.registryType === 'npm');
            const remote = (s.remotes || [])[0];
            const repoOwner = ghOwnerFromRepo((s.repository || {}).url);
            const shortName = (s.name || '').split('/').pop();
            const base = { name: shortName, description: s.description || s.title || '', source: 'registry', repoOwner };
            if (npmPkg) out.push({ ...base, package: npmPkg.identifier, installType: 'npm' });
            else if (remote && remote.url) out.push({ ...base, package: '', url: remote.url, installType: remote.type === 'sse' ? 'sse' : 'http' });
            // pypi / oci skipped: not installable via this gateway's wizard
        }
        cursor = (data.metadata || {}).nextCursor || '';
        if (!cursor) break;
    }
    return out;
}

// npm registry search — broadens coverage beyond the official registry.
async function fetchNpmSearch(): Promise<any[]> {
    try {
        const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(EXTERNAL_REGISTRY_QUERY)}&size=${EXTERNAL_REGISTRY_SIZE}`;
        const data = await fetchJson(url);
        return (data.objects || []).map((o: any) => {
            const p = o.package || {};
            return {
                name: (p.name || '').split('/').pop(),
                package: p.name,
                description: p.description || '',
                source: 'npm',
                installType: 'npm',
                repoOwner: ghOwnerFromRepo(p.links && p.links.repository),
            };
        }).filter((x: any) => x.package);
    } catch { return []; }
}

// Blended, browse-only external catalog: official registry + npm search, deduped.
// Cached; empty on total failure so browsing still works from the curated list.
export async function fetchExternalCatalog(): Promise<any[]> {
    if (externalCache && (Date.now() - externalCache.fetchedAt) < EXTERNAL_TTL_MS) {
        return externalCache.items;
    }
    const [reg, npm] = await Promise.all([fetchRegistry(), fetchNpmSearch()]);
    const seen = new Set<string>();
    const items: any[] = [];
    for (const e of [...reg, ...npm]) {
        const key = (e.package || e.url || e.name || '').toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        items.push(e);
    }
    logger.log(`External catalog: ${reg.length} registry + ${npm.length} npm → ${items.length} unique.`);
    externalCache = { fetchedAt: Date.now(), items };
    return items;
}

// Cached, SSRF-safe connector icon: GitHub owner avatar only (fixed trusted host),
// stored on disk and served same-origin so the browser never calls out.
export async function getIconBuffer(owner: string): Promise<Buffer | null> {
    const safe = owner.replace(/[^A-Za-z0-9-]/g, '');
    if (!safe) return null;
    const file = path.join(ICON_CACHE_DIR, safe + '.png');
    try {
        const st = await stat(file);
        if ((Date.now() - st.mtimeMs) < ICON_TTL_MS) return await readFile(file);
    } catch { /* not cached / stale */ }
    try {
        const doFetch: any = (globalThis as any).fetch;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        let resp: any;
        try { resp = await doFetch(`https://github.com/${safe}.png?size=80`, { signal: ctrl.signal, redirect: 'follow' }); }
        finally { clearTimeout(timer); }
        if (!resp.ok) return null;
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length > 500 * 1024) return null;
        await mkdir(ICON_CACHE_DIR, { recursive: true });
        await writeFile(file, buf);
        return buf;
    } catch { return null; }
}

// Connector requests filed by end-users (via the meta-tools backend) for admin review.
export async function loadRequests(): Promise<any[]> {
    try {
        const raw = await readFile(REQUESTS_PATH, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
    } catch { /* none yet */ }
    return [];
}
export async function saveRequests(items: any[]): Promise<void> {
    await writeFile(REQUESTS_PATH, JSON.stringify(items, null, 2), 'utf-8');
}
