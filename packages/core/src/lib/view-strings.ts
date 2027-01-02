import { normalizeRelativePath } from "../project/relative-path.js";
import type { PublishTarget, RepoLanguage, RepoVisibility } from "../project/roster.js";
import type { Manifest } from "../schemas/manifest.schema.js";
import type { BasouPaths } from "../storage/basou-dir.js";
import { readManifest } from "../storage/manifest.js";

/**
 * The language of the GENERATED-VIEW chrome (headings, labels, verdict prose)
 * in handoff.md / orientation.md / decisions.md / report output.
 *
 * This is deliberately narrower than the manifest's repo `language` axis
 * (`en | ja | en+ja`): a generated view has exactly one chrome language, so
 * `en+ja` resolves to `en`. User data (decision titles, notes, labels, file
 * paths) is never translated — only the tool-generated strings are localized,
 * which is exactly the split this type exists to keep honest. (What a reader
 * cannot see or what would act is still shown as an escape; see
 * `display-path`.)
 */
export type ViewLanguage = "en" | "ja";

/**
 * Resolve the generated-view language from a manifest: the workspace speaks
 * the language of its ANCHOR repo (the `repos[]` entry whose path is `.`).
 *
 * Rules (fixed by design):
 * - anchor declares `ja`            -> `ja`
 * - anchor declares `en` / `en+ja`  -> `en` (a bilingual surface renders one
 *   chrome; en is the shared floor)
 * - no roster / no anchor entry / no declared language -> `en` (the default
 *   for basou's English-first OSS surface)
 *
 * Binding the view to the anchor's language is a deliberate, documented
 * coupling: the anchor is the planning/trail home the views live in, so its
 * declared audience is the views' audience. Other repos' languages do not
 * participate.
 */
export function resolveViewLanguage(manifest: Pick<Manifest, "repos"> | null): ViewLanguage {
  if (manifest === null) return "en";
  const anchor = manifest.repos?.find((r) => normalizeRelativePath(r.path) === ".");
  return anchor?.language === "ja" ? "ja" : "en";
}

/**
 * Manifest-reading convenience for the renderers: resolve the view language
 * for a workspace, defaulting to `en` when the manifest is missing or
 * unreadable (mirrors the orientation renderer's tolerant source_roots read —
 * a broken manifest must never break a view render).
 */
export async function resolveViewLanguageFromPaths(paths: BasouPaths): Promise<ViewLanguage> {
  try {
    return resolveViewLanguage(await readManifest(paths));
  } catch {
    return "en";
  }
}

/**
 * Every localized string the four view renderers emit, grouped per renderer
 * with a small `common` set for lines that are byte-identical across views.
 * Parameterized lines are functions so the two languages can order their
 * parts naturally.
 *
 * This module is the SINGLE home for generated Japanese — the view chrome here
 * and the instruction-file content in {@link PresetStrings} (the E-5
 * language-lint allowlist points here, not at the renderers/generators), so
 * "user data language" and "tool-generated content language" can never blur
 * together again.
 */
export type ViewStrings = {
  /** Localized relative age for prose lines, e.g. "3日4時間前" / "3d 4h ago". */
  relativeAge: (startedAt: string | null, now: Date) => string;
  common: {
    /** "最終 session" — the latest live session pointer. */
    lastSessionLabel: string;
    /** "直近の判断" — the latest recorded decision pointer. */
    latestDecisionLabel: string;
    /** "直近の変更ファイル" — the latest session's related files. */
    recentFilesLabel: string;
    /** "理由" — a track's rationale label. */
    trackWhyLabel: string;
    /** Note that the latest decision comes from a different session. */
    decisionOtherSessionNote: (shortSessionId: string) => string;
  };
  orientation: {
    headingWhere: string;
    headingRecent: (sessionCount: number) => string;
    headingInFlight: string;
    headingForward: string;
    headingCurrency: string;
    /**
     * The tasks heading: how many are in progress (the ones listed under it)
     * and how many are planned (counted here, not listed -- see
     * `plannedTasksLine`).
     */
    inFlightTasksHeading: (inProgress: number, planned: number) => string;
    /**
     * Body line under the in-flight-tasks heading when NO task was ever
     * recorded here. "(none)" states that nothing is pending — a claim about
     * the work. This one claims only what it can see: that the record is
     * empty. It says nothing about whether the workspace should use tasks,
     * and names no command: the renderers report position, and a nudge that
     * cannot be silenced is noise (see `trackNudge`, which is gated).
     */
    noTasksRecorded: string;
    /**
     * Body line under the in-flight-tasks heading when tasks ARE on record
     * here and every one of them parsed, with none open. A bare "(none)" is
     * literally true and still misread: it answers "is anything in flight?"
     * with a word that sounds like "nothing is happening". Work can be under
     * way and simply not filed as a task. This line leads with what the
     * record does hold, so it cannot be skimmed as its sibling below, and it
     * claims nothing about the work.
     */
    noTasksInFlight: string;
    /**
     * Same heading, but a task file could not be read on THIS pass, so its
     * status is unknown and "none in flight" would be an assertion the
     * renderer cannot support. Says what it can see and stops.
     *
     * A standing condition, not a one-pass report: it holds every render until
     * the file is repaired or removed. It used to give way to its sibling on
     * the second render, because rebuilding the task index dropped the file it
     * could not parse and nothing enumerated it again.
     */
    tasksUnreadable: string;
    /**
     * Body line under the tasks heading when none is in progress and some are
     * planned. The planned ones are counted in the heading and not listed, so
     * the line says what is empty -- the in-progress list -- and nothing more.
     */
    noTasksInProgress: string;
    /**
     * Appended under a NON-empty in-flight list when some task file could not
     * be read.
     *
     * The list above it is true and incomplete at the same time, and a reader
     * has no way to tell from a heading count that anything is missing. The
     * zero case already says so; saying nothing here would make "unreadable" a
     * fact basou reports only when it happens to have nothing else to report.
     */
    tasksUnreadableAlongside: (n: number) => string;
    pendingApprovalsHeading: (n: number) => string;
    suspectSessionsHeading: (n: number) => string;
    openTracksHeading: (n: number) => string;
    /** Stale-decision honesty note under 直近の判断. */
    decisionStaleNote: (activityAge: string) => string;
    outOfRootWarning: (count: number, files: string) => string;
    recentEmpty: string;
    recentDecisionsLabel: string;
    recentNextStepLabel: string;
    recentChangedLabel: string;
    /** Trails the recent-files line when scratch paths were left out of it. */
    scratchOmitted: (count: number) => string;
    trackCloseInstruction: string;
    /** Forward-section pointer to `basou decision gaps`; omitted when the count is 0. */
    decisionGapsLine: (n: number) => string;
    /** Forward-section count of planned tasks and the command that lists them; omitted at 0. */
    plannedTasksLine: (n: number) => string;
    /**
     * Closes a list the section's share could not hold whole: how many entries
     * were left out, and the command that shows them all when there is one.
     */
    listOverflow: (n: number, command: string | null) => string;
    /**
     * Closes the recent-direction digest when some of its sessions did not
     * fit. It names no command: the sessions may be another host's, which no
     * command run here lists.
     */
    recentOverflow: (n: number) => string;
    /**
     * The line placed under the generated line of a position handed to a
     * session with lines withheld from it: how many, why in general terms,
     * and what to do. It names no workspace and no matched text. At most 200
     * code units for any count up to 9,999: the header's share is sized for it.
     */
    withheldNotice: (n: number) => string;
    /**
     * What stands in for a run of adjacent withheld lines, after the first
     * one's indent. At most 22 code units for a run of up to 99 lines, so a
     * replacement indented two spaces is at most 24.
     */
    withheldLines: (n: number) => string;
    /**
     * The line `basou orient` prints above the position of a workspace that is
     * not registered in `~/.basou/portfolio.yaml`. Fixed text: it names nothing.
     */
    unregisteredNotice: string;
    nextStepRecordedLabel: (age: string) => string;
    noteStaleNote: (activityAge: string) => string;
    fallbackStaleDirection: string;
    fallbackStaleReferenceLabel: string;
    trackNudge: string;
    federatedFreshnessNote: string;
    /**
     * In "is this current": how many recent Codex sessions started near a basou
     * workspace match no registered workspace's source roots, and where to see
     * the directories. basou's own words around a count: see
     * {@link isPositionNearbyLine}.
     */
    nearbyUncaptured: (n: number) => string;
    /**
     * In "where you are now": how many of the workspace's repos are not known
     * to push where the manifest's `push_to` says. basou's own words around a
     * count: see {@link isPositionPushLine}.
     */
    unconfirmedPushes: (n: number) => string;
    bannerUnverifiable: (n: number) => string;
    bannerStale: (parts: string) => string;
    partNew: (n: number) => string;
    partUpdated: (n: number) => string;
    partsJoiner: string;
    verdictUnverifiable: (n: number) => [string, string];
    verdictStale: (parts: string) => [string, string];
    verdictUpdatedOnly: (n: number) => [string, string];
    verdictSuspectsAlso: (n: number) => string;
    verdictEmpty: [string, string];
    verdictUnprobed: (rel: string, tool: string) => [string, string];
    verdictCurrent: (rel: string, tool: string, hasHosts: boolean) => string;
    verdictSuspectsCaveat: (n: number) => string;
    verdictScopeDisclaimer: string;
    toolTerminal: string;
    toolHuman: string;
    toolImport: string;
    toolUnknown: string;
    /**
     * The line saying the workspace keeps a progress board: when its last
     * record was written (null when there is none, undefined when the
     * records cannot be read), the axis's version (null when it cannot be
     * read), and how to update it.
     */
    boardLine: (
      last: { date: string; age: string } | null | undefined,
      axisVersion: number | null,
    ) => string;
  };
  handoff: {
    headingCurrentState: string;
    headingRecentFiles: string;
    headingLatestDecision: string;
    headingOpenTracks: string;
    headingUnresolved: string;
    headingReadNext: string;
    headingNextWork: string;
    headingSessions: string;
    lastTaskLabel: string;
    /** "Work to do next" placeholder: tasks exist, none are open. */
    noPendingTasks: string;
    /** "Work to do next" placeholder: no task was ever recorded. */
    noTasksRecorded: string;
    /**
     * "Work to do next" placeholder: no readable task is open, but some task
     * file could not be read, so whether any is pending is unknown.
     */
    tasksUnreadable: string;
    /** "Work to do next" line under the list: this many task files could not be read. */
    tasksUnreadableAlongside: (n: number) => string;
    decisionStaleNote: string;
    trackCloseInstruction: string;
  };
  decisions: {
    dateLabel: string;
    trackKindLine: string;
    decisionLabel: string;
  };
  report: {
    headingSummary: string;
    headingVolume: string;
    headingDecisions: string;
    headingApprovals: string;
    headingTasks: string;
    headingChangedFiles: string;
    headingSessions: string;
    headingIntegrity: string;
  };
};

/** Look up the string table for a resolved view language. */
export function viewStrings(language: ViewLanguage): ViewStrings {
  return language === "ja" ? JA : EN;
}

/** "3d 4h ago" / "just now" / "(unknown)" — the en localized relative age. */
function relativeAgeEn(startedAt: string | null, now: Date): string {
  if (startedAt === null) return "(unknown)";
  const ms = now.getTime() - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  if (ms < 60_000) return "just now";
  const totalMin = Math.floor(ms / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h ago` : `${days}d ago`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m ago` : `${hours}h ago`;
  return `${mins}m ago`;
}

/** "3日4時間前" / "たった今" / "(不明)" — the ja localized relative age. */
function relativeAgeJa(startedAt: string | null, now: Date): string {
  if (startedAt === null) return "(不明)";
  const ms = now.getTime() - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return "たった今";
  if (ms < 60_000) return "たった今";
  const totalMin = Math.floor(ms / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return hours > 0 ? `${days}日${hours}時間前` : `${days}日前`;
  if (hours > 0) return mins > 0 ? `${hours}時間${mins}分前` : `${hours}時間前`;
  return `${mins}分前`;
}

// How the position's progress-board line begins and ends in each language.
// Between them stand only a date, an age and a version, which basou writes.
const BOARD_LINE = {
  en: { head: "Progress board: ", tail: ". To update it, follow `basou board guide`." },
  ja: { head: "進捗盤: ", tail: "。更新は `basou board guide` の手順で。" },
} as const;

/**
 * Whether a line of a position is the progress-board line, as a bullet:
 * fixed words of basou's around a date, an age and a version, which carry no
 * name of the operator's. A scan for other workspaces' names passes it over,
 * so a workspace named like one of its words does not withhold the line.
 */
export function isPositionBoardLine(line: string): boolean {
  return Object.values(BOARD_LINE).some(
    ({ head, tail }) =>
      line.startsWith(`- ${head}`) &&
      line.endsWith(tail) &&
      !line.slice(2 + head.length, line.length - tail.length).includes("`"),
  );
}

// The position's line on uncaptured Codex sessions, by language.
const NEARBY_LINE = {
  en: (n: number) =>
    `⚠️ ${n} Codex session(s) started near a basou workspace in the last 7 days match no registered workspace's source root. See \`basou view --portfolio --check\`.`,
  ja: (n: number) =>
    `⚠️ 直近 7 日に basou の workspace の近くで始めた Codex の記録のうち、${n} 本は登録済みのどの workspace の取り込み元にも当たりません。場所は \`basou view --portfolio --check\` で見られます。`,
} as const;

/**
 * Whether a line of a position is, to the letter, the one that counts recent
 * uncaptured Codex sessions: fixed words of basou's around a number, which
 * carry no name of the operator's. A scan for other workspaces' names passes
 * it over, as it does the progress-board line, so a workspace named like one
 * of its words (`portfolio`, say) does not withhold it.
 */
export function isPositionNearbyLine(line: string): boolean {
  const count = Number(/\d+(?= (?:Codex|本))/.exec(line)?.[0]);
  return Object.values(NEARBY_LINE).some((render) => render(count) === line);
}

// The position's line on repos whose push goes elsewhere than declared, or may
// (one basou could not compare is counted too), by language. It names neither
// the repo nor the place: a name can be another workspace's, and the line would
// then be withheld from the very session about to push.
const PUSH_LINE = {
  en: (n: number) =>
    `- ⚠️ ${n} repo(s) may push elsewhere than their \`push_to\` says. Before pushing, see \`basou project check\`.`,
  ja: (n: number) =>
    `- ⚠️ push の送り先が \`push_to\` の宣言と合わない、または確かめられない repo が ${n} 個あります。push の前に \`basou project check\` で確かめてください。`,
} as const;

/**
 * Whether a line of a position is, to the letter, the one that counts repos
 * not known to push where they declare. Passed over by a scan for other
 * workspaces' names, as {@link isPositionNearbyLine}'s line is.
 */
export function isPositionPushLine(line: string): boolean {
  const count = Number(/\d+(?= (?:repo|個))/.exec(line)?.[0]);
  return Object.values(PUSH_LINE).some((render) => render(count) === line);
}

const EN: ViewStrings = {
  relativeAge: relativeAgeEn,
  common: {
    lastSessionLabel: "Last session",
    latestDecisionLabel: "Latest decision",
    recentFilesLabel: "Recently changed files",
    trackWhyLabel: "Why",
    decisionOtherSessionNote: (sid) =>
      `Note: this decision comes from a different session [${sid}] than the last session.`,
  },
  orientation: {
    headingWhere: "## Where you are now",
    headingRecent: (n) => `## Recent direction (last ${n} sessions)`,
    headingInFlight: "## What is in flight",
    headingForward: "## Where you are heading",
    headingCurrency: "## Is this current",
    inFlightTasksHeading: (inProgress, planned) =>
      `### In-flight tasks (in_progress ${inProgress}, planned ${planned})`,
    noTasksRecorded: "(no tasks recorded)",
    noTasksInFlight: "(tasks on record, none in flight)",
    tasksUnreadable: "(tasks on record, some unreadable -- in flight unknown)",
    noTasksInProgress: "(no tasks in progress)",
    tasksUnreadableAlongside: (n) =>
      n === 1
        ? "(and 1 task file could not be read -- what it holds is unknown)"
        : `(and ${n} task files could not be read -- what they hold is unknown)`,
    pendingApprovalsHeading: (n) => `### Pending approvals (${n})`,
    suspectSessionsHeading: (n) => `### Suspect sessions (${n})`,
    openTracksHeading: (n) => `### Open tracks (shown until closed) (${n})`,
    decisionStaleNote: (age) =>
      `Note: this is the latest *recorded* decision. The latest activity (${age}) is more recent, so the current direction may not be reflected here (conversational decisions are not captured automatically; record this session's decisions with \`basou decision capture\`).`,
    outOfRootWarning: (count, files) =>
      `⚠ ${count} outside source_roots (possibly another project): ${files}`,
    recentEmpty: "(no records yet)",
    recentDecisionsLabel: "Decisions",
    recentNextStepLabel: "Next step",
    recentChangedLabel: "Changed",
    scratchOmitted: (count) => `(+${count} scratch omitted)`,
    trackCloseInstruction:
      "When finished, close it with `basou decision void <decision_id>`. It stays listed here every time until closed.",
    decisionGapsLine: (n) =>
      `${n} recorded decision${n === 1 ? "" : "s"} ${n === 1 ? "has" : "have"} no task carrying ${n === 1 ? "it" : "them"} — list ${n === 1 ? "it" : "them"} with \`basou decision gaps\`.`,
    plannedTasksLine: (n) =>
      `${n} planned task${n === 1 ? "" : "s"} — list ${n === 1 ? "it" : "them"} with \`basou task list --status planned\`.`,
    listOverflow: (n, command) => `... +${n} more${command !== null ? ` (\`${command}\`)` : ""}`,
    recentOverflow: (n) => `... +${n} more session${n === 1 ? "" : "s"}`,
    withheldNotice: (n) =>
      `> Withheld: ${n} line${n === 1 ? "" : "s"} of this position name${n === 1 ? "s" : ""} another registered workspace and ${n === 1 ? "was" : "were"} not passed to this session. Do not go and read ${n === 1 ? "it" : "them"}; tell the operator (\`basou orient\` shows which).`,
    withheldLines: (n) => `- (withheld: ${n} line${n === 1 ? "" : "s"})`,
    unregisteredNotice:
      "> Not registered: this workspace is not in `~/.basou/portfolio.yaml`, so basou hands its position to no session at the start. Whether to register it is the operator's decision, for a repository whose `.basou` is written only by people they trust.",
    nextStepRecordedLabel: (age) => `Next step (recorded, ${age})`,
    noteStaleNote: (age) =>
      `Note: work continued after this was recorded (latest activity ${age}), so this starting point may be stale.`,
    fallbackStaleDirection:
      "- (no planned tasks or recorded next step — the latest activity postdates the latest decision; ask the user for the continuation point)",
    fallbackStaleReferenceLabel: "Reference (possibly stale — not the current direction)",
    trackNudge:
      'Once the next essential direction is settled, record it as a track: `basou decision capture` with `"kind":"track"` (the batch form, piped as JSON), or `basou decision record --track` for a single one typed by hand — it stays surfaced here every session until closed.',
    federatedFreshnessNote:
      "Note: the freshness verdict covers only this machine's local store. Missed work on other hosts cannot be assessed here (run `basou refresh` on each host to sync).",
    nearbyUncaptured: NEARBY_LINE.en,
    unconfirmedPushes: PUSH_LINE.en,
    bannerUnverifiable: (n) =>
      `> ⚠️ **Re-import needed** — ${n} session(s) changed in the native logs but cannot be imported by a plain refresh. Re-import with \`basou refresh --force\` (details under "Is this current" at the bottom).`,
    bannerStale: (parts) =>
      `> ⚠️ **Stale (uncaptured: ${parts})** — run \`basou refresh\` before starting work (details under "Is this current" at the bottom).`,
    partNew: (n) => `${n} new`,
    partUpdated: (n) => `${n} updated`,
    partsJoiner: ", ",
    verdictUnverifiable: (n) => [
      `⚠️ The native logs changed, but ${n} session(s) cannot be safely re-imported by a plain \`basou refresh\` (non-append changes, prior-chain mismatch, etc.).`,
      "Re-import with `basou refresh --force`. (`basou verify` is a different check — it inspects already-imported data for tampering/corruption, a separate axis from the suspect count in the header. A clean verify can still leave uncaptured work.)",
    ],
    verdictStale: (parts) => [
      `⚠️ Stale. There is uncaptured work since the last import (${parts}).`,
      "Run `basou refresh` before starting work.",
    ],
    verdictUpdatedOnly: (n) => [
      `⚠️ ${n} session(s) have been updated. \`basou refresh\` can import them.`,
      "(A session still in progress keeps growing after each import, so it will keep appearing here — that is normal.)",
    ],
    verdictSuspectsAlso: (n) =>
      `There are also ${n} suspect session(s) (see "Suspect sessions" above).`,
    verdictEmpty: [
      "ℹ️ No records yet.",
      "Work in this workspace and your current position will appear here.",
    ],
    verdictUnprobed: (rel, tool) => [
      `ℹ️ Showing the last imported state. Last work: ${rel} (${tool}).`,
      "Run `basou refresh` to confirm this is current.",
    ],
    verdictCurrent: (rel, tool, hasHosts) =>
      hasHosts
        ? `✅ The capture on this host (local) is current. Last work: ${rel} (${tool}). No uncaptured native sessions.`
        : `✅ The capture is current. Last work: ${rel} (${tool}). No uncaptured native sessions.`,
    verdictSuspectsCaveat: (n) =>
      `However, ${n} suspect session(s) need attention (see "Suspect sessions" above).`,
    verdictScopeDisclaimer:
      "Note: this verdict only checks whether captured native sessions are current and whether any are suspect. It does not detect planning-implementation drift or unrecorded decisions.",
    toolTerminal: "terminal",
    toolHuman: "manual note",
    toolImport: "another workspace",
    toolUnknown: "unknown",
    boardLine: (last, axisVersion) => {
      const record =
        last === undefined
          ? "its records cannot be read"
          : last === null
            ? "no record yet"
            : `last record ${last.date} (${last.age})`;
      const axis = axisVersion === null ? "axis version unknown" : `axis v${axisVersion}`;
      return `${BOARD_LINE.en.head}${record}, ${axis}${BOARD_LINE.en.tail}`;
    },
  },
  handoff: {
    headingCurrentState: "## Current state",
    headingRecentFiles: "## Recently changed files",
    headingLatestDecision: "## Latest decision",
    headingOpenTracks: "## Open tracks (shown until closed)",
    headingUnresolved: "## Unresolved items",
    headingReadNext: "## Files to read next",
    headingNextWork: "## Work to do next",
    headingSessions: "## Sessions",
    lastTaskLabel: "Last task",
    noPendingTasks: "(no pending tasks)",
    noTasksRecorded: "(no tasks recorded)",
    tasksUnreadable: "(tasks on record, some unreadable -- pending unknown)",
    tasksUnreadableAlongside: (n) =>
      n === 1
        ? "(and 1 task file could not be read -- what it holds is unknown)"
        : `(and ${n} task files could not be read -- what they hold is unknown)`,
    decisionStaleNote:
      "Note: the latest activity postdates this decision. It may already be resolved in conversation — confirm the continuation point before resuming (conversational decisions are not captured automatically; record them with `basou decision capture`).",
    trackCloseInstruction: "When finished, close it with `basou decision void <decision_id>`.",
  },
  decisions: {
    dateLabel: "date",
    trackKindLine: "- kind: track (stays in orient/handoff until closed)",
    decisionLabel: "decision",
  },
  report: {
    headingSummary: "## Summary",
    headingVolume: "## Work volume",
    headingDecisions: "## Decisions",
    headingApprovals: "## Approvals",
    headingTasks: "## Tasks",
    headingChangedFiles: "## Changed files",
    headingSessions: "## Sessions",
    headingIntegrity: "## Integrity",
  },
};

// E-5: the Japanese generated-view chrome. These values must stay
// byte-identical to the pre-i18n renderer output so a workspace that declares
// `language: ja` on its anchor renders exactly what it rendered before.
const JA: ViewStrings = {
  relativeAge: relativeAgeJa,
  common: {
    lastSessionLabel: "最終 session",
    latestDecisionLabel: "直近の判断",
    recentFilesLabel: "直近の変更ファイル",
    trackWhyLabel: "理由",
    decisionOtherSessionNote: (sid) =>
      `注: この判断は最終 session とは別の session [${sid}] のものです。`,
  },
  orientation: {
    headingWhere: "## 今どこにいる",
    headingRecent: (n) => `## 最近の流れ (直近 ${n} session)`,
    headingInFlight: "## 何が動く",
    headingForward: "## どこへ向かう",
    headingCurrency: "## これは最新か",
    inFlightTasksHeading: (inProgress, planned) =>
      `### 進行中 task (in_progress ${inProgress}・planned ${planned})`,
    noTasksRecorded: "(task が 1 件も記録されていません)",
    noTasksInFlight: "(記録済みの task はありますが、進行中はありません)",
    tasksUnreadable: "(記録済みの task に読めないものがあり、進行中かは不明です)",
    noTasksInProgress: "(in_progress の task はありません)",
    tasksUnreadableAlongside: (n) => `(ほかに読めない task ファイルが ${n} 件あり、内容は不明です)`,
    pendingApprovalsHeading: (n) => `### 承認待ち (${n})`,
    suspectSessionsHeading: (n) => `### 要注意 session (${n})`,
    openTracksHeading: (n) => `### 未完トラック (close まで継続表示) (${n})`,
    decisionStaleNote: (age) =>
      `注: これは最後に「記録された」判断です。最終活動 (${age}) はこれより後のため、現在の方針が反映されていない可能性があります(会話での意思決定は自動記録されません。\`basou decision capture\` でこの session の判断を記録できます)。`,
    outOfRootWarning: (count, files) =>
      `⚠ source_roots 外 ${count} 件 (別プロジェクトの可能性): ${files}`,
    recentEmpty: "(まだ記録がありません)",
    recentDecisionsLabel: "判断",
    recentNextStepLabel: "次の起点",
    recentChangedLabel: "変更",
    scratchOmitted: (count) => `(作業用一時ファイル ${count} 件は除外)`,
    trackCloseInstruction:
      "完了したら `basou decision void <decision_id>` で閉じてください。閉じるまで毎回ここに表示されます。",
    decisionGapsLine: (n) =>
      `task が紐づいていない判断が ${n} 件あります — \`basou decision gaps\` で一覧できます。`,
    plannedTasksLine: (n) =>
      `planned の task が ${n} 件あります — \`basou task list --status planned\` で一覧できます。`,
    listOverflow: (n, command) => `... ほか ${n} 件${command !== null ? ` (\`${command}\`)` : ""}`,
    recentOverflow: (n) => `... ほか ${n} session`,
    withheldNotice: (n) =>
      `> 伏せた行: この現在地のうち ${n} 行は、ほかの登録 workspace の名前を含むため、この session には渡していません（どの workspace かは書きません）。伏せた行を読みに行かず、operator に伝えてください。operator は \`basou orient\` の注意で、どの行かを確かめられます。`,
    withheldLines: (n) => `- （伏せた行 ${n}）`,
    unregisteredNotice:
      "> 未登録: この workspace は `~/.basou/portfolio.yaml` に無いため、basou は session の始まりに現在地を渡しません。登録するかは operator が決めます（`.basou` に書けるのが信頼できる人だけの repo に限ります）。",
    nextStepRecordedLabel: (age) => `次の起点 (記録済み, ${age})`,
    noteStaleNote: (age) =>
      `注: この起点の記録後 (最終活動 ${age}) も作業が続いています。再開点が古い可能性があります。`,
    fallbackStaleDirection:
      "- (no planned tasks or recorded next step — 最終活動は直近の判断より後です。継続点をユーザに確認してください)",
    fallbackStaleReferenceLabel: "参考 (古い可能性・方針ではない)",
    trackNudge:
      '次に作るべき本質的な方向性が定まったら track 化すると、close まで毎 session ここに継続表示されます。まとめて JSON で渡すなら `basou decision capture` に `"kind":"track"` を、手で 1 件書くなら `basou decision record --track` を使ってください。',
    federatedFreshnessNote:
      "注: 鮮度判定はこのマシンのローカルストアのみが対象です。他ホストの取りこぼしは判定できません(各ホストで basou refresh を実行し同期してください)。",
    nearbyUncaptured: NEARBY_LINE.ja,
    unconfirmedPushes: PUSH_LINE.ja,
    bannerUnverifiable: (n) =>
      `> ⚠️ **再取り込みが必要** — native ログが変化したが通常の refresh では取り込めないセッションが ${n} 件あります。\`basou refresh --force\` で再取り込みしてください(詳細は末尾「これは最新か」)。`,
    bannerStale: (parts) =>
      `> ⚠️ **古いです（未取り込み ${parts}）** — 着手前に必ず \`basou refresh\` を実行してください(詳細は末尾「これは最新か」)。`,
    partNew: (n) => `新規 ${n} 件`,
    partUpdated: (n) => `更新 ${n} 件`,
    partsJoiner: "・",
    verdictUnverifiable: (n) => [
      `⚠️ native ログが変化しましたが、通常の \`basou refresh\` では安全に再取り込みできないセッションが ${n} 件あります(非追記変更・前チェーン不整合など)。`,
      "`basou refresh --force` で再取り込みしてください。(`basou verify` は別物=取り込み済みデータの改竄/破損検査で、ヘッダの suspect とは別軸です。verify が clean でも未取り込みは残り得ます。)",
    ],
    verdictStale: (parts) => [
      `⚠️ 古いです。最後の取り込み以降に未取り込みの作業があります(${parts})。`,
      "着手前に必ず `basou refresh` を実行してください。",
    ],
    verdictUpdatedOnly: (n) => [
      `⚠️ 更新されたセッションが ${n} 件あります。\`basou refresh\` で取り込めます。`,
      "(進行中のセッションがある場合、それ自身は取り込み後も増え続けるため残ります＝正常です。)",
    ],
    verdictSuspectsAlso: (n) =>
      `また要注意セッションが ${n} 件あります(上記「要注意 session」参照)。`,
    verdictEmpty: [
      "ℹ️ まだ記録がありません。",
      "このワークスペースで作業すると、ここに現在地が表示されます。",
    ],
    verdictUnprobed: (rel, tool) => [
      `ℹ️ 取り込み済みの状態を表示しています。最後の作業は ${rel}(${tool})。`,
      "最新か確認するには `basou refresh` を実行してください。",
    ],
    verdictCurrent: (rel, tool, hasHosts) =>
      `✅ ${hasHosts ? "このホスト(ローカル)の" : ""}取り込みは最新です。最後の作業は ${rel}(${tool})。未取り込みの native セッションはありません。`,
    verdictSuspectsCaveat: (n) =>
      `ただし要注意セッションが ${n} 件あります(上記「要注意 session」参照)。`,
    verdictScopeDisclaimer:
      "注: この判定は取り込み済み native セッションの鮮度と suspect の有無だけを見ます。計画↔実装のドリフトや未記録の意思決定までは検知しません。",
    toolTerminal: "ターミナル",
    toolHuman: "手動メモ",
    toolImport: "他ワークスペース",
    toolUnknown: "不明",
    boardLine: (last, axisVersion) => {
      const record =
        last === undefined
          ? "記録が読めない"
          : last === null
            ? "記録なし"
            : `最後の記録 ${last.date}（${last.age}）`;
      const axis = axisVersion === null ? "軸の版は不明" : `軸 v${axisVersion}`;
      return `${BOARD_LINE.ja.head}${record}・${axis}${BOARD_LINE.ja.tail}`;
    },
  },
  handoff: {
    headingCurrentState: "## 現在の状態",
    headingRecentFiles: "## 直近の変更ファイル",
    headingLatestDecision: "## 直近の判断",
    headingOpenTracks: "## 未完トラック (close まで継続表示)",
    headingUnresolved: "## 未決事項",
    headingReadNext: "## 次に読むべきファイル",
    headingNextWork: "## 次に実行すべき作業",
    headingSessions: "## セッション一覧",
    lastTaskLabel: "最終 task",
    noPendingTasks: "(未完了の task はありません)",
    noTasksRecorded: "(task が 1 件も記録されていません)",
    tasksUnreadable: "(記録済みの task に読めないものがあり、未完了かは不明です)",
    tasksUnreadableAlongside: (n) => `(ほかに読めない task ファイルが ${n} 件あり、内容は不明です)`,
    decisionStaleNote:
      "注: 最終活動はこの判断より後です。会話で既に解決済みの可能性があるため、再開前に継続点を確認してください(会話での意思決定は自動記録されません。`basou decision capture` で記録できます)。",
    trackCloseInstruction: "完了したら `basou decision void <decision_id>` で閉じてください。",
  },
  decisions: {
    dateLabel: "決定日",
    trackKindLine: "- 種別: track (close まで orient/handoff に継続表示)",
    decisionLabel: "判断",
  },
  report: {
    headingSummary: "## 概要",
    headingVolume: "## 作業量",
    headingDecisions: "## 判断",
    headingApprovals: "## 承認",
    headingTasks: "## タスク",
    headingChangedFiles: "## 変更ファイル",
    headingSessions: "## セッション一覧",
    headingIntegrity: "## 整合性",
  },
};

/**
 * Resolve a GENERATED INSTRUCTION-FILE's content language from the target
 * repo's declared `language`. Unlike the views (workspace-level artifacts that
 * follow the anchor), a preset block lives inside one repo's instruction file,
 * so its audience is that repo's declared audience: `ja` renders Japanese
 * (byte-identical to the pre-i18n output), `en` / `en+ja` / undeclared render
 * English (one content language per generated block; en is the shared floor).
 */
export function resolveRepoContentLanguage(language: RepoLanguage | undefined): ViewLanguage {
  return language === "ja" ? "ja" : "en";
}

/**
 * Resolve the content language of a WORKSPACE-LEVEL instruction artifact (the
 * view's AGENTS.md block, the anchor's starter) from an already-gathered
 * roster: the entry flagged `anchor` speaks for the workspace, mirroring the
 * views' anchor-language rule. No anchor entry (or no declared language)
 * resolves to English. When more than one entry carries the flag, the first
 * wins (declared order).
 *
 * Note the anchor is identified by the CALLER-SET flag, not by this module:
 * {@link resolveViewLanguage} keys on the manifest path being `.`, while the
 * instruction-file callers flag the anchor by resolved-path identity. For a
 * conventional manifest (anchor declared as `.`) the two agree; a roster that
 * reaches the anchor only through an aliased path is where they can diverge,
 * and the caller's flag is authoritative for the instruction files.
 */
export function resolveAnchorContentLanguage(
  repos: ReadonlyArray<{ anchor?: boolean | undefined; language?: RepoLanguage | undefined }>,
): ViewLanguage {
  return resolveRepoContentLanguage(repos.find((r) => r.anchor === true)?.language);
}

/**
 * Every localized string the instruction-file generators emit: the per-repo
 * preset block, the workspace view's block, and the anchor's starter. Lives in
 * this module for the same reason as {@link ViewStrings}: it is the SINGLE
 * home for generated Japanese, so the language-lint E-5 allowlist stays one
 * file and "generated content language" is always a declaration-driven table
 * lookup, never a hardcode.
 */
export type PresetStrings = {
  repoBlock: {
    heading: string;
    intro: string;
    /** Source git-visibility, rendered with the consequence the agent must respect. */
    visibilityLabel: (v: RepoVisibility | undefined) => string;
    /**
     * Source language (commits/comments/code), rendered with the audience it
     * serves. Invariant note: the table itself is SELECTED by this same field
     * (ja -> JA table, everything else -> EN), so the JA table's en / en+ja /
     * unset branches and the EN table's ja branch are unreachable from
     * renderPresetBlock — they exist for table completeness (and the
     * both-language sweep test), not because a render can emit them.
     */
    sourceLanguageLabel: (l: RepoLanguage | undefined) => string;
    /** Published-surface kind. */
    publishKindLabel: (k: PublishTarget["kind"]) => string;
    /** A published surface's visibility (independent of the source repo's). */
    publishVisibilityLabel: (v: RepoVisibility | undefined) => string;
    /** A published surface's content language (read by end users; may differ from source). */
    contentLanguageLabel: (l: RepoLanguage | undefined) => string;
    /** "ソース可視性" — the source-visibility line label. */
    sourceVisibilityLabel: string;
    /** "ソース言語" — the source-language line label. */
    sourceLanguageLineLabel: string;
    /** "- 配信物: なし" — no published surfaces. */
    publishesNone: string;
    /** "- 配信物:" — the published-surfaces list header. */
    publishesHeader: string;
  };
  viewBlock: {
    heading: string;
    intro: string;
    selfNote: (viewName: string) => string;
    aggregates: (repoCount: number) => string;
    reposHeading: string;
    tableHeader: string;
    /** Instruction-file ownership labels: who writes the repo's AGENTS.md. */
    instructionsAnchor: string;
    instructionsSelf: string;
    instructionsHub: string;
    /** "未設定" — the short table cell for an undeclared visibility / language. */
    unsetShort: string;
    commitHeading: string;
    commitBody: string;
    conventionsHeading: string;
    conventionsBody: string;
    /** Heading for {@link handoffPointer}. Its own, so the pointer is not filed
     * under "Required reading" while telling the reader not to read it through. */
    handoffHeading: string;
    /**
     * Where the session roster lives. One line, because the adjudication that
     * chose this destination capped session-start injection: the roster itself
     * must never be injected, only its address.
     */
    handoffPointer: string;
    principlesHeading: string;
    principleStateless: string;
    principleNoFiles: string;
  };
  anchorStarter: {
    identityLine: (title: string) => string;
    starterNote: string;
    basicsHeading: string;
    basicsTodo: string;
    commitHeading: string;
    commitPlanning: string;
    commitImplementation: string;
    commitView: string;
    conventionsHeading: string;
    conventionsBody: string;
    viewPointerLine: (viewName: string) => string;
    /** Same route as the view block's, for the anchor — which is where `.basou/` lives. */
    handoffHeading: string;
    handoffPointer: string;
    policyHeading: string;
    policyTodo: string[];
  };
};

/** Look up the instruction-file string table for a resolved content language. */
export function presetStrings(language: ViewLanguage): PresetStrings {
  return language === "ja" ? PRESET_JA : PRESET_EN;
}

const PRESET_EN: PresetStrings = {
  repoBlock: {
    heading: "## Project configuration (generated by basou — the manifest is the source of truth)",
    intro:
      "This section is generated by `basou project preset` from the declarations in `.basou/manifest.yaml`. Edit the manifest, not this block (content outside the markers is preserved).",
    visibilityLabel: (v) => {
      switch (v) {
        case "public":
          return "public (the git history is public)";
        case "private":
          return "private (the git history is not public)";
        case "future-public":
          return "future-public (private today, planned to go public)";
        default:
          return "unset";
      }
    },
    sourceLanguageLabel: (l) => {
      switch (l) {
        case "en":
          return "en (commits, comments, and code in English)";
        case "ja":
          return "ja (commits, comments, and code in Japanese)";
        case "en+ja":
          return "en+ja (commits, comments, and code in English and Japanese)";
        default:
          return "unset";
      }
    },
    publishKindLabel: (k) => (k === "web" ? "web (deployed)" : "npm (package)"),
    publishVisibilityLabel: (v) => {
      switch (v) {
        case "public":
          return "public";
        case "private":
          return "private";
        case "future-public":
          return "future-public";
        default:
          return "visibility unset";
      }
    },
    contentLanguageLabel: (l) => l ?? "language unset",
    sourceVisibilityLabel: "Source visibility",
    sourceLanguageLineLabel: "Source language",
    publishesNone: "- Published surfaces: none",
    publishesHeader: "- Published surfaces:",
  },
  viewBlock: {
    heading: "## Workspace view layout (generated by basou — the manifest is the source of truth)",
    intro:
      "This section is generated by `basou project preset` from the declarations in `.basou/manifest.yaml`. Edit the manifest, not this block (content outside the markers is preserved).",
    selfNote: (viewName) =>
      `This AGENTS.md is itself generated by basou (canonical: \`agents/${viewName}/AGENTS.md\`; content outside the markers is preserved).`,
    aggregates: (n) =>
      `This directory is a **view** aggregating the ${n} declared repo(s) via symlinks. It holds no content of its own and is not under git.`,
    reposHeading: "### Aggregated repos",
    tableHeader: "| repo | visibility | language | instructions |",
    instructionsAnchor: "anchor (hand-maintained)",
    instructionsSelf: "self (the repo owns it)",
    instructionsHub: "hub (generated by basou)",
    unsetShort: "unset",
    commitHeading: "### Where to commit",
    commitBody:
      "You cannot commit in the view (it is not under git). Always `cd` into the actual repo before committing.",
    conventionsHeading: "### Required reading",
    conventionsBody:
      "The working conventions live in each repo's AGENTS.md. Read these before working.",
    handoffHeading: "### Looking something up",
    handoffPointer:
      "For which session did what and when, consult the session roster in `.basou/handoff.md` (`basou handoff generate` refreshes it, and works from here). Consult it; do not read the file through — the roster is most of it. `basou orient` answers where the work stands and shows only the newest few sessions.",
    principlesHeading: "### Key principles",
    principleStateless: "- This directory holds no state (not under git)",
    principleNoFiles: "- Do not place important files here directly (they belong in the repos)",
  },
  anchorStarter: {
    identityLine: (title) =>
      `> This repository is the **planning master (anchor) of ${title}**. AI agents working here should read this file first.`,
    starterNote:
      "> This file is a starter that `basou project derive` generated **once** at greenfield bring-up. Hand-maintain it from here — basou never regenerates or overwrites it (there are no BASOU:GENERATED markers; edit freely).",
    basicsHeading: "## Project basics",
    basicsTodo: "<!-- TODO: these cannot be derived from the manifest. Fill them in. -->",
    commitHeading: "## Where to commit",
    commitPlanning: "- **This repository (the planning master)**: plans, designs, strategy docs.",
    commitImplementation:
      "- **Each implementation repo**: implementation code. Always `cd` into the target repo before committing.",
    commitView: "- **The workspace view**: not under git. You cannot commit in the view.",
    conventionsHeading: "## Required reading",
    conventionsBody:
      "The working conventions live in each repo's AGENTS.md. Read these before working.",
    viewPointerLine: (viewName) =>
      `- ${viewName}/AGENTS.md (the workspace view, generated by basou) — **the authoritative, up-to-date repo roster (the live roster) lives there**`,
    handoffHeading: "## Looking something up",
    handoffPointer:
      "For which session did what and when, consult the session roster in `.basou/handoff.md` (`basou handoff generate` refreshes it). Consult it; do not read the file through — the roster is most of it. `basou orient` answers where the work stands and shows only the newest few sessions.",
    policyHeading: "## Working policy (project specifics)",
    policyTodo: [
      "<!-- TODO: describe these for your project.",
      "  - Current phase / key documents",
      "  - Secrets handling (where NOT to write them)",
      "  - Language policy (commits / comments / docs)",
      "  - Commit discipline (avoid mixed commits, etc.)",
      "-->",
    ],
  },
};

// E-5: the Japanese instruction-file content. These values must stay
// byte-identical to the pre-i18n generator output so a repo that declares
// `language: ja` (or a ja anchor, for the view/starter) renders exactly what
// it rendered before.
const PRESET_JA: PresetStrings = {
  repoBlock: {
    heading: "## プロジェクト構成(basou が生成 — manifest が正本)",
    intro:
      "このセクションは `.basou/manifest.yaml` の宣言から `basou project preset` が生成します。編集は manifest 側で行ってください(マーカー外の記述は保持されます)。",
    visibilityLabel: (v) => {
      switch (v) {
        case "public":
          return "public(git 履歴は公開)";
        case "private":
          return "private(git 履歴は非公開)";
        case "future-public":
          return "future-public(現在は非公開・将来公開予定)";
        default:
          return "未設定";
      }
    },
    sourceLanguageLabel: (l) => {
      switch (l) {
        case "en":
          return "en(commit・コメント・コードは英語)";
        case "ja":
          return "ja(commit・コメント・コードは日本語)";
        case "en+ja":
          return "en+ja(commit・コメント・コードは日英)";
        default:
          return "未設定";
      }
    },
    publishKindLabel: (k) => (k === "web" ? "web(デプロイ)" : "npm(パッケージ)"),
    publishVisibilityLabel: (v) => {
      switch (v) {
        case "public":
          return "公開";
        case "private":
          return "非公開";
        case "future-public":
          return "将来公開";
        default:
          return "可視性未設定";
      }
    },
    contentLanguageLabel: (l) => l ?? "言語未設定",
    sourceVisibilityLabel: "ソース可視性",
    sourceLanguageLineLabel: "ソース言語",
    publishesNone: "- 配信物: なし",
    publishesHeader: "- 配信物:",
  },
  viewBlock: {
    heading: "## workspace view 構成(basou が生成 — manifest が正本)",
    intro:
      "このセクションは `.basou/manifest.yaml` の宣言から `basou project preset` が生成します。編集は manifest 側で行ってください(マーカー外の記述は保持されます)。",
    selfNote: (viewName) =>
      `この AGENTS.md 自身も basou の生成物です(実体: \`agents/${viewName}/AGENTS.md\`、マーカー外の記述は保持されます)。`,
    aggregates: (n) =>
      `このディレクトリは、宣言された ${n} 個の repo を symlink で集約する **view** です。実体を持たず、git 管理外です。`,
    reposHeading: "### 集約している repo",
    tableHeader: "| repo | 可視性 | 言語 | 指示書 |",
    instructionsAnchor: "anchor(手管理)",
    instructionsSelf: "self(repo が自己管理)",
    instructionsHub: "hub(basou が生成)",
    unsetShort: "未設定",
    commitHeading: "### どこで commit するか",
    commitBody:
      "view では commit できません(git 管理外)。変更は必ず実体の repo に `cd` してから commit してください。",
    conventionsHeading: "### 必ず読むべき規約",
    conventionsBody:
      "作業規約は各 repo の AGENTS.md にあります。以下を読んでから作業してください。",
    handoffHeading: "### 調べるとき",
    handoffPointer:
      "どのセッションが何をいつやったかは、`.basou/handoff.md` のセッション一覧を参照してください(`basou handoff generate` で更新でき、ここからでも動きます)。通読せず参照してください — 大半がその一覧です。`basou orient` は現在地を答え、直近数件しか出しません。",
    principlesHeading: "### 重要原則",
    principleStateless: "- このディレクトリは状態を持たない(git 管理外)",
    principleNoFiles: "- 重要なファイルをここに直接置かない(実体は各 repo に置く)",
  },
  anchorStarter: {
    identityLine: (title) =>
      `> このリポジトリは **${title} の planning master(anchor)** です。ここで作業する AI エージェントは、まずこのファイルを読んでください。`,
    starterNote:
      "> このファイルは `basou project derive` が greenfield 立ち上げ時に **一度だけ生成した starter** です。以後は手管理してください — basou は再生成も上書きもしません(BASOU:GENERATED マーカーは無く、自由に編集できます)。",
    basicsHeading: "## プロジェクトの基本情報",
    basicsTodo: "<!-- TODO: manifest からは導出できない項目です。埋めてください。 -->",
    commitHeading: "## どこで commit するか",
    commitPlanning: "- **このリポジトリ(planning master)**: 構想・計画・設計ドキュメント。",
    commitImplementation:
      "- **各実装 repo**: 実装コード。必ず対象 repo に `cd` してから commit してください。",
    commitView: "- **workspace view**: git 管理外。view では commit できません。",
    conventionsHeading: "## 必ず読むべき規約",
    conventionsBody:
      "作業規約は各 repo の AGENTS.md にあります。以下を読んでから作業してください。",
    viewPointerLine: (viewName) =>
      `- ${viewName}/AGENTS.md(workspace view・basou が生成)— **最新の repo 構成(roster)はここを正とする**`,
    handoffHeading: "## 調べるとき",
    handoffPointer:
      "どのセッションが何をいつやったかは、`.basou/handoff.md` のセッション一覧を参照してください(`basou handoff generate` で更新)。通読せず参照してください — 大半がその一覧です。`basou orient` は現在地を答え、直近数件しか出しません。",
    policyHeading: "## 作業方針(プロジェクト固有事項)",
    policyTodo: [
      "<!-- TODO: 以下をプロジェクトに合わせて記述してください。",
      "  - 現在のフェーズ / 重要ドキュメント",
      "  - 機密情報の扱い(どこに書かないか)",
      "  - 言語ポリシー(commit / コメント / ドキュメントの言語)",
      "  - commit 運用(混在コミットを避ける 等)",
      "-->",
    ],
  },
};

/**
 * The fixed strings of the board page of `basou view`, as plain text so that
 * the server can hand them to the page as JSON. A `{name}` in one is filled in
 * by the page. What a board declares or a record holds (lane names, the
 * meanings of stages, prose) is the user's data and is never translated.
 */
export type BoardPageStrings = {
  pageTitle: string;
  latest: string;
  older: string;
  newer: string;
  loadFailed: string;
  /** Marks what the judge reported, as against what basou measured. */
  reported: string;
  heading: {
    recordedAt: string;
    judgedBy: string;
    complete: string;
    incomplete: string;
  };
  sections: {
    summary: string;
    /** The milestones of the course, under the summary. */
    course: string;
    effort: string;
    matrix: string;
    lanes: string;
    measures: string;
    composition: string;
    turns: string;
    footnotes: string;
  };
  tiles: {
    liveLanes: string;
    liveLanesOf: string;
    blocked: string;
    shelved: string;
    part: string;
    unverified: string;
    openTracks: string;
    decisions: string;
    /** Under the decisions: those not voided, `{n}`. */
    decisionsLive: string;
    /** Under a tile: how much it moved since the previous record, `{delta}`. */
    sincePrevious: string;
    sessions: string;
    sessionsNotVerified: string;
    turns: string;
    notMeasured: string;
  };
  observed: {
    heading: string;
    name: string;
    value: string;
    observedAt: string;
    source: string;
    none: string;
    missing: string;
    missingNoPrevious: string;
    missingPreviousUnreadable: string;
    /** The parts of an http value: `{n}` redirects, the count, the capture as JSON. */
    redirects: string;
    count: string;
    capture: string;
    captureNone: string;
    /** What a JSON pointer read: the count, the value as JSON, or none. */
    jsonCount: string;
    jsonCountNone: string;
    jsonCapture: string;
    jsonCaptureNone: string;
    /** Under an observation's name: the lanes whose sections draw it too, `{list}`. */
    lanes: string;
    /** Marks an observation a group of observe_groups names: `{n}` is the group's number. */
    groupMark: string;
    /** Over the notes of observe_groups, drawn once under the table. */
    groups: string;
    /** In place of what an http value reads off its body, when the status is not 2xx. */
    bodyNotRead: string;
    /** Marks an observation whose value or error moved since the previous record. */
    changed: string;
    /** Marks an observation the previous record did not have (declared since). */
    added: string;
    /** What the previous record held of an observation that moved. */
    before: string;
    beforeNotObserved: string;
    beforeNone: string;
    /** Under the table, when the previous record could not be read. */
    previousUnreadable: string;
  };
  /** The table of every measure the record holds. */
  measures: {
    id: string;
    value: string;
    lanes: string;
    delta: string;
    none: string;
  };
  /** What a record's page draws of the repositories and the components it measured. */
  record: {
    reposUnread: string;
    notMeasuredByVersion: string;
    componentsUnread: string;
    componentsNotMeasured: string;
    noComponentInLane: string;
    uncounted: string;
    /** The line the components in no lane are folded under, with `{n}` of them. */
    uncountedFolded: string;
    unacknowledged: string;
    gone: string;
    goneUnknown: string;
    none: string;
    notFound: string;
    kindChanged: string;
    /** Marks a section, or a tile, whose method changed since the previous record. */
    methodChanged: string;
    /** Under the repositories, when a count moved since the previous record. */
    reposDelta: string;
  };
  effort: {
    elapsed: string;
    days: string;
    from: string;
    fromZone: string;
    active: string;
    daysWorked: string;
    claude: string;
    codex: string;
    /** Under Claude's and Codex's time: each is a union of intervals, not a sum of sessions. */
    toolUnion: string;
    noCodex: string;
    perDay: string;
    /** What the time per day is divided by: the days from the start to today, both included. */
    perDayOver: string;
    perDayWorked: string;
    outputTokens: string;
    withoutTokens: string;
    commits: string;
    milestones: string;
    noMilestones: string;
    /** The board measured now reads no declaration, so it has no milestones to draw. */
    milestonesNotRead: string;
    notMeasured: string;
    dailyTitle: string;
    notClaude: string;
    dayDetail: string;
    cumulativeTitle: string;
    cumulativeDetail: string;
    weeksTitle: string;
    week: string;
    weekOf: string;
    activeDays: string;
    commitColumn: string;
    noDays: string;
  };
  states: {
    done: string;
    part: string;
    blocked: string;
    shelved: string;
    none: string;
    unverified: string;
  };
  matrix: {
    lane: string;
    moved: string;
    /** In a part cell's title: what of its condition could not be confirmed, `{text}`. */
    unconfirmed: string;
    /** The legend's entry for the mark on a part cell with what is left to confirm. */
    unconfirmedKey: string;
    /** The legend's entry for the mark on a cell that moved since the previous record. */
    movedKey: string;
    /** A cell that moved, listed under the matrix: `{lane}`, `{stage}`, `{before}`, `{after}`. */
    movedCell: string;
    /** The row under the lanes: how many lanes are done at each stage. */
    reached: string;
    /** Its cell's title: `{stage}`, the lanes `{done}` and those `{part}`. */
    reachedTitle: string;
    anomalies: string;
    anomaly: string;
  };
  lane: {
    now: string;
    notStarted: string;
    attention: string;
    measures: string;
    /** Over the observations drawn in the lane. */
    observed: string;
    live: string;
    blocked: string;
    unverified: string;
    shelved: string;
  };
  composition: { none: string };
  /** The section of the course: the milestones the operator decided, as the record holds them. */
  course: {
    /** What it is a copy of: `{at}`, when the record was recorded. */
    copyOf: string;
    /** The current and next milestones as they were from the record recorded `{at}`. */
    sameSince: string;
    /** As sameSince, when what came before it is not known (a record could not be read, or the page read back no further). */
    sameSinceUnknown: string;
    /** The current and next milestones changed in the record drawn. */
    changedHere: string;
    /** Some milestones are in a state the page does not know: `{states}`. */
    unknownStates: string;
    /** A stream's heading, `{name}`; noStream for the milestones that name none. */
    stream: string;
    noStream: string;
    /** Before the line of milestones of a stream, for a screen reader. */
    lineLabel: string;
    /** In place of the line, for a stream with no current or next milestone. */
    noAhead: string;
    /** A milestone's state, by its value; one the page does not know is drawn as written. */
    states: Record<"closed" | "dropped" | "current" | "next", string>;
    /** A condition's state, by its value; one the page does not know is drawn as written. */
    conditions: Record<"met" | "not_met" | "unverified", string>;
    /** `{met}` of `{n}` conditions met. */
    progress: string;
    noConditions: string;
    why: string;
    source: string;
    closedOn: string;
    droppedOn: string;
    /** The day a milestone of a state this basou does not know ended. */
    endedOn: string;
    result: string;
    droppedResult: string;
    /** A condition judged another way than in the previous record: `{before}`. */
    movedFrom: string;
    /** The record holds no course, written by `{basou}`, which cannot hold one. */
    notHeld: string;
  };
  turns: { none: string; source: string };
  footnotes: {
    axis: string;
    lastReview: string;
    lastReviewFromRecord: string;
    noReview: string;
    reviewUnknown: string;
    reviewNeeded: string;
    reviewNeededYes: string;
    reviewNeededNo: string;
    reviewNeededUnknown: string;
    /** In place of lastReview and the rest when the record reviews the axis itself. */
    previousReview: string;
    previousReviewFromRecord: string;
    noPreviousReview: string;
    previousReviewUnknown: string;
    reviewNeededBefore: string;
    /** Followed by the review's summary. */
    thisReview: string;
    judgedBy: string;
    reportedNote: string;
    notMeasured: string;
    measuredWith: string;
    /** The sections whose method changed since the previous record, `{list}` of methodEntry. */
    methodsChanged: string;
    /** One of them: its `{section}`, and the versions `{before}` and `{after}`. */
    methodEntry: string;
  };
  unavailable: {
    noBoard: string;
    noRecords: string;
    recordsNotDirectory: string;
    recordsUnreadable: string;
    notFound: string;
    notJson: string;
    unknownVersion: string;
    notARecord: string;
  };
  /** The board measured on the spot, with no record: what basou measures, nothing judged. */
  live: {
    measureNow: string;
    /** Beside the link to measure now: what it counts, before it is followed. */
    measureNowNote: string;
    toRecords: string;
    measuring: string;
    remeasure: string;
    measuredAt: string;
    repos: string;
    repo: string;
    branch: string;
    head: string;
    lastCommit: string;
    commits: string;
    files: string;
    uncommitted: string;
    base: string;
    behind: string;
    ahead: string;
    fetchedAt: string;
    trail: string;
    decisions: string;
    decisionsAll: string;
    reviewGaps: string;
    newestSession: string;
    noSession: string;
    unimported: string;
    unimportedNotMeasured: string;
    byStatus: string;
    byVerdict: string;
    tracks: string;
    noTracks: string;
    components: string;
    noComponents: string;
    note: string;
    judged: string;
  };
  /**
   * How the board is recorded again, which the page cannot do: the request
   * an agent in a session of the workspace is given, to copy.
   */
  ask: {
    /** Before the request, on a record's page; {at} is when the record drawn was recorded. */
    lead: string;
    /** Before the request, on the board measured now; {at} is when the latest record, read, was recorded. */
    leadLatest: string;
    /** Before the request, where the record was not read, so no time is named. */
    leadUndated: string;
    request: string;
    copy: string;
    copied: string;
    copyFailed: string;
  };
};

const BOARD_PAGE_EN: BoardPageStrings = {
  pageTitle: "Progress board",
  latest: "Latest",
  older: "Older record",
  newer: "Newer record",
  loadFailed: "The board could not be loaded: {message}",
  reported: "reported",
  heading: {
    recordedAt: "Recorded {at}",
    judgedBy: "judged by {model}",
    complete: "everything was measured",
    incomplete: "{n} could not be measured",
  },
  sections: {
    summary: "Summary",
    course: "Course: now and next",
    effort: "Period and effort",
    matrix: "Reach matrix",
    lanes: "Where each lane is",
    measures: "Measures",
    composition: "Composition",
    turns: "The operator's turns",
    footnotes: "Footnotes",
  },
  tiles: {
    liveLanes: "Lanes in operation",
    liveLanesOf: "of {n} lanes",
    blocked: "Blocked cells",
    shelved: "Shelved cells",
    part: "Cells partly done",
    unverified: "Cells to confirm",
    openTracks: "Open tracks",
    decisions: "Decisions",
    decisionsLive: "{n} not voided",
    sincePrevious: "{delta} since the previous record",
    sessions: "Sessions in the trail",
    sessionsNotVerified: "{n} not verified",
    turns: "The operator's turns",
    notMeasured: "not measured",
  },
  observed: {
    heading: "Observed outside",
    name: "Name",
    value: "Value",
    observedAt: "Observed",
    source: "Source",
    none: "Nothing was observed outside.",
    missing: "not observed (previous: {value})",
    missingNoPrevious: "not observed (no previous value)",
    missingPreviousUnreadable: "not observed (the previous record could not be read)",
    redirects: "redirects {n}",
    count: "count {n}",
    capture: "capture {value}",
    captureNone: "no capture",
    jsonCount: "json_count {n}",
    jsonCountNone: "no json_count",
    jsonCapture: "json_capture {value}",
    jsonCaptureNone: "no json_capture",
    lanes: "drawn in {list}",
    groupMark: "notes [{n}]",
    groups: "Notes for several observations",
    bodyNotRead: "body not read",
    changed: "changed",
    added: "new",
    before: "previous: {value}",
    beforeNotObserved: "previous: not observed",
    beforeNone: "not in the previous record",
    previousUnreadable:
      "The previous record could not be read, so no observation is marked as changed.",
  },
  measures: {
    id: "Measure",
    value: "Value",
    lanes: "Drawn in",
    delta: "Since the previous record",
    none: "No measures are declared.",
  },
  record: {
    reposUnread: "The record holds no repositories in a shape the page reads.",
    notMeasuredByVersion:
      "A record of version {version} did not measure the base branch, the commits ahead or the last fetch: they are drawn as -, and Behind is its behind_main.",
    componentsUnread: "The record holds no components in a shape the page reads.",
    componentsNotMeasured: "The components were not measured:",
    noComponentInLane: "No component is registered in this lane.",
    uncounted: "Counted in no lane",
    uncountedFolded: "Counted in no lane ({n})",
    unacknowledged: "Found, not registered",
    gone: "Registered or found before, not found now",
    goneUnknown: "not known (the previous record could not be read)",
    none: "none",
    notFound: "not found",
    kindChanged: "was {before} in the previous record",
    methodChanged: "measured another way since the previous record",
    reposDelta: "In brackets: how much a count moved since the previous record.",
  },
  effort: {
    elapsed: "Elapsed",
    days: "{days} days",
    from: "from {date}",
    fromZone: "from {date} ({zone})",
    active: "Active",
    daysWorked: "{n} days worked",
    claude: "Claude",
    codex: "Codex",
    toolUnion: "overlaps counted once, not a sum of sessions",
    noCodex: "no Codex session",
    perDay: "Per day",
    perDayOver: "over {days} days, today included",
    perDayWorked: "{time} a day worked",
    outputTokens: "Output tokens",
    withoutTokens: "imports that recorded no tokens: {n}",
    commits: "Commits since the start: {list}",
    milestones: "Milestones",
    noMilestones: "No milestones declared.",
    milestonesNotRead:
      "The board measured now does not read board.yaml, so it draws no milestones.",
    notMeasured: "not measured",
    dailyTitle: "Active time by day",
    notClaude: "Not Claude (Codex, by hand, in a terminal; not at the same time as Claude)",
    dayDetail: "{date}: active {active} (Claude {claude}, not Claude {other}), commits {commits}",
    cumulativeTitle: "Active time, cumulative",
    cumulativeDetail: "{date}: {total} in all",
    weeksTitle: "By week, from Monday",
    week: "Week",
    weekOf: "week of {date}",
    activeDays: "Days worked",
    commitColumn: "Commits",
    noDays: "There are no days to draw.",
  },
  states: {
    done: "done",
    part: "partly",
    blocked: "blocked",
    shelved: "shelved",
    none: "not started",
    unverified: "unverified",
  },
  matrix: {
    lane: "Lane",
    moved: "was {state} in the previous record",
    unconfirmed: "not confirmed: {text}",
    unconfirmedKey: "partly, the rest to confirm",
    movedKey: "Moved since the previous record",
    movedCell: "{lane} {stage}: {before} \u2192 {after}",
    reached: "Lanes done",
    reachedTitle: "{stage}: lanes done {done}, lanes partly done {part}",
    anomalies: "Out of order",
    anomaly: "{lane} {stage} is {state} before {before}, which is done or begun",
  },
  lane: {
    now: "Now at {stage} {meaning} ({state})",
    notStarted: "No stage done or begun",
    attention: "Blocked, shelved or unverified",
    measures: "Measured",
    observed: "Observed outside",
    live: "in operation",
    blocked: "blocked",
    unverified: "has cells to confirm",
    shelved: "has shelved cells",
  },
  composition: { none: "No ratios are declared." },
  course: {
    copyOf:
      "A copy, as of this record ({at}), of the milestones the operator decided: what each was copied from is its source.",
    sameSince: "The current and next milestones are as they were in the record of {at}.",
    sameSinceUnknown:
      "The current and next milestones are as they were in the record of {at}, and may have been so before it.",
    changedHere: "The current and next milestones changed in this record.",
    unknownStates:
      "Some milestones are in a state this basou does not know ({states}): the record may be from a later release.",
    stream: "Stream: {name}",
    noStream: "Milestones of no named stream",
    lineLabel: "Closed, now and next",
    noAhead: "This stream has no current or next milestone.",
    states: { closed: "Closed", dropped: "Dropped", current: "Now", next: "Next" },
    conditions: { met: "met", not_met: "not met", unverified: "cannot be confirmed here" },
    progress: "{met} of {n} conditions met",
    noConditions: "No condition for its end has been decided.",
    why: "Why: ",
    source: "Source: {source}",
    closedOn: "Closed {date}",
    droppedOn: "Dropped {date}",
    endedOn: "Ended {date}",
    result: "Result: ",
    droppedResult: "How it was dropped (why, and what replaced it): ",
    movedFrom: "was {before}",
    notHeld:
      "This record holds no milestones: basou {basou}, which recorded it, cannot hold them, while a record before it does.",
  },
  turns: { none: "Nothing is waiting on the operator.", source: "source: {source}" },
  footnotes: {
    axis: "Axis v{version}",
    lastReview: "last reviewed {date} by {model} (declared)",
    lastReviewFromRecord: "last reviewed {date} by {model} (record {record})",
    noReview: "no review on record",
    reviewUnknown: "the last review is not known (a record that may hold it could not be read)",
    reviewNeeded: "Review needed: {answer}",
    reviewNeededYes: "yes",
    reviewNeededNo: "no",
    reviewNeededUnknown: "not known",
    previousReview: "previous review {date} by {model} (declared)",
    previousReviewFromRecord: "previous review {date} by {model} (record {record})",
    noPreviousReview: "no review before this one on record",
    previousReviewUnknown:
      "the previous review is not known (a record that may hold it could not be read)",
    reviewNeededBefore: "Review needed before this record: {answer}",
    thisReview: "This record reviews the axis (triggers: {triggers}): ",
    judgedBy: "The cells and prose were written by {model}, as it reported itself.",
    reportedNote:
      "Marked reported: what the judge wrote (cells, prose and observations outside). Everything else was measured by basou.",
    notMeasured: "Not measured",
    measuredWith: "Measured with basou {basou}{build}.",
    methodsChanged:
      "Measured another way since the previous record: {list}. What moved in these sections may be the method's doing as well as the work's.",
    methodEntry: "{section} {before} \u2192 {after}",
  },
  unavailable: {
    noBoard:
      "The board page shows the records beside board/board.yaml in the workspace, which is read only when the manifest declares this workspace's own repo (path: .) private.",
    noRecords:
      "The board has no record yet. Declare the board in board/board.yaml and write a record with basou board record; it is drawn here.",
    recordsNotDirectory:
      "The records/ beside board/board.yaml is not a directory (a symlink or a file).",
    recordsUnreadable: "The records/ beside board/board.yaml could not be read.",
    notFound: "There is no record {record}.",
    notJson: "The record {record} could not be read as JSON.",
    unknownVersion:
      "The record {record} is of record_version {version}, which this basou does not draw.",
    notARecord: "The record {record} is not in the shape of a record.",
  },
  live: {
    measureNow: "Measure now",
    measureNowNote:
      "Counts commits, sessions and the like now, without waiting for a record. No AI judges anything, and nothing is recorded.",
    toRecords: "Recorded board",
    measuring: "Measuring the workspace...",
    remeasure: "Measure again",
    measuredAt: "Measured {at}, on the spot (not a record)",
    repos: "Repositories",
    repo: "Repository",
    branch: "Branch",
    head: "HEAD",
    lastCommit: "Last commit",
    commits: "Commits",
    files: "Files",
    uncommitted: "Uncommitted",
    base: "Base branch",
    behind: "Behind",
    ahead: "Ahead",
    fetchedAt: "Last fetch",
    trail: "Trail",
    decisions: "Decisions",
    decisionsAll: "{n} in all, voided ones included",
    reviewGaps: "Review gaps",
    newestSession: "Newest session",
    noSession: "no session",
    unimported: "not imported: {new} new, {updated} updated, {unverifiable} unverifiable",
    unimportedNotMeasured: "sessions not imported: not measured",
    byStatus: "Sessions by basou verify status: {list}",
    byVerdict: "Units of work by basou review-gaps verdict: {list}",
    tracks: "Open tracks",
    noTracks: "No open track.",
    components: "Components",
    noComponents: "No component was found.",
    note: "basou counted these now from this project's repos and trail, without waiting for a record (commits, sessions and the like). No AI judges anything, and nothing is recorded.",
    judged:
      "The reach matrix, the lanes and the operator's turns are drawn from a record: declare the board in board/board.yaml, have an agent judge it, and record it with basou board record.",
  },
  ask: {
    lead: "This board is the record of {at}. To make a new one, send this to the AI working on this project:",
    leadLatest:
      "The latest board is the record of {at}. To make a new one, send this to the AI working on this project:",
    leadUndated: "To make a new board, send this to the AI working on this project:",
    request: "Record the progress board again, following the steps basou board guide prints.",
    copy: "Copy",
    copied: "Copied.",
    copyFailed: "Could not copy: select the request and copy it.",
  },
};

const BOARD_PAGE_JA: BoardPageStrings = {
  pageTitle: "進捗盤",
  latest: "最新",
  older: "前の記録",
  newer: "次の記録",
  loadFailed: "盤を読み込めませんでした: {message}",
  reported: "申告",
  heading: {
    recordedAt: "{at} に記録",
    judgedBy: "判定 {model}",
    complete: "すべて測れた",
    incomplete: "{n} 件が測れなかった",
  },
  sections: {
    summary: "サマリー",
    course: "今と次の節目",
    effort: "期間と労力",
    matrix: "到達マトリクス",
    lanes: "レーンごとの現在地",
    measures: "測った値の一覧",
    composition: "構成比",
    turns: "operator の手番",
    footnotes: "脚注",
  },
  tiles: {
    liveLanes: "稼働に届いたレーン",
    liveLanesOf: "{n} レーン中",
    blocked: "止まっているセル",
    shelved: "棚上げのセル",
    part: "部分到達のセル",
    unverified: "確かめを待つセル",
    openTracks: "未完トラック",
    decisions: "判断",
    decisionsLive: "void でないもの {n}",
    sincePrevious: "前回から {delta}",
    sessions: "証跡の session",
    sessionsNotVerified: "verified でないもの {n}",
    turns: "operator の手番",
    notMeasured: "測れなかった",
  },
  observed: {
    heading: "外の観測",
    name: "項目",
    value: "値",
    observedAt: "観測",
    source: "出所",
    none: "外の観測はない。",
    missing: "未確認（前回値: {value}）",
    missingNoPrevious: "未確認（前回値なし）",
    missingPreviousUnreadable: "未確認（前回の記録が読めない）",
    redirects: "リダイレクト {n}",
    count: "件数 {n}",
    capture: "capture {value}",
    captureNone: "capture なし",
    jsonCount: "json_count {n}",
    jsonCountNone: "json_count なし",
    jsonCapture: "json_capture {value}",
    jsonCaptureNone: "json_capture なし",
    lanes: "描くレーン: {list}",
    groupMark: "共通の注意 [{n}]",
    groups: "いくつかの観測に共通の注意",
    bodyNotRead: "本文は読まない",
    changed: "変化",
    added: "新規",
    before: "前回: {value}",
    beforeNotObserved: "前回: 未確認",
    beforeNone: "前回の記録には無い",
    previousUnreadable: "前の記録を読めないので、変化した観測に印を付けていない。",
  },
  measures: {
    id: "measure",
    value: "値",
    lanes: "描くレーン",
    delta: "前回からの増減",
    none: "measure の宣言はない。",
  },
  record: {
    reposUnread: "この記録の repo は、ページが読める形をしていない。",
    notMeasuredByVersion:
      "版 {version} の記録は、比べる branch・進み・最後の fetch を測っていない（- で描く）。遅れはこの記録の behind_main。",
    componentsUnread: "この記録の構成要素は、ページが読める形をしていない。",
    componentsNotMeasured: "構成要素は測れなかった:",
    noComponentInLane: "このレーンに登録した構成要素はない。",
    uncounted: "どのレーンにも数えない",
    uncountedFolded: "どのレーンにも数えない（{n}）",
    unacknowledged: "見つかったが登録していない",
    gone: "登録していた・前回見つかったが、今回見つからない",
    goneUnknown: "分からない（前回の記録が読めない）",
    none: "なし",
    notFound: "見つからない",
    kindChanged: "前回は {before}",
    methodChanged: "前回から測り方が変わった",
    reposDelta: "括弧の中は、前回の記録からの増減。",
  },
  effort: {
    elapsed: "経過",
    days: "{days} 日",
    from: "{date} から",
    fromZone: "{date} から（{zone}）",
    active: "実働",
    daysWorked: "{n} 日に分布",
    claude: "Claude",
    codex: "Codex",
    toolUnion: "重なりは 1 回だけ数えた時間（session ごとの合計ではない）",
    noCodex: "Codex の session なし",
    perDay: "1 日あたり",
    perDayOver: "今日を含む {days} 日で割った値",
    perDayWorked: "動いた日だけなら {time}",
    outputTokens: "出力トークン",
    withoutTokens: "トークンを記録しなかった取り込み {n}",
    commits: "開始日以降の commit: {list}",
    milestones: "節目",
    noMilestones: "節目の宣言はない。",
    milestonesNotRead: "その場の盤は board.yaml を読まないので、節目は描かない。",
    notMeasured: "測れなかった",
    dailyTitle: "日ごとの実働",
    notClaude: "Claude 以外（Codex・人手・端末など。Claude と重ならない分）",
    dayDetail: "{date}: 実働 {active}（Claude {claude} / Claude 以外 {other}）· commit {commits}",
    cumulativeTitle: "実働の累積",
    cumulativeDetail: "{date}: 累計 {total}",
    weeksTitle: "週ごと（月曜から）",
    week: "週",
    weekOf: "{date} 週",
    activeDays: "動いた日",
    commitColumn: "commit",
    noDays: "描く日がない。",
  },
  states: {
    done: "到達",
    part: "部分到達",
    blocked: "止まっている",
    shelved: "棚上げ",
    none: "未着手",
    unverified: "未確認",
  },
  matrix: {
    lane: "レーン",
    moved: "前回は {state}",
    unconfirmed: "確かめていない: {text}",
    unconfirmedKey: "部分到達（残りは確かめを待つ）",
    movedKey: "前回の記録から動いた",
    movedCell: "{lane} の {stage}: {before} \u2192 {after}",
    reached: "到達したレーン",
    reachedTitle: "{stage}: 到達 {done}・部分到達 {part}",
    anomalies: "順序の破れ",
    anomaly: "{lane} の {stage} は {state} なのに、後の {before} は到達か部分到達",
  },
  lane: {
    now: "いまの段 {stage} {meaning}（{state}）",
    notStarted: "到達・部分到達の段はない",
    attention: "止まり・棚上げ・未確認",
    measures: "測った値",
    observed: "外の観測",
    live: "稼働",
    blocked: "止まっている",
    unverified: "確かめを待つ",
    shelved: "棚上げあり",
  },
  composition: { none: "構成比の宣言はない。" },
  course: {
    copyOf: "operator が決めた節目の、この記録をした日（{at}）の写し。正本は各節目の出所。",
    sameSince: "今と次の節目は {at} の記録から変わっていない。",
    sameSinceUnknown:
      "今と次の節目は {at} の記録から変わっていない。この日より前から同じかもしれない。",
    changedHere: "今と次の節目はこの記録で変わった。",
    unknownStates: "この basou が知らない状態の節目がある（{states}）。後の版の記録かもしれない。",
    stream: "流れ: {name}",
    noStream: "流れの名前のない節目",
    lineLabel: "閉じた節目・今・次",
    noAhead: "この流れに今と次の節目は無い。",
    states: { closed: "閉じた", dropped: "外れた", current: "今", next: "次" },
    conditions: { met: "満たした", not_met: "まだ", unverified: "ここからは確かめられない" },
    progress: "条件 {n} つのうち {met} つを満たした",
    noConditions: "終わりの条件は決まっていない。",
    why: "なぜ: ",
    source: "出所: {source}",
    closedOn: "{date} に閉じた",
    droppedOn: "{date} に外れた",
    endedOn: "{date} に終わった",
    result: "結果: ",
    droppedResult: "どう外れたか（理由と、置き換わった先）: ",
    movedFrom: "前は{before}",
    notHeld:
      "この記録は節目を持てない版（basou {basou}）で書かれ、節目を持たない。前の記録には節目がある。",
  },
  turns: { none: "operator の手番はない。", source: "出所: {source}" },
  footnotes: {
    axis: "軸 v{version}",
    lastReview: "最終見直し {date}・{model}（宣言）",
    lastReviewFromRecord: "最終見直し {date}・{model}（記録 {record}）",
    noReview: "見直しの記録なし",
    reviewUnknown: "前回の見直しは分からない（それを含みうる記録が読めない）",
    reviewNeeded: "見直しの要否: {answer}",
    reviewNeededYes: "要",
    reviewNeededNo: "不要",
    reviewNeededUnknown: "分からない",
    previousReview: "前回の見直し {date}・{model}（宣言）",
    previousReviewFromRecord: "前回の見直し {date}・{model}（記録 {record}）",
    noPreviousReview: "前回の見直しの記録なし",
    previousReviewUnknown: "前回の見直しは分からない（それを含みうる記録が読めない）",
    reviewNeededBefore: "この記録の前の見直しの要否: {answer}",
    thisReview: "この記録で軸を見直した（きっかけ: {triggers}）: ",
    judgedBy: "セルと文章を書いたのは {model}（自己申告）。",
    reportedNote:
      "「申告」の印は、判定したモデルが書いたもの（セル・文章・外の観測）。それ以外は basou が測った値。",
    notMeasured: "測れなかったもの",
    measuredWith: "測った basou {basou}{build}。",
    methodsChanged:
      "前回の記録から測り方の版が変わった節: {list}。この節の値の動きには、作業だけでなく測り方の変化も入る。",
    methodEntry: "{section} {before} \u2192 {after}",
  },
  unavailable: {
    noBoard:
      "盤のページは workspace の board/board.yaml の隣の記録を描く。board/board.yaml を読むのは、manifest がこの workspace の repo（path: .）を private と宣言しているときだけ。",
    noRecords:
      "盤の記録はまだない。board/board.yaml に盤を宣言し、basou board record で記録を書くと、ここに描かれる。",
    recordsNotDirectory:
      "board/board.yaml の隣の records/ がディレクトリでない（symlink かファイル）。",
    recordsUnreadable: "board/board.yaml の隣の records/ を読めない。",
    notFound: "記録 {record} はない。",
    notJson: "記録 {record} を JSON として読めない。",
    unknownVersion: "記録 {record} は record_version {version} で、この basou はこの版を描けない。",
    notARecord: "記録 {record} は記録の形をしていない。",
  },
  live: {
    measureNow: "いま測る",
    measureNowNote:
      "記録を待たずに、commit や session の数などを今数える。AI の判定は入らず、記録にも残らない。",
    toRecords: "記録の盤へ",
    measuring: "workspace を測っています...",
    remeasure: "測り直す",
    measuredAt: "{at} にその場で測った（記録ではない）",
    repos: "repo",
    repo: "repo",
    branch: "branch",
    head: "HEAD",
    lastCommit: "最終 commit",
    commits: "commit 数",
    files: "ファイル数",
    uncommitted: "未 commit",
    base: "比べる branch",
    behind: "遅れ",
    ahead: "進み",
    fetchedAt: "最後の fetch",
    trail: "証跡",
    decisions: "判断",
    decisionsAll: "取り消したものを含めて {n}",
    reviewGaps: "レビューの抜け",
    newestSession: "最新の session",
    noSession: "session なし",
    unimported: "未取り込み: 新規 {new}・更新 {updated}・確かめられない {unverifiable}",
    unimportedNotMeasured: "未取り込み: 測れなかった",
    byStatus: "basou verify の状態ごとの session: {list}",
    byVerdict: "basou review-gaps の判定ごとの作業の単位: {list}",
    tracks: "未完トラック",
    noTracks: "未完トラックはない。",
    components: "構成要素",
    noComponents: "見つかった構成要素はない。",
    note: "記録を待たずに、basou がこの案件の repo と証跡から今数えた値（commit や session の数など）。AI の判定は入らず、記録にも残らない。",
    judged:
      "到達マトリクス・レーン・operator の手番は、判定の記録から描かれる。board/board.yaml に盤を宣言し、AI に判定させて basou board record で記録すると、ここに出る。",
  },
  ask: {
    lead: "この盤は {at} の記録。新しくするには、この案件の AI に次の文を送る:",
    leadLatest: "最新の盤は {at} の記録。新しくするには、この案件の AI に次の文を送る:",
    leadUndated: "盤を新しくするには、この案件の AI に次の文を送る:",
    request: "進捗盤を記録し直して。手順は basou board guide が出すとおりに。",
    copy: "コピー",
    copied: "コピーした。",
    copyFailed: "コピーできなかった。依頼の文を選んでコピーする。",
  },
};

/** The fixed strings of the board page for a resolved view language. */
export function boardPageStrings(language: ViewLanguage): BoardPageStrings {
  return language === "ja" ? BOARD_PAGE_JA : BOARD_PAGE_EN;
}

/**
 * The words `basou board init` writes into a board.yaml it prints, in the
 * anchor's language: the board's title, what each stage means by default,
 * the sample lane a board starts with and the comments that say what to
 * change. They are the user's data once printed: a board may change them all.
 */
export type BoardInitStrings = {
  /** `{name}` is the workspace's name in the manifest. */
  title: string;
  stages: Record<"01" | "02" | "03" | "04" | "05" | "06", string>;
  lane: { name: string; about: string; note: string };
  comments: {
    head: string;
    stages: string;
    lanes: string;
    measures: string;
    observe: string;
    components: string;
    axis: string;
    effort: string;
    /** The start is today in UTC: this host's zone has no name. */
    effortToday: string;
    timeZone: string;
    milestones: string;
  };
};

const BOARD_INIT_EN: BoardInitStrings = {
  title: "{name} progress board",
  stages: {
    "01": "Concept — a document says what the lane is for",
    "02": "Spec — what to build and how is decided",
    "03": "Built — working code is in a repo and its tests pass",
    "04": "Merged — it is on main",
    "05": "Open — its users can get it",
    "06": "Live — it is in use",
  },
  lane: {
    name: "A lane: who uses what",
    about: "Replace this lane with the board's own, cut by who uses what, not by repo",
    note: "What to mind when judging this lane",
  },
  comments: {
    head: "A progress board, printed by `basou board init`. Change it to fit this workspace, then check it with `basou board measure`; `basou board guide` prints the steps that judge and record it.",
    stages:
      "The six stages are fixed; only what each means is the board's. Keep 04 (merged) apart from 05 (in users' hands). `look` and `notes` say what to look at and mind when judging a stage.",
    lanes: "At least one lane. Its id is lowercase ASCII and stays: records join on it.",
    measures:
      "What to measure in the repos (file_count, dir_count, line_count, match_count, regex_capture, json_length, file_name, file_paths, trail_count), and their sums and differences (total). Each is drawn in the board page's table of measures, and one with a lane, or a list of lanes, in each one's section of the page too.",
    observe:
      "What to observe outside basou (npm_version, github_release, github_open_issues, github_open_prs, github_ci, github_check, page_version, http, manual), each with notes on what to mind when making it if need be, and a lane, or a list of lanes, whose sections of the page draw it too. An http observation may read a body that is JSON by a JSON pointer: json_count_pointer counts the entries there, json_capture_pointer takes the value there. Notes for several observations at once go under observe_groups, each { keys: [...], notes: [...] }. basou never makes these; the guide says how.",
    components:
      "Left empty: the first measure names every component it finds, and the axis review registers each with its lanes or '-' and a note. A directory no built-in marker finds (content, scripts) is registered with a marker: a glob, from it, of the files that mark it.",
    axis: "Raise version when a lane is added or removed or a stage's meaning changes.",
    effort: "start is the day of the first session (today when there is none).",
    effortToday:
      "start is today in UTC: this host's time zone has no name, so the day of the first session is not known. Set start to the day the work began.",
    timeZone:
      "This host's time zone has no name a board can declare: write effort.time_zone (such as Asia/Tokyo), or the days are counted in an unnamed zone or not at all.",
    milestones:
      "Days marked on the period and effort chart, each { date: YYYY-MM-DD, label, ref }: only days on which something happened (a release, a launch, the start of the work), never a plan or a target date, with ref saying where it can be checked (a tag and its commit, or a decision id in full). date is the day in the board's time zone (.basou/decisions.md dates a decision by its day in UTC, which can be a day apart). A board moved from another keeps here the milestones it had that happened, and leaves out those that were only planned.",
  },
};

const BOARD_INIT_JA: BoardInitStrings = {
  title: "{name} 進捗盤",
  stages: {
    "01": "構想 — そのレーンが何をするものかを書いた文書がある",
    "02": "仕様 — 何をどう作るかが決まっている",
    "03": "実装 — 動くコードが repo にあり、テストが通る",
    "04": "統合 — main に入っている",
    "05": "開通 — 利用者が手に取れる",
    "06": "稼働 — 実際に使われている",
  },
  lane: {
    name: "レーンの名前（誰が使う何か）",
    about: "このレーンを、この盤のレーンに切り直す。repo ではなく「誰が使う何か」で切る",
    note: "このレーンを判定するときの注意",
  },
  comments: {
    head: "進捗盤の宣言（basou board init が出した雛形）。この workspace に合わせて直し、basou board measure で確かめる。判定と記録の手順は basou board guide が出す。",
    stages:
      "6 段の id は固定で、盤が決めるのは意味だけ。04 統合（main に入った）と 05 開通（利用者が手に取れる）を分ける。look と notes は、その段を判定するときに見るものと注意。",
    lanes: "レーンは 1 本以上。id は小文字の ASCII で、記録の照合に使うので変えない。",
    measures:
      "repo の中で測るもの（file_count・dir_count・line_count・match_count・regex_capture・json_length・file_name・file_paths・trail_count）と、それらの和と差（total）。どれも盤のページの measure の一覧に描かれ、lane（1 つのレーンか、レーンの並び）を付けたものはそれぞれのレーンの節にも描かれる。",
    observe:
      "basou の外で観測するもの（npm_version・github_release・github_open_issues・github_open_prs・github_ci・github_check・page_version・http・manual）。取るときの注意があれば notes に書く。lane（1 つのレーンか、レーンの並び）を付けたものは、それぞれのレーンの節にも描かれる。http は JSON の本文を JSON pointer で読める（json_count_pointer は指す先の要素の数、json_capture_pointer は指す先の値）。いくつかの観測に共通の注意は、observe_groups に { keys: [...], notes: [...] } で書く。basou は取りに行かない。取り方は guide が出す。",
    components:
      "空のままでよい。最初の measure が見つけた構成要素を全部名指しし、軸の見直しで各要素をレーンに（数えないなら '-' と note で）登録する。組み込みの印で見つからないディレクトリ（データ・スクリプト）は marker（そのディレクトリから見た、印にするファイルの glob）を付けて登録する。",
    axis: "レーンの増減や段の意味を変えたら version を上げる。",
    effort: "start は最初の session の日（session が無ければ今日）。",
    effortToday:
      "start は UTC の今日。このホストの time zone に名前が無く、最初の session の日が分からないため。仕事を始めた日に直す。",
    timeZone:
      "このホストの time zone に、盤に書ける名前が無い。effort.time_zone（例 Asia/Tokyo）を書かないと、期間と労力は名前の無い zone で数えられるか、測られない。",
    milestones:
      "期間と労力の図に印を付ける日。各 { date: YYYY-MM-DD, label, ref }。何かが起きた日（出荷・公開・作業の開始）だけを書き、予定や目標の日は書かない。ref に確かめられる出所（tag とその commit、または完全な decision の ID）を書く。date は盤の time zone の日（.basou/decisions.md の決定日は UTC の日なので、1 日ずれることがある）。他の盤から移すときは、起きた節目をここに移し、予定だけだったものは移さない。",
  },
};

/** The words `basou board init` writes, for a resolved view language. */
export function boardInitStrings(language: ViewLanguage): BoardInitStrings {
  return language === "ja" ? BOARD_INIT_JA : BOARD_INIT_EN;
}

/**
 * What a hook shows the PERSON at the tool, in the workspace's view language.
 * What a hook hands the agent stays in English, like the rest of its prompts.
 */
export type HookNoticeStrings = {
  /**
   * A turn that added something ended with something not recorded.
   * `decisions` / `review` say what; at least one is true. `agent` is whose turn
   * it was. `not_running` is said of Codex only, which runs a hook only once it
   * is trusted.
   */
  unrecorded: (
    missing: { decisions: boolean; review: boolean },
    reminder: HookReminderState,
    agent?: "Codex" | "Claude",
  ) => string;
  /**
   * The same for a turn in which Codex was asked, while it worked, to record its
   * decisions and next step: that it recorded nothing can be its answer.
   */
  askedInTurn: string;
  /** A record the agent tried to make was lost; the agent was told why. */
  notRecorded: string;
};

/**
 * What becomes of the agent's reminder: basou's UserPromptSubmit hook hands it
 * over with the user's next message; Codex does not run that hook; or it was
 * handed over with a message already, and is not again for the same work.
 */
export type HookReminderState = "next_message" | "not_running" | "given";

const HOOK_NOTICE_EN: HookNoticeStrings = {
  unrecorded: (missing, reminder, agent = "Codex") => {
    const what = [
      ...(missing.decisions ? ["no decisions or next step"] : []),
      ...(missing.review ? ["no review of what it shipped"] : []),
    ].join(", and ");
    const then: Record<HookReminderState, string> = {
      next_message: `${agent} is reminded with your next message; if you are finishing here, ask it to record that now.`,
      not_running:
        "basou's UserPromptSubmit hook is not registered, trusted and turned on in Codex, so Codex may not be reminded: ask it to record that now, and see 'basou hook status codex'.",
      given: `${agent} was reminded ${agent === "Codex" ? "once" : "already"} and is not reminded again for the same work; if there is something to keep, ask it to record that.`,
    };
    return `basou: this session has recorded ${what}. ${then[reminder]}`;
  },
  askedInTurn:
    "basou: Codex was already asked, while it worked, to record its decisions and next step, and it recorded neither. If there is nothing to keep, leave it at that; if there is, ask it to record that. It is asked once more with your next message.",
  notRecorded:
    "basou: Codex tried to record something in this session, and it was not saved. Codex was told why; if you want it kept, ask it what is missing.",
};

const HOOK_NOTICE_JA: HookNoticeStrings = {
  unrecorded: (missing, reminder, agent = "Codex") => {
    const review = "出荷した変更のレビュー";
    const what = !missing.review
      ? "判断も次の一手も"
      : missing.decisions
        ? `判断も次の一手も、${review}も`
        : `${review}が`;
    const then: Record<HookReminderState, string> = {
      next_message: `次のメッセージを送ると、記録のお願いが ${agent} に渡ります。ここで終えるなら、今 ${agent} に記録を頼んでください。`,
      not_running:
        "basou の UserPromptSubmit hook が Codex で登録・信頼・オンのどれかになっていないため、次のメッセージを送っても、お願いが渡らないことがあります。今 Codex に記録を頼み、`basou hook status codex` を確かめてください。",
      given: `記録のお願いは${agent === "Codex" ? "一度" : "もう"} ${agent} に渡したので、同じ作業についてはもう渡りません。残したいことがあれば、${agent} に記録を頼んでください。`,
    };
    return `basou: この会話では、${what}、まだ記録されていません。${then[reminder]}`;
  },
  askedInTurn:
    "basou: 判断と次の一手の記録は、作業の途中で Codex にお願い済みです。Codex はどちらも記録しませんでした。残すものが無ければ、このままで構いません。残したいものがあれば、Codex に記録を頼んでください。次のメッセージのときにも、もう一度だけお願いします。",
  notRecorded:
    "basou: Codex がこの会話で残そうとした記録は、保存されていません。理由は Codex に伝えました。残したいときは、何が足りないかを Codex に聞いてください。",
};

/** The notices a hook shows the user, for a resolved view language. */
export function hookNoticeStrings(language: ViewLanguage): HookNoticeStrings {
  return language === "ja" ? HOOK_NOTICE_JA : HOOK_NOTICE_EN;
}
