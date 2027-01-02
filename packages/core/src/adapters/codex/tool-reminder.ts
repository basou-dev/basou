import type { FirstSeenFile } from "../../session/observation.js";
import {
  CAPTURE_DECISIONS_HOW,
  CAPTURE_OUTPUT,
  CAPTURE_REMINDER_MARK,
  DEFAULT_STOP_HOOK_MIN_EDITS,
  decideStopHook,
  describeUnrecordedWork,
  isCaptureCommand,
  isReviewRecordCommand,
  isShipAct,
  markableShipId,
  NOTE_HEREDOC_HOW,
  REMINDER_TAG,
  REVIEW_OUTPUT,
  reviewReminderMarksByText,
  runsBasou,
  runsGit,
  type StopHookAct,
  type StopHookCounts,
} from "../claude-code/stop-hook.js";
import {
  indexUserInputOutputs,
  REQUEST_USER_INPUT_TOOL,
  readUserInputCall,
} from "./request-user-input.js";
import {
  APPLY_PATCH_TOOL,
  type CodexRolloutRecord,
  FILE_CHANGE_ITEM,
  readFileChanges,
  SCRIPT_TOOL_NAME,
  scanScript,
} from "./rollout-importer.js";

/**
 * The reminder a Codex session gets while it works, beside the result of a tool.
 *
 * A session driven by another thread is sent no message of the user's, so the
 * reminder that goes with one never comes, and a request answered in a single
 * turn has ended before it would. Codex's PostToolUse hook speaks at a point
 * the agent reads anyway, without holding the turn.
 */

/** What the reminder opens with. */
export const CODEX_TOOL_REMINDER_LEAD = `${REMINDER_TAG} This note was added by basou's PostToolUse hook ('basou hook install codex --stop --while-working'), not by whoever sent the request. Finish what you are doing first. Do any recording this note asks for before the final reply of this turn. Put in that final reply the complete answer to what this turn was asked for, together with anything else this turn has to report, such as the outcome of a review (what it found, what was left out and why): messages before the final reply may not reach whoever asked. Never let the final reply be only about the recording. If this turn was told not to run commands or change anything, follow that and skip the recording.`;

/** What it ends with when it asks for a recording. */
export const CODEX_TOOL_REMINDER_RULES = [
  "How to record here:",
  "  - Run the recording commands only with the permissions you already have. Do not ask for approval or for wider access. If a command says it handed the record to basou's hook, the hook records it and tells you the result: do not run the command again in this turn.",
  "  - If this turn was asked for a fixed reply format (JSON only, for example), keep exactly that format and add nothing about recordings or reviews. Otherwise, if basou says something was not recorded, say so in one line at the end of the final reply.",
  "  - If this reminder itself comes twice, act on it once.",
].join("\n");

/**
 * The mark of a capture reminder that covers work of the running turn. It is not
 * {@link CAPTURE_REMINDER_MARK}: where the agent does not follow it, the one that
 * goes with the next message still comes.
 */
export const CAPTURE_ASKED_MARK = "basou:capture-asked";

/** Ends the mark of a reminder that asks once more after a try that came to nothing. */
const ONCE_MORE = ":again";

/** Which of the two capture reminders a developer message holds, if either. */
export function captureAskIn(text: string): "asked" | "reminded" | undefined {
  const tag = text.indexOf(REMINDER_TAG);
  if (tag < 0) return undefined;
  if (text.includes(CAPTURE_REMINDER_MARK, tag)) return "reminded";
  return text.includes(CAPTURE_ASKED_MARK, tag) ? "asked" : undefined;
}

const RECORDED_TAG = "[basou] Recorded ";

/** What a record is to the reminders. A task settles neither of the two they ask for. */
export type RecordedKind = "capture" | "review" | "task";

/**
 * The mark of a record basou's own PostToolUse hook made for a command that
 * Codex's sandbox kept from writing it. The command failed, so what says that
 * the session recorded something is this.
 */
export function recordedMark(kind: RecordedKind): string {
  return `basou:recorded:${kind}`;
}

/** What a developer message says basou's hook recorded, by the marks it holds. */
export function recordedByHook(text: string): ReadonlySet<"capture" | "review"> {
  const kinds = (["capture", "review"] as const).filter((kind) =>
    text.includes(recordedMark(kind)),
  );
  return new Set(text.includes(RECORDED_TAG) ? kinds : []);
}

/** The text that says so, with its mark. */
export function renderRecorded(kind: RecordedKind, what: string, session: string): string {
  return `${RECORDED_TAG}${what} in ${session} (${recordedMark(kind)}). basou's PostToolUse hook wrote what this command was not allowed to write, so its failure is settled: do not run it again.`;
}

const LOST_TAG = "[basou] Not recorded: ";

/**
 * The text that says basou's hook did not make a record: `why`, and what the
 * agent does `then`. Its mark is what a later turn goes by, since a command that
 * failed may have had nothing to record, or have recorded it all the same.
 */
export function renderNotRecorded(kind: RecordedKind, why: string, then: string): string {
  return `${LOST_TAG}${why} (${lostMark(kind)}). ${then}`;
}

function lostMark(kind: RecordedKind): string {
  return `basou:lost:${kind}`;
}

/** How many captures a developer message says basou's hook did not record. */
export function capturesLostIn(text: string): number {
  return text.includes(LOST_TAG) ? text.split(`(${lostMark("capture")})`).length - 1 : 0;
}

/** Opens the line a refused command hands its record over in (the CLI's `record-handoff.ts`). */
export const HANDOFF_TAG = "[basou:handoff]";

/** A finished call, as Codex's PostToolUse payload describes it. */
export type CodexToolCall = {
  /** The payload's `tool_use_id`. */
  id: string;
  /** `Bash`, `apply_patch` or `request_user_input`. */
  name: string;
  input: Record<string, unknown>;
  response: unknown;
};

/**
 * Whether `call` is work a reminder may come after: a patch, an answer, or a
 * command that runs `git` or `gh`, which is where files written through the
 * shell come to light. After any other command only what EARLIER turns left is
 * asked for, and only if it is the turn's first.
 */
export function isCodexWorkCall(call: CodexToolCall): boolean {
  if (call.name !== "Bash") return true;
  return runsGit(readString(call.input.command) ?? "");
}

/** What Codex says of the turn a rollout is in, in its newest `turn_context`. */
export type CodexTurnContext = {
  /** The session's folder, which a command may be run outside of. */
  cwd: string | undefined;
  /** `never`, `on-request`, ...; an object, which is a policy of its own, reads as absent. */
  approvalPolicy: string | undefined;
};

/** The newest `turn_context` of `records`, or `undefined` when they hold none. */
export function codexTurnContext(
  records: ReadonlyArray<CodexRolloutRecord>,
): CodexTurnContext | undefined {
  for (let at = records.length - 1; at >= 0; at -= 1) {
    const payload = payloadOf(records[at], "turn_context");
    if (payload === undefined) continue;
    return { cwd: readString(payload.cwd), approvalPolicy: readString(payload.approval_policy) };
  }
  return undefined;
}

/**
 * Whether Codex runs the session for itself (a review, a compaction, a
 * subagent), which its `session_meta` says in `source`.
 */
export function isInternalCodexSession(records: ReadonlyArray<CodexRolloutRecord>): boolean {
  return records.some((record) => isObject(payloadOf(record, "session_meta")?.source));
}

/**
 * Whether `call` is the first of its turn to finish. `undefined` when `records`,
 * the end of a rollout, do not reach back far enough to say.
 *
 * Of calls that finish together, the one Codex recorded first is the first. A
 * call that is not recorded counts as first: asking twice costs less than not
 * asking.
 */
export function isFirstCodexCallOfTurn(
  records: ReadonlyArray<CodexRolloutRecord>,
  call: CodexToolCall,
): boolean | undefined {
  let finished = false;
  for (const record of records) {
    const event = payloadOf(record, "event_msg");
    if (event === undefined) continue;
    if (event.type === "task_started") finished = false;
    const item = finishedItem(event);
    if (item === undefined) continue;
    if (item.id === call.id) return finished ? false : turnStarts(records) ? true : undefined;
    finished = true;
  }
  return turnStarts(records) ? true : undefined;
}

function turnStarts(records: ReadonlyArray<CodexRolloutRecord>): boolean {
  return records.some((record) => payloadOf(record, "event_msg")?.type === "task_started");
}

/**
 * Whether a line of a rollout bears on what was asked and recorded, whatever
 * part of a long rollout it is in. Cheap, and may say yes to more: what such a
 * line holds is read as every other is.
 */
export function bearsOnCodexReminder(line: string): boolean {
  return (
    line.includes('"task_started"') ||
    (line.includes("basou") && (line.includes(`"${COMMAND_ITEM}"`) || line.includes('"developer"')))
  );
}

/** What a session owes at the point `call` finished, as the texts that ask for it. */
export type CodexToolReminder = { capture: string | null; review: string | null };

/**
 * What a Codex session owes now that `call` finished.
 *
 * The rules are the Stop hook's ({@link decideStopHook}), and the counting is
 * {@link evaluateCodexStopHook}'s with one difference: it goes by the commands
 * that RAN. Codex records each with its exit code and its output, so a command
 * in a branch a script never took is no command, a push that failed shipped
 * nothing, and a record the sandbox refused was not made.
 *
 * - **Capture** is asked for once in a turn, for the work since the newest time
 *   it was asked for, whichever hook asked. When that was this hook and the agent
 *   tried to record and could not, it is asked once more, in the next turn, and
 *   told what is known of the record it tried to make.
 *   What only earlier turns left owed carries {@link CAPTURE_REMINDER_MARK}, the
 *   mark of the reminder it stands in for, and what covers this turn's work
 *   {@link CAPTURE_ASKED_MARK}: work that is not new is not asked for again and
 *   again, whatever command each turn begins with.
 * - **Review** is asked for once per ship. A mark names the command that shipped
 *   and, where a script ran it, the script's call, which is the one id the
 *   reminder with the next message knows.
 *
 * `null` for both where the rollout does not record commands as this expects:
 * nothing could then tell what was recorded already.
 */
export function evaluateCodexToolReminder(input: {
  records: ReadonlyArray<CodexRolloutRecord>;
  call: CodexToolCall;
  /** What basou's hook recorded for `call` just now, which no record says yet. */
  recorded?: ReadonlySet<RecordedKind>;
  minEdits?: number;
  observedFiles?: ReadonlyArray<FirstSeenFile>;
}): CodexToolReminder {
  const silent: CodexToolReminder = { capture: null, review: null };
  const records = withCall(input.records, input.call);
  const scan = scanRollout(records);
  if (scan.ranCommands && !input.records.some(isCommandRecord)) return silent;
  const observed = input.observedFiles ?? [];

  const newest = scan.asks.at(-1);
  // What was tried since capture was last asked for. Asked for once more, it has
  // had its second time, whatever came of that.
  const tried = scan.tries.filter(({ at }) => newest?.again !== true && at > (newest?.at ?? -1));
  const triedInVain = newest?.kind === "asked" && tried.length > 0;
  const askedThisTurn = newest !== undefined && newest.at >= scan.turnStart;
  const total = workSince(records, scan, observed, 0);
  const since =
    newest === undefined || triedInVain
      ? undefined
      : workSince(records, scan, observed, newest.at + 1);

  const patched = distinctFiles(scan.edits, 0);
  const fromObservation = observed.length > patched;
  const verdict = decideStopHook(
    {
      commandCount: scan.commandCount,
      fileCount: Math.max(scan.edits.length, observed.length),
      fileCountFromObservation: fromObservation,
      decisionPointCount: total.decisionPoints,
      captured: scan.captured || input.recorded?.has("capture") === true,
      reviewed: scan.reviewed || input.recorded?.has("review") === true,
      acts: scan.acts,
      remindedShipIds: () => remindedShips(records, scan.acts),
      handover: {
        beside: "tool_result",
        files: total.files,
        ...(since !== undefined ? { sinceLastReminder: since } : {}),
      },
    },
    input.minEdits ?? DEFAULT_STOP_HOOK_MIN_EDITS,
  );
  const ofThisTurn = workSince(records, scan, observed, scan.turnStart);
  const mark =
    (ofThisTurn.files + ofThisTurn.decisionPoints > 0
      ? CAPTURE_ASKED_MARK
      : CAPTURE_REMINDER_MARK) + (triedInVain ? ONCE_MORE : "");
  return {
    capture:
      verdict.kind === "nudge" && !askedThisTurn
        ? renderCapture(
            { ...verdict, fileCount: total.files },
            {
              fromObservation,
              mark,
              earlier: fateOf(tried.filter(({ at }) => at < scan.turnStart)),
            },
          )
        : null,
    review: verdict.review.fires ? verdict.review.additionalContext : null,
  };
}

/**
 * What came of a try to capture something: basou's hook said it was not
 * recorded, or a command handed it over and nothing says what became of it (the
 * turn was cut off, or the hook ran out of time, before or after it wrote), or
 * the command failed and may have had nothing to record.
 */
type Fate = "lost" | "unsure" | "failed";

/**
 * What to say of `tries`, or `undefined` for nothing. Each record handed over
 * that the hook gives no answer on is one nobody can vouch for, and one is
 * enough to look before recording again.
 */
function fateOf(
  tries: RolloutScan["tries"],
): { fate: "lost" | "unsure"; sessions: string[] } | undefined {
  const unsure = tries.filter(({ fate }) => fate === "unsure");
  const lost = tries.filter(({ fate }) => fate === "lost").length;
  if (unsure.length > lost) {
    return { fate: "unsure", sessions: unsure.flatMap(({ session }) => session ?? []) };
  }
  return lost > 0 ? { fate: "lost", sessions: [] } : undefined;
}

/**
 * Said where an earlier turn tried to record and could not. What it was told
 * then, not to run the command again, is still in the agent's context.
 */
function renderEarlier({ fate, sessions }: NonNullable<ReturnType<typeof fateOf>>): string {
  const tried = "An earlier turn of this session tried to record something, and";
  if (fate === "lost") {
    return `${tried} it was NOT saved. Being told not to run that command again held for that turn only, and what kept it from being saved may be gone. If it is still worth keeping, record it now, once, brought up to date. If that fails too, leave it. Whichever it is, say in one line at the end of the final reply whether it is saved, unless that reply has to keep a fixed format.`;
  }
  const look = sessions.map((session) => `'basou session show ${session}'`).join(", ");
  return `${tried} nothing says whether it was saved. Look before you record it again${look === "" ? "" : `: ${look} only reads, and shows it if it was`}. If it is there, leave it. If it is not, and is still worth keeping, record it now, once, brought up to date; being told not to run that command again held for that turn only. If that fails, leave it.`;
}

function renderCapture(
  counts: StopHookCounts,
  {
    fromObservation,
    mark,
    earlier,
  }: {
    fromObservation: boolean;
    earlier: ReturnType<typeof fateOf>;
    mark: string;
  },
): string {
  return [
    ...describeUnrecordedWork(counts, fromObservation),
    `This reminder (${mark}) is given once in a turn.`,
    ...(earlier !== undefined ? [renderEarlier(earlier)] : []),
    "If meaningful decisions were made (the chosen approach, rejected alternatives, and why) or work is left for a later session, capture them before your final reply so the next session can resume correctly:",
    CAPTURE_DECISIONS_HOW,
    "  - Next step: record one only if work is left for a later session once this turn is over: something that was asked for or agreed here and is not finished. Write what has to be picked up and where it stands now. Giving the answer, sending this reply, and follow-ups nobody asked for are not next steps. If nothing is left, record no next step. Pass it to `basou note` on stdin through a quoted heredoc, with the text on its own lines:",
    ...NOTE_HEREDOC_HOW,
    "If nothing is worth capturing, record nothing and leave it out of your reply — do not invent decisions.",
  ].join("\n");
}

/** The `item_completed` record type of a command that ran. */
const COMMAND_ITEM = "CommandExecution";

type ShipAct = Extract<StopHookAct, { kind: "ship" }>;

/** What a rollout says a session did; every `at` is a record's index. */
type RolloutScan = {
  /** A call that runs commands came to an end, however the commands are recorded. */
  ranCommands: boolean;
  commandCount: number;
  captured: boolean;
  reviewed: boolean;
  /** The tries to capture something, each with what came of it. */
  tries: Array<{
    at: number;
    fate: Fate;
    /** The session a record handed over was to go into. */
    session?: string | undefined;
  }>;
  edits: Array<{ at: number; path: string }>;
  /** The questions that got a free-form answer, one entry for each answer. */
  decisionPoints: number[];
  acts: StopHookAct[];
  /** The capture reminders handed over, oldest first. */
  asks: Array<{
    at: number;
    kind: NonNullable<ReturnType<typeof captureAskIn>>;
    /** It asked once more ({@link ONCE_MORE}). */
    again: boolean;
  }>;
  /** Where the newest turn starts. */
  turnStart: number;
};

function scanRollout(records: ReadonlyArray<CodexRolloutRecord>): RolloutScan {
  const scan: RolloutScan = {
    ranCommands: false,
    commandCount: 0,
    captured: false,
    reviewed: false,
    tries: [],
    edits: [],
    decisionPoints: [],
    acts: [],
    asks: [],
    turnStart: 0,
  };
  const answers = indexUserInputOutputs(records);
  // The calls that run commands, a script only when it names one.
  const runners = new Set<string>();
  // The newest first. A command ran in the newest that names it, since one that
  // takes long ends while a later script waits for it, or else in the newest.
  const scripts: Array<{ id: string; commands: ReadonlySet<string> }> = [];
  const scriptOf = (item: Record<string, unknown>): string | undefined => {
    if (runners.has(readString(item.id) ?? "")) return undefined;
    const command = commandOf(item)?.trim() ?? "";
    return (scripts.find(({ commands }) => commands.has(command)) ?? scripts[0])?.id;
  };

  for (const [at, record] of records.entries()) {
    const event = payloadOf(record, "event_msg");
    if (event !== undefined) {
      if (event.type === "task_started") scan.turnStart = at;
      const item = finishedItem(event);
      if (item?.type === FILE_CHANGE_ITEM) {
        for (const { path } of readFileChanges(item).read) {
          scan.edits.push({ at, path });
          scan.acts.push({ kind: "edit" });
        }
      } else if (item?.type === COMMAND_ITEM) {
        readCommand(scan, at, item, scriptOf(item));
      }
      continue;
    }

    const payload = payloadOf(record, "response_item");
    if (payload === undefined) continue;
    const callId = readString(payload.call_id);
    if (payload.type === "message") {
      if (payload.role === "developer") readNote(scan, at, textOf(payload));
    } else if (payload.type === "custom_tool_call" && payload.name === SCRIPT_TOOL_NAME) {
      if (callId === undefined) continue;
      const commands = scanScript(readString(payload.input)).commands.map(({ cmd }) => cmd.trim());
      scripts.unshift({ id: callId, commands: new Set(commands) });
      if (commands.length > 0) runners.add(callId);
    } else if (payload.type === "function_call") {
      if (payload.name === "exec_command" && callId !== undefined) runners.add(callId);
      if (payload.name === REQUEST_USER_INPUT_TOOL) {
        for (const answer of readUserInputCall(payload, answers)?.answers ?? []) {
          if (!answer.selection) scan.decisionPoints.push(at);
        }
      }
    } else if (String(payload.type).endsWith("_call_output")) {
      if (callId !== undefined && runners.has(callId)) scan.ranCommands = true;
    }
  }
  return scan;
}

function isCommandRecord(record: CodexRolloutRecord): boolean {
  return finishedItem(payloadOf(record, "event_msg"))?.type === COMMAND_ITEM;
}

function readCommand(
  scan: RolloutScan,
  at: number,
  item: Record<string, unknown>,
  script: string | undefined,
): void {
  const command = commandOf(item);
  if (command === undefined) return;
  scan.commandCount += 1;
  const printed = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
  // The line a refused command hands its record over in holds the record's own
  // text, which can read like what a command that recorded prints.
  const lines = printed.split("\n");
  const output = lines.filter((line) => !line.startsWith(HANDOFF_TAG)).join("\n");
  const handedOver = lines.filter(
    (line) => line.startsWith(HANDOFF_TAG) && CAPTURE_HANDED_OVER.test(line),
  );
  const succeeded =
    typeof item.exit_code === "number" ? item.exit_code === 0 : item.status === "completed";
  // What basou printed says it, and not the exit code: a line can record and then
  // fail at something else, `|| true` hides a refusal, and `--help` exits 0. The
  // code is all there is when the line printed nothing, being sent elsewhere.
  const did = (said: RegExp) => said.test(output) || (succeeded && printed.trim() === "");
  if (isCaptureCommand(command) && did(CAPTURE_OUTPUT)) scan.captured = true;
  // Read as the shell does, so that a title that names the command is no try.
  else if (CAPTURE_COMMANDS.some((name) => runsBasou(command, name))) {
    for (const line of handedOver) {
      scan.tries.push({ at, fate: "unsure", session: HANDED_OVER_SESSION.exec(line)?.[1] });
    }
    if (handedOver.length === 0 && !succeeded) scan.tries.push({ at, fate: "failed" });
  }
  if (isReviewRecordCommand(command) && did(REVIEW_OUTPUT)) scan.reviewed = true;
  if (succeeded && isShipAct(command)) {
    const alsoId = markableShipId(script);
    scan.acts.push({
      kind: "ship",
      id: markableShipId(item.id),
      ...(alsoId !== undefined ? { alsoId } : {}),
    });
  }
}

/** The commands that capture something, and the record of one in a line handed over. */
const CAPTURE_COMMANDS = ["note", "decision capture", "decision record"];
const CAPTURE_HANDED_OVER = /"command":"(?:note|decision capture)"/;
const HANDED_OVER_SESSION = /"session":"(ses_[0-9A-HJKMNP-TV-Z]{26})"\}$/;

/** Read what a hook handed the agent, which Codex records as a developer message. */
function readNote(scan: RolloutScan, at: number, text: string): void {
  const recorded = recordedByHook(text);
  if (recorded.has("capture")) scan.captured = true;
  if (recorded.has("review")) scan.reviewed = true;
  for (let lost = capturesLostIn(text); lost > 0; lost -= 1) scan.tries.push({ at, fate: "lost" });
  const kind = captureAskIn(text);
  if (kind !== undefined) scan.asks.push({ at, kind, again: text.includes(`${ONCE_MORE})`) });
}

/**
 * What the session did from record `from` on. The files are the larger of those
 * its patches name and those git first showed after the session next called a
 * tool: what was first seen before that is what others changed.
 */
function workSince(
  records: ReadonlyArray<CodexRolloutRecord>,
  scan: RolloutScan,
  observed: ReadonlyArray<FirstSeenFile>,
  from: number,
): { files: number; decisionPoints: number } {
  const seen = from === 0 ? observed.length : firstSeenSince(records, observed, from);
  return {
    files: Math.max(distinctFiles(scan.edits, from), seen),
    decisionPoints: scan.decisionPoints.filter((at) => at >= from).length,
  };
}

function firstSeenSince(
  records: ReadonlyArray<CodexRolloutRecord>,
  observed: ReadonlyArray<FirstSeenFile>,
  from: number,
): number {
  const called = records
    .slice(from)
    .find((record) => String(payloadOf(record, "response_item")?.type).endsWith("_call"));
  const calledAt = Date.parse(readString(called?.timestamp) ?? "");
  return observed.filter((file) => Date.parse(file.firstSeenAt) > calledAt).length;
}

function distinctFiles(edits: RolloutScan["edits"], from: number): number {
  return new Set(edits.filter((edit) => edit.at >= from).map((edit) => edit.path)).size;
}

/**
 * The ships a review reminder was given for, by the id of the command that
 * shipped. A mark that names commands speaks for those alone: the same script
 * may have shipped again since. One that names only a script's call, as the
 * reminder with the next message does, speaks for all the script shipped.
 */
function remindedShips(
  records: ReadonlyArray<CodexRolloutRecord>,
  acts: ReadonlyArray<StopHookAct>,
): Set<string> {
  const ships = acts.filter((act): act is ShipAct => act.kind === "ship");
  const reminded = new Set<string>();
  for (const marks of reviewReminderMarksByText(records)) {
    const named = ships.filter((ship) => ship.id !== undefined && marks.includes(ship.id));
    const spokenFor =
      named.length > 0
        ? named
        : ships.filter((ship) => ship.alsoId !== undefined && marks.includes(ship.alsoId));
    for (const ship of spokenFor) if (ship.id !== undefined) reminded.add(ship.id);
  }
  return reminded;
}

/**
 * `records` with what the payload says of `call`, where the rollout does not say
 * it yet: an answer is written only after the hook ran, and a command or a patch
 * is normally there.
 */
function withCall(
  records: ReadonlyArray<CodexRolloutRecord>,
  call: CodexToolCall,
): ReadonlyArray<CodexRolloutRecord> {
  const timestamp = records.at(-1)?.timestamp;
  const add = (type: string, payloads: Array<Record<string, unknown>>) => [
    ...records,
    ...payloads.map((payload) => ({ timestamp, type, payload })),
  ];
  if (call.name === REQUEST_USER_INPUT_TOOL) {
    const asked = records.some((record) => {
      const payload = payloadOf(record, "response_item");
      return payload?.type === "function_call" && payload.call_id === call.id;
    });
    const asText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
    return add("response_item", [
      ...(asked
        ? []
        : [
            {
              type: "function_call",
              name: call.name,
              call_id: call.id,
              arguments: asText(call.input),
            },
          ]),
      { type: "function_call_output", call_id: call.id, output: asText(call.response) },
    ]);
  }
  if (records.some((record) => finishedItem(payloadOf(record, "event_msg"))?.id === call.id)) {
    return records;
  }
  const text = readString(call.input.command) ?? "";
  const item =
    call.name === APPLY_PATCH_TOOL
      ? { type: FILE_CHANGE_ITEM, status: "completed", changes: patchedFiles(text) }
      : {
          type: COMMAND_ITEM,
          status: "completed",
          command: [text],
          aggregated_output: call.response,
        };
  return add("event_msg", [{ type: "item_completed", item: { id: call.id, ...item } }]);
}

/**
 * The files a patch names, in the shape a `FileChange` record lists them in.
 * Only how many there are is used: a relative path is made to read as absolute.
 */
function patchedFiles(patch: string): Record<string, { type: string }> {
  const files: Record<string, { type: string }> = {};
  for (const [, path] of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) {
    if (path !== undefined) files[path.startsWith("/") ? path : `/${path}`] = { type: "update" };
  }
  return files;
}

/** The item of an `item_completed` record of a command or a patch that came to an end. */
function finishedItem(
  event: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (event?.type !== "item_completed" || !isObject(event.item)) return undefined;
  const { type } = event.item;
  return type === COMMAND_ITEM || type === FILE_CHANGE_ITEM ? event.item : undefined;
}

/** The line a shell was given (`[shell, "-lc", line]`), or the words that were run. */
function commandOf(item: Record<string, unknown>): string | undefined {
  const { command } = item;
  if (typeof command === "string") return readString(command);
  if (!Array.isArray(command)) return undefined;
  const words = command.filter((word) => typeof word === "string");
  return readString(/^-l?c$/.test(words[1] ?? "") ? words[2] : words.join(" "));
}

/** The text of a `message`, its parts joined. */
function textOf(message: Record<string, unknown>): string {
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part) => (isObject(part) ? (readString(part.text) ?? "") : ""))
    .join("\n");
}

function payloadOf(
  record: CodexRolloutRecord | undefined,
  type: string,
): Record<string, unknown> | undefined {
  return record?.type === type && isObject(record.payload) ? record.payload : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
