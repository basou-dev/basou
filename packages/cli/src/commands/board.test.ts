import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import {
  basouPaths,
  boardDigest,
  boardInitStrings,
  chainEvents,
  createManifest,
  type Event,
  ensureBasouDirectory,
  parseBoardDeclaration,
  type RepoEntry,
  readManifest,
  writeManifest,
} from "@basou/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { probeStaleness } from "../lib/provenance-actions.js";
import { BASOU_CLI_VERSION } from "../program.js";
import {
  type BoardRecordOptions,
  doRunBoardGuide,
  doRunBoardInit,
  doRunBoardMeasure,
  doRunBoardRecord,
  INIT_SAVE,
  measureLiveBoard,
  runBoardGuide,
  runBoardInit,
  runBoardMeasure,
  runBoardRecord,
} from "./board.js";
import { doRunPortfolioList } from "./portfolio.js";
import { doRunReviewGaps } from "./review-gaps.js";
import { doRunStats } from "./stats.js";
import { runVerify } from "./verify.js";

const execFileAsync = promisify(execFile);
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };
const NOW = new Date("2026-10-05T03:00:00.000Z");
const FIXED_WS_ID = "ws_01HXABCDEF1234567890ABCDEF" as const;

let tmpRepo: string | undefined;

beforeEach(async () => {
  tmpRepo = await mkdtemp(join(tmpdir(), "basou-board-test-"));
  await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], { cwd: tmpRepo, env: ENV });
});

afterEach(async () => {
  if (tmpRepo !== undefined) await rm(tmpRepo, { recursive: true, force: true });
  tmpRepo = undefined;
  process.exitCode = 0;
  vi.restoreAllMocks();
});

async function workspace(repos?: RepoEntry[]): Promise<string> {
  const repo = await realpath(tmpRepo as string);
  const paths = await ensureBasouDirectory(repo);
  const manifest = createManifest({
    workspaceName: "board-ws",
    now: NOW,
    workspaceId: FIXED_WS_ID,
  });
  await writeManifest(paths, repos === undefined ? manifest : { ...manifest, repos });
  await writeFile(join(repo, "README.md"), "# ws\n");
  await writeFile(join(repo, "NOTES.md"), "a\nb\n");
  return repo;
}

const STAGES = Object.fromEntries(
  ["01", "02", "03", "04", "05", "06"].map((id) => [id, { meaning: `stage ${id}` }]),
);

// JSON is YAML 1.2, so the fixture needs no YAML writer.
function boardYaml(measures: Record<string, unknown>[]): string {
  return JSON.stringify(
    {
      board_version: 1,
      title: "Board",
      stages: STAGES,
      lanes: [{ id: "core", name: "Core" }],
      measures,
      axis: { version: 1, review_due_days: 60 },
      effort: { start: "2026-04-28" },
    },
    null,
    2,
  );
}

const MD = { id: "md", kind: "file_count", repo: ".", include: ["*.md"], unit: "files" };

async function placeBoard(repo: string, text: string, at = "board/board.yaml"): Promise<void> {
  await mkdir(join(repo, at, ".."), { recursive: true });
  await writeFile(join(repo, at), text);
}

function capture(): { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    out.push(args.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    err.push(args.map(String).join(" "));
  });
  return { out, err };
}

// The portfolio config and the native logs are read from beside the
// workspace, where no test writes them unless it means to, so no test reads
// the host's own.
const ctx = (cwd: string) => ({
  cwd,
  nowProvider: () => NOW,
  portfolioConfigPath: join(cwd, ".portfolio.yaml"),
  claudeProjectsDir: join(cwd, ".claude-projects"),
  codexSessionsDir: join(cwd, ".codex-sessions"),
});
const ESC = String.fromCharCode(27);

describe("basou board measure", () => {
  it("reads board/board.yaml when the manifest declares the workspace's own repo private", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, boardYaml([MD]));
    const { out } = capture();
    await runBoardMeasure({ json: true }, ctx(repo));
    const result = JSON.parse(out.join("\n"));
    expect(result).toMatchObject({
      board_version: 1,
      title: "Board",
      measured_at: NOW.toISOString(),
      complete: true,
      not_found: [],
      measures: { md: { value: 2, unit: "files" } },
    });
    expect(result.measured_with.basou).toMatch(/^\d+\.\d+\.\d+/);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it.each<[string, RepoEntry[] | undefined]>([
    ["no repos", undefined],
    ["a public repo", [{ path: ".", visibility: "public" }]],
    ["no visibility", [{ path: "." }]],
  ])("needs --board when the manifest declares %s", async (_what, repos) => {
    const repo = await workspace(repos);
    await placeBoard(repo, boardYaml([]));
    const { out, err } = capture();
    await runBoardMeasure({ json: true }, ctx(repo));
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain(
      "No --board given, and the default board/board.yaml is used only when the manifest declares this workspace's own repo (path: .) private. Pass --board <path to board.yaml>.",
    );
    expect(process.exitCode).toBe(1);
  });

  it("reads --board relative to the working directory, and says when it is not there", async () => {
    const repo = await workspace([{ path: "." }]);
    await placeBoard(repo, boardYaml([MD]), "elsewhere/my-board.yaml");
    await mkdir(join(repo, "sub"));
    const { out, err } = capture();
    await runBoardMeasure(
      { json: true, board: "../elsewhere/my-board.yaml" },
      ctx(join(repo, "sub")),
    );
    expect(JSON.parse(out.join("\n")).measures.md.value).toBe(2);
    await runBoardMeasure({ json: true, board: "nope.yaml" }, ctx(repo));
    expect(err.join("\n")).toContain("No board declaration at nope.yaml.");
    expect(process.exitCode).toBe(1);
  });

  it("prints no repos when the manifest declares none", async () => {
    const repo = await workspace();
    await placeBoard(repo, boardYaml([]));
    const { out } = capture();
    const result = await doRunBoardMeasure({ board: "board/board.yaml" }, ctx(repo));
    expect(result.repos).toEqual([]);
    expect(out.join("\n")).not.toContain("Repos:");
  });

  it("prints nothing on stdout and every problem on stderr for a declaration it cannot read", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(
      repo,
      boardYaml([
        { ...MD, repo: "../elsewhere" },
        { id: "x", kind: "file_count", repo: ".", unit: "files" },
      ]),
    );
    const { out, err } = capture();
    await runBoardMeasure({ json: true }, ctx(repo));
    expect(out).toEqual([]);
    expect(err.join("\n")).toBe(
      [
        "board/board.yaml is not a valid board declaration:",
        "  - measures[1].include: Invalid input: expected array, received undefined",
        "  - measures[0].repo: '../elsewhere' is not a repo path in the manifest (the manifest declares '.')",
      ].join("\n"),
    );
    expect(process.exitCode).toBe(1);
  });

  it("prints what it measured and exits 1 when something could not be measured", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(
      repo,
      boardYaml([
        MD,
        { id: "gone", kind: "line_count", repo: ".", include: ["GONE.md"], unit: "lines" },
      ]),
    );
    const { out } = capture();
    const result = await doRunBoardMeasure({ json: true }, ctx(repo));
    expect(result.complete).toBe(false);
    expect(JSON.parse(out.join("\n")).not_found).toEqual([
      { at: "measures.gone", reason: "'GONE.md' matches no file in the working tree" },
    ]);
    expect(process.exitCode).toBe(1);
  });

  it("prints a summary without --json", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(
      repo,
      boardYaml([
        { ...MD, lane: "core" },
        { id: "gone", kind: "line_count", repo: ".", include: ["GONE.md"], unit: "lines" },
      ]),
    );
    const { out } = capture();
    await runBoardMeasure({}, ctx(repo));
    const text = out.join("\n");
    expect(text).toContain("md    2 files  [core]");
    expect(text).toContain(`\nRepos:\n  . (${basename(repo)})  `);
    expect(text).toContain("gone  not measured");
    expect(text).toContain(
      "Not measured (1):\n  measures.gone: 'GONE.md' matches no file in the working tree",
    );
    expect(text).toContain("\nTrail:\n  decisions 0 (live 0)\n  open tracks 0\n");
    expect(text).toContain(
      "\nIntegrity:\n  sessions 0: 0 verified, 0 unchained, 0 empty, 0 incomplete, 0 in_progress, 0 unsupported, 0 tampered\n  not verified 0\n",
    );
    expect(text).toContain(
      "\nReview gaps:\n  units 0: 0 omission, 0 near_unbound, 0 candidate, 0 unknown\n  gaps 0\n",
    );
    expect(text).toContain("\nPortfolio:\n  no ~/.basou/portfolio.yaml\n");
    expect(text).toContain(
      "\nFreshness:\n  newest session none\n  not imported 0 new, 0 updated, 0 unverifiable\n",
    );
    expect(text).toContain("Complete: no");
    expect(text).toMatch(/Digest: sha256:[0-9a-f]{64}/);
  });

  it("prints the paths of a file_paths measure as a count, and gives them in --json", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    const board = JSON.parse(
      boardYaml([
        {
          id: "paths",
          kind: "file_paths",
          repo: ".",
          include: ["*.md"],
          unit: "files",
          lane: "core",
        },
        {
          id: "latest",
          kind: "file_name",
          repo: ".",
          include: ["*.md"],
          pick: "last",
          unit: "name",
        },
      ]),
    );
    board.board_version = 3;
    await placeBoard(repo, JSON.stringify(board));
    const { out } = capture();
    await runBoardMeasure({}, ctx(repo));
    const text = out.join("\n");
    expect(text).toContain("\n  paths   2 files (paths in --json)  [core]\n");
    // A name is no amount: it is printed without the unit, a count with it.
    expect(text).toContain("\n  latest  README.md\n");
    out.length = 0;
    await runBoardMeasure({ json: true }, ctx(repo));
    expect(JSON.parse(out.join("\n")).measures.paths).toEqual({
      value: ["NOTES.md", "README.md"],
      unit: "files",
      lane: ["core"],
    });
  });

  it("prints a total, each lane of a measure, and an id with '.', and says what a total lacks", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    const board = JSON.parse(
      boardYaml([
        { ...MD, id: "docs.md", lane: ["site", "core"] },
        { id: "left", kind: "total", plus: [1], minus: ["docs.md"], unit: "files", lane: "core" },
        { id: "gone", kind: "line_count", repo: ".", include: ["GONE.md"], unit: "lines" },
        { id: "short", kind: "total", plus: ["gone"], unit: "lines" },
      ]),
    );
    board.board_version = 3;
    board.lanes = [
      { id: "core", name: "Core" },
      { id: "site", name: "Site" },
    ];
    await placeBoard(repo, JSON.stringify(board));
    const { out } = capture();
    await runBoardMeasure({}, ctx(repo));
    const text = out.join("\n");
    expect(text).toContain("\n  docs.md  2 files  [site, core]\n");
    expect(text).toContain("\n  left     -1 files  [core]\n");
    expect(text).toContain("\n  short    not measured\n");
    expect(text).toContain("\n  measures.short: 'gone' is not measured\n");
    out.length = 0;
    await runBoardMeasure({ json: true }, ctx(repo));
    expect(JSON.parse(out.join("\n")).measures["docs.md"]).toEqual({
      value: 2,
      unit: "files",
      lane: ["site", "core"],
    });
  });

  it("prints each repo in the summary, saying what a null means", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }, { path: "../gone" }]);
    await placeBoard(repo, boardYaml([]));
    const { out } = capture();
    await runBoardMeasure({}, ctx(repo));
    const name = basename(repo);
    const unborn = out.join("\n");
    expect(unborn).toMatch(
      new RegExp(
        `Repos:\\n  \\. \\(${name}\\)  main at no commit yet, last commit none, commits 0, files \\d+, uncommitted \\d+, no base \\(origin/HEAD names no branch, and there is no origin/main\\)\\n  \\.\\./gone  not measured\\n`,
      ),
    );
    expect(unborn).toContain("repos[../gone]: the repo '../gone' is not on disk");
    expect(process.exitCode).toBe(1);

    await execFileAsync("git", ["add", "README.md"], { cwd: repo, env: ENV });
    await execFileAsync(
      "git",
      ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "one"],
      {
        cwd: repo,
        env: { ...ENV, GIT_COMMITTER_DATE: "2026-10-04T23:30:00+09:00" },
      },
    );
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo, env: ENV });
    await execFileAsync("git", ["checkout", "-q", "--detach"], { cwd: repo, env: ENV });
    out.length = 0;
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(
      `  . (${name})  detached HEAD at ${stdout.slice(0, 7)}, last commit 2026-10-04T23:30:00+09:00, commits 1, files `,
    );

    const git = (...args: string[]) => execFileAsync("git", args, { cwd: repo, env: ENV });
    // An origin/main one commit past HEAD.
    const tip = (
      await git(
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=t",
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "upstream",
      )
    ).stdout.trim();
    await git("update-ref", "refs/remotes/origin/main", tip);
    out.length = 0;
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(
      ", base origin/main, behind 1, ahead 0, fetched not known\n  ../gone  not measured\n",
    );
    await git("remote", "add", "origin", "https://example.com/x/app");
    const fetchHead = join(repo, ".git", "FETCH_HEAD");
    await writeFile(fetchHead, `${tip}\t\tbranch 'main' of https://example.com/x/app\n`);
    const fetched = new Date("2026-10-04T12:00:00.000Z");
    await utimes(fetchHead, fetched, fetched);
    out.length = 0;
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(
      ", base origin/main, behind 1, ahead 0, fetched 2026-10-04T12:00:00.000Z\n",
    );
    await git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/elsewhere");
    out.length = 0;
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(
      ", base not measured, behind not measured, ahead not measured, fetched not measured\n",
    );
  });

  it("prints the open tracks in the summary, or that the trail was not measured", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, boardYaml([]));
    const sessionId = "ses_01HXABCDEF1234567890ABCS01";
    const dir = join(repo, ".basou", "sessions", sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "session.yaml"),
      [
        'schema_version: "0.1.0"',
        "session:",
        `  id: ${sessionId}`,
        "  label: fixture",
        "  task_id: null",
        `  workspace_id: ${FIXED_WS_ID}`,
        "  source: { kind: terminal, version: 0.1.0 }",
        "  started_at: 2026-10-01T00:00:00Z",
        "  status: completed",
        "  working_directory: /tmp/fixture",
        "  invocation: { command: echo, args: [], exit_code: 0 }",
        "  related_files: []",
        "  events_log: events.jsonl",
        "",
      ].join("\n"),
    );
    const event = (n: string, fields: Record<string, unknown>) =>
      JSON.stringify({
        schema_version: "0.1.0",
        id: `evt_01HXABCDEF1234567890ABCE0${n}`,
        session_id: sessionId,
        occurred_at: `2026-10-0${n}T00:00:00Z`,
        source: "local-cli",
        ...fields,
      });
    const decision = (n: string) => `decision_01HXABCDEF1234567890ABCD0${n}`;
    const events = [
      event("1", {
        type: "decision_recorded",
        decision_id: decision("1"),
        title: `open ${ESC}[31m question`,
        kind: "track",
      }),
      event("2", {
        type: "decision_recorded",
        decision_id: decision("2"),
        title: "newer",
        kind: "track",
      }),
      event("3", { type: "decision_recorded", decision_id: decision("3"), title: "voided" }),
      event("4", { type: "decision_voided", decision_id: decision("3") }),
      event("5", { type: "decision_recorded", decision_id: decision("5"), title: "settled" }),
    ];
    await writeFile(join(dir, "events.jsonl"), `${events.join("\n")}\n`);
    const { out } = capture();
    await runBoardMeasure({}, ctx(repo));
    const text = out.join("\n");
    expect(text).toContain(
      `\nTrail:\n  decisions 4 (live 3)\n  open tracks 2\n    ${decision("2")}  newer\n    ${decision("1")}  open `,
    );
    expect(text).not.toContain(ESC);

    await writeFile(join(dir, "events.jsonl"), `{"broken\n${events[0]}\n`);
    out.length = 0;
    process.exitCode = 0;
    await runBoardMeasure({ json: true }, ctx(repo));
    expect(JSON.parse(out.join("\n")).complete).toBe(false);
    expect(process.exitCode).toBe(1);
    out.length = 0;
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain("\nTrail:\n  not measured\n");
  });

  it.skipIf(
    process.platform === "win32" ||
      (typeof process.getuid === "function" && process.getuid() === 0),
  )("counts what basou verify reports, and prints it or that it was not measured", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, boardYaml([]));
    const sessions = join(repo, ".basou", "sessions");
    const sessionId = "ses_01HXABCDEF1234567890ABCS01";
    await mkdir(join(sessions, sessionId), { recursive: true });
    await writeFile(
      join(sessions, sessionId, "events.jsonl"),
      `${JSON.stringify({
        schema_version: "0.1.0",
        id: "evt_01HXABCDEF1234567890ABCE01",
        session_id: sessionId,
        occurred_at: "2026-10-01T00:00:00Z",
        source: "local-cli",
        type: "note_added",
        body: "x",
      })}\n`,
    );
    await symlink(join(sessions, sessionId), join(sessions, "ses_01HXABCDEF1234567890ABCS02"));
    await writeFile(join(sessions, "ses_01HXABCDEF1234567890ABCS03"), "not a session\n");
    // A verified one: chained events and the head anchor in session.yaml.
    const chainedId = "ses_01HXABCDEF1234567890ABCS04";
    await mkdir(join(sessions, chainedId));
    const { lines, headHash, count } = chainEvents(
      [
        {
          schema_version: "0.1.0",
          id: "evt_01HXABCDEF1234567890ABCE02",
          session_id: chainedId,
          occurred_at: "2026-10-01T00:00:00Z",
          source: "local-cli",
          type: "note_added",
          body: "y",
        } as Event,
      ],
      chainedId,
    );
    await writeFile(join(sessions, chainedId, "events.jsonl"), `${lines.join("\n")}\n`);
    await writeFile(
      join(sessions, chainedId, "session.yaml"),
      [
        'schema_version: "0.1.0"',
        "session:",
        `  id: ${chainedId}`,
        "  task_id: null",
        `  workspace_id: ${FIXED_WS_ID}`,
        "  source: { kind: terminal, version: 0.1.0 }",
        "  started_at: 2026-10-01T00:00:00Z",
        "  status: completed",
        "  working_directory: /tmp/fixture",
        "  invocation: { command: echo, args: [], exit_code: 0 }",
        "  related_files: []",
        "  events_log: events.jsonl",
        `  integrity: { head_hash: ${headHash}, event_count: ${count} }`,
        "",
      ].join("\n"),
    );
    const { out } = capture();
    await runVerify({ json: true }, { cwd: repo });
    const rows = JSON.parse(out.join("\n")) as { status: string }[];
    const tally: Record<string, number> = {};
    for (const row of rows) tally[row.status] = (tally[row.status] ?? 0) + 1;
    out.length = 0;
    process.exitCode = 0;
    const result = await doRunBoardMeasure({ json: true }, ctx(repo));
    expect(rows).toHaveLength(4);
    expect(
      Object.fromEntries(Object.entries(result.integrity.by_status ?? {}).filter(([, n]) => n > 0)),
    ).toEqual(tally);
    out.length = 0;
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(
      "\nIntegrity:\n  sessions 4: 1 verified, 1 unchained, 0 empty, 0 incomplete, 0 in_progress, 0 unsupported, 2 tampered\n  not verified 3\n",
    );

    const events = join(sessions, sessionId, "events.jsonl");
    await chmod(events, 0o000);
    try {
      out.length = 0;
      process.exitCode = 0;
      await runBoardMeasure({}, ctx(repo));
      expect(out.join("\n")).toContain("\nIntegrity:\n  not measured\n");
      expect(process.exitCode).toBe(1);
    } finally {
      await chmod(events, 0o644);
    }
  });

  it("counts what basou review-gaps reports, and prints it or that it was not measured", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, boardYaml([]));
    const sessions = join(repo, ".basou", "sessions");
    const place = async (id: string, source: string, args: string[], cwd: string | null) => {
      await mkdir(join(sessions, id), { recursive: true });
      await writeFile(
        join(sessions, id, "session.yaml"),
        [
          'schema_version: "0.1.0"',
          "session:",
          `  id: ${id}`,
          "  task_id: null",
          `  workspace_id: ${FIXED_WS_ID}`,
          `  source: { kind: ${source}, version: 0.1.0 }`,
          "  started_at: 2026-10-01T00:00:00Z",
          "  status: imported",
          "  working_directory: /tmp/fixture",
          `  invocation: { command: ${source}, args: [], exit_code: null }`,
          "  related_files: []",
          "  events_log: events.jsonl",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(sessions, id, "events.jsonl"),
        `${JSON.stringify({
          schema_version: "0.1.0",
          id: `evt_${id.slice(4)}`,
          session_id: id,
          occurred_at: args.includes("git diff") ? "2026-10-01T09:30:00Z" : "2026-10-01T10:05:00Z",
          source: "local-cli",
          type: "command_executed",
          command: null,
          args,
          cwd,
          exit_code: 0,
          duration_ms: 0,
        })}\n`,
      );
    };
    await place("ses_01HXABCDEF1234567890ABCR01", "codex-import", ["-c", "git diff"], repo);
    await place(
      "ses_01HXABCDEF1234567890ABCC01",
      "claude-code-import",
      ["-c", "git commit -m a"],
      repo,
    );
    await place(
      "ses_01HXABCDEF1234567890ABCC02",
      "claude-code-import",
      ["-c", "git commit -m b"],
      "/nonexistent/projects/beta",
    );
    await place(
      "ses_01HXABCDEF1234567890ABCC03",
      "claude-code-import",
      ["-c", "git commit -m c"],
      null,
    );
    const { out } = capture();
    const summary = await doRunReviewGaps({ json: true }, { cwd: repo });
    const tally: Record<string, number> = {};
    for (const u of [...summary.gaps, ...summary.candidates, ...summary.unknowns]) {
      tally[u.verdict] = (tally[u.verdict] ?? 0) + 1;
    }
    out.length = 0;
    const result = await doRunBoardMeasure({ json: true }, ctx(repo));
    expect(tally).toEqual({ candidate: 1, omission: 1, unknown: 1 });
    expect(
      Object.fromEntries(
        Object.entries(result.review_gaps.by_verdict ?? {}).filter(([, n]) => n > 0),
      ),
    ).toEqual(tally);
    expect(result.review_gaps.gaps).toBe(summary.gaps.length);
    out.length = 0;
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(
      "\nReview gaps:\n  units 3: 1 omission, 0 near_unbound, 1 candidate, 1 unknown\n  gaps 1\n",
    );

    await writeFile(join(sessions, "ses_01HXABCDEF1234567890ABCC02", "session.yaml"), "[]\n");
    out.length = 0;
    process.exitCode = 0;
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain("\nReview gaps:\n  not measured\n");
    expect(process.exitCode).toBe(1);
  });

  it("counts what basou portfolio lists, and prints it, that there is none, or that it was not measured", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, boardYaml([]));
    const config = join(repo, ".portfolio.yaml");
    const absent = join(repo, "gone");
    // There, but with no `.basou` directory of its own.
    const bare = join(repo, "bare");
    await mkdir(bare);
    await writeFile(
      config,
      `workspaces:\n  - { path: ${repo} }\n  - { path: ${bare} }\n  - { path: ${absent} }\n`,
    );
    const { out } = capture();
    const listed = await doRunPortfolioList({ json: true }, { configPath: config });
    out.length = 0;
    const result = await doRunBoardMeasure({ json: true }, ctx(repo));
    expect(result.portfolio).toEqual({
      workspaces: listed.workspaces.length,
      initialized: listed.workspaces.filter((w) => w.initialized).length,
    });
    expect(result.portfolio).toEqual({ workspaces: 3, initialized: 1 });
    out.length = 0;
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain("\nPortfolio:\n  workspaces 3 (initialized 1)\n");

    await writeFile(config, "workspaces: []\n");
    out.length = 0;
    process.exitCode = 0;
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain("\nPortfolio:\n  not measured\n");
    expect(out.join("\n")).toContain("portfolio: ~/.basou/portfolio.yaml has no workspaces.");
    expect(process.exitCode).toBe(1);
  });

  it("counts the sessions not yet imported as basou orient does, and prints them", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, boardYaml([]));
    const context = ctx(repo);
    // A Claude Code transcript of this workspace that was never imported.
    const projectDir = join(context.claudeProjectsDir, repo.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      join(projectDir, "sess-1.jsonl"),
      [
        {
          type: "user",
          timestamp: "2026-10-01T00:00:00.000Z",
          cwd: repo,
          sessionId: "sess-1",
          message: { role: "user", content: [{ type: "text", text: "go" }] },
        },
        {
          type: "assistant",
          timestamp: "2026-10-01T00:00:01.000Z",
          cwd: repo,
          message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join("\n"),
    );
    const { out } = capture();
    const probe = await probeStaleness({
      ctx: {
        cwd: repo,
        claudeProjectsDir: context.claudeProjectsDir,
        codexSessionsDir: context.codexSessionsDir,
      },
      paths: basouPaths(repo),
      nowIso: NOW.toISOString(),
    });
    out.length = 0;
    const result = await doRunBoardMeasure({ json: true }, context);
    expect(probe).toEqual({ newSessions: 1, updatedSessions: 0, unverifiableSessions: 0 });
    expect(result.freshness.unimported).toEqual({ new: 1, updated: 0, unverifiable: 0 });
    // A dry run: nothing was imported.
    expect(result.freshness.newest_session_at).toBeNull();
    out.length = 0;
    await runBoardMeasure({}, context);
    expect(out.join("\n")).toContain(
      "\nFreshness:\n  newest session none\n  not imported 1 new, 0 updated, 0 unverifiable\n",
    );

    // A session that cannot be read could be the newest.
    const broken = join(repo, ".basou", "sessions", "ses_01HXABCDEF1234567890ABCS01");
    await mkdir(broken, { recursive: true });
    await writeFile(join(broken, "session.yaml"), "session: [broken]\n");
    out.length = 0;
    process.exitCode = 0;
    await runBoardMeasure({}, context);
    expect(out.join("\n")).toContain("\nFreshness:\n  newest session not measured\n");
    expect(process.exitCode).toBe(1);
  });

  it("counts the active time and tokens basou stats counts, and prints them", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, boardYaml([]));
    const id = "ses_01HXABCDEF1234567890ABCS01";
    const dir = join(repo, ".basou", "sessions", id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "session.yaml"),
      [
        'schema_version: "0.1.0"',
        "session:",
        `  id: ${id}`,
        "  task_id: null",
        `  workspace_id: ${FIXED_WS_ID}`,
        "  source: { kind: claude-code-import, version: 0.1.0 }",
        "  started_at: 2026-10-01T00:00:00Z",
        "  status: imported",
        "  working_directory: /tmp/fixture",
        "  invocation: { command: claude, args: [], exit_code: null }",
        "  related_files: []",
        "  events_log: events.jsonl",
        "  metrics:",
        "    output_tokens: 1234",
        "    active_intervals:",
        "      - { start: 2026-10-01T00:00:00Z, end: 2026-10-01T01:30:00Z }",
        "",
      ].join("\n"),
    );
    await writeFile(join(dir, "events.jsonl"), "");
    const { out } = capture();
    await doRunStats({ json: true }, { cwd: repo, nowProvider: () => NOW });
    const stats = JSON.parse(out.join("\n")) as {
      totals: { billableActiveTimeMs: number; tokens: { output: number } };
    };
    out.length = 0;
    const result = await doRunBoardMeasure({ json: true }, ctx(repo));
    expect(result.effort.active_ms.union).toBe(stats.totals.billableActiveTimeMs);
    expect(result.effort.active_ms).toEqual({ union: 5_400_000, claude: 5_400_000, codex: null });
    expect(result.effort.output_tokens).toBe(stats.totals.tokens.output);
    out.length = 0;
    await runBoardMeasure({}, ctx(repo));
    const text = out.join("\n");
    expect(text).toContain("\nEffort:\n  from 2026-04-28 (");
    expect(text).toContain(
      "\n  active 1.5 h: Claude 1.5 h, Codex no Codex session\n  output tokens 1234, 0 sessions recorded none\n  commits: . ",
    );
  });

  it("says one day as one day", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    const declared = JSON.parse(boardYaml([])) as Record<string, unknown>;
    await placeBoard(
      repo,
      JSON.stringify({ ...declared, effort: { start: "2026-10-04", time_zone: "UTC" } }),
    );
    const { out } = capture();
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain("\nEffort:\n  from 2026-10-04 (UTC), 1 day\n");
  });

  it("prints the components found, each flagged when it is not registered, and those gone", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await writeFile(join(repo, "package.json"), "{}\n");
    await mkdir(join(repo, "svc"));
    await writeFile(join(repo, "svc", "Dockerfile"), "FROM x\n");
    const name = basename(repo);
    const declared = JSON.parse(boardYaml([])) as Record<string, unknown>;
    await placeBoard(
      repo,
      JSON.stringify({
        ...declared,
        components: {
          [name]: { lane: ["core"] },
          [`${name}/gone`]: { lane: "-", note: "removed" },
        },
      }),
    );
    const { out } = capture();
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(
      `\nComponents:\n  2 found, 1 unacknowledged, 1 gone\n    ${name}  manifest\n    ${name}/svc  container  (unacknowledged)\n    ${name}/gone  (gone)\n`,
    );
  });

  it("prints a component its own marker found with the kind marker", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await mkdir(join(repo, "content"));
    await writeFile(join(repo, "content", "a.md"), "\n");
    const name = basename(repo);
    const declared = JSON.parse(boardYaml([])) as Record<string, unknown>;
    await placeBoard(
      repo,
      JSON.stringify({
        ...declared,
        board_version: 3,
        components: {
          [`${name}/content`]: { lane: ["core"], marker: "*.md" },
          [`${name}/tools`]: { lane: ["core"], marker: "*.py" },
        },
      }),
    );
    const { out } = capture();
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(
      `\nComponents:\n  1 found, 0 unacknowledged, 1 gone\n    ${name}/content  marker\n    ${name}/tools  (gone)\n`,
    );
  });

  it("lists the components by code point, whatever order JSON gives their keys", async () => {
    const repo = await workspace([
      { path: ".", visibility: "private" },
      { path: "10" },
      { path: "9" },
    ]);
    for (const name of ["10", "9"]) {
      const dir = join(repo, name);
      await mkdir(dir);
      await execFileAsync("git", ["-c", "init.defaultBranch=main", "init", "-q"], {
        cwd: dir,
        env: ENV,
      });
      await writeFile(join(dir, "package.json"), "{}\n");
    }
    await placeBoard(repo, boardYaml([]));
    const { out } = capture();
    const result = await doRunBoardMeasure({ json: true }, ctx(repo));
    // An object puts the keys that read as array indexes first.
    expect(Object.keys(result.components.found ?? {})).toEqual(["9", "10"]);
    out.length = 0;
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(
      "\n    10  manifest  (unacknowledged)\n    9  manifest  (unacknowledged)\n",
    );
  });

  it("judges trigger (c) of the axis only with --model, and prints the axis", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    const declared = JSON.parse(boardYaml([])) as Record<string, unknown>;
    await placeBoard(
      repo,
      JSON.stringify({
        ...declared,
        axis: {
          version: 1,
          review_due_days: 60,
          seed_review: { date: "2026-09-28", model: "Claude Opus 5.5" },
        },
      }),
    );
    const { out } = capture();
    const quiet = await doRunBoardMeasure({ json: true }, ctx(repo));
    expect(quiet.axis.review_needed).toBe(false);
    expect(quiet.axis.unjudged.map((u) => u.trigger)).toEqual(["c", "e"]);
    out.length = 0;
    await runBoardMeasure({ model: "Claude Fable 5.1" }, ctx(repo));
    expect(out.join("\n")).toContain(
      "\nAxis:\n  version 1, last reviewed 2026-09-28 by Claude Opus 5.5 (seed)\n  review needed: yes\n    (c) Claude Fable 5.1 judges; Claude Opus 5.5 reviewed last\n    (e) not judged: there is no previous record to compare the methods with\n",
    );
  });

  it("refuses an empty --model before measuring", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, boardYaml([]));
    const { out, err } = capture();
    await runBoardMeasure({ model: "  " }, ctx(repo));
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain("--model must name a model.");
    expect(process.exitCode).toBe(1);
  });

  it("says when it does not know whether the axis is due a review", async () => {
    // A repository that is not there leaves the components, and so (a), unknown.
    const repo = await workspace([{ path: ".", visibility: "private" }, { path: "gone" }]);
    const declared = JSON.parse(boardYaml([])) as Record<string, unknown>;
    await placeBoard(
      repo,
      JSON.stringify({
        ...declared,
        axis: {
          version: 1,
          review_due_days: 60,
          seed_review: { date: "2026-09-28", model: "Claude Opus 5.5" },
        },
      }),
    );
    const { out } = capture();
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(
      "\n  review needed: not known\n    (a) not judged: the components were not measured\n",
    );
  });

  it("refuses a workspace that is not initialized", async () => {
    const repo = await realpath(tmpRepo as string);
    const { out, err } = capture();
    await runBoardMeasure({ board: "board.yaml" }, ctx(repo));
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain("Workspace not initialized. Run 'basou init' first.");
    expect(process.exitCode).toBe(1);
  });

  it("looks for a member repo's master in the portfolio config it is given", async () => {
    const repo = await realpath(tmpRepo as string);
    // A config the host's own could not be: the line below can only come from it.
    await writeFile(join(repo, ".portfolio.yaml"), "workspaces: [\n");
    const { err } = capture();
    await runBoardMeasure({ board: "board.yaml" }, ctx(repo));
    expect(err.join("\n")).toContain(
      "Ignoring ~/.basou/portfolio.yaml: ~/.basou/portfolio.yaml is not valid YAML.",
    );
    expect(process.exitCode).toBe(1);
  });
});

describe("basou board measure: what the review found", () => {
  it("looks for the workspace's own repo by its path, not at the first entry", async () => {
    const repo = await workspace([
      { path: "../other", visibility: "private" },
      { path: ".", visibility: "public" },
    ]);
    await placeBoard(repo, boardYaml([]));
    const { out, err } = capture();
    await runBoardMeasure({ json: true }, ctx(repo));
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain("No --board given");
  });

  it.skipIf(process.platform === "win32")(
    "escapes a control character in a reason and in the board path",
    async () => {
      const repo = await workspace([{ path: ".", visibility: "private" }]);
      await symlink("/", join(repo, `e${ESC}.md`));
      await placeBoard(repo, boardYaml([MD]));
      const { out, err } = capture();
      await runBoardMeasure({}, ctx(repo));
      expect(out.join("\n")).toContain("measures.md: 'e");
      expect(out.join("\n")).toContain("is a symlink to outside the repository");
      expect(out.join("\n")).not.toContain(ESC);
      await runBoardMeasure({ board: `missing${ESC}.yaml` }, ctx(repo));
      expect(err.join("\n")).toContain("No board declaration at missing");
      expect(err.join("\n")).not.toContain(ESC);
    },
  );

  it("says when --board names a directory", async () => {
    const repo = await workspace([{ path: "." }]);
    await mkdir(join(repo, "boards"));
    const { err } = capture();
    await runBoardMeasure({ board: "boards" }, ctx(repo));
    expect(err.join("\n")).toContain("boards is a directory, not a board declaration.");
    expect(process.exitCode).toBe(1);
  });

  it("rounds a ratio in the summary", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await writeFile(join(repo, "ONE.md"), "1\n");
    await writeFile(join(repo, "THREE.md"), "1\n2\n3\n");
    const text = JSON.parse(
      boardYaml([
        { id: "one", kind: "line_count", repo: ".", include: ["ONE.md"], unit: "lines" },
        { id: "three", kind: "line_count", repo: ".", include: ["THREE.md"], unit: "lines" },
      ]),
    );
    text.ratios = [{ id: "third", label: "r", numerator: "one", denominator: "three" }];
    await placeBoard(repo, JSON.stringify(text, null, 2));
    const { out } = capture();
    await runBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain("third  0.3333  (one / three)");
  });
});

describe("basou board record", () => {
  // A workspace whose own repo is private, with a board of one lane, and the
  // input of a record judged against the board as measured now.
  async function judged(
    states: string[] = ["done", "part", "none", "none", "none", "none"],
    board: string = boardYaml([MD]),
  ): Promise<{ repo: string; input: Record<string, unknown> }> {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, board);
    const { out } = capture();
    const measured = await doRunBoardMeasure({ json: true }, ctx(repo));
    out.length = 0;
    vi.restoreAllMocks();
    return {
      repo,
      input: {
        measure_digest: measured.digest,
        cells: states.map((state, i) => ({
          lane: "core",
          stage: `0${i + 1}`,
          state,
          ...(state === "blocked" ? { reason: "waiting" } : {}),
        })),
        prose: { summary: "fine" },
        judged_by: { model: "Claude Opus 5.5", self_reported: true },
      },
    };
  }

  const fed = (repo: string, input: unknown) => ({
    ...ctx(repo),
    readInput: async () => (typeof input === "string" ? input : JSON.stringify(input)),
  });

  it("writes the record beside board.yaml, all of it, and says where", async () => {
    const { repo, input } = await judged();
    const { out } = capture();
    const result = await doRunBoardRecord({}, fed(repo, input));
    expect(result.record).toMatch(/^board\/records\/[0-7][0-9A-HJKMNP-TV-Z]{25}\.json$/);
    expect(out.join("\n")).toBe(`Recorded ${result.record}\nNot compared with a previous record.`);
    const name = (result.record ?? "").split("/").at(-1) ?? "";
    expect(await readdir(join(repo, "board", "records"))).toEqual([name]);
    const written = JSON.parse(await readFile(join(repo, result.record ?? ""), "utf8"));
    expect(written).toMatchObject({
      record_version: 3,
      measure: { digest: input.measure_digest },
      judged_by: { model: "Claude Opus 5.5", self_reported: true },
      order_anomalies: [],
    });
    // Measured again as the judge's model: with no review on record, (c) fires.
    expect(written.measure.axis.reasons.map((r: { trigger: string }) => r.trigger)).toEqual([
      "b",
      "c",
    ]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("is recorded after the measurement it holds: recorded_at is not before measured_at", async () => {
    const { repo, input } = await judged();
    capture();
    // Each reading of the clock a second later than the one before.
    let tick = 0;
    const result = await doRunBoardRecord(
      {},
      { ...fed(repo, input), nowProvider: () => new Date(NOW.getTime() + 1000 * tick++) },
    );
    const written = JSON.parse(await readFile(join(repo, result.record ?? ""), "utf8"));
    expect(Date.parse(written.recorded_at)).toBeGreaterThan(
      Date.parse(written.measure.measured_at),
    );
  });

  it("records a version 2 board with exactly the observations it declares", async () => {
    const board = JSON.parse(boardYaml([MD]));
    board.board_version = 2;
    board.stages["05"].look = ["the published version"];
    board.observe = [{ key: "npm_cli", kind: "npm_version", package: "@scope/cli" }];
    const { repo, input } = await judged(undefined, JSON.stringify(board));
    const { err } = capture();
    await runBoardRecord({}, fed(repo, input));
    expect(err.join("\n")).toContain(
      "observed.npm_cli: the board declares it, so it must be given (null, with an error, when it was not observed)",
    );
    expect(err.join("\n")).toContain("nothing was written");
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    const observed = {
      npm_cli: { value: null, observed_at: "2026-10-08", source: "npm", error: "offline" },
    };
    const result = await doRunBoardRecord({}, fed(repo, { ...input, observed }));
    const written = JSON.parse(await readFile(join(repo, result.record ?? ""), "utf8"));
    expect(written).toMatchObject({
      record_version: 3,
      measure: { board_version: 2 },
      observed,
      declaration: {
        observe: [{ key: "npm_cli", kind: "npm_version", package: "@scope/cli" }],
        stages: { "05": { meaning: "stage 05", look: ["the published version"] } },
      },
    });
  });

  const http = {
    key: "shop",
    kind: "http",
    url: "https://example.com/item",
    words: ["in stock"],
    count_pattern: "<loc>",
  };

  it("tells a version 2 board that observes over http which version reads it", async () => {
    const board = JSON.parse(boardYaml([MD]));
    board.board_version = 2;
    board.observe = [http];
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, JSON.stringify(board));
    const { err } = capture();
    await runBoardMeasure({}, ctx(repo));
    expect(err.join("\n")).toContain(
      "observe[0].kind: 'http' is read from board_version 3 on; this file is board_version 2",
    );
    expect(process.exitCode).toBe(1);
  });

  it("records a version 3 board that observes over http", async () => {
    const board = JSON.parse(boardYaml([MD]));
    board.board_version = 3;
    board.observe = [http];
    const { repo, input } = await judged(undefined, JSON.stringify(board));
    const observed = {
      shop: {
        value: { status: 200, redirects: 0, final_url: http.url, words: [true], count: 3 },
        observed_at: "2026-10-17T00:00:00Z",
        source: http.url,
      },
    };
    const result = await doRunBoardRecord({}, fed(repo, { ...input, observed }));
    const written = JSON.parse(await readFile(join(repo, result.record ?? ""), "utf8"));
    expect(written).toMatchObject({
      record_version: 3,
      measure: { board_version: 3 },
      observed,
      declaration: { observe: [http] },
    });
  });

  const check = {
    key: "deploy",
    kind: "github_check",
    repo: "owner/name",
    check: "Workers Builds: app",
    notes: ["a commit that changes only docs starts no build"],
  };

  it("tells a version 2 board that observes a check run, or has notes, which version reads it", async () => {
    const board = JSON.parse(boardYaml([MD]));
    board.board_version = 2;
    board.observe = [check];
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, JSON.stringify(board));
    const { err } = capture();
    await runBoardMeasure({}, ctx(repo));
    expect(err.join("\n")).toContain(
      "observe[0].kind: 'github_check' is read from board_version 3 on; this file is board_version 2",
    );
    expect(process.exitCode).toBe(1);
  });

  it("records a version 3 board that observes a check run, keeping its notes", async () => {
    const board = JSON.parse(boardYaml([MD]));
    board.board_version = 3;
    board.observe = [check];
    const { repo, input } = await judged(undefined, JSON.stringify(board));
    const observed = {
      deploy: {
        value: "success",
        observed_at: "2026-10-17T00:00:00Z",
        source:
          "gh api -X GET repos/owner/name/commits/heads/main/check-runs -f check_name=Workers Builds: app",
      },
    };
    const result = await doRunBoardRecord({}, fed(repo, { ...input, observed }));
    const written = JSON.parse(await readFile(join(repo, result.record ?? ""), "utf8"));
    expect(written).toMatchObject({
      record_version: 3,
      measure: { board_version: 3 },
      observed,
      declaration: { observe: [{ ...check, branch: "main" }] },
    });
  });

  it("checks and measures but writes nothing with --dry-run, and reports as JSON", async () => {
    const { repo, input } = await judged();
    const { out } = capture();
    const result = await doRunBoardRecord({ dryRun: true, json: true }, fed(repo, input));
    expect(result).toEqual({
      record: null,
      dry_run: true,
      complete: true,
      not_found: [],
      order_anomalies: [],
      diff: null,
    });
    expect(JSON.parse(out.join("\n"))).toEqual(result);
    out.length = 0;
    await doRunBoardRecord({ dryRun: true }, fed(repo, input));
    expect(out.join("\n")).toBe(
      "Dry run: the record checked out (nothing was written).\nNot compared with a previous record.",
    );
    await expect(readdir(join(repo, "board"))).resolves.toEqual(["board.yaml"]);
  });

  it("measures again as the judge's model, against the review the axis has on record", async () => {
    const board = JSON.parse(boardYaml([MD]));
    board.axis.seed_review = { date: "2026-10-01", model: "Other Model" };
    const { repo, input } = await judged(undefined, JSON.stringify(board));
    capture();
    const result = await doRunBoardRecord({}, fed(repo, input));
    const written = JSON.parse(await readFile(join(repo, result.record ?? ""), "utf8"));
    expect(written.measure.axis.reasons).toContainEqual({
      trigger: "c",
      detail: "Claude Opus 5.5 judges; Other Model reviewed last",
    });
  });

  it("says where the record is from the current directory, or beside a --board as given", async () => {
    const { repo, input } = await judged();
    const deeper = join(repo, "sub", "deeper");
    await mkdir(deeper, { recursive: true });
    const { out } = capture();
    const result = await doRunBoardRecord({}, { ...fed(repo, input), cwd: deeper });
    expect(result.record).toMatch(
      /^\.\.\/\.\.\/board\/records\/[0-7][0-9A-HJKMNP-TV-Z]{25}\.json$/,
    );
    expect(out.join("\n")).toBe(`Recorded ${result.record}\nNot compared with a previous record.`);
    await expect(readFile(join(deeper, result.record ?? ""), "utf8")).resolves.toContain(
      '"record_version": 3',
    );
  });

  it("refuses records outside a repo the manifest declares private, unless --not-private", async () => {
    const { repo, input } = await judged();
    // Beside the repo, under a name that starts with the repo's.
    const outside = `${repo}-elsewhere`;
    await mkdir(outside);
    try {
      await placeBoard(outside, boardYaml([MD]));
      const board = join(outside, "board", "board.yaml");
      const { out, err } = capture();
      await runBoardRecord({ board }, fed(repo, input));
      expect(err.join("\n")).toContain(
        "is not in a repo the manifest declares private, and a record holds what the trail holds (open tracks, time worked, model names). Pass --not-private to record there anyway; nothing was written.",
      );
      expect(out).toEqual([]);
      expect(process.exitCode).toBe(1);
      await expect(readdir(join(outside, "board"))).resolves.toEqual(["board.yaml"]);
      process.exitCode = 0;
      const result = await doRunBoardRecord({ board, notPrivate: true }, fed(repo, input));
      expect(result.record).toMatch(
        new RegExp(`^${join(outside, "board", "records")}/[0-7][0-9A-HJKMNP-TV-Z]{25}\\.json$`),
      );
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses records in a private repo not known to push where it declares, unless --not-private", async () => {
    const { repo, input } = await judged();
    const git = (...args: string[]) => execFileAsync("git", args, { cwd: repo });
    await git("remote", "add", "origin", "https://s3cret@github.com/elsewhere/plan.git");
    const manifest = await readManifest(basouPaths(repo));
    const declare = (push_to: unknown) =>
      writeManifest(
        basouPaths(repo),
        { ...manifest, repos: [{ path: ".", visibility: "private", push_to }] },
        { force: true },
      );
    await declare("github.com/me");
    const { out, err } = capture();
    for (const dryRun of [true, false]) {
      err.length = 0;
      process.exitCode = 0;
      await runBoardRecord({ dryRun }, fed(repo, input));
      expect(err.join("\n")).toContain(
        "board/records is in a repo the manifest declares private, but a plain `git push` there goes somewhere its `push_to` does not cover, and a record holds what the trail holds (open tracks, time worked, model names). See `basou project check` and fix it, or pass --not-private to record there anyway. Nothing was written.",
      );
      expect(process.exitCode).toBe(1);
    }
    // What could not be compared is refused as well.
    const refused = async (why: string) => {
      err.length = 0;
      process.exitCode = 0;
      await runBoardRecord({}, fed(repo, input));
      expect(err.join("\n")).toContain(`declares private, but ${why}, and a record holds`);
      expect(err.join("\n")).not.toContain("s3cret");
      expect(process.exitCode).toBe(1);
    };
    for (const push_to of ["https://s3cret@github.com/elsewhere", null]) {
      await declare(push_to);
      await refused(
        "its `push_to` is not `<host>/<owner>`, so where a push goes could not be compared",
      );
    }
    await declare("github.com/me");
    expect(out).toEqual([]);
    await expect(readdir(join(repo, "board"))).resolves.toEqual(["board.yaml"]);
    process.exitCode = 0;
    // The digest covers the manifest and the repo: judge what stands now.
    const again = async () => ({
      ...input,
      measure_digest: (await doRunBoardMeasure({ json: true }, ctx(repo))).digest,
    });
    const passed = await doRunBoardRecord({ notPrivate: true }, fed(repo, await again()));
    expect(passed.record).not.toBeNull();
    await declare("github.com/elsewhere");
    expect((await doRunBoardRecord({}, fed(repo, await again()))).record).not.toBeNull();
    // With no remote it pushes nowhere.
    await declare("github.com/me");
    await git("remote", "remove", "origin");
    expect((await doRunBoardRecord({}, fed(repo, await again()))).record).not.toBeNull();
  });

  it("refuses records in a private repo git fails on, when it declares where to push", async () => {
    const { repo, input } = await judged();
    await execFileAsync("git", ["init", "-q"], { cwd: join(repo, "board") });
    await writeFile(join(repo, "board", ".git", "config"), "[broken\n");
    const manifest = await readManifest(basouPaths(repo));
    const inner = { path: "board", visibility: "private", push_to: "github.com/me" } as const;
    await writeManifest(
      basouPaths(repo),
      { ...manifest, repos: [{ path: ".", visibility: "private" }, inner] },
      { force: true },
    );
    const { err } = capture();
    await runBoardRecord({}, fed(repo, input));
    expect(err.join("\n")).toContain(
      "board/records is in a repo the manifest declares private, but git could not say where a push there goes, to compare with its `push_to`, and a record holds",
    );
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  // A git repository inside the private one that the manifest does not list: what
  // is written in it is pushed from it, not from the repo around it.
  describe("in a git repository the manifest does not list", () => {
    const refusal = (why: string) =>
      `is in a git repository the manifest does not list, inside a repo it declares private, and ${why}, and a record holds what the trail holds (open tracks, time worked, model names). List that repository in the manifest's \`repos\`, fix its remote, or pass --not-private to record there anyway. Nothing was written.`;
    const ELSEWHERE = refusal(
      "a plain `git push` there goes somewhere the `push_to` of that repo does not cover",
    );

    /** A judged board, its workspace's repo pushing where it declares (when it does declare). */
    async function nested(at: string, push_to?: string) {
      const { repo, input } = await judged();
      const git = (cwd: string, ...args: string[]) =>
        execFileAsync("git", args, { cwd: join(repo, cwd) });
      await git(".", "remote", "add", "origin", "https://github.com/me/plan.git");
      await writeManifest(
        basouPaths(repo),
        {
          ...(await readManifest(basouPaths(repo))),
          repos: [
            { path: ".", visibility: "private", ...(push_to !== undefined ? { push_to } : {}) },
          ],
        },
        { force: true },
      );
      await mkdir(join(repo, at), { recursive: true });
      await git(at, "init", "-q");
      const record = async (options: BoardRecordOptions = {}) => {
        const { err } = capture();
        // The digest covers the manifest and the repo: judge what stands now.
        const { digest } = await doRunBoardMeasure(
          { json: true, ...(options.board !== undefined ? { board: options.board } : {}) },
          ctx(repo),
        );
        process.exitCode = 0;
        await runBoardRecord(options, fed(repo, { ...input, measure_digest: digest }));
        const code = process.exitCode;
        process.exitCode = 0;
        return { code, err: err.join("\n") };
      };
      return { repo, git, record };
    }

    it.each([
      ["the board's directory", "board"],
      ["the records' own directory", "board/records"],
    ])("refuses records when %s is one that pushes elsewhere", async (_, at) => {
      const { repo, git, record } = await nested(at, "github.com/me/plan");
      await git(at, "remote", "add", "origin", "https://s3cret@github.com/me/public.git");
      const before = await readdir(join(repo, "board"), { recursive: true });
      for (const dryRun of [true, false]) {
        const { code, err } = await record({ dryRun });
        expect(err).toContain(`board/records ${ELSEWHERE}`);
        expect(err).not.toContain("s3cret");
        expect(code).toBe(1);
      }
      expect(await readdir(join(repo, "board"), { recursive: true })).toEqual(before);
      expect(await record({ notPrivate: true })).toMatchObject({ code: 0, err: "" });
    });

    it("refuses records when git cannot say where it pushes", async () => {
      const { repo, git, record } = await nested("board", "github.com/me/plan");
      await git("board", "remote", "add", "origin", "https://github.com/me/plan.git");
      await writeFile(join(repo, "board", ".git", "config"), "[broken\n");
      const why =
        "git could not say where a push there goes, to compare with the `push_to` of that repo";
      expect(await record()).toMatchObject({ code: 1, err: expect.stringContaining(refusal(why)) });
      // A `.git` that leads nowhere, above the directory asked about.
      await rm(join(repo, "board", ".git"), { recursive: true });
      await writeFile(join(repo, "board", ".git"), "gitdir: ../gone\n");
      await mkdir(join(repo, "board", "records"));
      expect(await record()).toMatchObject({ code: 1, err: expect.stringContaining(refusal(why)) });
    });

    it("records in one that pushes where the repo around it declares, or nowhere", async () => {
      const { git, record } = await nested("board", "github.com/me");
      expect(await record()).toMatchObject({ code: 0, err: "" });
      await git("board", "remote", "add", "origin", "git@github.com:Me/notes.git");
      expect(await record()).toMatchObject({ code: 0, err: "" });
    });

    it("records as before when the repo around it declares no push_to", async () => {
      const { git, record } = await nested("board");
      await git("board", "remote", "add", "origin", "https://github.com/elsewhere/public.git");
      expect(await record()).toMatchObject({ code: 0, err: "" });
    });

    it("asks git from where the records go when the repo is not the workspace's own", async () => {
      const repo = await workspace([
        { path: ".", visibility: "public" },
        { path: "notes", visibility: "private", push_to: "github.com/me/notes" },
      ]);
      await placeBoard(repo, boardYaml([MD]), "notes/plan/board/board.yaml");
      const start = async (at: string, name: string) => {
        const git = (...args: string[]) => execFileAsync("git", args, { cwd: join(repo, at) });
        await git("init", "-q");
        await git("remote", "add", "origin", `https://github.com/me/${name}.git`);
      };
      await start("notes", "notes");
      const refused = async () => {
        const { err } = capture();
        await runBoardRecord({ board: "notes/plan/board/board.yaml" }, fed(repo, "{}"));
        process.exitCode = 0;
        return err.join("\n");
      };
      expect(await refused()).toContain("The record's input was refused");
      await start("notes/plan", "public");
      expect(await refused()).toContain(`notes/plan/board/records ${ELSEWHERE}`);
    });

    describe.each(["board", "board/records"])("when the manifest does list %s", (at) => {
      const list = async (
        repo: string,
        entry: { visibility: "private" | "public"; push_to?: string },
      ) => {
        const manifest = await readManifest(basouPaths(repo));
        const repos = [...(manifest.repos ?? []).slice(0, 1), { path: at, ...entry }];
        await writeManifest(basouPaths(repo), { ...manifest, repos }, { force: true });
      };

      it("goes by its own entry", async () => {
        const { repo, git, record } = await nested(at, "github.com/me/plan");
        await git(at, "remote", "add", "origin", "https://github.com/me/notes.git");
        await list(repo, { visibility: "private", push_to: "github.com/me/notes" });
        expect(await record()).toMatchObject({ code: 0, err: "" });
        await list(repo, { visibility: "private" });
        expect(await record()).toMatchObject({ code: 0, err: "" });
        await list(repo, { visibility: "private", push_to: "github.com/me/other" });
        const drift = await record();
        expect(drift.err).toContain(
          "board/records is in a repo the manifest declares private, but a plain",
        );
        expect(drift.code).toBe(1);
        await list(repo, { visibility: "public", push_to: "github.com/me/notes" });
        const open = await record();
        expect(open.err).toContain("board/records is not in a repo the manifest declares private");
        expect(open.code).toBe(1);
      });
    });

    it("records in a records/ that is a private repo of its own inside a public one", async () => {
      const { repo, git, record } = await nested("board/records");
      await git("board/records", "remote", "add", "origin", "https://github.com/me/notes.git");
      const list = async (push_to?: string) => {
        const manifest = await readManifest(basouPaths(repo));
        const repos = [
          { path: ".", visibility: "public" as const },
          {
            path: "board/records",
            visibility: "private" as const,
            ...(push_to ? { push_to } : {}),
          },
        ];
        await writeManifest(basouPaths(repo), { ...manifest, repos }, { force: true });
      };
      await list("github.com/me/notes");
      expect(await record({ board: "board/board.yaml" })).toMatchObject({ code: 0, err: "" });
      // As before the key existed: by the repo around the board.
      await list();
      expect(await record({ board: "board/board.yaml" })).toMatchObject({
        code: 1,
        err: expect.stringContaining("is not in a repo the manifest declares private"),
      });
    });

    // The repo around it pushes to github.com/me/plan throughout.
    it.each([
      ["a second entry for the same repo", "./", "github.com/me/other", undefined],
      ["the repo, past an entry for a directory in it", "board", undefined, "github.com/me/other"],
      ["the repo, past an entry for records/", "board/records", undefined, "github.com/me/other"],
      ["an entry for a directory in the repo", "board", "github.com/me/other", undefined],
      ["an entry for records/", "board/records", "github.com/me/other", undefined],
    ])("holds a record to the push_to of %s", async (_, path, push_to, around) => {
      const { repo, record } = await nested("elsewhere");
      await mkdir(join(repo, "board", "records"));
      const list = async (inner?: string, outer?: string) => {
        const manifest = await readManifest(basouPaths(repo));
        const entry = (at: string, to?: string) => ({
          path: at,
          visibility: "private" as const,
          ...(to !== undefined ? { push_to: to } : {}),
        });
        const repos = [entry(".", outer), entry(path, inner)];
        await writeManifest(basouPaths(repo), { ...manifest, repos }, { force: true });
      };
      await list(push_to, around);
      const { code, err } = await record();
      expect(err).toContain(
        "board/records is in a repo the manifest declares private, but a plain `git push` there goes somewhere",
      );
      expect(code).toBe(1);
      const agrees = "github.com/me/plan";
      await list(push_to && agrees, around && agrees);
      expect(await record()).toMatchObject({ code: 0, err: "" });
    });

    it("refuses records in a plain directory listed as public, once an entry declares push_to", async () => {
      const { repo, record } = await nested("elsewhere", "github.com/me/plan");
      await mkdir(join(repo, "board", "records"));
      const manifest = await readManifest(basouPaths(repo));
      const repos = [
        ...(manifest.repos ?? []),
        { path: "board/records", visibility: "public" as const },
      ];
      await writeManifest(basouPaths(repo), { ...manifest, repos }, { force: true });
      expect(await record()).toMatchObject({
        code: 1,
        err: expect.stringContaining("is not in a repo the manifest declares private"),
      });
    });

    it("records as before in a records/ listed as public when no entry declares push_to", async () => {
      const { repo, record } = await nested("board/records");
      const manifest = await readManifest(basouPaths(repo));
      const repos = [
        ...(manifest.repos ?? []),
        { path: "board/records", visibility: "public" as const },
      ];
      await writeManifest(basouPaths(repo), { ...manifest, repos }, { force: true });
      expect(await record()).toMatchObject({ code: 0, err: "" });
    });
  });

  it("refuses records in a repo inside the private one that the manifest does not declare private", async () => {
    const repo = await workspace([
      { path: ".", visibility: "private" },
      { path: "pub", visibility: "public" },
    ]);
    await placeBoard(repo, boardYaml([MD]), "pub/board/board.yaml");
    const { err } = capture();
    await runBoardRecord({ board: "pub/board/board.yaml", dryRun: true }, fed(repo, "{}"));
    expect(err.join("\n")).toContain(
      "pub/board/records is not in a repo the manifest declares private",
    );
    expect(process.exitCode).toBe(1);
  });

  it("refuses, with --dry-run too, a board.yaml of another name, records under .basou/, or a records/ that is not a directory", async () => {
    const { repo, input } = await judged();
    const { out, err } = capture();
    await placeBoard(repo, boardYaml([MD]), "board/other.yaml");
    await runBoardRecord({ board: "board/other.yaml", dryRun: true }, fed(repo, input));
    expect(err.join("\n")).toContain(
      "board/other.yaml is not named board.yaml: basou board record reads only a file of that name, so that the records/ beside it holds one board's records; nothing was written.",
    );
    err.length = 0;
    await placeBoard(repo, boardYaml([MD]), ".basou/board/board.yaml");
    await runBoardRecord({ board: ".basou/board/board.yaml" }, fed(repo, input));
    expect(err.join("\n")).toContain(
      ".basou/board/records would be under a .basou/ directory, where basou board record writes nothing; nothing was written.",
    );
    err.length = 0;
    await symlink(join(repo, ".basou", "board"), join(repo, "linked"));
    await runBoardRecord({ board: "linked/board.yaml", dryRun: true }, fed(repo, input));
    expect(err.join("\n")).toContain("linked/records would be under a .basou/ directory");
    await expect(readdir(join(repo, ".basou", "board"))).resolves.toEqual(["board.yaml"]);
    err.length = 0;
    await writeFile(join(repo, "board", "records"), "not a directory\n");
    await runBoardRecord({ dryRun: true }, fed(repo, input));
    expect(err.join("\n")).toContain(
      "board/records is not a directory (a symlink or a file); nothing was written.",
    );
    expect(out).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it("says why a record could not be written, and leaves nothing behind", async () => {
    const { repo, input } = await judged();
    const records = join(repo, "board", "records");
    await mkdir(records);
    await chmod(records, 0o555);
    try {
      const { out, err } = capture();
      await runBoardRecord({}, fed(repo, input));
      expect(err.join("\n")).toContain(
        "The record could not be written (EACCES); nothing was written.",
      );
      expect(out).toEqual([]);
      expect(process.exitCode).toBe(1);
      expect(await readdir(records)).toEqual([]);
    } finally {
      await chmod(records, 0o755);
    }
  });

  it("lists the stages left behind", async () => {
    const { repo, input } = await judged(["done", "none", "part", "blocked", "done", "none"]);
    const { out } = capture();
    await doRunBoardRecord({}, fed(repo, input));
    expect(out.join("\n")).toContain(
      "Order anomalies (2):\n  core 02 is none before 03, which is done or begun\n  core 04 is blocked before 05, which is done or begun",
    );
  });

  describe("the names of other registered workspaces", () => {
    // A portfolio beside the workspace registering it and one other, whose
    // directory name is `name`.
    async function registered(repo: string, name = "other-shop-planning"): Promise<string> {
      const other = join(`${repo}-x`, name);
      await mkdir(other, { recursive: true });
      await writeFile(
        ctx(repo).portfolioConfigPath,
        `workspaces:\n  - path: ${repo}\n  - path: ${other}\n`,
      );
      return name;
    }

    it("refuses, writing nothing and naming no workspace, every text of the judge's that names one", async () => {
      const { repo, input } = await judged(["done", "blocked", "none", "none", "none", "none"]);
      const name = await registered(repo);
      const cells = input.cells as { reason?: string }[];
      (cells[1] as { reason?: string }).reason = `waits on ${name}`;
      const named = {
        ...input,
        observed: {
          [`${name}_npm`]: { value: null, observed_at: "2026-10-08", source: "npm", error: "x" },
          npm: {
            value: `${name} 1.0`,
            observed_at: "2026-10-08",
            source: `see ${name}`,
            error: undefined,
          },
        },
        prose: {
          summary: `like ${name}`,
          lanes: { core: `as in ~/projects/${name}` },
          operator_turns: [{ text: "fine", source: name }],
          footnotes: ["fine", name],
        },
        axis_review: { triggers: ["d"], summary: `cut as ${name} was` },
        judged_by: { model: `${name} model`, self_reported: true },
      };
      const { out, err } = capture();
      for (const dryRun of [true, false]) {
        await runBoardRecord({ dryRun }, fed(repo, named));
        const said = err.join("\n");
        expect(said).toContain(
          "The record's input names another workspace the portfolio registers, and a board holds this workspace's own work only; nothing was written:",
        );
        expect(said).not.toContain(name);
        expect(said.split("\n").filter((l) => l.startsWith("  - "))).toEqual([
          "  - cells[1].reason",
          "  - prose.summary",
          "  - prose.lanes (a named entry)",
          "  - prose.operator_turns[0].source",
          "  - prose.footnotes[1]",
          "  - judged_by.model",
          "  - observed: a name",
          "  - observed (a named entry).value",
          "  - observed (a named entry).source",
          "  - axis_review.summary",
        ]);
        expect(process.exitCode).toBe(1);
        process.exitCode = undefined;
        err.length = 0;
      }
      expect(out).toEqual([]);
      await expect(readdir(join(repo, "board"))).resolves.toEqual(["board.yaml"]);
    });

    // The digest after the portfolio changed beside the workspace.
    async function measuredAgain(repo: string): Promise<string> {
      const { out } = capture();
      const digest = (await doRunBoardMeasure({ json: true }, ctx(repo))).digest;
      out.length = 0;
      vi.restoreAllMocks();
      return digest;
    }

    it("refuses before the shape is checked, so no other refusal quotes the name", async () => {
      const { repo, input } = await judged();
      const name = await registered(repo);
      const cells = input.cells as { lane: string }[];
      (cells[0] as { lane: string }).lane = name;
      const named = {
        ...input,
        [name]: 1,
        observed: {
          a: { value: { k: [`~/x/${name}`] }, observed_at: "2026-10-08", source: "s" },
          b: { value: null, observed_at: "2026-10-08", source: "s", error: `on ${name}` },
          // Named like a word of the input's shape, and twice in one place.
          lane: { value: name, observed_at: "2026-10-08", source: "s" },
          d: { value: name, observed_at: "2026-10-08", source: "s" },
          // Keys of the input's shape inside a value are the judge's words.
          e: {
            value: { state: name, triggers: [name], observed_at: name, measure_digest: name },
            observed_at: "2026-10-08",
            source: "s",
          },
        },
        prose: { summary: "fine", operator_turns: [{ text: `ask ${name}`, source: "x" }] },
      };
      const { err } = capture();
      await runBoardRecord({ dryRun: true }, fed(repo, named));
      const said = err.join("\n");
      expect(said).not.toContain(name);
      expect(said).not.toContain("is not a lane of the board");
      expect(said.split("\n").filter((l) => l.startsWith("  - "))).toEqual([
        "  - (top level): a name",
        "  - cells[0].lane",
        "  - prose.operator_turns[0].text",
        "  - observed (a named entry).value (a named entry)[0]",
        "  - observed (a named entry).error",
        "  - observed (a named entry).value",
        "  - observed (a named entry).value.state",
        "  - observed (a named entry).value.triggers[0]",
        "  - observed (a named entry).value.observed_at",
        "  - observed (a named entry).value.measure_digest",
      ]);
      expect(process.exitCode).toBe(1);
    });

    it("takes the keys of an http observation's value as words of the input's shape, and still looks at what they hold", async () => {
      const { repo, input } = await judged();
      const url = "https://example.com/item";
      const at = { observed_at: "2026-10-17T00:00:00Z", source: url };
      const value = {
        status: 200,
        redirects: 0,
        final_url: url,
        words: [true],
        count: 3,
        capture: "2.3",
      };
      capture();
      for (const name of ["status", "redirects", "final_url", "words", "count", "capture"]) {
        await registered(repo, name);
        const http = {
          ...input,
          measure_digest: await measuredAgain(repo),
          observed: { shop: { value, ...at } },
        };
        capture();
        expect((await doRunBoardRecord({ dryRun: true }, fed(repo, http))).dry_run).toBe(true);
      }
      const name = await registered(repo);
      const named = {
        ...input,
        measure_digest: await measuredAgain(repo),
        observed: { shop: { value: { ...value, capture: `${name} 2.3` }, ...at } },
      };
      const { err } = capture();
      await runBoardRecord({ dryRun: true }, fed(repo, named));
      expect(err.join("\n")).toContain("  - observed (a named entry).value.capture");
      expect(process.exitCode).toBe(1);
    });

    it("takes json_count, json_capture and a cell's unconfirmed as words of the input's shape, and still looks at what they hold", async () => {
      const { repo, input } = await judged(["done", "part", "none", "none", "none", "none"]);
      const url = "https://example.com/api";
      const at = { observed_at: "2026-11-30T00:00:00Z", source: url };
      const value = {
        status: 200,
        redirects: 0,
        final_url: url,
        json_count: 3,
        json_capture: "2.3",
      };
      const given = (read: Record<string, unknown>, unconfirmed: string) => ({
        ...input,
        cells: (input.cells as Record<string, unknown>[]).map((c, i) =>
          i === 1 ? { ...c, unconfirmed } : c,
        ),
        observed: { shop: { value: read, ...at } },
      });
      capture();
      for (const name of ["json_count", "json_capture", "unconfirmed"]) {
        await registered(repo, name);
        const plain = { ...given(value, "the rest"), measure_digest: await measuredAgain(repo) };
        capture();
        expect((await doRunBoardRecord({ dryRun: true }, fed(repo, plain))).dry_run).toBe(true);
      }
      const name = await registered(repo);
      const named = {
        ...given({ ...value, json_capture: `${name} 2.3` }, `ask ${name}`),
        measure_digest: await measuredAgain(repo),
      };
      const { err } = capture();
      await runBoardRecord({ dryRun: true }, fed(repo, named));
      const said = err.join("\n");
      expect(said).not.toContain(name);
      expect(said.split("\n").filter((l) => l.startsWith("  - "))).toEqual([
        "  - cells[1].unconfirmed",
        "  - observed (a named entry).value.json_capture",
      ]);
      expect(process.exitCode).toBe(1);
    });

    it("takes the keys and states of a course as words of the input's shape, and still looks at what its milestones hold", async () => {
      const { repo, input } = await judged(["done", "part", "none", "none", "none", "none"]);
      const course = () => [
        {
          id: "n1",
          name: "First",
          state: "closed",
          closed_on: "2026-10-01",
          result: "Reached",
          source: "a decision",
        },
        {
          id: "n2",
          name: "Second",
          state: "current",
          stream: "Main",
          why: "Because",
          done_when: [{ text: "It runs", state: "unverified", note: "the operator" }],
          source: "a task",
        },
        { id: "n3", name: "Third", state: "next", source: "a task" },
        {
          id: "n4",
          name: "Old",
          state: "dropped",
          closed_on: "2026-09-01",
          result: "Replaced",
          source: "x",
        },
      ];
      capture();
      for (const word of [
        "course",
        "stream",
        "done_when",
        "closed_on",
        "result",
        "current",
        "dropped",
        "unverified",
      ]) {
        await registered(repo, word);
        const plain = { ...input, course: course(), measure_digest: await measuredAgain(repo) };
        capture();
        expect((await doRunBoardRecord({ dryRun: true }, fed(repo, plain))).dry_run, word).toBe(
          true,
        );
      }
      const name = await registered(repo);
      const named = {
        ...input,
        course: [
          { ...course()[1], name: `${name} first`, stream: name, source: `see ${name}` },
          { ...course()[0], result: `as ${name}`, id: "n5" },
          {
            ...course()[2],
            why: name,
            done_when: [{ text: `in ${name}`, state: "not_met", note: name }],
          },
        ],
        measure_digest: await measuredAgain(repo),
      };
      const { err } = capture();
      await runBoardRecord({ dryRun: true }, fed(repo, named));
      const said = err.join("\n");
      expect(said).not.toContain(name);
      expect(said.split("\n").filter((l) => l.startsWith("  - "))).toEqual([
        "  - course[0].name",
        "  - course[0].stream",
        "  - course[0].source",
        "  - course[1].result",
        "  - course[2].why",
        "  - course[2].done_when[0].text",
        "  - course[2].done_when[0].note",
      ]);
      expect(process.exitCode).toBe(1);
    });

    it("reads a number in a value as the text it is written as", async () => {
      const { repo, input } = await judged();
      const name = await registered(repo, "424242");
      const named = {
        ...input,
        observed: { a: { value: Number(name), observed_at: "2026-10-08", source: "s" } },
      };
      const { err } = capture();
      await runBoardRecord({ dryRun: true }, fed(repo, named));
      expect(err.join("\n")).toContain("  - observed (a named entry).value");
      expect(process.exitCode).toBe(1);
    });

    it("takes the workspace's own name, and records with no portfolio to check against", async () => {
      const { repo, input } = await judged();
      const own: Record<string, unknown> = {
        ...input,
        prose: { summary: `the ${basename(repo)} board` },
      };
      capture();
      expect((await doRunBoardRecord({ dryRun: true }, fed(repo, own))).dry_run).toBe(true);
      await registered(repo);
      own.measure_digest = await measuredAgain(repo);
      capture();
      expect((await doRunBoardRecord({ dryRun: true }, fed(repo, own))).dry_run).toBe(true);
    });

    it("records unchecked, and says so, when the portfolio cannot be read", async () => {
      const { repo, input } = await judged();
      await writeFile(ctx(repo).portfolioConfigPath, "workspaces: [\n");
      input.measure_digest = await measuredAgain(repo);
      const { err } = capture();
      const result = await doRunBoardRecord({}, fed(repo, input));
      expect(result.record).not.toBeNull();
      expect(err.join("\n")).toContain(
        "basou: ignoring ~/.basou/portfolio.yaml (~/.basou/portfolio.yaml is not valid YAML); the record's input was not checked for the names of other registered workspaces.",
      );
    });
  });

  it("records a course as given, and refuses a milestone that ended after the day it is recorded on", async () => {
    const { repo, input } = await judged();
    // The board declares no time zone, so the day of the record is the host's:
    // 2026-10-04 or 2026-10-05 at NOW, in any zone. Each date below is on the
    // same side of it in all of them.
    const milestone = {
      id: "n1",
      name: "First",
      state: "closed",
      closed_on: "2026-10-04",
      result: "Reached",
      source: "a decision",
    };
    capture();
    const result = await doRunBoardRecord({}, fed(repo, { ...input, course: [milestone] }));
    const written = JSON.parse(await readFile(join(repo, result.record ?? ""), "utf8")) as Record<
      string,
      unknown
    >;
    expect(written.course).toEqual([milestone]);
    const { err } = capture();
    await runBoardRecord(
      { dryRun: true },
      fed(repo, { ...input, course: [{ ...milestone, closed_on: "2026-10-06" }] }),
    );
    expect(err.join("\n")).toMatch(
      /course\[0\]\.closed_on: 2026-10-06 is after the day of the record \(2026-10-0[45]\) in the board's time zone/,
    );
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });

  it("refuses, and writes nothing, when the board moved since the judgement", async () => {
    const { repo, input } = await judged();
    await writeFile(join(repo, "LATER.md"), "# later\n");
    const { out, err } = capture();
    await runBoardRecord({}, fed(repo, input));
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain(
      `measure_digest is ${input.measure_digest}, but the board measures sha256:`,
    );
    expect(err.join("\n")).toContain(
      "something it measures or board.yaml changed since the judgement, basou was rebuilt or upgraded since that measurement, or the day turned in the board's time zone. Measure again and judge that; nothing was written.",
    );
    expect(process.exitCode).toBe(1);
    await expect(readdir(join(repo, "board"))).resolves.toEqual(["board.yaml"]);
  });

  it("refuses when board.yaml declares anything else since the judgement, not when only its text moved", async () => {
    const { repo, input } = await judged();
    const board = JSON.parse(boardYaml([MD]));
    // The same declaration written another way: the digest covers it as read.
    await placeBoard(repo, `${JSON.stringify(board)}\n`);
    capture();
    expect((await doRunBoardRecord({ dryRun: true }, fed(repo, input))).dry_run).toBe(true);
    // Nothing measures a lane's notes, but the record would keep them.
    board.lanes[0].notes = ["added after the judgement"];
    await placeBoard(repo, JSON.stringify(board, null, 2));
    const { out, err } = capture();
    await runBoardRecord({}, fed(repo, input));
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain(
      `measure_digest is ${input.measure_digest}, but the board measures sha256:`,
    );
    expect(process.exitCode).toBe(1);
    await expect(readdir(join(repo, "board"))).resolves.toEqual(["board.yaml"]);
  });

  it("keeps the declaration its digest covers, so the digest can be computed from the record", async () => {
    const { repo, input } = await judged();
    capture();
    const result = await doRunBoardRecord({}, fed(repo, input));
    const written = JSON.parse(await readFile(join(repo, result.record ?? ""), "utf8"));
    expect(written.measure.digest).toBe(input.measure_digest);
    expect(boardDigest(written.measure, written.declaration)).toBe(input.measure_digest);
  });

  it("refuses an input it cannot read, saying everything wrong with it at once", async () => {
    const { repo, input } = await judged();
    const { out, err } = capture();
    await runBoardRecord({}, fed(repo, "{not json"));
    expect(err.join("\n")).toContain("The record's input is not valid JSON; nothing was written.");
    err.length = 0;
    await runBoardRecord({}, fed(repo, "  \n"));
    expect(err.join("\n")).toBe(
      "No input: pipe the record's JSON to stdin or pass --file <path>.\nNothing was written.",
    );
    err.length = 0;
    const cells = (input.cells as Record<string, unknown>[]).slice(1);
    await runBoardRecord({}, fed(repo, { ...input, cells, extra: true }));
    expect(err.join("\n")).toBe(
      "The record's input was refused; nothing was written:\n  - (top level): unknown key 'extra'\n  - cells: lane 'core' has no cell at stage '01'",
    );
    err.length = 0;
    await writeFile(join(repo, "board", "board.yaml"), "board_version: 1\n");
    await runBoardRecord({}, fed(repo, input));
    expect(err.join("\n")).toMatch(
      /^board\/board\.yaml is not a valid board declaration:\n[\s\S]*\nNothing was written\.$/,
    );
    expect(out).toEqual([]);
    expect(process.exitCode).toBe(1);
    await expect(readdir(join(repo, "board"))).resolves.toEqual(["board.yaml"]);
  });

  it("reads the input from --file, or from stdin given -", async () => {
    const { repo, input } = await judged();
    // Outside the repository, whose files the board counts.
    const outside = await mkdtemp(join(tmpdir(), "basou-board-input-"));
    const file = join(outside, "input.json");
    await writeFile(file, JSON.stringify(input));
    capture();
    try {
      const fromFile = await doRunBoardRecord({ file, dryRun: true }, ctx(repo));
      expect(fromFile.dry_run).toBe(true);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
    const fromStdin = await doRunBoardRecord({ file: "-", dryRun: true }, fed(repo, input));
    expect(fromStdin.dry_run).toBe(true);
    await expect(doRunBoardRecord({ file: join(repo, "missing.json") }, ctx(repo))).rejects.toThrow(
      /Input file not found/,
    );
  });
});

describe("basou board measure and record against the previous record", () => {
  async function recorded(
    prepare: (repo: string) => Promise<void> = async () => undefined,
  ): Promise<{ repo: string; first: string }> {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await prepare(repo);
    await placeBoard(repo, boardYaml([MD]));
    capture();
    const measured = await doRunBoardMeasure({ json: true }, ctx(repo));
    const result = await doRunBoardRecord(
      {},
      {
        ...ctx(repo),
        readInput: async () =>
          JSON.stringify(
            judgement(measured.digest, ["done", "part"], {
              npm: { value: "0.64.0", observed_at: "2026-10-05", source: "registry" },
              site: { value: "0.64.0", observed_at: "2026-10-05", source: "site" },
            }),
          ),
      },
    );
    vi.restoreAllMocks();
    const first =
      (result.record ?? "")
        .split("/")
        .at(-1)
        ?.replace(/\.json$/, "") ?? "";
    return { repo, first };
  }

  function judgement(digest: string, states: string[], observed: Record<string, unknown>) {
    return {
      measure_digest: digest,
      observed,
      cells: ["01", "02", "03", "04", "05", "06"].map((stage, i) => ({
        lane: "core",
        stage,
        state: states[i] ?? "none",
      })),
      prose: { summary: "fine" },
      judged_by: { model: "Claude Opus 5.5", self_reported: true },
    };
  }

  it("measures against the last record, and says first what moved", async () => {
    const { repo, first } = await recorded();
    await writeFile(join(repo, "LATER.md"), "# later\n");
    const { out } = capture();
    const m = await doRunBoardMeasure({ json: true }, ctx(repo));
    expect(m.diff?.against).toBe(first);
    expect(m.diff?.values).toContainEqual({
      at: "measures.md.value",
      before: 2,
      after: 3,
      delta: 1,
    });
    out.length = 0;
    await doRunBoardMeasure({}, ctx(repo));
    const lines = out.join("\n").split("\n");
    expect(lines.slice(2, 5)).toEqual(["", `Since the previous record ${first}:`, lines[4]]);
    expect(out.join("\n")).toContain("  measures.md.value: 2 -> 3 (+1)\n");
  });

  it("says a name came into or went out of a set as a line of its list, not as the name's value", async () => {
    const { repo } = await recorded(async (at) => {
      await mkdir(join(at, "svc"));
      await writeFile(join(at, "svc", "Dockerfile"), "FROM x\n");
    });
    const name = basename(repo);
    await rm(join(repo, "svc"), { recursive: true });
    await mkdir(join(repo, "web"));
    await writeFile(join(repo, "web", "Dockerfile"), "FROM x\n");
    const { out } = capture();
    const m = await doRunBoardMeasure({ json: true }, ctx(repo));
    // The JSON keeps each name as a place of its own holding true.
    expect(m.diff?.added).toContainEqual({
      at: `components.unacknowledged["${name}/web"]`,
      value: true,
    });
    expect(m.diff?.removed).toContainEqual({
      at: `components.unacknowledged["${name}/svc"]`,
      value: true,
    });
    out.length = 0;
    await doRunBoardMeasure({}, ctx(repo));
    const text = out.join("\n");
    expect(text).toContain(`\n  + components.unacknowledged: now lists "${name}/web"\n`);
    expect(text).toContain(`\n  - components.unacknowledged: no longer lists "${name}/svc"\n`);
    expect(text).not.toContain(`unacknowledged["${name}/svc"]: true`);
  });

  it("reads no records for a declaration not named board.yaml", async () => {
    const { repo } = await recorded();
    await placeBoard(repo, boardYaml([MD]), "board/other.yaml");
    const { out } = capture();
    const m = await doRunBoardMeasure({ board: "board/other.yaml", json: true }, ctx(repo));
    expect(m.diff).toBeNull();
    expect(m.components.kind_changed).toBeNull();
    out.length = 0;
    await doRunBoardMeasure({ board: "board/other.yaml" }, ctx(repo));
    expect(out.join("\n")).toContain(
      "\n\nNo records are read for a declaration not named board.yaml.\n",
    );
  });

  it("records again, saying what moved in the cells, the observations and the measurement", async () => {
    const { repo, first } = await recorded();
    capture();
    const measured = await doRunBoardMeasure({ json: true }, ctx(repo));
    vi.restoreAllMocks();
    const { out } = capture();
    const result = await doRunBoardRecord(
      {},
      {
        ...ctx(repo),
        readInput: async () =>
          JSON.stringify(
            judgement(measured.digest, ["done", "done", "part"], {
              npm: { value: "0.65.0", observed_at: "2026-10-06", source: "registry" },
              site: { value: null, observed_at: "2026-10-06", source: "site", error: "timeout" },
            }),
          ),
      },
    );
    expect(result.diff).toMatchObject({
      against: first,
      cells: [
        { lane: "core", stage: "02", before: "part", after: "done" },
        { lane: "core", stage: "03", before: "none", after: "part" },
      ],
      observed: [
        { name: "npm", before: { value: "0.64.0" }, after: { value: "0.65.0" } },
        { name: "site", before: { value: "0.64.0" }, after: { value: null, error: "timeout" } },
      ],
    });
    expect(result.diff?.measure.values).toEqual(measured.diff?.values);
    const text = out.join("\n");
    expect(text).toContain(
      `Since the previous record ${first}:\n  core 02: part -> done\n  core 03: none -> part\n  observed npm: "0.64.0" -> "0.65.0"\n  observed site: "0.64.0" -> null (timeout)\n`,
    );
  });

  it("says in its text, not in its JSON, where the declaration changed since the previous record", async () => {
    const { repo, first } = await recorded();
    // The board of version 1 the record holds, read again as version 3 with
    // what the measurement holds changed (the title, a unit, a lane) and
    // what it does not (a stage's look, a lane's notes, the axis, an observation).
    await placeBoard(
      repo,
      JSON.stringify({
        board_version: 3,
        title: "Board v3",
        stages: { ...STAGES, "03": { meaning: "stage 03", look: ["the tests"] } },
        lanes: [{ id: "core", name: "Core", notes: ["mind it"] }],
        measures: [{ ...MD, unit: "docs", lane: ["core"] }],
        axis: { version: 2, review_due_days: 60 },
        effort: { start: "2026-04-28" },
        observe: [{ key: "npm", kind: "npm_version", package: "basou" }],
      }),
    );
    const { out } = capture();
    const m = await doRunBoardMeasure({ json: true }, ctx(repo));
    expect(Object.keys(m.diff ?? {})).toEqual(["against", "values", "methods", "added", "removed"]);
    expect(JSON.stringify(m.diff)).not.toContain("look");
    // What the measurement's diff shows of the declaration, which the text does not repeat.
    expect(m.diff?.values.map((v) => v.at)).toEqual(
      expect.arrayContaining(["board_version", "title", "measures.md.unit"]),
    );
    expect(m.diff?.added.map((v) => v.at)).toContain("measures.md.lane");
    out.length = 0;
    await doRunBoardMeasure({}, ctx(repo));
    const declared = [
      "  declaration stages.03.look: added",
      '  declaration lanes["core"].notes: added',
      "  declaration axis.version: changed",
      '  declaration observe["npm"]: added',
    ];
    const text = out.join("\n");
    expect(text).toContain(`Since the previous record ${first}:\n`);
    expect(text).toContain(`  title: "Board" -> "Board v3"\n`);
    expect(text).toContain(`${declared.join("\n")}\n\nRepos:`);
    expect(text.match(/^ {2}declaration /gm)).toHaveLength(declared.length);
    // The record says the same in its text, and nothing of it in its JSON.
    out.length = 0;
    const input = JSON.stringify(
      judgement(m.digest, ["done", "part"], {
        npm: { value: "1.0.0", observed_at: "2026-10-05", source: "registry" },
      }),
    );
    const dry = await doRunBoardRecord(
      { dryRun: true },
      { ...ctx(repo), readInput: async () => input },
    );
    expect(Object.keys(dry.diff ?? {})).toEqual(["against", "measure", "cells", "observed"]);
    expect(JSON.stringify(dry)).not.toContain("look");
    // After what moved in the measurement, as the last of what moved.
    expect(out.join("\n")).toContain(`  + measures.md.lane: ["core"]\n${declared.join("\n")}`);
    out.length = 0;
    await doRunBoardRecord(
      { dryRun: true, json: true },
      { ...ctx(repo), readInput: async () => input },
    );
    expect(out.join("\n")).not.toContain("declaration ");
    // With nothing else moved, the declaration alone is said, not "nothing
    // moved". The records are ignored, so a record written is no file more.
    await writeFile(join(repo, ".gitignore"), "board/records/\n.gitignore\n");
    const board = (look: string[], lanes: string[]) =>
      JSON.stringify({
        board_version: 3,
        title: "Board v3",
        stages: { ...STAGES, "03": { meaning: "stage 03", look } },
        lanes: lanes.map((id) => ({ id, name: id })),
        measures: [{ ...MD, unit: "docs", lane: ["core"] }],
        axis: { version: 2, review_due_days: 60 },
        effort: { start: "2026-04-28" },
        observe: [{ key: "npm", kind: "npm_version", package: "basou" }],
      });
    const both = (digest: string) =>
      JSON.stringify({
        ...judgement(digest, [], {
          npm: { value: "1.0.0", observed_at: "2026-10-05", source: "registry" },
        }),
        cells: ["core", "docs"].flatMap((lane) =>
          ["01", "02", "03", "04", "05", "06"].map((stage) => ({ lane, stage, state: "none" })),
        ),
      });
    await placeBoard(repo, board(["the tests"], ["core", "docs"]));
    const before = await doRunBoardMeasure({ json: true }, ctx(repo));
    await doRunBoardRecord({}, { ...ctx(repo), readInput: async () => both(before.digest) });
    await placeBoard(repo, board(["the tests", "the docs"], ["docs", "core"]));
    const after = await doRunBoardMeasure({ json: true }, ctx(repo));
    expect(after.diff).toMatchObject({ values: [], added: [], removed: [], methods: [] });
    const alone = "  declaration stages.03.look: changed\n  declaration lanes: the order changed";
    out.length = 0;
    await doRunBoardMeasure({}, ctx(repo));
    const only = out.join("\n");
    expect(only).toMatch(/Since the previous record [0-9A-Z]{26}:\n/);
    expect(only).toContain(`:\n${alone}\n\nRepos:`);
    expect(only).not.toContain("nothing moved");
    // The record says the same, the cells and the observations unmoved.
    out.length = 0;
    await doRunBoardRecord(
      { dryRun: true },
      { ...ctx(repo), readInput: async () => both(after.digest) },
    );
    const recordText = out.join("\n");
    expect(recordText).toMatch(/\nSince the previous record [0-9A-Z]{26}:\n/);
    expect(recordText.endsWith(`:\n${alone}`)).toBe(true);
    expect(recordText).not.toContain("nothing moved");
  });

  it("shows what a previous record holds with its control characters escaped", async () => {
    const { repo, first } = await recorded();
    const file = join(repo, "board", "records", `${first}.json`);
    const written = JSON.parse(await readFile(file, "utf8"));
    written.cells[1].state = `part${ESC}[31m`;
    written.measure.methods[`evil${ESC}[2J`] = 1;
    written.declaration.components[`app/evil${String.fromCodePoint(0x2028)}${ESC}[2J`] = {
      lane: "-",
      note: "n",
    };
    await writeFile(file, JSON.stringify(written));
    const { out } = capture();
    const m = await doRunBoardMeasure({ json: true }, ctx(repo));
    out.length = 0;
    await doRunBoardMeasure({}, ctx(repo));
    await doRunBoardRecord(
      { dryRun: true },
      {
        ...ctx(repo),
        readInput: async () => JSON.stringify(judgement(m.digest, ["done", "done"], {})),
      },
    );
    const text = out.join("\n");
    expect(text).not.toContain(ESC);
    expect(text).toContain("  core 02: part\\x1b[31m -> done\n");
    expect(text).toContain("methods changed: evil\\x1b[2J 1 -> none");
    expect(text).toContain('  declaration components["app/evil\\u2028\\u001b[2J"]: removed\n');
    expect(text).not.toContain(String.fromCodePoint(0x2028));
    // A declaration that is not an object is not compared, and says so.
    written.declaration = "none";
    await writeFile(file, JSON.stringify(written));
    out.length = 0;
    await doRunBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(
      "\n  declaration: not compared (the previous record holds no declaration basou can compare with)\n",
    );
  });

  it("records, saying the declaration was not compared, when the previous record's is too deep to compare", async () => {
    const { repo, first } = await recorded();
    const records = join(repo, "board", "records");
    const file = join(records, `${first}.json`);
    const written = JSON.parse(await readFile(file, "utf8"));
    written.declaration.lanes[0].notes = "DEEP";
    const depth = 100_000;
    const deep = `${"[".repeat(depth)}"x"${"]".repeat(depth)}`;
    await writeFile(file, JSON.stringify(written).replace('"DEEP"', deep));
    // The board declares the lane's notes, so the two are compared.
    const declared = JSON.parse(boardYaml([MD]));
    declared.lanes[0].notes = ["mind it"];
    await placeBoard(repo, JSON.stringify(declared));
    const notCompared =
      "  declaration: not compared (the previous record holds no declaration basou can compare with)";
    const { out } = capture();
    const m = await doRunBoardMeasure({ json: true }, ctx(repo));
    out.length = 0;
    await doRunBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(`${notCompared}\n`);
    const input = JSON.stringify(judgement(m.digest, ["done", "part"], {}));
    // The record is written and said to be, with its text.
    out.length = 0;
    const result = await doRunBoardRecord({}, { ...ctx(repo), readInput: async () => input });
    expect(result.record).not.toBeNull();
    expect(out.join("\n")).toContain(notCompared);
    expect(out.join("\n")).not.toContain("Nothing was written");
    expect(await readdir(records)).toHaveLength(2);
    expect(process.exitCode ?? 0).toBe(0);
    // And with --json, which holds none of it.
    await rm(join(records, `${result.record?.split("/").at(-1)}`));
    out.length = 0;
    const json = await doRunBoardRecord(
      { json: true },
      { ...ctx(repo), readInput: async () => input },
    );
    expect(json.record).not.toBeNull();
    expect(JSON.parse(out.join("\n")).record).toBe(json.record);
    expect(await readdir(records)).toHaveLength(2);
  });

  it("takes a record it cannot read as a gap, not as no record", async () => {
    const { repo, first } = await recorded();
    await writeFile(join(repo, "board", "records", `${first}.json`), "{ not json");
    // The record says why, in its text and as JSON, before anything else.
    capture();
    const measuredNow = await doRunBoardMeasure({ json: true }, ctx(repo));
    vi.restoreAllMocks();
    const said = capture();
    const result = await doRunBoardRecord(
      { dryRun: true },
      {
        ...ctx(repo),
        readInput: async () => JSON.stringify(judgement(measuredNow.digest, ["done"], {})),
      },
    );
    expect(result.diff).toBeNull();
    expect(result.not_found).toContainEqual({
      at: "diff",
      reason: `the record ${first} could not be read as JSON`,
    });
    const recordText = said.out.join("\n").split("\n");
    expect(recordText[1]).toBe(
      "The previous record could not be read, so nothing is compared with it.",
    );
    expect(recordText[2]).toMatch(/^The measurement recorded is not complete \(\d+\):$/);
    expect(recordText).toContain(`  diff: the record ${first} could not be read as JSON`);
    expect(said.out.join("\n")).not.toContain("not measured");
    vi.restoreAllMocks();
    const { out } = capture();
    const m = await doRunBoardMeasure({ json: true }, ctx(repo));
    expect(m.diff).toBeNull();
    expect(m.complete).toBe(false);
    expect(m.not_found).toContainEqual({
      at: "diff",
      reason: `the record ${first} could not be read as JSON`,
    });
    expect(process.exitCode).toBe(1);
    out.length = 0;
    await doRunBoardMeasure({}, ctx(repo));
    expect(out.join("\n")).toContain(
      "\n\nThe previous record could not be read (see Not measured).\n",
    );
    expect(out.join("\n")).toContain("Components:\n  0 found, 0 unacknowledged, gone not known\n");
  });

  it("passes over, and names on stderr, an entry of records/ named as a record that is not a regular file", async () => {
    const { repo, first } = await recorded();
    capture();
    const before = await doRunBoardMeasure({ json: true }, ctx(repo));
    const exitBefore = process.exitCode ?? 0;
    vi.restoreAllMocks();
    // Named as records after the last one: a directory, and a link to a record.
    const records = join(repo, "board", "records");
    const dir = "7ZZZZZZZZZZZZZZZZZZZZZZZZY";
    const link = "7ZZZZZZZZZZZZZZZZZZZZZZZZZ";
    await mkdir(join(records, `${dir}.json`));
    await symlink(join(records, `${first}.json`), join(records, `${link}.json`));
    const said = (name: string) =>
      `basou: records/${name}.json beside the board is not a regular file (a symlink, a directory or another kind of entry), so it is passed over and not read as a record.`;

    const { err } = capture();
    const m = await doRunBoardMeasure({ json: true }, ctx(repo));
    // Neither is the previous record, nor one that cannot be read.
    expect(m.diff?.against).toBe(first);
    expect(m.not_found).toEqual(before.not_found);
    expect(process.exitCode ?? 0).toBe(exitBefore);
    expect(err).toEqual([said(dir), said(link)]);

    err.length = 0;
    const result = await doRunBoardRecord(
      { dryRun: true },
      {
        ...ctx(repo),
        readInput: async () => JSON.stringify(judgement(m.digest, ["done"], {})),
      },
    );
    expect(result.diff?.against).toBe(first);
    expect(err).toEqual([said(dir), said(link)]);

    vi.restoreAllMocks();
    const guided = capture();
    await doRunBoardGuide({}, { ...ctx(repo), basouCommand: "basou-under-test" });
    expect(guided.out.join("\n")).toContain(
      `- Records: board/records/, 1 record; the last is ${first},`,
    );
    expect(guided.err).toEqual([said(dir), said(link)]);
  });

  it("counts no record in a records/ that is a link, as no reader of the records reads one", async () => {
    const { repo } = await recorded();
    const board = join(repo, "board");
    await rename(join(board, "records"), join(board, "records-real"));
    await symlink(join(board, "records-real"), join(board, "records"));
    const { out } = capture();
    await doRunBoardGuide({}, { ...ctx(repo), basouCommand: "basou-under-test" });
    expect(out.join("\n")).toContain(
      "- Records: board/records/, 0 records; the last cannot be read (the records/ beside the board is not a directory (a symlink or a file))",
    );
  });

  it("reads a previous record holding values this basou does not know, and says them as written", async () => {
    const { repo, first } = await recorded(async (at) => {
      await writeFile(join(at, "package.json"), "{}\n");
    });
    const key = basename(repo);
    // What a later basou may write: a state, a trigger and a kind of its own,
    // a built-in section and a field this basou does not know.
    const path = join(repo, "board", "records", `${first}.json`);
    const held = JSON.parse(await readFile(path, "utf8"));
    expect(held.measure.components.found[key].kinds).toEqual(["manifest"]);
    held.cells[0].state = "part_verified";
    held.axis_review = { triggers: ["f"], summary: "a trigger of a later basou" };
    held.measure.methods.newsection = 1;
    held.measure.newsection = { value: 1 };
    held.measure.components.found[key].kinds = ["manifest", "newkind"];
    held.later_field = { kept: true };
    await writeFile(path, JSON.stringify(held, null, 2));

    capture();
    const m = await doRunBoardMeasure({ json: true, model: "Claude Opus 5.5" }, ctx(repo));
    expect(m.diff?.against).toBe(first);
    expect(m.not_found.filter((n) => n.at === "diff" || n.at.startsWith("axis"))).toEqual([]);
    // The review it holds is the last review, whatever its triggers.
    expect(m.axis.last_review).toMatchObject({ from: "record", record: first });
    // A section it has and this basou does not is a method that moved (e).
    expect(m.diff?.methods).toContainEqual({ section: "newsection", before: 1, after: null });
    expect(m.axis.reasons.map((r) => r.trigger)).toContain("e");
    // A kind it found that this basou does not give is a change of kinds (a).
    expect(m.components.kind_changed).toEqual([
      { key, before: ["manifest", "newkind"], after: ["manifest"] },
    ]);
    vi.restoreAllMocks();

    const { out } = capture();
    const result = await doRunBoardRecord(
      { dryRun: true },
      {
        ...ctx(repo),
        readInput: async () => JSON.stringify(judgement(m.digest, ["done", "part"], {})),
      },
    );
    expect(result.diff?.cells).toContainEqual({
      lane: "core",
      stage: "01",
      before: "part_verified",
      after: "done",
    });
    expect(out.join("\n")).toContain("\n  core 01: part_verified -> done\n");
  });
});

describe("basou board guide", () => {
  const guideCtx = (repo: string) => ({ ...ctx(repo), basouCommand: "basou-under-test" });

  // Every path under a directory with, for a file, its size, modification
  // time and content.
  async function tree(dir: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        out[path] = "dir";
        Object.assign(out, await tree(path));
      } else {
        const s = await stat(path, { bigint: true });
        out[path] = `${s.size}:${s.mtimeNs}:${createHash("sha256")
          .update(await readFile(path))
          .digest("hex")}`;
      }
    }
    return out;
  }

  it("prints the steps for the board declared, with its last record, and writes nothing", async () => {
    const repo = await workspace([
      { path: ".", visibility: "private", language: "ja" },
      { path: "../elsewhere" },
    ]);
    const board = JSON.parse(boardYaml([MD]));
    board.board_version = 2;
    board.observe = [{ key: "npm_cli", kind: "npm_version", package: "@scope/cli" }];
    await placeBoard(repo, JSON.stringify(board));
    await mkdir(join(repo, "board", "records"));
    const id = "01M4A00000000000000000000A";
    await writeFile(
      join(repo, "board", "records", `${id}.json`),
      JSON.stringify({
        record_version: 1,
        recorded_at: "2026-10-07T00:00:00.000Z",
        measure: { methods: {}, components: { found: null } },
        observed: {},
        cells: [{ lane: "core", stage: "01", state: "done" }],
        judged_by: { model: "Claude Opus 5.5", self_reported: true },
        axis_review: null,
      }),
    );
    const before = await tree(repo);
    const { out } = capture();
    const guide = await doRunBoardGuide({}, guideCtx(repo));
    expect(out.join("\n")).toBe(guide.trimEnd());
    expect(guide).toContain(`- Workspace (its own repo): ${repo}`);
    expect(guide).toContain(`board/records/, 1 record; the last is ${id}`);
    expect(guide).toContain("in Japanese (ja)");
    expect(guide).toContain("`basou-under-test` printed this");
    expect(guide).toContain("npm view '@scope/cli' version");
    expect(guide).toContain("for d in '../elsewhere'; do");
    expect(guide).toContain('{"lane":"core","stage":"01","state":"","previous":{"state":"done"}}');
    expect(await tree(repo)).toEqual(before);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("names the build that printed the guide, and none for a basou without a build stamp", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, boardYaml([MD]));
    capture();
    const built = await doRunBoardGuide({}, { ...guideCtx(repo), basouBuild: "feedbee" });
    expect(built).toContain(
      `Where \`basou --version\` prints version ${BASOU_CLI_VERSION}, build feedbee,`,
    );
    capture();
    // Tests run from the source, which has no build stamp.
    const unstamped = await doRunBoardGuide({}, guideCtx(repo));
    expect(unstamped).toContain(
      `Where \`basou --version\` prints version ${BASOU_CLI_VERSION} (source),`,
    );
  });

  it("says how to declare a board when there is none", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    const { out } = capture();
    await runBoardGuide({}, guideCtx(repo));
    expect(out.join("\n")).toContain("## No board is declared yet");
    expect(process.exitCode ?? 0).toBe(0);
    await expect(readdir(join(repo, "board"))).rejects.toThrow();
  });

  it("refuses a workspace whose own repo is not declared private", async () => {
    const repo = await workspace([{ path: ".", visibility: "public" }]);
    await placeBoard(repo, boardYaml([]));
    const { out, err } = capture();
    await runBoardGuide({}, guideCtx(repo));
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain(
      "The board is kept at board/board.yaml only in a workspace whose manifest declares its own repo (path: .) private",
    );
    expect(process.exitCode).toBe(1);
  });

  it("refuses a repo path holding a control character, which its commands would carry", async () => {
    const repo = await workspace([
      { path: ".", visibility: "private" },
      { path: `../o${String.fromCharCode(27)}[31mther` },
    ]);
    await placeBoard(repo, boardYaml([]));
    const { out, err } = capture();
    await runBoardGuide({}, guideCtx(repo));
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain(
      "The workspace's path, or a repo path the manifest declares, holds a control character",
    );
    expect(process.exitCode).toBe(1);
  });

  it("does not refuse a repo path holding a zero-width character, which a quoted word carries", async () => {
    const zw = `../o${String.fromCharCode(0x200c)}th${String.fromCharCode(0x200d)}er`;
    const repo = await workspace([{ path: ".", visibility: "private" }, { path: zw }]);
    await placeBoard(repo, boardYaml([]));
    const { err } = capture();
    await runBoardGuide({}, guideCtx(repo));
    expect(err.join("\n")).not.toContain("holds a control character");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("refuses a board.yaml that is a link to nothing, as init would not replace it", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await mkdir(join(repo, "board"));
    await symlink(join(repo, "nowhere.yaml"), join(repo, "board", "board.yaml"));
    const { out, err } = capture();
    await runBoardGuide({}, guideCtx(repo));
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain(
      "board/board.yaml is there but cannot be read (a link to nothing?)",
    );
    expect(process.exitCode).toBe(1);
  });

  it("refuses a declaration that does not read, listing why", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, JSON.stringify({ ...JSON.parse(boardYaml([])), title: "" }));
    const { out, err } = capture();
    await runBoardGuide({}, guideCtx(repo));
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain(
      "board/board.yaml is not a valid board declaration, so there are no steps to print until it reads",
    );
    expect(err.join("\n")).toContain("  - title: must be a non-empty string");
    expect(process.exitCode).toBe(1);
  });
});

describe("basou board init", () => {
  it("prints a board that reads under the workspace's manifest, and writes nothing", async () => {
    const repo = await workspace([
      { path: ".", visibility: "private", language: "en" },
      { path: "../elsewhere" },
    ]);
    const before = await readdir(repo);
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    });
    const text = await doRunBoardInit({}, ctx(repo));
    expect(out.join("")).toBe(text);
    const parsed = parseBoardDeclaration(text, { manifestRepoPaths: [".", "../elsewhere"] });
    if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
    expect(parsed.declaration.title).toBe("board-ws progress board");
    expect(parsed.declaration.board_version).toBe(4);
    // No session yet: the effort starts today.
    expect(parsed.declaration.effort.start).toBe(
      new Intl.DateTimeFormat("en-CA", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(NOW),
    );
    expect(await readdir(repo)).toEqual(before);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("writes its words in the language the manifest declares for the workspace's own repo", async () => {
    const repo = await workspace([{ path: ".", visibility: "private", language: "ja" }]);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const text = await doRunBoardInit({}, ctx(repo));
    const parsed = parseBoardDeclaration(text, { manifestRepoPaths: ["."] });
    if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
    expect(parsed.declaration.title).toBe(
      boardInitStrings("ja").title.replace("{name}", "board-ws"),
    );
  });

  it("says to save it through a file of its own in board/, and only where no board is", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "basou-board-init-save-")));
    try {
      const bin = join(dir, "bin");
      await mkdir(bin);
      await writeFile(join(bin, "basou"), "#!/bin/sh\necho 'title: printed'\n", { mode: 0o755 });
      const run = () =>
        promisify(execFile)("sh", ["-c", `${INIT_SAVE}; echo "exit=$?"`], {
          cwd: dir,
          env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
        });
      expect((await run()).stdout).toBe("exit=0\n");
      expect(await readFile(join(dir, "board", "board.yaml"), "utf8")).toBe("title: printed\n");
      await writeFile(join(dir, "board", "board.yaml"), "title: mine\n");
      expect((await run()).stdout).toBe("exit=1\n");
      expect(await readFile(join(dir, "board", "board.yaml"), "utf8")).toBe("title: mine\n");
      expect(await readdir(join(dir, "board"))).toEqual(["board.yaml"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("runs only from the top of the workspace's own repo, where the save writes", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await mkdir(join(repo, "docs"));
    const write = vi.spyOn(process.stdout, "write");
    const { err } = capture();
    await runBoardInit({}, { ...ctx(repo), cwd: join(repo, "docs") });
    expect(write).not.toHaveBeenCalled();
    expect(err.join("\n")).toContain(
      "Run basou board init from the top of the workspace's own repo, where its .basou/ is",
    );
    expect(process.exitCode).toBe(1);
  });

  it("leaves out a time zone a board cannot declare, and says when the start is not the first session's", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    const resolved = Intl.DateTimeFormat.prototype.resolvedOptions;
    const zoneIs = (name: string | undefined) =>
      vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (
        this: Intl.DateTimeFormat,
      ) {
        return { ...resolved.call(this), timeZone: name as string };
      });
    // Some Node versions take an offset as a zone, and name the host's zone so
    // under TZ=GMT; older ones refuse it, and the host's zone then has no name.
    const takesOffset = (() => {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: "+00:00" });
        return true;
      } catch {
        return false;
      }
    })();
    const unnamed = "no name, so effort.start is today in UTC and effort.time_zone is left out";
    for (const [zone, said] of [
      [
        "+00:00",
        takesOffset ? "no name a board can declare, so effort.time_zone is left out" : unnamed,
      ],
      [undefined, unnamed],
    ] as const) {
      const spy = zoneIs(zone);
      const out: string[] = [];
      vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
        out.push(String(chunk));
        return true;
      });
      const { err } = capture();
      try {
        const text = await doRunBoardInit({}, ctx(repo));
        expect(err.join("\n")).toContain(said);
        const parsed = parseBoardDeclaration(text, { manifestRepoPaths: ["."] });
        if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
        expect(parsed.declaration.effort.time_zone).toBeUndefined();
        expect(text.includes(boardInitStrings("en").comments.effortToday)).toBe(
          zone === undefined || !takesOffset,
        );
      } finally {
        spy.mockRestore();
        vi.restoreAllMocks();
      }
    }
  });

  it("says when the sessions could not be read, so the start is today", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    const sessions = join(repo, ".basou", "sessions", "ses_01HXABCDEF1234567890ABCS01");
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, "session.yaml"), "session: [broken]\n");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const { err } = capture();
    await doRunBoardInit({}, ctx(repo));
    expect(err.join("\n")).toContain(
      "basou: the sessions could not be read, so effort.start is today; set it to the day the work began.",
    );
  });

  it("refuses, printing nothing, where a board is already declared", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await placeBoard(repo, boardYaml([]));
    const write = vi.spyOn(process.stdout, "write");
    const { err } = capture();
    await runBoardInit({}, ctx(repo));
    expect(write).not.toHaveBeenCalled();
    expect(err.join("\n")).toContain(
      "board/board.yaml is already there, so there is no board to start",
    );
    expect(process.exitCode).toBe(1);
    expect(await readFile(join(repo, "board", "board.yaml"), "utf8")).toBe(boardYaml([]));
  });

  it("refuses a workspace whose own repo is not declared private", async () => {
    const repo = await workspace([{ path: "." }]);
    const write = vi.spyOn(process.stdout, "write");
    const { err } = capture();
    await runBoardInit({}, ctx(repo));
    expect(write).not.toHaveBeenCalled();
    expect(err.join("\n")).toContain(
      "The board is kept at board/board.yaml only in a workspace whose manifest declares its own repo (path: .) private",
    );
    expect(process.exitCode).toBe(1);
  });
});

describe("measureLiveBoard: the board page's measurement with no board", () => {
  // A Claude Code transcript of the workspace that was never imported, beside
  // it where ctx() points the dry run of an import.
  async function neverImported(repo: string): Promise<void> {
    const projectDir = join(ctx(repo).claudeProjectsDir, repo.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      join(projectDir, "sess-1.jsonl"),
      [
        {
          type: "user",
          timestamp: "2026-10-01T00:00:00.000Z",
          cwd: repo,
          sessionId: "sess-1",
          message: { role: "user", content: [{ type: "text", text: "go" }] },
        },
        {
          type: "assistant",
          timestamp: "2026-10-01T00:00:01.000Z",
          cwd: repo,
          message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join("\n"),
    );
  }

  // Every path under a directory with, for a file, its size, modification
  // time and content.
  async function snapshot(dir: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        out[path] = "dir";
        Object.assign(out, await snapshot(path));
      } else {
        const s = await stat(path, { bigint: true });
        const sha = createHash("sha256")
          .update(await readFile(path))
          .digest("hex");
        out[path] = `${s.size}:${s.mtimeNs}:${sha}`;
      }
    }
    return out;
  }

  it("writes nothing, the dry run of an import included", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await neverImported(repo);
    const before = await snapshot(repo);
    const m = await measureLiveBoard(repo, ctx(repo));
    expect(m.freshness.unimported).toEqual({ new: 1, updated: 0, unverifiable: 0 });
    expect(m.freshness.newest_session_at).toBeNull();
    expect(await snapshot(repo)).toEqual(before);
  });

  it("counts the same when dry runs of an import are started at once", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await neverImported(repo);
    const context = ctx(repo);
    const args = {
      ctx: {
        cwd: repo,
        claudeProjectsDir: context.claudeProjectsDir,
        codexSessionsDir: context.codexSessionsDir,
      },
      paths: basouPaths(repo),
      nowIso: NOW.toISOString(),
    };
    const log = console.log;
    const error = console.error;
    const [live, ...probes] = await Promise.all([
      measureLiveBoard(repo, context),
      ...[1, 2, 3].map(() => probeStaleness(args)),
    ]);
    expect(live?.freshness.unimported).toEqual({ new: 1, updated: 0, unverifiable: 0 });
    for (const probe of probes) {
      expect(probe).toEqual({ newSessions: 1, updatedSessions: 0, unverifiableSessions: 0 });
    }
    // Each capture put the console back as it found it.
    expect(console.log).toBe(log);
    expect(console.error).toBe(error);
  });

  it("measures the repos the manifest declares, with no declaration and no board.yaml", async () => {
    const repo = await workspace([
      { path: ".", visibility: "public" },
      { path: "../elsewhere", visibility: "private" },
    ]);
    const m = await measureLiveBoard(repo, ctx(repo));
    expect(m.repos.map((r) => r.path)).toEqual([".", "../elsewhere"]);
    expect(m.not_found.map((n) => n.at)).toContain("repos[../elsewhere]");
    expect(m.measured_at).toBe(NOW.toISOString());
    // The dry run of an import ran, over the logs beside the workspace.
    expect(m.freshness.unimported).toEqual({ new: 0, updated: 0, unverifiable: 0 });
  });

  it("measures the workspace's own repo when the manifest declares none", async () => {
    const repo = await workspace();
    const m = await measureLiveBoard(repo, ctx(repo));
    expect(m.repos.map((r) => r.path)).toEqual(["."]);
    expect(m.not_found.map((n) => n.at)).not.toContain("repos");
  });

  it("measures the workspace's own repo, and says why, when the manifest cannot be read", async () => {
    const repo = await workspace([{ path: ".", visibility: "private" }]);
    await writeFile(join(repo, ".basou", "manifest.yaml"), "repos: [: broken\n");
    const m = await measureLiveBoard(repo, ctx(repo));
    expect(m.repos.map((r) => r.path)).toEqual(["."]);
    expect(m.complete).toBe(false);
    expect(m.not_found[0]).toEqual({
      at: "repos",
      reason: "the manifest could not be read, so only the workspace's own repo was measured",
    });
  });
});
