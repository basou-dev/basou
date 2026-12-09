import { describe, expect, it } from "vitest";
import type { CodexRolloutRecord } from "./rollout-importer.js";
import { evaluateCodexStopHook, isCodexRollout } from "./stop-hook.js";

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
