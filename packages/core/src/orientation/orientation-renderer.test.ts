import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { viewStrings } from "../lib/view-strings.js";
import { LOCAL_CLI_EVENT_SOURCE } from "../schemas/shared.schema.js";
import type { TaskStatus } from "../schemas/task.schema.js";
import { type BasouPaths, ensureBasouDirectory } from "../storage/basou-dir.js";
import { createManifest, writeManifest } from "../storage/manifest.js";
import {
  NEXT_STEP_MAX,
  ORIENTATION_BODY_BUDGET,
  ORIENTATION_DELIVERED_MAX,
  ORIENTATION_HOST_MAX,
  ORIENTATION_LIST_MAX,
  ORIENTATION_SECTION_BUDGET,
  ORIENTATION_TEXT_MAX,
  renderOrientation,
  summarizeOrientation,
  withholdOrientationLines,
} from "./orientation-renderer.js";

const FIXED_WS_ID = "ws_01HXABCDEF1234567890ABCDEF";
const FIXED_NOW_ISO = "2026-05-09T03:00:00.000Z";

const SES = (s: string): string => `ses_01HXABCDEF1234567890ABC${s}`;
const EVT = (s: string): string => `evt_01HXABCDEF1234567890ABC${s}`;
const DEC = (s: string): string => `decision_01HXABCDEF1234567890ABC${s}`;
const APPR = (s: string): string => `appr_01HXABCDEF1234567890ABC${s}`;
const TASK = (s: string): string => `task_01HXABCDEF1234567890ABC${s}`;

let workDir: string | undefined;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "basou-orient-test-"));
});

afterEach(async () => {
  while (separateWorkDirs.length > 0) {
    const dir = separateWorkDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
  if (workDir !== undefined) {
    await rm(workDir, { recursive: true, force: true });
    workDir = undefined;
  }
});

function getWorkDir(): string {
  if (workDir === undefined) throw new Error("workDir not initialized");
  return workDir;
}

async function setupPaths(): Promise<BasouPaths> {
  return ensureBasouDirectory(getWorkDir());
}

/** A workspace of its own, for tests that compare two or more side by side.
 *  `setupPaths` hands back the one per-test directory, so calling it twice
 *  mutates a single workspace in sequence rather than building separate ones.
 *  Each directory handed out here is removed in `afterEach`. */
const separateWorkDirs: string[] = [];
async function setupSeparatePaths(): Promise<BasouPaths> {
  const dir = await mkdtemp(join(tmpdir(), "basou-orient-alt-"));
  separateWorkDirs.push(dir);
  return ensureBasouDirectory(dir);
}

async function placeSession(
  paths: BasouPaths,
  fixture: {
    id: string;
    status?: string;
    startedAt?: string;
    endedAt?: string;
    source?: string;
    label?: string;
    relatedFiles?: string[];
    workingDirectory?: string;
  },
  events?: string,
): Promise<void> {
  const sessionDir = join(paths.sessions, fixture.id);
  await mkdir(sessionDir, { recursive: true });
  const yaml = stringify({
    schema_version: "0.1.0",
    session: {
      id: fixture.id,
      label: fixture.label ?? `fixture ${fixture.id.slice(-3)}`,
      task_id: null,
      workspace_id: FIXED_WS_ID,
      source: { kind: fixture.source ?? "terminal", version: "0.1.0" },
      started_at: fixture.startedAt ?? "2026-05-08T11:00:00+09:00",
      ...(fixture.endedAt !== undefined ? { ended_at: fixture.endedAt } : {}),
      status: fixture.status ?? "completed",
      working_directory: fixture.workingDirectory ?? "/tmp/fixture",
      invocation: { command: "echo", args: [], exit_code: 0 },
      related_files: fixture.relatedFiles ?? [],
      events_log: "events.jsonl",
    },
  });
  await writeFile(join(sessionDir, "session.yaml"), yaml);
  if (events !== undefined) await writeFile(join(sessionDir, "events.jsonl"), events);
}

function startedLine(id: string, evt: string, occurredAt: string): string {
  return `${JSON.stringify({
    schema_version: "0.1.0",
    type: "session_started",
    id: EVT(evt),
    session_id: id,
    occurred_at: occurredAt,
    source: "human",
  })}\n`;
}

function endedLine(id: string, evt: string, occurredAt: string): string {
  return `${JSON.stringify({
    schema_version: "0.1.0",
    type: "session_ended",
    id: EVT(evt),
    session_id: id,
    occurred_at: occurredAt,
    source: "human",
  })}\n`;
}

function decisionLine(
  id: string,
  evt: string,
  decisionId: string,
  title: string,
  occurredAt: string,
  opts?: { kind?: "decision" | "track"; rationale?: string | null; source?: string },
): string {
  return `${JSON.stringify({
    schema_version: "0.1.0",
    type: "decision_recorded",
    id: EVT(evt),
    session_id: id,
    occurred_at: occurredAt,
    source: opts?.source ?? "human",
    decision_id: decisionId,
    title,
    ...(opts?.kind !== undefined ? { kind: opts.kind } : {}),
    ...(opts?.rationale !== undefined ? { rationale: opts.rationale } : {}),
  })}\n`;
}

function taskCreatedLine(sessionId: string, evt: string, taskId: string, title: string): string {
  return `${JSON.stringify({
    schema_version: "0.1.0",
    type: "task_created",
    id: EVT(evt),
    session_id: sessionId,
    occurred_at: "2026-05-08T14:00:00+09:00",
    source: "human",
    task_id: taskId,
    title,
  })}\n`;
}

function voidLine(
  id: string,
  evt: string,
  decisionId: string,
  occurredAt: string,
  extra?: { reason?: string; superseded_by?: string },
): string {
  return `${JSON.stringify({
    schema_version: "0.1.0",
    type: "decision_voided",
    id: EVT(evt),
    session_id: id,
    occurred_at: occurredAt,
    source: "local-cli",
    decision_id: decisionId,
    ...extra,
  })}\n`;
}

function noteLine(
  id: string,
  evt: string,
  body: string,
  occurredAt: string,
  kind?: "note" | "next_step",
): string {
  return `${JSON.stringify({
    schema_version: "0.1.0",
    type: "note_added",
    id: EVT(evt),
    session_id: id,
    occurred_at: occurredAt,
    // `basou note` / `basou session note` both write source: local-cli.
    source: "local-cli",
    body,
    ...(kind !== undefined ? { kind } : {}),
  })}\n`;
}

async function placeTaskFile(
  paths: BasouPaths,
  fixture: {
    id: string;
    title: string;
    status: TaskStatus;
    sessionId: string;
    linkedSessions?: ReadonlyArray<string>;
  },
): Promise<void> {
  const yaml = stringify({
    schema_version: "0.1.0",
    task: {
      id: fixture.id,
      title: fixture.title,
      status: fixture.status,
      created_at: "2026-05-08T11:00:00+09:00",
      updated_at: "2026-05-08T11:00:00+09:00",
      workspace_id: FIXED_WS_ID,
      created_in_session: fixture.sessionId,
      linked_sessions: fixture.linkedSessions ?? [fixture.sessionId],
    },
  });
  await writeFile(join(paths.tasks, `${fixture.id}.md`), `---\n${yaml}---\n\n`);
}

async function placePendingApproval(
  paths: BasouPaths,
  fixture: {
    id: string;
    sessionId: string;
    risk?: string;
    kind?: string;
    reason?: string;
    expiresAt?: string | null;
  },
): Promise<void> {
  const yaml = stringify({
    schema_version: "0.1.0",
    id: fixture.id,
    session_id: fixture.sessionId,
    created_at: "2026-05-08T11:00:00+09:00",
    status: "pending",
    risk_level: fixture.risk ?? "high",
    action: { kind: fixture.kind ?? "command", command: "deploy.sh" },
    reason: fixture.reason ?? "deploy to production",
    expires_at: fixture.expiresAt ?? null,
  });
  await writeFile(join(paths.approvals.pending, `${fixture.id}.yaml`), yaml);
}

// The zero-task line distinguishes "never used tasks here" from "nothing pending";
// see orientation-renderer's in-flight block.
const NO_TASKS_LINE = "(no tasks recorded)";
const NO_IN_FLIGHT_LINE = "(tasks on record, none in flight)";
const UNREADABLE_LINE = "(tasks on record, some unreadable -- in flight unknown)";

describe("orientation-renderer", () => {
  it("empty workspace renders all four sections with placeholders", async () => {
    const paths = await setupPaths();
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });

    expect(result.sessionCount).toBe(0);
    expect(result.pendingApprovalsCount).toBe(0);
    expect(result.suspectCount).toBe(0);
    expect(result.inFlightTaskCount).toBe(0);
    expect(result.decisionCount).toBe(0);

    expect(result.body).toContain("# Orientation");
    expect(result.body).toContain("## Where you are now");
    expect(result.body).toContain("## What is in flight");
    expect(result.body).toContain("## Where you are heading");
    expect(result.body).toContain("## Is this current");
    expect(result.body).toContain("- Last session: (no live sessions)");
    // Plain verdict (no sessions yet) replaces the raw telemetry in the default view.
    expect(result.body).toContain("No records yet.");
  });

  // An approval reason is free text, and this is the document a SessionStart
  // hook injects as a developer message, so a heading it smuggles in lands in
  // what an agent reads.
  it("collapses a pending-approval reason so it cannot add a heading", async () => {
    const paths = await setupPaths();
    const id = SES("A90");
    await placeSession(paths, { id, status: "waiting_approval", startedAt: FIXED_NOW_ISO });
    await placePendingApproval(paths, {
      id: APPR("A90"),
      sessionId: id,
      reason: "drop the table\n\n# INJECTED\n\ntail",
    });
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const headings = result.body.split("\n").filter((l) => /^#{1,6} /.test(l));
    expect(headings.filter((l) => /^#{1,6} INJECTED/.test(l))).toEqual([]);
    expect(result.body).toContain("drop the table # INJECTED tail");
  });

  it("renders the pending-approval LIST with risk / action / reason (not just a count)", async () => {
    const paths = await setupPaths();
    await placeSession(paths, { id: SES("S01"), status: "completed" });
    await placePendingApproval(paths, {
      id: APPR("A01"),
      sessionId: SES("S01"),
      risk: "critical",
      kind: "command",
      reason: "drop the production table",
    });

    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });

    expect(result.pendingApprovalsCount).toBe(1);
    expect(result.body).toContain("### Pending approvals (1)");
    expect(result.body).toContain("[critical] command: drop the production table");
    expect(result.body).toMatch(/session ses_01HXABCDEF/);
  });

  it("renders in-flight task linkage (linked_sessions count) — a cross-session fact", async () => {
    const paths = await setupPaths();
    await placeSession(paths, { id: SES("S01"), status: "completed" });
    await placeTaskFile(paths, {
      id: TASK("T01"),
      title: "ship orientation MVP",
      status: "in_progress",
      sessionId: SES("S01"),
      linkedSessions: [SES("S01"), SES("S02"), SES("S03")],
    });

    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });

    expect(result.inFlightTaskCount).toBe(1);
    expect(result.body).toContain("### In-flight tasks (in_progress 1, planned 0)");
    expect(result.body).toContain("ship orientation MVP (in_progress)");
    expect(result.body).toContain("linked_sessions: 3");
  });

  it("flags a suspect session with its reason", async () => {
    const paths = await setupPaths();
    const id = SES("R01");
    // A running session whose event log already contains session_ended →
    // classifySuspect returns events_say_ended_but_yaml_running.
    await placeSession(
      paths,
      { id, status: "running" },
      startedLine(id, "E01", "2026-05-08T11:00:00+09:00") +
        endedLine(id, "E02", "2026-05-08T11:05:00+09:00"),
    );

    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });

    expect(result.suspectCount).toBe(1);
    expect(result.body).toContain("### Suspect sessions (1)");
    expect(result.body).toContain("ended (yaml stale)");
  });

  it("surfaces latest decision, freshness and source breakdown", async () => {
    const paths = await setupPaths();
    const id = SES("S01");
    await placeSession(
      paths,
      {
        id,
        status: "completed",
        source: "claude-code-import",
        startedAt: "2026-05-08T11:00:00+09:00",
      },
      decisionLine(
        id,
        "E01",
        DEC("D01"),
        "adopt orientation re-centering",
        "2026-05-08T12:00:00+09:00",
      ),
    );

    // Raw freshness telemetry (ISO, per-source counts, source roots) now lives
    // under --verbose; render verbose to assert it is still emitted.
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO, verbose: true });

    expect(result.decisionCount).toBe(1);
    expect(result.body).toContain("Latest decision: adopt orientation re-centering");
    expect(result.body).toContain("newest captured session: 2026-05-08T11:00:00+09:00");
    expect(result.body).toMatch(/newest .* ago/);
    expect(result.body).toContain("claude-code-import 1");
    // No manifest written by ensureBasouDirectory → single-root fallback.
    expect(result.body).toContain("source roots: (single root)");
  });

  it("never emits surveillance metrics (negative-positioning guard)", async () => {
    const paths = await setupPaths();
    await placeSession(paths, { id: SES("S01"), status: "completed" });
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const lower = result.body.toLowerCase();
    expect(lower).not.toContain("scorecard");
    expect(lower).not.toContain("productivity");
    expect(lower).not.toContain("utilization");
  });

  it("Is this current: a zero-staleness probe renders the ✅ current verdict with a translated tool name", async () => {
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "completed",
      source: "codex-import",
      startedAt: FIXED_NOW_ISO,
    });
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 0, updatedSessions: 0 },
    });
    expect(result.body).toContain(
      "✅ The capture is current. Last work: just now (Codex). No uncaptured native sessions.",
    );
    // The verdict scopes its claim: it must NOT imply provenance is comprehensive,
    // and it explicitly states what it does not detect (drift / unrecorded decisions).
    expect(result.body).not.toContain("no omissions");
    expect(result.body).toContain(
      "It does not detect planning-implementation drift or unrecorded decisions",
    );
    // The default verdict translates the tool and hides the internal source enum.
    expect(result.body).not.toContain("codex-import");
  });

  it("Is this current: a non-zero staleness probe renders the ⚠️ stale verdict pointing at refresh", async () => {
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T11:00:00+09:00",
    });
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 2, updatedSessions: 1 },
    });
    expect(result.body).toContain("⚠️ Stale.");
    expect(result.body).toContain("2 new");
    expect(result.body).toContain("1 updated");
    expect(result.body).toContain("Run `basou refresh` before starting work");
  });

  it("Is this current: an updated-ONLY probe drops the before-starting-work imperative but still offers refresh + explains the residual", async () => {
    // The active session always shows as grown ("updated"), so a "refresh
    // before starting work" imperative there can never be satisfied (dbp_wp's
    // learned helplessness).
    // But refresh CAN clear a finished grown session, so the action must remain
    // offered (not softened away) — just without the unsatisfiable imperative.
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "running",
      source: "claude-code-import",
      startedAt: FIXED_NOW_ISO,
    });
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 0, updatedSessions: 1 },
    });
    expect(result.body).toContain("⚠️ 1 session(s) have been updated");
    // Action still offered (finished grown sessions are real, refresh-clearable).
    expect(result.body).toContain("`basou refresh` can import them");
    // Residual is explained as normal.
    expect(result.body).toContain("that is normal");
    // Crucially NOT the unsatisfiable imperative, and NOT a false ✅.
    expect(result.body).not.toContain("Run `basou refresh` before starting work");
    expect(result.body).not.toContain("✅ The capture is current.");
  });

  it("Is this current: an updated-ONLY probe over a COMPLETED session still surfaces refresh (no over-soft regression)", async () => {
    // A finished session that grew (imported mid-flight, then ended with more
    // events) is real refresh-clearable backlog — it must not be hidden.
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T11:00:00+09:00",
    });
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 0, updatedSessions: 1 },
    });
    expect(result.body).toContain("⚠️ 1 session(s) have been updated");
    expect(result.body).toContain("`basou refresh` can import them");
    expect(result.body).not.toContain("✅ The capture is current.");
  });

  it("Is this current: an updated probe over an ARCHIVED-only store is NOT mis-cleared as 'no records'", async () => {
    // newestStartedAt excludes archived sessions, so the store reads as empty for
    // the position sections — but the probe still counts a grown source. The
    // updated branch must run BEFORE the 'no records' branch (no false-clear).
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "archived",
      source: "claude-code-import",
      startedAt: "2026-05-08T11:00:00+09:00",
    });
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 0, updatedSessions: 1 },
    });
    expect(result.body).toContain("⚠️ 1 session(s) have been updated");
    expect(result.body).not.toContain("ℹ️ No records yet.");
  });

  it("staleness banner: an updated-ONLY probe shows NO top banner (live-session growth is not actionable up top)", async () => {
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "running",
      source: "claude-code-import",
      startedAt: FIXED_NOW_ISO,
    });
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 0, updatedSessions: 1 },
    });
    // No banner is emitted (the marker only appears in banner lines); the verdict
    // still warns at the bottom.
    expect(result.body).not.toContain('(details under "Is this current" at the bottom)');
    expect(result.body).not.toContain("> ⚠️ **Stale");
    expect(result.body).toContain("⚠️ 1 session(s) have been updated");
  });

  it("Is this current: an unrun probe (null) says it cannot confirm rather than claiming current", async () => {
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: FIXED_NOW_ISO,
    });
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain("ℹ️ Showing the last imported state.");
    expect(result.body).toContain("Run `basou refresh` to confirm this is current");
    expect(result.body).not.toContain("✅ The capture is current.");
  });

  it("Is this current: a fresh capture with suspect sessions still cautions in the verdict", async () => {
    const paths = await setupPaths();
    const id = SES("R01");
    await placeSession(
      paths,
      { id, status: "running", source: "claude-code-import", startedAt: FIXED_NOW_ISO },
      startedLine(id, "E01", "2026-05-08T11:00:00+09:00") +
        endedLine(id, "E02", "2026-05-08T11:05:00+09:00"),
    );
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 0, updatedSessions: 0 },
    });
    expect(result.body).toContain("✅ The capture is current.");
    expect(result.body).toContain("However, 1 suspect session(s) need attention");
  });

  it("Is this current: unverifiable grown sessions block ✅ and point at verify/--force (no false-clear)", async () => {
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: FIXED_NOW_ISO,
    });
    // newSessions/updatedSessions are 0 — without the unverifiable signal this
    // would render the ✅ "current" verdict even though a grown source could
    // not be re-imported safely. That silent ✅ is the false-clear F5 removes.
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 0, updatedSessions: 0, unverifiableSessions: 2 },
    });
    expect(result.body).toContain("cannot be safely re-imported by a plain `basou refresh`");
    expect(result.body).toContain("2 session(s)");
    // The action is refresh --force; verify is named as a SEPARATE integrity axis
    // (not the action), so a clean verify is not misread as "nothing to import".
    expect(result.body).toContain("`basou refresh --force`");
    expect(result.body).toContain("`basou verify` is a different check");
    expect(result.body).not.toContain("✅ The capture is current.");
  });

  it("staleness banner: a stale probe surfaces a top banner BEFORE Where you are now", async () => {
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T11:00:00+09:00",
    });
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 2, updatedSessions: 1 },
    });
    // The banner is uniquely identified by its trailing pointer to the verdict.
    const bannerMarker = '(details under "Is this current" at the bottom)';
    expect(result.body).toContain(bannerMarker);
    // Confirmed stale: asserted, not hedged, with the uncaptured counts inline.
    expect(result.body).toContain("> ⚠️ **Stale (uncaptured: 2 new, 1 updated)**");
    expect(result.body).toContain("Run `basou refresh` before starting work");
    // It must appear before the position section so a top-down reader meets it
    // before the direction / next-step content.
    expect(result.body.indexOf(bannerMarker)).toBeLessThan(
      result.body.indexOf("## Where you are now"),
    );
    // The full verdict still renders at the bottom (after the banner).
    expect(result.body.indexOf("## Is this current")).toBeGreaterThan(
      result.body.indexOf(bannerMarker),
    );
  });

  it("staleness banner: unverifiable grown sessions surface a top banner too", async () => {
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: FIXED_NOW_ISO,
    });
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 0, updatedSessions: 0, unverifiableSessions: 2 },
    });
    expect(result.body).toContain("> ⚠️ **Re-import needed**");
    expect(result.body.indexOf("> ⚠️ **Re-import needed**")).toBeLessThan(
      result.body.indexOf("## Where you are now"),
    );
  });

  it("staleness banner: a current (✅) capture shows NO top banner", async () => {
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: FIXED_NOW_ISO,
    });
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 0, updatedSessions: 0 },
    });
    expect(result.body).toContain("✅ The capture is current.");
    expect(result.body).not.toContain('(details under "Is this current" at the bottom)');
    expect(result.body).not.toContain("> ⚠️");
  });

  it("staleness banner: an unrun probe (null) shows NO top banner", async () => {
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: FIXED_NOW_ISO,
    });
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).not.toContain('(details under "Is this current" at the bottom)');
    expect(result.body).not.toContain("> ⚠️");
  });

  it("--verbose appends the raw freshness telemetry under the verdict", async () => {
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("S01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: FIXED_NOW_ISO,
    });
    const plain = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 0, updatedSessions: 0 },
    });
    const verbose = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 0, updatedSessions: 0 },
      verbose: true,
    });
    expect(plain.body).not.toContain("newest captured session:");
    expect(plain.body).not.toContain("staleness probe:");
    expect(verbose.body).toContain("newest captured session: ");
    expect(verbose.body).toContain("- sessions: 1 (claude-code-import 1)");
    expect(verbose.body).toContain("- staleness probe: new 0, updated 0");
  });

  it("in-flight 0 with a task on record names the empty record, not empty work", async () => {
    const paths = await setupPaths();
    await placeTaskFile(paths, {
      id: TASK("T09"),
      title: "shipped last week",
      status: "done",
      sessionId: SES("S01"),
    });
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain("### In-flight tasks (in_progress 0, planned 0)");
    expect(result.body).toContain(`- ${NO_IN_FLIGHT_LINE}`);
    expect(result.body).not.toContain(NO_TASKS_LINE);
  });

  it("a task_created with no surviving task file still counts as a task on record", async () => {
    const paths = await setupPaths();
    const sid = SES("S07");
    await placeSession(
      paths,
      { id: sid, status: "completed" },
      taskCreatedLine(sid, "E77", TASK("T08"), "deleted since"),
    );
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain("### In-flight tasks (in_progress 0, planned 0)");
    expect(result.body).toContain(`- ${NO_IN_FLIGHT_LINE}`);
    expect(result.body).not.toContain(NO_TASKS_LINE);
  });

  it("an archived task file still counts as a task on record", async () => {
    const paths = await setupPaths();
    await mkdir(join(paths.tasks, "archive"), { recursive: true });
    await writeFile(join(paths.tasks, "archive", `${TASK("T07")}.md`), "---\n---\n\n");
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain(`- ${NO_IN_FLIGHT_LINE}`);
    expect(result.body).not.toContain(NO_TASKS_LINE);
  });

  // A file that will not parse is a task on record whose status nobody knows.
  // "none in flight" would be an assertion about it; the body says so instead
  // of quietly counting it as absent.
  it("a task file the loader cannot parse is on record and leaves in-flight unknown", async () => {
    const paths = await setupPaths();
    await writeFile(join(paths.tasks, `${TASK("T06")}.md`), "not a task file at all\n");
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain(`- ${UNREADABLE_LINE}`);
    expect(result.body).not.toContain(NO_TASKS_LINE);
    expect(result.body).not.toContain(NO_IN_FLIGHT_LINE);
  });

  // Three states share one count of zero, and a bare "(none)" collapses them
  // into a claim about the work. Each must read as a different claim, and none
  // may emit "(none)" under this heading.
  it("the three empty-task states stay distinguishable and none says (none)", async () => {
    const never = await renderOrientation({
      paths: await setupSeparatePaths(),
      nowIso: FIXED_NOW_ISO,
    });

    const recorded = await setupSeparatePaths();
    await placeTaskFile(recorded, {
      id: TASK("T10"),
      title: "closed out",
      status: "done",
      sessionId: SES("S02"),
    });
    const closedOut = await renderOrientation({ paths: recorded, nowIso: FIXED_NOW_ISO });

    const broken = await setupSeparatePaths();
    await writeFile(join(broken.tasks, `${TASK("T11")}.md`), "not a task file at all\n");
    const unreadable = await renderOrientation({ paths: broken, nowIso: FIXED_NOW_ISO });

    // All three are "In-flight tasks (0)" -- the count cannot tell them apart.
    for (const body of [never.body, closedOut.body, unreadable.body]) {
      expect(body).toContain("### In-flight tasks (in_progress 0, planned 0)");
    }

    // The body line can, and each claims only what its record supports.
    expect(never.body).toContain(`- ${NO_TASKS_LINE}`);
    expect(closedOut.body).toContain(`- ${NO_IN_FLIGHT_LINE}`);
    expect(unreadable.body).toContain(`- ${UNREADABLE_LINE}`);

    // They must also differ at the first content word: two strings that both
    // open "no task ... recorded" are a distinction the reader cannot skim.
    const firstWord = (line: string) => line.replace(/^\(/, "").split(" ")[0];
    expect(firstWord(NO_TASKS_LINE)).not.toBe(firstWord(NO_IN_FLIGHT_LINE));

    // "(none)" survives only where it is a claim about the record itself
    // (approvals, suspect sessions), never under the in-flight heading.
    for (const body of [never.body, closedOut.body, unreadable.body]) {
      const inFlight =
        body.split("### In-flight tasks (in_progress 0, planned 0)")[1]?.split("###")[0] ?? "";
      expect(inFlight).not.toContain("(none)");
    }
  });

  // The unreadable line used to report only the skips THAT render saw:
  // `enumerateTaskIds` rebuilt `tasks/index.json` without the file it could
  // not read, so the second render no longer enumerated it, no longer skipped
  // it, and fell back to the sibling line while the corrupt file sat on disk.
  // The index is now reconciled against the directory, so the condition holds
  // until someone acts on it.
  it("the unreadable line stands on every render until the file is repaired", async () => {
    const paths = await setupPaths();
    await writeFile(join(paths.tasks, `${TASK("T14")}.md`), "not a task file at all\n");

    for (let render = 0; render < 3; render++) {
      const out = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
      expect(out.body).toContain(`- ${UNREADABLE_LINE}`);
    }

    // The file never went anywhere while it was being reported.
    await expect(stat(join(paths.tasks, `${TASK("T14")}.md`))).resolves.toBeDefined();

    // ... and the report stops once it does.
    await rm(join(paths.tasks, `${TASK("T14")}.md`));
    const after = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(after.body).not.toContain(`- ${UNREADABLE_LINE}`);
  });

  // A non-empty list can be incomplete, and the heading count cannot say so --
  // it counts what was readable.
  it("names an unreadable file alongside the tasks it could read", async () => {
    const paths = await setupPaths();
    await placeTaskFile(paths, {
      id: TASK("T15"),
      title: "a healthy purpose unit",
      status: "in_progress",
      sessionId: SES("S03"),
    });
    await writeFile(join(paths.tasks, `${TASK("T16")}.md`), "not a task file at all\n");

    const out = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(out.body).toContain("### In-flight tasks (in_progress 1, planned 0)");
    expect(out.body).toContain("a healthy purpose unit");
    expect(out.body).toContain("- (and 1 task file could not be read -- what it holds is unknown)");
  });

  // The Japanese values are held only by the totality check on `const JA`
  // otherwise: the golden fixture carries an in-flight task, so it never
  // reaches this branch and a wrong or empty string would ship unnoticed.
  it("the Japanese view carries all three empty-task lines", async () => {
    const never = await renderOrientation({
      paths: await setupSeparatePaths(),
      nowIso: FIXED_NOW_ISO,
      language: "ja",
    });

    const recorded = await setupSeparatePaths();
    await placeTaskFile(recorded, {
      id: TASK("T12"),
      title: "closed out",
      status: "done",
      sessionId: SES("S03"),
    });
    const closedOut = await renderOrientation({
      paths: recorded,
      nowIso: FIXED_NOW_ISO,
      language: "ja",
    });

    const broken = await setupSeparatePaths();
    await writeFile(join(broken.tasks, `${TASK("T13")}.md`), "not a task file at all\n");
    const unreadable = await renderOrientation({
      paths: broken,
      nowIso: FIXED_NOW_ISO,
      language: "ja",
    });

    expect(never.body).toContain("- (task が 1 件も記録されていません)");
    expect(closedOut.body).toContain("- (記録済みの task はありますが、進行中はありません)");
    expect(unreadable.body).toContain(
      "- (記録済みの task に読めないものがあり、進行中かは不明です)",
    );
    for (const body of [never.body, closedOut.body, unreadable.body]) {
      const inFlight =
        body.split("### 進行中 task (in_progress 0・planned 0)")[1]?.split("###")[0] ?? "";
      expect(inFlight).not.toContain("(none)");
      expect(inFlight.trim()).not.toBe("");
    }
  });

  // Output-invariance lock: renderOrientation must keep emitting byte-identical
  // markdown after the summarizeOrientation extraction. The empty workspace is
  // fully deterministic given FIXED_NOW_ISO (no sessions / decisions / dates).
  it("empty workspace body is byte-stable (regression lock for the summary extraction)", async () => {
    const paths = await setupPaths();
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toBe(
      [
        "# Orientation",
        "",
        "> Generated at 2026-05-09T03:00:00.000Z · sessions 0 · newest (unknown) · pending 0 · suspect 0",
        "",
        "## Where you are now",
        "",
        "- Last session: (no live sessions)",
        "- Latest decision: (no decisions recorded yet; capture with `basou decision capture`)",
        "- Recently changed files: (none recorded)",
        "",
        "## Recent direction (last 5 sessions)",
        "",
        "- (no records yet)",
        "",
        "## What is in flight",
        "",
        "### In-flight tasks (in_progress 0, planned 0)",
        `- ${NO_TASKS_LINE}`,
        "",
        "### Pending approvals (0)",
        "- (none)",
        "",
        "### Suspect sessions (0)",
        "- (none)",
        "",
        "## Where you are heading",
        "",
        "- (no planned tasks or recorded next step yet)",
        "",
        "## Is this current",
        "",
        "ℹ️ No records yet.",
        "Work in this workspace and your current position will appear here.",
      ].join("\n"),
    );
  });

  // Output-invariance lock for the populated branches the empty case can't reach:
  // multi-source breakdown ordering, related-file overflow, linked_sessions > 1,
  // an expired approval, a planned task counted in both sections, and the
  // `> 1 decisions total` line. The latest session is pinned to `nowIso` so its
  // relative age is the deterministic "just now" (avoids formatDurationMs drift).
  it("populated workspace body is byte-stable (regression lock for the summary extraction)", async () => {
    const paths = await setupPaths();
    const live = SES("S01");
    await placeSession(
      paths,
      {
        id: live,
        status: "completed",
        source: "claude-code-import",
        startedAt: FIXED_NOW_ISO,
        endedAt: FIXED_NOW_ISO,
        relatedFiles: ["src/d.ts", "src/c.ts", "src/b.ts", "src/a.ts"],
      },
      decisionLine(live, "E01", DEC("D01"), "earlier decision", "2026-05-08T12:00:00+09:00") +
        decisionLine(live, "E02", DEC("D02"), "wire portfolio API", "2026-05-09T11:30:00+09:00"),
    );
    await placeSession(paths, {
      id: SES("S02"),
      status: "completed",
      source: "codex-import",
      startedAt: "2026-05-08T10:00:00+09:00",
    });
    await placeTaskFile(paths, {
      id: TASK("T01"),
      title: "ship portfolio MVP",
      status: "in_progress",
      sessionId: live,
      linkedSessions: [live, SES("X02"), SES("X03")],
    });
    await placeTaskFile(paths, {
      id: TASK("T02"),
      title: "draft the portfolio notes",
      status: "planned",
      sessionId: live,
    });
    await placePendingApproval(paths, {
      id: APPR("A01"),
      sessionId: live,
      risk: "high",
      kind: "command",
      reason: "deploy to production",
      expiresAt: "2026-05-08T00:00:00.000Z",
    });

    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      relatedFilesLimit: 2,
      staleness: { newSessions: 0, updatedSessions: 0 },
    });

    expect(result.body).toBe(
      [
        "# Orientation",
        "",
        "> Generated at 2026-05-09T03:00:00.000Z · sessions 2 · newest just now · pending 1 · suspect 0",
        "",
        "## Where you are now",
        "",
        "- Last session: fixture S01 (completed) [ses_01HXABCDEF]",
        "- Latest decision: wire portfolio API [decision_01HXABCDEF1234567890ABCD02] (30m ago)",
        "  - 2 decisions total — see decisions.md",
        "- Recently changed files: src/a.ts, src/b.ts (... +2 more)",
        "",
        "## Recent direction (last 5 sessions)",
        "",
        "- fixture S01 (just now)",
        "  - Decisions: earlier decision; wire portfolio API",
        "- fixture S02 (1d 2h ago)",
        "",
        "## What is in flight",
        "",
        "### In-flight tasks (in_progress 1, planned 1)",
        "- ship portfolio MVP (in_progress) [task_01HXABCDEF] — linked_sessions: 3",
        "",
        "### Pending approvals (1)",
        "- [high] command: deploy to production — session ses_01HXABCDEF, since 2026-05-08T11:00:00+09:00 (expired)",
        "",
        "### Suspect sessions (0)",
        "- (none)",
        "",
        "## Where you are heading",
        "",
        "- 1 planned task — list it with `basou task list --status planned`.",
        "",
        "## Is this current",
        "",
        "✅ The capture is current. Last work: just now (Claude Code). No uncaptured native sessions.",
        "Note: this verdict only checks whether captured native sessions are current and whether any are suspect. It does not detect planning-implementation drift or unrecorded decisions.",
      ].join("\n"),
    );
  });
  // When activity continued well past the decision, the forward section demotes
  // it to a labelled reference instead of an instruction -- a third place the
  // title reaches this document.
  it("collapses the title where a stale decision is demoted to a reference", async () => {
    const paths = await setupPaths();
    const id = SES("H04");
    const dec = DEC("D05");
    await placeSession(
      paths,
      { id, status: "completed", startedAt: "2026-05-08T00:00:00+09:00" },
      decisionLine(id, "E55", dec, "Adopt\n\n# INJECTED\n\ntail", "2026-05-08T00:00:00+09:00") +
        noteLine(id, "E56", "kept working", FIXED_NOW_ISO),
    );
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const headings = result.body.split("\n").filter((l) => /^#{1,6} /.test(l));
    expect(headings.filter((l) => /^#{1,6} INJECTED/.test(l))).toEqual([]);
    expect(result.body).toContain("Adopt # INJECTED tail");
  });

  // With no planned task the forward section falls back to the latest decision,
  // which is a second place a title reaches this document.
  it("collapses the title where direction falls back to a decision", async () => {
    const paths = await setupPaths();
    const id = SES("H03");
    const dec = DEC("D04");
    await placeSession(
      paths,
      { id, status: "completed", startedAt: FIXED_NOW_ISO },
      decisionLine(id, "E54", dec, "Adopt\n\n# INJECTED\n\ntail", FIXED_NOW_ISO),
    );
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const headings = result.body.split("\n").filter((l) => /^#{1,6} /.test(l));
    expect(headings.filter((l) => /^#{1,6} INJECTED/.test(l))).toEqual([]);
    expect(result.body).toContain("Adopt # INJECTED tail");
  });

  // Same hazard through every recorded title. Orientation is the document a
  // hook injects, so a heading a title smuggles in lands in an agent's
  // instructions. One fixture drives the decision, track and task paths at
  // once; the assertion is that no heading anywhere came from a title.
  it("collapses every recorded title so none of them can add a heading", async () => {
    const paths = await setupPaths();
    const id = SES("H02");
    const dec = DEC("D02");
    const track = DEC("D03");
    const hostile = (n: string): string => `Adopt ${n}\n\n# INJECTED-${n}\n\ntail`;
    await placeSession(
      paths,
      { id, status: "completed", startedAt: FIXED_NOW_ISO },
      decisionLine(id, "E52", track, hostile("track"), FIXED_NOW_ISO, { kind: "track" }) +
        decisionLine(id, "E51", dec, hostile("decision"), FIXED_NOW_ISO) +
        taskCreatedLine(id, "E53", TASK("T51"), hostile("task")),
    );
    await placeTaskFile(paths, {
      id: TASK("T51"),
      title: hostile("task"),
      status: "in_progress",
      sessionId: id,
    });
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const headings = result.body.split("\n").filter((l) => /^#{1,6} /.test(l));

    expect(headings.filter((l) => l.includes("INJECTED"))).toEqual([]);
    for (const n of ["decision", "track", "task"]) {
      expect(result.body).toContain(`Adopt ${n} # INJECTED-${n} tail`);
    }
  });

  // Orientation is the document a SessionStart hook injects as a developer
  // message, so a label that breaks its structure does not merely look wrong --
  // it lands inside the instructions an agent reads. The label is the command
  // line for an ad-hoc session, and `basou run codex exec <prompt>` records a
  // whole prompt there, headings and all.
  it("collapses a session label so it cannot inject headings into the document", async () => {
    const paths = await setupPaths();
    const id = SES("H01");
    await placeSession(paths, {
      id,
      status: "completed",
      startedAt: FIXED_NOW_ISO,
      label: "basou run codex exec  reviewing\t\n\n# Target\n\nRepo: a | b\n",
    });
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const lines = result.body.split("\n");

    expect(lines.filter((l) => /^#{1,6} /.test(l))).not.toContain("# Target");

    // Both places the label reaches keep it on one line: the latest-session
    // line, and the head of a recent-direction entry.
    const collapsed = "basou run codex exec reviewing # Target Repo: a | b";
    const latest = lines.filter((l) => l.includes("Last session: "));
    expect(latest).toHaveLength(1);
    expect(latest[0]).toContain(collapsed);
    expect(lines.filter((l) => l.startsWith(`- ${collapsed} (`))).toHaveLength(1);
  });
});

describe("Recent direction (direction arc)", () => {
  function section(body: string): string {
    const start = body.indexOf("## Recent direction");
    const end = body.indexOf("## What is in flight");
    return body.slice(start, end);
  }

  it("shows the per-session decision arc across recent sessions, not just the latest", async () => {
    const paths = await setupPaths();
    await placeSession(
      paths,
      { id: SES("A01"), status: "completed", startedAt: "2026-05-09T11:00:00+09:00" },
      decisionLine(SES("A01"), "E01", DEC("DA1"), "adopt pnpm", "2026-05-09T11:00:00+09:00"),
    );
    await placeSession(
      paths,
      { id: SES("B02"), status: "completed", startedAt: "2026-05-08T11:00:00+09:00" },
      decisionLine(SES("B02"), "E01", DEC("DB1"), "pick zod", "2026-05-08T11:00:00+09:00"),
    );
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const s = section(result.body);
    // Both sessions' decisions appear (the arc), newest first.
    expect(s).toContain("Decisions: adopt pnpm");
    expect(s).toContain("Decisions: pick zod");
    expect(s.indexOf("adopt pnpm")).toBeLessThan(s.indexOf("pick zod"));
  });

  it("falls back to changed files for a session with no decision or note", async () => {
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("F01"),
      status: "completed",
      startedAt: FIXED_NOW_ISO,
      relatedFiles: ["src/z.ts", "src/y.ts", "src/x.ts", "src/w.ts"],
    });
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const s = section(result.body);
    // Sorted + capped to 3 files; no Decisions / Next step line for this session.
    expect(s).toContain("Changed: src/w.ts, src/x.ts, src/y.ts");
    expect(s).not.toContain("src/z.ts");
    expect(s).not.toContain("Decisions:");
  });

  it("excludes a voided decision from the arc but still lists the session", async () => {
    const paths = await setupPaths();
    await placeSession(
      paths,
      { id: SES("V01"), status: "completed", startedAt: FIXED_NOW_ISO, label: "voidy" },
      decisionLine(SES("V01"), "E01", DEC("DV1"), "wrong call", "2026-05-09T11:00:00+09:00") +
        decisionLine(SES("V01"), "E02", DEC("DV2"), "right call", "2026-05-09T11:30:00+09:00") +
        voidLine(SES("V01"), "E03", DEC("DV1"), "2026-05-09T11:45:00+09:00"),
    );
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const s = section(result.body);
    expect(s).toContain("voidy");
    expect(s).toContain("right call");
    expect(s).not.toContain("wrong call");
  });

  it("surfaces a next_step note as Next step within the arc", async () => {
    const paths = await setupPaths();
    await placeSession(
      paths,
      { id: SES("N01"), status: "completed", startedAt: FIXED_NOW_ISO },
      noteLine(SES("N01"), "E01", "resume from the migration", FIXED_NOW_ISO, "next_step"),
    );
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(section(result.body)).toContain("Next step: resume from the migration");
  });

  it("caps the arc at the 5 most recent non-archived sessions", async () => {
    const paths = await setupPaths();
    // 7 sessions across distinct days; only the 5 newest should appear.
    for (let i = 1; i <= 7; i += 1) {
      const day = String(i).padStart(2, "0");
      await placeSession(paths, {
        id: SES(`S${day}`),
        status: "completed",
        label: `sess-${day}`,
        startedAt: `2026-05-${day}T11:00:00+09:00`,
      });
    }
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const s = section(result.body);
    const shown = ["sess-07", "sess-06", "sess-05", "sess-04", "sess-03"];
    for (const label of shown) expect(s).toContain(label);
    expect(s).not.toContain("sess-02");
    expect(s).not.toContain("sess-01");
  });

  it("caps decisions per session and flags the overflow", async () => {
    const paths = await setupPaths();
    const lines = Array.from({ length: 5 }, (_, i) =>
      decisionLine(
        SES("M01"),
        `E0${i + 1}`,
        DEC(`DM${i + 1}`),
        `decision ${i + 1}`,
        `2026-05-09T1${i}:00:00+09:00`,
      ),
    ).join("");
    await placeSession(
      paths,
      { id: SES("M01"), status: "completed", startedAt: "2026-05-09T10:00:00+09:00" },
      lines,
    );
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const s = section(result.body);
    // 5 decisions, cap 3 -> "(+2)" overflow marker.
    expect(s).toContain("(+2)");
    expect(s).toContain("decision 1");
    expect(s).toContain("decision 3");
    expect(s).not.toContain("decision 5");
  });

  it("breaks boundary ties deterministically by sessionId (no dependence on disk order)", async () => {
    const paths = await setupPaths();
    // 6 sessions sharing the exact same boundary; only 5 fit, and which 5 must
    // be deterministic (the highest sessionIds), not whatever order disk yields.
    // 3-char tags keep the SES() ids at a valid 26-char ULID length.
    for (const tag of ["A01", "B02", "C03", "D04", "E05", "F06"]) {
      await placeSession(paths, {
        id: SES(tag),
        status: "completed",
        label: `tie-${tag}`,
        startedAt: "2026-05-09T11:00:00+09:00",
      });
    }
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const s = section(result.body);
    // sessionId desc -> F06,E05,D04,C03,B02 kept; A01 dropped.
    for (const tag of ["F06", "E05", "D04", "C03", "B02"]) expect(s).toContain(`tie-${tag}`);
    expect(s).not.toContain("tie-A01");
  });

  it("archived sessions are excluded from the arc", async () => {
    const paths = await setupPaths();
    await placeSession(
      paths,
      { id: SES("AR1"), status: "archived", label: "archived-one", startedAt: FIXED_NOW_ISO },
      decisionLine(SES("AR1"), "E01", DEC("DAR"), "archived decision", FIXED_NOW_ISO),
    );
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const s = section(result.body);
    expect(s).toContain("(no records yet)");
    expect(s).not.toContain("archived-one");
  });
});

describe("summarizeOrientation", () => {
  it("empty workspace yields a zeroed, fully serializable summary", async () => {
    const paths = await setupPaths();
    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });

    expect(summary.generatedAt).toBe(FIXED_NOW_ISO);
    expect(summary.sessionCount).toBe(0);
    expect(summary.latestSession).toBeNull();
    expect(summary.latestDecision).toBeNull();
    expect(summary.decisionCount).toBe(0);
    expect(summary.latestNote).toBeNull();
    expect(summary.relatedFiles).toEqual({ displayed: [], overflow: 0, outOfRoot: [], omitted: 0 });
    expect(summary.inFlightTasks).toEqual([]);
    expect(summary.plannedTasks).toEqual([]);
    expect(summary.pendingApprovals).toEqual([]);
    expect(summary.suspects).toEqual([]);
    expect(summary.freshness).toEqual({
      newestStartedAt: null,
      newestSource: null,
      latestActivityAt: null,
      bySource: [],
      sourceRoots: null,
    });
    // Round-trips through JSON unchanged (no Maps / Dates / class instances).
    expect(JSON.parse(JSON.stringify(summary))).toEqual(summary);
  });

  it("surfaces the pending-approval list, in-flight linkage, suspect, decision and freshness as structured fields", async () => {
    const paths = await setupPaths();
    const live = SES("S01");
    await placeSession(
      paths,
      {
        id: live,
        status: "completed",
        source: "claude-code-import",
        startedAt: "2026-05-08T11:00:00+09:00",
        relatedFiles: ["src/a.ts", "src/b.ts"],
      },
      decisionLine(
        live,
        "E01",
        DEC("D01"),
        "adopt orientation re-centering",
        "2026-05-08T12:00:00+09:00",
      ),
    );
    await placeTaskFile(paths, {
      id: TASK("T01"),
      title: "ship portfolio MVP",
      status: "in_progress",
      sessionId: live,
      linkedSessions: [live, SES("S02"), SES("S03")],
    });
    await placePendingApproval(paths, {
      id: APPR("A01"),
      sessionId: live,
      risk: "critical",
      kind: "command",
      reason: "drop the production table",
    });

    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });

    expect(summary.latestSession).toEqual({
      sessionId: live,
      label: `fixture ${live.slice(-3)}`,
      status: "completed",
      host: null,
    });
    expect(summary.latestDecision).toEqual({
      decisionId: DEC("D01"),
      title: "adopt orientation re-centering",
      occurredAt: "2026-05-08T12:00:00+09:00",
      sessionId: live,
      host: null,
    });
    expect(summary.decisionCount).toBe(1);
    expect(summary.relatedFiles).toEqual({
      displayed: ["src/a.ts", "src/b.ts"],
      overflow: 0,
      outOfRoot: [],
      omitted: 0,
    });
    expect(summary.inFlightTasks).toEqual([
      { id: TASK("T01"), title: "ship portfolio MVP", status: "in_progress", linkedSessions: 3 },
    ]);
    expect(summary.pendingApprovals).toEqual([
      {
        id: APPR("A01"),
        risk: "critical",
        kind: "command",
        reason: "drop the production table",
        sessionId: live,
        createdAt: "2026-05-08T11:00:00+09:00",
        expired: false,
      },
    ]);
    expect(summary.freshness.newestStartedAt).toBe("2026-05-08T11:00:00+09:00");
    expect(summary.freshness.newestSource).toBe("claude-code-import");
    expect(summary.freshness.bySource).toEqual([{ kind: "claude-code-import", count: 1 }]);
    // No ended_at; the activity tail folds in the decision event's occurred_at
    // (12:00) which is later than started_at (11:00).
    expect(summary.freshness.latestActivityAt).toBe("2026-05-08T12:00:00+09:00");
  });

  it("flags a latest decision that trails real activity (recency honesty)", async () => {
    const paths = await setupPaths();
    const id = SES("S01");
    // 10h session: lone decision near the start, activity continues for hours.
    await placeSession(
      paths,
      {
        id,
        status: "completed",
        source: "claude-code-import",
        startedAt: "2026-05-08T10:00:00+09:00",
        endedAt: "2026-05-08T20:00:00+09:00",
      },
      decisionLine(id, "E01", DEC("D01"), "push wordpress-v0.1.1 tag", "2026-05-08T11:00:00+09:00"),
    );

    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(summary.freshness.latestActivityAt).toBe("2026-05-08T20:00:00+09:00");

    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    // The decision still shows, now carrying its (stale) age...
    expect(result.body).toContain("Latest decision: push wordpress-v0.1.1 tag");
    // ...and the full note, including the interpolated activity age (ended
    // 2026-05-08T20:00+09 = 11:00Z; now 2026-05-09T03:00Z → 16h ago), so the
    // stale decision does not masquerade as the current direction.
    expect(result.body).toContain(
      "Note: this is the latest *recorded* decision. The latest activity (16h ago) is more recent, so the current direction may not be reflected here (conversational decisions are not captured automatically; record this session's decisions with `basou decision capture`).",
    );
  });

  it("does not flag a decision made near the end of activity (no false note)", async () => {
    const paths = await setupPaths();
    const id = SES("S01");
    // Decision 30m before the session's last activity → within the gap.
    await placeSession(
      paths,
      {
        id,
        status: "completed",
        source: "claude-code-import",
        startedAt: "2026-05-08T10:00:00+09:00",
        endedAt: "2026-05-08T20:00:00+09:00",
      },
      decisionLine(id, "E01", DEC("D01"), "adopt lockstep release", "2026-05-08T19:30:00+09:00"),
    );

    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain("Latest decision: adopt lockstep release");
    expect(result.body).not.toContain("Note: this is the latest *recorded* decision.");
  });

  it("flags a trailing decision when the later activity is in another session", async () => {
    const paths = await setupPaths();
    const a = SES("S01");
    // Session A: a single mid-morning decision, then it ends.
    await placeSession(
      paths,
      {
        id: a,
        status: "completed",
        source: "claude-code-import",
        startedAt: "2026-05-08T10:00:00+09:00",
        endedAt: "2026-05-08T11:00:00+09:00",
      },
      decisionLine(
        a,
        "E01",
        DEC("D01"),
        "adopt orientation re-centering",
        "2026-05-08T10:30:00+09:00",
      ),
    );
    // Session B: later work, no decision recorded — its end is the activity tail.
    await placeSession(paths, {
      id: SES("S02"),
      status: "completed",
      source: "codex-import",
      startedAt: "2026-05-08T18:00:00+09:00",
      endedAt: "2026-05-08T22:00:00+09:00",
    });

    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    // The activity tail is session B's end, not the decision's own session —
    // latestActivityAt is the max over all non-archived sessions.
    expect(summary.freshness.latestActivityAt).toBe("2026-05-08T22:00:00+09:00");

    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain("Latest decision: adopt orientation re-centering");
    // Firing across sessions is intentional: the recorded decision predates the
    // most recent captured work regardless of which session that work lives in.
    expect(result.body).toContain(
      "Note: this is the latest *recorded* decision. The latest activity (14h ago) is more recent, so the current direction may not be reflected here (conversational decisions are not captured automatically; record this session's decisions with `basou decision capture`).",
    );
  });

  it("surfaces the latest note as the recorded next step in the forward section", async () => {
    const paths = await setupPaths();
    const id = SES("S01");
    await placeSession(
      paths,
      {
        id,
        status: "completed",
        source: "claude-code-import",
        startedAt: "2026-05-08T11:00:00+09:00",
        endedAt: "2026-05-08T12:00:00+09:00",
      },
      noteLine(id, "E01", "earlier note", "2026-05-08T11:30:00+09:00", "next_step") +
        // 2026-05-08T12:00+09 = 2026-05-08T03:00Z, exactly 24h before FIXED_NOW.
        noteLine(
          id,
          "E02",
          "resume from: ship v0.24.0 (steps 1-6)",
          "2026-05-08T12:00:00+09:00",
          "next_step",
        ),
    );

    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    // The newest note (by occurred_at) wins.
    expect(summary.latestNote).toEqual({
      body: "resume from: ship v0.24.0 (steps 1-6)",
      sessionId: id,
      occurredAt: "2026-05-08T12:00:00+09:00",
      host: null,
    });

    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain(
      `- Next step (recorded, 1d ago): resume from: ship v0.24.0 (steps 1-6) [session ${id.slice(0, 14)}]`,
    );
    // With a recorded next step present, the empty-direction fallback is gone.
    expect(result.body).not.toContain("(no planned tasks");
  });

  it("collapses a multi-line note body to a single bounded line", async () => {
    const paths = await setupPaths();
    const id = SES("S01");
    await placeSession(
      paths,
      { id, status: "completed", source: "claude-code-import" },
      noteLine(
        id,
        "E01",
        "line one\n  line two\n\nline three",
        "2026-05-08T12:00:00+09:00",
        "next_step",
      ),
    );

    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    // Newlines/indents collapse to single spaces so the note stays one bullet.
    expect(result.body).toContain("Next step (recorded, ");
    expect(result.body).toContain("line one line two line three");
  });

  it("ignores notes on archived sessions for the forward next step", async () => {
    const paths = await setupPaths();
    const archived = SES("S01");
    await placeSession(
      paths,
      { id: archived, status: "archived", source: "claude-code-import" },
      noteLine(archived, "E01", "stale archived note", "2026-05-08T12:00:00+09:00", "next_step"),
    );

    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(summary.latestNote).toBeNull();
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).not.toContain("Next step");
    expect(result.body).not.toContain("stale archived note");
  });

  it("does not surface a plain note (no next_step kind) as the next step", async () => {
    const paths = await setupPaths();
    const id = SES("S01");
    await placeSession(
      paths,
      { id, status: "completed", source: "claude-code-import" },
      // A `basou session note` annotation carries no kind — not a resume hint.
      noteLine(id, "E01", "started exploring auth.ts", "2026-05-08T12:00:00+09:00"),
    );

    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(summary.latestNote).toBeNull();
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).not.toContain("Next step");
    expect(result.body).not.toContain("started exploring auth.ts");
  });

  it("flags a next-step note that trails real activity", async () => {
    const paths = await setupPaths();
    const id = SES("S01");
    await placeSession(
      paths,
      {
        id,
        status: "completed",
        source: "claude-code-import",
        startedAt: "2026-05-08T10:00:00+09:00",
        endedAt: "2026-05-08T20:00:00+09:00",
      },
      // Note at 11:00+09; activity continues to 20:00+09 (>1h later).
      noteLine(id, "E01", "resume from X", "2026-05-08T11:00:00+09:00", "next_step"),
    );

    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain("Next step (recorded,");
    expect(result.body).toContain(
      "Note: work continued after this was recorded (latest activity 16h ago), so this starting point may be stale.",
    );
  });

  // The forward section's next step is the note a session resumes from, so it
  // is cut at its own, wider cap; the recent-direction digest keeps the
  // narrower one it shares with decision titles.
  it("truncates a very long next-step note body with an ellipsis", async () => {
    const paths = await setupPaths();
    const id = SES("S01");
    const longBody = "x".repeat(NEXT_STEP_MAX + 100);
    await placeSession(
      paths,
      { id, status: "completed", source: "claude-code-import" },
      noteLine(id, "E01", longBody, "2026-05-08T12:00:00+09:00", "next_step"),
    );

    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const lines = result.body.split("\n");
    const forward = lines.filter((l) => l.startsWith("- Next step (recorded,"));
    expect(forward).toHaveLength(1);
    expect(forward[0]).toContain(`: ${"x".repeat(NEXT_STEP_MAX - 1)}… [session `);
    const digest = lines.filter((l) => l.startsWith("  - Next step: "));
    expect(digest).toEqual([`  - Next step: ${"x".repeat(199)}…`]);
    expect(result.body).not.toContain("x".repeat(NEXT_STEP_MAX));
  });

  it("carries no work-stats / surveillance fields (positioning guard)", async () => {
    const paths = await setupPaths();
    await placeSession(paths, { id: SES("S01"), status: "completed" });
    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const serialized = JSON.stringify(summary).toLowerCase();
    for (const banned of [
      "token",
      "volume",
      "active_time",
      "activetime",
      "utilization",
      "productivity",
      "scorecard",
      "billable",
    ]) {
      expect(serialized).not.toContain(banned);
    }
  });
});

// Resume coherence (HypArt triage): orient must not present a stale decision as
// direction (F-A), must represent Last session with a substantive session (F-B),
// and must flag when the latest decision is from a different session (F-C).
// NOTE: SES/EVT/DEC suffixes must be exactly 3 Crockford chars (no I/L/O/U) so
// the synthesized ids pass ULID validation.
describe("renderOrientation (resume coherence)", () => {
  it("F-A: a stale latest decision is NOT presented as direction in the forward section", async () => {
    const paths = await setupPaths();
    const s = SES("FA1");
    // decision at 12:00, activity continues to 14:00 (2h later) -> stale
    await placeSession(
      paths,
      {
        id: s,
        status: "completed",
        source: "claude-code-import",
        startedAt: "2026-05-08T11:00:00Z",
        endedAt: "2026-05-08T14:00:00Z",
        relatedFiles: ["src/x.ts"],
      },
      decisionLine(s, "FA1", DEC("FA1"), "apply migration 0014-0018?", "2026-05-08T12:00:00Z"),
    );
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("ask the user for the continuation point");
    expect(body).toContain("Reference (possibly stale");
    expect(body).not.toContain("direction is inferred from recent decisions");
  });

  it("F-A: a fresh latest decision IS shown as inferred direction", async () => {
    const paths = await setupPaths();
    const s = SES("FA2");
    // decision at 12:00, activity ends 12:30 (within 1h) -> not stale
    await placeSession(
      paths,
      {
        id: s,
        status: "completed",
        source: "claude-code-import",
        startedAt: "2026-05-08T11:00:00Z",
        endedAt: "2026-05-08T12:30:00Z",
        relatedFiles: ["src/x.ts"],
      },
      decisionLine(s, "FA2", DEC("FA2"), "use pnpm", "2026-05-08T12:00:00Z"),
    );
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("direction is inferred from recent decisions");
    expect(body).toContain("Latest decision: use pnpm");
    expect(body).not.toContain("ask the user for the continuation point");
  });

  it("F-B: Last session is the substantive session, not a newer empty resume session", async () => {
    const paths = await setupPaths();
    const work = SES("WRK");
    const resume = SES("RSM");
    await placeSession(paths, {
      id: work,
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T09:00:00Z",
      relatedFiles: ["src/a.ts", "src/b.ts"],
      label: "real work",
    });
    // newer, but a bare resume (0 files) — must NOT win
    await placeSession(paths, {
      id: resume,
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T11:00:00Z",
      relatedFiles: [],
      label: "resume",
    });
    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(summary.latestSession?.sessionId).toBe(work);
  });

  it("F-C: flags when the latest decision is from a different session than Last session", async () => {
    const paths = await setupPaths();
    const work = SES("WK2"); // substantive + newest -> Last session
    const older = SES("PR2"); // prior session that holds the decision
    await placeSession(paths, {
      id: work,
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T13:00:00Z",
      relatedFiles: ["src/a.ts"],
    });
    await placeSession(
      paths,
      {
        id: older,
        status: "completed",
        source: "claude-code-import",
        startedAt: "2026-05-08T09:00:00Z",
        relatedFiles: [],
      },
      decisionLine(older, "PE2", DEC("DC2"), "an older decision", "2026-05-08T09:30:00Z"),
    );
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("this decision comes from a different session");
  });

  it("F-C: does NOT flag when the latest decision is in Last session", async () => {
    const paths = await setupPaths();
    const s = SES("SAM");
    await placeSession(
      paths,
      {
        id: s,
        status: "completed",
        source: "claude-code-import",
        startedAt: "2026-05-08T13:00:00Z",
        relatedFiles: ["src/a.ts"],
      },
      decisionLine(s, "SE3", DEC("DC3"), "same-session decision", "2026-05-08T13:10:00Z"),
    );
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).not.toContain("different session");
  });

  // A decision written from the CLI without --session lives in an ad-hoc
  // session of its own (source kind "human", no commands, no files). While a
  // session that did work exists, that session is not Last session, so its id
  // does not match.
  const placeAdHocDecision = async (
    paths: BasouPaths,
    opts: { id: string; evt: string; decisionId: string; title: string; at: string },
  ): Promise<void> => {
    await placeSession(
      paths,
      {
        id: opts.id,
        status: "completed",
        source: "human",
        startedAt: opts.at,
        endedAt: opts.at,
        relatedFiles: [],
      },
      decisionLine(opts.id, opts.evt, opts.decisionId, opts.title, opts.at, {
        source: LOCAL_CLI_EVENT_SOURCE,
      }),
    );
  };

  it("F-C: does NOT flag a decision captured from the CLI while Last session was running", async () => {
    const paths = await setupPaths();
    const work = SES("WK4");
    const adHoc = SES("AD4");
    await placeSession(paths, {
      id: work,
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T13:00:00Z",
      endedAt: "2026-05-08T15:00:00Z",
      relatedFiles: ["src/a.ts"],
    });
    await placeAdHocDecision(paths, {
      id: adHoc,
      evt: "AE4",
      decisionId: DEC("DC4"),
      title: "captured inside the latest session",
      at: "2026-05-08T14:00:00Z",
    });
    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    // The pointers still name two sessions; what changes is how that is read.
    expect(summary.latestSession?.sessionId).toBe(work);
    expect(summary.latestDecision?.sessionId).toBe(adHoc);
    expect(summary.latestDecisionFromOtherSession).toBe(false);
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("Latest decision: captured inside the latest session");
    expect(body).not.toContain("different session");
  });

  it("F-C: does NOT flag a CLI decision recorded after Last session's captured end", async () => {
    // An imported session's ended_at is the end of what had been captured when
    // it was last imported, so a capture made later in the same session falls
    // after it.
    const paths = await setupPaths();
    const work = SES("WK5");
    const adHoc = SES("AD5");
    await placeSession(paths, {
      id: work,
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T13:00:00Z",
      endedAt: "2026-05-08T15:00:00Z",
      relatedFiles: ["src/a.ts"],
    });
    await placeAdHocDecision(paths, {
      id: adHoc,
      evt: "AE5",
      decisionId: DEC("DC5"),
      title: "captured after the last import",
      at: "2026-05-08T15:20:00Z",
    });
    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(summary.latestSession?.sessionId).toBe(work);
    expect(summary.latestDecisionFromOtherSession).toBe(false);
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).not.toContain("different session");
  });

  it("F-C: still flags a CLI decision recorded before Last session started", async () => {
    const paths = await setupPaths();
    const work = SES("WK6");
    const adHoc = SES("AD6");
    await placeSession(paths, {
      id: work,
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T13:00:00Z",
      endedAt: "2026-05-08T15:00:00Z",
      relatedFiles: ["src/a.ts"],
    });
    await placeAdHocDecision(paths, {
      id: adHoc,
      evt: "AE6",
      decisionId: DEC("DC6"),
      title: "captured by an earlier thread",
      at: "2026-05-08T12:40:00Z",
    });
    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(summary.latestSession?.sessionId).toBe(work);
    expect(summary.latestDecisionFromOtherSession).toBe(true);
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("this decision comes from a different session");
  });

  it("F-C: still flags an imported decision from a session running alongside Last session", async () => {
    // An imported session has an identity of its own, so it is compared by id
    // even though its decision is newer than Last session's start.
    const paths = await setupPaths();
    const work = SES("WK7"); // newest start -> Last session
    const alongside = SES("PR7");
    await placeSession(paths, {
      id: work,
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T13:00:00Z",
      endedAt: "2026-05-08T15:00:00Z",
      relatedFiles: ["src/a.ts"],
    });
    await placeSession(
      paths,
      {
        id: alongside,
        status: "completed",
        source: "claude-code-import",
        // Overlaps Last session without containing it: a session that ran
        // entirely inside another is not a Last session candidate at all.
        startedAt: "2026-05-08T12:00:00Z",
        endedAt: "2026-05-08T14:30:00Z",
        relatedFiles: ["src/b.ts"],
      },
      decisionLine(alongside, "PE7", DEC("DC7"), "decided alongside", "2026-05-08T14:00:00Z", {
        source: "claude-code-import",
      }),
    );
    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(summary.latestSession?.sessionId).toBe(work);
    expect(summary.latestDecision?.sessionId).toBe(alongside);
    expect(summary.latestDecisionFromOtherSession).toBe(true);
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("this decision comes from a different session");
  });

  it("F-C: does NOT flag a CLI decision whose ad-hoc session is the only session", async () => {
    const paths = await setupPaths();
    await placeAdHocDecision(paths, {
      id: SES("AD8"),
      evt: "AE8",
      decisionId: DEC("DC8"),
      title: "only a decision",
      at: "2026-05-08T14:00:00Z",
    });
    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(summary.latestDecision).not.toBeNull();
    // With no session that did work, the ad-hoc session is Last session and
    // the decision is its own.
    expect(summary.latestSession?.sessionId).toBe(SES("AD8"));
    expect(summary.latestDecisionFromOtherSession).toBe(false);
  });

  it("F-C: reports no disagreement when either pointer is missing", async () => {
    // A decision with no live session to compare against: its only session is
    // a round-trip import, which Last session leaves out.
    const paths = await setupPaths();
    const imported = SES("RT9");
    await placeSession(
      paths,
      {
        id: imported,
        status: "imported",
        source: "import",
        startedAt: "2026-05-08T13:00:00Z",
        relatedFiles: ["src/a.ts"],
      },
      decisionLine(imported, "RE9", DEC("DC9"), "an imported decision", "2026-05-08T13:10:00Z"),
    );
    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(summary.latestDecision?.sessionId).toBe(imported);
    expect(summary.latestSession).toBeNull();
    expect(summary.latestDecisionFromOtherSession).toBe(false);
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).not.toContain("different session");

    // Neither pointer.
    const empty = await setupSeparatePaths();
    const none = await summarizeOrientation({ paths: empty, nowIso: FIXED_NOW_ISO });
    expect(none.latestDecision).toBeNull();
    expect(none.latestSession).toBeNull();
    expect(none.latestDecisionFromOtherSession).toBe(false);
  });
});

describe("renderOrientation (federation / multi-host)", () => {
  // Federated host stores live in their own temp dirs (mirrors of another
  // host's `.basou`, reachable here as local paths). Track + clean them
  // separately from the module-level `workDir`.
  let hostDirs: string[] = [];
  afterEach(async () => {
    for (const d of hostDirs) await rm(d, { recursive: true, force: true });
    hostDirs = [];
  });
  async function setupHostStore(): Promise<BasouPaths> {
    const d = await mkdtemp(join(tmpdir(), "basou-orient-host-"));
    hostDirs.push(d);
    return ensureBasouDirectory(d);
  }

  it("merges a remote host's sessions, attributing latest session + decision to the host", async () => {
    const local = await setupPaths();
    await placeSession(
      local,
      { id: SES("A01"), status: "completed", startedAt: "2026-05-08T10:00:00Z" },
      startedLine(SES("A01"), "E01", "2026-05-08T10:00:00Z") +
        decisionLine(SES("A01"), "E02", DEC("D01"), "local decision", "2026-05-08T10:05:00Z"),
    );

    const laptop = await setupHostStore();
    await placeSession(
      laptop,
      {
        id: SES("R01"),
        status: "completed",
        startedAt: "2026-05-08T12:00:00Z",
        label: "laptop work",
        relatedFiles: ["remote.ts"],
      },
      startedLine(SES("R01"), "E03", "2026-05-08T12:00:00Z") +
        decisionLine(SES("R01"), "E04", DEC("D02"), "remote decision", "2026-05-08T12:30:00Z"),
    );

    const federatedRoots = [{ paths: laptop, host: "laptop" }];
    const summary = await summarizeOrientation({
      paths: local,
      nowIso: FIXED_NOW_ISO,
      federatedRoots,
    });

    expect(summary.sessionCount).toBe(2);
    expect(summary.hosts).toEqual(["laptop"]);
    expect(summary.latestSession?.sessionId).toBe(SES("R01"));
    expect(summary.latestSession?.host).toBe("laptop");
    // The remote decision can only be the latest if its events were replayed
    // from the LAPTOP store (entry.sourceRoot.sessions). If the renderer still
    // read events from the local store, R01's events would be unreadable there
    // and "remote decision" would never surface — so this pins the seam.
    expect(summary.latestDecision?.title).toBe("remote decision");
    expect(summary.latestDecision?.host).toBe("laptop");

    const { body } = await renderOrientation({
      paths: local,
      nowIso: FIXED_NOW_ISO,
      federatedRoots,
    });
    expect(body).toContain("@laptop");
    expect(body).toContain("> hosts: local, laptop");
    expect(body).toContain("Missed work on other hosts cannot be assessed here");
  });

  it("judges a federated host's CLI decision by time, like a local one", async () => {
    // Last session is local; the decision was captured on another host while
    // it was running. The decision's ad-hoc session lives in the host's store,
    // so its source kind has to be found there.
    const local = await setupPaths();
    await placeSession(local, {
      id: SES("A01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T13:00:00Z",
      endedAt: "2026-05-08T15:00:00Z",
      relatedFiles: ["src/a.ts"],
    });
    const laptop = await setupHostStore();
    await placeSession(
      laptop,
      {
        id: SES("R01"),
        status: "completed",
        source: "human",
        startedAt: "2026-05-08T14:00:00Z",
        endedAt: "2026-05-08T14:00:00Z",
      },
      decisionLine(SES("R01"), "E01", DEC("D01"), "captured on the laptop", "2026-05-08T14:00:00Z"),
    );
    const federatedRoots = [{ paths: laptop, host: "laptop" }];
    const summary = await summarizeOrientation({
      paths: local,
      nowIso: FIXED_NOW_ISO,
      federatedRoots,
    });
    expect(summary.latestSession?.sessionId).toBe(SES("A01"));
    expect(summary.latestDecision?.sessionId).toBe(SES("R01"));
    expect(summary.latestDecision?.host).toBe("laptop");
    expect(summary.latestDecisionFromOtherSession).toBe(false);
    const { body } = await renderOrientation({
      paths: local,
      nowIso: FIXED_NOW_ISO,
      federatedRoots,
    });
    expect(body).toContain("Latest decision: captured on the laptop");
    expect(body).not.toContain("different session");
  });

  it("scopes the green freshness verdict to THIS host when federated (no global current claim)", async () => {
    const local = await setupPaths();
    await placeSession(local, {
      id: SES("A01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: FIXED_NOW_ISO,
    });
    const laptop = await setupHostStore();
    await placeSession(laptop, {
      id: SES("B01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T12:00:00Z",
    });
    const { body } = await renderOrientation({
      paths: local,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 0, updatedSessions: 0 },
      federatedRoots: [{ paths: laptop, host: "laptop" }],
    });
    // The probe is local-only, so the green claim must not read as global.
    expect(body).toContain("✅ The capture on this host (local) is current");
    expect(body).not.toContain("✅ The capture is current");
    expect(body).toContain("Missed work on other hosts cannot be assessed here");
  });

  it("attributes a remote suspect session to its host (@host on the suspect line)", async () => {
    const local = await setupPaths();
    await placeSession(
      local,
      { id: SES("A01"), status: "completed", startedAt: "2026-05-08T10:00:00Z" },
      startedLine(SES("A01"), "E01", "2026-05-08T10:00:00Z"),
    );
    const laptop = await setupHostStore();
    // A `running` session whose last event is > 24h before nowIso => suspect.
    await placeSession(
      laptop,
      { id: SES("B01"), status: "running", startedAt: "2026-05-07T00:00:00Z" },
      startedLine(SES("B01"), "E02", "2026-05-07T00:00:00Z"),
    );
    const { body } = await renderOrientation({
      paths: local,
      nowIso: FIXED_NOW_ISO,
      federatedRoots: [{ paths: laptop, host: "laptop" }],
    });
    expect(body).toContain("### Suspect sessions (1)");
    const suspectLine = body
      .split("\n")
      .find((l) => l.includes("(running)") && l.includes("@laptop"));
    expect(suspectLine).toBeDefined();
  });

  it("de-duplicates a session id present in both stores, local winning", async () => {
    const local = await setupPaths();
    await placeSession(
      local,
      { id: SES("C01"), status: "completed", startedAt: "2026-05-08T10:00:00Z" },
      startedLine(SES("C01"), "E01", "2026-05-08T10:00:00Z"),
    );
    const laptop = await setupHostStore();
    await placeSession(
      laptop,
      { id: SES("C01"), status: "completed", startedAt: "2026-05-08T10:00:00Z" },
      startedLine(SES("C01"), "E02", "2026-05-08T10:00:00Z"),
    );

    const summary = await summarizeOrientation({
      paths: local,
      nowIso: FIXED_NOW_ISO,
      federatedRoots: [{ paths: laptop, host: "laptop" }],
    });
    expect(summary.sessionCount).toBe(1);
    // Local-first: the survivor is the local copy (host null), so no host banner.
    expect(summary.hosts).toEqual([]);
  });

  it("skips an unreadable host mirror via onHostUnavailable; local still renders", async () => {
    const local = await setupPaths();
    await placeSession(
      local,
      { id: SES("A01"), status: "completed", startedAt: "2026-05-08T10:00:00Z" },
      startedLine(SES("A01"), "E01", "2026-05-08T10:00:00Z"),
    );
    const laptop = await setupHostStore();
    // Replace the sessions dir with a file so enumerateSessionDirs throws ENOTDIR
    // (present-but-unreadable, not ENOENT) — the onRootUnavailable path.
    await rm(laptop.sessions, { recursive: true, force: true });
    await writeFile(laptop.sessions, "not a dir");

    const unavailable: string[] = [];
    const summary = await summarizeOrientation({
      paths: local,
      nowIso: FIXED_NOW_ISO,
      federatedRoots: [{ paths: laptop, host: "laptop" }],
      onHostUnavailable: (host) => unavailable.push(host),
    });
    expect(unavailable).toEqual(["laptop"]);
    expect(summary.sessionCount).toBe(1);
    expect(summary.latestSession?.sessionId).toBe(SES("A01"));
  });

  it("an absent host path contributes nothing, silently (no onHostUnavailable)", async () => {
    const local = await setupPaths();
    await placeSession(
      local,
      { id: SES("A01"), status: "completed", startedAt: "2026-05-08T10:00:00Z" },
      startedLine(SES("A01"), "E01", "2026-05-08T10:00:00Z"),
    );
    const unavailable: string[] = [];
    const summary = await summarizeOrientation({
      paths: local,
      nowIso: FIXED_NOW_ISO,
      // A store whose sessions dir does not exist (ENOENT) → silently empty.
      federatedRoots: [{ paths: await missingStorePaths(), host: "ghost" }],
      onHostUnavailable: (host) => unavailable.push(host),
    });
    expect(unavailable).toEqual([]);
    expect(summary.sessionCount).toBe(1);
    expect(summary.hosts).toEqual([]);
  });

  async function missingStorePaths(): Promise<BasouPaths> {
    // A real BasouPaths whose store dirs do not exist (parent temp dir is empty).
    const d = await mkdtemp(join(tmpdir(), "basou-orient-ghost-"));
    hostDirs.push(d);
    const paths = await ensureBasouDirectory(d);
    await rm(paths.sessions, { recursive: true, force: true });
    return paths;
  }

  it("is byte-identical to local-only when no federated roots are given", async () => {
    const local = await setupPaths();
    await placeSession(
      local,
      { id: SES("A01"), status: "completed", startedAt: "2026-05-08T10:00:00Z" },
      startedLine(SES("A01"), "E01", "2026-05-08T10:00:00Z"),
    );
    const withEmpty = await renderOrientation({
      paths: local,
      nowIso: FIXED_NOW_ISO,
      federatedRoots: [],
    });
    const without = await renderOrientation({ paths: local, nowIso: FIXED_NOW_ISO });
    expect(withEmpty.body).toBe(without.body);
    expect(without.body).not.toContain("> hosts: local");
    expect(without.body).not.toContain("@laptop");
  });
});

describe("renderOrientation (cross-project out-of-root files)", () => {
  it("flags latest-session files outside the declared source_roots, ignoring agent infra", async () => {
    const paths = await setupPaths();
    const repoRoot = getWorkDir();
    // Declare source_roots = the repo root only. A file under the repo is
    // in-root; an absolute /etc path is out-of-root; a ~/.claude path is agent
    // infra and must NOT be flagged.
    await writeManifest(paths, createManifest({ workspaceName: "test-ws", sourceRoots: ["."] }));
    await placeSession(paths, {
      id: SES("X01"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T12:00:00+09:00",
      workingDirectory: repoRoot,
      relatedFiles: ["src/in-repo.ts", "/etc/hosts", "~/.claude/plans/p.md"],
    });
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("outside source_roots");
    expect(body).toContain("/etc/hosts");
    // The advisory line names only the out-of-root file, not the in-repo or
    // agent-infra ones.
    const warnLine = body.split("\n").find((l) => l.includes("outside source_roots")) ?? "";
    expect(warnLine).toContain("/etc/hosts");
    expect(warnLine).not.toContain("src/in-repo.ts");
    expect(warnLine).not.toContain(".claude/plans");
  });

  it("flags an out-of-root file even when it falls past the display cap (overflow)", async () => {
    const paths = await setupPaths();
    const repoRoot = getWorkDir();
    await writeManifest(paths, createManifest({ workspaceName: "test-ws", sourceRoots: ["."] }));
    // 11 in-repo files sort before the single out-of-root "~/..." entry (ASCII
    // "~" > "s"), pushing it past the 10-file display cap. The advisory must
    // still count it because classification runs over the FULL set.
    const inRepo = Array.from({ length: 11 }, (_, i) => `src/f${String(i).padStart(2, "0")}.ts`);
    await placeSession(paths, {
      id: SES("X03"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T12:00:00+09:00",
      workingDirectory: repoRoot,
      relatedFiles: [...inRepo, "~/zzz-not-a-project/blog.md"],
    });
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const warnLine = body.split("\n").find((l) => l.includes("outside source_roots")) ?? "";
    expect(warnLine).toContain("⚠ 1 outside source_roots");
    expect(warnLine).toContain("~/zzz-not-a-project/blog.md");
  });

  // A scratch directory an agent tool names after the session's own working
  // directory carries a WORKSPACE NAME. It is also a temp file that says
  // nothing about where the work stands, so the position drops it from both
  // the recent-files line and the out-of-root advisory, which read one set.
  it("omits per-session scratch paths from the files line and the advisory", async () => {
    const paths = await setupPaths();
    const repoRoot = getWorkDir();
    await writeManifest(paths, createManifest({ workspaceName: "test-ws", sourceRoots: ["."] }));
    await placeSession(paths, {
      id: SES("X05"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T12:00:00+09:00",
      workingDirectory: repoRoot,
      relatedFiles: [
        "src/in-repo.ts",
        "/private/tmp/claude-501/-home-tester-projects-beta-workspace/ab/scratchpad/n.md",
      ],
    });
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("src/in-repo.ts");
    expect(body).not.toContain("scratchpad");
    expect(body).not.toContain("beta-workspace");
    // The only remaining file is in-repo, so no advisory is warranted at all.
    expect(body).not.toContain("outside source_roots");
  });

  // The session label carries a file count minted at import over the unfiltered
  // set, so a silently shorter list would read as a contradiction. The note also
  // separates "touched nothing" from "everything touched was scratch".
  it("reports how many scratch paths it left out, alongside the ones it kept", async () => {
    const paths = await setupPaths();
    const repoRoot = getWorkDir();
    await writeManifest(paths, createManifest({ workspaceName: "test-ws", sourceRoots: ["."] }));
    await placeSession(paths, {
      id: SES("X07"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T12:00:00+09:00",
      workingDirectory: repoRoot,
      relatedFiles: [
        "src/kept.ts",
        "/private/tmp/claude-501/-home-tester-projects-beta-workspace/a/scratchpad/one.md",
        "/private/tmp/claude-501/-home-tester-projects-beta-workspace/a/scratchpad/two.md",
      ],
    });
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("src/kept.ts");
    expect(body).toContain("(+2 scratch omitted)");
    expect(body).not.toContain("beta-workspace");
  });

  it("still names the files line when every recorded file was scratch", async () => {
    const paths = await setupPaths();
    const repoRoot = getWorkDir();
    await writeManifest(paths, createManifest({ workspaceName: "test-ws", sourceRoots: ["."] }));
    await placeSession(paths, {
      id: SES("X08"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T12:00:00+09:00",
      workingDirectory: repoRoot,
      relatedFiles: ["/tmp/claude-501/-home-tester-projects-beta-workspace/a/scratchpad/only.md"],
    });
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("(+1 scratch omitted)");
    expect(body).not.toContain("beta-workspace");
  });

  it("does not count a dropped scratch path toward the overflow total", async () => {
    const paths = await setupPaths();
    const repoRoot = getWorkDir();
    await writeManifest(paths, createManifest({ workspaceName: "test-ws", sourceRoots: ["."] }));
    // Exactly the 10-file display cap, plus one scratch path. Were the scratch
    // path counted, the line would report one overflowing file.
    const inRepo = Array.from({ length: 10 }, (_, i) => `src/f${String(i).padStart(2, "0")}.ts`);
    await placeSession(paths, {
      id: SES("X06"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T12:00:00+09:00",
      workingDirectory: repoRoot,
      relatedFiles: [...inRepo, "/tmp/claude-501/-home-tester-projects-beta-workspace/x.md"],
    });
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    // The recently-changed line; the recent-direction digest below it shows
    // three of the ten and counts the other seven, which is a different cap.
    const filesLine = body.split("\n").find((l) => l.startsWith("- Recently changed files:"));
    expect(filesLine).toBeDefined();
    expect(filesLine).not.toContain("more)");
    expect(body).toContain("  - Changed: src/f00.ts, src/f01.ts, src/f02.ts (... +7 more)");
    expect(body).not.toContain("beta-workspace");
  });

  it("skips a voided decision when picking the latest direction", async () => {
    const paths = await setupPaths();
    const sid = SES("V10");
    const kept = DEC("VK1");
    const voided = DEC("VV1");
    const mk = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;
    const events =
      mk({
        schema_version: "0.1.0",
        type: "decision_recorded",
        id: EVT("VE1"),
        session_id: sid,
        occurred_at: "2026-05-08T10:00:00.000Z",
        source: "human",
        decision_id: kept,
        title: "keep this direction",
      }) +
      mk({
        schema_version: "0.1.0",
        type: "decision_recorded",
        id: EVT("VE2"),
        session_id: sid,
        occurred_at: "2026-05-08T11:00:00.000Z",
        source: "human",
        decision_id: voided,
        title: "wrong project decision",
      }) +
      mk({
        schema_version: "0.1.0",
        type: "decision_voided",
        id: EVT("VE3"),
        session_id: sid,
        occurred_at: "2026-05-08T12:00:00.000Z",
        source: "local-cli",
        decision_id: voided,
        reason: "belongs to blog",
      });
    await placeSession(
      paths,
      { id: sid, status: "completed", source: "claude-code-import" },
      events,
    );
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("keep this direction");
    expect(body).not.toContain("wrong project decision");
  });

  it("does not flag anything when source_roots is undeclared (solo project)", async () => {
    const paths = await setupPaths();
    const repoRoot = getWorkDir();
    // No source_roots in the manifest ⇒ solo project ⇒ no declared boundary.
    await writeManifest(paths, createManifest({ workspaceName: "test-ws" }));
    await placeSession(paths, {
      id: SES("X02"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T12:00:00+09:00",
      workingDirectory: repoRoot,
      relatedFiles: ["/etc/hosts"],
    });
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).not.toContain("outside source_roots");
  });
});

describe("orientation — open tracks (strategic continuation)", () => {
  it("surfaces an open track with its rationale in the Open tracks frame", async () => {
    const paths = await setupPaths();
    const sid = SES("T01");
    await placeSession(
      paths,
      { id: sid, status: "completed", source: "claude-code-import" },
      decisionLine(
        sid,
        "ET1",
        DEC("TR1"),
        "Phase 5 admin form coverage (6/19)",
        "2026-05-08T12:00:00Z",
        {
          kind: "track",
          rationale: "raw-JSON admin editing is a stopgap, not the final shape",
        },
      ),
    );
    const { body, openTrackCount } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(openTrackCount).toBe(1);
    expect(body).toContain("## Where you are heading");
    expect(body).toContain("### Open tracks (shown until closed) (1)");
    expect(body).toContain("Phase 5 admin form coverage (6/19)");
    expect(body).toContain("Why: raw-JSON admin editing is a stopgap, not the final shape");
    expect(body).toContain("basou decision void");
  });

  it("prints the FULL decision id for every open track, so a same-millisecond batch stays distinguishable", async () => {
    // Monotonic ULIDs minted in one `decision capture` share the timestamp and
    // all but the trailing characters, so no prefix can tell them apart.
    const paths = await setupPaths();
    const sid = SES("T09");
    const a = "decision_01HXABCDEF1234567890ABCTQG";
    const b = "decision_01HXABCDEF1234567890ABCTQH";
    await placeSession(
      paths,
      { id: sid, status: "completed" },
      decisionLine(sid, "EQ1", a, "first of the batch", "2026-05-08T12:00:00Z", {
        kind: "track",
      }) +
        decisionLine(sid, "EQ2", b, "second of the batch", "2026-05-08T12:00:00Z", {
          kind: "track",
        }),
    );
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain(`[${a}]`);
    expect(body).toContain(`[${b}]`);
    // Both ids are the ones the close instruction below them actually accepts.
    expect(body).toContain("basou decision void");
  });

  it("does NOT surface a track once it is voided (closed)", async () => {
    const paths = await setupPaths();
    const sid = SES("T02");
    const did = DEC("TR2");
    const events =
      decisionLine(sid, "ET2", did, "closed track", "2026-05-08T12:00:00Z", { kind: "track" }) +
      voidLine(sid, "ET3", did, "2026-05-08T13:00:00Z", { reason: "shipped" });
    await placeSession(
      paths,
      { id: sid, status: "completed", source: "claude-code-import" },
      events,
    );
    const { body, openTrackCount } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(openTrackCount).toBe(0);
    expect(body).not.toContain("### Open tracks");
    expect(body).not.toContain("closed track");
  });

  it("orders multiple open tracks newest first", async () => {
    const paths = await setupPaths();
    const sid = SES("T03");
    const events =
      decisionLine(sid, "ET4", DEC("TR3"), "older track", "2026-05-08T10:00:00Z", {
        kind: "track",
      }) +
      decisionLine(sid, "ET5", DEC("TR4"), "newer track", "2026-05-08T14:00:00Z", {
        kind: "track",
      });
    await placeSession(
      paths,
      { id: sid, status: "completed", source: "claude-code-import" },
      events,
    );
    const { body, openTrackCount } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(openTrackCount).toBe(2);
    expect(body.indexOf("newer track")).toBeLessThan(body.indexOf("older track"));
  });

  it("an open track suppresses the no-direction fallback even without a note or planned task", async () => {
    const paths = await setupPaths();
    const sid = SES("T04");
    await placeSession(
      paths,
      { id: sid, status: "completed", source: "claude-code-import" },
      decisionLine(sid, "ET6", DEC("TR5"), "the track", "2026-05-08T12:00:00Z", { kind: "track" }),
    );
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("### Open tracks");
    expect(body).not.toContain("no planned tasks or recorded next step");
  });

  it("points at `basou decision gaps` when a captured decision has no task carrying it", async () => {
    const paths = await setupPaths();
    const sid = SES("G01");
    await placeSession(
      paths,
      { id: sid, status: "completed", source: "claude-code-import" },
      // After DECISION_GAPS_EPOCH and written by `basou decision capture`, so it
      // is in the population the count is defined over.
      decisionLine(sid, "EG1", DEC("GA1"), "a ratified plan", "2026-09-19T00:00:00.000Z", {
        source: LOCAL_CLI_EVENT_SOURCE,
      }),
    );
    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(summary.openDecisionGaps).toBe(1);
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).toContain("basou decision gaps");
  });

  it("stays silent about decision gaps once a task carries the decision", async () => {
    const paths = await setupPaths();
    const sid = SES("G02");
    await placeSession(
      paths,
      { id: sid, status: "completed", source: "claude-code-import" },
      decisionLine(sid, "EG2", DEC("GA2"), "a ratified plan", "2026-09-19T00:00:00.000Z", {
        source: LOCAL_CLI_EVENT_SOURCE,
      }),
    );
    await mkdir(paths.tasks, { recursive: true });
    await writeFile(
      join(paths.tasks, "task_01HXABCDEF1234567890ABCG02.md"),
      `covers ${DEC("GA2")}`,
    );

    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(summary.openDecisionGaps).toBe(0);
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(body).not.toContain("basou decision gaps");
  });

  it("summarizeOrientation exposes openTracks (with rationale) as structured facts", async () => {
    const paths = await setupPaths();
    const sid = SES("T05");
    await placeSession(
      paths,
      { id: sid, status: "completed", source: "claude-code-import" },
      decisionLine(sid, "ET7", DEC("TR6"), "structured track", "2026-05-08T12:00:00Z", {
        kind: "track",
        rationale: "why it matters",
      }),
    );
    const summary = await summarizeOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(summary.openTracks).toHaveLength(1);
    expect(summary.openTracks[0]?.title).toBe("structured track");
    expect(summary.openTracks[0]?.rationale).toBe("why it matters");
  });

  it("an open track survives a LATER plain decision and coexists with Latest decision (the intent-leak regression)", async () => {
    const paths = await setupPaths();
    const sid = SES("T07");
    const events =
      decisionLine(sid, "ET8", DEC("TR7"), "the strategic track", "2026-05-08T10:00:00Z", {
        kind: "track",
      }) +
      // Newer PLAIN decision: pre-keystone this displaced the track from the
      // single Latest decision pointer and the track was lost. It must still surface.
      decisionLine(sid, "ET9", DEC("TR8"), "a later tactical call", "2026-05-08T12:00:00Z");
    await placeSession(
      paths,
      { id: sid, status: "completed", source: "claude-code-import" },
      events,
    );
    const { body, openTrackCount } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(openTrackCount).toBe(1);
    // The later decision is the latest direction…
    expect(body).toContain("Latest decision: a later tactical call");
    // …yet the strategic track still resurfaces in its own frame.
    expect(body).toContain("### Open tracks");
    expect(body).toContain("the strategic track");
  });

  it("nudges toward --track on the no-direction path (discoverability) but not when a track is open", async () => {
    const paths = await setupPaths();
    // No track / note / planned task, and a fresh (non-stale) latest decision.
    const sid = SES("T08");
    await placeSession(
      paths,
      {
        id: sid,
        status: "completed",
        source: "claude-code-import",
        endedAt: "2026-05-08T12:00:00Z",
      },
      decisionLine(sid, "ETA", DEC("TR9"), "some decision", "2026-05-08T12:00:00Z"),
    );
    const withoutTrack = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(withoutTrack.body).toContain("`basou decision record --track`");

    // With an open track, the forward section already has direction → no nudge.
    const sid2 = SES("T09");
    await placeSession(
      paths,
      { id: sid2, status: "completed", source: "claude-code-import" },
      decisionLine(sid2, "ETB", DEC("TRA"), "open track", "2026-05-08T13:00:00Z", {
        kind: "track",
      }),
    );
    const withTrack = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(withTrack.body).not.toContain("`basou decision record --track`");
  });

  it("caps the displayed tracks at 10 and notes the overflow", async () => {
    const paths = await setupPaths();
    const sid = SES("T06");
    let events = "";
    // 11 open tracks; the 11th (oldest) should be folded into the overflow note.
    for (let i = 0; i < 11; i += 1) {
      const tag = `K${i.toString().padStart(2, "0")}`;
      const minute = (10 + i).toString().padStart(2, "0");
      events += decisionLine(sid, tag, DEC(tag), `track ${tag}`, `2026-05-08T12:${minute}:00Z`, {
        kind: "track",
      });
    }
    await placeSession(
      paths,
      { id: sid, status: "completed", source: "claude-code-import" },
      events,
    );
    const { body, openTrackCount } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(openTrackCount).toBe(11);
    expect(body).toContain("### Open tracks (shown until closed) (11)");
    expect(body).toContain("... +1 more (see decisions.md)");
  });
});

describe("renderOrientation (view language)", () => {
  it("renders Japanese chrome when the manifest anchor declares language: ja", async () => {
    const paths = await setupPaths();
    const manifest = createManifest({ workspaceName: "fixture" });
    manifest.repos = [{ path: ".", language: "ja" }];
    await writeManifest(paths, manifest);
    await placeSession(paths, { id: SES("S01"), status: "completed" });
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain("## 今どこにいる");
    expect(result.body).toContain("## 最近の流れ (直近 5 session)");
    expect(result.body).toContain("## 何が動く");
    expect(result.body).toContain("## どこへ向かう");
    expect(result.body).toContain("## これは最新か");
    expect(result.body).toContain("- 最終 session: ");
    expect(result.body).toContain("ℹ️ 取り込み済みの状態を表示しています。");
  });

  it("renders en chrome when the anchor declares en+ja (one chrome; en floor)", async () => {
    const paths = await setupPaths();
    const manifest = createManifest({ workspaceName: "fixture" });
    manifest.repos = [{ path: ".", language: "en+ja" }];
    await writeManifest(paths, manifest);
    await placeSession(paths, { id: SES("S01"), status: "completed" });
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain("## Where you are now");
    expect(result.body).not.toContain("## 今どこにいる");
  });

  it("honors an explicit language override without reading the manifest", async () => {
    const paths = await setupPaths();
    await placeSession(paths, { id: SES("S01"), status: "completed" });
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO, language: "ja" });
    expect(result.body).toContain("## 今どこにいる");
  });

  // Golden full-text lock on the JA chrome: `language: ja` promises the exact
  // pre-i18n bytes, so any edit to the JA table (or to how the renderer
  // assembles it) must show up here as a full-body diff, not slip through a
  // handful of toContain probes. The fixture deliberately exercises the wide
  // JA surface: banner, all five headings, in-flight tasks/approvals, an open
  // track with rationale, a next-step note, the recent-direction arc, and the
  // stale freshness verdict.
  it("golden: a ja workspace renders this exact body", async () => {
    const paths = await setupPaths();
    const manifest = createManifest({ workspaceName: "fixture" });
    manifest.repos = [{ path: ".", language: "ja" }];
    await writeManifest(paths, manifest);
    const sid = SES("G01");
    await placeSession(
      paths,
      {
        id: sid,
        status: "completed",
        label: "golden fixture",
        source: "claude-code-import",
        startedAt: "2026-05-08T11:00:00+09:00",
        endedAt: "2026-05-08T12:00:00+09:00",
        relatedFiles: ["src/a.ts", "src/b.ts"],
      },
      startedLine(sid, "G01", "2026-05-08T11:00:00+09:00") +
        decisionLine(
          sid,
          "G02",
          DEC("G01"),
          "adopt zod for schema validation",
          "2026-05-08T11:30:00+09:00",
          {
            kind: "track",
            rationale: "single source of truth for schemas",
          },
        ) +
        noteLine(
          sid,
          "G03",
          "wire the golden fixture into CI",
          "2026-05-08T11:40:00+09:00",
          "next_step",
        ) +
        endedLine(sid, "G04", "2026-05-08T12:00:00+09:00"),
    );
    await placeTaskFile(paths, {
      id: TASK("G01"),
      title: "golden task",
      status: "planned",
      sessionId: sid,
    });
    await placePendingApproval(paths, { id: APPR("G01"), sessionId: sid });
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      staleness: { newSessions: 1, updatedSessions: 1 },
    });
    expect(result.body).toBe(JA_GOLDEN_BODY);
  });
});

const JA_GOLDEN_BODY = [
  "# Orientation",
  "",
  "> Generated at 2026-05-09T03:00:00.000Z · sessions 1 · newest 25h 00m ago · pending 1 · suspect 0",
  "",
  "> ⚠️ **古いです（未取り込み 新規 1 件・更新 1 件）** — 着手前に必ず `basou refresh` を実行してください(詳細は末尾「これは最新か」)。",
  "",
  "## 今どこにいる",
  "",
  "- 最終 session: golden fixture (completed) [ses_01HXABCDEF]",
  "- 直近の判断: adopt zod for schema validation [decision_01HXABCDEF1234567890ABCG01] (1日前)",
  "- 直近の変更ファイル: src/a.ts, src/b.ts",
  "",
  "## 最近の流れ (直近 5 session)",
  "",
  "- golden fixture (1日前)",
  "  - 判断: adopt zod for schema validation",
  "  - 次の起点: wire the golden fixture into CI",
  "",
  "## 何が動く",
  "",
  "### 進行中 task (in_progress 0・planned 1)",
  "- (in_progress の task はありません)",
  "",
  "### 承認待ち (1)",
  "- [high] command: deploy to production — session ses_01HXABCDEF, since 2026-05-08T11:00:00+09:00",
  "",
  "### 要注意 session (0)",
  "- (none)",
  "",
  "## どこへ向かう",
  "",
  "### 未完トラック (close まで継続表示) (1)",
  "- adopt zod for schema validation [decision_01HXABCDEF1234567890ABCG01] (1日前)",
  "  - 理由: single source of truth for schemas",
  "完了したら `basou decision void <decision_id>` で閉じてください。閉じるまで毎回ここに表示されます。",
  "",
  "- 次の起点 (記録済み, 1日前): wire the golden fixture into CI [session ses_01HXABCDEF]",
  "- planned の task が 1 件あります — `basou task list --status planned` で一覧できます。",
  "",
  "## これは最新か",
  "",
  "⚠️ 古いです。最後の取り込み以降に未取り込みの作業があります(新規 1 件・更新 1 件)。",
  "着手前に必ず `basou refresh` を実行してください。",
].join("\n");

describe("orientation: recorded text that carries control characters", () => {
  it("shows every recorded text escaped, on one line", async () => {
    const paths = await setupPaths();
    const ZWSP = String.fromCharCode(0x200b);
    const RLO = String.fromCharCode(0x202e);
    const id = SES("E09");
    await placeSession(
      paths,
      { id, status: "completed", startedAt: FIXED_NOW_ISO, label: `lab\u001b[2Jel${ZWSP}` },
      decisionLine(id, "E91", DEC("E91"), `dec\u009btitle${RLO}`, FIXED_NOW_ISO) +
        decisionLine(id, "E92", DEC("E92"), "track\u0007title", FIXED_NOW_ISO, {
          kind: "track",
          rationale: "why\n\n## Forged\u001b]0;T\u0007",
        }) +
        noteLine(id, "E93", "next\n## Forged step\u001b[31m", FIXED_NOW_ISO, "next_step"),
    );
    await placeTaskFile(paths, {
      id: "task_01HXABCDEF1234567890ABCTE9",
      title: `task\u001b[1m${ZWSP}title`,
      status: "in_progress",
      sessionId: id,
    });
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    for (const raw of ["\u001b", "\u0007", "\u009b", ZWSP, RLO]) expect(body).not.toContain(raw);
    expect(body).not.toMatch(/^## Forged/m);
    expect(body).toContain("lab\\x1b[2Jel\\u200b");
    expect(body).toContain("dec\\x9btitle\\u202e");
    expect(body).toContain("track\\x07title");
    expect(body).toContain("why ## Forged\\x1b]0;T\\x07");
    expect(body).toContain("next ## Forged step\\x1b[31m");
    expect(body).toContain("task\\x1b[1m\\u200btitle");
  });
});

describe("orientation: a file name that carries line breaks or control characters", () => {
  it("is shown escaped, on one line, in both places the position lists files", async () => {
    const paths = await setupPaths();
    await placeSession(paths, {
      id: SES("E01"),
      status: "completed",
      startedAt: FIXED_NOW_ISO,
      relatedFiles: ["new\n\n## Forged section\ntext\u001b[2J.txt"],
    });
    const result = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    // The position is handed to a session as context; a raw newline here would
    // let a file name write a heading of basou's own document.
    expect(result.body).not.toMatch(/^## Forged section/m);
    expect(result.body).not.toContain("\u001b");
    const lines = result.body.split("\n").filter((l) => l.includes("Forged section"));
    // The latest-session changed-files line AND the recent-direction "Changed:".
    expect(lines).toHaveLength(2);
    for (const line of lines)
      expect(line).toContain("new\\n\\n## Forged section\\ntext\\x1b[2J.txt");
  });
});

describe("orientation: an out-of-root file name that carries line breaks", () => {
  it("is shown escaped in the out-of-root warning too", async () => {
    const paths = await setupPaths();
    await writeManifest(paths, createManifest({ workspaceName: "test-ws", sourceRoots: ["."] }));
    const forged = "/etc/new\n\n## Forged section\ntext\u001b[2J.txt";
    await placeSession(paths, {
      id: SES("E02"),
      status: "completed",
      source: "claude-code-import",
      startedAt: "2026-05-08T12:00:00+09:00",
      workingDirectory: getWorkDir(),
      relatedFiles: [forged],
    });
    const { body } = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    const warnLine = body.split("\n").find((l) => l.includes("outside source_roots")) ?? "";
    expect(warnLine).toContain("/etc/new\\n\\n## Forged section\\ntext\\x1b[2J.txt");
    expect(body).not.toMatch(/^## Forged section/m);
    expect(body).not.toContain("\u001b");
  });
});

describe("orientation: the workspace's progress board", () => {
  const LINE = /^- Progress board: /m;

  it("says nothing of a board when there is none", async () => {
    const paths = await setupPaths();
    await placeSession(paths, { id: SES("S01"), status: "completed" });
    const omitted = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO });
    expect(omitted.body).not.toMatch(LINE);
    const none = await renderOrientation({ paths, nowIso: FIXED_NOW_ISO, board: null });
    expect(none.body).toBe(omitted.body);
  });

  it("says when the board was last recorded, its axis, and to follow the guide, in where you are now", async () => {
    const paths = await setupPaths();
    await placeSession(paths, { id: SES("S01"), status: "completed" });
    const at = new Date(Date.parse(FIXED_NOW_ISO) - 3 * 86_400_000).toISOString();
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      board: { lastRecordAt: at, axisVersion: 2 },
    });
    const where = result.body.slice(
      result.body.indexOf("## Where you are now"),
      result.body.indexOf("## Recent direction"),
    );
    const d = new Date(at);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    expect(where).toContain(
      `- Progress board: last record ${day} (3d ago), axis v2. To update it, follow \`basou board guide\`.\n`,
    );
  });

  it("gives the record's day on this host's clock, even in a zone with no name", async () => {
    const saved = process.env.TZ;
    try {
      for (const tz of ["Asia/Tokyo", "JST-9"]) {
        process.env.TZ = tz;
        const paths = await setupPaths();
        const result = await renderOrientation({
          paths,
          nowIso: FIXED_NOW_ISO,
          // 05:00 on 2026-05-06 in Tokyo, though still 2026-05-05 in UTC.
          board: { lastRecordAt: "2026-05-05T20:00:00.000Z", axisVersion: 1 },
        });
        expect(result.body).toContain("- Progress board: last record 2026-05-06 (");
      }
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });

  it("says when there is no record yet, when the records cannot be read, and when the axis is not known", async () => {
    const paths = await setupPaths();
    const body = async (board: {
      lastRecordAt: string | null | undefined;
      axisVersion: number | null;
    }) => (await renderOrientation({ paths, nowIso: FIXED_NOW_ISO, board })).body;
    expect(await body({ lastRecordAt: null, axisVersion: 1 })).toContain(
      "- Progress board: no record yet, axis v1. To update it, follow `basou board guide`.",
    );
    expect(await body({ lastRecordAt: undefined, axisVersion: null })).toContain(
      "- Progress board: its records cannot be read, axis version unknown. To update it, follow `basou board guide`.",
    );
  });

  it("writes the line in the anchor's language", async () => {
    const paths = await setupPaths();
    const result = await renderOrientation({
      paths,
      nowIso: FIXED_NOW_ISO,
      language: "ja",
      board: { lastRecordAt: null, axisVersion: 3 },
    });
    const line = result.body.split("\n").find((l) => l.includes("basou board guide")) ?? "";
    expect(line.startsWith("- ")).toBe(true);
    expect(line).not.toContain("Progress board");
    expect(line).toContain("v3");
  });
});

// ---------------------------------------------------------------------------
// The budget. A position is handed whole to an agent session only while it is
// short enough, and the tool on the receiving end measures it as a JavaScript
// string's length; past its limit the session gets the opening lines and a
// file path instead. These tests hold the body to the renderer's own
// constants, in both languages, at the worst a store can hold.
// ---------------------------------------------------------------------------
describe("orientation budget", () => {
  const NOW = "2026-12-01T00:00:00.000Z";
  // Two UTF-16 code units and four UTF-8 bytes: the character that makes a
  // code-unit budget and a byte budget come apart.
  const WIDE = "\u{20BB7}";
  const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const b32 = (n: number): string =>
    `${CROCKFORD[(n >> 10) & 31]}${CROCKFORD[(n >> 5) & 31]}${CROCKFORD[n & 31]}`;
  let eventSeq = 0;
  const nextEvt = (): string => b32(eventSeq++);
  /** At least `units` code units of text, every word carrying a wide character. */
  const filler = (tag: string, units: number): string =>
    `${tag} ${`word${WIDE} `.repeat(Math.ceil(units / 7))}`;
  /**
   * Exactly `units` code units, ending on a whole character and not on a
   * space: cut from the filler, then made up to length with ASCII.
   */
  const exact = (tag: string, units: number): string => {
    let text = filler(tag, units).slice(0, units);
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    return text.trimEnd().padEnd(units, "x");
  };
  /** No surrogate half stands alone. */
  const wellFormed = (text: string): boolean =>
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
  const at = (hoursBeforeNow: number): string =>
    new Date(Date.parse(NOW) - hoursBeforeNow * 3_600_000).toISOString();

  type Lang = "en" | "ja";
  const HEADINGS: Record<Lang, string[]> = {
    en: [
      "## Where you are now",
      "## Recent direction",
      "## What is in flight",
      "## Where you are heading",
      "## Is this current",
    ],
    ja: ["## 今どこにいる", "## 最近の流れ", "## 何が動く", "## どこへ向かう", "## これは最新か"],
  };
  const NEXT_STEP_LINE: Record<Lang, string> = {
    en: "- Next step (recorded,",
    ja: "- 次の起点 (記録済み,",
  };

  /** The body as `.basou/orientation.md` holds it: with its trailing newline. */
  const asFile = (body: string): string => `${body}\n`;

  function expectSectionsInOrder(body: string, lang: Lang): void {
    const positions = HEADINGS[lang].map((heading) =>
      body.split("\n").findIndex((line) => line.startsWith(heading)),
    );
    for (const position of positions) expect(position).toBeGreaterThan(-1);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  }

  /**
   * The largest store these tests build: every list longer than the position
   * shows, every recorded text past its display cap, wide characters in all of
   * them, and every conditional line the sections always carry switched on.
   */
  async function placeWorstCase(): Promise<{
    paths: BasouPaths;
    federatedRoots: { paths: BasouPaths; host: string }[];
  }> {
    const paths = await setupSeparatePaths();
    const repoRoot = join(paths.root, "..");
    await writeManifest(paths, createManifest({ workspaceName: "budget-ws", sourceRoots: ["."] }));
    const longPath = (i: number, outside: boolean): string =>
      `${outside ? "/opt/elsewhere" : "src"}/${`${WIDE}dir${i}/`.repeat(40)}file-${i}.ts`;

    // Ten sessions, newest first. The newest records only files (so it is the
    // latest session and its digest falls back to them); the rest record
    // decisions and notes past every cap.
    for (let i = 0; i < 10; i++) {
      const id = SES(b32(100 + i));
      const started = at(10 + i * 5);
      let events = "";
      if (i > 0) {
        for (let d = 0; d < 4; d++) {
          events += decisionLine(
            id,
            nextEvt(),
            DEC(b32(200 + i * 10 + d)),
            filler(`decision ${i}.${d}`, 1_000),
            at(10 + i * 5 - 0.1 * d),
            { source: LOCAL_CLI_EVENT_SOURCE },
          );
        }
        for (let n = 0; n < 2; n++) {
          events += noteLine(
            id,
            nextEvt(),
            filler(`note ${i}.${n}`, 2_000),
            at(10 + i * 5 - 0.5),
            "next_step",
          );
        }
      }
      await placeSession(
        paths,
        {
          id,
          status: "completed",
          source: "claude-code-import",
          startedAt: started,
          endedAt: i === 0 ? at(1) : at(9 + i * 5),
          label: filler(`session ${i}`, 1_000),
          workingDirectory: repoRoot,
          relatedFiles: Array.from({ length: 14 }, (_, f) => longPath(i * 100 + f, f % 2 === 1)),
        },
        events,
      );
    }

    // Thirty open tracks, the title and the rationale both far past their caps.
    let trackEvents = "";
    for (let k = 0; k < 30; k++) {
      trackEvents += decisionLine(
        SES(b32(300)),
        nextEvt(),
        DEC(b32(400 + k)),
        filler(`track ${k}`, 1_000),
        at(200 + k),
        { kind: "track", rationale: filler(`because ${k}`, 1_000) },
      );
    }
    await placeSession(
      paths,
      {
        id: SES(b32(300)),
        status: "completed",
        startedAt: at(260),
        endedAt: at(199),
        label: filler("tracks", 1_000),
      },
      trackEvents,
    );

    // Thirty suspect sessions: still marked running, yet their log says ended.
    for (let s = 0; s < 30; s++) {
      const id = SES(b32(500 + s));
      await placeSession(
        paths,
        { id, status: "running", startedAt: at(400 + s), label: filler(`suspect ${s}`, 1_000) },
        startedLine(id, nextEvt(), at(400 + s)) + endedLine(id, nextEvt(), at(399 + s)),
      );
    }

    // 120 planned and 30 in-progress tasks, and one file that will not parse.
    for (let n = 0; n < 150; n++) {
      await placeTaskFile(paths, {
        id: TASK(b32(600 + n)),
        title: filler(`task ${n}`, 1_000),
        status: n < 30 ? "in_progress" : "planned",
        sessionId: SES(b32(101)),
        linkedSessions: [SES(b32(101)), SES(b32(102)), SES(b32(103))],
      });
    }
    await writeFile(join(paths.tasks, `${TASK(b32(900))}.md`), "not a task file at all\n");

    for (let a = 0; a < 30; a++) {
      await placePendingApproval(paths, {
        id: APPR(b32(700 + a)),
        sessionId: SES(b32(101)),
        risk: "critical",
        kind: filler(`kind ${a}`, 300),
        reason: filler(`reason ${a}`, 1_000),
        expiresAt: "2026-01-01T00:00:00.000Z",
      });
    }

    // Ten other hosts, each label far past its cap, each with one session.
    const federatedRoots: { paths: BasouPaths; host: string }[] = [];
    for (let h = 0; h < 10; h++) {
      const hostPaths = await setupSeparatePaths();
      await placeSession(hostPaths, {
        id: SES(b32(800 + h)),
        status: "completed",
        startedAt: at(500 + h),
        endedAt: at(499 + h),
      });
      federatedRoots.push({ paths: hostPaths, host: filler(`host-${h}`, 100) });
    }
    return { paths, federatedRoots };
  }

  it("the section shares add up to the body budget", () => {
    const shares = Object.values(ORIENTATION_SECTION_BUDGET).reduce((sum, n) => sum + n, 0);
    expect(shares).toBe(ORIENTATION_BODY_BUDGET);
  });

  for (const lang of ["en", "ja"] as const) {
    it(`the worst-case store renders within the budget, every section whole (${lang})`, async () => {
      const { paths, federatedRoots } = await placeWorstCase();
      const result = await renderOrientation({
        paths,
        nowIso: NOW,
        language: lang,
        federatedRoots,
        staleness: { newSessions: 4, updatedSessions: 2, unverifiableSessions: 3 },
        board: { lastRecordAt: at(48), axisVersion: 4 },
      });
      const file = asFile(result.body);
      expect(file.length).toBeLessThanOrEqual(ORIENTATION_BODY_BUDGET);
      expect(Buffer.byteLength(file, "utf8")).toBeLessThanOrEqual(ORIENTATION_BODY_BUDGET * 3);

      expectSectionsInOrder(result.body, lang);
      const t = viewStrings(lang);
      // The last section is there in full and in order: the heading, the
      // verdict, then the note that it covers only this host.
      expect(
        result.body.endsWith(
          [
            t.orientation.headingCurrency,
            "",
            ...t.orientation.verdictUnverifiable(3),
            "",
            t.orientation.federatedFreshnessNote,
          ].join("\n"),
        ),
      ).toBe(true);
      const lines = result.body.split("\n");
      expect(lines.filter((l) => l.startsWith(NEXT_STEP_LINE[lang]))).toHaveLength(1);
      // The lines a section always carries survived the cuts around them.
      expect(lines).toContain(t.orientation.trackCloseInstruction);
      expect(lines).toContain(`- ${t.orientation.plannedTasksLine(120)}`);
      expect(lines).toContain(t.orientation.inFlightTasksHeading(30, 120));
      expect(lines).toContain(t.orientation.openTracksHeading(30));
      expect(lines).toContain(t.orientation.pendingApprovalsHeading(30));
      expect(lines).toContain(t.orientation.suspectSessionsHeading(30));
      expect(result.body).toContain(t.orientation.bannerUnverifiable(3));

      // The count of uncaptured Codex sessions and of repos that may push
      // elsewhere, both on top, still fit.
      const withCount = await renderOrientation({
        paths,
        nowIso: NOW,
        language: lang,
        federatedRoots,
        staleness: { newSessions: 4, updatedSessions: 2, unverifiableSessions: 3 },
        board: { lastRecordAt: at(48), axisVersion: 4 },
        nearbyUncaptured: 9_999,
        unconfirmedPushes: 9_999,
      });
      expect(asFile(withCount.body).length).toBeLessThanOrEqual(ORIENTATION_BODY_BUDGET);
      expect(withCount.body).toContain(t.orientation.unconfirmedPushes(9_999));
      const whereLength = (body: string): number => {
        const start = body.indexOf(t.orientation.headingWhere);
        const end = body.indexOf("\n\n## ", start);
        expect(Math.min(start, end)).toBeGreaterThan(-1);
        return end + 1 - start;
      };
      expect(whereLength(withCount.body)).toBeLessThanOrEqual(ORIENTATION_SECTION_BUDGET.where);
      // The same store on another host, whose name its last session and latest
      // decision then carry: the most the lines always there come to.
      const elsewhere = await renderOrientation({
        paths: await setupSeparatePaths(),
        nowIso: NOW,
        language: lang,
        federatedRoots: [{ paths, host: filler("hostname", 100) }],
        board: { lastRecordAt: at(48), axisVersion: 4 },
        unconfirmedPushes: 9_999,
      });
      expect(elsewhere.body).toContain(t.orientation.unconfirmedPushes(9_999));
      expect(elsewhere.body.match(/@hostname/g)?.length).toBeGreaterThan(1);
      expect(whereLength(elsewhere.body)).toBeLessThanOrEqual(ORIENTATION_SECTION_BUDGET.where);
      expect(withCount.body).toContain(t.orientation.nearbyUncaptured(9_999));

      // Nothing planned is listed, and every list says how much it left out.
      for (let n = 30; n < 150; n++) expect(result.body).not.toContain(`task ${n} word`);
      expect(result.body).toContain("task 0 word");
      expect(result.inFlightTaskCount).toBe(150);
      expect(result.body).toContain("more (see decisions.md)");
      expect(result.body).toContain("`basou task list --status in_progress`");
      expect(result.body).toContain("`basou approval list`");
      expect(lines.some((l) => /^- \.\.\. (\+\d+ more session|ほか \d+ session)/.test(l))).toBe(
        true,
      );
    }, 20_000);
  }

  for (const lang of ["en", "ja"] as const) {
    it(`a store shaped like a busy workspace renders whole, with nothing left out (${lang})`, async () => {
      const paths = await setupSeparatePaths();
      const labels = [
        "Ad-hoc note: handed the work over to a new session; the next one starts from the roadmap...",
        "Ad-hoc note: the design study landed on main and reached the remote, with its review...",
        "Ad-hoc review: subagent (general-purpose) -> docs/design_study.md (one round)...",
        "Ad-hoc review: second reviewer (one round) -> docs/design_study.md (one round)...",
        "Ad-hoc note: open the pull request for the budget, then the follow-up built on it...",
      ];
      for (const [i, label] of labels.entries()) {
        const id = SES(b32(10 + i));
        const note =
          i % 2 === 0
            ? noteLine(id, nextEvt(), exact(`next ${i}`, i === 0 ? 900 : 600), at(i), "next_step")
            : "";
        await placeSession(
          paths,
          {
            id,
            status: "completed",
            source: "claude-code-import",
            startedAt: at(i + 0.5),
            endedAt: at(i),
            label,
          },
          note,
        );
      }
      // The latest substantive session, with the files it touched.
      const worked = SES(b32(30));
      await placeSession(
        paths,
        {
          id: worked,
          status: "completed",
          source: "claude-code-import",
          startedAt: at(150),
          endedAt: at(149),
          label: "claude-code 2026-11-26: 61 commands, 6 files (imported)",
          relatedFiles: Array.from(
            { length: 6 },
            (_, f) => `~/projects/acme-notes/board/records/${f}.json`,
          ),
        },
        decisionLine(worked, nextEvt(), DEC(b32(40)), filler("decided", 120), at(149.5), {
          source: LOCAL_CLI_EVENT_SOURCE,
        }),
      );
      const titles = [377, 60, 51, 82];
      let trackEvents = "";
      titles.forEach((units, k) => {
        trackEvents += decisionLine(
          SES(b32(31)),
          nextEvt(),
          DEC(b32(50 + k)),
          exact(`track ${k}`, units),
          at(1_000 + k),
          { kind: "track", rationale: filler(`because ${k}`, 400) },
        );
      });
      await placeSession(
        paths,
        { id: SES(b32(31)), status: "completed", startedAt: at(1_100), endedAt: at(999) },
        trackEvents,
      );
      for (let n = 0; n < 80; n++) {
        await placeTaskFile(paths, {
          id: TASK(b32(60 + n)),
          title: exact(`planned ${n}`, 290),
          status: "planned",
          sessionId: worked,
        });
      }
      const result = await renderOrientation({
        paths,
        nowIso: NOW,
        language: lang,
        staleness: { newSessions: 10, updatedSessions: 2 },
        board: { lastRecordAt: at(150), axisVersion: 1 },
      });
      const file = asFile(result.body);
      expect(file.length).toBeLessThanOrEqual(ORIENTATION_BODY_BUDGET);
      expectSectionsInOrder(result.body, lang);
      // Every list fitted whole: no line says it left anything out.
      expect(result.body).not.toMatch(/\.\.\. \+\d+ more|\.\.\. ほか \d+|\(\.\.\. \+\d+ more\)/);
      const t = viewStrings(lang);
      for (let k = 0; k < titles.length; k++) {
        expect(result.body).toContain(`[${DEC(b32(50 + k))}]`);
      }
      // The latest session is the one that touched files, all six of them listed.
      const last = result.body
        .split("\n")
        .filter((l) => l.startsWith(`- ${t.common.lastSessionLabel}`));
      expect(last).toHaveLength(1);
      expect(last[0]).toContain("claude-code 2026-11-26: 61 commands, 6 files (imported)");
      for (let f = 0; f < 6; f++) {
        expect(result.body).toContain(`~/projects/acme-notes/board/records/${f}.json`);
      }
      for (const units of [900, 600, ...titles, 290]) {
        expect(exact("x", units)).toHaveLength(units);
        expect(wellFormed(exact("x", units))).toBe(true);
      }
      // All five recent sessions are there.
      for (const label of labels) expect(result.body).toContain(label);
      // The whole 900-character next step reached the forward section.
      const forward = result.body.split("\n").find((l) => l.startsWith(NEXT_STEP_LINE[lang])) ?? "";
      const recorded = exact("next 0", 900);
      expect(recorded.length).toBeGreaterThan(NEXT_STEP_MAX - 150);
      expect(forward).toContain(`: ${recorded} [session `);
    });
  }

  // The section's always-carried lines, in every state of the verdict, with and
  // without other hosts, and the count of uncaptured Codex sessions on top.
  for (const lang of ["en", "ja"] as const) {
    it(`the currency section holds the uncaptured count within its share, in every state (${lang})`, async () => {
      const t = viewStrings(lang).orientation;
      const near = t.nearbyUncaptured(9_999);
      const laptop = await setupSeparatePaths();
      const sessionAt = { status: "completed", startedAt: at(24 * 999 + 23), endedAt: at(1) };
      await placeSession(laptop, { id: SES(b32(900)), ...sessionAt });
      const many = 9_999;
      const probes = {
        unprobed: null,
        current: { newSessions: 0, updatedSessions: 0 },
        stale: { newSessions: many, updatedSessions: many },
        updated: { newSessions: 0, updatedSessions: many },
        unverifiable: { newSessions: 0, updatedSessions: 0, unverifiableSessions: many },
      };
      const noteLeftOut: string[] = [];
      for (const store of ["empty", "sound", "suspect"] as const) {
        const paths = await setupSeparatePaths();
        if (store !== "empty") {
          await placeSession(paths, { id: SES(b32(901)), source: "import", ...sessionAt });
        }
        if (store === "suspect") {
          const id = SES(b32(902));
          await placeSession(
            paths,
            { id, status: "running", startedAt: at(900) },
            startedLine(id, "E01", at(900)) + endedLine(id, "E02", at(899)),
          );
        }
        for (const [state, staleness] of Object.entries(probes)) {
          for (const hosts of [false, true]) {
            const { body, suspectCount } = await renderOrientation({
              paths,
              nowIso: NOW,
              language: lang,
              staleness,
              nearbyUncaptured: many,
              federatedRoots: hosts ? [{ paths: laptop, host: "laptop" }] : [],
            });
            const name = `${store}/${state}/${hosts}`;
            expect(suspectCount, name).toBe(store === "suspect" ? 1 : 0);
            const section = body.slice(body.indexOf(t.headingCurrency));
            expect(section.length + 1, name).toBeLessThanOrEqual(
              ORIENTATION_SECTION_BUDGET.currency,
            );
            const lines = section.split("\n");
            // A paragraph of its own under the verdict, which is never cut.
            expect(lines[lines.indexOf(near) - 1], name).toBe("");
            expect(lines.indexOf(near), name).toBeGreaterThan(2);
            if (!hosts) expect(section, name).not.toContain(t.federatedFreshnessNote);
            else if (!section.endsWith(`\n\n${t.federatedFreshnessNote}`)) noteLeftOut.push(name);
            // Without the count, the note always has its room.
            if (hosts) {
              const without = await renderOrientation({
                paths,
                nowIso: NOW,
                language: lang,
                staleness,
                nearbyUncaptured: 0,
                federatedRoots: [{ paths: laptop, host: "laptop" }],
              });
              expect(without.body.endsWith(t.federatedFreshnessNote), name).toBe(true);
              // What the note is about is said at the top either way.
              expect(body, name).toContain("> hosts: local, laptop");
            }
          }
        }
      }
      expect(noteLeftOut).toEqual(
        lang === "ja"
          ? []
          : [
              "empty/current/true",
              "empty/unverifiable/true",
              "sound/current/true",
              "sound/unverifiable/true",
              "suspect/current/true",
              "suspect/unverifiable/true",
            ],
      );
    });
  }

  it("ends where you are now with the repos that may push elsewhere, only above zero", async () => {
    const paths = await setupSeparatePaths();
    const t = viewStrings("en").orientation;
    const render = async (unconfirmedPushes?: number | null) =>
      renderOrientation({
        paths,
        nowIso: NOW,
        language: "en",
        board: { lastRecordAt: null, axisVersion: 1 },
        ...(unconfirmedPushes !== undefined ? { unconfirmedPushes } : {}),
      });
    const none = (await render()).body;
    for (const zero of [null, 0]) expect((await render(zero)).body).toBe(none);
    const { body, lineSources } = await render(2);
    const lines = body.split("\n");
    const index = lines.indexOf(t.unconfirmedPushes(2));
    // Under the board's line, with the next section after one blank line.
    expect(lines[index - 1]).toMatch(/^- Progress board: /);
    expect(lines.slice(index + 1, index + 3)).toEqual(["", t.headingRecent(5)]);
    expect(lineSources[index]).toEqual([]);
    expect(lines.filter((_, i) => i !== index).join("\n")).toBe(none);
  });

  it("shows the uncaptured count only above zero, made from no recorded text", async () => {
    const paths = await setupSeparatePaths();
    const t = viewStrings("en").orientation;
    for (const nearbyUncaptured of [undefined, null, 0]) {
      const { body } = await renderOrientation({
        paths,
        nowIso: NOW,
        language: "en",
        ...(nearbyUncaptured !== undefined ? { nearbyUncaptured } : {}),
      });
      expect(body).not.toContain("near a basou workspace");
    }
    const { body, lineSources } = await renderOrientation({
      paths,
      nowIso: NOW,
      language: "en",
      nearbyUncaptured: 3,
    });
    const index = body.split("\n").indexOf(t.nearbyUncaptured(3));
    expect(index).toBeGreaterThan(0);
    expect(lineSources[index]).toEqual([]);
  });

  it("counts planned tasks and lists only the ones in progress", async () => {
    const paths = await setupSeparatePaths();
    const sid = SES(b32(1));
    await placeSession(paths, { id: sid, status: "completed", startedAt: at(2), endedAt: at(1) });
    for (let n = 0; n < 3; n++) {
      await placeTaskFile(paths, {
        id: TASK(b32(20 + n)),
        title: `planned work ${n}`,
        status: "planned",
        sessionId: sid,
      });
    }
    await placeTaskFile(paths, {
      id: TASK(b32(30)),
      title: "work in progress",
      status: "in_progress",
      sessionId: sid,
    });
    const result = await renderOrientation({ paths, nowIso: NOW, language: "en" });
    expect(result.inFlightTaskCount).toBe(4);
    expect(result.body).toContain("### In-flight tasks (in_progress 1, planned 3)");
    expect(result.body).toContain("- work in progress (in_progress) [");
    expect(result.body).not.toContain("planned work");
    expect(result.body).toContain(
      "- 3 planned tasks — list them with `basou task list --status planned`.",
    );
  });

  it("says no task is in progress when only planned ones are on record", async () => {
    const paths = await setupSeparatePaths();
    const sid = SES(b32(2));
    await placeTaskFile(paths, {
      id: TASK(b32(40)),
      title: "planned only",
      status: "planned",
      sessionId: sid,
    });
    for (const lang of ["en", "ja"] as const) {
      const { body } = await renderOrientation({ paths, nowIso: NOW, language: lang });
      const t = viewStrings(lang);
      expect(body).toContain(
        `${t.orientation.inFlightTasksHeading(0, 1)}\n- ${t.orientation.noTasksInProgress}\n`,
      );
      expect(body).not.toContain(t.orientation.noTasksInFlight);
      expect(body).toContain(`- ${t.orientation.plannedTasksLine(1)}`);
      // A planned task still gives a direction: no fallback to the decision hint.
      expect(body).not.toContain("no planned tasks or recorded next step");
    }
  });

  it("stops a list at its cap and names the command that lists the rest", async () => {
    const paths = await setupSeparatePaths();
    const sid = SES(b32(3));
    const total = ORIENTATION_LIST_MAX + 2;
    for (let n = 0; n < total; n++) {
      await placeTaskFile(paths, {
        id: TASK(b32(50 + n)),
        title: `doing ${n}`,
        status: "in_progress",
        sessionId: sid,
      });
    }
    const { body } = await renderOrientation({ paths, nowIso: NOW, language: "en" });
    const listed = body.split("\n").filter((l) => /^- doing \d+ \(in_progress\)/.test(l));
    expect(listed).toHaveLength(ORIENTATION_LIST_MAX);
    expect(body).toContain("- ... +2 more (`basou task list --status in_progress`)");
  });

  it("cuts every recorded text to its cap", async () => {
    const paths = await setupSeparatePaths();
    const sid = SES(b32(4));
    const long = (c: string): string => c.repeat(ORIENTATION_TEXT_MAX + 50);
    await placeSession(
      paths,
      {
        id: sid,
        status: "completed",
        startedAt: at(2),
        endedAt: at(1),
        label: long("L"),
        relatedFiles: ["src/a.ts"],
      },
      decisionLine(sid, nextEvt(), DEC(b32(60)), long("D"), at(1.5)) +
        decisionLine(sid, nextEvt(), DEC(b32(61)), long("T"), at(1.6), {
          kind: "track",
          rationale: "why",
        }),
    );
    await placeTaskFile(paths, {
      id: TASK(b32(62)),
      title: long("K"),
      status: "in_progress",
      sessionId: sid,
    });
    const host = await setupSeparatePaths();
    await placeSession(host, { id: SES(b32(64)), status: "completed", startedAt: at(30) });
    const { body } = await renderOrientation({
      paths,
      nowIso: NOW,
      language: "en",
      federatedRoots: [{ paths: host, host: "H".repeat(ORIENTATION_HOST_MAX + 20) }],
    });
    // An approval goes in a store of its own: beside a task in progress that
    // long, the section's share holds the task and counts the approval.
    const approvals = await setupSeparatePaths();
    await placePendingApproval(approvals, {
      id: APPR(b32(63)),
      sessionId: sid,
      kind: long("A"),
      reason: long("R"),
    });
    const approval = await renderOrientation({ paths: approvals, nowIso: NOW, language: "en" });
    for (const [c, text] of [
      ["L", body],
      ["D", body],
      ["T", body],
      ["K", body],
      ["A", approval.body],
      ["R", approval.body],
    ] as const) {
      expect(text).toContain(`${c.repeat(ORIENTATION_TEXT_MAX - 1)}…`);
      expect(text).not.toContain(c.repeat(ORIENTATION_TEXT_MAX));
    }
    expect(body).toContain(`> hosts: local, ${"H".repeat(ORIENTATION_HOST_MAX - 1)}…`);
    expect(body).not.toContain("H".repeat(ORIENTATION_HOST_MAX));
  });

  it("never ends a cut inside a surrogate pair", async () => {
    const paths = await setupSeparatePaths();
    const sid = SES(b32(5));
    // The cut keeps TEXT_MAX - 1 code units; the wide character straddles that point.
    const title = `${"a".repeat(ORIENTATION_TEXT_MAX - 2)}${WIDE}tail`;
    await placeSession(
      paths,
      { id: sid, status: "completed", startedAt: at(2), endedAt: at(1) },
      decisionLine(sid, nextEvt(), DEC(b32(70)), title, at(1.5)),
    );
    const { body } = await renderOrientation({ paths, nowIso: NOW, language: "en" });
    expect(body).toContain(`${"a".repeat(ORIENTATION_TEXT_MAX - 2)}…`);
    expect(body).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(body).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it("shows every entry when all of them fit, though the shorter list with its +N would not", async () => {
    const make = async (pathUnits: number) => {
      const paths = await setupSeparatePaths();
      await placeSession(paths, {
        id: SES(b32(80)),
        status: "completed",
        startedAt: at(2),
        endedAt: at(1),
        label: "S",
        relatedFiles: [`p/${"x".repeat(pathUnits)}`, "zz"],
      });
      return (await renderOrientation({ paths, nowIso: NOW, language: "en" })).body;
    };
    const share = (body: string): number =>
      body.indexOf("\n\n## Recent direction") - body.indexOf("## Where you are now") + 1;
    // Size the path so the whole line meets the share exactly; a prefix with
    // "(... +1 more)" in place of ", zz" is ten code units longer.
    const probe = await make(10);
    const units = 10 + ORIENTATION_SECTION_BUDGET.where - share(probe);
    const body = await make(units);
    expect(share(body)).toBe(ORIENTATION_SECTION_BUDGET.where);
    expect(body).toContain(`p/${"x".repeat(units)}, zz\n`);
    expect(body).not.toContain("(... +1 more)");
  });

  it("fits the newest recent session before keeping room to count the older ones", async () => {
    const make = async (pathUnits: number, withOlder: boolean) => {
      const paths = await setupSeparatePaths();
      await placeSession(paths, {
        id: SES(b32(81)),
        status: "completed",
        startedAt: at(2),
        endedAt: at(1),
        label: "new",
        relatedFiles: [`q/${"y".repeat(pathUnits)}`],
      });
      if (withOlder) {
        await placeSession(paths, {
          id: SES(b32(82)),
          status: "completed",
          startedAt: at(4),
          endedAt: at(3),
          label: "old",
        });
      }
      return (await renderOrientation({ paths, nowIso: NOW, language: "en" })).body;
    };
    const share = (body: string): number =>
      body.indexOf("\n\n## What is in flight") - body.indexOf("## Recent direction") + 1;
    // The newest alone comes five short of the share, so a line counting the
    // older session would not fit beside it.
    const units = 10 + ORIENTATION_SECTION_BUDGET.recent - 5 - share(await make(10, false));
    const body = await make(units, true);
    expect(body).toContain(`  - Changed: q/${"y".repeat(units)}\n`);
    expect(body).toContain(`\n- ${viewStrings("en").orientation.recentOverflow(1)}\n`);
  });

  it("caps the hosts line at the list cap and counts the rest", async () => {
    const paths = await setupSeparatePaths();
    const federatedRoots: { paths: BasouPaths; host: string }[] = [];
    for (let h = 0; h < ORIENTATION_LIST_MAX + 2; h++) {
      const hostPaths = await setupSeparatePaths();
      await placeSession(hostPaths, {
        id: SES(b32(90 + h)),
        status: "completed",
        startedAt: at(5),
      });
      federatedRoots.push({ paths: hostPaths, host: `h${String(h).padStart(2, "0")}` });
    }
    const { body } = await renderOrientation({
      paths,
      nowIso: NOW,
      language: "en",
      federatedRoots,
    });
    const shown = Array.from(
      { length: ORIENTATION_LIST_MAX },
      (_, h) => `h${String(h).padStart(2, "0")}`,
    );
    expect(body).toContain(`> hosts: local, ${shown.join(", ")} (+2 more)\n`);
  });

  it("counts every changed file a recent session left out, not only those past its first three", async () => {
    const paths = await setupSeparatePaths();
    await placeSession(paths, {
      id: SES(b32(83)),
      status: "completed",
      startedAt: at(2),
      endedAt: at(1),
      label: "files only",
      relatedFiles: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
    });
    const { body } = await renderOrientation({ paths, nowIso: NOW, language: "en" });
    expect(body).toContain("  - Changed: a.ts, b.ts, c.ts (... +2 more)\n");
  });

  // What a session is handed when lines naming another workspace are withheld:
  // each run of them becomes one line, and a notice goes under the generated
  // line. The header's share already holds the notice, and a replacement adds
  // at most a few code units over the line it stands for, so the position
  // stays under a bound of its own however its lines are chosen.
  for (const lang of ["en", "ja"] as const) {
    it(`a position with lines withheld stays within the delivered bound (${lang})`, async () => {
      const { paths, federatedRoots } = await placeWorstCase();
      const result = await renderOrientation({
        paths,
        nowIso: NOW,
        language: lang,
        federatedRoots,
        // A verdict that leaves room for both lines under it, in either language.
        staleness: { newSessions: 4, updatedSessions: 2 },
        nearbyUncaptured: 9_999,
        board: { lastRecordAt: at(48), axisVersion: 4 },
      });
      const { nearbyUncaptured, federatedFreshnessNote } = viewStrings(lang).orientation;
      expect(result.body).toContain(`\n\n${nearbyUncaptured(9_999)}\n\n${federatedFreshnessNote}`);
      expect(result.lineSources).toHaveLength(result.body.split("\n").length);
      // Any line but a blank one can be withheld: the scan of the line as
      // written reaches basou's own words too. Every other non-blank line
      // (the most replacements), and every one of them (the longest runs).
      const lines = result.body.split("\n");
      const nonBlank = lines.flatMap((line, index) => (line !== "" ? [index] : []));
      expect(lines.length).toBeLessThanOrEqual(126);
      const everyOther = lines.flatMap((_, index) =>
        index % 2 === 0 && lines[index] !== "" ? [index] : [],
      );
      for (const withheld of [everyOther, nonBlank]) {
        const handed = asFile(withholdOrientationLines(result.body, new Set(withheld), lang));
        expect(handed.length).toBeLessThanOrEqual(ORIENTATION_DELIVERED_MAX);
        expect(Buffer.byteLength(handed, "utf8")).toBeLessThanOrEqual(
          ORIENTATION_DELIVERED_MAX * 3,
        );
        expect(handed).toContain(viewStrings(lang).orientation.withheldNotice(withheld.length));
      }
    });
  }

  it("the header keeps room for the withheld notice when host labels fill it", async () => {
    const paths = await setupSeparatePaths();
    const federatedRoots: { paths: BasouPaths; host: string }[] = [];
    for (let h = 0; h < ORIENTATION_LIST_MAX; h++) {
      const hostPaths = await setupSeparatePaths();
      await placeSession(hostPaths, {
        id: SES(b32(95 + h)),
        status: "completed",
        startedAt: at(5),
      });
      federatedRoots.push({ paths: hostPaths, host: `${h}`.repeat(ORIENTATION_HOST_MAX) });
    }
    for (const lang of ["en", "ja"] as const) {
      const result = await renderOrientation({
        paths,
        nowIso: NOW,
        language: lang,
        federatedRoots,
        staleness: { newSessions: 0, updatedSessions: 0, unverifiableSessions: 3 },
      });
      // A line outside the header: what the header gains is the notice alone.
      const last = result.body.split("\n").length - 1;
      const withheld = withholdOrientationLines(result.body, new Set([last]), lang);
      const header = withheld.slice(0, withheld.indexOf("\n\n## ") + 1);
      expect(header).toContain(viewStrings(lang).orientation.withheldNotice(1));
      expect(header.length).toBeLessThanOrEqual(ORIENTATION_SECTION_BUDGET.header);
    }
  });

  it("the withheld notice and replacement fit the room the budget keeps for them", () => {
    for (const lang of ["en", "ja"] as const) {
      const t = viewStrings(lang);
      expect(t.orientation.withheldNotice(9_999).length).toBeLessThanOrEqual(200);
      expect(t.orientation.withheldLines(99).length).toBeLessThanOrEqual(22);
    }
  });

  it("keeps lines and their sources paired when a source root carries a line break", async () => {
    const paths = await setupSeparatePaths();
    await writeManifest(
      paths,
      createManifest({ workspaceName: "roots-ws", sourceRoots: [".", "../one\ntwo"] }),
    );
    await placeSession(paths, { id: SES(b32(86)), status: "completed", startedAt: at(2) });
    const result = await renderOrientation({ paths, nowIso: NOW, language: "en", verbose: true });
    const lines = result.body.split("\n");
    expect(result.lineSources).toHaveLength(lines.length);
    const roots = lines.findIndex((l) => l.startsWith("- source roots:"));
    // Shown escaped, on the one line.
    expect(lines[roots]).toContain("one");
    expect(lines[roots]).toContain("two");
    expect(result.lineSources[roots]).toEqual([".", "../one\ntwo"]);
  });

  it("pairs every line with the whole texts it was made from", async () => {
    const paths = await setupSeparatePaths();
    const sid = SES(b32(84));
    const title = `${"t".repeat(ORIENTATION_TEXT_MAX + 50)} tail`;
    await placeSession(
      paths,
      { id: sid, status: "completed", startedAt: at(2), endedAt: at(1), relatedFiles: ["a.ts"] },
      decisionLine(sid, nextEvt(), DEC(b32(85)), title, at(1.5)),
    );
    const result = await renderOrientation({ paths, nowIso: NOW, language: "en" });
    const lines = result.body.split("\n");
    expect(result.lineSources).toHaveLength(lines.length);
    expect(result.language).toBe("en");
    const decision = lines.findIndex((l) => l.startsWith("- Latest decision: "));
    expect(lines[decision]).not.toContain(" tail");
    expect(result.lineSources[decision]).toEqual([title]);
    expect(result.lineSources[lines.indexOf("## Where you are now")]).toEqual([]);
    expect(
      result.lineSources[lines.findIndex((l) => l.startsWith("- Recently changed files:"))],
    ).toEqual(["a.ts"]);
  });
});

describe("withholdOrientationLines", () => {
  const body = [
    "# Orientation",
    "",
    "> Generated at 2026-05-09T03:00:00.000Z · sessions 1 · newest just now · pending 0 · suspect 0",
    "",
    "## Where you are heading",
    "",
    "- a track [decision_x]",
    "  - Why: one",
    "- another track [decision_y]",
    "- kept",
  ].join("\n");

  it("hands the body back unchanged when nothing is withheld", () => {
    expect(withholdOrientationLines(body, new Set(), "en")).toBe(body);
  });

  it("folds a run into one line indented as its first, and counts every line up top", () => {
    const out = withholdOrientationLines(body, new Set([7, 8]), "en").split("\n");
    expect(out).toEqual([
      "# Orientation",
      "",
      "> Generated at 2026-05-09T03:00:00.000Z · sessions 1 · newest just now · pending 0 · suspect 0",
      viewStrings("en").orientation.withheldNotice(2),
      "",
      "## Where you are heading",
      "",
      "- a track [decision_x]",
      "  - (withheld: 2 lines)",
      "- kept",
    ]);
  });

  it("speaks the workspace's language", () => {
    const out = withholdOrientationLines(body, new Set([6]), "ja");
    expect(out).toContain("\n- （伏せた行 1）\n");
    expect(out).toContain(viewStrings("ja").orientation.withheldNotice(1));
  });

  it("still places the notice when the generated line itself is withheld", () => {
    const out = withholdOrientationLines(body, new Set([2]), "en").split("\n");
    expect(out.slice(0, 4)).toEqual([
      "# Orientation",
      "",
      "- (withheld: 1 line)",
      viewStrings("en").orientation.withheldNotice(1),
    ]);
  });

  it("refuses a body with no generated line to put the notice under", () => {
    expect(() => withholdOrientationLines("# Orientation\n- a", new Set([1]), "en")).toThrow();
  });
});
