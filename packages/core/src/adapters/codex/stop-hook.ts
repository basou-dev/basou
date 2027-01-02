import type { FirstSeenFile } from "../../session/observation.js";
import {
  collectReviewReminderMarks,
  DEFAULT_STOP_HOOK_MIN_EDITS,
  decideStopHook,
  holdsCaptureReminder,
  isCaptureCommand,
  isReviewRecordCommand,
  isShipAct,
  markableShipId,
  REMINDER_TAG,
  type StopHookAct,
  type StopHookEvaluation,
} from "../claude-code/stop-hook.js";
import {
  indexUserInputOutputs,
  REQUEST_USER_INPUT_TOOL,
  readUserInputCall,
} from "./request-user-input.js";
import {
  APPLY_PATCH_TOOL,
  type CodexRolloutRecord,
  countName,
  FILE_CHANGE_ITEM,
  readExecCommand,
  readFileChanges,
  SCRIPT_TOOL_NAME,
  scanScript,
} from "./rollout-importer.js";
import { captureAskIn, capturesLostIn, recordedByHook } from "./tool-reminder.js";

/**
 * What a Codex session's reminder opens with. It reaches the agent with the
 * user's next message, so it says whose text it is and that the user's request
 * comes first: the desktop app shows only a turn's last message, and a reply
 * about the recording alone would hide the answer the user asked for.
 */
export const CODEX_REMINDER_LEAD = `${REMINDER_TAG} This note was added by basou's UserPromptSubmit hook ('basou hook install codex --stop'), not by the user. It is about the work done before the user's new message. The user's message comes first: do what it asks, and put the complete answer to it in your final reply. Do any recording this note asks for before that final reply, and never let the final reply be only about the recording. If the user's message rules out running commands or changing anything, follow the user and skip the recording.`;

/** {@link evaluateCodexStopHook}'s verdict. */
export type CodexStopHookEvaluation = StopHookEvaluation & {
  /**
   * Whether the newest turn added something a record could be about: a file
   * changed, a free-form answer, or work shipped. Where the part of the rollout
   * read does not hold the start of that turn, all of that part is taken for it.
   */
  addedThisTurn: boolean;
  /**
   * Whether basou's PostToolUse hook asked the agent in that turn to record the
   * work, which {@link captureAskIn} reads.
   */
  askedThisTurn: boolean;
};

/**
 * What a Codex session owes, read from its rollout.
 *
 * A Codex Stop hook reaches the agent only by blocking, which makes it write
 * one more message, and the desktop app then shows that message in place of the
 * answer the user asked for. So with `forNextMessage` the verdict is read twice
 * without holding a turn: when one ends, to show the user a notice, and when the
 * user sends the next message, to hand the agent the reminder with it. Without
 * it the verdict is for the blocking form (`basou hook stop --block`, which
 * basou 1.8 and 1.9 registered).
 *
 * The same rules as the Claude Code Stop hook ({@link decideStopHook}); only
 * the reading differs, and it is the import's reading
 * (`rollout-importer.ts`, `request-user-input.ts`), so a change in the
 * rollout's shape is followed in one place for both:
 *
 * - **Commands** are the shell lines the import derives `command_executed`
 *   from: an `exec_command` `function_call`, and each `tools.exec_command(...)`
 *   a scripted `exec` call makes. The capture, ship and review-record verbs are
 *   matched against them as against a Claude Code `Bash` command. A ship act's
 *   id is the call id of the call that ran it (every command of one script
 *   shares the script's). A script's ship acts are placed where the script's
 *   output is recorded, after the file changes its patches recorded: the order
 *   of the calls inside one script is not known (they can sit in branches and
 *   loops), so a ship a script makes is taken to follow every edit it made.
 * - **Edits** are the files a `completed` `FileChange` record lists, one per
 *   file, as the import derives `file_changed`. A rollout that calls
 *   `apply_patch` but holds no `FileChange` record at all (an older Codex, or
 *   Codex run from another tool) counts one edit per call instead: the files
 *   are not known, but that work was done is.
 * - **Free-form answers** to a `request_user_input` call — an answer matching
 *   no option the question offered — are the uncaptured decision points, as
 *   free-form `AskUserQuestion` answers are for Claude Code. A confirmed
 *   selection is a decision the import already records.
 *
 * Codex alone also counts the files observed through git (`observedFileCount`)
 * toward the capture reminder: a session that writes files through the shell
 * leaves only commands in its rollout, and the desktop app's model often edits
 * that way. The larger of the two counts is used, since the observation already
 * includes the files a patch changed. An observation is every file that changed
 * in the workspace's repositories since the session started, whoever changed
 * it, so when it is the count used the reminder says so instead of saying the
 * session edited them. The review reminder does not use it: it counts the
 * edits made before a ship, and an observation has no order.
 *
 * A review reminder already given is found by its mark anywhere in the rollout;
 * the mark's id must be the call id of a ship act in the rollout for it to
 * count. That covers the reminders the blocking form gave: Codex records those
 * as a user message (`<hook_prompt ...>`).
 *
 * A record basou's PostToolUse hook made for a command the sandbox refused is
 * read from the developer message that says so ({@link recordedByHook}): a
 * script may pass the command in a variable, which the reading above cannot see.
 *
 * With `forNextMessage`, a capture reminder already given is found by its mark
 * too, and is not given again for the same work. That mark names nothing the
 * rollout could confirm, so it counts only where Codex records what a hook
 * added: a developer message holding a reminder's opening tag. The same text in
 * a command's output, in a file the session read or in what the agent wrote is
 * not a reminder given. What the session did after the newest one decides
 * whether it is given again: the free-form answers to questions asked after it, and the
 * files changed after it, the larger of those its patches name and those an
 * observation first held after the session next called a tool: git shows what
 * others changed too, and a session that only wrote text changed nothing
 * itself. The files are told apart
 * by name, not by how many there are: a branch switched, or one file removed as
 * another is written, leaves the number as it was.
 */
export function evaluateCodexStopHook(input: {
  records: ReadonlyArray<CodexRolloutRecord>;
  /** The Stop payload's `stop_hook_active`; when true the hook stays silent. */
  stopHookActive: boolean;
  minEdits?: number;
  /**
   * Files git observed changed in the workspace's repositories since the
   * session started (0 when none), changes made by others included.
   */
  observedFileCount?: number;
  /**
   * Those files by name, with the time an observation first held each. Read
   * only with `forNextMessage`, to tell what changed since a reminder or in the
   * newest turn; without it nothing observed counts as changed since then.
   */
  observedFiles?: ReadonlyArray<FirstSeenFile>;
  /**
   * The verdict is for a reminder handed over with the user's next message, not
   * for a block at the end of the turn: its text leaves room for the user's
   * request, and a capture reminder is given once for the work it covers.
   */
  forNextMessage?: boolean;
}): CodexStopHookEvaluation {
  const minEdits = input.minEdits ?? DEFAULT_STOP_HOOK_MIN_EDITS;
  if (input.stopHookActive) {
    return {
      kind: "silent",
      reason: "stop_hook_active",
      review: { fires: false, reason: "stop_hook_active" },
      commandCount: 0,
      fileCount: 0,
      decisionPointCount: 0,
      addedThisTurn: true,
      askedThisTurn: false,
    };
  }

  const userInputOutputs = indexUserInputOutputs(input.records);
  let commandCount = 0;
  let captured = false;
  let reviewed = false;
  let decisionPointCount = 0;
  let fileChangeRecords = 0;
  // Edits a `FileChange` names, and `apply_patch` calls, each where it sits
  // among the ship acts. Which of the two stands for the edits is known only
  // at the end: the calls count only when no `FileChange` record exists.
  const acts: CodexAct[] = [];
  // A script's ship acts, held until its output is recorded (by call id).
  const scriptShips = new Map<string, ShipAct[]>();
  const forNextMessage = input.forNextMessage === true;
  // The newest capture reminder in the rollout, and where the newest turn starts.
  let reminder: RolloutPoint | undefined;
  let turnStart: RolloutPoint = { acts: 0, decisionPoints: 0 };
  let askedThisTurn = false;

  const readCommand = (command: string, callId: unknown, onShip: (act: ShipAct) => void): void => {
    commandCount += 1;
    if (isCaptureCommand(command)) captured = true;
    if (isShipAct(command)) onShip({ kind: "ship", id: markableShipId(callId) });
    if (isReviewRecordCommand(command)) reviewed = true;
  };

  for (const record of input.records) {
    const type = readString(record.type);
    const payload = isObject(record.payload) ? record.payload : undefined;
    if (payload === undefined) continue;

    if (type === "event_msg") {
      if (readString(payload.type) === "task_started") {
        // A script of an earlier turn with no output recorded was cut off: its
        // ships belong to that turn, not to every turn from then on. The Stop
        // hook's own text goes on taking them for the newest acts, as in 1.9.
        if (forNextMessage) {
          for (const ships of scriptShips.values()) acts.push(...ships);
          scriptShips.clear();
        }
        turnStart = { acts: acts.length, decisionPoints: decisionPointCount };
        askedThisTurn = false;
      }
      if (readString(payload.type) !== "item_completed") continue;
      const item = isObject(payload.item) ? payload.item : undefined;
      if (item === undefined || readString(item.type) !== FILE_CHANGE_ITEM) continue;
      fileChangeRecords += 1;
      for (const file of readFileChanges(item).read) acts.push({ kind: "edit", path: file.path });
      continue;
    }

    if (type !== "response_item") continue;
    const payloadType = readString(payload.type);

    if (payloadType === "message") {
      for (const text of developerTexts(payload)) {
        if (holdsCaptureReminder(text)) {
          reminder = { acts: acts.length, decisionPoints: decisionPointCount };
        }
        if (captureAskIn(text) === "asked") askedThisTurn = true;
        const recorded = recordedByHook(text);
        // One it could not make counts as the command that tried does above: what
        // asks for it again is the PostToolUse hook, which knows what came of it.
        if (recorded.has("capture") || capturesLostIn(text) > 0) captured = true;
        if (recorded.has("review")) reviewed = true;
      }
      continue;
    }
    if (isToolCall(payloadType)) {
      turnStart.firstCallAt ??= readString(record.timestamp);
      if (reminder !== undefined) reminder.firstCallAt ??= readString(record.timestamp);
    }

    if (payloadType === "custom_tool_call_output") {
      const callId = readString(payload.call_id);
      const ships = callId === undefined ? undefined : scriptShips.get(callId);
      if (callId !== undefined && ships !== undefined) {
        acts.push(...ships);
        scriptShips.delete(callId);
      }
      continue;
    }

    if (payloadType === "custom_tool_call") {
      const toolName = readString(payload.name);
      if (toolName === APPLY_PATCH_TOOL) {
        acts.push({ kind: "patch_call" });
        continue;
      }
      if (toolName !== SCRIPT_TOOL_NAME) continue;
      const scan = scanScript(readString(payload.input));
      for (let i = 0; i < countName(scan.toolNames, APPLY_PATCH_TOOL); i += 1) {
        acts.push({ kind: "patch_call" });
      }
      const ships: ShipAct[] = [];
      for (const command of scan.commands) {
        readCommand(command.cmd, payload.call_id, (act) => ships.push(act));
      }
      const callId = readString(payload.call_id);
      if (callId === undefined || scriptShips.has(callId)) acts.push(...ships);
      else if (ships.length > 0) scriptShips.set(callId, ships);
      continue;
    }

    if (payloadType !== "function_call") continue;
    const name = readString(payload.name);
    if (name === APPLY_PATCH_TOOL) {
      acts.push({ kind: "patch_call" });
    } else if (name === REQUEST_USER_INPUT_TOOL) {
      const call = readUserInputCall(payload, userInputOutputs);
      for (const answer of call?.answers ?? []) {
        if (!answer.selection) decisionPointCount += 1;
      }
    } else if (name === "exec_command") {
      const command = readExecCommand(payload.arguments);
      if (command !== undefined) {
        readCommand(command.cmd, payload.call_id, (act) => acts.push(act));
      }
    }
  }
  // A script whose output is not recorded (still running when the turn ended,
  // or cut off) made its ships after everything else the rollout holds.
  for (const ships of scriptShips.values()) acts.push(...ships);

  const patchesStandForEdits = fileChangeRecords === 0;
  const ordered: StopHookAct[] = [];
  let rolloutEdits = 0;
  for (const act of acts) {
    if (act.kind === "ship") ordered.push(act);
    else if (act.kind === "edit" || patchesStandForEdits) {
      ordered.push({ kind: "edit" });
      rolloutEdits += 1;
    }
  }
  const observedFiles = input.observedFileCount ?? 0;

  // The files changed from a point of the rollout on: the larger of those its
  // patches name (a call whose files are not known stands for one) and those an
  // observation first held after the first tool called from there on. What was
  // first seen before any call is what others changed.
  const patchedSince = (from: number): number => {
    const files = new Set<string>();
    let unnamed = 0;
    for (const act of acts.slice(from)) {
      if (act.kind === "edit") files.add(act.path);
      else if (act.kind === "patch_call" && patchesStandForEdits) unnamed += 1;
    }
    return files.size + unnamed;
  };
  const changedSince = (point: RolloutPoint): number => {
    const called = Date.parse(point.firstCallAt ?? "");
    const observed = (input.observedFiles ?? []).filter(
      (file) => Date.parse(file.firstSeenAt) > called,
    );
    return Math.max(patchedSince(point.acts), observed.length);
  };
  const patched = patchedSince(0);

  const evaluation = decideStopHook(
    {
      commandCount,
      fileCount: Math.max(rolloutEdits, observedFiles),
      fileCountFromObservation: observedFiles > (forNextMessage ? patched : rolloutEdits),
      decisionPointCount,
      captured,
      reviewed,
      acts: ordered,
      remindedShipIds: () => collectReviewReminderMarks(input.records),
      ...(forNextMessage
        ? {
            handover: {
              beside: "next_message" as const,
              files: Math.max(patched, observedFiles),
              ...(reminder !== undefined
                ? {
                    sinceLastReminder: {
                      files: changedSince(reminder),
                      decisionPoints: decisionPointCount - reminder.decisionPoints,
                    },
                  }
                : {}),
            },
          }
        : {}),
    },
    minEdits,
  );
  const addedThisTurn =
    changedSince(turnStart) > 0 ||
    decisionPointCount > turnStart.decisionPoints ||
    acts.slice(turnStart.acts).some((act) => act.kind === "ship");
  return { ...evaluation, addedThisTurn, askedThisTurn };
}

type ShipAct = Extract<StopHookAct, { kind: "ship" }>;

/** An act as a rollout holds it: an edit names its file, an `apply_patch` call does not. */
type CodexAct = ShipAct | { kind: "edit"; path: string } | { kind: "patch_call" };

/**
 * A point in the rollout: how many acts and free-form answers came before it,
 * and when the session first called a tool after it.
 */
type RolloutPoint = { acts: number; decisionPoints: number; firstCallAt?: string | undefined };

/** Whether a `response_item` payload of this type is a tool call. */
function isToolCall(payloadType: string | undefined): boolean {
  return payloadType?.endsWith("_call") === true;
}

/** The `event_msg` types that say a turn is over: its own end, or the next one's start. */
const TURN_BOUNDARIES = new Set(["task_started", "task_complete", "turn_aborted"]);

/**
 * When a tool of the session was last at work, or `undefined`: a call, its
 * output, or a `FileChange`. An observation older than that may lack what the
 * tool changed: a turn the user interrupts ends without the Stop hook, and one
 * the user writes into has not ended yet.
 *
 * A call with no output recorded was at work until its turn was over, or is
 * still, `now`.
 */
export function lastCodexToolActivityAt(
  records: ReadonlyArray<CodexRolloutRecord>,
  now: string,
): string | undefined {
  let last: string | undefined;
  const running = new Set<string>();
  for (const record of records) {
    if (!isObject(record.payload)) continue;
    const at = readString(record.timestamp);
    const type = readString(record.payload.type);
    if (readString(record.type) === "response_item") {
      const callId = readString(record.payload.call_id);
      if (isToolCall(type)) {
        if (callId !== undefined) running.add(callId);
        last = at ?? last;
      } else if (type?.endsWith("_call_output") === true) {
        if (callId !== undefined) running.delete(callId);
        last = at ?? last;
      }
    } else if (type !== undefined && TURN_BOUNDARIES.has(type)) {
      if (running.size > 0) last = at ?? last;
      running.clear();
    } else if (
      type === "item_completed" &&
      isObject(record.payload.item) &&
      readString(record.payload.item.type) === FILE_CHANGE_ITEM
    ) {
      last = at ?? last;
    }
  }
  return running.size > 0 ? now : last;
}

/** The texts of a message of the kind Codex records what a hook added as, or none. */
function developerTexts(payload: Record<string, unknown>): string[] {
  if (readString(payload.role) !== "developer" || !Array.isArray(payload.content)) return [];
  return payload.content.flatMap((item) => (isObject(item) ? (readString(item.text) ?? []) : []));
}

/**
 * The record types a Codex rollout is written in. A Claude Code transcript
 * uses none of them (its records are `user`, `assistant`, `system`, ...), so a
 * record of one of these types, carrying the rollout's `payload` envelope,
 * tells the two apart from the records alone, whatever the file is called and
 * wherever it sits.
 */
const ROLLOUT_RECORD_TYPES = new Set([
  "session_meta",
  "response_item",
  "event_msg",
  "turn_context",
]);

/** Whether `records` were read from a Codex rollout rather than a Claude Code transcript. */
export function isCodexRollout(records: ReadonlyArray<Record<string, unknown>>): boolean {
  return records.some((record) => {
    const type = readString(record.type);
    return type !== undefined && ROLLOUT_RECORD_TYPES.has(type) && isObject(record.payload);
  });
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
