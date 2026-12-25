import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPushTargets } from "./push-urls.js";

const run = promisify(execFile);

describe("readPushTargets", () => {
  let repo: string;
  const git = async (...args: string[]) => run("git", args, { cwd: repo });
  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "basou-push-urls-"));
    await git("init", "-q", "-b", "Topic/One");
  });
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  const both = ["current", "new"];

  it("is empty with no remote, or with several and none of them chosen or named origin", async () => {
    expect(await readPushTargets(repo)).toEqual([]);
    await git("remote", "add", "a", "git@h:a/x");
    await git("remote", "add", "b", "git@h:b/x");
    expect(await readPushTargets(repo)).toEqual([]);
  });

  it("chooses the remote in git's order, for the branch checked out and for a new one", async () => {
    const to = (remote: string, branches: string[]) => ({
      remote,
      urls: [`git@h:${remote}/x`],
      branches,
    });
    await git("remote", "add", "only", "git@h:only/x");
    expect(await readPushTargets(repo)).toEqual([to("only", both)]);
    await git("remote", "add", "origin", "git@h:origin/x");
    expect(await readPushTargets(repo)).toEqual([to("origin", both)]);
    for (const name of ["tracked", "default", "own"]) {
      await git("remote", "add", name, `git@h:${name}/x`);
    }
    // What a branch says of itself is not what a new branch does.
    await git("config", "branch.Topic/One.remote", "tracked");
    expect(await readPushTargets(repo)).toEqual([
      to("tracked", ["current"]),
      to("origin", ["new"]),
    ]);
    await git("config", "remote.pushDefault", "default");
    expect(await readPushTargets(repo)).toEqual([to("default", both)]);
    await git("config", "branch.Topic/One.pushRemote", "own");
    expect(await readPushTargets(repo)).toEqual([to("own", ["current"]), to("default", ["new"])]);
    // Another branch's own choice does not count.
    await git("config", "branch.topic/one.pushRemote", "tracked");
    expect(await readPushTargets(repo)).toEqual([to("own", ["current"]), to("default", ["new"])]);
    // The same remote, named for the branch and fallen back on, is one target.
    await git("config", "--unset", "remote.pushDefault");
    await git("config", "branch.Topic/One.pushRemote", "origin");
    expect(await readPushTargets(repo)).toEqual([to("origin", both)]);
  });

  it("passes over a branch that tracks a local one", async () => {
    await git("remote", "add", "origin", "git@h:o/x");
    await git("config", "branch.Topic/One.remote", ".");
    expect(await readPushTargets(repo)).toEqual([
      { remote: "origin", urls: ["git@h:o/x"], branches: both },
    ]);
  });

  it("reads a URL given as the remote, rewritten as git rewrites it to push", async () => {
    await git("config", "branch.Topic/One.pushRemote", "al:o/x");
    const url = async () => {
      const targets = await readPushTargets(repo);
      expect(targets).toEqual([
        { remote: null, urls: [expect.any(String)], branches: ["current"] },
      ]);
      return targets?.[0]?.urls[0];
    };
    expect(await url()).toBe("al:o/x");
    await git("config", "--add", "url.https://fetch.example/.insteadOf", "al:");
    await git("config", "--add", "url.https://fetch.example/.insteadOf", "other:");
    expect(await url()).toBe("https://fetch.example/o/x");
    // The longest prefix, and a rule for pushing before one for both.
    await git("config", "--add", "url.https://longer.example/.insteadOf", "al:o/");
    await git("config", "--add", "url.https://later.example/.insteadOf", "al:");
    expect(await url()).toBe("https://longer.example/x");
    await git("config", "--add", "url.git@Push.example:.pushInsteadOf", "al:");
    expect(await url()).toBe("git@Push.example:o/x");
  });

  it("does not take a remote without a URL for one to push to", async () => {
    await git("remote", "add", "fork", "git@h:fork/x");
    // What a line for every repository in the user's own config does.
    await git("config", "remote.origin.prune", "true");
    expect(await readPushTargets(repo)).toEqual([]);
    // By name, git pushes to its `pushurl`, and without one to the name itself.
    await git("config", "branch.Topic/One.remote", "origin");
    expect(await readPushTargets(repo)).toEqual([
      { remote: null, urls: ["origin"], branches: ["current"] },
    ]);
    await git("config", "remote.origin.pushurl", "git@h:o/x");
    expect(await readPushTargets(repo)).toEqual([
      { remote: "origin", urls: ["git@h:o/x"], branches: ["current"] },
    ]);
    // An empty value drops the URLs before it.
    await git("config", "--unset", "remote.origin.pushurl");
    await git("config", "--unset", "branch.Topic/One.remote");
    await git("config", "--add", "remote.origin.url", "git@h:gone/x");
    await git("config", "--add", "remote.origin.url", "");
    expect(await readPushTargets(repo)).toEqual([]);
  });

  it("gives the helper program a remote hands its pushes to, not its URL", async () => {
    await git("remote", "add", "origin", "git@h:o/x");
    await git("config", "remote.origin.vcs", "tool");
    expect(await readPushTargets(repo)).toEqual([
      { remote: "origin", urls: ["tool::"], branches: both },
    ]);
    // Without a URL git goes to it only when the config chooses it by name.
    await git("config", "--unset", "remote.origin.url");
    expect(await readPushTargets(repo)).toEqual([]);
    await git("config", "branch.Topic/One.remote", "origin");
    expect(await readPushTargets(repo)).toEqual([
      { remote: "origin", urls: ["tool::"], branches: ["current"] },
    ]);
  });

  it("gives where a push goes, not where a fetch comes from: every pushurl, and pushInsteadOf", async () => {
    const urls = async () => (await readPushTargets(repo))?.[0]?.urls;
    await git("remote", "add", "origin", "https://h/fetch/x");
    await git("config", "url.git@h:moved/.pushInsteadOf", "https://h/fetch/");
    expect(await urls()).toEqual(["git@h:moved/x"]);
    await git("config", "--add", "remote.origin.pushurl", "git@h:one/x");
    await git("config", "--add", "remote.origin.pushurl", "git@h:two/x");
    expect(await urls()).toEqual(["git@h:one/x", "git@h:two/x"]);
  });

  it("reads a detached HEAD as a branch with no setting of its own", async () => {
    await git("remote", "add", "origin", "git@h:o/x");
    await git("remote", "add", "other", "git@h:other/x");
    await git("config", "branch.Topic/One.pushRemote", "other");
    const id = [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
    ];
    await git(...id, "commit", "-q", "--allow-empty", "-m", "x");
    expect((await readPushTargets(repo))?.[0]?.remote).toBe("other");
    await git("checkout", "-q", "--detach");
    expect(await readPushTargets(repo)).toEqual([
      { remote: "origin", urls: ["git@h:o/x"], branches: both },
    ]);
  });

  it("answers for the repository a directory is in, is null in none, and throws where git fails", async () => {
    await git("remote", "add", "origin", "git@h:o/x");
    await mkdir(join(repo, "sub"));
    expect(await readPushTargets(join(repo, "sub"))).toEqual(await readPushTargets(repo));
    const plain = await mkdtemp(join(tmpdir(), "basou-push-plain-"));
    try {
      expect(await readPushTargets(plain)).toBeNull();
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
    await writeFile(join(repo, ".git", "config"), "[broken\n");
    await expect(readPushTargets(repo)).rejects.toThrow();
    await expect(readPushTargets(join(repo, "nowhere"))).rejects.toThrow();
  });
});
