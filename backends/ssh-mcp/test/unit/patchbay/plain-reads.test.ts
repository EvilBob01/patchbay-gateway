import { describe, expect, it } from 'vitest';
import { READ, REFUSED, expectAll, verdicts } from './strict-path-ways.js';
import { onlyReads } from '../../../src/patchbay/plain-reads.js';

// Patchbay: everyday reads pass a custom write-path rule. The fixed protection refuses
// them as before.

const PATH = '/srv/app';

/** Read-only in any shell, so also in an interactive session. */
const ANYWHERE = [
  'ls /srv/app 2>/dev/null', 'ls /srv/app >/dev/null', 'ls /srv/app > /dev/null', 'ls /srv/app 2>&1', 'ls /srv/app >/dev/null 2>&1',
  'cat /srv/app/x | grep a', 'cat /srv/app/x | head', 'cat /srv/app/x | wc -l', "grep -v '^#' /srv/app/x 2>/dev/null | sort | uniq -c | head -5", 'cat "/srv/app/a b" | tail -1',
  "grep 'a\\.b' /srv/app/x | head", 'ls /srv/app; ls /srv', 'ls /srv/app && cat /srv/app/x || echo none', 'ls /srv/* 2>/dev/null',
  // A comment only takes away from what runs.
  'cat /srv/app/x # 2>/dev/null',
  'sudo cat /srv/app/x', 'sudo -n cat /srv/app/x', 'sudo -n -H ls -la /srv/app', 'sudo --non-interactive cat /srv/app/x', 'sudo -S cat /srv/app/x', 'sudo cat /srv/app/x 2>/dev/null | grep a',
];

/** Only where the shell ends with the call. */
const WITH_CD = [
  'cd /srv/app && ls', 'cd /srv/app; ls', 'cd /srv/app || ls', 'cd /srv && cd app && ls -la', 'cd "/srv/app" && cat x | head', 'cd /srv/app 2>/dev/null && ls', 'cd /srv/app && sudo cat x', 'cd / && ls srv',
];

const NEVER = [
  'cd /srv/app && touch foo', 'cd /srv/app; rm x', 'sudo rm /srv/app/x', 'sudo tee /srv/app/x', 'sudoedit /srv/app/x', 'sudo -e /srv/app/x', 'sudo -s cat /srv/app/x', 'sudo -i cat /srv/app/x',
  "sudo -u x sh -c 'cat /srv/app/x'", 'sudo -D /srv/app ls', 'sudo --chdir=/srv/app ls', 'sudo sh -c "cat /srv/app/x"', 'sudo PATH=/tmp cat /srv/app/x', 'sudo sudo cat /srv/app/x', 'sudo env cat /srv/app/x',
  'cat x > /srv/app/y 2>/dev/null', 'cat x >/srv/app/y', 'ls > /dev/null/../../srv/app/x', 'ls /srv/app >/dev/null/x', 'ls /srv/app >/dev/nullx', 'ls /srv/app >/dev/null"x"', 'ls /srv/app 2>/tmp/x', 'ls /srv/app >>/tmp/x', 'ls /srv/app 3>/dev/null',
  'cd /srv/app && ls | tee x', 'cat /srv/app/x | tee y', 'cat /srv/app/x | sh', 'ls /srv/app | xargs rm', 'ls /srv/app | xargs cat', 'cp /srv/app/x /tmp', 'tar cf /tmp/a.tar /srv/app', 'cd /srv/app && cp x /tmp && ls',
  'cat /srv/app/x & rm y', 'ls /srv/app &', 'ls /srv/app |& cat', 'ls /srv/app;', 'ls /srv/app;; ls', 'ls /srv/app\nls', 'cat /srv/app/x;\nls', 'cat /srv/app/x | \u00a0head', 'ls $(cat /srv/app/x) 2>/dev/null', 'ls `cat /srv/app/x` | head', 'cat < /srv/app/x | head', 'cat <(ls /srv/app) | head',
  'cat /srv/app/$X | head', 'cat /srv/app/x\\ y | head', '(cd /srv/app && ls)', '{ ls /srv/app; ls; }', '! ls /srv/app 2>/dev/null', 'ls /srv/app 2>/dev/null; rm -rf ../x',
  "cat /srv/app/x | grep 'a", 'cat /srv/app/x | grep "a', "cat /srv/app/x | grep 'a|b'", "echo '; ls' /srv/app; rm '", 'cd /srv/app', 'cd /srv/app 2>/dev/null', 'cd /srv/app; cd /tmp', 'cd /srv/a* && ls', 'cd $X/srv/app && ls',
  'cd -P /srv/app && ls', 'pushd /srv/app && ls', 'cd /srv/app && ./x', 'cd /srv/app && /srv/app/ls', 'cd /srv/app && find . -delete', 'cd /srv/app && sort -o x y', 'find /srv/app -exec cat {} + | head', 'PATH=/tmp ls /srv/app 2>/dev/null',
  // `printf -v` sets a shell variable, so the next command could be another program.
  'printf -v PATH /tmp; cat /srv/app/x', '"printf" -v PATH /tmp && cat /srv/app/x',
  // `git status` rewrites the repository's index.
  'cd /srv/app && git status', 'cd /srv/app && "git" log | head', 'dir C:\\x\\srv\\app 2>/dev/null', "cat 'a\\' ; ls /srv/app '",
];

describe('reads on a custom write-path rule', () => {
  it('pass a custom rule and not the fixed protection', () => {
    const of = verdicts(PATH);
    for (const command of [...ANYWHERE, ...WITH_CD]) expect(of(command, { ownShell: true }), command).toEqual(READ);
  });

  it('a `cd` stays refused where the shell outlives the call, and where the caller does not say', () => {
    expectAll(PATH, ANYWHERE, READ);
    expectAll(PATH, WITH_CD, REFUSED);
  });

  it('everything else that names the path stays refused', () => {
    const of = verdicts(PATH);
    for (const command of NEVER) {
      expect(onlyReads(command, true), command).toBe(false);
      if (/\/srv\/a|C:/.test(command)) expect(of(command, { ownShell: true }), command).toEqual(REFUSED);
    }
  });

  it('history expansion is not read in an interactive session', () => {
    expect(onlyReads('cat /srv/app/x | grep !rm', false)).toBe(false);
  });

  it('a certain write still counts: a rule on /dev', () => {
    expectAll('/dev', ['ls /srv >/dev/null'], REFUSED);
  });

  it('the class, and so the approval, of a sudo read does not change', () => {
    const of = verdicts(PATH);
    expect(of('sudo cat /srv/app/x').custom).toBe('allow');
  });

  it('the wrapper of privileged-command is read through', () => {
    const wrap = (c: string) => `sudo -p "" -S sh -c '${`exec 0</dev/null; ${c}`.replace(/'/g, "'\\''")}'`;
    const of = verdicts(PATH);
    for (const c of ['cat /srv/app/x', "grep 'a' /srv/app/x | head", 'cd /srv/app && ls']) expect(of(wrap(c)), c).toEqual(READ);
    for (const c of ['rm /srv/app/x', 'cat /srv/app/x | tee y', 'cd /srv/app; touch x', 'cat /srv/app/x > y']) expect(of(wrap(c)), c).toEqual(REFUSED);
    expect(onlyReads(`${wrap('cat /srv/app/x')}; rm y`, true)).toBe(false);
    expect(onlyReads(`sudo -p "" -S sh -c 'exec 0</dev/null; cat x' rm 'y'`, true)).toBe(false);
  });

  it('gives up on a long list of commands', () => {
    const start = performance.now();
    expect(onlyReads(`${'ls;'.repeat(20000)}ls`, true)).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
