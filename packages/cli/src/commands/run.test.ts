import type { ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { constants, devNull, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import {
  appendEvent,
  basouPaths,
  type RunOptions as CoreRunOptions,
  createManifest,
  EVENT_SCHEMA_VERSION,
  ensureBasouDirectory,
  type ProcessRunner,
  type RunResult,
  readSessionYaml,
  upsertSessionStartHook,
  writeManifest,
} from "@basou/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  codexHookStateKey,
  commandHandlerFields,
  computeCodexHookIdentityHash,
} from "../lib/codex-hook-trust.js";
import { type RunContext, registerRunCommand, runClaudeCode, runCodex } from "./run.js";

// Wrap mkdir in a pass-through vi.fn so a test can make the mkdir of a
// session's directory fail with an error other than the EACCES a permission
// bit gives; every other call delegates to the real implementation.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, mkdir: vi.fn(actual.mkdir) };
});
const execFileAsync = promisify(execFile);

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_SYSTEM: devNull,
};

const FIXED_DATE = new Date("2026-05-09T03:00:00.000Z");
const FIXED_WS_ID = "ws_01HXABCDEF1234567890ABCDEF" as const;

let tmpRepo: string | undefined;

beforeEach(async () => {
  tmpRepo = await mkdtemp(join(tmpdir(), "basou-run-cli-test-"));
  await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], {
    cwd: tmpRepo,
    env: ENV,
  });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], {
    cwd: tmpRepo,
    env: ENV,
  });
  await execFileAsync("git", ["config", "user.name", "test"], { cwd: tmpRepo, env: ENV });
  await execFileAsync("git", ["commit", "--allow-empty", "-m", "init"], {
    cwd: tmpRepo,
    env: ENV,
  });
});

afterEach(async () => {
  if (tmpRepo !== undefined) {
    await rm(tmpRepo, { recursive: true, force: true });
    tmpRepo = undefined;
  }
  vi.restoreAllMocks();
});

function getTmpRepo(): string {
  if (tmpRepo === undefined) throw new Error("tmpRepo not initialized");
  return tmpRepo;
}

/**
 * Initialize the fixture workspace. The Codex context face is opt-in per
 * workspace (off by default), so a launcher test that expects the pre-spawn
 * write (a basou of 0.39 or before) had to declare it; the keys are still parsed, so
 * a test can declare them to prove they no longer cause a write.
 */
async function setupInitedRepo(
  declare: { codexChannel?: boolean; confidential?: boolean } = {},
): Promise<string> {
  const repo = getTmpRepo();
  const paths = await ensureBasouDirectory(repo);
  const manifest = createManifest({
    workspaceName: "client-foo-lp",
    now: FIXED_DATE,
    workspaceId: FIXED_WS_ID,
  });
  if (declare.codexChannel !== undefined) manifest.channels = { codex: declare.codexChannel };
  if (declare.confidential === true) manifest.policies = { confidential: true };
  await writeManifest(paths, manifest);
  return repo;
}

type FakeRunner = ProcessRunner & { lastArgs?: readonly string[] };

function makeFakeRunner(result: Partial<RunResult>): FakeRunner {
  const baseResult: RunResult = {
    command: "claude-code",
    args: [],
    cwd: "/tmp",
    exit_code: 0,
    signal: null,
    stdout: "",
    stderr: "",
    started_at: FIXED_DATE.toISOString(),
    ended_at: FIXED_DATE.toISOString(),
    duration_ms: 0,
    pid: 12345,
    ...result,
  };
  const runner: FakeRunner = {
    run: async (cmd, args, options) => {
      runner.lastArgs = [...args];
      return {
        ...baseResult,
        command: cmd,
        args: [...args],
        cwd: options.cwd,
      };
    },
  };
  return runner;
}

const okResolve = async (): Promise<{ command: string }> => ({ command: "claude-code" });

async function readEventsLines(repo: string, sessionId: string): Promise<string[]> {
  const paths = basouPaths(repo);
  const eventsPath = join(paths.sessions, sessionId, "events.jsonl");
  const content = await readFile(eventsPath, "utf8");
  return content.trim().split("\n");
}

async function findOnlySessionId(repo: string): Promise<string> {
  const paths = basouPaths(repo);
  const entries = await readdir(paths.sessions);
  if (entries.length !== 1) throw new Error(`expected 1 session, got ${entries.length}`);
  const id = entries[0];
  if (id === undefined) throw new Error("no session id");
  return id;
}

describe("runClaudeCode", () => {
  // POSIX only: creating a symlink needs privileges on Windows.
  it.skipIf(process.platform === "win32")(
    "starts no session when .basou/sessions is a symlink",
    async () => {
      const repo = await setupInitedRepo();
      const paths = basouPaths(repo);
      const outside = join(repo, "outside-store");
      await mkdir(outside);
      await rm(paths.sessions, { recursive: true });
      await symlink(outside, paths.sessions);
      const runner = makeFakeRunner({ exit_code: 0 });
      await expect(
        runClaudeCode(
          [],
          { cwd: repo, snapshot: false },
          { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
        ),
      ).rejects.toThrow(".basou/sessions is a symlink; refusing to operate");
      expect(await readdir(outside)).toEqual([]);
      expect(await readdir(paths.locks)).toEqual([]);
    },
  );

  // POSIX only: creating a symlink needs privileges on Windows.
  it.skipIf(process.platform === "win32")(
    "does not follow its session.yaml when it is no longer a regular file",
    async () => {
      const repo = await setupInitedRepo();
      const paths = basouPaths(repo);
      const outside = join(repo, "moved-session.yaml");
      let before = "";
      // Just before the status write to running, the session.yaml is moved
      // out and linked back in: following the link would rewrite the copy.
      const swapping = async (sessionDir: string, event: unknown): Promise<void> => {
        await appendEvent(sessionDir, event);
        if ((event as { type?: string }).type !== "session_status_changed") return;
        await rename(join(sessionDir, "session.yaml"), outside);
        await symlink(outside, join(sessionDir, "session.yaml"));
        before = await readFile(outside, "utf8");
      };
      const runner = makeFakeRunner({ exit_code: 0 });
      const run = vi.spyOn(runner, "run");
      await expect(
        runClaudeCode(
          [],
          { cwd: repo, snapshot: false },
          { runner, now: () => FIXED_DATE, resolveCommand: okResolve, appendEvent: swapping },
        ),
      ).rejects.toThrow(
        /^session\.yaml of session ses_\w+ is not a regular file; a symlink or anything else there is not followed$/,
      );
      expect(await readFile(outside, "utf8")).toBe(before);
      expect(before).toContain("status: initialized");
      expect(run).not.toHaveBeenCalled();
      expect((await readdir(paths.sessions)).length).toBe(1);
    },
  );

  // POSIX only: creating a symlink needs privileges on Windows.
  it.skipIf(process.platform === "win32")(
    "starts no session when .basou/locks is a symlink",
    async () => {
      const repo = await setupInitedRepo();
      const paths = basouPaths(repo);
      const outside = join(repo, "outside-locks");
      await rename(paths.locks, outside);
      await symlink(outside, paths.locks);
      // A stripped-down store: the session directory would be created first.
      await rm(paths.sessions, { recursive: true });
      const runner = makeFakeRunner({ exit_code: 0 });
      const spawned = vi.spyOn(runner, "run");
      await expect(
        runClaudeCode(
          [],
          { cwd: repo, snapshot: false },
          { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
        ),
      ).rejects.toThrow(".basou/locks is a symlink; refusing to operate");
      expect(await readdir(outside)).toEqual([]);
      await expect(readdir(paths.sessions)).rejects.toMatchObject({ code: "ENOENT" });
      expect(spawned).not.toHaveBeenCalled();
    },
  );

  // POSIX only, and not as root, who is never refused the write.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "starts no session when no lock can be created in .basou/locks",
    async () => {
      const repo = await setupInitedRepo();
      const paths = basouPaths(repo);
      const runner = makeFakeRunner({ exit_code: 0 });
      const spawned = vi.spyOn(runner, "run");
      await chmod(paths.locks, 0o555);
      try {
        await expect(
          runClaudeCode(
            [],
            { cwd: repo, snapshot: false },
            { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
          ),
        ).rejects.toThrow("Failed to acquire lock");
      } finally {
        await chmod(paths.locks, 0o755);
      }
      expect(await readdir(paths.sessions)).toEqual([]);
      expect(spawned).not.toHaveBeenCalled();
    },
  );

  // POSIX only, and not as root, who is never refused the write.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "releases the session lock, and fails without a path, when the session directory cannot be created",
    async () => {
      const repo = await setupInitedRepo();
      const paths = basouPaths(repo);
      const runner = makeFakeRunner({ exit_code: 0 });
      const spawned = vi.spyOn(runner, "run");
      let thrown: unknown;
      await chmod(paths.sessions, 0o555);
      try {
        thrown = await runClaudeCode(
          [],
          { cwd: repo, snapshot: false },
          { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
        ).then(
          () => undefined,
          (e: unknown) => e,
        );
      } finally {
        await chmod(paths.sessions, 0o755);
      }
      // The native error names the directory by its absolute path, so it is
      // only the cause.
      expect((thrown as Error).message).toBe("Failed to create session directory");
      // An Error, so that --verbose can show its code.
      expect((thrown as Error).cause).toBeInstanceOf(Error);
      expect((thrown as Error).cause).toMatchObject({ code: "EACCES" });
      expect(await readdir(paths.sessions)).toEqual([]);
      expect(await readdir(paths.locks)).toEqual([]);
      expect(spawned).not.toHaveBeenCalled();
    },
  );

  it("fails without a path when the session directory cannot be created for another reason", async () => {
    const repo = await setupInitedRepo();
    const runner = makeFakeRunner({ exit_code: 0 });
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(mkdir).mockImplementation((async (path: string, options?: unknown) => {
      // exec resolves the repository root through git, which gives its real
      // path, so the session directory is matched by its tail.
      if (String(path).includes(`${sep}.basou${sep}sessions${sep}ses_`)) {
        throw Object.assign(new Error(`EPERM: operation not permitted, mkdir '${path}'`), {
          code: "EPERM",
        });
      }
      return actual.mkdir(path, options as Parameters<typeof actual.mkdir>[1]);
    }) as typeof mkdir);
    let thrown: unknown;
    try {
      thrown = await runClaudeCode(
        [],
        { cwd: repo, snapshot: false },
        { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
    } finally {
      vi.mocked(mkdir).mockImplementation(actual.mkdir);
    }
    expect((thrown as Error).message).toBe("Failed to create session directory");
    expect((thrown as Error).cause).toBeInstanceOf(Error);
    expect((thrown as Error).cause).toMatchObject({ code: "EPERM" });
  });

  it("starts a session when .basou/sessions does not exist yet", async () => {
    const repo = await setupInitedRepo();
    const paths = basouPaths(repo);
    await rm(paths.sessions, { recursive: true });
    const runner = makeFakeRunner({ exit_code: 0 });
    expect(
      await runClaudeCode(
        [],
        { cwd: repo, snapshot: false },
        { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
      ),
    ).toBe(0);
    expect(await readdir(paths.sessions)).toHaveLength(1);
  });

  // POSIX only, and not as root, who is never refused the write.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a session.yaml it cannot write as that, and leaves no session directory behind",
    async () => {
      const repo = await setupInitedRepo();
      const paths = basouPaths(repo);
      const runner = makeFakeRunner({ exit_code: 0 });
      const spawned = vi.spyOn(runner, "run");
      let thrown: unknown;
      // The session's directory is created read-only, so session.yaml cannot
      // be written into it.
      const previous = process.umask(0o222);
      try {
        thrown = await runClaudeCode(
          [],
          { cwd: repo, snapshot: false },
          { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
        ).then(
          () => undefined,
          (e: unknown) => e,
        );
      } finally {
        process.umask(previous);
      }
      expect((thrown as Error).message).toBe("Failed to write YAML file");
      // No session directory without its session.yaml is left behind.
      expect(await readdir(paths.sessions)).toEqual([]);
      expect(await readdir(paths.locks)).toEqual([]);
      expect(spawned).not.toHaveBeenCalled();
    },
  );

  // 1
  it("records 5 events on the happy path with --no-snapshot", async () => {
    const repo = await setupInitedRepo();
    const runner = makeFakeRunner({ exit_code: 0 });
    const exitCode = await runClaudeCode(
      [],
      { cwd: repo, snapshot: false },
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    expect(exitCode).toBe(0);
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    expect(lines).toHaveLength(5);
    const types = lines.map((l) => JSON.parse(l).type);
    expect(types).toEqual([
      "session_started",
      "session_status_changed",
      "command_executed",
      "session_status_changed",
      "session_ended",
    ]);
    // Adapter source is recorded on lifecycle events, not the command.
    const started = JSON.parse(lines[0] ?? "{}");
    expect(started.source).toBe("claude-code-adapter");
    const cmdExec = JSON.parse(lines[2] ?? "{}");
    expect(cmdExec.source).toBe("terminal-recording");
  });

  it("writes a measured duration through to the event", async () => {
    // Same hole exec.test.ts closed for `basou exec`: every fake runner here
    // returns 0 and no other test reads the field, so replacing the
    // `writeObservedDuration` call with a literal null kept the suite green.
    const repo = await setupInitedRepo();
    const runner = makeFakeRunner({ exit_code: 0, duration_ms: 1500 });
    await runClaudeCode(
      [],
      { cwd: repo, snapshot: false },
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    const sessionId = await findOnlySessionId(repo);
    const ce = JSON.parse((await readEventsLines(repo, sessionId))[2] ?? "{}");
    expect(ce.duration_ms).toBe(1500);
    // Pinned as a LITERAL on purpose -- see the note in exec.test.ts.
    expect(ce.schema_version).toBe("0.3.0");
  });

  it("writes a non-positive measurement as unobserved, never as a measured zero", async () => {
    const repo = await setupInitedRepo();
    const runner = makeFakeRunner({ exit_code: 0, duration_ms: 0 });
    await runClaudeCode(
      [],
      { cwd: repo, snapshot: false },
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    const sessionId = await findOnlySessionId(repo);
    const ce = JSON.parse((await readEventsLines(repo, sessionId))[2] ?? "{}");
    expect(ce.duration_ms).toBeNull();
  });

  // 2
  it("marks session as failed when claude-code exits non-zero", async () => {
    const repo = await setupInitedRepo();
    const runner = makeFakeRunner({ exit_code: 2 });
    const exitCode = await runClaudeCode(
      [],
      { cwd: repo, snapshot: false },
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    expect(exitCode).toBe(2);
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    const sc2 = JSON.parse(lines[3] ?? "{}");
    expect(sc2.to).toBe("failed");
  });

  // 3
  it("finalizes session as failed when runner.run throws (spawn-time error)", async () => {
    const repo = await setupInitedRepo();
    const runner: ProcessRunner = {
      run: async () => {
        throw new Error("Command not found", { cause: { code: "ENOENT" } });
      },
    };
    await expect(
      runClaudeCode(
        [],
        { cwd: repo, snapshot: false },
        { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
      ),
    ).rejects.toThrow("Command not found");
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    const types = lines.map((l) => JSON.parse(l).type);
    expect(types).toEqual([
      "session_started",
      "session_status_changed",
      "command_executed",
      "session_status_changed",
      "session_ended",
    ]);
    const ce = JSON.parse(lines[2] ?? "{}");
    expect(ce.exit_code).toBeNull();
  });

  // 4 — entry-fail pattern: a missing CLI must not leave a session entry
  it("throws and creates no session when claude-code is not on PATH", async () => {
    const repo = await setupInitedRepo();
    const runner = makeFakeRunner({ exit_code: 0 });
    const failingResolve = async (): Promise<{ command: string }> => {
      throw new Error("Claude Code CLI not found in PATH. Install claude-code (or claude) first.");
    };
    await expect(
      runClaudeCode(
        [],
        { cwd: repo, snapshot: false },
        { runner, now: () => FIXED_DATE, resolveCommand: failingResolve },
      ),
    ).rejects.toThrow("Claude Code CLI not found in PATH.");
    const paths = basouPaths(repo);
    const entries = await readdir(paths.sessions);
    expect(entries).toHaveLength(0);
  });

  // 5
  it("fails before creating a session when run from a non-git directory", async () => {
    const nonGit = await mkdtemp(join(tmpdir(), "basou-run-nongit-"));
    try {
      const runner = makeFakeRunner({ exit_code: 0 });
      await expect(
        runClaudeCode(
          [],
          { cwd: nonGit, snapshot: false },
          { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
        ),
      ).rejects.toThrow(/Not a git repository\. Run 'git init'/);
    } finally {
      await rm(nonGit, { recursive: true, force: true });
    }
  });

  // 6
  it("throws when .basou is missing (assertBasouRootSafe)", async () => {
    const repo = getTmpRepo();
    const runner = makeFakeRunner({ exit_code: 0 });
    await expect(
      runClaudeCode(
        [],
        { cwd: repo, snapshot: false },
        { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
      ),
    ).rejects.toThrow();
    await expect(access(join(repo, ".basou", "sessions"))).rejects.toThrow();
  });

  // 7
  it("records 7 events when git_snapshot is on (default, HEAD unchanged)", async () => {
    const repo = await setupInitedRepo();
    const runner = makeFakeRunner({ exit_code: 0 });
    await runClaudeCode(
      [],
      { cwd: repo },
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    expect(lines).toHaveLength(7);
    const types = lines.map((l) => JSON.parse(l).type);
    expect(types).toEqual([
      "session_started",
      "git_snapshot",
      "session_status_changed",
      "command_executed",
      "git_snapshot",
      "session_status_changed",
      "session_ended",
    ]);
    // file_changed events stay at 0 for an unchanged HEAD; the only paths
    // that surface in related_files are basou's own untracked files (the
    // gitignore for `.basou/sessions/` is wired up by `basou init`, not by
    // the test fixture used here).
    const fcCount = lines.filter((l) => JSON.parse(l).type === "file_changed").length;
    expect(fcCount).toBe(0);
  });

  // 8 — committed change between pre/post HEAD generates file_changed events
  it("emits file_changed events and updates related_files on a committed change", async () => {
    const repo = await setupInitedRepo();
    // Fake runner makes a real commit so that pre and post HEAD differ.
    const runner: ProcessRunner = {
      run: async (cmd, args, options) => {
        await writeFile(join(options.cwd, "added.txt"), "hello\n");
        await execFileAsync("git", ["add", "added.txt"], { cwd: options.cwd, env: ENV });
        await execFileAsync("git", ["commit", "-m", "add file"], { cwd: options.cwd, env: ENV });
        return {
          command: cmd,
          args: [...args],
          cwd: options.cwd,
          exit_code: 0,
          signal: null,
          stdout: "",
          stderr: "",
          started_at: FIXED_DATE.toISOString(),
          ended_at: FIXED_DATE.toISOString(),
          duration_ms: 0,
          pid: 1,
        };
      },
    };
    await runClaudeCode(
      [],
      { cwd: repo },
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    const types = lines.map((l) => JSON.parse(l).type);
    expect(types).toEqual([
      "session_started",
      "git_snapshot",
      "session_status_changed",
      "command_executed",
      "git_snapshot",
      "file_changed",
      "session_status_changed",
      "session_ended",
    ]);
    const fc = JSON.parse(lines[5] ?? "{}");
    expect(fc.path).toBe("added.txt");
    expect(fc.change_type).toBe("added");
    expect(fc.source).toBe("git-capability");
    const yaml = await readFile(join(basouPaths(repo).sessions, sessionId, "session.yaml"), "utf8");
    expect(yaml).toContain("added.txt");
  });

  it("records a committed file whose name contains a backslash under the same name in events and related_files", async () => {
    const repo = await setupInitedRepo();
    const name = "back\\slash.txt";
    const runner: ProcessRunner = {
      run: async (cmd, args, options) => {
        await writeFile(join(options.cwd, name), "hello\n");
        await execFileAsync("git", ["add", "--", name], { cwd: options.cwd, env: ENV });
        await execFileAsync("git", ["commit", "-m", "add file"], { cwd: options.cwd, env: ENV });
        return {
          command: cmd,
          args: [...args],
          cwd: options.cwd,
          exit_code: 0,
          signal: null,
          stdout: "",
          stderr: "",
          started_at: FIXED_DATE.toISOString(),
          ended_at: FIXED_DATE.toISOString(),
          duration_ms: 0,
          pid: 1,
        };
      },
    };
    await runClaudeCode(
      [],
      { cwd: repo },
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    const changed = lines
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "file_changed")
      .map((e) => e.path);
    expect(changed).toEqual([name]);
    const session = await readSessionYaml(basouPaths(repo), sessionId);
    expect(session.session.related_files).toContain(name);
    expect(session.session.related_files).not.toContain("back/slash.txt");
  });

  it("records a file the run copied as added when diff.renames asks for copies", async () => {
    const repo = await setupInitedRepo();
    const body = `${Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")}\n`;
    await writeFile(join(repo, "src.txt"), body);
    await execFileAsync("git", ["add", "src.txt"], { cwd: repo, env: ENV });
    await execFileAsync("git", ["commit", "-m", "src"], { cwd: repo, env: ENV });
    await execFileAsync("git", ["config", "diff.renames", "copies"], { cwd: repo, env: ENV });
    // Copy src.txt and change it in one commit: git reports the new file as a
    // copy (C) of src.txt, not as an addition.
    const runner: ProcessRunner = {
      run: async (cmd, args, options) => {
        await writeFile(join(options.cwd, "copy.txt"), body);
        await writeFile(join(options.cwd, "src.txt"), `${body}line 20\n`);
        await execFileAsync("git", ["add", "copy.txt", "src.txt"], { cwd: options.cwd, env: ENV });
        await execFileAsync("git", ["commit", "-m", "copy"], { cwd: options.cwd, env: ENV });
        return {
          command: cmd,
          args: [...args],
          cwd: options.cwd,
          exit_code: 0,
          signal: null,
          stdout: "",
          stderr: "",
          started_at: FIXED_DATE.toISOString(),
          ended_at: FIXED_DATE.toISOString(),
          duration_ms: 0,
          pid: 1,
        };
      },
    };
    await runClaudeCode(
      [],
      { cwd: repo },
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    const { stdout: raw } = await execFileAsync("git", ["diff", "--name-status", "HEAD~1..HEAD"], {
      cwd: repo,
      env: ENV,
    });
    expect(raw).toMatch(/^C\d+\tsrc\.txt\tcopy\.txt$/m); // the fixture really makes a copy
    const sessionId = await findOnlySessionId(repo);
    const changed = (await readEventsLines(repo, sessionId))
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "file_changed")
      .map((e) => `${e.change_type} ${e.path}`)
      .sort();
    expect(changed).toEqual(["added copy.txt", "modified src.txt"]);
    const session = await readSessionYaml(basouPaths(repo), sessionId);
    expect(session.session.related_files).toContain("copy.txt");
  });

  it("exits 128 plus the signal's own number for a signal outside SIGHUP/SIGINT/SIGQUIT/SIGKILL/SIGTERM", async () => {
    const repo = await setupInitedRepo();
    // SIGSEGV is 11 on Linux and macOS alike; before, any signal outside the
    // five gave 129, SIGHUP's value.
    const runner: ProcessRunner = {
      run: async (_cmd, _args, options: CoreRunOptions): Promise<RunResult> => ({
        command: "claude-code",
        args: [],
        cwd: options.cwd,
        exit_code: null,
        signal: "SIGSEGV",
        stdout: "",
        stderr: "",
        started_at: FIXED_DATE.toISOString(),
        ended_at: FIXED_DATE.toISOString(),
        duration_ms: 0,
        pid: 1,
      }),
    };
    const exitCode = await runClaudeCode(
      [],
      { cwd: repo, snapshot: false },
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    expect(exitCode).toBe(128 + constants.signals.SIGSEGV);
    expect(exitCode).toBe(139);
  });

  it("exits 143 when basou itself receives SIGTERM, even if the child then ends by SIGKILL", async () => {
    const repo = await setupInitedRepo();
    const runner: ProcessRunner = {
      run: async (_cmd, _args, options: CoreRunOptions): Promise<RunResult> => {
        process.emit("SIGTERM");
        await Promise.resolve();
        return {
          command: "claude-code",
          args: [],
          cwd: options.cwd,
          exit_code: null,
          signal: "SIGKILL",
          stdout: "",
          stderr: "",
          started_at: FIXED_DATE.toISOString(),
          ended_at: FIXED_DATE.toISOString(),
          duration_ms: 0,
          pid: 1,
        };
      },
    };
    const exitCode = await runClaudeCode(
      [],
      { cwd: repo, snapshot: false },
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    expect(exitCode).toBe(143);
  });

  // 9
  it("records signal and exit code 130 on parent SIGINT (POSIX 128+2)", async () => {
    const repo = await setupInitedRepo();
    const runner: ProcessRunner = {
      run: async (_cmd, _args, options: CoreRunOptions): Promise<RunResult> => {
        process.emit("SIGINT");
        await Promise.resolve();
        return {
          command: "claude-code",
          args: [],
          cwd: options.cwd,
          exit_code: null,
          signal: "SIGTERM",
          stdout: "",
          stderr: "",
          started_at: FIXED_DATE.toISOString(),
          ended_at: FIXED_DATE.toISOString(),
          duration_ms: 0,
          pid: 1,
        };
      },
    };
    const exitCode = await runClaudeCode(
      [],
      { cwd: repo, snapshot: false },
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    expect(exitCode).toBe(130);
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    const ce = JSON.parse(lines[2] ?? "{}");
    expect(ce.signal).toBe("SIGTERM");
    expect(ce.received_signal).toBe("SIGINT");
    const sc2 = JSON.parse(lines[3] ?? "{}");
    expect(sc2.to).toBe("interrupted");
  });

  // 10
  it("kills activeChild via the parent exit hook (last-resort cleanup)", async () => {
    const repo = await setupInitedRepo();
    let capturedExitHandler: (() => void) | undefined;
    const killSpy = vi.fn();
    const fakeChild = { kill: killSpy } as unknown as ChildProcess;
    const runner: ProcessRunner = {
      run: async (cmd, args, options: CoreRunOptions): Promise<RunResult> => {
        options.onSpawn?.(fakeChild);
        capturedExitHandler?.();
        return {
          command: cmd,
          args: [...args],
          cwd: options.cwd,
          exit_code: 0,
          signal: null,
          stdout: "",
          stderr: "",
          started_at: FIXED_DATE.toISOString(),
          ended_at: FIXED_DATE.toISOString(),
          duration_ms: 0,
          pid: 1,
        };
      },
    };
    await runClaudeCode(
      [],
      { cwd: repo, snapshot: false },
      {
        runner,
        now: () => FIXED_DATE,
        resolveCommand: okResolve,
        onExitHookInstalled: (h) => {
          capturedExitHandler = h;
        },
      },
    );
    expect(killSpy).toHaveBeenCalledWith("SIGKILL");
    expect(killSpy).toHaveBeenCalledTimes(1);
  });

  // 11
  it("propagates appendEvent failure during git_snapshot (does not silently skip)", async () => {
    const repo = await setupInitedRepo();
    const runner = makeFakeRunner({ exit_code: 0 });
    const fakeAppend = async (sessionDir: string, event: unknown): Promise<void> => {
      if ((event as { type?: string })?.type === "git_snapshot") {
        throw new Error("Failed to append event to events.jsonl", {
          cause: { code: "ENOSPC" },
        });
      }
      return appendEvent(sessionDir, event);
    };
    await expect(
      runClaudeCode(
        [],
        { cwd: repo },
        { runner, now: () => FIXED_DATE, resolveCommand: okResolve, appendEvent: fakeAppend },
      ),
    ).rejects.toThrow(/Failed to append event/);
  });

  // 12
  it("emits a pathless skip warning when getSnapshot fails (no commits)", async () => {
    const noCommitRepo = await mkdtemp(join(tmpdir(), "basou-run-nocommit-"));
    try {
      await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], {
        cwd: noCommitRepo,
        env: ENV,
      });
      const paths = await ensureBasouDirectory(noCommitRepo);
      const manifest = createManifest({
        workspaceName: "nocommit-test",
        now: FIXED_DATE,
        workspaceId: FIXED_WS_ID,
      });
      await writeManifest(paths, manifest);

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const runner = makeFakeRunner({ exit_code: 0 });
      const exitCode = await runClaudeCode(
        [],
        { cwd: noCommitRepo },
        { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
      );
      expect(exitCode).toBe(0);
      expect(warnSpy).toHaveBeenCalledWith("git_snapshot skipped: no commits in repository");
      const sessionId = await findOnlySessionId(noCommitRepo);
      const lines = await readEventsLines(noCommitRepo, sessionId);
      expect(lines).toHaveLength(5);
    } finally {
      await rm(noCommitRepo, { recursive: true, force: true });
    }
  });

  // 13 — getDiff capability skip via DI: warning + pre+post snapshot union
  it("emits a pathless file_changed skip warning and preserves snapshot union when getDiff throws", async () => {
    const repo = await setupInitedRepo();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Force a committed change so pre/post HEAD differ; without DI, getDiff
    // would observe the change and emit a file_changed event. Here the DI
    // overrides getDiff to throw so we exercise the capability-skip path.
    const runner: ProcessRunner = {
      run: async (cmd, args, options) => {
        await writeFile(join(options.cwd, "added.txt"), "x\n");
        await execFileAsync("git", ["add", "added.txt"], { cwd: options.cwd, env: ENV });
        await execFileAsync("git", ["commit", "-m", "add"], { cwd: options.cwd, env: ENV });
        return {
          command: cmd,
          args: [...args],
          cwd: options.cwd,
          exit_code: 0,
          signal: null,
          stdout: "",
          stderr: "",
          started_at: FIXED_DATE.toISOString(),
          ended_at: FIXED_DATE.toISOString(),
          duration_ms: 0,
          pid: 1,
        };
      },
    };
    const failingGetDiff = async (): Promise<never> => {
      throw new Error("Failed to compute git diff", { cause: { code: "EIO" } });
    };
    await runClaudeCode(
      [],
      { cwd: repo },
      {
        runner,
        now: () => FIXED_DATE,
        resolveCommand: okResolve,
        getDiff: failingGetDiff,
      },
    );
    expect(warnSpy).toHaveBeenCalledWith("file_changed skipped: failed to compute git diff");
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    const fileChanged = lines.filter((l) => JSON.parse(l).type === "file_changed");
    expect(fileChanged).toHaveLength(0);
    // related_files retains the pre+post snapshot union — the freshly
    // committed file shows up via the post-snapshot `staged`/`unstaged`
    // observation rather than the (now-skipped) diff.
    const yaml = await readFile(join(basouPaths(repo).sessions, sessionId, "session.yaml"), "utf8");
    // No file_changed event was emitted, so the diff path didn't contribute,
    // but related_files is non-empty from the snapshot side (untracked
    // .basou/ paths plus any other observed dirty entries).
    expect(yaml).not.toMatch(/related_files:\s*\[\s*\]/);
  });

  // 14 — appendEvent failure during file_changed propagates
  it("propagates appendEvent failure during file_changed", async () => {
    const repo = await setupInitedRepo();
    const runner: ProcessRunner = {
      run: async (cmd, args, options) => {
        await writeFile(join(options.cwd, "added.txt"), "x\n");
        await execFileAsync("git", ["add", "added.txt"], { cwd: options.cwd, env: ENV });
        await execFileAsync("git", ["commit", "-m", "add"], { cwd: options.cwd, env: ENV });
        return {
          command: cmd,
          args: [...args],
          cwd: options.cwd,
          exit_code: 0,
          signal: null,
          stdout: "",
          stderr: "",
          started_at: FIXED_DATE.toISOString(),
          ended_at: FIXED_DATE.toISOString(),
          duration_ms: 0,
          pid: 1,
        };
      },
    };
    const fakeAppend = async (sessionDir: string, event: unknown): Promise<void> => {
      if ((event as { type?: string })?.type === "file_changed") {
        throw new Error("Failed to append event to events.jsonl", {
          cause: { code: "ENOSPC" },
        });
      }
      return appendEvent(sessionDir, event);
    };
    await expect(
      runClaudeCode(
        [],
        { cwd: repo },
        { runner, now: () => FIXED_DATE, resolveCommand: okResolve, appendEvent: fakeAppend },
      ),
    ).rejects.toThrow(/Failed to append event/);
  });

  // 15-17 — argv ordering tests exercise the real commander parse path so
  //         the contract (--no-snapshot before vs after `claude-code`,
  //         `--` separator) is pinned end-to-end. The ctx is plumbed through
  //         registerRunCommand into the action callback, then process.exit
  //         is replaced by a throw so the test can resume after the action.
  type ExitSentinel = { code: number };
  const installExitTrap = (): ExitSentinel => {
    const sentinel: ExitSentinel = { code: -1 };
    vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
      // Lock the first observed exit code: action callbacks may surface a
      // second `process.exit(1)` from their own catch block when the trap
      // throws the sentinel error, but the contract is what the action
      // *intended* to exit with on its happy path.
      if (sentinel.code === -1) {
        sentinel.code = typeof code === "number" ? code : 0;
      }
      throw new Error(`__exit_${typeof code === "number" ? code : 0}__`);
    });
    return sentinel;
  };

  async function runViaParseAsync(argv: readonly string[], ctx: RunContext): Promise<ExitSentinel> {
    const program = new Command();
    program.name("basou").enablePositionalOptions();
    registerRunCommand(program, ctx);
    const sentinel = installExitTrap();
    try {
      await program.parseAsync(["node", "basou", ...argv]);
    } catch (error: unknown) {
      // Swallow only the synthetic exit thrown by the trap. Real failures
      // surface through expect().rejects.toThrow in dedicated tests above.
      if (error instanceof Error && error.message.startsWith("__exit_")) {
        // expected: process.exit was called via the trap
      } else {
        throw error;
      }
    }
    return sentinel;
  }

  // 15 — `basou run --no-snapshot claude-code` parses --no-snapshot as a run
  //       option and emits 5 events (no git_snapshot pre/post).
  it("parses --no-snapshot as a basou option when placed before `claude-code`", async () => {
    const repo = await setupInitedRepo();
    const runner = makeFakeRunner({ exit_code: 0 });
    const sentinel = await runViaParseAsync(
      ["run", "--no-snapshot", "--cwd", repo, "claude-code"],
      {
        runner,
        now: () => FIXED_DATE,
        resolveCommand: okResolve,
      },
    );
    expect(sentinel.code).toBe(0);
    expect(runner.lastArgs).toEqual([]);
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    expect(lines).toHaveLength(5);
  });

  // 16 — `basou run --cwd <repo> claude-code --no-snapshot` consumes
  //       --no-snapshot on the claude-code subsubcommand (the option is
  //       redeclared there for symmetry with placement before the
  //       subsubcommand name). The child receives an empty argv and
  //       snapshot is off, mirroring case 15. To force passthrough, use
  //       the `--` separator (case 17).
  it("consumes --no-snapshot when placed after `claude-code` (no passthrough)", async () => {
    const repo = await setupInitedRepo();
    const runner = makeFakeRunner({ exit_code: 0 });
    const sentinel = await runViaParseAsync(
      ["run", "--cwd", repo, "claude-code", "--no-snapshot"],
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    expect(sentinel.code).toBe(0);
    expect(runner.lastArgs).toEqual([]);
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    expect(lines).toHaveLength(5);
  });

  // 17 — `basou run --cwd <repo> claude-code -- --some-flag` forwards the
  //       trailing flag via the `--` separator; snapshot stays on (7
  //       events).
  it("forwards args after `--` to the child while leaving snapshot on", async () => {
    const repo = await setupInitedRepo();
    const runner = makeFakeRunner({ exit_code: 0 });
    const sentinel = await runViaParseAsync(
      ["run", "--cwd", repo, "claude-code", "--", "--some-flag"],
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    expect(sentinel.code).toBe(0);
    // The `--` separator itself is consumed by commander; the remaining
    // `--some-flag` reaches the child unchanged.
    expect(runner.lastArgs).toEqual(["--some-flag"]);
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    expect(lines).toHaveLength(7);
  });

  // 18 — dirty-no-commit case
  it("captures dirty paths in related_files when no commit happens", async () => {
    const repo = await setupInitedRepo();
    const runner: ProcessRunner = {
      run: async (cmd, args, options) => {
        // Stage / leave dirty without committing.
        await writeFile(join(options.cwd, "dirty-staged.txt"), "s\n");
        await execFileAsync("git", ["add", "dirty-staged.txt"], {
          cwd: options.cwd,
          env: ENV,
        });
        await writeFile(join(options.cwd, "dirty-untracked.txt"), "u\n");
        return {
          command: cmd,
          args: [...args],
          cwd: options.cwd,
          exit_code: 0,
          signal: null,
          stdout: "",
          stderr: "",
          started_at: FIXED_DATE.toISOString(),
          ended_at: FIXED_DATE.toISOString(),
          duration_ms: 0,
          pid: 1,
        };
      },
    };
    await runClaudeCode(
      [],
      { cwd: repo },
      { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
    );
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    const fileChanged = lines.filter((l) => JSON.parse(l).type === "file_changed");
    expect(fileChanged).toHaveLength(0);
    const yaml = await readFile(join(basouPaths(repo).sessions, sessionId, "session.yaml"), "utf8");
    expect(yaml).toContain("dirty-staged.txt");
    expect(yaml).toContain("dirty-untracked.txt");
  });
});

describe("runCodex", () => {
  const codexResolve = async (): Promise<{ command: string }> => ({ command: "codex" });

  // codexHooksPath is ALWAYS overridden in these tests so the pre-spawn hook
  // check never reads the real ~/.codex/hooks.json.
  it("records a codex-adapter session and injects the env-policy flag into the child argv", async () => {
    const repo = await setupInitedRepo();
    const runner = makeFakeRunner({ exit_code: 0 });
    const exitCode = await runCodex(
      ["resume"],
      { cwd: repo, snapshot: false },
      {
        runner,
        now: () => FIXED_DATE,
        resolveCodexCommand: codexResolve,
        codexHooksPath: join(repo, "no-such-hooks.json"),
      },
    );
    expect(exitCode).toBe(0);
    // The env-policy flag is prepended to whatever the user passed.
    expect(runner.lastArgs).toEqual(["-c", "shell_environment_policy.inherit=all", "resume"]);
    const sessionId = await findOnlySessionId(repo);
    const lines = await readEventsLines(repo, sessionId);
    expect(JSON.parse(lines[0] ?? "{}").source).toBe("codex-adapter");
    // The recorded invocation reflects what actually ran (flag included).
    const yaml = await readFile(join(basouPaths(repo).sessions, sessionId, "session.yaml"), "utf8");
    expect(yaml).toContain("shell_environment_policy.inherit=all");
    expect(yaml).toContain("codex-adapter");
  });

  it("says before spawn that the SessionStart hook is not registered, and still launches", async () => {
    const repo = await setupInitedRepo({ codexChannel: true });
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    try {
      const exitCode = await runCodex(
        [],
        { cwd: repo, snapshot: false },
        {
          runner: makeFakeRunner({ exit_code: 0 }),
          now: () => FIXED_DATE,
          resolveCodexCommand: codexResolve,
          codexHooksPath: join(repo, "no-such-hooks.json"),
        },
      );
      expect(exitCode).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(logs.join("\n")).toContain("SessionStart hook is not registered");
    // The launcher no longer writes a face file anywhere near the repo.
    await expect(access(join(repo, "codex-AGENTS.md"))).rejects.toThrow();
  });

  it("does not let an unreadable hooks.json block or misreport the launch", async () => {
    const repo = await setupInitedRepo();
    const hooksPath = join(repo, "hooks.json");
    await writeFile(hooksPath, "{ not json");
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    let exitCode = -1;
    try {
      exitCode = await runCodex(
        [],
        { cwd: repo, snapshot: false },
        {
          runner: makeFakeRunner({ exit_code: 0 }),
          now: () => FIXED_DATE,
          resolveCodexCommand: codexResolve,
          codexHooksPath: hooksPath,
        },
      );
    } finally {
      spy.mockRestore();
    }
    expect(exitCode).toBe(0);
    expect(logs.join("\n")).not.toContain("SessionStart hook");
  });

  it("registers a `codex` subcommand under `run`", () => {
    const program = new Command();
    registerRunCommand(program);
    const run = program.commands.find((c) => c.name() === "run");
    const subs = run?.commands.map((c) => c.name()) ?? [];
    expect(subs).toEqual(expect.arrayContaining(["claude-code", "codex"]));
  });
});

describe("runCodex pre-spawn: trust of the registered SessionStart hook", () => {
  const codexResolve = async (): Promise<{ command: string }> => ({ command: "codex" });

  async function launchWith(hooksPath: string, configPath: string): Promise<string[]> {
    const repo = await setupInitedRepo();
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    try {
      await runCodex(
        [],
        { cwd: repo, snapshot: false },
        {
          runner: makeFakeRunner({ exit_code: 0 }),
          now: () => FIXED_DATE,
          resolveCodexCommand: codexResolve,
          codexHooksPath: hooksPath,
          codexConfigPath: configPath,
        },
      );
    } finally {
      spy.mockRestore();
    }
    return logs;
  }

  it("says the hook is registered but not trusted when Codex holds no trust record", async () => {
    const repo = getTmpRepo();
    const hooksPath = join(repo, "hooks.json");
    const { hooksFile } = upsertSessionStartHook(
      undefined,
      "node /x/packages/cli/dist/index.js hook session-start",
    );
    await writeFile(hooksPath, `${JSON.stringify(hooksFile, null, 2)}\n`);
    const logs = await launchWith(hooksPath, join(repo, "no-config.toml"));
    expect(logs.join("\n")).toContain("registered but not yet trusted");
  });

  it("stays quiet when Codex's trust record matches the installed handler", async () => {
    const repo = getTmpRepo();
    const hooksPath = join(repo, "hooks.json");
    const configPath = join(repo, "config.toml");
    const { hooksFile } = upsertSessionStartHook(
      undefined,
      "node /x/packages/cli/dist/index.js hook session-start",
    );
    await writeFile(hooksPath, `${JSON.stringify(hooksFile, null, 2)}\n`);
    const groups = (
      hooksFile.hooks as {
        SessionStart: Array<{ matcher: string; hooks: Array<Record<string, unknown>> }>;
      }
    ).SessionStart;
    const handler = groups[0]?.hooks[0];
    if (handler === undefined) throw new Error("fixture");
    const fields = commandHandlerFields(handler);
    if (fields === null) throw new Error("fixture");
    const hash = computeCodexHookIdentityHash({
      eventKey: "session_start",
      matcher: groups[0]?.matcher,
      handler: fields,
    });
    await writeFile(
      configPath,
      `[hooks.state."${codexHookStateKey(hooksPath, "session_start", 0, 0)}"]\ntrusted_hash = "${hash}"\n`,
    );
    const logs = await launchWith(hooksPath, configPath);
    expect(logs.join("\n")).not.toContain("SessionStart hook");
  });
});

describe("basou run from a workspace view", () => {
  it("refuses, saying the directory is a view, and records nothing", async () => {
    const repo = await setupInitedRepo();
    const view = await mkdtemp(join(tmpdir(), "basou-run-view-"));
    try {
      await symlink(repo, join(view, "fixture-planning"));
      const runner = makeFakeRunner({ exit_code: 0 });
      await expect(
        runClaudeCode(
          [],
          { cwd: view, snapshot: false },
          { runner, now: () => FIXED_DATE, resolveCommand: okResolve },
        ),
      ).rejects.toThrow(
        "Not a git repository: this is a workspace view (it links fixture-planning). Run 'basou run' inside a repository instead.",
      );
      expect(await readdir(basouPaths(repo).sessions)).toEqual([]);
    } finally {
      await rm(view, { recursive: true, force: true });
    }
  });
});
