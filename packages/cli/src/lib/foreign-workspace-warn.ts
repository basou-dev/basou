import { realpath } from "node:fs/promises";
import { dirname } from "node:path";
import {
  type BasouPaths,
  isPositionBoardLine,
  isPositionNearbyLine,
  isPositionPushLine,
  loadPortfolioConfig,
  PortfolioConfigMissingError,
  readMarkdownFile,
  type ViewLanguage,
  withholdOrientationLines,
} from "@basou/core";
import { type ForeignWorkspaceHit, scanForeignWorkspaceNames } from "./foreign-workspace-scan.js";

/**
 * The CLI half of foreign-workspace detection: read the portfolio registry and
 * scan a text basou is about to hand to an agent for the names of OTHER
 * registered workspaces.
 *
 * On the position and the protocol block, the scan never blocks. Refusing to
 * render one would stop `basou refresh` — the command the operator runs many
 * times a day — on prose they may have written deliberately; a warning they
 * can act on is the honest trade. The warning also names no workspace and
 * quotes no matched text: it reports WHERE to look, so the warning itself
 * cannot become the leak it is reporting. What basou hands an agent session
 * of a position — the session-start hook's output and `basou orient`'s stdout
 * — goes out with the lines that name another workspace withheld and a note
 * saying how many ({@link preparePositionHandover}); the file keeps them, so
 * the operator can find the record that carries the name. The check matches
 * names: it is not a containment boundary, and commands that print records as
 * they are stored (`basou task list`, say) are not filtered. A progress
 * board's record is the one thing refused outright
 * ({@link findForeignWorkspaceFields}): it is written for good and kept in git,
 * where a warning read once would not undo it.
 *
 * For the position and the protocol block, a missing registry yields `null`
 * (silence): the scan is a courtesy to an operator who registered several
 * workspaces, not a prerequisite for using basou with one. A registry that is
 * there but cannot be used yields `null` too, and the command says on stderr
 * that nothing was checked ({@link warnIfRegistryIgnored}).
 */

/** How many line numbers a warning spells out before summarizing the rest. */
const MAX_LISTED_LINES = 5;

/** What {@link findForeignWorkspaceNames} found: nothing is reported as `null`. */
export type ForeignWorkspaceReport = {
  /** Distinct registered workspaces (other than `selfPath`) named in the text. */
  workspaceCount: number;
  /** 1-based line numbers carrying one of those names, ascending. */
  lines: number[];
};

/**
 * Resolve a path through any symlink, falling back to the path itself. The
 * scanner matches lexically, so an aliased spelling would otherwise read as a
 * different workspace; `basou hook`'s registry check and the member-to-master
 * resolver both canonicalize the same way. A registry entry whose path no
 * longer exists still contributes its name, which is the useful behaviour: a
 * workspace that moved is exactly one whose old name is still in old records.
 */
async function canonicalize(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/** The registry, read once, as a check of texts for the names of workspaces other than one. */
export type ForeignNameCheck = {
  /** The registered workspaces other than the self that `text` names, and on which lines. */
  scan: (text: string) => ForeignWorkspaceHit[];
};

/**
 * Read the registry for checks against `selfPath`. `null` when it is missing
 * or cannot be read: the check is a courtesy to an operator who registered
 * several workspaces, not a prerequisite for using basou with one. Never
 * throws.
 *
 * Pass no `selfPath` for a text that belongs to no single workspace (the
 * user-global protocol block): then every registered workspace counts.
 */
export async function loadForeignNameCheck(args: {
  selfPath?: string | undefined;
  configPath?: string | undefined;
}): Promise<ForeignNameCheck | null> {
  let workspacePaths: string[];
  let selfPath: string | undefined;
  try {
    const workspaces = await loadPortfolioConfig(args.configPath);
    workspacePaths = await Promise.all(workspaces.map((w) => canonicalize(w.path)));
    selfPath = args.selfPath === undefined ? undefined : await canonicalize(args.selfPath);
  } catch {
    return null;
  }
  return { scan: (text) => scanForeignWorkspaceNames({ text, workspacePaths, selfPath }) };
}

/**
 * Say on stderr that the registry is there but cannot be used, and why, for a
 * command that went on without the check: `unchecked` ends the sentence by
 * naming what went out unchecked. Silent when there is no registry (nothing is
 * registered, so there is nothing to check against) or when it reads. Never
 * throws.
 */
export async function warnIfRegistryIgnored(args: {
  unchecked: string;
  configPath?: string | undefined;
}): Promise<void> {
  try {
    await loadPortfolioConfig(args.configPath);
  } catch (error: unknown) {
    if (error instanceof PortfolioConfigMissingError) return;
    console.error(ignoredRegistryWarning(error, args.unchecked));
  }
}

function ignoredRegistryWarning(error: unknown, unchecked: string): string {
  const why = error instanceof Error ? error.message : String(error);
  return `basou: ignoring ~/.basou/portfolio.yaml (${why.replace(/\.$/, "")}); ${unchecked} not checked for the names of other registered workspaces.`;
}

/**
 * The text as it goes out: a lone surrogate half becomes the replacement
 * character it is written as in UTF-8, so the scan reads what a reader gets.
 */
function asWritten(text: string): string {
  return Buffer.from(text, "utf8").toString("utf8");
}

/**
 * Whether a line is shaped like one of the three the scan passes over: the
 * progress-board line (basou's own words around a date and a version), and the
 * counts of uncaptured Codex sessions and of repositories that may push
 * elsewhere than declared (the same around a number).
 */
function isFixedLine(line: string): boolean {
  return isPositionBoardLine(line) || isPositionNearbyLine(line) || isPositionPushLine(line);
}

/**
 * Scan a position as written, but for the lines of basou's own words
 * ({@link isFixedLine}); blanked, not dropped, so the line numbers stay the
 * text's. `isExempt` says which lines of that shape may be passed over: by
 * default all of them (the file alone cannot tell more), and for a rendered
 * position only those made from no recorded text -- a line made from a
 * session's label can be shaped like the board line too.
 */
function scanPositionText(
  check: ForeignNameCheck,
  text: string,
  isExempt: (line: string, index: number) => boolean = isFixedLine,
): ForeignWorkspaceHit[] {
  return check.scan(
    asWritten(text)
      .split("\n")
      .map((line, index) => (isExempt(line, index) ? "" : line))
      .join("\n"),
  );
}

/**
 * Scan `text` for the names of registered workspaces other than `selfPath`.
 * Returns `null` when nothing was found or when the registry cannot be used —
 * the caller warns only on a non-null result. Never throws: a broken registry
 * must not fail the command it was advising.
 *
 * Pass no `selfPath` for a text that belongs to no single workspace (the
 * user-global protocol block): then every registered workspace counts.
 */
export async function findForeignWorkspaceNames(args: {
  text: string;
  selfPath?: string | undefined;
  configPath?: string | undefined;
}): Promise<ForeignWorkspaceReport | null> {
  const check = await loadForeignNameCheck(args);
  if (check === null) return null;
  const hits = scanPositionText(check, args.text);
  if (hits.length === 0) return null;
  const lines = [...new Set(hits.flatMap((h) => h.lines))].sort((a, b) => a - b);
  return { workspaceCount: hits.length, lines };
}

/** A rendered position, with what a session must be kept from judged per line. */
export type PositionToHandOver = {
  /** The body as `.basou/orientation.md` holds it, without the trailing newline. */
  body: string;
  /** For each line of `body`, the recorded texts it was made from, whole. */
  lineSources: readonly (readonly string[])[];
  language: ViewLanguage;
};

/**
 * Which lines of a rendered position name a registered workspace other than
 * the self. A line counts when a recorded text it was made from names one --
 * read whole, since a cut can leave only the start of a name -- or when the
 * line as written does: the second pass catches what the first was not told
 * about. Line numbers are 1-based, as the file holds them. `null` when no line
 * names one. Throws when the sources do not match the body line for line.
 */
export function findNamedPositionLines(
  position: Pick<PositionToHandOver, "body" | "lineSources">,
  check: ForeignNameCheck,
): ForeignWorkspaceReport | null {
  const bodyLines = position.body.split("\n");
  if (position.lineSources.length !== bodyLines.length) {
    throw new Error("The position's line sources do not match its lines.");
  }
  const named = new Set<number>();
  const workspaces = new Set<string>();
  position.lineSources.forEach((sources, index) => {
    for (const source of sources) {
      const hits = check.scan(asWritten(source));
      if (hits.length === 0) continue;
      named.add(index + 1);
      for (const hit of hits) workspaces.add(hit.workspacePath);
    }
  });
  const isExempt = (line: string, index: number): boolean =>
    isFixedLine(line) && (position.lineSources[index]?.length ?? 0) === 0;
  for (const hit of scanPositionText(check, position.body, isExempt)) {
    workspaces.add(hit.workspacePath);
    for (const line of hit.lines) named.add(line);
  }
  if (named.size === 0) return null;
  return { workspaceCount: workspaces.size, lines: [...named].sort((a, b) => a - b) };
}

/**
 * Thrown when the lines that name another workspace were found but could not
 * be withheld, carrying what was found, so a caller that prints the position
 * whole can still say which lines carry the names.
 */
export class PositionWithholdError extends Error {
  readonly report: ForeignWorkspaceReport;
  constructor(report: ForeignWorkspaceReport, options?: { cause?: unknown }) {
    super("The lines that name another registered workspace could not be withheld.", options);
    this.name = "PositionWithholdError";
    this.report = report;
  }
}

/** What an agent session is handed of a position. */
export type PositionHandover =
  /** No registry to check against: the position goes over whole, as before. */
  | { checked: false }
  /**
   * `text` is what the session gets: the body, with the lines `report` names
   * withheld and a note on how many. Equal to the body when `report` is null.
   */
  | { checked: true; text: string; report: ForeignWorkspaceReport | null };

/**
 * Prepare the position basou hands an agent session -- the session-start
 * hook's output, and `basou orient`'s stdout, which is mostly read by an agent
 * in a session too: the lines that name a registered workspace other than the
 * self are withheld, each run of them replaced by one line saying how many,
 * and a line under the generated line says how many in all. Nothing names the
 * workspace or the text that matched. The file keeps every line.
 *
 * Before handing it over, the text as it will go out is scanned once more:
 * the notice and the replacements are basou's words, and a workspace named
 * like one of them would be named by them.
 *
 * Throws when the lines cannot be judged or replaced, or when a name survives
 * the replacement ({@link PositionWithholdError} once the lines were judged),
 * so that each caller decides what a position it could not filter becomes:
 * the hook says nothing, `basou orient` prints it whole and says so.
 *
 * `replace` is {@link withholdOrientationLines} unless a test replaces it.
 */
export async function preparePositionHandover(args: {
  position: PositionToHandOver;
  selfPath: string;
  configPath?: string | undefined;
  replace?: typeof withholdOrientationLines;
}): Promise<PositionHandover> {
  const check = await loadForeignNameCheck({
    selfPath: args.selfPath,
    configPath: args.configPath,
  });
  if (check === null) return { checked: false };
  const report = findNamedPositionLines(args.position, check);
  if (report === null) return { checked: true, text: args.position.body, report: null };
  const withheld = new Set(report.lines.map((line) => line - 1));
  // The last scan may pass over the lines the first one did, by their text.
  const bodyLines = args.position.body.split("\n");
  const fixedLines = new Set(
    bodyLines.filter(
      (line, index) =>
        !withheld.has(index) &&
        isFixedLine(line) &&
        (args.position.lineSources[index]?.length ?? 0) === 0,
    ),
  );
  let text: string;
  try {
    text = (args.replace ?? withholdOrientationLines)(
      args.position.body,
      withheld,
      args.position.language,
    );
  } catch (error: unknown) {
    throw new PositionWithholdError(report, { cause: error });
  }
  if (scanPositionText(check, text, (line) => fixedLines.has(line)).length > 0) {
    throw new PositionWithholdError(report);
  }
  return { checked: true, text, report };
}

/** Which of several texts name another registered workspace, or why none was checked. */
export type ForeignWorkspaceFields =
  | { status: "checked"; at: string[] }
  | { status: "no_registry" }
  /** `warning` says so, and why, for the caller to print. */
  | { status: "unreadable"; warning: string };

/**
 * Scan each of several texts, each named by where it is, for the names of
 * registered workspaces other than `selfPath`, reading the registry once.
 * Says which texts name one (never which workspace), or that there is no
 * registry to check against, or that it could not be read. Never throws.
 */
export async function findForeignWorkspaceFields(args: {
  fields: readonly { at: string; text: string }[];
  /** What the fields are part of, with its verb, for the warning: `the record's input was`. */
  unchecked: string;
  selfPath: string;
  configPath?: string | undefined;
}): Promise<ForeignWorkspaceFields> {
  let workspacePaths: string[];
  let selfPath: string;
  try {
    const workspaces = await loadPortfolioConfig(args.configPath);
    workspacePaths = await Promise.all(workspaces.map((w) => canonicalize(w.path)));
    selfPath = await canonicalize(args.selfPath);
  } catch (error: unknown) {
    return error instanceof PortfolioConfigMissingError
      ? { status: "no_registry" }
      : { status: "unreadable", warning: ignoredRegistryWarning(error, args.unchecked) };
  }
  const at = args.fields
    .filter(
      (field) =>
        scanForeignWorkspaceNames({ text: field.text, workspacePaths, selfPath }).length > 0,
    )
    .map((field) => field.at);
  return { status: "checked", at };
}

/**
 * Render the line numbers for a warning: the first few spelled out, the rest
 * counted, with the noun agreeing with the count. A position can name another
 * workspace on many lines, and a warning that prints forty numbers is one
 * nobody finishes reading.
 */
export function describeForeignWorkspaceLines(lines: number[]): string {
  const listed = lines.slice(0, MAX_LISTED_LINES).join(", ");
  const rest = lines.length - MAX_LISTED_LINES;
  const numbers = rest > 0 ? `${listed} and ${rest} more` : listed;
  return `${lines.length === 1 ? "line" : "lines"} ${numbers}`;
}

/**
 * The warning printed after a position was rendered. `where` is the position
 * file's own path, spelled in full: one `basou refresh --portfolio` run scans
 * fifteen workspaces in a row, and a warning that says only
 * `.basou/orientation.md` names none of them. The path is the SCANNED
 * workspace's — the self, whose path this command already prints — never the
 * matched one; the line numbers are the file's.
 *
 * `withheld` says what happened to those lines in what basou hands a session:
 * normally they are withheld, and the warning says so and what the check does
 * not cover. When `basou orient` could not withhold them, it printed them, and
 * the warning says that instead -- never that it withheld what it did not;
 * under `--quiet` it printed nothing, and the warning says what that leaves.
 */
export function positionForeignWorkspaceWarning(
  report: ForeignWorkspaceReport,
  where: string,
  withheld: "withheld" | "not_withheld" | "not_withheld_quiet" = "withheld",
): string {
  const subject =
    report.workspaceCount === 1
      ? "names another registered workspace"
      : `names ${report.workspaceCount} other registered workspaces`;
  const head =
    `basou: this workspace's position ${subject} ` +
    `(${where}, ${describeForeignWorkspaceLines(report.lines)}). `;
  if (withheld === "not_withheld") {
    return `${head}Those lines could not be withheld from this output: it carries those names.`;
  }
  if (withheld === "not_withheld_quiet") {
    return (
      `${head}Those lines could not be withheld: the session-start hook hands over nothing ` +
      "while that is so, and `basou orient` without --quiet prints them as they are."
    );
  }
  return (
    head +
    "Those lines are withheld from what basou hands an agent session " +
    "(the session-start hook's output and `basou orient`'s stdout), and a note there says how many; " +
    "the file keeps them so you can find the record that carries the name. " +
    "The check matches names: a line that describes another workspace without naming it is not withheld, " +
    "and commands that print records as stored (`basou task list`, for instance) are not filtered."
  );
}

/**
 * The warning printed for the standing-protocol block, after a successful sync.
 * This one is sharper than the position's — the block goes to the user-global
 * instructions file, so a name in it reaches every project on the machine — and
 * it must say two things the position's does not: the line numbers count from
 * the block, not from the file (the block is written at an offset that depends
 * on what the operator already had there), and only basou's own block is
 * checked. The rest of that file is the operator's prose, which basou renders
 * nothing into and does not inspect.
 */
export function protocolForeignWorkspaceWarning(report: ForeignWorkspaceReport): string {
  const subject =
    report.workspaceCount === 1
      ? "names a registered workspace"
      : `names ${report.workspaceCount} registered workspaces`;
  return (
    `basou: the protocol block ${subject} ` +
    `(block ${describeForeignWorkspaceLines(report.lines)}, counted from the block's first line, not the file's). ` +
    "Standing protocols are written to the user-global CLAUDE.md, which every project on this machine loads, " +
    "so a workspace-specific name there reaches every workspace's sessions. " +
    "Only the basou-managed block is checked; the rest of that file is not basou's to inspect. " +
    "Advisory only: nothing was withheld."
  );
}

/**
 * The position a refresh last wrote for a store, kept beside the refresh
 * result rather than in it: the result is printed as JSON, and the line
 * sources are only for the warning below.
 */
const writtenPositions = new WeakMap<BasouPaths, PositionToHandOver>();

/** Remember the position just written to `paths`' orientation file, for the warning. */
export function rememberWrittenPosition(paths: BasouPaths, position: PositionToHandOver): void {
  writtenPositions.set(paths, position);
}

/**
 * Read back the position a caller just regenerated and warn if it names other
 * registered workspaces, or say that the registry could not be used to tell. For the writers that do not hold the rendered body —
 * `basou refresh` and the view server's refresh route — which is why it reads
 * the file instead of taking the text. When the file holds what this process
 * last wrote there, lines are judged as the session-start hook judges them, by
 * the whole texts they were made from; otherwise by the file as written.
 *
 * Never throws and never changes the caller's outcome: a refresh that succeeded
 * must not be reported as failed because an advisory could not be computed.
 */
export async function warnIfPositionNamesOtherWorkspaces(args: {
  paths: BasouPaths;
  configPath?: string | undefined;
}): Promise<void> {
  try {
    const file = await readMarkdownFile(args.paths.files.orientation);
    if (file === null) return;
    const check = await loadForeignNameCheck({
      selfPath: dirname(args.paths.root),
      configPath: args.configPath,
    });
    if (check === null) {
      await warnIfRegistryIgnored({
        unchecked: "this workspace's position was",
        configPath: args.configPath,
      });
      return;
    }
    const written = writtenPositions.get(args.paths);
    const body = file.replace(/\n$/, "");
    const report =
      written !== undefined && asWritten(written.body) === body
        ? findNamedPositionLines(written, check)
        : findNamedPositionLines({ body, lineSources: body.split("\n").map(() => []) }, check);
    if (report !== null) {
      console.error(positionForeignWorkspaceWarning(report, args.paths.files.orientation));
    }
  } catch {
    // Advisory only: never let the check itself fail the command it advises.
  }
}
