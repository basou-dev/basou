import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
  AGENT_INFRA_DIRS,
  acquireLock,
  appendEventToExistingSession,
  assertBasouRootSafe,
  type BasouPaths,
  basouPaths,
  classifyFilesBySourceRoot,
  createAdHocSessionWithEvent,
  displayPath,
  displayText,
  EVENT_SCHEMA_VERSION,
  type Event,
  expandTilde,
  findErrorCode,
  isValidPrefixedId,
  LOCAL_CLI_EVENT_SOURCE,
  linkedFileBases,
  loadSessionEntries,
  locateLinkedFile,
  type PrefixedId,
  prefixedUlid,
  readManifest,
  replayEvents,
  resolveSessionId,
  type SessionStatus,
  sanitizePath,
} from "@basou/core";
import { type Command, InvalidArgumentError } from "commander";
import {
  failedToFinalizeClassifier,
  isVerbose,
  renderCliError,
  shortSessionId,
} from "../lib/error-render.js";
import { readInputFileText, refuseDashInputFile } from "../lib/input-file.js";
import { handOverOr, type RecordRequest } from "../lib/record-handoff.js";
import { resolveBasouRootForCommand } from "../lib/repo-root.js";
import { registerDecisionGapsCommand } from "./decision-gaps.js";

// Raised from the original 40-char cap to 80 chars so a long decision
// title (= the most common ad-hoc trigger) retains its core information
// without being truncated. 80 chars still fits comfortably in
// single-column session list / handoff renderings. Operator feedback
// from real-world long-title outliers may revisit this value.
const LABEL_TITLE_MAX = 80;
const LABEL_TRUNCATE_HEAD = LABEL_TITLE_MAX - 3;

export type DecisionRecordOptions = {
  title: string;
  rationale?: string;
  rejectedReason?: string;
  alternative?: string[];
  linkedEvent?: string[];
  linkedFile?: string[];
  /**
   * Record this decision as a strategic TRACK (an unfinished direction +
   * why) rather than a point-in-time decision. orientation/handoff resurface
   * open tracks every session until they are closed with `decision void`.
   */
  track?: boolean;
  session?: string;
  json?: boolean;
  verbose?: boolean;
};

export type DecisionContext = {
  /** Defaults to `process.cwd()`. Injectable for tests. */
  cwd?: string;
  /** Defaults to `() => new Date()`. Injectable for tests. */
  nowProvider?: () => Date;
};

/**
 * Wire `basou decision record` onto `program`. The `decision` group only
 * contains the write-side `record` subcommand in v0.1; list/show inspectors
 * are deferred to a v0.3+ follow-up.
 */
export function registerDecisionCommand(program: Command): void {
  const decision = program
    .command("decision")
    .description("Record human-authored decisions as events");

  registerDecisionGapsCommand(decision);

  decision
    .command("record")
    .description("Record a decision_recorded event")
    .requiredOption("--title <text>", "Decision title", parseTitle)
    .option("--rationale <text>", "Rationale for the decision", parseRationale)
    .option(
      "--rejected-reason <text>",
      "Reason rejected alternatives were not chosen",
      parseRejectedReason,
    )
    .option(
      "--alternative <text>",
      "Alternative considered (repeatable: --alternative yup --alternative joi)",
      collectAlternative,
      [] as string[],
    )
    .option(
      "--linked-event <event_id>",
      "Related event id (repeatable). Schema only checks the prefix; existence is verified at render time.",
      collectLinkedEvent,
      [] as string[],
    )
    .option(
      "--linked-file <path>",
      "Related file path (repeatable). Path is opaque; existence is verified at render time.",
      collectLinkedFile,
      [] as string[],
    )
    .option(
      "--track",
      "Record as a strategic track (an unfinished direction + why). orientation/handoff keep resurfacing open tracks until you close one with 'basou decision void'.",
    )
    .option(
      "--session <session_id>",
      "Attach to an existing session; otherwise an ad-hoc session is created",
    )
    .option("--json", "Output the result as JSON")
    .option("-v, --verbose", "Show error causes")
    .action(async (options: DecisionRecordOptions) => {
      await runDecisionRecord(options);
    });

  decision
    .command("capture")
    .description(
      "Capture a batch of decisions from a JSON array (stdin or --file). The " +
        "in-loop agent extracts a session's conversational decisions -- with " +
        "rationale, alternatives, and rejected reasons -- and pipes them in; " +
        "basou writes them deterministically into one ad-hoc session.",
    )
    .option("--file <path>", "Read the JSON array from a file instead of stdin")
    .option("--dry-run", "Validate and preview the decisions without writing them")
    .option("--json", "Output the result as JSON")
    .option("-v, --verbose", "Show error causes")
    .addHelpText("after", CAPTURE_HELP)
    .action(async (options: DecisionCaptureOptions) => {
      await runDecisionCapture(options);
    });

  decision
    .command("void")
    .description(
      "Void (or supersede) a recorded decision. Append-only: the original is " +
        "kept but struck in decisions.md and skipped as orientation's latest " +
        "direction. Use when a decision was wrong or recorded in the wrong project.",
    )
    .argument("<decision_id>", "The decision to void (its decision_ ULID)")
    .option("--reason <text>", "Why the decision is voided", parseReason)
    .option(
      "--superseded-by <decision_id>",
      "The decision that replaces this one (records a supersede rather than a plain void)",
    )
    .option(
      "--session <session_id>",
      "Attach to an existing session; otherwise an ad-hoc session is created",
    )
    .option("--json", "Output the result as JSON")
    .option("-v, --verbose", "Show error causes")
    .action(async (decisionId: string, options: DecisionVoidOptions) => {
      await runDecisionVoid(decisionId, options);
    });
}

const CAPTURE_HELP = `
Input format (a JSON array; one object per decision):
  [
    {
      "title": "Adopt pnpm for the monorepo",
      "rationale": "Workspace protocol and a content-addressed store fit our layout.",
      "alternatives": ["npm workspaces", "yarn"],
      "rejected_reason": "npm hoisting caused phantom-dependency bugs",
      "linked_files": ["pnpm-workspace.yaml"],
      "kind": "decision"
    },
    {
      "title": "Form-based admin editing is the next track (only 6/19 sections done)",
      "rationale": "Raw-JSON editing is a stopgap, not the final shape; cover the rest.",
      "kind": "track"
    }
  ]

"title" and "kind" are both required. "kind" names the vessel: "track" records a
strategic, UNFINISHED direction (+ why) and orientation/handoff resurface it
every session until you close it with 'basou decision void <id>', while
"decision" records a point-in-time call (surfaced as the latest). Every other
field is optional.

"kind" has no default because getting it wrong fails silently: a track filed as
a decision never enters the open-track list, so nothing holds it there -- the
next decision simply takes its place. Omitting it on ANY item refuses the whole
batch and writes nothing, so a partial write can never be reported as a success.
All decisions are written into one ad-hoc session timestamped now, so
orientation surfaces them as the latest decisions. Run from a workspace-view
directory and it resolves to the planning repo, like 'basou orient' /
'basou refresh' / 'basou note'.

Example (heredoc on stdin):
  basou decision capture <<'JSON'
  [{ "title": "Ship the capture command", "rationale": "Close the why-capture gap", "kind": "decision" }]
  JSON
`;

/**
 * Programmatic entry for `basou decision record`. Owns process exit state.
 * Tests targeting the success path or the thrown error should prefer
 * {@link doRunDecisionRecord}.
 */
export async function runDecisionRecord(
  options: DecisionRecordOptions,
  ctx: DecisionContext = {},
): Promise<void> {
  try {
    await doRunDecisionRecord(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, {
      verbose: isVerbose(options),
      classifiers: [failedToFinalizeClassifier],
    });
    process.exitCode = 1;
  }
}

/**
 * Advisory guardrails for the write path, about a decision's `linked_files`.
 * Warn-only, consistent with `basou orient` / `basou import`: capture is
 * agent-facing and must not be blocked, and any failure degrades to silent.
 * `note` is not covered: it carries no `linked_files` to check.
 *
 * A linked file is looked for as `decisions.md` looks for it
 * (`locateLinkedFile`): a relative one from the repository root, then from
 * each declared source root. Two warnings follow from that.
 *
 * - A relative file found from none of those but from the invocation `cwd`
 *   (passed from a subdirectory, say) will show as `(missing)` in
 *   `decisions.md`; say so now, while it can still be passed again. The path
 *   is stored as passed either way.
 * - A file that resolves OUTSIDE the project's declared `source_roots`: a
 *   decision captured from a session that wandered into another repo can
 *   otherwise be recorded against the wrong project's master with no signal.
 *   Gated to a declared `source_roots` list (a multi-repo workspace); solo
 *   projects have no boundary to cross. A file found as `decisions.md` finds
 *   it is judged where it was found; one found nowhere is judged relative to
 *   `cwd`.
 */
async function warnLinkedFiles(input: {
  linkedFiles: readonly string[];
  cwd: string;
  paths: BasouPaths;
  repositoryRoot: string;
}): Promise<void> {
  if (input.linkedFiles.length === 0) return;
  // Each path is counted and listed once, however many times (or decisions)
  // name it.
  const files = [...new Set(input.linkedFiles)];
  const PATH_SAMPLE = 5;
  // Printed to a terminal: see `displayPath`.
  const sampleOf = (files: readonly string[]): string => {
    const sample = files.slice(0, PATH_SAMPLE).map(displayPath).join(", ");
    const more = files.length > PATH_SAMPLE ? ` (... +${files.length - PATH_SAMPLE} more)` : "";
    return `${sample}${more}`;
  };
  let located: Map<string, string | null>;
  try {
    const home = homedir();
    const bases = await linkedFileBases(input.paths);
    located = new Map();
    for (const file of files) located.set(file, await locateLinkedFile(file, bases, home));
    const cwdOnly: string[] = [];
    for (const file of files) {
      if (located.get(file) !== null) continue;
      const expanded = expandTilde(file, home);
      if (isAbsolute(expanded)) continue;
      try {
        await stat(resolve(input.cwd, expanded));
        cwdOnly.push(file);
      } catch {
        // Not here either: missing wherever it is looked for.
      }
    }
    if (cwdOnly.length > 0) {
      console.error(
        `basou: ${cwdOnly.length} linked file(s) are found from this directory but not from the repository root or a source root, so decisions.md will show them as (missing): ${sampleOf(cwdOnly)} -- pass them relative to the repository root.`,
      );
    }
  } catch {
    // Advisory only; a lookup failure must never block the write.
    return;
  }
  try {
    // Read the manifest INSIDE the try so a missing / corrupt manifest degrades
    // to silent rather than blocking the write — the warning must never throw
    // into the caller (esp. the `--session` path, which otherwise never reads
    // the manifest).
    const manifest = await readManifest(input.paths);
    if ((manifest.import?.source_roots?.length ?? 0) === 0) return;
    const subjects = files.map((file) => located.get(file) ?? file);
    const scope = await classifyFilesBySourceRoot({
      files: subjects,
      workingDirectory: input.cwd,
      sourceRoots: manifest.import?.source_roots,
      masterRoot: input.repositoryRoot,
      extraInRoot: AGENT_INFRA_DIRS,
    });
    if (scope.outOfRoot.length === 0) return;
    const outside = new Set(scope.outOfRoot);
    // Listed as passed, not as found.
    const outOfRoot = files.filter((_, i) => outside.has(subjects[i] as string));
    console.error(
      `basou: ${outOfRoot.length} linked file(s) resolve outside this project's source_roots: ${sampleOf(outOfRoot)} — this decision may belong to another project.`,
    );
  } catch {
    // Advisory only; a classification failure must never block the write.
  }
}

export async function doRunDecisionRecord(
  options: DecisionRecordOptions,
  ctx: DecisionContext,
): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const repositoryRoot = await resolveBasouRootForCommand(cwd, "decision record");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);

  const now = ctx.nowProvider !== undefined ? ctx.nowProvider() : new Date();
  const occurredAt = now.toISOString();
  const decisionId = prefixedUlid("decision");

  const rich = pickRichFields(options);

  await warnLinkedFiles({
    linkedFiles: rich.linked_files ?? [],
    cwd,
    paths,
    repositoryRoot,
  });

  if (options.session !== undefined) {
    const sessionId = await resolveSessionId(paths, options.session);
    const sesId = sessionId as PrefixedId<"ses">;
    // Per-session lock guards the session.yaml status read + events.jsonl
    // append window against a concurrent writer (`basou session note`,
    // another `decision record --session`, or an attach-flavoured task
    // command). `appendEventToExistingSession` itself holds no lock; the
    // caller owns the critical section.
    const sessionLock = await acquireLock(paths, "session", sesId);
    let result: Awaited<ReturnType<typeof appendEventToExistingSession>>;
    try {
      result = await appendEventToExistingSession({
        paths,
        sessionId: sesId,
        eventBuilder: (eventId) =>
          buildDecisionEvent({
            eventId,
            sessionId: sesId,
            decisionId,
            title: options.title,
            occurredAt,
            rich,
          }),
      });
    } finally {
      await sessionLock.release();
    }
    printDecisionResult(options, {
      mode: "attached",
      sessionId,
      decisionId,
      eventId: result.eventId,
      sessionStatus: result.sessionStatus,
      title: options.title,
      rich,
    });
    return;
  }

  const manifest = await readManifest(paths);
  const adHoc = await createAdHocSessionWithEvent({
    paths,
    manifest,
    label: buildAdHocLabel(options.title),
    occurredAt,
    sessionSource: "human",
    workingDirectory: repositoryRoot,
    invocation: {
      command: "basou decision record",
      args:
        options.track === true ? ["--title", options.title, "--track"] : ["--title", options.title],
    },
    targetEventBuilders: [
      (sessionId, eventId) =>
        buildDecisionEvent({
          eventId,
          sessionId,
          decisionId,
          title: options.title,
          occurredAt,
          rich,
        }),
    ],
  });
  printDecisionResult(options, {
    mode: "ad-hoc",
    sessionId: adHoc.sessionId,
    decisionId,
    eventId: adHoc.targetEventIds[0] as string,
    sessionStatus: "completed",
    title: options.title,
    rich,
  });
}

export type DecisionCaptureOptions = {
  /** Read the JSON array from this file instead of stdin. */
  file?: string;
  /** Validate + preview without writing anything. */
  dryRun?: boolean;
  json?: boolean;
  verbose?: boolean;
};

export type DecisionCaptureContext = {
  /** Defaults to `process.cwd()`. Injectable for tests. */
  cwd?: string;
  /** Defaults to `() => new Date()`. Injectable for tests. */
  nowProvider?: () => Date;
  /**
   * Defaults to reading process.stdin to EOF. Injectable for tests so they do
   * not depend on a real stdin stream. Ignored when `--file` is given.
   */
  readInput?: () => Promise<string>;
  /** Overrides the Codex hooks files a refused record is handed over by (tests). */
  codexHooksFiles?: ReadonlyArray<string>;
};

/** One decision in the capture input: a title plus the optional rich fields. */
/**
 * A parsed capture item. `kind` is REQUIRED here, not optional-with-a-default:
 * the parser refuses a batch that omits it, so every value downstream -- the
 * markers, the event payload, the preview -- has a declared vessel to read.
 * Encoding that in the type is what keeps the "undeclared" arm from creeping
 * back in as an `undefined` branch nobody can reach.
 */
type CaptureDecisionInput = { title: string; kind: "decision" | "track" } & Omit<
  RichDecisionFields,
  "kind"
>;

/**
 * Programmatic entry for `basou decision capture`. Owns process exit state.
 * Tests targeting the success path or the thrown error should prefer
 * {@link doRunDecisionCapture}.
 */
export async function runDecisionCapture(
  options: DecisionCaptureOptions,
  ctx: DecisionCaptureContext = {},
): Promise<void> {
  try {
    await doRunDecisionCapture(options, ctx);
  } catch (error: unknown) {
    // The ad-hoc path writes the decision events before finalizing
    // session.yaml; on a finalize failure the classifier surfaces "do not
    // rerun" so the agent does not re-pipe and duplicate the batch (mirrors
    // `basou decision record`).
    renderCliError(error, {
      verbose: isVerbose(options),
      classifiers: [failedToFinalizeClassifier],
    });
    process.exitCode = 1;
  }
}

export async function doRunDecisionCapture(
  options: DecisionCaptureOptions,
  ctx: DecisionCaptureContext,
): Promise<void> {
  refuseDashInputFile("--file", options.file, "stdin");
  const cwd = ctx.cwd ?? process.cwd();
  // View-aware resolution (like orient / refresh / note / decision record) so
  // capture works from a workspace-view dir, redirecting to the planning repo
  // where decisions.md and orient live.
  const repositoryRoot = await resolveBasouRootForCommand(cwd, "decision capture");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);

  const raw = await readCaptureInput(options, ctx);
  const { decisions } = parseCaptureInput(raw);

  // Linked-file guardrails (warn-only): surface linked files that resolve
  // outside the declared source_roots, and relative ones that decisions.md will
  // show as (missing), before the dry-run early-return so a preview shows them
  // too. The helper reads the manifest internally and degrades silently on any
  // failure, so it never blocks the write.
  await warnLinkedFiles({
    linkedFiles: decisions.flatMap((d) => d.linked_files ?? []),
    cwd,
    paths,
    repositoryRoot,
  });

  if (options.dryRun === true) {
    printCapturePreview(options, decisions);
    return;
  }

  const now = ctx.nowProvider !== undefined ? ctx.nowProvider() : new Date();
  const occurredAt = now.toISOString();
  const request: RecordRequest = {
    command: "decision capture",
    // Sanitize the --file path before it lands in session.yaml invocation.args:
    // an absolute path would otherwise leak the operator's machine layout into
    // persisted `.basou/` state, the same reason `working_directory` is
    // sanitized. Resolve against cwd first so a relative --file is rewritten the
    // same way readFile resolved it.
    ...(options.file !== undefined
      ? {
          file: sanitizePath(resolve(cwd, options.file), {
            workingDirectory: repositoryRoot,
            homedir: homedir(),
          }),
        }
      : {}),
    input: decisions,
  };
  let recorded: RecordedDecisions;
  try {
    recorded = await recordDecisions({ repositoryRoot, request, occurredAt });
  } catch (error: unknown) {
    throw await handOverOr(error, request, repositoryRoot, {
      cwd,
      hooksFiles: ctx.codexHooksFiles,
    });
  }

  printCaptureResult(options, recorded);
}

export type RecordedDecisions = { sessionId: PrefixedId<"ses">; items: CaptureResultItem[] };

/**
 * Write a batch of decisions as one ad-hoc session: what `basou decision
 * capture` does once it has read them, and what the hook does with a batch it
 * was handed (`lib/record-handoff.ts`), which is why they are checked here too.
 */
export async function recordDecisions(input: {
  repositoryRoot: string;
  request: RecordRequest;
  occurredAt: string;
  sessionId?: PrefixedId<"ses">;
}): Promise<RecordedDecisions> {
  const { repositoryRoot, request, occurredAt } = input;
  const { decisions } = parseCaptureInput(JSON.stringify(request.input) ?? "");
  // Mint the decision ids up front, in input order. prefixedUlid is monotonic,
  // so even though every event shares `occurredAt` the ids increase with input
  // order; decisions.md and orient (which sort by occurred_at then decision id)
  // therefore preserve the agent's ordering and treat the last item as latest.
  const decisionIds = decisions.map(() => prefixedUlid("decision"));

  const paths = basouPaths(repositoryRoot);
  const manifest = await readManifest(paths);
  const adHoc = await createAdHocSessionWithEvent({
    paths,
    manifest,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    label: buildCaptureLabel(decisions.length),
    occurredAt,
    sessionSource: "human",
    workingDirectory: repositoryRoot,
    invocation: {
      command: "basou decision capture",
      args: request.file !== undefined ? ["--file", request.file] : [],
    },
    targetEventBuilders: decisions.map(
      (decision, index) =>
        (sessionId: PrefixedId<"ses">, eventId: PrefixedId<"evt">): Event =>
          buildDecisionEvent({
            eventId,
            sessionId,
            decisionId: decisionIds[index] as PrefixedId<"decision">,
            title: decision.title,
            occurredAt,
            rich: toRichFields(decision),
          }),
    ),
  });

  return {
    sessionId: adHoc.sessionId,
    items: decisions.map((decision, index) => ({
      decisionId: decisionIds[index] as string,
      eventId: adHoc.targetEventIds[index] as string,
      input: decision,
    })),
  };
}

export type DecisionVoidOptions = {
  reason?: string;
  supersededBy?: string;
  session?: string;
  json?: boolean;
  verbose?: boolean;
};

/**
 * Programmatic entry for `basou decision void`. Owns process exit state; tests
 * should prefer {@link doRunDecisionVoid}.
 */
export async function runDecisionVoid(
  decisionId: string,
  options: DecisionVoidOptions,
  ctx: DecisionContext = {},
): Promise<void> {
  try {
    await doRunDecisionVoid(decisionId, options, ctx);
  } catch (error: unknown) {
    renderCliError(error, {
      verbose: isVerbose(options),
      classifiers: [failedToFinalizeClassifier],
    });
    process.exitCode = 1;
  }
}

export async function doRunDecisionVoid(
  decisionId: string,
  options: DecisionVoidOptions,
  ctx: DecisionContext,
): Promise<void> {
  if (!isDecisionId(decisionId)) {
    throw new Error(`Invalid decision id: ${decisionId} (expected a decision_<ULID>).`);
  }
  if (options.supersededBy !== undefined && !isDecisionId(options.supersededBy)) {
    throw new Error(
      `Invalid --superseded-by id: ${options.supersededBy} (expected a decision_<ULID>).`,
    );
  }
  if (options.supersededBy === decisionId) {
    throw new Error("A decision cannot supersede itself.");
  }

  const cwd = ctx.cwd ?? process.cwd();
  // View-aware resolution (like capture / orient / refresh) so void works from
  // a workspace-view dir and targets the same master where the decision lives.
  const repositoryRoot = await resolveBasouRootForCommand(cwd, "decision void");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);

  // Existence check: a void is a correction action, so a typo'd target should
  // fail loudly rather than record an event that strikes nothing.
  if (!(await decisionExists(paths, decisionId))) {
    throw new Error(
      `Decision ${decisionId} not found in this workspace. Run 'basou decisions generate' or check the id.`,
    );
  }

  const now = ctx.nowProvider !== undefined ? ctx.nowProvider() : new Date();
  const occurredAt = now.toISOString();
  const reason = options.reason;
  const supersededBy = options.supersededBy as PrefixedId<"decision"> | undefined;

  if (options.session !== undefined) {
    const sessionId = (await resolveSessionId(paths, options.session)) as PrefixedId<"ses">;
    const sessionLock = await acquireLock(paths, "session", sessionId);
    let result: Awaited<ReturnType<typeof appendEventToExistingSession>>;
    try {
      result = await appendEventToExistingSession({
        paths,
        sessionId,
        eventBuilder: (eventId) =>
          buildDecisionVoidedEvent({
            eventId,
            sessionId,
            decisionId: decisionId as PrefixedId<"decision">,
            occurredAt,
            reason,
            supersededBy,
          }),
      });
    } finally {
      await sessionLock.release();
    }
    printVoidResult(options, {
      mode: "attached",
      sessionId,
      decisionId,
      eventId: result.eventId,
      sessionStatus: result.sessionStatus,
      reason,
      supersededBy,
    });
    return;
  }

  const manifest = await readManifest(paths);
  const adHoc = await createAdHocSessionWithEvent({
    paths,
    manifest,
    label: `Ad-hoc decision void: ${decisionId}`,
    occurredAt,
    sessionSource: "human",
    workingDirectory: repositoryRoot,
    invocation: { command: "basou decision void", args: [decisionId] },
    targetEventBuilders: [
      (sessionId, eventId) =>
        buildDecisionVoidedEvent({
          eventId,
          sessionId,
          decisionId: decisionId as PrefixedId<"decision">,
          occurredAt,
          reason,
          supersededBy,
        }),
    ],
  });
  printVoidResult(options, {
    mode: "ad-hoc",
    sessionId: adHoc.sessionId,
    decisionId,
    eventId: adHoc.targetEventIds[0] as string,
    sessionStatus: "completed",
    reason,
    supersededBy,
  });
}

/** A well-formed `decision_<ULID>` id (prefix + ULID shape). */
function isDecisionId(value: string): boolean {
  return value.startsWith("decision_") && isValidPrefixedId(value);
}

/** Scan the workspace's sessions for a `decision_recorded` with `decisionId`. */
async function decisionExists(paths: BasouPaths, decisionId: string): Promise<boolean> {
  const entries = await loadSessionEntries(paths, { now: new Date() });
  for (const entry of entries) {
    try {
      for await (const ev of replayEvents(paths, entry.sessionId, {})) {
        if (ev.type === "decision_recorded" && ev.decision_id === decisionId) return true;
      }
    } catch {
      // Unreadable session: skip; a void should not fail because an unrelated
      // session's log is corrupt.
    }
  }
  return false;
}

function buildDecisionVoidedEvent(input: {
  eventId: PrefixedId<"evt">;
  sessionId: PrefixedId<"ses">;
  decisionId: PrefixedId<"decision">;
  occurredAt: string;
  reason: string | undefined;
  supersededBy: PrefixedId<"decision"> | undefined;
}): Event {
  return {
    schema_version: EVENT_SCHEMA_VERSION,
    id: input.eventId,
    session_id: input.sessionId,
    occurred_at: input.occurredAt,
    source: LOCAL_CLI_EVENT_SOURCE,
    type: "decision_voided",
    decision_id: input.decisionId,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.supersededBy !== undefined ? { superseded_by: input.supersededBy } : {}),
  };
}

type VoidPrintInput = {
  mode: "ad-hoc" | "attached";
  sessionId: string;
  decisionId: string;
  eventId: string;
  sessionStatus: SessionStatus;
  reason: string | undefined;
  supersededBy: string | undefined;
};

function printVoidResult(options: DecisionVoidOptions, result: VoidPrintInput): void {
  if (options.json === true) {
    console.log(
      JSON.stringify({
        event_id: result.eventId,
        session_id: result.sessionId,
        decision_id: result.decisionId,
        session_status: result.sessionStatus,
        mode: result.mode,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        ...(result.supersededBy !== undefined ? { superseded_by: result.supersededBy } : {}),
      }),
    );
    return;
  }
  const sid = shortSessionId(result.sessionId);
  const tail = result.supersededBy !== undefined ? ` (superseded by ${result.supersededBy})` : "";
  if (result.mode === "ad-hoc") {
    console.log(`Voided ${result.decisionId} in ad-hoc session ${sid}${tail}`);
  } else {
    console.log(`Voided ${result.decisionId} in session ${sid} (${result.sessionStatus})${tail}`);
  }
}

function parseReason(raw: string): string {
  if (raw.trim().length === 0) {
    throw new InvalidArgumentError("--reason must not be empty");
  }
  return raw;
}

async function readCaptureInput(
  options: DecisionCaptureOptions,
  ctx: DecisionCaptureContext,
): Promise<string> {
  if (options.file !== undefined) {
    return await readInputFileText("--file", options.file);
  }
  if (ctx.readInput !== undefined) {
    return await ctx.readInput();
  }
  // A bare invocation with no piped stdin would otherwise block forever; fail
  // fast with the same actionable hint the empty-input guard uses.
  if (process.stdin.isTTY === true) {
    throw new Error(NO_INPUT_HINT);
  }
  return await readStdinToEnd();
}

async function readStdinToEnd(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

const NO_INPUT_HINT = "No input: pipe a JSON array of decisions to stdin or pass --file <path>.";

const CAPTURE_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "title",
  "rationale",
  "rejected_reason",
  "alternatives",
  "linked_events",
  "linked_files",
  "kind",
]);

/**
 * Parse + validate the capture input. Errors name the offending array index and
 * field (e.g. `decision[2].title must be a non-empty string`) so the in-loop
 * agent can self-correct its extraction without guessing.
 */
type ParsedCapture = {
  decisions: CaptureDecisionInput[];
};

function parseCaptureInput(raw: string): ParsedCapture {
  if (raw.trim().length === 0) {
    throw new Error(NO_INPUT_HINT);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Input is not valid JSON: ${detail}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error("Input must be a JSON array of decision objects.");
  }
  if (parsed.length === 0) {
    throw new Error("Input array must contain at least one decision.");
  }
  const decisions: CaptureDecisionInput[] = [];
  const missingKind: number[] = [];
  try {
    parsed.forEach((item, index) => {
      const input = validateCaptureItem(item, index);
      decisions.push(input);
      if (input.kind === undefined) missingKind.push(index);
    });
  } catch (error: unknown) {
    // EVERY per-item validation refuses the whole batch, and always has. Naming
    // the offending item without saying what became of the others is what lets
    // "decision[1] is bad" be read as "the rest landed" -- the exact misreading
    // the `kind` requirement exists to remove. So the disposition is appended
    // here, once, rather than written into each validator's message.
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${detail} ${batchDisposition(parsed.length)}`, { cause: error });
  }
  if (missingKind.length > 0) {
    throw new Error(`${missingKindError(missingKind)} ${batchDisposition(parsed.length)}`);
  }
  return { decisions };
}

/** How many offending indices the error lists before collapsing the rest. */
const MISSING_KIND_SAMPLE = 10;

/**
 * The one sentence every capture refusal ends with. It states the disposition
 * of the BATCH, not of the item that was wrong, because those are the two facts
 * a caller needs and only one of them was ever being reported.
 */
function batchDisposition(total: number): string {
  return `Nothing was written: all ${total} item(s) in this batch were refused.`;
}

/**
 * `basou decision record` is deliberately NOT held to a declared vessel. Its
 * vessel is the `--track` flag, which cannot be "omitted" in the same sense --
 * there is no way to state "explicitly not a track". Nor is the asymmetry
 * two-sided: `decision_recorded` has THREE writers, and the largest of them
 * cannot declare a vessel at all. Measured over a real store of 1684 such
 * events: the transcript importer wrote 1157 (69%), always without a `kind`
 * and always meaning a decision; `capture` wrote 513 (30%); `record` wrote 14
 * (0.8%). "Every writer declares its vessel" was therefore never on the table.
 * What closes the `record` gap instead is its receipt, which names the vessel
 * it used -- see `printDecisionResult`.
 *
 * Refusing the batch rather than writing the valid items keeps `capture`
 * consistent with every other validation it does, and keeps a success line from
 * ever meaning "fewer than you handed me". The caller learns that from
 * {@link batchDisposition}, which every refusal ends with.
 *
 * At most {@link MISSING_KIND_SAMPLE} indices are listed; the rest collapse
 * into a count. The cap keeps one diagnostic readable, and nothing is hidden
 * silently because the overflow is stated. Measured batch sizes top out at 10,
 * so it almost never engages.
 */
function missingKindError(indices: readonly number[]): string {
  const shown = indices.slice(0, MISSING_KIND_SAMPLE).map((i) => `decision[${i}]`);
  const overflow = indices.length - shown.length;
  const list = overflow > 0 ? `${shown.join(", ")} (... +${overflow} more)` : shown.join(", ");
  return (
    `${list}: "kind" is required. It names the vessel: "track" for an unfinished ` +
    "direction, which orient keeps in its open-track list until you close it with " +
    "'basou decision void', or \"decision\" for a settled point-in-time call, which " +
    'the next decision replaces. Add "kind" to every item and re-run.'
  );
}

function validateCaptureItem(item: unknown, index: number): CaptureDecisionInput {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    throw new Error(`decision[${index}] must be a JSON object.`);
  }
  const obj = item as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!CAPTURE_ALLOWED_KEYS.has(key)) {
      throw new Error(
        `decision[${index}]: unknown field '${key}'. Allowed: title, rationale, rejected_reason, alternatives, linked_events, linked_files, kind.`,
      );
    }
  }
  if (typeof obj.title !== "string" || isBlank(obj.title)) {
    throw new Error(`decision[${index}].title must be a non-empty string.`);
  }
  if (obj.kind !== undefined && obj.kind !== "decision" && obj.kind !== "track") {
    throw new Error(`decision[${index}].kind must be "decision" or "track", got '${obj.kind}'.`);
  }
  // A MISSING `kind` is not rejected here. It is collected by the caller and
  // reported for the whole batch at once, because an agent that forgot the
  // field almost certainly forgot it on every item, and failing on the first
  // one would make it re-pipe the batch once per item to discover that.
  // A kind present but INVALID still fails here: that is a typo in one item,
  // not a shape the whole batch shares.
  const out = { title: obj.title } as CaptureDecisionInput;
  if (obj.kind !== undefined) {
    // BOTH declared vessels are carried onto the event. Normalizing an explicit
    // "decision" back to omission is what made the two cases indistinguishable
    // ON DISK: nothing could tell a decision someone MEANT from one whose `kind`
    // was forgotten -- not a reader, not a later audit, not this command's own
    // --json output. Every reader branches on `kind === "track"` only, so
    // persisting "decision" changes no behaviour.
    out.kind = obj.kind;
  }
  if (obj.rationale !== undefined) {
    out.rationale = requireNonEmptyString(obj.rationale, index, "rationale");
  }
  if (obj.rejected_reason !== undefined) {
    out.rejected_reason = requireNonEmptyString(obj.rejected_reason, index, "rejected_reason");
  }
  if (obj.alternatives !== undefined) {
    out.alternatives = validateStringArray(obj.alternatives, index, "alternatives", (value, i) => {
      if (isBlank(value)) {
        throw new Error(`decision[${index}].alternatives[${i}] must not be empty.`);
      }
    });
  }
  if (obj.linked_events !== undefined) {
    out.linked_events = validateStringArray(
      obj.linked_events,
      index,
      "linked_events",
      (value, i) => {
        if (!isValidEventId(value)) {
          throw new Error(
            `decision[${index}].linked_events[${i}] must match evt_<ULID>, got '${value}'.`,
          );
        }
      },
    );
  }
  if (obj.linked_files !== undefined) {
    out.linked_files = validateStringArray(obj.linked_files, index, "linked_files", (value, i) => {
      if (isBlank(value)) {
        throw new Error(`decision[${index}].linked_files[${i}] must not be empty.`);
      }
      if (value.length > 4096) {
        throw new Error(`decision[${index}].linked_files[${i}] exceeds 4096 chars.`);
      }
    });
  }
  return out;
}

function requireNonEmptyString(value: unknown, index: number, field: string): string {
  if (typeof value !== "string" || isBlank(value)) {
    throw new Error(`decision[${index}].${field} must be a non-empty string.`);
  }
  return value;
}

// Treat whitespace-only as empty: a blank title / rationale persists into
// decisions.md and orientation as an unreadable entry. `basou note` already
// guards this way; `decision record` / `decision capture` now match.
function isBlank(value: string): boolean {
  return value.trim().length === 0;
}

function validateStringArray(
  value: unknown,
  index: number,
  field: string,
  checkEach: (value: string, i: number) => void,
): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`decision[${index}].${field} must be an array of strings.`);
  }
  return value.map((entry, i) => {
    if (typeof entry !== "string") {
      throw new Error(`decision[${index}].${field}[${i}] must be a string.`);
    }
    checkEach(entry, i);
    return entry;
  });
}

function toRichFields(decision: CaptureDecisionInput): RichDecisionFields {
  const out: RichDecisionFields = {};
  if (decision.rationale !== undefined) out.rationale = decision.rationale;
  if (decision.rejected_reason !== undefined) out.rejected_reason = decision.rejected_reason;
  if (decision.alternatives !== undefined) out.alternatives = [...decision.alternatives];
  if (decision.linked_events !== undefined) out.linked_events = [...decision.linked_events];
  if (decision.linked_files !== undefined) out.linked_files = [...decision.linked_files];
  if (decision.kind !== undefined) out.kind = decision.kind;
  return out;
}

function buildCaptureLabel(count: number): string {
  return `Ad-hoc capture: ${count} decision${count === 1 ? "" : "s"}`;
}

type CaptureResultItem = { decisionId: string; eventId: string; input: CaptureDecisionInput };

function captureItemToPayload(item: CaptureResultItem): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    decision_id: item.decisionId,
    event_id: item.eventId,
    title: item.input.title,
  };
  if (item.input.rationale !== undefined) payload.rationale = item.input.rationale;
  if (item.input.alternatives !== undefined) payload.alternatives = item.input.alternatives;
  if (item.input.rejected_reason !== undefined)
    payload.rejected_reason = item.input.rejected_reason;
  if (item.input.linked_events !== undefined) payload.linked_events = item.input.linked_events;
  if (item.input.linked_files !== undefined) payload.linked_files = item.input.linked_files;
  if (item.input.kind !== undefined) payload.kind = item.input.kind;
  return payload;
}

/**
 * Dry run only: read the declared vessel back BEFORE anything is written, so a
 * caller who meant "track" can still say so. Both states are named, because the
 * point of the line is to confirm a declaration and an absent marker cannot
 * confirm anything. There is no third state to name any more: the parser
 * refuses a batch that declares no vessel.
 */
function previewKindMarker(kind: "decision" | "track"): string {
  return kind === "track" ? " [TRACK]" : " [DECISION]";
}

/**
 * After the write: mark what is not the settled default. A track is marked
 * because it behaves differently (it stays in the open-track list until
 * closed); a decision is left bare, the same convention decisions.md uses. The
 * `[NO KIND]` arm went away with the deprecation, leaving the two-state line
 * this was always meant to be.
 */
function recordedKindMarker(kind: "decision" | "track"): string {
  return kind === "track" ? " [TRACK]" : "";
}

function printCapturePreview(
  options: DecisionCaptureOptions,
  decisions: CaptureDecisionInput[],
): void {
  if (options.json === true) {
    console.log(JSON.stringify({ dry_run: true, count: decisions.length, decisions }));
    return;
  }
  console.log(
    `Would capture ${decisions.length} decision${decisions.length === 1 ? "" : "s"} (dry run; nothing written):`,
  );
  for (const decision of decisions) {
    console.log(`- ${displayText(decision.title)}${previewKindMarker(decision.kind)}`);
  }
}

function printCaptureResult(
  options: DecisionCaptureOptions,
  result: { sessionId: string; items: CaptureResultItem[] },
): void {
  const sid = shortSessionId(result.sessionId);
  if (options.json === true) {
    console.log(
      JSON.stringify({
        mode: "ad-hoc",
        session_id: result.sessionId,
        session_status: "completed",
        count: result.items.length,
        decisions: result.items.map(captureItemToPayload),
      }),
    );
    return;
  }
  console.log(
    `Captured ${result.items.length} decision${result.items.length === 1 ? "" : "s"} in ad-hoc session ${sid}:`,
  );
  for (const item of result.items) {
    console.log(
      `- ${item.decisionId}: ${displayText(item.input.title)}${recordedKindMarker(item.input.kind)}`,
    );
  }
}

type RichDecisionFields = {
  rationale?: string;
  rejected_reason?: string;
  alternatives?: string[];
  linked_events?: string[];
  linked_files?: string[];
  // `capture` carries whichever vessel the caller DECLARED, so an explicit
  // "decision" reaches the event instead of being normalized back to omission --
  // absence then means "nobody said", which is a different fact. `decision
  // record` can only ever produce "track" (its vessel is the boolean --track),
  // so it never widens past what it could always emit.
  kind?: "decision" | "track";
};

function pickRichFields(options: DecisionRecordOptions): RichDecisionFields {
  const out: RichDecisionFields = {};
  if (options.rationale !== undefined) out.rationale = options.rationale;
  if (options.rejectedReason !== undefined) out.rejected_reason = options.rejectedReason;
  if (options.alternative !== undefined && options.alternative.length > 0) {
    out.alternatives = [...options.alternative];
  }
  if (options.linkedEvent !== undefined && options.linkedEvent.length > 0) {
    out.linked_events = [...options.linkedEvent];
  }
  if (options.linkedFile !== undefined && options.linkedFile.length > 0) {
    out.linked_files = [...options.linkedFile];
  }
  if (options.track === true) out.kind = "track";
  return out;
}

function buildDecisionEvent(input: {
  eventId: PrefixedId<"evt">;
  sessionId: PrefixedId<"ses">;
  decisionId: PrefixedId<"decision">;
  title: string;
  occurredAt: string;
  rich: RichDecisionFields;
}): Event {
  return {
    schema_version: EVENT_SCHEMA_VERSION,
    id: input.eventId,
    session_id: input.sessionId,
    occurred_at: input.occurredAt,
    source: LOCAL_CLI_EVENT_SOURCE,
    type: "decision_recorded",
    decision_id: input.decisionId,
    title: input.title,
    ...(input.rich.rationale !== undefined ? { rationale: input.rich.rationale } : {}),
    ...(input.rich.alternatives !== undefined ? { alternatives: input.rich.alternatives } : {}),
    ...(input.rich.rejected_reason !== undefined
      ? { rejected_reason: input.rich.rejected_reason }
      : {}),
    ...(input.rich.linked_events !== undefined
      ? { linked_events: input.rich.linked_events as Array<`evt_${string}`> }
      : {}),
    ...(input.rich.linked_files !== undefined ? { linked_files: input.rich.linked_files } : {}),
    ...(input.rich.kind !== undefined ? { kind: input.rich.kind } : {}),
  };
}

function buildAdHocLabel(title: string): string {
  const truncated =
    title.length > LABEL_TITLE_MAX ? `${title.slice(0, LABEL_TRUNCATE_HEAD)}...` : title;
  return `Ad-hoc decision: ${truncated}`;
}

function parseTitle(raw: string): string {
  if (isBlank(raw)) {
    throw new InvalidArgumentError("Title must not be empty");
  }
  return raw;
}

function parseRationale(raw: string): string {
  if (isBlank(raw)) {
    throw new InvalidArgumentError("Rationale must not be empty");
  }
  return raw;
}

function parseRejectedReason(raw: string): string {
  if (isBlank(raw)) {
    throw new InvalidArgumentError("Rejected reason must not be empty");
  }
  return raw;
}

function collectAlternative(value: string, prev: string[]): string[] {
  if (isBlank(value)) {
    throw new InvalidArgumentError("Alternative must not be empty");
  }
  return prev.concat(value);
}

// Validate against the canonical event-id shape (`evt_<26-char Crockford ULID>`),
// exactly what `EventIdSchema` enforces at write time. A looser check (e.g. a
// bare `evt_[A-Z0-9]+` regex) would accept ids like `evt_X` here only for the
// chained-append `EventSchema.parse` to reject them later with a generic
// "Invalid Basou event payload" error -- and would let `decision capture
// --dry-run` falsely report success. Shared by `decision record` and
// `decision capture` so both reject the same set up front.
function isValidEventId(value: string): boolean {
  return isValidPrefixedId(value) && value.startsWith("evt_");
}

function collectLinkedEvent(value: string, prev: string[]): string[] {
  if (!isValidEventId(value)) {
    throw new InvalidArgumentError(`Linked event id must match evt_<ULID>, got '${value}'`);
  }
  return prev.concat(value);
}

function collectLinkedFile(value: string, prev: string[]): string[] {
  if (isBlank(value)) {
    throw new InvalidArgumentError("Linked file path must not be empty");
  }
  if (value.length > 4096) {
    throw new InvalidArgumentError("Linked file path exceeds 4096 chars");
  }
  return prev.concat(value);
}

type DecisionPrintInput = {
  mode: "ad-hoc" | "attached";
  sessionId: string;
  decisionId: string;
  eventId: string;
  sessionStatus: SessionStatus;
  title: string;
  rich: RichDecisionFields;
};

function printDecisionResult(options: DecisionRecordOptions, result: DecisionPrintInput): void {
  const sid = shortSessionId(result.sessionId);
  if (options.json === true) {
    const payload: Record<string, unknown> = {
      decision_id: result.decisionId,
      event_id: result.eventId,
      session_id: result.sessionId,
      session_status: result.sessionStatus,
      mode: result.mode,
      title: result.title,
    };
    // Rich fields are now persisted into the decision_recorded event, so
    // they appear in the JSON summary as-is (the old `rationale_saved:
    // false` indicator is gone).
    if (result.rich.rationale !== undefined) payload.rationale = result.rich.rationale;
    if (result.rich.alternatives !== undefined) payload.alternatives = result.rich.alternatives;
    if (result.rich.rejected_reason !== undefined) {
      payload.rejected_reason = result.rich.rejected_reason;
    }
    if (result.rich.linked_events !== undefined) payload.linked_events = result.rich.linked_events;
    if (result.rich.linked_files !== undefined) payload.linked_files = result.rich.linked_files;
    if (result.rich.kind !== undefined) payload.kind = result.rich.kind;
    console.log(JSON.stringify(payload));
    return;
  }
  const trackPrefix = result.rich.kind === "track" ? "track " : "";
  const rationaleSuffix =
    result.rich.rationale !== undefined
      ? ` (rationale: ${displayText(result.rich.rationale)})`
      : "";
  // Name the vessel on the non-track receipt too. `--track` already names its
  // own in the line; the other arm named nothing, so the one command that
  // cannot state "explicitly not a track" was also the one that never reported
  // which vessel it had used. That arm is what an agent reaches for after
  // `capture` refuses an undeclared `kind`, and a silent re-filing there is the
  // same failure the deprecation exists to remove. This is a receipt, not a
  // nudge: it states what was written, which is why it is not gated the way
  // `trackNudge` is. It is appended, so the line up to the rationale is
  // unchanged.
  //
  // It claims nothing about how `orient` RENDERS a decision, deliberately. An
  // earlier wording said a decision "will not keep resurfacing in orient until
  // closed"; that is false. `orient` selects the latest non-voided decision
  // whatever its kind and prints it every run, so a plain decision does keep
  // reappearing -- until a NEWER decision displaces it, which closing has
  // nothing to do with. The durable difference is membership of the open-track
  // list, which is the only thing this says.
  const vesselSuffix =
    result.rich.kind === "track"
      ? ""
      : " — a point-in-time decision, not an open track (use --track for a" +
        " direction that should keep coming back until you close it)";
  if (result.mode === "ad-hoc") {
    console.log(
      `Recorded ${trackPrefix}${result.decisionId} in ad-hoc session ${sid}${rationaleSuffix}${vesselSuffix}`,
    );
  } else {
    console.log(
      `Recorded ${trackPrefix}${result.decisionId} in session ${sid} (${result.sessionStatus})${rationaleSuffix}${vesselSuffix}`,
    );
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
