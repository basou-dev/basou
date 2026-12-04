import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type SimpleGit, simpleGit } from "simple-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getChangesSince, getDiff } from "./diff.js";
import { readEmptyTreeSha } from "./working-tree.js";

const ENV_GLOBAL = process.platform === "win32" ? "\\\\.\\nul" : "/dev/null";
const ENV: NodeJS.ProcessEnv = {
  ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
  ...(process.env.HOME !== undefined ? { HOME: process.env.HOME } : {}),
  ...(process.env.USERPROFILE !== undefined ? { USERPROFILE: process.env.USERPROFILE } : {}),
  GIT_CONFIG_GLOBAL: ENV_GLOBAL,
  GIT_CONFIG_SYSTEM: ENV_GLOBAL,
};

// Test-only SimpleGit factory: needs `unsafe.allowUnsafeConfigPaths` and
// `allowEnvironment` so the isolated GIT_CONFIG_GLOBAL/SYSTEM paths reach git
// and are honoured. Production code paths
// in diff.ts use the production `safeSimpleGit` from snapshot.ts which does
// not opt into unsafe options. Named distinctly to avoid shadowing the
// production export inside this module.
function fixtureSimpleGit(baseDir: string, extraConfig: readonly string[] = []): SimpleGit {
  return simpleGit({
    baseDir,
    config: [...extraConfig],
    unsafe: { allowUnsafeConfigPaths: true },
    allowEnvironment: ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"],
  }).env(ENV);
}

let tmpRepo: string;

beforeEach(async () => {
  tmpRepo = await mkdtemp(join(tmpdir(), "basou-diff-test-"));
});

afterEach(async () => {
  await rm(tmpRepo, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function initRepoWithFiles(
  dir: string,
  files: Record<string, string> = { "README.md": "# init\n" },
): Promise<{ head: string; git: SimpleGit }> {
  const git = fixtureSimpleGit(dir, ["init.defaultBranch=main"]);
  await git.init();
  await git.addConfig("user.email", "test@example.com");
  await git.addConfig("user.name", "test");
  // Pinned locally so a machine whose global config sets `diff.renames=false`
  // does not turn every rename these tests expect into a delete plus an add.
  // Production reads the operator's own config, and should.
  await git.addConfig("diff.renames", "true");
  for (const [path, body] of Object.entries(files)) {
    await writeFile(join(dir, path), body);
    await git.add(path);
  }
  await git.commit("initial");
  const head = (await git.revparse(["HEAD"])).trimEnd();
  return { head, git };
}

describe("getDiff", () => {
  it("returns an empty result when baseRef equals headRef (early return)", async () => {
    const { head } = await initRepoWithFiles(tmpRepo);
    const diff = await getDiff(tmpRepo, head, head);
    expect(diff.changed_files).toEqual([]);
  });

  it("classifies a single added file as 'added'", async () => {
    const { head: base, git } = await initRepoWithFiles(tmpRepo);
    await writeFile(join(tmpRepo, "added.txt"), "new\n");
    await git.add("added.txt");
    await git.commit("add new file");
    const head = (await git.revparse(["HEAD"])).trimEnd();
    const diff = await getDiff(tmpRepo, base, head);
    expect(diff.changed_files).toEqual([{ path: "added.txt", status: "added" }]);
  });

  it("classifies a single modified file as 'modified'", async () => {
    const { head: base, git } = await initRepoWithFiles(tmpRepo);
    await writeFile(join(tmpRepo, "README.md"), "# init (modified)\n");
    await git.add("README.md");
    await git.commit("modify README");
    const head = (await git.revparse(["HEAD"])).trimEnd();
    const diff = await getDiff(tmpRepo, base, head);
    expect(diff.changed_files).toEqual([{ path: "README.md", status: "modified" }]);
  });

  it("classifies a single deleted file as 'deleted'", async () => {
    const { head: base, git } = await initRepoWithFiles(tmpRepo);
    await git.rm("README.md");
    await git.commit("delete README");
    const head = (await git.revparse(["HEAD"])).trimEnd();
    const diff = await getDiff(tmpRepo, base, head);
    expect(diff.changed_files).toEqual([{ path: "README.md", status: "deleted" }]);
  });

  it("classifies a renamed file as 'renamed' with old_path set", async () => {
    const { head: base, git } = await initRepoWithFiles(tmpRepo, { "old.txt": "same body\n" });
    await git.mv("old.txt", "new.txt");
    await git.commit("rename");
    const head = (await git.revparse(["HEAD"])).trimEnd();
    const diff = await getDiff(tmpRepo, base, head);
    expect(diff.changed_files).toEqual([
      { path: "new.txt", old_path: "old.txt", status: "renamed" },
    ]);
  });

  it("follows the repository's diff.renames: with it off, a rename is a deletion and an addition", async () => {
    const { head: base, git } = await initRepoWithFiles(tmpRepo, { "old.txt": "same body\n" });
    await git.addConfig("diff.renames", "false");
    await git.mv("old.txt", "new.txt");
    await git.commit("rename");
    const head = (await git.revparse(["HEAD"])).trimEnd();
    const diff = await getDiff(tmpRepo, base, head);
    expect([...diff.changed_files].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
      { path: "new.txt", status: "added" },
      { path: "old.txt", status: "deleted" },
    ]);
  });

  describe("a copy git reports when diff.renames asks for copies", () => {
    /**
     * A commit that copies `src.txt` to `copy.txt` and changes one line of
     * `src.txt`, so git, asked for copies, pairs the new file with it.
     */
    async function copiedSinceBase(config: string): Promise<{ base: string; head: string }> {
      const body = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
      const { head: base, git } = await initRepoWithFiles(tmpRepo, { "src.txt": `${body}\n` });
      await git.addConfig("diff.renames", config);
      await writeFile(join(tmpRepo, "copy.txt"), `${body}\n`);
      await writeFile(join(tmpRepo, "src.txt"), `${body}\nline 20\n`);
      await git.add(["copy.txt", "src.txt"]);
      await git.commit("copy");
      return { base, head: (await git.revparse(["HEAD"])).trimEnd() };
    }

    it.each(["copy", "copies"])(
      "records the copy as added at its new path (diff.renames=%s)",
      async (config) => {
        const { base, head } = await copiedSinceBase(config);
        // What git itself says of this fixture, so the fixture cannot pass
        // unless git reports a copy.
        const raw = await fixtureSimpleGit(tmpRepo).raw([
          "diff",
          "--name-status",
          `${base}..${head}`,
        ]);
        expect(raw).toMatch(/^C\d+\tsrc\.txt\tcopy\.txt$/m);
        const diff = await getDiff(tmpRepo, base, head);
        expect([...diff.changed_files].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
          { path: "copy.txt", status: "added" },
          { path: "src.txt", status: "modified" },
        ]);
      },
    );
  });

  it("captures multiple changes in a single diff", async () => {
    const { head: base, git } = await initRepoWithFiles(tmpRepo, {
      "keep.txt": "keep\n",
      "to-delete.txt": "x\n",
      "to-modify.txt": "before\n",
    });
    await writeFile(join(tmpRepo, "added.txt"), "fresh\n");
    await git.add("added.txt");
    await writeFile(join(tmpRepo, "to-modify.txt"), "after\n");
    await git.add("to-modify.txt");
    await git.rm("to-delete.txt");
    await git.commit("multi");
    const head = (await git.revparse(["HEAD"])).trimEnd();
    const diff = await getDiff(tmpRepo, base, head);
    const sorted = [...diff.changed_files].sort((a, b) => a.path.localeCompare(b.path));
    expect(sorted).toEqual([
      { path: "added.txt", status: "added" },
      { path: "to-delete.txt", status: "deleted" },
      { path: "to-modify.txt", status: "modified" },
    ]);
  });

  it("throws Error('Not a git repository') for a non-git directory", async () => {
    let err: unknown;
    try {
      await getDiff(tmpRepo, "HEAD", "HEAD~1");
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("Not a git repository");
    expect((err as Error).message).not.toContain(tmpRepo);
  });

  it.skipIf(process.platform === "win32")(
    "throws 'Git executable not found in PATH. Install git first.' when git binary is missing",
    async () => {
      const { head } = await initRepoWithFiles(tmpRepo);
      vi.stubEnv("PATH", "/nonexistent");
      let err: unknown;
      try {
        await getDiff(tmpRepo, head, head === "" ? "HEAD" : `${head}~1`);
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe("Git executable not found in PATH. Install git first.");
      expect((err as Error).cause).toBeInstanceOf(Error);
    },
  );

  it("throws Error('Invalid ref') when an unknown ref is supplied", async () => {
    const { head } = await initRepoWithFiles(tmpRepo);
    let err: unknown;
    try {
      await getDiff(tmpRepo, "nonexistent-base-ref", head);
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("Invalid ref");
    expect((err as Error).cause).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(tmpRepo);
  });

  it("classifies a file replaced by a symlink (typechange) as 'modified'", async () => {
    // git reports this as `T`, and the path exists on both sides. Skipping the
    // entry used to drop the file from the diff altogether.
    const { head: base, git } = await initRepoWithFiles(tmpRepo, {
      "target.txt": "target\n",
      "link.txt": "a regular file\n",
    });
    await unlink(join(tmpRepo, "link.txt"));
    await symlink("target.txt", join(tmpRepo, "link.txt"));
    await git.add("link.txt");
    await git.commit("turn link.txt into a symlink");
    const head = (await git.revparse(["HEAD"])).trimEnd();
    expect(await git.raw(["diff", "--name-status", base, head])).toBe("T\tlink.txt\n");

    const diff = await getDiff(tmpRepo, base, head);
    expect(diff.changed_files).toEqual([{ path: "link.txt", status: "modified" }]);
  });

  it("classifies a symlink replaced by a regular file (typechange) as 'modified'", async () => {
    const { git } = await initRepoWithFiles(tmpRepo, { "target.txt": "target\n" });
    await symlink("target.txt", join(tmpRepo, "link.txt"));
    await git.add("link.txt");
    await git.commit("add a symlink");
    const base = (await git.revparse(["HEAD"])).trimEnd();
    await unlink(join(tmpRepo, "link.txt"));
    await writeFile(join(tmpRepo, "link.txt"), "now a regular file\n");
    await git.add("link.txt");
    await git.commit("turn link.txt into a regular file");
    const head = (await git.revparse(["HEAD"])).trimEnd();
    expect(await git.raw(["diff", "--name-status", base, head])).toBe("T\tlink.txt\n");

    const diff = await getDiff(tmpRepo, base, head);
    expect(diff.changed_files).toEqual([{ path: "link.txt", status: "modified" }]);
  });

  describe("message contract (exact match)", () => {
    it("Not a git repository / non-git directory", async () => {
      const dir = await mkdtemp(join(tmpdir(), "basou-diff-nongit-"));
      try {
        let err: unknown;
        try {
          await getDiff(dir, "HEAD", "HEAD~1");
        } catch (caught) {
          err = caught;
        }
        expect((err as Error).message).toBe("Not a git repository");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === "win32")(
      "Git executable not found in PATH. Install git first.",
      async () => {
        const { head } = await initRepoWithFiles(tmpRepo);
        vi.stubEnv("PATH", "/nonexistent");
        let err: unknown;
        try {
          await getDiff(tmpRepo, head, head);
        } catch (caught) {
          err = caught;
        }
        // baseRef === headRef short-circuits before any git call, so this
        // case constructs a divergent ref pair to force the spawn path.
        if (err === undefined) {
          try {
            await getDiff(tmpRepo, `${head}~1`, head);
          } catch (caught) {
            err = caught;
          }
        }
        expect((err as Error).message).toBe("Git executable not found in PATH. Install git first.");
      },
    );

    it("Invalid ref / unknown ref", async () => {
      const { head } = await initRepoWithFiles(tmpRepo);
      let err: unknown;
      try {
        await getDiff(tmpRepo, head, "no-such-ref");
      } catch (caught) {
        err = caught;
      }
      expect((err as Error).message).toBe("Invalid ref");
    });
  });
});

describe("getChangesSince", () => {
  it("answers with committed AND uncommitted work in one call", async () => {
    const { head, git } = await initRepoWithFiles(tmpRepo);
    // Committed after the base.
    await writeFile(join(tmpRepo, "committed.ts"), "export const a = 1;\n");
    await git.add("committed.ts");
    await git.commit("add committed.ts");
    // Left dirty after that commit.
    await writeFile(join(tmpRepo, "README.md"), "# edited\n");

    const changes = await getChangesSince(tmpRepo, head);
    expect(changes).toEqual(
      expect.arrayContaining([
        { path: "committed.ts", status: "added" },
        { path: "README.md", status: "modified" },
      ]),
    );
    expect(changes).toHaveLength(2);
  });

  it("classifies a file relative to the BASE, not to the last commit", async () => {
    const { head, git } = await initRepoWithFiles(tmpRepo);
    await writeFile(join(tmpRepo, "new.ts"), "export const a = 1;\n");
    await git.add("new.ts");
    await git.commit("add new.ts");
    // Changed again after being committed: still `added` as far as the base is
    // concerned, because it did not exist there.
    await writeFile(join(tmpRepo, "new.ts"), "export const a = 2;\n");

    expect(await getChangesSince(tmpRepo, head)).toEqual([{ path: "new.ts", status: "added" }]);
  });

  it("does not report untracked files (the caller unions them in)", async () => {
    const { head } = await initRepoWithFiles(tmpRepo);
    await writeFile(join(tmpRepo, "untracked.ts"), "export const a = 1;\n");
    expect(await getChangesSince(tmpRepo, head)).toEqual([]);
  });

  it("reports an uncommitted typechange in either direction as 'modified'", async () => {
    const { git } = await initRepoWithFiles(tmpRepo, {
      "target.txt": "target\n",
      "was-file.txt": "a regular file\n",
    });
    await symlink("target.txt", join(tmpRepo, "was-link.txt"));
    await git.add("was-link.txt");
    await git.commit("add a symlink");
    const base = (await git.revparse(["HEAD"])).trimEnd();

    // Neither change is staged: `git diff <base>` reads the working tree.
    await unlink(join(tmpRepo, "was-file.txt"));
    await symlink("target.txt", join(tmpRepo, "was-file.txt"));
    await unlink(join(tmpRepo, "was-link.txt"));
    await writeFile(join(tmpRepo, "was-link.txt"), "now a regular file\n");

    expect(await getChangesSince(tmpRepo, base, { detectRenames: false })).toEqual([
      { path: "was-file.txt", status: "modified" },
      { path: "was-link.txt", status: "modified" },
    ]);
  });

  it("throws the fixed 'Invalid ref' when the base no longer resolves", async () => {
    await initRepoWithFiles(tmpRepo);
    await expect(getChangesSince(tmpRepo, "0".repeat(40))).rejects.toThrow("Invalid ref");
  });

  it("throws the fixed 'Not a git repository' outside a repository", async () => {
    await expect(getChangesSince(tmpRepo, "HEAD")).rejects.toThrow("Not a git repository");
  });

  describe("detectRenames", () => {
    /** A committed file renamed in the index, with `diff.renames` set to `config`. */
    async function renamedSinceBase(config: string): Promise<string> {
      const body = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
      const { head, git } = await initRepoWithFiles(tmpRepo, { "guide.md": `${body}\n` });
      await git.addConfig("diff.renames", config);
      await git.mv("guide.md", "handbook.md");
      return head;
    }
    const paired = [{ path: "handbook.md", status: "renamed", old_path: "guide.md" }];
    const split = [
      { path: "guide.md", status: "deleted" },
      { path: "handbook.md", status: "added" },
    ];

    it("pairs a rename when true, whatever diff.renames says", async () => {
      const head = await renamedSinceBase("false");
      expect(await getChangesSince(tmpRepo, head, { detectRenames: true })).toEqual(paired);
    });

    it("splits a rename when false, whatever diff.renames says", async () => {
      const head = await renamedSinceBase("true");
      expect(await getChangesSince(tmpRepo, head, { detectRenames: false })).toEqual(split);
    });

    it.each([
      ["true", paired],
      ["false", split],
    ])("leaves it to diff.renames=%s when not given", async (config, expected) => {
      const head = await renamedSinceBase(config);
      expect(await getChangesSince(tmpRepo, head)).toEqual(expected);
    });
  });
});

describe("paths git would quote", () => {
  // Without `-z`, git renders each of these as a double-quoted, escaped string
  // (`"\346\227\245.md"`, `"has\"quote.txt"`, ...) that names no file on disk.
  const NAMES = [
    ["non-ASCII", "日本語.md"],
    ["a double quote", 'has"quote.txt'],
    ["a backslash", "back\\slash.txt"],
    ["a tab", "tab\there.txt"],
    ["a newline", "new\nline.txt"],
    ["a leading and a trailing space", " edged .txt "],
  ] as const;

  it.each(NAMES)(
    "getDiff returns a path with %s exactly as it is on disk",
    async (_label, name) => {
      const { head: base, git } = await initRepoWithFiles(tmpRepo);
      await writeFile(join(tmpRepo, name), "x\n");
      await git.add(name);
      await git.commit("add it");
      const head = (await git.revparse(["HEAD"])).trimEnd();

      const { changed_files } = await getDiff(tmpRepo, base, head);
      expect(changed_files).toEqual([{ path: name, status: "added" }]);
    },
  );

  it.each(NAMES)(
    "getChangesSince returns a path with %s exactly as it is on disk",
    async (_label, name) => {
      const { head: base, git } = await initRepoWithFiles(tmpRepo);
      await writeFile(join(tmpRepo, name), "x\n");
      await git.add(name);
      await git.commit("add it");

      expect(await getChangesSince(tmpRepo, base)).toEqual([{ path: name, status: "added" }]);
    },
  );

  it("keeps both halves of a rename between two such names, in the right order", async () => {
    const from = "日本語.md";
    const to = 'renamed "日本".md';
    const { git } = await initRepoWithFiles(tmpRepo, { [from]: "same body\n" });
    const base = (await git.revparse(["HEAD"])).trimEnd();
    await git.mv(from, to);
    await git.commit("rename it");
    const head = (await git.revparse(["HEAD"])).trimEnd();

    const { changed_files } = await getDiff(tmpRepo, base, head);
    expect(changed_files).toEqual([{ path: to, status: "renamed", old_path: from }]);
  });

  it("does not let one entry's fields leak into the next", async () => {
    // A rename (two paths) followed by ordinary entries (one path each): if the
    // parser took the wrong number of fields for the rename, every later path
    // would be shifted by one and read as a status. git orders entries by the
    // DESTINATION path, so the rename's target must sort first for anything to
    // follow it -- `a-renamed.txt` before `b.txt`.
    const { git } = await initRepoWithFiles(tmpRepo, {
      "a.txt": "a body that stays the same\n",
      "b.txt": "b\n",
    });
    const base = (await git.revparse(["HEAD"])).trimEnd();
    await git.mv("a.txt", "a-renamed.txt");
    await writeFile(join(tmpRepo, "b.txt"), "b changed\n");
    await writeFile(join(tmpRepo, "cé.txt"), "new\n");
    await git.add(["b.txt", "cé.txt"]);
    await git.commit("three kinds at once");
    const head = (await git.revparse(["HEAD"])).trimEnd();

    const raw = await git.raw(["diff", "--name-status", `${base}..${head}`]);
    expect(raw.split("\n")[0]).toMatch(/^R\d+\t/); // the rename really comes first
    const { changed_files } = await getDiff(tmpRepo, base, head);
    expect(changed_files).toEqual([
      { path: "a-renamed.txt", status: "renamed", old_path: "a.txt" },
      { path: "b.txt", status: "modified" },
      { path: "cé.txt", status: "added" },
    ]);
  });

  it("records a copy entry without shifting the ones after it", async () => {
    // basou never asks for copy detection, but an operator's `diff.renames =
    // copies` makes git emit `C<score>\0<from>\0<to>` -- two paths, like a
    // rename. Reading it as one path would turn every later path into a status.
    const body = "a body long enough for git to call the new file a copy of it\n".repeat(8);
    const { git } = await initRepoWithFiles(tmpRepo, { "orig.txt": body, "z.txt": "z\n" });
    await git.addConfig("diff.renames", "copies");
    const base = (await git.revparse(["HEAD"])).trimEnd();
    await writeFile(join(tmpRepo, "orig.txt"), `${body}one more line\n`);
    await writeFile(join(tmpRepo, "copy.txt"), body);
    await writeFile(join(tmpRepo, "z.txt"), "z changed\n");
    await git.add(["orig.txt", "copy.txt", "z.txt"]);
    await git.commit("copy, modify, modify");
    const head = (await git.revparse(["HEAD"])).trimEnd();

    const raw = await git.raw(["diff", "--name-status", `${base}..${head}`]);
    expect(raw).toMatch(/^C\d+\t/m); // the fixture really produces a copy entry
    const { changed_files } = await getDiff(tmpRepo, base, head);
    expect([...changed_files].sort((x, y) => (x.path < y.path ? -1 : 1))).toEqual([
      { path: "copy.txt", status: "added" },
      { path: "orig.txt", status: "modified" },
      { path: "z.txt", status: "modified" },
    ]);
  });

  it("reads a deletion of such a name", async () => {
    const name = "日本語.md";
    const { git } = await initRepoWithFiles(tmpRepo, { [name]: "x\n", "keep.txt": "k\n" });
    const base = (await git.revparse(["HEAD"])).trimEnd();
    await git.rm(name);
    await git.commit("remove it");
    const head = (await git.revparse(["HEAD"])).trimEnd();

    expect((await getDiff(tmpRepo, base, head)).changed_files).toEqual([
      { path: name, status: "deleted" },
    ]);
  });
});

describe("getChangesSince with an index copy", () => {
  // A tracked file whose content is unchanged but whose stat data no longer
  // matches the index: a porcelain `git diff` against the working tree
  // refreshes that entry and writes the index back, GIT_OPTIONAL_LOCKS=0 or
  // not -- the write the copy keeps off the repository's own index.
  async function staleStatIn(dir: string): Promise<void> {
    const past = new Date(Date.now() - 3_600_000);
    await utimes(join(dir, "same.txt"), past, past);
    await writeFile(join(dir, "edit.txt"), "after\n");
  }
  const files = { "same.txt": "same\n", "edit.txt": "before\n" };
  const readIndex = (path: string) => readFile(path);
  const scratch = () => join(tmpRepo, ".basou", "tmp", "git-index");

  it("without one, the diff writes the repository's index (what the fixture is for)", async () => {
    const { head } = await initRepoWithFiles(tmpRepo, files);
    await staleStatIn(tmpRepo);
    const index = join(tmpRepo, ".git", "index");
    const before = await readIndex(index);
    await getChangesSince(tmpRepo, head, { detectRenames: false });
    expect((await readIndex(index)).equals(before)).toBe(false);
  });

  it("leaves the repository's index byte for byte, answers the same, and removes the copy", async () => {
    const { head } = await initRepoWithFiles(tmpRepo, files);
    await staleStatIn(tmpRepo);
    const index = join(tmpRepo, ".git", "index");
    const before = await readIndex(index);
    const changes = await getChangesSince(tmpRepo, head, {
      detectRenames: false,
      indexScratchDir: scratch(),
    });
    expect(changes).toEqual([{ path: "edit.txt", status: "modified" }]);
    expect((await readIndex(index)).equals(before)).toBe(true);
    expect(await readdir(scratch())).toEqual([]);
    expect(await getChangesSince(tmpRepo, head, { detectRenames: false })).toEqual(changes);
  });

  it("copies a linked worktree's own index", async () => {
    const { head, git } = await initRepoWithFiles(tmpRepo, files);
    const worktree = `${tmpRepo}-linked`;
    try {
      await git.raw(["worktree", "add", "-q", "-b", "side", worktree]);
      // Staged in the worktree's own index only: the repository's main index
      // does not hold it, so a diff that read that one would not name it.
      await writeFile(join(worktree, "staged.txt"), "staged\n");
      await fixtureSimpleGit(worktree).add("staged.txt");
      await staleStatIn(worktree);
      const index = resolve(
        worktree,
        (await fixtureSimpleGit(worktree).raw(["rev-parse", "--git-path", "index"])).trim(),
      );
      const mainIndex = join(tmpRepo, ".git", "index");
      const [before, mainBefore] = [await readIndex(index), await readIndex(mainIndex)];
      const changes = await getChangesSince(worktree, head, {
        detectRenames: false,
        indexScratchDir: scratch(),
      });
      expect(changes).toEqual([
        { path: "edit.txt", status: "modified" },
        { path: "staged.txt", status: "added" },
      ]);
      expect((await readIndex(index)).equals(before)).toBe(true);
      expect((await readIndex(mainIndex)).equals(mainBefore)).toBe(true);
    } finally {
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it("writes nothing into the git directory of a repository that splits its index", async () => {
    // Reading a split index makes git freshen the shared index's mtime, as any
    // reader does; what the copy must not do is write one of its own there.
    const { head, git } = await initRepoWithFiles(tmpRepo, files);
    await git.addConfig("core.splitIndex", "true");
    // Every write of a split index starts a new shared index, which git puts in
    // the git directory: what writing the copy split would do.
    await git.addConfig("splitIndex.maxPercentChange", "0");
    await git.raw(["update-index", "--split-index"]);
    await staleStatIn(tmpRepo);
    const gitDir = join(tmpRepo, ".git");
    const contents = async () => {
      const names = (await readdir(gitDir)).sort();
      return Promise.all(
        names.map(async (n) =>
          (await lstat(join(gitDir, n))).isFile()
            ? `${n} ${(await readFile(join(gitDir, n))).toString("base64")}`
            : n,
        ),
      );
    };
    const before = await contents();
    expect(before.some((entry) => entry.startsWith("sharedindex."))).toBe(true);
    const changes = await getChangesSince(tmpRepo, head, {
      detectRenames: false,
      indexScratchDir: scratch(),
    });
    expect(changes).toEqual([{ path: "edit.txt", status: "modified" }]);
    expect(await contents()).toEqual(before);
  });

  it("makes no index in a repository that has none yet", async () => {
    await fixtureSimpleGit(tmpRepo, ["init.defaultBranch=main"]).init();
    await writeFile(join(tmpRepo, "new.txt"), "new\n");
    const emptyTree = await readEmptyTreeSha(tmpRepo);
    expect(await getChangesSince(tmpRepo, emptyTree, { indexScratchDir: scratch() })).toEqual([]);
    await expect(lstat(join(tmpRepo, ".git", "index"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(scratch())).toEqual([]);
  });

  it("fails as a diff failure when the copy cannot be made, leaving the index alone", async () => {
    const { head } = await initRepoWithFiles(tmpRepo, files);
    await staleStatIn(tmpRepo);
    const blocker = join(tmpRepo, "not-a-directory");
    await writeFile(blocker, "");
    const index = join(tmpRepo, ".git", "index");
    const before = await readIndex(index);
    await expect(
      getChangesSince(tmpRepo, head, { indexScratchDir: join(blocker, "git-index") }),
    ).rejects.toThrowError(/^Failed to compute git diff$/);
    expect((await readIndex(index)).equals(before)).toBe(true);
  });

  it("sees a file rewritten at the same length while git takes its entry as racily clean", async () => {
    // Git trusts an entry whose stat data matches the file, unless the entry
    // is as new as the index file itself; then it reads the content. Here the
    // file is rewritten at the same length and given back the time the entry
    // records, and the index carries that time too, as when all of it happens
    // in one second. Only the content tells the change, and git reads it only
    // if the copy keeps the index's time.
    const { head, git } = await initRepoWithFiles(tmpRepo, { "racy.txt": "aaaa\n" });
    // A file's ctime cannot be set back; leave git the times that can.
    await git.addConfig("core.trustctime", "false");
    const file = join(tmpRepo, "racy.txt");
    const then = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    await utimes(file, then, then);
    await git.raw(["update-index", "--refresh"]);
    await writeFile(file, "bbbb\n");
    await utimes(file, then, then);
    await utimes(join(tmpRepo, ".git", "index"), then, then);
    expect(
      await getChangesSince(tmpRepo, head, { detectRenames: false, indexScratchDir: scratch() }),
    ).toEqual([{ path: "racy.txt", status: "modified" }]);
  });

  it("removes the copies a process that is gone left behind, and their locks", async () => {
    const { head } = await initRepoWithFiles(tmpRepo, files);
    // A pid that ran and is gone, as a hook stopped mid-diff leaves one.
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    const left = `git-index-${gone}-${randomUUID()}`;
    await mkdir(scratch(), { recursive: true });
    await writeFile(join(scratch(), left), "index");
    await writeFile(join(scratch(), `${left}.lock`), "index");
    await getChangesSince(tmpRepo, head, { detectRenames: false, indexScratchDir: scratch() });
    expect(await readdir(scratch())).toEqual([]);
  });

  it("leaves a copy whose process still runs, and anything else in the directory", async () => {
    const { head } = await initRepoWithFiles(tmpRepo, files);
    const kept = [
      // This process's own: another diff of it may be reading it now.
      `git-index-${process.pid}-${randomUUID()}`,
      // Not a copy's name.
      `git-index-${process.pid}`,
      "observations",
      "notes.txt",
    ].sort();
    await mkdir(scratch(), { recursive: true });
    for (const name of kept) await writeFile(join(scratch(), name), "kept");
    await getChangesSince(tmpRepo, head, { detectRenames: false, indexScratchDir: scratch() });
    expect((await readdir(scratch())).sort()).toEqual(kept);
  });

  it("removes the copy when git fails, and says what failed", async () => {
    await initRepoWithFiles(tmpRepo, files);
    await expect(
      getChangesSince(tmpRepo, "no-such-ref", { indexScratchDir: scratch() }),
    ).rejects.toThrowError(/^Invalid ref$/);
    expect(await readdir(scratch())).toEqual([]);
  });
});
