import { oneLine } from "./one-line.js";

/**
 * Render a recorded file path for a human reader or a model: every character
 * that would act rather than read, or that a reader cannot see -- a line
 * break, a tab, an escape sequence, a zero-width or direction mark -- becomes
 * a visible escape, and every other character is left as it is.
 *
 * Paths are stored RAW, exactly as the filesystem names the file, because that
 * is the only spelling that identifies it. But a raw name can carry a newline,
 * and every place basou prints paths is line-structured: a generated Markdown
 * document, where a newline followed by `## ` in a file name becomes a heading
 * of the document; the position handed to a session at start, where it becomes
 * text the model reads as basou's own; and a terminal, where an ESC byte in a
 * name is an instruction to the terminal, not a character. So the conversion
 * happens where a path is SHOWN, never where it is kept.
 *
 * Not {@link oneLine}: collapsing a newline into a space turns `a\nb.txt` into
 * `a b.txt`, which is another, possibly real, file.
 *
 * Escaped (see {@link isShownEscaped}): C0 controls (U+0000-U+001F), DEL, C1
 * controls (U+0080-U+009F), the Unicode line and paragraph separators U+2028 /
 * U+2029, which Markdown and JavaScript both treat as line breaks, the
 * bidirectional embedding, override and isolate controls (U+202A-U+202E,
 * U+2066-U+2069), one of which is enough to make every name after it on the
 * line display reversed, the characters a terminal does not show (the Arabic
 * letter mark U+061C, the zero-width and direction marks U+200B-U+200F, the
 * word joiner and the invisible operators U+2060-U+2065, and the byte order
 * mark U+FEFF), with which `a<U+200B>b` reads as `ab`, and a surrogate that is
 * not in a pair. The zero-width joiner and non-joiner are escaped too, though
 * an emoji sequence or a script uses them rightly: a rule that let them through
 * between some characters and not others would be one more thing to get wrong,
 * and the stored value still names the file. `\n`, `\r` and `\t` keep their
 * familiar spellings; the rest become `\xHH` or `\uHHHH`.
 *
 * NOT reversible, and not meant to be. A backslash is not escaped -- it is an
 * ordinary character in a POSIX name, and doubling every one would make the
 * common case harder to read -- so a name containing a real newline and a name
 * containing the two characters `\` and `n` display the same. The display
 * keeps a name from acting; it does not identify it. Anything that must name
 * the file uses the stored value, which is exact.
 *
 * Markdown syntax inside the one line (`# `, `[..](..)`, `*`) is not escaped
 * either: the name can no longer leave its line, but a renderer may still
 * format what is on it.
 */
export function displayPath(path: string): string {
  let shown = "";
  for (const c of path) {
    shown += isShownEscaped(c.codePointAt(0) ?? 0) ? escapeOne(c) : c;
  }
  return shown;
}

/**
 * Render a recorded one-line text -- a title, a label, a working directory, a
 * host name -- as {@link displayPath} renders a path. The rule is the same; the
 * name says what is being shown.
 */
export function displayText(text: string): string {
  return displayPath(text);
}

/**
 * Collapse a recorded text onto one line (runs of white space become one
 * space, as {@link oneLine} does) and render it by the rule of
 * {@link displayText}. With `max`, cut the result to at most `max` UTF-16 code
 * units, ending in `…`; the cut falls between characters as shown, so it never
 * splits an escape such as `\x1b` or the two halves of a surrogate pair.
 */
export function displayLine(text: string, max?: number): string {
  const collapsed = oneLine(text);
  const shown = displayText(collapsed);
  if (max === undefined || shown.length <= max) return shown;
  let out = "";
  for (const c of collapsed) {
    const piece = displayText(c);
    if (out.length + piece.length > max - 1) break;
    out += piece;
  }
  return `${out}…`;
}

/**
 * Render a recorded text whose line breaks are part of it -- a command line
 * with a heredoc, a decision's rationale -- by the rule of {@link displayPath},
 * except that a line feed and a tab are kept as they are. A carriage return is
 * escaped: it returns to the start of the line and lets what follows overwrite
 * what was shown.
 *
 * A caller that prints the result inside a line-structured listing indents the
 * lines after the first (see {@link indentContinuation}), so a recorded text
 * cannot print a line that reads as one of the listing's own.
 */
export function displayProse(text: string): string {
  let shown = "";
  for (const c of text) {
    if (c === "\n" || c === "\t") {
      shown += c;
      continue;
    }
    shown += isShownEscaped(c.codePointAt(0) ?? 0) ? escapeOne(c) : c;
  }
  return shown;
}

/** Prefix every line of `text` after the first with `indent`. */
export function indentContinuation(text: string, indent: string): string {
  return text.split("\n").join(`\n${indent}`);
}

/** The visible escape of one character of the set. */
function escapeOne(c: string): string {
  const code = c.codePointAt(0) ?? 0;
  if (c === "\n") return "\\n";
  if (c === "\r") return "\\r";
  if (c === "\t") return "\\t";
  if (code <= 0xff) return `\\x${code.toString(16).padStart(2, "0")}`;
  return `\\u${code.toString(16).padStart(4, "0")}`;
}

/**
 * Whether a code point is shown as an escape: C0 controls, DEL, C1 controls,
 * the Unicode line / paragraph separators, the bidirectional embedding /
 * override / isolate controls, the characters a terminal does not show, and a
 * surrogate not in a pair (iterating a string by code points yields one alone).
 * Written as code points rather than a character class: the two separators are
 * themselves line terminators, and a source file that spells them literally is
 * one editor away from a broken line.
 */
export function isShownEscaped(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff ||
    (code >= 0xd800 && code <= 0xdfff)
  );
}
