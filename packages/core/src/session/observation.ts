import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { FileChange } from "../git/diff.js";
import { atomicReplace } from "../storage/atomic.js";
import { assertStoreDirectorySafe } from "../storage/store-dir.js";

/**
 * On-disk shape of a session observation. Deliberately NOT one of the durable
 * schemas under `schemas/`: an observation is working state that exists only
 * between a session's start and the import that consumes it, never a
 * provenance record. The record is the `file_changed` event the import writes;
 * this file is the scratch the hooks accumulate it in, and a reader that
 * cannot parse it must be able to drop it and lose nothing but one session's
 * file list. That is why the version below is checked but unversioned in the
 * repository's schema-artifact machinery, and why every read path returns
 * `null` instead of throwing.
 *
 * Nothing deletes these files. An age-based sweep was written and removed
 * before shipping: an observation that has not been imported yet is the ONLY
 * record of what its session changed — the vendor log cannot reproduce it —
 * so deleting one on a timer discards evidence to save a kilobyte. What a
 * retention rule should key on (imported? superseded? the session ended?) is a
 * decision, and an unbounded directory of small files is the honest state to
 * leave it in until that decision is made.
 */
export const SESSION_OBSERVATION_SCHEMA_VERSION = "0.1.0" as const;

const ObservedFileSchema = z.object({
  /** Absolute path, matching the paths the transcript importer records. */
  path: z.string().min(1),
  change_type: z.enum(["added", "modified", "deleted", "renamed"]),
  old_path: z.string().min(1).optional(),
});

const ObservedRepoSchema = z.object({
  /** Absolute path of the git repository root this entry speaks for. */
  path: z.string().min(1),
  /**
   * `HEAD` as it stood when the session started. `null` when the repository
   * had no commits yet (a fresh `git init`), in which case only working-tree
   * changes are observable.
   */
  base_head: z.string().nullable(),
  /**
   * Paths already dirty at session start. They are SUBTRACTED from the
   * working-tree observation: a file the operator left modified before the
   * session opened was not changed BY this session, and attributing it would
   * make the first session after any interrupted work claim the interruption.
   */
  base_dirty: z.array(z.string()).default([]),
  /** Latest full recomputation for this repository (see `observeSession`). */
  files: z.array(ObservedFileSchema).default([]),
});

const SessionObservationSchema = z.object({
  schema_version: z.string().min(1),
  external_id: z.string().min(1),
  started_at: z.string().min(1),
  updated_at: z.string().min(1),
  repos: z.array(ObservedRepoSchema).default([]),
  /**
   * When each path was first observed changed. A path that leaves `files` (a
   * branch switched away from) keeps its entry, so work that comes back is not
   * new. Absent before the first pass over the changes, and in a file an
   * earlier basou wrote. One that is not of this shape reads as absent: the
   * files are what an import needs, and do not depend on it.
   */
  first_seen: z.record(z.string(), z.string()).optional().catch(undefined),
});

/** A file this session changed, as observed through git. */
export type ObservedFile = z.infer<typeof ObservedFileSchema>;
/** Per-repository half of a {@link SessionObservation}. */
export type ObservedRepo = z.infer<typeof ObservedRepoSchema>;
/** What the hooks accumulated for one vendor session, keyed by its external id. */
export type SessionObservation = z.infer<typeof SessionObservationSchema>;

/**
 * Only these characters may appear in an external id used as a filename. The
 * id comes from a vendor payload (Claude Code's `session_id`), so it is
 * untrusted input on a path: anything outside this set — a separator, a dot
 * segment, a NUL — is refused rather than escaped, because no legitimate
 * vendor id needs it.
 */
const SAFE_EXTERNAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Path of the observation file for `externalId`, or `null` when the id could
 * address something other than a file in `observationsDir`.
 */
export function sessionObservationPath(observationsDir: string, externalId: string): string | null {
  if (!SAFE_EXTERNAL_ID.test(externalId)) return null;
  if (externalId === "." || externalId === "..") return null;
  return join(observationsDir, `${externalId}.json`);
}

/**
 * Refuse an observations directory that is not where basou keeps it:
 * `observationsDir` is `.basou/tmp/observations`, and neither it nor
 * `.basou/tmp` may be a symlink or a file. basou never creates one, and
 * following it would read observations from, or write them (absolute paths
 * included) to, a place outside the store. An absent directory passes.
 *
 * Throws the `assertStoreDirectorySafe` errors, naming `.basou/tmp` or
 * `.basou/tmp/observations`. Exported so that a command can say why no
 * observation was read: the readers below fall back to `null` without one.
 */
export async function assertObservationsDirSafe(observationsDir: string): Promise<void> {
  await assertStoreDirectorySafe(dirname(observationsDir), ".basou/tmp");
  await assertStoreDirectorySafe(observationsDir, ".basou/tmp/observations");
}

/**
 * Read one observation. Returns `null` for every failure mode — absent,
 * unreadable, malformed, or written by a future version — because a caller
 * that cannot read the scratch must fall back to "no observation", never to an
 * error that would break a hook or an import. That includes an observations
 * directory that is a symlink or a file (see {@link assertObservationsDirSafe})
 * and an observation file that is not a regular file: neither is followed.
 */
export async function readSessionObservation(
  observationsDir: string,
  externalId: string,
): Promise<SessionObservation | null> {
  const file = sessionObservationPath(observationsDir, externalId);
  if (file === null) return null;
  let raw: string;
  try {
    await assertObservationsDirSafe(observationsDir);
    if (!(await lstat(file)).isFile()) return null;
    raw = await readFile(file, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = SessionObservationSchema.safeParse(parsed);
  if (!result.success) return null;
  if (result.data.schema_version !== SESSION_OBSERVATION_SCHEMA_VERSION) return null;
  return result.data;
}

/**
 * Write one observation atomically. The caller owns the decision to write; a
 * failure propagates so the hook wrapper can swallow it in one place. An
 * observations directory that is a symlink or a file is refused before
 * anything is written (see {@link assertObservationsDirSafe}). The write
 * replaces the file by rename, so a symlink standing at its name is replaced,
 * not written through.
 */
export async function writeSessionObservation(
  observationsDir: string,
  observation: SessionObservation,
): Promise<void> {
  const file = sessionObservationPath(observationsDir, observation.external_id);
  if (file === null) return;
  await assertObservationsDirSafe(observationsDir);
  // The directory is created here rather than by `ensureBasouDirectory`
  // alone: every store initialized before observations existed lacks it, and
  // a hook must work in those without an init step.
  await mkdir(observationsDir, { recursive: true });
  await atomicReplace(file, `${JSON.stringify(observation, null, 2)}\n`);
}

/**
 * Flatten an observation into the file list an importer consumes: repository
 * order, then path order, with duplicates across repositories impossible
 * because the paths are absolute.
 */
export function observedFilesOf(observation: SessionObservation): ObservedFile[] {
  const files: ObservedFile[] = [];
  for (const repo of observation.repos) files.push(...repo.files);
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** A file the session changed, and when an observation first held it. */
export type FirstSeenFile = { path: string; firstSeenAt: string };

/**
 * The files of {@link observedFilesOf}, each with the time an observation first
 * held it: what tells a file changed since some moment from one that was
 * already changed then. A path with no such time (an earlier basou wrote the
 * observation) had been seen by the observation's own time.
 */
export function firstSeenFilesOf(observation: SessionObservation): FirstSeenFile[] {
  return observedFilesOf(observation).map(({ path }) => ({
    path,
    firstSeenAt: observation.first_seen?.[path] ?? observation.updated_at,
  }));
}

/** Convert a git {@link FileChange} into the observation's file shape. */
export function observedFileFrom(repoRoot: string, change: FileChange): ObservedFile {
  return {
    path: join(repoRoot, change.path),
    change_type: change.status,
    ...(change.old_path !== undefined ? { old_path: join(repoRoot, change.old_path) } : {}),
  };
}
