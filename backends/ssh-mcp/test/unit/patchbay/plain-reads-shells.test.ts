import { describe, expect, it } from 'vitest';
import { READ, REFUSED, verdicts } from './strict-path-ways.js';
import { onlyReads } from '../../../src/patchbay/plain-reads.js';

// Patchbay: a read passes a custom write-path rule only in a spelling that means the same
// in bash, dash, busybox sh, csh, cmd and PowerShell. The commands here are text for the
// checker; nothing runs them.

const wrap = (c: string) => `sudo -p "" -S sh -c '${`exec 0</dev/null; ${c}`.replace(/'/g, "'\\''")}'`;

/** Refused raw, inside privileged-command's wrapper, and in a session. */
function neverRead(commands: readonly string[], path = '/srv/app'): void {
  const of = verdicts(path);
  for (const c of commands) {
    expect(onlyReads(c, true), c).toBe(false);
    expect(onlyReads(c, false), `session: ${c}`).toBe(false);
    expect(onlyReads(wrap(c), true), `wrapped: ${c}`).toBe(false);
    if (c.includes(path)) {
      expect(of(c, { ownShell: true }), c).toEqual(REFUSED);
      expect(of(c), `session: ${c}`).toEqual(REFUSED);
      expect(of(wrap(c), { ownShell: true }), `wrapped: ${c}`).toEqual(REFUSED);
    }
  }
}

describe('reads that mean the same in every shell', () => {
  // dash reads `a &>f b` as `a &` and `>f b`.
  it('`&>` is never read past', () => neverRead([
    'cat /etc/hostname &>/dev/null rm -rf /srv/app', 'ls &>/dev/null rm /srv/app/x', 'ls /srv &> /dev/null touch /srv/app/x',
    'cat /srv/app/x | head &>/dev/null rm /srv/app/x', 'ls /srv/app &>/dev/null', 'ls /srv/app &>/dev/null; ls', 'ls /srv/app >/dev/null&>/dev/null',
  ]));

  // csh reads the number before `>` as an argument of the command.
  it('a numbered redirect is dropped only at the end of a command', () => {
    neverRead(['ls 2>/dev/null /srv/app', 'cat 1>/dev/null /srv/app/x', 'ls 2>/dev/null -la /srv/app', 'ls /srv/app 2>&1 -la', '2>/dev/null ls /srv/app', 'ls /srv/app 0>/dev/null']);
    const of = verdicts('/srv/app');
    for (const c of ['ls /srv/app 2>/dev/null', 'ls /srv/app 2> /dev/null; ls', 'ls /srv/app >/dev/null 2>&1', 'ls /srv/app 1>/dev/null 2>/dev/null | head', 'ls >/dev/null /srv/app']) {
      expect(of(c, { ownShell: true }), c).toEqual(READ);
    }
  });

  it('a numbered redirect stays on a program that writes to, or sets, an operand', () => {
    neverRead(['uniq /srv/app/x 2>/dev/null', 'cat /srv/app/x | uniq - 2>/dev/null', 'sudo uniq /srv/app/x 1>/dev/null', '"uniq" /srv/app/x 2>&1',
      'cat /srv/app/x; date 2>/dev/null', 'cat /srv/app/x; sudo hostname 2>/dev/null', 'cat /srv/app/x; ifconfig eth0 2>/dev/null']);
    expect(onlyReads('sort /srv/app/x | uniq -c | head -5', true)).toBe(true);
  });

  // `test -v 'a[…]'` and `[` evaluate an index, which can set a variable.
  it('`test` and `[` are not read among other commands', () => neverRead([
    "test -v 'a[PATH=5]'; cat /srv/app/x", "[ -v 'a[PATH=5]' ]; cat /srv/app/x", 'test -f /srv/app/x && echo yes', '"test" -f /srv/app/x && echo yes',
  ]));

  it('a program name with quotes in or on it is not read', () => neverRead([
    "ls' /srv/app' 2>/dev/null", "ls' /srv/app'; ls", '"ls" /srv/app | head', "l's' /srv/app | head", "sudo ls' /srv/app'; ls",
  ]));

  // csh replaces `!…` in one-shot commands too, also in single quotes.
  it('`!` is not read', () => neverRead(['ls a && ls /srv/app/x !#:gs/ls/rm/', "cat /srv/app/x | grep '!rm'", 'cat /srv/app/x | grep !$']));

  // cmd has no `;`: `uniq x ;ls` has two operands there, and uniq writes the second.
  it('`uniq` is not read in a list with `;`', () => {
    neverRead(['uniq /srv/app/x ;ls', 'cat /srv/app/x | uniq ; ls']);
    expect(onlyReads('sort /srv/app/x | uniq && ls', true)).toBe(true);
  });

  // The same for every other program: there the whole rest of the list are its arguments.
  it('a list with `;` also reads as one command', () => {
    neverRead(['find /srv/app ; echo -delete', 'sort /srv/app/x ; echo -o /srv/app/x']);
    for (const c of ['ls /srv/app ; cat /srv/app/x', 'cat /srv/app/x; ls | head', 'cd /srv/app; ls']) expect(onlyReads(c, true), c).toBe(true);
  });

  // PowerShell reads curly quotes as quotes.
  it('curly quotes are not read', () => neverRead(['cat /srv/app/\u2018x | head', 'cat \u201c/srv/app/x\u201d | head']));

  it('`cd` takes a plain folder only', () => {
    neverRead([
      "cd 'a&del /q C:\\Data\\App\\x&rem ' && cat y", "cd 'a|b' && cat y", "cd 'a;b' && cat y", "cd 'a%b%' && cat y", "cd 'a^b' && cat y", "cd 'a\u2019; del x; \u2018' && cat y", 'cd "a\u201d; del x; \u201c" && cat y',
      "cd 'a$b' && cat y", "cd 'a`b' && cat y", 'cd "a!b" && cat y', "cd 'a(b)' && cat y", "cd 'a>b' && cat y", 'cd a@b && cat y', 'cd a,b && cat y', "cd 'a\"b' && cat y", "cd '' && cat y", "cd ' ' && cat y",
      "cd '-x' && cat y", 'cd "-" && cat y', 'cd - && cat y', 'cd +1 && cat y', "cd 'a' 'b' && cat y", 'cd a b && cat y', "cd 'a'b && cat y", "cd 'a*' && cat y", 'cd \u00e4 && cat y',
    ]);
    for (const c of ['cd /srv/app && ls', 'cd ~/a-b_c.d+e && ls', "cd '/srv/app/a b' && ls", 'cd "/srv/app/a b" && ls', "cd 'C:\\Data\\App One' && cat y", 'cd C:/Data && cat y', 'cd .. && ls']) {
      expect(onlyReads(c, true), c).toBe(true);
      expect(onlyReads(c, false), `session: ${c}`).toBe(false);
    }
  });
});
