// Client onboarding: a ready-to-run Windows installer ZIP for one gateway user.
//
// Moved out of sse.ts. registerClientInstallerRoute() mounts
// GET /admin/users/:username/installer; adminApi.ts calls it at the same point
// in the admin route order as before. No module-level state.
import type { Express, RequestHandler } from 'express';
import { access } from 'fs/promises';
import path from 'path';
import archiver from 'archiver';
import { logger } from './logger.js';
import { pathDefault } from './paths.js';
import { loadUsers } from './users.js';

// Directory holding the prebuilt Windows client installer payload (portable node,
// pre-installed mcp-remote, install scripts). Built by installer-base/build-base.sh.
// Pre-rename default /opt/mcp-proxy-installer-base is still used when it exists.
const INSTALLER_BASE_DIR = pathDefault('INSTALLER_BASE_DIR', '/opt/patchbay-installer-base', '/opt/mcp-proxy-installer-base');

// Hostname (DNS name, IPv4, or a bracketed IPv6 literal) with an optional port.
// Underscores are allowed: some internal DNS names have them.
const HOST_HEADER_RE = /^(?:[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?)*\.?|\[[0-9A-Fa-f:.]+\])(?::(\d{1,5}))?$/;

/**
 * The gateway base URL (no trailing slash) to write into an installer.
 *
 * PATCHBAY_PUBLIC_URL wins when set: the address clients should use, e.g.
 * https://gateway.example.com behind a TLS proxy. Otherwise the URL is built
 * from the request as before -- the Host header (however the admin reached the
 * UI) and X-Forwarded-Proto -- but only from values that are well formed: a
 * plain host[:port] and exactly "http" or "https". Anything else is refused
 * rather than written into a file the end user runs.
 */
export function installerBaseUrl(opts: { publicUrl?: string; host?: string; forwardedProto?: string | string[]; encrypted?: boolean }):
    { ok: true; url: string } | { ok: false; error: string } {
    const configured = opts.publicUrl?.trim();
    if (configured) {
        let u: URL;
        try { u = new URL(configured); } catch { return { ok: false, error: 'PATCHBAY_PUBLIC_URL is not a valid URL.' }; }
        if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash) {
            return { ok: false, error: 'PATCHBAY_PUBLIC_URL must be a plain http:// or https:// URL (no credentials, query or fragment).' };
        }
        return { ok: true, url: `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}` };
    }

    const host = opts.host ?? '';
    const m = HOST_HEADER_RE.exec(host);
    if (!m || host.length > 261 || (m[1] !== undefined && Number(m[1]) > 65535)) {
        return { ok: false, error: 'The request Host header is missing or malformed; set PATCHBAY_PUBLIC_URL.' };
    }
    const fwd = Array.isArray(opts.forwardedProto) ? opts.forwardedProto[0] : opts.forwardedProto;
    // A proxy chain may send "https, http": the first value is the client's.
    const first = fwd?.split(',')[0].trim().toLowerCase();
    let proto = opts.encrypted ? 'https' : 'http';
    if (first) {
        if (first !== 'http' && first !== 'https') {
            return { ok: false, error: 'The X-Forwarded-Proto header is not "http" or "https"; set PATCHBAY_PUBLIC_URL.' };
        }
        proto = first;
    }
    return { ok: true, url: `${proto}://${host}` };
}

/**
 * Mount the installer download route.
 *
 * @param isAuthenticated  the admin-session guard (httpAuth.ts)
 * @param defaultServerName  MCP server name used when the request gives no ?name=
 */
export function registerClientInstallerRoute(app: Express, isAuthenticated: RequestHandler, defaultServerName: string): void {
    const GATEWAY_CLIENT_NAME = defaultServerName;

    // --- Download a ready-to-run Windows installer bundle for a user ---
    // Streams a zip = static base payload (portable node + pre-installed mcp-remote
    // + install scripts) plus a generated params.json carrying this user's token and
    // the gateway URL (PATCHBAY_PUBLIC_URL, else derived from the Host header, i.e.
    // however the admin reached this UI; see installerBaseUrl()). The end user
    // double-clicks Install.bat; nothing else is needed.
    app.get('/admin/users/:username/installer', isAuthenticated, async (req, res) => {
        const { username } = req.params;
        try {
            const users = await loadUsers();
            const user = users.find(u => u.username === username);
            if (!user) {
                return res.status(404).json({ error: `User '${username}' not found.` });
            }

            try {
                await access(INSTALLER_BASE_DIR);
                await access(path.join(INSTALLER_BASE_DIR, 'node', 'node.exe'));
                await access(path.join(INSTALLER_BASE_DIR, 'install.ps1'));
            } catch {
                return res.status(503).json({ error: `Installer base not built on this gateway (${INSTALLER_BASE_DIR}). Run installer-base/build-base.sh.` });
            }

            const base = installerBaseUrl({
                publicUrl: process.env.PATCHBAY_PUBLIC_URL,
                host: req.headers.host, // e.g. "gateway.example.internal:3663"
                forwardedProto: req.headers['x-forwarded-proto'],
                encrypted: Boolean((req.socket as { encrypted?: boolean }).encrypted),
            });
            if (!base.ok) {
                logger.warn(`Installer for '${username}' refused: ${base.error}`);
                return res.status(400).json({ error: base.error });
            }
            const serverName = (typeof req.query.name === 'string' && req.query.name.trim()) ? req.query.name.trim() : GATEWAY_CLIENT_NAME;
            const url = `${base.url}/mcp?key=${user.token}`;
            const params = JSON.stringify({ url, serverName, username }, null, 2);

            const safeUser = username.replace(/[^a-zA-Z0-9_.-]/g, '_');
            const safeServer = serverName.replace(/[^a-zA-Z0-9_.-]/g, '_');
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', `attachment; filename="${safeServer}-setup-${safeUser}.zip"`);

            const archive = archiver('zip', { zlib: { level: 9 } });
            archive.on('error', (err: Error) => {
                logger.error('Installer archive error:', err);
                try { res.destroy(); } catch { /* ignore */ }
            });
            archive.pipe(res);
            archive.directory(path.join(INSTALLER_BASE_DIR, 'node'), 'node');
            archive.directory(path.join(INSTALLER_BASE_DIR, 'mcp-remote'), 'mcp-remote');
            archive.file(path.join(INSTALLER_BASE_DIR, 'install.ps1'), { name: 'install.ps1' });
            archive.file(path.join(INSTALLER_BASE_DIR, 'Install.bat'), { name: 'Install.bat' });
            archive.file(path.join(INSTALLER_BASE_DIR, 'README.txt'), { name: 'README.txt' });
            archive.append(params, { name: 'params.json' });
            await archive.finalize();
            logger.log(`Admin '${req.session.user?.username}' downloaded installer for user '${username}'.`);
        } catch (error: any) {
            logger.error(`Error building installer for '${username}':`, error);
            if (!res.headersSent) res.status(500).json({ error: `Failed to build installer: ${error.message}` });
        }
    });
}
