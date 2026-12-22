import { execFile, spawnSync } from "node:child_process";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { basouPaths, createManifest, ensureBasouDirectory, writeManifest } from "@basou/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rewriteRegistry } from "../lib/portfolio-registry.js";
import { doRunPortfolioAdd, doRunPortfolioRemove, runPortfolioCommand } from "./portfolio.js";

const execFileAsync = promisify(execFile);
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };
const IDS = [
  "ws_01HXABCDEF1234567890ABCDEF",
  "ws_01HXABCDEF1234567890ABCDEG",
  "ws_01HXABCDEF1234567890ABCDEH",
] as const;

let dir: string;
let configPath: string;
let logs: string[];

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "basou-registry-")));
  configPath = join(dir, "home", ".basou", "portfolio.yaml");
  logs = [];
  vi.spyOn(console, "log").mockImplementation((m: string) => void logs.push(m));
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = 0;
  await rm(dir, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", ["-c", "init.defaultBranch=main", ...args], { cwd, env: ENV });
}

/** A git repository; with an `id`, holding a workspace that declares `sourceRoots`. */
async function repo(
  name: string,
  id?: (typeof IDS)[number],
  sourceRoots?: string[],
): Promise<string> {
  const root = join(dir, name);
  await mkdir(root, { recursive: true });
  await git(root, "init", "-q");
  await git(root, "config", "user.email", "own@example.com");
  await git(root, "config", "user.name", "own");
  if (id !== undefined) {
    await writeManifest(
      await ensureBasouDirectory(root),
      createManifest({
        workspaceName: name,
        workspaceId: id,
        now: new Date("2026-05-09T03:00:00.000Z"),
        ...(sourceRoots !== undefined ? { sourceRoots } : {}),
      }),
    );
  }
  return root;
}

const add = (path?: string, extra: { label?: string; cwd?: string } = {}) =>
  doRunPortfolioAdd(path, extra.label !== undefined ? { label: extra.label } : {}, {
    configPath,
    cwd: extra.cwd ?? dir,
  });
const remove = (path?: string) => doRunPortfolioRemove(path, { configPath, cwd: dir });
const registry = () => readFile(configPath, "utf8");
const absent = (p: string) =>
  access(p).then(
    () => false,
    () => true,
  );

describe("basou portfolio add", () => {
  it("creates the registry with the absolute path, and says what registering hands over", async () => {
    const a = await repo("a", IDS[0], [".", "../outside", "."]);
    await mkdir(join(dir, "outside"));
    expect(await add("a", { label: "alpha" })).toEqual({
      status: "added",
      path: a,
      label: "alpha",
    });
    expect(await registry()).toBe(`version: 1\nworkspaces:\n  - path: ${a}\n    label: alpha\n`);
    expect(logs.join("\n")).toContain(`Registered ${a}`);
    expect(logs.join("\n")).toContain(`  - ${join(dir, "outside")}`);
    expect(logs.join("\n")).not.toContain("now withheld");
    expect(logs.join("\n")).not.toContain("user.email");
  });

  it("appends to a registry, keeping its comments, and says other positions withhold this name", async () => {
    const a = await repo("a", IDS[0]);
    const b = await repo("b", IDS[1]);
    await add(a);
    await writeFile(configPath, `# mine\n${await registry()}`);
    await add(undefined, { cwd: b });
    expect(await registry()).toBe(
      `# mine\nversion: 1\nworkspaces:\n  - path: ${a}\n  - path: ${b}\n`,
    );
    expect(logs.at(-1)).toContain("now withheld");
  });

  it("writes nothing when the same folder is registered, by any spelling", async () => {
    const a = await repo("a", IDS[0]);
    await symlink(a, join(dir, "alias"));
    await add(a);
    const before = await registry();
    expect(await add("alias")).toEqual({ status: "already_registered", path: a });
    expect(await registry()).toBe(before);
  });

  it("shows the sign of a manifest committed by someone else, without either address", async () => {
    const a = await repo("a", IDS[0]);
    await git(a, "add", "-f", ".basou/manifest.yaml");
    await git(a, "commit", "-qm", "x", "--author", "Other <other@example.com>");
    await add(a);
    expect(logs.join("\n")).toContain("has an author other than this machine's git user.email");
    expect(logs.join("\n")).not.toContain("@example.com");
  });

  it("judges that sign by the first commit that added it, whatever the case of the address", async () => {
    const a = await repo("a", IDS[0]);
    await git(a, "add", "-f", ".basou/manifest.yaml");
    await git(a, "commit", "-qm", "x", "--author", "Own <OWN@Example.com>");
    await git(a, "rm", "-q", "--cached", ".basou/manifest.yaml");
    await git(a, "commit", "-qm", "y");
    await git(a, "add", "-f", ".basou/manifest.yaml");
    await git(a, "commit", "-qm", "z", "--author", "Other <other@example.com>");
    await add(a);
    expect(logs.join("\n")).not.toContain("user.email");
  });

  it("does not list a source root inside the repository as outside it", async () => {
    const a = await repo("a", IDS[0], [".", "packages/x"]);
    await mkdir(join(a, "packages", "x"), { recursive: true });
    await add(a);
    expect(logs.join("\n")).not.toContain("outside its repository");
  });

  /** Assert `add(path)` is refused with `message` and the registry is not touched. */
  async function refused(path: string, message: string): Promise<void> {
    const before = (await absent(configPath)) ? null : await registry();
    await expect(add(path)).rejects.toThrow(message);
    expect((await absent(configPath)) ? null : await registry()).toBe(before);
  }

  it("refuses a linked worktree", async () => {
    const a = await repo("a", IDS[0]);
    await git(a, "add", "-f", ".basou/manifest.yaml");
    await git(a, "commit", "-qm", "x");
    await git(a, "worktree", "add", "-q", join(dir, "tree"));
    await refused("tree", "linked git worktree");
  });

  it("refuses a copy of a registered workspace", async () => {
    await add(await repo("a", IDS[0]));
    await repo("copy", IDS[0]);
    await refused("copy", "same workspace.id");
  });

  it("refuses a repository another registered workspace declares", async () => {
    await add(await repo("a", IDS[0], [".", "../member"]));
    await repo("member", IDS[1]);
    await refused("member", "declares this repository as a source root");
  });

  it("refuses what is not the top folder of a repository holding a store basou laid out", async () => {
    await mkdir(join(dir, "plain"));
    await refused("plain", "Not a git repository");
    await refused("absent", "does not exist");
    const a = await repo("a", IDS[0]);
    await mkdir(join(a, "sub"));
    await refused("a/sub", "Not the top folder");
    await repo("bare");
    await refused("bare", "run 'basou init' first");
    const linked = await repo("linked");
    await symlink(basouPaths(a).root, join(linked, ".basou"));
    await refused("linked", "not a plain directory");
    const manifest = basouPaths(a).files.manifest;
    await rename(manifest, join(dir, "elsewhere.yaml"));
    await refused("a", "no manifest");
    await symlink(join(dir, "elsewhere.yaml"), manifest);
    await refused("a", "not a plain file");
    await rm(manifest);
    await writeFile(manifest, "not: a manifest\n");
    await refused("a", "could not be read");
  });

  it("refuses a path or a label the registry could not hold as typed", async () => {
    const a = await repo("a", IDS[0]);
    await refused(`${a} `, "whitespace");
    await refused(`${a}\n`, "control character");
    await expect(add(a, { label: " " })).rejects.toThrow("must not be empty");
    for (const label of ["a\nb", "a\u009b31mb"]) {
      await expect(add(a, { label })).rejects.toThrow("control character");
    }
    expect(await absent(configPath)).toBe(true);
  });

  it("refuses an empty path rather than taking the current directory for it", async () => {
    const a = await repo("a", IDS[0]);
    await expect(add("", { cwd: a })).rejects.toThrow("The path is empty");
    expect(await absent(configPath)).toBe(true);
  });

  it("refuses a folder whose own name it could not hold, reached by a link or as the current directory", async () => {
    const odd = await repo("t\tab", IDS[0]);
    await symlink(odd, join(dir, "link"));
    await expect(add("link")).rejects.toThrow("control character");
    await expect(add(undefined, { cwd: odd })).rejects.toThrow("control character");
    const spaced = await repo("spaced ", IDS[1]);
    await expect(add(undefined, { cwd: spaced })).rejects.toThrow("whitespace");
    expect(await absent(configPath)).toBe(true);
  });

  it("refuses to rewrite a registry it cannot read, or one that is a link", async () => {
    const a = await repo("a", IDS[0]);
    await mkdir(join(dir, "home", ".basou"), { recursive: true });
    for (const text of ["version: 2\nworkspaces:\n  - path: /x\n", "workspaces:\n", ""]) {
      await writeFile(configPath, text);
      await refused(a, "could not be read");
    }
    const target = join(dir, "real.yaml");
    await writeFile(target, "workspaces:\n  - path: /x\n");
    await rm(configPath);
    await symlink(target, configPath);
    await refused(a, "is a symlink");
    expect((await lstat(configPath)).isSymbolicLink()).toBe(true);
  });
});

describe("basou portfolio remove", () => {
  it("takes one off by any spelling, and one whose folder is gone by its path", async () => {
    const a = await repo("a", IDS[0]);
    const b = await repo("b", IDS[1]);
    const c = await repo("c", IDS[2]);
    for (const path of [a, b, c]) await add(path);
    await symlink(a, join(dir, "alias"));
    expect(await remove("alias")).toEqual({ removed: a, registryRemoved: false });
    await rm(b, { recursive: true });
    await remove(b);
    expect(await registry()).toBe(`version: 1\nworkspaces:\n  - path: ${c}\n`);
  });

  it("removes the file with the last entry", async () => {
    const a = await repo("a", IDS[0]);
    await add(a);
    expect(await remove(a)).toEqual({ removed: a, registryRemoved: true });
    expect(await absent(configPath)).toBe(true);
  });

  it("refuses a path that is not registered, and none at all", async () => {
    await add(await repo("a", IDS[0]));
    const before = await registry();
    await expect(remove("b")).rejects.toThrow("not registered");
    await expect(remove()).rejects.toThrow("basou portfolio remove <path>");
    await expect(doRunPortfolioRemove("", { configPath, cwd: join(dir, "a") })).rejects.toThrow(
      "The path is empty",
    );
    expect(await registry()).toBe(before);
  });

  it("says none is registered when there is no registry", async () => {
    await expect(remove("a")).rejects.toThrow(
      "There is no ~/.basou/portfolio.yaml: no workspace is registered.",
    );
  });

  it("takes off a path with a control character, registered by hand, and shows it escaped", async () => {
    await mkdir(join(dir, "home", ".basou"), { recursive: true });
    const odd = join(dir, "t\tab");
    await writeFile(configPath, `workspaces:\n  - path: ${JSON.stringify(odd)}\n  - path: /keep\n`);
    expect(await remove(odd)).toEqual({ removed: odd, registryRemoved: false });
    expect(await registry()).toBe("workspaces:\n  - path: /keep\n");
    expect(logs.at(-1)).toContain(`Removed ${join(dir, "t\\tab")} from`);
  });

  it("expands a leading ~", async () => {
    vi.stubEnv("HOME", dir);
    try {
      const a = await repo("a", IDS[0]);
      await add(a);
      expect(await remove("~/a")).toEqual({ removed: a, registryRemoved: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("rewriteRegistry", () => {
  it("abandons the write when the file changed while it was being edited", async () => {
    await add(await repo("a", IDS[0]));
    const { writeFileSync } = await import("node:fs");
    await expect(
      rewriteRegistry(configPath, await registry(), () => {
        writeFileSync(configPath, "theirs\n");
        return "ours\n";
      }),
    ).rejects.toThrow("changed while basou was editing it");
    expect(await registry()).toBe("theirs\n");
  });

  it("abandons the write when the file is not the one the change was judged against", async () => {
    await add(await repo("a", IDS[0]));
    const before = await registry();
    await expect(rewriteRegistry(configPath, null, () => "ours\n")).rejects.toThrow(
      "changed while basou was editing it",
    );
    expect(await registry()).toBe(before);
  });

  it("never reports an entry registered that a command run at once dropped", async () => {
    const all = [await repo("a", IDS[0]), await repo("b", IDS[1]), await repo("c", IDS[2])];
    for (let round = 0; round < 5; round += 1) {
      const outcomes = await Promise.allSettled(all.map((path) => add(path)));
      const added = all.filter((_, i) => outcomes[i]?.status === "fulfilled");
      expect(added.length).toBeGreaterThan(0);
      const text = await registry();
      for (const path of added) expect(text).toContain(`  - path: ${path}\n`);
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") {
          expect(String(outcome.reason)).toMatch(/Another basou command is changing|changed while/);
        }
      }
      await rm(configPath);
    }
  });

  it("is refused while another command holds the lock, and takes over one a dead command left", async () => {
    const a = await repo("a", IDS[0]);
    const lock = `${configPath}.lock`;
    await mkdir(join(dir, "home", ".basou"), { recursive: true });
    const holder = (pid: number | undefined) =>
      writeFile(lock, JSON.stringify({ pid, acquired_at: new Date().toISOString() }));
    await holder(process.pid);
    await expect(add(a)).rejects.toThrow(
      "Another basou command is changing ~/.basou/portfolio.yaml; nothing was written.",
    );
    expect(await absent(configPath)).toBe(true);
    await holder(spawnSync(process.execPath, ["-e", ""]).pid);
    expect(await add(a)).toMatchObject({ status: "added" });
    expect(await absent(lock)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)(
    "says the operator runs it where the process may not write",
    async () => {
      await add(await repo("a", IDS[0]));
      const b = await repo("b", IDS[1]);
      const before = await registry();
      const home = join(dir, "home", ".basou");
      await chmod(home, 0o500);
      try {
        await expect(add(b)).rejects.toThrow(
          "Cannot write ~/.basou/portfolio.yaml from here (not permitted); the operator runs this command in their own terminal.",
        );
      } finally {
        await chmod(home, 0o700);
      }
      expect(await registry()).toBe(before);
    },
  );
});

describe("the portfolio command surface around add and remove", () => {
  it("refuses options and arguments that do not belong, with exit 1 and nothing written", async () => {
    const a = await repo("a", IDS[0]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [action, options, path] of [
      ["add", { json: true }, a],
      ["remove", { label: "x" }, a],
      ["list", {}, a],
      [undefined, { label: "x" }, undefined],
      ["remove", {}, undefined],
    ] as const) {
      process.exitCode = 0;
      err.mockClear();
      await runPortfolioCommand(action, options, { configPath, cwd: dir }, path);
      expect(process.exitCode).toBe(1);
      expect(err).toHaveBeenCalledTimes(1);
    }
    expect(await absent(configPath)).toBe(true);
    expect(logs).toEqual([]);
  });
});
