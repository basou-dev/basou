import { describe, expect, it } from "vitest";
import {
  buildReminderHookCommand,
  findClaudeReminderHooks,
  removeClaudeReminderHooks,
  upsertClaudeReminderHooks,
} from "./reminder-hooks.js";

const cliEntry = "/abs/basou/packages/cli/dist/index.js";
const node = `node '${cliEntry}' hook`;
const wrap = "2>/dev/null || true";

const installed = {
  hooks: {
    PostToolUse: [
      {
        matcher: "Edit|Write|NotebookEdit|AskUserQuestion",
        hooks: [{ type: "command", command: `${node} post-tool-use ${wrap}`, timeout: 20 }],
      },
      {
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            if: "Bash(git *)",
            command: `${node} post-tool-use --ship-by git ${wrap}`,
            timeout: 20,
          },
          {
            type: "command",
            if: "Bash(gh *)",
            command: `${node} post-tool-use --ship-by gh ${wrap}`,
            timeout: 20,
          },
        ],
      },
    ],
    UserPromptSubmit: [
      { hooks: [{ type: "command", command: `${node} user-prompt-submit ${wrap}`, timeout: 20 }] },
    ],
  },
};

describe("buildReminderHookCommand", () => {
  it("quotes the entry and passes every flag on", () => {
    expect(buildReminderHookCommand("user-prompt-submit", { cliEntry: "/a b/it's.js" })).toBe(
      `node '/a b/it'\\''s.js' hook user-prompt-submit ${wrap}`,
    );
    expect(
      buildReminderHookCommand("post-tool-use", {
        cliEntry,
        shipBy: "gh",
        requireReview: true,
        minEdits: 5,
      }),
    ).toBe(`${node} post-tool-use --ship-by gh --require-review --min-edits 5 ${wrap}`);
  });
});

describe("upsertClaudeReminderHooks", () => {
  it("installs both into an empty file, and changes nothing the second time", () => {
    for (const empty of [undefined, null, {}]) {
      const first = upsertClaudeReminderHooks(empty, { cliEntry });
      expect(first).toEqual({ settings: installed, action: "installed" });
      expect(upsertClaudeReminderHooks(first.settings, { cliEntry }).action).toBe("unchanged");
    }
  });

  it("leaves everything else as it is, and does not touch its input", () => {
    const foreign = { matcher: "Edit", hooks: [{ type: "command", command: "lint" }] };
    const named = { hooks: [{ type: "command", command: "other-basou hook user-prompt-submit" }] };
    const before = {
      model: "opus",
      hooks: { PostToolUse: [foreign], UserPromptSubmit: [named], Stop: [{ hooks: [] }] },
    };
    const copy = structuredClone(before);
    const { settings } = upsertClaudeReminderHooks(before, { cliEntry });
    expect(before).toEqual(copy);
    expect(settings).toEqual({
      model: "opus",
      hooks: {
        PostToolUse: [foreign, ...installed.hooks.PostToolUse],
        UserPromptSubmit: [named, ...installed.hooks.UserPromptSubmit],
        Stop: [{ hooks: [] }],
      },
    });
    expect(removeClaudeReminderHooks(settings)).toEqual({ settings: copy, action: "removed" });
  });

  it("rewrites basou's own as a set when any of them is not what this install writes", () => {
    const review = upsertClaudeReminderHooks(installed, { cliEntry, requireReview: true });
    expect(review.action).toBe("updated");
    expect(upsertClaudeReminderHooks(review.settings, { cliEntry })).toEqual({
      settings: installed,
      action: "updated",
    });

    const edits: Array<(hooks: typeof installed.hooks) => void> = [
      (hooks) => hooks.PostToolUse.pop(),
      (hooks) => hooks.UserPromptSubmit.pop(),
      (hooks) => Object.assign(hooks.PostToolUse[0] ?? {}, { matcher: "*" }),
      (hooks) => Object.assign(hooks.PostToolUse[1]?.hooks[0] ?? {}, { if: "Bash(git push *)" }),
      (hooks) => Object.assign(hooks.PostToolUse[0]?.hooks[0] ?? {}, { timeout: 5 }),
      (hooks) => hooks.UserPromptSubmit.push(...structuredClone(hooks.UserPromptSubmit)),
    ];
    for (const edit of edits) {
      const changed = structuredClone(installed);
      edit(changed.hooks);
      const again = upsertClaudeReminderHooks(changed, { cliEntry });
      expect(again.action, String(edit)).toBe("updated");
      expect(again.settings, String(edit)).toEqual(installed);
    }
  });

  it("finds its own beside a foreign handler of the same group", () => {
    const lint = { type: "command", command: "lint" };
    const shared = structuredClone(installed);
    shared.hooks.UserPromptSubmit[0]?.hooks.push(lint as never);
    expect(upsertClaudeReminderHooks(shared, { cliEntry }).action).toBe("unchanged");
    expect(removeClaudeReminderHooks(shared).settings).toEqual({
      hooks: { UserPromptSubmit: [{ hooks: [lint] }] },
    });
    // Beside a hook on tool calls, the matcher stays: without it that one ran on every call.
    const matched = structuredClone(installed);
    matched.hooks.PostToolUse[0]?.hooks.push(lint as never);
    const [{ matcher } = { matcher: "" }] = installed.hooks.PostToolUse;
    expect(removeClaudeReminderHooks(matched).settings).toEqual({
      hooks: { PostToolUse: [{ matcher, hooks: [lint] }] },
    });
  });

  it("throws where an event cannot be read, rather than install half", () => {
    expect(() => upsertClaudeReminderHooks([], { cliEntry })).toThrow("not a JSON object");
    expect(() => upsertClaudeReminderHooks({ hooks: [] }, { cliEntry })).toThrow("'hooks' key");
    expect(() =>
      upsertClaudeReminderHooks({ hooks: { UserPromptSubmit: {} } }, { cliEntry }),
    ).toThrow("'hooks.UserPromptSubmit' key in Claude settings is not an array");
  });
});

describe("removeClaudeReminderHooks / findClaudeReminderHooks", () => {
  it("removes every one of basou's and the scaffold it leaves", () => {
    expect(removeClaudeReminderHooks(installed)).toEqual({ settings: {}, action: "removed" });
    const { UserPromptSubmit } = installed.hooks;
    expect(removeClaudeReminderHooks({ hooks: { UserPromptSubmit } }).settings).toEqual({});
  });

  it("is absent where there is none", () => {
    for (const settings of [null, {}, { hooks: 3 }, { hooks: { PostToolUse: "x" } }]) {
      const removal = removeClaudeReminderHooks(settings);
      expect(removal).toEqual({ settings: settings ?? {}, action: "absent" });
      expect(findClaudeReminderHooks(settings)).toEqual({ toolUse: null, prompt: null });
    }
  });

  it("reads the commands as registered", () => {
    expect(findClaudeReminderHooks(installed)).toEqual({
      toolUse: `${node} post-tool-use ${wrap}`,
      prompt: `${node} user-prompt-submit ${wrap}`,
    });
    const bare = {
      hooks: { UserPromptSubmit: [{ hooks: [{ command: "basou hook user-prompt-submit" }] }] },
    };
    expect(findClaudeReminderHooks(bare).prompt).toBe("basou hook user-prompt-submit");
  });
});
