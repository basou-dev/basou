import { z } from "zod";

// The course of a record as the board page reads it: loose, so that a key a
// later basou adds is let through, and a course not in this shape is drawn as
// none rather than making the record one the page cannot draw.
const text = z.string();
const pageConditionSchema = z.looseObject({
  text,
  state: text,
  note: text.optional().catch(undefined),
});
const pageMilestoneSchema = z.looseObject({
  id: text,
  name: text,
  state: text,
  stream: text.optional().catch(undefined),
  why: text.optional().catch(undefined),
  done_when: z.array(pageConditionSchema).optional().catch(undefined),
  closed_on: text.optional().catch(undefined),
  result: text.optional().catch(undefined),
  source: text,
});

/** A course as the board page reads it from a record, or undefined when it holds none it reads. */
export const pageCourseSchema = z.array(pageMilestoneSchema).optional().catch(undefined);

/** A milestone of a course, as the board page reads it from a record. */
export type PageMilestone = z.output<typeof pageMilestoneSchema>;

/** A condition of a milestone, as the board page draws it. */
export type BoardPageCondition = {
  text: string;
  state: string;
  note: string | null;
  /**
   * The state the condition had in the previous record, when it had another:
   * the same milestone (by id) with a condition of the same text.
   */
  moved_from?: string;
};

/** A milestone of the course, as the board page draws it. */
export type BoardPageMilestone = {
  id: string;
  name: string;
  state: string;
  why: string | null;
  /** Its conditions, or null when it gives none. */
  done_when: BoardPageCondition[] | null;
  /** Of its conditions, how many are met (none when it gives none). */
  met: number;
  closed_on: string | null;
  result: string | null;
  source: string;
};

/** A stream of the course: its milestones, and the line of them the page heads it with. */
export type BoardPageStream = {
  /** The stream's name, or null for the milestones that name none. */
  name: string | null;
  /**
   * The line that heads the stream: the closed milestones, then the current
   * ones, then the next, each in the order written. Dropped milestones and
   * those of a state the page does not know are not in it.
   */
  line: { id: string; name: string; state: string }[];
  /**
   * Every milestone of the stream, as the page details them: the current
   * ones, then the next, then the closed and dropped (in the order written),
   * then those of a state the page does not know.
   */
  milestones: BoardPageMilestone[];
};

/** The course of a record, as the board page draws it. */
export type BoardPageCourse =
  | {
      status: "held";
      /** The streams, in the order each is first written. */
      streams: BoardPageStream[];
      /**
       * The states of milestones this basou does not know (a later release
       * may add one), each once, in the order first written: such a
       * milestone is in no group, so the page says there is one.
       */
      unknown_states: string[];
      /**
       * The first of the records, up to this one, over which the current
       * and next milestones (each one's id, name, state and stream, and the
       * text of its conditions, in order) have stayed the same: this record
       * when they changed here. A closed or dropped milestone left out of
       * the list is no change. A record a basou before 1.6.0 wrote, which
       * cannot hold a course, is passed over. `known` is false when a record
       * before it could not be read, or when {@link COURSE_LOOKBACK} records
       * were read back without finding a change, so they may have been the
       * same before.
       */
      same_since: { record: string; recorded_at: string; known: boolean };
    }
  | {
      /**
       * The record holds no course and was written by a basou that cannot
       * hold one (before 1.6.0), while the record before it that could holds
       * one: the course was dropped by the release that recorded it.
       */
      status: "not_held";
      basou: string;
    }
  | { status: "none" };

/**
 * How many records before the one drawn the page compares, at most, to find
 * where the current and next milestones changed, or whether a record before
 * 1.6.0 dropped a course. It reads one more, to tell whether there is one.
 */
export const COURSE_LOOKBACK = 50;

/** The release from which a record can hold a course. */
const COURSE_SINCE = { major: 1, minor: 6 };

/**
 * Whether a basou of this version can hold a course in the records it
 * writes: false for one before 1.6.0, and for a version that does not begin
 * with `major.minor.` (`1.6` alone is false).
 */
export function holdsCourse(version: string | undefined): boolean {
  const m = /^(\d+)\.(\d+)\./.exec(version ?? "");
  if (m === null) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return (
    major > COURSE_SINCE.major || (major === COURSE_SINCE.major && minor >= COURSE_SINCE.minor)
  );
}

// What the current and next milestones are, for telling whether the course
// changed: each one's id, name, state and stream, and the text of its
// conditions, in the order written. A condition judged another way is no
// change, nor is a closed or dropped milestone kept or left out.
function listOf(course: readonly PageMilestone[]): string {
  return JSON.stringify(
    course
      .filter((m) => AHEAD.has(m.state))
      .map((m) => [
        m.id,
        m.name,
        m.state,
        m.stream ?? null,
        (m.done_when ?? []).map((c) => c.text),
      ]),
  );
}

/** A record before the one drawn, as the course reads it, or why it could not be read. */
export type CourseRecordRead =
  | { ok: true; id: string; recorded_at: string; basou: string | undefined; course: unknown }
  | { ok: false };

const LINE_ORDER = ["closed", "current", "next"];
const DETAIL_ORDER = ["current", "next", "ended"];
const ENDED = new Set(["closed", "dropped"]);
const AHEAD = new Set(["current", "next"]);
const KNOWN = new Set([...ENDED, ...AHEAD]);

/**
 * The course of the record drawn, for the board page. `earlier` reads the
 * records before it, the one just before first, and is read only as far as
 * needed, and no further than {@link COURSE_LOOKBACK} records: back to where
 * the course changed, for a record that holds a course, or back to a record
 * that could hold one, for one that does not.
 */
export async function courseOf(input: {
  id: string;
  recorded_at: string;
  basou: string | undefined;
  course: readonly PageMilestone[] | undefined;
  /** The course of the record just before, which marks the conditions that moved. */
  previous: readonly PageMilestone[] | undefined;
  earlier: () => AsyncIterable<CourseRecordRead>;
}): Promise<BoardPageCourse> {
  if (input.course === undefined) {
    if (holdsCourse(input.basou)) return { status: "none" };
    let read = 0;
    for await (const before of input.earlier()) {
      if (++read > COURSE_LOOKBACK || !before.ok) return { status: "none" };
      if (pageCourseSchema.parse(before.course) !== undefined) {
        return { status: "not_held", basou: input.basou ?? "" };
      }
      if (holdsCourse(before.basou)) return { status: "none" };
    }
    return { status: "none" };
  }

  const list = listOf(input.course);
  let same_since = { record: input.id, recorded_at: input.recorded_at, known: true };
  let read = 0;
  for await (const before of input.earlier()) {
    if (++read > COURSE_LOOKBACK || !before.ok) {
      same_since = { ...same_since, known: false };
      break;
    }
    const course = pageCourseSchema.parse(before.course);
    if (course === undefined) {
      if (holdsCourse(before.basou)) break;
      continue;
    }
    if (listOf(course) !== list) break;
    same_since = { record: before.id, recorded_at: before.recorded_at, known: true };
  }

  const was = new Map((input.previous ?? []).map((m) => [m.id, m]));
  const streams: { name: string | null; course: PageMilestone[] }[] = [];
  for (const m of input.course) {
    const name = m.stream ?? null;
    let stream = streams.find((s) => s.name === name);
    if (stream === undefined) {
      stream = { name, course: [] };
      streams.push(stream);
    }
    stream.course.push(m);
  }
  return {
    status: "held",
    streams: streams.map(({ name, course }) => ({
      name,
      line: LINE_ORDER.flatMap((state) =>
        course.filter((m) => m.state === state).map((m) => ({ id: m.id, name: m.name, state })),
      ),
      milestones: DETAIL_ORDER.flatMap((group) =>
        course.filter((m) => (group === "ended" ? ENDED.has(m.state) : m.state === group)),
      )
        .concat(course.filter((m) => !KNOWN.has(m.state)))
        .map((m) => milestoneOf(m, was.get(m.id))),
    })),
    unknown_states: [
      ...new Set(input.course.map((m) => m.state).filter((state) => !KNOWN.has(state))),
    ],
    same_since,
  };
}

function milestoneOf(m: PageMilestone, before: PageMilestone | undefined): BoardPageMilestone {
  const conditions =
    m.done_when === undefined
      ? null
      : m.done_when.map((c) => {
          const was = before?.done_when?.find((b) => b.text === c.text);
          return {
            text: c.text,
            state: c.state,
            note: c.note ?? null,
            ...(was !== undefined && was.state !== c.state ? { moved_from: was.state } : {}),
          };
        });
  return {
    id: m.id,
    name: m.name,
    state: m.state,
    why: m.why ?? null,
    done_when: conditions,
    met: (conditions ?? []).filter((c) => c.state === "met").length,
    closed_on: m.closed_on ?? null,
    result: m.result ?? null,
    source: m.source,
  };
}
