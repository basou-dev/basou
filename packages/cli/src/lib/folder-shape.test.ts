import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createManifest, ensureBasouDirectory, writeManifest } from "@basou/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyFolder, type FolderShapeOptions } from "./folder-shape.js";

const execFileAsync = promisify(execFile);
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };

let parent: string;
let opts: FolderShapeOptions;

beforeEach(async () => {
  parent = await realpath(await mkdtemp(join(tmpdir(), "basou-shape-")));
  await mkdir(join(parent, "home"));
  await mkdir(join(parent, "temp"));
  // The fixture lives under the OS temporary directory, so the temp directory
  // the classification excludes is moved to a folder of its own.
  opts = {
    portfolioConfigPath: join(parent, "portfolio.yaml"),
    homeDir: join(parent, "home"),
    tempDir: join(parent, "temp"),
  };
});

afterEach(async () => {
  await rm(parent, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function git(args: string[], cwd?: string): Promise<void> {
  await execFileAsync("git", args, { env: ENV, ...(cwd !== undefined ? { cwd } : {}) });
}

async function gitRepo(rel: string): Promise<string> {
  const dir = join(parent, rel);
  await git(["-c", "init.defaultBranch=main", "init", dir]);
  return dir;
}

async function workspace(rel: string, sourceRoots: string[] = ["."]): Promise<string> {
  const dir = await gitRepo(rel);
  const paths = await ensureBasouDirectory(dir);
  await writeManifest(paths, createManifest({ workspaceName: rel, sourceRoots }));
  return dir;
}

async function register(...dirs: string[]): Promise<void> {
  const lines = ["version: 1", "workspaces:", ...dirs.map((d) => `  - path: ${d}`)];
  await writeFile(join(parent, "portfolio.yaml"), `${lines.join("\n")}\n`, "utf8");
}

async function kindOf(cwd: string): Promise<string> {
  return (await classifyFolder(cwd, opts)).shape.kind;
}

describe("classifyFolder", () => {
  it("classifies a registered workspace, its subdirectory, and its member", async () => {
    const app = await workspace("app", [".", "../api"]);
    await gitRepo("api");
    await mkdir(join(app, "src"));
    await register(app);

    expect(await classifyFolder(app, opts)).toEqual({
      shape: { kind: "registered", root: app },
      registry: "readable",
    });
    expect(await kindOf(join(app, "src"))).toBe("registered");
    expect(await kindOf(join(parent, "api"))).toBe("registered");
  });

  it("classifies a declared folder outside git that settles as registered", async () => {
    const app = await workspace("projects/app", [".", ".."]);
    await register(app);
    expect(await classifyFolder(join(parent, "projects"), opts)).toEqual({
      shape: { kind: "registered", root: app },
      registry: "readable",
    });
  });

  it("classifies a workspace with no registry entry as unregistered", async () => {
    const other = await workspace("other");
    const b = await workspace("b");
    await register(other);
    expect(await classifyFolder(b, opts)).toEqual({
      shape: { kind: "unregistered", root: b },
      registry: "readable",
    });
  });

  it("classifies a workspace as unregistered when there is no registry at all", async () => {
    const b = await workspace("b");
    expect(await classifyFolder(b, opts)).toEqual({
      shape: { kind: "unregistered", root: b },
      registry: "absent",
    });
  });

  it("classifies a linked worktree that carries a .basou as worktree", async () => {
    const a = await workspace("a");
    await git(["-c", "user.email=t@e.com", "-c", "user.name=t", "add", "-A"], a);
    await git(["-c", "user.email=t@e.com", "-c", "user.name=t", "commit", "-m", "x"], a);
    const wt = join(parent, "a-wt");
    await git(["worktree", "add", "-q", wt], a);
    await ensureBasouDirectory(wt);
    await register(a);

    expect(await kindOf(wt)).toBe("worktree");
    expect(await kindOf(a)).toBe("registered");
  });

  it("classifies a source root of a registered workspace that holds a .basou as monitored", async () => {
    const planning = await workspace("planning", [".", "../mon"]);
    const mon = await workspace("mon");
    await register(planning);
    expect(await classifyFolder(mon, opts)).toEqual({
      shape: { kind: "monitored", root: mon },
      registry: "readable",
    });
  });

  it("classifies a declared folder that does not settle, with the reason", async () => {
    const app = await workspace("projects/app", [".", ".."]);
    const other = await workspace("projects/other");
    await register(app, other);
    expect((await classifyFolder(join(parent, "projects"), opts)).shape).toEqual({
      kind: "declared-unsettled",
      reason: "holds_another_workspace",
    });
  });

  it("classifies an undeclared folder that directly holds a workspace as parent", async () => {
    const app = await workspace("q/app");
    await register(app);
    expect(await kindOf(join(parent, "q"))).toBe("parent");
  });

  it("classifies an undeclared folder holding only repositories without a .basou as none", async () => {
    await gitRepo("q/plain");
    expect(await kindOf(join(parent, "q"))).toBe("none");
  });

  it("does not take a folder with a .basou that is not a repository for a workspace's", async () => {
    await mkdir(join(parent, "r", "loose", ".basou"), { recursive: true });
    expect(await kindOf(join(parent, "r"))).toBe("none");
  });

  it("never classifies the home directory or a folder above it as parent", async () => {
    await workspace("home/app");
    expect(await kindOf(join(parent, "home"))).toBe("none");
    expect(
      await classifyFolder(join(parent, "home"), {
        ...opts,
        homeDir: join(parent, "home", "app", "x"),
      }),
    ).toMatchObject({
      shape: { kind: "none" },
    });
  });

  it("classifies a missing folder, the filesystem root, and the temp directory as placeholder", async () => {
    expect(await classifyFolder(join(parent, "missing"), opts)).toEqual({
      shape: { kind: "placeholder" },
      registry: "unread",
    });
    expect((await classifyFolder("/", opts)).shape.kind).toBe("placeholder");
    const scratch = await workspace("temp/copy");
    expect(await kindOf(scratch)).toBe("placeholder");
  });

  it("still classifies a registered workspace in the temp directory as registered", async () => {
    const scratch = await workspace("temp/registered");
    await register(scratch);
    expect(await kindOf(scratch)).toBe("registered");
  });

  it("reports a registry that cannot be read, and registers nothing", async () => {
    const a = await workspace("a");
    await writeFile(join(parent, "portfolio.yaml"), "workspaces: not-a-list\n", "utf8");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await classifyFolder(a, opts)).toEqual({
      shape: { kind: "unregistered", root: a },
      registry: "unreadable",
    });
  });

  it("classifies a plain repository without a .basou, and a workspace view, as the resolution does", async () => {
    const plain = await gitRepo("plain");
    expect(await kindOf(plain)).toBe("none");
    const app = await workspace("app");
    await register(app);
    const view = join(parent, "app-workspace");
    await mkdir(view);
    await symlink(app, join(view, "app"));
    expect(await kindOf(view)).toBe("registered");
  });

  it("prints nothing on stderr while it resolves", async () => {
    const app = await workspace("projects/app", [".", ".."]);
    await register(app);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await classifyFolder(join(parent, "projects"), opts);
    expect(err).not.toHaveBeenCalled();
  });
});
