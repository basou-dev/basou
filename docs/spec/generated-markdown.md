# Generated Markdown: handoff.md, decisions.md, report, and orientation

This document specifies the human-facing Markdown artifacts basou generates by
reading provenance. They fall into two categories:

- **Living generated artifacts** — `handoff.md` and `decisions.md`. basou owns a
  marker-delimited region inside a file that is committed and re-generated in
  place; human-authored notes outside the markers are preserved.
- **Snapshot export** — `basou report generate`. A point-in-time document with
  **no markers**: it is printed to stdout (or written to a `--out` path) as a
  whole, and is never partially re-generated. See §10.6.
- **Transient current-position view** — `.basou/orientation.md`, written by
  `basou orient`. A markerless, **gitignored** snapshot of the workspace's
  current position; the whole file is overwritten on every run (no hand-edited
  region to preserve) and it is also printed to stdout. See §10.7.

All four share the same surface convention: an English document title, a
`> Generated at <iso>` line, and localized `##` section headings (see the view
language rule below).

## §10.0 Generated-content language ("the workspace speaks the anchor's language")

The tool-generated chrome of all four views — section headings, labels, and
verdict prose — is localized per workspace, resolved from the manifest roster:

- The view language follows the **anchor repo** — the `repos[]` entry whose
  `path` is `.` (the planning/trail home the views live in). This is a
  deliberate, documented coupling between the anchor's declared audience and
  the views' audience; other repos' languages do not participate.
- `language: ja` on the anchor renders Japanese chrome; `en` renders English.
- `en+ja` resolves to **English**: a generated view has exactly one chrome
  language, and English is the shared floor of a bilingual audience.
- When no roster, no anchor entry, or no `language` is declared — or the
  manifest is missing or unreadable — the fallback is **English**, silently:
  rendering never fails or warns over language resolution.
- The line `basou hook stop --notice` shows the user follows the same rule, in a
  workspace registered in `~/.basou/portfolio.yaml`; in a Claude Code session
  anywhere else it is in English.

Only the tool-generated strings are localized. User data — decision titles,
notes, session labels, file paths — is never translated, whatever language it
is written in. It is shown as recorded, except for a character that would act
rather than read or that a reader cannot see: a C0 or C1 control, DEL, the line
and paragraph separators U+2028 / U+2029, a bidirectional control
(U+202A-U+202E, U+2066-U+2069), a zero-width or direction mark (U+200B-U+200F,
U+061C), the word joiner and invisible operators (U+2060-U+2065), the byte
order mark U+FEFF, and a surrogate not in a pair. Each is shown as a visible
escape (`\x1b`, `\u200b`). A field shown on one line (a heading, a title, a
label, a table cell, a line of the orientation) first has its white space --
line breaks, tabs, U+2028 / U+2029, a byte order mark -- collapsed into single
spaces, as before. A file path and a decision's void reason are not collapsed:
a line break in them is shown as `\n` (collapsing `a\nb.txt` would name
`a b.txt`, another file). In `decisions.md` a decision's rationale,
alternatives and rejected reason keep their line feeds and tabs; in
`handoff.md` and the orientation a track's rationale is collapsed onto one
line and shortened. The record keeps the text as it was given; only what is
shown changes. The terminal output of basou's commands and the `basou view`
page show the same characters as escapes. There is no environment-variable or
CLI-flag override: `handoff.md` / `decisions.md` are committed team artifacts, so their
language is a project declaration (the manifest), not a caller preference.

The rendered prose itself (headings, wording) is presentation, not contract —
see `compatibility.md`. The templates below show the English chrome.

### Instruction files (preset block, view block, anchor starter)

The same declaration-driven rule extends to the GENERATED INSTRUCTION FILES
(`basou project preset` / `derive` / `retrofit` / anchor seeding), with one
refinement: a repo's preset block lives inside that repo's own instruction
file, so its content language follows the **repo's own** declared `language`
(`ja` renders Japanese; `en`, `en+ja`, or an undeclared language render
English — silently, like the views). Workspace-level instruction artifacts —
the view's generated AGENTS.md block and the anchor's create-only starter —
follow the **anchor entry's** language, mirroring the views' rule.

## §10.1 Living-artifact policy (handoff.md, decisions.md)

- **Generated**: basou produces them by reading events.jsonl.
- **Manually appendable**: humans may add supplementary notes.
- **Regeneration behavior**: the generated region is refreshed; manually
  appended content is preserved.
- **Commit recommendation**: yes, these are intended for commit.

This marker policy does **not** apply to `basou report generate`, which is a
markerless snapshot (§10.6).

## §10.2 Marker convention

basou recognizes a generated region only when the boundary markers appear
on their own lines:

```markdown
<!-- BASOU:GENERATED:START -->
(generated region; replaced on regeneration)
<!-- BASOU:GENERATED:END -->

(content outside the markers is human-authored; preserved across regenerations)
```

Strict line-level matching of the markers is mandated by the spec: the
markers are only recognized at the start of a line, and trailing annotation
text on the marker line is accepted to support legacy variants.

## §10.3 handoff.md template

```markdown
<!-- BASOU:GENERATED:START -->
# Handoff

> Generated at 2026-05-04T15:30:00+09:00 from ses_01HX...A..ses_01HX...C

## Current state

- Last session: ses_01HX...C (completed)
- Last task: task_01HX_lp_form (in_progress)

## Recently changed files

- src/components/ContactForm.tsx
- src/styles/contact.css

## Latest decision

- Adopted zod for ContactForm validation [decision_01HX...]

## Open tracks (shown until closed)

- Decide whether contact drafts expire [decision_01HX...]
  - Why: Drafts pile up after a week; the client has not said whether old ones may be deleted.

When finished, close it with `basou decision void <decision_id>`.

## Unresolved items

- 1 pending approvals

## Files to read next

- .basou/decisions.md
- src/components/ContactForm.tsx

## Work to do next

- Finalize the post-submission UI flow (planned) [task_01HX...]

## Sessions

| short_id | status | started_at | label |
|---|---|---|---|
| 01HX...C | completed | 2026-05-04T12:00:00+09:00 | lp form |
<!-- BASOU:GENERATED:END -->

<!-- Below: human-authored notes -->

## Notes

Meeting with the client tomorrow morning about the redirect destination.
```

**Open tracks.** A decision recorded with `kind: "track"` is an unfinished
direction that a person still has to settle. Until a `decision_voided` event
closes it, it is listed under `## Open tracks (shown until closed)`, which
comes right after the latest decision, newest first. Each entry gives the
track's title and its full decision id (`basou decision void` takes only a
full id), and, when one was recorded, its rationale under it on one line,
shortened to 240 code units. At most ten are listed; the rest are counted on one line
(`- ... +N more (see decisions.md)`). The section ends with the line that says
how to close a track, and is left out when no track is open. A track is a
decision, so it can also be the latest decision.

## §10.4 decisions.md template

`decisions.md` carries rich fields per decision: `rationale`,
`alternatives`, `rejected_reason`, `linked_events`, and `linked_files`.
These fields originate from `decision_recorded` events.

```markdown
<!-- BASOU:GENERATED:START -->
# Decisions

> Generated at 2026-05-04T15:30:00+09:00

## ~~decision_01HX...: Hand-written validation~~ [VOIDED]

- ⚠ VOIDED: zod covers the same cases, superseded by decision_01HX...
- date: 2026-05-03
- session: 01HX...
- decision: write the validation by hand
- rationale: no new dependency

## decision_01HX...: Decide whether contact drafts expire [TRACK]

- date: 2026-05-03
- kind: track (stays in orient/handoff until closed)
- session: 01HX...
- decision: decide whether contact drafts expire
- rationale: drafts pile up after a week; the client has not said whether old ones may be deleted

## decision_01HX...: ContactForm validation

- date: 2026-05-04
- session: 01HX...
- decision: adopt zod
- rationale: integrates with the TypeScript type system; error messages are easy to customize
- alternatives: yup, joi, hand-written validation
- rejected_reason: yup's TypeScript integration is weak; joi is overkill; hand-written is maintenance-heavy
- linked_events: evt_01HX..., evt_01HX...
- linked_files: src/components/ContactForm.tsx
<!-- BASOU:GENERATED:END -->

<!-- Below: human-authored notes -->
```

A decision recorded with `kind: "track"` carries `[TRACK]` after its heading
and, while it is open, a `kind: track` line saying it stays in the
orientation and `handoff.md` until closed. A voided decision keeps its entry
(§10.5): its heading is struck through and marked `[VOIDED]` (a voided track
keeps `[TRACK]` after that, without the `kind` line), and its first line says
it was voided, followed by the void's reason and the decision that superseded
it when the void recorded them.

## §10.5 decisions.md generation principle

**Only entries that originate from `decision_recorded` events make
it into decisions.md.**

- basou does not infer "decisions" from raw AI output or git diffs.
- Only entries the user explicitly records via `basou decision record` (or
  equivalent) are considered. The events.jsonl history remains the source
  of truth; `decisions.md` is a UX-only projection of the rich fields
  attached to each `decision_recorded` event.
- AI-assisted decision extraction is reconsidered for a future release.
- A track (`kind: "track"`) is a `decision_recorded` event too.
- Voiding a decision does not remove it. A `decision_voided` event marks the
  entry it targets, and `decisions.md` keeps the entry, struck through, as
  events.jsonl keeps both events (§10.4).

This follows basou's principle that an evidence trail must carry human
intent.

## §10.6 report (snapshot export)

`basou report generate` produces a neutral, point-in-time **work report**: a
human-readable explanation of the work captured in a workspace — how much, what
was decided / approved / undertaken, which files changed, and whether the local
provenance is internally consistent. It is a *snapshot export*, not a living
artifact: markerless, never partially re-generated. It is the external-explanation
sibling of `handoff.md` (which hands work *forward*) and of `basou stats` (raw
internal analytics).

**Positioning.** The report is a "explain your own work" export you may choose to
share — deliberately NOT an audit, billing, or compliance product. Its language
stays neutral: the word "billable" never appears, and the integrity section
states internal hash-chain consistency only, never a third-party cryptographic
proof.

**Output.** stdout by default; `--out <path>` writes the markdown to a file (with
a one-line confirmation on stderr); `--json` emits a curated structured shape on
stdout (JSON-only, pipe-safe). `--title <text>` adds a subject line. A successful
render always exits 0 — integrity verdicts inside the report are informational and
never fail the command (unlike `basou verify`).

**Sections** (in order): `## Summary`, `## Work volume` (volume + time),
`## Decisions`, `## Approvals`, `## Tasks`, `## Changed files`, `## Sessions`,
`## Integrity` (localized per §10.0). The markdown caps long lists with a `... +N more` line; the `--json`
shape always carries the full set. Changed files union only **non-import** sessions
(matching handoff), so cross-workspace round-trip imports do not dominate.

```markdown
# Report — Client X

> Generated at 2026-05-09T03:00:00.000Z (2026-05-04..2026-05-08)

## Summary

- Sessions: 12 (completed 9, failed 1, imported 2)
- Active time 6h 12m, 412,300 output tokens

## Work volume

- Output tokens: 412,300
- Actions: 84 commands, 37 files, 9 decisions
- Active time: 6h 12m  (union; idle gaps > 5m excluded; tz UTC)
- Span: 31h 40m  (total elapsed)

## Integrity

Provenance internally tamper-checked: 10 verified, 2 unchained, 0 empty, 0 incomplete, 0 in_progress, 0 tampered (of 12 sessions).

This reflects internal consistency of the local event-log hash chain — not a third-party cryptographic proof.
```

## §10.7 orientation (transient current-position view)

`basou orient` produces `.basou/orientation.md`: a point-in-time **current
position** view for a supervisor who has delegated execution to AI agents and
needs to re-orient — *where am I now, what is in flight, where am I heading, is
this current*. It composes the existing read primitives only and adds no new
persisted schema.

**Transient, not living.** Unlike `handoff.md` / `decisions.md` it carries **no
markers** and is **gitignored**: the whole file is overwritten on every run
(there is no hand-edited region to preserve), so it is a re-derivable cache of
the current position rather than a committed artifact. `basou orient` also prints
the body to stdout (the primary surface); `--quiet` writes the file only.

**Stdout withholds, the file does not.** What `basou orient` prints, like what
the session-start hook prints, has the lines that name another registered
workspace withheld: each run of them is replaced by one line saying how many,
and a line under the generated line says how many in all (cli-commands.md,
`basou hook session-start`). Stdout is mostly read by an agent in a session,
and the whole position now fits in what a session takes in. The file keeps
every line, and stderr gives its path and the line numbers, so the operator can
find the record that carries the name. With no registry to check against,
stdout is the body as the file holds it.

**A filtered view of the files, not a complete one.** The recent-files line and
the recent-activity digest omit **per-session scratch paths** — a path under a
temp root whose directory name is a working directory an agent tool encoded
into one segment. Such a path is a temp file that outlives nothing and can
crowd out every real file in the line. The count that was left out is printed
with the line, because the session label carries a file count minted at import
over the unfiltered set. The same omission applies to `handoff.md`'s recently
changed files. **The trail is complete**: `basou session show`, `basou session
list` and `basou report` report every recorded path, and nothing is removed
from `session.yaml`. Note this matters beyond presentation now that basou's own
foreign-workspace check scans the rendered position text (§10.7 is an input to
that gate, not only a human surface).

**Runs no import.** `basou orient` reflects already-captured state and never
triggers an import, so the freshness section is an honest staleness signal rather
than an always-"just now" no-op (run `basou refresh` to re-import — which also
regenerates `orientation.md`).

**Structured facts over prose.** The value is the structured state an LLM cannot
reliably derive from raw transcripts: the pending-approval list (risk / action /
reason, not just a count), suspect sessions, in-flight task linkage, and capture
freshness / coverage.

**Positioning.** It shows product state, blockers, freshness, confidence, and
next intent only. It MUST NOT show per-agent scorecards, productivity
comparisons, or utilization — orientation is self-orientation about your own
product, not surveillance of the fleet.

**Sections** (in order): `## Where you are now`, `## Recent direction (last N
sessions)`, `## What is in flight` (structured facts), `## Where you are
heading`, `## Is this current` (capture freshness / coverage) — localized per
§10.0.

**Codex sessions no workspace imports.** `## Is this current` says, under its
verdict, how many Codex sessions of the last seven days started near a basou
workspace and match no registered workspace's source roots, when there are any
([what counts](cli-commands.md#153-portfolio-mode-cross-workspace-orientation)).
It is about the whole machine, not this workspace. `basou orient` and the
SessionStart hook show it; the file as `basou refresh` writes it does not.

**Repositories that may push elsewhere.** `## Where you are now` ends, when
there are any, with how many of the workspace's repositories may push elsewhere
than their `push_to` says: those that would, one whose `push_to` basou cannot
read, and one git failed on ([schemas
§4.3](schemas.md#43-where-a-repository-is-pushed-push_to)). The line holds a
number and no name or place, so it is never withheld; `basou project check`
names them. git runs only for a repository that declares `push_to`. `basou
orient`, the SessionStart hook and the file `basou refresh` writes all show it.

**Open tracks lead the forward section.** `## Where you are heading` opens
with `### Open tracks (shown until closed) (N)` when any track is open. The
tracks are chosen and ordered as in `handoff.md` (§10.3), newest first; when
other hosts are joined through `~/.basou/hosts.yaml`, their open tracks are
listed too, each marked ` @<host>`, which `handoff.md` does not do. Each entry
gives the title, the full decision id and the age, and, when one was
recorded, the rationale under it on one line, shortened to 240 code units.
The tracks past the tenth, or that do not fit the section's share, are
counted on one line (`- ... +N more (see decisions.md)`), and a closing line
says how to close a track and that it is listed on every run until it is.
The recorded next step, when there is one, and the rest of the section
follow.

**Budgeted.** The body, as the file holds it (trailing newline included) when
rendered without `--verbose`, is at most **8,000 UTF-16 code units** — a
JavaScript string's `length` — and therefore at most 24,000 UTF-8 bytes, since
one code unit is at most three bytes. The reason is delivery: a session-start
hook hands this text to an agent session -- with the lines that name another
registered workspace withheld (below), which keeps it within 9,200 code units
-- and Claude Code was observed to pass a hook's output whole only up to
10,000 code units, saving anything longer to a file and passing the session
just its opening lines. The budget sits under that observed limit with room to
spare, because the limit is internal to the tool and can move.

- **Planned tasks are counted, not listed.** The tasks heading counts the tasks
  in progress and the planned ones (`### In-flight tasks (in_progress N,
  planned M)`) and lists only those in progress; the forward section says how
  many tasks are planned and that `basou task list --status planned` lists
  them.
- **Each section has a share** of the budget. It fits its open-ended lists
  (paths, recent sessions, tasks in progress, pending approvals, suspect
  sessions, open tracks, host names) into the share in a fixed order: each list
  stops at its first entry that does not fit and says how many it left out,
  and the next list takes what room is left. An unused share is not lent to
  another section. The lines a section always carries —
  headings and counts, the latest session and decision with their notes, the
  newest recent session, the recorded next step, the freshness verdict — are
  kept whatever the share, but for one: in "Is this current", the note that
  freshness is judged on this host only is left out when it does not fit beside
  the count of recent Codex sessions no workspace imports. In English that is
  when the verdict is that the capture is current, or that sessions need a
  re-import; in Japanese both always fit. The `> hosts:` line at the top still
  names the hosts merged in, and a verdict that calls the capture current says
  "on this host".
- **Recorded texts are cut to a length**: session labels, decision, track and
  task titles, and an approval's kind and reason to 200 code units; host labels
  to 40; the recorded next step in the forward section to 1,000. A list shows
  at most ten entries before saying how many more.
- The in-flight count that `basou orient --quiet` and `basou refresh` print
  (and `refresh --json` carries as `orientation.inFlightTaskCount`) still adds
  planned and in-progress tasks together.
- `--verbose` telemetry is outside the budget, in the file as on stdout; the
  hook does not ask for it.

## §10.8 Which artifact answers which question

Four artifacts are generated from the same event log, and they are not nested —
each carries something the others do not, and `handoff.md` is the one with no
route pointing at it. `orient` names `decisions.md` in its own output; the
SessionStart hook delivers orientation; nothing names `handoff.md`. It was
therefore possible to read its first screen, take it for a restatement of
`orient`, and never reach what makes it worth opening.

| question | artifact | how it is reached |
|---|---|---|
| where does the work stand, what is next | `orientation.md` (§10.7) | `basou orient`; a SessionStart hook can deliver it |
| why was this decided, and what was rejected | `decisions.md` (§10.4) | `basou decisions generate`; `orient` links to it |
| **which session did what, and when — every session** | **`handoff.md` (§10.3)** | **`basou handoff generate`; opened by hand** |
| what happened over a period, for someone outside | report (§10.6) | `basou report generate` |

What distinguishes `handoff.md` is the **complete** session roster. Other
artifacts carry a slice of the same material: `orient` shows the newest few
sessions as recent direction, the report's markdown shows the newest 30 (§10.6),
`basou session list` prints the same table, and `report generate --json` carries
every session structured — **which is the better source when a machine is
reading**. `handoff.md` is the one that renders them all as a document.

Measured on a workspace with 1,057 sessions, in bytes throughout: the file is
299,489 B, the roster 288,269 B (96.3%), and everything above it 11,220 B
(11.0 KB).

Two consequences follow, and both are deliberate:

- **It is a reference, not a briefing.** Instructing an agent to read
  `handoff.md` at session start would spend a context window on a roster it
  almost never needs. Point at the section, not the file.
- **`orient` does not absorb it.** The roster cannot go into an artifact that is
  injected at session start, and of the seven sections above it, six restate
  material `orient` already carries or counts — only "Files to read next" is
  unique to it. ("Work to do next" lists every planned and in-progress task;
  `orient` lists the tasks in progress and counts the planned ones, to stay
  within its budget, §10.7.) The two are kept separate because their delivery
  differs, not because their content was split arbitrarily.
