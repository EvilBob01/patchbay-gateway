/**
 * Patchbay: is a command that the classifier does not call read-only still nothing but reads?
 *
 * A custom `write-path` rule lets such a command name its path: `ls /srv/app 2>/dev/null`,
 * `cd /srv/app && ls`, `sudo cat /srv/app/x`, `cat /srv/app/x | grep a`. The fixed
 * protection of the gateway's own folders does not ask this.
 *
 * Only spellings that mean the same in bash, dash, busybox sh, csh, cmd and PowerShell
 * count, because the shell on the host is not known; one that differs is refused.
 *
 * This is not a second reader of shell syntax. It takes off exactly these extras and
 * hands every part that is left to the classifier, which must call each one read-only:
 * - the separators `;`, `&&`, `||` and `|`;
 * - `>/dev/null` (a blank may follow the `>`) as a word of its own; `1>/dev/null`,
 *   `2>/dev/null` and `2>&1` only at the end of a command, because csh reads the number as
 *   an argument. Never `&>`: dash reads `a &>/dev/null b` as `a &` and then runs `b`;
 * - `cd <plain path>`, only when the shell ends with the call (`ownShell`): in a shell
 *   that lasts, a later relative command would not name the path;
 * - `sudo` with no option but `-n`, `-H` and `-S`.
 *
 * Anything else makes the answer no. The classifier refuses a part that holds `;&|<>$(){}`,
 * a backtick or a newline, quoted or not, so a separator taken for a quoted one or the
 * other way round cannot slip through; a quote left open and a backslash outside single
 * quotes are refused here.
 */
import { classifyCommand } from '../policy/classifier.js';
import { shellSingleQuote } from '../guard/sanitizer.js';

/**
 * Read-only on their own by the classifier's word, but not among other commands: `git` may
 * rewrite the index of the repository a `cd` led to, `printf -v PATH …` changes which
 * program the next command is, and so does `test -v 'a[PATH=5]'`, which evaluates the index.
 */
const NOT_IN_A_LIST = new Set(['git', 'printf', 'test', '[']);

/**
 * Programs for which one more operand is not a read. csh runs `uniq a 2>/dev/null` as
 * `uniq a 2`, which writes a file `2`; the others would set the clock, the host name or an
 * address. Of the classifier's read-only programs these are all that act on such an operand.
 */
const ACTS_ON_AN_OPERAND = new Set(['uniq', 'date', 'hostname', 'ifconfig']);

/** Longer lists of commands are not read. */
const MAX_PARTS = 32;

/** What may follow a numbered redirect: more dropped redirects, then the end of the command. */
const COMMAND_END = /(?=(?:[ \t]+(?:[12]?>[ \t]*\/dev\/null|2>&1))*[ \t]*(?:[;|]|&&|$))/.source;

/** One piece of a command: quoted text, an extra at the start of a word, a separator, or one other character. */
const PIECE = new RegExp([
  /(?<quoted>'(?:[^'\\]|\\(?!'))*'|"[^"\\]*")/,
  /(?<dropped>(?<![^ \t;|&])>[ \t]*\/dev\/null(?=[ \t;|]|&&|$))/,
  new RegExp(`(?<numbered>(?<![^ \\t;|&])(?:[12]>[ \\t]*/dev/null|2>&1)${COMMAND_END})`),
  /(?<separator>&&|\|\||[;|])/,
  /(?<other>[^'"\\&])/,
].map((r) => r.source).join('|'), 'sy');

/** A folder name no shell gives a meaning: cmd acts on `&` in single quotes, PowerShell ends a string at a curly quote. */
const CD = /^cd[ \t]+(?:[\w./~][\w./~:+-]*|'[\w./~\\:+][\w./~\\:+ \t-]*'|"[\w./~:+][\w./~:+ \t-]*")$/;
/** A program name without quotes, up to its first blank. */
const PLAIN_PROGRAM = /^[\w./-]+(?=[ \t]|$)/;
const SUDO = /^sudo(?:[ \t]+(?:-n|-H|-S|--non-interactive|--set-home|--stdin))*[ \t]+(?=[^- \t])/;

/** The sudo wrapper `privileged-command` puts around a command (tools/command-tools.ts). */
const PRIVILEGED_WRAPPER = /^sudo -p "" -S sh -c ('exec 0<\/dev\/null; [\s\S]*')$/;
const WRAPPED_START = 'exec 0</dev/null; ';

/** The command inside `privileged-command`'s wrapper, or null when `command` is not exactly that. */
function unwrapPrivileged(command: string): string | null {
  const quoted = PRIVILEGED_WRAPPER.exec(command)?.[1];
  if (quoted === undefined) return null;
  const script = quoted.slice(1, -1).replaceAll("'\\''", "'");
  return shellSingleQuote(script) === quoted ? script.slice(WRAPPED_START.length) : null;
}

/**
 * Whether `command` only reads, by the classifier's word for each of its parts.
 * `ownShell`: the shell that runs it ends with the call.
 */
export function onlyReads(command: string, ownShell: boolean): boolean {
  const inner = unwrapPrivileged(command);
  // The wrapper starts a shell of its own for the command.
  if (inner !== null) return onlyReads(inner, true);
  // History: csh replaces `!…` in any command, also in single quotes, other shells in a session.
  if (command.includes('!')) return false;

  // PowerShell reads these as quotes, the other shells as text.
  if (/[\u2018-\u201e]/.test(command)) return false;
  // Newlines, and the odd blanks a shell reads as part of a word.
  if (/[^\S \t]/.test(command)) return false;

  const parts = [''];
  const numbered = new Set<number>();
  // cmd has no `;`: in `uniq a ;ls` and `find x ; echo -delete` all that follows are arguments.
  const asCmd = [''];
  PIECE.lastIndex = 0;
  while (PIECE.lastIndex < command.length) {
    const piece = PIECE.exec(command);
    if (piece === null) return false;
    if (piece.groups!.separator !== undefined) {
      if (parts.length === MAX_PARTS) return false;
      if (piece[0] === ';') asCmd[asCmd.length - 1] += ' ; '; else asCmd.push('');
      parts.push('');
    } else if (piece.groups!.numbered !== undefined) {
      numbered.add(parts.length - 1);
      asCmd[asCmd.length - 1] += ' ';
      parts[parts.length - 1] += ' ';
    } else {
      const text = piece.groups!.dropped !== undefined ? ' ' : piece[0];
      parts[parts.length - 1] += text;
      asCmd[asCmd.length - 1] += text;
    }
  }

  let reads = 0;
  for (const [i, raw] of parts.entries()) {
    const part = raw.trim();
    if (CD.test(part)) {
      if (!ownShell) return false;
      continue;
    }
    const command = part.replace(SUDO, '');
    // `ls' /srv/app'` runs a program of that whole name, not `ls`.
    if (!PLAIN_PROGRAM.test(command)) return false;
    const { class: commandClass, binary } = classifyCommand(command);
    if (commandClass !== 'read-only' || NOT_IN_A_LIST.has(binary)) return false;
    if (numbered.has(i) && ACTS_ON_AN_OPERAND.has(binary)) return false;
    reads++;
  }
  for (const list of asCmd) {
    if (!list.includes(' ; ')) continue;
    const whole = list.replaceAll(' ; ', ' ').trim().replace(SUDO, '');
    if (/^cd[ \t]/.test(whole)) continue; // only changes the folder
    const { class: commandClass, binary } = classifyCommand(whole);
    if (commandClass !== 'read-only' || binary === 'uniq') return false;
  }
  return reads > 0;
}
