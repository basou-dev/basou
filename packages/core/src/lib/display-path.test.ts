import { describe, expect, it } from "vitest";
import {
  displayLine,
  displayPath,
  displayProse,
  displayText,
  indentContinuation,
} from "./display-path.js";

const ch = (code: number) => String.fromCharCode(code);

describe("displayPath", () => {
  it("leaves an ordinary path exactly as it is", () => {
    expect(displayPath("packages/core/src/index.ts")).toBe("packages/core/src/index.ts");
  });

  it("leaves non-ASCII, quotes, backslashes and spaces alone", () => {
    const name = ` 日本語 "q" back\\slash .md `;
    expect(displayPath(name)).toBe(name);
  });

  it.each([
    ["a newline", "a\nb.txt", "a\\nb.txt"],
    ["a carriage return", "a\rb.txt", "a\\rb.txt"],
    ["a tab", "a\tb.txt", "a\\tb.txt"],
    ["an ESC byte", "a\u001b[2Jb.txt", "a\\x1b[2Jb.txt"],
    ["a NUL", "a\u0000b", "a\\x00b"],
    ["DEL", "a\u007fb", "a\\x7fb"],
    ["a C1 control (NEL)", "a\u0085b", "a\\x85b"],
    ["the line separator", `a${String.fromCharCode(0x2028)}b`, "a\\u2028b"],
    ["the paragraph separator", `a${String.fromCharCode(0x2029)}b`, "a\\u2029b"],
  ])("makes %s visible", (_label, raw, shown) => {
    expect(displayPath(raw)).toBe(shown);
  });

  it("keeps a name that would forge a Markdown heading on one line", () => {
    const forged = "new\n\n## Forged section\ntext.txt";
    const shown = displayPath(forged);
    expect(shown).not.toMatch(/[\n\r]/);
    expect(`- ${shown}`.split("\n")).toHaveLength(1);
  });

  it("does not show a name with a line break as a name with a space", () => {
    expect(displayPath("a\nb")).not.toBe(displayPath("a b"));
  });

  it("is not reversible: a real newline and a literal backslash-n display alike", () => {
    // Documented, not a defect: the display keeps a name from acting; the
    // stored value is what identifies the file.
    expect(displayPath("a\nb")).toBe(displayPath("a\\nb"));
  });

  it.each([
    [0x1f, "\\x1f"],
    [0x0b, "\\x0b"],
    [0x0c, "\\x0c"],
    [0x7f, "\\x7f"],
    [0x80, "\\x80"],
    [0x9b, "\\x9b"],
    [0x9d, "\\x9d"],
    [0x9f, "\\x9f"],
  ])("escapes U+%s at the edges of the control ranges", (code, shown) => {
    expect(displayPath(`a${ch(code)}b`)).toBe(`a${shown}b`);
  });

  it.each([0x20, 0x7e, 0xa0, 0x061b, 0x061d, 0x200a, 0x2027, 0x202f, 0x206a, 0xfefe])(
    "leaves U+%s, just outside a range, alone",
    (code) => {
      expect(displayPath(`a${ch(code)}b`)).toBe(`a${ch(code)}b`);
    },
  );

  it.each([0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069])(
    "escapes the bidirectional control U+%s",
    (code) => {
      expect(displayPath(`a${ch(code)}b`)).toBe(`a\\u${code.toString(16)}b`);
    },
  );

  it.each([0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2060, 0x2061, 0x2064, 0x2065, 0xfeff])(
    "escapes U+%s, which a terminal does not show",
    (code) => {
      expect(displayPath(`a${ch(code)}b`)).toBe(`a\\u${code.toString(16).padStart(4, "0")}b`);
    },
  );

  it("keeps a surrogate pair and escapes a surrogate that is not in one", () => {
    expect(displayPath("emoji \ud83d\ude00")).toBe("emoji \ud83d\ude00");
    expect(displayPath(`a${ch(0xd83d)}b`)).toBe("a\\ud83db");
    expect(displayPath(`a${ch(0xde00)}b`)).toBe("a\\ude00b");
    expect(displayPath(`a${ch(0xd83d)}`)).toBe("a\\ud83d");
  });
});

describe("displayText", () => {
  it("shows a recorded one-line text by the rule of displayPath", () => {
    const raw = `title\u001b]0;T\u0007 x${ch(0x200b)}y\nz`;
    expect(displayText(raw)).toBe(displayPath(raw));
    expect(displayText(raw)).toBe("title\\x1b]0;T\\x07 x\\u200by\\nz");
  });
});

describe("displayLine", () => {
  it("collapses white space onto one line, then shows the rest as escapes", () => {
    expect(displayLine("a\n\n  b\tc\u001b[31m")).toBe("a b c\\x1b[31m");
  });

  it("leaves a text that fits as it is", () => {
    expect(displayLine("short", 10)).toBe("short");
    expect(displayLine("exactly10!", 10)).toBe("exactly10!");
  });

  it("cuts to at most max code units, ending in an ellipsis", () => {
    const shown = displayLine("abcdefghijkl", 6);
    expect(shown).toBe("abcde\u2026");
    expect(shown.length).toBe(6);
  });

  it("never cuts inside an escape", () => {
    // `ab\x1b` is 6 units; with max 6 the escape does not fit beside the ellipsis.
    expect(displayLine("ab\u001bcdef", 6)).toBe("ab\u2026");
    expect(displayLine("ab\u001bcdef", 7)).toBe("ab\\x1b\u2026");
  });

  it("never cuts between the two halves of a surrogate pair", () => {
    expect(displayLine("abc\ud83d\ude00def", 5)).toBe("abc\u2026");
    expect(displayLine("abc\ud83d\ude00def", 6)).toBe("abc\ud83d\ude00\u2026");
  });
});

describe("displayProse", () => {
  it("keeps line feeds and tabs and escapes everything else of the set", () => {
    expect(displayProse("line one\n\tline two\r\n\u001b[2J")).toBe(
      "line one\n\tline two\\r\n\\x1b[2J",
    );
  });

  it("escapes the characters a reader cannot see", () => {
    expect(displayProse(`a${ch(0x202e)}b${ch(0x200b)}c${ch(0x2028)}d`)).toBe(
      "a\\u202eb\\u200bc\\u2028d",
    );
  });
});

describe("indentContinuation", () => {
  it("indents every line after the first", () => {
    expect(indentContinuation("a\nb\nc", "  ")).toBe("a\n  b\n  c");
    expect(indentContinuation("one line", "  ")).toBe("one line");
  });
});
