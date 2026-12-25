import { z } from "zod";
import { IsoTimestampSchema, SchemaVersionSchema, WorkspaceIdSchema } from "./shared.schema.js";

/**
 * `schema_version` stamped on NEWLY WRITTEN `.basou/manifest.yaml`.
 *
 * 0.2.0 requires seconds in every timestamp. That NARROWS the field's domain,
 * which §7.3 forbids except under the vacuous-narrowing rule the same section
 * states: no value basou has ever written omits seconds, so the set of
 * documents this refuses is empty. See `docs/spec/schemas.md` for the read
 * rule and the measurement. The narrowing is shared with the event format, so
 * every durable document bumps together.
 *
 * Note: basou writes this document.
 */
export const MANIFEST_SCHEMA_VERSION = "0.2.0" as const;

// `repository_url` was removed: it was a write-once copy of git's `remote.origin.url`
// that nothing read and that drifted on an org move/rename. The manifest holds only
// declarative intent; the remote is an observed git fact, derived live where needed
// (e.g. the portfolio view). ProjectSchema stays looseObject, so a legacy value
// survives parse as an unknown key; writeManifest strips it so any rewrite self-heals.
const ProjectSchema = z.looseObject({
  name: z.string().optional(),
  description: z.string().optional(),
});

const CapabilitiesSchema = z.looseObject({
  enabled: z.array(z.string()),
});

const ApprovalConfigSchema = z.looseObject({
  required_for: z.array(z.string()).optional(),
  default_risk_level: z.enum(["low", "medium", "high", "critical"]),
});

const ClaudeCodeAdapterConfigSchema = z.looseObject({
  enabled: z.boolean(),
  config_path: z.string().optional(),
});

const AdaptersSchema = z.looseObject({
  "claude-code": ClaudeCodeAdapterConfigSchema,
});

const GitConfigSchema = z.looseObject({
  events_log: z.enum(["ignore", "commit"]).default("ignore"),
});

/**
 * A source root is RELATIVE to the manifest's repository root (it is resolved
 * to an absolute path at import time). manifest.yaml is a commit candidate, so
 * absolute machine paths (`/Users/...`), home-expansion (`~`), and stray
 * backslashes are rejected to keep committed manifests path-clean and
 * machine-portable. A `..`-prefixed sibling (e.g. `../basou-workspace`) is
 * allowed.
 *
 * Encoded as a regex (not a Zod refinement) so the constraint is also emitted
 * into the published JSON Schema's `pattern`, letting cross-language validators
 * enforce the same rule. It rejects: a leading `~` (home), a leading `/` (POSIX
 * absolute), any backslash anywhere (UNC / Windows / stray), a `<drive>:`
 * prefix, and null bytes; `min(1)` rejects the empty string. It also rejects
 * leading/trailing whitespace: without the `(?!\s)` and trailing `[^\0\\\s]`
 * guards a leading space would "shield" a forbidden first char (" ~/x" would
 * pass), and `basou project sync` normalizes (`.trim()`) before persisting, so
 * a padded path that passed at read time would fail re-validation on write —
 * and a padded `source_roots` entry resolves (path.resolve) to a missed repo
 * while sync wrongly reports it covered. Interior whitespace stays allowed
 * (`../my dir` is a legitimate directory name).
 */
const SOURCE_ROOT_PATTERN = /^(?![~/\\])(?![A-Za-z]:)(?!\s)[^\0\\]*[^\0\\\s]$/;

const SourceRootSchema = z.string().min(1).regex(SOURCE_ROOT_PATTERN, {
  message:
    "source_roots entries must be relative paths (no absolute path, '~', '\\', or null byte)",
});

/**
 * Optional import config. `source_roots` lets one `.basou/` aggregate the
 * native logs of several sibling repositories (each a path relative to the
 * repo root, e.g. `["."`, `"../basou"]`). `basou refresh` / `basou import`
 * scan every listed root; the list is the complete set, so include `"."` to
 * keep the host repository itself. Absent => the host repository root only.
 */
const ImportConfigSchema = z.looseObject({
  source_roots: z.array(SourceRootSchema).min(1).optional(),
});

/**
 * A project's declared repo roster (the "saddle" model): the single source of
 * truth for which repos make up this project. The capture config
 * (`import.source_roots`) is reconciled against this list, and
 * `basou project check` reports drift between the two (e.g. a companion repo
 * wired into the workspace but never added to `source_roots`). Each `path` is
 * relative to the manifest repo root, reusing the machine-portable source-root
 * constraint. `visibility` is the repo's git visibility, `language` its source
 * (commit/comment/code) language, `publishes` the surfaces it deploys, and
 * `push_to` the place it is meant to be pushed to, each independent of the
 * others. All but `path` are optional so a roster can be adopted first and
 * enriched incrementally.
 */
const RepoVisibilitySchema = z.enum(["public", "private", "future-public"]);

/**
 * The audience-driven language axis, independent of visibility:
 * `en` / `ja` for a single audience, `en+ja` when both are served.
 */
const RepoLanguageSchema = z.enum(["en", "ja", "en+ja"]);

/** A published surface kind: a deployed website or a package registry. */
const PublishKindSchema = z.enum(["web", "npm"]);

/**
 * Where a repo's agent instruction files live, INDEPENDENT of the other axes.
 * `hub` (the default when absent) is basou's native topology: the canonical
 * AGENTS.md lives in the project anchor (`agents/<repo>/AGENTS.md`) and each repo
 * carries gitignored symlinks to it — basou owns and generates the wiring. `self`
 * is the additive opt-in: the canonical AGENTS.md is a regular, committed file in
 * the repo itself (hand-authored, shared in its own git history), with CLAUDE.md /
 * Copilot as committed spoke symlinks to it; basou never writes the repo's
 * AGENTS.md content (hands-off — no preset block), never gitignores the
 * instruction files, and only generates the spokes. Absent => `hub`, so an
 * existing manifest's behavior is unchanged.
 */
const RepoInstructionsSchema = z.enum(["hub", "self"]);

/**
 * One published surface. Its `visibility` and `language` are independent of the
 * source repo's (a private repo commonly publishes a public site) and both are
 * optional so a surface can be declared before those facts are pinned down.
 * `kind` is required: a surface with no kind is meaningless.
 */
const PublishTargetSchema = z.looseObject({
  kind: PublishKindSchema,
  visibility: RepoVisibilitySchema.optional(),
  language: RepoLanguageSchema.optional(),
});

const RepoEntrySchema = z.looseObject({
  path: SourceRootSchema,
  visibility: RepoVisibilitySchema.optional(),
  language: RepoLanguageSchema.optional(),
  publishes: z.array(PublishTargetSchema).optional(),
  instructions: RepoInstructionsSchema.optional(),
  /**
   * Where this repo is meant to be pushed, as `<host>/<owner>`. A person writes
   * it; basou never does, and never copies git's remote here (see the note on
   * `repository_url` at the top of this file). Any value loads, an empty one
   * and a list included: one basou does not read is reported by `basou project
   * check` and in the position, because refusing it here would make the whole
   * manifest unreadable, and with it every command and hook, over a slip in one
   * line, or over a form a later version reads.
   */
  push_to: z.unknown().optional().meta({
    description:
      "Where this repo is meant to be pushed: `<host>/<owner>`, the host as the remote's URL has it, with no scheme, user or port. A longer path narrows it, down to one repository. A value of any other form loads, and is reported. Written by a person, never by basou, which compares it with where a plain `git push` goes and reports a difference; it does not stop a push.",
  }),
});

const WorkspaceMetaSchema = z.looseObject({
  id: WorkspaceIdSchema,
  name: z.string().min(1),
  created_at: IsoTimestampSchema,
  updated_at: IsoTimestampSchema,
  /**
   * The generated workspace view: a throwaway directory that aggregates the
   * roster repos via symlinks (one `<repo-basename>` symlink per repo). A path
   * relative to the manifest root, reusing the machine-portable source-root
   * constraint. Absent for a solo project (no view needed); `basou project
   * workspace` reconciles the view's symlinks to the declared roster.
   */
  view: SourceRootSchema.optional(),
});

/**
 * Context faces this workspace may write to. Loose so a newer version's key
 * survives a read-modify-write.
 *
 * `codex` is RETIRED and ignored. It once opted the workspace into rendering
 * its orientation into the user-global `~/.codex/AGENTS.md`, a file Codex
 * auto-loads for every project on the machine — so whatever one workspace wrote
 * there sat in the context of every other workspace's next session. A position
 * now reaches Codex through its SessionStart hook (`basou hook install codex`),
 * which computes it from the session's own cwd and stores nothing; there is no
 * longer any write to opt into. The key is still parsed so an existing manifest
 * keeps loading, and `basou refresh` says once that it is ignored.
 */
const ChannelsSchema = z.looseObject({
  /** Retired (see above). Parsed for compatibility; has no effect. */
  codex: z.boolean().optional().meta({
    description:
      "Retired and ignored. It used to opt this workspace into rendering its orientation into the user-global ~/.codex/AGENTS.md; no workspace's position is written there any more — a Codex session receives the workspace's position from the SessionStart hook (`basou hook install codex`).",
  }),
});

/**
 * Posture declarations about the workspace as a whole — the `policies:` slot
 * §4.2 of the schema spec reserved for exactly this class of key.
 */
const PoliciesSchema = z.looseObject({
  /**
   * This workspace's provenance must not persist where another workspace's
   * tool reads it. That is the GOAL the key states. The one writer it used to
   * gate — the orientation render into the user-global `~/.codex/AGENTS.md` —
   * is retired, so today the key gates nothing: basou has no per-workspace path
   * that writes a position anywhere another workspace's tool reads. It is kept,
   * parsed, and honoured as a declaration, so a future writer of a
   * workspace's provenance to a shared surface must consult it before it ships
   * (`basou protocol sync`, a global render of the same text for every
   * workspace rather than a per-workspace one, does not consult it). A top-level
   * `confidential` is still refused rather than ignored, for the same reason it
   * always was: a safety key that is not honoured must fail loudly.
   */
  confidential: z.boolean().optional().meta({
    description:
      "Posture: this workspace's provenance must not persist where another workspace's tool reads it. The one writer this used to gate — rendering the orientation into the user-global ~/.codex/AGENTS.md — is retired, so today the key gates nothing; it stays declared so a future writer of a workspace's provenance to a shared surface must consult it. A top-level `confidential` is rejected rather than ignored.",
  }),
});

/**
 * Schema for `.basou/manifest.yaml`. The minimal manifest carries
 * schema_version, basou_version, workspace metadata, project info, enabled
 * capabilities, approval policy, adapter config, and git policy. The
 * `adapters."claude-code"` key uses a hyphen; downstream code accesses it
 * via bracket notation.
 *
 * Every object here is `looseObject` (NOT the default strip), so unknown keys
 * at every level survive parse. The manifest is the declarative source of truth
 * and is git-tracked and read-modify-written by `basou project` commands; with
 * the default strip, a field this basou does not recognize — a newer version's
 * additive field, a future adapter under `adapters`, a hand-added key — would be
 * silently dropped on the next write. Preserving them keeps basou from destroying
 * config it does not understand (forward-compatible), while known fields are still
 * fully type-checked and validated. {@link unknownManifestKeys} surfaces the
 * unrecognized top-level keys so preservation is not silent.
 */
const ManifestObjectSchema = z.looseObject({
  schema_version: SchemaVersionSchema,
  // Same forward-compatible format gate as schema_version (accept 0.x.y, gate a
  // higher major with an upgrade error) rather than a hard literal. `basou_version`
  // is a format stamp, not the npm/product version; consolidating it with
  // schema_version is a candidate cleanup for the M4 freeze pass.
  basou_version: SchemaVersionSchema,
  workspace: WorkspaceMetaSchema,
  project: ProjectSchema,
  capabilities: CapabilitiesSchema,
  approval: ApprovalConfigSchema,
  adapters: AdaptersSchema,
  git: GitConfigSchema,
  import: ImportConfigSchema.optional(),
  repos: z.array(RepoEntrySchema).min(1).optional(),
  channels: ChannelsSchema.optional(),
  policies: PoliciesSchema.optional(),
});

/**
 * The manifest, plus one guard the loose object cannot express: a TOP-LEVEL
 * `confidential` is refused. It belongs under `policies`, and because the
 * object is loose, a stray top-level spelling would otherwise parse fine and be
 * silently ignored — an operator would believe the workspace is protected while
 * the face is still written. A safety key that is not honoured must fail
 * loudly, not quietly.
 */
export const ManifestSchema = ManifestObjectSchema.superRefine((manifest, ctx) => {
  if ("confidential" in manifest) {
    ctx.addIssue({
      code: "custom",
      path: ["confidential"],
      message:
        "`confidential` is declared under `policies` (policies.confidential: true). A top-level `confidential` is not honoured, so it is rejected rather than ignored.",
    });
  }
});

/** Inferred runtime type for {@link ManifestSchema}. */
export type Manifest = z.infer<typeof ManifestSchema>;

/** The declared top-level manifest keys, derived from the schema (no hardcoded drift). */
const KNOWN_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(Object.keys(ManifestObjectSchema.shape));

/**
 * The unrecognized TOP-LEVEL keys a parsed manifest carries — fields preserved by
 * the loose schema that this basou does not know. Returned sorted, for surfacing as
 * an advisory by the read-modify-write commands so preservation is not silent (a
 * newer version's section, or a hand-added/typo'd key, is flagged rather than
 * dropped). Nested unknown keys are preserved too but not enumerated here; this is
 * the high-signal top-level case. Read-only — never mutates.
 */
export function unknownManifestKeys(manifest: Manifest): string[] {
  return Object.keys(manifest)
    .filter((k) => !KNOWN_TOP_LEVEL_KEYS.has(k))
    .sort();
}
