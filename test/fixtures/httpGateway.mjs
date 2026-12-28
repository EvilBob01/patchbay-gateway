// Shared harness for offline tests that need the real HTTP gateway: starts
// build/sse.js as a child process in a temp directory, with its config, users,
// policy, pins and audit files all inside that directory. Mirrors the private
// startGateway() in admin-features.test.mjs.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const BUILD = path.join(here, '..', '..', 'build');
export const PASSWORD = 'a-real-test-password';

const CLEARED = ['PATCHBAY_ENABLE_TERMINAL', 'PATCHBAY_ENABLE_INSTALL_RUNNER', 'PATCHBAY_ENABLE_DEPLOY_KEYS',
  'ENABLE_ADMIN_UI', 'ADMIN_PASSWORD', 'ADMIN_USERNAME', 'ALLOWED_TOKENS', 'ALLOWED_KEYS', 'PATCHBAY_CONFIG_DIR',
  'PATCHBAY_PUBLIC_URL', 'INSTALLER_BASE_DIR'];

export const freePort = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// `files`: more files to write before start, path (relative to the temp dir) -> JSON value,
// e.g. { 'config/users.json': [...], 'config/tool_policy.json': {...} }.
export async function startHttpGateway(env = {}, { mcpServers = {}, prefix = 'http-gw-', files = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  mkdirSync(path.join(dir, 'config'));
  writeFileSync(path.join(dir, 'config', 'mcp_server.json'), JSON.stringify({ mcpServers }));
  for (const [rel, value] of Object.entries(files)) writeFileSync(path.join(dir, rel), JSON.stringify(value));
  const port = await freePort();
  const childEnv = { ...process.env };
  for (const k of CLEARED) delete childEnv[k];
  Object.assign(childEnv, {
    PORT: String(port),
    BIND_HOST: '127.0.0.1',
    SESSION_SECRET: 'test-session-secret-not-used-elsewhere',
    TOOLS_FOLDER: path.join(dir, 'tools'),
    MCP_AUDIT_DIR: path.join(dir, 'audit'),
    MCP_USERS_PATH: path.join(dir, 'config', 'users.json'),
    MCP_TOOL_POLICY_PATH: path.join(dir, 'config', 'tool_policy.json'),
    MCP_TOOL_PINS_PATH: path.join(dir, 'config', 'tool_pins.json'),
    PATCHBAY_CONFIG_DIR: path.join(dir, 'config'),
    LOGGING: 'info',
    ...env,
  });
  for (const [k, v] of Object.entries(childEnv)) if (v === undefined) delete childEnv[k];

  const child = spawn(process.execPath, [path.join(BUILD, 'sse.js')], { cwd: dir, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  await new Promise((resolve, reject) => {
    // On failure the caller never gets a stop handle, so kill the child here.
    const timer = setTimeout(() => { child.kill(); reject(new Error(`gateway did not start within 60 s:\n${output}`)); }, 60_000);
    const check = () => { if (output.includes('Patchbay Gateway is running')) { clearTimeout(timer); resolve(); } };
    child.stdout.on('data', check);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`gateway exited (${code}):\n${output}`)); });
  });

  const base = `http://127.0.0.1:${port}`;
  let cookie = '';
  const request = async (method, url, body, extraHeaders = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extraHeaders },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text, headers: res.headers };
  };
  const login = (password = PASSWORD) => request('POST', '/admin/login', { username: 'admin', password });

  /** MCP initialize over Streamable HTTP; returns the HTTP status and session id. */
  const mcpInitialize = async (headers = {}) => {
    const res = await fetch(base + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } }),
    });
    await res.text();
    return { status: res.status, sessionId: res.headers.get('mcp-session-id') };
  };

  /**
   * Open a server-sent-events stream (sending the admin cookie, if any).
   * Collects frames; waitFor(event) resolves with the first frame of that event.
   */
  const openStream = async (url, headers = {}) => {
    const ac = new AbortController();
    const res = await fetch(base + url, { headers: { ...(cookie ? { cookie } : {}), accept: 'text/event-stream', ...headers }, signal: ac.signal });
    const frames = [];
    const waiters = [];
    const deliver = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const f = frames.find(fr => fr.event === waiters[i].event);
        if (f) { const [w] = waiters.splice(i, 1); w.resolve(f); }
      }
    };
    let buf = '';
    let ended = false;
    const pump = (async () => {
      if (!res.body) return;
      const dec = new TextDecoder();
      try {
        for await (const chunk of res.body) {
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const raw = buf.slice(0, i); buf = buf.slice(i + 2);
            const event = (raw.match(/^event: (.*)$/m) || [])[1] || 'message';
            const data = (raw.match(/^data: (.*)$/m) || [])[1];
            frames.push({ event, data });
          }
          deliver();
        }
      } catch { /* aborted */ }
      ended = true;
    })();
    const waitFor = (event, ms = 5000) => new Promise((resolve, reject) => {
      const f = frames.find(fr => fr.event === event);
      if (f) return resolve(f);
      const w = { event, resolve: (v) => { clearTimeout(t); resolve(v); } };
      const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`no "${event}" event within ${ms} ms on ${url}; got ${JSON.stringify(frames.map(fr => fr.event))}`)); }, ms);
      waiters.push(w);
    });
    const close = async () => { ac.abort(); await pump; };
    return { status: res.status, frames, waitFor, close, ended: () => ended, done: pump };
  };

  async function stop() {
    const exited = new Promise(r => child.exitCode !== null ? r() : child.once('exit', r));
    // Windows: child.kill() ends only the gateway, and its stdio backends keep
    // running with the work directory as their cwd, so removing it fails with
    // EBUSY. End the whole process tree there instead.
    if (process.platform === 'win32' && child.exitCode === null) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill();
    }
    await exited;
    // A grandchild can still hold the directory for a moment after the
    // gateway exits; retry briefly instead of failing the file. In a loop of our
    // own: rmSync's maxRetries does not wait when the directory itself is EBUSY.
    for (let attempt = 1; ; attempt++) {
      try { rmSync(dir, { recursive: true, force: true }); break; } catch (e) { if (attempt === 25) throw e; }
      await new Promise(r => setTimeout(r, 200));
    }
  }
  return { request, login, mcpInitialize, openStream, stop, dir, base, port, output: () => output };
}
