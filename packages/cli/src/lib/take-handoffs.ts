import { homedir } from "node:os";
import { dirname, isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  assertBasouRootSafe,
  assertSessionStoreSafe,
  assertTaskStoreSafe,
  basouFilesOf,
  basouPaths,
  type Event,
  FailedToFinalizeError,
  type PrefixedId,
  type RecordedKind,
  readAllEvents,
  readTaskFile,
  renderNotRecorded,
  renderRecorded,
  runsBasou,
  runsBasouAlone,
  SessionExistsError,
  TaskWriteAfterEventError,
} from "@basou/core";
import { recordDecisions } from "../commands/decision.js";
import { recordNote } from "../commands/note.js";
import { recordReview } from "../commands/review.js";
import { recordNewTask, recordTaskStatus } from "../commands/task.js";
import { extractCauseLabel } from "./error-render.js";
import {
  type Handoff,
  RECORD_COMMANDS,
  type RecordCommand,
  readHandoffs,
  storeKey,
} from "./record-handoff.js";
import { claimsFolder, realpathOrNull } from "./registered-workspaces.js";

/** The workspace a handed-over record may go to, or why there is none. */
export type HandoffPlace =
  | { root: string }
  | { refused: "remote" | "unknown_folder" | "not_registered" | "not_claimed" };

const REFUSED: Record<Extract<HandoffPlace, { refused: string }>["refused"], string> = {
  remote: "the command ran on another machine",
  unknown_folder: "basou could not read which folder this session is in",
  not_registered:
    "this session's folder leads to no workspace registered in ~/.basou/portfolio.yaml ('basou portfolio add' registers one, which is the user's to do)",
  not_claimed:
    "this session's folder leads to a workspace that does not declare it (its manifest's import.source_roots names the folders it takes records from, and changing that is the user's to do)",
};

/** What a command handed over came to, for the agent and for the user. */
export type TakenHandoffs = {
  /** One text for each record, in the order the command made them. */
  texts: string[];
  /** What was recorded, which the session's own record does not say yet. */
  recorded: Set<RecordedKind>;
  /** Whether a record was lost, so that the user is told too. */
  lost: boolean;
};

/**
 * Whether a file a command line runs as basou may be the workspace's: one a
 * repository holds under that name is another program. Where the path cannot be
 * told (relative to a folder the line moved to, or filled in by the shell), it
 * may be.
 */
async function mayRunOwnBasou(command: string, root: string): Promise<boolean> {
  for (const file of basouFilesOf(command)) {
    const path = file.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, () => homedir());
    if (!isAbsolute(path) || /[$`*?[\]{}]/.test(path)) return true;
    const folder = await realpathOrNull(dirname(path));
    if (folder === null || (await claimsFolder(root, folder))) return true;
  }
  return false;
}

/**
 * Write the records a finished command handed over (`record-handoff.ts`), or say
 * why one was not written. `null` when it handed over none, which is nearly
 * every command: `place` is asked for only past that point.
 *
 * The record goes to the workspace of the SESSION, which `place` resolves, and
 * only when that is the one the command resolved: a line cannot choose where it
 * is written. Nor does one that some other program printed ask for anything: the
 * command has to be basou's, the one for that kind of record, and alone on its
 * line. Each goes through the command's own checks a second time.
 */
export async function takeHandoffs(input: {
  /** The finished command, and what it printed. */
  command: string;
  output: string;
  /** The id of the tool call that ran it. */
  call: string;
  place: () => Promise<HandoffPlace>;
  now: Date;
}): Promise<TakenHandoffs | null> {
  const { handoffs, cut, otherVersion } = readHandoffs(input.output, input.call);
  // Any output can hold the tag (a search through basou's own source does), so
  // a line that cannot be read counts only after a command that records.
  const records = RECORD_COMMANDS.find((name) => runsBasou(input.command, name));
  const [cutLines, otherLines] = records !== undefined ? [cut, otherVersion] : [0, 0];
  if (handoffs.length + cutLines + otherLines === 0) return null;

  const taken: TakenHandoffs = { texts: [], recorded: new Set(), lost: false };
  const lose = (command: RecordCommand, why: string, then: string): void => {
    taken.texts.push(renderNotRecorded(RECORDS[command].kind, why, then));
    taken.lost = true;
  };
  const alone = runsBasouAlone(input.command, RECORD_COMMANDS);
  const place = handoffs.length > 0 ? await input.place() : null;
  const ownBasou =
    place !== null && "root" in place && (await mayRunOwnBasou(input.command, place.root));
  const patience = { left: TASK_LOCK_TRIES };
  for (const handoff of handoffs) {
    const { name, kind } = RECORDS[handoff.command];
    if (!runsBasou(input.command, handoff.command)) {
      lose(
        handoff.command,
        `${name}: the command that printed it is not 'basou ${handoff.command}', and basou's hook writes for that alone`,
        `If you meant to record it, run 'basou ${handoff.command}' by itself, not from a script. Otherwise leave it.`,
      );
      continue;
    }
    if (!alone) {
      lose(
        handoff.command,
        `${name}: the command line runs something besides basou's recording commands, and what that prints is not for basou's hook to record`,
        `Run only 'basou ${handoff.command}' once more, on a line of its own, and nothing that is already recorded. If that is not recorded either, leave it. ${SAY_SO}`,
      );
      continue;
    }
    if (place === null || "refused" in place) {
      lose(handoff.command, `${name}: ${REFUSED[place?.refused ?? "unknown_folder"]}`, LEAVE_IT);
      continue;
    }
    if (handoff.store !== storeKey(place.root)) {
      lose(
        handoff.command,
        `${name}: the command was run for another workspace than this session's, and basou's hook writes only to this session's`,
        LEAVE_IT,
      );
      continue;
    }
    if (ownBasou) {
      lose(
        handoff.command,
        `${name}: the command line runs a basou that lies in this session's workspace, or at a path basou's hook cannot place, and what that prints is not for it to record`,
        `Run only 'basou ${handoff.command}' once more, by its name without a path, and nothing that is already recorded. If that is not recorded either, leave it. ${SAY_SO}`,
      );
      continue;
    }
    const outcome = await write(handoff, place.root, input.now, patience);
    if (outcome.kind === "recorded") {
      taken.texts.push(renderRecorded(kind, outcome.what, handoff.session));
      taken.recorded.add(kind);
    } else if (outcome.kind === "failed") {
      lose(handoff.command, `${name}: ${outcome.why}`, LEAVE_IT);
    } else if (outcome.kind === "unknown") {
      taken.texts.push(
        `[basou] Not certain: ${name} may or may not be recorded, because ${outcome.why}. In this turn, do not run it again. ${SAY_SO}`,
      );
    }
  }
  for (let i = 0; i < cutLines; i += 1) {
    lose(
      records ?? "note",
      "a record did not reach basou's hook whole, because Codex cuts long output",
      `Run only the command it came from once more, by itself, with a shorter text or with fewer records at a time, and nothing that is already recorded. If that is not recorded either, leave it. ${SAY_SO}`,
    );
  }
  for (let i = 0; i < otherLines; i += 1) {
    lose(
      records ?? "note",
      "the record came from another version of basou than the hook's, which it cannot read",
      `${LEAVE_IT} The user can bring the two together by running 'basou hook install codex --stop --while-working' with the basou the commands use.`,
    );
  }
  return taken;
}

const SAY_SO = "Say so in your final reply, unless that reply has to keep a fixed format.";
// For this turn only: what refuses it now may allow it later, and the reminder
// of a later turn asks for it again.
const LEAVE_IT = `In this turn, do not run it again and do not ask for wider access. ${SAY_SO}`;

/** What each command records: what it is called, counts as, and is told by. */
const RECORDS: Record<RecordCommand, { name: string; kind: RecordedKind; event: Event["type"] }> = {
  note: { name: "the note", kind: "capture", event: "note_added" },
  "decision capture": { name: "the decisions", kind: "capture", event: "decision_recorded" },
  "review record": { name: "the review", kind: "review", event: "review_recorded" },
  "task new": { name: "the task", kind: "task", event: "task_created" },
  "task status": { name: "the task's status", kind: "task", event: "task_status_changed" },
};

type Written =
  | { kind: "recorded"; what: string }
  /** Another run of this hook is writing the same record and will say so. */
  | { kind: "elsewhere" }
  /** What came of the record cannot be told. */
  | { kind: "unknown"; why: string }
  | { kind: "failed"; why: string };

async function write(
  handoff: Handoff,
  root: string,
  now: Date,
  patience: { left: number },
): Promise<Written> {
  const input = {
    repositoryRoot: root,
    request: handoff,
    occurredAt: now.toISOString(),
    sessionId: handoff.session,
  };
  try {
    // Before anything is read as well: {@link madeOf} looks in the store for what
    // an earlier run made, and a folder that is a link leads out of it.
    const paths = basouPaths(root);
    await assertBasouRootSafe(paths.root);
    await assertSessionStoreSafe(paths);
    if (RECORDS[handoff.command].kind === "task") await assertTaskStoreSafe(paths);
  } catch {
    return {
      kind: "failed",
      why: "the workspace's .basou, or a folder in it, is not one basou writes to",
    };
  }
  try {
    if (handoff.command === "note") {
      return { kind: "recorded", what: `note ${(await recordNote(input)).eventId}` };
    }
    if (handoff.command === "decision capture") {
      const { items } = await recordDecisions(input);
      return { kind: "recorded", what: items.map((item) => item.decisionId).join(", ") };
    }
    if (handoff.command === "task new") {
      return { kind: "recorded", what: (await recordNewTask(input)).taskId };
    }
    if (handoff.command === "task status") {
      const changed = await onceUnlocked(patience, () => recordTaskStatus(input));
      const change = `${changed.previousStatus} -> ${changed.newStatus}`;
      return { kind: "recorded", what: `${changed.taskId} (${change})` };
    }
    return { kind: "recorded", what: `review ${(await recordReview(input)).eventId}` };
  } catch (error: unknown) {
    return failed(error, handoff, root);
  }
}

async function failed(error: unknown, handoff: Handoff, root: string): Promise<Written> {
  const held = isLockHeld(error);
  // The lock of a session is its id, so only a second run on this line holds it.
  if (held && handoff.command !== "task status") return { kind: "elsewhere" };
  // By an earlier run on this line, or by this one before something after the
  // record failed, such as closing its session.
  const made = await madeOf(handoff, root);
  if (made !== null) return made;
  // What holds the lock of a task can be a second run on this line too.
  if (held) return { kind: "unknown", why: "another command was still changing the task" };
  if (
    error instanceof SessionExistsError ||
    error instanceof FailedToFinalizeError ||
    error instanceof TaskWriteAfterEventError
  ) {
    return { kind: "unknown", why: `${handoff.session} was begun for it and is not finished` };
  }
  if (!(error instanceof Error)) return { kind: "failed", why: "the store refused it" };
  const code = extractCauseLabel(error);
  if (code !== undefined && /^E[A-Z]+$/.test(code)) {
    return { kind: "failed", why: `the store could not be written (${code})` };
  }
  // The message of a check can quote the record, which is no text for a hook to
  // hand back; the command printed the same one if it was there to print. The
  // one below names two statuses, and the task may have got its own only now.
  const status = /^Invalid task status transition: (\w+ -> \w+)$/.exec(error.message);
  return {
    kind: "failed",
    why:
      status !== null
        ? `a task's status cannot go from ${status[1]?.replace(" -> ", " to ")}`
        : "it does not pass the checks the command makes",
  };
}

/**
 * How long a hook waits for the locks of tasks, for all it was handed together:
 * this many times 100 ms. Codex ends it after 10 seconds.
 */
const TASK_LOCK_TRIES = 15;

/** Any command that changes a task holds its lock, for a moment: wait for it. */
async function onceUnlocked<T>(patience: { left: number }, run: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await run();
    } catch (error: unknown) {
      if (patience.left === 0 || !isLockHeld(error)) throw error;
      patience.left -= 1;
      await sleep(100);
    }
  }
}

function isLockHeld(error: unknown): boolean {
  return error instanceof Error && error.message === "Lock is held by another process";
}

/** What the session made for `handoff` came to, or `null` when it recorded nothing. */
async function madeOf(handoff: Handoff, root: string): Promise<Written | null> {
  const { name, event: type } = RECORDS[handoff.command];
  const paths = basouPaths(root);
  const events = await readAllEvents(paths, handoff.session).catch(() => []);
  const event = events.find((each) => each.type === type);
  if (event === undefined) return null;
  if (event.type !== "task_created" && event.type !== "task_status_changed") {
    return { kind: "recorded", what: name };
  }
  // A task is a file of its own, written after the event. Its links can be put
  // right without its status ('basou task refresh-linkage'), and the file can
  // have been archived since.
  const task = await readTaskFile(paths, event.task_id as PrefixedId<"task">).then(
    (document) => document.task.task,
    () => undefined,
  );
  const settled =
    task?.linked_sessions.includes(handoff.session) === true &&
    (event.type === "task_created" || task.status === event.to);
  return settled
    ? { kind: "recorded", what: event.task_id }
    : {
        kind: "unknown",
        why: `${handoff.session} holds the change, and the task does not show it`,
      };
}
