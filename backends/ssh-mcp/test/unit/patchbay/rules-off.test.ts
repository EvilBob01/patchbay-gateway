import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { registerTools } from '../../../src/tools/registry.js';
import { DEFAULT_RULES, PolicyEngine } from '../../../src/policy/engine.js';
import { RuleSetProvider, withoutRules, type RulesFile } from '../../../src/patchbay/rule-set.js';
import { SSH_CALL_META_KEY, sshRulesOff } from '../../../src/patchbay/call-meta.js';
import { MAX_SCANNED_COMMAND } from '../../../src/patchbay/protected-text.js';
import { defaultsFromArgv } from '../../../src/cli.js';
import { makeProfile } from '../../fixtures/profile.js';
import type { Profile } from '../../../src/types.js';

// Patchbay: the gateway can turn the SSH rules off for one call (the io.patchbay/ssh
// _meta entry's `rulesOff`), for a person the admin exempted. Only the built-in and
// custom rules are lifted; the protection of the gateway's own files, the profile's
// role, approval settings and config denylist, and read-command's read-only check stay.

const PROTECTED = '/var/lib/patchbay';
const RULES: RulesFile = {
  version: 1,
  defaults: {
    custom: [
      { id: 'no-danger', kind: 'command', pattern: '^danger-thing', label: 'danger', enabled: true },
      { id: 'app', kind: 'write-path', path: '/srv/app', label: 'app', enabled: true },
    ],
  },
  groups: {},
  hosts: { box01: { gatewayHost: true } },
};
const admin = makeProfile({ role: 'admin', name: 'dev', group: 'dev', approvalPolicy: 'auto' });
const engineWith = (rules = DEFAULT_RULES) => {
  const engine = new PolicyEngine(rules);
  engine.setRuleSet(new RuleSetProvider({ rules: RULES, host: 'box01', protectedPaths: [PROTECTED], log: () => {} }));
  return engine;
};
const OFF = { rulesOff: true } as const;
const KEYS = '/root/.ssh/authorized_keys';

/** Each of these is refused by a rule with the rules on, and not by a rule with them off. */
const LIFTED: ReadonlyArray<[string, string, Record<string, unknown>]> = [
  ['reboot', 'reboot', {}],
  ['eval', 'eval true', {}],
  ['a login-key write as a command', `echo k > ${KEYS}`, {}],
  ['a login-key write as a declared SFTP write', 'sftp:upload --overwrite --bytes=1 --sha256=x k', { remotePath: KEYS, remoteWrite: true }],
  ['the custom command rule', 'danger-thing now', {}],
  ['a write under the custom path', 'echo x > /srv/app/x', {}],
];

describe('withoutRules', () => {
  it('drops the built-ins, command and path rules, and keeps the protected paths', () => {
    const s = new RuleSetProvider({ rules: RULES, host: 'box01', protectedPaths: [PROTECTED], log: () => {} }).snapshot();
    expect(s.builtinEnabled.size).toBeGreaterThan(0);
    expect(s.pathRules).toHaveLength(1);
    const w = withoutRules(s);
    expect(w.builtinEnabled.size).toBe(0);
    expect(w.pathRules).toHaveLength(0);
    expect(w.commandMatcher.match('danger-thing')).toBeNull();
    expect(w.protectedPaths).toBe(s.protectedPaths);
    expect(w.effective).toBe(s.effective);
    // The snapshot itself is not changed.
    expect(s.commandMatcher.match('danger-thing')).not.toBeNull();
  });
});

describe('the engine with rulesOff', () => {
  it.each(LIFTED)('%s: refused by a rule without it, not with it', (_label, command, resource) => {
    const engine = engineWith();
    const on = engine.evaluate(command, admin, resource);
    expect(on.decision).toBe('deny');
    expect(on.ruleId).toBe('denylist');
    expect(on.reason).toMatch(/^Refused by SSH rule /);
    const off = engine.evaluate(command, admin, { ...resource, ...OFF });
    expect(off.decision, off.reason).toBe('allow');
  });

  it('reboot keeps its class, so a profile that asks for destructive commands still asks', () => {
    const engine = engineWith();
    const off = engine.evaluate('reboot', makeProfile({ role: 'admin', group: 'dev', approvalPolicy: 'ask-destructive' }), OFF);
    expect(off.commandClass).toBe('destructive');
    expect(off.decision).toBe('require-approval');
  });

  it('the protection of the gateway\'s own files stays, short and over-long', () => {
    const engine = engineWith();
    for (const [command, resource] of [
      [`echo x > ${PROTECTED}/config/admin_locks.json`, {}],
      ['sftp:upload --overwrite --bytes=1 --sha256=x f', { remotePath: `${PROTECTED}/x`, remoteWrite: true }],
      [`echo ${'a'.repeat(MAX_SCANNED_COMMAND + 10)}`, {}],
    ] as const) {
      const r = engine.evaluate(command, admin, { ...resource, ...OFF });
      expect(r.decision).toBe('deny');
      expect(r.ruleId).toBe('denylist');
      expect(r.reason).toContain('patchbay-protected-paths');
      expect(r.reason).toContain('This rule cannot be switched off.');
    }
  });

  it('the profile\'s own config denylist stays', () => {
    const engine = engineWith({ ...DEFAULT_RULES, denylist: ['^forbidden-by-config'] });
    const r = engine.evaluate('forbidden-by-config now', admin, OFF);
    expect(r.decision).toBe('deny');
    expect(r.reason).toMatch(/\[policy\]\.denylist/);
  });

  it('the profile\'s role and approval settings stay', () => {
    const engine = engineWith();
    const viewer = makeProfile({ role: 'viewer', group: 'prod', approvalPolicy: 'auto' });
    const role = engine.evaluate('reboot', viewer, OFF);
    expect(role.decision).toBe('deny');
    expect(role.ruleId).toBe('role-binding');
    const denying = makeProfile({ role: 'admin', group: 'dev', approvalPolicy: 'deny' });
    const approval = engine.evaluate('reboot', denying, OFF);
    expect(approval.decision).toBe('deny');
    expect(approval.ruleId).toBe('approval-policy');
    const readOnly = makeProfile({ role: 'admin', group: 'dev', approvalPolicy: 'auto', readOnly: true });
    expect(engine.evaluate('eval true', readOnly, OFF).ruleId).toBe('role-binding');
  });

  it('with no rule set installed (plain ssh-mcp), rulesOff changes nothing', () => {
    const engine = new PolicyEngine(DEFAULT_RULES);
    for (const command of ['reboot', 'eval true']) {
      const r = engine.evaluate(command, admin, OFF);
      expect(r.decision, command).toBe('deny');
      expect(r.ruleId, command).toBe('denylist');
    }
  });
});

describe('sshRulesOff', () => {
  const ctx = (meta: unknown) => ({ mcpReq: { _meta: meta } }) as any;
  const env = { PATCHBAY_SSH_HOST: 'web01' };
  it('needs both the gateway env and `rulesOff: true`', () => {
    expect(sshRulesOff(ctx({ [SSH_CALL_META_KEY]: { rulesOff: true } }), env)).toBe(true);
    expect(sshRulesOff(ctx({ [SSH_CALL_META_KEY]: { multiLine: true, rulesOff: true } }), env)).toBe(true);
    expect(sshRulesOff(ctx({ [SSH_CALL_META_KEY]: { rulesOff: true } }), {})).toBe(false);
    expect(sshRulesOff(ctx({ [SSH_CALL_META_KEY]: { rulesOff: true } }), { PATCHBAY_SSH_HOST: '' })).toBe(false);
    for (const v of ['true', 1, {}, null]) {
      expect(sshRulesOff(ctx({ [SSH_CALL_META_KEY]: { rulesOff: v } }), env), JSON.stringify(v)).toBe(false);
    }
    expect(sshRulesOff(ctx({ [SSH_CALL_META_KEY]: { multiLine: true } }), env)).toBe(false);
    expect(sshRulesOff(ctx({}), env)).toBe(false);
    expect(sshRulesOff(ctx({ [SSH_CALL_META_KEY]: true }), env)).toBe(false);
    expect(sshRulesOff(undefined, env)).toBe(false);
  });
});

describe('the tools honour the marker', () => {
  const META = { [SSH_CALL_META_KEY]: { rulesOff: true } };
  const DENIED = /POLICY_DENIED: Refused by SSH rule /;
  let dir: string;
  let ran: string[];
  let client: Client;
  let server: McpServer;
  const saved = process.env.PATCHBAY_SSH_HOST;

  const start = async (profile: Profile) => {
    const done = (command: string) => {
      ran.push(command);
      return { stdout: 'ok', stderr: '', exitCode: 0, durationMs: 1, profile: profile.name };
    };
    const session = { run: async (command: string) => done(command) };
    const conn: any = {
      profile,
      exec: async (command: string) => done(command),
      getSudoPassword: () => undefined,
      getSession: () => session,
      openSession: async ({ command }: any) => { done(command); return session; },
    };
    const registry: any = {
      getOrCreate: async () => conn,
      getProfile: () => profile,
      listAllProfiles: () => [profile],
      currentDefaults: () => ({ ...defaultsFromArgv({}), approvalGrantTtlMs: 0 }),
      generation: 0,
    };
    server = new McpServer({ name: 'test', version: '0.0.0' }, { capabilities: { tools: {}, resources: {} } });
    registerTools(server, registry, engineWith(), { record: async () => {} } as any, { localPath: { transferRoot: dir } });
    client = new Client({ name: 'test-client', version: '0.0.0' }, { capabilities: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
  };

  beforeEach(async () => {
    process.env.PATCHBAY_SSH_HOST = 'box01';
    dir = mkdtempSync(path.join(tmpdir(), 'pb-rules-off-'));
    writeFileSync(path.join(dir, 'local.txt'), 'k');
    ran = [];
    await start(admin);
  });
  afterEach(async () => {
    await client.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.PATCHBAY_SSH_HOST; else process.env.PATCHBAY_SSH_HOST = saved;
  });

  const textOf = (result: any): string => (result.content ?? []).map((c: any) => c.text ?? '').join('\n');
  const call = async (name: string, args: Record<string, unknown>, meta: Record<string, unknown> | null = META) =>
    textOf(await client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }));

  const CALLS: ReadonlyArray<[string, Record<string, unknown>]> = [
    ['run-command', { command: 'eval true' }],
    ['privileged-command', { command: 'eval true' }],
    ['sftp-upload', { remotePath: KEYS, content: 'k' }],
    ['sftp-upload-file', { remotePath: KEYS, localPath: 'local.txt' }],
  ];

  it.each(CALLS)('%s: refused without the marker, past the rules with it', async (name, args) => {
    expect(await call(name, args, null)).toMatch(DENIED);
    expect(ran).toEqual([]);
    // The stubbed connection has no SFTP, so an upload fails there, past the policy.
    expect(await call(name, args)).not.toMatch(/POLICY_DENIED/);
    if (!name.startsWith('sftp')) expect(ran).toHaveLength(1);
  });

  it('without PATCHBAY_SSH_HOST the marker is ignored', async () => {
    delete process.env.PATCHBAY_SSH_HOST;
    expect(await call('run-command', { command: 'eval true' })).toMatch(DENIED);
    expect(ran).toEqual([]);
  });

  it('the protection of the gateway\'s own files stays on every tool', async () => {
    const target = `${PROTECTED}/config/admin_locks.json`;
    for (const [name, args] of [
      ['run-command', { command: `rm ${target}` }],
      ['privileged-command', { command: `rm ${target}` }],
      ['sftp-upload', { remotePath: target, content: '{}' }],
    ] as const) {
      expect(await call(name, args), name).toMatch(/POLICY_DENIED: Refused by SSH rule "patchbay-protected-paths"/);
    }
    expect(ran).toEqual([]);
  });

  it('read-command with the marker still refuses anything that is not read-only', async () => {
    for (const command of ['eval true', 'reboot', 'touch /tmp/x']) {
      const text = await call('read-command', { command });
      expect(text, command).toMatch(/read-command only accepts read-only commands/);
    }
    expect(ran).toEqual([]);
  });

  it('one terminal session: the marker covers only the call that carries it', async () => {
    expect(await call('run-command', { command: 'eval true', session: 'work' })).not.toMatch(/POLICY_DENIED/);
    expect(ran).toEqual(['eval true']);
    expect(await call('run-command', { command: 'eval true', session: 'work' }, null)).toMatch(DENIED);
    expect(await call('run-command', { command: 'eval true', session: 'work' }, { [SSH_CALL_META_KEY]: { rulesOff: 'true' } })).toMatch(DENIED);
    expect(ran).toEqual(['eval true']);
  });
});
