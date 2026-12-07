import { mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  type Approval,
  type ApprovalLocation,
  ApprovalSchema,
  type ApprovalStatus,
  ApprovalStatusSchema,
  acquireLock,
  appendChainedEventLocked,
  assertBasouRootSafe,
  assertLockStoreSafe,
  assertSessionDirSafe,
  type BasouPaths,
  basouPaths,
  displayText,
  EVENT_SCHEMA_VERSION,
  type Event,
  enumerateApprovals,
  findErrorCode,
  inspectApprovalEntry,
  inspectSessionEntry,
  isLazyExpired,
  LOCAL_CLI_EVENT_SOURCE,
  linkYamlFile,
  loadApproval,
  normalizeApprovalTimestamps,
  prefixedUlid,
  readSessionYaml,
  readYamlFile,
  replayEvents,
  SessionFileNotAFileError,
  type UnfollowedApprovalEntry,
} from "@basou/core";
import type { Command } from "commander";
import { isVerbose, printReplayWarning, renderCliError } from "../lib/error-render.js";
import { resolveBasouRootForCommand } from "../lib/repo-root.js";
import { sliceWhole } from "../lib/whole-slice.js";

const APPR_PREFIX = "appr_";
const SHORT_ID_BASE_LEN = 6;
const SHORT_ID_MAX_LEN = 26; // ULID body length
const ACTION_KEY_DETAIL_MAX_LEN = 60;
const REASON_TEXT_MAX_LEN = 80;

const STATUS_VALUES = ApprovalStatusSchema.options;

export type ApprovalListOptions = {
  json?: boolean;
  status?: ApprovalStatus;
  verbose?: boolean;
};

export type ApprovalShowOptions = {
  json?: boolean;
  verbose?: boolean;
};

export type ApprovalApproveOptions = {
  note?: string;
  verbose?: boolean;
};

export type ApprovalRejectOptions = {
  reason: string;
  verbose?: boolean;
};

export type ApprovalContext = {
  /** Defaults to `process.cwd()`. Injectable for tests. */
  cwd?: string;
};

type ApprovalListRecord = {
  approval: Approval;
  location: ApprovalLocation;
  lazyExpired: boolean;
};

/**
 * Wire `basou approval list / show / approve / reject` onto `program`.
 *
 * The `approval` group is registered up front so future subcommands
 * (`cancel`, `recover`) added in later steps slot under the same group
 * without changing the externally visible CLI surface.
 */
export function registerApprovalCommand(program: Command): void {
  const approval = program
    .command("approval")
    .description("Manage Basou approval requests under .basou/approvals/");

  approval
    .command("list")
    .description("List approvals across pending and resolved (newest first)")
    .option("--json", "Output the list as a JSON array")
    .option(
      "--status <state>",
      `Filter by approval status (one of: ${STATUS_VALUES.join(", ")})`,
      parseApprovalStatus,
    )
    .option("-v, --verbose", "Show error causes")
    .action(async (options: ApprovalListOptions) => {
      await runApprovalList(options);
    });

  approval
    .command("show <id>")
    .description("Show an approval's metadata and related events")
    .option("--json", "Output the approval and events as JSON")
    .option("-v, --verbose", "Show error causes")
    .action(async (id: string, options: ApprovalShowOptions) => {
      await runApprovalShow(id, options);
    });

  approval
    .command("approve <id>")
    .description("Approve a pending approval")
    .option("--note <text>", "Optional note to attach to the approval_approved event")
    .option("-v, --verbose", "Show error causes")
    .action(async (id: string, options: ApprovalApproveOptions) => {
      await runApprovalApprove(id, options);
    });

  approval
    .command("reject <id>")
    .description("Reject a pending approval")
    .requiredOption("--reason <text>", "Reason for rejection (required)")
    .option("-v, --verbose", "Show error causes")
    .action(async (id: string, options: ApprovalRejectOptions) => {
      await runApprovalReject(id, options);
    });
}

// === list ===

/**
 * Programmatic entry for `basou approval list` that owns process exit
 * state. Tests targeting only the success path or the thrown error should
 * prefer {@link doRunApprovalList}.
 */
export async function runApprovalList(
  options: ApprovalListOptions,
  ctx: ApprovalContext = {},
): Promise<void> {
  try {
    await doRunApprovalList(options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

/**
 * Pure runner for `approval list`. Throws on any failure with a pathless
 * message; native errors are attached as `cause` for verbose surfacing.
 */
export async function doRunApprovalList(
  options: ApprovalListOptions,
  ctx: ApprovalContext,
): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const repositoryRoot = await resolveBasouRootForCommand(cwd, "approval list");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);

  const ids = await enumerateApprovals(paths);
  // An approval file that is a symlink or not a file is not followed; it is
  // named here rather than left to vanish from the listing. The full id, as
  // for a session entry that is not a directory: the short form can be
  // shared with the approval that IS listed, or with another such entry.
  for (const entry of ids.unfollowed) {
    console.error(
      `Skipped ${entry.id} in ${entry.location}: not a file (a symlink or a directory is not followed)`,
    );
  }
  // A single `now` shared across every record so that two reads on the
  // same boundary instant cannot disagree (e.g. one record flagged expired
  // and another not when both straddle the same `expires_at`).
  const now = new Date();
  const records: ApprovalListRecord[] = [];

  // Resolve dedupe set: id appearing in both directories → prefer resolved
  // and surface a stderr warning about the stale pending entry.
  const resolvedSet = new Set(ids.resolved);
  for (const id of ids.pending) {
    if (resolvedSet.has(id)) {
      console.error(`Warning: stale pending entry for ${shortId(id)}; resolved version preferred`);
      continue;
    }
    const rec = await readApprovalListRecord(paths, id, "pending", now);
    if (rec !== null) records.push(rec);
  }
  for (const id of ids.resolved) {
    const rec = await readApprovalListRecord(paths, id, "resolved", now);
    if (rec !== null) records.push(rec);
  }

  records.sort((a, b) => Date.parse(b.approval.created_at) - Date.parse(a.approval.created_at));

  const filtered =
    options.status !== undefined
      ? records.filter((r) => r.approval.status === options.status)
      : records;

  if (filtered.length === 0) {
    printNoApprovals(options);
    return;
  }

  if (options.json === true) {
    console.log(
      JSON.stringify(
        filtered.map((r) => ({ ...r.approval, lazy_expired: r.lazyExpired })),
        null,
        2,
      ),
    );
  } else {
    printApprovalListText(filtered);
  }
}

async function readApprovalListRecord(
  paths: BasouPaths,
  id: string,
  location: ApprovalLocation,
  now: Date,
): Promise<ApprovalListRecord | null> {
  const filePath = join(paths.approvals[location], `${id}.yaml`);
  let raw: unknown;
  try {
    raw = await readYamlFile(filePath);
  } catch (error: unknown) {
    console.error(`Skipped ${shortId(id)}: ${describeReadError(error)}`);
    return null;
  }
  const parse = ApprovalSchema.safeParse(normalizeApprovalTimestamps(raw));
  if (!parse.success) {
    console.error(`Skipped ${shortId(id)}: invalid approval schema`);
    return null;
  }
  if (parse.data.id !== id) {
    // Surface a stderr warning rather than dropping silently so an operator
    // can spot the corrupted entry from `basou approval list`.
    console.error(`Skipped ${shortId(id)}: filename and YAML body id disagree`);
    return null;
  }
  const approval = parse.data;
  return { approval, location, lazyExpired: isLazyExpired(approval, now) };
}

// === show ===

export async function runApprovalShow(
  idInput: string,
  options: ApprovalShowOptions,
  ctx: ApprovalContext = {},
): Promise<void> {
  try {
    await doRunApprovalShow(idInput, options, ctx);
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function doRunApprovalShow(
  idInput: string,
  options: ApprovalShowOptions,
  ctx: ApprovalContext,
): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const repositoryRoot = await resolveBasouRootForCommand(cwd, "approval show");
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);

  const { id, unfollowed } = await resolveApprovalId(paths, idInput);
  for (const entry of unfollowed) console.error(`Warning: ${describeUnfollowed(entry)}`);
  const loaded = await loadApproval(paths, id);
  if (loaded === null) {
    throw new Error(`Approval not found: ${idInput}`);
  }

  // The recorded session's events are read only when its entry is a
  // directory in the store. A symlink or a file there is not followed: the
  // approval itself (which lives in the store) is still shown, without its
  // events, as for a session that is missing, and a warning names the entry.
  // events.jsonl I/O failure throws "Failed to read events.jsonl" and is
  // converted to exit 1 by the wrapping try/catch — partial / malformed /
  // schema warnings stream through onWarning.
  const sessionId = loaded.approval.session_id;
  const entry = await inspectSessionEntry(paths, sessionId);
  const relatedEvents: Event[] = [];
  if (entry === "symlink" || entry === "not_a_directory") {
    console.error(
      `Warning: session ${sessionId} is not a directory (a symlink or a file is not followed); its events are not shown`,
    );
  } else {
    for await (const ev of replayEvents(paths, sessionId, {
      onWarning: (w) => printReplayWarning(w, sessionId),
    })) {
      if (isApprovalEvent(ev) && ev.approval_id === id) {
        relatedEvents.push(ev);
      }
    }
  }

  const now = new Date();
  const lazyExpired = isLazyExpired(loaded.approval, now);

  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          approval: { ...loaded.approval, lazy_expired: lazyExpired },
          events: relatedEvents,
        },
        null,
        2,
      ),
    );
    return;
  }

  printApprovalShowText(loaded.approval, loaded.location, relatedEvents, lazyExpired);
}

// === approve / reject ===

export async function runApprovalApprove(
  idInput: string,
  options: ApprovalApproveOptions,
  ctx: ApprovalContext = {},
): Promise<void> {
  try {
    await doRunApprovalResolve(idInput, options, ctx, "approve");
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

export async function runApprovalReject(
  idInput: string,
  options: ApprovalRejectOptions,
  ctx: ApprovalContext = {},
): Promise<void> {
  try {
    await doRunApprovalResolve(idInput, options, ctx, "reject");
  } catch (error: unknown) {
    renderCliError(error, { verbose: isVerbose(options) });
    process.exitCode = 1;
  }
}

async function doRunApprovalResolve(
  idInput: string,
  options: ApprovalApproveOptions | ApprovalRejectOptions,
  ctx: ApprovalContext,
  decision: "approve" | "reject",
): Promise<void> {
  if (decision === "reject") {
    const reason = (options as ApprovalRejectOptions).reason;
    if (reason.length === 0) {
      throw new Error("--reason must not be empty");
    }
  }

  const cwd = ctx.cwd ?? process.cwd();
  const repositoryRoot = await resolveBasouRootForCommand(cwd, `approval ${decision}`);
  const paths = basouPaths(repositoryRoot);
  await assertWorkspaceInitialized(paths.root);

  // Step D-2: resolve id (search both directories).
  const { id, location } = await resolveApprovalId(paths, idInput);

  // Step D-3: a resolved-side hit means there is nothing left to decide.
  if (location === "resolved") {
    throw new Error(`Approval already resolved: ${idInput}`);
  }
  // The resolved-side YAML is created at Step D-10, after the resolution
  // event. An entry already standing at its name (a symlink or a directory,
  // which the listing does not follow) would make that create fail with the
  // event recorded and the approval left pending, so refuse here instead,
  // before anything is written.
  const resolvedEntry = await inspectApprovalEntry(paths, "resolved", id);
  if (resolvedEntry === "file") {
    throw new Error(`Approval already resolved: ${idInput}`);
  }
  if (resolvedEntry !== "missing") {
    throw new Error(
      `Approval ${id} cannot be resolved: its entry in resolved is not a file (a symlink or a directory is not followed)`,
    );
  }

  // Step D-4: read + parse the pending YAML.
  const pendingPath = join(paths.approvals.pending, `${id}.yaml`);
  let pendingRaw: unknown;
  try {
    pendingRaw = await readYamlFile(pendingPath);
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "YAML file not found") {
      throw new Error(`Approval not found: ${idInput}`);
    }
    throw new Error("Failed to read approval", { cause: error });
  }
  // Wrap zod's parse so a malformed pending YAML surfaces through the
  // pathless `Failed to read approval` contract instead of leaking a raw
  // ZodError through the rendered output.
  const approvalParse = ApprovalSchema.safeParse(normalizeApprovalTimestamps(pendingRaw));
  if (!approvalParse.success) {
    throw new Error("Failed to read approval", { cause: approvalParse.error });
  }
  const approval = approvalParse.data;
  // Defensive id check (matches loadApproval): filename id and body id
  // must agree, otherwise we'd resolve one approval while emitting events
  // for another.
  if (approval.id !== id) {
    throw new Error("Failed to read approval", {
      cause: new Error(`Approval id mismatch: filename id ${id} vs YAML body id ${approval.id}`),
    });
  }
  // A pending-side YAML whose status is no longer `pending` means the
  // file was corrupted (or hand-edited mid-resolution). Refuse to fire a
  // second resolution event for it.
  if (approval.status !== "pending") {
    throw new Error(`Approval status mismatch: pending YAML has status=${approval.status}`);
  }

  // Step D-6/D-7 timestamps + event id, computed up front so they are shared
  // with the resolved-side YAML (Step D-9, built after the lock is released).
  const now = new Date();
  const occurredAt = now.toISOString();
  const eventId = prefixedUlid("evt");

  // The resolved-side YAML is written after the resolution event, so its
  // directory is made now: were it missing then, the trail would record a
  // resolution that left the approval pending. The store was checked when the
  // id was resolved, so this cannot follow a symlink basou refuses. The lock
  // store is checked first, so a refused one stops the command before this.
  await assertLockStoreSafe(paths);
  try {
    await mkdir(paths.approvals.resolved, { recursive: true });
  } catch (error: unknown) {
    throw new Error("Failed to create .basou/approvals/resolved", { cause: error });
  }

  // Hold the session lock across the replay fence and the resolution append so
  // two concurrent resolvers cannot both pass the fence before either appends
  // (closing a pre-existing double-resolution race) and so the resolution line
  // chains onto the session's on-disk tail. The caller owns the critical
  // section, so the lock-assumed append primitive is used here.
  const sessionLock = await acquireLock(paths, "session", approval.session_id);
  try {
    // Nothing is read from or appended to the recorded session unless its
    // entry is a directory in the store: a symlink or a file there is not
    // followed, and the approval stays pending.
    await assertSessionDirSafe(paths, approval.session_id);

    // Step D-5: events.jsonl fence — if a resolution event already exists
    // for this approval, refuse to fire a second one. This guards the
    // crash-mid-orchestration window where step 8 succeeded but step 10
    // failed (events.jsonl is the source-of-truth, not the YAML mirror).
    for await (const ev of replayEvents(paths, approval.session_id, {
      onWarning: (w) => printReplayWarning(w, approval.session_id),
    })) {
      if (
        isApprovalEvent(ev) &&
        ev.approval_id === approval.id &&
        (ev.type === "approval_approved" ||
          ev.type === "approval_rejected" ||
          ev.type === "approval_expired")
      ) {
        throw new Error(`Approval already resolved (per events.jsonl): ${idInput}`);
      }
    }

    // Step D-6: lazy expire state-fence. No event is fired here; the
    // approval_expired event is reserved for a later step that owns
    // expiry-side orchestration.
    if (isLazyExpired(approval, now)) {
      throw new Error(`Approval already expired: ${idInput}`);
    }

    // Step D-6b: attachable-status fence. An approval is resolved while its
    // session is still live (initialized / running / waiting_approval). Refuse
    // any other status — matching every other attach path — so a resolution
    // line is never chained onto a finalized (anchored) or imported log, which
    // `verify` would otherwise read as tampered (the at-rest anchor would no
    // longer match the extended log). Only a positively read non-attachable
    // status blocks; a missing or unreadable session.yaml falls through to the
    // pre-existing behavior. A session.yaml that is not a regular file is not
    // followed, and the approval stays pending.
    let sessionStatus: string | null = null;
    try {
      sessionStatus = (await readSessionYaml(paths, approval.session_id)).session.status;
    } catch (error: unknown) {
      if (error instanceof SessionFileNotAFileError) throw error;
      sessionStatus = null;
    }
    const attachable =
      sessionStatus === "initialized" ||
      sessionStatus === "running" ||
      sessionStatus === "waiting_approval";
    if (sessionStatus !== null && !attachable) {
      throw new Error(
        `Cannot resolve an approval for a session that is not active (status=${sessionStatus}): ${idInput}`,
      );
    }

    // Step D-8: append the resolution event to events.jsonl, chained onto the
    // on-disk tail. After this point the trail is committed; subsequent
    // failures must not roll back the event (the source-of-truth invariant).
    if (decision === "approve") {
      const note = (options as ApprovalApproveOptions).note ?? null;
      await appendChainedEventLocked(paths, approval.session_id, {
        schema_version: EVENT_SCHEMA_VERSION,
        id: eventId,
        session_id: approval.session_id,
        occurred_at: occurredAt,
        source: LOCAL_CLI_EVENT_SOURCE,
        type: "approval_approved",
        approval_id: approval.id,
        resolver: "local-cli",
        note,
      });
    } else {
      const reason = (options as ApprovalRejectOptions).reason;
      await appendChainedEventLocked(paths, approval.session_id, {
        schema_version: EVENT_SCHEMA_VERSION,
        id: eventId,
        session_id: approval.session_id,
        occurred_at: occurredAt,
        source: LOCAL_CLI_EVENT_SOURCE,
        type: "approval_rejected",
        approval_id: approval.id,
        resolver: "local-cli",
        reason,
      });
    }
  } finally {
    await sessionLock.release();
  }

  // Step D-9: build the resolved-side YAML body in memory.
  const resolvedApproval: Approval =
    decision === "approve"
      ? {
          ...approval,
          status: "approved",
          resolver: "local-cli",
          resolved_at: occurredAt,
          note: (options as ApprovalApproveOptions).note ?? null,
        }
      : {
          ...approval,
          status: "rejected",
          resolver: "local-cli",
          resolved_at: occurredAt,
          rejection_reason: (options as ApprovalRejectOptions).reason,
        };

  // Step D-10: create-only write. linkYamlFile fails fast with EEXIST if a
  // concurrent resolver already populated the resolved-side YAML — the
  // events.jsonl fence above should have caught it first, so reaching
  // EEXIST here implies a near-simultaneous race we surface explicitly.
  const resolvedPath = join(paths.approvals.resolved, `${id}.yaml`);
  try {
    await linkYamlFile(resolvedPath, resolvedApproval);
  } catch (error: unknown) {
    const cause = error instanceof Error ? error.cause : undefined;
    if (cause instanceof Error && (cause as Error & { code?: unknown }).code === "EEXIST") {
      throw new Error("Approval already resolved at the same time", { cause });
    }
    throw error;
  }

  // Step D-11: best-effort unlink of the pending YAML. The trail and the
  // resolved-side YAML are already consistent at this point; a leftover
  // pending entry is reconciled by the next `approval list`'s dedupe.
  try {
    await unlink(pendingPath);
  } catch {
    console.error(
      `Warning: failed to unlink pending entry for ${shortId(id)}; events.jsonl is consistent`,
    );
  }

  // Step D-12: success message.
  const verb = decision === "approve" ? "Approved" : "Rejected";
  console.log(`${verb} approval ${shortId(id)}`);
}

// === helpers ===

async function resolveApprovalId(
  paths: BasouPaths,
  input: string,
): Promise<{ id: string; location: ApprovalLocation; unfollowed: UnfollowedApprovalEntry[] }> {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new Error("Approval id is empty");
  }
  const normalized = trimmed.startsWith(APPR_PREFIX) ? trimmed : `${APPR_PREFIX}${trimmed}`;
  // Reject prefix-only input so a bare prefix cannot match an arbitrary
  // approval via `startsWith`.
  if (normalized.length <= APPR_PREFIX.length) {
    throw new Error(`Approval not found: ${input}`);
  }

  const enumeration = await enumerateApprovals(paths);

  // Aggregate by full id so a duplicate (same id in both pending and
  // resolved) collapses to one entry with location=resolved (preferred).
  const byId = new Map<string, ApprovalLocation>();
  for (const id of enumeration.pending) {
    if (id.startsWith(normalized)) byId.set(id, "pending");
  }
  for (const id of enumeration.resolved) {
    if (!id.startsWith(normalized)) continue;
    if (byId.get(id) === "pending") {
      // Same full id present on both sides: resolved wins, surface a warning.
      console.error(`Warning: stale pending entry for ${shortId(id)}; resolved version preferred`);
    }
    byId.set(id, "resolved");
  }

  // An entry that is not followed still takes part in matching, so a prefix
  // it shares with an approval is ambiguous rather than silently resolved to
  // the other one, and an id naming only such an entry is reported as such.
  const matched = new Set(byId.keys());
  for (const entry of enumeration.unfollowed) {
    if (entry.id.startsWith(normalized)) matched.add(entry.id);
  }

  if (matched.size === 0) {
    throw new Error(`Approval not found: ${input}`);
  }
  if (matched.size > 1) {
    throw new Error(
      `Ambiguous approval id '${input}': matched ${matched.size} approvals. Disambiguate with a longer prefix.`,
    );
  }
  const id = matched.values().next().value;
  if (id === undefined) {
    throw new Error(`Approval not found: ${input}`);
  }
  const location = byId.get(id);
  if (location === undefined) {
    throw new Error(`Approval ${id} is not a file; a symlink or a directory there is not followed`);
  }
  const unfollowed = enumeration.unfollowed.filter((entry) => entry.id === id);
  return { id, location, unfollowed };
}

function describeUnfollowed(entry: UnfollowedApprovalEntry): string {
  return `${entry.id} in ${entry.location} is not a file (a symlink or a directory is not followed)`;
}

function isApprovalEvent(ev: Event): ev is Event & { approval_id: string } {
  return (
    ev.type === "approval_requested" ||
    ev.type === "approval_approved" ||
    ev.type === "approval_rejected" ||
    ev.type === "approval_expired"
  );
}

function printApprovalListText(records: ApprovalListRecord[]): void {
  // Grow the SHORT_ID column on collision. The dedupe in doRunApprovalList
  // already collapsed duplicates by full id, so feeding only the unique
  // ids here is correct.
  const allIds = records.map((r) => r.approval.id);
  const shortLen = computeUniquePrefixLen(allIds);
  const rows = records.map((r) => {
    const sid = sliceShort(r.approval.id, shortLen);
    const status = r.lazyExpired ? `${r.approval.status} (expired)` : r.approval.status;
    const risk = r.approval.risk_level;
    // The action kind and the reason are recorded text, shown by the display
    // rule so that an ESC in one cannot act on the terminal.
    const action = displayText(r.approval.action.kind);
    const createdAt = r.approval.created_at;
    const reason = displayText(truncate(r.approval.reason, REASON_TEXT_MAX_LEN));
    return { sid, status, risk, action, createdAt, reason };
  });

  const widths = {
    sid: maxLen(
      rows.map((r) => r.sid),
      "SHORT_ID".length,
    ),
    status: maxLen(
      rows.map((r) => r.status),
      "STATUS".length,
    ),
    risk: maxLen(
      rows.map((r) => r.risk),
      "RISK".length,
    ),
    action: maxLen(
      rows.map((r) => r.action),
      "ACTION".length,
    ),
    createdAt: maxLen(
      rows.map((r) => r.createdAt),
      "CREATED_AT".length,
    ),
  };

  console.log(
    `${pad("SHORT_ID", widths.sid)}  ${pad("STATUS", widths.status)}  ${pad("RISK", widths.risk)}  ${pad("ACTION", widths.action)}  ${pad("CREATED_AT", widths.createdAt)}  REASON`,
  );
  for (const row of rows) {
    console.log(
      `${pad(row.sid, widths.sid)}  ${pad(row.status, widths.status)}  ${pad(row.risk, widths.risk)}  ${pad(row.action, widths.action)}  ${pad(row.createdAt, widths.createdAt)}  ${row.reason}`,
    );
  }
}

function printApprovalShowText(
  approval: Approval,
  _location: ApprovalLocation,
  events: readonly Event[],
  lazyExpired: boolean,
): void {
  console.log(`Approval: ${approval.id}  (status: ${approval.status})`);
  console.log(`Session:        ${approval.session_id}`);
  console.log(`Created at:     ${approval.created_at}`);
  console.log(`Risk level:     ${approval.risk_level}`);
  console.log(`Action:         ${displayText(formatActionLine(approval.action))}`);
  console.log(`Reason:         ${displayText(approval.reason)}`);
  const expiresLabel = formatExpiresLabel(approval.expires_at, lazyExpired);
  console.log(`Expires at:     ${expiresLabel}`);
  console.log(`Resolver:       ${displayText(approval.resolver ?? "(none)")}`);
  console.log(`Resolved at:    ${approval.resolved_at ?? "(none)"}`);
  console.log(`Note:           ${displayText(approval.note ?? "(none)")}`);
  console.log(`Rejection reason: ${displayText(approval.rejection_reason ?? "(none)")}`);

  console.log("");
  console.log(`Related events: ${events.length} total`);
  for (const ev of events) {
    console.log(`  ${formatApprovalEventLine(ev)}`);
  }
}

function formatActionLine(action: { kind: string } & Record<string, unknown>): string {
  const extras: string[] = [];
  for (const [key, value] of Object.entries(action)) {
    if (key === "kind") continue;
    if (typeof value !== "string") continue;
    extras.push(`${key}="${truncate(value, ACTION_KEY_DETAIL_MAX_LEN)}"`);
    if (extras.length >= 2) break;
  }
  return extras.length === 0 ? action.kind : `${action.kind} (${extras.join(", ")})`;
}

function formatExpiresLabel(expiresAt: string | null, lazyExpired: boolean): string {
  if (expiresAt === null) return "(none)";
  return lazyExpired ? `${expiresAt} (expired)` : expiresAt;
}

function formatApprovalEventLine(ev: Event): string {
  const summary = approvalEventSummary(ev);
  return displayText(`${ev.occurred_at} [${ev.source}]  ${ev.type}  ${summary}`);
}

function approvalEventSummary(ev: Event): string {
  switch (ev.type) {
    case "approval_requested":
      return `${ev.action.kind} risk=${ev.risk_level}`;
    case "approval_approved":
      return ev.resolver !== undefined ? `by ${ev.resolver}` : "(approved)";
    case "approval_rejected":
      return ev.resolver !== undefined ? `by ${ev.resolver}: ${ev.reason}` : ev.reason;
    case "approval_expired":
      return `approval=${ev.approval_id}`;
    default:
      // Other event types are filtered out before reaching this helper.
      return "";
  }
}

function shortId(id: string): string {
  return sliceShort(id, SHORT_ID_BASE_LEN);
}

// Known Basou prefixed-id leading tokens. Strip whichever applies so that
// a session id passed through the warning handler renders as the bare
// ULID prefix (matching what session.ts already emits) instead of leaving
// the `ses_` head in the truncated short id.
const KNOWN_ID_PREFIXES = ["appr_", "ses_", "evt_", "ws_", "task_", "decision_"] as const;

function sliceShort(id: string, len: number): string {
  for (const prefix of KNOWN_ID_PREFIXES) {
    if (id.startsWith(prefix)) {
      return id.slice(prefix.length, prefix.length + len);
    }
  }
  return id.slice(0, len);
}

function computeUniquePrefixLen(ids: readonly string[]): number {
  if (ids.length <= 1) return SHORT_ID_BASE_LEN;
  for (let len = SHORT_ID_BASE_LEN; len <= SHORT_ID_MAX_LEN; len += 2) {
    const seen = new Set<string>();
    let collided = false;
    for (const id of ids) {
      const key = sliceShort(id, len);
      if (seen.has(key)) {
        collided = true;
        break;
      }
      seen.add(key);
    }
    if (!collided) return len;
  }
  return SHORT_ID_MAX_LEN;
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function maxLen(values: readonly string[], floor: number): number {
  let max = floor;
  for (const v of values) if (v.length > max) max = v.length;
  return max;
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${sliceWhole(value, maxLength - 3)}...`;
}

async function assertWorkspaceInitialized(basouRoot: string): Promise<void> {
  try {
    await assertBasouRootSafe(basouRoot);
  } catch (error: unknown) {
    if (findErrorCode(error, "ENOENT")) {
      throw new Error("Workspace not initialized. Run 'basou init' first.");
    }
    throw error;
  }
}

function describeReadError(error: unknown): string {
  if (error instanceof Error) {
    if (error.message === "YAML file not found") return "approval YAML not found";
    if (error.message === "Failed to parse YAML content") return "invalid YAML";
    return error.message;
  }
  return String(error);
}

function parseApprovalStatus(raw: string): ApprovalStatus {
  const result = ApprovalStatusSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Invalid approval status: ${raw}. Valid values: ${STATUS_VALUES.join(", ")}`);
  }
  return result.data;
}

function printNoApprovals(options: ApprovalListOptions): void {
  if (options.json === true) {
    console.log("[]");
  } else {
    console.log("No approvals found.");
  }
}
