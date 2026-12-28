// Gateway side of config/ssh_rules.json (src/sshRules.ts): read/write with
// revisions, validation through the bundled ssh-mcp rule set, diffRules, the
// hand-edit watcher and its audit lines.
//
// Needs the build and the bundled ssh-mcp build (npm run build), then:
//   node --test test/ssh-rules-file.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rulesOfSize, savedText } from './fixtures/rulesOfSize.mjs';

// Both are read when the modules load: set them before the imports.
const configDir = mkdtempSync(path.join(tmpdir(), 'ssh-rules-cfg-'));
const auditDir = mkdtempSync(path.join(tmpdir(), 'ssh-rules-audit-'));
process.env.PATCHBAY_CONFIG_DIR = configDir;
process.env.MCP_AUDIT_DIR = auditDir;
delete process.env.MCP_AUDIT_DISABLE;

const rules = await import('../build/sshRules.js');
const { auditDrained } = await import('../build/audit.js');
const { StaleRevisionError } = await import('../build/fileRevision.js');
const { SSH_RULES_PATH, readSshRules, writeSshRules, diffRules, orphanHosts,
  startSshRulesWatcher, onSshRulesChanged, sshRulesFileMissing } = rules;

test.after(() => {
  rmSync(configDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

const ADMIN = { via: 'admin', admin: 'alice' };
const empty = () => ({ version: 1, defaults: {}, groups: {}, hosts: {} });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function auditLines() {
  await auditDrained();
  const out = [];
  for (const f of readdirSync(auditDir)) {
    for (const line of readFileSync(path.join(auditDir, f), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out.filter(l => l.event === 'ssh-rules');
}

async function waitFor(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await sleep(25);
  }
  return pred();
}

test('SSH_RULES_PATH is ssh_rules.json in the config dir', () => {
  assert.equal(SSH_RULES_PATH, path.join(configDir, 'ssh_rules.json'));
});

test('an absent file reads as the empty default', async () => {
  const r = await readSshRules();
  assert.equal(r.text, null);
  assert.equal(r.revision, 'none');
  assert.deepEqual(r.file, empty());
  assert.equal(r.error, undefined);
});

test('write then read round-trips and revision changes', async () => {
  const before = await readSshRules();
  const body = { version: 1, defaults: { builtin: { 'fork-bomb': false } }, groups: { cluster: {} }, hosts: { web01: { group: 'cluster' } } };
  const rev = await writeSshRules(body, before.revision, ADMIN);
  assert.notEqual(rev, before.revision);
  const after = await readSshRules();
  assert.equal(after.revision, rev);
  assert.equal(after.error, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(after.file)), body);
  assert.deepEqual(JSON.parse(after.text), body);

  const audit = (await auditLines()).at(-1);
  assert.equal(audit.via, 'admin');
  assert.equal(audit.actor, 'alice');
  assert.equal(audit.revision, rev);
  assert.ok(audit.changes.includes('defaults: builtin fork-bomb on → off'), JSON.stringify(audit.changes));
});

test('stale revision is refused with StaleRevisionError', async () => {
  const cur = await readSshRules();
  await assert.rejects(writeSshRules(empty(), 'not-the-revision', ADMIN), (e) => e instanceof StaleRevisionError);
  assert.equal((await readSshRules()).revision, cur.revision);
});

test('invalid body is refused and the file is untouched', async () => {
  const cur = await readSshRules();
  const listened = [];
  const off = onSshRulesChanged((rev) => listened.push(rev));
  try {
    await assert.rejects(
      writeSshRules({ version: 1, defaults: { builtin: { 'no-such-rule': true } }, groups: {}, hosts: {} }, cur.revision, ADMIN),
      /no-such-rule/,
    );
    await assert.rejects(writeSshRules({ version: 2, defaults: {}, groups: {}, hosts: {} }, undefined, ADMIN), /version/);
  } finally { off(); }
  const now = await readSshRules();
  assert.equal(now.revision, cur.revision);
  assert.equal(now.text, cur.text);
  assert.deepEqual(listened, []);
});

test('a file ssh-mcp would refuse for its size is refused: at the limit it saves, one byte over it does not', async () => {
  const max = rules.ruleSetModule().MAX_RULES_FILE_BYTES;
  assert.equal(max, 256 * 1024);
  const start = readFileSync(SSH_RULES_PATH, 'utf8');
  await writeSshRules(rulesOfSize(max), undefined, ADMIN);
  const saved = readFileSync(SSH_RULES_PATH);
  assert.equal(saved.length, max);
  const over = rulesOfSize(max + 1);
  await assert.rejects(writeSshRules(over, undefined, ADMIN), (e) => {
    assert.ok(e instanceof rules.SshRulesValidationError);
    assert.match(e.message, /262145 bytes.*262144/);
    assert.equal(rules.sshRulesSaveFailure(e).status, 400);
    return true;
  });
  // Bytes, not characters: the same file with one two-byte letter.
  const wide = rulesOfSize(max);
  wide.defaults.custom[0].label = 'fil\u00e9';
  assert.equal(savedText(wide).length, max);
  await assert.rejects(writeSshRules(wide, undefined, ADMIN), /262145 bytes/);
  assert.ok(readFileSync(SSH_RULES_PATH).equals(saved), 'file untouched');
  await writeSshRules(JSON.parse(start), undefined, ADMIN);
});

test('a hand-edited file over the size limit is invalid, as it is for ssh-mcp', async () => {
  const { MAX_RULES_FILE_BYTES } = rules.ruleSetModule();
  await writeSshRules(empty(), undefined, ADMIN);
  const seen = [];
  const stop = startSshRulesWatcher((rev) => seen.push(rev), { intervalMs: 50 });
  try {
    await sleep(150);
    writeFileSync(SSH_RULES_PATH, savedText(rulesOfSize(MAX_RULES_FILE_BYTES + 1)));
    const over = await readSshRules();
    assert.equal(over.file, null);
    assert.match(over.error, new RegExp(`${MAX_RULES_FILE_BYTES + 1} bytes, over the limit of ${MAX_RULES_FILE_BYTES}`));
    await waitFor(() => seen.length > 0);
    assert.match((await auditLines()).at(-1).error, /over the limit/);
    writeFileSync(SSH_RULES_PATH, savedText(rulesOfSize(MAX_RULES_FILE_BYTES)));
    assert.equal((await readSshRules()).error, undefined);
  } finally { stop(); }
  await writeSshRules(empty(), undefined, ADMIN);
});

test('host names in the diff, the audit and errors show invisible characters escaped', async () => {
  const names = { zwsp: 'gw\u200b', bidi: 'gw\u202e', line: 'gw\u2028x', tag: 'gw\u{e0041}', plain: 'gw \u00e9' };
  const hosts = Object.fromEntries(Object.values(names).map(n => [n, { gatewayHost: true }]));
  const lines = diffRules(empty(), { ...empty(), hosts });
  for (const shown of ['gw\\u200b', 'gw\\u202e', 'gw\\u2028x', 'gw\\u{e0041}', 'gw \u00e9']) assert.ok(lines.includes(`host ${shown}: added`), shown);
  assert.doesNotMatch(lines.join(''), /[\p{Cf}\u2028]/u);
  const before = readFileSync(SSH_RULES_PATH, 'utf8');
  await writeSshRules({ ...empty(), hosts }, undefined, ADMIN);
  const line = (await auditLines()).at(-1);
  assert.ok(line.changes.includes('host gw\\u200b: gateway host on'), line.changes.join('; '));
  assert.doesNotMatch(line.changes.join(''), /[\p{Cf}\u2028]/u);
  await writeSshRules(JSON.parse(before), undefined, ADMIN);
});

test('a write tells the onSshRulesChanged listeners the new revision', async () => {
  const listened = [];
  const off = onSshRulesChanged((rev) => listened.push(rev));
  try {
    const rev = await writeSshRules(empty(), undefined, { via: 'ai', identity: { kind: 'user', username: 'bot', source: 'users.json' } });
    assert.deepEqual(listened, [rev]);
    const audit = (await auditLines()).at(-1);
    assert.equal(audit.via, 'ai');
    assert.equal(audit.actor, 'bot');
  } finally { off(); }
});

test('diffRules lists builtin toggles, custom add/remove/enable, host group moves', () => {
  const a = {
    version: 1,
    defaults: { custom: [
      { id: 'no-terraform-apply', kind: 'command', pattern: 'terraform apply', label: 'No terraform apply', enabled: true },
    ] },
    groups: { cluster: {}, dmz: { builtin: { 'mkfs': false } } },
    hosts: { web01: { group: 'cluster' }, db01: {} },
  };
  const b = {
    version: 1,
    defaults: { custom: [
      { id: 'no-terraform-destroy', kind: 'command', pattern: 'terraform destroy', label: 'No terraform destroy', enabled: true },
    ] },
    groups: { cluster: { builtin: { 'write-etc-systemd': false } }, dmz: { builtin: { 'mkfs': true } } },
    hosts: { web01: { group: 'dmz' }, db02: {} },
  };
  const lines = diffRules(a, b);
  for (const want of [
    'defaults: custom no-terraform-destroy added',
    'defaults: custom no-terraform-apply removed',
    'group cluster: builtin write-etc-systemd on → off',
    'group dmz: builtin mkfs off → on',
    'host web01: group cluster → dmz',
    'host db01: removed',
    'host db02: added',
  ]) assert.ok(lines.includes(want), `missing "${want}" in ${JSON.stringify(lines)}`);

  // enable/disable of a custom rule, and a reference switching an inherited one
  const c = structuredClone(b);
  c.defaults.custom[0].enabled = false;
  c.hosts.db02 = { custom: [{ id: 'no-terraform-destroy', enabled: true }] };
  const lines2 = diffRules(b, c);
  assert.ok(lines2.includes('defaults: custom no-terraform-destroy disabled'), JSON.stringify(lines2));
  assert.ok(lines2.includes('host db02: custom no-terraform-destroy enabled'), JSON.stringify(lines2));

  // a changed pattern
  const d = structuredClone(b);
  d.defaults.custom[0].pattern = 'terraform\\s+destroy';
  assert.deepEqual(diffRules(b, d), ['defaults: custom no-terraform-destroy changed']);

  assert.deepEqual(diffRules(b, structuredClone(b)), []);
});

test('diffRules shows the gateway-host flag, also on added and removed entries', () => {
  const file = (hosts) => ({ version: 1, defaults: {}, groups: { g: {} }, hosts });
  const on = 'host gw: gateway host on';
  const off = 'host gw: gateway host off';
  assert.deepEqual(diffRules(file({ gw: {} }), file({ gw: { gatewayHost: true } })), [on]);
  assert.deepEqual(diffRules(file({ gw: { gatewayHost: true } }), file({ gw: {} })), [off]);
  assert.deepEqual(diffRules(file({ gw: { gatewayHost: true } }), file({ gw: { gatewayHost: false } })), [off]);
  assert.deepEqual(diffRules(file({}), file({ gw: { gatewayHost: true } })), ['host gw: added', on]);
  assert.deepEqual(diffRules(file({ gw: { gatewayHost: true } }), file({})), ['host gw: removed', off]);
  assert.deepEqual(diffRules(file({ gw: { gatewayHost: true } }), file({ gw: { group: 'g' } })), ['host gw: group (none) → g', off]);
  // no change of the protection, no line
  assert.deepEqual(diffRules(file({}), file({ gw: { gatewayHost: false } })), ['host gw: added']);
  assert.deepEqual(diffRules(file({ gw: { gatewayHost: true } }), file({ gw: { gatewayHost: true, group: 'g' } })), ['host gw: group (none) → g']);
});

test('the gateway-host flag is saved, audited, and refused outside a hosts entry', async () => {
  const flagged = { ...empty(), hosts: { gw: { gatewayHost: true } } };
  await writeSshRules(empty(), undefined, ADMIN);
  await writeSshRules(flagged, undefined, ADMIN);
  assert.deepEqual((await auditLines()).at(-1).changes, ['host gw: added', 'host gw: gateway host on']);
  assert.equal((await readSshRules()).file.hosts.gw.gatewayHost, true);
  for (const bad of [
    { ...empty(), defaults: { gatewayHost: true } },
    { ...empty(), groups: { g: { gatewayHost: true } } },
    { ...empty(), hosts: { gw: { gatewayHost: 'true' } } },
  ]) await assert.rejects(writeSshRules(bad, undefined, ADMIN), /gatewayHost/);
  await writeSshRules(empty(), undefined, ADMIN);
  assert.deepEqual((await auditLines()).at(-1).changes, ['host gw: removed', 'host gw: gateway host off']);
});

test('orphanHosts lists hosts entries with no ssh-mcp backend', () => {
  const file = { version: 1, defaults: {}, groups: {}, hosts: { web01: {}, db01: {}, old02: {} } };
  assert.deepEqual(orphanHosts(file, ['web01', 'db01', 'unused']), ['old02']);
  assert.deepEqual(orphanHosts(file, []), ['db01', 'old02', 'web01']);
});

test('watcher audits a hand edit once with via:file and the diff', async () => {
  const base = await writeSshRules({ version: 1, defaults: {}, groups: { cluster: {} }, hosts: {} }, undefined, ADMIN);
  const seen = [];
  const stop = startSshRulesWatcher((rev) => seen.push(rev), { intervalMs: 50 });
  try {
    await sleep(200);
    assert.deepEqual(seen, [], 'the admin write itself is not re-audited');
    const auditBefore = (await auditLines()).length;

    writeFileSync(SSH_RULES_PATH, JSON.stringify({ version: 1, defaults: {}, groups: { cluster: { builtin: { 'write-etc-systemd': false } } }, hosts: {} }));
    await waitFor(() => seen.length > 0);
    await sleep(250); // several more polls: still exactly one report
    assert.equal(seen.length, 1);
    const { revision } = await readSshRules();
    assert.notEqual(revision, base);
    assert.equal(seen[0], revision);

    const added = (await auditLines()).slice(auditBefore);
    assert.equal(added.length, 1, JSON.stringify(added));
    assert.equal(added[0].via, 'file');
    assert.equal(added[0].revision, revision);
    assert.deepEqual(added[0].changes, ['group cluster: builtin write-etc-systemd on → off']);
    assert.equal(added[0].error, undefined);
  } finally { stop(); }
});

for (const [state, text] of [['empty', ''], ['cut off', '{ "version": 1, "defa']]) test(`watcher: a file caught ${state} while it is being written is not a change; one that stays so is`, async () => {
  await writeSshRules(empty(), undefined, ADMIN);
  const seen = [];
  const stop = startSshRulesWatcher((rev) => seen.push(rev), { intervalMs: 1000 });
  try {
    await sleep(500);
    writeFileSync(SSH_RULES_PATH, text);
    await sleep(1000); // one poll
    writeFileSync(SSH_RULES_PATH, JSON.stringify({ ...empty(), groups: { g: {} } }));
    await sleep(1000);
    assert.equal(seen.length, 1);
    assert.equal((await auditLines()).at(-1).error, undefined);
    writeFileSync(SSH_RULES_PATH, text);
    await waitFor(() => seen.length > 1);
    assert.match((await auditLines()).at(-1).error, /not valid JSON/);
  } finally { stop(); }
});

test('watcher reports an invalid hand edit with an error and does not crash', async () => {
  await writeSshRules(empty(), undefined, ADMIN);
  const seen = [];
  const stop = startSshRulesWatcher((rev) => seen.push(rev), { intervalMs: 50 });
  try {
    const auditBefore = (await auditLines()).length;
    writeFileSync(SSH_RULES_PATH, '{ "version": 1, "defaults": { "builtin": { "bogus": true } }, "groups": {}, "hosts": {} }');
    await waitFor(() => seen.length > 0);
    let added = (await auditLines()).slice(auditBefore);
    assert.equal(added.length, 1);
    assert.equal(added[0].via, 'file');
    assert.match(added[0].error, /bogus/);
    assert.deepEqual(added[0].changes, []);

    writeFileSync(SSH_RULES_PATH, '{ not json');
    await waitFor(() => seen.length > 1);
    added = (await auditLines()).slice(auditBefore);
    assert.equal(added.length, 2);
    assert.match(added[1].error, /JSON/);

    const r = await readSshRules();
    assert.equal(r.file, null);
    assert.match(r.error, /JSON/);

    // the watcher is still alive: a good edit is picked up after the bad ones
    writeFileSync(SSH_RULES_PATH, JSON.stringify(empty()));
    await waitFor(() => seen.length > 2);
    assert.equal(seen.length, 3);
  } finally { stop(); }
});

test('watcher reports a deleted rules file once and recovers when it returns', async () => {
  await writeSshRules({ version: 1, defaults: {}, groups: { cluster: {} }, hosts: {} }, undefined, ADMIN);
  assert.equal(sshRulesFileMissing(), false);
  const seen = [];
  const stop = startSshRulesWatcher((rev) => seen.push(rev), { intervalMs: 50 });
  try {
    const auditBefore = (await auditLines()).length;
    unlinkSync(SSH_RULES_PATH);
    await waitFor(() => seen.length > 0);
    await sleep(250);
    assert.deepEqual(seen, ['none']);
    assert.equal(sshRulesFileMissing(), true);
    let added = (await auditLines()).slice(auditBefore);
    assert.equal(added.length, 1);
    assert.equal(added[0].via, 'file');
    assert.match(added[0].error, /ssh_rules\.json is missing; ssh-mcp hosts keep running on their last good copy/);

    // it comes back: audited normally, diffed against the last good copy
    writeFileSync(SSH_RULES_PATH, JSON.stringify({ version: 1, defaults: {}, groups: { cluster: { builtin: { 'mkfs': false } } }, hosts: {} }));
    await waitFor(() => seen.length > 1);
    assert.equal(sshRulesFileMissing(), false);
    added = (await auditLines()).slice(auditBefore);
    assert.equal(added.length, 2);
    assert.equal(added[1].error, undefined);
    assert.deepEqual(added[1].changes, ['group cluster: builtin mkfs on → off']);
  } finally { stop(); }
  assert.ok(existsSync(SSH_RULES_PATH));
});

/** The audit line of the first valid rules version. */
const protectionNote = (marked) => `the fixed protection of the gateway's files now applies only to hosts marked as the gateway's own machine (marked: ${marked})`;

test('a save after the file was deleted is compared with the last good copy, not with nothing', async () => {
  await writeSshRules({ ...empty(), hosts: { gw: { gatewayHost: true } } }, undefined, ADMIN);
  unlinkSync(SSH_RULES_PATH);
  await writeSshRules(empty(), undefined, ADMIN);
  const last = (await auditLines()).at(-1);
  assert.equal(last.via, 'admin');
  assert.deepEqual(last.changes, ['host gw: removed', 'host gw: gateway host off']);
});

test('the first valid version after a missing start says where the fixed protection applies (admin save)', async () => {
  rmSync(SSH_RULES_PATH, { force: true });
  for (const looked of [false, true]) {
    const fresh = await freshRules();
    if (looked) { const stop = fresh.startSshRulesWatcher(() => {}, { intervalMs: 10000 }); await sleep(150); stop(); }
    await fresh.writeSshRules({ ...empty(), hosts: { gw: { gatewayHost: true }, web: {}, 'b, c': { gatewayHost: true } } }, undefined, ADMIN);
    assert.deepEqual((await auditLines()).at(-1).changes,
      ['host b, c: added', 'host b, c: gateway host on', 'host gw: added', 'host gw: gateway host on', 'host web: added', protectionNote('"b, c", "gw"')]);
    // the next save is an ordinary diff
    await fresh.writeSshRules({ ...empty(), hosts: { gw: { gatewayHost: true } } }, undefined, ADMIN);
    assert.deepEqual((await auditLines()).at(-1).changes, ['host b, c: removed', 'host b, c: gateway host off', 'host web: removed']);
    unlinkSync(SSH_RULES_PATH);
  }
});

test('the first valid version after an invalid start says where the fixed protection applies (admin save)', async () => {
  writeFileSync(SSH_RULES_PATH, '{ broken');
  const fresh = await freshRules();
  await fresh.writeSshRules({ ...empty(), hosts: { gw: { gatewayHost: true } } }, undefined, ADMIN);
  assert.deepEqual((await auditLines()).at(-1).changes,
    ['first valid version (no earlier valid copy to compare with)', protectionNote('"gw"')]);
});

test('the first valid version after a missing start says where the fixed protection applies (watcher)', async () => {
  rmSync(SSH_RULES_PATH, { force: true });
  const fresh = await freshRules();
  const seen = [];
  const stop = fresh.startSshRulesWatcher((rev) => seen.push(rev), { intervalMs: 50 });
  try {
    await sleep(150);
    writeFileSync(SSH_RULES_PATH, JSON.stringify({ ...empty(), hosts: { gw: { gatewayHost: true } } }));
    await waitFor(() => seen.length > 0);
    const last = (await auditLines()).at(-1);
    assert.equal(last.via, 'file');
    assert.deepEqual(last.changes, ['host gw: added', 'host gw: gateway host on', protectionNote('"gw"')]);
  } finally { stop(); }
});

// A second copy of the module, with its own "last seen" state (never looked yet),
// sharing the file, the file locks and the audit log with the first.
let freshCount = 0;
const freshRules = () => import(`../build/sshRules.js?fresh=${++freshCount}`);

test('a save after an unseen hand edit audits the hand edit first (via:file), then the save', async () => {
  await writeSshRules({ version: 1, defaults: {}, groups: { cluster: {} }, hosts: {} }, undefined, ADMIN);
  const auditBefore = (await auditLines()).length;
  // A hand edit no watcher has seen yet.
  writeFileSync(SSH_RULES_PATH, JSON.stringify({ version: 1, defaults: {}, groups: { cluster: { builtin: { 'mkfs': false } } }, hosts: {} }));
  const handRev = (await readSshRules()).revision;
  const rev = await writeSshRules({ version: 1, defaults: {}, groups: { cluster: { builtin: { 'mkfs': false, 'fork-bomb': false } } }, hosts: {} }, undefined, ADMIN);
  const added = (await auditLines()).slice(auditBefore);
  assert.equal(added.length, 2, JSON.stringify(added));
  assert.equal(added[0].via, 'file');
  assert.equal(added[0].revision, handRev);
  assert.deepEqual(added[0].changes, ['group cluster: builtin mkfs on → off']);
  assert.equal(added[1].via, 'admin');
  assert.equal(added[1].revision, rev);
  assert.deepEqual(added[1].changes, ['group cluster: builtin fork-bomb on → off']);
});

test('a save over an unseen invalid hand edit audits the invalid file with its error first', async () => {
  await writeSshRules(empty(), undefined, ADMIN);
  const auditBefore = (await auditLines()).length;
  writeFileSync(SSH_RULES_PATH, '{ not json');
  const listened = [];
  const off = onSshRulesChanged((r) => listened.push(r));
  let rev;
  try {
    rev = await writeSshRules({ version: 1, defaults: { builtin: { 'mkfs': false } }, groups: {}, hosts: {} }, undefined, ADMIN);
  } finally { off(); }
  assert.deepEqual(listened, [rev], 'one change event for the save, not one more for the hand edit');
  const added = (await auditLines()).slice(auditBefore);
  assert.equal(added.length, 2, JSON.stringify(added));
  assert.equal(added[0].via, 'file');
  assert.match(added[0].error, /JSON/);
  assert.equal(added[1].via, 'admin');
  // diffed against the last good copy (empty), not against nothing
  assert.deepEqual(added[1].changes, ['defaults: builtin mkfs on → off']);
});

test('a failed save that audited an unseen hand edit still announces that edit', async () => {
  await writeSshRules(empty(), undefined, ADMIN);
  writeFileSync(SSH_RULES_PATH, JSON.stringify({ ...empty(), groups: { byhand: {} } }));
  const { revision } = await readSshRules();
  const listened = [];
  const off = onSshRulesChanged((r) => listened.push(r));
  try {
    await assert.rejects(writeSshRules(empty(), undefined, ADMIN, async () => { throw new Error('disk full'); }), /disk full/);
  } finally { off(); }
  assert.deepEqual(listened, [revision]);
  assert.equal((await readSshRules()).revision, revision);
  assert.deepEqual((await auditLines()).at(-1).changes, ['group byhand: added']);
});

test('a rules file that cannot be read is reported and audited once, and again only after it could be read', async () => {
  await writeSshRules(empty(), undefined, ADMIN);
  const logged = [];
  const real = console.error;
  console.error = (...a) => { logged.push(a.join(' ')); };
  const stop = startSshRulesWatcher(() => undefined, { intervalMs: 50 });
  const aboutReading = () => logged.filter(l => /cannot be read/.test(l));
  try {
    await sleep(150);
    const before = (await auditLines()).length;
    for (const round of [1, 2]) {
      // A folder under that name: reading it fails on every system, whoever runs the test.
      // Renamed, not deleted: on Windows a deleted name stays taken while a poll has it open.
      renameSync(SSH_RULES_PATH, `${SSH_RULES_PATH}.aside`);
      mkdirSync(SSH_RULES_PATH);
      await waitFor(() => aboutReading().length === round);
      await sleep(300); // several more polls
      assert.equal(aboutReading().length, round, logged.join('\n'));
      const added = (await auditLines()).slice(before).filter(l => /cannot be read/.test(l.error));
      assert.equal(added.length, round);
      assert.deepEqual([added.at(-1).via, added.at(-1).revision, added.at(-1).changes], ['file', 'unknown', []]);
      renameSync(SSH_RULES_PATH, `${SSH_RULES_PATH}.folder${round}`);
      renameSync(`${SSH_RULES_PATH}.aside`, SSH_RULES_PATH);
      await sleep(200);
    }
  } finally { stop(); console.error = real; }
});

test('watcher whose first look finds an invalid file does not diff the next valid edit against empty rules', async () => {
  // A big valid file, then broken before this copy of the module ever looks.
  const big = { version: 1, defaults: { builtin: { 'mkfs': false, 'fork-bomb': false } }, groups: { cluster: {}, dmz: {} }, hosts: { web01: { group: 'cluster' } } };
  await writeSshRules(big, undefined, ADMIN);
  writeFileSync(SSH_RULES_PATH, '{ broken');
  const fresh = await freshRules();
  const seen = [];
  const stop = fresh.startSshRulesWatcher((rev) => seen.push(rev), { intervalMs: 50 });
  try {
    await sleep(150);
    assert.deepEqual(seen, [], 'the first look is the starting point, not a change');
    const auditBefore = (await auditLines()).length;
    const next = { ...big, hosts: { web01: { group: 'dmz' } } };
    writeFileSync(SSH_RULES_PATH, JSON.stringify(next));
    await waitFor(() => seen.length > 0);
    const added = (await auditLines()).slice(auditBefore);
    assert.equal(added.length, 1, JSON.stringify(added));
    assert.equal(added[0].via, 'file');
    assert.equal(added[0].error, undefined);
    assert.deepEqual(added[0].changes, ['first valid version (no earlier valid copy to compare with)', protectionNote('none')]);
  } finally { stop(); }
  // and the edit after that is a normal diff
  const seen2 = [];
  const stop2 = fresh.startSshRulesWatcher((rev) => seen2.push(rev), { intervalMs: 50 });
  try {
    const auditBefore = (await auditLines()).length;
    writeFileSync(SSH_RULES_PATH, JSON.stringify({ ...big, hosts: {} }));
    await waitFor(() => seen2.length > 0);
    const added = (await auditLines()).slice(auditBefore);
    assert.deepEqual(added.map(a => a.changes), [['host web01: removed']]);
  } finally { stop2(); }
});

test('with the bundled rule set unavailable, a save throws SshRulesUnavailableError (503) and nothing is written', async () => {
  const fresh = await freshRules();
  const before = await readSshRules();
  fresh.__setRuleSet(null, 'Cannot find module rule-set.js');
  try {
    await assert.rejects(fresh.writeSshRules(empty(), undefined, ADMIN), (e) => {
      assert.ok(e instanceof fresh.SshRulesUnavailableError, String(e));
      assert.equal(e.status, 503);
      assert.match(e.message, /bundled ssh-mcp/);
      return true;
    });
    assert.equal((await readSshRules()).text, before.text);
    assert.deepEqual(fresh.sshRulesSaveFailure(new fresh.SshRulesUnavailableError('x')), { status: 503, body: { error: 'x', code: 'SSH_RULES_UNAVAILABLE' } });
  } finally { fresh.__setRuleSet(); }
  // and the mapping of the other failures
  assert.equal(fresh.sshRulesSaveFailure(new fresh.SshRulesValidationError('bad')).status, 400);
  const stale = fresh.sshRulesSaveFailure(new StaleRevisionError('r'));
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'STALE_REVISION');
  assert.equal(fresh.sshRulesSaveFailure(new Error('disk full')).status, 500);
});
