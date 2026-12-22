# Session lifecycle, terminal recording, import

This document covers three related areas: the session lifecycle (including
the `imported` terminal state), the terminal-recording strategy, and
the import surface.

## §6.1 Session lifecycle states

| State | Meaning |
|---|---|
| `initialized` | `session.yaml` exists but execution has not started |
| `running` | execution in progress |
| `waiting_approval` | an `approval_requested` event has been emitted; awaiting response |
| `completed` | normal termination |
| `failed` | abnormal termination (non-zero exit code or exception) |
| `interrupted` | user interrupted (e.g. Ctrl+C) |
| `imported` | imported from an external source; basou did not run the session |
| `archived` | compressed historical session; **not implemented** (the value is reserved) |

## §6.2 Transition diagram

```text
initialized --> running
running --> waiting_approval
waiting_approval --> running       (approved)
waiting_approval --> interrupted   (rejected and user-interrupted)
running --> completed
running --> failed
running --> interrupted
imported   (independent terminal state; does not transition)
archived   (not implemented)
```

## §6.3 Notes

- basou does **not** guarantee automatic resumption from `waiting_approval`.
  Full pause / resume orchestration by the adapter is reconsidered for
  a future release.
- The state is recorded, but the actual control flow is human-driven.

---

## §13.1 Terminal recording strategy

**Staged adoption: basou ships a wrapper only; a future release may add an
opt-in precmd hook.**

## §13.2 Implementation

The user explicitly runs commands through `basou exec`:

```bash
basou exec npm test
basou exec npm run build
basou exec git status
```

Internally, basou spawns the command as a child process and records a
`command_executed` event with the command, exit code, and duration.

## §13.3 Rationale

- The user is encouraged to be deliberate about what is recorded;
  this aligns with the evidence-trail philosophy.
- Many basou users handle confidential workloads. Explicit recording is
  safer than automatic capture for those contexts.
- Resolving zsh / bash precmd-hook differences cleanly is deferred to a
  future release.

## §13.4 Future candidates

- zsh / bash precmd hook (opt-in mode)
- `script(1)` wrapping (full output capture)

---

## §14.1 The `basou session import` command

`basou session import` reads a portable session payload from a JSON file:

```bash
basou session import --format json --from <path>
```

- `--format` and `--from` are both required; the JSON is read from the
  `--from` file. This command does not read stdin today, and `--from -` is
  refused: `-` is [reserved for standard
  input](compatibility.md#a-value-a-flag-refuses). A file named `-` is read
  with `--from ./-`.
- It is converted to the basou event schema.
- Events are appended to
  `.basou/sessions/<session_id>/events.jsonl`.
- `session.status` is fixed to `imported`.

It also accepts optional `--label` and `--task` overrides; run
`basou session import --help` for the full option list.

## §14.2 Native-log import adapters

Source-specific import shipped as its own `basou import <adapter>` command
group, not as a `basou session import --source` flag. Two adapters derive
sessions from a tool's own native logs:

```bash
basou import claude-code --all          # or --session <id>
basou import codex --all                # or --session <id>
```

Both accept a repeatable `--project <path>` plus `--force`, `--dry-run`,
`--json`, and `--verbose`; run `basou import <adapter> --help` for the
authoritative option list. A Gemini adapter was dropped (the upstream CLI was
discontinued); a
Copilot adapter remains unimplemented.

Re-import is **idempotent and self-updating**. An unchanged source is skipped;
a source whose native log **grew** since it was imported (an append-only
transcript the AI resumed) is re-imported **in place** — the Basou session id
is preserved, the adapter's derived events are re-derived (reusing the prior
event ids for unchanged derivations, so cross-session references stay valid),
and any human-authored or other-source events are kept and merged back in
chronological order. Change is detected by the source's byte size, recorded as
`source.source_size_bytes` at import (sessions imported before this field
existed carry no baseline and are left untouched until the next `--force`). A
source that **shrank** (truncated / rotated) is not re-imported: the session
keeps what it recorded, and the import says so. `--force` would rebuild it from
the shorter log: events the log no longer holds are not recovered, and the
session and every event in it get new ids, so every reference to them breaks,
not only references to the events that are gone. A rewrite that leaves
the byte size unchanged is not detected. `--force` still deletes and re-creates
the session under a fresh id.

Codex replaces a rollout some days old with a zstd-compressed copy
(`rollout-*.jsonl.zst`), and `basou import codex` reads a rollout in either
form. When both copies of one rollout are present, it reads the plain one. A
compressed rollout is decompressed in memory and never written back, every
zstd frame of it; one that is not whole frames (cut short) is not read in
part, and is counted as unreadable. Its
`source.source_size_bytes` is the size it decompresses to, and it is compared
at that size. Codex trims a rollout as it compresses it, so a compressed
rollout that decompresses **smaller** than its session recorded is an
exception to the rule above: it is counted as already imported, not as shrunk,
and the import says nothing about it. One that decompresses larger is
re-imported in place, as a grown plain rollout is. Decompressing needs the
zstd that Node.js has from 22.15; on an older Node.js no compressed rollout is
read, and the import counts them as unreadable and says so. `basou refresh
--watch` notices a newly compressed rollout as it notices a new log.

Besides the commands a Codex session ran, `basou import codex` derives a
`file_changed` event for each file a completed `FileChange` record lists, the
record Codex writes when `apply_patch` changes files
([`file_changed.change_type`](schemas.md#file_changedchange_type)), and a
decision for each `request_user_input` question whose answer is one of the
question's own options, word for word, titled `<question> -> <answer>`. An
answer given in other words is not recorded as a decision. A rollout from
which none of these is derived is not imported. The session's
`related_files` joins the paths of its `file_changed` events and the files its
observation names ([schemas §5.2](schemas.md#52-notes)), and its label counts
commands and files apart, as a Claude Code session's does. A Codex session
imported by an earlier release holds no file changes and no such decisions.
It gains them only when it is re-derived: in place, when its rollout grows,
when the re-derivation covers the whole session and keeps the session id and
the ids of the events it derived before; or under `--force`, which replaces
the session and every event in it under new ids, so it is not a way to fill
in past sessions.

`basou import codex` also says what the Codex sessions tree held, so a change
in how Codex stores rollouts shows as a count rather than as sessions that stop
arriving. It prints a `Codex rollouts:` line, and `--json` carries the counts
as `rollouts`:

- `plain` and `compressed`: the rollouts found, one per rollout.
- `unreadable`: rollouts that could not be read or decompressed, whether
  while finding them or while importing them. A session not imported yet is
  not imported; one imported before is left as it was, and is not also
  counted as already imported. Under `--session`, the rollout asked for being
  unreadable fails the import, as one not found does.
- `unrecognized`: rollouts whose first record is not a `session_meta` naming
  a session id and a cwd. They are not imported; the rollout format may have
  changed.
- `outside_roots`: rollouts whose session started in a directory under no
  source root.
- `below_roots`: rollouts whose session started in a directory inside a
  source root, not the root itself. They are not imported: a session is
  imported only when its cwd is a source root itself (§14.3). Declaring that
  directory as a source root captures them.
- `newer_than_checked`: rollouts in the source roots recorded by a Codex
  newer than the newest version basou was checked against, and
  `newest_version`, the newest Codex version among the rollouts in the source
  roots (`null` when none records one).
- `unread_file_changes`: file changes in a `FileChange` record that were not
  recorded, because the record is not completed or the change is in a shape
  basou was not checked against.
- `patches_without_file_changes`: rollouts that call `apply_patch` but hold
  no `FileChange` record, so the files those patches changed are not
  recorded. An older Codex, or Codex run from another tool, may write none,
  and a patch that failed leaves none.
- `unread_user_inputs`: `request_user_input` calls that were not read, or
  only in part, being in a shape basou was not checked against. No decision
  is recorded from what was not read.

The counts cover the whole tree, also under `--session`, except the last
three, which count only within the rollouts the import read this time: one
not imported yet, one that grew, and any under `--force`. A rollout already
imported and unchanged is not read again, and adds nothing to them. A count
of unreadable, unrecognized or newer rollouts, or one of the last three, that
is not zero is also said on a line of its own. `basou refresh` prints the counts
on a `codex rollouts:` line with those lines below it, and `basou refresh
--json` carries them as `rollouts` on the Codex import's result, with the keys
in camelCase (`outsideRoots`, `belowRoots`, `newerThanChecked`,
`newestVersion`, `unreadFileChanges`, `patchesWithoutFileChanges`,
`unreadUserInputs`). The
Claude Code import's
result carries no `rollouts`.

A Claude Code transcript can **fork** another: a session resumed into a new
session id, or one started from another session's conversation, opens with
copies of the records it took over, each under its original `uuid` and
timestamp. Every transcript of one conversation therefore opens with the same
first record, and `basou import claude-code` groups the transcripts of its
source roots by it. Within a conversation the transcript whose file was
created first keeps the shared records (its birth time; where the file system
records none, or two are equal, the session id decides), and each later one is
imported with only the records it added: its session begins at its own first
record, and its commands, decisions, file changes, tokens and active time are
its own. A fork that added no command, file change or decision is not
imported.

A session imported with those copies (by an earlier basou, or while the older
transcript was not there yet) is re-derived in place on the next import even
though its transcript did not change. Two such sessions are left as they are,
copies included: one whose transcript added no command, file change or
decision of its own, and one imported before basou recorded the source's byte
size, which waits for `--force` as above. This is one of the two cases in
which an in-place re-import drops events it derived before: the events from
before the session's new start go, the session id and the ids of its other
events are kept, and an event from the session's own time that the
re-derivation does not reproduce still refuses the re-import, unless it is a
file change of the kind the next paragraph describes. The import counts these
sessions among the re-imported ones and says how many of them dropped copies,
and so does `basou refresh`. A re-import, with `--force` too, does not take back records
from before the start of the session an earlier import made from the same
transcript, so a fork's copies stay out after the older transcript is deleted.
A fork imported with its copies whose older transcript was deleted before it
could be re-derived cannot be told apart from an original, and keeps them.

The other case is a file change from an editing call that did not write the
file as far as the transcript shows. Since 1.5.0 a `file_changed` event is
derived only from a call whose result arrived without an error
([`file_changed.change_type`](schemas.md#file_changedchange_type)); an earlier
basou derived one from every call, including one that failed and one whose
result had not arrived yet. When such a session is re-derived in place (its
transcript grew, or it held copies), a prior file change the re-derivation
leaves out for this reason goes: one for each call it left out with the same
time, path and change type. Any other derived event it does not reproduce
still refuses the re-import. The import and `basou refresh` say how many file
changes went, counting events rather than sessions as the copies' count does:
`basou import claude-code --json` carries it as `dropped_file_changes_count`,
and `basou refresh --json` as `droppedFileChangesCount` on the import's result.
Two such sessions keep them: one whose transcript does not change, which is not
re-derived, and one with no command or decision whose every file change came
from such a call, which now derives nothing and is left as it is, like a fork
that added no action of its own.

The birth times are read from the files on every import, and they can change
after one (the transcripts are restored from a backup, or copied to another
disk). The transcripts already imported therefore keep the order in which
their sessions begin: the session that took the shared records begins at or
before the conversation's first record, and a fork imported without them
begins after the last of them, so a later change of their birth times moves no
record from one session to another, between an original and its fork or
between two forks. A transcript not imported yet takes its place among them by
its birth time, except that one holding a copy of a record an imported fork's
session counts comes after that fork: it forked from that fork, or from a fork
of it.

Three cases are left that the order cannot recover from the files:

- Two sessions that begin together, as an earlier basou left a fork imported
  with the shared records beside its original, are ordered by birth time. If
  those flip, the original is re-derived without the shared records and the
  fork keeps them; they are counted once either way.
- A fork not imported yet whose birth time becomes earlier than its imported
  original's takes the shared records: the original's session is re-derived
  without them, and the fork's session holds them. A `--session` import that
  names only the fork counts them in both sessions until an import covers the
  original again.
- An original that was never imported (for example, a `--session` import took
  only its fork) and whose birth time becomes later than the fork's is
  imported without the shared records, which the fork's session does not hold
  either, so they are counted in neither session.

## §14.3 Multi-root source roots

A single logical project can span several sibling repositories — for
example an implementation repo, a planning repo, and a shared agent
working directory the AI is launched from. The AI's native logs are
recorded under whichever directory it ran in (Codex keys each rollout by
its session `cwd`; Claude Code stores transcripts under a per-project
directory), but the provenance belongs to one `.basou/` workspace.

Discovery therefore accepts a set of **source roots** instead of one:

- `--project <path>` is repeatable on `basou import claude-code`,
  `basou import codex`, and `basou refresh`. Each path is a source root;
  several paths union their sessions into the workspace. Resolved against
  the cwd, then de-duplicated.
- A session is imported only when the cwd it recorded is a source root
  itself, not a directory inside one. A Claude Code transcript's cwd must be
  the root's path, string for string. A Codex rollout's cwd is the root also
  when the two are spelled differently but both resolve, through `realpath`,
  to the same folder: Codex records the cwd as it was given, a symlink not
  followed, so a root declared as `/private/tmp/x` takes a session started in
  `/tmp/x`. The string match needs nothing to exist, so a root that no longer
  resolves still takes the sessions recorded under its path. Each path is
  resolved when the import runs, not when the session ran; a cwd recorded as
  a relative path is not resolved, and is compared string for string only.
  The session keeps the cwd as it was recorded.
- `manifest.import.source_roots` is an optional, ordered list of roots
  **relative to the repository root** (e.g. `[".", "../basou-workspace"]`).
  `basou refresh` with no `--project` reads it. The list is complete —
  include `"."` to keep the host repository. Absolute paths, `~`-expansion,
  and empty entries are rejected so the committed manifest stays path-clean.
- Precedence: explicit `--project` flags, else `import.source_roots`, else
  the repository root alone (the prior single-root behaviour).
- A declared root outside git is not only where sessions are imported from.
  From `1.9.0`, when the workspace is registered in `~/.basou/portfolio.yaml`,
  a session or a command opened in that folder resolves to the workspace,
  within the limits [cli-commands](cli-commands.md#which-workspace-a-command-works-on)
  states (the folder that holds the workspace's repositories, say), so the
  session-start hook hands it the workspace's position and a command run there
  works on the workspace. A folder outside git below such a declared root is
  not covered by that declaration, by the import or by the resolution (inside a
  declared git repository, the repository's own top folder decides as before).

Each session is sanitized against its own `working_directory`, so
aggregating sibling repos never relativizes a path across repositories or
leaks an absolute host path beyond the existing pathless contract.

## §14.4 Keeping the corpus current (`--watch`)

Import is a pull, so the corpus only advances when `basou refresh` runs.
`basou refresh --watch [--interval <seconds>]` keeps it current without a
manual step:

- It runs one catch-up refresh on start, then polls the native-log stores
  (`~/.codex/sessions`, `~/.claude/projects`) every `interval` seconds
  (default 30, minimum 5). It watches every `*.jsonl` there and every
  compressed Codex rollout (`rollout-*.jsonl.zst`).
- A cycle re-imports and regenerates only when the logs have **settled**
  (unchanged since the previous poll, so an in-progress session is not
  captured mid-write) **and** changed since the last import. Handoff /
  decisions regenerate only when something was actually imported, so AI
  work in unrelated projects never rewrites this workspace's files.
- Polling is dependency-free and cross-platform; the trade-off is that
  capture latency is the poll interval, not real-time. Ctrl-C / SIGTERM
  stops the watcher after the current cycle (never mid-write).
- `--watch` cannot be combined with `--dry-run`, `--json`, or `--force`.
  A session whose log **grows** — including one still active when the watcher
  starts, or one that **resumes** after it settled — is re-imported in place on
  the next settled cycle (the session id is preserved; see §14.2), so the
  watcher keeps active work current automatically. The residual gaps are a
  rewrite that leaves the byte size unchanged (not detected) and a truncated /
  rotated log (not re-imported: the session keeps what it recorded, and
  `basou refresh --force` would rebuild it from the shorter log, losing what the
  log no longer holds).
