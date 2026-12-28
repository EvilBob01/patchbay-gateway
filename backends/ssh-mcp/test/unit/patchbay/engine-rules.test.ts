import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_RULES, PolicyEngine } from '../../../src/policy/engine.js';
import { BUILTIN_RULE_IDS } from '../../../src/policy/classifier.js';
import { RuleSetProvider, type RulesFile } from '../../../src/patchbay/rule-set.js';
import { makeProfile } from '../../fixtures/profile.js';
import { PROTECTED_ANCESTOR_FORMS, PROTECTED_DODGE_FORMS, PROTECTED_EDIT_FORMS, PROTECTED_NEAR_MISSES, PROTECTED_QUOTED_DODGE_FORMS, PROTECTED_READ_FORMS } from '../policy/patchbay-triggers.js';

// Patchbay: findDenyMatch with an admin-controlled rule set installed.

const profile = makeProfile({ role: 'admin', name: 'dev', group: 'dev', approvalPolicy: 'auto' });
const SYSTEMD_TEE = 'echo x | tee /etc/systemd/system/evil.service';

const file = (over: Partial<RulesFile> = {}): RulesFile => ({ version: 1, defaults: {}, groups: {}, hosts: {}, ...over });
const engineWith = (rules: RulesFile, host = 'box01', protectedPaths: string[] = []) => {
  const engine = new PolicyEngine(DEFAULT_RULES);
  engine.setRuleSet(new RuleSetProvider({ rules, host, protectedPaths, log: () => {} }));
  return engine;
};
/** The same, with `box01` marked as the gateway's own machine: the fixed protection applies. */
const gatewayEngine = (rules: RulesFile, protectedPaths: string[]) =>
  engineWith({ ...rules, hosts: { ...rules.hosts, box01: { ...rules.hosts.box01, gatewayHost: true } } }, 'box01', protectedPaths);
const allOff = (): RulesFile => file({ defaults: { builtin: Object.fromEntries(BUILTIN_RULE_IDS.map((id) => [id, false])) } });

describe('engine with a rule set', () => {
  it('with all rules on, the /etc/systemd tee is refused with the Patchbay wording', () => {
    const result = engineWith(file()).evaluate(SYSTEMD_TEE, profile);
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('denylist');
    expect(result.reason).toBe(
      'Refused by SSH rule "write-etc-systemd" (from the default list): writing to /etc/systemd. ' +
      'The gateway admin can change this rule on the admin page (SSH rules tab) or in ssh_rules.json.',
    );
  });

  it('with write-etc-systemd off for this host, the same command reaches role/tier evaluation', () => {
    const rules = file({ hosts: { box01: { builtin: { 'write-etc-systemd': false } } } });
    const result = engineWith(rules).evaluate(SYSTEMD_TEE, profile);
    expect(result.decision === 'deny' && result.ruleId === 'denylist').toBe(false);
    // Another host in the same file still refuses it.
    expect(engineWith(rules, 'other').evaluate(SYSTEMD_TEE, profile).ruleId).toBe('denylist');
  });

  it('a remote-path write of a switched-off family is allowed, an enabled one is refused with its source', () => {
    const rules = file({ groups: { g: { builtin: { 'write-etc-cron': false } } }, hosts: { box01: { group: 'g' } } });
    const engine = engineWith(rules);
    const cron = engine.evaluate('sftp:upload --overwrite --bytes=1 --sha256=x /etc/cron.d/x', profile, { remotePath: '/etc/cron.d/x', remoteWrite: true });
    expect(cron.decision).toBe('allow');
    const keys = engine.evaluate('sftp:upload --overwrite --bytes=1 --sha256=x k', profile, { remotePath: '/root/.ssh/authorized_keys', remoteWrite: true });
    expect(keys.reason).toMatch(/^Refused by SSH rule "write-authorized-keys" \(from the default list\)/);
    // A path in two families: switching one off leaves the other.
    const both = engine.evaluate('sftp:upload x', profile, { remotePath: '/etc/cron.d/.ssh/authorized_keys', remoteWrite: true });
    expect(both.reason).toMatch(/"write-authorized-keys"/);
    // The same through a shell redirect: one target in two families.
    expect(engine.evaluate('echo k > /etc/cron.d/.ssh/authorized_keys', profile).reason).toMatch(/"write-authorized-keys"/);
  });

  it('fixed protection refuses writes under protected paths even with every rule off', () => {
    const engine = gatewayEngine(allOff(), ['/var/lib/patchbay']);
    const viaShell = engine.evaluate('echo x > /var/lib/patchbay/config/admin_locks.json', profile);
    expect(viaShell.decision).toBe('deny');
    expect(viaShell.reason).toContain('patchbay-protected-paths');
    expect(viaShell.reason).toContain('(/var/lib/patchbay)');
    expect(viaShell.reason).toContain('This rule cannot be switched off.');

    const viaSftp = engine.evaluate('sftp:upload --overwrite --bytes=1 --sha256=x f', profile, {
      remotePath: '/var/lib/patchbay/config/admin_locks.json', remoteWrite: true,
    });
    expect(viaSftp.decision).toBe('deny');
    expect(viaSftp.reason).toContain('patchbay-protected-paths');

    // The other readings: normalized and the Windows (case-insensitive) one.
    for (const target of ['/var/lib//patchbay/x', '/tmp/../var/lib/patchbay/x', '\\VAR\\LIB\\PATCHBAY\\x', '/var/lib/patchbay']) {
      expect(engine.evaluate('sftp:upload f', profile, { remotePath: target, remoteWrite: true }).reason, target).toContain('patchbay-protected-paths');
    }
    expect(engine.evaluate('cp a /var/lib/patchbay/', profile).reason).toContain('patchbay-protected-paths');
    expect(engine.evaluate('sh -c "tee /var/lib/patchbay/x"', profile).reason).toContain('patchbay-protected-paths');
    // A read of the same path is not a write.
    expect(engine.evaluate('sftp:download f', profile, { remotePath: '/var/lib/patchbay/x' }).decision).toBe('allow');
    expect(engine.evaluate('cat /var/lib/patchbay/config/admin_locks.json', profile).decision).toBe('allow');
  });

  it('fixed protection refuses edits and deletes that name no write target (R13), every other rule off', () => {
    const engine = gatewayEngine(allOff(), ['/var/lib/patchbay']);
    const forms = [
      ...PROTECTED_EDIT_FORMS,
      `python -c "open('/var/lib/patchbay/config/x','w')"`,
      `rm "/var/lib/patchbay/config/admin_locks.json"`,
      'rm /var/lib/pa"tch"bay/config/admin_locks.json',
      'rm /var/lib//patchbay/config/x',
      'rm /VAR/LIB/PATCHBAY/config/x',
      'echo $(rm /var/lib/patchbay/config/x)',
    ];
    for (const command of forms) {
      const result = engine.evaluate(command, profile);
      expect(result.decision, command).toBe('deny');
      expect(result.reason, command).toBe(
        'Refused by SSH rule "patchbay-protected-paths" (from the fixed gateway protection): writing to the gateway\'s own config, ' +
        'state or install folder (/var/lib/patchbay). This rule cannot be switched off.',
      );
    }
  });

  const FIXED = 'Refused by SSH rule "patchbay-protected-paths" (from the fixed gateway protection): writing to the gateway\'s own config, ' +
    'state or install folder (/var/lib/patchbay). This rule cannot be switched off.';

  it('a relative SFTP write that climbs is refused; plain relative and unprotected absolute are allowed (R15 A)', () => {
    const engine = gatewayEngine(allOff(), ['/var/lib/patchbay']);
    const upload = (remotePath: string) => engine.evaluate('sftp:upload f', profile, { remotePath, remoteWrite: true });
    for (const rp of ['../../var/lib/patchbay/config/admin_locks.json', '../x', 'a/../../b', '..\\x', 'up/var/lib/patchbay/x', '/var/lib']) {
      expect(upload(rp).reason, rp).toBe(FIXED);
    }
    for (const rp of ['upload/f', 'f', '/tmp/x', '/var/lib2/x', '/srv/data/f']) {
      expect(upload(rp).decision, rp).toBe('allow');
    }
    // A read of a climbing path is not a write.
    expect(engine.evaluate('sftp:download f', profile, { remotePath: '../../var/lib/patchbay/x' }).decision).toBe('allow');
  });

  it('non-read-only commands naming an ancestor of a protected folder are refused (R15 B)', () => {
    const engine = gatewayEngine(allOff(), ['/var/lib/patchbay']);
    for (const command of [...PROTECTED_ANCESTOR_FORMS, 'cd /var/lib', 'rm -rf /var/lib/', 'rm -rf /VAR/LIB', 'rm -rf "/var"', 'mv /var//lib /x']) {
      const result = engine.evaluate(command, profile);
      expect(result.reason, command).toBe(FIXED);
    }
    for (const command of ['ls /var', 'ls /var/lib', 'cat /var/lib/x', 'rm -rf /var/tmp/x', 'rm -rf /var/lib2', 'mv /var/libx /tmp']) {
      expect(engine.evaluate(command, profile).decision, command).toBe('allow');
    }
  });

  it('ANSI-C strings, attached option values and same-command climbs are refused (R16)', () => {
    const engine = gatewayEngine(allOff(), ['/var/lib/patchbay']);
    for (const command of PROTECTED_DODGE_FORMS) expect(engine.evaluate(command, profile).reason, command).toBe(FIXED);
    for (const command of PROTECTED_NEAR_MISSES) expect(engine.evaluate(command, profile).decision, command).toBe('allow');
    // Read-only commands naming the folder through a climb stay allowed. (`cat $'…'` does
    // not: upstream classes any `$` as not read-only, so the fixed rule refuses it.)
    expect(engine.evaluate('ls ../../var/lib', profile).decision).toBe('allow');
  });

  it('per-occurrence ANSI-C strings, cd behind prefixes and failed absolute cds are refused (R17)', () => {
    const engine = gatewayEngine(allOff(), ['/var/lib/patchbay']);
    for (const command of PROTECTED_QUOTED_DODGE_FORMS) expect(engine.evaluate(command, profile).reason, command).toBe(FIXED);
    expect(engine.evaluate('ls -/a/b/', profile).decision).toBe('allow');
    // Ruling R21: `$'` with a numeric escape is refused outright when the command is not
    // read-only. Acceptable collateral: a terminal colour code written to a file.
    expect(engine.evaluate("printf $'\\x1b[0m' > f", profile).reason).toBe(FIXED);
    expect(engine.evaluate("echo $'\\101' > f", profile).reason).toBe(FIXED);
    expect(engine.evaluate("touch $'\\u0041'", profile).reason).toBe(FIXED);
  });

  it('a command longer than 64 KiB is refused under the fixed rule when protected paths are set (R17)', () => {
    const engine = gatewayEngine(allOff(), ['/var/lib/patchbay', '/etc/patchbay']);
    const long = `echo ${'a'.repeat(64 * 1024)}`;
    expect(long.length).toBeGreaterThan(64 * 1024);
    const result = engine.evaluate(long, profile);
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('denylist');
    expect(result.reason).toBe(FIXED);
    // At the limit it is scanned as usual; without protected paths there is no limit.
    expect(engine.evaluate(`echo ${'a'.repeat(64 * 1024 - 5)}`, profile).decision).toBe('allow');
    expect(engineWith(allOff()).evaluate(long, profile).decision).toBe('allow');
  });

  describe('the fixed protection stays linear (R17)', () => {
    const n = 100 * 1024;
    const adversarial: Record<string, string> = {
      'option word of /a': 'rm -' + '/a'.repeat(n / 2),
      'read-only option word of /a': 'ls -' + '/a'.repeat(n / 2),
      '../ runs': 'rm ' + '../'.repeat(n / 3) + 'x',
      'many $\'': "rm " + "$'a' ".repeat(n / 5),
      'unterminated $\'': "rm $'" + 'a\\'.repeat(n / 2),
      'many cd': 'cd /tmp; '.repeat(n / 9) + 'rm x',
      'many relative cd': 'cd a; '.repeat(n / 6) + 'rm x y',
      'many =': 'rm ' + 'a='.repeat(n / 2),
    };
    for (const [label, command] of Object.entries(adversarial)) {
      it(`100 KB ${label} evaluates in under a second`, () => {
        const engine = gatewayEngine(allOff(), ['/var/lib/patchbay']);
        const start = performance.now();
        const result = engine.evaluate(command, profile);
        expect(performance.now() - start, label).toBeLessThan(1000);
        expect(result.reason, label).toBe(FIXED);
      });
    }
  });

  describe('a host not marked as the gateway (gatewayHost)', () => {
    const PROTECTED = ['/var/lib/patchbay'];
    const LONG = `echo ${'a'.repeat(64 * 1024)}`;
    const upload = (engine: PolicyEngine, remotePath: string) => engine.evaluate('sftp:upload f', profile, { remotePath, remoteWrite: true });
    const FIXED_ONLY = [
      'echo x > /var/lib/patchbay/config/admin_locks.json',
      'rm -rf /var/lib',
      'rm -rf ../../var/lib',
      "touch $'\\x41'",
      LONG,
      ...PROTECTED_EDIT_FORMS, ...PROTECTED_ANCESTOR_FORMS, ...PROTECTED_DODGE_FORMS, ...PROTECTED_QUOTED_DODGE_FORMS,
    ];

    it.each([
      ['no entry', {}],
      ['an entry without the flag', { box01: {} }],
      ['gatewayHost: false', { box01: { gatewayHost: false } }],
      ['only another host flagged', { box01: {}, other: { gatewayHost: true } }],
    ])('gets no fixed refusal: %s', (_label, hosts) => {
      const engine = engineWith({ ...allOff(), hosts }, 'box01', PROTECTED);
      for (const command of FIXED_ONLY) {
        expect(engine.evaluate(command, profile).decision, command.slice(0, 80)).toBe('allow');
      }
      for (const rp of ['/var/lib/patchbay/x', '/var/lib', '../../var/lib/patchbay/x', '../x']) {
        expect(upload(engine, rp).decision, rp).toBe('allow');
      }
    });

    it('a flagged host refuses every one of them', () => {
      const engine = gatewayEngine(allOff(), PROTECTED);
      for (const command of FIXED_ONLY) expect(engine.evaluate(command, profile).reason, command.slice(0, 80)).toBe(FIXED);
      for (const rp of ['/var/lib/patchbay/x', '/var/lib', '../../var/lib/patchbay/x', '../x']) {
        expect(upload(engine, rp).reason, rp).toBe(FIXED);
      }
    });

    it('keeps its other rules, custom ones on the same path included', () => {
      const rules = file({
        defaults: { custom: [{ id: 'mine', kind: 'write-path', path: '/var/lib/patchbay', label: 'my own rule', enabled: true }] },
        hosts: { box01: { builtin: { mkfs: false } } },
      });
      const engine = engineWith(rules, 'box01', PROTECTED);
      expect(engine.evaluate('echo x > /var/lib/patchbay/x', profile).reason).toMatch(/^Refused by SSH rule "mine"/);
      expect(upload(engine, '/var/lib/patchbay/x').reason).toMatch(/^Refused by SSH rule "mine"/);
      expect(engine.evaluate(SYSTEMD_TEE, profile).reason).toMatch(/^Refused by SSH rule "write-etc-systemd"/);
      expect(engine.evaluate('mkfs.ext4 /dev/sdb1', profile).ruleId).not.toBe('denylist');
    });
  });

  it('one evaluation reads the rule set once, so a reload cannot mix two of them', () => {
    const provider = new RuleSetProvider({ rules: file({ hosts: { box01: { gatewayHost: true } } }), host: 'box01', protectedPaths: ['/var/lib/patchbay'], log: () => {} });
    const snapshot = vi.spyOn(provider, 'snapshot');
    const engine = new PolicyEngine(DEFAULT_RULES);
    engine.setRuleSet(provider);
    for (const [command, resource] of [
      ['ls /', {}],
      [`echo ${'a'.repeat(64 * 1024)}`, {}],
      ['rm /tmp/x', {}],
      ['sftp:upload f', { remotePath: '/tmp/x', remoteWrite: true }],
    ] as const) {
      snapshot.mockClear();
      engine.evaluate(command, profile, resource);
      expect(snapshot, command.slice(0, 40)).toHaveBeenCalledTimes(1);
    }
  });

  it('the root-naming built-ins are refused with protected paths set when their rule is on', () => {
    const engine = gatewayEngine(file(), ['/var/lib/patchbay']);
    for (const command of ['rm -rf /', 'chown -R nobody /', 'chmod -R 777 /']) {
      expect(engine.evaluate(command, profile).decision, command).toBe('deny');
    }
  });

  it('ancestors of a Windows protected path', () => {
    const engine = gatewayEngine(allOff(), ['C:\\ProgramData\\Patchbay']);
    expect(engine.evaluate('rmdir /s /q C:\\ProgramData', profile).reason).toContain('patchbay-protected-paths');
    expect(engine.evaluate('del c:\\programdata\\patchbay\\x', profile).reason).toContain('patchbay-protected-paths');
    expect(engine.evaluate('del C:\\Temp\\x', profile).decision).toBe('allow');
  });

  it('read-only commands on the protected folder stay allowed', () => {
    const engine = gatewayEngine(file(), ['/var/lib/patchbay']);
    for (const command of [...PROTECTED_READ_FORMS, 'stat /var/lib/patchbay/config/admin_locks.json']) {
      const result = engine.evaluate(command, profile);
      expect(result.reason ?? '', command).not.toContain('patchbay-protected-paths');
      expect(result.decision, command).toBe('allow');
    }
    // Commands that do not name the folder are untouched by the fixed protection.
    expect(engine.evaluate('rm /tmp/x', profile).decision).toBe('allow');
  });

  it('custom write-path rules use the strict check: rm is refused without a write target', () => {
    const rules = file({ defaults: { custom: [{ id: 'protect-backups', kind: 'write-path', path: '/srv/backup', label: 'writes to /srv/backup', enabled: true }] } });
    expect(engineWith(rules).evaluate('rm /srv/backup/a', profile).reason).toMatch(/^Refused by SSH rule "protect-backups" \(from the default list\)/);
  });

  it('fixed protection comes before the built-ins', () => {
    const result = gatewayEngine(file(), ['/etc/systemd']).evaluate(SYSTEMD_TEE, profile);
    expect(result.reason).toContain('patchbay-protected-paths');
  });

  it('custom command rule refuses terraform destroy', () => {
    const rules = file({ defaults: { custom: [{ id: 'no-terraform-destroy', kind: 'command', pattern: '^terraform\\s+destroy', label: 'terraform destroy', enabled: true }] } });
    const result = engineWith(rules).evaluate('terraform destroy -auto-approve', profile);
    expect(result.decision).toBe('deny');
    expect(result.ruleId).toBe('denylist');
    expect(result.reason).toBe(
      'Refused by SSH rule "no-terraform-destroy" (from the default list): terraform destroy. ' +
      'The gateway admin can change this rule on the admin page (SSH rules tab) or in ssh_rules.json.',
    );
    expect(engineWith(rules).evaluate('terraform plan', profile).decision).toBe('allow');
    const off = file({ ...rules, hosts: { box01: { custom: [{ id: 'no-terraform-destroy', enabled: false }] } } });
    expect(engineWith(off).evaluate('terraform destroy -auto-approve', profile).decision).toBe('allow');
  });

  it('custom write-path refuses cp into /srv/backup', () => {
    const rules = file({ groups: { g: { custom: [{ id: 'protect-backups', kind: 'write-path', path: '/srv/backup', label: 'writes to /srv/backup', enabled: true }] } }, hosts: { box01: { group: 'g' } } });
    const engine = engineWith(rules);
    const result = engine.evaluate('cp /etc/hosts /srv/backup/hosts', profile);
    expect(result.decision).toBe('deny');
    expect(result.reason).toBe(
      'Refused by SSH rule "protect-backups" (from group "g"): writes to /srv/backup. ' +
      'The gateway admin can change this rule on the admin page (SSH rules tab) or in ssh_rules.json.',
    );
    expect(engine.evaluate('sftp:upload f', profile, { remotePath: '/srv/backup/x', remoteWrite: true }).reason).toContain('"protect-backups"');
    // Copying out is not read-only, so it is refused too; reading is not.
    expect(engine.evaluate('cp /srv/backup/hosts /tmp/x', profile).reason).toContain('"protect-backups"');
    expect(engine.evaluate('cat /srv/backup/hosts', profile).decision).toBe('allow');
    // Not in the group: not applied.
    expect(engineWith(rules, 'other').evaluate('cp /etc/hosts /srv/backup/hosts', profile).decision).toBe('allow');
  });

  it('the operator [policy].denylist still applies after the rule set', () => {
    const engine = new PolicyEngine({ ...DEFAULT_RULES, denylist: ['^terraform'] });
    engine.setRuleSet(new RuleSetProvider({ rules: allOff(), host: 'box01', log: () => {} }));
    expect(engine.evaluate('terraform plan', profile).reason).toMatch(/\[policy\]\.denylist/);
    expect(engine.evaluate('reboot', profile).decision).not.toBe('deny');
  });

  it('no provider: upstream wording unchanged', () => {
    const engine = new PolicyEngine(DEFAULT_RULES);
    const result = engine.evaluate(SYSTEMD_TEE, profile);
    expect(result.reason).toContain('This list cannot be switched off');
    expect(result.reason).toMatch(/^Command matches a built-in never-allowed rule: writing to \/etc\/systemd\./);
    engine.setRuleSet(new RuleSetProvider({ rules: file(), host: 'box01', log: () => {} }));
    engine.setRuleSet(null);
    expect(engine.evaluate(SYSTEMD_TEE, profile).reason).toBe(result.reason);
  });
});
