# Basou

> A harness for steering AI coding agents.

AI coding agents do the typing now. Basou is the harness you steer them
from: a **declarative workspace** you drive each project from, an
**orientation layer** that carries your intent across sessions, and a
replayable, local-first trail of what the agents actually did — all kept
in plain files next to your code.

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![npm version](https://img.shields.io/npm/v/@basou/cli.svg)](https://www.npmjs.com/package/@basou/cli)
[![Node](https://img.shields.io/badge/node-%3E%3D22.12-339933.svg)](#installation)

Basou is local-first and zero-network: it reads the agent logs already on
your machine and writes its trail only into a `.basou/` directory beside your
repo (`basou board record` also writes records, which are not part of the
trail, beside the board's `board.yaml`). Nothing leaves your machine.

## Why Basou?

When an agent writes most of the code, the scarce thing is no longer typing
— it's **control**: keeping a human in the saddle, steering each project the
same way every time, and not losing the *why* between sessions. The answers
to "what does this code do?" already live in the code; a read-only assistant
can reconstruct them. What no after-the-fact reader can recover is the live
context around a decision — the intent, the road not taken, what you were in
the middle of. That has to be captured at the moment, and it has to survive
the gap to the next session.

Basou is built around those two needs. It is **not** a dashboard you watch
or an audit log you file away — it is the tack you actually hold while you
work.

## The two foundations

### 🐎 The saddle — a declarative workspace

Declare each repo once — its visibility, its language, where its agent
instructions live — in a single manifest, and `basou project` derives the
rest: the capture `source_roots`, the `AGENTS.md` / `CLAUDE.md` / Copilot
instruction-file wiring, the `.gitignore` entries that keep private
canonicals out of public history, and the combined workspace view. You edit
the declaration; Basou maintains the plumbing.

The lifecycle is covered end to end and every generator is **dry-run by
default** (`--apply` to write), additive, and non-destructive:

- `basou project new` / `derive` — scaffold and materialize a project's
  wiring from the declaration.
- `basou project adopt` / `check` / `sync` — bootstrap a roster from an
  existing layout and keep capture aligned with it.
- `basou project preset` / `symlinks` / `gitignore` / `workspace` —
  generate each piece of the instruction-file topology.
- `basou project archive` / `rename` / `retrofit` / `teardown` — evolve or
  unwind a repo's place in the project without hand-editing symlinks.

**Instruction files: `hub` or `self`.** Each repo declares where its
canonical `AGENTS.md` lives, via `instructions:` on its manifest entry:

- **`hub`** (the default) — Basou's native hub-and-spoke topology. The
  canonical `AGENTS.md` lives once in the project anchor and each repo
  carries gitignored symlinks to it, so a private planning canonical is
  edited in one place and never committed to a public repo's history.
- **`self`** — the escape hatch for a repo that wants to own its
  instructions in its own git history (the common case for a public OSS
  repo): the canonical `AGENTS.md` is a regular committed file in the repo,
  with `CLAUDE.md` / Copilot as committed spoke symlinks to it, and Basou
  stays hands-off about its content.

`hub` is the default and the recommended path; `self` exists so adopting
Basou never forces a repo to give up owning its own `AGENTS.md`. Omitting
`instructions:` keeps the `hub` behavior unchanged.

### 🪢 The reins — orientation that carries intent

`basou orient` tells you where the work stands and what to do next —
drawing on the trail, not on your memory. `basou decision capture` and
`basou note` record the *why* and the next step at the moment you make
them, so intent survives the gap between sessions instead of being
re-derived from scratch each time you sit back down.

- `basou orient` — the resume view: latest decisions, open tracks, the
  recorded next step, and whether your trail is stale.
- `basou decision capture` / `basou note` — record a decision (with its
  rationale and rejected alternatives) or the terminal next step.
- `basou handoff generate` — writes `.basou/handoff.md`, whose distinguishing
  content is the **complete roster of every session**, with label, status and
  time. `orient` shows only the newest few, so this is what to open when the
  question is *which session did what, and when*. Consult the roster; do not
  read the file through — on a workspace with a thousand sessions the roster is
  96% of about 300 KB. (For a machine, `basou report generate --json` carries
  the same sessions structured.)
- `basou hook install codex` — hand a Codex session (CLI, desktop app, IDE)
  the position of the workspace it was opened in, at session start. The hook
  computes the position from that session's own directory, hands over only that
  of workspaces you have registered in `~/.basou/portfolio.yaml`, withholds the
  lines of a position that name another registered workspace (saying how many,
  not which), and stores nothing — so one registration serves every workspace
  and no workspace's position reaches a session that is not its own. The check
  matches names; it is not a containment boundary.

Capture is deterministic and does not depend on a runtime LLM — an agent
hands Basou structured decisions and Basou writes them; the trail is yours,
verifiable, and offline.

## Underneath: a replayable provenance trail

Both foundations rest on a simple, inspectable substrate that lives next to
your code:

- **JSONL as the source of truth.** Every observable event — a command run,
  a file changed, a decision recorded, an approval resolved — is appended to
  `.basou/sessions/<session_id>/events.jsonl`, hash-chained and verifiable
  with `basou verify`.
- **Markdown as the human view.** `.basou/handoff.md` and
  `.basou/decisions.md` are regenerated from the event log (and may be
  hand-edited); review them in any editor or in a PR.
- **Tasks as the goal unit.** A task can span many sessions; its `task.md`
  snapshot stays in sync with the event log.

Capturing the trail is decoupled from the agent's internal formats:

- **Live-wrap** records a session as it happens. `basou run claude-code`
  wraps the process so the surrounding session is recorded without Basou
  knowing anything Anthropic-internal. (More live-run adapters, e.g.
  OpenCode, are on the roadmap.)
- **Native-log import** covers tools after the fact, across sibling repos:
  `basou import claude-code` and `basou import codex` derive sessions from
  each tool's own logs.
- **A local cockpit** keeps it current and browsable: `basou refresh` (and
  `basou refresh --watch`) imports logs and regenerates the Markdown in one
  step; `basou view` opens a localhost-only, no-auth web UI bound to
  127.0.0.1 — a convenience over the CLI and Markdown, never exposed beyond
  your machine.

Also available: `basou stats` for per-session and aggregate activity, the
read-only `@basou/sdk` for reading a workspace's provenance
programmatically, and JSON Schemas (shipped in `@basou/core`) for every
on-disk `.basou/` format. See [CHANGELOG.md](CHANGELOG.md) for the full
per-release breakdown.

## Quickstart (5 minutes)

```bash
# 1. Install the CLI from npm (see Installation below for the from-source path)
npm install -g @basou/cli

# 2. Initialize a workspace at the root of any Git repo
cd /path/to/your/project
basou init

# 3. Record a task + a session note
basou task new --title "Refactor login form"
basou session note --body "Started exploring auth.ts"

# 4. Regenerate the human-readable summary (fine to `cat` on day one; once the
#    session roster grows, read the sections above it instead)
basou handoff generate
head -40 .basou/handoff.md

# 5. Or skip the per-command typing: import the project's native agent logs
#    and regenerate handoff + decisions in one step, then browse it all in a
#    local web UI (localhost only, no authentication)
basou refresh
basou view

# 6. Have Codex load the position at the start of every session (one-time;
#    Codex asks you to review and trust the new hook once)
basou hook install codex
```

For a step-by-step walkthrough with failure modes and sample output, see
[basou.dev/quickstart/](https://basou.dev/quickstart/). For the underlying
data model, see [docs/spec/](docs/spec/).

## Status & stability

Basou is **open source and local-first**, maintained by a single author who
runs it daily across their own projects. `1.0` is the release aimed at **broad
adoption** — a version external maintainers and teams can rely on — without
giving up the local-first, zero-network design.

What that means for you:

- **The `basou` CLI, the `@basou/sdk` read API and the on-disk `.basou/`
  formats follow semantic versioning from `1.0.0`, and so, from `1.1.0`, do a
  progress board's files (its `board.yaml` and the records `basou board
  record` writes beside it).** Within `1.x` they change only additively, with
  the exceptions that [docs/spec/compatibility.md](docs/spec/compatibility.md)
  states and bounds. A command may also write files beside one of yours that
  it reads, never under `.basou/` and only where that document says it does:
  today a board's records, which are not part of the trail, though they may
  hold what the trail holds. Any command it
  [lists](docs/spec/compatibility.md#what-is-not-guaranteed) as experimental
  (none today) is outside the guarantee. Internal `@basou/core` APIs may still
  change between minor releases.
- **The on-disk `.basou/` formats are versioned** and ship JSON Schemas. The
  format version is separate from the product version: a `1.x` install reads
  and writes `schema_version: 0.x` files, and that is expected.
- **Adopting is low-risk and reversible**: the trail lives in a `.basou/`
  directory next to your code, nothing is sent off-machine, and the
  generators are dry-run-by-default and non-destructive.

For the precise semver contract — which surfaces are guaranteed, how the
on-disk format is versioned, and the deprecation policy — see
[docs/spec/compatibility.md](docs/spec/compatibility.md).

Issues and contributions are welcome.

## Packages

| Package       | Description                                                | Status           |
| ------------- | ---------------------------------------------------------- | ---------------- |
| `@basou/cli`  | The `basou` command-line tool                              | Published on npm |
| `@basou/core` | Core library: sessions, events, approvals, git capability | Published on npm |
| `@basou/sdk`  | Read-only SDK for reading a workspace's provenance         | Published on npm |

## Installation

### From npm (recommended)

Requires Node.js >= 22.12.0.

```bash
npm install -g @basou/cli

# Verify
basou --version
```

See [basou.dev/installation/](https://basou.dev/installation/) for upgrade and
troubleshooting notes.

### From source

Build from `main` to track changes ahead of the published releases.

Requirements:

- Node.js 22.18 or later on the 22 line, 24.11 or later on 24, or 26 or
  later (what the build tool needs; the built packages run on 22.12.0 or
  later)
- pnpm >= 8.15.0
- Git

```bash
git clone https://github.com/basou-dev/basou.git
cd basou
pnpm install
pnpm -r build
pnpm --filter @basou/cli link --global

# Verify
basou --version
```

## Development

```bash
pnpm install
pnpm typecheck
pnpm lint
pnpm test          # full unit + integration suite
pnpm -r build
```

## Project Structure

```text
basou/
├── packages/
│   ├── core/    # @basou/core — provenance primitives
│   ├── cli/     # @basou/cli  — `basou` command
│   └── sdk/     # @basou/sdk  — read-only provenance SDK
├── docs/
│   ├── quickstart.md   # Redirect stub → basou.dev/quickstart/
│   └── spec/           # workspace layout, schemas, CLI surface, ...
├── apps/        # Reserved for future GUI / desktop apps
├── CHANGELOG.md
└── README.md
```

## License

Apache 2.0 — see [LICENSE](LICENSE). Copyright Basou Project Contributors.

## Links

- Documentation: https://basou.dev/getting-started/
- Website:       https://basou.dev
- GitHub:        https://github.com/basou-dev/basou
- npm:           https://www.npmjs.com/org/basou
```
