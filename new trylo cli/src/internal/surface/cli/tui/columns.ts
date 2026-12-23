/**
 * Split on newlines first, then wrap any line wider than the terminal.
 *
 * Iteration is by code point, so a surrogate pair is never cut in half; a
 * character is always kept whole, even when it is wider than the terminal.
 */
export function wrapLine(text: string, columns: number): ReadonlyArray<string> {
  const parts: string[] = [];

  for (const segment of text.split("\n")) {
    let line = "";
    let width = 0;

    for (const character of segment) {
      const size = widthOf(character);
      if (width + size > columns && line.length > 0) {
        parts.push(line);
        line = "";
        width = 0;
      }

      line += character;
      width += size;
    }

    // An empty segment is a blank line worth keeping; a segment that exactly
    // filled the terminal is already pushed and must not push a second time.
    if (line.length > 0 || segment.length === 0) {
      parts.push(line);
    }
  }

  return parts.length === 0 ? [""] : parts;
}

/** Terminal columns a string occupies. Iterates code points, never units. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const character of text) {
    width += widthOf(character);
  }
  return width;
}

/**
 * Columns one code point occupies: 0 for combining marks, 2 for East Asian
 * Wide/Fullwidth, 1 otherwise.
 *
 * The ranges carried here are the ones this build has to get right — CJK,
 * Hangul, fullwidth forms, the common emoji blocks, and the combining and
 * zero-width ranges that appear in real text. It is deliberately not the whole
 * of UAX #11: the full table is thousands of entries and would be a dependency
 * in all but name. A code point outside it is measured as 1, which is the same
 * answer the previous implementation gave for everything.
 */
function widthOf(character: string): number {
  const code = character.codePointAt(0) ?? 0;
  if (isZeroWidth(code)) {
    return 0;
  }
  return isWide(code) ? 2 : 1;
}

/** Combining marks, variation selectors and zero-width formatting. */
function isZeroWidth(code: number): boolean {
  return (
    (code >= 0x0300 && code <= 0x036f) || // combining diacritical marks
    (code >= 0x1ab0 && code <= 0x1aff) || // combining diacritical marks extended
    (code >= 0x1dc0 && code <= 0x1dff) || // combining diacritical marks supplement
    (code >= 0x20d0 && code <= 0x20ff) || // combining marks for symbols
    (code >= 0xfe00 && code <= 0xfe0f) || // variation selectors
    (code >= 0xfe20 && code <= 0xfe2f) || // combining half marks
    (code >= 0x200b && code <= 0x200f) || // zero-width space through RTL mark
    (code >= 0x1f3fb && code <= 0x1f3ff) || // emoji skin-tone modifiers
    code === 0xfeff // zero-width no-break space
  );
}

/** East Asian Wide and Fullwidth ranges, plus the emoji blocks in common use. */
function isWide(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) || // Hangul Jamo initial consonants
    (code >= 0x2e80 && code <= 0x2eff) || // CJK radicals supplement
    (code >= 0x2f00 && code <= 0x2fdf) || // Kangxi radicals
    (code >= 0x2ff0 && code <= 0x2fff) || // ideographic description characters
    (code >= 0x3000 && code <= 0x303e) || // CJK symbols and punctuation
    (code >= 0x3041 && code <= 0x33ff) || // kana, Bopomofo, Hangul compat, CJK compat
    (code >= 0x3400 && code <= 0x4dbf) || // CJK unified ideographs extension A
    (code >= 0x4e00 && code <= 0x9fff) || // CJK unified ideographs
    (code >= 0xa000 && code <= 0xa4cf) || // Yi syllables and radicals
    (code >= 0xa960 && code <= 0xa97f) || // Hangul Jamo extended-A
    (code >= 0xac00 && code <= 0xd7a3) || // Hangul syllables
    (code >= 0xf900 && code <= 0xfaff) || // CJK compatibility ideographs
    (code >= 0xfe10 && code <= 0xfe19) || // vertical forms
    (code >= 0xfe30 && code <= 0xfe6f) || // CJK compatibility forms
    (code >= 0xff00 && code <= 0xff60) || // fullwidth forms
    (code >= 0xffe0 && code <= 0xffe6) || // fullwidth signs
    (code >= 0x1f300 && code <= 0x1f64f) || // pictographs, emoticons
    (code >= 0x1f680 && code <= 0x1f6ff) || // transport
    (code >= 0x1f900 && code <= 0x1f9ff) || // supplemental symbols and pictographs
    (code >= 0x20000 && code <= 0x2fffd) || // CJK unified ideographs extension B+
    (code >= 0x30000 && code <= 0x3fffd)
  );
}
