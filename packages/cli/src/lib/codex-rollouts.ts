import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import * as zlib from "node:zlib";
import { findErrorCode } from "@basou/core";

/**
 * Codex rollout files, as the importer, the capture-coverage check and the
 * `refresh --watch` scan all find and read them. Codex writes a rollout as
 * `rollout-*.jsonl` and, some days later, replaces it with a zstd-compressed
 * `rollout-*.jsonl.zst`. Both are rollouts; keeping the rules here keeps the
 * three readers on the same files.
 */

const ROLLOUT_PREFIX = "rollout-";
const PLAIN_SUFFIX = ".jsonl";
const ZSTD_SUFFIX = ".zst";
const COMPRESSED_SUFFIX = `${PLAIN_SUFFIX}${ZSTD_SUFFIX}`;

/**
 * The newest Codex version whose rollout format basou was checked against. A
 * rollout a newer Codex recorded is still read; the import and `basou refresh`
 * say how many there are, so a change in the format is noticed rather than read
 * wrongly in silence. Raise it after checking a newer Codex's rollouts.
 */
export const CODEX_CHECKED_VERSION = "0.169.1";

/** The Node.js release line from which `node:zlib` decompresses zstd. */
export const ZSTD_NODE_VERSION = "22.15";

/** How a rollout file is stored. */
export type RolloutEncoding = "plain" | "compressed";

/**
 * How a compressed rollout is decompressed. Node.js has zstd in `node:zlib`
 * from 22.15; the floor this package runs on (22.12) does not, so it is looked
 * up rather than imported, and a compressed rollout is reported as unreadable
 * without it.
 *
 * Node.js's zstd decompresses only the first frame of what it is given, and
 * gives back what a cut-short frame holds so far without an error. So the
 * frames are found first ({@link zstdFrames}) and each is decompressed on its
 * own: a rollout of several frames is read whole, and one that is cut short is
 * unreadable rather than read in part.
 */
export type ZstdApi = {
  /** The content frames of a compressed file, in order, or `undefined` when it is not whole frames. */
  frames: (input: Buffer) => Buffer[] | undefined;
  /** Decompress one frame. */
  decompressSync: (frame: Buffer) => Buffer;
  /** A stream that decompresses one frame. */
  createDecompress: () => Transform;
};

/** The running Node.js's zstd, or `null` when it has none. */
export function nodeZstd(): ZstdApi | null {
  const api = zlib as unknown as Record<string, unknown>;
  const decompressSync = api.zstdDecompressSync;
  const createDecompress = api.createZstdDecompress;
  if (typeof decompressSync !== "function" || typeof createDecompress !== "function") return null;
  return {
    frames: zstdFrames,
    decompressSync: (frame) => decompressSync.call(zlib, frame) as Buffer,
    createDecompress: () => createDecompress.call(zlib) as Transform,
  };
}

const ZSTD_FRAME_MAGIC = 0xfd2fb528;
/** Skippable frames carry magic numbers 0x184D2A50 to 0x184D2A5F and no content. */
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50;

/**
 * The zstd frames of `input` that carry content, in order, found by walking
 * each frame's header and block headers (RFC 8878); skippable frames are
 * passed over. `undefined` when `input` is empty, holds anything but zstd
 * frames, or ends inside a frame.
 */
export function zstdFrames(input: Buffer): Buffer[] | undefined {
  if (input.length === 0) return undefined;
  const frames: Buffer[] = [];
  let at = 0;
  while (at < input.length) {
    if (at + 4 > input.length) return undefined;
    const magic = input.readUInt32LE(at);
    if ((magic & 0xfffffff0) >>> 0 === ZSTD_SKIPPABLE_MAGIC) {
      if (at + 8 > input.length) return undefined;
      at += 8 + input.readUInt32LE(at + 4);
      if (at > input.length) return undefined;
      continue;
    }
    if (magic !== ZSTD_FRAME_MAGIC) return undefined;
    const end = zstdFrameEnd(input, at + 4);
    if (end === undefined) return undefined;
    frames.push(input.subarray(at, end));
    at = end;
  }
  return frames;
}

/** Where the zstd frame whose header starts at `start` ends, or `undefined` when `input` ends first. */
function zstdFrameEnd(input: Buffer, start: number): number | undefined {
  const descriptor = input[start];
  if (descriptor === undefined || (descriptor & 0x08) !== 0) return undefined; // reserved bit set
  const singleSegment = (descriptor & 0x20) !== 0;
  const contentSizeFlag = descriptor >> 6;
  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
  const dictionaryIdBytes = [0, 1, 2, 4][descriptor & 0x03] as number;
  let at = start + 1 + (singleSegment ? 0 : 1) + dictionaryIdBytes + contentSizeBytes;
  for (;;) {
    if (at + 3 > input.length) return undefined;
    const header = input.readUIntLE(at, 3);
    const type = (header >> 1) & 0x03;
    if (type === 3) return undefined; // reserved block type
    // A raw or compressed block holds its size in bytes; an RLE block, one byte.
    at += 3 + (type === 1 ? 1 : header >>> 3);
    if (at > input.length) return undefined;
    if ((header & 0x01) === 1) break; // last block
  }
  if ((descriptor & 0x04) !== 0) at += 4; // content checksum
  return at > input.length ? undefined : at;
}

/** How a file name is stored as a rollout, or `undefined` for any other file. */
export function rolloutEncoding(name: string): RolloutEncoding | undefined {
  if (!name.startsWith(ROLLOUT_PREFIX)) return undefined;
  if (name.endsWith(PLAIN_SUFFIX)) return "plain";
  if (name.endsWith(COMPRESSED_SUFFIX)) return "compressed";
  return undefined;
}

/**
 * One file per rollout. A compressed rollout whose plain file is still beside
 * it (Codex compressing it at that moment) is left out, so the plain file is
 * read: it is the one Codex wrote, and compressing may trim it.
 */
export function onePerRollout(files: ReadonlyArray<string>): string[] {
  const present = new Set(files);
  return files.filter(
    (file) =>
      !(file.endsWith(COMPRESSED_SUFFIX) && present.has(file.slice(0, -ZSTD_SUFFIX.length))),
  );
}

/**
 * A rollout that could not be read: this Node.js has no zstd, it is not whole
 * zstd frames, or it would not decompress.
 */
export class RolloutUnreadableError extends Error {}

/**
 * A rollout's bytes as Codex wrote them: a compressed one decompressed, in
 * memory only. Read errors keep the importer's messages; a compressed rollout
 * this Node.js cannot decompress throws {@link RolloutUnreadableError}.
 */
export async function readRolloutBytes(
  file: string,
  encoding: RolloutEncoding,
  zstd: ZstdApi | null,
): Promise<Buffer> {
  let buffer: Buffer;
  try {
    buffer = await readFile(file);
  } catch (error: unknown) {
    if (findErrorCode(error, "ENOENT")) {
      throw new Error("Source log not found", { cause: error });
    }
    if (findErrorCode(error, "EISDIR")) {
      throw new Error("Source log path is not a file", { cause: error });
    }
    throw new Error("Failed to read source log", { cause: error });
  }
  if (encoding === "plain") return buffer;
  if (zstd === null) throw new RolloutUnreadableError("Compressed Codex rollout needs zstd");
  const frames = compressedFrames(buffer, zstd);
  try {
    return Buffer.concat(frames.map((frame) => zstd.decompressSync(frame)));
  } catch (error: unknown) {
    throw new RolloutUnreadableError("Failed to decompress a Codex rollout", { cause: error });
  }
}

/** The content frames of a compressed rollout's bytes, or {@link RolloutUnreadableError}. */
function compressedFrames(buffer: Buffer, zstd: ZstdApi): Buffer[] {
  const frames = zstd.frames(buffer);
  if (frames === undefined) {
    throw new RolloutUnreadableError("A compressed Codex rollout is not whole zstd frames");
  }
  return frames;
}

/** A compressed rollout's bytes as stored, or `undefined` when the file is gone. */
async function readCompressed(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (error: unknown) {
    if (findErrorCode(error, "ENOENT")) return undefined;
    throw new RolloutUnreadableError("Failed to read a compressed Codex rollout", { cause: error });
  }
}

/**
 * A rollout's size in bytes as {@link readRolloutBytes} would read it (a
 * compressed one is measured decompressed, streaming, without holding what it
 * decompresses to), or `undefined` when the file is gone. A compressed rollout
 * that cannot be read or decompressed throws {@link RolloutUnreadableError};
 * other errors propagate.
 */
export async function rolloutContentSize(
  file: string,
  encoding: RolloutEncoding,
  zstd: ZstdApi | null,
): Promise<number | undefined> {
  if (encoding === "plain") {
    try {
      return (await stat(file)).size;
    } catch (error: unknown) {
      if (findErrorCode(error, "ENOENT")) return undefined;
      throw error;
    }
  }
  if (zstd === null) throw new RolloutUnreadableError("Compressed Codex rollout needs zstd");
  const buffer = await readCompressed(file);
  if (buffer === undefined) return undefined;
  let size = 0;
  try {
    for await (const chunk of decompressedFrames(compressedFrames(buffer, zstd), zstd)) {
      size += chunk.length;
    }
  } catch (error: unknown) {
    if (error instanceof RolloutUnreadableError) throw error;
    throw new RolloutUnreadableError("Failed to decompress a Codex rollout", { cause: error });
  }
  return size;
}

/** Where a Codex session's recorded cwd stands against a set of source roots. */
export type RootPlacement =
  /** The cwd is a source root: the session is imported. */
  | { kind: "root" }
  /** The cwd is a directory inside `root` without being it: not imported. */
  | { kind: "below"; root: string }
  /** The cwd is under no source root. */
  | { kind: "outside" };

/**
 * Places a Codex session's recorded cwd against source roots, by the one rule
 * the importer and the capture-coverage check share. The cwd is in a root when
 * it is the root's own path, string for string, or when both resolve, through
 * `realpath` from `node:fs/promises`, to the same directory. Codex records the
 * cwd as it was spelled when the session started, a symlink not followed, so
 * one folder can arrive under another spelling (`/tmp/x` for a root declared as
 * `/private/tmp/x`). The string match comes first and needs nothing to exist:
 * a root that no longer resolves (a project that moved, declared by its old
 * path) still takes the sessions recorded under it.
 *
 * Only the same folder counts. A cwd inside a root, by either spelling, is
 * `below` and is not imported: that folder has to be declared as a source root
 * of its own. Each path is resolved once per matcher, at the time of the
 * import, not of the session. Only an absolute path is resolved: a relative
 * one names no folder without the directory it was relative to, which is not
 * this process's, so it is compared string for string alone.
 */
export class CodexRootMatcher {
  private readonly roots: string[];
  private readonly rootSet: Set<string>;
  private readonly resolved = new Map<string, Promise<string | undefined>>();
  private resolvedRoots: Promise<Array<{ root: string; real: string }>> | undefined;

  constructor(
    roots: Iterable<string>,
    private readonly resolveReal: (path: string) => Promise<string> = realpath,
  ) {
    this.roots = [...new Set(roots)];
    this.rootSet = new Set(this.roots);
  }

  async place(cwd: string): Promise<RootPlacement> {
    if (this.rootSet.has(cwd)) return { kind: "root" };
    const roots = await this.rootsResolved();
    const real = await this.real(cwd);
    if (real !== undefined && roots.some((r) => r.real === real)) return { kind: "root" };
    const enclosing = this.roots.find((root) => isInside(cwd, root));
    if (enclosing !== undefined) return { kind: "below", root: enclosing };
    if (real !== undefined) {
      const resolvedEnclosing = roots.find((r) => isInside(real, r.real));
      if (resolvedEnclosing !== undefined) return { kind: "below", root: resolvedEnclosing.root };
    }
    return { kind: "outside" };
  }

  private rootsResolved(): Promise<Array<{ root: string; real: string }>> {
    this.resolvedRoots ??= Promise.all(
      this.roots.map(async (root) => ({ root, real: await this.real(root) })),
    ).then((all) => all.filter((r): r is { root: string; real: string } => r.real !== undefined));
    return this.resolvedRoots;
  }

  private real(path: string): Promise<string | undefined> {
    let found = this.resolved.get(path);
    if (found === undefined) {
      found = !isAbsolute(path)
        ? Promise.resolve(undefined)
        : this.resolveReal(path).then(
            (real) => real,
            () => undefined,
          );
      this.resolved.set(path, found);
    }
    return found;
  }
}

/** Whether `path` is strictly inside `dir`, compared as strings with a separator. */
function isInside(path: string, dir: string): boolean {
  return path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

/** What a rollout's first record says, or why it says nothing usable. */
export type RolloutInspection =
  | {
      status: "ok";
      id: string;
      cwd: string;
      cliVersion?: string;
      /**
       * When the session started, in epoch milliseconds: the time of the
       * `session_meta` record, or the one inside it. Left out when neither is
       * a time.
       */
      startedAtMs?: number;
    }
  /** Read, but its first record is not a `session_meta` with an id and a cwd. */
  | { status: "unrecognized" }
  /** Not read: gone, refused, or compressed and not decompressible here (or cut short). */
  | { status: "unreadable" };

/**
 * Read just a rollout's first record (the `session_meta` that names its
 * session id and project cwd) without reading the whole, usually large, log.
 * A compressed rollout is checked to be whole frames, then decompressed only
 * as far as that record.
 *
 * This is the importer's guard, shared with the capture-coverage check: a
 * looser reader (any record's `payload.cwd`, anywhere in the file) would make
 * coverage claim a rollout is captured that the import never treats as a
 * candidate.
 */
export async function inspectRollout(
  file: string,
  encoding: RolloutEncoding,
  zstd: ZstdApi | null,
): Promise<RolloutInspection> {
  let firstLine: string | undefined;
  try {
    if (encoding === "plain") firstLine = await firstNonEmptyLine(createReadStream(file));
    else {
      if (zstd === null) return { status: "unreadable" };
      const buffer = await readCompressed(file);
      if (buffer === undefined) return { status: "unreadable" };
      firstLine = await firstNonEmptyLine(decompressedFrames(compressedFrames(buffer, zstd), zstd));
    }
  } catch {
    return { status: "unreadable" };
  }
  if (firstLine === undefined) return { status: "unrecognized" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(firstLine);
  } catch {
    return { status: "unrecognized" };
  }
  if (!isObject(parsed) || parsed.type !== "session_meta") return { status: "unrecognized" };
  const payload = isObject(parsed.payload) ? parsed.payload : undefined;
  if (payload === undefined) return { status: "unrecognized" };
  const { id, cwd, cli_version: cliVersion } = payload;
  if (typeof id !== "string" || id.length === 0) return { status: "unrecognized" };
  if (typeof cwd !== "string" || cwd.length === 0) return { status: "unrecognized" };
  const startedAtMs = timeOf(parsed.timestamp) ?? timeOf(payload.timestamp);
  return {
    status: "ok",
    id,
    cwd,
    ...(typeof cliVersion === "string" && cliVersion.length > 0 ? { cliVersion } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
  };
}

function timeOf(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * What a Codex import found in the sessions tree, by kind, so a change in how
 * Codex stores its rollouts shows as a count rather than as sessions that
 * quietly stop arriving. `plain` and `compressed` count files (one per
 * rollout); the rest say what became of some of them.
 */
export type RolloutCounts = {
  plain: number;
  compressed: number;
  /** Not read: gone, refused, or compressed and not decompressible here. */
  unreadable: number;
  /** Read, but the first record is not a `session_meta` naming a session id and a cwd. */
  unrecognized: number;
  /** Recognized, and started in a directory under no source root of this workspace. */
  outsideRoots: number;
  /**
   * Recognized, and started in a directory inside a source root that is not
   * the root itself ({@link CodexRootMatcher}). Not imported: a session is
   * imported only when it started in a source root.
   */
  belowRoots: number;
  /** Started in a source root and recorded by a Codex newer than {@link CODEX_CHECKED_VERSION}. */
  newerThanChecked: number;
  /** The newest Codex version among the rollouts started in a source root, if any names one. */
  newestVersion: string | null;
  /*
   * The three below count records in a shape there is no sample of, so they
   * were not read, summed over the rollouts this import READ (those it
   * imported, re-imported, or found nothing to import in), not over the whole
   * tree: an imported rollout that has not changed is not read again. See
   * `CodexUnreadRecords` in `@basou/core`.
   */
  /** File changes a `FileChange` record lists that were not recorded. */
  unreadFileChanges: number;
  /** Rollouts that call `apply_patch` but hold no `FileChange` record, so their patches' files are not recorded. */
  patchesWithoutFileChanges: number;
  /** `request_user_input` calls not read, or read only in part. */
  unreadUserInputs: number;
};

/** Counts with nothing found yet. */
export function emptyRolloutCounts(): RolloutCounts {
  return {
    plain: 0,
    compressed: 0,
    unreadable: 0,
    unrecognized: 0,
    outsideRoots: 0,
    belowRoots: 0,
    newerThanChecked: 0,
    newestVersion: null,
    unreadFileChanges: 0,
    patchesWithoutFileChanges: 0,
    unreadUserInputs: 0,
  };
}

/** The counts as `basou import codex --json` carries them. */
export function rolloutCountsJson(counts: RolloutCounts): Record<string, number | string | null> {
  return {
    plain: counts.plain,
    compressed: counts.compressed,
    unreadable: counts.unreadable,
    unrecognized: counts.unrecognized,
    outside_roots: counts.outsideRoots,
    below_roots: counts.belowRoots,
    newer_than_checked: counts.newerThanChecked,
    newest_version: counts.newestVersion,
    unread_file_changes: counts.unreadFileChanges,
    patches_without_file_changes: counts.patchesWithoutFileChanges,
    unread_user_inputs: counts.unreadUserInputs,
  };
}

/** The counts read back from `basou import codex --json`, or `undefined` when it carries none. */
export function rolloutCountsFromJson(value: unknown): RolloutCounts | undefined {
  if (!isObject(value)) return undefined;
  const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    plain: count(value.plain),
    compressed: count(value.compressed),
    unreadable: count(value.unreadable),
    unrecognized: count(value.unrecognized),
    outsideRoots: count(value.outside_roots),
    belowRoots: count(value.below_roots),
    newerThanChecked: count(value.newer_than_checked),
    newestVersion: typeof value.newest_version === "string" ? value.newest_version : null,
    unreadFileChanges: count(value.unread_file_changes),
    patchesWithoutFileChanges: count(value.patches_without_file_changes),
    unreadUserInputs: count(value.unread_user_inputs),
  };
}

/**
 * One line on what was found, e.g. `52 plain, 2,134 compressed (1,980 started
 * outside the source roots and 3 in a directory below one)`.
 */
export function describeRolloutCounts(counts: RolloutCounts): string {
  const head = `${n(counts.plain)} plain, ${n(counts.compressed)} compressed`;
  const outside =
    counts.outsideRoots > 0 ? `${n(counts.outsideRoots)} started outside the source roots` : "";
  const below =
    counts.belowRoots === 0
      ? ""
      : outside === ""
        ? `${n(counts.belowRoots)} started in a directory below a source root`
        : `${n(counts.belowRoots)} in a directory below one`;
  const where = [outside, below].filter((part) => part !== "").join(" and ");
  return where === "" ? head : `${head} (${where})`;
}

/**
 * What needs saying beyond the counts, one sentence each: rollouts that were
 * not read, ones that did not read as a rollout, ones a newer Codex wrote, and
 * records a rollout held in a shape basou did not read. `zstdAvailable` is
 * whether the Node.js that read them has zstd.
 */
export function rolloutNotes(counts: RolloutCounts, zstdAvailable: boolean): string[] {
  const notes: string[] = [];
  if (counts.unreadable > 0) {
    // Without zstd every compressed rollout is among the unreadable ones; any
    // beyond them failed for another reason, which zstd would not fix.
    const needZstd = zstdAvailable ? 0 : Math.min(counts.compressed, counts.unreadable);
    const noZstd = `this Node.js has no zstd to decompress them (Node.js ${ZSTD_NODE_VERSION} or later does)`;
    notes.push(
      needZstd === 0
        ? `${n(counts.unreadable)} rollout(s) could not be read`
        : needZstd === counts.unreadable
          ? `${n(counts.unreadable)} rollout(s) could not be read: ${noZstd}`
          : `${n(counts.unreadable)} rollout(s) could not be read; ${n(needZstd)} of them are compressed, and ${noZstd}`,
    );
  }
  if (counts.unrecognized > 0) {
    notes.push(
      `${n(counts.unrecognized)} rollout(s) do not open with a session_meta record naming a session id and a cwd, so they were not imported; the rollout format may have changed`,
    );
  }
  if (counts.newerThanChecked > 0) {
    const newest = counts.newestVersion !== null ? ` (newest ${counts.newestVersion})` : "";
    notes.push(
      `${n(counts.newerThanChecked)} rollout(s) in the source roots were recorded by a Codex newer than ${CODEX_CHECKED_VERSION}${newest}, the newest version basou was checked against; if a count looks wrong, the rollout format may have changed`,
    );
  }
  if (counts.unreadFileChanges > 0) {
    notes.push(
      `${n(counts.unreadFileChanges)} file change(s) in a FileChange record were not recorded: the record is not completed, or a change is in a shape basou was not checked against; the rollout format may have changed`,
    );
  }
  if (counts.patchesWithoutFileChanges > 0) {
    notes.push(
      `${n(counts.patchesWithoutFileChanges)} rollout(s) call apply_patch but hold no FileChange record, so the files those patches changed are not recorded; an older Codex, or Codex run from another tool, may write none, and a patch that failed leaves none`,
    );
  }
  if (counts.unreadUserInputs > 0) {
    notes.push(
      `${n(counts.unreadUserInputs)} request_user_input call(s) were not read, or only in part, being in a shape basou was not checked against, so no decision was recorded from what they did not read; the rollout format may have changed`,
    );
  }
  return notes;
}

function n(value: number): string {
  return value.toLocaleString("en-US");
}

/**
 * Whether Codex version `version` is newer than `than`. Both are read as
 * `major.minor.patch` with an optional `-pre-release`; a pre-release is older
 * than its release. A version that does not read that way is not newer.
 */
export function isNewerCodexVersion(version: string, than: string): boolean {
  return compareCodexVersions(version, than) > 0;
}

/**
 * The newer of `current` and `candidate`, keeping `current` when `candidate`
 * does not read as a version. `current` is `null` before any version is seen.
 */
export function newerCodexVersion(current: string | null, candidate: string): string | null {
  if (parseVersion(candidate) === undefined) return current;
  if (current === null) return candidate;
  return compareCodexVersions(candidate, current) > 0 ? candidate : current;
}

/**
 * Order two Codex versions: positive when `a` is newer, negative when older,
 * 0 when equal, or when either does not read as `major.minor.patch[-pre]`.
 */
export function compareCodexVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa === undefined || pb === undefined) return 0;
  for (let i = 0; i < 3; i++) {
    const diff = (pa.numbers[i] ?? 0) - (pb.numbers[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (pa.pre === undefined && pb.pre !== undefined) return 1;
  if (pa.pre !== undefined && pb.pre === undefined) return -1;
  return 0;
}

function parseVersion(version: string): { numbers: number[]; pre?: string } | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(version);
  if (match === null) return undefined;
  const numbers = [Number(match[1]), Number(match[2]), Number(match[3])];
  return match[4] === undefined ? { numbers } : { numbers, pre: match[4] };
}

/**
 * The decompressed bytes of `frames`, frame after frame, streaming. Stopping
 * early closes the frame being decompressed; a decompression error rejects.
 */
async function* decompressedFrames(frames: Buffer[], zstd: ZstdApi): AsyncGenerator<Buffer> {
  for (const frame of frames) {
    const stream = zstd.createDecompress();
    stream.end(frame);
    for await (const chunk of stream) yield chunk as Buffer;
  }
}

/**
 * The first non-empty line of `input`, trimmed, or `undefined` when it has
 * none. Stops reading at that line, which closes the source; an error rejects.
 */
async function firstNonEmptyLine(
  input: AsyncIterable<Buffer | string>,
): Promise<string | undefined> {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  for await (const chunk of input) {
    pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      const line = pending.slice(0, newline).trim();
      if (line.length > 0) return line;
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
  }
  const last = (pending + decoder.end()).trim();
  return last.length > 0 ? last : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
