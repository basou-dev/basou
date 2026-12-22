import { execFile, execFileSync } from "node:child_process";
import {
  access,
  cp,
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
import { request as httpRequest } from "node:http";
import { devNull, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import {
  basouPaths,
  boardPageStrings,
  createManifest,
  displayPath,
  displayProse,
  ensureBasouDirectory,
  type RepoEntry,
  writeManifest,
} from "@basou/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOARD_HTML } from "../lib/board-ui.js";
import { startViewServer, type ViewServerHandle } from "../lib/view-server.js";
import { VIEW_HTML } from "../lib/view-ui.js";
import { doRunBoardMeasure, doRunBoardRecord, measureLiveBoard } from "./board.js";
import {
  doRunView,
  registerViewCommand,
  runView,
  sharedWhileRunning,
  type ViewContext,
  type ViewOptions,
} from "./view.js";

const execFileAsync = promisify(execFile);

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };
const FIXED_WS_ID = "ws_01HXABCDEF1234567890ABCDEF" as const;
const FIXED_DATE = new Date("2026-05-09T03:00:00.000Z");

let tmpRepo: string | undefined;
let codexRoot: string | undefined;
let claudeRoot: string | undefined;

beforeEach(async () => {
  tmpRepo = await mkdtemp(join(tmpdir(), "basou-view-test-"));
  codexRoot = await mkdtemp(join(tmpdir(), "basou-view-codex-"));
  claudeRoot = await mkdtemp(join(tmpdir(), "basou-view-claude-"));
  await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], { cwd: tmpRepo, env: ENV });
  await execFileAsync("git", ["config", "user.email", "t@e.com"], { cwd: tmpRepo, env: ENV });
  await execFileAsync("git", ["config", "user.name", "t"], { cwd: tmpRepo, env: ENV });
});

afterEach(async () => {
  for (const dir of [tmpRepo, codexRoot, claudeRoot]) {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
  tmpRepo = undefined;
  codexRoot = undefined;
  claudeRoot = undefined;
  process.exitCode = 0;
  vi.restoreAllMocks();
});

function getCodexRoot(): string {
  if (codexRoot === undefined) throw new Error("codexRoot not initialized");
  return codexRoot;
}

function getClaudeRoot(): string {
  if (claudeRoot === undefined) throw new Error("claudeRoot not initialized");
  return claudeRoot;
}

/**
 * The adapter roots every portfolio `--check` test must inject. The
 * capture-coverage report scans the native log trees, so without these it
 * would walk the developer's real ~/.claude and ~/.codex and its output would
 * depend on the machine it runs on.
 */
function hermeticLogRoots(): Pick<ViewContext, "claudeProjectsDir" | "codexSessionsDir"> {
  return { claudeProjectsDir: getClaudeRoot(), codexSessionsDir: getCodexRoot() };
}

async function setupInitedRepo(): Promise<string> {
  const repo = await realpath(tmpRepo as string);
  const paths = await ensureBasouDirectory(repo);
  const manifest = createManifest({
    workspaceName: "view-ws",
    now: FIXED_DATE,
    workspaceId: FIXED_WS_ID,
  });
  await writeManifest(paths, manifest);
  return repo;
}

const ARCHIVED_TASK_ID = "task_01HXABCDEF1234567890ABCDEF" as const;
const WS_ID_A = "ws_01HXABCDEF1234567890ABCDEF" as const;
const WS_ID_B = "ws_01HXABCDEF1234567890ABCDEG" as const;

/** Initialize a `.basou/` workspace at an arbitrary dir (no git), for portfolio tests. */
async function initWorkspaceAt(root: string, id: string, name: string): Promise<string> {
  const real = await realpath(root);
  const paths = await ensureBasouDirectory(real);
  await writeManifest(
    paths,
    createManifest({ workspaceName: name, now: FIXED_DATE, workspaceId: id as typeof WS_ID_A }),
  );
  return real;
}

async function writeCodexRollout(repo: string): Promise<void> {
  const dir = join(getCodexRoot(), "2026", "05", "10");
  await mkdir(dir, { recursive: true });
  const records = [
    {
      type: "session_meta",
      timestamp: "2026-05-10T00:00:00.000Z",
      payload: { id: "cx-1", cwd: repo, timestamp: "2026-05-10T00:00:00.000Z" },
    },
    {
      type: "response_item",
      timestamp: "2026-05-10T00:00:01.000Z",
      payload: {
        type: "function_call",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "ls", workdir: repo }),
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
    join(dir, "rollout-cx-1.jsonl"),
    records.map((r) => JSON.stringify(r)).join("\n"),
  );
}

/** Start the view server on an ephemeral port, run `body`, then shut it down. */
async function withServer(
  repo: string,
  extra: Partial<ViewContext>,
  body: (handle: ViewServerHandle) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  let handle: ViewServerHandle | undefined;
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const ctx: ViewContext = {
    cwd: repo,
    signal: controller.signal,
    openBrowser: () => {},
    codexSessionsDir: getCodexRoot(),
    onListening: (h) => {
      handle = h;
      markReady();
    },
    ...extra,
  };
  vi.spyOn(console, "log").mockImplementation(() => {});
  const running = doRunView({ port: 0 }, ctx);
  await ready;
  try {
    if (handle === undefined) throw new Error("server never listened");
    await body(handle);
  } finally {
    controller.abort();
    await running;
  }
}

/** Start the view server in portfolio mode over the given workspace paths. */
async function withPortfolioServer(
  workspacePaths: string[],
  extra: Partial<ViewContext>,
  body: (handle: ViewServerHandle) => Promise<void>,
  opts: Partial<ViewOptions> = {},
): Promise<void> {
  const controller = new AbortController();
  let handle: ViewServerHandle | undefined;
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const ctx: ViewContext = {
    cwd: workspacePaths[0] ?? tmpdir(),
    signal: controller.signal,
    openBrowser: () => {},
    codexSessionsDir: getCodexRoot(),
    onListening: (h) => {
      handle = h;
      markReady();
    },
    ...extra,
  };
  vi.spyOn(console, "log").mockImplementation(() => {});
  const running = doRunView({ port: 0, workspace: workspacePaths, ...opts }, ctx);
  await ready;
  try {
    if (handle === undefined) throw new Error("server never listened");
    await body(handle);
  } finally {
    controller.abort();
    await running;
  }
}

async function getJson(
  handle: ViewServerHandle,
  path: string,
): Promise<{ status: number; data: unknown }> {
  const res = await fetch(handle.url + path);
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function postJson(
  handle: ViewServerHandle,
  path: string,
  bodyObj: unknown,
): Promise<{ status: number; data: unknown }> {
  const res = await fetch(handle.url + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(bodyObj ?? {}),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

/** Raw request so tests can set otherwise-forbidden headers (Host / Origin) and methods. */
function raw(
  port: number,
  opts: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: opts.headers ?? {},
      },
      (res) => {
        let data = "";
        res.on("data", (c) => {
          data += String(c);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

describe("basou view server", () => {
  it("serves overview JSON for an inited workspace", async () => {
    const repo = await setupInitedRepo();
    await withServer(repo, {}, async (handle) => {
      const { status, data } = await getJson(handle, "/api/overview");
      expect(status).toBe(200);
      const d = data as { initialized: boolean; repoRoot: string; counts: { sessions: number } };
      expect(d.initialized).toBe(true);
      expect(d.repoRoot).toBe(repo);
      expect(d.counts.sessions).toBe(0);
    });
  });

  it("overview lists roster repos with live-derived clickable git links (nothing stored)", async () => {
    const repo = await realpath(tmpRepo as string);
    const paths = await ensureBasouDirectory(repo);
    const manifest = {
      ...createManifest({ workspaceName: "view-ws", now: FIXED_DATE, workspaceId: FIXED_WS_ID }),
      repos: [
        { path: ".", visibility: "private" as const },
        { path: "../site", visibility: "public" as const },
        { path: "../local-only" },
      ],
    };
    await writeManifest(paths, manifest);

    // Inject a deterministic live resolver: no real git remotes needed, and it
    // proves the URL is derived at request time (never read from the manifest).
    const remoteUrlOf = async (repoRoot: string): Promise<string | undefined> => {
      if (repoRoot === repo) return "git@github.com:org/app.git";
      if (repoRoot.endsWith("/site")) return "https://gitlab.com/org/site.git";
      return undefined; // local-only repo => no link
    };

    await withServer(repo, { remoteUrlOf }, async (handle) => {
      const { status, data } = await getJson(handle, "/api/overview");
      expect(status).toBe(200);
      const { repos } = data as {
        repos: Array<{ name: string; path: string; url?: string; visibility?: string }>;
      };
      expect(repos).toEqual([
        {
          name: basename(repo),
          path: ".",
          url: "https://github.com/org/app",
          visibility: "private",
        },
        { name: "site", path: "../site", url: "https://gitlab.com/org/site", visibility: "public" },
        { name: "local-only", path: "../local-only" },
      ]);
    });
  });

  it("serves the HTML page at /", async () => {
    const repo = await setupInitedRepo();
    await withServer(repo, {}, async (handle) => {
      const res = await fetch(`${handle.url}/`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(await res.text()).toContain("basou view");
    });
  });

  it("lists sessions (empty, then after an import)", async () => {
    const repo = await setupInitedRepo();
    await writeCodexRollout(repo);
    await withServer(repo, {}, async (handle) => {
      const empty = await getJson(handle, "/api/sessions");
      expect((empty.data as { sessions: unknown[] }).sessions).toHaveLength(0);

      const imp = await postJson(handle, "/api/import/codex", {});
      expect(imp.status).toBe(200);
      expect((imp.data as { importedCount: number }).importedCount).toBe(1);

      const after = await getJson(handle, "/api/sessions");
      const sessions = (
        after.data as { sessions: Array<{ sessionId: string; sourceKind: string }> }
      ).sessions;
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.sourceKind).toBe("codex-import");

      const detail = await getJson(
        handle,
        `/api/sessions/${(sessions[0] as { sessionId: string }).sessionId}`,
      );
      const events = (detail.data as { events: Array<{ type: string }> }).events;
      expect(events.some((e) => e.type === "command_executed")).toBe(true);

      const missing = await getJson(handle, "/api/sessions/ses_doesnotexist");
      expect(missing.status).toBe(404);

      // A copy whose name is not a session id is not served as a session.
      const id = (sessions[0] as { sessionId: string }).sessionId;
      const sessionsDir = join(repo, ".basou", "sessions");
      await cp(join(sessionsDir, id), join(sessionsDir, `${id}.bak`), { recursive: true });
      const copy = await getJson(handle, `/api/sessions/${id}.bak`);
      expect(copy.status).toBe(404);
    });
  });

  // POSIX only: creating a symlink needs privileges on Windows.
  it.skipIf(process.platform === "win32")(
    "does not serve a session whose entry is a symlink or a file, and says why",
    async () => {
      const repo = await setupInitedRepo();
      await writeCodexRollout(repo);
      await withServer(repo, {}, async (handle) => {
        await postJson(handle, "/api/import/codex", {});
        const listed = await getJson(handle, "/api/sessions");
        const id = (listed.data as { sessions: Array<{ sessionId: string }> }).sessions[0]
          ?.sessionId as string;
        const sessionsDir = join(repo, ".basou", "sessions");
        await rename(join(sessionsDir, id), join(repo, "moved-session"));
        await symlink(join(repo, "moved-session"), join(sessionsDir, id));
        const detail = await getJson(handle, `/api/sessions/${id}`);
        expect(detail).toEqual({
          status: 404,
          data: {
            error: `Session ${id} is not a directory; a symlink or a file there is not followed`,
          },
        });
        // A file at the name answers the same way.
        await rm(join(sessionsDir, id));
        await writeFile(join(sessionsDir, id), "");
        expect(await getJson(handle, `/api/sessions/${id}`)).toEqual(detail);
      });
    },
  );

  // POSIX only: symlinks need privileges on Windows, and it has no mkfifo.
  it.skipIf(process.platform === "win32")(
    "does not serve a session whose session.yaml is not a regular file, and shows one whose events.jsonl is not without its events",
    async () => {
      const repo = await setupInitedRepo();
      await writeCodexRollout(repo);
      await withServer(repo, {}, async (handle) => {
        await postJson(handle, "/api/import/codex", {});
        const listed = await getJson(handle, "/api/sessions");
        const id = (listed.data as { sessions: Array<{ sessionId: string }> }).sessions[0]
          ?.sessionId as string;
        const sessionDir = join(repo, ".basou", "sessions", id);
        const yaml = join(sessionDir, "session.yaml");
        await rename(yaml, join(repo, "moved-session.yaml"));
        await symlink(join(repo, "moved-session.yaml"), yaml);
        expect(await getJson(handle, `/api/sessions/${id}`)).toEqual({
          status: 404,
          data: {
            error: `session.yaml of session ${id} is not a regular file; a symlink or anything else there is not followed`,
          },
        });
        // Back in place, with a FIFO at events.jsonl instead: the session is
        // shown, its timeline empty and marked degraded, and nothing blocks.
        await rm(yaml);
        await rename(join(repo, "moved-session.yaml"), yaml);
        await rm(join(sessionDir, "events.jsonl"));
        execFileSync("mkfifo", [join(sessionDir, "events.jsonl")]);
        const detail = await getJson(handle, `/api/sessions/${id}`);
        expect(detail.status).toBe(200);
        expect(detail.data).toMatchObject({ events: [], degraded: true });
      });
    },
  );

  it("serves work stats", async () => {
    const repo = await setupInitedRepo();
    await writeCodexRollout(repo);
    await withServer(repo, {}, async (handle) => {
      await postJson(handle, "/api/import/codex", {});
      const { status, data } = await getJson(handle, "/api/stats");
      expect(status).toBe(200);
      const d = data as { totals: { sessionCount: number }; bySource: unknown[] };
      expect(d.totals.sessionCount).toBe(1);
      expect(d.bySource).toHaveLength(1);
    });
  });

  it("regenerates handoff via POST and writes the marked-up file", async () => {
    const repo = await setupInitedRepo();
    await withServer(repo, {}, async (handle) => {
      const res = await postJson(handle, "/api/handoff/generate", {});
      expect(res.status).toBe(200);
      expect(typeof (res.data as { sessionCount: number }).sessionCount).toBe("number");
      const body = await readFile(basouPaths(repo).files.handoff, "utf8");
      expect(body).toContain("BASOU:GENERATED");
    });
  });

  it("runs the aggregate refresh", async () => {
    const repo = await setupInitedRepo();
    await writeCodexRollout(repo);
    await withServer(repo, {}, async (handle) => {
      const res = await postJson(handle, "/api/refresh", {});
      expect(res.status).toBe(200);
      const d = res.data as { codex: { status: string }; handoff: { status: string } };
      expect(d.codex.status).toBe("ran");
      expect(d.handoff.status).toBe("generated");
      await expect(access(basouPaths(repo).files.handoff)).resolves.toBeUndefined();
    });
  });

  it("rejects a foreign Host, a cross Origin, bad method, unknown path, and bad JSON", async () => {
    const repo = await setupInitedRepo();
    await withServer(repo, {}, async (handle) => {
      const badHost = await raw(handle.port, {
        path: "/api/overview",
        headers: { Host: "evil.example" },
      });
      expect(badHost.status).toBe(403);

      const badOrigin = await raw(handle.port, {
        method: "POST",
        path: "/api/handoff/generate",
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: "http://evil.example",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(badOrigin.status).toBe(403);

      const badMethod = await raw(handle.port, {
        method: "PUT",
        path: "/api/overview",
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      expect(badMethod.status).toBe(405);

      const notFound = await raw(handle.port, {
        path: "/api/nope",
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      expect(notFound.status).toBe(404);

      const badJson = await raw(handle.port, {
        method: "POST",
        path: "/api/refresh",
        headers: { Host: `127.0.0.1:${handle.port}`, "Content-Type": "application/json" },
        body: "{not json",
      });
      expect(badJson.status).toBe(400);
    });
  });

  it("blocks percent-encoded path traversal in session / task ids", async () => {
    const repo = await setupInitedRepo();
    await withServer(repo, {}, async (handle) => {
      const host = `127.0.0.1:${handle.port}`;
      // %2e%2e%2f decodes to "../"; it must not escape the storage root.
      const task = await raw(handle.port, {
        path: "/api/tasks/%2e%2e%2f%2e%2e%2fREADME",
        headers: { Host: host },
      });
      expect(task.status).toBe(404);
      const session = await raw(handle.port, {
        path: "/api/sessions/%2e%2e%2f%2e%2e%2fpackage",
        headers: { Host: host },
      });
      expect(session.status).toBe(404);
    });
  });

  it("serves decisions from the on-disk file once generated", async () => {
    const repo = await setupInitedRepo();
    await withServer(repo, {}, async (handle) => {
      await postJson(handle, "/api/decisions/generate", {});
      const res = await getJson(handle, "/api/decisions");
      expect((res.data as { fromDisk: boolean }).fromDisk).toBe(true);
    });
  });
});

describe("basou view portfolio mode", () => {
  it("aggregates multiple workspaces (no git needed) and serves ws-scoped routes", async () => {
    const rawA = await mkdtemp(join(tmpdir(), "basou-pf-a-"));
    const rawB = await mkdtemp(join(tmpdir(), "basou-pf-b-"));
    try {
      const wsA = await initWorkspaceAt(rawA, WS_ID_A, "alpha");
      const wsB = await initWorkspaceAt(rawB, WS_ID_B, "beta");
      await withPortfolioServer([wsA, wsB], {}, async (handle) => {
        const { status, data } = await getJson(handle, "/api/portfolio");
        expect(status).toBe(200);
        const d = data as {
          mode: string;
          workspaces: Array<{
            key: string;
            label: string;
            initialized: boolean;
            sessionCount: number;
          }>;
        };
        expect(d.mode).toBe("portfolio");
        expect(d.workspaces).toHaveLength(2);
        expect(d.workspaces.map((w) => w.label).sort()).toEqual(["alpha", "beta"]);
        expect(d.workspaces.every((w) => w.initialized)).toBe(true);
        expect(d.workspaces.every((w) => w.sessionCount === 0)).toBe(true);

        // ws-scoped drill-in resolves the right workspace.
        const ov = await getJson(handle, `/api/ws/${WS_ID_A}/overview`);
        expect(ov.status).toBe(200);
        const o = ov.data as { initialized: boolean; repoRoot: string };
        expect(o.initialized).toBe(true);
        expect(o.repoRoot).toBe(wsA);

        // Unknown workspace key → 404 (the key is an allowlist lookup, never a path).
        const unknown = await getJson(handle, "/api/ws/ws_doesnotexist/overview");
        expect(unknown.status).toBe(404);

        // Flat routes still target the first workspace (single-mode compatibility).
        const flat = await getJson(handle, "/api/overview");
        expect((flat.data as { repoRoot: string }).repoRoot).toBe(wsA);
      });
    } finally {
      await rm(rawA, { recursive: true, force: true });
      await rm(rawB, { recursive: true, force: true });
    }
  });

  // Lifts the real function out of the served page and runs it. Asserting the
  // /api/portfolio payload alone left this unpinned: inverting the branch, or
  // replacing the label with garbage, kept the whole suite green.
  function liftTaskFlightLabel(): (w: Record<string, unknown>) => string {
    const marker = "function taskFlightLabel(w) {";
    const start = VIEW_HTML.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    let end = -1;
    for (let i = start + marker.length - 1; i < VIEW_HTML.length; i++) {
      const ch = VIEW_HTML[i];
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    expect(end).toBeGreaterThan(start);
    const src = VIEW_HTML.slice(start, end);
    return new Function(`${src}; return taskFlightLabel;`)() as (
      w: Record<string, unknown>,
    ) => string;
  }

  it("the card label distinguishes all three of the in-flight zeros", () => {
    const label = liftTaskFlightLabel();
    expect(label({ inFlightCount: 0, anyTaskEverRecorded: false, unreadableTaskCount: 0 })).toBe(
      "no tasks recorded",
    );
    expect(label({ inFlightCount: 0, anyTaskEverRecorded: true, unreadableTaskCount: 0 })).toBe(
      "in-flight 0",
    );
    expect(label({ inFlightCount: 2, anyTaskEverRecorded: true, unreadableTaskCount: 0 })).toBe(
      "in-flight 2",
    );
    // A store whose task files cannot be read: the count is not 0, it is unknown.
    expect(label({ inFlightCount: 0, anyTaskEverRecorded: true, unreadableTaskCount: 1 })).toBe(
      "in-flight unknown (1 unreadable)",
    );
  });

  it("an older card payload without the new fields degrades to the plain count", () => {
    // A page served to a stale client, or a card shape that predates the fields:
    // absent must read as the old behaviour, never as "no tasks recorded".
    const label = liftTaskFlightLabel();
    expect(label({ inFlightCount: 3 })).toBe("in-flight 3");
    expect(label({ inFlightCount: 0 })).toBe("in-flight 0");
  });

  it("the card's freshness badge says the updated sessions beside the uncaptured ones", () => {
    // measure's freshness reads "1 new, 1 updated"; the badge used to drop the
    // updated count whenever a session was uncaptured.
    const marker = "function stalenessBadge(st) {";
    const start = VIEW_HTML.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    let end = -1;
    for (let i = start + marker.length - 1; i < VIEW_HTML.length; i++) {
      const ch = VIEW_HTML[i];
      if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    expect(end).toBeGreaterThan(start);
    const badge = new Function(
      `function el(tag, attrs) { return attrs; } ${VIEW_HTML.slice(start, end)}; return stalenessBadge;`,
    )() as (st: Record<string, unknown>) => { text: string };
    const st = (newSessions: number, updatedSessions: number) => ({
      checked: true,
      unverifiableSessions: 0,
      newSessions,
      updatedSessions,
    });
    expect(badge(st(1, 1)).text).toBe("\u26a0 1 uncaptured, 1 updated \u2014 run refresh");
    expect(badge(st(2, 0)).text).toBe("\u26a0 2 uncaptured \u2014 run refresh");
    expect(badge(st(0, 3)).text).toBe("3 updated \u2014 run refresh");
    expect(badge(st(0, 0)).text).toBe("up to date");
  });

  it("tells a workspace that never recorded a task from one whose tasks are all done", async () => {
    // Two different zeros. `inFlightCount` reads 0 for both, which is the same
    // defect orient and handoff already fixed -- the card carries the third
    // state so it can say which zero it is.
    const rawA = await mkdtemp(join(tmpdir(), "basou-pf-zero-a-"));
    const rawB = await mkdtemp(join(tmpdir(), "basou-pf-zero-b-"));
    try {
      const never = await initWorkspaceAt(rawA, WS_ID_A, "never");
      const allDone = await initWorkspaceAt(rawB, WS_ID_B, "all-done");
      // An archived task: nothing in flight, but a task WAS recorded here.
      const archive = join(basouPaths(allDone).tasks, "archive");
      await mkdir(archive, { recursive: true });
      await writeFile(join(archive, `${ARCHIVED_TASK_ID}.md`), "# archived\n", "utf8");

      await withPortfolioServer([never, allDone], {}, async (handle) => {
        const { data } = await getJson(handle, "/api/portfolio");
        const d = data as {
          workspaces: Array<{
            label: string;
            inFlightCount: number;
            anyTaskEverRecorded: boolean;
            unreadableTaskCount: number;
          }>;
        };
        const byLabel = new Map(d.workspaces.map((w) => [w.label, w]));
        expect(byLabel.get("never")?.inFlightCount).toBe(0);
        expect(byLabel.get("all-done")?.inFlightCount).toBe(0);
        expect(byLabel.get("never")?.anyTaskEverRecorded).toBe(false);
        expect(byLabel.get("all-done")?.anyTaskEverRecorded).toBe(true);
        expect(byLabel.get("never")?.unreadableTaskCount).toBe(0);
        expect(byLabel.get("all-done")?.unreadableTaskCount).toBe(0);
      });
    } finally {
      await rm(rawA, { recursive: true, force: true });
      await rm(rawB, { recursive: true, force: true });
    }
  });

  it("surfaces an unreadable manifest as an error on the degraded card", async () => {
    const raw = await mkdtemp(join(tmpdir(), "basou-pf-corrupt-"));
    try {
      const ws = await realpath(raw);
      const paths = await ensureBasouDirectory(ws);
      await writeFile(paths.files.manifest, "::: not yaml :::\n");
      await withPortfolioServer([ws], {}, async (handle) => {
        const { data } = await getJson(handle, "/api/portfolio");
        const d = data as { workspaces: Array<{ initialized: boolean; error?: string }> };
        expect(d.workspaces).toHaveLength(1);
        expect(d.workspaces[0]?.initialized).toBe(false);
        expect(typeof d.workspaces[0]?.error).toBe("string");
      });
    } finally {
      await rm(raw, { recursive: true, force: true });
    }
  });

  it("shows an uninitialized path as a degraded card without failing the response", async () => {
    const raw = await mkdtemp(join(tmpdir(), "basou-pf-bare-"));
    try {
      const bare = await realpath(raw);
      await withPortfolioServer([bare], {}, async (handle) => {
        const { status, data } = await getJson(handle, "/api/portfolio");
        expect(status).toBe(200);
        const d = data as { workspaces: Array<{ initialized: boolean }> };
        expect(d.workspaces).toHaveLength(1);
        expect(d.workspaces[0]?.initialized).toBe(false);
      });
    } finally {
      await rm(raw, { recursive: true, force: true });
    }
  });
});

describe("basou view safety preflight", () => {
  // A planning workspace whose source_roots point at a sibling monitored repo
  // that already has a .basou footprint (the danger the preflight must catch).
  async function setupDangerousLayout(): Promise<{ root: string; ws: string }> {
    const root = await realpath(await mkdtemp(join(tmpdir(), "basou-pf-safety-")));
    const ws = join(root, "ws");
    const mon = join(root, "mon");
    await mkdir(join(mon, ".basou"), { recursive: true });
    const paths = await ensureBasouDirectory(ws);
    await writeManifest(
      paths,
      createManifest({ workspaceName: "ws", workspaceId: WS_ID_A, sourceRoots: ["../mon"] }),
    );
    return { root, ws };
  }

  it("--check reports danger and does not start a server", async () => {
    const { root, ws } = await setupDangerousLayout();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    let listened = false;
    try {
      await doRunView(
        { port: 0, workspace: [ws], check: true },
        {
          cwd: root,
          openBrowser: () => {},
          ...hermeticLogRoots(),
          onListening: () => {
            listened = true;
          },
        },
      );
      expect(listened).toBe(false);
      expect(process.exitCode).toBe(1);
      expect(logs.join("\n")).toContain("DANGER");
    } finally {
      process.exitCode = 0;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("--check reports capture coverage against the whole registry", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "basou-pf-coverage-")));
    await mkdir(join(root, "ws"), { recursive: true });
    await mkdir(join(root, "other"), { recursive: true });
    const ws = await initWorkspaceAt(join(root, "ws"), WS_ID_A, "ws");
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], { cwd: ws, env: ENV });
    // A SECOND registered workspace, so "no registered workspace imports this"
    // is distinguishable from "not the one workspace in the fixture".
    const other = await initWorkspaceAt(join(root, "other"), WS_ID_B, "other");
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], { cwd: other, env: ENV });
    const config = join(root, "portfolio.yaml");
    await writeFile(config, `version: 1\nworkspaces:\n  - path: ${ws}\n  - path: ${other}\n`);
    const stray = join(root, "unregistered");
    for (const [id, cwd] of [
      ["cx-ws", ws],
      ["cx-other", other],
      ["cx-out", stray],
    ]) {
      const dir = join(getCodexRoot(), "2026", "09", "07");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `rollout-${id}.jsonl`),
        `${JSON.stringify({ type: "session_meta", payload: { id, cwd } })}\n`,
      );
    }
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    try {
      await doRunView(
        { port: 0, portfolio: true, check: true },
        { cwd: root, openBrowser: () => {}, portfolioConfigPath: config, ...hermeticLogRoots() },
      );
      const out = logs.join("\n");
      // Both registered workspaces' rollouts are attributed; only the stray one
      // is a gap. A single-workspace fixture could not tell these apart.
      expect(out).toContain("Capture coverage: 1 of 3 source log(s)");
      expect(out).toContain(stray);
      expect(out).not.toContain(other);
      // Coverage is informational: only safety findings set the exit code.
      expect(process.exitCode).not.toBe(1);
    } finally {
      process.exitCode = 0;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("--check notes a declared folder that does not resolve, only for the whole registry, without setting the exit code", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "basou-pf-declared-")));
    const folder = join(root, "projects");
    await mkdir(join(folder, "app"), { recursive: true });
    await mkdir(join(folder, "other"), { recursive: true });
    const app = await initWorkspaceAt(join(folder, "app"), WS_ID_A, "app");
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], { cwd: app, env: ENV });
    await writeManifest(
      basouPaths(app),
      createManifest({
        workspaceName: "app",
        now: FIXED_DATE,
        workspaceId: WS_ID_A,
        sourceRoots: [".", ".."],
      }),
      { force: true },
    );
    // A second registered workspace inside the declared folder: it does not resolve.
    const other = await initWorkspaceAt(join(folder, "other"), WS_ID_B, "other");
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], { cwd: other, env: ENV });
    const config = join(root, "portfolio.yaml");
    await writeFile(config, `version: 1\nworkspaces:\n  - path: ${app}\n  - path: ${other}\n`);
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    try {
      await doRunView(
        { port: 0, portfolio: true, check: true },
        { cwd: root, openBrowser: () => {}, portfolioConfigPath: config, ...hermeticLogRoots() },
      );
      const out = logs.join("\n");
      expect(out).toContain("Declared folders outside git: 1 not resolved to a workspace");
      expect(out).toContain(`[note] ${folder}`);
      // A note is not a finding: the declared folder is no overlap, and the
      // note does not set the exit code.
      expect(out).toContain("Portfolio safety: OK");
      expect(process.exitCode).not.toBe(1);

      logs.length = 0;
      await doRunView(
        { port: 0, workspace: [app, other], check: true },
        { cwd: root, openBrowser: () => {}, ...hermeticLogRoots() },
      );
      expect(logs.join("\n")).not.toContain("Declared folders outside git");
    } finally {
      process.exitCode = 0;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("--check marks a directory near a workspace with a Codex session of the last seven days", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "basou-pf-near-")));
    // The fixture is under the OS temporary directory, which is left out.
    vi.stubEnv("TMPDIR", join(root, "no-temp"));
    const [ws, other] = [join(root, "ws"), join(root, "other")];
    for (const dir of [ws, other]) await execFileAsync("git", ["init", "-q", dir], { env: ENV });
    await initWorkspaceAt(ws, WS_ID_A, "ws");
    await initWorkspaceAt(other, WS_ID_B, "other");
    const config = join(root, "portfolio.yaml");
    await writeFile(config, `workspaces:\n  - path: ${ws}\n`);
    const dir = join(getCodexRoot(), "2026", "09", "07");
    await mkdir(dir, { recursive: true });
    const timestamp = "2026-09-07T00:00:00.000Z";
    const meta = { type: "session_meta", timestamp, payload: { id: "cx", cwd: other } };
    await writeFile(join(dir, "rollout-cx.jsonl"), `${JSON.stringify(meta)}\n`);
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    const at = async (now: string) => {
      logs.length = 0;
      await doRunView(
        { port: 0, portfolio: true, check: true },
        {
          cwd: root,
          openBrowser: () => {},
          portfolioConfigPath: config,
          nowProvider: () => new Date(now),
          ...hermeticLogRoots(),
        },
      );
      return logs.filter((l) => l.includes(`${other} (codex)`));
    };
    try {
      expect(await at("2026-09-14T00:00:00.000Z")).toEqual([`*    1  ${other} (codex)`]);
      expect(await at("2026-09-14T00:00:00.001Z")).toEqual([`     1  ${other} (codex)`]);
    } finally {
      vi.unstubAllEnvs();
      process.exitCode = 0;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("--check omits capture coverage for ad-hoc --workspace paths", async () => {
    // `--workspace` REPLACES the registry, so a registry-wide claim would be
    // false there: every other registered workspace's logs would be reported as
    // imported by nothing.
    const root = await realpath(await mkdtemp(join(tmpdir(), "basou-pf-adhoc-")));
    await mkdir(join(root, "ws"), { recursive: true });
    const ws = await initWorkspaceAt(join(root, "ws"), WS_ID_A, "ws");
    const dir = join(getCodexRoot(), "2026", "09", "07");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "rollout-cx-out.jsonl"),
      `${JSON.stringify({ type: "session_meta", payload: { id: "cx-out", cwd: "/elsewhere" } })}\n`,
    );
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    try {
      await doRunView(
        { port: 0, workspace: [ws], check: true },
        { cwd: root, openBrowser: () => {}, ...hermeticLogRoots() },
      );
      expect(logs.join("\n")).toContain("Portfolio safety:");
      expect(logs.join("\n")).not.toContain("Capture coverage");
    } finally {
      process.exitCode = 0;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("--check omits capture coverage in single-workspace mode", async () => {
    const repo = await setupInitedRepo();
    const dir = join(getCodexRoot(), "2026", "09", "07");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "rollout-cx-out.jsonl"),
      `${JSON.stringify({ type: "session_meta", payload: { id: "cx-out", cwd: "/elsewhere" } })}\n`,
    );
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    try {
      await doRunView(
        { port: 0, check: true },
        { cwd: repo, openBrowser: () => {}, ...hermeticLogRoots() },
      );
      expect(logs.join("\n")).toContain("Portfolio safety:");
      expect(logs.join("\n")).not.toContain("Capture coverage");
    } finally {
      process.exitCode = 0;
    }
  });

  it("aborts portfolio start when the preflight finds danger", async () => {
    const { root, ws } = await setupDangerousLayout();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(
        doRunView({ port: 0, workspace: [ws] }, { cwd: root, openBrowser: () => {} }),
      ).rejects.toThrow(/safety preflight failed/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("--skip-safety-check overrides the gate and starts the server", async () => {
    const { root, ws } = await setupDangerousLayout();
    try {
      await withPortfolioServer(
        [ws],
        {},
        async (handle) => {
          const { status } = await getJson(handle, "/api/portfolio");
          expect(status).toBe(200);
        },
        { skipSafetyCheck: true },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("starts the server despite a redundant entry (non-blocking) and warns on stderr", async () => {
    // A master and its own workspace view both registered: `redundant`, but not
    // a write risk, so the preflight must NOT gate the start (only footprint /
    // overlap do). Contrast with the danger test above, which refuses to launch.
    const root = await realpath(await mkdtemp(join(tmpdir(), "basou-pf-redundant-")));
    const master = join(root, "proj-planning");
    const view = join(root, "proj-workspace");
    await mkdir(view, { recursive: true }); // the throwaway view dir (no .basou)
    const paths = await ensureBasouDirectory(master);
    const manifest = createManifest({ workspaceName: "proj", workspaceId: WS_ID_A });
    manifest.workspace.view = "../proj-workspace";
    await writeManifest(paths, manifest);
    const errs: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errs.push(a.map(String).join(" "));
    });
    try {
      await withPortfolioServer([master, view], {}, async (handle) => {
        const { status } = await getJson(handle, "/api/portfolio");
        expect(status).toBe(200); // the server DID start — redundant does not gate
      });
      expect(errs.join("\n")).toContain("non-blocking finding(s)");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("basou view (CLI wrapper)", () => {
  it("exits 1 with a pathless hint on an uninitialized workspace", async () => {
    const repo = await realpath(tmpRepo as string);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await runView({ port: 0 }, { cwd: repo, openBrowser: () => {} });
    expect(process.exitCode).toBe(1);
    expect(errSpy.mock.calls.flat().join(" ")).toContain("Workspace not initialized");
  });

  it("exits 1 outside a git repository", async () => {
    const nonRepo = await realpath(await mkdtemp(join(tmpdir(), "basou-view-nongit-")));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runView({ port: 0 }, { cwd: nonRepo, openBrowser: () => {} });
      expect(process.exitCode).toBe(1);
      expect(errSpy.mock.calls.flat().join(" ")).toContain("Not a git repository");
    } finally {
      await rm(nonRepo, { recursive: true, force: true });
    }
  });
});

describe("the view page shows a recorded file name with its control characters escaped", () => {
  /** Lift a named function out of the served page (same approach as the card-label tests). */
  function lift(name: string): string {
    const marker = `function ${name}(`;
    const start = VIEW_HTML.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    let end = -1;
    for (let i = VIEW_HTML.indexOf("{", start); i < VIEW_HTML.length; i++) {
      const ch = VIEW_HTML[i];
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    expect(end).toBeGreaterThan(start);
    return VIEW_HTML.slice(start, end);
  }

  const ch = (code: number) => String.fromCharCode(code);
  const INPUTS = [
    "plain/path.ts",
    "new\n\n## Forged section\ntext\u001b[2J.txt",
    "tab\there\r.txt",
    `bidi${ch(0x202e)}gnp.exe`,
    `sep${ch(0x2028)}x${ch(0x2029)}y`,
    `c1${ch(0x9b)}${ch(0x9d)}${ch(0x85)}`,
    `edge${ch(0x1f)}${ch(0x20)}${ch(0x7e)}${ch(0x7f)}${ch(0xa0)}`,
    '\u65e5\u672c\u8a9e "q" back\\slash.md',
    "emoji \ud83d\ude00 ok",
    `zw${ch(0x200b)}a${ch(0x200c)}b${ch(0x200d)}c${ch(0x200e)}${ch(0x200f)}`,
    `wj${ch(0x2060)}${ch(0x2065)}${ch(0x2066)}${ch(0x2069)}${ch(0x061c)}${ch(0xfeff)}`,
    `lone${ch(0xd83d)}x${ch(0xde00)}y${ch(0xd83d)}`,
    `keep${ch(0x2027)}${ch(0x206a)}${ch(0x200a)}${ch(0xfefe)}`,
    "two\n\nlines\tand\ttabs\r\n",
  ];
  const shown = `${lift("showChars")}; ${lift("showPath")}; ${lift("showProse")};`;

  it("showPath agrees with @basou/core's displayPath on every input", () => {
    const showPath = new Function(`${shown} return showPath;`)() as (p: string) => string;
    for (const input of INPUTS) expect(showPath(input)).toBe(displayPath(input));
  });

  it("showProse agrees with @basou/core's displayProse on every input", () => {
    const showProse = new Function(`${shown} return showProse;`)() as (p: string) => string;
    for (const input of INPUTS) expect(showProse(input)).toBe(displayProse(input));
  });

  it("the timeline's lines use it", () => {
    const summary = new Function(`${shown} ${lift("eventSummary")}; return eventSummary;`)() as (
      ev: Record<string, unknown>,
    ) => string;
    expect(summary({ type: "file_changed", path: "a\nb\u001b.txt", change_type: "added" })).toBe(
      "a\\nb\\x1b.txt [added]",
    );
    expect(
      summary({ type: "command_executed", command: "echo \u001b]0;T\u0007", exit_code: 0 }),
    ).toBe("echo \\x1b]0;T\\x07 (exit 0)");
    expect(summary({ type: "decision_recorded", title: `a${ch(0x200b)}b` })).toBe("a\\u200bb");
    expect(summary({ type: "decision_voided", decision_id: "d1", reason: `r${ch(0x202e)}x` })).toBe(
      "voided d1: r\\u202ex",
    );
  });

  it("the session detail passes the label and the working directory through it", () => {
    expect(VIEW_HTML).toContain("['workdir', showPath(s.working_directory)]");
    expect(VIEW_HTML).toContain("el('h3', { text: showPath(s.label || id) })");
    expect(VIEW_HTML).toContain("el('div', { text: showPath(s.label || s.sessionId) })");
  });
});

describe("basou view: the board page", () => {
  const [A_REC, B_REC, C_REC] = [
    "00000000010000000000000000",
    "00000000020000000000000000",
    "00000000030000000000000000",
  ];
  const STAGES = Object.fromEntries(
    ["01", "02", "03", "04", "05", "06"].map((id) => [id, { meaning: `stage ${id}` }]),
  );

  async function workspaceWith(repos?: RepoEntry[]): Promise<string> {
    const repo = await realpath(tmpRepo as string);
    const paths = await ensureBasouDirectory(repo);
    const manifest = createManifest({
      workspaceName: "view-ws",
      now: FIXED_DATE,
      workspaceId: FIXED_WS_ID,
    });
    await writeManifest(paths, repos === undefined ? manifest : { ...manifest, repos });
    return repo;
  }

  // Declare a board in the workspace, measure it and record a judgement of it.
  async function recorded(repo: string): Promise<string> {
    await mkdir(join(repo, "board"), { recursive: true });
    await writeFile(
      join(repo, "board", "board.yaml"),
      JSON.stringify({
        board_version: 1,
        title: "Board",
        stages: STAGES,
        lanes: [{ id: "core", name: "Core" }],
        axis: { version: 1, review_due_days: 60 },
        effort: { start: "2026-04-28", time_zone: "UTC" },
      }),
    );
    const ctx = {
      cwd: repo,
      nowProvider: () => FIXED_DATE,
      portfolioConfigPath: join(repo, ".portfolio.yaml"),
      claudeProjectsDir: getClaudeRoot(),
      codexSessionsDir: getCodexRoot(),
    };
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const measured = await doRunBoardMeasure({ json: true }, ctx);
    const result = await doRunBoardRecord(
      {},
      {
        ...ctx,
        readInput: async () =>
          JSON.stringify({
            measure_digest: measured.digest,
            observed: { site: { value: null, observed_at: "2026-05-09", source: "s", error: "x" } },
            cells: ["01", "02", "03", "04", "05", "06"].map((stage) => ({
              lane: "core",
              stage,
              state: stage === "01" ? "done" : "none",
            })),
            prose: { summary: "Fine `here`." },
            judged_by: { model: "Claude Opus 5.5", self_reported: true },
          }),
      },
    );
    vi.restoreAllMocks();
    return (
      (result.record ?? "")
        .split("/")
        .at(-1)
        ?.replace(/\.json$/, "") ?? ""
    );
  }

  async function withView(
    repo: string,
    options: Partial<ViewOptions>,
    body: (handle: ViewServerHandle) => Promise<void>,
  ): Promise<void> {
    const controller = new AbortController();
    let handle: ViewServerHandle | undefined;
    let markReady: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const running = doRunView(
      { port: 0, ...options },
      {
        cwd: repo,
        signal: controller.signal,
        openBrowser: () => {},
        // The live board runs the dry run of an import: never over this host's logs.
        claudeProjectsDir: getClaudeRoot(),
        codexSessionsDir: getCodexRoot(),
        onListening: (h) => {
          handle = h;
          markReady();
        },
      },
    );
    await ready;
    try {
      if (handle === undefined) throw new Error("server never listened");
      await body(handle);
    } finally {
      controller.abort();
      await running;
    }
  }

  it("serves the page, and the records with the strings of the anchor's language", async () => {
    const repo = await workspaceWith([{ path: ".", visibility: "private", language: "ja" }]);
    const id = await recorded(repo);
    await withView(repo, {}, async (h) => {
      const page = await fetch(`${h.url}/board`);
      expect(page.status).toBe(200);
      expect(await page.text()).toBe(BOARD_HTML);
      const latest = await getJson(h, "/api/board");
      expect(latest.status).toBe(200);
      // The table of the anchor's language, not the English one.
      expect((latest.data as { strings: unknown }).strings).not.toEqual(boardPageStrings("en"));
      expect(latest.data).toMatchObject({
        language: "ja",
        strings: boardPageStrings("ja"),
        page: {
          status: "ok",
          id,
          older: null,
          newer: null,
          board: {
            heading: { title: "Board", model: "Claude Opus 5.5" },
            summary: {
              text: "Fine `here`.",
              observed: [{ name: "site", value: null, previous: { status: "none" } }],
            },
          },
        },
      });
      const scoped = await getJson(h, `/api/ws/${FIXED_WS_ID}/board/${id}`);
      expect(scoped.data).toMatchObject({ page: { status: "ok", id } });
      expect((await getJson(h, "/api/board/00000000010000000000000000")).data).toMatchObject({
        page: { status: "unavailable", why: "not_found" },
      });
      expect((await getJson(h, "/api/board/..%2F..%2Fx")).status).toBe(404);
    });
  });

  it("says why there is no board to show", async () => {
    const repo = await workspaceWith();
    await withView(repo, {}, async (h) => {
      expect((await getJson(h, "/api/board")).data).toMatchObject({
        language: "en",
        strings: boardPageStrings("en"),
        page: { status: "unavailable", why: "no_board" },
      });
    });
  });

  it("draws no record in single mode when the manifest cannot be read, and measures on the spot", async () => {
    const repo = await workspaceWith([{ path: ".", visibility: "private" }]);
    const manifest = basouPaths(repo).files.manifest;
    // Unreadable, then gone: neither declares the repo private.
    for (const broken of ["workspace: [unclosed\n", null]) {
      if (broken === null) await rm(manifest);
      else await writeFile(manifest, broken);
      await withView(repo, {}, async (h) => {
        expect((await getJson(h, "/api/board")).data).toMatchObject({
          page: { status: "unavailable", why: "no_board" },
        });
        expect((await getJson(h, "/api/board/live")).status).toBe(200);
      });
    }
  });

  it("has no record to draw before the first one is written", async () => {
    const repo = await workspaceWith([{ path: ".", visibility: "private" }]);
    await withView(repo, {}, async (h) => {
      expect((await getJson(h, "/api/board")).data).toMatchObject({
        page: { status: "unavailable", why: "no_records", records: [] },
      });
    });
  });

  it("serves each workspace's own board in portfolio mode, from its scoped routes, and none on the cards", async () => {
    const repo = await workspaceWith([{ path: ".", visibility: "private" }]);
    const id = await recorded(repo);
    const raw = await mkdtemp(join(tmpdir(), "basou-pf-board-"));
    try {
      const other = await initWorkspaceAt(raw, WS_ID_B, "b");
      await withPortfolioServer([repo, other], hermeticLogRoots(), async (h) => {
        const page = await fetch(`${h.url}/board`);
        expect(page.status).toBe(200);
        expect(await page.text()).toBe(BOARD_HTML);
        expect((await getJson(h, `/api/ws/${FIXED_WS_ID}/board`)).data).toMatchObject({
          page: { status: "ok", id },
        });
        expect((await getJson(h, `/api/ws/${FIXED_WS_ID}/board/${id}`)).data).toMatchObject({
          page: { status: "ok", id },
        });
        // A workspace whose manifest does not declare its own repo private has
        // no records to draw, as in single mode, and is measured on the spot.
        expect((await getJson(h, `/api/ws/${WS_ID_B}/board`)).data).toMatchObject({
          page: { status: "unavailable", why: "no_board" },
        });
        // Each workspace is measured on the spot as itself, not as the first one.
        const measured = async (key: string) => {
          const live = await getJson(h, `/api/ws/${key}/board/live`);
          expect(live.status).toBe(200);
          return (live.data as { live: { repos: { name: string | null }[] } }).live.repos.map(
            (r) => r.name,
          );
        };
        const first = await measured(FIXED_WS_ID);
        expect(first).toEqual([basename(repo)]);
        expect(await measured(WS_ID_B)).not.toEqual(first);
        // The flat routes serve no board here: a page opened without a
        // workspace draws none, rather than the first workspace's.
        expect((await getJson(h, "/api/board")).status).toBe(404);
        expect((await getJson(h, "/api/board/live")).status).toBe(404);
        // The cards carry none of a board's figures.
        const cards = (await getJson(h, "/api/portfolio")).data as {
          workspaces: Record<string, unknown>[];
        };
        expect(cards.workspaces).toHaveLength(2);
        for (const card of cards.workspaces) {
          expect(Object.keys(card).sort()).toEqual([
            "anyTaskEverRecorded",
            "freshness",
            "inFlightCount",
            "initialized",
            "key",
            "label",
            "latestDecision",
            "latestSession",
            "pendingApprovals",
            "repoRoot",
            "sessionCount",
            "staleness",
            "suspectCount",
            "unreadableTaskCount",
          ]);
        }
      });
    } finally {
      await rm(raw, { recursive: true, force: true });
    }
  });

  it("serves a workspace's measurement on the spot on its scoped route in both modes, and on the flat one in single mode only", async () => {
    const root = await initWorkspaceAt(tmpRepo as string, WS_ID_A, "a");
    let measured = 0;
    const entry = {
      key: WS_ID_A,
      label: "a",
      paths: basouPaths(root),
      repoRoot: root,
      importCtx: { cwd: root },
      initialized: true,
      boardLive: () => {
        measured++;
        return measureLiveBoard(root, {
          claudeProjectsDir: getClaudeRoot(),
          codexSessionsDir: getCodexRoot(),
        });
      },
    };
    const statuses: [string, number, number][] = [];
    for (const mode of ["portfolio", "single"] as const) {
      const h = await startViewServer({
        port: 0,
        deps: { workspaces: [entry], mode, nowProvider: () => FIXED_DATE },
      });
      try {
        const scoped = (await getJson(h, `/api/ws/${WS_ID_A}/board/live`)).status;
        const flat = (await getJson(h, "/api/board/live")).status;
        statuses.push([mode, scoped, flat]);
      } finally {
        await h.close();
      }
    }
    expect(statuses).toEqual([
      ["portfolio", 200, 404],
      ["single", 200, 200],
    ]);
    expect(measured).toBe(3);
  });

  it("shares one measurement among the requests made while it runs", async () => {
    let runs = 0;
    let finish: (value: number) => void = () => {};
    const shared = sharedWhileRunning(() => {
      runs++;
      return new Promise<number>((resolve) => {
        finish = resolve;
      });
    });
    const first = shared();
    const second = shared();
    expect(second).toBe(first);
    finish(1);
    expect(await first).toBe(1);
    // A call after it settled runs again.
    const third = shared();
    expect(third).not.toBe(first);
    finish(2);
    expect(await third).toBe(2);
    expect(runs).toBe(2);
  });

  it("measures the workspace on the spot when there is no board, whatever its visibility", async () => {
    const repo = await workspaceWith();
    await withView(repo, {}, async (h) => {
      const live = await getJson(h, "/api/board/live");
      expect(live.status).toBe(200);
      expect(live.data).toMatchObject({
        language: "en",
        strings: boardPageStrings("en"),
        live: {
          heading: { title: "view-ws", measured_at: expect.any(String) },
          effort: { milestones: [] },
          // The manifest declares no repos: the workspace's own repo.
          repos: [{ path: "." }],
          trail: { decisions_all: 0, tracks_open: [] },
          footnotes: { measured_with: { basou: expect.any(String) } },
        },
      });
      const data = live.data as Record<string, unknown>;
      expect(data).not.toHaveProperty("page");
      for (const key of ["matrix", "lanes", "turns", "composition", "summary"]) {
        expect(data.live).not.toHaveProperty(key);
      }
      const scoped = await getJson(h, `/api/ws/${FIXED_WS_ID}/board/live`);
      expect(scoped.status).toBe(200);
      expect(scoped.data).toMatchObject({ live: { heading: { title: "view-ws" } } });
    });
  });

  it("measures beside the records, in the anchor's language, and takes live for no record", async () => {
    const repo = await workspaceWith([{ path: ".", visibility: "private", language: "ja" }]);
    const id = await recorded(repo);
    await withView(repo, {}, async (h) => {
      expect((await getJson(h, "/api/board/live")).data).toMatchObject({
        language: "ja",
        strings: boardPageStrings("ja"),
        live: { heading: { title: "view-ws" }, repos: [{ path: "." }] },
      });
      expect((await getJson(h, "/api/board")).data).toMatchObject({ page: { status: "ok", id } });
      expect((await getJson(h, `/api/board/${id}`)).data).toMatchObject({ page: { id } });
      // Nothing was written beside the records.
      const records = await readdir(join(repo, "board", "records"));
      expect(records).toEqual([`${id}.json`]);
    });
  });

  it("takes no flag to point at a board: the command is guaranteed and the board is not", () => {
    const program = new Command();
    registerViewCommand(program);
    const view = program.commands.find((c) => c.name() === "view");
    expect(view?.options.map((o) => o.long)).toContain("--port");
    expect(view?.options.map((o) => o.long)).not.toContain("--board");
  });

  it("links to the page from a workspace's header, its own board in a portfolio, and not from the cards", () => {
    expect(VIEW_HTML).toContain('<a id="board-link" href="/board" style="display:none">Board</a>');
    const shows = "$('board-link').style.display = '';";
    const single = liftFrom(VIEW_HTML, "enterSingle");
    expect(single).toContain("$('board-link').href = '/board';");
    expect(single).toContain(shows);
    const opened = liftFrom(VIEW_HTML, "openWorkspace");
    expect(opened).toContain("$('board-link').href = '/board?ws=' + encodeURIComponent(key);");
    expect(opened).toContain(shows);
    // Back on the cards, no workspace is open.
    expect(liftFrom(VIEW_HTML, "enterLandingChrome")).toContain(
      "$('board-link').style.display = 'none';",
    );
    expect(VIEW_HTML.split(shows)).toHaveLength(3);
  });

  /** Lift a named function out of a page. */
  function liftFrom(html: string, name: string): string {
    const marker = `function ${name}(`;
    const start = html.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    for (let i = html.indexOf("{", start); i < html.length; i++) {
      const ch = html[i];
      if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) return html.slice(start, i + 1);
    }
    throw new Error(`no end of ${name}`);
  }
  const lift = (name: string) => liftFrom(BOARD_HTML, name);
  /** Lift a top-level `var` of the board page, as the page declares it. */
  function liftVar(name: string): string {
    const start = BOARD_HTML.indexOf(`var ${name} = `);
    expect(start).toBeGreaterThan(-1);
    return BOARD_HTML.slice(start, BOARD_HTML.indexOf(";\n", start) + 1);
  }

  // Just enough of a DOM for the page's drawing functions.
  class Node {
    children: Node[] = [];
    attrs: Record<string, string> = {};
    className = "";
    textContent = "";
    selected = false;
    disabled = false;
    value = "";
    style: Record<string, string> = {};
    listeners: Record<string, ((event: unknown) => void)[]> = {};
    constructor(readonly tag: string) {}
    appendChild(child: Node): Node {
      this.children.push(child);
      return child;
    }
    get firstChild(): Node | null {
      return this.children[0] ?? null;
    }
    removeChild(child: Node): void {
      this.children = this.children.filter((c) => c !== child);
    }
    /** A field's text selected, as a browser selects it. */
    select(): void {
      this.selected = true;
    }
    setAttribute(key: string, value: unknown): void {
      this.attrs[key] = String(value);
    }
    addEventListener(type: string, listener: (event: unknown) => void): void {
      this.listeners[type] ??= [];
      this.listeners[type].push(listener);
    }
    text(): string {
      return this.textContent + this.children.map((c) => c.text()).join("");
    }
    find(pick: (node: Node) => boolean): Node[] {
      return [...(pick(this) ? [this] : []), ...this.children.flatMap((c) => c.find(pick))];
    }
  }
  function drawing(names: string[]) {
    const byId: Record<string, Node> = {};
    const document = {
      title: "",
      documentElement: { lang: "" },
      createElement: (tag: string) => new Node(tag),
      createElementNS: (_ns: string, tag: string) => new Node(tag),
      createTextNode: (text: string) => Object.assign(new Node("#text"), { textContent: text }),
      getElementById: (id: string) => {
        byId[id] ??= new Node("div");
        return byId[id];
      },
    };
    const helpers = [
      "apiPath",
      "boardHref",
      "$",
      "clear",
      "el",
      "fill",
      "codeSpans",
      "prose",
      "reported",
      "num",
      "hm",
      "when",
      "shown",
      "withWords",
      "landsAsDeclared",
      "httpText",
      "observedText",
      "declaredUrl",
      "observedAtText",
      "movedText",
      "observedValue",
      "measureText",
      "signed",
      "percent",
      "methodsChanged",
      "methodChip",
      "stateName",
      "section",
      "svg",
      "hourStep",
      "monthTicks",
      "plotWidth",
      "dayX",
      "hours",
      "yAxis",
      "xAxis",
      "dayIndex",
      "labelWidth",
      "placeLabels",
      "timelineChart",
      "dailyChart",
      "cumulativeChart",
      "weeksTable",
    ];
    const source = [
      liftVar("WS"),
      liftVar("SVGNS"),
      liftVar("CHART"),
      liftVar("DOT"),
      liftVar("FOUND"),
      liftVar("NOT_FOUND"),
      ...(names.includes("drawLive") ? [liftVar("liveDrawn")] : []),
      ...[...helpers, ...names.filter((n) => !helpers.includes(n))].map(lift),
    ].join("\n");
    const fns = new Function("document", "S", "lang", `${source}; return { ${names.join(", ")} };`)(
      document,
      boardPageStrings("en"),
      "en",
    ) as Record<string, (...args: unknown[]) => Node>;
    const call = (name: string, ...args: unknown[]): Node => {
      const fn = fns[name];
      if (fn === undefined) throw new Error(`no ${name}`);
      return fn(...args);
    };
    return { call, byId, document };
  }

  // Every function the page's two drawers call, with the helpers drawing() lifts.
  const PAGE_DRAWERS = [
    "draw",
    "drawLive",
    "records",
    "recordLinks",
    "setStatus",
    "heading",
    "summary",
    "course",
    "courseWord",
    "milestone",
    "observations",
    "effort",
    "matrix",
    "lanes",
    "measures",
    "composition",
    "turns",
    "recordRepos",
    "recordComponents",
    "reposTable",
    "footnotes",
    "liveHeading",
    "liveRepos",
    "liveTrail",
    "liveComponents",
    "liveFootnotes",
    "liveTile",
    "missingIn",
    "recordLead",
    "askToRecord",
    "copyRequest",
    "copySelected",
  ];
  const EMPTY_EFFORT = {
    start: "2026-04-28",
    time_zone: null,
    elapsed_days: null,
    active_ms: { union: null, claude: null, codex: null },
    output_tokens: null,
    sessions_without_tokens: null,
    commits: null,
    milestones: [],
    active_days: null,
    daily: null,
    weeks: null,
  };

  it("names the tab after the board it draws, and says the board measured now reads no milestones", async () => {
    const repo = await workspaceWith([{ path: ".", visibility: "private" }]);
    await recorded(repo);
    await withView(repo, {}, async (h) => {
      const board = (await getJson(h, "/api/board")).data;
      const live = (await getJson(h, "/api/board/live")).data;
      const { call, byId, document } = drawing(PAGE_DRAWERS);
      const words = boardPageStrings("en").effort;
      call("draw", board);
      expect(document.title).toBe("Board");
      // A record drawn: the page says when it was recorded, as the record says, with the request.
      const ask = boardPageStrings("en").ask;
      const drawnAt = (board as { page: { board: { heading: { recorded_at: string } } } }).page
        .board.heading.recorded_at;
      const recordedAt = new Date(drawnAt).toLocaleString("en-US");
      expect(byId.ask?.children[0]?.textContent).toBe(ask.lead.replace("{at}", recordedAt));
      expect(byId.ask?.find((n) => n.tag === "code").map((n) => n.textContent)).toEqual([
        ask.request,
      ]);
      expect(byId.ask?.find((n) => n.tag === "button").map((n) => n.textContent)).toEqual([
        ask.copy,
      ]);
      // Every section of a record, the repos and the components it measured
      // among them: the matrix and the lanes right after the summary, then the
      // observations in a section of their own, then the effort.
      expect(byId.board?.find((n) => n.tag === "h2").map((n) => n.textContent)).toEqual([
        "Summary",
        "Reach matrix",
        "Where each lane is",
        "Observed outside",
        "Period and effort",
        "The operator's turns",
        "Measures",
        "Composition",
        "Repositories",
        "Components",
        "Footnotes",
      ]);
      // The record was written by this basou: its repo is drawn with its base.
      const repoCells = (byId.board as Node)
        .find((n) => n.tag === "section" && n.children[0]?.textContent === "Repositories")[0]
        ?.find((n) => n.tag === "td");
      expect(repoCells?.[0]?.textContent).toBe(basename(repo));
      // The record's board declares no milestones, and says so.
      expect(byId.board?.text()).toContain(words.noMilestones);
      expect(byId.board?.text()).not.toContain(words.milestonesNotRead);
      // Not null: the board was asked for, so no record list is fetched.
      call("drawLive", live, "no_records");
      expect(document.title).toBe("view-ws");
      expect(byId.board?.text()).toContain(words.milestonesNotRead);
      expect(byId.board?.text()).not.toContain(words.noMilestones);
    });
    const { call } = drawing(["effort"]);
    const effort = (milestones: unknown[], live: boolean) =>
      call("effort", { effort: { ...EMPTY_EFFORT, milestones } }, live).text();
    const declared = [{ date: "2026-05-01", label: "first", ref: "v0.1.0" }];
    const en = boardPageStrings("en").effort;
    expect(effort([], false)).toContain(en.noMilestones);
    expect(effort(declared, false)).toContain("first");
    expect(effort([], true)).toContain(en.milestonesNotRead);
    expect(effort([], true)).not.toContain(en.noMilestones);
  });

  it("draws a page it cannot draw around the record asked for", () => {
    const { call, byId } = drawing(["records", "recordLinks", "recordLead", "askToRecord"]);
    const records = [A_REC, B_REC, C_REC].map((id, i) => ({
      id,
      at: `2026-10-0${i + 1}T00:00:00.000Z`,
    }));
    call("records", {
      page: {
        status: "unavailable",
        why: "not_json",
        records,
        id: B_REC,
        older: A_REC,
        newer: C_REC,
      },
    });
    const nav = byId.records as Node;
    expect(nav.find((n) => n.tag === "a").map((a) => a.attrs.href)).toEqual([
      `/board?record=${A_REC}`,
      `/board?record=${C_REC}`,
      "/board",
      "/board?live=1",
    ]);
    const chosen = nav.find((n) => n.tag === "option" && n.selected);
    expect(chosen.map((o) => o.attrs.value)).toEqual([B_REC]);
    call("records", {
      page: {
        status: "unavailable",
        why: "not_found",
        records,
        id: "NOPE",
        older: null,
        newer: null,
      },
    });
    const none = nav.find((n) => n.tag === "option" && n.selected);
    expect(none.map((o) => [o.attrs.value, o.disabled])).toEqual([["", true]]);
  });

  it("draws the course: a copy of the day of the record, each stream headed by its line, a note where it has no current or next, and one for states it does not know", () => {
    const { call } = drawing(["course", "courseWord", "milestone"]);
    const S = boardPageStrings("en");
    const heading = { recorded_at: "2026-10-07T00:00:00.000Z" };
    const m = (over: Record<string, unknown>) => ({
      why: null,
      done_when: null,
      met: 0,
      closed_on: null,
      result: null,
      source: "a decision",
      ...over,
    });
    const board = {
      heading,
      course: {
        status: "held",
        unknown_states: ["paused"],
        same_since: { record: "R1", recorded_at: "2026-10-01T00:00:00.000Z", known: false },
        streams: [
          {
            name: "Product",
            line: [
              { id: "n3", name: "Sorted", state: "closed" },
              { id: "n4", name: "Right records", state: "current" },
              { id: "n5", name: "Now and next", state: "next" },
            ],
            milestones: [
              m({
                id: "n4",
                name: "Right records",
                state: "current",
                done_when: [
                  { text: "It ships", state: "met", note: null },
                  { text: "It runs", state: "not_met", note: null, moved_from: "met" },
                ],
                met: 1,
              }),
              m({ id: "n5", name: "Now and next", state: "next" }),
              m({
                id: "n3",
                name: "Sorted",
                state: "closed",
                closed_on: "2026-09-30",
                result: "Done",
              }),
              m({ id: "n6", name: "Waiting", state: "paused", closed_on: "2026-09-25" }),
            ],
          },
          {
            name: null,
            line: [{ id: "s1", name: "Old site", state: "closed" }],
            milestones: [
              m({
                id: "s1",
                name: "Old site",
                state: "closed",
                closed_on: "2026-09-01",
                result: "Up",
              }),
              m({
                id: "s0",
                name: "Older aim",
                state: "dropped",
                closed_on: "2026-08-01",
                result: "Split",
              }),
            ],
          },
        ],
      },
    };
    const node = call("course", board, "R2");
    const text = node.text();
    expect(node.children[0]?.textContent).toBe(S.sections.course);
    expect(text).toContain(S.course.copyOf.split("{at}")[0] as string);
    expect(text).toContain(S.course.sameSinceUnknown.split("{at}")[0] as string);
    expect(text).toContain(S.course.unknownStates.replace("{states}", "paused"));
    // A heading for each stream, the one of no named stream included.
    expect(node.find((n) => n.tag === "h3").map((n) => n.textContent)).toEqual([
      S.course.stream.replace("{name}", "Product"),
      S.course.noStream,
    ]);
    // The line of the first stream, with now marked; a note in place of the second's.
    const lines = node.find((n) => n.className === "course-line");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.find((n) => n.className === "chip now").map((n) => n.textContent)).toEqual([
      S.course.states.current,
    ]);
    expect(text).toContain(S.course.noAhead);
    expect(text).toContain(S.course.progress.replace("{n}", "2").replace("{met}", "1"));
    expect(text).toContain(S.course.movedFrom.replace("{before}", S.course.conditions.met));
    expect(text).toContain(S.course.droppedOn.replace("{date}", "2026-08-01"));
    // A state it does not know says only that the milestone ended, not that it was reached.
    expect(text).toContain(S.course.endedOn.replace("{date}", "2026-09-25"));
    expect(text).not.toContain(S.course.closedOn.replace("{date}", "2026-09-25"));
    expect(text).toContain(S.course.droppedResult);
    // A state it does not know is drawn as written.
    expect(node.find((n) => n.className === "chip state paused").map((n) => n.textContent)).toEqual(
      ["paused"],
    );
    // Changed in the record drawn; and a record that cannot hold a course says so.
    const here = call(
      "course",
      {
        heading,
        course: {
          ...board.course,
          unknown_states: [],
          same_since: { record: "R2", recorded_at: heading.recorded_at, known: true },
        },
      },
      "R2",
    ).text();
    expect(here).toContain(S.course.changedHere);
    expect(here).not.toContain(S.course.unknownStates.split("(")[0] as string);
    expect(
      call("course", { heading, course: { status: "not_held", basou: "1.5.0" } }, "R2").text(),
    ).toContain(S.course.notHeld.replace("{basou}", "1.5.0"));
    expect(call("course", { heading, course: { status: "none" } }, "R2")).toBeNull();
  });

  it("draws the summary's prose and tiles, and the observations apart from them, each marked as reported", () => {
    const { call } = drawing(["summary", "observations"]);
    const S = boardPageStrings("en");
    const made = { observed_at: "2026-10-07T00:00:00Z", source: "s" };
    const board = {
      summary: {
        text: "All `well`.",
        tiles: [{ key: "live_lanes", value: 2, detail: 3, reported: true }],
        previous_record: "unreadable",
        observed: [
          { name: "npm", value: "1.2.3", notes: ["mind the `tag`"], ...made },
          { name: "site", value: null, error: "timeout", ...made },
        ],
      },
    };
    const summary = call("summary", board);
    expect(summary.children[0]?.textContent).toBe(S.sections.summary);
    expect(summary.find((n) => n.className === "tile")).toHaveLength(1);
    // The prose's mark and the tile's: no observation, no heading of them.
    expect(summary.find((n) => n.className === "reported")).toHaveLength(2);
    expect(summary.find((n) => n.tag === "table" || n.tag === "h3")).toEqual([]);
    expect(summary.text()).not.toContain(S.observed.heading);
    expect(summary.text()).not.toContain(S.observed.previousUnreadable);
    const observations = call("observations", board);
    const [head] = observations.children;
    expect([head?.tag, head?.textContent]).toEqual(["h2", S.observed.heading]);
    expect(head?.find((n) => n.className === "reported")).toHaveLength(1);
    // Its rows and the notes under them, and the line on the previous record.
    const rows = observations.find((n) => n.tag === "tr").slice(1);
    expect(rows.map((r) => [r.className, r.children[0]?.text()])).toEqual([
      ["", "npm"],
      ["source", "Source: s"],
      ["notes", "mind the tag"],
      ["", "site"],
      ["source", "Source: s"],
    ]);
    expect(observations.text()).toContain(S.observed.previousUnreadable);
    expect(observations.find((n) => n.className === "tile")).toEqual([]);
    expect(observations.text()).not.toContain("All ");
    const none = call("observations", { summary: { ...board.summary, observed: [] } });
    expect(none.text()).toContain(S.observed.none);
    expect(none.text()).not.toContain(S.observed.previousUnreadable);
  });

  it("draws an http observation's words beside what it found of each, in the order declared", () => {
    const { call } = drawing(["observations"]);
    const made = { observed_at: "2026-10-07T00:00:00Z", source: "s" };
    const drawn = call("observations", {
      summary: {
        text: "",
        tiles: [],
        observed: [
          {
            name: "shop",
            value: {
              status: 200,
              redirects: 1,
              final_url: "https://example.com/x/",
              words: [true, false],
              count: 2,
            },
            words: [
              { word: "in stock", found: true },
              { word: "42", found: false },
            ],
            ...made,
          },
          { name: "page", value: { status: 200, words: [true] }, ...made },
          {
            name: "odd",
            value: { words: [true] },
            words: [{ word: 'a"b\\c', found: true }],
            ...made,
          },
          {
            name: "one",
            value: { words: [false] },
            words: [{ word: "solo", found: false }],
            ...made,
          },
          {
            name: "gone",
            value: null,
            previous: { status: "value", value: { words: [true] } },
            ...made,
          },
        ],
      },
    });
    const values = drawn.find((n) => n.tag === "td").map((n) => n.text());
    expect(values).toContain(
      '{"status":200,"redirects":1,"final_url":"https://example.com/x/","words":{"in stock":true,"42":false},"count":2}',
    );
    expect(values).toContain('{"status":200,"words":[true]}');
    expect(values).toContain('{"words":{"a\\"b\\\\c":true}}');
    expect(values).toContain('{"words":{"solo":false}}');
    // The previous value, under another declaration, is drawn as it was.
    expect(values).toContain('not observed (previous: {"words":[true]})');
  });

  it("draws an http value in its shape as its parts, what each observation is and looks at, and its notes", () => {
    const { call } = drawing(["observations"]);
    const DOT = ` ${String.fromCodePoint(0xb7)} `;
    const [YES, NO] = [String.fromCodePoint(0x2713), String.fromCodePoint(0x2717)];
    const made = { observed_at: "2026-10-07T00:00:00Z", source: "https://example.com/x" };
    const drawn = call("observations", {
      summary: {
        text: "",
        tiles: [],
        previous_record: "none",
        observed: [
          {
            name: "shop",
            value: { status: 200 },
            http: {
              status: 200,
              redirects: 1,
              final_url: "https://example.com/x/",
              body: {
                words: [
                  { word: "in stock", found: true },
                  { word: "sold out", found: false },
                ],
                count: 42,
                capture: "2.3",
              },
            },
            kind: "http",
            looks_at: ["https://example.com/x"],
            notes: ["mind the `cache`", "<b>not markup</b>"],
            ...made,
          },
          {
            name: "closed",
            value: {},
            http: { status: 503, redirects: 0, final_url: "http://example.com/", body: null },
            ...made,
          },
          {
            name: "plain",
            value: {},
            http: { status: 301, redirects: 10, final_url: "https://example.com/y" },
            ...made,
          },
          {
            name: "nomatch",
            value: {},
            http: {
              status: 200,
              redirects: 0,
              final_url: "https://a.example/",
              body: { capture: null },
            },
            ...made,
          },
          { name: "ci", value: "success", kind: "github_ci", looks_at: ["o/r", "q.yml"], ...made },
          { name: "issues", value: 12, ...made },
        ],
      },
    });
    const all = drawn.find((n) => n.tag === "tr").slice(1);
    // Each observation's row, then its source in a row drawn on a narrow
    // screen only, then its notes.
    expect(all.map((r) => r.className)).toEqual([
      "",
      "source",
      "notes",
      "",
      "source",
      "",
      "source",
      "",
      "source",
      "",
      "source",
      "",
      "source",
    ]);
    const rows = all.filter((r) => r.className !== "source");
    const cells = rows.map((r) => r.children.map((c) => c.text()));
    expect(cells.map((c) => c[1])).toEqual([
      `200${DOT}redirects 1${DOT}https://example.com/x/${DOT}in stock ${YES}  sold out ${NO}${DOT}count 42${DOT}capture "2.3"`,
      undefined,
      `503${DOT}redirects 0${DOT}http://example.com/${DOT}body not read`,
      `301${DOT}redirects 10${DOT}https://example.com/y`,
      `200${DOT}redirects 0${DOT}https://a.example/${DOT}no capture`,
      "success",
      "12",
    ]);
    // Its kind and what it looks at, small under its name.
    const [name] = rows[0]?.children ?? [];
    expect(name?.children.map((c) => [c.className, c.text()])).toEqual([
      ["", "shop"],
      ["sub", `http${DOT}https://example.com/x`],
    ]);
    expect(rows[5]?.children[0]?.text()).toBe(`ci${"github_ci"}${DOT}o/r${DOT}q.yml`);
    expect(rows[6]?.children[0]?.children).toHaveLength(1);
    // Its notes in a row under it, across the table, as prose.
    const notes = rows[1] as Node;
    expect(notes.className).toBe("notes");
    expect(notes.children[0]?.attrs.colspan).toBe("4");
    expect(notes.find((n) => n.tag === "li").map((n) => n.text())).toEqual([
      "mind the cache",
      "<b>not markup</b>",
    ]);
    expect(notes.find((n) => n.tag === "code").map((n) => n.text())).toEqual(["cache"]);
    expect(notes.find((n) => n.tag === "b")).toEqual([]);
  });

  it("marks an observation that moved since the previous record, with what that record held", () => {
    const { call } = drawing(["observations"]);
    const DOT = ` ${String.fromCodePoint(0xb7)} `;
    const [YES, NO] = [String.fromCodePoint(0x2713), String.fromCodePoint(0x2717)];
    const made = { observed_at: "2026-10-07T00:00:00Z", source: "s" };
    const ok = (word: string, found: boolean) => ({
      status: 200,
      redirects: 0,
      final_url: "https://example.com/",
      body: { words: [{ word, found }] },
    });
    const observations = (previous_record: string, observed: unknown[]) =>
      call("observations", { summary: { text: "", tiles: [], previous_record, observed } });
    const drawn = observations("found", [
      { name: "npm", value: "1.1.0", moved: { status: "value", value: "1.0.0" }, ...made },
      // Its type alone moved: both as JSON would tell them apart.
      { name: "count", value: 12, moved: { status: "value", value: "12" }, ...made },
      { name: "rev", value: "12", moved: { status: "value", value: 12 }, ...made },
      {
        name: "back",
        value: "ok",
        moved: { status: "value", value: null, error: "timeout" },
        ...made,
      },
      { name: "flaky", value: 3, error: "partly", moved: { status: "value", value: 3 }, ...made },
      // A value the previous record held with an error, which is drawn with it.
      {
        name: "mended",
        value: 3,
        moved: { status: "value", value: 2, error: "partly" },
        ...made,
      },
      { name: "fresh", value: true, moved: { status: "none" }, ...made },
      {
        name: "shop",
        value: {},
        http: ok("is", false),
        moved: { status: "value", value: {}, http: ok("was", true) },
        ...made,
      },
      { name: "same", value: 3, ...made },
      // Not made now: its previous value as before, unmarked.
      {
        name: "down",
        value: null,
        error: "timeout",
        previous: { status: "value", value: "1" },
        ...made,
      },
    ]);
    const cells = drawn
      .find((n) => n.tag === "tr")
      .slice(1)
      .filter((r) => r.className === "")
      .map((r) => r.children[1] as Node);
    expect(cells.map((c) => c.children.map((x) => x.text()))).toEqual([
      ["changed", "1.1.0", "previous: 1.0.0"],
      ["changed", "12", 'previous: "12"'],
      ["changed", '"12"', "previous: 12"],
      ["changed", "ok", "previous: not observed  (timeout)"],
      ["changed", "3  (partly)", "previous: 3"],
      ["changed", "3", "previous: 2  (partly)"],
      // Declared since the previous record: new, not changed.
      ["new", "true"],
      [
        "changed",
        `200${DOT}redirects 0${DOT}https://example.com/${DOT}is ${NO}`,
        `previous: 200${DOT}redirects 0${DOT}https://example.com/${DOT}was ${YES}`,
      ],
      ["3"],
      ["not observed (previous: 1)  (timeout)"],
    ]);
    expect(drawn.find((n) => n.className === "chip changed")).toHaveLength(7);
    expect(drawn.find((n) => n.className === "chip added")).toHaveLength(1);
    const unreadable = boardPageStrings("en").observed.previousUnreadable;
    expect(drawn.text()).not.toContain(unreadable);
    expect(observations("unreadable", [{ name: "npm", value: "1", ...made }]).text()).toContain(
      unreadable,
    );
    expect(observations("unreadable", []).text()).not.toContain(unreadable);
  });

  it("leaves out where an http observation landed when it is where its declaration points", () => {
    const { call } = drawing(["observations"]);
    const DOT = ` ${String.fromCodePoint(0xb7)} `;
    const made = { observed_at: "2026-10-07T00:00:00Z", source: "curl" };
    const http = (final_url: string, redirects = 0) => ({ status: 200, redirects, final_url });
    const drawn = call("observations", {
      summary: {
        text: "",
        tiles: [],
        previous_record: "found",
        observed: [
          // The url declared, as a final_url keeps it: no query, the default
          // port dropped, the host in lower case.
          {
            name: "same",
            value: {},
            http: http("https://example.com/a"),
            kind: "http",
            looks_at: ["HTTPS://Example.com:443/a?x=1"],
            ...made,
          },
          {
            name: "moved",
            value: {},
            http: http("https://example.com/b", 1),
            kind: "http",
            looks_at: ["https://example.com/a"],
            ...made,
          },
          {
            name: "was",
            value: {},
            http: http("https://example.com/a"),
            moved: { status: "value", value: {}, http: http("https://example.com/old", 1) },
            kind: "http",
            looks_at: ["https://example.com/a"],
            ...made,
          },
          // Not an http declaration: what it looks at is no url to compare with.
          {
            name: "other",
            value: {},
            http: http("https://example.com/a"),
            kind: "github_check",
            looks_at: ["https://example.com/a"],
            ...made,
          },
          {
            name: "bad",
            value: {},
            http: http("not a url"),
            kind: "http",
            looks_at: ["::"],
            ...made,
          },
          // Another origin on the same path (http sent on to https) is elsewhere.
          {
            name: "scheme",
            value: {},
            http: http("https://example.com/a", 1),
            kind: "http",
            looks_at: ["http://example.com/a"],
            ...made,
          },
          // A record written before basou 0.73.0 may keep a query or a user in
          // its final_url: that is drawn, as it can be what moved.
          {
            name: "query",
            value: {},
            http: http("https://example.com/a?sid=2"),
            moved: { status: "value", value: {}, http: http("https://example.com/a?sid=1") },
            kind: "http",
            looks_at: ["https://example.com/a"],
            ...made,
          },
          {
            name: "user",
            value: {},
            http: http("https://u@example.com/a#top"),
            kind: "http",
            looks_at: ["https://example.com/a"],
            ...made,
          },
          // Declared since the previous record: new, and drawn as any other.
          {
            name: "fresh",
            value: {},
            http: http("https://example.com/a"),
            moved: { status: "none" },
            kind: "http",
            looks_at: ["https://example.com/a"],
            ...made,
          },
        ],
      },
    });
    const cells = drawn
      .find((n) => n.tag === "tr")
      .slice(1)
      .filter((r) => r.className === "")
      .map((r) => (r.children[1] as Node).children.map((x) => x.text()));
    expect(cells).toEqual([
      [`200${DOT}redirects 0`],
      [`200${DOT}redirects 1${DOT}https://example.com/b`],
      [
        "changed",
        `200${DOT}redirects 0`,
        `previous: 200${DOT}redirects 1${DOT}https://example.com/old`,
      ],
      [`200${DOT}redirects 0${DOT}https://example.com/a`],
      [`200${DOT}redirects 0${DOT}not a url`],
      [`200${DOT}redirects 1${DOT}https://example.com/a`],
      [
        "changed",
        `200${DOT}redirects 0${DOT}https://example.com/a?sid=2`,
        `previous: 200${DOT}redirects 0${DOT}https://example.com/a?sid=1`,
      ],
      [`200${DOT}redirects 0${DOT}https://u@example.com/a#top`],
      ["new", `200${DOT}redirects 0`],
    ]);
  });

  it("draws when an observation was made as a time, a day alone as it is, with what it holds in the title", () => {
    const { call } = drawing(["observations"]);
    const drawn = call("observations", {
      summary: {
        text: "",
        tiles: [],
        observed: [
          { name: "a", value: 1, observed_at: "2026-10-23T06:05:58.369Z", source: "s" },
          { name: "b", value: 2, observed_at: "2026-10-23T15:05:00+09:00", source: "s" },
          { name: "c", value: 3, observed_at: "2026-10-23", source: "s" },
          { name: "d", value: 4, observed_at: "yesterday", source: "s" },
        ],
      },
    });
    const at = drawn
      .find((n) => n.tag === "tr")
      .slice(1)
      .filter((r) => r.className === "")
      .map((r) => r.children[2] as Node);
    expect(at.map((td) => td.textContent)).toEqual([
      new Date("2026-10-23T06:05:58.369Z").toLocaleString("en-US"),
      new Date("2026-10-23T15:05:00+09:00").toLocaleString("en-US"),
      "2026-10-23",
      "yesterday",
    ]);
    expect(at.map((td) => td.attrs.title)).toEqual([
      "2026-10-23T06:05:58.369Z",
      "2026-10-23T15:05:00+09:00",
      "2026-10-23",
      "yesterday",
    ]);
  });

  it("draws every measure in a table, with its lanes and how much a number moved", () => {
    const { call } = drawing(["measures"]);
    const drawn = call("measures", {
      measures: [
        { id: "src", value: 90, unit: "lines", lanes: ["Core", "Docs"], delta: -10 },
        { id: "test", value: null, unit: "lines", lanes: [], delta: null },
        { id: "latest", value: "20260401", unit: "name", lanes: ["Docs"], delta: null },
        { id: "mig", value: ["db/a.sql", "db/b.sql"], unit: "files", lanes: [], delta: null },
        { id: "pages", value: 1234.5, unit: "pages", lanes: [], delta: 0.5 },
        { id: "same", value: 3, unit: "files", lanes: [], delta: 0 },
      ],
    });
    const rows = drawn.find((n) => n.tag === "tr").map((r) => r.children.map((c) => c.text()));
    expect(rows).toEqual([
      ["Measure", "Value", "Since the previous record", "Drawn in"],
      ["src", "90 lines", "-10", "Core, Docs"],
      ["test", "not measured", "", "-"],
      // A string is no amount: no unit. The paths of a file_paths by how many.
      ["latest", "20260401", "", "Docs"],
      ["mig", "2 files", "", "-"],
      ["pages", "1,234.5 pages", "+0.5", "-"],
      ["same", "3 files", "0", "-"],
    ]);
    // How much a number moved, beside it and never broken; the lanes, words,
    // break between them only.
    const first = drawn.find((n) => n.tag === "tr")[1];
    expect(first?.children.map((c) => c.className)).toEqual(["", "wrap", "n", "lanes"]);
    expect(call("measures", { measures: [] }).text()).toContain("No measures are declared.");
  });

  it("draws the repos a record measured, saying what a record of version 1 or 2 did not measure", () => {
    const { call } = drawing(["missingIn", "reposTable", "recordRepos"]);
    const repo = {
      path: ".",
      name: "app",
      head: "0123456789abcdef0123456789abcdef01234567",
      branch: "main",
      last_commit: null,
      commits: 2,
      files: 7,
      uncommitted: 0,
      base: "origin/main",
      behind: 3,
      ahead: 1,
      fetched_at: null,
    };
    const S = boardPageStrings("en");
    const footnotes = (at: string[]) => ({ not_found: at.map((a) => ({ at: a, reason: "x" })) });
    const cells = (node: Node) => node.find((n) => n.tag === "td").map((c) => c.textContent);
    const v3 = call("recordRepos", {
      repos: { record_version: 3, base_measured: true, list: [repo] },
      footnotes: footnotes([]),
    });
    expect(cells(v3)).toEqual([
      "app",
      "main",
      "0123456",
      "-",
      "2",
      "7",
      "0",
      "origin/main",
      "3",
      "1",
      "-",
    ]);
    // Its heads break between words only (keep-all on table.repos th).
    expect(v3.find((n) => n.tag === "table").map((t) => t.className)).toEqual(["grid repos"]);
    // Files the record could not measure are said to be.
    const noFiles = call("recordRepos", {
      repos: { record_version: 3, base_measured: true, list: [{ ...repo, files: null }] },
      footnotes: footnotes(["repos[.].files"]),
    });
    expect(cells(noFiles)[5]).toBe("not measured");
    expect(v3.text()).not.toContain("did not measure");
    const older = {
      ...repo,
      base: null,
      behind: null,
      ahead: null,
    };
    const v2 = call("recordRepos", {
      repos: { record_version: 2, base_measured: false, list: [older] },
      // What it could not measure is said, by the name it had then.
      footnotes: footnotes(["repos[.].behind_main", "repos[.].base", "repos[.].ahead"]),
    });
    // Its files, which every version measured.
    expect(cells(v2)).toEqual([
      "app",
      "main",
      "0123456",
      "-",
      "2",
      "7",
      "0",
      "-",
      "not measured",
      "-",
      "-",
    ]);
    expect(v2.text()).toContain(
      "A record of version 2 did not measure the base branch, the commits ahead or the last fetch: they are drawn as -, and Behind is its behind_main.",
    );
    expect(v2.text()).not.toContain("undefined");
    const none = call("recordRepos", { repos: null, footnotes: footnotes([]) });
    expect(none.text()).toContain(S.record.reposUnread);
  });

  it("draws the components a record found by lane, then those in no lane, not registered and gone", () => {
    const { call } = drawing(["recordComponents"]);
    const S = boardPageStrings("en");
    const drawn = call("recordComponents", {
      components: {
        measured: true,
        reasons: [],
        lanes: [
          {
            id: "core",
            name: "Core",
            components: [
              { key: "app", kinds: ["manifest"] },
              { key: "app/db", kinds: null },
              {
                key: "app/web",
                kinds: ["edge", "manifest"],
                kind_changed: { before: ["manifest"], after: ["edge", "manifest"] },
              },
            ],
          },
          { id: "docs", name: "Docs", components: [] },
        ],
        uncounted: [{ key: "app/scripts", kinds: ["marker"], note: "tooling" }],
        unacknowledged: [{ key: "app/new", kinds: ["ci"] }],
        gone: ["app/db"],
      },
    });
    const items = (ul: Node | undefined) => ul?.children.map((li) => li.text());
    // Those in no lane folded, closed, under how many they are.
    const flow = drawn.children.slice(1).map((n) =>
      n.tag === "ul"
        ? items(n)
        : n.tag === "details"
          ? {
              open: n.attrs.open,
              summary: [n.children[0]?.tag, n.children[0]?.text()],
              items: items(n.children[1]),
            }
          : n.text(),
    );
    expect(flow).toEqual([
      "Core",
      [
        "app  manifest",
        "app/db  not found",
        "app/web  edge, manifestwas manifest in the previous record",
      ],
      "Docs",
      S.record.noComponentInLane,
      {
        open: undefined,
        summary: ["summary", "Counted in no lane (1)"],
        items: ["app/scripts  markertooling"],
      },
      S.record.unacknowledged,
      ["app/new  ci"],
      S.record.gone,
      ["app/db"],
    ]);
    // Only they are folded.
    expect(drawn.find((n) => n.tag === "details")).toHaveLength(1);
    const many = call("recordComponents", {
      components: {
        measured: true,
        reasons: [],
        lanes: [],
        uncounted: Array.from({ length: 1234 }, (_, i) => ({ key: `c${i}`, kinds: ["marker"] })),
        unacknowledged: [],
        gone: [],
      },
    });
    const [folded] = many.find((n) => n.tag === "details");
    expect(folded?.children[0]?.text()).toBe("Counted in no lane (1,234)");
    expect(folded?.find((n) => n.tag === "li")).toHaveLength(1234);
    const notMeasured = call("recordComponents", {
      components: {
        measured: false,
        reasons: ["two repos are in directories of the same name"],
        lanes: [],
        uncounted: [],
        unacknowledged: [],
        gone: null,
      },
    });
    expect(notMeasured.text()).toContain(S.record.componentsNotMeasured);
    expect(notMeasured.text()).toContain("two repos are in directories of the same name");
    const unknown = call("recordComponents", {
      components: {
        measured: true,
        reasons: [],
        lanes: [],
        uncounted: [],
        unacknowledged: [],
        gone: null,
      },
    });
    expect(unknown.text()).toContain(S.record.goneUnknown);
    // None in no lane: said under its heading, with nothing to fold.
    expect(unknown.find((n) => n.tag === "details")).toEqual([]);
    expect(unknown.children.slice(1, 3).map((n) => [n.tag, n.text()])).toEqual([
      ["h3", S.record.uncounted],
      ["p", S.record.none],
    ]);
    expect(call("recordComponents", { components: null }).text()).toContain(
      S.record.componentsUnread,
    );
  });

  it("lists the cells that moved under the matrix with the state each had, and gives their mark a place in the legend", () => {
    const { call } = drawing(["matrix"]);
    const S = boardPageStrings("en");
    const matrix = (cells: unknown[]) =>
      call("matrix", {
        matrix: {
          anomalies: [],
          stages: [
            { id: "03", meaning: "Built" },
            { id: "04", meaning: "Merged" },
          ],
          lanes: [{ id: "out", name: "Outbound", cells }],
        },
      });
    const drawn = matrix([
      { state: "done", moved_from: "blocked" },
      { state: "part", moved_from: "none" },
    ]);
    const [legend] = drawn.find((n) => n.className === "legend");
    expect(legend?.find((n) => n.className === "moved-key")).toHaveLength(1);
    expect(legend?.text()).toContain(S.matrix.movedKey);
    const [moved] = drawn.find((n) => n.tag === "ul" && n.className === "moved");
    expect(moved?.children.map((li) => li.text())).toEqual([
      `Outbound 03: ${S.states.blocked} \u2192 ${S.states.done}`,
      `Outbound 04: ${S.states.none} \u2192 ${S.states.part}`,
    ]);
    // Nothing moved: no mark in the legend, no list.
    const still = matrix([{ state: "done" }, { state: "none" }]);
    expect(still.find((n) => n.className === "moved-key")).toEqual([]);
    expect(still.find((n) => n.className === "moved")).toEqual([]);
    expect(still.text()).not.toContain(S.matrix.movedKey);
  });

  it("draws a state it does not know by its name as written, and a name every object has as a state too", () => {
    const { call } = drawing(["matrix", "lanes"]);
    const S = boardPageStrings("en");
    const drawn = call("matrix", {
      matrix: {
        anomalies: [{ lane: "Core", stage: "01", state: "toString", before: "02" }],
        stages: [
          { id: "01", meaning: "Concept" },
          { id: "02", meaning: "Spec" },
          { id: "03", meaning: "Built" },
        ],
        lanes: [
          {
            id: "core",
            name: "Core",
            cells: [
              { state: "toString" },
              { state: "part_verified", moved_from: "done" },
              { state: "done", moved_from: "constructor" },
            ],
          },
        ],
      },
    });
    const cells = drawn.find((n) => n.tag === "td");
    expect(cells.map((td) => td.attrs["data-state"])).toEqual([
      "toString",
      "part_verified",
      "done",
    ]);
    // A state it knows by its mark; one it does not by its name, with no mark.
    expect(cells.map((td) => td.children.map((c) => [c.className, c.text()]))).toEqual([
      [["st other", "toString"]],
      [["st other", "part_verified"]],
      [["st done", ""]],
    ]);
    expect(cells.map((td) => td.attrs.title)).toEqual([
      "toString",
      `part_verified  (${S.matrix.moved.replace("{state}", S.states.done)})`,
      `${S.states.done}  (${S.matrix.moved.replace("{state}", "constructor")})`,
    ]);
    const [moved] = drawn.find((n) => n.tag === "ul" && n.className === "moved");
    expect(moved?.children.map((li) => li.text())).toEqual([
      `Core 02: ${S.states.done} \u2192 part_verified`,
      `Core 03: constructor \u2192 ${S.states.done}`,
    ]);
    expect(drawn.text()).not.toContain("function");
    // The legend lists the states it knows, each once, and the mark of a
    // part cell with what is left to confirm.
    const [legend] = drawn.find((n) => n.className === "legend");
    expect(legend?.find((n) => n.className.startsWith("st ")).map((n) => n.className)).toEqual([
      "st done",
      "st part",
      "st blocked",
      "st shelved",
      "st none",
      "st unverified",
      "st part unconfirmed",
    ]);
  });

  it("puts each stage's meaning in its head's title, and draws a stage by its id alone on a narrow screen, with the meanings listed under the matrix", () => {
    const { call } = drawing(["matrix"]);
    const drawn = call("matrix", {
      matrix: {
        anomalies: [],
        stages: [
          { id: "01", meaning: "Concept" },
          { id: "02", meaning: "Spec <b>x</b>" },
        ],
        lanes: [{ id: "core", name: "Core", cells: [{ state: "done" }, { state: "none" }] }],
      },
    });
    const stages = drawn.find((n) => n.tag === "th" && n.className === "stage");
    expect(stages.map((th) => th.attrs.title)).toEqual(["Concept", "Spec <b>x</b>"]);
    // The id, and the meaning in an element of its own, which a narrow screen hides.
    expect(stages.map((th) => th.children.map((c) => [c.tag, c.className, c.text()]))).toEqual([
      [
        ["b", "", "01"],
        ["span", "meaning", "Concept"],
      ],
      [
        ["b", "", "02"],
        ["span", "meaning", "Spec <b>x</b>"],
      ],
    ]);
    // A screen reader reads the meaning once, as the title, not again as the text.
    expect(stages.map((th) => th.children[1]?.attrs["aria-hidden"])).toEqual(["true", "true"]);
    // The meanings listed under the matrix, as text.
    const [listed] = drawn.find((n) => n.tag === "ul" && n.className === "stage-meanings");
    expect(listed?.children.map((li) => li.text())).toEqual(["01 Concept", "02 Spec <b>x</b>"]);
    // The page's style, without its comments, and the rules of a part of it.
    const style = BOARD_HTML.slice(
      BOARD_HTML.indexOf("<style>") + "<style>".length,
      BOARD_HTML.indexOf("</style>"),
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = (css: string) =>
      Object.fromEntries(
        [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1]?.trim(), m[2]?.trim()]),
      );
    const opener = "@media (max-width: 600px) {";
    const start = style.indexOf(opener);
    expect(start).toBeGreaterThan(-1);
    const end = style.indexOf("\n  }", start) + "\n  }".length;
    const narrow = rules(style.slice(start + opener.length, end - 1));
    expect(narrow).toEqual({
      "table.matrix th.stage": "min-width: 0; padding: 4px 2px;",
      "table.matrix th.stage .meaning": "display: none;",
      "table.matrix td.cell": "font-size: 16px; padding: 4px 2px;",
      // The row of lanes done takes no more room than a cell, and wraps.
      "table.matrix td.reached": "padding: 4px 2px; white-space: normal;",
      // A long lane name wraps, in a column of a width it cannot pass.
      "table.matrix th:first-child": "max-width: 10em; overflow-wrap: anywhere;",
      ".stage-meanings": "display: block;",
      // A table's notes wrap at the width of their scroll, at its left edge as
      // it scrolls; 100vw stays for a browser that knows no container units.
      ".scroll": "container-type: inline-size;",
      "tr.notes td, tr.source td": "padding-right: 0;",
      "tr.notes ul.sub, tr.source div.sub":
        "position: sticky; left: 0; max-width: calc(100vw - 32px); max-width: 100cqw;",
      // An observation's source leaves its column for a row of its own.
      "th.source, td.source": "display: none;",
      "tr.source": "display: table-row;",
    });
    // Its rules take the place of those of the same weight only by coming after them.
    for (const selector of [
      "table.matrix th.stage {",
      "table.matrix td.cell {",
      "table.matrix td.reached {",
      ".stage-meanings {",
    ]) {
      const at = style.indexOf(selector);
      expect(at, selector).toBeGreaterThan(-1);
      expect(at, selector).toBeLessThan(start);
    }
    expect(style.indexOf("table.matrix", end)).toBe(-1);
    expect(style.indexOf(".stage-meanings", end)).toBe(-1);
    // Wider, a table that fits draws its notes as before.
    expect(style.indexOf("tr.notes ul.sub")).toBeGreaterThan(start);
    expect(style.indexOf("tr.notes ul.sub", end)).toBe(-1);
    // Wider screens draw the matrix as before: its meanings in the heads, no list.
    const wide = rules(style.slice(0, start) + style.slice(end));
    expect(wide["tr.notes td"]).toBe("padding-top: 0;");
    // Wider, the source stays in its column and its row is not drawn; the
    // rule comes before the narrow one, which takes its place by coming after.
    expect(wide["tr.source"]).toBe("display: none;");
    expect(style.indexOf("tr.source { display: none; }")).toBeLessThan(start);
    expect(wide["td.n"]).toBe("white-space: nowrap;");
    // The frame of the page is not a cell's: a value's cell, of class wrap,
    // keeps the padding of the cells beside it.
    expect(wide["div.wrap"]).toBe("max-width: 1100px; margin: 0 auto; padding: 16px;");
    expect(Object.keys(wide).filter((selector) => /(^|[\s,])\.wrap\b/.test(selector))).toEqual([]);
    expect(wide["td.wrap"]).toBe("overflow-wrap: anywhere; min-width: 10em;");
    expect(wide["td.lanes, table.repos th"]).toBe("word-break: keep-all;");
    expect(wide["table.matrix th.stage"]).toContain("min-width: 64px;");
    expect(wide["table.matrix td.cell"]).toContain("font-size: 18px;");
    expect(Object.keys(wide).filter((selector) => selector.includes("meaning"))).toEqual([
      ".stage-meanings",
    ]);
    expect(wide[".stage-meanings"]).toContain("display: none;");
    for (const [selector, body] of Object.entries(wide)) {
      if (selector.includes("th.stage")) expect(body, selector).not.toContain("display: none");
    }
    expect(wide[".scroll"]).toContain("overflow-x: auto;");
  });

  it("draws the paths of a file_paths measure as a count, with the paths folded under it", () => {
    const { call } = drawing(["lanes"]);
    const drawn = call("lanes", {
      lanes: [
        {
          id: "core",
          name: "Core",
          now: null,
          attention: [],
          prose: null,
          measures: [
            { id: "latest", value: "20260401", unit: "name" },
            { id: "migrations", value: ["db/a.sql", "db/<b>.sql"], unit: "files" },
            { id: "gone", value: null, unit: "files" },
            { id: "pages", value: 1200, unit: "pages" },
          ],
          flags: { live: false, blocked: false, unverified: false },
        },
      ],
    });
    const items = drawn.find((n) => n.tag === "li" && n.find((c) => c.tag === "li").length === 1);
    // A string is no amount: it is drawn without the unit, a number with it.
    expect(items.map((n) => n.text())).toEqual([
      "latest: 20260401",
      "db/a.sql",
      "db/<b>.sql",
      "gone: not measured",
      "pages: 1,200 pages",
    ]);
    const [details] = drawn.find((n) => n.tag === "details");
    expect(details?.attrs.open).toBeUndefined();
    expect(details?.find((n) => n.tag === "summary").map((n) => n.text())).toEqual([
      "migrations: 2 files",
    ]);
  });

  it("draws what a JSON pointer read, the lanes and the groups of an observation, and the notes of each group once", () => {
    const { call } = drawing(["observations"]);
    const S = boardPageStrings("en");
    const DOT = ` ${String.fromCodePoint(0xb7)} `;
    const made = { observed_at: "2026-11-30T00:00:00Z", source: "https://example.com/api" };
    const drawn = call("observations", {
      summary: {
        text: "",
        tiles: [],
        previous_record: "none",
        observe_groups: [
          { keys: ["rel", "none"], notes: ["unauthenticated `api`"] },
          { keys: ["rel"], notes: ["one"] },
        ],
        observed: [
          {
            name: "rel",
            value: {},
            http: {
              status: 200,
              redirects: 0,
              final_url: "https://example.com/api",
              body: { json_count: 3, json_capture: "v1.2.3" },
            },
            kind: "http",
            looks_at: ["https://example.com/api"],
            lanes: ["Core", "Docs"],
            groups: [0, 1],
            ...made,
          },
          {
            name: "none",
            value: {},
            http: {
              status: 200,
              redirects: 0,
              final_url: "https://example.com/api",
              body: { json_count: null, json_capture: null },
            },
            kind: "http",
            looks_at: ["https://example.com/api"],
            groups: [0],
            ...made,
          },
          {
            name: "typed",
            value: {},
            http: {
              status: 200,
              redirects: 0,
              final_url: "https://example.com/api",
              body: { json_capture: 2024 },
            },
            ...made,
          },
        ],
      },
    });
    const values = drawn.find((n) => n.tag === "td" && n.className === "wrap").map((n) => n.text());
    expect(values[0]).toBe(`200${DOT}redirects 0${DOT}json_count 3${DOT}json_capture "v1.2.3"`);
    expect(values[1]).toBe(`200${DOT}redirects 0${DOT}no json_count${DOT}no json_capture`);
    expect(values[2]).toContain(`json_capture 2024`);
    const subs = drawn.find((n) => n.className === "sub" && n.tag === "div").map((n) => n.text());
    expect(subs).toContain(S.observed.lanes.replace("{list}", "Core, Docs"));
    expect(subs).toContain(`notes [1]${DOT}notes [2]`);
    expect(subs).toContain("notes [1]");
    // Each group's notes once, under the table, numbered as the rows mark them.
    const [groups] = drawn.find((n) => n.tag === "ol");
    expect(groups?.children.map((li) => li.children[0]?.text())).toEqual(["rel, none", "rel"]);
    expect(groups?.find((n) => n.tag === "code").map((n) => n.text())).toEqual(["api"]);
    expect(drawn.text().split("unauthenticated")).toHaveLength(2);
  });

  it("draws in a lane's section the observations drawn in it, marked new or changed as in the table", () => {
    const { call } = drawing(["lanes"]);
    const made = { observed_at: "2026-11-30T00:00:00Z", source: "s" };
    const drawn = call("lanes", {
      summary: {
        observed: [
          { name: "npm", value: "1.2.0", moved: { status: "value", value: "1.1.0" }, ...made },
          { name: "users", value: 3, moved: { status: "none" }, ...made },
          { name: "other", value: "x", ...made },
        ],
      },
      lanes: [
        {
          id: "core",
          name: "Core",
          now: null,
          attention: [],
          prose: null,
          measures: [{ id: "pages", value: 12, unit: "pages" }],
          observed: ["npm", "users"],
          flags: { live: false, blocked: false, unverified: true },
        },
      ],
    });
    const S = boardPageStrings("en");
    const [lane] = drawn.find((n) => n.className === "lane");
    const texts = lane?.children.map((n) => n.text()) ?? [];
    expect(texts.indexOf(S.lane.observed)).toBeGreaterThan(texts.indexOf(S.lane.measures));
    const items = drawn.find((n) => n.tag === "li" && n.attrs["data-observed"] !== undefined);
    expect(items.map((n) => n.attrs["data-observed"])).toEqual(["npm", "users"]);
    expect(items[0]?.find((n) => n.className === "chip changed")).toHaveLength(1);
    expect(items[0]?.text()).toContain("npm: ");
    expect(items[0]?.text()).toContain("1.2.0");
    expect(items[1]?.find((n) => n.className === "chip added")).toHaveLength(1);
    expect(drawn.text()).not.toContain("other");
    // The lane's chip says it has cells to confirm.
    expect(lane?.find((n) => n.className === "chip unverified").map((n) => n.text())).toEqual([
      "has cells to confirm",
    ]);
  });

  it("marks a part cell with what is left to confirm, says it in the cell's title, and names the cells to confirm", () => {
    const { call } = drawing(["matrix", "summary"]);
    const S = boardPageStrings("en");
    const drawn = call("matrix", {
      matrix: {
        anomalies: [],
        stages: [
          { id: "01", meaning: "one" },
          { id: "02", meaning: "two" },
        ],
        lanes: [
          {
            id: "core",
            name: "Core",
            cells: [
              { stage: "01", state: "part", unconfirmed: "the store page" },
              { stage: "02", state: "part" },
            ],
          },
        ],
      },
    });
    const cells = drawn.find((n) => n.tag === "td" && n.className.startsWith("cell"));
    expect(cells.map((c) => c.children[0]?.className)).toEqual(["st part unconfirmed", "st part"]);
    expect(cells[0]?.attrs.title).toBe(`${S.states.part}  (not confirmed: the store page)`);
    expect(cells[1]?.attrs.title).toBe(S.states.part);
    const [legend] = drawn.find((n) => n.className === "legend");
    expect(legend?.text()).toContain("partly, the rest to confirm");
    const summary = call("summary", {
      summary: { text: "", tiles: [{ key: "unverified", value: 2, reported: true }], observed: [] },
    });
    expect(summary.find((n) => n.className === "k").map((n) => n.text())).toEqual([
      `Cells to confirm${S.reported}`,
    ]);
  });

  it("marks a lane's marks as reported, and leaves out of the period what was not measured", () => {
    const { call } = drawing(["lanes", "effort", "footnotes"]);
    const lane = (flags: Record<string, boolean>) => ({
      id: "core",
      name: "Core",
      now: null,
      attention: [],
      prose: null,
      measures: [],
      flags: { live: false, blocked: false, unverified: false, ...flags },
    });
    const heads = (flags: Record<string, boolean>) =>
      call("lanes", { lanes: [lane(flags)] }).find((n) => n.tag === "h3");
    expect(heads({ blocked: true })[0]?.find((n) => n.className === "reported")).toHaveLength(1);
    // A lane not started has its mark too, which the cells say.
    const notStarted = heads({})[0];
    expect(notStarted?.find((n) => n.className === "chip stage").map((n) => n.textContent)).toEqual(
      [boardPageStrings("en").states.none],
    );
    expect(notStarted?.find((n) => n.className === "reported")).toHaveLength(1);
    const effort = call("effort", {
      effort: {
        start: "2026-04-28",
        time_zone: null,
        elapsed_days: null,
        active_ms: { union: null, claude: null, codex: null },
        output_tokens: null,
        sessions_without_tokens: null,
        commits: null,
        milestones: [],
        active_days: null,
        daily: null,
        weeks: null,
      },
    }) as Node;
    const tiles = effort
      .find((n) => n.className === "tile")
      .map((t) => t.children.map((c) => c.text()));
    expect(tiles[0]).toEqual(["Elapsed", "not measured", "from 2026-04-28"]);
    // Nothing is said under a time not measured: no union, no divisor.
    expect(tiles.slice(2, 5)).toEqual([
      ["Claude", "not measured"],
      ["Codex", "not measured"],
      ["Per day", "not measured"],
    ]);
    expect(effort.text()).toContain(boardPageStrings("en").effort.noDays);
    expect(effort.find((n) => n.tag === "svg")).toHaveLength(0);
    const foot = call("footnotes", {
      footnotes: {
        notes: [],
        axis: { version: 1, review_needed: null, last_review: null, last_review_known: false },
        model: "m",
        not_found: [],
        measured_with: { basou: "0", build: null },
      },
    }) as Node;
    expect(foot.text()).toContain(boardPageStrings("en").footnotes.reviewUnknown);
    expect(foot.text()).not.toContain(boardPageStrings("en").footnotes.noReview);
  });

  it("draws a record's own review of the axis in the footnotes, reported, after the review before it", () => {
    const { call } = drawing(["footnotes"]);
    const foot = (axis: Record<string, unknown>) =>
      call("footnotes", {
        footnotes: {
          notes: [],
          axis: { version: 1, review_needed: false, last_review_known: true, ...axis },
          model: "m",
          not_found: [],
          measured_with: { basou: "0", build: null },
        },
      }) as Node;
    // The footnote items in order: the axis line, and the record's own review
    // right after it when there is one.
    const items = (node: Node) =>
      (node.find((n) => n.className === "foot")[0] as Node).children.map((li) => li.text());
    const AXIS = "Axis v1  /  ";
    const OWN = "This record reviews the axis (triggers: d, b): ";
    const last = { date: "2026-10-08", model: "M", from: "record", record: "REC" };
    const seed = { date: "2026-09-28", model: "M", from: "seed" };
    const own = { triggers: ["d", "b"], summary: "Moved `observe` in." };
    const reviewed = foot({ last_review: last, this_review: own });
    const ownItem = reviewed.find((n) => n.tag === "li").filter((li) => li.text().startsWith(OWN));
    expect(ownItem).toHaveLength(1);
    expect(ownItem[0]?.text()).toBe(`${OWN}Moved observe in.reported`);
    expect(ownItem[0]?.find((n) => n.tag === "code").map((c) => c.text())).toEqual(["observe"]);
    expect(ownItem[0]?.find((n) => n.className === "reported")).toHaveLength(1);
    // The review before it may be from a record, declared, none, or not known.
    for (const [axis, previous] of [
      [{ last_review: last }, "previous review 2026-10-08 by M (record REC)"],
      [{ last_review: seed }, "previous review 2026-09-28 by M (declared)"],
      [{ last_review: null }, "no review before this one on record"],
      [
        { last_review: null, last_review_known: false },
        "the previous review is not known (a record that may hold it could not be read)",
      ],
    ] as const) {
      const lines = items(foot({ ...axis, this_review: own }));
      const at = lines.findIndex((l) => l.startsWith(AXIS));
      expect(lines[at]).toBe(`${AXIS}${previous}  /  Review needed before this record: no`);
      expect(lines[at + 1]).toBe(`${OWN}Moved observe in.reported`);
      expect(lines.filter((l) => l.startsWith(OWN))).toHaveLength(1);
      expect(lines.join("\n")).not.toMatch(/last review/);
    }
    // A record that reviews nothing keeps the last review and the need as they were.
    for (const none of [{ this_review: null }, {}]) {
      for (const [axis, lastLine] of [
        [{ last_review: last }, "last reviewed 2026-10-08 by M (record REC)"],
        [{ last_review: seed }, "last reviewed 2026-09-28 by M (declared)"],
        [{ last_review: null }, "no review on record"],
        [
          { last_review: null, last_review_known: false },
          "the last review is not known (a record that may hold it could not be read)",
        ],
      ] as const) {
        const lines = items(foot({ ...axis, ...none }));
        expect(lines).toContain(`${AXIS}${lastLine}  /  Review needed: no`);
        expect(lines.join("\n")).not.toMatch(/This record reviews the axis|previous review/);
      }
    }
  });

  it("draws the days of the effort: Claude's time, the rest above it, the running total and the weeks", () => {
    const { call } = drawing(["effort"]);
    const day = (
      date: string,
      union: number | null,
      claude: number | null,
      cumulative: number | null,
    ) => ({
      date,
      union,
      claude,
      not_claude: union === null || claude === null ? null : union - claude,
      cumulative,
      commits: 1,
    });
    const H = 3_600_000;
    const effort = call("effort", {
      effort: {
        start: "2026-04-30",
        time_zone: "UTC",
        elapsed_days: 4,
        active_ms: { union: 6 * H, claude: 4 * H, codex: 3 * H },
        output_tokens: 1000,
        sessions_without_tokens: 0,
        commits: [{ repo: ".", count: 3 }],
        milestones: [
          { date: "2026-05-01", label: "Started", ref: "abc" },
          // Outside the days drawn: listed, not charted.
          { date: "2026-04-01", label: "Before", ref: "x" },
        ],
        active_days: 2,
        period_days: 4,
        daily: [
          day("2026-04-30", 2 * H, 2 * H, 2 * H),
          day("2026-05-01", 4 * H, 2 * H, 6 * H),
          day("2026-05-02", null, null, null),
          day("2026-05-03", 0, 0, null),
        ],
        weeks: [
          {
            week: "2026-04-27",
            union: 6 * H,
            claude: 4 * H,
            codex: 3 * H,
            active_days: 2,
            commits: 4,
          },
        ],
      },
    });
    const tiles = effort
      .find((n) => n.className === "tile")
      .map((t) => t.children.map((c) => c.text()));
    expect(tiles.map((t) => t[0])).toEqual([
      "Elapsed",
      "Active",
      "Claude",
      "Codex",
      "Per day",
      "Output tokens",
    ]);
    const DOT = ` ${String.fromCodePoint(0xb7)} `;
    // Over the four daily rows, today's included: one more than the days elapsed.
    expect(tiles[4]).toEqual([
      "Per day",
      "1h 30m",
      `over 4 days, today included${DOT}3h 00m a day worked`,
    ]);
    // Each tool's time is a union, said under it.
    expect(tiles[2]).toEqual(["Claude", "4h 00m", "overlaps counted once, not a sum of sessions"]);
    expect(tiles[3]).toEqual(["Codex", "3h 00m", "overlaps counted once, not a sum of sessions"]);
    const charts = effort.find((n) => n.tag === "svg");
    expect(charts).toHaveLength(3);
    const [timeline, daily, total] = charts as [Node, Node, Node];
    // One dot on the line for the milestone within the days, and its label.
    expect(timeline.find((n) => n.attrs.class === "dot")).toHaveLength(1);
    // Each by its number in the list under the charts, which is numbered.
    expect(timeline.find((n) => n.attrs.class === "dot")[0]?.text()).toBe(
      "1. 2026-05-01  Started  abc",
    );
    expect(
      effort.find((n) => n.tag === "ol" && n.className === "milestones")[0]?.children,
    ).toHaveLength(2);
    expect(timeline.text()).toContain("Started");
    expect(timeline.text()).not.toContain("Before");
    expect(effort.text()).toContain("Before");
    // Bars only where there was time: Claude on both days, the rest on the second, above Claude.
    const bars = (cls: string) => daily.find((n) => n.tag === "rect" && n.attrs.class === cls);
    expect(bars("claude")).toHaveLength(2);
    expect(bars("other")).toHaveLength(1);
    const [claude2, other2] = [bars("claude")[1] as Node, bars("other")[0] as Node];
    // The top of the stack is the day's total; the gap comes out of the upper bar.
    const at = (n: Node, key: string) => Number(n.attrs[key]);
    expect(at(other2, "y") + at(other2, "height")).toBeLessThan(at(claude2, "y"));
    expect(at(claude2, "y") - at(other2, "y")).toBeCloseTo(at(claude2, "height"), 5);
    expect(daily.find((n) => n.attrs.class === "hit").map((r) => r.text())[1]).toBe(
      "2026-05-01: active 4h 00m (Claude 2h 00m, not Claude 2h 00m), commits 1",
    );
    // The running total stops at the first day not measured.
    const line = total.find((n) => n.tag === "path")[0] as Node;
    expect(line.attrs.d?.trim().split(" L").length).toBe(2);
    expect(total.find((n) => n.attrs.class === "ms")).toHaveLength(1);
    // Its labels in a band of their own over the plot, which the running
    // total and the milestones' lines do not enter.
    const top = Number(total.find((n) => n.attrs.class === "ms")[0]?.attrs.y1);
    const labels = total.find((n) => n.attrs.class === "ms-label");
    expect(labels.map((n) => n.textContent)).toEqual(["Started"]);
    for (const label of labels) expect(Number(label.attrs.y)).toBeLessThanOrEqual(top - 9);
    const ys = (line.attrs.d ?? "")
      .trim()
      .split(/[ML]/)
      .filter((p) => p.trim() !== "")
      .map((p) => Number(p.trim().split(" ")[1]));
    expect(ys.length).toBeGreaterThan(0);
    for (const y of ys) expect(y).toBeGreaterThanOrEqual(top);
    expect(total.attrs.viewBox).toBe("0 0 760 258");
    // The title of a milestone's day names it, for a label not drawn.
    const titles = total.find((n) => n.attrs.class === "hit").map((r) => r.text());
    expect(titles.filter((t) => t.includes("Started"))).toEqual([
      "2026-05-01: 6h 00m in all  /  1. Started  abc",
    ]);
    const weekRows = effort.find((n) => n.tag === "tr").map((r) => r.children.map((c) => c.text()));
    expect(weekRows[1]).toEqual(["week of 2026-04-27", "6h 00m", "4h 00m", "3h 00m", "2", "4"]);
    // With no Codex session at all, its column says so rather than not measured.
    const solo = call("effort", {
      effort: {
        start: "2026-04-30",
        time_zone: "UTC",
        elapsed_days: 0,
        active_ms: { union: 2 * H, claude: 2 * H, codex: null },
        output_tokens: 0,
        sessions_without_tokens: 0,
        commits: [],
        milestones: [],
        active_days: 1,
        period_days: 1,
        daily: [day("2026-04-30", 2 * H, 2 * H, 2 * H)],
        weeks: [
          {
            week: "2026-04-27",
            union: 2 * H,
            claude: 2 * H,
            codex: null,
            active_days: 1,
            commits: 1,
          },
        ],
      },
    });
    const soloRows = solo.find((n) => n.tag === "tr").map((r) => r.children.map((c) => c.text()));
    expect(soloRows[1]?.[3]).toBe("-");
    // On the first day, the day so far is the day.
    const soloTiles = solo
      .find((n) => n.className === "tile")
      .map((t) => t.children.map((c) => c.text()));
    expect(soloTiles[4]).toEqual([
      "Per day",
      "2h 00m",
      `over 1 days, today included${DOT}2h 00m a day worked`,
    ]);
    // No Codex session is said as before, with nothing under it.
    expect(soloTiles[3]).toEqual(["Codex", "no Codex session"]);
    expect(soloTiles[2]).toEqual([
      "Claude",
      "2h 00m",
      "overlaps counted once, not a sum of sessions",
    ]);
  });

  it("counts the cells and the decisions, says what moved since the previous record, and marks what was measured another way", () => {
    const { call } = drawing([
      "summary",
      "matrix",
      "composition",
      "missingIn",
      "reposTable",
      "recordRepos",
      "recordComponents",
      "effort",
      "footnotes",
    ]);
    const S = boardPageStrings("en");
    const DOT = ` ${String.fromCodePoint(0xb7)} `;
    const changed = [
      { section: "trail", before: 1, after: 2 },
      { section: "repos", before: null, after: 1 },
      { section: "effort", before: 2, after: 3 },
    ];
    const footnotes = {
      notes: [],
      axis: { version: 1, review_needed: false, last_review: null, last_review_known: true },
      model: "m",
      not_found: [],
      measured_with: { basou: "1.4.0", build: null },
      methods_changed: changed,
    };
    const summary = call("summary", {
      summary: {
        text: "",
        observed: [],
        tiles: [
          { key: "shelved", value: 1, reported: true },
          { key: "part", value: 3, reported: true },
          { key: "open_tracks", value: 6, delta: -2, reported: false },
          { key: "decisions", value: 2626, detail: 2497, delta: 5, reported: false },
          { key: "sessions", value: 12, detail: 2, reported: false },
        ],
      },
      footnotes,
    });
    const tiles = summary
      .find((n) => n.className === "tile")
      .map((t) => t.children.map((c) => c.text()));
    expect(tiles).toEqual([
      [`Shelved cells${S.reported}`, "1"],
      [`Cells partly done${S.reported}`, "3"],
      [
        "Open tracks",
        "6",
        `-2 since the previous record${DOT}measured another way since the previous record`,
      ],
      [
        "Decisions",
        "2,626",
        `2,497 not voided${DOT}+5 since the previous record${DOT}measured another way since the previous record`,
      ],
      // The trail's method changed, not the integrity's.
      ["Sessions in the trail", "12", "2 not verified"],
    ]);
    // Under the lanes, how many are done and partly done at each stage.
    const matrix = call("matrix", {
      matrix: {
        anomalies: [],
        stages: [
          { id: "01", meaning: "one" },
          { id: "02", meaning: "two" },
        ],
        lanes: [
          {
            id: "core",
            name: "Core",
            cells: [
              { stage: "01", state: "done" },
              { stage: "02", state: "part" },
            ],
          },
        ],
        reached: [
          { stage: "01", done: 1, part: 0 },
          { stage: "02", done: 0, part: 1 },
        ],
      },
    });
    const reached = matrix.find((n) => n.tag === "tr" && n.className === "reached");
    expect(reached).toHaveLength(1);
    expect(reached[0]?.children.map((c) => c.text())).toEqual([S.matrix.reached, "1", "0 +1"]);
    expect(reached[0]?.children[2]?.attrs.title).toBe("02: lanes done 0, lanes partly done 1");
    // A matrix of a page from before it was counted has no such row.
    const older = call("matrix", {
      matrix: { anomalies: [], stages: [{ id: "01", meaning: "one" }], lanes: [] },
    });
    expect(older.find((n) => n.className === "reached")).toHaveLength(0);
    // A ratio as a percentage, the ratio itself in its title.
    const ratio = (value: number | null) => ({
      id: "r",
      label: "R",
      value,
      numerator: { id: "a", value: 1, unit: "lines" },
      denominator: { id: "b", value: 1, unit: "lines" },
    });
    const shares = call("composition", {
      composition: [
        ratio(1.3846),
        ratio(0.25),
        ratio(0.0004),
        ratio(0.00099),
        ratio(0),
        ratio(null),
      ],
    })
      .find((n) => n.tag === "td" && n.className === "n")
      .map((c) => [c.textContent, c.attrs.title]);
    expect(shares).toEqual([
      ["138.5%", "1.3846"],
      ["25%", "0.25"],
      ["<0.1%", "0.0004"],
      // The title is the ratio as it is, not rounded as a number is drawn.
      ["<0.1%", "0.00099"],
      ["0%", "0"],
      ["not measured", "not measured"],
    ]);
    // Each count of a repo with how much it moved, when it moved.
    const repo = {
      path: ".",
      name: "app",
      head: "0123456789abcdef0123456789abcdef01234567",
      branch: "main",
      last_commit: null,
      commits: 20,
      files: 7,
      uncommitted: 0,
      base: "origin/main",
      behind: 0,
      ahead: 0,
      fetched_at: null,
    };
    const repos = call("recordRepos", {
      repos: {
        record_version: 3,
        base_measured: true,
        list: [
          { ...repo, delta: { commits: 4, files: 0, uncommitted: -1 } },
          {
            ...repo,
            path: "../lib",
            name: "lib",
            delta: { commits: null, files: 0, uncommitted: 0 },
          },
          { ...repo, path: "../new", name: "new" },
        ],
      },
      footnotes,
    });
    const counts = repos
      .find((n) => n.tag === "tr")
      .slice(1)
      .map((r) =>
        r.children.filter((c) => c.attrs["data-field"] !== undefined).map((c) => c.text()),
      );
    expect(counts).toEqual([
      ["20 (+4)", "7", "0 (-1)"],
      ["20", "7", "0"],
      ["20", "7", "0"],
    ]);
    expect(repos.text()).toContain(S.record.reposDelta);
    const chip = (node: Node) =>
      node.find((n) => n.tag === "h2")[0]?.find((n) => n.className === "chip method") ?? [];
    expect(chip(repos).map((n) => n.textContent)).toEqual([S.record.methodChanged]);
    // None moved: nothing to say of the brackets.
    const still = call("recordRepos", {
      repos: { record_version: 3, base_measured: true, list: [repo] },
      footnotes: { ...footnotes, methods_changed: [] },
    });
    expect(still.text()).not.toContain(S.record.reposDelta);
    expect(chip(still)).toHaveLength(0);
    // Repos not in a shape the page reads are marked too.
    expect(chip(call("recordRepos", { repos: null, footnotes })).map((n) => n.textContent)).toEqual(
      [S.record.methodChanged],
    );
    // The components' method did not change; the effort's did, on a record's page alone.
    expect(chip(call("recordComponents", { components: null, footnotes }))).toHaveLength(0);
    const effortOf = { effort: EMPTY_EFFORT, footnotes };
    expect(chip(call("effort", effortOf, false))).toHaveLength(1);
    expect(chip(call("effort", effortOf, true))).toHaveLength(0);
    // The footnotes list the sections, each from the version it was to the one it is.
    const foot = call("footnotes", { footnotes });
    const said = foot.find((n) => n.attrs["data-methods"] === "changed");
    expect(said.map((n) => n.text())).toEqual([
      "Measured another way since the previous record: trail 1 \u2192 2, repos - \u2192 1, effort 2 \u2192 3. What moved in these sections may be the method's doing as well as the work's.",
    ]);
    expect(
      call("footnotes", { footnotes: { ...footnotes, methods_changed: [] } }).find(
        (n) => n.attrs["data-methods"] === "changed",
      ),
    ).toHaveLength(0);
  });

  it("labels the months under a chart without crowding, and the milestones inside it without overlap", () => {
    const document = {
      createElementNS: (_ns: string, tag: string) => new Node(tag),
    };
    const fns = new Function(
      "document",
      [
        liftVar("SVGNS"),
        liftVar("CHART"),
        ...["svg", "monthTicks", "plotWidth", "dayX", "xAxis", "labelWidth", "placeLabels"].map(
          lift,
        ),
        "return { xAxis: xAxis, placeLabels: placeLabels, labelWidth: labelWidth, CHART: CHART };",
      ].join("\n"),
    )(document) as {
      xAxis: (days: { date: string }[], base: number) => Node[];
      placeLabels: (
        items: { x: number; text: string; short?: string }[],
        rows: number,
        centred: boolean,
      ) => { x: number; row: number; text: string }[];
      labelWidth: (text: string) => number;
      CHART: { w: number; left: number; right: number };
    };
    // A wide character is reckoned as wide as two narrow ones, near enough.
    expect(fns.labelWidth("ab")).toBeCloseTo(12.4, 5);
    expect(fns.labelWidth("\u5b9f\u88c5")).toBeCloseTo(22, 5);
    const days = Array.from({ length: 160 }, (_, i) => ({
      date: new Date(Date.UTC(2026, 3, 28 + i)).toISOString().slice(0, 10),
    }));
    // The start and 5/1, three days on, are too close: 5/1 is left out.
    expect(fns.xAxis(days, 100).map((n) => n.textContent)).toEqual([
      "4/28",
      "6/1",
      "7/1",
      "8/1",
      "9/1",
      "10/1",
    ]);
    const { w, left, right } = fns.CHART;
    const long = "a milestone with a rather long label";
    // At either edge a label is kept inside the chart, centred or beside its mark.
    for (const centred of [true, false]) {
      const [atRight, atLeft] = fns.placeLabels(
        [
          { x: w - right - 2, text: long },
          { x: left + 2, text: long },
        ],
        4,
        centred,
      );
      expect(atRight?.x).toBeGreaterThanOrEqual(left);
      expect((atRight?.x ?? 0) + long.length * 6.2).toBeLessThanOrEqual(w - right + 1e-9);
      expect(atLeft?.x).toBeGreaterThanOrEqual(left);
    }
    // Two marks close together take two rows; one far off goes back to the first.
    const placed = fns.placeLabels(
      [
        { x: 200, text: long },
        { x: 210, text: long },
        { x: 650, text: "far" },
      ],
      4,
      false,
    );
    expect(placed.map((p) => p.row)).toEqual([0, 1, 0]);
    // Where no row has room for a label, its short form goes where it fits;
    // where none has room even for that, it is not drawn (row -1).
    const crowded = fns.placeLabels(
      [
        { x: 200, text: long, short: "1" },
        { x: 180, text: long, short: "2" },
        { x: 200, text: long, short: "3" },
        { x: 200, text: long },
      ],
      1,
      false,
    );
    expect(crowded).toEqual([
      { x: 204, row: 0, text: long },
      { x: 184, row: 0, text: "2" },
      { x: 200, row: -1, text: long },
      { x: 200, row: -1, text: long },
    ]);
    // Many marks close together: of those drawn, none in a row runs into another.
    const many = fns.placeLabels(
      Array.from({ length: 14 }, (_, i) => ({
        x: 300 + i * 20,
        text: `milestone ${i + 1} with a label`,
        short: String(i + 1),
      })),
      4,
      false,
    );
    const drawnLabels = many.filter((p) => p.row !== -1);
    expect(drawnLabels.length).toBeGreaterThan(4);
    expect(drawnLabels.length).toBeLessThan(many.length);
    for (const a of drawnLabels) {
      for (const b of drawnLabels) {
        if (a === b || a.row !== b.row) continue;
        const [aEnd, bEnd] = [a.x + fns.labelWidth(a.text), b.x + fns.labelWidth(b.text)];
        expect(aEnd <= b.x || bEnd <= a.x, `${a.text} / ${b.text}`).toBe(true);
      }
    }
  });

  // A board measured on the spot, as the live route lays it out.
  const LIVE = {
    heading: {
      title: "Board",
      measured_at: "2026-10-05T03:00:00.000Z",
      complete: false,
      not_found: 1,
    },
    effort: {
      start: "2026-10-04",
      time_zone: "UTC",
      elapsed_days: 1,
      active_ms: { union: 3_600_000, claude: 3_600_000, codex: null },
      output_tokens: 10,
      sessions_without_tokens: 0,
      commits: [{ repo: ".", count: 2 }],
      milestones: [],
      active_days: 1,
      period_days: 2,
      daily: [
        {
          date: "2026-10-04",
          union: 3_600_000,
          claude: 3_600_000,
          not_claude: 0,
          cumulative: 3_600_000,
          commits: 2,
        },
        {
          date: "2026-10-05",
          union: 0,
          claude: 0,
          not_claude: 0,
          cumulative: 3_600_000,
          commits: 0,
        },
      ],
      weeks: [
        {
          week: "2026-09-28",
          union: 3_600_000,
          claude: 3_600_000,
          codex: null,
          active_days: 1,
          commits: 2,
        },
      ],
    },
    repos: [
      {
        path: ".",
        name: "app",
        head: "0123456789abcdef0123456789abcdef01234567",
        branch: null,
        last_commit: null,
        commits: 2,
        files: 5,
        uncommitted: 1,
        base: null,
        behind: null,
        ahead: null,
        fetched_at: null,
      },
    ],
    trail: {
      decisions_all: 3,
      decisions_live: 2,
      tracks_open: [{ id: "decision_01HXABCDEF1234567890ABCDEF", title: "<b>open</b>" }],
    },
    integrity: { by_status: { verified: 1 }, not_verified: 0, sessions: 1 },
    review_gaps: { by_verdict: { omission: 4 }, gaps: 4 },
    freshness: { newest_session_at: null, unimported: { new: 1, updated: 0, unverifiable: 0 } },
    components: [{ key: "app", kinds: ["ci", "manifest"] }],
    footnotes: {
      not_found: [
        { at: "freshness.newest_session_at", reason: "a session.yaml could not be read" },
      ],
      measured_with: { basou: "0.0.0-test", build: null },
    },
  };

  it("names each repo in the commits since the start as the repos table does", () => {
    const { call } = drawing(["effort"]);
    const S = boardPageStrings("en");
    const said = (b: object) => {
      const text = call("effort", b).text();
      const at = text.indexOf(S.effort.commits.replace("{list}", ""));
      expect(at).toBeGreaterThan(-1);
      return text.slice(at);
    };
    const line = (list: string) => S.effort.commits.replace("{list}", list);
    // A workspace that is one repo is at the path '.', which the line names.
    expect(said(LIVE)).toContain(line("app 2"));
    expect(said(LIVE)).not.toContain(line(". 2"));
    const record = (list: object[] | null) => ({
      effort: LIVE.effort,
      repos: list === null ? null : { record_version: 3, base_measured: true, list },
    });
    expect(said(record(LIVE.repos))).toContain(line("app 2"));
    // With no name to give, or no repos read, the path is drawn as before.
    expect(said(record([{ ...LIVE.repos[0], name: null }]))).toContain(line(". 2"));
    expect(said(record(null))).toContain(line(". 2"));
    expect(said({ effort: LIVE.effort })).toContain(line(". 2"));
    const two = {
      ...LIVE.effort,
      commits: [
        { repo: "site", count: 1 },
        { repo: ".", count: 2 },
      ],
    };
    expect(said({ ...LIVE, effort: two })).toContain(line("site 1  /  app 2"));
    // A path that is also a name an object has of its own is not one of the repos.
    const odd = { ...LIVE.effort, commits: [{ repo: "constructor", count: 1 }] };
    expect(said({ ...LIVE, effort: odd })).toContain(line("constructor 1"));
    // A repo at such a path is one of its own, named as the repos table names it.
    const proto = { ...LIVE.effort, commits: [{ repo: "__proto__", count: 1 }] };
    const at = record([{ ...LIVE.repos[0], path: "__proto__", name: "site" }]);
    expect(said({ ...at, effort: proto })).toContain(line("site 1"));
  });

  it("draws a board measured on the spot: what basou measured, nothing judged", () => {
    const names = [
      "missingIn",
      "liveTile",
      "liveHeading",
      "reposTable",
      "liveRepos",
      "liveTrail",
      "liveComponents",
      "liveFootnotes",
      "effort",
    ];
    const { call } = drawing(names);
    const S = boardPageStrings("en");
    const heading = call("liveHeading", LIVE, null);
    expect(heading.text()).toContain("Board");
    expect(heading.text()).toContain("Measured ");
    expect(heading.text()).toContain("1 could not be measured");
    expect(heading.find((n) => n.tag === "button").map((b) => b.textContent)).toEqual([
      S.live.remeasure,
    ]);

    const repos = call("liveRepos", LIVE);
    const cells = repos.find((n) => n.tag === "td").map((c) => c.textContent);
    // Nulls that mean so: a detached HEAD, no base, a last commit unread.
    expect(cells).toEqual(["app", "-", "0123456", "-", "2", "5", "1", "-", "-", "-", "-"]);
    expect(repos.find((n) => n.tag === "th").map((c) => [c.textContent, c.className])).toEqual([
      [S.live.repo, ""],
      [S.live.branch, ""],
      [S.live.head, ""],
      [S.live.lastCommit, ""],
      [S.live.commits, "n"],
      [S.live.files, "n"],
      [S.live.uncommitted, "n"],
      [S.live.base, ""],
      [S.live.behind, "n"],
      [S.live.ahead, "n"],
      [S.live.fetchedAt, ""],
    ]);
    // A base, the counts against it and when it was fetched.
    const compared = {
      ...LIVE,
      repos: [
        {
          ...LIVE.repos[0],
          base: "origin/master",
          behind: 3,
          ahead: 1,
          fetched_at: "2026-10-04T12:00:00.000Z",
        },
      ],
    };
    const comparedTds = call("liveRepos", compared).find((n) => n.tag === "td");
    const comparedCells = comparedTds.map((c) => c.textContent);
    expect(comparedCells.slice(7, 10)).toEqual(["origin/master", "3", "1"]);
    expect(comparedCells[10]).toBe(new Date("2026-10-04T12:00:00.000Z").toLocaleString("en-US"));
    expect(comparedTds.map((c) => c.className)).toEqual([
      "",
      "",
      "",
      "",
      "n",
      "n",
      "n",
      "",
      "n",
      "n",
      "",
    ]);
    // Nulls the measurement could not measure are said to be.
    const unmeasured = {
      ...LIVE,
      repos: [
        LIVE.repos[0],
        {
          ...LIVE.repos[0],
          path: "../gone",
          name: null,
          head: null,
          commits: null,
          files: null,
          uncommitted: null,
        },
      ],
      footnotes: {
        ...LIVE.footnotes,
        not_found: [
          ...LIVE.footnotes.not_found,
          { at: "repos[.].branch", reason: "x" },
          { at: "repos[../gone]", reason: "not a git repository" },
        ],
      },
    };
    const rows = call("liveRepos", unmeasured)
      .find((n) => n.tag === "tr")
      .slice(1)
      .map((row) => row.find((n) => n.tag === "td").map((c) => c.textContent));
    expect(rows).toEqual([
      ["app", "not measured", "0123456", "-", "2", "5", "1", "-", "-", "-", "-"],
      [
        "../gone",
        "not measured",
        "not measured",
        "not measured",
        "not measured",
        "not measured",
        "not measured",
        "not measured",
        "not measured",
        "not measured",
        "not measured",
      ],
    ]);
    // Each of the four the measurement could not measure is said to be.
    const fields = ["base", "behind", "ahead", "fetched_at"];
    const unmeasuredBase = {
      ...LIVE,
      footnotes: {
        ...LIVE.footnotes,
        not_found: fields.map((field) => ({ at: `repos[.].${field}`, reason: "x" })),
      },
    };
    expect(
      call("liveRepos", unmeasuredBase)
        .find((n) => n.tag === "td")
        .map((c) => c.textContent)
        .slice(7),
    ).toEqual(fields.map(() => S.tiles.notMeasured));

    const trail = call("liveTrail", LIVE);
    // The newest session was not measured: not "no session".
    expect(trail.text()).toContain(S.tiles.notMeasured);
    expect(trail.text()).not.toContain(S.live.noSession);
    expect(trail.text()).toContain("not imported: 1 new, 0 updated, 0 unverifiable");
    expect(trail.text()).toContain("Sessions by basou verify status: verified 1");
    expect(trail.text()).toContain("Units of work by basou review-gaps verdict: omission 4");
    const unknown = call("liveTrail", {
      ...LIVE,
      integrity: { by_status: null, not_verified: null, sessions: null },
      review_gaps: { by_verdict: null, gaps: null },
      freshness: { newest_session_at: null, unimported: null },
    });
    expect(unknown.text()).toContain(S.live.unimportedNotMeasured);
    expect(unknown.text()).toContain("Sessions by basou verify status: not measured");
    expect(unknown.text()).toContain("Units of work by basou review-gaps verdict: not measured");
    // A track's title is text, never markup.
    expect(trail.find((n) => n.tag === "b")).toEqual([]);
    expect(trail.text()).toContain("<b>open</b>");

    const components = call("liveComponents", LIVE);
    expect(components.find((n) => n.tag === "code").map((c) => c.textContent)).toEqual(["app"]);
    expect(components.text()).toContain("ci, manifest");

    const noBoard = call("liveFootnotes", LIVE, "no_board", true);
    for (const s of [S.live.note, S.live.judged, S.unavailable.noBoard, S.footnotes.notMeasured]) {
      expect(noBoard.text()).toContain(s);
    }
    expect(noBoard.text()).toContain(
      "freshness.newest_session_at: a session.yaml could not be read",
    );
    const asked = call("liveFootnotes", LIVE, null, false).text();
    expect(asked).not.toContain(S.unavailable.noBoard);
    // Asked for where records are: how a record comes to be is not said.
    expect(asked).not.toContain(S.live.judged);

    // The period and effort are drawn as a record's are.
    expect(call("effort", LIVE).find((n) => n.tag === "figure").length).toBeGreaterThan(0);
  });

  // Run the page's script as a browser would, with a fake DOM and a fake fetch
  // that answers each URL from `responses`. A browser's navigator and
  // document.execCommand are there only when given.
  async function runPage(
    search: string,
    responses: Record<string, unknown>,
    browser: { navigator?: unknown; execCommand?: (command: string) => unknown } = {},
  ) {
    const script = BOARD_HTML.slice(
      BOARD_HTML.indexOf("<script>") + "<script>".length,
      BOARD_HTML.indexOf("</script>"),
    );
    const byId: Record<string, Node> = {};
    const fetched: string[] = [];
    const document = {
      createElement: (tag: string) => new Node(tag),
      createElementNS: (_ns: string, tag: string) => new Node(tag),
      createTextNode: (text: string) => Object.assign(new Node("#text"), { textContent: text }),
      getElementById: (id: string) => {
        byId[id] ??= new Node("div");
        return byId[id];
      },
      documentElement: { lang: "" },
      title: "",
      body: new Node("body"),
      ...(browser.execCommand === undefined ? {} : { execCommand: browser.execCommand }),
    };
    const fetch = async (url: string) => {
      fetched.push(url);
      const body = responses[url];
      return {
        ok: body !== undefined,
        status: body === undefined ? 404 : 200,
        json: async () => body ?? { error: "Not found" },
      };
    };
    const location = { search, href: "" };
    new Function("document", "location", "fetch", "navigator", script)(
      document,
      location,
      fetch,
      browser.navigator,
    );
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    // A page that never drew has no navigation at all.
    const links = (byId.records?.find((n) => n.tag === "a") ?? []).map((a) => a.attrs.href);
    return { fetched, byId, links, document, location };
  }

  const STRINGS = { language: "en", strings: boardPageStrings("en") };
  const NO_RECORDS = {
    ...STRINGS,
    page: { status: "unavailable", why: "no_records", records: [] },
  };
  const LIVE_BODY = { ...STRINGS, live: LIVE };
  // A board with one record, which cannot be drawn: the page around it is.
  const ONE_RECORD = {
    ...STRINGS,
    page: {
      status: "unavailable",
      why: "not_json",
      records: [{ id: A_REC, at: "2026-10-01T00:00:00.000Z" }],
    },
  };

  it("measures on the spot when there is no board or no record to draw", async () => {
    for (const why of ["no_board", "no_records"]) {
      const page = await runPage("", {
        "/api/board": { ...STRINGS, page: { status: "unavailable", why, records: [] } },
        "/api/board/live": LIVE_BODY,
      });
      expect(page.fetched).toEqual(["/api/board", "/api/board/live"]);
      const board = page.byId.board as Node;
      expect(board.find((n) => n.tag === "h1").map((h) => h.textContent)).toEqual(["Board"]);
      expect(board.text().includes(boardPageStrings("en").unavailable.noBoard)).toBe(
        why === "no_board",
      );
      // Not asked for: there is no record to lead back to.
      expect(page.links).toEqual([]);
      expect((page.byId.status as Node).textContent).toBe("");
    }
  });

  it("says why a record cannot be drawn, and links to the measurement on the spot", async () => {
    const page = await runPage("", {
      "/api/board": {
        ...STRINGS,
        page: { status: "unavailable", why: "records_unreadable", records: [] },
      },
      "/api/board/live": LIVE_BODY,
    });
    expect(page.fetched).toEqual(["/api/board"]);
    expect((page.byId.status as Node).textContent).toBe(
      boardPageStrings("en").unavailable.recordsUnreadable,
    );
    expect(page.links).toEqual(["/board?live=1"]);
  });

  it("measures when asked with ?live=1, leading back to the records only when there are some", async () => {
    const alone = await runPage("?live=1", {
      "/api/board/live": LIVE_BODY,
      "/api/board": NO_RECORDS,
    });
    expect(alone.fetched).toEqual(["/api/board/live", "/api/board"]);
    expect((alone.byId.board as Node).find((n) => n.tag === "h1").length).toBe(1);
    expect(alone.links).toEqual([]);
    const withRecords = await runPage("?live=1", {
      "/api/board/live": LIVE_BODY,
      "/api/board": {
        ...STRINGS,
        page: {
          status: "unavailable",
          why: "not_json",
          records: [{ id: A_REC, at: "2026-10-01T00:00:00.000Z" }],
        },
      },
    });
    expect(withRecords.links).toEqual(["/board"]);
    // A measurement that fails says so.
    const failed = await runPage("?live=1", {});
    expect(failed.fetched).toEqual(["/api/board/live"]);
    expect((failed.byId.status as Node).textContent).toBe("Not found");
  });

  it("says how a record comes to be drawn on the board measured now only where there is no record", async () => {
    const judged = boardPageStrings("en").live.judged;
    const withRecords = await runPage("?live=1", {
      "/api/board/live": LIVE_BODY,
      "/api/board": {
        ...STRINGS,
        page: {
          status: "unavailable",
          why: "not_json",
          records: [{ id: A_REC, at: "2026-10-01T00:00:00.000Z" }],
        },
      },
    });
    expect((withRecords.byId.board as Node).text()).not.toContain(judged);
    const alone = await runPage("?live=1", {
      "/api/board/live": LIVE_BODY,
      "/api/board": NO_RECORDS,
    });
    const board = alone.byId.board as Node;
    expect(board.text()).toContain(judged);
    // Said once, in the one section of footnotes, still the last.
    const heads = board.find((n) => n.tag === "h2").map((n) => n.textContent);
    expect(heads.at(-1)).toBe("Footnotes");
    expect(heads.filter((h) => h === "Footnotes")).toHaveLength(1);
    expect(board.text().split(judged)).toHaveLength(2);
    const noRecord = await runPage("", {
      "/api/board": NO_RECORDS,
      "/api/board/live": LIVE_BODY,
    });
    expect((noRecord.byId.board as Node).text()).toContain(judged);
  });

  it("leaves a board measured now that was drawn again before its records were read as the last draw made it", async () => {
    const judged = boardPageStrings("en").live.judged;
    let answer: (body: unknown) => void = () => undefined;
    const records = new Promise((resolve) => {
      answer = resolve;
    });
    const page = await runPage("?live=1", { "/api/board/live": LIVE_BODY, "/api/board": records });
    const board = page.byId.board as Node;
    // Measured again while the first draw still waits for the records.
    const [again] = board.find((n) => n.tag === "button");
    again?.listeners.click?.[0]?.({});
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    answer(NO_RECORDS);
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(page.fetched).toEqual([
      "/api/board/live",
      "/api/board",
      "/api/board/live",
      "/api/board",
    ]);
    // Only the last draw answers: one section of footnotes, which says it once.
    const heads = board.find((n) => n.tag === "h2").map((n) => n.textContent);
    expect(heads.filter((h) => h === "Footnotes")).toHaveLength(1);
    expect(board.text().split(judged)).toHaveLength(2);
  });

  it("says where there are records when the board was recorded and how to make a new one, with the request apart to copy into a session", async () => {
    const S = boardPageStrings("en");
    const askOf = (page: { byId: Record<string, Node> }) => page.byId.ask as Node;
    const at = (iso: string, locale: string) => new Date(iso).toLocaleString(locale);
    // The record asked for was read and drawn: when it was recorded, as it
    // says, the middle one of three here.
    const three = [A_REC, B_REC, C_REC].map((id, i) => ({
      id,
      at: `2026-10-0${i + 1}T00:00:00.000Z`,
    }));
    const drawn = (recorded_at: string) => ({
      status: "ok",
      records: three,
      id: B_REC,
      older: A_REC,
      newer: C_REC,
      board: { heading: { recorded_at } },
    });
    const { call, byId } = drawing(["records", "recordLinks", "recordLead", "askToRecord"]);
    call("records", { page: drawn("2026-10-02T00:00:00.000Z") });
    const latest = byId.ask as Node;
    expect(latest.text()).toBe(
      `This board is the record of ${at("2026-10-02T00:00:00.000Z", "en-US")}. To make a new one, send this to the AI working on this project:` +
        S.ask.request +
        S.ask.copy,
    );
    // The words in a paragraph of their own, the request apart from them with its button.
    expect(latest.children.map((n) => n.tag)).toEqual(["p", "div"]);
    const request = latest.children[1] as Node;
    expect(request.className).toBe("request");
    expect(request.find((n) => n.tag === "code").map((n) => n.textContent)).toEqual([
      S.ask.request,
    ]);
    expect(request.find((n) => n.tag === "button").map((n) => n.textContent)).toEqual([S.ask.copy]);
    // A record asked for that is one of them but was not read (not JSON), or
    // none named: no time is said.
    const asked = { ...ONE_RECORD, page: { ...ONE_RECORD.page, id: A_REC } };
    for (const board of [asked, ONE_RECORD]) {
      const undated = askOf(await runPage("", { "/api/board": board }));
      expect(undated.text()).toBe(S.ask.leadUndated + S.ask.request + S.ask.copy);
    }
    // Before measuring now is followed, the page says what it counts.
    const nav = (await runPage("", { "/api/board": ONE_RECORD })).byId.records as Node;
    const measure = nav.children.findIndex(
      (n) => n.tag === "a" && n.textContent === S.live.measureNow,
    );
    expect(nav.children[measure + 1]?.textContent).toBe(
      "Counts commits, sessions and the like now, without waiting for a record. No AI judges anything, and nothing is recorded.",
    );
    // Measured now where there are records: when the latest was recorded, as
    // it says, said once; nor a time where the latest could not be read.
    const latestRead = { ...STRINGS, page: drawn("2026-10-03T00:00:00.000Z") };
    const live = askOf(
      await runPage("?live=1", { "/api/board/live": LIVE_BODY, "/api/board": latestRead }),
    );
    expect(live.text()).toBe(
      `The latest board is the record of ${at("2026-10-03T00:00:00.000Z", "en-US")}. To make a new one, send this to the AI working on this project:` +
        S.ask.request +
        S.ask.copy,
    );
    const liveUnread = askOf(
      await runPage("?live=1", { "/api/board/live": LIVE_BODY, "/api/board": ONE_RECORD }),
    );
    expect(liveUnread.text()).toBe(S.ask.leadUndated + S.ask.request + S.ask.copy);
    // With no record, nothing is said: the footnotes say how one comes to be.
    const noBoard = { ...STRINGS, page: { status: "unavailable", why: "no_board", records: [] } };
    for (const [search, board] of [
      ["", NO_RECORDS],
      ["", noBoard],
      ["?live=1", NO_RECORDS],
    ] as const) {
      const page = await runPage(search, { "/api/board": board, "/api/board/live": LIVE_BODY });
      expect(askOf(page).children).toEqual([]);
    }
    // Nor beside why the records cannot be read, where there is none to read.
    for (const why of ["records_unreadable", "records_not_directory"]) {
      const page = await runPage("", {
        "/api/board": { ...STRINGS, page: { status: "unavailable", why, records: [] } },
      });
      expect(askOf(page).children).toEqual([]);
    }
    // Nor while a board with no record is still being measured.
    const measuring = await runPage("", {
      "/api/board": NO_RECORDS,
      "/api/board/live": new Promise(() => undefined),
    });
    expect(measuring.fetched).toEqual(["/api/board", "/api/board/live"]);
    expect(askOf(measuring).children).toEqual([]);
    // In the language the server sends the strings in.
    const ja = boardPageStrings("ja");
    const inJa = askOf(
      await runPage("", { "/api/board": { ...ONE_RECORD, language: "ja", strings: ja } }),
    );
    expect(inJa.text()).toBe(
      `盤を新しくするには、この案件の AI に次の文を送る:${ja.ask.request}${ja.ask.copy}`,
    );
    expect(inJa.find((n) => n.tag === "code").map((n) => n.textContent)).toEqual([ja.ask.request]);
    const liveJa = askOf(
      await runPage("?live=1", {
        "/api/board/live": { ...LIVE_BODY, language: "ja", strings: ja },
        "/api/board": { ...latestRead, language: "ja", strings: ja },
      }),
    );
    expect(liveJa.text()).toBe(
      `最新の盤は ${at("2026-10-03T00:00:00.000Z", "ja-JP")} の記録。新しくするには、この案件の AI に次の文を送る:` +
        ja.ask.request +
        ja.ask.copy,
    );
  });

  it("copies the request, as a selection is where the clipboard is refused, and says whether it could", async () => {
    const S = boardPageStrings("en");
    const withClipboard = (writeText: (text: string) => Promise<void>) => ({
      clipboard: { writeText },
    });
    // The text on the clipboard, and what was selected each time execCommand ran.
    let clipboard: string | null = null;
    let selections: { command: string; text: string | null; inBody: boolean }[] = [];
    const copyWith = async (
      navigator: unknown,
      execCommand?: (command: string) => unknown,
      board: unknown = ONE_RECORD,
    ) => {
      clipboard = null;
      selections = [];
      let body: Node | undefined;
      const page = await runPage(
        "",
        { "/api/board": board },
        {
          navigator,
          ...(execCommand === undefined
            ? {}
            : {
                execCommand: (command: string) => {
                  const field = body?.children.find((n) => n.tag === "textarea");
                  selections.push({
                    command,
                    text: field?.selected ? field.value : null,
                    inBody: field !== undefined,
                  });
                  return execCommand(command);
                },
              }),
        },
      );
      body = page.document.body;
      const ask = page.byId.ask as Node;
      const [button] = ask.find((n) => n.tag === "button");
      button?.listeners.click?.[0]?.({});
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      // The field put in to copy from is taken out again.
      expect(body.children).toEqual([]);
      return ask.find((n) => n.attrs.role === "status").map((n) => n.textContent);
    };
    const writes = withClipboard(async (text) => {
      clipboard = text;
    });
    const refused = withClipboard(async () => {
      throw new Error("denied");
    });
    // Refused before it promises anything.
    const thrown = withClipboard(() => {
      throw new Error("not focused");
    });
    const copies = () => true;

    // The clipboard takes it: nothing is selected.
    expect(await copyWith(writes, copies)).toEqual(["Copied."]);
    expect(clipboard).toBe(S.ask.request);
    expect(selections).toEqual([]);
    expect(await copyWith(refused, () => false)).toEqual([
      "Could not copy: select the request and copy it.",
    ]);
    // In the language the server sends the strings in.
    const ja = { ...ONE_RECORD, language: "ja", strings: boardPageStrings("ja") };
    expect(await copyWith(writes, copies, ja)).toEqual(["コピーした。"]);
    expect(clipboard).toBe(boardPageStrings("ja").ask.request);
    expect(await copyWith(refused, () => false, ja)).toEqual([
      "コピーできなかった。依頼の文を選んでコピーする。",
    ]);
    // Refused, refused at once, no clipboard, no navigator: copied as a selection is.
    for (const navigator of [refused, thrown, {}, undefined]) {
      expect(await copyWith(navigator, copies)).toEqual([S.ask.copied]);
      expect(selections).toEqual([{ command: "copy", text: S.ask.request, inBody: true }]);
    }
    // Neither copies: said so.
    expect(await copyWith(refused, () => false)).toEqual([S.ask.copyFailed]);
    expect(
      await copyWith(refused, () => {
        throw new Error("not supported");
      }),
    ).toEqual([S.ask.copyFailed]);
    expect(await copyWith(refused)).toEqual([S.ask.copyFailed]);
    expect(await copyWith(undefined)).toEqual([S.ask.copyFailed]);
  });

  it("reads a portfolio workspace's board from its scoped routes, and keeps the workspace in its links", async () => {
    const own = `/board?ws=${WS_ID_A}`;
    const api = `/api/ws/${WS_ID_A}`;
    const oneRecord = {
      ...STRINGS,
      page: {
        status: "unavailable",
        why: "not_json",
        records: [{ id: A_REC, at: "2026-10-01T00:00:00.000Z" }],
      },
    };
    const latest = await runPage(`?ws=${WS_ID_A}`, { [`${api}/board`]: oneRecord });
    expect(latest.fetched).toEqual([`${api}/board`]);
    expect(latest.links).toContain(own);
    expect(latest.links).toContain(`${own}&live=1`);
    for (const link of latest.links) expect(link?.startsWith(own)).toBe(true);
    const live = await runPage(`?ws=${WS_ID_A}&live=1`, {
      [`${api}/board/live`]: LIVE_BODY,
      [`${api}/board`]: oneRecord,
    });
    expect(live.fetched).toEqual([`${api}/board/live`, `${api}/board`]);
    expect(live.links).toEqual([own]);
    const asked = await runPage(`?ws=${WS_ID_A}&record=${A_REC}`, {});
    expect(asked.fetched).toEqual([`${api}/board/${A_REC}`]);
    // A record with one before and one after it: those links and the list of
    // records keep the workspace too.
    const around = await runPage(`?ws=${WS_ID_A}&record=${B_REC}`, {
      [`${api}/board/${B_REC}`]: {
        ...STRINGS,
        page: {
          status: "unavailable",
          why: "not_json",
          id: B_REC,
          older: A_REC,
          newer: C_REC,
          records: [A_REC, B_REC, C_REC].map((id, i) => ({
            id,
            at: `2026-10-0${i + 1}T00:00:00.000Z`,
          })),
        },
      },
    });
    expect(around.links).toEqual(
      expect.arrayContaining([`${own}&record=${A_REC}`, `${own}&record=${C_REC}`]),
    );
    for (const link of around.links) expect(link?.startsWith(own)).toBe(true);
    const [select] = (around.byId.records as Node).find((n) => n.tag === "select");
    if (select === undefined) throw new Error("no list of records");
    select.value = C_REC;
    for (const listener of select.listeners.change ?? []) listener({});
    expect(around.location.href).toBe(`${own}&record=${C_REC}`);
  });

  it("builds prose of text nodes, with only a span between backticks as a code element", () => {
    const document = {
      createElement: (tag: string) => new Node(tag),
      createTextNode: (text: string) => Object.assign(new Node("#text"), { textContent: text }),
    };
    const prose = new Function(
      "document",
      `${lift("el")}; ${lift("codeSpans")}; ${lift("prose")}; return prose;`,
    )(document) as (text: string) => Node;
    const node = prose("a `<b>x</b>` <i>c</i> ``");
    expect(node.children.map((c) => [c.tag, c.textContent])).toEqual([
      ["#text", "a "],
      ["code", "<b>x</b>"],
      ["#text", " <i>c</i> ``"],
    ]);
  });

  it("puts text in without markup, a span between backticks as code and nothing else", () => {
    expect(BOARD_HTML).not.toContain("innerHTML");
    const codeSpans = new Function(`${lift("codeSpans")}; return codeSpans;`)() as (
      text: string,
    ) => { code: boolean; text: string }[];
    expect(codeSpans("run `basou board` now")).toEqual([
      { code: false, text: "run " },
      { code: true, text: "basou board" },
      { code: false, text: " now" },
    ]);
    expect(codeSpans("a `b` c `d")).toEqual([
      { code: false, text: "a " },
      { code: true, text: "b" },
      { code: false, text: " c `d" },
    ]);
    expect(codeSpans("`<b>x</b>`")).toEqual([{ code: true, text: "<b>x</b>" }]);
    expect(codeSpans("`")).toEqual([{ code: false, text: "`" }]);
    const fill = new Function(`${lift("fill")}; return fill;`)() as (
      template: string,
      values: Record<string, unknown>,
    ) => string;
    expect(fill("{n} of {n} and {m}", { n: 2 })).toBe("2 of 2 and {m}");
    // What a value holds is never filled in itself.
    expect(fill("{a} then {b}", { a: "{b}", b: "x" })).toBe("{b} then x");
    expect(codeSpans("x `` y")).toEqual([{ code: false, text: "x `` y" }]);
    const hourStep = new Function(`${lift("hourStep")}; return hourStep;`)() as (
      h: number,
    ) => number;
    expect([1, 5, 6, 26, 384, 2600, 9000].map(hourStep)).toEqual([1, 1, 2, 10, 100, 1000, 2000]);
    const num = new Function("S", `${lift("num")}; return num;`)(boardPageStrings("en")) as (
      n: unknown,
    ) => string;
    expect([num(0.333333), num(1234567), num(null), num("12")]).toEqual([
      "0.3333",
      "1,234,567",
      "not measured",
      "12",
    ]);
  });
});

describe("basou view from a workspace view", () => {
  it("resolves a git-untracked view to the repo it links", async () => {
    const repo = await setupInitedRepo();
    const view = await mkdtemp(join(tmpdir(), "basou-view-view-"));
    try {
      await symlink(repo, join(view, "fixture-planning"));
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      await withServer(view, {}, async (handle) => {
        const { status, data } = await getJson(handle, "/api/overview");
        expect(status).toBe(200);
        expect((data as { repoRoot: string }).repoRoot).toBe(repo);
      });
      expect(err.mock.calls.flat().join(" ")).toContain("Resolved workspace view to");
    } finally {
      await rm(view, { recursive: true, force: true });
    }
  });
});

describe("basou view --workspace: an uninitialized card", () => {
  it("refuses a refresh or an import, writing nothing where its import resolves", async () => {
    // A workspace view registered beside the repo it links: its card has no
    // store, while an import run in it resolves to the linked repo.
    const planning = await setupInitedRepo();
    const view = await realpath(await mkdtemp(join(tmpdir(), "basou-pf-view-card-")));
    try {
      await symlink(planning, join(view, "fixture-planning"));
      vi.spyOn(console, "error").mockImplementation(() => {});
      await withPortfolioServer([view, planning], hermeticLogRoots(), async (handle) => {
        const { data } = await getJson(handle, "/api/portfolio");
        const cards = (data as { workspaces: Array<{ key: string; initialized: boolean }> })
          .workspaces;
        const card = cards.find((w) => !w.initialized);
        if (card === undefined) throw new Error("expected an uninitialized card");
        for (const sub of ["refresh", "import/claude-code", "import/codex"]) {
          const r = await postJson(handle, `/api/ws/${encodeURIComponent(card.key)}/${sub}`, {});
          expect(r.status).toBe(500);
          expect(r.data).toEqual({ error: "Workspace not initialized. Run 'basou init' first." });
        }
      });
      expect(await readdir(basouPaths(planning).sessions)).toEqual([]);
      expect(await readdir(view)).toEqual(["fixture-planning"]);
    } finally {
      await rm(view, { recursive: true, force: true });
    }
  });
});
