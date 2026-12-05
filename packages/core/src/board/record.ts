import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { monotonicFactory } from "ulid";
import { z } from "zod";
import { findErrorCode } from "../lib/error-codes.js";
import {
  BOARD_ID_PATTERN,
  BOARD_STAGE_IDS,
  type BoardDeclaration,
  type BoardDeclarationSnapshot,
  boardDeclarationSnapshot,
  formatIssue,
  formatPath,
  isCalendarDate,
} from "./declaration.js";
import { todayIn } from "./effort.js";
import type { BoardMeasurement } from "./measure.js";
import { observedValueProblems } from "./observed-shape.js";
import { HIDDEN_CHAR } from "./shown-text.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The version of a record's shape, the shape of the measurement it holds
 * included. Raised whenever that shape changes: 2 added the observations the
 * declaration names (`declaration.observe`) and what each stage is judged by
 * (`look` and `notes` of `declaration.stages`); 3 may hold a declaration of
 * board_version 3, which may observe an HTTP response (`http`) or a check run
 * (`github_check`), say what to mind when making an observation (`notes`),
 * measure the name of a file (`file_name`), the paths of files
 * (`file_paths`), whose value in the measurement is a list of strings, or a
 * total of other measures and integers (`total`), draw a measure in more
 * than one lane, name a measure or an observation with '.' and register a
 * component with the files that mark it (`marker`), found then with the
 * kind `marker` in the measurement; and in 3 a measure's `lane`, in the
 * measurement and in the declaration, is always a list of lane ids, where 1
 * and 2 hold one id, and each repo of the measurement names the branch it is
 * compared with (`base`), counts what is behind it as `behind`, where 1 and 2
 * have `behind_main`, and what is ahead of it (`ahead`), and says when it was
 * last fetched (`fetched_at`). A record of version 3 may gain fields without
 * the version moving: from basou 1.2.0 it may hold a declaration of
 * board_version 4, an `http` value's `json_count` and `json_capture`, and a
 * `part` cell's `unconfirmed`; from basou 1.6.0, the `course` its input gave.
 * Every record is written in the newest version, whatever the version of the
 * board it records, and every version is read.
 */
export const BOARD_RECORD_VERSION = 3;

/** The record versions this basou reads. A version is added here, never removed. */
export const BOARD_RECORD_VERSIONS = [1, 2, 3] as const;

/** The states a cell of the board can be in. */
export const BOARD_CELL_STATES = [
  "done",
  "part",
  "blocked",
  "shelved",
  "none",
  "unverified",
] as const;

/** The triggers an axis review can name: (d) is the operator's word. */
export const BOARD_AXIS_REVIEW_TRIGGERS = ["a", "b", "c", "d", "e"] as const;

/**
 * The states a milestone of the course can be in, from basou 1.6.0: closed
 * (the operator closed it as reached), dropped (it stopped being current or
 * next without being reached: given up, replaced, split, or put back), the
 * current one, and one to come next. basou holds no order of moves among
 * them. A later release may add one.
 */
export const BOARD_COURSE_STATES = ["closed", "dropped", "current", "next"] as const;

/**
 * How a condition of a milestone is judged, from basou 1.6.0: met, not met,
 * or not confirmable from where the board is judged. A later release may add
 * one.
 */
export const BOARD_COURSE_CONDITION_STATES = ["met", "not_met", "unverified"] as const;

// The states of a milestone that has ended, each of which gives the day it
// ended and what came of it; no other state takes either.
const ENDED_COURSE_STATES = new Set(["closed", "dropped"]);

// The states a cell must give a reason for.
const NEEDS_REASON = new Set(["blocked", "shelved", "unverified"]);

// The state whose cell may say what of the stage's condition could not be
// confirmed, and who or what could confirm it.
const TAKES_UNCONFIRMED = "part";

const nonEmptyText = z
  .string()
  .refine((s) => s.trim().length > 0, { error: "must be a non-empty string" });

// A date, or a date and a time of day with its offset.
const OBSERVED_AT =
  /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2})))?$/;

function isObservedAt(text: string): boolean {
  const m = OBSERVED_AT.exec(text);
  if (m === null || !isCalendarDate(m[1] as string)) return false;
  const [hour, minute, second, offsetHour, offsetMinute] = m
    .slice(2)
    .map((part) => (part === undefined ? 0 : Number(part)));
  return (
    (hour ?? 0) <= 23 &&
    (minute ?? 0) <= 59 &&
    (second ?? 0) <= 59 &&
    (offsetHour ?? 0) <= 23 &&
    (offsetMinute ?? 0) <= 59
  );
}

// How deep the value of an observation may nest. JSON.parse reads deeper
// ones, but whatever walks them, a check here or a reader later, could run
// out of stack.
const MAX_VALUE_DEPTH = 100;

// The value of an observation, kept as JSON.parse read it (a number to double
// precision). It is walked without recursion, and refused where it is not a
// JSON value: a number too large to be held reads as Infinity, and a key
// named __proto__ would not survive as a key.
const observedValue = z.unknown().superRefine((value, ctx) => {
  if (value === undefined) {
    ctx.addIssue({
      code: "custom",
      message: "must be given (null, with an error, when nothing was observed)",
    });
    return;
  }
  const stack: { value: unknown; path: (string | number)[] }[] = [{ value, path: [] }];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const { value: v, path } = next;
    if (path.at(-1) === "__proto__") {
      ctx.addIssue({ code: "custom", message: "is not a name it can have", path });
    } else if (typeof v === "number") {
      if (!Number.isFinite(v)) {
        ctx.addIssue({ code: "custom", message: "is a number too large to be held", path });
      }
    } else if (Array.isArray(v) || isRecord(v)) {
      if (path.length >= MAX_VALUE_DEPTH) {
        ctx.addIssue({ code: "custom", message: `nests more than ${MAX_VALUE_DEPTH} deep`, path });
        continue;
      }
      const children: [string | number, unknown][] = Array.isArray(v)
        ? v.map((child, i) => [i, child])
        : Object.entries(v);
      // Reversed, so that what is wrong is reported in the order it is written.
      for (const [key, child] of children.reverse())
        stack.push({ value: child, path: [...path, key] });
    } else if (typeof v !== "string" && typeof v !== "boolean" && v !== null) {
      ctx.addIssue({ code: "custom", message: "is not a JSON value", path });
    }
  }
});

const observedSchema = z
  .strictObject({
    value: observedValue,
    observed_at: z.string().refine(isObservedAt, {
      error: "must be a calendar date (YYYY-MM-DD), or one with a time of day and its offset",
    }),
    source: nonEmptyText,
    error: nonEmptyText.optional(),
  })
  .refine((o) => o.value !== null || o.error !== undefined, {
    error: "a value of null needs an error saying why it was not observed",
    path: ["error"],
  });

const cellsSchema = z.array(
  z.strictObject({
    lane: z.string(),
    stage: z.string(),
    state: z.enum(BOARD_CELL_STATES, {
      error: `must be one of ${BOARD_CELL_STATES.join(", ")}`,
    }),
    reason: nonEmptyText.optional(),
    unconfirmed: nonEmptyText.optional(),
  }),
);

const proseLanesSchema = z.record(z.string(), z.string()).default({});

// Whether a text holds a C0 control (a line break and a tab among them), DEL
// or a C1 control.
function hasControlCharacter(s: string): boolean {
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

// Why a stream's name would not do, or undefined. Milestones are of one
// stream when their names are the same string, which basou does not
// normalize, so it refuses what would make two names that look alike differ
// unseen: white space at an end or twice in a row, a character that does not
// show, and a form other than NFC. A difference that shows is let through.
function streamProblem(s: string): string | undefined {
  if (s.trim().length === 0) return "must be a non-empty string";
  if (s !== s.trim()) return "must not start or end with white space";
  if (/\s\s/u.test(s)) return "must not hold white space twice in a row";
  if (hasControlCharacter(s) || HIDDEN_CHAR.test(s)) {
    return "must not contain a control character or a character that does not show";
  }
  if (s !== s.normalize("NFC")) return "must be in Unicode normalization form C (NFC)";
  return undefined;
}

const streamText = z.string().superRefine((s, ctx) => {
  const problem = streamProblem(s);
  if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem });
});

const courseConditionSchema = z.strictObject({
  text: nonEmptyText,
  state: z.enum(BOARD_COURSE_CONDITION_STATES, {
    error: `must be one of ${BOARD_COURSE_CONDITION_STATES.join(", ")}`,
  }),
  note: nonEmptyText.optional(),
});

// The milestones the operator decided, as they stand on the day of the
// record, in the order they are written: basou checks no order among them.
const courseSchema = z
  .array(
    z.strictObject({
      id: z.string().regex(BOARD_ID_PATTERN, {
        error: "must start with a lowercase letter and use only a-z, 0-9, '_' and '-'",
      }),
      name: nonEmptyText,
      state: z.enum(BOARD_COURSE_STATES, {
        error: `must be one of ${BOARD_COURSE_STATES.join(", ")}`,
      }),
      stream: streamText.optional(),
      why: nonEmptyText.optional(),
      done_when: z
        .array(courseConditionSchema)
        .min(1, {
          error: "must hold at least one condition: leave done_when out when there is none",
        })
        .optional(),
      closed_on: z
        .string()
        .refine(isCalendarDate, { error: "must be a calendar date written as YYYY-MM-DD" })
        .optional(),
      result: nonEmptyText.optional(),
      source: nonEmptyText,
    }),
  )
  .min(1, { error: "must hold at least one milestone: leave course out when there is none" });

const triggersSchema = z
  .array(
    z.enum(BOARD_AXIS_REVIEW_TRIGGERS, {
      error: `must be one of ${BOARD_AXIS_REVIEW_TRIGGERS.join(", ")}`,
    }),
  )
  .min(1, { error: "must name at least one trigger" });

/**
 * The shape of the record's input, which a test also walks to pin the keys and
 * values it takes. Not exported from the package.
 */
export const recordInputSchema = z.strictObject({
  measure_digest: z.string().regex(/^sha256:[0-9a-f]{64}$/, {
    error: "must be the digest of a measurement (sha256: and 64 hex digits)",
  }),
  observed: z.record(z.string(), observedSchema).default({}),
  cells: cellsSchema,
  prose: z.strictObject({
    summary: z.string(),
    lanes: proseLanesSchema,
    operator_turns: z.array(z.strictObject({ text: z.string(), source: z.string() })).default([]),
    footnotes: z.array(z.string()).default([]),
  }),
  course: courseSchema.optional(),
  judged_by: z.strictObject({
    model: nonEmptyText,
    self_reported: z.literal(true, {
      error: "must be true: basou cannot tell which model judged",
    }),
  }),
  axis_review: z
    .strictObject({ triggers: triggersSchema, summary: nonEmptyText })
    .nullable()
    .default(null),
});

/** What the skill (the model) hands `basou board record`, checked. */
export type BoardRecordInput = z.output<typeof recordInputSchema>;

export type BoardRecordInputResult =
  | { ok: true; input: BoardRecordInput }
  | { ok: false; errors: string[] };

/**
 * Check what is to be recorded against its shape and the declaration, and
 * report every problem at once, each starting with where it is: each part
 * whose shape is right is held against the declaration even when another
 * part's shape is wrong. An unknown key is refused at every level but the
 * keys of `observed` and of `prose.lanes`: the latter are limited to the
 * declaration's lane ids, and the former, when the declaration names what to
 * observe, are exactly those names, and each value that is not null is held
 * against the shape its kind gives it (a `manual` one is the operator's
 * answer, and is not). Every lane has a cell at every stage, once. A
 * milestone of the course is given once by its id, a closed or dropped one
 * with the day it ended (not after the day of `now`, when given, in the
 * board's time zone, when one can be named) and what came of it, and no
 * other with either; a condition judged unverified says who or what could
 * confirm it.
 * The value is what JSON.parse read, so a key given twice has kept its last.
 */
export function parseRecordInput(
  value: unknown,
  declaration: BoardDeclaration,
  options: { now?: Date } = {},
): BoardRecordInputResult {
  const errors: string[] = [];
  // A key named __proto__ does not survive the shape check as a key, so it
  // is looked for in the input as given.
  for (const at of [["observed"], ["prose", "lanes"]]) {
    const held = at.reduce<unknown>((v, k) => (isRecord(v) ? v[k] : undefined), value);
    if (isRecord(held) && Object.hasOwn(held, "__proto__")) {
      errors.push(`${formatPath([...at, "__proto__"])}: is not a name it can have`);
    }
  }
  const parsed = recordInputSchema.safeParse(value);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) errors.push(formatIssue(issue));
  }

  const given = isRecord(value) ? value : {};
  const lanes = declaration.lanes.map((lane) => lane.id);
  const laneSet = new Set(lanes);
  const stages: readonly string[] = BOARD_STAGE_IDS;

  if (isRecord(given.observed)) {
    for (const key of Object.keys(given.observed)) {
      if (key.trim() === "") {
        errors.push(`${formatPath(["observed", key])}: is not a name it can have`);
      }
    }
  }
  // A board that declares what to observe is recorded with exactly those
  // observations: one that was not made is given as null with its error, so
  // a closed exit is never dropped from the board unsaid, and a name the
  // declaration does not hold (a typo) would never meet the value the
  // previous record has under the right one.
  const observed = given.observed === undefined ? {} : given.observed;
  if (declaration.observe.length > 0 && isRecord(value) && isRecord(observed)) {
    const declared = new Set(declaration.observe.map((o) => o.key));
    for (const key of declared) {
      if (!Object.hasOwn(observed, key)) {
        errors.push(
          `${formatPath(["observed", key])}: the board declares it, so it must be given (null, with an error, when it was not observed)`,
        );
      }
    }
    for (const key of Object.keys(observed)) {
      if (!declared.has(key) && key.trim() !== "" && key !== "__proto__") {
        errors.push(`${formatPath(["observed", key])}: is not an observation the board declares`);
      }
    }
    // A value of the wrong shape, a number given as a string or a line break
    // copied with a version, would read as a change from the previous
    // record's value: each is refused here, as the guide asks for it. Only a
    // JSON value is held against its kind: one that is not is refused above,
    // and one nested too deep is never walked again.
    for (const o of declaration.observe) {
      const entry = Object.hasOwn(observed, o.key) ? observed[o.key] : undefined;
      if (!isRecord(entry) || entry.value === null || entry.value === undefined) continue;
      if (!observedValue.safeParse(entry.value).success) continue;
      for (const problem of observedValueProblems(o, entry.value)) {
        errors.push(
          `${formatPath(["observed", o.key, "value", ...problem.path])}: ${problem.message}`,
        );
      }
    }
  }
  const cells = cellsSchema.safeParse(given.cells);
  if (cells.success) {
    const seen = new Set<string>();
    cells.data.forEach((cell, i) => {
      const at = formatPath(["cells", i]);
      if (!laneSet.has(cell.lane))
        errors.push(`${at}.lane: '${cell.lane}' is not a lane of the board`);
      if (!stages.includes(cell.stage)) {
        errors.push(`${at}.stage: '${cell.stage}' is not a stage (${stages.join(", ")})`);
      }
      const key = `${cell.lane}\0${cell.stage}`;
      if (seen.has(key)) {
        errors.push(`${at}: lane '${cell.lane}' at stage '${cell.stage}' is given more than once`);
      }
      seen.add(key);
      if (NEEDS_REASON.has(cell.state) && cell.reason === undefined) {
        errors.push(`${at}.reason: a cell that is ${cell.state} needs a reason`);
      }
      if (cell.unconfirmed !== undefined && cell.state !== TAKES_UNCONFIRMED) {
        errors.push(`${at}.unconfirmed: only a ${TAKES_UNCONFIRMED} cell takes one`);
      }
    });
    for (const lane of lanes) {
      const missing = stages.filter((stage) => !seen.has(`${lane}\0${stage}`));
      if (missing.length > 0) {
        errors.push(
          `cells: lane '${lane}' has no cell at stage ${missing.map((s) => `'${s}'`).join(", ")}`,
        );
      }
    }
  }
  const proseLanes = proseLanesSchema.safeParse(isRecord(given.prose) ? given.prose.lanes : {});
  if (proseLanes.success) {
    for (const key of Object.keys(proseLanes.data)) {
      if (!laneSet.has(key))
        errors.push(`${formatPath(["prose", "lanes", key])}: is not a lane of the board`);
    }
  }
  const course = given.course === undefined ? undefined : courseSchema.safeParse(given.course);
  // The day of the record, as the measurement counts days: in the board's
  // time zone. Where none can be named there is no such day, and a day a
  // milestone ended on is not held against it.
  const today =
    options.now === undefined ? undefined : todayIn(declaration.effort.time_zone, options.now);
  if (course?.success === true) {
    const ids = new Set<string>();
    course.data.forEach((milestone, i) => {
      const at = formatPath(["course", i]);
      if (ids.has(milestone.id)) errors.push(`${at}.id: '${milestone.id}' is given more than once`);
      ids.add(milestone.id);
      const ended = ENDED_COURSE_STATES.has(milestone.state);
      for (const key of ["closed_on", "result"] as const) {
        if (ended && milestone[key] === undefined) {
          errors.push(`${at}.${key}: a milestone that is ${milestone.state} needs one`);
        } else if (!ended && milestone[key] !== undefined) {
          errors.push(`${at}.${key}: only a closed or dropped milestone takes one`);
        }
      }
      if (milestone.closed_on !== undefined && today !== undefined && milestone.closed_on > today) {
        errors.push(
          `${at}.closed_on: ${milestone.closed_on} is after the day of the record (${today}) in the board's time zone`,
        );
      }
      milestone.done_when?.forEach((condition, j) => {
        if (condition.state === "unverified" && condition.note === undefined) {
          errors.push(
            `${at}.done_when[${j}].note: a condition that is unverified needs a note saying who or what could confirm it`,
          );
        }
      });
    });
  }
  const triggers = triggersSchema.safeParse(
    isRecord(given.axis_review) ? given.axis_review.triggers : undefined,
  );
  if (triggers.success && new Set(triggers.data).size !== triggers.data.length) {
    errors.push("axis_review.triggers: names a trigger more than once");
  }
  if (!parsed.success || errors.length > 0) return { ok: false, errors };
  return { ok: true, input: parsed.data };
}

/** A stage left behind: not started, blocked or shelved before a later one done or begun. */
export type BoardOrderAnomaly = {
  lane: string;
  stage: string;
  state: string;
  /** The first later stage of the lane that is done or begun. */
  before: string;
};

/**
 * The cells out of order: in a lane, a stage that is `none`, `blocked` or
 * `shelved` before a stage that is `done` or `part` (`unverified` does not
 * count either way). Recorded, not refused: refusing would press a judge to
 * bend a cell to get a record through.
 */
export function orderAnomalies(
  input: BoardRecordInput,
  declaration: BoardDeclaration,
): BoardOrderAnomaly[] {
  const out: BoardOrderAnomaly[] = [];
  for (const lane of declaration.lanes) {
    const states = BOARD_STAGE_IDS.map(
      (stage) => input.cells.find((c) => c.lane === lane.id && c.stage === stage)?.state,
    );
    BOARD_STAGE_IDS.forEach((stage, i) => {
      const state = states[i];
      if (state !== "none" && state !== "blocked" && state !== "shelved") return;
      const later = BOARD_STAGE_IDS.findIndex(
        (_s, j) => j > i && (states[j] === "done" || states[j] === "part"),
      );
      if (later !== -1) {
        out.push({ lane: lane.id, stage, state, before: BOARD_STAGE_IDS[later] as string });
      }
    });
  }
  return out;
}

/** What `basou board record` writes: one file a record. */
export type BoardRecord = {
  record_version: number;
  recorded_at: string;
  recorded_with: { basou: string; build: string | null };
  /**
   * The declaration the board was measured and judged by, as parsed (its
   * defaults filled in). The measurement's digest covers it.
   */
  declaration: BoardDeclarationSnapshot;
  /**
   * What basou measured as it recorded, the digest the judge saw included,
   * but not its diff, which the previous record derives. What the digest
   * leaves out (freshness, the axis, the clock) is as it was measured again,
   * not necessarily as the judge saw it.
   */
  measure: Omit<BoardMeasurement, "diff">;
  observed: BoardRecordInput["observed"];
  cells: BoardRecordInput["cells"];
  prose: BoardRecordInput["prose"];
  /**
   * The milestones the operator decided, as the input gave them: held only
   * when it gave them, from basou 1.6.0.
   */
  course?: NonNullable<BoardRecordInput["course"]>;
  judged_by: BoardRecordInput["judged_by"];
  axis_review: BoardRecordInput["axis_review"];
  order_anomalies: BoardOrderAnomaly[];
};

export function buildRecord(input: {
  declaration: BoardDeclaration;
  measurement: BoardMeasurement;
  recordInput: BoardRecordInput;
  recordedAt: Date;
  recordedWith: { basou: string; build: string | null };
}): BoardRecord {
  const { declaration: d, recordInput: r } = input;
  const { diff: _diff, ...measure } = input.measurement;
  return {
    record_version: BOARD_RECORD_VERSION,
    recorded_at: input.recordedAt.toISOString(),
    recorded_with: input.recordedWith,
    declaration: boardDeclarationSnapshot(d),
    measure,
    observed: r.observed,
    cells: r.cells,
    prose: r.prose,
    ...(r.course === undefined ? {} : { course: r.course }),
    judged_by: r.judged_by,
    axis_review: r.axis_review,
    order_anomalies: orderAnomalies(r, d),
  };
}

// Record names come from a factory of their own: monotonic, so records with
// the same recorded_at sort in the order they are written, and apart from
// basou's other ids, whose later times would otherwise carry over to a
// record's name.
const recordName = monotonicFactory();

/**
 * Write a record to `<recordsDir>/<ULID>.json`, all of it or nothing: the text
 * goes to a file whose name is not a ULID's, then is linked into place (which
 * fails rather than replace a record of the same name, when another name is
 * tried). On a failure nothing is left behind, not even a records directory
 * made for it. The ULID carries the record's `recorded_at` as its time, so
 * the name and the record say the same time (unless a record written before
 * it in this process has a later one). Returns the name written.
 */
export async function writeRecord(recordsDir: string, record: BoardRecord): Promise<string> {
  const made = await mkdir(recordsDir, { recursive: true });
  try {
    const entry = await lstat(recordsDir);
    if (!entry.isDirectory()) {
      throw Object.assign(new Error("the records directory is not a directory"), {
        code: "ENOTDIR",
      });
    }
    const tmp = join(recordsDir, `.record-${randomUUID()}.tmp`);
    const at = Date.parse(record.recorded_at);
    try {
      await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
      });
      for (let attempt = 0; ; attempt++) {
        const name = `${recordName(Number.isNaN(at) ? undefined : at)}.json`;
        try {
          await link(tmp, join(recordsDir, name));
          return name;
        } catch (error: unknown) {
          if (!findErrorCode(error, "EEXIST") || attempt >= 3) throw error;
        }
      }
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  } catch (error: unknown) {
    // Only when it is still empty.
    if (made !== undefined) await rmdir(made).catch(() => undefined);
    throw error;
  }
}
