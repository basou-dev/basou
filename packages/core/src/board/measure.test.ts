import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { chainEvents } from "../events/chain.js";
import type { Event } from "../schemas/event.schema.js";
import { type BasouPaths, ensureBasouDirectory } from "../storage/basou-dir.js";
import {
  type BoardDeclaration,
  type BoardDeclarationSnapshot,
  boardDeclarationSnapshot,
  parseBoardDeclaration,
} from "./declaration.js";
import { type BoardMeasurement, boardDigest, measureBoard } from "./measure.js";
import type { BoardPreviousRecords, ReadBoardRecord } from "./previous.js";

const NULL_CONFIG = process.platform === "win32" ? "\\\\.\\nul" : "/dev/null";
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: NULL_CONFIG, GIT_CONFIG_SYSTEM: NULL_CONFIG };
const NOW = new Date("2026-10-05T03:00:00.000Z");
const WITH = { basou: "0.0.0-test", build: null };
const WS = "ws_01HXABCDEF1234567890ABCDEF";
const SES = (s: string): string => `ses_01HXABCDEF1234567890ABC${s}`;
const EVT = (s: string): string => `evt_01HXABCDEF1234567890ABC${s}`;
const DEC = (s: string): string => `decision_01HXABCDEF1234567890ABC${s}`;
const TASK = (s: string): string => `task_01HXABCDEF1234567890ABC${s}`;
// Where the portfolio config is read from: absent unless a test writes it, so
// that no test reads the portfolio of the host it runs on.
const PORTFOLIO = (): string => join(root, "portfolio.yaml");
// A dry run of an import that finds nothing to import, in place of the one
// the CLI passes, which reads the host's native logs.
const NOTHING_TO_IMPORT = async () => ({
  newSessions: 0,
  updatedSessions: 0,
  unverifiableSessions: 0,
});

let root: string;
let paths: BasouPaths;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "basou-board-measure-"));
  paths = await ensureBasouDirectory(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, env: GIT_ENV, encoding: "utf8" });
}

// A repository `name` under the root with `committed` files on main, then
// `worktree` files written but not committed.
async function repo(
  name: string,
  committed: Record<string, string>,
  worktree: Record<string, string> = {},
): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "test");
  for (const [path, body] of Object.entries(committed)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), body);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "initial");
  for (const [path, body] of Object.entries(worktree)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), body);
  }
  return dir;
}

const STAGES = Object.fromEntries(
  ["01", "02", "03", "04", "05", "06"].map((id) => [id, { meaning: `stage ${id}` }]),
);

function declare(
  measures: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
  repos: readonly string[] = ["app"],
): BoardDeclaration {
  const text = stringify({
    board_version: 1,
    title: "Test board",
    stages: STAGES,
    lanes: [{ id: "core", name: "Core" }],
    measures,
    axis: { version: 1, review_due_days: 60 },
    // A declared zone, so that no test's days depend on the host's.
    effort: { start: "2026-04-28", time_zone: "UTC" },
    ...extra,
  });
  const result = parseBoardDeclaration(text, { manifestRepoPaths: repos });
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.declaration;
}

function measure(
  declaration: BoardDeclaration,
  now: Date = NOW,
  repos: readonly string[] = [],
): Promise<BoardMeasurement> {
  return measureBoard({
    declaration,
    root,
    repos,
    paths,
    now,
    measuredWith: WITH,
    portfolioConfigPath: PORTFOLIO(),
    probeImports: NOTHING_TO_IMPORT,
  });
}

function measured(m: BoardMeasurement, id: string): unknown {
  return m.measures[id]?.value;
}

describe("measureBoard: files in the working tree and at a revision", () => {
  beforeEach(async () => {
    const dir = await repo(
      "app",
      {
        ".gitignore": "dist/\n",
        "README.md": "# app\n",
        "src/a.ts": "one\ntwo\n",
        "src/b.ts": "one\ntwo\nthree", // no newline at the end
        "src/a.test.ts": "test\n",
        "src/old.ts": "gone\n",
        "src/lib/c.ts": "x\r\ny\r\n",
      },
      { "src/new.ts": "fresh\n", "dist/out.ts": "built\n" },
    );
    await unlink(join(dir, "src/old.ts")); // tracked, deleted from the working tree
  });

  it("counts tracked and untracked files on disk, not ignored or deleted ones", async () => {
    const m = await measure(
      declare([
        {
          id: "ts",
          kind: "file_count",
          repo: "app",
          include: ["**/*.ts"],
          exclude: ["**/*.test.ts"],
          unit: "files",
        },
        {
          id: "ts_main",
          kind: "file_count",
          repo: "app",
          include: ["**/*.ts"],
          exclude: ["**/*.test.ts"],
          at: "main",
          unit: "files",
        },
      ]),
    );
    // a, b, lib/c, new — dist/out.ts is ignored and old.ts is deleted.
    expect(measured(m, "ts")).toBe(4);
    // a, b, lib/c, old — new.ts was never committed.
    expect(measured(m, "ts_main")).toBe(4);
    expect(m.complete).toBe(true);
    expect(m.not_found).toEqual([]);
  });

  it("reads several files at a revision, and matches the end of a CRLF line", async () => {
    const m = await measure(
      declare([
        {
          id: "lines_main",
          kind: "line_count",
          repo: "app",
          include: ["src/*.ts", "src/lib/*.ts"],
          exclude: ["**/*.test.ts"],
          at: "main",
          unit: "lines",
        },
        {
          id: "ends_main",
          kind: "match_count",
          repo: "app",
          include: ["src/*.ts", "src/lib/*.ts"],
          pattern: "^(two|y|gone)$",
          at: "main",
          unit: "lines",
        },
      ]),
    );
    // a 2 + b 3 + old 1 + lib/c 2, read in one batch at main.
    expect(measured(m, "lines_main")).toBe(8);
    // "two" in a and b, "gone" in old, "y" in lib/c once its \r is dropped.
    expect(measured(m, "ends_main")).toBe(4);
  });

  it("counts a last line with no newline, and a CRLF line once", async () => {
    const m = await measure(
      declare([
        {
          id: "lines",
          kind: "line_count",
          repo: "app",
          include: ["src/*.ts", "src/lib/*.ts"],
          exclude: ["**/*.test.ts"],
          unit: "lines",
        },
        {
          id: "lines_main",
          kind: "line_count",
          repo: "app",
          include: ["src/b.ts"],
          at: "main",
          unit: "lines",
        },
      ]),
    );
    // a 2 + b 3 + new 1 + lib/c 2
    expect(measured(m, "lines")).toBe(8);
    expect(measured(m, "lines_main")).toBe(3);
  });

  it("counts the directories at a depth that hold a counted file", async () => {
    const m = await measure(
      declare([
        { id: "dirs", kind: "dir_count", repo: "app", path: ".", depth: 1, unit: "dirs" },
        { id: "src_dirs", kind: "dir_count", repo: "app", path: "src", depth: 1, unit: "dirs" },
        {
          id: "test_dirs",
          kind: "dir_count",
          repo: "app",
          path: ".",
          depth: 1,
          include: ["**/*.test.ts"],
          unit: "dirs",
        },
      ]),
    );
    expect(measured(m, "dirs")).toBe(1); // src (dist is ignored)
    expect(measured(m, "src_dirs")).toBe(1); // lib
    expect(measured(m, "test_dirs")).toBe(1);
  });

  it("reports what is not there instead of counting zero", async () => {
    const m = await measure(
      declare(
        [
          { id: "no_repo", kind: "file_count", repo: "gone", include: ["*"], unit: "files" },
          {
            id: "no_rev",
            kind: "file_count",
            repo: "app",
            include: ["*"],
            at: "nope",
            unit: "files",
          },
          {
            id: "no_file",
            kind: "match_count",
            repo: "app",
            include: ["CHANGELOG.md"],
            pattern: "^- ",
            unit: "entries",
          },
          { id: "no_dir", kind: "file_count", repo: "app", include: ["lib/*.ts"], unit: "files" },
          {
            id: "no_path",
            kind: "dir_count",
            repo: "app",
            path: "packages",
            depth: 1,
            unit: "dirs",
          },
          { id: "zero", kind: "file_count", repo: "app", include: ["src/*.md"], unit: "files" },
        ],
        {},
        ["app", "gone"],
      ),
    );
    expect(m.measures).toMatchObject({
      no_repo: { value: null },
      no_rev: { value: null },
      no_file: { value: null },
      no_dir: { value: null },
      no_path: { value: null },
      zero: { value: 0 },
    });
    expect(m.complete).toBe(false);
    expect(m.not_found).toEqual([
      { at: "measures.no_repo", reason: "the repo 'gone' is not on disk" },
      { at: "measures.no_rev", reason: "the repo 'app' (at 'nope') has no revision 'nope'" },
      { at: "measures.no_file", reason: "'CHANGELOG.md' matches no file in the working tree" },
      { at: "measures.no_dir", reason: "nothing is under 'lib' in the working tree" },
      { at: "measures.no_path", reason: "nothing is under 'packages' in the working tree" },
    ]);
  });

  it("reports a directory that is not a repository, or not the root of one", async () => {
    await mkdir(join(root, "plain"));
    const m = await measure(
      declare(
        [
          { id: "plain", kind: "file_count", repo: "plain", include: ["*"], unit: "files" },
          { id: "inner", kind: "file_count", repo: "app/src", include: ["*"], unit: "files" },
        ],
        {},
        ["plain", "app/src"],
      ),
    );
    expect(m.not_found).toEqual([
      { at: "measures.plain", reason: "the repo 'plain' is not a git repository" },
      {
        at: "measures.inner",
        reason: "the repo 'app/src' is inside a git repository but is not its root",
      },
    ]);
  });
});

describe("measureBoard: lines that match", () => {
  beforeEach(async () => {
    await repo("app", {
      "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n- one\n- two\n\n## 0.2.0\n\n- old\n",
      "RELEASED.md": "# Changelog\n\n## 0.2.0\n\n- old\n",
      "notes/a.md": "- x\n- y\n",
      "notes/b.md": "- z\n",
    });
  });

  it("counts the lines of a section, between its start and the next end", async () => {
    const section = { start: "^## Unreleased", end: "^## ", on_missing: "zero" };
    const m = await measure(
      declare([
        {
          id: "unreleased",
          kind: "match_count",
          repo: "app",
          include: ["CHANGELOG.md"],
          pattern: "^- ",
          section,
          unit: "entries",
        },
        {
          id: "none_yet",
          kind: "match_count",
          repo: "app",
          include: ["RELEASED.md"],
          pattern: "^- ",
          section,
          unit: "entries",
        },
        {
          id: "all",
          kind: "match_count",
          repo: "app",
          include: ["notes/*.md"],
          pattern: "^- ",
          unit: "entries",
        },
      ]),
    );
    expect(measured(m, "unreleased")).toBe(2);
    expect(measured(m, "none_yet")).toBe(0); // on_missing: zero
    expect(measured(m, "all")).toBe(3);
    expect(m.complete).toBe(true);
  });

  it("reports a section that is not there when on_missing is null", async () => {
    const m = await measure(
      declare([
        {
          id: "strict",
          kind: "match_count",
          repo: "app",
          include: ["RELEASED.md"],
          pattern: "^- ",
          section: { start: "^## Unreleased", on_missing: null },
          unit: "entries",
        },
      ]),
    );
    expect(m.not_found).toEqual([
      { at: "measures.strict", reason: "no line of 'RELEASED.md' matches the section start" },
    ]);
  });

  it("takes the group of the first matching line, and reports a pattern that matches nothing", async () => {
    const m = await measure(
      declare([
        {
          id: "latest",
          kind: "regex_capture",
          repo: "app",
          file: "CHANGELOG.md",
          pattern: "^## ([0-9][^ ]*)",
          unit: "version",
        },
        {
          id: "whole",
          kind: "regex_capture",
          repo: "app",
          file: "CHANGELOG.md",
          pattern: "^## U\\w+",
          group: 0,
          unit: "heading",
        },
        {
          id: "absent",
          kind: "regex_capture",
          repo: "app",
          file: "CHANGELOG.md",
          pattern: "^### (.*)",
          unit: "x",
        },
        {
          id: "optional",
          kind: "regex_capture",
          repo: "app",
          file: "CHANGELOG.md",
          pattern: "^## (x)?Unreleased",
          unit: "x",
        },
        {
          id: "in_section",
          kind: "regex_capture",
          repo: "app",
          file: "CHANGELOG.md",
          pattern: "^- (.*)",
          section: { start: "^## 0\\.2\\.0", on_missing: null },
          unit: "entry",
        },
      ]),
    );
    expect(measured(m, "latest")).toBe("0.2.0");
    expect(measured(m, "whole")).toBe("## Unreleased");
    expect(measured(m, "in_section")).toBe("old");
    expect(m.not_found).toEqual([
      { at: "measures.absent", reason: "no line of 'CHANGELOG.md' matches the pattern" },
      {
        at: "measures.optional",
        reason: "group 1 took no part in the first match in 'CHANGELOG.md'",
      },
    ]);
  });
});

describe("measureBoard: JSON", () => {
  beforeEach(async () => {
    await repo("app", {
      "tilde.json": JSON.stringify({ "~1": [1, 2], "/": [1] }),
      "package.json": JSON.stringify({
        files: ["dist", "README.md"],
        bin: { a: "x", b: "y" },
        name: "app",
        "a/b": [1],
      }),
      "bad.json": "{ not json",
      "bom.json": "\uFEFF[1, 2, 3]",
    });
  });

  it("counts the entries of the array or object a pointer names", async () => {
    const m = await measure(
      declare([
        {
          id: "files",
          kind: "json_length",
          repo: "app",
          file: "package.json",
          pointer: "/files",
          unit: "items",
        },
        {
          id: "bin",
          kind: "json_length",
          repo: "app",
          file: "package.json",
          pointer: "/bin",
          unit: "items",
        },
        {
          id: "root",
          kind: "json_length",
          repo: "app",
          file: "package.json",
          pointer: "",
          unit: "keys",
        },
        {
          id: "escaped",
          kind: "json_length",
          repo: "app",
          file: "package.json",
          pointer: "/a~1b",
          unit: "items",
        },
        {
          id: "tilde",
          kind: "json_length",
          repo: "app",
          file: "tilde.json",
          pointer: "/~01",
          unit: "items",
        },
        {
          id: "bom",
          kind: "json_length",
          repo: "app",
          file: "bom.json",
          pointer: "",
          unit: "items",
        },
      ]),
    );
    expect(m.measures).toMatchObject({
      files: { value: 2 },
      bin: { value: 2 },
      root: { value: 4 },
      escaped: { value: 1 },
      tilde: { value: 2 },
      bom: { value: 3 },
    });
  });

  it("reports a pointer at nothing, at a scalar, a file that is not JSON or not there", async () => {
    const m = await measure(
      declare([
        {
          id: "nothing",
          kind: "json_length",
          repo: "app",
          file: "package.json",
          pointer: "/nope",
          unit: "x",
        },
        {
          id: "index",
          kind: "json_length",
          repo: "app",
          file: "package.json",
          pointer: "/files/01",
          unit: "x",
        },
        {
          id: "scalar",
          kind: "json_length",
          repo: "app",
          file: "package.json",
          pointer: "/name",
          unit: "x",
        },
        { id: "bad", kind: "json_length", repo: "app", file: "bad.json", pointer: "", unit: "x" },
        {
          id: "missing",
          kind: "json_length",
          repo: "app",
          file: "none.json",
          pointer: "",
          unit: "x",
        },
      ]),
    );
    expect(m.not_found).toEqual([
      { at: "measures.nothing", reason: "'/nope' points at nothing in 'package.json'" },
      { at: "measures.index", reason: "'/files/01' points at nothing in 'package.json'" },
      { at: "measures.scalar", reason: "'/name' in 'package.json' is not an array or an object" },
      { at: "measures.bad", reason: "'bad.json' is not valid JSON in the working tree" },
      { at: "measures.missing", reason: "'none.json' is not a file in the working tree" },
    ]);
  });
});

describe.skipIf(process.platform === "win32")("measureBoard: symlinks", () => {
  it("follows a symlink inside the repository and refuses one that leaves it", async () => {
    const dir = await repo("app", { "docs/real.md": "a\nb\n" });
    await writeFile(join(root, "secret.md"), "s\n");
    await symlink("real.md", join(dir, "docs/inside.md"));
    await symlink("../../secret.md", join(dir, "docs/outside.md"));
    await symlink("missing.md", join(dir, "docs/dangling.md"));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "links");
    const m = await measure(
      declare([
        {
          id: "inside",
          kind: "line_count",
          repo: "app",
          include: ["docs/inside.md"],
          unit: "lines",
        },
        {
          id: "inside_main",
          kind: "line_count",
          repo: "app",
          include: ["docs/inside.md"],
          at: "main",
          unit: "lines",
        },
        { id: "both", kind: "file_count", repo: "app", include: ["docs/*.md"], unit: "files" },
        {
          id: "both_main",
          kind: "file_count",
          repo: "app",
          include: ["docs/*.md"],
          at: "main",
          unit: "files",
        },
        {
          id: "real_only",
          kind: "file_count",
          repo: "app",
          include: ["docs/*.md"],
          exclude: ["docs/outside.md"],
          unit: "files",
        },
      ]),
    );
    expect(measured(m, "inside")).toBe(2);
    expect(measured(m, "inside_main")).toBe(2);
    // The dangling link is not a file; the one that leaves the repository is refused.
    expect(measured(m, "real_only")).toBe(2);
    expect(m.not_found).toEqual([
      { at: "measures.both", reason: "'docs/outside.md' is a symlink to outside the repository" },
      {
        at: "measures.both_main",
        reason: "'docs/outside.md' is a symlink to outside the repository",
      },
    ]);
  });

  it("refuses an absolute symlink and does not count a symlink to a directory", async () => {
    const dir = await repo("app", { "docs/real.md": "a\n", "sub/x.md": "x\n" });
    await writeFile(join(root, "secret.md"), "s\n");
    await symlink(join(root, "secret.md"), join(dir, "docs/abs.md"));
    await symlink("../sub", join(dir, "docs/dirlink"));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "links");
    const m = await measure(
      declare([
        { id: "abs", kind: "file_count", repo: "app", include: ["docs/abs.md"], unit: "files" },
        {
          id: "abs_main",
          kind: "file_count",
          repo: "app",
          include: ["docs/abs.md"],
          at: "main",
          unit: "files",
        },
        {
          id: "files",
          kind: "file_count",
          repo: "app",
          include: ["docs/*"],
          exclude: ["docs/abs.md"],
          unit: "files",
        },
        {
          id: "files_main",
          kind: "file_count",
          repo: "app",
          include: ["docs/*"],
          exclude: ["docs/abs.md"],
          at: "main",
          unit: "files",
        },
      ]),
    );
    // docs/dirlink ends at a directory, which is not a file.
    expect(measured(m, "files")).toBe(1);
    expect(measured(m, "files_main")).toBe(1);
    expect(m.not_found).toEqual([
      { at: "measures.abs", reason: "'docs/abs.md' is a symlink to outside the repository" },
      { at: "measures.abs_main", reason: "'docs/abs.md' is a symlink to outside the repository" },
    ]);
  });
});

async function placeSession(id: string, events: string): Promise<void> {
  const dir = join(paths.sessions, id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "session.yaml"),
    stringify({
      schema_version: "0.1.0",
      session: {
        id,
        label: "fixture",
        task_id: null,
        workspace_id: WS,
        source: { kind: "terminal", version: "0.1.0" },
        started_at: "2026-10-01T00:00:00Z",
        status: "completed",
        working_directory: "/tmp/fixture",
        invocation: { command: "echo", args: [], exit_code: 0 },
        related_files: [],
        events_log: "events.jsonl",
      },
    }),
  );
  await writeFile(join(dir, "events.jsonl"), events);
}

function line(sessionId: string, evt: string, fields: Record<string, unknown>): string {
  return `${JSON.stringify({
    schema_version: "0.1.0",
    id: EVT(evt),
    session_id: sessionId,
    occurred_at: "2026-10-01T00:00:00Z",
    source: "local-cli",
    ...fields,
  })}\n`;
}

async function placeTask(id: string, status: string): Promise<void> {
  const yaml = stringify({
    schema_version: "0.1.0",
    task: {
      id,
      title: `task ${id.slice(-3)}`,
      status,
      created_at: "2026-10-01T00:00:00Z",
      updated_at: "2026-10-01T00:00:00Z",
      workspace_id: WS,
      created_in_session: SES("S01"),
      linked_sessions: [SES("S01")],
    },
  });
  await writeFile(join(paths.tasks, `${id}.md`), `---\n${yaml}---\n\n`);
}

describe("measureBoard: the workspace's own trail", () => {
  const TRAIL = [
    { id: "all", kind: "trail_count", of: "decisions_all", unit: "decisions" },
    { id: "live", kind: "trail_count", of: "decisions_live", unit: "decisions" },
    { id: "tracks", kind: "trail_count", of: "tracks_open", unit: "tracks" },
    { id: "tasks", kind: "trail_count", of: "tasks", unit: "tasks" },
    { id: "doing", kind: "trail_count", of: "tasks", status: "in_progress", unit: "tasks" },
  ];

  it("counts decisions, voided ones, open tracks and tasks from the events", async () => {
    const s1 = SES("S01");
    const s2 = SES("S02");
    await placeSession(
      s1,
      line(s1, "E01", { type: "decision_recorded", decision_id: DEC("D01"), title: "a" }) +
        line(s1, "E02", {
          type: "decision_recorded",
          decision_id: DEC("D02"),
          title: "b",
          kind: "track",
        }) +
        line(s1, "E03", {
          type: "decision_recorded",
          decision_id: DEC("D03"),
          title: "c",
          kind: "track",
        }),
    );
    await placeSession(
      s2,
      line(s2, "E04", { type: "decision_voided", decision_id: DEC("D03") }) +
        line(s2, "E05", {
          type: "decision_recorded",
          decision_id: DEC("D04"),
          title: "d",
          kind: "decision",
        }),
    );
    await placeTask(TASK("T01"), "in_progress");
    await placeTask(TASK("T02"), "done");
    await placeTask(TASK("T03"), "in_progress");
    const m = await measure(declare(TRAIL));
    expect(m.measures).toMatchObject({
      all: { value: 4 },
      live: { value: 3 },
      tracks: { value: 1 },
      tasks: { value: 3 },
      doing: { value: 2 },
    });
    expect(m.trail).toEqual({
      decisions_all: 4,
      decisions_live: 3,
      tracks_open: [{ id: DEC("D02"), title: "b" }],
    });
    expect(m.complete).toBe(true);
  });

  it("does not count tasks when one of them cannot be read", async () => {
    await placeTask(TASK("T01"), "done");
    await writeFile(join(paths.tasks, `${TASK("T02")}.md`), "not a task\n");
    const skipped: string[] = [];
    const m = await measureBoard({
      declaration: declare(TRAIL),
      root,
      repos: [],
      paths,
      now: NOW,
      measuredWith: WITH,
      portfolioConfigPath: PORTFOLIO(),
      probeImports: NOTHING_TO_IMPORT,
      onTaskSkip: (taskId) => skipped.push(taskId),
    });
    expect(skipped).toEqual([TASK("T02")]);
    expect(m.measures).toMatchObject({
      all: { value: 0 },
      tasks: { value: null },
      doing: { value: null },
    });
    expect(m.not_found).toEqual([
      { at: "measures.tasks", reason: "1 task could not be read" },
      { at: "measures.doing", reason: "1 task could not be read" },
    ]);
  });
});

describe("measureBoard: ratios, the digest and the result's shape", () => {
  beforeEach(async () => {
    await repo("app", { "a.ts": "1\n2\n3\n4\n", "a.test.ts": "1\n2\n", "empty.ts": "" });
  });

  const MEASURES = [
    { id: "src", kind: "line_count", repo: "app", include: ["a.ts"], unit: "lines", lane: "core" },
    { id: "test", kind: "line_count", repo: "app", include: ["a.test.ts"], unit: "lines" },
    { id: "empty", kind: "line_count", repo: "app", include: ["empty.ts"], unit: "lines" },
    { id: "gone", kind: "line_count", repo: "app", include: ["gone.ts"], unit: "lines" },
  ];

  it("divides two measures, and reports a division by zero but not a missing input twice", async () => {
    const m = await measure(
      declare(MEASURES, {
        ratios: [
          { id: "test_to_src", label: "r", numerator: "test", denominator: "src" },
          { id: "by_zero", label: "r", numerator: "src", denominator: "empty" },
          { id: "of_gone", label: "r", numerator: "gone", denominator: "src" },
        ],
      }),
    );
    expect(m.ratios).toEqual({
      test_to_src: { value: 0.5, numerator: "test", denominator: "src" },
      by_zero: { value: null, numerator: "src", denominator: "empty" },
      of_gone: { value: null, numerator: "gone", denominator: "src" },
    });
    expect(m.not_found).toEqual([
      { at: "measures.gone", reason: "'gone.ts' matches no file in the working tree" },
      { at: "ratios.by_zero", reason: "'empty' is 0" },
    ]);
  });

  it("puts the declared fields in order, with each measure's unit and lane", async () => {
    const m = await measure(declare(MEASURES.slice(0, 2)));
    expect(Object.keys(m)).toEqual([
      "board_version",
      "title",
      "measured_at",
      "measured_with",
      "complete",
      "not_found",
      "digest",
      "methods",
      "repos",
      "measures",
      "ratios",
      "trail",
      "integrity",
      "review_gaps",
      "portfolio",
      "freshness",
      "effort",
      "components",
      "axis",
      "diff",
    ]);
    expect(m).toMatchObject({
      board_version: 1,
      title: "Test board",
      measured_at: "2026-10-05T03:00:00.000Z",
      measured_with: WITH,
      measures: {
        src: { value: 4, unit: "lines", lane: ["core"] },
        test: { value: 2, unit: "lines" },
      },
    });
    expect(m.measures.test).not.toHaveProperty("lane");
  });

  it("gives the same digest later the same day and a different one for another value", async () => {
    const declaration = declare(MEASURES.slice(0, 2));
    const first = await measure(declaration);
    const later = await measure(declaration, new Date("2026-10-05T09:00:00.000Z"));
    expect(later.measured_at).not.toBe(first.measured_at);
    expect(later.digest).toBe(first.digest);
    expect(first.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(boardDigest(first, boardDeclarationSnapshot(declaration))).toBe(first.digest);
    await writeFile(join(root, "app", "a.ts"), "1\n");
    expect((await measure(declaration)).digest).not.toBe(first.digest);
  });

  it("moves with the declaration as read, though nothing more is measured", async () => {
    const declaration = declare(MEASURES.slice(0, 2));
    const first = await measure(declaration);
    // The same declaration read again: the digest covers what it declares.
    expect((await measure(declare(MEASURES.slice(0, 2)))).digest).toBe(first.digest);
    const noted = await measure(
      declare(MEASURES.slice(0, 2), { lanes: [{ id: "core", name: "Core", notes: ["later"] }] }),
    );
    expect({ ...noted, digest: first.digest }).toEqual(first);
    expect(noted.digest).not.toBe(first.digest);
    expect(boardDigest(first, { ...boardDeclarationSnapshot(declaration), title: "x" })).not.toBe(
      first.digest,
    );
  });

  it("covers every key of the declaration a record keeps", async () => {
    const declaration = declare(MEASURES.slice(0, 2), {
      board_version: 2,
      stages: { ...STAGES, "01": { meaning: "stage 01", look: ["a look"], notes: ["a note"] } },
      lanes: [{ id: "core", name: "Core", about: "what it is", notes: ["a note"] }],
      ratios: [{ id: "ratio", label: "r", numerator: "test", denominator: "src" }],
      components: { app: { lane: "-", note: "x" } },
      axis: { version: 2, review_due_days: 30, seed_review: { date: "2026-09-28", model: "Seed" } },
      effort: {
        start: "2026-04-28",
        time_zone: "UTC",
        milestones: [{ date: "2026-05-01", label: "first", ref: "v0.1.0" }],
      },
      observe: [
        { key: "npm_cli", kind: "npm_version", package: "@scope/cli" },
        { key: "asked", kind: "manual", how: "ask the operator" },
      ],
    });
    const snapshot = boardDeclarationSnapshot(declaration);
    const m = await measure(declaration);
    // The measurement's digest covers the whole snapshot, not a part of it.
    expect(boardDigest(m, snapshot)).toBe(m.digest);
    const other: BoardDeclarationSnapshot = {
      title: "Another board",
      stages: { ...snapshot.stages, "01": { meaning: "stage 01", look: ["another look"] } },
      lanes: snapshot.lanes.map((lane) => ({ ...lane, about: "something else" })),
      measures: snapshot.measures.map((measure) => ({ ...measure, unit: "loc" })),
      ratios: snapshot.ratios.map((ratio) => ({ ...ratio, label: "another" })),
      components: { app: { lane: ["core"] } },
      axis: { ...snapshot.axis, review_due_days: 31 },
      effort: { ...snapshot.effort, milestones: [] },
      observe: snapshot.observe.slice(1),
    };
    for (const key of Object.keys(other) as (keyof BoardDeclarationSnapshot)[]) {
      expect(boardDigest(m, { ...snapshot, [key]: other[key] }), key).not.toBe(m.digest);
    }
  });

  it("does not depend on the order of keys", () => {
    const a = { b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } };
    const b = { a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 };
    const d = boardDeclarationSnapshot(declare([]));
    expect(boardDigest(a, d)).toBe(boardDigest(b, d));
    expect(boardDigest({ ...a, measured_at: "x", digest: "y" }, d)).toBe(boardDigest(a, d));
  });
});

describe("measureBoard: what the review found", () => {
  const POSIX = process.platform !== "win32";
  const ROOT_USER = typeof process.getuid === "function" && process.getuid() === 0;

  it("writes nothing under .basou/ when it counts tasks", async () => {
    await placeTask(TASK("T01"), "done");
    const index = join(paths.tasks, "index.json");
    const m = await measure(
      declare([{ id: "tasks", kind: "trail_count", of: "tasks", unit: "tasks" }]),
    );
    expect(m.measures.tasks?.value).toBe(1);
    await expect(stat(index)).rejects.toThrow();
  });

  it("does not fetch from the remote of a partial clone, and reports what it lacks", async () => {
    const origin = await repo("origin", { "src/f.txt": "1\n2\n" });
    git(origin, "config", "uploadpack.allowFilter", "true");
    await writeFile(join(origin, "src/f.txt"), "1\n2\n3\n");
    git(origin, "commit", "-q", "-am", "three lines");
    git(root, "clone", "-q", "--filter=blob:none", `file://${origin}`, "app");
    const app = join(root, "app");
    const old = git(app, "rev-parse", "main~1:src/f.txt").trim();
    const has = (oid: string) => {
      try {
        execFileSync("git", ["cat-file", "-e", oid], {
          cwd: app,
          env: { ...GIT_ENV, GIT_NO_LAZY_FETCH: "1" },
          stdio: "ignore",
        });
        return true;
      } catch {
        return false;
      }
    };
    expect(has(old)).toBe(false);
    const m = await measure(
      declare([
        {
          id: "old",
          kind: "line_count",
          repo: "app",
          include: ["src/f.txt"],
          at: "main~1",
          unit: "lines",
        },
      ]),
    );
    expect(has(old)).toBe(false);
    expect(m.measures.old?.value).toBeNull();
    expect(m.not_found[0]?.reason).toMatch(
      /^('src\/f\.txt' could not be read at 'main~1'|the repo 'app' \(at 'main~1'\) is a partial clone)/,
    );
  });

  it("reports a blob it cannot read at a revision instead of leaving it out", async () => {
    const dir = await repo("app", { "one.txt": "1\n2\n3\n", "two.txt": "1\n" });
    const oid = git(dir, "rev-parse", "main:one.txt").trim();
    await unlink(join(dir, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
    const m = await measure(
      declare([
        {
          id: "lines",
          kind: "line_count",
          repo: "app",
          include: ["*.txt"],
          at: "main",
          unit: "lines",
        },
      ]),
    );
    expect(m.not_found).toEqual([
      { at: "measures.lines", reason: "'one.txt' could not be read at 'main'" },
    ]);
  });

  it.skipIf(!POSIX || ROOT_USER)("reports a file, directory or repo it cannot read", async () => {
    const dir = await repo("app", { "src/a.ts": "1\n", "locked/b.ts": "1\n" });
    await mkdir(join(root, "sealed"));
    git(join(root, "sealed"), "init", "-q");
    await chmod(join(dir, "src/a.ts"), 0o000);
    await chmod(join(dir, "locked"), 0o000);
    await chmod(join(root, "sealed"), 0o000);
    try {
      const m = await measure(
        declare(
          [
            { id: "lines", kind: "line_count", repo: "app", include: ["src/*.ts"], unit: "lines" },
            {
              id: "files",
              kind: "file_count",
              repo: "app",
              include: ["locked/*.ts"],
              unit: "files",
            },
            { id: "sealed", kind: "file_count", repo: "sealed", include: ["*"], unit: "files" },
            { id: "fine", kind: "trail_count", of: "decisions_all", unit: "decisions" },
          ],
          {},
          ["app", "sealed"],
        ),
      );
      expect(m.measures.fine?.value).toBe(0);
      expect(m.not_found.map((n) => n.at)).toEqual([
        "measures.lines",
        "measures.files",
        "measures.sealed",
      ]);
      expect(m.not_found[0]?.reason).toBe("'src/a.ts' could not be read (EACCES)");
      expect(m.not_found[1]?.reason).toBe("'locked/b.ts' could not be read (EACCES)");
      expect(m.not_found[2]?.reason).toMatch(/^the repo 'sealed' /);
    } finally {
      await chmod(join(dir, "src/a.ts"), 0o644);
      await chmod(join(dir, "locked"), 0o755);
      await chmod(join(root, "sealed"), 0o755);
    }
  });

  it("matches an escaped include, normalizes a file path, and keeps '/' as a boundary", async () => {
    await repo("app", {
      "app/[slug]/page.tsx": "x\n",
      "docs/x.md": "a\nb\n",
      "library/a.ts": "x\n",
    });
    const m = await measure(
      declare([
        {
          id: "escaped",
          kind: "file_count",
          repo: "app",
          include: ["app/\\[slug\\]/*.tsx"],
          unit: "files",
        },
        {
          id: "literal",
          kind: "file_count",
          repo: "app",
          include: ["app/[slug]/page.tsx"],
          unit: "files",
        },
        {
          id: "dotted",
          kind: "regex_capture",
          repo: "app",
          file: "./docs/x.md",
          pattern: "^(b)",
          unit: "x",
        },
        {
          id: "doubled",
          kind: "json_length",
          repo: "app",
          file: "docs//x.md",
          pointer: "",
          unit: "x",
        },
        { id: "lib", kind: "file_count", repo: "app", include: ["lib/*.ts"], unit: "files" },
      ]),
    );
    expect(m.measures).toMatchObject({
      escaped: { value: 1 },
      literal: { value: 1 },
      dotted: { value: "b" },
      lib: { value: null },
    });
    expect(m.not_found).toEqual([
      { at: "measures.doubled", reason: "'docs//x.md' is not valid JSON in the working tree" },
      { at: "measures.lib", reason: "nothing is under 'lib' in the working tree" },
    ]);
  });

  it.skipIf(!POSIX)(
    "follows a link through a directory link at a revision, to inside or outside",
    async () => {
      const dir = await repo("app", { "real/f.txt": "1\n2\n3\n" });
      await mkdir(join(dir, "links"));
      await mkdir(join(root, "outdir"));
      await writeFile(join(root, "outdir", "o.txt"), "o\n");
      await symlink("../real", join(dir, "links/alias"));
      await symlink("alias/f.txt", join(dir, "links/via_alias.txt"));
      await symlink("../../outdir", join(dir, "links/outalias"));
      await symlink("outalias/o.txt", join(dir, "links/via_out.txt"));
      await symlink("..", join(dir, "links/root")); // the repository root: a directory, not a file
      await symlink("..", join(dir, "up")); // above the repository
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "links");
      const at = (id: string, include: string[]) => ({
        id,
        kind: "line_count",
        repo: "app",
        include,
        at: "main",
        unit: "lines",
      });
      const m = await measure(
        declare([
          at("via_alias", ["links/via_alias.txt"]),
          at("via_out", ["links/via_out.txt"]),
          at("up", ["u*"]),
          at("root", ["links/r*"]),
        ]),
      );
      expect(m.measures.via_alias?.value).toBe(3);
      expect(m.measures.root?.value).toBe(0);
      expect(m.not_found).toEqual([
        {
          at: "measures.via_out",
          reason: "'links/via_out.txt' is a symlink to outside the repository",
        },
        { at: "measures.up", reason: "'up' is a symlink to outside the repository" },
      ]);
    },
  );

  it("keeps two names that differ only in bytes that are not UTF-8 apart", async () => {
    const dir = await repo("app", { "keep.txt": "x\n" });
    const blob = (body: string) =>
      execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, env: GIT_ENV, input: body })
        .toString()
        .trim();
    const info = Buffer.concat([
      Buffer.from(`100644 ${blob("1\n")}\tn/bad`),
      Buffer.from([0xff]),
      Buffer.from(".txt\n"),
      Buffer.from(`100644 ${blob("1\n2\n")}\tn/bad`),
      Buffer.from([0xfe]),
      Buffer.from(".txt\n"),
    ]);
    execFileSync("git", ["update-index", "--add", "--index-info"], {
      cwd: dir,
      env: GIT_ENV,
      input: info,
    });
    git(dir, "commit", "-q", "-m", "odd names");
    const m = await measure(
      declare([
        {
          id: "files",
          kind: "file_count",
          repo: "app",
          include: ["n/*.txt"],
          at: "main",
          unit: "files",
        },
        {
          id: "lines",
          kind: "line_count",
          repo: "app",
          include: ["n/*.txt"],
          at: "main",
          unit: "lines",
        },
      ]),
    );
    expect(m.measures).toMatchObject({ files: { value: 2 }, lines: { value: 3 } });
  });

  it("does not count a submodule at a revision, or an unmerged path more than once", async () => {
    const dir = await repo("app", { "a.txt": "base\n" });
    const head = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "update-index", "--add", "--cacheinfo", `160000,${head},sub`);
    git(dir, "commit", "-q", "-m", "submodule");
    git(dir, "checkout", "-q", "-b", "other");
    await writeFile(join(dir, "a.txt"), "other\n");
    git(dir, "commit", "-q", "-am", "other");
    git(dir, "checkout", "-q", "main");
    await writeFile(join(dir, "a.txt"), "main\n");
    git(dir, "commit", "-q", "-am", "main");
    expect(() => git(dir, "merge", "-q", "other")).toThrow();
    const m = await measure(
      declare([
        {
          id: "at_main",
          kind: "file_count",
          repo: "app",
          include: ["*"],
          at: "main",
          unit: "files",
        },
        { id: "conflicted", kind: "file_count", repo: "app", include: ["a.txt"], unit: "files" },
      ]),
    );
    expect(m.measures).toMatchObject({ at_main: { value: 1 }, conflicted: { value: 1 } });
  });

  it("counts a decision only when every event line was read, but not a torn last line", async () => {
    const s1 = SES("S01");
    const torn = line(s1, "E02", {
      type: "decision_recorded",
      decision_id: DEC("D02"),
      title: "b",
    }).slice(0, 30);
    await placeSession(
      s1,
      line(s1, "E01", { type: "decision_recorded", decision_id: DEC("D01"), title: "a" }) + torn,
    );
    const counts = [
      { id: "all", kind: "trail_count", of: "decisions_all", unit: "decisions" },
      { id: "tracks", kind: "trail_count", of: "tracks_open", unit: "tracks" },
    ];
    expect((await measure(declare(counts))).measures).toMatchObject({
      all: { value: 1 },
      tracks: { value: 0 },
    });
    const s2 = SES("S02");
    await placeSession(
      s2,
      `{"bad json\n${line(s2, "E03", { type: "decision_recorded", decision_id: DEC("D03"), title: "c" })}`,
    );
    const m = await measure(declare(counts));
    expect(m.measures).toMatchObject({ all: { value: null }, tracks: { value: null } });
    const lost = "1 event line could not be read, so decisions may be missing";
    expect(m.not_found).toEqual([
      { at: "measures.all", reason: lost },
      { at: "measures.tracks", reason: lost },
      { at: "trail", reason: lost },
      {
        at: "review_gaps",
        reason: "1 event line could not be read, so the counts are not known",
      },
      {
        at: "effort.active_ms",
        reason: "1 event line could not be read, so the time and tokens are not known",
      },
      {
        at: "effort.output_tokens",
        reason: "1 event line could not be read, so the time and tokens are not known",
      },
    ]);
    expect(m.trail).toEqual({ decisions_all: null, decisions_live: null, tracks_open: null });
  });

  it("drops a leading BOM before matching lines", async () => {
    await repo("app", { "v.txt": "\uFEFFversion: 1.2\n" });
    const m = await measure(
      declare([
        {
          id: "v",
          kind: "regex_capture",
          repo: "app",
          file: "v.txt",
          pattern: "^version: (.*)$",
          unit: "x",
        },
      ]),
    );
    expect(m.measures.v?.value).toBe("1.2");
  });

  it("ignores a GIT_DIR in the environment", async () => {
    await repo("app", { "a.txt": "1\n", "b.txt": "1\n" });
    const other = await repo("other", { "z.txt": "1\n" });
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, ".git");
    try {
      const m = await measure(
        declare([
          {
            id: "n",
            kind: "file_count",
            repo: "app",
            include: ["*.txt"],
            at: "main",
            unit: "files",
          },
        ]),
      );
      expect(m.measures.n?.value).toBe(2);
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it("says when a revision names something that is not a commit", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    const tree = git(dir, "rev-parse", "main^{tree}").trim();
    const m = await measure(
      declare([
        { id: "n", kind: "file_count", repo: "app", include: ["*"], at: tree, unit: "files" },
      ]),
    );
    expect(m.not_found).toEqual([
      {
        at: "measures.n",
        reason: `the repo 'app' (at '${tree}') has '${tree}', but it is not a commit`,
      },
    ]);
  });
});

describe("measureBoard: the repos section", () => {
  const POSIX = process.platform !== "win32";
  const ROOT_USER = typeof process.getuid === "function" && process.getuid() === 0;
  const VERSION = /(\d+)\.(\d+)/.exec(execFileSync("git", ["version"], { encoding: "utf8" }));
  const REFUSES_LAZY_FETCH =
    Number(VERSION?.[1]) > 2 || (Number(VERSION?.[1]) === 2 && Number(VERSION?.[2]) >= 44);
  const SSH_KEYGEN = (() => {
    try {
      execFileSync("sh", ["-c", "command -v ssh-keygen"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();
  const SHALLOW = "the repo is a shallow clone, so its history is cut short";
  // Shell lines for a wrapped git: answer as a git older than 2.44, or as one
  // that does not know --is-shallow-repository and prints it back.
  const OLD_GIT =
    'for a in "$@"; do [ "$a" = version ] && { echo "git version 2.43.0"; exit 0; }; done';
  const NO_SHALLOW_OPTION =
    'for a in "$@"; do [ "$a" = --is-shallow-repository ] && { echo "$a"; exit 0; }; done';

  // Run `body` with a git first in PATH that runs `snippet` and then the real git.
  async function withWrappedGit(snippet: string, body: () => Promise<void>): Promise<void> {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = join(root, "wrapped-git");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "git"), `#!/bin/sh\n${snippet}\nexec '${real}' "$@"\n`);
    await chmod(join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved ?? ""}`;
    try {
      await body();
    } finally {
      process.env.PATH = saved;
    }
  }
  const NOTHING = {
    name: null,
    head: null,
    branch: null,
    last_commit: null,
    commits: null,
    files: null,
    uncommitted: null,
    base: null,
    behind: null,
    ahead: null,
    fetched_at: null,
  };

  // Measure a declaration with no measures, for a manifest that declares `repos`.
  function measureRepos(...repos: string[]): Promise<BoardMeasurement> {
    return measure(declare([], {}, repos), NOW, repos);
  }

  async function commit(
    dir: string,
    files: Record<string, string>,
    message: string,
    env: Record<string, string> = {},
  ): Promise<void> {
    for (const [path, body] of Object.entries(files)) {
      await mkdir(join(dir, path, ".."), { recursive: true });
      await writeFile(join(dir, path), body);
    }
    git(dir, "add", "-A");
    execFileSync("git", ["commit", "-q", "-m", message], {
      cwd: dir,
      env: { ...GIT_ENV, ...env },
    });
  }

  function hasObject(dir: string, oid: string): boolean {
    try {
      execFileSync("git", ["cat-file", "-e", oid], {
        cwd: dir,
        env: { ...GIT_ENV, GIT_NO_LAZY_FETCH: "1" },
        stdio: "ignore",
      });
      return true;
    } catch {
      return false;
    }
  }

  it("measures each repository the manifest declares, in its order", async () => {
    const upstream = await repo("upstream", { "a.txt": "1\n", ".gitignore": "dist/\n" });
    git(root, "clone", "-q", upstream, "app");
    const app = join(root, "app");
    git(app, "config", "user.email", "test@example.com");
    git(app, "config", "user.name", "test");
    await commit(upstream, { "b.txt": "1\n" }, "upstream moves on");
    await commit(upstream, { "b.txt": "2\n" }, "and on");
    git(app, "fetch", "-q");
    const fetched = new Date("2026-10-04T12:00:00.000Z");
    await utimes(join(app, ".git", "FETCH_HEAD"), fetched, fetched);
    await commit(app, { "c.txt": "1\n" }, "local", {
      GIT_AUTHOR_DATE: "2026-09-01T00:00:00+00:00",
      GIT_COMMITTER_DATE: "2026-10-04T23:30:00+09:00",
    });
    await writeFile(join(app, "a.txt"), "changed\n");
    await mkdir(join(app, "notes"));
    await writeFile(join(app, "notes", "x.md"), "x\n");
    await writeFile(join(app, "notes", "y.md"), "y\n");
    await mkdir(join(app, "dist"));
    await writeFile(join(app, "dist", "out.js"), "ignored\n");
    const lib = await repo("lib", { "l.txt": "1\n" });

    const m = await measureRepos("lib", "app");
    expect(m.repos).toEqual([
      {
        path: "lib",
        name: "lib",
        head: git(lib, "rev-parse", "HEAD").trim(),
        branch: "main",
        last_commit: git(lib, "log", "-1", "--format=%cI").trim(),
        commits: 1,
        files: 1,
        uncommitted: 0,
        // No origin/HEAD and no origin/main.
        base: null,
        behind: null,
        ahead: null,
        fetched_at: null,
      },
      {
        path: "app",
        name: "app",
        head: git(app, "rev-parse", "HEAD").trim(),
        branch: "main",
        // The committer's time as git recorded it, not the author's, and not moved to UTC.
        last_commit: "2026-10-04T23:30:00+09:00",
        commits: 2,
        // .gitignore, a.txt, c.txt and the two untracked notes; dist/ is ignored.
        files: 5,
        // a.txt and the two notes.
        uncommitted: 3,
        base: "origin/main",
        // The two upstream commits, fetched but not merged.
        behind: 2,
        // The local commit.
        ahead: 1,
        // When the fetch that brought origin/main where it is wrote FETCH_HEAD.
        fetched_at: "2026-10-04T12:00:00.000Z",
      },
    ]);
    expect(Object.keys(m.repos[0] ?? {})).toEqual([
      "path",
      "name",
      "head",
      "branch",
      "last_commit",
      "commits",
      "files",
      "uncommitted",
      "base",
      "behind",
      "ahead",
      "fetched_at",
    ]);
    expect(m.repos[0]?.head).toMatch(/^[0-9a-f]{40}$/);
    expect(m.not_found).toEqual([]);
    expect(m.complete).toBe(true);
  });

  it("counts every commit reachable from HEAD, merges and all", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    git(dir, "checkout", "-q", "-b", "side");
    await commit(dir, { "s.txt": "1\n" }, "side");
    git(dir, "checkout", "-q", "main");
    await commit(dir, { "m.txt": "1\n" }, "main");
    git(dir, "merge", "-q", "--no-ff", "-m", "merge", "side");
    const m = await measureRepos("app");
    expect(m.repos[0]?.commits).toBe(4);
  });

  it("counts the files a file_count of '**' counts", async () => {
    const dir = await repo(
      "app",
      { ".gitignore": "*.log\n", "a.txt": "1\n", "src/b.ts": "1\n", "old.txt": "1\n" },
      { "new.txt": "1\n", "x.log": "1\n" },
    );
    await unlink(join(dir, "old.txt"));
    const all = { id: "all", kind: "file_count", repo: "app", include: ["**"], unit: "files" };
    const m = await measure(declare([all]), NOW, ["app"]);
    // .gitignore, a.txt, src/b.ts and new.txt: not x.log, which is ignored, or old.txt, deleted.
    expect(m.repos[0]?.files).toBe(4);
    expect(m.measures.all?.value).toBe(4);
  });

  it.skipIf(!POSIX)(
    "leaves out of files a symlink that leaves the repository, which a file_count of '**' is not measured for",
    async () => {
      // Instruction files kept in another repo and linked in, tracked and not.
      await mkdir(join(root, "anchor", "agents", "app"), { recursive: true });
      await writeFile(join(root, "anchor", "agents", "app", "AGENTS.md"), "x\n");
      const dir = await repo("app", { "a.txt": "1\n" });
      await mkdir(join(dir, ".github"));
      await mkdir(join(dir, "docs"));
      await symlink("../anchor/agents/app/AGENTS.md", join(dir, "AGENTS.md"));
      await symlink("AGENTS.md", join(dir, "CLAUDE.md"));
      await symlink("../AGENTS.md", join(dir, ".github", "copilot-instructions.md"));
      // One that ends at a file inside is that file, and counted.
      await symlink("../a.txt", join(dir, "docs", "a.md"));
      await commit(dir, {}, "links");
      await symlink("AGENTS.md", join(dir, "GEMINI.md"));
      const all = { id: "all", kind: "file_count", repo: "app", include: ["**"], unit: "files" };
      const linked = [".github/copilot-instructions.md", "AGENTS.md", "CLAUDE.md", "GEMINI.md"];
      const rest = { ...all, id: "rest", exclude: linked };
      const m = await measure(declare([all, rest]), NOW, ["app"]);
      // a.txt and docs/a.md.
      expect(m.repos[0]?.files).toBe(2);
      expect(m.measures.rest?.value).toBe(2);
      // A measure the board declares is still not measured for one, and can exclude it.
      expect(m.measures.all?.value).toBeNull();
      expect(m.not_found).toEqual([
        {
          at: "measures.all",
          reason: expect.stringMatching(/^'[^']+' is a symlink to outside the repository$/),
        },
      ]);
    },
  );

  it.skipIf(!POSIX || ROOT_USER)(
    "still does not count the files when a path in them cannot be read, a symlink to outside or not",
    async () => {
      const dir = await repo("app", { "a.txt": "1\n", "locked/b.ts": "1\n" });
      await symlink("/", join(dir, "AGENTS.md"));
      await chmod(join(dir, "locked"), 0o000);
      try {
        const m = await measureRepos("app");
        expect(m.repos[0]?.files).toBeNull();
        expect(m.not_found).toContainEqual({
          at: "repos[app].files",
          reason: "'locked/b.ts' could not be read (EACCES)",
        });
        expect(m.not_found.map((n) => n.reason).join("\n")).not.toContain("AGENTS.md");
      } finally {
        await chmod(join(dir, "locked"), 0o755);
      }
    },
  );

  it.skipIf(!POSIX || ROOT_USER)(
    "leaves out of files a symlink that leaves the repository when what it ends at cannot be reached",
    async () => {
      // The other repo's directory may not be entered: the links' text still leaves.
      await mkdir(join(root, "anchor", "agents", "app"), { recursive: true });
      await writeFile(join(root, "anchor", "agents", "app", "AGENTS.md"), "x\n");
      const dir = await repo("app", { "a.txt": "1\n" });
      await mkdir(join(dir, ".github"));
      await mkdir(join(dir, "docs"));
      await symlink("../anchor/agents/app/AGENTS.md", join(dir, "AGENTS.md"));
      await symlink("AGENTS.md", join(dir, "CLAUDE.md"));
      await symlink("../AGENTS.md", join(dir, ".github", "copilot-instructions.md"));
      await symlink("../a.txt", join(dir, "docs", "a.md"));
      await commit(dir, {}, "links");
      await chmod(join(root, "anchor"), 0o000);
      try {
        const all = { id: "all", kind: "file_count", repo: "app", include: ["**"], unit: "files" };
        const m = await measure(declare([all]), NOW, ["app"]);
        // a.txt and docs/a.md.
        expect(m.repos[0]?.files).toBe(2);
        expect(m.not_found).toEqual([
          {
            at: "measures.all",
            reason: expect.stringMatching(/^'[^']+' is a symlink to outside the repository$/),
          },
        ]);
      } finally {
        await chmod(join(root, "anchor"), 0o755);
      }
    },
  );

  it("counts each path git status names, whatever git's settings say", async () => {
    const dir = await repo("app", {
      ".gitignore": "*.log\n",
      "a.txt": "a\n",
      "b.txt": "b\n",
      "c.txt": "c\n",
    });
    git(dir, "config", "status.renames", "true");
    git(dir, "config", "status.showUntrackedFiles", "no");
    git(dir, "mv", "a.txt", "moved.txt");
    await writeFile(join(dir, "b.txt"), "changed\n");
    await unlink(join(dir, "c.txt"));
    await mkdir(join(dir, "new"));
    for (const name of ["1.txt", "2.txt", "3.txt"]) await writeFile(join(dir, "new", name), "n\n");
    await writeFile(join(dir, "x.log"), "ignored\n");
    const m = await measureRepos("app");
    // a.txt and moved.txt, b.txt, c.txt, and each of the three files in new/.
    expect(m.repos[0]?.uncommitted).toBe(7);
  });

  it("leaves a stale index as it is, which git status would rewrite", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    const file = join(dir, "a.txt");
    const old = new Date("2020-01-01T00:00:00Z");
    await utimes(file, old, old);
    git(dir, "update-index", "--refresh");
    const later = new Date("2026-10-01T00:00:00Z");
    await utimes(file, later, later);
    const index = join(dir, ".git", "index");
    const before = await readFile(index);
    const m = await measureRepos("app");
    expect(m.repos[0]?.uncommitted).toBe(0);
    expect((await readFile(index)).equals(before)).toBe(true);
    git(dir, "status", "--porcelain");
    expect((await readFile(index)).equals(before)).toBe(false);
  });

  it.skipIf(!POSIX)("does not run a file system monitor the repository configures", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    const marker = join(root, "monitor-ran");
    const hook = join(root, "monitor.sh");
    await writeFile(hook, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
    await chmod(hook, 0o755);
    git(dir, "config", "core.fsmonitor", hook);
    const all = { id: "all", kind: "file_count", repo: "app", include: ["**"], unit: "files" };
    const m = await measure(declare([all]), NOW, ["app"]);
    expect(m.repos[0]).toMatchObject({ files: 1, uncommitted: 0 });
    await expect(stat(marker)).rejects.toThrow();
    git(dir, "status", "--porcelain");
    await expect(stat(marker)).resolves.toBeDefined();
  });

  it("gives a detached HEAD and a branch with no commit yet nulls with a meaning, not gaps", async () => {
    const detached = await repo("detached", { "a.txt": "1\n" });
    const first = git(detached, "rev-parse", "HEAD").trim();
    await commit(detached, { "b.txt": "1\n" }, "second");
    git(detached, "checkout", "-q", "--detach", first);
    const empty = join(root, "empty");
    await mkdir(empty);
    git(empty, "init", "-q", "-b", "main");
    await writeFile(join(empty, "staged.txt"), "1\n");
    git(empty, "add", "staged.txt");
    await writeFile(join(empty, "loose.txt"), "1\n");
    const orphan = await repo("orphan", { "a.txt": "1\n" });
    git(orphan, "checkout", "-q", "--orphan", "fresh");
    const m = await measureRepos("detached", "empty", "orphan");
    expect(m.repos).toEqual([
      {
        path: "detached",
        name: "detached",
        head: first,
        branch: null,
        last_commit: git(detached, "log", "-1", "--format=%cI").trim(),
        commits: 1,
        files: 1,
        uncommitted: 0,
        base: null,
        behind: null,
        ahead: null,
        fetched_at: null,
      },
      {
        path: "empty",
        name: "empty",
        head: null,
        branch: "main",
        last_commit: null,
        commits: 0,
        files: 2,
        uncommitted: 2,
        base: null,
        behind: null,
        ahead: null,
        fetched_at: null,
      },
      {
        path: "orphan",
        name: "orphan",
        head: null,
        branch: "fresh",
        last_commit: null,
        commits: 0,
        files: 1,
        uncommitted: 1,
        base: null,
        behind: null,
        ahead: null,
        fetched_at: null,
      },
    ]);
    expect(m.not_found).toEqual([]);
    expect(m.complete).toBe(true);
  });

  it("counts all of origin/main as behind when HEAD has no commit yet", async () => {
    const upstream = await repo("upstream", { "a.txt": "1\n" });
    await commit(upstream, { "b.txt": "1\n" }, "second");
    const empty = join(root, "empty");
    await mkdir(empty);
    git(empty, "init", "-q", "-b", "main");
    git(empty, "fetch", "-q", upstream, "main:refs/remotes/origin/main");
    const m = await measureRepos("empty");
    // Fetched by its URL, not from a remote origin: no fetch of origin to tell.
    expect(m.repos[0]).toMatchObject({
      head: null,
      commits: 0,
      base: "origin/main",
      behind: 2,
      ahead: 0,
      fetched_at: null,
    });
    expect(m.complete).toBe(true);
  });

  it("reads origin/main as the remote-tracking ref, not a branch of that name", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    git(dir, "branch", "origin/main");
    const m = await measureRepos("app");
    expect(m.repos[0]).toMatchObject({ base: null, behind: null, ahead: null });
    expect(m.not_found).toEqual([]);
  });

  it("counts behind the branch origin/HEAD names, so a default branch of master is measured", async () => {
    const upstream = await repo("upstream", { "a.txt": "1\n" });
    git(upstream, "branch", "-m", "main", "master");
    git(root, "clone", "-q", upstream, "app");
    const app = join(root, "app");
    await commit(upstream, { "b.txt": "1\n" }, "upstream moves on");
    await commit(upstream, { "b.txt": "2\n" }, "and on");
    git(app, "fetch", "-q");
    // A main that HEAD already has does not stand in for the default branch.
    git(app, "update-ref", "refs/remotes/origin/main", "HEAD");
    expect(git(app, "symbolic-ref", "refs/remotes/origin/HEAD").trim()).toBe(
      "refs/remotes/origin/master",
    );
    const m = await measureRepos("app");
    expect(m.repos[0]).toMatchObject({
      branch: "master",
      base: "origin/master",
      behind: 2,
      ahead: 0,
      fetched_at: expect.any(String),
    });
    expect(m.not_found).toEqual([]);
    expect(m.complete).toBe(true);
  });

  it("has no count and no entry when origin/HEAD is not set and there is no origin/main", async () => {
    const upstream = await repo("upstream", { "a.txt": "1\n" });
    git(upstream, "branch", "-m", "main", "master");
    const app = await repo("app", { "a.txt": "1\n" });
    git(app, "fetch", "-q", upstream, "master:refs/remotes/origin/master");
    const m = await measureRepos("app");
    expect(m.repos[0]).toMatchObject({ base: null, behind: null, ahead: null, fetched_at: null });
    expect(m.not_found).toEqual([]);
    expect(m.complete).toBe(true);
  });

  it("says so when origin/HEAD names a branch that is not there, not falling back to origin/main", async () => {
    const upstream = await repo("upstream", { "a.txt": "1\n" });
    git(root, "clone", "-q", upstream, "app");
    const app = join(root, "app");
    git(app, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone");
    const m = await measureRepos("app");
    // The base is the branch origin/HEAD names; with no commit, no fetch of it is told.
    expect(m.repos[0]).toMatchObject({
      base: "origin/gone",
      behind: null,
      ahead: null,
      fetched_at: null,
    });
    const reason = "refs/remotes/origin/HEAD names refs/remotes/origin/gone, which is not there";
    expect(m.not_found).toEqual([
      { at: "repos[app].behind", reason },
      { at: "repos[app].ahead", reason },
    ]);
    expect(m.complete).toBe(false);
  });

  it("says so when origin/HEAD names an origin/main that is gone, as after a rename and a prune", async () => {
    const upstream = await repo("upstream", { "a.txt": "1\n" });
    git(root, "clone", "-q", upstream, "app");
    const app = join(root, "app");
    git(upstream, "branch", "-m", "main", "master");
    await commit(upstream, { "b.txt": "1\n" }, "upstream moves on");
    git(app, "fetch", "-q", "--prune");
    expect(git(app, "symbolic-ref", "refs/remotes/origin/HEAD").trim()).toBe(
      "refs/remotes/origin/main",
    );
    const m = await measureRepos("app");
    expect(m.repos[0]).toMatchObject({
      base: "origin/main",
      behind: null,
      ahead: null,
      fetched_at: null,
    });
    const reason = "refs/remotes/origin/HEAD names refs/remotes/origin/main, which is not there";
    expect(m.not_found).toEqual([
      { at: "repos[app].behind", reason },
      { at: "repos[app].ahead", reason },
    ]);
    expect(m.complete).toBe(false);
  });

  it("reads an origin/HEAD that is not a symbolic ref as naming no branch", async () => {
    const plain = await repo("plain", { "a.txt": "1\n" });
    git(plain, "update-ref", "--no-deref", "refs/remotes/origin/HEAD", "HEAD");
    const withMain = await repo("with-main", { "a.txt": "1\n" });
    await commit(withMain, { "b.txt": "1\n" }, "ahead");
    git(withMain, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(withMain, "reset", "-q", "--hard", "HEAD~1");
    git(withMain, "update-ref", "--no-deref", "refs/remotes/origin/HEAD", "HEAD");
    const m = await measureRepos("plain", "with-main");
    expect(m.repos.map((r) => [r.base, r.behind, r.ahead])).toEqual([
      [null, null, null],
      ["origin/main", 1, 0],
    ]);
    expect(m.not_found).toEqual([]);
    expect(m.complete).toBe(true);
  });

  it("does not count against an origin/HEAD that names a ref outside origin", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    git(dir, "branch", "old");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/old");
    const m = await measureRepos("app");
    expect(m.repos[0]).toMatchObject({ base: null, behind: null, ahead: null, fetched_at: null });
    const reason = "refs/remotes/origin/HEAD names refs/heads/old, which is not a branch of origin";
    expect(m.not_found).toEqual(
      ["base", "behind", "ahead", "fetched_at"].map((field) => ({
        at: `repos[app].${field}`,
        reason,
      })),
    );
  });

  it("does not measure the base past an origin/HEAD git cannot read, even with an origin/main", async () => {
    const looped = await repo("looped", { "a.txt": "1\n" });
    const odd = await repo("odd", { "a.txt": "1\n" });
    for (const dir of [looped, odd]) {
      git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    }
    await writeFile(
      join(looped, ".git", "refs", "remotes", "origin", "HEAD"),
      "ref: refs/remotes/origin/HEAD\n",
    );
    await writeFile(
      join(odd, ".git", "refs", "remotes", "origin", "HEAD"),
      Buffer.concat([
        Buffer.from("ref: refs/remotes/origin/x"),
        Buffer.from([0xff]),
        Buffer.from("\n"),
      ]),
    );
    const m = await measureRepos("looped", "odd");
    expect(m.repos.map((r) => [r.base, r.behind, r.ahead, r.fetched_at])).toEqual([
      [null, null, null, null],
      [null, null, null, null],
    ]);
    const fields = ["base", "behind", "ahead", "fetched_at"];
    expect(m.not_found).toEqual([
      ...fields.map((field) => ({
        at: `repos[looped].${field}`,
        reason: "refs/remotes/origin/HEAD could not be read",
      })),
      ...fields.map((field) => ({
        at: `repos[odd].${field}`,
        reason: "the branch refs/remotes/origin/HEAD names is not valid UTF-8",
      })),
    ]);
    expect(m.complete).toBe(false);
  });

  it("reports a repo that is not there, not a repository, or not the root of one, once", async () => {
    await repo("app", { "sub/a.txt": "1\n" });
    await mkdir(join(root, "plain"));
    const repos = ["gone", "plain", "app/sub"];
    const gone = { id: "gone", kind: "file_count", repo: "gone", include: ["**"], unit: "files" };
    const m = await measure(declare([gone], {}, repos), NOW, repos);
    expect(m.repos).toEqual(repos.map((path) => ({ path, ...NOTHING })));
    expect(m.not_found).toEqual([
      { at: "repos[gone]", reason: "the repo 'gone' is not on disk" },
      { at: "repos[plain]", reason: "the repo 'plain' is not a git repository" },
      {
        at: "repos[app/sub]",
        reason: "the repo 'app/sub' is inside a git repository but is not its root",
      },
      { at: "measures.gone", reason: "the repo 'gone' is not on disk" },
      { at: "effort.commits[gone]", reason: "the repo 'gone' is not on disk" },
      { at: "effort.commits[plain]", reason: "the repo 'plain' is not a git repository" },
      {
        at: "effort.commits[app/sub]",
        reason: "the repo 'app/sub' is inside a git repository but is not its root",
      },
      { at: "components", reason: "the repo 'gone' is not on disk" },
    ]);
    expect(m.complete).toBe(false);
  });

  it("does not count the commits of a shallow clone", async () => {
    const upstream = await repo("upstream", { "a.txt": "1\n" });
    await commit(upstream, { "b.txt": "1\n" }, "second");
    await commit(upstream, { "c.txt": "1\n" }, "third");
    git(root, "clone", "-q", "--depth", "1", `file://${upstream}`, "app");
    const app = join(root, "app");
    const m = await measureRepos("app");
    expect(m.repos[0]).toEqual({
      path: "app",
      name: "app",
      head: git(app, "rev-parse", "HEAD").trim(),
      branch: "main",
      last_commit: git(app, "log", "-1", "--format=%cI").trim(),
      commits: null,
      files: 3,
      uncommitted: 0,
      // The base is told in a shallow clone; a clone writes no FETCH_HEAD.
      base: "origin/main",
      behind: null,
      ahead: null,
      fetched_at: null,
    });
    const cut = "the repo is a shallow clone, so its history is cut short";
    expect(m.not_found).toEqual([
      { at: "repos[app].commits", reason: cut },
      { at: "repos[app].behind", reason: cut },
      { at: "repos[app].ahead", reason: cut },
      { at: "effort.commits[app]", reason: cut },
    ]);
  });

  it("says when origin/main is not a commit, and when HEAD names no commit", async () => {
    const odd = await repo("odd", { "a.txt": "1\n" });
    git(odd, "update-ref", "refs/remotes/origin/main", git(odd, "rev-parse", "HEAD^{tree}").trim());
    const broken = await repo("broken", { "a.txt": "1\n" });
    await writeFile(join(broken, ".git", "HEAD"), `${"1234567890".repeat(4)}\n`);
    const m = await measureRepos("odd", "broken");
    expect(m.repos[0]).toMatchObject({
      commits: 1,
      base: "origin/main",
      behind: null,
      ahead: null,
      fetched_at: null,
    });
    expect(m.repos[1]).toEqual({ path: "broken", ...NOTHING, name: "broken", files: 1 });
    const noCommit = "HEAD does not name a commit";
    expect(m.not_found).toEqual([
      { at: "repos[odd].behind", reason: "refs/remotes/origin/main is not a commit" },
      { at: "repos[odd].ahead", reason: "refs/remotes/origin/main is not a commit" },
      { at: "repos[broken].head", reason: noCommit },
      { at: "repos[broken].last_commit", reason: noCommit },
      { at: "repos[broken].commits", reason: noCommit },
      {
        at: "repos[broken].uncommitted",
        reason: "the working tree could not be compared by git",
      },
      { at: "repos[broken].behind", reason: noCommit },
      { at: "repos[broken].ahead", reason: noCommit },
      { at: "effort.commits[broken]", reason: noCommit },
    ]);
  });

  it.skipIf(!POSIX)("names a repository by the directory it is in after symlinks", async () => {
    await repo("app", { "a.txt": "1\n" });
    await symlink(join(root, "app"), join(root, "alias"));
    const m = await measureRepos("alias");
    expect(m.repos[0]).toMatchObject({ path: "alias", name: "app", files: 1 });
  });

  it("names its method's version, and puts the repos in the digest", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    const declaration = declare([], {}, ["app"]);
    const first = await measure(declaration, NOW, ["app"]);
    expect(first.methods).toEqual({
      repos: 3,
      trail: 2,
      integrity: 2,
      review_gaps: 3,
      portfolio: 1,
      freshness: 2,
      effort: 2,
      components: 2,
      axis: 2,
    });
    const later = await measure(declaration, new Date("2026-10-05T09:00:00.000Z"), ["app"]);
    expect(later.digest).toBe(first.digest);
    await writeFile(join(dir, "b.txt"), "1\n");
    expect((await measure(declaration, NOW, ["app"])).digest).not.toBe(first.digest);
  });

  it("measures a partial clone without fetching what it lacks", async () => {
    const origin = await repo("origin", { "src/f.txt": "1\n2\n" });
    git(origin, "config", "uploadpack.allowFilter", "true");
    await writeFile(join(origin, "src/f.txt"), "1\n2\n3\n");
    git(origin, "commit", "-q", "-am", "three lines");
    git(root, "clone", "-q", "--filter=blob:none", `file://${origin}`, "app");
    const app = join(root, "app");
    const old = git(app, "rev-parse", "main~1:src/f.txt").trim();
    expect(hasObject(app, old)).toBe(false);
    await writeFile(join(app, "src/f.txt"), "changed\n");
    const m = await measureRepos("app");
    expect(hasObject(app, old)).toBe(false);
    expect(m.repos[0]).toMatchObject({
      commits: 2,
      files: 1,
      base: "origin/main",
      behind: 0,
      ahead: 0,
    });
    if (REFUSES_LAZY_FETCH) {
      expect(m.repos[0]?.uncommitted).toBe(1);
      expect(m.not_found).toEqual([]);
    } else {
      expect(m.repos[0]?.uncommitted).toBeNull();
      expect(m.not_found[0]?.reason).toMatch(/^the repo is a partial clone/);
    }
  });

  it.skipIf(!POSIX)(
    "does not compare the working tree of a partial clone with a git older than 2.44",
    async () => {
      const origin = await repo("origin", { "f.txt": "1\n" });
      git(origin, "config", "uploadpack.allowFilter", "true");
      git(root, "clone", "-q", "--filter=blob:none", `file://${origin}`, "app");
      const app = join(root, "app");
      await withWrappedGit(OLD_GIT, async () => {
        const m = await measureRepos("app");
        expect(m.repos[0]).toMatchObject({ commits: 1, files: 1, uncommitted: null });
        expect(m.not_found).toEqual([
          {
            at: "repos[app].uncommitted",
            reason:
              "the repo is a partial clone, which this git (older than 2.44) may fetch objects for from its remote",
          },
        ]);
        // Whether an object origin/main names is there is not asked either.
        git(
          app,
          "update-ref",
          "refs/remotes/origin/main",
          git(app, "rev-parse", "HEAD^{tree}").trim(),
        );
        const odd = await measureRepos("app");
        for (const field of ["behind", "ahead"]) {
          expect(odd.not_found).toContainEqual({
            at: `repos[app].${field}`,
            reason: "refs/remotes/origin/main is not a commit, or is not in the repository",
          });
        }
      });
    },
  );

  it("is not complete when only a repo could not be measured", async () => {
    const m = await measureRepos("gone");
    expect(m.measures).toEqual({});
    expect(m.complete).toBe(false);
  });

  it.skipIf(!POSIX || ROOT_USER)(
    "does not count what may lie in a directory git could not open, and counts the rest",
    async () => {
      const dir = await repo("app", { "src/a.ts": "1\n", "src/lib/b.ts": "1\n" });
      const secret = join(dir, "secret");
      await mkdir(secret);
      await writeFile(join(secret, "one"), "version: 1\n");
      await chmod(secret, 0o000);
      try {
        const m = await measure(
          declare(
            [
              { id: "all", kind: "file_count", repo: "app", include: ["**"], unit: "files" },
              { id: "src", kind: "file_count", repo: "app", include: ["src/*.ts"], unit: "files" },
              { id: "inside", kind: "file_count", repo: "app", include: ["secret/*"], unit: "f" },
              {
                id: "capture",
                kind: "regex_capture",
                repo: "app",
                file: "secret/one",
                pattern: "^version: (.*)$",
                unit: "v",
              },
              { id: "src_dirs", kind: "dir_count", repo: "app", path: "src", depth: 1, unit: "d" },
              { id: "top_dirs", kind: "dir_count", repo: "app", path: ".", depth: 1, unit: "d" },
            ],
            {},
            ["app"],
          ),
          NOW,
          ["app"],
        );
        expect(m.repos[0]).toMatchObject({ files: null, uncommitted: null });
        expect(m.measures).toMatchObject({
          all: { value: null },
          src: { value: 1 },
          inside: { value: null },
          capture: { value: null },
          src_dirs: { value: 1 },
          top_dirs: { value: null },
        });
        const warned = `("could not open directory 'secret/': Permission denied")`;
        const listed = `git could not read all of the working tree ${warned}`;
        expect(m.not_found).toEqual([
          { at: "repos[app].files", reason: listed },
          {
            at: "repos[app].uncommitted",
            reason: `git could not compare all of the working tree ${warned}`,
          },
          { at: "measures.all", reason: listed },
          { at: "measures.inside", reason: listed },
          { at: "measures.capture", reason: listed },
          { at: "measures.top_dirs", reason: listed },
          { at: "components", reason: `in the repo 'app', ${listed}` },
        ]);
        expect(m.complete).toBe(false);
      } finally {
        await chmod(secret, 0o755);
      }
    },
  );

  it.skipIf(!POSIX || ROOT_USER)(
    "does not count the files of a working tree whose ignore file git could not read",
    async () => {
      const dir = await repo(
        "app",
        { "a.txt": "1\n", "logs/.gitignore": "*.log\n" },
        { "logs/x.log": "1\n" },
      );
      await chmod(join(dir, "logs", ".gitignore"), 0o000);
      try {
        const m = await measure(
          declare(
            [
              { id: "logs", kind: "file_count", repo: "app", include: ["logs/*"], unit: "f" },
              { id: "txt", kind: "file_count", repo: "app", include: ["*.txt"], unit: "f" },
            ],
            {},
            ["app"],
          ),
          NOW,
          ["app"],
        );
        expect(m.repos[0]?.files).toBeNull();
        // Only what may lie under logs/ is in doubt.
        expect(m.measures).toMatchObject({ logs: { value: null }, txt: { value: 1 } });
        const unread = `git could not read all of the working tree ("unable to access 'logs/.gitignore': Permission denied")`;
        expect(m.not_found).toEqual([
          { at: "repos[app].files", reason: unread },
          {
            at: "repos[app].uncommitted",
            reason: `git could not compare all of the working tree ("unable to access 'logs/.gitignore': Permission denied")`,
          },
          { at: "measures.logs", reason: unread },
          { at: "components", reason: `in the repo 'app', ${unread}` },
        ]);
      } finally {
        await chmod(join(dir, "logs", ".gitignore"), 0o644);
      }
    },
  );

  it.skipIf(!POSIX || ROOT_USER)(
    "does not count what a pattern may reach in a directory git could not open below it",
    async () => {
      const dir = await repo("app", { "src/a.ts": "1\n" });
      const hidden = join(dir, "src", "hidden");
      await mkdir(hidden);
      await writeFile(join(hidden, "b.ts"), "1\n");
      await chmod(hidden, 0o000);
      try {
        const deep = {
          id: "deep",
          kind: "file_count",
          repo: "app",
          include: ["src/**"],
          unit: "f",
        };
        const dirs = {
          id: "dirs",
          kind: "dir_count",
          repo: "app",
          path: "src",
          depth: 1,
          unit: "d",
        };
        const m = await measure(declare([deep, dirs]), NOW, ["app"]);
        expect(m.measures).toMatchObject({ deep: { value: null }, dirs: { value: null } });
        const reason = `git could not read all of the working tree ("could not open directory 'src/hidden/': Permission denied")`;
        expect(m.not_found).toContainEqual({ at: "measures.deep", reason });
        expect(m.not_found).toContainEqual({ at: "measures.dirs", reason });
      } finally {
        await chmod(hidden, 0o755);
      }
    },
  );

  it("does not take a ref under origin/main for it", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    git(dir, "update-ref", "refs/remotes/origin/main/x", "HEAD");
    const m = await measureRepos("app");
    expect(m.repos[0]).toMatchObject({ base: null, behind: null, ahead: null });
    expect(m.not_found).toEqual([]);
  });

  it("does not take a tag or a branch named like origin/main for it", async () => {
    const tagged = await repo("tagged", { "a.txt": "1\n" });
    git(tagged, "tag", "refs/remotes/origin/main");
    const branched = await repo("branched", { "a.txt": "1\n" });
    git(branched, "branch", "refs/remotes/origin/main");
    const m = await measureRepos("tagged", "branched");
    expect(m.repos.map((r) => [r.base, r.behind, r.ahead])).toEqual([
      [null, null, null],
      [null, null, null],
    ]);
    expect(m.not_found).toEqual([]);
  });

  it("does not take a tag named like an orphan branch for it", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    git(dir, "tag", "refs/heads/fresh");
    git(dir, "checkout", "-q", "--orphan", "fresh");
    const m = await measureRepos("app");
    expect(m.repos[0]).toMatchObject({ head: null, branch: "fresh", commits: 0 });
    expect(m.not_found).toEqual([]);
  });

  it("tells a broken origin/main, and one at an object that is not there, from a missing one", async () => {
    const broken = await repo("broken", { "a.txt": "1\n" });
    await mkdir(join(broken, ".git", "refs", "remotes", "origin"), { recursive: true });
    await writeFile(join(broken, ".git", "refs", "remotes", "origin", "main"), "garbage\n");
    const lost = await repo("lost", { "a.txt": "1\n" });
    await mkdir(join(lost, ".git", "refs", "remotes", "origin"), { recursive: true });
    await writeFile(
      join(lost, ".git", "refs", "remotes", "origin", "main"),
      `${"1234567890".repeat(4)}\n`,
    );
    const m = await measureRepos("broken", "lost");
    expect(m.repos.map((r) => [r.base, r.behind, r.ahead, r.fetched_at])).toEqual([
      ["origin/main", null, null, null],
      ["origin/main", null, null, null],
    ]);
    const isBroken = "refs/remotes/origin/main is a broken ref";
    const lostAt = "refs/remotes/origin/main points at an object that is not in the repository";
    expect(m.not_found).toEqual([
      { at: "repos[broken].behind", reason: isBroken },
      { at: "repos[broken].ahead", reason: isBroken },
      // Which commit the base is at is not known: whether it was fetched cannot be told.
      { at: "repos[broken].fetched_at", reason: isBroken },
      { at: "repos[lost].behind", reason: lostAt },
      { at: "repos[lost].ahead", reason: lostAt },
    ]);
  });

  it("does not read a branch at an object that is not there as one with no commit yet", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    await writeFile(join(dir, ".git", "refs", "heads", "main"), `${"1234567890".repeat(4)}\n`);
    const m = await measureRepos("app");
    expect(m.repos[0]).toMatchObject({ head: null, branch: "main", commits: null });
    expect(m.not_found).toContainEqual({
      at: "repos[app].head",
      reason: "HEAD does not name a commit",
    });
    expect(m.not_found).toContainEqual({
      at: "repos[app].commits",
      reason: "HEAD does not name a commit",
    });
  });

  it("does not read a HEAD git cannot resolve as a detached one", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    await writeFile(join(dir, ".git", "HEAD"), "ref: refs/heads/a..b\n");
    const m = await measureRepos("app");
    expect(m.repos[0]?.branch).toBeNull();
    expect(m.not_found).toContainEqual({
      at: "repos[app].branch",
      reason: "HEAD could not be read",
    });
  });

  it("does not count the files of a working tree whose index is broken", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    await writeFile(join(dir, ".git", "index"), "garbage");
    const m = await measureRepos("app");
    expect(m.repos[0]).toMatchObject({ files: null, uncommitted: null });
    expect(m.not_found).toContainEqual({
      at: "repos[app].files",
      reason: "the working tree could not be listed by git",
    });
  });

  it("keeps a branch name with a slash or a letter outside ASCII as it is", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    const name = "feature/caf\u00e9";
    git(dir, "checkout", "-q", "-b", name);
    const m = await measureRepos("app");
    expect(m.repos[0]?.branch).toBe(name);
  });

  it("does not give a branch name that is not valid UTF-8", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    const head = git(dir, "rev-parse", "HEAD").trim();
    const name = Buffer.concat([
      Buffer.from("refs/heads/x"),
      Buffer.from([0xff]),
      Buffer.from("y"),
    ]);
    await writeFile(
      join(dir, ".git", "packed-refs"),
      Buffer.concat([Buffer.from(`${head} `), name, Buffer.from("\n")]),
    );
    await writeFile(
      join(dir, ".git", "HEAD"),
      Buffer.concat([Buffer.from("ref: "), name, Buffer.from("\n")]),
    );
    const m = await measureRepos("app");
    expect(m.repos[0]).toMatchObject({ head, branch: null, commits: 1 });
    expect(m.not_found).toEqual([
      { at: "repos[app].branch", reason: "the name of HEAD's branch is not valid UTF-8" },
    ]);
  });

  it("counts no commit for a shallow repository with no commit yet", async () => {
    const upstream = await repo("upstream", { "a.txt": "1\n" });
    await commit(upstream, { "b.txt": "1\n" }, "second");
    const empty = join(root, "empty");
    await mkdir(empty);
    git(empty, "init", "-q", "-b", "main");
    git(
      empty,
      "fetch",
      "-q",
      "--depth",
      "1",
      `file://${upstream}`,
      "main:refs/remotes/origin/main",
    );
    const m = await measureRepos("empty");
    expect(m.repos[0]).toMatchObject({ head: null, commits: 0, behind: null, ahead: null });
    expect(m.not_found).toEqual([
      { at: "repos[empty].behind", reason: SHALLOW },
      { at: "repos[empty].ahead", reason: SHALLOW },
    ]);
  });

  it.skipIf(!POSIX)(
    "does not compare a repo with a submodule with a git older than 2.44",
    async () => {
      const dir = await repo("app", { "a.txt": "1\n" });
      const head = git(dir, "rev-parse", "HEAD").trim();
      git(dir, "update-index", "--add", "--cacheinfo", `160000,${head},sub`);
      git(dir, "commit", "-q", "-m", "submodule");
      await withWrappedGit(OLD_GIT, async () => {
        const m = await measureRepos("app");
        expect(m.repos[0]?.uncommitted).toBeNull();
        expect(m.not_found).toEqual([
          {
            at: "repos[app].uncommitted",
            reason:
              "the repo has a submodule, which git status looks into, and this git (older than 2.44) may fetch objects for it from its remote",
          },
        ]);
      });
      if (REFUSES_LAZY_FETCH) {
        expect((await measureRepos("app")).repos[0]?.uncommitted).toEqual(expect.any(Number));
      }
    },
  );

  it.skipIf(!POSIX)(
    "does not count commits when git cannot say whether the history is cut short",
    async () => {
      await repo("app", { "a.txt": "1\n" });
      await withWrappedGit(NO_SHALLOW_OPTION, async () => {
        const m = await measureRepos("app");
        expect(m.repos[0]).toMatchObject({ commits: null, behind: null, ahead: null, files: 1 });
        const unknown = "could not tell whether the history of the repo is complete";
        expect(m.not_found).toEqual([
          { at: "repos[app].commits", reason: unknown },
          { at: "repos[app].behind", reason: unknown },
          { at: "repos[app].ahead", reason: unknown },
          { at: "effort.commits[app]", reason: unknown },
        ]);
      });
    },
  );

  it.skipIf(!POSIX || !SSH_KEYGEN)(
    "reads the time of a signed commit without its signature",
    async () => {
      const dir = await repo("app", { "a.txt": "1\n" });
      const key = join(root, "key");
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", key]);
      const pub = (await readFile(`${key}.pub`, "utf8")).trim();
      await writeFile(join(root, "allowed"), `test@example.com ${pub}\n`);
      git(dir, "config", "gpg.format", "ssh");
      git(dir, "config", "user.signingkey", key);
      git(dir, "config", "gpg.ssh.allowedSignersFile", join(root, "allowed"));
      execFileSync("git", ["commit", "-q", "--allow-empty", "-S", "-m", "signed"], {
        cwd: dir,
        env: { ...GIT_ENV, GIT_COMMITTER_DATE: "2026-10-04T23:30:00+09:00" },
      });
      git(dir, "config", "log.showSignature", "true");
      // What the date would read with the signature in the way.
      expect(git(dir, "log", "-1", "--format=%cI")).toContain("Good");
      const m = await measureRepos("app");
      expect(m.repos[0]?.last_commit).toBe("2026-10-04T23:30:00+09:00");
    },
  );

  it("counts every commit origin/main has that HEAD does not, merges and all", async () => {
    const upstream = await repo("upstream", { "a.txt": "1\n" });
    git(root, "clone", "-q", upstream, "app");
    git(upstream, "checkout", "-q", "-b", "side");
    await commit(upstream, { "s.txt": "1\n" }, "side");
    git(upstream, "checkout", "-q", "main");
    await commit(upstream, { "m.txt": "1\n" }, "main");
    git(upstream, "merge", "-q", "--no-ff", "-m", "merge", "side");
    git(join(root, "app"), "fetch", "-q");
    const m = await measureRepos("app");
    expect(m.repos[0]).toMatchObject({ behind: 3, ahead: 0 });
  });

  it("counts the commits HEAD has that its base does not, merges and all", async () => {
    const upstream = await repo("upstream", { "a.txt": "1\n" });
    git(root, "clone", "-q", upstream, "app");
    const app = join(root, "app");
    git(app, "config", "user.email", "test@example.com");
    git(app, "config", "user.name", "test");
    git(app, "checkout", "-q", "-b", "side");
    await commit(app, { "s.txt": "1\n" }, "side");
    git(app, "checkout", "-q", "main");
    await commit(app, { "m.txt": "1\n" }, "main");
    git(app, "merge", "-q", "--no-ff", "-m", "merge", "side");
    const m = await measureRepos("app");
    expect(m.repos[0]).toMatchObject({ base: "origin/main", behind: 0, ahead: 3 });
  });

  describe("when the base was last fetched", () => {
    const AT = new Date("2026-10-04T12:00:00.000Z");
    const LATER = new Date("2026-10-04T13:00:00.000Z");

    // A clone of a new upstream at `name`, with the upstream: origin/HEAD names main.
    async function cloned(name: string): Promise<{ upstream: string; dir: string }> {
      const upstream = await repo(`${name}-upstream`, { "a.txt": "1\n" });
      git(upstream, "branch", "feature");
      git(root, "clone", "-q", upstream, name);
      return { upstream, dir: join(root, name) };
    }

    function fetchHeadOf(dir: string): string {
      return join(dir, git(dir, "rev-parse", "--git-path", "FETCH_HEAD").trim());
    }

    it("is when FETCH_HEAD was written by a fetch of the base from origin, merged into HEAD's branch or not", async () => {
      const { upstream, dir } = await cloned("app");
      await commit(upstream, { "b.txt": "1\n" }, "upstream moves on");
      // A branch with no upstream: main is fetched as not for merge.
      git(dir, "checkout", "-q", "-b", "topic");
      git(dir, "fetch", "-q");
      expect(await readFile(fetchHeadOf(dir), "utf8")).toContain(
        "\tnot-for-merge\tbranch 'main' of ",
      );
      await utimes(fetchHeadOf(dir), AT, AT);
      const m = await measureRepos("app");
      expect(m.repos[0]).toMatchObject({
        branch: "topic",
        base: "origin/main",
        behind: 1,
        ahead: 0,
        fetched_at: AT.toISOString(),
      });
      expect(m.complete).toBe(true);
    });

    it("is null, with no entry, when FETCH_HEAD does not show the base fetched from origin at its commit", async () => {
      // Never fetched since the clone, which writes no FETCH_HEAD.
      const never = await cloned("never");
      await expect(stat(join(never.dir, ".git", "FETCH_HEAD"))).rejects.toThrow();
      // The last fetch failed: it emptied FETCH_HEAD and moved its time.
      const failed = await cloned("failed");
      git(failed.dir, "fetch", "-q");
      expect(() =>
        execFileSync("git", ["fetch", "-q", "origin", "nosuch"], {
          cwd: failed.dir,
          env: GIT_ENV,
          stdio: "ignore",
        }),
      ).toThrow();
      expect((await stat(fetchHeadOf(failed.dir))).size).toBe(0);
      // Only another branch was fetched since.
      const branch = await cloned("branch");
      git(branch.dir, "fetch", "-q");
      git(branch.dir, "fetch", "-q", "origin", "feature");
      expect(await readFile(fetchHeadOf(branch.dir), "utf8")).not.toContain("branch 'main'");
      // Another remote, at another URL, whose main is at the same commit was fetched since.
      const other = await cloned("other");
      git(other.dir, "fetch", "-q");
      git(other.dir, "remote", "add", "copy", join(root, "copy"));
      git(root, "clone", "-q", "--bare", other.upstream, "copy");
      git(other.dir, "fetch", "-q", "copy");
      const tip = git(other.dir, "rev-parse", "refs/remotes/origin/main").trim();
      expect(await readFile(fetchHeadOf(other.dir), "utf8")).toContain(
        `${tip}\tnot-for-merge\tbranch 'main' of `,
      );
      // A push moved origin/main since the last fetch.
      const bare = join(root, "pushed.git");
      git(root, "clone", "-q", "--bare", other.upstream, bare);
      git(root, "clone", "-q", bare, "pushed");
      const pushed = join(root, "pushed");
      git(pushed, "fetch", "-q");
      git(pushed, "config", "user.email", "test@example.com");
      git(pushed, "config", "user.name", "test");
      await commit(pushed, { "p.txt": "1\n" }, "pushed");
      git(pushed, "push", "-q", "origin", "main");
      for (const dir of [failed.dir, branch.dir, other.dir, pushed]) {
        await utimes(fetchHeadOf(dir), AT, AT);
      }
      const m = await measureRepos("never", "failed", "branch", "other", "pushed");
      expect(m.repos.map((r) => [r.base, r.behind, r.fetched_at])).toEqual([
        ["origin/main", 0, null],
        ["origin/main", 0, null],
        ["origin/main", 0, null],
        ["origin/main", 0, null],
        ["origin/main", 0, null],
      ]);
      expect(m.not_found).toEqual([]);
      expect(m.complete).toBe(true);
    });

    it("reads the FETCH_HEAD of the worktree measured, not a fetch in another worktree", async () => {
      const { upstream, dir } = await cloned("app");
      git(dir, "fetch", "-q");
      git(dir, "worktree", "add", "-q", "-b", "side", join(root, "wt"));
      await commit(upstream, { "b.txt": "1\n" }, "upstream moves on");
      const wt = join(root, "wt");
      git(wt, "fetch", "-q");
      // Where a linked worktree's FETCH_HEAD is, git gives as an absolute path.
      const own = git(wt, "rev-parse", "--git-path", "FETCH_HEAD").trim();
      expect(isAbsolute(own)).toBe(true);
      await utimes(own, AT, AT);
      await utimes(fetchHeadOf(dir), LATER, LATER);
      const m = await measureRepos("app", "wt");
      // The fetch in wt moved origin/main past the commit app's FETCH_HEAD holds.
      expect(m.repos.map((r) => [r.base, r.behind, r.fetched_at])).toEqual([
        ["origin/main", 1, null],
        ["origin/main", 1, AT.toISOString()],
      ]);
      expect(m.not_found).toEqual([]);
    });

    it.skipIf(!POSIX)(
      "takes origin's URL as git writes it in FETCH_HEAD: without a user, slashes or .git at its end",
      async () => {
        const upstream = await repo("upstream", { "a.txt": "1\n" });
        // A directory with '@' in its name, under one without.
        const at = join(root, "a@b");
        await mkdir(at);
        git(at, "clone", "-q", "--bare", upstream, "up.git");
        const bare = join(at, "up.git");
        // An ssh that runs the command it is given here, so nothing is sent.
        const ssh = join(root, "fake-ssh");
        await writeFile(
          ssh,
          '#!/bin/sh\nfor last; do :; done\nPATH="$(git --exec-path):$PATH" exec sh -c "$last"\n',
        );
        await chmod(ssh, 0o755);
        const env = { ...GIT_ENV, GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: "simple" };
        const urls: Record<string, string> = {
          scp: `me@fakehost:${bare}/`,
          password: `ssh://me:secret@fakehost${bare}`,
          scheme: `git+ssh://me@fakehost${bare}`,
          // '@' in the path, after the first '/': kept as it is.
          path: `ssh://fakehost${bare}`,
          // '@' with no ':' after it: kept as it is.
          scpPath: `fakehost:${bare}`,
          local: `${bare}/`,
        };
        for (const [name, url] of Object.entries(urls)) {
          const dir = join(root, name);
          await mkdir(dir);
          git(dir, "init", "-q", "-b", "main");
          git(dir, "remote", "add", "origin", url);
          execFileSync("git", ["fetch", "-q", "origin"], { cwd: dir, env, stdio: "ignore" });
          await utimes(fetchHeadOf(dir), AT, AT);
        }
        const written = await readFile(fetchHeadOf(join(root, "password")), "utf8");
        expect(written).toContain(`branch 'main' of ssh://fakehost${join(at, "up")}\n`);
        const m = await measureRepos(...Object.keys(urls));
        expect(m.repos.map((r) => [r.path, r.base, r.fetched_at])).toEqual(
          Object.keys(urls).map((name) => [name, "origin/main", AT.toISOString()]),
        );
        expect(m.not_found).toEqual([]);
      },
    );

    it("does not take a FETCH_HEAD line of another URL, or of a tag, for the base's", async () => {
      const dir = await repo("app", { "a.txt": "1\n" });
      const tip = git(dir, "rev-parse", "HEAD").trim();
      git(dir, "update-ref", "refs/remotes/origin/main", tip);
      git(dir, "remote", "add", "origin", "https://user:token@example.com/x/app.git/");
      const fetchHead = join(dir, ".git", "FETCH_HEAD");
      const measured = async (lines: string[]) => {
        await writeFile(fetchHead, lines.map((l) => `${l}\n`).join(""));
        await utimes(fetchHead, AT, AT);
        return (await measureRepos("app")).repos[0]?.fetched_at;
      };
      // As git writes it: the user and the token, the slash and .git left out.
      expect(await measured([`${tip}\t\tbranch 'main' of https://example.com/x/app`])).toBe(
        AT.toISOString(),
      );
      expect(
        await measured([`${tip}\t\tbranch 'main' of https://example.com/x/app.git`]),
      ).toBeNull();
      expect(await measured([`${tip}\t\ttag 'main' of https://example.com/x/app`])).toBeNull();
      expect(
        await measured([`${tip}\tnot-for-merge\tbranch 'main' of https://example.com/x/apps`]),
      ).toBeNull();
      // A scheme git would not take as one keeps the user.
      git(dir, "remote", "set-url", "origin", "my_scheme://user@example.com/x/app");
      expect(
        await measured([`${tip}\t\tbranch 'main' of my_scheme://example.com/x/app`]),
      ).toBeNull();
      expect(
        await measured([`${tip}\t\tbranch 'main' of my_scheme://user@example.com/x/app`]),
      ).toBe(AT.toISOString());
      // Every slash at the end goes before the .git.
      git(dir, "remote", "set-url", "origin", "https://example.com/x/app.git//");
      expect(await measured([`${tip}\t\tbranch 'main' of https://example.com/x/app`])).toBe(
        AT.toISOString(),
      );
      // A local path, with a '/' before its first ':', keeps what has an '@'.
      git(dir, "remote", "set-url", "origin", "/srv/a@b:c/app.git");
      expect(await measured([`${tip}\t\tbranch 'main' of /srv/a@b:c/app`])).toBe(AT.toISOString());
      // Only one .git goes.
      git(dir, "remote", "set-url", "origin", "https://example.com/x/app.git.git");
      expect(await measured([`${tip}\t\tbranch 'main' of https://example.com/x/app`])).toBeNull();
      expect(await measured([`${tip}\t\tbranch 'main' of https://example.com/x/app.git`])).toBe(
        AT.toISOString(),
      );
      // A name of five characters keeps its .git.
      git(dir, "remote", "set-url", "origin", "a.git");
      expect(await measured([`${tip}\t\tbranch 'main' of a`])).toBeNull();
      expect(await measured([`${tip}\t\tbranch 'main' of a.git`])).toBe(AT.toISOString());
    });

    it.skipIf(!POSIX || ROOT_USER)("says why when FETCH_HEAD cannot be read", async () => {
      const locked = await cloned("locked");
      git(locked.dir, "fetch", "-q");
      await chmod(fetchHeadOf(locked.dir), 0o000);
      const folder = await cloned("folder");
      await mkdir(join(folder.dir, ".git", "FETCH_HEAD"));
      try {
        const m = await measureRepos("locked", "folder");
        expect(m.repos.map((r) => [r.base, r.behind, r.fetched_at])).toEqual([
          ["origin/main", 0, null],
          ["origin/main", 0, null],
        ]);
        expect(m.not_found).toEqual([
          { at: "repos[locked].fetched_at", reason: "FETCH_HEAD could not be read (EACCES)" },
          { at: "repos[folder].fetched_at", reason: "FETCH_HEAD could not be read (EISDIR)" },
        ]);
        expect(m.complete).toBe(false);
      } finally {
        await chmod(fetchHeadOf(locked.dir), 0o644);
      }
    });

    it("matches a branch and a URL of origin that are not ASCII, as git writes them", async () => {
      // An upstream under a directory not named in ASCII, whose default branch is not ASCII either.
      await mkdir(join(root, "\u4e0a\u6d41"));
      const upstream = await repo(join("\u4e0a\u6d41", "up"), { "a.txt": "1\n" });
      git(upstream, "branch", "-m", "main", "d\u00e9v'x");
      git(root, "clone", "-q", upstream, "app");
      const dir = join(root, "app");
      git(dir, "fetch", "-q");
      await utimes(fetchHeadOf(dir), AT, AT);
      const m = await measureRepos("app");
      expect(m.repos[0]).toMatchObject({
        base: "origin/d\u00e9v'x",
        behind: 0,
        ahead: 0,
        fetched_at: AT.toISOString(),
      });
      expect(m.not_found).toEqual([]);
    });

    it("takes a later fetch with --append, which leaves origin's line, for the last fetch", async () => {
      const { dir } = await cloned("app");
      git(dir, "fetch", "-q");
      await utimes(fetchHeadOf(dir), AT, AT);
      git(dir, "remote", "add", "copy", join(root, "copy"));
      git(root, "clone", "-q", "--bare", join(root, "app-upstream"), "copy");
      git(dir, "fetch", "-q", "--append", "copy");
      await utimes(fetchHeadOf(dir), LATER, LATER);
      const m = await measureRepos("app");
      expect(m.repos[0]?.fetched_at).toBe(LATER.toISOString());
    });

    it("takes a fetch from another remote at origin's URL for one from origin", async () => {
      const { upstream, dir } = await cloned("app");
      git(dir, "remote", "add", "mirror", upstream);
      git(dir, "fetch", "-q", "mirror");
      await utimes(fetchHeadOf(dir), AT, AT);
      const m = await measureRepos("app");
      expect(m.repos[0]?.fetched_at).toBe(AT.toISOString());
    });

    it.skipIf(!POSIX || ROOT_USER)(
      "keeps why fetched_at was not measured in the digest",
      async () => {
        const { dir } = await cloned("app");
        const fetchHead = join(dir, ".git", "FETCH_HEAD");
        const declaration = declare([], {}, ["app"]);
        await mkdir(fetchHead);
        const folder = await measure(declaration, NOW, ["app"]);
        await rm(fetchHead, { recursive: true });
        await writeFile(fetchHead, "");
        await chmod(fetchHead, 0o000);
        try {
          const locked = await measure(declaration, NOW, ["app"]);
          expect(folder.not_found).toEqual([
            { at: "repos[app].fetched_at", reason: "FETCH_HEAD could not be read (EISDIR)" },
          ]);
          expect(locked.not_found).toEqual([
            { at: "repos[app].fetched_at", reason: "FETCH_HEAD could not be read (EACCES)" },
          ]);
          expect(locked.repos).toEqual(folder.repos);
          expect(locked.digest).not.toBe(folder.digest);
        } finally {
          await chmod(fetchHead, 0o644);
        }
      },
    );

    it.skipIf(!POSIX)("says why when git stops before telling the URL of origin", async () => {
      const { dir } = await cloned("app");
      git(dir, "fetch", "-q");
      await withWrappedGit('for a in "$@"; do [ "$a" = get-url ] && kill -9 $$; done', async () => {
        const m = await measureRepos("app");
        expect(m.repos[0]).toMatchObject({ base: "origin/main", behind: 0, fetched_at: null });
        expect(m.not_found).toEqual([
          { at: "repos[app].fetched_at", reason: "the URL of origin could not be read" },
        ]);
      });
    });

    it.skipIf(!POSIX)("says why when git cannot say where FETCH_HEAD is", async () => {
      const { dir } = await cloned("app");
      git(dir, "fetch", "-q");
      await withWrappedGit('for a in "$@"; do [ "$a" = --git-path ] && exit 1; done', async () => {
        const m = await measureRepos("app");
        expect(m.repos[0]).toMatchObject({ base: "origin/main", behind: 0, fetched_at: null });
        expect(m.not_found).toEqual([
          { at: "repos[app].fetched_at", reason: "where FETCH_HEAD is could not be read" },
        ]);
      });
    });

    it("is left out of the digest: a fetch that brings nothing, or fails, does not move it", async () => {
      const { dir } = await cloned("app");
      git(dir, "fetch", "-q");
      await utimes(fetchHeadOf(dir), AT, AT);
      const declaration = declare([], {}, ["app"]);
      const first = await measure(declaration, NOW, ["app"]);
      expect(first.repos[0]?.fetched_at).toBe(AT.toISOString());
      await utimes(fetchHeadOf(dir), LATER, LATER);
      const later = await measure(declaration, NOW, ["app"]);
      expect(later.repos[0]?.fetched_at).toBe(LATER.toISOString());
      expect(later.digest).toBe(first.digest);
      expect(() =>
        execFileSync("git", ["fetch", "-q", "origin", "nosuch"], {
          cwd: dir,
          env: GIT_ENV,
          stdio: "ignore",
        }),
      ).toThrow();
      const failed = await measure(declaration, NOW, ["app"]);
      expect(failed.repos[0]?.fetched_at).toBeNull();
      expect(failed.digest).toBe(first.digest);
    });
  });

  it("ignores a GIT_DIR in the environment", async () => {
    const app = await repo("app", { "a.txt": "1\n" });
    const other = await repo("other", { "z.txt": "1\n" });
    await commit(other, { "y.txt": "1\n" }, "second");
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, ".git");
    try {
      const m = await measureRepos("app");
      expect(m.repos[0]).toMatchObject({
        head: git(app, "rev-parse", "HEAD").trim(),
        commits: 1,
        files: 1,
      });
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });
});

describe("measureBoard: the trail section", () => {
  const decided = (
    sessionId: string,
    evt: string,
    id: string,
    title: string,
    occurredAt: string,
    kind?: "decision" | "track",
  ): string =>
    line(sessionId, evt, {
      type: "decision_recorded",
      decision_id: id,
      title,
      occurred_at: occurredAt,
      ...(kind === undefined ? {} : { kind }),
    });

  it("lists the open tracks newest first, then by id, with their titles as recorded", async () => {
    const s1 = SES("S01");
    const s2 = SES("S02");
    await placeSession(
      s1,
      decided(s1, "E01", DEC("D01"), "  oldest, with spaces  ", "2026-09-01T00:00:00Z", "track") +
        decided(s1, "E02", DEC("D02"), "a decision", "2026-09-05T00:00:00Z") +
        decided(s1, "E03", DEC("D03"), "same time, lower id", "2026-09-10T00:00:00Z", "track"),
    );
    await placeSession(
      s2,
      decided(s2, "E04", DEC("D04"), "same time, higher id", "2026-09-10T00:00:00Z", "track") +
        decided(s2, "E05", DEC("D05"), "voided", "2026-09-20T00:00:00Z", "track") +
        line(s2, "E06", { type: "decision_voided", decision_id: DEC("D05") }),
    );
    const m = await measure(declare([]));
    expect(m.trail).toEqual({
      decisions_all: 5,
      decisions_live: 4,
      tracks_open: [
        { id: DEC("D04"), title: "same time, higher id" },
        { id: DEC("D03"), title: "same time, lower id" },
        { id: DEC("D01"), title: "  oldest, with spaces  " },
      ],
    });
    expect(m.complete).toBe(true);
  });

  it("counts a decision recorded twice under one id once, by its earliest record", async () => {
    // The earliest record is neither the first nor the last one read.
    const [s1, s2, s3] = [SES("S01"), SES("S02"), SES("S03")];
    await placeSession(
      s1,
      decided(s1, "E01", DEC("D01"), "middle", "2026-09-02T00:00:00Z", "track"),
    );
    await placeSession(
      s2,
      decided(s2, "E02", DEC("D01"), "first", "2026-09-01T00:00:00Z", "track"),
    );
    await placeSession(s3, decided(s3, "E03", DEC("D01"), "last", "2026-09-03T00:00:00Z", "track"));
    const counts = [
      { id: "all", kind: "trail_count", of: "decisions_all", unit: "decisions" },
      { id: "live", kind: "trail_count", of: "decisions_live", unit: "decisions" },
      { id: "tracks", kind: "trail_count", of: "tracks_open", unit: "tracks" },
    ];
    const m = await measure(declare(counts));
    expect(m.trail).toEqual({
      decisions_all: 1,
      decisions_live: 1,
      tracks_open: [{ id: DEC("D01"), title: "first" }],
    });
    expect(m.measures).toMatchObject({
      all: { value: 1 },
      live: { value: 1 },
      tracks: { value: 1 },
    });
  });

  it("closes a track voided before it was recorded", async () => {
    const s1 = SES("S01");
    const s2 = SES("S02");
    await placeSession(s1, line(s1, "E01", { type: "decision_voided", decision_id: DEC("D01") }));
    await placeSession(s2, decided(s2, "E02", DEC("D01"), "t", "2026-09-01T00:00:00Z", "track"));
    const m = await measure(declare([]));
    expect(m.trail).toEqual({ decisions_all: 1, decisions_live: 0, tracks_open: [] });
  });

  it("orders the tracks by instant, whatever offset each time is written with", async () => {
    const s1 = SES("S01");
    await placeSession(
      s1,
      // 09:00+09:00 is 00:00Z, an hour before 01:00Z, though it sorts after it as text.
      decided(s1, "E01", DEC("D01"), "earlier", "2026-09-10T09:00:00+09:00", "track") +
        decided(s1, "E02", DEC("D02"), "later", "2026-09-10T01:00:00.500Z", "track"),
    );
    const m = await measure(declare([]));
    expect(m.trail.tracks_open?.map((t) => t.title)).toEqual(["later", "earlier"]);
  });

  it("takes whether a decision is a track from its earliest record too", async () => {
    const [s1, s2] = [SES("S01"), SES("S02")];
    await placeSession(
      s1,
      decided(s1, "E01", DEC("D01"), "a decision first", "2026-09-01T00:00:00Z", "decision") +
        decided(s1, "E02", DEC("D02"), "a track first", "2026-09-01T00:00:00Z", "track"),
    );
    await placeSession(
      s2,
      decided(s2, "E03", DEC("D01"), "then a track", "2026-09-02T00:00:00Z", "track") +
        decided(s2, "E04", DEC("D02"), "then a decision", "2026-09-02T00:00:00Z", "decision"),
    );
    const m = await measure(declare([]));
    expect(m.trail.tracks_open).toEqual([{ id: DEC("D02"), title: "a track first" }]);
  });

  it("does not let a void of a decision never recorded take a live one away", async () => {
    const s1 = SES("S01");
    await placeSession(
      s1,
      decided(s1, "E01", DEC("D01"), "kept", "2026-09-01T00:00:00Z") +
        line(s1, "E02", { type: "decision_voided", decision_id: DEC("D99") }),
    );
    const m = await measure(declare([]));
    expect(m.trail).toMatchObject({ decisions_all: 1, decisions_live: 1 });
  });

  it("is not measured when a complete line is not an event, even as the last line", async () => {
    const s1 = SES("S01");
    const good = decided(s1, "E01", DEC("D01"), "a", "2026-09-01T00:00:00Z");
    // Complete JSON, but not an event of the schema: not a write in progress.
    const off = line(s1, "E02", {
      type: "decision_recorded",
      decision_id: DEC("D02"),
      title: "b",
      kind: "plan",
    }).trimEnd();
    await placeSession(s1, good + off);
    const m = await measure(declare([]));
    expect(m.trail).toEqual({ decisions_all: null, decisions_live: null, tracks_open: null });
    expect(m.not_found).toEqual([
      { at: "trail", reason: "1 event line could not be read, so decisions may be missing" },
      {
        at: "review_gaps",
        reason: "1 event line could not be read, so the counts are not known",
      },
      {
        at: "effort.active_ms",
        reason: "1 event line could not be read, so the time and tokens are not known",
      },
      {
        at: "effort.output_tokens",
        reason: "1 event line could not be read, so the time and tokens are not known",
      },
    ]);
    expect(m.complete).toBe(false);
  });

  it("counts every line that is not JSON but a torn last one", async () => {
    const [s1, s2, s3] = [SES("S01"), SES("S02"), SES("S03")];
    const ok = (sessionId: string, evt: string, id: string) =>
      decided(sessionId, evt, id, "t", "2026-09-01T00:00:00Z");
    // Torn: the last line, with no newline after it.
    await placeSession(s1, `${ok(s1, "E01", DEC("D01"))}{"torn`);
    const torn = await measure(declare([]));
    expect(torn.trail.decisions_all).toBe(1);
    expect(torn.review_gaps.gaps).toBe(0);
    // Not torn: a last line that is not JSON but ends with a newline.
    await placeSession(s2, `${ok(s2, "E02", DEC("D02"))}{"ended\n`);
    // Not torn: not the last line, in a file that does not end with a newline.
    await placeSession(s3, `{"early\n${ok(s3, "E03", DEC("D03")).trimEnd()}`);
    const m = await measure(declare([]));
    expect(m.not_found).toEqual([
      { at: "trail", reason: "2 event lines could not be read, so decisions may be missing" },
      {
        at: "review_gaps",
        reason: "2 event lines could not be read, so the counts are not known",
      },
      {
        at: "effort.active_ms",
        reason: "2 event lines could not be read, so the time and tokens are not known",
      },
      {
        at: "effort.output_tokens",
        reason: "2 event lines could not be read, so the time and tokens are not known",
      },
    ]);
  });

  it("counts many lines that are not JSON, each once", async () => {
    const s1 = SES("S01");
    await placeSession(s1, `${'{"bad\n'.repeat(3000)}{"torn`);
    const m = await measure(declare([]));
    expect(m.not_found).toEqual([
      { at: "trail", reason: "3000 event lines could not be read, so decisions may be missing" },
      {
        at: "review_gaps",
        reason: "3000 event lines could not be read, so the counts are not known",
      },
      {
        at: "effort.active_ms",
        reason: "3000 event lines could not be read, so the time and tokens are not known",
      },
      {
        at: "effort.output_tokens",
        reason: "3000 event lines could not be read, so the time and tokens are not known",
      },
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "is not measured when an entry named as a session is not a directory",
    async () => {
      const s1 = SES("S01");
      await placeSession(s1, decided(s1, "E01", DEC("D01"), "t", "2026-09-01T00:00:00Z", "track"));
      await symlink(join(paths.sessions, s1), join(paths.sessions, SES("S02")));
      await writeFile(join(paths.sessions, SES("S03")), "not a session\n");
      const m = await measure(declare([]));
      expect(m.trail).toEqual({ decisions_all: null, decisions_live: null, tracks_open: null });
      expect(m.not_found).toEqual([
        {
          at: "trail",
          reason:
            "2 session entries are not a directory (a symlink or a file), so decisions may be missing",
        },
        {
          at: "review_gaps",
          reason:
            "2 session entries are not a directory (a symlink or a file), so the counts are not known",
        },
        {
          at: "freshness.newest_session_at",
          reason:
            "2 session entries are not a directory (a symlink or a file), so the newest may be missing",
        },
        {
          at: "effort.active_ms",
          reason:
            "2 session entries are not a directory (a symlink or a file), so the time and tokens are not known",
        },
        {
          at: "effort.output_tokens",
          reason:
            "2 session entries are not a directory (a symlink or a file), so the time and tokens are not known",
        },
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "is not measured when a session's events.jsonl or session.yaml is not a regular file",
    async () => {
      const s1 = SES("S01");
      const s2 = SES("S02");
      await placeSession(s1, decided(s1, "E01", DEC("D01"), "t", "2026-09-01T00:00:00Z", "track"));
      await placeSession(s2, decided(s2, "E02", DEC("D02"), "u", "2026-09-02T00:00:00Z", "track"));
      // A FIFO at events.jsonl: the trail, the review gaps and the effort read
      // the events, and opening it would block.
      const events = join(paths.sessions, s1, "events.jsonl");
      await rm(events);
      execFileSync("mkfifo", [events]);
      const m = await measure(declare([]));
      expect(m.trail).toEqual({ decisions_all: null, decisions_live: null, tracks_open: null });
      expect(m.not_found).toEqual([
        { at: "trail", reason: "the sessions of the workspace could not be read" },
        { at: "review_gaps", reason: "1 session could not be read, so the counts are not known" },
        {
          at: "effort.active_ms",
          reason: "1 session could not be read, so the time and tokens are not known",
        },
        {
          at: "effort.output_tokens",
          reason: "1 session could not be read, so the time and tokens are not known",
        },
      ]);
      // A symlink at session.yaml instead: the trail does not read it; the
      // freshness, the review gaps and the effort do, and leave it out.
      await rm(events);
      await writeFile(events, decided(s1, "E01", DEC("D01"), "t", "2026-09-01T00:00:00Z", "track"));
      const yaml = join(paths.sessions, s2, "session.yaml");
      const outside = join(paths.root, "..", "outside-session.yaml");
      await rename(yaml, outside);
      await symlink(outside, yaml);
      const n = await measure(declare([]));
      expect(n.trail.decisions_all).toBe(2);
      expect(n.not_found).toEqual([
        { at: "review_gaps", reason: "1 session could not be read, so the counts are not known" },
        {
          at: "freshness.newest_session_at",
          reason: "1 session could not be read, so the newest may be missing",
        },
        {
          at: "effort.active_ms",
          reason: "1 session could not be read, so the time and tokens are not known",
        },
        {
          at: "effort.output_tokens",
          reason: "1 session could not be read, so the time and tokens are not known",
        },
      ]);
    },
  );

  it.skipIf(
    process.platform === "win32" ||
      (typeof process.getuid === "function" && process.getuid() === 0),
  )("is not measured when the sessions cannot be listed", async () => {
    await chmod(paths.sessions, 0o000);
    try {
      const m = await measure(declare([]));
      expect(m.trail).toEqual({ decisions_all: null, decisions_live: null, tracks_open: null });
      expect(m.not_found).toEqual([
        { at: "trail", reason: "the sessions of the workspace could not be read" },
        { at: "integrity", reason: "the sessions of the workspace could not be read" },
        { at: "review_gaps", reason: "the sessions of the workspace could not be read" },
        {
          at: "freshness.newest_session_at",
          reason: "the sessions of the workspace could not be read",
        },
        { at: "effort.active_ms", reason: "the sessions of the workspace could not be read" },
        { at: "effort.output_tokens", reason: "the sessions of the workspace could not be read" },
      ]);
    } finally {
      await chmod(paths.sessions, 0o755);
    }
  });

  it("reads the decisions once for the section and every measure", async () => {
    const s1 = SES("S01");
    await placeSession(s1, `{"bad\n${decided(s1, "E01", DEC("D01"), "t", "2026-09-01T00:00:00Z")}`);
    const warned: number[] = [];
    await measureBoard({
      declaration: declare([
        { id: "all", kind: "trail_count", of: "decisions_all", unit: "decisions" },
        { id: "live", kind: "trail_count", of: "decisions_live", unit: "decisions" },
      ]),
      root,
      repos: [],
      paths,
      now: NOW,
      measuredWith: WITH,
      portfolioConfigPath: PORTFOLIO(),
      probeImports: NOTHING_TO_IMPORT,
      onReplayWarning: (warning) => warned.push(warning.line),
    });
    expect(warned).toEqual([1]);
  });

  it("is in the digest", async () => {
    const declaration = declare([]);
    const first = await measure(declaration);
    const s1 = SES("S01");
    await placeSession(s1, decided(s1, "E01", DEC("D01"), "t", "2026-09-01T00:00:00Z", "track"));
    expect((await measure(declaration)).digest).not.toBe(first.digest);
  });

  it("does not read the tasks unless a measure counts them", async () => {
    await writeFile(join(paths.tasks, `${TASK("T01")}.md`), "not a task\n");
    const skipped: string[] = [];
    const run = (measures: Record<string, unknown>[]) =>
      measureBoard({
        declaration: declare(measures),
        root,
        repos: [],
        paths,
        now: NOW,
        measuredWith: WITH,
        portfolioConfigPath: PORTFOLIO(),
        probeImports: NOTHING_TO_IMPORT,
        onTaskSkip: (taskId) => skipped.push(taskId),
      });
    const quiet = await run([]);
    expect(skipped).toEqual([]);
    expect(quiet.complete).toBe(true);
    const counted = await run([{ id: "tasks", kind: "trail_count", of: "tasks", unit: "tasks" }]);
    expect(skipped).toEqual([TASK("T01")]);
    expect(counted.not_found).toEqual([
      { at: "measures.tasks", reason: "1 task could not be read" },
    ]);
  });
});

describe("measureBoard: the integrity section", () => {
  // A session whose events are chained, with session.yaml at `status` and the
  // head anchor (`anchor: false` leaves it out, a number writes a wrong
  // count), or no session.yaml at all.
  async function placeChained(
    id: string,
    options: { status?: string; anchor?: boolean | number; yaml?: boolean; version?: string } = {},
  ): Promise<void> {
    const dir = join(paths.sessions, id);
    await mkdir(dir, { recursive: true });
    const events = ["E01", "E02"].map(
      (evt) => JSON.parse(line(id, evt, { type: "note_added", body: evt })) as Event,
    );
    const { lines, headHash, count } = chainEvents(events, id);
    await writeFile(join(dir, "events.jsonl"), `${lines.join("\n")}\n`);
    if (options.yaml === false) return;
    const anchor = options.anchor ?? true;
    await writeFile(
      join(dir, "session.yaml"),
      stringify({
        schema_version: options.version ?? "0.1.0",
        session: {
          id,
          label: "fixture",
          task_id: null,
          workspace_id: WS,
          source: { kind: "terminal", version: "0.1.0" },
          started_at: "2026-10-01T00:00:00Z",
          status: options.status ?? "completed",
          working_directory: "/tmp/fixture",
          invocation: { command: "echo", args: [], exit_code: 0 },
          related_files: [],
          events_log: "events.jsonl",
          ...(anchor === false
            ? {}
            : {
                integrity: {
                  head_hash: headHash,
                  event_count: typeof anchor === "number" ? anchor : count,
                },
              }),
        },
      }),
    );
  }

  it("counts the sessions of each status basou verify gives, every status included", async () => {
    await placeChained(SES("S01"));
    await placeChained(SES("S02"));
    await placeSession(SES("S03"), line(SES("S03"), "E01", { type: "note_added", body: "x" }));
    const m = await measure(declare([]));
    expect(m.integrity).toEqual({
      by_status: {
        verified: 2,
        unchained: 1,
        empty: 0,
        incomplete: 0,
        in_progress: 0,
        unsupported: 0,
        tampered: 0,
      },
      not_verified: 1,
    });
    expect(Object.keys(m.integrity.by_status ?? {})).toEqual([
      "verified",
      "unchained",
      "empty",
      "incomplete",
      "in_progress",
      "unsupported",
      "tampered",
    ]);
    expect(m.complete).toBe(true);
  });

  it("counts every status but verified as not verified", async () => {
    await placeChained(SES("S01"));
    await placeSession(SES("S02"), line(SES("S02"), "E01", { type: "note_added", body: "x" }));
    await placeSession(SES("S03"), "");
    await placeChained(SES("S04"), { yaml: false });
    await placeChained(SES("S05"), { status: "running", anchor: false });
    await placeChained(SES("S06"), { version: "1.0.0" });
    await placeChained(SES("S07"), { anchor: 5 });
    await placeChained(SES("S08"), { anchor: 7 });
    const m = await measure(declare([]));
    expect(m.integrity).toEqual({
      by_status: {
        verified: 1,
        unchained: 1,
        empty: 1,
        incomplete: 1,
        in_progress: 1,
        unsupported: 1,
        tampered: 2,
      },
      not_verified: 7,
    });
    // basou verify judges a session with no session.yaml (incomplete) and one
    // of a version it does not know (unsupported); basou review-gaps passes
    // over both, so it is the review gaps that are not known.
    expect(m.not_found).toEqual([
      { at: "review_gaps", reason: "2 sessions could not be read, so the counts are not known" },
      {
        at: "freshness.newest_session_at",
        reason: "2 sessions could not be read, so the newest may be missing",
      },
      {
        at: "effort.active_ms",
        reason: "2 sessions could not be read, so the time and tokens are not known",
      },
      {
        at: "effort.output_tokens",
        reason: "2 sessions could not be read, so the time and tokens are not known",
      },
    ]);
  });

  it("counts nothing, all at 0, in a workspace with no session", async () => {
    const m = await measure(declare([]));
    expect(m.integrity.by_status).toEqual({
      verified: 0,
      unchained: 0,
      empty: 0,
      incomplete: 0,
      in_progress: 0,
      unsupported: 0,
      tampered: 0,
    });
    expect(m.integrity.not_verified).toBe(0);
  });

  it.skipIf(process.platform === "win32")(
    "counts an entry named as a session that is not a directory as tampered, as basou verify does",
    async () => {
      await placeChained(SES("S01"));
      await symlink(join(paths.sessions, SES("S01")), join(paths.sessions, SES("S02")));
      await writeFile(join(paths.sessions, SES("S03")), "not a session\n");
      const m = await measure(declare([]));
      expect(m.integrity).toMatchObject({
        by_status: { verified: 1, tampered: 2 },
        not_verified: 2,
      });
      expect(m.not_found.filter((n) => n.at === "integrity")).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "counts a session whose events.jsonl or session.yaml is not a regular file as tampered, as basou verify does",
    async () => {
      await placeChained(SES("S01"));
      await placeChained(SES("S02"));
      await placeChained(SES("S03"));
      // A FIFO would block a reader that opened it; a symlink to the intact
      // file would be verified by one that followed it.
      const events = join(paths.sessions, SES("S02"), "events.jsonl");
      await rm(events);
      execFileSync("mkfifo", [events]);
      const yaml = join(paths.sessions, SES("S03"), "session.yaml");
      const outside = join(paths.root, "..", "outside-session.yaml");
      await rename(yaml, outside);
      await symlink(outside, yaml);
      const m = await measure(declare([]));
      expect(m.integrity).toMatchObject({
        by_status: { verified: 1, tampered: 2 },
        not_verified: 2,
      });
      expect(m.not_found.filter((n) => n.at === "integrity")).toEqual([]);
    },
  );

  it.skipIf(
    process.platform === "win32" ||
      (typeof process.getuid === "function" && process.getuid() === 0),
  )("is not measured when a session cannot be read, however many could", async () => {
    await placeChained(SES("S01"));
    await placeChained(SES("S02"));
    await placeChained(SES("S03"));
    // session.yaml, which basou verify reads and the trail does not.
    const shut = [SES("S01"), SES("S03")].map((id) => join(paths.sessions, id, "session.yaml"));
    for (const file of shut) await chmod(file, 0o000);
    try {
      const m = await measure(declare([]));
      expect(m.integrity).toEqual({ by_status: null, not_verified: null });
      const two = "2 sessions could not be read, so the counts are not known";
      expect(m.not_found).toEqual([
        { at: "integrity", reason: two },
        { at: "review_gaps", reason: two },
        {
          at: "freshness.newest_session_at",
          reason: "2 sessions could not be read, so the newest may be missing",
        },
        {
          at: "effort.active_ms",
          reason: "2 sessions could not be read, so the time and tokens are not known",
        },
        {
          at: "effort.output_tokens",
          reason: "2 sessions could not be read, so the time and tokens are not known",
        },
      ]);
      expect(m.complete).toBe(false);
      await chmod(shut[0] as string, 0o644);
      const one = "1 session could not be read, so the counts are not known";
      expect((await measure(declare([]))).not_found).toEqual([
        { at: "integrity", reason: one },
        { at: "review_gaps", reason: one },
        {
          at: "freshness.newest_session_at",
          reason: "1 session could not be read, so the newest may be missing",
        },
        {
          at: "effort.active_ms",
          reason: "1 session could not be read, so the time and tokens are not known",
        },
        {
          at: "effort.output_tokens",
          reason: "1 session could not be read, so the time and tokens are not known",
        },
      ]);
    } finally {
      for (const file of shut) await chmod(file, 0o644);
    }
  });

  it.skipIf(
    process.platform === "win32" ||
      (typeof process.getuid === "function" && process.getuid() === 0),
  )("is not measured when the sessions cannot be listed", async () => {
    await chmod(paths.sessions, 0o000);
    try {
      const m = await measure(declare([]));
      expect(m.integrity).toEqual({ by_status: null, not_verified: null });
      expect(m.not_found).toContainEqual({
        at: "integrity",
        reason: "the sessions of the workspace could not be read",
      });
    } finally {
      await chmod(paths.sessions, 0o755);
    }
  });

  it.skipIf(process.platform === "win32")(
    "says the sessions directory was refused, in the trail too, when it is a symlink or a file",
    async () => {
      const elsewhere = join(root, "elsewhere");
      await mkdir(elsewhere);
      await rm(paths.sessions, { recursive: true });
      await symlink(elsewhere, paths.sessions);
      const linked = await measure(declare([]));
      expect(linked.integrity).toEqual({ by_status: null, not_verified: null });
      expect(linked.trail).toEqual({
        decisions_all: null,
        decisions_live: null,
        tracks_open: null,
      });
      const refused = ".basou/sessions is a symlink, which basou refuses to read";
      expect(linked.not_found).toEqual([
        { at: "trail", reason: refused },
        { at: "integrity", reason: refused },
        { at: "review_gaps", reason: refused },
        { at: "freshness.newest_session_at", reason: refused },
        { at: "effort.active_ms", reason: refused },
        { at: "effort.output_tokens", reason: refused },
      ]);
      await unlink(paths.sessions);
      await writeFile(paths.sessions, "not a directory\n");
      const file = await measure(declare([]));
      expect(file.integrity).toEqual({ by_status: null, not_verified: null });
      expect(file.not_found).toEqual([
        { at: "trail", reason: ".basou/sessions is not a directory" },
        { at: "integrity", reason: ".basou/sessions is not a directory" },
        { at: "review_gaps", reason: ".basou/sessions is not a directory" },
        { at: "freshness.newest_session_at", reason: ".basou/sessions is not a directory" },
        { at: "effort.active_ms", reason: ".basou/sessions is not a directory" },
        { at: "effort.output_tokens", reason: ".basou/sessions is not a directory" },
      ]);
    },
  );

  it("counts nothing when there is no sessions directory", async () => {
    await rm(paths.sessions, { recursive: true });
    const m = await measure(declare([]));
    expect(m.integrity.not_verified).toBe(0);
    expect(m.trail.decisions_all).toBe(0);
    expect(m.complete).toBe(true);
  });

  it("names its method's version, and is in the digest", async () => {
    const declaration = declare([]);
    const first = await measure(declaration);
    expect(first.methods).toEqual({
      repos: 3,
      trail: 2,
      integrity: 2,
      review_gaps: 3,
      portfolio: 1,
      freshness: 2,
      effort: 2,
      components: 2,
      axis: 2,
    });
    await placeChained(SES("S01"));
    const verified = await measure(declaration);
    await rm(join(paths.sessions, SES("S01")), { recursive: true });
    await placeChained(SES("S01"), { anchor: 9 });
    const tampered = await measure(declaration);
    // The trail is the same in all three; only the integrity differs.
    expect(tampered.trail).toEqual(verified.trail);
    expect(new Set([first.digest, verified.digest, tampered.digest]).size).toBe(3);
  });
});

describe("measureBoard: the review_gaps section", () => {
  // Absent on disk, so basou review-gaps keys them by the path as recorded.
  const ALPHA = "/nonexistent/projects/alpha";
  const BETA = "/nonexistent/projects/beta";
  const GAMMA = "/nonexistent/projects/gamma";
  const DELTA = "/nonexistent/projects/delta";

  // A session whose source is `source` (basou review-gaps reads a
  // codex-import session as a review, any other as the work), with `events`.
  async function placeWork(
    id: string,
    source: string,
    events: string,
    status = "imported",
  ): Promise<void> {
    const dir = join(paths.sessions, id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "session.yaml"),
      stringify({
        schema_version: "0.1.0",
        session: {
          id,
          label: "fixture",
          task_id: null,
          workspace_id: WS,
          source: { kind: source, version: "0.1.0" },
          started_at: "2026-10-01T00:00:00Z",
          status,
          working_directory: "/tmp/fixture",
          invocation: { command: source, args: [], exit_code: null },
          related_files: [],
          events_log: "events.jsonl",
        },
      }),
    );
    await writeFile(join(dir, "events.jsonl"), events);
  }

  const ran = (
    sessionId: string,
    evt: string,
    occurredAt: string,
    script: string,
    cwd: string | null,
  ): string =>
    line(sessionId, evt, {
      type: "command_executed",
      occurred_at: occurredAt,
      command: null,
      args: ["-c", script],
      cwd,
      exit_code: 0,
      duration_ms: 0,
    });

  it("counts the units of each verdict basou review-gaps gives, every verdict included, and the gaps", async () => {
    const [r1, r2, c1, c2, c3, c4] = ["R01", "R02", "C01", "C02", "C03", "C04"].map(SES);
    const before = "2026-10-01T09:30:00Z";
    const after = "2026-10-01T10:05:00Z";
    // A review that examined the diff of alpha, and one that only read a file of beta.
    await placeWork(
      r1 as string,
      "codex-import",
      ran(r1 as string, "E01", before, "git diff", ALPHA),
    );
    await placeWork(
      r2 as string,
      "codex-import",
      ran(r2 as string, "E02", before, "sed -n '1,5p' NOTES.md", BETA),
    );
    await placeWork(
      c1 as string,
      "claude-code-import",
      ran(c1 as string, "E03", after, "git commit -m a", ALPHA),
    );
    await placeWork(
      c2 as string,
      "claude-code-import",
      ran(c2 as string, "E04", after, "git add src/app.ts && git commit -m b", BETA),
    );
    // No review at all, in two repositories: two units of one session.
    await placeWork(
      c3 as string,
      "claude-code-import",
      ran(c3 as string, "E05", after, "git commit -m c", GAMMA) +
        ran(c3 as string, "E06", after, "git commit -m d", DELTA),
    );
    // Where it ran was not recorded, so no repository can be named.
    await placeWork(
      c4 as string,
      "claude-code-import",
      ran(c4 as string, "E07", after, "git commit -m e", null),
    );
    const m = await measure(declare([]));
    expect(m.review_gaps).toEqual({
      by_verdict: { omission: 2, near_unbound: 1, candidate: 1, unknown: 1 },
      gaps: 3,
    });
    expect(Object.keys(m.review_gaps.by_verdict ?? {})).toEqual([
      "omission",
      "near_unbound",
      "candidate",
      "unknown",
    ]);
    expect(m.complete).toBe(true);
  });

  it("counts nothing, all at 0, in a workspace with no session or no sessions directory", async () => {
    const zero = {
      by_verdict: { omission: 0, near_unbound: 0, candidate: 0, unknown: 0 },
      gaps: 0,
    };
    expect((await measure(declare([]))).review_gaps).toEqual(zero);
    await rm(paths.sessions, { recursive: true });
    const m = await measure(declare([]));
    expect(m.review_gaps).toEqual(zero);
    expect(m.complete).toBe(true);
  });

  it("does not count a commit on a torn last line, and is measured", async () => {
    const s1 = SES("C01");
    const landed = ran(s1, "E01", "2026-10-01T10:05:00Z", "git commit -m a", ALPHA);
    const torn = ran(s1, "E02", "2026-10-01T10:06:00Z", "git commit -m b", BETA).slice(0, 40);
    await placeWork(s1, "claude-code-import", landed + torn);
    const m = await measure(declare([]));
    expect(m.review_gaps).toEqual({
      by_verdict: { omission: 1, near_unbound: 0, candidate: 0, unknown: 0 },
      gaps: 1,
    });
    expect(m.complete).toBe(true);
  });

  it("counts a line once, though the events of a running session are read twice", async () => {
    const s1 = SES("C01");
    // Complete JSON, but not an event of the schema.
    const off = line(s1, "E02", { type: "command_executed", command: 1 });
    await placeWork(
      s1,
      "claude-code-import",
      `{"bad\n${off}${ran(s1, "E01", "2026-10-01T10:05:00Z", "git commit -m a", ALPHA)}`,
      "running",
    );
    const m = await measure(declare([]));
    expect(m.review_gaps).toEqual({ by_verdict: null, gaps: null });
    expect(m.not_found.filter((n) => n.at === "review_gaps")).toEqual([
      { at: "review_gaps", reason: "2 event lines could not be read, so the counts are not known" },
    ]);
  });

  it("looks for a review in the 24 hours before a commit, as basou review-gaps does by default", async () => {
    const [r1, r2, c1, c2] = [SES("R01"), SES("R02"), SES("C01"), SES("C02")];
    const commit = "2026-10-02T10:00:00Z";
    await placeWork(r1, "codex-import", ran(r1, "E01", "2026-10-01T10:00:00Z", "git diff", ALPHA));
    await placeWork(r2, "codex-import", ran(r2, "E02", "2026-10-01T09:59:00Z", "git diff", BETA));
    await placeWork(c1, "claude-code-import", ran(c1, "E03", commit, "git commit -m a", ALPHA));
    await placeWork(c2, "claude-code-import", ran(c2, "E04", commit, "git commit -m b", BETA));
    const m = await measure(declare([]));
    // 24 hours before binds; 24 hours and a minute before is out of the window.
    expect(m.review_gaps.by_verdict).toEqual({
      omission: 1,
      near_unbound: 0,
      candidate: 1,
      unknown: 0,
    });
  });

  it("is not measured when a session.yaml is missing or is not a session", async () => {
    const [s1, s2] = [SES("C01"), SES("C02")];
    await placeWork(
      s1,
      "claude-code-import",
      ran(s1, "E01", "2026-10-01T10:05:00Z", "git commit -m a", ALPHA),
    );
    await placeWork(
      s2,
      "claude-code-import",
      ran(s2, "E02", "2026-10-01T10:05:00Z", "git commit -m b", BETA),
    );
    await writeFile(join(paths.sessions, s1, "session.yaml"), "session: [not, a, session]\n");
    const m = await measure(declare([]));
    expect(m.review_gaps).toEqual({ by_verdict: null, gaps: null });
    expect(m.not_found).toEqual([
      { at: "review_gaps", reason: "1 session could not be read, so the counts are not known" },
      {
        at: "freshness.newest_session_at",
        reason: "1 session could not be read, so the newest may be missing",
      },
      {
        at: "effort.active_ms",
        reason: "1 session could not be read, so the time and tokens are not known",
      },
      {
        at: "effort.output_tokens",
        reason: "1 session could not be read, so the time and tokens are not known",
      },
    ]);
    expect(m.complete).toBe(false);
    await unlink(join(paths.sessions, s2, "session.yaml"));
    expect((await measure(declare([]))).not_found).toContainEqual({
      at: "review_gaps",
      reason: "2 sessions could not be read, so the counts are not known",
    });
  });

  it.skipIf(
    process.platform === "win32" ||
      (typeof process.getuid === "function" && process.getuid() === 0),
  )("is not measured when an events.jsonl cannot be read", async () => {
    const s1 = SES("C01");
    await placeWork(
      s1,
      "claude-code-import",
      ran(s1, "E01", "2026-10-01T10:05:00Z", "git commit -m a", ALPHA),
    );
    const events = join(paths.sessions, s1, "events.jsonl");
    await chmod(events, 0o000);
    try {
      const m = await measure(declare([]));
      expect(m.review_gaps).toEqual({ by_verdict: null, gaps: null });
      expect(m.not_found).toContainEqual({
        at: "review_gaps",
        reason: "1 session could not be read, so the counts are not known",
      });
    } finally {
      await chmod(events, 0o644);
    }
  });

  it("names its method's version, and is in the digest", async () => {
    const declaration = declare([]);
    const s1 = SES("C01");
    await placeWork(
      s1,
      "claude-code-import",
      ran(s1, "E01", "2026-10-01T10:05:00Z", "echo a", ALPHA),
    );
    const none = await measure(declaration);
    expect(none.methods).toEqual({
      repos: 3,
      trail: 2,
      integrity: 2,
      review_gaps: 3,
      portfolio: 1,
      freshness: 2,
      effort: 2,
      components: 2,
      axis: 2,
    });
    await placeWork(
      s1,
      "claude-code-import",
      ran(s1, "E01", "2026-10-01T10:05:00Z", "git commit -m a", ALPHA),
    );
    const gap = await measure(declaration);
    expect(gap.review_gaps.gaps).toBe(1);
    // The trail and the integrity are the same in both; only the review gaps differ.
    expect(gap.trail).toEqual(none.trail);
    expect(gap.integrity).toEqual(none.integrity);
    expect(gap.digest).not.toBe(none.digest);
    expect((await measure(declaration, new Date("2026-10-05T09:00:00.000Z"))).digest).toBe(
      gap.digest,
    );
  });
});

describe("measureBoard: the portfolio section", () => {
  // A directory under the root, holding a `.basou` directory when `store` is
  // "dir", a file named `.basou` when it is "file", and nothing when it is
  // "none".
  async function place(name: string, store: "dir" | "file" | "none"): Promise<string> {
    const dir = join(root, name);
    await mkdir(dir, { recursive: true });
    if (store === "dir") await mkdir(join(dir, ".basou"));
    if (store === "file") await writeFile(join(dir, ".basou"), "not a store\n");
    return dir;
  }

  async function register(text: string): Promise<void> {
    await writeFile(PORTFOLIO(), text);
  }

  it("counts the workspaces basou portfolio lists, and those initialized, and nothing else", async () => {
    const master = await place("master", "dir");
    const bare = await place("bare", "none");
    const stray = await place("stray", "file");
    await register(
      [
        "workspaces:",
        `  - { path: ${master}, label: secret-label }`,
        `  - { path: ${master}/ }`,
        `  - { path: ${bare} }`,
        `  - { path: ${stray} }`,
        `  - { path: ${join(root, "gone")} }`,
        "",
      ].join("\n"),
    );
    const m = await measure(declare([]));
    // The same path twice counts once; a missing path and one without a
    // `.basou` directory are registered but not initialized.
    expect(m.portfolio).toEqual({ workspaces: 4, initialized: 1 });
    expect(Object.keys(m.portfolio)).toEqual(["workspaces", "initialized"]);
    expect(JSON.stringify(m)).not.toContain("secret-label");
    expect(JSON.stringify(m)).not.toContain(master);
    expect(m.complete).toBe(true);
  });

  it("is null, and complete, when there is no portfolio config", async () => {
    const m = await measure(declare([]));
    expect(m.portfolio).toEqual({ workspaces: null, initialized: null });
    expect(m.not_found).toEqual([]);
    expect(m.complete).toBe(true);
  });

  it("is not measured, with the reason basou portfolio gives, when it refuses the config", async () => {
    const master = await place("master", "dir");
    const cases: [string, string][] = [
      ["workspaces: [\n", "~/.basou/portfolio.yaml is not valid YAML."],
      ["workspaces: none\n", "~/.basou/portfolio.yaml must contain a 'workspaces:' list."],
      ["workspaces: []\n", "~/.basou/portfolio.yaml has no workspaces."],
      [
        "workspaces:\n  - { path: relative/dir }\n",
        "Portfolio workspace paths must be absolute (or start with '~'); use --workspace for relative ad-hoc paths.",
      ],
      [
        `workspaces:\n  - { path: ${master}, label: 3 }\n`,
        "A portfolio workspace 'label' must be a string when present.",
      ],
    ];
    for (const [text, reason] of cases) {
      await register(text);
      const m = await measure(declare([]));
      expect(m.portfolio).toEqual({ workspaces: null, initialized: null });
      expect(m.not_found).toEqual([{ at: "portfolio", reason }]);
      expect(m.complete).toBe(false);
    }
  });

  it.skipIf(
    process.platform === "win32" ||
      (typeof process.getuid === "function" && process.getuid() === 0),
  )("is not measured when the config cannot be read", async () => {
    await register("workspaces: []\n");
    await chmod(PORTFOLIO(), 0o000);
    try {
      const m = await measure(declare([]));
      expect(m.portfolio).toEqual({ workspaces: null, initialized: null });
      expect(m.not_found).toEqual([
        { at: "portfolio", reason: "~/.basou/portfolio.yaml could not be read: not permitted." },
      ]);
    } finally {
      await chmod(PORTFOLIO(), 0o644);
    }
  });

  it("names its method's version, and is in the digest", async () => {
    const declaration = declare([]);
    const master = await place("master", "none");
    await register(`workspaces:\n  - { path: ${master} }\n`);
    const bare = await measure(declaration);
    expect(bare.methods).toEqual({
      repos: 3,
      trail: 2,
      integrity: 2,
      review_gaps: 3,
      portfolio: 1,
      freshness: 2,
      effort: 2,
      components: 2,
      axis: 2,
    });
    expect(bare.portfolio).toEqual({ workspaces: 1, initialized: 0 });
    await mkdir(join(master, ".basou"));
    const initialized = await measure(declaration);
    expect(initialized.portfolio).toEqual({ workspaces: 1, initialized: 1 });
    expect(initialized.digest).not.toBe(bare.digest);
    await rm(PORTFOLIO());
    const none = await measure(declaration);
    expect(new Set([bare.digest, initialized.digest, none.digest]).size).toBe(3);
  });
});

describe("measureBoard: the freshness section", () => {
  // A session that started at `startedAt`, with `status` and `events`.
  async function placeStarted(
    id: string,
    startedAt: string,
    status = "completed",
    events = "",
  ): Promise<void> {
    const dir = join(paths.sessions, id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "session.yaml"),
      stringify({
        schema_version: "0.1.0",
        session: {
          id,
          label: "fixture",
          task_id: null,
          workspace_id: WS,
          source: { kind: "terminal", version: "0.1.0" },
          started_at: startedAt,
          status,
          working_directory: "/tmp/fixture",
          invocation: { command: "echo", args: [], exit_code: 0 },
          related_files: [],
          events_log: "events.jsonl",
        },
      }),
    );
    await writeFile(join(dir, "events.jsonl"), events);
  }

  const run = (probeImports?: () => Promise<unknown>) =>
    measureBoard({
      declaration: declare([]),
      root,
      repos: [],
      paths,
      now: NOW,
      measuredWith: WITH,
      portfolioConfigPath: PORTFOLIO(),
      ...(probeImports === undefined ? {} : { probeImports: probeImports as () => Promise<null> }),
    });

  it("gives when the newest session that is not archived started, as recorded", async () => {
    await placeStarted(SES("S01"), "2026-10-01T00:00:00Z");
    await placeStarted(SES("S02"), "2026-10-03T09:00:00+09:00");
    await placeStarted(SES("S03"), "2026-10-02T00:00:00Z");
    await placeStarted(SES("S04"), "2026-10-04T00:00:00Z", "archived");
    const m = await measure(declare([]));
    // 2026-10-03T00:00Z, after S03 and before the archived S04.
    expect(m.freshness.newest_session_at).toBe("2026-10-03T09:00:00+09:00");
    // By time, not by how it is written: 2026-10-02T23:00Z is before 23:30Z.
    await placeStarted(SES("S02"), "2026-10-03T08:00:00+09:00");
    await placeStarted(SES("S03"), "2026-10-02T23:30:00Z");
    expect((await measure(declare([]))).freshness.newest_session_at).toBe("2026-10-02T23:30:00Z");
    expect(m.complete).toBe(true);
  });

  it("is null, and complete, when there is no session that is not archived", async () => {
    expect((await measure(declare([]))).freshness.newest_session_at).toBeNull();
    await placeStarted(SES("S01"), "2026-10-04T00:00:00Z", "archived");
    const m = await measure(declare([]));
    expect(m.freshness).toEqual({
      newest_session_at: null,
      unimported: { new: 0, updated: 0, unverifiable: 0 },
    });
    expect(m.not_found).toEqual([]);
    expect(m.complete).toBe(true);
  });

  it("counts what a dry run of an import finds, each kind apart", async () => {
    const m = await run(async () => ({
      newSessions: 2,
      updatedSessions: 3,
      unverifiableSessions: 1,
    }));
    expect(m.freshness.unimported).toEqual({ new: 2, updated: 3, unverifiable: 1 });
    expect(m.complete).toBe(true);
  });

  it("does not count what is not imported without a dry run, or when it fails", async () => {
    const without = await run();
    expect(without.freshness.unimported).toBeNull();
    expect(without.not_found).toEqual([
      {
        at: "freshness.unimported",
        reason: "no dry run of an import was given to count the sessions not yet imported",
      },
    ]);
    expect(without.complete).toBe(false);
    const failed = "a dry run of an import could not run";
    expect((await run(async () => null)).not_found).toEqual([
      { at: "freshness.unimported", reason: failed },
    ]);
    expect(
      (
        await run(async () => {
          throw new Error("no logs");
        })
      ).not_found,
    ).toEqual([{ at: "freshness.unimported", reason: failed }]);
  });

  it.skipIf(process.platform === "win32")(
    "does not give the newest when a session might be left out",
    async () => {
      await placeStarted(SES("S01"), "2026-10-01T00:00:00Z");
      await placeStarted(SES("S02"), "2026-10-02T00:00:00Z");
      await writeFile(join(paths.sessions, SES("S02"), "session.yaml"), "session: [broken]\n");
      const m = await measure(declare([]));
      expect(m.freshness.newest_session_at).toBeNull();
      expect(m.not_found).toContainEqual({
        at: "freshness.newest_session_at",
        reason: "1 session could not be read, so the newest may be missing",
      });
      expect(m.complete).toBe(false);
      await rm(join(paths.sessions, SES("S02")), { recursive: true });
      await symlink(join(paths.sessions, SES("S01")), join(paths.sessions, SES("S03")));
      expect((await measure(declare([]))).not_found).toContainEqual({
        at: "freshness.newest_session_at",
        reason:
          "1 session entry is not a directory (a symlink or a file), so the newest may be missing",
      });
      await unlink(join(paths.sessions, SES("S03")));
      const elsewhere = join(root, "elsewhere");
      await rm(paths.sessions, { recursive: true });
      await mkdir(elsewhere);
      await symlink(elsewhere, paths.sessions);
      expect((await measure(declare([]))).not_found).toContainEqual({
        at: "freshness.newest_session_at",
        reason: ".basou/sessions is a symlink, which basou refuses to read",
      });
    },
  );

  it.skipIf(
    process.platform === "win32" ||
      (typeof process.getuid === "function" && process.getuid() === 0),
  )("gives the newest of a running session whose events cannot be read", async () => {
    await placeStarted(SES("S01"), "2026-10-02T00:00:00Z", "running", "{}\n");
    const events = join(paths.sessions, SES("S01"), "events.jsonl");
    await chmod(events, 0o000);
    try {
      const m = await measure(declare([]));
      expect(m.freshness.newest_session_at).toBe("2026-10-02T00:00:00Z");
      expect(m.not_found.filter((n) => n.at.startsWith("freshness"))).toEqual([]);
    } finally {
      await chmod(events, 0o644);
    }
  });

  it("names its method's version, and is left out of the digest", async () => {
    await placeStarted(SES("S01"), "2026-10-01T00:00:00Z");
    const m = await run(async () => ({
      newSessions: 0,
      updatedSessions: 1,
      unverifiableSessions: 0,
    }));
    expect(m.methods.freshness).toBe(2);
    const other = await run(async () => ({
      newSessions: 4,
      updatedSessions: 0,
      unverifiableSessions: 2,
    }));
    expect(other.digest).toBe(m.digest);
    const d = boardDeclarationSnapshot(declare([]));
    expect(
      boardDigest(
        {
          ...m,
          freshness: { newest_session_at: "2026-12-01T00:00:00Z", unimported: null },
        },
        d,
      ),
    ).toBe(m.digest);
    // Everything else stays in it.
    expect(boardDigest({ ...m, title: "Another board" }, d)).not.toBe(m.digest);
  });
});

describe("measureBoard: the effort section", () => {
  const TOKYO = { effort: { start: "2026-10-01", time_zone: "Asia/Tokyo" } };
  const rows = (m: BoardMeasurement) => {
    if (m.effort.daily === null) throw new Error("no rows");
    return m.effort.daily;
  };
  const MIN = 60_000;

  // A session of `kind` that started at `startedAt`, worked over `intervals`,
  // and recorded `tokens` output tokens (none when undefined).
  async function placeWorked(
    id: string,
    kind: string,
    startedAt: string,
    intervals: [string, string][],
    tokens?: number,
    reasoning?: number,
  ): Promise<void> {
    const dir = join(paths.sessions, id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "session.yaml"),
      stringify({
        schema_version: "0.1.0",
        session: {
          id,
          label: "fixture",
          task_id: null,
          workspace_id: WS,
          source: { kind, version: "0.1.0" },
          started_at: startedAt,
          status: "imported",
          working_directory: "/tmp/fixture",
          invocation: { command: kind, args: [], exit_code: null },
          related_files: [],
          events_log: "events.jsonl",
          metrics: {
            active_intervals: intervals.map(([start, end]) => ({ start, end })),
            ...(tokens === undefined ? {} : { output_tokens: tokens }),
            ...(reasoning === undefined ? {} : { reasoning_output_tokens: reasoning }),
          },
        },
      }),
    );
    await writeFile(join(dir, "events.jsonl"), "");
  }

  // Work around midnight in Tokyo (UTC+9): 2026-10-02T15:00Z is 10-03 00:00.
  async function placeWork(): Promise<void> {
    // Before the start until 10-01 00:30; only the half hour after counts.
    await placeWorked(
      SES("C01"),
      "claude-code-import",
      "2026-09-30T14:30:00Z",
      [["2026-09-30T14:30:00Z", "2026-09-30T15:30:00Z"]],
      100,
    );
    // 10-02 23:00 to 10-03 01:00: an hour on each day.
    await placeWorked(
      SES("C02"),
      "claude-code-import",
      "2026-10-02T14:00:00Z",
      [["2026-10-02T14:00:00Z", "2026-10-02T16:00:00Z"]],
      200,
    );
    // 10-03 00:30 to 01:30, half of it alongside the one above.
    await placeWorked(
      SES("C03"),
      "codex-import",
      "2026-10-02T15:30:00Z",
      [["2026-10-02T15:30:00Z", "2026-10-02T16:30:00Z"]],
      50,
    );
    // Ten minutes on 10-04 in a terminal: in the union only.
    await placeWorked(SES("C04"), "terminal", "2026-10-04T01:00:00Z", [
      ["2026-10-04T01:00:00Z", "2026-10-04T01:10:00Z"],
    ]);
  }

  const active = (union: number, claude: number, codex: number | null) => ({
    union: union * MIN,
    claude: claude * MIN,
    codex: codex === null ? null : codex * MIN,
  });

  it("counts the active time from the start, by day in its time zone, each vendor merged apart", async () => {
    await placeWork();
    const m = await measure(declare([], TOKYO));
    expect(m.effort).toMatchObject({
      start: "2026-10-01",
      time_zone: "Asia/Tokyo",
      elapsed_days: 4,
      active_ms: active(30 + 60 + 90 + 10, 30 + 60 + 60, 60),
    });
    expect(rows(m).map((row) => [row.date, row.active_ms])).toEqual([
      ["2026-10-01", active(30, 30, 0)],
      ["2026-10-02", active(60, 60, 0)],
      ["2026-10-03", active(90, 60, 60)],
      ["2026-10-04", active(10, 0, 0)],
      ["2026-10-05", active(0, 0, 0)],
    ]);
    expect(m.complete).toBe(true);
  });

  it("merges the sessions of one vendor that overlap, rather than adding them", async () => {
    await placeWorked(SES("C01"), "claude-code-import", "2026-10-02T01:00:00Z", [
      ["2026-10-02T01:00:00Z", "2026-10-02T02:00:00Z"],
    ]);
    await placeWorked(SES("C02"), "claude-code-adapter", "2026-10-02T01:30:00Z", [
      ["2026-10-02T01:30:00Z", "2026-10-02T02:30:00Z"],
    ]);
    const m = await measure(declare([], TOKYO));
    expect(m.effort.active_ms).toEqual(active(90, 90, null));
  });

  it("puts a day's boundary where its time zone does", async () => {
    await placeWork();
    const m = await measure(declare([], { effort: { start: "2026-10-01", time_zone: "UTC" } }));
    // In UTC the first session ends before the start, and the second and third
    // are both on 10-02, merged: 14:00 to 16:30.
    expect(rows(m).map((row) => [row.date, row.active_ms.union])).toEqual([
      ["2026-10-01", 0],
      ["2026-10-02", 150 * MIN],
      ["2026-10-03", 0],
      ["2026-10-04", 10 * MIN],
      ["2026-10-05", 0],
    ]);
  });

  it("names the time zone as Intl does, and takes this host's when none is declared", async () => {
    const lower = await measure(
      declare([], { effort: { start: "2026-10-01", time_zone: "asia/tokyo" } }),
    );
    expect(lower.effort.time_zone).toBe("Asia/Tokyo");
    const host = await measure(declare([], { effort: { start: "2026-10-01" } }));
    expect(host.effort.time_zone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("gives no Codex time when there is no Codex session, and 0 when it did nothing", async () => {
    await placeWorked(SES("C01"), "claude-code-import", "2026-10-02T00:00:00Z", [
      ["2026-10-02T00:00:00Z", "2026-10-02T00:30:00Z"],
    ]);
    const none = await measure(declare([], TOKYO));
    expect(none.effort.active_ms.codex).toBeNull();
    expect(rows(none).every((row) => row.active_ms.codex === null)).toBe(true);
    expect(none.not_found).toEqual([]);
    // A launcher's session is Codex's too; this one worked before the start.
    await placeWorked(SES("C02"), "codex-adapter", "2026-09-01T00:00:00Z", [
      ["2026-09-01T00:00:00Z", "2026-09-01T00:30:00Z"],
    ]);
    // And Claude Code's launcher is Claude's, on 10-03.
    await placeWorked(SES("C03"), "claude-code-adapter", "2026-10-03T00:00:00Z", [
      ["2026-10-03T00:00:00Z", "2026-10-03T00:15:00Z"],
    ]);
    const idle = await measure(declare([], TOKYO));
    expect(idle.effort.active_ms).toEqual(active(45, 45, 0));
    expect(rows(idle).every((row) => row.active_ms.codex === 0)).toBe(true);
  });

  it("adds the output tokens of the sessions that started from the start, and counts the imports that recorded none", async () => {
    await placeWork();
    await placeWorked(SES("C05"), "claude-code-import", "2026-10-04T02:00:00Z", []);
    await placeWorked(SES("C06"), "codex-adapter", "2026-10-04T03:00:00Z", []);
    await placeWorked(SES("C07"), "claude-code-import", "2026-09-29T00:00:00Z", []);
    const m = await measure(declare([], TOKYO));
    // 100 started before the start; the adapter leaves tokens to the import.
    expect(m.effort.output_tokens).toBe(250);
    // Reasoning is not output.
    await placeWorked(
      SES("C02"),
      "claude-code-import",
      "2026-10-02T14:00:00Z",
      [["2026-10-02T14:00:00Z", "2026-10-02T16:00:00Z"]],
      200,
      40,
    );
    expect((await measure(declare([], TOKYO))).effort.output_tokens).toBe(250);
    expect(m.effort.sessions_without_tokens).toBe(1);
    expect(rows(m).map((row) => row.output_tokens)).toEqual([0, 200, 50, 0, 0]);
  });

  it("counts the commits authored from the start to today, by day, each repository apart", async () => {
    const dir = await repo("app", { "a.txt": "1\n" });
    const authored = (date: string, name: string) =>
      execFileSync("git", ["commit", "-q", "--allow-empty", "-m", name], {
        cwd: dir,
        env: { ...GIT_ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: "2026-10-05T00:00:00Z" },
      });
    authored("2026-09-30T12:00:00+09:00", "before the start");
    authored("2026-10-02T23:30:00+09:00", "late on 10-02");
    authored("2026-10-02T15:30:00Z", "10-03 in Tokyo");
    authored("2026-10-03T12:00:00+09:00", "10-03");
    const m = await measure(declare([], TOKYO, ["app"]), NOW, ["app"]);
    // The first commit was authored when the test ran, after NOW's today.
    expect(m.effort.commits).toEqual({ app: 3 });
    expect(rows(m).map((row) => row.commits)).toEqual([
      { app: 0 },
      { app: 1 },
      { app: 2 },
      { app: 0 },
      { app: 0 },
    ]);
  });

  it("counts no commit of a repository with no commit yet, and none of one whose history is unknown", async () => {
    const empty = join(root, "empty");
    await mkdir(empty);
    git(empty, "init", "-q", "-b", "main");
    const m = await measure(declare([], TOKYO, ["empty", "gone"]), NOW, ["empty", "gone"]);
    expect(m.effort.commits).toEqual({ empty: 0, gone: null });
    expect(rows(m)[0]?.commits).toEqual({ empty: 0, gone: null });
    expect(m.not_found).toContainEqual({
      at: "effort.commits[gone]",
      reason: "the repo 'gone' is not on disk",
    });
  });

  it("does not count time or tokens when a session cannot be read, but counts commits", async () => {
    await placeWork();
    await writeFile(join(paths.sessions, SES("C02"), "session.yaml"), "session: [broken]\n");
    const dir = await repo("app", { "a.txt": "1\n" });
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "10-02"], {
      cwd: dir,
      env: { ...GIT_ENV, GIT_AUTHOR_DATE: "2026-10-02T12:00:00+09:00" },
    });
    const counted = await measure(declare([], TOKYO, ["app"]), NOW, ["app"]);
    expect(counted.effort.commits).toEqual({ app: 1 });
    expect(rows(counted)[1]?.commits).toEqual({ app: 1 });
    const m = await measure(declare([], TOKYO));
    expect(m.effort).toMatchObject({
      active_ms: { union: null, claude: null, codex: null },
      output_tokens: null,
      sessions_without_tokens: null,
    });
    expect(rows(m)[0]).toEqual({
      date: "2026-10-01",
      active_ms: { union: null, claude: null, codex: null },
      output_tokens: null,
      commits: {},
    });
    const reason = "1 session could not be read, so the time and tokens are not known";
    expect(m.not_found.filter((n) => n.at.startsWith("effort"))).toEqual([
      { at: "effort.active_ms", reason },
      { at: "effort.output_tokens", reason },
    ]);
  });

  it.skipIf(
    process.platform === "win32" ||
      (typeof process.getuid === "function" && process.getuid() === 0),
  )("does not count time or tokens when a session's events cannot be read", async () => {
    await placeWork();
    const events = join(paths.sessions, SES("C02"), "events.jsonl");
    await chmod(events, 0o000);
    try {
      const m = await measure(declare([], TOKYO));
      expect(m.effort.active_ms).toEqual({ union: null, claude: null, codex: null });
      expect(m.not_found).toContainEqual({
        at: "effort.active_ms",
        reason: "1 session could not be read, so the time and tokens are not known",
      });
    } finally {
      await chmod(events, 0o644);
    }
  });

  it("counts the days of a start in the first century as they are", async () => {
    const m = await measure(
      declare([], { effort: { start: "0099-12-30", time_zone: "UTC" } }),
      new Date("0100-01-01T12:00:00.000Z"),
    );
    expect(m.effort.elapsed_days).toBe(2);
    expect(rows(m).map((row) => row.date)).toEqual(["0099-12-30", "0099-12-31", "0100-01-01"]);
  });

  it("has no day before the start, when the start is later than today", async () => {
    await placeWork();
    const m = await measure(
      declare([], { effort: { start: "2026-10-09", time_zone: "Asia/Tokyo" } }),
    );
    expect(m.effort).toMatchObject({
      elapsed_days: -4,
      active_ms: active(0, 0, 0),
      output_tokens: 0,
      daily: [],
    });
  });

  it("names its method's version, and leaves the days elapsed and today's row out of the digest", async () => {
    await placeWork();
    const m = await measure(declare([], TOKYO));
    const d = boardDeclarationSnapshot(declare([], TOKYO));
    expect(m.methods.effort).toBe(2);
    // Later the same day, nothing else changed.
    expect((await measure(declare([], TOKYO), new Date("2026-10-05T09:00:00.000Z"))).digest).toBe(
      m.digest,
    );
    const today = rows(m).at(-1);
    const yesterday = rows(m).at(-2);
    if (today === undefined || yesterday === undefined) throw new Error("no rows");
    const changed = (daily: ReturnType<typeof rows>, days = m.effort.elapsed_days) =>
      boardDigest({ ...m, effort: { ...m.effort, elapsed_days: days, daily } }, d);
    expect(changed([...rows(m).slice(0, -1), { ...today, output_tokens: 9 }], 99)).toBe(m.digest);
    expect(changed([...rows(m).slice(0, -2), { ...yesterday, output_tokens: 9 }, today])).not.toBe(
      m.digest,
    );
    expect(boardDigest({ ...m, effort: { ...m.effort, output_tokens: 9 } }, d)).not.toBe(m.digest);
  });
});

describe("measureBoard: the components section", () => {
  const POSIX = process.platform !== "win32";
  const registry = (keys: string[]) =>
    Object.fromEntries(keys.map((key) => [key, { lane: "-", note: "fixture" }]));

  it("finds each kind of marker in the working tree, by the directory of the component", async () => {
    const dir = await repo(
      "app",
      {
        ".gitignore": "ignored/\n",
        "package.json": "{}\n",
        Makefile: "all:\n",
        ".env.example": "A=1\n",
        "packages/x/pyproject.toml": "\n",
        "tools/Taskfile.yml": "\n",
        "svc/Dockerfile.dev": "FROM x\n",
        "stack/compose.override.yaml": "\n",
        "edge/wrangler.jsonc": "{}\n",
        "infra/main.tf": "\n",
        "terraform/net/vpc.tf": "\n",
        "terraform/migrations/1.sql": "\n",
        "migrations/terraform/notes.txt": "\n",
        ".github/workflows/ci.yml": "\n",
        ".github/workflows/nested/release.yaml": "\n",
        ".github/workflows/README.md": "\n",
        "supabase/config.toml": "\n",
        "other/config.toml": "\n",
        "prisma/schema.prisma": "\n",
        "db/drizzle.config.ts": "\n",
        "db/migrations/001_init.sql": "\n",
        "sql/seed.sql": "\n",
        "vendor/lib/package.json": "{}\n",
        "web/dist/Dockerfile": "\n",
      },
      {
        // Not tracked yet, but on disk and not ignored.
        "late/Dockerfile": "FROM x\n",
        "ignored/package.json": "{}\n",
        "node_modules/x/package.json": "{}\n",
      },
    );
    expect(dir).toBe(join(root, "app"));
    const m = await measure(declare([], {}, ["app"]), NOW, ["app"]);
    const kinds = Object.fromEntries(
      Object.entries(m.components.found ?? {}).map(([key, found]) => [key, found.kinds]),
    );
    expect(kinds).toEqual({
      app: ["build", "env", "manifest"],
      "app/.github/workflows": ["ci"],
      "app/db": ["db"],
      "app/db/migrations": ["db"],
      "app/edge": ["edge"],
      "app/infra": ["iac"],
      "app/late": ["container"],
      // Under migrations first: not infrastructure.
      "app/migrations": ["db"],
      "app/packages/x": ["manifest"],
      "app/prisma": ["db"],
      "app/sql": ["sql"],
      "app/stack": ["container"],
      "app/supabase": ["db"],
      "app/svc": ["container"],
      // The first directory of either sort on the way down wins.
      "app/terraform": ["iac"],
      "app/terraform/net": ["iac"],
      "app/tools": ["build"],
    });
    expect(Object.keys(m.components.found ?? {})).toEqual(Object.keys(kinds).sort());
    expect(m.complete).toBe(true);
  });

  it("applies each rule as components.sh does, and no wider", async () => {
    await repo("app", {
      "README.md": "\n",
      // A workflow outside the repository's own .github is not CI.
      "sub/.github/workflows/ci.yml": "\n",
      "c1/docker-compose.yml": "\n",
      "c2/my-compose.yml": "\n",
      "build/package.json": "{}\n",
      "g/go.mod": "\n",
      // Only a config.toml whose parent is supabase.
      "supabase/sub/config.toml": "\n",
      "d/drizzle.config.js": "\n",
      "e/.env.sample": "\n",
      "m/migration/1.txt": "\n",
      "cloudflared/config.yml": "\n",
    });
    const m = await measure(declare([], {}, ["app"]), NOW, ["app"]);
    const kinds = Object.fromEntries(
      Object.entries(m.components.found ?? {}).map(([key, found]) => [key, found.kinds]),
    );
    expect(kinds).toEqual({
      "app/c1": ["container"],
      "app/cloudflared": ["iac"],
      "app/d": ["db"],
      "app/e": ["env"],
      "app/g": ["manifest"],
      "app/m/migration": ["db"],
    });
  });

  it("holds what it finds against the declaration's components", async () => {
    await repo("app", { "package.json": "{}\n", "svc/Dockerfile": "FROM x\n" });
    const m = await measure(
      declare([], { components: registry(["app", "app/gone", "app/also-gone"]) }, ["app"]),
      NOW,
      ["app"],
    );
    expect(m.components).toEqual({
      found: {
        app: { kinds: ["manifest"], status: "known" },
        "app/svc": { kinds: ["container"], status: "unacknowledged" },
      },
      unacknowledged: ["app/svc"],
      gone: ["app/also-gone", "app/gone"],
      // There is no previous record to hold the kinds against.
      kind_changed: null,
    });
    expect(m.not_found).toEqual([]);
  });

  it("finds nothing, and no gap, with no repository or no marker", async () => {
    const none = await measure(declare([]));
    expect(none.components).toEqual({
      found: {},
      unacknowledged: [],
      gone: [],
      kind_changed: null,
    });
    // Only a workflow is a CI marker, not any file beside them.
    await repo("app", { "README.md": "\n", ".github/workflows/README.md": "\n" });
    const bare = await measure(declare([], { components: registry(["app"]) }, ["app"]), NOW, [
      "app",
    ]);
    expect(bare.components).toMatchObject({ found: {}, unacknowledged: [], gone: ["app"] });
  });

  it.skipIf(!POSIX)(
    "names a component by the directory the repository is in after symlinks, as text",
    async () => {
      await repo("app", { "データ/package.json": "{}\n" });
      await symlink(join(root, "app"), join(root, "alias"));
      const m = await measure(declare([], {}, ["alias"]), NOW, ["alias"]);
      expect(Object.keys(m.components.found ?? {})).toEqual(["app/データ"]);
    },
  );

  it("is not measured when two repositories are in directories of the same name", async () => {
    await repo("one/app", { "package.json": "{}\n" });
    await repo("two/app", { "package.json": "{}\n" });
    const repos = ["one/app", "two/app"];
    const m = await measure(declare([], {}, repos), NOW, repos);
    expect(m.components).toEqual({
      found: null,
      unacknowledged: null,
      gone: null,
      kind_changed: null,
    });
    expect(m.not_found).toEqual([
      {
        at: "components",
        reason:
          "the repos 'one/app' and 'two/app' are both in a directory named 'app', so their components cannot be told apart",
      },
    ]);
  });

  it("names its method's version, and is in the digest", async () => {
    const dir = await repo("app", { "package.json": "{}\n" });
    const declaration = declare([], {}, ["app"]);
    const first = await measure(declaration, NOW, ["app"]);
    expect(first.methods.components).toBe(2);
    await mkdir(join(dir, "svc"));
    await writeFile(join(dir, "svc", "Dockerfile"), "FROM x\n");
    const second = await measure(declaration, NOW, ["app"]);
    expect(second.components.unacknowledged).toEqual(["app", "app/svc"]);
    expect(second.digest).not.toBe(first.digest);
    expect(
      boardDigest(
        { ...second, components: first.components },
        boardDeclarationSnapshot(declaration),
      ),
    ).not.toBe(second.digest);
  });
});

describe("measureBoard: the axis section", () => {
  const SEEDED = {
    axis: {
      version: 3,
      review_due_days: 60,
      seed_review: { date: "2026-09-28", model: "Claude Opus 5.5" },
    },
  };

  it("judges the triggers from the components, the day in the effort's time zone, and the model", async () => {
    await repo("app", { "package.json": "{}\n" });
    const quiet = await measureBoard({
      declaration: declare([], { ...SEEDED, components: { app: { lane: "-", note: "x" } } }, [
        "app",
      ]),
      root,
      repos: ["app"],
      paths,
      now: NOW,
      measuredWith: WITH,
      portfolioConfigPath: PORTFOLIO(),
      probeImports: NOTHING_TO_IMPORT,
      model: "claude-opus-5-5",
    });
    expect(quiet.axis).toMatchObject({ version: 3, review_needed: false, reasons: [] });
    expect(quiet.axis.unjudged.map((u) => u.trigger)).toEqual(["e"]);
    // Unregistered now; and 60 days on, in the effort's time zone (UTC by default here).
    const later = await measure(
      declare([], SEEDED, ["app"]),
      new Date("2026-11-27T00:00:00.000Z"),
      ["app"],
    );
    expect(later.axis.reasons.map((r) => r.trigger)).toEqual(["a", "b"]);
  });

  it("finds a registered directory by its own marker, in the working tree, so (a) does not fire", async () => {
    const dir = await repo(
      "app",
      { ".gitignore": "ignored/\n", "package.json": "{}\n", "tools/run.py": "\n" },
      { "content/a.md": "\n", "ignored/b.md": "\n" },
    );
    const components = {
      app: { lane: "-", note: "root" },
      "app/tools": { lane: "-", note: "scripts", marker: "*.py" },
      "app/content": { lane: "-", note: "data", marker: "**" },
      "app/ignored": { lane: "-", note: "ignored", marker: "**" },
    };
    const declaration = declare([], { ...SEEDED, board_version: 3, components }, ["app"]);
    const judged = (m: BoardMeasurement) => ({
      found: m.components.found,
      gone: m.components.gone,
      reasons: m.axis.reasons,
    });
    const m = await measure(declaration, NOW, ["app"]);
    expect(judged(m)).toEqual({
      found: {
        app: { kinds: ["manifest"], status: "known" },
        // Untracked, but not ignored.
        "app/content": { kinds: ["marker"], status: "known" },
        "app/tools": { kinds: ["marker"], status: "known" },
      },
      // An ignored file is not one the working tree lists.
      gone: ["app/ignored"],
      reasons: [{ trigger: "a", detail: "components: 0 unacknowledged, 1 gone" }],
    });
    // Without the ignored one, nothing fires.
    const { "app/ignored": _ignored, ...kept } = components;
    const quiet = await measure(
      declare([], { ...SEEDED, board_version: 3, components: kept }, ["app"]),
      NOW,
      ["app"],
    );
    expect(judged(quiet)).toMatchObject({ gone: [], reasons: [] });
    expect(quiet.axis.review_needed).toBe(false);
    // The marker is in the declaration the digest covers.
    const other = declare(
      [],
      {
        ...SEEDED,
        board_version: 3,
        components: { ...kept, "app/tools": { lane: "-", note: "scripts", marker: "**" } },
      },
      ["app"],
    );
    expect((await measure(other, NOW, ["app"])).digest).not.toBe(quiet.digest);
    // Once the files are gone, so is the component.
    await rm(join(dir, "content"), { recursive: true });
    expect((await measure(declaration, NOW, ["app"])).components.gone).toEqual([
      "app/content",
      "app/ignored",
    ]);
  });

  it("counts the days to today in the effort's time zone", async () => {
    // 2026-11-26T16:00Z is 11-27 in Tokyo, 60 days after the review; 59 in UTC.
    const at = new Date("2026-11-26T16:00:00.000Z");
    const tokyo = await measure(
      declare([], { ...SEEDED, effort: { start: "2026-04-28", time_zone: "Asia/Tokyo" } }),
      at,
    );
    expect(tokyo.axis.reasons.map((r) => r.trigger)).toEqual(["b"]);
    expect((await measure(declare([], SEEDED), at)).axis.reasons).toEqual([]);
  });

  it("does not know whether a review is needed when the components were not measured and nothing fired", async () => {
    await repo("one/app", { "package.json": "{}\n" });
    await repo("two/app", { "package.json": "{}\n" });
    const repos = ["one/app", "two/app"];
    const m = await measure(declare([], SEEDED, repos), NOW, repos);
    expect(m.axis.review_needed).toBeNull();
    expect(m.not_found).toContainEqual({
      at: "axis.review_needed",
      reason: "no trigger fired, but (a) could not be judged: the components were not measured",
    });
    // With a model that fires (c), the entry goes, and the digest stays.
    const fired = await measureBoard({
      declaration: declare([], SEEDED, repos),
      root,
      repos,
      paths,
      now: NOW,
      measuredWith: WITH,
      portfolioConfigPath: PORTFOLIO(),
      probeImports: NOTHING_TO_IMPORT,
      model: "Claude Fable 5.1",
    });
    expect(fired.not_found.filter((n) => n.at.startsWith("axis"))).toEqual([]);
    expect(fired.complete).toBe(m.complete);
    expect(fired.digest).toBe(m.digest);
  });

  it("is left out of the digest", async () => {
    const declaration = declare([], SEEDED);
    const m = await measure(declaration);
    expect(m.methods.axis).toBe(2);
    expect(m.axis.review_needed).toBe(false);
    expect(
      boardDigest(
        { ...m, axis: { ...m.axis, review_needed: true } },
        boardDeclarationSnapshot(declaration),
      ),
    ).toBe(m.digest);
  });
});

describe("measureBoard: against the previous record", () => {
  const ID = "01M4A00000000000000000000A";

  // What a record of `m` reads back as.
  function recordOf(m: BoardMeasurement, over: Record<string, unknown> = {}): ReadBoardRecord {
    const { diff: _diff, ...measure } = m;
    return {
      record_version: 1,
      recorded_at: m.measured_at,
      measure,
      observed: {},
      cells: [],
      judged_by: { model: "Claude Opus 5.5" },
      axis_review: null,
      ...over,
    } as unknown as ReadBoardRecord;
  }

  function against(
    declaration: BoardDeclaration,
    previous: BoardPreviousRecords,
    repos: readonly string[],
    model?: string,
  ): Promise<BoardMeasurement> {
    return measureBoard({
      declaration,
      root,
      repos,
      paths,
      now: NOW,
      measuredWith: WITH,
      portfolioConfigPath: PORTFOLIO(),
      probeImports: NOTHING_TO_IMPORT,
      previous,
      ...(model === undefined ? {} : { model }),
    });
  }

  it("says what moved since the previous record, and leaves that out of the digest", async () => {
    await repo("app", { "package.json": "{}\n" });
    const declaration = declare([], {}, ["app"]);
    const first = await measure(declaration, NOW, ["app"]);
    expect(first.diff).toBeNull();
    await writeFile(join(root, "app", "README.md"), "# app\n");
    const second = await against(
      declaration,
      {
        last: { status: "found", id: ID, record: recordOf(first) },
        lastReview: { status: "none" },
      },
      ["app"],
    );
    expect(second.diff).toEqual({
      against: ID,
      values: [
        { at: 'repos["app"].files', before: 1, after: 2, delta: 1 },
        { at: 'repos["app"].uncommitted', before: 0, after: 1, delta: 1 },
      ],
      methods: [],
      added: [],
      removed: [],
    });
    expect(boardDigest({ ...second, diff: null }, boardDeclarationSnapshot(declaration))).toBe(
      second.digest,
    );
    expect(second.complete).toBe(true);
  });

  it("counts gone what only the previous record found, and fires (e) for a method that moved", async () => {
    await repo("app", { "package.json": "{}\n" });
    const declaration = declare([], { components: { app: { lane: "-", note: "x" } } }, ["app"]);
    const first = await measure(declaration, NOW, ["app"]);
    const then = recordOf({
      ...first,
      methods: { ...first.methods, components: 1 },
      components: {
        ...first.components,
        found: {
          app: { kinds: ["ci", "manifest"], status: "known" },
          "app/old": { kinds: ["env"], status: "unacknowledged" },
        },
      },
    });
    const m = await against(
      declaration,
      { last: { status: "found", id: ID, record: then }, lastReview: { status: "none" } },
      ["app"],
    );
    expect(m.components.gone).toEqual(["app/old"]);
    expect(m.components.kind_changed).toEqual([
      { key: "app", before: ["ci", "manifest"], after: ["manifest"] },
    ]);
    expect(m.axis.reasons).toEqual([
      { trigger: "a", detail: "components: 0 unacknowledged, 1 gone, 1 with changed kinds" },
      { trigger: "b", detail: "the axis has no review on record" },
      { trigger: "e", detail: "methods changed since the previous record: components 1 -> 2" },
    ]);
    expect(m.diff?.methods).toEqual([{ section: "components", before: 1, after: 2 }]);
  });

  it("takes the last review a record holds, dated in the effort's time zone", async () => {
    const declaration = declare([], {
      axis: { version: 1, review_due_days: 60, seed_review: { date: "2026-01-01", model: "Seed" } },
      effort: { start: "2026-04-28", time_zone: "Asia/Tokyo" },
    });
    const first = await measure(declaration);
    // 16:00 on the 4th in UTC is the 5th in Tokyo.
    const reviewed = recordOf(first, {
      recorded_at: "2026-10-04T16:00:00.000Z",
      judged_by: { model: "Other Model" },
      axis_review: { triggers: ["d"], summary: "s" },
    });
    const m = await against(
      declaration,
      {
        last: { status: "found", id: ID, record: reviewed },
        lastReview: { status: "found", id: ID, record: reviewed },
      },
      [],
      "Claude Opus 5.5",
    );
    expect(m.axis.last_review).toEqual({
      date: "2026-10-05",
      model: "Other Model",
      from: "record",
      record: ID,
    });
    expect(m.axis.reasons).toEqual([
      { trigger: "c", detail: "Claude Opus 5.5 judges; Other Model reviewed last" },
    ]);
  });

  it("does not take a previous record it cannot read as none", async () => {
    await repo("app", { "package.json": "{}\n" });
    const reason = `the record ${ID} could not be read as JSON`;
    const m = await against(
      declare([], { components: { app: { lane: "-", note: "x" } } }, ["app"]),
      { last: { status: "unreadable", reason }, lastReview: { status: "unreadable", reason } },
      ["app"],
    );
    expect(m.diff).toBeNull();
    expect(m.axis.review_needed).toBeNull();
    expect(m.complete).toBe(false);
    expect(m.components.gone).toBeNull();
    expect(m.not_found.map((n) => n.at)).toEqual([
      "components.gone",
      "components.kind_changed",
      "diff",
      "axis.last_review",
      "axis.review_needed",
    ]);
    expect(m.not_found).toContainEqual({ at: "diff", reason });
  });

  it("fires (a) on a registered component not found, whatever the unreadable record would add", async () => {
    await repo("app", { "package.json": "{}\n" });
    const reason = `the record ${ID} could not be read as JSON`;
    const m = await against(
      declare(
        [],
        { components: { app: { lane: "-", note: "x" }, "app/gone": { lane: "-", note: "y" } } },
        ["app"],
      ),
      { last: { status: "unreadable", reason }, lastReview: { status: "none" } },
      ["app"],
    );
    expect(m.components.gone).toBeNull();
    expect(m.axis.reasons[0]).toEqual({
      trigger: "a",
      detail: "components: 0 unacknowledged, 1 registered gone",
    });
    expect(m.axis.review_needed).toBe(true);
  });

  it("dates a review on record by its day in UTC when no time zone can be named", async () => {
    const declaration = declare([], { effort: { start: "2026-04-28" } });
    const first = await measure(declaration);
    const reviewed = recordOf(first, {
      recorded_at: "2026-10-04T23:30:00.000Z",
      axis_review: { triggers: ["d"], summary: "s" },
    });
    // This host's zone, as Intl names it under an unknown TZ: none.
    const resolved = Intl.DateTimeFormat.prototype.resolvedOptions;
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (
      this: Intl.DateTimeFormat,
    ) {
      return { ...resolved.call(this), timeZone: undefined as unknown as string };
    });
    try {
      const m = await against(
        declaration,
        {
          last: { status: "found", id: ID, record: reviewed },
          lastReview: { status: "found", id: ID, record: reviewed },
        },
        [],
      );
      expect(m.axis.last_review).toMatchObject({ date: "2026-10-04", from: "record" });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("measureBoard: the name of a file and the paths of files", () => {
  // A version 3 declaration of `measures` over the repo "app".
  const declare3 = (measures: Record<string, unknown>[]) => declare(measures, { board_version: 3 });
  const names = (over: Record<string, unknown>) => ({
    id: "latest",
    kind: "file_name",
    repo: "app",
    include: ["db/migrations/*.sql"],
    pick: "last",
    unit: "name",
    ...over,
  });
  const paths3 = (over: Record<string, unknown>) => ({
    id: "migrations",
    kind: "file_paths",
    repo: "app",
    include: ["db/migrations/*.sql"],
    unit: "files",
    ...over,
  });

  beforeEach(async () => {
    await repo(
      "app",
      {
        "db/migrations/20260101_init.sql": "",
        "db/migrations/20260301_users.sql": "",
        "db/migrations/schema.sql": "",
        "db/migrations/README.md": "",
        "db/other/20261231_late.sql": "",
      },
      { "db/migrations/20260401_new.sql": "" },
    );
  });

  it("picks the first or the last name in byte order, narrowed by the pattern before it picks", async () => {
    const m = await measure(
      declare3([
        names({ id: "last" }),
        names({ id: "first", pick: "first" }),
        names({ id: "last_date", pattern: "^(\\d{8})_" }),
        names({ id: "first_date", pick: "first", pattern: "^(\\d{8})_" }),
        names({ id: "whole", pattern: "^\\d{8}_", group: 0 }),
        names({ id: "month", pattern: "^(\\d{4})(\\d{2})", group: 2 }),
        names({ id: "last_main", pattern: "^(\\d{8})_", at: "main" }),
        names({ id: "no_schema", exclude: ["**/schema.sql"] }),
      ]),
      NOW,
      ["app"],
    );
    // schema.sql comes after every name that starts with a digit.
    expect(measured(m, "last")).toBe("schema.sql");
    expect(measured(m, "first")).toBe("20260101_init.sql");
    // Narrowed first: schema.sql, last in the order, has no date and is not picked.
    expect(measured(m, "last_date")).toBe("20260401");
    expect(measured(m, "first_date")).toBe("20260101");
    expect(measured(m, "whole")).toBe("20260401_");
    expect(measured(m, "month")).toBe("04");
    // The untracked one is not at main.
    expect(measured(m, "last_main")).toBe("20260301");
    expect(measured(m, "no_schema")).toBe("20260401_new.sql");
    expect(m.not_found).toEqual([]);
    expect(m.measures.last).toEqual({ value: "schema.sql", unit: "name" });
  });

  it("orders by the whole path in bytes, not by the name or the locale", async () => {
    await repo("names", {
      "a/zzz.txt": "",
      "b/aaa.txt": "",
      "c/B.txt": "",
      "c/a.txt": "",
      "d/z.txt": "",
      "d/\u00e9.txt": "",
      "e/\uff5e.txt": "",
      "e/\u{1f600}.txt": "",
    });
    const m = await measure(
      declare(
        [
          names({ id: "across", repo: "names", include: ["a/*", "b/*"] }),
          names({ id: "upper_first", repo: "names", include: ["c/*"], pick: "first" }),
          names({ id: "accent_last", repo: "names", include: ["d/*"] }),
          names({ id: "astral_last", repo: "names", include: ["e/*"] }),
          paths3({ id: "all", repo: "names", include: ["**/*.txt"] }),
        ],
        { board_version: 3 },
        ["names"],
      ),
      NOW,
      ["names"],
    );
    // b/aaa.txt is after a/zzz.txt as a path, though its name is before.
    expect(measured(m, "across")).toBe("aaa.txt");
    // 'B' (0x42) is before 'a' (0x61); the locale would put 'a' first.
    expect(measured(m, "upper_first")).toBe("B.txt");
    // The first byte of '\u00e9' (0xc3) is after 'z'.
    expect(measured(m, "accent_last")).toBe("\u00e9.txt");
    // U+1F600 is four bytes from 0xf0, after U+FF5E (0xef ...), though as
    // UTF-16 its first unit (0xd83d) is before 0xff5e.
    expect(measured(m, "astral_last")).toBe("\u{1f600}.txt");
    expect(measured(m, "all")).toEqual([
      "a/zzz.txt",
      "b/aaa.txt",
      "c/B.txt",
      "c/a.txt",
      "d/z.txt",
      "d/\u00e9.txt",
      "e/\uff5e.txt",
      "e/\u{1f600}.txt",
    ]);
  });

  it("takes the paths matched in byte order, an empty list when none is, and keeps the lane", async () => {
    const m = await measure(
      declare3([
        paths3({ lane: "core" }),
        paths3({ id: "at_main", at: "main" }),
        paths3({ id: "dated", include: ["db/**/2026*.sql"], exclude: ["db/other/**"] }),
        paths3({ id: "none", include: ["db/migrations/*.rb"] }),
      ]),
      NOW,
      ["app"],
    );
    expect(m.measures.migrations).toEqual({
      value: [
        "db/migrations/20260101_init.sql",
        "db/migrations/20260301_users.sql",
        "db/migrations/20260401_new.sql",
        "db/migrations/schema.sql",
      ],
      unit: "files",
      lane: ["core"],
    });
    expect(measured(m, "at_main")).toEqual([
      "db/migrations/20260101_init.sql",
      "db/migrations/20260301_users.sql",
      "db/migrations/schema.sql",
    ]);
    expect(measured(m, "dated")).toEqual([
      "db/migrations/20260101_init.sql",
      "db/migrations/20260301_users.sql",
      "db/migrations/20260401_new.sql",
    ]);
    // Nothing matched under a directory that is there: a list, not a gap.
    expect(measured(m, "none")).toEqual([]);
    expect(m.complete).toBe(true);
  });

  it("is not measured with no file to pick, a group that took no part, or a directory with nothing under it", async () => {
    const m = await measure(
      declare(
        [
          names({ id: "no_file", include: ["db/migrations/*.rb"] }),
          names({ id: "no_name", pattern: "^v(\\d+)_" }),
          names({ id: "no_group", pattern: "^(?:(\\d{8})_)?schema", pick: "last" }),
          names({ id: "no_dir", include: ["db/nope/*.sql"] }),
          names({ id: "no_dir_main", include: ["db/nope/*.sql"], at: "main" }),
          paths3({ id: "paths_no_dir", include: ["db/nope/*.sql"] }),
          names({ id: "no_repo", repo: "gone" }),
        ],
        { board_version: 3 },
        ["app", "gone"],
      ),
      NOW,
      ["app"],
    );
    for (const id of [
      "no_file",
      "no_name",
      "no_group",
      "no_dir",
      "no_dir_main",
      "paths_no_dir",
      "no_repo",
    ]) {
      expect(measured(m, id)).toBeNull();
    }
    expect(m.complete).toBe(false);
    expect(m.not_found.filter((n) => n.at.startsWith("measures."))).toEqual([
      { at: "measures.no_file", reason: "no file is matched in the working tree" },
      {
        at: "measures.no_name",
        reason: "no file matched has a name the pattern matches in the working tree",
      },
      { at: "measures.no_group", reason: "group 1 took no part in the match of 'schema.sql'" },
      { at: "measures.no_dir", reason: "nothing is under 'db/nope' in the working tree" },
      { at: "measures.no_dir_main", reason: "nothing is under 'db/nope' at 'main'" },
      { at: "measures.paths_no_dir", reason: "nothing is under 'db/nope' in the working tree" },
      {
        at: "measures.no_repo",
        reason: expect.stringMatching(/^the repo 'gone' /) as unknown as string,
      },
    ]);
  });

  it("keeps once two paths that read as the same text, as two that are not UTF-8 do", async () => {
    const dir = await repo("bytes", { "keep.txt": "" });
    const blob = git(dir, "hash-object", "-w", "keep.txt").trim();
    // x, a byte that is not UTF-8, then .txt: each reads as x\ufffd.txt.
    const entry = (byte: number) =>
      Buffer.concat([
        Buffer.from(`100644 ${blob}\t`),
        Buffer.from([0x78, byte]),
        Buffer.from(".txt\0"),
      ]);
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      cwd: dir,
      env: GIT_ENV,
      input: Buffer.concat([entry(0xfe), entry(0xff)]),
    });
    git(dir, "commit", "-q", "-m", "bytes");
    const m = await measure(
      declare(
        [paths3({ id: "all", repo: "bytes", include: ["*.txt"], at: "main" })],
        { board_version: 3 },
        ["bytes"],
      ),
      NOW,
      ["bytes"],
    );
    expect(measured(m, "all")).toEqual(["keep.txt", "x\ufffd.txt"]);
  });

  it("holds at most 1000 paths, and is not measured with more", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 1001 }, (_, i) => [`many/f${String(i).padStart(4, "0")}.txt`, ""]),
    );
    await repo("big", files);
    const m = await measure(
      declare(
        [
          paths3({
            id: "at_most",
            repo: "big",
            include: ["many/*.txt"],
            exclude: ["many/f1000.txt"],
          }),
          paths3({ id: "too_many", repo: "big", include: ["many/*.txt"] }),
        ],
        { board_version: 3 },
        ["big"],
      ),
      NOW,
      ["big"],
    );
    const atMost = measured(m, "at_most") as string[];
    expect(atMost).toHaveLength(1000);
    expect(atMost[0]).toBe("many/f0000.txt");
    expect(atMost.at(-1)).toBe("many/f0999.txt");
    expect(measured(m, "too_many")).toBeNull();
    expect(m.not_found).toEqual([
      {
        at: "measures.too_many",
        reason: "1001 files match, more than the 1000 a file_paths measure holds",
      },
    ]);
  });
});

describe.skipIf(process.platform === "win32")(
  "measureBoard: the name and the paths of files, and a symlink that leaves the repository",
  () => {
    it("is not measured when a file matched is a symlink to outside the repository", async () => {
      const dir = await repo("app", { "docs/a.md": "a\n" });
      await writeFile(join(root, "secret.md"), "s\n");
      await symlink("../../secret.md", join(dir, "docs/z.md"));
      const m = await measure(
        declare(
          [
            {
              id: "name",
              kind: "file_name",
              repo: "app",
              include: ["docs/*.md"],
              pick: "first",
              unit: "name",
            },
            { id: "paths", kind: "file_paths", repo: "app", include: ["docs/*.md"], unit: "files" },
          ],
          { board_version: 3 },
        ),
        NOW,
        ["app"],
      );
      expect(measured(m, "name")).toBeNull();
      expect(measured(m, "paths")).toBeNull();
      expect(m.not_found.filter((n) => n.at.startsWith("measures."))).toEqual([
        { at: "measures.name", reason: "'docs/z.md' is a symlink to outside the repository" },
        { at: "measures.paths", reason: "'docs/z.md' is a symlink to outside the repository" },
      ]);
    });
  },
);

describe("measureBoard: totals, a measure's lanes and ids with '.'", () => {
  // A version 3 declaration over the repos "app" and "web", with two lanes.
  const declare3 = (measures: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
    declare(
      measures,
      {
        board_version: 3,
        lanes: [
          { id: "core", name: "Core" },
          { id: "site", name: "Site" },
        ],
        ...extra,
      },
      ["app", "web"],
    );
  const files = (
    id: string,
    repoPath: string,
    include: string[],
    over: Record<string, unknown> = {},
  ) => ({ id, kind: "file_count", repo: repoPath, include, unit: "files", ...over });
  const ofMeasures = (m: BoardMeasurement) =>
    m.not_found.filter((n) => n.at.startsWith("measures"));

  beforeEach(async () => {
    await repo("app", { "src/a.ts": "", "src/b.ts": "", "src/c.ts": "" });
    await repo("web", { "pages/x.md": "", "pages/y.md": "" });
  });

  it("adds up plus and takes away minus, over measures of two repos and integers, below 0 too", async () => {
    const m = await measure(
      declare3([
        { id: "left", kind: "total", plus: [4], minus: ["app.src", "web.pages"], unit: "slots" },
        files("app.src", "app", ["src/*.ts"]),
        files("web.pages", "web", ["pages/*.md"]),
        { id: "all", kind: "total", plus: ["app.src", "web.pages", 10], unit: "files" },
        { id: "twice", kind: "total", plus: ["app.src", "app.src"], minus: [-1], unit: "files" },
        { id: "none", kind: "total", plus: [0], unit: "files" },
      ]),
      NOW,
      ["app", "web"],
    );
    expect(measured(m, "left")).toBe(-1);
    expect(measured(m, "all")).toBe(15);
    expect(measured(m, "twice")).toBe(7);
    expect(measured(m, "none")).toBe(0);
    expect(ofMeasures(m)).toEqual([]);
    // In the order declared, a total ahead of what it takes as well.
    expect(Object.keys(m.measures)).toEqual([
      "left",
      "app.src",
      "web.pages",
      "all",
      "twice",
      "none",
    ]);
    expect(m.measures.left).toEqual({ value: -1, unit: "slots" });
  });

  it("is null when a measure it takes was not measured, naming each once in order", async () => {
    const m = await measure(
      declare3([
        files("gone", "app", ["missing/*.ts"]),
        files("app.src", "app", ["src/*.ts"]),
        files("web.none", "web", ["none/*.md"]),
        {
          id: "sum",
          kind: "total",
          plus: ["gone", "app.src", "gone"],
          minus: ["web.none"],
          unit: "files",
        },
        { id: "one", kind: "total", plus: [1], minus: ["gone"], unit: "files" },
        { id: "fine", kind: "total", plus: ["app.src"], unit: "files" },
      ]),
      NOW,
      ["app", "web"],
    );
    expect(measured(m, "sum")).toBeNull();
    expect(measured(m, "one")).toBeNull();
    expect(measured(m, "fine")).toBe(3);
    // An id with '.' is named as a key, not as a path into a measure.
    expect(ofMeasures(m)).toEqual([
      { at: "measures.gone", reason: "nothing is under 'missing' in the working tree" },
      { at: 'measures["web.none"]', reason: "nothing is under 'none' in the working tree" },
      { at: "measures.sum", reason: "'gone', 'web.none' are not measured" },
      { at: "measures.one", reason: "'gone' is not measured" },
    ]);
    expect(m.complete).toBe(false);
  });

  it("is exact up to the integers a number holds exactly, and null past them", async () => {
    const max = Number.MAX_SAFE_INTEGER;
    const m = await measure(
      declare3([
        { id: "top", kind: "total", plus: [max], unit: "n" },
        { id: "bottom", kind: "total", plus: [0], minus: [max], unit: "n" },
        // max + 2 is not held exactly, but what the total comes to is.
        { id: "back", kind: "total", plus: [max, 2], minus: [3], unit: "n" },
        { id: "over", kind: "total", plus: [max, 1], unit: "n" },
        { id: "under", kind: "total", plus: [-1], minus: [max], unit: "n" },
        files("gone", "app", ["missing/*.ts"]),
        // What it lacks is said before what it would come to.
        { id: "lacking", kind: "total", plus: [max, 1, "gone"], unit: "n" },
      ]),
    );
    expect(measured(m, "top")).toBe(max);
    expect(measured(m, "bottom")).toBe(-max);
    expect(measured(m, "back")).toBe(max - 1);
    const past = `the total is out of the range a number holds exactly (-${max} to ${max})`;
    expect(ofMeasures(m)).toEqual([
      { at: "measures.over", reason: past },
      { at: "measures.under", reason: past },
      { at: "measures.gone", reason: "nothing is under 'missing' in the working tree" },
      { at: "measures.lacking", reason: "'gone' is not measured" },
    ]);
  });

  it("keeps a measure's lanes as a list, of one or more, and none when it has none", async () => {
    const m = await measure(
      declare3([
        files("one", "app", ["src/*.ts"], { lane: "core" }),
        files("two", "app", ["src/*.ts"], { lane: ["site", "core"] }),
        files("bare", "app", ["src/*.ts"]),
        { id: "sum", kind: "total", plus: ["one"], unit: "files", lane: ["site"] },
      ]),
      NOW,
      ["app"],
    );
    expect(m.measures.one).toEqual({ value: 3, unit: "files", lane: ["core"] });
    expect(m.measures.two).toEqual({ value: 3, unit: "files", lane: ["site", "core"] });
    expect(m.measures.bare).toEqual({ value: 3, unit: "files" });
    expect(m.measures.sum).toEqual({ value: 3, unit: "files", lane: ["site"] });
  });

  it("reads the lane of a version 1 board as a list of one, in the measurement and the snapshot", async () => {
    const d = declare([files("one", "app", ["src/*.ts"], { lane: "core" })], {}, ["app", "web"]);
    const m = await measure(d, NOW, ["app"]);
    expect(m.measures.one?.lane).toEqual(["core"]);
    expect(boardDeclarationSnapshot(d).measures[0]?.lane).toEqual(["core"]);
  });

  it("takes a total, and a measure whose id holds '.', in a ratio", async () => {
    const m = await measure(
      declare3(
        [
          files("app.src", "app", ["src/*.ts"]),
          { id: "all", kind: "total", plus: ["app.src", 3], unit: "files" },
        ],
        { ratios: [{ id: "share", label: "share", numerator: "app.src", denominator: "all" }] },
      ),
      NOW,
      ["app"],
    );
    expect(m.ratios.share).toEqual({ value: 0.5, numerator: "app.src", denominator: "all" });
  });
});
