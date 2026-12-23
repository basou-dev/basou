import { describe, expect, it } from "vitest";
import { STOP_HOOK_TIMEOUT_SECONDS } from "../claude-code/settings-hook.js";
import {
  buildCodexPromptHookCommand,
  findBasouCodexPromptHook,
  isBasouPromptHookCommand,
  removeCodexPromptHook,
  upsertCodexPromptHook,
} from "./prompt-hooks-json.js";

const entry = "/abs/basou/packages/cli/dist/index.js";
const cmd = buildCodexPromptHookCommand({ cliEntry: entry });

describe("buildCodexPromptHookCommand", () => {
  it("fails open, quotes the path, and passes the gates on", () => {
    expect(cmd).toBe(`node '${entry}' hook user-prompt-submit 2>/dev/null || true`);
    expect(
      buildCodexPromptHookCommand({ cliEntry: "/a b/it's.js", requireReview: true, minEdits: 5 }),
    ).toBe(
      "node '/a b/it'\\''s.js' hook user-prompt-submit --require-review --min-edits 5 2>/dev/null || true",
    );
  });
});

describe("isBasouPromptHookCommand", () => {
  it("knows basou's own command and no other", () => {
    for (const ours of [
      cmd,
      "basou hook user-prompt-submit",
      "node /x/@basou/cli/dist/index.js hook user-prompt-submit",
      "cd /w && /usr/local/bin/basou hook user-prompt-submit --min-edits 5",
      "'/opt/my tools/basou' hook user-prompt-submit",
      `zsh -lc "basou hook user-prompt-submit"`,
    ]) {
      expect(isBasouPromptHookCommand(ours)).toBe(true);
    }
    for (const other of [
      `node '${entry}' hook stop --block 2>/dev/null || true`,
      "node /other/cli/dist/index.js hook user-prompt-submit",
      "my-tool hook user-prompt-submit",
      "basou hook user-prompt-submitted",
      "basou hook user-prompt-submit-log",
      "other-basou hook user-prompt-submit",
      "printf '%s' 'basou hook user-prompt-submit'",
    ]) {
      expect(isBasouPromptHookCommand(other)).toBe(false);
    }
  });
});

describe("upsertCodexPromptHook / removeCodexPromptHook / findBasouCodexPromptHook", () => {
  const foreign = { hooks: [{ type: "command", command: "log-prompt" }] };

  it("installs as its own group with no matcher and no cap on the text, beside a foreign hook", () => {
    const { hooksFile, action } = upsertCodexPromptHook(
      { hooks: { UserPromptSubmit: [foreign] } },
      cmd,
    );
    expect(action).toBe("installed");
    expect(hooksFile).toEqual({
      hooks: {
        UserPromptSubmit: [
          foreign,
          {
            hooks: [
              {
                type: "command",
                command: cmd,
                timeout: STOP_HOOK_TIMEOUT_SECONDS,
                additionalContextLimit: 0,
              },
            ],
          },
        ],
      },
    });
    expect(findBasouCodexPromptHook(hooksFile)).toMatchObject({ groupIndex: 1, handlerIndex: 0 });
  });

  it("is idempotent, upgrades in place, and removes only basou's handler", () => {
    const first = upsertCodexPromptHook({ hooks: { UserPromptSubmit: [foreign] } }, cmd).hooksFile;
    expect(upsertCodexPromptHook(first, cmd).action).toBe("unchanged");
    const next = buildCodexPromptHookCommand({ cliEntry: entry, requireReview: true });
    const upgraded = upsertCodexPromptHook(first, next);
    expect(upgraded.action).toBe("updated");
    expect(findBasouCodexPromptHook(upgraded.hooksFile)?.command).toBe(next);

    const removed = removeCodexPromptHook(upgraded.hooksFile);
    expect(removed).toEqual({
      action: "removed",
      hooksFile: { hooks: { UserPromptSubmit: [foreign] } },
    });
    expect(findBasouCodexPromptHook(removed.hooksFile)).toBeNull();
    expect(removeCodexPromptHook(removed.hooksFile).action).toBe("absent");
  });

  it("leaves one handler where there were several", () => {
    const own = () => ({ hooks: [{ type: "command", command: "basou hook user-prompt-submit" }] });
    const { hooksFile, action } = upsertCodexPromptHook(
      { hooks: { UserPromptSubmit: [own(), foreign, own()] } },
      cmd,
    );
    expect(action).toBe("updated");
    const groups = (hooksFile.hooks as { UserPromptSubmit: unknown[] }).UserPromptSubmit;
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ hooks: [{ command: cmd }] });
    expect(groups[1]).toEqual(foreign);
    expect(upsertCodexPromptHook(hooksFile, cmd)).toEqual({ hooksFile, action: "unchanged" });
  });
});
