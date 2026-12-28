import { describe, expect, it } from 'vitest';
import { ALLOWED, REFUSED, expectAll, expectUploads } from './strict-path-ways.js';
import { prefixMatcher } from '../../../src/patchbay/rule-set.js';
import { protectedHitInCommand } from '../../../src/patchbay/protected-text.js';

// Patchbay: a wildcard that could expand to a protected path, or to a folder above it,
// for custom write-path rules and the fixed protection alike.

describe('wildcards that could name a protected path', () => {
  it('are refused in a command that is not read-only', () => {
    expectAll('/srv/app', [
      'rm -rf /srv/*', 'rm -rf /srv/a*', 'rm -rf /srv/{app,x}', 'rm -rf /s*/app', 'rm -rf /*', 'rm -rf /srv/?pp', 'rm -rf /srv/a[p]p', 'rm -rf /srv/*p', 'rm -rf /s*',
      'rm -rf /{srv,opt}', 'rm -rf /{srv,opt}/app', 'rm -rf /srv/a{pp,b}/x', 'rm -rf /srv/{a..c}pp', 'rm -rf /srv/{"a b",app}', 'rm -rf /srv/@(app|x)', 'rm -rf /*/*', 'rm -rf /**/x',
      'rm -rf "/srv"/*', "rm -rf '/srv/'a*", 'rm -rf //srv//a*', 'rm -rf /srv/./a*', 'rm -rf /opt/../srv/a*', 'rm -rf /*/app/x', 'rm /s*/a*/x/y',
      'cd /srv && rm -rf a*', 'cd /opt/x && rm -rf ../../srv/a*', 'rm -rf ../s*/app', 'rm -rf ../a*', 'rm -rf ../*', 'cd .. && rm -r a*', 'echo x > /s*/app/f', 'echo x >/srv/a*',
      'mv /srv/* /tmp', 'cp /srv/{app,b} /tmp', 'sh -c "rm -rf /srv/*"', 'tar cf x.tar -C/s* app', 'rsync --files=/srv/a* x y', 'find /srv/a* -delete', 'rm /SRV/A*',
    ], REFUSED);
    expectAll('C:\\Data\\App', [
      'del C:\\Data\\*', 'del c:\\da*\\app\\x', 'del C:*', 'del \\Data\\a*', 'rm -rf /c/Da*', 'rm -rf /mnt/c/*', 'rm -rf /cygdrive/c/data/{app,x}', 'rm -rf /mnt/*/Data',
    ], REFUSED);
    expectAll('/home/bob/app', ['rm -rf ~/*', 'rm -rf ~/a*', 'rm -rf $HOME/{app,x}', 'rm -rf /home/*/app', 'rm -rf ~/*/x', 'cd ~ && rm -rf *'], REFUSED);
  });

  it('that cannot name it are not', () => {
    expectAll('/srv/app', [
      'rm /tmp/*.log', "find /opt -name '*.x' -delete", "sed 's/[a-z]*//' f", "sed -i 's/[a-z]*//' f", "awk '{print}' f", "awk '{print $1,$2}' f", 'rm *.o', 'rm -rf *', 'cp a/{b,c} /tmp',
      'rm /srv/*.log', 'rm /srv/b*', 'rm /srv/x*/y', 'rm /srv/{x', 'rm /srv/?', 'rm /srv/a?', 'rm /srv/ap[p', 'rm ../*.log', 'cp ../b* .', 'foo.exe /?', 'cd .. && [ -f x ] && touch y',
      'cd .. && test $? -eq 0 && touch y', "cd ../x && awk '{print $1}' f > o", 'cd .. && find . -name x -exec touch {} +', "sed -i -E '/(foo|bar)/d' f", "sed -i '/^[a-z]*$/d' f",
      "echo '*/5 * * * * x' | crontab -", 'docker run -v /tmp/x:/y:rw img[0]', "curl 'https://192.0.2.1/x?a=*' -o f", "psql -c 'select count(*) from a'",
    ], ALLOWED);
    expectAll('/home/bob/app', ['rm ~/*.log', 'rm -rf ~/.cache/*', 'rm -rf /home/*/x', 'rm $HOME/z*'], ALLOWED);
    expectAll('C:\\Data\\App', ['del C:\\Data\\*.log', 'del D:\\*', 'del C:\\Temp\\*', 'rm -rf /mnt/d/*'], ALLOWED);
  });

  it('the cost: text that looks like one', () => {
    // After a climb every word counts, and a quoted `{…,…}` reads like a brace list; so
    // does a pattern that starts with `/` and matches a whole component.
    expectAll('/srv/app', ["cd ../x && awk '{print $1,$2}' f > o", 'rm -rf ../*', "cd .. && prettier -w '**/*.js'"], REFUSED);
    expectAll('/srv', ["sed -i '/[a-z]*/d' f"], REFUSED);
  });

  it('do not stop a read-only command', () => {
    expectAll('/srv/app', ['ls /srv/*', 'cat /srv/a*/x', 'grep a /srv/app/*.log', 'du -sh /srv/*'], ALLOWED);
  });

  it('SFTP takes a path as it is: it expands none', () => {
    expectUploads('/srv/app', ['/srv/a*', '/srv/*', '/s*/app'], ALLOWED);
  });

  it('a command with a huge number of wildcard words is refused without testing them all', () => {
    const matchers = Array.from({ length: 600 }, (_, i) => prefixMatcher(`${'/q'.repeat(140)}/${i}`));
    const command = `rm ${Array.from({ length: 6000 }, (_, i) => `../b*${i}`).join(' ')}`;
    const start = performance.now();
    expect(protectedHitInCommand(matchers, command)).toBe(matchers[0]);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it('long runs of braces are read in linear time', () => {
    const matchers = [prefixMatcher('/srv/app')];
    for (const command of [`rm ${'{'.repeat(60_000)}`, `rm ../${'{/'.repeat(30_000)}`, `rm /${'{/'.repeat(30_000)}`]) {
      const start = performance.now();
      protectedHitInCommand(matchers, command);
      expect(performance.now() - start, command.slice(0, 9)).toBeLessThan(2000);
    }
  });
});
