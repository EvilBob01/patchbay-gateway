import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { registerTools } from '../../../src/tools/registry.js';
import { DEFAULT_RULES, PolicyEngine } from '../../../src/policy/engine.js';
import { RuleSetProvider } from '../../../src/patchbay/rule-set.js';
import { defaultsFromArgv } from '../../../src/cli.js';
import { makeProfile } from '../../fixtures/profile.js';

// Patchbay: every tool that reaches the host takes the fixed protection's decision from
// the same place, so the gatewayHost flag switches all of them together, live.

const FIXED = /POLICY_DENIED: Refused by SSH rule "patchbay-protected-paths"/;

let dir: string;
let rulesFile: string;
let ran: string[];
let client: Client;
let server: McpServer;

/** The flag in the file; the size differs per value, so each write is seen as a change. */
const setFlag = (gatewayHost: boolean) =>
  writeFileSync(rulesFile, JSON.stringify({ version: 1, defaults: {}, groups: {}, hosts: { box01: { gatewayHost } } }));

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'pb-gwhost-'));
  rulesFile = path.join(dir, 'ssh_rules.json');
  writeFileSync(path.join(dir, 'local.txt'), 'k');
  ran = [];
  const profile = makeProfile({ role: 'admin', name: 'dev', group: 'dev', approvalPolicy: 'auto' });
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
  const policy = new PolicyEngine(DEFAULT_RULES);
  policy.setRuleSet(new RuleSetProvider({ file: rulesFile, host: 'box01', protectedPaths: ['/var/lib/patchbay'], log: () => {} }));
  server = new McpServer({ name: 'test', version: '0.0.0' }, { capabilities: { tools: {}, resources: {} } });
  registerTools(server, registry, policy, { record: async () => {} } as any, { localPath: { transferRoot: dir } });
  client = new Client({ name: 'test-client', version: '0.0.0' }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
});

afterEach(async () => {
  await client.close();
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

const TARGET = '/var/lib/patchbay/config/admin_locks.json';
const CALLS: ReadonlyArray<[string, string, Record<string, unknown>]> = [
  ['a command', 'run-command', { command: `rm ${TARGET}` }],
  ['a session command', 'run-command', { command: `rm ${TARGET}`, session: 'work' }],
  ['a background session', 'open-session', { name: 'bg', type: 'background', command: `rm ${TARGET}` }],
  ['a sudo command', 'privileged-command', { command: `rm ${TARGET}` }],
  ['an SFTP upload', 'sftp-upload', { remotePath: TARGET, content: '{}' }],
  ['an SFTP file upload', 'sftp-upload-file', { remotePath: TARGET, localPath: 'local.txt' }],
];

const textOf = (result: any): string => (result.content ?? []).map((c: any) => c.text ?? '').join('\n');

describe('the gatewayHost flag at the tool layer', () => {
  it.each(CALLS)('%s: refused when flagged, not when unflagged, live', async (_label, name, args) => {
    const call = async () => textOf(await client.callTool({ name, arguments: args }));
    // No rules file yet: protected.
    expect(await call()).toMatch(FIXED);
    setFlag(false);
    // The stubbed connection has no SFTP, so an upload fails there, past the policy.
    expect(await call()).not.toMatch(/POLICY_DENIED/);
    if (!name.startsWith('sftp')) expect(ran).toHaveLength(1);
    ran = [];
    setFlag(true);
    expect(await call()).toMatch(FIXED);
    expect(ran).toEqual([]);
  });
});

describe('a custom write-path rule at the tool layer, on a host that is not the gateway', () => {
  const OWN = /POLICY_DENIED: Refused by SSH rule "app"/;
  const save = (enabled: boolean) => writeFileSync(rulesFile, JSON.stringify({
    version: 1, defaults: { custom: [{ id: 'app', kind: 'write-path', path: '/srv/app', label: 'app', enabled }] }, groups: {}, hosts: { box01: {} },
  }));
  it.each(CALLS)('%s: refused while the rule is on, not when it is off, live', async (_label, name, args) => {
    const mine = JSON.parse(JSON.stringify(args).replaceAll(TARGET, '/srv/app/x'));
    const call = async () => textOf(await client.callTool({ name, arguments: mine }));
    save(true);
    expect(await call()).toMatch(OWN);
    expect(ran).toEqual([]);
    save(false);
    expect(await call()).not.toMatch(/POLICY_DENIED/);
    save(true);
    expect(await call()).toMatch(OWN);
  });

  it('everyday reads run; a `cd` into the folder does not where the shell lasts', async () => {
    save(true);
    const call = async (name: string, args: Record<string, unknown>) => textOf(await client.callTool({ name, arguments: args }));
    for (const command of ['cd /srv/app && ls', 'cat /srv/app/x | head', 'sudo cat /srv/app/x', 'ls /srv/app 2>/dev/null']) {
      ran = [];
      expect(await call('run-command', { command }), command).not.toMatch(/POLICY_DENIED/);
      expect(ran, command).toEqual([command]);
    }
    for (const command of ['cat /srv/app/x', 'cd /srv/app && ls', "grep 'a' /srv/app/x | head"]) {
      ran = [];
      expect(await call('privileged-command', { command }), command).not.toMatch(/POLICY_DENIED/);
      expect(ran, command).toHaveLength(1);
    }
    ran = [];
    expect(await call('run-command', { command: 'cat /srv/app/x | head', session: 'work' })).not.toMatch(/POLICY_DENIED/);
    expect(ran).toHaveLength(1);
    ran = [];
    expect(await call('run-command', { command: 'cd /srv/app && ls', session: 'work' })).toMatch(OWN);
    expect(await call('run-command', { command: 'cd /srv; ls', session: 'work' })).toMatch(OWN);
    expect(await call('open-session', { name: 'bg', type: 'background', command: 'cd /srv/app && ls' })).toMatch(OWN);
    expect(await call('privileged-command', { command: 'cd /srv/app && touch x' })).toMatch(OWN);
    expect(ran).toEqual([]);
  });

  it('none of these reads pass the fixed protection', async () => {
    setFlag(true);
    for (const command of ['cd /var/lib/patchbay && ls', 'cat /var/lib/patchbay/x | head', 'sudo cat /var/lib/patchbay/x']) {
      expect(textOf(await client.callTool({ name: 'run-command', arguments: { command } })), command).toMatch(FIXED);
    }
    expect(textOf(await client.callTool({ name: 'privileged-command', arguments: { command: 'cat /var/lib/patchbay/x' } }))).toMatch(FIXED);
    expect(ran).toEqual([]);
  });
});
