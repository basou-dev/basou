import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createManifest, ensureBasouDirectory, writeManifest } from "@basou/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  memberRepositoriesIn,
  type RegisteredWorkspace,
  readRegisteredWorkspaces,
  settleDeclaredFolder,
} from "./registered-workspaces.js";

const execFileAsync = promisify(execFile);
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };

/** A registered workspace with the given (already canonical) declarations. */
function ws(root: string, sourceRoots: string[], plainStore = true): RegisteredWorkspace {
  return {
    root,
    label: root.split("/").pop() ?? root,
    sourceRoots,
    manifest: "read",
    hasStore: true,
    plainStore,
  };
}

describe("settleDeclaredFolder", () => {
  const home = "/home/me";

  it("settles a folder exactly one workspace declares, with its root directly inside", () => {
    const app = ws("/home/me/projects/app", ["/home/me/projects/app", "/home/me/projects"]);
    expect(settleDeclaredFolder("/home/me/projects", [app], home)).toEqual({
      kind: "settled",
      workspace: app,
    });
  });

  it("settles on a declared member directly inside when the workspace sits deeper", () => {
    const planning = ws("/home/me/projects/x/planning", [
      "/home/me/projects/x/planning",
      "/home/me/projects",
      "/home/me/projects/api",
    ]);
    const members = new Set(["/home/me/projects/api"]);
    expect(settleDeclaredFolder("/home/me/projects", [planning], home, members).kind).toBe(
      "settled",
    );
  });

  it("does not count a declared source root directly inside that is not a member repository", () => {
    const planning = ws("/home/me/projects/x/planning", [
      "/home/me/projects/x/planning",
      "/home/me/projects",
      "/home/me/projects/notes",
    ]);
    expect(settleDeclaredFolder("/home/me/projects", [planning], home)).toMatchObject({
      kind: "unsettled",
      reason: "nothing_directly_inside",
    });
  });

  it("does not settle a folder nobody declares", () => {
    const app = ws("/home/me/projects/app", ["/home/me/projects/app"]);
    expect(settleDeclaredFolder("/home/me/projects", [app], home)).toEqual({
      kind: "undeclared",
    });
  });

  it("does not settle a folder two workspaces declare", () => {
    const a = ws("/home/me/p/a", ["/home/me/p/a", "/home/me/p"]);
    const b = ws("/home/me/p/b", ["/home/me/p/b", "/home/me/p"]);
    expect(settleDeclaredFolder("/home/me/p", [a, b], home)).toMatchObject({
      kind: "unsettled",
      reason: "declared_more_than_once",
      claimants: [a, b],
    });
  });

  it("does not settle on a workspace whose store is linked", () => {
    const app = ws("/home/me/p/app", ["/home/me/p/app", "/home/me/p"], false);
    expect(settleDeclaredFolder("/home/me/p", [app], home)).toMatchObject({
      kind: "unsettled",
      reason: "linked_store",
    });
  });

  it("does not settle the filesystem root, the home directory, or a folder above it", () => {
    for (const folder of ["/", "/home/me", "/home"]) {
      const app = ws(`${folder === "/" ? "" : folder}/app`, [folder]);
      expect(settleDeclaredFolder(folder, [app], home), folder).toMatchObject({
        kind: "unsettled",
        reason: "home_or_above",
      });
    }
  });

  it("does not settle a folder that holds another registered workspace", () => {
    const app = ws("/home/me/p/app", ["/home/me/p/app", "/home/me/p"]);
    const other = ws("/home/me/p/deep/other", ["/home/me/p/deep/other"]);
    expect(settleDeclaredFolder("/home/me/p", [app, other], home)).toMatchObject({
      kind: "unsettled",
      reason: "holds_another_workspace",
    });
  });

  it("does not settle a folder that holds a source root another workspace declares", () => {
    const app = ws("/home/me/p/app", ["/home/me/p/app", "/home/me/p"]);
    const elsewhere = ws("/home/me/q/planning", ["/home/me/q/planning", "/home/me/p/shared"]);
    expect(settleDeclaredFolder("/home/me/p", [app, elsewhere], home)).toMatchObject({
      kind: "unsettled",
      reason: "holds_another_workspace",
    });
  });

  it("does not settle a folder with neither the workspace nor a declared repository directly inside", () => {
    const app = ws("/home/me/p/x/app", ["/home/me/p/x/app", "/home/me/p"]);
    expect(settleDeclaredFolder("/home/me/p", [app], home)).toMatchObject({
      kind: "unsettled",
      reason: "nothing_directly_inside",
    });
  });

  it("does not settle while any registered workspace's manifest is present but unreadable", () => {
    const app = ws("/home/me/p/app", ["/home/me/p/app", "/home/me/p"]);
    const broken: RegisteredWorkspace = {
      root: "/home/me/elsewhere/broken",
      label: "broken",
      sourceRoots: undefined,
      manifest: "unreadable",
      hasStore: true,
      plainStore: true,
    };
    expect(settleDeclaredFolder("/home/me/p", [app, broken], home)).toMatchObject({
      kind: "unsettled",
      reason: "manifest_unreadable",
    });
  });

  it("counts an entry with a store but no manifest as a workspace inside", () => {
    const app = ws("/home/me/p/app", ["/home/me/p/app", "/home/me/p"]);
    const bare: RegisteredWorkspace = {
      root: "/home/me/p/bare",
      label: "bare",
      sourceRoots: undefined,
      manifest: "missing",
      hasStore: true,
      plainStore: false,
    };
    expect(settleDeclaredFolder("/home/me/p", [app, bare], home)).toMatchObject({
      kind: "unsettled",
      reason: "holds_another_workspace",
    });
  });

  it("does not count an entry without a store (the workspace's own view, a stale path) as a workspace inside", () => {
    const app = ws("/home/me/p/app", ["/home/me/p/app", "/home/me/p"]);
    const view: RegisteredWorkspace = {
      root: "/home/me/p/app-workspace",
      label: "app-workspace",
      sourceRoots: undefined,
      manifest: "missing",
      hasStore: false,
      plainStore: false,
    };
    expect(settleDeclaredFolder("/home/me/p", [app, view], home)).toMatchObject({
      kind: "settled",
      workspace: app,
    });
  });
});

describe("readRegisteredWorkspaces", () => {
  let parent: string;

  beforeEach(async () => {
    parent = await realpath(await mkdtemp(join(tmpdir(), "basou-registered-")));
  });

  afterEach(async () => {
    await rm(parent, { recursive: true, force: true });
  });

  async function master(name: string, sourceRoots: string[]): Promise<string> {
    const dir = join(parent, name);
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init", dir], { env: ENV });
    const paths = await ensureBasouDirectory(dir);
    await writeManifest(paths, createManifest({ workspaceName: name, sourceRoots }));
    return dir;
  }

  async function registry(lines: string[]): Promise<string> {
    const p = join(parent, "portfolio.yaml");
    await writeFile(p, `${lines.join("\n")}\n`, "utf8");
    return p;
  }

  it("reads each workspace's declarations through realpath, once per workspace", async () => {
    const app = await master("app", [".", "..", "../missing"]);
    await symlink(app, join(parent, "app-link"));
    const cfg = await registry([
      "workspaces:",
      `  - path: ${app}`,
      "    label: first",
      `  - path: ${join(parent, "app-link")}`,
      "    label: second",
    ]);

    const read = await readRegisteredWorkspaces(cfg);
    expect(read).toEqual({
      state: "readable",
      workspaces: [
        {
          root: app,
          label: "first",
          sourceRoots: [app, parent],
          manifest: "read",
          hasStore: true,
          plainStore: true,
        },
      ],
    });
  });

  it("marks a workspace whose manifest is a link as not plain", async () => {
    const app = await master("app", ["."]);
    const elsewhere = await master("elsewhere", [".", ".."]);
    const manifest = join(app, ".basou", "manifest.yaml");
    await rm(manifest);
    await symlink(join(elsewhere, ".basou", "manifest.yaml"), manifest);
    const cfg = await registry(["workspaces:", `  - path: ${app}`]);

    const read = await readRegisteredWorkspaces(cfg);
    expect(read.state === "readable" && read.workspaces[0]?.plainStore).toBe(false);
  });

  it("keeps a registered folder with no store, without declarations", async () => {
    const bare = join(parent, "bare");
    await mkdir(bare);
    const cfg = await registry(["workspaces:", `  - path: ${bare}`]);

    expect(await readRegisteredWorkspaces(cfg)).toEqual({
      state: "readable",
      workspaces: [
        {
          root: bare,
          label: "bare",
          sourceRoots: undefined,
          manifest: "missing",
          hasStore: false,
          plainStore: false,
        },
      ],
    });
  });

  it("tells a manifest that is present but unreadable from one that is missing", async () => {
    const app = await master("app", ["."]);
    await writeFile(join(app, ".basou", "manifest.yaml"), "workspace: [\n", "utf8");
    const cfg = await registry(["workspaces:", `  - path: ${app}`]);

    const read = await readRegisteredWorkspaces(cfg);
    expect(read).toMatchObject({
      state: "readable",
      workspaces: [{ root: app, sourceRoots: undefined, manifest: "unreadable", hasStore: true }],
    });
  });

  it("finds the member repositories directly inside a folder", async () => {
    const app = await master("app", [".", "..", "../api", "../notes"]);
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init", join(parent, "api")], {
      env: ENV,
    });
    await mkdir(join(parent, "notes"));
    const cfg = await registry(["workspaces:", `  - path: ${app}`]);
    const read = await readRegisteredWorkspaces(cfg);
    if (read.state !== "readable") throw new Error("registry unreadable");

    expect([...(await memberRepositoriesIn(parent, read.workspaces))].sort()).toEqual(
      [app, join(parent, "api")].sort(),
    );
  });

  it("tells an absent registry from one that cannot be read", async () => {
    expect(await readRegisteredWorkspaces(join(parent, "none.yaml"))).toEqual({ state: "absent" });
    const cfg = await registry(["workspaces: not-a-list"]);
    expect(await readRegisteredWorkspaces(cfg)).toMatchObject({ state: "unreadable" });
  });
});
