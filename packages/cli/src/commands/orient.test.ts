import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  basouPaths,
  createManifest,
  ensureBasouDirectory,
  GENERATED_START,
  type RepoEntry,
  readManifest,
  viewStrings,
  writeManifest,
  writeYamlFile,
} from "@basou/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { preparePositionHandover } from "../lib/foreign-workspace-warn.js";
import { regenerateOrientation } from "../lib/provenance-actions.js";
import { renderRegisteredWorkspacePosition } from "./hook.js";
import {
  doRunOrient,
  registerOrientCommand,
  renderOrientationForRoot,
  runOrient,
} from "./orient.js";

const execFileAsync = promisify(execFile);

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_SYSTEM: devNull,
};

const FIXED_WS_ID = "ws_01HXABCDEF1234567890ABCDEF" as const;
const FIXED_DATE = new Date("2026-05-09T03:00:00.000Z");

const SES = (suffix: string) => `ses_01HXABCDEF1234567890ABC${suffix}`;
const APPR = (suffix: string) => `appr_01HXABCDEF1234567890ABC${suffix}`;

let tmpRepo: string | undefined;
let claudeRoot: string | undefined;
let codexRoot: string | undefined;

beforeEach(async () => {
  tmpRepo = await mkdtemp(join(tmpdir(), "basou-orient-cli-test-"));
  // Empty native-log roots keep the freshness probe hermetic (no real ~/.claude).
  claudeRoot = await mkdtemp(join(tmpdir(), "basou-orient-claude-"));
  codexRoot = await mkdtemp(join(tmpdir(), "basou-orient-codex-"));
  await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], { cwd: tmpRepo, env: ENV });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], {
    cwd: tmpRepo,
    env: ENV,
  });
  await execFileAsync("git", ["config", "user.name", "test"], { cwd: tmpRepo, env: ENV });
});

afterEach(async () => {
  for (const dir of [tmpRepo, claudeRoot, codexRoot]) {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
  tmpRepo = undefined;
  claudeRoot = undefined;
  codexRoot = undefined;
  process.exitCode = 0;
  vi.restoreAllMocks();
});

function getTmpRepo(): string {
  if (tmpRepo === undefined) throw new Error("tmpRepo not initialized");
  return tmpRepo;
}

function getClaudeRoot(): string {
  if (claudeRoot === undefined) throw new Error("claudeRoot not initialized");
  return claudeRoot;
}
function getCodexRoot(): string {
  if (codexRoot === undefined) throw new Error("codexRoot not initialized");
  return codexRoot;
}

/** Orient context with the native-log roots wired to empty fixtures. */
function ctxFor(repo: string) {
  return {
    cwd: repo,
    claudeProjectsDir: getClaudeRoot(),
    codexSessionsDir: getCodexRoot(),
    nowProvider: () => FIXED_DATE,
  };
}

/** A Codex rollout whose session cwd is `cwd` — an uncaptured session the probe should see. */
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

async function setupInitedRepo(): Promise<string> {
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

async function placeSession(
  repo: string,
  fixture: { id: string; status?: string; source?: string; relatedFiles?: string[] },
): Promise<void> {
  const paths = basouPaths(repo);
  const sessionDir = join(paths.sessions, fixture.id);
  await mkdir(sessionDir, { recursive: true });
  await writeYamlFile(join(sessionDir, "session.yaml"), {
    schema_version: "0.1.0",
    session: {
      id: fixture.id,
      label: `fixture ${fixture.id.slice(-3)}`,
      task_id: null,
      workspace_id: FIXED_WS_ID,
      source: { kind: fixture.source ?? "terminal", version: "0.1.0" },
      started_at: "2026-05-08T11:00:00+09:00",
      status: fixture.status ?? "completed",
      working_directory: "/tmp/fixture",
      invocation: { command: "echo", args: [], exit_code: 0 },
      related_files: fixture.relatedFiles ?? [],
      events_log: "events.jsonl",
    },
  });
}

async function placePendingApproval(
  repo: string,
  approvalId: string,
  sessionId: string,
): Promise<void> {
  const paths = basouPaths(repo);
  await writeYamlFile(join(paths.approvals.pending, `${approvalId}.yaml`), {
    schema_version: "0.1.0",
    id: approvalId,
    session_id: sessionId,
    created_at: "2026-05-08T11:00:00+09:00",
    status: "pending",
    risk_level: "high",
    action: { kind: "command", command: "deploy.sh" },
    reason: "deploy to production",
    expires_at: null,
  });
}

function captureStdout(): MockInstance<(...args: unknown[]) => void> {
  return vi.spyOn(console, "log").mockImplementation(() => undefined);
}

function captureStderr(): MockInstance<(...args: unknown[]) => void> {
  return vi.spyOn(console, "error").mockImplementation(() => undefined);
}

function joinCalls(spy: MockInstance<(...args: unknown[]) => void>): string {
  return spy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
}

describe("basou orient", () => {
  it("prints the orientation body to stdout and writes .basou/orientation.md by default", async () => {
    const repo = await setupInitedRepo();
    const out = captureStdout();
    await doRunOrient({}, ctxFor(repo));
    const stdout = joinCalls(out);
    expect(stdout).toContain("# Orientation");
    expect(stdout).toContain("## Where you are now");
    expect(stdout).toContain("## Is this current");

    const body = await readFile(basouPaths(repo).files.orientation, "utf8");
    expect(body).toContain("# Orientation");
    // Transient snapshot: written WITHOUT BASOU:GENERATED markers (unlike handoff).
    expect(body).not.toContain(GENERATED_START);
  });

  it("--quiet writes the file and prints only a one-line summary", async () => {
    const repo = await setupInitedRepo();
    const out = captureStdout();
    await doRunOrient({ quiet: true }, ctxFor(repo));
    const stdout = joinCalls(out);
    expect(stdout).toContain("Generated .basou/orientation.md");
    expect(stdout).not.toContain("## Where you are now");
    const body = await readFile(basouPaths(repo).files.orientation, "utf8");
    expect(body).toContain("# Orientation");
  });

  it("renders the pending-approval list (risk / action / reason)", async () => {
    const repo = await setupInitedRepo();
    await placeSession(repo, { id: SES("S01") });
    await placePendingApproval(repo, APPR("A01"), SES("S01"));
    const out = captureStdout();
    await doRunOrient({}, ctxFor(repo));
    expect(joinCalls(out)).toContain("[high] command: deploy to production");
  });

  it("overwrites the whole file on re-run (no marker preservation)", async () => {
    const repo = await setupInitedRepo();
    const orientationPath = basouPaths(repo).files.orientation;
    // A pre-existing file with arbitrary content + markers is fully replaced.
    await writeFile(orientationPath, `${GENERATED_START}\nstale\nmanual note\n`);
    captureStdout();
    await doRunOrient({}, ctxFor(repo));
    const body = await readFile(orientationPath, "utf8");
    expect(body).not.toContain("manual note");
    expect(body).not.toContain(GENERATED_START);
    expect(body).toContain("# Orientation");
  });

  it("not-a-workspace exits 1 with the standard helper message", async () => {
    const tmp = getTmpRepo(); // git-init'd but not basou-init'd
    captureStdout();
    const err = captureStderr();
    await runOrient({}, { cwd: tmp, nowProvider: () => FIXED_DATE });
    expect(process.exitCode).toBe(1);
    expect(joinCalls(err)).toContain("Workspace not initialized. Run 'basou init' first.");
  });

  it("Is this current: a clean capture (no uncaptured native logs) prints the ✅ current verdict", async () => {
    const repo = await setupInitedRepo();
    await placeSession(repo, { id: SES("S01"), source: "claude-code-import" });
    const out = captureStdout();
    await doRunOrient({}, ctxFor(repo));
    expect(joinCalls(out)).toContain("✅ The capture is current.");
  });

  it("Is this current: an uncaptured native session flips the verdict to ⚠️ stale → run refresh", async () => {
    const repo = await setupInitedRepo();
    // A Codex rollout for this repo exists in the native logs but was never imported.
    await writeCodexRolloutAt(repo, "codex-uncaptured");
    const out = captureStdout();
    await doRunOrient({}, ctxFor(repo));
    const stdout = joinCalls(out);
    expect(stdout).toContain("⚠️ Stale.");
    expect(stdout).toContain("`basou refresh`");
  });

  it("--refresh imports first, so the same uncaptured session renders ✅ current (not stale)", async () => {
    const repo = await setupInitedRepo();
    // The exact stale scenario above, but --refresh pulls it in before rendering.
    await writeCodexRolloutAt(repo, "codex-uncaptured");
    const out = captureStdout();
    await doRunOrient({ refresh: true }, ctxFor(repo));
    const stdout = joinCalls(out);
    expect(stdout).toContain("✅ The capture is current.");
    expect(stdout).not.toContain("⚠️ Stale.");
    // The session was actually imported (the arc/position reflects 1 session).
    expect(stdout).toContain("codex");
  });

  it("--verbose appends raw freshness telemetry; the default view omits it", async () => {
    const repo = await setupInitedRepo();
    await placeSession(repo, { id: SES("S01"), source: "claude-code-import" });

    const plainOut = captureStdout();
    await doRunOrient({}, ctxFor(repo));
    expect(joinCalls(plainOut)).not.toContain("staleness probe:");
    plainOut.mockRestore();

    const verboseOut = captureStdout();
    await doRunOrient({ verbose: true }, ctxFor(repo));
    expect(joinCalls(verboseOut)).toContain("staleness probe:");
  });

  it("workspace view: resolves to the linked planning repo and notes the redirect", async () => {
    const repo = await setupInitedRepo();
    await placeSession(repo, { id: SES("S01"), source: "claude-code-import" });
    // A git-untracked "view" dir that holds the repo only via a symlink.
    const view = await realpath(await mkdtemp(join(tmpdir(), "basou-orient-view-")));
    await symlink(repo, join(view, "fixture-planning"));
    try {
      const out = captureStdout();
      const err = captureStderr();
      await doRunOrient({}, { ...ctxFor(repo), cwd: view });
      expect(joinCalls(out)).toContain("# Orientation");
      expect(joinCalls(err)).toContain("Resolved workspace view to");
      expect(joinCalls(err)).toContain("via fixture-planning");
      // The orientation was written into the linked repo's .basou, not the view.
      const body = await readFile(basouPaths(repo).files.orientation, "utf8");
      expect(body).toContain("# Orientation");
    } finally {
      await rm(view, { recursive: true, force: true });
    }
  });

  /** A workspace registered beside `beta-planning`, whose last session touched a file there. */
  async function setupNamingOther(): Promise<{ repo: string; portfolio: string }> {
    const repo = await setupInitedRepo();
    const other = join(dirname(repo), "beta-planning");
    const portfolio = join(repo, "portfolio.yaml");
    await writeFile(portfolio, `workspaces:\n  - path: ${repo}\n  - path: ${other}\n`);
    await placeSession(repo, {
      id: SES("F01"),
      source: "claude-code-import",
      relatedFiles: [join(other, "notes.md")],
    });
    return { repo, portfolio };
  }

  // What `basou orient` prints is mostly read by an agent in a session, and
  // the whole position now fits in what a session takes in. So stdout gets
  // what the session-start hook hands over -- the lines naming another
  // registered workspace withheld, with a note -- while the file keeps every
  // line and stderr says where they are.
  it("withholds from stdout the lines that name another registered workspace, and the file keeps them", async () => {
    const { repo, portfolio } = await setupNamingOther();

    const out = captureStdout();
    const err = captureStderr();
    await doRunOrient({}, { ...ctxFor(repo), portfolioConfigPath: portfolio });

    const stdout = joinCalls(out);
    expect(stdout).not.toContain("beta-planning");
    expect(stdout).toContain("> Withheld: 2 lines of this position");
    expect(stdout).toContain("- (withheld: 1 line)");

    const file = await readFile(basouPaths(repo).files.orientation, "utf8");
    expect(file).toContain("beta-planning");
    expect(file).not.toContain("Withheld");
    // The warning gives the file's own line numbers for the withheld lines.
    const named = file
      .split("\n")
      .flatMap((line, index) => (line.includes("beta-planning") ? [index + 1] : []));
    expect(named).toHaveLength(2);
    const stderr = joinCalls(err);
    expect(stderr).toContain("names another registered workspace");
    expect(stderr).toContain(`lines ${named.join(", ")})`);
    expect(stderr).toContain("Those lines are withheld from what basou hands an agent session");
    expect(stderr).not.toContain("nothing was withheld");
    // The warning names no workspace.
    expect(stderr).not.toContain("beta-planning");
  });

  it("prints the position whole, and says so, when the lines cannot be withheld", async () => {
    const { repo, portfolio } = await setupNamingOther();

    const out = captureStdout();
    const err = captureStderr();
    await doRunOrient(
      {},
      {
        ...ctxFor(repo),
        portfolioConfigPath: portfolio,
        prepareHandover: async () => {
          throw new Error("injected");
        },
      },
    );

    expect(joinCalls(out)).toContain("beta-planning");
    expect(joinCalls(out)).not.toContain("Withheld");
    const stderr = joinCalls(err);
    expect(stderr).toContain("could not be withheld from this output");
    expect(stderr).not.toContain("are withheld");
    expect(process.exitCode ?? 0).toBe(0);
  });

  // Withholding failed after the lines were judged: stdout carries them, and
  // the warning still names every judged line -- the one whose name the cut
  // hid included, which a scan of the printed text alone would miss.
  it("names the judged lines when only withholding them failed", async () => {
    const { repo, portfolio } = await setupNamingOther();
    const id = SES("F01");
    await writeFile(
      join(basouPaths(repo).sessions, id, "events.jsonl"),
      `${JSON.stringify({
        schema_version: "0.1.0",
        type: "decision_recorded",
        id: "evt_01HXABCDEF1234567890ABCE01",
        session_id: id,
        occurred_at: "2026-05-08T12:00:00+09:00",
        source: "human",
        decision_id: "decision_01HXABCDEF1234567890ABCD01",
        title: `${"x".repeat(195)}beta-planning notes`,
      })}\n`,
    );
    const failing = {
      ...ctxFor(repo),
      portfolioConfigPath: portfolio,
      prepareHandover: (args: Parameters<typeof preparePositionHandover>[0]) =>
        preparePositionHandover({
          ...args,
          replace: () => {
            throw new Error("injected");
          },
        }),
    };

    const out = captureStdout();
    const err = captureStderr();
    await doRunOrient({}, failing);
    expect(joinCalls(out)).toContain(`${"x".repeat(195)}beta…`);
    const file = await readFile(basouPaths(repo).files.orientation, "utf8");
    const named = file
      .split("\n")
      .flatMap((line, index) =>
        line.includes("beta-planning") || line.includes("x".repeat(195)) ? [index + 1] : [],
      );
    expect(named.length).toBeGreaterThan(2);
    const stderr = joinCalls(err);
    expect(stderr).toContain(`lines ${named.join(", ")})`);
    expect(stderr).toContain("could not be withheld from this output");
    out.mockRestore();
    err.mockRestore();

    // Under --quiet nothing was printed, and the warning says what that leaves.
    captureStdout();
    const quietErr = captureStderr();
    await doRunOrient({ quiet: true }, failing);
    expect(joinCalls(quietErr)).toContain("`basou orient` without --quiet prints them");
    expect(joinCalls(quietErr)).not.toContain("are withheld");
  });

  // The count's own words must not withhold it: a registered workspace can be
  // named like any of them.
  for (const lang of ["en", "ja"] as const) {
    it(`shows how many recent Codex sessions near a workspace none imports, never withheld (${lang})`, async () => {
      const { repo, portfolio } = await setupNamingOther();
      const near = await realpath(await mkdtemp(join(tmpdir(), "basou-orient-near-")));
      try {
        await execFileAsync("git", ["init", "-q", near], { env: ENV });
        const manifest = createManifest({ workspaceName: "near", now: FIXED_DATE });
        await writeManifest(await ensureBasouDirectory(near), manifest);
        const own = basouPaths(repo);
        const current = await readManifest(own);
        await writeManifest(
          own,
          { ...current, repos: [{ path: ".", language: lang }] },
          { force: true },
        );
        await writeFile(
          portfolio,
          `${await readFile(portfolio, "utf8")}${[
            ...["portfolio", "Codex", "source root", "last 7 days", "near a basou"],
            ...["直近 7 日", "取り込み元", "近くで始めた", "Codex の記録"],
          ]
            .map((name) => `  - path: ${JSON.stringify(join("/elsewhere", name))}\n`)
            .join("")}`,
        );
        await writeCodexRolloutAt(near, "codex-near");
        const ctx = {
          ...ctxFor(repo),
          nowProvider: () => new Date("2026-05-11T00:00:00.000Z"),
          portfolioConfigPath: portfolio,
          tempDir: join(near, "no-temp"),
        };
        const line = viewStrings(lang).orientation.nearbyUncaptured(1);
        const out = captureStdout();
        captureStderr();
        await doRunOrient({}, ctx);
        const printed = joinCalls(out).split("\n");
        expect(printed).toContain(line);
        // The lines that do name another workspace are still withheld.
        expect(joinCalls(out)).not.toContain("beta-planning");
        const file = await readFile(own.files.orientation, "utf8");
        expect(file.split("\n")).toContain(line);
        // A week later it is no longer recent.
        out.mockClear();
        await doRunOrient({}, { ...ctx, nowProvider: () => new Date("2026-05-18T00:00:00.000Z") });
        expect(joinCalls(out)).not.toContain(line.slice(-40));
      } finally {
        await rm(near, { recursive: true, force: true });
      }
    });
  }

  it("prints the position whole, and says it was not checked, when the registry cannot be used", async () => {
    const { repo, portfolio } = await setupNamingOther();
    for (const [text, why] of [
      ["workspaces: [unterminated\n", "is not valid YAML"],
      ["version: 2\nentries: []\n", "has version 2; this basou reads only version 1"],
    ] as const) {
      await writeFile(portfolio, text);
      const out = captureStdout();
      const err = captureStderr();
      await doRunOrient({}, { ...ctxFor(repo), portfolioConfigPath: portfolio });

      expect(joinCalls(out)).toContain("beta-planning");
      expect(joinCalls(err)).toBe(
        `basou: ignoring ~/.basou/portfolio.yaml (~/.basou/portfolio.yaml ${why}); this workspace's position was not checked for the names of other registered workspaces.`,
      );
      vi.restoreAllMocks();
    }
  });

  it("says nothing about the check when there is no registry", async () => {
    const { repo, portfolio } = await setupNamingOther();
    await rm(portfolio);
    captureStdout();
    const err = captureStderr();
    await doRunOrient({}, { ...ctxFor(repo), portfolioConfigPath: portfolio });
    expect(joinCalls(err)).toBe("");
  });

  it("prints exactly the file when nothing names another workspace", async () => {
    const repo = await setupInitedRepo();
    const portfolio = join(repo, "portfolio.yaml");
    await writeFile(
      portfolio,
      `workspaces:\n  - path: ${repo}\n  - path: ${join(dirname(repo), "beta-planning")}\n`,
    );
    await placeSession(repo, {
      id: SES("F03"),
      source: "claude-code-import",
      relatedFiles: [join(repo, "notes.md")],
    });

    const out = captureStdout();
    await doRunOrient({}, { ...ctxFor(repo), portfolioConfigPath: portfolio });
    const file = await readFile(basouPaths(repo).files.orientation, "utf8");
    expect(`${joinCalls(out)}\n`).toBe(file);
    expect(file).not.toContain("Withheld");
  });

  it("stays silent when the position names only this workspace", async () => {
    const repo = await setupInitedRepo();
    const portfolio = join(repo, "portfolio.yaml");
    await writeFile(
      portfolio,
      `workspaces:\n  - path: ${repo}\n  - path: ${join(dirname(repo), "beta-planning")}\n`,
    );
    await placeSession(repo, {
      id: SES("F02"),
      source: "claude-code-import",
      relatedFiles: [join(repo, "notes.md")],
    });

    captureStdout();
    const err = captureStderr();
    await doRunOrient({}, { ...ctxFor(repo), portfolioConfigPath: portfolio });

    expect(joinCalls(err)).not.toContain("registered workspace");
  });

  it("register: wiring exposes 'orient' on the program", () => {
    const program = new Command();
    registerOrientCommand(program);
    const orient = program.commands.find((c) => c.name() === "orient");
    expect(orient).toBeDefined();
  });
});

describe("basou orient: the workspace's progress board", () => {
  async function withBoard(
    visibility: "private" | "public",
    yaml: string,
    records: string[] = [],
  ): Promise<string> {
    const repo = await setupInitedRepo();
    const paths = basouPaths(repo);
    const manifest = createManifest({
      workspaceName: "fixture-ws",
      now: FIXED_DATE,
      workspaceId: FIXED_WS_ID,
    });
    await writeManifest(
      paths,
      { ...manifest, repos: [{ path: ".", visibility }] },
      { force: true },
    );
    await mkdir(join(repo, "board", "records"), { recursive: true });
    await writeFile(join(repo, "board", "board.yaml"), yaml);
    for (const id of records) await writeFile(join(repo, "board", "records", `${id}.json`), "{}");
    return repo;
  }

  it("says when the default board was last recorded, and how to update it", async () => {
    // Three days before the fixed clock.
    const repo = await withBoard("private", "axis: { version: 2 }\n", [
      ulidAt(FIXED_DATE.getTime() - 3 * 86_400_000),
    ]);
    const out = captureStdout();
    const err = captureStderr();
    await doRunOrient({}, ctxFor(repo));
    expect(joinCalls(err)).toBe("");
    const line = joinCalls(out)
      .split("\n")
      .find((l) => l.startsWith("- Progress board: "));
    expect(line).toMatch(
      /^- Progress board: last record \d{4}-\d{2}-\d{2} \(3d ago\), axis v2\. To update it, follow `basou board guide`\.$/,
    );
    // The hook's position says the same, writing nothing.
    const rendered = await renderOrientationForRoot(repo, {}, ctxFor(repo), { write: false });
    expect(rendered.body).toContain(line);
  });

  it("says nothing of a board the manifest does not declare private", async () => {
    const repo = await withBoard("public", "axis: { version: 2 }\n");
    const out = captureStdout();
    await doRunOrient({}, ctxFor(repo));
    expect(joinCalls(out)).not.toContain("Progress board");
  });

  it("says nothing of a board where there is none", async () => {
    const repo = await setupInitedRepo();
    const out = captureStdout();
    await doRunOrient({}, ctxFor(repo));
    expect(joinCalls(out)).not.toContain("Progress board");
  });

  it("still gives the position when the board cannot be read", async () => {
    const repo = await withBoard("private", "axis: [\n");
    await rm(join(repo, "board", "records"), { recursive: true });
    await writeFile(join(repo, "board", "records"), "");
    const out = captureStdout();
    await runOrient({}, ctxFor(repo));
    expect(joinCalls(out)).toContain(
      "- Progress board: its records cannot be read, axis version unknown. To update it, follow `basou board guide`.",
    );
    expect(process.exitCode ?? 0).toBe(0);
  });
});

// A ULID of the time given, its random part all zeros.
function ulidAt(ms: number): string {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let time = "";
  for (let rest = ms, i = 0; i < 10; i++, rest = Math.floor(rest / 32)) {
    time = alphabet[rest % 32] + time;
  }
  return `${time}${"0".repeat(16)}`;
}

describe("the progress-board line, wherever the position is written", () => {
  async function privateBoard(): Promise<string> {
    const repo = await setupInitedRepo();
    const paths = basouPaths(repo);
    const manifest = createManifest({
      workspaceName: "fixture-ws",
      now: FIXED_DATE,
      workspaceId: FIXED_WS_ID,
    });
    await writeManifest(
      paths,
      { ...manifest, repos: [{ path: ".", visibility: "private" }] },
      {
        force: true,
      },
    );
    await mkdir(join(repo, "board", "records"), { recursive: true });
    await writeFile(join(repo, "board", "board.yaml"), "axis: { version: 4 }\n");
    return repo;
  }

  it("is in the position basou refresh writes too", async () => {
    const repo = await privateBoard();
    await regenerateOrientation(basouPaths(repo), FIXED_DATE.toISOString());
    expect(await readFile(basouPaths(repo).files.orientation, "utf8")).toContain(
      "- Progress board: no record yet, axis v4. To update it, follow `basou board guide`.",
    );
  });

  it("does not silence the hook's position when another workspace is named like one of its words", async () => {
    const repo = await privateBoard();
    const guide = join(dirname(repo), `${basename(repo)}-x`, "guide");
    await mkdir(guide, { recursive: true });
    const portfolio = join(repo, "portfolio.yaml");
    await writeFile(portfolio, `workspaces:\n  - path: ${repo}\n  - path: ${guide}\n`);
    const { body } = await renderRegisteredWorkspacePosition(repo, portfolio);
    expect(body).toContain("- Progress board: no record yet, axis v4.");
    const err = captureStderr();
    captureStdout();
    await doRunOrient({}, { ...ctxFor(repo), portfolioConfigPath: portfolio });
    expect(joinCalls(err)).toBe("");
  });
});

describe("the line on repos that may push elsewhere, wherever the position is written", () => {
  async function declaring(...repos: RepoEntry[]): Promise<string> {
    const repo = await setupInitedRepo();
    const manifest = createManifest({
      workspaceName: "fixture-ws",
      now: FIXED_DATE,
      workspaceId: FIXED_WS_ID,
    });
    await writeManifest(basouPaths(repo), { ...manifest, repos }, { force: true });
    await execFileAsync("git", ["remote", "add", "origin", "git@github.com:me/plan.git"], {
      cwd: repo,
    });
    return repo;
  }
  const line = (n: number) => viewStrings("en").orientation.unconfirmedPushes(n);

  it("counts a repo git fails on, which may push elsewhere", async () => {
    const repo = await declaring({ path: ".", push_to: "github.com/me" });
    const broken = join(repo, "broken");
    await mkdir(broken);
    await execFileAsync("git", ["init", "-q"], { cwd: broken });
    await writeFile(join(broken, ".git", "config"), "[broken\n");
    const manifest = await readManifest(basouPaths(repo));
    for (const [entry, count] of [
      [{ path: "broken", push_to: "github.com/me" }, 1],
      [{ path: "broken" }, 0],
    ] as const) {
      const repos = [{ path: ".", push_to: "github.com/me" }, entry];
      await writeManifest(basouPaths(repo), { ...manifest, repos }, { force: true });
      const out = captureStdout();
      await doRunOrient({}, ctxFor(repo));
      expect(joinCalls(out).split("\n").includes(line(1))).toBe(count === 1);
      out.mockRestore();
    }
  });

  it("counts a drift and a push_to basou cannot read, and names neither", async () => {
    const repo = await declaring(
      { path: ".", push_to: "github.com/other" },
      { path: "../gone-a", push_to: "https://github.com/other" },
      { path: "../gone-b", push_to: "github.com/other" },
      { path: "../gone-c" },
    );
    const out = captureStdout();
    const err = captureStderr();
    await doRunOrient({}, ctxFor(repo));
    expect(joinCalls(out).split("\n")).toContain(line(2));
    expect(joinCalls(out)).not.toContain("github.com");
    expect(joinCalls(err)).toBe("");
    const file = basouPaths(repo).files.orientation;
    await rm(file);
    await regenerateOrientation(basouPaths(repo), FIXED_DATE.toISOString());
    expect((await readFile(file, "utf8")).split("\n")).toContain(line(2));
  });

  for (const [name, entry] of [
    ["they agree", { path: ".", push_to: "github.com/me" }],
    ["nothing is declared", { path: "." }],
  ] as const) {
    it(`says nothing when ${name}`, async () => {
      const repo = await declaring(entry);
      const out = captureStdout();
      await doRunOrient({}, ctxFor(repo));
      expect(joinCalls(out)).toContain("## Where you are now");
      expect(joinCalls(out)).not.toContain("push_to");
    });
  }

  it("reaches the session through the hook, past a workspace named like one of its words", async () => {
    const repo = await declaring({ path: ".", push_to: "github.com/other" });
    const portfolio = join(repo, "portfolio.yaml");
    await writeFile(portfolio, `workspaces:\n  - path: ${repo}\n  - path: /elsewhere/manifest\n`);
    const { body } = await renderRegisteredWorkspacePosition(repo, portfolio);
    expect(body.split("\n")).toContain(line(1));
  });
});

describe("orient: the unregistered line", () => {
  async function orient(registry: string | null, options: { quiet?: boolean } = {}) {
    const repo = await realpath(getTmpRepo());
    await writeManifest(
      await ensureBasouDirectory(repo),
      createManifest({ workspaceName: "ws", now: FIXED_DATE, workspaceId: FIXED_WS_ID }),
    );
    const portfolioConfigPath = join(getClaudeRoot(), "portfolio.yaml");
    if (registry !== null) await writeFile(portfolioConfigPath, registry.replace("REPO", repo));
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void out.push(m));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await doRunOrient(options, {
      ...ctxFor(repo),
      portfolioConfigPath,
      tempDir: join(getCodexRoot(), "no-temp"),
    });
    return {
      text: out.join("\n"),
      file: await readFile(basouPaths(repo).files.orientation, "utf8"),
    };
  }

  it("leads stdout, not the file, with it in a workspace that is not registered", async () => {
    const { text, file } = await orient(null);
    expect(text).toMatch(/^> Not registered: [^\n]+\n\n# Orientation/);
    expect(file).not.toContain("Not registered");
  });

  it("is not printed when the workspace is registered", async () => {
    expect((await orient("workspaces:\n  - path: REPO\n")).text).toMatch(/^# Orientation/);
  });

  it("is not printed when the registry cannot be read", async () => {
    expect((await orient("version: 2\nworkspaces: []\n")).text).toMatch(/^# Orientation/);
  });

  it("is not printed with --quiet", async () => {
    expect((await orient(null, { quiet: true })).text).toMatch(/^Generated /);
  });
});
