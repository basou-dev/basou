import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  basouPaths,
  CLAUDE_MESSAGE_REMINDER_LEAD,
  CLAUDE_TOOL_REMINDER_LEAD,
  CODEX_REMINDER_LEAD,
  createManifest,
  ensureBasouDirectory,
  evaluateStopHook,
  FailedToFinalizeError,
  hookNoticeStrings,
  PROTOCOL_END,
  PROTOCOL_START,
  parseProtocolStamp,
  protocolBlockHash,
  readManifest,
  readSessionObservation,
  renderProtocolStamp,
  STOP_HOOK_TIMEOUT_SECONDS,
  viewStrings,
  writeManifest,
  writeYamlFile,
} from "@basou/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  codexHookStateKey,
  commandHandlerFields,
  computeCodexHookIdentityHash,
} from "../lib/codex-hook-trust.js";
import { failedToFinalizeClassifier } from "../lib/error-render.js";
import {
  findForeignWorkspaceNames,
  preparePositionHandover,
} from "../lib/foreign-workspace-warn.js";
import { SESSION_START_NOTICES } from "../lib/session-start-notice.js";
import { doRunDecisionCapture, doRunDecisionRecord, doRunDecisionVoid } from "./decision.js";
import {
  CODEX_STOP_LEAD,
  doRunCodexHookInstall,
  doRunCodexHookStatus,
  doRunCodexHookUninstall,
  doRunHookInstall,
  doRunHookPostToolUse,
  doRunHookSessionStart,
  doRunHookStatus,
  doRunHookStop,
  doRunHookUninstall,
  doRunHookUserPromptSubmit,
  type HookInstallContext,
  type HookInstallOptions,
  type HookPostToolUseOptions,
  type HookSessionStartContext,
  type HookStopContext,
  parseMinEdits,
  readClaudeUpdateHook,
  readTranscriptBounded,
  registerHookCommand,
  renderRegisteredWorkspacePosition,
  runHookInstall,
  runHookPostToolUse,
  runHookSessionStart,
  writeHookOutput,
} from "./hook.js";
import { doRunNote } from "./note.js";
import { renderOrientationForRoot } from "./orient.js";
import { doRunProtocolSync, MANAGED_NOTE } from "./protocol.js";
import { doRunReviewRecord } from "./review.js";

/** A transcript line for one assistant message carrying N read-only Bash commands. */
function bashLine(n: number): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: "2026-06-24T00:00:00.000Z",
    message: {
      content: Array.from({ length: n }, (_, i) => ({
        type: "tool_use",
        name: "Bash",
        input: { command: `echo ${i}` },
      })),
    },
  });
}

/** A transcript line for one assistant message carrying N file edits. */
function editLine(n: number): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: "2026-06-24T00:00:00.000Z",
    message: {
      content: Array.from({ length: n }, (_, i) => ({
        type: "tool_use",
        name: "Edit",
        input: { file_path: `/x/f${i}.ts` },
      })),
    },
  });
}

/** A transcript line for one assistant message running a single Bash command. */
function cmdLine(command: string): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: "2026-06-24T00:00:00.000Z",
    message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] },
  });
}

/**
 * A path inside this suite's own temp directory that nothing creates.
 *
 * The protocol-update gate reads the file the protocol block is rendered into
 * (`~/.claude/CLAUDE.md`) unless told otherwise, so every run below pins it
 * here and the suite stays hermetic. A fixed name in the shared tmpdir would
 * make "absent" an assumption about a directory other processes write to,
 * rather than a property of the suite.
 */
let absentProtocolTarget: string;
let hookSuiteDir: string;

beforeEach(async () => {
  hookSuiteDir = await mkdtemp(join(tmpdir(), "basou-hook-suite-"));
  absentProtocolTarget = join(hookSuiteDir, "absent-CLAUDE.md");
});

afterEach(async () => {
  await rm(hookSuiteDir, { recursive: true, force: true });
});

/**
 * Drive doRunHookStop with injected stdin + transcript, returning what it wrote.
 *
 * `transcript` feeds the capture / review gates through the injected reader;
 * the protocol gate reads `transcript_path` from disk for real (it needs the
 * HEAD of the file to date the session, and a full scan to dedupe), so a test
 * exercising it writes a real transcript and passes its path in `stdin`.
 */
async function run(
  stdin: unknown,
  transcript: string | { error: true },
  opts: { minEdits?: number; block?: boolean; requireReview?: boolean } = {},
  paths: { protocolTargetPath?: string } = {},
): Promise<string> {
  let out = "";
  const ctx: HookStopContext = {
    readStdin: async () => (typeof stdin === "string" ? stdin : JSON.stringify(stdin)),
    readTranscript: async () => {
      if (typeof transcript !== "string") throw new Error("unreadable");
      return transcript;
    },
    write: (text) => {
      out += text;
    },
    protocolTargetPath: paths.protocolTargetPath ?? absentProtocolTarget,
    // The git observation has its own tests; injecting a no-op keeps these
    // hermetic (no real portfolio, no repository under the test's cwd).
    observe: async () => {},
  };
  await doRunHookStop(opts, ctx);
  return out;
}

function nudgeContext(out: string): string {
  expect(out.length).toBeGreaterThan(0);
  const parsed = JSON.parse(out) as {
    hookSpecificOutput: { hookEventName: string; additionalContext: string };
  };
  expect(parsed.hookSpecificOutput.hookEventName).toBe("Stop");
  return parsed.hookSpecificOutput.additionalContext;
}

describe("doRunHookStop", () => {
  it("emits a Stop additionalContext nudge for a substantive, uncaptured session", async () => {
    const out = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      [editLine(2)].join("\n"),
    );
    const context = nudgeContext(out);
    expect(context).toContain("basou decision capture");
    expect(context).toContain("basou note");
  });

  it("stays silent for a read-only Bash session (no edits / no strong signal)", async () => {
    const out = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      [bashLine(8)].join("\n"),
    );
    expect(out).toBe("");
  });

  it("stays silent when the session already captured", async () => {
    const transcript = [
      editLine(3),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", name: "Bash", input: { command: "basou note x" } }],
        },
      }),
    ].join("\n");
    const out = await run({ transcript_path: "/t.jsonl", stop_hook_active: false }, transcript);
    expect(out).toBe("");
  });

  it("stays silent when stop_hook_active is true (loop guard)", async () => {
    const out = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: true },
      [editLine(5)].join("\n"),
    );
    expect(out).toBe("");
  });

  it("stays silent for a single trivial edit (below the edit threshold)", async () => {
    const out = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      [editLine(1)].join("\n"),
    );
    expect(out).toBe("");
  });

  it("respects a custom --min-edits threshold", async () => {
    const out = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      [editLine(1)].join("\n"),
      { minEdits: 1 },
    );
    expect(nudgeContext(out)).toContain("basou decision capture");
  });

  it("skips blank and malformed transcript lines without failing", async () => {
    const transcript = ["", "not json", editLine(2), "  ", "{bad"].join("\n");
    const out = await run({ transcript_path: "/t.jsonl", stop_hook_active: false }, transcript);
    expect(nudgeContext(out)).toContain("basou decision capture");
  });

  it("fails open on empty stdin", async () => {
    const out = await run("", [editLine(2)].join("\n"));
    expect(out).toBe("");
  });

  it("fails open on malformed stdin JSON", async () => {
    const out = await run("{not json", [editLine(2)].join("\n"));
    expect(out).toBe("");
  });

  it("fails open when transcript_path is missing", async () => {
    const out = await run({ stop_hook_active: false }, [editLine(2)].join("\n"));
    expect(out).toBe("");
  });

  it("fails open when the transcript cannot be read", async () => {
    const out = await run(
      { transcript_path: "/missing.jsonl", stop_hook_active: false },
      { error: true },
    );
    expect(out).toBe("");
  });

  it("treats a missing stop_hook_active as not-active", async () => {
    const out = await run({ transcript_path: "/t.jsonl" }, [editLine(2)].join("\n"));
    expect(nudgeContext(out)).toContain("basou decision capture");
  });
});

describe("doRunHookStop --block (opt-in enforcement)", () => {
  it("emits a decision:block with the same reason text for a substantive session", async () => {
    const out = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      [editLine(2)].join("\n"),
      { block: true },
    );
    const parsed = JSON.parse(out) as { decision: string; reason: string };
    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toContain("basou decision capture");
    // The blocking envelope carries no advisory hookSpecificOutput.
    expect(out).not.toContain("hookSpecificOutput");
  });

  it("still honors the loop guard (silent when stop_hook_active)", async () => {
    const out = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: true },
      [editLine(5)].join("\n"),
      { block: true },
    );
    expect(out).toBe("");
  });

  it("stays silent for a non-substantive session even with --block", async () => {
    const out = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      [bashLine(8)].join("\n"),
      { block: true },
    );
    expect(out).toBe("");
  });
});

describe("doRunHookStop --require-review (opt-in review gate)", () => {
  // A substantive-code session that shipped (git push) without a review record.
  const shippedTranscript = [editLine(2), cmdLine("git push origin main")].join("\n");

  it("ignores the review verdict by default (byte-identical capture-only output)", async () => {
    // Without --require-review, a shipped-without-review session that is also
    // already captured stays completely silent — the review verdict is not read.
    const transcript = [
      editLine(2),
      cmdLine("basou decision capture <<'JSON'\n[]\nJSON"),
      cmdLine("git push origin main"),
    ].join("\n");
    const out = await run({ transcript_path: "/t.jsonl", stop_hook_active: false }, transcript);
    expect(out).toBe("");
  });

  it("emits a review nudge when a shipped session recorded no review", async () => {
    const out = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      shippedTranscript,
      {
        requireReview: true,
      },
    );
    const context = nudgeContext(out);
    expect(context).toContain("basou review record");
    expect(context).toContain("shipped");
  });

  it("composes the capture and review nudges into one envelope when both fire", async () => {
    // Substantive + uncaptured (capture fires) AND shipped without review
    // (review fires) → a single envelope carrying both reminders.
    const out = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      shippedTranscript,
      {
        requireReview: true,
      },
    );
    const context = nudgeContext(out);
    expect(context).toContain("basou decision capture");
    expect(context).toContain("basou review record");
  });

  it("emits a review-ONLY nudge when capture is satisfied but the shipped session was not reviewed", async () => {
    // capture silent (already_captured via decision capture) + review fires
    // (shipped without a review record). This is the independent-gate case: the
    // review part must be emitted on its own, NOT gated behind a capture nudge —
    // a regression to the old `kind !== "nudge"` early return would drop it.
    const transcript = [
      editLine(2),
      cmdLine("basou decision capture <<'JSON'\n[]\nJSON"),
      cmdLine("git push origin main"),
    ].join("\n");
    const out = await run({ transcript_path: "/t.jsonl", stop_hook_active: false }, transcript, {
      requireReview: true,
    });
    const context = nudgeContext(out);
    expect(context).toContain("basou review record");
    // Capture was satisfied, so its reminder must NOT appear.
    expect(context).not.toContain("basou decision capture");
  });

  it("stays silent when the shipped session already recorded a review", async () => {
    const transcript = [
      editLine(2),
      cmdLine("git push origin main"),
      cmdLine("basou review record --file r.json"),
      cmdLine("basou decision capture <<'JSON'\n[]\nJSON"),
    ].join("\n");
    const out = await run({ transcript_path: "/t.jsonl", stop_hook_active: false }, transcript, {
      requireReview: true,
    });
    expect(out).toBe("");
  });

  it("blocks with the review reason under --require-review --block", async () => {
    const out = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      shippedTranscript,
      {
        requireReview: true,
        block: true,
      },
    );
    const parsed = JSON.parse(out) as { decision: string; reason: string };
    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toContain("basou review record");
    expect(out).not.toContain("hookSpecificOutput");
  });

  it("does not fire the review gate for a dry-run push", async () => {
    const transcript = [editLine(2), cmdLine("git push --dry-run")].join("\n");
    const out = await run({ transcript_path: "/t.jsonl", stop_hook_active: false }, transcript, {
      requireReview: true,
    });
    // Capture still fires (substantive + uncaptured), but the review part must not.
    const context = nudgeContext(out);
    expect(context).toContain("basou decision capture");
    expect(context).not.toContain("basou review record");
  });

  it("blocks once for a ship, not again on a later turn that shipped nothing", async () => {
    // The blocked turn's feedback is recorded in the transcript the next turn's
    // hook reads; the mark in it says this ship was already reminded about.
    const shipped = [
      editLine(2),
      cmdLine("basou decision capture <<'JSON'\n[]\nJSON"),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "toolu_01ship",
              name: "Bash",
              input: { command: "git push origin main" },
            },
          ],
        },
      }),
    ];
    const opts = { requireReview: true, block: true };
    const first = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      shipped.join("\n"),
      opts,
    );
    const { reason } = JSON.parse(first) as { decision: string; reason: string };
    expect(reason).toContain("(basou:review-reminded:toolu_01ship)");

    const laterTurn = [
      ...shipped,
      JSON.stringify({
        type: "user",
        isMeta: true,
        message: { role: "user", content: `Stop hook feedback:\n${reason}` },
      }),
      JSON.stringify({ type: "user", message: { role: "user", content: "next" } }),
      cmdLine("git status"),
    ].join("\n");
    const second = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      laterTurn,
      opts,
    );
    expect(second).toBe("");
  });

  it("finds the mark when the review reminder came after the capture reminder in one envelope", async () => {
    // Nothing was captured, so both reminders fire and the review part comes
    // last; the next turn still owes the capture, but not this ship's review.
    const shipped = [
      editLine(2),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "toolu_01both",
              name: "Bash",
              input: { command: "gh pr create --fill" },
            },
          ],
        },
      }),
    ];
    const opts = { requireReview: true, block: true };
    const first = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      shipped.join("\n"),
      opts,
    );
    const { reason } = JSON.parse(first) as { decision: string; reason: string };
    expect(reason.indexOf("basou decision capture")).toBeLessThan(
      reason.indexOf("basou:review-reminded:toolu_01both"),
    );

    const laterTurn = [
      ...shipped,
      JSON.stringify({
        type: "user",
        isMeta: true,
        message: { role: "user", content: `Stop hook feedback:\n${reason}` },
      }),
      JSON.stringify({ type: "user", message: { role: "user", content: "next" } }),
      cmdLine("git status"),
    ].join("\n");
    const second = await run(
      { transcript_path: "/t.jsonl", stop_hook_active: false },
      laterTurn,
      opts,
    );
    const { reason: again } = JSON.parse(second) as { decision: string; reason: string };
    expect(again).toContain("basou decision capture");
    expect(again).not.toContain("recorded no review");
  });
});

describe("hook install / uninstall / status", () => {
  let dir: string;
  let settingsPath: string;
  let logs: string[];
  let logSpy: ReturnType<typeof vi.spyOn>;
  const cliEntry = "/abs/basou/packages/cli/dist/index.js";
  const ctx: HookInstallContext = { resolveCliEntry: () => cliEntry };
  const noticeCmd = `node '${cliEntry}' hook stop --notice 2>/dev/null || true`;
  const blockingCmd = `node '${cliEntry}' hook stop --block 2>/dev/null || true`;
  const reviewCmd = `node '${cliEntry}' hook stop --notice --require-review 2>/dev/null || true`;
  const blockingReviewCmd = `node '${cliEntry}' hook stop --block --require-review 2>/dev/null || true`;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "basou-hook-install-"));
    settingsPath = join(dir, "settings.json");
    logs = [];
    logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg));
    });
  });
  afterEach(async () => {
    logSpy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  });

  async function readSettings(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(settingsPath, "utf8"));
  }

  it("installs the notice form into a non-existent settings.json", async () => {
    await doRunHookInstall({ settings: settingsPath }, ctx);
    const settings = (await readSettings()) as {
      hooks: { Stop: Array<{ hooks: Array<{ command: string; timeout: number }> }> };
    };
    expect(settings.hooks.Stop[0]?.hooks[0]?.command).toBe(noticeCmd);
    expect(settings.hooks.Stop[0]?.hooks[0]?.timeout).toBe(20);
    expect(logs.join("\n")).toContain("Installed");
  });

  it("preserves existing settings keys and a foreign SessionStart hook", async () => {
    await writeFile(
      settingsPath,
      `${JSON.stringify(
        {
          model: "opus",
          hooks: {
            SessionStart: [
              { matcher: "*", hooks: [{ type: "command", command: "node x orient" }] },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );
    await doRunHookInstall({ settings: settingsPath }, ctx);
    const settings = (await readSettings()) as {
      model: string;
      hooks: { SessionStart: unknown[]; Stop: unknown[] };
    };
    expect(settings.model).toBe("opus");
    // `node x orient` is not basou's shape (no basou entry path), so it is left
    // exactly as written and basou's own SessionStart group is added beside it.
    expect(settings.hooks.SessionStart).toHaveLength(2);
    expect(settings.hooks.SessionStart[0]).toEqual({
      matcher: "*",
      hooks: [{ type: "command", command: "node x orient" }],
    });
    expect(settings.hooks.Stop).toHaveLength(1);
  });

  describe("the SessionStart half", () => {
    const sessionStartCmd = `node '${cliEntry}' hook session-start 2>/dev/null || true`;
    /** What this machine had, and what basou's own reference told users to write. */
    const handOrient = `node ${cliEntry} orient 2>/dev/null || true`;

    type Groups = Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>;
    async function sessionStartGroups(): Promise<Groups> {
      const settings = (await readSettings()) as { hooks?: { SessionStart?: Groups } };
      return settings.hooks?.SessionStart ?? [];
    }
    async function writeSettingsJson(value: unknown, indent = 2): Promise<void> {
      await writeFile(settingsPath, `${JSON.stringify(value, null, indent)}\n`);
    }
    const withSessionStart = (groups: Groups, extra: Record<string, unknown> = {}) => ({
      hooks: { SessionStart: groups, ...extra },
    });
    const backupPath = () => `${settingsPath}.basou-bak`;

    it("installs it beside the Stop hook, and says what it is for", async () => {
      await doRunHookInstall({ settings: settingsPath }, ctx);
      expect(await sessionStartGroups()).toEqual([
        {
          matcher: "startup|resume|clear",
          hooks: [{ type: "command", command: sessionStartCmd, timeout: 30 }],
        },
      ]);
      expect(logs.join("\n")).toContain("Installed the basou SessionStart hook");
      expect(logs.join("\n")).toContain("changes through the shell");
    });

    it("replaces a hand-registered `basou orient` in place, keeps its matcher, and names both differences", async () => {
      await writeSettingsJson(
        withSessionStart([
          { matcher: "*", hooks: [{ type: "command", command: handOrient, timeout: 20 }] },
        ]),
      );
      await doRunHookInstall({ settings: settingsPath }, ctx);
      expect(await sessionStartGroups()).toEqual([
        { matcher: "*", hooks: [{ type: "command", command: sessionStartCmd, timeout: 30 }] },
      ]);
      const out = logs.join("\n");
      expect(out).toContain("Replaced the hand-registered 'basou orient' SessionStart hook");
      expect(out).toContain("registered in ~/.basou/portfolio.yaml");
      expect(out).toContain("does not rewrite .basou/orientation.md");
      expect(out).toContain("It differs in two ways");
      // `basou orient` withholds the same lines now, so that is no difference.
      expect(out).not.toContain("names another registered workspace");
    });

    it("leaves a flagged `basou orient --quiet` alone: it never delivered a position", async () => {
      const quiet = "basou orient --quiet 2>/dev/null || true";
      await writeSettingsJson(
        withSessionStart([{ matcher: "startup", hooks: [{ type: "command", command: quiet }] }]),
      );
      await doRunHookInstall({ settings: settingsPath }, ctx);
      const groups = await sessionStartGroups();
      expect(groups[0]).toEqual({
        matcher: "startup",
        hooks: [{ type: "command", command: quiet }],
      });
      expect(logs.join("\n")).not.toContain("Replaced");
      expect(logs.join("\n")).toContain("inside a longer command");
    });

    it("writes nothing, and takes no backup, when every hook is right but the file is formatted differently", async () => {
      await doRunHookInstall({ settings: settingsPath }, ctx);
      const settings = await readSettings();
      await writeFile(settingsPath, JSON.stringify(settings, null, 4)); // 4 spaces, no newline
      const before = await readFile(settingsPath, "utf8");
      await rm(backupPath(), { force: true });
      logs.length = 0;

      await doRunHookInstall({ settings: settingsPath }, ctx);

      expect(await readFile(settingsPath, "utf8")).toBe(before);
      await expect(access(backupPath())).rejects.toThrow();
      expect(logs).toEqual([
        "The basou Stop hook is already registered (shows you one line and holds no turn, capture); no change.",
        "The basou PostToolUse and UserPromptSubmit hooks are already registered; no change.",
        "The basou SessionStart hook is already registered; no change.",
      ]);
    });

    it("dry-run says it would replace, and writes nothing", async () => {
      await writeSettingsJson(
        withSessionStart([{ hooks: [{ type: "command", command: handOrient }] }]),
      );
      const body = await readFile(settingsPath, "utf8");
      await doRunHookInstall({ settings: settingsPath, dryRun: true }, ctx);
      expect(await readFile(settingsPath, "utf8")).toBe(body);
      await expect(access(backupPath())).rejects.toThrow();
      const out = logs.join("\n");
      expect(out).toContain(
        "[dry-run] Would replace the hand-registered 'basou orient' SessionStart hook",
      );
      expect(out).toContain("[dry-run] Would install the basou Stop hook");
    });

    it("dry-run and a no-change run still say when the position may arrive twice", async () => {
      const compound = `cd ~/work && node ${cliEntry} orient`;
      await doRunHookInstall({ settings: settingsPath }, ctx);
      const settings = (await readSettings()) as { hooks: { SessionStart: Groups } };
      settings.hooks.SessionStart.push({ hooks: [{ type: "command", command: compound }] });
      await writeSettingsJson(settings);

      for (const dryRun of [true, false]) {
        logs.length = 0;
        await doRunHookInstall({ settings: settingsPath, ...(dryRun ? { dryRun } : {}) }, ctx);
        expect(logs.join("\n")).toContain("may receive the position twice");
      }
    });

    it("--no-session-start registers the Stop hook only, and leaves SessionStart as written", async () => {
      await writeSettingsJson(
        withSessionStart([{ hooks: [{ type: "command", command: handOrient }] }]),
      );
      await doRunHookInstall({ settings: settingsPath, noSessionStart: true }, ctx);
      expect(await sessionStartGroups()).toEqual([
        { hooks: [{ type: "command", command: handOrient }] },
      ]);
      expect(logs.join("\n")).toContain("left as it is (--no-session-start)");
    });

    it("says nothing about 'twice' when --no-session-start added no hook beside a compound one", async () => {
      await writeSettingsJson(
        withSessionStart([{ hooks: [{ type: "command", command: "cd ~/work && basou orient" }] }]),
      );
      await doRunHookInstall({ settings: settingsPath, noSessionStart: true }, ctx);
      expect(logs.join("\n")).not.toContain("twice");
    });

    it("still installs the Stop hook when SessionStart is not a list, and says why it skipped it", async () => {
      await writeSettingsJson({ hooks: { SessionStart: { oops: true } } });
      await doRunHookInstall({ settings: settingsPath, block: true, minEdits: 3 }, ctx);
      const settings = (await readSettings()) as {
        hooks: { Stop: unknown[]; SessionStart: unknown };
      };
      expect(settings.hooks.Stop).toHaveLength(1);
      expect(settings.hooks.SessionStart).toEqual({ oops: true });
      expect(logs.join("\n")).toContain("SessionStart hook was NOT installed");
      expect(logs.join("\n")).toContain("re-run 'basou hook install --block --min-edits 3'.");
      expect(process.exitCode ?? 0).toBe(0);
    });

    it("keeps two basou entries under different matchers, and says a source both match gets it twice", async () => {
      await writeSettingsJson(
        withSessionStart([
          { matcher: "*", hooks: [{ type: "command", command: handOrient }] },
          {
            matcher: "startup|resume|clear",
            hooks: [{ type: "command", command: sessionStartCmd, timeout: 30 }],
          },
        ]),
      );
      await doRunHookInstall({ settings: settingsPath }, ctx);
      expect((await sessionStartGroups()).map((g) => g.matcher)).toEqual([
        "*",
        "startup|resume|clear",
      ]);
      expect(logs.join("\n")).toContain("2 basou SessionStart hooks remain");
    });

    it("uninstall removes both hooks, and the hand-registered orient too", async () => {
      await writeSettingsJson({
        model: "opus",
        ...withSessionStart([{ hooks: [{ type: "command", command: handOrient }] }], {
          Stop: [{ hooks: [{ type: "command", command: noticeCmd }] }],
        }),
      });
      await doRunHookUninstall({ settings: settingsPath });
      expect(await readSettings()).toEqual({ model: "opus" });
      expect(logs).toEqual([
        "Removed the basou Stop hook from settings.json.",
        "Removed the basou SessionStart hook from settings.json.",
      ]);
    });

    describe("status", () => {
      it("says what a missing hook costs", async () => {
        await doRunHookStatus({ settings: settingsPath });
        expect(logs.join("\n")).toContain("basou SessionStart hook: not registered");
        expect(logs.join("\n")).toContain("are not observed");
      });

      it("names a hand-registered orient", async () => {
        await writeSettingsJson(
          withSessionStart([{ matcher: "*", hooks: [{ type: "command", command: handOrient }] }]),
        );
        await doRunHookStatus({ settings: settingsPath });
        expect(logs.join("\n")).toContain(
          "'basou orient' registered by hand, fires on every session source",
        );
      });

      it("reports the working hook even when an orient sits before it", async () => {
        await writeSettingsJson(
          withSessionStart([
            { matcher: "resume", hooks: [{ type: "command", command: handOrient }] },
            { matcher: "startup", hooks: [{ type: "command", command: sessionStartCmd }] },
          ]),
        );
        await doRunHookStatus({ settings: settingsPath });
        const out = logs.join("\n");
        expect(out).toContain("basou SessionStart hook: registered, fires on startup.");
        expect(out.indexOf("registered, fires on startup")).toBeLessThan(
          out.indexOf("'basou orient' registered by hand"),
        );
      });

      it("does not claim 'no position' when a compound command delivers one", async () => {
        await writeSettingsJson(
          withSessionStart([
            { hooks: [{ type: "command", command: "cd ~/work && basou orient" }] },
          ]),
        );
        await doRunHookStatus({ settings: settingsPath });
        const out = logs.join("\n");
        expect(out).not.toContain("Sessions get no position at start");
        expect(out).toContain("not registered by basou");
        expect(out).not.toContain("twice");
      });

      it("says the position may arrive twice when a compound command sits beside basou's", async () => {
        await writeSettingsJson(
          withSessionStart([
            { hooks: [{ type: "command", command: "cd ~/work && basou orient" }] },
            { matcher: "startup", hooks: [{ type: "command", command: sessionStartCmd }] },
          ]),
        );
        await doRunHookStatus({ settings: settingsPath });
        expect(logs.join("\n")).toContain("may receive the position twice");
      });

      it("says it cannot tell when SessionStart is not a list", async () => {
        await writeSettingsJson({ hooks: { SessionStart: { oops: true } } });
        await doRunHookStatus({ settings: settingsPath });
        expect(logs.join("\n")).toContain("cannot tell");
      });
    });

    describe("through the real command line", () => {
      async function cli(...args: string[]): Promise<void> {
        const program = new Command().exitOverride();
        registerHookCommand(program);
        await program.parseAsync(["node", "basou", "hook", ...args], { from: "node" });
      }

      it("--ship-by is taken, and left out of the help: only install writes it", async () => {
        const program = new Command().exitOverride();
        registerHookCommand(program);
        const handler = program.commands[0]?.commands.find((c) => c.name() === "post-tool-use");
        expect(handler?.options.map((option) => option.long)).toContain("--ship-by");
        expect(handler?.helpInformation()).toContain("--require-review");
        expect(handler?.helpInformation()).not.toContain("--ship-by");
      });

      it("--no-session-start reaches install", async () => {
        await cli("install", "--settings", settingsPath, "--no-session-start");
        expect(await sessionStartGroups()).toEqual([]);
        expect(logs.join("\n")).toContain("left as it is (--no-session-start)");
      });

      it("target codex refuses --no-session-start instead of installing the SessionStart hook", async () => {
        const hooksPath = join(dir, "hooks.json");
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          await cli("install", "codex", "--hooks", hooksPath, "--no-session-start");
        } finally {
          errSpy.mockRestore();
        }
        expect(process.exitCode).toBe(1);
        process.exitCode = 0;
        await expect(access(hooksPath)).rejects.toThrow();
      });
    });
  });

  it("is idempotent: re-installing the same mode reports no change", async () => {
    await doRunHookInstall({ settings: settingsPath }, ctx);
    logs.length = 0;
    await doRunHookInstall({ settings: settingsPath }, ctx);
    expect(logs.join("\n")).toContain("already registered");
  });

  describe("the two hooks that remind the agent", () => {
    type Registered = Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    /** Every command registered for an event, in order. */
    async function commands(event: string): Promise<string[]> {
      const { hooks } = (await readSettings()) as { hooks?: Registered };
      return (hooks?.[event] ?? []).flatMap((group) => group.hooks.map((hook) => hook.command));
    }
    const hook = (rest: string): string => `node '${cliEntry}' hook ${rest} 2>/dev/null || true`;

    it("are installed with the notice, with the same gates, and reported", async () => {
      await doRunHookInstall({ settings: settingsPath, requireReview: true, minEdits: 4 }, ctx);
      const gates = "--require-review --min-edits 4";
      expect(await commands("PostToolUse")).toEqual([
        hook(`post-tool-use ${gates}`),
        hook(`post-tool-use --ship-by git ${gates}`),
        hook(`post-tool-use --ship-by gh ${gates}`),
      ]);
      expect(await commands("UserPromptSubmit")).toEqual([hook(`user-prompt-submit ${gates}`)]);
      expect(await commands("Stop")).toEqual([hook(`stop --notice ${gates}`)]);
      expect(logs).toContain(
        "Installed the basou PostToolUse and UserPromptSubmit hooks: the agent is reminded while it works, and with your next message when it recorded nothing.",
      );
      logs.length = 0;
      await doRunHookInstall({ settings: settingsPath }, ctx);
      expect(logs).toContain("Updated the basou PostToolUse and UserPromptSubmit hooks.");
      expect(logs).toContain(
        "note: the hooks registered before had --require-review and --min-edits 4, which this install was not given. Run 'basou hook install --require-review --min-edits 4' to have that too.",
      );
      logs.length = 0;
      await doRunHookStatus({ settings: settingsPath });
      expect(logs).toContain(
        "basou PostToolUse hook: registered, reminds the agent while it works (capture).",
      );
      expect(logs).toContain(
        "basou UserPromptSubmit hook: registered, reminds the agent with your next message when it recorded nothing (capture).",
      );
    });

    it("keep their gates through what status and install say to run", async () => {
      const registered = (...stops: string[]): string =>
        JSON.stringify({
          hooks: { Stop: stops.map((command) => ({ hooks: [{ type: "command", command }] })) },
        });
      const status = async (settings: string): Promise<string> => {
        await writeFile(settingsPath, settings);
        logs.length = 0;
        await doRunHookStatus({ settings: settingsPath });
        return logs.join("\n");
      };
      const dryRun = async (options: HookInstallOptions): Promise<string[]> => {
        logs.length = 0;
        await doRunHookInstall({ settings: settingsPath, dryRun: true, ...options }, ctx);
        return logs.filter((line) => line.startsWith("note:"));
      };

      // The form goes with them: this one holds the turn because it was asked to.
      const held = await status(registered("basou hook stop --block --require-review"));
      expect(held).toContain("Run 'basou hook install --block --require-review' to register it.");
      expect(held).not.toContain("'basou hook install'");
      expect(await dryRun({ block: true })).toEqual([
        "note: the hooks registered before had --require-review, which this install was not given. Run 'basou hook install --block --require-review' to have that too.",
      ]);
      expect(await dryRun({ requireReview: true })).toEqual([]);

      const notice = await status(registered("basou hook stop --notice --min-edits 5"));
      for (const name of ["PostToolUse", "UserPromptSubmit"]) {
        expect(notice).toContain(
          `basou ${name} hook: not registered. Run 'basou hook install --min-edits 5' to register it`,
        );
      }
      expect(await dryRun({ requireReview: true })).toEqual([
        "note: the hooks registered before had --min-edits 5, which this install was not given. Run 'basou hook install --require-review --min-edits 5' to have that too.",
      ]);
      // Another threshold is a choice made, not one lost, and is kept beside one that is.
      expect(await dryRun({ minEdits: 3 })).toEqual([]);
      await status(registered("basou hook stop --notice --require-review --min-edits 5"));
      expect(await dryRun({ minEdits: 3 })).toEqual([
        "note: the hooks registered before had --require-review, which this install was not given. Run 'basou hook install --require-review --min-edits 3' to have that too.",
      ]);
      // So is a SessionStart hook left out.
      expect(await dryRun({ minEdits: 3, noSessionStart: true })).toEqual([
        "note: the hooks registered before had --require-review, which this install was not given. Run 'basou hook install --require-review --min-edits 3 --no-session-start' to have that too.",
      ]);

      // Known from the two that remind when no Stop hook is there.
      const prompt = "basou hook user-prompt-submit --require-review";
      const only = { hooks: { UserPromptSubmit: [{ hooks: [{ command: prompt }] }] } };
      expect(await status(JSON.stringify(only))).toContain(
        "basou Stop hook: not registered. Run 'basou hook install --require-review' to register it.",
      );
      // A gate one of them has is there, whichever of them has it.
      const uneven = ["basou hook stop --notice", "basou hook stop --notice --require-review"];
      expect(await status(registered(...uneven))).toContain(
        "'basou hook install --require-review' leaves one.",
      );
      // Of two thresholds it is the one of the hook that status reports, which
      // reaches the agent: under the other, that hook would act at another time.
      const first = "basou hook stop --notice --min-edits 9";
      for (const [stop, kept] of [
        ["basou hook stop --block --min-edits 3", "--block --min-edits 3"],
        ["basou hook stop --block", "--block"],
        ["basou hook stop --min-edits 3", "--min-edits 3"],
        ["basou hook stop --notice --min-edits 3", "--min-edits 9"],
      ]) {
        expect(await status(registered(first, stop as string)), stop).toContain(
          `'basou hook install ${kept}' leaves one.`,
        );
      }
      // One that tells only the user has no say over those that remind the agent.
      const split = {
        hooks: {
          Stop: [{ hooks: [{ command: "basou hook stop --notice" }] }],
          UserPromptSubmit: [
            { hooks: [{ command: "basou hook user-prompt-submit --min-edits 4" }] },
          ],
        },
      };
      expect(await status(JSON.stringify(split))).toContain(
        "basou PostToolUse hook: not registered. Run 'basou hook install --min-edits 4' to register it",
      );
      // With nothing registered there is nothing to keep.
      expect(await status("{}")).toContain("Run 'basou hook install' to register it.");
      expect(await dryRun({})).toEqual([]);
    });

    it("are read past the first of several Stop hooks, since Claude Code runs each", async () => {
      const stops = ["--notice", "", "--block"].map((form) => `basou hook stop ${form}`.trim());
      const status = async (...commands: string[]): Promise<string[]> => {
        const hooks = commands.map((command) => ({ type: "command", command }));
        await writeFile(settingsPath, JSON.stringify({ hooks: { Stop: [{ hooks }] } }));
        logs.length = 0;
        await doRunHookStatus({ settings: settingsPath });
        return logs;
      };
      const all = await status(...stops);
      expect(all[0]).toBe("basou Stop hook: registered, blocking (opt-in enforcement), capture.");
      expect(all).toContain(
        "3 basou Stop hooks are registered there, and Claude Code runs each. 'basou hook install --block' leaves one.",
      );
      expect(await readClaudeUpdateHook(settingsPath)).toEqual({
        hook: "Stop",
        install: "basou hook install --block",
      });
      const two = await status(...stops.slice(0, 2));
      expect(two[0]).toContain("advisory (hands the agent a message when its turn ends)");
      const one = await status(...stops.slice(0, 1));
      expect(one[0]).toContain("shows you one line and holds no turn");
      expect(one.join("\n")).not.toContain("Stop hooks are registered");
      expect((await readClaudeUpdateHook(settingsPath)).hook).toBeNull();
    });

    it("are taken out by --block, and come back without it", async () => {
      const foreign = { hooks: [{ type: "command", command: "lint" }] };
      await writeFile(settingsPath, JSON.stringify({ hooks: { UserPromptSubmit: [foreign] } }));
      await doRunHookInstall({ settings: settingsPath }, ctx);
      logs.length = 0;
      await doRunHookInstall({ settings: settingsPath, block: true }, ctx);
      expect(await commands("PostToolUse")).toEqual([]);
      expect(await commands("UserPromptSubmit")).toEqual(["lint"]);
      expect(await commands("Stop")).toEqual([blockingCmd]);
      expect(logs).toContain(
        "Removed the basou PostToolUse and UserPromptSubmit hooks: a Stop hook that holds the turn reminds the agent by itself.",
      );
      // Again, there is nothing to take out and nothing to say of them.
      logs.length = 0;
      await doRunHookInstall({ settings: settingsPath, block: true }, ctx);
      expect(logs).toEqual([
        "The basou Stop hook is already registered (blocking (opt-in enforcement), capture); no change.",
        "The basou SessionStart hook is already registered; no change.",
      ]);
      logs.length = 0;
      await doRunHookStatus({ settings: settingsPath });
      for (const name of ["PostToolUse", "UserPromptSubmit"]) {
        expect(logs).toContain(
          `basou ${name} hook: not registered; the Stop hook reminds the agent instead.`,
        );
      }
      await doRunHookInstall({ settings: settingsPath }, ctx);
      expect(await commands("UserPromptSubmit")).toEqual(["lint", hook("user-prompt-submit")]);
      expect(await commands("Stop")).toEqual([noticeCmd]);
    });

    it("replace the form an earlier basou registered, which status says to do", async () => {
      const old = `node '${cliEntry}' hook stop --require-review 2>/dev/null || true`;
      await writeFile(
        settingsPath,
        JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: old }] }] } }),
      );
      await doRunHookStatus({ settings: settingsPath });
      expect(logs[0]).toBe(
        "basou Stop hook: registered, advisory (hands the agent a message when its turn ends), capture + review.",
      );
      expect(logs[1]).toBe(
        "In this form the agent writes one more message after its answer. Run 'basou hook install --require-review' to be reminded without that.",
      );
      for (const name of ["PostToolUse", "UserPromptSubmit"]) {
        expect(logs).toContain(
          `basou ${name} hook: not registered; the Stop hook reminds the agent instead.`,
        );
      }
      await doRunHookInstall({ settings: settingsPath, requireReview: true }, ctx);
      expect(await commands("Stop")).toEqual([reviewCmd]);
      expect(await commands("PostToolUse")).toHaveLength(3);
      // Written also when one of these two is all that is missing.
      const { UserPromptSubmit: _, ...rest } = (
        (await readSettings()) as { hooks: Record<string, unknown> }
      ).hooks;
      await writeFile(settingsPath, JSON.stringify({ hooks: rest }));
      await doRunHookInstall({ settings: settingsPath, requireReview: true }, ctx);
      expect(await commands("UserPromptSubmit")).toHaveLength(1);
    });

    it("are said to be missing where nothing else reminds the agent", async () => {
      const missing = [
        "basou PostToolUse hook: not registered. Run 'basou hook install' to register it: it reminds the agent while it works.",
        "basou UserPromptSubmit hook: not registered. Run 'basou hook install' to register it: it reminds the agent with your next message when it recorded nothing.",
      ];
      await doRunHookStatus({ settings: settingsPath });
      expect(logs).toEqual(expect.arrayContaining(missing));
      const alone = { hooks: { Stop: [{ hooks: [{ type: "command", command: noticeCmd }] }] } };
      await writeFile(settingsPath, JSON.stringify(alone));
      logs.length = 0;
      await doRunHookStatus({ settings: settingsPath });
      expect(logs).toEqual(expect.arrayContaining(missing));
    });

    it("are named by a dry run and by uninstall, which writes only without one", async () => {
      await doRunHookInstall({ settings: settingsPath, dryRun: true }, ctx);
      expect(logs.join("\n")).toContain(
        "[dry-run] Would install the basou PostToolUse and UserPromptSubmit hooks",
      );
      await expect(access(settingsPath)).rejects.toThrow();
      await doRunHookInstall({ settings: settingsPath }, ctx);
      logs.length = 0;
      await doRunHookInstall({ settings: settingsPath, block: true, dryRun: true }, ctx);
      expect(logs.join("\n")).toContain(
        "[dry-run] Would remove the basou PostToolUse and UserPromptSubmit hooks",
      );
      expect(await commands("PostToolUse")).toHaveLength(3);

      logs.length = 0;
      await doRunHookUninstall({ settings: settingsPath });
      expect(await readSettings()).toEqual({});
      expect(logs).toEqual(
        ["Stop", "PostToolUse", "UserPromptSubmit", "SessionStart"].map(
          (name) => `Removed the basou ${name} hook from settings.json.`,
        ),
      );
    });

    it("leave the file alone when an event is not a list", async () => {
      const body = JSON.stringify({ hooks: { PostToolUse: "x" } });
      await writeFile(settingsPath, body);
      await expect(doRunHookInstall({ settings: settingsPath }, ctx)).rejects.toThrow(
        "'hooks.PostToolUse' key in Claude settings is not an array",
      );
      expect(await readFile(settingsPath, "utf8")).toBe(body);
    });
  });

  it("goes from the notice to blocking in place and writes a one-time backup", async () => {
    await doRunHookInstall({ settings: settingsPath }, ctx);
    await doRunHookInstall({ settings: settingsPath, block: true }, ctx);
    const settings = (await readSettings()) as {
      hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> };
    };
    expect(settings.hooks.Stop).toHaveLength(1);
    expect(settings.hooks.Stop[0]?.hooks[0]?.command).toBe(blockingCmd);
    // The backup preserves the pre-blocking file.
    const backup = await readFile(`${settingsPath}.basou-bak`, "utf8");
    expect(backup).toContain(noticeCmd);
  });

  it("status names the entry it runs, and asks that entry what build it is", async () => {
    // The reported harm: a hook ran a build a release and a half old for a
    // full day, and nothing said so — the wrapper swallows stderr on purpose,
    // so every turn is silent by design. `hook status` is the moment somebody
    // asks, so the answer belongs here.
    await doRunHookInstall({ settings: settingsPath }, ctx);
    logs.length = 0;
    await doRunHookStatus({ settings: settingsPath });
    const out = logs.join("\n");

    expect(out).toMatch(/the hook runs: .*index\.js/);
    // It ASKS the entry rather than reading a path or an mtime, so what comes
    // back is whatever that build says about itself.
    expect(out).toMatch(/that build is:/);
    // BOTH halves, always. The user's question is "is my hook current", which
    // needs two numbers; printing one and making them fetch the other by hand
    // is the second command this was supposed to save them.
    expect(out).toMatch(/this basou is: \d+\.\d+\.\d+/);
  });

  it("reports a REAL entry's build, not only the failure branch", async () => {
    // The suite's default cliEntry does not exist on disk, so every earlier
    // assertion about this feature was satisfied by the catch branch: the
    // success path -- the one line the feature exists to print -- was
    // unprotected, and gutting it left the whole suite green.
    const realEntry = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "dist",
      "index.js",
    );
    await doRunHookInstall({ settings: settingsPath }, { resolveCliEntry: () => realEntry });
    logs.length = 0;
    await doRunHookStatus({ settings: settingsPath });
    const out = logs.join("\n");

    expect(out).toContain(`the hook runs: ${realEntry}`);
    expect(out).toMatch(/that build is: \d+\.\d+\.\d+/);
    expect(out).not.toContain("could not be executed");
  });

  it.each([
    ["a double-quoted entry", `node "ENTRY" hook stop 2>/dev/null || true`],
    ["node flags before the entry", `node --enable-source-maps 'ENTRY' hook stop`],
    ["an env assignment prefix", `BASOU_DEBUG=1 node 'ENTRY' hook stop`],
    ["an absolute interpreter", `/usr/local/bin/node 'ENTRY' hook stop`],
    ["leading whitespace", `   node 'ENTRY' hook stop`],
  ])("reads the entry out of %s", async (_label, shape) => {
    // Each of these is a shape `isBasouStopHookCommand` accepts. A regex over
    // the raw string got them wrong CONFIDENTLY -- the node-flag case reported
    // node's own version as "the build" and advised a rebuild.
    const realEntry = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "dist",
      "index.js",
    );
    await doRunHookInstall({ settings: settingsPath }, ctx);
    const parsed = JSON.parse(await readFile(settingsPath, "utf8")) as {
      hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> };
    };
    const entry = parsed.hooks.Stop[0]?.hooks[0];
    if (entry === undefined) throw new Error("hook not registered");
    entry.command = shape.replace("ENTRY", realEntry);
    await writeFile(settingsPath, JSON.stringify(parsed, null, 2), "utf8");

    logs.length = 0;
    await doRunHookStatus({ settings: settingsPath });
    const out = logs.join("\n");
    expect(out).toContain(`the hook runs: ${realEntry}`);
    expect(out).toMatch(/that build is: \d+\.\d+\.\d+/);
  });

  it("reports the build on the Codex hook too, not only the Claude one", async () => {
    // The Codex handler carries the identical fail-open wrapper, and it is the
    // channel where a build too old to parse a newer event drops it line by
    // line — the asymmetry would have left the more consequential half silent.
    const realEntry = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "dist",
      "index.js",
    );
    const hooksPath = `${settingsPath}.codex-hooks.json`;
    await doRunCodexHookInstall({ hooks: hooksPath }, { resolveCliEntry: () => realEntry });
    logs.length = 0;
    await doRunCodexHookStatus({ hooks: hooksPath });
    const out = logs.join("\n");

    expect(out).toMatch(/this basou is: \d+\.\d+\.\d+/);
    expect(out).toContain(`the hook runs: ${realEntry}`);
    expect(out).toMatch(/that build is: \d+\.\d+\.\d+/);
  });

  it("says it cannot tell when the hook is registered by alias rather than by path", async () => {
    // The alias form is a shape basou itself recognizes, and no path can be
    // read out of it. Returning silently would print output identical to a
    // healthy hook's — the exact false reassurance this command exists to
    // remove.
    await doRunHookInstall({ settings: settingsPath }, ctx);
    const parsed = JSON.parse(await readFile(settingsPath, "utf8")) as {
      hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> };
    };
    const entry = parsed.hooks.Stop[0]?.hooks[0];
    if (entry === undefined) throw new Error("hook not registered");
    entry.command = "basou hook stop 2>/dev/null || true";
    await writeFile(settingsPath, JSON.stringify(parsed, null, 2), "utf8");

    logs.length = 0;
    await doRunHookStatus({ settings: settingsPath });
    const out = logs.join("\n");
    expect(out).toContain("registered by alias");
    expect(out).toContain("cannot tell you");
  });

  it("status says so when the entry cannot be executed, instead of implying it works", async () => {
    await doRunHookInstall({ settings: settingsPath }, ctx);
    const raw = await readFile(settingsPath, "utf8");
    const parsed = JSON.parse(raw) as {
      hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> };
    };
    const entry = parsed.hooks.Stop[0]?.hooks[0];
    if (entry === undefined) throw new Error("hook not registered");
    entry.command = "node '/nonexistent/packages/cli/dist/index.js' hook stop 2>/dev/null || true";
    await writeFile(settingsPath, JSON.stringify(parsed, null, 2), "utf8");

    logs.length = 0;
    await doRunHookStatus({ settings: settingsPath });
    const out = logs.join("\n");
    expect(out).toContain("/nonexistent/packages/cli/dist/index.js");
    expect(out).toContain("silently doing nothing");
  });

  it("status reports not registered, then the notice, then blocking", async () => {
    await doRunHookStatus({ settings: settingsPath });
    expect(logs.join("\n")).toContain("not registered");

    logs.length = 0;
    await doRunHookInstall({ settings: settingsPath }, ctx);
    logs.length = 0;
    await doRunHookStatus({ settings: settingsPath });
    expect(logs.join("\n")).toMatch(/Stop hook: registered, shows you one line and holds no turn/);

    logs.length = 0;
    await doRunHookInstall({ settings: settingsPath, block: true }, ctx);
    logs.length = 0;
    await doRunHookStatus({ settings: settingsPath });
    expect(logs.join("\n")).toMatch(/registered.*blocking/);
  });

  it("registers the review tier with --require-review and reports it in status", async () => {
    await doRunHookInstall({ settings: settingsPath, requireReview: true }, ctx);
    const settings = (await readSettings()) as {
      hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> };
    };
    expect(settings.hooks.Stop[0]?.hooks[0]?.command).toBe(reviewCmd);
    logs.length = 0;
    await doRunHookStatus({ settings: settingsPath });
    // Capture-always-on; review added => "capture + review".
    expect(logs.join("\n")).toMatch(/registered, shows you one line.*capture \+ review/);
  });

  it("registers blocking + review together with --block --require-review", async () => {
    await doRunHookInstall({ settings: settingsPath, block: true, requireReview: true }, ctx);
    const settings = (await readSettings()) as {
      hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> };
    };
    expect(settings.hooks.Stop[0]?.hooks[0]?.command).toBe(blockingReviewCmd);
    logs.length = 0;
    await doRunHookStatus({ settings: settingsPath });
    expect(logs.join("\n")).toMatch(/registered.*blocking.*capture \+ review/);
  });

  it("a capture-only install reports just 'capture' in status (no review tier)", async () => {
    await doRunHookInstall({ settings: settingsPath }, ctx);
    logs.length = 0;
    await doRunHookStatus({ settings: settingsPath });
    const line = logs.join("\n");
    expect(line).toContain("capture");
    expect(line).not.toContain("review");
  });

  it("downgrades capture + review back to capture-only in place (no stale --require-review)", async () => {
    // The opt-in/off-by-default safety property: re-installing WITHOUT
    // --require-review over a review hook must drop the flag, not retain it.
    await doRunHookInstall({ settings: settingsPath, requireReview: true }, ctx);
    await doRunHookInstall({ settings: settingsPath }, ctx);
    const settings = (await readSettings()) as {
      hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> };
    };
    expect(settings.hooks.Stop).toHaveLength(1);
    expect(settings.hooks.Stop[0]?.hooks[0]?.command).toBe(noticeCmd);
    logs.length = 0;
    await doRunHookStatus({ settings: settingsPath });
    expect(logs.join("\n")).not.toContain("review");
  });

  it("uninstall removes the basou hook and prunes empty scaffold", async () => {
    await doRunHookInstall({ settings: settingsPath }, ctx);
    await doRunHookUninstall({ settings: settingsPath });
    expect(await readSettings()).toEqual({});
    expect(logs.join("\n")).toContain("Removed");
  });

  it("uninstall is a no-op when no basou hook is present", async () => {
    await writeFile(settingsPath, `${JSON.stringify({ model: "opus" }, null, 2)}\n`);
    await doRunHookUninstall({ settings: settingsPath });
    expect((await readSettings()).model).toBe("opus");
    expect(logs.join("\n")).toContain("nothing removed");
  });

  it("dry-run install does not write the file", async () => {
    await doRunHookInstall({ settings: settingsPath, dryRun: true }, ctx);
    await expect(readFile(settingsPath, "utf8")).rejects.toThrow();
    expect(logs.join("\n")).toContain("[dry-run]");
  });
});

describe("parseMinEdits (lenient, fail-open)", () => {
  it("parses a valid non-negative integer", () => {
    expect(parseMinEdits("0")).toBe(0);
    expect(parseMinEdits("3")).toBe(3);
  });

  it("returns undefined (fall back to default) for invalid values, never throwing", () => {
    for (const bad of [undefined, "", "nope", "-1", "2.5", "1e3", " ", "NaN"]) {
      expect(parseMinEdits(bad)).toBeUndefined();
    }
  });
});

describe("readTranscriptBounded", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "basou-hook-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("returns the whole file when it is under the cap", async () => {
    const path = join(dir, "small.jsonl");
    const content = ["L0", "L1", "L2"].join("\n");
    await writeFile(path, content);
    expect(await readTranscriptBounded(path, 1024)).toBe(content);
  });

  it("reads only the trailing window and drops the first partial line when over the cap", async () => {
    const path = join(dir, "big.jsonl");
    // Each line is 11 bytes incl. newline; write 100 lines (~1100 bytes).
    const lines = Array.from({ length: 100 }, (_, i) => `line-${String(i).padStart(4, "0")}`);
    await writeFile(path, `${lines.join("\n")}\n`);
    const tail = await readTranscriptBounded(path, 50);
    // The window is the last ~50 bytes; its first (partial) line is dropped, so
    // every returned line is a complete one and they are the final lines.
    expect(tail.length).toBeLessThanOrEqual(50);
    expect(tail).toContain("line-0099");
    expect(tail).not.toContain("line-0000");
    for (const line of tail.split("\n").filter((l) => l.length > 0)) {
      expect(line).toMatch(/^line-\d{4}$/);
    }
  });
});

describe("hook install/uninstall edge cases", () => {
  let dir: string;
  let settingsPath: string;
  let logs: string[];
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  const cliEntry = "/abs/basou/packages/cli/dist/index.js";
  const ctx: HookInstallContext = { resolveCliEntry: () => cliEntry };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "basou-hook-edge-"));
    settingsPath = join(dir, "settings.json");
    logs = [];
    logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg));
    });
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.exitCode = 0;
  });
  afterEach(async () => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    process.exitCode = 0;
    await rm(dir, { recursive: true, force: true });
  });

  it("runHookInstall reports an error and exits non-zero on invalid settings JSON", async () => {
    await writeFile(settingsPath, "{ not valid json");
    await runHookInstall({ settings: settingsPath }, ctx);
    expect(process.exitCode).toBe(1);
    expect(errSpy).toHaveBeenCalled();
  });

  it("runHookInstall rejects an invalid --min-edits", async () => {
    await runHookInstall({ settings: settingsPath, minEdits: "nope" }, ctx);
    expect(process.exitCode).toBe(1);
    // Nothing was written because validation failed before any I/O.
    await expect(readFile(settingsPath, "utf8")).rejects.toThrow();
  });

  it("registers a custom --min-edits in the command", async () => {
    await runHookInstall({ settings: settingsPath, minEdits: "5" }, ctx);
    const settings = JSON.parse(await readFile(settingsPath, "utf8")) as {
      hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> };
    };
    expect(settings.hooks.Stop[0]?.hooks[0]?.command).toBe(
      `node '${cliEntry}' hook stop --notice --min-edits 5 2>/dev/null || true`,
    );
  });

  it("dry-run uninstall does not write", async () => {
    await doRunHookInstall({ settings: settingsPath }, ctx);
    const before = await readFile(settingsPath, "utf8");
    await doRunHookUninstall({ settings: settingsPath, dryRun: true });
    expect(await readFile(settingsPath, "utf8")).toBe(before);
    expect(logs.join("\n")).toContain("[dry-run]");
  });
});

describe("hook handlers observe the session's file changes", () => {
  type Call = { pass: "baseline" | "changes"; sessionId: unknown };

  function spy(calls: Call[]) {
    return async (fields: Record<string, unknown>, pass: "baseline" | "changes") => {
      calls.push({ pass, sessionId: fields.session_id });
    };
  }

  it("Stop observes the changes for the session in the payload", async () => {
    const calls: Call[] = [];
    await doRunHookStop(
      {},
      {
        readStdin: async () =>
          JSON.stringify({ session_id: "sess-1", cwd: "/ws", transcript_path: "" }),
        readTranscript: async () => "",
        write: () => {},
        protocolTargetPath: absentProtocolTarget,
        observe: spy(calls),
      },
    );
    expect(calls).toEqual([{ pass: "changes", sessionId: "sess-1" }]);
  });

  it("Stop observes on a continuation turn too, where every nudge is suppressed", async () => {
    const calls: Call[] = [];
    await doRunHookStop(
      {},
      {
        readStdin: async () =>
          JSON.stringify({ session_id: "sess-1", cwd: "/ws", stop_hook_active: true }),
        readTranscript: async () => "",
        write: () => {},
        protocolTargetPath: absentProtocolTarget,
        observe: spy(calls),
      },
    );
    // The turn that answers a blocking nudge is often the one that captures the
    // decisions; its edits must not fall outside the observation.
    expect(calls).toEqual([{ pass: "changes", sessionId: "sess-1" }]);
  });

  it("Stop survives an observation that throws", async () => {
    let wrote = "";
    await expect(
      doRunHookStop(
        {},
        {
          readStdin: async () => JSON.stringify({ session_id: "s", cwd: "/ws" }),
          readTranscript: async () => "",
          write: (text) => {
            wrote += text;
          },
          protocolTargetPath: absentProtocolTarget,
          observe: async () => {
            throw new Error("git exploded");
          },
        },
      ),
    ).resolves.toBeUndefined();
    expect(wrote).toBe("");
  });

  it("SessionStart records the baseline before rendering the position", async () => {
    const order: string[] = [];
    await doRunHookSessionStart({
      readStdin: async () => JSON.stringify({ session_id: "sess-2", cwd: "/ws" }),
      write: () => {
        order.push("write");
      },
      render: async () => {
        order.push("render");
        return { body: "position" };
      },
      observe: async (_fields, pass) => {
        order.push(`observe:${pass}`);
      },
    });
    expect(order).toEqual(["observe:baseline", "render", "write"]);
  });

  it("SessionStart still records the baseline when the position stays silent", async () => {
    const calls: Call[] = [];
    await doRunHookSessionStart({
      readStdin: async () => JSON.stringify({ session_id: "sess-3", cwd: "/ws" }),
      write: () => {},
      render: async () => {
        throw new Error("not a registered workspace");
      },
      observe: spy(calls),
    });
    // The silence gates decide what a session HEARS; they say nothing about
    // whether basou may observe the operator's own store.
    expect(calls).toEqual([{ pass: "baseline", sessionId: "sess-3" }]);
  });

  it("observes nothing when the payload cannot be parsed", async () => {
    const calls: Call[] = [];
    await doRunHookSessionStart({
      readStdin: async () => "not json",
      write: () => {},
      render: async () => ({ body: "position" }),
      observe: spy(calls),
    });
    expect(calls).toEqual([]);
  });
});

describe("doRunHookSessionStart (Codex SessionStart handler)", () => {
  async function run(
    stdin: unknown,
    render: NonNullable<HookSessionStartContext["render"]>,
  ): Promise<string> {
    let out = "";
    await doRunHookSessionStart({
      readStdin: async () => (typeof stdin === "string" ? stdin : JSON.stringify(stdin)),
      write: (text) => {
        out += text;
      },
      render,
      observe: async () => {},
    });
    return out;
  }

  it("prints the position of the workspace at the payload's cwd, as plain text with one trailing newline", async () => {
    const seen: string[] = [];
    const out = await run(
      { session_id: "s", cwd: "/ws/planning", hook_event_name: "SessionStart", source: "startup" },
      async (cwd) => {
        seen.push(cwd);
        return { body: "# Orientation\n\nyou are here\n\n" };
      },
    );
    expect(seen).toEqual(["/ws/planning"]);
    expect(out).toBe("# Orientation\n\nyou are here\n");
    // Plain text, not a hook JSON envelope: Codex adds plain stdout as developer context.
    expect(out.startsWith("{")).toBe(false);
  });

  it("stays silent when the cwd is not a basou workspace (the renderer throws)", async () => {
    const out = await run({ cwd: "/" }, async () => {
      throw new Error("Not a git repository. Run 'git init' first, then re-run 'basou orient'.");
    });
    expect(out).toBe("");
  });

  it("stays silent on an empty, malformed, or cwd-less payload without calling the renderer", async () => {
    let calls = 0;
    const render = async () => {
      calls++;
      return { body: "x" };
    };
    expect(await run("", render)).toBe("");
    expect(await run("{ not json", render)).toBe("");
    expect(await run({ session_id: "s" }, render)).toBe("");
    expect(await run({ cwd: "" }, render)).toBe("");
    expect(await run([], render)).toBe("");
    expect(calls).toBe(0);
  });

  it("stays silent when the rendered body is empty", async () => {
    expect(await run({ cwd: "/ws" }, async () => ({ body: "   \n" }))).toBe("");
  });

  it("runHookSessionStart swallows a throwing stdin reader (fail-open)", async () => {
    await expect(
      runHookSessionStart({
        readStdin: async () => {
          throw new Error("boom");
        },
        write: () => {
          throw new Error("must not be called");
        },
      }),
    ).resolves.toBeUndefined();
  });
});

describe("hook install / uninstall / status codex", () => {
  let dir: string;
  let hooksPath: string;
  let configPath: string;
  let logs: string[];
  let logSpy: ReturnType<typeof vi.spyOn>;
  const cliEntry = "/abs/basou/packages/cli/dist/index.js";
  const ctx: HookInstallContext = { resolveCliEntry: () => cliEntry };
  const expectedCmd = `node '${cliEntry}' hook session-start 2>/dev/null || true`;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "basou-hook-codex-"));
    hooksPath = join(dir, "hooks.json");
    configPath = join(dir, "config.toml");
    logs = [];
    logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg));
    });
  });
  afterEach(async () => {
    logSpy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  });

  async function readHooks(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(hooksPath, "utf8"));
  }

  it("installs the SessionStart hook into a non-existent hooks.json and says trust is still pending", async () => {
    await doRunCodexHookInstall({ hooks: hooksPath }, ctx);
    const file = (await readHooks()) as {
      hooks: {
        SessionStart: Array<{
          matcher: string;
          hooks: Array<{ command: string; timeout: number; additionalContextLimit: number }>;
        }>;
      };
    };
    expect(file.hooks.SessionStart).toHaveLength(1);
    expect(file.hooks.SessionStart[0]?.matcher).toBe("startup|resume|clear");
    expect(file.hooks.SessionStart[0]?.hooks[0]?.command).toBe(expectedCmd);
    expect(file.hooks.SessionStart[0]?.hooks[0]?.timeout).toBe(30);
    expect(file.hooks.SessionStart[0]?.hooks[0]?.additionalContextLimit).toBe(0);
    expect(logs.join("\n")).toContain("Installed");
    expect(logs.join("\n")).toContain("trust");
  });

  it("preserves a foreign SessionStart hook and other events, is idempotent, and backs up once", async () => {
    await writeFile(
      hooksPath,
      `${JSON.stringify(
        {
          hooks: {
            SessionStart: [
              { matcher: "startup", hooks: [{ type: "command", command: "echo hi" }] },
            ],
            Stop: [{ hooks: [{ type: "command", command: "bye" }] }],
          },
        },
        null,
        2,
      )}\n`,
    );
    await doRunCodexHookInstall({ hooks: hooksPath }, ctx);
    const file = (await readHooks()) as { hooks: { SessionStart: unknown[]; Stop: unknown[] } };
    expect(file.hooks.SessionStart).toHaveLength(2);
    expect(file.hooks.Stop).toHaveLength(1);
    expect(await readFile(`${hooksPath}.basou-bak`, "utf8")).toContain("echo hi");

    logs.length = 0;
    await doRunCodexHookInstall({ hooks: hooksPath }, ctx);
    expect(logs.join("\n")).toContain("already registered");
  });

  it("dry-run install does not write", async () => {
    await doRunCodexHookInstall({ hooks: hooksPath, dryRun: true }, ctx);
    await expect(readFile(hooksPath, "utf8")).rejects.toThrow();
    expect(logs.join("\n")).toContain("[dry-run]");
  });

  it("status reports not registered, then untrusted, then trusted once config.toml records the matching hash", async () => {
    await doRunCodexHookStatus({ hooks: hooksPath, codexConfig: configPath });
    expect(logs.join("\n")).toContain("not registered");

    logs.length = 0;
    await doRunCodexHookInstall({ hooks: hooksPath }, ctx);
    logs.length = 0;
    await doRunCodexHookStatus({ hooks: hooksPath, codexConfig: configPath });
    expect(logs.join("\n")).toContain("registered");
    expect(logs.join("\n")).toContain("not yet trusted");

    // Record the trust the way Codex does: the identity hash of what is installed,
    // keyed by the file position.
    const installed = (await readHooks()) as {
      hooks: { SessionStart: Array<{ matcher: string; hooks: Array<Record<string, unknown>> }> };
    };
    const handler = installed.hooks.SessionStart[0]?.hooks[0];
    if (handler === undefined) throw new Error("fixture");
    const { computeCodexHookIdentityHash, commandHandlerFields, codexHookStateKey } = await import(
      "../lib/codex-hook-trust.js"
    );
    const fields = commandHandlerFields(handler);
    if (fields === null) throw new Error("fixture");
    const hash = computeCodexHookIdentityHash({
      eventKey: "session_start",
      matcher: installed.hooks.SessionStart[0]?.matcher,
      handler: fields,
    });
    const key = codexHookStateKey(hooksPath, "session_start", 0, 0);
    await writeFile(
      configPath,
      `model = "x"\n\n[hooks.state."${key}"]\ntrusted_hash = "${hash}"\n`,
    );

    logs.length = 0;
    await doRunCodexHookStatus({ hooks: hooksPath, codexConfig: configPath });
    expect(logs.join("\n")).toContain("trusted by Codex");
    expect(logs.join("\n")).not.toContain("not yet trusted");

    // A changed handler is "modified" against the recorded hash.
    handler.timeout = 31;
    await writeFile(hooksPath, `${JSON.stringify(installed, null, 2)}\n`);
    logs.length = 0;
    await doRunCodexHookStatus({ hooks: hooksPath, codexConfig: configPath });
    expect(logs.join("\n")).toContain("does not match what basou computes");
  });

  it("uninstall removes the hook, prunes scaffold, and is a no-op when absent", async () => {
    await doRunCodexHookInstall({ hooks: hooksPath }, ctx);
    logs.length = 0;
    await doRunCodexHookUninstall({ hooks: hooksPath });
    expect(await readHooks()).toEqual({});
    expect(logs.join("\n")).toContain("Removed");

    logs.length = 0;
    await doRunCodexHookUninstall({ hooks: hooksPath });
    expect(logs.join("\n")).toContain("nothing removed");
  });
});

describe("the production observer, against a real workspace", () => {
  const execFileAsync = promisify(execFile);
  const ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };
  let dir: string;
  let repo: string;
  let portfolioPath: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "basou-hook-observe-")));
    repo = join(dir, "ws");
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init", "-q", repo], { env: ENV });
    await execFileAsync("git", ["-C", repo, "config", "user.email", "t@example.com"], { env: ENV });
    await execFileAsync("git", ["-C", repo, "config", "user.name", "t"], { env: ENV });
    await writeFile(join(repo, "README.md"), "# init\n");
    await execFileAsync("git", ["-C", repo, "add", "README.md"], { env: ENV });
    await execFileAsync("git", ["-C", repo, "commit", "-qm", "initial"], { env: ENV });
    const paths = await ensureBasouDirectory(repo);
    await writeManifest(
      paths,
      createManifest({
        workspaceName: "ws",
        now: new Date("2026-09-22T03:00:00.000Z"),
        workspaceId: "ws_01HXABCDEF1234567890ABCDEF",
      }),
    );
    portfolioPath = join(dir, "portfolio.yaml");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Fire SessionStart, then Stop, for one session id — the real observer. */
  async function fireBoth(sessionId: string, cwd: string): Promise<void> {
    await doRunHookSessionStart({
      readStdin: async () => JSON.stringify({ session_id: sessionId, cwd, source: "startup" }),
      write: () => {},
      portfolioConfigPath: portfolioPath,
      render: async () => ({ body: "" }),
    });
    await doRunHookStop(
      {},
      {
        readStdin: async () => JSON.stringify({ session_id: sessionId, cwd }),
        readTranscript: async () => "",
        write: () => {},
        protocolTargetPath: absentProtocolTarget,
        portfolioConfigPath: portfolioPath,
      },
    );
  }

  it("records a file written by a shell command, which no transcript names", async () => {
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    await doRunHookSessionStart({
      readStdin: async () => JSON.stringify({ session_id: "sess-1", cwd: repo }),
      write: () => {},
      portfolioConfigPath: portfolioPath,
      render: async () => ({ body: "" }),
    });
    // The session does its work through the shell: no editing tool is involved.
    await writeFile(join(repo, "written.ts"), "export const a = 1;\n");
    await doRunHookStop(
      {},
      {
        readStdin: async () => JSON.stringify({ session_id: "sess-1", cwd: repo }),
        readTranscript: async () => "",
        write: () => {},
        protocolTargetPath: absentProtocolTarget,
        portfolioConfigPath: portfolioPath,
      },
    );

    const stored = await readSessionObservation(basouPaths(repo).observations, "sess-1");
    expect(stored?.repos[0]?.files.map((f) => f.path)).toEqual([join(repo, "written.ts")]);
  });

  it("writes nothing for a workspace the operator has not registered", async () => {
    await writeFile(portfolioPath, "workspaces:\n  - path: /somewhere/else\n");
    await fireBoth("sess-2", repo);
    expect(await readSessionObservation(basouPaths(repo).observations, "sess-2")).toBeNull();
  });

  it("writes nothing when the payload carries no session id", async () => {
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    await doRunHookSessionStart({
      readStdin: async () => JSON.stringify({ cwd: repo }),
      write: () => {},
      portfolioConfigPath: portfolioPath,
      render: async () => ({ body: "" }),
    });
    // Nothing was written: the directory is created lazily by the first write,
    // so it is either absent or empty.
    const entries = await readdir(basouPaths(repo).observations).catch(() => []);
    expect(entries).toEqual([]);
  });

  // POSIX only: creating a symlink needs privileges on Windows.
  it.skipIf(process.platform === "win32")(
    "writes nothing behind a .basou/tmp that is a symlink, and the session goes on",
    async () => {
      await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
      const tmp = basouPaths(repo).tmp;
      const outside = join(dir, "outside-tmp");
      await mkdir(tmp, { recursive: true });
      await rename(tmp, outside);
      await symlink(outside, tmp);
      await writeFile(join(repo, "written.ts"), "export const a = 1;\n");
      process.exitCode = 0;
      await fireBoth("sess-3", repo);
      expect(process.exitCode).not.toBe(1);
      expect(await readdir(outside, { recursive: true })).toEqual([]);
    },
  );
});

describe("hook session-start against a real workspace (allowlist, no write)", () => {
  const execFileAsync = promisify(execFile);
  const ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };
  let dir: string;
  let repo: string;
  let portfolioPath: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "basou-hook-ws-")));
    repo = join(dir, "ws");
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init", "-q", repo], { env: ENV });
    const paths = await ensureBasouDirectory(repo);
    await writeManifest(
      paths,
      createManifest({
        workspaceName: "ws",
        now: new Date("2026-05-09T03:00:00.000Z"),
        workspaceId: "ws_01HXABCDEF1234567890ABCDEF",
      }),
    );
    portfolioPath = join(dir, "portfolio.yaml");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // The fixture lives in the real temp directory, which the hook treats as a
  // placeholder; point that elsewhere unless a test is about it.
  async function fire(cwd: string, tempDir = join(dir, "no-temp")): Promise<string> {
    let out = "";
    // Codex's own sessions tree, moved into the fixture.
    const codexSessionsDir = join(dir, "codex-sessions");
    await doRunHookSessionStart({
      readStdin: async () => JSON.stringify({ session_id: "s", cwd, source: "startup" }),
      write: (t) => {
        out += t;
      },
      portfolioConfigPath: portfolioPath,
      tempDir,
      codexSessionsDir,
      observe: async () => {},
    });
    return out;
  }

  it("prints the position of a REGISTERED workspace and writes no orientation.md", async () => {
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    const out = await fire(repo);
    expect(out).toContain("# Orientation");
    expect(out.endsWith("\n")).toBe(true);
    await expect(access(basouPaths(repo).files.orientation)).rejects.toThrow();
  });

  it("hands over the count of recent Codex sessions near a workspace that none imports", async () => {
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    const other = join(dir, "other");
    await execFileAsync("git", ["init", "-q", other], { env: ENV });
    await ensureBasouDirectory(other);
    const timestamp = new Date(Date.now() - 60_000).toISOString();
    const day = join(dir, "codex-sessions", ...timestamp.slice(0, 10).split("-"));
    await mkdir(day, { recursive: true });
    const meta = { type: "session_meta", timestamp, payload: { id: "near", cwd: other } };
    await writeFile(join(day, "rollout-near.jsonl"), `${JSON.stringify(meta)}\n`);
    const out = await fire(repo);
    expect(out.split("\n")).toContain(viewStrings("en").orientation.nearbyUncaptured(1));
  });

  /** Every file under the store, with its size: what an unwritten store keeps. */
  async function storeListing(root: string): Promise<string[]> {
    const base = basouPaths(root).root;
    const names = (await readdir(base, { recursive: true })).sort();
    return Promise.all(names.map(async (n) => `${n} ${(await stat(join(base, n))).size}`));
  }

  it("says a workspace that is NOT registered is not, hands over nothing from it, and writes nothing", async () => {
    await writeFile(portfolioPath, "workspaces:\n  - path: /somewhere/else\n");
    const before = await storeListing(repo);
    expect(await fire(repo)).toBe(`${SESSION_START_NOTICES.unregistered}\n`);
    expect(await storeListing(repo)).toEqual(before);
  });

  it("says the same when there is no portfolio registry at all", async () => {
    expect(await fire(repo)).toBe(`${SESSION_START_NOTICES.unregistered}\n`);
  });

  it("says that a present registry could not be read, for any folder", async () => {
    await writeFile(portfolioPath, `version: 2\nworkspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    const plain = join(dir, "plain");
    await mkdir(plain);
    for (const cwd of [repo, plain]) {
      expect(await fire(cwd)).toBe(`${SESSION_START_NOTICES.registryUnreadable}\n`);
    }
  });

  it("writes nothing to stderr while the registry cannot be used, in a repository without a store too", async () => {
    await writeFile(portfolioPath, "version: 2\n");
    const member = join(dir, "member");
    await execFileAsync("git", ["init", "-q", member], { env: ENV });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const cwd of [repo, member]) {
        expect(await fire(cwd)).toBe(`${SESSION_START_NOTICES.registryUnreadable}\n`);
      }
      expect(err).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });

  it("says a folder outside git that holds a workspace, and is declared by none, is one", async () => {
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    expect(await fire(dir)).toBe(`${SESSION_START_NOTICES.parent}\n`);
  });

  it("says a declared folder that does not settle on one workspace is one", async () => {
    const other = join(dir, "other");
    await execFileAsync("git", ["init", "-q", other], { env: ENV });
    for (const [root, id, sourceRoots] of [
      [repo, "ws_01HXABCDEF1234567890ABCDEF", [".", ".."]],
      [other, "ws_01HXABCDEF1234567890ABCDEG", ["."]],
    ] as const) {
      await writeManifest(
        await ensureBasouDirectory(root),
        createManifest({
          workspaceName: "w",
          now: new Date("2026-05-09T03:00:00.000Z"),
          workspaceId: id,
          sourceRoots: [...sourceRoots],
        }),
        { force: true },
      );
    }
    await writeFile(
      portfolioPath,
      `workspaces:\n  - path: ${JSON.stringify(repo)}\n  - path: ${JSON.stringify(other)}\n`,
    );
    expect(await fire(dir)).toBe(`${SESSION_START_NOTICES.declaredUnsettled}\n`);
  });

  it("says a linked worktree of a registered workspace is one", async () => {
    const git = (...args: string[]) =>
      execFileAsync(
        "git",
        ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { env: ENV },
      );
    await git("add", "-A", "-f");
    await git("commit", "-qm", "initial");
    const tree = join(dir, "tree");
    await git("worktree", "add", "-q", tree);
    await ensureBasouDirectory(tree);
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    expect(await fire(tree)).toBe(`${SESSION_START_NOTICES.worktree}\n`);
  });

  it("says a declared member holding a store of its own is one", async () => {
    const member = join(dir, "member");
    await execFileAsync("git", ["init", "-q", member], { env: ENV });
    await ensureBasouDirectory(member);
    await writeManifest(
      basouPaths(repo),
      createManifest({
        workspaceName: "ws",
        now: new Date("2026-05-09T03:00:00.000Z"),
        workspaceId: "ws_01HXABCDEF1234567890ABCDEF",
        sourceRoots: [".", "../member"],
      }),
      { force: true },
    );
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    expect(await fire(member)).toBe(`${SESSION_START_NOTICES.monitored}\n`);
  });

  it("stays silent for a folder that has nothing to do with basou", async () => {
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    const plain = join(dir, "plain");
    const plainRepo = join(dir, "plain-repo");
    await mkdir(plain);
    await execFileAsync("git", ["init", "-q", plainRepo], { env: ENV });
    for (const cwd of [plain, plainRepo]) expect(await fire(cwd)).toBe("");
  });

  it("stays silent in a placeholder folder: /, a missing one, or an unregistered one in the temp directory", async () => {
    await writeFile(portfolioPath, "version: 2\nworkspaces: []\n");
    expect(await fire("/")).toBe("");
    expect(await fire(join(dir, "absent"))).toBe("");
    expect(await fire(repo, dir)).toBe("");
  });

  it("gives no notice a command that registers or rewrites anything, or anything but fixed text", () => {
    for (const notice of Object.values(SESSION_START_NOTICES)) {
      expect(notice).toMatch(/^\[basou\] [ -~]+$/);
      expect(notice).not.toMatch(/portfolio (add|remove)|basou (init|project|adopt|sync)/);
    }
  });

  it("prints the position for the folder outside git that the registered workspace declares", async () => {
    // The folder holding the workspace's repository, declared as a source root
    // by the workspace's own manifest: it resolves to the workspace, quietly.
    await writeManifest(
      basouPaths(repo),
      createManifest({
        workspaceName: "ws",
        now: new Date("2026-05-09T03:00:00.000Z"),
        workspaceId: "ws_01HXABCDEF1234567890ABCDEF",
        sourceRoots: [".", ".."],
      }),
      { force: true },
    );
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await fire(dir);
    expect(out).toContain("# Orientation");
    expect(err).not.toHaveBeenCalled();
    await expect(access(basouPaths(repo).files.orientation)).rejects.toThrow();
  });

  /** A completed session whose recorded files are `relatedFiles` — what the position lists as recent files. */
  async function placeSession(relatedFiles: string[]): Promise<void> {
    const paths = basouPaths(repo);
    const id = "ses_01HXABCDEF1234567890ABCF01";
    const sessionDir = join(paths.sessions, id);
    await mkdir(sessionDir, { recursive: true });
    await writeYamlFile(join(sessionDir, "session.yaml"), {
      schema_version: "0.1.0",
      session: {
        id,
        label: "fixture",
        task_id: null,
        workspace_id: "ws_01HXABCDEF1234567890ABCDEF",
        source: { kind: "claude-code-import", version: "0.1.0" },
        started_at: "2026-05-08T11:00:00+09:00",
        status: "completed",
        working_directory: repo,
        invocation: { command: "echo", args: [], exit_code: 0 },
        related_files: relatedFiles,
        events_log: "events.jsonl",
      },
    });
  }

  /** Register this workspace and a sibling named `beta-planning`; returns the sibling's path. */
  async function registerWithOther(): Promise<string> {
    const other = join(dir, "beta-planning");
    await writeFile(
      portfolioPath,
      `workspaces:\n  - path: ${JSON.stringify(repo)}\n  - path: ${JSON.stringify(other)}\n`,
    );
    return other;
  }

  /** The fixture session's event log: decisions (tracks when given a rationale or `track`). */
  async function placeDecisions(
    decisions: { title: string; at: string; track?: boolean; rationale?: string }[],
  ): Promise<void> {
    const id = "ses_01HXABCDEF1234567890ABCF01";
    const lines = decisions.map((d, i) =>
      JSON.stringify({
        schema_version: "0.1.0",
        type: "decision_recorded",
        id: `evt_01HXABCDEF1234567890ABCE${String(i).padStart(2, "0")}`,
        session_id: id,
        occurred_at: d.at,
        source: "human",
        decision_id: `decision_01HXABCDEF1234567890ABCD${String(i).padStart(2, "0")}`,
        title: d.title,
        ...(d.track === true ? { kind: "track" } : {}),
        ...(d.rationale !== undefined ? { rationale: d.rationale } : {}),
      }),
    );
    await writeFile(join(basouPaths(repo).sessions, id, "events.jsonl"), `${lines.join("\n")}\n`);
  }

  /** Whether `text` names a registered workspace other than this one, by the same check. */
  async function namesOther(text: string): Promise<boolean> {
    return (
      (await findForeignWorkspaceNames({ text, selfPath: repo, configPath: portfolioPath })) !==
      null
    );
  }

  // The second gate: lines of a position that name another registered
  // workspace are withheld, not handed over, and a note says how many. The
  // rest of the position -- its next step, its freshness verdict -- still
  // reaches the session. Nobody reads a hook's stderr, so the note is in the
  // text itself, and it names neither the workspace nor what matched.
  it("withholds the lines that name another registered workspace and says how many", async () => {
    const other = await registerWithOther();
    await placeSession([join(other, "notes.md")]);
    const out = await fire(repo);

    expect(out.startsWith("# Orientation\n")).toBe(true);
    expect(out).toContain("## Is this current");
    expect(out).toContain(
      "> Withheld: 2 lines of this position name another registered workspace and were not passed to this session.",
    );
    // Two lines far apart: the recent-files line and the newest session's digest.
    expect(out).toContain("\n- (withheld: 1 line)\n");
    expect(out).toContain("\n  - (withheld: 1 line)\n");
    expect(out).not.toContain("beta-planning");
    expect(await namesOther(out)).toBe(false);
    await expect(access(basouPaths(repo).files.orientation)).rejects.toThrow();
  });

  it("folds adjacent withheld lines into one, indented as the first of them", async () => {
    await registerWithOther();
    await placeSession([join(repo, "notes.md")]);
    await placeDecisions([
      {
        title: "older track about beta-planning",
        at: "2026-05-08T10:00:00+09:00",
        track: true,
        rationale: "beta-planning moved",
      },
      { title: "newer track about beta-planning", at: "2026-05-08T10:30:00+09:00", track: true },
    ]);
    const out = await fire(repo);
    // Newest first: the newer track's title, the older track's title and its
    // rationale -- three lines in a row, one replacement.
    expect(out).toContain("\n- (withheld: 3 lines)\nWhen finished, close it with");
    expect(out).not.toContain("beta-planning");
    expect(await namesOther(out)).toBe(false);
  });

  it("indents the replacement as the first withheld line, so the list keeps its shape", async () => {
    await registerWithOther();
    await placeSession([join(repo, "notes.md")]);
    await placeDecisions([
      { title: "beta-planning cleanup", at: "2026-05-08T10:00:00+09:00", track: true },
      {
        title: "a clean direction",
        at: "2026-05-08T10:30:00+09:00",
        track: true,
        rationale: "notes kept in beta-planning",
      },
    ]);
    const out = await fire(repo);
    expect(out).toContain("\n- a clean direction [decision_01HXABCDEF1234567890ABCD01]");
    // The clean track's rationale and the next track's title: two lines from
    // an indented one.
    expect(out).toContain("\n  - (withheld: 2 lines)\n");
    expect(await namesOther(out)).toBe(false);
  });

  // A title is cut to fit the position. Cut across a name, the line keeps only
  // its start, which no longer reads as the name -- so a line is judged by the
  // whole text it was made from.
  it("withholds a line whose name the cut would have split", async () => {
    await registerWithOther();
    await placeSession([join(repo, "notes.md")]);
    const title = `${"x".repeat(195)}beta-planning notes`;
    await placeDecisions([{ title, at: "2026-05-08T10:00:00+09:00" }]);

    const rendered = await renderOrientationForRoot(repo, {}, { cwd: repo }, { write: false });
    expect(rendered.body).toContain(`${"x".repeat(195)}beta…`);
    expect(await namesOther(rendered.body)).toBe(false);

    const out = await fire(repo);
    expect(out).not.toContain("x".repeat(195));
    expect(out).toContain("> Withheld:");
  });

  it("hands over the position whole, with no note, when nothing names another workspace", async () => {
    await registerWithOther();
    await placeSession([join(repo, "notes.md")]);
    const out = await fire(repo);
    expect(out).not.toContain("Withheld");
    expect(out).not.toContain("withheld:");
    const rendered = await renderOrientationForRoot(repo, {}, { cwd: repo }, { write: false });
    // The generated line carries the moment of rendering; the rest is the same text.
    // Only the moment of rendering differs; the counts on the same line do not.
    const settle = (text: string) => text.replace(/^(> Generated at )\S+/m, "$1(now)");
    expect(settle(out)).toBe(settle(`${rendered.body}\n`));
  });

  // Fail-closed: a position the hook could not filter is not handed over.
  /** Fire the hook with `prepare` standing in for the handover; returns what it printed. */
  async function fireWith(prepare: Parameters<typeof renderRegisteredWorkspacePosition>[2]) {
    let out = "";
    await doRunHookSessionStart({
      readStdin: async () => JSON.stringify({ session_id: "s", cwd: repo, source: "startup" }),
      write: (t) => {
        out += t;
      },
      render: (cwd) => renderRegisteredWorkspacePosition(cwd, portfolioPath, prepare),
      observe: async () => {},
    });
    return out;
  }

  // Fail-closed: a position the hook could not filter is not handed over.
  it("stays silent when the lines cannot be replaced", async () => {
    const other = await registerWithOther();
    await placeSession([join(other, "notes.md")]);
    let reached = false;
    const out = await fireWith((args) =>
      preparePositionHandover({
        ...args,
        replace: () => {
          reached = true;
          throw new Error("injected");
        },
      }),
    );
    expect(reached).toBe(true);
    expect(out).toBe("");
  });

  it("stays silent when the registry cannot be read again to filter the position", async () => {
    const other = await registerWithOther();
    await placeSession([join(other, "notes.md")]);
    const out = await fireWith((args) =>
      preparePositionHandover({ ...args, configPath: join(dir, "gone.yaml") }),
    );
    expect(out).toBe("");
  });

  // The notice and the replacements are basou's words. A workspace named like
  // one of them would be named by them, so the text is scanned once more as
  // it goes out, and a name that survives silences the hook.
  it("stays silent when a name would survive in the notice itself", async () => {
    const operator = join(dir, "operator");
    await writeFile(
      portfolioPath,
      `workspaces:\n  - path: ${JSON.stringify(repo)}\n  - path: ${JSON.stringify(operator)}\n`,
    );
    await placeSession([join(operator, "notes.md")]);
    expect(await fire(repo)).toBe("");
  });

  it("still prints when the registry also lists the workspace's own view", async () => {
    const view = join(dir, "ws-workspace");
    await mkdir(view);
    await symlink(repo, join(view, "ws"));
    await writeFile(
      portfolioPath,
      `workspaces:\n  - path: ${JSON.stringify(repo)}\n  - path: ${JSON.stringify(view)}\n`,
    );
    await placeSession([join(view, "ws", "notes.md")]);
    const out = await fire(repo);
    expect(out).toContain("# Orientation");
    expect(out).toContain("notes.md");
  });

  it("still prints when other workspaces are registered but the position names none", async () => {
    const other = join(dir, "beta-planning");
    await writeFile(
      portfolioPath,
      `workspaces:\n  - path: ${JSON.stringify(repo)}\n  - path: ${JSON.stringify(other)}\n`,
    );
    await placeSession([join(repo, "notes.md")]);
    const out = await fire(repo);
    expect(out).toContain("# Orientation");
    expect(out).toContain("notes.md");
  });
});

describe("hook install / status codex: trust line, leftover face block, unchanged reinstall", () => {
  let dir: string;
  let hooksPath: string;
  let configPath: string;
  let facePath: string;
  let logs: string[];
  let logSpy: ReturnType<typeof vi.spyOn>;
  const cliEntry = "/abs/basou/packages/cli/dist/index.js";
  const ctx: HookInstallContext = { resolveCliEntry: () => cliEntry };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "basou-hook-codex2-"));
    hooksPath = join(dir, "hooks.json");
    configPath = join(dir, "config.toml");
    facePath = join(dir, "AGENTS.md");
    logs = [];
    logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg));
    });
  });
  afterEach(async () => {
    logSpy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  });

  it("install ends with the Codex trust verdict", async () => {
    await doRunCodexHookInstall(
      { hooks: hooksPath, codexConfig: configPath, codexFace: facePath },
      ctx,
    );
    expect(logs.join("\n")).toContain("Codex trust: not yet trusted");
  });

  it("install and status point at a leftover orientation block in the face, and stay quiet without one", async () => {
    await writeFile(
      facePath,
      "# notes\n<!-- BASOU:ORIENTATION:START -->\nold position\n<!-- BASOU:ORIENTATION:END -->\n",
    );
    await doRunCodexHookInstall(
      { hooks: hooksPath, codexConfig: configPath, codexFace: facePath },
      ctx,
    );
    expect(logs.join("\n")).toContain("basou channel clear codex");
    expect(logs.join("\n")).toContain("earlier basou");

    logs.length = 0;
    await doRunCodexHookStatus({ hooks: hooksPath, codexConfig: configPath, codexFace: facePath });
    expect(logs.join("\n")).toContain("basou channel clear codex");

    logs.length = 0;
    await writeFile(facePath, "# notes only\n");
    await doRunCodexHookStatus({ hooks: hooksPath, codexConfig: configPath, codexFace: facePath });
    expect(logs.join("\n")).not.toContain("channel clear");
  });

  it("a reformat-only reinstall neither rewrites the file nor takes a backup nor asks to re-trust", async () => {
    await doRunCodexHookInstall(
      { hooks: hooksPath, codexConfig: configPath, codexFace: facePath },
      ctx,
    );
    const canonical = JSON.parse(await readFile(hooksPath, "utf8")) as unknown;
    const fourSpace = `${JSON.stringify(canonical, null, 4)}\n`;
    await writeFile(hooksPath, fourSpace);
    logs.length = 0;
    await doRunCodexHookInstall(
      { hooks: hooksPath, codexConfig: configPath, codexFace: facePath },
      ctx,
    );
    expect(await readFile(hooksPath, "utf8")).toBe(fourSpace);
    await expect(access(`${hooksPath}.basou-bak`)).rejects.toThrow();
    expect(logs.join("\n")).toContain("already registered");
    expect(logs.join("\n")).not.toContain("Updated");
  });
});

describe("doRunHookStop — the protocol-update gate", () => {
  let pdir: string;
  let pconfig: string;
  let psource: string;
  let ptarget: string;
  let tpath: string;

  /** Write a real transcript file whose first record dates the session start. */
  async function transcript(startedAt: string, extra: string[] = []): Promise<string> {
    const lines = [JSON.stringify({ type: "user", timestamp: startedAt }), ...extra];
    await writeFile(tpath, `${lines.join("\n")}\n`);
    return lines.join("\n");
  }

  /** Sync the declared protocols into `ptarget`, stamping at the current time. */
  async function sync(): Promise<void> {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await doRunProtocolSync({ config: pconfig, target: ptarget });
    log.mockRestore();
  }

  /**
   * Sync the current protocols and return a session start dated at that sync.
   *
   * Using the baseline stamp's own date is what makes these tests mean what
   * they say: a session that started THEN has read exactly this block, so a
   * later delivery can only be something that changed afterwards. A wall-clock
   * "a minute ago" would sit before the baseline sync too, and every case would
   * pass by delivering the baseline.
   */
  async function syncAndStart(): Promise<string> {
    await sync();
    const stamp = parseProtocolStamp(await readFile(ptarget, "utf8"));
    if (stamp === null) throw new Error("expected the synced block to carry a stamp");
    return stamp.changedAt;
  }

  /** Drive the Stop hook against this test's real transcript file and target. */
  function runGate(body: string, opts: { block?: boolean } = {}): Promise<string> {
    return run({ transcript_path: tpath, stop_hook_active: false }, body, opts, {
      protocolTargetPath: ptarget,
    });
  }

  beforeEach(async () => {
    pdir = await mkdtemp(join(tmpdir(), "basou-hook-protocol-"));
    psource = join(pdir, "capture.md");
    pconfig = join(pdir, "protocols.yaml");
    ptarget = join(pdir, "CLAUDE.md");
    tpath = join(pdir, "transcript.jsonl");
    await writeFile(psource, "Capture decisions at the end of a session.\n");
    await writeFile(
      pconfig,
      `protocols:\n  - source: ${psource}\n    title: Session-end capture\n`,
    );
  });

  afterEach(async () => {
    await rm(pdir, { recursive: true, force: true });
  });

  it("hands the running session the protocols when they changed after it started", async () => {
    const startedAt = await syncAndStart(); // the copy the session reads at start
    await writeFile(psource, "Capture decisions AND the next step.\n");
    await sync(); // the operator publishes an update mid-session

    const context = nudgeContext(await runGate(await transcript(startedAt)));
    expect(context).toContain("Capture decisions AND the next step.");
    expect(context).toContain("## Session-end capture");
    expect(context).toContain("COMPLETE current set");
  });

  it("delivers the complete set, so a withdrawn protocol is announced by its absence", async () => {
    const second = join(pdir, "review.md");
    await writeFile(second, "Review before shipping.\n");
    await writeFile(
      pconfig,
      `protocols:\n  - source: ${psource}\n    title: Session-end capture\n  - source: ${second}\n    title: Review\n`,
    );
    const startedAt = await syncAndStart();

    await writeFile(
      pconfig,
      `protocols:\n  - source: ${psource}\n    title: Session-end capture\n`,
    );
    await sync();

    const context = nudgeContext(await runGate(await transcript(startedAt)));
    expect(context).toContain("## Session-end capture");
    expect(context).not.toContain("Review before shipping.");
    expect(context).toContain("withdrawn");
  });

  it("stays silent when the protocols have not changed since the session started", async () => {
    const startedAt = await syncAndStart();
    expect(await runGate(await transcript(startedAt))).toBe("");
  });

  it("stays silent for an edit the operator has not synced", async () => {
    const startedAt = await syncAndStart();
    await writeFile(psource, "An unpublished draft.\n"); // edited, never synced
    expect(await runGate(await transcript(startedAt))).toBe("");
  });

  it("cannot leak an unsynced draft even when a later sync does publish something else", async () => {
    const second = join(pdir, "review.md");
    await writeFile(second, "Review before shipping.\n");
    const startedAt = await syncAndStart();

    await writeFile(psource, "An unpublished draft.\n"); // never synced
    await writeFile(
      pconfig,
      `protocols:\n  - source: ${psource}\n    title: Session-end capture\n  - source: ${second}\n    title: Review\n`,
    );
    // This sync publishes the draft along with the new protocol, which is what
    // `protocol sync` MEANS -- the block is the published state either way.
    await sync();

    const context = nudgeContext(await runGate(await transcript(startedAt)));
    expect(context).toContain("Review before shipping.");
    expect(context).toContain("An unpublished draft.");
  });

  it("stays silent for an edit that changes no rendered text", async () => {
    const startedAt = await syncAndStart();
    await writeFile(psource, "Capture decisions at the end of a session.\n\n\n");
    await sync();
    expect(await runGate(await transcript(startedAt))).toBe("");
  });

  it("does not repeat itself: its own earlier delivery in the transcript silences it", async () => {
    const startedAt = await syncAndStart();
    await writeFile(psource, "Capture decisions AND the next step.\n");
    await sync();

    const first = await runGate(await transcript(startedAt));
    expect(nudgeContext(first)).toContain("Capture decisions AND the next step.");

    // The tool records a hook's output in the transcript, so the next turn
    // finds the earlier delivery and does not send it again. The gate scans the
    // real file, so this asserts the scan, not the record shape.
    const body = await transcript(startedAt, [
      JSON.stringify({ type: "attachment", attachment: { hookEvent: "Stop", stdout: first } }),
    ]);
    expect(await runGate(body)).toBe("");
  });

  it("delivers a SECOND update in the same session, because the token carries the block state", async () => {
    const startedAt = await syncAndStart();
    await writeFile(psource, "Capture decisions AND the next step.\n");
    await sync();
    const first = await runGate(await transcript(startedAt));

    // The operator watches the agent misapply it and tightens the wording.
    await writeFile(psource, "Capture decisions AND the next step, in that order.\n");
    await sync();
    const body = await transcript(startedAt, [
      JSON.stringify({ type: "attachment", attachment: { hookEvent: "Stop", stdout: first } }),
    ]);
    expect(nudgeContext(await runGate(body))).toContain("in that order.");
  });

  it("dates the session from the HEAD of a long transcript, not its tail", async () => {
    const startedAt = await syncAndStart();
    await writeFile(psource, "Capture decisions AND the next step.\n");
    await sync();

    // Pad past the tail bound the other gates read, so a tail-derived start
    // would be later than the sync and the delivery would be lost.
    const filler = JSON.stringify({
      type: "user",
      timestamp: new Date().toISOString(),
      pad: "x".repeat(4096),
    });
    const lines = [JSON.stringify({ type: "user", timestamp: startedAt })];
    for (let i = 0; i < 3000; i++) lines.push(filler);
    await writeFile(tpath, `${lines.join("\n")}\n`);

    expect(nudgeContext(await runGate(""))).toContain("Capture decisions AND the next step.");
  });

  it("upgrading is silent: the first sync over an older stamp-less block announces nothing", async () => {
    // Every existing installation takes this path once. The block an older
    // basou wrote holds the same protocol text, so no running session is owed
    // anything -- and dating the new stamp at `now` would tell every session on
    // the machine that its protocols changed.
    // The block an older basou wrote: the same managed note, no stamp.
    const sections = "## Session-end capture\n\nCapture decisions at the end of a session.";
    await writeFile(
      ptarget,
      `${PROTOCOL_START}\n${MANAGED_NOTE}\n\n${sections}\n${PROTOCOL_END}\n`,
    );
    const startedAt = new Date().toISOString();
    await sync();
    expect(await runGate(await transcript(startedAt))).toBe("");
  });

  it("upgrading still delivers when the older block's text really is out of date", async () => {
    await writeFile(
      ptarget,
      `${PROTOCOL_START}\n<!-- old managed note -->\n\n## Session-end capture\n\nSomething else entirely.\n${PROTOCOL_END}\n`,
    );
    // Dated a millisecond BEFORE the sync, not at it. The gate compares the
    // stamp to the session start with a strict `>` -- a stamp made in the very
    // millisecond a session started is not newer than that session -- and a
    // warm sync finishes inside the millisecond often enough to fail this test
    // about 1 run in 7 when the whole file runs. The test is about delivering
    // a real change, not about that boundary, so it steps off it.
    const startedAt = new Date(Date.now() - 1).toISOString();
    await sync();
    expect(nudgeContext(await runGate(await transcript(startedAt)))).toContain(
      "Capture decisions at the end of a session.",
    );
  });

  it("stays silent when the block carries no stamp (rendered by an older basou)", async () => {
    await writeFile(
      ptarget,
      `${PROTOCOL_START}\n<!-- old note -->\n\n## Session-end capture\n\nold text\n${PROTOCOL_END}\n`,
    );
    expect(await runGate(await transcript(new Date().toISOString()))).toBe("");
  });

  it("hands no session a block edited by hand after the last sync", async () => {
    const startedAt = await syncAndStart();
    await writeFile(psource, "Capture decisions AND the next step.\n");
    await sync(); // due for this session, as the first case shows
    const body = await readFile(ptarget, "utf8");
    await writeFile(ptarget, body.replace("AND the next step.", "AND an unsynced aside."));
    expect(await runGate(await transcript(startedAt))).toBe("");
  });

  it("hands the synced set once to a session that read a hand edit the next sync discards", async () => {
    const synced = await syncAndStart();
    const body = await readFile(ptarget, "utf8");
    await writeFile(ptarget, body.replace("at the end of a session.", "whenever it suits."));
    // A session starts after the edit and reads it at start.
    const startedAt = new Date(Date.parse(synced) + 1).toISOString();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await sync(); // sources unchanged: the edit is discarded
    err.mockRestore();

    const context = nudgeContext(await runGate(await transcript(startedAt)));
    expect(context).toContain("Capture decisions at the end of a session.");
    expect(context).not.toContain("whenever it suits.");
  });

  it("still delivers a block an earlier basou stamped over CRLF text", async () => {
    // An earlier basou took the digest of the CRLF text as written.
    const raw = "## Session-end capture\r\n\r\nCapture decisions at the end of a session.";
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const stamp = { changedAt: new Date().toISOString(), contentHash: protocolBlockHash(raw) };
    await writeFile(
      ptarget,
      `${PROTOCOL_START}\n${MANAGED_NOTE}\n${renderProtocolStamp(stamp)}\n\n${raw}\n${PROTOCOL_END}\n`,
    );
    expect(nudgeContext(await runGate(await transcript(startedAt)))).toContain(
      "Capture decisions at the end of a session.",
    );
  });

  it("stays silent when the stamp line holds words in place of its fields", async () => {
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    await sync();
    const body = await readFile(ptarget, "utf8");
    await writeFile(
      ptarget,
      body
        .split("\n")
        .map((l) =>
          l.startsWith("<!-- basou:protocols v1 ")
            ? "<!-- basou:protocols v1 TODO: move the Friday rule -->"
            : l,
        )
        .join("\n"),
    );
    expect(await runGate(await transcript(startedAt))).toBe("");
  });

  it("stays silent when there is no protocol block at all", async () => {
    await writeFile(ptarget, "# just the operator's own CLAUDE.md\n");
    expect(await runGate(await transcript(new Date().toISOString()))).toBe("");
  });

  it("stays silent when the transcript never dates the session start", async () => {
    await sync();
    await writeFile(psource, "Capture decisions AND the next step.\n");
    await sync();
    await writeFile(tpath, `${JSON.stringify({ type: "user" })}\n`);
    expect(await runGate("")).toBe("");
  });

  it("leads the envelope, ahead of the capture nudge it sets the rules for", async () => {
    const startedAt = await syncAndStart();
    await writeFile(psource, "Capture decisions AND the next step.\n");
    await sync();

    const body = await transcript(startedAt, [editLine(2)]);
    const context = nudgeContext(await runGate(body));
    expect(context.indexOf("SUPERSEDES")).toBeLessThan(context.indexOf("basou decision capture"));
  });

  it("fires on its own, without any capture or review nudge to ride along with", async () => {
    const startedAt = await syncAndStart();
    await writeFile(psource, "Capture decisions AND the next step.\n");
    await sync();

    const body = await transcript(startedAt, [bashLine(3)]);
    const context = nudgeContext(await runGate(body));
    expect(context).toContain("Capture decisions AND the next step.");
    expect(context).not.toContain("basou decision capture");
  });

  it("honours the loop guard: a continuation turn delivers nothing", async () => {
    const startedAt = await syncAndStart();
    await writeFile(psource, "Capture decisions AND the next step.\n");
    await sync();

    const body = await transcript(startedAt);
    const out = await run(
      { transcript_path: tpath, stop_hook_active: true },
      body,
      {},
      {
        protocolTargetPath: ptarget,
      },
    );
    expect(out).toBe("");
  });

  it("blocks with the protocol text when the operator opted into enforcement", async () => {
    const startedAt = await syncAndStart();
    await writeFile(psource, "Capture decisions AND the next step.\n");
    await sync();

    const parsed = JSON.parse(await runGate(await transcript(startedAt), { block: true })) as {
      decision: string;
      reason: string;
    };
    expect(parsed.decision).toBe("block");
    expect(parsed.reason).toContain("Capture decisions AND the next step.");
  });

  it("lets the capture nudge through when the target is unreadable", async () => {
    await rm(ptarget, { force: true });
    const body = await transcript(new Date().toISOString(), [editLine(2)]);
    expect(nudgeContext(await runGate(body))).toContain("basou decision capture");
  });
});

describe("the hook handlers' output when its reader is gone", () => {
  /**
   * A stream whose reader is gone: every write fails with EPIPE, reported
   * after write() has returned, as a pipe reports it.
   */
  function readerGone(): Writable {
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    return new Writable({
      write(_chunk, _encoding, callback) {
        setImmediate(() => callback(epipe));
      },
    });
  }

  /**
   * Resolves once `stream` closes. A failed write makes the stream emit
   * 'error' and then 'close'; with no listener the 'error' is thrown instead,
   * 'close' never follows, and awaiting this times out. It also times out
   * when nothing was written to the stream at all.
   */
  function closeOf(stream: Writable): Promise<void> {
    return new Promise((resolve) => stream.on("close", () => resolve()));
  }

  it("writeHookOutput absorbs a write the reader can no longer take", async () => {
    const stream = readerGone();
    const closed = closeOf(stream);
    writeHookOutput("{}\n", stream);
    await closed;
    expect(stream.destroyed).toBe(true);
  });

  it("writeHookOutput adds its listener once, however many times it writes", () => {
    const stream = new Writable({ write: (_chunk, _encoding, callback) => callback() });
    writeHookOutput("a\n", stream);
    writeHookOutput("b\n", stream);
    expect(stream.listenerCount("error")).toBe(1);
  });

  it("hook stop writes through it when no sink is injected", async () => {
    const stream = readerGone();
    const closed = closeOf(stream);
    await doRunHookStop(
      {},
      {
        readStdin: async () =>
          JSON.stringify({ transcript_path: join(hookSuiteDir, "absent-transcript.jsonl") }),
        readTranscript: async () => editLine(2),
        protocolTargetPath: absentProtocolTarget,
        observe: async () => {},
        stdout: stream,
      },
    );
    await closed;
    expect(stream.destroyed).toBe(true);
  });

  it("hook session-start writes through it when no sink is injected", async () => {
    const stream = readerGone();
    const closed = closeOf(stream);
    await doRunHookSessionStart({
      readStdin: async () => JSON.stringify({ session_id: "s", cwd: hookSuiteDir }),
      render: async () => ({ body: "# Orientation\n" }),
      observe: async () => {},
      stdout: stream,
    });
    await closed;
    expect(stream.destroyed).toBe(true);
  });
});

describe("the hook handlers exit 0 when their reader is gone (built CLI)", () => {
  // Runs the built CLI the way a hook runner does: CI builds before it tests;
  // locally run `pnpm -r build` first. HOME is a fresh directory, so the
  // handlers read no real portfolio, protocol block or store.
  const distEntry = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "dist",
    "index.js",
  );
  const execFileAsync = promisify(execFile);
  const ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };
  let home: string;

  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "basou-hook-reader-")));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  /**
   * Run `basou hook <handler>` with `payload` on stdin. With `readerGone`, the
   * read end of the hook's stdout is closed before the hook can write, so its
   * write fails with EPIPE, as when the tool has stopped reading.
   */
  async function runHook(
    handler: "stop" | "session-start" | "user-prompt-submit" | "post-tool-use",
    payload: Record<string, unknown>,
    readerGone: boolean,
    flags: string[] = [],
  ): Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }> {
    const child = spawn(process.execPath, [distEntry, "hook", handler, ...flags], {
      env: { ...ENV, HOME: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    if (readerGone) {
      child.stdout.destroy();
    } else {
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
    }
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.stdin.end(JSON.stringify(payload));
    const [code, signal] = (await once(child, "close")) as [number | null, string | null];
    return { code, signal, stdout, stderr };
  }

  it("hook stop", async () => {
    // Before writeHookOutput this exited 1, with Node's unhandled 'error' trace
    // on stderr.
    const transcriptPath = join(home, "transcript.jsonl");
    await writeFile(transcriptPath, `${editLine(2)}\n`);
    const payload = { session_id: "s", transcript_path: transcriptPath, cwd: home };

    // With a reader the same payload produces output, so the run without one
    // is a failed write and not an empty one.
    const read = await runHook("stop", payload, false);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain("hookSpecificOutput");

    const gone = await runHook("stop", payload, true);
    expect({ code: gone.code, signal: gone.signal, stderr: gone.stderr }).toEqual({
      code: 0,
      signal: null,
      stderr: "",
    });
  });

  /** A workspace registered in the fresh HOME's portfolio, and its repository. */
  async function registeredWorkspace(): Promise<string> {
    const repo = join(home, "ws");
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init", "-q", repo], { env: ENV });
    await writeManifest(
      await ensureBasouDirectory(repo),
      createManifest({
        workspaceName: "ws",
        now: new Date("2026-11-08T03:00:00.000Z"),
        workspaceId: "ws_01HXABCDEF1234567890ABCDEF",
      }),
    );
    await mkdir(join(home, ".basou"), { recursive: true });
    await writeFile(
      join(home, ".basou", "portfolio.yaml"),
      `workspaces:\n  - path: ${JSON.stringify(repo)}\n`,
    );
    return repo;
  }

  it("the two hooks of a Codex session, with every flag install passes them", async () => {
    const repo = await registeredWorkspace();
    const rolloutPath = join(home, "rollout.jsonl");
    const lines = [
      rollout.meta(),
      rollout.patched("/w/a.ts", "/w/b.ts", "/w/c.ts"),
      rollout.exec("call_push", "git push"),
    ];
    await writeFile(rolloutPath, `${lines.join("\n")}\n`);
    const payload = { session_id: "s", transcript_path: rolloutPath, cwd: repo };
    const said = async (
      handler: "stop" | "user-prompt-submit",
      ...flags: string[]
    ): Promise<string> => {
      const run = await runHook(handler, payload, false, flags);
      expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
      return run.stdout;
    };
    const [plain, few, review, line, both, high] = await Promise.all([
      said("user-prompt-submit"),
      said("user-prompt-submit", "--min-edits", "4"),
      said("user-prompt-submit", "--min-edits", "3", "--require-review"),
      said("stop", "--notice"),
      said("stop", "--notice", "--require-review", "--min-edits", "3"),
      said("stop", "--notice", "--require-review", "--min-edits", "4"),
    ]);
    expect(promptContext(plain)).toContain("basou:capture-reminded");
    expect(plain).not.toContain("basou:review-reminded");
    expect(few).toBe("");
    expect(promptContext(review)).toContain("basou:review-reminded:call_push");
    const { unrecorded } = hookNoticeStrings("en");
    expect(notice(line)).toBe(unrecorded({ decisions: true, review: false }, "not_running"));
    expect(notice(both)).toBe(unrecorded({ decisions: true, review: true }, "not_running"));
    expect(high).toBe("");

    const gone = await runHook("user-prompt-submit", payload, true);
    expect({ code: gone.code, signal: gone.signal, stderr: gone.stderr }).toEqual({
      code: 0,
      signal: null,
      stderr: "",
    });
    // The two forms say opposite things of one turn, so together they are a usage error.
    const mixed = await runHook("stop", payload, false, ["--notice", "--block"]);
    expect({ code: mixed.code, stdout: mixed.stdout }).toEqual({ code: 1, stdout: "" });
    expect(mixed.stderr).toContain("'--notice' cannot be used with option '--block'");
  });

  it("the three hooks of a Claude Code session, with every flag install passes them", async () => {
    const repo = await registeredWorkspace();
    const transcriptPath = join(home, "transcript.jsonl");
    const lines = [
      claude.prompt("p1"),
      edited("e1", "/w/a"),
      edited("e2", "/w/b"),
      edited("e3", "/w/c"),
      claude.call("s1", "Bash", { command: "git push" }),
    ];
    await writeFile(transcriptPath, `${lines.join("\n")}\n`);
    const payload = {
      session_id: "s",
      transcript_path: transcriptPath,
      cwd: repo,
      tool_name: "Bash",
      tool_use_id: "s1",
      tool_input: { command: "git push" },
    };
    const said = async (
      handler: "stop" | "user-prompt-submit" | "post-tool-use",
      ...flags: string[]
    ): Promise<string> => {
      const run = await runHook(handler, payload, false, flags);
      expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
      return run.stdout;
    };
    const every = ["--require-review", "--min-edits", "3"];
    const [byGit, byGh, message, line] = await Promise.all([
      said("post-tool-use", "--ship-by", "git", ...every),
      said("post-tool-use", "--ship-by", "gh", ...every),
      said("user-prompt-submit", ...every),
      said("stop", "--notice", ...every),
    ]);
    const beside = addedContext(byGit, "PostToolUse");
    expect(beside).toContain("basou:review-reminded:s1");
    expect(byGh).toBe("");
    const next = addedContext(message, "UserPromptSubmit");
    expect(next).toContain("basou:capture-reminded");
    expect(next).toContain("basou:review-reminded:s1");
    expect(notice(line)).toBe(
      hookNoticeStrings("en").unrecorded(
        { decisions: true, review: true },
        "next_message",
        "Claude",
      ),
    );

    const gone = await runHook("post-tool-use", payload, true);
    expect({ code: gone.code, signal: gone.signal, stderr: gone.stderr }).toEqual({
      code: 0,
      signal: null,
      stderr: "",
    });
  });

  it("hook session-start", async () => {
    // Before writeHookOutput this exited 1 on Node.js 22, as hook stop did. On
    // 24 and 25 (measured on macOS) the same unhandled 'error' was thrown, yet
    // the run still exited 0: where this handler's write runs, the throw did
    // not end the process. So there this test alone does not pin the listener
    // for session-start; "hook session-start writes through it when no sink is
    // injected" does.
    const repo = await registeredWorkspace();
    const payload = { session_id: "s", cwd: repo, source: "startup" };

    const read = await runHook("session-start", payload, false);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain("# Orientation");

    const gone = await runHook("session-start", payload, true);
    expect({ code: gone.code, signal: gone.signal, stderr: gone.stderr }).toEqual({
      code: 0,
      signal: null,
      stderr: "",
    });
  });
});

// --- Claude Code: the hooks that hold no turn --------------------------------

/** Records of a Claude Code transcript, in the shapes it writes (content made up). */
const claude = {
  prompt: (promptId: string, timestamp?: string): string =>
    JSON.stringify({ type: "user", promptId, message: { content: "do it" }, timestamp }),
  /** One tool call, as one assistant record. */
  call: (id: string, name: string, input: Record<string, unknown>, message = `msg_${id}`): string =>
    JSON.stringify({
      type: "assistant",
      message: { id: message, content: [{ type: "tool_use", id, name, input }] },
    }),
  /** What Claude Code records when a hook adds context. */
  hookContext: (hookEvent: string, text: string): string =>
    JSON.stringify({
      type: "attachment",
      attachment: { type: "hook_additional_context", hookEvent, content: [text] },
    }),
};
const edited = (id: string, path: string): string => claude.call(id, "Edit", { file_path: path });

/** The text a hook of `event` adds to the agent's context. */
function addedContext(out: string, event: "PostToolUse" | "UserPromptSubmit"): string {
  expect(out.length).toBeGreaterThan(0);
  const parsed = JSON.parse(out) as Record<string, { hookEventName: string }>;
  expect(Object.keys(parsed)).toEqual(["hookSpecificOutput"]);
  expect(parsed.hookSpecificOutput?.hookEventName).toBe(event);
  return (parsed.hookSpecificOutput as unknown as { additionalContext: string }).additionalContext;
}

describe("a record made on a command line that then failed", () => {
  /** What the hooks take a failed line for that ran `command` and printed `printed`. */
  function taken(command: string, printed: string): { captured: boolean; reviewed: boolean } {
    const lines = [
      claude.prompt("p1"),
      edited("e1", "/w/a"),
      edited("e2", "/w/b"),
      claude.call("s1", "Bash", { command: "git push" }),
      claude.call("r1", "Bash", { command }),
    ];
    const failed = { type: "tool_result", tool_use_id: "r1", is_error: true, content: printed };
    const records = [
      ...lines.map((line) => JSON.parse(line)),
      { type: "user", message: { content: [failed] } },
    ];
    const verdict = evaluateStopHook({ records, stopHookActive: false });
    return { captured: verdict.kind === "silent", reviewed: !verdict.review.fires };
  }

  it("is read from what the commands print", async () => {
    const root = join(hookSuiteDir, "ws");
    await promisify(execFile)("git", ["init", "-q", root], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull },
    });
    await writeManifest(
      await ensureBasouDirectory(root),
      createManifest({ workspaceName: "ws", now: new Date("2026-11-08T03:00:00.000Z") }),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const said = async (run: Promise<unknown>): Promise<string> => {
      await run;
      return log.mock.calls.splice(0).flat().join("\n");
    };
    const input = (value: unknown) => ({ cwd: root, readInput: async () => JSON.stringify(value) });
    const at = { cwd: root };
    const review = { target: "t", reviewer: "r", verdict: "pass" };
    const every =
      "basou note x; basou decision capture; basou decision record; basou review record; false";
    const captured = { captured: true, reviewed: false };
    const none = { captured: false, reviewed: false };
    try {
      for (const json of [false, true]) {
        const decisions = [{ title: 'It is "so"', kind: "decision" }];
        const record = await said(doRunDecisionRecord({ title: "one", json }, at));
        const outputs = [
          await said(doRunNote("next: x", { json }, at)),
          record,
          await said(doRunDecisionRecord({ title: "two", track: true, json }, at)),
          await said(doRunDecisionCapture({ json }, input(decisions))),
        ];
        for (const output of outputs) expect(taken(every, output), output).toEqual(captured);
        const reviewed = await said(doRunReviewRecord({ json }, input(review)));
        expect(taken(every, reviewed), reviewed).toEqual({ captured: false, reviewed: true });
        // Neither a preview nor another command that names a decision recorded one.
        const id = /decision_[0-9A-Z]{26}/.exec(record)?.[0] ?? "";
        const others = [
          await said(doRunDecisionVoid(id, { reason: "old", json }, at)),
          await said(doRunDecisionCapture({ dryRun: true, json }, input(decisions))),
          await said(doRunReviewRecord({ dryRun: true, json }, input(review))),
        ];
        for (const output of others) {
          expect(output).not.toBe("");
          expect(taken(every, output), output).toEqual(none);
        }
      }
    } finally {
      log.mockRestore();
    }
    const unfinished = new FailedToFinalizeError(
      "ses_01HXABCDEF1234567890ABCDEF",
      ["evt_01HXABCDEF1234567890ABCDEF"],
      undefined,
    );
    const lines = failedToFinalizeClassifier.additionalLines(unfinished).join("\n");
    expect(taken(every, lines)).toEqual({ captured: true, reviewed: true });
  });
});

describe("a Claude Code session: reminded while it works, and with the next message", () => {
  type Hook = "tool" | "prompt" | "stop";

  /** Drive one hook with a transcript; `payload` adds to what Claude Code sends. */
  async function runClaude(
    hook: Hook,
    lines: string[],
    options: HookPostToolUseOptions = {},
    extra: {
      payload?: Record<string, unknown>;
      /** Look for the workspace as the hook does; otherwise there is one, in English. */
      lookForWorkspace?: boolean;
    } & Partial<HookStopContext> = {},
  ): Promise<string> {
    let out = "";
    const { payload, lookForWorkspace, ...overrides } = extra;
    const ctx: HookStopContext = {
      readStdin: async () =>
        JSON.stringify({
          session_id: "s",
          cwd: hookSuiteDir,
          transcript_path: join(hookSuiteDir, "absent.jsonl"),
          ...payload,
        }),
      readTranscript: async () => lines.join("\n"),
      write: (text) => {
        out += text;
      },
      protocolTargetPath: absentProtocolTarget,
      portfolioConfigPath: join(hookSuiteDir, "absent-portfolio.yaml"),
      observe: async () => {},
      ...(lookForWorkspace === true
        ? {}
        : { claudeWorkspace: async () => ({ language: "en" as const }) }),
      ...overrides,
    };
    if (hook === "tool") await doRunHookPostToolUse(options, ctx);
    else if (hook === "prompt") await doRunHookUserPromptSubmit(options, ctx);
    else await doRunHookStop({ ...options, notice: true }, ctx);
    return out;
  }

  const editPayload = (id: string, path: string) => ({
    payload: {
      tool_name: "Edit",
      tool_use_id: id,
      tool_input: { file_path: path },
      tool_response: { filePath: path },
    },
  });
  const bashPayload = (id: string, command: string) => ({
    payload: {
      tool_name: "Bash",
      tool_use_id: id,
      tool_input: { command },
      tool_response: { stdout: "", stderr: "" },
    },
  });
  const worked = [claude.prompt("p1"), edited("e1", "/w/a"), edited("e2", "/w/b")];
  const shipped = [...worked, claude.call("s1", "Bash", { command: "git push" })];

  it("a whole session: once beside a tool's result, once with the next message, then not again", async () => {
    // The first edit is not enough; the second is.
    expect(await runClaude("tool", worked.slice(0, 2), {}, editPayload("e1", "/w/a"))).toBe("");
    const beside = addedContext(
      await runClaude("tool", worked, {}, editPayload("e2", "/w/b")),
      "PostToolUse",
    );
    expect(beside.startsWith(`${CLAUDE_TOOL_REMINDER_LEAD}\n\n`)).toBe(true);
    expect(beside).toContain("edited 2 files but recorded no decisions or next step");

    // It goes on working and records nothing: nothing more in this turn, and
    // one line for the user at its end.
    const ended = [...worked, claude.hookContext("PostToolUse", beside), edited("e3", "/w/c")];
    expect(await runClaude("tool", ended, {}, editPayload("e3", "/w/c"))).toBe("");
    const { unrecorded } = hookNoticeStrings("en");
    const missing = { decisions: true, review: false };
    expect(notice(await runClaude("stop", ended))).toBe(
      unrecorded(missing, "next_message", "Claude"),
    );

    // The next message asks once more, and says the message comes first.
    const withMessage = addedContext(await runClaude("prompt", ended), "UserPromptSubmit");
    expect(withMessage.startsWith(`${CLAUDE_MESSAGE_REMINDER_LEAD}\n\n`)).toBe(true);

    // A turn that adds nothing ends without a line; one that does says that
    // the reminder was given.
    const second = [
      ...ended,
      claude.prompt("p2"),
      claude.hookContext("UserPromptSubmit", withMessage),
    ];
    expect(await runClaude("prompt", second)).toBe("");
    expect(await runClaude("stop", second)).toBe("");
    const more = [...second, edited("e4", "/w/d")];
    expect(await runClaude("tool", more, {}, editPayload("e4", "/w/d"))).toBe("");
    expect(notice(await runClaude("stop", more))).toBe(unrecorded(missing, "given", "Claude"));

    // Once something is recorded, none of the three speaks.
    const recorded = [...ended, claude.call("n1", "Bash", { command: "basou note" })];
    expect(await runClaude("prompt", recorded)).toBe("");
    expect(await runClaude("stop", recorded)).toBe("");
    expect(await runClaude("tool", recorded, {}, editPayload("e5", "/w/e"))).toBe("");
  });

  it("asks for a review only with --require-review, once per ship", async () => {
    const recorded = [
      ...worked,
      claude.call("n1", "Bash", { command: "basou note" }),
      claude.call("s1", "Bash", { command: "git push" }),
    ];
    const push = bashPayload("s1", "git push");
    expect(await runClaude("tool", recorded, {}, push)).toBe("");
    expect(await runClaude("prompt", recorded)).toBe("");
    expect(await runClaude("stop", recorded)).toBe("");

    const review = { requireReview: true };
    expect(notice(await runClaude("stop", recorded, review))).toBe(
      hookNoticeStrings("en").unrecorded(
        { decisions: false, review: true },
        "next_message",
        "Claude",
      ),
    );
    const text = addedContext(await runClaude("tool", recorded, review, push), "PostToolUse");
    expect(text).toContain("basou:review-reminded:s1");
    expect(text).not.toContain("basou:capture-reminded");
    const reminded = [...recorded, claude.hookContext("PostToolUse", text)];
    for (const hook of ["tool", "prompt", "stop"] as const) {
      expect(await runClaude(hook, reminded, review, push), hook).toBe("");
    }
  });

  it("takes an answer from the payload, wherever Claude Code puts it", async () => {
    const questions = [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }];
    const answers = { "Which?": "neither" };
    const said = (tool_input: object, tool_response: unknown): Promise<string> =>
      runClaude(
        "tool",
        [claude.prompt("p1")],
        {},
        {
          payload: { tool_name: "AskUserQuestion", tool_use_id: "q1", tool_input, tool_response },
        },
      );
    for (const out of [
      await said({ questions, answers }, "answered"),
      await said({ questions }, { questions, answers }),
    ]) {
      expect(addedContext(out, "PostToolUse")).toContain("answered 1 open-ended question");
    }
    // Declined, or answered with an option that was offered.
    expect(await said({ questions }, null)).toBe("");
    expect(await said({ questions, answers: { "Which?": "A" } }, "answered")).toBe("");
  });

  it("speaks for a ship from the one hook that runs its first program", async () => {
    const both = "git push && gh pr create --fill";
    const cases: Array<[string, string | undefined, boolean]> = [
      [both, "git", true],
      [both, "gh", false],
      ["gh pr merge 3 && git push origin :x", "gh", true],
      ["gh pr merge 3 && git push origin :x", "git", false],
      ["git push", undefined, true],
      ["git status && gh pr view", "git", false],
      ["git status && gh pr view", "gh", false],
    ];
    for (const [command, shipBy, speaks] of cases) {
      const lines = [claude.prompt("p1"), claude.call("s1", "Bash", { command })];
      const options = shipBy === undefined ? {} : { shipBy };
      const out = await runClaude("tool", lines, options, bashPayload("s1", command));
      expect(out !== "", `${shipBy}: ${command}`).toBe(speaks);
    }
    // The flag is about Bash; an edit is not held back by it.
    expect(await runClaude("tool", worked, { shipBy: "gh" }, editPayload("e2", "/w/b"))).not.toBe(
      "",
    );
  });

  it("reads no transcript for a call that owes nothing, in a subagent, or without what it needs", async () => {
    const lines = [claude.prompt("p1"), claude.call("s1", "Bash", { command: "git push" })];
    const readTranscript = vi.fn(async () => lines.join("\n"));
    const push = bashPayload("s1", "git push").payload;
    const cases: Record<string, Record<string, unknown>> = {
      "not a ship": bashPayload("s1", "git status").payload,
      "another tool": { ...push, tool_name: "Read" },
      "a subagent": { ...push, agent_id: "a1" },
      "no tool name": { ...push, tool_name: undefined },
      "no call id": { ...push, tool_use_id: undefined },
      "no transcript": { ...push, transcript_path: null },
      "no input": { ...push, tool_input: null },
    };
    for (const [name, payload] of Object.entries(cases)) {
      expect(await runClaude("tool", [], {}, { payload, readTranscript }), name).toBe("");
    }
    expect(readTranscript).not.toHaveBeenCalled();
    expect(
      await runClaude("tool", [], {}, { payload: { ...push, agent_id: "" }, readTranscript }),
    ).not.toBe("");
  });

  it("is silent on a payload or a transcript it cannot read, and beside a Codex rollout", async () => {
    for (const raw of ["", "not json", "null", "[]", "{}"]) {
      expect(await runClaude("tool", worked, {}, { readStdin: async () => raw }), raw).toBe("");
    }
    const unreadable = async (): Promise<string> => {
      throw new Error("gone");
    };
    const push = bashPayload("s1", "git push");
    expect(await runClaude("tool", [], {}, { ...push, readTranscript: unreadable })).toBe("");
    const codex = [rollout.meta(), rollout.patched("/w/a", "/w/b"), rollout.exec("s1", "git push")];
    expect(await runClaude("tool", codex, {}, push)).toBe("");
    // The programmatic entry absorbs what is thrown.
    const failing = { readStdin: () => Promise.reject(new Error("stdin")) };
    await expect(runHookPostToolUse({}, failing)).resolves.toBeUndefined();
  });

  it("each take --min-edits for the threshold", async () => {
    const three = [...worked, edited("e3", "/w/c")];
    const third = editPayload("e3", "/w/c");
    // By the default the second edit was the one to speak at.
    expect(await runClaude("tool", three, {}, third)).toBe("");
    const beside = await runClaude("tool", three, { minEdits: 3 }, third);
    expect(addedContext(beside, "PostToolUse")).toContain("edited 3 files");
    for (const handler of ["prompt", "stop"] as const) {
      expect(await runClaude(handler, three, { minEdits: 3 }), handler).not.toBe("");
      expect(await runClaude(handler, three, { minEdits: 4 }), handler).toBe("");
    }
  });

  it("looks for the workspace only when something is owed, and observes only at a turn's end", async () => {
    const observe = vi.fn(async () => {});
    const codexSession = vi.fn(async () => ({ observedFileCount: 9 }));
    const claudeWorkspace = vi.fn(async () => ({ language: "ja" as const }));
    const spies = { observe, codexSession, claudeWorkspace };
    const one = worked.slice(0, 2);
    await runClaude("tool", one, {}, { ...editPayload("e1", "/w/a"), ...spies });
    await runClaude("prompt", one, {}, spies);
    await runClaude("stop", [...worked, claude.prompt("p2")], {}, spies);
    expect(claudeWorkspace).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(notice(await runClaude("stop", worked, {}, spies))).toBe(
      hookNoticeStrings("ja").unrecorded(
        { decisions: true, review: false },
        "next_message",
        "Claude",
      ),
    );
    expect(codexSession).not.toHaveBeenCalled();
  });

  it("a turn that only merged owes a review, and no record", async () => {
    const recorded = [...worked, claude.call("n1", "Bash", { command: "basou note x" })];
    const merge = [claude.prompt("p2"), claude.call("s1", "Bash", { command: "git merge topic" })];
    const line = (decisions: boolean, review: boolean, when: "next_message" | "given") =>
      hookNoticeStrings("en").unrecorded({ decisions, review }, when, "Claude");
    const review = { requireReview: true };
    expect(notice(await runClaude("stop", [...recorded, ...merge], review))).toBe(
      line(false, true, "next_message"),
    );
    // Also when a record is owed: that is from an earlier turn, which said so.
    expect(notice(await runClaude("stop", [...worked, ...merge], review))).toBe(
      line(false, true, "next_message"),
    );
    expect(await runClaude("stop", [...worked, ...merge])).toBe("");
    const pushed = [
      ...worked,
      claude.prompt("p2"),
      claude.call("s1", "Bash", { command: "git push" }),
    ];
    expect(notice(await runClaude("stop", pushed, review))).toBe(line(true, true, "next_message"));
    // A later turn that did neither says nothing.
    expect(await runClaude("stop", [...worked, ...merge, claude.prompt("p3")], review)).toBe("");
  });

  it("speaks only where basou can record, in a registered workspace's language", async () => {
    const root = join(hookSuiteDir, "ws");
    await promisify(execFile)("git", ["init", "-q", root], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull },
    });
    /** Whether each of the three hooks speaks in `cwd`, asked with the real check. */
    const speaks = async (cwd: unknown): Promise<boolean[]> => {
      const at = { lookForWorkspace: true };
      const { payload } = editPayload("e2", "/w/b");
      const said = [
        await runClaude("tool", worked, {}, { payload: { ...payload, cwd }, ...at }),
        await runClaude("prompt", worked, {}, { payload: { cwd }, ...at }),
        await runClaude("stop", worked, {}, { payload: { cwd }, ...at }),
      ];
      return said.map((out) => out !== "");
    };
    const [silent, spoken] = [
      [false, false, false],
      [true, true, true],
    ];
    // Outside git, and in a repository basou was not set up in.
    for (const cwd of [hookSuiteDir, root, join(hookSuiteDir, "gone"), "", undefined]) {
      expect(await speaks(cwd), String(cwd)).toEqual(silent);
    }
    // Nor where `.basou/` is no workspace, as in a home directory kept in git.
    const store = join(root, ".basou");
    await mkdir(store);
    await writeFile(join(store, "portfolio.yaml"), "workspaces: []\n");
    expect(await speaks(root)).toEqual(silent);
    await writeFile(join(store, "manifest.yaml"), "workspace: [");
    expect(await speaks(root)).toEqual(silent);
    await rm(store, { recursive: true });
    await writeManifest(await ensureBasouDirectory(root), {
      ...createManifest({
        workspaceName: "ws",
        now: new Date("2026-11-08T03:00:00.000Z"),
        workspaceId: "ws_01HXABCDEF1234567890ABCDEF",
      }),
      repos: [{ path: ".", language: "ja" }],
    });
    const portfolioConfigPath = join(hookSuiteDir, "portfolio.yaml");
    const line = async (cwd: unknown): Promise<string> =>
      notice(
        await runClaude(
          "stop",
          worked,
          {},
          { payload: { cwd }, portfolioConfigPath, lookForWorkspace: true },
        ),
      );
    const missing = { decisions: true, review: false };
    const [en, ja] = (["en", "ja"] as const).map((language) =>
      hookNoticeStrings(language).unrecorded(missing, "next_message", "Claude"),
    );
    expect(await speaks(root)).toEqual(spoken);
    // Reached through a link, it is one no command records in.
    const linked = join(hookSuiteDir, "linked");
    await promisify(execFile)("git", ["init", "-q", linked], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull },
    });
    await symlink(store, join(linked, ".basou"));
    expect(await speaks(linked)).toEqual(silent);
    // Not registered: basou does not read what a directory says of itself.
    expect(await line(root)).toBe(en);
    await writeFile(portfolioConfigPath, `workspaces:\n  - path: ${JSON.stringify(root)}\n`);
    expect(await line(root)).toBe(ja);
  });

  describe("standing protocols that changed", () => {
    let dir: string;
    let source: string;
    let target: string;
    let transcriptPath: string;

    async function sync(body: string): Promise<string> {
      await writeFile(source, body);
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      await doRunProtocolSync({ config: join(dir, "protocols.yaml"), target });
      log.mockRestore();
      const stamp = parseProtocolStamp(await readFile(target, "utf8"));
      if (stamp === null) throw new Error("fixture");
      return stamp.changedAt;
    }

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "basou-hook-claude-protocol-"));
      source = join(dir, "p.md");
      target = join(dir, "CLAUDE.md");
      transcriptPath = join(dir, "t.jsonl");
      await writeFile(
        join(dir, "protocols.yaml"),
        `protocols:\n  - source: ${source}\n    title: Standing\n`,
      );
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    /** The message hook over a transcript on disk, where a past delivery is looked for. */
    async function message(
      lines: string[],
      requireReview = true,
      overrides: Partial<HookStopContext> = {},
    ): Promise<string> {
      await writeFile(transcriptPath, `${lines.join("\n")}\n`);
      return runClaude(
        "prompt",
        lines,
        { requireReview },
        { payload: { transcript_path: transcriptPath }, protocolTargetPath: target, ...overrides },
      );
    }

    it("come with the next message, ahead of the reminders, once per state", async () => {
      const startedAt = await sync("The first text.\n");
      const session = [claude.prompt("p1", startedAt), ...shipped.slice(1)];
      expect(await message(session)).not.toContain("The first text.");
      await sync("The second text.\n");

      const text = addedContext(await message(session), "UserPromptSubmit");
      const order = ["The second text.", "basou:capture-reminded", "basou:review-reminded:s1"];
      expect(order.map((part) => text.indexOf(part))).toEqual(
        order.map((part) => text.indexOf(part)).sort((a, b) => a - b),
      );
      expect(text).toContain("The second text.");
      expect(text).toContain("basou:review-reminded:s1");
      const handed = [...session, claude.hookContext("UserPromptSubmit", text)];
      expect(await message(handed)).toBe("");
      await sync("The third text.\n");
      expect(addedContext(await message(handed), "UserPromptSubmit")).toContain("The third text.");
      // Beside a tool's result there is no place for them.
      const beside = await runClaude(
        "tool",
        session,
        {},
        {
          payload: { ...editPayload("e2", "/w/b").payload, transcript_path: transcriptPath },
          protocolTargetPath: target,
        },
      );
      expect(addedContext(beside, "PostToolUse")).not.toContain("standing protocols");
      // They reach every session, also one where there is nowhere to record.
      const elsewhere = addedContext(
        await message(session, true, { claudeWorkspace: async () => null }),
        "UserPromptSubmit",
      );
      expect(elsewhere).toContain("The third text.");
      expect(elsewhere).not.toMatch(/basou:(capture|review)-reminded/);
    });

    it("leave out just what is over the limit, to the character", async () => {
      const startedAt = await sync("Short.\n");
      const session = [claude.prompt("p1", startedAt), ...shipped.slice(1)];
      const withFill = async (count: number): Promise<string> => {
        await sync(`${"x".repeat(count)}\n`);
        return addedContext(await message(session), "UserPromptSubmit");
      };
      const text = await withFill(10);
      const captureAt = text.indexOf("\n\nThis session ran 1 command");
      const reviewAt = text.indexOf("\n\nThis session shipped code");
      expect(captureAt).toBeGreaterThan(0);
      expect(reviewAt - captureAt).toBeGreaterThan(text.length - reviewAt);

      // Room for the capture reminder and not one character more; then one too
      // few, which still leaves room for the shorter one after it.
      const room = 10 + 10_000 - reviewAt;
      const full = await withFill(room);
      expect(full).toHaveLength(10_000);
      expect(full).toContain("basou:capture-reminded");
      expect(full).not.toContain("basou:review-reminded");
      const less = await withFill(room + 1);
      expect(less.length).toBeLessThanOrEqual(10_000);
      expect(less).not.toContain("basou:capture-reminded");
      expect(less).toContain("basou:review-reminded:s1");
    });

    it("leave what does not fit for the message after, and say so when they are cut", async () => {
      const startedAt = await sync("Short.\n");
      const session = [claude.prompt("p1", startedAt), ...shipped.slice(1)];

      // Room for the capture reminder beside it, and not for the review's.
      await sync(`${"x".repeat(7_300)}\n`);
      const first = addedContext(await message(session), "UserPromptSubmit");
      expect(first.length).toBeLessThanOrEqual(10_000);
      expect(first).toContain("basou:capture-reminded");
      expect(first).not.toContain("basou:review-reminded");
      const after = [...session, claude.hookContext("UserPromptSubmit", first)];
      const second = addedContext(await message(after), "UserPromptSubmit");
      expect(second).toContain("basou:review-reminded:s1");
      expect(second).not.toContain("basou:capture-reminded");

      // Over the limit by itself: Claude Code saves it to a file and passes on
      // its first 2,000 characters, which have to say so and hold the token.
      await sync(`${"y".repeat(10_000)}\n`);
      const long = addedContext(await message(after), "UserPromptSubmit");
      expect(long.startsWith("This note is longer than Claude Code passes on from a hook.")).toBe(
        true,
      );
      expect(long).not.toContain("basou:review-reminded");
      const passedOn = claude.hookContext("UserPromptSubmit", long.slice(0, 2_000));
      const rest = addedContext(await message([...after, passedOn]), "UserPromptSubmit");
      expect(rest).toContain("basou:review-reminded:s1");
      expect(rest).not.toContain("yyy");
    });
  });
});

// --- Codex: the Stop hook ----------------------------------------------------

/** Lines of a Codex rollout, in the shapes the import reads (content made up). */
const rollout = {
  meta: (timestamp = "2026-12-01T10:00:00.000Z"): string =>
    JSON.stringify({
      type: "session_meta",
      timestamp,
      payload: { id: "019df266-a7bf-77f3-bee4-4d7d27c9b847", cwd: "/w/proj" },
    }),
  exec: (callId: string, cmd: string): string =>
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-01T10:00:05.000Z",
      payload: {
        type: "function_call",
        name: "exec_command",
        arguments: JSON.stringify({ cmd }),
        call_id: callId,
      },
    }),
  /** That an `exec` finished. */
  output: (callId: string): string =>
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-01T10:00:06.000Z",
      payload: { type: "function_call_output", call_id: callId, output: "" },
    }),
  patched: (...paths: string[]): string =>
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-01T10:00:03.000Z",
      payload: {
        type: "item_completed",
        item: {
          type: "FileChange",
          id: "fc-1",
          status: "completed",
          changes: Object.fromEntries(
            paths.map((p) => [p, { type: "update", unified_diff: "", move_path: null }]),
          ),
        },
      },
    }),
  /** Where a turn starts. */
  turn: (): string =>
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-01T10:00:09.000Z",
      payload: { type: "task_started" },
    }),
  /** What Codex records when a hook adds context: the text, as a developer message. */
  hookContext: (text: string): string =>
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-01T10:00:09.000Z",
      payload: { type: "message", role: "developer", content: [{ type: "input_text", text }] },
    }),
  /** What Codex records when a Stop hook blocks: the reason, as a user message. */
  hookPrompt: (reason: string): string =>
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-01T10:00:09.000Z",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: `<hook_prompt hook_run_id="stop:0">${reason}</hook_prompt>` },
        ],
      },
    }),
};

function blockReason(out: string): string {
  expect(out.length).toBeGreaterThan(0);
  const parsed = JSON.parse(out) as { decision: string; reason: string };
  expect(parsed.decision).toBe("block");
  return parsed.reason;
}

describe("doRunHookStop — a Codex session", () => {
  /** Drive the hook with a Codex rollout; `session` stands in for the workspace check. */
  async function runCodex(
    lines: string[],
    opts: { requireReview?: boolean; minEdits?: number } = {},
    extra: {
      session?: { observedFileCount: number } | null;
      payload?: Record<string, unknown>;
      codexProtocolTargetPath?: string;
      protocolTargetPath?: string;
      observe?: HookStopContext["observe"];
      codexSession?: HookStopContext["codexSession"];
    } = {},
  ): Promise<string> {
    let out = "";
    await doRunHookStop(
      { block: true, ...opts },
      {
        readStdin: async () =>
          JSON.stringify(
            extra.payload ?? {
              session_id: "019df266-a7bf-77f3-bee4-4d7d27c9b847",
              cwd: "/w/proj",
              transcript_path: join(hookSuiteDir, "absent-rollout.jsonl"),
              stop_hook_active: false,
            },
          ),
        readTranscript: async () => lines.join("\n"),
        write: (text) => {
          out += text;
        },
        protocolTargetPath: extra.protocolTargetPath ?? absentProtocolTarget,
        codexProtocolTargetPath:
          extra.codexProtocolTargetPath ?? join(hookSuiteDir, "absent-AGENTS.md"),
        observe: extra.observe ?? (async () => {}),
        codexSession:
          extra.codexSession ??
          (async () => (extra.session === undefined ? { observedFileCount: 0 } : extra.session)),
      },
    );
    return out;
  }

  it("reminds a session in a registered workspace with a block that says it comes from basou", async () => {
    const reason = blockReason(
      await runCodex([rollout.meta(), rollout.patched("/w/proj/a.ts", "/w/proj/b.ts")]),
    );
    expect(reason.startsWith(CODEX_STOP_LEAD)).toBe(true);
    expect(reason).toContain("not from the user");
    expect(reason).toContain("edited 2 files but recorded no decisions or next step");
  });

  it("stays silent for a workspace the operator has not registered", async () => {
    const out = await runCodex(
      [rollout.meta(), rollout.patched("/w/proj/a.ts", "/w/proj/b.ts")],
      {},
      {
        session: null,
      },
    );
    expect(out).toBe("");
  });

  it("passes a desktop app's own session (transcript_path null) without judging or observing it", async () => {
    const observe = vi.fn(async () => {});
    const codexSession = vi.fn(async () => ({ observedFileCount: 9 }));
    const out = await runCodex(
      [rollout.meta(), rollout.patched("/w/a", "/w/b")],
      {},
      {
        payload: {
          session_id: "s",
          cwd: "/w/proj",
          transcript_path: null,
          stop_hook_active: false,
        },
        observe,
        codexSession,
      },
    );
    expect(out).toBe("");
    expect(observe).not.toHaveBeenCalled();
    expect(codexSession).not.toHaveBeenCalled();
  });

  it("observes a Codex session's changes even on the continuation turn, as for Claude Code", async () => {
    const observe = vi.fn(async () => {});
    const out = await runCodex(
      [rollout.meta(), rollout.patched("/w/a", "/w/b")],
      {},
      {
        payload: {
          session_id: "s",
          cwd: "/w/proj",
          transcript_path: join(hookSuiteDir, "x.jsonl"),
          stop_hook_active: true,
        },
        observe,
      },
    );
    expect(out).toBe("");
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("counts the files observed through git toward the capture reminder, and not toward the review one", async () => {
    const lines = [
      rollout.meta(),
      rollout.exec("c1", "sed -i s/a/b/ x.ts"),
      rollout.exec("call_push", "git push"),
    ];
    const reason = blockReason(
      await runCodex(lines, { requireReview: true }, { session: { observedFileCount: 3 } }),
    );
    expect(reason).toContain("git shows 3 files changed in the workspace's repositories");
    expect(reason).not.toContain("edited");
    expect(reason).not.toContain("basou:review-reminded");
  });

  it("reminds about a review once per ship: the hook's own prompt in the rollout silences it", async () => {
    const lines = [
      rollout.meta(),
      rollout.patched("/w/proj/a.ts", "/w/proj/b.ts"),
      rollout.exec("call_push", "git push"),
    ];
    const first = blockReason(await runCodex(lines, { requireReview: true }));
    expect(first).toContain("basou:review-reminded:call_push");

    const later = [
      ...lines,
      rollout.hookPrompt(first),
      rollout.exec("c2", "basou note <<'EOF'\nnext\nEOF"),
    ];
    expect(await runCodex(later, { requireReview: true })).toBe("");
  });

  it("does not ask the workspace check about a Claude Code transcript", async () => {
    const codexSession = vi.fn(async () => null);
    let out = "";
    await doRunHookStop(
      {},
      {
        readStdin: async () =>
          JSON.stringify({ transcript_path: "/x/t.jsonl", stop_hook_active: false }),
        readTranscript: async () => editLine(3),
        write: (text) => {
          out += text;
        },
        protocolTargetPath: absentProtocolTarget,
        observe: async () => {},
        codexSession,
      },
    );
    expect(nudgeContext(out)).toContain("edited 3 files");
    expect(codexSession).not.toHaveBeenCalled();
  });

  describe("the protocol-update gate, from Codex's own file", () => {
    let pdir: string;
    let pconfig: string;
    let psource: string;
    let codexTarget: string;
    let claudeTarget: string;
    let rolloutPath: string;

    async function sync(tool: "claude" | "codex"): Promise<void> {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      await doRunProtocolSync({
        config: pconfig,
        tool,
        target: tool === "codex" ? codexTarget : claudeTarget,
      });
      log.mockRestore();
    }

    async function startedAtCodexSync(): Promise<string> {
      await sync("codex");
      const stamp = parseProtocolStamp(await readFile(codexTarget, "utf8"));
      if (stamp === null) throw new Error("expected the synced block to carry a stamp");
      return stamp.changedAt;
    }

    async function gate(lines: string[]): Promise<string> {
      await writeFile(rolloutPath, `${lines.join("\n")}\n`);
      return runCodex(
        lines,
        {},
        {
          payload: {
            session_id: "s",
            cwd: "/w/proj",
            transcript_path: rolloutPath,
            stop_hook_active: false,
          },
          codexProtocolTargetPath: codexTarget,
          protocolTargetPath: claudeTarget,
        },
      );
    }

    beforeEach(async () => {
      pdir = await mkdtemp(join(tmpdir(), "basou-hook-codex-protocol-"));
      psource = join(pdir, "capture.md");
      pconfig = join(pdir, "protocols.yaml");
      codexTarget = join(pdir, "AGENTS.md");
      claudeTarget = join(pdir, "CLAUDE.md");
      rolloutPath = join(pdir, "rollout.jsonl");
      await writeFile(psource, "Capture decisions at the end of a session.\n");
      await writeFile(
        pconfig,
        `protocols:\n  - source: ${psource}\n    title: Session-end capture\n`,
      );
    });
    afterEach(async () => {
      await rm(pdir, { recursive: true, force: true });
    });

    it("hands the session the protocols synced into Codex's file after it started, once", async () => {
      const startedAt = await startedAtCodexSync();
      await writeFile(psource, "Capture decisions AND the next step.\n");
      await sync("codex");

      const lines = [rollout.meta(startedAt)];
      const reason = blockReason(await gate(lines));
      expect(reason.startsWith(CODEX_STOP_LEAD)).toBe(true);
      expect(reason).toContain("Capture decisions AND the next step.");
      expect(reason).toContain("COMPLETE current set");

      // Codex records the block's reason in the rollout, so it is not handed again.
      expect(await gate([...lines, rollout.hookPrompt(reason)])).toBe("");
    });

    it("does not hand a Codex session what was synced into Claude Code's file", async () => {
      const startedAt = await startedAtCodexSync();
      await writeFile(psource, "Capture decisions AND the next step.\n");
      await sync("claude");
      expect(await gate([rollout.meta(startedAt)])).toBe("");
    });
  });
});

/** The notice a Codex turn ends with. Nothing else may be in the output: any other key could hold the turn. */
function notice(out: string): string {
  expect(out.length).toBeGreaterThan(0);
  const parsed = JSON.parse(out) as { systemMessage: string };
  expect(Object.keys(parsed)).toEqual(["systemMessage"]);
  return parsed.systemMessage;
}

/** The context handed over with the user's next message. */
function promptContext(out: string): string {
  expect(out.length).toBeGreaterThan(0);
  const parsed = JSON.parse(out) as {
    hookSpecificOutput: { hookEventName: string; additionalContext: string };
  };
  expect(Object.keys(parsed)).toEqual(["hookSpecificOutput"]);
  expect(Object.keys(parsed.hookSpecificOutput)).toEqual(["hookEventName", "additionalContext"]);
  expect(parsed.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
  return parsed.hookSpecificOutput.additionalContext;
}

describe("a Codex session: the notice when a turn ends, and the reminder with the next message", () => {
  type HooksJson = { hooks: Record<string, { hooks: Record<string, unknown>[] }[]> };
  /** A Codex home where both hooks are registered and Codex trusts the second. */
  let hooksDir: string;
  let registeredHooks: string;
  let codexConfigPath: string;

  beforeEach(async () => {
    hooksDir = await mkdtemp(join(tmpdir(), "basou-hook-codex-home-"));
    registeredHooks = join(hooksDir, "hooks.json");
    codexConfigPath = join(hooksDir, "config.toml");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await doRunCodexHookInstall(
      { hooks: registeredHooks, codexConfig: codexConfigPath, codexFace: "/absent", stop: true },
      { resolveCliEntry: () => "/abs/basou/packages/cli/dist/index.js" },
    );
    log.mockRestore();
    const file = JSON.parse(await readFile(registeredHooks, "utf8")) as HooksJson;
    const fields = commandHandlerFields(file.hooks.UserPromptSubmit?.[0]?.hooks[0] ?? {});
    if (fields === null) throw new Error("fixture");
    const eventKey = "user_prompt_submit";
    const hash = computeCodexHookIdentityHash({ eventKey, matcher: undefined, handler: fields });
    await writeFile(
      codexConfigPath,
      `[hooks.state."${codexHookStateKey(registeredHooks, eventKey, 0, 0)}"]\ntrusted_hash = "${hash}"\n`,
    );
  });
  afterEach(async () => {
    await rm(hooksDir, { recursive: true, force: true });
  });

  /** Drive one hook with a Codex rollout; `session` stands in for the workspace check. */
  async function runCodex(
    hook: "stop" | "prompt",
    lines: string[],
    opts: { block?: boolean; requireReview?: boolean; minEdits?: number } = {},
    extra: {
      session?: { observedFileCount: number; language?: "en" | "ja" } | null;
      codexHooksPath?: string;
      payload?: Record<string, unknown>;
      codexProtocolTargetPath?: string;
      protocolTargetPath?: string;
      observe?: HookStopContext["observe"];
      codexSession?: HookStopContext["codexSession"];
    } = {},
  ): Promise<string> {
    let out = "";
    const ctx: HookStopContext = {
      readStdin: async () =>
        JSON.stringify(
          extra.payload ?? {
            session_id: "019df266-a7bf-77f3-bee4-4d7d27c9b847",
            cwd: "/w/proj",
            transcript_path: join(hookSuiteDir, "absent-rollout.jsonl"),
            stop_hook_active: false,
          },
        ),
      readTranscript: async () => lines.join("\n"),
      write: (text) => {
        out += text;
      },
      protocolTargetPath: extra.protocolTargetPath ?? absentProtocolTarget,
      codexProtocolTargetPath:
        extra.codexProtocolTargetPath ?? join(hookSuiteDir, "absent-AGENTS.md"),
      observe: extra.observe ?? (async () => {}),
      codexSession:
        extra.codexSession ??
        (async () => (extra.session === undefined ? { observedFileCount: 0 } : extra.session)),
      codexHooksPath: extra.codexHooksPath ?? registeredHooks,
      codexConfigPath,
    };
    if (hook === "stop") await doRunHookStop(opts.block ? opts : { ...opts, notice: true }, ctx);
    else await doRunHookUserPromptSubmit(opts, ctx);
    return out;
  }

  const edited = [rollout.meta(), rollout.turn(), rollout.patched("/w/proj/a.ts", "/w/proj/b.ts")];
  const worked = [...edited, rollout.exec("c1", "ls")];
  const shipped = [...edited, rollout.exec("call_push", "git push")];

  it("never holds the turn: a review owed and a capture owed give one notice", async () => {
    expect(notice(await runCodex("stop", shipped, { requireReview: true }))).toBe(
      "basou: this session has recorded no decisions or next step, and no review of what it shipped. Codex is reminded with your next message; if you are finishing here, ask it to record that now.",
    );
    // Without the review gate, the notice does not name the review.
    expect(notice(await runCodex("stop", shipped))).toBe(
      "basou: this session has recorded no decisions or next step. Codex is reminded with your next message; if you are finishing here, ask it to record that now.",
    );
    const recorded = [...shipped, rollout.exec("c2", "basou note <<'EOF'\nnext\nEOF")];
    expect(notice(await runCodex("stop", recorded, { requireReview: true }))).toBe(
      "basou: this session has recorded no review of what it shipped. Codex is reminded with your next message; if you are finishing here, ask it to record that now.",
    );
  });

  it("with --block, holds the turn with the text it always had, on every turn that owes it", async () => {
    const held = async (lines: string[]): Promise<string> =>
      blockReason(await runCodex("stop", lines, { block: true, requireReview: true }));
    const reason = await held(shipped);
    expect(reason.startsWith(CODEX_STOP_LEAD)).toBe(true);
    expect(reason).toContain("capture them now");
    expect(reason).toContain("If nothing is worth capturing, just stop");
    expect(reason).toContain("a review genuinely was not warranted, just stop");
    expect(reason).not.toContain("basou:capture-reminded");

    // Neither its own reminder nor one handed over with a message ends the capture reminder.
    const handed = promptContext(await runCodex("prompt", shipped));
    const later = [...shipped, rollout.hookPrompt(reason), rollout.hookContext(handed)];
    expect(await held([...later, rollout.turn()])).toContain("recorded no decisions or next step");
  });

  it("shows the notice in the workspace's language, and hands the agent English", async () => {
    const session = { observedFileCount: 0, language: "ja" as const };
    const text = notice(await runCodex("stop", shipped, { requireReview: true }, { session }));
    expect(text).toBe(
      hookNoticeStrings("ja").unrecorded({ decisions: true, review: true }, "next_message"),
    );
    expect(text).not.toContain("this session has recorded");
    const handed = promptContext(await runCodex("prompt", shipped, {}, { session }));
    expect(handed).toBe(promptContext(await runCodex("prompt", shipped)));
  });

  it("without --notice or --block, answers as basou 1.9 did, which reaches no Codex session", async () => {
    let out = "";
    await doRunHookStop(
      { requireReview: true },
      {
        readStdin: async () => JSON.stringify({ transcript_path: "/x/r.jsonl" }),
        readTranscript: async () => shipped.join("\n"),
        write: (text) => (out += text),
        codexProtocolTargetPath: join(hookSuiteDir, "absent-AGENTS.md"),
        observe: async () => {},
        codexSession: async () => ({ observedFileCount: 0, language: "ja" }),
      },
    );
    const held = await runCodex("stop", shipped, { block: true, requireReview: true });
    expect(nudgeContext(out)).toBe(blockReason(held));
  });

  it("promises the reminder only while Codex runs the UserPromptSubmit hook", async () => {
    const promised = "Codex is reminded with your next message";
    const notPromised =
      "basou's UserPromptSubmit hook is not registered, trusted and turned on in Codex, so Codex may not be reminded: ask it to record that now, and see 'basou hook status codex'.";
    const said = async (codexHooksPath?: string): Promise<string> =>
      notice(await runCodex("stop", worked, {}, codexHooksPath ? { codexHooksPath } : {}));
    expect(await said()).toContain(promised);

    // The Stop hook alone, as when only one of the two was kept.
    const alone = join(hooksDir, "alone.json");
    const { Stop } = (JSON.parse(await readFile(registeredHooks, "utf8")) as HooksJson).hooks;
    await writeFile(alone, JSON.stringify({ hooks: { Stop } }));
    expect(await said(alone)).toContain(notPromised);

    const trusted = await readFile(codexConfigPath, "utf8");
    await writeFile(codexConfigPath, `${trusted}enabled = false\n`);
    expect(await said()).toContain(notPromised);
    await writeFile(codexConfigPath, "");
    expect(await said()).toContain(notPromised);

    // What cannot be read is not reported as missing.
    await rm(codexConfigPath);
    await mkdir(codexConfigPath);
    expect(await said()).toContain(promised);
    const broken = join(hooksDir, "broken.json");
    await writeFile(broken, "{ not json");
    expect(await said(broken)).toContain(promised);
  });

  it("hands the reminder over with the next message, putting the user's message first", async () => {
    const text = promptContext(await runCodex("prompt", worked));
    expect(text.startsWith(CODEX_REMINDER_LEAD)).toBe(true);
    expect(text).toContain("not by the user");
    expect(text).toContain("put the complete answer to it in your final reply");
    expect(text).toContain("edited 2 files but recorded no decisions or next step");
    expect(text).toContain("capture them before your final reply");
    // The Stop texts that would end the turn before it answers the user.
    expect(text).not.toContain("just stop");
    expect(text).not.toContain("capture them now");
  });

  it("hands it over once, and keeps telling the user while turns add work and nothing is recorded", async () => {
    const given = hookNoticeStrings("en").unrecorded({ decisions: true, review: false }, "given");
    const text = promptContext(await runCodex("prompt", worked));
    // The agent was reminded and only answered: there is nothing new to say.
    const told = [...worked, rollout.turn(), rollout.hookContext(text), rollout.exec("c2", "pwd")];
    expect(await runCodex("stop", told)).toBe("");
    expect(await runCodex("prompt", told)).toBe("");

    // A turn that adds work the reminder does not come again for.
    const typo = [...told, rollout.turn(), rollout.patched("/w/proj/a.ts")];
    expect(notice(await runCodex("stop", typo))).toBe(given);
    expect(await runCodex("prompt", typo)).toBe("");
    // It says the same whether or not Codex still runs the hook that reminded.
    expect(notice(await runCodex("stop", typo, {}, { codexHooksPath: "/absent" }))).toBe(given);
    const thanks = [...typo, rollout.turn()];
    expect(await runCodex("stop", thanks)).toBe("");

    // Enough of it, and the agent is reminded again.
    const more = [...thanks, rollout.patched("/w/proj/c.ts")];
    expect(notice(await runCodex("stop", more))).toContain("Codex is reminded with your next");
    expect(promptContext(await runCodex("prompt", more))).toContain("edited 3 files");

    // Once something is recorded, neither says anything.
    const recorded = [...typo, rollout.exec("c3", "basou note <<'EOF'\nnext\nEOF")];
    expect(await runCodex("stop", recorded)).toBe("");
  });

  it("says so when Codex was asked while it worked in the turn that ends", async () => {
    const asked = rollout.hookContext("[basou:reminder] Record it. (basou:capture-asked)");
    const was = (lines: string[], options = {}, ctx = {}) => runCodex("stop", lines, options, ctx);
    const strings = hookNoticeStrings("en");
    const missing = { decisions: true, review: false };
    expect(notice(await was([...worked, asked]))).toBe(strings.askedInTurn);
    const session = { observedFileCount: 0, language: "ja" as const };
    expect(notice(await was([...worked, asked], {}, { session }))).toBe(
      hookNoticeStrings("ja").askedInTurn,
    );
    // It is asked with the next message, as the line says, and not again after that.
    expect(promptContext(await runCodex("prompt", [...worked, asked]))).toContain("edited 2 files");
    // Asked in an earlier turn; of a review it was not asked; or nothing will ask again.
    const later = [...worked, asked, rollout.turn(), rollout.patched("/w/proj/c.ts")];
    expect(notice(await was(later))).toBe(strings.unrecorded(missing, "next_message"));
    expect(notice(await was([...shipped, asked], { requireReview: true }))).toBe(
      strings.unrecorded({ decisions: true, review: true }, "next_message"),
    );
    expect(notice(await was([...worked, asked], {}, { codexHooksPath: "/absent" }))).toBe(
      strings.unrecorded(missing, "not_running"),
    );
  });

  it("names only what is still owed when the capture reminder was given and a review is owed", async () => {
    const text = promptContext(await runCodex("prompt", worked));
    const lines = [...worked, rollout.turn(), rollout.hookContext(text)];
    lines.push(rollout.exec("call_push", "git push"));
    expect(notice(await runCodex("stop", lines, { requireReview: true }))).toBe(
      hookNoticeStrings("en").unrecorded({ decisions: false, review: true }, "next_message"),
    );
  });

  it("shows no notice after a turn that added nothing, but still owes the reminder", async () => {
    for (const quiet of [[], [rollout.exec("c2", "git status")]]) {
      const lines = [...worked, rollout.turn(), ...quiet];
      expect(await runCodex("stop", lines)).toBe("");
      expect(promptContext(await runCodex("prompt", lines))).toContain("edited 2 files");
    }
  });

  it("stays silent at both ends when nothing is owed", async () => {
    const recorded = [...worked, rollout.exec("c2", "basou note <<'EOF'\nnext\nEOF")];
    for (const lines of [[rollout.meta()], [rollout.meta(), rollout.exec("c1", "ls")], recorded]) {
      expect(await runCodex("stop", lines)).toBe("");
      expect(await runCodex("prompt", lines)).toBe("");
    }
  });

  it("stays silent for a workspace the operator has not registered", async () => {
    expect(await runCodex("stop", worked, {}, { session: null })).toBe("");
    expect(await runCodex("prompt", worked, {}, { session: null })).toBe("");
  });

  it("passes a desktop app's own session (transcript_path null) without judging or observing it", async () => {
    const observe = vi.fn(async () => {});
    const codexSession = vi.fn(async () => ({ observedFileCount: 9 }));
    const payload = {
      session_id: "s",
      cwd: "/w/proj",
      transcript_path: null,
      stop_hook_active: false,
    };
    for (const hook of ["stop", "prompt"] as const) {
      expect(await runCodex(hook, worked, {}, { payload, observe, codexSession })).toBe("");
    }
    expect(observe).not.toHaveBeenCalled();
    expect(codexSession).not.toHaveBeenCalled();
  });

  it("observes at every turn end, the continuation turn included, and on a prompt asks for what the last tool call may have changed", async () => {
    const observe = vi.fn(async () => {});
    const payload = {
      session_id: "s",
      cwd: "/w/proj",
      transcript_path: join(hookSuiteDir, "x.jsonl"),
      stop_hook_active: true,
    };
    expect(await runCodex("stop", worked, {}, { payload, observe })).toBe("");
    expect(observe).toHaveBeenCalledTimes(1);
    promptContext(await runCodex("prompt", worked, {}, { payload, observe }));
    expect(observe).toHaveBeenCalledTimes(1);

    const codexSession = vi.fn(async () => ({ observedFileCount: 0 }));
    const lines = [rollout.meta(), rollout.exec("c9", "make"), rollout.output("c9")];
    await runCodex("prompt", lines, {}, { codexSession });
    await runCodex("stop", lines, {}, { codexSession });
    const finished = (JSON.parse(lines.at(-1) ?? "") as { timestamp: string }).timestamp;
    expect(codexSession.mock.calls.map((call: unknown[]) => call[2])).toEqual([
      finished,
      undefined,
    ]);
  });

  it("counts the files observed through git toward the capture reminder, and not toward the review one", async () => {
    const lines = [
      rollout.meta(),
      rollout.exec("c1", "sed -i s/a/b/ x.ts"),
      rollout.exec("call_push", "git push"),
    ];
    const text = promptContext(
      await runCodex(
        "prompt",
        lines,
        { requireReview: true },
        { session: { observedFileCount: 3 } },
      ),
    );
    expect(text).toContain("git shows 3 files changed in the workspace's repositories");
    expect(text).toContain("(basou:capture-reminded)");
    expect(text).not.toContain("edited");
    expect(text).not.toContain("basou:review-reminded");
  });

  it("reminds about a review once per ship, and never tells the agent to stop or to review on the spot", async () => {
    const first = promptContext(await runCodex("prompt", shipped, { requireReview: true }));
    expect(first).toContain("basou:review-reminded:call_push");
    expect(first).toContain("say so in one line at the end of your reply");
    expect(first).not.toContain("just stop");

    const later = [
      ...shipped,
      rollout.turn(),
      rollout.hookContext(first),
      rollout.exec("c2", "ls"),
    ];
    expect(await runCodex("stop", later, { requireReview: true })).toBe("");
    expect(await runCodex("prompt", later, { requireReview: true })).toBe("");
  });

  it("does not repeat a review reminder an older basou gave by blocking", async () => {
    const old = "recorded no review (basou:review-reminded:call_push).";
    const lines = [
      ...shipped,
      rollout.hookPrompt(old),
      rollout.exec("c2", "basou note <<'EOF'\nnext\nEOF"),
    ];
    expect(await runCodex("prompt", lines, { requireReview: true })).toBe("");
  });

  it("the UserPromptSubmit hook is silent on a payload or a rollout it cannot read", async () => {
    for (const raw of ["", "not json", "null", "[]", "{}"]) {
      let out = "";
      await doRunHookUserPromptSubmit(
        {},
        { readStdin: async () => raw, write: (text) => (out += text) },
      );
      expect(out).toBe("");
    }
    let out = "";
    await doRunHookUserPromptSubmit(
      {},
      {
        readStdin: async () =>
          JSON.stringify({ cwd: "/w", transcript_path: join(hookSuiteDir, "gone.jsonl") }),
        write: (text) => (out += text),
      },
    );
    expect(out).toBe("");
  });

  it("does not ask the workspace check about a Claude Code transcript", async () => {
    const codexSession = vi.fn(async () => null);
    let out = "";
    await doRunHookStop(
      {},
      {
        readStdin: async () =>
          JSON.stringify({ transcript_path: "/x/t.jsonl", stop_hook_active: false }),
        readTranscript: async () => editLine(3),
        write: (text) => {
          out += text;
        },
        protocolTargetPath: absentProtocolTarget,
        observe: async () => {},
        codexSession,
      },
    );
    expect(nudgeContext(out)).toContain("edited 3 files");
    expect(codexSession).not.toHaveBeenCalled();
  });

  describe("the protocol-update gate, from Codex's own file", () => {
    let pdir: string;
    let pconfig: string;
    let psource: string;
    let codexTarget: string;
    let claudeTarget: string;
    let rolloutPath: string;

    async function sync(tool: "claude" | "codex"): Promise<void> {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      await doRunProtocolSync({
        config: pconfig,
        tool,
        target: tool === "codex" ? codexTarget : claudeTarget,
      });
      log.mockRestore();
    }

    async function startedAtCodexSync(): Promise<string> {
      await sync("codex");
      const stamp = parseProtocolStamp(await readFile(codexTarget, "utf8"));
      if (stamp === null) throw new Error("expected the synced block to carry a stamp");
      return stamp.changedAt;
    }

    async function gate(lines: string[], hook: "stop" | "prompt" = "prompt"): Promise<string> {
      await writeFile(rolloutPath, `${lines.join("\n")}\n`);
      return runCodex(
        hook,
        lines,
        {},
        {
          payload: {
            session_id: "s",
            cwd: "/w/proj",
            transcript_path: rolloutPath,
            stop_hook_active: false,
          },
          codexProtocolTargetPath: codexTarget,
          protocolTargetPath: claudeTarget,
        },
      );
    }

    beforeEach(async () => {
      pdir = await mkdtemp(join(tmpdir(), "basou-hook-codex-protocol-"));
      psource = join(pdir, "capture.md");
      pconfig = join(pdir, "protocols.yaml");
      codexTarget = join(pdir, "AGENTS.md");
      claudeTarget = join(pdir, "CLAUDE.md");
      rolloutPath = join(pdir, "rollout.jsonl");
      await writeFile(psource, "Capture decisions at the end of a session.\n");
      await writeFile(
        pconfig,
        `protocols:\n  - source: ${psource}\n    title: Session-end capture\n`,
      );
    });
    afterEach(async () => {
      await rm(pdir, { recursive: true, force: true });
    });

    it("hands the session the protocols synced into Codex's file after it started, once", async () => {
      const startedAt = await startedAtCodexSync();
      await writeFile(psource, "Capture decisions AND the next step.\n");
      await sync("codex");

      const lines = [rollout.meta(startedAt)];
      const text = promptContext(await gate(lines));
      expect(text.startsWith(CODEX_REMINDER_LEAD)).toBe(true);
      expect(text).toContain("Capture decisions AND the next step.");
      expect(text).toContain("COMPLETE current set");
      // The turn's end says nothing about it: it is for the agent, not the user.
      expect(await gate(lines, "stop")).toBe("");

      // Codex records the added context in the rollout, so it is not handed again.
      expect(await gate([...lines, rollout.hookContext(text)])).toBe("");
    });

    it("does not hand a Codex session what was synced into Claude Code's file", async () => {
      const startedAt = await startedAtCodexSync();
      await writeFile(psource, "Capture decisions AND the next step.\n");
      await sync("claude");
      expect(await gate([rollout.meta(startedAt)])).toBe("");
    });
  });
});

describe("hook install / uninstall / status codex --stop", () => {
  let dir: string;
  let hooksPath: string;
  let configPath: string;
  let facePath: string;
  let logs: string[];
  let logSpy: ReturnType<typeof vi.spyOn>;
  const cliEntry = "/abs/basou/packages/cli/dist/index.js";
  const ctx: HookInstallContext = { resolveCliEntry: () => cliEntry };
  const stopCmd = `node '${cliEntry}' hook stop --notice 2>/dev/null || true`;
  /** What basou 1.8 and 1.9 registered: the form that holds the turn. */
  const holdingCmd = `node '${cliEntry}' hook stop --block 2>/dev/null || true`;
  const promptCmd = `node '${cliEntry}' hook user-prompt-submit 2>/dev/null || true`;
  const startCmd = `node '${cliEntry}' hook session-start 2>/dev/null || true`;

  type HooksFile = {
    hooks: Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>>;
  };
  const paths = () => ({ hooks: hooksPath, codexConfig: configPath, codexFace: facePath });
  const readHooks = async (): Promise<HooksFile> => JSON.parse(await readFile(hooksPath, "utf8"));
  const out = () => logs.join("\n");

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "basou-hook-codex-stop-"));
    hooksPath = join(dir, "hooks.json");
    configPath = join(dir, "config.toml");
    facePath = join(dir, "AGENTS.md");
    logs = [];
    logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg));
    });
  });
  afterEach(async () => {
    logSpy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  });

  it("without --stop registers no Stop hook, as before", async () => {
    await doRunCodexHookInstall(paths(), ctx);
    const file = await readHooks();
    expect(file.hooks.Stop).toBeUndefined();
    expect(file.hooks.UserPromptSubmit).toBeUndefined();
    expect(file.hooks.SessionStart?.[0]?.hooks[0]?.command).toBe(startCmd);
    expect(out()).not.toContain("Stop hook");
  });

  it("--stop registers the Stop hook and the UserPromptSubmit hook beside SessionStart and reports each one's trust", async () => {
    await doRunCodexHookInstall({ ...paths(), stop: true }, ctx);
    const file = await readHooks();
    expect(file.hooks.SessionStart?.[0]?.hooks[0]?.command).toBe(startCmd);
    expect(file.hooks.Stop).toEqual([
      { hooks: [{ type: "command", command: stopCmd, timeout: STOP_HOOK_TIMEOUT_SECONDS }] },
    ]);
    // The cap on the text is lifted: a protocol update cut in the middle is useless.
    expect(file.hooks.UserPromptSubmit).toEqual([
      {
        hooks: [
          {
            type: "command",
            command: promptCmd,
            timeout: STOP_HOOK_TIMEOUT_SECONDS,
            additionalContextLimit: 0,
          },
        ],
      },
    ]);
    expect(out()).toContain("Installed the basou Codex SessionStart hook");
    expect(out()).toContain("Installed the basou Codex Stop hook (capture)");
    expect(out()).toContain("Installed the basou Codex UserPromptSubmit hook (capture)");
    expect(out()).toContain("Codex trust: not yet trusted");
    expect(out()).toContain("Codex trust (Stop hook): not yet trusted");
    expect(out()).toContain("Codex trust (UserPromptSubmit hook): not yet trusted");
  });

  it("passes --require-review and --min-edits to the Stop hook, and updates it in place", async () => {
    await doRunCodexHookInstall({ ...paths(), stop: true }, ctx);
    logs.length = 0;
    await doRunCodexHookInstall({ ...paths(), stop: true, requireReview: true, minEdits: 5 }, ctx);
    const file = await readHooks();
    expect(file.hooks.Stop).toHaveLength(1);
    expect(file.hooks.Stop?.[0]?.hooks[0]?.command).toBe(
      `node '${cliEntry}' hook stop --notice --require-review --min-edits 5 2>/dev/null || true`,
    );
    expect(file.hooks.UserPromptSubmit).toHaveLength(1);
    expect(file.hooks.UserPromptSubmit?.[0]?.hooks[0]?.command).toBe(
      `node '${cliEntry}' hook user-prompt-submit --require-review --min-edits 5 2>/dev/null || true`,
    );
    expect(out()).toContain("The basou Codex SessionStart hook is already registered; no change.");
    expect(out()).toContain("Updated the basou Codex Stop hook (capture + review)");
    expect(out()).toContain("Updated the basou Codex UserPromptSubmit hook (capture + review)");
  });

  it("over a basou 1.9 registration, rewrites the Stop hook to the form that holds no turn", async () => {
    const other = { hooks: [{ type: "command", command: "notify-done" }] };
    const held = { type: "command", command: holdingCmd, timeout: STOP_HOOK_TIMEOUT_SECONDS };
    await writeFile(hooksPath, JSON.stringify({ hooks: { Stop: [other, { hooks: [held] }] } }));
    // --block changes nothing here, as in 1.9.0, and basou says so.
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await doRunCodexHookInstall({ ...paths(), stop: true, block: true }, ctx);
    expect(err.mock.calls).toEqual([
      [
        "Note: --block has no effect for codex. What 'basou hook install codex --stop' registers never holds a turn.",
      ],
    ]);
    await doRunCodexHookInstall({ ...paths(), stop: true }, ctx);
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
    const file = await readHooks();
    expect(file.hooks.Stop).toEqual([other, { hooks: [{ ...held, command: stopCmd }] }]);
    expect(file.hooks.UserPromptSubmit?.[0]?.hooks[0]?.command).toBe(promptCmd);
    expect(out()).toContain("Updated the basou Codex Stop hook (capture)");
  });

  it("without --stop, leaves a Stop hook in the holding form as it is", async () => {
    const stop = { hooks: [{ type: "command", command: holdingCmd, timeout: 20 }] };
    await writeFile(hooksPath, JSON.stringify({ hooks: { Stop: [stop] } }));
    await doRunCodexHookInstall(paths(), ctx);
    const file = await readHooks();
    expect(file.hooks.Stop).toEqual([stop]);
    expect(file.hooks.UserPromptSubmit).toBeUndefined();
  });

  it("is idempotent with --stop, and an install without --stop leaves the Stop hook as it is", async () => {
    await doRunCodexHookInstall({ ...paths(), stop: true, requireReview: true }, ctx);
    const before = await readFile(hooksPath, "utf8");
    logs.length = 0;
    await doRunCodexHookInstall({ ...paths(), stop: true, requireReview: true }, ctx);
    expect(await readFile(hooksPath, "utf8")).toBe(before);
    expect(out()).toContain("The basou Codex Stop hook is already registered");

    await doRunCodexHookInstall(paths(), ctx);
    expect(await readFile(hooksPath, "utf8")).toBe(before);
  });

  it("dry-run --stop says what it would install and writes nothing", async () => {
    await doRunCodexHookInstall({ ...paths(), stop: true, dryRun: true }, ctx);
    await expect(access(hooksPath)).rejects.toThrow();
    expect(out()).toContain("[dry-run] Would install the basou Codex SessionStart hook");
    expect(out()).toContain("[dry-run] Would install the basou Codex Stop hook");
  });

  it("uninstall removes the three hooks and leaves a foreign Stop hook", async () => {
    await writeFile(
      hooksPath,
      `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-done" }] }] } })}\n`,
    );
    await doRunCodexHookInstall({ ...paths(), stop: true }, ctx);
    logs.length = 0;
    await doRunCodexHookUninstall({ hooks: hooksPath });
    expect(await readHooks()).toEqual({
      hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-done" }] }] },
    });
    expect(out()).toContain("Removed the basou Codex SessionStart hook from hooks.json.");
    expect(out()).toContain("Removed the basou Codex Stop hook from hooks.json.");
    expect(out()).toContain("Removed the basou Codex UserPromptSubmit hook from hooks.json.");

    logs.length = 0;
    await doRunCodexHookUninstall({ hooks: hooksPath });
    expect(out()).toContain(
      "No basou Codex SessionStart hook, Stop hook, UserPromptSubmit hook or PostToolUse hook found; nothing removed.",
    );
  });

  it("uninstall removes the --stop hooks left after the SessionStart hook was removed by hand", async () => {
    await doRunCodexHookInstall({ ...paths(), stop: true }, ctx);
    const file = await readHooks();
    delete file.hooks.SessionStart;
    await writeFile(hooksPath, `${JSON.stringify(file, null, 2)}\n`);
    logs.length = 0;
    await doRunCodexHookUninstall({ hooks: hooksPath });
    expect(await readHooks()).toEqual({});
    expect(out()).toContain("Removed the basou Codex Stop hook");
    expect(out()).not.toContain("SessionStart");
  });

  it("status reports both hooks and their trust, keyed by Codex's own event names", async () => {
    await doRunCodexHookStatus(paths());
    expect(out()).toContain(
      "basou Codex Stop hook and UserPromptSubmit hook: not registered (optional)",
    );

    await doRunCodexHookInstall({ ...paths(), stop: true, requireReview: true }, ctx);
    logs.length = 0;
    await doRunCodexHookStatus(paths());
    expect(out()).toContain(
      `basou Codex Stop hook: registered in ${hooksPath}, capture + review; shows you one line when a turn that`,
    );
    expect(out()).toContain(
      `basou Codex UserPromptSubmit hook: registered in ${hooksPath}, capture + review; hands the agent`,
    );
    expect(out()).toContain("Codex trust (Stop hook): not yet trusted");
    expect(out()).toContain("Codex trust (UserPromptSubmit hook): not yet trusted");

    const file = await readHooks();
    const record = (event: string, eventKey: string): string => {
      const handler = file.hooks[event]?.[0]?.hooks[0];
      const fields = handler === undefined ? null : commandHandlerFields(handler);
      if (fields === null) throw new Error("fixture");
      const hash = computeCodexHookIdentityHash({ eventKey, matcher: undefined, handler: fields });
      return `[hooks.state."${codexHookStateKey(hooksPath, eventKey, 0, 0)}"]\ntrusted_hash = "${hash}"\n`;
    };
    await writeFile(configPath, record("Stop", "stop"));
    logs.length = 0;
    await doRunCodexHookStatus(paths());
    expect(out()).toContain("Codex trust (Stop hook): trusted by Codex");
    expect(out()).toContain("Codex trust (UserPromptSubmit hook): not yet trusted");
    // The SessionStart hook's own record is still missing, and said so.
    expect(out()).toContain("Codex trust: not yet trusted");

    await writeFile(configPath, record("UserPromptSubmit", "user_prompt_submit"));
    logs.length = 0;
    await doRunCodexHookStatus(paths());
    expect(out()).toContain("Codex trust (Stop hook): not yet trusted");
    expect(out()).toContain("Codex trust (UserPromptSubmit hook): trusted by Codex");
  });

  it("status says what the holding form does to the answer, and how to leave it", async () => {
    await writeFile(
      hooksPath,
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: holdingCmd }] }] } }),
    );
    await doRunCodexHookStatus(paths());
    expect(out()).toContain(
      `basou Codex Stop hook: registered in ${hooksPath}, capture; holds the turn to remind the agent (--block),`,
    );
    expect(out()).toContain(
      "the Codex desktop app shows that message in place of the answer you asked for. 'basou hook install codex --stop' registers the form that does not hold the turn.",
    );
    expect(out()).toContain(
      "basou Codex UserPromptSubmit hook: not registered. 'basou hook install codex --stop' registers it.",
    );

    logs.length = 0;
    await doRunCodexHookInstall({ ...paths(), stop: true }, ctx);
    logs.length = 0;
    await doRunCodexHookStatus(paths());
    expect(out()).not.toContain("holds the turn");

    // Registered by hand with neither flag: Codex passes on nothing it says.
    const bare = `node '${cliEntry}' hook stop 2>/dev/null || true`;
    await writeFile(
      hooksPath,
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: bare }] }] } }),
    );
    logs.length = 0;
    await doRunCodexHookStatus(paths());
    expect(out()).toContain("registered without --notice, so nothing it says reaches a Codex");
    expect(out()).toContain("'basou hook install codex --stop' registers it with --notice.");
  });

  it("status names an install that keeps the gates, and one that drops them says so", async () => {
    const flags = "--require-review --min-edits 4";
    const command = holdingCmd.replace("--block", `--block ${flags}`);
    await writeFile(
      hooksPath,
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } }),
    );
    await doRunCodexHookStatus(paths());
    const install = `basou hook install codex --stop ${flags}`;
    expect(out()).toContain(`'${install}' registers the form that does not hold the turn.`);
    expect(out()).toContain(
      `basou Codex UserPromptSubmit hook: not registered. '${install}' registers it.`,
    );
    const note = `note: the hooks registered before had --require-review and --min-edits 4, which this install was not given. Run '${install}' to have that too.`;
    for (const dryRun of [true, false]) {
      logs.length = 0;
      await doRunCodexHookInstall({ ...paths(), stop: true, dryRun }, ctx);
      expect(logs).toContain(note);
    }
    // Gone now, so there is nothing more to say; nor without --stop, which leaves them.
    logs.length = 0;
    await doRunCodexHookInstall({ ...paths(), stop: true }, ctx);
    await doRunCodexHookInstall({ ...paths(), stop: true, requireReview: true }, ctx);
    await doRunCodexHookInstall(paths(), ctx);
    expect(out()).not.toContain("note:");
  });

  it("status finds a holding form behind another Stop hook of basou's, and install leaves neither", async () => {
    const group = (command: string) => ({ hooks: [{ type: "command", command, timeout: 20 }] });
    const file = { hooks: { Stop: [group(stopCmd), group(holdingCmd)] } };
    await writeFile(hooksPath, JSON.stringify(file));
    await doRunCodexHookStatus(paths());
    expect(out()).toContain("holds the turn to remind the agent (--block)");
    expect(out()).toContain(
      "2 basou Stop hooks are registered there, and Codex runs each. 'basou hook install codex --stop' leaves one.",
    );

    await doRunCodexHookInstall({ ...paths(), stop: true }, ctx);
    expect((await readHooks()).hooks.Stop).toEqual([group(stopCmd)]);
    logs.length = 0;
    await doRunCodexHookStatus(paths());
    expect(out()).not.toContain("holds the turn");
    expect(out()).not.toContain("basou Stop hooks are registered");
  });

  it("does not take a protocols block in the face for a leftover orientation block", async () => {
    const source = join(dir, "capture.md");
    const config = join(dir, "protocols.yaml");
    await writeFile(source, "Capture decisions.\n");
    await writeFile(config, `protocols:\n  - source: ${source}\n`);
    await doRunProtocolSync({ config, tool: "codex", target: facePath });
    expect(await readFile(facePath, "utf8")).toContain(PROTOCOL_START);

    logs.length = 0;
    await doRunCodexHookInstall({ ...paths(), stop: true }, ctx);
    expect(out()).not.toContain("channel clear");
    logs.length = 0;
    await doRunCodexHookStatus(paths());
    expect(out()).not.toContain("channel clear");
  });
});

describe("hook stop for a Codex session, against a real workspace", () => {
  const execFileAsync = promisify(execFile);
  const ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };
  let dir: string;
  let repo: string;
  let portfolioPath: string;
  const shellOnlyRollout = [rollout.meta(), rollout.exec("c1", "printf x > a.ts; printf y > b.ts")];

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "basou-hook-codex-ws-")));
    repo = join(dir, "ws");
    await execFileAsync("git", ["-c", "init.defaultBranch=main", "init", "-q", repo], { env: ENV });
    await execFileAsync("git", ["-C", repo, "config", "user.email", "t@example.com"], { env: ENV });
    await execFileAsync("git", ["-C", repo, "config", "user.name", "t"], { env: ENV });
    await writeFile(join(repo, "README.md"), "# init\n");
    await execFileAsync("git", ["-C", repo, "add", "README.md"], { env: ENV });
    await execFileAsync("git", ["-C", repo, "commit", "-qm", "initial"], { env: ENV });
    const paths = await ensureBasouDirectory(repo);
    await writeManifest(
      paths,
      createManifest({
        workspaceName: "ws",
        now: new Date("2026-09-22T03:00:00.000Z"),
        workspaceId: "ws_01HXABCDEF1234567890ABCDEF",
      }),
    );
    portfolioPath = join(dir, "portfolio.yaml");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** SessionStart (the baseline), two files written through the shell, then Stop. */
  async function session(sessionId: string, cwd: string = repo): Promise<string> {
    await doRunHookSessionStart({
      readStdin: async () => JSON.stringify({ session_id: sessionId, cwd, source: "startup" }),
      write: () => {},
      portfolioConfigPath: portfolioPath,
      render: async () => ({ body: "" }),
    });
    await writeFile(join(repo, "a.ts"), "x\n");
    await writeFile(join(repo, "b.ts"), "y\n");
    let out = "";
    await doRunHookStop(
      { block: true },
      {
        readStdin: async () =>
          JSON.stringify({
            session_id: sessionId,
            cwd,
            transcript_path: join(dir, "absent-rollout.jsonl"),
            stop_hook_active: false,
          }),
        readTranscript: async () => shellOnlyRollout.join("\n"),
        write: (text) => {
          out += text;
        },
        protocolTargetPath: absentProtocolTarget,
        codexProtocolTargetPath: join(dir, "absent-AGENTS.md"),
        portfolioConfigPath: portfolioPath,
      },
    );
    return out;
  }

  /** The two hooks that hold no turn, for a session {@link session} has run. */
  async function nextMessage(
    sessionId: string,
    lines: string[] = shellOnlyRollout,
    hooks: ("stop" | "prompt")[] = ["stop", "prompt"],
  ): Promise<{ stop: string; prompt: string }> {
    let out = "";
    const ctx: HookStopContext = {
      readStdin: async () =>
        JSON.stringify({
          session_id: sessionId,
          cwd: repo,
          transcript_path: join(dir, "absent-rollout.jsonl"),
          stop_hook_active: false,
        }),
      readTranscript: async () => lines.join("\n"),
      write: (text) => {
        out += text;
      },
      codexProtocolTargetPath: join(dir, "absent-AGENTS.md"),
      portfolioConfigPath: portfolioPath,
      codexHooksPath: join(dir, "absent-hooks.json"),
      codexConfigPath: join(dir, "absent-config.toml"),
    };
    const said = { stop: "", prompt: "" };
    for (const hook of hooks) {
      out = "";
      if (hook === "stop") await doRunHookStop({ notice: true }, ctx);
      else await doRunHookUserPromptSubmit({}, ctx);
      said[hook] = out;
    }
    return said;
  }

  /** A rollout line, made up as in {@link rollout}, at the time it is asked for. */
  const now = (line: string): string =>
    JSON.stringify({ ...JSON.parse(line), timestamp: new Date().toISOString() });
  /** The baseline of a session in the registered workspace, before it does anything. */
  async function begin(sessionId: string): Promise<void> {
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    await doRunHookSessionStart({
      readStdin: async () => JSON.stringify({ session_id: sessionId, cwd: repo }),
      write: () => {},
      portfolioConfigPath: portfolioPath,
      render: async () => ({ body: "" }),
    });
  }
  const write = (...names: string[]): Promise<unknown> =>
    Promise.all(names.map((name) => writeFile(join(repo, name), `${name}\n`)));
  const git = (...args: string[]): Promise<unknown> =>
    execFileAsync("git", ["-C", repo, ...args], { env: ENV });
  /** Let the clock move on, so that what follows is later than what came before. */
  const tick = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 5));

  it("gives one reminder for a turn that was cut off or written into, though no Stop hook saw its files", async () => {
    const id = "sess-codex-5";
    await begin(id);
    const lines = [rollout.meta(), now(rollout.turn()), now(rollout.exec("c1", "make"))];
    await tick();
    // A message while the command runs: there is nothing to see yet.
    expect((await nextMessage(id, lines, ["prompt"])).prompt).toBe("");
    await tick();
    await write("a.ts", "b.ts");
    lines.push(now(rollout.output("c1")));
    await tick();

    // The next one arrives before any Stop hook ran.
    const first = promptContext((await nextMessage(id, lines, ["prompt"])).prompt);
    expect(first).toContain("git shows 2 files changed");
    await tick();
    lines.push(now(rollout.hookContext(first)), now(rollout.exec("c2", "cat a.ts")));
    await tick();
    expect((await nextMessage(id, lines)).prompt).toBe("");

    lines.push(now(rollout.turn()), now(rollout.exec("c3", "cat b.ts")));
    await tick();
    expect(await nextMessage(id, lines)).toEqual({ stop: "", prompt: "" });
  });

  it("reminds of what a command wrote after a message, though it was cut off with no output", async () => {
    const id = "sess-codex-8";
    await begin(id);
    const lines = [rollout.meta(), now(rollout.turn()), now(rollout.exec("c1", "make"))];
    await tick();
    expect((await nextMessage(id, lines, ["prompt"])).prompt).toBe("");
    await tick();
    await write("a.ts", "b.ts");
    await tick();
    lines.push(now(rollout.turn()));
    const first = promptContext((await nextMessage(id, lines, ["prompt"])).prompt);
    expect(first).toContain("git shows 2 files changed");
    // Once observed, what others write while the session waits is not taken for its own.
    await tick();
    lines.push(now(rollout.hookContext(first)));
    expect((await nextMessage(id, lines, ["stop"])).stop).toBe("");
    await tick();
    await write("c.ts", "d.ts");
    expect((await nextMessage(id, lines, ["prompt"])).prompt).toBe("");
  });

  it("leaves what changed between a turn's end and the next message out of the reminder", async () => {
    const id = "sess-codex-7";
    await begin(id);
    const lines = [rollout.meta(), now(rollout.turn()), now(rollout.exec("c1", "ls"))];
    lines.push(now(rollout.output("c1")));
    await tick();
    expect((await nextMessage(id, lines, ["stop"])).stop).toBe("");
    // The operator writes these while the session waits.
    await tick();
    await write("a.ts", "b.ts");
    expect((await nextMessage(id, lines, ["prompt"])).prompt).toBe("");
  });

  it("reminds again for other files, though git shows as many as before, and not for the same ones back", async () => {
    const id = "sess-codex-6";
    await begin(id);
    const commitOn = async (branch: string, ...names: string[]): Promise<void> => {
      await git("switch", "-q", "main");
      await git("switch", "-qc", branch);
      await write(...names);
      await git("add", ...names);
      await git("commit", "-qm", branch);
    };
    const lines = [rollout.meta(), now(rollout.turn()), now(rollout.exec("c1", "work"))];
    await tick();
    await commitOn("task-a", "a1.ts", "a2.ts", "a3.ts");
    const first = promptContext((await nextMessage(id, lines)).prompt);
    expect(first).toContain("git shows 3 files changed");

    await tick();
    lines.push(now(rollout.turn()), now(rollout.hookContext(first)));
    lines.push(now(rollout.exec("c2", "work")));
    await tick();
    await commitOn("task-b", "b1.ts", "b2.ts", "b3.ts");
    const second = await nextMessage(id, lines);
    expect(notice(second.stop)).toContain("no decisions or next step");
    expect(promptContext(second.prompt)).toContain("git shows 3 files changed");

    await tick();
    lines.push(now(rollout.turn()), now(rollout.hookContext(promptContext(second.prompt))));
    lines.push(now(rollout.exec("c3", "git switch task-a")));
    await tick();
    await git("switch", "-q", "task-a");
    expect(await nextMessage(id, lines)).toEqual({ stop: "", prompt: "" });
  });

  it("gives the notice in the language the anchor repo declares, and the reminder with the next message", async () => {
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    await session("sess-codex-4");
    const missing = { decisions: true, review: false };
    const english = await nextMessage("sess-codex-4");
    expect(notice(english.stop)).toBe(hookNoticeStrings("en").unrecorded(missing, "not_running"));
    expect(promptContext(english.prompt)).toContain("git shows 2 files changed");

    const paths = basouPaths(repo);
    const manifest = await readManifest(paths);
    await writeManifest(
      paths,
      { ...manifest, repos: [{ path: ".", language: "ja" }] },
      { force: true },
    );
    const japanese = await nextMessage("sess-codex-4");
    expect(notice(japanese.stop)).toBe(hookNoticeStrings("ja").unrecorded(missing, "not_running"));
    expect(japanese.prompt).toBe(english.prompt);
  });

  it("reminds a registered workspace's session that wrote files only through the shell", async () => {
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    const reason = blockReason(await session("sess-codex-1"));
    expect(reason).toContain("This session ran 1 command but recorded no decisions or next step.");
    expect(reason).toContain(
      "Since it started, git shows 2 files changed in the workspace's repositories; changes made by others in that time are counted too.",
    );
  });

  it("says nothing, and observes nothing, for a workspace the operator has not registered", async () => {
    await writeFile(portfolioPath, "workspaces:\n  - path: /somewhere/else\n");
    expect(await session("sess-codex-2")).toBe("");
    expect(await readSessionObservation(basouPaths(repo).observations, "sess-codex-2")).toBeNull();
  });

  it("reminds and observes, quietly, for a session opened in the folder outside git the workspace declares", async () => {
    await writeManifest(
      basouPaths(repo),
      createManifest({
        workspaceName: "ws",
        now: new Date("2026-09-22T03:00:00.000Z"),
        workspaceId: "ws_01HXABCDEF1234567890ABCDEF",
        sourceRoots: [".", ".."],
      }),
      { force: true },
    );
    await writeFile(portfolioPath, `workspaces:\n  - path: ${JSON.stringify(repo)}\n`);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const reason = blockReason(await session("sess-codex-3", dir));
    expect(reason).toContain("This session ran 1 command but recorded no decisions or next step.");
    expect(
      await readSessionObservation(basouPaths(repo).observations, "sess-codex-3"),
    ).not.toBeNull();
    expect(err).not.toHaveBeenCalled();
  });
});
