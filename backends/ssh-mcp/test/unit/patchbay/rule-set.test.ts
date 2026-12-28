import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BUILTIN_RULE_IDS, findForbiddenRule } from '../../../src/policy/classifier.js';
import {
  MAX_CUSTOM_PER_LAYER,
  MAX_GROUPS,
  RULES_FILE_VERSION,
  RuleSetProvider,
  builtinLabel,
  effectiveRules,
  groupEffectiveRules,
  isValidHostName,
  protectedPathRefusal,
  refusalText,
  ruleSetFromEnv,
  validateRulesFile,
  type EffectiveRule,
  type EffectiveRules,
  type RulesFile,
} from '../../../src/patchbay/rule-set.js';

// Patchbay: the admin-controlled rule set (config/ssh_rules.json), layered
// default list -> rule group -> host.

/** The design doc's example file, with its `"...": true` placeholder line removed. */
const DESIGN_EXAMPLE = {
  version: 1,
  defaults: {
    builtin: { 'write-etc-systemd': true, 'write-etc-cron': true },
    custom: [
      { id: 'no-terraform-destroy', kind: 'command', pattern: '^terraform\\s+destroy', label: 'terraform destroy', enabled: true },
      { id: 'protect-backups', kind: 'write-path', path: '/srv/backup', label: 'writes to /srv/backup', enabled: true },
    ],
  },
  groups: { cluster: { builtin: { 'write-etc-systemd': false }, custom: [] } },
  hosts: { box01: { group: 'cluster', builtin: { 'write-etc-cron': false } }, billing: { group: 'org-web' } },
};

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const rule = (e: EffectiveRules, id: string): EffectiveRule => {
  const r = e.rules.find((x) => x.id === id);
  if (!r) throw new Error(`no rule ${id}`);
  return r;
};
const emptyFile = (): RulesFile => ({ version: 1, defaults: {}, groups: {}, hosts: {} });

describe('validateRulesFile', () => {
  it('validates the design-doc example file', () => {
    const example = clone(DESIGN_EXAMPLE) as Record<string, any>;
    // The example's host billing names group "org-web", which the example never
    // defines; the validator rejects that (asserted below), so it is added here.
    example.groups['org-web'] = {};
    const file = validateRulesFile(example);
    expect(file.version).toBe(RULES_FILE_VERSION);
    expect(Object.keys(file.groups).sort()).toEqual(['cluster', 'org-web']);
    expect(file.hosts.box01.group).toBe('cluster');
  });

  it('rejects the unmodified design-doc example for its missing group, naming the JSON path', () => {
    expect(() => validateRulesFile(clone(DESIGN_EXAMPLE))).toThrow(/\$\.hosts\.billing\.group/);
  });

  it('rejects unknown keys, bad names, missing group, bad builtin id, colliding custom id', () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ ...emptyFile(), extra: 1 }, /\$\.extra/],
      [{ ...emptyFile(), defaults: { builtin: {}, nope: [] } }, /\$\.defaults\.nope/],
      [{ ...emptyFile(), groups: { 'bad name': {} } }, /\$\.groups\["bad name"\]/],
      [{ ...emptyFile(), hosts: { h1: { group: 'missing' } } }, /\$\.hosts\.h1\.group/],
      [{ ...emptyFile(), defaults: { builtin: { 'not-a-rule': true } } }, /\$\.defaults\.builtin\["not-a-rule"\]/],
      [{ ...emptyFile(), defaults: { custom: [{ id: 'rm-root', kind: 'command', pattern: 'x', label: 'x', enabled: true }] } },
        /\$\.defaults\.custom\[0\]\.id/],
      [{ ...emptyFile(), defaults: { custom: [{ id: 'patchbay-protected-paths', kind: 'command', pattern: 'x', label: 'x', enabled: true }] } },
        /\$\.defaults\.custom\[0\]\.id/],
    ];
    for (const [raw, message] of cases) {
      expect(() => validateRulesFile(raw), JSON.stringify(raw)).toThrow(message);
    }
  });

  it('rejects a wrong version, a non-boolean builtin value and a missing top-level key', () => {
    expect(() => validateRulesFile({ ...emptyFile(), version: 2 })).toThrow(/\$\.version/);
    expect(() => validateRulesFile({ ...emptyFile(), defaults: { builtin: { mkfs: 'no' } } })).toThrow(/\$\.defaults\.builtin\.mkfs/);
    const { hosts: _h, ...noHosts } = emptyFile();
    expect(() => validateRulesFile(noHosts)).toThrow(/\$\.hosts/);
    expect(() => validateRulesFile([])).toThrow(/\$/);
    expect(() => validateRulesFile(null)).toThrow(/\$/);
  });

  it('rejects nested-quantifier and over-long patterns', () => {
    const withPattern = (pattern: string) => ({
      ...emptyFile(),
      defaults: { custom: [{ id: 'c1', kind: 'command', pattern, label: 'c1', enabled: true }] },
    });
    expect(() => validateRulesFile(withPattern('(a+)+$'))).toThrow(/\$\.defaults\.custom\[0\]\.pattern/);
    expect(() => validateRulesFile(withPattern('a'.repeat(301)))).toThrow(/\$\.defaults\.custom\[0\]\.pattern/);
    expect(() => validateRulesFile(withPattern('('))).toThrow(/\$\.defaults\.custom\[0\]\.pattern/);
    expect(() => validateRulesFile(withPattern('^terraform\\s+destroy'))).not.toThrow();
    expect(() => validateRulesFile(withPattern('a'.repeat(300)))).not.toThrow();
    for (const risky of ['((a+))+', '(a|aa)+$', '(?:a|b)*', '(x(y))*', '(\\d+){2,}', '(a*)*']) {
      expect(() => validateRulesFile(withPattern(risky)), risky).toThrow(/\$\.defaults\.custom\[0\]\.pattern/);
    }
    for (const fine of ['(a|b)', 'drop\\s+(table|database)', '[(+]+', '(ab)+']) {
      expect(() => validateRulesFile(withPattern(fine)), fine).not.toThrow();
    }
  });

  it('rejects a bad write-path, a bad label and a kind/field mismatch', () => {
    const withRule = (r: Record<string, unknown>) => ({ ...emptyFile(), defaults: { custom: [{ id: 'c1', label: 'c1', enabled: true, ...r }] } });
    expect(() => validateRulesFile(withRule({ kind: 'write-path', path: 'relative/x' }))).toThrow(/\.path/);
    expect(() => validateRulesFile(withRule({ kind: 'write-path', path: '/' + 'a'.repeat(300) }))).toThrow(/\.path/);
    expect(() => validateRulesFile(withRule({ kind: 'write-path', path: 'C:\\data' }))).not.toThrow();
    expect(() => validateRulesFile(withRule({ kind: 'write-path', path: '/srv', pattern: 'x' }))).toThrow(/\.pattern/);
    expect(() => validateRulesFile(withRule({ kind: 'command' }))).toThrow(/\.pattern/);
    expect(() => validateRulesFile(withRule({ kind: 'other', pattern: 'x' }))).toThrow(/\.kind/);
    expect(() => validateRulesFile(withRule({ kind: 'command', pattern: 'x', label: '' }))).toThrow(/\.label/);
    expect(() => validateRulesFile(withRule({ kind: 'command', pattern: 'x', label: 'x'.repeat(121) }))).toThrow(/\.label/);
    expect(() => validateRulesFile(withRule({ kind: 'command', pattern: 'x', enabled: 'yes' }))).toThrow(/\.enabled/);
    expect(() => validateRulesFile(withRule({ kind: 'command', pattern: 'x', id: 'Bad_Id' }))).toThrow(/\.id/);
    expect(() => validateRulesFile(withRule({ kind: 'command', pattern: 'x', id: 'patchbay-mine' }))).toThrow(/\.id/);
    for (const bad of ['two\nlines', 'tab\there', 'say "no"', 'bell\u0007', 'bidi\u202e']) {
      expect(() => validateRulesFile(withRule({ kind: 'command', pattern: 'x', label: bad })), bad).toThrow(/\.label/);
    }
  });

  it('rejects redefinition of an inherited custom id in a lower layer, accepts {id, enabled:false}', () => {
    const base = {
      ...emptyFile(),
      defaults: { custom: [{ id: 'c1', kind: 'command', pattern: 'x', label: 'c1', enabled: true }] },
      groups: { g: { custom: [{ id: 'c2', kind: 'command', pattern: 'y', label: 'c2', enabled: true }] } },
    };
    const full = { id: 'c1', kind: 'command', pattern: 'z', label: 'again', enabled: true };
    expect(() => validateRulesFile({ ...base, groups: { g: { custom: [full] } } })).toThrow(/\$\.groups\.g\.custom\[0\]/);
    expect(() => validateRulesFile({ ...base, hosts: { h: { custom: [full] } } })).toThrow(/\$\.hosts\.h\.custom\[0\]/);
    // A group's own rule is inherited by that group's hosts.
    expect(() => validateRulesFile({ ...base, hosts: { h: { group: 'g', custom: [{ ...full, id: 'c2' }] } } }))
      .toThrow(/\$\.hosts\.h\.custom\[0\]/);
    // A reference must name an inherited rule; the defaults inherit nothing.
    expect(() => validateRulesFile({ ...base, hosts: { h: { custom: [{ id: 'c2', enabled: false }] } } }))
      .toThrow(/\$\.hosts\.h\.custom\[0\]\.id/);
    expect(() => validateRulesFile({ ...emptyFile(), defaults: { custom: [{ id: 'c1', enabled: false }] } }))
      .toThrow(/\$\.defaults\.custom\[0\]/);
    // Duplicates in one layer.
    expect(() => validateRulesFile({ ...base, defaults: { custom: [base.defaults.custom[0], base.defaults.custom[0]] } }))
      .toThrow(/\$\.defaults\.custom\[1\]\.id/);
    // Accepted: switch the inherited rules off by reference.
    expect(() => validateRulesFile({
      ...base,
      groups: { g: { custom: [...base.groups.g.custom, { id: 'c1', enabled: false }] } },
      hosts: { h: { group: 'g', custom: [{ id: 'c1', enabled: true }, { id: 'c2', enabled: false }] } },
    })).not.toThrow();
  });
});

describe('caps on custom rules and groups', () => {
  const rules = (n: number, prefix = 'r') => Array.from({ length: n }, (_, i) =>
    ({ id: `${prefix}${i}`, kind: 'command', pattern: 'x', label: 'x', enabled: true }));
  const groups = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`g${i}`, {}]));

  it('200 custom entries in each layer pass, one more fails naming the limit', () => {
    expect(MAX_CUSTOM_PER_LAYER).toBe(200);
    const full = { version: 1, defaults: { custom: rules(200, 'd') }, groups: { g: { custom: rules(200, 'g') } }, hosts: { h: { group: 'g', custom: rules(200, 'h') } } };
    expect(effectiveRules(validateRulesFile(full), 'h').rules.filter((r) => r.kind === 'command')).toHaveLength(600);
    for (const [layer, raw] of [
      ['defaults', { ...full, defaults: { custom: rules(201, 'd') } }],
      ['groups.g', { ...full, groups: { g: { custom: rules(201, 'g') } } }],
      ['hosts.h', { ...full, hosts: { h: { group: 'g', custom: rules(201, 'h') } } }],
    ] as const) {
      expect(() => validateRulesFile(raw)).toThrow(
        `ssh_rules.json $.${layer}.custom: holds 201 custom rules, over the limit of 200 for one list (on/off switches for inherited rules count too)`);
    }
  });

  it('switches for inherited rules count', () => {
    const off = rules(200, 'd').map(({ id }) => ({ id, enabled: false }));
    const withGroup = (custom: unknown[]) => ({ version: 1, defaults: { custom: rules(200, 'd') }, groups: { g: { custom } }, hosts: {} });
    expect(() => validateRulesFile(withGroup(off))).not.toThrow();
    expect(() => validateRulesFile(withGroup([...off, ...rules(1, 'g')]))).toThrow(/\$\.groups\.g\.custom: holds 201/);
  });

  it('100 groups pass, 101 fail naming the limit', () => {
    expect(MAX_GROUPS).toBe(100);
    expect(() => validateRulesFile({ ...emptyFile(), groups: groups(100) })).not.toThrow();
    expect(() => validateRulesFile({ ...emptyFile(), groups: groups(101) })).toThrow('ssh_rules.json $.groups: holds 101 rule groups, over the limit of 100');
  });
});

describe('host names', () => {
  const ACCEPTED = ['_gw', 'my server', 'a:b/c@d', 'web (prod): x', 'сервер-1', '网关', '-x', 'constructor', 'a\\b', "it's", 'x'.repeat(200)];
  const REFUSED = ['', ' ', ' gw', 'gw ', '\u00a0gw', 'say "hi"', 'two\nlines', 'tab\there', 'nul\u0000', 'del\u007f', 'c1\u0085', 'half\ud800', '__proto__', 'x'.repeat(201)];
  const fileFor = (name: string, entry: unknown) => JSON.parse(`{"version":1,"defaults":{},"groups":{},"hosts":{${JSON.stringify(name)}:${JSON.stringify(entry)}}}`);

  it.each(ACCEPTED.map((n) => [n]))('accepts %j: rules and the flag reach that host, and the refusal names it', (name) => {
    expect(isValidHostName(name)).toBe(true);
    const file = validateRulesFile(fileFor(name, { gatewayHost: true, builtin: { mkfs: false, 'fork-bomb': true } }));
    expect(Object.keys(file.hosts)).toEqual([name]);
    const effective = effectiveRules(file, name);
    expect(rule(effective, 'mkfs').enabled).toBe(false);
    expect(rule(effectiveRules(file, 'other'), 'mkfs').enabled).toBe(true);
    expect(refusalText(rule(effective, 'fork-bomb'))).toContain(`(from host "${name}"): `);
    const at = (host: string) => new RuleSetProvider({ rules: file, host, protectedPaths: ['/var/lib/patchbay'], log: () => {} }).snapshot().protectedPaths.length;
    expect(at(name)).toBe(1);
    expect(at('other')).toBe(0);
  });

  it.each(REFUSED.map((n) => [n]))('refuses %j', (name) => {
    expect(isValidHostName(name)).toBe(false);
    expect(() => validateRulesFile(fileFor(name, {}))).toThrow(/\$\.hosts.*host names are/);
  });

  it('group names and group references stay strict', () => {
    for (const name of ['_g', 'my group', 'a:b', 'группа']) {
      expect(() => validateRulesFile({ ...emptyFile(), groups: { [name]: {} } }), name).toThrow(/group names are/);
      expect(() => validateRulesFile({ ...emptyFile(), hosts: { h: { group: name } } }), name).toThrow(/\$\.hosts\.h\.group/);
    }
  });
});

describe('gatewayHost', () => {
  it('is a strict boolean, valid only in a hosts entry', () => {
    for (const gatewayHost of [true, false]) {
      const file = validateRulesFile({ ...emptyFile(), hosts: { box01: { gatewayHost } } });
      expect(clone(file.hosts)).toEqual({ box01: { gatewayHost } });
    }
    expect('gatewayHost' in validateRulesFile({ ...emptyFile(), hosts: { box01: {} } }).hosts.box01).toBe(false);
    const full = { group: 'g', gatewayHost: true, builtin: { mkfs: false } };
    expect(clone(validateRulesFile({ ...emptyFile(), groups: { g: {} }, hosts: { box01: full } }).hosts.box01)).toEqual(full);
    for (const bad of ['true', 1, 0, null, {}, []]) {
      expect(() => validateRulesFile({ ...emptyFile(), hosts: { box01: { gatewayHost: bad } } }), JSON.stringify(bad))
        .toThrow(/\$\.hosts\.box01\.gatewayHost: must be true or false/);
    }
    expect(() => validateRulesFile({ ...emptyFile(), defaults: { gatewayHost: true } })).toThrow(/\$\.defaults\.gatewayHost: unknown key/);
    expect(() => validateRulesFile({ ...emptyFile(), groups: { g: { gatewayHost: true } } })).toThrow(/\$\.groups\.g\.gatewayHost: unknown key/);
  });
});

describe('effectiveRules', () => {
  it('three layers', () => {
    const file = validateRulesFile({
      version: 1,
      defaults: { builtin: { 'write-etc-cron': false } },
      groups: { cluster: { builtin: { 'write-etc-systemd': false } } },
      hosts: { box01: { group: 'cluster', builtin: { 'write-etc-cron': true } } },
    });
    const box01 = effectiveRules(file, 'box01');
    expect(box01.host).toBe('box01');
    expect(box01.group).toBe('cluster');
    expect(rule(box01, 'write-etc-cron')).toMatchObject({ enabled: true, source: { layer: 'host', name: 'box01' } });
    expect(rule(box01, 'write-etc-systemd')).toMatchObject({ enabled: false, source: { layer: 'group', name: 'cluster' } });
    expect(rule(box01, 'mkfs')).toMatchObject({ enabled: true, source: { layer: 'default' }, kind: 'builtin' });

    const other = effectiveRules(file, 'other');
    expect(other.group).toBeNull();
    expect(rule(other, 'write-etc-cron')).toMatchObject({ enabled: false, source: { layer: 'default' } });
    expect(rule(other, 'write-etc-systemd')).toMatchObject({ enabled: true, source: { layer: 'default' } });

    // Built-ins come first, in BUILTIN_RULE_IDS order, with the classifier's labels.
    expect(box01.rules.slice(0, BUILTIN_RULE_IDS.length).map((r) => r.id)).toEqual([...BUILTIN_RULE_IDS]);
    expect(rule(box01, 'mkfs').label).toBe(builtinLabel('mkfs'));
  });

  it('group override does not leak to hosts of other groups or ungrouped hosts', () => {
    const file = validateRulesFile({
      version: 1,
      defaults: {},
      groups: { a: { builtin: { mkfs: false } }, b: {} },
      hosts: { inA: { group: 'a' }, inB: { group: 'b' }, loose: {} },
    });
    expect(rule(effectiveRules(file, 'inA'), 'mkfs').enabled).toBe(false);
    expect(rule(effectiveRules(file, 'inB'), 'mkfs').enabled).toBe(true);
    expect(rule(effectiveRules(file, 'loose'), 'mkfs').enabled).toBe(true);
    expect(rule(effectiveRules(file, 'unlisted'), 'mkfs').enabled).toBe(true);
    expect(rule(effectiveRules(file, null), 'mkfs').enabled).toBe(true);
    expect(rule(groupEffectiveRules(file, 'a'), 'mkfs')).toMatchObject({ enabled: false, source: { layer: 'group', name: 'a' } });
    expect(rule(groupEffectiveRules(file, 'b'), 'mkfs').enabled).toBe(true);
    expect(groupEffectiveRules(file, null).group).toBeNull();
  });

  it('custom rules add down the layers and can be switched off by id', () => {
    const file = validateRulesFile({
      version: 1,
      defaults: { custom: [{ id: 'd1', kind: 'command', pattern: 'terraform\\s+destroy', label: 'terraform destroy', enabled: true }] },
      groups: { g: { custom: [
        { id: 'g1', kind: 'write-path', path: '/srv/backup', label: 'writes to /srv/backup', enabled: true },
        { id: 'd1', enabled: false },
      ] } },
      hosts: {
        h: { group: 'g', custom: [{ id: 'h1', kind: 'command', pattern: 'drop\\s+database', label: 'drop database', enabled: true }, { id: 'g1', enabled: false }] },
        h2: { group: 'g', custom: [{ id: 'd1', enabled: true }] },
      },
    });
    const h = effectiveRules(file, 'h');
    const custom = h.rules.filter((r) => r.kind !== 'builtin');
    expect(custom.map((r) => r.id)).toEqual(['d1', 'g1', 'h1']);
    expect(rule(h, 'd1')).toMatchObject({ kind: 'command', enabled: false, source: { layer: 'group', name: 'g' }, pattern: 'terraform\\s+destroy', label: 'terraform destroy' });
    expect(rule(h, 'g1')).toMatchObject({ kind: 'write-path', enabled: false, source: { layer: 'host', name: 'h' }, path: '/srv/backup' });
    expect(rule(h, 'h1')).toMatchObject({ enabled: true, source: { layer: 'host', name: 'h' } });
    expect(rule(effectiveRules(file, 'h2'), 'd1')).toMatchObject({ enabled: true, source: { layer: 'host', name: 'h2' } });
    expect(rule(effectiveRules(file, 'h2'), 'g1').enabled).toBe(true);
    expect(rule(effectiveRules(file, 'elsewhere'), 'd1')).toMatchObject({ enabled: true, source: { layer: 'default' } });
    expect(effectiveRules(file, 'elsewhere').rules.some((r) => r.id === 'g1')).toBe(false);
  });
});

describe('labels and refusal wording', () => {
  it('builtinLabel matches the classifier label for every built-in', () => {
    const triggers: Record<string, string> = { mkfs: 'mkfs.ext4 /dev/sda1', 'write-dev-sd': 'echo x > /dev/sda', 'write-etc-cron': 'echo x > /etc/cron.d/x' };
    for (const [id, command] of Object.entries(triggers)) {
      expect(findForbiddenRule(command)).toEqual({ id, label: builtinLabel(id as any) });
    }
    for (const id of BUILTIN_RULE_IDS) expect(builtinLabel(id).length).toBeGreaterThan(0);
  });

  it('refusalText and protectedPathRefusal equal the exact strings', () => {
    const r = (source: EffectiveRule['source']): EffectiveRule => ({ id: 'no-terraform-destroy', kind: 'command', label: 'terraform destroy', enabled: true, source });
    const tail = 'The gateway admin can change this rule on the admin page (SSH rules tab) or in ssh_rules.json.';
    expect(refusalText(r({ layer: 'default' })))
      .toBe(`Refused by SSH rule "no-terraform-destroy" (from the default list): terraform destroy. ${tail}`);
    expect(refusalText(r({ layer: 'group', name: 'cluster' })))
      .toBe(`Refused by SSH rule "no-terraform-destroy" (from group "cluster"): terraform destroy. ${tail}`);
    expect(refusalText(r({ layer: 'host', name: 'box01' })))
      .toBe(`Refused by SSH rule "no-terraform-destroy" (from host "box01"): terraform destroy. ${tail}`);
    expect(protectedPathRefusal('/var/lib/patchbay')).toBe(
      'Refused by SSH rule "patchbay-protected-paths" (from the fixed gateway protection): writing to the gateway\'s own config, state or install folder (/var/lib/patchbay). This rule cannot be switched off.',
    );
  });
});

// Reading ssh_rules.json fails while this is set; everything else is the real module.
const unreadable = vi.hoisted(() => ({ code: '' }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    if (unreadable.code !== '' && String(args[0]).endsWith('ssh_rules.json')) throw Object.assign(new Error(unreadable.code), { code: unreadable.code });
    return fs.readFileSync(...args);
  }) as typeof fs.readFileSync;
  return { ...fs, readFileSync };
});

describe('RuleSetProvider', () => {
  let dir: string;
  let file: string;
  let logs: string[];
  const log = (m: string) => { logs.push(m); };
  const allOn = (e: EffectiveRules) => e.rules.filter((r) => r.kind === 'builtin').every((r) => r.enabled);
  const bump = (p: string, seconds: number) => {
    const t = statSync(p).mtimeMs / 1000 + seconds;
    utimesSync(p, t, t);
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'pb-rules-'));
    file = path.join(dir, 'ssh_rules.json');
    logs = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('missing file gives all built-ins on', () => {
    const p = new RuleSetProvider({ file, host: 'box01', log });
    const e = p.current();
    expect(allOn(e)).toBe(true);
    expect(e.rules).toHaveLength(BUILTIN_RULE_IDS.length);
    p.current();
    expect(logs).toHaveLength(1);
  });

  it('invalid file at start gives all built-ins on', () => {
    writeFileSync(file, JSON.stringify({ ...emptyFile(), defaults: { builtin: { mkfs: false } }, bogus: true }));
    const p = new RuleSetProvider({ file, host: 'box01', log });
    expect(allOn(p.current())).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/\$\.bogus/);
    writeFileSync(file, '{');
    bump(file, 5);
    expect(allOn(p.current())).toBe(true);
  });

  it.each(['EACCES', 'EBUSY'])('a file that could not be read (%s) is read again, although its time and size stay the same', (code) => {
    const mkfs = (p: RuleSetProvider) => p.current().rules.find((r) => r.id === 'mkfs')!.enabled;
    try {
      writeFileSync(file, JSON.stringify(emptyFile()));
      const p = new RuleSetProvider({ file, host: 'box01', log });
      expect(mkfs(p)).toBe(true);
      unreadable.code = code;
      writeFileSync(file, JSON.stringify({ ...emptyFile(), defaults: { builtin: { mkfs: false } } }));
      bump(file, 5);
      expect(mkfs(p)).toBe(true);
      expect(mkfs(p)).toBe(true);
      expect(logs.filter((l) => l.includes(code)), 'said once').toHaveLength(1);
      unreadable.code = '';
      expect(mkfs(p)).toBe(false);
    } finally { unreadable.code = ''; }
  });

  it('an over-size file is refused as invalid', () => {
    writeFileSync(file, JSON.stringify({ ...emptyFile(), defaults: { builtin: { mkfs: false } } }) + ' '.repeat(256 * 1024));
    const p = new RuleSetProvider({ file, host: 'box01', log });
    expect(allOn(p.current())).toBe(true);
    expect(logs.join('\n')).toMatch(/256 KiB/);
  });

  it('keeps last good rules when the file turns invalid', () => {
    writeFileSync(file, JSON.stringify({ ...emptyFile(), defaults: { builtin: { mkfs: false } } }));
    const p = new RuleSetProvider({ file, host: 'box01', log });
    const first = p.current();
    expect(rule(first, 'mkfs').enabled).toBe(false);
    expect(logs).toHaveLength(0);
    writeFileSync(file, '{');
    bump(file, 5);
    const second = p.current();
    expect(second).toEqual(first);
    p.current();
    expect(logs).toHaveLength(1);
  });

  it('picks up a valid edit without restart', () => {
    writeFileSync(file, JSON.stringify({ ...emptyFile(), defaults: { builtin: { mkfs: false } } }));
    const p = new RuleSetProvider({ file, host: 'box01', log });
    expect(rule(p.current(), 'mkfs').enabled).toBe(false);
    writeFileSync(file, JSON.stringify({ ...emptyFile(), defaults: { builtin: { mkfs: true, 'rm-root': false } } }));
    bump(file, 5);
    const e = p.current();
    expect(rule(e, 'mkfs').enabled).toBe(true);
    expect(rule(e, 'rm-root').enabled).toBe(false);
  });

  it('the file being removed after a good load keeps the last good rules, loudly (R12)', () => {
    const good = { ...emptyFile(), defaults: { builtin: { mkfs: false }, custom: [{ id: 'c1', kind: 'command', pattern: 'x', label: 'c1', enabled: true }] } };
    writeFileSync(file, JSON.stringify(good));
    const p = new RuleSetProvider({ file, host: 'box01', log });
    const first = p.current();
    expect(rule(first, 'mkfs').enabled).toBe(false);
    rmSync(file);
    expect(p.current()).toEqual(first);
    p.current();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/LAST GOOD COPY/);
  });

  it('a removed file that comes back with new content is reloaded', () => {
    writeFileSync(file, JSON.stringify({ ...emptyFile(), defaults: { builtin: { mkfs: false } } }));
    const p = new RuleSetProvider({ file, host: 'box01', log });
    expect(rule(p.current(), 'mkfs').enabled).toBe(false);
    rmSync(file);
    expect(rule(p.current(), 'mkfs').enabled).toBe(false);
    writeFileSync(file, JSON.stringify({ ...emptyFile(), defaults: { builtin: { 'rm-root': false } } }));
    const e = p.current();
    expect(rule(e, 'mkfs').enabled).toBe(true);
    expect(rule(e, 'rm-root').enabled).toBe(false);
  });

  describe('the fixed protection follows gatewayHost', () => {
    const PROTECTED = ['/var/lib/patchbay'];
    let step = 0;
    beforeEach(() => { step = 0; });
    const provider = (host: string | undefined = 'box01') => new RuleSetProvider({ file, host, protectedPaths: PROTECTED, log });
    const active = (p: RuleSetProvider) => p.snapshot().protectedPaths.map((m) => m.prefix);
    /** Write the file with a new mtime, so every write is seen. */
    const write = (text: string) => { writeFileSync(file, text); step += 5; bump(file, step); };
    const flagged = (gatewayHost: boolean) => JSON.stringify({ ...emptyFile(), hosts: { box01: { gatewayHost } } });

    it('applies while no valid file has been loaded: missing, invalid, none configured', () => {
      expect(active(provider())).toEqual(PROTECTED);
      write('{');
      const p = provider();
      expect(active(p)).toEqual(PROTECTED);
      rmSync(file);
      expect(active(p)).toEqual(PROTECTED);
      write(JSON.stringify({ ...emptyFile(), bogus: 1 }));
      expect(active(p)).toEqual(PROTECTED);
      expect(active(new RuleSetProvider({ host: 'box01', protectedPaths: PROTECTED, log }))).toEqual(PROTECTED);
      // The first valid file decides.
      write(flagged(false));
      expect(active(p)).toEqual([]);
    });

    it('on, off and on again by live reload', () => {
      write(flagged(true));
      const p = provider();
      expect(active(p)).toEqual(PROTECTED);
      write(flagged(false));
      expect(active(p)).toEqual([]);
      write(flagged(true));
      expect(active(p)).toEqual(PROTECTED);
      write(JSON.stringify(emptyFile()));
      expect(active(p)).toEqual([]);
    });

    it.each([[true, PROTECTED], [false, []]])('flag %s: a deleted or broken file keeps the last good decision', (flag, expected) => {
      write(flagged(flag));
      const p = provider();
      expect(active(p)).toEqual(expected);
      rmSync(file);
      expect(active(p)).toEqual(expected);
      write('{');
      expect(active(p)).toEqual(expected);
      rmSync(file);
      expect(active(p)).toEqual(expected);
      // A file that is valid but for the flag itself is broken too.
      write(JSON.stringify({ ...emptyFile(), hosts: { box01: { gatewayHost: 'no' } } }));
      expect(active(p)).toEqual(expected);
    });

    it('a missing, empty or blank host name protects whatever the file says', () => {
      write(JSON.stringify({ ...emptyFile(), hosts: { box01: { gatewayHost: false } } }));
      const env = { PATCHBAY_SSH_RULES_FILE: file, PATCHBAY_SSH_PROTECTED_PATHS: JSON.stringify(PROTECTED) };
      expect(active(ruleSetFromEnv(env, log)!)).toEqual(PROTECTED);
      expect(active(ruleSetFromEnv({ ...env, PATCHBAY_SSH_HOST: '' }, log)!)).toEqual(PROTECTED);
      expect(active(ruleSetFromEnv({ ...env, PATCHBAY_SSH_HOST: '  ' }, log)!)).toEqual(PROTECTED);
      expect(active(ruleSetFromEnv({ ...env, PATCHBAY_SSH_HOST: 'box01' }, log)!)).toEqual([]);
    });

    it('an object property name is not a flagged host', () => {
      write(JSON.stringify(emptyFile()));
      expect(active(provider('constructor'))).toEqual([]);
    });
  });

  it('never loaded and missing gives all built-ins on, even after a failed read', () => {
    writeFileSync(file, '{');
    const p = new RuleSetProvider({ file, host: 'box01', log });
    expect(allOn(p.current())).toBe(true);
    rmSync(file);
    expect(allOn(p.current())).toBe(true);
  });
});

describe('ruleSetFromEnv', () => {
  it('is null when neither variable is set', () => {
    expect(ruleSetFromEnv({})).toBeNull();
    expect(ruleSetFromEnv({ PATCHBAY_SSH_HOST: 'box01' })).toBeNull();
  });

  it('reads the host and protected paths', () => {
    const p = ruleSetFromEnv({ PATCHBAY_SSH_PROTECTED_PATHS: '["/var/lib/patchbay","/opt/patchbay"]', PATCHBAY_SSH_HOST: 'box01' }, () => {});
    expect(p).not.toBeNull();
    expect(p!.protectedPaths()).toEqual(['/var/lib/patchbay', '/opt/patchbay']);
    expect(p!.current().host).toBe('box01');
    expect(ruleSetFromEnv({ PATCHBAY_SSH_RULES_FILE: '/nonexistent/ssh_rules.json' }, () => {})!.protectedPaths()).toEqual([]);
  });

  it('refuses to start on malformed protected paths (fail closed)', () => {
    for (const bad of ['not json', '"/x"', '[1]', '["relative"]', '[""]']) {
      expect(() => ruleSetFromEnv({ PATCHBAY_SSH_PROTECTED_PATHS: bad }, () => {}), bad).toThrow(/PATCHBAY_SSH_PROTECTED_PATHS/);
    }
  });
});
