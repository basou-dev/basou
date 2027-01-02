# Compatibility and stability

This document defines what basou commits to under [semantic
versioning](https://semver.org/), so that adopters know which surfaces they can
build on and which are still internal.

basou commits to the guarantees below from `1.0.0` on. The `0.x` releases led
up to that commitment, and this policy was written and adjusted across them.
Where this document names a `0.x` release, it is giving the history of a rule,
not a second set of rules.

## Guaranteed surfaces

Semantic versioning applies to exactly four surfaces:

1. **The `basou` CLI** — the set of commands and subcommands, their flags,
   exit codes, the documented `--json` output shapes of the commands that offer
   one, and the documented JSON **input** shapes of the commands that read one
   from stdin or an input-file flag (today: `basou decision capture`, `basou
   review record`, `basou board record`, and the envelope of `basou session
   import`, whose version, and what it accepts, follow [its own
   rule](#the-import-envelope-version-may-move-at-a-minor)).
   An input shape is a contract for the same reason an output shape is —
   something else produces it, and tightening what is accepted breaks that
   producer exactly as surely as dropping a field breaks a consumer. Accepting
   MORE is additive; accepting less is not. For `basou decision capture` and
   `basou review record`, the documented shape is the `Input format` section of
   the command's `--help`, which is contract rather than presentation: the
   fields, their JSON types, which are required, and the values a field
   enumerates; for `basou board record`, it is
   [board.md](board.md#3-the-records-input). Whether a `repos` entry of `basou
   review record` names a repository root on the machine is judged by the rule
   `basou review-gaps` binds a record with, and may change with that rule.
2. **The `@basou/sdk` package** — its exported read-only API for reading a
   workspace's provenance.
3. **The `.basou/` on-disk format** — the durable file schemas (manifest,
   session, event, approval, task) and the JSON Schemas published alongside
   them.
4. **The files a command reads or writes outside `.basou/`, where this
   document names them** — today a progress board's: its declaration
   `board.yaml`, and the records `basou board record` writes beside it, as
   [board.md](board.md) describes them and [The progress
   board](#the-progress-board-every-version-is-read-and-what-may-grow)
   bounds. The workspace registry, `~/.basou/portfolio.yaml`, is named below
   and is [not one of them](#what-is-not-guaranteed).

Within a `1.x` line these surfaces change **only additively** — a new command,
a new optional flag, a new optional field, a new SDK export, an added field in a
`--json` payload. Removing or changing the meaning of anything on a guaranteed
surface is a breaking change and requires a major bump (`2.0`). The sections
below, and the extension rules of [schemas
§7.3](schemas.md#73-extension-rules-additive-by-default-breaking-changes-are-gated)
for the on-disk format, state the exceptions to that rule and what bounds each
of them. Which Node.js releases the packages run on is not a surface of its
own, but it is bounded too: [a minor drops a release line only past its
end-of-life](#nodejs-a-minor-drops-a-release-line-only-past-its-end-of-life).

### A value a flag refuses

Within `1.x` a flag may come to accept a value it refuses today, and that is
additive, as accepting more of an input shape is — but only when every
invocation accepted before is parsed and behaves as before. Making an option's
value optional does not qualify: `--file --json` reads a file named `--json`
today, and would parse `--json` as a flag instead. Accepting a refused value
moves the invocations it accepts from a non-zero exit to `0`. These are all
the ways an invocation crosses zero within `1.x`:

- **From a non-zero exit to `0`:** a command, an argument or a flag that did
  not exist coming to exist; a flag coming to accept a value it refuses (this
  section), and `basou portfolio add` a workspace it refuses; a [directory
  outside git coming to resolve to a registered
  workspace](#a-directory-outside-git-may-come-to-resolve-to-a-registered-workspace);
  the portfolio safety check [ceasing to report an overlap where it can show
  there is
  none](#the-portfolio-safety-check-may-stop-reporting-an-overlap-where-it-can-show-there-is-none);
  a later release coming to read a registry `version` that was refused; and,
  while [the registry is
  refused](#a-layout-basou-never-creates-may-come-to-be-refused), `basou board
  record` taking an input it would otherwise refuse for naming another
  workspace, which it then cannot check.
- **From `0` to a non-zero exit:** a command [coming to refuse a layout basou
  never creates](#a-layout-basou-never-creates-may-come-to-be-refused).
- **Either way:** what [the progress
  board](#the-progress-board-every-version-is-read-and-what-may-grow) states
  for `basou board`, and the rule a `repos` entry of `basou review record` is
  judged by ([Guaranteed surfaces](#guaranteed-surfaces), item 1).

A [split of the
non-zero values](#exit-codes-zero-is-success-and-a-failures-value-may-be-refined)
never crosses zero.

One such value has its meaning fixed now, so that accepting it later cannot
surprise anyone: `-` as the file of an input-file flag, a flag that names a
file basou reads its input from — `--file` on `basou decision capture`, `basou
review record` and `basou note`, `--from-file` on `basou task new` and `basou
session note`, and `--from` on `basou session import`. Each of them refuses
`-` today, and an input-file flag added later either refuses it too or reads
standard input for it from the start. If one comes to accept it, `-` will mean
standard input, never a file named `-`. A file named `-` is read by naming it
`./-`. `--file` on `basou board record`, guaranteed from `1.1.0`, reads
standard input for `-`, as it does with no `--file`. The `--board` of the
`basou board` commands is not an input-file flag: it names the declaration a
command measures, beside which its records are, and `--board -` reads a file
named `-`.

### `--version`: the first token is the contract, the rest is build identity

`basou --version` prints the semver version as its **first whitespace-delimited
token**, and that token is guaranteed. Everything after it identifies the build
— the commit it was compiled from, and that commit's date — and **may change at
any minor**, including gaining or losing fields.

The distinction is worth stating because the output is scraped: a release check
that reads the first token keeps working across `1.x`, and one that compares the
whole line to a bare version string does not. Compare the first token.

The build identity is there because a version number cannot answer the question
people actually ask when something behaves unexpectedly — *which* build is this.
Two builds of one version differ only by commit, and that is the case that has
actually gone unnoticed in practice.

### Exit codes: zero is success, and a failure's value may be refined

What an exit code guarantees is exactly this: **`0` means the command
succeeded, and any other value means it failed** — except for the two kinds of
command below, which follow their own rule. Every other command exits `1` on a
failure it reports, and a signal that ends it is reported the way a shell
reports any process a signal ends (`128` plus the signal's number) — except
that `basou view` and `basou refresh --watch` take `SIGINT` and `SIGTERM` as
the request to stop, and exit `0` on them. The `1` is not promised: a caller
that tests for exactly `1` may see another non-zero value within `1.x`.

**The hook handlers exit `0` once their command line parses.** `basou hook
stop`, `basou hook session-start`, `basou hook user-prompt-submit` and `basou
hook post-tool-use` are run by an agent's hook runner, and a
hook that fails must not stop the agent, so once their arguments parse they
exit `0` whatever the payload, the transcript or the workspace, including when
they fail. Their outcome is not reported by their exit code. A command line
that does not parse (an unknown option, a missing value) exits `1` as on any
command, and a signal ends them as it ends any other process.

**`basou exec` and `basou run <adapter>` pass their child's exit code
through,** because a wrapper that changed it would break a script that
branches on the child's own values (`grep` exits `1` for no match and `2` for
an error, for instance).

- When the child exits with a code, basou exits with that code.
- When the child is ended by a signal, basou exits with `128` plus a signal's
  number: the `SIGINT` or `SIGTERM` basou itself received while the child ran,
  when one reached it, and otherwise the signal that ended the child. Any other
  signal sent to basou ends basou as it ends any process, and the run's
  `command_executed` event is not written. `basou exec --timeout` ends the
  child with `SIGTERM`, then `SIGKILL`. The value is the same on every POSIX
  platform for `SIGHUP` (`129`), `SIGINT` (`130`), `SIGQUIT` (`131`), `SIGKILL`
  (`137`) and `SIGTERM` (`143`). Any other signal gives `128` plus its number
  on the platform basou runs on, the value a POSIX shell such as `sh`, `bash`
  or `zsh` reports there. Those numbers differ between platforms — `138` is
  `SIGUSR1` on Linux and `SIGBUS` on macOS — so such a value is comparable
  only on one platform; the signal names recorded on the run's
  `command_executed` event (`signal`, `received_signal`) say which signal it
  was.
- A signal Node has no name for — `SIGEMT` on macOS, the real-time signals on
  Linux — reaches basou as if the child had exited `0`, and is outside the
  promise above. Today basou then exits `0`, records an `exit_code` of `0`
  with no `signal`, and marks the session completed. None of that is
  promised: a later basou, or a later Node, may report such a signal. A
  reader cannot rule one out from an `exit_code` of `0`.
- When basou itself fails, it exits `1` — including when it fails after the
  child has exited, so a child that exited `0` is then reported as `1`. A
  caller cannot tell a basou failure apart from a child that exited `1`, and
  should not read `1` as "the child ran and failed".

The non-zero values of every command except these four and the [experimental
commands](#what-is-not-guaranteed) may be split within a `1.x` line, so that a failure can say more than that it failed — for instance,
that a command refused its input before writing anything, so resending a
corrected input is safe. The carve-out is bounded by four things:

1. **A split never moves an invocation across zero.** It changes which non-zero
   value a failure exits with, never whether it exits `0`.
2. **A new value only divides a failure that already exists,** and is
   documented with the write state it leaves behind: whether the command had
   written anything, to the `.basou/` store or to any other file, before it
   stopped.
3. **Values are allocated once for the whole CLI.** A new value is between `2`
   and `125` — `126`, `127` and everything above `128` keep the meanings a
   shell gives them — and one value means the same thing on every command that
   uses it.
4. **It applies to the values of the exit code only** — not to the CLI's
   flags or to any `--json` output shape, which stay under the additive rule
   above.

An [experimental command](#what-is-not-guaranteed) exits `0` when it succeeds
and `1` on every failure it reports, and takes no value from this allocation.
A signal ends it as it ends any other command.

One thing about stdout is left open: a failed command is not promised to print
nothing. A documented `--json` shape that a command prints when it exits
non-zero — `basou verify --json` reporting a tampered session, for instance —
stays under the additive rule like any other. Decide whether a command
succeeded from its exit code, not from whether it printed anything.

### `basou verify` verdicts may gain values on the failing side

The `status` and `reason` of a `basou verify --json` row may gain values within
a `1.x` line. The additive rule above names added fields, not added values, and
verify's set of verdicts has to grow as its checks do — signing will need one.
The carve-out is bounded by three things:

1. **A new `status` value always fails the command.** It exits non-zero and
   never means a session passed; `verified`, `unchained`, `empty`,
   `incomplete` and `in_progress` remain the only values that exit `0`.
2. **A new `reason` only refines an existing `status`,** and never changes
   whether that status fails the command.
3. **A consumer reads a value it does not know as not verified.** A consumer
   that switches exhaustively on `status` or `reason` should keep a branch for
   that.

`unsupported`, for a session a newer basou wrote, was added this way before
`1.0`. The row, its fields and today's values of both are listed in [schemas
§7.5](schemas.md#75-event-log-integrity-hash-chain--head-anchor).

A row whose status passes may also come to fail, as `tampered`, but only for
a session in a layout basou never creates, as [the next
section](#a-layout-basou-never-creates-may-come-to-be-refused) bounds; the
`reason` it gains names what is not followed.

### Where a repository pushes: values may be added

In the `push` of `basou project check --json`, `status`, `kind` and `branches`
may gain values within a `1.x` line, which the additive rule above does not cover
by itself. Today's are listed in [schemas
§4.3](schemas.md#43-where-a-repository-is-pushed-push_to).

1. **Only `match` says that a repository pushes where it declares.** A consumer
   reads a `status` it does not know as not agreeing.
2. **A `push_to` of a form reported as `invalid` may come to be read** by a later
   minor, and then has another `status`.
3. **`ok` stays true for a manifest that declares no `push_to`.**

### A layout basou never creates may come to be refused

Within `1.x` a command may come to refuse, or to stop following, an entry of
the `.basou/` store or of a progress board's `records/` in a form basou never
creates — a symlink, or anything other than the directory or regular file
basou writes there — or a workspace registry (`~/.basou/portfolio.yaml`) whose
`version` is present and is not the number `1`, the only one basou writes (a
quoted `"1"` and an empty value are refused too), and so fail, or report a
failure, where it succeeded before. A later minor may read, and write, a
higher `version`; a basou that does not know it refuses the file. A `basou
verify` row that passed then fails as `tampered`: a log read
through a symlink as `verified`, say. The SDK's reads follow their own form of
this rule ([item 4
below](#sdk-errors-the-class-is-the-contract-the-message-is-not)). Besides
what [the progress
board](#the-progress-board-every-version-is-read-and-what-may-grow) states for
`basou board`, and the rule a `repos` entry of `basou review record` is judged
by ([Guaranteed surfaces](#guaranteed-surfaces), item 1), this is the one way
an invocation moves from `0` to a non-zero exit within `1.x`, and it is
bounded by three things:

1. **Nothing changes on a layout basou creates.** On a workspace basou laid
   out, with no registry or with one whose `version` is absent or `1`, a
   command that succeeded still succeeds, and a row that passed still passes.
2. **The refusal names what it refuses:** an error or a warning naming the
   entry, or a `tampered` row whose `reason` says what is not followed. For
   the registry, a command that cannot work without it fails, naming the file
   and its `version`. A command that only looks something up in it goes on as
   if there were none, and says on stderr that the file is ignored, and why
   (`basou board measure` gives the reason under `not_found` instead): a
   member repository, or a declared directory outside git, does not resolve,
   so most commands fail there; and `basou orient`, `basou refresh`, `basou
   protocol sync` and `basou board record` do not check what they print or
   write for the names of other workspaces, so `basou orient` withholds no
   line. The hooks still exit `0`, and the session-start hook hands over no
   position.
3. **The changelog lists each such change.**

`basou verify`'s `symlink` and `not_a_directory` reasons, for an entry named as
a session that is not a directory, and its `events_not_a_file` and
`yaml_not_a_file` reasons, for a session file that is not a regular file, were
added this way before `1.0`. `1.9.0` added the registry's `version`: up to
`1.8.0` basou read the list without looking at it, and those versions still
do.

### A directory outside git may come to resolve to a registered workspace

A command that works on a workspace's store first resolves the directory it
runs in to a workspace: a git repository to its toplevel, a workspace view to
the repo it links, and a member repo to the registered planning master whose
`import.source_roots` declare it. `init`, `project new`, `exec` and `run` work
in the directory they run in instead, and this section does not cover them.
"Outside git" here means where git finds no repository. Within `1.x` a
directory that resolves to nothing today may come to resolve to a registered
workspace, so a command that failed there for that reason (`basou orient`
saying "Not a git repository", say) no longer fails for it and reads or writes
that workspace's store, and the hooks speak for that workspace there and record
what they observe in its store. This is bounded by five things:

1. **Only a directory outside git, that is not a workspace view, and that
   resolves to nothing today, and only for the commands that resolve a view or
   a member today.** A directory that resolves today keeps resolving where it
   does. This section allows no change for a directory inside a git working
   tree, nor for `init`, `project new`, `exec` and `run`.
2. **Only to a workspace registered in `~/.basou/portfolio.yaml`, and only
   through the manifest under the registered path, with neither that `.basou/`
   nor the manifest a link.** Nothing in the directory can choose the workspace
   it resolves to, or make it resolve without that workspace's own
   declaration; what the directory holds only decides whether the conditions
   are met. A manifest that no registry entry names cannot make it resolve.
3. **Commands other than the hooks say where they resolved,** on stderr, as
   they do for a view or a member.
4. **The conditions only loosen.** A directory that resolves to a workspace
   keeps resolving to it for as long as the registry, the manifests of the
   workspaces it names, the home directory, the directories involved and what
   git reports for them stay as they are. A later minor may resolve more
   directories, never fewer, except where the registry, a manifest or a store
   comes to be refused as [A layout basou never creates may come to be
   refused](#a-layout-basou-never-creates-may-come-to-be-refused) allows.
5. **The changelog lists each such change.**

`1.9.0` added this for a directory that exactly one registered workspace
declares as a source root, through a `.basou/` and a manifest that are not
links, while every registered workspace's manifest that is present can be
read, when the directory is not the root directory `/`, the home directory or
a folder above it, holds no other registered workspace (an entry with a
`.basou/` of its own) and no source root another registered workspace
declares, and directly holds the workspace or a member repository it declares
(a declared source root that is the top folder of a git repository) — the
folder that holds a workspace's repositories, say. A directory outside git
below a declared one does not resolve. `basou view --portfolio --check` notes
each declared directory outside git that does not resolve, and why.

### The portfolio safety check may stop reporting an overlap where it can show there is none

`basou view --check` reports an `overlap` when a workspace sits inside one of
its own source roots, each source root resolved from the workspace's path as
registered, and exits non-zero for it; the portfolio view refuses to start on
it unless `--skip-safety-check` is given. The check exists because such a
workspace's `.basou/` could land in a repository that has to stay free of one.
Within `1.x` the check may stop reporting an overlap, and so stop exiting
non-zero and stop refusing to start on it, only where basou can show that the
workspace's `.basou/` lands in no git working tree but the workspace's own. A
layout it cannot show that for is reported and refused as before, and each
change is listed in the changelog. This section only relaxes the check.
"Outside git" here means where git finds no repository.

`1.9.0` stopped reporting the overlap of a workspace inside a source root that
is outside git, when the folder directly holding the workspace is outside git
too and the workspace's `.basou/` is a plain directory — the source root being
the folder that holds a workspace's repositories, declared so the sessions
started in it are imported. Where git cannot tell, or the workspace's `.basou/`
is a link or missing, the overlap is reported and refused as before.

### The import envelope version may move at a minor

`basou session import` and `basou import` require the envelope's
`schema_version` to equal exactly one value, published as the `const` in
`session-import.schema.json`. **That value may move within a `1.x` line**, and a
producer holding the previous one is refused.

This is stated rather than left to the general rule, because the general rule
would freeze it until `2.0` and that is not the intent. The envelope describes a
payload basou accepts at a boundary it does not write; when the durable formats
it carries narrow, the envelope narrows with them, and pinning the envelope's
version until a major would mean either a stale envelope accepting payloads the
importer can no longer store, or a major bump for a change nothing on disk
notices.

**What the envelope accepts narrows only with a durable format.** What it
accepts means the set of payloads the published artifact accepts. Within a
`1.x` line that set narrows only as the consequence of a durable format it
carries narrowing through the gate of [schemas
§7.3](schemas.md#73-extension-rules-additive-by-default-breaking-changes-are-gated),
as it did when timestamps began requiring seconds. A narrowing of the
envelope's own fields that no durable format makes, and a new required field
in the envelope, wait for `2.0`, as for any other input shape.

**When that set narrows, the version moves, wherever the narrowing lands** —
in the envelope's own fields, such as `session.started_at`, or only in the
event union it embeds. When the set only grows, the version does not move: it
is matched exactly, so moving it would refuse every producer for a change that
refuses none.

| The change | It narrows what the envelope accepts | It widens what the envelope accepts |
|---|---|---|
| In the envelope's own fields | The version moves (only as the consequence of a durable format narrowing) | The version does not move |
| In the event union it embeds | The version moves | The version does not move |

One consequence is accepted rather than avoided. Because a widening does not
move the version, the version does not tell which event types and values a
basou accepts: a payload carrying an event type or a value that a newer basou
added is refused by an older one, under the same version, as an invalid
payload. A field a newer basou added to an event is refused the same way by
an event variant that rejects keys it does not know, and accepted and dropped
by the others (see [On-disk format versioning](#on-disk-format-versioning)).

**A write rule tied to an event's own version is a different kind.** The
boundary that writes events refuses some values according to the version the
event names: a `command_executed` event at `0.2.0` or above whose
`duration_ms` is `0` ([schemas](schemas.md#event-schema_version-020--command_executedduration_ms)).
The published artifact still accepts such an event, because an event at
`0.1.0` holding that value is valid, so the rule does not narrow what the
envelope accepts and does not move its version. `basou session import` refuses
a payload holding such an event; its `--dry-run` does not apply this rule
today.

The carve-out is bounded by four things, and it is only defensible with all
four:

1. **The refusal is loud.** A payload that is valid except for its version is
   refused with an immediate error naming the value received, the value
   expected and the artifact to read — never a silently dropped or partially
   imported payload. One limit of the current implementation: the shape is
   checked before the version, so a payload holding a value the current
   envelope does not accept is refused as an invalid payload, whatever version
   it names, and the error does not say which field. It is still refused
   before anything is written.
2. **The version is discoverable at runtime.** `@basou/core` ships the artifact,
   so a producer can read the `const` from the installed package instead of
   hard-coding it. A producer that pins the value by hand has opted out of this.
3. **The changelog names what is newly refused.** A release that moves the
   version says what a payload valid under the previous version can no longer
   carry.
4. **It applies to the envelope's own version only** — not to the CLI's flags,
   its exit codes, or any `--json` output shape, which stay under the rules
   above.

### The on-disk format may make its gated changes at a minor

[Schemas §7.3](schemas.md#73-extension-rules-additive-by-default-breaking-changes-are-gated)
allows two changes to a durable format only behind a version gate: widening a
required field's domain (making it nullable, or giving an enumerated field a
new value), and narrowing one to refuse a set that is empty. **Both may be made
within a `1.x` line,** under that gate.

This is stated rather than left to the general rule, because the general rule
would read "additive" from the side of a consumer of a shape, and what the
format guarantees is a different thing. Across `1.x`, a newer basou reads every
document an older one wrote, with the meaning it was written with. The reverse
is not guaranteed — forward tolerance is a design goal (see [On-disk format
versioning](#on-disk-format-versioning)) — and changes the extension rules
already allow without a gate lose lines in an older reader just as a widened
value does: a new event type, and a new optional field on an event variant
that rejects unknown keys, are both dropped by a basou that does not know them.
Forbidding only the gated changes would therefore not protect an older reader.
It would close the one route that ships a read rule.

The carve-out is bounded by five things, and it is only defensible with all
five:

1. **The format's version moves.** Its `schema_version` is bumped, its
   published `$id` moves with it, and the artifact the previous `$id` served is
   kept under `schemas/retired/`.
2. **A read rule that interprets a value is code, not only prose.** When the
   rule says how to read a stored value, rather than that nothing already
   stored changes, it has one implementation, exported from `@basou/core` and
   re-exported from `@basou/sdk`, as `readObservedDuration` is for
   `command_executed.duration_ms`.
3. **No value already on disk changes meaning.** A bump may only assign a
   meaning to a value the field could not hold before.
4. **The changelog says what an older reader does.** The change is listed as
   breaking to that format, and names the releases of basou that cannot read
   what it newly writes and what they do instead: skip the line or the
   document, or fail the command that reads it.
5. **It applies to the on-disk format, to the types `@basou/sdk` re-exports
   from it, and to a `--json` payload that prints stored values as they are
   stored** (`basou session show --json` prints a session's events, for
   instance) — not to the CLI's flags, its exit codes, the rest of any `--json`
   output shape, or the SDK's functions. A function whose signature names a
   format type (`readEvents` returns `Event[]`) carries the change through that
   type and is otherwise unchanged.

The consequences are accepted rather than avoided. A union type the SDK
re-exports from the format (the `change_type` of `FileChangedEvent`, for
instance) can gain a member at a minor, and a field can become nullable; a
consumer that checks such a type exhaustively should keep a branch for a value
it does not know. And a reader older than the basou that wrote a store skips or
fails on what it cannot read: keep `@basou/sdk` at least as new as the CLI that
writes the store it reads, and upgrade together every host that shares a store
through `~/.basou/hosts.yaml`.

### Advisory surfacers: the command is guaranteed, the payload evolves

`basou review-gaps` and `basou decision gaps` are **advisory surfacers**: they
answer "what looks like it was missed", they write nothing, and they enforce
nothing. They sit on the guaranteed CLI surface — the commands and their flags
stay under the additive rule — with one carve-out for the `--json` payload:

1. **The payload's field set and the meaning of its counts may change within a
   `1.x` line.** What a surfacer looks at is an ongoing judgement about what
   reads as a gap — a population boundary, a ground for excluding an entry, a
   caveat about what could not be read — and freezing today's answer to `2.0`
   would mean either never improving it or bumping the major to do so.
2. **What is guaranteed is that the payload stays self-describing.** Every
   boundary the run applied is reported in the payload itself (for instance
   `scope`), so a consumer reads the run's own account of what it checked rather
   than assuming last release's rule. A count never silently changes meaning
   while keeping its name: a ground that changes gets a new name.
3. **It applies to these commands' `--json` payloads only** — not to their
   existence, their flags, or their exit codes, which stay under the rules
   above.

A consumer that needs a frozen shape should read the store through
**`@basou/sdk`** and apply its own rule.

### The Stop hook's review reminder: the flag is guaranteed, when it is given may improve

`basou hook stop --require-review` adds a reminder to what the Stop hook tells
the agent at the end of a turn: that the session shipped code without recording
a review. `basou hook install --require-review` registered that form until
`1.11.0`; from then on it passes the flag to the hooks of the [next
section](#reminders-that-hold-no-turn-when-one-is-given-may-improve), or to this
one with `--block`. Deciding that a session owes one is an ongoing judgement, as
what reads as a gap is to an [advisory
surfacer](#advisory-surfacers-the-command-is-guaranteed-the-payload-evolves) —
which commands count as shipping work, which file edits count toward the
threshold `--min-edits` sets, which part of the session is read, whether a ship
already reminded about is reminded about again, and what counts as a review
having been recorded — and freezing today's answer to `2.0` would mean either
never improving it or bumping the major to do so. **When the reminder is given
may change within a `1.x` line,** in either direction: a change may give it
where today's rule does not, or stop giving it where today's rule does.

1. **The gate stays opt-in.** Without `--require-review` the hook gives no
   review reminder.
2. **It is only about the session's own shipping.** It is given only when the
   session itself shipped work.
3. **It holds the agent only under `--block`, and never twice in a row.** It is
   given in the one message the hook returns for a turn, so it holds the agent
   in its turn only when the hook runs with `--block`. It is never given while
   the agent is continuing because a Stop hook held it (`stop_hook_active` in
   the hook's input), so it never holds the agent twice in a row. It never
   changes the hook's exit code.
4. **The changelog lists each change to when it is given.** The reminder does
   not say which rule decided it, so the changelog is the only place that says
   it may come, or not, because the rule changed rather than the work.
5. **It applies to when the review reminder is given only** — not to the
   command, its flags or its exit code, which stay under the rules above, and
   not to anything else the hook does. `--min-edits` stays the threshold the
   reminder applies; what is counted against it for the reminder is part of
   when the reminder is given. What the reminder says is prose, which [is not
   guaranteed](#what-is-not-guaranteed); this section is about whether it is
   given.

<a id="reminders-to-a-codex-session-no-turn-is-held-when-one-is-given-may-improve"></a>

### Reminders that hold no turn: when one is given may improve

From `1.10.0` in a Codex session, and from `1.11.0` in a Claude Code session,
`basou hook stop --notice` shows the user one line when a turn ends with
something not recorded, and `basou hook user-prompt-submit` hands the agent the
reminder with the next message. From `1.11.0`, `basou hook post-tool-use` hands
a Claude Code session the reminder beside a tool's result, while the agent is
still working, and from `1.13.0`, with `--codex`, a Codex session. Which work
owes a reminder, in which directories, what counts as new work since the last
one, which turns show the line, and which part of the session is read are the
same kind of judgement as the [review
reminder](#the-stop-hooks-review-reminder-the-flag-is-guaranteed-when-it-is-given-may-improve)'s,
and **may change within a `1.x` line** in either direction. For the review
reminder that `--require-review` adds to any of them, the section above holds,
except its item 3: that one is about the Stop hook that speaks to the agent,
and item 1 here takes its place. What bounds these:

1. **None holds the agent or the user.** `basou hook stop --notice` never
   holds a turn and tells the agent nothing. `basou hook user-prompt-submit` and
   `basou hook post-tool-use` only add context: neither blocks or alters the
   message, the tool call or its result.
2. **`basou hook stop` without `--notice` keeps its meaning.** `basou hook stop
   --block` holds the turn with the reminder, and with neither flag the hook
   hands a Claude Code session the same text as advice, after which Claude Code
   has the agent write one more message.
3. **What `basou hook install codex --stop` registers never holds a turn, from
   `1.10.0` on.** `1.8.0` and `1.9.0` documented and registered the form that
   does. `1.10.0` replaced it, once, because a held turn put the answer the user
   had asked for out of sight. A later minor may register another form only if it
   reminds the same sessions and keeps item 1. The PostToolUse hook that reaches
   more sessions is registered only with `--while-working`, and `--stop` alone
   never registers it. `--block` given with target
   `codex` stays accepted, exits 0 and changes nothing that is registered. A hook
   already registered is not rewritten until install is run again, which leaves
   one Stop hook of basou's.
4. **What `basou hook install` registers for Claude Code never has the agent go
   on after a turn has ended, from `1.11.0` on, unless it is given `--block`.**
   Until then it registered `basou hook stop` with neither flag, after which
   Claude Code has the agent write one more message. `1.11.0` changed what the
   command registers, once: the desktop app leaves a turn's last message in
   view, so the answer the user had asked for was folded away above one about
   recording. The command, its flags and its exit codes are what they were.
   Which hooks it registers, and which sessions they remind, may change at a
   later minor within this item and item 1. A hook already registered is not
   rewritten until install is run again.
5. **What install writes into a settings file is for basou to read.** A flag it
   passes there that the command's `--help` does not list (`--ship-by`) is not
   part of the guaranteed CLI surface, and what it does may change at a minor. A
   `1.x` release goes on accepting it, so that a hook already registered runs.
6. **The changelog lists each change** to when a reminder or the line is given,
   and to what install registers.
7. **Of these hooks, only `basou hook post-tool-use --codex` makes a record, and
   only one a command asked for.** Registering the hook (`--while-working`) is
   what allows this: without it nothing is written, and no command prints a
   record for it. With it, when Codex's sandbox refuses the write of `basou
   note`, `basou decision capture`, `basou review record`, `basou task new` or
   `basou task status`, the command prints the record for the hook and exits
   with an error, as a refused write always did. The hook writes it as the
   command would have: at most once for each time the command was run, only from
   the output of the call that ran it and where that call ran no other program
   that could have printed the line, and only to the registered workspace of the
   folder the session is in, where that workspace declares the folder. It
   records nothing by its own judgement. That the agent is told what became of a
   record is not guaranteed, since Codex may end the hook first. How the two
   hand the record over (the line that opens with `[basou:handoff]`) is between
   basou's own builds and may change at any release, as may the other text of
   that error; a build that does not know the form of a line writes nothing for
   it.

### Observed files: six properties are guaranteed, the attribution may improve

For an imported session, part of `session.yaml`'s `related_files` is observed
from git rather than read from the transcript ([schemas
§5.2](schemas.md#52-notes)). Deciding which of a repository's commits are the
session's own is an ongoing judgement that rests on how git records its
operations: which reflogs are read, which of git's reflog messages count as a
commit being created, the cases in which no limit is applied, and the limits
§5.2 lists. **That attribution may change within a `1.x` line.**

1. **What is guaranteed is the six properties §5.2 lists** — five things the
   observed files never contain and one thing they always do — and a change to
   the attribution keeps all six.
2. **A change to the attribution is listed in the changelog.** The stored list
   does not record which release derived it, so the changelog is the only
   place that says a list may differ because the rule changed rather than the
   work.
3. **It applies to the observed half of `related_files` only** — not to the
   paths taken from the transcript's own tool calls, not to `file_changed`
   events, and not to any other field of `session.yaml`.

### SDK errors: the class is the contract, the message is not

Every error class `@basou/sdk` defines extends `BasouSdkError`, and today each
of them is a refusal: an ambiguous id prefix, a path with no usable workspace,
or a directory of the store the SDK does not read through. What a caller can
rely on is what it reads off such an error: **its class**, tested with
`instanceof`; **its `name`**, the name of the class as the SDK exports it,
which the SDK sets from a string so that a build that renames classes does not
change it; **the fields the class documents** (`.root`, `.input`); and **which
reads throw it, and when**, as the class and `Workspace` document it. Every
other failure propagates from `@basou/core` or its dependencies as it is — a
malformed record, a record a newer basou wrote, an I/O failure — and its class
and message are not covered.

The classes are nominal to TypeScript. Only an instance of a class or of one
of its subclasses is assignable where the class is typed — not a sibling, a
parent, a plain `Error` or an object literal of the same shape — so a field
added to a class is additive like any other new field. Two installed copies of
`@basou/sdk` at different versions therefore have distinct error types, as
their classes are already distinct at runtime: an error from one copy is not an
`instanceof` the other's class. A library that takes or returns SDK errors
should declare `@basou/sdk` as a peer dependency, so that it shares the
application's copy.

Four things about an SDK error are not guaranteed, and may change within a
`1.x` line:

1. **The message.** It is written for a person to read and may be reworded at
   any release. A `StoreUnsafeError`'s message is the one `@basou/core` gives,
   and core is not a guaranteed surface. Tell errors apart by class and by
   documented field, never by matching the message.
2. **The constructors.** An SDK error is for the SDK to throw and a caller to
   catch; constructing one is not covered. A constructor may gain a required
   parameter — when a class gains a field the SDK fills, for instance — and a
   test that stands in for the SDK by constructing its errors has to follow
   that change. Code that holds a class only to test `instanceof` against it
   should type it by what it constructs, as `abstract new (...args: never) =>
   StoreUnsafeError`, rather than as `typeof StoreUnsafeError`, which also
   names the constructor's parameters.
3. **The `cause`.** When an SDK error carries the error it was made from, that
   is on `cause`, for diagnosis. Whether there is one, and what it is, may
   change: the SDK may come to detect a condition itself rather than retype
   core's error.
4. **Extending a class.** A consumer's subclass of an SDK error class is not
   covered: a field the SDK adds can collide with one the subclass declares,
   and the subclass calls a constructor that is not guaranteed.

**The errors may grow.** Within a `1.x` line:

1. **A failure that propagates today may come to have an SDK class** of its
   own, extending `BasouSdkError` — a record a newer basou wrote, for
   instance.
2. **A condition may come to throw a subclass of the class it throws today**,
   for part of that condition — a `.basou/` that is a symlink, apart from one
   that is missing, for instance.
3. **A store the SDK comes to read gets a `StoreUnsafeError` subclass of its
   own**, and a read may begin to throw for a store it did not read before.
4. **A read may come to refuse, or to stop following, an entry it reads
   through today** when the entry is in a form basou never creates: a symlink
   under `.basou/` outside a view placed there, something other than a
   directory where basou makes a directory, or something other than a file
   where a file belongs (an approval file that is a directory, for instance)
   ([workspace](workspace.md#the-stores-directories-are-not-followed)). A
   refused directory of a store throws that store's `StoreUnsafeError`. An
   entry that is not followed is treated as a session entry that is not a
   directory is today: it is left out of a list and looked up as `null`, and
   a prefix it shares with a record is ambiguous, so a prefix lookup of that
   record throws `AmbiguousIdError`. Where a record has two entries, as an
   approval has a pending and a resolved file, the one that is not followed
   is passed over and the record is read from the other.

The carve-out is bounded by three things:

1. **Nothing changes on a layout basou creates.** Items 1 and 2 only retype an
   error a call already throws. Items 3 and 4 apply only to a layout basou
   never creates: on a workspace basou laid out, a read does not begin to
   throw a `StoreUnsafeError`, and does not begin to leave an entry out.
2. **A new class is nominal from its first release.** It extends the class
   whose condition it divides, `StoreUnsafeError` for a store, or
   `BasouSdkError`; it carries a brand of its own, so that no class it does
   not extend is assignable to it; and its `name` is its class's name, set
   from a string.
3. **The changelog lists each change**, and the class and `Workspace`
   documentation list which reads throw which class.

A consumer handles the classes it knows and keeps a branch for the rest.
`instanceof` keeps matching a subclass added later, so catching
`StoreUnsafeError` handles every store's refusal, including a store added
later; a switch on `name` does not, so it needs a default branch, for a class
it does not know and for a subclass of one it does.

### SDK diagnostics: the shape is the contract, the message is not

A read passes some things over rather than failing, and reports them to the
`onDiagnostic` callback given to `openWorkspace`, as a `WorkspaceDiagnostic`.
Three things about a diagnostic are guaranteed within a `1.x` line:

1. **Its shape.** `message` is a string, and `id`, when present, is the id of
   the session, task or approval the diagnostic concerns — not an event's id.
2. **It changes nothing about the read.** A read returns what it would return
   without `onDiagnostic`, and throws only where it would throw without it.
   A callback that throws is outside this guarantee.
3. **The entries a read does not follow are reported**: an approval file, a
   `session.yaml` or an `events.jsonl` that is a symlink or not a regular
   file, as [workspace](workspace.md#the-stores-directories-are-not-followed)
   and [workspace](workspace.md#a-sessions-files-are-not-followed) say of each
   read.

Two things are not guaranteed, and may change within a `1.x` line:

1. **The message's wording**, including the line number some messages carry.
   It is written for a person to read. Do not tell diagnostics apart by it.
2. **Any other condition a read reports, and how many times and in what
   order it reports one.** A read may come to report a condition it passes
   over without a word today, stop reporting one, or report one more or fewer
   times or in another order; the changelog lists each such change.

A diagnostic does not mean that a record was dropped. A line that is read and
returned may be reported too — an event at `0.2.0` or above whose
`duration_ms` is `0`, for instance — in the same shape as a line that is
dropped, and there is no way yet to tell the two apart. Nor does the absence
of diagnostics promise that everything was read. A diagnostic may gain fields
within a `1.x` line, which is additive. A diagnostic a consumer constructs is
not covered.

### The progress board: every version is read, and what may grow

`basou board` was experimental from `0.65.0` until `1.1.0` promoted it.
What is guaranteed is what [board.md](board.md) describes of `board.yaml`
of `board_version` 1, 2, 3 and 4; of the input `basou board record` reads; of
the records it writes and has written (`record_version` 1, 2 and 3); and of
the output of `basou board measure --json` and `basou board record --json`.
What an observation's value is, board.md defines and this guarantees; the
commands `basou board guide` prints to make one, and their limits (how many
items a listing reads, how long a request may take), are not, and change
only within that definition. Not covered either: what these commands print
without `--json`, what `basou board guide` and `basou board init` print, the
words of a refusal, the strings a `--json` output holds for a person to read
(a `not_found` entry's `reason`, and the `detail` and `why` under `axis`),
how the digest is computed from what it covers, and the board page of
`basou view`.

Within `1.x`:

1. **Every version is read, with the meaning it was written with.** A
   `board.yaml` of any `board_version`, and a record of any
   `record_version`, that a `1.x` release has read is still read. A record
   is never rewritten.
2. **A new key or kind of `board.yaml`, or a new value of a key that
   enumerates its values (`kind`, `pick`, `of`, `on_missing`, `status`),
   comes with a new `board_version`**, which an earlier basou does not
   read. A board keeps its version until it uses what only a later one
   reads, and a basou that does not read a version refuses the board naming
   it, rather than reporting a key it does not know as a mistake.
3. **A record, and each `--json` output, may gain fields without its
   version moving.** A reader passes over a field it does not know, as
   basou's do. A built-in section added this way counts as its method
   raised from none (5): it fires the axis review's trigger (e) once on
   every board, and the changelog says so. Whatever a release adds or
   raises, every value the digest covers, `complete` and `not_found`
   included, is one that two measurements of the same board by the same
   basou on the same day agree on, so `basou board record` never comes to
   refuse a judgement only because of what was added.
4. **Some values may grow:** a cell's `state`; an axis review's `triggers`,
   and the `trigger` under `axis.reasons` and `axis.unjudged`; a
   component's `kinds`; a milestone's `state` and a condition's `state` in
   the record's `course` (from basou 1.6.0); and what a later
   `board_version` adds (2) — its
   number, the values of its keys, and the values a new kind gives, which a
   record's `declaration` and `measure` then hold. A value never changes
   meaning: board.md says what each one means, and from which release.
   `integrity.by_status` gains keys as `basou verify` gains statuses, and
   `review_gaps.by_verdict` gains or loses keys as `basou review-gaps`
   changes its verdicts, with the `review_gaps` method rising when it does.
   A consumer keeps a branch for a value it does not know. A basou that
   does not know a value draws it as it is written, and counts it as
   neither reaching a stage nor leaving one behind. Every other enumeration
   of these shapes is fixed. A `not_found` entry's `at`, and an `at` under
   `diff`, name a place rather than a value of an enumeration: a field added
   (3) gives places of its own.
5. **A built-in section's method rises whenever a value of the section
   would be computed another way for the same input**, a fix included. Its
   number under `methods` moves, `diff` marks the section's values
   `method_changed`, and the changelog says what changed. It applies to the
   sections `methods` names, and to a `trail_count` measure, which counts
   as the `trail` section does; never to what any other declared measure or
   an observation gives, and never to a field's name, its type or what its
   null means.
6. **What `basou board record` refuses as naming another workspace may
   change with the rule it is judged by.** It refuses only an input that
   names another workspace `~/.basou/portfolio.yaml` registers, and says
   where, never which.
7. **`basou board measure` exits non-zero when something was not
   measured**, so a field added (3) or a method raised (5) can move a
   board's measurement across zero, either way, and what `basou board
   record` comes to refuse (6) moves an invocation from `0` to non-zero.
   The changelog says when a release does either.
8. **`basou board record` refuses, from `1.12.0`, a repository that declares
   `push_to` and is not known to push there**, or whose `records/` is in a git
   repository inside it that is not ([board.md](board.md)). Only a
   manifest that declares `push_to` can meet it, so an invocation that succeeded
   before goes on succeeding until someone writes the key.
9. **What basou never creates in a board's `records/`** — anything there
   but regular files — may come to be refused or passed over, under the
   bounds of [A layout basou never creates may come to be
   refused](#a-layout-basou-never-creates-may-come-to-be-refused).

Anything else that would change these shapes — a field renamed, retyped,
made nullable or removed, a value given another meaning, a value taken out
of the digest or one put into it that two measurements on the same day may
disagree on, an input refused that was accepted — waits for `2.0`.

### Node.js: a minor drops a release line only past its end-of-life

Every published package names the Node.js releases it admits in
`engines.node`: `basou`, `@basou/cli` and `@basou/sdk`, and `@basou/core`,
which the others depend on, directly or through `@basou/cli`, and which names
the same range. A **release line** is a
major version of Node.js, and the phases named here are those of the [Node.js
release schedule](https://github.com/nodejs/release#release-schedule). A `1.x`
release **covers** a line when, on the day it is published, the line has
entered its Current phase and not reached its end-of-life, and `engines.node`
admits the line's latest release. A line in its Alpha phase is not covered,
even where `engines.node` admits its prereleases.

1. **A release runs on the latest release of each line it covers**, as of the
   day it is published. A published release is never changed: when a later
   Node.js release of a line it covers breaks it, the fix ships in a later
   `1.x` release, which may be a patch.
2. **A minor covers every line the release before it covered, until that line
   reaches its end-of-life.** Once a line has, a minor may stop admitting it.
   Dropping a line before its end-of-life waits for `2.0`.
3. **A minor may require a later release of a line it keeps covering, once
   that release is six months old.** The release it requires was published at
   least six months before the minor is. Each line may have a lowest release
   of its own, as in `^22.20.0 || >=24.8.0`.
4. **A patch never narrows what `engines.node` admits.** A release that
   narrows it says so in the changelog, naming the range it now requires.

## What is *not* guaranteed

- **`@basou/core` is published on npm but is not a semver-guaranteed API.**
  Core exists so the CLI and SDK can build on it and so advanced consumers can
  embed basou, but the bulk of its exports are CLI-internal planning helpers
  (for example the archive, gitignore, and retrofit planners) that would become
  a permanent constraint if frozen. Depend on **`@basou/sdk`** for a stable
  read API. A named subset of core may be promoted to the guaranteed surface in
  a future release; until then, treat core as internal.
- **The CLI's human-facing *prose* is presentation, not contract.** The
  orientation narrative, nudges, and other rendered prose may be refined at any
  time — do not scrape it. Machine consumers have three covered read paths
  instead: **`@basou/sdk`**, the **`--json`** output of the commands that
  offer it, other than the experimental commands below, and a progress
  board's **records** (part of the guaranteed surfaces above).
- **Experimental commands are outside every guarantee in this document, except
  the ones stated here.** Each row of the table below names a top-level
  command. It and every subcommand under it, including one added later, are
  experimental; a subcommand or flag added to a command that is not in the
  table is guaranteed from its first release. An experimental command may
  change its flags, its output and input shapes, and the files it reads or
  writes, or disappear, at any release. This overrides the [deprecation
  policy](#deprecation-policy). What still holds:
    - Its exit codes follow the rule stated for experimental commands under
      [exit codes](#exit-codes-zero-is-success-and-a-failures-value-may-be-refined),
      which replaces the allocation for them.
    - The [invariants](#invariants-that-hold-regardless-of-version).
    - It may read the `.basou/` store but writes nothing under `.basou/`.
    - Only an invocation of a listed command is exempt. A guaranteed command
      keeps every guarantee whatever an experimental command has written: it
      does not fail, exit differently, or change a documented `--json` shape
      because such a file exists, is missing or has changed shape. It may show
      what one wrote only in prose or on a `basou view` page.

  A command can be experimental only from the release that introduces it; an
  existing command is never moved onto this list. Promotion is one-way: a
  command leaves the list in a minor release, and from that release the
  normal rules apply to it, together with the files and shapes the promoting
  release names as guaranteed; anything it does not name stays outside every
  guarantee. A listed command may instead be removed at any release, and its
  row with it. Removal is not promotion, and a name that returns later is a
  new command. `--help` marks each of these commands `[experimental]`; the
  table, not the mark, is what decides. No command is experimental now.
  `basou board` was, from `0.65.0` until `1.1.0` promoted it.

  | Command | Experimental since |
  |---|---|

- **The form of the workspace registry (`~/.basou/portfolio.yaml`).** This
  document names the file, and [the CLI
  specification](cli-commands.md#registering-a-workspace) describes it, but
  keys may be added to it and its layout rewritten. A program reads it with
  `basou portfolio --json`.
- **`basou view`'s HTTP routes and pages are a local UI, not an API.** Read the
  trail through `@basou/sdk` or the `--json` output of a command that is not
  experimental instead.

## On-disk format versioning

Each durable file carries a `schema_version` (the manifest additionally records
a `basou_version`). This tracks the **on-disk format major**, which is
**decoupled from the npm / product version**:

- Shipping product `1.0.0` does **not** bump the format major. The format major
  stays at `0`. Seeing `schema_version: 0.x` on a `1.0`+ install is therefore
  expected and does not mean the format is unstable.
- A MINOR bump within format major 0 can still be breaking, and one has
  happened: `0.2.0` made `command_executed.duration_ms` nullable (see
  [schemas §7.3](schemas.md#73-extension-rules-additive-by-default-breaking-changes-are-gated)).
  So `0.x` does **not** by itself mean "nothing incompatible has changed since
  `0.1`". Read the minor. More such minors may follow within a `1.x` line of
  the product, under the bounds in [The on-disk format may make its gated
  changes at a minor](#the-on-disk-format-may-make-its-gated-changes-at-a-minor).
- basou reads **format major 0**: it accepts any `0.x.y` `schema_version` and
  **gates** a higher / unknown major (`1.x.y`+) with an explicit "upgrade basou"
  error rather than a cryptic field-level parse failure. That gate is
  major-only, so it does not catch a breaking MINOR: a basou at 0.41.0 or
  earlier rejects a `0.2.0` event with a null `duration_ms` and drops the line,
  losing the whole event rather than reporting an upgrade. Hosts that share a
  store through `~/.basou/hosts.yaml` should therefore be upgraded together.
  The manifest, task and approval records are loose objects that keep unknown
  fields when basou rewrites them, so a newer minor's additive fields survive
  that (`basou init --force` replaces the manifest rather than rewriting it).
  `session.yaml` is a loose object too, except `integrity`, which rejects a key
  it does not know and so makes the whole session unreadable. Adding a key to
  it therefore moves the session's `schema_version` (schemas §7.3), and a
  `basou verify` from `0.57.0` on reports such a session `unsupported` rather
  than tampered (`0.56.0` and earlier report it tampered). An imported
  session's `session.yaml` is rebuilt from its source whenever the source
  grows, keeping only `task_id` and `summary`, so a field a newer minor added
  does not survive a re-import.
  Events keep an unknown field only inside `approval_requested.action`, which
  passes it through. At the top level, a few event variants are intentionally
  strict and reject a line carrying a key they do not know, and every other
  variant accepts the line but drops the unknown field from what it reads —
  and a re-import writes the events it keeps from what it read. So forward
  tolerance *within* major 0 is a design goal, not a per-record guarantee.
- The published JSON Schemas for the durable formats carry the matching
  `pattern` (`^0\.\d+\.\d+$`) in place of an exact `const`, so a cross-language
  validator enforces the same major. (Cache schemas keep an exact `const` — see
  below.)

This gate behavior is itself part of the frozen format contract. It was put in
place before `1.0`, in `0.31.0`, because a forward-compatible acceptor cannot
be added after the version is pinned to an exact literal — an old reader would
already reject anything it had not seen.

**Migration machinery is deliberately deferred.** Only the *gate* is frozen now;
the transform that would carry an old format major forward to a new one is
future work, to be introduced when the format first changes incompatibly.

**Caches are exempt.** Derived cache files are pinned to an exact literal version
and rebuilt on mismatch, so they are not part of the forward-compatible durable
contract.

## Deprecation policy

Within a `1.x` line a command or flag that becomes obsolete **stays**: it is
still accepted and still does what it did, because removing it, or changing
what it means, waits for the next major. It is not turned into a no-op
either: ignoring a flag changes what it means. Being deprecated changes no
other rule in this document: what a command or flag is guaranteed to do, and
what the sections above let a release change about it, are the same as before
it was marked. A release may mark it deprecated — in its `--help`, and with a
warning on stderr when it is used — and the changelog says so when it does.
The warning is prose on stderr: the exit code and what the command writes to
stdout are unchanged, so a consumer should judge a command by those and not
by whether stderr is empty. The next major may then remove it. None of this
paragraph applies to the experimental commands listed under [What is *not*
guaranteed](#what-is-not-guaranteed).

Before `1.0` the rule was looser. From `0.31.0` the CLI surface of the `0.x`
line was treated as frozen, and a flag that became obsolete was **kept as a
deprecated no-op** (still accepted, printing a warning that it was now
ignored) rather than removed, so that an existing script that passed the flag
kept working instead of erroring on an unknown option. Deprecated no-op flags
were removed at `1.0`.

> Example: `basou init --repo-url` became a no-op in `0.31.0`, when
> `project.repository_url` was removed from the manifest (a value nothing read
> and that drifted silently). The flag was accepted and ignored through `0.x`,
> and `1.0.0` removed it: passing it is now an unknown-option error. It is the
> only flag that took this path.

The same policy covers a field that becomes **required** on a documented JSON
input shape. Within a `1.x` line that is a breaking change and waits for
`2.0`; the path below is how it is introduced at a major, and how it was
introduced before `1.0`. It is warned about for at least one release first —
the item is
still accepted and still written, and the full text of the eventual error goes
to stderr — before omitting it becomes an error. The warning release is a
chance to be told, not a guarantee of being told: a producer that upgrades
straight past it, or that never reads stderr, meets the error without having
seen the warning. So a producer should keep its input until the command exits
`0`. That rule rests only on the exit-code guarantee above, and so it holds
whether or not a warning ever reached the producer. A non-zero exit does not by
itself say that nothing was written.

> Example: `"kind"` on `basou decision capture`. It was optional, and omitting
> it filed an unfinished direction as a settled decision, which never enters the
> open-track list: the next decision takes its place, instead of it being held
> until closed — a failure with no symptom. `0.47.0` warned on every omission
> and still wrote the item; from `0.48.0`, released the next day, it is an
> error, and omitting it on ANY item refuses the whole batch. Through the
> warning release an explicit `"kind"` was carried onto the event, so an item
> written WITHOUT a declared vessel stays
> distinguishable from one written with it. Events recorded before `0.47`
> predate that distinction: an absent `kind` there means only that nothing was
> recorded, not that nothing was declared.

Refusing the whole batch, rather than writing the valid items and reporting the
rejected indices, is what keeps the success line honest: a partial write reports
success while holding fewer items than the caller handed over, which is the same
shape of silent miscount the requirement was introduced to remove. It also keeps
the rule consistent with every other validation this command performs — a
malformed field has always refused the batch. Every refusal ends by naming the
number of items NOT written, so it can never be read as a partial success, and a
missing `"kind"` names the offending indices — up to ten, with any remainder
collapsed into a stated count.

A field that becomes required on one command does not oblige every command that
writes the same event to grow the same requirement. `decision_recorded` has
three writers — the transcript importer, `basou decision capture` and `basou
decision record` — and only `capture` reads a JSON input shape. `record`'s
vessel is the `--track` flag, which has no way to state "explicitly not a
track"; the importer declares no vessel at all and cannot be given one. The
requirement therefore lands on the input shape. `record` instead names the
vessel it used on its receipt, which needs no new flag on a surface this line
treats as frozen.

Since this policy was adopted (`0.31.0`), a flag has also kept what it
accepts, with one exception: `-` as the file of an input-file flag, refused
before `1.0` so that `1.0` would not freeze it as a file name in the way of
the [reservation](#a-value-a-flag-refuses). Four flags read it as a file named
`-` until the release after `0.68.4`: `--file` on `basou decision capture`,
`basou review record` and `basou note`, and `--from` on `basou session
import`. It was refused outright, with no warning release. A warning release
exists so that a caller does not lose input it cannot easily make again; here
the input is a file, which stays on disk and is read as `./-`, as the refusal
says. No other value was refused this way before `1.0`.

After `1.0`, removing or changing the meaning of any guaranteed-surface element
requires a major bump; additions within a line remain backward-compatible.

## Invariants that hold regardless of version

These are properties of the design, not of any particular release, and are not
expected to change across major versions:

- **Local-first and zero-network** — the workspace trail lives under `.basou/`
  next to your code; optional integrations may also write user-level files
  (`~/.claude/`, `~/.codex/`), and a command may write files beside a file of
  yours that it reads, never under `.basou/` and only where this document says
  it does (`basou board record` writes a `records/` directory beside its
  `board.yaml`); those files are not part of the trail, though they may hold
  what the trail holds. The operator's list of workspaces,
  `~/.basou/portfolio.yaml`, in the home directory and in no workspace's
  `.basou/`, holds paths and labels, nothing of the trail; basou writes it only
  in a command whose purpose is to change it. Everything stays on-machine —
  nothing is sent off-machine.
- **Adopt, not rip** — adoption is non-destructive and reversible, and the
  adoption / wiring generators (`sync`, `adopt`, gitignore, symlinks) are
  dry-run-by-default.
- **Runtime does not depend on an LLM** — triggering and derivation use
  deterministic proxies only.
