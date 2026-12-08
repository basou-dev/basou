# Approval events

This document specifies the approval event family. Approval is a core
capability: the schema is fixed and the local CLI provides the
minimal implementation. Remote endpoints are out of scope.

## §9.1 `approval_requested`

```json
{
  "schema_version": "0.1.0",
  "type": "approval_requested",
  "id": "evt_01HX...",
  "session_id": "ses_01HX...",
  "occurred_at": "2026-05-04T10:00:00+09:00",
  "source": "claude-code-adapter",
  "approval_id": "appr_01HX...",
  "expires_at": null,
  "risk_level": "medium",
  "action": {
    "kind": "shell_command",
    "command": "rm -rf dist"
  },
  "reason": "Destructive command requires approval",
  "status": "pending"
}
```

## §9.2 `approval_approved`

```json
{
  "schema_version": "0.1.0",
  "type": "approval_approved",
  "id": "evt_01HX...",
  "session_id": "ses_01HX...",
  "occurred_at": "2026-05-04T10:01:23+09:00",
  "source": "local-cli",
  "approval_id": "appr_01HX...",
  "resolver": "local-cli",
  "note": null
}
```

## §9.3 `approval_rejected`

```json
{
  "schema_version": "0.1.0",
  "type": "approval_rejected",
  "id": "evt_01HX...",
  "session_id": "ses_01HX...",
  "occurred_at": "2026-05-04T10:01:23+09:00",
  "source": "local-cli",
  "approval_id": "appr_01HX...",
  "resolver": "local-cli",
  "reason": "Should not delete dist; use git clean instead"
}
```

## §9.4 `risk_level` vocabulary

The vocabulary fixes four values:

- `low`: routine activity; informational only.
- `medium`: limited impact, but confirmation recommended.
- `high`: destructive operations or external sends.
- `critical`: irreversible operations (e.g. force push, production changes).

## §9.5 `expires_at` semantics

- Default: `null` (no expiry).
- An ISO 8601 timestamp may be provided.
- basou does not run a background job that automatically transitions
  `pending` approvals to `expired` when `expires_at` is reached.
- `basou approval list` lazily evaluates `expires_at`: an entry is marked
  `expired` when the list is consulted, without mutating the YAML file.

## §9.6 File layout

- `.basou/approvals/pending/<approval_id>.yaml`
- `.basou/approvals/resolved/<approval_id>.yaml`

`.basou/approvals`, `pending` and `resolved` must be directories. A producer
that places approvals writes its files into them; it must not make any of
them a symlink (to a queue kept elsewhere, for instance) or a file. basou
refuses such a layout: the commands that read or write approvals stop with
an error naming the directory, with the exceptions that
[workspace §1.2](workspace.md#the-stores-directories-are-not-followed) lists.
Each `<approval_id>.yaml` must be a regular file: one that is a symlink or
anything else is not followed, and the same section says how each command
reports it.

An approval file is YAML 1.2. A producer writes it so that a reader of the
YAML 1.2 core schema gets the types the published JSON Schema gives, with its
timestamps as strings ([schemas](schemas.md#yaml-version-and-value-types)).

Both directories are **gitignored by default** because approval payloads
often contain sensitive context.
