import { existsSync } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  assertBasouRootSafe,
  type BasouPaths,
  BOARD_INIT_SAVE,
  type BoardCellChange,
  type BoardDeclaration,
  type BoardDeclarationChange,
  type BoardDiff,
  type BoardLiveMeasurement,
  type BoardMeasurement,
  type BoardNotFound,
  type BoardObservation,
  type BoardObservedChange,
  type BoardOrderAnomaly,
  type BoardPreviousRecords,
  type BoardRepo,
  basouPaths,
  boardDeclarationSnapshot,
  boardGuide,
  boardInitText,
  buildRecord,
  byCodePoint,
  diffCells,
  diffDeclarations,
  diffObserved,
  displayPath,
  effortStartOf,
  findErrorCode,
  isBoardTimeZone,
  isPushUnconfirmed,
  type Manifest,
  measureBoard,
  measureBoardLive,
  NO_PREVIOUS_RECORDS,
  parseBoardDeclaration,
  parseRecordInput,
  type RepoEntry,
  readManifest,
  readPreviousRecords,
  recordEntries,
  resolveViewLanguage,
  setEntryOf,
  shellWord,
  writeRecord,
} from "@basou/core";
import type { Command } from "commander";
import {
  isVerbose,
  printReplayWarning,
  printTaskSkip,
  renderCliError,
} from "../lib/error-render.js";
import { findForeignWorkspaceFields } from "../lib/foreign-workspace-warn.js";
import { probeStaleness } from "../lib/provenance-actions.js";
import { judgeDeclaredPush, judgeDeclaredPushFrom } from "../lib/push-destinations.js";
import { resolveBasouRootForCommand } from "../lib/repo-root.js";
import { BASOU_BUILD, BASOU_CLI_VERSION } from "../program.js";
import type { ImportContext } from "./import.js";

export type BoardMeasureOptions = {
  board?: string;
  json?: boolean;
  /** The model that will judge the board, for trigger (c) of the axis. */
  model?: string;
  verbose?: boolean;
};

export type BoardRecordOptions = {
  board?: string;
  /** Read the record's input from this file; `-`, or none, reads stdin. */
  file?: string;
  dryRun?: boolean;
  /** Record even where no repo the manifest declares private holds the records. */
  notPrivate?: boolean;
  json?: boolean;
  verbose?: boolean;
};

export type BoardGuideOptions = { verbose?: boolean };

export type BoardInitOptions = { verbose?: boolean };

export type BoardContext = {
  /** Defaults to `process.cwd()`. Injectable for tests. */
  cwd?: string;
  /** Defaults to `() => new Date()`. Injectable for tests. */
  nowProvider?: () => Date;
  /**
   * The portfolio config, read both to find a member repo's master and for
   * the portfolio section. Defaults to `~/.basou/portfolio.yaml`. Injectable
   * for tests.
   */
  portfolioConfigPath?: string;
  /** Defaults to `~/.claude/projects`. Injectable for tests. */
  claudeProjectsDir?: string;
  /** Defaults to `~/.codex/sessions`. Injectable for tests. */
  codexSessionsDir?: string;
  /**
   * Defaults to reading process.stdin to EOF. Injectable for tests so they do
   * not depend on a real stdin stream. Ignored when `--file` names a file.
   */
  readInput?: () => Promise<string>;
  /**
   * The command the guide says to call where `basou --version` is not this
   * version and build, or there is no `basou`. Defaults to the node and the
   * script running now. Injectable for tests.
   */
  basouCommand?: string;
  /**
   * The build the guide names as this basou's: the commit of its build stamp,
   * or null without one. Defaults to the build stamp's. Injectable for tests.
   */
  basouBuild?: string | null;
};

/** Where a board's declaration is read from when `--board` is not given. */
export const DEFAULT_BOARD_PATH = "board/board.yaml";

/**
 * Register `basou board`, the progress board of a workspace: a declaration
 * file (`board.yaml`) saying what to measure, and the commands that measure
 * it and record it with a judgement. Guaranteed from 1.1.0, which promoted it
 * from experimental: docs/spec/compatibility.md says what of its files and
 * its JSON is guaranteed, and docs/spec/board.md describes them.
 */
export function registerBoardCommand(program: Command): void {
  const board = program
    .command("board")
    .description("Measure and record the progress board a workspace declares in board.yaml");
  board
    .command("measure")
    .description(
      "Measure what board.yaml declares and print the result (writes nothing, sends nothing)",
    )
    .option(
      "--board <path>",
      `The board.yaml to read (default: ${DEFAULT_BOARD_PATH} in the workspace, only when the manifest declares the workspace's own repo private)`,
    )
    .option("--json", "Output the measurement as JSON")
    .option(
      "--model <name>",
      "The model that will judge the board, to tell whether it is not the one that reviewed the axis last",
    )
    .option("-v, --verbose", "Show error causes")
    .addHelpText(
      "after",
      `
For a board.yaml, the last record in the records/ beside it is the previous
one, and the result says what moved since it.

Exit codes: 0 when everything was measured; not 0 (1 today) when something
could not be measured (the result is still printed, with null for what is
missing and a reason under not_found), or when the declaration or the
manifest cannot be read (nothing is printed on stdout). Any value but 0 is a
failure (docs/spec/compatibility.md, Exit codes).`,
    )
    .action(async (options: BoardMeasureOptions) => {
      await runBoardMeasure(options);
    });
  board
    .command("record")
    .description(
      "Measure the board again and record it with a judgement of it, in records/ beside board.yaml",
    )
    .option(
      "--board <path>",
      `The board.yaml to read, a file of that name (default: ${DEFAULT_BOARD_PATH} in the workspace, only when the manifest declares the workspace's own repo private)`,
    )
    .option("--file <path>", "Read the record's input (JSON) from a file; - or none reads stdin")
    .option("--dry-run", "Check the input and measure again, but write nothing")
    .option(
      "--not-private",
      "Record even when no repo the manifest declares private holds records/, or the one that does is not known to push where its `push_to` says (a record holds what the trail holds)",
    )
    .option("--json", "Output the result as JSON")
    .option("-v, --verbose", "Show error causes")
    .addHelpText(
      "after",
      `
The input is a JSON object: measure_digest (the digest of the measurement the
judgement saw), observed (exactly the observations the board declares, when it
declares any), cells (every lane at every stage), prose, judged_by and
axis_review. The board is measured again, and nothing is written when the
digest differs (it covers board.yaml as read). Records are never written
under a .basou/ directory. Exit codes: 0 when the record was written, or with
--dry-run when everything checked out (nothing is written then); not 0 (1
today) when it was refused (nothing is written; the reasons are on stderr).
Any value but 0 is a failure (docs/spec/compatibility.md, Exit codes).`,
    )
    .action(async (options: BoardRecordOptions) => {
      await runBoardRecord(options);
    });
  board
    .command("guide")
    .description(
      "Print the steps an agent follows to judge the board and record it (writes nothing, sends nothing)",
    )
    .option("-v, --verbose", "Show error causes")
    .addHelpText(
      "after",
      `
The steps are filled in with this workspace's board (${DEFAULT_BOARD_PATH},
read only when the manifest declares the workspace's own repo private): where
it is and its last record, the commands that measure, observe, record and show
it, what each stage is judged by, and the record's input to fill in, with the
previous record's state of each cell beside it. With no board declared yet, it
says how to declare one. The text is for an agent to read; its shape may change
at any release. Exit codes: 0 when the steps were printed; not 0 (1 today)
when the workspace, its manifest or its board.yaml cannot be read, or its own
repo is not declared private (the reason is on stderr). Any value but 0 is a
failure (docs/spec/compatibility.md, Exit codes).`,
    )
    .action(async (options: BoardGuideOptions) => {
      await runBoardGuide(options);
    });
  board
    .command("init")
    .description("Print a board.yaml to start a board from (writes nothing)")
    .option("-v, --verbose", "Show error causes")
    .addHelpText(
      "after",
      `
It prints a declaration of the newest board_version, in the language the
manifest declares for the workspace's own repo: a title from the workspace's
name, the six stages with a meaning each, one lane to cut again, nothing to
observe, no component registered, an axis of version 1, and the effort from
the day of the first session, in this host's time zone, with no milestone
(a comment says what one holds). It writes nothing:
save it, from the workspace's own repo, only where no board is, through a file
of its own:

  ${INIT_SAVE}

Never print it straight into ${DEFAULT_BOARD_PATH}: the shell empties that file
before init runs, so a board already there would be lost.

Exit codes: 0 when it was printed; not 0 (1 today) when the manifest does
not declare the workspace's own repo private (a board's records hold what the
trail holds), when ${DEFAULT_BOARD_PATH} is already there, or when the
workspace cannot be read (the reason is on stderr, and nothing is printed on
stdout). Any value but 0 is a failure (docs/spec/compatibility.md, Exit
codes).`,
    )
    .action(async (options: BoardInitOptions) => {
      await runBoardInit(options);
    });
}

/** How a printed board is saved (see BOARD_INIT_SAVE in @basou/core). */
export const INIT_SAVE = BOARD_INIT_SAVE;

/** Programmatic entry that owns `process.exitCode`. Tests prefer {@link doRunBoardInit}. */
export async function runBoardInit(
  options: BoardInitOptions,
  ctx: BoardContext = {},
): Promise<void> {
  try {
    await doRunBoardInit(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

/**
 * Print a board.yaml to start from, for a workspace whose own repo the
 * manifest declares private and that has no board yet. Reads, never writes.
 */
export async function doRunBoardInit(
  _options: BoardInitOptions,
  ctx: BoardContext,
): Promise<string> {
  const { root, paths, manifest } = await privateWorkspace(ctx, "board init");
  // The way to save it writes board/board.yaml in the current directory, so
  // init runs only where that is the workspace's own: from a member repo, a
  // workspace view or a subdirectory the board would land elsewhere.
  const cwd = ctx.cwd ?? process.cwd();
  if ((await realpath(cwd).catch(() => cwd)) !== (await realpath(root).catch(() => root))) {
    throw new Error(
      `Run basou board init from the top of the workspace's own repo, where its .basou/ is: the way to save what it prints writes ${DEFAULT_BOARD_PATH} in the current directory.`,
    );
  }
  const board = join(root, DEFAULT_BOARD_PATH);
  try {
    await lstat(board);
    throw new Error(
      `${DEFAULT_BOARD_PATH} is already there, so there is no board to start: change that one (through an axis review when it changes the lanes or the stages).`,
    );
  } catch (error: unknown) {
    if (!findErrorCode(error, "ENOENT")) throw error;
  }
  const { start, timeZone, sessionsRead } = await effortStartOf(
    paths,
    ctx.nowProvider?.() ?? new Date(),
  );
  if (timeZone === undefined) {
    console.error(
      "basou: this host's time zone has no name, so effort.start is today in UTC and effort.time_zone is left out; write both.",
    );
  } else if (!sessionsRead) {
    console.error(
      "basou: the sessions could not be read, so effort.start is today; set it to the day the work began.",
    );
  } else if (!isBoardTimeZone(timeZone)) {
    console.error(
      "basou: this host's time zone has no name a board can declare, so effort.time_zone is left out; write one.",
    );
  }
  const text = boardInitText({
    name: manifest.workspace.name,
    language: resolveViewLanguage(manifest),
    start,
    startIsFirstSession: timeZone !== undefined,
    // An offset such as +00:00, which some hosts name their zone, is not
    // one a board can declare.
    timeZone: timeZone !== undefined && isBoardTimeZone(timeZone) ? timeZone : undefined,
  });
  process.stdout.write(text);
  return text;
}

// The workspace a board command works in, when the manifest declares its own
// repo private; otherwise why there is no board for it.
async function privateWorkspace(
  ctx: BoardContext,
  command: string,
): Promise<{ root: string; paths: BasouPaths; manifest: Manifest }> {
  const cwd = ctx.cwd ?? process.cwd();
  const root = await resolveBasouRootForCommand(
    cwd,
    command,
    ctx.portfolioConfigPath === undefined ? {} : { portfolioConfigPath: ctx.portfolioConfigPath },
  );
  const paths = basouPaths(root);
  await assertWorkspaceInitialized(paths.root);
  const manifest = await readManifest(paths);
  const own = (manifest.repos ?? []).find((repo) => repo.path === ".");
  if (own?.visibility !== "private") {
    throw new Error(
      `The board is kept at ${DEFAULT_BOARD_PATH} only in a workspace whose manifest declares its own repo (path: .) private, since a record holds what the trail holds (open tracks, time worked, model names). This one does not, so it has no judged board; basou view's /board page shows what is measured without one.`,
    );
  }
  return { root, paths, manifest };
}

/** Programmatic entry that owns `process.exitCode`. Tests prefer {@link doRunBoardGuide}. */
export async function runBoardGuide(
  options: BoardGuideOptions,
  ctx: BoardContext = {},
): Promise<void> {
  try {
    await doRunBoardGuide(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

/**
 * Print the steps that judge and record the workspace's default board, read
 * from its board.yaml and the records beside it. Reads, never writes.
 */
export async function doRunBoardGuide(
  _options: BoardGuideOptions,
  ctx: BoardContext,
): Promise<string> {
  const { root, manifest } = await privateWorkspace(ctx, "board guide");
  const board: BoardLocation = {
    path: join(root, DEFAULT_BOARD_PATH),
    shown: DEFAULT_BOARD_PATH,
    given: false,
  };
  let text: string | null;
  try {
    text = await readDeclaration(board);
  } catch (error: unknown) {
    if (!findErrorCode(error, "ENOENT")) throw error;
    // A link to nothing is there, though it cannot be read: init would not
    // replace it, so it is not a board to declare.
    if (
      await lstat(board.path).then(
        () => true,
        () => false,
      )
    ) {
      throw new Error(
        `${DEFAULT_BOARD_PATH} is there but cannot be read (a link to nothing?). Fix it before the board is updated.`,
      );
    }
    text = null;
  }
  const otherRepos = (manifest.repos ?? []).map((repo) => repo.path).filter((p) => p !== ".");
  // The commands carry these paths as they are, and a control character in
  // one would reach the terminal of whoever reads the guide.
  if ([root, ...otherRepos].some(guideCannotCarry)) {
    throw new Error(
      "The workspace's path, or a repo path the manifest declares, holds a control character, which the guide's commands cannot carry safely. Rename it, or follow the steps by hand.",
    );
  }
  const common = {
    // As basou resolves it, the root measure resolves the repos' paths against.
    anchor: root,
    otherRepos,
    language: resolveViewLanguage(manifest),
    basouCommand:
      ctx.basouCommand ??
      [process.execPath, process.argv[1] ?? ""]
        .filter((part) => part !== "")
        .map(shellWord)
        .join(" "),
    basouVersion: BASOU_CLI_VERSION,
    basouBuild: ctx.basouBuild !== undefined ? ctx.basouBuild : (BASOU_BUILD?.commit ?? null),
    now: ctx.nowProvider?.() ?? new Date(),
  };
  let guide: string;
  if (text === null) {
    guide = boardGuide({ ...common, board: { status: "undeclared" } });
  } else {
    const parsed = parseBoardDeclaration(text, {
      manifestRepoPaths: (manifest.repos ?? []).map((repo) => repo.path),
    });
    if (!parsed.ok) {
      throw new Error(
        `${DEFAULT_BOARD_PATH} is not a valid board declaration, so there are no steps to print until it reads (fix it through an axis review when it changes the lanes or the stages):\n${parsed.errors
          .map((e) => `  - ${displayPath(e)}`)
          .join("\n")}`,
      );
    }
    const recordsDir = join(dirname(board.path), "records");
    // With the last course on record, which the template carries over.
    const previous = await readPreviousRecords(recordsDir, { course: true });
    sayPassedOver(previous);
    guide = boardGuide({
      ...common,
      board: {
        status: "declared",
        declaration: parsed.declaration,
        recordCount: await recordCountOf(recordsDir),
        previous,
      },
    });
  }
  console.log(guide.trimEnd());
  return guide;
}

/** Programmatic entry that owns `process.exitCode`. Tests prefer {@link doRunBoardMeasure}. */
export async function runBoardMeasure(
  options: BoardMeasureOptions,
  ctx: BoardContext = {},
): Promise<void> {
  try {
    await doRunBoardMeasure(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

/**
 * Read the declaration, measure it and print the result. A declaration or
 * manifest that cannot be read throws before anything is printed; a
 * measurement with something missing is printed and sets exit code 1.
 */
export async function doRunBoardMeasure(
  options: BoardMeasureOptions,
  ctx: BoardContext,
): Promise<BoardMeasurement> {
  if (options.model !== undefined && options.model.trim() === "") {
    throw new Error("--model must name a model.");
  }
  const loaded = await loadBoard(options, ctx, "board measure");
  const previous = await previousOf(loaded);
  const measurement = await measureLoaded(loaded, ctx, options.model, previous);
  if (options.json === true) console.log(JSON.stringify(measurement, null, 2));
  else printMeasurementText(measurement, hasRecords(loaded), declarationChanges(loaded, previous));
  if (!measurement.complete) process.exitCode = 1;
  return measurement;
}

/** Programmatic entry that owns `process.exitCode`. Tests prefer {@link doRunBoardRecord}. */
export async function runBoardRecord(
  options: BoardRecordOptions,
  ctx: BoardContext = {},
): Promise<void> {
  try {
    await doRunBoardRecord(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

/** What `basou board record` reports when it is not refused. */
export type BoardRecordResult = {
  /**
   * Where the record was written: beside the --board given, as given, or
   * else from the current directory (null with --dry-run).
   */
  record: string | null;
  dry_run: boolean;
  /** Whether the measurement recorded was complete. */
  complete: boolean;
  /** What the measurement recorded could not measure, and why. */
  not_found: BoardNotFound[];
  order_anomalies: BoardOrderAnomaly[];
  /**
   * What moved since the previous record: in the measurement, the cells and
   * the observations. Null when there is no previous record, or when it
   * cannot be read (`not_found` then says why, at `diff`).
   */
  diff: {
    against: string;
    measure: Omit<BoardDiff, "against">;
    cells: BoardCellChange[];
    observed: BoardObservedChange[];
  } | null;
};

// A refusal of `basou board record` that says nothing was written.
class RecordRefusal extends Error {}

/**
 * Check where the record goes and the input against the declaration, measure
 * the board again with the judge's model, and write the record when the
 * digest is the one the judgement saw. Anything refused throws, saying that
 * nothing was written.
 */
export async function doRunBoardRecord(
  options: BoardRecordOptions,
  ctx: BoardContext,
): Promise<BoardRecordResult> {
  let checked: Awaited<ReturnType<typeof checkAndRecord>>;
  try {
    checked = await checkAndRecord(options, ctx);
  } catch (error: unknown) {
    if (error instanceof RecordRefusal || !(error instanceof Error)) throw error;
    throw new RecordRefusal(`${error.message}\nNothing was written.`, { cause: error.cause });
  }
  const { result, declared } = checked;
  if (options.json === true) console.log(JSON.stringify(result, null, 2));
  else printRecordText(result, declared ?? null);
  return result;
}

async function checkAndRecord(
  options: BoardRecordOptions,
  ctx: BoardContext,
): Promise<{ result: BoardRecordResult; declared?: BoardDeclarationChange[] | null }> {
  const cwd = ctx.cwd ?? process.cwd();
  const loaded = await loadBoard(options, ctx, "board record");
  const beside = (...parts: string[]) =>
    loaded.board.given
      ? join(dirname(loaded.board.shown), ...parts)
      : relative(cwd, join(dirname(loaded.board.path), ...parts));
  const recordsDir = join(dirname(loaded.board.path), "records");
  await checkRecordsPlace(loaded, recordsDir, beside("records"), options.notPrivate === true);

  const text = await readRecordInput(options, ctx);
  // A key given twice keeps its last, as JSON.parse reads it.
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error: unknown) {
    throw new RecordRefusal("The record's input is not valid JSON; nothing was written.", {
      cause: error,
    });
  }
  // Before the shape is checked: a refusal of the shape quotes what it
  // refuses, and that may be another workspace's name.
  await refuseOtherWorkspaces(value, loaded.root, ctx);
  const parsed = parseRecordInput(value, loaded.declaration, {
    now: ctx.nowProvider?.() ?? new Date(),
  });
  if (!parsed.ok) {
    throw new RecordRefusal(
      `The record's input was refused; nothing was written:\n${parsed.errors
        .map((e) => `  - ${displayPath(e)}`)
        .join("\n")}`,
    );
  }
  const previous = await previousOf(loaded);
  const measurement = await measureLoaded(loaded, ctx, parsed.input.judged_by.model, previous);
  // After the measurement it holds: a record is not recorded before it is measured.
  const recordedAt = ctx.nowProvider?.() ?? new Date();
  if (measurement.digest !== parsed.input.measure_digest) {
    throw new RecordRefusal(
      `measure_digest is ${parsed.input.measure_digest}, but the board measures ${measurement.digest} now: something it measures or board.yaml changed since the judgement, basou was rebuilt or upgraded since that measurement, or the day turned in the board's time zone. Measure again and judge that; nothing was written.`,
    );
  }
  const record = buildRecord({
    declaration: loaded.declaration,
    measurement,
    recordInput: parsed.input,
    recordedAt,
    recordedWith: { basou: BASOU_CLI_VERSION, build: BASOU_BUILD?.commit ?? null },
  });
  // For the text only, and before the record is written: nothing after it
  // may fail a record that is there.
  const declared = options.json === true ? undefined : declarationChanges(loaded, previous);
  let written: string | null = null;
  if (options.dryRun !== true) {
    let name: string;
    try {
      name = await writeRecord(recordsDir, record);
    } catch (error: unknown) {
      const code = errorCode(error);
      throw new RecordRefusal(
        `The record could not be written${code === undefined ? "" : ` (${code})`}; nothing was written.`,
        { cause: error },
      );
    }
    written = beside("records", name);
  }
  const { last } = previous;
  let diff: BoardRecordResult["diff"] = null;
  if (measurement.diff !== null && last.status === "found") {
    const { against, ...moved } = measurement.diff;
    diff = {
      against,
      measure: moved,
      cells: diffCells(last.record.cells, parsed.input.cells),
      observed: diffObserved(last.record.observed, parsed.input.observed),
    };
  }
  return {
    result: {
      record: written,
      dry_run: options.dryRun === true,
      complete: measurement.complete,
      not_found: measurement.not_found,
      order_anomalies: record.order_anomalies,
      diff,
    },
    ...(declared === undefined ? {} : { declared }),
  };
}

// Where the declaration changed since the previous record, for the text a
// command prints (its JSON holds none of it): null when there is no previous
// record to compare with, or it holds no declaration that can be compared (not
// an object, or nested too deep). It never throws.
function declarationChanges(
  loaded: LoadedBoard,
  previous: BoardPreviousRecords,
): BoardDeclarationChange[] | null {
  const { last } = previous;
  if (last.status !== "found") return null;
  return diffDeclarations(last.record.declaration, boardDeclarationSnapshot(loaded.declaration));
}

// The keys of a record's input, which a location may name: the words of its
// shape, and those of an http observation's value, which the guide fixes.
// Any other key is a name someone chose (an observation's, a lane's, or one
// the input should not have), which may be the very name found.
const INPUT_KEYS = new Set([
  "measure_digest",
  "observed",
  "cells",
  "prose",
  "judged_by",
  "axis_review",
  "value",
  "observed_at",
  "source",
  "error",
  "lane",
  "stage",
  "state",
  "reason",
  "summary",
  "lanes",
  "operator_turns",
  "footnotes",
  "text",
  "model",
  "self_reported",
  "triggers",
  "status",
  "redirects",
  "final_url",
  "words",
  "count",
  "capture",
  "json_count",
  "json_capture",
  "unconfirmed",
  "course",
  "id",
  "name",
  "stream",
  "why",
  "done_when",
  "note",
  "closed_on",
  "result",
]);

// The places whose values are held to a shape a refusal does not quote (a
// digest, a time, a state, a trigger), which carry no words of the judge's.
// Only at those places: the same key inside an observation's value is the
// judge's, and is looked at. A lane and a stage are quoted when they are not
// the board's, so they are looked at too.
const SHAPED_PLACES = [
  /^measure_digest$/,
  /^observed \(a named entry\)\.observed_at$/,
  /^cells\[\d+\]\.state$/,
  /^course\[\d+\]\.state$/,
  /^course\[\d+\]\.done_when\[\d+\]\.state$/,
  /^axis_review\.triggers$/,
];

// The maps whose keys are names: an observation's, a lane's.
const NAMED_MAPS = new Set(["observed", "prose.lanes"]);

/**
 * Every text of a record's input as JSON.parse read it, keys included, with
 * where it is: what the judge wrote, and what any key or value the input
 * should not have says. A location names only the words of the input's
 * shape; a name someone chose is said to be one, never spelled.
 */
function inputTexts(value: unknown): { at: string; text: string }[] {
  const out: { at: string; text: string }[] = [];
  const stack: { value: unknown; at: string }[] = [{ value, at: "" }];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const { value: v, at } = next;
    if (SHAPED_PLACES.some((place) => place.test(at))) continue;
    if (typeof v === "string" || typeof v === "number") {
      out.push({ at: at === "" ? "(top level)" : at, text: String(v) });
    } else if (Array.isArray(v)) {
      // Reversed onto the stack, so that it is read in the order written.
      for (let i = v.length - 1; i >= 0; i--) stack.push({ value: v[i], at: `${at}[${i}]` });
    } else if (typeof v === "object" && v !== null) {
      const named = NAMED_MAPS.has(at);
      const where = at === "" ? "(top level)" : at;
      const children: { value: unknown; at: string }[] = [];
      for (const [k, child] of Object.entries(v)) {
        if (!named && INPUT_KEYS.has(k)) {
          children.push({ value: child, at: at === "" ? k : `${at}.${k}` });
        } else {
          out.push({ at: `${where}: a name`, text: k });
          children.push({ value: child, at: `${where} (a named entry)` });
        }
      }
      stack.push(...children.reverse());
    }
  }
  return out;
}

// A board holds one workspace's own work: its record is refused when its
// input names another workspace the portfolio registers. The refusal says
// where, never which workspace, so it does not carry the name on itself, and
// it comes before any other refusal of the input, which would quote it. With no portfolio there is nothing to check against; one that
// cannot be read is said to be so, and the record goes on unchecked.
async function refuseOtherWorkspaces(
  input: unknown,
  root: string,
  ctx: BoardContext,
): Promise<void> {
  const found = await findForeignWorkspaceFields({
    fields: inputTexts(input),
    unchecked: "the record's input was",
    selfPath: root,
    configPath: ctx.portfolioConfigPath,
  });
  if (found.status === "unreadable") {
    console.error(found.warning);
    return;
  }
  if (found.status === "checked" && found.at.length > 0) {
    throw new RecordRefusal(
      `The record's input names another workspace the portfolio registers, and a board holds this workspace's own work only; nothing was written:\n${[
        ...new Set(found.at),
      ]
        .map((where) => `  - ${displayPath(where)}`)
        .join("\n")}`,
    );
  }
}

// Only a file named board.yaml has records: one board a records/ directory.
function hasRecords(loaded: LoadedBoard): boolean {
  return basename(loaded.board.path) === "board.yaml";
}

async function previousOf(loaded: LoadedBoard): Promise<BoardPreviousRecords> {
  if (!hasRecords(loaded)) return NO_PREVIOUS_RECORDS;
  const previous = await readPreviousRecords(join(dirname(loaded.board.path), "records"));
  sayPassedOver(previous);
  return previous;
}

// An entry of records/ named as a record that is not a regular file is no
// record, and is passed over; each is named on stderr, as basou never creates
// one.
function sayPassedOver(previous: BoardPreviousRecords): void {
  for (const name of previous.passedOver ?? []) {
    console.error(
      `basou: records/${name} beside the board is not a regular file (a symlink, a directory or another kind of entry), so it is passed over and not read as a record.`,
    );
  }
}

// How many records the guide counts: by the rule every reader of the records
// follows, and none in a records/ that is not a directory (a symlink to one
// included), which no reader reads.
async function recordCountOf(recordsDir: string): Promise<number> {
  try {
    if (!(await lstat(recordsDir)).isDirectory()) return 0;
    return recordEntries(await readdir(recordsDir, { withFileTypes: true })).ids.length;
  } catch {
    return 0;
  }
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

// Where records go, checked before the input is read, with --dry-run too: the
// records/ beside a file named board.yaml (one board a directory), never under
// a .basou/ directory, and, unless --not-private, inside a repo the manifest
// declares private and that pushes where it declares, if it does declare that,
// since a record holds what the trail holds. A git repository inside that one
// which the manifest does not list is held to the same `push_to`, and a records/
// that is one the manifest lists goes by its own entry.
async function checkRecordsPlace(
  loaded: LoadedBoard,
  recordsDir: string,
  shown: string,
  notPrivate: boolean,
): Promise<void> {
  const { board } = loaded;
  if (basename(board.path) !== "board.yaml") {
    throw new RecordRefusal(
      `${displayPath(board.shown)} is not named board.yaml: basou board record reads only a file of that name, so that the records/ beside it holds one board's records; nothing was written.`,
    );
  }
  let dir: string;
  try {
    dir = await realpath(dirname(board.path));
  } catch (error: unknown) {
    throw new RecordRefusal(
      `The directory of ${displayPath(board.shown)} could not be resolved; nothing was written.`,
      { cause: error },
    );
  }
  if (dir.split(sep).includes(".basou")) {
    throw new RecordRefusal(
      `${displayPath(shown)} would be under a .basou/ directory, where basou board record writes nothing; nothing was written.`,
    );
  }
  if (!notPrivate) {
    // `records/` can be a repo's own root: git is asked there once it exists.
    const records = await lstat(recordsDir)
      .then((entry) => (entry.isDirectory() ? realpath(recordsDir) : undefined))
      .catch(() => undefined);
    const place = records ?? dir;
    // The manifest's repos that hold it, the innermost first; of two entries
    // for one directory, the one written first.
    const holders: { real: string; repo: RepoEntry }[] = [];
    for (const repo of loaded.manifest.repos ?? []) {
      const real = await realpath(resolve(loaded.root, repo.path)).catch(() => undefined);
      if (real === undefined) continue;
      if (place === real || place.startsWith(`${real}${sep}`)) holders.push({ real, repo });
    }
    holders.sort((a, b) => b.real.length - a.real.length);
    const isGitRoot = (real: string) => existsSync(join(real, ".git"));
    // An entry for `records/` itself counts only where some entry here declares
    // `push_to`: a manifest without it is judged as it was before the key
    // existed. It decides alone when `records/` is a repo's root, and beside
    // the one around it when it is a plain directory of that one's.
    const own = holders.some((h) => h.repo.push_to !== undefined)
      ? holders.find((h) => h.real === records)
      : undefined;
    const holder =
      own !== undefined && isGitRoot(own.real) ? own : holders.find((h) => h.real !== records);
    if (
      holder?.repo.visibility !== "private" ||
      (own !== undefined && own.repo.visibility !== "private")
    ) {
      throw new RecordRefusal(
        `${displayPath(shown)} is not in a repo the manifest declares private, and a record holds what the trail holds (open tracks, time worked, model names). Pass --not-private to record there anyway; nothing was written.`,
      );
    }
    // Declared private of the place it was meant to go to, not of another. What
    // could not be compared is refused too: nothing says it is that place. Every
    // entry for the repo that holds it speaks, one for a directory in it too.
    const root = holders.find((h) => isGitRoot(h.real));
    for (const { real, repo } of holders) {
      if (root !== undefined && real.length < root.real.length) break;
      const push = await judgeDeclaredPush(loaded.root, repo);
      if (push !== undefined && isPushUnconfirmed(push)) {
        const why =
          push.status === "drift"
            ? "a plain `git push` there goes somewhere its `push_to` does not cover"
            : push.status === "invalid"
              ? "its `push_to` is not `<host>/<owner>`, so where a push goes could not be compared"
              : "git could not say where a push there goes, to compare with its `push_to`";
        throw new RecordRefusal(
          `${displayPath(shown)} is in a repo the manifest declares private, but ${why}, and a record holds what the trail holds (open tracks, time worked, model names). See \`basou project check\` and fix it, or pass --not-private to record there anyway. Nothing was written.`,
        );
      }
      // The entry's own place agrees, so what does not is a repo inside it.
      const from = await judgeDeclaredPushFrom(place, repo);
      if (from !== undefined && isPushUnconfirmed(from)) {
        const why =
          from.status === "drift"
            ? "a plain `git push` there goes somewhere the `push_to` of that repo does not cover"
            : "git could not say where a push there goes, to compare with the `push_to` of that repo";
        throw new RecordRefusal(
          `${displayPath(shown)} is in a git repository the manifest does not list, inside a repo it declares private, and ${why}, and a record holds what the trail holds (open tracks, time worked, model names). List that repository in the manifest's \`repos\`, fix its remote, or pass --not-private to record there anyway. Nothing was written.`,
        );
      }
    }
  }
  try {
    const entry = await lstat(recordsDir);
    if (!entry.isDirectory()) {
      throw new RecordRefusal(
        `${displayPath(shown)} is not a directory (a symlink or a file); nothing was written.`,
      );
    }
  } catch (error: unknown) {
    if (error instanceof RecordRefusal) throw error;
    if (!findErrorCode(error, "ENOENT")) {
      const code = errorCode(error);
      throw new RecordRefusal(
        `${displayPath(shown)} could not be looked at${code === undefined ? "" : ` (${code})`}; nothing was written.`,
        { cause: error },
      );
    }
  }
}

function printRecordText(
  result: BoardRecordResult,
  declared: BoardDeclarationChange[] | null,
): void {
  const lines = [
    result.record === null
      ? "Dry run: the record checked out (nothing was written)."
      : `Recorded ${displayPath(result.record)}`,
  ];
  // What moved comes first, after where the record is.
  if (result.diff === null) {
    lines.push(
      result.not_found.some((n) => n.at === "diff")
        ? "The previous record could not be read, so nothing is compared with it."
        : "Not compared with a previous record.",
    );
  } else {
    const { cells, observed } = result.diff;
    lines.push(`Since the previous record ${result.diff.against}:`);
    for (const c of cells) {
      lines.push(
        `  ${displayPath(c.lane)} ${displayPath(c.stage)}: ${displayPath(c.before ?? "no cell")} -> ${displayPath(c.after ?? "no cell")}`,
      );
    }
    for (const o of observed) {
      lines.push(
        `  observed ${displayPath(o.name)}: ${observation(o.before)} -> ${observation(o.after)}`,
      );
    }
    const declaration = declarationLines(declared);
    lines.push(
      ...diffLines(result.diff.measure, cells.length + observed.length + declaration.length > 0),
      ...declaration,
    );
  }
  if (!result.complete) {
    lines.push(`The measurement recorded is not complete (${result.not_found.length}):`);
    for (const missing of result.not_found) {
      lines.push(`  ${displayPath(missing.at)}: ${displayPath(missing.reason)}`);
    }
  }
  if (result.order_anomalies.length > 0) {
    lines.push(`Order anomalies (${result.order_anomalies.length}):`);
    for (const a of result.order_anomalies) {
      lines.push(
        `  ${displayPath(a.lane)} ${a.stage} is ${a.state} before ${a.before}, which is done or begun`,
      );
    }
  }
  console.log(lines.join("\n"));
}

const NO_RECORD_INPUT = "No input: pipe the record's JSON to stdin or pass --file <path>.";

async function readRecordInput(options: BoardRecordOptions, ctx: BoardContext): Promise<string> {
  let text: string;
  if (options.file !== undefined && options.file !== "-") {
    try {
      text = await readFile(options.file, "utf8");
    } catch (error: unknown) {
      if (findErrorCode(error, "ENOENT")) {
        throw new Error(`Input file not found: ${displayPath(options.file)}`, { cause: error });
      }
      throw new Error(`Failed to read ${displayPath(options.file)}.`, { cause: error });
    }
  } else if (ctx.readInput !== undefined) {
    text = await ctx.readInput();
  } else {
    // A bare invocation with no piped stdin would otherwise block forever.
    if (process.stdin.isTTY === true) throw new Error(NO_RECORD_INPUT);
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    text = Buffer.concat(chunks).toString("utf8");
  }
  if (text.trim() === "") throw new Error(NO_RECORD_INPUT);
  return text;
}

type LoadedBoard = {
  root: string;
  paths: BasouPaths;
  manifest: Manifest;
  repoPaths: string[];
  board: BoardLocation;
  declaration: BoardDeclaration;
};

// Find the workspace and read the board's declaration, or throw before
// anything is printed.
async function loadBoard(
  options: { board?: string },
  ctx: BoardContext,
  command: string,
): Promise<LoadedBoard> {
  const cwd = ctx.cwd ?? process.cwd();
  const root = await resolveBasouRootForCommand(
    cwd,
    command,
    ctx.portfolioConfigPath === undefined ? {} : { portfolioConfigPath: ctx.portfolioConfigPath },
  );
  const paths = basouPaths(root);
  await assertWorkspaceInitialized(paths.root);
  const manifest = await readManifest(paths);

  const board = boardPath(options, cwd, root, manifest);
  const text = await readDeclaration(board);
  const repoPaths = (manifest.repos ?? []).map((repo) => repo.path);
  const parsed = parseBoardDeclaration(text, { manifestRepoPaths: repoPaths });
  if (!parsed.ok) {
    throw new Error(
      `${displayPath(board.shown)} is not a valid board declaration:\n${parsed.errors
        .map((e) => `  - ${displayPath(e)}`)
        .join("\n")}`,
    );
  }
  return { root, paths, manifest, repoPaths, board, declaration: parsed.declaration };
}

async function measureLoaded(
  loaded: LoadedBoard,
  ctx: BoardContext,
  model: string | undefined,
  previous: BoardPreviousRecords,
): Promise<BoardMeasurement> {
  const { root, paths } = loaded;
  const now = ctx.nowProvider?.() ?? new Date();
  // The dry run `basou orient` runs to judge freshness: it reads the native
  // logs of this host and writes nothing.
  const probeCtx: ImportContext = { cwd: root };
  if (ctx.claudeProjectsDir !== undefined) probeCtx.claudeProjectsDir = ctx.claudeProjectsDir;
  if (ctx.codexSessionsDir !== undefined) probeCtx.codexSessionsDir = ctx.codexSessionsDir;
  return measureBoard({
    declaration: loaded.declaration,
    root,
    repos: loaded.repoPaths,
    paths,
    now,
    measuredWith: { basou: BASOU_CLI_VERSION, build: BASOU_BUILD?.commit ?? null },
    onReplayWarning: (warning, sessionId) => printReplayWarning(warning, sessionId),
    onTaskSkip: (taskId, reason) => printTaskSkip(taskId, reason),
    ...(ctx.portfolioConfigPath === undefined
      ? {}
      : { portfolioConfigPath: ctx.portfolioConfigPath }),
    probeImports: () => probeStaleness({ ctx: probeCtx, paths, nowIso: now.toISOString() }),
    ...(model === undefined ? {} : { model }),
    previous,
  });
}

/**
 * Measure what the workspace at `root` shows with no board declared, for the
 * board page of `basou view`: the built-in sections that need nothing from a
 * declaration, over the repos the manifest declares (the workspace's own repo
 * alone when it declares none, or cannot be read). Writes nothing, sends
 * nothing, and runs no import: the sessions not yet imported are counted by
 * the dry run `basou orient` runs.
 */
export async function measureLiveBoard(
  root: string,
  ctx: BoardContext,
): Promise<BoardLiveMeasurement> {
  const paths = basouPaths(root);
  let repos: string[] = ["."];
  let manifestUnread = false;
  try {
    const declared = ((await readManifest(paths)).repos ?? []).map((repo) => repo.path);
    if (declared.length > 0) repos = declared;
  } catch {
    manifestUnread = true;
  }
  const now = ctx.nowProvider?.() ?? new Date();
  const probeCtx: ImportContext = { cwd: root };
  if (ctx.claudeProjectsDir !== undefined) probeCtx.claudeProjectsDir = ctx.claudeProjectsDir;
  if (ctx.codexSessionsDir !== undefined) probeCtx.codexSessionsDir = ctx.codexSessionsDir;
  const measured = await measureBoardLive({
    root,
    repos,
    paths,
    now,
    measuredWith: { basou: BASOU_CLI_VERSION, build: BASOU_BUILD?.commit ?? null },
    probeImports: () => probeStaleness({ ctx: probeCtx, paths, nowIso: now.toISOString() }),
  });
  if (!manifestUnread) return measured;
  return {
    ...measured,
    complete: false,
    not_found: [
      {
        at: "repos",
        reason: "the manifest could not be read, so only the workspace's own repo was measured",
      },
      ...measured.not_found,
    ],
  };
}

/** Where a board.yaml is, how to show it, and whether --board gave it. */
type BoardLocation = { path: string; shown: string; given: boolean };

// The default is used only when the manifest declares the workspace's own
// repo private: a measurement carries what the trail holds (open tracks,
// task counts), and a default must not lead it into a public history.
function boardPath(
  options: { board?: string },
  cwd: string,
  root: string,
  manifest: Manifest,
): BoardLocation {
  if (options.board !== undefined)
    return { path: resolve(cwd, options.board), shown: options.board, given: true };
  const own = (manifest.repos ?? []).find((repo) => repo.path === ".");
  if (own?.visibility !== "private") {
    throw new Error(
      `No --board given, and the default ${DEFAULT_BOARD_PATH} is used only when the manifest declares this workspace's own repo (path: .) private. Pass --board <path to board.yaml>.`,
    );
  }
  return { path: join(root, DEFAULT_BOARD_PATH), shown: DEFAULT_BOARD_PATH, given: false };
}

async function readDeclaration(board: BoardLocation): Promise<string> {
  try {
    return await readFile(board.path, "utf8");
  } catch (error: unknown) {
    if (findErrorCode(error, "ENOENT")) {
      throw new Error(`No board declaration at ${displayPath(board.shown)}.`, { cause: error });
    }
    if (findErrorCode(error, "EISDIR")) {
      throw new Error(`${displayPath(board.shown)} is a directory, not a board declaration.`, {
        cause: error,
      });
    }
    throw new Error(`Failed to read ${displayPath(board.shown)}.`, { cause: error });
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

// A value of a diff as text: a number rounded as the summary rounds it, anything
// else as JSON.
function shownJson(value: unknown): string {
  if (typeof value === "number") return shownValue(value);
  return displayPath(JSON.stringify(value) ?? "undefined");
}

function observation(o: BoardObservation | null): string {
  if (o === null) return "not observed";
  return o.error === undefined
    ? shownJson(o.value)
    : `${shownJson(o.value)} (${displayPath(o.error)})`;
}

// The lines of what moved in a measurement; `more` says whether other lines
// of the same diff came before them.
function diffLines(diff: Omit<BoardDiff, "against">, more: boolean): string[] {
  const lines: string[] = [];
  if (diff.methods.length > 0) {
    const moved = diff.methods.map(
      (m) => `${displayPath(m.section)} ${m.before ?? "none"} -> ${m.after ?? "none"}`,
    );
    lines.push(`  methods changed: ${moved.join(", ")}`);
  }
  const flag = (c: { method_changed?: true }) =>
    c.method_changed === true ? "  (its method changed)" : "";
  for (const c of diff.values) {
    const delta = c.delta === undefined ? "" : ` (${c.delta > 0 ? "+" : ""}${shownValue(c.delta)})`;
    lines.push(
      `  ${displayPath(c.at)}: ${shownJson(c.before)} -> ${shownJson(c.after)}${delta}${flag(c)}`,
    );
  }
  // A name that came into or went out of a set holds `true`, which would read
  // as the value of the name ("gone: true" for a component no longer gone):
  // the line says what happened to the list instead.
  const only = (sign: "+" | "-", c: BoardDiff["added"][number]): string => {
    const entry = setEntryOf(c.at);
    if (entry === null) return `  ${sign} ${displayPath(c.at)}: ${shownJson(c.value)}${flag(c)}`;
    const how = sign === "+" ? "now lists" : "no longer lists";
    return `  ${sign} ${displayPath(entry.list)}: ${how} ${shownJson(entry.name)}${flag(c)}`;
  };
  for (const c of diff.added) lines.push(only("+", c));
  for (const c of diff.removed) lines.push(only("-", c));
  if (lines.length === 0 && !more) lines.push("  nothing moved");
  return lines;
}

// The lines of where the declaration changed since the previous record. The
// JSON holds none of them.
function declarationLines(changes: BoardDeclarationChange[] | null): string[] {
  if (changes === null) {
    return [
      "  declaration: not compared (the previous record holds no declaration basou can compare with)",
    ];
  }
  return changes.map(
    (c) =>
      `  declaration ${displayPath(c.at)}: ${c.change === "reordered" ? "the order changed" : c.change}`,
  );
}

// A value as a line shows it: the paths of a file_paths measure by how many
// there are (--json lists them).
function shownValue(value: number | string | string[] | null): string {
  if (value === null) return "not measured";
  if (typeof value === "number") return String(Math.round(value * 10000) / 10000);
  if (Array.isArray(value)) return String(value.length);
  return displayPath(value);
}

// One line per repository. A null the not_found entries do not explain has
// the meaning the measurement gives it (a detached HEAD, no commit yet, no
// base: origin/HEAD names no branch and there is no origin/main, no fetch of
// the base on record).
function repoLines(m: BoardMeasurement): string[] {
  const missing = new Set(m.not_found.map((n) => n.at));
  return m.repos.map((repo) => {
    const at = `repos[${repo.path}]`;
    if (missing.has(at)) return `  ${displayPath(repo.path)}  not measured`;
    const measured = (field: keyof BoardRepo, shown: (value: string | number) => string) => {
      const value = repo[field];
      if (value !== null) return shown(value);
      return missing.has(`${at}.${field}`) ? "not measured" : undefined;
    };
    const name = repo.name === null ? "" : ` (${displayPath(repo.name)})`;
    const branch = measured("branch", (b) => displayPath(String(b))) ?? "detached HEAD";
    const head = measured("head", (h) => String(h).slice(0, 7)) ?? "no commit yet";
    const parts = [
      `${branch} at ${head}`,
      `last commit ${measured("last_commit", String) ?? "none"}`,
      `commits ${measured("commits", String) ?? "not measured"}`,
      `files ${measured("files", String) ?? "not measured"}`,
      `uncommitted ${measured("uncommitted", String) ?? "not measured"}`,
    ];
    const base = measured("base", (b) => displayPath(String(b)));
    if (base === undefined) {
      parts.push("no base (origin/HEAD names no branch, and there is no origin/main)");
    } else {
      parts.push(
        `base ${base}`,
        `behind ${measured("behind", String) ?? "not measured"}`,
        `ahead ${measured("ahead", String) ?? "not measured"}`,
        `fetched ${measured("fetched_at", String) ?? "not known"}`,
      );
    }
    return `  ${displayPath(repo.path)}${name}  ${parts.join(", ")}`;
  });
}

function trailLines(m: BoardMeasurement): string[] {
  const { decisions_all, decisions_live, tracks_open } = m.trail;
  if (decisions_all === null || decisions_live === null || tracks_open === null) {
    return ["  not measured"];
  }
  const lines = [
    `  decisions ${decisions_all} (live ${decisions_live})`,
    `  open tracks ${tracks_open.length}`,
  ];
  for (const track of tracks_open) lines.push(`    ${track.id}  ${displayPath(track.title)}`);
  return lines;
}

function integrityLines(m: BoardMeasurement): string[] {
  const { by_status, not_verified } = m.integrity;
  if (by_status === null || not_verified === null) return ["  not measured"];
  const counts = Object.entries(by_status);
  const total = counts.reduce((sum, [, count]) => sum + count, 0);
  return [
    `  sessions ${total}: ${counts.map(([status, count]) => `${count} ${status}`).join(", ")}`,
    `  not verified ${not_verified}`,
  ];
}

function reviewGapsLines(m: BoardMeasurement): string[] {
  const { by_verdict, gaps } = m.review_gaps;
  if (by_verdict === null || gaps === null) return ["  not measured"];
  const counts = Object.entries(by_verdict);
  const total = counts.reduce((sum, [, count]) => sum + count, 0);
  return [
    `  units ${total}: ${counts.map(([verdict, count]) => `${count} ${verdict}`).join(", ")}`,
    `  gaps ${gaps}`,
  ];
}

// A null the not_found entries do not explain means there is no portfolio
// config.
function portfolioLines(m: BoardMeasurement): string[] {
  const { workspaces, initialized } = m.portfolio;
  if (workspaces === null || initialized === null) {
    return m.not_found.some((n) => n.at === "portfolio")
      ? ["  not measured"]
      : ["  no ~/.basou/portfolio.yaml"];
  }
  return [`  workspaces ${workspaces} (initialized ${initialized})`];
}

function freshnessLines(m: BoardMeasurement): string[] {
  const missing = new Set(m.not_found.map((n) => n.at));
  const { newest_session_at: newest, unimported } = m.freshness;
  const shownNewest =
    newest !== null
      ? displayPath(newest)
      : missing.has("freshness.newest_session_at")
        ? "not measured"
        : "none";
  const shownUnimported =
    unimported === null
      ? "not measured"
      : `${unimported.new} new, ${unimported.updated} updated, ${unimported.unverifiable} unverifiable`;
  return [`  newest session ${shownNewest}`, `  not imported ${shownUnimported}`];
}

function hours(ms: number): string {
  return `${(ms / 3_600_000).toFixed(1)} h`;
}

function effortLines(m: BoardMeasurement): string[] {
  const e = m.effort;
  if (e.time_zone === null || e.elapsed_days === null || e.commits === null) {
    return [`  from ${e.start}, not measured`];
  }
  const { union, claude, codex } = e.active_ms;
  const shownCodex =
    codex !== null ? hours(codex) : union === null ? "not measured" : "no Codex session";
  const time =
    union === null || claude === null
      ? "active not measured"
      : `active ${hours(union)}: Claude ${hours(claude)}, Codex ${shownCodex}`;
  const tokens =
    e.output_tokens === null
      ? "output tokens not measured"
      : `output tokens ${e.output_tokens}, ${e.sessions_without_tokens ?? 0} session${e.sessions_without_tokens === 1 ? "" : "s"} recorded none`;
  const commits = Object.entries(e.commits).map(
    ([path, n]) => `${displayPath(path)} ${n ?? "not measured"}`,
  );
  return [
    `  from ${e.start} (${displayPath(e.time_zone)}), ${e.elapsed_days} day${e.elapsed_days === 1 ? "" : "s"}`,
    `  ${time}`,
    `  ${tokens}`,
    `  commits${commits.length === 0 ? " none" : `: ${commits.join(", ")}`}`,
  ];
}

function componentLines(m: BoardMeasurement): string[] {
  const { found, unacknowledged, gone } = m.components;
  if (found === null || unacknowledged === null) return ["  not measured"];
  const lines = [
    `  ${Object.keys(found).length} found, ${unacknowledged.length} unacknowledged, ${gone === null ? "gone not known" : `${gone.length} gone`}`,
  ];
  const sorted = Object.entries(found).sort(([a], [b]) => byCodePoint(a, b));
  for (const [key, component] of sorted) {
    const flag = component.status === "unacknowledged" ? "  (unacknowledged)" : "";
    lines.push(`    ${displayPath(key)}  ${component.kinds.join(", ")}${flag}`);
  }
  for (const key of gone ?? []) lines.push(`    ${displayPath(key)}  (gone)`);
  return lines;
}

function axisLines(m: BoardMeasurement): string[] {
  const a = m.axis;
  const last =
    a.last_review === null
      ? "no review on record"
      : `last reviewed ${a.last_review.date} by ${displayPath(a.last_review.model)} (${a.last_review.from})`;
  const needed = a.review_needed === null ? "not known" : a.review_needed ? "yes" : "no";
  const lines = [`  version ${a.version}, ${last}`, `  review needed: ${needed}`];
  for (const r of a.reasons) lines.push(`    (${r.trigger}) ${displayPath(r.detail)}`);
  for (const u of a.unjudged) lines.push(`    (${u.trigger}) not judged: ${u.why}`);
  return lines;
}

function printMeasurementText(
  m: BoardMeasurement,
  hasRecords: boolean,
  declared: BoardDeclarationChange[] | null,
): void {
  const lines: string[] = [displayPath(m.title)];
  const build = m.measured_with.build === null ? "" : ` (build ${m.measured_with.build})`;
  lines.push(`Measured ${m.measured_at} with basou ${m.measured_with.basou}${build}`);
  // What moved comes first: it is what a reader of the board looks for.
  if (m.diff !== null) {
    const declaration = declarationLines(declared);
    lines.push(
      "",
      `Since the previous record ${m.diff.against}:`,
      ...diffLines(m.diff, declaration.length > 0),
      ...declaration,
    );
  } else if (m.not_found.some((n) => n.at === "diff")) {
    lines.push("", "The previous record could not be read (see Not measured).");
  } else {
    lines.push(
      "",
      hasRecords
        ? "No previous record to compare with."
        : "No records are read for a declaration not named board.yaml.",
    );
  }
  if (m.repos.length > 0) lines.push("", "Repos:", ...repoLines(m));
  const measures = Object.entries(m.measures);
  if (measures.length > 0) {
    const width = Math.max(...measures.map(([id]) => id.length));
    lines.push("", "Measures:");
    for (const [id, measure] of measures) {
      // A string (a file's name, a capture) is no amount: it takes no unit.
      const counted = typeof measure.value === "number" || Array.isArray(measure.value);
      const unit = counted ? ` ${displayPath(measure.unit)}` : "";
      const listed = Array.isArray(measure.value) ? " (paths in --json)" : "";
      const lane = measure.lane === undefined ? "" : `  [${measure.lane.join(", ")}]`;
      lines.push(`  ${id.padEnd(width)}  ${shownValue(measure.value)}${unit}${listed}${lane}`);
    }
  }
  const ratios = Object.entries(m.ratios);
  if (ratios.length > 0) {
    const width = Math.max(...ratios.map(([id]) => id.length));
    lines.push("", "Ratios:");
    for (const [id, ratio] of ratios) {
      lines.push(
        `  ${id.padEnd(width)}  ${shownValue(ratio.value)}  (${ratio.numerator} / ${ratio.denominator})`,
      );
    }
  }
  lines.push("", "Trail:", ...trailLines(m));
  lines.push("", "Integrity:", ...integrityLines(m));
  lines.push("", "Review gaps:", ...reviewGapsLines(m));
  lines.push("", "Portfolio:", ...portfolioLines(m));
  lines.push("", "Freshness:", ...freshnessLines(m));
  lines.push("", "Effort:", ...effortLines(m));
  lines.push("", "Components:", ...componentLines(m));
  lines.push("", "Axis:", ...axisLines(m));
  if (m.not_found.length > 0) {
    lines.push("", `Not measured (${m.not_found.length}):`);
    for (const missing of m.not_found)
      lines.push(`  ${missing.at}: ${displayPath(missing.reason)}`);
  }
  lines.push("", `Complete: ${m.complete ? "yes" : "no"}`, `Digest: ${m.digest}`);
  console.log(lines.join("\n"));
}

/**
 * Whether a path holds a character the guide's commands cannot carry: one that
 * acts on a terminal or ends a line (C0, DEL, C1, U+2028 / U+2029), or one that
 * reverses how the rest of the line reads (U+202A-U+202E, U+2066-U+2069).
 *
 * Narrower than what `displayPath` escapes on purpose. A zero-width character
 * or a byte order mark is shown escaped wherever basou shows a recorded text,
 * but a quoted shell word carries it as it is, and a real directory name holds
 * one often enough (an emoji sequence, a script that joins its letters) that
 * refusing the guide over it would refuse a workspace that works.
 */
function guideCannotCarry(path: string): boolean {
  for (const c of path) {
    const code = c.codePointAt(0) ?? 0;
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}
