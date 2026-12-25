import { describe, expect, it } from "vitest";
import {
  isPushDeclaration,
  isPushUnconfirmed,
  judgePushDestination,
  type RepoPushFacts,
  readPushDestination,
  summarizePushDestinations,
} from "./push-destination.js";

const read = (pushTo: unknown, ...urls: string[]): RepoPushFacts => ({
  path: "../app",
  ...(pushTo !== undefined ? { pushTo } : {}),
  state: "read",
  targets: [{ remote: "origin", urls, branches: ["current", "new"] }],
});
const from = { remote: "origin", branches: ["current", "new"] };

describe("isPushDeclaration", () => {
  it("takes a host and at least one path segment", () => {
    for (const value of [
      "github.com/my-org",
      "gitlab.example/group/sub",
      "github.com/my-org/app",
      "git.example/~me",
      "work-alias/my-org",
      "github.com/my-org/app.git",
    ]) {
      expect(isPushDeclaration(value), value).toBe(true);
    }
  });

  it("refuses anything a remote's URL carries besides, and a place with a gap in it", () => {
    for (const value of [
      "",
      "github.com",
      "github.com/",
      "/my-org",
      "github.com//my-org",
      "github.com/my-org/",
      "github.com/../my-org",
      "github.com/.",
      "https://github.com/my-org",
      "git@github.com:my-org",
      "git@github.com/my-org",
      "github.com:8443/my-org",
      "github.com\\my-org",
      "github.com/my\\org",
      "github.com/my org",
      " github.com/my-org",
      "github.com/my-org\n",
      "github.com/my-org?tab=x",
      "github.com/my-org#x",
      "github.com/my\u200borg",
      "github.com/my-org/.git",
      "me%3As3cret%40github.com/my-org",
      "github.com/my-org/app%3Ftoken%3Ds3cret",
      "me%3as3cret%40github.com/100%",
      null,
      5,
      true,
      ["github.com/my-org"],
      { place: "github.com/my-org" },
    ]) {
      expect(isPushDeclaration(value), JSON.stringify(value)).toBe(false);
    }
  });
});

describe("readPushDestination", () => {
  it("reads one place out of every form git takes, without the user, the password or the port", () => {
    for (const url of [
      "https://github.com/my-org/app.git",
      "https://github.com/my-org/app",
      "https://github.com/my-org/app/",
      "https://token@github.com/my-org/app.git",
      "https://user:secret@GitHub.com:443/my-org/app.git",
      "http://github.com:8080/my-org/app",
      "git@github.com:my-org/app.git",
      "git@GitHub.com:my-org/app.git",
      "ssh://git@GitHub.com/my-org/app.git",
      "github.com:my-org/app.git",
      "git@github.com:/my-org/app.git",
      "ssh://git@github.com/my-org/app.git",
      "ssh://git@github.com:22/my-org/app.git",
      "git+ssh://git@github.com/my-org/app.git",
      "git://github.com/my-org/app.git",
      "HTTPS://github.com/my-org/app.git",
      "https://github.com/my%2Dorg/app",
      "ssh://git@github.com/my%2Dorg/app",
      "ssh://me@corp.example@github.com/my-org/app",
    ]) {
      expect(readPushDestination(url), url).toEqual({
        kind: "address",
        address: "github.com/my-org/app",
      });
    }
  });

  it("keeps the path's own case, for showing", () => {
    expect(readPushDestination("git@github.com:My-Org/App.git")).toEqual({
      kind: "address",
      address: "github.com/My-Org/App",
    });
  });

  it("reads a user that only looks like the declared host as a user", () => {
    expect(readPushDestination("https://github.com@evil.example/my-org/app")).toEqual({
      kind: "address",
      address: "evil.example/my-org/app",
    });
    expect(readPushDestination("git@github.com@evil.example:my-org/app")).toEqual({
      kind: "address",
      address: "evil.example/my-org/app",
    });
  });

  it("undoes percent-encoding where git or the host does, and keeps a space", () => {
    for (const [url, address] of [
      ["https://git.example/o/My%20App", "git.example/o/My App"],
      ["https://git.example/\u65e5\u672c/a", "git.example/\u65e5\u672c/a"],
      ["ssh://git@git.example/%E6%97%A5%E6%9C%AC/a", "git.example/\u65e5\u672c/a"],
      // The scp-like form is passed on as written.
      ["git@git.example:o/My%20App", "git.example/o/My%20App"],
      ["git@git.example:o/My App", "git.example/o/My App"],
      ["git@git.example:o/100%", "git.example/o/100%"],
      ["ssh://git@git.example/o/c#", "git.example/o/c#"],
    ] as const) {
      expect(readPushDestination(url), url).toEqual({ kind: "address", address });
    }
  });

  // Each reads as github.com/my-org to a URL parser or at a glance, and git
  // connects to another host, or passes on a path that leaves my-org.
  it("does not say a URL goes to the declared place when git takes it elsewhere", () => {
    for (const url of [
      "https://github.com\\my-org\\@evil.example/x",
      "ssh://github.com/my-org/@[evil.example]/x",
      "github.com:my-org/@[evil.example]:x",
      "ssh://evil.example%2F@github.com/my-org/app",
      "ssh://git@github.com/my-org/..%2F..%2Fevil/app",
      "ssh://git@github.com/my-org?/../evil/app",
      "https://github.com/my-org/../evil/app",
      "https://github.com/my-org/%2e%2e/evil/app",
      "https://github.com/my-org/..%5Cevil",
      "git@github.com:my-org/%2E%2E%2Fevil",
      "https://github.com?@evil.example/my-org/app",
      "evil://github.com/my-org/app",
      "http+unix://github.com/my-org/app",
    ]) {
      expect(judgePushDestination(read("github.com/my-org", url)).status, url).toBe("drift");
    }
  });

  it("does not show a password a mistyped URL has in its path", () => {
    for (const url of [
      "x-access-token:s3cret@github.com/my-org/app.git",
      "https:/me:s3cret@github.com/my-org/app",
      "https://me:tok/s3cret@github.com/my-org/app",
      "https://abc/s3cret@github.com/my-org/app",
      "ssh://abc/s3cret%40github.com/my-org/app",
      "https://github.com/my-org/app?token=s3cret",
      "https://github.com/my-org/app#s3cret",
      "https://github.com/me%3As3cret%40github.com/my-org/app",
      "https://github.com/my-org/app%3Ftoken%3Ds3cret",
      "ssh://git@github.com/my-org/app?token=s3cret",
      "git@github.com:my-org/app?token=s3cret",
      "git@github.com:me%3As3cret%40github.com/my-org/app",
      "git@github.com:me%3as3cret%40100%/my-org/app",
    ]) {
      expect(readPushDestination(url), url).toEqual({ kind: "unreadable" });
    }
  });

  it("says a path is on this machine, and does not keep it", () => {
    for (const url of [
      "/srv/git/app.git",
      "../app.git",
      "./a:b",
      "~/app.git",
      "/srv/my repos/app.git",
      "file:///srv/git/app.git",
      "C:\\git\\app",
      "C:/git/app",
    ]) {
      expect(readPushDestination(url), url).toEqual({ kind: "local" });
    }
  });

  it("does not guess at a form it cannot take a host and a path from", () => {
    for (const url of [
      "",
      "   ",
      "ext::sh -c 'x' github.com/my-org/app",
      "codecommit::region://github.com/my-org",
      "helper::my-org/app",
      "ssh:///my-org/app",
      "https://",
      "https://github.com",
      "https://github.com/",
      "github.com:",
      "https://github.com//",
      "ssh://git@github.com:x/my-org/app",
      "https://github%2Ecom/my-org/app",
      "https://github.com/my-org/%zz",
      "https://github.com/my-org/%FF",
      "https://github.com/my\torg/app",
      "https://github.com/my-org/%0Aapp",
      "[::1]:my-org/app",
      "ssh://[::1]/my-org/app",
      "[git@github.com:22]:my-org/app",
      "git@github.com]:my-org/app",
      "git hub.com:my-org/app",
      "git@github.com:my-org/../other/app",
      "git@github.com:my-org//app",
      "git@github.com:my-org\\app%",
      "git@github.com:my-org/a\u2028pp",
      "git@github.com:my-org/a\u00a0pp",
    ]) {
      expect(readPushDestination(url), url).toEqual({ kind: "unreadable" });
    }
  });
});

describe("judgePushDestination", () => {
  const status = (pushTo: string | undefined, ...urls: string[]) =>
    judgePushDestination(read(pushTo, ...urls)).status;

  it("matches a push at or under the declared place, whatever the case", () => {
    expect(status("github.com/my-org", "git@github.com:my-org/app.git")).toBe("match");
    expect(status("GitHub.com/My-Org", "https://github.com/my-ORG/app")).toBe("match");
    expect(status("gitlab.example/g", "git@gitlab.example:g/sub/app.git")).toBe("match");
    expect(status("github.com/my-org/app", "git@github.com:my-org/app.git")).toBe("match");
    expect(status("github.com/my-org/app.git", "git@github.com:my-org/app")).toBe("match");
  });

  it("matches a name with a space in it, written %20 in the declaration", () => {
    for (const url of [
      "https://git.example/o/My%20App.git",
      "ssh://git@git.example/o/My%20App",
      "git@git.example:o/My%20App",
      "git@git.example:o/My App",
    ]) {
      expect(status("git.example/o/My%20App", url), url).toBe("match");
      expect(status("git.example/o/My%20Other", url), url).toBe("drift");
    }
  });

  it("tells a name that ends in .GIT from one that does not, as the address does", () => {
    const url = "https://github.com/my-org/app.GIT";
    expect(status("github.com/my-org/app.GIT", url)).toBe("match");
    expect(status("github.com/my-org/app", url)).toBe("drift");
    expect(status("github.com/my-org/app.GIT", "https://github.com/my-org/app")).toBe("drift");
  });

  it("calls every other place a drift, a longer or shorter name included", () => {
    for (const url of [
      "git@github.com:other/app.git",
      "git@github.com:my-org-2/app.git",
      "git@github.com:my/app.git",
      "git@github.com:other/my-org/app.git",
      "git@gitlab.com:my-org/app.git",
      "git@github.com.evil.example:my-org/app.git",
      "/srv/git/github.com/my-org/app.git",
      "ext::sh -c x",
    ]) {
      expect(status("github.com/my-org", url), url).toBe("drift");
    }
    expect(status("github.com/my-org/app", "git@github.com:my-org/app2.git")).toBe("drift");
    expect(status("github.com/my-org/app", "git@github.com:my-org/")).toBe("drift");
  });

  it("is a drift when any one of several push URLs is elsewhere", () => {
    const verdict = judgePushDestination(
      read("github.com/my-org", "git@github.com:my-org/app.git", "git@mirror.example:x/app.git"),
    );
    expect(verdict.status).toBe("drift");
    expect(verdict.destinations).toEqual([
      { kind: "address", address: "github.com/my-org/app", ...from },
      { kind: "address", address: "mirror.example/x/app", ...from },
    ]);
  });

  it("is a drift when a new branch would go elsewhere than the one checked out", () => {
    const verdict = judgePushDestination({
      path: "../app",
      pushTo: "github.com/new",
      state: "read",
      targets: [
        { remote: "neworg", urls: ["git@github.com:new/app.git"], branches: ["current"] },
        { remote: "origin", urls: ["git@github.com:old/app.git"], branches: ["new"] },
      ],
    });
    expect(verdict).toEqual({
      repo: "../app",
      declared: "github.com/new",
      status: "drift",
      destinations: [
        { kind: "address", address: "github.com/new/app", remote: "neworg", branches: ["current"] },
        { kind: "address", address: "github.com/old/app", remote: "origin", branches: ["new"] },
      ],
    });
  });

  it("does not carry a declaration it cannot read, which may hold a token", () => {
    for (const facts of [
      read("https://secret@github.com/my-org", "git@github.com:my-org/app.git"),
      read(["https://secret@github.com/my-org"], "git@github.com:my-org/app.git"),
      read(null, "git@github.com:my-org/app.git"),
      { path: "../app", pushTo: "https://secret@github.com/my-org", state: "unreachable" },
    ] as RepoPushFacts[]) {
      const verdict = judgePushDestination(facts);
      expect(verdict.status).toBe("invalid");
      expect(JSON.stringify(verdict)).not.toContain("secret");
    }
  });

  it("does not carry a password in a push URL", () => {
    const verdict = judgePushDestination(read(undefined, "https://me:secret@github.com/o/a"));
    expect(verdict).toEqual({
      repo: "../app",
      status: "undeclared",
      destinations: [{ kind: "address", address: "github.com/o/a", ...from }],
    });
    expect(
      judgePushDestination({
        path: ".",
        state: "read",
        targets: [{ remote: null, urls: ["git@h:o/a"], branches: ["current"] }],
      }),
    ).toEqual({
      repo: ".",
      status: "undeclared",
      destinations: [{ kind: "address", address: "h/o/a", branches: ["current"] }],
    });
  });

  it("keeps apart a repo with no remote, one not here, and one git failed on", () => {
    for (const state of ["no_remote", "unreachable", "failed"] as const) {
      expect(judgePushDestination({ path: ".", pushTo: "h/o", state })).toEqual({
        repo: ".",
        declared: "h/o",
        status: state,
        destinations: [],
      });
      expect(judgePushDestination({ path: ".", state }).status).toBe(state);
    }
  });
});

describe("summarizePushDestinations", () => {
  const ok = (...facts: RepoPushFacts[]) => summarizePushDestinations(facts).ok;

  it("stays ok on a roster that declares nothing, whatever git says", () => {
    expect(ok()).toBe(true);
    expect(
      ok(
        read(undefined, "git@github.com:any/app.git"),
        { path: "a", state: "no_remote" },
        { path: "b", state: "unreachable" },
        { path: "c", state: "failed" },
      ),
    ).toBe(true);
  });

  it("is not ok on a drift, a declaration it cannot read, or a declared repo git failed on", () => {
    expect(ok(read("h/o", "git@h:o/a"))).toBe(true);
    expect(ok(read("h/o", "git@h:o/a"), read("h/o", "git@h:x/a"))).toBe(false);
    expect(ok(read("h", "git@h:o/a"))).toBe(false);
    expect(ok({ path: "c", pushTo: "h/o", state: "failed" })).toBe(false);
    expect(ok({ path: "c", pushTo: "h/o", state: "no_remote" })).toBe(true);
    expect(ok({ path: "c", pushTo: "h/o", state: "unreachable" })).toBe(true);
    expect(isPushUnconfirmed(judgePushDestination({ path: "c", state: "failed" }))).toBe(false);
  });
});
