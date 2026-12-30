import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sanitizeCommand } from '../../../src/guard/sanitizer.js';
import { multiLineAllowed, SSH_CALL_META_KEY } from '../../../src/patchbay/call-meta.js';
import { withWorkdir } from '../../../src/ssh/connection.js';
import { createHarness, textOf, type Harness } from '../tools/harness.js';

// Patchbay: several lines per command, only when the gateway says so for this call
// (the io.patchbay/ssh _meta entry) and only under the gateway (PATCHBAY_SSH_HOST).

const META = { [SSH_CALL_META_KEY]: { multiLine: true } };

describe('sanitizeCommand with multiLine', () => {
  it('turns Windows line endings into plain ones', () => {
    expect(sanitizeCommand('a\r\nb', 100, { multiLine: true })).toBe('a\nb');
    expect(sanitizeCommand('a\nb\nc', 100, { multiLine: true })).toBe('a\nb\nc');
  });
  it('still refuses a lone carriage return, the Unicode separators and NUL', () => {
    for (const bad of ['a\rb', 'a\u2028b', 'a\u2029b', 'a\nb\u0000', 'a\r\n\rb']) {
      expect(() => sanitizeCommand(bad, 100, { multiLine: true }), JSON.stringify(bad)).toThrow();
    }
  });
  it('without the option, a line break is refused exactly as before', () => {
    let before = '';
    try { sanitizeCommand('a\nb', 100); } catch (e: any) { before = e.message; }
    expect(before).toMatch(/Command cannot contain a line break/);
    expect(() => sanitizeCommand('a\r\nb', 100, { multiLine: false })).toThrow(before);
  });
});

describe('multiLineAllowed', () => {
  const ctx = (meta: unknown) => ({ mcpReq: { _meta: meta } }) as any;
  const env = { PATCHBAY_SSH_HOST: 'web01' };
  it('needs both the gateway env and the marker', () => {
    expect(multiLineAllowed(ctx(META), env)).toBe(true);
    expect(multiLineAllowed(ctx(META), {})).toBe(false);
    expect(multiLineAllowed(ctx(META), { PATCHBAY_SSH_HOST: '' })).toBe(false);
    expect(multiLineAllowed(ctx({}), env)).toBe(false);
    expect(multiLineAllowed(ctx({ [SSH_CALL_META_KEY]: { multiLine: 'yes' } }), env)).toBe(false);
    expect(multiLineAllowed(ctx({ [SSH_CALL_META_KEY]: true }), env)).toBe(false);
    expect(multiLineAllowed(undefined, env)).toBe(false);
  });
});

describe('the command tools', () => {
  let h: Harness;
  const saved = process.env.PATCHBAY_SSH_HOST;
  beforeEach(async () => {
    process.env.PATCHBAY_SSH_HOST = 'web01';
    h = await createHarness({ approvalPolicy: 'auto' });
  });
  afterEach(async () => {
    await h.close();
    if (saved === undefined) delete process.env.PATCHBAY_SSH_HOST; else process.env.PATCHBAY_SSH_HOST = saved;
  });
  /** `meta` null: no _meta at all. */
  const call = (name: string, args: Record<string, unknown>, meta: Record<string, unknown> | null = META) =>
    h.client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) });

  it('run-command and privileged-command run once and pass both lines on', async () => {
    const r = await call('run-command', { command: 'echo a\r\necho b' });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(h.execCalls.map(c => c.command)).toEqual(['echo a\necho b']);
    const p = await call('privileged-command', { command: 'echo a\necho b' });
    expect(p.isError, textOf(p)).toBeFalsy();
    expect(h.execCalls).toHaveLength(2);
    expect(h.execCalls[1]!.command).toContain('echo a\necho b');
    expect(h.execCalls[1]!.command.startsWith('sudo ')).toBe(true);
  });

  it('read-command refuses several lines even with the marker', async () => {
    const r = await call('read-command', { command: 'ls\nls' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/line break/);
    expect(h.execCalls).toHaveLength(0);
  });

  it('run-command in a session refuses several lines', async () => {
    await h.client.callTool({ name: 'open-session', arguments: { name: 's1', type: 'interactive' } });
    const before = h.execCalls.length;
    const r = await call('run-command', { command: 'echo a\necho b', session: 's1' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/line break/);
    expect(h.execCalls.length).toBe(before);
  });

  it('without the marker, or without PATCHBAY_SSH_HOST, several lines are refused', async () => {
    expect((await call('run-command', { command: 'echo a\necho b' }, null)).isError).toBe(true);
    delete process.env.PATCHBAY_SSH_HOST;
    expect((await call('run-command', { command: 'echo a\necho b' })).isError).toBe(true);
    expect(h.execCalls).toHaveLength(0);
  });

  // The power-state-or-eval rule. Without the gateway's rule set (patchbay/rule-set.ts)
  // its audit id is upstream's "denylist"; the text is the rule's own.
  it('a refused command on the second line is refused on all three tools', async () => {
    for (const tool of ['run-command', 'privileged-command']) {
      const r = await call(tool, { command: 'echo a\neval true' });
      expect(r.isError, tool).toBe(true);
      expect(textOf(r), tool).toMatch(/^POLICY_DENIED: .*power-state command .* or eval\./);
    }
    expect(h.execCalls).toHaveLength(0);
    // destructive-command runs only on a client-tool profile.
    const c = await createHarness({ approvalPolicy: 'client-tool' });
    try {
      const r = await c.client.callTool({ name: 'destructive-command', arguments: { command: 'echo a\neval true' }, _meta: META });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/^POLICY_DENIED: .*power-state command .* or eval\./);
      const ok = await c.client.callTool({ name: 'destructive-command', arguments: { command: 'echo a\necho b' }, _meta: META });
      expect(ok.isError, textOf(ok)).toBeFalsy();
      expect(c.execCalls.map(x => x.command)).toEqual(['echo a\necho b']);
    } finally {
      await c.close();
    }
  });
});

describe('the working folder before several lines', () => {
  it('a single line keeps the old form', () => {
    expect(withWorkdir(undefined, 'ls')).toBe('ls');
    expect(withWorkdir('/srv/app', 'ls')).toBe("cd '/srv/app' && ls");
  });
  it('several lines: a failing cd stops the shell before any line runs', () => {
    const built = withWorkdir('/srv/app', 'echo a\necho b');
    expect(built).toBe("cd '/srv/app' || exit\necho a\necho b");
  });

  const sh = ['/bin/sh', '/usr/bin/sh'].find(p => existsSync(p));
  it.skipIf(!sh)('in a real sh: no line runs after a failing cd, all run after a good one', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pb-ml-'));
    try {
      const marker = path.join(dir, 'ran');
      const cmd = `touch '${marker}'\necho second`;
      const bad = spawnSync(sh!, ['-c', withWorkdir(path.join(dir, 'missing'), cmd)], { encoding: 'utf8' });
      expect(bad.status).not.toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(bad.stdout).not.toContain('second');
      const good = spawnSync(sh!, ['-c', withWorkdir(dir, cmd)], { encoding: 'utf8' });
      expect(good.status).toBe(0);
      expect(existsSync(marker)).toBe(true);
      expect(good.stdout).toContain('second');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
