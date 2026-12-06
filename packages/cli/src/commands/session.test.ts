import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  basouPaths,
  createManifest,
  ensureBasouDirectory,
  readSessionYaml,
  readYamlFile,
  writeManifest,
  writeYamlFile,
} from "@basou/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  doRunSessionList,
  doRunSessionNote,
  doRunSessionShow,
  registerSessionCommand,
  runSessionImport,
  runSessionNote,
} from "./session.js";

const FIXTURE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "__fixtures__",
  "session-import-roundtrip.json",
);

async function readFixture(): Promise<Record<string, unknown>> {
  const body = await readFile(FIXTURE_PATH, "utf8");
  return JSON.parse(body) as Record<string, unknown>;
}

async function writeImportPayload(payload: unknown, workDir: string): Promise<string> {
  const path = join(workDir, `import-${Math.random().toString(36).slice(2)}.json`);
  await writeFile(path, JSON.stringify(payload));
  return path;
}

const execFileAsync = promisify(execFile);

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_SYSTEM: devNull,
};

const FIXED_WS_ID = "ws_01HXABCDEF1234567890ABCDEF" as const;
const FIXED_DATE = new Date("2026-05-09T03:00:00.000Z");

let tmpRepo: string | undefined;

beforeEach(async () => {
  tmpRepo = await mkdtemp(join(tmpdir(), "basou-session-cli-test-"));
  await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], {
    cwd: tmpRepo,
    env: ENV,
  });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], {
    cwd: tmpRepo,
    env: ENV,
  });
  await execFileAsync("git", ["config", "user.name", "test"], { cwd: tmpRepo, env: ENV });
});

afterEach(async () => {
  if (tmpRepo !== undefined) {
    await rm(tmpRepo, { recursive: true, force: true });
    tmpRepo = undefined;
  }
  process.exitCode = 0;
  vi.restoreAllMocks();
});

function getTmpRepo(): string {
  if (tmpRepo === undefined) throw new Error("tmpRepo not initialized");
  return tmpRepo;
}

async function setupInitedRepo(): Promise<string> {
  // Canonicalize so the repo path matches what `git rev-parse
  // --show-toplevel` will report. macOS resolves `/var/folders/...` to
  // `/private/var/folders/...`, and a non-canonical fixture path would make
  // the working_directory display logic compare against the wrong root.
  const repo = await realpath(getTmpRepo());
  const paths = await ensureBasouDirectory(repo);
  const manifest = createManifest({
    workspaceName: "fixture-ws",
    now: FIXED_DATE,
    workspaceId: FIXED_WS_ID,
  });
  await writeManifest(paths, manifest);
  return repo;
}

type SessionFixture = {
  id: string;
  status?:
    | "initialized"
    | "running"
    | "waiting_approval"
    | "completed"
    | "failed"
    | "interrupted"
    | "imported";
  startedAt?: string;
  endedAt?: string;
  workingDirectory?: string;
  source?: {
    kind: "claude-code-adapter" | "codex-import" | "human" | "import" | "terminal";
    version: "0.1.0";
  };
  label?: string;
  exitCode?: number | null;
  args?: string[];
  command?: string;
  relatedFiles?: string[];
  metrics?: Record<string, unknown>;
  events?: string; // raw events.jsonl body (concatenated lines, each with \n)
};

async function createSession(repo: string, fixture: SessionFixture): Promise<string> {
  const paths = basouPaths(repo);
  const sessionDir = join(paths.sessions, fixture.id);
  await mkdir(sessionDir, { recursive: true });
  const status = fixture.status ?? "completed";
  const session = {
    schema_version: "0.2.0" as const,
    session: {
      id: fixture.id,
      label: fixture.label ?? `fixture ${fixture.id}`,
      task_id: null,
      workspace_id: FIXED_WS_ID,
      source: fixture.source ?? { kind: "terminal" as const, version: "0.1.0" as const },
      started_at: fixture.startedAt ?? "2026-05-08T11:00:00+09:00",
      ...(fixture.endedAt !== undefined ? { ended_at: fixture.endedAt } : {}),
      status,
      working_directory: fixture.workingDirectory ?? repo,
      invocation: {
        command: fixture.command ?? "echo",
        args: fixture.args ?? [],
        exit_code: fixture.exitCode === undefined ? 0 : fixture.exitCode,
      },
      related_files: fixture.relatedFiles ?? [],
      events_log: "events.jsonl",
      ...(fixture.metrics !== undefined ? { metrics: fixture.metrics } : {}),
    },
  };
  await writeYamlFile(join(sessionDir, "session.yaml"), session);
  if (fixture.events !== undefined) {
    await writeFile(join(sessionDir, "events.jsonl"), fixture.events);
  }
  return fixture.id;
}

async function placeFixtureTask(repo: string, taskId: string): Promise<void> {
  const paths = basouPaths(repo);
  const body = `---
schema_version: "0.2.0"
task:
  id: ${taskId}
  title: fixture task
  status: planned
  created_at: "2026-05-04T09:00:00+09:00"
  updated_at: "2026-05-04T09:00:00+09:00"
  workspace_id: ${FIXED_WS_ID}
  created_in_session: ses_01HXABCDEF1234567890ABCDE1
  linked_sessions:
    - ses_01HXABCDEF1234567890ABCDE1
---
body
`;
  await writeFile(join(paths.tasks, `${taskId}.md`), body);
}

function captureStdout() {
  return vi.spyOn(console, "log").mockImplementation(() => undefined);
}

function captureStderr() {
  return vi.spyOn(console, "error").mockImplementation(() => undefined);
}

function joinCalls(spy: ReturnType<typeof captureStdout>): string {
  return spy.mock.calls.map((c) => String(c[0])).join("\n");
}

const SES = (suffix: string) => `ses_01HXABCDEF1234567890ABC${suffix}`;
const EVT = (suffix: string) => `evt_01HXABCDEF1234567890ABC${suffix}`;

const DASH_FROM_FILE_REFUSED =
  "--from-file - is refused: - is reserved for standard input, which this command does not read. " +
  "Write the text to a file and pass --from-file <path>, or pass it with --body; " +
  "a file named - is read with --from-file ./-.";

/**
 * Run `fn` from a fresh directory that is not a git repository and holds a
 * file named `-` with `content`, as both the process cwd and the cwd passed in:
 * a refusal of `-` then shows that it comes before the root lookup and ignores
 * the file.
 */
async function inBareDirWithDashFile(
  content: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "basou-dash-")));
  await writeFile(join(dir, "-"), content);
  const previous = process.cwd();
  process.chdir(dir);
  try {
    await fn(dir);
  } finally {
    process.chdir(previous);
    await rm(dir, { recursive: true, force: true });
  }
}

const SESSION_STARTED_LINE = (sessionId: string, suffix: string, occurredAt: string) =>
  `${JSON.stringify({
    schema_version: "0.2.0",
    type: "session_started",
    id: EVT(suffix),
    session_id: sessionId,
    occurred_at: occurredAt,
    source: "terminal-recording",
  })}\n`;

const COMMAND_LINE = (
  sessionId: string,
  suffix: string,
  occurredAt: string,
  durationMs: number | null,
  schemaVersion = "0.2.0",
) =>
  `${JSON.stringify({
    schema_version: schemaVersion,
    type: "command_executed",
    id: EVT(suffix),
    session_id: sessionId,
    occurred_at: occurredAt,
    source: "terminal-recording",
    command: "bash",
    args: ["-c", "ls"],
    cwd: "/tmp/fixture",
    exit_code: 0,
    duration_ms: durationMs,
  })}\n`;

const SESSION_ENDED_LINE = (sessionId: string, suffix: string, occurredAt: string) =>
  `${JSON.stringify({
    schema_version: "0.2.0",
    type: "session_ended",
    id: EVT(suffix),
    session_id: sessionId,
    occurred_at: occurredAt,
    source: "terminal-recording",
    exit_code: 0,
  })}\n`;

const TASK_RECONCILED_LINE = (
  sessionId: string,
  suffix: string,
  occurredAt: string,
  taskId: string,
  brokenSesId: string,
) =>
  `${JSON.stringify({
    schema_version: "0.2.0",
    type: "task_reconciled",
    id: EVT(suffix),
    session_id: sessionId,
    occurred_at: occurredAt,
    source: "local-cli",
    task_id: taskId,
    removed_created_in_session: brokenSesId,
    created_in_session_replacement: sessionId,
    removed_linked_sessions: [brokenSesId],
  })}\n`;

describe("doRunSessionList", () => {
  it("case 1: empty workspace (sessions dir absent) prints No sessions found.", async () => {
    const repo = await setupInitedRepo();
    // remove .basou/sessions to mimic an even older basou not creating it
    await rm(join(repo, ".basou", "sessions"), { recursive: true, force: true });
    const out = captureStdout();
    await doRunSessionList({}, { cwd: repo });
    expect(joinCalls(out)).toBe("No sessions found.");
  });

  it("case 2: empty sessions directory prints No sessions found.", async () => {
    const repo = await setupInitedRepo();
    const out = captureStdout();
    await doRunSessionList({}, { cwd: repo });
    expect(joinCalls(out)).toBe("No sessions found.");
  });

  it("case 3: lists multiple sessions in started_at desc order", async () => {
    const repo = await setupInitedRepo();
    await createSession(repo, { id: SES("X01"), startedAt: "2026-05-08T11:00:00+09:00" });
    await createSession(repo, { id: SES("X02"), startedAt: "2026-05-09T11:00:00+09:00" });
    await createSession(repo, { id: SES("X03"), startedAt: "2026-05-07T11:00:00+09:00" });
    const out = captureStdout();
    await doRunSessionList({}, { cwd: repo });
    const lines = joinCalls(out).split("\n");
    expect(lines[0]).toContain("SHORT_ID");
    expect(lines[1]).toContain("01HXAB"); // SHORT_ID prefix common to all
    // Newest first (X02), then X01, then X03.
    expect(lines[1]).toContain("2026-05-09");
    expect(lines[2]).toContain("2026-05-08");
    expect(lines[3]).toContain("2026-05-07");
  });

  it.skipIf(process.platform === "win32")(
    "leaves out a session whose session.yaml is a symlink, naming it by its full id",
    async () => {
      const repo = await setupInitedRepo();
      await createSession(repo, { id: SES("X01") });
      await createSession(repo, { id: SES("X02") });
      const yaml = join(repo, ".basou", "sessions", SES("X02"), "session.yaml");
      await rename(yaml, join(repo, "moved-session.yaml"));
      await symlink(join(repo, "moved-session.yaml"), yaml);
      const out = captureStdout();
      const err = captureStderr();
      await doRunSessionList({ json: true }, { cwd: repo });
      const rows = JSON.parse(joinCalls(out)) as Array<{ id: string }>;
      expect(rows.map((r) => r.id)).toEqual([SES("X01")]);
      expect(joinCalls(err)).toBe(
        `Skipped ${SES("X02")}: session.yaml is not a regular file (a symlink or anything else is not followed)`,
      );
    },
  );

  it("case 4: --json emits an array carrying suspect/suspect_reason fields", async () => {
    const repo = await setupInitedRepo();
    await createSession(repo, { id: SES("X01") });
    const out = captureStdout();
    await doRunSessionList({ json: true }, { cwd: repo });
    const stdout = joinCalls(out);
    const parsed = JSON.parse(stdout);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toHaveProperty("suspect", false);
    expect(parsed[0]).toHaveProperty("suspect_reason", null);
    expect(parsed[0]).toHaveProperty("status", "completed");
  });

  it("case 5: skips a session with broken session.yaml and warns to stderr", async () => {
    const repo = await setupInitedRepo();
    const paths = basouPaths(repo);
    const broken = SES("X05");
    await mkdir(join(paths.sessions, broken), { recursive: true });
    await writeFile(join(paths.sessions, broken, "session.yaml"), "{this is not yaml: ::");
    await createSession(repo, { id: SES("X06") });
    const out = captureStdout();
    const err = captureStderr();
    await doRunSessionList({}, { cwd: repo });
    const stdout = joinCalls(out);
    const stderr = joinCalls(err);
    expect(stderr).toContain("Skipped");
    expect(stdout).toContain("X06"); // valid one rendered, broken one skipped
    expect(stdout).not.toContain("X05");
  });

  it("case 6: --status filter restricts the list", async () => {
    const repo = await setupInitedRepo();
    await createSession(repo, { id: SES("X01"), status: "running" });
    await createSession(repo, { id: SES("X02"), status: "completed" });
    const out = captureStdout();
    await doRunSessionList({ status: "running" }, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("X01");
    expect(stdout).not.toContain("X02");
  });

  it("case 6b: --status typo throws via the option converter before any list logic runs", async () => {
    // Run the converter through a fresh commander program with exitOverride
    // so the throw propagates instead of terminating vitest.
    const program = new Command();
    program.exitOverride();
    registerSessionCommand(program);
    let captured: unknown;
    try {
      await program.parseAsync(["node", "basou", "session", "list", "--status", "runnning"], {
        from: "node",
      });
    } catch (error: unknown) {
      captured = error;
    }
    expect(captured).toBeDefined();
    // commander wraps the converter's Error in a CommanderError carrying the
    // original message; check both surfaces so the assertion does not couple
    // to commander internals.
    const message = (captured as Error).message ?? String(captured ?? "");
    expect(message).toContain("Invalid session status: runnning");
  });

  it("case 7a: suspect Rule A — running yaml + session_ended event in jsonl", async () => {
    const repo = await setupInitedRepo();
    const id = SES("X10");
    const events =
      SESSION_STARTED_LINE(id, "E01", "2026-05-08T11:00:00+09:00") +
      SESSION_ENDED_LINE(id, "E02", "2026-05-08T11:00:30+09:00");
    await createSession(repo, { id, status: "running", events });
    const out = captureStdout();
    await doRunSessionList({}, { cwd: repo });
    expect(joinCalls(out)).toContain("⚠ ended (yaml stale)");
  });

  it("case 7b: suspect Rule B — running yaml, no session_ended, last event > 24h old", async () => {
    const repo = await setupInitedRepo();
    const id = SES("X11");
    const oldAgo = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString().replace("Z", "+00:00");
    const events = SESSION_STARTED_LINE(id, "E03", oldAgo);
    await createSession(repo, { id, status: "running", events });
    const out = captureStdout();
    await doRunSessionList({}, { cwd: repo });
    expect(joinCalls(out)).toContain("⚠ no end event");
  });

  it("case 7c: suspect false-positive guard — running session with recent activity", async () => {
    const repo = await setupInitedRepo();
    const id = SES("X12");
    const justNow = new Date().toISOString().replace("Z", "+00:00");
    const events = SESSION_STARTED_LINE(id, "E04", justNow);
    await createSession(repo, { id, status: "running", events });
    const out = captureStdout();
    await doRunSessionList({}, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).not.toContain("⚠");
  });

  it("case 8: workspace not initialized returns guidance + exit 1", async () => {
    const repo = getTmpRepo();
    const err = captureStderr();
    let captured: unknown;
    try {
      await doRunSessionList({}, { cwd: repo });
    } catch (error: unknown) {
      captured = error;
    }
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("Workspace not initialized. Run 'basou init' first.");
    expect(joinCalls(err)).toBe("");
  });

  it("case 9: non-git directory yields the wrapped guidance message", async () => {
    const nonGit = await mkdtemp(join(tmpdir(), "basou-no-git-"));
    try {
      let captured: unknown;
      try {
        await doRunSessionList({}, { cwd: nonGit });
      } catch (error: unknown) {
        captured = error;
      }
      expect(captured).toBeInstanceOf(Error);
      expect((captured as Error).message).toBe(
        "Not a git repository. Run 'git init' first, then re-run 'basou session list'.",
      );
    } finally {
      await rm(nonGit, { recursive: true, force: true });
    }
  });

  it("case 10: a git-untracked workspace view that symlinks the repo lists its sessions (view redirect)", async () => {
    const repo = await setupInitedRepo();
    await createSession(repo, { id: SES("V01") });
    // A view dir OUTSIDE git that aggregates the repo via a symlink, as the saddle
    // model generates. session list used to die here with "Not a git repository".
    const view = await mkdtemp(join(tmpdir(), "basou-session-view-"));
    try {
      await symlink(repo, join(view, basename(repo)));
      const out = captureStdout();
      const err = captureStderr();
      await doRunSessionList({}, { cwd: view });
      expect(joinCalls(out)).toContain("V01"); // the repo's session, via the view redirect
      expect(joinCalls(err)).toContain("Resolved workspace view"); // redirect noted on stderr
    } finally {
      await rm(view, { recursive: true, force: true });
    }
  });

  it("case 10: partial trailing line in events.jsonl yields a stderr warning but list succeeds", async () => {
    const repo = await setupInitedRepo();
    const id = SES("X13");
    // valid started line + valid ended line WITHOUT trailing newline.
    const lastLine = JSON.stringify({
      schema_version: "0.2.0",
      type: "session_ended",
      id: EVT("E05"),
      session_id: id,
      occurred_at: "2026-05-08T11:01:00+09:00",
      source: "terminal-recording",
    });
    const events = SESSION_STARTED_LINE(id, "E04", "2026-05-08T11:00:00+09:00") + lastLine;
    await createSession(repo, { id, status: "running", events });
    const out = captureStdout();
    const err = captureStderr();
    await doRunSessionList({}, { cwd: repo });
    expect(joinCalls(out)).toContain("01HXAB");
    expect(joinCalls(err)).toContain("partial trailing line");
  });

  it("case 10b: timezone-offset-aware sort uses Date.parse, not lexicographic compare", async () => {
    const repo = await setupInitedRepo();
    // Two sessions at the same instant expressed in different offsets.
    // 2026-05-09T01:00:00+00:00 == 2026-05-09T10:00:00+09:00
    // The first has a later started_at field if compared lexicographically
    // (`+09:00` > `+00:00`), but Date.parse renders them equal.
    await createSession(repo, {
      id: SES("X14"),
      startedAt: "2026-05-09T01:00:00+00:00",
      label: "older-by-clock-equal-to-newer",
    });
    await createSession(repo, {
      id: SES("X15"),
      startedAt: "2026-05-09T11:00:00+09:00", // an hour later in real time
      label: "newest",
    });
    const out = captureStdout();
    await doRunSessionList({}, { cwd: repo });
    const lines = joinCalls(out).split("\n");
    expect(lines[1]).toContain("X15");
    expect(lines[2]).toContain("X14");
  });

  it("case 10c: SHORT_ID grows when the base 6-char prefix collides", async () => {
    // Two IDs that share the first 6 ULID chars ("01HXAB") and diverge at
    // position 7. With base length 6 they would collide; growing to 8 keeps
    // them distinct. The header column width itself is anchored to the
    // "SHORT_ID" label width, so the assertion targets the data rows where
    // the actual rendered short id length reflects the chosen prefix.
    const repo = await setupInitedRepo();
    await createSession(repo, { id: "ses_01HXABA0000000000000000000" });
    await createSession(repo, { id: "ses_01HXABB0000000000000000000" });
    const out = captureStdout();
    await doRunSessionList({}, { cwd: repo });
    const lines = joinCalls(out).split("\n");
    const sid1 = lines[1]?.split(/\s\s+/)[0] ?? "";
    const sid2 = lines[2]?.split(/\s\s+/)[0] ?? "";
    expect(sid1.length).toBeGreaterThanOrEqual(8);
    expect(sid2.length).toBeGreaterThanOrEqual(8);
    expect(sid1).not.toBe(sid2);
  });
});

describe("doRunSessionShow", () => {
  it("resolves via a git-untracked workspace view (redirect), like session list", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y09");
    await createSession(repo, { id });
    const view = await mkdtemp(join(tmpdir(), "basou-session-show-view-"));
    try {
      await symlink(repo, join(view, basename(repo)));
      const out = captureStdout();
      const err = captureStderr();
      await doRunSessionShow(id, {}, { cwd: view });
      expect(joinCalls(out)).toContain(`Session: ${id}`); // found via the view redirect
      expect(joinCalls(err)).toContain("Resolved workspace view");
    } finally {
      await rm(view, { recursive: true, force: true });
    }
  });

  it("case 11: full ID hit prints metadata + event count + last events", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y01");
    const events =
      SESSION_STARTED_LINE(id, "F01", "2026-05-08T11:00:00+09:00") +
      SESSION_ENDED_LINE(id, "F02", "2026-05-08T11:00:30+09:00");
    await createSession(repo, { id, endedAt: "2026-05-08T11:00:30+09:00", events });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain(`Session: ${id}`);
    expect(stdout).toContain("Events: 2 total");
    expect(stdout).toContain("session_started:");
    expect(stdout).toContain("session_ended:");
    // Work summary line: action counts + time proxies.
    expect(stdout).toContain("Work:");
    expect(stdout).toContain("dec");
    // No machine metrics on this session, so no machine segment.
    expect(stdout).not.toContain("machine ");
  });

  it("case 11b: Work line shows machine compute when captured", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y0M");
    const events =
      SESSION_STARTED_LINE(id, "M01", "2026-05-08T11:00:00+09:00") +
      SESSION_ENDED_LINE(id, "M02", "2026-05-08T11:30:00+09:00");
    await createSession(repo, {
      id,
      source: { kind: "codex-import", version: "0.1.0" },
      endedAt: "2026-05-08T11:30:00+09:00",
      metrics: {
        active_time_ms: 30 * 60 * 1000,
        active_intervals: [
          { start: "2026-05-08T11:00:00+09:00", end: "2026-05-08T11:30:00+09:00" },
        ],
        active_time_method: "turn-intervals",
        machine_active_time_ms: 12 * 60 * 1000,
      },
      events,
    });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("Work:");
    expect(stdout).toContain("machine 12m");
  });

  it("case 11c: renders a duration only when one was observed, on either version", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y0D");
    const events =
      SESSION_STARTED_LINE(id, "D01", "2026-05-08T11:00:00+09:00") +
      COMMAND_LINE(id, "D02", "2026-05-08T11:00:01+09:00", 1500) +
      // A 0.2.0 writer never emits 0, and a stored 0 is not a duration a
      // spawned process can have had -- unobserved, not "0ms".
      COMMAND_LINE(id, "D03", "2026-05-08T11:00:02+09:00", 0) +
      COMMAND_LINE(id, "D04", "2026-05-08T11:00:03+09:00", null) +
      // The same stored 0 under the older version reads the same way, which is
      // why the read rule carries no version branch.
      COMMAND_LINE(id, "D05", "2026-05-08T11:00:04+09:00", 0, "0.1.0") +
      SESSION_ENDED_LINE(id, "D06", "2026-05-08T11:00:30+09:00");
    await createSession(repo, { id, endedAt: "2026-05-08T11:00:30+09:00", events });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("1500ms");
    // Exactly one rendered duration; the three unobserved ones say so. The
    // regex is anchored on the separator so "1500ms" cannot match it.
    expect((stdout.match(/, \d+ms\)/g) ?? []).length).toBe(1);
    expect((stdout.match(/duration=unknown/g) ?? []).length).toBe(3);
    // One command was timed, so the total rests on a real observation and is
    // rendered rather than marked unavailable (1500ms formats as "2s").
    expect(stdout).toContain("command 2s");
    expect(stdout).not.toContain("command n/a");
  });

  it("case 11d: says command time is unavailable when no command was timed", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y0N");
    const events =
      SESSION_STARTED_LINE(id, "N01", "2026-05-08T11:00:00+09:00") +
      COMMAND_LINE(id, "N02", "2026-05-08T11:00:01+09:00", null) +
      SESSION_ENDED_LINE(id, "N03", "2026-05-08T11:00:30+09:00");
    await createSession(repo, { id, endedAt: "2026-05-08T11:00:30+09:00", events });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain(
      "command n/a (no duration observed, or the stream was not read in full)",
    );
    expect(stdout).not.toContain("(import)");
  });

  it("case 11e: a session that ran no commands reports its truthful 0s", async () => {
    // `basou note` / `decision capture` sessions look like this; marking them
    // unavailable would poison the AND-aggregated workspace total.
    const repo = await setupInitedRepo();
    const id = SES("Y0Z");
    const events =
      SESSION_STARTED_LINE(id, "Z01", "2026-05-08T11:00:00+09:00") +
      SESSION_ENDED_LINE(id, "Z02", "2026-05-08T11:00:30+09:00");
    await createSession(repo, { id, endedAt: "2026-05-08T11:00:30+09:00", events });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("command 0s");
    expect(stdout).not.toContain("command n/a");
  });

  it("case 11f: does not call 0ms the truth when a line of the stream was lost", async () => {
    // "ran no commands" is a claim about the WHOLE stream. A malformed line
    // means it was not read in full, and `basou stats` already says so -- the
    // two surfaces used to disagree on the same session.
    const repo = await setupInitedRepo();
    const id = SES("Y0P");
    const events =
      SESSION_STARTED_LINE(id, "P01", "2026-05-08T11:00:00+09:00") +
      '{"schema_version":"0.2.0","type":"command_exec\n' +
      SESSION_ENDED_LINE(id, "P03", "2026-05-08T11:00:30+09:00");
    await createSession(repo, { id, endedAt: "2026-05-08T11:00:30+09:00", events });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("0 cmd");
    expect(stdout).toContain(
      "command n/a (no duration observed, or the stream was not read in full)",
    );
    expect(stdout).not.toContain("command 0s");
  });

  it("case 12: unique prefix hit resolves to the full ID", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y02");
    await createSession(repo, { id });
    const out = captureStdout();
    // Pass a truncated ULID body without the `ses_` prefix.
    await doRunSessionShow("01HXABCDEF1234567890ABCY02", {}, { cwd: repo });
    expect(joinCalls(out)).toContain(id);
  });

  it("case 13: unknown ID throws Session not found", async () => {
    const repo = await setupInitedRepo();
    let captured: unknown;
    try {
      await doRunSessionShow("01HXFFFFFFFFFFFFFFFFFFFFFF", {}, { cwd: repo });
    } catch (error: unknown) {
      captured = error;
    }
    expect((captured as Error).message).toBe("Session not found: 01HXFFFFFFFFFFFFFFFFFFFFFF");
  });

  it("case 14: ambiguous prefix throws Ambiguous session id", async () => {
    const repo = await setupInitedRepo();
    await createSession(repo, { id: "ses_01HXAB22222222222222222Z01" });
    await createSession(repo, { id: "ses_01HXAB22222222222222222Z02" });
    let captured: unknown;
    try {
      await doRunSessionShow("01HXAB22222222222222222Z", {}, { cwd: repo });
    } catch (error: unknown) {
      captured = error;
    }
    expect((captured as Error).message).toContain("Ambiguous session id");
    expect((captured as Error).message).toContain("matched 2 sessions");
  });

  it("case 15: --events lists every event without truncation", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y03");
    const events =
      SESSION_STARTED_LINE(id, "G01", "2026-05-08T11:00:00+09:00") +
      SESSION_ENDED_LINE(id, "G02", "2026-05-08T11:00:30+09:00");
    await createSession(repo, { id, endedAt: "2026-05-08T11:00:30+09:00", events });
    const out = captureStdout();
    await doRunSessionShow(id, { events: true }, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("All events:");
    expect(stdout).toMatch(/session_started\s+\(start\)/);
    expect(stdout).toMatch(/session_ended\s+exit_code=/);
  });

  it("case 16: --events --last 1 displays only the trailing event", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y04");
    const events =
      SESSION_STARTED_LINE(id, "H01", "2026-05-08T11:00:00+09:00") +
      SESSION_ENDED_LINE(id, "H02", "2026-05-08T11:00:30+09:00");
    await createSession(repo, { id, endedAt: "2026-05-08T11:00:30+09:00", events });
    const out = captureStdout();
    await doRunSessionShow(id, { events: true, last: 1 }, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("Last 1 events:");
    expect(stdout).toContain("session_ended");
    expect(stdout.split("\n").filter((l) => l.includes("session_started ")).length).toBe(0);
  });

  it("case 16b: --last alone (no --events) limits the default trailing slice", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y05");
    const events =
      SESSION_STARTED_LINE(id, "J01", "2026-05-08T11:00:00+09:00") +
      SESSION_ENDED_LINE(id, "J02", "2026-05-08T11:00:30+09:00");
    await createSession(repo, { id, endedAt: "2026-05-08T11:00:30+09:00", events });
    const out = captureStdout();
    await doRunSessionShow(id, { last: 1 }, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("Last 1 events:");
    expect(stdout).toContain("session_ended");
  });

  it("case 17: --json keeps working_directory as the recorded absolute path", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y06");
    const subdir = join(repo, "packages", "cli");
    await createSession(repo, { id, workingDirectory: subdir });
    const out = captureStdout();
    await doRunSessionShow(id, { json: true }, { cwd: repo });
    const stdout = joinCalls(out);
    const parsed = JSON.parse(stdout);
    expect(parsed.session.working_directory).toBe(subdir);
    expect(Array.isArray(parsed.events)).toBe(true);
  });

  it("case 17b: default text labels working_directory == repository_root as <repository_root>", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y07");
    await createSession(repo, { id, workingDirectory: repo });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    expect(joinCalls(out)).toContain("Working dir:   <repository_root>");
  });

  it("case 17c: default text relativizes a working_directory under the repo root", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y08");
    const subdir = join(repo, "packages", "cli");
    await createSession(repo, { id, workingDirectory: subdir });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    expect(joinCalls(out)).toContain("Working dir:   ./packages/cli");
  });

  it("case 17e: a working_directory under the repo with two dots in a name keeps the ./ prefix", async () => {
    const repo = await setupInitedRepo();
    for (const [i, below] of ["..notes", "..\\notes", "x..", "...", "a../b"].entries()) {
      const id = SES(`Y2${i}`);
      await createSession(repo, { id, workingDirectory: join(repo, below) });
      const out = captureStdout();
      await doRunSessionShow(id, {}, { cwd: repo });
      expect(joinCalls(out)).toContain(`Working dir:   ./${below}\n`);
      out.mockRestore();
    }
  });

  it("case 17f: the repo root's parent as working_directory prints as `..`", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y12");
    await createSession(repo, { id, workingDirectory: dirname(repo) });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    expect(joinCalls(out)).toContain("Working dir:   ..\n");
  });

  it("case 17d: --full-path forces the absolute working_directory in default text", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y09");
    await createSession(repo, { id, workingDirectory: repo });
    const out = captureStdout();
    await doRunSessionShow(id, { fullPath: true }, { cwd: repo });
    expect(joinCalls(out)).toContain(`Working dir:   ${repo}`);
  });

  it("case 18: malformed JSON in events.jsonl produces a stderr warning but show still renders", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Y10");
    const events = `${SESSION_STARTED_LINE(id, "K01", "2026-05-08T11:00:00+09:00")}{not valid\n${SESSION_ENDED_LINE(id, "K02", "2026-05-08T11:00:30+09:00")}`;
    await createSession(repo, { id, endedAt: "2026-05-08T11:00:30+09:00", events });
    const out = captureStdout();
    const err = captureStderr();
    await doRunSessionShow(id, {}, { cwd: repo });
    expect(joinCalls(out)).toContain("Events: 2 total");
    expect(joinCalls(err)).toContain("malformed JSON");
  });

  // POSIX only: symlinks need privileges on Windows, and it has no mkfifo.
  it.skipIf(process.platform === "win32")(
    "stops with the error when session.yaml or events.jsonl is not a regular file, following neither",
    async () => {
      const repo = await setupInitedRepo();
      const id = SES("Y30");
      const events = SESSION_STARTED_LINE(id, "K03", "2026-05-08T11:00:00+09:00");
      await createSession(repo, { id, events });
      const sessionDir = join(repo, ".basou", "sessions", id);
      const yaml = join(sessionDir, "session.yaml");
      await rename(yaml, join(repo, "moved-session.yaml"));
      await symlink(join(repo, "moved-session.yaml"), yaml);
      const out = captureStdout();
      await expect(doRunSessionShow(id, {}, { cwd: repo })).rejects.toThrow(
        `session.yaml of session ${id} is not a regular file; a symlink or anything else there is not followed`,
      );
      await rm(yaml);
      await rename(join(repo, "moved-session.yaml"), yaml);
      await rm(join(sessionDir, "events.jsonl"));
      await execFileAsync("mkfifo", [join(sessionDir, "events.jsonl")]);
      await expect(doRunSessionShow(id, {}, { cwd: repo })).rejects.toThrow(
        `events.jsonl of session ${id} is not a regular file; a symlink or anything else there is not followed`,
      );
      expect(joinCalls(out)).toBe("");
    },
  );

  it("case 19: prefix-only `ses_` input is rejected as not found", async () => {
    const repo = await setupInitedRepo();
    await createSession(repo, { id: SES("Z01") });
    let captured: unknown;
    try {
      await doRunSessionShow("ses_", {}, { cwd: repo });
    } catch (error: unknown) {
      captured = error;
    }
    expect((captured as Error).message).toBe("Session not found: ses_");
  });

  it("case 20: --last value larger than the events count slices gracefully", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Z02");
    // Crockford base32 excludes I, L, O, U — keep suffix chars within
    // the allowed alphabet so EventSchema validates the synthetic IDs.
    const events = `${SESSION_STARTED_LINE(id, "M01", "2026-05-08T11:00:00+09:00")}${SESSION_ENDED_LINE(id, "M02", "2026-05-08T11:00:30+09:00")}`;
    await createSession(repo, { id, endedAt: "2026-05-08T11:00:30+09:00", events });
    const out = captureStdout();
    await doRunSessionShow(id, { last: 1000 }, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("Last 2 events:");
    expect(stdout).toContain("session_started");
    expect(stdout).toContain("session_ended");
  });

  it("case 21: show with 0 events omits the trailing events section", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Z03");
    await createSession(repo, { id });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("Events: 0 total");
    expect(stdout).not.toContain("Last ");
    expect(stdout).not.toContain("All events:");
  });

  it("case 22: --last 0 is rejected by the option converter (commander layer)", async () => {
    const program = new Command();
    program.exitOverride();
    registerSessionCommand(program);
    let captured: unknown;
    try {
      await program.parseAsync(["node", "basou", "session", "show", "ses_anyid", "--last", "0"], {
        from: "node",
      });
    } catch (error: unknown) {
      captured = error;
    }
    expect(captured).toBeDefined();
    const message = (captured as Error).message ?? String(captured ?? "");
    expect(message).toContain("Invalid number: 0");
  });

  it("case 24a: sanitized '~/...' working_directory is displayed verbatim (= no path.relative mangling)", async () => {
    const repo = await setupInitedRepo();
    const id = SES("ZSA");
    await createSession(repo, { id, workingDirectory: "~/projects/example" });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("Working dir:   ~/projects/example");
    // The display must not concatenate ~/projects/example onto cwd or
    // surface it as a `../`-prefixed traversal — both are signs the old
    // path.relative path crept in.
    expect(stdout).not.toMatch(/Working dir:.*\.\.\/.*~\/projects/);
  });

  it("case 24b: sanitized '.' working_directory collapses to <repository_root>", async () => {
    const repo = await setupInitedRepo();
    const id = SES("ZSB");
    await createSession(repo, { id, workingDirectory: "." });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    expect(joinCalls(out)).toContain("Working dir:   <repository_root>");
  });

  it("case 24c: sanitized 'src/sub' relative working_directory is displayed verbatim", async () => {
    const repo = await setupInitedRepo();
    const id = SES("ZSC");
    await createSession(repo, { id, workingDirectory: "src/sub" });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    expect(joinCalls(out)).toContain("Working dir:   src/sub");
  });

  it("case 23: working_directory outside the repo prints a `../...` relative path in default text", async () => {
    const repo = await setupInitedRepo();
    const id = SES("Z04");
    // sibling directory of the temp repo (still within the same /private/var
    // subtree) so `relative` produces a `..` traversal.
    const outside = await mkdtemp(join(tmpdir(), "basou-outside-"));
    try {
      const outsideReal = await realpath(outside);
      await createSession(repo, { id, workingDirectory: outsideReal });
      const out = captureStdout();
      await doRunSessionShow(id, {}, { cwd: repo });
      const stdout = joinCalls(out);
      expect(stdout).toMatch(/Working dir:\s+\.\.\/.+/);
      // The default-text contract must not leak the absolute path.
      expect(stdout).not.toContain(outsideReal);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe("runSessionImport", () => {
  it("import-dash-1: --from - is refused as reserved for stdin, before the root lookup and whatever is on disk", async () => {
    const err = captureStderr();
    await inBareDirWithDashFile(await readFile(FIXTURE_PATH, "utf8"), async (dir) => {
      for (const extra of [
        {},
        { dryRun: true },
        { json: true },
        { verbose: true },
        { label: "l" },
        { task: "task_01HXABCDEF1234567890ABCDEF" },
      ]) {
        err.mockClear();
        process.exitCode = 0;
        await runSessionImport({ format: "json", from: "-", ...extra }, { cwd: dir });
        expect(joinCalls(err), JSON.stringify(extra)).toBe(
          "--from - is refused: - is reserved for standard input, which this command does not read. " +
            "Write the JSON to a file and pass its path with --from; a file named - is read with --from ./-.",
        );
        expect(process.exitCode, JSON.stringify(extra)).toBe(1);
      }
    });
  });

  it("import-dash-2: a --from path that names a file called - is read", async () => {
    const repo = await setupInitedRepo();
    await writeFile(join(repo, "-"), await readFile(FIXTURE_PATH, "utf8"));
    const out = captureStdout();
    await runSessionImport({ format: "json", from: join(repo, "-") }, { cwd: repo });
    expect(joinCalls(out)).toMatch(/^Imported session \w+ \(7 events\) from -$/);
    expect(process.exitCode).not.toBe(1);
  });

  it("import-1: happy path writes Imported session line and creates session dir", async () => {
    const repo = await setupInitedRepo();
    const out = captureStdout();
    await runSessionImport({ format: "json", from: FIXTURE_PATH }, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toMatch(
      /^Imported session \w+ \(7 events\) from session-import-roundtrip\.json$/,
    );
    const paths = basouPaths(repo);
    const sessionDirs = await readdir(paths.sessions);
    expect(sessionDirs).toHaveLength(1);
  });

  it("import-sanitize-1: homedir-internal paths in the payload trigger the 'N path(s) sanitized' stderr warning", async () => {
    const repo = await setupInitedRepo();
    const fixture = (await readFixture()) as {
      session: { working_directory: string; related_files: string[] };
    };
    // Construct a payload whose paths land under the actual current homedir
    // so the sanitizer rewrites them (the upstream fixture uses
    // /Users/example which is off-homedir for any real user).
    const home = (await import("node:os")).homedir();
    fixture.session.working_directory = join(home, "projects/example-app");
    fixture.session.related_files = [
      join(home, "projects/example-app/src/x.ts"),
      join(home, "notes/private.md"),
    ];
    const from = await writeImportPayload(fixture, repo);
    const err = captureStderr();
    const out = captureStdout();
    await runSessionImport({ format: "json", from }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("Imported session: 3 path(s) sanitized");
    expect(stderr).toContain("related_files: 2");
    expect(stderr).toContain("working_directory: 1");
    expect(joinCalls(out)).toContain("Imported session");
  });

  it("import-sanitize-2: a payload with already-clean paths produces no sanitize warning", async () => {
    const repo = await setupInitedRepo();
    const err = captureStderr();
    await runSessionImport({ format: "json", from: FIXTURE_PATH }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).not.toContain("path(s) sanitized");
  });

  it("import-sanitize-4: a related file whose name contains a backslash is stored as given and not reported as sanitized", async () => {
    const repo = await setupInitedRepo();
    const fixture = (await readFixture()) as {
      session: { working_directory: string; related_files: string[] };
    };
    fixture.session.related_files = ["src/back\\slash.txt"];
    const from = await writeImportPayload(fixture, repo);
    const err = captureStderr();
    captureStdout();
    await runSessionImport({ format: "json", from }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).not.toContain("path(s) sanitized");
    const paths = basouPaths(repo);
    const [dir] = await readdir(paths.sessions);
    const session = await readSessionYaml(paths, dir ?? "");
    expect(session.session.related_files).toEqual(["src/back\\slash.txt"]);
  });

  it("import-sanitize-3: dry-run still emits the sanitize warning so the operator previews the rewrite", async () => {
    const repo = await setupInitedRepo();
    const fixture = (await readFixture()) as {
      session: { working_directory: string; related_files: string[] };
    };
    const home = (await import("node:os")).homedir();
    fixture.session.working_directory = join(home, "projects/example-app");
    fixture.session.related_files = [join(home, "projects/example-app/src/x.ts")];
    const from = await writeImportPayload(fixture, repo);
    const err = captureStderr();
    captureStdout();
    await runSessionImport({ format: "json", from, dryRun: true }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("Imported session: 2 path(s) sanitized");
    // No session directory should have been created.
    const sessionDirs = await readdir(basouPaths(repo).sessions);
    expect(sessionDirs).toHaveLength(0);
  });

  it("import-2: --json emits a single JSON line with the documented shape", async () => {
    const repo = await setupInitedRepo();
    const out = captureStdout();
    await runSessionImport({ format: "json", from: FIXTURE_PATH, json: true }, { cwd: repo });
    const parsed = JSON.parse(joinCalls(out)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      event_count: 7,
      dry_run: false,
      status: "imported",
      source: { kind: "claude-code-adapter", version: "0.1.0" },
    });
    expect(typeof parsed.session_id).toBe("string");
    expect((parsed.session_id as string).startsWith("ses_")).toBe(true);
  });

  it("import-3: --verbose appends Caused by: on schema fail", async () => {
    const repo = await setupInitedRepo();
    const fixture = await readFixture();
    fixture.events = undefined;
    const from = await writeImportPayload(fixture, repo);
    const err = captureStderr();
    await runSessionImport({ format: "json", from, verbose: true }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("\n");
    expect(stderr).toContain("Invalid import payload");
    expect(stderr).toContain("Caused by: ZodError");
    expect(process.exitCode).toBe(1);
  });

  it("import-4: --label override appears in session.yaml", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    await runSessionImport(
      { format: "json", from: FIXTURE_PATH, label: "custom-label" },
      { cwd: repo },
    );
    const paths = basouPaths(repo);
    const [sid = ""] = await readdir(paths.sessions);
    const yaml = (await readYamlFile(join(paths.sessions, sid, "session.yaml"))) as {
      session: { label?: string };
    };
    expect(yaml.session.label).toBe("custom-label");
  });

  it("import-5: --task override appears in session.yaml", async () => {
    const repo = await setupInitedRepo();
    const taskId = "task_01HXABCDEF1234567890ABCTK1";
    await placeFixtureTask(repo, taskId);
    captureStdout();
    await runSessionImport({ format: "json", from: FIXTURE_PATH, task: taskId }, { cwd: repo });
    const paths = basouPaths(repo);
    const [sid = ""] = await readdir(paths.sessions);
    const yaml = (await readYamlFile(join(paths.sessions, sid, "session.yaml"))) as {
      session: { task_id?: string };
    };
    expect(yaml.session.task_id).toBe(taskId);
  });

  it("import-6: empty --task is rejected via the commander layer", async () => {
    const program = new Command();
    program.exitOverride();
    registerSessionCommand(program);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(
      program.parseAsync([
        "node",
        "basou",
        "session",
        "import",
        "--format",
        "json",
        "--from",
        FIXTURE_PATH,
        "--task",
        "",
      ]),
    ).rejects.toBeDefined();
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("Task id is empty");
  });

  it("import-7: --dry-run produces an illustrative ID message and writes no files", async () => {
    const repo = await setupInitedRepo();
    const out = captureStdout();
    await runSessionImport({ format: "json", from: FIXTURE_PATH, dryRun: true }, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("Dry run: would import 7 events into");
    expect(stdout).toContain("illustrative ID; not reserved, no files written");
    const paths = basouPaths(repo);
    const sessionDirs = await readdir(paths.sessions);
    expect(sessionDirs).toEqual([]);
  });

  it("import-8: ENOENT input is mapped to 'Import source not found'", async () => {
    const repo = await setupInitedRepo();
    const err = captureStderr();
    await runSessionImport({ format: "json", from: join(repo, "missing.json") }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("\n");
    expect(stderr).toContain("Import source not found");
    expect(process.exitCode).toBe(1);
  });

  it("import-9: EISDIR input is mapped to 'Import source is not a file'", async () => {
    const repo = await setupInitedRepo();
    const err = captureStderr();
    await runSessionImport({ format: "json", from: repo }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("\n");
    expect(stderr).toContain("Import source is not a file");
    expect(process.exitCode).toBe(1);
  });

  it("import-10: malformed JSON is mapped to 'Failed to parse import JSON'", async () => {
    const repo = await setupInitedRepo();
    const from = join(repo, "broken.json");
    await writeFile(from, "{this is not json");
    const err = captureStderr();
    await runSessionImport({ format: "json", from }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("\n");
    expect(stderr).toContain("Failed to parse import JSON");
    expect(process.exitCode).toBe(1);
  });

  it("import-11: schema failure (missing events) emits 'Invalid import payload'", async () => {
    const repo = await setupInitedRepo();
    const fixture = await readFixture();
    fixture.events = undefined;
    const from = await writeImportPayload(fixture, repo);
    const err = captureStderr();
    await runSessionImport({ format: "json", from }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("\n");
    expect(stderr).toContain("Invalid import payload");
    expect(process.exitCode).toBe(1);
  });

  it("import-12: schema_version '0.1.0' is rejected with the dedicated message", async () => {
    const repo = await setupInitedRepo();
    const fixture = await readFixture();
    // 0.1.0 is the envelope version this importer used to require; the
    // timestamp narrowing reached the envelope's own fields, so it moved.
    fixture.schema_version = "0.1.0";
    const from = await writeImportPayload(fixture, repo);
    const err = captureStderr();
    await runSessionImport({ format: "json", from }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("\n");
    expect(stderr).toContain("Unsupported import schema_version: 0.1.0");
    expect(process.exitCode).toBe(1);
  });

  it("import-13: non-chronological events trigger 'Events are not in chronological order'", async () => {
    const repo = await setupInitedRepo();
    const fixture = (await readFixture()) as {
      events: Array<{ occurred_at: string }>;
    };
    const second = fixture.events[1];
    if (second === undefined) throw new Error("fixture must have >=2 events");
    second.occurred_at = "2026-04-15T08:00:00+09:00"; // before [0]
    const from = await writeImportPayload(fixture, repo);
    const err = captureStderr();
    await runSessionImport({ format: "json", from }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("\n");
    expect(stderr).toContain("Events are not in chronological order");
    expect(process.exitCode).toBe(1);
  });

  it("import-14: uninitialized workspace yields 'Workspace not initialized...'", async () => {
    const repo = await realpath(getTmpRepo()); // git init only, no basou init
    const err = captureStderr();
    await runSessionImport({ format: "json", from: FIXTURE_PATH }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("\n");
    expect(stderr).toContain("Workspace not initialized. Run 'basou init' first.");
    expect(process.exitCode).toBe(1);
  });

  it("import-15: non-git cwd yields the dedicated 'Not a git repository' message", async () => {
    const outside = await mkdtemp(join(tmpdir(), "basou-not-git-"));
    try {
      const err = captureStderr();
      await runSessionImport({ format: "json", from: FIXTURE_PATH }, { cwd: outside });
      const stderr = err.mock.calls.map((c) => String(c[0])).join("\n");
      expect(stderr).toContain(
        "Not a git repository. Run 'git init' first, then re-run 'basou session import'.",
      );
      expect(process.exitCode).toBe(1);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("import-16: pathless contract — stderr leaks no absolute paths on schema fail", async () => {
    const repo = await setupInitedRepo();
    const fixture = await readFixture();
    fixture.events = undefined;
    const from = await writeImportPayload(fixture, repo);
    const err = captureStderr();
    await runSessionImport({ format: "json", from, verbose: true }, { cwd: repo });
    const stderr = err.mock.calls.map((c) => String(c[0])).join("\n");
    expect(stderr).not.toContain(repo);
    expect(stderr).not.toContain(from);
    expect(stderr).not.toContain(tmpdir());
  });

  it("import-17: round-trip preserves event count, source.kind and rewrites status", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    await runSessionImport({ format: "json", from: FIXTURE_PATH }, { cwd: repo });
    const paths = basouPaths(repo);
    const [sid = ""] = await readdir(paths.sessions);
    const yaml = (await readYamlFile(join(paths.sessions, sid, "session.yaml"))) as {
      session: { status: string; source: { kind: string } };
    };
    expect(yaml.session.status).toBe("imported");
    expect(yaml.session.source.kind).toBe("claude-code-adapter");
    const events = (await readFile(join(paths.sessions, sid, "events.jsonl"), "utf8"))
      .split("\n")
      .filter((l) => l.length > 0);
    expect(events).toHaveLength(7);
  });

  it("import-18: missing --format is rejected by commander", async () => {
    const program = new Command();
    program.exitOverride();
    registerSessionCommand(program);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(
      program.parseAsync(["node", "basou", "session", "import", "--from", FIXTURE_PATH]),
    ).rejects.toBeDefined();
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("--format");
  });

  it("import-19: --format 'yaml' is rejected with the dedicated message", async () => {
    const program = new Command();
    program.exitOverride();
    registerSessionCommand(program);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(
      program.parseAsync([
        "node",
        "basou",
        "session",
        "import",
        "--format",
        "yaml",
        "--from",
        FIXTURE_PATH,
      ]),
    ).rejects.toBeDefined();
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("Unsupported format: yaml. Valid values: json");
  });

  it("import-20: missing --from is rejected by commander", async () => {
    const program = new Command();
    program.exitOverride();
    registerSessionCommand(program);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(
      program.parseAsync(["node", "basou", "session", "import", "--format", "json"]),
    ).rejects.toBeDefined();
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("--from");
  });

  it("import-21: --task pointing at an unknown task_id is rejected with Task not found", async () => {
    const repo = await setupInitedRepo();
    const unknownTaskId = "task_01HXABCDEF1234567890ABCTK9";
    const err = captureStderr();
    await runSessionImport(
      { format: "json", from: FIXTURE_PATH, task: unknownTaskId },
      { cwd: repo },
    );
    const stderr = joinCalls(err);
    expect(stderr).toContain(`Task not found: ${unknownTaskId}`);
    expect(stderr).not.toContain(repo);
    expect(process.exitCode).toBe(1);
    // resolveTaskId threw before importSessionFromJson was called; no session dir is created.
    const paths = basouPaths(repo);
    const sessionDirs = await readdir(paths.sessions);
    expect(sessionDirs).toHaveLength(0);
  });

  it("import-22: --task accepts a unique prefix and resolves to the full task_id", async () => {
    const repo = await setupInitedRepo();
    const fullTaskId = "task_01HXABCDEF1234567890ABCTK1";
    await placeFixtureTask(repo, fullTaskId);
    captureStdout();
    await runSessionImport(
      { format: "json", from: FIXTURE_PATH, task: "task_01HXABCDEF" },
      { cwd: repo },
    );
    const paths = basouPaths(repo);
    const [sid = ""] = await readdir(paths.sessions);
    const yaml = (await readYamlFile(join(paths.sessions, sid, "session.yaml"))) as {
      session: { task_id?: string };
    };
    expect(yaml.session.task_id).toBe(fullTaskId);
  });

  it("import-23: --task with an ambiguous prefix is rejected with Ambiguous task id", async () => {
    const repo = await setupInitedRepo();
    await placeFixtureTask(repo, "task_01HXABCDEF1234567890ABCTK1");
    await placeFixtureTask(repo, "task_01HXABCDEF1234567890ABCTK2");
    const err = captureStderr();
    await runSessionImport(
      { format: "json", from: FIXTURE_PATH, task: "task_01HXABCDEF" },
      { cwd: repo },
    );
    const stderr = joinCalls(err);
    expect(stderr).toContain("Ambiguous task id 'task_01HXABCDEF'");
    expect(stderr).toContain("matched 2 tasks");
    expect(process.exitCode).toBe(1);
  });
});

describe("doRunSessionNote", () => {
  it("note-lock: refuses with 'Lock is held' when the per-session lockfile is held alive", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("NK1");
    await createSession(repo, { id: sid, status: "running" });
    const paths = basouPaths(repo);
    // Lockfile naming mirrors acquireLock: scope + ULID-after-prefix.
    const ulid = sid.slice(sid.indexOf("_") + 1);
    await writeFile(
      join(paths.locks, `session_${ulid}.lock`),
      JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString() }),
    );
    await expect(doRunSessionNote(sid, { body: "blocked" }, { cwd: repo })).rejects.toThrow(
      "Lock is held by another process",
    );
    // No note_added appended — events.jsonl is either absent (createSession
    // does not pre-create it) or empty. Either signals no append happened.
    let events = "";
    try {
      events = await readFile(join(paths.sessions, sid, "events.jsonl"), "utf8");
    } catch (error: unknown) {
      const code = (error as { code?: unknown }).code;
      if (code !== "ENOENT") throw error;
    }
    expect(events).toBe("");
  });

  it("note-1: --body appends a note_added event and prints the human summary", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N01");
    await createSession(repo, { id: sid, status: "running" });
    const out = captureStdout();
    await doRunSessionNote(sid, { body: "hello note" }, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("Added note to session");
    expect(stdout).toContain("(running)");
    expect(stdout).toContain("hello note");

    const events = (await readFile(join(basouPaths(repo).sessions, sid, "events.jsonl"), "utf8"))
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "note_added", body: "hello note" });
  });

  it("note-2: --from-file reads the body from the given path", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N02");
    await createSession(repo, { id: sid, status: "running" });
    const notePath = join(repo, "note.txt");
    await writeFile(notePath, "file body");
    const out = captureStdout();
    await doRunSessionNote(sid, { fromFile: notePath }, { cwd: repo });
    expect(joinCalls(out)).toContain("file body");
  });

  it("note-3: --json emits the result with event_id / session_id / status / body_length", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N03");
    await createSession(repo, { id: sid, status: "running" });
    const out = captureStdout();
    await doRunSessionNote(sid, { body: "ABCDE", json: true }, { cwd: repo });
    const payload = JSON.parse(joinCalls(out)) as Record<string, unknown>;
    expect(payload.session_id).toBe(sid);
    expect(payload.session_status).toBe("running");
    expect(typeof payload.event_id).toBe("string");
    expect((payload.event_id as string).startsWith("evt_")).toBe(true);
    expect(payload.body_length).toBe(5);
  });

  it("note-4: does not modify session.yaml content", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N04");
    await createSession(repo, { id: sid, status: "running" });
    const yamlPath = join(basouPaths(repo).sessions, sid, "session.yaml");
    const before = await readFile(yamlPath, "utf8");
    await doRunSessionNote(sid, { body: "x" }, { cwd: repo });
    const after = await readFile(yamlPath, "utf8");
    expect(after).toBe(before);
  });

  it("note-5: truncates note bodies longer than 80 characters in the text preview", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N05");
    await createSession(repo, { id: sid, status: "running" });
    const longBody = "a".repeat(100);
    const out = captureStdout();
    await doRunSessionNote(sid, { body: longBody }, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("...");
    expect(stdout).toContain("a".repeat(77));
    expect(stdout).not.toContain("a".repeat(78));
  });

  it("note-6: missing --body and --from-file fails with 'Provide --body or --from-file'", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N06");
    await createSession(repo, { id: sid, status: "running" });
    const err = captureStderr();
    await runSessionNote(sid, {}, { cwd: repo });
    expect(joinCalls(err)).toContain("Provide --body or --from-file");
    expect(process.exitCode).toBe(1);
  });

  it("note-7: providing both --body and --from-file fails mutually-exclusive", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N07");
    await createSession(repo, { id: sid, status: "running" });
    const notePath = join(repo, "n.txt");
    await writeFile(notePath, "x");
    const err = captureStderr();
    await runSessionNote(sid, { body: "y", fromFile: notePath }, { cwd: repo });
    expect(joinCalls(err)).toContain("--body and --from-file are mutually exclusive");
    expect(process.exitCode).toBe(1);
  });

  it("note-8: empty --body is rejected by the commander converter", async () => {
    const program = new Command();
    program.exitOverride();
    registerSessionCommand(program);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(
      program.parseAsync(["node", "basou", "session", "note", SES("N08"), "--body", ""]),
    ).rejects.toBeDefined();
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderr).toContain("--body must not be empty");
  });

  it("note-9: --from-file with ENOENT path emits 'Note source not found'", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N09");
    await createSession(repo, { id: sid, status: "running" });
    const err = captureStderr();
    await runSessionNote(sid, { fromFile: join(repo, "does-not-exist.txt") }, { cwd: repo });
    expect(joinCalls(err)).toContain("Note source not found");
    expect(process.exitCode).toBe(1);
  });

  it("note-10: --from-file pointing at a directory emits 'Note source is not a file'", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N10");
    await createSession(repo, { id: sid, status: "running" });
    const err = captureStderr();
    await runSessionNote(sid, { fromFile: repo }, { cwd: repo });
    expect(joinCalls(err)).toContain("Note source is not a file");
    expect(process.exitCode).toBe(1);
  });

  it("note-11: empty file body produces 'Note body is empty'", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N11");
    await createSession(repo, { id: sid, status: "running" });
    const notePath = join(repo, "empty.txt");
    await writeFile(notePath, "");
    const err = captureStderr();
    await runSessionNote(sid, { fromFile: notePath }, { cwd: repo });
    expect(joinCalls(err)).toContain("Note body is empty");
    expect(process.exitCode).toBe(1);
  });

  it("note-12: attaching to a completed session is rejected", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N12");
    await createSession(repo, { id: sid, status: "completed" });
    const err = captureStderr();
    await runSessionNote(sid, { body: "x" }, { cwd: repo });
    expect(joinCalls(err)).toContain("Session is not active: completed");
    expect(process.exitCode).toBe(1);
  });

  it("note-13: attaching to an imported session is rejected with the dedicated message", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N13");
    await createSession(repo, { id: sid, status: "imported" });
    const err = captureStderr();
    await runSessionNote(sid, { body: "x" }, { cwd: repo });
    expect(joinCalls(err)).toContain("Cannot attach to imported session");
    expect(process.exitCode).toBe(1);
  });

  it("note-14: waiting_approval is an attachable status (happy path)", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N14");
    await createSession(repo, { id: sid, status: "waiting_approval" });
    const out = captureStdout();
    await doRunSessionNote(sid, { body: "approve later" }, { cwd: repo });
    expect(joinCalls(out)).toContain("(waiting_approval)");
  });

  it("note-15: --from-file - is refused as reserved for stdin, before the root lookup and whatever is on disk", async () => {
    // No session either: the refusal comes before anything is read.
    const err = captureStderr();
    await inBareDirWithDashFile("from the dash file", async (dir) => {
      for (const extra of [{}, { json: true }, { verbose: true }]) {
        err.mockClear();
        process.exitCode = 0;
        await runSessionNote(SES("N15"), { fromFile: "-", ...extra }, { cwd: dir });
        expect(joinCalls(err), JSON.stringify(extra)).toBe(DASH_FROM_FILE_REFUSED);
        expect(process.exitCode, JSON.stringify(extra)).toBe(1);
      }
    });
  });

  it("note-15d: --body with --from-file - is the two-sources error, not the refusal", async () => {
    const repo = await realpath(getTmpRepo());
    await expect(
      doRunSessionNote(SES("N15"), { body: "y", fromFile: "-" }, { cwd: repo }),
    ).rejects.toHaveProperty("message", "--body and --from-file are mutually exclusive");
  });

  it("note-15c: --body - is a note body, not refused", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N15");
    await createSession(repo, { id: sid, status: "running" });
    const out = captureStdout();
    await doRunSessionNote(sid, { body: "-", json: true }, { cwd: repo });
    expect(JSON.parse(joinCalls(out))).toMatchObject({ body_length: 1 });
  });

  it("note-15b: a path that names a file called - is read", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N15");
    await createSession(repo, { id: sid, status: "running" });
    await writeFile(join(repo, "-"), "from the dash file");
    const out = captureStdout();
    await doRunSessionNote(sid, { fromFile: join(repo, "-") }, { cwd: repo });
    expect(joinCalls(out)).toContain("from the dash file");
  });

  it("note-16: pathless contract: non-verbose stderr does not leak absolute paths", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N16");
    await createSession(repo, { id: sid, status: "running" });
    const missing = join(repo, "deep", "nested", "secret.txt");
    const err = captureStderr();
    await runSessionNote(sid, { fromFile: missing }, { cwd: repo });
    const stderr = joinCalls(err);
    expect(stderr).toContain("Note source not found");
    expect(stderr).not.toContain(missing);
    expect(stderr).not.toContain(repo);
    expect(process.exitCode).toBe(1);
  });

  it("note-17b: --from-file - verbose run does not emit 'Caused by:' (hand-crafted error has no cause)", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N17");
    await createSession(repo, { id: sid, status: "running" });
    const err = captureStderr();
    await runSessionNote(sid, { fromFile: "-", verbose: true }, { cwd: repo });
    const stderr = joinCalls(err);
    expect(stderr).toBe(DASH_FROM_FILE_REFUSED);
    expect(process.exitCode).toBe(1);
  });

  it("note-17: pathless contract: verbose emits 'Caused by: <label>' without leaking cause.message", async () => {
    const repo = await setupInitedRepo();
    const sid = SES("N17");
    await createSession(repo, { id: sid, status: "running" });
    const missing = join(repo, "deep", "nested", "secret.txt");
    const err = captureStderr();
    await runSessionNote(sid, { fromFile: missing, verbose: true }, { cwd: repo });
    const stderr = joinCalls(err);
    expect(stderr).toContain("Note source not found");
    expect(stderr).toContain("Caused by: ENOENT");
    expect(stderr).not.toContain(missing);
    expect(stderr).not.toContain(repo);
  });
});

describe("doRunSessionShow task_reconciled summary", () => {
  it("case 46: eventVariantSummary surfaces task_reconciled with cleared/created counts", async () => {
    const repo = await setupInitedRepo();
    // SES helper appends a 3-char suffix; "RCK" stays inside Crockford alphabet
    // (excludes I/L/O/U), so the resulting ULID-body validates.
    const id = SES("RCK");
    const taskId = "task_01HXABCDEF1234567890ABCTAK";
    const brokenSes = "ses_01HXABCDEF1234567890ABCBR1";
    const events =
      SESSION_STARTED_LINE(id, "K01", "2026-05-08T11:00:00+09:00") +
      TASK_RECONCILED_LINE(id, "K02", "2026-05-08T11:00:10+09:00", taskId, brokenSes) +
      SESSION_ENDED_LINE(id, "K03", "2026-05-08T11:00:30+09:00");
    await createSession(repo, { id, endedAt: "2026-05-08T11:00:30+09:00", events });
    const out = captureStdout();
    await doRunSessionShow(id, { events: true }, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("task_reconciled");
    expect(stdout).toContain("cleared 1 linked");
    expect(stdout).toContain("1 created_in_session");
  });
});

describe("session show: a file name that carries line breaks or control characters", () => {
  it("prints it escaped, so the terminal never receives the raw bytes", async () => {
    const repo = await setupInitedRepo();
    const id = SES("YE1");
    const forged = "new\n\n## Forged section\ntext\u001b[2J.txt";
    const fileChanged = `${JSON.stringify({
      schema_version: "0.2.0",
      type: "file_changed",
      id: EVT("FE2"),
      session_id: id,
      occurred_at: "2026-05-08T11:00:10+09:00",
      source: "local-cli",
      path: forged,
      change_type: "added",
    })}\n`;
    const events =
      SESSION_STARTED_LINE(id, "FE1", "2026-05-08T11:00:00+09:00") +
      fileChanged +
      SESSION_ENDED_LINE(id, "FE3", "2026-05-08T11:00:30+09:00");
    await createSession(repo, {
      id,
      endedAt: "2026-05-08T11:00:30+09:00",
      relatedFiles: [forged],
      events,
    });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).not.toContain("\u001b");
    expect(stdout).not.toMatch(/^## Forged section/m);
    // Both the related-files line and the file_changed event line.
    expect(
      stdout.split("\n").filter((l) => l.includes("new\\n\\n## Forged section\\ntext\\x1b[2J.txt")),
    ).toHaveLength(2);
  });
});

describe("session show and list: recorded text that carries control characters", () => {
  const ZWSP = String.fromCharCode(0x200b);
  const RLO = String.fromCharCode(0x202e);
  // A heredoc whose second line is shaped like an event line of the listing.
  const HEREDOC =
    "echo \u001b[31mhi\u009b\ncat <<EOF\n2026-05-08T11:00:10+09:00 [terminal-recording]  file_changed  added forged.ts\nEOF";

  async function sessionWithRecordedText(repo: string, id: string): Promise<void> {
    const command = `${JSON.stringify({
      schema_version: "0.2.0",
      type: "command_executed",
      id: EVT("TC2"),
      session_id: id,
      occurred_at: "2026-05-08T11:00:10+09:00",
      source: "terminal-recording",
      command: "bash",
      args: ["-c", HEREDOC],
      cwd: "/tmp/fixture",
      exit_code: 0,
      duration_ms: 5,
    })}\n`;
    await createSession(repo, {
      id,
      label: `lab\u001b[2Jel${ZWSP}${RLO}x`,
      workingDirectory: join(repo, "dir\u001b]0;TITLE\u0007x"),
      command: "bash",
      args: ["-c", HEREDOC],
      endedAt: "2026-05-08T11:00:30+09:00",
      events:
        SESSION_STARTED_LINE(id, "TC1", "2026-05-08T11:00:00+09:00") +
        command +
        SESSION_ENDED_LINE(id, "TC3", "2026-05-08T11:00:30+09:00"),
    });
  }

  it("show prints the label, the working directory and the command lines escaped", async () => {
    const repo = await setupInitedRepo();
    const id = SES("YT1");
    await sessionWithRecordedText(repo, id);
    const out = captureStdout();
    await doRunSessionShow(id, { events: true }, { cwd: repo });
    const stdout = joinCalls(out);
    for (const raw of ["\u001b", "\u0007", "\u009b", ZWSP, RLO]) expect(stdout).not.toContain(raw);
    expect(stdout).toContain("Label:         lab\\x1b[2Jel\\u200b\\u202ex\n");
    expect(stdout).toContain("Working dir:   ./dir\\x1b]0;TITLE\\x07x\n");
    // The command keeps its line breaks; the lines after the first are indented
    // to the field's column, so none can pass for a field or an event.
    expect(stdout).toContain(
      `Invocation:    bash -c echo \\x1b[31mhi\\x9b\n${" ".repeat(15)}cat <<EOF\n${" ".repeat(15)}2026-05-08`,
    );
    expect(stdout).not.toMatch(
      /^ {0,2}2026-05-08T11:00:10\+09:00 \[terminal-recording\] {2}file_changed/m,
    );
    expect(stdout).toMatch(
      /^ {6}2026-05-08T11:00:10\+09:00 \[terminal-recording\] {2}file_changed/m,
    );
  });

  it("list prints the label escaped", async () => {
    const repo = await setupInitedRepo();
    await sessionWithRecordedText(repo, SES("YT2"));
    const out = captureStdout();
    await doRunSessionList({}, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).not.toContain("\u001b");
    expect(stdout).not.toContain(ZWSP);
    expect(stdout).toContain("lab\\x1b[2Jel\\u200b\\u202ex");
  });

  it("--json keeps the recorded values as they are", async () => {
    const repo = await setupInitedRepo();
    const id = SES("YT3");
    await sessionWithRecordedText(repo, id);
    const out = captureStdout();
    await doRunSessionShow(id, { json: true }, { cwd: repo });
    const parsed = JSON.parse(joinCalls(out));
    expect(parsed.session.label).toBe(`lab\u001b[2Jel${ZWSP}${RLO}x`);
    expect(parsed.session.working_directory).toBe(join(repo, "dir\u001b]0;TITLE\u0007x"));
    expect(parsed.session.invocation.args[1]).toBe(HEREDOC);
  });
});

describe("session show: a session an older basou imported without seconds", () => {
  it("shows it, with its timestamps read as :00, instead of failing to read it", async () => {
    const repo = await setupInitedRepo();
    const id = SES("YS1");
    const events =
      SESSION_STARTED_LINE(id, "FS1", "2026-05-08T11:00+09:00") +
      SESSION_ENDED_LINE(id, "FS2", "2026-05-08T11:30+09:00");
    await createSession(repo, {
      id,
      startedAt: "2026-05-08T11:00+09:00",
      endedAt: "2026-05-08T11:30+09:00",
      events,
    });
    const out = captureStdout();
    await doRunSessionShow(id, {}, { cwd: repo });
    const stdout = joinCalls(out);
    expect(stdout).toContain("2026-05-08T11:00:00+09:00");
    expect(stdout).toMatch(/Events:\s+2 total/);
  });
});
