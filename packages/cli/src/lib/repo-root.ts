import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import {
  basouPaths,
  defaultPortfolioConfigPath,
  loadPortfolioConfig,
  readManifest,
  resolveBasouRepositoryRoot,
  resolveRepositoryRoot,
} from "@basou/core";
import { isParentOfWorkspace } from "./folder-probes.js";
import {
  type DeclaredFolderVerdict,
  memberRepositoriesIn,
  readRegisteredWorkspaces,
  realpathOrNull,
  settleDeclaredFolder,
} from "./registered-workspaces.js";

/** A planning master that aggregates the queried repo via its `source_roots`. */
export type MemberMaster = { root: string; label: string };

/** Override the portfolio registry path (tests). */
export type ResolveRootOptions = {
  /** Defaults to {@link defaultPortfolioConfigPath}. */
  portfolioConfigPath?: string;
  /**
   * Write nothing to stderr: neither where a view, a member or a declared
   * folder resolved, nor that the registry or a registered manifest could not
   * be read. For the hooks, whose stderr is not promised to stay out of a
   * session, and for a caller that resolves without running a command (the
   * capture-coverage check, which reports what it could not read itself).
   */
  quiet?: boolean;
  /**
   * The home directory a declared folder outside git is checked against
   * (tests). Defaults to `os.homedir()`.
   */
  homeDir?: string;
};

/**
 * Resolve the repository root for a CLI command with three fallbacks, shared by
 * every command that reads or writes a workspace's store (`orient`, `refresh`,
 * `verify`, `status`, `view`, `decision *`, `approval *`, `import`, `task *`,
 * `project *` but `new`, the hooks, and the rest) so they behave identically:
 *
 *  1. A git-untracked workspace *view* dir that symlinks its planning repo
 *     redirects to that repo (handled inside {@link resolveBasouRepositoryRoot},
 *     with a note on stderr).
 *  2. A portfolio *member* repo — a git repo that holds no `.basou/` store of its
 *     own because its trail aggregates into a SEPARATE planning master via that
 *     master's `import.source_roots` — redirects to the master. The git resolver
 *     returns a member as its own toplevel (the view fallback only fires for
 *     non-git dirs), so without this it would die downstream with "Workspace not
 *     initialized". When the resolved repo has no store, the master's declaration
 *     is honored in reverse via the portfolio registry (see
 *     {@link resolveMemberToMaster}).
 *  3. A *declared folder*, outside git, not a view, and declared as a source
 *     root by a registered workspace's own manifest (a folder that holds the
 *     workspace's repositories, say), redirects to that workspace, under the
 *     conditions {@link settleDeclaredFolder} states. A view takes precedence: a
 *     folder that is both resolves as the view.
 *
 * A declared folder that does not settle on one workspace, and a genuine
 * non-git dir, report a command-specific message.
 */
export async function resolveBasouRootForCommand(
  cwd: string,
  commandName: string,
  opts: ResolveRootOptions = {},
): Promise<string> {
  const resolution = await resolveWorkspaceRoot(cwd, opts);
  if (resolution.kind === "root") return resolution.root;
  if (resolution.kind === "declared_unsettled") {
    throw new Error(
      `Not a git repository. A registered basou workspace declares this folder as a source root, but basou does not settle on one workspace here; 'basou view --portfolio --check' says why. Run 'basou ${commandName}' inside the workspace's repository instead.`,
    );
  }
  if (await holdsWorkspaceDirectly(cwd, opts.homeDir)) {
    throw new Error(
      `Not a git repository, and no registered basou workspace that basou can read declares this folder as a source root, though a folder directly inside it holds a basou workspace. Run 'basou ${commandName}' inside that repository instead; for this folder to resolve to that workspace, the operator lists it in the workspace's import.source_roots, keeping ".", and registers the workspace.`,
      { cause: resolution.cause },
    );
  }
  throw new Error(
    `Not a git repository. Run 'git init' first, then re-run 'basou ${commandName}'.`,
    { cause: resolution.cause },
  );
}

/**
 * Whether a folder outside git directly holds a basou workspace's repository
 * ({@link isParentOfWorkspace}). Making such a folder a repository would put
 * the repositories inside it into one, so it is not advised `git init`.
 */
async function holdsWorkspaceDirectly(cwd: string, homeDir: string | undefined): Promise<boolean> {
  const folder = await realpathOrNull(cwd);
  if (folder === null) return false;
  const home = homeDir ?? homedir();
  return isParentOfWorkspace(folder, (await realpathOrNull(home)) ?? home);
}

/**
 * Where a directory resolves, as {@link resolveBasouRootForCommand} resolves
 * it, without the command-specific messages: a root, a folder outside git that
 * a registered workspace declares without settling on one, or a folder outside
 * git that nothing resolves. A git failure other than "not a repository", an
 * ambiguous view, and an ambiguous member still throw.
 */
export type WorkspaceResolution =
  | { kind: "root"; root: string }
  | { kind: "declared_unsettled"; verdict: Extract<DeclaredFolderVerdict, { kind: "unsettled" }> }
  | { kind: "not_git"; cause: Error };

export async function resolveWorkspaceRoot(
  cwd: string,
  opts: ResolveRootOptions = {},
): Promise<WorkspaceResolution> {
  const configPath = opts.portfolioConfigPath ?? defaultPortfolioConfigPath();
  let root: string;
  try {
    root = await resolveBasouRepositoryRoot(cwd, {
      onRedirect: ({ via, root }) => {
        if (opts.quiet !== true) console.error(`Resolved workspace view to ${root} (via ${via}).`);
      },
    });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "Not a git repository") {
      const verdict = await settleFolderOutsideGit(cwd, configPath, opts);
      if (verdict.kind === "settled") {
        if (opts.quiet !== true) {
          console.error(
            `Resolved declared source root to ${verdict.workspace.root} (via portfolio: ${verdict.workspace.label}).`,
          );
        }
        return { kind: "root", root: verdict.workspace.root };
      }
      if (verdict.kind === "unsettled") return { kind: "declared_unsettled", verdict };
      return { kind: "not_git", cause: error };
    }
    throw error;
  }

  // The view fallback already returns a master that has a `.basou/` store, so the
  // reverse-lookup only runs for a git repo that resolved to itself with no store
  // — the exact portfolio-member case (and the genuinely-uninitialized case,
  // where no master claims it and the original "Workspace not initialized"
  // message is preserved). Normal repos pay nothing: the store probe short-circuits.
  if (!(await hasBasouStore(root))) {
    const master = await resolveMemberToMaster(root, configPath, { quiet: opts.quiet === true });
    if (master !== undefined) {
      if (opts.quiet !== true) {
        console.error(
          `Resolved portfolio member to ${master.root} (via portfolio: ${master.label}).`,
        );
      }
      return { kind: "root", root: master.root };
    }
  }
  return { kind: "root", root };
}

/**
 * Settle a directory outside git on the registered workspace that declares it
 * ({@link settleDeclaredFolder}). The registry is read only here, on the path
 * that today ends in "Not a git repository", so a git repo pays nothing. A
 * registry that is present but broken is reported on stderr, as the member
 * lookup reports it, and settles nothing.
 */
async function settleFolderOutsideGit(
  cwd: string,
  configPath: string,
  opts: { homeDir?: string; quiet?: boolean },
): Promise<DeclaredFolderVerdict> {
  const folder = await realpathOrNull(cwd);
  if (folder === null) return { kind: "undeclared" };
  const registry = await readRegisteredWorkspaces(configPath);
  if (registry.state === "absent") return { kind: "undeclared" };
  if (registry.state === "unreadable") {
    if (opts.quiet !== true) console.error(`Ignoring ~/.basou/portfolio.yaml: ${registry.detail}`);
    return { kind: "undeclared" };
  }
  const home = opts.homeDir ?? homedir();
  return settleDeclaredFolder(
    folder,
    registry.workspaces,
    (await realpathOrNull(home)) ?? home,
    await memberRepositoriesIn(folder, registry.workspaces),
  );
}

/**
 * Resolve the git repository a command works on in place: `init` and `project
 * new` set up the repository they run in, and `exec` and `run` run a child there
 * and record its git changes, so none of them may be redirected to another repo.
 * Outside git, a workspace view is told apart from a plain directory: advising
 * `git init` in a view would turn the view into a repository, which it is
 * designed not to be, so the message says what the directory is instead.
 *
 * Pathless contract: the messages name only the view's link (a directory entry),
 * never `cwd` or any absolute path.
 */
export async function resolveRepositoryRootInPlace(
  cwd: string,
  commandName: string,
  opts: Omit<ResolveRootOptions, "quiet"> = {},
): Promise<string> {
  try {
    return await resolveRepositoryRoot(cwd);
  } catch (error: unknown) {
    if (!(error instanceof Error) || error.message !== "Not a git repository") throw error;
    const links = await describeWorkspaceView(cwd);
    if (links !== undefined) {
      throw new Error(
        `Not a git repository: this is a workspace view (it links ${links}). Run 'basou ${commandName}' inside a repository instead.`,
        { cause: error },
      );
    }
    // A folder a registered workspace declares holds that workspace's
    // repositories: making it a repository would put them inside one, so the
    // git init advice is not given there, whether or not it settles.
    const verdict = await settleFolderOutsideGit(
      cwd,
      opts.portfolioConfigPath ?? defaultPortfolioConfigPath(),
      opts,
    );
    if (verdict.kind !== "undeclared") {
      throw new Error(
        `Not a git repository: a registered basou workspace declares this folder as a source root. Run 'basou ${commandName}' inside a repository instead.`,
        { cause: error },
      );
    }
    if (await holdsWorkspaceDirectly(cwd, opts.homeDir)) {
      throw new Error(
        `Not a git repository, though a folder directly inside it holds a basou workspace. Run 'basou ${commandName}' inside a repository instead.`,
        { cause: error },
      );
    }
    throw new Error(
      `Not a git repository. Run 'git init' first, then re-run 'basou ${commandName}'.`,
      { cause: error },
    );
  }
}

/**
 * What a non-git `dir` links if it is a workspace view (a link name, or a phrase
 * for more than one), or `undefined` if it is not one. Reuses the view detection
 * of {@link resolveBasouRepositoryRoot}; any failure there means "not a view".
 */
async function describeWorkspaceView(dir: string): Promise<string | undefined> {
  let via: string | undefined;
  try {
    await resolveBasouRepositoryRoot(dir, {
      onRedirect: (info) => {
        via = info.via;
      },
    });
  } catch (error: unknown) {
    if (error instanceof Error && error.message.startsWith("Ambiguous workspace view:")) {
      return "more than one repository with a .basou store";
    }
    return undefined;
  }
  return via;
}

/** Whether `root` owns a `.basou/` store directory. */
async function hasBasouStore(root: string): Promise<boolean> {
  try {
    return (await stat(basouPaths(root).root)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Reverse the `import.source_roots` declaration: find the planning master that
 * aggregates `repoRoot`. Reads the portfolio registry (`~/.basou/portfolio.yaml`),
 * and for each registered workspace resolves its `source_roots` to absolute,
 * realpath-canonicalized paths and checks whether any equals `repoRoot`'s
 * realpath. Returns the single claiming master, throws on ambiguity (>=2 DISTINCT
 * masters claim it), and returns `undefined` when nothing claims it or the
 * registry is absent (so the caller falls back to the unchanged behavior).
 *
 * Matching is realpath-based on both sides (the master root and each resolved
 * source root) so a symlinked layout, a `~`-relative registry entry, or platform
 * path aliases all collapse to one identity. Claimants are de-duped by that same
 * canonical root, so one master registered twice under different spellings (e.g.
 * a real path and a symlink alias — `loadPortfolioConfig` only de-dupes them
 * LEXICALLY) collapses to a single claimant rather than a false ambiguity; this
 * mirrors {@link resolveBasouRepositoryRoot}'s view fallback, which de-dupes
 * linked repos by resolved root. A master never claims itself (its own `.` source
 * root resolves to its root, which can't equal a storeless member).
 *
 * A present-but-broken registry, or a present-but-unreadable master manifest, is
 * surfaced on stderr (best-effort) rather than silently dropped: a genuinely
 * absent file is the expected case for any storeless repo, but a malformed config
 * is a fixable operator error that would otherwise hide behind the downstream
 * "Workspace not initialized" message (whose advice — run `basou init` — would
 * wrongly create a competing store inside the member). The notes name no other
 * workspace, and `quiet`, which the hooks pass, prints none: what a hook writes
 * to stderr is not promised to stay out of a session.
 */
export async function resolveMemberToMaster(
  repoRoot: string,
  configPath: string,
  opts: { quiet?: boolean } = {},
): Promise<MemberMaster | undefined> {
  let workspaces: Awaited<ReturnType<typeof loadPortfolioConfig>>;
  try {
    workspaces = await loadPortfolioConfig(configPath);
  } catch (error: unknown) {
    // A genuinely-absent registry is the common case for any storeless repo that
    // is not a portfolio member: stay silent and fall through. A present-but-
    // malformed registry is a fixable operator error worth surfacing.
    if (!(error instanceof Error) || !error.message.startsWith("No portfolio config at")) {
      const detail = error instanceof Error ? error.message : String(error);
      if (opts.quiet !== true) console.error(`Ignoring ~/.basou/portfolio.yaml: ${detail}`);
    }
    return undefined;
  }

  const memberReal = await realpathOrNull(repoRoot);
  if (memberReal === null) return undefined;

  // De-dupe by canonical master root: the same master reached via two registry
  // spellings (which survive loadPortfolioConfig's lexical de-dup) must count
  // once, or it would self-trigger a false ambiguity. First spelling's label wins.
  const claimants = new Map<string, MemberMaster>();
  const seenMaster = new Set<string>();
  for (const ws of workspaces) {
    const masterReal = await realpathOrNull(ws.path);
    if (masterReal === null) continue;
    if (masterReal === memberReal) continue; // a master never claims itself
    if (seenMaster.has(masterReal)) continue; // same master, another spelling — process once
    seenMaster.add(masterReal);
    let manifest: Awaited<ReturnType<typeof readManifest>>;
    try {
      manifest = await readManifest(basouPaths(masterReal));
    } catch (error: unknown) {
      // A missing manifest = a stale/uninitialized registry entry (master moved
      // or never initialized): expected, skip quietly. A present-but-unreadable
      // manifest (corrupt YAML / schema-invalid) is a real fault in an owned
      // workspace; surface it so a claiming master is not silently lost.
      // The note names no workspace: the hooks resolve through here too, and
      // another registered workspace's name must not reach a session through
      // them. `basou view --portfolio --check` names it for the operator.
      if (
        opts.quiet !== true &&
        error instanceof Error &&
        error.message !== "YAML file not found"
      ) {
        console.error(
          `Skipping a registered workspace whose manifest could not be read (${error.message}); 'basou view --portfolio --check' names it.`,
        );
      }
      continue;
    }
    // Absent source_roots means the master aggregates only itself (".") — it can
    // never claim a separate member, so the default is harmless and correct.
    const sourceRoots = manifest.import?.source_roots ?? ["."];
    for (const sr of sourceRoots) {
      const real = await realpathOrNull(resolve(masterReal, sr));
      if (real !== null && real === memberReal) {
        claimants.set(masterReal, { root: masterReal, label: ws.label ?? basename(masterReal) });
        break;
      }
    }
  }

  const matched = [...claimants.values()];
  if (matched.length === 1) return matched[0] as MemberMaster;
  if (matched.length > 1) {
    throw new Error(
      `This repository is declared as a source root by ${matched.length} registered workspaces. Keep the declaration in only one of their manifests; 'basou portfolio' lists the registered workspaces.`,
    );
  }
  return undefined;
}
