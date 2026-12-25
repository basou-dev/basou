import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  type BasouPaths,
  isPushUnconfirmed,
  judgePushDestination,
  type RepoEntry,
  type RepoPushFacts,
  type RepoPushVerdict,
  readManifest,
  readPushTargets,
} from "@basou/core";

/**
 * What git says about where a declared repo's plain `git push` goes. Never
 * throws: a path in no repository here, or a repo git fails on, is a state of
 * its own, so that one repo cannot cost the others their answer. A path inside
 * a repository that is not its root is read as that repository, which is what
 * a push from there pushes.
 */
export async function gatherPushFacts(root: string, entry: RepoEntry): Promise<RepoPushFacts> {
  const base = {
    path: entry.path,
    ...(entry.push_to !== undefined ? { pushTo: entry.push_to } : {}),
  };
  let real: string;
  try {
    real = realpathSync(resolve(root, entry.path));
  } catch {
    return { ...base, state: "unreachable" };
  }
  try {
    const targets = await readPushTargets(real);
    if (targets === null) {
      // git calls a broken `.git` no repository too.
      return { ...base, state: holdsDotGit(real) ? "failed" : "unreachable" };
    }
    return targets.length === 0
      ? { ...base, state: "no_remote" }
      : { ...base, state: "read", targets };
  } catch {
    return { ...base, state: "failed" };
  }
}

/** Whether `dir`, or a directory above it, has a `.git`: git looks for one there too. */
function holdsDotGit(dir: string): boolean {
  if (existsSync(join(dir, ".git"))) return true;
  const above = dirname(dir);
  return above !== dir && holdsDotGit(above);
}

/**
 * The verdict on a repo that declares `push_to`, for the places that keep
 * something out of a public history: `private` was declared of the place the
 * repo was meant to go. Undefined for a repo without `push_to`, which is judged
 * by `visibility` alone, as before the key existed; git is not run for it.
 */
export async function judgeDeclaredPush(
  root: string,
  entry: RepoEntry,
): Promise<RepoPushVerdict | undefined> {
  if (entry.push_to === undefined) return undefined;
  return judgePushDestination(await gatherPushFacts(root, entry));
}

/**
 * The same declaration, held against where a push from `dir`, a directory in
 * that repo, goes. Another place than the repo's own when `dir` is in a git
 * repository inside it: what is written there is that one's to push.
 */
export async function judgeDeclaredPushFrom(
  dir: string,
  entry: RepoEntry,
): Promise<RepoPushVerdict | undefined> {
  return judgeDeclaredPush(dir, { ...entry, path: "." });
}

/**
 * How many of the workspace's repos the position warns about: those whose
 * `push_to` is not known to hold, one basou cannot read and one git failed on
 * included. Null when the manifest cannot be read: a position never fails on
 * this. Every writer of the position calls this, so the line is there whichever
 * wrote it last.
 */
export async function countUnconfirmedPushes(
  root: string,
  paths: BasouPaths,
): Promise<number | null> {
  let repos: RepoEntry[];
  try {
    repos = (await readManifest(paths)).repos ?? [];
  } catch {
    return null;
  }
  const verdicts = await Promise.all(repos.map((repo) => judgeDeclaredPush(root, repo)));
  return verdicts.filter((verdict) => verdict !== undefined && isPushUnconfirmed(verdict)).length;
}
