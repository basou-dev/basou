import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  carryForwardProtocolStamp,
  type MarkerSection,
  ORIENTATION_END,
  ORIENTATION_START,
  PROTOCOL_END,
  PROTOCOL_START,
  type ProtocolStamp,
  parseMarkers,
  parseProtocolStamp,
  protocolBlockHash,
  protocolUpdateToken,
  readBackProtocolSections,
  readMarkdownFile,
  renderProtocolStamp,
  unstampedProtocolSectionsFrom,
} from "@basou/core";
import type { Command } from "commander";
import { describeCodexHookTrust } from "../lib/codex-hook-trust.js";
import {
  assertNoMarkerLine,
  CODEX_TARGET_PATH,
  removeMarkerBlock,
  syncMarkerBlock,
} from "../lib/context-channel.js";
import { assertNotSymlink } from "../lib/durable-write.js";
import { isVerbose, renderCliError } from "../lib/error-render.js";
import {
  findForeignWorkspaceNames,
  protocolForeignWorkspaceWarning,
  warnIfRegistryIgnored,
} from "../lib/foreign-workspace-warn.js";
import {
  type BlockReading,
  discardsEdit,
  editedCopyContent,
  editedCopyPath,
  findEditedCopies,
  type KeepResult,
  type KeptCopy,
  keepEditedCopy,
  keptCopyOf,
  readProtocolBlock,
  shownPath,
} from "../lib/protocol-edits.js";
import {
  DEFAULT_PROTOCOLS_CONFIG_PATH,
  DEFAULT_TARGET_PATH,
  loadProtocolsConfig,
  type ProtocolEntry,
} from "../lib/protocols-config.js";
import {
  type CodexHookState,
  readClaudeUpdateHook,
  readCodexBlockingStopHookState,
  readCodexPromptHookState,
} from "./hook.js";

/** Marker pair that delimits the basou-managed protocol block in the target. */
const PROTOCOL_MARKERS = { start: PROTOCOL_START, end: PROTOCOL_END };
/** The retired orientation block's markers (see {@link readProtocolSources}). */
const ORIENTATION_MARKERS = { start: ORIENTATION_START, end: ORIENTATION_END };

/**
 * Note rendered at the top of the managed block so a reader knows not to edit
 * it. Every basou that wrote the block wrote this same line, the ones before
 * the stamp included, so it is also how a block without a stamp is told apart
 * from text someone added.
 */
export const MANAGED_NOTE =
  "<!-- Managed by basou: 'basou protocol sync' regenerates everything between the BASOU:PROTOCOLS markers from ~/.basou/protocols.yaml. Manual edits inside the block are overwritten; edit the source files instead. -->";

export type ProtocolCommonOptions = {
  config?: string;
  /** The tool whose file to write or report (`claude` or `codex`); see {@link ProtocolTool}. */
  tool?: string;
  target?: string;
  verbose?: boolean;
};

export type ProtocolSyncOptions = ProtocolCommonOptions & { dryRun?: boolean };

/** Injection seam for `protocol sync` (tests only; the command passes nothing). */
export type ProtocolSyncContext = {
  /** Override path to the portfolio registry (`~/.basou/portfolio.yaml`). */
  portfolioConfigPath?: string;
};

/** Injection seam for `protocol list` (tests only; the command passes nothing). */
export type ProtocolListContext = {
  /** Override path to the Claude settings file basou's hooks are registered in. */
  claudeSettingsPath?: string;
  /**
   * Override the file a list reads for each tool when no `--target` is given
   * (`--target` names one tool's file and lists that tool only).
   */
  claudeTargetPath?: string;
  codexTargetPath?: string;
  /** Override path to the Codex hooks.json the Codex hooks are registered in. */
  codexHooksPath?: string;
  /** Override path to the Codex config.toml that records whether Codex trusts that hook. */
  codexConfigPath?: string;
};

/**
 * The tools whose user-global instructions file can carry the protocol block.
 * `claude` is the default when the tool is omitted, as it always was.
 */
export type ProtocolTool = "claude" | "codex";

/**
 * One tool's file and how the output names it. The paths are fixed, never read
 * from a config, for the reason `protocols-config` gives: a config-supplied
 * path would let basou append to arbitrary files. `--target` replaces the path
 * of the tool chosen, and exists for tests.
 */
type ProtocolFace = {
  tool: ProtocolTool;
  defaultPath: string;
  /** How a sentence names the file ("the global CLAUDE.md"). */
  label: string;
  /** The file's bare name, for the refusal to remove a malformed block. */
  fileLabel: string;
  /** What `protocol list` puts before "block:" for this tool. */
  listPrefix: string;
};

const FACES: Record<ProtocolTool, ProtocolFace> = {
  claude: {
    tool: "claude",
    defaultPath: DEFAULT_TARGET_PATH,
    label: "the global CLAUDE.md",
    fileLabel: "CLAUDE.md",
    listPrefix: "",
  },
  codex: {
    tool: "codex",
    defaultPath: CODEX_TARGET_PATH,
    label: "the global Codex AGENTS.md",
    fileLabel: "AGENTS.md",
    listPrefix: "Codex ",
  },
};

/** The face of the tool named on the command line. An unknown tool is a usage error. */
function faceOf(tool: string | undefined): ProtocolFace {
  const resolved = tool ?? "claude";
  if (resolved !== "claude" && resolved !== "codex") {
    throw new Error(`Unknown protocol tool '${tool}'. Tools: claude (default), codex.`);
  }
  return FACES[resolved];
}

/** Commander hands the positional separately; the run functions take it in the options. */
function withTool<T extends ProtocolCommonOptions>(tool: string | undefined, opts: T): T {
  return tool === undefined ? opts : { ...opts, tool };
}

/**
 * Wire `basou protocol` (sync / list / unsync) onto `program`. The command
 * renders operator-declared standing protocols into a marker-delimited block
 * inside a tool's user-global instructions file: Claude Code's ~/.claude/CLAUDE.md
 * (the default) or Codex's ~/.codex/AGENTS.md, each read at the start of every
 * session of that tool. It only ever touches the bytes between the
 * BASOU:PROTOCOLS markers; everything else in the file is preserved.
 */
export function registerProtocolCommand(program: Command): void {
  const protocol = program
    .command("protocol")
    .description(
      "Manage the basou-managed standing-protocol block in the global CLAUDE.md and the global Codex AGENTS.md",
    );

  const targetHelp =
    "Override the chosen tool's file (intended for tests); it replaces the path only, and does not choose the tool";

  protocol
    .command("sync [tool]")
    .description(
      "Render declared protocols into a tool's user-global instructions file (creates/updates the block). " +
        "Tool `claude` (default): ~/.claude/CLAUDE.md, which Claude Code auto-loads for every project on the machine. " +
        "Tool `codex`: ~/.codex/AGENTS.md, which Codex reads at the start of every session on the machine. " +
        "Either way what the protocols say is in the context of every workspace's sessions — keep " +
        "workspace-specific facts out of them.",
    )
    .option("--config <path>", "Path to protocols.yaml (default ~/.basou/protocols.yaml)")
    .option("--target <path>", targetHelp)
    .option("--dry-run", "Print what would change without writing")
    .option("-v, --verbose", "Show error causes")
    .action(async (tool: string | undefined, opts: ProtocolSyncOptions) => {
      await runProtocolSync(withTool(tool, opts));
    });

  protocol
    .command("list [tool]")
    .description(
      "List declared protocols and the block's state: whether it is installed, when its text last " +
        "changed, whether it holds an edit a sync would discard, whether the sources match it, " +
        "and whether running sessions are handed updates. With no tool, report both: `claude` " +
        "(~/.claude/CLAUDE.md) and `codex` (~/.codex/AGENTS.md)",
    )
    .option("--config <path>", "Path to protocols.yaml (default ~/.basou/protocols.yaml)")
    .option("--target <path>", `${targetHelp} (with no tool given, the tool is claude)`)
    .option("-v, --verbose", "Show error causes")
    .action(async (tool: string | undefined, opts: ProtocolCommonOptions) => {
      await runProtocolList(withTool(tool, opts));
    });

  protocol
    .command("unsync [tool]")
    .description(
      "Remove the basou-managed protocol block from a tool's user-global instructions file. " +
        "Tool `claude` (default): ~/.claude/CLAUDE.md. Tool `codex`: ~/.codex/AGENTS.md.",
    )
    .option("--target <path>", targetHelp)
    .option("--dry-run", "Print what would change without writing")
    .option("-v, --verbose", "Show error causes")
    .action(async (tool: string | undefined, opts: ProtocolSyncOptions) => {
      await runProtocolUnsync(withTool(tool, opts));
    });
}

export async function runProtocolSync(options: ProtocolSyncOptions): Promise<void> {
  try {
    await doRunProtocolSync(options);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function runProtocolList(
  options: ProtocolCommonOptions,
  ctx: ProtocolListContext = {},
): Promise<void> {
  try {
    await doRunProtocolList(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function runProtocolUnsync(options: ProtocolSyncOptions): Promise<void> {
  try {
    await doRunProtocolUnsync(options);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

/**
 * Read each protocol source and refuse if a source body contains a marker line
 * (which would corrupt the managed block on the next parse). Returns the
 * entries paired with their file contents, in declared order.
 *
 * `face` is the file the text is about to be written to. Codex's file is also
 * where an earlier basou rendered a workspace's orientation, and `hook install
 * codex` and `hook status codex` take an orientation marker line anywhere in it
 * for that block's leftover, which `channel clear codex` cannot then remove.
 * So a source written there must not hold one of those lines either.
 */
async function readProtocolSources(
  entries: ProtocolEntry[],
  face?: ProtocolFace,
): Promise<{ entry: ProtocolEntry; content: string }[]> {
  const out: { entry: ProtocolEntry; content: string }[] = [];
  for (const entry of entries) {
    let content: string;
    try {
      content = await readFile(entry.source, "utf8");
    } catch (error: unknown) {
      if (error instanceof Error && (error as { code?: string }).code === "ENOENT") {
        throw new Error(
          "A protocol source file does not exist. Check the 'source' paths in ~/.basou/protocols.yaml.",
          { cause: error },
        );
      }
      throw new Error("Failed to read a protocol source file.", { cause: error });
    }
    assertNoMarkerLine(content, PROTOCOL_MARKERS);
    if (face?.tool === "codex") assertNoMarkerLine(content, ORIENTATION_MARKERS);
    out.push({ entry, content });
  }
  return out;
}

/**
 * The rendered protocol text: the declared sources, in order, each under its
 * title. This is the ONLY thing the stamp hashes (in the form it reads back
 * as) and the only thing a delivery carries, so the digest describes exactly
 * the text a session reads.
 */
function buildSections(sources: { entry: ProtocolEntry; content: string }[]): string {
  return sources
    .map(({ entry, content }) => {
      const body = content.replace(/\s+$/, "");
      return entry.title !== undefined ? `## ${entry.title}\n\n${body}` : body;
    })
    .join("\n\n");
}

/**
 * Assemble the inner block body (without the markers): the managed note, the
 * sync stamp, then the rendered protocol text.
 *
 * The stamp records when that text last changed. A session reads this block at
 * start; a hook later compares the stamp against when the session started
 * to tell whether the protocols moved underneath it (see `protocol-stamp` in
 * core). A carried-forward timestamp means a sync that changes nothing renders
 * the same bytes, so the channel still reports "unchanged".
 */
function buildBlock(sections: string, stamp: ProtocolStamp): string {
  return `${MANAGED_NOTE}\n${renderProtocolStamp(stamp)}\n\n${sections}\n`;
}

/**
 * What the block found in the target says about itself (`generated`, as
 * `parseMarkers` returns it), or `null` when it says nothing usable.
 *
 * A block written by a basou older than the stamp carries none, and taking
 * that as "nothing is known" would date the new stamp at the current time —
 * announcing a change to every session running the first time the new basou
 * syncs, when in fact the text they hold is the text they are about to be
 * handed. So an unstamped block is read for its protocol text and reported as
 * a stamp dated at the file's last write, which is the best evidence of when
 * that text was put there. Carry-forward then keeps that date if the text is
 * unchanged, and the upgrade is silent.
 */
async function previousStampOf(generated: string, target: string): Promise<ProtocolStamp | null> {
  const stamp = parseProtocolStamp(generated);
  if (stamp !== null) return stamp;
  const writtenAt = await lastWrittenAt(target);
  if (writtenAt === null) return null;
  return {
    changedAt: writtenAt,
    contentHash: protocolBlockHash(unstampedProtocolSectionsFrom(generated)),
  };
}

/** The target's last-write time as an ISO string, or `null` when unreadable. */
async function lastWrittenAt(target: string): Promise<string | null> {
  try {
    return new Date((await stat(target)).mtimeMs).toISOString();
  } catch {
    return null;
  }
}

/** The block between the markers, when the target holds exactly one well-formed pair. */
function blockOf(section: MarkerSection | null): string | null {
  return section !== null && section.kind === "ok" ? section.generated : null;
}

/**
 * The block found in the target, read for an edit a write would discard, and
 * the copy that write keeps of it (`null` when nothing would be discarded).
 * `renderedNow` is the read-back form of what a sync renders, or `null` for a
 * removal.
 */
function planDiscard(
  target: string,
  generated: string | null,
  renderedNow: string | null,
): { reading: BlockReading; copy: { path: string; content: string } } | null {
  if (generated === null) return null;
  const reading = readProtocolBlock(generated, MANAGED_NOTE);
  if (!discardsEdit(reading, renderedNow)) return null;
  const content = editedCopyContent(generated);
  return { reading, copy: { path: editedCopyPath(target, content), content } };
}

/** Why the block found is one a write would discard, completing "The block ...". */
function discardReason(reading: BlockReading, tense: "present" | "past"): string {
  const has = tense === "present" ? "has" : "had";
  switch (reading.judgement.kind) {
    case "unknown":
      switch (reading.judgement.reason) {
        case "text_above_stamp":
          return `${has} lines above its stamp line that basou does not write`;
        case "stamp_line":
          return `${has} a stamp line that is not as basou wrote it`;
        default:
          return `${tense === "present" ? "carries" : "carried"} no readable stamp, so basou cannot tell whether its text was edited after it was written`;
      }
    default:
      return `${has} text that differs from what basou last wrote (it was edited after the last sync)`;
  }
}

/**
 * The stderr notice of a write that discarded an edit, naming where the copy is
 * and when it was kept (an earlier run may have kept the same block already).
 */
function discardNotice(
  reading: BlockReading,
  kept: KeepResult,
  verb: "replaced" | "removed",
): string {
  const where = kept.created
    ? `The block as it was is kept at ${shownPath(kept.path)} (kept ${kept.keptAt}). `
    : `The same block was already kept at ${shownPath(kept.path)} (kept ${kept.keptAt}). `;
  return (
    `The basou:protocols block ${discardReason(reading, "past")}, and this ${verb === "replaced" ? "sync replaced" : "unsync removed"} it. ` +
    where +
    "To keep a change from it, put the change in the source file and sync again."
  );
}

/**
 * The dry-run line for a write that would discard an edit. `already` is the
 * copy of this very block an earlier run kept, when there is one.
 */
function dryRunDiscardLine(
  reading: BlockReading,
  copyPath: string,
  command: string,
  already: KeptCopy | null,
): string {
  const lead = `[dry-run] The block ${discardReason(reading, "present")}; ${command} would discard it`;
  return already === null
    ? `${lead} and keep the block as it is at ${shownPath(copyPath)}.`
    : `${lead}; the block as it is was already kept at ${shownPath(already.path)} (kept ${already.keptAt}).`;
}

/**
 * The copy a dry run would find already kept for `content`, or `null`. A name
 * held by something else is the real write's to refuse; previewing says
 * nothing about it here.
 */
async function alreadyKept(target: string, content: string): Promise<KeptCopy | null> {
  try {
    return await keptCopyOf(target, content);
  } catch {
    return null;
  }
}

/**
 * Say, on stderr, where every kept copy of an edited block still is, except
 * `except` (the one this run has just named). A copy stays until the operator
 * removes it, and so does the reminder.
 */
async function remindKeptCopies(target: string, except: string | null): Promise<void> {
  const copies = await findEditedCopies(target);
  for (const copy of copies ?? []) {
    if (copy.path === except) continue;
    console.error(
      `A copy of an edited basou:protocols block is still kept at ${shownPath(copy.path)} (kept ${copy.keptAt}). ` +
        "Remove it once its change is in the source file, or when it is no longer needed.",
    );
  }
}

/**
 * Refuse a sync into Codex's file when its folder does not exist, before
 * anything is read or written. Codex creates ~/.codex when it is first set up,
 * so a missing folder means there is no Codex here to read the block; writing
 * would also fail on the folder with an error that names the absolute path.
 */
async function assertCodexFolder(target: string, overridden: boolean): Promise<void> {
  try {
    if ((await stat(dirname(target))).isDirectory()) return;
  } catch (error: unknown) {
    const code = error instanceof Error ? (error as { code?: string }).code : undefined;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw new Error("Failed to read the folder of the Codex AGENTS.md.", { cause: error });
    }
  }
  throw new Error(
    overridden
      ? "The folder of the --target file does not exist; nothing was written."
      : "~/.codex does not exist, so Codex is not set up on this machine; nothing was written.",
  );
}

export async function doRunProtocolSync(
  options: ProtocolSyncOptions,
  ctx: ProtocolSyncContext = {},
): Promise<void> {
  const face = faceOf(options.tool);
  const configPath = options.config ?? DEFAULT_PROTOCOLS_CONFIG_PATH;
  // Absolute once, so a kept copy's path is spelled the same wherever it is
  // derived or compared.
  const target = resolve(options.target ?? face.defaultPath);
  if (face.tool === "codex") await assertCodexFolder(target, options.target !== undefined);

  const entries = await loadProtocolsConfig(configPath);
  const sources = await readProtocolSources(entries, face);
  const sections = buildSections(sources);

  // One read of the target decides everything below -- the previous stamp,
  // whether an edit inside the block is about to be discarded, the copy kept of
  // it -- and the writer is handed that same read: its re-read before writing
  // is checked against it, so nothing is judged from one state of the file and
  // written over another. The symlink refusal comes first, as it always has.
  await assertNotSymlink(target);
  const existing = await readMarkdownFile(target);
  const generated = blockOf(existing === null ? null : parseMarkers(existing, PROTOCOL_MARKERS));
  const discard = planDiscard(target, generated, readBackProtocolSections(sections));
  const stamp = carryForwardProtocolStamp({
    sections,
    previous: generated === null ? null : await previousStampOf(generated, target),
    now: new Date().toISOString(),
    // A session that started after the edit read the edited text; dating the
    // stamp now hands it the synced set once.
    ...(discard !== null ? { discardsEdit: true } : {}),
  });
  const block = buildBlock(sections, stamp);

  // Content check (advisory): this block is the one thing basou still renders
  // into USER-GLOBAL files, and it reads no manifest, so nothing else in the
  // pipeline would notice a standing protocol that names one workspace. The
  // block is written either way — a standing protocol naming a workspace can be
  // exactly what the operator meant — but the warning is printed only once the
  // sync has actually gone through, so a run that failed and wrote nothing does
  // not claim the name reached the file. Under `--dry-run` it still prints:
  // previewing is when the operator wants to hear it.
  const foreign = await findForeignWorkspaceNames({
    text: block,
    configPath: ctx.portfolioConfigPath,
  });

  // The shared channel helper owns the symlink guard, append/replace, backup,
  // and optimistic-concurrency recheck; the install-vs-update verb it returns
  // comes from a parsed marker check, so marker text in the user's prose is not
  // mistaken for an installed block. The copy of a discarded edit is kept after
  // the recheck passes and before anything is written; if it cannot be kept,
  // nothing is written.
  const kept: { result?: KeepResult } = {};
  const result = await syncMarkerBlock({
    target,
    markers: PROTOCOL_MARKERS,
    block,
    existing,
    ...(options.dryRun === true ? { dryRun: true } : {}),
    ...(discard !== null
      ? {
          beforeWrite: async () => {
            kept.result = await keepEditedCopy(target, discard.copy.content);
          },
        }
      : {}),
  });

  if (foreign !== null) console.error(protocolForeignWorkspaceWarning(foreign));
  else {
    await warnIfRegistryIgnored({
      unchecked: "the protocol block was",
      configPath: ctx.portfolioConfigPath,
    });
  }

  if (result.action === "unchanged") {
    console.log(`The basou:protocols block is already up to date (${entries.length} protocol(s)).`);
    await remindKeptCopies(target, null);
    return;
  }

  if (options.dryRun === true) {
    console.log(
      `[dry-run] Would ${result.action === "updated" ? "update" : "install"} the basou:protocols block (${entries.length} protocol(s)).`,
    );
    for (const { entry } of sources) {
      console.log(`  - ${entry.title ?? entry.source}`);
    }
    if (discard !== null) {
      const already = await alreadyKept(target, discard.copy.content);
      console.log(dryRunDiscardLine(discard.reading, discard.copy.path, "this sync", already));
    }
    await remindKeptCopies(target, null);
    return;
  }

  console.log(
    `${result.action === "updated" ? "Updated" : "Installed"} the basou:protocols block in ${face.label} (${entries.length} protocol(s)).`,
  );
  if (discard !== null && kept.result !== undefined) {
    console.error(discardNotice(discard.reading, kept.result, "replaced"));
  }
  await remindKeptCopies(target, kept.result?.path ?? null);
}

/** What the sources render now, in read-back form, or why they could not be read. */
type SourcesReading = { kind: "rendered"; text: string } | { kind: "unreadable"; reason: string };

async function readSourcesForComparison(entries: ProtocolEntry[]): Promise<SourcesReading> {
  try {
    const sources = await readProtocolSources(entries);
    return { kind: "rendered", text: readBackProtocolSections(buildSections(sources)) };
  } catch (error: unknown) {
    return {
      kind: "unreadable",
      reason: error instanceof Error ? error.message : "A protocol source could not be read.",
    };
  }
}

/**
 * The lines `protocol list` prints under an installed block: what the stamp
 * says, whether the text is what basou last wrote, what a sync or an unsync
 * would discard, and whether the sources render the same text.
 */
function describeInstalledBlock(generated: string, sources: SourcesReading): string[] {
  const reading = readProtocolBlock(generated, MANAGED_NOTE);
  const lines: string[] = [];

  if (reading.stamp !== null) {
    lines.push(
      `Stamp: the text last changed ${reading.stamp.changedAt}; delivery token ${protocolUpdateToken(reading.stamp.contentHash)}.`,
    );
  } else {
    lines.push(
      "Stamp: none readable, so running sessions are not handed an update until the next 'basou protocol sync'.",
    );
  }
  if (reading.text.trim().length === 0) {
    lines.push("Text: empty, so there is nothing to hand a session.");
  }

  switch (reading.judgement.kind) {
    case "as_written":
      lines.push("Text: as basou last wrote it.");
      break;
    case "edited":
      lines.push(
        "Text: differs from what basou last wrote (it changed after the last sync), so it is handed to no running session.",
      );
      break;
    case "unknown":
      switch (reading.judgement.reason) {
        case "text_above_stamp":
          lines.push(
            "Text: the block has lines above its stamp line that basou does not write, so basou cannot tell what it last wrote.",
          );
          break;
        case "stamp_line":
          lines.push(
            "Text: the block's stamp line is not as basou wrote it, so basou cannot tell what it last wrote.",
          );
          break;
        default:
          lines.push(
            "Text: basou cannot tell whether it changed after it was written (no readable stamp).",
          );
      }
      break;
  }

  const renderedNow = sources.kind === "rendered" ? sources.text : null;
  if (discardsEdit(reading, null)) {
    if (renderedNow === null) {
      lines.push(
        "An unsync would discard it, and so would a sync unless the source files render the same text; either keeps a copy of the block beside the file.",
      );
    } else if (discardsEdit(reading, renderedNow)) {
      lines.push(
        "A sync or an unsync would discard it, keeping a copy of the block beside the file. To keep a change from it, put the change in the source file first.",
      );
    } else {
      lines.push(
        "A sync keeps that text, since the source files render the same; an unsync would discard it, keeping a copy of the block beside the file.",
      );
    }
  }

  if (sources.kind === "unreadable") {
    lines.push(`Sources: could not be compared with the block. ${sources.reason}`);
  } else if (reading.text === sources.text) {
    lines.push("Sources: the block's text is what they render.");
  } else {
    lines.push(
      "Sources: a sync would change the block's text; until it runs, that change reaches no session.",
    );
  }
  return lines;
}

/** The Claude Code line of `protocol list`: whether running sessions can be handed anything. */
async function describeClaudeUpdateHook(settingsPath: string | undefined): Promise<string> {
  let read: Awaited<ReturnType<typeof readClaudeUpdateHook>>;
  try {
    read = await readClaudeUpdateHook(settingsPath);
  } catch {
    return "Claude Code hooks: could not tell whether one that hands over an update is registered (the Claude settings.json could not be read).";
  }
  const { hook, install } = read;
  if (hook === null) {
    return `UserPromptSubmit hook: not registered, so running sessions are never handed an update. Run '${install}' to register it.`;
  }
  const when = hook === "UserPromptSubmit" ? "with your next message " : "";
  return `${hook} hook: registered, so a running session is handed the block's text ${when}when it changed after the session started.`;
}

/** How far a Codex hook is from being run: trusted, not known, not run, not there. */
function codexRunRank(state: CodexHookState): number {
  if (!state.registered) return 0;
  if (state.trust.status === "trusted") return 3;
  return state.trust.status === "unknown" ? 2 : 1;
}

/**
 * The Codex line of `protocol list`. A Codex session is handed an update with
 * the user's next message, by the UserPromptSubmit hook, or by the Stop hook
 * basou 1.8 and 1.9 registered, holding the turn. Codex runs a hook only once
 * it is trusted, so where both are there the line is about the one it runs, and
 * says whether it does.
 */
async function describeCodexUpdateHook(
  hooksPath: string | undefined,
  configPath: string | undefined,
): Promise<string> {
  let state: CodexHookState;
  let held = false;
  try {
    const prompt = await readCodexPromptHookState(hooksPath, configPath);
    const stop = await readCodexBlockingStopHookState(hooksPath, configPath);
    held = codexRunRank(stop) > codexRunRank(prompt);
    state = held ? stop : prompt;
  } catch {
    return "Codex hooks: could not tell whether one that hands over an update is registered (the Codex hooks.json could not be read).";
  }
  const name = held ? "Stop hook" : "UserPromptSubmit hook";
  const handed = `a running Codex session in a workspace registered in ~/.basou/portfolio.yaml is handed the block's text ${held ? "" : "with your next message "}when it changed after the session started`;
  if (!state.registered) {
    return `Codex UserPromptSubmit hook: not registered, so running Codex sessions are never handed an update. Run '${state.install}' to register it.`;
  }
  switch (state.trust.status) {
    case "trusted":
      return `Codex ${name}: registered and trusted by Codex, so ${handed}.`;
    case "unknown":
      return `Codex ${name}: registered; ${describeCodexHookTrust(state.trust)}, so basou cannot tell whether Codex runs it. While it runs, ${handed}.`;
    default:
      return `Codex ${name}: registered, but ${describeCodexHookTrust(state.trust)}; until Codex runs it, running Codex sessions are never handed an update.`;
  }
}

/**
 * Codex reads AGENTS.override.md instead of AGENTS.md from the same folder
 * when the override has text (an empty or blank one is passed over, and
 * AGENTS.md is read), so while the override has text a Codex session does not
 * read the block in AGENTS.md at its start. A running session is still handed
 * the block's text when it changed, since basou's hook reads AGENTS.md itself.
 * Measured on Codex 0.169.1. `null` when there is nothing to say.
 */
async function codexOverrideNote(target: string): Promise<string | null> {
  const override = join(dirname(target), "AGENTS.override.md");
  let content: string;
  try {
    content = await readFile(override, "utf8");
  } catch (error: unknown) {
    if (error instanceof Error && (error as { code?: string }).code === "ENOENT") return null;
    return `Codex block: ${shownPath(override)} could not be read, so basou cannot tell whether Codex reads it instead of AGENTS.md.`;
  }
  if (content.trim().length === 0) return null;
  return (
    `Codex block: ${shownPath(override)} has text, so Codex reads that file instead of AGENTS.md; ` +
    "while it does, a Codex session does not read the block in AGENTS.md at its start."
  );
}

/**
 * The file a list reads for `face`: `--target` when given (it names one tool),
 * otherwise the tool's fixed path or its test override.
 */
function listTargetOf(
  face: ProtocolFace,
  options: ProtocolCommonOptions,
  ctx: ProtocolListContext,
): string {
  if (options.target !== undefined) return resolve(options.target);
  const override = face.tool === "codex" ? ctx.codexTargetPath : ctx.claudeTargetPath;
  return resolve(override ?? face.defaultPath);
}

export async function doRunProtocolList(
  options: ProtocolCommonOptions,
  ctx: ProtocolListContext = {},
): Promise<void> {
  // A tool or a --target names one file; with neither, both tools are reported.
  // `--target` alone keeps the meaning it always had: claude's file.
  const faces =
    options.tool !== undefined || options.target !== undefined
      ? [faceOf(options.tool)]
      : [FACES.claude, FACES.codex];
  const configPath = options.config ?? DEFAULT_PROTOCOLS_CONFIG_PATH;

  const entries = await loadProtocolsConfig(configPath);

  console.log(`Declared protocols (${entries.length}):`);
  for (const entry of entries) {
    console.log(`  - ${entry.title ?? entry.source}`);
  }

  // The sources are read at most once, and only when a block is installed.
  let sources: Promise<SourcesReading> | undefined;
  const readSources = (): Promise<SourcesReading> => {
    sources ??= readSourcesForComparison(entries);
    return sources;
  };
  for (const face of faces) {
    await listFace(face, listTargetOf(face, options, ctx), readSources, ctx);
  }
}

/**
 * The listed file's content (`null` when it does not exist), or `undefined`
 * when Codex's file could not be read. A failed read of Claude's file throws.
 */
async function readListedFile(
  face: ProtocolFace,
  target: string,
): Promise<{ content: string | null } | undefined> {
  try {
    return { content: await readMarkdownFile(target) };
  } catch (error: unknown) {
    if (face.tool === "claude") throw error;
    return undefined;
  }
}

/**
 * The lines `protocol list` prints for one tool's file. Everything here only
 * reads, and a part that cannot be read is said to be so rather than failing
 * the command: list exits as it always has. Claude's file is the exception it
 * always was: a read that fails there fails the command. Codex's does not, so
 * listing both never fails where listing Claude's alone did not.
 */
async function listFace(
  face: ProtocolFace,
  target: string,
  readSources: () => Promise<SourcesReading>,
  ctx: ProtocolListContext,
): Promise<void> {
  // Each line this face prints that is not indented under another opens with
  // the face's prefix, so the Codex lines stay told apart from Claude's.
  const headed = (text: string): string =>
    face.listPrefix === "" ? text : `${face.listPrefix}${text[0]?.toLowerCase()}${text.slice(1)}`;
  const blockWord = headed("Block");

  const read = await readListedFile(face, target);
  if (read === undefined) {
    console.log(`${blockWord}: the file could not be read.`);
  } else {
    const existing = read.content;
    const section = existing === null ? null : parseMarkers(existing, PROTOCOL_MARKERS);
    if (section === null || section.kind === "no_markers") {
      console.log(`${blockWord}: not installed.`);
    } else if (section.kind !== "ok") {
      console.log(
        `${blockWord}: markers malformed (a marker is missing, duplicated, or out of order); sync and unsync refuse until they are fixed or removed.`,
      );
    } else {
      console.log(`${blockWord}: installed in ${face.label}.`);
      for (const line of describeInstalledBlock(section.generated, await readSources())) {
        console.log(`  ${line}`);
      }
    }
  }

  if (face.tool === "codex") {
    const note = await codexOverrideNote(target);
    if (note !== null) console.log(note);
    console.log(await describeCodexUpdateHook(ctx.codexHooksPath, ctx.codexConfigPath));
  } else {
    console.log(await describeClaudeUpdateHook(ctx.claudeSettingsPath));
  }

  const copies = await findEditedCopies(target);
  if (copies === null) {
    console.log(headed("Kept copies of edited blocks: could not look for them beside the file."));
  } else {
    for (const copy of copies) {
      console.log(
        headed(`Kept copy of an edited block: ${shownPath(copy.path)} (kept ${copy.keptAt}). `) +
          "Remove it once its change is in the source file, or when it is no longer needed.",
      );
    }
  }
}

export async function doRunProtocolUnsync(options: ProtocolSyncOptions): Promise<void> {
  const face = faceOf(options.tool);
  const target = resolve(options.target ?? face.defaultPath);

  // As in sync: judged from one read, which the writer's re-read is checked
  // against, and the copy is kept before the block is removed.
  await assertNotSymlink(target);
  const existing = await readMarkdownFile(target);
  const generated = blockOf(existing === null ? null : parseMarkers(existing, PROTOCOL_MARKERS));
  const discard = planDiscard(target, generated, null);

  const kept: { result?: KeepResult } = {};
  const result = await removeMarkerBlock({
    target,
    markers: PROTOCOL_MARKERS,
    fileLabel: face.fileLabel,
    existing,
    ...(options.dryRun === true ? { dryRun: true } : {}),
    ...(discard !== null
      ? {
          beforeWrite: async () => {
            kept.result = await keepEditedCopy(target, discard.copy.content);
          },
        }
      : {}),
  });

  if (!result.removed) {
    console.log("No basou:protocols block found; nothing removed.");
    return;
  }
  if (options.dryRun === true) {
    console.log(`[dry-run] Would remove the basou:protocols block from ${face.label}.`);
    if (discard !== null) {
      const already = await alreadyKept(target, discard.copy.content);
      console.log(dryRunDiscardLine(discard.reading, discard.copy.path, "unsync", already));
    }
    return;
  }
  console.log(`Removed the basou:protocols block from ${face.label}.`);
  if (discard !== null && kept.result !== undefined) {
    console.error(discardNotice(discard.reading, kept.result, "removed"));
  }
}
