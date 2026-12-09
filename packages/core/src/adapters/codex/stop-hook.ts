import {
  collectReviewReminderMarks,
  DEFAULT_STOP_HOOK_MIN_EDITS,
  decideStopHook,
  isCaptureCommand,
  isReviewRecordCommand,
  isShipAct,
  markableShipId,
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

/**
 * The Stop hook's verdict for a Codex session, read from its rollout.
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
 * A review reminder already given is found by its mark anywhere in the rollout.
 * Codex records the reason a Stop hook blocked with as a user message
 * (`<hook_prompt ...>`), which is what the agent was shown; the mark's id must
 * be the call id of a ship act in the rollout for it to count.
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
}): StopHookEvaluation {
  const minEdits = input.minEdits ?? DEFAULT_STOP_HOOK_MIN_EDITS;
  if (input.stopHookActive) {
    return {
      kind: "silent",
      reason: "stop_hook_active",
      review: { fires: false, reason: "stop_hook_active" },
      commandCount: 0,
      fileCount: 0,
      decisionPointCount: 0,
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
  const acts: Array<StopHookAct | { kind: "patch_call" }> = [];
  // A script's ship acts, held until its output is recorded (by call id).
  const scriptShips = new Map<string, StopHookAct[]>();

  const readCommand = (
    command: string,
    callId: unknown,
    onShip: (act: StopHookAct) => void,
  ): void => {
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
      if (readString(payload.type) !== "item_completed") continue;
      const item = isObject(payload.item) ? payload.item : undefined;
      if (item === undefined || readString(item.type) !== FILE_CHANGE_ITEM) continue;
      fileChangeRecords += 1;
      const files = readFileChanges(item).read.length;
      for (let i = 0; i < files; i += 1) acts.push({ kind: "edit" });
      continue;
    }

    if (type !== "response_item") continue;
    const payloadType = readString(payload.type);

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
      const ships: StopHookAct[] = [];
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
  for (const act of acts) {
    if (act.kind === "patch_call") {
      if (patchesStandForEdits) ordered.push({ kind: "edit" });
    } else {
      ordered.push(act);
    }
  }
  const rolloutEdits = ordered.reduce((n, act) => (act.kind === "edit" ? n + 1 : n), 0);
  const observedFiles = input.observedFileCount ?? 0;

  return decideStopHook(
    {
      commandCount,
      fileCount: Math.max(rolloutEdits, observedFiles),
      fileCountFromObservation: observedFiles > rolloutEdits,
      decisionPointCount,
      captured,
      reviewed,
      acts: ordered,
      remindedShipIds: () => collectReviewReminderMarks(input.records),
    },
    minEdits,
  );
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
