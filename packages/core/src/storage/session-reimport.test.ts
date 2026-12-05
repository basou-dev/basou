import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { verifyEventsChain } from "../events/verify.js";
import type { Manifest } from "../schemas/manifest.schema.js";
import type { SessionImportPayload } from "../schemas/session-import.schema.js";
import { type BasouPaths, ensureBasouDirectory } from "./basou-dir.js";
import { importSessionFromJson, reimportPreservingId } from "./session-import.js";
import { overwriteYamlFile } from "./yaml-store.js";

// Wrap overwriteYamlFile in a pass-through vi.fn so a single test can inject
// a yaml-write failure (the B2 rollback path); every other call delegates to
// the real implementation.
vi.mock("./yaml-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./yaml-store.js")>();
  return {
    ...actual,
    overwriteYamlFile: vi.fn(actual.overwriteYamlFile),
  };
});

const LOCAL_WS_ID = "ws_01HXABCDEF1234567890ABCWS1" as const;
const INPUT_SES_ID = "ses_01HXABCDEF1234567890ABCSE1" as const;

let workDir: string | undefined;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "basou-session-reimport-test-"));
});

afterEach(async () => {
  if (workDir !== undefined) {
    await rm(workDir, { recursive: true, force: true });
    workDir = undefined;
  }
  vi.clearAllMocks();
});

async function setupPaths(): Promise<BasouPaths> {
  if (workDir === undefined) throw new Error("workDir not initialized");
  return ensureBasouDirectory(workDir);
}

function makeManifest(): Manifest {
  return {
    schema_version: "0.1.0",
    basou_version: "0.1.0",
    workspace: {
      id: LOCAL_WS_ID,
      name: "test-workspace",
      created_at: "2026-05-01T00:00:00+09:00",
      updated_at: "2026-05-01T00:00:00+09:00",
    },
    project: {},
    capabilities: { enabled: [] },
    approval: { default_risk_level: "low" },
    adapters: { "claude-code": { enabled: false } },
    git: { events_log: "ignore" },
  };
}

type PayloadEvent = SessionImportPayload["events"][number];

function makeEvent(
  suffix: string,
  type: "session_started" | "session_ended" | "note_added",
  occurredAt: string,
  body?: string,
): PayloadEvent {
  return {
    schema_version: "0.1.0",
    id: `evt_01HXABCDEF1234567890ABCE${suffix}`,
    session_id: INPUT_SES_ID,
    occurred_at: occurredAt,
    source: "codex-import",
    type,
    ...(type === "note_added" ? { body: body ?? `note ${suffix}` } : {}),
  } as PayloadEvent;
}

function makePayload(events: PayloadEvent[]): SessionImportPayload {
  return {
    schema_version: "0.1.0",
    session: {
      workspace_id: LOCAL_WS_ID,
      source: { kind: "codex-import", version: "0.1.0", external_id: "rollout-1" },
      started_at: "2026-05-04T09:00:00+09:00",
      status: "completed",
      working_directory: "/srv/example-project",
      invocation: { command: "codex", args: [], exit_code: 0 },
      related_files: [],
    },
    events,
  };
}

const PRIOR_EVENTS: PayloadEvent[] = [
  makeEvent("V1", "session_started", "2026-05-04T09:00:00+09:00"),
  makeEvent("V2", "note_added", "2026-05-04T09:01:00+09:00", "hello"),
  makeEvent("V3", "session_ended", "2026-05-04T09:02:00+09:00"),
];

const GROWN_EVENTS: PayloadEvent[] = [
  makeEvent("V1", "session_started", "2026-05-04T09:00:00+09:00"),
  makeEvent("V2", "note_added", "2026-05-04T09:01:00+09:00", "hello"),
  makeEvent("V4", "note_added", "2026-05-04T09:03:00+09:00", "world"),
  makeEvent("V5", "session_ended", "2026-05-04T09:04:00+09:00"),
];

async function importPrior(paths: BasouPaths): Promise<string> {
  const result = await importSessionFromJson(paths, makeManifest(), makePayload(PRIOR_EVENTS), {});
  return result.sessionId;
}

describe("reimportPreservingId — hash chain", () => {
  it("re-imports a grown source and keeps the chain verified", async () => {
    const paths = await setupPaths();
    const sessionId = await importPrior(paths);
    expect(await verifyEventsChain(paths, sessionId)).toEqual({
      status: "verified",
      eventCount: 3,
    });

    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload(GROWN_EVENTS),
    );
    expect(outcome.status).toBe("reimported");
    if (outcome.status !== "reimported") throw new Error("unreachable");
    expect(outcome.eventCount).toBe(4);

    expect(await verifyEventsChain(paths, sessionId)).toEqual({
      status: "verified",
      eventCount: 4,
    });
    const yaml = parseYaml(
      await readFile(join(paths.sessions, sessionId, "session.yaml"), "utf8"),
    ) as { session: { integrity?: { event_count: number; head_hash: string } } };
    expect(yaml.session.integrity?.event_count).toBe(4);
    expect(yaml.session.integrity?.head_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("aborts with prior_chain_broken when the prior log was tampered with", async () => {
    const paths = await setupPaths();
    const sessionId = await importPrior(paths);
    const eventsPath = join(paths.sessions, sessionId, "events.jsonl");
    const tamperedBody = (await readFile(eventsPath, "utf8")).replace('"hello"', '"hacked"');
    await writeFile(eventsPath, tamperedBody);

    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload(GROWN_EVENTS),
    );
    expect(outcome).toEqual({ status: "skipped", reason: "prior_chain_broken" });
    // The tampered evidence is left in place, not rewritten.
    expect(await readFile(eventsPath, "utf8")).toBe(tamperedBody);
  });

  it("aborts with prior_yaml_invalid when the prior session.yaml does not load", async () => {
    const paths = await setupPaths();
    const sessionId = await importPrior(paths);
    const yamlPath = join(paths.sessions, sessionId, "session.yaml");
    const record = parseYaml(await readFile(yamlPath, "utf8")) as {
      session: { source: Record<string, unknown> };
    };
    record.session.source.version = "0.2.0";
    const yamlBody = stringifyYaml(record);
    await writeFile(yamlPath, yamlBody);
    const eventsPath = join(paths.sessions, sessionId, "events.jsonl");
    const eventsBody = await readFile(eventsPath, "utf8");

    for (const dryRun of [true, false]) {
      const outcome = await reimportPreservingId(
        paths,
        makeManifest(),
        sessionId,
        makePayload(GROWN_EVENTS),
        { dryRun },
      );
      expect(outcome).toEqual({ status: "skipped", reason: "prior_yaml_invalid" });
    }
    expect(await readFile(yamlPath, "utf8")).toBe(yamlBody);
    expect(await readFile(eventsPath, "utf8")).toBe(eventsBody);
  });

  it("re-imports an unchained legacy session and chains it", async () => {
    const paths = await setupPaths();
    const sessionId = await importPrior(paths);
    const sessionDir = join(paths.sessions, sessionId);

    // Rewind the session to its pre-chaining shape: strip prev_hash from
    // every line and drop the yaml anchor (what an import from before this
    // feature left on disk).
    const eventsPath = join(sessionDir, "events.jsonl");
    const unchained = (await readFile(eventsPath, "utf8"))
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => {
        const obj = JSON.parse(l) as Record<string, unknown>;
        delete obj.prev_hash;
        return JSON.stringify(obj);
      });
    await writeFile(eventsPath, `${unchained.join("\n")}\n`);
    const yamlPath = join(sessionDir, "session.yaml");
    const yaml = parseYaml(await readFile(yamlPath, "utf8")) as {
      session: Record<string, unknown>;
    };
    delete yaml.session.integrity;
    await writeFile(yamlPath, stringifyYaml(yaml));
    expect((await verifyEventsChain(paths, sessionId)).status).toBe("unchained");

    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload(GROWN_EVENTS),
    );
    expect(outcome.status).toBe("reimported");
    expect(await verifyEventsChain(paths, sessionId)).toEqual({
      status: "verified",
      eventCount: 4,
    });
  });

  it("restores the prior events bytes VERBATIM when the yaml write fails", async () => {
    const paths = await setupPaths();
    const sessionId = await importPrior(paths);
    const eventsPath = join(paths.sessions, sessionId, "events.jsonl");
    const priorBytes = await readFile(eventsPath, "utf8");

    vi.mocked(overwriteYamlFile).mockRejectedValueOnce(new Error("Failed to overwrite YAML file"));
    await expect(
      reimportPreservingId(paths, makeManifest(), sessionId, makePayload(GROWN_EVENTS)),
    ).rejects.toThrow("Failed to overwrite YAML file");

    expect(await readFile(eventsPath, "utf8")).toBe(priorBytes);
    expect(await verifyEventsChain(paths, sessionId)).toEqual({
      status: "verified",
      eventCount: 3,
    });
  });

  it("dry-run verifies and previews without writing", async () => {
    const paths = await setupPaths();
    const sessionId = await importPrior(paths);
    const eventsPath = join(paths.sessions, sessionId, "events.jsonl");
    const priorBytes = await readFile(eventsPath, "utf8");

    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload(GROWN_EVENTS),
      { dryRun: true },
    );
    expect(outcome.status).toBe("reimported");
    expect(await readFile(eventsPath, "utf8")).toBe(priorBytes);
    expect(await verifyEventsChain(paths, sessionId)).toEqual({
      status: "verified",
      eventCount: 3,
    });
  });
});

describe("reimportPreservingId — the content key survives a change in how a field is derived", () => {
  // The break this guards against, in full: `derivedEventContentKey` used to
  // include `command_executed.command`. The importers used to write an
  // unobserved `"bash"` there and now write `null`, so a session imported before
  // that change re-derived into events whose keys no longer matched their own
  // prior counterparts. Nothing crashed — the prior events simply went
  // unconsumed, `droppedPriorDerived` tripped, and the re-import was REFUSED.
  // Workspace-wide, every session whose native log kept growing would have
  // stopped being re-imported, and a refusal reads exactly like "nothing new".
  function commandEvent(
    suffix: string,
    occurredAt: string,
    command: string | null,
    script: string,
    cwd: string | null = "/srv/example-project",
  ): PayloadEvent {
    return {
      schema_version: "0.1.0",
      id: `evt_01HXABCDEF1234567890ABCE${suffix}`,
      session_id: INPUT_SES_ID,
      occurred_at: occurredAt,
      source: "codex-import",
      type: "command_executed",
      command,
      args: ["-c", script],
      cwd,
      exit_code: null,
      duration_ms: 0,
    } as PayloadEvent;
  }

  it("re-imports a session whose commands were recorded with the OLD executor value", async () => {
    const paths = await setupPaths();
    // Imported when the adapter still wrote the executor it had not observed.
    const priorSession = await importSessionFromJson(
      paths,
      makeManifest(),
      makePayload([
        makeEvent("W1", "session_started", "2026-05-04T09:00:00+09:00"),
        commandEvent("W2", "2026-05-04T09:01:00+09:00", "bash", "git status"),
        makeEvent("W3", "session_ended", "2026-05-04T09:02:00+09:00"),
      ]),
      {},
    );
    const sessionId = priorSession.sessionId;

    // The same source log, grown by one command, re-derived by the adapter as it
    // behaves now: the executor was never observed, so it is null.
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([
        makeEvent("W1", "session_started", "2026-05-04T09:00:00+09:00"),
        commandEvent("W2", "2026-05-04T09:01:00+09:00", null, "git status"),
        commandEvent("W4", "2026-05-04T09:03:00+09:00", null, "git commit -m x"),
        makeEvent("W5", "session_ended", "2026-05-04T09:04:00+09:00"),
      ]),
    );

    expect(outcome.status).toBe("reimported");
    if (outcome.status !== "reimported") throw new Error("unreachable");
    expect(outcome.eventCount).toBe(4);
    // The unchanged command kept its id, which is the whole point of the key:
    // cross-session `linked_events` references stay valid across a re-import.
    expect(outcome.reusedIdCount).toBeGreaterThan(0);
    expect(await verifyEventsChain(paths, sessionId)).toEqual({
      status: "verified",
      eventCount: 4,
    });
  });

  it("still tells two same-instant commands apart by the directory they ran in", async () => {
    // `cwd` stays in the key because it does the work `command` never did: one
    // scripted record can run several commands, and they share its timestamp.
    const paths = await setupPaths();
    const priorSession = await importSessionFromJson(
      paths,
      makeManifest(),
      makePayload([
        makeEvent("X1", "session_started", "2026-05-04T09:00:00+09:00"),
        commandEvent("X2", "2026-05-04T09:01:00+09:00", null, "git status", "/srv/a"),
        commandEvent("X3", "2026-05-04T09:01:00+09:00", null, "git status", "/srv/b"),
        makeEvent("X4", "session_ended", "2026-05-04T09:02:00+09:00"),
      ]),
      {},
    );
    const sessionId = priorSession.sessionId;
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([
        makeEvent("X1", "session_started", "2026-05-04T09:00:00+09:00"),
        commandEvent("X2", "2026-05-04T09:01:00+09:00", null, "git status", "/srv/a"),
        commandEvent("X3", "2026-05-04T09:01:00+09:00", null, "git status", "/srv/b"),
        commandEvent("X5", "2026-05-04T09:03:00+09:00", null, "git commit -m x", "/srv/a"),
        makeEvent("X6", "session_ended", "2026-05-04T09:04:00+09:00"),
      ]),
    );
    expect(outcome.status).toBe("reimported");
    if (outcome.status !== "reimported") throw new Error("unreachable");
    // Both same-instant commands matched their own counterpart, so neither was
    // dropped and the re-import was not refused.
    expect(outcome.eventCount).toBe(5);
  });
});

describe("reimportPreservingId: dropDerivedBefore", () => {
  // A session imported with records its source copied from an older one (a
  // forked transcript): the copy at 09:01 precedes the session's own start.
  const WITH_COPY: PayloadEvent[] = [
    makeEvent("W1", "session_started", "2026-05-04T09:00:00+09:00"),
    makeEvent("W2", "note_added", "2026-05-04T09:01:00+09:00", "copied"),
    makeEvent("W3", "note_added", "2026-05-04T09:05:00+09:00", "own"),
    makeEvent("W4", "session_ended", "2026-05-04T09:06:00+09:00"),
  ];
  // The same source derived without the copy: it begins at its own first record.
  const WITHOUT_COPY: PayloadEvent[] = [
    makeEvent("W5", "session_started", "2026-05-04T09:04:00+09:00"),
    makeEvent("W6", "note_added", "2026-05-04T09:05:00+09:00", "own"),
    makeEvent("W7", "session_ended", "2026-05-04T09:06:00+09:00"),
  ];
  const OWN_START = "2026-05-04T09:04:00+09:00";

  async function importWithCopy(paths: BasouPaths): Promise<string> {
    const result = await importSessionFromJson(paths, makeManifest(), makePayload(WITH_COPY), {});
    return result.sessionId;
  }

  async function readNotes(paths: BasouPaths, sessionId: string): Promise<string[]> {
    const raw = await readFile(join(paths.sessions, sessionId, "events.jsonl"), "utf8");
    return raw
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { type: string; body?: string })
      .filter((e) => e.type === "note_added")
      .map((e) => e.body ?? "");
  }

  it("refuses to drop the copy without the option, as before", async () => {
    const paths = await setupPaths();
    const sessionId = await importWithCopy(paths);
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload(WITHOUT_COPY),
    );
    expect(outcome).toEqual({ status: "skipped", reason: "prior_derived_dropped" });
    expect(await readNotes(paths, sessionId)).toEqual(["copied", "own"]);
  });

  it("drops a prior derived event from before the bound, keeps the ids of the rest and the chain", async () => {
    const paths = await setupPaths();
    const sessionId = await importWithCopy(paths);
    const before = (await readFile(join(paths.sessions, sessionId, "events.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { id: string; type: string; body?: string });
    const ownId = before.find((e) => e.body === "own")?.id;
    const startedId = before.find((e) => e.type === "session_started")?.id;

    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload(WITHOUT_COPY),
      { dropDerivedBefore: OWN_START },
    );
    expect(outcome.status).toBe("reimported");
    if (outcome.status !== "reimported") throw new Error("unreachable");
    expect(outcome.droppedCount).toBe(1);
    expect(outcome.eventCount).toBe(3);

    const after = (await readFile(join(paths.sessions, sessionId, "events.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.length > 0)
      .map(
        (line) =>
          JSON.parse(line) as { id: string; type: string; body?: string; occurred_at: string },
      );
    expect(after.filter((e) => e.type === "note_added").map((e) => e.body)).toEqual(["own"]);
    expect(after.find((e) => e.body === "own")?.id).toBe(ownId);
    // The start keeps its id and takes the fresh time.
    const started = after.find((e) => e.type === "session_started");
    expect(started?.id).toBe(startedId);
    expect(Date.parse(started?.occurred_at ?? "")).toBe(Date.parse(OWN_START));
    expect(await verifyEventsChain(paths, sessionId)).toEqual({
      status: "verified",
      eventCount: 3,
    });
  });

  it("still refuses when a prior derived event at or after the bound is not reproduced", async () => {
    const paths = await setupPaths();
    const sessionId = await importWithCopy(paths);
    // The own note at 09:05 is gone from the fresh derivation: that is not a
    // copy, so the bound does not cover it.
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([
        makeEvent("W8", "session_started", "2026-05-04T09:04:00+09:00"),
        makeEvent("W9", "session_ended", "2026-05-04T09:06:00+09:00"),
      ]),
      { dropDerivedBefore: OWN_START },
    );
    expect(outcome).toEqual({ status: "skipped", reason: "prior_derived_dropped" });
    expect(await readNotes(paths, sessionId)).toEqual(["copied", "own"]);
  });

  it("does not drop a prior derived event at exactly the bound", async () => {
    const paths = await setupPaths();
    const sessionId = await importWithCopy(paths);
    // The bound is the 09:05 own note itself, and the fresh derivation lost it.
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([
        makeEvent("WA", "session_started", "2026-05-04T09:05:00+09:00"),
        makeEvent("WB", "session_ended", "2026-05-04T09:06:00+09:00"),
      ]),
      { dropDerivedBefore: "2026-05-04T09:05:00+09:00" },
    );
    expect(outcome).toEqual({ status: "skipped", reason: "prior_derived_dropped" });
  });

  it("drops nothing and counts nothing when every prior derived event recurs", async () => {
    const paths = await setupPaths();
    const sessionId = await importPrior(paths);
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload(GROWN_EVENTS),
      { dropDerivedBefore: "2026-05-04T09:00:00+09:00" },
    );
    expect(outcome.status).toBe("reimported");
    if (outcome.status !== "reimported") throw new Error("unreachable");
    expect(outcome.droppedCount).toBe(0);
    expect(outcome.eventCount).toBe(4);
  });

  it("dry-run reports the drop and writes nothing", async () => {
    const paths = await setupPaths();
    const sessionId = await importWithCopy(paths);
    const eventsPath = join(paths.sessions, sessionId, "events.jsonl");
    const bytes = await readFile(eventsPath, "utf8");
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload(WITHOUT_COPY),
      { dryRun: true, dropDerivedBefore: OWN_START },
    );
    expect(outcome.status).toBe("reimported");
    if (outcome.status !== "reimported") throw new Error("unreachable");
    expect(outcome.droppedCount).toBe(1);
    expect(await readFile(eventsPath, "utf8")).toBe(bytes);
  });
});

describe("reimportPreservingId: withheldDerived", () => {
  function fileEvent(
    suffix: string,
    occurredAt: string,
    path: string,
    changeType: "added" | "modified" = "modified",
  ): PayloadEvent {
    return {
      schema_version: "0.1.0",
      id: `evt_01HXABCDEF1234567890ABCF${suffix}`,
      session_id: INPUT_SES_ID,
      occurred_at: occurredAt,
      source: "codex-import",
      type: "file_changed",
      path,
      change_type: changeType,
    } as PayloadEvent;
  }

  const START = makeEvent("S1", "session_started", "2026-05-04T09:00:00+09:00");
  const END = makeEvent("S2", "session_ended", "2026-05-04T09:09:00+09:00");
  const OK = fileEvent("F1", "2026-05-04T09:01:00+09:00", "/srv/example-project/a.txt");
  const FAILED = fileEvent("F2", "2026-05-04T09:02:00+09:00", "/srv/example-project/b.txt");

  async function importEvents(paths: BasouPaths, events: PayloadEvent[]): Promise<string> {
    const result = await importSessionFromJson(paths, makeManifest(), makePayload(events), {});
    return result.sessionId;
  }

  async function readFileEvents(
    paths: BasouPaths,
    sessionId: string,
  ): Promise<{ id: string; path: string; occurred_at: string }[]> {
    const raw = await readFile(join(paths.sessions, sessionId, "events.jsonl"), "utf8");
    return raw
      .split("\n")
      .filter((line) => line.length > 0)
      .map(
        (line) =>
          JSON.parse(line) as { id: string; type: string; path: string; occurred_at: string },
      )
      .filter((e) => e.type === "file_changed");
  }

  it("refuses to drop an event the fresh derivation does not reproduce without the option, as before", async () => {
    const paths = await setupPaths();
    const sessionId = await importEvents(paths, [START, OK, FAILED, END]);
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([START, OK, END]),
    );
    expect(outcome).toEqual({ status: "skipped", reason: "prior_derived_dropped" });
    expect((await readFileEvents(paths, sessionId)).map((e) => e.path)).toEqual([
      "/srv/example-project/a.txt",
      "/srv/example-project/b.txt",
    ]);
  });

  it("drops a prior event the fresh derivation withheld, counts it, and keeps the ids of the rest and the chain", async () => {
    const paths = await setupPaths();
    const sessionId = await importEvents(paths, [START, OK, FAILED, END]);
    const okId = (await readFileEvents(paths, sessionId))[0]?.id;
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([START, OK, END]),
      { withheldDerived: [FAILED] },
    );
    expect(outcome.status).toBe("reimported");
    if (outcome.status !== "reimported") throw new Error("unreachable");
    expect(outcome.droppedWithheldCount).toBe(1);
    expect(outcome.droppedCount).toBe(0);
    expect(outcome.eventCount).toBe(3);
    const after = await readFileEvents(paths, sessionId);
    expect(after.map((e) => e.path)).toEqual(["/srv/example-project/a.txt"]);
    expect(after[0]?.id).toBe(okId);
    expect(await verifyEventsChain(paths, sessionId)).toEqual({
      status: "verified",
      eventCount: 3,
    });
  });

  it.each([
    ["path", fileEvent("F3", "2026-05-04T09:02:00+09:00", "/srv/example-project/c.txt")],
    ["time", fileEvent("F4", "2026-05-04T09:03:00+09:00", "/srv/example-project/b.txt")],
    [
      "change type",
      fileEvent("F5", "2026-05-04T09:02:00+09:00", "/srv/example-project/b.txt", "added"),
    ],
  ])("still refuses when what was withheld differs in its %s", async (_, withheld) => {
    const paths = await setupPaths();
    const sessionId = await importEvents(paths, [START, OK, FAILED, END]);
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([START, OK, END]),
      { withheldDerived: [withheld] },
    );
    expect(outcome).toEqual({ status: "skipped", reason: "prior_derived_dropped" });
  });

  it("matches by count where a success and a failure share a key: one withheld drops one", async () => {
    const paths = await setupPaths();
    // Two calls named the same file in the same message: one succeeded, one
    // failed, and an earlier basou recorded both.
    const twin = fileEvent("F6", "2026-05-04T09:02:00+09:00", "/srv/example-project/b.txt");
    const sessionId = await importEvents(paths, [START, FAILED, twin, END]);
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([START, FAILED, END]),
      { withheldDerived: [twin] },
    );
    expect(outcome.status).toBe("reimported");
    if (outcome.status !== "reimported") throw new Error("unreachable");
    expect(outcome.droppedWithheldCount).toBe(1);
    expect((await readFileEvents(paths, sessionId)).map((e) => e.path)).toEqual([
      "/srv/example-project/b.txt",
    ]);
  });

  it("drops no more than were withheld: a second unreproduced event under the same key still refuses", async () => {
    const paths = await setupPaths();
    const twin = fileEvent("F7", "2026-05-04T09:02:00+09:00", "/srv/example-project/b.txt");
    const sessionId = await importEvents(paths, [START, FAILED, twin, END]);
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([START, END]),
      { withheldDerived: [FAILED] },
    );
    expect(outcome).toEqual({ status: "skipped", reason: "prior_derived_dropped" });
  });

  it("drops nothing and counts nothing when the prior session never held what was withheld", async () => {
    const paths = await setupPaths();
    const sessionId = await importEvents(paths, [START, OK, END]);
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([START, OK, END]),
      { withheldDerived: [FAILED] },
    );
    expect(outcome.status).toBe("reimported");
    if (outcome.status !== "reimported") throw new Error("unreachable");
    expect(outcome.droppedWithheldCount).toBe(0);
    expect(outcome.eventCount).toBe(3);
  });

  it("drops a copy and a withheld event in one re-import, each in its own count", async () => {
    const paths = await setupPaths();
    const sessionId = await importEvents(paths, [START, OK, FAILED, END]);
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([
        makeEvent("S3", "session_started", "2026-05-04T09:01:30+09:00"),
        makeEvent("S4", "session_ended", "2026-05-04T09:09:00+09:00"),
      ]),
      { dropDerivedBefore: "2026-05-04T09:01:30+09:00", withheldDerived: [FAILED] },
    );
    expect(outcome.status).toBe("reimported");
    if (outcome.status !== "reimported") throw new Error("unreachable");
    expect(outcome.droppedCount).toBe(1);
    expect(outcome.droppedWithheldCount).toBe(1);
    expect(await readFileEvents(paths, sessionId)).toEqual([]);
  });

  it("counts an event before the copies' bound that was also withheld as a copy, not as withheld", async () => {
    const paths = await setupPaths();
    const sessionId = await importEvents(paths, [START, OK, FAILED, END]);
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([
        makeEvent("S3", "session_started", "2026-05-04T09:02:30+09:00"),
        makeEvent("S4", "session_ended", "2026-05-04T09:09:00+09:00"),
      ]),
      { dropDerivedBefore: "2026-05-04T09:02:30+09:00", withheldDerived: [FAILED] },
    );
    expect(outcome.status).toBe("reimported");
    if (outcome.status !== "reimported") throw new Error("unreachable");
    expect(outcome.droppedCount).toBe(2);
    expect(outcome.droppedWithheldCount).toBe(0);
    expect(await readFileEvents(paths, sessionId)).toEqual([]);
  });

  it("dry-run reports the drop and writes nothing", async () => {
    const paths = await setupPaths();
    const sessionId = await importEvents(paths, [START, OK, FAILED, END]);
    const eventsPath = join(paths.sessions, sessionId, "events.jsonl");
    const bytes = await readFile(eventsPath, "utf8");
    const outcome = await reimportPreservingId(
      paths,
      makeManifest(),
      sessionId,
      makePayload([START, OK, END]),
      { dryRun: true, withheldDerived: [FAILED] },
    );
    expect(outcome.status).toBe("reimported");
    if (outcome.status !== "reimported") throw new Error("unreachable");
    expect(outcome.droppedWithheldCount).toBe(1);
    expect(await readFile(eventsPath, "utf8")).toBe(bytes);
  });
});
