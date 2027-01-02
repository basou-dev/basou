import { describe, expect, it } from "vitest";
import type { FirstSeenFile } from "../../session/observation.js";
import type { CodexRolloutRecord } from "./rollout-importer.js";
import {
  CODEX_REMINDER_LEAD,
  evaluateCodexStopHook,
  isCodexRollout,
  lastCodexToolActivityAt,
} from "./stop-hook.js";

// Rollout records in the shapes the import reads (see rollout-importer.test.ts):
// the content is made up, only the shapes follow the samples.

let clock = 0;
const ts = (): string => new Date(Date.UTC(2026, 11, 1, 10, 0, clock++)).toISOString();

function sessionMeta(): CodexRolloutRecord {
  return {
    type: "session_meta",
    timestamp: ts(),
    payload: { id: "019df266-a7bf-77f3-bee4-4d7d27c9b847", cwd: "/w/proj" },
  };
}

function exec(callId: string, cmd: string): CodexRolloutRecord {
  return {
    type: "response_item",
    timestamp: ts(),
    payload: {
      type: "function_call",
      name: "exec_command",
      arguments: JSON.stringify({ cmd }),
      call_id: callId,
    },
  };
}

function script(callId: string, input: string): CodexRolloutRecord {
  return {
    type: "response_item",
    timestamp: ts(),
    payload: {
      type: "custom_tool_call",
      name: "exec",
      status: "completed",
      call_id: callId,
      input,
    },
  };
}

function scriptOutput(callId: string): CodexRolloutRecord {
  return {
    type: "response_item",
    timestamp: ts(),
    payload: { type: "custom_tool_call_output", call_id: callId, output: "Script completed" },
  };
}

function fileChange(...paths: string[]): CodexRolloutRecord {
  const changes: Record<string, unknown> = {};
  for (const path of paths) changes[path] = { type: "update", unified_diff: "", move_path: null };
  return {
    type: "event_msg",
    timestamp: ts(),
    payload: {
      type: "item_completed",
      item: { type: "FileChange", id: `fc-${clock}`, changes, status: "completed" },
    },
  };
}

function applyPatch(callId: string, form: "custom" | "function"): CodexRolloutRecord {
  return {
    type: "response_item",
    timestamp: ts(),
    payload:
      form === "custom"
        ? {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: callId,
            input: "*** Begin Patch",
          }
        : { type: "function_call", name: "apply_patch", call_id: callId, arguments: "{}" },
  };
}

function userInput(callId: string, labels: string[]): CodexRolloutRecord {
  return {
    type: "response_item",
    timestamp: ts(),
    payload: {
      type: "function_call",
      name: "request_user_input",
      call_id: callId,
      arguments: JSON.stringify({
        questions: [
          {
            id: "q",
            header: "Choice",
            question: "Which way?",
            options: labels.map((label) => ({ label, description: `About ${label}` })),
          },
        ],
      }),
    },
  };
}

function userInputAnswer(callId: string, answer: string): CodexRolloutRecord {
  return {
    type: "response_item",
    timestamp: ts(),
    payload: {
      type: "function_call_output",
      call_id: callId,
      output: JSON.stringify({ answers: { q: { answers: [answer] } } }),
    },
  };
}

/** What Codex records when a Stop hook blocks: the reason, as a user message. */
function hookPrompt(reason: string): CodexRolloutRecord {
  return {
    type: "response_item",
    timestamp: ts(),
    payload: {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: `<hook_prompt hook_run_id="stop:0">${reason}</hook_prompt>` },
      ],
    },
  };
}

/** What Codex records when a hook adds context to a turn: the text, as a developer message. */
function added(text: string, role = "developer"): CodexRolloutRecord {
  return {
    type: "response_item",
    timestamp: ts(),
    payload: { type: "message", role, content: [{ type: "input_text", text }] },
  };
}

const turn = (): CodexRolloutRecord => ({
  type: "event_msg",
  timestamp: ts(),
  payload: { type: "task_started" },
});

const evaluate = (
  records: CodexRolloutRecord[],
  extra: { observedFileCount?: number; minEdits?: number } = {},
) => evaluateCodexStopHook({ records, stopHookActive: false, ...extra });

describe("evaluateCodexStopHook: the capture reminder", () => {
  it("stays silent on a continuation turn, whatever the rollout holds", () => {
    const result = evaluateCodexStopHook({
      records: [sessionMeta(), fileChange("/w/a", "/w/b", "/w/c")],
      stopHookActive: true,
      observedFileCount: 9,
    });
    expect(result.kind).toBe("silent");
    if (result.kind === "silent") expect(result.reason).toBe("stop_hook_active");
    expect(result.review).toEqual({ fires: false, reason: "stop_hook_active" });
  });

  it("reminds a session whose patches changed enough files, counting each file a FileChange lists", () => {
    const result = evaluate([sessionMeta(), fileChange("/w/a", "/w/b"), exec("c1", "ls")]);
    expect(result.kind).toBe("nudge");
    expect(result.fileCount).toBe(2);
    expect(result.commandCount).toBe(1);
  });

  it("leaves a session that only ran commands alone", () => {
    const result = evaluate([sessionMeta(), exec("c1", "ls"), exec("c2", "git status")]);
    expect(result.kind).toBe("silent");
    if (result.kind === "silent") expect(result.reason).toBe("not_substantive");
  });

  it("counts the files observed through git toward the capture reminder (a shell-only session)", () => {
    const records = [sessionMeta(), exec("c1", "sed -i s/a/b/ x.ts y.ts")];
    expect(evaluate(records, { observedFileCount: 1 }).kind).toBe("silent");
    const result = evaluate(records, { observedFileCount: 2 });
    expect(result.kind).toBe("nudge");
    expect(result.fileCount).toBe(2);
  });

  it("says an observed count as what git shows changed, not as files the session edited", () => {
    const observed = evaluate([sessionMeta(), exec("c1", "ls")], { observedFileCount: 2 });
    expect(observed.kind).toBe("nudge");
    if (observed.kind === "nudge") {
      expect(observed.additionalContext).toContain(
        "This session ran 1 command but recorded no decisions or next step.",
      );
      expect(observed.additionalContext).toContain(
        "Since it started, git shows 2 files changed in the workspace's repositories; changes made by others in that time are counted too.",
      );
      expect(observed.additionalContext).not.toContain("edited");
    }

    const nothingElse = evaluate([sessionMeta()], { observedFileCount: 1, minEdits: 1 });
    if (nothingElse.kind !== "nudge") throw new Error("expected a reminder");
    expect(nothingElse.additionalContext).toContain(
      "This session recorded no decisions or next step.",
    );
    expect(nothingElse.additionalContext).toContain("git shows 1 file changed");

    // When the patches count as many files or more, the rollout's count is the
    // one said, in the Claude Code words.
    const patched = evaluate([sessionMeta(), fileChange("/w/a", "/w/b", "/w/c")], {
      observedFileCount: 3,
    });
    if (patched.kind !== "nudge") throw new Error("expected a reminder");
    expect(patched.additionalContext).toContain("This session edited 3 files but recorded");
    expect(patched.additionalContext).not.toContain("git shows");
  });

  it("at the end of a turn, compares git's count with the edits, not with the files edited", () => {
    const records = [sessionMeta(), fileChange("/w/a"), fileChange("/w/a"), fileChange("/w/a")];
    const result = evaluate(records, { observedFileCount: 2 });
    if (result.kind !== "nudge") throw new Error("expected a reminder");
    expect(result.additionalContext).toContain("This session edited 3 files but recorded");
    expect(result.additionalContext).not.toContain("git shows");
  });

  it("uses the larger of the patch count and the observed count, never their sum", () => {
    const records = [sessionMeta(), fileChange("/w/a", "/w/b", "/w/c")];
    expect(evaluate(records, { observedFileCount: 2 }).fileCount).toBe(3);
    expect(evaluate(records, { observedFileCount: 5 }).fileCount).toBe(5);
  });

  it("stays silent once a capture verb ran, in a plain command or inside a script", () => {
    const plain = evaluate([
      sessionMeta(),
      fileChange("/w/a", "/w/b"),
      exec("c1", "basou note <<'EOF'\nnext\nEOF"),
    ]);
    expect(plain.kind).toBe("silent");
    if (plain.kind === "silent") expect(plain.reason).toBe("already_captured");

    const scripted = evaluate([
      sessionMeta(),
      fileChange("/w/a", "/w/b"),
      script("s1", 'await tools.exec_command({ cmd: "basou decision capture < d.json" });'),
    ]);
    expect(scripted.kind).toBe("silent");
    if (scripted.kind === "silent") expect(scripted.reason).toBe("already_captured");
  });

  it("does not take a capture verb merely mentioned in an argument for a capture", () => {
    const result = evaluate([
      sessionMeta(),
      fileChange("/w/a", "/w/b"),
      exec("c1", 'rg "basou note"'),
    ]);
    expect(result.kind).toBe("nudge");
  });

  it("reminds on a free-form answer to request_user_input, and not on a chosen option", () => {
    const chosen = evaluate([
      sessionMeta(),
      userInput("q1", ["Disk", "Memory"]),
      userInputAnswer("q1", "Disk"),
    ]);
    expect(chosen.kind).toBe("silent");
    expect(chosen.decisionPointCount).toBe(0);

    const freeForm = evaluate([
      sessionMeta(),
      userInput("q1", ["Disk", "Memory"]),
      userInputAnswer("q1", "neither, ask me later"),
    ]);
    expect(freeForm.kind).toBe("nudge");
    expect(freeForm.decisionPointCount).toBe(1);
  });

  it("counts apply_patch calls as edits only when the rollout holds no FileChange record", () => {
    const callsOnly = evaluate([
      sessionMeta(),
      applyPatch("p1", "custom"),
      applyPatch("p2", "function"),
      script("s1", 'await tools.apply_patch("*** Begin Patch");'),
    ]);
    expect(callsOnly.fileCount).toBe(3);

    // With FileChange records present the calls are the same edits again, so
    // only the files the records list count.
    const both = evaluate([
      sessionMeta(),
      applyPatch("p1", "custom"),
      fileChange("/w/a"),
      applyPatch("p2", "custom"),
      fileChange("/w/b"),
    ]);
    expect(both.fileCount).toBe(2);
  });
});

describe("evaluateCodexStopHook: with the next message, a capture reminder is given once for the work it covers", () => {
  type Extra = { observedFiles?: FirstSeenFile[]; minEdits?: number };
  const evaluate = (records: CodexRolloutRecord[], { observedFiles = [], ...extra }: Extra = {}) =>
    evaluateCodexStopHook({
      records,
      stopHookActive: false,
      forNextMessage: true,
      observedFileCount: observedFiles.length,
      observedFiles,
      ...extra,
    });
  /** The files as an observation made at this point of the rollout first holds them. */
  const seen = (...paths: string[]): FirstSeenFile[] => {
    const firstSeenAt = ts();
    return paths.map((path) => ({ path, firstSeenAt }));
  };
  const nudgeOf = (result: ReturnType<typeof evaluate>): string => {
    if (result.kind !== "nudge") throw new Error(`not reminded: ${result.reason}`);
    return result.additionalContext;
  };
  const given = (records: CodexRolloutRecord[], observedFiles: FirstSeenFile[] = []): string =>
    `${CODEX_REMINDER_LEAD}\n\n${nudgeOf(evaluate(records, { observedFiles }))}`;
  const reasonOf = (result: ReturnType<typeof evaluate>): string =>
    result.kind === "silent" ? result.reason : "nudge";
  const work = [sessionMeta(), turn(), fileChange("/w/a", "/w/b")];

  it("is silent after it, and reminds again once enough files changed since", () => {
    const told = [...work, turn(), added(given(work))];
    expect(reasonOf(evaluate(told))).toBe("already_reminded");
    expect(reasonOf(evaluate([...told, fileChange("/w/c")]))).toBe("already_reminded");
    expect(reasonOf(evaluate([...told, fileChange("/w/c", "/w/d")]))).toBe("nudge");
    // Even with no threshold, something new is needed.
    expect(reasonOf(evaluate(told, { minEdits: 0 }))).toBe("already_reminded");
    expect(reasonOf(evaluate([...told, fileChange("/w/c")], { minEdits: 0 }))).toBe("nudge");
  });

  it("counts a file once however often it is edited, in what it says and in what is new", () => {
    const often = [sessionMeta(), turn(), fileChange("/w/a"), fileChange("/w/a")];
    // The threshold is of edits, as for the reminder at the end of a turn.
    expect(nudgeOf(evaluate(often))).toContain("This session edited 1 file but");
    const told = [...often, turn(), added(given(often))];
    const same = [...told, fileChange("/w/b"), fileChange("/w/b"), fileChange("/w/b")];
    expect(reasonOf(evaluate(same))).toBe("already_reminded");
    // A file it covered, changed again, is new work as much as another file is.
    expect(reasonOf(evaluate([...same, fileChange("/w/a")]))).toBe("nudge");
    expect(nudgeOf(evaluate([...same, fileChange("/w/a")]))).toContain("edited 2 files");
  });

  it("counts each apply_patch call where the files are not known", () => {
    const calls = [sessionMeta(), turn(), applyPatch("p1", "custom"), applyPatch("p2", "custom")];
    const told = [...calls, turn(), added(given(calls)), applyPatch("p3", "custom")];
    expect(reasonOf(evaluate(told))).toBe("already_reminded");
    expect(reasonOf(evaluate([...told, applyPatch("p4", "custom")]))).toBe("nudge");
  });

  it("reminds again after a new free-form answer", () => {
    const told = [...work, added(given(work))];
    const asked = [...told, userInput("q1", ["A", "B"]), userInputAnswer("q1", "neither: do C")];
    expect(reasonOf(evaluate(asked))).toBe("nudge");
    // That answer is covered by the reminder it caused.
    expect(reasonOf(evaluate([...asked, added(given(asked))]))).toBe("already_reminded");
  });

  it("does not take files seen before the reminder for new ones, whenever the turn ended", () => {
    // The turn was cut off, so the files were first observed as the reminder was
    // given; the next turn only reads.
    const cut = [sessionMeta(), turn(), exec("c1", "make")];
    const files = seen("/w/a", "/w/b");
    const told = [...cut, turn(), added(given(cut, files)), exec("c2", "cat a")];
    expect(reasonOf(evaluate(told, { observedFiles: files }))).toBe("already_reminded");
  });

  it("tells observed files apart by name, not by how many there are", () => {
    const shell = [sessionMeta(), turn(), exec("c1", "make")];
    const files = seen("/w/a", "/w/b", "/w/c");
    const told = [...shell, turn(), added(given(shell, files)), exec("c2", "git switch other")];
    // As many as before, and none of them the same.
    expect(reasonOf(evaluate(told, { observedFiles: seen("/w/d", "/w/e", "/w/f") }))).toBe("nudge");
    // One new file among those already covered is not enough.
    expect(reasonOf(evaluate(told, { observedFiles: [...files, ...seen("/w/d")] }))).toBe(
      "already_reminded",
    );
  });

  it("counts observed files only from the session's next tool call on", () => {
    const shell = [sessionMeta(), turn(), exec("c1", "make")];
    const files = seen("/w/a", "/w/b");
    const told = [...shell, turn(), added(given(shell, files))];
    const others = [...files, ...seen("/w/c", "/w/d")];
    expect(reasonOf(evaluate(told, { observedFiles: others }))).toBe("already_reminded");
    const ran = [...told, exec("c2", "ls")];
    expect(reasonOf(evaluate(ran, { observedFiles: others }))).toBe("already_reminded");
    const own = [...others, ...seen("/w/e", "/w/f")];
    expect(reasonOf(evaluate(ran, { observedFiles: own }))).toBe("nudge");
    // It is the first call after the reminder that counts, not the newest.
    expect(reasonOf(evaluate([...ran, exec("c3", "ls")], { observedFiles: own }))).toBe("nudge");
  });

  it("says nothing in a session that did nothing, even with no threshold", () => {
    expect(reasonOf(evaluate([sessionMeta(), turn()], { minEdits: 0 }))).toBe("not_substantive");
    const one = [sessionMeta(), turn(), fileChange("/w/a")];
    expect(reasonOf(evaluate(one, { minEdits: 0 }))).toBe("nudge");
  });

  it("for a block at the end of the turn, neither marks the reminder nor takes one for given", () => {
    const told = [...work, turn(), added(given(work))];
    const result = evaluateCodexStopHook({ records: told, stopHookActive: false });
    if (result.kind !== "nudge") throw new Error("not reminded");
    expect(result.additionalContext).not.toContain("basou:capture-reminded");
    expect(result.additionalContext).toContain("just stop");
    expect(result.additionalContext).toContain("capture them now");
  });

  it("goes by the newest reminder", () => {
    const told = [...work, added(given(work)), fileChange("/w/c", "/w/d")];
    const again = [...told, added(given(told))];
    expect(reasonOf(evaluate(again))).toBe("already_reminded");
  });

  it("does not take the same text anywhere else for a reminder given", () => {
    const text = given(work);
    const mark = "basou:capture-reminded";
    for (const other of [
      added(text, "user"),
      added(text, "assistant"),
      added(`# Orientation\n\n${mark}`),
      added(`(${mark}) [basou:reminder]`),
      hookPrompt(text),
      exec("c9", `echo "${CODEX_REMINDER_LEAD} ${mark}"`),
      { type: "response_item", payload: { type: "function_call_output", output: text } },
    ] as CodexRolloutRecord[]) {
      expect(reasonOf(evaluate([...work, other]))).toBe("nudge");
    }
  });

  it("finds a reminder joined with another hook's text, whatever its words", () => {
    for (const text of [
      `other hook\n${given(work)}`,
      "[basou:reminder] Worded otherwise by another version. (basou:capture-reminded)",
    ]) {
      expect(reasonOf(evaluate([...work, added(text)]))).toBe("already_reminded");
    }
  });
});

describe("evaluateCodexStopHook: addedThisTurn", () => {
  const addedBy = (...records: CodexRolloutRecord[]): boolean =>
    evaluate([sessionMeta(), fileChange("/w/a"), turn(), ...records]).addedThisTurn;

  it("is whether the newest turn changed a file, had a free-form answer or shipped", () => {
    expect(addedBy()).toBe(false);
    expect(addedBy(exec("c1", "ls"), script("s1", ""), scriptOutput("s1"))).toBe(false);
    expect(addedBy(fileChange("/w/a"))).toBe(true);
    expect(addedBy(exec("c1", "git push"))).toBe(true);
    expect(addedBy(script("s1", 'await tools.exec_command({cmd: "git push"})'))).toBe(true);
    expect(addedBy(userInput("q1", ["A"]), userInputAnswer("q1", "A"))).toBe(false);
    expect(addedBy(userInput("q1", ["A"]), userInputAnswer("q1", "neither"))).toBe(true);
    expect(addedBy(fileChange("/w/b"), turn(), exec("c1", "ls"))).toBe(false);
  });

  it("leaves the ship of a script that was cut off to the turn it ran in", () => {
    const push = script("cut", 'await tools.exec_command({cmd: "git push"})');
    const records = [sessionMeta(), turn(), fileChange("/w/a", "/w/b"), push];
    const judge = (more: CodexRolloutRecord[], forNextMessage = true) =>
      evaluateCodexStopHook({
        records: [...records, ...more],
        stopHookActive: false,
        forNextMessage,
      });
    const first = judge([]);
    expect(first.addedThisTurn).toBe(true);
    if (!first.review.fires) throw new Error("no review reminder");
    const told = [turn(), added(first.review.additionalContext)];
    expect(judge(told).addedThisTurn).toBe(false);
    expect(judge(told).review).toEqual({ fires: false, reason: "already_reminded" });

    // A later ship is owed its own review.
    const again = [...told, fileChange("/w/c", "/w/d"), exec("later", "git push")];
    const second = judge(again).review;
    if (!second.fires) throw new Error("no second review reminder");
    expect(second.additionalContext).toContain("basou:review-reminded:later");
    // The text of the Stop hook itself keeps the order it had.
    expect(judge(again, false).review.fires).toBe(false);
  });

  it("counts a file first observed after the turn's first tool call", () => {
    const at = (observedFiles: FirstSeenFile[], records: CodexRolloutRecord[]): boolean =>
      evaluateCodexStopHook({ records, stopHookActive: false, observedFiles }).addedThisTurn;
    const before = [{ path: "/w/a", firstSeenAt: ts() }];
    const ran = [sessionMeta(), turn(), exec("c1", "make")];
    const after = [{ path: "/w/b", firstSeenAt: ts() }];
    expect(at(before, ran)).toBe(false);
    expect(at(after, ran)).toBe(true);
    expect(at(after, [...ran, exec("c2", "cat b")])).toBe(true);
    expect(at(after, [sessionMeta(), turn()])).toBe(false);
  });

  it("takes all of the part read for the turn when it does not hold the turn's start", () => {
    expect(evaluate([sessionMeta(), fileChange("/w/a")]).addedThisTurn).toBe(true);
    expect(evaluate([sessionMeta(), exec("c1", "ls")]).addedThisTurn).toBe(false);
  });
});

describe("evaluateCodexStopHook: askedThisTurn", () => {
  it("is whether the newest turn holds the reminder given while the agent works", () => {
    const asked = (...records: CodexRolloutRecord[]): boolean =>
      evaluate([sessionMeta(), turn(), fileChange("/w/a", "/w/b"), ...records]).askedThisTurn;
    const ask = added("[basou:reminder] Record it. (basou:capture-asked)");
    expect(asked()).toBe(false);
    expect(asked(ask)).toBe(true);
    expect(asked(ask, exec("c1", "ls"))).toBe(true);
    expect(asked(ask, turn(), exec("c1", "ls"))).toBe(false);
    expect(asked(added("[basou:reminder] Record it. (basou:capture-reminded)"))).toBe(false);
    expect(asked(added("basou:capture-asked"))).toBe(false);
  });
});

describe("lastCodexToolActivityAt", () => {
  const NOW = "2030-01-01T00:00:00.000Z";
  const at = (records: CodexRolloutRecord[]): string | undefined =>
    lastCodexToolActivityAt(records, NOW);
  const output = (callId: string): CodexRolloutRecord => ({
    ...exec(callId, ""),
    payload: { type: "function_call_output", call_id: callId, output: "" },
  });
  const event = (type: string): CodexRolloutRecord => ({ ...turn(), payload: { type } });

  it("is when a tool last finished, whatever was said since", () => {
    expect(at([sessionMeta(), turn()])).toBeUndefined();
    const records = [sessionMeta(), turn()];
    for (const [call, done] of [
      [exec("c1", "make"), output("c1")],
      [script("c2", "text(1)"), scriptOutput("c2")],
      [added("x"), fileChange("/w/a.ts")],
    ] as const) {
      records.push(call, done, added("x"), turn());
      expect(at(records)).toBe(done.timestamp);
    }
  });

  it("is now while a call has no output, and the end of its turn once that is over", () => {
    const running = [sessionMeta(), turn(), exec("c1", "ls"), output("c1"), exec("c2", "make")];
    expect(at([...running, added("x")])).toBe(NOW);
    for (const over of [event("turn_aborted"), event("task_complete"), turn()]) {
      expect(at([...running, over, added("x"), turn()])).toBe(over.timestamp);
    }
    // Another call's output does not end it.
    expect(at([...running, output("c1")])).toBe(NOW);
    const call: CodexRolloutRecord = {
      type: "response_item",
      timestamp: ts(),
      payload: { type: "web_search_call" },
    };
    expect(at([sessionMeta(), turn(), call])).toBe(call.timestamp);
  });
});

describe("evaluateCodexStopHook: the review reminder", () => {
  it("fires on a ship after enough patched files, naming the ship's call id", () => {
    const result = evaluate([
      sessionMeta(),
      fileChange("/w/a", "/w/b"),
      exec("call_push", "git push"),
    ]);
    expect(result.review.fires).toBe(true);
    if (result.review.fires) {
      expect(result.review.additionalContext).toContain("basou:review-reminded:call_push");
    }
  });

  it("is not repeated once the reminder is in the rollout as the hook's prompt", () => {
    const records = [sessionMeta(), fileChange("/w/a", "/w/b"), exec("call_push", "git push")];
    const first = evaluate(records);
    expect(first.review.fires).toBe(true);
    const reason = first.review.fires ? first.review.additionalContext : "";
    const again = evaluate([...records, hookPrompt(reason), exec("c9", "ls")]);
    expect(again.review).toEqual({ fires: false, reason: "already_reminded" });
  });

  it("does not count the files observed through git: an observation has no order", () => {
    const result = evaluate(
      [sessionMeta(), exec("c1", "sed -i s/a/b/ x.ts"), exec("call_push", "git push")],
      {
        observedFileCount: 10,
      },
    );
    expect(result.review).toEqual({ fires: false, reason: "not_substantive_code" });
    // The capture reminder does use the observation.
    expect(result.kind).toBe("nudge");
  });

  it("counts only the edits made before the ship", () => {
    const result = evaluate([
      sessionMeta(),
      exec("call_push", "git push"),
      fileChange("/w/a", "/w/b"),
    ]);
    expect(result.review).toEqual({ fires: false, reason: "not_substantive_code" });
  });

  it("stays silent when a review was recorded, or nothing was shipped", () => {
    const reviewed = evaluate([
      sessionMeta(),
      fileChange("/w/a", "/w/b"),
      exec("c1", "basou review record --kind convergent"),
      exec("call_push", "git push"),
    ]);
    expect(reviewed.review).toEqual({ fires: false, reason: "already_reviewed" });

    const unshipped = evaluate([
      sessionMeta(),
      fileChange("/w/a", "/w/b"),
      exec("c1", "git push --dry-run"),
    ]);
    expect(unshipped.review).toEqual({ fires: false, reason: "no_ship_act" });
  });

  it("places a ship a script makes after the edits the same script's patches recorded", () => {
    const patchThenPush = script(
      "call_s",
      [
        'await tools.apply_patch("*** Begin Patch");',
        'await tools.apply_patch("*** Begin Patch");',
        'await tools.exec_command({ cmd: "git push" });',
      ].join("\n"),
    );
    // The FileChange records are written while the script runs, after its call.
    const done = evaluate([
      sessionMeta(),
      patchThenPush,
      fileChange("/w/a"),
      fileChange("/w/b"),
      scriptOutput("call_s"),
    ]);
    expect(done.review.fires).toBe(true);
    if (done.review.fires) {
      expect(done.review.additionalContext).toContain("basou:review-reminded:call_s");
    }

    // A script whose output is not recorded made its ship after the rest.
    const running = evaluate([
      sessionMeta(),
      patchThenPush,
      fileChange("/w/a"),
      fileChange("/w/b"),
    ]);
    expect(running.review.fires).toBe(true);

    // An edit made after the script's output is not one it shipped.
    const after = evaluate([
      sessionMeta(),
      script("call_s", 'await tools.exec_command({ cmd: "git push" });'),
      scriptOutput("call_s"),
      fileChange("/w/a", "/w/b"),
    ]);
    expect(after.review).toEqual({ fires: false, reason: "not_substantive_code" });

    // Another call's output does not release the script's ship.
    const other = evaluate([
      sessionMeta(),
      script("call_s", 'await tools.exec_command({ cmd: "git push" });'),
      scriptOutput("call_other"),
      fileChange("/w/a", "/w/b"),
    ]);
    expect(other.review.fires).toBe(true);
  });

  it("takes a ship made inside a script under the script's call id", () => {
    const result = evaluate([
      sessionMeta(),
      fileChange("/w/a", "/w/b"),
      script("call_script", 'await tools.exec_command({ cmd: "gh pr create --fill" });'),
    ]);
    expect(result.review.fires).toBe(true);
    if (result.review.fires) {
      expect(result.review.additionalContext).toContain("basou:review-reminded:call_script");
    }
  });
});

describe("isCodexRollout", () => {
  it("tells a rollout from a Claude Code transcript by its records", () => {
    expect(isCodexRollout([sessionMeta()])).toBe(true);
    expect(isCodexRollout([exec("c1", "ls")])).toBe(true);
    expect(
      isCodexRollout([
        { type: "user", message: { role: "user", content: "hi" } },
        { type: "assistant", message: { role: "assistant", content: [] } },
      ]),
    ).toBe(false);
    // The type alone is not enough: a rollout record carries its payload object.
    expect(isCodexRollout([{ type: "response_item", payload: "text" }])).toBe(false);
    expect(isCodexRollout([])).toBe(false);
  });
});
