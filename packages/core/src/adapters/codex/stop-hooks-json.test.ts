import { describe, expect, it } from "vitest";
import { buildStopHookCommand, STOP_HOOK_TIMEOUT_SECONDS } from "../claude-code/settings-hook.js";
import {
  buildSessionStartHookCommand,
  findBasouSessionStartHook,
  removeSessionStartHook,
  upsertSessionStartHook,
} from "./hooks-json.js";
import {
  findBasouCodexStopHook,
  findBasouCodexStopHooks,
  removeCodexStopHook,
  upsertCodexStopHook,
} from "./stop-hooks-json.js";

const entry = "/abs/basou/packages/cli/dist/index.js";
const stopCmd = buildStopHookCommand({ cliEntry: entry, block: true });
const startCmd = buildSessionStartHookCommand({ cliEntry: entry });

type Groups = Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>;
const groupsOf = (hooksFile: Record<string, unknown>, event: string): Groups =>
  (hooksFile.hooks as Record<string, Groups>)[event] ?? [];

describe("upsertCodexStopHook", () => {
  it("installs into an absent file as its own group, with no matcher and the Stop timeout", () => {
    const { hooksFile, action } = upsertCodexStopHook(undefined, stopCmd);
    expect(action).toBe("installed");
    expect(hooksFile).toEqual({
      hooks: {
        Stop: [
          { hooks: [{ type: "command", command: stopCmd, timeout: STOP_HOOK_TIMEOUT_SECONDS }] },
        ],
      },
    });
  });

  it("sits beside basou's SessionStart hook and a foreign Stop hook without touching them", () => {
    const withStart = upsertSessionStartHook(
      { hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-done" }] }] } },
      startCmd,
    ).hooksFile;
    const { hooksFile, action } = upsertCodexStopHook(withStart, stopCmd);
    expect(action).toBe("installed");
    expect(groupsOf(hooksFile, "SessionStart")).toEqual(groupsOf(withStart, "SessionStart"));
    const stop = groupsOf(hooksFile, "Stop");
    expect(stop).toHaveLength(2);
    expect(stop[0]).toEqual({ hooks: [{ type: "command", command: "notify-done" }] });
    expect(stop[1]?.hooks[0]?.command).toBe(stopCmd);
  });

  it("is idempotent, and upgrades basou's own Stop handler in place", () => {
    const first = upsertCodexStopHook(undefined, stopCmd);
    expect(upsertCodexStopHook(first.hooksFile, stopCmd).action).toBe("unchanged");

    const withReview = buildStopHookCommand({ cliEntry: entry, block: true, requireReview: true });
    const upgraded = upsertCodexStopHook(first.hooksFile, withReview);
    expect(upgraded.action).toBe("updated");
    const stop = groupsOf(upgraded.hooksFile, "Stop");
    expect(stop).toHaveLength(1);
    expect(stop[0]?.hooks[0]?.command).toBe(withReview);
  });

  it("leaves one handler where there were several, so that none goes on holding the turn", () => {
    const notice = buildStopHookCommand({ cliEntry: entry, notice: true });
    const held = { type: "command", command: stopCmd, timeout: STOP_HOOK_TIMEOUT_SECONDS };
    const foreign = { type: "command", command: "notify-done" };
    const twice = {
      hooks: { Stop: [{ hooks: [{ ...held }, foreign, { ...held }] }, { hooks: [{ ...held }] }] },
    };
    expect(findBasouCodexStopHooks(twice).map((h) => [h.groupIndex, h.handlerIndex])).toEqual([
      [0, 0],
      [0, 2],
      [1, 0],
    ]);
    const { hooksFile, action } = upsertCodexStopHook(twice, notice);
    expect(action).toBe("updated");
    expect(hooksFile).toEqual({
      hooks: { Stop: [{ hooks: [{ ...held, command: notice }, foreign] }] },
    });

    // The first is already as basou writes it: the others still go, and that is an update.
    const mixed = { hooks: { Stop: [...groupsOf(hooksFile, "Stop"), { hooks: [held] }] } };
    expect(upsertCodexStopHook(mixed, notice)).toEqual({ hooksFile, action: "updated" });
    expect(upsertCodexStopHook(hooksFile, notice)).toEqual({ hooksFile, action: "unchanged" });
  });

  it("refuses a Stop key that is not an array", () => {
    expect(() => upsertCodexStopHook({ hooks: { Stop: {} } }, stopCmd)).toThrow(/'hooks.Stop'/);
  });
});

describe("removeCodexStopHook / findBasouCodexStopHook", () => {
  it("finds and removes only basou's Stop handler, leaving SessionStart and foreign handlers", () => {
    const start = upsertSessionStartHook(undefined, startCmd).hooksFile;
    const both = upsertCodexStopHook(
      {
        ...start,
        hooks: {
          ...(start.hooks as Record<string, unknown>),
          Stop: [{ hooks: [{ type: "command", command: "notify-done" }] }],
        },
      },
      stopCmd,
    ).hooksFile;

    const found = findBasouCodexStopHook(both);
    expect(found).toEqual({
      command: stopCmd,
      groupIndex: 1,
      handlerIndex: 0,
      matcher: undefined,
      handler: { type: "command", command: stopCmd, timeout: STOP_HOOK_TIMEOUT_SECONDS },
    });
    // Neither finder takes the other's handler for its own.
    expect(findBasouSessionStartHook(both)?.command).toBe(startCmd);

    const removed = removeCodexStopHook(both);
    expect(removed.action).toBe("removed");
    expect(groupsOf(removed.hooksFile, "Stop")).toEqual([
      { hooks: [{ type: "command", command: "notify-done" }] },
    ]);
    expect(groupsOf(removed.hooksFile, "SessionStart")).toEqual(groupsOf(both, "SessionStart"));

    // Removing the SessionStart hook leaves basou's Stop hook in place.
    const startRemoved = removeSessionStartHook(both);
    expect(findBasouCodexStopHook(startRemoved.hooksFile)?.command).toBe(stopCmd);
  });

  it("prunes an emptied Stop event, and is a no-op when basou has no Stop handler", () => {
    const only = upsertCodexStopHook(undefined, stopCmd).hooksFile;
    expect(removeCodexStopHook(only)).toEqual({ hooksFile: {}, action: "removed" });

    const foreign = { hooks: { Stop: [{ hooks: [{ type: "command", command: "x" }] }] } };
    expect(removeCodexStopHook(foreign)).toEqual({ hooksFile: foreign, action: "absent" });
    expect(findBasouCodexStopHook(foreign)).toBeNull();
    expect(findBasouCodexStopHook(undefined)).toBeNull();
  });

  it("leaves another tool's command that only holds basou's words", () => {
    for (const command of [
      "other-basou hook stop",
      "printf '%s' 'basou hook stop'",
      "basou hook stop-all",
    ]) {
      const foreign = { hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } };
      expect(removeCodexStopHook(foreign)).toEqual({ hooksFile: foreign, action: "absent" });
      const installed = groupsOf(upsertCodexStopHook(foreign, stopCmd).hooksFile, "Stop");
      expect(installed.map((group) => group.hooks[0]?.command)).toEqual([command, stopCmd]);
    }
  });

  it("does not take the SessionStart command for a Stop handler", () => {
    const misplaced = { hooks: { Stop: [{ hooks: [{ type: "command", command: startCmd }] }] } };
    expect(findBasouCodexStopHook(misplaced)).toBeNull();
    expect(removeCodexStopHook(misplaced).action).toBe("absent");
  });
});
