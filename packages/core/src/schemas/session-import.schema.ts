import { z } from "zod";
import { EventSchema } from "./event.schema.js";
import {
  SessionIntegritySchema,
  SessionMetricsSchema,
  SessionSourceKindSchema,
  SessionStatusSchema,
} from "./session.schema.js";
import {
  IsoTimestampSchema,
  SessionIdSchema,
  TaskIdSchema,
  WorkspaceIdSchema,
} from "./shared.schema.js";

// Independent copy of SessionInnerSchema for import payloads. The differences
// from session.schema.ts are deliberate:
//   - `id` is `SessionIdSchema.optional()` so format is validated when present
//     but the orchestrator discards it and assigns a fresh ULID.
//   - `status` / `source.kind` are validated against the canonical enums but
//     overwritten by the orchestrator (status -> "imported", source.kind
//     retained from input).
//   - `events_log` is plain `z.string().optional()`; the orchestrator forces
//     "events.jsonl" to block path traversal.
//   - `.strict()` rejects unknown session-level keys at parse time.
//
// Events strictness follows EventSchema as authored: `adapter_output` is
// `.strict()`, the other 14 variants are permissive, and
// `approval_requested.action` is `.passthrough()`. This keeps the spec's
// additive-event-fields rule and round-trip imports of post-v0.1 events
// compatible. A blanket strict wrap for every variant is deferred.
//
// `schema_version` at the top level is `z.string()` rather than the
// `SchemaVersionSchema = z.literal("0.1.0")` literal. The strict reject for
// unsupported versions emits a dedicated `Unsupported import schema_version`
// message from the orchestrator; a literal here would short-circuit the
// branch and turn every mismatched version into the generic
// `Invalid import payload`. The PUBLISHED artifact still pins the value as a
// `const` (see SESSION_IMPORT_SCHEMA_VERSION), so the portable contract says
// what the importer enforces without changing which error the importer emits.
export const SessionInnerImportSchema = z
  .object({
    id: SessionIdSchema.optional(),
    label: z.string().optional(),
    task_id: TaskIdSchema.nullable().optional(),
    workspace_id: WorkspaceIdSchema,
    source: z.object({
      kind: SessionSourceKindSchema,
      version: z.literal("0.1.0"),
      // Source-tool-native id (e.g. Claude Code session UUID), retained so
      // re-imports of the same source can be deduplicated.
      external_id: z.string().optional(),
      // Byte size of the source native log at import time. Declared here too
      // (not only in session.schema.ts) because this inner `source` object is
      // a plain z.object: zod strips keys it does not declare, so a field
      // absent here would be dropped from the parsed payload before persist
      // and the size could never be stored.
      source_size_bytes: z.number().int().nonnegative().optional(),
    }),
    started_at: IsoTimestampSchema,
    ended_at: IsoTimestampSchema.optional(),
    status: SessionStatusSchema,
    working_directory: z.string().min(1),
    invocation: z.object({
      command: z.string().min(1),
      args: z.array(z.string()),
      exit_code: z.number().int().nullable(),
    }),
    related_files: z.array(z.string()).default([]),
    events_log: z.string().optional(),
    summary: z.string().nullable().optional(),
    metrics: SessionMetricsSchema.optional(),
    // Accepted so a payload assembled from an on-disk chained session.yaml
    // round-trips, and DISCARDED by the importer (buildSessionRecord never
    // copies it): the integrity anchor is computed at write time, never
    // imported. Mirrors the accept-and-discard of `prev_hash` on events.
    integrity: SessionIntegritySchema.optional(),
  })
  .strict();

/**
 * Schema for the round-trip JSON payload accepted by `basou session import
 * --format json`. The top level is `.strict()`; unknown keys at the outer
 * envelope are rejected.
 */
/**
 * The only import envelope version the importer accepts. The published JSON
 * Schema pins it as a `const` and the runtime gate compares against it, so the
 * portable contract and the implementation cannot drift on the version: a third
 * party who validates a payload against the published artifact gets the answer
 * the importer will give on it, instead of passing validation and being
 * rejected at run time for the version. (The importer refuses some events the
 * artifact accepts by the version the event names -- a `command_executed` at
 * 0.2.0 or above whose `duration_ms` is 0 -- which `docs/spec/compatibility.md`
 * describes.) Unrelated to the events INSIDE the envelope, which carry their own
 * `schema_version` and are at 0.3.0.
 *
 * Bumped to 0.2.0 when timestamps began requiring seconds. That narrowed what
 * the envelope accepts, in its OWN fields (`session.started_at`,
 * `session.ended_at` and both `active_intervals` bounds) as well as in the
 * event union it embeds. The version and the `$id` move whenever that set
 * narrows, wherever the narrowing lands, and only as the consequence of a
 * durable format narrowing; a widening, such as the 0.2.0 event bump that made
 * `duration_ms` nullable, does not move them. `docs/spec/compatibility.md`
 * states the rule. On the version, a third party still gets one answer from
 * the artifact and the importer, which is the whole point of pinning it here.
 */
export const SESSION_IMPORT_SCHEMA_VERSION = "0.2.0" as const;

export const SessionImportPayloadSchema = z
  .object({
    schema_version: z.string().meta({
      const: SESSION_IMPORT_SCHEMA_VERSION,
      description:
        "Import envelope version. Must be exactly 0.2.0; any other value is rejected by the importer. This is the envelope's own version, not the version of the events it carries.",
    }),
    session: SessionInnerImportSchema,
    events: z.array(EventSchema),
  })
  .strict();

/** Inferred runtime type for {@link SessionImportPayloadSchema}. */
export type SessionImportPayload = z.infer<typeof SessionImportPayloadSchema>;
/** Inferred runtime type for {@link SessionInnerImportSchema}. */
export type SessionInnerImportInput = z.infer<typeof SessionInnerImportSchema>;
