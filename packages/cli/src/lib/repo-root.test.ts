import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { basouPaths, createManifest, ensureBasouDirectory, writeManifest } from "@basou/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveBasouRootForCommand,
  resolveMemberToMaster,
  resolveRepositoryRootInPlace,
} from "./repo-root.js";

const execFileAsync = promisify(execFile);
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };
const NOW = new Date("2026-05-10T00:00:00.000Z");

let parent: string;

beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), "basou-repo-root-"));
});

afterEach(async () => {
  await rm(parent, { recursive: true, force: true });
  process.exitCode = 0;
  vi.restoreAllMocks();
});

/** A git repo at `<parent>/<name>`. */
async function gitRepo(name: string): Promise<string> {
  const dir = join(parent, name);
  await execFileAsync("git", ["-c", "init.defaultBranch=main", "init", dir], { env: ENV });
  return dir;
}

/** A git repo that also owns a `.basou/` store with the given source_roots. */
async function master(name: string, sourceRoots: string[]): Promise<string> {
  const dir = await gitRepo(name);
  const paths = await ensureBasouDirectory(dir);
  const base = createManifest({ workspaceName: name, now: NOW });
  await writeManifest(paths, { ...base, import: { source_roots: sourceRoots } });
  return dir;
}

/** A git repo with a `.basou/` whose manifest is present but schema-invalid. */
async function corruptMaster(name: string): Promise<string> {
  const dir = await gitRepo(name);
  const paths = await ensureBasouDirectory(dir);
  await writeFile(paths.files.manifest, "not_a: valid manifest\n", "utf8");
  return dir;
}

/** Write a portfolio registry naming `masters` (absolute paths) and return its path. */
async function portfolio(masters: { dir: string; label?: string }[]): Promise<string> {
  const lines = ["version: 1", "workspaces:"];
  for (const m of masters) {
    lines.push(`  - path: ${m.dir}`);
    if (m.label !== undefined) lines.push(`    label: ${m.label}`);
  }
  const p = join(parent, `portfolio-${masters.map((m) => m.label ?? "x").join("-")}.yaml`);
  await writeFile(p, `${lines.join("\n")}\n`, "utf8");
  return p;
}

describe("resolveMemberToMaster", () => {
  it("returns the single master that declares the repo in source_roots", async () => {
    const m = await master("planning", [".", "../blog"]);
    const member = await gitRepo("blog");
    const cfg = await portfolio([{ dir: m, label: "personal" }]);

    const found = await resolveMemberToMaster(member, cfg);
    expect(found?.root).toBe(await realpath(m));
    expect(found?.label).toBe("personal");
  });

  it("returns undefined when no master declares the repo", async () => {
    await master("planning", [".", "../blog"]);
    const unrelated = await gitRepo("unrelated");
    const cfg = await portfolio([{ dir: join(parent, "planning"), label: "personal" }]);

    expect(await resolveMemberToMaster(unrelated, cfg)).toBeUndefined();
  });

  it("a master never claims itself via its own '.' source root", async () => {
    const m = await master("planning", [".", "../blog"]);
    const cfg = await portfolio([{ dir: m, label: "personal" }]);

    expect(await resolveMemberToMaster(m, cfg)).toBeUndefined();
  });

  it("throws on ambiguity when two masters declare the same repo", async () => {
    const m1 = await master("planning-a", [".", "../blog"]);
    const m2 = await master("planning-b", [".", "../blog"]);
    await gitRepo("blog");
    const member = join(parent, "blog");
    const cfg = await portfolio([
      { dir: m1, label: "a" },
      { dir: m2, label: "b" },
    ]);

    const rejection = resolveMemberToMaster(member, cfg);
    await expect(rejection).rejects.toThrow(
      /declared as a source root by 2 registered workspaces\./,
    );
    // No other workspace's name: the hooks resolve through here as well.
    await expect(rejection).rejects.not.toThrow(/\ba\b.*\bb\b/);
  });

  it("returns undefined when the portfolio registry is absent", async () => {
    const member = await gitRepo("blog");
    expect(await resolveMemberToMaster(member, join(parent, "nope.yaml"))).toBeUndefined();
  });

  it("skips a stale registry entry with no .basou store", async () => {
    // master-good claims the blog; master-bad is registered but uninitialized.
    const good = await master("good", [".", "../blog"]);
    await gitRepo("bad"); // git repo, but no .basou store
    const member = await gitRepo("blog");
    const cfg = await portfolio([
      { dir: join(parent, "bad"), label: "bad" },
      { dir: good, label: "good" },
    ]);

    const found = await resolveMemberToMaster(member, cfg);
    expect(found?.root).toBe(await realpath(good));
    expect(found?.label).toBe("good");
  });

  it("collapses the same master registered twice (a symlink alias) to a single redirect", async () => {
    const m = await master("planning", [".", "../blog"]);
    await symlink(m, join(parent, "planning-alias")); // a second spelling of the SAME master
    const member = await gitRepo("blog");
    // loadPortfolioConfig de-dupes only lexically, so both spellings survive.
    const cfg = await portfolio([
      { dir: m, label: "real" },
      { dir: join(parent, "planning-alias"), label: "alias" },
    ]);

    const found = await resolveMemberToMaster(member, cfg);
    expect(found?.root).toBe(await realpath(m)); // one claimant, not a false ambiguity
    expect(found?.label).toBe("real"); // first spelling's label wins
  });

  it("warns and returns undefined for a present-but-malformed registry", async () => {
    const member = await gitRepo("blog");
    const bad = join(parent, "bad.yaml");
    await writeFile(bad, "workspaces: not-a-list\n", "utf8");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await resolveMemberToMaster(member, bad)).toBeUndefined();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("Ignoring ~/.basou/portfolio.yaml"));
  });

  it("stays silent (no warning) when the registry is genuinely absent", async () => {
    const member = await gitRepo("blog");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await resolveMemberToMaster(member, join(parent, "nope.yaml"))).toBeUndefined();
    expect(err).not.toHaveBeenCalled();
  });

  it("warns and skips a master whose manifest is corrupt, still matching a healthy master", async () => {
    const bad = await corruptMaster("bad");
    const good = await master("good", [".", "../blog"]);
    const member = await gitRepo("blog");
    const cfg = await portfolio([
      { dir: bad, label: "bad" },
      { dir: good, label: "good" },
    ]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    const found = await resolveMemberToMaster(member, cfg);
    expect(found?.root).toBe(await realpath(good));
    expect(err).toHaveBeenCalledWith(
      expect.stringContaining("Skipping a registered workspace whose manifest could not be read"),
    );
    expect(err).not.toHaveBeenCalledWith(expect.stringContaining("'bad'"));
  });

  it("a master with no import.source_roots never claims a separate member", async () => {
    const m = await gitRepo("planning");
    const paths = await ensureBasouDirectory(m);
    await writeManifest(paths, createManifest({ workspaceName: "planning", now: NOW })); // no import block
    const member = await gitRepo("blog");
    const cfg = await portfolio([{ dir: m, label: "personal" }]);

    expect(await resolveMemberToMaster(member, cfg)).toBeUndefined();
  });
});

describe("resolveBasouRootForCommand (member → master)", () => {
  it("redirects a storeless portfolio member to its master", async () => {
    const m = await master("planning", [".", "../blog"]);
    const member = await gitRepo("blog");
    const cfg = await portfolio([{ dir: m, label: "personal" }]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    const root = await resolveBasouRootForCommand(member, "orient", { portfolioConfigPath: cfg });
    expect(root).toBe(await realpath(m));
    expect(err).toHaveBeenCalledWith(expect.stringContaining("Resolved portfolio member to"));
  });

  it("returns a repo that owns its own store unchanged (no reverse-lookup)", async () => {
    const m = await master("planning", [".", "../blog"]);
    const cfg = await portfolio([{ dir: m, label: "personal" }]);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const root = await resolveBasouRootForCommand(m, "orient", { portfolioConfigPath: cfg });
    expect(await realpath(root)).toBe(await realpath(m));
  });

  it("leaves an unclaimed storeless repo as itself (preserving the uninitialized path)", async () => {
    await master("planning", [".", "../blog"]);
    const orphan = await gitRepo("orphan");
    const cfg = await portfolio([{ dir: join(parent, "planning"), label: "personal" }]);

    const root = await resolveBasouRootForCommand(orphan, "orient", { portfolioConfigPath: cfg });
    expect(await realpath(root)).toBe(await realpath(orphan));
  });

  it("propagates a genuine ambiguity (two distinct masters) out of the command resolver", async () => {
    const m1 = await master("planning-a", [".", "../blog"]);
    const m2 = await master("planning-b", [".", "../blog"]);
    const member = await gitRepo("blog");
    const cfg = await portfolio([
      { dir: m1, label: "a" },
      { dir: m2, label: "b" },
    ]);

    await expect(
      resolveBasouRootForCommand(member, "orient", { portfolioConfigPath: cfg }),
    ).rejects.toThrow(/declared as a source root by 2 registered workspaces/);
  });

  it("returns a storeless member unchanged when no registry exists (preserves downstream init message)", async () => {
    const member = await gitRepo("blog");
    const root = await resolveBasouRootForCommand(member, "orient", {
      portfolioConfigPath: join(parent, "nope.yaml"),
    });
    expect(await realpath(root)).toBe(await realpath(member));
  });
});

describe("resolveBasouRootForCommand (declared folder outside git)", () => {
  let home: string;

  beforeEach(async () => {
    home = join(parent, "home");
    await mkdir(home);
  });

  /** `<parent>/projects`, holding `app` (a master declaring `.`, `..` and `../api`) and `api`. */
  async function projects(): Promise<{ folder: string; app: string }> {
    const folder = join(parent, "projects");
    await mkdir(folder);
    const app = await master("projects/app", [".", "..", "../api"]);
    await gitRepo("projects/api");
    return { folder, app };
  }

  async function messageOf(cwd: string, cfg: string): Promise<string> {
    try {
      await resolveBasouRootForCommand(cwd, "note", { portfolioConfigPath: cfg, homeDir: home });
    } catch (error: unknown) {
      return (error as Error).message;
    }
    throw new Error("expected a rejection");
  }

  it("resolves a folder its one registered workspace declares, saying so", async () => {
    const { folder, app } = await projects();
    const cfg = await portfolio([{ dir: app, label: "app" }]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    const root = await resolveBasouRootForCommand(folder, "note", {
      portfolioConfigPath: cfg,
      homeDir: home,
    });
    expect(root).toBe(await realpath(app));
    expect(err).toHaveBeenCalledWith(
      `Resolved declared source root to ${await realpath(app)} (via portfolio: app).`,
    );
  });

  it("resolves it quietly when asked to", async () => {
    const { folder, app } = await projects();
    const cfg = await portfolio([{ dir: app, label: "app" }]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    await resolveBasouRootForCommand(folder, "hook session-start", {
      portfolioConfigPath: cfg,
      homeDir: home,
      quiet: true,
    });
    expect(err).not.toHaveBeenCalled();
  });

  it("does not resolve a folder that an unregistered workspace declares", async () => {
    const { folder } = await projects();
    const unrelated = await master("unrelated", ["."]);
    const cfg = await portfolio([{ dir: unrelated, label: "unrelated" }]);
    const message = await messageOf(folder, cfg);
    expect(message).toMatch(
      /^Not a git repository, and no registered basou workspace that basou can read declares this folder/,
    );
    expect(message).toContain("a folder directly inside it holds a basou workspace");
    expect(message).not.toContain("git init");
    expect(message).not.toContain(folder);
  });

  it("does not resolve a folder below the declared one", async () => {
    const { folder, app } = await projects();
    const docs = join(folder, "docs");
    await mkdir(docs);
    const cfg = await portfolio([{ dir: app, label: "app" }]);
    expect(await messageOf(docs, cfg)).toBe(
      "Not a git repository. Run 'git init' first, then re-run 'basou note'.",
    );
  });

  it("says a declared folder that does not settle is one, instead of advising git init", async () => {
    const { folder, app } = await projects();
    const other = await master("projects/other", ["."]);
    const cfg = await portfolio([
      { dir: app, label: "app" },
      { dir: other, label: "other" },
    ]);
    const message = await messageOf(folder, cfg);
    expect(message).toBe(
      "Not a git repository. A registered basou workspace declares this folder as a source root, but basou does not settle on one workspace here; 'basou view --portfolio --check' says why. Run 'basou note' inside the workspace's repository instead.",
    );
    expect(message).not.toContain(parent);
  });

  it("does not resolve the home directory a workspace declares", async () => {
    const app = await master("home/app", [".", ".."]);
    const cfg = await portfolio([{ dir: app, label: "app" }]);
    expect(await messageOf(home, cfg)).toContain("does not settle on one workspace here");
  });

  it("does not use the declaration of a workspace whose manifest is a link", async () => {
    const { folder, app } = await projects();
    const manifest = join(app, ".basou", "manifest.yaml");
    const elsewhere = join(parent, "elsewhere-manifest.yaml");
    await writeFile(elsewhere, await readFile(manifest, "utf8"), "utf8");
    await rm(manifest);
    await symlink(elsewhere, manifest);
    const cfg = await portfolio([{ dir: app, label: "app" }]);
    expect(await messageOf(folder, cfg)).toContain("does not settle on one workspace here");
  });

  it("leaves a git repository resolving as before", async () => {
    const { app } = await projects();
    const cfg = await portfolio([{ dir: app, label: "app" }]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const api = join(parent, "projects", "api");
    expect(
      await resolveBasouRootForCommand(api, "note", { portfolioConfigPath: cfg, homeDir: home }),
    ).toBe(await realpath(app)); // the member, as before
  });

  it("lets a workspace view take precedence over a declaration", async () => {
    const { folder, app } = await projects();
    const linked = await master("linked", ["."]);
    await symlink(linked, join(folder, "linked-link"));
    const cfg = await portfolio([{ dir: app, label: "app" }]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      await resolveBasouRootForCommand(folder, "note", { portfolioConfigPath: cfg, homeDir: home }),
    ).toBe(await realpath(linked));
  });

  it("does not resolve while another registered workspace's manifest cannot be read, naming none", async () => {
    const { folder, app } = await projects();
    const broken = await corruptMaster("broken");
    const cfg = await portfolio([
      { dir: app, label: "app" },
      { dir: broken, label: "secret-name" },
    ]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const message = await messageOf(folder, cfg);
    expect(message).toContain("does not settle on one workspace here");
    expect(message).not.toContain("secret-name");
    for (const call of err.mock.calls) expect(String(call[0])).not.toContain("secret-name");
  });

  it("does not count a declared folder that is not a repository as the member directly inside", async () => {
    const folder = join(parent, "projects");
    await mkdir(folder);
    await mkdir(join(folder, "notes"));
    const planning = await master("elsewhere/planning", [
      ".",
      "../../projects",
      "../../projects/notes",
    ]);
    const cfg = await portfolio([{ dir: planning, label: "planning" }]);
    expect(await messageOf(folder, cfg)).toContain("does not settle on one workspace here");
  });

  it("says nothing on stderr about a broken registry when resolving quietly", async () => {
    const folder = join(parent, "plain");
    await mkdir(folder);
    const cfg = join(parent, "broken-portfolio.yaml");
    await writeFile(cfg, "workspaces: []\n", "utf8");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      resolveBasouRootForCommand(folder, "hook stop", {
        portfolioConfigPath: cfg,
        homeDir: home,
        quiet: true,
      }),
    ).rejects.toThrow("Not a git repository");
    expect(err).not.toHaveBeenCalled();
  });
});

describe("the member lookup, resolving quietly", () => {
  it("writes nothing about a broken registry, or a registered manifest it cannot read", async () => {
    const member = await realpath(await gitRepo("quiet-member"));
    const broken = join(parent, "broken-registry.yaml");
    await writeFile(broken, "version: 2\n", "utf8");
    const other = await master("quiet-other", ["."]);
    await writeFile(basouPaths(other).files.manifest, "not: a manifest\n", "utf8");
    const cfg = await portfolio([{ dir: other, label: "other" }]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const portfolioConfigPath of [broken, cfg]) {
      const opts = { portfolioConfigPath };
      expect(await resolveBasouRootForCommand(member, "hook stop", { ...opts, quiet: true })).toBe(
        member,
      );
      expect(err).not.toHaveBeenCalled();
      await resolveBasouRootForCommand(member, "orient", opts);
      expect(err).toHaveBeenCalledOnce();
      err.mockClear();
    }
  });
});

describe("resolveRepositoryRootInPlace", () => {
  /** A git-untracked directory under `parent` that links each target by name. */
  async function view(links: Record<string, string>): Promise<string> {
    const dir = join(parent, "fixture-workspace");
    await mkdir(dir);
    for (const [name, target] of Object.entries(links)) await symlink(target, join(dir, name));
    return dir;
  }

  async function messageOf(cwd: string, commandName: string): Promise<string> {
    try {
      await resolveRepositoryRootInPlace(cwd, commandName);
    } catch (error: unknown) {
      return (error as Error).message;
    }
    throw new Error("expected a rejection");
  }

  it("returns the toplevel of the repository it runs in, never redirecting", async () => {
    const m = await master("planning", ["."]);
    const sub = join(m, "src");
    await mkdir(sub);
    expect(await realpath(await resolveRepositoryRootInPlace(sub, "exec"))).toBe(await realpath(m));
  });

  it("says a workspace view is one instead of advising git init", async () => {
    const m = await master("planning", ["."]);
    const v = await view({ "fixture-planning": m });
    const message = await messageOf(v, "init");
    expect(message).toBe(
      "Not a git repository: this is a workspace view (it links fixture-planning). Run 'basou init' inside a repository instead.",
    );
    expect(message).not.toContain(parent);
  });

  it("says so for a view that links more than one repository with a store", async () => {
    const a = await master("planning-a", ["."]);
    const b = await master("planning-b", ["."]);
    const v = await view({ a, b });
    expect(await messageOf(v, "run")).toBe(
      "Not a git repository: this is a workspace view (it links more than one repository with a .basou store). Run 'basou run' inside a repository instead.",
    );
  });

  it("keeps the git init advice for a directory whose links hold no store", async () => {
    const plain = await gitRepo("plain");
    const v = await view({ plain });
    expect(await messageOf(v, "project new")).toBe(
      "Not a git repository. Run 'git init' first, then re-run 'basou project new'.",
    );
  });

  it("surfaces a git that fails in an existing repository, never advising git init", async () => {
    const broken = await gitRepo("broken");
    await writeFile(join(broken, ".git", "config"), "[core\n", "utf8");
    await expect(resolveRepositoryRootInPlace(broken, "init")).rejects.toThrow(
      /^Git command failed$/,
    );
  });

  it("does not advise git init in a folder a registered workspace declares", async () => {
    const folder = join(parent, "projects");
    await mkdir(folder);
    const app = await master("projects/app", [".", ".."]);
    const cfg = await portfolio([{ dir: app, label: "app" }]);
    for (const commandName of ["init", "exec", "run", "project new"]) {
      await expect(
        resolveRepositoryRootInPlace(folder, commandName, { portfolioConfigPath: cfg }),
      ).rejects.toThrow(
        `Not a git repository: a registered basou workspace declares this folder as a source root. Run 'basou ${commandName}' inside a repository instead.`,
      );
    }
  });

  it("does not advise git init in a folder that directly holds a workspace's repository", async () => {
    const folder = join(parent, "holder");
    await mkdir(join(folder, "app", ".git"), { recursive: true });
    await mkdir(join(folder, "app", ".basou"));
    expect(await messageOf(folder, "exec")).toBe(
      "Not a git repository, though a folder directly inside it holds a basou workspace. Run 'basou exec' inside a repository instead.",
    );
  });

  it("keeps the git init advice for a plain directory", async () => {
    const dir = join(parent, "plain-dir");
    await mkdir(dir);
    expect(await messageOf(dir, "exec")).toBe(
      "Not a git repository. Run 'git init' first, then re-run 'basou exec'.",
    );
  });
});
