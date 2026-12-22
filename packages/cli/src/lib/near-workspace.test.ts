import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { createManifest, ensureBasouDirectory, writeManifest } from "@basou/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyFolder, type FolderShapeOptions } from "./folder-shape.js";
import { NearWorkspaceJudge } from "./near-workspace.js";

const execFileAsync = promisify(execFile);
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };

let parent: string;
let opts: FolderShapeOptions;

beforeEach(async () => {
  parent = await realpath(await mkdtemp(join(tmpdir(), "basou-near-")));
  for (const name of ["home", "temp"]) await mkdir(join(parent, name));
  opts = {
    portfolioConfigPath: join(parent, "portfolio.yaml"),
    homeDir: join(parent, "home"),
    tempDir: join(parent, "temp"),
  };
});

afterEach(async () => {
  await rm(parent, { recursive: true, force: true });
});

async function git(...args: string[]): Promise<void> {
  await execFileAsync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
    env: ENV,
  });
}

async function workspace(rel: string, sourceRoots: string[] = ["."]): Promise<string> {
  const dir = join(parent, rel);
  await git("init", "-q", dir);
  await writeManifest(
    await ensureBasouDirectory(dir),
    createManifest({ workspaceName: "ws", sourceRoots }),
  );
  return dir;
}

async function register(...dirs: string[]): Promise<void> {
  const lines = ["version: 1", "workspaces:", ...dirs.map((d) => `  - path: ${d}`)];
  await writeFile(join(parent, "portfolio.yaml"), `${lines.join("\n")}\n`);
}

const near = (cwd: string, insideRoot = false) =>
  new NearWorkspaceJudge(opts).isNear(cwd, insideRoot);

describe("NearWorkspaceJudge", () => {
  it("finds an unregistered workspace, a worktree of one, and the folder holding one near", async () => {
    await register(await workspace("registered/app"));
    const app = await workspace("projects/app");
    await git("-C", app, "commit", "-q", "--allow-empty", "-m", "x");
    const tree = join(parent, "tree");
    await git("-C", app, "worktree", "add", "-q", tree);
    await ensureBasouDirectory(tree);

    await mkdir(join(app, "src"));
    expect(await near(app)).toBe(true);
    expect(await near(join(app, "src"))).toBe(true);
    expect(await near(tree)).toBe(true);
    expect(await near(join(parent, "projects"))).toBe(true);
  });

  it("finds a source root that settles on no workspace, or holds a store of its own, near", async () => {
    const app = await workspace("app", [".", "../folder", "../own"]);
    await mkdir(join(parent, "folder"));
    await workspace("own");
    await register(app, await workspace("other", [".", "../folder"]));

    expect(await near(join(parent, "folder"))).toBe(true);
    expect(await near(join(parent, "own"))).toBe(true);
  });

  it("takes a folder outside git inside a declared root, and not a repository there", async () => {
    await register(await workspace("projects/app", [".", ".."]));
    const docs = join(parent, "projects", "docs");
    const lib = join(parent, "projects", "lib");
    await mkdir(docs);
    await git("init", "-q", lib);

    const judge = new NearWorkspaceJudge(opts);
    expect(await judge.isNear(docs, false)).toBe(false);
    expect(await judge.isNear(docs, true)).toBe(true);
    expect(await near(lib, true)).toBe(false);
  });

  it("takes a workspace view inside a declared root, and not one that no root holds", async () => {
    const app = await workspace("projects/app", [".", ".."]);
    await register(app);
    const inside = join(parent, "projects", "view");
    const outside = join(parent, "view");
    for (const view of [inside, outside]) {
      await mkdir(view);
      await symlink(app, join(view, "app"));
      expect((await classifyFolder(view, opts)).shape).toEqual({ kind: "registered", root: app });
    }

    expect(await near(inside, true)).toBe(true);
    expect(await near(outside, false)).toBe(false);
  });

  it("does not take a folder where git fails for another reason than finding no repository", async () => {
    await register(await workspace("projects/app", [".", ".."]));
    const broken = join(parent, "projects", "broken");
    await mkdir(broken);
    await writeFile(join(broken, ".git"), "not a gitfile\n");

    expect(await near(broken, true)).toBe(false);
  });

  it("does not take the repository of a registered workspace", async () => {
    const app = await workspace("app");
    await mkdir(join(app, "src"));
    await register(app);

    expect(await near(app)).toBe(false);
    expect(await near(join(app, "src"), true)).toBe(false);
  });

  it("does not take a folder that is gone, in the temporary directory, or has nothing to do with basou", async () => {
    await register(await workspace("app"));
    await workspace("temp/copy");
    await mkdir(join(parent, "plain"));
    await git("init", "-q", join(parent, "repo"));

    for (const rel of ["gone", "temp/copy", "plain", "repo"]) {
      expect(await near(join(parent, rel)), rel).toBe(false);
    }
  });

  it("does not take a relative cwd, which it could only resolve against its own", async () => {
    const app = await workspace("app");
    expect(await near(app)).toBe(true);
    expect(await near(relative(process.cwd(), app))).toBe(false);
  });
});
