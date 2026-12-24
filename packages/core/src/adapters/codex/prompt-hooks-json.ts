/**
 * Pure transforms for registering / removing basou's UserPromptSubmit hook
 * inside a parsed Codex `hooks.json` object, beside the Stop hook
 * (`stop-hooks-json.ts`).
 *
 * The two belong together. At the end of a turn the Stop hook only shows the
 * user a notice; what a session owes reaches the agent through this one, as
 * context added to the user's next message. No matcher: Codex uses none for
 * this event. The timeout is the Stop hook's, and Codex's cap on the text is
 * lifted (`additionalContextLimit: 0`) because an update of the standing
 * protocols is useless truncated.
 */

import { buildReminderHookCommand } from "../claude-code/reminder-hooks.js";
import { STOP_HOOK_TIMEOUT_SECONDS } from "../claude-code/settings-hook.js";
import {
  type CodexHandlerSpec,
  findCodexHandler,
  isBasouHookCommand,
  removeCodexHandlers,
  SESSION_START_HOOK_CONTEXT_LIMIT,
  type SessionStartHookLocation,
  type SessionStartHookRemoval,
  type SessionStartHookUpsert,
  upsertCodexHandler,
} from "./hooks-json.js";

/** Recognize basou's own UserPromptSubmit hook (see {@link isBasouHookCommand}). */
export function isBasouPromptHookCommand(command: string): boolean {
  return isBasouHookCommand(command, "user-prompt-submit");
}

/**
 * Build the shell command basou registers as a Codex UserPromptSubmit hook. The
 * wrapper fails open, as the other hooks' does: a prompt must never be held up
 * by a stale path or a crash.
 */
export function buildCodexPromptHookCommand(options: {
  cliEntry: string;
  requireReview?: boolean;
  minEdits?: number;
}): string {
  return buildReminderHookCommand("user-prompt-submit", options);
}

const PROMPT_SPEC: CodexHandlerSpec = {
  event: "UserPromptSubmit",
  isOurs: isBasouPromptHookCommand,
};

/** Register (or upgrade in place) basou's UserPromptSubmit hook in a Codex hooks file. */
export function upsertCodexPromptHook(hooksFile: unknown, command: string): SessionStartHookUpsert {
  return upsertCodexHandler(hooksFile, {
    ...PROMPT_SPEC,
    only: true,
    canonical: {
      type: "command",
      command,
      timeout: STOP_HOOK_TIMEOUT_SECONDS,
      additionalContextLimit: SESSION_START_HOOK_CONTEXT_LIMIT,
    },
  });
}

/** Remove every basou-owned UserPromptSubmit handler from a Codex hooks file. */
export function removeCodexPromptHook(hooksFile: unknown): SessionStartHookRemoval {
  return removeCodexHandlers(hooksFile, PROMPT_SPEC);
}

/** Locate the installed basou UserPromptSubmit handler in a Codex hooks file, or null. */
export function findBasouCodexPromptHook(hooksFile: unknown): SessionStartHookLocation | null {
  return findCodexHandler(hooksFile, PROMPT_SPEC);
}
