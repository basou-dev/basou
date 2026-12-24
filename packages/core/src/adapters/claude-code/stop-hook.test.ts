import { describe, expect, it } from "vitest";
import { parseReviewRecordInput } from "../../review/review-record.js";
import {
  DEFAULT_STOP_HOOK_MIN_EDITS,
  evaluateStopHook,
  isShipAct,
  publishesWork,
  transcriptStartedAt,
} from "./stop-hook.js";
import type { ClaudeTranscriptRecord } from "./transcript-importer.js";

/** Build an assistant record carrying the given tool_use items. */
function assistant(tools: Array<Record<string, unknown>>): ClaudeTranscriptRecord {
  return {
    type: "assistant",
    timestamp: "2026-06-24T00:00:00.000Z",
    message: { content: tools.map((t) => ({ type: "tool_use", ...t })) },
  };
}

/** N distinct read-only Bash commands as one assistant record. */
function bashes(n: number): ClaudeTranscriptRecord {
  return assistant(
    Array.from({ length: n }, (_, i) => ({ name: "Bash", input: { command: `echo ${i}` } })),
  );
}

/** N file edits as one assistant record. */
function edits(n: number): ClaudeTranscriptRecord {
  return assistant(
    Array.from({ length: n }, (_, i) => ({ name: "Edit", input: { file_path: `/x/f${i}.ts` } })),
  );
}

/** One assistant record running a single Bash command. */
function bash(command: string): ClaudeTranscriptRecord {
  return assistant([{ name: "Bash", input: { command } }]);
}

/** An AskUserQuestion tool_use offering the given option labels for one question. */
function ask(id: string, question: string, options: string[]): Record<string, unknown> {
  return {
    name: "AskUserQuestion",
    id,
    input: { questions: [{ question, options: options.map((label) => ({ label })) }] },
  };
}

/** The result record carrying the chosen answers, linked back by tool_use_id. */
function askResult(id: string, answers: Record<string, string>): ClaudeTranscriptRecord {
  return {
    type: "user",
    toolUseResult: { answers },
    message: { content: [{ type: "tool_result", tool_use_id: id }] },
  };
}

describe("evaluateStopHook (content-aware trigger)", () => {
  it("stays silent for a read-only Bash session (no edits / no strong signal)", () => {
    // The core precision fix: pure exploration (ls / grep / echo) is NOT
    // substantive no matter how many commands, so the hook does not nag.
    const result = evaluateStopHook({ records: [bashes(8)], stopHookActive: false });
    expect(result.kind).toBe("silent");
    if (result.kind !== "silent") throw new Error("expected silent");
    expect(result.reason).toBe("not_substantive");
    expect(result.commandCount).toBe(8);
    expect(result.fileCount).toBe(0);
  });

  it("nudges when the session edited enough files but recorded nothing", () => {
    const result = evaluateStopHook({ records: [edits(2)], stopHookActive: false });
    expect(result.kind).toBe("nudge");
    if (result.kind !== "nudge") throw new Error("expected nudge");
    expect(result.fileCount).toBe(2);
    expect(result.additionalContext).toContain(
      "This session edited 2 files but recorded no decisions or next step.",
    );
    // Only a Codex reading counts files git observed; a Claude Code count is
    // the transcript's own edits.
    expect(result.additionalContext).not.toContain("git shows");
    expect(result.additionalContext).toContain("basou decision capture");
    expect(result.additionalContext).toContain("basou note");
    // It must give the model an out so it does not fabricate decisions.
    expect(result.additionalContext).toContain("just stop");
  });

  it("the nudge states the capture input shape the command actually accepts", () => {
    // This text is what basou injects into a RUNNING session, so it is the one
    // place a stale input shape does real damage: an agent following it
    // literally is the caller. It named only `title` as required while `kind`
    // was the field whose omission failed silently.
    const result = evaluateStopHook({ records: [edits(2)], stopHookActive: false });
    if (result.kind !== "nudge") throw new Error("expected nudge");
    expect(result.additionalContext).toContain('"title" and "kind" required');
    expect(result.additionalContext).toContain('"track"');
    expect(result.additionalContext).toContain('"decision"');
    expect(result.additionalContext).not.toContain('"title" required, plus optional');
  });

  it("the nudge tells the agent to pass the next step through a quoted heredoc", () => {
    // Recommending `basou note "<text>"` made agents put Markdown backticks
    // inside double quotes, where the shell ran them as commands and recorded
    // their output in place of the text. The recommended form must keep the
    // shell out of the text.
    const result = evaluateStopHook({ records: [edits(2)], stopHookActive: false });
    if (result.kind !== "nudge") throw new Error("expected nudge");
    expect(result.additionalContext).not.toContain('basou note "');
    // Shown on three lines: typed on one line, the words after <<'EOF' are
    // unquoted shell words again, so backticks there still run.
    expect(result.additionalContext).toMatch(
      /\n\s*basou note <<'EOF'\n\s*<what you would do next>\n\s*EOF\n/,
    );
    expect(result.additionalContext).not.toContain("basou note <<'EOF' ...");
    // Commands run in all three cases, but only double quotes and an unquoted
    // heredoc record their output as the text (on the <<'EOF' line the note
    // fails or records something else), so the claim is scoped to those two.
    expect(result.additionalContext).toContain(
      "or on that same line, the shell runs backticks and $(...) in the text as commands.",
    );
    expect(result.additionalContext).toContain(
      "In double quotes or an unquoted heredoc their output is then recorded in place of the text.",
    );
  });

  it("stays silent for a single trivial edit (below the edit threshold)", () => {
    const result = evaluateStopHook({ records: [edits(1)], stopHookActive: false });
    expect(result.kind).toBe("silent");
    if (result.kind !== "silent") throw new Error("expected silent");
    expect(result.reason).toBe("not_substantive");
  });

  it("uses DEFAULT_STOP_HOOK_MIN_EDITS as the inclusive edit boundary", () => {
    const below = evaluateStopHook({
      records: [edits(DEFAULT_STOP_HOOK_MIN_EDITS - 1)],
      stopHookActive: false,
    });
    expect(below.kind).toBe("silent");
    const at = evaluateStopHook({
      records: [edits(DEFAULT_STOP_HOOK_MIN_EDITS)],
      stopHookActive: false,
    });
    expect(at.kind).toBe("nudge");
  });

  it("honors a custom minEdits threshold", () => {
    const result = evaluateStopHook({ records: [edits(1)], stopHookActive: false, minEdits: 1 });
    expect(result.kind).toBe("nudge");
  });

  it("treats a free-form AskUserQuestion answer as a decision point (substantive)", () => {
    // A free-text reply matches no offered option → the importer does NOT
    // auto-derive it → it is an uncaptured conversational decision worth a nudge.
    const id = "toolu_freeform";
    const records = [
      assistant([ask(id, "Which approach?", ["Approach A", "Approach B"])]),
      askResult(id, { "Which approach?": "Actually, let's reconsider the whole thing" }),
    ];
    const result = evaluateStopHook({ records, stopHookActive: false });
    expect(result.kind).toBe("nudge");
    if (result.kind !== "nudge") throw new Error("expected nudge");
    expect(result.decisionPointCount).toBe(1);
    expect(result.fileCount).toBe(0);
    // The lead clause must describe what actually fired, not misreport "edited 0
    // files" when the trigger was a decision point.
    expect(result.additionalContext).toContain("open-ended question");
    expect(result.additionalContext).not.toContain("edited 0 files");
  });

  it("does NOT treat an exact-option AskUserQuestion answer as a decision point", () => {
    // A confirmed selection is auto-derived as a decision by the importer, so it
    // is not uncaptured and must not, alone, make a session substantive.
    const id = "toolu_exact";
    const records = [
      assistant([ask(id, "Which approach?", ["Approach A", "Approach B"])]),
      askResult(id, { "Which approach?": "Approach A" }),
    ];
    const result = evaluateStopHook({ records, stopHookActive: false });
    expect(result.kind).toBe("silent");
    if (result.kind !== "silent") throw new Error("expected silent");
    expect(result.reason).toBe("not_substantive");
    expect(result.decisionPointCount).toBe(0);
  });

  it("stays silent once a capture verb ran this session (at a segment boundary)", () => {
    for (const command of [
      "basou decision capture <<'JSON'\n[]\nJSON",
      "basou decision record --title x",
      'basou note "next step"',
      // The form the nudge recommends (text on stdin through a quoted heredoc),
      // and the file form.
      "basou note <<'EOF'\nnext step with `backticks`\nEOF",
      "basou note --file next.txt",
      "node /abs/repo/packages/cli/dist/index.js note <<'EOF'\nnext step\nEOF",
      'cd /repo && basou note "from a chained command"',
      'echo prep; basou note "after a semicolon"',
      "false || basou decision capture --file d.json",
      // The CLI invoked via its node path — how a non-interactive context runs
      // it when `basou` is a shell alias not on PATH (the SessionStart hook does
      // the same). These must count as a capture, or a session that recorded its
      // intent this way is falsely nudged.
      "node /abs/repo/packages/cli/dist/index.js decision capture --file d.json",
      'node /abs/repo/packages/cli/dist/index.js note "next step"',
      // npm-install path tail (`@basou/cli/dist/index.js`) is recognized too.
      "/usr/bin/node /opt/lib/node_modules/@basou/cli/dist/index.js decision record --title x",
      'cd /repo && node /abs/repo/packages/cli/dist/index.js note "chained node path"',
    ]) {
      const records = [edits(3), assistant([{ name: "Bash", input: { command } }])];
      const result = evaluateStopHook({ records, stopHookActive: false });
      expect(result.kind, command).toBe("silent");
      if (result.kind !== "silent") throw new Error("expected silent");
      expect(result.reason).toBe("already_captured");
    }
  });

  it("counts a capture run by a quoted entry, by the binary's path, or through `command`", () => {
    for (const command of [
      'node "/x/cli/dist/index.js" note',
      "node '/x y/packages/cli/dist/index.js' decision record",
      'node "$HOME/w/packages/cli/dist/index.js" decision capture < d.json',
      'cd /w && /usr/bin/node "/x/@basou/cli/dist/index.js" note',
      "command basou note <<'EOF'\nnext\nEOF",
      "cd /w; command basou decision capture",
      "/opt/homebrew/bin/basou note",
      "command /opt/homebrew/bin/basou note",
    ]) {
      const result = evaluateStopHook({
        records: [edits(2), bash(command)],
        stopHookActive: false,
      });
      expect(result.kind === "silent" && result.reason, command).toBe("already_captured");
    }
    for (const command of [
      "echo 'node \"/x/cli/dist/index.js\" note'",
      'node "/x/other/dist/index.js" note',
      'node "/x/cli/dist/index.js" orient',
      "command -v basou note",
      "command basou orient",
      "notbasou note",
      "/x/notbasou note",
      "basou-dev note",
    ]) {
      const result = evaluateStopHook({
        records: [edits(2), bash(command)],
        stopHookActive: false,
      });
      expect(result.kind, command).toBe("nudge");
    }
  });

  it("does not treat an unrelated basou command as a capture", () => {
    const records = [edits(2), assistant([{ name: "Bash", input: { command: "basou orient" } }])];
    const result = evaluateStopHook({ records, stopHookActive: false });
    expect(result.kind).toBe("nudge");
  });

  it("does not treat a capture verb merely MENTIONED in another command as a capture", () => {
    // A capture verb inside a quoted argument (grep/echo) must not permanently
    // silence the nudge — it only counts when it starts a command segment.
    for (const command of [
      'rg "basou note" packages/',
      'echo "run basou decision capture later"',
      // A node-path invocation mentioned inside another command's argument must
      // also not count — the invocation must start a command segment.
      'echo "run node /a/cli/dist/index.js note later"',
      'rg "cli/dist/index.js note" packages/',
      // An unrelated project's `node …/index.js` is NOT Basou's CLI: the node
      // arm is anchored to the `cli/dist/index.js` tail, so this still nudges.
      "node ./scripts/index.js note draft",
      "node ./dist/index.js decision capture --file d.json",
    ]) {
      const records = [edits(2), assistant([{ name: "Bash", input: { command } }])];
      const result = evaluateStopHook({ records, stopHookActive: false });
      expect(result.kind, command).toBe("nudge");
    }
  });

  it("stays silent (loop guard) when stop_hook_active is true, even if substantive + uncaptured", () => {
    const result = evaluateStopHook({ records: [edits(5)], stopHookActive: true });
    expect(result.kind).toBe("silent");
    if (result.kind !== "silent") throw new Error("expected silent");
    expect(result.reason).toBe("stop_hook_active");
  });

  it("loop guard takes precedence over the already-captured reason", () => {
    const records = [edits(3), assistant([{ name: "Bash", input: { command: "basou note x" } }])];
    const result = evaluateStopHook({ records, stopHookActive: true });
    expect(result.kind).toBe("silent");
    if (result.kind !== "silent") throw new Error("expected silent");
    expect(result.reason).toBe("stop_hook_active");
  });

  it("ignores non-assistant records and malformed tool shapes defensively", () => {
    const records: ClaudeTranscriptRecord[] = [
      { type: "user", message: { content: [{ type: "text", text: "hi" }] } },
      { type: "assistant", message: { content: "not-an-array" } },
      { type: "assistant", message: {} },
      {},
      // Bash tool_use with no input.command still counts toward commandCount.
      assistant([{ name: "Bash" }]),
      edits(2),
    ];
    const result = evaluateStopHook({ records, stopHookActive: false });
    expect(result.kind).toBe("nudge");
    if (result.kind !== "nudge") throw new Error("expected nudge");
    expect(result.fileCount).toBe(2);
    expect(result.commandCount).toBe(1);
  });

  it("stays silent for an empty transcript", () => {
    const result = evaluateStopHook({ records: [], stopHookActive: false });
    expect(result.kind).toBe("silent");
    if (result.kind !== "silent") throw new Error("expected silent");
    expect(result.reason).toBe("not_substantive");
  });

  it("counts edits across multiple records, ignoring read-only Bash for the trigger", () => {
    const records = [
      assistant([
        { name: "Bash", input: { command: "ls" } },
        { name: "Edit", input: { file_path: "/x/a.ts" } },
        { name: "Write", input: { file_path: "/x/b.ts" } },
        { name: "NotebookEdit", input: { notebook_path: "/x/c.ipynb" } },
      ]),
      assistant([{ name: "Bash", input: { command: "pwd" } }]),
    ];
    const result = evaluateStopHook({ records, stopHookActive: false });
    expect(result.kind).toBe("nudge");
    if (result.kind !== "nudge") throw new Error("expected nudge");
    expect(result.commandCount).toBe(2);
    expect(result.fileCount).toBe(3);
  });

  it("attaches a no_ship_act review verdict to an ordinary (non-shipping) session", () => {
    // The review field is additive: an edit-only session that never shipped owes
    // no review, and the capture verdict is unchanged by its presence.
    const result = evaluateStopHook({ records: [edits(2)], stopHookActive: false });
    expect(result.kind).toBe("nudge");
    expect(result.review).toEqual({ fires: false, reason: "no_ship_act" });
  });
});

describe("evaluateStopHook (review gate)", () => {
  it("fires when a substantive-code session shipped (git push) without a review record", () => {
    const result = evaluateStopHook({
      records: [edits(2), bash("git push origin main")],
      stopHookActive: false,
    });
    expect(result.review.fires).toBe(true);
    if (!result.review.fires) throw new Error("expected review to fire");
    expect(result.review.additionalContext).toContain("basou review record");
    expect(result.review.additionalContext).toContain("shipped");
    // It gives the model an out so it does not fabricate a review.
    expect(result.review.additionalContext).toContain("just stop");
  });

  it("names the shape of each optional field as review record takes it, and where the whole shape is", () => {
    const result = evaluateStopHook({
      records: [edits(2), bash("git push origin main")],
      stopHookActive: false,
    });
    if (!result.review.fires) throw new Error("expected review to fire");
    const text = result.review.additionalContext;
    expect(text).toContain('"findings" (a list of objects: { "title"');
    expect(text).toContain('"blocked" (a list of objects: { "title", "reason"');
    expect(text).toContain("`basou review record --help` shows the whole shape.");
    // The values as the text names them.
    const valuesOf = (pattern: RegExp): string[] => {
      const m = pattern.exec(text);
      if (m === null) throw new Error(`not in the text: ${pattern}`);
      return [...(m[1] as string).matchAll(/"([^"]+)"/g)].map((v) => v[1] as string);
    };
    const verdicts = valuesOf(/"verdict" \(one of ((?:"[^"]+"(?:, )?)+)\)/);
    const severities = valuesOf(/"severity" of ((?:"[^"]+"(?: \/ )?)+)/);
    const reasons = valuesOf(/"reason" of ((?:"[^"]+"(?: \/ )?)+)/);
    // It names every value review record takes, and nothing else...
    expect(verdicts).toEqual(["pass", "needs-attention", "fail"]);
    expect(severities).toEqual(["high", "medium", "low"]);
    expect(reasons).toEqual(["spec-deviation", "design-reversal"]);
    // ...and review record takes each one it names.
    for (const verdict of verdicts) {
      const review = parseReviewRecordInput(
        JSON.stringify({
          reviewer: "r",
          target: "t",
          verdict,
          findings: severities.map((severity) => ({
            title: "f",
            severity,
            location: "a.ts:1",
            summary: "s",
          })),
          blocked: reasons.map((reason) => ({ title: "b", reason, why: "w" })),
        }),
      );
      expect(review.verdict).toBe(verdict);
    }
    // A finding written as a string, which the text no longer leaves open, is refused.
    expect(() =>
      parseReviewRecordInput(JSON.stringify({ reviewer: "r", target: "t", findings: ["f"] })),
    ).toThrow("findings[0] must be a JSON object.");
  });

  it("fires for each built-in ship act at a segment boundary", () => {
    for (const command of [
      "git push",
      "git push --force-with-lease origin feat/x",
      "git merge main",
      "gh pr create --fill",
      "gh pr merge 146 --squash",
      "cd /repo && git push",
      "npm run build; git push",
      "false || gh pr merge 1",
    ]) {
      const result = evaluateStopHook({
        records: [edits(2), bash(command)],
        stopHookActive: false,
      });
      expect(result.review.fires, command).toBe(true);
    }
  });

  it("stays silent (no_ship_act) when nothing was shipped", () => {
    const result = evaluateStopHook({
      records: [edits(3), bash("git status"), bash("git commit -m x")],
      stopHookActive: false,
    });
    expect(result.review).toEqual({ fires: false, reason: "no_ship_act" });
  });

  it("does not treat a ship verb merely MENTIONED in another command as a ship act", () => {
    for (const command of [
      'echo "git push"',
      'rg "gh pr create" docs/',
      "git pushd", // not a real verb; must not match `git push`
    ]) {
      const result = evaluateStopHook({
        records: [edits(2), bash(command)],
        stopHookActive: false,
      });
      expect(result.review, command).toEqual({ fires: false, reason: "no_ship_act" });
    }
  });

  it("does not classify hyphenated read-only siblings (git merge-base / merge-tree) as ship acts", () => {
    // `\b` would treat the hyphen as a boundary and match these common read-only
    // commands; the `(?![-\w])` lookahead must keep them out.
    for (const command of [
      "git merge-base HEAD main",
      "git merge-tree $(git merge-base A B) A B",
    ]) {
      const result = evaluateStopHook({
        records: [edits(2), bash(command)],
        stopHookActive: false,
      });
      expect(result.review, command).toEqual({ fires: false, reason: "no_ship_act" });
    }
  });

  it("does not classify a dry-run push (--dry-run / -n) as a ship act", () => {
    for (const command of [
      "git push --dry-run",
      "git push -n origin main",
      "git push --dry-run --force-with-lease origin feat/x",
    ]) {
      const result = evaluateStopHook({
        records: [edits(2), bash(command)],
        stopHookActive: false,
      });
      expect(result.review, command).toEqual({ fires: false, reason: "no_ship_act" });
    }
  });

  it("still fires on a real push when an unrelated -n belongs to another command in the line", () => {
    // The dry-run exclusion is scoped to the push's own segment, so `-n` on a
    // preceding command must not clear a real push.
    const result = evaluateStopHook({
      records: [edits(2), bash("git commit -n -m wip && git push origin main")],
      stopHookActive: false,
    });
    expect(result.review.fires).toBe(true);
  });

  it("still fires on a force push (a real ship, not a dry run)", () => {
    const result = evaluateStopHook({
      records: [edits(2), bash("git push --force-with-lease origin feat/x")],
      stopHookActive: false,
    });
    expect(result.review.fires).toBe(true);
  });

  it("stays silent (not_substantive_code) when a ship act had too few file edits", () => {
    const result = evaluateStopHook({
      records: [edits(1), bash("git push")],
      stopHookActive: false,
    });
    expect(result.review).toEqual({ fires: false, reason: "not_substantive_code" });
  });

  it("a free-form decision point alone does NOT make the review gate fire (code only)", () => {
    // The review gate keys on file edits, not on the capture gate's decision
    // point — you review shipped code, not a conversation.
    const id = "toolu_rev_free";
    const records = [
      assistant([ask(id, "Which approach?", ["A", "B"])]),
      askResult(id, { "Which approach?": "let's reconsider entirely" }),
      bash("git push"),
    ];
    const result = evaluateStopHook({ records, stopHookActive: false });
    expect(result.review).toEqual({ fires: false, reason: "not_substantive_code" });
  });

  it("stays silent (already_reviewed) once a review record ran this session", () => {
    for (const command of [
      "basou review record <<'JSON'\n{}\nJSON",
      "basou review record --file r.json",
      "cd /repo && basou review record --file r.json",
      "node /abs/repo/packages/cli/dist/index.js review record --file r.json",
      "/usr/bin/node /opt/node_modules/@basou/cli/dist/index.js review record",
    ]) {
      const result = evaluateStopHook({
        records: [edits(2), bash("git push"), bash(command)],
        stopHookActive: false,
      });
      expect(result.review, command).toEqual({ fires: false, reason: "already_reviewed" });
    }
  });

  it("does not treat a review verb merely MENTIONED in another command as a review record", () => {
    const result = evaluateStopHook({
      records: [edits(2), bash("git push"), bash('echo "run basou review record later"')],
      stopHookActive: false,
    });
    expect(result.review.fires).toBe(true);
  });

  it("does not treat an unrelated basou command as a review record", () => {
    const result = evaluateStopHook({
      records: [edits(2), bash("git push"), bash("basou orient")],
      stopHookActive: false,
    });
    expect(result.review.fires).toBe(true);
  });

  it("is independent of the capture gate: a captured session can still owe a review", () => {
    // Capture is satisfied (decision capture ran) but the session shipped code
    // without a review record — the review gate must still fire.
    const result = evaluateStopHook({
      records: [edits(2), bash("basou decision capture <<'JSON'\n[]\nJSON"), bash("git push")],
      stopHookActive: false,
    });
    expect(result.kind).toBe("silent");
    if (result.kind !== "silent") throw new Error("expected silent");
    expect(result.reason).toBe("already_captured");
    expect(result.review.fires).toBe(true);
  });

  it("the loop guard suppresses the review gate too", () => {
    const result = evaluateStopHook({
      records: [edits(3), bash("git push")],
      stopHookActive: true,
    });
    expect(result.review).toEqual({ fires: false, reason: "stop_hook_active" });
  });
});

/** One assistant record running a single Bash command, with a tool_use id. */
function ship(command: string, id: string): ClaudeTranscriptRecord {
  return assistant([{ name: "Bash", id, input: { command } }]);
}

/**
 * The ways the tool records a Stop hook's output in the transcript, as observed:
 * the feedback a blocked turn continues from, the blocking-error attachment,
 * and the turn's Stop summary (blocking errors, or additional context when the
 * hook does not block).
 */
const hookOutputRecords = {
  feedback: (text: string): ClaudeTranscriptRecord => ({
    type: "user",
    isMeta: true,
    message: { role: "user", content: `Stop hook feedback:\n${text}` },
  }),
  attachment: (text: string): ClaudeTranscriptRecord => ({
    type: "attachment",
    attachment: {
      type: "hook_blocking_error",
      hookName: "Stop",
      hookEvent: "Stop",
      blockingError: { blockingError: text, command: "node cli/dist/index.js hook stop" },
    },
  }),
  summaryError: (text: string): ClaudeTranscriptRecord => ({
    type: "system",
    subtype: "stop_hook_summary",
    hookErrors: [text],
    hookAdditionalContext: [],
  }),
  summaryContext: (text: string): ClaudeTranscriptRecord => ({
    type: "system",
    subtype: "stop_hook_summary",
    hookErrors: [],
    hookAdditionalContext: [text],
  }),
  // The tool's copy of a hook's raw output, kept beside what the agent is
  // given (observed for other hooks with `content` empty and the hook's JSON
  // in `stdout`).
  rawOutput: (text: string): ClaudeTranscriptRecord => ({
    type: "attachment",
    attachment: {
      type: "hook_success",
      hookName: "Stop",
      hookEvent: "Stop",
      content: "",
      stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: text } }),
      stderr: "",
      exitCode: 0,
      command: "node cli/dist/index.js hook stop",
    },
  }),
};

/** The review reminder the gate gives for `records`; fails the test if none. */
function reminderFor(records: ClaudeTranscriptRecord[]): string {
  const result = evaluateStopHook({ records, stopHookActive: false });
  if (!result.review.fires) throw new Error(`expected a reminder, got ${result.review.reason}`);
  return result.review.additionalContext;
}

describe("evaluateStopHook (review gate, once per ship)", () => {
  it("names the newest ship it covers in its lead line", () => {
    const text = reminderFor([edits(2), ship("git push origin main", "toolu_A")]);
    const lead = text.split("\n")[0] ?? "";
    expect(lead).toContain("recorded no review (basou:review-reminded:toolu_A).");
    // It says it will not come again for this ship, what it counts, and what to
    // do about a review that has not returned yet.
    expect(text).toContain("it is not repeated for this ship.");
    expect(text).toContain("a change made through the shell is not counted");
    expect(text).toContain("If a review is still running, record it when it returns");
  });

  it("stays silent on a later turn that shipped nothing", () => {
    // The reported fault: after one reminder, every later turn ended with it
    // again until a review was recorded, though nothing new was shipped.
    const shipped = [edits(2), ship("git push origin main", "toolu_A")];
    const after: ClaudeTranscriptRecord[] = [
      ...shipped,
      hookOutputRecords.feedback(reminderFor(shipped)),
    ];
    for (const later of [[bashes(3)], [edits(4)], []]) {
      const records = [...after, ...later];
      const result = evaluateStopHook({ records, stopHookActive: false });
      expect(result.review).toEqual({ fires: false, reason: "already_reminded" });
    }
  });

  it("finds the mark where the agent was shown the reminder", () => {
    const shipped = [edits(2), ship("git push", "toolu_A")];
    const text = reminderFor(shipped);
    for (const render of [hookOutputRecords.feedback, hookOutputRecords.attachment]) {
      const result = evaluateStopHook({
        records: [...shipped, render(text), bashes(1)],
        stopHookActive: false,
      });
      expect(result.review).toEqual({ fires: false, reason: "already_reminded" });
    }
  });

  it("does not take a mark found only in the tool's own bookkeeping as given", () => {
    // A system record (the turn's Stop summary) and the copy of a hook's raw
    // output are not what the agent was shown; a reminder recorded only there
    // may never have reached it.
    const shipped = [edits(2), ship("git push", "toolu_A")];
    const text = reminderFor(shipped);
    for (const render of [
      hookOutputRecords.summaryError,
      hookOutputRecords.summaryContext,
      hookOutputRecords.rawOutput,
    ]) {
      const result = evaluateStopHook({
        records: [...shipped, render(text), bashes(1)],
        stopHookActive: false,
      });
      expect(result.review.fires).toBe(true);
    }
  });

  it("reminds again for a new ship made after enough further edits", () => {
    const first = [edits(2), ship("git push", "toolu_A")];
    const records = [
      ...first,
      hookOutputRecords.feedback(reminderFor(first)),
      edits(2),
      ship("git push", "toolu_B"),
    ];
    expect(reminderFor(records)).toContain("(basou:review-reminded:toolu_B)");
  });

  it("does not remind for a new ship with too few edits since the last reminded ship", () => {
    // Merging the pull request the reminder was about ships nothing new.
    const first = [edits(3), ship("gh pr create --fill", "toolu_A")];
    const reminded = [...first, hookOutputRecords.feedback(reminderFor(first))];
    for (const between of [[], [edits(1)]]) {
      const records = [...reminded, ...between, ship("gh pr merge 12 --squash", "toolu_B")];
      const result = evaluateStopHook({ records, stopHookActive: false });
      expect(result.review).toEqual({ fires: false, reason: "not_substantive_code" });
    }
  });

  it("starts counting from the newest reminded ship when several were reminded", () => {
    // Two ships, each reminded about in turn: what follows is measured from the
    // second, not the first.
    const first = [edits(2), ship("git push", "toolu_A")];
    const second = [
      ...first,
      hookOutputRecords.feedback(reminderFor(first)),
      edits(2),
      ship("git push", "toolu_B"),
    ];
    const both = [...second, hookOutputRecords.feedback(reminderFor(second))];
    expect(
      evaluateStopHook({ records: [...both, bashes(2)], stopHookActive: false }).review,
    ).toEqual({ fires: false, reason: "already_reminded" });
    expect(
      evaluateStopHook({
        records: [...both, edits(1), ship("git push", "toolu_C")],
        stopHookActive: false,
      }).review,
    ).toEqual({ fires: false, reason: "not_substantive_code" });
    expect(reminderFor([...both, edits(2), ship("git push", "toolu_C")])).toContain(
      "(basou:review-reminded:toolu_C)",
    );
  });

  it("counts an edit after a ship in the same record toward the next ship", () => {
    const record = assistant([
      { name: "Bash", id: "toolu_A", input: { command: "git push" } },
      { name: "Edit", input: { file_path: "/x/a.ts" } },
      { name: "Edit", input: { file_path: "/x/b.ts" } },
    ]);
    expect(evaluateStopHook({ records: [record], stopHookActive: false }).review).toEqual({
      fires: false,
      reason: "not_substantive_code",
    });
  });

  it("counts only the edits made before the newest ship", () => {
    // Edits after a ship have not been shipped; they count toward the next one.
    const shippedThenEdited = [edits(1), ship("git push", "toolu_A"), edits(5)];
    expect(evaluateStopHook({ records: shippedThenEdited, stopHookActive: false }).review).toEqual({
      fires: false,
      reason: "not_substantive_code",
    });
    const shippedAgain = [...shippedThenEdited, ship("git push", "toolu_B")];
    expect(reminderFor(shippedAgain)).toContain("(basou:review-reminded:toolu_B)");
  });

  it("covers every ship up to the newest one it names", () => {
    const turn = [
      edits(2),
      ship("git push -u origin feat", "toolu_A"),
      ship("gh pr create", "toolu_B"),
    ];
    const text = reminderFor(turn);
    expect(text).toContain("(basou:review-reminded:toolu_B)");
    expect(text).not.toContain("toolu_A");
    const result = evaluateStopHook({
      records: [...turn, hookOutputRecords.feedback(text), bashes(1)],
      stopHookActive: false,
    });
    expect(result.review).toEqual({ fires: false, reason: "already_reminded" });
  });

  it("counts a mark only when it names a ship act in what was read", () => {
    const shipped = [edits(2), ship("git push", "toolu_A")];
    for (const elsewhere of [
      "basou:review-reminded:toolu_OTHER",
      "basou:review-reminded:",
      "basou:review-reminded toolu_A",
    ]) {
      const result = evaluateStopHook({
        records: [...shipped, hookOutputRecords.feedback(elsewhere)],
        stopHookActive: false,
      });
      expect(result.review.fires, elsewhere).toBe(true);
    }
  });

  it("counts a mark naming a ship act wherever it sits in the transcript", () => {
    // The answer depends on the id, not on which record carries the mark, so an
    // agent quoting the reminder (or a copy of the conversation) changes nothing.
    const shipped = [edits(2), ship("git push", "toolu_A")];
    const quoted: ClaudeTranscriptRecord = {
      type: "assistant",
      message: { content: [{ type: "text", text: "Noted (basou:review-reminded:toolu_A)." }] },
    };
    const result = evaluateStopHook({ records: [...shipped, quoted], stopHookActive: false });
    expect(result.review).toEqual({ fires: false, reason: "already_reminded" });
  });

  it("reminds again about a ship act that has no id, as before marks existed", () => {
    const shipped = [edits(2), bash("git push")];
    const text = reminderFor(shipped);
    expect(text).not.toContain("basou:review-reminded");
    expect(text).not.toContain("not repeated for this ship");
    const result = evaluateStopHook({
      records: [...shipped, hookOutputRecords.feedback(text), bashes(1)],
      stopHookActive: false,
    });
    expect(result.review.fires).toBe(true);
  });

  it("treats a ship act whose id a mark cannot carry as having no id", () => {
    // A mark is read back up to the first character outside [A-Za-z0-9_-], so
    // such an id could never be matched; no once-per-ship promise is made.
    const shipped = [edits(2), ship("git push", "toolu.01X")];
    const text = reminderFor(shipped);
    expect(text).not.toContain("basou:review-reminded");
    expect(text).not.toContain("not repeated for this ship");
    const result = evaluateStopHook({
      records: [...shipped, hookOutputRecords.feedback(text), bashes(1)],
      stopHookActive: false,
    });
    expect(result.review.fires).toBe(true);
  });

  it("a recorded review still silences it, marks or not", () => {
    const first = [edits(2), ship("git push", "toolu_A")];
    const records = [
      ...first,
      hookOutputRecords.feedback(reminderFor(first)),
      bash("basou review record --file r.json"),
      edits(2),
      ship("git push", "toolu_B"),
    ];
    expect(evaluateStopHook({ records, stopHookActive: false }).review).toEqual({
      fires: false,
      reason: "already_reviewed",
    });
  });

  it("never reminds where counting every ship and every edit read would not", () => {
    // Every sequence of up to seven steps over: an edit, a new ship, and the
    // tool recording a reminder for the newest ship so far. Wherever the gate
    // fires, the rule before marks (any ship, edits >= the threshold over all
    // that was read, no review) fires too.
    const steps = ["edit", "ship", "remind"] as const;
    let checked = 0;
    const walk = (prefix: Array<(typeof steps)[number]>): void => {
      if (prefix.length > 0) {
        const records: ClaudeTranscriptRecord[] = [];
        let ships = 0;
        let editCount = 0;
        for (const step of prefix) {
          if (step === "edit") {
            records.push(edits(1));
            editCount += 1;
          } else if (step === "ship") {
            ships += 1;
            records.push(ship("git push", `toolu_${ships}`));
          } else if (ships > 0) {
            records.push(hookOutputRecords.feedback(`(basou:review-reminded:toolu_${ships})`));
          }
        }
        const result = evaluateStopHook({ records, stopHookActive: false });
        const before = ships > 0 && editCount >= DEFAULT_STOP_HOOK_MIN_EDITS;
        if (result.review.fires) expect(before, prefix.join(",")).toBe(true);
        checked += 1;
      }
      if (prefix.length < 7) for (const step of steps) walk([...prefix, step]);
    };
    walk([]);
    expect(checked).toBe(3 + 9 + 27 + 81 + 243 + 729 + 2187);
  });
});

describe("evaluateStopHook (a call that failed)", () => {
  const made = (id: string, name: string, input: Record<string, unknown>, error?: string) => [
    assistant([{ name, id, input }]),
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: id,
            ...(error !== undefined ? { is_error: true, content: error } : { content: "ok" }),
          },
        ],
      },
    },
  ];
  const verdict = (...records: ClaudeTranscriptRecord[][]) =>
    evaluateStopHook({ records: records.flat(), stopHookActive: false });
  const editA = made("e1", "Edit", { file_path: "/x/a.ts" });
  const editB = made("e2", "Edit", { file_path: "/x/b.ts" });
  const push = (error?: string) => made("s1", "Bash", { command: "git push" }, error);
  const recorded = (command: string, error?: string) => made("c1", "Bash", { command }, error);
  const silent = (result: ReturnType<typeof verdict>) =>
    result.kind === "silent" ? result.reason : "nudge";

  it("edits nothing", () => {
    const refused = made("e2", "Edit", { file_path: "/x/b.ts" }, "String to replace not found");
    expect(verdict(editA, refused).fileCount).toBe(1);
    expect(silent(verdict(editA, refused))).toBe("not_substantive");
    expect(silent(verdict(editA, editB))).toBe("nudge");
  });

  it("ships nothing", () => {
    expect(verdict(editA, editB, push("Exit code 1\n! [rejected]")).review).toEqual({
      fires: false,
      reason: "no_ship_act",
    });
    expect(verdict(editA, editB, push()).review.fires).toBe(true);
  });

  it("records nothing, unless basou says it did", () => {
    const refused = "Exit code 1\nNot a git repository.";
    expect(silent(verdict(editA, editB, recorded("basou note x", refused)))).toBe("nudge");
    expect(silent(verdict(editA, editB, recorded("basou note x")))).toBe("already_captured");
    // The command line recorded first, and failed at something after that.
    const [evt, decision] = [
      "evt_01MAJYTG5QTRMG9BH833S2J6A5",
      "decision_01MAGTECK8GK339NQ3T5H2HT2R",
    ];
    const line = (said: string) =>
      silent(verdict(editA, editB, recorded("basou note x && false", `Exit code 1\n${said}`)));
    for (const said of [
      `Recorded note ${evt} in ad-hoc session 01MAJY`,
      `Recorded ${decision} in session 01MAJY (running)`,
      `Recorded track ${decision} in ad-hoc session 01MAJY`,
      `Captured 1 decision in ad-hoc session 01MAJY:\n- ${decision}: A title`,
      `Captured 2 decisions in ad-hoc session 01MAJY:\n- ${decision}: A title`,
      `{"event_id":"${evt}","session_id":"s","session_mode":"ad-hoc","body":"next"}`,
      `{"decision_id":"${decision}","event_id":"${evt}","title":"x"}`,
      // The record was made, and closing its session was what failed.
      `Failed to finalize ad-hoc session\nRecorded ${evt} in session 01MAJY; do not rerun`,
    ]) {
      expect(line(said), said).toBe("already_captured");
    }
    // An id that another command on the line printed is no record made.
    for (const said of [
      `Voided ${decision} in ad-hoc session 01MAGT\n"kind" is required. Nothing was written.`,
      `{"event_id":"${evt}","session_id":"s","decision_id":"${decision}","mode":"ad-hoc"}`,
      `- ${decision}: A title`,
      "Recorded review by a of b in ad-hoc session 01MAJY.",
      "Would capture 1 decision (dry run; nothing written):",
    ]) {
      expect(line(said), said).toBe("nudge");
    }
    const reviewed = (error?: string) =>
      verdict(editA, editB, push(), recorded("basou review record < r.json", error)).review.fires;
    expect(reviewed()).toBe(false);
    expect(reviewed("Exit code 1\nReview input must be a JSON object")).toBe(true);
    const review = "Recorded review by a of b in ad-hoc session 01MAJY.";
    expect(reviewed(`Exit code 1\n${review}`)).toBe(false);
    expect(reviewed(`Exit code 1\n{"event_id":"${evt}","review":{}}`)).toBe(false);
    expect(reviewed(`Exit code 1\nRecorded ${evt} in session 01MAJY; do not rerun`)).toBe(false);
    expect(reviewed(`Exit code 1\nRecorded note ${evt} in ad-hoc session 01MAJY`)).toBe(true);
    expect(reviewed(`Exit code 1\n{"event_id":"${evt}","body":"next"}`)).toBe(true);
    // A result's text also comes in parts.
    const inParts = [
      assistant([{ name: "Bash", id: "c1", input: { command: "basou review record < r.json" } }]),
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "c1",
              is_error: true,
              content: [{ type: "text", text: review }],
            },
          ],
        },
      },
    ];
    expect(verdict(editA, editB, push(), inParts).review.fires).toBe(false);
  });
});

describe("publishesWork", () => {
  it("is a push that takes a branch along, or a pull request opened or merged", () => {
    for (const command of [
      "git push",
      "git push origin",
      "git push -u origin topic",
      "git push --force-with-lease origin +topic:main",
      "git push origin HEAD:refs/heads/topic 2>&1 | tail -3",
      "git push > out.log 2>&1",
      "git push --follow-tags",
      "git push --tags origin main",
      "git push origin v1.2.3 main",
      "git push origin tag v1.2.3 main",
      "git push origin 1.x",
      "git push origin 'topic'",
      "cd /w && git push",
      "git push --delete origin old; git push",
      "git push origin +topic",
      "git push origin v1.2.3:refs/heads/topic",
      "git push -o ci.skip",
      "git push origin topic --push-option ci.skip",
      "git push \\\n  origin topic",
      'git commit -m "it\'s (done); really" && git push',
      "git push # don't wait",
      "(cd /w && git push)",
      'out="$(git push 2>&1)"; echo "$out"',
      'echo "$(( (1 + 2) * 3 ))"; git push',
      "cat <<'EOF' > notes\nit's\nEOF\ngit push",
      "cat <<-EOF\n\ttext\n\tEOF\ngit push",
      'jq . <<< "$x"\ngit push',
      'out="$( (cd /w); git push )"',
      'git push -u origin "$(git branch --show-current)"',
      "git push origin $(git branch --show-current)",
      'gh pr create --title "the \\" --dry-run \\" flag"',
      "gh pr create --fill",
      'gh pr create --title "add --help" --body x',
      "gh pr create --title 'Document --help (cli)' --fill",
      'gh pr create --title "feat: add --dry-run; docs" --body x',
      'gh pr create --title x --body "Adds --dry-run to import\n\nCloses #3"',
      "gh pr create --title x --body \"$(cat <<'EOF'\nSays \"no --dry-run\n--dry-run (it's off)\nEOF\n)\"",
      "gh pr merge 3 --squash",
    ]) {
      expect(publishesWork(command), command).toBe(true);
    }
  });

  it("is no other ship act, nor anything that is none", () => {
    for (const command of [
      "git merge topic",
      "git merge --abort",
      "git push --delete origin old",
      "git push -d origin old",
      "git push origin :old",
      "git push --tags",
      "git push origin --tags 2>&1",
      "git push origin v1.2.3",
      'git push origin "v1.2.3-rc.1"',
      "git push origin refs/tags/x",
      "git push origin tag x",
      "git push origin +:old",
      'git push origin ":$(git branch --show-current)"',
      "git push origin HEAD:refs/tags/v1.2.3",
      "git push origin v1.2.3:v1.2.3",
      "git push -o ci.skip origin --tags",
      "git push origin --tags --push-option ci.skip",
      "git push origin 1.2.3",
      "git push \\\n  origin --tags",
      "git push origin --tags # don't push topic",
      "git push origin fix#12 --delete",
      // Not a ship act for the review gate, so not one here.
      '"git" push',
      "git push origin \\\n  --delete old",
      "gh pr create --title 'feat(core): x' --body y --dry-run",
      "gh pr create \\\n  --title x \\\n  --dry-run",
      'gh pr create --body "$(cat notes.md)" --dry-run',
      "git push --help",
      "git push -h",
      "git push -n",
      "gh pr create --help",
      "gh pr create --dry-run",
      "gh pr merge -h",
      // No part of the line does it, whatever another part of it names.
      "gh issue create; gh pr create --help",
      "gh pr view 3; gh pr create --help",
    ]) {
      expect(publishesWork(command), command).toBe(false);
    }
    // The review gate reads these as ships, and only their text names one.
    for (const command of [
      "cat > docs/release.md <<'EOF'\ngit push origin main\nEOF",
      "cat <<EOF\ngit push",
      "cat <<E\nEND\ngit push\nE",
      'git commit -m "wip; git push later"',
      "git commit -m 'a\ngit push'",
    ]) {
      expect(isShipAct(command), command).toBe(true);
      expect(publishesWork(command), command).toBe(false);
    }
    for (const command of ["git status", "gh pr view 3", 'echo "git push"', "git pushd"]) {
      expect(isShipAct(command), command).toBe(false);
      expect(publishesWork(command), command).toBe(false);
    }
  });
});

describe("transcriptStartedAt", () => {
  it("returns the first record's timestamp", () => {
    expect(
      transcriptStartedAt([
        { type: "user", timestamp: "2026-09-16T09:00:00.000Z" },
        { type: "assistant", timestamp: "2026-09-16T09:05:00.000Z" },
      ]),
    ).toBe("2026-09-16T09:00:00.000Z");
  });

  it("scans past a leading record that carries no timestamp", () => {
    expect(
      transcriptStartedAt([
        { type: "summary", summary: "an earlier conversation" },
        { type: "user", timestamp: "2026-09-16T09:00:00.000Z" },
      ]),
    ).toBe("2026-09-16T09:00:00.000Z");
  });

  it("skips a timestamp that is not a parseable date", () => {
    expect(
      transcriptStartedAt([
        { type: "user", timestamp: "whenever" },
        { type: "user", timestamp: "2026-09-16T09:00:00.000Z" },
      ]),
    ).toBe("2026-09-16T09:00:00.000Z");
  });

  it("skips a timestamp that is not a string", () => {
    expect(
      transcriptStartedAt([
        { type: "user", timestamp: 1_758_000_000_000 },
        { type: "user", timestamp: "2026-09-16T09:00:00.000Z" },
      ]),
    ).toBe("2026-09-16T09:00:00.000Z");
  });

  it("returns undefined when no record carries one", () => {
    expect(transcriptStartedAt([{ type: "summary" }, { type: "user" }])).toBeUndefined();
  });

  it("returns undefined for an empty transcript", () => {
    expect(transcriptStartedAt([])).toBeUndefined();
  });
});
