import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  basouPaths,
  createManifest,
  ensureBasouDirectory,
  readManifest,
  writeManifest,
} from "@basou/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { doRunInit, registerInitCommand, runInit } from "./init.js";

const execFileAsync = promisify(execFile);

let tmpRepo: string | undefined;

// Force git invocations to ignore the developer's global/system config so
// `git config --local --get remote.origin.url` reflects only what the test
// sets up. `os.devNull` resolves to `/dev/null` on POSIX and `\\.\\nul` on
// Windows, keeping this fixture cross-platform without hard-coded paths.
const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_SYSTEM: devNull,
};

beforeEach(async () => {
  tmpRepo = await mkdtemp(join(tmpdir(), "basou-init-test-"));
  await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], { cwd: tmpRepo, env: ENV });
  // Required for `git commit`-y operations later; harmless here.
  await execFileAsync("git", ["config", "user.email", "test@example.com"], {
    cwd: tmpRepo,
    env: ENV,
  });
  await execFileAsync("git", ["config", "user.name", "test"], {
    cwd: tmpRepo,
    env: ENV,
  });
});

afterEach(async () => {
  if (tmpRepo !== undefined) {
    await rm(tmpRepo, { recursive: true, force: true });
    tmpRepo = undefined;
  }
  process.exitCode = 0;
  vi.restoreAllMocks();
});

/**
 * stderr without the one line that carries the workspace's path on purpose:
 * the command that registers it, printed to be pasted.
 */
function pathlessLines(calls: unknown[][]): string {
  return calls
    .map((c) => String(c[0]))
    .filter((line) => !line.startsWith("Not registered in ~/.basou/portfolio.yaml:"))
    .join("\n");
}

function getTmpRepo(): string {
  if (tmpRepo === undefined) throw new Error("tmpRepo not initialized");
  return tmpRepo;
}

describe("doRunInit: the unregistered line", () => {
  async function initWith(registry: string | null): Promise<{ out: string[]; err: string[] }> {
    const repo = await realpath(getTmpRepo());
    const portfolioConfigPath = join(repo, "registry.yaml");
    if (registry !== null) await writeFile(portfolioConfigPath, registry.replace("REPO", repo));
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void out.push(m));
    vi.spyOn(console, "error").mockImplementation((m: string) => void err.push(m));
    await doRunInit({}, { cwd: repo, portfolioConfigPath });
    return { out, err };
  }

  it("says on stderr, with the absolute path to paste, that the workspace is not registered", async () => {
    const repo = await realpath(getTmpRepo());
    for (const registry of [null, "workspaces:\n  - path: /somewhere/else\n"]) {
      await rm(join(repo, ".basou"), { recursive: true, force: true });
      const { out, err } = await initWith(registry);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(/^Initialized Basou workspace: ws_[0-9A-Z]{26}$/);
      expect(err).toEqual([
        `Not registered in ~/.basou/portfolio.yaml: basou does not hand this workspace's position to sessions until the operator registers it with: basou portfolio add '${repo}'`,
      ]);
      vi.restoreAllMocks();
    }
  });

  it("says nothing when the registry already lists it", async () => {
    expect((await initWith("workspaces:\n  - path: REPO\n")).err).toEqual([]);
  });

  it("says nothing where `basou portfolio add` would refuse: a declared member, a linked worktree", async () => {
    const repo = await realpath(getTmpRepo());
    const planning = join(repo, "planning");
    await execFileAsync("git", ["init", "-q", planning], { env: ENV });
    await writeManifest(
      await ensureBasouDirectory(planning),
      createManifest({
        workspaceName: "planning",
        workspaceId: "ws_01HXABCDEF1234567890ABCDEF",
        now: new Date("2026-05-09T03:00:00.000Z"),
        sourceRoots: [".", ".."],
      }),
    );
    expect((await initWith(`workspaces:\n  - path: ${planning}\n`)).err).toEqual([]);
    vi.restoreAllMocks();

    await execFileAsync("git", ["commit", "-q", "--allow-empty", "-m", "x"], {
      cwd: repo,
      env: ENV,
    });
    const tree = join(repo, "tree");
    await execFileAsync("git", ["worktree", "add", "-q", tree], { cwd: repo, env: ENV });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await doRunInit({}, { cwd: tree, portfolioConfigPath: join(repo, "absent.yaml") });
    expect(err).not.toHaveBeenCalled();
  });

  it("quotes the path as one shell word", async () => {
    const repo = join(await realpath(getTmpRepo()), "it's a repo");
    await execFileAsync("git", ["init", "-q", repo], { env: ENV });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await doRunInit({}, { cwd: repo, portfolioConfigPath: join(repo, "absent.yaml") });
    const command = String(err.mock.calls[0]?.[0]).split("basou portfolio add ")[1];
    const { stdout } = await execFileAsync("sh", ["-c", `printf %s ${command}`]);
    expect(stdout).toBe(repo);
  });

  it("says the registry could not be read, and still succeeds", async () => {
    const { out, err } = await initWith("version: 2\nworkspaces: []\n");
    expect(out).toHaveLength(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toContain("~/.basou/portfolio.yaml could not be read");
  });
});

describe("doRunInit (pure runner)", () => {
  it("creates .basou/ directory layout in a fresh git repo", async () => {
    const repo = getTmpRepo();
    await doRunInit({}, { cwd: repo });
    const paths = basouPaths(repo);
    for (const target of [
      paths.sessions,
      paths.tasks,
      paths.approvals.pending,
      paths.approvals.resolved,
      paths.logs,
      paths.raw,
      paths.tmp,
    ]) {
      const info = await stat(target);
      expect(info.isDirectory()).toBe(true);
    }
  });

  it("writes manifest.yaml with workspace.name = repo basename by default", async () => {
    const repo = getTmpRepo();
    await doRunInit({}, { cwd: repo });
    const manifest = await readManifest(basouPaths(repo));
    expect(manifest.workspace.name.length).toBeGreaterThan(0);
    expect(repo.endsWith(manifest.workspace.name)).toBe(true);
  });

  it("uses --name to override workspace.name", async () => {
    const repo = getTmpRepo();
    await doRunInit({ name: "custom-name" }, { cwd: repo });
    const manifest = await readManifest(basouPaths(repo));
    expect(manifest.workspace.name).toBe("custom-name");
  });

  it("populates project.name and project.description from CLI options", async () => {
    const repo = getTmpRepo();
    await doRunInit(
      { projectName: "Project X", projectDescription: "A test project" },
      { cwd: repo },
    );
    const manifest = await readManifest(basouPaths(repo));
    expect(manifest.project.name).toBe("Project X");
    expect(manifest.project.description).toBe("A test project");
  });

  it("never writes project.repository_url, even with a git remote set", async () => {
    // The field was removed: the remote is an observed git fact derived live
    // where needed, not stored in the manifest.
    const repo = getTmpRepo();
    await execFileAsync("git", ["remote", "add", "origin", "https://example.com/foo.git"], {
      cwd: repo,
      env: ENV,
    });
    await doRunInit({}, { cwd: repo });
    const manifest = await readManifest(basouPaths(repo));
    expect("repository_url" in manifest.project).toBe(false);
  });

  it("refuses --repo-url as an unknown option and initializes nothing", async () => {
    // The flag was a deprecated no-op through 0.x and was removed at 1.0. It
    // must be refused while the arguments are parsed, before the action runs,
    // so a script that still passes it does not get a workspace it did not
    // ask for in that form.
    const repo = getTmpRepo();
    const program = new Command();
    registerInitCommand(program);
    let stderrBuf = "";
    // commander 14 does not propagate these overrides to subcommands, and the
    // unknown-option error is raised on `init`, so apply them across the tree.
    const applyOverrides = (cmd: Command): void => {
      cmd.exitOverride();
      cmd.configureOutput({
        writeErr: (msg) => {
          stderrBuf += msg;
        },
        writeOut: () => undefined,
      });
      for (const sub of cmd.commands) applyOverrides(sub);
    };
    applyOverrides(program);
    const before = (await readdir(repo)).sort();
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(repo);
    let captured: unknown;
    try {
      await program.parseAsync([
        "node",
        "basou",
        "init",
        "--repo-url",
        "https://example.com/ignored.git",
      ]);
    } catch (error: unknown) {
      captured = error;
    } finally {
      cwdSpy.mockRestore();
    }
    expect(captured).toMatchObject({ code: "commander.unknownOption", exitCode: 1 });
    expect(stderrBuf).toContain("unknown option '--repo-url'");
    // Nothing is created beside `.git`: no `.basou/`, and no `.gitignore`
    // either, which `basou init` would otherwise write.
    expect(before).toEqual([".git"]);
    expect((await readdir(repo)).sort()).toEqual(before);
  });

  it("does not list --repo-url among the options of init", () => {
    const program = new Command();
    registerInitCommand(program);
    const init = program.commands.find((cmd) => cmd.name() === "init");
    expect(init).toBeDefined();
    expect(init?.options.map((option) => option.long)).not.toContain("--repo-url");
  });

  it("refuses to re-initialize without --force", async () => {
    const repo = getTmpRepo();
    await doRunInit({}, { cwd: repo });
    await expect(doRunInit({}, { cwd: repo })).rejects.toThrow(/Already initialized/);
  });

  // POSIX only: creating a symlink needs privileges on Windows.
  it.skipIf(process.platform === "win32")(
    "refuses to re-initialize over a .basou/approvals that is a symlink, with or without --force",
    async () => {
      const repo = getTmpRepo();
      await doRunInit({}, { cwd: repo });
      const paths = basouPaths(repo);
      const approvals = join(paths.root, "approvals");
      const outside = join(repo, "outside-approvals");
      await mkdir(outside);
      await rename(approvals, join(repo, "moved-approvals"));
      await symlink(outside, approvals);
      const before = await readManifest(paths);
      for (const force of [false, true]) {
        await expect(doRunInit({ force }, { cwd: repo }), String(force)).rejects.toThrow(
          ".basou/approvals is a symlink; refusing to operate",
        );
      }
      expect(await readdir(outside)).toEqual([]);
      expect((await readManifest(paths)).workspace.id).toBe(before.workspace.id);
    },
  );

  it("--force overwrites manifest with a new workspace_id", async () => {
    const repo = getTmpRepo();
    await doRunInit({}, { cwd: repo });
    const first = await readManifest(basouPaths(repo));
    await doRunInit({ force: true }, { cwd: repo });
    const second = await readManifest(basouPaths(repo));
    expect(second.workspace.id).not.toBe(first.workspace.id);
  });

  it("throws the exact 'Not a git repository...' wrapper message when cwd is not in a git repo (contract)", async () => {
    const nonGitDir = await mkdtemp(join(tmpdir(), "basou-not-git-"));
    try {
      let err: unknown;
      try {
        await doRunInit({}, { cwd: nonGitDir });
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(
        "Not a git repository. Run 'git init' first, then re-run 'basou init'.",
      );
    } finally {
      await rm(nonGitDir, { recursive: true, force: true });
    }
  });

  it("creates .basou/ at repo root when run from a subdirectory", async () => {
    const repo = getTmpRepo();
    const sub = join(repo, "src", "deep");
    await mkdir(sub, { recursive: true });
    await doRunInit({}, { cwd: sub });
    const paths = basouPaths(repo);
    const info = await stat(paths.root);
    expect(info.isDirectory()).toBe(true);
  });
});

describe("doRunInit + .gitignore integration", () => {
  it("creates .gitignore with Basou block during init in fresh repo", async () => {
    const repo = getTmpRepo();
    await doRunInit({}, { cwd: repo });
    const body = await readFile(join(repo, ".gitignore"), "utf8");
    expect(body).toContain("# Basou - default ignore");
    expect(body).toContain(".basou/logs/");
  });

  it("--local-only writes a .basou/ full-exclude block (no ignore+commit lines)", async () => {
    const repo = getTmpRepo();
    await doRunInit({ localOnly: true }, { cwd: repo });
    const body = await readFile(join(repo, ".gitignore"), "utf8");
    expect(body).toMatch(/^\.basou\/$/m); // full-exclude line
    expect(body).not.toContain(".basou/logs/"); // not the default ignore+commit block
    expect(body).not.toContain("# Basou - default commit");
  });

  it("appends to existing .gitignore preserving prior rules", async () => {
    const repo = getTmpRepo();
    await writeFile(join(repo, ".gitignore"), "node_modules/\n", "utf8");
    await doRunInit({}, { cwd: repo });
    const body = await readFile(join(repo, ".gitignore"), "utf8");
    expect(body).toContain("node_modules/");
    expect(body).toContain("# Basou - default ignore");
  });

  it("second init with --force does not duplicate Basou block", async () => {
    const repo = getTmpRepo();
    await doRunInit({}, { cwd: repo });
    await doRunInit({ force: true }, { cwd: repo });
    const body = await readFile(join(repo, ".gitignore"), "utf8");
    const matches = body.match(/^# Basou - default ignore/gm);
    expect(matches?.length ?? 0).toBe(1);
  });

  it("warns and continues with exitCode 0 when .gitignore is unwritable", async () => {
    const repo = getTmpRepo();
    // .gitignore as a directory makes both readFile and writeFile fail
    // (EISDIR). doRunInit's try/catch around appendBasouGitignore must
    // swallow the error and return success.
    await mkdir(join(repo, ".gitignore"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runInit({}, { cwd: repo });
    const stderr = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(stderr).toContain("Warning: Could not update .gitignore");
    expect(process.exitCode).toBe(0);
    // manifest must still be written
    const manifest = await readManifest(basouPaths(repo));
    expect(manifest.workspace.id.startsWith("ws_")).toBe(true);
  });

  it("warning message is pathless by default", async () => {
    const repo = getTmpRepo();
    await mkdir(join(repo, ".gitignore"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runInit({}, { cwd: repo });
    const stderr = pathlessLines(errSpy.mock.calls);
    expect(stderr).toContain("Warning: Could not update .gitignore");
    expect(stderr).not.toContain(repo);
    expect(stderr).not.toContain("Caused by:");
    expect(process.exitCode).toBe(0);
  });

  it("verbose warning does not leak absolute paths through cause", async () => {
    const repo = getTmpRepo();
    await mkdir(join(repo, ".gitignore"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runInit({ verbose: true }, { cwd: repo });
    const stderr = pathlessLines(errSpy.mock.calls);
    expect(stderr).toContain("Warning: Could not update .gitignore");
    expect(stderr).toContain("Caused by:");
    expect(stderr).not.toContain(repo);
    expect(process.exitCode).toBe(0);
  });
});

describe("runInit (process-state wrapper)", () => {
  it("error messages are pathless by default", async () => {
    const repo = getTmpRepo();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runInit({}, { cwd: repo });
    await runInit({}, { cwd: repo }); // second call -> Already initialized
    const stderr = pathlessLines(errSpy.mock.calls);
    expect(stderr).toContain("Already initialized");
    expect(stderr).not.toContain(repo);
    expect(process.exitCode).toBe(1);
  });

  it("verbose mode does not leak absolute paths through cause.message", async () => {
    // Force a native fs error whose `message` embeds an absolute path:
    // creating `.basou/sessions` as a regular file makes mkdirLabeled fail
    // with EEXIST, which gets wrapped by ensureBasouDirectory carrying the
    // native error as `cause`. Verbose rendering must surface only the
    // cause's code / constructor name, never its message (which would
    // include the absolute path).
    const repo = getTmpRepo();
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(repo, ".basou"), { recursive: true });
    await writeFile(join(repo, ".basou", "sessions"), "");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runInit({ verbose: true }, { cwd: repo });
    const stderr = pathlessLines(errSpy.mock.calls);
    expect(stderr).toContain(".basou/sessions exists but is not a directory");
    expect(stderr).toContain("Caused by:");
    expect(stderr).not.toContain(repo);
    expect(process.exitCode).toBe(1);
  });
});

describe("doRunInit --source-root", () => {
  it("persists a sibling --source-root as a repo-root-relative path", async () => {
    const repo = await realpath(getTmpRepo());
    await doRunInit({ sourceRoot: ["../sibling-x"] }, { cwd: repo });
    const manifest = await readManifest(basouPaths(repo));
    expect(manifest.import?.source_roots).toEqual(["../sibling-x"]);
  });

  it("normalizes an absolute --source-root equal to the repo to '.'", async () => {
    const repo = await realpath(getTmpRepo());
    await doRunInit({ sourceRoot: [repo] }, { cwd: repo });
    const manifest = await readManifest(basouPaths(repo));
    expect(manifest.import?.source_roots).toEqual(["."]);
  });

  it("collects multiple --source-root values in order", async () => {
    const repo = await realpath(getTmpRepo());
    await doRunInit({ sourceRoot: [".", "../basou", "../basou-workspace"] }, { cwd: repo });
    const manifest = await readManifest(basouPaths(repo));
    expect(manifest.import?.source_roots).toEqual([".", "../basou", "../basou-workspace"]);
  });

  it("resolves a --source-root against the invocation cwd when run from a subdirectory", async () => {
    const repo = await realpath(getTmpRepo());
    const sub = join(repo, "src");
    await mkdir(sub, { recursive: true });
    // "." from the subdir resolves to the subdir, stored relative to repo root.
    await doRunInit({ sourceRoot: ["."] }, { cwd: sub });
    const manifest = await readManifest(basouPaths(repo));
    expect(manifest.import?.source_roots).toEqual(["src"]);
  });

  it("omits the import block when no --source-root is given", async () => {
    const repo = await realpath(getTmpRepo());
    await doRunInit({}, { cwd: repo });
    const manifest = await readManifest(basouPaths(repo));
    expect("import" in manifest).toBe(false);
  });
});

describe("basou init from a workspace view", () => {
  it("refuses, saying the directory is a view, and creates nothing in it", async () => {
    const repo = getTmpRepo();
    await doRunInit({}, { cwd: repo });
    const view = await mkdtemp(join(tmpdir(), "basou-init-view-"));
    try {
      await symlink(repo, join(view, "fixture-planning"));
      await expect(doRunInit({}, { cwd: view })).rejects.toThrow(
        "Not a git repository: this is a workspace view (it links fixture-planning). Run 'basou init' inside a repository instead.",
      );
      expect(await readdir(view)).toEqual(["fixture-planning"]);
    } finally {
      await rm(view, { recursive: true, force: true });
    }
  });
});
