import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { type SimpleGit, simpleGit } from "simple-git";
import type { GitSnapshotEvent } from "../schemas/event.schema.js";
import { findErrorCode } from "../storage/status.js";

/**
 * The variables simple-git guards besides every `GIT_*` one: it keeps them out
 * of the git it runs unless allowed, and refuses a task whose explicit
 * environment names one. Lower case, as simple-git compares them.
 */
const GUARDED_NON_GIT_ENV = new Set(["editor", "visual", "pager", "prefix", "ssh_askpass"]);

function isGuardedEnvKey(key: string): boolean {
  const k = key.toLowerCase().trim();
  return k.startsWith("git_") || GUARDED_NON_GIT_ENV.has(k);
}

/**
 * Build a {@link SimpleGit} instance bound to `repoRoot`. Production callers
 * use this single helper so any future tightening (additional safety opts,
 * environment scrubbing, ...) lands in one place.
 *
 * The git it runs gets the caller's environment without any variable whose
 * name starts with `GIT_`, in any case, or `EDITOR`, `VISUAL`, `PAGER`,
 * `PREFIX`, `SSH_ASKPASS` -- the set simple-git guards -- so the git these
 * callers run sees none of them. It gets `GIT_OPTIONAL_LOCKS=0` instead, so
 * a `git status` does not write the repository's index to refresh it: basou
 * reads the repository and must not take the lock a `git commit` running at
 * the same time needs. simple-git also sets
 * `GIT_TEST_DISALLOW_ABBREVIATED_OPTIONS=true` there, which the programs git
 * starts inherit.
 *
 * `indexFile` points the git at another index (`GIT_INDEX_FILE`): a porcelain
 * `git diff` against the working tree writes the index it reads even with
 * `GIT_OPTIONAL_LOCKS=0`, so a caller that runs one gives it a copy (see
 * `getChangesSince`).
 *
 * Test fixtures that need isolated `GIT_CONFIG_*` paths build their own
 * SimpleGit locally, with `allowEnvironment` and
 * `unsafe.allowUnsafeConfigPaths`, and intentionally bypass this helper.
 */
export function safeSimpleGit(repoRoot: string, options: { indexFile?: string } = {}): SimpleGit {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !isGuardedEnvKey(key)) env[key] = value;
  }
  env.GIT_OPTIONAL_LOCKS = "0";
  const allowEnvironment = ["GIT_OPTIONAL_LOCKS"];
  if (options.indexFile !== undefined) {
    env.GIT_INDEX_FILE = options.indexFile;
    allowEnvironment.push("GIT_INDEX_FILE");
  }
  return simpleGit({ baseDir: repoRoot, allowEnvironment }).env(env);
}

/**
 * Detect "git executable not found" across error wrappers used by simple-git.
 * simple-git surfaces spawn errors as `GitError` instances which discard the
 * original errno `code` property — only the underlying `"spawn git ENOENT"`
 * text survives in the message string. We therefore check both the errno
 * `code` (via {@link findErrorCode}) and the message chain.
 */
export function isGitNotFound(error: unknown): boolean {
  if (findErrorCode(error, "ENOENT")) return true;
  let cur: unknown = error;
  for (let i = 0; i < 4 && cur instanceof Error; i++) {
    if (/\bENOENT\b/.test(cur.message)) return true;
    cur = (cur as Error).cause;
  }
  return false;
}

/**
 * Detect git's canonical "not a git repository" failure across simple-git's
 * error wrappers. This is the ONLY git failure that means `cwd` is genuinely
 * outside a repo — every other non-zero exit (a corrupt repo, a permission
 * error, a missing object store) is a real fault that must NOT be laundered
 * into "Not a git repository", because that string drives the workspace-view
 * symlink fallback in {@link resolveBasouRepositoryRoot}: misclassifying a
 * broken repo as "no repo" would fire the fallback (or print a misleading
 * "run git init") instead of surfacing the actual error.
 */
export function isNotAGitRepository(error: unknown): boolean {
  let cur: unknown = error;
  for (let i = 0; i < 4 && cur instanceof Error; i++) {
    if (/not a git repository/i.test(cur.message)) return true;
    cur = (cur as Error).cause;
  }
  return false;
}

/**
 * Payload subset of `git_snapshot` event, mechanically derived from the
 * zod-inferred event type. The wrapping event-shape fields
 * (schema_version, id, session_id, occurred_at, source, type) are added by
 * the caller (session lifecycle in later steps) when constructing the
 * event, so the schema remains the single source of truth.
 *
 * `ahead` / `behind` are omitted when there is no remote or no upstream
 * tracking; the schema declares both as optional non-negative integers.
 */
export type GitSnapshot = Omit<
  GitSnapshotEvent,
  "schema_version" | "id" | "session_id" | "occurred_at" | "source" | "type"
>;

/**
 * Resolve the absolute path of the Git repository root that contains `cwd`.
 * Equivalent to `git rev-parse --show-toplevel`.
 *
 * Throws `Error("Git executable not found in PATH. Install git first.")`
 * with the spawn error attached as `cause` when git itself is missing.
 * Throws `Error("Not a git repository")` (without command-specific suffix)
 * when `cwd` is not inside a repository — callers MAY wrap with their own
 * "Run 'git init' first, then re-run 'basou XXX'." suffix.
 *
 * Pathless contract: the thrown message never embeds `cwd` or any absolute
 * path; native errors are kept on `error.cause` for verbose surfacing.
 */
export async function resolveRepositoryRoot(cwd: string): Promise<string> {
  const git = safeSimpleGit(cwd);
  try {
    const root = (await git.revparse(["--show-toplevel"])).trimEnd();
    if (root.length === 0) {
      throw new Error("Not a git repository");
    }
    return root;
  } catch (error: unknown) {
    if (isGitNotFound(error)) {
      throw new Error("Git executable not found in PATH. Install git first.", { cause: error });
    }
    if (error instanceof Error && error.message === "Not a git repository") {
      throw error; // the empty-root throw above, already in the fixed vocabulary
    }
    if (isNotAGitRepository(error)) {
      throw new Error("Not a git repository", { cause: error });
    }
    // A genuine git failure (corrupt repo, permission denied, broken object
    // store, ...) is NOT "no repo here": surface it distinctly so callers do
    // not fall through to the workspace-view fallback or tell the operator to
    // `git init` over a repo that already exists.
    throw new Error("Git command failed", { cause: error });
  }
}

/**
 * Resolve the repository root that owns the `.basou/` store for `cwd`, with a
 * fallback for agents-workspace "view" directories. A workspace view (e.g.
 * `~/projects/foo-workspace`) is intentionally OUTSIDE git and holds no `.basou/`
 * of its own; it aggregates sibling repos through symlinks (`foo-planning ->
 * ../foo-planning`). Running `basou orient` / `refresh` from there would
 * otherwise die with "Not a git repository" even though the view IS the
 * operator's daily cwd.
 *
 * Resolution:
 *  1. If `cwd` is inside a git repo, return its toplevel (unchanged behavior).
 *  2. Otherwise inspect `cwd`'s direct symlinks; if exactly one points at a
 *     directory that has a `.basou/` store, redirect to that repo (firing
 *     `onRedirect`). Zero candidates re-throws the original "Not a git
 *     repository"; two or more throws an ambiguity error naming them so the
 *     operator can `cd` into the right one.
 */
export async function resolveBasouRepositoryRoot(
  cwd: string,
  opts?: { onRedirect?: (info: { via: string; root: string }) => void },
): Promise<string> {
  try {
    return await resolveRepositoryRoot(cwd);
  } catch (error: unknown) {
    if (!(error instanceof Error) || error.message !== "Not a git repository") throw error;
    const linked = await findLinkedBasouRepos(cwd);
    const only = linked[0];
    if (only !== undefined && linked.length === 1) {
      opts?.onRedirect?.({ via: only.name, root: only.root });
      return only.root;
    }
    if (linked.length > 1) {
      const names = linked.map((l) => l.name).join(", ");
      throw new Error(
        `Ambiguous workspace view: ${linked.length} linked repos have a .basou store (${names}). cd into the one you want and re-run.`,
      );
    }
    throw error;
  }
}

/**
 * Direct children of `dir` that are symlinks to a git repository whose toplevel
 * holds a `.basou/` store — the planning repos a workspace view aggregates.
 * Detection keys off the git TOPLEVEL (where basou's store always lives), not
 * the raw link target, so a link into a subdirectory is not mistaken for a root.
 * Deduped by toplevel keeping the lexicographically-smallest link name (stable
 * `via` across runs), and sorted by name. Best-effort: an unreadable dir, a
 * broken link, or a non-git target yields no candidate.
 */
async function findLinkedBasouRepos(dir: string): Promise<{ name: string; root: string }[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (entries === null) return [];
  const byRoot = new Map<string, string>(); // git toplevel -> chosen link name
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue;
    let root: string;
    try {
      root = await resolveRepositoryRoot(join(dir, entry.name));
    } catch {
      continue; // broken link or not a git repo
    }
    try {
      if (!(await stat(join(root, ".basou"))).isDirectory()) continue;
    } catch {
      continue; // no .basou store at the repo root
    }
    const existing = byRoot.get(root);
    if (existing === undefined || entry.name < existing) byRoot.set(root, entry.name);
  }
  return [...byRoot.entries()]
    .map(([root, name]) => ({ name, root }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Read `remote.origin.url` from the local repository config. Returns
 * `undefined` if the remote is unset, the value is empty, or the lookup
 * fails for any reason (best-effort).
 *
 * The `--local` scope is critical: callers MUST NOT pick up the developer's
 * global remote.origin.url, which could leak the wrong repository URL into
 * `manifest.yaml`.
 */
export async function tryRemoteUrl(repositoryRoot: string): Promise<string | undefined> {
  const git = safeSimpleGit(repositoryRoot);
  try {
    const result = await git.getConfig("remote.origin.url", "local");
    const url = (result.value ?? "").trimEnd();
    return url.length > 0 ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build a {@link GitSnapshot} for the repository at `repositoryRoot`. The
 * caller is responsible for ensuring `repositoryRoot` is the canonical root
 * (typically obtained via {@link resolveRepositoryRoot}); this function
 * verifies repo membership via `git rev-parse --is-inside-work-tree` to
 * distinguish a non-git directory from an empty repository.
 *
 * Edge cases:
 * - **non-git directory**: throws `Error("Not a git repository")`
 * - **empty repo (no commits)**: throws `Error("No commits in repository")`
 * - **detached HEAD**: `branch = "HEAD"`, `head = commit hash`,
 *   `ahead`/`behind` omitted
 * - **no remote / no upstream tracking**: `ahead`/`behind` omitted
 *
 * Pathless contract preserved on every throw path.
 */
export async function getSnapshot(repositoryRoot: string): Promise<GitSnapshot> {
  const git = safeSimpleGit(repositoryRoot);

  let inside: boolean;
  try {
    inside = await git.checkIsRepo();
  } catch (error: unknown) {
    if (isGitNotFound(error)) {
      throw new Error("Git executable not found in PATH. Install git first.", { cause: error });
    }
    throw new Error("Failed to read git state", { cause: error });
  }
  if (!inside) {
    throw new Error("Not a git repository");
  }

  let head: string;
  try {
    head = (await git.revparse(["HEAD"])).trimEnd();
  } catch (error: unknown) {
    if (isGitNotFound(error)) {
      throw new Error("Git executable not found in PATH. Install git first.", { cause: error });
    }
    throw new Error("No commits in repository", { cause: error });
  }
  if (head.length === 0) {
    throw new Error("No commits in repository");
  }

  let branch: string;
  try {
    const raw = (await git.raw(["branch", "--show-current"])).trimEnd();
    branch = raw.length > 0 ? raw : "HEAD";
  } catch (error: unknown) {
    throw new Error("Failed to read git state", { cause: error });
  }

  let dirty: boolean;
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  try {
    const status = await git.status();
    dirty = !status.isClean();
    // Walk status.files so deleted / renamed / conflicted entries are
    // classified correctly (StatusResult's top-level `staged` / `modified`
    // / `not_added` arrays exclude D / R / U entries).
    for (const f of status.files) {
      if (f.index === "?" && f.working_dir === "?") {
        untracked.push(f.path);
        continue;
      }
      if (f.index !== " " && f.index !== "?") staged.push(f.path);
      if (f.working_dir !== " " && f.working_dir !== "?") unstaged.push(f.path);
    }
  } catch (error: unknown) {
    throw new Error("Failed to read git state", { cause: error });
  }

  let ahead: number | undefined;
  let behind: number | undefined;
  if (branch !== "HEAD") {
    try {
      const upstream = `${branch}@{upstream}`;
      const counts = (
        await git.raw(["rev-list", "--left-right", "--count", `${upstream}...HEAD`])
      ).trim();
      const [behindStr, aheadStr] = counts.split(/\s+/);
      const parsedBehind = Number.parseInt(behindStr ?? "", 10);
      const parsedAhead = Number.parseInt(aheadStr ?? "", 10);
      if (Number.isFinite(parsedBehind) && parsedBehind >= 0) behind = parsedBehind;
      if (Number.isFinite(parsedAhead) && parsedAhead >= 0) ahead = parsedAhead;
    } catch {
      // No upstream tracking: leave both undefined; the schema allows omission.
    }
  }

  const snapshot: GitSnapshot = {
    head,
    branch,
    dirty,
    staged,
    unstaged,
    untracked,
    ...(ahead !== undefined ? { ahead } : {}),
    ...(behind !== undefined ? { behind } : {}),
  };
  return snapshot;
}
