import { describe, expect, it } from 'vitest';
import { ALLOWED, REFUSED, expectAll } from './strict-path-ways.js';
import { prefixMatcher } from '../../../src/patchbay/rule-set.js';
import { protectedHitInCommand } from '../../../src/patchbay/protected-text.js';

// Patchbay: the `\;` that ends find's -exec, and brace lists at the start of a word, for
// custom write-path rules and the fixed protection alike. Text for the checker only.

const wrap = (c: string) => `sudo -p "" -S sh -c '${`exec 0</dev/null; ${c}`.replace(/'/g, "'\\''")}'`;

describe('the word \\; of find', () => {
  it('is no path for a rule without a drive letter', () => {
    const fine = ['find /opt -name x -exec rm {} \\;', 'find /opt -exec chmod 644 {} \\; -exec touch {} \\;', 'find /opt -ok rm {} \\; ; touch y', 'sh -c "find /opt -exec rm {} \\;"', 'touch \\; x'];
    expectAll('/srv/app', [...fine, ...fine.slice(0, 3).map(wrap)], ALLOWED);
  });

  it('hides nothing around it', () => expectAll('/srv/app', [
    'find /srv -exec rm {} \\;', 'find /srv/app -exec rm {} \\;', 'find / -exec rm {} \\;', 'find /opt -exec rm /srv/app/x \\;', 'find /opt -exec rm {} \\; -exec rm /srv/app/x \\;', 'find /opt -exec touch {} \\; ; rm -rf /srv/app',
    'touch \\; /srv/app', 'touch /srv/app \\;', 'touch \\;/srv/app', 'touch /srv\\;/app /srv', 'cd /srv ; find . -exec touch app/{} \\; ; rm -rf app', 'cd /srv; touch \\; app/x', 'cd .. ; touch \\; app',
    'rm -rf \\', 'rm -rf \\ ;', 'rm -rf \\\\;', wrap('find /srv -exec rm {} \\;'),
  ], REFUSED));

  it('is the root for a drive rule, where cmd reads it so, except at the end of an -exec of find', () => {
    expectAll('C:\\Data\\App', ['find D:/x -exec touch {} \\;', 'find D:/x -exec touch {} \\; -execdir touch {} \\; -print', 'sudo find D:/x -okdir touch {} \\;', 'touch x; find D:/x -exec touch {} \\;'], ALLOWED);
    expectAll('C:\\Data\\App', [
      'del /q \\;', 'del /q \\; x', 'rd /s /q \\; -exec', 'find D:/x -name y \\;', 'echo find -exec x & del /q \\;', 'find D:/x -exec touch {} \\; & del /q \\;', 'find D:/x -exec touch {} \\; | del /q \\;',
      'find D:/x -exec touch {} \\;\ndel /q \\;', 'findx -exec del \\;', 'find D:/x -exec touch C:/Data/App/y \\;', 'find $(del -exec \\; )',
      // PowerShell ends a command at any `;`, so a new one may follow a `\\;`.
      'find D:/x -exec touch {} \\; rm -r -- -exec , \\;', 'find D:/x -exec touch {} \\; del \\;',
    ], REFUSED);
  });

  it('is read in linear time', () => {
    const matchers = [prefixMatcher('/srv/app'), prefixMatcher('C:\\Data\\App')];
    for (const c of ['touch x' + ' \\;'.repeat(20_000), 'find /opt -exec touch' + ' \\;'.repeat(20_000), 'find ' + '-exec '.repeat(10_000) + '\\;']) {
      const start = performance.now();
      protectedHitInCommand(matchers, c);
      expect(performance.now() - start, c.slice(0, 20)).toBeLessThan(3000);
    }
  });
});

describe('a brace list at the start of a word', () => {
  it('is read as each of its entries', () => {
    expectAll('/srv/app', [
      'rm -rf {/srv,/opt}/app', 'rm -rf {/opt,/srv}/app', 'rm -rf {/opt,/srv/app}', 'rm -rf {/opt/x,/srv}', 'rm -rf {,/srv}/app', 'rm -rf {/srv,/opt}/{app,x}', 'rm -rf {/srv,/opt}/a*', 'rm -rf {/s*,/opt}/app',
      'rm -rf {{/srv,/x},/opt}/app', 'rm -rf {/x,{/y,/srv}}/app', 'rm -rf {"/srv",/opt}/app', 'rm -rf {/srv,"/o pt"}/app', 'rm -rf {../srv,x}/app', 'cd /srv && rm -rf {app,x}', 'tar cf x -C{/srv,/opt}/app .',
      'rm -rf {/opt,/s{r,q}v}/app', 'rm -rf {/opt,/srv}/app/*[!}]', 'touch {/x,/srv}/app/a}', 'rm -rf {/opt,{/x,/sr}v}/app', 'rm -rf {,}{/srv,/opt}/app', "rm -rf {'}{',/srv}/app", 'rm -rf {{,x},y}/srv/app', "rm -rf {'}',/srv}/app", "rm -rf {'{',/srv}/app", 'rm -rf {,{x,y}}/s*/app', 'dd if=x of={/opt,/srv}/app', 'rm -rf {/s,/o}rv/app', 'echo x >{/srv,/opt}/app',
    ], REFUSED);
    expectAll('/srv/app', [
      'rm -rf {/opt,/var}/app', 'rm -rf {/srv,/opt}/logs', 'cp {a,b}/c /tmp', "awk '{print $1,$2}' f > o", 'curl -d \'{"path":"/opt","x":1}\' -o f https://192.0.2.1/', 'touch {a,b}.txt', 'rm -rf {/srv/x,/srv/y}',
    ], ALLOWED);
  });

  it('may name the home folder', () => expectAll('/home/bob/x', ['rm -rf {~,y}', 'rm -rf {y,$HOME}'], REFUSED));

  it('is read in bounded time', () => {
    const start = performance.now();
    expectAll('/srv/app', [`rm ${'{,}'.repeat(1600)}/srv/app`], REFUSED);
    expect(performance.now() - start).toBeLessThan(3000);
    const matchers = Array.from({ length: 600 }, (_, i) => prefixMatcher(`/srv/${i}/app`));
    for (const c of ['rm {' + '/a,'.repeat(15_000) + '}' + '/b'.repeat(8_000), 'rm ' + '{/a,/b}/c '.repeat(6_000), 'rm ' + '{'.repeat(30_000) + ','.repeat(30_000)]) {
      const start = performance.now();
      protectedHitInCommand(matchers, c);
      expect(performance.now() - start, c.slice(0, 20)).toBeLessThan(5000);
    }
  });
});
