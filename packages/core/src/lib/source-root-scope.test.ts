import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyFilesBySourceRoot } from "./source-root-scope.js";

// A temp layout standing in for a planning-master + sibling repos:
//   <tmp>/master    ← the planning master (.basou lives here; masterRoot)
//   <tmp>/sibling   ← a declared source root (../sibling)
//   <tmp>/outside   ← an UNRELATED repo (not in source_roots) = the leak
let tmp: string | undefined;
let masterRoot: string;
let homedir: string;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "basou-scope-test-"));
  homedir = tmp;
  masterRoot = join(tmp, "master");
  await mkdir(masterRoot, { recursive: true });
  await mkdir(join(tmp, "sibling"), { recursive: true });
  await mkdir(join(tmp, "outside"), { recursive: true });
  await writeFile(join(masterRoot, "in-master.md"), "x");
  await writeFile(join(tmp, "sibling", "in-sibling.ts"), "x");
  await writeFile(join(tmp, "outside", "blog.md"), "x");
});

afterEach(async () => {
  if (tmp !== undefined) {
    await rm(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

describe("classifyFilesBySourceRoot", () => {
  it("returns everything in-root for an absent source_roots list (solo project)", async () => {
    const result = await classifyFilesBySourceRoot({
      files: ["~/outside/blog.md", "in-master.md"],
      workingDirectory: masterRoot,
      sourceRoots: null,
      masterRoot,
      homedir,
    });
    // Absent roots ⇒ effective root is the repo root; only files under it are
    // in-root, but the bias keeps the unresolved-vs-root call conservative.
    expect(result.outOfRoot).toEqual(["~/outside/blog.md"]);
    expect(result.inRoot).toContain("in-master.md");
  });

  it("classifies a file under a declared sibling source root as in-root", async () => {
    const result = await classifyFilesBySourceRoot({
      files: ["~/sibling/in-sibling.ts"],
      workingDirectory: masterRoot,
      sourceRoots: [".", "../sibling"],
      masterRoot,
      homedir,
    });
    expect(result.inRoot).toEqual(["~/sibling/in-sibling.ts"]);
    expect(result.outOfRoot).toEqual([]);
  });

  it("flags a file outside every source root as out-of-root (the cross-project leak)", async () => {
    const result = await classifyFilesBySourceRoot({
      files: ["in-master.md", "~/sibling/in-sibling.ts", "~/outside/blog.md"],
      workingDirectory: masterRoot,
      sourceRoots: [".", "../sibling"],
      masterRoot,
      homedir,
    });
    expect(result.outOfRoot).toEqual(["~/outside/blog.md"]);
    expect(result.inRoot.sort()).toEqual(["in-master.md", "~/sibling/in-sibling.ts"].sort());
  });

  it("does NOT mis-flag a file reached through a workspace-view symlink (realpath)", async () => {
    // A view symlink under the master points at the sibling source root; a file
    // recorded through it must resolve (via realpath) to in-root, not be cried
    // wolf on. This is the #103 realpath-first lesson applied to file scope.
    await symlink(join(tmp as string, "sibling"), join(masterRoot, "viewlink"));
    const result = await classifyFilesBySourceRoot({
      files: ["viewlink/in-sibling.ts"],
      workingDirectory: masterRoot,
      sourceRoots: [".", "../sibling"],
      masterRoot,
      homedir,
    });
    expect(result.outOfRoot).toEqual([]);
    expect(result.inRoot).toEqual(["viewlink/in-sibling.ts"]);
  });

  it("classifies a since-moved (non-existent) path by its location", async () => {
    const result = await classifyFilesBySourceRoot({
      files: ["~/outside/gone.md", "~/sibling/also-gone.ts"],
      workingDirectory: masterRoot,
      sourceRoots: [".", "../sibling"],
      masterRoot,
      homedir,
    });
    expect(result.outOfRoot).toEqual(["~/outside/gone.md"]);
    expect(result.inRoot).toEqual(["~/sibling/also-gone.ts"]);
  });

  it("keeps a symlink inside a root that points outside it in-root (where it sits counts)", async () => {
    await symlink(join(tmp as string, "outside", "blog.md"), join(masterRoot, "link.md"));
    const result = await classifyFilesBySourceRoot({
      files: ["link.md"],
      workingDirectory: masterRoot,
      sourceRoots: ["."],
      masterRoot,
      homedir,
    });
    expect(result.inRoot).toEqual(["link.md"]);
    expect(result.outOfRoot).toEqual([]);
  });

  it("keeps a symlink outside every root that points inside one in-root (what it points at counts)", async () => {
    await symlink(join(masterRoot, "in-master.md"), join(tmp as string, "outside", "link.md"));
    const result = await classifyFilesBySourceRoot({
      files: ["~/outside/link.md"],
      workingDirectory: masterRoot,
      sourceRoots: ["."],
      masterRoot,
      homedir,
    });
    expect(result.inRoot).toEqual(["~/outside/link.md"]);
    expect(result.outOfRoot).toEqual([]);
  });

  it("flags a symlink when both where it sits and what it points at are outside every root", async () => {
    await writeFile(join(tmp as string, "outside", "other.md"), "x");
    await symlink(
      join(tmp as string, "outside", "other.md"),
      join(tmp as string, "outside", "link.md"),
    );
    const result = await classifyFilesBySourceRoot({
      files: ["~/outside/link.md"],
      workingDirectory: masterRoot,
      sourceRoots: ["."],
      masterRoot,
      homedir,
    });
    expect(result.outOfRoot).toEqual(["~/outside/link.md"]);
    expect(result.inRoot).toEqual([]);
  });

  it("flags a file under a symlinked directory inside a root by where the directory points", async () => {
    // Only the file's own name is kept: a directory on its way is followed.
    await symlink(join(tmp as string, "outside"), join(masterRoot, "linkdir"));
    const result = await classifyFilesBySourceRoot({
      files: ["linkdir/blog.md"],
      workingDirectory: masterRoot,
      sourceRoots: ["."],
      masterRoot,
      homedir,
    });
    expect(result.outOfRoot).toEqual(["linkdir/blog.md"]);
  });

  it("takes an absolute source root as it is", async () => {
    // `basou import` passes its resolved `--project` paths, which are absolute.
    const result = await classifyFilesBySourceRoot({
      files: ["~/sibling/in-sibling.ts", "~/outside/blog.md"],
      workingDirectory: masterRoot,
      sourceRoots: [join(tmp as string, "sibling")],
      masterRoot,
      homedir,
    });
    expect(result.inRoot).toEqual(["~/sibling/in-sibling.ts"]);
    expect(result.outOfRoot).toEqual(["~/outside/blog.md"]);
  });

  it("keeps a declared root that does not exist: a file outside it is out-of-root", async () => {
    const result = await classifyFilesBySourceRoot({
      files: ["in-master.md", "~/gone-repo/x.ts"],
      workingDirectory: masterRoot,
      sourceRoots: ["../gone-repo"],
      masterRoot,
      homedir,
    });
    expect(result.outOfRoot).toEqual(["in-master.md"]);
    expect(result.inRoot).toEqual(["~/gone-repo/x.ts"]);
  });

  it("returns empty partitions for empty input", async () => {
    const result = await classifyFilesBySourceRoot({
      files: [],
      workingDirectory: masterRoot,
      sourceRoots: [".", "../sibling"],
      masterRoot,
      homedir,
    });
    expect(result).toEqual({ inRoot: [], outOfRoot: [] });
  });

  it("resolves an absolute path directly", async () => {
    const result = await classifyFilesBySourceRoot({
      files: [join(tmp as string, "outside", "blog.md")],
      workingDirectory: masterRoot,
      sourceRoots: [".", "../sibling"],
      masterRoot,
      homedir,
    });
    expect(result.outOfRoot).toEqual([join(tmp as string, "outside", "blog.md")]);
  });

  // `path.relative` spells a location outside the root as `..` or `../...`; a
  // name that merely begins with two dots is still inside it.
  it("classifies a name that begins, ends or contains two dots under a source root as in-root", async () => {
    const files = ["..notes", "..\\x.txt", "..cache/x.ts", "...", "x..", "a../b"];
    const result = await classifyFilesBySourceRoot({
      files,
      workingDirectory: masterRoot,
      sourceRoots: ["."],
      masterRoot,
      homedir,
    });
    expect(result.inRoot).toEqual(files);
    expect(result.outOfRoot).toEqual([]);
  });

  it("classifies a root itself as in-root, however it is spelled", async () => {
    const files = [".", `${masterRoot}/`, "~/sibling", "~/sibling/"];
    const result = await classifyFilesBySourceRoot({
      files,
      workingDirectory: masterRoot,
      sourceRoots: [".", "../sibling"],
      masterRoot,
      homedir,
    });
    expect(result.inRoot).toEqual(files);
    expect(result.outOfRoot).toEqual([]);
  });

  // realpath strips a trailing slash whenever it succeeds or the path is merely
  // missing, so only its other failures (a permission error) leave the two
  // spellings of a root apart. Root ignores directory permissions, so skip.
  it.skipIf(process.getuid?.() === 0)(
    "classifies a root spelled with a trailing slash as in-root when realpath cannot read it",
    async () => {
      const locked = join(tmp as string, "locked");
      const root = join(locked, "sub");
      await mkdir(locked);
      await chmod(locked, 0o000);
      try {
        // The case exists only if realpath fails for a reason other than a
        // missing path; check that the setup produced one.
        const code = await realpath(root).then(
          () => "resolved",
          (error: NodeJS.ErrnoException) => error.code,
        );
        expect(code).not.toBe("resolved");
        expect(code).not.toBe("ENOENT");
        const bySlashedFile = await classifyFilesBySourceRoot({
          files: [`${root}/`, `${root}/.`],
          workingDirectory: masterRoot,
          sourceRoots: [root],
          masterRoot,
          homedir,
        });
        expect(bySlashedFile.outOfRoot).toEqual([]);
        const bySlashedRoot = await classifyFilesBySourceRoot({
          files: [root],
          workingDirectory: masterRoot,
          sourceRoots: [`${root}/`],
          masterRoot,
          homedir,
        });
        expect(bySlashedRoot.outOfRoot).toEqual([]);
      } finally {
        await chmod(locked, 0o755);
      }
    },
  );

  it("classifies a real step out of the root, and the root's parent, as out-of-root", async () => {
    const result = await classifyFilesBySourceRoot({
      files: ["../outside/blog.md", ".."],
      workingDirectory: masterRoot,
      sourceRoots: ["."],
      masterRoot,
      homedir,
    });
    expect(result.outOfRoot).toEqual(["../outside/blog.md", ".."]);
    expect(result.inRoot).toEqual([]);
  });
});
