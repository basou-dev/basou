import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import {
  acquireLock,
  appendEventToExistingSession,
  assertBasouRootSafe,
  assertLockStoreSafe,
  type BasouPaths,
  basouPaths,
  displayPath,
  displayProse,
  displayText,
  EVENT_SCHEMA_VERSION,
  type Event,
  enumerateSessionEntries,
  findErrorCode,
  type ImportSessionOptions,
  type ImportSessionResult,
  importSessionFromJson,
  indentContinuation,
  LOCAL_CLI_EVENT_SOURCE,
  loadSessionEntries,
  lstatSessionFile,
  normalizeSessionTimestamps,
  type RechainResult,
  readAllEvents,
  readManifest,
  readObservedDuration,
  readYamlFile,
  rechainSessionInPlace,
  resolveSessionId,
  resolveTaskId,
  SESSION_IMPORT_SCHEMA_VERSION,
  type Session,
  SessionFileNotAFileError,
  SessionImportPayloadSchema,
  SessionSchema,
  type SessionStatus,
  SessionStatusSchema,
  sessionWorkStatsFromEvents,
} from "@basou/core";
import { type Command, InvalidArgumentError } from "commander";
import {
  isVerbose,
  printReplayWarning,
  printSessionListSkip,
  renderCliError,
} from "../lib/error-render.js";
import { formatDurationMs } from "../lib/format-duration.js";
import { refuseDashInputFile } from "../lib/input-file.js";
import { resolveBasouRootForCommand } from "../lib/repo-root.js";
import { sliceWhole } from "../lib/whole-slice.js";

const SES_PREFIX = "ses_";
const TASK_PREFIX = "task_";
const SHORT_ID_BASE_LEN = 6;
/** The column where a `session show` field's value starts (`Invocation:    `). */
const FIELD_INDENT = " ".repeat(15);
/** Indent of a command line's continuation lines in the event listing, past the listing's own two. */
const EVENT_CONTINUATION_INDENT = " ".repeat(6);
const SHORT_ID_MAX_LEN = 26; // ULID body length

const STATUS_VALUES = SessionStatusSchema.options;

export type SessionListOptions = {
  json?: boolean;
  status?: SessionStatus;
  verbose?: boolean;
};

export type SessionShowOptions = {
  json?: boolean;
  events?: boolean;
  last?: number;
  fullPath?: boolean;
  verbose?: boolean;
};

export type SessionContext = {
  /** Defaults to `process.cwd()`. Injectable for tests. */
  cwd?: string;
  /** Defaults to `() => new Date()`. Injectable so the `session show` work
   * span is deterministic in tests and for a running session. */
  nowProvider?: () => Date;
};

export type SessionRechainOptions = {
  session?: string;
  all?: boolean;
  dryRun?: boolean;
  json?: boolean;
  verbose?: boolean;
};

/** One row of `basou session rechain` output. */
export type RechainRow = {
  session_id: string;
  status: "rechained" | "skipped" | "error";
  /** Skip reason, present when status is "skipped". */
  reason?: Extract<RechainResult, { status: "skipped" }>["reason"];
  /** Chained event count, present when status is "rechained". */
  event_count?: number;
  /** Fixed error message, present when status is "error". */
  message?: string;
};

type SessionListRecord = {
  sessionId: string;
  session: Session;
  suspect: boolean;
  suspectReason: string | null;
};

/**
 * Wire `basou session list` and `basou session show <id>` onto `program`.
 *
 * The `session` group is registered up front so future subcommands
 * (`note`, `import`) added in later steps slot under the same group without
 * changing the externally visible CLI surface.
 */
export function registerSessionCommand(program: Command): void {
  const session = program
    .command("session")
    .description("Inspect Basou sessions stored under .basou/sessions/");

  session
    .command("list")
    .description("List sessions in the current workspace (newest first)")
    .option("--json", "Output the list as a JSON array")
    .option(
      "--status <state>",
      `Filter by session status (one of: ${STATUS_VALUES.join(", ")})`,
      parseSessionStatus,
    )
    .option("-v, --verbose", "Show error causes")
    .action(async (options: SessionListOptions) => {
      await runSessionList(options);
    });

  session
    .command("show <id>")
    .description("Show a session's metadata and recent events")
    .option("--json", "Output the session and events as JSON")
    .option("--events", "List all events instead of just the trailing few")
    .option("--last <n>", "Number of trailing events to display (default: 5)", parsePositiveInt)
    .option(
      "--full-path",
      "Show working_directory as an absolute path instead of repository-relative",
    )
    .option("-v, --verbose", "Show error causes")
    .action(async (id: string, options: SessionShowOptions) => {
      await runSessionShow(id, options);
    });

  session
    .command("import")
    .description("Import a session from a JSON file")
    .requiredOption("--format <format>", "Input format (currently only 'json')", parseImportFormat)
    .requiredOption("--from <path>", "Path to the input JSON file")
    .option("--label <text>", "Override the session label", parseLabelOverride)
    .option("--task <task_id>", "Override the session task_id", parseTaskIdOverride)
    .option("--dry-run", "Validate input only; do not write to disk")
    .option("--json", "Output the result as JSON")
    .option("-v, --verbose", "Show error causes")
    .action(async (options: SessionImportOptions) => {
      await runSessionImport(options);
    });

  session
    .command("note <session_id>")
    .description("Append a note_added event to an existing session")
    .option("--body <text>", "Note body (inline)", parseNoteBodyOption)
    .option("--from-file <path>", "Read note body from a file")
    .option("--json", "Output the result as JSON")
    .option("-v, --verbose", "Show error causes")
    .action(async (sessionIdInput: string, options: SessionNoteOptions) => {
      await runSessionNote(sessionIdInput, options);
    });

  session
    .command("rechain")
    .description(
      "Add the tamper-evidence hash chain, in place, to imported sessions created before chaining existed",
    )
    .option("--session <id>", "Rechain a single session (unique id prefix accepted)")
    .option("--all", "Rechain every session in the workspace")
    .option("--dry-run", "Compute the outcomes only; do not write")
    .option("--json", "Output the outcomes as JSON")
    .option("-v, --verbose", "Show error causes")
    .action(async (options: SessionRechainOptions) => {
      await runSessionRechain(options);
    });
}

/**
 * Programmatic entry for `basou session list` that owns process exit state.
 * Tests targeting only the success path or the thrown error should prefer
 * {@link doRunSessionList}.
 */
export async function runSessionList(
  options: SessionListOptions,
  ctx: SessionContext = {},
): Promise<void> {
  try {
    await doRunSessionList(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

/**
 * Pure runner for `session list`. Throws on any failure with a pathless
 * message; native errors are attached as `cause` for verbose surfacing.
 */
export async function doRunSessionList(
  options: SessionListOptions,
  ctx: SessionContext,
): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const repositoryRoot = await resolveRepositoryRootForSession(cwd, "list");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);

  // Orchestration is delegated to core's `loadSessionEntries`. To preserve
  // the existing stderr surface ("Skipped <sid>: <reason>" and
  // "Warning: skipped suspect check for <sid>: events.jsonl unreadable"),
  // map onSkip / onWarning on the CLI side.
  const now = new Date();
  const records: SessionListRecord[] = (
    await loadSessionEntries(paths, {
      now,
      onWarning: (w, sid) => printReplayWarning(w, sid),
      onSkip: (sid, reason) => printSessionListSkip(sid, reason),
    })
  ).map((entry) => ({
    sessionId: entry.sessionId,
    session: entry.session,
    suspect: entry.suspect,
    suspectReason: entry.suspectReason,
  }));

  if (records.length === 0) {
    printNoSessions(options);
    return;
  }

  // started_at desc using Date.parse to normalize across timezone offsets;
  // a lexicographic compare would swap two timestamps that point at the same
  // instant when their offsets differ.
  records.sort(
    (a, b) => Date.parse(b.session.session.started_at) - Date.parse(a.session.session.started_at),
  );

  const filtered =
    options.status !== undefined
      ? records.filter((r) => r.session.session.status === options.status)
      : records;

  if (filtered.length === 0) {
    printNoSessions(options);
    return;
  }

  if (options.json === true) {
    console.log(
      JSON.stringify(
        filtered.map((r) => ({
          ...r.session.session,
          suspect: r.suspect,
          suspect_reason: r.suspectReason,
        })),
        null,
        2,
      ),
    );
  } else {
    printSessionListText(filtered);
  }
}

/**
 * Programmatic entry for `basou session show <id>`. See {@link runSessionList}
 * for the split pattern rationale.
 */
export async function runSessionShow(
  idInput: string,
  options: SessionShowOptions,
  ctx: SessionContext = {},
): Promise<void> {
  try {
    await doRunSessionShow(idInput, options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function doRunSessionShow(
  idInput: string,
  options: SessionShowOptions,
  ctx: SessionContext,
): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const repositoryRoot = await resolveRepositoryRootForSession(cwd, "show");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);

  const sessionId = await resolveSessionId(paths, idInput);

  const sessionDir = join(paths.sessions, sessionId);
  const sessionYamlPath = join(sessionDir, "session.yaml");
  // A session.yaml that is a symlink or anything but a regular file is not
  // followed: the command stops with the error saying so.
  const yamlKind = await lstatSessionFile(paths, sessionId, "session.yaml").catch(
    (error: unknown) => {
      throw new Error("Failed to read session", { cause: error });
    },
  );
  if (yamlKind === "symlink" || yamlKind === "not_a_file") {
    throw new SessionFileNotAFileError(sessionId, "session.yaml", yamlKind);
  }
  let session: Session;
  try {
    const raw = await readYamlFile(sessionYamlPath);
    session = SessionSchema.parse(normalizeSessionTimestamps(raw));
  } catch (error: unknown) {
    if (findErrorCode(error, "ENOENT")) {
      throw new Error(`Session not found: ${idInput}`);
    }
    throw new Error("Failed to read session", { cause: error });
  }

  // A dropped line means the stream is incomplete in a way replay cannot see,
  // which the work summary needs to know before it calls a 0 the truth.
  let eventsLostLines = 0;
  const events = await readAllEvents(paths, sessionId, {
    onWarning: (w) => {
      if (w.kind === "malformed_json" || w.kind === "schema_violation") eventsLostLines++;
      printReplayWarning(w, sessionId);
    },
  });

  if (options.json === true) {
    console.log(JSON.stringify({ session: session.session, events }, null, 2));
    return;
  }

  const now = ctx.nowProvider?.() ?? new Date();
  printSessionShowText(session, events, options, repositoryRoot, now, eventsLostLines);
}

function suspectLabel(reason: string | null): string {
  if (reason === "events_say_ended_but_yaml_running") return " ⚠ ended (yaml stale)";
  if (reason === "running_no_end_event") return " ⚠ no end event";
  return "";
}

function printSessionListText(records: SessionListRecord[]): void {
  // Grow the SHORT_ID column to the first length where every prefix is
  // unique. Without this an ambiguous prefix would copy-paste from the list
  // and fail `resolveSessionId` with "Ambiguous session id".
  const shortLen = computeUniquePrefixLen(records.map((r) => r.sessionId));
  const rows = records.map((r) => {
    const sid = sliceShort(r.sessionId, shortLen);
    const status = `${r.session.session.status}${suspectLabel(r.suspectReason)}`;
    const source = r.session.session.source.kind;
    const startedAt = r.session.session.started_at;
    const fileCount = r.session.session.related_files.length;
    const filesSuffix = fileCount > 0 ? ` (${fileCount} files)` : "";
    // A label is recorded text; printed to a terminal, an ESC in it would act.
    const label = displayText(r.session.session.label ?? "") + filesSuffix;
    return { sid, status, source, startedAt, label };
  });

  const widths = {
    sid: maxLen(
      rows.map((r) => r.sid),
      "SHORT_ID".length,
    ),
    status: maxLen(
      rows.map((r) => r.status),
      "STATUS".length,
    ),
    source: maxLen(
      rows.map((r) => r.source),
      "SOURCE".length,
    ),
    startedAt: maxLen(
      rows.map((r) => r.startedAt),
      "STARTED_AT".length,
    ),
  };

  console.log(
    `${pad("SHORT_ID", widths.sid)}  ${pad("STATUS", widths.status)}  ${pad("SOURCE", widths.source)}  ${pad("STARTED_AT", widths.startedAt)}  LABEL`,
  );
  for (const row of rows) {
    console.log(
      `${pad(row.sid, widths.sid)}  ${pad(row.status, widths.status)}  ${pad(row.source, widths.source)}  ${pad(row.startedAt, widths.startedAt)}  ${row.label}`,
    );
  }
}

function printSessionShowText(
  session: Session,
  events: Event[],
  options: SessionShowOptions,
  repositoryRoot: string,
  now: Date,
  eventsLostLines: number,
): void {
  const s = session.session;
  console.log(`Session: ${s.id}  (status: ${s.status})`);
  console.log(`Source:        ${s.source.kind} (v${s.source.version})`);
  console.log(`Workspace:     ${s.workspace_id}`);
  console.log(`Started at:    ${s.started_at}`);
  if (s.ended_at !== undefined) {
    console.log(`Ended at:      ${s.ended_at}`);
  }
  // Every value below that came from the record is shown by the display rule:
  // a working directory, a command line or a label can carry an ESC byte,
  // which a terminal would take as an instruction rather than a character.
  console.log(
    `Working dir:   ${displayText(formatWorkingDir(s.working_directory, repositoryRoot, options))}`,
  );
  const invocationArgs = s.invocation.args.length > 0 ? ` ${s.invocation.args.join(" ")}` : "";
  // A command line keeps its line breaks (a heredoc reads as one), and the
  // lines after the first are indented so none can pass for a field of its own.
  console.log(
    `Invocation:    ${indentContinuation(displayProse(`${s.invocation.command}${invocationArgs}`), FIELD_INDENT)}`,
  );
  if (s.invocation.exit_code !== null) {
    console.log(`Exit code:     ${s.invocation.exit_code}`);
  }
  if (s.label !== undefined) {
    console.log(`Label:         ${displayText(s.label)}`);
  }
  console.log(`Related files: ${formatRelatedFiles(s.related_files)}`);

  console.log("");
  console.log(`Events: ${events.length} total`);
  const counts = countByType(events);
  for (const [type, n] of counts) {
    console.log(`  ${pad(`${type}:`, 24)} ${n}`);
  }

  console.log("");
  console.log(`Work:          ${formatSessionWork(session, events, now, eventsLostLines)}`);

  if (events.length === 0) return;

  const last = options.last ?? 5;
  const showAll = options.events === true && options.last === undefined;
  const slice = showAll ? events : events.slice(-last);
  const heading = showAll ? "All events:" : `Last ${slice.length} events:`;
  console.log("");
  console.log(heading);
  for (const ev of slice) {
    console.log(`  ${formatEventLine(ev)}`);
  }
}

/**
 * One-line work summary for `session show`: output volume + action counts +
 * time proxies, reusing the same per-session computation as `basou stats`.
 * `command n/a (no duration observed, or the stream was not read in full)`
 * flags a session that ran commands none of which was timed, or whose stream
 * lost a line to malformed JSON or a schema violation — "ran no commands" is
 * unbacked when the stream was not read in full, and the rendered string names
 * both causes because this surface cannot tell them apart. (The other
 * incomplete case, an unreadable events.jsonl, cannot reach here: `session
 * show` fails earlier.) A session that ran none and whose stream
 * WAS read in full reports its truthful 0ms. A session that timed only SOME of
 * its commands reports a floor and is not marked, because one boolean cannot
 * carry "all", "some" and "none".
 */
function formatSessionWork(
  session: Session,
  events: Event[],
  now: Date,
  eventsLostLines: number,
): string {
  const w = sessionWorkStatsFromEvents(
    session.session.id,
    session.session,
    events,
    now,
    false,
    eventsLostLines,
  );
  const parts: string[] = [];
  if (w.tokens.output > 0) parts.push(`${w.tokens.output.toLocaleString("en-US")} output tokens`);
  parts.push(`${w.commandCount} cmd / ${w.fileChangedCount} files / ${w.decisionCount} dec`);
  const activeBasis = w.activeTimeBasis === "engaged-turns" ? "turns" : "events";
  parts.push(`active ${formatDurationMs(w.activeTimeMs)} (${activeBasis})`);
  if (w.availability.machineActive) {
    parts.push(`machine ${formatDurationMs(w.machineActiveTimeMs)}`);
  }
  parts.push(`span ${formatDurationMs(w.sessionSpanMs)}${w.open ? " (open)" : ""}`);
  parts.push(
    w.availability.commandTime
      ? `command ${formatDurationMs(w.commandTimeMs)}`
      : "command n/a (no duration observed, or the stream was not read in full)",
  );
  return parts.join(", ");
}

function formatWorkingDir(
  workingDir: string,
  repositoryRoot: string,
  options: SessionShowOptions,
): string {
  if (options.fullPath === true) return workingDir;

  // v0.3 sanitized sessions write `working_directory` as a relative form
  // (`~/projects/foo`, `src/sub`, `.`, etc.) rather than the absolute
  // path the older write paths used. path.relative against a relative
  // input would silently resolve it against process.cwd and produce
  // nonsense like `<cwd>/~/projects/foo`, so the relative form must be
  // surfaced verbatim. The one literal we collapse is `.`, which means
  // "the session ran at the repo root" — same semantic as an absolute
  // workingDir equal to repositoryRoot.
  if (!isAbsolute(workingDir)) {
    if (workingDir === ".") return "<repository_root>";
    return workingDir;
  }

  if (workingDir === repositoryRoot) return "<repository_root>";
  const rel = relative(repositoryRoot, workingDir);
  if (rel.length === 0 || rel === ".") return "<repository_root>";
  // Outside-repo working directories surface as a `../...` relative path
  // rather than the absolute path so the default-display contract holds
  // even for sessions recorded from a sibling checkout. `--full-path` is
  // the explicit opt-in for the absolute form. A name that merely begins with
  // two dots (`..notes`) is inside the repo and keeps the `./` prefix.
  if (rel === ".." || rel.startsWith(`..${sep}`)) return rel;
  return `./${rel}`;
}

function formatRelatedFiles(files: readonly string[]): string {
  if (files.length === 0) return "0 paths";
  // Printed to a terminal: an ESC byte in a name would be an instruction to it.
  const head = files.slice(0, 3).map(displayPath).join(", ");
  const remaining = files.length - 3;
  if (remaining <= 0) return `${files.length} paths (${head})`;
  return `${files.length} paths (${head}, ... +${remaining} more)`;
}

function countByType(events: readonly Event[]): Array<[string, number]> {
  const map = new Map<string, number>();
  for (const ev of events) {
    map.set(ev.type, (map.get(ev.type) ?? 0) + 1);
  }
  return [...map.entries()];
}

/**
 * One line of the event listing. The summary carries recorded text, so it is
 * shown by the display rule: on one line, except a command line, which keeps
 * its line breaks with the lines after the first indented past the listing's
 * own, so a recorded command cannot print a line that reads as another event.
 * Escaping what is already escaped changes nothing: an escape is printable
 * ASCII, and a backslash is not escaped.
 */
function formatEventLine(ev: Event): string {
  const summary =
    ev.type === "command_executed"
      ? indentContinuation(displayProse(eventVariantSummary(ev)), EVENT_CONTINUATION_INDENT)
      : displayText(eventVariantSummary(ev));
  return `${ev.occurred_at} [${displayText(ev.source)}]  ${ev.type}  ${summary}`;
}

function eventVariantSummary(ev: Event): string {
  switch (ev.type) {
    case "command_executed": {
      const argsPart = ev.args.length > 0 ? ` ${ev.args.join(" ")}` : "";
      // A null field is an absent OBSERVATION, and each one is named as such
      // rather than given a plausible-looking stand-in. `exit=signal` used to be
      // printed for every null, which asserted a terminating signal for the far
      // more common case of a source that never recorded an outcome at all.
      const executorPart = ev.command ?? "(executor unrecorded)";
      const exitPart = ev.exit_code === null ? "exit=unknown" : `exit=${ev.exit_code}`;
      // Read through the shared rule, not off the field: a stored 0 means
      // unobserved on every version, just as null does.
      const observedDuration = readObservedDuration(ev);
      const durationPart = observedDuration === null ? "duration=unknown" : `${observedDuration}ms`;
      return `${executorPart}${argsPart} (${exitPart}, ${durationPart})`;
    }
    case "git_snapshot":
      return `branch=${ev.branch} dirty=${ev.dirty}`;
    case "file_changed":
      return `${ev.change_type} ${displayPath(ev.path)}`;
    case "session_status_changed":
      return `${ev.from} -> ${ev.to}`;
    case "session_started":
      return "(start)";
    case "session_ended":
      return ev.exit_code !== undefined ? `exit_code=${ev.exit_code}` : "(end)";
    case "approval_requested":
      return `${ev.action.kind} risk=${ev.risk_level}`;
    case "approval_approved":
      return ev.resolver !== undefined ? `by ${ev.resolver}` : "(approved)";
    case "approval_rejected":
      return ev.resolver !== undefined ? `by ${ev.resolver}: ${ev.reason}` : ev.reason;
    case "approval_expired":
      return `approval=${ev.approval_id}`;
    case "decision_recorded":
      return ev.title;
    case "decision_voided": {
      const sup = ev.superseded_by !== undefined ? ` superseded by ${ev.superseded_by}` : "";
      const reason = typeof ev.reason === "string" && ev.reason.length > 0 ? `: ${ev.reason}` : "";
      return `voided ${ev.decision_id}${reason}${sup}`;
    }
    case "task_created":
      return ev.title;
    case "task_status_changed":
      return `${ev.from} -> ${ev.to}`;
    case "task_reconciled": {
      const createdPart =
        ev.removed_created_in_session !== null ? "1 created_in_session" : "0 created_in_session";
      return `task ${shortTaskId(ev.task_id)}: cleared ${ev.removed_linked_sessions.length} linked + ${createdPart}`;
    }
    case "task_linkage_refreshed": {
      const added = ev.added_linked_sessions.length;
      const removed = ev.removed_linked_sessions.length;
      const final = ev.final_count !== undefined ? ` final=${ev.final_count}` : "";
      return `task ${shortTaskId(ev.task_id)}: +${added} / -${removed} linked${final}`;
    }
    case "task_deleted":
      return `task ${shortTaskId(ev.task_id)}: ${ev.title} (deleted)`;
    case "task_archived":
      return `task ${shortTaskId(ev.task_id)}: ${ev.title} (archived)`;
    case "note_added":
      return ev.body.length > 80 ? `${sliceWhole(ev.body, 77)}...` : ev.body;
    case "review_recorded": {
      const verdict = ev.verdict !== undefined ? ` (${ev.verdict})` : "";
      const blocked =
        ev.blocked !== undefined && ev.blocked.length > 0 ? ` ${ev.blocked.length} blocked` : "";
      return `${ev.reviewer} -> ${ev.target}${verdict}${blocked}`;
    }
    case "adapter_output":
      return `${ev.stream} "${ev.summary}" raw_ref=${ev.raw_ref}`;
  }
}

function shortId(id: string): string {
  return sliceShort(id, SHORT_ID_BASE_LEN);
}

function shortTaskId(id: string): string {
  if (id.startsWith(TASK_PREFIX)) {
    return id.slice(TASK_PREFIX.length, TASK_PREFIX.length + SHORT_ID_BASE_LEN);
  }
  return id.slice(0, SHORT_ID_BASE_LEN);
}

function sliceShort(id: string, len: number): string {
  if (id.startsWith(SES_PREFIX)) {
    return id.slice(SES_PREFIX.length, SES_PREFIX.length + len);
  }
  return id.slice(0, len);
}

/**
 * Find the smallest length where every short_id derived from `sessionIds`
 * is unique. Starts at {@link SHORT_ID_BASE_LEN} and grows by 2 chars at a
 * time (mirroring git's automatic abbreviation behaviour). Caps at the full
 * ULID body length so a pathological collision still terminates.
 */
function computeUniquePrefixLen(sessionIds: readonly string[]): number {
  if (sessionIds.length <= 1) return SHORT_ID_BASE_LEN;
  for (let len = SHORT_ID_BASE_LEN; len <= SHORT_ID_MAX_LEN; len += 2) {
    const seen = new Set<string>();
    let collided = false;
    for (const sid of sessionIds) {
      const key = sliceShort(sid, len);
      if (seen.has(key)) {
        collided = true;
        break;
      }
      seen.add(key);
    }
    if (!collided) return len;
  }
  return SHORT_ID_MAX_LEN;
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function maxLen(values: readonly string[], floor: number): number {
  let max = floor;
  for (const v of values) if (v.length > max) max = v.length;
  return max;
}

/**
 * Resolve the repository root that owns the `.basou/` store for a session
 * subcommand, sharing the workspace-view fallback used by `orient` / `refresh`
 * (and the `project` commands): a git-untracked view dir that symlinks its
 * planning repo redirects to that repo (with a note on stderr) instead of failing
 * with "Not a git repository". Session commands previously resolved with the
 * git-only `resolveRepositoryRoot`, so `basou session list` died in a view; this
 * unifies them with the rest of the CLI.
 */
async function resolveRepositoryRootForSession(
  cwd: string,
  subcmd: "list" | "show" | "import" | "note" | "rechain",
): Promise<string> {
  return resolveBasouRootForCommand(cwd, `session ${subcmd}`);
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

function parsePositiveInt(raw: string): number {
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 1 || raw.trim() !== String(n)) {
    throw new Error(`Invalid number: ${raw}`);
  }
  return n;
}

function parseSessionStatus(raw: string): SessionStatus {
  const result = SessionStatusSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Invalid session status: ${raw}. Valid values: ${STATUS_VALUES.join(", ")}`);
  }
  return result.data;
}

function printNoSessions(options: SessionListOptions): void {
  if (options.json === true) {
    console.log("[]");
  } else {
    console.log("No sessions found.");
  }
}

// ----------------------------------------------------------------------------
// session import
// ----------------------------------------------------------------------------

export type SessionImportOptions = {
  format: "json";
  from: string;
  label?: string;
  task?: string;
  dryRun?: boolean;
  json?: boolean;
  verbose?: boolean;
};

/**
 * Programmatic entry for `basou session import`. Mirrors the wrapper /
 * pure-runner split used by list / show so tests can target either layer.
 */
export async function runSessionImport(
  options: SessionImportOptions,
  ctx: SessionContext = {},
): Promise<void> {
  try {
    await doRunSessionImport(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function doRunSessionImport(
  options: SessionImportOptions,
  ctx: SessionContext,
): Promise<void> {
  refuseDashInputFile("--from", options.from, { fileOnly: "the JSON" });
  const cwd = ctx.cwd ?? process.cwd();
  const repositoryRoot = await resolveRepositoryRootForSession(cwd, "import");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);

  const manifest = await readManifest(paths);

  const rawBody = await readInputFile(options.from);
  const json = parseJsonStrict(rawBody);

  const parsed = SessionImportPayloadSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error("Invalid import payload", { cause: parsed.error });
  }

  if (parsed.data.schema_version !== SESSION_IMPORT_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported import schema_version: ${parsed.data.schema_version} ` +
        `(expected ${SESSION_IMPORT_SCHEMA_VERSION}). The envelope's shape is ` +
        `published as @basou/core/schemas/session-import.schema.json; this ` +
        `version may move at a minor release, so a producer should read it ` +
        `from the installed @basou/core rather than pinning it.`,
    );
  }

  const importOptions: ImportSessionOptions = { dryRun: options.dryRun === true };
  if (options.label !== undefined) importOptions.labelOverride = options.label;
  if (options.task !== undefined) {
    importOptions.taskIdOverride = await resolveTaskId(paths, options.task);
  }

  const result = await importSessionFromJson(paths, manifest, parsed.data, importOptions);

  // Path sanitize visibility: the importer rewrites absolute / homedir
  // prefixes inside related_files[] and working_directory so the operator-
  // private layout does not leak into local state. Surface a single-line
  // warning when anything was actually rewritten — silence on zero so the
  // happy path stays quiet. The warning fires for dry-run too so the
  // operator can preview the rewrite before committing.
  const sanitizeReport = result.pathSanitizeReport;
  if (sanitizeReport.relatedFiles > 0 || sanitizeReport.workingDirectoryRewritten) {
    const wdCount = sanitizeReport.workingDirectoryRewritten ? 1 : 0;
    console.error(
      `Imported session: ${sanitizeReport.relatedFiles + wdCount} path(s) sanitized (related_files: ${sanitizeReport.relatedFiles}, working_directory: ${wdCount})`,
    );
  }

  printSessionImportResult(options, result);
}

async function readInputFile(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error: unknown) {
    if (findErrorCode(error, "ENOENT")) {
      throw new Error("Import source not found", { cause: error });
    }
    if (findErrorCode(error, "EISDIR")) {
      throw new Error("Import source is not a file", { cause: error });
    }
    throw new Error("Failed to read import source", { cause: error });
  }
}

function parseJsonStrict(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch (error: unknown) {
    throw new Error("Failed to parse import JSON", { cause: error });
  }
}

function parseImportFormat(raw: string): "json" {
  if (raw !== "json") {
    throw new InvalidArgumentError(`Unsupported format: ${raw}. Valid values: json`);
  }
  return "json";
}

function parseLabelOverride(raw: string): string {
  if (raw.length === 0) {
    throw new InvalidArgumentError("Label must not be empty");
  }
  return raw;
}

function parseTaskIdOverride(raw: string): string {
  if (raw.length === 0) {
    throw new InvalidArgumentError("Task id is empty");
  }
  return raw;
}

function printSessionImportResult(
  options: SessionImportOptions,
  result: ImportSessionResult,
): void {
  const isDry = options.dryRun === true;
  const sid = shortId(result.sessionId);
  if (options.json === true) {
    console.log(
      JSON.stringify({
        session_id: result.sessionId,
        event_count: result.eventCount,
        dry_run: isDry,
        source: { kind: result.finalSourceKind, version: "0.1.0" },
        status: result.finalStatus,
      }),
    );
    return;
  }

  if (isDry) {
    console.log(
      `Dry run: would import ${result.eventCount} events into ${sid} (illustrative ID; not reserved, no files written)`,
    );
    return;
  }

  console.log(
    `Imported session ${sid} (${result.eventCount} events) from ${basename(options.from)}`,
  );
}

// ----------------------------------------------------------------------------
// session note
// ----------------------------------------------------------------------------

const NOTE_BODY_PREVIEW_LIMIT = 80;
const NOTE_BODY_PREVIEW_HEAD = 77;

export type SessionNoteOptions = {
  body?: string;
  fromFile?: string;
  json?: boolean;
  verbose?: boolean;
};

/**
 * Programmatic entry for `basou session note <session_id>`. Appends a single
 * `note_added` event to an existing attachable session. `session.yaml` is
 * deliberately NOT modified.
 */
export async function runSessionNote(
  sessionIdInput: string,
  options: SessionNoteOptions,
  ctx: SessionContext = {},
): Promise<void> {
  try {
    await doRunSessionNote(sessionIdInput, options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function doRunSessionNote(
  sessionIdInput: string,
  options: SessionNoteOptions,
  ctx: SessionContext,
): Promise<void> {
  const hasBody = options.body !== undefined;
  const hasFromFile = options.fromFile !== undefined;
  if (!hasBody && !hasFromFile) {
    throw new Error("Provide --body or --from-file");
  }
  if (hasBody && hasFromFile) {
    throw new Error("--body and --from-file are mutually exclusive");
  }
  refuseDashInputFile("--from-file", options.fromFile, { textFlag: "--body" });

  const cwd = ctx.cwd ?? process.cwd();
  const repositoryRoot = await resolveRepositoryRootForSession(cwd, "note");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);

  const sessionId = await resolveSessionId(paths, sessionIdInput);

  const body = hasBody ? (options.body as string) : await readNoteFile(options.fromFile as string);
  if (body.length === 0) {
    throw new Error("Note body is empty");
  }

  const occurredAt = new Date().toISOString();
  const sesId = sessionId as `ses_${string}`;

  // Per-session lock guards the events.jsonl append + status read window
  // against a concurrent writer (decision record / task attach / another
  // session note on the same id). The lock is the caller's responsibility:
  // appendEventToExistingSession holds no lock so we can compose larger
  // critical sections (e.g. attach-flavoured task commands) under the same
  // lock without re-entrant deadlock.
  const sessionLock = await acquireLock(paths, "session", sesId);
  let result: Awaited<ReturnType<typeof appendEventToExistingSession>>;
  try {
    result = await appendEventToExistingSession({
      paths,
      sessionId: sesId,
      eventBuilder: (eventId) =>
        ({
          schema_version: EVENT_SCHEMA_VERSION,
          id: eventId,
          session_id: sesId,
          occurred_at: occurredAt,
          source: LOCAL_CLI_EVENT_SOURCE,
          type: "note_added",
          body,
        }) as Event,
    });
  } finally {
    await sessionLock.release();
  }

  printSessionNoteResult(options, sessionId, result.eventId, result.sessionStatus, body);
}

async function readNoteFile(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error: unknown) {
    if (findErrorCode(error, "ENOENT")) {
      throw new Error("Note source not found", { cause: error });
    }
    if (findErrorCode(error, "EISDIR")) {
      throw new Error("Note source is not a file", { cause: error });
    }
    throw new Error("Failed to read note source", { cause: error });
  }
}

function parseNoteBodyOption(raw: string): string {
  if (raw.length === 0) {
    throw new InvalidArgumentError("--body must not be empty");
  }
  return raw;
}

function printSessionNoteResult(
  options: SessionNoteOptions,
  sessionId: string,
  eventId: string,
  sessionStatus: SessionStatus,
  body: string,
): void {
  const sid = shortId(sessionId);
  if (options.json === true) {
    console.log(
      JSON.stringify({
        event_id: eventId,
        session_id: sessionId,
        session_status: sessionStatus,
        body_length: body.length,
      }),
    );
    return;
  }
  const preview =
    body.length > NOTE_BODY_PREVIEW_LIMIT ? `${sliceWhole(body, NOTE_BODY_PREVIEW_HEAD)}...` : body;
  console.log(`Added note to session ${sid} (${sessionStatus}): ${displayText(preview)}`);
}

/**
 * Programmatic entry for `basou session rechain` that owns process exit
 * state. Tests should prefer {@link doRunSessionRechain} for the success
 * path.
 */
export async function runSessionRechain(
  options: SessionRechainOptions,
  ctx: SessionContext = {},
): Promise<void> {
  try {
    await doRunSessionRechain(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

/**
 * Runner for `session rechain`. A WRITE command, so an explicit selector is
 * required (`--session <id>` or `--all`). Per-session outcomes are collected
 * into rows; an I/O failure on one session becomes an `error` row and the
 * sweep CONTINUES, so one unreadable directory cannot hide the rest of the
 * report. Exit is non-zero when any session was found `tampered` (an entry
 * named as a session that is a symlink or a file counts, and so does an
 * events.jsonl or session.yaml in one that is not a regular file) or errored
 * operationally; plain skips and successes exit 0.
 */
export async function doRunSessionRechain(
  options: SessionRechainOptions,
  ctx: SessionContext,
): Promise<void> {
  if (options.session !== undefined && options.all === true) {
    throw new Error("Specify either --session <id> or --all, not both");
  }
  if (options.session === undefined && options.all !== true) {
    throw new Error("Specify --session <id> or --all");
  }

  const cwd = ctx.cwd ?? process.cwd();
  const repositoryRoot = await resolveRepositoryRootForSession(cwd, "rechain");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);
  // Every session is rechained under its lock, a dry run included; a refused
  // lock store stops the sweep here once rather than failing each row.
  await assertLockStoreSafe(paths);

  // `--all` takes the entries named as a session that are not directories
  // too: they are not followed, and each gets a `symlink` / `not_a_directory`
  // row instead of dropping out of the report, as in `basou verify`.
  const sessionIds =
    options.session !== undefined
      ? [await resolveSessionId(paths, options.session)]
      : await enumerateAllSessionNames(paths);

  const dryRun = options.dryRun === true;
  const rows: RechainRow[] = [];
  for (const sessionId of sessionIds) {
    let outcome: RechainResult;
    try {
      outcome = await rechainSessionInPlace(paths, sessionId, { dryRun });
    } catch (error: unknown) {
      rows.push({
        session_id: sessionId,
        status: "error",
        message: error instanceof Error ? error.message : "Unknown error",
      });
      continue;
    }
    if (outcome.status === "rechained") {
      rows.push({ session_id: sessionId, status: "rechained", event_count: outcome.eventCount });
    } else {
      rows.push({ session_id: sessionId, status: "skipped", reason: outcome.reason });
    }
  }

  const tamperedCount = rows.filter(
    (r) =>
      r.reason === "tampered" ||
      r.reason === "symlink" ||
      r.reason === "not_a_directory" ||
      r.reason === "events_not_a_file" ||
      r.reason === "yaml_not_a_file",
  ).length;
  const errorCount = rows.filter((r) => r.status === "error").length;

  if (options.json === true) {
    console.log(JSON.stringify(rows, null, 2));
  } else {
    for (const row of rows) {
      console.log(`${row.session_id}  ${renderRechainRow(row, dryRun)}`);
    }
    const rechained = rows.filter((r) => r.status === "rechained").length;
    const skipped = rows.filter((r) => r.status === "skipped").length;
    console.log(
      `Sessions: ${rows.length} total — ${rechained} ${dryRun ? "would be rechained" : "rechained"}, ` +
        `${skipped} skipped, ${errorCount} errors`,
    );
  }

  // A tampered session (an entry that is not a directory counts, as in
  // `basou verify`) or an operational failure must be visible in the exit
  // status; ordinary skips (already chained / live / empty) are not failures.
  if (tamperedCount > 0 || errorCount > 0) {
    process.exitCode = 1;
  }
}

function renderRechainRow(row: RechainRow, dryRun: boolean): string {
  switch (row.status) {
    case "rechained":
      return `${dryRun ? "would rechain" : "rechained"} (${row.event_count} events)`;
    case "skipped":
      if (row.reason === "tampered") return "skipped (TAMPERED — inspect with 'basou verify')";
      if (row.reason === "symlink" || row.reason === "not_a_directory") {
        return `skipped (${row.reason === "symlink" ? "SYMLINK" : "NOT A DIRECTORY"} — not followed; inspect with 'basou verify')`;
      }
      if (row.reason === "events_not_a_file" || row.reason === "yaml_not_a_file") {
        const file = row.reason === "events_not_a_file" ? "events.jsonl" : "session.yaml";
        return `skipped (${file} NOT A REGULAR FILE — not followed; inspect with 'basou verify')`;
      }
      return `skipped (${row.reason})`;
    case "error":
      return `error (${row.message})`;
  }
}

/** Every entry named as a session id, directories or not, ascending. */
async function enumerateAllSessionNames(paths: BasouPaths): Promise<string[]> {
  const { dirs, notDirectories } = await enumerateSessionEntries(paths);
  return [...dirs, ...notDirectories].sort();
}
