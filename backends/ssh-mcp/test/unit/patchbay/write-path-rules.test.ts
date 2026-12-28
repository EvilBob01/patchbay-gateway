import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_RULES, PolicyEngine } from '../../../src/policy/engine.js';
import { BUILTIN_RULE_IDS } from '../../../src/policy/classifier.js';
import { MAX_SCANNED_COMMAND, protectedHitInCommand } from '../../../src/patchbay/protected-text.js';
import { RuleSetProvider, prefixMatcher, validateRulesFile, type CustomRule, type RulesFile } from '../../../src/patchbay/rule-set.js';
import { makeProfile } from '../../fixtures/profile.js';
import {
  PROTECTED_ANCESTOR_FORMS, PROTECTED_DODGE_FORMS, PROTECTED_EDIT_FORMS, PROTECTED_NEAR_MISSES, PROTECTED_PATH,
  PROTECTED_QUOTED_DODGE_FORMS, PROTECTED_READ_FORMS, PROTECTED_TRIGGER,
} from '../policy/patchbay-triggers.js';

// Patchbay: custom `write-path` rules use the fixed protection's strict path check, on
// every host where the rule is on, under the rule's own id and wording.

const profile = makeProfile({ role: 'admin', name: 'dev', group: 'dev', approvalPolicy: 'auto' });
const ALL_BUILTINS_OFF = Object.fromEntries(BUILTIN_RULE_IDS.map((id) => [id, false]));
const pathRule = (id: string, target: string, enabled = true): CustomRule =>
  ({ id, kind: 'write-path', path: target, label: `writes to ${id}`, enabled });
/** Every built-in off, so only the write-path rules (and the fixed protection) can refuse. */
const file = (custom: CustomRule[], over: Partial<RulesFile> = {}): RulesFile =>
  ({ version: 1, defaults: { builtin: ALL_BUILTINS_OFF, custom }, groups: {}, hosts: {}, ...over });
const engineWith = (rules: RulesFile, host = 'web01', protectedPaths: string[] = []) => {
  const engine = new PolicyEngine(DEFAULT_RULES);
  engine.setRuleSet(new RuleSetProvider({ rules, host, protectedPaths, log: () => {} }));
  return engine;
};
const refusal = (id: string, from = 'the default list') =>
  `Refused by SSH rule "${id}" (from ${from}): writes to ${id}. ` +
  'The gateway admin can change this rule on the admin page (SSH rules tab) or in ssh_rules.json.';
const run = (engine: PolicyEngine, command: string) => engine.evaluate(command, profile);
const upload = (engine: PolicyEngine, remotePath: string) =>
  engine.evaluate('sftp:upload f', profile, { remotePath, remoteWrite: true });

const WRITES = [
  'rm /srv/app/x',
  'rm -rf /srv/app',
  'rm -rf /srv',
  'rm -rf /',
  "sed -i 's/a/b/' /srv/app/conf",
  'mv /srv/app/x /tmp/x',
  'mv /tmp/x /srv/app/x',
  'echo x | tee /srv/app/x',
  'echo x > /srv/app/x',
  'cp /tmp/x /srv/app/',
  'chmod 600 /srv/app/x',
  'cd /srv/app && rm x',
  'cd /srv && rm -r app',
  'cd /tmp && rm -rf ../srv/app',
  'rm -rf ../../srv/app',
  'cd .. && rm -r srv/app',
  "rm $'/srv/app/x'",
  "touch $'\\x41'",
];
const READS = ['cat /srv/app/x', 'ls -la /srv/app', 'ls /srv', 'grep a /srv/app/x', 'stat /srv/app/x', 'head -n 5 /srv/app/x', 'ls ../../srv/app'];

describe('a custom write-path rule', () => {
  it('refuses every write that names the path, something under it or a parent, with its own text', () => {
    const engine = engineWith(file([pathRule('app', '/srv/app')]));
    for (const command of WRITES) expect(run(engine, command).reason, command).toBe(refusal('app'));
  });

  it('leaves read-only commands and unrelated writes alone', () => {
    const engine = engineWith(file([pathRule('app', '/srv/app')]));
    for (const command of [...READS, 'rm /tmp/x', 'rm -rf /srv/other', 'cd .. && make', 'rm -rf ../build']) {
      expect(run(engine, command).decision, command).toBe('allow');
    }
  });

  it('covers every form the fixed protection covers, and misses nothing it allows', () => {
    const engine = engineWith(file([pathRule('state', PROTECTED_PATH)]));
    for (const command of [PROTECTED_TRIGGER, ...PROTECTED_EDIT_FORMS, ...PROTECTED_ANCESTOR_FORMS, ...PROTECTED_DODGE_FORMS, ...PROTECTED_QUOTED_DODGE_FORMS]) {
      expect(run(engine, command).reason, command).toBe(refusal('state'));
    }
    for (const command of [...PROTECTED_READ_FORMS, ...PROTECTED_NEAR_MISSES]) {
      expect(run(engine, command).decision, command).toBe('allow');
    }
  });

  it('SFTP uploads: onto it, under it, onto a parent and climbing are refused; next to it is allowed', () => {
    const engine = engineWith(file([pathRule('app', '/srv/app')]));
    for (const rp of ['/srv/app', '/srv/app/x', '/srv//app/x', '/srv/other/../app/x', '/SRV/APP/x', '/srv', '../x', '../../srv/app/x']) {
      expect(upload(engine, rp).reason, rp).toBe(refusal('app'));
    }
    for (const rp of ['/srv/other/x', '/srv/x', 'x', 'up/x']) expect(upload(engine, rp).decision, rp).toBe('allow');
    // A download is not a write.
    expect(engine.evaluate('sftp:download f', profile, { remotePath: '/srv/app/x' }).decision).toBe('allow');
  });

  it('a path that merely starts the same (/srv/app2) is refused too, exactly like the fixed protection', () => {
    const custom = engineWith(file([pathRule('app', '/srv/app')]));
    const fixed = engineWith(file([], { hosts: { web01: { gatewayHost: true } } }), 'web01', ['/srv/app']);
    for (const [command, denied] of [
      ['rm /srv/app2/x', true], ['rm /mnt/srv/app/x', true], ['rm /srv/ap', false], ['cat /srv/app2/x', false],
    ] as const) {
      expect(run(custom, command).decision === 'deny', command).toBe(denied);
      expect(run(fixed, command).decision === 'deny', command).toBe(denied);
    }
    expect(upload(custom, '/srv/app2/x').decision).toBe('deny');
    expect(upload(fixed, '/srv/app2/x').decision).toBe('deny');
  });

  it('a command over 64 KiB and the numeric-escape test name the first write-path rule', () => {
    const engine = engineWith(file([pathRule('one', '/srv/one'), pathRule('two', '/srv/two')]));
    const long = `echo ${'a'.repeat(MAX_SCANNED_COMMAND)}`;
    expect(run(engine, long).reason).toBe(refusal('one'));
    expect(run(engine, "touch $'\\x41'").reason).toBe(refusal('one'));
    expect(run(engine, 'rm /srv/two/x').reason).toBe(refusal('two'));
    // Without a write-path rule and without gatewayHost there is none of it.
    for (const rules of [file([]), file([pathRule('one', '/srv/one', false)])]) {
      const plain = engineWith(rules, 'web01', ['/var/lib/patchbay']);
      for (const command of [long, ...WRITES, ...PROTECTED_DODGE_FORMS]) expect(run(plain, command).decision, command.slice(0, 60)).toBe('allow');
      for (const rp of ['/srv/one/x', '../x']) expect(upload(plain, rp).decision, rp).toBe('allow');
    }
  });

  it('on a gateway host the fixed protection is named when both match', () => {
    const rules = file([pathRule('state', '/var/lib/patchbay'), pathRule('app', '/srv/app')], { hosts: { web01: { gatewayHost: true } } });
    const engine = engineWith(rules, 'web01', ['/var/lib/patchbay']);
    for (const command of ['rm /var/lib/patchbay/x', 'echo x > /var/lib/patchbay/x', 'rm -rf /', "touch $'\\x41'", `echo ${'a'.repeat(MAX_SCANNED_COMMAND)}`]) {
      expect(run(engine, command).reason, command.slice(0, 60)).toContain('"patchbay-protected-paths"');
    }
    expect(upload(engine, '/var/lib/patchbay/x').reason).toContain('"patchbay-protected-paths"');
    expect(run(engine, 'rm /srv/app/x').reason).toBe(refusal('app'));
  });

  it('group and host layers: added, switched off and on', () => {
    const rules = file([pathRule('app', '/srv/app')], {
      groups: { off: { custom: [{ id: 'app', enabled: false }] }, own: { custom: [pathRule('grp', '/srv/grp')] } },
      hosts: {
        a: { group: 'off' }, b: { group: 'off', custom: [{ id: 'app', enabled: true }] },
        c: { group: 'own' }, d: { group: 'own', custom: [{ id: 'grp', enabled: false }] }, e: { custom: [pathRule('mine', '/srv/mine')] },
      },
    });
    const reason = (host: string, command: string) => run(engineWith(rules, host), command).reason;
    expect(reason('a', 'rm /srv/app/x')).toBeUndefined();
    expect(reason('b', 'rm /srv/app/x')).toBe(refusal('app', 'host "b"'));
    expect(reason('c', 'rm /srv/grp/x')).toBe(refusal('grp', 'group "own"'));
    expect(reason('d', 'rm /srv/grp/x')).toBeUndefined();
    expect(reason('d', 'rm /srv/app/x')).toBe(refusal('app'));
    expect(reason('e', 'rm /srv/mine/x')).toBe(refusal('mine', 'host "e"'));
    expect(reason('a', 'rm /srv/mine/x')).toBeUndefined();
  });

  describe('live reload', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'pb-wp-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it('a rule switched on, off and moved applies to the next command', () => {
      const rulesFile = path.join(dir, 'ssh_rules.json');
      const save = (custom: CustomRule[]) => writeFileSync(rulesFile, JSON.stringify(file(custom)));
      save([]);
      const engine = new PolicyEngine(DEFAULT_RULES);
      engine.setRuleSet(new RuleSetProvider({ file: rulesFile, host: 'web01', log: () => {} }));
      expect(run(engine, 'rm /srv/app/x').decision).toBe('allow');
      save([pathRule('app', '/srv/app')]);
      expect(run(engine, 'rm /srv/app/x').reason).toBe(refusal('app'));
      save([pathRule('app', '/srv/app', false)]);
      expect(run(engine, 'rm /srv/app/x').decision).toBe('allow');
      save([pathRule('app', '/srv/elsewhere')]);
      expect(run(engine, 'rm /srv/app/x').decision).toBe('allow');
      expect(run(engine, 'rm /srv/elsewhere/x').reason).toBe(refusal('app'));
    });
  });
});

describe('the paths a write-path rule accepts', () => {
  const check = (target: string) => validateRulesFile(file([pathRule('p', target)]));

  it.each([
    ['a trailing slash', '/srv/app/', ['rm /srv/app', 'rm /srv/app/x', 'rm -rf /srv', 'cd /srv && rm -r app']],
    ['doubled slashes and dots', '//srv/./x/../app', ['rm /srv/app', 'rm /srv/app/x', 'rm -rf /srv', 'cd .. && rm -r srv/app']],
    ['a space', '/srv/my app', ['rm "/srv/my app/x"', 'rm /srv/my\\ app/x', 'rm -rf /srv', 'cd /tmp && rm "../srv/my app/x"']],
    ['a single quote', "/srv/it's", [`rm "/srv/it's/x"`, "rm /srv/it\\'s/x", "rm '/srv/it'\\''s/x'", 'rm -rf /srv']],
    ['a double quote', '/srv/a"b', [`rm '/srv/a"b/x'`, 'rm /srv/a\\"b/x', 'rm -rf /srv']],
    ['shell separators', '/srv/a;b&(c)', [`rm '/srv/a;b&(c)/x'`, 'rm /srv/a\\;b\\&\\(c\\)/x', 'rm -rf /srv']],
    ['a Windows path', 'C:\\Data\\App', ['del C:\\Data\\App\\x', 'del c:/data/app/x', 'rmdir /s /q C:\\Data', 'rmdir /s /q C:\\']],
    ['a Windows drive', 'D:\\', ['del D:\\x', 'del d:/x', 'format D:']],
    ['the root', '/', ['rm /tmp/x', 'rm -rf /', 'rm a/b', 'echo x > /etc/x']],
  ] as const)('%s is accepted and enforced', (_label, target, commands) => {
    expect(() => check(target)).not.toThrow();
    const engine = engineWith(file([pathRule('p', target)]));
    for (const command of commands) expect(run(engine, command).reason, command).toBe(refusal('p'));
  });

  it('a rule on / still allows reads and commands without a path', () => {
    const engine = engineWith(file([pathRule('p', '/')]));
    for (const command of ['cat /etc/hosts', 'ls /', 'terraform plan']) expect(run(engine, command).decision, command).toBe('allow');
  });

  it.each(['~', '~/x', 'srv/app', './srv', '../srv', 'C:', 'C:x', '\\\\server\\share', '', ' /srv'])('refuses %j: not absolute', (target) => {
    expect(() => check(target)).toThrow(/\$\.defaults\.custom\[0\]\.path: must be an absolute path/);
  });

  it.each(['/srv/*', '/srv/app?', '/srv/[ab]', '/srv/{a,b}', '/home/$USER/x', '/srv/$(id)', '/srv/`id`', 'C:\\Users\\*'])(
    'refuses %j: the check reads a path literally, so a wildcard or variable would protect nothing', (target) => {
      expect(() => check(target)).toThrow(/\$\.defaults\.custom\[0\]\.path: .*wildcards and variables.*name the folder/);
    });
});

describe('many write-path rules', () => {
  const matchers = (n: number) => Array.from({ length: n }, (_, i) => prefixMatcher(`/srv/app-${i}/data/current`));

  it('the first matching rule is named, as when each rule is compared in turn', () => {
    const ms = [prefixMatcher('/a/b/c'), prefixMatcher('/x/b/c'), prefixMatcher('/x/B')];
    expect(protectedHitInCommand(ms, 'rm ../b/c')).toBe(ms[0]);
    expect(protectedHitInCommand(ms, 'rm ../x/b/c/d')).toBe(ms[1]);
    expect(protectedHitInCommand(ms, 'rm ../x/B/d')).toBe(ms[2]);
    expect(protectedHitInCommand(ms, 'rm ../c/d')).toBe(ms[0]);
    expect(protectedHitInCommand(ms, 'rm ../b/d')).toBe(ms[2]);
    expect(protectedHitInCommand(ms, 'rm ../nope/b')).toBeNull();
  });

  for (const length of [5_000, 64_000]) {
    const repeat = (unit: string, head = 'rm ') => head + unit.repeat(Math.floor((length - 10) / unit.length));
    const shapes: Record<string, string> = {
      'plain words': repeat('file.txt '),
      'climbing words': repeat('../x/y '),
      'climbs through a shared folder': repeat('../srv/z '),
      'many climbing cd': repeat('cd ..; ', '') + 'rm x y',
      'ANSI-C strings': repeat("$'a' "),
    };
    for (const [label, command] of Object.entries(shapes)) {
      it(`200 rules on ${length} characters of ${label}: under a second`, () => {
        const ms = matchers(200);
        const start = performance.now();
        const hit = protectedHitInCommand(ms, command);
        expect(performance.now() - start).toBeLessThan(1000);
        // `../srv` could be the shared parent, but `../srv/z` is not on the way to any.
        expect(hit).toBeNull();
      });
    }
  }

  it('the check does not use up the time budget of the command patterns', () => {
    const patterns: CustomRule[] = Array.from({ length: 20 }, (_, i) =>
      ({ id: `c${i}`, kind: 'command', pattern: `^terraform\\s+destroy-${i}`, label: 'x', enabled: true }));
    const paths = Array.from({ length: 50 }, (_, i) => pathRule(`p${i}`, `/srv/${i}-app`));
    const engine = engineWith(file([...patterns, ...paths]));
    expect(run(engine, `echo ${'word '.repeat(12_000)}> /tmp/x`).decision).toBe('allow');
    expect(run(engine, `echo ${'word '.repeat(12_000)}> /srv/49-app/x`).reason).toBe(refusal('p49'));
  });
});
