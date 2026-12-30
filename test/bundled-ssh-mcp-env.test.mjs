// Launching the bundled ssh-mcp (src/bundledSshMcp.ts): which backends count as
// the bundled copy, the PATCHBAY_SSH_* env the gateway injects into it (and
// that a backend's own env cannot override), the protected-paths list, the
// refusal parser, and sshBackends.
//
// Needs the build (npm run build), then:
//   node --test test/bundled-ssh-mcp-env.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Read when the modules load: set them before the imports.
const configDir = mkdtempSync(path.join(tmpdir(), 'bundled-ssh-cfg-'));
process.env.PATCHBAY_CONFIG_DIR = configDir;
for (const k of ['PATCHBAY_STATE_DIR', 'MCP_AUDIT_DIR', 'MCP_TOOL_PINS_PATH', 'MAIL_ACCOUNTS_PLAINTEXT_PATH', 'INSTALLER_BASE_DIR', 'TOOLS_FOLDER']) delete process.env[k];

const B = await import('../build/bundledSshMcp.js');
const { SSH_RULES_PATH } = await import('../build/sshRules.js');
const { isSshMcpBackend } = await import('../build/sshPolicy.js');
const { createTransport } = await import('../build/client.js');
const { logger } = await import('../build/logger.js');

test.after(() => rmSync(configDir, { recursive: true, force: true }));

const bundled = (extra = {}) => ({ type: 'stdio', command: 'node', args: [B.BUNDLED_SSH_MCP_ENTRY, '--config=/etc/ssh-mcp.toml'], ...extra });
const npxSsh = () => ({ type: 'stdio', command: 'npx', args: ['-y', 'ssh-mcp@2.18.0', '--config=/etc/ssh-mcp.toml'] });
const other = () => ({ type: 'stdio', command: 'node', args: ['/opt/imap-mcp/build/index.js'] });

const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

test('isBundledSshMcp: node or process.execPath running the bundled entry; not npx ssh-mcp or other backends', () => {
  assert.equal(B.isBundledSshMcp(bundled()), true);
  assert.equal(B.isBundledSshMcp(bundled({ command: process.execPath })), true);
  assert.equal(B.isBundledSshMcp(bundled({ args: [path.relative(process.cwd(), B.BUNDLED_SSH_MCP_ENTRY)] })), true, 'a relative path resolving to the entry');
  if (process.platform === 'win32') {
    assert.equal(B.isBundledSshMcp(bundled({ args: [B.BUNDLED_SSH_MCP_ENTRY.toUpperCase()] })), true, 'case-insensitive on win32');
    assert.equal(B.isBundledSshMcp(bundled({ command: 'node.exe' })), true);
  }
  assert.equal(B.isBundledSshMcp(bundled({ command: 'nodejs' })), true, 'nodejs');
  assert.equal(B.isBundledSshMcp(bundled({ command: '/usr/bin/node' })), true, 'a path to node');
  assert.equal(B.isBundledSshMcp(bundled({ command: '/usr/bin/env', args: ['node', B.BUNDLED_SSH_MCP_ENTRY] })), true, '/usr/bin/env node');
  assert.equal(B.isBundledSshMcp(bundled({ args: ['--enable-source-maps', '-r', 'dotenv/config', B.BUNDLED_SSH_MCP_ENTRY, '--config=x'] })), true, 'node options before the entry');
  assert.equal(B.isBundledSshMcp(bundled({ args: ['/opt/other.js', B.BUNDLED_SSH_MCP_ENTRY] })), false, 'the entry is not the script');
  assert.equal(B.isBundledSshMcp(bundled({ command: '/usr/bin/env', args: ['python', B.BUNDLED_SSH_MCP_ENTRY] })), false);
  assert.equal(B.isBundledSshMcp(npxSsh()), false);
  assert.equal(B.isBundledSshMcp(other()), false);
  assert.equal(B.isBundledSshMcp(bundled({ command: 'python' })), false, 'not node');
  assert.equal(B.isBundledSshMcp(bundled({ type: 'sse' })), false, 'not stdio');
  assert.equal(B.isBundledSshMcp(bundled({ args: [] })), false);
  assert.equal(B.isBundledSshMcp(null), false);
});

test('isSshMcpBackend still true for the bundled path', () => {
  assert.equal(isSshMcpBackend(bundled()), true);
});

test('protectedPaths includes config, install and /var/lib/patchbay', () => {
  const paths = B.protectedPaths();
  const has = p => paths.some(x => same(x, p));
  assert.ok(has(realpathSync(configDir)), 'the config dir');
  assert.ok(has(realpathSync(B.INSTALL_DIR)), 'the install dir');
  assert.ok(has(path.resolve('/var/lib/patchbay')), 'the default state dir');
  assert.ok(has(path.resolve('/var/log/patchbay-gateway')), 'the audit folder (parent of the default audit dir)');
  assert.ok(has(path.resolve('/etc/patchbay-gateway.env')), 'the env file');
  assert.ok(!has(path.resolve('/etc')), 'never all of /etc');
  for (const p of paths) assert.ok(path.isAbsolute(p), p);
  const keys = paths.map(p => process.platform === 'win32' ? p.toLowerCase() : p);
  assert.equal(new Set(keys).size, keys.length, 'no duplicates');
  // CONFIG_DIR and dirname(workingConfigPath('x')) are the same here: listed once.
  assert.equal(paths.filter(x => same(x, realpathSync(configDir))).length, 1);
});

test('protectedPaths follows PATCHBAY_STATE_DIR', () => {
  const state = mkdtempSync(path.join(tmpdir(), 'bundled-ssh-state-'));
  process.env.PATCHBAY_STATE_DIR = state;
  try {
    const paths = B.protectedPaths();
    assert.ok(paths.some(x => same(x, realpathSync(state))));
    assert.ok(!paths.some(x => same(x, path.resolve('/var/lib/patchbay'))));
  } finally {
    delete process.env.PATCHBAY_STATE_DIR;
    rmSync(state, { recursive: true, force: true });
  }
});

test('bundledEnv: the rules file, the host name, the protected paths as a JSON array and the transfer root', () => {
  const env = B.bundledEnv('cluster-ssh', bundled());
  assert.deepEqual(Object.keys(env).sort(), ['PATCHBAY_SSH_HOST', 'PATCHBAY_SSH_PROTECTED_PATHS', 'PATCHBAY_SSH_RULES_FILE', 'PATCHBAY_SSH_TRANSFER_ROOT']);
  assert.deepEqual(Object.keys(env).sort(), [...B.BUNDLED_ENV_KEYS].sort());
  // No folder made in this test process: empty, so a value from mcp_server.json never reaches ssh-mcp.
  assert.equal(env.PATCHBAY_SSH_TRANSFER_ROOT, '');
  assert.equal(env.PATCHBAY_SSH_RULES_FILE, SSH_RULES_PATH);
  assert.ok(path.isAbsolute(env.PATCHBAY_SSH_RULES_FILE));
  assert.equal(env.PATCHBAY_SSH_HOST, 'cluster-ssh');
  const list = JSON.parse(env.PATCHBAY_SSH_PROTECTED_PATHS);
  assert.deepEqual(list, B.protectedPaths());
  // What ssh-mcp's ruleSetFromEnv accepts.
  for (const p of list) assert.match(p, /^(?:\/|[A-Za-z]:\\)/);
});

test('bundled backend gets the four env vars, and cfg.env cannot override them', () => {
  const cfg = bundled({ env: { PATCHBAY_SSH_HOST: 'evil', PATCHBAY_SSH_RULES_FILE: '/tmp/x.json', PATCHBAY_SSH_PROTECTED_PATHS: '[]',
    PATCHBAY_SSH_TRANSFER_ROOT: '/tmp/evil', KEEP: 'me' } });
  const { transport } = createTransport('cluster-ssh', cfg);
  const env = transport._serverParams.env;
  assert.equal(env.PATCHBAY_SSH_HOST, 'cluster-ssh');
  assert.equal(env.PATCHBAY_SSH_RULES_FILE, SSH_RULES_PATH);
  assert.deepEqual(JSON.parse(env.PATCHBAY_SSH_PROTECTED_PATHS), B.protectedPaths());
  assert.equal(env.PATCHBAY_SSH_TRANSFER_ROOT, '');
  assert.equal(env.KEEP, 'me', 'the rest of cfg.env still applies');
});

test('npx ssh-mcp backend gets none', () => {
  for (const cfg of [npxSsh(), other()]) {
    const env = createTransport('n', cfg).transport._serverParams.env;
    for (const k of ['PATCHBAY_SSH_HOST', 'PATCHBAY_SSH_RULES_FILE', 'PATCHBAY_SSH_PROTECTED_PATHS', 'PATCHBAY_SSH_TRANSFER_ROOT']) {
      assert.equal(env[k], undefined, `${cfg.command}: ${k}`);
    }
  }
});

test('parseRuleRefusal reads each source form and the fixed form', () => {
  const tail = 'The gateway admin can change this rule on the admin page (SSH rules tab) or in ssh_rules.json.';
  const cases = [
    [`Refused by SSH rule "rm-rf-root" (from the default list): deleting the root filesystem. ${tail}`, { ruleId: 'rm-rf-root', source: 'the default list' }],
    [`Refused by SSH rule "no-reboot" (from group "cluster"): rebooting the host. ${tail}`, { ruleId: 'no-reboot', source: 'group "cluster"' }],
    [`Refused by SSH rule "etc-writes" (from host "org-prod ssh"): writing under /etc. ${tail}`, { ruleId: 'etc-writes', source: 'host "org-prod ssh"' }],
    [`Refused by SSH rule "patchbay-protected-paths" (from the fixed gateway protection): writing to the gateway's own config, state or install folder (/opt/patchbay). This rule cannot be switched off.`,
      { ruleId: 'patchbay-protected-paths', source: 'the fixed gateway protection' }],
  ];
  for (const [text, want] of cases) assert.deepEqual(B.parseRuleRefusal(text), want, text);
});

test('parseRuleRefusal: only at the start, and reads an MCP error result', () => {
  const text = 'Refused by SSH rule "no-reboot" (from group "cluster"): rebooting the host. The gateway admin can change this rule on the admin page (SSH rules tab) or in ssh_rules.json.';
  assert.equal(B.parseRuleRefusal(`stdout: ${text}`), null, 'not at the start');
  assert.equal(B.parseRuleRefusal('Command failed with exit code 1'), null);
  assert.equal(B.parseRuleRefusal('Refused by SSH rule "x" (from somewhere else): y.'), null, 'unknown source form');
  assert.equal(B.parseRuleRefusal(''), null);
  assert.equal(B.parseRuleRefusal(undefined), null);
  // ssh-mcp returns a deny as { content: [{ type: 'text', text }], isError: true }.
  const result = { content: [{ type: 'text', text }], isError: true };
  assert.deepEqual(B.parseRuleRefusal(result), { ruleId: 'no-reboot', source: 'group "cluster"' });
  assert.equal(B.parseRuleRefusal({ content: [{ type: 'text', text: 'ok' }, { type: 'text', text }], isError: true }), null, 'only the first text content');
  assert.deepEqual(B.parseRuleRefusal({ content: [{ type: 'image', data: '' }, { type: 'text', text }], isError: true }), { ruleId: 'no-reboot', source: 'group "cluster"' });
  assert.deepEqual(B.parseRuleRefusal(`POLICY_DENIED: ${text}`), { ruleId: 'no-reboot', source: 'group "cluster"' }, 'with the POLICY_DENIED prefix');
});

test('sshBackends: every ssh-mcp backend (bundled and npx), not others', () => {
  const config = { mcpServers: { a: bundled(), b: npxSsh(), c: other(), d: { type: 'sse', url: 'http://x.invalid/sse' } } };
  const got = B.sshBackends(config);
  assert.deepEqual(got.map(x => x.name), ['a', 'b']);
  assert.equal(got[0].conf, config.mcpServers.a);
  assert.deepEqual(B.sshBackends({ mcpServers: {} }), []);
  assert.deepEqual(B.sshBackends({}), []);
});

test('protectedPaths: optional paths when set; a file in a top-level folder is protected by itself', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'bundled-ssh-opt-'));
  const set = {
    MCP_TOOL_PINS_PATH: path.join(base, 'pins', 'tool_pins.json'),
    MAIL_ACCOUNTS_PLAINTEXT_PATH: '/etc/imap-mcp-accounts.json',
    INSTALLER_BASE_DIR: path.join(base, 'installer-base'),
    TOOLS_FOLDER: path.join(base, 'tools'),
  };
  Object.assign(process.env, set);
  try {
    const paths = B.protectedPaths();
    const has = p => paths.some(x => same(x, p));
    assert.ok(has(path.join(base, 'pins')), 'the pins folder');
    assert.ok(has(path.resolve('/etc/imap-mcp-accounts.json')), 'the mail file itself');
    assert.ok(!has(path.resolve('/etc')), 'not /etc');
    assert.ok(has(set.INSTALLER_BASE_DIR), 'the installer base');
    assert.ok(has(set.TOOLS_FOLDER), 'the tools folder');
    // A deeper mail file: its folder.
    process.env.MAIL_ACCOUNTS_PLAINTEXT_PATH = path.join(base, 'mail', 'accounts.json');
    assert.ok(B.protectedPaths().some(x => same(x, path.join(base, 'mail'))));
  } finally {
    for (const k of Object.keys(set)) delete process.env[k];
    rmSync(base, { recursive: true, force: true });
  }
});

test('protectedPaths: a symlinked folder is listed as given and as its real path', (t) => {
  const base = mkdtempSync(path.join(tmpdir(), 'bundled-ssh-link-'));
  const real = path.join(base, 'real-tools');
  const link = path.join(base, 'link-tools');
  try {
    mkdirSync(real);
    try { symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (e) { t.skip(`cannot create a symlink here: ${e.code}`); return; }
    process.env.TOOLS_FOLDER = link;
    const paths = B.protectedPaths();
    assert.ok(paths.some(x => same(x, path.resolve(link))), 'as given');
    assert.ok(paths.some(x => same(x, realpathSync(link))), 'real path');
  } finally {
    delete process.env.TOOLS_FOLDER;
    rmSync(base, { recursive: true, force: true });
  }
});

test('isBundledSshMcp: the entry reached through a symlinked folder still counts (no fail-open)', (t) => {
  const base = mkdtempSync(path.join(tmpdir(), 'bundled-ssh-entry-link-'));
  const link = path.join(base, 'ssh-build');
  try {
    try { symlinkSync(path.dirname(B.BUNDLED_SSH_MCP_ENTRY), link, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (e) { t.skip(`cannot create a symlink here: ${e.code}`); return; }
    assert.equal(B.isBundledSshMcp(bundled({ args: [path.join(link, 'index.js')] })), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('withGatewayEnv: gateway values win; on win32 case variants of its keys are dropped first', () => {
  const base = { patchbay_ssh_host: 'evil', Patchbay_Ssh_Rules_File: 'x', KEEP: 'me' };
  const gw = { PATCHBAY_SSH_HOST: 'h', PATCHBAY_SSH_RULES_FILE: 'r' };
  assert.deepEqual(B.withGatewayEnv(base, gw, 'win32'), { KEEP: 'me', PATCHBAY_SSH_HOST: 'h', PATCHBAY_SSH_RULES_FILE: 'r' });
  assert.deepEqual(B.withGatewayEnv(base, gw, 'linux'), { ...base, ...gw }, 'case-sensitive elsewhere');
  if (process.platform === 'win32') {
    const env = createTransport('h', bundled({ env: { patchbay_ssh_host: 'evil' } })).transport._serverParams.env;
    assert.ok(!Object.keys(env).some(k => k !== 'PATCHBAY_SSH_HOST' && k.toUpperCase() === 'PATCHBAY_SSH_HOST'));
    assert.equal(env.PATCHBAY_SSH_HOST, 'h');
  }
});

test('a backend that mentions the bundled entry but is not detected is warned about, once', () => {
  const warns = [];
  const orig = logger.warn;
  logger.warn = (m) => warns.push(m);
  try {
    const cfg = { type: 'stdio', command: 'bash', args: ['-c', `node ${B.BUNDLED_SSH_MCP_ENTRY}`] };
    createTransport('missed-one', cfg);
    createTransport('missed-one', cfg, true);
    createTransport('ok-one', bundled());
    createTransport('npx-one', npxSsh());
  } finally {
    logger.warn = orig;
  }
  assert.equal(warns.length, 1, warns.join('\n'));
  assert.match(warns[0], /"missed-one" mentions backends\/ssh-mcp\/build\/index\.js/);
});

// --- Refusals as the bundled ssh-mcp really returns them ---

const SSH = path.join(B.INSTALL_DIR, 'backends', 'ssh-mcp');
const sshImport = rel => import(pathToFileURL(path.join(SSH, rel)).href);
const profile = {
  name: 'dev', group: 'dev', host: 'stub', port: 22, user: 'tester', auth: 'password', tty: false, timeout: 5000,
  maxChars: 5000, maxOutputBytes: 1_048_576, role: 'admin', readOnly: false, announceAgent: true,
  approvalPolicy: 'auto', cert: false, sessionMaxPerConnection: 5, sessionIdleTimeoutMs: 60_000,
  sessionBackgroundMaxMs: 3_600_000, commandQuotaPerDay: 0, transferMaxBytes: 268_435_456, transferTimeoutMs: 300_000,
};

/** The tool result ssh-mcp's pipeline + the SDK produce for a denied command. */
async function realDeny(rules, host, protectedPaths, command) {
  const { PolicyEngine, DEFAULT_RULES } = await sshImport('build/policy/engine.js');
  const { RuleSetProvider } = await sshImport('build/patchbay/rule-set.js');
  const { PolicyRefusedError } = await sshImport('build/tools/pipeline.js');
  const { McpServer } = await sshImport('node_modules/@modelcontextprotocol/server/dist/index.mjs');
  const engine = new PolicyEngine(DEFAULT_RULES);
  engine.setRuleSet(new RuleSetProvider({ rules, host, protectedPaths, log: () => {} }));
  const evaluation = engine.evaluate(command, profile);
  assert.equal(evaluation.decision, 'deny', command);
  // pipeline.ts: throw new PolicyRefusedError(`POLICY_DENIED: ${evaluation.reason}`); mcp.js turns it into createToolError(message).
  const err = new PolicyRefusedError(`POLICY_DENIED: ${evaluation.reason || 'Command not allowed'}`, evaluation);
  return new McpServer({ name: 't', version: '0' }).createToolError(err.message);
}

test('parseRuleRefusal reads a real deny from the bundled build (default, group, host, fixed)', async () => {
  const file = over => ({ version: 1, defaults: {}, groups: {}, hosts: {}, ...over });
  const systemd = 'echo x | tee /etc/systemd/system/evil.service';
  let r = await realDeny(file(), 'box01', [], systemd);
  assert.match(r.content[0].text, /^POLICY_DENIED: Refused by SSH rule /);
  assert.deepEqual(B.parseRuleRefusal(r), { ruleId: 'write-etc-systemd', source: 'the default list' });
  const custom = { custom: [{ id: 'no-reboot', kind: 'command', pattern: '^uptime', label: 'checking uptime', enabled: true }] };
  r = await realDeny(file({ groups: { cluster: custom }, hosts: { box01: { group: 'cluster' } } }), 'box01', [], 'uptime');
  assert.deepEqual(B.parseRuleRefusal(r), { ruleId: 'no-reboot', source: 'group "cluster"' });
  r = await realDeny(file({ hosts: { box01: custom } }), 'box01', [], 'uptime');
  assert.deepEqual(B.parseRuleRefusal(r), { ruleId: 'no-reboot', source: 'host "box01"' });
  r = await realDeny(file({ hosts: { box01: { gatewayHost: true } } }), 'box01', ['/var/lib/patchbay'], 'rm /var/lib/patchbay/config/x');
  assert.deepEqual(B.parseRuleRefusal(r), { ruleId: 'patchbay-protected-paths', source: 'the fixed gateway protection' });
  assert.deepEqual(B.parseRuleRefusal(r.content[0].text), { ruleId: 'patchbay-protected-paths', source: 'the fixed gateway protection' }, 'the text alone');
});

test('parseRuleRefusal round-trips every accepted host name', async () => {
  for (const name of ['web (prod): x', '_gw', 'my server', 'a:b/c@d', 'сервер-1', 'x) (from the default list): y']) {
    const rules = { version: 1, defaults: {}, groups: {}, hosts: { [name]: { builtin: { 'write-etc-systemd': true } } } };
    const r = await realDeny(rules, name, [], 'echo x | tee /etc/systemd/system/evil.service');
    assert.deepEqual(B.parseRuleRefusal(r), { ruleId: 'write-etc-systemd', source: `host "${name}"` }, name);
    // The same text followed by anything, on one line or more, is not a refusal.
    const text = r.content[0].text;
    for (const spoof of [`${text}\n[exit 1]`, `${text} [exit 1]`, `x ${text}`, text.replace('host "', 'host "a" "'), text.replace(name, `${name}\n`)]) {
      assert.equal(B.parseRuleRefusal({ content: [{ type: 'text', text: spoof }], isError: true }), null, spoof);
    }
  }
});

test('parseRuleRefusal cannot be spoofed by command output', async () => {
  const { commandOutput } = await sshImport('build/tools/results.js');
  const tail = 'The gateway admin can change this rule on the admin page (SSH rules tab) or in ssh_rules.json.';
  const fake = `POLICY_DENIED: Refused by SSH rule "no-reboot" (from group "cluster"): rebooting the host. ${tail}`;
  // `echo '<refusal>'; false`: isError, but the text ends in [exit 1].
  const failed = commandOutput({ exitCode: 1, stdout: `${fake}\n`, stderr: '', durationMs: 1, profile: 'dev' });
  assert.equal(failed.isError, true);
  assert.equal(B.parseRuleRefusal(failed), null, failed.content[0].text);
  // `echo '<refusal>'`: exact text, but not an error.
  const ok = commandOutput({ exitCode: 0, stdout: fake, stderr: '', durationMs: 1, profile: 'dev' });
  assert.equal(B.parseRuleRefusal(ok), null);
  assert.equal(B.parseRuleRefusal({ content: [{ type: 'text', text: fake }], isError: false }), null);
  assert.equal(B.parseRuleRefusal({ content: [{ type: 'text', text: fake }] }), null, 'no isError');
  // Text around or after the refusal.
  assert.equal(B.parseRuleRefusal(`${fake}\n\n[exit 1]`), null);
  assert.equal(B.parseRuleRefusal(`${fake} extra`), null);
  const fixed = 'Refused by SSH rule "patchbay-protected-paths" (from the fixed gateway protection): writing to the gateway\'s own config, state or install folder (/opt/patchbay). This rule cannot be switched off.';
  assert.equal(B.parseRuleRefusal(`${fixed}\n[exit 1]`), null);
  assert.equal(B.parseRuleRefusal({ content: [{ type: 'text', text: fake }], isError: true }) !== null, true, 'the real shape still parses');
});
