import {
  collectReviewReminderMarks,
  DEFAULT_STOP_HOOK_MIN_EDITS,
  decideStopHook,
  failedCalls,
  holdsCaptureReminder,
  isFileEditTool,
  isShipAct,
  isToolBookkeeping,
  REMINDER_TAG,
  type StopHookEvaluation,
  scanTranscript,
  type TranscriptScan,
  type WorkSinceCaptureReminder,
} from "./stop-hook.js";
import type { ClaudeTranscriptRecord } from "./transcript-importer.js";

/**
 * What a Claude Code session's reminder opens with when it goes beside a tool's
 * result. The turn is still running, so the agent can record before it answers:
 * a Stop hook that reaches the agent makes it write one more message after the
 * answer, and the desktop app folds the answer away above that one.
 */
export const CLAUDE_TOOL_REMINDER_LEAD = `${REMINDER_TAG} This note was added by basou's PostToolUse hook ('basou hook install'), not by the user. Finish what you are doing first. Do the recording this note asks for before the final reply of this turn, not after it, and put the complete answer to the user in that final reply: a final reply that is only about the recording hides the answer. If the user ruled out running commands or changing anything, follow the user and skip the recording.`;

/** What it opens with when it goes with the next message, which may not be the user's own. */
export const CLAUDE_MESSAGE_REMINDER_LEAD = `${REMINDER_TAG} This note was added by basou's UserPromptSubmit hook ('basou hook install'), not by the user. It is about the work done before the new message. The new message comes first: do what it asks, and put the complete answer to it in your final reply. Do any recording this note asks for before that final reply, and never let the final reply be only about the recording. If the user rules out running commands or changing anything, follow the user and skip the recording.`;

/** A finished tool call, as a PostToolUse payload describes it. */
export type ClaudeToolCall = {
  /** The tool_use id. */
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** `AskUserQuestion` only: the answers, by question. */
  answers?: Record<string, unknown>;
};

/** Whether a finished call is one the reminder beside a tool's result looks at. */
export function isReminderToolCall(call: ClaudeToolCall): boolean {
  if (call.name === "AskUserQuestion" || isFileEditTool(call.name)) return true;
  return call.name === "Bash" && shipProgramOf(call) !== undefined;
}

/**
 * The program that runs the first ship act of a `Bash` call: `git` (push, merge)
 * or `gh` (pr create, pr merge). `undefined` when the call ships nothing.
 */
export function shipProgramOf(call: ClaudeToolCall): "git" | "gh" | undefined {
  const command = call.input.command;
  if (typeof command !== "string" || !isShipAct(command)) return undefined;
  const program =
    /(?:^|[\n;&|(])\s*(?:(git)\s+(?:push|merge)|(gh)\s+pr\s+(?:create|merge))(?![-\w])/.exec(
      command,
    );
  return program?.[1] === "git" ? "git" : "gh";
}

/** {@link evaluateClaudeReminder}'s verdict. */
export type ClaudeReminderEvaluation = StopHookEvaluation & {
  /**
   * Whether the newest turn added something a record could be about: a file
   * edited, a free-form answer, or work shipped.
   */
  addedThisTurn: boolean;
  /** Whether the newest turn shipped, a `git merge` included: what a review is owed for. */
  shippedThisTurn: boolean;
};

/**
 * What a Claude Code session owes, for a reminder that does not hold the turn.
 *
 * The rules are the Stop hook's ({@link decideStopHook}); this reads what was
 * already handed over, so that nothing is asked twice for the same work. It is
 * handed over at two moments, and each asks once:
 *
 * - **beside a tool's result** (`call` given): once in a turn, at the first call
 *   after which the session did enough since the newest reminder of either kind.
 *   The turn is still running, which is when recording costs the user nothing.
 * - **with the next message**: when nothing was recorded, whether or not the
 *   turn was reminded while it ran, and then not again until the session did
 *   enough since that one. The notice a turn ends with reads this verdict too.
 *
 * A capture reminder already given is found where Claude Code records what a
 * hook handed the agent: a `hook_additional_context` attachment of one of the
 * two events, holding the reminder's tag and mark. The same text in a file the
 * session read, in a command's output or in the position it started with is not
 * a reminder given. A review reminder is found by its mark, as the Stop hook
 * finds it, and is given once per ship by whichever moment comes first.
 *
 * Beyond the Stop hook's bar, a push or a pull request alone is work to record:
 * files written through the shell are not seen here, so for a session that works
 * that way it is the only sign that something was done.
 */
export function evaluateClaudeReminder(input: {
  records: ReadonlyArray<ClaudeTranscriptRecord>;
  /** The call whose result the reminder goes beside; absent for the next message. */
  call?: ClaudeToolCall;
  minEdits?: number;
}): ClaudeReminderEvaluation {
  const minEdits = input.minEdits ?? DEFAULT_STOP_HOOK_MIN_EDITS;
  if (input.call === undefined) return judge(input.records, "next_message", minEdits);

  const { records, earlier } = upToCall(input.records, input.call);
  const verdict = judge(records, "tool_result", minEdits);
  // What was owed before this call, the hook of an earlier call gave, where the
  // transcript cannot say whether it did.
  const spoken = earlier === undefined ? undefined : judge(earlier, "tool_result", minEdits);
  if (spoken === undefined) return verdict;
  const { commandCount, fileCount, decisionPointCount, addedThisTurn, shippedThisTurn } = verdict;
  const review: StopHookEvaluation["review"] =
    spoken.review.fires && verdict.review.fires
      ? { fires: false, reason: "already_reminded" }
      : verdict.review;
  if (spoken.kind === "nudge" && verdict.kind === "nudge") {
    return {
      kind: "silent",
      reason: "already_reminded",
      review,
      commandCount,
      fileCount,
      decisionPointCount,
      addedThisTurn,
      shippedThisTurn,
    };
  }
  return { ...verdict, review };
}

function judge(
  records: ReadonlyArray<ClaudeTranscriptRecord>,
  beside: "next_message" | "tool_result",
  minEdits: number,
): ClaudeReminderEvaluation {
  const scan = scanTranscript(records);
  const turnStart = turnStartIndex(records);
  const total = workFrom(scan, 0);
  const evaluation = decideStopHook(
    {
      commandCount: scan.commandCount,
      fileCount: scan.edits.length,
      decisionPointCount: total.decisionPoints,
      captured: scan.captured,
      reviewed: scan.reviewed,
      acts: scan.acts,
      remindedShipIds: () => collectReviewReminderMarks(records, isToolBookkeeping),
      handover: {
        beside,
        files: total.files,
        ships: total.ships,
        ...sinceLastReminder(records, scan, beside, turnStart),
      },
    },
    minEdits,
  );
  const added = workFrom(scan, turnStart);
  return {
    ...evaluation,
    addedThisTurn: added.files > 0 || added.decisionPoints > 0 || added.ships > 0,
    shippedThisTurn: scan.acts.some((act) => act.kind === "ship" && act.at >= turnStart),
  };
}

/** What the session did since the reminder that keeps this one from being given again. */
function sinceLastReminder(
  records: ReadonlyArray<ClaudeTranscriptRecord>,
  scan: TranscriptScan,
  beside: "next_message" | "tool_result",
  turnStart: number,
): { sinceLastReminder?: WorkSinceCaptureReminder } {
  let newest = -1;
  for (const [at, record] of records.entries()) {
    const given =
      beside === "tool_result"
        ? mentionsReminderGiven(record)
        : captureReminderBeside(record) === beside;
    if (given) newest = at;
  }
  if (newest < 0) return {};
  // One in a turn: whatever the turn goes on to do, that one asked for it.
  const reminded = beside === "tool_result" && newest >= turnStart;
  return {
    sinceLastReminder: reminded
      ? { files: 0, decisionPoints: 0, ships: 0 }
      : workFrom(scan, newest),
  };
}

/** What the session did from a record on: distinct files, free-form answers, ships. */
function workFrom(scan: TranscriptScan, from: number): Required<WorkSinceCaptureReminder> {
  const files = new Set<string>();
  let unnamed = 0;
  for (const edit of scan.edits) {
    if (edit.at < from) continue;
    if (edit.path === undefined) unnamed += 1;
    else files.add(edit.path);
  }
  return {
    files: files.size + unnamed,
    decisionPoints: scan.decisionPoints.filter((at) => at >= from).length,
    ships: scan.published.filter((at) => at >= from).length,
  };
}

/** The hook events basou hands a reminder over in, and what each puts it beside. */
const REMINDER_EVENTS = new Map<unknown, "next_message" | "tool_result">([
  ["UserPromptSubmit", "next_message"],
  ["PostToolUse", "tool_result"],
]);

/** Whether `record` is one Claude Code writes about a hook it ran, whatever the hook. */
function isHookRecord(record: ClaudeTranscriptRecord): boolean {
  return (
    record.type === "attachment" &&
    isObject(record.attachment) &&
    typeof record.attachment.hookEvent === "string"
  );
}

/**
 * Whether `record`, of any shape Claude Code gives its record of a hook, holds a
 * capture reminder one of basou's two hooks printed. Beside a tool's result this
 * is enough: at worst the turn is not asked, and the next message asks.
 */
function mentionsReminderGiven(record: ClaudeTranscriptRecord): boolean {
  if (!isHookRecord(record) || !isObject(record.attachment)) return false;
  return (
    REMINDER_EVENTS.has(record.attachment.hookEvent) &&
    holdsCaptureReminder(JSON.stringify(record.attachment))
  );
}

/** What the capture reminder `record` holds went beside, or `undefined` when it holds none. */
function captureReminderBeside(
  record: ClaudeTranscriptRecord,
): "next_message" | "tool_result" | undefined {
  if (record.type !== "attachment" || !isObject(record.attachment)) return undefined;
  const { type, hookEvent, content } = record.attachment;
  if (type !== "hook_additional_context") return undefined;
  const beside = REMINDER_EVENTS.get(hookEvent);
  if (beside === undefined) return undefined;
  const texts = Array.isArray(content) ? content : [content];
  return texts.some((text) => typeof text === "string" && holdsCaptureReminder(text))
    ? beside
    : undefined;
}

/**
 * Where the newest turn starts. Claude Code gives every `user` record the id of
 * the prompt being processed, tool results included, so the newest id's first
 * record opens the turn, also when the conversation was compacted inside it.
 * Without ids (an older Claude Code), it is the newest message that is neither a
 * tool's result nor Claude Code's own.
 */
function turnStartIndex(records: ReadonlyArray<ClaudeTranscriptRecord>): number {
  let promptId: unknown;
  let start = 0;
  let written = 0;
  for (const [at, record] of records.entries()) {
    if (record.type !== "user" || record.isSidechain === true) continue;
    if (typeof record.promptId === "string" && record.promptId !== promptId) {
      promptId = record.promptId;
      start = at;
    }
    if (record.isMeta !== true && record.isCompactSummary !== true && !holdsToolResult(record)) {
      written = at;
    }
  }
  return promptId === undefined ? written : start;
}

/**
 * The transcript as the hook for `call` should read it. Claude Code writes the
 * file behind the conversation, so the call, and the answers it got, may not be
 * in it yet: they are added. Calls made after this one are left out, being
 * parallel calls whose own hook speaks for them.
 *
 * `earlier` is the same without this call, when the turn made another before it
 * whose hook ran and may have spoken without the transcript saying so. That is
 * a call of the same message, whose hook can run beside this one, or a call
 * whose result is not written yet; the reminder is written with the result. For
 * any other, a transcript that holds no reminder says that none was given: the
 * call was made where basou does not speak, say. Only a transcript that holds no
 * record of any hook says nothing either way, and there every call before this
 * one is taken to have spoken. A call that failed never did: Claude Code runs a
 * PostToolUse hook only after a success.
 */
function upToCall(
  transcript: ReadonlyArray<ClaudeTranscriptRecord>,
  call: ClaudeToolCall,
): { records: ClaudeTranscriptRecord[]; earlier?: ClaudeTranscriptRecord[] } {
  const records = transcript.flatMap(oneCallEach);
  const found = lastCallIndex(records, call.id);
  const at = found < 0 ? records.length : found;
  const made = records[at] ?? {
    type: "assistant",
    message: {
      content: [{ type: "tool_use", id: call.id, name: call.name, input: call.input }],
    },
  };
  const answered: ClaudeTranscriptRecord[] =
    call.answers === undefined
      ? []
      : [
          {
            type: "user",
            toolUseResult: { answers: call.answers },
            message: { content: [{ type: "tool_result", tool_use_id: call.id }] },
          },
        ];
  const before = records.slice(0, at);
  // Not only what is before the call: an earlier parallel call's answer is
  // written after it.
  const after = records.slice(at + 1).filter((record) => record.type !== "assistant");
  const failed = failedCalls(records);
  const written = new Set(records.flatMap(toolResultIdsOf));
  const recordsHooks = records.some(isHookRecord);
  const message = messageIdOf(made);
  const maySpeakUnseen = before
    .slice(turnStartIndex(records))
    .some((record) =>
      toolCallsOf(record).some(
        (other) =>
          isReminderToolCall(other) &&
          !failed.has(other.id) &&
          (!recordsHooks ||
            !written.has(other.id) ||
            (message !== undefined && messageIdOf(record) === message)),
      ),
    );
  return {
    records: [...before, made, ...after, ...answered],
    ...(maySpeakUnseen ? { earlier: [...before, ...after] } : {}),
  };
}

/** Parallel calls can share one record: the same record, once for each call it makes. */
function oneCallEach(record: ClaudeTranscriptRecord): ClaudeTranscriptRecord[] {
  if (toolCallsOf(record).length < 2 || !isObject(record.message)) return [record];
  const { message } = record;
  return contentOf(record)
    .filter((item) => isObject(item) && item.type === "tool_use")
    .map((item) => ({ ...record, message: { ...message, content: [item] } }));
}

function lastCallIndex(records: ReadonlyArray<ClaudeTranscriptRecord>, id: string): number {
  for (let at = records.length - 1; at >= 0; at -= 1) {
    const record = records[at];
    if (record !== undefined && toolCallsOf(record).some((call) => call.id === id)) return at;
  }
  return -1;
}

/** The tool calls an assistant record makes. */
function toolCallsOf(record: ClaudeTranscriptRecord): ClaudeToolCall[] {
  if (record.type !== "assistant") return [];
  return contentOf(record).flatMap((item) =>
    isObject(item) && item.type === "tool_use" && typeof item.name === "string"
      ? [
          {
            id: typeof item.id === "string" ? item.id : "",
            name: item.name,
            input: isObject(item.input) ? item.input : {},
          },
        ]
      : [],
  );
}

function holdsToolResult(record: ClaudeTranscriptRecord): boolean {
  return contentOf(record).some((item) => isObject(item) && item.type === "tool_result");
}

/** The ids of the calls a record holds the results of. */
function toolResultIdsOf(record: ClaudeTranscriptRecord): string[] {
  return contentOf(record).flatMap((item) =>
    isObject(item) && item.type === "tool_result" && typeof item.tool_use_id === "string"
      ? [item.tool_use_id]
      : [],
  );
}

/** The id of the message a record is part of; one message can take several records. */
function messageIdOf(record: ClaudeTranscriptRecord): string | undefined {
  const id = isObject(record.message) ? record.message.id : undefined;
  return typeof id === "string" ? id : undefined;
}

function contentOf(record: ClaudeTranscriptRecord): unknown[] {
  const content = isObject(record.message) ? record.message.content : undefined;
  return Array.isArray(content) ? content : [];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
