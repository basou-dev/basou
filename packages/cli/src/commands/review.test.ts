import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { basouPaths, createManifest, ensureBasouDirectory, writeManifest } from "@basou/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { doRunReviewRecord } from "./review.js";

const execFileAsync = promisify(execFile);

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_SYSTEM: devNull,
};

const FIXED_WS_ID = "ws_01HXABCDEF1234567890ABCDEF" as const;
const FIXED_DATE = new Date("2026-06-29T03:00:00.000Z");
const FIXED_NOW = new Date("2026-06-30T12:00:00.000Z");

let tmpRepo: string | undefined;
/** Temp dirs created by individual tests, removed with the fixture repo. */
let extraTmp: string[] = [];

beforeEach(async () => {
  extraTmp = [];
  tmpRepo = await mkdtemp(join(tmpdir(), "basou-review-cli-test-"));
  await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], { cwd: tmpRepo, env: ENV });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], {
    cwd: tmpRepo,
    env: ENV,
  });
  await execFileAsync("git", ["config", "user.name", "test"], { cwd: tmpRepo, env: ENV });
});

afterEach(async () => {
  if (tmpRepo !== undefined) {
    await rm(tmpRepo, { recursive: true, force: true });
    tmpRepo = undefined;
  }
  for (const dir of extraTmp) await rm(dir, { recursive: true, force: true });
  extraTmp = [];
  process.exitCode = 0;
  vi.restoreAllMocks();
});

function getTmpRepo(): string {
  if (tmpRepo === undefined) throw new Error("tmpRepo not initialized");
  return tmpRepo;
}

async function setupInitedRepo(): Promise<string> {
  const repo = await realpath(getTmpRepo());
  const paths = await ensureBasouDirectory(repo);
  const manifest = createManifest({
    workspaceName: "fixture-ws",
    now: FIXED_DATE,
    workspaceId: FIXED_WS_ID,
  });
  await writeManifest(paths, manifest);
  return repo;
}

function captureStdout() {
  return vi.spyOn(console, "log").mockImplementation(() => undefined);
}

function joinCalls(spy: ReturnType<typeof captureStdout>): string {
  return spy.mock.calls.map((c) => String(c[0])).join("\n");
}

async function findAdHocSessionId(repo: string): Promise<string> {
  const dirs = (await readdir(basouPaths(repo).sessions)).filter((d) => d.startsWith("ses_"));
  if (dirs.length === 0) throw new Error("no ad-hoc session directory was created");
  return dirs[0] as string;
}

async function readAdHocEvents(repo: string): Promise<Record<string, unknown>[]> {
  const sid = await findAdHocSessionId(repo);
  return (await readFile(join(basouPaths(repo).sessions, sid, "events.jsonl"), "utf8"))
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/**
 * Run `fn` from a fresh directory that is not a git repository and holds a
 * file named `-` with `content`, as both the process cwd and the cwd passed in:
 * a refusal of `-` then shows that it comes before the root lookup and ignores
 * the file.
 */
async function inBareDirWithDashFile(
  content: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "basou-dash-")));
  await writeFile(join(dir, "-"), content);
  const previous = process.cwd();
  process.chdir(dir);
  try {
    await fn(dir);
  } finally {
    process.chdir(previous);
    await rm(dir, { recursive: true, force: true });
  }
}

const ctx = (repo: string, input: string) => ({
  cwd: repo,
  nowProvider: () => FIXED_NOW,
  readInput: async () => input,
});

describe("doRunReviewRecord (ad-hoc path)", () => {
  it("rev-esc: the preview and the result print the reviewer and the target escaped", async () => {
    const repo = await setupInitedRepo();
    const input = JSON.stringify({ reviewer: "rev\u001b[2Jiewer", target: "tar\u009bget\nx" });
    const preview = captureStdout();
    await doRunReviewRecord({ dryRun: true }, ctx(repo, input));
    const recorded = captureStdout();
    await doRunReviewRecord({}, ctx(repo, input));
    for (const out of [preview, recorded]) {
      const body = joinCalls(out);
      expect(body).not.toContain("\u001b");
      expect(body).not.toContain("\u009b");
      expect(body).toContain("by rev\\x1b[2Jiewer of tar\\x9bget\\nx");
    }
  });

  it("rev-1: a minimum record lands in ONE ad-hoc session (4 lifecycle + 1 review)", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    await doRunReviewRecord({}, ctx(repo, '{ "reviewer": "codex", "target": "working-tree" }'));

    const events = await readAdHocEvents(repo);
    expect(events.map((e) => e.type)).toEqual([
      "session_started",
      "session_status_changed",
      "review_recorded",
      "session_status_changed",
      "session_ended",
    ]);
    const review = events.find((e) => e.type === "review_recorded") as Record<string, unknown>;
    expect(review.reviewer).toBe("codex");
    expect(review.target).toBe("working-tree");
    expect(review.source).toBe("local-cli");
    const dirs = (await readdir(basouPaths(repo).sessions)).filter((d) => d.startsWith("ses_"));
    expect(dirs).toHaveLength(1);
  });

  it("rev-2: rich fields are persisted onto the review event", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    const input = JSON.stringify({
      reviewer: "codex",
      target: "PR #145",
      verdict: "needs-attention",
      findings: [{ title: "off-by-one", severity: "medium", location: "src/p.ts:42" }],
      blocked: [{ title: "drop singleton", reason: "design-reversal", why: "settled" }],
    });
    await doRunReviewRecord({}, ctx(repo, input));
    const review = (await readAdHocEvents(repo)).find(
      (e) => e.type === "review_recorded",
    ) as Record<string, unknown>;
    expect(review.verdict).toBe("needs-attention");
    expect(review.findings).toEqual([
      { title: "off-by-one", severity: "medium", location: "src/p.ts:42" },
    ]);
    expect(review.blocked).toEqual([
      { title: "drop singleton", reason: "design-reversal", why: "settled" },
    ]);
  });

  it("rev-2b: repos and commits are persisted, and the text output names the repo count", async () => {
    const repo = await setupInitedRepo();
    const out = captureStdout();
    // A DIFFERENT repository from the one the command runs in, named through a
    // SYMLINK. Both matter: pointing at the workspace repo would let an
    // implementation that ignores `repos` and reports `repositoryRoot` pass,
    // and naming it directly would let one that merely copies `repos` pass.
    const reviewed = await realpath(await mkdtemp(join(tmpdir(), "basou-reviewed-")));
    extraTmp.push(reviewed);
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init"], {
      cwd: reviewed,
      env: ENV,
    });
    const viaLink = join(repo, "link-to-reviewed");
    await symlink(reviewed, viaLink);
    const input = JSON.stringify({
      reviewer: "codex",
      target: "working-tree",
      repos: [viaLink],
      commits: ["a1b2c3d"],
    });
    await doRunReviewRecord({}, ctx(repo, input));
    const review = (await readAdHocEvents(repo)).find(
      (e) => e.type === "review_recorded",
    ) as Record<string, unknown>;
    // The operator's own spelling is preserved, not rewritten...
    expect(review.repos).toEqual([viaLink]);
    expect(review.commits).toEqual(["a1b2c3d"]);
    // ...and what it resolved to is recorded separately: basou's own
    // observation, and the stable binding key.
    expect(review.repos_resolved).toEqual([reviewed]);
    expect(review.repos_resolved).not.toEqual(review.repos);
    expect(review.repos_resolved).not.toEqual([repo]);
    // The repo count is echoed so the agent can see the record is bindable.
    expect(joinCalls(out)).toContain("1 repo");
  });

  it("rev-2f: repos_resolved is derived, never accepted from the piped input", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    await expect(
      doRunReviewRecord(
        {},
        ctx(
          repo,
          JSON.stringify({ reviewer: "c", target: "wt", repos_resolved: ["/somewhere/else"] }),
        ),
      ),
    ).rejects.toThrow(/Unknown field 'repos_resolved'/);
  });

  it("rev-2c: a repos entry that could never bind is rejected before anything is written", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    const input = JSON.stringify({
      reviewer: "codex",
      target: "working-tree",
      repos: [repo, "../elsewhere", join(repo, "src")],
    });
    await expect(doRunReviewRecord({}, ctx(repo, input))).rejects.toThrow(
      /2 of 3 'repos' entries cannot be bound/,
    );
    // Nothing was written: a record that cannot bind is worse than no record.
    const dirs = (await readdir(basouPaths(repo).sessions)).filter((d) => d.startsWith("ses_"));
    expect(dirs).toHaveLength(0);
  });

  it("rev-2d2: the rejection never echoes a path outside the workspace or home", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    // sanitizePath leaves this verbatim, so echoing the value at all would leak it.
    const outside = "/Volumes/Client-Delta/secret/missing";
    const error = await doRunReviewRecord(
      {},
      ctx(repo, JSON.stringify({ reviewer: "c", target: "wt", repos: [outside] })),
    ).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toContain("repos[0]");
    expect(error?.message).not.toContain("Client-Delta");
    expect(error?.message).not.toContain(outside);
  });

  it("rev-2d: the rejection names each offending entry and its cause", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    const missing = join(repo, "no-such-repo");
    const input = JSON.stringify({
      reviewer: "codex",
      target: "wt",
      repos: ["../elsewhere", missing],
    });
    const error = await doRunReviewRecord({}, ctx(repo, input)).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toContain("repos[0] — use an absolute path");
    expect(error?.message).toContain("repos[1] — no such path on this machine");
    // The CLI's error surface is contractually pathless. Naming the entry by
    // index leaks nothing: sanitizePath only relativises paths under the
    // workspace or home and returns anything else verbatim.
    expect(error?.message).not.toContain(missing);
    expect(error?.message).not.toContain("no-such-repo");
  });

  it("rev-2e: --dry-run rejects an unbindable repos entry too", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    await expect(
      doRunReviewRecord(
        { dryRun: true },
        ctx(repo, JSON.stringify({ reviewer: "c", target: "wt", repos: ["../elsewhere"] })),
      ),
    ).rejects.toThrow(/cannot be bound/);
  });

  it("rev-3: an explicit empty blocked array round-trips (reviewed, blocked nothing)", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    await doRunReviewRecord(
      {},
      ctx(repo, '{ "reviewer": "codex", "target": "wt", "blocked": [] }'),
    );
    const review = (await readAdHocEvents(repo)).find(
      (e) => e.type === "review_recorded",
    ) as Record<string, unknown>;
    expect(review.blocked).toEqual([]);
  });

  it("rev-4: text output names reviewer, target, and the ad-hoc session", async () => {
    const repo = await setupInitedRepo();
    const out = captureStdout();
    await doRunReviewRecord(
      {},
      ctx(repo, '{ "reviewer": "codex", "target": "working-tree", "verdict": "pass" }'),
    );
    const stdout = joinCalls(out);
    expect(stdout).toContain("Recorded review by codex of working-tree");
    expect(stdout).toContain("verdict: pass");
    expect(stdout).toContain("in ad-hoc session");
  });

  it("rev-5: --json emits mode, session, event id, and the review payload", async () => {
    const repo = await setupInitedRepo();
    const out = captureStdout();
    await doRunReviewRecord(
      { json: true },
      ctx(repo, '{ "reviewer": "self", "target": "wt", "findings": [{ "title": "x" }] }'),
    );
    const payload = JSON.parse(joinCalls(out)) as Record<string, unknown>;
    expect(payload.mode).toBe("ad-hoc");
    expect(payload.session_status).toBe("completed");
    expect(String(payload.event_id)).toMatch(/^evt_/);
    expect(payload.review).toEqual({
      reviewer: "self",
      target: "wt",
      findings: [{ title: "x" }],
    });
  });

  it("rev-6: --dry-run validates and previews without writing", async () => {
    const repo = await setupInitedRepo();
    const out = captureStdout();
    await doRunReviewRecord(
      { dryRun: true },
      ctx(repo, '{ "reviewer": "codex", "target": "wt", "blocked": [] }'),
    );
    const stdout = joinCalls(out);
    expect(stdout).toContain("Would record review by codex of wt");
    expect(stdout).toContain("dry run; nothing written");
    const dirs = (await readdir(basouPaths(repo).sessions)).filter((d) => d.startsWith("ses_"));
    expect(dirs).toHaveLength(0);
  });
});

describe("doRunReviewRecord (validation errors surface to the agent)", () => {
  it("rev-err-1: a missing reviewer rejects without writing a session", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    await expect(doRunReviewRecord({}, ctx(repo, '{ "target": "wt" }'))).rejects.toThrow(
      /reviewer must be/,
    );
    const dirs = (await readdir(basouPaths(repo).sessions)).filter((d) => d.startsWith("ses_"));
    expect(dirs).toHaveLength(0);
  });

  it("rev-err-2: an array input is rejected (one invocation = one review)", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    await expect(
      doRunReviewRecord({}, ctx(repo, '[{ "reviewer": "codex", "target": "wt" }]')),
    ).rejects.toThrow(/single JSON object/);
  });

  it("rev-err-3: an unknown blocked reason rejects", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    await expect(
      doRunReviewRecord(
        {},
        ctx(
          repo,
          '{ "reviewer": "c", "target": "wt", "blocked": [{ "title": "x", "reason": "nit" }] }',
        ),
      ),
    ).rejects.toThrow(/blocked\[0\]\.reason must be one of/);
  });

  it("rev-err-4: --file - is refused as reserved for stdin, before the root lookup and whatever is on disk", async () => {
    const input = '{ "reviewer": "codex", "target": "wt" }';
    const readInput = vi.fn(async () => input);
    await inBareDirWithDashFile(input, async (dir) => {
      for (const extra of [{}, { dryRun: true }, { json: true }, { verbose: true }]) {
        await expect(
          doRunReviewRecord(
            { file: "-", ...extra },
            { cwd: dir, nowProvider: () => FIXED_NOW, readInput },
          ),
          JSON.stringify(extra),
        ).rejects.toHaveProperty(
          "message",
          "--file - is refused: - is reserved for standard input. " +
            "Omit --file to read stdin, or pass --file ./- to read a file named -.",
        );
      }
    });
    expect(readInput).not.toHaveBeenCalled();
  });

  it("rev-err-6: a --file that cannot be read is refused with a fixed message that carries no path", async () => {
    const repo = await setupInitedRepo();
    await mkdir(join(repo, "a-directory"));
    await writeFile(join(repo, "locked.json"), "[]");
    await chmod(join(repo, "locked.json"), 0o000);
    const cases: Array<[string, string]> = [
      [join(repo, "missing.json"), "--file names a file that does not exist"],
      [join(repo, "a-directory"), "--file names a directory, not a file"],
    ];
    // Root reads a 0o000 file anyway, so the permission case only means
    // something for an ordinary user.
    if (process.getuid?.() !== 0) {
      cases.push([join(repo, "locked.json"), "Could not read the file --file names"]);
    }
    for (const [file, message] of cases) {
      await expect(
        doRunReviewRecord({ file }, { cwd: repo, nowProvider: () => FIXED_NOW }),
        file,
      ).rejects.toHaveProperty("message", message);
    }
    const dirs = (await readdir(basouPaths(repo).sessions)).filter((d) => d.startsWith("ses_"));
    expect(dirs).toHaveLength(0);
  });

  it("rev-err-7: a relative --file is read from the working directory, not the workspace root", async () => {
    const repo = await setupInitedRepo();
    const sub = join(repo, "sub");
    await mkdir(sub);
    await writeFile(join(sub, "rev.json"), '{ "reviewer": "from-sub", "target": "wt" }');
    await writeFile(join(repo, "rev.json"), '{ "reviewer": "from-root", "target": "wt" }');
    captureStdout();
    const previous = process.cwd();
    process.chdir(sub);
    try {
      await doRunReviewRecord({ file: "rev.json" }, { cwd: sub, nowProvider: () => FIXED_NOW });
    } finally {
      process.chdir(previous);
    }
    const reviews = (await readAdHocEvents(repo)).filter((e) => e.type === "review_recorded");
    expect(reviews.map((e) => e.reviewer)).toEqual(["from-sub"]);
  });

  it("rev-err-5: a --file path that names a file called - is read", async () => {
    const repo = await setupInitedRepo();
    captureStdout();
    await writeFile(join(repo, "-"), '{ "reviewer": "from-dash-file", "target": "wt" }', "utf8");
    await doRunReviewRecord({ file: join(repo, "-") }, { cwd: repo, nowProvider: () => FIXED_NOW });
    const reviews = (await readAdHocEvents(repo)).filter((e) => e.type === "review_recorded");
    expect(reviews.map((e) => e.reviewer)).toEqual(["from-dash-file"]);
  });
});

describe("doRunReviewRecord (workspace guard)", () => {
  it("rev-ws-1: an uninitialized workspace fails with an actionable hint", async () => {
    const repo = await realpath(getTmpRepo()); // git repo but no `basou init`
    captureStdout();
    await expect(
      doRunReviewRecord({}, ctx(repo, '{ "reviewer": "codex", "target": "wt" }')),
    ).rejects.toThrow(/Workspace not initialized/);
  });
});
