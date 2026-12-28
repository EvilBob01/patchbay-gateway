export const FROZEN_ALGORITHMS = {
  kex: [
    'curve25519-sha256',
    'curve25519-sha256@libssh.org',
    'ecdh-sha2-nistp256',
    'ecdh-sha2-nistp384',
    'ecdh-sha2-nistp521',
    'diffie-hellman-group16-sha512',
    'diffie-hellman-group14-sha256',
  ],
  cipher: [
    'chacha20-poly1305@openssh.com',
    'aes256-gcm@openssh.com',
    'aes128-gcm@openssh.com',
    'aes256-ctr',
    'aes192-ctr',
    'aes128-ctr',
  ],
  serverHostKey: [
    'ssh-ed25519',
    'ecdsa-sha2-nistp256',
    'ecdsa-sha2-nistp384',
    'ecdsa-sha2-nistp521',
    'rsa-sha2-512',
    'rsa-sha2-256',
  ],
  hmac: [
    'hmac-sha2-256-etm@openssh.com',
    'hmac-sha2-512-etm@openssh.com',
    'hmac-sha2-256',
    'hmac-sha2-512',
  ],
};


const CHACHA20 = 'chacha20-poly1305@openssh.com';

/**
 * The algorithms for a connection carried inside another SSH connection — every hop of a
 * `via` profile past the first. The frozen set, with chacha20-poly1305 offered last.
 *
 * ssh2's JavaScript chacha20 cipher keeps its nonce in one module-level buffer and hands
 * the encrypted packet length to the socket before it encrypts the payload. When that
 * socket is a channel of another connection, the write encrypts the outer packet then and
 * there, and the outer cipher leaves *its* sequence number in the shared buffer — so the
 * inner payload goes out under the wrong nonce, the server cannot read the first
 * encrypted packet (`ssh-userauth`'s SERVICE_REQUEST), and the handshake hangs (#315,
 * mscdex/ssh2#1523). It takes chacha20 on this hop and on any hop it is carried over —
 * the write passes through non-chacha hops in between — plus the JavaScript path, which
 * is what runs whenever ssh2's optional native binding is absent: the published Docker
 * image installs with `--ignore-scripts`, so every two-hop profile there was affected.
 *
 * Moved rather than removed: any other common cipher is chosen first, and a server that
 * only speaks chacha20 is still offered it. On the JavaScript path such a server inside
 * a chain still hangs, as it did before; nothing that connected stops connecting.
 * test/integration/via-chacha.test.ts fails its control the day ssh2 ships the fix, which
 * is when this goes.
 */
export const FORWARDED_ALGORITHMS = {
  ...FROZEN_ALGORITHMS,
  cipher: [...FROZEN_ALGORITHMS.cipher.filter((c) => c !== CHACHA20), CHACHA20],
};

/**
 * What `--legacy-algorithms` adds for hosts from the OpenSSH 5.3 era, which share nothing with FROZEN_ALGORITHMS and
 * fail with "no matching key exchange algorithm". Off by default; modern peers
 * never see these because the additions sit at the end of each list.
 *
 * The flag applies to every connection this process makes; there is no config.toml
 * key. Patchbay runs one ssh-mcp process per host, so there it is a per-host opt-in.
 */
export const LEGACY_ALGORITHMS = {
  /** Appended: OpenSSH 5.3 offers only these. */
  kex: ['diffie-hellman-group-exchange-sha256', 'diffie-hellman-group14-sha1'],
  /** Appended: OpenSSH 5.3 has no rsa-sha2-*. */
  serverHostKey: ['ssh-rsa'],
  /** Appended: OpenSSH 5.3 predates hmac-sha2-*. */
  hmac: ['hmac-sha1'],
  /**
   * Replaces the CTR block of the cipher list. RFC 4419 group exchange sizes the
   * DH modulus to the negotiated cipher's key length, so aes256-ctr makes ssh2
   * request a group a 2009 /etc/ssh/moduli cannot serve, and the handshake stalls
   * until timeout. aes128 first keeps the request small. Modern peers pick
   * chacha20 or AES-GCM above this block, so nothing changes for them.
   */
  ctrCiphers: ['aes128-ctr', 'aes192-ctr', 'aes256-ctr'],
};

/**
 * The algorithm lists for one connection: upstream's own, unless `legacy`. `forwarded` is a
 * connection inside another one (a `via` hop), which starts from FORWARDED_ALGORITHMS:
 * chacha20 stays last there, behind the CTR block too, with or without the legacy lists.
 */
export function algorithmsFor(legacy: boolean, forwarded = false): typeof FROZEN_ALGORITHMS {
  const f = forwarded ? FORWARDED_ALGORITHMS : FROZEN_ALGORITHMS;
  if (!legacy) return f;
  const l = LEGACY_ALGORITHMS;
  const ctr = f.cipher.findIndex((c) => c.endsWith('-ctr'));
  const others = f.cipher.filter((c) => !c.endsWith('-ctr'));
  return {
    kex: [...f.kex, ...l.kex],
    cipher: [...others.slice(0, ctr), ...l.ctrCiphers, ...others.slice(ctr)],
    serverHostKey: [...f.serverHostKey, ...l.serverHostKey],
    hmac: [...f.hmac, ...l.hmac],
  };
}
