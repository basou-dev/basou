import { isAbsolute } from "node:path";
import { resolveRepositoryRoot } from "@basou/core";
import { classifyFolder, type FolderShapeOptions } from "./folder-shape.js";

/**
 * Judges whether a session no registered workspace imports was started near a
 * basou workspace: close enough that not being imported is likely an omission,
 * rather than a scratch directory or a project that has nothing to do with
 * basou. One judge answers for one listing or count, and looks at each
 * directory once.
 */
export class NearWorkspaceJudge {
  private readonly known = new Map<string, Promise<boolean>>();

  constructor(private readonly opts: FolderShapeOptions = {}) {}

  /**
   * Whether `cwd` is near a workspace: {@link classifyFolder} finds it
   * `unregistered`, `worktree`, `monitored`, `declared-unsettled` or `parent`;
   * or it is outside git and inside a source root a registered workspace
   * declares (`insideRoot`: the caller placed it against those roots). The
   * second holds for a workspace view too: it resolves to a registered
   * workspace, yet a session started in it is imported only when the view is a
   * source root itself.
   *
   * What stays out is a directory that no longer exists, one in the OS
   * temporary directory, a git repository without a `.basou` or of a registered
   * workspace, and a view no source root holds. A relative cwd names no
   * directory without the one it was relative to, so it is never near. Never
   * throws.
   */
  isNear(cwd: string, insideRoot: boolean): Promise<boolean> {
    const key = JSON.stringify([cwd, insideRoot]);
    let found = this.known.get(key);
    if (found === undefined) {
      found = this.judge(cwd, insideRoot);
      this.known.set(key, found);
    }
    return found;
  }

  private async judge(cwd: string, insideRoot: boolean): Promise<boolean> {
    if (!isAbsolute(cwd)) return false;
    const { shape } = await classifyFolder(cwd, this.opts);
    switch (shape.kind) {
      case "unregistered":
      case "worktree":
      case "monitored":
      case "declared-unsettled":
      case "parent":
        return true;
      case "registered":
      case "none":
        return insideRoot && (await isOutsideGit(cwd));
      default:
        return false;
    }
  }
}

/** Whether git finds no repository at `cwd`. Any other failure is not an answer. */
async function isOutsideGit(cwd: string): Promise<boolean> {
  try {
    await resolveRepositoryRoot(cwd);
    return false;
  } catch (error: unknown) {
    return error instanceof Error && error.message === "Not a git repository";
  }
}
