import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  addPortfolioEntryText,
  basouPaths,
  defaultPortfolioConfigPath,
  displayPath,
  loadPortfolioConfig,
  PortfolioConfigMissingError,
  portfolioPathExists,
  portfolioPathInitialized,
  readManifest,
  removePortfolioEntriesText,
  resolveRepositoryRoot,
  safeSimpleGit,
} from "@basou/core";
import type { Command } from "commander";
import { isVerbose, renderCliError } from "../lib/error-render.js";
import { canonical, isLinkedWorktree } from "../lib/folder-probes.js";
import { registryTextNow, rewriteRegistry } from "../lib/portfolio-registry.js";
import {
  isInside,
  readRegisteredWorkspaces,
  realpathOrNull,
} from "../lib/registered-workspaces.js";

export type PortfolioListOptions = {
  json?: boolean;
  verbose?: boolean;
};

/** Options for the `basou portfolio` command surface: the list options plus the `--check` redirect flag. */
export type PortfolioCommandOptions = PortfolioListOptions & {
  /** Set by the natural `basou portfolio --check` mistake; prints a pointer to `basou view --portfolio --check`. */
  check?: boolean;
  /** `add` only: the display label to register. */
  label?: string;
};

/** Injectable seams for {@link doRunPortfolioAdd} and {@link doRunPortfolioRemove}. */
export type PortfolioWriteContext = {
  /** Config file to edit (default: ~/.basou/portfolio.yaml). */
  configPath?: string;
  /** Directory a relative or omitted path is taken from (default: `process.cwd()`). */
  cwd?: string;
};

/**
 * Injectable seams for {@link doRunPortfolioList} so tests stay hermetic: the
 * config path to read, and the two on-disk probes (existence and `.basou`
 * ownership). Defaults hit the real filesystem.
 */
export type PortfolioListContext = {
  /** Config file to read (default: ~/.basou/portfolio.yaml). */
  configPath?: string;
  /** Whether the workspace path resolves to something on disk (default: `portfolioPathExists`). */
  pathExists?: (path: string) => boolean;
  /** Whether the workspace path owns a `.basou/` directory (default: `portfolioPathInitialized`). */
  isInitialized?: (path: string) => boolean;
};

/**
 * One resolved portfolio entry as reported by `basou portfolio`. The `--json`
 * shape is part of the CLI contract, so this is kept deliberately minimal and
 * stable: label + path + two cheap on-disk facts, and nothing from the
 * `view --check` safety preflight (that stays its own surface).
 */
export type PortfolioEntry = {
  /** The display label from the config, or null when the entry declared none. */
  label: string | null;
  /** The workspace path, absolute and `~`-expanded (as `loadPortfolioConfig` returns it). */
  path: string;
  /** Whether `path` resolves to something on disk (a stale entry points nowhere). */
  exists: boolean;
  /** Whether `path` owns a `.basou/` store — i.e. it is an initialized planning master. */
  initialized: boolean;
};

/** Result of {@link doRunPortfolioList}: the config that was read plus its resolved entries. */
export type PortfolioListResult = {
  /** The config file that was read. */
  configPath: string;
  /** Every registered workspace, in config order (deduped by resolved path upstream). */
  workspaces: PortfolioEntry[];
};

/**
 * Wire `basou portfolio` onto `program`: a read-only, headless listing of the
 * workspaces registered in `~/.basou/portfolio.yaml`. It is the text/JSON
 * counterpart to the `basou view --portfolio` GUI — an agent oriented in one
 * project can discover where a sibling project lives without opening a browser
 * (the localhost GUI is unreachable in a non-interactive session). It reads
 * nothing but the config, probes only existence + `.basou` presence, and never
 * runs the redundancy/footprint safety preflight (that is `basou view --check`).
 */
export function registerPortfolioCommand(program: Command): void {
  program
    .command("portfolio")
    .description(
      "List the workspaces you orient across: every planning master registered in ~/.basou/portfolio.yaml, with its path and whether it exists / is initialized. The listing is read-only: the headless text/JSON counterpart to the `basou view --portfolio` GUI — for discovering where a sibling project lives without opening a browser. `basou portfolio add [path]` registers a workspace there, and `basou portfolio remove <path>` takes one off: registering is the operator's decision, since a registered workspace's next steps and decisions reach every session opened in it as trusted context",
    )
    // Accept the explicit `list` spelling as an alias for the bare command, so
    // both `basou portfolio` and `basou portfolio list` work (an agent reaching
    // for a `list` sub-verb should not hit a `too many arguments` foot-gun). Any
    // other word is a typo — rejected with a pointer, not silently listed.
    .argument(
      "[action]",
      "`list` (the default), `add` (register a workspace), or `remove` (take one off)",
    )
    .argument(
      "[path]",
      "for `add` and `remove`: the workspace's repository (`add` defaults to the current directory)",
    )
    .option("--json", "Output the result as JSON (the listing only)")
    .option("--label <label>", "for `add`: the display label to register")
    // `--check` belongs to `basou view` (the redundancy/footprint safety
    // preflight). It is declared here ONLY to turn the natural `basou portfolio
    // --check` mistake into a pointer instead of a bare `unknown option` error;
    // it never runs a preflight (the scope boundary vs `view --check` holds).
    .option(
      "--check",
      "moved: the redundancy/footprint preflight and the capture-coverage report are `basou view --portfolio --check` (this prints that pointer and exits)",
    )
    .option("-v, --verbose", "Show error causes")
    .action(
      async (
        action: string | undefined,
        path: string | undefined,
        opts: PortfolioCommandOptions,
      ) => {
        await runPortfolioCommand(action, opts, {}, path);
      },
    );
}

/**
 * Dispatch the `basou portfolio [action]` surface. Bare and the explicit `list`
 * spelling both list; `--check` is redirected to `basou view --portfolio
 * --check` (this command never runs the preflight); any other action word is a
 * typo, rejected with a pointer. Non-list branches write to stderr and set
 * exitCode 1 (the CLI's usage-error convention, matching commander's own
 * unknown-option/argument exit) rather than throwing.
 */
export async function runPortfolioCommand(
  action: string | undefined,
  options: PortfolioCommandOptions,
  ctx: PortfolioListContext & PortfolioWriteContext = {},
  path?: string,
): Promise<void> {
  if (options.check === true) {
    console.error(
      "`basou portfolio` has no preflight.\nRun `basou view --portfolio --check` for the redundancy/footprint check and the capture-coverage report.",
    );
    process.exitCode = 1;
    return;
  }
  const usageError = (message: string): void => {
    console.error(message);
    process.exitCode = 1;
  };
  if (action === "add" || action === "remove") {
    if (options.json === true) {
      usageError(`\`basou portfolio ${action}\` has no --json output; --json is for the listing.`);
      return;
    }
    if (action === "remove" && options.label !== undefined) {
      usageError("--label is for `basou portfolio add`.");
      return;
    }
    try {
      if (action === "add") await doRunPortfolioAdd(path, options, ctx);
      else await doRunPortfolioRemove(path, ctx);
    } catch (error: unknown) {
      renderCliError(error, { verbose: isVerbose(options) });
      process.exitCode = 1;
    }
    return;
  }
  if (action !== undefined && action !== "list") {
    usageError(
      `Unknown portfolio action '${action}'. Run \`basou portfolio\` or \`basou portfolio list\` to list the registered workspaces, \`basou portfolio add [path]\` to register one, or \`basou portfolio remove <path>\` to take one off.`,
    );
    return;
  }
  // The listing takes neither a path nor a label: refused, as they were
  // before `add` and `remove` gave them a meaning.
  if (path !== undefined) {
    usageError(
      `\`basou portfolio ${action ?? "list"}\` takes no path. Run \`basou portfolio add [path]\` to register a workspace.`,
    );
    return;
  }
  if (options.label !== undefined) {
    usageError("--label is for `basou portfolio add`.");
    return;
  }
  await runPortfolioList(options, ctx);
}

/** Programmatic entry that owns `process.exitCode`. Tests prefer {@link doRunPortfolioList}. */
export async function runPortfolioList(
  options: PortfolioListOptions,
  ctx: PortfolioListContext = {},
): Promise<void> {
  try {
    await doRunPortfolioList(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

/**
 * Load the portfolio config and resolve each entry against disk. A path that
 * does not resolve reports `exists:false` (and therefore `initialized:false` —
 * a missing path cannot be a master), so a stale entry surfaces instead of
 * throwing. A missing/empty/malformed config propagates `loadPortfolioConfig`'s
 * user-facing error to {@link runPortfolioList}.
 */
export async function doRunPortfolioList(
  options: PortfolioListOptions,
  ctx: PortfolioListContext,
): Promise<PortfolioListResult> {
  const configPath = ctx.configPath ?? defaultPortfolioConfigPath();
  const pathExists = ctx.pathExists ?? portfolioPathExists;
  // Shared with `basou board measure`, which counts what this lists.
  const isInitialized = ctx.isInitialized ?? portfolioPathInitialized;

  const workspaces = await loadPortfolioConfig(configPath);
  const result: PortfolioListResult = {
    configPath,
    workspaces: workspaces.map((w) => {
      const exists = pathExists(w.path);
      return {
        label: w.label ?? null,
        path: w.path,
        exists,
        initialized: exists && isInitialized(w.path),
      };
    }),
  };

  if (options.json === true) {
    console.log(JSON.stringify(result));
  } else {
    console.log(renderPortfolioList(result));
  }
  return result;
}

const LABEL_COLUMN_CAP = 24;

/**
 * Render the listing. Leads with the count, then one line per workspace
 * (label, path, and a status marker for a stale or uninitialized entry), and
 * closes by pointing at the GUI / safety-preflight surfaces so the read-only
 * framing is not over-read as the whole portfolio story.
 */
export function renderPortfolioList(result: PortfolioListResult): string {
  const lines: string[] = [];
  const n = result.workspaces.length;
  lines.push("# Portfolio (workspaces you orient across)");
  lines.push("");
  lines.push(`${n} workspace${n === 1 ? "" : "s"} registered in ~/.basou/portfolio.yaml:`);
  lines.push("");

  const labelWidth = Math.min(
    LABEL_COLUMN_CAP,
    Math.max(0, ...result.workspaces.map((w) => (w.label ?? "(no label)").length)),
  );
  for (const w of result.workspaces) {
    const label = (w.label ?? "(no label)").padEnd(labelWidth);
    const status = !w.exists
      ? "⚠ path not found"
      : w.initialized
        ? "✓ initialized"
        : "⚠ no .basou (not a planning master?)";
    lines.push(`- ${label}  ${w.path}  ${status}`);
  }
  lines.push("");
  lines.push(
    "Note: read-only listing of ~/.basou/portfolio.yaml. Run `basou view --portfolio` for the cross-workspace GUI, or `basou view --portfolio --check` for the redundancy/footprint preflight and the capture-coverage report (which session logs no registered workspace imports).",
  );
  return lines.join("\n");
}

// The C0 and C1 control characters and DEL: never part of a path or a label
// typed on purpose, and they could reshape the YAML or the terminal line they
// land in.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

/** Expand a leading `~` / `~/`, as the registry's reader does. */
function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/**
 * Refuse a path argument that names nothing as typed: an empty one (an unset
 * shell variable, say), which would stand for the current directory, or one
 * with leading or trailing whitespace (git and the registry's reader both drop
 * it, so `a ` could come to stand for `a`).
 */
function assertPathArgument(raw: string): void {
  if (raw.length === 0) {
    throw new Error("The path is empty; name the workspace's repository.");
  }
  if (raw !== raw.trim()) {
    throw new Error(
      "The path begins or ends with whitespace; basou does not register such a path.",
    );
  }
}

/**
 * Refuse to register a path the registry's lines, or a terminal's, could not
 * hold: one with a control character. For `add` only, and for the path as
 * resolved too, which a link or the current directory can spell without one:
 * `remove` has to take off whatever was registered by hand.
 */
function assertRegistrablePath(path: string): void {
  if (CONTROL_CHARACTER.test(path)) {
    throw new Error("The path contains a control character; basou does not register such a path.");
  }
}

/** What {@link doRunPortfolioAdd} did. */
export type PortfolioAddResult =
  | { status: "added"; path: string; label: string | null }
  | { status: "already_registered"; path: string };

/**
 * Register a workspace in `~/.basou/portfolio.yaml` (`basou portfolio add`).
 *
 * The path (default: the current directory) must be the top folder of a git
 * repository holding a `.basou` that basou laid out: a plain directory with a
 * plain manifest. Refused from the first version, since 1.x cannot refuse more
 * later: a linked worktree (its sessions are told so by the session-start hook
 * instead), a workspace whose `workspace.id` is already registered at another
 * path (a copy of the same repository), a path that is not a repository's top
 * folder (a workspace view, a folder outside git), and a repository another
 * registered workspace declares as a source root (it resolves to that
 * workspace). A path already registered is reported and nothing is written.
 *
 * Writing is {@link rewriteRegistry}: under a lock, atomic, abandoned on a
 * concurrent edit, and reported as the operator's to run where the process may
 * not write.
 */
export async function doRunPortfolioAdd(
  pathArgument: string | undefined,
  options: Pick<PortfolioCommandOptions, "label">,
  ctx: PortfolioWriteContext,
): Promise<PortfolioAddResult> {
  const configPath = ctx.configPath ?? defaultPortfolioConfigPath();
  const cwd = ctx.cwd ?? process.cwd();
  const label = options.label;
  if (label !== undefined) {
    if (label.trim().length === 0) throw new Error("--label must not be empty.");
    if (CONTROL_CHARACTER.test(label)) {
      throw new Error(
        "--label contains a control character; basou does not register such a label.",
      );
    }
  }
  const raw = pathArgument ?? ".";
  assertRegistrablePath(raw);
  assertPathArgument(raw);

  const target = await realpathOrNull(resolve(cwd, expandTilde(raw)));
  if (target === null) throw new Error("The path does not exist.");
  assertRegistrablePath(target);
  assertPathArgument(target);
  let top: string;
  try {
    top = await canonical(await resolveRepositoryRoot(target));
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "Not a git repository") {
      throw new Error(
        "Not a git repository: basou registers the repository that holds a workspace's .basou, not a workspace view or a folder outside git.",
        { cause: error },
      );
    }
    throw error;
  }
  if (top !== target) {
    throw new Error(
      "Not the top folder of its git repository: pass the repository's top folder, where its .basou is.",
    );
  }
  if (await isLinkedWorktree(target)) {
    throw new Error(
      "This is a linked git worktree. basou registers a workspace's main checkout, not a worktree of it.",
    );
  }
  const paths = basouPaths(target);
  const storeKind = await entryKind(paths.root);
  if (storeKind === "missing") {
    throw new Error("No basou workspace here: run 'basou init' first.");
  }
  if (storeKind !== "directory") {
    throw new Error(
      "The .basou here is not a plain directory (a symlink, or a file); basou registers only a workspace laid out as 'basou init' lays it out.",
    );
  }
  const manifestKind = await entryKind(paths.files.manifest);
  if (manifestKind === "missing") {
    throw new Error("The .basou here has no manifest: run 'basou init' first.");
  }
  if (manifestKind !== "file") {
    throw new Error(
      "The workspace manifest is not a plain file (a symlink, or a directory); basou registers only a workspace laid out as 'basou init' lays it out.",
    );
  }
  let manifest: Awaited<ReturnType<typeof readManifest>>;
  try {
    manifest = await readManifest(paths);
  } catch (error: unknown) {
    throw new Error("The workspace manifest could not be read.", { cause: error });
  }

  const seen = await registryTextNow(configPath);
  const registry = await readRegisteredWorkspaces(configPath);
  if (registry.state === "unreadable") {
    throw new Error(
      `~/.basou/portfolio.yaml could not be read (${registry.detail}); fix it before adding to it.`,
    );
  }
  const others = registry.state === "readable" ? registry.workspaces : [];
  if (others.some((ws) => ws.root === target)) {
    console.log(`Already registered in ~/.basou/portfolio.yaml: ${target}. Nothing was written.`);
    return { status: "already_registered", path: target };
  }
  for (const ws of others) {
    let id: string | null = null;
    try {
      id = (await readManifest(basouPaths(ws.root))).workspace.id;
    } catch {
      // A registered workspace whose manifest cannot be read has no id to compare.
    }
    if (id === manifest.workspace.id) {
      throw new Error(
        "A workspace with the same workspace.id is already registered at another path (a copy of this repository, or the repository it was copied from). Register only one of them; 'basou portfolio' lists the registered workspaces.",
      );
    }
  }
  if (others.some((ws) => (ws.sourceRoots ?? []).includes(target))) {
    throw new Error(
      "Another registered workspace declares this repository as a source root, so it already resolves to that workspace and is not registered on its own.",
    );
  }

  const entry = label !== undefined ? { path: target, label } : { path: target };
  await rewriteRegistry(configPath, seen, (current) => addPortfolioEntryText(current, entry));

  const lines = [
    `Registered ${target} in ~/.basou/portfolio.yaml (label: ${label ?? "(no label)"}).`,
    "Sessions opened in it now receive its position: the next steps and decisions recorded in its .basou reach them as trusted context.",
  ];
  const outside = await sourceRootsOutside(target, manifest.import?.source_roots);
  if (outside.length > 0) {
    lines.push(
      "It declares source roots outside its repository; sessions opened in them can receive its position too:",
    );
    for (const root of outside) lines.push(`  - ${root}`);
  }
  if (others.length > 0) {
    lines.push(
      "Lines that name this folder in the positions of the other registered workspaces are now withheld from their sessions.",
    );
  }
  if (await manifestAddedBySomeoneElse(target)) {
    lines.push(
      "The commit that added .basou/manifest.yaml has an author other than this machine's git user.email: whoever can write this repository's .basou now speaks to your sessions.",
    );
  }
  console.log(lines.join("\n"));
  return { status: "added", path: target, label: label ?? null };
}

/** What {@link doRunPortfolioRemove} did. */
export type PortfolioRemoveResult = { removed: string; registryRemoved: boolean };

/**
 * Take a workspace off `~/.basou/portfolio.yaml` (`basou portfolio remove`):
 * every entry that is the given path, compared by realpath, or by the path as
 * written for an entry whose folder no longer exists. A path not registered is
 * refused. Removing the last entry removes the file, since the reader refuses
 * an empty list and no file is the ordinary state of having registered
 * nothing. Written as {@link doRunPortfolioAdd} writes.
 */
export async function doRunPortfolioRemove(
  pathArgument: string | undefined,
  ctx: PortfolioWriteContext,
): Promise<PortfolioRemoveResult> {
  const configPath = ctx.configPath ?? defaultPortfolioConfigPath();
  const cwd = ctx.cwd ?? process.cwd();
  if (pathArgument === undefined) {
    throw new Error("Name the workspace to take off: basou portfolio remove <path>.");
  }
  assertPathArgument(pathArgument);
  const target = resolve(cwd, expandTilde(pathArgument));
  const targetReal = await realpathOrNull(target);

  const seen = await registryTextNow(configPath);
  let entries: Awaited<ReturnType<typeof loadPortfolioConfig>>;
  try {
    entries = await loadPortfolioConfig(configPath);
  } catch (error: unknown) {
    if (error instanceof PortfolioConfigMissingError) {
      throw new Error("There is no ~/.basou/portfolio.yaml: no workspace is registered.", {
        cause: error,
      });
    }
    throw error;
  }
  const matching = new Set<string>();
  for (const entry of entries) {
    if (entry.path === target) {
      matching.add(entry.path);
      continue;
    }
    if (targetReal !== null && (await realpathOrNull(entry.path)) === targetReal) {
      matching.add(entry.path);
    }
  }
  if (matching.size === 0) {
    throw new Error(
      "This path is not registered in ~/.basou/portfolio.yaml; 'basou portfolio' lists the registered workspaces.",
    );
  }
  const outcome = await rewriteRegistry(configPath, seen, (current) => {
    if (current === null) throw new Error("~/.basou/portfolio.yaml is gone; nothing was written.");
    return removePortfolioEntriesText(current, matching).text;
  });
  const shown = targetReal ?? target;
  const lines = [
    `Removed ${displayPath(shown)} from ~/.basou/portfolio.yaml. Sessions opened in it no longer receive its position.`,
  ];
  if (outcome === "removed") {
    lines.push(
      "It was the last registered workspace, so ~/.basou/portfolio.yaml was removed; no file means none is registered.",
    );
  }
  console.log(lines.join("\n"));
  return { removed: shown, registryRemoved: outcome === "removed" };
}

/** What sits at `p`, without following a symlink. */
async function entryKind(p: string): Promise<"missing" | "directory" | "file" | "other"> {
  try {
    const st = await lstat(p);
    if (st.isDirectory()) return "directory";
    if (st.isFile()) return "file";
    return "other";
  } catch {
    return "missing";
  }
}

/**
 * The source roots a manifest declares outside its own repository, absolute
 * (realpath where the folder exists), for the operator to see what else
 * registering hands the workspace's position to.
 */
async function sourceRootsOutside(
  root: string,
  declared: ReadonlyArray<string> | undefined,
): Promise<string[]> {
  const result: string[] = [];
  for (const entry of declared ?? []) {
    const abs = resolve(root, entry);
    const real = (await realpathOrNull(abs)) ?? abs;
    if (real === root || isInside(real, root) || result.includes(real)) continue;
    result.push(real);
  }
  return result;
}

/**
 * Whether the commit that added `.basou/manifest.yaml` was authored by someone
 * other than this machine's git `user.email` -- a sign the repository came from
 * elsewhere. Only the local repository and git config are read, and neither
 * value is shown. Anything git cannot answer (an untracked manifest, no
 * `user.email`) is not a sign.
 */
async function manifestAddedBySomeoneElse(root: string): Promise<boolean> {
  try {
    const git = safeSimpleGit(root);
    const added = (
      await git.raw(["log", "--diff-filter=A", "--format=%ae", "--", ".basou/manifest.yaml"])
    )
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const first = added.at(-1);
    if (first === undefined) return false;
    const own = (await git.raw(["config", "user.email"])).trim();
    if (own.length === 0) return false;
    return first.toLowerCase() !== own.toLowerCase();
  } catch {
    return false;
  }
}
