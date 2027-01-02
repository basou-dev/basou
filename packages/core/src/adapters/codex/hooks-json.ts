/**
 * Pure transforms for registering / removing basou's SessionStart hook inside a
 * parsed Codex `hooks.json` object. No disk or environment access: the CLI reads
 * and writes the file, parses the JSON, and passes the object here so the
 * merge/removal logic stays deterministic and unit-testable. The Codex twin of
 * the Claude Code `settings-hook` transforms.
 *
 * Why a hook, and why this shape: `~/.codex/hooks.json` is user-global, but a
 * hook stores nothing — Codex runs it when a session starts and passes the
 * session's own `cwd` on stdin, and whatever the hook prints on stdout becomes
 * developer context for THAT session only. basou resolves the workspace from
 * that `cwd` and prints that workspace's position. So one installed hook serves
 * every workspace on the machine while no workspace's position is ever written
 * where another workspace's session reads it — the property the retired
 * `~/.codex/AGENTS.md` orientation render could not have.
 *
 * `hooks.json` holds other events and other people's hooks; these functions
 * clone the input and touch ONLY the `hooks.SessionStart` handler that basou
 * owns, preserving everything else byte-for-byte through the round-trip.
 */

import { isDeepStrictEqual } from "node:util";

/**
 * Seconds before Codex kills the hook. `basou orient` reads the store and
 * probes the native logs for staleness; on a large store that is seconds, not
 * minutes. Codex's own default is 600 — far too long for a session-start
 * handler whose failure mode is "the session waits".
 */
export const SESSION_START_HOOK_TIMEOUT_SECONDS = 30;

/**
 * Which SessionStart sources fire the hook. Codex applies the matcher to the
 * payload's `source`: `startup` (a new session), `resume`, `clear` (context
 * reset). `compact` is left out: the position is already in the context being
 * compacted, and re-injecting ~10 KB after every compaction would crowd the
 * budget the compaction just freed.
 */
export const SESSION_START_HOOK_MATCHER = "startup|resume|clear";

/**
 * Codex caps each hook's model-visible output at roughly 2,500 tokens by default
 * and spills the rest to a temp file, handing the model a head-and-tail preview
 * plus the path. A position is ~10 KB and is useless truncated — the open
 * tracks and the next step sit at the end — so the cap is disabled for this
 * handler (`0` passes the complete output).
 */
export const SESSION_START_HOOK_CONTEXT_LIMIT = 0;

/** Shown in the Codex UI while the hook runs. */
export const SESSION_START_HOOK_STATUS_MESSAGE = "basou orient";

/**
 * Whether a registered hook command runs `basou hook <handler>`, so that `hook
 * install` rewrites basou's own entry rather than adding a second, and `hook
 * uninstall` removes only what basou owns. Codex's hooks.json and Claude Code's
 * settings.json are read by the same rule.
 *
 * The path arm is pinned on `@basou/cli` / `packages/cli` so a foreign tool
 * whose path merely ends in `cli/dist/index.js` is never mistaken for ours. A
 * bare `basou` counts where a shell would run it: as a word or the end of a
 * path, or opening what a `-c` runs. In another tool's name (`other-basou`), in
 * text another command prints, or before a longer handler name it is not ours.
 */
export function isBasouHookCommand(
  command: string,
  handler: "session-start" | "stop" | "user-prompt-submit" | "post-tool-use",
): boolean {
  return new RegExp(
    `(?:(?:^|[\\s;&|(/\`]|\\s-\\w*c\\s*['"])basou|(?:@basou|packages)/cli/dist/index\\.js)['"]?\\s+hook\\s+${handler}(?![\\w-])`,
  ).test(command);
}

/** Recognize basou's own SessionStart hook (see {@link isBasouHookCommand}). */
export function isBasouSessionStartHookCommand(command: string): boolean {
  return isBasouHookCommand(command, "session-start");
}

/** Wrap a string in single quotes for POSIX sh, escaping any embedded single quote. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Build the shell command basou registers as a Codex SessionStart hook. Uses
 * the node path (the `basou` alias is often absent from a hook's PATH) and a
 * `2>/dev/null || true` wrapper so a stale dist path or any crash fails open —
 * a session start must never be blocked by its orientation. The handler itself
 * is also fail-open, so the wrapper is belt-and-braces. The entry path is
 * shell-quoted for directories containing spaces or metacharacters.
 */
export function buildSessionStartHookCommand(options: { cliEntry: string }): string {
  return `node ${shellQuote(options.cliEntry)} hook session-start 2>/dev/null || true`;
}

export type CodexHooksFile = Record<string, unknown>;

export type SessionStartHookUpsert = {
  hooksFile: CodexHooksFile;
  /** `installed` = a new entry was appended; `updated` = an existing basou entry was rewritten; `unchanged` = already canonical. */
  action: "installed" | "updated" | "unchanged";
};

export type SessionStartHookRemoval = {
  hooksFile: CodexHooksFile;
  action: "removed" | "absent";
};

/**
 * Where basou's handler sits in the file. Codex records trust per handler under
 * `[hooks.state."<hooks.json path>:session_start:<group>:<handler>"]` in
 * `config.toml`, so the two indexes are what `hook status codex` needs to look
 * the trust entry up.
 */
export type SessionStartHookLocation = {
  command: string;
  groupIndex: number;
  handlerIndex: number;
  /** The matcher of the group the handler sits in (undefined = fires on every source). */
  matcher: string | undefined;
  /**
   * The handler object exactly as installed. Codex hashes the installed fields
   * (not basou's canonical ones) when it decides whether the hook is trusted, so
   * a status check must hash what is in the file.
   */
  handler: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Clone the file for mutation. `null`/`undefined` (no file yet) becomes a fresh
 * object; a non-object (corrupt hooks.json) throws rather than being silently
 * replaced — the caller surfaces it and the user fixes the file.
 */
function cloneHooksFile(hooksFile: unknown): CodexHooksFile {
  if (hooksFile === undefined || hooksFile === null) return {};
  if (!isRecord(hooksFile)) {
    throw new Error("The Codex hooks.json is not a JSON object.");
  }
  return structuredClone(hooksFile) as CodexHooksFile;
}

/** The canonical handler object basou registers. */
function canonicalHandler(command: string): Record<string, unknown> {
  return {
    type: "command",
    command,
    timeout: SESSION_START_HOOK_TIMEOUT_SECONDS,
    statusMessage: SESSION_START_HOOK_STATUS_MESSAGE,
    additionalContextLimit: SESSION_START_HOOK_CONTEXT_LIMIT,
  };
}

/**
 * Which handler of which event a transform works on: the hooks.json event key
 * (`SessionStart`, `Stop`), how basou recognizes its own command there, and,
 * for an install, the canonical handler and the matcher of the group a new
 * install appends.
 */
export type CodexHandlerSpec = {
  event: string;
  isOurs: (command: string) => boolean;
};

export type CodexHandlerInstallSpec = CodexHandlerSpec & {
  canonical: Record<string, unknown>;
  /** Leave one basou handler of the event: remove the ones after the first. */
  only?: boolean;
  /** The new group's matcher; omitted when the event takes none. */
  matcher?: string;
};

/** A copy of the file to work on, with the list of an event's groups made if there is none. */
function openEvent(
  hooksFile: unknown,
  event: string,
): { root: CodexHooksFile; hooks: Record<string, unknown>; groups: unknown[] } {
  const root = cloneHooksFile(hooksFile);
  if (root.hooks === undefined) {
    root.hooks = {};
  } else if (!isRecord(root.hooks)) {
    throw new Error("The 'hooks' key in the Codex hooks.json is not an object.");
  }
  const hooks = root.hooks as Record<string, unknown>;
  hooks[event] ??= [];
  const groups = hooks[event];
  if (!Array.isArray(groups)) {
    throw new Error(`The 'hooks.${event}' key in the Codex hooks.json is not an array.`);
  }
  return { root, hooks, groups };
}

/**
 * Register a group of basou's own for one event, whole: {@link upsertCodexHandler}
 * keeps the matcher and the other fields it finds, which suits a hook that means
 * the same under any of them. Every other basou handler of the event is removed.
 *
 * A group that holds basou's handlers alone is replaced where it is: Codex's
 * trust goes by position, and moving the groups after it would cost them theirs.
 */
export function upsertCodexGroup(
  hooksFile: unknown,
  spec: CodexHandlerSpec,
  own: { matcher: string; handler: Record<string, unknown> },
): SessionStartHookUpsert {
  const { root, hooks, groups } = openEvent(hooksFile, spec.event);
  const handler = { ...own.handler };
  const group = { matcher: own.matcher, hooks: [handler] };
  const registered = findCodexHandlers(root, spec).length;
  const at = groups.findIndex(
    (found) =>
      isRecord(found) &&
      Array.isArray(found.hooks) &&
      found.hooks.length > 0 &&
      found.hooks.every((entry) => isOurHandler(entry, spec)),
  );
  if (registered === 1 && at >= 0 && isDeepStrictEqual(groups[at], group)) {
    return { hooksFile: root, action: "unchanged" };
  }
  const written = at < 0 ? [...groups, group] : groups.map((kept, i) => (i === at ? group : kept));
  hooks[spec.event] = withoutHandlers(written, spec, handler);
  return { hooksFile: root, action: registered === 0 ? "installed" : "updated" };
}

/**
 * Register (or upgrade in place) basou's handler for one event. Idempotent: an
 * existing basou handler is rewritten to the canonical fields; a foreign
 * handler, another event, or any other key is left untouched. A new install
 * appends its own group so it never widens or narrows someone else's matcher.
 *
 * With `only`, basou's other handlers of the event are removed, which counts as
 * an update: Codex runs every handler registered, so a `--block` Stop hook left
 * beside the rewritten one would go on holding the turn.
 */
export function upsertCodexHandler(
  hooksFile: unknown,
  spec: CodexHandlerInstallSpec,
): SessionStartHookUpsert {
  const { root, hooks, groups } = openEvent(hooksFile, spec.event);

  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
    for (const entry of group.hooks) {
      if (!isOurHandler(entry, spec)) continue;
      const unchanged = Object.keys(spec.canonical).every((k) => entry[k] === spec.canonical[k]);
      Object.assign(entry, spec.canonical);
      const rest = spec.only === true ? withoutHandlers(groups, spec, entry) : groups;
      const alone = rest.length === groups.length && rest.every((kept, i) => kept === groups[i]);
      hooks[spec.event] = rest;
      return { hooksFile: root, action: unchanged && alone ? "unchanged" : "updated" };
    }
  }

  groups.push({
    ...(spec.matcher !== undefined ? { matcher: spec.matcher } : {}),
    hooks: [{ ...spec.canonical }],
  });
  return { hooksFile: root, action: "installed" };
}

function isOurHandler(
  entry: unknown,
  spec: CodexHandlerSpec,
): entry is Record<string, unknown> & { command: string } {
  return isRecord(entry) && typeof entry.command === "string" && spec.isOurs(entry.command);
}

/**
 * `groups` without basou's handlers, but for `keep`. A group that held nothing
 * else is dropped; one that held none is returned as it is, the same object.
 */
function withoutHandlers(
  groups: ReadonlyArray<unknown>,
  spec: CodexHandlerSpec,
  keep?: Record<string, unknown>,
): unknown[] {
  return groups.flatMap((group) => {
    if (!isRecord(group) || !Array.isArray(group.hooks)) return [group];
    const kept = group.hooks.filter((entry) => entry === keep || !isOurHandler(entry, spec));
    if (kept.length === group.hooks.length) return [group];
    return kept.length === 0 ? [] : [{ ...group, hooks: kept }];
  });
}

/**
 * Remove every basou-owned handler of one event. A group emptied by the
 * removal is dropped; a now-empty event list / `hooks` container is deleted so
 * the file does not accumulate empty scaffolding. Foreign handlers and other
 * keys are preserved.
 */
export function removeCodexHandlers(
  hooksFile: unknown,
  spec: CodexHandlerSpec,
): SessionStartHookRemoval {
  const root = cloneHooksFile(hooksFile);
  if (!isRecord(root.hooks) || !Array.isArray(root.hooks[spec.event])) {
    return { hooksFile: root, action: "absent" };
  }
  const hooks = root.hooks as Record<string, unknown>;
  const groups = hooks[spec.event] as unknown[];

  const kept = withoutHandlers(groups, spec);
  if (kept.length === groups.length && kept.every((group, i) => group === groups[i])) {
    return { hooksFile: root, action: "absent" };
  }

  if (kept.length === 0) {
    delete hooks[spec.event];
  } else {
    hooks[spec.event] = kept;
  }
  if (Object.keys(hooks).length === 0) {
    delete root.hooks;
  }
  return { hooksFile: root, action: "removed" };
}

/** Locate every basou handler installed for one event, in the order Codex numbers them. */
export function findCodexHandlers(
  hooksFile: unknown,
  spec: CodexHandlerSpec,
): SessionStartHookLocation[] {
  if (
    !isRecord(hooksFile) ||
    !isRecord(hooksFile.hooks) ||
    !Array.isArray(hooksFile.hooks[spec.event])
  ) {
    return [];
  }
  const groups = hooksFile.hooks[spec.event] as unknown[];
  return groups.flatMap((group, groupIndex) => {
    if (!isRecord(group) || !Array.isArray(group.hooks)) return [];
    return group.hooks.flatMap((entry, handlerIndex) =>
      isOurHandler(entry, spec)
        ? [
            {
              command: entry.command,
              groupIndex,
              handlerIndex,
              matcher: typeof group.matcher === "string" ? group.matcher : undefined,
              handler: structuredClone(entry),
            },
          ]
        : [],
    );
  });
}

/** Locate basou's installed handler for one event, or null if none is registered. */
export function findCodexHandler(
  hooksFile: unknown,
  spec: CodexHandlerSpec,
): SessionStartHookLocation | null {
  return findCodexHandlers(hooksFile, spec)[0] ?? null;
}

const SESSION_START_SPEC: CodexHandlerSpec = {
  event: "SessionStart",
  isOurs: isBasouSessionStartHookCommand,
};

/**
 * Register (or upgrade in place) basou's SessionStart hook. Idempotent: an
 * existing basou handler is rewritten to the canonical fields; a foreign
 * handler, another event, or any other key is left untouched. A new install
 * appends its own matcher group so it never widens or narrows someone else's
 * matcher.
 */
export function upsertSessionStartHook(
  hooksFile: unknown,
  command: string,
): SessionStartHookUpsert {
  return upsertCodexHandler(hooksFile, {
    ...SESSION_START_SPEC,
    canonical: canonicalHandler(command),
    matcher: SESSION_START_HOOK_MATCHER,
  });
}

/**
 * Remove every basou-owned SessionStart handler. A group emptied by the removal
 * is dropped; a now-empty `hooks.SessionStart` / `hooks` container is deleted so
 * the file does not accumulate empty scaffolding. Foreign handlers and other
 * keys are preserved.
 */
export function removeSessionStartHook(hooksFile: unknown): SessionStartHookRemoval {
  return removeCodexHandlers(hooksFile, SESSION_START_SPEC);
}

/** Locate the installed basou SessionStart handler, or null if none is registered. */
export function findBasouSessionStartHook(hooksFile: unknown): SessionStartHookLocation | null {
  return findCodexHandler(hooksFile, SESSION_START_SPEC);
}
