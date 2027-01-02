import {
  assertBasouRootSafe,
  type BasouPaths,
  basouPaths,
  findErrorCode,
  loadPortfolioConfig,
  readManifest,
} from "@basou/core";
import { type Command, InvalidArgumentError } from "commander";
import { describeRolloutCounts, nodeZstd, rolloutNotes } from "../lib/codex-rollouts.js";
import { type ErrorClassifier, isVerbose, renderCliError } from "../lib/error-render.js";
import { warnIfPositionNamesOtherWorkspaces } from "../lib/foreign-workspace-warn.js";
import { warnIfObservationsRefused } from "../lib/observation-warn.js";
import {
  type ImportOutcome,
  type RefreshResult,
  refreshAll,
  reimportChangeOf,
} from "../lib/provenance-actions.js";
import { writeRefusedUnderCodex } from "../lib/record-handoff.js";
import { resolveBasouRootForCommand } from "../lib/repo-root.js";
import { droppedFileChangesText, type ImportContext, reimportFallText } from "./import.js";
import {
  DEFAULT_WATCH_INTERVAL_SEC,
  MAX_WATCH_INTERVAL_SEC,
  MIN_WATCH_INTERVAL_SEC,
  runRefreshWatch,
} from "./refresh-watch.js";

export type RefreshOptions = {
  project?: string[];
  force?: boolean;
  dryRun?: boolean;
  json?: boolean;
  /** Refresh every workspace in `~/.basou/portfolio.yaml` instead of just the cwd's. */
  portfolio?: boolean;
  /** Run as a long-lived watcher: re-import when the native logs change. */
  watch?: boolean;
  /** Poll interval in seconds for `--watch` (default {@link DEFAULT_WATCH_INTERVAL_SEC}). */
  interval?: number;
  verbose?: boolean;
};

/** Commander collector: accumulate a repeatable option into an array. */
function collectPath(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** Commander parser: `--interval` is an integer count of seconds within the supported range. */
export function parseInterval(value: string): number {
  const seconds = Number(value);
  if (
    !Number.isInteger(seconds) ||
    seconds < MIN_WATCH_INTERVAL_SEC ||
    seconds > MAX_WATCH_INTERVAL_SEC
  ) {
    throw new InvalidArgumentError(
      `--interval must be an integer between ${MIN_WATCH_INTERVAL_SEC} and ${MAX_WATCH_INTERVAL_SEC} (seconds).`,
    );
  }
  return seconds;
}

/** Resolve after `ms`, or early when `signal` aborts (e.g. on Ctrl-C). Leaves no listener behind. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type RefreshContext = ImportContext & {
  /** Defaults to `() => new Date()`. Injectable for tests. */
  nowProvider?: () => Date;
  /** Portfolio config path for `--portfolio`; defaults to `~/.basou/portfolio.yaml`. Injectable for tests. */
  portfolioConfigPath?: string;
};

/**
 * Wire `basou refresh` onto `program`. One command that imports every adapter
 * for the project and regenerates handoff + decisions, so the dogfood loop is
 * a single invocation instead of four.
 */
export function registerRefreshCommand(program: Command): void {
  program
    .command("refresh")
    .description(
      "Import all adapters for the project and regenerate handoff + decisions in one step. " +
        "Writes only inside the workspace's .basou/ — never to a user-global file another project's tool reads " +
        "(a Codex session gets the position from the SessionStart hook; see `basou hook install codex`).",
    )
    .option(
      "--project <path>",
      "Source project path to import (repeatable; defaults to the manifest source roots, then the repository root)",
      collectPath,
      [],
    )
    .option("--force", "Re-import sessions already imported instead of skipping")
    .option("--dry-run", "Preview imports and skip writing handoff / decisions")
    .option("--json", "Output the result as JSON")
    .option(
      "--portfolio",
      "Refresh every workspace listed in ~/.basou/portfolio.yaml (each with its own source roots)",
    )
    .option(
      "--watch",
      "Keep running: re-import + regenerate when the native logs change (Ctrl-C to stop)",
    )
    .option(
      "--interval <seconds>",
      `Poll interval for --watch, in seconds (default ${DEFAULT_WATCH_INTERVAL_SEC}, min ${MIN_WATCH_INTERVAL_SEC})`,
      parseInterval,
    )
    .option("-v, --verbose", "Show error causes")
    .action(async (options: RefreshOptions) => {
      await runRefresh(options);
    });
}

/**
 * Programmatic entry that owns `process.exitCode`. Tests should prefer
 * {@link doRunRefresh}, which returns the structured result.
 */
export async function runRefresh(options: RefreshOptions, ctx: RefreshContext = {}): Promise<void> {
  try {
    if (options.portfolio === true) {
      await doRunRefreshPortfolio(options, ctx);
    } else if (options.watch === true) {
      await doRunRefreshWatch(options, ctx);
    } else {
      await doRunRefresh(options, ctx);
    }
  } catch (error: unknown) {
    renderCliError(error, {
      verbose: isVerbose(options),
      classifiers: [refusedUnderCodexClassifier],
    });
    process.exitCode = 1;
  }
}

/**
 * A refresh that Codex's sandbox stops ends at the first file it writes, in
 * words that say nothing of the sandbox ("Failed to acquire lock"). Say what
 * stopped it, and that it costs nothing: unlike a record a command could not
 * make, all a refresh writes can be made again.
 */
const refusedUnderCodexClassifier: ErrorClassifier = {
  match: (error) => writeRefusedUnderCodex(error) !== undefined,
  additionalLines: (error) => [
    `Not refreshed: this command may not write to the workspace's store (${writeRefusedUnderCodex(error)}), which Codex's sandbox usually keeps commands from.`,
    "No record is lost by this. A refresh only reads the tools' own session logs and the records already in the store, and the next one that may write there, in another session or run by the user, catches up. In this turn, do not run it again and do not ask for wider access.",
  ],
};

/**
 * `basou refresh --portfolio`: refresh every workspace in
 * `~/.basou/portfolio.yaml` in one invocation, so the cross-repo orientation in
 * `basou view --portfolio` can be trusted as current without nine manual
 * refreshes. Best-effort: one workspace failing to refresh is reported and
 * skipped, the rest continue, and the process exits non-zero if any failed.
 */
export async function doRunRefreshPortfolio(
  options: RefreshOptions,
  ctx: RefreshContext,
): Promise<void> {
  if (options.watch === true) throw new Error("--portfolio cannot be combined with --watch.");
  if (options.project !== undefined && options.project.length > 0) {
    throw new Error(
      "--portfolio refreshes each workspace with its own source roots; remove --project.",
    );
  }

  const workspaces = await loadPortfolioConfig(ctx.portfolioConfigPath);
  const rollup: Array<
    | { label: string; path: string; status: "ok"; result: RefreshResult }
    | { label: string; path: string; status: "failed"; error: string }
  > = [];
  let refused: Error | undefined;

  for (const ws of workspaces) {
    const label = ws.label ?? ws.path;
    try {
      const { result, paths } = await computeRefresh(
        { ...options, portfolio: false },
        { ...ctx, cwd: ws.path },
      );
      rollup.push({ label, path: ws.path, status: "ok", result });
      if (options.json !== true) {
        console.log(`\n## ${label} (${ws.path})`);
        printRefreshSummary(result, zstdAvailableIn(ctx));
      }
      await warnPosition(paths, result, ctx);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      rollup.push({ label, path: ws.path, status: "failed", error: message });
      if (error instanceof Error && refusedUnderCodexClassifier.match(error)) refused ??= error;
      if (options.json !== true) {
        console.log(`\n## ${label} (${ws.path})`);
        console.log(`  failed: ${message}`);
      }
    }
  }

  if (options.json === true) {
    console.log(JSON.stringify({ portfolio: true, workspaces: rollup }));
  } else {
    const failed = rollup.filter((r) => r.status === "failed").length;
    const ok = rollup.length - failed;
    console.log(
      `\nportfolio: ${ok}/${rollup.length} refreshed${failed > 0 ? `, ${failed} failed` : ""}.`,
    );
  }
  // Once for all of them: what keeps the command from one store keeps it from most.
  if (refused !== undefined) {
    for (const line of refusedUnderCodexClassifier.additionalLines(refused)) console.error(line);
  }
  if (rollup.some((r) => r.status === "failed")) process.exitCode = 1;
}

/**
 * `basou refresh --watch`: resolve + validate, then run the polling watcher
 * until SIGINT / SIGTERM. Startup failures (bad combo, no workspace, failed
 * initial refresh) propagate and exit non-zero; a steady-state cycle failure is
 * logged inside the loop and the watcher keeps running.
 */
export async function doRunRefreshWatch(
  options: RefreshOptions,
  ctx: RefreshContext,
): Promise<void> {
  if (options.dryRun === true) throw new Error("--watch cannot be combined with --dry-run.");
  if (options.json === true) throw new Error("--watch cannot be combined with --json.");
  if (options.force === true) throw new Error("--watch cannot be combined with --force.");

  const cwd = ctx.cwd ?? process.cwd();
  const repositoryRoot = await resolveBasouRootForCommand(cwd, "refresh");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);

  // Once, when the watcher starts, rather than on every cycle.
  await warnIfObservationsRefused(paths);
  const intervalMs = (options.interval ?? DEFAULT_WATCH_INTERVAL_SEC) * 1000;
  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    await runRefreshWatch({
      // Watch from a workspace view: import from the resolved planning repo, not
      // the raw (non-git) view cwd — mirrors the redirect in computeRefresh.
      ctx: { ...ctx, cwd: repositoryRoot },
      paths,
      intervalMs,
      importOptions:
        options.project !== undefined && options.project.length > 0
          ? { project: options.project }
          : {},
      now: () => ctx.nowProvider?.() ?? new Date(),
      signal: controller.signal,
      sleep: abortableSleep,
      log: (line) => console.log(line),
    });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

/**
 * Resolve the workspace and run the shared refresh pipeline, returning the
 * {@link RefreshResult} and resolved {@link BasouPaths} without printing. Shared
 * by {@link doRunRefresh} and the per-workspace loop in
 * {@link doRunRefreshPortfolio}.
 */
async function computeRefresh(
  options: RefreshOptions,
  ctx: RefreshContext,
): Promise<{ result: RefreshResult; paths: BasouPaths }> {
  const cwd = ctx.cwd ?? process.cwd();
  const repositoryRoot = await resolveBasouRootForCommand(cwd, "refresh");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);

  // Before anything is imported, so a refresh that imports sessions and then
  // fails has still said why they hold no observed files. The import inside
  // refresh prints this too, but refresh keeps an import's stderr to itself.
  await warnIfObservationsRefused(paths);
  const nowIso = (ctx.nowProvider?.() ?? new Date()).toISOString();
  const result = await refreshAll({
    options: {
      ...(options.project !== undefined && options.project.length > 0
        ? { project: options.project }
        : {}),
      ...(options.force === true ? { force: true } : {}),
      ...(options.dryRun === true ? { dryRun: true } : {}),
    },
    // Import from the resolved repo root, not the raw cwd: a workspace-view cwd
    // redirects to its planning repo, and the import must run there too.
    ctx: { ...ctx, cwd: repositoryRoot },
    paths,
    nowIso,
  });
  return { result, paths };
}

/**
 * Pure runner: resolves the workspace, runs the shared refresh pipeline, and
 * prints a summary (or JSON). Returns the {@link RefreshResult} so the same
 * pipeline can be exercised by tests and reused by the view server.
 */
export async function doRunRefresh(
  options: RefreshOptions,
  ctx: RefreshContext,
): Promise<RefreshResult> {
  const { result, paths } = await computeRefresh(options, ctx);
  // Nothing is written to the user-global Codex face (~/.codex/AGENTS.md) any
  // more: a position reaches Codex through the SessionStart hook, which computes
  // it from the session's own cwd at session start and stores nothing. The
  // `codexChannel` field stays on the JSON result for one release so a consumer
  // that read it learns the channel is retired rather than seeing the key vanish,
  // and a manifest that still declares the retired opt-in is told, once per
  // refresh, that the declaration no longer does anything.
  const reported: RefreshResult = { ...result, codexChannel: { status: "retired" } };
  if (options.json === true) {
    console.log(JSON.stringify(reported));
  } else {
    printRefreshSummary(result, zstdAvailableIn(ctx));
    const line = await retiredChannelNotice(paths);
    if (line !== null) console.log(line);
  }
  await warnPosition(paths, result, ctx);
  return reported;
}

/**
 * Advisory content check on the position this refresh just regenerated: warn
 * when it names another registered workspace. Read back from the file rather
 * than threaded through the refresh result, so the check stays out of the JSON
 * contract and nothing but this warning depends on it. Printed on stderr — it
 * must not land inside the position it is reporting on, nor break `--json`.
 * Silent under `--dry-run`, which regenerates nothing.
 */
async function warnPosition(
  paths: BasouPaths,
  result: RefreshResult,
  ctx: RefreshContext,
): Promise<void> {
  if (result.orientation.status !== "generated") return;
  await warnIfPositionNamesOtherWorkspaces({
    paths,
    configPath: ctx.portfolioConfigPath,
  });
}

/**
 * The one line a workspace still declaring `channels.codex` gets. It states the
 * fact (the declaration is ignored) and where the position now comes from; it
 * does not tell the reader to edit the manifest. Silent for a workspace that
 * never declared the key, or declared it false (which never did anything). Best-effort: an unreadable manifest here — which
 * `computeRefresh` would already have failed on — yields no line.
 */
async function retiredChannelNotice(paths: BasouPaths): Promise<string | null> {
  try {
    const manifest = await readManifest(paths);
    if (manifest.channels?.codex !== true) return null;
    return "codex channel: retired — the manifest's channels.codex is ignored; a Codex session now receives this workspace's position from the SessionStart hook (see `basou hook status codex`), and nothing is written to the user-global ~/.codex/AGENTS.md";
  } catch {
    return null;
  }
}

function describeImport(outcome: ImportOutcome): string {
  if (outcome.status === "skipped") {
    return `${outcome.adapter}: skipped (${outcome.reason})`;
  }
  const verb = outcome.dryRun ? "would import" : "imported";
  const parts = [`${outcome.importedCount} session(s)`, `${outcome.eventTotal} events`];
  if (outcome.reimportedCount > 0) {
    // What the re-import took out sits beside it, so a count that fell after
    // this refresh can be told why without the views it overwrote.
    const notes = [
      outcome.droppedCopiesCount > 0
        ? `${outcome.droppedCopiesCount} without records copied from an older transcript`
        : null,
      droppedFileChangesText(outcome.droppedFileChangesCount),
      reimportFallText(reimportChangeOf(outcome) ?? { decisions: 0, outputTokens: 0 }),
    ].filter((n) => n !== null);
    parts.push(
      `${outcome.reimportedCount} re-imported${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`,
    );
  }
  if (outcome.replacedCount > 0) parts.push(`${outcome.replacedCount} replaced`);
  if (outcome.skippedAlreadyImported > 0)
    parts.push(`${outcome.skippedAlreadyImported} already imported`);
  if (outcome.skippedLegacyUntracked > 0) parts.push(`${outcome.skippedLegacyUntracked} legacy`);
  // Report EVERY discovered-but-dropped source, not just the benign
  // already-imported ones. A source the adapter could derive nothing from ("no
  // actions") is indistinguishable from "nothing new happened" when it is
  // hidden, which is how a vendor log-format change stayed invisible: refresh
  // kept reporting a quiet, healthy-looking line while whole sessions were
  // being discarded. `basou import <adapter>` has always printed these; refresh
  // now matches it, so a silent drop cannot read as an up-to-date workspace.
  if (outcome.skippedNoAction > 0) parts.push(`${outcome.skippedNoAction} with no actions`);
  if (outcome.skippedDecreased > 0) parts.push(`${outcome.skippedDecreased} shrank`);
  if (outcome.skippedDuplicate > 0) parts.push(`${outcome.skippedDuplicate} duplicated`);
  if (outcome.skippedUnverifiable > 0)
    parts.push(`${outcome.skippedUnverifiable} unverifiable (run 'basou verify')`);
  return `${outcome.adapter}: ${verb} ${parts.join(", ")}`;
}

/** Whether the Codex import this refresh ran could decompress a compressed rollout. */
function zstdAvailableIn(ctx: RefreshContext): boolean {
  return (ctx.zstd !== undefined ? ctx.zstd : nodeZstd()) !== null;
}

/**
 * The Codex outcome's rollout counts and what needs saying about them, one
 * line each; none for an outcome that carries no counts.
 */
function describeRollouts(outcome: ImportOutcome, zstdAvailable: boolean): string[] {
  if (outcome.status !== "ran" || outcome.rollouts === undefined) return [];
  return [
    `${outcome.adapter} rollouts: ${describeRolloutCounts(outcome.rollouts)}`,
    ...rolloutNotes(outcome.rollouts, zstdAvailable).map((note) => `${outcome.adapter}: ${note}`),
  ];
}

/**
 * Print the refresh summary. `zstdAvailable` is whether the Node.js the Codex
 * import ran on has zstd, which decides how a rollout that could not be read is
 * explained; it defaults to this Node.js's.
 */
export function printRefreshSummary(
  result: RefreshResult,
  zstdAvailable: boolean = nodeZstd() !== null,
): void {
  console.log(describeImport(result.claudeCode));
  console.log(describeImport(result.codex));
  for (const line of describeRollouts(result.codex, zstdAvailable)) console.log(line);
  if (result.handoff.status === "generated") {
    console.log(
      `handoff: regenerated (sessions: ${result.handoff.sessionCount}, decisions: ${result.handoff.decisionCount})`,
    );
  } else {
    console.log(`handoff: skipped (${result.handoff.reason})`);
  }
  if (result.decisions.status === "generated") {
    if (result.decisions.decisionCount === 0) {
      // "regenerated (0)" read as success while the decision provenance was in
      // fact empty. State the count plainly, and when there are captured sessions
      // but no decisions, point at the capture path. Wording is cause-neutral and
      // adapter-blind on purpose (we only know the aggregate session count here):
      // "none auto-recorded" is true whether codex carries no approval-question
      // signal to derive from, or a Claude Code run simply made no decisions.
      // The pointer names `basou decision capture` (the batch path the in-loop
      // agent uses to record a session's conversational decisions at once)
      // rather than the single-shot `basou decision record`.
      const hasSessions = result.handoff.status === "generated" && result.handoff.sessionCount > 0;
      console.log(
        hasSessions
          ? "decisions: 0 (none auto-recorded from these sessions; capture any made with 'basou decision capture')"
          : "decisions: 0",
      );
    } else {
      console.log(`decisions: regenerated (${result.decisions.decisionCount})`);
    }
  } else {
    console.log(`decisions: skipped (${result.decisions.reason})`);
  }
  if (result.orientation.status === "generated") {
    console.log(
      `orientation: regenerated (in-flight: ${result.orientation.inFlightTaskCount}, pending approvals: ${result.orientation.pendingApprovalsCount}, suspect: ${result.orientation.suspectCount})`,
    );
  } else {
    console.log(`orientation: skipped (${result.orientation.reason})`);
  }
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
