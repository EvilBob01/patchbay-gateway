import { describe, expect, it } from 'vitest';
import { MAX_SCANNED_COMMAND, protectedHitInCommand } from '../../../src/patchbay/protected-text.js';
import { prefixMatcher } from '../../../src/patchbay/rule-set.js';

// Patchbay: the fixed protection's text scan on its own, below the engine's size limit.

const matchers = [prefixMatcher('/var/lib/patchbay'), prefixMatcher('/etc/patchbay')];

describe('protectedHitInCommand', () => {
  it('refuses (first protected path) a command longer than the limit, and only then', () => {
    expect(MAX_SCANNED_COMMAND).toBe(64 * 1024);
    expect(protectedHitInCommand(matchers, 'x'.repeat(MAX_SCANNED_COMMAND + 1))).toBe(matchers[0]);
    expect(protectedHitInCommand(matchers, 'x'.repeat(MAX_SCANNED_COMMAND))).toBeNull();
  });

  it('decodes every $\' on its own, whatever quotes come before it', () => {
    expect(protectedHitInCommand(matchers, `echo "$'" ; rm -rf $'/var/lib'`)).toBe(matchers[0]);
    expect(protectedHitInCommand(matchers, `echo "$'" ; rm -rf $'/etc/patch'bay/x`)).toBe(matchers[1]);
    // Ruling R21: `$'` with a numeric escape is a hit on the first protected path.
    expect(protectedHitInCommand(matchers, `echo "$'" ; rm -rf $'/etc/patch\\x62ay/x'`)).toBe(matchers[0]);
    expect(protectedHitInCommand(matchers, "printf '\\x41' > f")).toBeNull();
  });

  it('reads option tails only right after the option letters, and every = value', () => {
    expect(protectedHitInCommand(matchers, 'tar -C/var/lib -xf x')).toBe(matchers[0]);
    expect(protectedHitInCommand(matchers, 'tar --opt=a=/var/lib -xf x')).toBe(matchers[0]);
    expect(protectedHitInCommand(matchers, 'tar -C/ -xf x')).toBe(matchers[0]);
    expect(protectedHitInCommand(matchers, 'cp -t/tmp/ x')).toBeNull();
    expect(protectedHitInCommand(matchers, 'git commit -m"fix a/b/"')).toBeNull();
  });

  // Just under the limit, so the whole scan runs.
  const n = MAX_SCANNED_COMMAND - 16;
  const adversarial: Record<string, string> = {
    'option word of /a': 'rm -' + '/a'.repeat(n / 2),
    'option word of /': 'rm -' + '/'.repeat(n),
    '../ runs': 'rm ' + '../'.repeat(Math.floor(n / 3)) + 'x',
    'many $\'': 'rm ' + "$'a' ".repeat(Math.floor(n / 5)),
    'many $\' in double quotes': 'echo "' + "$'".repeat(n / 2) + '"',
    'unterminated $\'': "rm $'" + 'a\\'.repeat(n / 2),
    'many cd': 'cd /tmp; '.repeat(Math.floor(n / 9)) + 'rm x',
    'many relative cd': 'cd a; '.repeat(Math.floor(n / 6)) + 'rm x y',
    'many climbing cd': 'cd ..; '.repeat(Math.floor(n / 7)) + 'rm x y',
    'many words after cd': 'cd /tmp/a/b; rm ' + 'x/y '.repeat(Math.floor(n / 4)),
    'many =': 'rm ' + 'a='.repeat(n / 2),
    'many )': 'rm ' + ')'.repeat(n - 4) + 'a',
    'many quotes and backslashes': 'rm ' + `a'b"c\\`.repeat(Math.floor(n / 6)),
    'many "$\' pairs': 'echo ' + `"$'" `.repeat(Math.floor(n / 6)) + "rm $'x'",
    'many joined $\'': 'rm ' + "a$'b'".repeat(Math.floor(n / 6)),
    'many option climbs': 'rm ' + '-C../x '.repeat(Math.floor(n / 8)),
    'many comments with apostrophes': "echo x # it's\n".repeat(Math.floor(n / 14)) + "rm $'x'",
    'many heredocs': "cat <<'E'\nit's\nE\n".repeat(Math.floor(n / 19)) + "rm $'x'",
    'one heredoc never closed': "cat <<E\n" + "it's $'a'\n".repeat(Math.floor(n / 11)),
    'many line continuations': 'rm ' + 'a\\\n'.repeat(Math.floor(n / 3)),
    'many escaped backslashes at line ends': 'rm ' + 'a\\\\\n'.repeat(Math.floor(n / 4)),
    'many CRLF continuations': 'rm ' + 'a\\\r\n'.repeat(Math.floor(n / 4)),
    'one long backslash run': 'rm ' + '\\'.repeat(n - 8) + 'a',
    'many backslash runs before newlines': 'rm ' + 'a\\\\\\\n'.repeat(Math.floor(n / 5)),
    'many $" strings': 'rm ' + '$"a"b '.repeat(Math.floor(n / 6)),
    'many escapes': 'rm ' + '\\x2f\\101\\u0041\\cA\\n'.repeat(Math.floor(n / 20)),
    'many escapes after "$\'"': 'echo "$\'" ; rm ' + "$'\\x41'a".repeat(Math.floor(n / 10)),
    'many arithmetic shifts': 'echo ' + '$((1<<2)) '.repeat(Math.floor(n / 11)) + "\n$'x'",
    'many heredoc openers on one line': 'cat ' + '<<E '.repeat(Math.floor(n / 4) - 8) + "\n$'x'",
  };
  for (const [label, command] of Object.entries(adversarial)) {
    it(`scans 64 KiB of ${label} in under a second`, () => {
      expect(command.length).toBeLessThanOrEqual(MAX_SCANNED_COMMAND);
      const start = performance.now();
      protectedHitInCommand(matchers, command);
      expect(performance.now() - start, label).toBeLessThan(1000);
    });
  }
});
