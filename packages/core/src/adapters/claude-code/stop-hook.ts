import { uncapturedDecisionPointIndexes } from "./ask-user-question.js";
import type { ClaudeTranscriptRecord } from "./transcript-importer.js";

/**
 * Default minimum number of FILE EDITS (Edit / Write / NotebookEdit) a session
 * must contain to read as substantive on edits alone. Read-only Bash does NOT
 * count toward this: a session that only ran `ls` / `grep` / `git status` did no
 * decision-worthy work and must stay silent rather than nag (the imprecision the
 * old raw command+edit count caused). A free-form decision point (see below)
 * makes a session substantive on its own, independent of this threshold.
 */
export const DEFAULT_STOP_HOOK_MIN_EDITS = 2;

/**
 * Commands that constitute capturing the session's intent: the agent ran one of
 * basou's capture verbs, so the why/next-step is recorded and no nudge is owed.
 * Matched against each Bash tool-use command string.
 *
 * The invocation may be either the `basou` binary/alias OR the CLI entry run via
 * node — `node /abs/.../cli/dist/index.js <verb>` — because in a non-interactive
 * context (this Stop hook, an agent's Bash) `basou` is often a shell alias that
 * is not on PATH, so the CLI is invoked by its node path instead. That is the
 * SAME reason the documented SessionStart hook uses the node path; a capture
 * done that way must not be missed (which would nudge a session that did record
 * its intent). The node arm is anchored to `cli/dist/index.js` — the tail shared
 * by both the source build (`packages/cli/dist/index.js`) and the npm install
 * (`@basou/cli/dist/index.js`) — so an unrelated `node scripts/index.js note` in
 * some other project does NOT masquerade as a Basou capture. The entry may be
 * quoted (`node "$HOME/.../cli/dist/index.js" note`), the binary may be named by
 * its path, and either may follow `command`, which is how a shell where `basou`
 * is an alias runs the installed one.
 *
 * Either invocation must START a command segment — at the beginning of the line
 * or after a `;` / `&` / `|` / `(` / newline separator (so `cd x && basou note`
 * matches) — so a capture verb merely MENTIONED inside another command's quoted
 * argument (e.g. `rg "basou note"`, `echo "node …/cli/dist/index.js note"`) does
 * NOT falsely count as a capture and permanently silence the nudge.
 *
 * This stays a best-effort heuristic, deliberately not a shell parser: a
 * separator INSIDE a quoted argument can still satisfy the segment-start guard,
 * and wrapper forms (an env prefix, intervening `node` flags, `pnpm`/`npx`) are
 * not recognized. Both were already true of the `basou`-only predicate; the
 * cost of a miss is one redundant nudge, never a blocked turn.
 */
const CLI_ENTRY =
  /(?:"[^"\n]*cli\/dist\/index\.js"|'[^'\n]*cli\/dist\/index\.js'|\S*cli\/dist\/index\.js)/;
const CAPTURE_INVOCATION = new RegExp(
  `(?:command\\s+)?(?:(?:[^\\s;&|()'"]*\\/)?basou|(?:\\S*\\/)?node\\s+${CLI_ENTRY.source})`,
);
const CAPTURE_VERB = /(?:decision\s+(?:capture|record)|note)\b/;
const CAPTURE_COMMAND_PATTERN = new RegExp(
  `(?:^|[\\n;&|(])\\s*${CAPTURE_INVOCATION.source}\\s+${CAPTURE_VERB.source}`,
);

/**
 * Commands that ship work outward — the boundary at which an adversarial /
 * second-opinion review should already have run. Matched against each Bash
 * command string with the SAME segment-start guard as
 * {@link CAPTURE_COMMAND_PATTERN}: the ship verb must START a command segment
 * (line start or after a `;` / `&` / `|` / `(` / newline) so a ship command
 * merely MENTIONED inside another command's quoted argument (e.g.
 * `echo "git push"`, `rg "gh pr create"`) does not falsely trip the gate.
 *
 * Built-in coverage only — `git` / `gh` are near-universal. A declared,
 * per-workspace override (`ship_acts`) and a code-vs-docs edit filter are
 * deliberate follow-ups, NOT part of this MVP: the gate starts on built-in
 * patterns at the same edit threshold as capture, and dogfeedback tunes it.
 *
 * Each verb is closed with a `(?![-\w])` lookahead, not a bare `\b`: `\b` treats
 * a hyphen as a boundary, so `git\s+merge\b` would also match the read-only
 * `git merge-base` / `git merge-tree` (and `\w` keeps `git pushd` etc. out). The
 * lookahead requires the verb to end at a real token boundary (space / EOL /
 * quote), so hyphenated sibling subcommands are NOT mistaken for a ship act.
 *
 * Best-effort heuristic, like the capture predicate: a separator inside a
 * quoted argument (or a heredoc's text) can still satisfy the guard, wrapper
 * forms (env prefix, `xargs`, ...) are not recognized, and every `git merge`
 * counts, a local fast-forward included. Since the gate reminds once per ship,
 * the cost of a false match is one reminder given at the wrong command: it
 * covers the edits made before that command, so a real ship right after them
 * is not reminded about again. Never a blocked turn beyond that one.
 */
const SHIP_ACT_PATTERN =
  /(?:^|[\n;&|(])\s*(?:git\s+push|git\s+merge|gh\s+pr\s+(?:create|merge))(?![-\w])/;

/**
 * A `git push` carrying a dry-run flag (`--dry-run` / `-n`) in its OWN command
 * segment: it reports what it WOULD ship without shipping, so it is not a ship
 * act. The flag is scoped to the push's segment (`[^\n;&|()]*?`) so an unrelated
 * `-n` on another command (`git commit -n && git push`) does not wrongly clear a
 * real push. `git push` is the only built-in ship verb with a dry-run form that
 * matters. A miss here is a false-NEGATIVE (one un-nudged ship) — the safe
 * direction — never a false block.
 */
const DRY_RUN_PUSH_PATTERN = /(?:^|[\n;&|(])\s*git\s+push\b[^\n;&|()]*?\s-(?:-dry-run|n)\b/;

/**
 * Whether a Bash command string ships work outward. Matches a built-in ship
 * verb ({@link SHIP_ACT_PATTERN}) but rules out a dry-run push
 * ({@link DRY_RUN_PUSH_PATTERN}).
 */
export function isShipAct(command: string): boolean {
  return SHIP_ACT_PATTERN.test(command) && !DRY_RUN_PUSH_PATTERN.test(command);
}

/**
 * Whether a ship act ({@link isShipAct}) sent new work out: a push that takes a
 * branch along, a pull request opened, a pull request merged. Narrower than the
 * review gate's rule, because where this is asked the command alone is taken for
 * work worth a record ({@link StopHookSessionScan.handover}), with no edit
 * beside it: a local `git merge`, a push that only deletes or only takes tags
 * along, and a `--help` or a dry run say nothing about work done here.
 *
 * Unlike {@link SHIP_ACT_PATTERN}, it reads the line as the shell does
 * ({@link shellCommandsOf}), so what a quoted title says is no option and what a
 * heredoc holds is no command. A name that reads as a version (`v1.2.3`) is
 * taken for a tag.
 */
export function publishesWork(command: string): boolean {
  if (!isShipAct(command)) return false;
  return shellCommandsOf(command).some(([program, verb, ...rest]) => {
    if (program === "git" && verb === "push") return pushesBranch(rest);
    if (program !== "gh" || verb !== "pr") return false;
    const [action, ...options] = rest;
    if (action !== "create" && action !== "merge") return false;
    return !options.some((option) => /^(?:--help|-h|--dry-run)$/.test(option));
  });
}

/** The `git push` options that take the word after them for their value. */
const PUSH_OPTIONS_WITH_VALUE = new Set([
  "-o",
  "--push-option",
  "--receive-pack",
  "--exec",
  "--repo",
]);

/** Whether `git push` with these words takes a branch along. */
function pushesBranch(words: ReadonlyArray<string>): boolean {
  const redirect = words.findIndex((word) => /^\d*[<>]/.test(word));
  const own = (redirect < 0 ? words : words.slice(0, redirect)).filter(
    (_, at, all) => !PUSH_OPTIONS_WITH_VALUE.has(all[at - 1] ?? ""),
  );
  if (own.some((word) => /^(?:--help|-h|--dry-run|-n|--delete|-d)$/.test(word))) return false;
  const [, ...refs] = own.filter((word) => !word.startsWith("-"));
  if (refs.length === 0) return !own.includes("--tags");
  return refs.some((ref, at) => {
    if (ref === "tag" || refs[at - 1] === "tag") return false;
    // `<from>:<to>`; nothing before the colon deletes what is after it.
    const [from, to = from] = ref.replace(/^\+/, "").split(":");
    return from !== "" && !/^(?:refs\/tags\/|v?\d+\.\d+(?:[-+.][\w.+-]*)?$)/.test(to ?? "");
  });
}

/** What may stand before a program's name and leaves it the program that runs. */
const WRAPPER =
  /^(?:[A-Za-z_]\w*=.*|command|env|exec|nohup|sudo|time|if|then|elif|else|while|until|do|!|\{)$/s;

/** A command of a line: what only wraps it (`A=1`, `command`, `then`), its program as written, and the rest. */
type ShellCommand = { wrap: string[]; program: string | undefined; args: string[] };

function commandsOf(line: string): ShellCommand[] {
  return shellCommandsOf(line).map((words) => {
    const at = words.findIndex((word) => !WRAPPER.test(word));
    const [program, ...args] = at < 0 ? [] : words.slice(at);
    return { wrap: at < 0 ? words : words.slice(0, at), program, args };
  });
}

function withoutFolder(program: string): string {
  return program.slice(program.lastIndexOf("/") + 1);
}

/** Whether a command line runs `git` or `gh`, whatever for. */
export function runsGit(command: string): boolean {
  if (!/git|gh/.test(command)) return false;
  return commandsOf(command).some(({ program = "" }) =>
    /^(?:git|gh)$/.test(withoutFolder(program)),
  );
}

/** Whether a command line runs the basou command `name` (`decision capture`), by either form. */
export function runsBasou(command: string, name: string): boolean {
  return commandsOf(command).some((each) => isNamed(basouWordsOf(each), name));
}

/** The words a command gives basou, run by either form, or `undefined` when it runs something else. */
function basouWordsOf({ program = "", args }: ShellCommand): string[] | undefined {
  const own = withoutFolder(program);
  if (own === "basou") return args;
  return own === "node" && /cli\/dist\/index\.js$/.test(args[0] ?? "") ? args.slice(1) : undefined;
}

function isNamed(words: ReadonlyArray<string> | undefined, name: string): boolean {
  return words !== undefined && name.split(" ").every((word, at) => words[at] === word);
}

/** Whether basou only prints its own help, which `basou exec` can leave to the program it runs. */
function asksForHelp(words: ReadonlyArray<string>): boolean {
  if (words.includes("exec") || words.includes("run")) return false;
  return words.includes("--help") || words.includes("-h");
}

/** What a line may run beside basou to give it its text or to move about: none runs another program. */
const PLAIN_PROGRAMS = new Set(
  "cat printf echo cd pwd true false test [ : set export exit sleep head tail grep tee jq ls mkdir rm for done fi case esac }".split(
    " ",
  ),
);

/**
 * The variables such a line may set. Any other may decide which program a name
 * stands for or what a program loads: `PATH`, zsh's `path`, `NODE_OPTIONS`,
 * `PS4`. A name in lower case is the line's own, but for those of zsh's.
 */
const HARMLESS_VARIABLE = /^(?:LANG|LC_\w+|TZ|(?![a-z0-9_]*path$)[a-z_][a-z0-9_]*)$/;

/** What a line may hand `set`: how the shell runs on, and no value. */
const SHELL_OPTION = /^(?:[-+][euxo]+|pipefail|errexit|nounset|xtrace)$/;

/** Whether a command sets no variable but a {@link HARMLESS_VARIABLE}, by any way it has to. */
function setsOnlyHarmless({ wrap, program, args }: ShellCommand): boolean {
  const set = wrap.filter((word) => word.includes("="));
  // `commands=(cat ./cat)`: what the brackets hold is read as a command of its own.
  if (program === undefined && wrap.at(-1)?.endsWith("=")) return false;
  if (program === "export") set.push(...args);
  if (program === "for") set.push(...args.slice(0, Math.max(args.indexOf("in"), 1)));
  if (program === "set" && !args.every((word) => SHELL_OPTION.test(word))) return false;
  // `printf -v PATH ./bin`
  if (program === "printf" && /^-(?!-$)/.test(args[0] ?? "")) return false;
  return set.every((word) => HARMLESS_VARIABLE.test(word.split("=", 1)[0] ?? ""));
}

/**
 * Whether nothing but the basou commands `names`, and what
 * {@link PLAIN_PROGRAMS} names, can have printed what a command line printed. A
 * test run beside them could print anything, a line that reads as basou's own
 * included, and so could one that another basou command runs (`basou exec`), so
 * of the others only a look at the help counts. A plain program counts by its
 * bare name or from the system's folders: a file of that name in a repository is
 * another program. So may a file named basou be: whether it lies in the
 * workspace is for the caller to find out ({@link basouFilesOf}).
 *
 * This is for the lines an agent writes as a matter of course, not proof against
 * one written to get past it: whoever decides what an agent runs can have it
 * record anything by basou itself.
 */
export function runsBasouAlone(command: string, names: ReadonlyArray<string>): boolean {
  return commandsOf(command).every((each) => {
    if (!setsOnlyHarmless(each)) return false;
    if (each.program === undefined) return true;
    const words = basouWordsOf(each);
    if (words !== undefined)
      return asksForHelp(words) || names.some((name) => isNamed(words, name));
    return PLAIN_PROGRAMS.has(each.program.replace(/^\/(?:usr\/)?bin\//, ""));
  });
}

/** The files a command line names to run basou, as written: none where it goes by the bare name. */
export function basouFilesOf(command: string): string[] {
  return commandsOf(command).flatMap((each) => {
    if (basouWordsOf(each) === undefined) return [];
    const { program = "", args } = each;
    const named = withoutFolder(program) === "node" ? [program, args[0] ?? ""] : [program];
    return named.filter((word) => word.includes("/"));
  });
}

/** Stands among the commands of a line for one it runs in backquotes, which is not read. */
const BACKQUOTED = "`";

/** What stands for the output of a `$( )`: something, though not known what. */
const SUBSTITUTED = "$()";

/**
 * The commands of a shell line, each as its words with the quotes and the escapes
 * taken off. It reads as much of the shell as an agent's command lines use:
 * quotes, a backslash (a line it continues included), comments, heredocs, whose
 * text belongs to no command, and `$( )`, whose commands stand beside the others
 * and which leaves {@link SUBSTITUTED} where it was. What is in backquotes is not
 * read, and {@link BACKQUOTED} stands for it. Nothing is expanded, and a redirect
 * stays among the words.
 */
function shellCommandsOf(line: string): string[][] {
  const commands: string[][] = [];

  /** Read from `at` to the `)` that ends a `$( )`, or to the end; gives where it stopped. */
  const read = (from: number, nested: boolean): number => {
    let words: string[] = [];
    let word: string | undefined;
    let depth = 0;
    const heredocs: Array<{ delimiter: string; quoted: boolean }> = [];
    const endWord = (): void => {
      if (word !== undefined) words.push(word);
      word = undefined;
    };
    const endCommand = (): void => {
      endWord();
      if (words.length > 0) commands.push(words);
      words = [];
    };

    let at = from;
    while (at < line.length) {
      const char = line[at] as string;
      if (char === "\\") {
        const escaped = line[at + 1] ?? "";
        if (escaped !== "\n") word = (word ?? "") + escaped;
        at += 2;
      } else if (char === "'") {
        const end = line.indexOf("'", at + 1);
        const stop = end < 0 ? line.length : end;
        word = (word ?? "") + line.slice(at + 1, stop);
        at = stop + 1;
      } else if (char === '"') {
        word ??= "";
        at += 1;
        while (at < line.length && line[at] !== '"') {
          if (line[at] === "\\") {
            word += line[at + 1] ?? "";
            at += 2;
          } else if (line.startsWith("$(", at)) {
            word += SUBSTITUTED;
            at = read(at + 2, true);
          } else {
            if (line[at] === "`") commands.push([BACKQUOTED]);
            word += line[at];
            at += 1;
          }
        }
        at += 1;
      } else if (line.startsWith("$(", at)) {
        word = (word ?? "") + SUBSTITUTED;
        at = read(at + 2, true);
      } else if (char === "#" && word === undefined) {
        const end = line.indexOf("\n", at);
        at = end < 0 ? line.length : end;
      } else if (line.startsWith("<<", at)) {
        // `<<<` opens none: what follows it is no delimiter.
        const opener = /^<<-?[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|()<>'"]+))/.exec(
          line.slice(at, at + 200),
        );
        endWord();
        words.push("<<");
        if (opener !== null) {
          heredocs.push({
            delimiter: opener[1] ?? opener[2] ?? opener[3] ?? "",
            quoted: /['"\\]/.test(opener[0]),
          });
        }
        at += opener?.[0].length ?? 2;
      } else if (char === "\n") {
        endCommand();
        at += 1;
        for (const { delimiter, quoted } of heredocs.splice(0)) {
          const text = at;
          at = afterHeredoc(line, at, delimiter);
          // The shell runs what such a text holds, as it does in double quotes.
          if (!quoted && /`|\$\(/.test(line.slice(text, at))) commands.push([BACKQUOTED]);
        }
      } else if (char === ")" && nested && depth === 0) {
        endCommand();
        return at + 1;
      } else if (/[;&|()]/.test(char) && !isRedirect(line, at)) {
        if (char === "(") depth += 1;
        if (char === ")") depth -= 1;
        endCommand();
        at += 1;
      } else if (/\s/.test(char)) {
        endWord();
        at += 1;
      } else {
        if (char === "`") commands.push([BACKQUOTED]);
        word = (word ?? "") + char;
        at += 1;
      }
    }
    endCommand();
    return at;
  };

  read(0, false);
  return commands;
}

/** Whether the `&` at `at` belongs to a redirect (`2>&1`, `&>log`) and ends no command. */
function isRedirect(line: string, at: number): boolean {
  return line[at] === "&" && (/[<>]/.test(line[at - 1] ?? "") || line[at + 1] === ">");
}

/** Where the line after a heredoc's delimiter starts, given where its text does. */
function afterHeredoc(line: string, from: number, delimiter: string): number {
  let at = from;
  while (at < line.length) {
    const newline = line.indexOf("\n", at);
    const end = newline < 0 ? line.length : newline;
    const text = line.slice(at, end);
    at = end + 1;
    // `<<-` takes leading tabs off; elsewhere a tab before it is text, but rare.
    if (text.replace(/^\t+/, "") === delimiter) break;
  }
  return Math.min(at, line.length);
}

/**
 * Whether a shell command string runs one of basou's capture verbs
 * ({@link CAPTURE_COMMAND_PATTERN}). Shared with the Codex reading, which
 * applies the same rule to the commands a rollout records.
 */
export function isCaptureCommand(command: string): boolean {
  return CAPTURE_COMMAND_PATTERN.test(command);
}

/**
 * Whether a shell command string records a review ({@link REVIEW_RECORD_PATTERN}).
 * Shared with the Codex reading, as {@link isCaptureCommand} is.
 */
export function isReviewRecordCommand(command: string): boolean {
  return REVIEW_RECORD_PATTERN.test(command);
}

/**
 * Recording that a review ran: `basou review record` (or the node-path form,
 * for the same alias-not-on-PATH reason as {@link CAPTURE_COMMAND_PATTERN}).
 * When present this session, the review gate is satisfied and stays silent —
 * the twin signal to {@link CAPTURE_COMMAND_PATTERN} for the capture gate.
 */
const REVIEW_RECORD_PATTERN = new RegExp(
  `(?:^|[\\n;&|(])\\s*${CAPTURE_INVOCATION.source}\\s+review\\s+record\\b`,
);

/** Tool-use names that mutate a file; each counts as one substantive edit. */
export const FILE_EDIT_TOOLS = ["Edit", "Write", "NotebookEdit"] as const;

/** Whether a tool of this name mutates a file (see {@link FILE_EDIT_TOOLS}). */
export function isFileEditTool(name: string): boolean {
  return (FILE_EDIT_TOOLS as ReadonlyArray<string>).includes(name);
}

/**
 * The mark a review reminder carries: this prefix, a colon, and the tool_use id
 * of the newest ship act the reminder covers.
 *
 * The transcript is what remembers that a ship was already reminded about, the
 * way the protocol delivery remembers what it delivered: the tool records a
 * blocking hook's output in the transcript (as the feedback the blocked turn
 * continues from, and as an attachment), so on a later turn the mark is found
 * there and no state is written to disk. A mark counts only when its id is the
 * id of a ship act in the part of the transcript read, so where else the mark
 * sits (an agent quoting it, a copy of the conversation) and how many times it
 * appears does not change the answer, and a mark copied from elsewhere (a test
 * fixture, another session) names no ship here and counts for nothing.
 *
 * Two kinds of record are left out, being the tool's own bookkeeping rather
 * than anything the agent was shown: a `system` record (a turn's Stop summary
 * among them), and a `hook_success` attachment, the tool's copy of a hook's raw
 * output. A reminder found only there may never have reached the agent, so it
 * is not taken as given, and it is given again on a later turn.
 */
const REVIEW_REMINDER_MARK = "basou:review-reminded";
const REVIEW_REMINDER_MARK_PATTERN = /basou:review-reminded:([A-Za-z0-9_-]+)/g;

/**
 * The ids a mark can carry: exactly what {@link REVIEW_REMINDER_MARK_PATTERN}
 * reads back. A ship act whose id holds anything else is treated as having no
 * id, so the reminder never promises a once-per-ship it could not keep.
 */
const MARKABLE_SHIP_ID = /^[A-Za-z0-9_-]+$/;

/**
 * How deep {@link collectReviewReminderMarks} descends into a record. A
 * transcript record nests a few levels at most; the cap only keeps a
 * pathological record from exhausting the stack, at the cost of one repeated
 * reminder if a mark were ever nested past it.
 */
const MARK_SCAN_MAX_DEPTH = 32;

export type StopHookEvaluationInput = {
  /**
   * Parsed transcript records, one per JSONL line of the current session's
   * transcript. The caller drops malformed lines; this function reads every
   * field defensively, like the importer, since the format is undocumented.
   */
  records: ReadonlyArray<ClaudeTranscriptRecord>;
  /**
   * The Stop hook's `stop_hook_active` stdin flag: true when Claude is already
   * continuing because of a previous Stop-hook response. When true the nudge
   * stays silent so it can never form a continuation loop.
   */
  stopHookActive: boolean;
  /** Override the file-edit threshold (defaults to {@link DEFAULT_STOP_HOOK_MIN_EDITS}). */
  minEdits?: number;
};

/**
 * Why the hook stayed silent (useful for tests and `--json` introspection).
 * `already_reminded`: a capture reminder was given, and what the session did
 * since is not enough for another. Only a reading that hands its reminders over
 * without holding the turn finds earlier ones
 * ({@link StopHookSessionScan.handover}).
 */
export type StopHookSilentReason =
  | "stop_hook_active"
  | "not_substantive"
  | "already_captured"
  | "already_reminded";

/**
 * Why the review gate stayed silent. The gate fires only when a ship act not yet
 * reminded about, enough file edits before it, and the ABSENCE of a review
 * record all hold; each reason names the first of those that did not. Every
 * count is over the part of the session's transcript the hook reads.
 *  - `stop_hook_active`: loop guard — a continuation turn never fires.
 *  - `no_ship_act`: the session shipped nothing (review is a pre-ship act, so a
 *    session that did not push / open / merge owes no review).
 *  - `already_reminded`: every ship act is one an earlier reminder already
 *    covered; nothing was shipped since.
 *  - `not_substantive_code`: shipped since the last reminder, but fewer than
 *    `minEdits` file edits were made between that reminder's ship and this
 *    newest one.
 *  - `already_reviewed`: a `basou review record` ran this session.
 */
export type ReviewGateSilentReason =
  | "stop_hook_active"
  | "no_ship_act"
  | "already_reminded"
  | "not_substantive_code"
  | "already_reviewed";

/**
 * The review gate's verdict, computed INDEPENDENTLY of the capture gate in the
 * same transcript pass: a session can have captured its decisions yet still owe
 * a review (it shipped code without recording one), and vice versa. Returned
 * alongside the capture verdict; the CLI composes the two into one nudge or
 * block.
 */
export type ReviewGateResult =
  | { fires: false; reason: ReviewGateSilentReason }
  | { fires: true; additionalContext: string };

export type StopHookCounts = {
  /** Bash tool uses (informational — does NOT drive the trigger). */
  commandCount: number;
  /** File edits (Edit / Write / NotebookEdit) — the primary substantive signal. */
  fileCount: number;
  /** Free-form AskUserQuestion answers (uncaptured conversational decisions). */
  decisionPointCount: number;
};

export type StopHookEvaluation =
  | ({ kind: "silent"; reason: StopHookSilentReason; review: ReviewGateResult } & StopHookCounts)
  | ({ kind: "nudge"; additionalContext: string; review: ReviewGateResult } & StopHookCounts);

/**
 * Decide whether a finished turn warrants a non-blocking capture nudge.
 *
 * Pure: no disk or environment access. The CLI handler reads the Stop hook's
 * stdin payload and the transcript file, parses the JSONL into `records`, and
 * passes them here. A `nudge` result is rendered as
 * `hookSpecificOutput.additionalContext` (non-blocking — Claude may act on it
 * or stop); a `silent` result emits nothing.
 *
 * The nudge fires only when ALL hold:
 *  - not already continuing from a prior nudge (`stopHookActive` is false), so
 *    the hook never loops;
 *  - the session did CONTENT-SUBSTANTIVE work, so trivial / read-only check
 *    sessions are left alone. Substantive = EITHER enough file edits
 *    (>= `minEdits`) OR a free-form AskUserQuestion answer (an uncaptured
 *    conversational decision). Raw read-only Bash (ls / grep / git status) does
 *    NOT count — the old raw command+edit count nagged on pure exploration;
 *  - no capture verb (`basou decision capture` / `decision record` / `note`)
 *    was run this session, so a session that already recorded its intent is
 *    left alone.
 *
 * It ALSO computes a second, independent verdict: the {@link ReviewGateResult}
 * (whether the session shipped (a push / PR / merge) after enough file edits,
 * without recording a review, and was not already reminded about that ship).
 * The two are computed from one read of the records and returned together; the
 * CLI composes them. The review verdict is purely additive here: the capture
 * `kind` / `additionalContext` / `reason` do not depend on it, so consumers
 * that read only the capture signal are unaffected.
 */
export function evaluateStopHook(input: StopHookEvaluationInput): StopHookEvaluation {
  const minEdits = input.minEdits ?? DEFAULT_STOP_HOOK_MIN_EDITS;

  // Loop guard first: a turn that is already a continuation from a prior nudge
  // can never nudge again, so short-circuit before scanning the transcript at
  // all (the counts are unused on this path). Both gates honor it.
  if (input.stopHookActive) {
    return {
      kind: "silent",
      reason: "stop_hook_active",
      review: { fires: false, reason: "stop_hook_active" },
      commandCount: 0,
      fileCount: 0,
      decisionPointCount: 0,
    };
  }

  const scan = scanTranscript(input.records);
  return decideStopHook(
    {
      commandCount: scan.commandCount,
      fileCount: scan.edits.length,
      decisionPointCount: scan.decisionPoints.length,
      captured: scan.captured,
      reviewed: scan.reviewed,
      acts: scan.acts,
      remindedShipIds: () => collectReviewReminderMarks(input.records, isToolBookkeeping),
    },
    minEdits,
  );
}

/** What a Claude Code transcript says a session did; every `at` is a record's index. */
export type TranscriptScan = {
  commandCount: number;
  captured: boolean;
  reviewed: boolean;
  /** File edits; `path` is absent when the call does not name one. */
  edits: Array<{ at: number; path: string | undefined }>;
  /** The records that asked each uncaptured decision point. */
  decisionPoints: number[];
  /** Ship acts and file edits, in the order the session made them. */
  acts: Array<StopHookAct & { at: number }>;
  /** The ship acts that sent new work out ({@link publishesWork}). */
  published: number[];
};

/**
 * What the commands print that recorded something, by what they recorded. One
 * command line can hold several of them, and one that recorded says nothing of
 * another that failed, nor does an id some other command printed. The last arm
 * of each is what they print with `--json`; the one with an event id alone, what
 * they print when the record was made and closing its session failed.
 */
const RECORDED_ID = "[0-9A-HJKMNP-TV-Z]{26}";
export const CAPTURE_OUTPUT = new RegExp(
  [
    `\\bRecorded (?:note evt|(?:track )?decision|evt)_${RECORDED_ID} in `,
    "\\bCaptured \\d+ decisions? in ",
    `\\{"event_id":"evt_${RECORDED_ID}",(?:"[a-z_]+":"[^"]*",)*"body":`,
    `\\{"decision_id":"decision_${RECORDED_ID}","event_id":`,
  ].join("|"),
);
export const REVIEW_OUTPUT = new RegExp(
  [
    "\\bRecorded review by ",
    `\\bRecorded evt_${RECORDED_ID} in `,
    `"event_id":"evt_${RECORDED_ID}","review":`,
  ].join("|"),
);

/**
 * The calls that ended in an error, by tool_use id, each with the text its
 * result holds: a tool that refused, a command that exited non-zero, a call the
 * user denied.
 */
export function failedCalls(
  records: ReadonlyArray<ClaudeTranscriptRecord>,
): ReadonlyMap<string, string> {
  const failed = new Map<string, string>();
  for (const record of records) {
    if (readString(record.type) !== "user" || !isObject(record.message)) continue;
    const { content } = record.message;
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (!isObject(item) || item.type !== "tool_result" || item.is_error !== true) continue;
      const id = readString(item.tool_use_id);
      const parts = Array.isArray(item.content) ? item.content : [item.content];
      const texts = parts.map((part) => (isObject(part) ? part.text : part));
      if (id !== undefined) failed.set(id, texts.join("\n"));
    }
  }
  return failed;
}

/**
 * Read a transcript once, for every rule that asks what the session did. A call
 * that failed did nothing: no edit was made, nothing was shipped, nothing was
 * recorded. One command line can record and then fail at something else, so a
 * record counts all the same when the output says that basou made one of its kind.
 */
export function scanTranscript(records: ReadonlyArray<ClaudeTranscriptRecord>): TranscriptScan {
  const scan: TranscriptScan = {
    commandCount: 0,
    captured: false,
    reviewed: false,
    edits: [],
    decisionPoints: uncapturedDecisionPointIndexes(records),
    acts: [],
    published: [],
  };
  const failed = failedCalls(records);
  for (const [at, record] of records.entries()) {
    if (readString(record.type) !== "assistant") continue;
    for (const tool of toolUsesOf(record)) {
      const name = readString(tool.name);
      if (name === undefined) continue;
      const toolInput = isObject(tool.input) ? tool.input : undefined;
      const error = failed.get(readString(tool.id) ?? "");
      if (name === "Bash") {
        scan.commandCount += 1;
        const command = readString(toolInput?.command);
        if (command === undefined) continue;
        const did = (output: RegExp) => error === undefined || output.test(error);
        if (isCaptureCommand(command) && did(CAPTURE_OUTPUT)) scan.captured = true;
        if (isReviewRecordCommand(command) && did(REVIEW_OUTPUT)) scan.reviewed = true;
        if (error !== undefined) continue;
        if (isShipAct(command)) scan.acts.push({ kind: "ship", id: markableShipId(tool.id), at });
        if (publishesWork(command)) scan.published.push(at);
      } else if (isFileEditTool(name) && error === undefined) {
        const path = readString(toolInput?.file_path) ?? readString(toolInput?.notebook_path);
        scan.edits.push({ at, path });
        scan.acts.push({ kind: "edit", at });
      }
    }
  }
  return scan;
}

/**
 * What a session's record says, as the Stop hook's rules read it. Each tool
 * reads its own record into this shape; {@link decideStopHook} then applies the
 * same rules to either, so a Codex session and a Claude Code session owe the
 * same reminders for the same work.
 */
export type StopHookSessionScan = StopHookCounts & {
  /** A capture verb ran in the part of the session read. */
  captured: boolean;
  /** A `basou review record` ran in the part of the session read. */
  reviewed: boolean;
  /** Ship acts and file edits, in the order the session made them. */
  acts: ReadonlyArray<StopHookAct>;
  /**
   * `fileCount` is the number of files git saw changed in the workspace's
   * repositories since the session started, not the files the record names
   * as edited. That count can include changes made by others, so the reminder
   * says it in those words. Only a Codex reading sets it.
   */
  fileCountFromObservation?: boolean;
  /**
   * The ship ids earlier review reminders named. Called only when the session
   * shipped something, since finding them means reading every record again.
   */
  remindedShipIds: () => ReadonlySet<string>;
  /**
   * Set for a reminder handed over without holding the turn, beside something
   * the agent reads anyway: the user's next message, or the result of a tool it
   * called. Such a reminder shares the turn with a request, so its text never
   * tells the agent to stop, and it is given once for the work it covers.
   * Absent, the text is the one a Stop hook gives, on every turn that still owes
   * it.
   */
  handover?: {
    beside: "next_message" | "tool_result";
    /**
     * How many files the reminder says the session changed. `fileCount` counts
     * edits, so one file edited three times is 3 there and 1 here.
     */
    files: number;
    /**
     * How often the session sent new work out ({@link publishesWork}), where that
     * by itself is work to record. A Claude Code reading sets it: it does not see
     * files written through the shell, so for work done that way the push is the
     * only sign. A Codex reading counts those files and leaves this out.
     */
    ships?: number;
    /**
     * What the session did after its newest capture reminder; absent when the
     * part of the session read holds none.
     */
    sinceLastReminder?: WorkSinceCaptureReminder;
  };
};

/** What a session did after a capture reminder, as {@link decideStopHook} weighs it. */
export type WorkSinceCaptureReminder = {
  /** Files it changed, each counted once however often it was edited. */
  files: number;
  /** Free-form answers. */
  decisionPoints: number;
  /** Ships, where {@link StopHookSessionScan.handover} counts them. */
  ships?: number;
};

/**
 * How every reminder handed over without holding the turn begins. With
 * {@link CAPTURE_REMINDER_MARK} after it, it tells a reminder given from other
 * text that quotes the mark, such as the position a session starts with. Only
 * these two are looked for: the words around them can change.
 */
export const REMINDER_TAG = "[basou:reminder]";

/**
 * The mark a capture reminder handed over without holding the turn carries.
 * The reading that looks for an earlier reminder goes by it, not by the words
 * around it, so those can change without a session being reminded twice across
 * an upgrade.
 */
export const CAPTURE_REMINDER_MARK = "basou:capture-reminded";

/** Whether `text`, something a hook handed over, holds a capture reminder. */
export function holdsCaptureReminder(text: string): boolean {
  const tag = text.indexOf(REMINDER_TAG);
  return tag >= 0 && text.includes(CAPTURE_REMINDER_MARK, tag);
}

/**
 * Apply the Stop hook's rules to a scanned session: the capture verdict and,
 * independently, the review verdict. The caller has already honoured the
 * loop guard (`stop_hook_active`); nothing here reads a vendor's record.
 */
export function decideStopHook(
  scan: StopHookSessionScan,
  minEdits: number = DEFAULT_STOP_HOOK_MIN_EDITS,
): StopHookEvaluation {
  const { commandCount, fileCount, decisionPointCount, handover } = scan;
  const counts: StopHookCounts = { commandCount, fileCount, decisionPointCount };
  // The review gate is independent of the capture outcome, so compute it once
  // and attach it to every post-scan return (e.g. a session can be
  // `already_captured` yet still owe a review).
  const review = evaluateReviewGate({
    acts: scan.acts,
    reviewed: scan.reviewed,
    reminded: scan.acts.some((act) => act.kind === "ship") ? scan.remindedShipIds() : new Set(),
    minEdits,
    handedOver: handover !== undefined,
  });

  if (scan.captured) {
    return { kind: "silent", reason: "already_captured", review, ...counts };
  }
  // Content-aware substantiveness: read-only Bash no longer counts. A session is
  // substantive when it edited enough files OR hit a free-form decision point —
  // the precise signals indicating decision-worthy work the next session should
  // be able to resume from.
  // A reminder handed over with the next message also comes before the first
  // turn, where a `minEdits` of 0 would find work in a session that did none.
  const enough = handover !== undefined ? Math.max(1, minEdits) : minEdits;
  const substantive = fileCount >= enough || decisionPointCount > 0 || (handover?.ships ?? 0) > 0;
  if (!substantive) {
    return { kind: "silent", reason: "not_substantive", review, ...counts };
  }
  // The same bar again, over what was done since the last reminder: a turn that
  // added nothing to what it covered is not reminded again.
  const since = handover?.sinceLastReminder;
  if (
    since !== undefined &&
    since.files < enough &&
    since.decisionPoints === 0 &&
    (since.ships ?? 0) === 0
  ) {
    return { kind: "silent", reason: "already_reminded", review, ...counts };
  }

  return {
    kind: "nudge",
    additionalContext: renderNudge(
      handover === undefined ? counts : { ...counts, fileCount: handover.files },
      scan.fileCountFromObservation === true,
      handover,
    ),
    review,
    ...counts,
  };
}

/** A ship act or a file edit, as the review gate sees it, in session order. */
export type StopHookAct =
  | {
      kind: "ship";
      id: string | undefined;
      /** A second id a mark for this ship carries, where another reading goes by that one. */
      alsoId?: string;
    }
  | { kind: "edit" };

/**
 * Decide whether a finished turn warrants a review nudge. It is given once per
 * ship: it fires when the session SHIPPED work (a push / PR / merge) that no
 * earlier reminder covered, after at least `minEdits` file edits made since the
 * ship the last reminder covered (or since the start of what was read), and
 * recorded NO review (`basou review record`).
 *
 * Which ships a reminder covered is read back from the transcript: each
 * reminder carries a mark naming the newest ship act it covers (see
 * {@link REVIEW_REMINDER_MARK}), which also covers every ship before it. Only
 * the edits made BEFORE the newest ship count toward the threshold; an edit
 * made after it has not been shipped yet, and counts toward the next ship. So a
 * later turn that shipped nothing stays silent, and so does a ship with too few
 * edits since the last reminded one (merging the pull request the reminder was
 * about, say).
 *
 * A ship act without an id (or with one a mark cannot carry) cannot be named by
 * a mark, so nothing records that it was reminded about and it is reminded
 * about again, as before marks existed. Whatever the marks say, the gate fires
 * only where firing on every ship and every edit in what was read would have
 * fired too.
 *
 * Unlike the capture gate, a free-form decision point does NOT make this fire —
 * you review code that shipped, not a conversation — so it keys on file edits
 * alone, with no code-vs-docs filter. The reasons are checked in the AND order
 * (ship -> not yet reminded -> substantive -> not reviewed) so the silent
 * reason names the first unmet condition.
 */
function evaluateReviewGate(input: {
  acts: ReadonlyArray<StopHookAct>;
  reviewed: boolean;
  reminded: ReadonlySet<string>;
  minEdits: number;
  handedOver: boolean;
}): ReviewGateResult {
  let newestShip = -1;
  let newestRemindedShip = -1;
  input.acts.forEach((act, index) => {
    if (act.kind !== "ship") return;
    newestShip = index;
    if (act.id !== undefined && input.reminded.has(act.id)) newestRemindedShip = index;
  });
  if (newestShip < 0) return { fires: false, reason: "no_ship_act" };
  if (newestShip <= newestRemindedShip) return { fires: false, reason: "already_reminded" };

  let edits = 0;
  for (let index = newestRemindedShip + 1; index < newestShip; index += 1) {
    if (input.acts[index]?.kind === "edit") edits += 1;
  }
  if (edits < input.minEdits) return { fires: false, reason: "not_substantive_code" };
  if (input.reviewed) return { fires: false, reason: "already_reviewed" };

  const newest = input.acts[newestShip];
  const shipIds = newest?.kind === "ship" ? [newest.id, newest.alsoId] : [];
  return {
    fires: true,
    additionalContext: renderReviewNudge(
      shipIds.filter((id) => id !== undefined),
      input.handedOver,
    ),
  };
}

/**
 * The ids named by review-reminder marks in `records`. Every string in every
 * record but the ones `skip` names is searched, not one field of one record
 * type: the tool records a hook's output in more than one place and in an
 * undocumented shape, and a mark only counts when its id is a ship act's id,
 * which a mark from anywhere else cannot be. What a caller skips is its tool's
 * bookkeeping, the records the agent was not shown (for Claude Code, see
 * {@link REVIEW_REMINDER_MARK}).
 */
export function collectReviewReminderMarks(
  records: ReadonlyArray<Record<string, unknown>>,
  skip: (record: Record<string, unknown>) => boolean = () => false,
): Set<string> {
  return new Set(reviewReminderMarksByText(records, skip).flat());
}

/** The same ids, kept apart by the text that holds them. */
export function reviewReminderMarksByText(
  records: ReadonlyArray<Record<string, unknown>>,
  skip: (record: Record<string, unknown>) => boolean = () => false,
): string[][] {
  const marks: string[][] = [];
  const visit = (value: unknown, depth: number): void => {
    if (typeof value === "string") {
      if (!value.includes(REVIEW_REMINDER_MARK)) return;
      const ids = [...value.matchAll(REVIEW_REMINDER_MARK_PATTERN)].map((match) => match[1]);
      marks.push(ids.filter((id) => id !== undefined));
      return;
    }
    if (depth >= MARK_SCAN_MAX_DEPTH) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
    } else if (isObject(value)) {
      for (const item of Object.values(value)) visit(item, depth + 1);
    }
  };
  for (const record of records) {
    if (skip(record)) continue;
    visit(record, 0);
  }
  return marks;
}

/**
 * Whether a record is the tool's own bookkeeping rather than something the
 * agent was shown: a `system` record, or a `hook_success` attachment (the raw
 * output of a hook, kept beside what the agent is given).
 */
export function isToolBookkeeping(record: ClaudeTranscriptRecord): boolean {
  const type = readString(record.type);
  if (type === "system") return true;
  if (type !== "attachment" || !isObject(record.attachment)) return false;
  return readString(record.attachment.type) === "hook_success";
}

/**
 * A ship act's id (a Claude Code tool_use id, a Codex call id), when a mark can
 * carry it (see {@link MARKABLE_SHIP_ID}).
 */
export function markableShipId(value: unknown): string | undefined {
  const id = readString(value);
  return id !== undefined && MARKABLE_SHIP_ID.test(id) ? id : undefined;
}

/**
 * The advisory text fed back to the model (addressed to the agent, not the
 * user). The lead clause names only the signals that actually fired, so a nudge
 * triggered solely by a decision point does not misreport "edited 0 files".
 *
 * `handover` is for a reminder handed over without holding the turn
 * ({@link StopHookSessionScan.handover}). That one names its mark, and says
 * "before your final reply" and "leave it out of your reply" where the other
 * says "now" and "just stop": the turn it joins has a request to answer.
 */
function renderNudge(
  counts: StopHookCounts,
  fileCountFromObservation: boolean,
  handover: StopHookSessionScan["handover"],
): string {
  const once = handover === undefined ? [] : [renderOnce(handover)];
  const when = handover !== undefined ? "before your final reply" : "now";
  return [
    ...describeUnrecordedWork(counts, fileCountFromObservation, (handover?.ships ?? 0) > 0),
    ...once,
    `If meaningful decisions were made (the chosen approach, rejected alternatives, and why) or there is a clear next step, capture them ${when} so the next session can resume correctly:`,
    CAPTURE_DECISIONS_HOW,
    "  - Next step: pass what you would do next to `basou note` on stdin through a quoted heredoc, with the text on its own lines:",
    ...NOTE_HEREDOC_HOW,
    handover !== undefined
      ? "If nothing is worth capturing, record nothing and leave it out of your reply — do not invent decisions."
      : "If nothing is worth capturing, just stop — do not invent decisions.",
  ].join("\n");
}

/** How a capture reminder asks for decisions. */
export const CAPTURE_DECISIONS_HOW =
  '  - Decisions: run `basou decision capture` and pipe a JSON array (one object per decision; "title" and "kind" required, plus optional rationale/alternatives/rejected_reason/linked_files). "kind" names the vessel: "track" for an unfinished strategic direction that must resurface until closed, "decision" for a settled point-in-time call.';

/** The lines that show how a note is passed so that the shell runs none of it. */
export const NOTE_HEREDOC_HOW: ReadonlyArray<string> = [
  "      basou note <<'EOF'",
  "      <what you would do next>",
  "      EOF",
  "    Quote the delimiter and keep the text off the <<'EOF' line: inside double quotes, in an unquoted heredoc, or on that same line, the shell runs backticks and $(...) in the text as commands. In double quotes or an unquoted heredoc their output is then recorded in place of the text.",
];

/** The lines a capture reminder opens with: what the session did, and that nothing says so. */
export function describeUnrecordedWork(
  counts: StopHookCounts,
  fileCountFromObservation: boolean,
  shipped = false,
): string[] {
  const did: string[] = [];
  if (counts.commandCount > 0) {
    did.push(`ran ${counts.commandCount} ${counts.commandCount === 1 ? "command" : "commands"}`);
  }
  const files = `${counts.fileCount} ${counts.fileCount === 1 ? "file" : "files"}`;
  if (counts.fileCount > 0 && !fileCountFromObservation) did.push(`edited ${files}`);
  if (counts.decisionPointCount > 0) {
    const n = counts.decisionPointCount;
    did.push(`answered ${n} open-ended ${n === 1 ? "question" : "questions"}`);
  }
  if (shipped) did.push("shipped work (a push / PR / merge)");
  // A count git observed is not this session's own claim: it is what changed
  // in the repositories while the session ran, whoever changed it.
  const lead =
    did.length > 0
      ? `This session ${did.join(", ")} but recorded no decisions or next step.`
      : fileCountFromObservation
        ? "This session recorded no decisions or next step."
        : "This session did substantive work but recorded no decisions or next step.";
  const observed = fileCountFromObservation
    ? [
        `Since it started, git shows ${files} changed in the workspace's repositories; changes made by others in that time are counted too.`,
      ]
    : [];
  return [lead, ...observed];
}

/** How often the reminder comes, in the line that carries its mark. */
function renderOnce(handover: NonNullable<StopHookSessionScan["handover"]>): string {
  const reminder = `This reminder (${CAPTURE_REMINDER_MARK})`;
  if (handover.beside === "tool_result") return `${reminder} is given once in a turn.`;
  return handover.ships === undefined
    ? `${reminder} is not repeated until the session changes more files or answers another open-ended question.`
    : `${reminder} is not repeated until the session changes more files, answers another open-ended question or ships again.`;
}

/**
 * The review-gate advisory, addressed to the agent. Fixed text (no counts):
 * the trigger is the ship-act + missing review, not a quantity. Names the
 * `basou review record` verb and gives the model an out so it does not
 * fabricate a review record.
 *
 * The lead line carries the mark naming the ship it covers, which is how a
 * later turn knows this ship was already reminded about. A ship act without an
 * id gets no mark, and so no once-per-ship promise either.
 *
 * Handed over without holding the turn, the last line asks for one line in the
 * reply instead of a review on the spot, and never says "just stop" (see
 * {@link renderNudge}).
 */
function renderReviewNudge(shipIds: ReadonlyArray<string>, handedOver: boolean): string {
  const marks = shipIds.map((id) => `${REVIEW_REMINDER_MARK}:${id}`).join(", ");
  const lead =
    shipIds.length === 0
      ? [
          "This session shipped code (a push / PR / merge) after substantive edits but recorded no review.",
        ]
      : [
          `This session shipped code (a push / PR / merge) after substantive edits but recorded no review (${marks}).`,
          "Once this reminder is in the session's record, it is not repeated for this ship. It comes again only for a later ship made after further file edits (edits made with the edit tools; a change made through the shell is not counted). If a review is still running, record it when it returns; do not wait for this reminder to come back.",
        ];
  return [
    ...lead,
    "An adversarial / second-opinion review before shipping is the discipline here. If a review ran, record it now so it lands on the durable trail:",
    '  - run `basou review record` and pipe a JSON object: { "reviewer": "...", "target": "..." }, with optional "verdict" (one of "pass", "needs-attention", "fail"), "findings" (a list of objects: { "title", with optional "severity" of "high" / "medium" / "low", "location", "summary" }) and "blocked" (a list of objects: { "title", "reason" of "spec-deviation" / "design-reversal", with optional "why" }). An explicit "blocked": [] records that you blocked nothing. `basou review record --help` shows the whole shape.',
    handedOver
      ? "If no review ran, that is the gap this is meant to catch: say so in one line at the end of your reply. If a review genuinely was not warranted, leave it out of your reply — do not fabricate a review record."
      : "If no review ran, that is the gap this is meant to catch — review before relying on this. If a review genuinely was not warranted, just stop — do not fabricate a review record.",
  ].join("\n");
}

// --- defensive readers (mirror transcript-importer's undocumented-format style) ---

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extract the `tool_use` items from an assistant record's `message.content[]`.
 * Returns an empty array for any record that does not match the expected
 * nesting, so callers can iterate unconditionally.
 */
function toolUsesOf(record: ClaudeTranscriptRecord): Array<Record<string, unknown>> {
  const message = isObject(record.message) ? record.message : undefined;
  const content = message !== undefined && Array.isArray(message.content) ? message.content : [];
  const result: Array<Record<string, unknown>> = [];
  for (const item of content) {
    if (isObject(item) && readString(item.type) === "tool_use") result.push(item);
  }
  return result;
}

/**
 * When the session this transcript belongs to started: the timestamp of its
 * first record that carries a parseable one.
 *
 * Used to date what the session is HOLDING. Anything the session read at start
 * — its instruction files, the protocols rendered into them — is the version
 * that existed at this instant, so a managed block whose stamp says it changed
 * after it is newer than the copy in that session's context.
 *
 * Not every record carries a timestamp (a leading `summary` record does not),
 * so this scans forward rather than reading `records[0]` and giving up.
 * `undefined` means the transcript never said, and callers then say nothing
 * rather than guess a start.
 */
export function transcriptStartedAt(records: ClaudeTranscriptRecord[]): string | undefined {
  for (const record of records) {
    const timestamp = readString(record.timestamp);
    if (timestamp !== undefined && !Number.isNaN(Date.parse(timestamp))) return timestamp;
  }
  return undefined;
}
