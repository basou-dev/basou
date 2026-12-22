import { lstat, readdir, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { basouPaths, defaultPortfolioConfigPath, safeSimpleGit } from "@basou/core";
import {
  isInside,
  type RegisteredWorkspace,
  readRegisteredWorkspaces,
  realpathOrNull,
  type UnsettledReason,
} from "./registered-workspaces.js";
import { resolveWorkspaceRoot } from "./repo-root.js";

/**
 * What a directory is to basou, for the readers that have to tell apart the
 * ways a session opened there can fall outside basou:
 *
 * - `registered`: it resolves (as a command resolves it) to a workspace
 *   registered in `~/.basou/portfolio.yaml`.
 * - `unregistered`: it resolves to a directory with a `.basou` that is not
 *   registered (and is neither of the next two).
 * - `worktree`: it resolves to a linked git worktree with a `.basou`.
 * - `monitored`: it resolves to a directory with a `.basou` that a registered
 *   workspace declares as one of its source roots.
 * - `declared-unsettled`: outside git and not a view, declared as a source root
 *   by a registered workspace, but not settled on one (see
 *   {@link settleDeclaredFolder}).
 * - `parent`: outside git and not a view, declared by none, neither the home
 *   directory nor a folder above it, and directly holding a git repository
 *   with a `.basou`.
 * - `placeholder`: it does not exist, is the filesystem root, or is inside the
 *   OS temporary directory without resolving to a registered workspace.
 * - `none`: anything else.
 *
 * Only the registry and the workspaces it names are read, with git and the
 * presence of `.basou` directories: a `.basou` no registry entry names is
 * stat-ed, never read.
 */
export type FolderShape =
  | { kind: "registered"; root: string }
  | { kind: "unregistered"; root: string }
  | { kind: "worktree"; root: string }
  | { kind: "monitored"; root: string }
  | { kind: "declared-unsettled"; reason: UnsettledReason }
  | { kind: "parent" }
  | { kind: "placeholder" }
  | { kind: "none" };

export type FolderShapeResult = {
  shape: FolderShape;
  /**
   * The registry's state. `unread` only for a placeholder found before it was
   * needed (a directory that does not exist, or the filesystem root).
   */
  registry: "absent" | "unreadable" | "readable" | "unread";
};

export type FolderShapeOptions = {
  /** Defaults to {@link defaultPortfolioConfigPath}. */
  portfolioConfigPath?: string;
  /** Defaults to `os.homedir()`. */
  homeDir?: string;
  /** Defaults to `os.tmpdir()`. */
  tempDir?: string;
};

/**
 * Classify `cwd` into one {@link FolderShape}. The resolution is the one every
 * command uses ({@link resolveWorkspaceRoot}), run quietly, so a directory
 * classified `registered` is one the commands resolve to the same root. Never
 * throws: a git failure, an ambiguous view or member, and anything unreadable
 * classify as `none`.
 */
export async function classifyFolder(
  cwd: string,
  opts: FolderShapeOptions = {},
): Promise<FolderShapeResult> {
  const folder = await realpathOrNull(cwd);
  if (folder === null || parse(folder).root === folder) {
    return { shape: { kind: "placeholder" }, registry: "unread" };
  }
  const configPath = opts.portfolioConfigPath ?? defaultPortfolioConfigPath();
  const read = await readRegisteredWorkspaces(configPath);
  const workspaces = read.state === "readable" ? read.workspaces : [];
  const home = await canonical(opts.homeDir ?? homedir());

  let shape = await shapeOf(cwd, folder, workspaces, home, {
    portfolioConfigPath: configPath,
    homeDir: home,
  }).catch((): FolderShape => ({ kind: "none" }));
  if (shape.kind !== "registered" && isInside(folder, await canonical(opts.tempDir ?? tmpdir()))) {
    shape = { kind: "placeholder" };
  }
  return { shape, registry: read.state };
}

async function shapeOf(
  cwd: string,
  folder: string,
  workspaces: ReadonlyArray<RegisteredWorkspace>,
  home: string,
  resolveOpts: { portfolioConfigPath: string; homeDir: string },
): Promise<FolderShape> {
  const resolution = await resolveWorkspaceRoot(cwd, { ...resolveOpts, quiet: true });
  if (resolution.kind === "declared_unsettled") {
    return { kind: "declared-unsettled", reason: resolution.verdict.reason };
  }
  if (resolution.kind === "not_git") {
    return (await isParentOfWorkspace(folder, home)) ? { kind: "parent" } : { kind: "none" };
  }
  const root = resolution.root;
  if (!(await isDirectory(basouPaths(root).root))) return { kind: "none" };
  const rootReal = await canonical(root);
  if (workspaces.some((ws) => ws.root === rootReal)) return { kind: "registered", root };
  if (await isLinkedWorktree(root)) return { kind: "worktree", root };
  const monitored = workspaces.some(
    (ws) => ws.root !== rootReal && (ws.sourceRoots ?? []).includes(rootReal),
  );
  if (monitored) return { kind: "monitored", root };
  return { kind: "unregistered", root };
}

/**
 * Whether a folder outside git directly holds a git repository with a `.basou`
 * directory. The home directory and the folders above it never count: a
 * declaration there would not settle, so there is nothing to suggest.
 */
async function isParentOfWorkspace(folder: string, home: string): Promise<boolean> {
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
async function isLinkedWorktree(root: string): Promise<boolean> {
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

async function canonical(p: string): Promise<string> {
  return (await realpathOrNull(p)) ?? resolve(p);
}

async function isDirectory(p: string): Promise<boolean> {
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
