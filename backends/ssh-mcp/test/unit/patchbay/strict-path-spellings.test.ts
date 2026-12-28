import { describe, expect, it } from 'vitest';
import { ALLOWED, REFUSED, expectAll, expectUploads, verdicts } from './strict-path-ways.js';

// Patchbay: other spellings of a protected path, for custom write-path rules and the
// fixed protection alike.

const HOME_WRITES = [
  'rm ~/app/x', 'rm -rf ~', 'rm -rf ~/', 'rm -rf ~bob', 'rm -rf ~bob/app', 'echo x > ~/app/x', 'echo x >~/app/x', 'echo x>~/app/x', 'sed -i s/a/b/ ~/app/x',
  'cd ~/app && rm x', 'cd ~ && rm app/x', 'cd && rm app/x', 'cd; rm -r app', 'cd ~bob/app; rm x', 'rm ~/x/../app/y',
  'rm $HOME/app/x', 'rm ${HOME}/app/x', 'rm "$HOME/app/x"', 'rm "$HOME"/app/x', 'rm "${HOME}/app"/x', 'rm -rf $HOME', 'rm -rf "${HOME}"', 'cd $HOME && rm -r app', 'cd "$HOME/app" && rm x',
  'tar xf a.tar -C$HOME/app', 'tar xf a.tar --directory=~/app', 'sh -c "rm ~/app/x"', 'cp a ~/APP/x',
];

describe('home folders (R41)', () => {
  it.each(['/home/bob/app', '/root/app', '/Users/bob/app', 'C:\\Users\\bob\\app'])('writes through ~ and $HOME are refused for %s', (path) => {
    expectAll(path, HOME_WRITES, REFUSED);
    if (path !== '/root/app') expectAll(path, ['rm ~/../bob/app/x'], REFUSED);
  });

  it('a rule on the home folder itself, or above it, covers everything in it', () => {
    for (const path of ['/home/bob', '/home', '/root', '/Users/bob', 'C:\\Users\\bob', '/']) {
      expectAll(path, ['rm ~/x', 'rm -rf ~', 'echo x > $HOME/y', 'cd && rm x', 'cd ~ && rm x'], REFUSED);
      expectUploads(path, ['x', './x', '~/x', 'a/b'], REFUSED);
    }
  });

  it('reads, and other files in the home folder, still work', () => {
    expectAll('/home/bob/app', [
      'ls ~', 'cat ~/app/x', 'ls -la ~/app', 'rm ~/other/x', 'echo x > ~/notes.txt', 'touch $HOME/.cache/x', 'cp a ${HOME}/b', 'rm $HOMEDIR/app/x', 'cd ~/src && make',
      'git commit -m "about ~5"', 'rm file~',
    ], ALLOWED);
    // The cost: a lone `~` inside a quoted text, like a lone `/` there.
    expectAll('/home/bob/app', ['git commit -m "~ about 5"', 'git commit -m "/ about 5"'], REFUSED);
  });

  it('a path outside the usual homes: only a home-relative path that could name it', () => {
    expectAll('/srv/app', ['rm ~/app/x', 'cd ~ && rm -r srv/app', 'rm -rf ~/../srv/app'], REFUSED);
    expectAll('/srv/app', ['rm -rf ~', 'cd && make', 'cd ~ && rm x', 'rm ~/x', 'rm -rf $HOME'], ALLOWED);
    expectUploads('/srv/app', ['app/x', '~/app/x', 'x'], ALLOWED);
  });

  it('SFTP uploads are relative to the home folder', () => {
    for (const path of ['/home/bob/app', '/root/app', '/Users/bob/app', 'C:\\Users\\bob\\app']) {
      expectUploads(path, ['app/x', './app/x', '~/app/x', 'app', 'APP/x', 'a/../app/x', '~', '.', '~bob/app/x'], REFUSED);
      expectUploads(path, ['x', 'other/app/x', '~/x', 'ap', '/tmp/app/x'], ALLOWED);
    }
    expectUploads('/home/bob/a/b', ['a', 'a/b', 'a/b/c'], REFUSED);
    expectUploads('/home/bob/a/b', ['a/c', 'b'], ALLOWED);
    // A download is not a write.
    expect(verdicts('/home/bob/app')('sftp:download f', { remotePath: 'app/x' })).toEqual(ALLOWED);
  });
});

describe('a `\\0` in the command', () => {
  it('is read, not a crash', () => {
    expectAll('/srv/app', ["tr '\\0' ' ' < /tmp/x > /tmp/y", "printf 'a\\0' > /tmp/y", 'rm a\\0'], ALLOWED);
    expectAll('/srv/app', ["printf 'a\\0' > /srv/app/x", "tr '\\0' x < a; rm /srv/app/x"], REFUSED);
  });
});

describe('Windows spellings of a drive path', () => {
  it('without the drive letter, and the /c/, /cygdrive/c/ and /mnt/c/ forms', () => {
    expectAll('C:\\Data\\App', [
      'del \\Data\\App\\x', 'del \\data\\app\\x', 'rmdir /s /q \\Data', 'rmdir /s /q \\', 'del /Data/App/x',
      'rm /c/Data/App/x', 'rm -rf /c/Data', 'rm /cygdrive/c/Data/App/x', 'rm -rf /cygdrive/c', 'rm /mnt/c/data/app/x', 'rm -rf /mnt/c/Data', 'cd /mnt/c && rm -r Data/App',
    ], REFUSED);
    expectUploads('C:\\Data\\App', ['/Data/App/x', '/c/Data/App/x', '/C:/Data/App/x', '\\Data\\App\\x', '/Data'], REFUSED);
    expectAll('D:\\', ['rm /d/x', 'rm /mnt/d/x', 'rm -rf /cygdrive/d/x/y'], REFUSED);
  });

  it('other drives and folders, and cmd switches, are not newly refused', () => {
    expectAll('C:\\Data\\App', [
      'del D:\\x', 'rm /d/Data/x', 'cmd /c build.bat', 'del /q x.txt', 'rm /srv/x/data/app2/y', 'rm /mnt/d/x', 'mount /dev/sdb1 /mnt', 'rm /database/x',
    ], ALLOWED);
    expectAll('D:\\', ['cd /d E:\\x', 'rm /srv/x', 'rm /etc/init.d/x'], ALLOWED);
    expectUploads('C:\\Data\\App', ['/srv/data/x', '/d/Data/App2'], ALLOWED);
  });
});
