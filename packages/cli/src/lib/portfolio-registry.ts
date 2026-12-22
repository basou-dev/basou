import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { acquireLockFile, findErrorCode, type LockHandle } from "@basou/core";
import { writeFileDurable } from "./durable-write.js";

/** Codes a write gets where the process may not write: a sandbox, a read-only mount. */
const NOT_PERMITTED = ["EPERM", "EACCES", "EROFS"] as const;

const CHANGED =
  "~/.basou/portfolio.yaml changed while basou was editing it; nothing was written. Re-run the command.";

/** The error for a write, or the lock before it, that failed. */
function writeFailure(error: unknown): Error {
  return new Error(
    NOT_PERMITTED.some((code) => findErrorCode(error, code))
      ? "Cannot write ~/.basou/portfolio.yaml from here (not permitted); the operator runs this command in their own terminal."
      : "~/.basou/portfolio.yaml could not be written.",
    { cause: error },
  );
}

/**
 * The registry file's text for a command to judge its change against, or
 * `null` when there is none or it cannot be read (the command then learns why
 * from the registry's reader). Taken before anything else is read, and handed
 * to {@link rewriteRegistry}, which writes only if the file still holds it.
 */
export async function registryTextNow(configPath: string): Promise<string | null> {
  return await readFile(configPath, "utf8").catch(() => null);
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
    if (findErrorCode(error, "ENOENT")) return null;
    throw error;
  }
  try {
    return await readFile(configPath, "utf8");
  } catch (error: unknown) {
    if (findErrorCode(error, "ENOENT")) return null;
    throw new Error("~/.basou/portfolio.yaml could not be read.", { cause: error });
  }
}

/**
 * Take the lock that keeps two basou commands from rewriting the registry at
 * once: a file beside it, there only while one of them writes. Without it both
 * could read the same text, and the later rename would drop the other's entry
 * after both had reported success. A command that finds it held is refused
 * rather than made to wait. A lock left by a command that died is taken over
 * by the next one, by the rule every basou lock follows ({@link acquireLockFile}):
 * its process is gone, or it is more than an hour old.
 */
async function lockRegistry(configPath: string): Promise<LockHandle> {
  try {
    // Made first: two commands that both find it missing would otherwise
    // race inside the lock's own retry.
    await mkdir(dirname(configPath), { recursive: true });
    return await acquireLockFile(`${configPath}.lock`);
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "Lock is held by another process") {
      throw new Error(
        "Another basou command is changing ~/.basou/portfolio.yaml; nothing was written. Re-run the command.",
        { cause: error },
      );
    }
    throw writeFailure(error);
  }
}

/**
 * Rewrite the operator's workspace registry (`~/.basou/portfolio.yaml`) from
 * `build`, which receives `seen` and returns the new text, or `null` to remove
 * the file.
 *
 * `seen` is the text the caller judged its change against, `null` when there
 * was no file ({@link registryTextNow}). The write is made under a lock
 * ({@link lockRegistry}), is durable and atomic (one rename), and is abandoned
 * when the file does not hold `seen` right before it (another command wrote
 * first, or an editor, which takes no lock), so a concurrent edit is not
 * overwritten and nothing is registered against a list the caller did not
 * check. A write the process is
 * not permitted to make (a sandbox, a read-only mount) is reported as such and
 * nothing else: who may write the operator's home directory is not basou's to
 * change.
 */
export async function rewriteRegistry(
  configPath: string,
  seen: string | null,
  build: (current: string | null) => string | null,
): Promise<"written" | "removed"> {
  // A registry basou does not write through is refused before the lock.
  await readRegistryText(configPath);
  const lock = await lockRegistry(configPath);
  try {
    const next = build(seen);
    if ((await readRegistryText(configPath)) !== seen) throw new Error(CHANGED);
    try {
      if (next === null) {
        await unlink(configPath);
        return "removed";
      }
      await writeFileDurable(configPath, next);
      return "written";
    } catch (error: unknown) {
      throw writeFailure(error);
    }
  } finally {
    await lock.release();
  }
}
