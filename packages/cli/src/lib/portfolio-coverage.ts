import { createReadStream, type Dirent } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  basouPaths,
  displayPath,
  findErrorCode,
  loadPortfolioConfig,
  readManifest,
} from "@basou/core";
import { encodeProjectDir, resolveSourceRoots } from "../commands/import.js";
import {
  CodexRootMatcher,
  inspectRollout,
  nodeZstd,
  onePerRollout,
  type RolloutEncoding,
  type RolloutInspection,
  type RootPlacement,
  rolloutEncoding,
  type ZstdApi,
} from "./codex-rollouts.js";
import type { FolderShapeOptions } from "./folder-shape.js";
import { NearWorkspaceJudge } from "./near-workspace.js";
import { resolveBasouRootForCommand } from "./repo-root.js";
import type { WorkspaceEntry } from "./view-server.js";

/**
 * Which native tool wrote a source log. Mirrors the two importers; a log is
 * attributed by its OWN recorded cwd in both, so coverage is adapter-symmetric.
 */
export type CoverageSource = "claude-code" | "codex";

/**
 * Why the importers would not take a source log. The kinds are separated
 * because their remedies differ, and coverage must not describe one as another:
 *
 * - `below_declared_root`: the cwd sits INSIDE a declared source root without
 *   being it, so the importers' rule drops it. The enclosing declaration does
 *   not cover it; declaring the subdirectory itself as a further
 *   `import.source_roots` entry does.
 * - `dir_not_listed`: Claude Code only. The cwd IS a declared root, but the
 *   transcript sits in a per-project directory that no declared root encodes
 *   to, and the importer only ever lists `encodeProjectDir(root)` directories —
 *   so the file is never read despite its cwd matching.
 * - `no_declared_root`: the cwd is under no declared root of any registered
 *   workspace. Usually a project nobody registered; sometimes a scratch or GUI
 *   working directory with no repo to declare, which stays here by design.
 */
export type UnattributedKind = "below_declared_root" | "dir_not_listed" | "no_declared_root";

/**
 * Source logs sharing one recorded cwd, and one reason, that no registered
 * workspace imports. The two importers place a cwd by their own rules, so the
 * same cwd can be one group for each reason they give (a Codex rollout below a
 * root reached through a symlink, a Claude Code transcript under no root).
 */
export type UnattributedGroup = {
  /**
   * The cwd the source logs recorded, verbatim (never canonicalized). The
   * printed report shows it through the display rule; this value stays raw.
   */
  cwd: string;
  /** How many source logs recorded this cwd. */
  logs: number;
  /** Which adapters produced them, in a stable order. */
  sources: CoverageSource[];
  kind: UnattributedKind;
  /** For `below_declared_root`, the declared root the cwd sits inside. */
  declaredRoot?: string;
  /**
   * Set when a Codex session among these logs started within
   * {@link RECENT_WINDOW_MS} and near a basou workspace
   * ({@link NearWorkspaceJudge}): the sessions {@link countRecentNearWorkspaces}
   * counts for the position. Listed first.
   */
  recentNear?: true;
  /** Set when the cwd names no directory on this machine any more. */
  gone?: true;
};

/** Why a registered portfolio entry contributes no declared roots at all. */
export type InertReason = "not_a_git_repo" | "no_store" | "unreadable_store";

/**
 * A registered workspace that cannot import anything, so it claims no roots.
 * Registration alone never causes capture: `basou import` resolves its root (the
 * git toplevel, or the repo a workspace view or a portfolio member resolves to)
 * and asserts an initialized `.basou/` there before it reads a single log.
 * Counting such an entry's own path as a declared root would let registering a
 * directory move the coverage number without capturing one extra log.
 */
export type InertWorkspace = {
  path: string;
  reason: InertReason;
};

export type CoverageResult = {
  /** Source logs seen across both adapter trees. */
  logsScanned: number;
  /** Logs both guards would take: their cwd is a declared root AND import lists the file. */
  attributed: number;
  /** Logs import would not take, grouped by recorded cwd. */
  groups: UnattributedGroup[];
  /**
   * Logs import would not take AND coverage cannot place: no usable cwd to name
   * (a Claude transcript that records none, or a rollout whose first record is
   * not a usable `session_meta`). Uncaptured like the groups, just ungroupable.
   */
  unplaceable: number;
  /**
   * Logs that could not be read (permissions, vanished mid-scan, or a
   * compressed rollout this Node.js has no zstd for): verdict unknown.
   */
  unreadable: number;
  /** Adapter trees that were absent — nothing was scanned for them. */
  absentTrees: string[];
  /** Registered entries that import cannot run in, so they declare nothing. */
  inertWorkspaces: InertWorkspace[];
};

/** Injectable seams so tests need no real `~/.claude` / `~/.codex`. */
export type CoverageContext = {
  /** Override the `~/.claude/projects` root (must match the importer's). */
  claudeProjectsDir?: string;
  /** Override the `~/.codex/sessions` root (must match the importer's). */
  codexSessionsDir?: string;
  /**
   * The registry a storeless entry (a portfolio member) is resolved against, as
   * `basou import` resolves it (defaults to `~/.basou/portfolio.yaml`).
   */
  portfolioConfigPath?: string;
  /**
   * The zstd functions a compressed rollout is read with (must match the
   * importer's); `null` reads none. Defaults to the running Node.js's.
   */
  zstd?: ZstdApi | null;
  /** The instant "recent" is counted back from. Defaults to the current time. */
  now?: Date;
  /** Defaults to `os.homedir()`; see {@link FolderShapeOptions}. */
  homeDir?: string;
  /** Defaults to `os.tmpdir()`; see {@link FolderShapeOptions}. */
  tempDir?: string;
};

/** How far back a Codex session counts as recent: seven days. */
const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether a session that started at `startedAtMs` started in the seven days before `now`. */
function isRecent(startedAtMs: number | undefined, now: Date): boolean {
  if (startedAtMs === undefined) return false;
  const age = now.getTime() - startedAtMs;
  return age >= 0 && age <= RECENT_WINDOW_MS;
}

function shapeOptions(ctx: CoverageContext): FolderShapeOptions {
  return {
    ...(ctx.portfolioConfigPath !== undefined
      ? { portfolioConfigPath: ctx.portfolioConfigPath }
      : {}),
    ...(ctx.homeDir !== undefined ? { homeDir: ctx.homeDir } : {}),
    ...(ctx.tempDir !== undefined ? { tempDir: ctx.tempDir } : {}),
  };
}

/**
 * Logs no registered workspace would import. Includes {@link
 * CoverageResult.unplaceable}: both importers drop a log with no usable cwd, so
 * leaving it out would report those logs as captured.
 */
export function uncapturedTotal(result: CoverageResult): number {
  return result.groups.reduce((sum, g) => sum + g.logs, 0) + result.unplaceable;
}

/**
 * Report which native session logs on this machine are imported by NO
 * registered workspace — the blind spot behind the import guards.
 *
 * Both importers attribute a source log by its own recorded cwd and require
 * that cwd to BE a declared source root -- equal to it, or for a Codex rollout
 * also the same folder under another spelling ({@link CodexRootMatcher}); a
 * log that matches nothing is dropped. Dropping is usually correct (a log belonging to a sibling workspace
 * must not be imported here), and that is exactly why the drop cannot be
 * reported from inside one workspace's import: "this log belongs to no
 * workspace at all" is only answerable across the whole registry. So it is
 * answered here, once, against every registered workspace's roots.
 *
 * Every attribution decision runs through the importers' OWN guards, shared
 * rather than re-derived: {@link resolveSourceRoots} for the roots, {@link
 * inspectRollout} for a rollout's cwd and {@link CodexRootMatcher} for where
 * it stands, {@link encodeProjectDir} for which
 * transcript directories the Claude importer will even list. Coverage claims
 * "import would not take this log", and that claim is only checkable while both
 * sides apply the same rules.
 *
 * Read-only and non-gating: it opens source logs to read their cwd and writes
 * nothing. Unlike the safety preflight it never blocks a portfolio start —
 * uncaptured provenance is a coverage gap, not a write risk.
 */
export async function checkPortfolioCoverage(
  workspaces: ReadonlyArray<WorkspaceEntry>,
  ctx: CoverageContext = {},
): Promise<CoverageResult> {
  const { roots, inertWorkspaces } = await collectDeclaredRoots(
    workspaces,
    ctx.portfolioConfigPath,
  );
  // The per-project directories the Claude importer would list, for any
  // declared root. A transcript outside all of them is never read.
  const listedDirs = new Set([...roots].map((root) => encodeProjectDir(root)));
  const claudeProjectsDir = ctx.claudeProjectsDir ?? join(homedir(), ".claude", "projects");
  const codexSessionsDir = ctx.codexSessionsDir ?? join(homedir(), ".codex", "sessions");

  const tally = new Tally();
  const absentTrees: string[] = [];

  const claudeFiles = await listClaudeTranscripts(claudeProjectsDir);
  if (claudeFiles === undefined) absentTrees.push(claudeProjectsDir);
  else {
    for (const file of claudeFiles) {
      const cwd = await claudeTranscriptCwd(file);
      const listed = listedDirs.has(basename(dirname(file)));
      tally.add(cwd, "claude-code", listed, (c) => exactPlacement(c, roots));
    }
  }

  const codexFiles = await listCodexRollouts(codexSessionsDir);
  if (codexFiles === undefined) absentTrees.push(codexSessionsDir);
  else {
    // The Codex importer walks the whole sessions tree, so every rollout is
    // listed; its guards are the `session_meta` shape, applied by the reader,
    // and the importer's rule for placing a cwd against the roots.
    const zstd = ctx.zstd !== undefined ? ctx.zstd : nodeZstd();
    const codexRoots = new CodexRootMatcher(roots);
    const now = ctx.now ?? new Date();
    for (const { file, encoding } of codexFiles) {
      const meta = await inspectRollout(file, encoding, zstd);
      const cwd = codexRolloutCwd(meta);
      const placement =
        typeof cwd === "string" ? await codexRoots.place(cwd) : { kind: "outside" as const };
      const recent = meta.status === "ok" && isRecent(meta.startedAtMs, now);
      tally.add(cwd, "codex", true, () => placement, recent);
    }
  }

  return tally.finish(absentTrees, inertWorkspaces, new NearWorkspaceJudge(shapeOptions(ctx)));
}

/**
 * How many Codex sessions started in the last seven days near a basou workspace
 * match no registered workspace's source roots, for the line `basou orient` and
 * the session-start hook show. The same rules as {@link checkPortfolioCoverage}
 * and the rows it marks, over the date folders the window can reach rather than
 * the whole tree: a rollout filed more than a day off the time it records is
 * marked there and not counted here. The two numbers are not promised to agree
 * in any case: the report's rows are directories, and count older sessions and
 * Claude Code's with them.
 *
 * `null` when it cannot be told: there is no registry, or it cannot be read.
 * Then no workspace is known to be registered, and the report the line points
 * at does not run either. A rollout that cannot be read, or that carries no
 * time, is not counted. Reads only; prints nothing.
 */
export async function countRecentNearWorkspaces(ctx: CoverageContext = {}): Promise<number | null> {
  let workspaces: { repoRoot: string }[];
  try {
    const registered = await loadPortfolioConfig(ctx.portfolioConfigPath);
    workspaces = registered.map(({ path }) => ({ repoRoot: resolve(path) }));
  } catch {
    return null;
  }
  const now = ctx.now ?? new Date();
  const zstd = ctx.zstd !== undefined ? ctx.zstd : nodeZstd();
  const sessionsDir = ctx.codexSessionsDir ?? join(homedir(), ".codex", "sessions");
  const cwds: string[] = [];
  for (const { file, encoding } of await listRecentCodexRollouts(sessionsDir, now)) {
    const meta = await inspectRollout(file, encoding, zstd);
    if (meta.status === "ok" && isRecent(meta.startedAtMs, now)) cwds.push(meta.cwd);
  }
  if (cwds.length === 0) return 0;

  const { roots } = await collectDeclaredRoots(workspaces, ctx.portfolioConfigPath);
  const matcher = new CodexRootMatcher(roots);
  const judge = new NearWorkspaceJudge(shapeOptions(ctx));
  let count = 0;
  for (const cwd of cwds) {
    const placement = await matcher.place(cwd);
    if (placement.kind === "root") continue;
    if (await judge.isNear(cwd, placement.kind === "below")) count += 1;
  }
  return count;
}

/**
 * Every path some registered workspace would import from, derived the way
 * `basou import` derives it: resolve the entry as the CLI resolves a command's
 * root ({@link resolveBasouRootForCommand}: the git toplevel, or the repo a
 * workspace view or a portfolio member resolves to), require a readable
 * `.basou/` there, then apply {@link resolveSourceRoots} to that manifest
 * against that root.
 *
 * The resolved root matters. `basou import` starts from it, so a portfolio entry
 * registered by a symlinked (or otherwise non-toplevel) spelling imports under
 * the toplevel spelling, and a registered view or member imports into the
 * workspace it resolves to. Deriving roots from the
 * registered spelling instead would invert coverage for that whole workspace:
 * the symlinked spelling silently matched, the real one reported as missed.
 *
 * An entry import cannot run in claims NO roots and is reported as inert
 * instead, because registration by itself captures nothing.
 */
async function collectDeclaredRoots(
  workspaces: ReadonlyArray<Pick<WorkspaceEntry, "repoRoot">>,
  portfolioConfigPath: string | undefined,
): Promise<{ roots: Set<string>; inertWorkspaces: InertWorkspace[] }> {
  const roots = new Set<string>();
  const inertWorkspaces: InertWorkspace[] = [];
  for (const ws of workspaces) {
    let importRoot: string;
    try {
      importRoot = await resolveBasouRootForCommand(ws.repoRoot, "import", {
        quiet: true,
        ...(portfolioConfigPath !== undefined ? { portfolioConfigPath } : {}),
      });
    } catch {
      inertWorkspaces.push({ path: ws.repoRoot, reason: "not_a_git_repo" });
      continue;
    }
    let resolved: string[];
    try {
      const manifest = await readManifest(basouPaths(importRoot));
      resolved = resolveSourceRoots({
        projectFlags: [],
        manifest,
        repoRoot: importRoot,
        cwd: importRoot,
      });
    } catch (error: unknown) {
      const absent = error instanceof Error && error.message === "YAML file not found";
      inertWorkspaces.push({
        path: ws.repoRoot,
        reason: absent ? "no_store" : "unreadable_store",
      });
      continue;
    }
    for (const root of resolved) roots.add(root);
  }
  return { roots, inertWorkspaces };
}

/** Accumulates one scan; `finish` orders the groups for reporting. */
class Tally {
  /** Keyed by cwd, kind and enclosing root together: one group per reason. */
  private readonly groups = new Map<
    string,
    {
      cwd: string;
      kind: UnattributedKind;
      declaredRoot: string | undefined;
      logs: number;
      sources: Set<CoverageSource>;
      /** Whether a Codex session among them started in the last seven days. */
      recent: boolean;
    }
  >();
  private attributed = 0;
  private scanned = 0;
  private unplaceable = 0;
  private unreadable = 0;

  /**
   * Record one source log by its cwd: `null` when the file could not be read,
   * `undefined` when it was but carries no cwd the importer could use.
   * `listedByImport` is whether the importer would even read this file (the
   * Claude directory guard); a cwd match on a file import never lists is not
   * capture. `place` is that importer's rule for where a cwd stands against
   * the roots. `recent` is whether it is a Codex session of the last seven
   * days.
   */
  add(
    cwd: string | undefined | null,
    source: CoverageSource,
    listedByImport: boolean,
    place: (cwd: string) => RootPlacement,
    recent = false,
  ): void {
    this.scanned++;
    if (cwd === null) {
      this.unreadable++;
      return;
    }
    if (cwd === undefined) {
      this.unplaceable++;
      return;
    }
    const placement = place(cwd);
    const declared = placement.kind === "root";
    if (declared && listedByImport) {
      this.attributed++;
      return;
    }
    const kind: UnattributedKind = declared
      ? "dir_not_listed"
      : placement.kind === "below"
        ? "below_declared_root"
        : "no_declared_root";
    const declaredRoot = placement.kind === "below" ? placement.root : undefined;
    const key = JSON.stringify([cwd, kind, declaredRoot ?? null]);
    const group = this.groups.get(key);
    if (group === undefined) {
      const sources = new Set([source]);
      this.groups.set(key, { cwd, kind, declaredRoot, logs: 1, sources, recent });
    } else {
      group.logs++;
      group.sources.add(source);
      group.recent ||= recent;
    }
  }

  async finish(
    absentTrees: string[],
    inertWorkspaces: InertWorkspace[],
    judge: NearWorkspaceJudge,
  ): Promise<CoverageResult> {
    const groups: UnattributedGroup[] = [];
    for (const { cwd, kind, declaredRoot, logs, sources, recent } of this.groups.values()) {
      const recentNear = recent && (await judge.isNear(cwd, kind === "below_declared_root"));
      groups.push({
        cwd,
        logs,
        sources: [...sources].sort(),
        kind,
        ...(declaredRoot !== undefined ? { declaredRoot } : {}),
        ...(recentNear ? { recentNear } : {}),
        ...((await isGone(cwd)) ? { gone: true as const } : {}),
      });
    }
    // The marked groups come first, then the two kinds that name a declared
    // root (a declaration is in place and provenance is still dropped), then by
    // size, then by cwd and enclosing root so the report is deterministic.
    const rank = (k: UnattributedKind): number =>
      k === "dir_not_listed" ? 0 : k === "below_declared_root" ? 1 : 2;
    groups.sort((a, b) => {
      if (a.recentNear !== b.recentNear) return a.recentNear === true ? -1 : 1;
      if (a.kind !== b.kind) return rank(a.kind) - rank(b.kind);
      if (a.logs !== b.logs) return b.logs - a.logs;
      if (a.cwd !== b.cwd) return a.cwd < b.cwd ? -1 : 1;
      const ra = a.declaredRoot ?? "";
      const rb = b.declaredRoot ?? "";
      return ra < rb ? -1 : ra > rb ? 1 : 0;
    });
    return {
      logsScanned: this.scanned,
      attributed: this.attributed,
      groups,
      unplaceable: this.unplaceable,
      unreadable: this.unreadable,
      absentTrees,
      inertWorkspaces,
    };
  }
}

/**
 * Where `cwd` stands by the Claude Code import's rule: a root when it equals
 * one, inside the root it sits strictly within otherwise. Compared as path
 * strings with an explicit separator so `/a/bc` is never read as being inside
 * `/a/b`. Purely lexical, matching the guard it reports on.
 */
function exactPlacement(cwd: string, roots: Set<string>): RootPlacement {
  if (roots.has(cwd)) return { kind: "root" };
  for (const root of roots) {
    if (cwd.startsWith(root.endsWith("/") ? root : `${root}/`)) return { kind: "below", root };
  }
  return { kind: "outside" };
}

/**
 * Whether a recorded cwd names nothing on this machine any more. Only an
 * absolute path is asked about (a relative one names nothing without the
 * directory it was relative to), and only a plain "not there" counts: a path
 * this process may not look at may well exist.
 */
async function isGone(cwd: string): Promise<boolean> {
  if (!isAbsolute(cwd)) return false;
  try {
    await stat(cwd);
    return false;
  } catch (error: unknown) {
    return findErrorCode(error, "ENOENT") || findErrorCode(error, "ENOTDIR");
  }
}

/** Whether `entry` is a directory, following a symlink the importer would follow. */
async function isDirEntry(parent: string, entry: Dirent): Promise<boolean> {
  if (entry.isDirectory()) return true;
  // The importer reaches a per-project directory with a plain `readdir(path)`,
  // which follows symlinks. Judging by `isDirectory()` alone would drop a
  // symlinked project directory from the scan entirely — its transcripts would
  // land in no counter at all and the reported denominator would be wrong.
  if (!entry.isSymbolicLink()) return false;
  try {
    return (await stat(join(parent, entry.name))).isDirectory();
  } catch {
    return false; // dangling or unreadable link: nothing to scan
  }
}

/**
 * The Claude transcripts the importer would consider LISTING: the top-level
 * `*.jsonl` of every per-project directory. Deliberately NOT recursive — the
 * importer's own listing is a flat `readdir`, so nested subagent transcripts
 * are not imported and must not be counted as uncaptured. Whether a given
 * directory is actually listed is decided by the caller via
 * {@link encodeProjectDir}. Returns undefined when the tree itself is absent.
 */
async function listClaudeTranscripts(projectsRoot: string): Promise<string[] | undefined> {
  let entries: Dirent[];
  try {
    entries = await readdir(projectsRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (!(await isDirEntry(projectsRoot, entry))) continue;
    const full = join(projectsRoot, entry.name);
    let names: string[];
    try {
      names = await readdir(full);
    } catch {
      continue; // a project dir vanished or is unreadable; the rest still scan
    }
    for (const name of names) {
      if (name.endsWith(".jsonl")) files.push(join(full, name));
    }
  }
  return files.sort();
}

/**
 * Every rollout under the Codex sessions tree (date-nested), plain or
 * compressed, one file per rollout as the importer lists them; or undefined
 * when the tree is absent.
 */
async function listCodexRollouts(sessionsRoot: string): Promise<ListedRollout[] | undefined> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // a subdir vanished or is unreadable mid-walk; the rest still scan
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && rolloutEncoding(entry.name) !== undefined) {
        found.push(full);
      }
    }
  };
  try {
    await readdir(sessionsRoot); // an absent root means "no tree", not "an empty tree"
  } catch {
    return undefined;
  }
  await walk(sessionsRoot);
  return listed(found);
}

type ListedRollout = { file: string; encoding: RolloutEncoding };

/** One entry per rollout, in a stable order. */
function listed(files: string[]): ListedRollout[] {
  return onePerRollout(files.sort()).map((file) => ({
    file,
    encoding: rolloutEncoding(basename(file)) as RolloutEncoding,
  }));
}

/**
 * The rollouts that can have started in the seven days before `now`. Codex
 * files a rollout under the date it started (`YYYY/MM/DD`) on the machine's
 * clock, whose date is within a day of the UTC one, so a day is added on each
 * side of the window; the caller still judges each by the time it records. A
 * linked date folder is not followed, as the importer does not follow one.
 */
async function listRecentCodexRollouts(sessionsRoot: string, now: Date): Promise<ListedRollout[]> {
  const day = 24 * 60 * 60 * 1000;
  const found: string[] = [];
  const last = now.getTime() + day;
  for (let at = now.getTime() - RECENT_WINDOW_MS - day; at <= last; at += day) {
    let dir = sessionsRoot;
    let entries: Dirent[];
    try {
      for (const part of new Date(at).toISOString().slice(0, 10).split("-")) {
        dir = join(dir, part);
        if (!(await lstat(dir)).isDirectory()) throw new Error("Not a directory");
      }
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // no session that day, linked, or unreadable
    }
    for (const entry of entries) {
      if (entry.isFile() && rolloutEncoding(entry.name) !== undefined) {
        found.push(join(dir, entry.name));
      }
    }
  }
  return listed(found);
}

/**
 * A Claude transcript's cwd: the first record that carries one, which is
 * exactly `firstTranscriptCwd`'s rule in the importer. Streamed and stopped at
 * that record, so a scan costs a few kilobytes of a log that may run to
 * hundreds of megabytes. No byte cap is imposed, because a cap would make
 * coverage claim "no cwd" for a log the importer reads fine.
 *
 * Returns the cwd, `undefined` when the transcript carries none (the importer
 * drops it too), or `null` when the file could not be read.
 */
async function claudeTranscriptCwd(file: string): Promise<string | undefined | null> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
  try {
    for await (const line of lines) {
      if (line.length === 0) continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue; // a malformed line is skipped, as in the importer
      }
      if (typeof record !== "object" || record === null || Array.isArray(record)) continue;
      const cwd = (record as Record<string, unknown>).cwd;
      if (typeof cwd === "string" && cwd.length > 0) return cwd;
    }
    return undefined;
  } catch {
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
}

/**
 * A Codex rollout's cwd, as the importer's own {@link inspectRollout} reads it,
 * so the guard is identical: the FIRST non-empty record must be a `session_meta`
 * carrying a non-empty `id` and `cwd`. Anything else is a rollout the Codex
 * import never treats as a candidate, and is reported as unplaceable rather
 * than attributed to whatever cwd happens to appear later in the file. A
 * rollout that could not be read (a compressed one included, when this
 * Node.js has no zstd) is `null`: the import cannot place it either.
 */
function codexRolloutCwd(meta: RolloutInspection): string | undefined | null {
  if (meta.status === "unreadable") return null;
  return meta.status === "ok" ? meta.cwd : undefined;
}

/** How many unattributed cwds to name before collapsing the rest into a count. */
const GROUP_LIST_CAP = 10;

/**
 * The trailing clause on a group's line. Only the two kinds that involve a
 * declaration say anything: `no_declared_root` is the plain case and the closing
 * remedy line already covers it.
 */
function groupNote(group: UnattributedGroup): string {
  return `${group.gone === true ? " (no longer exists)" : ""}${kindNote(group)}`;
}

function kindNote(group: UnattributedGroup): string {
  if (group.kind === "below_declared_root") {
    return ` — inside declared root ${displayPath(group.declaredRoot ?? "")}, and the recorded cwd must BE a source root`;
  }
  if (group.kind === "dir_not_listed") {
    return " — this cwd IS a declared root, but the transcript's per-project directory is not one import lists";
  }
  return "";
}

/**
 * Human-readable coverage lines for `basou view --portfolio --check`. Never
 * phrased as a failure: an unattributed scratch or GUI directory is a normal
 * outcome, and the number is only actionable once the owner reads the paths.
 */
export function formatCoverageReport(result: CoverageResult): string[] {
  const lines: string[] = [];
  if (result.logsScanned === 0) {
    const where =
      result.absentTrees.length > 0
        ? ` (no source logs found: ${result.absentTrees.join(", ")})`
        : "";
    lines.push(
      `Capture coverage: nothing to check — no native session logs on this machine${where}.`,
    );
    return [...lines, ...inertLines(result)];
  }

  const total = uncapturedTotal(result);
  const caveats: string[] = [];
  if (result.unreadable > 0) caveats.push(`${result.unreadable} unreadable, verdict unknown`);
  if (result.absentTrees.length > 0) caveats.push(`not scanned: ${result.absentTrees.join(", ")}`);
  const caveat = caveats.length > 0 ? ` (${caveats.join("; ")})` : "";

  // "OK" only when every log scanned is one import would take. Saying it while
  // some log was unreadable, or carried no usable cwd, would report a log as
  // captured on the strength of not having been placed.
  if (total === 0 && result.unreadable === 0) {
    lines.push(
      `Capture coverage: OK. ${result.logsScanned} source log(s) scanned, all imported by a registered workspace${caveat}.`,
    );
    return [...lines, ...inertLines(result)];
  }

  const pct = Math.round((total / result.logsScanned) * 100);
  lines.push(
    `Capture coverage: ${total} of ${result.logsScanned} source log(s) (${pct}%) are imported by no registered workspace${caveat}:`,
  );
  for (const g of result.groups.slice(0, GROUP_LIST_CAP)) {
    const via = g.sources.join("+");
    // The cwd is kept as recorded (it is what import compares); only the line
    // printed here passes through the display rule, so an escape sequence in a
    // recorded directory cannot act on the terminal.
    const mark = g.recentNear === true ? "*" : " ";
    lines.push(
      `${mark} ${String(g.logs).padStart(4)}  ${displayPath(g.cwd)} (${via})${groupNote(g)}`,
    );
  }
  const rest = result.groups.length - GROUP_LIST_CAP;
  if (rest > 0) {
    const restLogs = result.groups.slice(GROUP_LIST_CAP).reduce((sum, g) => sum + g.logs, 0);
    lines.push(
      `  … +${rest} more working director${rest === 1 ? "y" : "ies"} (${restLogs} log(s))`,
    );
  }
  if (result.unplaceable > 0) {
    lines.push(
      `  ${String(result.unplaceable).padStart(4)}  (no directory to name: the log records no cwd import can use, so import drops it)`,
    );
  }
  if (result.groups.some((g) => g.recentNear === true)) {
    lines.push(
      "* A Codex session started there in the last 7 days, near a basou workspace: these are the ones `basou orient` counts, and the likeliest to be missing by mistake. A row counts every log of its directory, older ones and Claude Code's included.",
    );
  }
  if (result.groups.some((g) => g.kind === "below_declared_root")) {
    lines.push(
      "A cwd inside a declared root is dropped: a session is imported only when its cwd is a source root itself, and the enclosing declaration does not cover it. Declaring that subdirectory itself as a further import.source_roots entry captures it.",
    );
  }
  if (result.groups.some((g) => g.kind === "dir_not_listed")) {
    lines.push(
      "A transcript whose cwd IS declared but whose per-project directory no declared root encodes to is never listed by the importer. Check that the workspace is registered by the same path spelling the sessions ran in.",
    );
  }
  lines.push(
    "Register the project in a workspace's import.source_roots to start capturing it (registering a path in ~/.basou/portfolio.yaml alone imports nothing — it only adds the workspace to this view). A scratch directory, a temp path, or a GUI tool's own working directory has no repo to declare and is expected to stay here.",
  );
  // The paths above are the ones the SESSIONS ran in, which for a moved or
  // renamed project no longer exist. Without this line the remedy reads as
  // advice about a directory that is gone, and the reader concludes there is
  // nothing to do — the misreading this line exists to prevent.
  lines.push(
    "A directory that no longer exists is still worth declaring: when a project moved or was renamed, add its OLD path — written relative to the workspace it now lives in — to that workspace's import.source_roots. The path does not have to exist for the sessions recorded under it to be captured on the next refresh.",
  );
  return [...lines, ...inertLines(result)];
}

/**
 * Registered entries import cannot run in. Reported separately from the log
 * counts because they are a registry fact, not a log: they explain why a path
 * the owner believes is registered captures nothing.
 */
function inertLines(result: CoverageResult): string[] {
  if (result.inertWorkspaces.length === 0) return [];
  const detail: Record<InertReason, string> = {
    not_a_git_repo: "not a git repository",
    no_store: "no .basou store (never initialized)",
    unreadable_store: "the .basou manifest is unreadable",
  };
  const n = result.inertWorkspaces.length;
  const lines = [
    `Capture coverage: ${n} registered entr${n === 1 ? "y" : "ies"} import cannot run in, so ${n === 1 ? "it declares" : "they declare"} no source roots:`,
  ];
  for (const ws of result.inertWorkspaces) {
    lines.push(`  ${displayPath(ws.path)} — ${detail[ws.reason]}`);
  }
  return lines;
}
