import { createHash } from "node:crypto";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import {
  displayPath,
  type ProtocolStamp,
  parseProtocolStamp,
  protocolLinesAboveStamp,
  protocolSectionsFrom,
  protocolTextMatchesStamp,
} from "@basou/core";
import { writeFileDurable } from "./durable-write.js";

/**
 * Edits made by hand inside the managed protocol block, and the copies basou
 * keeps of a block it is about to discard.
 *
 * `basou protocol sync` regenerates the block from the source files, and
 * `unsync` removes it; either way an edit made inside the block would be lost
 * without a word. The stamp is what tells such an edit apart: it records the
 * digest of the text basou wrote, so text that no longer matches it changed
 * after the last sync. When basou cannot tell -- no readable stamp, or lines
 * above the stamp line that basou does not write -- the block is treated as one
 * that may hold such an edit, and kept; "edited" is said only when it is known.
 */

/** Infix of a kept copy's file name: `<target>.basou-edited-<digest>`. */
export const EDITED_COPY_INFIX = ".basou-edited-";

/** Hex digits of the content digest in a kept copy's file name. */
const COPY_DIGEST_LENGTH = 16;

/** What basou can say about the block it finds in the target. */
export type BlockJudgement =
  /** The block holds what basou last wrote. */
  | { kind: "as_written" }
  /** The protocol text differs from what basou last wrote: it changed after the last sync. */
  | { kind: "edited" }
  /** basou cannot tell what it last wrote. */
  | { kind: "unknown"; reason: "text_above_stamp" | "no_stamp" };

export type BlockReading = {
  judgement: BlockJudgement;
  /** The stamp, or `null` when the block carries no readable one. */
  stamp: ProtocolStamp | null;
  /**
   * The block's protocol text in its read-back form: below the stamp line, or,
   * for a block with no stamp line, everything but the managed note.
   */
  text: string;
};

/**
 * Read the block basou finds between the markers (`generated`, as
 * `parseMarkers` returns it). `managedNote` is the one line basou writes above
 * the stamp line.
 */
export function readProtocolBlock(generated: string, managedNote: string): BlockReading {
  const stamp = parseProtocolStamp(generated);
  const above = protocolLinesAboveStamp(generated);
  if (above === null) {
    return {
      judgement: { kind: "unknown", reason: "no_stamp" },
      stamp: null,
      text: textBesideNote(generated, managedNote),
    };
  }
  const text = protocolSectionsFrom(generated) ?? "";
  if (above.some((line) => line.trim().length > 0 && line !== managedNote)) {
    return { judgement: { kind: "unknown", reason: "text_above_stamp" }, stamp, text };
  }
  if (stamp === null) {
    return { judgement: { kind: "unknown", reason: "no_stamp" }, stamp, text };
  }
  return {
    judgement: protocolTextMatchesStamp(generated, stamp)
      ? { kind: "as_written" }
      : { kind: "edited" },
    stamp,
    text,
  };
}

/**
 * The text of a block without a stamp line, with the managed note taken out
 * but every other line kept, in the read-back form. Narrower than the reader an
 * upgrade uses (which drops every leading comment): here a comment someone
 * added at the top must count as text a sync would lose.
 */
function textBesideNote(generated: string, managedNote: string): string {
  const lines = generated.split(/\r?\n/);
  while (lines.length > 0 && (lines[0] ?? "").trim().length === 0) lines.shift();
  if (lines[0] === managedNote) lines.shift();
  while (lines.length > 0 && (lines[0] ?? "").trim().length === 0) lines.shift();
  return lines.join("\n").replace(/\s+$/, "");
}

/**
 * Whether writing over the block (or removing it) discards text basou did not
 * write. `renderedNow` is the read-back form of the text a sync renders now, or
 * `null` for a removal, which keeps none of it.
 *
 * - As written: nothing to lose; the sources are the truth.
 * - Edited: lost unless the sync renders that same text.
 * - Lines above the stamp line: lost by any write, which keeps only basou's own.
 * - No readable stamp: lost unless the block is empty or the sync renders the
 *   same text, since basou cannot tell the text from an edit.
 */
export function discardsEdit(reading: BlockReading, renderedNow: string | null): boolean {
  switch (reading.judgement.kind) {
    case "as_written":
      return false;
    case "edited":
      return renderedNow === null || reading.text !== renderedNow;
    case "unknown":
      if (reading.judgement.reason === "text_above_stamp") return true;
      if (reading.text.trim().length === 0) return false;
      return renderedNow === null || reading.text !== renderedNow;
  }
}

/** The text a kept copy holds: the block between the markers, markers excluded. */
export function editedCopyContent(generated: string): string {
  return generated.endsWith("\n") ? generated : `${generated}\n`;
}

/** Where the copy of `content` is kept beside `target`. Same content, same name. */
export function editedCopyPath(target: string, content: string): string {
  const digest = createHash("sha256")
    .update(content, "utf8")
    .digest("hex")
    .slice(0, COPY_DIGEST_LENGTH);
  return `${target}${EDITED_COPY_INFIX}${digest}`;
}

/**
 * Keep `content` beside `target` before the block is overwritten or removed.
 *
 * The name carries the content's digest, so discarding the same text again
 * finds the copy already there and writes nothing, and a different text gets a
 * file of its own; nothing is overwritten. A file already at the name that
 * holds anything else -- a different text, a symlink, a directory -- is refused,
 * not replaced. The copy carries the target's permission bits (a copy of a
 * private instruction file stays private) and is put in place by a rename, so
 * a symlink planted at the name is replaced rather than written through.
 *
 * Throws with a pathless message on any failure; the caller writes nothing
 * then.
 */
export async function keepEditedCopy(target: string, content: string): Promise<string> {
  const path = editedCopyPath(target, content);
  let present: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    present = await lstat(path);
  } catch (error: unknown) {
    if (!(error instanceof Error && (error as { code?: string }).code === "ENOENT")) {
      throw new Error(COPY_FAILED, { cause: error });
    }
  }
  if (present !== null) {
    if (present.isFile()) {
      let held: string;
      try {
        held = await readFile(path, "utf8");
      } catch (error: unknown) {
        throw new Error(COPY_FAILED, { cause: error });
      }
      if (held === content) return path;
    }
    throw new Error(
      "A file that is not this block's copy already holds the name basou keeps the copy under, beside the target; nothing was written. Move that file aside and retry.",
    );
  }
  try {
    const mode = (await stat(target)).mode & 0o777;
    await writeFileDurable(path, content, { mode });
  } catch (error: unknown) {
    throw new Error(COPY_FAILED, { cause: error });
  }
  return path;
}

const COPY_FAILED =
  "Failed to keep a copy of the basou:protocols block before replacing it; nothing was written.";

/** A copy kept beside the target, and when it was last written. */
export type KeptCopy = { path: string; keptAt: string };

/**
 * The copies kept beside `target` (`<target>.basou-edited-*`), oldest first.
 * Returns `null` when the directory could not be read, and an empty list when
 * it does not exist.
 */
export async function findEditedCopies(target: string): Promise<KeptCopy[] | null> {
  const dir = dirname(target);
  const prefix = `${basename(target)}${EDITED_COPY_INFIX}`;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error: unknown) {
    if (error instanceof Error && (error as { code?: string }).code === "ENOENT") return [];
    return null;
  }
  const copies: { path: string; keptAt: string; ms: number }[] = [];
  for (const name of names.filter((n) => n.startsWith(prefix)).sort()) {
    const path = join(dir, name);
    try {
      const ms = (await lstat(path)).mtimeMs;
      copies.push({ path, keptAt: new Date(ms).toISOString(), ms });
    } catch {
      // Gone between the listing and the look: nothing to report.
    }
  }
  copies.sort((a, b) => a.ms - b.ms);
  return copies.map(({ path, keptAt }) => ({ path, keptAt }));
}

/**
 * A path as shown to the operator: under the home directory as `~/...`, and
 * with any character that would act on a terminal made visible.
 */
export function shownPath(path: string): string {
  const home = homedir();
  const short =
    home.length > 0 && path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
  return displayPath(short);
}
