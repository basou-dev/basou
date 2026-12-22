import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CODEX_CHECKED_VERSION,
  CodexRootMatcher,
  compareCodexVersions,
  describeRolloutCounts,
  emptyRolloutCounts,
  inspectRollout,
  isNewerCodexVersion,
  newerCodexVersion,
  nodeZstd,
  onePerRollout,
  RolloutUnreadableError,
  readRolloutBytes,
  rolloutContentSize,
  rolloutCountsFromJson,
  rolloutCountsJson,
  rolloutEncoding,
  rolloutNotes,
  zstdFrames,
} from "./codex-rollouts.js";
import { FAKE_ZSTD, FAKE_ZSTD_BREAK, fakeZstdCompress } from "./fake-zstd.js";

const REAL_ZSTD = nodeZstd();
const zstdCompressSync = (zlib as unknown as Record<string, unknown>).zstdCompressSync as
  | ((input: Buffer) => Buffer)
  | undefined;
const realCompress = (input: string | Buffer): Buffer =>
  (zstdCompressSync as (b: Buffer) => Buffer)(
    typeof input === "string" ? Buffer.from(input) : input,
  );

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "basou-codex-rollouts-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function meta(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "session_meta",
    payload: { id: "s-1", cwd: "/work/project", ...extra },
  });
}

/** The 3-byte little-endian header of a zstd block. */
function blockHeader(last: boolean, type: number, size: number): Buffer {
  const header = Buffer.alloc(3);
  header.writeUIntLE((size << 3) | (type << 1) | (last ? 1 : 0), 0, 3);
  return header;
}

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * A zstd frame of raw blocks, written by hand: single segment, a one-byte
 * content size, an optional content checksum (its value is not checked here).
 */
function rawFrame(content: string, options: { checksum?: boolean; blocks?: number } = {}): Buffer {
  const bytes = Buffer.from(content);
  const blocks = options.blocks ?? 1;
  const step = Math.ceil(bytes.length / blocks);
  const parts: Buffer[] = [MAGIC, Buffer.from([0x20 | (options.checksum === true ? 0x04 : 0)])];
  parts.push(Buffer.from([bytes.length]));
  for (let i = 0; i < blocks; i++) {
    const slice = bytes.subarray(i * step, (i + 1) * step);
    parts.push(blockHeader(i === blocks - 1, 0, slice.length), slice);
  }
  if (options.checksum === true) parts.push(Buffer.from([0, 0, 0, 0]));
  return Buffer.concat(parts);
}

describe("rolloutEncoding / onePerRollout", () => {
  it("names a plain and a compressed rollout, and nothing else", () => {
    expect(rolloutEncoding("rollout-a.jsonl")).toBe("plain");
    expect(rolloutEncoding("rollout-a.jsonl.zst")).toBe("compressed");
    expect(rolloutEncoding("rollout-a.zst")).toBeUndefined();
    expect(rolloutEncoding("other.jsonl")).toBeUndefined();
    expect(rolloutEncoding("other.jsonl.zst")).toBeUndefined();
  });

  it("keeps the plain file when its compressed copy is beside it", () => {
    expect(
      onePerRollout(["/r/rollout-a.jsonl", "/r/rollout-a.jsonl.zst", "/r/rollout-b.jsonl.zst"]),
    ).toEqual(["/r/rollout-a.jsonl", "/r/rollout-b.jsonl.zst"]);
  });
});

describe("zstdFrames", () => {
  it("finds each frame of a file, passing over skippable frames", () => {
    const first = rawFrame("hello", { blocks: 2 });
    const second = rawFrame("world", { checksum: true });
    const skippable = Buffer.concat([
      Buffer.from([0x53, 0x2a, 0x4d, 0x18]),
      Buffer.from([3, 0, 0, 0]),
      Buffer.from("abc"),
    ]);
    // An RLE block holds one byte however many it stands for.
    const rle = Buffer.concat([
      MAGIC,
      Buffer.from([0x20, 7]),
      blockHeader(true, 1, 7),
      Buffer.from("z"),
    ]);
    expect(zstdFrames(Buffer.concat([first, skippable, second, rle]))).toEqual([
      first,
      second,
      rle,
    ]);
  });

  it("reads a frame header with a window byte, a dictionary id and an 8-byte content size", () => {
    // Content size flag 3 (8 bytes), not single segment (a window byte), dictionary id flag 3 (4 bytes).
    const header = Buffer.concat([
      MAGIC,
      Buffer.from([0xc3]),
      Buffer.from([0x58]),
      Buffer.alloc(4),
      Buffer.alloc(8),
    ]);
    const frame = Buffer.concat([header, blockHeader(true, 0, 2), Buffer.from("ok")]);
    expect(zstdFrames(frame)).toEqual([frame]);
  });

  it("is undefined for bytes that are not whole zstd frames", () => {
    const frame = rawFrame("hello", { checksum: true });
    const reserved = (descriptor: number, type: number): Buffer =>
      Buffer.concat([
        MAGIC,
        Buffer.from([descriptor, 1]),
        blockHeader(true, type, 1),
        Buffer.from("x"),
      ]);
    const cases: Array<[string, Buffer]> = [
      ["empty", Buffer.alloc(0)],
      ["not zstd", Buffer.from("not zstd at all")],
      ["cut inside a block", frame.subarray(0, 9)],
      ["cut before its checksum", frame.subarray(0, frame.length - 2)],
      ["cut inside a second frame's magic number", Buffer.concat([frame, MAGIC.subarray(0, 2)])],
      ["a reserved block type", reserved(0x20, 3)],
      ["a reserved header bit", reserved(0x28, 0)],
      ["a skippable frame cut short", Buffer.from([0x50, 0x2a, 0x4d, 0x18, 9, 0, 0, 0, 1])],
    ];
    for (const [name, bytes] of cases) expect(zstdFrames(bytes), name).toBeUndefined();
  });

  it.skipIf(REAL_ZSTD === null || zstdCompressSync === undefined)(
    "agrees with this Node.js's zstd on the frames it writes and reads",
    () => {
      const zstd = REAL_ZSTD as NonNullable<typeof REAL_ZSTD>;
      // A frame written by hand decompresses as zstd.
      expect(zstd.decompressSync(rawFrame("hand-made")).toString()).toBe("hand-made");
      const a = realCompress("a".repeat(1001));
      const b = realCompress("b".repeat(2001));
      expect(zstdFrames(Buffer.concat([a, b]))).toEqual([a, b]);
      expect(zstdFrames(a.subarray(0, a.length - 1))).toBeUndefined();
    },
  );
});

describe("Codex versions", () => {
  it("orders major.minor.patch numerically, a pre-release before its release", () => {
    expect(compareCodexVersions("0.170.0", "0.169.1")).toBeGreaterThan(0);
    expect(compareCodexVersions("0.169.10", "0.169.9")).toBeGreaterThan(0);
    expect(compareCodexVersions("1.0.0", "0.999.999")).toBeGreaterThan(0);
    expect(compareCodexVersions("0.169.1-alpha.2", "0.169.1")).toBeLessThan(0);
    expect(compareCodexVersions("0.169.1", "0.169.1")).toBe(0);
  });

  it("treats a version that does not read as major.minor.patch as not newer", () => {
    expect(isNewerCodexVersion("nightly", CODEX_CHECKED_VERSION)).toBe(false);
    expect(isNewerCodexVersion("0.170", CODEX_CHECKED_VERSION)).toBe(false);
    expect(isNewerCodexVersion("0.170.0-alpha.1", CODEX_CHECKED_VERSION)).toBe(true);
  });

  it("keeps the newest readable version seen", () => {
    let newest: string | null = null;
    for (const v of ["nightly", "0.153.4", "0.169.1", "0.144.5", "garbage"]) {
      newest = newerCodexVersion(newest, v);
    }
    expect(newest).toBe("0.169.1");
  });
});

describe("inspectRollout", () => {
  it("reads the session id, cwd and Codex version from a plain rollout's first record", async () => {
    const file = join(dir, "rollout-a.jsonl");
    await writeFile(file, `\n${meta({ cli_version: "0.169.1" })}\n{"type":"x"}\n`);
    expect(await inspectRollout(file, "plain", null)).toEqual({
      status: "ok",
      id: "s-1",
      cwd: "/work/project",
      cliVersion: "0.169.1",
    });
  });

  it("reads when the session started: the record's time, or else the one inside it", async () => {
    const file = join(dir, "rollout-a.jsonl");
    const at = async (record: unknown, inside: unknown) => {
      const payload = { id: "s-1", cwd: "/work/project", timestamp: inside };
      await writeFile(file, JSON.stringify({ type: "session_meta", timestamp: record, payload }));
      const meta = await inspectRollout(file, "plain", null);
      return meta.status === "ok" ? meta.startedAtMs : meta.status;
    };
    expect(await at("2026-05-08T01:00:00.000Z", "2026-05-08T02:00:00.000Z")).toBe(
      Date.UTC(2026, 4, 8, 1),
    );
    expect(await at(undefined, "2026-05-08T02:00:00.000Z")).toBe(Date.UTC(2026, 4, 8, 2));
    expect(await at("not a time", 7)).toBeUndefined();
  });

  it("reads a first record with no trailing newline", async () => {
    const file = join(dir, "rollout-a.jsonl");
    await writeFile(file, meta());
    expect(await inspectRollout(file, "plain", null)).toEqual({
      status: "ok",
      id: "s-1",
      cwd: "/work/project",
    });
  });

  it("is unrecognized when the first record is not a session_meta with an id and a cwd", async () => {
    const cases: Array<[string, string]> = [
      ["empty", ""],
      ["not json", "not json\n"],
      ["other record first", `{"type":"response_item"}\n${meta()}\n`],
      ["no cwd", `${JSON.stringify({ type: "session_meta", payload: { id: "s-1" } })}\n`],
    ];
    for (const [name, body] of cases) {
      const file = join(dir, `rollout-${name.replaceAll(" ", "-")}.jsonl`);
      await writeFile(file, body);
      expect(await inspectRollout(file, "plain", null), name).toEqual({ status: "unrecognized" });
    }
  });

  it("is unreadable when the file is gone", async () => {
    expect(await inspectRollout(join(dir, "rollout-gone.jsonl"), "plain", null)).toEqual({
      status: "unreadable",
    });
    expect(
      await inspectRollout(join(dir, "rollout-gone.jsonl.zst"), "compressed", FAKE_ZSTD),
    ).toEqual({ status: "unreadable" });
  });

  it("decompresses a compressed rollout only through its first record, across frames", async () => {
    const file = join(dir, "rollout-a.jsonl.zst");
    // The first record is in the second frame; a later frame is damaged, and
    // is never decompressed.
    await writeFile(
      file,
      fakeZstdCompress("\n\n", `${meta()}\n`, `{"type":"${FAKE_ZSTD_BREAK}"}\n`),
    );
    expect(await inspectRollout(file, "compressed", FAKE_ZSTD)).toEqual({
      status: "ok",
      id: "s-1",
      cwd: "/work/project",
    });
  });

  it("is unreadable for a compressed rollout with no zstd, cut short, or damaged before its first record", async () => {
    const file = join(dir, "rollout-a.jsonl.zst");
    const whole = fakeZstdCompress(`${meta()}\n`, `{"type":"x"}\n`);
    await writeFile(file, whole);
    expect(await inspectRollout(file, "compressed", null)).toEqual({ status: "unreadable" });
    // Cut inside its last frame: its first record would decompress, but the
    // file is not whole, so it is not read in part.
    await writeFile(file, whole.subarray(0, whole.length - 3));
    expect(await inspectRollout(file, "compressed", FAKE_ZSTD)).toEqual({ status: "unreadable" });
    await writeFile(file, fakeZstdCompress(`${meta({ note: FAKE_ZSTD_BREAK })}\n`));
    expect(await inspectRollout(file, "compressed", FAKE_ZSTD)).toEqual({ status: "unreadable" });
  });

  it.skipIf(REAL_ZSTD === null || zstdCompressSync === undefined)(
    "reads a rollout this Node.js compressed with zstd, and refuses one cut short",
    async () => {
      const file = join(dir, "rollout-a.jsonl.zst");
      const whole = realCompress(`${meta()}\n${"x".repeat(5000)}\n`);
      await writeFile(file, whole);
      expect(await inspectRollout(file, "compressed", REAL_ZSTD)).toMatchObject({
        status: "ok",
        id: "s-1",
      });
      await writeFile(file, whole.subarray(0, Math.floor(whole.length / 2)));
      expect(await inspectRollout(file, "compressed", REAL_ZSTD)).toEqual({ status: "unreadable" });
      await writeFile(file, "not zstd at all");
      expect(await inspectRollout(file, "compressed", REAL_ZSTD)).toEqual({ status: "unreadable" });
    },
  );
});

describe("rolloutContentSize / readRolloutBytes", () => {
  it("measures a plain rollout by its byte size, and a gone one as undefined", async () => {
    const file = join(dir, "rollout-a.jsonl");
    await writeFile(file, "12345");
    expect(await rolloutContentSize(file, "plain", null)).toBe(5);
    expect(
      await rolloutContentSize(join(dir, "rollout-gone.jsonl"), "plain", null),
    ).toBeUndefined();
  });

  it("measures and reads a compressed rollout as what all its frames decompress to", async () => {
    const file = join(dir, "rollout-a.jsonl.zst");
    const first = `${meta()}\n`;
    const rest = `${"x".repeat(100_000)}\n`;
    await writeFile(file, fakeZstdCompress(first, rest));
    const body = Buffer.from(first + rest);
    // The file on disk is not the size it decompresses to.
    expect((await stat(file)).size).not.toBe(body.length);
    expect(await rolloutContentSize(file, "compressed", FAKE_ZSTD)).toBe(body.length);
    expect((await readRolloutBytes(file, "compressed", FAKE_ZSTD)).equals(body)).toBe(true);
    expect(
      await rolloutContentSize(join(dir, "rollout-gone.jsonl.zst"), "compressed", FAKE_ZSTD),
    ).toBeUndefined();
  });

  it("refuses a compressed rollout it cannot read whole as unreadable", async () => {
    const file = join(dir, "rollout-a.jsonl.zst");
    const whole = fakeZstdCompress(`${meta()}\n`, `{"type":"x"}\n`);
    const cases: Array<[string, Buffer, typeof FAKE_ZSTD | null]> = [
      ["no zstd", whole, null],
      ["cut short", whole.subarray(0, whole.length - 3), FAKE_ZSTD],
      [
        "damaged after its first frame",
        fakeZstdCompress(`${meta()}\n`, FAKE_ZSTD_BREAK),
        FAKE_ZSTD,
      ],
      ["not frames at all", Buffer.from("anything"), FAKE_ZSTD],
    ];
    for (const [name, bytes, zstd] of cases) {
      await writeFile(file, bytes);
      await expect(rolloutContentSize(file, "compressed", zstd), name).rejects.toBeInstanceOf(
        RolloutUnreadableError,
      );
      await expect(readRolloutBytes(file, "compressed", zstd), name).rejects.toBeInstanceOf(
        RolloutUnreadableError,
      );
    }
  });

  it.skipIf(REAL_ZSTD === null || zstdCompressSync === undefined)(
    "reads every frame of a rollout this Node.js compressed in several",
    async () => {
      const file = join(dir, "rollout-a.jsonl.zst");
      const first = `${meta()}\n`;
      const rest = `${"y".repeat(2001)}\n`;
      await writeFile(file, Buffer.concat([realCompress(first), realCompress(rest)]));
      const length = Buffer.byteLength(first + rest);
      // This Node.js's zstd alone would give back the first frame only.
      expect(await rolloutContentSize(file, "compressed", REAL_ZSTD)).toBe(length);
      expect((await readRolloutBytes(file, "compressed", REAL_ZSTD)).toString()).toBe(first + rest);
    },
  );

  it("keeps the importer's message for a source log that is gone", async () => {
    await expect(readRolloutBytes(join(dir, "rollout-gone.jsonl"), "plain", null)).rejects.toThrow(
      "Source log not found",
    );
  });
});

describe("rollout counts", () => {
  it("round-trips through the import's JSON", () => {
    const counts = {
      ...emptyRolloutCounts(),
      plain: 2,
      compressed: 3,
      unreadable: 1,
      unrecognized: 1,
      outsideRoots: 2,
      belowRoots: 1,
      newerThanChecked: 1,
      newestVersion: "0.170.0",
      unreadFileChanges: 4,
      patchesWithoutFileChanges: 5,
      unreadUserInputs: 6,
    };
    expect(rolloutCountsJson(counts)).toEqual({
      plain: 2,
      compressed: 3,
      unreadable: 1,
      unrecognized: 1,
      outside_roots: 2,
      below_roots: 1,
      newer_than_checked: 1,
      newest_version: "0.170.0",
      unread_file_changes: 4,
      patches_without_file_changes: 5,
      unread_user_inputs: 6,
    });
    expect(rolloutCountsFromJson(rolloutCountsJson(counts))).toEqual(counts);
    expect(rolloutCountsFromJson(undefined)).toBeUndefined();
  });

  it("says the counts in one line, and only what needs saying beyond them", () => {
    const counts = { ...emptyRolloutCounts(), plain: 52, compressed: 2134, outsideRoots: 1980 };
    expect(describeRolloutCounts(counts)).toBe(
      "52 plain, 2,134 compressed (1,980 started outside the source roots)",
    );
    expect(describeRolloutCounts({ ...counts, belowRoots: 3 })).toBe(
      "52 plain, 2,134 compressed (1,980 started outside the source roots and 3 in a directory below one)",
    );
    expect(describeRolloutCounts({ ...counts, outsideRoots: 0, belowRoots: 3 })).toBe(
      "52 plain, 2,134 compressed (3 started in a directory below a source root)",
    );
    expect(describeRolloutCounts({ ...counts, outsideRoots: 0 })).toBe(
      "52 plain, 2,134 compressed",
    );
    expect(rolloutNotes(counts, true)).toEqual([]);
  });

  it("explains a rollout that could not be read by whether this Node.js has zstd", () => {
    const counts = { ...emptyRolloutCounts(), compressed: 3, unreadable: 3 };
    expect(rolloutNotes(counts, false)).toEqual([
      "3 rollout(s) could not be read: this Node.js has no zstd to decompress them (Node.js 22.15 or later does)",
    ]);
    expect(rolloutNotes(counts, true)).toEqual(["3 rollout(s) could not be read"]);
    // A plain rollout that failed to read is not put down to zstd.
    expect(rolloutNotes({ ...counts, plain: 1, unreadable: 4 }, false)).toEqual([
      "4 rollout(s) could not be read; 3 of them are compressed, and this Node.js has no zstd to decompress them (Node.js 22.15 or later does)",
    ]);
    expect(rolloutNotes({ ...emptyRolloutCounts(), plain: 1, unreadable: 1 }, false)).toEqual([
      "1 rollout(s) could not be read",
    ]);
  });

  it("says when rollouts did not read as rollouts, and when a newer Codex wrote them", () => {
    const notes = rolloutNotes(
      {
        ...emptyRolloutCounts(),
        unrecognized: 2,
        newerThanChecked: 4,
        newestVersion: "0.171.0",
      },
      true,
    );
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain("2 rollout(s) do not open with a session_meta record");
    expect(notes[1]).toContain(
      `4 rollout(s) in the source roots were recorded by a Codex newer than ${CODEX_CHECKED_VERSION} (newest 0.171.0)`,
    );
  });
});

describe("rollout counts: what an import read but could not record", () => {
  it("says file changes it left out, patches with no FileChange record, and questions it did not read", () => {
    const notes = rolloutNotes(
      {
        ...emptyRolloutCounts(),
        plain: 3,
        unreadFileChanges: 2,
        patchesWithoutFileChanges: 1,
        unreadUserInputs: 4,
      },
      true,
    );
    expect(notes).toEqual([
      "2 file change(s) in a FileChange record were not recorded: the record is not completed, or a change is in a shape basou was not checked against; the rollout format may have changed",
      "1 rollout(s) call apply_patch but hold no FileChange record, so the files those patches changed are not recorded; an older Codex, or Codex run from another tool, may write none, and a patch that failed leaves none",
      "4 request_user_input call(s) were not read, or only in part, being in a shape basou was not checked against, so no decision was recorded from what they did not read; the rollout format may have changed",
    ]);
    expect(rolloutNotes({ ...emptyRolloutCounts(), plain: 3 }, true)).toEqual([]);
  });
});

describe("CodexRootMatcher", () => {
  /** A resolver over a fixed table; a path not in it does not resolve. */
  function table(entries: Record<string, string>): (path: string) => Promise<string> {
    return async (path) => {
      const real = entries[path];
      if (real === undefined) throw new Error("ENOENT");
      return real;
    };
  }

  it("takes a cwd that is a root by its own spelling, even when nothing resolves", async () => {
    const matcher = new CodexRootMatcher(["/gone/project"], table({}));
    expect(await matcher.place("/gone/project")).toEqual({ kind: "root" });
    expect(await matcher.place("/gone/project/sub")).toEqual({
      kind: "below",
      root: "/gone/project",
    });
    expect(await matcher.place("/gone/projectx")).toEqual({ kind: "outside" });
    expect(await matcher.place("/elsewhere")).toEqual({ kind: "outside" });
  });

  it("takes a cwd spelled another way when both resolve to the root's folder", async () => {
    const matcher = new CodexRootMatcher(
      ["/private/tmp/work"],
      table({
        "/private/tmp/work": "/private/tmp/work",
        "/tmp/work": "/private/tmp/work",
        "/tmp/work/sub": "/private/tmp/work/sub",
        "/tmp/other": "/private/tmp/other",
      }),
    );
    expect(await matcher.place("/tmp/work")).toEqual({ kind: "root" });
    expect(await matcher.place("/tmp/work/sub")).toEqual({
      kind: "below",
      root: "/private/tmp/work",
    });
    expect(await matcher.place("/tmp/other")).toEqual({ kind: "outside" });
    // A cwd that no longer resolves is matched by its spelling alone.
    expect(await matcher.place("/tmp/gone")).toEqual({ kind: "outside" });
  });

  it("takes the folder a root declared through a link resolves to", async () => {
    const matcher = new CodexRootMatcher(
      ["/home/me/link"],
      table({ "/home/me/link": "/data/project", "/data/project": "/data/project" }),
    );
    expect(await matcher.place("/data/project")).toEqual({ kind: "root" });
  });

  it("does not resolve a relative cwd, which names no folder on its own", async () => {
    const asked: string[] = [];
    const matcher = new CodexRootMatcher(["/r"], async (path) => {
      asked.push(path);
      // Were it asked, every path would resolve into the root.
      return "/r";
    });
    expect(await matcher.place(".")).toEqual({ kind: "outside" });
    expect(await matcher.place("sub")).toEqual({ kind: "outside" });
    expect(asked).toEqual(["/r"]);
    // Through the file system too: this process's own directory is not where
    // a relative cwd was relative to.
    const here = new CodexRootMatcher([process.cwd()]);
    expect(await here.place(".")).toEqual({ kind: "outside" });
  });

  it("resolves each path once", async () => {
    const asked: string[] = [];
    const matcher = new CodexRootMatcher(["/r"], async (path) => {
      asked.push(path);
      return path;
    });
    await matcher.place("/a");
    await matcher.place("/a");
    await matcher.place("/r/b");
    expect(asked.sort()).toEqual(["/a", "/r", "/r/b"]);
  });

  it("resolves through the file system by default", async () => {
    const real = join(dir, "real");
    const link = join(dir, "link");
    await mkdir(real);
    await symlink(real, link);
    const matcher = new CodexRootMatcher([real]);
    expect(await matcher.place(link)).toEqual({ kind: "root" });
    const fromLink = new CodexRootMatcher([link]);
    expect(await fromLink.place(real)).toEqual({ kind: "root" });
  });
});
