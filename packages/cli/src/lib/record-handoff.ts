import { createHash } from "node:crypto";
import { accessSync, constants, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  FailedToFinalizeError,
  findBasouCodexToolHook,
  findErrorCode,
  HANDOFF_TAG,
  type PrefixedId,
  prefixedUlid,
  TaskWriteAfterEventError,
} from "@basou/core";

/**
 * How a record reaches the store when Codex's sandbox keeps the command from
 * writing it.
 *
 * A workspace keeps its records in one repository, and a Codex session may write
 * only in the folder it was opened in. Run anywhere else, `basou note` is
 * refused by the sandbox. Where basou's PostToolUse hook is registered, the
 * command then prints the record, checked, on one line of its error output.
 * Codex passes a finished command's output to that hook, which it runs outside
 * the sandbox, and `basou hook post-tool-use --codex` writes the record to the
 * session's own workspace.
 *
 * The line widens nothing the agent can do: it can only ask for a record these
 * commands would make, and the hook checks it again as they do. It names the
 * tool call that printed it, so the same line in a file or in an older output
 * asks for nothing.
 */

/** A record as one of the commands was about to write it. */
export type RecordRequest = {
  command: RecordCommand;
  /** `--file`, as it goes into the record's invocation. */
  file?: string;
  /** The note's text was the command's argument. */
  argument?: true;
  /** What the command was given: the note's text, the parsed JSON, or the task's fields. */
  input: unknown;
};

export const RECORD_COMMANDS = [
  "note",
  "decision capture",
  "review record",
  "task new",
  "task status",
] as const;
export type RecordCommand = (typeof RECORD_COMMANDS)[number];

/** A record handed over, as the hook reads it back. */
export type Handoff = RecordRequest & {
  /** The tool call whose command printed the line. */
  call: string;
  /** {@link storeKey} of the workspace the command resolved. */
  store: string;
  /** The session the record goes into: written twice, it is still one record. */
  session: PrefixedId<"ses">;
};

/**
 * The form of the line. The command and the hook can be of two builds, and one
 * that reads another number writes nothing: raise it with any change to what a
 * field means.
 */
const HANDOFF_VERSION = 1;

/**
 * The longest line taken, in bytes. Codex cuts a command's output at about
 * 10,000 tokens before a hook sees it, so a longer one never arrives whole.
 */
const MAX_HANDOFF_BYTES = 64 * 1024;

const LINE = /^\[basou:handoff\] ([0-9a-f]{64}) (\{.*\})$/;

/** Opens the error of a command that hands its record over, above the line. */
const OPENING = "Not recorded yet: ";

/** Names a workspace without writing its path into the session's record. */
export function storeKey(repositoryRoot: string): string {
  let root = repositoryRoot;
  try {
    root = realpathSync.native(repositoryRoot);
  } catch {
    // An unresolvable root is compared as it was given.
  }
  return sha256(root).slice(0, 32);
}

/** The error a command ends with after printing its record for the hook. */
export class HandedOverError extends Error {
  constructor(line: string, cause: unknown) {
    super(
      [
        `${OPENING}Codex's sandbox does not let this command write to the workspace's store.`,
        "The next line hands the record to basou's PostToolUse hook, which runs outside the sandbox, makes the record and says beside this result what became of it. Do not run the command again in this turn. If nothing beside this result says so, the record may or may not have been made: leave it, and say that in your final reply, unless that reply has to keep a fixed format.",
        line,
      ].join("\n"),
      { cause },
    );
    this.name = "HandedOverError";
  }
}

export type HandOverContext = {
  /** The folder the command works in. */
  cwd: string;
  /** Overrides {@link codexHooksFiles} (tests). */
  hooksFiles?: ReadonlyArray<string> | undefined;
  env?: NodeJS.ProcessEnv;
};

/**
 * What a command that could not write its record throws: `error` itself, or, for
 * a command Codex runs whose write the system refused, {@link HandedOverError}.
 * Only where a hook is there to take it: the record's text, which can come from
 * a file, is printed for nobody else.
 */
export async function handOverOr(
  error: unknown,
  request: RecordRequest,
  repositoryRoot: string,
  ctx: HandOverContext,
): Promise<unknown> {
  // The events are in the store already; only what comes after them failed.
  if (error instanceof FailedToFinalizeError || error instanceof TaskWriteAfterEventError) {
    return error;
  }
  const env = ctx.env ?? process.env;
  const call = env.CODEX_TOOL_CALL_ID;
  if (call === undefined || refusedUnderCodex(error, env) === undefined) return error;
  if (!(await isHookRegistered(ctx.hooksFiles ?? codexHooksFiles(ctx.cwd)))) return error;
  const handoff: Handoff = {
    ...request,
    call,
    store: storeKey(repositoryRoot),
    session: prefixedUlid("ses"),
  };
  return new HandedOverError(renderHandoff(handoff), error);
}

/**
 * The code the system refused a write with, when Codex runs the command: its
 * sandbox answers with one of these, and so does a folder's own permissions.
 */
export function refusedUnderCodex(
  error: unknown,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if ((env.CODEX_TOOL_CALL_ID ?? "") === "") return undefined;
  return ["EPERM", "EACCES", "EROFS"].find((code) => findErrorCode(error, code));
}

/**
 * {@link refusedUnderCodex} for a command that says it was kept from WRITING:
 * `undefined` too where what was refused was a read, which the same codes say.
 */
export function writeRefusedUnderCodex(
  error: unknown,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const code = refusedUnderCodex(error, env);
  let at: unknown = error;
  while (at instanceof Error && (at as NodeJS.ErrnoException).code !== code) at = at.cause;
  const { syscall = "", path } = (at ?? {}) as NodeJS.ErrnoException;
  if (/^(?:read|readlink|scandir|stat|lstat|access|realpath)$/.test(syscall)) return undefined;
  if (syscall !== "open" || path === undefined) return code;
  // Opened to read or to write, the error does not say. One to read is refused again.
  try {
    accessSync(path, constants.R_OK);
  } catch (again: unknown) {
    if (findErrorCode(again, code ?? "")) return undefined;
  }
  return code;
}

/**
 * The hooks files Codex may read in `cwd`: the user's, where install writes the
 * hook, and a project's own, in a `.codex` folder there or above.
 */
export function codexHooksFiles(cwd: string, home: string = homedir()): string[] {
  const folders = [home];
  for (let at = resolve(cwd); ; at = dirname(at)) {
    folders.push(at);
    if (at === dirname(at)) break;
  }
  return [...new Set(folders)].map((folder) => join(folder, ".codex", "hooks.json"));
}

async function isHookRegistered(hooksFiles: ReadonlyArray<string>): Promise<boolean> {
  for (const path of hooksFiles) {
    try {
      const hooks: unknown = JSON.parse(await readFile(path, "utf8"));
      if (findBasouCodexToolHook(hooks) !== null) return true;
    } catch {
      // None there, or none that can be read.
    }
  }
  return false;
}

/** The line for `handoff`, with no character a terminal or a log could act on. */
export function renderHandoff(handoff: Handoff): string {
  const json = JSON.stringify({ version: HANDOFF_VERSION, ...handoff }).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `${HANDOFF_TAG} ${sha256(json)} ${json}`;
}

/** What the output of a call hands over. */
export type HandedOver = {
  handoffs: Handoff[];
  /** How many records a command handed over that did not arrive whole. */
  cut: number;
  /** How many came in a form this build does not read. */
  otherVersion: number;
};

/**
 * The records the output of `call` hands over. A line that names another call is
 * that one's, and passed over. The tag inside a line is text somebody wrote, as
 * in a note about it that `--json` prints back, so only a line that opens with
 * it, or a command that said one follows, can have lost a record.
 */
export function readHandoffs(output: string, call: string): HandedOver {
  const handed: HandedOver = { handoffs: [], cut: 0, otherVersion: 0 };
  let announced = 0;
  for (const raw of output.split("\n")) {
    if (raw.startsWith(OPENING)) announced += 1;
    const at = raw.indexOf(HANDOFF_TAG);
    if (at < 0) continue;
    const handoff = parseLine(raw.slice(at).trimEnd());
    if (handoff === null && at > 0) continue;
    announced -= 1;
    if (handoff === null) handed.cut += 1;
    else if (handoff === "other_version") handed.otherVersion += 1;
    else if (
      handoff.call === call &&
      !handed.handoffs.some((other) => other.session === handoff.session)
    ) {
      handed.handoffs.push(handoff);
    }
  }
  handed.cut += Math.max(0, announced);
  return handed;
}

function parseLine(line: string): Handoff | "other_version" | null {
  if (Buffer.byteLength(line) > MAX_HANDOFF_BYTES) return null;
  const [, hash, json] = LINE.exec(line) ?? [];
  if (json === undefined || sha256(json) !== hash) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { version, ...handoff } = value as Record<string, unknown>;
  if (version !== HANDOFF_VERSION) return "other_version";
  return isHandoff(handoff) ? handoff : null;
}

function isHandoff(value: Record<string, unknown>): value is Handoff {
  const { command, call, store, session, file, argument } = value;
  return (
    (RECORD_COMMANDS as ReadonlyArray<unknown>).includes(command) &&
    typeof call === "string" &&
    typeof store === "string" &&
    typeof session === "string" &&
    /^ses_[0-9A-HJKMNP-TV-Z]{26}$/.test(session) &&
    (file === undefined || (typeof file === "string" && file.length > 0 && file.length <= 4096)) &&
    (argument === undefined || argument === true)
  );
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
