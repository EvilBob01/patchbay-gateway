import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import type { AppConfig, Profile } from '../../../src/types.js';
import { FORWARDED_ALGORITHMS, FROZEN_ALGORITHMS, LEGACY_ALGORITHMS, algorithmsFor } from '../../../src/ssh/algorithms.js';
import { loadAppConfig } from '../../../src/cli.js';
import { forceLegacyAlgorithms } from '../../../src/config/loader.js';
import { diffProfiles, disposition } from '../../../src/config/reload-diff.js';
import { loadConfigWithDigest } from '../../../src/config/loader.js';
import { makeConfigDir } from '../config/helpers.js';
import { buildReloader } from '../config/reload-rig.js';
import { ConfigSchemaError } from '../../../src/errors.js';
import { join } from 'path';

/** Windows temp files are not private; the ACL check is not what these tests are about. */
const ACL = { allowUnchecked: true };

/**
 * `--legacy-algorithms`: an opt-in that widens the handshake lists so hosts from
 * the OpenSSH 5.3 era can be reached. Off by default, so FROZEN_ALGORITHMS and
 * upstream's algorithms.test.ts keep describing what a modern host negotiates.
 */

describe('algorithmsFor', () => {
  it('returns FROZEN_ALGORITHMS contents when legacy is off', () => {
    expect(algorithmsFor(false)).toEqual(FROZEN_ALGORITHMS);
  });

  it('leaves FROZEN_ALGORITHMS itself untouched after a legacy call', () => {
    const before = JSON.stringify(FROZEN_ALGORITHMS);
    algorithmsFor(true).kex.push('mutated');
    expect(JSON.stringify(FROZEN_ALGORITHMS)).toBe(before);
    expect(FROZEN_ALGORITHMS.kex).not.toContain('diffie-hellman-group14-sha1');
  });

  it('returns fresh arrays on every legacy call', () => {
    expect(algorithmsFor(true).kex).not.toBe(algorithmsFor(true).kex);
  });

  it('appends the legacy kex, host key and hmac entries last', () => {
    const a = algorithmsFor(true);
    expect(a.kex.slice(-2)).toEqual(['diffie-hellman-group-exchange-sha256', 'diffie-hellman-group14-sha1']);
    expect(a.kex.slice(0, FROZEN_ALGORITHMS.kex.length)).toEqual(FROZEN_ALGORITHMS.kex);
    expect(a.serverHostKey.at(-1)).toBe('ssh-rsa');
    expect(a.hmac.at(-1)).toBe('hmac-sha1');
  });

  it('prefers aes128-ctr first among the CTR ciphers, after the AEAD ones', () => {
    expect(algorithmsFor(true).cipher).toEqual([
      'chacha20-poly1305@openssh.com',
      'aes256-gcm@openssh.com',
      'aes128-gcm@openssh.com',
      'aes128-ctr',
      'aes192-ctr',
      'aes256-ctr',
    ]);
  });

  it('exports the edits as data that algorithmsFor(true) is built from', () => {
    expect(LEGACY_ALGORITHMS.kex).toEqual(['diffie-hellman-group-exchange-sha256', 'diffie-hellman-group14-sha1']);
    expect(LEGACY_ALGORITHMS.serverHostKey).toEqual(['ssh-rsa']);
    expect(LEGACY_ALGORITHMS.hmac).toEqual(['hmac-sha1']);
    expect(LEGACY_ALGORITHMS.ctrCiphers).toEqual(['aes128-ctr', 'aes192-ctr', 'aes256-ctr']);
    expect(algorithmsFor(true).kex).toEqual([...FROZEN_ALGORITHMS.kex, ...LEGACY_ALGORITHMS.kex]);
  });
});

describe('forceLegacyAlgorithms (the process-wide flag)', () => {
  const p = (name: string, legacyAlgorithms?: boolean) =>
    ({ name, host: '192.0.2.10', port: 22, user: 'u', legacyAlgorithms }) as unknown as Profile;
  const cfg = { defaults: {}, profiles: [p('a'), p('b', false)] } as unknown as AppConfig;

  it('turns it on for every profile without mutating the input', () => {
    const out = forceLegacyAlgorithms(cfg);
    expect(out.profiles.map((x) => x.legacyAlgorithms)).toEqual([true, true]);
    expect(cfg.profiles[0].legacyAlgorithms).toBeUndefined();
  });
});

describe('profile reload semantics', () => {
  it('a legacyAlgorithms change closes the connection', () => {
    const a = { name: 'h', host: '192.0.2.10', port: 22, user: 'u' } as unknown as Profile;
    const b = { ...a, legacyAlgorithms: true } as Profile;
    const diff = diffProfiles([a], [b]);
    expect(diff.changed[0].fields).toContain('legacyAlgorithms');
    expect(disposition(diff.changed[0])).toBe('close');
  });
});

describe('--legacy-algorithms on the command line', () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { errSpy = vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { errSpy.mockRestore(); });

  it('sets legacyAlgorithms on the quick-start profile', async () => {
    const on = await loadAppConfig({ host: '192.0.2.10', user: 'u', 'legacy-algorithms': null });
    expect(on.config.profiles[0].legacyAlgorithms).toBe(true);
    const off = await loadAppConfig({ host: '192.0.2.10', user: 'u' });
    expect(off.config.profiles[0].legacyAlgorithms).toBeFalsy();
  });
});

describe('SSHConnection hands algorithms to ssh2', () => {
  let configs: Array<Record<string, unknown>>;

  beforeEach(() => {
    configs = [];
    vi.resetModules();
    vi.doMock('ssh2', () => {
      class FakeClient extends EventEmitter {
        connect(cfg: Record<string, unknown>) {
          configs.push(cfg);
          setTimeout(() => this.emit('ready'), 0);
          return this;
        }
        end() { /* nothing */ }
      }
      return { Client: FakeClient };
    });
  });
  afterEach(() => { vi.doUnmock('ssh2'); });

  async function connectWith(legacyAlgorithms: boolean | undefined, sock?: unknown) {
    const { SSHConnection } = await import('../../../src/ssh/connection.js');
    const profile = {
      name: 'p', host: '192.0.2.10', port: 22, user: 'u', auth: 'password',
      legacyAlgorithms,
    } as unknown as Profile;
    const conn = new SSHConnection(profile, { password: 'x' } as never, new Map(), 'insecure', sock as never);
    await conn.ensureConnected();
    await conn.close();
    return configs.at(-1)!.algorithms;
  }

  it('hands the legacy lists to ssh2 when the profile opts in', async () => {
    expect(await connectWith(true)).toEqual(algorithmsFor(true));
  });

  it('hands the frozen lists otherwise', async () => {
    expect(await connectWith(false)).toEqual(FROZEN_ALGORITHMS);
    expect(await connectWith(undefined)).toEqual(FROZEN_ALGORITHMS);
  });

  it('keeps chacha20 last over a bastion (`via`), with the legacy lists and without', async () => {
    const sock = new EventEmitter();
    expect(await connectWith(undefined, sock)).toEqual(FORWARDED_ALGORITHMS);
    const legacy = (await connectWith(true, sock)) as typeof FROZEN_ALGORITHMS;
    expect(legacy).toEqual(algorithmsFor(true, true));
    expect(legacy.cipher).toEqual([
      'aes256-gcm@openssh.com', 'aes128-gcm@openssh.com', 'aes128-ctr', 'aes192-ctr', 'aes256-ctr', 'chacha20-poly1305@openssh.com',
    ]);
    expect(legacy.kex).toEqual(algorithmsFor(true).kex);
    expect(legacy.serverHostKey).toEqual(algorithmsFor(true).serverHostKey);
  });
});

describe('config.toml cannot turn it on', () => {
  it('rejects a profile key legacyAlgorithms (the schema is strict)', async () => {
    const dir = await makeConfigDir('ssh-mcp-legacy-');
    try {
      const path = await dir.write(
        '[[profiles]]\nname = "old"\nhost = "192.0.2.10"\nuser = "u"\nlegacyAlgorithms = true\n',
      );
      await expect(loadConfigWithDigest(path, ACL)).rejects.toBeInstanceOf(ConfigSchemaError);
    } finally { await dir.cleanup(); }
  });
});

describe('legacy algorithms survive reload-config', () => {
  async function reloadedProfile(legacyAlgorithms: boolean | undefined) {
    const dir = await makeConfigDir('ssh-mcp-legacy-');
    try {
      const path = await dir.write('[[profiles]]\nname = "old"\nhost = "192.0.2.10"\nuser = "u"\ngroup = "dev"\n');
      const { config } = await loadConfigWithDigest(path, ACL);
      const rig = buildReloader({ config, path, auditPath: join(dir.dir, 'audit.db'), legacyAlgorithms, aclOptions: ACL });
      const outcome = await rig.reloader.reload('tool', 1);
      expect(outcome.ok).toBe(true);
      return rig.registry.getProfile('old');
    } finally { await dir.cleanup(); }
  }

  it('keeps it on for reloaded profiles when the process was started with the flag', async () => {
    expect((await reloadedProfile(true)).legacyAlgorithms).toBe(true);
  });

  it('leaves it off without the flag', async () => {
    expect((await reloadedProfile(undefined)).legacyAlgorithms).toBeFalsy();
  });
});
