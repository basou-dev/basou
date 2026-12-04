import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, rm, stat, utimes } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { SimpleGit } from "simple-git";
import { findErrorCode } from "../storage/status.js";
import { isGitNotFound, safeSimpleGit } from "./snapshot.js";

/**
 * Status classification used by the `file_changed` event schema. Limited to
 * four classes to keep the event payload shape narrow. A typechange (the path
 * changed its object type -- a regular file, a symlink, a submodule -- such as a
 * file replaced by a symlink) is reported as `modified`: the path exists on
 * both sides and what it holds changed. A copy is reported as `added` at its
 * new path: that path is new, which is what `added` says. Unmerged and unknown
 * entries are dropped.
 */
export type FileChangeStatus = "added" | "modified" | "deleted" | "renamed";

/**
 * Single file-level change observed between two refs. `old_path` is set
 * only for `renamed` entries (the previous path of the file).
 */
export type FileChange = {
  path: string;
  old_path?: string;
  status: FileChangeStatus;
};

/**
 * Result of {@link getDiff}. The `changed_files` array is in git's natural
 * `--name-status` order; callers requiring deterministic ordering should
 * sort by `path` themselves.
 */
export type DiffResult = {
  changed_files: FileChange[];
};

/**
 * Compute the file-level diff between two git refs.
 *
 * Returns a list of changed file paths classified by status (added /
 * modified / deleted / renamed). Diff content is intentionally NOT
 * returned — `file_changed` events record paths only, and raw diff bodies
 * are excluded so the trace cannot inadvertently leak source code that may
 * be sensitive. Use `git show <ref>` to obtain the underlying diff.
 *
 * Pathless contract: every thrown message is a fixed string from the set
 * {`Not a git repository`, `Git executable not found in PATH. Install git
 * first.`, `Invalid ref`, `Failed to compute git diff`}; native errors are
 * preserved on `Error.cause`.
 *
 * Special cases:
 * - `baseRef === headRef` short-circuits to an empty result
 * - a typechange is reported as `modified`
 * - a copy is reported as `added` at its new path
 * - unmerged / unknown status codes are skipped
 *
 * @param repoRoot absolute path to the git repository root
 * @param baseRef base ref (e.g. session-start HEAD sha)
 * @param headRef head ref (e.g. session-end HEAD sha)
 */
export async function getDiff(
  repoRoot: string,
  baseRef: string,
  headRef: string,
): Promise<DiffResult> {
  let git: SimpleGit;
  try {
    git = safeSimpleGit(repoRoot);
  } catch (error: unknown) {
    if (isGitNotFound(error)) {
      throw new Error("Git executable not found in PATH. Install git first.", { cause: error });
    }
    throw new Error("Not a git repository", { cause: error });
  }

  if (baseRef === headRef) return { changed_files: [] };

  let raw: string;
  try {
    raw = await git.raw(["diff", "--name-status", "-z", `${baseRef}..${headRef}`]);
  } catch (error: unknown) {
    throw translateDiffError(error);
  }

  return { changed_files: parseDiffNameStatus(raw) };
}

/**
 * Files that differ between `baseRef` and the WORKING TREE — committed and
 * uncommitted alike, in one question to git.
 *
 * This is the net change a session produced, which is not the same as the
 * union of "what it committed" and "what it left dirty": a file created and
 * then committed, then modified again, is one `added` entry relative to the
 * base, not an `added` plus a `modified`. Asking git for the net directly is
 * what keeps the two halves from having to be reconciled by hand.
 *
 * Untracked files are NOT included — `git diff` never reports them — so a
 * caller that wants them unions this with {@link getWorkingTreeChanges}.
 *
 * Pathless contract and error vocabulary are identical to {@link getDiff}.
 *
 * Comparing with the working tree, `git diff` refreshes the stat data of the
 * index it reads and writes it back, `GIT_OPTIONAL_LOCKS=0` or not, so a file
 * whose content is unchanged is not reported as modified. Given
 * `indexScratchDir`, the diff reads a copy of the index made there and removed
 * afterwards, with `core.splitIndex` off so the copy is written whole: the
 * answer is the same and the repository's own index is not written. A copy
 * that cannot be made fails the call as `Failed to compute git diff`.
 *
 * @param repoRoot absolute path to the git repository root
 * @param baseRef the ref the session started from (e.g. its session-start HEAD)
 * @param options.detectRenames `false` reports a rename as a deletion of the old
 *   name and an addition of the new one, `true` pairs them into one `renamed`
 *   entry; left out, the repository's `diff.renames` decides
 * @param options.indexScratchDir a directory to copy the index into; left out,
 *   the diff reads (and may write) the repository's own index
 */
export async function getChangesSince(
  repoRoot: string,
  baseRef: string,
  options: { detectRenames?: boolean; indexScratchDir?: string } = {},
): Promise<FileChange[]> {
  let git: SimpleGit;
  try {
    git = safeSimpleGit(repoRoot);
  } catch (error: unknown) {
    if (isGitNotFound(error)) {
      throw new Error("Git executable not found in PATH. Install git first.", { cause: error });
    }
    throw new Error("Not a git repository", { cause: error });
  }

  // `-z` for the reason given on the parser: the caller compares these paths
  // with the ones it read from the working tree, and a quoted spelling here
  // would name the same file twice and defeat the subtraction of what was
  // already dirty.
  const renames =
    options.detectRenames === undefined
      ? []
      : [options.detectRenames ? "--find-renames" : "--no-renames"];
  const args = ["diff", "--name-status", "-z", ...renames, baseRef];

  const scratchDir = options.indexScratchDir;
  if (scratchDir === undefined) {
    let raw: string;
    try {
      raw = await git.raw(args);
    } catch (error: unknown) {
      throw translateDiffError(error);
    }
    return parseDiffNameStatus(raw);
  }
  const raw = await withIndexCopy(git, repoRoot, scratchDir, (onCopy) =>
    onCopy.raw(["-c", "core.splitIndex=false", ...args]),
  );
  return parseDiffNameStatus(raw);
}

/**
 * Run `task` with a git that reads a copy of `repoRoot`'s index, made in
 * `scratchDir` and removed afterwards (with the `.lock` git takes beside it
 * while writing it), whatever `task` does. A repository with no index yet
 * gets none copied: git reads the copy's path as an empty index, as it would
 * the missing original, and anything it writes lands there. Failures map onto
 * this module's fixed error vocabulary.
 *
 * The copy keeps the index's modification time. Git trusts an entry whose
 * stat data matches the file unless the entry is as new as the index file
 * itself ("racily clean"), and then reads the file's content instead; a copy
 * stamped with the time it was made would make no entry racy, so a file
 * rewritten at the same length in the same second the index was written would
 * go unseen. The time is read before the copy is made, so an index replaced
 * in between makes the copy look older than it is, never newer: git then
 * reads more entries' content, and skips none.
 */
async function withIndexCopy(
  git: SimpleGit,
  repoRoot: string,
  scratchDir: string,
  task: (onCopy: SimpleGit) => Promise<string>,
): Promise<string> {
  let indexPath: string;
  try {
    // Relative to the directory git runs in; a linked worktree has its own.
    indexPath = resolve(repoRoot, (await git.raw(["rev-parse", "--git-path", "index"])).trim());
  } catch (error: unknown) {
    throw translateDiffError(error);
  }
  // Absolute: git reads a relative GIT_INDEX_FILE from where it runs.
  const dir = resolve(scratchDir);
  const copy = join(dir, `${INDEX_COPY_PREFIX}${process.pid}-${randomUUID()}`);
  await removeStaleIndexCopies(dir);
  try {
    try {
      await mkdir(dir, { recursive: true });
      const { atime, mtime } = await stat(indexPath);
      await copyFile(indexPath, copy);
      await utimes(copy, atime, mtime);
    } catch (error: unknown) {
      if (!findErrorCode(error, "ENOENT") || !(await isMissing(indexPath))) {
        throw new Error("Failed to compute git diff", { cause: error });
      }
    }
    try {
      return await task(safeSimpleGit(repoRoot, { indexFile: copy }));
    } catch (error: unknown) {
      throw translateDiffError(error);
    }
  } finally {
    await rm(copy, { force: true }).catch(() => undefined);
    await rm(`${copy}.lock`, { force: true }).catch(() => undefined);
  }
}

/** What an index copy's name starts with; the pid of the process that made it follows. */
const INDEX_COPY_PREFIX = "git-index-";
/** An index copy's name, or that of the lock git takes beside it; group 1 is the pid. */
const INDEX_COPY_NAME = /^git-index-(\d+)-[0-9a-f-]{36}(?:\.lock)?$/;

/**
 * Remove the index copies in `dir` that a process which is gone left behind:
 * one stopped while its diff ran (a hook that timed out, a killed process)
 * never reached the step that removes its copy. A copy is left alone while
 * the process named in it runs (this one included), or when whether it runs
 * cannot be told (it belongs to someone else). Best effort: a
 * copy that cannot be removed, or a directory that cannot be read, never
 * fails the diff.
 */
async function removeStaleIndexCopies(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = Number(INDEX_COPY_NAME.exec(name)?.[1]);
    if (!Number.isSafeInteger(pid) || isRunning(pid)) continue;
    await rm(join(dir, name), { force: true }).catch(() => undefined);
  }
}

/** Whether a process with this pid runs, as far as this process can tell. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    // EPERM: it runs, as another user's process.
    return !findErrorCode(error, "ESRCH");
  }
}

/** Whether nothing is at `path` (any other answer, an error included, is no). */
async function isMissing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error: unknown) {
    return findErrorCode(error, "ENOENT");
  }
}

/**
 * Map a simple-git failure onto this module's fixed error vocabulary. Shared
 * by {@link getDiff} and {@link getChangesSince} so the two cannot drift into
 * reporting the same git failure differently.
 */
function translateDiffError(error: unknown): Error {
  if (isGitNotFound(error)) {
    return new Error("Git executable not found in PATH. Install git first.", { cause: error });
  }
  const message = error instanceof Error ? error.message : "";
  if (/not a git repository/i.test(message)) {
    return new Error("Not a git repository", { cause: error });
  }
  // Git words the same failure differently depending on how the ref was
  // spelled: a NAME that does not resolve is an "unknown revision" / "ambiguous
  // argument", while a SHA that no longer exists (the base commit of a session
  // whose branch was rebased or gc'd) is a "bad object", and the two-dot form
  // is an "Invalid revision range". All four are one thing to a caller — the
  // ref it asked about is not there.
  if (
    message.includes("bad revision") ||
    message.includes("unknown revision") ||
    message.includes("ambiguous argument") ||
    message.includes("bad object") ||
    message.includes("Invalid revision range")
  ) {
    return new Error("Invalid ref", { cause: error });
  }
  return new Error("Failed to compute git diff", { cause: error });
}

/**
 * Parse `git diff --name-status -z`: NUL-separated fields, a status, then one
 * path — or two, old then new, for a rename or copy.
 *
 * `-z` is what makes the paths TRUE. Without it git renders any path it
 * considers unusual as a double-quoted, backslash-escaped string: every
 * non-ASCII byte as an octal escape (`"\346\227\245.md"`), and `"`, `\`, tab
 * and newline always, whatever `core.quotePath` says. That string names no
 * file on disk, and it was written into `file_changed` events and
 * `related_files` as if it did. With `-z` git quotes nothing, and a path may
 * even contain a tab or a newline without breaking the record apart.
 */
function parseDiffNameStatus(raw: string): FileChange[] {
  const fields = raw.split("\0");
  const changes: FileChange[] = [];
  let i = 0;
  while (i < fields.length) {
    const code = fields[i] ?? "";
    // Rename and copy carry two paths; every other status carries one. The
    // field count is decided by the status letter BEFORE deciding whether the
    // entry is kept, so a skipped entry never shifts the fields that follow.
    const twoPaths = code.startsWith("R") || code.startsWith("C");
    const first = fields[i + 1];
    const second = twoPaths ? fields[i + 2] : undefined;
    i += twoPaths ? 3 : 2;
    // The field after the final NUL is empty and has no path after it, so it
    // ends here -- as would any entry git emitted without one.
    if (first === undefined || first.length === 0) continue;

    if (code.startsWith("R")) {
      if (second === undefined || second.length === 0) continue;
      changes.push({ path: second, status: "renamed", old_path: first });
    } else if (code.startsWith("C")) {
      // A copy (git reports one only when `diff.renames` is `copy` or
      // `copies`) adds its new path. The path it was copied from is reported
      // on a line of its own: one that changed in place there, one that was
      // moved as the `old_path` of the rename. Skipping it left a file the
      // diff created out of every record.
      if (second === undefined || second.length === 0) continue;
      changes.push({ path: second, status: "added" });
    } else if (code === "A") {
      changes.push({ path: first, status: "added" });
    } else if (code === "M" || code === "T") {
      // A typechange (a regular file, a symlink or a submodule turned into
      // another of the three) is a change to a path that exists on both sides,
      // which is what `modified` says. Skipping it left the path out of every
      // diff: an imported session's observed files lost it whether or not it
      // was committed, and `basou run`'s `file_changed` events lost it when it
      // was committed during the run.
      changes.push({ path: first, status: "modified" });
    } else if (code === "D") {
      changes.push({ path: first, status: "deleted" });
    }
    // U / X (unmerged / unknown) are skipped: the file_changed status enum
    // does not cover them.
  }
  return changes;
}
