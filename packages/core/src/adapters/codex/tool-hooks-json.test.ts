import { describe, expect, it } from "vitest";
import {
  buildCodexToolHookCommand,
  findBasouCodexToolHook,
  hasClaudeToolHook,
  removeCodexToolHook,
  upsertCodexToolHook,
} from "./tool-hooks-json.js";

const cliEntry = "/opt/node_modules/@basou/cli/dist/index.js";
const command = buildCodexToolHookCommand({ cliEntry });
const handler = { type: "command", command, timeout: 10, additionalContextLimit: 8000 };
const group = { matcher: "^(Bash|apply_patch|request_user_input)$", hooks: [handler] };
const foreign = { matcher: "Bash", hooks: [{ type: "command", command: "other-tool check" }] };
const claude = {
  matcher: "Edit|Write",
  hooks: [
    { type: "command", command: `node '${cliEntry}' hook post-tool-use 2>/dev/null || true` },
  ],
};
const file = (...groups: unknown[]) => ({ hooks: { PostToolUse: groups } });

describe("the Codex PostToolUse registration", () => {
  it("builds a command that fails open and carries the gates", () => {
    expect(command).toBe(`node '${cliEntry}' hook post-tool-use --codex 2>/dev/null || true`);
    expect(buildCodexToolHookCommand({ cliEntry, requireReview: true, minEdits: 4 })).toContain(
      " hook post-tool-use --codex --require-review --min-edits 4 2>",
    );
  });

  it("installs one group, and a second install changes nothing", () => {
    const first = upsertCodexToolHook(null, command);
    expect(first).toEqual({ action: "installed", hooksFile: file(group) });
    expect(upsertCodexToolHook(first.hooksFile, command)).toEqual({
      action: "unchanged",
      hooksFile: file(group),
    });
  });

  it("leaves other people's groups, and basou's for Claude Code, where they are", () => {
    const before = { ...file(foreign, claude), note: "kept" };
    const { hooksFile } = upsertCodexToolHook(before, command);
    expect(hooksFile).toEqual({ ...file(foreign, claude, group), note: "kept" });
    expect(before).toEqual({ ...file(foreign, claude), note: "kept" });
    const empty = { matcher: "x", hooks: [] };
    expect(upsertCodexToolHook(file(empty), command).hooksFile).toEqual(file(empty, group));
    expect(hasClaudeToolHook(hooksFile)).toBe(true);
    expect(hasClaudeToolHook(file(group, foreign))).toBe(false);
    expect(removeCodexToolHook(hooksFile)).toEqual({ action: "removed", hooksFile: before });
    expect(removeCodexToolHook(before).action).toBe("absent");
  });

  it("writes its group whole, in the place it had", () => {
    const old = {
      matcher: ".*",
      extra: 1,
      hooks: [{ ...handler, timeout: 600, async: true, onFailure: "block" }],
    };
    const { action, hooksFile } = upsertCodexToolHook(file(old, foreign), command);
    expect(action).toBe("updated");
    expect(hooksFile).toEqual(file(group, foreign));
  });

  it("leaves one of several, and takes its own out of a group it shares", () => {
    const shared = { matcher: "Bash", hooks: [...foreign.hooks, handler] };
    expect(upsertCodexToolHook(file(shared, group, group), command)).toEqual({
      action: "updated",
      hooksFile: file(foreign, group),
    });
    expect(upsertCodexToolHook(file(shared), command).hooksFile).toEqual(file(foreign, group));
  });

  it("finds the handler with the matcher that Codex's trust covers", () => {
    expect(findBasouCodexToolHook(file(foreign, group))).toEqual({
      command,
      groupIndex: 1,
      handlerIndex: 0,
      matcher: group.matcher,
      handler,
    });
    expect(findBasouCodexToolHook(file(foreign, claude))).toBeNull();
  });

  it("takes for its own what runs basou with --codex, and nothing else that holds the word", () => {
    const owns = (text: string) =>
      findBasouCodexToolHook(file({ hooks: [{ type: "command", command: text }] })) !== null;
    for (const text of [
      "basou hook post-tool-use --codex",
      "basou hook post-tool-use '--codex'",
      'basou hook post-tool-use "--codex" --min-edits 3',
      "basou hook post-tool-use\t--codex",
      "basou hook post-tool-use --require-review --codex || true",
      "sh -c 'basou hook post-tool-use --codex'",
    ]) {
      expect(owns(text), text).toBe(true);
    }
    for (const text of [
      "basou hook post-tool-use && other --codex",
      "basou hook post-tool-use; other --codex",
      "basou hook post-tool-use 2>/dev/null || other --codex",
      "basou hook post-tool-use --codex-like",
      "other hook post-tool-use --codex",
    ]) {
      expect(owns(text), text).toBe(false);
    }
  });

  it("refuses a file it cannot read as hooks", () => {
    expect(() => upsertCodexToolHook({ hooks: { PostToolUse: {} } }, command)).toThrow(
      "The 'hooks.PostToolUse' key in the Codex hooks.json is not an array.",
    );
    expect(() => upsertCodexToolHook({ hooks: [] }, command)).toThrow("is not an object");
  });
});
