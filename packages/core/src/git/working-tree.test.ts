import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SimpleGit, simpleGit } from "simple-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getStatusPaths,
  getUntrackedFiles,
  getWorkingTreeChanges,
  readEmptyTreeSha,
  readHeadSha,
} from "./working-tree.js";

const ENV_GLOBAL = process.platform === "win32" ? "\\\\.\\nul" : "/dev/null";
const ENV: NodeJS.ProcessEnv = {
  ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
  ...(process.env.HOME !== undefined ? { HOME: process.env.HOME } : {}),
  ...(process.env.USERPROFILE !== undefined ? { USERPROFILE: process.env.USERPROFILE } : {}),
  GIT_CONFIG_GLOBAL: ENV_GLOBAL,
  GIT_CONFIG_SYSTEM: ENV_GLOBAL,
};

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
  tmpRepo = await mkdtemp(join(tmpdir(), "basou-worktree-test-"));
});

afterEach(async () => {
  await rm(tmpRepo, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function initRepo(
  dir: string,
  files: Record<string, string> = { "README.md": "# init\n" },
): Promise<{ head: string; git: SimpleGit }> {
  const git = fixtureSimpleGit(dir, ["init.defaultBranch=main"]);
  await git.init();
  await git.addConfig("user.email", "test@example.com");
  await git.addConfig("user.name", "test");
  for (const [path, body] of Object.entries(files)) {
    await writeFile(join(dir, path), body);
    await git.add(path);
  }
  await git.commit("initial");
  return { head: (await git.revparse(["HEAD"])).trimEnd(), git };
}

describe("getWorkingTreeChanges", () => {
  it("returns nothing for a clean tree", async () => {
    await initRepo(tmpRepo);
    expect(await getWorkingTreeChanges(tmpRepo)).toEqual([]);
  });

  it("reports an untracked file as added", async () => {
    await initRepo(tmpRepo);
    await writeFile(join(tmpRepo, "new.ts"), "export const a = 1;\n");
    expect(await getWorkingTreeChanges(tmpRepo)).toEqual([{ path: "new.ts", status: "added" }]);
  });

  it("reports an uncommitted edit as modified", async () => {
    await initRepo(tmpRepo);
    await writeFile(join(tmpRepo, "README.md"), "# changed\n");
    expect(await getWorkingTreeChanges(tmpRepo)).toEqual([
      { path: "README.md", status: "modified" },
    ]);
  });

  it("reports a removed file as deleted", async () => {
    await initRepo(tmpRepo);
    await unlink(join(tmpRepo, "README.md"));
    expect(await getWorkingTreeChanges(tmpRepo)).toEqual([
      { path: "README.md", status: "deleted" },
    ]);
  });

  it("reports a typechange as modified, staged or not, as getDiff does", async () => {
    const { git } = await initRepo(tmpRepo, {
      "staged.txt": "a regular file\n",
      "unstaged.txt": "a regular file\n",
    });
    for (const name of ["staged.txt", "unstaged.txt"]) {
      await unlink(join(tmpRepo, name));
      await symlink("README.md", join(tmpRepo, name));
    }
    await git.add("staged.txt");
    expect(await getWorkingTreeChanges(tmpRepo)).toEqual([
      { path: "staged.txt", status: "modified" },
      { path: "unstaged.txt", status: "modified" },
    ]);
  });

  it("classifies a typechange by the other column when it says added, renamed or deleted", async () => {
    const { git } = await initRepo(tmpRepo, {
      "deleted.txt": "a regular file\n",
      "old-name.txt": "a regular file\n",
    });
    // AT: added to the index, then the working copy became a symlink.
    await writeFile(join(tmpRepo, "added.txt"), "new\n");
    await git.add("added.txt");
    await unlink(join(tmpRepo, "added.txt"));
    await symlink("README.md", join(tmpRepo, "added.txt"));
    // TD: a staged typechange whose working copy was then deleted.
    await unlink(join(tmpRepo, "deleted.txt"));
    await symlink("README.md", join(tmpRepo, "deleted.txt"));
    await git.add("deleted.txt");
    await unlink(join(tmpRepo, "deleted.txt"));
    // RT: renamed in the index, then the working copy became a symlink.
    await git.mv("old-name.txt", "new-name.txt");
    await unlink(join(tmpRepo, "new-name.txt"));
    await symlink("README.md", join(tmpRepo, "new-name.txt"));

    const porcelain = await git.raw(["status", "--porcelain"]);
    expect(porcelain.split("\n").filter(Boolean).sort()).toEqual([
      "AT added.txt",
      "RT old-name.txt -> new-name.txt",
      "TD deleted.txt",
    ]);
    expect(await getWorkingTreeChanges(tmpRepo)).toEqual([
      { path: "added.txt", status: "added" },
      { path: "deleted.txt", status: "deleted" },
      { path: "new-name.txt", status: "renamed", old_path: "old-name.txt" },
    ]);
  });

  it("reports a staged rename once, with its previous path", async () => {
    const { git } = await initRepo(tmpRepo);
    await git.mv("README.md", "DOCS.md");
    expect(await getWorkingTreeChanges(tmpRepo)).toEqual([
      { path: "DOCS.md", status: "renamed", old_path: "README.md" },
    ]);
  });

  it("omits ignored files, so a build tree never enters a session's file list", async () => {
    await initRepo(tmpRepo, { ".gitignore": "dist/\n" });
    await mkdir(join(tmpRepo, "dist"));
    await writeFile(join(tmpRepo, "dist", "index.js"), "// built\n");
    await writeFile(join(tmpRepo, "kept.ts"), "export const a = 1;\n");
    expect(await getWorkingTreeChanges(tmpRepo)).toEqual([{ path: "kept.ts", status: "added" }]);
  });

  it("throws the fixed 'Not a git repository' outside a repository", async () => {
    await expect(getWorkingTreeChanges(tmpRepo)).rejects.toThrow("Not a git repository");
  });
});

describe("readHeadSha", () => {
  it("returns HEAD's sha", async () => {
    const { head } = await initRepo(tmpRepo);
    expect(await readHeadSha(tmpRepo)).toBe(head);
  });

  it("returns null on an unborn branch rather than treating it as a failure", async () => {
    const git = fixtureSimpleGit(tmpRepo, ["init.defaultBranch=main"]);
    await git.init();
    expect(await readHeadSha(tmpRepo)).toBeNull();
  });

  it("throws the fixed 'Not a git repository' outside a repository", async () => {
    await expect(readHeadSha(tmpRepo)).rejects.toThrow("Not a git repository");
  });
});

describe("getUntrackedFiles", () => {
  it("names each file inside an untracked directory, not the directory", async () => {
    await initRepo(tmpRepo);
    await mkdir(join(tmpRepo, "newdir"));
    await writeFile(join(tmpRepo, "newdir", "x.ts"), "export const x = 1;\n");
    expect(await getUntrackedFiles(tmpRepo)).toEqual([{ path: "newdir/x.ts", status: "added" }]);
  });

  it("drops an untracked nested repository, which git can only name as a directory", async () => {
    await initRepo(tmpRepo);
    const nested = join(tmpRepo, "nested");
    await mkdir(nested);
    await initRepo(nested);
    await writeFile(join(tmpRepo, "mine.ts"), "export const a = 1;\n");
    expect(await getUntrackedFiles(tmpRepo)).toEqual([{ path: "mine.ts", status: "added" }]);
  });

  it("returns a non-ASCII path unquoted, as `git status` reports it", async () => {
    await initRepo(tmpRepo);
    const name = "\u65e5\u672c\u8a9e.md";
    await writeFile(join(tmpRepo, name), "x\n");
    expect(await getUntrackedFiles(tmpRepo)).toEqual([{ path: name, status: "added" }]);
  });

  it("omits tracked and ignored files", async () => {
    await initRepo(tmpRepo, { ".gitignore": "ignored.ts\n", "README.md": "# init\n" });
    await writeFile(join(tmpRepo, "ignored.ts"), "export const a = 1;\n");
    // A tracked file, edited: it belongs to the diff pass, not to this one.
    await writeFile(join(tmpRepo, "README.md"), "# edited\n");
    expect(await getUntrackedFiles(tmpRepo)).toEqual([]);
  });

  it("throws the fixed 'Not a git repository' outside a repository", async () => {
    await expect(getUntrackedFiles(tmpRepo)).rejects.toThrow("Not a git repository");
  });

  it("does not read the global config the caller's GIT_CONFIG_GLOBAL names", async () => {
    // simple-git leaves the variable out of the git it runs, so the excludes
    // file that config names does not hide the file.
    await initRepo(tmpRepo);
    const name = "basou-config-probe.ts";
    await writeFile(join(tmpRepo, name), "export const a = 1;\n");
    const elsewhere = await mkdtemp(join(tmpdir(), "basou-worktree-config-"));
    const saved = process.env.GIT_CONFIG_GLOBAL;
    try {
      await writeFile(join(elsewhere, "excludes"), `${name}\n`);
      await writeFile(
        join(elsewhere, "config"),
        `[core]\n\texcludesFile = ${join(elsewhere, "excludes").replaceAll("\\", "/")}\n`,
      );
      process.env.GIT_CONFIG_GLOBAL = join(elsewhere, "config");
      expect(await getUntrackedFiles(tmpRepo)).toEqual([{ path: name, status: "added" }]);
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = saved;
      await rm(elsewhere, { recursive: true, force: true });
    }
  });
});

describe("the git simple-git runs", () => {
  it.skipIf(process.platform === "win32")(
    "refuses abbreviated long options, and the programs git starts inherit that",
    async () => {
      // A clean filter git runs to tell whether a file whose stat changed
      // changed, recording what it sees of the variable.
      await initRepo(tmpRepo, { ".gitattributes": "a.txt filter=probe\n", "a.txt": "x\n" });
      const elsewhere = await mkdtemp(join(tmpdir(), "basou-worktree-probe-"));
      try {
        const seen = join(elsewhere, "seen");
        // Written into .git/config directly: simple-git refuses to configure
        // a filter without an unsafe opt-in. (A ';' would start a comment.)
        await appendFile(
          join(tmpRepo, ".git", "config"),
          `[filter "probe"]\n\tclean = printf %s \\"$GIT_TEST_DISALLOW_ABBREVIATED_OPTIONS\\" > '${seen}' && cat\n`,
        );
        const later = new Date(Date.now() + 60_000);
        await utimes(join(tmpRepo, "a.txt"), later, later);
        expect(await getWorkingTreeChanges(tmpRepo)).toEqual([]);
        expect(await readFile(seen, "utf8")).toBe("true");
      } finally {
        await rm(elsewhere, { recursive: true, force: true });
      }
    },
  );
});

describe("the index the git simple-git runs reads", () => {
  // A tracked file whose content is unchanged but whose stat data no longer
  // matches the index: a `git status` that may take the lock refreshes that
  // entry and writes the index back.
  async function repoWithStaleStat(): Promise<SimpleGit> {
    const { git } = await initRepo(tmpRepo, { "same.txt": "same\n", "edit.txt": "before\n" });
    const past = new Date(Date.now() - 3_600_000);
    await utimes(join(tmpRepo, "same.txt"), past, past);
    await writeFile(join(tmpRepo, "edit.txt"), "after\n");
    return git;
  }
  const readIndex = () => readFile(join(tmpRepo, ".git", "index"));

  it("is written by a plain git status here (what the fixture is for)", async () => {
    const git = await repoWithStaleStat();
    const before = await readIndex();
    await git.status();
    expect((await readIndex()).equals(before)).toBe(false);
  });

  it("is left byte for byte by the working-tree readings", async () => {
    await repoWithStaleStat();
    const before = await readIndex();
    expect(await getWorkingTreeChanges(tmpRepo)).toEqual([
      { path: "edit.txt", status: "modified" },
    ]);
    expect(await getStatusPaths(tmpRepo)).toEqual(["edit.txt"]);
    expect((await readIndex()).equals(before)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "is read with GIT_OPTIONAL_LOCKS=0, which the programs git starts inherit",
    async () => {
      await initRepo(tmpRepo, { ".gitattributes": "a.txt filter=probe\n", "a.txt": "x\n" });
      const elsewhere = await mkdtemp(join(tmpdir(), "basou-worktree-probe-"));
      try {
        const seen = join(elsewhere, "seen");
        await appendFile(
          join(tmpRepo, ".git", "config"),
          `[filter "probe"]\n\tclean = printf %s \\"$GIT_OPTIONAL_LOCKS\\" > '${seen}' && cat\n`,
        );
        const later = new Date(Date.now() + 60_000);
        await utimes(join(tmpRepo, "a.txt"), later, later);
        expect(await getWorkingTreeChanges(tmpRepo)).toEqual([]);
        expect(await readFile(seen, "utf8")).toBe("0");
      } finally {
        await rm(elsewhere, { recursive: true, force: true });
      }
    },
  );

  it("is the repository's own whatever GIT_* or EDITOR variables the caller has set", async () => {
    await repoWithStaleStat();
    // Each would make git read another index or repository if it got through,
    // and simple-git refuses to run when one is passed explicitly.
    vi.stubEnv("GIT_INDEX_FILE", join(tmpRepo, "no-such-index"));
    vi.stubEnv("GIT_DIR", join(tmpRepo, "no-such-git-dir"));
    vi.stubEnv("git_work_tree", join(tmpRepo, "no-such-tree"));
    vi.stubEnv("EDITOR", "false");
    vi.stubEnv("PAGER", "false");
    expect(await readHeadSha(tmpRepo)).toMatch(/^[0-9a-f]{40}$/);
    expect(await getWorkingTreeChanges(tmpRepo)).toEqual([
      { path: "edit.txt", status: "modified" },
    ]);
  });

  // Every variable simple-git guards beyond GIT_*, one at a time: one that got
  // through would make simple-git refuse every git command basou runs.
  it.each(["EDITOR", "VISUAL", "PAGER", "PREFIX", "SSH_ASKPASS"])(
    "runs git when the caller has set %s",
    async (key) => {
      await repoWithStaleStat();
      vi.stubEnv(key, "false");
      expect(await getWorkingTreeChanges(tmpRepo)).toEqual([
        { path: "edit.txt", status: "modified" },
      ]);
    },
  );
});

describe("readEmptyTreeSha", () => {
  it("returns a base that diffs a repository's entire content as new", async () => {
    const { git } = await initRepo(tmpRepo);
    const empty = await readEmptyTreeSha(tmpRepo);
    // Computed, not hard-coded: a sha-256 repository has a different value.
    expect(empty).toMatch(/^[0-9a-f]{40,64}$/);
    const listed = await git.raw(["diff", "--name-only", empty]);
    expect(listed.trim()).toBe("README.md");
  });
});
