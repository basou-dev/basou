/**
 * Pure transforms for registering / removing basou's PostToolUse hook inside a
 * parsed Codex `hooks.json` object, beside the Stop and UserPromptSubmit hooks
 * (`stop-hooks-json.ts`, `prompt-hooks-json.ts`). Optional: an install registers
 * it only when told to.
 *
 * It reminds the agent while it works, and records what Codex's sandbox kept a
 * command from recording. Which calls run it is in the group's matcher, and a
 * handler that runs in the background or fails closed would do neither as meant,
 * so an install writes the group whole (`upsertCodexGroup`).
 *
 * Only a command with `--codex` is this hook. Codex can import Claude Code's
 * hooks, and basou's PostToolUse command for Claude Code is not ours to rewrite
 * here ({@link hasClaudeToolHook}).
 */

import { buildReminderHookCommand } from "../claude-code/reminder-hooks.js";
import {
  type CodexHandlerSpec,
  findCodexHandler,
  findCodexHandlers,
  isBasouHookCommand,
  removeCodexHandlers,
  type SessionStartHookLocation,
  type SessionStartHookRemoval,
  type SessionStartHookUpsert,
  upsertCodexGroup,
} from "./hooks-json.js";
import { REQUEST_USER_INPUT_TOOL } from "./request-user-input.js";
import { APPLY_PATCH_TOOL } from "./rollout-importer.js";

/** The tools whose every finished call runs the hook, by the names Codex gives hooks. */
const TOOL_MATCHER = `^(Bash|${APPLY_PATCH_TOOL}|${REQUEST_USER_INPUT_TOOL})$`;

/**
 * Seconds before Codex kills the hook. Shorter than the Stop hook's: this one
 * runs after every command and holds its result back from the agent.
 */
const TIMEOUT_SECONDS = 10;

/**
 * How much of the hook's text Codex passes on, in the tokens it reckons at four
 * bytes each. Above what the hook hands over, so that nothing is cut; not 0,
 * which lifts the cap, because this text comes in the middle of a turn.
 */
const CONTEXT_LIMIT = 8000;

const isToolHook = (command: string): boolean => isBasouHookCommand(command, "post-tool-use");
/** `--codex` among the words of basou's own command, not of one that follows it. */
const isForCodex = (command: string): boolean =>
  /\shook\s+post-tool-use(?![\w-])[^;&|()\n]*?\s(['"]?)--codex\1(?![\w-])/.test(command);

const TOOL_SPEC: CodexHandlerSpec = {
  event: "PostToolUse",
  isOurs: (command) => isToolHook(command) && isForCodex(command),
};

/** Build the shell command basou registers as a Codex PostToolUse hook; it fails open. */
export function buildCodexToolHookCommand(options: {
  cliEntry: string;
  requireReview?: boolean;
  minEdits?: number;
}): string {
  return buildReminderHookCommand("post-tool-use", { ...options, codex: true });
}

/** Register basou's PostToolUse hook in a Codex hooks file, or put it right in place. */
export function upsertCodexToolHook(hooksFile: unknown, command: string): SessionStartHookUpsert {
  return upsertCodexGroup(hooksFile, TOOL_SPEC, {
    matcher: TOOL_MATCHER,
    handler: {
      type: "command",
      command,
      timeout: TIMEOUT_SECONDS,
      additionalContextLimit: CONTEXT_LIMIT,
    },
  });
}

/** Remove every basou-owned PostToolUse handler for Codex from a Codex hooks file. */
export function removeCodexToolHook(hooksFile: unknown): SessionStartHookRemoval {
  return removeCodexHandlers(hooksFile, TOOL_SPEC);
}

/** Locate the installed basou PostToolUse handler for Codex in a Codex hooks file, or null. */
export function findBasouCodexToolHook(hooksFile: unknown): SessionStartHookLocation | null {
  return findCodexHandler(hooksFile, TOOL_SPEC);
}

/** Whether a Codex hooks file holds basou's PostToolUse command for Claude Code. */
export function hasClaudeToolHook(hooksFile: unknown): boolean {
  return (
    findCodexHandlers(hooksFile, {
      event: "PostToolUse",
      isOurs: (command) => isToolHook(command) && !isForCodex(command),
    }).length > 0
  );
}
