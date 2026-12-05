import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPreviousRecords, recordEntries } from "./previous.js";

// Names in the order a ULID sorts in.
const [A, B, C] = [
  "01M4A00000000000000000000A",
  "01M4A00000000000000000000B",
  "01M4A00000000000000000000C",
];

function record(over: Record<string, unknown> = {}) {
  return {
    record_version: 1,
    recorded_at: "2026-10-07T00:00:00.000Z",
    measure: {
      methods: { components: 2 },
      components: { found: { ws: { kinds: ["manifest"], status: "known" } } },
    },
    observed: {},
    cells: [{ lane: "core", stage: "01", state: "done" }],
    judged_by: { model: "Claude Opus 5.5", self_reported: true },
    axis_review: null,
    ...over,
  };
}

const REVIEW = { triggers: ["b"], summary: "looked again" };

describe("readPreviousRecords", () => {
  let dir: string;
  let records: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "basou-board-previous-"));
    records = join(dir, "records");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const place = (name: string, value: unknown) =>
    writeFile(join(records, name), typeof value === "string" ? value : JSON.stringify(value));

  it("finds none where there is no records directory, or nothing in it named as a record", async () => {
    expect(await readPreviousRecords(records)).toEqual({
      last: { status: "none" },
      lastReview: { status: "none" },
    });
    await mkdir(records);
    await place(".record-1234.tmp", "{ part");
    await place(`${A}.json.orig`, record());
    await place(`${A.toLowerCase()}.json`, record());
    await place("notes.json", record());
    expect(await readPreviousRecords(records)).toEqual({
      last: { status: "none" },
      lastReview: { status: "none" },
    });
  });

  it("reads a record of version 2 after one of version 1", async () => {
    await mkdir(records);
    await place(`${A}.json`, record({ axis_review: REVIEW }));
    await place(`${B}.json`, record({ record_version: 2 }));
    const read = await readPreviousRecords(records);
    expect(read.last).toMatchObject({ status: "found", id: B, record: { record_version: 2 } });
    expect(read.lastReview).toMatchObject({
      status: "found",
      id: A,
      record: { record_version: 1 },
    });
  });

  it("reads a record of basou 1.2.0, its new fields kept as written", async () => {
    await mkdir(records);
    const declaration = {
      observe: [
        {
          key: "rel",
          kind: "http",
          url: "https://e.example/",
          json_count_pointer: "",
          lane: ["core"],
        },
      ],
      observe_groups: [{ keys: ["rel"], notes: ["unauthenticated"] }],
    };
    await place(
      `${A}.json`,
      record({
        record_version: 3,
        declaration,
        observed: {
          rel: {
            value: { status: 200, redirects: 0, final_url: "https://e.example/", json_count: 2 },
            observed_at: "2026-11-30T00:00:00Z",
            source: "https://e.example/",
          },
        },
        cells: [{ lane: "core", stage: "01", state: "part", unconfirmed: "the rest" }],
      }),
    );
    const read = await readPreviousRecords(records);
    if (read.last.status !== "found") throw new Error(read.last.status);
    expect(read.last.record.cells).toEqual([
      { lane: "core", stage: "01", state: "part", unconfirmed: "the rest" },
    ]);
    expect(read.last.record.declaration).toEqual(declaration);
    expect(read.last.record.observed.rel?.value).toMatchObject({ json_count: 2 });
  });

  it("takes the last by name as the previous record, and the last with an axis review", async () => {
    await mkdir(records);
    await place(`${A}.json`, record({ axis_review: REVIEW, judged_by: { model: "Old Model" } }));
    await place(`${C}.json`, record({ recorded_at: "2026-10-09T00:00:00.000Z" }));
    await place(`${B}.json`, record());
    const read = await readPreviousRecords(records);
    expect(read.last).toMatchObject({
      status: "found",
      id: C,
      record: { recorded_at: "2026-10-09T00:00:00.000Z" },
    });
    expect(read.lastReview).toMatchObject({
      status: "found",
      id: A,
      record: { judged_by: { model: "Old Model" } },
    });
  });

  it("keeps a component named __proto__ as a key of its own", async () => {
    await mkdir(records);
    await place(
      `${A}.json`,
      JSON.stringify(record()).replace('"ws":', '"__proto__":{"kinds":["ci"]},"ws":'),
    );
    const read = await readPreviousRecords(records);
    if (read.last.status !== "found") throw new Error("not found");
    const found = read.last.record.measure.components.found ?? {};
    expect(Object.keys(found)).toEqual(["__proto__", "ws"]);
  });

  it("never takes a record it cannot read as no record, nor reads past it", async () => {
    await mkdir(records);
    await place(`${A}.json`, record({ axis_review: REVIEW }));
    await place(`${B}.json`, "{ not json");
    await place(`${C}.json`, record());
    const read = await readPreviousRecords(records);
    expect(read.last).toMatchObject({ status: "found", id: C });
    expect(read.lastReview).toEqual({
      status: "unreadable",
      reason: `the record ${B} could not be read as JSON`,
    });
    await place(`${C}.json`, record({ record_version: 4 }));
    const unread = {
      status: "unreadable",
      reason: `the record ${C} is of record_version 4, which this basou does not read`,
    };
    expect(await readPreviousRecords(records)).toEqual({ last: unread, lastReview: unread });
    await place(`${C}.json`, record({ cells: "all done" }));
    expect((await readPreviousRecords(records)).last).toEqual({
      status: "unreadable",
      reason: `the record ${C} is not in the shape of a record`,
    });
    await place(`${C}.json`, record({ recorded_at: "yesterday" }));
    expect((await readPreviousRecords(records)).last).toEqual({
      status: "unreadable",
      reason: `the record ${C} is not in the shape of a record`,
    });
  });

  it("passes over, and names, an entry named as a record that is not a regular file", async () => {
    await mkdir(records);
    await place(`${A}.json`, record({ axis_review: REVIEW }));
    // A link to a record, after the last record by name: not the previous one.
    await symlink(join(records, `${A}.json`), join(records, `${C}.json`));
    // A directory named as a record, between them: not one that cannot be read.
    await mkdir(join(records, `${B}.json`));
    // A link and a directory not named as a record: no record, and not named.
    await symlink(join(records, `${A}.json`), join(records, "copy.json"));
    await mkdir(join(records, "old"));
    const read = await readPreviousRecords(records);
    expect(read.last).toMatchObject({ status: "found", id: A });
    expect(read.lastReview).toMatchObject({ status: "found", id: A });
    expect(read.passedOver).toEqual([`${B}.json`, `${C}.json`]);
    // With nothing passed over, nothing is said.
    await rm(join(records, `${B}.json`), { recursive: true });
    await rm(join(records, `${C}.json`));
    expect((await readPreviousRecords(records)).passedOver).toBeUndefined();
  });

  it("names what it passed over even when the last record cannot be read", async () => {
    await mkdir(records);
    await place(`${A}.json`, "{ not json");
    await mkdir(join(records, `${B}.json`));
    const read = await readPreviousRecords(records);
    expect(read.last).toEqual({
      status: "unreadable",
      reason: `the record ${A} could not be read as JSON`,
    });
    expect(read.passedOver).toEqual([`${B}.json`]);
  });

  it("cannot read a records/ that is a link or a file", async () => {
    const elsewhere = join(dir, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, `${A}.json`), JSON.stringify(record()));
    await symlink(elsewhere, records);
    const reason = "the records/ beside the board is not a directory (a symlink or a file)";
    const unreadable = {
      last: { status: "unreadable", reason },
      lastReview: { status: "unreadable", reason },
    };
    expect(await readPreviousRecords(records)).toEqual(unreadable);
    await rm(records);
    await writeFile(records, "not a directory\n");
    expect(await readPreviousRecords(records)).toEqual(unreadable);
  });
});

describe("readPreviousRecords: the last record that holds a course", () => {
  let dir: string;
  let records: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "basou-board-previous-course-"));
    records = join(dir, "records");
    await mkdir(records);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const place = (name: string, value: unknown) =>
    writeFile(join(records, name), typeof value === "string" ? value : JSON.stringify(value));
  const COURSE = [{ id: "n1", name: "First", state: "current", source: "a decision" }];
  const by = (basou: string) => ({ recorded_with: { basou, build: null } });

  it("looks for it only when asked", async () => {
    await place(`${A}.json`, record({ ...by("1.6.0"), course: COURSE }));
    expect(Object.hasOwn(await readPreviousRecords(records), "lastCourse")).toBe(false);
    expect((await readPreviousRecords(records, { course: true })).lastCourse).toMatchObject({
      status: "found",
      id: A,
      record: { course: COURSE },
    });
  });

  it("passes over a record a basou before 1.6.0 wrote, and reads back past the last review to find it", async () => {
    await place(`${A}.json`, record({ ...by("1.6.0"), course: COURSE }));
    await place(`${B}.json`, record({ ...by("1.6.0"), course: COURSE, axis_review: REVIEW }));
    await place(`${C}.json`, record(by("1.5.0")));
    const read = await readPreviousRecords(records, { course: true });
    expect(read.last).toMatchObject({ status: "found", id: C });
    expect(read.lastCourse).toMatchObject({ status: "found", id: B });
    await place(`${B}.json`, record({ ...by("1.5.0"), axis_review: REVIEW }));
    expect((await readPreviousRecords(records, { course: true })).lastCourse).toMatchObject({
      status: "found",
      id: A,
    });
  });

  it("finds none past a record a basou that can hold a course wrote without one", async () => {
    await place(`${A}.json`, record({ ...by("1.6.0"), course: COURSE }));
    await place(`${B}.json`, record(by("1.6.1")));
    await place(`${C}.json`, record(by("1.5.0")));
    expect((await readPreviousRecords(records, { course: true })).lastCourse).toEqual({
      status: "none",
    });
    // Nor is an unreadable record before it held against it.
    await place(`${A}.json`, "{ not json");
    expect((await readPreviousRecords(records, { course: true })).lastCourse).toEqual({
      status: "none",
    });
  });

  it("keeps the last review it found while it reads back for the course, up to a record it cannot read too", async () => {
    await place(`${A}.json`, record({ ...by("1.6.0"), course: COURSE }));
    await place(`${B}.json`, record({ ...by("1.5.0"), axis_review: REVIEW }));
    await place(`${C}.json`, record({ ...by("1.5.0"), axis_review: REVIEW }));
    const read = await readPreviousRecords(records, { course: true });
    expect(read.lastReview).toMatchObject({ status: "found", id: C });
    expect(read.lastCourse).toMatchObject({ status: "found", id: A });
    await place(`${B}.json`, "{ not json");
    const past = await readPreviousRecords(records, { course: true });
    expect(past.lastReview).toMatchObject({ status: "found", id: C });
    expect(past.lastCourse).toEqual({
      status: "unreadable",
      reason: `the record ${B} could not be read as JSON`,
    });
  });

  it("never takes a record it cannot read as no course, nor reads past it", async () => {
    await place(`${A}.json`, record({ ...by("1.6.0"), course: COURSE }));
    await place(`${B}.json`, "{ not json");
    await place(`${C}.json`, record(by("1.5.0")));
    expect((await readPreviousRecords(records, { course: true })).lastCourse).toEqual({
      status: "unreadable",
      reason: `the record ${B} could not be read as JSON`,
    });
  });
});

describe("recordEntries", () => {
  const entry = (name: string, file = true) => ({ name, isFile: () => file });

  it("takes only a regular file named as a ULID with .json as a record, oldest first", () => {
    expect(
      recordEntries([
        entry(`${C}.json`),
        entry(`${A}.json`),
        entry(`${B}.json`, false),
        entry("notes.json"),
        entry("old", false),
        entry(`${A}.json.orig`),
      ]),
    ).toEqual({ ids: [A, C], passedOver: [`${B}.json`] });
    expect(recordEntries([])).toEqual({ ids: [], passedOver: [] });
  });
});
