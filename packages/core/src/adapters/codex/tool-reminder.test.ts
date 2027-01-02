import { describe, expect, it } from "vitest";
import {
  basouFilesOf,
  CAPTURE_REMINDER_MARK,
  runsBasou,
  runsBasouAlone,
} from "../claude-code/stop-hook.js";
import { CODEX_REMINDER_LEAD, evaluateCodexStopHook } from "./stop-hook.js";
import {
  bearsOnCodexReminder,
  CAPTURE_ASKED_MARK,
  CODEX_TOOL_REMINDER_LEAD,
  type CodexToolCall,
  capturesLostIn,
  codexTurnContext,
  evaluateCodexToolReminder,
  isCodexWorkCall,
  isFirstCodexCallOfTurn,
  isInternalCodexSession,
  renderNotRecorded,
  renderRecorded,
} from "./tool-reminder.js";

/** What a refused note prints, and what the hook says when it cannot record it either. */
const SES = "ses_01KEXAMP1E0000000000000000";
const HANDED = `Not recorded yet: ...\n[basou:handoff] x {"version":1,"command":"note","input":"n","session":"${SES}"}`;
const NOT_MADE = renderNotRecorded("capture", "the note: it was refused", "Leave it.");

type Rec = Record<string, unknown>;

/** A Codex session as its rollout records it, one call at a time. */
class Session {
  readonly records: Rec[] = [];
  private clock = Date.parse("2026-12-01T00:00:00.000Z");
  private ids = 0;

  private push(type: string, payload: Rec): void {
    this.clock += 1000;
    this.records.push({ timestamp: new Date(this.clock).toISOString(), type, payload });
  }

  get now(): string {
    return new Date(this.clock).toISOString();
  }

  turn(): this {
    this.push("event_msg", { type: "task_started", turn_id: `t${++this.ids}` });
    this.push("turn_context", { cwd: "/w", approval_policy: "on-request" });
    return this;
  }

  /** What a hook handed over, as Codex records it. */
  note(text: string): this {
    this.push("response_item", {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text }],
    });
    return this;
  }

  /** A script; `inside` is what ran before its output was recorded. */
  script(input: string, inside: () => void): string {
    const id = `call_${++this.ids}`;
    this.push("response_item", { type: "custom_tool_call", name: "exec", call_id: id, input });
    inside();
    this.push("response_item", { type: "custom_tool_call_output", call_id: id, output: "" });
    return id;
  }

  /** A command Codex ran as a call of its own, whose id the command then has. */
  direct(command: string): CodexToolCall {
    const id = `call_${++this.ids}`;
    const args = JSON.stringify({ cmd: command });
    const input = { type: "function_call", name: "exec_command", call_id: id, arguments: args };
    this.push("response_item", input);
    const call = this.ran(command, "", 0, id);
    this.push("response_item", { type: "function_call_output", call_id: id, output: "" });
    return call;
  }

  ran(command: string, output = "", exitCode = 0, id = `exec-${++this.ids}`): CodexToolCall {
    this.push("event_msg", {
      type: "item_completed",
      item: {
        type: "CommandExecution",
        id,
        command: ["/bin/zsh", "-lc", command],
        status: exitCode === 0 ? "completed" : "failed",
        exit_code: exitCode,
        aggregated_output: output,
      },
    });
    return { id, name: "Bash", input: { command }, response: output };
  }

  patched(...paths: string[]): CodexToolCall {
    const id = `exec-${++this.ids}`;
    const changes = Object.fromEntries(paths.map((path) => [path, { type: "update" }]));
    this.push("event_msg", {
      type: "item_completed",
      item: { type: "FileChange", id, status: "completed", changes },
    });
    return { id, name: "apply_patch", input: {}, response: "Done" };
  }

  /** A command in a script of its own, which is how Codex runs most. */
  exec(command: string, output = "", exitCode = 0): CodexToolCall {
    let call: CodexToolCall | undefined;
    this.script(`await tools.exec_command({ cmd: ${JSON.stringify(command)} })`, () => {
      call = this.ran(command, output, exitCode);
    });
    return call as CodexToolCall;
  }

  patch(...paths: string[]): CodexToolCall {
    let call: CodexToolCall | undefined;
    this.script("await tools.apply_patch(p)", () => {
      call = this.patched(...paths);
    });
    return call as CodexToolCall;
  }

  /** What the hook after `call` would hand over; recorded, as Codex does. */
  tool(call: CodexToolCall, extra: Partial<Parameters<typeof evaluateCodexToolReminder>[0]> = {}) {
    const said = evaluateCodexToolReminder({ records: this.records, call, ...extra });
    if (said.capture !== null || said.review !== null) {
      this.note([CODEX_TOOL_REMINDER_LEAD, said.capture, said.review].filter(Boolean).join("\n\n"));
    }
    return { capture: said.capture !== null, review: said.review !== null, text: said };
  }

  /** What the reminder with the next message would hold; recorded, as Codex does. */
  message() {
    const verdict = evaluateCodexStopHook({
      records: this.records,
      stopHookActive: false,
      forNextMessage: true,
    });
    const capture = verdict.kind === "nudge" ? verdict.additionalContext : null;
    const review = verdict.review.fires ? verdict.review.additionalContext : null;
    if (capture !== null || review !== null) {
      this.note([CODEX_REMINDER_LEAD, capture, review].filter(Boolean).join("\n\n"));
    }
    return { capture: capture !== null, review: review !== null };
  }
}

const NOTE = "basou note <<'EOF'\nnext\nEOF";
const NOTED = "Recorded note evt_01HXABCDEF1234567890ABCDEF in abc123 (completed)\n";
const silent = { capture: false, review: false };

describe("evaluateCodexToolReminder: capture", () => {
  it("asks once in a turn, at the call that reaches the bar, and the next message asks again", () => {
    const s = new Session().turn();
    expect(s.tool(s.patch("/w/a"))).toMatchObject(silent);
    const second = s.tool(s.patch("/w/b"));
    expect(second).toMatchObject({ capture: true, review: false });
    expect(second.text.capture).toContain("edited 2 files");
    expect(second.text.capture).toContain(CAPTURE_ASKED_MARK);
    expect(second.text.capture).not.toContain(CAPTURE_REMINDER_MARK);
    expect(s.tool(s.patch("/w/c", "/w/d", "/w/e"))).toMatchObject(silent);
    // The agent recorded nothing: the next message asks once more, then no more.
    s.turn();
    expect(s.message().capture).toBe(true);
    expect(s.tool(s.exec("ls"))).toMatchObject(silent);
    s.turn();
    expect(s.message().capture).toBe(false);
  });

  it("counts a file once however often it was edited", () => {
    const s = new Session().turn();
    s.patch("/w/a");
    const text = s.tool(s.patch("/w/a")).text.capture;
    expect(text).toContain("edited 1 file ");
  });

  it("asks at the first call of a turn for what earlier turns left, in the other reminder's name", () => {
    const s = new Session().turn();
    s.patch("/w/a", "/w/b");
    s.turn();
    const first = s.tool(s.exec("ls"));
    expect(first.capture).toBe(true);
    expect(first.text.capture).toContain(CAPTURE_REMINDER_MARK);
    expect(s.tool(s.exec("ls"))).toMatchObject(silent);
    // It stood in for the reminder with a message, so that one does not follow.
    s.turn();
    expect(s.message().capture).toBe(false);
    expect(s.tool(s.exec("ls"))).toMatchObject(silent);
  });

  it("says nothing at the first call when the message was given the reminder", () => {
    const s = new Session().turn();
    s.patch("/w/a", "/w/b");
    s.turn();
    expect(s.message().capture).toBe(true);
    expect(s.tool(s.exec("ls"))).toMatchObject(silent);
    expect(s.tool(s.patch("/w/c", "/w/d"))).toMatchObject(silent);
  });

  it("does not ask again in later turns that add nothing, and does after more work", () => {
    const s = new Session().turn();
    expect(s.tool(s.patch("/w/a", "/w/b")).capture).toBe(true);
    s.turn();
    expect(s.tool(s.exec("ls"))).toMatchObject(silent);
    expect(s.tool(s.patch("/w/a")).capture).toBe(false);
    expect(s.tool(s.patch("/w/c")).capture).toBe(true);
  });

  it("is settled by a record made, and by one the hook made", () => {
    const made = new Session().turn();
    made.exec(NOTE, NOTED);
    expect(made.tool(made.patch("/w/a", "/w/b"))).toMatchObject(silent);

    const handed = new Session().turn();
    const refused = handed.exec(NOTE, "[basou:handoff] x {}", 1);
    expect(
      handed.tool(handed.patch("/w/a", "/w/b"), { recorded: new Set(["capture"]) }),
    ).toMatchObject(silent);
    handed.note(renderRecorded("capture", "note evt_1", "ses_1"));
    expect(handed.tool(handed.patch("/w/c", "/w/d"))).toMatchObject(silent);
    expect(refused.name).toBe("Bash");
  });

  it("is settled for the next message too by what the hook recorded", () => {
    // The script passes its command in a variable, which that reading cannot see.
    const next = (...recorded: Array<"capture" | "review">) => {
      const s = new Session().turn();
      s.patch("/w/a", "/w/b");
      s.exec("git push");
      s.script("const cmd = text; await tools.exec_command({ cmd })", () => {
        s.ran(NOTE, "[basou:handoff] x {}", 1);
        for (const kind of recorded) s.note(renderRecorded(kind, "it", "ses_1"));
      });
      s.turn();
      return s.message();
    };
    expect(next()).toEqual({ capture: true, review: true });
    expect(next("capture")).toEqual({ capture: false, review: true });
    expect(next("review")).toEqual({ capture: true, review: false });
    // Said by anyone but a hook, it settles nothing.
    const quoted = new Session().turn();
    quoted.patch("/w/a", "/w/b");
    quoted.exec("cat log", renderRecorded("capture", "it", "ses_1"));
    quoted.turn();
    expect(quoted.message().capture).toBe(true);
  });

  it("is not settled by a record of the other kind, nor by output that only quotes one", () => {
    const s = new Session().turn();
    s.note(renderRecorded("review", "review evt_1", "ses_1"));
    s.exec("cat log.txt", renderRecorded("capture", "note evt_1", "ses_1") + NOTED);
    expect(s.tool(s.patch("/w/a", "/w/b")).capture).toBe(true);
  });

  it("says that the session edited the files as long as git shows no more than that", () => {
    const s = new Session().turn();
    const call = s.patch("/w/a", "/w/b");
    const observedFiles = ["/w/a", "/w/b"].map((path) => ({ path, firstSeenAt: s.now }));
    expect(s.tool(call, { observedFiles }).text.capture).toContain("edited 2 files");
  });

  it("takes the threshold it is given", () => {
    const s = new Session().turn();
    expect(s.tool(s.patch("/w/a", "/w/b"), { minEdits: 3 })).toMatchObject(silent);
    expect(s.tool(s.patch("/w/c"), { minEdits: 3 }).capture).toBe(true);
  });

  it("goes by a command's status where its exit code is not recorded", () => {
    const owes = (status: string): boolean => {
      const s = new Session().turn();
      s.exec(NOTE);
      for (const { payload } of s.records) {
        const item = (payload as { item?: Rec }).item;
        if (item !== undefined) Object.assign(item, { exit_code: undefined, status });
      }
      return s.tool(s.patch("/w/a", "/w/b")).capture;
    };
    expect(owes("completed")).toBe(false);
    expect(owes("failed")).toBe(true);
  });

  it("goes by what the command printed, and by its exit code only when it printed nothing", () => {
    const owes = (command: string, output: string, exitCode = 0): boolean => {
      const s = new Session().turn();
      s.exec(command, output, exitCode);
      return s.tool(s.patch("/w/a", "/w/b")).capture;
    };
    const quiet = NOTE.replace("<<", "> /dev/null <<");
    expect(owes(quiet, "")).toBe(false);
    expect(owes(quiet, "", 1)).toBe(true);
    expect(owes(`${NOTE}\nfalse`, NOTED, 1)).toBe(false);
    const refused = "Not recorded yet: ...\n[basou:handoff] x";
    expect(owes(`${NOTE}\ntrue`, `${refused} {}`)).toBe(true);
    // The record's own text, in the line that hands it over, is no such output.
    expect(owes(NOTE, `${refused} {"input":"Captured 2 decisions in the talk"}`, 1)).toBe(true);
    expect(owes(`${NOTE}\n${NOTE}`, `${refused} {"input":"a"}\n${NOTED}`, 1)).toBe(false);
    expect(owes("basou note --help", "Usage: basou note [options] [text]")).toBe(true);
  });

  it("asks once more in the next turn after a failed try, and then not for the same work", () => {
    const s = new Session().turn();
    expect(s.tool(s.patch("/w/a", "/w/b")).capture).toBe(true);
    s.exec(NOTE, HANDED, 1);
    s.note(NOT_MADE);
    expect(s.tool(s.exec("git status"))).toMatchObject(silent);
    s.turn();
    const again = s.tool(s.exec("ls"));
    expect(again.text.capture).toContain(CAPTURE_REMINDER_MARK);
    // What the agent was told then is still before it, and speaks against a try.
    expect(again.text.capture).toMatch(/An earlier turn of this session .* was NOT saved/);
    expect(again.text.capture).toContain("held for that turn only");
    s.exec(NOTE, "Failed to acquire lock", 1);
    s.turn();
    expect(s.tool(s.exec("ls"))).toMatchObject(silent);
  });

  it("asks once more only once, also when it asks for new work at the same time", () => {
    const s = new Session().turn();
    s.tool(s.patch("/w/a", "/w/b"));
    s.exec(NOTE, HANDED, 1);
    s.note(NOT_MADE).turn();
    const again = s.tool(s.patch("/w/c", "/w/d")).text.capture;
    expect(again).toContain(CAPTURE_ASKED_MARK);
    expect(again).toContain("was NOT saved");
    s.exec(NOTE, HANDED, 1);
    s.note(NOT_MADE).turn();
    expect(s.tool(s.exec("ls"))).toMatchObject(silent);
    const fresh = s.tool(s.patch("/w/e", "/w/f")).text.capture;
    expect(fresh).toContain(CAPTURE_ASKED_MARK);
    expect(fresh).not.toContain("An earlier turn");
  });

  it("says how to look first where nothing says what became of a record handed over", () => {
    const next = (...said: string[]): string => {
      const s = new Session().turn();
      s.tool(s.patch("/w/a", "/w/b"));
      s.exec(
        NOTE,
        [HANDED, HANDED.replaceAll("0000", "1111")].slice(0, said.length || 1).join("\n"),
        1,
      );
      for (const text of said) if (text !== "") s.note(text);
      s.turn();
      return s.tool(s.exec("ls")).text.capture ?? "";
    };
    // The hook ran out of time, perhaps with the record made.
    const unsure = next();
    expect(unsure).toContain(
      `nothing says whether it was saved. Look before you record it again: 'basou session show ${SES}'`,
    );
    expect(unsure).not.toContain("NOT saved");
    expect(next("", NOT_MADE)).toContain("nothing says whether it was saved");
    expect(next(NOT_MADE, NOT_MADE)).toContain("was NOT saved");
    expect(next("", renderRecorded("capture", "note evt_1", SES))).toBe("");
  });

  it("says nothing of an earlier record where a command only failed", () => {
    const next = (command: string, output = "", exitCode = 1): string | null => {
      const s = new Session().turn();
      s.tool(s.patch("/w/a", "/w/b"));
      s.exec(command, output, exitCode);
      s.turn();
      return s.tool(s.exec("ls")).text.capture;
    };
    for (const command of [
      "false && basou note x",
      "basou note --help; false",
      "basou note x > /dev/null; false",
    ]) {
      expect(next(command), command).toContain(CAPTURE_REMINDER_MARK);
      expect(next(command), command).not.toContain("An earlier turn");
    }
    // What was handed over is a task, which settles nothing and is told by itself.
    const task = HANDED.replace('"note"', '"task new"');
    expect(next("basou note --help; basou task new x", task)).not.toContain("An earlier turn");
    // No try at all: the title of a task that holds the command.
    expect(next("basou task new --title 'todo; basou note x'")).toBeNull();
  });

  it("takes for a lost record only what the hook said of one", () => {
    expect(capturesLostIn(`${NOT_MADE}\n\n${NOT_MADE}`)).toBe(2);
    expect(capturesLostIn(renderNotRecorded("task", "the task: no", "Leave it."))).toBe(0);
    expect(capturesLostIn("The docs name the mark (basou:lost:capture).")).toBe(0);
  });

  it("leaves a record that was lost to the next turn's first call, however it was run", () => {
    for (const command of [NOTE, NOTE.replace("basou", "LANG=C basou"), "sh record.sh"]) {
      const s = new Session().turn();
      s.tool(s.patch("/w/a", "/w/b"));
      s.exec(command, HANDED, 1);
      s.note(NOT_MADE).turn();
      expect(s.message(), command).toMatchObject({ capture: false });
      expect(s.tool(s.exec("ls")).text.capture, command).toContain("was NOT saved");
    }
  });

  it("says that a record was lost only where an earlier turn tried one", () => {
    const LOST = "was NOT saved";
    const s = new Session().turn();
    s.exec(NOTE, HANDED, 1);
    s.note(NOT_MADE);
    const same = s.tool(s.patch("/w/a", "/w/b")).text.capture;
    expect(same).toContain(CAPTURE_ASKED_MARK);
    expect(same).not.toContain(LOST);
    const untried = new Session().turn();
    untried.patch("/w/a", "/w/b");
    untried.turn();
    const first = untried.tool(untried.exec("ls")).text.capture;
    expect(first).toContain(CAPTURE_REMINDER_MARK);
    expect(first).not.toContain(LOST);
  });

  it("takes a record handed over in vain for a try, whatever the line exits with", () => {
    const asksAgain = (command: string, output: string): boolean => {
      const s = new Session().turn();
      s.tool(s.patch("/w/a", "/w/b"));
      s.exec(command, output);
      s.turn();
      return s.tool(s.exec("ls")).capture;
    };
    expect(asksAgain(`${NOTE}\ntrue`, HANDED)).toBe(true);
    expect(asksAgain("basou note --help", "Usage: basou note [options] [text]")).toBe(false);
  });

  it("asks that once whatever command the turns begin with, and again only for new work", () => {
    const s = new Session().turn();
    expect(s.tool(s.patch("/w/a", "/w/b")).capture).toBe(true);
    const asked = [];
    for (let turn = 0; turn < 4; turn += 1) {
      s.exec(NOTE, "Failed to acquire lock", 1);
      s.turn();
      asked.push(s.tool(s.exec("git status")).capture);
    }
    expect(asked).toEqual([true, false, false, false]);
    expect(s.tool(s.patch("/w/c", "/w/d")).text.capture).toContain(CAPTURE_ASKED_MARK);
  });

  it("counts files git shows, without saying that the session edited them", () => {
    const s = new Session().turn();
    const call = s.exec("git status");
    const observedFiles = ["/w/a", "/w/b", "/w/c"].map((path) => ({ path, firstSeenAt: s.now }));
    const said = s.tool(call, { observedFiles });
    expect(said).toMatchObject({ capture: true, review: false });
    expect(said.text.capture).toContain("git shows 3 files changed");
    expect(said.text.capture).not.toContain("edited");
    // In a later turn: the same files, and two that changed before the session
    // called a tool again, which is somebody else's work. Then two of its own.
    const theirs = ["/w/d", "/w/e"].map((path) => ({ path, firstSeenAt: s.now }));
    s.turn();
    const next = s.exec("git diff");
    expect(s.tool(next, { observedFiles: [...observedFiles, ...theirs] })).toMatchObject(silent);
    const own = theirs.map(({ path }) => ({ path, firstSeenAt: s.now }));
    expect(s.tool(next, { observedFiles: [...observedFiles, ...own] }).capture).toBe(true);
  });

  it("reads the answer a question just got from the payload, and only a free-form one counts", () => {
    const ask = (answer: string[] | undefined): boolean => {
      const s = new Session().turn();
      const input = {
        questions: [{ id: "q", question: "Which?", options: [{ label: "A" }, { label: "B" }] }],
      };
      const response = JSON.stringify({
        answers: answer === undefined ? {} : { q: { answers: answer } },
      });
      const said = s.tool({ id: "call_q", name: "request_user_input", input, response });
      expect(JSON.stringify(said.text)).not.toContain("neither");
      return said.capture;
    };
    const s = new Session().turn();
    const answers = JSON.stringify({ answers: { q: { answers: ["neither"] } } });
    const question = { questions: [{ id: "q", question: "Which?", options: [{ label: "A" }] }] };
    const call = { name: "request_user_input", call_id: "call_q" };
    const args = JSON.stringify(question);
    s.records.push(
      { type: "response_item", payload: { type: "function_call", ...call, arguments: args } },
      {
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call_q", output: answers },
      },
    );
    const recorded = { id: "call_q", name: "request_user_input", input: question };
    expect(s.tool({ ...recorded, response: answers }).text.capture).toContain("answered 1 open");

    expect(ask(["neither, use C"])).toBe(true);
    expect(ask(["A"])).toBe(false);
    expect(ask(undefined)).toBe(false);
  });

  it("counts a call the rollout does not hold yet", () => {
    const s = new Session().turn();
    s.exec("ls");
    const input = { command: "*** Begin Patch\n*** Add File: a\n+x\n*** Update File: b\n@@\n" };
    const call = { id: "exec-new", name: "apply_patch", input, response: "Done" };
    expect(evaluateCodexToolReminder({ records: s.records, call }).capture).not.toBeNull();
  });

  it("says nothing where commands ran that the rollout does not record as such", () => {
    const s = new Session().turn();
    s.patch("/w/a", "/w/b");
    s.script("await tools.exec_command({ cmd: 'ls' })", () => undefined);
    const call = { id: "exec-9", name: "Bash", input: { command: "git push" }, response: "" };
    expect(s.tool(call)).toMatchObject(silent);
  });
});

describe("evaluateCodexToolReminder: review", () => {
  it("asks beside the push, once per ship, and the next message does not ask again", () => {
    const s = new Session().turn();
    s.tool(s.patch("/w/a", "/w/b"));
    const push = s.exec("git push");
    const said = s.tool(push);
    expect(said).toMatchObject({ capture: false, review: true });
    expect(said.text.review).toContain(`basou:review-reminded:${push.id}, basou:review-reminded:`);
    expect(s.tool(s.exec("git status"))).toMatchObject(silent);
    s.turn();
    expect(s.message().review).toBe(false);
  });

  it("tells apart the ships of one script, which the next message cannot", () => {
    const both = "await tools.exec_command({ cmd: 'git push' }); await tools.apply_patch(p)";
    const s = new Session().turn();
    s.script(both, () => {
      s.patched("/w/a", "/w/b");
      expect(s.tool(s.ran("git push")).review).toBe(true);
      s.patched("/w/c", "/w/d");
      expect(s.tool(s.ran("git push")).review).toBe(true);
      expect(s.tool(s.ran("git status")).review).toBe(false);
    });
    s.turn();
    expect(s.message().review).toBe(false);
    // Without the marks the next message does ask: it can read these pushes.
    const unasked = new Session().turn();
    unasked.script(both, () => {
      unasked.patched("/w/a", "/w/b");
      unasked.ran("git push");
    });
    unasked.turn();
    expect(unasked.message().review).toBe(true);
  });

  it("names the script that made a push which ended while a later one waited for it", () => {
    const s = new Session().turn();
    s.patch("/w/a", "/w/b");
    const started = s.script("await tools.exec_command({ cmd: 'git push' })", () => undefined);
    s.script("await tools.write_stdin({ session_id: 1, chars: '' })", () => {
      const said = s.tool(s.ran("git push"));
      expect(said.text.review).toContain(`basou:review-reminded:${started}`);
    });
    s.turn();
    expect(s.message().review).toBe(false);
  });

  it("takes the mark the next message gave, which names the script's call alone", () => {
    const s = new Session().turn();
    s.patch("/w/a", "/w/b");
    s.exec("git push");
    s.turn();
    expect(s.message().review).toBe(true);
    expect(s.tool(s.exec("ls")).review).toBe(false);
    // It speaks for that script alone.
    s.patch("/w/c", "/w/d");
    expect(s.tool(s.exec("git push")).review).toBe(true);
  });

  it("counts what ran: not a failed push, and not one in a branch never taken", () => {
    const s = new Session().turn();
    s.tool(s.patch("/w/a", "/w/b"));
    expect(s.tool(s.exec("git push", "rejected", 1))).toMatchObject(silent);
    let call: CodexToolCall | undefined;
    s.script("if (no) { await tools.exec_command({ cmd: 'git push' }) }", () => {
      call = s.ran("git status");
    });
    expect(s.tool(call as CodexToolCall)).toMatchObject(silent);
  });

  it("names a command that no script ran by its own id alone", () => {
    const unasked = new Session().turn();
    unasked.patch("/w/a", "/w/b");
    unasked.direct("git push");
    unasked.turn();
    expect(unasked.message().review).toBe(true);

    const s = new Session().turn();
    s.tool(s.patch("/w/a", "/w/b"));
    const push = s.direct("git push");
    const text = s.tool(push).text.review;
    expect(text?.match(/basou:review-reminded:[\w-]+/g)).toEqual([
      `basou:review-reminded:${push.id}`,
    ]);
    s.turn();
    expect(s.message().review).toBe(false);
  });

  it("is settled by a review the hook recorded", () => {
    const s = new Session().turn();
    s.patch("/w/a", "/w/b");
    const push = s.exec("git push; basou review record", "[basou:handoff] x {}");
    expect(s.tool(push, { recorded: new Set(["review"]) }).review).toBe(false);
    s.note(renderRecorded("review", "review evt_1", "ses_1"));
    expect(s.tool(push).review).toBe(false);
  });

  it("is settled by a review recorded", () => {
    const s = new Session().turn();
    s.patch("/w/a", "/w/b");
    s.exec("echo '{}' | basou review record", "Recorded review by x of y (pass) in abc123\n");
    expect(s.tool(s.exec("git push")).review).toBe(false);
  });
});

describe("the calls a reminder looks at", () => {
  const bash = (command: string): CodexToolCall => ({
    id: "x",
    name: "Bash",
    input: { command },
    response: "",
  });

  it("is a patch, an answer and a command that runs git or gh", () => {
    expect(isCodexWorkCall({ ...bash(""), name: "apply_patch" })).toBe(true);
    expect(isCodexWorkCall({ ...bash(""), name: "request_user_input" })).toBe(true);
    for (const command of [
      "git status",
      "cd a && git push",
      "gh pr view",
      "/usr/bin/git status",
      "command git status",
      "GIT_OPTIONAL_LOCKS=0 A='b c' git status",
      "if git diff --quiet; then echo same; fi",
      'for r in a b; do git -C "$r" status; done',
      "! git diff --quiet",
    ]) {
      expect(isCodexWorkCall(bash(command)), command).toBe(true);
    }
    for (const command of [
      "ls",
      "rg 'git push'",
      "cat digits",
      "echo git",
      "A=git ls",
      "ls /a/git",
      "env",
    ]) {
      expect(isCodexWorkCall(bash(command)), command).toBe(false);
    }
  });

  it("tells which basou command a line runs, by either form of its name", () => {
    const entry = "'/x/@basou/cli/dist/index.js'";
    for (const line of [
      "basou note x",
      "cd a && basou note <<'EOF'\nx\nEOF",
      `node ${entry} note x`,
      "if true; then LANG=C command basou note; fi",
    ]) {
      expect(runsBasou(line, "note"), line).toBe(true);
      expect(runsBasou(line, "decision capture"), line).toBe(false);
    }
    expect(runsBasou("basou decision capture", "decision capture")).toBe(true);
    for (const line of [
      "basou decision note",
      "echo basou note",
      "echo 'basou note'",
      "node other.js note",
      "other note x",
      `other ${entry} note`,
      "node",
      "note",
      "A=1",
    ]) {
      expect(runsBasou(line, "note"), line).toBe(false);
    }
  });

  it("knows a line on which nothing but basou can have printed a record", () => {
    const NAMES = ["note", "decision capture"];
    for (const line of [
      "basou note x",
      "/bin/cat a | /opt/x/bin/basou note",
      "/usr/bin/printf a | basou note 'PATH=x is set'",
      "export LANG=C; LC_ALL=C basou note x",
      "set -euo pipefail; title=a; export body='PATH=x'; TZ=UTC basou note \"$title\"",
      "for f in PATH b; do cat $f; done | basou note",
      "printf -- '- a\\n- b\\n' | basou note",
      "basou decision --help 2>&1 | head; basou note x",
      "cd a && cat b.json | basou decision capture 2>&1 | tail -3",
      "if true; then LANG=C command basou note; fi",
      "node '/x/@basou/cli/dist/index.js' note <<'EOF'\nrun `npm test` and $(npm test)\nEOF\necho $?",
      "basou note 'see `npm test`' &> log; printf done >&2",
      'basou note "a \\`quoted\\` word"',
    ]) {
      expect(runsBasouAlone(line, NAMES), line).toBe(true);
    }
    for (const line of [
      "npm test; basou note x",
      "basou note x 2>&1 && npm test",
      "sh record.sh",
      "node other.js",
      'basou note "$(npm test)"',
      'basou note "`npm test`"',
      "basou note `npm test`",
      "basou note <<EOF\n$(npm test)\nEOF",
      "basou note <<EOF\n`npm test`\nEOF",
      "git push && basou note x",
      // basou itself runs another program, or is not one of those asked about.
      "basou exec -- npm test; basou note x",
      "basou run claude-code; basou note x",
      "basou exec npm --help; basou note x",
      "basou -v run claude-code -h; basou note x",
      "basou orient; basou note x",
      "node /x/@basou/cli/dist/index.js exec -- npm test; basou note x",
      "basou; basou note x",
      // A file of the repository that has a plain program's name.
      "./tools/cat a | basou note",
      "/w/bin/cat a | basou note",
      "PATH=./bin:$PATH cat a | basou note",
      "PATH=./bin; cat a | basou note",
      "export LANG=C PATH=./bin; cat a | basou note",
      "NODE_OPTIONS='--require ./x.js' basou note x",
      "export PATH+=:./bin; cat a | basou note",
      "for PATH in ./bin; do cat a | basou note; done",
      "for path in ./bin; do cat a | basou note; done",
      "for x PATH in a ./bin; do cat a | basou note; done",
      "printf -v PATH ./bin; cat a | basou note",
      "set -A path ./bin; cat a | basou note",
      "commands=(cat ./bin/cat); cat a | basou note",
      "PS4='$(./x)'; set -x; basou note x",
      "HOME=/w ~/bin/basou note x",
    ]) {
      expect(runsBasouAlone(line, NAMES), line).toBe(false);
    }
  });

  it("names the files a line runs basou by", () => {
    expect(
      basouFilesOf(
        "cd /a && ./bin/basou note; basou note; /x/node '/y z/cli/dist/index.js' note; node ~/cli/dist/index.js -h; /w/cat a",
      ),
    ).toEqual(["./bin/basou", "/x/node", "/y z/cli/dist/index.js", "~/cli/dist/index.js"]);
  });

  it("knows the first call of a turn to finish", () => {
    const s = new Session().turn();
    s.exec("ls");
    s.turn();
    const first = s.exec("ls");
    expect(isFirstCodexCallOfTurn(s.records, first)).toBe(true);
    const second = s.exec("ls");
    expect(isFirstCodexCallOfTurn(s.records, first)).toBe(true);
    expect(isFirstCodexCallOfTurn(s.records, second)).toBe(false);
    // The end of a rollout that does not reach back to the turn's start.
    const at = s.records.length;
    expect(isFirstCodexCallOfTurn(s.records.slice(at - 3), second)).toBeUndefined();
    expect(isFirstCodexCallOfTurn(s.records.slice(at - 6), second)).toBe(false);
    expect(isFirstCodexCallOfTurn([], second)).toBeUndefined();
    // A call that is not recorded counts as first, once the turn's start is seen.
    const unknown = { ...second, id: "exec-unknown" };
    expect(isFirstCodexCallOfTurn(s.records, unknown)).toBe(true);
    expect(isFirstCodexCallOfTurn(s.records.slice(at - 6), unknown)).toBeUndefined();
  });

  it("reads the turn's context and what the session is for", () => {
    const s = new Session().turn();
    expect(codexTurnContext(s.records)).toEqual({ cwd: "/w", approvalPolicy: "on-request" });
    const granular = {
      type: "turn_context",
      payload: { cwd: "/x", approval_policy: { granular: {} } },
    };
    expect(codexTurnContext([...s.records, granular])).toEqual({
      cwd: "/x",
      approvalPolicy: undefined,
    });
    expect(codexTurnContext([])).toBeUndefined();
    const meta = (source: unknown) => [{ type: "session_meta", payload: { source } }];
    expect(isInternalCodexSession(meta({ subagent: "review" }))).toBe(true);
    expect(isInternalCodexSession(meta("vscode"))).toBe(false);
  });

  it("keeps the lines of a long rollout that say what was asked and recorded", () => {
    const s = new Session().turn();
    s.exec(NOTE, NOTED);
    s.exec("ls");
    s.patch("/w/a", "/w/b");
    s.note(renderRecorded("capture", "note evt_1", "ses_1"));
    const kept = s.records.filter((record) => bearsOnCodexReminder(JSON.stringify(record)));
    expect(kept).toHaveLength(3);
    const call = s.patch("/w/c", "/w/d");
    expect(
      evaluateCodexToolReminder({ records: [...kept, ...s.records.slice(-3)], call }).capture,
    ).toBeNull();
  });
});
