/**
 * Pure transforms for registering / removing basou's Stop hook inside a parsed
 * Codex `hooks.json` object, beside the SessionStart hook (`hooks-json.ts`).
 *
 * The command is the one the Claude Code registration runs (`basou hook stop`,
 * built by `buildStopHookCommand`), always with `--block`: Codex's Stop hook
 * output has no non-blocking way to hand the agent a message, so a reminder
 * reaches a Codex session only as a block. The handler is recognized the way
 * the Claude Code Stop hook is (`isBasouStopHookCommand`), so install upgrades
 * basou's own entry in place and uninstall removes only what basou owns.
 *
 * No matcher: a Stop group is not filtered by one. The timeout is the Claude
 * Code Stop hook's.
 */

import { isBasouStopHookCommand, STOP_HOOK_TIMEOUT_SECONDS } from "../claude-code/settings-hook.js";
import {
  type CodexHandlerSpec,
  findCodexHandler,
  removeCodexHandlers,
  type SessionStartHookLocation,
  type SessionStartHookRemoval,
  type SessionStartHookUpsert,
  upsertCodexHandler,
} from "./hooks-json.js";

const STOP_SPEC: CodexHandlerSpec = { event: "Stop", isOurs: isBasouStopHookCommand };

/**
 * Register (or upgrade in place) basou's Stop hook in a Codex hooks file.
 * Idempotent, and leaves foreign handlers, other events and other keys as
 * they are. `command` is what `buildStopHookCommand` builds, with `block`.
 */
export function upsertCodexStopHook(hooksFile: unknown, command: string): SessionStartHookUpsert {
  return upsertCodexHandler(hooksFile, {
    ...STOP_SPEC,
    canonical: { type: "command", command, timeout: STOP_HOOK_TIMEOUT_SECONDS },
  });
}

/** Remove every basou-owned Stop handler from a Codex hooks file. */
export function removeCodexStopHook(hooksFile: unknown): SessionStartHookRemoval {
  return removeCodexHandlers(hooksFile, STOP_SPEC);
}

/** Locate the installed basou Stop handler in a Codex hooks file, or null. */
export function findBasouCodexStopHook(hooksFile: unknown): SessionStartHookLocation | null {
  return findCodexHandler(hooksFile, STOP_SPEC);
}
