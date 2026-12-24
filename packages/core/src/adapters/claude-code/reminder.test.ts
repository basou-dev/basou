import { describe, expect, it } from "vitest";
import {
  CLAUDE_MESSAGE_REMINDER_LEAD,
  CLAUDE_TOOL_REMINDER_LEAD,
  type ClaudeToolCall,
  evaluateClaudeReminder,
  isReminderToolCall,
  shipProgramOf,
} from "./reminder.js";
import type { ClaudeTranscriptRecord } from "./transcript-importer.js";

type Record_ = ClaudeTranscriptRecord;

/** A `user` record that opens a turn, as Claude Code writes it. */
const prompt = (id: string): Record_ => ({
  type: "user",
  promptId: id,
  message: { content: [{ type: "text", text: "do it" }] },
});
/** One assistant record per call, all of one message. Parallel calls can also share one record. */
const calls = (message: string, ...made: ClaudeToolCall[]): Record_[] =>
  made.map(({ id, name, input }) => ({
    type: "assistant",
    message: { id: message, content: [{ type: "tool_use", id, name, input }] },
  }));
const result = (id: string, promptId: string, extra: Record_ = {}): Record_ => ({
  type: "user",
  promptId,
  message: { content: [{ type: "tool_result", tool_use_id: id }] },
  ...extra,
});
/** The result of a call that ended in an error, or that the user denied. */
const failure = (id: string, promptId: string, content = "Exit code 1"): Record_ => ({
  type: "user",
  promptId,
  message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content }] },
});
/** Records with every assistant record of one message joined into one. */
const joined = (...records: Record_[]): Record_ => ({
  type: "assistant",
  message: {
    id: "joined",
    content: records.flatMap((r) => (r.message as { content: unknown[] }).content),
  },
});
const edit = (id: string, path: string): ClaudeToolCall => ({
  id,
  name: "Edit",
  input: { file_path: path },
});
const bash = (id: string, command: string): ClaudeToolCall => ({
  id,
  name: "Bash",
  input: { command },
});
const ask = (id: string, answers?: Record<string, unknown>): ClaudeToolCall => ({
  id,
  name: "AskUserQuestion",
  input: { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] },
  ...(answers !== undefined ? { answers } : {}),
});
/** What Claude Code records when a hook adds context. */
const handed = (hookEvent: string, ...content: string[]): Record_ => ({
  type: "attachment",
  attachment: { type: "hook_additional_context", hookEvent, content },
});

const beside = (records: Record_[], call: ClaudeToolCall, minEdits?: number) =>
  evaluateClaudeReminder({ records, call, ...(minEdits !== undefined ? { minEdits } : {}) });
const next = (records: Record_[], minEdits?: number) =>
  evaluateClaudeReminder({ records, ...(minEdits !== undefined ? { minEdits } : {}) });
/** The text a verdict hands over; throws when it owes nothing. */
const textOf = (verdict: ReturnType<typeof next>): string => {
  if (verdict.kind !== "nudge") throw new Error(`silent: ${verdict.reason}`);
  return verdict.additionalContext;
};
const silence = (verdict: ReturnType<typeof next>): string =>
  verdict.kind === "silent" ? verdict.reason : "nudge";
const inTurn = (verdict: ReturnType<typeof next>): Record_ =>
  handed("PostToolUse", `${CLAUDE_TOOL_REMINDER_LEAD}\n\n${textOf(verdict)}`);
const withMessage = (verdict: ReturnType<typeof next>): Record_ =>
  handed("UserPromptSubmit", `${CLAUDE_MESSAGE_REMINDER_LEAD}\n\n${textOf(verdict)}`);

describe("shipProgramOf / isReminderToolCall", () => {
  it("names the program of the first ship act", () => {
    expect(shipProgramOf(bash("t", "git push -u origin x"))).toBe("git");
    expect(shipProgramOf(bash("t", "cd /w && git merge topic"))).toBe("git");
    expect(shipProgramOf(bash("t", "gh pr create --fill"))).toBe("gh");
    expect(shipProgramOf(bash("t", "gh pr merge 3 --squash"))).toBe("gh");
    expect(shipProgramOf(bash("t", "git push && gh pr create --fill"))).toBe("git");
    expect(shipProgramOf(bash("t", "gh pr merge 3 && git push origin :x"))).toBe("gh");
    expect(shipProgramOf(bash("t", "git merge-base a b && gh pr create"))).toBe("gh");
  });

  it("names none for a command that ships nothing", () => {
    for (const command of [
      "git status",
      "git merge-base a b",
      "git push --dry-run",
      "gh pr view 3",
      'echo "git push"',
    ]) {
      expect(shipProgramOf(bash("t", command)), command).toBeUndefined();
      expect(isReminderToolCall(bash("t", command)), command).toBe(false);
    }
    expect(shipProgramOf({ id: "t", name: "Bash", input: {} })).toBeUndefined();
  });

  it("looks at edits, questions and ships, and at nothing else", () => {
    for (const name of ["Edit", "Write", "NotebookEdit", "AskUserQuestion"]) {
      expect(isReminderToolCall({ id: "t", name, input: {} }), name).toBe(true);
    }
    expect(isReminderToolCall(bash("t", "git push"))).toBe(true);
    for (const name of ["Read", "Grep", "Task", "mcp__x__Edit"]) {
      expect(isReminderToolCall({ id: "t", name, input: {} }), name).toBe(false);
    }
  });
});

describe("evaluateClaudeReminder beside a tool's result", () => {
  const first = [prompt("p1"), ...calls("m1", edit("e1", "/w/a")), result("e1", "p1")];
  const second = [...first, ...calls("m2", edit("e2", "/w/b"))];

  it("speaks at the second edit, and not before", () => {
    expect(silence(beside(first, edit("e1", "/w/a")))).toBe("not_substantive");
    const text = textOf(beside(second, edit("e2", "/w/b")));
    expect(text).toContain("This session edited 2 files but recorded no decisions or next step.");
    expect(text).toContain("This reminder (basou:capture-reminded) is given once in a turn.");
    expect(text).toContain("capture them before your final reply");
    expect(text).toContain("leave it out of your reply");
    expect(text).not.toMatch(/just stop|capture them now/);
  });

  it("counts a call the transcript does not hold yet", () => {
    expect(beside(first, edit("e2", "/w/b")).kind).toBe("nudge");
  });

  it("honors minEdits, and takes 0 for 1", () => {
    expect(silence(beside(second, edit("e2", "/w/b"), 3))).toBe("not_substantive");
    expect(beside(first, edit("e1", "/w/a"), 1).kind).toBe("nudge");
    expect(beside(first, edit("e1", "/w/a"), 0).kind).toBe("nudge");
  });

  it("is given once in a turn, whatever the turn goes on to do", () => {
    const reminded = [...second, result("e2", "p1"), inTurn(beside(second, edit("e2", "/w/b")))];
    const later = [
      ...reminded,
      ...calls("m3", edit("e3", "/w/c")),
      result("e3", "p1"),
      ...calls("m4", edit("e4", "/w/d")),
    ];
    expect(silence(beside(later, edit("e4", "/w/d")))).toBe("already_reminded");
    expect(silence(beside(reminded, ask("q1", { "Which?": "neither" })))).toBe("already_reminded");
    expect(silence(beside(reminded, bash("s1", "git push")))).toBe("already_reminded");
  });

  it("comes in a later turn only after as much again was done", () => {
    const turn2 = [
      ...second,
      result("e2", "p1"),
      inTurn(beside(second, edit("e2", "/w/b"))),
      prompt("p2"),
    ];
    expect(silence(beside(turn2, edit("e3", "/w/c")))).toBe("already_reminded");
    const again = [...turn2, ...calls("m3", edit("e3", "/w/c")), result("e3", "p2")];
    // The same file twice is one file.
    expect(silence(beside(again, edit("e4", "/w/c")))).toBe("already_reminded");
    expect(beside(again, edit("e4", "/w/d")).kind).toBe("nudge");
    // A free-form answer or a ship is enough by itself, as it is the first time.
    expect(beside(turn2, ask("q1", { "Which?": "neither" })).kind).toBe("nudge");
    expect(beside(turn2, bash("s1", "git push")).kind).toBe("nudge");
  });

  it("is not given in a turn that opened with one", () => {
    const opened = [...second, result("e2", "p1"), prompt("p2"), withMessage(next(second))];
    const worked = [
      ...opened,
      ...calls("m3", edit("e3", "/w/c")),
      result("e3", "p2"),
      ...calls("m4", edit("e4", "/w/d")),
    ];
    expect(silence(beside(worked, edit("e4", "/w/d")))).toBe("already_reminded");
    // Nor at once in the turn after it, which brought no reminder of its own.
    const third = [...opened, prompt("p3")];
    expect(silence(beside(third, edit("e3", "/w/c")))).toBe("already_reminded");
    expect(beside(third, bash("s1", "git push")).kind).toBe("nudge");
  });

  it("stays silent once the session recorded something", () => {
    const recorded = [...second, result("e2", "p1"), ...calls("m3", bash("c1", "basou note"))];
    expect(silence(beside(recorded, edit("e3", "/w/c")))).toBe("already_captured");
  });

  it("speaks at a free-form answer, wherever the answer is known from", () => {
    const asked = [prompt("p1"), ...calls("m1", ask("q1"))];
    // From the payload: Claude Code has not written the result yet.
    const text = textOf(beside(asked, ask("q1", { "Which?": "neither, do C" })));
    expect(text).toContain("answered 1 open-ended question but recorded");
    // From the transcript, and from both without counting it twice.
    const written = [
      ...asked,
      result("q1", "p1", { toolUseResult: { answers: { "Which?": "neither, do C" } } }),
    ];
    expect(beside(written, ask("q1")).decisionPointCount).toBe(1);
    expect(beside(written, ask("q1", { "Which?": "neither, do C" })).decisionPointCount).toBe(1);
    // An offered option is a decision the import records by itself.
    expect(silence(beside(asked, ask("q1", { "Which?": "A" })))).toBe("not_substantive");
    // From the payload alone, before the transcript holds the question.
    const early = ask("q1", { "Which?": "neither, do C" });
    expect(beside([prompt("p1")], early).kind).toBe("nudge");
  });

  it("speaks at a ship with no edit it can see", () => {
    const text = textOf(beside([prompt("p1")], bash("s1", "git push")));
    expect(text).toContain(
      "This session ran 1 command, shipped work (a push / PR / merge) but recorded no decisions or next step.",
    );
    // A local merge ships for the review gate, and is no work to record by itself.
    expect(silence(beside([prompt("p1")], bash("s1", "git merge topic")))).toBe("not_substantive");
  });

  it("asks once in a turn also when the transcript records no hook at all", () => {
    // Nothing says whether an earlier call's hook spoke, so it is taken to have.
    const paths = ["a", "b", "c", "d", "e"];
    const turn = (id: string): Record_[] => [
      prompt(id),
      ...paths.flatMap((path) => [
        ...calls(`${id}${path}`, edit(`${id}${path}`, `/w/${id}${path}`)),
        result(`${id}${path}`, id),
      ]),
    ];
    const kindsIn = (before: Record_[], id: string) =>
      paths.map((path, i) => {
        const upTo = [...before, ...turn(id).slice(0, 2 + 2 * i)];
        return beside(upTo, edit(`${id}${path}`, `/w/${id}${path}`)).kind;
      });
    expect(kindsIn([], "p1")).toEqual(["silent", "nudge", "silent", "silent", "silent"]);
    expect(kindsIn(turn("p1"), "p2")).toEqual(["nudge", "silent", "silent", "silent", "silent"]);
  });

  describe("in a transcript that records what hooks did", () => {
    /** What the session starts with: a hook's record, holding no reminder. */
    const started = [handed("SessionStart", "the position"), prompt("p1")];
    const made = (id: string, path = `/w/${id}`): Record_[] => [
      ...calls(`m-${id}`, edit(id, path)),
      result(id, "p1"),
    ];
    const kindAt = (records: Record_[], id: string) => beside(records, edit(id, `/w/${id}`)).kind;

    it("asks at the next call when the one it was owed at said nothing", () => {
      // The second edit was made where basou does not speak, say.
      const two = [...started, ...made("a"), ...made("b")];
      expect(kindAt([...two, ...calls("m-c", edit("c", "/w/c"))], "c")).toBe("nudge");
      // Also while the transcript is behind by the third.
      expect(kindAt(two, "c")).toBe("nudge");
      // A subagent's calls run no hook that speaks.
      const side = two.map((r) => (r.type === "assistant" ? { ...r, isSidechain: true } : r));
      expect(kindAt(side, "c")).toBe("nudge");
    });

    it("asks at the next message's call when the transcript was behind before", () => {
      // Both hooks of the first message read a transcript that held neither call.
      expect(kindAt(started, "a")).toBe("silent");
      expect(kindAt(started, "b")).toBe("silent");
      const pair = calls("m1", edit("a", "/w/a"), edit("b", "/w/b"));
      const written = [...started, ...pair, result("a", "p1"), result("b", "p1")];
      expect(kindAt([...written, ...calls("m2", edit("c", "/w/c"))], "c")).toBe("nudge");
      // One of three failed, and the last one's hook ran before that was written.
      const three = [...pair, ...calls("m1", edit("c", "/w/c"))];
      const early = [...started, ...three, result("a", "p1")];
      expect(kindAt(early, "c")).toBe("silent");
      const late = [...early, failure("b", "p1"), result("c", "p1")];
      expect(kindAt([...late, ...calls("m2", edit("d", "/w/d"))], "d")).toBe("nudge");
    });

    it("takes an earlier call of the same message to have spoken", () => {
      // Its result can be written before what its hook said.
      const three = calls("m1", edit("a", "/w/a"), edit("b", "/w/b"), edit("c", "/w/c"));
      const records = [...started, ...three, result("a", "p1"), result("b", "p1")];
      expect(kindAt(records, "c")).toBe("silent");
      // Calls that name no message are not of the same one.
      const unnamed = records.map((r) =>
        r.type === "assistant" ? { ...r, message: { content: (r.message as Record_).content } } : r,
      );
      expect(kindAt(unnamed, "c")).toBe("nudge");
    });

    it("needs a hook's record to tell, not any other attachment", () => {
      const other = { type: "attachment", attachment: { type: "todo_reminder", content: [] } };
      const records = [other, prompt("p1"), ...made("a"), ...made("b")];
      expect(kindAt(records, "c")).toBe("silent");
    });

    it("takes a call whose result is not written yet to have spoken", () => {
      const running = [...started, ...made("a"), ...calls("m-b", edit("b", "/w/b"))];
      expect(kindAt(running, "b")).toBe("nudge");
      expect(kindAt([...running, ...calls("m-c", edit("c", "/w/c"))], "c")).toBe("silent");
    });

    it("finds the reminder in any shape of a record of its two hooks", () => {
      const owed = [...started, ...made("a"), ...made("b")];
      const text = `${CLAUDE_TOOL_REMINDER_LEAD}\n\n${textOf(beside(owed, edit("b", "/w/b")))}`;
      const shape = (hookEvent: unknown, rest: Record<string, unknown>): Record_ => ({
        type: "attachment",
        attachment: { type: "renamed", hookEvent, ...rest },
      });
      for (const hookEvent of ["PostToolUse", "UserPromptSubmit"]) {
        for (const rest of [{ content: [text] }, { stdout: text }, { result: { text } }]) {
          const record = shape(hookEvent, rest);
          expect(kindAt([...owed, record], "c"), JSON.stringify(record).slice(0, 80)).toBe(
            "silent",
          );
        }
      }
      // Another event's hook, or no hook, that quotes it gave nothing.
      for (const record of [
        shape("SessionStart", { content: [text] }),
        shape(undefined, { content: [text] }),
        { type: "attachment", attachment: null },
        { type: "user", promptId: "p1", message: { content: text } },
      ]) {
        expect(kindAt([...owed, record], "c"), JSON.stringify(record).slice(0, 80)).toBe("nudge");
      }
    });

    it("asks for a review at the next ship when the one it was owed at said nothing", () => {
      const ship = [...calls("m-s", bash("s1", "git push")), result("s1", "p1")];
      const owed = [...started, ...made("a"), ...made("b"), ...ship];
      expect(beside(owed, bash("s2", "gh pr create")).review.fires).toBe(true);
    });
  });

  it("counts a result that says it is no error", () => {
    const fine = (id: string): Record_ => ({
      type: "user",
      promptId: "p1",
      message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false }] },
    });
    const records = [prompt("p1"), ...calls("m1", edit("e1", "/w/a")), fine("e1")];
    expect(beside(records, edit("e2", "/w/b")).fileCount).toBe(2);
  });

  it("does not count a call that failed, nor take it for one that spoke", () => {
    // Its hook never ran: Claude Code runs a PostToolUse hook only after a success.
    const failed = [...first, ...calls("m2", edit("e2", "/w/b")), failure("e2", "p1")];
    const verdict = beside([...failed, ...calls("m3", edit("e3", "/w/c"))], edit("e3", "/w/c"));
    expect(textOf(verdict)).toContain("edited 2 files");
    const pushed = [...first, ...calls("m2", bash("s1", "git push")), failure("s1", "p1")];
    expect(beside(pushed, edit("e2", "/w/b")).kind).toBe("nudge");
    // What an earlier turn left owed waits for the first call that ran one.
    const left = [...second, result("e2", "p1"), prompt("p2")];
    const retried = [...left, ...calls("m3", edit("e3", "/w/c")), failure("e3", "p2")];
    expect(beside(retried, edit("e4", "/w/c")).kind).toBe("nudge");
  });

  it("asks for a review once per ship, and with the capture reminder when both are owed", () => {
    // Nothing spoke in this turn yet, so its first call brings both.
    const verdict = beside([...second, result("e2", "p1"), prompt("p2")], bash("s1", "git push"));
    expect(verdict.kind).toBe("nudge");
    if (!verdict.review.fires) throw new Error("no review reminder");
    const review = verdict.review.additionalContext;
    expect(review).toContain("basou:review-reminded:s1");
    expect(review).toContain("say so in one line at the end of your reply");
    const shipped = [
      ...second,
      result("e2", "p1"),
      ...calls("m3", bash("s1", "git push")),
      result("s1", "p1"),
      handed("PostToolUse", `${CLAUDE_TOOL_REMINDER_LEAD}\n\n${review}`),
    ];
    expect(beside(shipped, bash("s2", "gh pr create")).review).toEqual({
      fires: false,
      reason: "not_substantive_code",
    });
    // Not again with the next message either: the mark is found wherever it was handed over.
    expect(next(shipped).review).toEqual({ fires: false, reason: "already_reminded" });
  });

  describe("parallel calls of one message", () => {
    const parallel = (...made: ClaudeToolCall[]): Record_[] => [
      prompt("p1"),
      ...calls("m1", ...made),
    ];

    it("speaks for the first call that owes one, and for no other", () => {
      const made = [edit("e1", "/w/a"), edit("e2", "/w/b"), edit("e3", "/w/c")];
      const spoke = made.map((call) => beside(parallel(...made), call).kind);
      expect(spoke).toEqual(["silent", "nudge", "silent"]);
      // Also while the transcript holds only the calls made so far.
      const growing = made.map((call, i) => beside(parallel(...made.slice(0, i + 1)), call).kind);
      expect(growing).toEqual(["silent", "nudge", "silent"]);
      // Also when one record holds them all.
      const together = [prompt("p1"), joined(...calls("m1", ...made))];
      const shared = made.map((call) => beside(together, call));
      expect(shared.map((v) => v.kind)).toEqual(["silent", "nudge", "silent"]);
      expect(shared.map((v) => v.fileCount)).toEqual([1, 2, 3]);
      // Also when the transcript is behind by the last call.
      expect(silence(beside(parallel(...made.slice(0, 2)), edit("e3", "/w/c")))).toBe(
        "already_reminded",
      );
    });

    it("passes over a call of the message that failed", () => {
      const made = [edit("e1", "/w/a"), edit("e2", "/w/b"), edit("e3", "/w/c"), edit("e4", "/w/d")];
      const records = [...parallel(...made), failure("e2", "p1"), result("e1", "p1")];
      const ran = [made[0], made[2], made[3]].map((call) =>
        beside(records, call as ClaudeToolCall),
      );
      expect(ran.map((v) => v.kind)).toEqual(["silent", "nudge", "silent"]);
    });

    it("knows what an earlier call was answered, wherever the answer is written", () => {
      const made = [ask("q1"), edit("e1", "/w/a")];
      const answer = result("q1", "p1", { toolUseResult: { answers: { "Which?": "neither" } } });
      const records = [...parallel(...made), answer];
      expect(beside(records, ask("q1")).kind).toBe("nudge");
      expect(silence(beside(records, edit("e1", "/w/a")))).toBe("already_reminded");
    });

    it("gives each kind of reminder where it is first owed", () => {
      const made = [
        edit("e1", "/w/a"),
        edit("e2", "/w/b"),
        bash("s1", "git push"),
        bash("s2", "gh pr create"),
      ];
      const verdicts = made.map((call) => beside(parallel(...made), call));
      expect(verdicts.map((v) => v.kind)).toEqual(["silent", "nudge", "silent", "silent"]);
      expect(verdicts.map((v) => v.review.fires)).toEqual([false, false, true, false]);
    });

    it("is not kept silent by a call that runs no hook", () => {
      // Owed from before the hook was registered; the Read spoke for nobody.
      const owed = [...second, result("e2", "p1"), prompt("p2")];
      const read: ClaudeToolCall = { id: "r1", name: "Read", input: {} };
      const made = [...owed, ...calls("m3", read, edit("e3", "/w/c"))];
      expect(beside(made, edit("e3", "/w/c")).kind).toBe("nudge");
    });
  });
});

describe("evaluateClaudeReminder with the next message", () => {
  const worked = [
    prompt("p1"),
    ...calls("m1", edit("e1", "/w/a")),
    result("e1", "p1"),
    ...calls("m2", edit("e2", "/w/b")),
    result("e2", "p1"),
  ];

  it("asks once more after a turn that was reminded and recorded nothing", () => {
    const reminded = [...worked, inTurn(beside(worked, edit("e2", "/w/b")))];
    const text = textOf(next(reminded));
    expect(text).toContain(
      "This reminder (basou:capture-reminded) is not repeated until the session changes more files, answers another open-ended question or ships again.",
    );
    const asked = [...reminded, prompt("p2"), withMessage(next(reminded))];
    expect(silence(next(asked))).toBe("already_reminded");
    // Not for the same work again, and again for new work.
    const more = [...asked, ...calls("m3", edit("e3", "/w/c")), result("e3", "p2")];
    expect(silence(next(more))).toBe("already_reminded");
    expect(next([...more, ...calls("m4", edit("e4", "/w/d"))]).kind).toBe("nudge");
    expect(next([...asked, ...calls("m3", bash("s1", "git push"))]).kind).toBe("nudge");
  });

  it("owes nothing when the session recorded, or did nothing to record", () => {
    expect(silence(next([...worked, ...calls("m3", bash("c1", "basou note"))]))).toBe(
      "already_captured",
    );
    expect(silence(next([prompt("p1"), ...calls("m1", bash("c1", "ls"))]))).toBe("not_substantive");
    // A minEdits of 0 finds no work in a session that did none.
    expect(silence(next([prompt("p1")], 0))).toBe("not_substantive");
    expect(silence(next([]))).toBe("not_substantive");
  });

  it("takes a call that failed for nothing done, and nothing recorded", () => {
    const tried = (call: ClaudeToolCall, error?: string): Record_[] => [
      prompt("p1"),
      ...calls("m1", call),
      failure(call.id, "p1", error),
    ];
    for (const call of [bash("s1", "git push"), bash("s1", "gh pr create")]) {
      const verdict = next(tried(call));
      expect(silence(verdict), JSON.stringify(call.input)).toBe("not_substantive");
      expect(verdict.addedThisTurn).toBe(false);
    }
    const note = tried(bash("c1", "basou note <<'EOF'\nx\nEOF")).slice(1);
    expect(next([...worked, ...note]).kind).toBe("nudge");
    // Recorded first, and then something else on the same command line failed.
    const id = "evt_01MAJYTG5QTRMG9BH833S2J6A5";
    const said = `Exit code 1\nRecorded note ${id} in ad-hoc session 01MAJY`;
    const line = tried(bash("c1", "basou note x; false"), said);
    expect(silence(next([...worked, ...line.slice(1)]))).toBe("already_captured");
  });

  it("takes only what basou's two hooks handed over for a reminder given", () => {
    const text = `${CLAUDE_MESSAGE_REMINDER_LEAD}\n\n${textOf(next(worked))}`;
    const elsewhere: Record_[] = [
      handed("SessionStart", text),
      {
        type: "attachment",
        attachment: {
          type: "hook_success",
          content: text,
          hookEvent: "UserPromptSubmit",
          stdout: text,
        },
      },
      { type: "user", promptId: "p1", message: { content: text } },
      { type: "assistant", message: { content: [{ type: "text", text }] } },
      { type: "system", content: text },
      // The mark without the tag, and the tag after the mark.
      handed("UserPromptSubmit", "basou:capture-reminded"),
      handed("UserPromptSubmit", "basou:capture-reminded [basou:reminder]"),
      { type: "attachment", attachment: null },
      {
        type: "attachment",
        attachment: { type: "hook_additional_context", hookEvent: "UserPromptSubmit" },
      },
    ];
    for (const record of elsewhere) {
      expect(next([...worked, record]).kind, JSON.stringify(record).slice(0, 80)).toBe("nudge");
    }
    // The content as one string, and beside another hook's, is found.
    const single = handed("UserPromptSubmit");
    (single.attachment as Record<string, unknown>).content = text;
    expect(silence(next([...worked, single]))).toBe("already_reminded");
    expect(silence(next([...worked, handed("UserPromptSubmit", "other", text)]))).toBe(
      "already_reminded",
    );
  });

  it("does not take a review reminder for given when only Claude Code's own records hold it", () => {
    const shipped = [...worked, ...calls("m3", bash("s1", "git push")), result("s1", "p1")];
    const { review } = next(shipped);
    if (!review.fires) throw new Error("no review reminder");
    const content = review.additionalContext;
    for (const record of [
      { type: "system", content },
      { type: "attachment", attachment: { type: "hook_success", stdout: content } },
    ]) {
      expect(next([...shipped, record]).review.fires, record.type).toBe(true);
    }
    expect(next([...shipped, handed("PostToolUse", content)]).review.fires).toBe(false);
  });

  it("says how many files were edited, each once, and which calls name none", () => {
    const records = [
      prompt("p1"),
      ...calls("m1", edit("e1", "/w/a"), edit("e2", "/w/a")),
      ...calls("m2", { id: "n1", name: "NotebookEdit", input: { notebook_path: "/w/n.ipynb" } }),
      ...calls("m3", { id: "w1", name: "Write", input: {} }),
    ];
    expect(textOf(next(records))).toContain("edited 3 files");
  });
});

describe("evaluateClaudeReminder: what the newest turn added", () => {
  const did = [prompt("p1"), ...calls("m1", edit("e1", "/w/a")), result("e1", "p1")];

  it("is what the newest turn did, and not an earlier one", () => {
    expect(next(did).addedThisTurn).toBe(true);
    expect(next([...did, prompt("p2")]).addedThisTurn).toBe(false);
    expect(next([...did, prompt("p2"), ...calls("m2", bash("c1", "ls"))]).addedThisTurn).toBe(
      false,
    );
    for (const call of [edit("e2", "/w/a"), bash("s1", "git push")]) {
      expect(next([...did, prompt("p2"), ...calls("m2", call)]).addedThisTurn, call.name).toBe(
        true,
      );
    }
    const answered = [
      ...calls("m2", ask("q1")),
      result("q1", "p2", { toolUseResult: { answers: { "Which?": "neither" } } }),
    ];
    expect(next([...did, prompt("p2"), ...answered]).addedThisTurn).toBe(true);
  });

  it("tells a turn that shipped from one that added work", () => {
    const turn = (command: string) =>
      next([...did, prompt("p2"), ...calls("m2", bash("s1", command))]);
    const { addedThisTurn, shippedThisTurn } = turn("git merge topic");
    expect([addedThisTurn, shippedThisTurn]).toEqual([false, true]);
    expect(turn("git push").shippedThisTurn).toBe(true);
    expect(turn("ls").shippedThisTurn).toBe(false);
    const edited = next([...did, prompt("p2"), ...calls("m2", edit("e9", "/w/z"))]);
    expect([edited.addedThisTurn, edited.shippedThisTurn]).toEqual([true, false]);
    const merged = [...did, ...calls("m2", bash("s1", "git merge topic")), prompt("p2")];
    expect(next(merged).shippedThisTurn).toBe(false);
  });

  it("is not cut short by a subagent's prompt", () => {
    const side = { ...prompt("p2"), isSidechain: true };
    expect(next([...did, side]).addedThisTurn).toBe(true);
  });

  it("keeps a turn whole when the conversation is compacted inside it", () => {
    const summary = {
      type: "user",
      promptId: "p1",
      isCompactSummary: true,
      message: { content: "s" },
    };
    expect(next([...did, summary]).addedThisTurn).toBe(true);
  });

  it("without prompt ids, takes the newest message that is not Claude Code's own", () => {
    const strip = (records: Record_[]) => records.map(({ promptId: _, ...record }) => record);
    const own: Record_[] = [
      { type: "user", isMeta: true, message: { content: "hook feedback" } },
      { type: "user", isCompactSummary: true, message: { content: "summary" } },
      { type: "user", isSidechain: true, message: { content: "a subagent's prompt" } },
      result("e1", ""),
    ];
    expect(next([...strip(did), ...strip(own)]).addedThisTurn).toBe(true);
    expect(next(strip([...did, prompt("p2")])).addedThisTurn).toBe(false);
  });
});
