import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  basouPaths,
  createManifest,
  ensureBasouDirectory,
  readSessionYaml,
  writeManifest,
} from "@basou/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRefreshWatch, scanSourceLogs, scansEqual, type WatchDeps } from "./refresh-watch.js";

const execFileAsync = promisify(execFile);
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };
const FIXED_WS_ID = "ws_01HXABCDEF1234567890ABCDEF" as const;
const FIXED_DATE = new Date("2026-05-09T03:00:00.000Z");

let tmpRepo: string | undefined;
let claudeRoot: string | undefined;
let codexRoot: string | undefined;

beforeEach(async () => {
  tmpRepo = await mkdtemp(join(tmpdir(), "basou-watch-test-"));
  claudeRoot = await mkdtemp(join(tmpdir(), "basou-watch-claude-"));
  codexRoot = await mkdtemp(join(tmpdir(), "basou-watch-codex-"));
  await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], { cwd: tmpRepo, env: ENV });
});

afterEach(async () => {
  for (const dir of [tmpRepo, claudeRoot, codexRoot]) {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
  tmpRepo = undefined;
  claudeRoot = undefined;
  codexRoot = undefined;
  vi.restoreAllMocks();
});

function getClaudeRoot(): string {
  if (claudeRoot === undefined) throw new Error("claudeRoot not initialized");
  return claudeRoot;
}
function getCodexRoot(): string {
  if (codexRoot === undefined) throw new Error("codexRoot not initialized");
  return codexRoot;
}

async function setupRepo(sourceRoots?: string[]): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  const repo = await realpath(tmpRepo as string);
  const paths = await ensureBasouDirectory(repo);
  await writeManifest(
    paths,
    createManifest({
      workspaceName: "fixture-ws",
      now: FIXED_DATE,
      workspaceId: FIXED_WS_ID,
      ...(sourceRoots ? { sourceRoots } : {}),
    }),
  );
  return repo;
}

async function writeCodexRolloutAt(cwd: string, id: string): Promise<void> {
  const dir = join(getCodexRoot(), "2026", "05", "10");
  await mkdir(dir, { recursive: true });
  const records = [
    {
      type: "session_meta",
      timestamp: "2026-05-10T00:00:00.000Z",
      payload: { id, cwd, timestamp: "2026-05-10T00:00:00.000Z" },
    },
    {
      type: "response_item",
      timestamp: "2026-05-10T00:00:01.000Z",
      payload: {
        type: "function_call",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "ls", workdir: cwd }),
        call_id: "c1",
      },
    },
    {
      type: "response_item",
      timestamp: "2026-05-10T00:00:02.000Z",
      payload: {
        type: "function_call_output",
        call_id: "c1",
        output: "Wall time: 0.1000 seconds\nProcess exited with code 0\n",
      },
    },
  ];
  await writeFile(
    join(dir, `rollout-${id}.jsonl`),
    records.map((r) => JSON.stringify(r)).join("\n"),
  );
}

async function codexSessionIds(repo: string): Promise<string[]> {
  const paths = basouPaths(repo);
  let dirs: string[];
  try {
    dirs = await readdir(paths.sessions);
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const dir of dirs) {
    const session = await readSessionYaml(paths, dir);
    if (session.session.source.kind === "codex-import") {
      const ext = session.session.source.external_id;
      if (typeof ext === "string") ids.push(ext);
    }
  }
  return ids.sort();
}

/** Re-write a rollout with one extra exec_command so its byte size grows. */
async function writeGrownCodexRolloutAt(cwd: string, id: string): Promise<void> {
  const dir = join(getCodexRoot(), "2026", "05", "10");
  await mkdir(dir, { recursive: true });
  const records = [
    {
      type: "session_meta",
      timestamp: "2026-05-10T00:00:00.000Z",
      payload: { id, cwd, timestamp: "2026-05-10T00:00:00.000Z" },
    },
    {
      type: "response_item",
      timestamp: "2026-05-10T00:00:01.000Z",
      payload: {
        type: "function_call",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "ls", workdir: cwd }),
        call_id: "c1",
      },
    },
    {
      type: "response_item",
      timestamp: "2026-05-10T00:00:02.000Z",
      payload: {
        type: "function_call_output",
        call_id: "c1",
        output: "Wall time: 0.1000 seconds\nProcess exited with code 0\n",
      },
    },
    {
      type: "response_item",
      timestamp: "2026-05-10T00:00:03.000Z",
      payload: {
        type: "function_call",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "npm test", workdir: cwd }),
        call_id: "c2",
      },
    },
    {
      type: "response_item",
      timestamp: "2026-05-10T00:00:04.000Z",
      payload: {
        type: "function_call_output",
        call_id: "c2",
        output: "Wall time: 0.2000 seconds\nProcess exited with code 0\n",
      },
    },
  ];
  await writeFile(
    join(dir, `rollout-${id}.jsonl`),
    records.map((r) => JSON.stringify(r)).join("\n"),
  );
}

/** Total command_executed events across the workspace's codex-import sessions. */
async function commandEventCount(repo: string): Promise<number> {
  const paths = basouPaths(repo);
  const { readFile } = await import("node:fs/promises");
  let dirs: string[];
  try {
    dirs = await readdir(paths.sessions);
  } catch {
    return 0;
  }
  let count = 0;
  for (const dir of dirs) {
    const session = await readSessionYaml(paths, dir);
    if (session.session.source.kind !== "codex-import") continue;
    const body = await readFile(join(paths.sessions, dir, "events.jsonl"), "utf8");
    count += body.split("\n").filter((l) => l.includes('"command_executed"')).length;
  }
  return count;
}

/**
 * A fake `sleep` that runs one scripted step per cycle, then aborts when the
 * steps run out (so the watcher loop terminates deterministically).
 */
function scriptedSleep(
  controller: AbortController,
  steps: Array<() => Promise<void> | void>,
): WatchDeps["sleep"] {
  let i = 0;
  return async () => {
    const step = steps[i];
    i += 1;
    if (step) {
      await step();
    } else {
      controller.abort();
    }
  };
}

function watchDeps(
  repo: string,
  controller: AbortController,
  sleep: WatchDeps["sleep"],
): WatchDeps {
  const logs: string[] = [];
  const deps: WatchDeps = {
    ctx: { cwd: repo, claudeProjectsDir: getClaudeRoot(), codexSessionsDir: getCodexRoot() },
    paths: basouPaths(repo),
    intervalMs: 1000,
    importOptions: {},
    now: () => FIXED_DATE,
    signal: controller.signal,
    sleep,
    log: (line) => logs.push(line),
  };
  (deps as WatchDeps & { logs: string[] }).logs = logs;
  return deps;
}

describe("scanSourceLogs / scansEqual", () => {
  it("collects *.jsonl signatures and tolerates a missing root", async () => {
    await writeCodexRolloutAt("/some/proj", "c1");
    const scan = await scanSourceLogs([getCodexRoot(), join(getCodexRoot(), "does-not-exist")]);
    expect(scan.size).toBe(1);
    expect([...scan.keys()][0]?.endsWith("rollout-c1.jsonl")).toBe(true);
  });

  it("collects a compressed Codex rollout too, and no other compressed file", async () => {
    const dir = join(getCodexRoot(), "2026", "05", "11");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "rollout-c2.jsonl.zst"), "compressed");
    await writeFile(join(dir, "notes.zst"), "not a rollout");
    await writeFile(join(dir, "rollout-c3.zst"), "not a rollout either");
    const scan = await scanSourceLogs([getCodexRoot()]);
    expect([...scan.keys()].map((k) => k.slice(dir.length + 1))).toEqual(["rollout-c2.jsonl.zst"]);
  });

  it("treats a root that is a file (ENOTDIR) as empty, not an error", async () => {
    const file = join(getCodexRoot(), "not-a-dir");
    await writeFile(file, "x");
    const scan = await scanSourceLogs([file]);
    expect(scan.size).toBe(0);
  });

  it("scansEqual is true for identical scans and false after growth", async () => {
    await writeCodexRolloutAt("/some/proj", "c1");
    const a = await scanSourceLogs([getCodexRoot()]);
    const b = await scanSourceLogs([getCodexRoot()]);
    expect(scansEqual(a, b)).toBe(true);
    // Append to the file -> size changes -> not equal.
    const file = join(getCodexRoot(), "2026", "05", "10", "rollout-c1.jsonl");
    await writeFile(file, "x".repeat(10), { flag: "a" });
    const c = await scanSourceLogs([getCodexRoot()]);
    expect(scansEqual(a, c)).toBe(false);
  });
});

describe("runRefreshWatch", () => {
  it("imports a session only once its log has settled (stable for one poll)", async () => {
    const repo = await setupRepo();
    const controller = new AbortController();
    // Cycle 1: a new rollout appears (not yet stable -> skipped).
    // Cycle 2: unchanged (settled) -> imported. Cycle 3: no step -> abort.
    const sleep = scriptedSleep(controller, [
      async () => writeCodexRolloutAt(repo, "c-settle"),
      // Before the settle cycle: the just-appeared rollout must NOT be imported
      // yet (it was not stable for a full poll). This guards against a watcher
      // that imports on first sighting.
      async () => expect(await codexSessionIds(repo)).toEqual([]),
    ]);
    const deps = watchDeps(repo, controller, sleep);

    await runRefreshWatch(deps);

    expect(await codexSessionIds(repo)).toEqual(["c-settle"]);
    const logs = (deps as WatchDeps & { logs: string[] }).logs;
    expect(logs.some((l) => l.includes("refreshed:") && l.includes("codex +1"))).toBe(true);
    expect(logs[logs.length - 1]).toBe("watch stopped");
  });

  it("does not regenerate when a change imports nothing relevant (no churn)", async () => {
    // Manifest scopes to the repo only; an unrelated-cwd rollout must not import.
    const repo = await setupRepo(["."]);
    const controller = new AbortController();
    const sleep = scriptedSleep(controller, [
      async () => writeCodexRolloutAt("/unrelated/project", "c-other"),
      () => {},
    ]);
    const deps = watchDeps(repo, controller, sleep);

    await runRefreshWatch(deps);

    expect(await codexSessionIds(repo)).toEqual([]);
    const logs = (deps as WatchDeps & { logs: string[] }).logs;
    // Only the initial catch-up regenerates (and logs one "refreshed:" line).
    // The steady-state cycle triggered by the unrelated change imported 0, so it
    // regenerated nothing and added NO further "refreshed:" line (no churn).
    const refreshed = logs.filter((l) => l.includes("refreshed:"));
    expect(refreshed).toHaveLength(1);
    expect(logs[logs.length - 1]).toBe("watch stopped");
  });

  it("re-imports a grown already-imported session and regenerates", async () => {
    const repo = await setupRepo();
    await writeCodexRolloutAt(repo, "c-grow"); // imported by the initial catch-up
    const controller = new AbortController();
    // Cycle 1: the rollout grows (not yet stable -> skipped).
    // Cycle 2: unchanged (settled) -> re-imported in place + regenerated.
    const sleep = scriptedSleep(controller, [
      async () => writeGrownCodexRolloutAt(repo, "c-grow"),
      () => {},
    ]);
    const deps = watchDeps(repo, controller, sleep);

    await runRefreshWatch(deps);

    // Same session (external id unchanged), now carrying the extra command.
    expect(await codexSessionIds(repo)).toEqual(["c-grow"]);
    expect(await commandEventCount(repo)).toBe(2);
    const logs = (deps as WatchDeps & { logs: string[] }).logs;
    // Two "refreshed:" lines: the initial catch-up and the re-import cycle.
    expect(logs.filter((l) => l.includes("refreshed:"))).toHaveLength(2);
    // The re-import cycle reports a re-imported (not freshly imported) session.
    expect(logs.some((l) => l.includes("codex +0 ~1"))).toBe(true);
    expect(logs[logs.length - 1]).toBe("watch stopped");
  });

  it("exits cleanly on the first abort with a 'watch stopped' line", async () => {
    const repo = await setupRepo();
    const controller = new AbortController();
    const sleep = scriptedSleep(controller, []); // abort on the first sleep
    const deps = watchDeps(repo, controller, sleep);

    await runRefreshWatch(deps);

    const logs = (deps as WatchDeps & { logs: string[] }).logs;
    expect(logs[0]).toContain("watching");
    expect(logs[logs.length - 1]).toBe("watch stopped");
  });
});

// POSIX only: creating a symlink needs privileges on Windows.
describe.skipIf(process.platform === "win32")("runRefreshWatch with an unsafe task store", () => {
  async function linkTasksOut(repo: string): Promise<void> {
    const tasks = basouPaths(repo).tasks;
    const outside = join(repo, "moved-tasks");
    await mkdir(tasks, { recursive: true });
    await rename(tasks, outside);
    await symlink(outside, tasks);
  }

  it("fails the initial catch-up before importing anything", async () => {
    const repo = await setupRepo();
    await writeCodexRolloutAt(repo, "c-refused");
    await linkTasksOut(repo);
    const controller = new AbortController();
    const deps = watchDeps(repo, controller, scriptedSleep(controller, []));

    await expect(runRefreshWatch(deps)).rejects.toThrow(
      ".basou/tasks is a symlink; refusing to operate",
    );
    expect(await codexSessionIds(repo)).toEqual([]);
  });

  it("skips a cycle before importing, and logs the refusal", async () => {
    const repo = await setupRepo();
    const controller = new AbortController();
    // Cycle 1: the store is swapped and a rollout appears (not yet stable).
    // Cycle 2: settled, so the cycle would import: it is refused instead.
    const sleep = scriptedSleep(controller, [
      async () => {
        await linkTasksOut(repo);
        await writeCodexRolloutAt(repo, "c-refused");
      },
      () => {},
    ]);
    const deps = watchDeps(repo, controller, sleep);

    await runRefreshWatch(deps);

    expect(await codexSessionIds(repo)).toEqual([]);
    const logs = (deps as WatchDeps & { logs: string[] }).logs;
    expect(
      logs.some((l) =>
        l.endsWith("refresh cycle skipped: .basou/tasks is a symlink; refusing to operate"),
      ),
    ).toBe(true);
  });
});

// POSIX only: creating a symlink needs privileges on Windows.
describe.skipIf(process.platform === "win32")("runRefreshWatch with an unsafe lock store", () => {
  // No source logs at all, so neither adapter reaches the import's own check:
  // only the check before the imports stops the catch-up.
  it("fails the initial catch-up even with nothing to import", async () => {
    const repo = await setupRepo();
    await rm(getClaudeRoot(), { recursive: true, force: true });
    await rm(getCodexRoot(), { recursive: true, force: true });
    const locks = basouPaths(repo).locks;
    const outside = join(repo, "moved-locks");
    await mkdir(locks, { recursive: true });
    await rename(locks, outside);
    await symlink(outside, locks);
    const controller = new AbortController();
    const deps = watchDeps(repo, controller, scriptedSleep(controller, []));

    await expect(runRefreshWatch(deps)).rejects.toThrow(
      ".basou/locks is a symlink; refusing to operate",
    );
    expect(await readdir(outside)).toEqual([]);
  });
});
