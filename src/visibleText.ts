// Text for a log, audit or warning line, with characters nobody can see written
// out: a host called "gw" plus a zero-width space must not read as "gw".

const UNSEEN = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** `text` with control and format characters, U+2028 and U+2029 as \uXXXX (or \u{XXXXX}). */
export function visibleText(text: string): string {
  return text.replace(UNSEEN, c => {
    const hex = c.codePointAt(0)!.toString(16);
    return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, '0')}`;
  });
}
