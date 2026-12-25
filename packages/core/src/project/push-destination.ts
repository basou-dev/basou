/**
 * Where a repo is meant to be pushed (the manifest's `repos[].push_to`, an
 * intent a person writes) against where git would push it (an observed fact,
 * read when asked and never stored).
 *
 * The manifest once held a copy of git's origin (`project.repository_url`).
 * Nothing read it, so it went stale without a word when a repo moved. `push_to`
 * is the opposite: basou never writes it, and compares it every time.
 *
 * Pure: it judges the declaration and the URLs it is given and runs no git. No
 * service is known by name: a host is whatever the remote's URL says.
 */

import type { PushBranch, PushTarget } from "../git/push-urls.js";

/** A push URL as basou shows and compares it: never the user or the password in it. */
export type PushDestination =
  /** `<host>/<path>`, without the port, one trailing `.git`, and percent-encoding. */
  | { kind: "address"; address: string }
  /** A path on this machine, or `file:`. The path is not kept. */
  | { kind: "local" }
  /** A form basou does not take a host and a path from (a remote helper, say). */
  | { kind: "unreadable" };

/** One place a repo would push to, and how it gets there. */
export type RepoPushDestination = PushDestination & {
  /** The remote, when git uses one by name. */
  remote?: string;
  /** From which branch: the one checked out, a new one, or both. */
  branches: PushBranch[];
};

/** What a repo's git says about where a plain `git push` goes. */
export type RepoPushFacts = {
  /** The repo's path as the manifest declares it. */
  path: string;
  /** The declared `push_to`, verbatim, whatever it is; undefined when the operator wrote none. */
  pushTo?: unknown;
} & (
  | { state: "read"; targets: PushTarget[] }
  /** The repo has no remote a plain `git push` would use. */
  | { state: "no_remote" }
  /** The path is in no git repository on this machine. */
  | { state: "unreachable" }
  /** git failed on it. */
  | { state: "failed" }
);

export type RepoPushStatus =
  /** Every push URL, from the branch checked out and from a new one, is at or under the declared place. */
  | "match"
  /** At least one push URL is not, or is one basou cannot read. */
  | "drift"
  /** `push_to` is not of the form `<host>/<owner>` (it may be empty, or no string), so nothing was compared. */
  | "invalid"
  /** No `push_to`. */
  | "undeclared"
  | "no_remote"
  | "unreachable"
  | "failed";

export type RepoPushVerdict = {
  repo: string;
  status: RepoPushStatus;
  /**
   * The declared `push_to`. Left out when it is not of the form basou reads:
   * a whole URL pasted there can carry a token, and this is printed.
   */
  declared?: string;
  /** Where each push URL goes. Empty unless they were read. */
  destinations: RepoPushDestination[];
};

export type PushDestinationSummary = {
  repos: RepoPushVerdict[];
  /** True when no declared repo drifts, is misdeclared, or could not be read. */
  ok: boolean;
};

/** A declaration's segments. One trailing `.git` is dropped, as from an address. */
function declaredSegments(declared: string): string[] {
  return declared.replace(/\.git$/, "").split("/");
}

/**
 * What a declaration never holds, and a place basou shows never does either: in
 * a path it is most often a user, a password or a token out of place (no
 * `https://` before them, say, or percent-encoded), and both are printed. The
 * encoding is looked for as written: one part of it that is not valid would
 * otherwise keep the rest from being read.
 */
const NOT_IN_A_NAME = /[:@?]|%(?:3a|40|3f)/i;

/** Whether `segment` can stand between two slashes of an address. */
function isPlainSegment(segment: string): boolean {
  return segment !== "" && segment !== "." && segment !== "..";
}

/**
 * Whether a declared `push_to` is `<host>/<owner>`, or longer: `<host>`, then
 * at least one path segment. A scheme, a user, a port, a query, white space, a
 * backslash, and an empty or dot segment are all refused, so a pasted URL is
 * reported rather than compared as if it were a place, percent-encoded or not.
 * So is anything that is no string, and the nothing of a line not finished yet.
 */
export function isPushDeclaration(value: unknown): value is string {
  if (typeof value !== "string" || /[\s\p{C}\\#]/u.test(value)) return false;
  if (NOT_IN_A_NAME.test(value)) return false;
  const parts = declaredSegments(value);
  return parts.length >= 2 && parts.every(isPlainSegment);
}

/** The schemes git pushes over itself. Any other names a helper program. */
const SSH_SCHEMES = new Set(["ssh", "git", "git+ssh", "ssh+git"]);
const HTTP_SCHEMES = new Set(["http", "https"]);

/**
 * Read a push URL the way git reads one: `scheme://host/path`, the scp-like
 * `[user@]host:path`, or a path on this machine. Not with a URL parser: git
 * reads some URLs otherwise than one does, and a URL that goes elsewhere must
 * not read as if it went to the declared place. What could be read two ways is
 * unreadable.
 */
export function readPushDestination(url: string): PushDestination {
  // `<helper>::<address>` hands the address to a program; what it means is the
  // program's to say.
  if (url.trim() === "" || /^[A-Za-z0-9+.-]+::/.test(url)) return { kind: "unreadable" };

  const [, written, rest = ""] = /^([A-Za-z0-9+.-]+):\/\/(.*)$/s.exec(url) ?? [];
  const scheme = written?.toLowerCase();
  if (scheme === "file") return { kind: "local" };
  if (scheme !== undefined) {
    const http = HTTP_SCHEMES.has(scheme);
    if (!http && !SSH_SCHEMES.has(scheme)) return { kind: "unreadable" };
    // Over ssh git undoes percent-encoding before it looks for the host. Over
    // http the two are found first, and a query or a fragment ends the path.
    const text = http ? rest : decoded(rest);
    if (text === null || (http && /[?#]/.test(text))) return { kind: "unreadable" };
    const slash = text.indexOf("/");
    if (slash < 0) return { kind: "unreadable" };
    // `hostname`, not `host:port`: the port of ssh is not the port of https, so
    // one place read over both would otherwise look like two.
    const host = hostOf(text.slice(0, slash)).replace(/:\d*$/, "");
    return address(host, text.slice(slash), http);
  }
  // A drive letter, not a one-letter host.
  if (/^[A-Za-z]:[\\/]/.test(url)) return { kind: "local" };
  // git takes a colon before the first slash as the end of a host.
  const scp = /^([^/:]*):(.*)$/s.exec(url);
  if (scp === null) return { kind: "local" };
  return address(hostOf(scp[1] ?? ""), scp[2] ?? "", false);
}

/**
 * The host of `[user[:password]@]host`. Empty, which is no host, where there is
 * a bracket: git has rules of its own for one (`[::1]`, `[host:port]:path`).
 */
function hostOf(authority: string): string {
  return authority.includes("[") ? "" : authority.slice(authority.lastIndexOf("@") + 1);
}

/** `text` with its percent-encoding undone; null when it is not valid. */
function decoded(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

/** A place as basou shows it; `encoded` when git has yet to undo its percent-encoding. */
function address(host: string, path: string, encoded: boolean): PushDestination {
  if (/[\s\p{C}/\\:@?#%\]]/u.test(host) || !isPlainSegment(host)) return { kind: "unreadable" };
  const parts: string[] = [];
  for (const part of path
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .split("/")) {
    // What the encoding hides is looked at over ssh too, where git passes it on
    // as written: whether the host then undoes it is not for basou to know.
    const plain = decoded(part);
    if (!isPlainPart(part) || (plain !== null && !isPlainPart(plain))) {
      return { kind: "unreadable" };
    }
    if (encoded && plain === null) return { kind: "unreadable" };
    parts.push(encoded && plain !== null ? plain : part);
  }
  return { kind: "address", address: [host.toLowerCase(), ...parts].join("/") };
}

/** Whether a part of a URL's path is the name of one place: a space may be in it. */
function isPlainPart(part: string): boolean {
  return isPlainSegment(part) && !/[^\S ]|[\p{C}\\/]/u.test(part) && !NOT_IN_A_NAME.test(part);
}

/** Whether `destination` is the declared place, or under it, whatever the case. */
export function isUnderDeclaration(destination: PushDestination, declared: string): boolean {
  if (destination.kind !== "address") return false;
  const actual = destination.address.toLowerCase().split("/");
  // A space is written `%20` in a declaration, and an address shows it as the
  // URL's form has it: undone over http, as written in the scp-like form.
  return declaredSegments(declared).every((part, index) =>
    [part, decoded(part)].some((name) => name?.toLowerCase() === actual[index]),
  );
}

/** Judge one repo's facts. */
export function judgePushDestination(facts: RepoPushFacts): RepoPushVerdict {
  const { path: repo, pushTo } = facts;
  const declared = isPushDeclaration(pushTo) ? pushTo : undefined;
  const seen = {
    repo,
    ...(declared !== undefined ? { declared } : {}),
    destinations: facts.state === "read" ? facts.targets.flatMap(destinationsOf) : [],
  };
  // Before anything git said: a declaration nobody can compare is wrong
  // whether or not the repo is on this machine.
  if (pushTo !== undefined && declared === undefined) return { ...seen, status: "invalid" };
  if (facts.state !== "read") return { ...seen, status: facts.state };
  if (declared === undefined) return { ...seen, status: "undeclared" };
  const all = seen.destinations.every((d) => isUnderDeclaration(d, declared));
  return { ...seen, status: all ? "match" : "drift" };
}

function destinationsOf(target: PushTarget): RepoPushDestination[] {
  return target.urls.map((url) => ({
    ...readPushDestination(url),
    ...(target.remote !== null ? { remote: target.remote } : {}),
    branches: target.branches,
  }));
}

/**
 * Whether what a person declared is not known to hold: the repo would push
 * elsewhere, its `push_to` covers nothing, or git could not say. A repo with no
 * remote, or one that is no git repository here, pushes nowhere.
 */
export function isPushUnconfirmed(verdict: RepoPushVerdict): boolean {
  return (
    verdict.status === "drift" ||
    verdict.status === "invalid" ||
    (verdict.status === "failed" && verdict.declared !== undefined)
  );
}

/**
 * Judge a roster. `ok` counts only what a person declared: a repo without
 * `push_to`, one with no remote yet, and one not on this machine leave it true,
 * so a manifest that declares none is judged as it was before the key existed.
 */
export function summarizePushDestinations(facts: RepoPushFacts[]): PushDestinationSummary {
  const repos = facts.map(judgePushDestination);
  return { repos, ok: !repos.some(isPushUnconfirmed) };
}
