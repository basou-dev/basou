import { type PrefixedId, prefixedUlid } from "../../ids/ulid.js";
import type { Event } from "../../schemas/event.schema.js";
import { EVENT_SCHEMA_VERSION } from "../../schemas/event.schema.js";
import { normalizeIsoTimestamp } from "../../schemas/iso-timestamp.js";
import type { Manifest } from "../../schemas/manifest.schema.js";
import type { SessionImportPayload } from "../../schemas/session-import.schema.js";
import { SESSION_IMPORT_SCHEMA_VERSION } from "../../schemas/session-import.schema.js";
import type { ObservedFile } from "../../session/observation.js";
import {
  ACTIVE_GAP_CAP_MS,
  activeTimeFromTimestamps,
  ENGAGED_TURNS_METHOD,
  intervalsMsToIso,
} from "../../stats/active-time.js";
import { sessionLabelDateSpan } from "../session-label.js";
import { indexAskAnswers, readOfferedOptions } from "./ask-user-question.js";

/**
 * The `source` string stamped on every event derived from a Claude Code
 * native transcript, and the matching session `source.kind`.
 */
export const CLAUDE_IMPORT_SOURCE = "claude-code-import";

/**
 * One parsed line of a Claude Code native transcript
 * (`~/.claude/projects/<encoded-cwd>/<uuid>.jsonl`). The shape is the
 * vendor's internal message log, not Basou's event schema, so every field
 * is read defensively — unknown record types and missing fields are skipped
 * rather than rejected (transcripts are an undocumented format that may gain
 * fields between Claude Code releases).
 */
export type ClaudeTranscriptRecord = Record<string, unknown>;

/** Options for {@link claudeTranscriptToImportDerivation}. */
export type ClaudeTranscriptToPayloadOptions = {
  /** Workspace id of the target Basou workspace (from its manifest). */
  workspaceId: Manifest["workspace"]["id"];
  /**
   * Claude Code session id (transcript filename / `sessionId`). Stored as
   * `session.source.external_id` so re-imports can be deduplicated. Falls
   * back to the `sessionId` read from the records when omitted.
   */
  externalId?: string;
  /**
   * Byte size of the source transcript that produced `records`, stored as
   * `session.source.source_size_bytes` so a later import can detect growth and
   * re-import the session. The caller passes the size of the buffer it actually
   * read (an immutable snapshot of the parsed bytes), so the stored size always
   * matches the imported content. Omitted => the field is not recorded.
   */
  sourceSizeBytes?: number;
  /**
   * Files this session changed, observed through git while it ran (see
   * `session/observe.ts`). A transcript can only report an edit made with an
   * editing TOOL; work done through the shell — a heredoc, a `sed -i`, a
   * script — leaves no `file_path` anywhere in it, so a session that edits
   * that way reads as having touched nothing. These observations join
   * `related_files`.
   *
   * They do NOT become events. An observation is a SNAPSHOT that each pass
   * recomputes — a file changed and then reverted leaves it — while the event
   * stream is append-only and a re-import preserves every event it did not
   * derive itself. Writing snapshots into it would duplicate them on every
   * re-import of a growing transcript and leave events contradicting the
   * session record rebuilt beside them. `related_files` is rebuilt from this
   * derivation each time, which is the same shape the observation has.
   *
   * An OPTION rather than something read here: this function is pure, and the
   * observation lives on disk beside the store.
   */
  observedFiles?: ReadonlyArray<ObservedFile>;
};

/**
 * Transform a Claude Code native transcript into a Basou
 * {@link SessionImportPayload}, ready to hand to `importSessionFromJson`.
 *
 * This is a pure function: no disk or environment access. It DERIVES Basou's
 * provenance-level events from the transcript's message-level records, rather
 * than mapping one-to-one:
 *
 * - `session_started` / `session_ended` from the first / last timestamped record.
 * - `command_executed` from each `Bash` tool use, recorded as `["-c", <cmd>]`
 *   with a NULL executor and a NULL outcome: the transcript carries the shell
 *   line and nothing about what ran it or how it ended (#191). Only `<cmd>`
 *   was observed; the `-c` is basou's framing of "this is a shell program".
 * - `file_changed` from each `Edit` / `Write` / `NotebookEdit` tool use whose
 *   result arrived and did not report an error (see
 *   {@link ClaudeTranscriptDerivation.withheldFileChanges}).
 * - `decision_recorded` from each `AskUserQuestion` tool use, but ONLY when the
 *   recorded answer is a confirmed SELECTION — it exactly matches an option the
 *   question offered (`input.questions[].options[].label`). One decision per
 *   such question, titled `<question> -> <chosen answer>`. The answer is read
 *   from the paired result record's `toolUseResult.answers` map; a question with
 *   no recorded answer, or a free-text "Other" reply that matches no offered
 *   label, is skipped (it is not a decision, and would otherwise pollute
 *   decisions.md / orientation's latest-decision surface).
 *
 * Exit codes and per-command durations are not present in the transcript, so
 * `command_executed.exit_code` and `duration_ms` are both `null` — basou
 * observed neither.
 *
 * Returns `null` when the transcript has no timestamped records, or no
 * observable command / file / decision action — such sessions carry no
 * provenance worth importing and are skipped by the caller.
 *
 * Event `id` / `session_id` are placeholders; `importSessionFromJson` mints
 * fresh ids on the way in. They are valid-by-construction so the payload
 * still passes `SessionImportPayloadSchema` validation upstream.
 */
export function claudeTranscriptToImportPayload(
  records: ReadonlyArray<ClaudeTranscriptRecord>,
  options: ClaudeTranscriptToPayloadOptions,
): SessionImportPayload | null {
  return claudeTranscriptToImportDerivation(records, options).payload;
}

/** What {@link claudeTranscriptToImportDerivation} derived, and what it did not. */
export type ClaudeTranscriptDerivation = {
  /** As {@link claudeTranscriptToImportPayload} returns it. */
  payload: SessionImportPayload | null;
  /**
   * The `file_changed` events left out because the call that named the path
   * did not write it as far as the transcript shows: its result reported an
   * error, or no result for it is in the records (it waits for approval, or
   * was interrupted). A basou before 1.5.0 derived them, so a re-import may
   * drop what such an import made from them (see `withheldDerived` on
   * `reimportPreservingId`). Placeholder ids, like the payload's events. A
   * call whose result arrives later is derived then.
   */
  withheldFileChanges: Event[];
};

/**
 * {@link claudeTranscriptToImportPayload}, together with the `file_changed`
 * events it left out (see {@link ClaudeTranscriptDerivation}).
 */
export function claudeTranscriptToImportDerivation(
  records: ReadonlyArray<ClaudeTranscriptRecord>,
  options: ClaudeTranscriptToPayloadOptions,
): ClaudeTranscriptDerivation {
  const placeholderSessionId = prefixedUlid("ses");
  // AskUserQuestion answers live on the *result* record, which arrives after
  // the originating tool_use; pre-index them so decisions can be derived at the
  // tool_use site in the single forward pass below.
  const askAnswers = indexAskAnswers(records);
  // So do the results of the editing calls: whether each reported an error.
  const toolResultErrors = indexToolResultErrors(records);
  const withheldFileChanges: Event[] = [];
  const derived: Event[] = [];
  const relatedFiles = new Set<string>();
  // Real transcripts are NOT strictly ordered by timestamp on disk
  // (sidechains and async writes interleave), so file order cannot be
  // trusted. Track the earliest / latest timestamp explicitly, and order the
  // derived events by occurred_at below.
  let minTs: string | undefined;
  let maxTs: string | undefined;
  let workingDir: string | undefined;
  let claudeSessionId: string | undefined;
  // Model-usage rollup: the transcript carries per-assistant-message token
  // usage; sum it into a session total (see metrics on the payload below).
  let outputTokens = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  // A single assistant message is split across multiple records (thinking /
  // text / tool_use), each carrying the SAME message.id and the SAME usage.
  // Count usage once per message.id to avoid multiplying the token totals.
  const seenMessageIds = new Set<string>();
  // Genuine engagement timestamps for the billing-oriented active-time metric:
  // real human prompts and assistant messages (action tool uses live inside
  // assistant messages, so they are subsumed). Sub-agent sidechains and
  // tool-result / meta records are excluded so autonomous loops and noise do
  // not inflate billable time. Assistant messages are counted once per
  // message.id, matching the token dedup above.
  const engagementTsMs: number[] = [];
  const seenEngagementMessageIds = new Set<string>();

  for (const record of records) {
    // Normalize at the boundary: from event 0.3.0 the schema requires
    // seconds, and a vendor that omitted them would otherwise have its
    // events dropped as schema violations rather than imported.
    const rawTs = readString(record.timestamp);
    const ts = rawTs === undefined ? undefined : normalizeIsoTimestamp(rawTs);
    if (ts === undefined) continue;
    if (minTs === undefined || Date.parse(ts) < Date.parse(minTs)) minTs = ts;
    if (maxTs === undefined || Date.parse(ts) > Date.parse(maxTs)) maxTs = ts;
    if (workingDir === undefined) workingDir = readString(record.cwd);
    if (claudeSessionId === undefined) claudeSessionId = readString(record.sessionId);

    if (record.isSidechain !== true) {
      const tsMs = Date.parse(ts);
      if (Number.isFinite(tsMs)) {
        const recType = readString(record.type);
        if (recType === "user") {
          if (isHumanUserMessage(record)) engagementTsMs.push(tsMs);
        } else if (recType === "assistant") {
          const msg = isObject(record.message) ? record.message : undefined;
          const mid = msg !== undefined ? readString(msg.id) : undefined;
          if (mid === undefined || !seenEngagementMessageIds.has(mid)) {
            if (mid !== undefined) seenEngagementMessageIds.add(mid);
            engagementTsMs.push(tsMs);
          }
        }
      }
    }

    if (readString(record.type) !== "assistant") continue;

    const message = isObject(record.message) ? record.message : undefined;
    const usage = message !== undefined && isObject(message.usage) ? message.usage : undefined;
    if (usage !== undefined) {
      // Dedup by message.id; records without an id are counted individually.
      const messageId = message !== undefined ? readString(message.id) : undefined;
      const alreadyCounted = messageId !== undefined && seenMessageIds.has(messageId);
      if (!alreadyCounted) {
        if (messageId !== undefined) seenMessageIds.add(messageId);
        outputTokens += readNonNegInt(usage.output_tokens);
        inputTokens += readNonNegInt(usage.input_tokens);
        cachedInputTokens += readNonNegInt(usage.cache_read_input_tokens);
      }
    }

    // `.` used to be the last resort here, which recorded a relative path that
    // resolves to wherever a later READER happens to stand — a directory nobody
    // observed. An unresolved working directory is null instead.
    const cwd = readString(record.cwd) ?? workingDir ?? null;
    for (const item of toolUses(record)) {
      const name = readString(item.name);
      const input = isObject(item.input) ? item.input : undefined;
      if (input === undefined) continue;

      if (name === "Bash") {
        const command = readString(input.command);
        if (command !== undefined) {
          derived.push(commandExecutedEvent(ts, placeholderSessionId, command, cwd));
        }
        continue;
      }

      if (name === "AskUserQuestion") {
        const useId = readString(item.id);
        const answers = useId !== undefined ? askAnswers.get(useId) : undefined;
        if (answers !== undefined) {
          // Only a CONFIRMED selection becomes a decision: derive one only when
          // the recorded answer matches an option this question OFFERED. A
          // free-text "Other" reply (a counter-question, guidance, or other
          // meta answer) matches no offered label and is NOT a decision —
          // deriving one would pollute decisions.md and, worse, surface a
          // non-decision as orientation's latest-decision line. A genuine free-text
          // choice can still be recorded explicitly via `basou decision capture`.
          // One decision per question; Object.entries keeps insertion order for
          // string keys, and the stable sort below keeps it among same-ts events.
          const offeredByQuestion = readOfferedOptions(input);
          for (const [question, answer] of Object.entries(answers)) {
            if (question.length === 0) continue;
            const answerStr = typeof answer === "string" && answer.length > 0 ? answer : undefined;
            if (answerStr === undefined) continue;
            // Only an EXACT match of an offered option label is a confirmed
            // selection. A free-text "Other" reply (counter-question / guidance /
            // meta) matches nothing and is dropped. Multi-select answers (whose
            // serialization is undocumented) are deliberately NOT auto-derived
            // rather than risk mistaking a meta reply that happens to list
            // label-like words for a real selection — `basou decision capture`
            // remains the explicit path for anything not auto-derived.
            const offered = offeredByQuestion.get(question);
            if (offered === undefined || !offered.has(answerStr.trim())) continue;
            derived.push(
              decisionRecordedEvent(ts, placeholderSessionId, `${question} -> ${answerStr}`),
            );
          }
        }
        continue;
      }

      if (name === "Edit" || name === "Write" || name === "NotebookEdit") {
        const path = readString(input.file_path) ?? readString(input.notebook_path);
        if (path !== undefined) {
          // Edit / NotebookEdit change an existing file. A Write is "added"
          // whether or not the file existed: the transcript does record which
          // (the tool result's `toolUseResult.type` is "create" or "update"),
          // but on disk "added" already means "a Write call named the file",
          // overwrite or not, and a value may not change meaning (schemas
          // §7.3).
          const changeType = name === "Write" ? "added" : "modified";
          const event = fileChangedEvent(ts, placeholderSessionId, path, changeType);
          // Only a call whose result arrived without an error wrote the file.
          // One that failed (an `old_string` not found, a write before a read,
          // a refusal) wrote nothing, and one with no result yet may still
          // fail: deriving it now would leave an event the next import, once
          // the error arrives, could not reproduce.
          const useId = readString(item.id);
          if (useId !== undefined && toolResultErrors.get(useId) === false) {
            relatedFiles.add(path);
            derived.push(event);
          } else {
            withheldFileChanges.push(event);
          }
        }
      }
    }
  }

  if (minTs === undefined || maxTs === undefined) return { payload: null, withheldFileChanges };
  // The skip gate is decided on the TRANSCRIPT alone, before observations are
  // merged: an observation must enrich a session that exists, never conjure
  // one. A transcript that derived nothing is a session basou did not witness,
  // and git changes made while it sat idle are somebody else's work.
  if (derived.length === 0) return { payload: null, withheldFileChanges };

  // Git-observed changes join the session's related files (and nothing else —
  // see `observedFiles` on the options type for why they are not events).
  //
  // Exact string match against what the tool calls recorded. The same file can
  // be spelled two ways — a tool call made through a workspace view records the
  // symlinked path, while git answers with the repository's own — and
  // collapsing those needs a path-identity rule this function has no way to
  // apply without I/O. The sessions this observation exists for are the ones
  // with NO tool-derived files at all, so the overlap is the rare case; it
  // shows as one file listed under both spellings, never as one invented or
  // lost.
  for (const observed of options.observedFiles ?? []) {
    relatedFiles.add(observed.path);
  }

  // Order derived events by occurred_at so the assembled stream is
  // non-decreasing — importSessionFromJson rejects out-of-order events.
  // Array.prototype.sort is stable, so same-timestamp events keep their
  // transcript order.
  derived.sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at));

  const events: Event[] = [
    sessionStartedEvent(minTs, placeholderSessionId),
    ...derived,
    sessionEndedEvent(maxTs, placeholderSessionId),
  ];

  const externalId = options.externalId ?? claudeSessionId;
  // Human-readable label: when + how much, so the session reads as content in
  // `basou session list` / handoff rather than an opaque id. The source id is
  // kept structurally in `source.external_id` (not the label), and paths are
  // deliberately excluded — the label is NOT path-sanitized downstream, so a
  // raw file path here would leak an operator-private prefix.
  const commandCount = derived.reduce((n, e) => (e.type === "command_executed" ? n + 1 : n), 0);
  const fileCount = relatedFiles.size;
  const label = `claude-code ${sessionLabelDateSpan(minTs, maxTs)}: ${commandCount} ${commandCount === 1 ? "command" : "commands"}, ${fileCount} ${fileCount === 1 ? "file" : "files"}`;

  // Engaged-active time from the genuine engagement series (needs >= 2 points
  // to bound any gap); omitted when too sparse so stats falls back to the
  // event-derived measure.
  const active =
    engagementTsMs.length >= 2
      ? activeTimeFromTimestamps(engagementTsMs, ACTIVE_GAP_CAP_MS)
      : undefined;

  // Only include fields actually present; omit metrics entirely for a
  // transcript that carried neither token usage nor an engaged-time signal.
  const metricsFields = {
    ...(outputTokens > 0 ? { output_tokens: outputTokens } : {}),
    ...(inputTokens > 0 ? { input_tokens: inputTokens } : {}),
    ...(cachedInputTokens > 0 ? { cached_input_tokens: cachedInputTokens } : {}),
    ...(active !== undefined && active.ms > 0
      ? {
          active_time_ms: active.ms,
          active_intervals: intervalsMsToIso(active.intervals),
          active_gap_cap_ms: ACTIVE_GAP_CAP_MS,
          active_time_method: ENGAGED_TURNS_METHOD,
        }
      : {}),
  };
  const metrics = Object.keys(metricsFields).length > 0 ? metricsFields : undefined;

  const payload: SessionImportPayload = {
    schema_version: SESSION_IMPORT_SCHEMA_VERSION,
    session: {
      label,
      workspace_id: options.workspaceId,
      source: {
        kind: CLAUDE_IMPORT_SOURCE,
        version: "0.1.0",
        ...(externalId !== undefined ? { external_id: externalId } : {}),
        ...(options.sourceSizeBytes !== undefined
          ? { source_size_bytes: options.sourceSizeBytes }
          : {}),
      },
      started_at: minTs,
      ended_at: maxTs,
      // Validated against the canonical enum here; importSessionFromJson
      // overwrites it with the literal "imported" regardless.
      status: "imported",
      working_directory: workingDir ?? ".",
      invocation: { command: "claude", args: [], exit_code: null },
      related_files: [...relatedFiles].sort(),
      summary: null,
      ...(metrics !== undefined ? { metrics } : {}),
    },
    events,
  };
  return { payload, withheldFileChanges };
}

// --- event builders -------------------------------------------------------

function baseEvent(
  occurredAt: string,
  sessionId: PrefixedId<"ses">,
): {
  schema_version: typeof EVENT_SCHEMA_VERSION;
  id: PrefixedId<"evt">;
  session_id: PrefixedId<"ses">;
  occurred_at: string;
  source: string;
} {
  return {
    schema_version: EVENT_SCHEMA_VERSION,
    id: prefixedUlid("evt"),
    session_id: sessionId,
    occurred_at: occurredAt,
    source: CLAUDE_IMPORT_SOURCE,
  };
}

function sessionStartedEvent(occurredAt: string, sessionId: PrefixedId<"ses">): Event {
  return { ...baseEvent(occurredAt, sessionId), type: "session_started" };
}

function sessionEndedEvent(occurredAt: string, sessionId: PrefixedId<"ses">): Event {
  return { ...baseEvent(occurredAt, sessionId), type: "session_ended" };
}

function commandExecutedEvent(
  occurredAt: string,
  sessionId: PrefixedId<"ses">,
  command: string,
  cwd: string | null,
): Event {
  return {
    ...baseEvent(occurredAt, sessionId),
    type: "command_executed",
    // The transcript records the Bash tool's command STRING and nothing about
    // what ran it. `command: "bash"` used to be written here, which put an
    // unobserved executor inside the hash chain; null says what is true. `-c`
    // is kept so the line still reads as a shell program rather than an argv,
    // which is the one bit readers need (#191).
    command: null,
    args: ["-c", command],
    cwd,
    // UNKNOWN rather than a signal termination or a success. NOT because the
    // transcript is silent about the outcome -- it is not. A failed Bash tool
    // result carries `is_error: true` and its text begins `Exit code N`, so the
    // code is recoverable for the commands that failed (measured: 66 of 2,636
    // tool results across twelve transcripts). Reading it is its own change and
    // has not been made, so nothing is claimed here yet.
    exit_code: null,
    // Not observed: a Bash tool result carries no timing at all, so 0 here would
    // claim a measured duration of zero for every imported command.
    duration_ms: null,
  };
}

function fileChangedEvent(
  occurredAt: string,
  sessionId: PrefixedId<"ses">,
  path: string,
  changeType: "added" | "modified",
): Event {
  return {
    ...baseEvent(occurredAt, sessionId),
    type: "file_changed",
    path,
    change_type: changeType,
  };
}

function decisionRecordedEvent(
  occurredAt: string,
  sessionId: PrefixedId<"ses">,
  title: string,
): Event {
  return {
    ...baseEvent(occurredAt, sessionId),
    type: "decision_recorded",
    decision_id: prefixedUlid("decision"),
    title,
  };
}

// --- defensive readers ----------------------------------------------------

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Read a non-negative integer token count, treating anything else as 0. */
function readNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A `user` record is a genuine human prompt when its message content is a
 * non-empty string, or an array containing at least one non-`tool_result`
 * block (e.g. text / image). A record whose content is only `tool_result`
 * blocks is the assistant's tool-feedback loop, not human input, and is
 * excluded from the engagement series.
 */
function isHumanUserMessage(record: ClaudeTranscriptRecord): boolean {
  const message = isObject(record.message) ? record.message : undefined;
  if (message === undefined) return false;
  const content = message.content;
  if (typeof content === "string") return content.length > 0;
  if (Array.isArray(content)) {
    return content.some((block) => {
      if (!isObject(block)) return false;
      const type = readString(block.type);
      return type !== undefined && type !== "tool_result";
    });
  }
  return false;
}

/**
 * Whether each tool call's result reported an error, keyed by the call's id
 * (the `tool_use_id` of the `tool_result` block that answers it, carried on a
 * `user` record). A call with no entry has no result in these records. A call
 * answered more than once counts as succeeded if any answer did not report an
 * error.
 */
function indexToolResultErrors(
  records: ReadonlyArray<ClaudeTranscriptRecord>,
): Map<string, boolean> {
  const byId = new Map<string, boolean>();
  for (const record of records) {
    const message = isObject(record.message) ? record.message : undefined;
    const content = message !== undefined && Array.isArray(message.content) ? message.content : [];
    for (const item of content) {
      if (!isObject(item) || readString(item.type) !== "tool_result") continue;
      const id = readString(item.tool_use_id);
      if (id === undefined) continue;
      const isError = item.is_error === true;
      byId.set(id, (byId.get(id) ?? true) && isError);
    }
  }
  return byId;
}

/**
 * Extract the `tool_use` items from an assistant record's
 * `message.content[]`. Returns an empty array for any record that does not
 * match the expected nesting, so callers can iterate unconditionally.
 */
function toolUses(record: ClaudeTranscriptRecord): Array<Record<string, unknown>> {
  const message = isObject(record.message) ? record.message : undefined;
  const content = message !== undefined && Array.isArray(message.content) ? message.content : [];
  const result: Array<Record<string, unknown>> = [];
  for (const item of content) {
    if (isObject(item) && readString(item.type) === "tool_use") {
      result.push(item);
    }
  }
  return result;
}
