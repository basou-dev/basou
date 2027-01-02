/**
 * Pure transforms for registering / removing the two Claude Code hooks that hand
 * the agent its reminders inside a parsed settings.json object, beside the Stop
 * hook (`settings-hook.ts`):
 *
 * - `PostToolUse` runs `basou hook post-tool-use` after the calls that can make
 *   a session owe something, while the turn is still running;
 * - `UserPromptSubmit` runs `basou hook user-prompt-submit` with the next
 *   message, for what the turn left unrecorded and for protocols that changed.
 *
 * They are installed together and removed together: the notice the Stop hook
 * shows the user says that the next message brings the reminder.
 */

import { isBasouHookCommand, shellQuote } from "../codex/hooks-json.js";
import { type ClaudeSettings, cloneSettings, STOP_HOOK_TIMEOUT_SECONDS } from "./settings-hook.js";
import { FILE_EDIT_TOOLS } from "./stop-hook.js";

/** The tools whose every call runs the PostToolUse hook. */
const TOOL_MATCHER = [...FILE_EDIT_TOOLS, "AskUserQuestion"].join("|");

/**
 * The programs that ship work, each with a handler of its own: Claude Code's
 * `if` takes one rule. It names the program alone because a rule that says more
 * (`Bash(git push *)`) also runs on every command holding a `$` or a backtick.
 */
const SHIP_PROGRAMS = ["git", "gh"] as const;

const EVENTS = { PostToolUse: "post-tool-use", UserPromptSubmit: "user-prompt-submit" } as const;
type ReminderEvent = keyof typeof EVENTS;
const EVENT_NAMES = Object.keys(EVENTS) as ReminderEvent[];

export type ReminderHookOptions = {
  /** Absolute path to the CLI entry to invoke (the running dist/index.js). */
  cliEntry: string;
  /** Enable the opt-in review gate (adds `--require-review`). */
  requireReview?: boolean;
  /** Override the file-edit threshold. */
  minEdits?: number;
};

/**
 * Build the shell command of a reminder hook. Node path, quoting and fail-open
 * wrapper are the Stop hook's (`buildStopHookCommand`): neither a prompt nor a
 * tool's result may be held up by a stale path or a crash.
 */
export function buildReminderHookCommand(
  handler: "post-tool-use" | "user-prompt-submit",
  options: ReminderHookOptions & { shipBy?: string; codex?: boolean },
): string {
  const flags: string[] = [];
  if (options.codex === true) flags.push("--codex");
  if (options.shipBy !== undefined) flags.push(`--ship-by ${options.shipBy}`);
  if (options.requireReview === true) flags.push("--require-review");
  if (options.minEdits !== undefined) flags.push(`--min-edits ${options.minEdits}`);
  const suffix = flags.length > 0 ? ` ${flags.join(" ")}` : "";
  return `node ${shellQuote(options.cliEntry)} hook ${handler}${suffix} 2>/dev/null || true`;
}

type HookGroup = { matcher?: string; hooks: Array<Record<string, unknown>> };

/** The groups an install leaves for each event. */
function canonicalGroups(options: ReminderHookOptions): Record<ReminderEvent, HookGroup[]> {
  const handler = (command: string, extra: Record<string, unknown> = {}) => ({
    type: "command",
    ...extra,
    command,
    timeout: STOP_HOOK_TIMEOUT_SECONDS,
  });
  return {
    PostToolUse: [
      {
        matcher: TOOL_MATCHER,
        hooks: [handler(buildReminderHookCommand("post-tool-use", options))],
      },
      {
        matcher: "Bash",
        hooks: SHIP_PROGRAMS.map((shipBy) =>
          handler(buildReminderHookCommand("post-tool-use", { ...options, shipBy }), {
            if: `Bash(${shipBy} *)`,
          }),
        ),
      },
    ],
    UserPromptSubmit: [
      { hooks: [handler(buildReminderHookCommand("user-prompt-submit", options))] },
    ],
  };
}

export type ClaudeReminderHooksUpsert = {
  settings: ClaudeSettings;
  /** `installed` = none was there; `updated` = basou's were rewritten; `unchanged` = already canonical. */
  action: "installed" | "updated" | "unchanged";
};

/**
 * Register (or bring up to date) both reminder hooks. basou's own handlers of
 * the two events are replaced as a set when they are not what this install
 * writes, matcher and `if` included, since which calls run the hook is part of
 * what it does. Foreign handlers, other events and other keys are untouched. An
 * event that is not a list of groups throws: a Stop hook that promises a
 * reminder nothing delivers is worse than no install.
 */
export function upsertClaudeReminderHooks(
  settings: unknown,
  options: ReminderHookOptions,
): ClaudeReminderHooksUpsert {
  const root = cloneSettings(settings);
  if (root.hooks === undefined) root.hooks = {};
  if (!isRecord(root.hooks)) {
    throw new Error("The 'hooks' key in Claude settings is not an object.");
  }
  const hooks = root.hooks;
  const canonical = canonicalGroups(options);
  let found = false;
  let changed = false;
  for (const event of EVENT_NAMES) {
    const groups = hooks[event] ?? [];
    if (!Array.isArray(groups)) {
      throw new Error(`The 'hooks.${event}' key in Claude settings is not an array.`);
    }
    const own = ownHandlers(groups, event);
    if (own.length > 0) found = true;
    if (JSON.stringify(own) === JSON.stringify(ownHandlers(canonical[event], event))) continue;
    changed = true;
    hooks[event] = [...withoutOwn(groups, event), ...canonical[event]];
  }
  if (!changed) return { settings: root, action: "unchanged" };
  return { settings: root, action: found ? "updated" : "installed" };
}

export type ClaudeReminderHooksRemoval = {
  settings: ClaudeSettings;
  action: "removed" | "absent";
};

/**
 * Remove every reminder hook basou owns. A group emptied by the removal is
 * dropped; a now-empty event or `hooks` container is deleted. Everything else is
 * preserved.
 */
export function removeClaudeReminderHooks(settings: unknown): ClaudeReminderHooksRemoval {
  const root = cloneSettings(settings);
  if (!isRecord(root.hooks)) return { settings: root, action: "absent" };
  const hooks = root.hooks;
  let removed = false;
  for (const event of EVENT_NAMES) {
    const groups = hooks[event];
    if (!Array.isArray(groups) || ownHandlers(groups, event).length === 0) continue;
    removed = true;
    const kept = withoutOwn(groups, event);
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (!removed) return { settings: root, action: "absent" };
  if (Object.keys(hooks).length === 0) delete root.hooks;
  return { settings: root, action: "removed" };
}

/** The reminder hooks registered in a settings object, one command per event found. */
export function findClaudeReminderHooks(settings: unknown): {
  /** `basou hook post-tool-use`, or null. */
  toolUse: string | null;
  /** `basou hook user-prompt-submit`, or null. */
  prompt: string | null;
} {
  const first = (event: ReminderEvent): string | null => {
    const groups =
      isRecord(settings) && isRecord(settings.hooks) ? settings.hooks[event] : undefined;
    return Array.isArray(groups) ? (ownHandlers(groups, event)[0]?.command ?? null) : null;
  };
  return { toolUse: first("PostToolUse"), prompt: first("UserPromptSubmit") };
}

type OwnHandler = {
  matcher: unknown;
  if: unknown;
  type: unknown;
  command: string;
  timeout: unknown;
};

/** basou's handlers of an event, in file order, with what decides when each runs. */
function ownHandlers(groups: ReadonlyArray<unknown>, event: ReminderEvent): OwnHandler[] {
  return groups.flatMap((group) => {
    if (!isRecord(group) || !Array.isArray(group.hooks)) return [];
    return group.hooks.flatMap((entry) =>
      isOwn(entry, event)
        ? [
            {
              matcher: group.matcher ?? null,
              if: entry.if ?? null,
              type: entry.type ?? null,
              command: entry.command,
              timeout: entry.timeout ?? null,
            },
          ]
        : [],
    );
  });
}

/** `groups` without basou's handlers; a group that held nothing else is dropped. */
function withoutOwn(groups: ReadonlyArray<unknown>, event: ReminderEvent): unknown[] {
  return groups.flatMap((group) => {
    if (!isRecord(group) || !Array.isArray(group.hooks)) return [group];
    const kept = group.hooks.filter((entry) => !isOwn(entry, event));
    if (kept.length === group.hooks.length) return [group];
    return kept.length === 0 ? [] : [{ ...group, hooks: kept }];
  });
}

function isOwn(
  entry: unknown,
  event: ReminderEvent,
): entry is Record<string, unknown> & { command: string } {
  return (
    isRecord(entry) &&
    typeof entry.command === "string" &&
    isBasouHookCommand(entry.command, EVENTS[event])
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
