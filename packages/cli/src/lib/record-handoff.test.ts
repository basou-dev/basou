import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCodexToolHookCommand,
  FailedToFinalizeError,
  HANDOFF_TAG,
  TaskWriteAfterEventError,
} from "@basou/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  codexHooksFiles,
  HandedOverError,
  type Handoff,
  handOverOr,
  readHandoffs,
  renderHandoff,
  storeKey,
} from "./record-handoff.js";

const SESSION = "ses_01HXABCDEF1234567890ABCDEF";
const handoff: Handoff = {
  command: "note",
  input: "next: x",
  call: "exec-1",
  store: storeKey("/w"),
  session: SESSION,
};
const refusal = (code: string) => Object.assign(new Error("no"), { code });
/** A line as the command prints it, over any JSON. */
const line = (value: unknown) => {
  const json = typeof value === "string" ? value : JSON.stringify(value);
  return `${HANDOFF_TAG} ${createHash("sha256").update(json, "utf8").digest("hex")} ${json}`;
};
/** What a whole line holds, form number included. */
const whole = { version: 1, ...handoff };
const none = { handoffs: [], cut: 0, otherVersion: 0 };

describe("handOverOr", () => {
  const request = { command: "note", input: "next: x", argument: true } as const;
  const command = buildCodexToolHookCommand({ cliEntry: "/x/packages/cli/dist/index.js" });
  let dir: string;
  let hooksFiles: string[];

  const register = (path: string | undefined, text: string) => {
    const hooks = { PostToolUse: [{ hooks: [{ type: "command", command: text }] }] };
    return writeFile(path ?? "", JSON.stringify({ hooks }));
  };
  const handOver = (error: unknown, env: NodeJS.ProcessEnv = { CODEX_TOOL_CALL_ID: "exec-1" }) =>
    handOverOr(error, request, "/w", { cwd: dir, hooksFiles, env });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "basou-handoff-"));
    hooksFiles = [join(dir, "user.json"), join(dir, "project.json")];
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("hands over what the system refused, however deep the refusal is", async () => {
    await register(hooksFiles[0], command);
    for (const code of ["EPERM", "EACCES", "EROFS"]) {
      const error = new Error("Failed to acquire lock", { cause: refusal(code) });
      const thrown = (await handOver(error)) as HandedOverError;
      expect(thrown).toBeInstanceOf(HandedOverError);
      expect(thrown.cause).toBe(error);
      expect(readHandoffs(thrown.message, "exec-1")).toEqual({
        ...none,
        handoffs: [{ ...handoff, argument: true, session: expect.stringMatching(/^ses_\w{26}$/) }],
      });
    }
  });

  it("returns any other error as it is", async () => {
    await register(hooksFiles[0], command);
    const full = refusal("ENOSPC");
    expect(await handOver(full)).toBe(full);
    const denied = refusal("EPERM");
    expect(await handOver(denied, {})).toBe(denied);
    expect(await handOver(denied, { CODEX_TOOL_CALL_ID: "" })).toBe(denied);
    // The record is in the store; handing it over would make a second one.
    const open = new FailedToFinalizeError(SESSION, ["evt_01HXABCDEF1234567890ABCDEF"], denied);
    expect(await handOver(open)).toBe(open);
    const half = new TaskWriteAfterEventError({
      taskId: "task_01HXABCDEF1234567890ABCDEF",
      eventId: "evt_01HXABCDEF1234567890ABCDEF",
      sessionId: SESSION,
      phase: "create",
      cause: denied,
    });
    expect(await handOver(half)).toBe(half);
  });

  it("prints a record only where the hook that takes it is registered", async () => {
    const denied = refusal("EPERM");
    expect(await handOver(denied)).toBe(denied);
    await register(hooksFiles[0], command.replace(" --codex", ""));
    expect(await handOver(denied)).toBe(denied);
    await writeFile(hooksFiles[0] ?? "", "not json");
    expect(await handOver(denied)).toBe(denied);
    await register(hooksFiles[1], command);
    expect(await handOver(denied)).toBeInstanceOf(HandedOverError);
  });

  it("looks in the user's hooks file and in the project's, from the folder up", () => {
    expect(codexHooksFiles("/w/project/sub", "/home/me")).toEqual([
      "/home/me/.codex/hooks.json",
      "/w/project/sub/.codex/hooks.json",
      "/w/project/.codex/hooks.json",
      "/w/.codex/hooks.json",
      "/.codex/hooks.json",
    ]);
    expect(codexHooksFiles("/home/me", "/home/me")).toHaveLength(3);
  });
});

describe("readHandoffs", () => {
  it("takes each record once, wherever its line starts", () => {
    const other = { ...handoff, input: "second", session: "ses_01HXABCDEF1234567890ABCDEG" };
    const printed = renderHandoff(handoff);
    const output = `basou: ${printed}\r\n${printed}\n${renderHandoff(other as Handoff)}\nend`;
    expect(readHandoffs(output, "exec-1")).toEqual({ ...none, handoffs: [handoff, other] });
    expect(readHandoffs(output, "exec-2")).toEqual(none);
    expect(readHandoffs("nothing here", "exec-1")).toEqual(none);
  });

  it("keeps the text as it was, and prints nothing a terminal acts on", () => {
    const input = "a\n\u001b[2J\u009b\u2028\u2029\u007f \u{1f40e}";
    const printed = renderHandoff({ ...handoff, input });
    expect(printed).not.toMatch(/[^\u0020-\u007e\u{1f40e}]/u);
    expect(readHandoffs(printed, "exec-1").handoffs).toEqual([{ ...handoff, input }]);
  });

  it("counts a line that is not one a command printed, and takes nothing from it", () => {
    const broken = [
      renderHandoff(handoff).replace("next", "nope"),
      renderHandoff(handoff).slice(0, -1),
      renderHandoff({ ...handoff, input: "x".repeat(65 * 1024) }),
      line("{not json}"),
      `${HANDOFF_TAG} 2 {}`,
      line({ ...whole, command: "decision void" }),
      line({ ...whole, call: 1 }),
      line({ ...whole, store: undefined }),
      line({ ...whole, session: "ses_../../x" }),
      line({ ...whole, file: "" }),
      line({ ...whole, file: 1 }),
      line({ ...whole, file: "x".repeat(4097) }),
      line({ ...whole, argument: "yes" }),
    ];
    for (const text of broken) {
      expect(readHandoffs(text, "exec-1"), text.slice(0, 200)).toEqual({ ...none, cut: 1 });
    }
    const long = { file: "x".repeat(4096) };
    expect(readHandoffs(line({ ...whole, ...long }), "exec-1")).toEqual({
      ...none,
      handoffs: [{ ...handoff, ...long }],
    });
  });

  it("counts a line that was cut away whole, by what the command said before it", () => {
    const printed = new HandedOverError(renderHandoff(handoff), undefined).message;
    expect(readHandoffs(printed, "exec-1")).toEqual({ ...none, handoffs: [handoff] });
    const [opening = "", how = ""] = printed.split("\n");
    expect(readHandoffs(`${opening}\n${how}`, "exec-1")).toEqual({ ...none, cut: 1 });
    expect(readHandoffs(`${opening.slice(0, 40)} ...tokens truncated`, "exec-1").cut).toBe(1);
    expect(readHandoffs(`${printed}\n${opening}`, "exec-1")).toEqual({
      ...none,
      handoffs: [handoff],
      cut: 1,
    });
  });

  it("takes the tag inside a line for text that somebody wrote", () => {
    const quoting = JSON.stringify({ event_id: "evt_1", body: `see ${renderHandoff(handoff)}` });
    for (const text of [quoting, "a.ts: [basou:handoff] x", `note: ${HANDOFF_TAG}`]) {
      expect(readHandoffs(text, "exec-1"), text).toEqual(none);
    }
  });

  it("does not read a line of another form, and says that there was one", () => {
    const unnumbered = line(handoff);
    for (const text of [line({ ...whole, version: 2 }), unnumbered]) {
      expect(readHandoffs(text, "exec-1"), text).toEqual({ ...none, otherVersion: 1 });
    }
  });
});
