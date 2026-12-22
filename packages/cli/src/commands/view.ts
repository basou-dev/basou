import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import {
  assertBasouRootSafe,
  type BoardLiveMeasurement,
  basouPaths,
  defaultPortfolioConfigPath,
  findErrorCode,
  loadPortfolioConfig,
  type Manifest,
  type PortfolioWorkspace,
  readManifest,
} from "@basou/core";
import { type Command, InvalidArgumentError } from "commander";
import { isVerbose, renderCliError } from "../lib/error-render.js";
import { checkPortfolioCoverage, formatCoverageReport } from "../lib/portfolio-coverage.js";
import {
  checkDeclaredFolders,
  checkPortfolioSafety,
  formatDeclarationNotes,
  formatSafetyReport,
} from "../lib/portfolio-safety.js";
import { resolveBasouRootForCommand } from "../lib/repo-root.js";
import {
  type RemoteUrlResolver,
  startViewServer,
  type ViewBoard,
  type ViewServerDeps,
  type ViewServerHandle,
  type WorkspaceEntry,
} from "../lib/view-server.js";
import { DEFAULT_BOARD_PATH, measureLiveBoard } from "./board.js";
import type { ImportContext } from "./import.js";

const DEFAULT_PORT = 4319;

export type ViewOptions = {
  port?: number;
  open?: boolean;
  verbose?: boolean;
  /** Read `~/.basou/portfolio.yaml` and serve every listed workspace. */
  portfolio?: boolean;
  /** Ad-hoc workspace paths (repeatable); resolved against the cwd. Implies portfolio mode. */
  workspace?: string[];
  /**
   * Run the read-only preflight and exit (no server): the portfolio safety
   * check always, plus the capture-coverage report in portfolio mode. Only
   * safety findings set the exit code; coverage is informational.
   */
  check?: boolean;
  /** Skip the portfolio safety preflight on start (not recommended). */
  skipSafetyCheck?: boolean;
};

export type ViewContext = {
  /** Defaults to `process.cwd()`. Injectable for tests. */
  cwd?: string;
  /** Defaults to `() => new Date()`. Injectable for tests. */
  nowProvider?: () => Date;
  /** Override the `~/.claude/projects` root used by imports. */
  claudeProjectsDir?: string;
  /** Override the `~/.codex/sessions` root used by imports. */
  codexSessionsDir?: string;
  /** Override how the browser is opened (tests pass a no-op). */
  openBrowser?: (url: string) => void;
  /** Resolves the keep-alive wait, so tests can stop the server without a signal. */
  signal?: AbortSignal;
  /** Called once the server is listening, with its handle (for tests). */
  onListening?: (handle: ViewServerHandle) => void;
  /** Override the portfolio config path (tests). */
  portfolioConfigPath?: string;
  /** Override the live roster remote-URL resolver (tests); defaults to core's tryRemoteUrl. */
  remoteUrlOf?: RemoteUrlResolver;
};

function parsePort(value: string): number {
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new InvalidArgumentError("Port must be an integer between 1 and 65535.");
  }
  return port;
}

/**
 * Commander collector: accumulate a repeatable option into an array. Commander
 * passes `undefined` as `previous` on the first occurrence (no option default),
 * so default it to `[]` rather than spreading `undefined`.
 */
function collectPath(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/**
 * Wire `basou view` onto `program`. Starts a localhost-only web UI for
 * browsing provenance and running imports / regeneration by clicking. With
 * `--portfolio` / `--workspace` it serves several workspaces side by side.
 */
export function registerViewCommand(program: Command): void {
  program
    .command("view")
    .description("Open a local web UI to browse provenance and run imports (localhost only)")
    .option("--port <number>", "Port to listen on (default 4319)", parsePort)
    .option("--no-open", "Do not open the browser automatically")
    .option(
      "--portfolio",
      "Serve every workspace listed in ~/.basou/portfolio.yaml (cross-repo orientation)",
    )
    .option(
      "--workspace <path>",
      "Workspace repo path to include (repeatable; implies portfolio mode; resolved against the cwd)",
      collectPath,
    )
    .option(
      "--check",
      "Run the read-only preflight and exit (no server): the portfolio safety check, plus — in portfolio mode — a capture-coverage report of session logs no registered workspace imports",
    )
    .option("--skip-safety-check", "Skip the portfolio safety preflight on start (not recommended)")
    .option("-v, --verbose", "Show error causes")
    .action(async (options: ViewOptions) => {
      await runView(options);
    });
}

/** Programmatic entry that owns `process.exitCode`. Tests prefer {@link doRunView}. */
export async function runView(options: ViewOptions, ctx: ViewContext = {}): Promise<void> {
  try {
    await doRunView(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

/**
 * Pure runner: resolve the workspace(s), start the server, open the browser, and
 * keep running until SIGINT / SIGTERM (or an injected abort signal). The
 * server is always closed on the way out.
 */
export async function doRunView(options: ViewOptions, ctx: ViewContext): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const workspaceFlags = options.workspace ?? [];
  const isPortfolio = workspaceFlags.length > 0 || options.portfolio === true;
  // `--portfolio` alone loads every entry of ~/.basou/portfolio.yaml; adding
  // `--workspace` replaces the registry with the named paths.
  const isWholeRegistry = options.portfolio === true && workspaceFlags.length === 0;

  const deps = isPortfolio
    ? await buildPortfolioDeps(workspaceFlags, ctx, cwd)
    : await buildSingleDeps(ctx, cwd);

  // --check: run the read-only preflight(s) and exit (no server).
  if (options.check === true) {
    const result = await checkPortfolioSafety(deps.workspaces);
    for (const line of formatSafetyReport(result)) console.log(line);
    // Capture coverage runs only when the workspace set IS the registry —
    // `--portfolio` with no `--workspace` flag. The report's claim is "no
    // REGISTERED workspace imports this", and only the whole registry can tell
    // that from "not this one": with ad-hoc `--workspace` paths
    // `buildPortfolioDeps` replaces the registry, so every other registered
    // workspace's logs would be reported as imported by nothing. Single mode is
    // excluded for the same reason. Reported after the safety report and never
    // touching the exit code — a coverage gap is provenance not collected, not
    // a write risk.
    if (isWholeRegistry) {
      // The declared folders that resolve to no workspace are a matter of the
      // whole registry, as resolution is: a note each, never a finding.
      const notes = formatDeclarationNotes(
        await checkDeclaredFolders(ctx.portfolioConfigPath ?? defaultPortfolioConfigPath()),
      );
      if (notes.length > 0) {
        console.log("");
        for (const line of notes) console.log(line);
      }
      const coverage = await checkPortfolioCoverage(deps.workspaces, {
        ...(ctx.claudeProjectsDir !== undefined
          ? { claudeProjectsDir: ctx.claudeProjectsDir }
          : {}),
        ...(ctx.codexSessionsDir !== undefined ? { codexSessionsDir: ctx.codexSessionsDir } : {}),
        ...(ctx.portfolioConfigPath !== undefined
          ? { portfolioConfigPath: ctx.portfolioConfigPath }
          : {}),
        now: nowProviderOf(ctx)(),
      });
      console.log("");
      for (const line of formatCoverageReport(coverage)) console.log(line);
    }
    if (result.findings.length > 0) process.exitCode = 1;
    return;
  }

  // Portfolio start auto-gates on the preflight. A footprint / overlap means a
  // monitored repo has (or would get) a `.basou/` — an irreversible write risk —
  // so the server is NOT started. An `unverifiable` item (e.g. an unreadable
  // manifest) or a `redundant` entry (a duplicate card) cannot cause a write
  // through the read-only view, so they are warned about but do not block;
  // `basou view --check` flags them strictly. `--skip-safety-check` overrides
  // the abort entirely.
  if (deps.mode === "portfolio" && options.skipSafetyCheck !== true) {
    const result = await checkPortfolioSafety(deps.workspaces);
    const blocking = result.findings.filter((f) => f.kind === "footprint" || f.kind === "overlap");
    if (blocking.length > 0) {
      for (const line of formatSafetyReport(result)) console.error(line);
      throw new Error(
        "Portfolio safety preflight failed (see findings above). Fix the monitored repos, or re-run with --skip-safety-check to override.",
      );
    }
    if (result.findings.length > 0) {
      console.error(
        `Portfolio safety: ${result.findings.length} non-blocking finding(s) — the read-only view will still open; run 'basou view --check' for detail.`,
      );
    }
  }

  const port = options.port ?? DEFAULT_PORT;
  const handle = await startListening(port, deps);

  // Everything past listen runs under try/finally so a throw from the browser
  // launch or the onListening callback still closes the server.
  try {
    console.log(`basou view running at ${handle.url}`);
    if (deps.mode === "portfolio") {
      console.log(`Portfolio mode: ${deps.workspaces.length} workspace(s).`);
    }
    console.log(
      "Localhost only, no authentication. Do not expose this port beyond your machine. Press Ctrl+C to stop.",
    );

    if (options.open !== false) {
      openInBrowser(handle.url, ctx.openBrowser);
    }
    ctx.onListening?.(handle);

    await waitForShutdown(ctx.signal);
  } finally {
    await handle.close();
  }
}

/**
 * Single-workspace mode: resolve the cwd's workspace (a git repo, or the repo a
 * workspace view or a portfolio member resolves to) and serve it alone.
 */
async function buildSingleDeps(ctx: ViewContext, cwd: string): Promise<ViewServerDeps> {
  const repositoryRoot = await resolveBasouRootForCommand(cwd, "view");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);
  const built = await buildWorkspaceEntry(repositoryRoot, ctx);
  // Its one workspace has a board page even when the manifest cannot be read:
  // no records (they need the manifest to declare the repo private), and the
  // measurement on the spot, which says what it could not measure.
  const entry: WorkspaceEntry =
    built.board !== undefined
      ? built
      : { ...built, board: { why: "no_board" }, boardLive: liveBoardOf(repositoryRoot, ctx) };
  return {
    workspaces: [entry],
    mode: "single",
    nowProvider: nowProviderOf(ctx),
    ...(ctx.remoteUrlOf !== undefined ? { remoteUrlOf: ctx.remoteUrlOf } : {}),
  };
}

// The board page's measurement of the workspace as it is now, for a workspace
// with no record to draw (and on request for one with records). It writes
// nothing, so unlike the records it needs no private anchor. Requests that
// arrive while one is measuring share its result rather than measuring again.
function liveBoardOf(root: string, ctx: ViewContext): () => Promise<BoardLiveMeasurement> {
  return sharedWhileRunning(() =>
    measureLiveBoard(root, {
      ...(ctx.nowProvider !== undefined ? { nowProvider: ctx.nowProvider } : {}),
      ...(ctx.claudeProjectsDir !== undefined ? { claudeProjectsDir: ctx.claudeProjectsDir } : {}),
      ...(ctx.codexSessionsDir !== undefined ? { codexSessionsDir: ctx.codexSessionsDir } : {}),
    }),
  );
}

/**
 * Share one run of `run` among the calls made while it runs: such a call gets
 * that run's result, and a call after it settles starts another.
 */
export function sharedWhileRunning<T>(run: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | null = null;
  return () => {
    running ??= run().finally(() => {
      running = null;
    });
    return running;
  };
}

// Where the board page reads records from: beside the default board.yaml,
// which `basou board` reads only when the manifest declares the workspace's
// own repo private. There is no flag to point elsewhere: the board page is a
// local UI, not a guaranteed surface, so it reads only where basou board does
// by default. The page is drawn from the records; the board.yaml as it is now
// is not read.
function viewBoardOf(root: string, manifest: Manifest): ViewBoard {
  const own = manifest.repos?.find((repo) => repo.path === ".");
  if (own?.visibility !== "private") return { why: "no_board" };
  return { recordsDir: join(root, dirname(DEFAULT_BOARD_PATH), "records") };
}

/**
 * Portfolio mode: serve several workspaces. Sources are the explicit
 * `--workspace` flags (resolved against the cwd) or, absent those,
 * `~/.basou/portfolio.yaml`. No git check and no "initialized" assertion — a
 * missing / uninitialized path becomes a degraded card rather than an error.
 */
async function buildPortfolioDeps(
  workspaceFlags: string[],
  ctx: ViewContext,
  cwd: string,
): Promise<ViewServerDeps> {
  const specs: PortfolioWorkspace[] =
    workspaceFlags.length > 0
      ? workspaceFlags.map((p) => ({ path: resolve(cwd, p) }))
      : await loadPortfolioConfig(ctx.portfolioConfigPath);

  const entries: WorkspaceEntry[] = [];
  const seenPath = new Set<string>();
  const seenKey = new Set<string>();
  for (const spec of specs) {
    const repoRoot = resolve(spec.path);
    if (seenPath.has(repoRoot)) continue;
    seenPath.add(repoRoot);
    const entry = await buildWorkspaceEntry(repoRoot, ctx, spec.label);
    let key = entry.key;
    for (let n = 1; seenKey.has(key); n++) key = `${entry.key}-${n}`;
    seenKey.add(key);
    entries.push({ ...entry, key });
  }
  if (entries.length === 0) throw new Error("No workspaces to show.");
  return {
    workspaces: entries,
    mode: "portfolio",
    nowProvider: nowProviderOf(ctx),
    ...(ctx.remoteUrlOf !== undefined ? { remoteUrlOf: ctx.remoteUrlOf } : {}),
  };
}

/**
 * Build one workspace entry from a repo root. Reads the manifest best-effort for
 * a stable key (workspace id) and label; an unreadable manifest yields a
 * degraded entry keyed by a path hash (never the path itself, to stay pathless).
 */
async function buildWorkspaceEntry(
  repoRoot: string,
  ctx: ViewContext,
  labelOverride?: string,
): Promise<WorkspaceEntry> {
  const paths = basouPaths(repoRoot);
  const importCtx: ImportContext = {
    cwd: repoRoot,
    ...(ctx.claudeProjectsDir !== undefined ? { claudeProjectsDir: ctx.claudeProjectsDir } : {}),
    ...(ctx.codexSessionsDir !== undefined ? { codexSessionsDir: ctx.codexSessionsDir } : {}),
  };
  try {
    const manifest = await readManifest(paths);
    // Its board, in single mode and in a portfolio alike: a portfolio's board
    // page is opened for one workspace, and its cards carry no board figures.
    return {
      key: manifest.workspace.id,
      label: labelOverride ?? manifest.workspace.name,
      paths,
      repoRoot,
      importCtx,
      initialized: true,
      board: viewBoardOf(repoRoot, manifest),
      boardLive: liveBoardOf(repoRoot, ctx),
    };
  } catch (error: unknown) {
    // "YAML file not found" (ENOENT) = never initialized; anything else (parse /
    // permission error) = present but unreadable, surfaced so the card can say so.
    const notFound = error instanceof Error && error.message === "YAML file not found";
    return {
      key: `ws-${createHash("sha1").update(repoRoot).digest("hex").slice(0, 12)}`,
      label: labelOverride ?? basename(repoRoot),
      paths,
      repoRoot,
      importCtx,
      initialized: false,
      ...(notFound ? {} : { manifestError: "manifest unreadable or invalid" }),
    };
  }
}

function nowProviderOf(ctx: ViewContext): () => Date {
  return ctx.nowProvider ?? (() => new Date());
}

async function startListening(port: number, deps: ViewServerDeps): Promise<ViewServerHandle> {
  try {
    return await startViewServer({ port, deps });
  } catch (error: unknown) {
    if (findErrorCode(error, "EADDRINUSE")) {
      throw new Error(`Port ${port} is already in use. Pass --port <n> to choose another.`, {
        cause: error,
      });
    }
    throw error;
  }
}

function openInBrowser(url: string, override?: (url: string) => void): void {
  if (override !== undefined) {
    override(url);
    return;
  }
  if (process.platform !== "darwin") return; // print-only elsewhere
  try {
    const child = spawn("open", [url], { stdio: "ignore", detached: true });
    child.on("error", () => {}); // browser launch is best-effort
    child.unref();
  } catch {
    // ignore: the URL is already printed
  }
}

/** Resolve once the process is asked to stop (signal) or the injected abort fires. */
function waitForShutdown(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const cleanup = (): void => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      signal?.removeEventListener("abort", onAbort);
    };
    const onSignal = (): void => {
      cleanup();
      resolve();
    };
    const onAbort = (): void => {
      cleanup();
      resolve();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    if (signal !== undefined) {
      if (signal.aborted) {
        cleanup();
        resolve();
        return;
      }
      signal.addEventListener("abort", onAbort);
    }
  });
}

async function assertWorkspaceInitialized(basouRoot: string): Promise<void> {
  try {
    await assertBasouRootSafe(basouRoot);
  } catch (error: unknown) {
    if (findErrorCode(error, "ENOENT")) {
      throw new Error("Workspace not initialized. Run 'basou init' first.");
    }
    throw error;
  }
}
