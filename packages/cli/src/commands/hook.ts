import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  assertBasouRootSafe,
  basouPaths,
  bearsOnCodexReminder,
  buildCodexPromptHookCommand,
  buildCodexToolHookCommand,
  buildSessionStartHookCommand,
  buildStopHookCommand,
  CLAUDE_MESSAGE_REMINDER_LEAD,
  CLAUDE_TOOL_REMINDER_LEAD,
  type ClaudeToolCall,
  type ClaudeTranscriptRecord,
  CODEX_REMINDER_LEAD,
  CODEX_TOOL_REMINDER_LEAD,
  CODEX_TOOL_REMINDER_RULES,
  type CodexStopHookEvaluation,
  type CodexToolCall,
  type CodexTurnContext,
  codexTurnContext,
  DEFAULT_STOP_HOOK_MIN_EDITS,
  defaultPortfolioConfigPath,
  evaluateClaudeReminder,
  evaluateCodexStopHook,
  evaluateCodexToolReminder,
  evaluateStopHook,
  type FirstSeenFile,
  findBasouCodexPromptHook,
  findBasouCodexStopHooks,
  findBasouCodexToolHook,
  findBasouSessionStartHook,
  findBasouStopHookCommands,
  findClaudeReminderHooks,
  findClaudeSessionStartHooks,
  findUnrecognizedSessionStart,
  firstSeenFilesOf,
  hasClaudeToolHook,
  hookNoticeStrings,
  isClaudeSessionStartMalformed,
  isCodexRollout,
  isCodexWorkCall,
  isFirstCodexCallOfTurn,
  isInternalCodexSession,
  isProtocolUpdateDue,
  isReminderToolCall,
  lastCodexToolActivityAt,
  loadPortfolioConfig,
  ORIENTATION_END,
  ORIENTATION_START,
  observedRepoRoots,
  observeSessionChanges,
  PROTOCOL_END,
  PROTOCOL_START,
  parseMarkers,
  parseProtocolStamp,
  protocolSectionsFrom,
  protocolTextMatchesStamp,
  protocolUpdateToken,
  type RecordedKind,
  readManifest,
  readMarkdownFile,
  readSessionObservation,
  recordSessionBaseline,
  removeClaudeReminderHooks,
  removeClaudeSessionStartHook,
  removeCodexPromptHook,
  removeCodexStopHook,
  removeCodexToolHook,
  removeSessionStartHook,
  removeStopHook,
  renderProtocolUpdate,
  resolveViewLanguageFromPaths,
  type SessionStartHookLocation,
  type StopHookEvaluation,
  shipProgramOf,
  transcriptStartedAt,
  upsertClaudeReminderHooks,
  upsertClaudeSessionStartHook,
  upsertCodexPromptHook,
  upsertCodexStopHook,
  upsertCodexToolHook,
  upsertSessionStartHook,
  upsertStopHook,
  type ViewLanguage,
} from "@basou/core";
import { type Command, Option } from "commander";
import {
  type CodexHookTrust,
  codexHookStateKey,
  commandHandlerFields,
  computeCodexHookIdentityHash,
  describeCodexHookTrust,
  judgeCodexHookTrust,
  readCodexHookState,
} from "../lib/codex-hook-trust.js";
import { assertNotSymlink, writeFileDurable } from "../lib/durable-write.js";
import { isVerbose, renderCliError } from "../lib/error-render.js";
import { classifyFolder, type FolderShapeOptions } from "../lib/folder-shape.js";
import { preparePositionHandover } from "../lib/foreign-workspace-warn.js";
import { DEFAULT_TARGET_PATH as PROTOCOL_TARGET_PATH } from "../lib/protocols-config.js";
import { claimsFolder } from "../lib/registered-workspaces.js";
import { resolveBasouRootForCommand } from "../lib/repo-root.js";
import { SESSION_START_NOTICES, sessionStartNotice } from "../lib/session-start-notice.js";
import { type HandoffPlace, takeHandoffs } from "../lib/take-handoffs.js";
import { type OrientContext, renderOrientationForRoot } from "./orient.js";

/** Read at most this many trailing bytes of a transcript (keeps the per-turn hook bounded). */
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;

/**
 * Read at most this many LEADING bytes when dating a session's start. The first
 * records of a transcript are small, and the start is all this read is for.
 */
const MAX_TRANSCRIPT_HEAD_BYTES = 256 * 1024;

/** Chunk size for the streaming token scan that dedupes a protocol delivery. */
const TOKEN_SCAN_CHUNK_BYTES = 1024 * 1024;

export type HookStopOptions = {
  minEdits?: number;
  /**
   * Opt-in enforcement: when true a warranted nudge is emitted as a blocking
   * `decision:"block"` (the agent is held in-turn to act on it) instead of the
   * default non-blocking `additionalContext`. Default (false) keeps the
   * advisory behavior byte-identical.
   */
  block?: boolean;
  /**
   * Show the user one line about what a turn left unrecorded, and tell the
   * agent nothing. The form an install registers: whatever a Stop hook tells the
   * agent makes it write one more message after its answer.
   */
  notice?: boolean;
  /**
   * Opt-in review gate: when true, a session that shipped work after at least
   * `minEdits` file edits without recording a review also warrants a nudge
   * (composed into the same envelope as the capture nudge), once per ship: the
   * edits counted are those made since the ship an earlier reminder covered and
   * before the newest ship. Default (false) ignores the review verdict
   * entirely, keeping the capture-only output byte-identical.
   */
  requireReview?: boolean;
};

/** Raw option shape from commander (values arrive as strings; parsed leniently). */
type RawHookStopOptions = {
  minEdits?: string;
  block?: boolean;
  notice?: boolean;
  requireReview?: boolean;
};

/**
 * Records what a session changed on disk, for one of the two passes. Injected
 * so the hook handlers can be tested without a git repository or the
 * operator's real portfolio.
 */
export type ObserveSessionHook = (
  fields: Record<string, unknown>,
  pass: "baseline" | "changes",
  portfolioConfigPath: string | undefined,
) => Promise<void>;

export type HookStopContext = {
  /**
   * Read the Stop hook's stdin payload to EOF. Defaults to reading
   * `process.stdin`. Injectable for tests so they do not depend on a real
   * stdin stream.
   */
  readStdin?: () => Promise<string>;
  /** Read a transcript file. Defaults to `readFile(path, "utf8")`. Injectable for tests. */
  readTranscript?: (path: string) => Promise<string>;
  /**
   * Sink for the hook's stdout JSON. Defaults to {@link writeHookOutput} on
   * {@link HookStopContext.stdout}, which absorbs a write the reader can no
   * longer take. Injectable for tests.
   */
  write?: (text: string) => void;
  /**
   * The stream the default sink writes to. Defaults to `process.stdout`;
   * ignored when `write` is given. Injectable for tests.
   */
  stdout?: NodeJS.WritableStream;
  /** Path to the file the protocol block is rendered into. Injectable for tests. */
  protocolTargetPath?: string;
  /**
   * Path to the file the protocol block is rendered into for Codex
   * (`~/.codex/AGENTS.md`), read when the transcript is a Codex rollout.
   * Injectable for tests.
   */
  codexProtocolTargetPath?: string;
  /**
   * For a Codex session: `null` when its workspace is not one the operator
   * registered (the hook then says nothing), otherwise how many files the git
   * observation has recorded as changed in the workspace's repositories since
   * it started (whoever changed them). Defaults to
   * {@link codexSessionFromPayload}; tests inject one so a fake payload cannot
   * reach the operator's real portfolio or store.
   */
  codexSession?: CodexStopSession;
  /**
   * The Codex files that say whether Codex runs basou's UserPromptSubmit hook,
   * which the notice shown at the end of a Codex turn speaks of. Default to the
   * operator's own (`~/.codex/hooks.json`, `~/.codex/config.toml`). Injectable
   * for tests.
   */
  codexHooksPath?: string;
  codexConfigPath?: string;
  /**
   * The workspace a Claude Code session's reminder is about, or `null` where
   * there is none to record in. Defaults to {@link claudeWorkspaceFromPayload};
   * injectable for tests, as `codexSession` is.
   */
  claudeWorkspace?: (
    fields: Record<string, unknown>,
    portfolioConfigPath: string | undefined,
  ) => Promise<{ language: ViewLanguage } | null>;
  /** The operator's workspace registry (`~/.basou/portfolio.yaml`). Injectable for tests. */
  portfolioConfigPath?: string;
  /**
   * Observe the session's file changes through git. Defaults to
   * {@link observeSessionFromPayload}; tests inject a spy (or a no-op) so a
   * fake payload cannot reach the operator's real portfolio or store.
   */
  observe?: ObserveSessionHook;
};

/**
 * Wire `basou hook` (hook handlers for AI coding tools) onto `program`.
 *
 * Four handlers. `basou hook session-start` prints the position of the workspace
 * a session was opened in, which the tool adds to that session's context. The
 * other three remind the agent of a substantive session to capture its decisions
 * / next step, without holding a turn: `basou hook post-tool-use` (Claude Code)
 * beside a tool's result, while the agent is still working; `basou hook
 * user-prompt-submit` with the next message, when the turn recorded nothing; and
 * `basou hook stop --notice`, which shows the user one line and tells the agent
 * nothing. `basou hook stop` without `--notice` is the older form that speaks to
 * the agent when its turn ends, and `--block` holds the turn. All are fail-open:
 * any error (bad stdin, unreadable transcript, a cwd that is not a basou
 * workspace) results in no output and a clean exit, so a hook never breaks a
 * session.
 *
 * `install` / `uninstall` / `status` take an optional target: `claude` (default
 * -- all four in `~/.claude/settings.json`) or `codex` (the SessionStart hook in
 * `~/.codex/hooks.json`, and with `--stop` the Stop hook and the
 * UserPromptSubmit hook).
 */
import { BASOU_VERSION_LINE } from "../program.js";

const execFileAsync = promisify(execFile);

export function registerHookCommand(program: Command): void {
  const hook = program
    .command("hook")
    .description(
      "Hook handlers for AI coding tools (Claude Code, Codex): read a hook payload on stdin, emit the tool's hook output on stdout",
    );

  hook
    .command("session-start")
    .description(
      "SessionStart hook (Codex; Claude Code too): print the current position of the workspace the " +
        "session was opened in (read from the payload's cwd) so the tool adds it to that session's " +
        "context. Lines that name another registered workspace are withheld, with a note saying how " +
        "many. Outside a registered workspace it hands over no position: it prints one fixed notice " +
        "where basou is near, and nothing elsewhere. Never fails the session.",
    )
    .addHelpText("after", HOOK_SESSION_START_HELP)
    .action(async () => {
      await runHookSessionStart();
    });

  hook
    .command("stop")
    .description(
      "Stop-hook: when a substantive session recorded no decisions or next " +
        "step, emit a nudge to capture them. Also hands a running " +
        "session the standing protocols when they changed after it started, since " +
        "the copy it read at start is stale. With --notice, the form 'basou hook " +
        "install' registers, it tells the agent nothing and shows the user one line " +
        "instead; 'basou hook post-tool-use' and 'basou hook user-prompt-submit' do " +
        "the rest. Without it the agent writes one more message after its answer. " +
        "Reads the Stop hook JSON payload on stdin; holds the agent in its turn " +
        "with --block, and never fails the session.",
    )
    .option(
      "--min-edits <n>",
      `Minimum file edits before nudging on edits alone (default ${DEFAULT_STOP_HOOK_MIN_EDITS})`,
    )
    .option(
      "--block",
      "Opt-in enforcement: hold the agent in-turn (decision:block) instead of handing it a message it may ignore",
    )
    .addOption(
      new Option(
        "--notice",
        "Show the user one line when a turn that added something ends with something not recorded, and tell the agent nothing (not with --block)",
      ).conflicts("block"),
    )
    .option(
      "--require-review",
      "Opt-in review gate: also remind, once per ship, when a session shipped work (push / PR / merge) after enough file edits (--min-edits) without recording a review",
    )
    .addHelpText("after", HOOK_STOP_HELP)
    .action(async (options: RawHookStopOptions) => {
      // Parse leniently at the boundary rather than with a throwing commander
      // parser: a bad value in a hook config (e.g. `--min-edits nope`) must
      // not exit non-zero and disrupt every Stop event — it falls back to the
      // default instead.
      const minEdits = parseMinEdits(options.minEdits);
      await runHookStop({
        ...(minEdits !== undefined ? { minEdits } : {}),
        ...(options.block === true ? { block: true } : {}),
        ...(options.notice === true ? { notice: true } : {}),
        ...(options.requireReview === true ? { requireReview: true } : {}),
      });
    });

  hook
    .command("post-tool-use")
    .description(
      "PostToolUse hook (Claude Code; Codex with --codex): remind the agent, beside the result of a " +
        "tool it called, to record decisions and the next step before its final reply (once in a " +
        "turn), and a review not recorded (--require-review, once per ship). It looks at file edits, " +
        "answers to the tool's questions, and commands that push, open a pull request or merge. With " +
        "--codex it also records what Codex's sandbox kept a command from recording. Never fails the " +
        "session.",
    )
    .option(
      "--min-edits <n>",
      `Minimum file edits before reminding on edits alone (default ${DEFAULT_STOP_HOOK_MIN_EDITS})`,
    )
    .option("--require-review", "Opt-in review gate, as for 'basou hook stop'")
    // Part of the command 'basou hook install' writes, and no surface of its own:
    // of a Bash command that runs both git and gh, only the hook of the program
    // that ships first speaks.
    .addOption(new Option("--ship-by <program>", "Set by 'basou hook install'").hideHelp())
    .option("--codex", "The form 'basou hook install codex --stop --while-working' registers")
    .addHelpText("after", HOOK_TOOL_HELP)
    .action(async (options: RawHookStopOptions & { shipBy?: string; codex?: boolean }) => {
      const minEdits = parseMinEdits(options.minEdits);
      await runHookPostToolUse({
        ...(options.codex === true ? { codex: true } : {}),
        ...(minEdits !== undefined ? { minEdits } : {}),
        ...(options.requireReview === true ? { requireReview: true } : {}),
        ...(options.shipBy !== undefined ? { shipBy: options.shipBy } : {}),
      });
    });

  hook
    .command("user-prompt-submit")
    .description(
      "UserPromptSubmit hook (Claude Code, Codex): hand the session, with the next message, what the " +
        "last turns left owed: a reminder to record decisions and the next step, a review not " +
        "recorded (--require-review), and standing protocols that changed after the session started. " +
        "Never fails the session.",
    )
    .option(
      "--min-edits <n>",
      `Minimum file edits before reminding on edits alone (default ${DEFAULT_STOP_HOOK_MIN_EDITS})`,
    )
    .option("--require-review", "Opt-in review gate, as for 'basou hook stop'")
    .addHelpText("after", HOOK_PROMPT_HELP)
    .action(async (options: RawHookStopOptions) => {
      const minEdits = parseMinEdits(options.minEdits);
      await runHookUserPromptSubmit({
        ...(minEdits !== undefined ? { minEdits } : {}),
        ...(options.requireReview === true ? { requireReview: true } : {}),
      });
    });

  hook
    .command("install [target]")
    .description(
      "Register the basou hooks (reproducible, idempotent). Target `claude` (default), in " +
        "~/.claude/settings.json: the PostToolUse hook, which reminds the agent to record while it " +
        "works; the UserPromptSubmit hook, which reminds it with your next message when it recorded " +
        "nothing; the Stop hook, which shows you one line when a turn ends that way; and the " +
        "SessionStart hook. None holds a turn. --require-review opts into the review gate; --block " +
        "registers a Stop hook that holds the turn, in place of the first two and the line. " +
        "The SessionStart hook hands each session the workspace's position and records the git " +
        "baseline the Stop hook measures the session's file changes against; --no-session-start " +
        "leaves it out. Target `codex`: the SessionStart hook " +
        "in ~/.codex/hooks.json, which hands each Codex session the position of the workspace it " +
        "was opened in; --stop also registers the Stop hook and the UserPromptSubmit hook there, " +
        "which show you a line when a turn ends with something not recorded and hand the agent the " +
        "reminder with your next message; --while-working with it registers the PostToolUse hook too, " +
        "which reminds the agent while it works and records what Codex's sandbox kept a command from " +
        "recording; none holds the turn. Codex asks you to review and trust a new or " +
        "changed hook once before it runs.",
    )
    .option(
      "--block",
      "claude: register a Stop hook that holds the turn (opt-in enforcement) instead of the hooks that do not (no effect for codex, whose hooks never hold a turn)",
    )
    .option(
      "--require-review",
      "claude, and codex with --stop: register with the opt-in review gate enabled",
    )
    .option(
      "--min-edits <n>",
      "claude, and codex with --stop: pass a custom file-edit threshold to the registered hook",
    )
    .option(
      "--stop",
      "codex: also register the Stop hook and the UserPromptSubmit hook, which remind a session in a registered workspace to record its decisions and next step",
    )
    .option(
      "--while-working",
      "codex, with --stop: also register the PostToolUse hook, which reminds the agent while it works, in a session that another one drives too, and records what Codex's sandbox kept 'basou note', 'decision capture' or 'review record' from recording",
    )
    .option(
      "--no-session-start",
      "claude: register the other hooks only, and leave any SessionStart hook as it is",
    )
    .option("--settings <path>", "claude: override the settings.json path (intended for tests)")
    .option("--hooks <path>", "codex: override the hooks.json path (intended for tests)")
    .option(
      "--codex-config <path>",
      "codex: override the Codex config.toml path (intended for tests)",
    )
    .option(
      "--codex-face <path>",
      "codex: override the user-global AGENTS.md checked for a leftover block (intended for tests)",
    )
    .option("--dry-run", "Print what would change without writing")
    .option("-v, --verbose", "Show error causes")
    .action(async (target: string | undefined, opts: RawHookInstallOptions) => {
      await dispatchHookTarget(target, opts, {
        claude: () => runHookInstall(opts),
        codex: async () => {
          // The Codex registration IS a SessionStart hook; a flag that says to
          // leave SessionStart out cannot be honoured there, and ignoring it
          // would install exactly what the operator asked not to.
          if (opts.sessionStart === false) {
            renderCliError(
              new Error(
                "--no-session-start applies to target claude only; the Codex hook is itself a SessionStart hook.",
              ),
              { verbose: isVerbose(opts) },
            );
            process.exitCode = 1;
            return;
          }
          await runCodexHookInstall(opts);
        },
      });
    });

  hook
    .command("uninstall [target]")
    .description(
      "Remove the basou hooks, leaving other hooks intact. Target `claude` (default): the Stop hook, " +
        "the PostToolUse hook, the UserPromptSubmit hook and the SessionStart hook in " +
        "~/.claude/settings.json. Target `codex`: the SessionStart " +
        "hook, the Stop hook, the UserPromptSubmit hook and the PostToolUse hook in " +
        "~/.codex/hooks.json.",
    )
    .option("--settings <path>", "claude: override the settings.json path (intended for tests)")
    .option("--hooks <path>", "codex: override the hooks.json path (intended for tests)")
    .option("--dry-run", "Print what would change without writing")
    .option("-v, --verbose", "Show error causes")
    .action(async (target: string | undefined, opts: RawHookInstallOptions) => {
      await dispatchHookTarget(target, opts, {
        claude: () => runHookUninstall(opts),
        codex: () => runCodexHookUninstall(opts),
      });
    });

  hook
    .command("status [target]")
    .description(
      "Report whether the basou hooks are registered. Target `claude` (default): the Stop hook and its " +
        "mode, the PostToolUse hook, the UserPromptSubmit hook and the SessionStart hook. Target `codex`: the SessionStart hook, the Stop hook, " +
        "the UserPromptSubmit hook and the PostToolUse hook, and whether Codex has trusted each yet.",
    )
    .option("--settings <path>", "claude: override the settings.json path (intended for tests)")
    .option("--hooks <path>", "codex: override the hooks.json path (intended for tests)")
    .option(
      "--codex-config <path>",
      "codex: override the Codex config.toml path (intended for tests)",
    )
    .option("-v, --verbose", "Show error causes")
    .action(async (target: string | undefined, opts: RawHookInstallOptions) => {
      await dispatchHookTarget(target, opts, {
        claude: () => runHookStatus(opts),
        codex: () => runCodexHookStatus(opts),
      });
    });
}

/** The tools a basou hook can be registered with. `claude` is the default when the target is omitted. */
export type HookTarget = "claude" | "codex";

/**
 * Route `install` / `uninstall` / `status` to the target's implementation. An
 * unknown target is a usage error (exit 1); the message names the valid ones.
 */
async function dispatchHookTarget(
  target: string | undefined,
  options: { verbose?: boolean },
  handlers: Record<HookTarget, () => Promise<void>>,
): Promise<void> {
  const resolved = target ?? "claude";
  if (resolved !== "claude" && resolved !== "codex") {
    renderCliError(
      new Error(`Unknown hook target '${target}'. Targets: claude (default), codex.`),
      { verbose: isVerbose(options) },
    );
    process.exitCode = 1;
    return;
  }
  await handlers[resolved]();
}

const HOOK_SESSION_START_HELP = `
Register this hook reproducibly with 'basou hook install codex' (it writes the
correct node-path command into ~/.codex/hooks.json). 'basou hook uninstall codex'
removes it; 'basou hook status codex' reports whether it is registered and
whether Codex has trusted it.

Codex runs the hook when a session starts and passes the session's cwd on stdin.
basou resolves the workspace from that cwd (a member repo resolves to its
planning master, a workspace view to its master, and a folder outside git that
a registered workspace declares as a source root to that workspace, when only
that workspace declares it and it directly holds that workspace or a member
repository it declares; 'basou view --portfolio --check' notes each declared
folder that does not resolve, and why) and prints the workspace's
current position — the same text as 'basou orient' — which Codex adds to that
session's context as developer text. The position is computed at that moment
from that cwd and stored nowhere: a Codex opened in another workspace gets that
workspace's position, and one opened outside any registered workspace (or before
the desktop app has bound a folder, when cwd is '/') gets none. That is how one
user-global hook serves every workspace without any workspace's position ever
being written where another workspace's session would read it.

Only a workspace registered in ~/.basou/portfolio.yaml has its position printed.
The hook prints one fixed '[basou]' notice instead, with nothing recorded in it,
in a workspace that is not registered, in a linked worktree that holds a .basou,
in a source root of a registered workspace that holds a .basou of its own, in a
folder outside git that directly holds a workspace's repository or that basou
does not settle on one workspace for, and while that file is there but cannot be
read. Where the operator has something to decide, the notice asks the session to
tell them. Elsewhere it prints nothing, which does not mean that nothing is
recorded: it is also silent where it cannot tell which workspace a repository
belongs to, and when a position cannot be rendered or filtered.

Lines of the position that name ANOTHER registered workspace (a recorded path
under it, a captured decision that mentions it) are withheld: each run of them
is replaced by a line saying how many, and a note under the first lines says
how many in all and that the session should tell the operator rather than go
and read them. Nothing names the workspace or the text that matched. 'basou
orient' prints the same withheld form; the file .basou/orientation.md keeps
every line, and 'basou orient' says on stderr which lines they are, judging
them as the hook does ('basou refresh' warns too, for the position it
writes). The check matches names: a line that describes another workspace
without naming it is not withheld, and commands that print records as stored
('basou task list', for instance) are not filtered.

Claude Code's SessionStart hook sends the same kind of payload (a JSON object
with 'cwd') and adds stdout to context the same way. 'basou hook install'
registers this command there too, in ~/.claude/settings.json, and replaces a
hand-registered 'basou orient' SessionStart hook with it. In Claude Code it also
records where each declared repository stood when the session started, which is
what the Stop hook measures the session's file changes against.

Codex trusts hooks by hash. A newly installed or changed hook is skipped until
you review it: the interactive CLI asks at startup ("Hooks need review"), the
desktop app lists it under Settings -> Hooks. Non-interactive 'codex exec' skips
an untrusted hook silently.
`;

const HOOK_STOP_HELP = `
Register this Stop hook reproducibly with 'basou hook install' (it writes the
correct node-path command into ~/.claude/settings.json). 'basou hook uninstall'
removes it; 'basou hook status' reports whether it is registered.

'basou hook install' registers it with --notice: when a turn that edited a
file, had a free-form answer or shipped ends with something owed and not
recorded, it shows you one line saying so, in the language of the workspace's
generated views, and the agent hears nothing and writes nothing more. A turn
that only ran 'git merge' brings it for a review alone. The agent is reminded by
the two hooks registered with it: 'basou hook post-tool-use' while it works, and
'basou hook user-prompt-submit' with your next message.

The rest of this text is about the forms that speak to the agent: with no flag,
and with --block. A hook registered by an earlier basou stays in its form until
'basou hook install' is run again.

On every turn end basou inspects the session transcript. If the session did
content-substantive work but ran no capture verb ('basou decision capture' /
'decision record' / 'note'), it reminds the agent to record the why / next step.
Substantive = EITHER >= ${DEFAULT_STOP_HOOK_MIN_EDITS} file edits (default) OR a free-form AskUserQuestion
answer (an uncaptured conversational decision). Read-only Bash (ls / grep /
git status) does NOT count, nor does a call that failed.

With --require-review (opt-in, 'basou hook install --require-review') it also
reminds when the session SHIPPED work (git push / git merge /
gh pr create|merge) after at least as many file edits as the threshold above
(--min-edits), without recording a review ('basou review record'). It reminds
once per ship: the reminder names the ship it covers, and a later turn that
shipped nothing gets no reminder. The edits counted are those made after the
ship the last reminder covered and before the newest ship; an edit made after
a ship counts toward the next one. Only edits made with the file-edit tools
count: a change made through the shell (a heredoc, sed, a script) does not,
and neither does an AskUserQuestion answer, which is not code to review. A
review recorded in the part of the session the hook reads silences the
reminder for every ship, before or after it. The once-per-ship memory is read
back from the transcript, where Claude Code records a blocking hook's reason;
where a reminder is not recorded there, it is given again on later turns. This
gate is off by default; when on, its reminder is composed into the same
envelope as the capture reminder.

It also hands a RUNNING session the standing protocols when they changed after
that session started. The protocol block in ~/.claude/CLAUDE.md is read at
session start, so an update made mid-session never reaches the session it was
meant to correct. The complete current set
is delivered, not a diff, so what it supersedes -- including a protocol that is
no longer there -- is unambiguous. It reads the rendered block and nothing else,
so an edit not yet published by 'basou protocol sync' cannot reach a session,
and it delivers once per block state: a second update in the same session still
lands, the same one twice does not. This part is always on, needs no flag, and
says nothing at all unless the block actually changed. With --notice the
UserPromptSubmit hook delivers it instead.

With no flag every message here is advisory: Claude may act on it or ignore it.
Claude Code goes on with the turn either way, so the agent writes one more
message after its answer. With --block (opt-in enforcement, 'basou hook install --block') it
instead returns decision:block, holding the agent in-turn; the 'stop_hook_active'
flag and Claude Code's own loop prevention bound it to a single turn. Note that
this covers the protocol delivery too, which carries no action to take -- with
--block the turn is held so the new text lands before more work is done on the
old. Either way the hook fails open: a bad payload or unreadable transcript
exits cleanly with no output, and so does a reader that stops reading before
the hook writes.

For Codex, 'basou hook install codex --stop' registers this hook with --notice
too (a file that only git shows, seen changed before, is not one the turn
changed); 'basou hook user-prompt-submit', registered with it, hands the agent
the reminder with your next message. With --block, the form basou 1.8 and 1.9
registered for Codex, it holds the turn instead: the agent writes one more
message, and the Codex desktop app shows that one in place of the answer you
asked for. Run 'basou hook install codex --stop' again to leave that form.

When the transcript is a Codex rollout, the same rules are applied to what the
rollout records: the commands Codex ran, the files a completed patch changed
(one edit per file), and free-form answers to Codex's questions. One differs: a
command that failed counts there as one that did not. For the
capture reminder Codex also counts the files the git observation recorded as
changed since the session started, since a file Codex writes through the shell
leaves only a command in the rollout. That count is of the workspace's
repositories, not of the session: a change someone else made in that time is
counted too, and when it is the count used the reminder says so rather than
saying the session edited the files. The review reminder counts patch edits
only, as it counts edit-tool edits only for Claude Code; a ship a script makes
is taken to follow every edit the same script made. A Codex session is reminded
only in a workspace registered in ~/.basou/portfolio.yaml. A payload whose
transcript_path is null (a session the desktop app runs for itself, which the
user never sees) is neither reminded nor observed.
`;

const HOOK_TOOL_HELP = `
Register this hook with 'basou hook install', which writes it into
~/.claude/settings.json beside the Stop hook and the UserPromptSubmit hook.
'basou hook uninstall' removes it; 'basou hook status' reports whether it is
registered.

A reminder that comes when the turn has ended makes the agent write one more
message after its answer. This one comes while the agent is still working, in
the result of a tool it called, and asks it to record before its final reply.
Only the agent sees it.

Claude Code runs it after a file edit (Edit, Write, NotebookEdit), an answer to
AskUserQuestion, and a Bash command that runs git or gh. It asks for a record
when the session has recorded nothing and has made at least ${DEFAULT_STOP_HOOK_MIN_EDITS} file edits
(--min-edits), had a free-form answer, or sent new work out (git push /
gh pr create|merge; not a push that only deletes a branch or only takes tags
along). That last is enough alone, since a file written through the shell is not
seen. It asks once in a turn, and in a later turn only after as much again was
done: that many files edited (each counted once), another free-form answer, or
another push or pull request. With --require-review it also asks for a review
not recorded, once per ship ('basou hook stop --help' says which ships). A call
that failed counts for nothing.

What was handed over is read back from the session's transcript, so nothing is
stored elsewhere. It speaks only where 'basou note' would record: in a
workspace, or in a directory that leads to one. Inside a subagent it says
nothing.

For Codex, 'basou hook install codex --stop --while-working' registers it with
--codex in ~/.codex/hooks.json. Codex runs it after a shell command, a patch and
an answer to its questions, in every session, also one that another thread or
agent drives, which 'basou hook user-prompt-submit' does not reach. It asks by
the rules 'basou hook stop --help' gives for Codex, with these differences. It
goes by the commands that ran, so one that failed counts for nothing. It speaks
once in a turn, after a patch, an answer or a command that runs git or gh;
files written through the shell are counted at the next git command. After the
first call of a turn it also asks for what earlier turns left, and hands over
protocols that changed, where no message of yours brought that. When the agent
recorded nothing, your next message asks once more.

With --codex it also writes records. Codex's sandbox may not let a command write
to the workspace's .basou. Where this hook is registered, 'basou note', 'basou
decision capture', 'basou review record', 'basou task new' and 'basou task
status' then fail, and print what they were to record on a line that opens with
'[basou:handoff]'. The hook runs outside the sandbox: it checks the line, records
it as the command would have, and tells the agent. It writes only what that very
call printed, only if the call ran the command that makes such a record and no
program that could have printed one in its place, once, and only to the workspace
of the folder the session is in, when that one is registered in
~/.basou/portfolio.yaml and declares the folder. When it cannot, it tells the
agent and shows you one line. With --session, which adds to a session already in
the store, the commands print nothing for the hook. Without this hook they fail as
they always did.

It gives no reminder in a subagent, in a session Codex runs for itself, for a
tool that Codex says ran on another machine, or under an approval policy other than 'never'
and 'on-request', where the commands it asks for could stop and wait for you.
`;

const HOOK_PROMPT_HELP = `
Register this hook with 'basou hook install' (Claude Code, in
~/.claude/settings.json) or 'basou hook install codex --stop' (Codex, in
~/.codex/hooks.json), which write it beside the Stop hook. 'basou hook uninstall
[codex]' removes it; 'basou hook status [codex]' reports whether it is
registered, and for Codex whether it is trusted.

The tool runs it when you send a message. basou reads the session's record up to
that point, applies the rules of 'basou hook stop', and adds what the session
owes to the agent's context, opening with a line that says it is basou's, that
your message comes first, and that the final reply must hold the whole answer
to it. Nothing owed, nothing added.

Each part is handed over once. The capture reminder comes again only after the
session answers another open-ended question, or after at least as many files as
--min-edits says (one, for 0) changed since (a file counts once, however often
it was edited). The review reminder comes once per ship, a protocol update once
per state of the block that 'basou protocol sync' renders. What was handed over
is read back from the session's record.

A session you leave without another message is not reminded: the line the Stop
hook shows is all that says so. When the agent was reminded and recorded
nothing, that line still comes after each turn that adds something ('basou hook
stop --help' says which turns do).

In Claude Code the agent was usually reminded already, while it worked ('basou
hook post-tool-use'); this hook asks once more when it still recorded nothing.
In Claude Code, and not in Codex, a push or a pull request is enough by itself
and a call that failed counts for nothing. The reminders come there only where
'basou note' would record; a protocol update goes to every session.
Claude Code passes on 10,000 characters from a hook: when the parts together are
longer, the protocol update goes first and the rest waits for the message after.
It also runs this hook for a message that is not yours, such as a scheduled one
or another session's.

In Codex a change someone else made counts too when git shows it and the session
has run a tool since. Codex runs this hook for a message sent to the session as
the user's, not for one that another thread or agent sends it, so a session
driven that way is reminded when you next write to it yourself, or while it works
where 'basou hook install codex --stop --while-working' registered the hook for
that.
`;

/**
 * Programmatic entry for `basou hook stop`. Owns process state. Fail-open by
 * design: a Stop hook that throws or exits non-zero would disrupt every turn,
 * so ALL errors are swallowed and the process exits cleanly with no output.
 * The try/catch covers what throws; a write the reader can no longer take is
 * reported after it returns, as a stream event, which {@link writeHookOutput}
 * absorbs.
 */
export async function runHookStop(
  options: HookStopOptions,
  ctx: HookStopContext = {},
): Promise<void> {
  try {
    await doRunHookStop(options, ctx);
  } catch {
    // Intentionally silent: never let a hook failure break the user's session.
  }
}

export async function doRunHookStop(options: HookStopOptions, ctx: HookStopContext): Promise<void> {
  const readTranscript = ctx.readTranscript ?? readTranscriptBounded;
  const write = ctx.write ?? ((text) => writeHookOutput(text, ctx.stdout));

  const fields = await readHookPayload(ctx.readStdin ?? defaultReadStdin);
  if (fields === null) return;

  // Codex's desktop app runs sessions of its own that the user never sees (it
  // drafts suggestions for a project, it predicts the next message) and runs the
  // user's hooks in them too, with `transcript_path` null. Such a session is
  // never imported and nothing clears what it leaves, and one may write with
  // the app's connectors where nobody is watching: it is neither reminded nor
  // observed. Checked BEFORE the observation below for that reason. Only an
  // explicit null: Codex always sends the field, and Claude Code always sends
  // a path.
  if (fields.transcript_path === null) return;

  // Observe BEFORE every gate below, including the continuation-turn guard: the
  // gates decide whether the agent hears something, which has nothing to do
  // with whether the session changed files. A session whose last turn is a
  // continuation (the turn that answers a blocking nudge — often the one that
  // captures the decisions) would otherwise have its final edits unobserved.
  const observe = ctx.observe ?? observeSessionFromPayload;
  await observe(fields, "changes", ctx.portfolioConfigPath).catch(() => undefined);

  // A continuation turn (already responding to a prior nudge) can never nudge
  // again, so bail before any transcript I/O — both honoring the loop guard and
  // keeping the continuation turn cheap.
  if (fields.stop_hook_active === true) return;

  const transcriptPath = typeof fields.transcript_path === "string" ? fields.transcript_path : "";
  if (transcriptPath.length === 0) return;

  let transcript: string;
  try {
    transcript = await readTranscript(transcriptPath);
  } catch {
    return; // transcript not readable => stay silent
  }

  const records = parseTranscript(transcript);
  const codex = isCodexRollout(records);
  if (options.notice === true) {
    // A line for the user, and nothing that makes the agent go on: the turn's
    // last message is the answer the user reads (see CODEX_REMINDER_LEAD).
    const notice = codex
      ? await codexStopNotice(fields, records, options, ctx)
      : await claudeStopNotice(fields, records, options, ctx);
    if (notice !== null) write(`${JSON.stringify({ systemMessage: notice })}\n`);
    return;
  }

  let evaluation: StopHookEvaluation;
  let protocolTarget: string;
  let lead: string | null = null;
  if (codex) {
    const session = await evaluateCodexSession(fields, records, options, ctx, "stop_hook");
    if (session === null) return;
    evaluation = session.evaluation;
    // The protocols a Codex session read at its start are the ones rendered
    // into Codex's own file, so that is the block whose changes it is handed.
    protocolTarget = ctx.codexProtocolTargetPath ?? DEFAULT_CODEX_FACE_PATH;
    lead = CODEX_STOP_LEAD;
  } else {
    evaluation = evaluateStopHook({
      records,
      // stop_hook_active was already handled by the early return above.
      stopHookActive: false,
      ...(options.minEdits !== undefined ? { minEdits: options.minEdits } : {}),
    });
    protocolTarget = ctx.protocolTargetPath ?? PROTOCOL_TARGET_PATH;
  }

  // Compose the independent gates into one Stop response (a Stop hook emits at
  // most one). The capture nudge always participates; the review nudge only
  // when opted in via --require-review (otherwise the review verdict is ignored,
  // so the capture-only output stays byte-identical); the protocol delivery only
  // when the block actually moved. When several fire, their texts join into a
  // single envelope.
  //
  // The protocol delivery LEADS that envelope, because it carries the rules the
  // other parts are written against — the capture nudge is a restatement of the
  // standing capture protocol — so the agent has the governing text in hand
  // before the reminders that follow from it.
  const protocolUpdate = await evaluateProtocolUpdateGate({
    transcriptPath,
    target: protocolTarget,
  });

  const parts = owedParts(protocolUpdate, evaluation, options);
  if (parts.length === 0) return;
  const reason = (lead === null ? parts : [lead, ...parts]).join("\n\n");

  // Default (advisory): a reminder the agent may act on or ignore; Claude Code
  // goes on with one more message either way. Opt-in (--block): hold the agent
  // in-turn so it acts on the reminder now. Both carry the SAME text; only the
  // envelope differs. The
  // `decision:"block"` form (exit 0 + stdout JSON, not exit 2) is what lets a
  // `... hook stop --block 2>/dev/null || true` registration keep blocking —
  // `|| true` would swallow an exit-2 block but leaves the JSON form intact.
  // The already-handled `stop_hook_active` early return bounds a block to a
  // single turn (and Claude Code's own loop prevention bounds it regardless).
  const payloadJson =
    options.block === true
      ? JSON.stringify({ decision: "block", reason })
      : JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "Stop",
            additionalContext: reason,
          },
        });
  write(`${payloadJson}\n`);
}

/**
 * What a Codex session's reminder opens with when it holds the turn. The
 * desktop app shows a Stop hook's reason as a message in the user's place, so
 * whoever reads it -- the operator as much as the agent -- learns where it came
 * from and what ends it.
 */
export const CODEX_STOP_LEAD =
  "[basou] This message is from basou's Stop hook ('basou hook install codex --stop'), not from the user. It holds the turn once: act on what it asks, or stop if there is nothing to record, and the turn ends.";

/** Read a hook's stdin payload; `null` when it is empty or not a JSON object. */
async function readHookPayload(
  readStdin: () => Promise<string>,
): Promise<Record<string, unknown> | null> {
  const raw = await readStdin();
  if (raw.trim().length === 0) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null; // malformed payload => stay silent
  }
  if (typeof payload !== "object" || payload === null) return null;
  return payload as Record<string, unknown>;
}

/** The texts a session is owed, in the order they are handed over. */
function owedParts(
  protocolUpdate: string | null,
  evaluation: StopHookEvaluation,
  options: { requireReview?: boolean },
): string[] {
  const parts: string[] = [];
  if (protocolUpdate !== null) parts.push(protocolUpdate);
  if (evaluation.kind === "nudge") parts.push(evaluation.additionalContext);
  if (options.requireReview === true && evaluation.review.fires) {
    parts.push(evaluation.review.additionalContext);
  }
  return parts;
}

/**
 * What a Codex session owes, with the language of its workspace, or `null` in a
 * workspace the operator has not registered: Codex runs the hooks for every
 * directory, and basou speaks only where the SessionStart hook does.
 *
 * `reader` is what the verdict is for: the Stop hook's own text (`stop_hook`),
 * the notice a turn ends with, or the reminder that goes with the user's next
 * message. The last two judge the same thing at two moments, so both read what
 * was already handed over. Only the last may come before the Stop hook has
 * observed what the session did (a turn cut off, a message sent into a running
 * turn), so it has the observation brought up to the session's last tool call.
 */
async function evaluateCodexSession(
  fields: Record<string, unknown>,
  records: ClaudeTranscriptRecord[],
  options: HookPromptOptions,
  ctx: HookStopContext,
  reader: "stop_hook" | "notice" | "next_message",
): Promise<{ evaluation: CodexStopHookEvaluation; language: ViewLanguage } | null> {
  const session = await (ctx.codexSession ?? codexSessionFromPayload)(
    fields,
    ctx.portfolioConfigPath,
    reader === "next_message"
      ? lastCodexToolActivityAt(records, new Date().toISOString())
      : undefined,
  );
  if (session === null) return null;
  const evaluation = evaluateCodexStopHook({
    records,
    stopHookActive: false,
    observedFileCount: session.observedFileCount,
    ...(session.observedFiles !== undefined ? { observedFiles: session.observedFiles } : {}),
    ...(options.minEdits !== undefined ? { minEdits: options.minEdits } : {}),
    ...(reader !== "stop_hook" ? { forNextMessage: true } : {}),
  });
  return { evaluation, language: session.language ?? "en" };
}

/**
 * The notice a Codex turn ends with, for the user's eyes and in the language of
 * the workspace, or `null`. The agent is told nothing here: it is reminded with
 * the user's next message ({@link doRunHookUserPromptSubmit}), and the notice is
 * for what that leaves out: a session that gets no next message, and one whose
 * agent was reminded and recorded nothing. A turn that added nothing a record
 * could be about shows none. A protocol update is not mentioned: it is for the
 * agent, and nothing is lost when the session ends without it.
 */
async function codexStopNotice(
  fields: Record<string, unknown>,
  records: ClaudeTranscriptRecord[],
  options: HookPromptOptions,
  ctx: HookStopContext,
): Promise<string | null> {
  const session = await evaluateCodexSession(fields, records, options, ctx, "notice");
  if (session === null || !session.evaluation.addedThisTurn) return null;
  const { evaluation } = session;
  const { askedInTurn, unrecorded } = hookNoticeStrings(session.language);
  const owed = {
    decisions: evaluation.kind === "nudge",
    review: options.requireReview === true && evaluation.review.fires,
  };
  if (owed.decisions || owed.review) {
    const runs = await codexPromptHookRuns(ctx.codexHooksPath, ctx.codexConfigPath);
    if (runs && evaluation.askedThisTurn && !owed.review) return askedInTurn;
    return unrecorded(owed, runs ? "next_message" : "not_running");
  }
  return evaluation.kind === "silent" && evaluation.reason === "already_reminded"
    ? unrecorded({ decisions: true, review: false }, "given")
    : null;
}

/**
 * The same for a Claude Code turn. The agent was reminded while the turn ran and
 * is again with the next message, so the line is for a session that ends here.
 * Claude Code asks for no trust, and basou registers this hook together with the
 * one that hands the reminder over, so the line does not look for that one.
 */
async function claudeStopNotice(
  fields: Record<string, unknown>,
  records: ClaudeTranscriptRecord[],
  options: HookPromptOptions,
  ctx: HookStopContext,
): Promise<string | null> {
  const evaluation = evaluateClaudeReminder({
    records,
    ...(options.minEdits !== undefined ? { minEdits: options.minEdits } : {}),
  });
  // A turn that only merged added nothing to record, and may still owe a review.
  const { addedThisTurn, shippedThisTurn } = evaluation;
  const owed = {
    decisions: addedThisTurn && evaluation.kind === "nudge",
    review:
      options.requireReview === true &&
      (addedThisTurn || shippedThisTurn) &&
      evaluation.review.fires,
  };
  const given =
    addedThisTurn && evaluation.kind === "silent" && evaluation.reason === "already_reminded";
  if (!owed.decisions && !owed.review && !given) return null;
  const workspace = await claudeWorkspaceOf(fields, ctx);
  if (workspace === null) return null;
  const { unrecorded } = hookNoticeStrings(workspace.language);
  return owed.decisions || owed.review
    ? unrecorded(owed, "next_message", "Claude")
    : unrecorded({ decisions: true, review: false }, "given", "Claude");
}

/**
 * Whether Codex runs basou's UserPromptSubmit hook, as far as its files say.
 * Both hooks are registered together but trusted one by one, and a notice that
 * promises a reminder nothing delivers would be wrong on every turn. What
 * cannot be read counts as running: the Stop hook that asks was registered
 * beside it.
 */
async function codexPromptHookRuns(
  hooksPath: string | undefined,
  configPath: string | undefined,
): Promise<boolean> {
  try {
    const state = await readCodexPromptHookState(hooksPath, configPath);
    return (
      state.registered && (state.trust.status === "trusted" || state.trust.status === "unknown")
    );
  } catch {
    return true;
  }
}

/** Options of `basou hook user-prompt-submit`; they mean what they do for {@link HookStopOptions}. */
export type HookPromptOptions = { minEdits?: number; requireReview?: boolean };

/** Programmatic entry for `basou hook user-prompt-submit`. Fail-open, like {@link runHookStop}. */
export async function runHookUserPromptSubmit(
  options: HookPromptOptions,
  ctx: HookStopContext = {},
): Promise<void> {
  try {
    await doRunHookUserPromptSubmit(options, ctx);
  } catch {
    // Intentionally silent: a prompt must never be held up by this hook.
  }
}

/**
 * Hand a session, with the next message, what it owes.
 *
 * For Codex it observes the session's changes only when the session called a
 * tool after the last observation (see {@link evaluateCodexSession}); otherwise
 * the Stop hook did when the last turn ended, and what changed since is someone
 * else's work.
 */
export async function doRunHookUserPromptSubmit(
  options: HookPromptOptions,
  ctx: HookStopContext,
): Promise<void> {
  const readTranscript = ctx.readTranscript ?? readTranscriptBounded;
  const write = ctx.write ?? ((text) => writeHookOutput(text, ctx.stdout));

  const fields = await readHookPayload(ctx.readStdin ?? defaultReadStdin);
  if (fields === null) return;
  // Null for a session the desktop app runs for itself (see doRunHookStop).
  const transcriptPath = typeof fields.transcript_path === "string" ? fields.transcript_path : "";
  if (transcriptPath.length === 0) return;

  let transcript: string;
  try {
    transcript = await readTranscript(transcriptPath);
  } catch {
    return; // no record yet (a session's first message), or not readable
  }
  const records = parseTranscript(transcript);
  if (!isCodexRollout(records)) {
    const evaluation = evaluateClaudeReminder({
      records,
      ...(options.minEdits !== undefined ? { minEdits: options.minEdits } : {}),
    });
    const update = await evaluateProtocolUpdateGate({
      transcriptPath,
      target: ctx.protocolTargetPath ?? PROTOCOL_TARGET_PATH,
    });
    // A protocol update is for every session; a reminder is for one that can
    // follow it.
    const owed = owedParts(null, evaluation, options);
    const recordable = owed.length > 0 && (await claudeWorkspaceOf(fields, ctx)) !== null;
    const text = claudeContext(CLAUDE_MESSAGE_REMINDER_LEAD, [
      ...(update !== null ? [update] : []),
      ...(recordable ? owed : []),
    ]);
    if (text !== null) write(contextOutput("UserPromptSubmit", text));
    return;
  }

  const session = await evaluateCodexSession(fields, records, options, ctx, "next_message");
  if (session === null) return;
  // The protocols a Codex session read at its start are the ones rendered into
  // Codex's own file, so that is the block whose changes it is handed.
  const protocolUpdate = await evaluateProtocolUpdateGate({
    transcriptPath,
    target: ctx.codexProtocolTargetPath ?? DEFAULT_CODEX_FACE_PATH,
  });
  const parts = owedParts(protocolUpdate, session.evaluation, options);
  if (parts.length === 0) return;
  write(contextOutput("UserPromptSubmit", [CODEX_REMINDER_LEAD, ...parts].join("\n\n")));
}

/** The output of a hook that adds `text` to the agent's context, and shows the user `notice`. */
function contextOutput(
  hookEventName: "UserPromptSubmit" | "PostToolUse",
  text: string,
  notice?: string,
): string {
  return `${JSON.stringify({
    ...(notice !== undefined ? { systemMessage: notice } : {}),
    hookSpecificOutput: { hookEventName, additionalContext: text },
  })}\n`;
}

/**
 * How many characters of a hook's context Claude Code passes on. Longer text it
 * saves to a file, handing the agent its first 2,000 characters and the path.
 */
const CLAUDE_CONTEXT_LIMIT = 10_000;

/** Said first when even one part is over {@link CLAUDE_CONTEXT_LIMIT}. */
const CUT_TEXT_NOTE =
  "This note is longer than Claude Code passes on from a hook. Where it breaks off and names a file, read that file to its end before you go on.";

/**
 * `lead` and as many of `parts` as Claude Code passes on whole, or `null` when
 * there is none. A part left out carries no mark, so the session still owes it
 * and the next message brings it. The first part goes out whatever its length:
 * it is a protocol update when there is one, and waiting would not shorten it.
 */
function claudeContext(lead: string, parts: ReadonlyArray<string>): string | null {
  const [first, ...others] = parts;
  if (first === undefined) return null;
  let text = `${lead}\n\n${first}`;
  if (text.length > CLAUDE_CONTEXT_LIMIT) return `${CUT_TEXT_NOTE}\n\n${text}`;
  for (const part of others) {
    const longer = `${text}\n\n${part}`;
    if (longer.length <= CLAUDE_CONTEXT_LIMIT) text = longer;
  }
  return text;
}

/** Options of `basou hook post-tool-use`. */
export type HookPostToolUseOptions = HookPromptOptions & {
  /** The form registered with Codex ({@link doRunHookCodexToolUse}). */
  codex?: boolean;
  /** Speak for a `Bash` call only when this program runs its first ship act. */
  shipBy?: string;
};

/** Programmatic entry for `basou hook post-tool-use`. Fail-open, like {@link runHookStop}. */
export async function runHookPostToolUse(
  options: HookPostToolUseOptions,
  ctx: HookStopContext = {},
): Promise<void> {
  try {
    await (options.codex === true ? doRunHookCodexToolUse : doRunHookPostToolUse)(options, ctx);
  } catch {
    // Intentionally silent: a tool's result must never be held up by this hook.
  }
}

/**
 * Remind a Claude Code session beside the result of a tool it called, when that
 * call made it owe something. A subagent's calls are its own: what it is told
 * reaches nobody who records, so its hook says nothing.
 */
export async function doRunHookPostToolUse(
  options: HookPostToolUseOptions,
  ctx: HookStopContext,
): Promise<void> {
  const readTranscript = ctx.readTranscript ?? readTranscriptBounded;
  const write = ctx.write ?? ((text) => writeHookOutput(text, ctx.stdout));

  const fields = await readHookPayload(ctx.readStdin ?? defaultReadStdin);
  if (fields === null) return;
  if (typeof fields.agent_id === "string" && fields.agent_id.length > 0) return;
  // Before any file is read: most calls that run this hook owe nothing.
  const call = toolCallOf(fields);
  if (call === null || !isReminderToolCall(call)) return;
  if (options.shipBy !== undefined && call.name === "Bash") {
    if (shipProgramOf(call) !== options.shipBy) return;
  }
  const transcriptPath = typeof fields.transcript_path === "string" ? fields.transcript_path : "";
  if (transcriptPath.length === 0) return;

  let transcript: string;
  try {
    transcript = await readTranscript(transcriptPath);
  } catch {
    return;
  }
  const records = parseTranscript(transcript);
  // Codex is reminded with the next message; this hook is not registered there.
  if (isCodexRollout(records)) return;

  const evaluation = evaluateClaudeReminder({
    records,
    call,
    ...(options.minEdits !== undefined ? { minEdits: options.minEdits } : {}),
  });
  const text = claudeContext(CLAUDE_TOOL_REMINDER_LEAD, owedParts(null, evaluation, options));
  if (text === null || (await claudeWorkspaceOf(fields, ctx)) === null) return;
  write(contextOutput("PostToolUse", text));
}

/**
 * What basou does after a tool of a Codex session finished: write the record a
 * command handed over because Codex's sandbox kept it from writing
 * ({@link takeHandoffs}), and hand the agent what the session owes
 * ({@link codexToolReminder}).
 */
export async function doRunHookCodexToolUse(
  options: HookPostToolUseOptions,
  ctx: HookStopContext,
): Promise<void> {
  const write = ctx.write ?? ((text) => writeHookOutput(text, ctx.stdout));
  const fields = await readHookPayload(ctx.readStdin ?? defaultReadStdin);
  if (fields === null) return;
  const { tool_name: name, tool_use_id: id, tool_response: response } = fields;
  if (typeof id !== "string" || id.length === 0 || typeof name !== "string") return;
  const input = isPlainObject(fields.tool_input) ? fields.tool_input : {};
  const call: CodexToolCall = { id, name, input, response };

  const rollout = typeof fields.transcript_path === "string" ? fields.transcript_path : "";
  let read: Promise<CodexTurnContext | undefined> | undefined;
  const context = (): Promise<CodexTurnContext | undefined> => {
    read ??= readCodexTurnContext(rollout);
    return read;
  };
  const place = async (): Promise<HandoffPlace> => {
    if (fields.tool_target_is_remote === true) return { refused: "remote" };
    const cwd = (await context())?.cwd;
    if (cwd === undefined) return { refused: "unknown_folder" };
    const root = await registeredRootFromPayload({ cwd }, ctx.portfolioConfigPath);
    if (root === null) return { refused: "not_registered" };
    return (await claimsFolder(root, cwd)) ? { root } : { refused: "not_claimed" };
  };

  const taken =
    name === "Bash" && typeof response === "string"
      ? await takeHandoffs({
          command: typeof input.command === "string" ? input.command : "",
          output: response,
          call: id,
          place,
          now: new Date(),
        })
      : null;
  // What became of a record is said whatever happens to the reminder.
  const reminder = await codexToolReminder({
    fields,
    call,
    rollout,
    context,
    recorded: taken?.recorded ?? new Set(),
    options,
    ctx,
  }).catch(() => null);
  const texts = [...(taken?.texts ?? []), ...(reminder !== null ? [reminder] : [])];
  if (texts.length === 0) return;

  let notice: string | undefined;
  if (taken?.lost === true) {
    const at = await place();
    const language =
      "root" in at
        ? await resolveViewLanguageFromPaths(basouPaths(at.root)).catch(() => "en" as const)
        : "en";
    notice = hookNoticeStrings(language).notRecorded;
  }
  write(contextOutput("PostToolUse", texts.join("\n\n"), notice));
}

/** The approval policies under which a reminder's commands hold nobody up. */
const REMINDED_APPROVAL_POLICIES: ReadonlyArray<string | undefined> = ["never", "on-request"];

/**
 * How many bytes of reminder go beside a tool's result. The registration lets
 * Codex pass on more than this (`additionalContextLimit`), so what basou
 * hands over arrives whole.
 */
const CODEX_TOOL_CONTEXT_BYTES = 24_000;

/**
 * The reminder for a Codex session whose `call` just finished, or `null`. Most
 * calls owe none and are told apart by the end of the rollout alone: a command
 * that runs neither `git` nor `gh`, after the turn's first call.
 *
 * Silent in a subagent and in a session Codex runs for itself, whose reports go
 * to another agent; for a tool that ran on another machine; and under an
 * approval policy where the commands it asks for could stop and wait for
 * somebody.
 */
async function codexToolReminder(input: {
  fields: Record<string, unknown>;
  call: CodexToolCall;
  rollout: string;
  context: () => Promise<CodexTurnContext | undefined>;
  recorded: ReadonlySet<RecordedKind>;
  options: HookPostToolUseOptions;
  ctx: HookStopContext;
}): Promise<string | null> {
  const { fields, call, rollout, options, ctx } = input;
  if (rollout.length === 0 || fields.tool_target_is_remote === true) return null;
  if (typeof fields.agent_id === "string" && fields.agent_id.length > 0) return null;

  const work = isCodexWorkCall(call);
  const end = parseTranscript(await readTranscriptBounded(rollout, MAX_TRANSCRIPT_HEAD_BYTES));
  let first = isFirstCodexCallOfTurn(end, call);
  if (first === false && !work) return null;
  const readTranscript = ctx.readTranscript ?? readTranscriptBounded;
  let records = parseTranscript(await readTranscript(rollout));
  first ??= isFirstCodexCallOfTurn(records, call) ?? true;
  if ((!first && !work) || !isCodexRollout(records)) return null;

  const turn = await input.context();
  if (turn?.cwd === undefined) return null;
  if (!REMINDED_APPROVAL_POLICIES.includes(turn.approvalPolicy)) return null;
  if (isInternalCodexSession(parseTranscript(await readTranscriptHead(rollout)))) return null;

  // The session's folder, not the one the command ran in.
  const observe = (since?: string) =>
    (ctx.codexSession ?? codexSessionFromPayload)(
      { ...fields, cwd: turn.cwd },
      ctx.portfolioConfigPath,
      since,
    );
  const judge = (observedFiles: ReadonlyArray<FirstSeenFile> = []) => {
    const { capture, review } = evaluateCodexToolReminder({
      records,
      call,
      recorded: input.recorded,
      observedFiles,
      ...(options.minEdits !== undefined ? { minEdits: options.minEdits } : {}),
    });
    return [capture, options.requireReview === true ? review : null].filter(
      (text) => text !== null,
    );
  };
  // Files written through the shell show only in git, and after a command that
  // runs it is when they are looked for.
  const looked = work && call.name === "Bash";
  const session = await observe(looked ? new Date().toISOString() : undefined);
  if (session === null) return null;
  let owed = judge(session.observedFiles);
  if (owed.length > 0) {
    // Before anything is said: what was recorded before the part of a long
    // rollout read so far, and what git shows now, so that the work covered here
    // is not taken for new work later.
    records = [...(await earlierCodexRecords(rollout)), ...records];
    const now = looked ? session : await observe(new Date().toISOString());
    owed = judge((now ?? session).observedFiles);
  }

  const update = first
    ? await evaluateProtocolUpdateGate({
        transcriptPath: rollout,
        target: ctx.codexProtocolTargetPath ?? DEFAULT_CODEX_FACE_PATH,
      })
    : null;
  const compose = (parts: string[]) =>
    [
      CODEX_TOOL_REMINDER_LEAD,
      ...parts,
      ...(owed.length > 0 ? [CODEX_TOOL_REMINDER_RULES] : []),
    ].join("\n\n");
  if (update !== null) {
    const text = compose([update, ...owed]);
    // One that is too long goes whole with the next message.
    if (Buffer.byteLength(text) <= CODEX_TOOL_CONTEXT_BYTES) return text;
  }
  return owed.length > 0 ? compose(owed) : null;
}

/** A rollout's newest `turn_context`, reading back only as far as it takes. */
async function readCodexTurnContext(path: string): Promise<CodexTurnContext | undefined> {
  if (path.length === 0) return undefined;
  for (const bytes of [MAX_TRANSCRIPT_HEAD_BYTES, MAX_TRANSCRIPT_BYTES, Number.MAX_SAFE_INTEGER]) {
    const text = await readTranscriptBounded(path, bytes).catch(() => "");
    const context = codexTurnContext(parseTranscript(text));
    if (context !== undefined) return context;
  }
  return undefined;
}

/**
 * The records of a long rollout that {@link readTranscriptBounded} leaves out
 * and that bear on what was asked and recorded. Read line by line: the file can
 * be far larger than what is kept of it.
 */
async function earlierCodexRecords(path: string): Promise<ClaudeTranscriptRecord[]> {
  const { size } = await stat(path);
  const end = size - MAX_TRANSCRIPT_BYTES;
  if (end <= 0) return [];
  const kept: string[] = [];
  const input = createReadStream(path);
  let at = 0;
  try {
    for await (const line of createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY })) {
      // The line the bound falls in is not in the other part either.
      if (at > end) break;
      at += Buffer.byteLength(line) + 1;
      if (bearsOnCodexReminder(line)) kept.push(line);
    }
  } finally {
    input.destroy();
  }
  return parseTranscript(kept.join("\n"));
}

/**
 * The finished call a PostToolUse payload is about, or `null` when it does not
 * say which: without the id, the call could be counted twice, once from here and
 * once from the transcript.
 */
function toolCallOf(fields: Record<string, unknown>): ClaudeToolCall | null {
  if (typeof fields.tool_name !== "string" || typeof fields.tool_use_id !== "string") return null;
  const input = isPlainObject(fields.tool_input) ? fields.tool_input : {};
  const response = isPlainObject(fields.tool_response) ? fields.tool_response : {};
  const answers = [response.answers, input.answers].find(isPlainObject);
  return {
    id: fields.tool_use_id,
    name: fields.tool_name,
    input,
    ...(fields.tool_name === "AskUserQuestion" && answers !== undefined ? { answers } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Where a payload's `cwd` resolves, as a command run there resolves it, or `null`. */
async function rootFromPayload(
  fields: Record<string, unknown>,
  portfolioConfigPath: string,
): Promise<string | null> {
  const cwd = typeof fields.cwd === "string" ? fields.cwd : "";
  if (cwd.length === 0) return null;
  try {
    return await resolveBasouRootForCommand(cwd, "hook stop", { portfolioConfigPath, quiet: true });
  } catch {
    return null;
  }
}

/** The registered workspace a payload's `cwd` is in, or `null`. */
async function registeredRootFromPayload(
  fields: Record<string, unknown>,
  portfolioConfigPath: string | undefined,
): Promise<string | null> {
  const configPath = portfolioConfigPath ?? defaultPortfolioConfigPath();
  const root = await rootFromPayload(fields, configPath);
  return root !== null && (await isRegisteredWorkspace(root, configPath)) ? root : null;
}

function claudeWorkspaceOf(
  fields: Record<string, unknown>,
  ctx: HookStopContext,
): Promise<{ language: ViewLanguage } | null> {
  return (ctx.claudeWorkspace ?? claudeWorkspaceFromPayload)(fields, ctx.portfolioConfigPath);
}

/**
 * The production {@link HookStopContext.claudeWorkspace}: the workspace `basou
 * note` would record in, run where the session is. Claude Code runs the hooks in
 * every directory, and where there is no workspace the commands a reminder asks
 * for only fail. It need not be registered, since those commands do not ask for
 * that; what it says of its language is read only when it is.
 */
async function claudeWorkspaceFromPayload(
  fields: Record<string, unknown>,
  portfolioConfigPath: string | undefined,
): Promise<{ language: ViewLanguage } | null> {
  const configPath = portfolioConfigPath ?? defaultPortfolioConfigPath();
  const root = await rootFromPayload(fields, configPath);
  if (root === null) return null;
  const paths = basouPaths(root);
  try {
    await assertBasouRootSafe(paths.root);
    // A `.basou/` alone is no workspace: `~/.basou/` holds the registry.
    await readManifest(paths);
  } catch {
    return null;
  }
  if (!(await isRegisteredWorkspace(root, configPath))) return { language: "en" };
  return { language: await resolveViewLanguageFromPaths(paths).catch(() => "en" as const) };
}

/** See {@link HookStopContext.codexSession}. */
export type CodexStopSession = (
  fields: Record<string, unknown>,
  portfolioConfigPath: string | undefined,
  /** Observe the session's changes first when the last observation is older than this. */
  observedSince?: string,
) => Promise<{
  observedFileCount: number;
  observedFiles?: FirstSeenFile[];
  language?: ViewLanguage;
} | null>;

/**
 * The production {@link CodexStopSession}: the workspace the payload's `cwd`
 * resolves to must be registered in the operator's portfolio, and the files are
 * those the git observation recorded for the payload's session id (the Stop pass
 * refreshes it; `observedSince` asks for a newer one). A session the observation
 * has no record of has none. The language is the one the workspace's views are in.
 */
async function codexSessionFromPayload(
  fields: Record<string, unknown>,
  portfolioConfigPath: string | undefined,
  observedSince?: string,
): ReturnType<CodexStopSession> {
  const root = await registeredRootFromPayload(fields, portfolioConfigPath);
  if (root === null) return null;
  const paths = basouPaths(root);
  const language = await resolveViewLanguageFromPaths(paths);
  const externalId = typeof fields.session_id === "string" ? fields.session_id : "";
  if (externalId.length === 0) return { observedFileCount: 0, language };
  try {
    let observation = await readSessionObservation(paths.observations, externalId);
    if (
      observation !== null &&
      observedSince !== undefined &&
      Date.parse(observation.updated_at) < Date.parse(observedSince)
    ) {
      const updated = await observeSessionChanges({
        observationsDir: paths.observations,
        externalId,
        nowIso: new Date().toISOString(),
      }).catch(() => null);
      observation = updated ?? observation;
    }
    const observedFiles = observation === null ? [] : firstSeenFilesOf(observation);
    return { observedFileCount: observedFiles.length, observedFiles, language };
  } catch {
    return { observedFileCount: 0, language };
  }
}

/**
 * Hand a RUNNING session the standing protocols, when they changed after it
 * started.
 *
 * `basou protocol sync` renders the declared protocols into a user-global
 * instruction file the tool auto-loads at SESSION START, so an update made
 * mid-session never reaches the session it was meant to correct: the agent goes
 * on obeying the text it read at start. That is not disobedience, and no
 * SessionStart hook can fix it — it fires at the one moment the copy is already
 * fresh. What reaches a session still running is the UserPromptSubmit hook, and a
 * Stop hook in a form that speaks to the agent, so the delivery rides those.
 *
 * What is delivered is the protocol TEXT, not a pointer to it: basou cannot
 * observe whether an agent re-read a file, so a "go re-read this" notice would
 * leave the deciding step outside anything basou can see. And it is the
 * COMPLETE current set rather than a diff, which is what lets the message say
 * truthfully that it supersedes what was read at start — including the
 * protocols that are no longer there.
 *
 * It reads the rendered block and nothing else. Not the protocols config, not
 * the source files: they could be moved or unreadable and take the feature
 * silently dead with them, and an edit the operator has not synced is not in
 * the block, so unpublished text cannot reach a session by construction. Nor
 * can an edit made inside the block by hand: its text no longer matches the
 * stamp, and such a block is handed to no session until a sync rewrites it.
 *
 * Once per block STATE, not once per session. The token carries the content
 * digest, so a second update inside one session — usually the correction of the
 * first — still lands. The transcript is what remembers: the tool records a
 * hook's output there, so an earlier delivery is found by its token and no new
 * state is written to disk.
 *
 * Fail-silent in its own right: every failure path returns `null` rather than
 * throwing, so an unreadable file or a damaged block cannot take the capture
 * and review nudges down with it.
 */
async function evaluateProtocolUpdateGate(input: {
  transcriptPath: string;
  target: string;
}): Promise<string | null> {
  try {
    // The session start must come from the HEAD of the transcript. The other
    // gates read a bounded TAIL, and past that bound its first record is not
    // the session's first — it drifts forward as the session grows, which would
    // silently stop the delivery on exactly the long sessions it exists for.
    const head = await readTranscriptHead(input.transcriptPath);
    const sessionStartedAt = transcriptStartedAt(parseTranscript(head));
    if (sessionStartedAt === undefined) return null;

    // Cheap early-out for the overwhelmingly common turn: a target untouched
    // since the session started cannot be carrying anything new.
    const touchedAt = await targetModifiedAt(input.target);
    if (touchedAt !== null && touchedAt <= Date.parse(sessionStartedAt)) return null;

    const existing = await readMarkdownFile(input.target);
    if (existing === null) return null;
    const section = parseMarkers(existing, { start: PROTOCOL_START, end: PROTOCOL_END });
    if (section.kind !== "ok") return null;
    const stamp = parseProtocolStamp(section.generated);
    if (stamp === null) return null;
    if (!isProtocolUpdateDue({ stamp, sessionStartedAt })) return null;

    const sections = protocolSectionsFrom(section.generated);
    if (sections === null || sections.trim().length === 0) return null;
    // Text that is not what the stamp describes was edited after the last
    // sync. It is unsynced, so it is handed to no session -- and handing it
    // under the stamp's token would claim it is the published set.
    if (!protocolTextMatchesStamp(section.generated, stamp)) return null;

    // Only now — on a turn where something really did change — is the whole
    // transcript worth scanning. Scanning the bounded tail instead would make
    // the delivery repeat once the token scrolled out of it.
    if (await transcriptCarries(input.transcriptPath, protocolUpdateToken(stamp.contentHash))) {
      return null;
    }
    return renderProtocolUpdate(sections, stamp);
  } catch {
    return null;
  }
}

/** Last-modified time of the render target in ms, or `null` when it cannot be read. */
async function targetModifiedAt(target: string): Promise<number | null> {
  try {
    return (await stat(target)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Whether `token` appears anywhere in the file at `path`, read in chunks so a
 * long transcript is never held in memory at once.
 *
 * Chunks overlap by one less than the token's length, so a token straddling a
 * chunk boundary is still found. Called only on a turn where a delivery is
 * otherwise due, which is rare enough that the full read costs nothing in
 * practice.
 */
async function transcriptCarries(path: string, token: string): Promise<boolean> {
  const handle = await open(path, "r");
  try {
    const overlap = Math.max(token.length - 1, 0);
    const chunk = Buffer.alloc(TOKEN_SCAN_CHUNK_BYTES);
    let carry = "";
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, TOKEN_SCAN_CHUNK_BYTES, position);
      if (bytesRead === 0) return false;
      position += bytesRead;
      const text = carry + chunk.subarray(0, bytesRead).toString("utf8");
      if (text.includes(token)) return true;
      carry = overlap > 0 ? text.slice(-overlap) : "";
    }
  } finally {
    await handle.close();
  }
}

export type HookSessionStartContext = {
  /** Read the SessionStart payload on stdin to EOF. Injectable for tests. */
  readStdin?: () => Promise<string>;
  /**
   * Sink for the hook's stdout. Defaults to {@link writeHookOutput} on
   * {@link HookSessionStartContext.stdout}, which absorbs a write the reader
   * can no longer take. Injectable for tests.
   */
  write?: (text: string) => void;
  /**
   * The stream the default sink writes to. Defaults to `process.stdout`;
   * ignored when `write` is given. Injectable for tests.
   */
  stdout?: NodeJS.WritableStream;
  /**
   * Render what the hook says for a cwd. Defaults to {@link renderSessionStart}:
   * the position of a workspace the operator has registered, rendered without
   * writing, or a fixed notice where basou reaches no registered one.
   * Injectable for tests of the handler's own logic.
   */
  render?: (cwd: string) => Promise<{ body: string }>;
  /** The operator's workspace registry (`~/.basou/portfolio.yaml`). Injectable for tests. */
  portfolioConfigPath?: string;
  /** Defaults to `os.homedir()`. Injectable for tests. */
  homeDir?: string;
  /** Defaults to `os.tmpdir()`, under which only a registered workspace is spoken for. Injectable for tests. */
  tempDir?: string;
  /** Codex's native sessions tree. Defaults to `~/.codex/sessions`. Injectable for tests. */
  codexSessionsDir?: string;
  /**
   * Observe the session's file changes through git. Defaults to
   * {@link observeSessionFromPayload}; tests inject a spy (or a no-op) so a
   * fake payload cannot reach the operator's real portfolio or store.
   */
  observe?: ObserveSessionHook;
};

/**
 * The position half of {@link renderSessionStart}.
 *
 * The hook is user-global: Codex runs it for every session on the machine,
 * with whatever directory the session was opened in. Left to `basou orient`'s
 * own rule, that would render the `.basou/` of ANY repository the user opens —
 * including a clone whose author committed one (the default `basou init`
 * ignore rules track the manifest and per-session metadata), turning a
 * checked-in "next step" into developer context the model trusts more than the
 * repository's own AGENTS.md. So the hook speaks only for a workspace the
 * operator has registered in `~/.basou/portfolio.yaml`: the resolved root (a
 * member repo resolves to its planning master, a view to its master, a declared
 * folder outside git to the workspace that declares it) must be one of the
 * registered paths. That file is the operator's own allowlist, and
 * nothing inside a repository can add to it. For an unregistered workspace — a
 * clone, or a greenfield `basou init` not yet registered — this throws.
 *
 * The render does not write `.basou/orientation.md`: a session-start hook must
 * not leave a file in a repository it only read, and a workspace whose store is
 * read-only must still get its position.
 *
 * `prepare` is {@link preparePositionHandover} unless a test replaces it.
 */
export async function renderRegisteredWorkspacePosition(
  cwd: string,
  portfolioConfigPath: string = defaultPortfolioConfigPath(),
  prepare: typeof preparePositionHandover = preparePositionHandover,
  overrides: Pick<OrientContext, "tempDir" | "codexSessionsDir"> = {},
): Promise<{ body: string }> {
  const root = await resolveBasouRootForCommand(cwd, "hook session-start", {
    portfolioConfigPath,
    quiet: true,
  });
  if (!(await isRegisteredWorkspace(root, portfolioConfigPath))) {
    throw new Error("The workspace is not registered in the portfolio; the hook stays silent.");
  }
  const rendered = await renderOrientationForRoot(
    root,
    {},
    { ...overrides, cwd, portfolioConfigPath },
    { write: false },
  );
  // Second gate, on the CONTENT. The position is assembled from recorded paths
  // and captured decisions, and either can carry another registered
  // workspace's name. Nobody reads a hook's stderr, and its stdout is about to
  // become another tool's trusted context, so the lines that carry one are
  // withheld -- not the whole position, which would cost the session its
  // next step and its freshness verdict over one path -- and a note up top
  // says how many, so the session can tell the operator. The next `basou
  // refresh` or `basou orient` says on stderr which lines they are.
  //
  // Fail-closed: when the lines cannot be judged or replaced, or the
  // registry that just admitted this workspace cannot be read again, this
  // throws, and the hook says nothing rather than hand over what it could not
  // filter.
  const handover = await prepare({
    position: rendered,
    selfPath: root,
    configPath: portfolioConfigPath,
  });
  if (!handover.checked) {
    throw new Error(
      "The registry could not be read to filter the position; the hook stays silent.",
    );
  }
  return { body: handover.text };
}

/**
 * What `basou hook session-start` says for `cwd`: the position of a registered
 * workspace, or, where basou reaches none but the folder is a workspace or
 * close to one, one of {@link SESSION_START_NOTICES}. An empty body is silence.
 *
 * The order: a placeholder folder (missing, `/`, the OS temporary directory)
 * is silence; a registry that is present but unreadable is said, whatever the
 * folder is, since it silences every workspace; then the folder's shape
 * decides. An absent registry registers nothing. A position that cannot be
 * rendered or filtered throws, and the hook stays silent, as before.
 */
export async function renderSessionStart(
  cwd: string,
  opts: FolderShapeOptions & Pick<OrientContext, "codexSessionsDir"> = {},
): Promise<{ body: string }> {
  const { shape, registry } = await classifyFolder(cwd, opts);
  if (shape.kind === "placeholder") return { body: "" };
  if (registry === "unreadable") return { body: SESSION_START_NOTICES.registryUnreadable };
  if (shape.kind === "registered") {
    return await renderRegisteredWorkspacePosition(cwd, opts.portfolioConfigPath, undefined, {
      ...(opts.tempDir !== undefined ? { tempDir: opts.tempDir } : {}),
      ...(opts.codexSessionsDir !== undefined ? { codexSessionsDir: opts.codexSessionsDir } : {}),
    });
  }
  return { body: sessionStartNotice(shape) ?? "" };
}

/**
 * Whether `root` is one of the workspaces registered in the portfolio, compared
 * by realpath on both sides so a symlinked layout or a `~`-relative entry still
 * matches. An absent or unreadable registry registers nothing.
 */
async function isRegisteredWorkspace(root: string, portfolioConfigPath: string): Promise<boolean> {
  let entries: { path: string }[];
  try {
    entries = await loadPortfolioConfig(portfolioConfigPath);
  } catch {
    return false;
  }
  const rootReal = await realpath(root).catch(() => root);
  for (const entry of entries) {
    const entryReal = await realpath(entry.path).catch(() => null);
    if (entryReal !== null && entryReal === rootReal) return true;
  }
  return false;
}

/**
 * Programmatic entry for `basou hook session-start`. Fail-open by design: a
 * SessionStart hook that throws, exits non-zero, or prints an error would put
 * that error into every Codex session's context (or block the start), so ALL
 * errors are swallowed and the process exits cleanly with no output. As in
 * {@link runHookStop}, a write the reader can no longer take is absorbed by
 * {@link writeHookOutput}, not by the try/catch.
 */
export async function runHookSessionStart(ctx: HookSessionStartContext = {}): Promise<void> {
  try {
    await doRunHookSessionStart(ctx);
  } catch {
    // Intentionally silent: never let a hook failure reach the session.
  }
}

/**
 * Read the SessionStart payload, take its `cwd`, and print that workspace's
 * position, with the lines that name another registered workspace withheld, or
 * the fixed notice saying why basou hands this folder nothing (see
 * {@link renderSessionStart}).
 * Silent — by returning, not by printing — when the payload has no usable
 * `cwd`, when the cwd is a placeholder (the desktop app opens a thread at `/`
 * before a folder is chosen), when the folder has nothing to do with basou, or
 * when the position could not be filtered: none of those is something the
 * session should hear about. The output is plain text; Codex, and
 * Claude Code, add plain stdout to the session's context.
 */
export async function doRunHookSessionStart(ctx: HookSessionStartContext): Promise<void> {
  const readStdin = ctx.readStdin ?? defaultReadStdin;
  const write = ctx.write ?? ((text) => writeHookOutput(text, ctx.stdout));
  const render =
    ctx.render ??
    ((cwd: string) =>
      renderSessionStart(cwd, {
        ...(ctx.portfolioConfigPath !== undefined
          ? { portfolioConfigPath: ctx.portfolioConfigPath }
          : {}),
        ...(ctx.homeDir !== undefined ? { homeDir: ctx.homeDir } : {}),
        ...(ctx.tempDir !== undefined ? { tempDir: ctx.tempDir } : {}),
        ...(ctx.codexSessionsDir !== undefined ? { codexSessionsDir: ctx.codexSessionsDir } : {}),
      }));

  const raw = await readStdin();
  if (raw.trim().length === 0) return;

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }
  if (typeof payload !== "object" || payload === null) return;
  const fields = payload as Record<string, unknown>;
  const cwd = fields.cwd;
  if (typeof cwd !== "string" || cwd.length === 0) return;

  // The baseline is recorded independently of what the session is told: the
  // silence gates below are about what text may enter a session's context,
  // while this only writes into the operator's own store. Recording it FIRST
  // also means a render that throws does not cost the session its base.
  const observe = ctx.observe ?? observeSessionFromPayload;
  await observe(fields, "baseline", ctx.portfolioConfigPath).catch(() => undefined);

  let body: string;
  try {
    body = (await render(cwd)).body;
  } catch {
    return; // not a workspace (or unreadable) => stay silent
  }
  if (body.trim().length === 0) return;
  write(`${body.replace(/\s+$/, "")}\n`);
}

/**
 * Observe, through git, what a session has changed on disk — the half of its
 * work no transcript can show.
 *
 * A transcript records a file only when the agent edited it with an editing
 * TOOL. Work done through the shell — a heredoc, a `sed -i`, a script that
 * computes its own paths — leaves no file path anywhere in it, so a session
 * that works that way reads as having touched nothing, and every reader built
 * on `related_files` (the latest-session line, the changed-files line) goes
 * quiet about real work. Git sees that work, and the hooks are the only place
 * basou stands inside a vendor session while it happens.
 *
 * Two passes, one per hook:
 * - SessionStart records where each declared repository stood, so there is a
 *   base to measure from. Without it the only available answer would be "what
 *   changed in this time window", which attributes by proximity rather than by
 *   observation.
 * - Stop recomputes the net change against that base, every turn, so the last
 *   observation before the session ends is the one the import consumes.
 *
 * Gated on the operator's portfolio: a hook is user-global and fires for every
 * directory on the machine, so only a workspace they registered themselves is
 * ever written to. Everything else — an unregistered clone, a payload without
 * the vendor's session id, a store that cannot be written — is silence.
 *
 * Never throws: an observation failure must not cost the session its hook.
 */
async function observeSessionFromPayload(
  fields: Record<string, unknown>,
  pass: "baseline" | "changes",
  portfolioConfigPath: string | undefined,
): Promise<void> {
  const externalId = typeof fields.session_id === "string" ? fields.session_id : "";
  const cwd = typeof fields.cwd === "string" ? fields.cwd : "";
  if (externalId.length === 0 || cwd.length === 0) return;

  const configPath = portfolioConfigPath ?? defaultPortfolioConfigPath();
  let root: string;
  try {
    root = await resolveBasouRootForCommand(cwd, "hook observe", {
      portfolioConfigPath: configPath,
      quiet: true,
    });
  } catch {
    return; // not a basou workspace => nothing to observe
  }
  if (!(await isRegisteredWorkspace(root, configPath))) return;

  const paths = basouPaths(root);
  const nowIso = new Date().toISOString();
  if (pass === "changes") {
    await observeSessionChanges({
      observationsDir: paths.observations,
      externalId,
      nowIso,
    });
    return;
  }

  const manifest = await readManifest(paths);
  await recordSessionBaseline({
    observationsDir: paths.observations,
    repoRoots: observedRepoRoots(root, manifest),
    externalId,
    nowIso,
  });
}

/** Parse a JSONL transcript into records, skipping blank and malformed lines. */
function parseTranscript(transcript: string): ClaudeTranscriptRecord[] {
  const records: ClaudeTranscriptRecord[] = [];
  for (const line of transcript.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        records.push(parsed as ClaudeTranscriptRecord);
      }
    } catch {
      // Skip a malformed line (e.g. a partially-flushed final record).
    }
  }
  return records;
}

async function defaultReadStdin(): Promise<string> {
  // A Stop hook is always invoked with piped stdin; if attached to a TTY there
  // is no payload, so return empty rather than block forever.
  if (process.stdin.isTTY === true) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Write a hook handler's output, by default to stdout, so that a reader which
 * is already gone cannot fail the hook.
 *
 * The reader can stop reading before the hook writes: the tool stopped waiting
 * for it, or a hand-written registration pipes it into a command that does not
 * read. The write then fails with EPIPE, and Node reports that as an `'error'`
 * event on the stream rather than by throwing, so it arrives after the
 * handler's try/catch has returned. An `'error'` event with no listener is an
 * uncaught exception, which ends the process with exit 1 and a stack trace on
 * stderr. A hook handler exits 0 once its command line parses, so the listener
 * makes a write nobody can receive what every other failure in a hook already
 * is: no output and a clean exit.
 */
export function writeHookOutput(
  text: string,
  stream: NodeJS.WritableStream = process.stdout,
): void {
  if (!stream.listeners("error").includes(ignoreHookOutputError)) {
    stream.on("error", ignoreHookOutputError);
  }
  stream.write(text);
}

function ignoreHookOutputError(): void {
  // The reader is gone, so there is nobody left to tell.
}

/**
 * Read a transcript, bounded to {@link MAX_TRANSCRIPT_BYTES} so a pathologically
 * large session cannot stall the per-turn hook or exhaust memory. When the file
 * exceeds the cap, only the trailing window is read (and its first partial line
 * dropped): that window still holds far more than `minEdits` edits (so the
 * session reads as substantive) and any end-of-session capture verb, so the
 * decision is unchanged for normal usage while the read stays bounded.
 */
export async function readTranscriptBounded(
  path: string,
  maxBytes: number = MAX_TRANSCRIPT_BYTES,
): Promise<string> {
  const { size } = await stat(path);
  if (size <= maxBytes) return readFile(path, "utf8");
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, size - maxBytes);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const firstNewline = text.indexOf("\n");
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
  } finally {
    await handle.close();
  }
}

/**
 * Read at most the leading `maxBytes` of a transcript.
 *
 * The sibling {@link readTranscriptBounded} reads the TAIL, which is right for
 * counting what a session did and wrong for dating when it began: past the
 * bound its first record is not the session's first. A partial trailing line is
 * dropped so the caller only ever parses whole records.
 */
export async function readTranscriptHead(
  path: string,
  maxBytes: number = MAX_TRANSCRIPT_HEAD_BYTES,
): Promise<string> {
  const { size } = await stat(path);
  if (size <= maxBytes) return readFile(path, "utf8");
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const lastNewline = text.lastIndexOf("\n");
    return lastNewline >= 0 ? text.slice(0, lastNewline + 1) : text;
  } finally {
    await handle.close();
  }
}

/**
 * Lenient parse for `--min-edits`: a valid non-negative integer, otherwise
 * `undefined` (fall back to the default). Never throws — a bad value in a hook
 * config must not exit non-zero and disrupt the session.
 */
export function parseMinEdits(raw: string | undefined): number | undefined {
  // Strictly a run of digits: avoids Number()'s coercions ("" / " " -> 0,
  // "1e3" -> 1000) so only an explicit non-negative integer is honored;
  // anything else falls back to the default.
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

// --- hook install / uninstall / status -------------------------------------
//
// Unlike `hook stop` (a fail-open per-turn handler), these are interactive
// management commands: they report errors and exit non-zero. They edit the
// user-global settings.json by parsing it, applying a pure transform from core
// (which touches only basou's Stop entry), and writing it back durably with a
// one-time backup and an optimistic-concurrency recheck — the same safety
// posture as `basou protocol sync`.

/** Canonical location of the Claude Code user settings file. */
export const DEFAULT_CLAUDE_SETTINGS_PATH = join(homedir(), ".claude", "settings.json");

/** Raw option shape from commander for the management subcommands. */
type RawHookInstallOptions = {
  block?: boolean;
  requireReview?: boolean;
  minEdits?: string;
  /** commander's `--no-session-start`: false when the flag is given. */
  sessionStart?: boolean;
  /** codex: also register the Stop hook. */
  stop?: boolean;
  /** codex, with `stop`: also register the PostToolUse hook. */
  whileWorking?: boolean;
  settings?: string;
  /** codex: override the hooks.json path (tests). */
  hooks?: string;
  /** codex: override the config.toml path read for trust state (tests). */
  codexConfig?: string;
  /** codex: override the user-global AGENTS.md checked for a leftover block (tests). */
  codexFace?: string;
  dryRun?: boolean;
  verbose?: boolean;
};

export type HookInstallOptions = {
  block?: boolean;
  requireReview?: boolean;
  minEdits?: number;
  /** claude: register the Stop hook only and leave SessionStart as it is. */
  noSessionStart?: boolean;
  /** codex: also register the Stop hook. */
  stop?: boolean;
  /** codex, with `stop`: also register the PostToolUse hook. */
  whileWorking?: boolean;
  settings?: string;
  hooks?: string;
  codexConfig?: string;
  codexFace?: string;
  dryRun?: boolean;
  verbose?: boolean;
};

export type HookInstallContext = {
  /** Resolve the CLI entry path to register. Injectable so tests do not depend on argv. */
  resolveCliEntry?: () => string;
};

/**
 * Resolve the node entry to register: the script this process was invoked as
 * (`process.argv[1]`), realpath-resolved so an npm bin symlink points at the
 * real `dist/index.js`. Registering the running entry is what makes the hook
 * reproducible across the source build and an npm install.
 */
function resolveCliEntry(): string {
  // Resolve the CLI's own entry from this module's URL rather than process.argv[1]:
  // when basou is launched through the bare `basou` installer (whose bin is just
  // `import "@basou/cli"`), argv[1] is that wrapper — not the CLI — so the
  // registered hook would not be recognized later by status / uninstall. This
  // file is bundled into the CLI's dist/index.js (the bin), so import.meta.url
  // points at the entry to register under both the npm install and source build.
  return fileURLToPath(import.meta.url);
}

function normalizeInstallOptions(raw: RawHookInstallOptions): HookInstallOptions {
  const out: HookInstallOptions = {};
  if (raw.block === true) out.block = true;
  if (raw.requireReview === true) out.requireReview = true;
  if (raw.sessionStart === false) out.noSessionStart = true;
  if (raw.stop === true) out.stop = true;
  if (raw.whileWorking === true) out.whileWorking = true;
  if (raw.settings !== undefined) out.settings = raw.settings;
  if (raw.hooks !== undefined) out.hooks = raw.hooks;
  if (raw.codexConfig !== undefined) out.codexConfig = raw.codexConfig;
  if (raw.codexFace !== undefined) out.codexFace = raw.codexFace;
  if (raw.dryRun === true) out.dryRun = true;
  if (raw.verbose === true) out.verbose = true;
  if (raw.minEdits !== undefined) {
    // Strict here (unlike the fail-open `hook stop`): an interactive install
    // must not silently ignore a typo'd threshold.
    const parsed = parseMinEdits(raw.minEdits);
    if (parsed === undefined) {
      throw new Error("--min-edits must be a non-negative integer.");
    }
    out.minEdits = parsed;
  }
  return out;
}

/** Read settings.json: `{ raw, parsed }`. Absent or empty => raw null; invalid JSON => throws. */
async function readSettings(path: string): Promise<{ raw: string | null; parsed: unknown }> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error: unknown) {
    if (error instanceof Error && (error as { code?: string }).code === "ENOENT") {
      return { raw: null, parsed: undefined };
    }
    throw error;
  }
  if (raw.trim().length === 0) return { raw, parsed: undefined };
  try {
    return { raw, parsed: JSON.parse(raw) };
  } catch (error: unknown) {
    throw new Error(
      "The Claude settings.json is not valid JSON. Fix it (or remove it) and retry.",
      {
        cause: error,
      },
    );
  }
}

/**
 * Back up the settings file's original content the first time basou modifies it
 * (a single stable `<path>.basou-bak`, never overwritten), so the pre-basou
 * original is preserved exactly once. Mirrors `protocol sync`'s backupOnce.
 */
async function backupSettingsOnce(path: string, raw: string | null): Promise<void> {
  if (raw === null) return;
  const bak = `${path}.basou-bak`;
  try {
    await stat(bak);
    return; // backup already exists
  } catch (error: unknown) {
    if (!(error instanceof Error && (error as { code?: string }).code === "ENOENT")) throw error;
  }
  await writeFileDurable(bak, raw);
}

export async function runHookInstall(
  options: RawHookInstallOptions,
  ctx: HookInstallContext = {},
): Promise<void> {
  try {
    await doRunHookInstall(normalizeInstallOptions(options), ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function doRunHookInstall(
  options: HookInstallOptions,
  ctx: HookInstallContext = {},
): Promise<void> {
  const settingsPath = options.settings ?? DEFAULT_CLAUDE_SETTINGS_PATH;
  const cliEntry = (ctx.resolveCliEntry ?? resolveCliEntry)();
  if (options.whileWorking === true) {
    throw new Error(
      "--while-working is for codex. For Claude Code, 'basou hook install' registers the hook that reminds the agent while it works without it.",
    );
  }
  const gates = {
    ...(options.requireReview === true ? { requireReview: true } : {}),
    ...(options.minEdits !== undefined ? { minEdits: options.minEdits } : {}),
  };
  const block = options.block === true;
  const command = buildStopHookCommand({
    cliEntry,
    ...(block ? { block: true } : { notice: true }),
    ...gates,
  });
  const mode = describeHookMode(block ? "block" : "notice", options.requireReview === true);

  await assertNotSymlink(settingsPath);
  const { raw, parsed } = await readSettings(settingsPath);
  const before = registeredClaudeHooks(parsed);
  const stop = upsertStopHook(parsed, command);
  // A Stop hook that holds the turn asks for everything itself; beside the two
  // that do not, the agent would be asked twice.
  const reminders = block
    ? removeClaudeReminderHooks(stop.settings)
    : upsertClaudeReminderHooks(stop.settings, { cliEntry, ...gates });

  // The SessionStart half is new; a settings file it cannot read (a
  // `hooks.SessionStart` that is not a list) must not cost the operator the
  // Stop hook, which installed fine before this half existed.
  let sessionStart: SessionStartInstallOutcome;
  if (options.noSessionStart === true) {
    sessionStart = { kind: "skipped" };
  } else {
    try {
      const upsert = upsertClaudeSessionStartHook(
        reminders.settings,
        buildSessionStartHookCommand({ cliEntry }),
      );
      sessionStart = { kind: "done", action: upsert.action, settings: upsert.settings };
    } catch (error: unknown) {
      if (!isClaudeSessionStartMalformed(reminders.settings)) throw error;
      sessionStart = { kind: "malformed" };
    }
  }
  const settings = sessionStart.kind === "done" ? sessionStart.settings : reminders.settings;

  // Write only when a hook actually changed. Comparing the whole file text
  // instead would rewrite a file whose hooks are already right but whose
  // formatting differs -- and report "no change" while doing it. Same rule as
  // the Codex install.
  const changed =
    stop.action !== "unchanged" ||
    (reminders.action !== "unchanged" && reminders.action !== "absent") ||
    (sessionStart.kind === "done" && sessionStart.action !== "unchanged");
  const dryRun = options.dryRun === true;

  const install = `basou hook install${block ? " --block" : ""}`;
  const lines = [
    describeStopInstall(stop.action, mode, dryRun),
    ...describeReminderInstall(reminders.action, dryRun),
    ...describeDroppedGates(before, options, install),
    describeSessionStartInstall(sessionStart, dryRun, installAgain(install, options)),
    ...describeSessionStartLeftovers(settings),
  ];

  if (!changed || dryRun) {
    for (const line of lines) console.log(line);
    return;
  }

  // Optimistic concurrency (see protocol sync): re-read and abort on a
  // concurrent edit before backing up or writing.
  const recheck = await readSettings(settingsPath);
  if (recheck.raw !== raw) {
    throw new Error(
      `The settings.json changed during install; aborting so a concurrent edit is not overwritten. Re-run '${installAgain(install, options)}'.`,
    );
  }

  await backupSettingsOnce(settingsPath, raw);
  await writeFileDurable(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  for (const line of lines) console.log(line);
}

/** basou's hooks that remind, as one tool's hooks file registers them. */
type RegisteredReminders = {
  /** Every command, the Stop hooks first. */
  commands: ReadonlyArray<string>;
  /** The Stop hook `basou hook status` reports, or `null` when there is none. */
  stop: string | null;
};

/** What hooks were installed with, as the options an install takes. */
type GateFlags = Record<"whileWorking" | "review" | "minEdits", ReadonlyArray<string>>;

function registeredClaudeHooks(settings: unknown): RegisteredReminders {
  const { toolUse, prompt } = findClaudeReminderHooks(settings);
  return {
    commands: [...findBasouStopHookCommands(settings), toolUse, prompt].filter(
      (command) => command !== null,
    ),
    stop: claudeStopHookOf(settings),
  };
}

/**
 * The gates registered hooks were installed with. Of several thresholds it is
 * the one of the Stop hook that speaks to the agent, where there is one: what
 * that hook does is what would change under another.
 */
function gateFlagsOf({ commands, stop }: RegisteredReminders): GateFlags {
  const speaks = stop !== null && stopHookForm(stop) !== "notice";
  const edits = (speaks ? [stop] : commands).flatMap(
    (command) => / --min-edits (\d+)\b/.exec(command)?.[1] ?? [],
  );
  return {
    // Only Codex's PostToolUse command carries the flag, as install writes it.
    whileWorking: commands.some((command) => /\spost-tool-use\s.*--codex\b/s.test(command))
      ? ["--while-working"]
      : [],
    review: commands.some((command) => / --require-review\b/.test(command))
      ? ["--require-review"]
      : [],
    minEdits: edits.slice(0, 1).map((count) => `--min-edits ${count}`),
  };
}

/**
 * The install command that brings the registered hooks up to date and keeps the
 * form and the gates they have: run without them, an install drops them.
 */
function claudeInstallCommand(registered: RegisteredReminders): string {
  const { review, minEdits } = gateFlagsOf(registered);
  const holds = registered.stop !== null && stopHookForm(registered.stop) === "block";
  return ["basou hook install", ...(holds ? ["--block"] : []), ...review, ...minEdits].join(" ");
}

function registeredCodexHooks(hooksFile: unknown): RegisteredReminders {
  const others = [findBasouCodexPromptHook(hooksFile), findBasouCodexToolHook(hooksFile)];
  return {
    commands: [...findBasouCodexStopHooks(hooksFile), ...others].flatMap((hook) =>
      hook === null ? [] : [hook.command],
    ),
    stop: codexStopHookOf(hooksFile)?.command ?? null,
  };
}

/** {@link claudeInstallCommand} for Codex, where no form that is installed holds a turn. */
function codexStopInstallCommand(hooksFile: unknown): string {
  const { whileWorking, review, minEdits } = gateFlagsOf(registeredCodexHooks(hooksFile));
  return ["basou hook install codex --stop", ...whileWorking, ...review, ...minEdits].join(" ");
}

/** `install` with the options this run was given, and those to `keep` besides. */
function installAgain(
  install: string,
  options: HookInstallOptions,
  keep: GateFlags = { whileWorking: [], review: [], minEdits: [] },
): string {
  return [
    install,
    ...(options.whileWorking === true ? ["--while-working"] : keep.whileWorking),
    ...(options.requireReview === true ? ["--require-review"] : keep.review),
    ...(options.minEdits !== undefined ? [`--min-edits ${options.minEdits}`] : keep.minEdits),
    ...(options.noSessionStart === true ? ["--no-session-start"] : []),
  ].join(" ");
}

/** What an install took away because it was not told to keep it, if anything. */
function describeDroppedGates(
  before: RegisteredReminders,
  options: HookInstallOptions,
  install: string,
): string[] {
  const had = gateFlagsOf(before);
  const dropped = [
    ...(options.whileWorking === true ? [] : had.whileWorking),
    ...(options.requireReview === true ? [] : had.review),
    ...(options.minEdits !== undefined ? [] : had.minEdits),
  ];
  if (dropped.length === 0) return [];
  return [
    `note: the hooks registered before had ${dropped.join(" and ")}, which this install was not given. Run '${installAgain(install, options, had)}' to have that too.`,
  ];
}

type SessionStartInstallOutcome =
  | { kind: "skipped" }
  | { kind: "malformed" }
  | {
      kind: "done";
      action: "installed" | "updated" | "replaced" | "unchanged";
      settings: Record<string, unknown>;
    };

function describeStopInstall(
  action: "installed" | "updated" | "unchanged",
  mode: string,
  dryRun: boolean,
): string {
  if (action === "unchanged") {
    return `The basou Stop hook is already registered (${mode}); no change.`;
  }
  if (dryRun) {
    return `[dry-run] Would ${action === "installed" ? "install" : "update"} the basou Stop hook (${mode}).`;
  }
  return `${action === "installed" ? "Installed" : "Updated"} the basou Stop hook (${mode}).`;
}

/** The two hooks that remind the agent, as an install left them. */
function describeReminderInstall(
  action: "installed" | "updated" | "unchanged" | "removed" | "absent",
  dryRun: boolean,
): string[] {
  const hooks = "the basou PostToolUse and UserPromptSubmit hooks";
  const does =
    "the agent is reminded while it works, and with your next message when it recorded nothing";
  switch (action) {
    case "absent":
      return [];
    case "removed":
      return [
        `${dryRun ? "[dry-run] Would remove" : "Removed"} ${hooks}: a Stop hook that holds the turn reminds the agent by itself.`,
      ];
    case "unchanged":
      return [
        "The basou PostToolUse and UserPromptSubmit hooks are already registered; no change.",
      ];
    case "installed":
      return [`${dryRun ? "[dry-run] Would install" : "Installed"} ${hooks}: ${does}.`];
    case "updated":
      return [`${dryRun ? "[dry-run] Would update" : "Updated"} ${hooks}.`];
  }
}

/**
 * The SessionStart half of an install, in words that say what the hook is FOR
 * when it is new -- the position at session start, and the git baseline
 * without which the session's shell edits are invisible -- and every way the
 * replacement for a hand-registered `basou orient` behaves differently.
 */
function describeSessionStartInstall(
  outcome: SessionStartInstallOutcome,
  dryRun: boolean,
  again: string,
): string {
  if (outcome.kind === "skipped") {
    return "The SessionStart hook was left as it is (--no-session-start).";
  }
  if (outcome.kind === "malformed") {
    return `The basou SessionStart hook was NOT installed: 'hooks.SessionStart' in settings.json is not a list of hook groups. Fix it and re-run '${again}'.`;
  }
  const action = outcome.action;
  if (action === "unchanged") {
    return "The basou SessionStart hook is already registered; no change.";
  }
  const prefix = dryRun ? "[dry-run] Would " : "";
  if (action === "replaced") {
    return `${prefix}${dryRun ? "replace" : "Replaced"} the hand-registered 'basou orient' SessionStart hook with 'basou hook session-start': the same position, plus the baseline the Stop hook measures the session's file changes against. It differs in two ways: it hands over the position only of a workspace registered in ~/.basou/portfolio.yaml, and it does not rewrite .basou/orientation.md at session start.`;
  }
  if (action === "updated") {
    return `${prefix}${dryRun ? "update" : "Updated"} the basou SessionStart hook.`;
  }
  return `${prefix}${dryRun ? "install" : "Installed"} the basou SessionStart hook: each session gets the workspace's position, and the Stop hook can see the files the session changes through the shell.`;
}

/**
 * What the settings still say about SessionStart that a reader should know,
 * after install has done what it may. Two things, both about the position
 * arriving twice, and both said only when it actually can:
 * - a command that runs basou inside something longer, which install does not
 *   rewrite (it would delete what was written around it), next to a hook of
 *   basou's own;
 * - more than one basou entry left under different matchers, which install
 *   does not collapse (it would narrow when the hook fires).
 */
function describeSessionStartLeftovers(settings: unknown): string[] {
  const own = findClaudeSessionStartHooks(settings);
  if (own.length === 0) return [];
  const lines: string[] = [];
  for (const other of findUnrecognizedSessionStart(settings)) {
    lines.push(
      `note: this SessionStart hook runs basou '${other.runs === "orient" ? "orient" : "hook session-start"}' inside a longer command, so it was left as written, and a session may receive the position twice: ${other.command}`,
    );
  }
  if (own.length > 1) {
    const matchers = own.map((o) => o.matcher ?? "(every source)").join(", ");
    lines.push(
      `note: ${own.length} basou SessionStart hooks remain, under different matchers (${matchers}). They were kept so that no session source stops firing; a source that more than one matches receives the position twice. Remove the one you do not want by hand.`,
    );
  }
  return lines;
}

export async function runHookUninstall(options: RawHookInstallOptions): Promise<void> {
  try {
    await doRunHookUninstall(normalizeInstallOptions(options));
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function doRunHookUninstall(options: HookInstallOptions): Promise<void> {
  const settingsPath = options.settings ?? DEFAULT_CLAUDE_SETTINGS_PATH;

  await assertNotSymlink(settingsPath);
  const { raw, parsed } = await readSettings(settingsPath);
  if (raw === null) {
    console.log("No settings.json; nothing to remove.");
    return;
  }
  const stop = removeStopHook(parsed);
  const registered = findClaudeReminderHooks(stop.settings);
  const reminders = removeClaudeReminderHooks(stop.settings);
  const sessionStart = removeClaudeSessionStartHook(reminders.settings);
  if ([stop, reminders, sessionStart].every((removal) => removal.action === "absent")) {
    console.log("No basou hook found in settings.json; nothing removed.");
    return;
  }
  const newBody = `${JSON.stringify(sessionStart.settings, null, 2)}\n`;
  const removedNames = [
    ...(stop.action === "removed" ? ["Stop hook"] : []),
    ...(registered.toolUse !== null ? ["PostToolUse hook"] : []),
    ...(registered.prompt !== null ? ["UserPromptSubmit hook"] : []),
    ...(sessionStart.action === "removed" ? ["SessionStart hook"] : []),
  ];

  if (options.dryRun === true) {
    for (const name of removedNames) {
      console.log(`[dry-run] Would remove the basou ${name} from settings.json.`);
    }
    return;
  }

  const recheck = await readSettings(settingsPath);
  if (recheck.raw !== raw) {
    throw new Error(
      "The settings.json changed during uninstall; aborting so a concurrent edit is not overwritten. Re-run 'basou hook uninstall'.",
    );
  }

  await backupSettingsOnce(settingsPath, raw);
  await writeFileDurable(settingsPath, newBody);
  for (const name of removedNames) {
    console.log(`Removed the basou ${name} from settings.json.`);
  }
}

/**
 * Which of basou's hooks hands a running Claude Code session a protocol update,
 * read as `basou hook status` reads them: the UserPromptSubmit hook, a Stop hook
 * in a form that speaks to the agent, or `null` when neither is registered. With
 * it, the install command that keeps what the registered hooks ask for.
 * Throws when the file cannot be read or is not valid JSON, so a caller that
 * must not fail says it could not tell.
 */
export async function readClaudeUpdateHook(
  settingsPath: string = DEFAULT_CLAUDE_SETTINGS_PATH,
): Promise<{ hook: "UserPromptSubmit" | "Stop" | null; install: string }> {
  const { parsed } = await readSettings(settingsPath);
  const install = claudeInstallCommand(registeredClaudeHooks(parsed));
  if (findClaudeReminderHooks(parsed).prompt !== null) return { hook: "UserPromptSubmit", install };
  const stop = claudeStopHookOf(parsed);
  return { hook: stop !== null && stopHookForm(stop) !== "notice" ? "Stop" : null, install };
}

/**
 * The basou Stop hook that decides what a Claude Code session sees. Each one
 * registered runs, so among several (an install leaves one) it is the one that
 * holds the turn, and then one that speaks to the agent.
 */
function claudeStopHookOf(settings: unknown): string | null {
  const stops = findBasouStopHookCommands(settings);
  for (const form of ["block", "bare"]) {
    const stop = stops.find((command) => stopHookForm(command) === form);
    if (stop !== undefined) return stop;
  }
  return stops[0] ?? null;
}

/** Whether one of basou's Codex hooks is registered, and what Codex makes of it. */
export type CodexHookState =
  | {
      registered: false;
      /** What registers it, keeping the gates of the hooks that are there. */
      install: string;
    }
  | { registered: true; trust: CodexHookTrust };

/**
 * Whether basou's UserPromptSubmit hook, the one that hands a Codex session what
 * it owes, is registered in the Codex hooks.json, and whether Codex has trusted
 * it, read as `basou hook status codex` reads them. Throws when hooks.json
 * cannot be read or is not valid JSON, so a caller that must not fail says it
 * could not tell.
 */
export async function readCodexPromptHookState(
  hooksPath: string = DEFAULT_CODEX_HOOKS_PATH,
  configPath?: string,
): Promise<CodexHookState> {
  const { parsed } = await readHooksFile(hooksPath);
  const prompt = findBasouCodexPromptHook(parsed);
  if (prompt === null) return { registered: false, install: codexStopInstallCommand(parsed) };
  return {
    registered: true,
    trust: await codexHookTrustFor(hooksPath, prompt, configPath, "user_prompt_submit"),
  };
}

/**
 * The same for a Stop hook in the form that holds the turn (`--block`), which
 * hands a Codex session what it owes by itself. Any other form, which reaches no
 * Codex agent, reports as not registered.
 */
export async function readCodexBlockingStopHookState(
  hooksPath: string = DEFAULT_CODEX_HOOKS_PATH,
  configPath?: string,
): Promise<CodexHookState> {
  const { parsed } = await readHooksFile(hooksPath);
  const stop = codexStopHookOf(parsed);
  if (stop === null || stopHookForm(stop.command) !== "block") {
    return { registered: false, install: codexStopInstallCommand(parsed) };
  }
  return { registered: true, trust: await codexHookTrustFor(hooksPath, stop, configPath, "stop") };
}

export async function runHookStatus(options: RawHookInstallOptions): Promise<void> {
  try {
    await doRunHookStatus(normalizeInstallOptions(options));
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function doRunHookStatus(options: HookInstallOptions): Promise<void> {
  const settingsPath = options.settings ?? DEFAULT_CLAUDE_SETTINGS_PATH;
  const { parsed } = await readSettings(settingsPath);
  const command = claudeStopHookOf(parsed);
  const form = command === null ? null : stopHookForm(command);
  const install = claudeInstallCommand(registeredClaudeHooks(parsed));
  if (command === null || form === null) {
    console.log(`basou Stop hook: not registered. Run '${install}' to register it.`);
  } else {
    console.log(
      `basou Stop hook: registered, ${describeHookMode(form, / --require-review\b/.test(command))}.`,
    );
    if (form === "bare") {
      console.log(
        `In this form the agent writes one more message after its answer. Run '${install}' to be reminded without that.`,
      );
    }
    const count = findBasouStopHookCommands(parsed).length;
    if (count > 1) {
      console.log(
        `${count} basou Stop hooks are registered there, and Claude Code runs each. '${install}' leaves one.`,
      );
    }
    await reportHookEntryBuild(command);
  }
  reportReminderStatus(form, findClaudeReminderHooks(parsed), install);
  reportSessionStartStatus(parsed, install);
}

/**
 * The two hooks that remind the agent. Beside a Stop hook that speaks to the
 * agent itself they are not missing; beside the notice they are, since it says
 * that the next message brings the reminder.
 */
function reportReminderStatus(
  stop: StopHookForm | null,
  reminders: { toolUse: string | null; prompt: string | null },
  install: string,
): void {
  const parts = [
    { name: "PostToolUse", command: reminders.toolUse, does: "reminds the agent while it works" },
    {
      name: "UserPromptSubmit",
      command: reminders.prompt,
      does: "reminds the agent with your next message when it recorded nothing",
    },
  ];
  for (const { name, command, does } of parts) {
    if (command !== null) {
      const gates = describeHookGates(/ --require-review\b/.test(command));
      console.log(`basou ${name} hook: registered, ${does} (${gates}).`);
    } else if (stop === "block" || stop === "bare") {
      console.log(`basou ${name} hook: not registered; the Stop hook reminds the agent instead.`);
    } else {
      console.log(
        `basou ${name} hook: not registered. Run '${install}' to register it: it ${does}.`,
      );
    }
  }
}

/**
 * The SessionStart half of `hook status`. Its absence has a consequence the
 * operator cannot see from anywhere else — the Stop hook keeps running, but
 * with no baseline it records nothing about the files a session changes
 * through the shell — so each state says what it means, not only what it is.
 */
function reportSessionStartStatus(parsed: unknown, install: string): void {
  if (isClaudeSessionStartMalformed(parsed)) {
    console.log(
      "basou SessionStart hook: cannot tell -- 'hooks.SessionStart' in settings.json is not a list of hook groups.",
    );
    return;
  }
  const own = findClaudeSessionStartHooks(parsed);
  const others = findUnrecognizedSessionStart(parsed);
  // The hook that does the work is reported first: a `hook session-start`
  // entry records the baseline whatever else sits beside it.
  for (const hook of own.filter((o) => o.kind === "session-start")) {
    console.log(`basou SessionStart hook: registered, fires ${describeFiring(hook.matcher)}.`);
  }
  for (const hook of own.filter((o) => o.kind === "orient")) {
    console.log(
      `basou SessionStart hook: 'basou orient' registered by hand, fires ${describeFiring(hook.matcher)}. It delivers the position but records no git baseline, so the files a session changes through the shell are not observed; '${install}' replaces it with 'basou hook session-start'.`,
    );
  }
  if (own.length === 0) {
    if (others.length === 0) {
      console.log(
        `basou SessionStart hook: not registered. Sessions get no position at start, and the files a session changes through the shell are not observed. Run '${install}' to register it.`,
      );
    }
    for (const other of others) {
      console.log(
        other.runs === "orient"
          ? `basou SessionStart hook: not registered by basou. A SessionStart hook runs 'basou orient' inside a longer command, so sessions may get the position, but no git baseline is recorded: ${other.command}`
          : `basou SessionStart hook: not registered by basou. A SessionStart hook runs 'basou hook session-start' inside a longer command, which basou leaves as written: ${other.command}`,
      );
    }
  }
  for (const line of describeSessionStartLeftovers(parsed)) console.log(line);
}

function describeFiring(matcher: string | undefined): string {
  return matcher === undefined || matcher === "" || matcher === "*"
    ? "on every session source"
    : `on ${matcher}`;
}

/**
 * Say which BUILD the registered hook will actually execute.
 *
 * The hook runs a node entry path, not the `basou` on `PATH`, and the wrapper
 * it carries (`2>/dev/null || true`) is deliberately fail-open so a broken or
 * stale entry never blocks a turn. That silence is the right default for every
 * turn and the wrong one for the moment somebody asks whether their hook is
 * current -- which is what this command is for. So the question is answered
 * here, where it was asked, and nowhere that costs a session-start byte.
 *
 * The build is obtained by ASKING the entry (`--version`), not by reading a
 * path or a timestamp: the entry is the only thing that knows what it is.
 */
async function reportHookEntryBuild(command: string): Promise<void> {
  // Both halves are printed, always. The question behind the question is "is
  // my hook current", and the two builds are ALLOWED to differ -- the hook
  // often runs a source build while `basou` on PATH is the npm global -- so
  // this makes no verdict. It just stops asking the reader to run a second
  // command and hold the first answer in their head.
  console.log(`  this basou is: ${BASOU_VERSION_LINE}`);

  const entry = extractHookEntryPath(command);
  if (entry === undefined) {
    // The alias form (`basou hook stop`) is a registration shape basou itself
    // recognizes, and no path can be read out of it. Saying so is the point:
    // a silent return here prints output identical to a healthy hook's, which
    // is precisely the false reassurance this command exists to remove.
    console.log(
      "  runs: (registered by alias, not by path) — which build that resolves to depends on the hook's PATH, so this cannot tell you.",
    );
    return;
  }

  try {
    const { stdout } = await execFileAsync(process.execPath, [entry, "--version"], {
      timeout: 10_000,
    });
    const reported = stdout.trim();
    console.log(`  the hook runs: ${entry}`);
    console.log(`  that build is: ${reported}`);
    if (!reported.includes("(build ")) {
      console.log(
        "  note: that build predates build stamping, so what it reports is its package.json rather than itself — it cannot tell you which build it is. Update it (rebuild a source checkout, or reinstall the package) to find out.",
      );
    }
  } catch {
    console.log(`  the hook runs: ${entry}`);
    console.log(
      "  that build is: could not be executed — the hook's wrapper fails open, so it is silently doing nothing.",
    );
  }
}

/**
 * Split a registered hook command the way a POSIX shell would, honouring
 * single and double quotes. Returns `undefined` for input the shell itself
 * would reject (an unterminated quote), because a command that cannot be
 * parsed is one this must not pretend to understand.
 */
function tokenizeShellCommand(command: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | undefined;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else if (ch === "\\" && i + 1 < command.length) current += command[++i] as string;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[++i] as string;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) tokens.push(current);
      current = "";
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (quote !== undefined) return undefined;
  if (started) tokens.push(current);
  return tokens;
}

/**
 * Pull the node entry path out of the registered hook command.
 *
 * This tokenizes rather than pattern-matches, because the shapes basou itself
 * accepts as a registration are wider than the one it writes: a quoted path
 * (either quote), an `ENV=1` prefix, node flags before the entry, an absolute
 * interpreter. A regex over the raw string got each of those wrong in a way
 * that produced a CONFIDENT and false report -- `node --enable-source-maps
 * '<entry>' hook stop` yielded `--enable-source-maps`, which this then executed
 * with `--version` and printed node's own version as "the build", followed by
 * advice to rebuild.
 *
 * `undefined` means "cannot tell", and the caller must say so. The alias form
 * (`basou hook stop`) lands here by design: there is no path in it, and which
 * build it resolves to depends on the hook's PATH.
 */
function extractHookEntryPath(command: string): string | undefined {
  const tokens = tokenizeShellCommand(command);
  if (tokens === undefined) return undefined;

  let index = 0;
  // Environment assignments precede the command word.
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] as string)) index++;

  const interpreter = tokens[index];
  if (interpreter === undefined) return undefined;
  // Only a node invocation carries an entry path as an argument. Anything else
  // (the `basou` alias, a wrapper script) has no path to read.
  const base = interpreter.replace(/\\/g, "/").split("/").pop() ?? "";
  if (base !== "node" && base !== "node.exe") return undefined;
  index++;

  // Node's own flags come before the script.
  while (index < tokens.length && (tokens[index] as string).startsWith("-")) index++;

  const entry = tokens[index];
  return entry === undefined || entry === "" ? undefined : entry;
}

/** Which form of `basou hook stop` a command registers; `bare` has neither flag. */
type StopHookForm = "block" | "notice" | "bare";

function stopHookForm(command: string): StopHookForm {
  if (/ --block\b/.test(command)) return "block";
  return / --notice\b/.test(command) ? "notice" : "bare";
}

/**
 * Human-readable description of an installed Claude Code Stop hook: its form,
 * and which gates are active (capture is always on; review is added by
 * `--require-review`).
 */
function describeHookMode(form: StopHookForm, review: boolean): string {
  const does: Record<StopHookForm, string> = {
    block: "blocking (opt-in enforcement)",
    notice: "shows you one line and holds no turn",
    bare: "advisory (hands the agent a message when its turn ends)",
  };
  return `${does[form]}, ${describeHookGates(review)}`;
}

/** Which reminders a hook gives: capture always, review when opted in. */
function describeHookGates(review: boolean): string {
  return review ? "capture + review" : "capture";
}

// --- codex: SessionStart hook install / uninstall / status ------------------
//
// The Codex twin of the Claude Stop hook management above, against
// `~/.codex/hooks.json`. Same safety posture: parse, apply a pure transform from
// core that touches only basou's entry, write back durably with a one-time
// backup and an optimistic-concurrency recheck.

/**
 * Codex's user-global AGENTS.md — the face a basou of 0.39 or before rendered
 * the orientation into. Retiring the writer did not remove what it wrote, so
 * `hook install codex` and `hook status codex` look for a leftover block and
 * name the command that removes it.
 */
export const DEFAULT_CODEX_FACE_PATH = join(homedir(), ".codex", "AGENTS.md");

const LEFTOVER_FACE_NOTE = (label: string): string =>
  `${label} still carries an orientation block rendered by an earlier basou (0.39 or before); every Codex session on this machine reads it. \`basou channel clear codex\` removes it.`;

/** Whether the face still holds a BASOU:ORIENTATION block (well-formed or not). Never throws. */
async function faceHasLeftoverOrientationBlock(facePath: string): Promise<boolean> {
  try {
    const existing = await readMarkdownFile(facePath);
    if (existing === null) return false;
    const section = parseMarkers(existing, { start: ORIENTATION_START, end: ORIENTATION_END });
    return section.kind !== "no_markers";
  } catch {
    return false;
  }
}

/** Canonical location of the Codex user-global hooks file. */
export const DEFAULT_CODEX_HOOKS_PATH = join(homedir(), ".codex", "hooks.json");

/** Canonical location of the Codex user config, where hook trust is recorded. */
export const DEFAULT_CODEX_CONFIG_PATH = join(homedir(), ".codex", "config.toml");

/** Read hooks.json: `{ raw, parsed }`. Absent or empty => raw null; invalid JSON => throws. */
async function readHooksFile(path: string): Promise<{ raw: string | null; parsed: unknown }> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error: unknown) {
    if (error instanceof Error && (error as { code?: string }).code === "ENOENT") {
      return { raw: null, parsed: undefined };
    }
    throw error;
  }
  if (raw.trim().length === 0) return { raw, parsed: undefined };
  try {
    return { raw, parsed: JSON.parse(raw) };
  } catch (error: unknown) {
    throw new Error("The Codex hooks.json is not valid JSON. Fix it (or remove it) and retry.", {
      cause: error,
    });
  }
}

/**
 * What the operator must still do after an install: Codex trusts hooks by hash
 * and skips a new or changed one until reviewed. Said on every install and on
 * `status`, because non-interactive `codex exec` skips silently and the desktop
 * app has been reported not to prompt.
 */
const CODEX_TRUST_NOTE =
  "Codex reviews a new or changed hook once before running it: start `codex` in a terminal and trust it when asked (desktop app: Settings -> Hooks). Until then the hook is skipped silently.";

/** What `status` says about a Codex Stop hook that basou 1.8 or 1.9 registered. */
const CODEX_BLOCKING_NOTE = (install: string): string =>
  `A held turn ends in one more message, and the Codex desktop app shows that message in place of the answer you asked for. '${install}' registers the form that does not hold the turn.`;

/**
 * The basou Stop hook that decides what a Codex session sees. Codex runs every
 * one registered, so among several (an install leaves one) it is the one that
 * holds the turn.
 */
function codexStopHookOf(hooksFile: unknown): SessionStartHookLocation | null {
  const stops = findBasouCodexStopHooks(hooksFile);
  return stops.find((stop) => stopHookForm(stop.command) === "block") ?? stops[0] ?? null;
}

/** What `status` says each form does in a Codex session. */
const CODEX_STOP_HOOK_DOES = {
  block: "holds the turn to remind the agent (--block)",
  notice:
    "shows you one line when a turn that changed a file, had a free-form answer or shipped ends with something owed and not recorded",
  bare: "registered without --notice, so nothing it says reaches a Codex session",
};

export async function runCodexHookInstall(
  options: RawHookInstallOptions,
  ctx: HookInstallContext = {},
): Promise<void> {
  try {
    await doRunCodexHookInstall(normalizeInstallOptions(options), ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function doRunCodexHookInstall(
  options: HookInstallOptions,
  ctx: HookInstallContext = {},
): Promise<void> {
  const hooksPath = options.hooks ?? DEFAULT_CODEX_HOOKS_PATH;
  const cliEntry = (ctx.resolveCliEntry ?? resolveCliEntry)();
  const command = buildSessionStartHookCommand({ cliEntry });
  if (options.whileWorking === true && options.stop !== true) {
    throw new Error(
      "--while-working adds to what --stop registers. Run 'basou hook install codex --stop --while-working'.",
    );
  }
  if (options.block === true) {
    // Said, not refused: 1.x accepts the flag here and exits 0.
    console.error(
      "Note: --block has no effect for codex. What 'basou hook install codex --stop' registers never holds a turn.",
    );
  }

  await assertNotSymlink(hooksPath);
  const { raw, parsed } = await readHooksFile(hooksPath);
  const sessionStart = upsertSessionStartHook(parsed, command);
  // The Stop hook and the UserPromptSubmit hook only when asked, and always
  // both: the first shows the user a notice, the second reminds the agent. The
  // PostToolUse hook only when asked for besides: it reaches sessions the two do
  // not, so --stop alone registers what it always did, and takes that one away.
  // Without --stop the install is what it has always been, and any of them
  // already there is left as it is. Never with --block, whatever the flags say:
  // a held Codex turn ends in a message that takes the answer's place. A Stop
  // hook registered with it is rewritten, which Codex asks to review again.
  const gates = {
    cliEntry,
    ...(options.requireReview === true ? { requireReview: true } : {}),
    ...(options.minEdits !== undefined ? { minEdits: options.minEdits } : {}),
  };
  const stop =
    options.stop === true
      ? upsertCodexStopHook(
          sessionStart.hooksFile,
          buildStopHookCommand({ ...gates, notice: true }),
        )
      : null;
  const prompt =
    stop !== null
      ? upsertCodexPromptHook(stop.hooksFile, buildCodexPromptHookCommand(gates))
      : null;
  const tool =
    prompt === null
      ? null
      : options.whileWorking === true
        ? upsertCodexToolHook(prompt.hooksFile, buildCodexToolHookCommand(gates))
        : removeCodexToolHook(prompt.hooksFile);
  const hooksFile = tool?.hooksFile ?? sessionStart.hooksFile;
  const newBody = `${JSON.stringify(hooksFile, null, 2)}\n`;
  const parts: CodexInstallPart[] = [{ name: "SessionStart hook", action: sessionStart.action }];
  if (stop !== null && prompt !== null && tool !== null) {
    const mode = describeHookGates(options.requireReview === true);
    parts.push({ name: "Stop hook", action: stop.action, mode });
    parts.push({ name: "UserPromptSubmit hook", action: prompt.action, mode });
    if (tool.action !== "absent") {
      parts.push({ name: "PostToolUse hook", action: tool.action, mode });
    }
  }
  const install = `basou hook install codex${stop === null ? "" : " --stop"}`;
  const dropped =
    stop === null ? [] : describeDroppedGates(registeredCodexHooks(parsed), options, install);

  // `unchanged` means the installed handler already carries the canonical
  // fields — Codex's trust hash is unaffected — so nothing is written even when
  // the file's formatting differs from what basou would emit: a reformat would
  // take a backup and announce an update the operator would then be told to
  // re-trust, for a hook Codex still trusts.
  if (parts.every((part) => part.action === "unchanged") || (raw !== null && newBody === raw)) {
    for (const part of parts) console.log(describeCodexInstallPart(part, "unchanged", hooksPath));
    await reportCodexHookState(hooksPath, hooksFile, options);
    return;
  }
  if (options.dryRun === true) {
    for (const part of parts) console.log(describeCodexInstallPart(part, "dry-run", hooksPath));
    for (const line of dropped) console.log(line);
    return;
  }

  const recheck = await readHooksFile(hooksPath);
  if (recheck.raw !== raw) {
    throw new Error(
      `The hooks.json changed during install; aborting so a concurrent edit is not overwritten. Re-run '${stop === null ? install : installAgain(install, options)}'.`,
    );
  }
  await backupSettingsOnce(hooksPath, raw);
  await writeFileDurable(hooksPath, newBody);
  for (const part of parts) console.log(describeCodexInstallPart(part, "written", hooksPath));
  for (const line of dropped) console.log(line);
  await reportCodexHookState(hooksPath, hooksFile, options);
}

/** One handler a Codex install registers, and what the install did to it. */
type CodexInstallPart = {
  name: "SessionStart hook" | "Stop hook" | "UserPromptSubmit hook" | "PostToolUse hook";
  action: "installed" | "updated" | "unchanged" | "removed";
  /** For the hooks --stop registers, the gates they apply. */
  mode?: string;
};

/**
 * The line a Codex install prints for one handler. `phase` is `unchanged`
 * when nothing is written at all, `dry-run` for a preview, `written` after the
 * write.
 */
function describeCodexInstallPart(
  part: CodexInstallPart,
  phase: "unchanged" | "dry-run" | "written",
  hooksPath: string,
): string {
  const mode = part.mode !== undefined ? ` (${part.mode})` : "";
  if (phase === "unchanged" || part.action === "unchanged") {
    return `The basou Codex ${part.name} is already registered${mode}; no change.`;
  }
  if (part.action === "removed") {
    return `${phase === "dry-run" ? "[dry-run] Would remove" : "Removed"} the basou Codex ${part.name} from ${hooksPath}.`;
  }
  if (phase === "dry-run") {
    return `[dry-run] Would ${part.action === "installed" ? "install" : "update"} the basou Codex ${part.name}${mode} in ${hooksPath}.`;
  }
  return `${part.action === "installed" ? "Installed" : "Updated"} the basou Codex ${part.name}${mode} in ${hooksPath}.`;
}

/**
 * What the operator needs to know right after an install or on `status`: has
 * Codex trusted each exact handler yet (a new or changed hook is skipped until
 * reviewed, silently under non-interactive `codex exec`), and does the
 * user-global face still carry a block an earlier basou left there.
 */
async function reportCodexHookState(
  hooksPath: string,
  hooksFile: unknown,
  options: HookInstallOptions,
): Promise<void> {
  let reviewPending = false;
  const registered = [
    ["", findBasouSessionStartHook(hooksFile), "session_start"],
    [" (Stop hook)", codexStopHookOf(hooksFile), "stop"],
    [" (UserPromptSubmit hook)", findBasouCodexPromptHook(hooksFile), "user_prompt_submit"],
    [" (PostToolUse hook)", findBasouCodexToolHook(hooksFile), "post_tool_use"],
  ] as const;
  for (const [name, hook, eventKey] of registered) {
    if (hook === null) continue;
    const trust = await codexHookTrustFor(hooksPath, hook, options.codexConfig, eventKey);
    console.log(`Codex trust${name}: ${describeCodexHookTrust(trust)}.`);
    if (trust.status === "untrusted" || trust.status === "modified") reviewPending = true;
  }
  if (reviewPending) console.log(CODEX_TRUST_NOTE);
  const facePath = options.codexFace ?? DEFAULT_CODEX_FACE_PATH;
  if (await faceHasLeftoverOrientationBlock(facePath)) {
    console.log(LEFTOVER_FACE_NOTE(options.codexFace ?? "~/.codex/AGENTS.md"));
  }
}

export async function runCodexHookUninstall(options: RawHookInstallOptions): Promise<void> {
  try {
    await doRunCodexHookUninstall(normalizeInstallOptions(options));
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function doRunCodexHookUninstall(options: HookInstallOptions): Promise<void> {
  const hooksPath = options.hooks ?? DEFAULT_CODEX_HOOKS_PATH;

  await assertNotSymlink(hooksPath);
  const { raw, parsed } = await readHooksFile(hooksPath);
  if (raw === null) {
    console.log("No hooks.json; nothing to remove.");
    return;
  }
  const sessionStart = removeSessionStartHook(parsed);
  const stop = removeCodexStopHook(sessionStart.hooksFile);
  const prompt = removeCodexPromptHook(stop.hooksFile);
  const tool = removeCodexToolHook(prompt.hooksFile);
  const removedNames = [
    ...(sessionStart.action === "removed" ? ["SessionStart hook"] : []),
    ...(stop.action === "removed" ? ["Stop hook"] : []),
    ...(prompt.action === "removed" ? ["UserPromptSubmit hook"] : []),
    ...(tool.action === "removed" ? ["PostToolUse hook"] : []),
  ];
  if (removedNames.length === 0) {
    console.log(
      "No basou Codex SessionStart hook, Stop hook, UserPromptSubmit hook or PostToolUse hook found; nothing removed.",
    );
    return;
  }
  const newBody = `${JSON.stringify(tool.hooksFile, null, 2)}\n`;

  if (options.dryRun === true) {
    for (const name of removedNames) {
      console.log(`[dry-run] Would remove the basou Codex ${name} from hooks.json.`);
    }
    return;
  }
  const recheck = await readHooksFile(hooksPath);
  if (recheck.raw !== raw) {
    throw new Error(
      "The hooks.json changed during uninstall; aborting so a concurrent edit is not overwritten. Re-run 'basou hook uninstall codex'.",
    );
  }
  await backupSettingsOnce(hooksPath, raw);
  await writeFileDurable(hooksPath, newBody);
  for (const name of removedNames) {
    console.log(`Removed the basou Codex ${name} from hooks.json.`);
  }
}

export async function runCodexHookStatus(options: RawHookInstallOptions): Promise<void> {
  try {
    await doRunCodexHookStatus(normalizeInstallOptions(options));
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function doRunCodexHookStatus(options: HookInstallOptions): Promise<void> {
  const hooksPath = options.hooks ?? DEFAULT_CODEX_HOOKS_PATH;
  const { parsed } = await readHooksFile(hooksPath);
  const location = findBasouSessionStartHook(parsed);
  if (location === null) {
    console.log(
      "basou Codex SessionStart hook: not registered. Run 'basou hook install codex' to register it.",
    );
  } else {
    const matcher = location.matcher ?? "(every source)";
    console.log(
      `basou Codex SessionStart hook: registered in ${hooksPath} (matcher: ${matcher}); hands over a position only in workspaces registered in ~/.basou/portfolio.yaml.`,
    );
    // The Codex handler carries the same fail-open wrapper as the Claude Stop
    // hook and the same silence, and it is the more consequential of the two:
    // this is the channel where a build too old to parse a newer event drops it
    // line by line. Whatever the Stop hook is asked, ask this one too.
    await reportHookEntryBuild(location.command);
  }
  const stop = codexStopHookOf(parsed);
  const prompt = findBasouCodexPromptHook(parsed);
  const tool = findBasouCodexToolHook(parsed);
  const offerToolHook = (install: string): void =>
    console.log(
      `basou Codex PostToolUse hook: not registered (optional). '${install.replace("--stop", "--stop --while-working")}' registers it, to remind the agent while it works, in a session that another one drives too, and to record what Codex's sandbox kept a command from recording.`,
    );
  if (stop === null && prompt === null && tool === null) {
    console.log(
      "basou Codex Stop hook and UserPromptSubmit hook: not registered (optional). 'basou hook install codex --stop' registers them, to remind a Codex session to record its decisions and next step.",
    );
    offerToolHook("basou hook install codex --stop");
  } else {
    const install = codexStopInstallCommand(parsed);
    const describe = (name: string, command: string | undefined, does: string): string =>
      command === undefined
        ? `basou Codex ${name}: not registered. '${install}' registers it.`
        : `basou Codex ${name}: registered in ${hooksPath}, ${describeHookGates(/ --require-review\b/.test(command))}; ${does}, only in workspaces registered in ~/.basou/portfolio.yaml.`;
    const form = stopHookForm(stop?.command ?? "");
    console.log(describe("Stop hook", stop?.command, CODEX_STOP_HOOK_DOES[form]));
    if (form === "block") console.log(CODEX_BLOCKING_NOTE(install));
    if (stop !== null && form === "bare") {
      console.log(`'${install}' registers it with --notice.`);
    }
    const count = findBasouCodexStopHooks(parsed).length;
    if (count > 1) {
      console.log(
        `${count} basou Stop hooks are registered there, and Codex runs each. '${install}' leaves one.`,
      );
    }
    console.log(
      describe(
        "UserPromptSubmit hook",
        prompt?.command,
        "hands the agent the reminder with your next message",
      ),
    );
    if (tool === null) {
      offerToolHook(install);
    } else {
      console.log(
        describe(
          "PostToolUse hook",
          tool.command,
          "reminds the agent while it works, and records what Codex's sandbox kept a command from recording",
        ),
      );
      if (upsertCodexToolHook(parsed, tool.command).action !== "unchanged") {
        console.log(
          `Its entry is not as basou writes it, so Codex may run it after other tools, or more than once. '${install}' puts it right.`,
        );
      }
    }
  }
  if (hasClaudeToolHook(parsed)) {
    console.log(
      `${hooksPath} also holds basou's PostToolUse hook for Claude Code. It does nothing in a Codex session, and basou leaves it as it is.`,
    );
  }
  await reportCodexHookState(hooksPath, parsed, options);
}

/**
 * Codex's own verdict on an installed handler, read from `config.toml` and
 * compared against the hash Codex would compute for what is in hooks.json.
 * `eventKey` is the event's key in Codex's trust record: `session_start` for
 * the SessionStart hook, `stop` for the Stop hook, `user_prompt_submit` for the
 * UserPromptSubmit hook, `post_tool_use` for the PostToolUse hook.
 * Never throws: an unreadable config or a handler shape the hash cannot cover
 * reports `unknown` with the reason.
 */
export async function codexHookTrustFor(
  hooksPath: string,
  location: {
    groupIndex: number;
    handlerIndex: number;
    matcher: string | undefined;
    handler: Record<string, unknown>;
  },
  configPath: string | undefined,
  eventKey: "session_start" | "stop" | "user_prompt_submit" | "post_tool_use" = "session_start",
): Promise<ReturnType<typeof judgeCodexHookTrust>> {
  const fields = commandHandlerFields(location.handler);
  if (fields === null)
    return { status: "unknown", detail: "the installed handler is not a command hook" };
  let configToml: string;
  try {
    configToml = await readFile(configPath ?? DEFAULT_CODEX_CONFIG_PATH, "utf8");
  } catch (error: unknown) {
    if (error instanceof Error && (error as { code?: string }).code === "ENOENT") {
      return { status: "untrusted" }; // no config at all => Codex has recorded no trust
    }
    return {
      status: "unknown",
      detail: `could not read ${configPath ?? DEFAULT_CODEX_CONFIG_PATH}`,
    };
  }
  const key = codexHookStateKey(hooksPath, eventKey, location.groupIndex, location.handlerIndex);
  const state = readCodexHookState(configToml, key);
  const current = computeCodexHookIdentityHash({
    eventKey,
    matcher: location.matcher,
    handler: fields,
  });
  return judgeCodexHookTrust(state, current);
}
