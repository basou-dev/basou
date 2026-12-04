import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureBasouDirectory } from "../storage/basou-dir.js";
import { createManifest, writeManifest } from "../storage/manifest.js";
import { linkedFileBases, locateLinkedFile } from "./linked-file-location.js";

let root: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "basou-linked-file-test-"));
});

afterEach(async () => {
  if (root !== undefined) {
    await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});

function work(): string {
  if (root === undefined) throw new Error("no temp dir");
  return root;
}

describe("linkedFileBases", () => {
  it("lists the repository root, then each declared source root once", async () => {
    const master = join(work(), "planning");
    await mkdir(master, { recursive: true });
    const paths = await ensureBasouDirectory(master);
    const manifest = createManifest({ workspaceName: "fixture" });
    manifest.import = { source_roots: [".", "../app", "../app/", "../view"] };
    await writeManifest(paths, manifest);
    expect(await linkedFileBases(paths)).toEqual([
      master,
      join(work(), "app"),
      join(work(), "view"),
    ]);
  });

  it("leaves the repository root alone when the manifest cannot be read", async () => {
    const master = join(work(), "planning");
    await mkdir(master, { recursive: true });
    const paths = await ensureBasouDirectory(master);
    expect(await linkedFileBases(paths)).toEqual([master]);
  });
});

describe("locateLinkedFile", () => {
  it("finds a relative file from the first base that has it", async () => {
    const a = join(work(), "a");
    const b = join(work(), "b");
    await mkdir(join(b, "src"), { recursive: true });
    await mkdir(a, { recursive: true });
    await writeFile(join(b, "src", "x.ts"), "x");
    expect(await locateLinkedFile("src/x.ts", [a, b], work())).toBe(join(b, "src", "x.ts"));
    await mkdir(join(a, "src"), { recursive: true });
    await writeFile(join(a, "src", "x.ts"), "x");
    expect(await locateLinkedFile("src/x.ts", [a, b], work())).toBe(join(a, "src", "x.ts"));
  });

  it("returns null when no base has it", async () => {
    expect(await locateLinkedFile("nowhere.ts", [work()], work())).toBeNull();
  });

  it("looks a ~ path up under the home directory and an absolute path as it is", async () => {
    const home = join(work(), "home");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude", "plan.md"), "x");
    const base = join(work(), "base");
    await mkdir(base, { recursive: true });
    expect(await locateLinkedFile("~/.claude/plan.md", [base], home)).toBe(
      join(home, ".claude", "plan.md"),
    );
    expect(await locateLinkedFile(join(home, ".claude", "plan.md"), [base], home)).toBe(
      join(home, ".claude", "plan.md"),
    );
    expect(await locateLinkedFile(join(base, "gone.md"), [base], home)).toBeNull();
  });

  it("follows a symlink: one to a file is found, a dangling one is not", async () => {
    await writeFile(join(work(), "x.ts"), "x");
    await symlink(join(work(), "x.ts"), join(work(), "link.ts"));
    await symlink(join(work(), "nowhere.ts"), join(work(), "dangling.ts"));
    expect(await locateLinkedFile("link.ts", [work()], work())).toBe(join(work(), "link.ts"));
    expect(await locateLinkedFile("dangling.ts", [work()], work())).toBeNull();
  });
});
