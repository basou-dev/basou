import { basename, relative, resolve } from "node:path";
import {
  appendBasouGitignore,
  createManifest,
  defaultPortfolioConfigPath,
  ensureBasouDirectory,
  writeManifest,
} from "@basou/core";
import type { Command } from "commander";
import { extractCauseLabel, isVerbose, renderCliError } from "../lib/error-render.js";
import { isLinkedWorktree } from "../lib/folder-probes.js";
import { readRegisteredWorkspaces, realpathOrNull } from "../lib/registered-workspaces.js";
import { resolveRepositoryRootInPlace } from "../lib/repo-root.js";

export type InitOptions = {
  name?: string;
  projectName?: string;
  projectDescription?: string;
  /**
   * Import source roots (repeatable). Each may be absolute or relative to the
   * invocation cwd; persisted as a path relative to the repository root under
   * `import.source_roots`, so one `.basou/` can aggregate sibling repos.
   */
  sourceRoot?: string[];
  /** Write a `.basou/` full-exclude .gitignore block instead of the default ignore+commit block. */
  localOnly?: boolean;
  force?: boolean;
  verbose?: boolean;
};

/** Commander collector: accumulate a repeatable option into an array. */
function collectValue(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export type InitContext = {
  /** Defaults to `process.cwd()`. Injectable for tests. */
  cwd?: string;
  /** Override path to the workspace registry (`~/.basou/portfolio.yaml`). Injectable for tests. */
  portfolioConfigPath?: string;
};

/** Register `basou init` on a commander program. */
export function registerInitCommand(program: Command): void {
  program
    .command("init")
    .description("Initialize a Basou workspace at the current Git repository root")
    .option("--name <name>", "Workspace name (defaults to the repository directory name)")
    .option("--project-name <name>", "Project display name")
    .option("--project-description <description>", "Project description")
    .option(
      "--source-root <path>",
      "Extra import source root, relative to the repo root (repeatable; aggregates sibling repos into this workspace)",
      collectValue,
      [],
    )
    .option(
      "--local-only",
      "Write a .basou/ full-exclude .gitignore block (keep the trail out of version control) instead of the default ignore+commit block",
    )
    .option("-f, --force", "Overwrite an existing manifest")
    .option("-v, --verbose", "Show error causes")
    .action(async (options: InitOptions) => {
      await runInit(options);
    });
}

/**
 * Programmatic entry that mutates process state (`exitCode`, stderr).
 * Exported for tests, but tests should prefer {@link doRunInit} so they are
 * not coupled to process global state.
 */
export async function runInit(options: InitOptions, ctx: InitContext = {}): Promise<void> {
  try {
    await doRunInit(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

/**
 * Pure runner: resolves inputs, calls core APIs, prints the success line.
 * On any failure throws an Error whose `message` is pathless and whose
 * `cause` MAY contain a native fs error. Exported for tests so they can
 * assert on thrown errors without touching `process.exitCode`.
 */
export async function doRunInit(options: InitOptions, ctx: InitContext): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const repositoryRoot = await resolveRepositoryRootInPlace(cwd, "init");
  const workspaceName = options.name ?? basename(repositoryRoot);

  // Normalize each --source-root to a repo-root-relative path. A root that is
  // the repo root itself becomes ".". Stored relative so the committed manifest
  // carries no absolute machine paths.
  const sourceRoots = (options.sourceRoot ?? []).map((p) => {
    const rel = relative(repositoryRoot, resolve(cwd, p));
    return rel === "" ? "." : rel;
  });

  const paths = await ensureBasouDirectory(repositoryRoot);
  const manifest = createManifest({
    workspaceName,
    ...(options.projectName !== undefined ? { projectName: options.projectName } : {}),
    ...(options.projectDescription !== undefined
      ? { projectDescription: options.projectDescription }
      : {}),
    ...(sourceRoots.length > 0 ? { sourceRoots } : {}),
  });

  await writeManifest(paths, manifest, { force: options.force === true });

  // .gitignore is best-effort: init succeeds even if this step fails.
  // The "safe to run on an existing Git repo" completion contract holds
  // even when manifest writes but .gitignore cannot (e.g. permission
  // denied) -- the core feature set still works.
  try {
    await appendBasouGitignore(repositoryRoot, { localOnly: options.localOnly === true });
  } catch (error: unknown) {
    renderGitignoreWarning(error, isVerbose(options));
  }

  console.log(`Initialized Basou workspace: ${manifest.workspace.id}`);
  await noteUnregistered(repositoryRoot, ctx.portfolioConfigPath);
}

/**
 * Say on stderr that the new workspace is not registered, with the command
 * that registers it, unless the registry already lists it or `basou portfolio
 * add` would refuse it (a linked worktree, a repository a registered workspace
 * declares as a source root). `init` does not
 * register: that a repository's `.basou` may speak to sessions is a separate,
 * explicit step of the operator's. stdout stays the one line it was, and a
 * registry that cannot be read is said to be so instead of being guessed at.
 * Never fails `init`.
 */
async function noteUnregistered(
  repositoryRoot: string,
  portfolioConfigPath: string = defaultPortfolioConfigPath(),
): Promise<void> {
  try {
    const registry = await readRegisteredWorkspaces(portfolioConfigPath);
    if (registry.state === "unreadable") {
      console.error(
        "~/.basou/portfolio.yaml could not be read, so basou hands no workspace's position to sessions. 'basou portfolio' says what is wrong with it.",
      );
      return;
    }
    const root = (await realpathOrNull(repositoryRoot)) ?? repositoryRoot;
    const workspaces = registry.state === "readable" ? registry.workspaces : [];
    if (workspaces.some((ws) => ws.root === root)) return;
    // Where `basou portfolio add` would refuse, its command is not advice.
    if (workspaces.some((ws) => (ws.sourceRoots ?? []).includes(root))) return;
    if (await isLinkedWorktree(root)) return;
    console.error(
      `Not registered in ~/.basou/portfolio.yaml: basou does not hand this workspace's position to sessions until the operator registers it with: basou portfolio add ${shellQuote(root)}`,
    );
  } catch {
    // Advice only: the workspace is initialized either way.
  }
}

/** `value` as one single-quoted POSIX shell word, to paste into a terminal. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Render a non-fatal warning when `.gitignore` cannot be updated. Mirrors
 * the pathless contract enforced by {@link renderCliError} — never prints
 * `error.cause.message` because native fs errors embed the absolute path
 * in it.
 */
function renderGitignoreWarning(error: unknown, verbose: boolean): void {
  const baseMessage = error instanceof Error ? error.message : String(error);
  // The fallback hint is intentionally `dist`-only-portable: it does not
  // reference any in-repo doc path, since the CLI is published
  // independently of `docs/`.
  console.error(
    `Warning: Could not update .gitignore (${baseMessage}). Add Basou's default .gitignore block manually.`,
  );
  if (verbose && error instanceof Error) {
    const label = extractCauseLabel(error);
    if (label !== undefined) console.error(`Caused by: ${label}`);
  }
}
