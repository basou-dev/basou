import { Transform } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import type { ZstdApi } from "./codex-rollouts.js";

/**
 * Test-only: a stand-in for zstd, so the tests of compressed Codex rollouts
 * run on a Node.js without zstd too. Each frame is its compressed length (4
 * bytes) and the gzip of its content, so a compressed file is not its
 * content's size, a file can hold several frames, and one cut short is not
 * whole frames. A frame whose content holds {@link FAKE_ZSTD_BREAK} fails to
 * decompress, as a damaged frame does. Never shipped: the bundle does not
 * reach it, and coverage leaves it out.
 */
export const FAKE_ZSTD_BREAK = "fake-zstd-break";

/** Compress `parts` into one file, one frame per part. */
export function fakeZstdCompress(...parts: Array<string | Buffer>): Buffer {
  return Buffer.concat(
    parts.map((part) => {
      const body = gzipSync(typeof part === "string" ? Buffer.from(part) : part);
      const length = Buffer.alloc(4);
      length.writeUInt32LE(body.length);
      return Buffer.concat([length, body]);
    }),
  );
}

function inflate(frame: Buffer): Buffer {
  const content = gunzipSync(frame.subarray(4));
  if (content.includes(FAKE_ZSTD_BREAK)) throw new Error("damaged frame");
  return content;
}

export const FAKE_ZSTD: ZstdApi = {
  frames(input) {
    if (input.length === 0) return undefined;
    const frames: Buffer[] = [];
    let at = 0;
    while (at < input.length) {
      if (at + 4 > input.length) return undefined;
      const end = at + 4 + input.readUInt32LE(at);
      if (end > input.length) return undefined;
      frames.push(input.subarray(at, end));
      at = end;
    }
    return frames;
  },
  decompressSync: inflate,
  createDecompress: () => {
    const chunks: Buffer[] = [];
    return new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk);
        callback();
      },
      flush(callback) {
        try {
          callback(null, inflate(Buffer.concat(chunks)));
        } catch (error: unknown) {
          callback(error as Error);
        }
      },
    });
  },
};
