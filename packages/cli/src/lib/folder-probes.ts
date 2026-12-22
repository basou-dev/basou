import { lstat, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { safeSimpleGit } from "@basou/core";
import { isInside, realpathOrNull } from "./registered-workspaces.js";

/**
 * Whether a folder outside git directly holds a git repository with a `.basou`
 * directory. The home directory and the folders above it never count: a
 * declaration there would not settle, so there is nothing to suggest. Both
 * arguments are canonical (realpath) paths. Only the presence of `.git` and of
 * a `.basou` directory is looked at; nothing inside them is read.
 */
export async function isParentOfWorkspace(folder: string, home: string): Promise<boolean> {
  if (folder === home || isInside(home, folder)) return false;
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => null);
  if (entries === null) return false;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const child = join(folder, entry.name);
    if ((await exists(join(child, ".git"))) && (await isDirectory(join(child, ".basou")))) {
      return true;
    }
  }
  return false;
}

/**
 * Whether `root` is a linked worktree: its git dir differs from the common git
 * dir that the main checkout and every linked worktree share. Anything git
 * cannot answer counts as not linked.
 */
export async function isLinkedWorktree(root: string): Promise<boolean> {
  try {
    const stdout = await safeSimpleGit(root).revparse(["--git-dir", "--git-common-dir"]);
    const [gitDir, commonDir] = stdout.split("\n").map((line) => line.trim());
    if (gitDir === undefined || commonDir === undefined || gitDir === "" || commonDir === "") {
      return false;
    }
    return (await canonical(resolve(root, gitDir))) !== (await canonical(resolve(root, commonDir)));
  } catch {
    return false;
  }
}

/** The realpath of `p`, or its plain resolution when it cannot be resolved. */
export async function canonical(p: string): Promise<string> {
  return (await realpathOrNull(p)) ?? resolve(p);
}

/** Whether `p` is a directory, following a symlink. */
export async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}
