/**
 * Pure transforms for registering / removing basou's Stop hook inside a parsed
 * Codex `hooks.json` object, beside the SessionStart hook (`hooks-json.ts`).
 *
 * The command is the one the Claude Code registration runs (`basou hook stop`,
 * built by `buildStopHookCommand`), with `--notice` and never `--block`: a Codex
 * turn that is held ends in a message that takes the place of the user's answer,
 * so this one speaks to the user and leaves the turn ended. What a session
 * owes reaches the agent through the UserPromptSubmit hook registered with this
 * one (`prompt-hooks-json.ts`). Install rewrites basou's own entry in place, the
 * `--block` form basou 1.8 and 1.9 registered included, and leaves no second one
 * (`upsertCodexHandler`'s `only`); uninstall removes only what basou owns.
 *
 * No matcher: a Stop group is not filtered by one. The timeout is the Claude
 * Code Stop hook's.
 */

import { STOP_HOOK_TIMEOUT_SECONDS } from "../claude-code/settings-hook.js";
import {
  type CodexHandlerSpec,
  findCodexHandlers,
  isBasouCodexHookCommand,
  removeCodexHandlers,
  type SessionStartHookLocation,
  type SessionStartHookRemoval,
  type SessionStartHookUpsert,
  upsertCodexHandler,
} from "./hooks-json.js";

const STOP_SPEC: CodexHandlerSpec = {
  event: "Stop",
  isOurs: (command) => isBasouCodexHookCommand(command, "stop"),
};

/**
 * Register (or upgrade in place) basou's Stop hook in a Codex hooks file.
 * Idempotent, and leaves foreign handlers, other events and other keys as
 * they are. `command` is what `buildStopHookCommand` builds.
 */
export function upsertCodexStopHook(hooksFile: unknown, command: string): SessionStartHookUpsert {
  return upsertCodexHandler(hooksFile, {
    ...STOP_SPEC,
    only: true,
    canonical: { type: "command", command, timeout: STOP_HOOK_TIMEOUT_SECONDS },
  });
}

/** Remove every basou-owned Stop handler from a Codex hooks file. */
export function removeCodexStopHook(hooksFile: unknown): SessionStartHookRemoval {
  return removeCodexHandlers(hooksFile, STOP_SPEC);
}

/**
 * Locate the installed basou Stop handlers in a Codex hooks file. An install
 * leaves one, but Codex runs every handler registered, so a reader that says
 * what happens in a session looks at them all.
 */
export function findBasouCodexStopHooks(hooksFile: unknown): SessionStartHookLocation[] {
  return findCodexHandlers(hooksFile, STOP_SPEC);
}

/** The first of {@link findBasouCodexStopHooks}, or null. */
export function findBasouCodexStopHook(hooksFile: unknown): SessionStartHookLocation | null {
  return findBasouCodexStopHooks(hooksFile)[0] ?? null;
}
