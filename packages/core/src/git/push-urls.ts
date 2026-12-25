import { isNotAGitRepository, safeSimpleGit } from "./snapshot.js";

/**
 * From which branch a plain `git push` goes to a target: the one checked out,
 * or a new one, which has no setting of its own yet.
 */
export type PushBranch = "current" | "new";

/** Where a plain `git push` goes. */
export type PushTarget = {
  /** The remote it uses; null when the config gives a URL in place of a name. */
  remote: string | null;
  /** Every URL it pushes to, as git's rewriting rules leave it. */
  urls: string[];
  branches: PushBranch[];
};

/**
 * Read where `git push`, with no argument, would push from `repoRoot`: from the
 * branch checked out, and from a new branch. The two differ where the branch
 * names a remote of its own, and work is often pushed from a branch made after
 * this was asked. One target stands for both when they agree. Empty when git
 * has no remote to push to; null when `repoRoot` is in no git repository.
 * Throws when git fails otherwise. Runs no network command.
 *
 * The remote is chosen in git's own order: `branch.<name>.pushRemote`,
 * `remote.pushDefault`, `branch.<name>.remote`, the only remote there is, then
 * `origin`. A new branch has only the second and what follows the third.
 * Another remote is not looked at: a fork keeps the repo it came from as a
 * second remote, and that is not where its work goes.
 *
 * The URLs come from `git remote get-url --push --all`, so `pushurl` (there may
 * be several, and git pushes to each) and `url.<base>.pushInsteadOf` are in
 * them. They are as configured, and can hold a password: a caller shows them
 * only through `readPushDestination`. A remote with a `vcs` gives `<vcs>::`, the
 * form git has for a helper program.
 */
export async function readPushTargets(repoRoot: string): Promise<PushTarget[] | null> {
  const git = safeSimpleGit(repoRoot);
  let printed: [string, string, string];
  try {
    printed = await Promise.all([
      // Empty on a detached HEAD: git exits 1 there and says nothing.
      git.raw(["symbolic-ref", "--quiet", "HEAD"]),
      git.raw(["config", "--null", "--list"]),
      git.raw(["remote"]),
    ]);
  } catch (error: unknown) {
    if (isNotAGitRepository(error)) return null;
    throw error;
  }
  const [head, config, list] = printed;
  const remotes = list.split("\n").filter((name) => name !== "");
  const settings = readSettings(config);
  const last = (key: string) => settings.get(key)?.at(-1);
  // `.` is this repository itself: a branch that tracks a local one. It is no
  // place to push work to, so what git would use without it is read instead.
  const first = (...names: (string | undefined)[]) =>
    names.find((name) => name !== undefined && name !== "" && name !== ".");

  const targetOf = async (
    chosen: string | undefined,
    branches: PushBranch[],
  ): Promise<PushTarget | null> => {
    const remote = chosen ?? (remotes.length === 1 ? remotes[0] : undefined) ?? "origin";
    // A remote with no URL is one git was only told something about (`prune`,
    // say, for every repository). It is no remote to fall back on; chosen by
    // name, it is one if it has a `pushurl`, or a `vcs`.
    const helper = last(`remote.${remote}.vcs`) ?? "";
    const usable =
      urlsIn(settings, `remote.${remote}.url`).length > 0 ||
      (chosen !== undefined &&
        (helper !== "" || urlsIn(settings, `remote.${remote}.pushurl`).length > 0));
    if (!remotes.includes(remote) || !usable) {
      // git takes a chosen name that is no remote as the URL itself.
      return chosen === undefined
        ? null
        : { remote: null, urls: [rewriteForPush(chosen, settings)], branches };
    }
    // `vcs` names a helper program: git hands it the push, whatever the URL says.
    if (helper !== "") return { remote, urls: [`${helper}::`], branches };
    const urls = (await git.raw(["remote", "get-url", "--push", "--all", remote]))
      .split("\n")
      .filter((url) => url !== "");
    return urls.length === 0 ? null : { remote, urls, branches };
  };

  const shared = first(last("remote.pushdefault"));
  const branch = head.replace(/\n$/, "").replace(/^refs\/heads\//, "");
  const own = first(last(`branch.${branch}.pushremote`), shared, last(`branch.${branch}.remote`));
  if (own === shared) {
    const both = await targetOf(own, ["current", "new"]);
    return both === null ? [] : [both];
  }
  const [current, fresh] = await Promise.all([
    targetOf(own, ["current"]),
    targetOf(shared, ["new"]),
  ]);
  if (current !== null && current.remote !== null && current.remote === fresh?.remote) {
    return [{ ...current, branches: ["current", "new"] }];
  }
  return [current, fresh].filter((target) => target !== null);
}

/** Every value of each key, in the order git reads them. */
type Settings = ReadonlyMap<string, readonly string[]>;

/**
 * What `git config --null --list` prints, by key; the last value is the one git
 * uses where it uses one. A key's section and name are in lower case there; the
 * part between, a branch's name, is as written. A key with no value (`[a] b`)
 * has no line break, and is left out: none read here means anything without.
 */
function readSettings(config: string): Settings {
  const settings = new Map<string, string[]>();
  for (const entry of config.split("\0")) {
    const at = entry.indexOf("\n");
    if (at <= 0) continue;
    const key = entry.slice(0, at);
    const values = settings.get(key);
    if (values === undefined) settings.set(key, [entry.slice(at + 1)]);
    else values.push(entry.slice(at + 1));
  }
  return settings;
}

/** The URLs a key of a remote holds: an empty value drops those before it. */
function urlsIn(settings: Settings, key: string): readonly string[] {
  const values = settings.get(key) ?? [];
  return values.slice(values.lastIndexOf("") + 1);
}

/**
 * A URL the config gives in place of a remote's name, as git rewrites it to
 * push: by `url.<base>.pushInsteadOf` where one applies, else by `insteadOf`.
 * `git remote get-url` answers for a remote only, so this is done here.
 */
function rewriteForPush(url: string, settings: Settings): string {
  return rewrite(url, settings, ".pushinsteadof") ?? rewrite(url, settings, ".insteadof") ?? url;
}

/** `url` with the longest prefix a rule of that name has for it replaced; undefined when none has. */
function rewrite(url: string, settings: Settings, rule: string): string | undefined {
  let base: string | undefined;
  let longest = -1;
  for (const [key, prefixes] of settings) {
    if (!key.startsWith("url.") || !key.endsWith(rule)) continue;
    for (const prefix of prefixes) {
      if (prefix.length <= longest || !url.startsWith(prefix)) continue;
      base = key.slice("url.".length, -rule.length);
      longest = prefix.length;
    }
  }
  return base === undefined ? undefined : base + url.slice(longest);
}
