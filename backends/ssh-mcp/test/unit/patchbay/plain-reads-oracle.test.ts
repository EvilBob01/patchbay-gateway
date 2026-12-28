import { describe, expect, it } from 'vitest';
import { onlyReads } from '../../../src/patchbay/plain-reads.js';

// Patchbay: every command that plain-reads.ts accepts is read again by small readers written
// for this test, one per shell family. They share nothing with src: each must find only
// known pure reads. Commands are text; nothing runs them.

type Shell = 'bash' | 'dash' | 'csh' | 'cmd' | 'powershell';
interface Run { words: string[]; files: string[] }

/** The commands `text` starts in `shell`, with the files their redirects write; null when it is not simple enough to say. */
export function runs(text: string, shell: Shell): Run[] | null {
  const out: Run[] = [];
  let run: Run = { words: [], files: [] };
  let word: string | null = null;
  let toFile = false;
  const endWord = (): void => {
    if (word === null) return;
    if (toFile) run.files.push(word); else run.words.push(word);
    toFile = false; word = null;
  };
  const endRun = (): void => { endWord(); if (run.words.length + run.files.length > 0) out.push(run); run = { words: [], files: [] }; };
  const singles = shell === 'cmd' ? '' : shell === 'powershell' ? "'\u2018\u2019\u201a\u201b" : "'";
  const doubles = shell === 'powershell' ? '"\u201c\u201d\u201e' : '"';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (shell === 'csh' && c === '!') return null; // history
    const quote = singles.includes(c) && singles !== '' ? singles : doubles.includes(c) ? doubles : null;
    if (quote !== null) {
      let j = i + 1;
      while (j < text.length && !quote.includes(text[j])) {
        if (quote === doubles && '$`\\'.includes(text[j]) && shell !== 'cmd') return null;
        j++;
      }
      if (j >= text.length && shell !== 'cmd') return null;
      word = (word ?? '') + text.slice(i + 1, j);
      i = j;
    } else if (c === ' ' || c === '\t') endWord();
    else if (c === '\n' || c === '\r' || (c === ';' && shell !== 'cmd') || c === '|') endRun();
    else if (c === '&') {
      if (shell === 'bash' && text[i + 1] === '>') { endWord(); toFile = true; i++; } else endRun();
    } else if (c === '>') {
      // A number right before it is part of the redirect, except in csh.
      if (shell !== 'csh' && word !== null && /^[0-9]$/.test(word)) word = null;
      endWord();
      if (text[i + 1] === '>') i++;
      if (text[i + 1] === '&') {
        i++;
        if (shell !== 'csh' && /[0-9]/.test(text[i + 1] ?? '')) { i++; continue; }
      }
      toFile = true;
    } else if ('$`(){}<\\'.includes(c) && shell !== 'cmd') return null;
    else word = (word ?? '') + c;
  }
  endRun();
  return out;
}

const PURE = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'du', 'stat', 'echo', 'sort', 'uniq', 'cd']);

/** Why `text` is more than reads in `shell`, or null when it is not. */
export function wrong(text: string, shell: Shell): string | null {
  const all = runs(text, shell);
  if (all === null) return 'not simple';
  // csh stops at a second redirect of one command ("Ambiguous output redirect").
  for (const { words, files } of all) {
    const args = words[0] === 'sudo' ? words.slice(1).filter((w, i, a) => !(w.startsWith('-') && a.slice(0, i).every((x) => x.startsWith('-')))) : words;
    if (args.length === 0) return 'only a redirect';
    if (!PURE.has(args[0])) return `runs ${args[0]}`;
    if (args[0] === 'sort' && args.some((a) => /^-[^-]*o|^--o/.test(a))) return 'sort -o';
    if (args[0] === 'uniq' && args.slice(1).filter((a) => !a.startsWith('-')).length > 1) return 'uniq writes its second operand';
    if (shell === 'csh' && files.length > 1) continue;
    if (files.some((f) => f !== '/dev/null' && !(shell === 'csh' && f === '1'))) return `writes ${files.join()}`;
  }
  return null;
}

const SHELLS: Shell[] = ['bash', 'dash', 'csh', 'cmd', 'powershell'];
const SEEDS = [
  'ls /srv/app', 'cat /srv/app/x | grep a | head', 'cd /srv/app && ls -la', "cd '/srv/app/a b' && cat y", 'cd "/srv/app" ; cat x', 'sudo -n cat /srv/app/x', 'cat /srv/app/x 2>/dev/null', 'ls /srv/app >/dev/null 2>&1; ls',
  "grep 'a b' /srv/app/x || echo none", 'sort /srv/app/x | uniq -c', 'uniq /srv/app/x', 'cat a > /dev/null && ls b', "cd 'C:\\Data\\App' && cat y",
];
const BITS = ['&>/dev/null', '&> /dev/null ', '&', '&&', '|', ';', '\n', "'", '"', '\u2018', '\u2019', '\u201c', '\u201d', ' rm x ', 'rm', ' ', '2', '1', '>', '>/dev/null', '2>/dev/null', '2>&1', '>&', ' touch y', '/dev/null', '-o', '\\', '%', '^', '!', '#', '{', '}', '(', ')', '$', '`', '\t', ','];

/** A small seeded generator, so a failure can be repeated. */
function random(seed: number): (n: number) => number {
  let a = seed;
  return (n) => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n; };
}

describe('accepted reads, read again by other readers', () => {
  it('the readers see the known tricks', () => {
    for (const [c, shell] of [
      ['cat /etc/hostname &>/dev/null rm -rf /srv/app', 'dash'], ["cd 'a&del /q x&rem ' && cat y", 'cmd'], ["cd 'a\u2019; del x; \u2018' && cat y", 'powershell'], ['uniq a 2>/dev/null', 'csh'], ['ls a; rm b', 'bash'], ['ls > x', 'bash'],
    ] as const) expect(wrong(c, shell), c).not.toBeNull();
    for (const c of SEEDS) for (const shell of SHELLS) if (!(shell === 'cmd' && /;|'/.test(c))) expect(wrong(c, shell), `${shell}: ${c}`).toBeNull();
  });

  it('nothing accepted is more than reads, in any of the shells', () => {
    const pick = random(20261223);
    const bad: string[] = [];
    let accepted = 0;
    for (let n = 0; n < 15_000; n++) {
      let c = SEEDS[pick(SEEDS.length)];
      for (let k = 1 + pick(3); k > 0; k--) { const at = pick(c.length + 1); c = c.slice(0, at) + BITS[pick(BITS.length)] + c.slice(at); }
      if (!onlyReads(c, true)) continue;
      accepted++;
      for (const shell of SHELLS) {
        const why = wrong(c, shell);
        if (why !== null && !(shell === 'cmd' && cmdIsHarmless(c))) bad.push(`${shell}: ${JSON.stringify(c)}: ${why}`);
      }
    }
    expect(accepted).toBeGreaterThan(200);
    expect(bad.slice(0, 15), `${bad.length} in all`).toEqual([]);
  }, 60_000);
});

/** cmd has no `;` and no single quotes: text it splits differently still only starts what stands after `&` or `|`. */
function cmdIsHarmless(text: string): boolean {
  return (runs(text, 'cmd') ?? []).every(({ words, files }) => (words.length === 0 || PURE.has(words[0]) || words[0] === 'sudo')
    && !(words.includes('uniq') && words.some((w) => w.includes(';'))) && !(words.includes('sort') && words.some((w) => /^-[^-]*o|^--o/.test(w))) && files.every((f) => /^\/dev\/null;?$/.test(f)));
}
