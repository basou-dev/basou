import { describe, expect, it } from "vitest";
import { sliceWhole } from "./whole-slice.js";

describe("sliceWhole", () => {
  it("slices like slice when the cut falls between characters", () => {
    expect(sliceWhole("abcdef", 3)).toBe("abc");
    expect(sliceWhole("abc", 10)).toBe("abc");
    expect(sliceWhole("abc", 0)).toBe("");
  });

  it("moves the cut back rather than split a surrogate pair", () => {
    const text = "ab\u{1F600}cd";
    expect(sliceWhole(text, 3)).toBe("ab");
    expect(sliceWhole(text, 4)).toBe("ab\u{1F600}");
    expect(sliceWhole(text, 2)).toBe("ab");
  });

  it("leaves a lone surrogate the record holds as it is", () => {
    expect(sliceWhole("a\ud83db", 2)).toBe("a\ud83d");
  });
});
