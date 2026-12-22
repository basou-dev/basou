import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { basouPaths, createManifest, ensureBasouDirectory, writeManifest } from "@basou/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeProjectDir } from "../commands/import.js";
import type { ZstdApi } from "./codex-rollouts.js";
import { FAKE_ZSTD, fakeZstdCompress } from "./fake-zstd.js";
import {
  type CoverageResult,
  checkPortfolioCoverage,
  countRecentNearWorkspaces,
  formatCoverageReport,
  uncapturedTotal,
} from "./portfolio-coverage.js";
import type { WorkspaceEntry } from "./view-server.js";

const execFileAsync = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };

let parent: string | undefined;

beforeEach(async () => {
  // realpath, because coverage derives a workspace's roots from `git
  // rev-parse --show-toplevel` exactly as `basou import` does, and on macOS the
  // tmpdir spelling is a symlink to /private/var. A fixture using the symlinked
  // spelling would be a fixture where import genuinely does not attribute.
  parent = await realpath(await mkdtemp(join(tmpdir(), "basou-coverage-")));
});

afterEach(async () => {
  if (parent !== undefined) await rm(parent, { recursive: true, force: true });
  parent = undefined;
});

function getParent(): string {
  if (parent === undefined) throw new Error("parent not initialized");
  return parent;
}

function wsEntry(repoRoot: string, label = "ws"): WorkspaceEntry {
  return {
    key: `k-${label}`,
    label,
    paths: basouPaths(repoRoot),
    repoRoot,
    importCtx: { cwd: repoRoot },
    initialized: true,
  };
}

/**
 * A workspace `basou import` can actually run in: a git repo with a readable
 * `.basou/` declaring `sourceRoots`. Coverage derives declared roots exactly as
 * import does — git toplevel plus an initialized store — so a fixture that
 * skips either would not be attributed.
 */
async function initWorkspace(repoRoot: string, sourceRoots: string[]): Promise<void> {
  await mkdir(repoRoot, { recursive: true });
  await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], {
    cwd: repoRoot,
    env: GIT_ENV,
  });
  const paths = await ensureBasouDirectory(repoRoot);
  await writeManifest(paths, createManifest({ workspaceName: "ws", sourceRoots }));
}

/**
 * Write a Claude transcript recording `cwd`, in the per-project directory the
 * real Claude Code would use for `dirFor` (default: the recorded cwd). Passing
 * a different `dirFor` builds the case where the cwd is declared but the file
 * sits in a directory the importer never lists.
 */
async function claudeTranscript(
  projectsRoot: string,
  id: string,
  cwd: string | undefined,
  dirFor?: string,
): Promise<void> {
  const dir = join(projectsRoot, encodeProjectDir(dirFor ?? cwd ?? "unknown"));
  await mkdir(dir, { recursive: true });
  const lines = [
    JSON.stringify({ type: "summary", summary: "no cwd on this record" }),
    ...(cwd !== undefined ? [JSON.stringify({ type: "user", cwd, message: {} })] : []),
  ];
  await writeFile(join(dir, `${id}.jsonl`), `${lines.join("\n")}\n`, "utf8");
}

/** Write a Codex rollout whose first record is a usable `session_meta`. */
async function codexRollout(
  sessionsRoot: string,
  id: string,
  cwd: string | undefined,
): Promise<void> {
  const dir = join(sessionsRoot, "2026", "09", "07");
  await mkdir(dir, { recursive: true });
  const meta = { type: "session_meta", payload: { id, ...(cwd !== undefined ? { cwd } : {}) } };
  await writeFile(join(dir, `rollout-${id}.jsonl`), `${JSON.stringify(meta)}\n`, "utf8");
}

/** Write a rollout whose records the Codex import guard rejects. */
async function codexRolloutRaw(sessionsRoot: string, id: string, lines: string[]): Promise<void> {
  const dir = join(sessionsRoot, "2026", "09", "07");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `rollout-${id}.jsonl`), `${lines.join("\n")}\n`, "utf8");
}

async function run(
  workspaces: WorkspaceEntry[],
  claudeProjectsDir: string,
  codexSessionsDir: string,
  // An absent registry by default, so resolving a storeless entry never reads
  // the developer's own ~/.basou/portfolio.yaml.
  portfolioConfigPath = join(getParent(), "absent-portfolio.yaml"),
): Promise<CoverageResult> {
  return checkPortfolioCoverage(workspaces, {
    claudeProjectsDir,
    codexSessionsDir,
    portfolioConfigPath,
  });
}

describe("checkPortfolioCoverage", () => {
  it("attributes a log whose cwd equals a declared source root", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });
    await initWorkspace(ws, [".", "../repo"]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await claudeTranscript(claude, "t1", repo);
    await codexRollout(codex, "r1", ws);

    const result = await run([wsEntry(ws)], claude, codex);

    expect(result.logsScanned).toBe(2);
    expect(result.attributed).toBe(2);
    expect(result.groups).toEqual([]);
    expect(uncapturedTotal(result)).toBe(0);
    expect(formatCoverageReport(result)[0]).toContain("Capture coverage: OK");
  });

  it("groups logs under no declared root by cwd, counting both adapters", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    await initWorkspace(ws, ["."]);
    const stray = join(root, "stray");
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await claudeTranscript(claude, "t1", stray);
    await codexRollout(codex, "r1", stray);
    await codexRollout(codex, "r2", stray);

    const result = await run([wsEntry(ws)], claude, codex);

    expect(result.attributed).toBe(0);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).toMatchObject({
      cwd: stray,
      logs: 3,
      sources: ["claude-code", "codex"],
      kind: "no_declared_root",
    });
  });

  it("reports a cwd INSIDE a declared root separately (the exact-match guard drops it)", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    const repo = join(root, "repo");
    const nested = join(repo, "packages", "core");
    await mkdir(nested, { recursive: true });
    await initWorkspace(ws, [".", "../repo"]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await codexRollout(codex, "r1", nested);

    const result = await run([wsEntry(ws)], claude, codex);

    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).toMatchObject({
      cwd: nested,
      kind: "below_declared_root",
      declaredRoot: repo,
    });
    const report = formatCoverageReport(result).join("\n");
    // F7: declaring the subdirectory itself DOES capture it, so the advice must
    // not tell the owner the case is unfixable.
    expect(report).toContain("Declaring that subdirectory itself");
    expect(report).not.toContain("report it rather than working around it");
  });

  it("attributes a Codex cwd spelled through a link to a declared root, as the Codex import does", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    const repo = join(root, "repo");
    const alias = join(root, "alias");
    await mkdir(join(repo, "sub"), { recursive: true });
    await symlink(repo, alias);
    await initWorkspace(ws, [".", "../repo"]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await codexRollout(codex, "r1", alias);
    await codexRollout(codex, "r2", join(alias, "sub"));
    // The Claude Code import matches the recorded cwd string for string, so the
    // same spelling from a transcript stays unattributed.
    await claudeTranscript(claude, "t1", alias);

    const result = await run([wsEntry(ws)], claude, codex);

    expect(result.logsScanned).toBe(3);
    expect(result.attributed).toBe(1);
    expect(result.groups).toEqual([
      {
        cwd: join(alias, "sub"),
        logs: 1,
        sources: ["codex"],
        kind: "below_declared_root",
        declaredRoot: repo,
      },
      { cwd: alias, logs: 1, sources: ["claude-code"], kind: "no_declared_root" },
    ]);
  });

  it("reports one cwd once for each reason when the two importers place it differently", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    const repo = join(root, "repo");
    const alias = join(root, "alias");
    const sub = join(alias, "sub");
    await mkdir(join(repo, "sub"), { recursive: true });
    await symlink(repo, alias);
    await initWorkspace(ws, [".", "../repo"]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await codexRollout(codex, "r1", sub);
    await claudeTranscript(claude, "t1", sub);
    await claudeTranscript(claude, "t2", sub);

    const result = await run([wsEntry(ws)], claude, codex);

    expect(result.attributed).toBe(0);
    expect(result.groups).toEqual([
      { cwd: sub, logs: 1, sources: ["codex"], kind: "below_declared_root", declaredRoot: repo },
      { cwd: sub, logs: 2, sources: ["claude-code"], kind: "no_declared_root" },
    ]);
    expect(uncapturedTotal(result)).toBe(3);
  });

  it("does not treat a sibling path that merely shares a prefix as being inside a root", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });
    await initWorkspace(ws, [".", "../repo"]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await codexRollout(codex, "r1", `${repo}-site`);

    const result = await run([wsEntry(ws)], claude, codex);

    expect(result.groups[0]).toMatchObject({ kind: "no_declared_root" });
  });

  it("does not attribute a transcript whose cwd is declared but whose directory import never lists", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    await initWorkspace(ws, ["."]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    // cwd IS the declared root, but the file sits in another project's dir.
    await claudeTranscript(claude, "t1", ws, join(root, "unrelated"));

    const result = await run([wsEntry(ws)], claude, codex);

    expect(result.attributed).toBe(0);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).toMatchObject({ cwd: ws, kind: "dir_not_listed" });
    expect(formatCoverageReport(result).join("\n")).toContain("is never listed by the importer");
  });

  it("orders the declared-root kinds first, then by log count", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    const repo = join(root, "repo");
    await mkdir(join(repo, "sub"), { recursive: true });
    await initWorkspace(ws, [".", "../repo"]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await claudeTranscript(claude, "t1", ws, join(root, "unrelated"));
    await codexRollout(codex, "n1", join(repo, "sub"));
    for (const id of ["a1", "a2", "a3"]) {
      await codexRollout(codex, id, join(root, "elsewhere"));
    }

    const result = await run([wsEntry(ws)], claude, codex);

    expect(result.groups.map((g) => g.kind)).toEqual([
      "dir_not_listed",
      "below_declared_root",
      "no_declared_root",
    ]);
    expect(result.groups.map((g) => g.logs)).toEqual([1, 1, 3]);
  });

  it("applies the Codex import guard: a cwd outside a usable first-line session_meta is not attributed", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    await initWorkspace(ws, ["."]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    // Each of these carries the declared root as a cwd somewhere, yet the Codex
    // importer treats none of them as a candidate.
    await codexRolloutRaw(codex, "notmeta", [
      JSON.stringify({ type: "turn_context", payload: { cwd: ws } }),
    ]);
    await codexRolloutRaw(codex, "badfirst", [
      "{ not json",
      JSON.stringify({ type: "session_meta", payload: { id: "badfirst", cwd: ws } }),
    ]);
    await codexRolloutRaw(codex, "noid", [
      JSON.stringify({ type: "session_meta", payload: { cwd: ws } }),
    ]);

    const result = await run([wsEntry(ws)], claude, codex);

    expect(result.logsScanned).toBe(3);
    expect(result.attributed).toBe(0);
    expect(result.groups).toEqual([]);
    expect(result.unplaceable).toBe(3);
    expect(uncapturedTotal(result)).toBe(3);
  });

  it("counts a log with no usable cwd as uncaptured, never as OK", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    await initWorkspace(ws, ["."]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await claudeTranscript(claude, "t1", undefined, ws);
    await codexRollout(codex, "r1", undefined);

    const result = await run([wsEntry(ws)], claude, codex);

    expect(result.unplaceable).toBe(2);
    expect(result.attributed).toBe(0);
    expect(uncapturedTotal(result)).toBe(2);
    const report = formatCoverageReport(result).join("\n");
    // F6: both importers DROP a log with no usable cwd, so calling this "OK,
    // all imported" reported uncaptured logs as captured.
    expect(report).not.toContain("Capture coverage: OK");
    expect(report).toContain("2 of 2 source log(s) (100%)");
    expect(report).toContain("no directory to name");
  });

  it("scans a symlinked per-project directory, which the importer reads through", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    await initWorkspace(ws, ["."]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await mkdir(claude, { recursive: true });
    await mkdir(codex, { recursive: true });
    const real = join(root, "elsewhere");
    await mkdir(real, { recursive: true });
    await writeFile(join(real, "t1.jsonl"), `${JSON.stringify({ cwd: ws })}\n`, "utf8");
    await symlink(real, join(claude, encodeProjectDir(ws)));

    const result = await run([wsEntry(ws)], claude, codex);

    // F8: judging the entry by isDirectory() alone dropped it from the scan
    // entirely — it landed in no counter and the denominator was wrong.
    expect(result.logsScanned).toBe(1);
    expect(result.attributed).toBe(1);
  });

  it("attributes across every registered workspace, not just the first", async () => {
    const root = getParent();
    const a = join(root, "a");
    const b = join(root, "b");
    await initWorkspace(a, ["."]);
    await initWorkspace(b, ["."]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await codexRollout(codex, "r1", b);

    expect((await run([wsEntry(a, "a")], claude, codex)).groups).toHaveLength(1);
    expect((await run([wsEntry(a, "a"), wsEntry(b, "b")], claude, codex)).attributed).toBe(1);
  });

  it("declares nothing for a registered entry import cannot run in", async () => {
    const root = getParent();
    const bare = join(root, "bare"); // registered, but no git repo and no .basou
    await mkdir(bare, { recursive: true });
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await codexRollout(codex, "r1", bare);

    const result = await run([wsEntry(bare, "bare")], claude, codex);

    // F2: counting the entry's own root as declared let registering a path move
    // the number while capturing nothing (`basou import` asserts a git repo and
    // an initialized store before reading a log).
    expect(result.attributed).toBe(0);
    expect(result.groups).toHaveLength(1);
    expect(result.inertWorkspaces).toEqual([{ path: bare, reason: "not_a_git_repo" }]);
    expect(formatCoverageReport(result).join("\n")).toContain("not a git repository");
  });

  it("declares the roots of the repo a registered workspace view links", async () => {
    const root = getParent();
    const planning = join(root, "planning");
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });
    await initWorkspace(planning, [".", "../repo"]);
    const view = join(root, "planning-view"); // registered: outside git, links the planning repo
    await mkdir(view);
    await symlink(planning, join(view, "planning"));
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await codexRollout(codex, "r1", repo);

    const result = await run([wsEntry(view, "view")], claude, codex);

    // `basou import` run in the view imports into the planning repo, so the view
    // declares that repo's roots rather than being inert.
    expect(result.inertWorkspaces).toEqual([]);
    expect(result.attributed).toBe(1);
  });

  it("declares the roots of the workspace that aggregates a registered member", async () => {
    const root = getParent();
    const planning = join(root, "planning");
    const member = join(root, "member");
    await mkdir(member, { recursive: true });
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], {
      cwd: member,
      env: GIT_ENV,
    });
    await initWorkspace(planning, [".", "../member"]);
    const registry = join(root, "portfolio.yaml");
    await writeFile(registry, `version: 1\nworkspaces:\n  - path: ${planning}\n`, "utf8");
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await codexRollout(codex, "r1", member);

    const result = await run([wsEntry(member, "member")], claude, codex, registry);

    expect(result.inertWorkspaces).toEqual([]);
    expect(result.attributed).toBe(1);
  });

  it("reports a git repo with no .basou store as inert, not as a declared root", async () => {
    const root = getParent();
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], {
      cwd: repo,
      env: GIT_ENV,
    });
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await codexRollout(codex, "r1", repo);

    const result = await run([wsEntry(repo, "repo")], claude, codex);

    expect(result.attributed).toBe(0);
    expect(result.inertWorkspaces).toEqual([{ path: repo, reason: "no_store" }]);
  });

  it("says registering in portfolio.yaml alone imports nothing", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    await initWorkspace(ws, ["."]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await codexRollout(codex, "r1", join(root, "stray"));

    const report = formatCoverageReport(await run([wsEntry(ws)], claude, codex)).join("\n");

    // F2/F3: the old remedy named portfolio.yaml as a way to start capturing.
    expect(report).toContain("import.source_roots to start capturing it");
    expect(report).toContain("portfolio.yaml alone imports nothing");
  });

  it("reports an absent adapter tree instead of failing", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    await initWorkspace(ws, ["."]);
    const codex = join(root, "codex");
    await codexRollout(codex, "r1", ws);

    const result = await run([wsEntry(ws)], join(root, "no-such-claude"), codex);

    expect(result.absentTrees).toEqual([join(root, "no-such-claude")]);
    expect(result.logsScanned).toBe(1);
    expect(formatCoverageReport(result)[0]).toContain("not scanned:");
  });

  it("says there is nothing to check when both trees are absent", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    await initWorkspace(ws, ["."]);

    const result = await run([wsEntry(ws)], join(root, "nc"), join(root, "nx"));

    expect(result.logsScanned).toBe(0);
    expect(formatCoverageReport(result)[0]).toContain("nothing to check");
  });

  describe("compressed Codex rollouts", () => {
    async function compressedRollout(sessionsRoot: string, id: string, cwd: string) {
      const dir = join(sessionsRoot, "2026", "09", "08");
      await mkdir(dir, { recursive: true });
      const meta = { type: "session_meta", payload: { id, cwd } };
      await writeFile(
        join(dir, `rollout-${id}.jsonl.zst`),
        fakeZstdCompress(`${JSON.stringify(meta)}\n`),
      );
    }

    const runWith = (
      ws: string,
      claude: string,
      codex: string,
      zstd: ZstdApi | null,
    ): Promise<CoverageResult> =>
      checkPortfolioCoverage([wsEntry(ws)], {
        claudeProjectsDir: claude,
        codexSessionsDir: codex,
        portfolioConfigPath: join(getParent(), "absent-portfolio.yaml"),
        zstd,
      });

    it("attributes a compressed rollout by the cwd it decompresses to", async () => {
      const root = getParent();
      const ws = join(root, "ws");
      await initWorkspace(ws, ["."]);
      const claude = join(root, "claude");
      const codex = join(root, "codex");
      await compressedRollout(codex, "z1", ws);
      await compressedRollout(codex, "z2", join(root, "stray"));

      const r = await runWith(ws, claude, codex, FAKE_ZSTD);

      expect(r.logsScanned).toBe(2);
      expect(r.attributed).toBe(1);
      expect(r.groups.map((g) => [g.cwd, g.logs])).toEqual([[join(root, "stray"), 1]]);
      expect(r.unreadable).toBe(0);
    });

    it("counts a rollout once when Codex left its plain and compressed copies side by side", async () => {
      const root = getParent();
      const ws = join(root, "ws");
      await initWorkspace(ws, ["."]);
      const claude = join(root, "claude");
      const codex = join(root, "codex");
      await codexRollout(codex, "r1", ws);
      const dir = join(codex, "2026", "09", "07");
      await writeFile(
        join(dir, "rollout-r1.jsonl.zst"),
        fakeZstdCompress(
          `${JSON.stringify({ type: "session_meta", payload: { id: "r1", cwd: ws } })}\n`,
        ),
      );

      const r = await runWith(ws, claude, codex, FAKE_ZSTD);

      expect(r.logsScanned).toBe(1);
      expect(r.attributed).toBe(1);
    });

    it("withholds a verdict on a compressed rollout this Node.js cannot decompress", async () => {
      const root = getParent();
      const ws = join(root, "ws");
      await initWorkspace(ws, ["."]);
      const claude = join(root, "claude");
      const codex = join(root, "codex");
      await compressedRollout(codex, "z1", ws);

      const r = await runWith(ws, claude, codex, null);

      expect(r.logsScanned).toBe(1);
      expect(r.unreadable).toBe(1);
      expect(r.attributed).toBe(0);
      expect(formatCoverageReport(r).join("\n")).not.toContain("Capture coverage: OK");
    });
  });

  it("keeps logsScanned equal to its parts", async () => {
    const root = getParent();
    const ws = join(root, "ws");
    await initWorkspace(ws, ["."]);
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    await claudeTranscript(claude, "t1", ws);
    await claudeTranscript(claude, "t2", undefined, ws);
    await codexRollout(codex, "r1", join(root, "stray"));

    const r = await run([wsEntry(ws)], claude, codex);
    const grouped = r.groups.reduce((sum, g) => sum + g.logs, 0);

    expect(r.logsScanned).toBe(r.attributed + grouped + r.unplaceable + r.unreadable);
    expect(r.logsScanned).toBe(3);
  });
});

describe("recent Codex sessions near a workspace", () => {
  const NOW = new Date("2026-05-10T12:00:00.000Z");
  const HOUR = 60 * 60 * 1000;
  const WEEK = 168 * HOUR;
  let sessions: string;
  let registry: string;

  beforeEach(async () => {
    sessions = join(getParent(), "codex");
    registry = join(getParent(), "portfolio.yaml");
  });

  /** A rollout that started `age` before NOW, filed under the UTC date shifted by `shift` days. */
  async function rollout(id: string, cwd: string, age: number, shift = 0): Promise<void> {
    const timestamp = new Date(NOW.getTime() - age).toISOString();
    const filed = new Date(NOW.getTime() - age + shift * 24 * HOUR).toISOString().slice(0, 10);
    const dir = join(sessions, ...filed.split("-"));
    await mkdir(dir, { recursive: true });
    const meta = { type: "session_meta", timestamp, payload: { id, cwd } };
    await writeFile(join(dir, `rollout-${id}.jsonl`), `${JSON.stringify(meta)}\n`);
  }

  async function register(...dirs: string[]): Promise<void> {
    await writeFile(registry, `workspaces:\n${dirs.map((d) => `  - path: ${d}\n`).join("")}`);
  }

  const context = () => ({
    claudeProjectsDir: join(getParent(), "claude"),
    codexSessionsDir: sessions,
    portfolioConfigPath: registry,
    now: NOW,
    homeDir: join(getParent(), "home"),
    // The fixture is under the OS temporary directory, which is left out.
    tempDir: join(getParent(), "temp"),
  });
  const count = () => countRecentNearWorkspaces(context());

  it("counts the sessions no registered workspace imports, started near one", async () => {
    const app = join(getParent(), "app");
    const other = join(getParent(), "other");
    const plain = join(getParent(), "plain");
    await initWorkspace(app, ["."]);
    await initWorkspace(other, ["."]);
    await mkdir(plain);
    await register(app);
    expect(await count()).toBe(0);
    await rollout("imported", app, HOUR);
    await rollout("plain", plain, HOUR);
    await rollout("gone", join(getParent(), "gone"), HOUR);
    expect(await count()).toBe(0);
    await rollout("a", other, HOUR);
    await rollout("b", other, 2 * HOUR);
    expect(await count()).toBe(2);
    await register(app, other);
    expect(await count()).toBe(0);
  });

  it("counts a folder outside git inside a declared root, as the import leaves it out", async () => {
    const app = join(getParent(), "projects", "app");
    await initWorkspace(app, [".", ".."]);
    await mkdir(join(getParent(), "projects", "docs"));
    await register(app);
    await rollout("parent", join(getParent(), "projects"), HOUR);
    expect(await count()).toBe(0);
    await rollout("docs", join(getParent(), "projects", "docs"), HOUR);
    expect(await count()).toBe(1);
    const { groups } = await checkPortfolioCoverage([wsEntry(app)], context());
    expect(groups.map(({ cwd, kind, recentNear }) => [cwd, kind, recentNear])).toEqual([
      [join(getParent(), "projects", "docs"), "below_declared_root", true],
    ]);
  });

  it("counts below a declared repository with a store of its own, not in it: that is imported", async () => {
    const app = join(getParent(), "app");
    const own = join(getParent(), "own");
    await initWorkspace(app, [".", "../own"]);
    await initWorkspace(own, ["."]);
    await mkdir(join(own, "src"));
    await register(app);
    await rollout("own", own, HOUR);
    expect(await count()).toBe(0);
    await rollout("src", join(own, "src"), HOUR);
    expect(await count()).toBe(1);
  });

  it("counts a session started in a workspace view inside a declared root", async () => {
    const app = join(getParent(), "projects", "app");
    const view = join(getParent(), "projects", "view");
    await initWorkspace(app, [".", ".."]);
    await mkdir(view);
    await symlink(app, join(view, "app"));
    await register(app);
    await rollout("view", view, HOUR);
    expect(await count()).toBe(1);
    const { groups } = await checkPortfolioCoverage([wsEntry(app)], context());
    expect(groups.map(({ cwd, recentNear }) => [cwd, recentNear])).toEqual([[view, true]]);
    // Declared itself, the view is imported.
    const declared = createManifest({ workspaceName: "ws", sourceRoots: [".", "..", "../view"] });
    await writeManifest(basouPaths(app), declared, { force: true });
    expect(await count()).toBe(0);
  });

  it("follows no linked date folder, as the import and the report follow none", async () => {
    const app = join(getParent(), "app");
    const other = join(getParent(), "other");
    await initWorkspace(app, ["."]);
    await initWorkspace(other, ["."]);
    await register(app);
    await rollout("a", other, HOUR);
    for (const level of ["2026/05/10", "2026/05", "2026"]) {
      const moved = join(getParent(), "moved");
      await rename(join(sessions, level), moved);
      await symlink(moved, join(sessions, level));
      expect(await count(), level).toBe(0);
      expect((await checkPortfolioCoverage([wsEntry(app)], context())).groups, level).toEqual([]);
      await rm(join(sessions, level));
      await rename(moved, join(sessions, level));
      expect(await count(), level).toBe(1);
    }
  });

  it("counts seven days back to the instant, by the recorded time rather than the date folder", async () => {
    const app = join(getParent(), "app");
    await initWorkspace(app, ["."]);
    const other = join(getParent(), "other");
    await initWorkspace(other, ["."]);
    await register(app);
    await rollout("too-old", other, WEEK + 1);
    await rollout("too-old-filed-later", other, WEEK + 1, 1);
    await rollout("ahead", other, -1);
    expect(await count()).toBe(0);
    await rollout("oldest", other, WEEK);
    expect(await count()).toBe(1);
    // The machine's date can be a day off the UTC one, either way.
    await rollout("oldest-filed-before", other, WEEK, -1);
    await rollout("newest-filed-after", other, 0, 1);
    expect(await count()).toBe(3);
  });

  it("does not count a session that carries no time, or that cannot be read", async () => {
    const app = join(getParent(), "app");
    const other = join(getParent(), "other");
    await initWorkspace(app, ["."]);
    await initWorkspace(other, ["."]);
    await register(app);
    const dir = join(sessions, "2026", "05", "10");
    await mkdir(dir, { recursive: true });
    const meta = JSON.stringify({ type: "session_meta", payload: { id: "x", cwd: other } });
    await writeFile(join(dir, "rollout-timeless.jsonl"), `${meta}\n`);
    await writeFile(join(dir, "rollout-broken.jsonl"), "not json\n");
    const timed = JSON.stringify({
      type: "session_meta",
      timestamp: "2026-05-10T11:00:00.000Z",
      payload: { id: "z", cwd: other },
    });
    await writeFile(join(dir, "rollout-z.jsonl.zst"), fakeZstdCompress(`${timed}\n`));
    expect(await countRecentNearWorkspaces({ ...context(), zstd: null })).toBe(0);
    expect(await countRecentNearWorkspaces({ ...context(), zstd: FAKE_ZSTD })).toBe(1);
  });

  it("cannot tell without a registry it can read", async () => {
    const other = join(getParent(), "other");
    await initWorkspace(other, ["."]);
    await rollout("a", other, HOUR);
    expect(await count()).toBeNull();
    await writeFile(registry, "version: 2\nworkspaces: []\n");
    expect(await count()).toBeNull();
  });

  it("marks those directories in the report, first, and says which are gone", async () => {
    const app = join(getParent(), "app");
    const other = join(getParent(), "other");
    const stale = join(getParent(), "stale");
    const plain = join(getParent(), "plain");
    const gone = join(getParent(), "gone");
    await initWorkspace(app, ["."]);
    for (const dir of [other, stale]) await initWorkspace(dir, ["."]);
    await mkdir(plain);
    await register(app);
    await rollout("o1", other, HOUR);
    await rollout("o2", other, 60 * 24 * HOUR);
    for (const id of ["s1", "s2", "s3"]) await rollout(id, stale, 60 * 24 * HOUR);
    for (const id of ["p1", "p2", "p3", "p4"]) await rollout(id, plain, HOUR);
    for (const id of ["g1", "g2", "g3", "g4", "g5"]) await rollout(id, gone, HOUR);
    // Its parent became a file: gone all the same.
    const under = join(getParent(), "file", "under");
    await writeFile(join(getParent(), "file"), "");
    for (const id of ["u1", "u2", "u3", "u4", "u5", "u6"]) await rollout(id, under, HOUR);
    await claudeTranscript(context().claudeProjectsDir, "c1", stale);

    const result = await checkPortfolioCoverage([wsEntry(app)], context());
    expect(result.groups.map(({ cwd, logs, recentNear, gone }) => [cwd, logs, recentNear, gone]))
      // Only `other` has a recent Codex session near a workspace: `stale` has
      // old ones and a Claude Code one.
      .toEqual([
        [other, 2, true, undefined],
        [under, 6, undefined, true],
        [gone, 5, undefined, true],
        [plain, 4, undefined, undefined],
        [stale, 4, undefined, undefined],
      ]);
    const report = formatCoverageReport(result);
    expect(report.slice(1, 6)).toEqual([
      `*    2  ${other} (codex)`,
      `     6  ${under} (codex) (no longer exists)`,
      `     5  ${gone} (codex) (no longer exists)`,
      `     4  ${plain} (codex)`,
      `     4  ${stale} (claude-code+codex)`,
    ]);
    expect(report.filter((l) => l.startsWith("* A Codex session started there"))).toHaveLength(1);
    expect(await count()).toBe(1);
  });

  it("does not say a relative cwd is gone, which it cannot look for", async () => {
    const app = join(getParent(), "app");
    await initWorkspace(app, ["."]);
    await register(app);
    await rollout("r", "no/such/directory", HOUR);
    const { groups } = await checkPortfolioCoverage([wsEntry(app)], context());
    expect(groups).toEqual([
      { cwd: "no/such/directory", logs: 1, sources: ["codex"], kind: "no_declared_root" },
    ]);
  });

  it("explains no mark when nothing is marked", async () => {
    const app = join(getParent(), "app");
    const plain = join(getParent(), "plain");
    await initWorkspace(app, ["."]);
    await mkdir(plain);
    await register(app);
    await rollout("p", plain, HOUR);
    const report = formatCoverageReport(await checkPortfolioCoverage([wsEntry(app)], context()));
    expect(report.some((l) => l.startsWith("*"))).toBe(false);
  });
});

describe("formatCoverageReport", () => {
  function resultWith(groups: CoverageResult["groups"], over: Partial<CoverageResult> = {}) {
    return {
      logsScanned: 200,
      attributed: 0,
      groups,
      unplaceable: 0,
      unreadable: 0,
      absentTrees: [],
      inertWorkspaces: [],
      ...over,
    } satisfies CoverageResult;
  }

  it("caps the listed cwds and totals the remainder", () => {
    const groups = Array.from({ length: 13 }, (_, i) => ({
      cwd: `/p/${String(i).padStart(2, "0")}`,
      logs: 20 - i,
      sources: ["codex" as const],
      kind: "no_declared_root" as const,
    }));

    const report = formatCoverageReport(resultWith(groups));
    const listed = report.filter((l) => l.includes(" /p/"));

    expect(listed).toHaveLength(10);
    // 13 groups of 20,19,...,8 logs; the 3 beyond the cap hold 10+9+8 = 27.
    expect(report.join("\n")).toContain("+3 more working directories (27 log(s))");
  });

  it("prints no remainder line at exactly the cap", () => {
    const groups = Array.from({ length: 10 }, (_, i) => ({
      cwd: `/p/${i}`,
      logs: 1,
      sources: ["codex" as const],
      kind: "no_declared_root" as const,
    }));

    expect(formatCoverageReport(resultWith(groups)).join("\n")).not.toContain("more working");
  });

  it("tells the reader a path that no longer exists is still declarable", () => {
    // The listed cwds are where the SESSIONS ran. For a moved or renamed
    // project that directory is gone, and without this the remedy reads as
    // advice about a path that no longer exists.
    const report = formatCoverageReport(
      resultWith([
        { cwd: "/gone/old-name", logs: 7, sources: ["codex"], kind: "no_declared_root" },
      ]),
    ).join("\n");

    expect(report).toContain("A directory that no longer exists is still worth declaring");
    expect(report).toContain("OLD path");
    expect(report).toContain("relative to the workspace it now lives in");
    // The operative promise, not just the concession: a truncated
    // "The path does not have to exist." would otherwise still pass.
    expect(report).toContain(
      "does not have to exist for the sessions recorded under it to be captured",
    );
  });

  it("reports the remedy lines only once the coverage is not OK", () => {
    const ok = formatCoverageReport(resultWith([], { attributed: 200 })).join("\n");

    expect(ok).toContain("Capture coverage: OK");
    expect(ok).not.toContain("A directory that no longer exists");
  });

  it("does not add a kind's note when no group is of that kind", () => {
    const report = formatCoverageReport(
      resultWith([{ cwd: "/tmp", logs: 1, sources: ["codex"], kind: "no_declared_root" }]),
    ).join("\n");

    expect(report).not.toContain("Declaring that subdirectory itself");
    expect(report).not.toContain("is never listed by the importer");
  });

  it("withholds OK while a log was unreadable, since its verdict is unknown", () => {
    const report = formatCoverageReport(
      resultWith([], { logsScanned: 3, attributed: 2, unreadable: 1 }),
    ).join("\n");

    expect(report).not.toContain("Capture coverage: OK");
    expect(report).toContain("unreadable, verdict unknown");
  });

  it("reports inert registry entries even when coverage is otherwise OK", () => {
    const report = formatCoverageReport(
      resultWith([], {
        logsScanned: 2,
        attributed: 2,
        inertWorkspaces: [{ path: "/x/ghost", reason: "no_store" }],
      }),
    ).join("\n");

    expect(report).toContain("Capture coverage: OK");
    expect(report).toContain("1 registered entry import cannot run in");
    expect(report).toContain("/x/ghost — no .basou store (never initialized)");
  });
});

describe("formatCoverageReport: a recorded cwd that carries control characters", () => {
  it("prints the cwd and the declared root escaped", () => {
    const ZWSP = String.fromCharCode(0x200b);
    const result: CoverageResult = {
      logsScanned: 2,
      attributed: 0,
      groups: [
        {
          cwd: `/tmp/dir\u001b]0;TITLE\u0007x${ZWSP}`,
          logs: 1,
          sources: ["claude-code"],
          kind: "no_declared_root",
        },
        {
          cwd: "/srv/repo/sub\nForged",
          logs: 1,
          sources: ["codex"],
          kind: "below_declared_root",
          declaredRoot: "/srv/repo\u009b",
        },
      ],
      unplaceable: 0,
      unreadable: 0,
      absentTrees: [],
      inertWorkspaces: [],
    };
    const report = formatCoverageReport(result).join("\n");
    for (const raw of ["\u001b", "\u0007", "\u009b", ZWSP]) expect(report).not.toContain(raw);
    expect(report).toContain("/tmp/dir\\x1b]0;TITLE\\x07x\\u200b (claude-code)");
    expect(report).toContain("/srv/repo/sub\\nForged (codex)");
    expect(report).toContain("inside declared root /srv/repo\\x9b,");
    expect(report.split("\n").some((l) => l.startsWith("Forged"))).toBe(false);
  });
});
