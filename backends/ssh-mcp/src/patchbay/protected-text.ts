/**
 * Patchbay: does a command's text name one of the protected paths?
 *
 * Used by the fixed protection of the gateway's own folders (`patchbay-protected-paths`)
 * and by the admin's custom `write-path` rules, and only for commands that are not
 * read-only: such a command is refused when this finds a hit. It deliberately
 * over-refuses: a false refusal costs a workaround, a miss costs the protected files.
 *
 * A hit is any of:
 * - a protected prefix as a substring of the raw command or of any word, in the three
 *   path readings (as given, normalized, Windows-lowercased);
 * - an ancestor directory of a protected folder (`/`, `/var`, `/var/lib`) equal to a
 *   word's reading;
 * - an absolute word with a wildcard (`*`, `?`, `[…]`, `{a,b}`, `@(…)`) that could expand to
 *   a protected path, something inside it or a folder above it (`/srv/a*`, `/s?v/app`);
 *   relative and home words with wildcards are tested the same way in the tests below;
 * - all tests below on extra readings of the whole command: every `$'…'` decoded where
 *   bash would decode it (outside other quotes; once more also skipping comments and
 *   heredoc bodies), decoded naively, each of these and the command itself with all
 *   `'`, `"`, `\\` and the `$` of each `$'` removed, and, independent of any quote
 *   state, the command with every numeric ANSI-C escape decoded wherever it stands
 *   (letter escapes kept as their bare letters) and then all quoting removed;
 * - any `$'` together with a numeric escape anywhere in the command (ruling R21);
 * - the same two tests on derived words: every ANSI-C `$'…'` string decoded on its own
 *   (from each `$'` to the next unescaped `'`, whatever quotes come before it) and the
 *   pieces of it, the values between the `=` of a word, the tail of an option word right
 *   after its letters, whatever it starts with (`-C/var/lib`, `-C../var/lib`, `-C/`),
 *   and a word without the grouping `(`/`{` before it or `)`/`}`/`;` after it;
 * - a word that starts at the home folder (`~/x`, `~user/x`, `$HOME/x`, `${HOME}/x`): the
 *   part after it tested like a climbed relative word, and against the protected path's
 *   place in a usual home (`/home/<user>`, `/root`, `/Users/<user>`,
 *   `C:\\Users\\<user>`); the bare home folder is a hit when the path lies in one (R41);
 * - a relative word resolved against the cwd a `cd`/`pushd` to a known path set
 *   earlier in the same sequence (`cd /tmp && rm -rf ../var/lib`); a `cd` is found
 *   behind `(`, `{`, `!`, `builtin`, `command`, `exec`, `time`, the `if`/`while`/`until`
 *   keywords and variable assignments;
 * - a relative word with a `..` segment whose remaining components could name a
 *   protected folder or one of its ancestors from some directory (`../var/lib`,
 *   `../../var/lib/patchbay`, `../lib`), whether or not the cwd is known: the `cd` that
 *   set it may have failed (`cd /a/b/c/d/e ; rm -rf ../../var/lib`). Once a `cd` in the
 *   sequence climbed, every later relative word is tested that way, for the rest of the
 *   sequence (`cd .. && rm -r var/lib/patchbay`). A `cd` to the home folder counts as a
 *   climb, a bare `cd` too.
 *
 * The scan is linear in the command's length, also with many protected paths; a command longer than
 * MAX_SCANNED_COMMAND is a hit on the first protected path without being read.
 *
 * Residuals (documented): a relative word without `..` and with an unknown cwd
 * (`rm -r lib` run from `/var`), home folders in other places, other
 * variables, brace lists that climb (`/srv/x{/../a,y}pp`), zsh's bare `(a|b)`, state
 * carried between separate calls, and options that set another program's cwd
 * (`env -C ..`, `make -C ..`, `git -C ..`).
 */
import { commandSequencesAllReadings } from '../policy/classifier.js';
import { normalizeRemotePath, normalizeRemotePathForWindows } from '../policy/remote-path.js';
import { pathReadings, type PrefixMatcher } from './rule-set.js';

const isAbsolute = (p: string): boolean => p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p);

/** A `/` that stands as a word of its own. */
const LONE_ROOT = /(?:^|[\s;&|<>('"`=])\/+(?=$|[\s;&|<>)'"`\\$])/;

const LETTER_ESCAPES = new Set(['a', 'b', 'e', 'E', 'f', 'n', 'r', 't', 'v']);

/**
 * Decode the body of a bash `$'…'` string. With `lettersBare`, a letter escape (`\\t`,
 * `\\b`, `\\cX`) stays its bare letters, as bash reads it outside quotes, and only the
 * numeric escapes are decoded.
 */
function decodeAnsiC(body: string, lettersBare = false): string {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\' || i + 1 >= body.length) { out += ch; continue; }
    const n = body[++i];
    if (lettersBare && LETTER_ESCAPES.has(n)) { out += n; continue; }
    if (lettersBare && n === 'c') { out += 'c'; continue; }
    const simple: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
    if (n in simple) { out += simple[n]; continue; }
    if (n === 'x') {
      const m = /^[0-9A-Fa-f]{1,2}/.exec(body.slice(i + 1));
      if (m) { out += String.fromCharCode(parseInt(m[0], 16)); i += m[0].length; continue; }
      out += '\\x'; continue;
    }
    if (n === 'u' || n === 'U') {
      const m = new RegExp(`^[0-9A-Fa-f]{1,${n === 'u' ? 4 : 8}}`).exec(body.slice(i + 1));
      if (m) {
        const cp = parseInt(m[0], 16);
        out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
        i += m[0].length;
        continue;
      }
      out += `\\${n}`; continue;
    }
    if (/[0-7]/.test(n)) {
      // With `lettersBare` (the escapes-everywhere reading), also echo -e's `\\0NNN`.
      const m = (lettersBare && n === '0' ? /^0[0-7]{0,3}/ : /^[0-7]{1,3}/).exec(body.slice(i));
      out += String.fromCharCode(parseInt(m![0], 8) & 0xff);
      i += m![0].length - 1;
      continue;
    }
    if (n === 'c' && i + 1 < body.length) { out += String.fromCharCode(body.charCodeAt(++i) & 0x1f); continue; }
    out += `\\${n}`;
  }
  return out;
}

/**
 * The command with every `$'…'` replaced by its decoded text in single quotes, or null
 * when it has none. Scans the raw text without tracking other quotes, so its pairing
 * can be wrong; ansiCBodies reads each `$'` on its own and is what the scan relies on.
 * This reading only adds structure (`cd $'…'`, nested commands).
 */
export function decodeAnsiCQuotes(command: string): string | null {
  const re = /\$'((?:[^'\\]|\\[\s\S])*)'/g;
  if (!re.test(command)) return null;
  re.lastIndex = 0;
  return command.replace(re, (_m, body: string) => `'${decodeAnsiC(body).replace(/'/g, "'\\''")}'`);
}

/** Characters after which a `#` starts a comment. */
const isCommentBoundary = (ch: string | undefined): boolean =>
  ch === undefined || ch === ' ' || ch === '\t' || ch === '\n' || ';&|()<>'.includes(ch);
const HEREDOC_WORD_END = /[\s;&|()<>]/;

/**
 * The command as bash reads its ANSI-C strings: a `$'` outside single and double quotes
 * (backslash escapes honoured outside quotes and inside double quotes) is replaced by
 * its decoded text in single quotes; everything else is copied. A `#` at the start of a
 * word runs to the end of the line, and a heredoc body (`<<WORD`, `<<'WORD'`,
 * `<<"WORD"`, `<<-WORD`) runs to its terminator line: both are copied without reading
 * quotes in them — only with `skip`, because that guess can be wrong (`$((1<<2))`,
 * `[[ $x =~ a#b ]]`), so the reading without skipping is kept too. Null when nothing
 * was decoded. Linear.
 */
function decodeAnsiCQuoteAware(command: string, skip: boolean): string | null {
  let out = '';
  let changed = false;
  let i = 0;
  const n = command.length;
  const heredocs: { word: string; stripTabs: boolean }[] = [];
  while (i < n) {
    const ch = command[i];
    if (skip && ch === '\n' && heredocs.length > 0) {
      // The bodies of the heredocs opened on this line, in order.
      i++;
      out += '\n';
      for (const { word, stripTabs } of heredocs) {
        while (i < n) {
          const nl = command.indexOf('\n', i);
          const stop = nl === -1 ? n : nl + 1;
          let line = command.slice(i, nl === -1 ? n : nl);
          out += command.slice(i, stop);
          i = stop;
          if (stripTabs) line = line.replace(/^\t+/, '');
          if (line === word) break;
        }
      }
      heredocs.length = 0;
      continue;
    }
    if (ch === '\\') { out += command.slice(i, i + 2); i += 2; continue; }
    if (skip && ch === '#' && isCommentBoundary(command[i - 1])) {
      const nl = command.indexOf('\n', i);
      const stop = nl === -1 ? n : nl;
      out += command.slice(i, stop);
      i = stop;
      continue;
    }
    if (skip && ch === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      let j = i + 2;
      let stripTabs = false;
      if (command[j] === '-') { stripTabs = true; j++; }
      while (j < n && (command[j] === ' ' || command[j] === '\t')) j++;
      let word = '';
      while (j < n && !HEREDOC_WORD_END.test(command[j])) {
        if (command[j] !== "'" && command[j] !== '"' && command[j] !== '\\') word += command[j];
        j++;
      }
      if (word !== '') heredocs.push({ word, stripTabs });
      out += command.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end === -1 ? n : end + 1;
      out += command.slice(i, stop);
      i = stop;
      continue;
    }
    // `$"…"` is a double-quoted string (locale translation): drop the `$`.
    if (ch === '$' && command[i + 1] === '"') { i++; continue; }
    if (ch === '"') {
      let j = i + 1;
      while (j < n && command[j] !== '"') j += command[j] === '\\' ? 2 : 1;
      const stop = Math.min(j + 1, n);
      out += command.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '$' && command[i + 1] === "'") {
      let j = i + 2;
      while (j < n && command[j] !== "'") j += command[j] === '\\' ? 2 : 1;
      const body = decodeAnsiC(command.slice(i + 2, Math.min(j, n)));
      out += `'${body.replace(/'/g, "'\\''")}'`;
      changed = true;
      i = Math.min(j + 1, n);
      continue;
    }
    out += ch;
    i++;
  }
  return changed ? out : null;
}

/**
 * A catch-all reading: the command with the `$` of every `$'` and `$"` and every `'`,
 * `"` and `\\` removed, so text joined across any quoting is read as one word. Null
 * when it equals the command.
 */
function quotesRemoved(command: string): string | null {
  const out = command.replace(/\$(?=['"])/g, '').replace(/['"\\]/g, '');
  return out === command ? null : out;
}

/**
 * The decoded body of every `$'` in the command, each read on its own: from the `$'` to
 * the next `'` not escaped by a backslash, or to the end. Linear: a body cannot run past
 * the quote of the next `$'`.
 */
function ansiCBodies(command: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const at = command.indexOf("$'", from);
    if (at === -1) return out;
    let i = at + 2;
    while (i < command.length && command[i] !== "'") i += command[i] === '\\' ? 2 : 1;
    out.push(decodeAnsiC(command.slice(at + 2, Math.min(i, command.length))));
    from = at + 1;
  }
}

/** What separates words inside a decoded ANSI-C body. */
const BODY_BREAKS = /[\s;&|()<>"'`{}]+/;

const OPTION_LETTER = /[A-Za-z0-9-]/;
const isGroupOpen = (ch: string): boolean => ch === '(' || ch === '{';
const isGroupClose = (ch: string): boolean => ch === ')' || ch === '}' || ch === ';';

/** What a brace list at the start of one word may expand to, in characters; longer ones are read as open. */
const MAX_BRACE_TEXT = 64 * 1024;

/**
 * The words that a brace list at the start of `word` stands for: `{/srv,/opt}/app` is
 * `/srv/app` and `/opt/app`. Only for a list that can hold a path. When the list is nested or
 * very long, or a brace is without its other half (it may have been quoted), every piece
 * between braces and commas is one too, whatever follows it (`**`).
 */
function braceWords(word: string): string[] {
  const out = new Set<string>();
  let size = 0;
  // An empty entry leaves the text behind the list, which may start with one again.
  for (let left = word; left[0] === '{' && left.includes(',') && /[/\\~$]/.test(left);) {
    let depth = 0;
    let end = -1;
    let unpaired = false;
    for (let i = 0; i < left.length && !unpaired; i++) {
      if (left[i] === '{') depth++;
      else if (left[i] === '}' && --depth === 0 && end === -1) end = i;
      unpaired = depth < 0;
    }
    const last = left.lastIndexOf('}');
    if (last === -1) break;
    const list = end === -1 ? '' : left.slice(1, end);
    const rest = end === -1 ? '' : left.slice(end + 1);
    const entries = new Set(list.split(','));
    const long = entries.size * rest.length > MAX_BRACE_TEXT;
    if (unpaired || depth !== 0 || long || list.includes('{')) {
      for (const piece of left.slice(0, last).split(/[{},]/)) if (piece !== '') out.add(`${piece}**`);
      out.add(left.slice(last + 1));
    }
    if (!long) for (const entry of entries) out.add(entry + rest);
    size += left.length;
    if (!entries.has('')) break;
    // Too much text: only what is behind all the lists at the start.
    left = size > MAX_BRACE_TEXT ? rest.replace(/^(?:\{,+\})+/, '') : rest;
    out.add(left);
  }
  out.delete('');
  return [...out];
}

/**
 * The word, plus what is attached to it: the words of a brace list at its start, the word
 * without grouping characters around it, the tail of an option word right after its letters, whatever it starts with
 * (`-C/var/lib`, `-C../var/lib`, `-Cc:\\x`), and each value between the `=` of the
 * word. At most a handful of slices per word and MAX_BRACE_TEXT for each brace list.
 */
function derivedWords(word: string): string[] {
  const out = [word];
  let s = 0;
  let e = word.length;
  while (s < e && isGroupOpen(word[s])) s++;
  while (e > s && isGroupClose(word[e - 1])) e--;
  if ((s > 0 || e < word.length) && e > s) out.push(word.slice(s, e));
  if (word.startsWith('-')) {
    let i = 1;
    while (i < word.length && OPTION_LETTER.test(word[i])) i++;
    // The attached value, whatever it starts with: `-C/var/lib`, `-C../var/lib`.
    if (i < word.length) out.push(word.slice(i));
    // A drive letter ends the option letters: `-Cc:\\x`.
    if (i >= 2 && word[i] === ':' && /[A-Za-z]/.test(word[i - 1]) && (word[i + 1] === '/' || word[i + 1] === '\\')) {
      out.push(word.slice(i - 1));
    }
  }
  // A redirect written without a space: `>~/x`, `2>/x`.
  if (/[<>]/.test(word)) for (const piece of word.split(/[<>]+/)) if (piece !== '') out.push(piece);
  if (word.includes('=')) {
    const pieces = word.split('=');
    out.push(word.slice(word.indexOf('=') + 1));
    for (let k = 1; k < pieces.length; k++) if (pieces[k] !== '') out.push(pieces[k]);
  }
  for (const w of out.slice()) out.push(...braceWords(w));
  return out;
}

/** Components of a path reading, without its root. */
function components(reading: string): string[] {
  return reading.replace(/^[A-Za-z]:/, '').split('/').filter((c) => c !== '' && c !== '.');
}

/** The protected path's component lists, normalized and Windows-lowercased. */
function protectedComponentLists(matcher: PrefixMatcher): string[][] {
  return [
    components(normalizeRemotePath(matcher.prefix)),
    components(normalizeRemotePathForWindows(matcher.prefix).toLowerCase()),
  ].filter((l, i, all) => l.length > 0 && (i === 0 || l.join('/') !== all[0].join('/')));
}

/**
 * Where a protected path lies in a usual home folder: the components below it (none when
 * the path is the home folder or a parent of it), or null when it is not in one.
 */
function placeInHome(prefix: string, list: string[]): string[] | null {
  const drive = /^[A-Za-z]:/.exec(prefix)?.[0].toLowerCase();
  if (drive !== undefined && drive !== 'c:') return null;
  const first = list[0]?.toLowerCase();
  if (first === undefined) return [];
  if (first === 'users' || (first === 'home' && drive === undefined)) return list.slice(2);
  return first === 'root' && drive === undefined ? list.slice(1) : null;
}

/** A component with a wildcard, reduced to what it must start and end with. */
interface Wildcard { prefix: string; suffix: string; min: number; max: number; /** Anything may follow, further components too. */ open: boolean }

/** An extglob list or `**`. */
const OPEN_WILDCARD = /[?*+@!]\(|\*\*/;

/** Where the last `,` or `..` of a brace list (`{a,b}`, `{1..3}`) stands; -1 if none. */
const lastListMark = (c: string): number => Math.max(c.lastIndexOf(','), c.lastIndexOf('..'));

/** A cheap test: whether a word can hold a wildcard at all. */
const MAYBE_WILDCARD = /[*?[{]|[+@!]\(/;

/**
 * The components of a word from its first one with a wildcard on reduced to `Wildcard`s;
 * null when it has none. Over-approximates: only the text before the first and after the
 * last wildcard of a component is compared.
 */
function wildcardComponents(list: string[]): (string | Wildcard)[] | null {
  let found = false;
  const out: (string | Wildcard)[] = [];
  // A brace list may hold a `/`: its `,` can stand in a later component. Without one,
  // braces are plain text.
  const lastMarked = list.reduce((last, c, i) => (lastListMark(c) !== -1 ? i : last), -1);
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!MAYBE_WILDCARD.test(c)) { out.push(c); continue; }
    const brace = c.indexOf('{');
    const isList = brace !== -1 && (lastMarked > i || lastListMark(c) > brace);
    const openAt = Math.min(OPEN_WILDCARD.exec(c)?.index ?? Infinity, isList ? brace : Infinity);
    // A `[` that nothing closes is plain text (`[ -f x ]`).
    const bracket = c.indexOf('[');
    const closed = bracket !== -1 && c.indexOf(']', bracket + 2) !== -1;
    const first = c.search(closed ? /[*?[]/ : /[*?]/);
    if (first === -1 && openAt >= c.length) { out.push(c); continue; }
    found = true;
    if (openAt < c.length) {
      const prefix = c.slice(0, first === -1 ? openAt : Math.min(first, openAt));
      out.push({ prefix, suffix: '', min: prefix.length, max: Infinity, open: true });
      return out;
    }
    const last = Math.max(c.lastIndexOf('*'), c.lastIndexOf('?'), closed ? c.lastIndexOf(']') : -1);
    const prefix = c.slice(0, first);
    const suffix = c.slice(last + 1);
    const max = c.includes('*') ? Infinity : c.length;
    out.push({ prefix, suffix, min: max === c.length && !closed ? max : prefix.length + suffix.length, max, open: false });
  }
  return found ? out : null;
}

/** How many path components one command may cost to compare with wildcards; past it the command is a hit (fail closed). */
const MAX_WILDCARD_TESTS = 10_000_000;

/**
 * Whether `word` could name `list` from `at` on, something inside it or a folder above it;
 * also yes once the command has used up MAX_WILDCARD_TESTS.
 */
function couldName(word: (string | Wildcard)[], list: string[], at: number, index: PathIndex): boolean {
  const shared = Math.min(word.length, list.length - at);
  for (let i = 0; i < shared; i++) {
    if (++index.wildcardTests > MAX_WILDCARD_TESTS) return true;
    const w = word[i];
    const c = list[at + i];
    if (typeof w === 'string') {
      if (w !== c) return false;
    } else {
      if (!c.startsWith(w.prefix) || !c.endsWith(w.suffix) || c.length < w.min || c.length > w.max) return false;
      if (w.open) return true;
    }
  }
  return true;
}

/** The protected paths prepared for the relative-word tests. */
interface PathIndex {
  /** Per matcher: its component lists. */
  lists: string[][][];
  /** Components compared with wildcards so far. */
  wildcardTests: number;
  /** Every component of every protected path. */
  components: ReadonlySet<string>;
  /** Built when first needed. */
  tails: PathTails | null;
  /** Per matcher: its places in a usual home folder; empty when it is in none. */
  homes: string[][][];
}

/** Built once per command, so a relative word costs a few lookups and not a walk over every path. */
function pathIndex(prefixes: ReadonlyArray<PrefixMatcher>): PathIndex {
  const homes = prefixes.map((matcher) => [normalizeRemotePath(matcher.prefix), normalizeRemotePathForWindows(matcher.prefix).toLowerCase()]
    .map((reading) => placeInHome(reading, components(reading))).filter((place) => place !== null));
  const lists = prefixes.map(protectedComponentLists);
  return { components: new Set(lists.flat(2)), homes, lists, tails: null, wildcardTests: 0 };
}

/** Every protected component list as text, for the two ways a relative word can meet one. */
interface PathTails {
  /** All lists in matcher order, each as `/a/b/c/`, a NUL between them. */
  text: string;
  /** Where each list starts in `text`, and the position of its matcher. */
  starts: { from: number; order: number }[];
  /** `/b/c/` for every ending of every list, with the first matcher that has it. */
  endings: Map<string, number>;
  /** The length of the longest list as text. */
  longest: number;
}

/** Built at the first relative word that starts with a protected component. */
function pathTails(index: PathIndex): PathTails {
  if (index.tails !== null) return index.tails;
  const texts: string[] = [];
  const starts: PathTails['starts'] = [];
  const endings = new Map<string, number>();
  let from = 0;
  let longest = 0;
  index.lists.forEach((ofMatcher, order) => {
    for (const list of ofMatcher) {
      const text = `/${list.join('/')}/`;
      texts.push(text);
      starts.push({ from, order });
      from += text.length + 1;
      longest = Math.max(longest, text.length);
      for (let i = 0; i < text.length - 1; i = text.indexOf('/', i + 1)) {
        const ending = text.slice(i);
        if (!endings.has(ending)) endings.set(ending, order);
      }
    }
  });
  index.tails = { text: texts.join('\0'), starts, endings, longest };
  return index.tails;
}

/**
 * The position of the first matcher that `tail` (components of a relative path, leading
 * `..` stripped) could name, something inside it or one of its ancestors included, from
 * some directory; -1 if none. It does when, from some component of the protected path
 * on, the two agree until either ends: `tail` is a contiguous run of the path's
 * components, or starts with one of its suffixes.
 */
function firstNamed(tail: string[], index: PathIndex): number {
  if (tail.length === 0) return -1;
  const wild = wildcardComponents(tail);
  if (wild !== null) {
    return index.lists.findIndex((ofMatcher) => ofMatcher.some((list) => list.some((_c, at) => couldName(wild, list, at, index))));
  }
  if (!index.components.has(tail[0])) return -1;
  const { text, starts, endings, longest } = pathTails(index);
  let first = Infinity;
  // The word goes on past the end of the path: something inside it.
  let head = '/';
  for (const component of tail) {
    head += `${component}/`;
    if (head.length > longest) break;
    first = Math.min(first, endings.get(head) ?? Infinity);
  }
  // The word ends inside the path: the path or a folder above it.
  if (head.length <= longest && tail.every((component) => index.components.has(component))) {
    const at = text.indexOf(head);
    if (at !== -1) first = Math.min(first, starts.filter(({ from }) => from <= at).at(-1)!.order);
  }
  return first === Infinity ? -1 : first;
}

/** Whether two paths from the same folder are the same, or one lies in the other. */
const onOneLine = (a: string[], b: string[]): boolean => {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) if (a[i] !== b[i]) return false;
  return true;
};

/** The position of the first matcher that the home-relative `tails` name, contain or lie in; -1 if none. */
function firstInHome(tails: string[][], index: PathIndex): number {
  const wild = tails.map((tail) => wildcardComponents(tail));
  return index.homes.findIndex((places) => places.some((place) => tails.some((tail, i) => {
    const w = wild[i];
    return w === null ? onOneLine(tail, place) : couldName(w, place, 0, index);
  })));
}

/** A word that starts at a home folder (`~`, `~user`, also `~+` and `~-`); the group is what follows it. */
const HOME_WORD = /^(?:~(?:[A-Za-z_+-][^/\\\s]*)?|\$HOME|\$\{HOME\})(?:[/\\]+([\s\S]*))?$/;

/** What follows the home folder in `word` (`''` for the folder itself), or null when it does not start at one. */
function afterHome(word: string): string | null {
  const m = HOME_WORD.exec(word);
  return m === null ? null : m[1] ?? '';
}

/**
 * The first matcher a relative SFTP path could write to, or null: SFTP resolves it against
 * the login user's home folder. Only a protected path in a usual home can be recognised.
 */
export function protectedHitInHomeUpload(prefixes: ReadonlyArray<PrefixMatcher>, path: string): PrefixMatcher | null {
  if (isAbsolute(path)) return null;
  const index = pathIndex(prefixes);
  const tails = relativeTails(afterHome(path) ?? path);
  // SFTP expands no wildcard: compare the text as it is.
  const order = index.homes.findIndex((places) => places.some((place) => tails.some((tail) => onOneLine(tail, place))));
  return order === -1 ? null : prefixes[order];
}

/** Components of a relative word after its leading `..` and `.`, in both case readings; null if it has no `..`. */
function climbTails(word: string): string[][] | null {
  const normalized = normalizeRemotePath(word);
  const raw = word.replace(/\\/g, '/').split('/');
  if (!raw.includes('..') && !normalized.split('/').includes('..')) return null;
  return relativeTails(word);
}

/** Components of a relative word with leading `..`/`.` dropped, in both case readings. */
function relativeTails(word: string): string[][] {
  const strip = (cs: string[]): string[] => {
    let i = 0;
    while (i < cs.length && (cs[i] === '..' || cs[i] === '.')) i++;
    return cs.slice(i).filter((c) => c !== '..');
  };
  const a = strip(normalizeRemotePath(word).split('/').filter((c) => c !== ''));
  const b = strip(normalizeRemotePathForWindows(word).toLowerCase().split('/').filter((c) => c !== ''));
  return [a, b];
}

/** The first matcher whose prefix is a substring of, or whose ancestor equals, a reading of `text`. */
function matchText(prefixes: ReadonlyArray<PrefixMatcher>, index: PathIndex, text: string): PrefixMatcher | null {
  // An empty word names nothing (its Windows reading would be `/`): `}`, `a=`.
  if (text === '') return null;
  for (const r of pathReadings(text)) {
    for (const matcher of prefixes) {
      if (matcher.readings.some((p) => r.includes(p))) return matcher;
      if (matcher.driveless !== null && r.startsWith(matcher.driveless)) return matcher;
      if (matcher.ancestors.has(r)) return matcher;
    }
  }
  return isAbsolute(text) && MAYBE_WILDCARD.test(text) ? matchWildcards(prefixes, index, text) : null;
}

/** The first matcher the absolute `text` could name through a wildcard, or null. */
function matchWildcards(prefixes: ReadonlyArray<PrefixMatcher>, index: PathIndex, text: string): PrefixMatcher | null {
  for (const r of new Set([normalizeRemotePath(text), normalizeRemotePathForWindows(text).toLowerCase()])) {
    const wild = wildcardComponents(r.split('/').filter((c) => c !== ''));
    if (wild === null) continue;
    for (const matcher of prefixes) {
      if (matcher.spellings.some((list) => couldName(wild, list, 0, index))) return matcher;
    }
  }
  return null;
}

/** A known cwd longer than this is dropped (PATH_MAX is 4096), keeping the resolve test cheap. */
const MAX_TRACKED_CWD = 1024;

/** A numeric escape: `\\xH`, `\\uH`, `\\UH` or octal `\\N`. */
const NUMERIC_ESCAPE = /\\(x[0-9a-fA-F]|u[0-9a-fA-F]|U[0-9a-fA-F]|[0-7])/;

/** A backslash-newline (LF or CRLF), which the shell removes before reading words. */
const LINE_CONTINUATION = /\\\r?\n/g;
/** A `$'`, also with backslashes or double quotes between (`\\$"'`). */
const ANSI_C_OPENER = /\$[\\"]*'/;

/** The longest command the scan reads; a longer one is a hit (fail closed). */
export const MAX_SCANNED_COMMAND = 64 * 1024;

/** Words a `cd` can stand behind and still change the shell's cwd. */
const CD_PREFIX_WORDS = new Set(['!', 'builtin', 'command', 'exec', 'time', 'then', 'do', 'else', 'elif', 'if', 'while', 'until']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** The `cd`/`pushd`/`popd` a segment runs, behind any prefix words, with its arguments. */
function cdCommand(words: string[]): { verb: string; args: string[] } | null {
  let afterPrefix = false;
  for (let i = 0; i < words.length; i++) {
    let s = 0;
    while (s < words[i].length && isGroupOpen(words[i][s])) s++;
    const w = words[i].slice(s);
    if (w === '' || ASSIGNMENT.test(w)) continue;
    if (CD_PREFIX_WORDS.has(w)) { afterPrefix = true; continue; }
    if (afterPrefix && w.startsWith('-')) continue;
    if (w === 'cd' || w === 'pushd' || w === 'popd') return { verb: w, args: words.slice(i + 1) };
    return null;
  }
  return null;
}

/** What the scan knows of the cwd: a path when a `cd` named one, and whether a `cd` climbed. */
interface Cwd { abs: string | null; climbed: boolean }

/** The cwd after a `cd`/`pushd` with these arguments. A climb stays recorded: a later `cd` may fail. */
function nextCwd(args: string[], cwd: Cwd): Cwd {
  const first = args.find((a) => !a.startsWith('-') || a === '-');
  let target = first;
  if (target !== undefined) {
    let e = target.length;
    while (e > 0 && isGroupClose(target[e - 1])) e--;
    target = target.slice(0, e);
  }
  let { abs, climbed } = cwd;
  if (target === undefined || target === '' || afterHome(target) !== null) {
    // The home folder: an unknown place above whatever follows, like a climb.
    abs = null;
    climbed = true;
  } else if (target === '-') abs = null;
  else if (isAbsolute(target)) abs = normalizeRemotePath(target);
  else {
    if (climbTails(target) !== null) climbed = true;
    abs = abs === null ? null : normalizeRemotePath(`${abs}/${target}`);
  }
  if (abs !== null && abs.length > MAX_TRACKED_CWD) return { abs: null, climbed: true };
  return { abs, climbed };
}

/** The word `\\;`, also where the quotes of an `sh -c` end after it. */
const ESCAPED_SEMICOLON = /(?<=[ \t])\\;(?=[\s'"]|$)/g;
/** What may end one command and start another, in any shell. */
const COMMAND_BREAK = /[;&|\n\r()`$]/g;
const FIND = /^\s*(?:sudo[ \t]+)?find[ \t]/;
/** What may follow for it to be find's: the end, a real break, or another option of `find`. */
const AFTER_FIND_EXEC = /[ \t]*(?:$|[;&|)\n\r'"]|-[a-z])/y;
const FIND_EXEC = /[ \t]-(?:exec|execdir|ok|okdir)[ \t]/;

/**
 * The command with the word `\\;` written `;`. Its Windows reading is the root folder, and
 * it ends every `find … -exec`. The text around it stays, and a `;` splits words where
 * the blank before it did. With `onlyFind`, only where it ends an `-exec`, `-execdir`,
 * `-ok` or `-okdir` of `find`: cmd reads any other one as the root, and PowerShell starts a
 * new command after it. Linear.
 */
function plainSemicolons(command: string, onlyFind: boolean): string {
  let from = 0;
  let inFind: boolean | null = null;
  return command.replace(ESCAPED_SEMICOLON, (word: string, at: number) => {
    if (!onlyFind) return ';';
    // Since the last `\\;`: a new command may have started.
    const since = command.slice(from, at);
    from = at + word.length;
    let start = -1;
    for (const m of since.matchAll(COMMAND_BREAK)) start = m.index;
    const own = since.slice(start + 1);
    if (start !== -1 || inFind === null) inFind = FIND.test(own);
    AFTER_FIND_EXEC.lastIndex = from;
    return inFind && FIND_EXEC.test(own) && AFTER_FIND_EXEC.test(command) ? ';' : word;
  });
}

/**
 * The first protected matcher this command's text names, or null. The caller decides
 * whether the command's class makes that a refusal.
 */
export function protectedHitInCommand(prefixes: ReadonlyArray<PrefixMatcher>, command: string): PrefixMatcher | null {
  if (prefixes.length === 0) return null;
  if (command.length > MAX_SCANNED_COMMAND) return prefixes[0];
  const forDrives = plainSemicolons(command, true);
  const forOthers = plainSemicolons(command, false);
  if (forDrives === forOthers) return hitInText(prefixes, forOthers);
  const isDrive = (m: PrefixMatcher): boolean => /^[A-Za-z]:/.test(m.prefix);
  const hits = [hitInText(prefixes.filter(isDrive), forDrives), hitInText(prefixes.filter((m) => !isDrive(m)), forOthers)];
  return prefixes.find((m) => hits.includes(m)) ?? null;
}

/** protectedHitInCommand on a command of a readable length, its `\\;` settled. */
function hitInText(prefixes: ReadonlyArray<PrefixMatcher>, command: string): PrefixMatcher | null {
  if (prefixes.length === 0) return null;
  // Ruling R22/R23/R24: every reading and the R21 test run on three texts, and a hit in
  // any counts. No single join is right everywhere (a `\\` before CRLF quotes the CR; a
  // backslash-newline ending a `#` comment does not join), so each only adds refusals:
  // 1. newlines after an odd run of backslashes joined (bash outside quotes and comments);
  // 2. every backslash-newline joined (also inside single quotes);
  // 3. every backslash run before a newline removed, the newline kept.
  // The text as given is not scanned on its own: its Windows reading of the lone `\\` of
  // a plain continuation (`make \\⏎ install`) is the drive root; text 3 keeps its lines.
  const index = pathIndex(prefixes);
  const texts: string[] = [];
  const candidates = [
    joinContinuations(command),
    command.replace(LINE_CONTINUATION, ''),
    dropBackslashesBeforeNewlines(command),
  ];
  for (const text of candidates) {
    if (texts.includes(text)) continue;
    texts.push(text);
    const hit = scanText(prefixes, index, text);
    if (hit !== null) return hit;
  }
  return null;
}

/** The text with every run of backslashes right before a newline (LF or CRLF) removed. Linear. */
function dropBackslashesBeforeNewlines(command: string): string {
  if (!command.includes('\\')) return command;
  const parts: string[] = [];
  let start = 0;
  let runStart = -1;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '\\') {
      if (runStart === -1) runStart = i;
      continue;
    }
    if (runStart !== -1 && (ch === '\n' || (ch === '\r' && command[i + 1] === '\n'))) {
      parts.push(command.slice(start, runStart));
      start = i;
    }
    runStart = -1;
  }
  parts.push(command.slice(start));
  return parts.join('');
}

/** The text with each newline (LF or CRLF) after an odd run of backslashes joined. Linear. */
function joinContinuations(command: string): string {
  if (!command.includes('\\')) return command;
  const parts: string[] = [];
  let start = 0;
  let run = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (run % 2 === 1 && (ch === '\n' || (ch === '\r' && command[i + 1] === '\n'))) {
      parts.push(command.slice(start, i - 1));
      if (ch === '\r') i++;
      start = i + 1;
      run = 0;
      continue;
    }
    run = ch === '\\' ? run + 1 : 0;
  }
  parts.push(command.slice(start));
  return parts.join('');
}

/** protectedHitInCommand on one text. */
function scanText(prefixes: ReadonlyArray<PrefixMatcher>, index: PathIndex, command: string): PrefixMatcher | null {
  // Ruling R21: numeric escapes are the only way to spell a protected path without its
  // letters, so `$'` (also behind backslashes and double quotes, as a nested shell
  // would see it: `\\$"'…'`) together with any numeric escape is a hit outright. The
  // readings below then always see the literal letters.
  if (ANSI_C_OPENER.test(command) && NUMERIC_ESCAPE.test(command)) return prefixes[0];
  /** The relative-word test: with `any`, every word; otherwise only one with `..`. */
  const climbHit = (word: string, any: boolean): PrefixMatcher | null => {
    if (word === '' || isAbsolute(word)) return null;
    const inHome = afterHome(word);
    const tails = inHome !== null ? relativeTails(inHome) : any ? relativeTails(word) : climbTails(word);
    if (tails === null) return null;
    const named = tails.map((t) => firstNamed(t, index));
    if (inHome !== null) named.push(firstInHome(tails, index));
    const found = named.filter((order) => order !== -1);
    return found.length === 0 ? null : prefixes[Math.min(...found)];
  };

  // Every ANSI-C string, decoded on its own, and its pieces.
  const ansiC: string[] = [];
  for (const body of ansiCBodies(command)) {
    ansiC.push(body);
    for (const piece of body.split(BODY_BREAKS)) if (piece !== '') ansiC.push(piece);
  }
  for (const word of ansiC) {
    for (const d of derivedWords(word)) {
      const hit = matchText(prefixes, index, d) ?? climbHit(d, false);
      if (hit !== null) return hit;
    }
  }

  // Readings of the whole command: as given; every `$'` decoded naively and as bash
  // pairs quotes; and with all quoting removed. Extra readings only add refusals.
  // Each decoded reading is also read with its quoting removed, so a decoded piece joined
  // to plain text is one word even when a stray quote (in a comment, say) desyncs it.
  // The last reading does not depend on quote state at all: every escape decoded
  // wherever it stands, then all quoting removed.
  const decoders = ansiC.length > 0
    ? [decodeAnsiCQuotes(command), decodeAnsiCQuoteAware(command, false), decodeAnsiCQuoteAware(command, true)]
    : [];
  const texts = [command];
  for (const extra of [
    ...decoders,
    quotesRemoved(command),
    ...decoders.map((d) => (d === null ? null : quotesRemoved(d))),
    command.includes('\\') ? quotesRemoved(decodeAnsiC(command, true)) ?? decodeAnsiC(command, true) : null,
  ]) {
    if (extra !== null && !texts.includes(extra)) texts.push(extra);
  }
  for (const text of texts) {
    const sequences = commandSequencesAllReadings(text);
    // Too large to read in full: refused, like a command over MAX_SCANNED_COMMAND.
    if (sequences === null) return prefixes[0];

    // Substring and ancestor tests on the raw text and every (derived) word.
    const candidates = new Set<string>([text]);
    for (const sequence of sequences) {
      for (const words of sequence) for (const w of words) {
        // With its quotes removed, `sed '/(a|b)/d'` splits at the `(` and leaves a `/`
        // nobody wrote as a word: the root folder counts only where the text names it.
        if (w === '/' && text !== command && !LONE_ROOT.test(text)) continue;
        for (const d of derivedWords(w)) candidates.add(d);
      }
    }
    for (const c of candidates) {
      const hit = matchText(prefixes, index, c);
      if (hit !== null) return hit;
    }

    // Relative words: against the cwd a `cd` set earlier in the same sequence, and the
    // `..` test whatever the cwd (the `cd` may have failed).
    for (const sequence of sequences) {
      let cwd: Cwd = { abs: null, climbed: false };
      for (const words of sequence) {
        for (const w of words) {
          for (const d of derivedWords(w)) {
            if (d === '' || isAbsolute(d)) continue;
            if (cwd.abs !== null && afterHome(d) === null) {
              const hit = matchText(prefixes, index, normalizeRemotePath(`${cwd.abs}/${d}`));
              if (hit !== null) return hit;
            }
            const hit = climbHit(d, cwd.climbed);
            if (hit !== null) return hit;
          }
        }
        const cd = cdCommand(words);
        if (cd === null) continue;
        // A bare `cd` goes to the home folder, as `cd ~` does.
        if (cd.verb === 'cd' && cd.args.length === 0) {
          const hit = climbHit('~', false);
          if (hit !== null) return hit;
        }
        cwd = cd.verb === 'popd' ? { abs: null, climbed: cwd.climbed } : nextCwd(cd.args, cwd);
      }
    }
  }
  return null;
}
