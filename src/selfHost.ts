// Is an ssh-mcp --host this gateway's own machine? Commands sent there run on
// the gateway host, so the admin page warns about such backends.
import { readFileSync, statSync } from 'fs';
import { isIP, isIPv4 } from 'net';
import os from 'os';
import { TOML_MAX_BYTES, configFlag, profileHostsFromToml } from './sshPolicy.js';
import { visibleText } from './visibleText.js';

/**
 * One spelling per address: IPv6 compressed, without zone or brackets;
 * IPv4-mapped IPv6 and short IPv4 (`127.1`) as dotted IPv4. null: not an address.
 */
function canonicalIp(host: string): string | null {
  const v = host.replace(/^\[(.*)\]$/, '$1').replace(/%.*$/, '');
  try {
    if (/^[0-9a-fx.]+$/i.test(v)) {
      const h = new URL(`http://${v}/`).hostname;
      return isIPv4(h) ? h : null;
    }
    if (isIP(v) !== 6) return null;
    const h = new URL(`http://[${v}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
    if (!mapped) return h;
    const [hi, lo] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
  } catch {
    return null;
  }
}

/** Names that mean loopback (the ip6-* ones are in Debian's /etc/hosts), besides *.localhost. */
const LOOPBACK_NAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);

/** Why `host` is this gateway itself, or null when it is not (as far as can be told without DNS). */
export function selfHostReason(host: unknown): string | null {
  if (typeof host !== 'string') return null;
  const v = host.trim().toLowerCase().replace(/\.$/, '');
  if (!v) return null;

  const ip = canonicalIp(v);
  if (ip) {
    if (ip === '::1' || ip.startsWith('127.')) return 'loopback';
    if (ip === '0.0.0.0' || ip === '::') return 'the unspecified address, which connects to this machine';
    let interfaces: ReturnType<typeof os.networkInterfaces> = {};
    try { interfaces = os.networkInterfaces(); } catch { /* not readable here: loopback and name checks only */ }
    for (const [ifname, addrs] of Object.entries(interfaces)) {
      if (addrs?.some(a => canonicalIp(a.address.toLowerCase()) === ip)) return `an address of this gateway's interface ${ifname}`;
    }
    return null;
  }

  if (LOOPBACK_NAMES.has(v) || v.endsWith('.localhost')) return 'loopback';
  let own = '';
  try { own = os.hostname().toLowerCase().replace(/\.$/, ''); } catch { /* no name to compare with */ }
  // A short name on either side matches the other's first label; two full names must be equal.
  if (own && (v === own || v === own.split('.')[0] || v.split('.')[0] === own)) return "this gateway's host name";
  return null;
}

/** True when `host` (an ssh-mcp --host value) is this gateway's own machine. */
export function isSelfHost(host: unknown): boolean {
  return selfHostReason(host) !== null;
}

/** The --host value of a backend's args, in `--host=v` or `--host v` form (last wins), with how it was written. */
function hostArg(args: unknown): { value: string; written: string } | null {
  const list = Array.isArray(args) ? args : [];
  let found: { value: string; written: string } | null = null;
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (typeof a !== 'string') continue;
    if (a.startsWith('--host=')) found = { value: a.slice('--host='.length), written: a };
    else if (a === '--host' && typeof list[i + 1] === 'string' && !(list[i + 1] as string).startsWith('--')) {
      found = { value: list[i + 1] as string, written: `--host ${list[i + 1]}` };
      i++;
    }
  }
  return found && found.value.trim() ? found : null;
}

/** The profile hosts of a `--config` file; none when it cannot be read (ssh-mcp doesn't start with it then). */
function configHosts(file: string): string[] {
  try {
    const st = statSync(file);
    return st.isFile() && st.size <= TOML_MAX_BYTES ? profileHostsFromToml(readFileSync(file, 'utf-8')) : [];
  } catch {
    return [];
  }
}

/**
 * A backend's host when it is this gateway's own machine, with why; null otherwise.
 * With `--config` that is any profile's host, and `--host` doesn't count, as in
 * ssh-mcp. `from` names it for a message; `written` is it as it was written.
 */
export function selfHostArg(args: unknown): { value: string; from: string; written: string; reason: string } | null {
  const file = configFlag(args);
  if (file !== undefined) {
    for (const value of file ? configHosts(file) : []) {
      const reason = selfHostReason(value);
      const from = `--config=${visibleText(file!)} with host ${value}`;
      if (reason) return { value, from, written: from, reason };
    }
    return null;
  }
  const h = hostArg(args);
  const reason = h && selfHostReason(h.value);
  return h && reason ? { ...h, from: `--host=${h.value}`, reason } : null;
}
