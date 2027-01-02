import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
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
import {
  acquireLock,
  basouPaths,
  buildCodexToolHookCommand,
  createManifest,
  EVENT_SCHEMA_VERSION,
  ensureBasouDirectory,
  loadTaskEntries,
  readManifest,
  readSessionYaml,
  readTaskFile,
  recordSessionBaseline,
  writeManifest,
} from "@basou/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HandedOverError } from "../lib/record-handoff.js";
import { doRunDecisionCapture } from "./decision.js";
import {
  doRunCodexHookInstall,
  doRunCodexHookStatus,
  doRunCodexHookUninstall,
  doRunHookInstall,
  doRunHookUserPromptSubmit,
  type HookInstallOptions,
  type HookPostToolUseOptions,
  runHookPostToolUse,
} from "./hook.js";
import { doRunNote } from "./note.js";
import { doRunProtocolSync } from "./protocol.js";
import { doRunReviewRecord } from "./review.js";
import { doRunTaskNew, doRunTaskStatus, type TaskNewOptions } from "./task.js";

// A made-up workspace, registry and Codex rollout in a temporary folder. The
// commands and the hook are the real ones; only the payloads are written here.

const exec = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull };

let dir: string;
let root: string;
let portfolio: string;
let rollout: string;
let protocols: string;
let ids = 0;
let turnId = "";
let codexHooksFiles: string[];

async function workspace(name: string): Promise<string> {
  const path = join(dir, name);
  await exec("git", ["init", "-q", path], { env: GIT_ENV });
  await writeManifest(
    await ensureBasouDirectory(path),
    createManifest({ workspaceName: name, now: new Date("2026-12-01T00:00:00.000Z") }),
  );
  return path;
}

async function register(...paths: string[]): Promise<void> {
  const entries = paths.map((path) => `  - path: ${path}\n`).join("");
  await writeFile(portfolio, `workspaces:\n${entries}`);
}

const at = () => new Date().toISOString();
const add = (type: string, payload: Record<string, unknown>) =>
  appendFile(rollout, `${JSON.stringify({ timestamp: at(), type, payload })}\n`);

async function turn(context: Record<string, unknown> = {}): Promise<void> {
  turnId = `t${++ids}`;
  await add("event_msg", { type: "task_started", turn_id: turnId });
  await add("turn_context", {
    turn_id: turnId,
    cwd: root,
    approval_policy: "on-request",
    ...context,
  });
}

/**
 * A finished call: recorded in the rollout as a script of its own, which is how
 * Codex runs most, and given to the hook before the script's output is recorded.
 */
async function call(
  name: "Bash" | "apply_patch",
  command: string,
  done: { files?: string[]; output?: string; id?: string; fields?: Record<string, unknown> } = {},
  options: HookPostToolUseOptions = {},
): Promise<{ text: string; notice: string | undefined; raw: string }> {
  const id = done.id ?? `exec-${++ids}`;
  const output = done.output ?? "";
  const script = `call_${id}`;
  await add("response_item", {
    type: "custom_tool_call",
    name: "exec",
    call_id: script,
    input:
      name === "Bash"
        ? `await tools.exec_command({ cmd: ${JSON.stringify(command)} })`
        : "await tools.apply_patch(p)",
  });
  await add("event_msg", {
    type: "item_completed",
    item:
      name === "Bash"
        ? {
            type: "CommandExecution",
            id,
            command: ["/bin/zsh", "-lc", command],
            status: "completed",
            exit_code: output.includes("[basou:handoff]") ? 1 : 0,
            aggregated_output: output,
          }
        : {
            type: "FileChange",
            id,
            status: "completed",
            changes: Object.fromEntries(
              (done.files ?? []).map((path) => [path, { type: "update" }]),
            ),
          },
  });
  let raw = "";
  await runHookPostToolUse(
    { codex: true, ...options },
    {
      readStdin: async () =>
        JSON.stringify({
          session_id: "session",
          turn_id: turnId,
          transcript_path: rollout,
          cwd: root,
          hook_event_name: "PostToolUse",
          tool_name: name,
          tool_input: { command },
          tool_response: output,
          tool_use_id: id,
          ...done.fields,
        }),
      write: (text) => {
        raw += text;
      },
      portfolioConfigPath: portfolio,
      codexProtocolTargetPath: protocols,
    },
  );
  const parsed = raw === "" ? {} : JSON.parse(raw);
  const text = parsed.hookSpecificOutput?.additionalContext ?? "";
  if (text !== "") {
    await add("response_item", {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text }],
    });
  }
  await add("response_item", { type: "custom_tool_call_output", call_id: script, output });
  return { text, notice: parsed.systemMessage, raw };
}

/** What the hook hands over with the user's next message. */
async function message(): Promise<string> {
  let raw = "";
  await doRunHookUserPromptSubmit(
    { requireReview: true },
    {
      readStdin: async () =>
        JSON.stringify({ session_id: "session", cwd: root, transcript_path: rollout }),
      write: (text) => {
        raw += text;
      },
      portfolioConfigPath: portfolio,
      codexProtocolTargetPath: protocols,
    },
  );
  return raw === "" ? "" : JSON.parse(raw).hookSpecificOutput.additionalContext;
}

/** Everything under a store, without the right to write, for as long as `run` takes. */
async function refusing<T>(store: string, run: () => Promise<T>): Promise<T> {
  const folders = [
    store,
    ...(await readdir(store, { recursive: true })).map((n) => join(store, n)),
  ];
  const each = async (mode: number) => {
    for (const path of folders) if ((await lstat(path)).isDirectory()) await chmod(path, mode);
  };
  await each(0o555);
  try {
    return await run();
  } finally {
    await each(0o755);
  }
}

/** What a recording command prints when Codex's sandbox refuses its write. */
async function refused(run: () => Promise<unknown>, id: string, store = root): Promise<string> {
  vi.stubEnv("CODEX_TOOL_CALL_ID", id);
  try {
    const error = await refusing(join(store, ".basou"), () =>
      run().then(
        () => undefined,
        (thrown: unknown) => thrown,
      ),
    );
    expect(error).toBeInstanceOf(HandedOverError);
    return `${(error as Error).message}\n`;
  } finally {
    vi.unstubAllEnvs();
  }
}

const sessions = (store = root) => readdir(join(store, ".basou", "sessions"));

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "basou-codex-tool-")));
  portfolio = join(dir, "portfolio.yaml");
  rollout = join(dir, "rollout.jsonl");
  protocols = join(dir, "AGENTS.md");
  root = await workspace("plan");
  await register(root);
  await add("session_meta", { id: "session", cwd: root, source: "vscode" });
  // A command hands its record over only where a hooks file registers the hook.
  codexHooksFiles = [join(dir, "registered.json")];
  const command = buildCodexToolHookCommand({ cliEntry: "/x/@basou/cli/dist/index.js" });
  await writeFile(
    join(dir, "registered.json"),
    JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: "command", command }] }] } }),
  );
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

// Root writes wherever it likes, so nothing can be refused there.
const asUser = process.getuid?.() === 0 ? describe.skip : describe;

asUser("a record Codex's sandbox refused", () => {
  const note =
    (text: string, cwd = root) =>
    () =>
      doRunNote(undefined, {}, { cwd, codexHooksFiles, readInput: async () => text });

  it("is written by the hook as the command would have written it", async () => {
    await turn();
    const body = 'a `b` $(c) "d"\n\u001b[31m \u0085 \u2028 \u{1f40e}';
    const printed = await refused(note(body), "exec-n");
    expect(await sessions()).toEqual([]);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: that is what is looked for
    expect(printed).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028]/);

    const said = await call("Bash", "basou note", { id: "exec-n", output: printed });
    expect(said.text).toMatch(/^\[basou\] Recorded note evt_\w{26} in ses_\w{26} /);
    expect(said.notice).toBeUndefined();
    const [handed] = await sessions();
    await note(body)();
    const direct = (await sessions()).find((id) => id !== handed);
    const shape = async (id: string | undefined) => {
      const folder = join(root, ".basou", "sessions", id ?? "");
      const text =
        (await readFile(join(folder, "session.yaml"), "utf8")) +
        (await readFile(join(folder, "events.jsonl"), "utf8"));
      return text
        .replace(/_[0-9A-HJKMNP-TV-Z]{26}/g, "_ID")
        .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME")
        .replace(/[0-9a-f]{64}/g, "HASH");
    };
    expect(await shape(handed)).toBe(await shape(direct));
  });

  it("is written once however often the hook runs on it", async () => {
    await turn();
    const done = { id: "exec-n", output: await refused(note("once"), "exec-n") };
    await call("Bash", "basou note", done);
    const again = await call("Bash", "basou note", done);
    expect(again.text).toContain("[basou] Recorded the note in ses_");
    const both = { id: "exec-m", output: await refused(note("twice at once"), "exec-m") };
    const said = await Promise.all([
      call("Bash", "basou note", both),
      call("Bash", "basou note", both),
    ]);
    expect(said.map(({ text }) => text).join()).toContain("Recorded");
    expect(said.map(({ text }) => text).join()).not.toContain("Not recorded");
    expect(await sessions()).toHaveLength(2);
  });

  it("settles what the session owed, without a reminder beside it", async () => {
    await turn();
    const files = [join(root, "a"), join(root, "b")];
    expect((await call("apply_patch", "", { files })).text).toContain("basou:capture-asked");
    await turn();
    const output = await refused(note("settled"), "exec-1");
    const said = await call("Bash", "cat a; basou note", { id: "exec-1", output });
    expect(said.text).toMatch(/^\[basou\] Recorded note \w+ in \w+ \(basou:recorded:capture\)/);
    expect(said.text).not.toContain("[basou:reminder]");
    await turn();
    expect((await call("apply_patch", "", { files })).raw).toBe("");
  });

  it("names the note's file, or that it was an argument, as the command would", async () => {
    await turn();
    await writeFile(join(dir, "next.md"), "from a file");
    const runs = [
      () => doRunNote("from an argument", {}, { cwd: root, codexHooksFiles }),
      () => doRunNote(undefined, { file: join(dir, "next.md") }, { cwd: root, codexHooksFiles }),
    ];
    for (const run of runs) {
      const id = `exec-f${++ids}`;
      await call("Bash", "basou note", { id, output: await refused(run, id) });
    }
    const handed = await sessions();
    for (const run of runs) await run();
    const invocations = async (folders: string[]) => {
      const read = folders.map(async (folder) => {
        const { session } = await readSessionYaml(basouPaths(root), folder);
        return JSON.stringify([session.invocation, session.related_files]);
      });
      return (await Promise.all(read)).sort();
    };
    const direct = (await sessions()).filter((folder) => !handed.includes(folder));
    expect(direct).toHaveLength(2);
    expect(await invocations(handed)).toEqual(await invocations(direct));
  });

  it("can be decisions or a review", async () => {
    await turn();
    const decisions = [
      { title: "Use A", kind: "decision", rationale: "fast" },
      { title: "Which B", kind: "track" },
    ];
    const capture = () =>
      doRunDecisionCapture(
        {},
        { cwd: root, codexHooksFiles, readInput: async () => JSON.stringify(decisions) },
      );
    const batch = await call("Bash", "basou decision capture", {
      id: "exec-d",
      output: await refused(capture, "exec-d"),
    });
    expect(batch.text.match(/decision_\w{26}/g)).toHaveLength(2);
    const review = { reviewer: "r", target: "t", repos: [root], blocked: [] };
    const record = () =>
      doRunReviewRecord(
        {},
        { cwd: root, codexHooksFiles, readInput: async () => JSON.stringify(review) },
      );
    const reviewed = await call("Bash", "basou review record", {
      id: "exec-r",
      output: await refused(record, "exec-r"),
    });
    expect(reviewed.text).toContain("basou:recorded:review");
    for (const id of await sessions()) {
      const { session } = await readSessionYaml(basouPaths(root), id);
      expect(session.status).toBe("completed");
    }
    expect(await sessions()).toHaveLength(2);
  });

  const newTask = (options: TaskNewOptions) => () =>
    doRunTaskNew(options, { cwd: root, codexHooksFiles });
  const setStatus = (id: string, status: string) => () =>
    doRunTaskStatus(id, status, {}, { cwd: root, codexHooksFiles });
  const tasks = async () => (await loadTaskEntries(basouPaths(root))).map(({ task }) => task.task);

  it("can be a task, told with the id that a later command needs", async () => {
    await turn();
    await writeFile(join(dir, "body.md"), "What is left:\n- `b`\n");
    const given: TaskNewOptions[] = [
      { title: "Plain" },
      { title: 'All "of" it', label: "l", description: "d" },
      {
        title: "Done before",
        status: "done",
        completedAt: "2026-12-01T10:00:00+09:00",
        fromFile: join(dir, "body.md"),
      },
    ];
    const said: string[] = [];
    for (const options of given) {
      const id = `exec-t${++ids}`;
      const output = await refused(newTask(options), id);
      said.push((await call("Bash", "basou task new --title x", { id, output })).text);
    }
    const handed = await tasks();
    for (const { id } of handed) {
      expect(said.join("\n")).toMatch(new RegExp(`^\\[basou\\] Recorded ${id} in ses_`, "m"));
    }
    for (const options of given) await newTask(options)();
    const shape = async (list: Awaited<ReturnType<typeof tasks>>) => {
      const read = list.map(async ({ id }) => {
        const { task, body } = await readTaskFile(basouPaths(root), id);
        const [session = ""] = task.task.linked_sessions;
        const folder = join(root, ".basou", "sessions", session);
        return [JSON.stringify(task), body]
          .concat(await readFile(join(folder, "session.yaml"), "utf8"))
          .concat(await readFile(join(folder, "events.jsonl"), "utf8"))
          .join("\n")
          .replace(/_[0-9A-HJKMNP-TV-Z]{26}/g, "_ID")
          .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME")
          .replace(/[0-9a-f]{64}/g, "HASH");
      });
      return (await Promise.all(read)).sort();
    };
    const direct = (await tasks()).filter(({ id }) => !handed.some((task) => task.id === id));
    expect([handed.length, direct.length]).toEqual([3, 3]);
    expect(await shape(handed)).toEqual(await shape(direct));
  });

  it("can be a task's new status, once, however often the hook runs on it", async () => {
    await newTask({ title: "Move me" })();
    const [task] = await tasks();
    const id = task?.id ?? "";
    await turn();
    // By a part of the id too, as the command takes it.
    const done = {
      id: "exec-1",
      output: await refused(setStatus(id.slice(0, 20), "in_progress"), "exec-1"),
    };
    const command = `basou task status ${id.slice(0, 20)} in_progress`;
    const said = await call("Bash", command, done);
    expect(said.text).toContain(`[basou] Recorded ${id} (planned -> in_progress) in ses_`);
    const again = await call("Bash", command, done);
    expect(again.text).toContain(`[basou] Recorded ${id} in ses_`);
    expect(again.notice).toBeUndefined();
    const both = { id: "exec-2", output: await refused(setStatus(id, "done"), "exec-2") };
    const run = () => call("Bash", `basou task status ${id} done`, both);
    for (const { text } of await Promise.all([run(), run()])) {
      expect(text).toContain(`[basou] Recorded ${id}`);
    }
    expect((await tasks())[0]?.status).toBe("done");
    expect(await sessions()).toHaveLength(3);
  });

  it("leaves what the session owes as it was, when it is a task", async () => {
    await turn();
    const output = await refused(newTask({ title: "Later" }), "exec-1");
    await call("Bash", "basou task new --title Later", { id: "exec-1", output });
    const files = [join(root, "a"), join(root, "b")];
    expect((await call("apply_patch", "", { files })).text).toContain("basou:capture-asked");
  });

  it("is judged as a change of status first, and again when it is written", async () => {
    await newTask({ title: "Move me" })();
    const id = (await tasks())[0]?.id ?? "";
    await turn();
    const output = await refused(setStatus(id, "in_progress"), "exec-1");
    await setStatus(id, "done")();
    vi.stubEnv("CODEX_TOOL_CALL_ID", "exec-2");
    await expect(refusing(join(root, ".basou"), setStatus(id, "done"))).rejects.toThrow(
      /^Invalid task status transition: done -> done$/,
    );
    vi.unstubAllEnvs();
    const command = `basou task status ${id} in_progress`;
    const late = await call("Bash", command, { id: "exec-1", output });
    expect(late.text).toMatch(
      /^\[basou\] Not recorded: the task's status: a task's status cannot go from done to in_progress \(basou:lost:task\)\. In this turn, do not run it again /,
    );
    expect(late.notice).toContain("was not saved");
  });

  it("waits for another command that is changing the task, and says so when that goes on", async () => {
    await newTask({ title: "Busy" })();
    const id = (await tasks())[0]?.id ?? "";
    await turn();
    const output = await refused(setStatus(id, "in_progress"), "exec-1");
    const command = `basou task status ${id} in_progress`;
    const held = await acquireLock(basouPaths(root), "task", id);
    // What holds it can be another run on this very line, so nothing is claimed.
    // And it waits once for all a command handed over, since Codex ends the hook.
    const two = output + (await refused(setStatus(id, "done"), "exec-1"));
    const began = Date.now();
    const unsure = await call("Bash", command, { id: "exec-1", output: two });
    expect(Date.now() - began).toBeLessThan(2900);
    const why = "may or may not be recorded, because another command was still changing the task.";
    expect(unsure.text.split(why)).toHaveLength(3);
    expect(unsure.text).not.toContain("Not recorded");
    expect(unsure.notice).toBeUndefined();
    const waiting = call("Bash", command, { id: "exec-1", output });
    await new Promise((resolve) => setTimeout(resolve, 250));
    await held.release();
    expect((await waiting).text).toContain("(planned -> in_progress)");
  });

  it("is uncertain when the task's file was not written after its event", async () => {
    await turn();
    const made = { id: "exec-1", output: await refused(newTask({ title: "Half" }), "exec-1") };
    await call("Bash", "basou task new --title Half", made);
    const id = (await tasks())[0]?.id ?? "";
    const file = join(root, ".basou", "tasks", `${id}.md`);
    const before = await readFile(file, "utf8");
    const moved = { id: "exec-2", output: await refused(setStatus(id, "done"), "exec-2") };
    await call("Bash", `basou task status ${id} done`, moved);
    const after = await readFile(file, "utf8");
    // As it was before, and with its links put right but not its status.
    for (const text of [before, after.replace("status: done", "status: planned")]) {
      await writeFile(file, text);
      const status = await call("Bash", `basou task status ${id} done`, moved);
      expect(status.text).toContain("Not certain: the task's status may or may not be recorded");
      expect(status.text).toContain("holds the change, and the task does not show it");
    }
    await writeFile(file, after);
    const settled = await call("Bash", `basou task status ${id} done`, moved);
    expect(settled.text).toContain(`[basou] Recorded ${id}`);
    const [linked = ""] = /ses_\w{26}/.exec(made.output) ?? [];
    await writeFile(file, after.replaceAll(linked, "ses_01HXABCDEF1234567890ABCDEF"));
    const unlinked = await call("Bash", "basou task new --title Half", made);
    expect(unlinked.text).toContain(
      "Not certain: the task may or may not be recorded, because ses_",
    );
    // Archived or deleted since, which makes neither of them lost.
    await rm(file);
    for (const [command, done] of [
      ["basou task new --title Half", made],
      [`basou task status ${id} done`, moved],
    ] as const) {
      expect((await call("Bash", command, done)).text).toMatch(/^\[basou\] Not certain: the task/);
    }
  });

  it("is a task only when it is one", async () => {
    await turn();
    const output = await refused(newTask({ title: "Real" }), "exec-1");
    const [, json = ""] = /^\[basou:handoff\] \w{64} (.*)$/m.exec(output) ?? [];
    const good = JSON.parse(json);
    const made = [
      null,
      "text",
      {},
      { ...good.input, title: "" },
      { ...good.input, title: 1 },
      { ...good.input, status: "later" },
      { ...good.input, description: null },
      { ...good.input, completed_at: "2026-12-01T10:00:00Z" },
      { ...good.input, status: "done", completed_at: "yesterday" },
    ].map((input) => ({ ...good, input }));
    made.push(
      { ...good, command: "task status", input: { task_id: "../x", new_status: "done" } },
      { ...good, command: "task status", input: { task_id: 1, new_status: "done" } },
    );
    for (const value of made) {
      const text = JSON.stringify(value);
      const hash = createHash("sha256").update(text).digest("hex");
      const said = await call("Bash", "basou task new; basou task status", {
        id: "exec-1",
        output: `[basou:handoff] ${hash} ${text}\n`,
      });
      expect(said.text, text).toContain("it does not pass the checks the command makes");
    }
    expect([await sessions(), await tasks()]).toEqual([[], []]);
  });

  it("is not handed over for a session that is in the store already", async () => {
    await newTask({ title: "Mine" })();
    const [session = ""] = await sessions();
    const id = (await tasks())[0]?.id ?? "";
    vi.stubEnv("CODEX_TOOL_CALL_ID", "exec-1");
    const ctx = { cwd: root, codexHooksFiles };
    for (const run of [
      () => doRunTaskNew({ title: "x", session }, ctx),
      () => doRunTaskStatus(id, "done", { session }, ctx),
    ]) {
      const error = await refusing(join(root, ".basou"), () => run().catch((e: unknown) => e));
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(HandedOverError);
    }
    vi.unstubAllEnvs();
  });

  it("goes only to the workspace the session is in, wherever the command ran", async () => {
    await turn();
    const other = await workspace("other");
    await register(root, other);
    const here = await call("Bash", "basou note", {
      id: "exec-1",
      output: await refused(note("here"), "exec-1"),
      fields: { cwd: "/" },
    });
    expect(here.text).toContain("Recorded note");
    const there = await call("Bash", "cd ../other && basou note", {
      id: "exec-2",
      output: await refused(note("there", other), "exec-2", other),
      fields: { cwd: other },
    });
    expect(there.text).toContain("[basou] Not recorded: the note: the command was run for another");
    expect(there.notice).toContain("was not saved");
    expect(await sessions(other)).toEqual([]);
    expect(await sessions()).toHaveLength(1);
  });

  it("is refused, and both are told, where the hook may not write", async () => {
    await turn();
    const output = await refused(note("nowhere"), "exec-1");
    const lost = async (fields: Record<string, unknown>) =>
      (await call("Bash", "basou note", { id: "exec-1", output, fields })).text;
    expect(await lost({ tool_target_is_remote: true })).toContain("on another machine");
    expect(await lost({ transcript_path: null })).toContain("could not read which folder");
    expect(await lost({ transcript_path: join(dir, "none") })).toContain("could not read which");
    await writeFile(portfolio, "workspaces: []\n");
    expect(await lost({})).toContain("registered in ~/.basou/portfolio.yaml");
    await register(root);
    const unwritable = await refusing(join(root, ".basou"), () => lost({}));
    expect(unwritable).toMatch(
      /the store could not be written \(E\w+\) \(basou:lost:capture\)\. In this turn, do not run it again and do not ask for wider access\. Say so in your final reply/,
    );
    expect(await sessions()).toEqual([]);
  });

  it("is said to be uncertain when its session was begun and holds nothing", async () => {
    await turn();
    const output = await refused(note("half"), "exec-1");
    const session = /ses_\w{26}/.exec(output)?.[0] ?? "";
    const folder = join(root, ".basou", "sessions", session);
    await mkdir(folder, { recursive: true });
    const started = {
      schema_version: EVENT_SCHEMA_VERSION,
      id: "evt_01HXABCDEF1234567890ABCDEF",
      session_id: session,
      occurred_at: at(),
      source: "local-cli",
      type: "session_started",
    };
    for (const events of [undefined, `${JSON.stringify(started)}\n`, "not json\n"]) {
      if (events !== undefined) await writeFile(join(folder, "events.jsonl"), events);
      const said = await call("Bash", "basou note", { id: "exec-1", output });
      expect(said.text).toContain(
        "[basou] Not certain: the note may or may not be recorded, because",
      );
      expect(said.text).toContain(`${session} was begun for it`);
      expect(said.text).not.toContain("basou:recorded");
    }
  });

  it("counts as recorded, each time it is read, when only closing its session failed", async () => {
    await turn();
    const done = { id: "exec-1", output: await refused(note("open"), "exec-1") };
    await call("Bash", "basou note", done);
    const [session = ""] = await sessions();
    const file = join(root, ".basou", "sessions", session, "session.yaml");
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replace("status: completed", "status: initialized"));
    expect((await readSessionYaml(basouPaths(root), session)).session.status).toBe("initialized");
    const again = await call("Bash", "basou note", done);
    expect(again.text).toContain(`[basou] Recorded the note in ${session} (basou:recorded:`);
  });

  it("is not written through a .basou that is a link, as the command would not", async () => {
    await turn();
    const output = await refused(note("elsewhere"), "exec-1");
    const real = join(dir, "moved");
    await rename(join(root, ".basou"), real);
    await symlink(real, join(root, ".basou"));
    await expect(note("direct")()).rejects.toThrow("is a symlink");
    const said = await call("Bash", "basou note", { id: "exec-1", output });
    expect(said.text).toContain(
      "Not recorded: the note: the workspace's .basou, or a folder in it",
    );
    expect(await readdir(join(real, "sessions"))).toEqual([]);
  });

  it("is not looked for behind a folder of the store that is a link", async () => {
    await turn();
    const done = { id: "exec-1", output: await refused(note("made"), "exec-1") };
    expect((await call("Bash", "basou note", done)).text).toContain("[basou] Recorded");
    const real = join(dir, "moved");
    await rename(join(root, ".basou", "sessions"), real);
    await symlink(real, join(root, ".basou", "sessions"));
    const said = await call("Bash", "basou note", done);
    expect(said.text).toContain(
      "Not recorded: the note: the workspace's .basou, or a folder in it",
    );
    expect(said.text).not.toContain("[basou] Recorded");
    await rm(join(root, ".basou", "sessions"));
    await rename(real, join(root, ".basou", "sessions"));
    const task = await refused(newTask({ title: "Linked" }), "exec-2");
    await rename(join(root, ".basou", "tasks"), real);
    await symlink(real, join(root, ".basou", "tasks"));
    const refusedToo = await call("Bash", "basou task new", { id: "exec-2", output: task });
    expect(refusedToo.text).toContain("the task: the workspace's .basou, or a folder in it");
  });

  it("is taken only from a line that runs nothing else that could have printed it", async () => {
    await turn();
    const done = { id: "exec-1", output: await refused(note("made"), "exec-1") };
    for (const other of ["npm test", "basou exec -- npm test", "./tools/cat a"]) {
      const beside = await call("Bash", `${other}; basou note`, done);
      expect(beside.text, other).toContain(
        "Not recorded: the note: the command line runs something",
      );
      expect(beside.text, other).toContain("Run only 'basou note' once more, on a line of its own");
      expect(beside.notice, other).toBeDefined();
    }
    expect(await sessions()).toEqual([]);
    expect((await call("Bash", "cat a | basou note 2>&1", done)).text).toContain("Recorded note");
  });

  it("is not taken from a file of the workspace that has basou's name", async () => {
    await turn();
    const done = { id: "exec-1", output: await refused(note("made"), "exec-1") };
    const [outside, declared] = [join(dir, "outside"), join(dir, "declared")];
    for (const folder of [root, outside, declared]) {
      await mkdir(join(folder, "cli/dist"), { recursive: true });
    }
    await symlink(root, join(dir, "link"));
    await mkdir(join(outside, "$x"));
    const manifest = await readManifest(basouPaths(root));
    const import_ = { source_roots: [".", "../declared"] };
    await writeManifest(basouPaths(root), { ...manifest, import: import_ }, { force: true });
    for (const command of [
      `${root}/cli/basou note`,
      `${root}/cli/basou --help; basou note`,
      `${declared}/cli/basou note`,
      `${dir}/link/cli/basou note`,
      `${outside}/../${root.slice(dir.length + 1)}/cli/basou note`,
      `node ${root}/cli/dist/index.js note`,
      `${root}/cli/node ${outside}/cli/dist/index.js note`,
      // Where these lie is not known.
      "./cli/basou note",
      // A folder by that name is where this process runs, too.
      "src/basou note",
      "node cli/dist/index.js note",
      `${outside}/$x/basou note`,
      `${dir}/nowhere/basou note`,
    ]) {
      const said = await call("Bash", command, done);
      expect(said.text, command).toContain(
        "Not recorded: the note: the command line runs a basou that lies in this session's workspace",
      );
      expect(said.text, command).toContain("Run only 'basou note' once more, by its name without");
      expect(said.notice, command).toBeDefined();
    }
    expect(await sessions()).toEqual([]);
    const home = process.env.HOME;
    process.env.HOME = dir;
    try {
      for (const command of [
        `${outside}/cli/basou note`,
        `node ${outside}/cli/dist/index.js note`,
        'node "$HOME/outside/cli/dist/index.js" note',
        "~/outside/cli/basou note",
      ]) {
        expect((await call("Bash", command, done)).text, command).toContain("[basou] Recorded");
      }
      expect((await call("Bash", "~/declared/cli/basou note", done)).text).toContain(
        "Not recorded",
      );
    } finally {
      process.env.HOME = home;
    }
  });

  it("goes only to a workspace that says the session's folder is its own", async () => {
    // Made in the folder itself: a link, and a setting of its git repository.
    const linking = join(dir, "linking");
    await mkdir(linking);
    await symlink(root, join(linking, "plan"));
    const pointing = join(dir, "pointing");
    await exec("git", ["init", "-q", pointing], { env: GIT_ENV });
    await exec("git", ["-C", pointing, "config", "core.worktree", root], { env: GIT_ENV });
    const run = async (cwd: string, id: string) => {
      await turn({ cwd });
      return (await call("Bash", "basou note", { id, output: await refused(note(id), id) })).text;
    };
    for (const cwd of [linking, pointing]) {
      expect(await run(cwd, `from-${cwd.length}`), cwd).toContain("that does not declare it");
    }
    expect(await sessions()).toEqual([]);
    const manifest = await readManifest(basouPaths(root));
    const declaring = [
      { ...manifest, import: { source_roots: [".", "../linking"] } },
      { ...manifest, workspace: { ...manifest.workspace, view: "../linking" } },
    ];
    for (const [at, declared] of declaring.entries()) {
      await writeManifest(basouPaths(root), declared, { force: true });
      expect(await run(linking, `declared-${at}`)).toContain("[basou] Recorded note");
    }
    expect(await run(join(root, ".git"), "elsewhere")).toContain("leads to no workspace");
  });

  it("is written only for the command that makes such a record", async () => {
    await turn();
    const output = await refused(note("from a script"), "exec-1");
    const run = (command: string) => call("Bash", command, { id: "exec-1", output });
    for (const command of ["npm test", "cat log", "echo 'basou note'", "basou review record"]) {
      const said = await run(command);
      expect(said.text, command).toContain("the command that printed it is not 'basou note'");
      expect(said.notice, command).toBeDefined();
    }
    expect(await sessions()).toEqual([]);
    const entry = join(dir, "x/@basou/cli/dist/index.js");
    await mkdir(join(entry, ".."), { recursive: true });
    const forms = [
      "if true; then LANG=C command basou note; fi",
      `cd a && node '${entry}' note <<'EOF'\nx\nEOF`,
    ];
    for (const command of forms) {
      expect((await run(command)).text, command).toContain("[basou] Recorded");
    }
  });

  it("follows the session to the workspace its newest turn is in", async () => {
    const other = await workspace("other");
    await register(root, other);
    await turn();
    await turn({ cwd: other });
    const there = await call("Bash", "basou note", {
      id: "exec-1",
      output: await refused(note("there", other), "exec-1", other),
    });
    expect(there.text).toContain("[basou] Recorded note");
    expect([await sessions(), await sessions(other)].map((all) => all.length)).toEqual([0, 1]);
  });

  it("is not missed when the note it made quotes the line", async () => {
    await turn();
    const printed = vi.mocked(console.log);
    printed.mockClear();
    await doRunNote("Read the [basou:handoff] line", { json: true }, { cwd: root });
    const output = `${printed.mock.calls.flat().join("\n")}\n`;
    expect(output).toContain("[basou:handoff]");
    expect((await call("Bash", 'basou note --json "Read the line"', { output })).raw).toBe("");
  });

  it("must be whole, and printed by the call itself", async () => {
    await turn();
    const output = await refused(note("the original text"), "exec-1");
    const changed = output.replace("original", "replaced");
    const at = output.indexOf("[basou:handoff]");
    const cut = `${output.slice(0, at + 40)}...tokens truncated...\n`;
    const gone = `${output.slice(0, 60)}...tokens truncated...\n`;
    for (const broken of [changed, cut, gone]) {
      const said = await call("Bash", "basou note", { id: "exec-1", output: broken });
      expect(said.text).toContain("did not reach basou's hook whole");
      expect(said.text).toContain("and nothing that is already recorded");
      expect(said.notice).toBeDefined();
    }
    const other = await call("Bash", "basou note", {
      id: "exec-1",
      output: `[basou:handoff] ${createHash("sha256").update("{}").digest("hex")} {}\n`,
    });
    expect(other.text).toContain("from another version of basou than the hook's");
    // Shown again by another call, and the tag in a file that was searched.
    expect((await call("Bash", "cat log", { output })).raw).toBe("");
    expect((await call("Bash", "rg handoff", { output: "a: [basou:handoff] x" })).raw).toBe("");
    expect(await sessions()).toEqual([]);
  });

  it("is written where the reminders are silent", async () => {
    await turn({ approval_policy: { granular: {} } });
    const first = await call("Bash", "basou note", {
      id: "exec-1",
      output: await refused(note("granular"), "exec-1"),
    });
    const second = await call("Bash", "basou note", {
      id: "exec-2",
      output: await refused(note("a subagent"), "exec-2"),
      fields: { agent_id: "a1" },
    });
    for (const { text } of [first, second]) expect(text).toMatch(/^\[basou\] Recorded note .*\.$/);
  });

  it("is printed for Codex alone, and only when the system refused the write", async () => {
    vi.stubEnv("CODEX_TOOL_CALL_ID", "");
    await expect(refusing(join(root, ".basou"), note("x y"))).rejects.toThrow(
      /^Failed to acquire lock$/,
    );
    vi.stubEnv("CODEX_TOOL_CALL_ID", "exec-1");
    await expect(refusing(join(root, ".basou"), note("list"))).rejects.toThrow(/no 'list' sub/);
    await note("allowed")();
    expect(await sessions()).toHaveLength(1);
    // And only where the hook that takes it is registered.
    codexHooksFiles = [join(dir, "none.json")];
    await expect(refusing(join(root, ".basou"), note("x y"))).rejects.toThrow(
      /^Failed to acquire lock$/,
    );
    vi.unstubAllEnvs();
  });
});

describe("the reminder beside a Codex tool's result", () => {
  const patch = (...names: string[]) =>
    call("apply_patch", "", { files: names.map((name) => join(root, name)) });

  it("asks once in the turn, opens with its lead and ends with its rules", async () => {
    await turn();
    expect((await call("Bash", "ls")).raw).toBe("");
    const said = await patch("a", "b");
    expect(said.text).toMatch(/^\[basou:reminder\] This note was added by basou's PostToolUse/);
    expect(said.text).toMatch(/If this reminder itself comes twice, act on it once\.$/);
    expect(Object.keys(JSON.parse(said.raw))).toEqual(["hookSpecificOutput"]);
    expect((await patch("c", "d")).raw).toBe("");
  });

  it("asks for a review only with --require-review", async () => {
    await turn();
    await patch("a", "b");
    expect((await call("Bash", "git push")).raw).toBe("");
    const said = await call("Bash", "git push", {}, { requireReview: true });
    expect(said.text).toContain("basou:review-reminded:exec-");
  });

  it("asks by the threshold it is registered with", async () => {
    await turn();
    const files = [join(root, "a"), join(root, "b")];
    expect((await call("apply_patch", "", { files }, { minEdits: 3 })).raw).toBe("");
    const more = { files: [join(root, "c")] };
    expect((await call("apply_patch", "", more, { minEdits: 3 })).text).toContain("edited 3 files");
  });

  it("asks at the first call for what earlier turns left, however long that call's output", async () => {
    await turn();
    await add("event_msg", {
      type: "item_completed",
      item: {
        type: "FileChange",
        id: "exec-p",
        status: "completed",
        changes: { [join(root, "a")]: { type: "update" }, [join(root, "b")]: { type: "update" } },
      },
    });
    await turn();
    await add("response_item", { type: "reasoning", text: "x".repeat(300_000) });
    expect((await call("Bash", "ls")).text).toContain("basou:capture-reminded");
    await add("response_item", { type: "reasoning", text: "x".repeat(300_000) });
    expect((await call("Bash", "ls")).raw).toBe("");
  });

  it("is silent where nobody would act on it or be free to", async () => {
    const speaks = async (
      context: Record<string, unknown>,
      fields: Record<string, unknown> = {},
    ): Promise<boolean> => {
      await writeFile(rollout, "");
      await add("session_meta", { id: "session", cwd: root, source: "vscode" });
      await turn(context);
      const files = [join(root, "a"), join(root, "b")];
      return (await call("apply_patch", "", { files, fields })).raw !== "";
    };
    expect(await speaks({})).toBe(true);
    expect(await speaks({ approval_policy: "never" })).toBe(true);
    for (const approval_policy of ["untrusted", "on-failure", { granular: {} }, undefined]) {
      expect(await speaks({ approval_policy }), String(approval_policy)).toBe(false);
    }
    expect(await speaks({}, { agent_id: "a1" })).toBe(false);
    expect(await speaks({}, { transcript_path: null })).toBe(false);
    expect(await speaks({}, { tool_target_is_remote: true })).toBe(false);
    expect(await speaks({}, { cwd: "/" })).toBe(true);
    expect(await speaks({ cwd: dir })).toBe(false);
    await writeFile(portfolio, "workspaces: []\n");
    expect(await speaks({})).toBe(false);
    await register(root);
    await writeFile(rollout, "");
    await add("session_meta", { id: "session", cwd: root, source: { subagent: "review" } });
    await turn();
    expect((await patch("a", "b")).raw).toBe("");
  });

  it("finds files written through the shell at the next git command", async () => {
    await recordSessionBaseline({
      observationsDir: basouPaths(root).observations,
      repoRoots: [root],
      externalId: "session",
      nowIso: at(),
    });
    await turn();
    expect((await call("Bash", "ls")).raw).toBe("");
    for (const name of ["a", "b", "c"]) await writeFile(join(root, name), "x");
    expect((await call("Bash", "echo x > a")).raw).toBe("");
    const said = await call("Bash", "git status");
    expect(said.text).toMatch(/git shows \d+ files changed/);
    expect(said.text).not.toContain("edited");
    expect(said.text).not.toContain("An earlier turn");
    // The next turn adds nothing to what that covered.
    await turn();
    expect((await call("Bash", "git status")).raw).toBe("");
  });

  it("hands over changed protocols at the turn's first call, and leaves a set that is too long", async () => {
    const source = join(dir, "rules.md");
    const config = join(dir, "protocols.yaml");
    await writeFile(config, `protocols:\n  - source: ${source}\n    title: Rules\n`);
    const sync = async (rules: string) => {
      await writeFile(source, rules);
      // The stamp must be later than the session's first record.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await doRunProtocolSync({ config, target: protocols });
    };
    await turn();
    await sync("Write it down.\n");
    const first = await call("Bash", "ls");
    expect(first.text).toContain("Write it down.");
    expect(first.text).not.toContain("How to record here");
    expect((await call("Bash", "ls")).raw).toBe("");
    await sync(`Write all of it down. ${"word ".repeat(6000)}\n`);
    await patch("a", "b");
    await turn();
    // What is owed still comes; the long set waits for the next message.
    await patch("c", "d");
    await turn();
    expect((await call("Bash", "ls")).text).not.toContain("Write all of it");
    await turn();
    const whole = await message();
    expect(whole).toContain("Write all of it down.");
    expect(whole.match(/word /g)?.length).toBeGreaterThan(5900);
  });

  it("reads what a long session recorded before the part it reads", async () => {
    await turn();
    await call("Bash", "basou note x", {
      output: "Recorded note evt_01HXABCDEF1234567890ABCDEF in a",
    });
    const filler = JSON.stringify({
      timestamp: at(),
      type: "response_item",
      payload: { type: "reasoning", text: "x".repeat(100_000) },
    });
    await appendFile(rollout, `${filler}\n`.repeat(90));
    await turn();
    expect((await patch("a", "b")).raw).toBe("");
  });

  it("never fails the session", async () => {
    const write = vi.fn();
    for (const payload of ["", "x", "[]", "{}", '{"tool_use_id":1}', '{"tool_use_id":"a"}']) {
      await runHookPostToolUse({ codex: true }, { readStdin: async () => payload, write });
    }
    await writeFile(rollout, '{"type":"event_msg","payload":{"type":"task_sta');
    expect(write).not.toHaveBeenCalled();
    expect((await patch("a", "b")).raw).toBe("");
  });

  it("leaves nothing for the next message to ask for twice", async () => {
    await turn();
    await patch("a", "b");
    const unasked = await readFile(rollout, "utf8");
    await call("Bash", "git push", {}, { requireReview: true });
    await turn();
    const next = await message();
    expect(next).toContain("basou:capture-reminded");
    expect(next).not.toContain("recorded no review");
    // The same push, had this hook not asked for its review.
    await writeFile(rollout, unasked);
    await call("Bash", "git push");
    await turn();
    expect(await message()).toContain("recorded no review");
  });
});

describe("hook install codex --stop --while-working", () => {
  const cliEntry = "/opt/node_modules/@basou/cli/dist/index.js";
  let hooks: string;
  let codexConfig: string;

  beforeEach(() => {
    hooks = join(dir, "hooks.json");
    codexConfig = join(dir, "config.toml");
  });

  /** What a command printed, run on this test's files. */
  const said = async (run: (options: HookInstallOptions) => Promise<void>, options = {}) => {
    const log = vi.mocked(console.log);
    log.mockClear();
    await run({ hooks, codexConfig, codexFace: join(dir, "face.md"), ...options });
    return log.mock.calls.flat().join("\n");
  };
  const install = (options: HookInstallOptions) =>
    said((all) => doRunCodexHookInstall(all, { resolveCliEntry: () => cliEntry }), options);
  const events = async () => Object.keys(JSON.parse(await readFile(hooks, "utf8")).hooks);
  const three = ["SessionStart", "Stop", "UserPromptSubmit"];

  it("registers the hook only when asked, with the gates of the others", async () => {
    await install({ stop: true, requireReview: true, minEdits: 4 });
    const without = await readFile(hooks, "utf8");
    expect(await events()).toEqual(three);

    const added = await install({
      stop: true,
      whileWorking: true,
      requireReview: true,
      minEdits: 4,
    });
    expect(added).toContain("Installed the basou Codex PostToolUse hook (capture + review)");
    expect(added).toContain("Codex trust (PostToolUse hook): not yet trusted");
    const text = await readFile(hooks, "utf8");
    expect(text).toContain("hook post-tool-use --codex --require-review --min-edits 4 2>/dev/null");
    expect(await events()).toEqual([...three, "PostToolUse"]);
    await install({});
    expect(await readFile(hooks, "utf8")).toBe(text);

    const dropped = await install({ stop: true, requireReview: true, minEdits: 4 });
    expect(dropped).toContain("Removed the basou Codex PostToolUse hook from");
    expect(dropped).toContain(
      "had --while-working, which this install was not given. Run 'basou hook install codex --stop --while-working --require-review --min-edits 4' to have that too.",
    );
    expect(await readFile(hooks, "utf8")).toBe(without);
  });

  it("is no option of the install for Claude Code", async () => {
    const settings = join(dir, "settings.json");
    await expect(
      doRunHookInstall({ settings, whileWorking: true }, { resolveCliEntry: () => cliEntry }),
    ).rejects.toThrow("--while-working is for codex.");
    await expect(readFile(settings)).rejects.toThrow();
  });

  it("is offered by status where no other reminder is registered either", async () => {
    await install({});
    expect(await said(doRunCodexHookStatus)).toContain(
      "basou Codex PostToolUse hook: not registered (optional). 'basou hook install codex --stop --while-working' registers it",
    );
  });

  it("needs --stop, and --dry-run writes nothing", async () => {
    await expect(install({ whileWorking: true })).rejects.toThrow("adds to what --stop registers");
    const preview = await install({ stop: true, whileWorking: true, dryRun: true });
    expect(preview).toContain("[dry-run] Would install the basou Codex PostToolUse hook");
    await expect(readFile(hooks)).rejects.toThrow();
  });

  it("is reported by status, with Codex's trust, and removed by uninstall", async () => {
    const status = () => said(doRunCodexHookStatus);
    await install({ stop: true, requireReview: true });
    expect(await status()).toContain(
      "basou Codex PostToolUse hook: not registered (optional). 'basou hook install codex --stop --while-working --require-review' registers it",
    );
    await install({ stop: true, whileWorking: true });
    const registered = JSON.parse(await readFile(hooks, "utf8"));
    const [group] = registered.hooks.PostToolUse;
    // Worked out apart from basou's code, by the rule that gives the value Codex
    // itself wrote when a hook of this form was trusted in its app.
    const hash = "sha256:8a201c3793c2339f4c4fc94a0716a35cd2f8659ec6a888f9fdce434c460ea872";
    await writeFile(
      codexConfig,
      `[hooks.state."${hooks}:post_tool_use:0:0"]\ntrusted_hash = "${hash}"\n`,
    );
    const good = await status();
    expect(good).toContain("basou Codex PostToolUse hook: registered in");
    expect(good).toContain("Codex trust (PostToolUse hook): trusted by Codex.");
    expect(good).not.toContain("not as basou writes it");

    group.matcher = ".*";
    registered.hooks.PostToolUse.push({
      hooks: [{ type: "command", command: `node '${cliEntry}' hook post-tool-use` }],
    });
    await writeFile(hooks, JSON.stringify(registered));
    const changed = await status();
    expect(changed).toContain("'basou hook install codex --stop --while-working' puts it right.");
    expect(changed).toContain("does not match what basou computes");
    expect(changed).toContain("also holds basou's PostToolUse hook for Claude Code");

    expect(await said(doRunCodexHookUninstall)).toContain(
      "Removed the basou Codex PostToolUse hook from hooks.json.",
    );
    const left = JSON.parse(await readFile(hooks, "utf8"));
    expect(Object.keys(left.hooks)).toEqual(["PostToolUse"]);
    expect(left.hooks.PostToolUse).toHaveLength(1);
  });
});
