/**
 * `text.slice(0, end)`, moved back one unit when the cut would fall between the
 * two halves of a surrogate pair. A shortened text then never ends in half a
 * character, which the display rule would show as an escape (`\ud83d`) the
 * record does not hold.
 */
export function sliceWhole(text: string, end: number): string {
  if (end <= 0) return "";
  if (end >= text.length) return text;
  const last = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return text.slice(0, splitsPair ? end - 1 : end);
}
