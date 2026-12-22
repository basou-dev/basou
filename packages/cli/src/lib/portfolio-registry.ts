import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileDurable } from "./durable-write.js";

/** Codes a write gets where the process may not write: a sandbox, a read-only mount. */
const NOT_PERMITTED = new Set(["EPERM", "EACCES", "EROFS"]);

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/**
 * The registry file's text, or `null` when there is none. Refuses a symlink
 * (basou does not write through one, so it does not start a rewrite from one
 * either) and anything other than a regular file.
 */
async function readRegistryText(configPath: string): Promise<string | null> {
  try {
    const st = await lstat(configPath);
    if (st.isSymbolicLink()) {
      throw new Error(
        "~/.basou/portfolio.yaml is a symlink, and basou does not write through one. Edit the file it points to instead.",
      );
    }
    if (!st.isFile()) throw new Error("~/.basou/portfolio.yaml is not a regular file.");
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
  try {
    return await readFile(configPath, "utf8");
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") return null;
    throw new Error("~/.basou/portfolio.yaml could not be read.", { cause: error });
  }
}

/**
 * Rewrite the operator's workspace registry (`~/.basou/portfolio.yaml`) from
 * `build`, which receives the current text (`null` when there is no file) and
 * returns the new text, or `null` to remove the file. The write is durable and
 * atomic (one rename), and it is abandoned when the file changed between the
 * read and the write, so a concurrent edit is not overwritten. A write the
 * process is not permitted to make (a sandbox, a read-only mount) is reported
 * as such and nothing else: who may write the operator's home directory is not
 * basou's to change.
 */
export async function rewriteRegistry(
  configPath: string,
  build: (current: string | null) => string | null,
): Promise<"written" | "removed"> {
  const current = await readRegistryText(configPath);
  const next = build(current);
  if ((await readRegistryText(configPath)) !== current) {
    throw new Error(
      "~/.basou/portfolio.yaml changed while basou was editing it; nothing was written. Re-run the command.",
    );
  }
  try {
    if (next === null) {
      await unlink(configPath);
      return "removed";
    }
    await mkdir(dirname(configPath), { recursive: true });
    await writeFileDurable(configPath, next);
    return "written";
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code !== undefined && NOT_PERMITTED.has(code)) {
      throw new Error(
        "Cannot write ~/.basou/portfolio.yaml from here (not permitted); the operator runs this command in their own terminal.",
        { cause: error },
      );
    }
    throw new Error("~/.basou/portfolio.yaml could not be written.", { cause: error });
  }
}
