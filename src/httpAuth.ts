// HTTP authentication for the gateway: MCP API keys and bearer tokens, the
// identity behind an authenticated MCP request, and the admin UI's login and
// session cookie.
//
// Moved verbatim out of sse.ts; the callers keep the same registration order
// (see sse.ts and adminApi.ts). State owned here: the live allowedKeys /
// allowedTokens sets (static env values plus per-user tokens) and the admin
// login throttle.
import type { Express, Request, Response, NextFunction } from 'express';
import session from 'express-session';
import { readFile, writeFile, access, mkdir } from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { resolveIdentity, ANONYMOUS_IDENTITY, type CallerIdentity } from './identity.js';
import { loadUsers } from './users.js';
import { logger } from './logger.js';
import { configPath } from './paths.js';

declare module 'express-session' {
  interface SessionData {
    user?: { username: string };
  }
}

const SECRET_FILE_PATH = configPath('.session_secret');

// ---------------------------------------------------------------------------
// MCP endpoint credentials (/sse, /mcp, /message)
// ---------------------------------------------------------------------------

const allowedKeysRaw = process.env.ALLOWED_KEYS || "";
const allowedKeys = new Set(allowedKeysRaw.split(',').map(k => k.trim()).filter(k => k.length > 0));

const allowedTokensRaw = process.env.ALLOWED_TOKENS || ""; // Renamed
const allowedTokens = new Set(allowedTokensRaw.split(',').map(t => t.trim()).filter(t => t.length > 0));

// Whether the MCP endpoints demand a credential. It switches on the moment any
// credential exists -- at startup (loadApiCredentials) or when an admin creates
// the first user at runtime (addUserToken) -- and never switches off while the
// process runs: revoking the last user leaves the endpoints closed (everything
// is refused) rather than silently reopening them to anonymous callers. A
// gateway that starts with no credential at all is open, as documented in
// docs/configuration.md ("MCP client authentication").
let authEnabled = false;

const authEnabledListeners: Array<() => void> = [];

/**
 * Run `listener` when authentication switches on at runtime (the first
 * credential on a gateway that started with none). sse.ts uses it to drop the
 * MCP sessions opened anonymously before that moment.
 */
export function onAuthEnabled(listener: () => void): void {
    authEnabledListeners.push(listener);
}

function enableAuthIfCredentialed(): void {
    if (authEnabled || (allowedKeys.size === 0 && allowedTokens.size === 0)) return;
    authEnabled = true;
    for (const listener of authEnabledListeners) {
        try { listener(); } catch (e: any) { logger.error(`Error in auth-enabled listener: ${e?.message || e}`); }
    }
}

// Per-user tokens created via the admin UI (config/users.json) are layered on top
// of the static ALLOWED_TOKENS/ALLOWED_KEYS env vars, into the same live Sets that
// the /sse and /mcp auth checks read from -- so adding/revoking a user takes effect
// immediately, no restart required.
export async function loadApiCredentials(): Promise<void> {
    const existingUsers = await loadUsers();
    for (const user of existingUsers) {
        allowedTokens.add(user.token);
        allowedKeys.add(user.token);
    }

    enableAuthIfCredentialed();
    logger.log(`MCP Endpoint Authentication: ${authEnabled ? `Enabled. ${allowedKeys.size} key(s) and ${allowedTokens.size} token(s) configured (including ${existingUsers.length} per-user token(s)).` : 'Disabled.'}`);
}

/** Whether MCP endpoint authentication is on (on once any credential has existed). */
export function isAuthEnabled(): boolean {
    return authEnabled;
}

/** Whether any API key is configured (for the startup log's example URLs). */
export function hasAllowedKeys(): boolean {
    return allowedKeys.size > 0;
}

/** Register a per-user token created in the admin UI; it works as Bearer token and as API key. */
export function addUserToken(token: string): void {
    allowedTokens.add(token);
    allowedKeys.add(token);
    if (!authEnabled) {
        logger.log('MCP Endpoint Authentication: Enabled (first credential created at runtime). Unauthenticated /sse and /mcp calls are now refused, and anonymous sessions are closed.');
        enableAuthIfCredentialed();
    }
}

/** Revoke a per-user token deleted in the admin UI. */
export function revokeUserToken(token: string): void {
    allowedTokens.delete(token);
    allowedKeys.delete(token);
}


/**
 * Resolve the caller behind an already-authenticated request.
 *
 * Called only after the membership check has passed, so this does not decide
 * access -- it decides attribution. The credential is read back off the request
 * the same way the auth check read it.
 */
export async function identityForRequest(req: any): Promise<CallerIdentity> {
  if (!authEnabled) return ANONYMOUS_IDENTITY;
  const authHeader = req.headers['authorization'] as string | undefined;
  const bearer = authHeader && authHeader.startsWith('Bearer ')
    ? authHeader.substring('Bearer '.length).trim()
    : undefined;
  const key = (req.headers['x-api-key'] as string | undefined) || (req.query?.key as string | undefined);
  return resolveIdentity(bearer || key, [allowedTokens, allowedKeys]);
}

/**
 * Credential check for GET /sse. Returns false after sending 401.
 * Kept separate from authenticateMcpRequest(): the log lines differ.
 */
export function authenticateSseRequest(req: Request, res: Response, clientId: string): boolean {
  if (authEnabled) {
    let authenticated = false;

    // 1. Check for Bearer Token in Authorization header
    const authHeader = req.headers['authorization'] as string | undefined;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring('Bearer '.length).trim();
      if (allowedTokens.has(token)) {
        logger.log(`[${clientId}] Authorized SSE connection using Bearer Token.`);
        authenticated = true;
      } else {
        logger.warn(`[${clientId}] Unauthorized SSE connection attempt. Invalid Bearer Token.`);
      }
    }

    // 2. If not authenticated by Bearer Token, check for API Key
    if (!authenticated && allowedKeys.size > 0) {
      const headerKey = req.headers['x-api-key'] as string | undefined;
      const queryKey = req.query.key as string | undefined;
      const providedKey = headerKey || queryKey;

      if (providedKey && allowedKeys.has(providedKey)) {
        logger.log(`[${clientId}] Authorized SSE connection using ${headerKey ? 'header' : 'query'} API Key.`);
        authenticated = true;
      } else if (providedKey) {
         logger.warn(`[${clientId}] Unauthorized SSE connection attempt. Invalid API Key.`);
      }
    }

    // If authentication is enabled but no valid credentials were provided
    if (!authenticated) {
      logger.warn(`[${clientId}] Unauthorized SSE connection attempt. No valid credentials provided.`);
      res.status(401).send('Unauthorized');
      return false;
    }
  }
  return true;
}

/** Credential check for /mcp (any method). Returns false after sending 401. */
export function authenticateMcpRequest(req: Request, res: Response, clientId: string): boolean {
  if (authEnabled) {
    let authenticated = false;
    const authHeader = req.headers['authorization'] as string | undefined;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring('Bearer '.length).trim();
      if (allowedTokens.has(token)) {
        logger.log(`[${clientId}] Authorized /mcp connection using Bearer Token.`);
        authenticated = true;
      } else {
        logger.warn(`[${clientId}] Unauthorized /mcp (Bearer) for ${req.method}. Invalid Token.`);
      }
    }
    if (!authenticated && allowedKeys.size > 0) {
      const headerKey = req.headers['x-api-key'] as string | undefined;
      const queryKey = req.query.key as string | undefined;
      const providedKey = headerKey || queryKey;
      if (providedKey && allowedKeys.has(providedKey)) {
        logger.log(`[${clientId}] Authorized /mcp connection using ${headerKey ? 'header' : 'query'} API Key.`);
        authenticated = true;
      } else if (providedKey) {
         logger.warn(`[${clientId}] Unauthorized /mcp (API Key) for ${req.method}. Invalid Key.`);
      }
    }
    if (!authenticated) {
      logger.warn(`[${clientId}] Unauthorized /mcp for ${req.method}. No valid credentials.`);
      res.status(401).send('Unauthorized');
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Admin UI login and session
// ---------------------------------------------------------------------------

const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
// No built-in fallback: without a real password the admin UI stays off.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? '';
const SESSION_SECRET_ENV = process.env.SESSION_SECRET; // Read from env
// SESSION_SECRET warning is handled in getSessionSecret

async function getSessionSecret(): Promise<string> {
    if (SESSION_SECRET_ENV && SESSION_SECRET_ENV !== 'unsafe-default-secret' && SESSION_SECRET_ENV.trim() !== '') {
        logger.log("Using session secret from SESSION_SECRET environment variable.");
        return SESSION_SECRET_ENV;
    }

    try {
        await access(SECRET_FILE_PATH);
        const secretFromFile = await readFile(SECRET_FILE_PATH, 'utf-8');
        if (secretFromFile.trim() !== '') {
            logger.log("Read existing session secret from file.");
            return secretFromFile.trim();
        }
        // If file exists but is empty, proceed to generate a new one.
        logger.log("Session secret file exists but is empty. Generating a new one...");
    } catch (error: any) {
        if (error.code !== 'ENOENT') {
            logger.error("Error accessing session secret file, attempting to generate new:", error);
            // Proceed to generate new one if access failed for other reasons than not found
        } else {
            // File does not exist, normal path to generate new.
            logger.log("Session secret file not found. Generating a new one...");
        }
    }

    // Generate and save a new secret if not provided by env or valid file
    const newSecret = crypto.randomBytes(32).toString('hex');
    try {
        await mkdir(path.dirname(SECRET_FILE_PATH), { recursive: true });
        await writeFile(SECRET_FILE_PATH, newSecret, { encoding: 'utf-8', mode: 0o600 });
        logger.log(`New session secret generated and saved to ${SECRET_FILE_PATH}. It's recommended to set this value in the SESSION_SECRET environment variable for persistence across container restarts or deployments.`);
        return newSecret;
    } catch (writeError) {
        logger.error("FATAL: Could not write new session secret file:", writeError);
        logger.warn("WARNING: Falling back to a temporary, insecure session secret. Admin UI sessions will not persist.");
        return 'temporary-insecure-secret-' + crypto.randomBytes(16).toString('hex'); // Fallback, but not ideal
    }
}

/** Mount the admin session cookie middleware (first thing in the admin block). */
export async function mountAdminSession(app: Express): Promise<void> {
    const sessionSecret = await getSessionSecret();

    // How long an admin stays logged in, in hours. Configurable via ADMIN_SESSION_HOURS
    // (default 720 = 30 days). With rolling:true below, this window is refreshed on
    // every request, so an admin who uses the UI at least once per window never gets
    // logged out. Note: the session store is in-memory, so a *service restart* still
    // logs everyone out regardless of this value.
    const ADMIN_SESSION_HOURS = Number(process.env.ADMIN_SESSION_HOURS) || 720;

    app.use(session({
        secret: sessionSecret,
        resave: false,
        saveUninitialized: false,
        rolling: true, // reset the cookie's maxAge on each response so active sessions don't expire
        cookie: {
            // NOTE: intentionally driven by NODE_ENV, which these gateways leave
            // unset -- they are served over plain HTTP on a trusted network, and a
            // Secure cookie would never be sent back, silently breaking the admin
            // UI. See deploy/patchbay-gateway.env.example.
            secure: process.env.NODE_ENV === 'production',
            httpOnly: true,
            // The real CSRF defence here. The admin UI hands out a shell PTY, so a
            // single forged cross-site POST from a logged-in admin's browser is
            // a shell on this container (root too, if the terminal has sudo).
            // 'strict' stops the browser attaching this cookie to *any*
            // cross-site request. Safe because the admin UI
            // is same-origin with these routes, and MCP clients authenticate with
            // Bearer/X-Api-Key headers rather than this cookie.
            sameSite: 'strict',
            maxAge: 1000 * 60 * 60 * ADMIN_SESSION_HOURS
        }
    }));
}

export const isAuthenticated = (req: Request, res: Response, next: NextFunction) => {
    if (req.session.user) {
        next();
    } else {
        if (req.headers.accept?.includes('application/json')) {
             res.status(401).json({ error: 'Unauthorized' });
        } else {
             res.status(401).send('Unauthorized. Please login via the admin interface.');
        }
    }
};

/** Distinct client IPs the login throttle remembers at most. */
export const LOGIN_THROTTLE_MAX_ENTRIES = 10_000;

export interface LoginThrottle {
    /** null if `ip` may try to log in now; otherwise how long it must wait. */
    check(ip: string): { retryAfterMs: number; count: number } | null;
    /** Count a failed login for `ip`. */
    fail(ip: string): void;
    /** A successful login clears `ip`'s record. */
    succeed(ip: string): void;
    /** Drop every record whose window has passed. */
    sweep(): void;
    /** Records held (tests and diagnostics). */
    size(): number;
}

/**
 * Per-IP failed-login counter: `maxAttempts` failures within `windowMs` of the
 * first one block that IP until the window ends. Expired records are dropped
 * when the IP returns and by sweep() (run on a timer), so IPs that never come
 * back are forgotten too. The map is also capped at `maxEntries`: when full, a
 * new IP first triggers a sweep and then evicts the oldest record. Reaching the
 * cap takes that many distinct source IPs, which already get `maxAttempts` each.
 */
export function createLoginThrottle(opts: { maxAttempts: number; windowMs: number; maxEntries?: number; now?: () => number }): LoginThrottle {
    const { maxAttempts, windowMs } = opts;
    const maxEntries = opts.maxEntries ?? LOGIN_THROTTLE_MAX_ENTRIES;
    const now = opts.now ?? Date.now;
    const attempts = new Map<string, { count: number; first: number }>();
    const live = (r: { first: number }, t: number) => t - r.first < windowMs;

    const sweep = () => {
        const t = now();
        for (const [ip, r] of attempts) if (!live(r, t)) attempts.delete(ip);
    };

    return {
        check(ip) {
            const t = now();
            const r = attempts.get(ip);
            if (r && live(r, t)) {
                return r.count >= maxAttempts ? { retryAfterMs: r.first + windowMs - t, count: r.count } : null;
            }
            if (r) attempts.delete(ip); // window expired
            return null;
        },
        fail(ip) {
            const t = now();
            const r = attempts.get(ip);
            if (r && live(r, t)) { r.count += 1; return; }
            attempts.delete(ip);
            if (attempts.size >= maxEntries) sweep();
            while (attempts.size >= maxEntries) {
                const oldest = attempts.keys().next().value as string;
                attempts.delete(oldest);
            }
            attempts.set(ip, { count: 1, first: t });
        },
        succeed(ip) { attempts.delete(ip); },
        sweep,
        size: () => attempts.size,
    };
}

/** Mount POST /admin/login (throttled) and POST /admin/logout. */
export function registerAdminLoginRoutes(app: Express): void {
    // --- Login brute-force throttle ---
    // In-memory and per-IP. Deliberately not a dependency: the store dies with the
    // process, which is the same lifetime as the session store above, and these
    // gateways run a single process. Admin credentials are a single shared
    // username/password, so an unthrottled login endpoint is the cheapest path to
    // a shell PTY on this container (as the service user; root only through sudo).
    const LOGIN_MAX_ATTEMPTS = Number(process.env.ADMIN_LOGIN_MAX_ATTEMPTS) || 10;
    const LOGIN_WINDOW_MS = (Number(process.env.ADMIN_LOGIN_WINDOW_MINUTES) || 15) * 60 * 1000;
    const throttle = createLoginThrottle({ maxAttempts: LOGIN_MAX_ATTEMPTS, windowMs: LOGIN_WINDOW_MS });
    // Forget IPs whose window has passed even if they never come back.
    setInterval(() => throttle.sweep(), LOGIN_WINDOW_MS).unref();

    const loginThrottle = (req: Request, res: Response, next: NextFunction) => {
        const ip = req.ip || req.socket.remoteAddress || 'unknown';
        const blocked = throttle.check(ip);
        if (blocked) {
            const retryAfter = Math.ceil(blocked.retryAfterMs / 1000);
            logger.warn(`Admin login throttled for ${ip} (${blocked.count} attempts).`);
            res.setHeader('Retry-After', String(retryAfter));
            return res.status(429).json({
                success: false,
                error: `Too many failed login attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s).`
            });
        }
        next();
    };

    const recordFailedLogin = (req: Request) => {
        throttle.fail(req.ip || req.socket.remoteAddress || 'unknown');
    };

    // Constant-time string compare, so a failed login leaks no information about
    // how much of the credential was correct.
    const safeEqual = (a: string, b: string): boolean => {
        const bufA = Buffer.from(String(a ?? ''), 'utf-8');
        const bufB = Buffer.from(String(b ?? ''), 'utf-8');
        if (bufA.length !== bufB.length) {
            // Still burn a comparison so length alone isn't a fast path.
            crypto.timingSafeEqual(bufA, bufA);
            return false;
        }
        return crypto.timingSafeEqual(bufA, bufB);
    };

    app.post('/admin/login', loginThrottle, (req, res) => {
        const { username, password } = req.body || {};
        const ok = safeEqual(username, ADMIN_USERNAME) && safeEqual(password, ADMIN_PASSWORD);

        if (!ok) {
            recordFailedLogin(req);
            logger.warn(`Failed admin login attempt for username: '${username}'`);
            return res.status(401).json({ success: false, error: 'Invalid credentials' });
        }

        // Regenerate the session ID on privilege change, so a session fixed by an
        // attacker before login (e.g. a planted connect.sid) does not become an
        // authenticated one.
        req.session.regenerate((err) => {
            if (err) {
                logger.error('Error regenerating session on login:', err);
                return res.status(500).json({ success: false, error: 'Failed to establish session' });
            }
            req.session.user = { username: username };
            throttle.succeed(req.ip || req.socket.remoteAddress || 'unknown');
            logger.log(`Admin user '${username}' logged in.`);
            res.json({ success: true });
        });
    });

    app.post('/admin/logout', (req, res) => {
        const username = req.session.user?.username;
        req.session.destroy((err) => {
            if (err) {
                logger.error("Error destroying session:", err);
                return res.status(500).json({ success: false, error: 'Failed to logout' });
            }
            logger.log(`Admin user '${username}' logged out.`);
            res.clearCookie('connect.sid');
            res.json({ success: true });
        });
    });
}
