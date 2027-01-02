# CLI command catalog

basou's command surface is organized into a few top-level command groups. The
**authoritative, always-current flag-level reference** is generated from the
CLI itself and published at <https://basou.dev/commands/reference/>; you can
also read it locally with `basou <command> --help`. This document gives the
conceptual map and records what is intentionally deferred.

## §15.1 Top-level command groups

```text
# Workspace
basou init                  # create a .basou/ workspace at the Git repo root
basou status                # show the current workspace status
basou stats                 # report how much the AI worked (volume + time proxies)

# Sessions and execution
basou exec <command> [args...]   # run a command and record it as a session
basou run claude-code [args...]  # run an AI tool through basou as a tracked session
basou session ...                # inspect sessions (list / show / note / import / rechain)
basou import claude-code|codex   # import provenance from a tool's native logs
basou refresh                    # import all adapters + regenerate handoff/decisions
basou verify                     # check the tamper-evidence hash chain of session event logs
basou view                       # open a local web UI to browse provenance
                                 #   (--portfolio / --workspace: several workspaces at once)
basou portfolio                  # list the workspaces registered in ~/.basou/portfolio.yaml
basou portfolio add | remove     # register one / take one off

# Tasks
basou task ...              # purpose units spanning sessions (new / list / show /
                            #   status / reconcile / refresh-linkage / edit /
                            #   delete / archive)

# Decisions and approvals
basou decision record      # record a human-authored decision as an event
                           #   (see also `basou decision gaps` below)
basou approval ...         # manage approval requests (list / show / approve / reject)

# Generated artifacts
basou handoff generate     # generate or inspect .basou/handoff.md
basou decisions generate   # generate or inspect .basou/decisions.md
basou report generate      # generate a work report (stdout / --out / --json)
basou orient               # show the current position (also writes .basou/orientation.md)

# Read-only advisory surfacers (they list; they never enforce or write)
basou review-gaps          # units of work committed with no bound cross-model review trail
basou decision gaps        # open decisions that no task carries

# Hooks (handlers an AI tool runs at its own lifecycle points)
basou hook install [claude|codex]    # register the Claude Code PostToolUse,
                                     #   UserPromptSubmit, Stop and SessionStart hooks
                                     #   (default) or the Codex SessionStart hook (with
                                     #   --stop, its Stop and UserPromptSubmit hooks
                                     #   too; with --while-working besides, its
                                     #   PostToolUse hook), once, in the tool's user config
basou hook status [claude|codex]     # is it registered (codex: and has Codex trusted it yet)
basou hook uninstall [claude|codex]
basou hook stop | session-start | user-prompt-submit | post-tool-use
                                     # the handlers themselves — the tool invokes them, not you

# Progress board (guaranteed from 1.1.0, see compatibility.md; the shapes it
#   reads and writes are in board.md)
basou board measure        # measure what a board.yaml declares (writes nothing, sends nothing)
basou board record         # measure again and record a judgement of the board, beside its board.yaml
basou board guide          # print the steps an agent follows to judge and record the board (writes nothing)
basou board init           # print a board.yaml to start a board from (writes nothing)

# User-global context faces (files every project's AI tool auto-loads)
basou protocol sync | list | unsync [claude|codex]
                           # render the standing protocols into ~/.claude/CLAUDE.md
                           #   (default) or ~/.codex/AGENTS.md; list reports both
basou channel clear codex  # remove an orientation block an older basou left in ~/.codex/AGENTS.md
```

For exact flags, subcommands, and arguments, see the generated reference linked
above — it is regenerated from the CLI on every release, so it never drifts from
the implementation.

### Which workspace a command works on

A command that reads or writes a workspace's store — `orient`, `refresh`,
`note`, `decision`, `task`, `status`, the hooks, and the rest — resolves the
directory it runs in to a workspace, the same way for every one of them:

1. **Inside a git working tree**, the toplevel. When the toplevel holds no
   `.basou/` and the manifest of a workspace registered in
   `~/.basou/portfolio.yaml` declares it in `import.source_roots`, the
   command works on that workspace instead: a member repo resolves to its
   planning master. Two registered workspaces that declare it are an error.
2. **Outside git** (where git finds no repository), **a workspace view** — a
   directory whose links name exactly one repository with a `.basou/` —
   resolves to that repository.
3. **Outside git and not a view, a declared directory** resolves to the
   registered workspace whose own manifest declares it as a source root
   (from `1.9.0`), when all of this holds: exactly one registered workspace
   declares it, that workspace's `.basou/` and manifest are not links, every
   registered workspace's manifest that is present can be read, the directory
   is not the root directory `/`, the home directory or a folder above it, it
   holds no other registered workspace (an entry with a `.basou/` of its own)
   and no source root another registered workspace declares, and the
   workspace or a member repository it declares (a declared source root that
   is the top folder of a git repository) is directly inside it. That is the
   folder that holds a workspace's repositories, declared so the sessions
   started in it are imported; the declaration now also decides where a
   command or a hook run there goes, and the hooks record what they observe in
   that workspace's store. A directory outside git below a declared one does
   not resolve, and a view takes precedence over a declaration.

A command other than the hooks says on stderr where a view, a member or a
declared directory resolved. A directory that a readable manifest of a
registered workspace declares, and that does not resolve, gets a message
saying so instead of the advice to run `git init`, and `basou view --portfolio
--check` notes why it does not resolve. `basou init`, `exec`, `run` and
`project new` work in the repository they run in and never resolve elsewhere;
outside git they say what the directory is (a view, a declared directory, one
directly holding a workspace's repository) rather than advise `git init`
there. The other commands do not advise it either in a directory that directly
holds a workspace's repository, and say how the operator declares it. How far this resolution may
change within `1.x` is in
[compatibility](compatibility.md#a-directory-outside-git-may-come-to-resolve-to-a-registered-workspace).

### User-global context faces (`~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`)

Two files an AI tool auto-loads at startup are **user-global**: they are read
for **every** project on the machine, not just the workspace that wrote them.
Whatever is in them is in the context of the next Codex / Claude Code session
of any other workspace, including one whose work must never mix with this
one's. basou therefore writes one kind of content to them, and only when the
operator syncs it: the operator's declared **standing protocols** (the
BASOU:PROTOCOLS block). Protocols are operator-authored and global by design;
keep workspace-specific facts — names, paths, positions — out of them, because
every workspace's sessions read them.

- `~/.claude/CLAUDE.md` — `basou protocol sync` (the tool `claude`, the
  default) renders the block here.
- `~/.codex/AGENTS.md` — `basou protocol sync codex` renders the same block
  here, and nothing else. Codex reads this file at the start of every session.
  It refuses when `~/.codex` does not exist. Codex reads
  `AGENTS.override.md` from the same folder instead of `AGENTS.md` when the
  override holds text (an empty or blank one is passed over); while it does,
  a Codex session does not read the block at its start (a running one is still
  handed an update), and `protocol list` says so. No
  workspace's position is written here: until 0.39 `basou refresh` and `basou
  run codex` could render the workspace's orientation there (opt-in via the
  now-retired `channels.codex`), which put one workspace's position in every
  other workspace's Codex. `basou channel clear codex` removes a block an older
  basou left there, writing no `.basou-bak` (the block is being removed because
  it should not be on the machine). The two blocks have different markers
  (BASOU:ORIENTATION, BASOU:PROTOCOLS), so `channel clear` leaves the protocols
  block as it is, and `hook install codex` and `hook status codex` do not take
  it for a leftover.

`sync`, `list` and `unsync` take the tool as a positional argument (`claude`
or `codex`). `--target <path>` replaces the chosen tool's file for tests; it
does not choose the tool.

**Reaching a session that is already running.** The protocol block is read at
SESSION START, so a protocol updated while a session runs never reaches that
session: the agent goes on following the text it read at the start, which is
not disobedience — the new text simply never arrived. No SessionStart hook can
close this, because it fires at the one moment the copy is already fresh. The
UserPromptSubmit hook does: `basou hook user-prompt-submit`, which `basou hook
install` registers, hands a running session, with the next message, the
protocols when they changed after it started. A Stop hook in a form that speaks
to the agent (`basou hook stop` without `--notice`) does too, when the turn
ends. A Codex session is handed what was synced into `~/.codex/AGENTS.md`, the
file it read at its start, once `basou hook install codex --stop` has registered
the Codex UserPromptSubmit hook (see below).

It delivers the protocol TEXT, not a pointer to it. basou is a read-only reader
and cannot observe whether an agent re-read a file, so a "go re-read this"
notice would leave the deciding step outside anything basou can see; carrying
the text makes the delivery and the reading one act. It does not make the
ADOPTION observable — nothing would — but it removes the step that was
avoidably invisible. And it sends the COMPLETE current set rather than a diff,
which is what lets the message say truthfully that it supersedes the copy read
at start, including a protocol that has been withdrawn.

How it knows: `protocol sync` records inside the block when the rendered
protocol text last changed — a timestamp and a digest, with nothing the
operator wrote on that line. A block whose stamp is newer than the session's
start is newer than the copy that session holds. The timestamp is carried
forward whenever the rendered text is unchanged, so a sync that changes nothing
writes the same bytes and still reports "already up to date", and upgrading
from a basou that wrote no stamp announces nothing to the sessions running at
that moment.

It reads the rendered block and nothing else — not the protocols config, not
the source files. So an edit the operator has NOT synced cannot reach a
session: unpublished text is not in the block. Nor can an edit made inside the
block by hand: the hook hands no session a block whose text does not match its
stamp (see below). A block written by an older basou carries no stamp, and
nothing is claimed about it until the next sync.
Delivery happens once per block STATE, not once per session: the hook finds its
own earlier delivery in the transcript, where the tool records a hook's output
(Codex records it in the rollout as a message), so a second update in one
session — usually the correction of the first — still lands, and nothing new is
written to disk.

**An edit made inside the block.** `protocol sync` regenerates everything
between the markers and `protocol unsync` removes it, so an edit made inside
the block by hand is lost by either. The stamp tells such an edit apart. Its
digest is taken of the protocol text as it reads back from the block -- line
ends as LF, without the blank lines that open it or the whitespace that ends
it -- so the text of a block nobody touched always matches it, whatever the
line ends of the sources. When the text no longer matches, the block differs
from what basou last wrote. When basou cannot tell -- the stamp line is
missing, or is not exactly what basou writes (words added to it, or a stamp
that does not parse), or the block holds lines above it that basou does not
write -- it treats the block as one that may hold such an edit, and says it
"edited" only when it knows.

A sync or an unsync that would discard such text keeps the block as it was --
the text between the markers, the markers excluded -- in
`<file>.basou-edited-<digest>` beside the file (`~/.claude/CLAUDE.md.basou-edited-<digest>`,
or `~/.codex/AGENTS.md.basou-edited-<digest>`), where `<digest>`
is 16 lowercase hex digits of the SHA-256 of that text, before it writes
anything. The same text is kept once; a different text gets a file of its own;
no file is overwritten, and a different file already at the name stops the
command before it writes. The copy carries the file's permission bits. A sync
that would lose nothing (the sources render the edited text, say) keeps
nothing. The command then says on stderr where the copy is and when it was
kept, and to put the change in the source file and sync again; it still writes,
and its exit code is what it was. `protocol sync --dry-run` says when a sync
would discard such an edit. While any such copy exists (a regular file under
that name pattern), `protocol list` and every `protocol sync` name it and when
it was kept, until the operator removes it.

A sync that discards an edit dates the stamp now, even when the synced text is
the text the stamp described. A session that started after the edit read the
edited text at its start, and this hands it the synced set once.

**What `protocol list` reports.** Besides the declared protocols, read-only and
exiting as it always has, for each file it reports on: with no tool named, both
-- Claude Code's, then Codex's, each of whose lines starts with `Codex` but
the indented details under its block line; with a tool, or
with `--target` alone (Claude Code's file, as before), that one. A Codex file
that cannot be read is said to be so, and the listing goes on.

- whether the block is installed, not installed, or its markers are malformed
  (sync and unsync refuse a malformed pair until it is fixed or removed);
- when its text last changed, and the token a delivery of that text carries
  (`basou:protocol-updated:<digest>`) -- or, for a block without a readable
  stamp, that running sessions are not handed an update until the next sync;
- that an empty block has nothing to hand;
- whether the text is what basou last wrote, and whether a sync or an unsync
  would discard it;
- whether the sources render the block's text. When they do not, a sync would
  change it, and until then that change reaches no session. A source that does
  not exist, cannot be read, or holds a marker line is reported as not
  compared;
- which hook hands a running session an update: basou's UserPromptSubmit hook in
  `~/.claude/settings.json`, or a Stop hook in a form that speaks to the agent,
  read as `basou hook status` reads them. Without either, running sessions are
  never handed one;
- for Codex, whether the hook that hands a session an update is registered in
  `~/.codex/hooks.json` (basou's UserPromptSubmit hook or, where Codex does not
  run that one, a Stop hook in the `--block` form) and whether Codex trusts it, read
  as `basou hook status codex` reads them, and whether `AGENTS.override.md`
  beside the file holds text, so that Codex reads it instead;
- each kept copy of an edited block, and when it was kept.

What list cannot show is what depends on a session -- when it started, whether
the file changed after that, and whether that session was already handed this
text. The hook judges those on each turn.

A block stamped by a basou before this digest rule took the digest of the text
as written. That is the same digest for rendered text with LF line ends that
opens and ends with a non-blank line. It differs when a source has CRLF line
ends, when an untitled first source is empty or opens with a blank line (a
line holding only a BOM counts as blank), or when the last declared source is
empty or whitespace-only. Such a block is still recognized as untouched; the
first sync after upgrading moves its digest to the new rule and dates it now,
so running sessions are handed the set once.

**How a position reaches Codex instead: the SessionStart hook.** `basou hook
install codex` registers, once, in the user-global `~/.codex/hooks.json`, a
SessionStart hook that runs `basou hook session-start`. Codex runs it when a
session starts and hands it the session's `cwd` on stdin; basou resolves the
workspace from that `cwd` as [any command does](#which-workspace-a-command-works-on)
(a member repo to its planning master, a view to its master, a declared
directory outside git to the workspace that declares it) and prints the workspace's position — the same text as `basou orient`
— which Codex adds to **that session's** context as developer text. The
position is computed at that moment and stored nowhere: a Codex opened in
another workspace gets that workspace's position, and one opened outside any
registered workspace (or before the desktop app has bound a folder, when `cwd`
is `/`) gets none. One hook, every workspace, no shared file. It works in the
Codex CLI, the desktop app, and the IDE extension, which share the hooks
system.

The hook hands over the position only of a workspace **registered in
`~/.basou/portfolio.yaml`** (the resolved root must be a registered path; a member repo resolves to its
planning master first, and a declared directory outside git to the workspace
that declares it). That file is the operator's allowlist and nothing in a
repository can add to it, so nothing recorded in a cloned repository that
happens to carry a committed `.basou/` is handed over — without the gate, a
user-global hook would render any repository's store, and a checked-in "next
step" would arrive as developer context. Register a new workspace with [`basou
portfolio add`](#registering-a-workspace) before expecting the hook to hand
over its position. Printing the position writes nothing: unlike `basou orient`, the hook
does not refresh `.basou/orientation.md`.

In the cases below, where it hands over no position, the hook prints **one
fixed notice** saying so (from `1.9.0`; before, it was silent):

| The session was opened in | What the notice says |
|---|---|
| a workspace that is not registered | it is not, and registering it is the operator's decision |
| a linked git worktree with a `.basou/` | sessions in a worktree are handed nothing; one in the main checkout is handed the position when the workspace is registered |
| a source root of a registered workspace that holds a `.basou/` of its own | that store is not handed over |
| a declared directory outside git that does not resolve ([why](#which-workspace-a-command-works-on)) | basou does not settle on one workspace there |
| a directory outside git (not the home directory or a folder above it) that no registered workspace basou can read declares, directly holding a workspace's repository | how the operator includes the sessions opened there |
| anywhere but `/`, a directory that does not exist and the OS temporary directory, while `~/.basou/portfolio.yaml` is there but cannot be read (a link to a file that does not exist counts as no registry) | it could not be read |

The notices begin with `[basou]` and hold no path of a workspace, no name and
no recorded text, so a repository cannot change a word of one, and none gives a
command that registers a workspace. Those that leave the operator something to
decide (the first, the fourth and the fifth) ask the session to tell them. For
an unregistered workspace only the presence of its `.basou/` is looked at.

The hook prints nothing at `/`, in a directory that does not exist, under the
OS temporary directory (unless registered), and, unless the registry cannot be
read, in a directory basou does not reach. Its silence does not mean that nothing is recorded: it is also silent
where it cannot tell which workspace a repository belongs to (a member two
registered workspaces declare, a view linking two), in a worktree without a
`.basou/`, in a registered repository whose `.basou/` is gone, and when a
position cannot be rendered or filtered. The other hooks give none of these
notices.

Lines of the position that **name another registered workspace** — a recorded
path under one, a captured decision that mentions one — are **withheld** from
what the hook prints. Each run of adjacent withheld lines is replaced by one
line saying how many (`- (withheld: 2 lines)`, indented as the first of them),
and a line under the generated line says how many were withheld in all and that
the session should tell the operator rather than go and read them. Neither
names the workspace or the text that matched. A line is judged by the recorded
texts it was made from, whole — a title cut short can keep only the start of a
name — and then by the line as written. Two lines are basou's own words around a
date or a number and are never withheld: the progress board's, and the count of
[recent Codex sessions near a workspace](#153-portfolio-mode-cross-workspace-orientation).
`basou orient` prints the same withheld
form on stdout; `.basou/orientation.md` keeps every line, and `basou orient`
says on stderr which lines of that file they are, judging them as the hook does
(`basou refresh` warns too, for the position it writes, which merges no other
host's sessions), so the
operator can find the record that carries the name. When the lines cannot be
judged or replaced, the hook prints nothing.

The check matches names: it is **not a containment boundary**. A line that
describes another workspace without naming it is not withheld, and commands
that print records as they are stored (`basou task list`, `basou task show`,
`basou session show`, `decisions.md`, `handoff.md`) are not filtered.

**The same hook in Claude Code.** Claude Code's SessionStart hook sends the same
kind of payload (a JSON object with `cwd`) and adds stdout to context the same
way, so `basou hook install` (target `claude`) registers `basou hook
session-start` in `~/.claude/settings.json` beside its other hooks, with the same
matcher and timeout as the Codex registration. In Claude Code the hook does one
more thing: it records where each repository the workspace declares stood when
the session started, which is the base the Stop hook measures the session's
file changes against. Without it a session that edits through the shell is
recorded as having changed no files. `--no-session-start` registers the other
hooks alone and leaves any SessionStart hook as it is.

Before `basou hook install` could register it, this reference told Claude Code
users to add a SessionStart hook running `basou orient` by hand. Install
recognizes exactly that documented shape — `basou orient`, or `node <entry>
orient` whose entry path ends in `@basou/cli/dist/index.js` or
`packages/cli/dist/index.js` as a whole path component (so another monorepo's
own `packages/cli` would pass it too, while `subpackages/cli` does not), with no
flags and the
optional `2>/dev/null || true` wrapper — and rewrites it in place into `basou
hook session-start`, keeping the group's matcher; `uninstall` removes it as
well. The replacement differs from `basou orient` in two ways: it hands over the
position only of a workspace registered in `~/.basou/portfolio.yaml`, and it does not
rewrite `.basou/orientation.md`. Install says both when it replaces one. (Both
withhold the lines that name another registered workspace.)

Anything else is left exactly as written, because a recognized entry is
rewritten wholesale and a match inside a longer command would delete what was
written around it: `basou orient` or `basou hook session-start` inside a longer
command (a `cd` first, an `&&` chain, node options, `npx`), and `basou orient`
with a flag (`--quiet` writes the file and prints nothing, so that session
never received a position; rewriting it would start delivering one). When such
a command sits beside basou's own hook, install and status say that a session
may receive the position twice.

If more than one basou SessionStart entry exists, each is rewritten in place,
and a later one is removed only when an earlier one fires under the same
matcher. Entries under different matchers are kept, even if the matchers
overlap: collapsing them would silently stop the hook firing for some session
source. Install and status name what remains, since a source that more than one
matches receives the position twice.

Codex trusts hooks by hash and skips a new or changed one until you review it:
the interactive CLI asks at startup ("Hooks need review"), the desktop app
lists it under Settings → Hooks; non-interactive `codex exec` skips an
untrusted hook silently. `basou hook status codex` (and the end of `basou hook
install codex`) reports whether the hook is registered and whether Codex has
trusted it, by reproducing Codex's identity hash for the installed handler and
comparing it with the record in `~/.codex/config.toml`; a record it cannot read
is reported as unknown. `basou run codex` says before launch when the hook is
not registered or not trusted. Both `install` and `status` also say when
`~/.codex/AGENTS.md` still carries an orientation block an earlier basou
rendered, and name `basou channel clear codex`.

**Reminding a Claude Code session: three hooks, and no message after the
answer.** `basou hook install` registers, in `~/.claude/settings.json`:

- a **PostToolUse hook** that runs `basou hook post-tool-use`. After a file edit
  (`Edit`, `Write`, `NotebookEdit`), an answer to `AskUserQuestion`, or a `Bash`
  command that runs `git` or `gh`, it looks at what the session has done. When a
  reminder is owed (below), it adds one beside the tool's result, asking the
  agent to record before its final reply and to put the whole answer in that
  reply. It asks for a record once in a turn, at the first call after which one
  is owed, also when a message makes several calls at once or one command runs
  both programs. The review reminder comes apart from it, once per ship, so a
  turn can bring both. Inside a subagent the hook says nothing;
- a **UserPromptSubmit hook** that runs `basou hook user-prompt-submit`. When
  nothing was recorded, it asks once more with the next message, whether or not
  the agent was reminded while it worked. The text opens with a line saying that
  it is basou's and not the user's, that the new message comes first, and that
  the final reply must hold the whole answer to it. It also hands over the
  protocols that changed after the session started. Claude Code passes on
  10,000 characters from a hook: when the parts together are longer, the
  protocols go first, and what does not fit waits for the message after. Claude
  Code runs this hook for messages that are not the user's too, such as a
  scheduled one;
- a **Stop hook** that runs `basou hook stop --notice`. When a turn that edited a
  file, had a free-form answer or shipped ends, and something is owed and not
  recorded, it shows the user one line saying so, and whether the agent is
  reminded with the next message or was already. A turn that only ran `git
  merge` brings the line for a review alone. It tells the agent nothing. It also
  records the session's file changes through git.

A Stop hook that speaks to the agent makes it write one more message after its
answer, and the desktop app folds away what came before a turn's last message:
the answer the user asked for. Reminding the agent while it works leaves the
answer last.

**What is owed, in Claude Code.** A session is reminded to record its decisions
and next step when it ran no capture command and did one of these:

- made at least `--min-edits` file edits (2 by default);
- got an answer to an `AskUserQuestion` that is not exactly one of the options
  offered: the user's own words, or several options picked together;
- sent new work out: `git push`, `gh pr create` or `gh pr merge`. That is enough
  by itself because a file written through the shell is not seen. A `git merge`
  alone, a push that only deletes a branch or only takes tags along, a dry run
  and `--help` do not count here.

After a reminder, the next one needs as much again: that many files edited
since, each counted once (one, for `--min-edits 0`), another such answer, or
another push or pull request. With `--require-review`, a session that shipped
after enough edits and recorded no review is reminded once per ship; there a
`git merge` counts as well. A call that failed, or that the user denied, counts
for nothing: no edit, no ship, no record.

A reminder already given is found in the session's transcript, which is read
from its end, up to 8 MiB, so the same work can be reminded of once more in a
longer one.

Claude Code runs these hooks in every directory. The reminder and the line come
only where `basou note` would record: in a workspace, or in a directory that
leads to one. A protocol update goes to every session.

`--require-review` and `--min-edits <n>` pass through to all three. An install
run without them drops them, and says so; the command `basou hook status` tells
you to run keeps the ones registered. `--block`
registers `basou hook stop --block` in their place, which holds the turn until
the agent has written one more message, and takes the other two out. A hook an
earlier basou registered (`basou hook stop` with neither flag, or `--block`)
stays in its form until `basou hook install` is run again; `basou hook status`
says when the first is there. Install leaves one Stop hook of basou's where
there were several, and none of another tool's hooks is touched.

**Reminding a Codex session: two hooks, and no held turn.** `basou hook install
codex --stop` also registers, in the same `~/.codex/hooks.json`:

- a **Stop hook** that runs `basou hook stop --notice`. When a turn ends, it
  records the session's file changes through git against the baseline the
  SessionStart hook took, as in Claude Code. When the turn added something
  (changed a file, had a free-form answer, shipped) and the session has done
  work that calls for a reminder (below) without recording a decision or next
  step, or a review, it shows the user one line saying so. It tells the agent
  nothing;
- a **UserPromptSubmit hook** that runs `basou hook user-prompt-submit`. When
  the user sends the next message, it adds what the session owes to the
  session's context. The text opens with a line saying that it is basou's and
  not the user's, that the user's message comes first, and that the final reply
  must hold the whole answer to it.

A Codex Stop hook can reach the agent only by blocking, which makes it write
one more message, and the Codex desktop app shows a turn's last message in
place of the ones before it: the answer the user asked for goes out of sight.
So the agent hears nothing until the next message. The line the user sees is
for what that leaves out: a session that gets no next message, and one whose
agent was reminded and still recorded nothing. The files a turn changed are
told as below: one that only git shows, seen changed before, brings no line.

`--require-review` and `--min-edits <n>` pass through to both hooks. Without
`--stop` the install registers the SessionStart hook alone, and leaves any
of the others already there as it is. `basou hook uninstall codex` removes them
all. Codex records its trust for each hook apart, so both ask to be reviewed;
`basou hook status codex` reports each one and its trust.

The line says that Codex is reminded with the next message only while a
reminder is owed and Codex runs the UserPromptSubmit hook: registered in
`~/.codex/hooks.json`, and trusted and not turned off in
`~/.codex/config.toml`. Where either file cannot be read, basou takes the hook
for one Codex runs; and it takes the two hooks to carry the same flags, as
install registers them. Otherwise the line says that Codex may not be reminded,
and names `basou hook status codex`. When the capture reminder was already
given and is not due again, it says that instead. A protocol update is never
mentioned: it is for the agent.

It is written in the language of the workspace's generated views, the one its
anchor repository declares ([generated-markdown
§10.0](generated-markdown.md#100-generated-content-language-the-workspace-speaks-the-anchors-language)):
Japanese for `ja`, English otherwise. What the agent is handed is in English.

**What is owed.** Claude Code's rules, applied to the Codex rollout, but for
two: a push or a pull request is not enough by itself, and a command that failed
counts as one that did not. A session that made at least `--min-edits` file
edits (2 by default) or answered a `request_user_input` question in words other
than its options, and ran no capture command, is reminded to record its
decisions and next step. The reminder is given once for the work it covers:
again only when the session has since been asked and answered another such
question, or at least `--min-edits` files have changed since (one, for
`--min-edits 0`). Those files are counted by name: the larger of those its
patches changed and those git shows. A file a patch changed counts even if the
reminder covered it before; one only git shows counts the first time it is seen
changed, so a file written again through the shell, or back after a branch was
switched, is not new. With `--require-review`, a session that shipped after
enough edits and recorded no review is reminded once per ship. Protocols synced
into `~/.codex/AGENTS.md` after the session started are handed to it once. A
reminder already given is found by its mark in the rollout; a rollout is read
from its end, up to 8 MiB, so a reminder further back than that is not found,
and the same work can be reminded of once more.

The commands are the `exec_command` calls and the commands a scripted call
runs, as the import reads them; the edits are the files each `completed`
`FileChange` record lists (one per `apply_patch` call in a rollout that holds
no such record). Codex alone also counts toward the capture reminder the files
the git observation recorded as changed since the session started, the larger
of the two counts, since a session that writes through the shell leaves only
commands in its rollout. The observation covers the workspace's repositories,
not the session alone: a file someone else changed in that time (the operator,
another agent) is counted too, so a session that only read can be reminded, and
when the observed count is the one used the reminder says that git shows the
files changed rather than that the session edited them. After a reminder, such
a file counts only if it was first seen after the session called a tool again.
The UserPromptSubmit hook takes the observation itself when a tool was at work
after the last one: a turn the user cuts off, or writes into, has had no Stop
hook yet. The review reminder counts patched files only, as Claude Code's
counts the edit tools: an observation has no order, so it cannot say which
edits came before a ship. The order of the calls inside one script is not known
either, so a ship a script makes is taken to follow every edit the same script
made.

These two hooks speak only for a workspace registered in
`~/.basou/portfolio.yaml`, and say nothing elsewhere. A session the desktop app
runs on its own (Codex sends it with `transcript_path` null: drafting
suggestions for a project, predicting the next message) they neither remind nor
observe. Codex runs the UserPromptSubmit hook for a message sent as the user's,
not for one that another thread or agent sends a session: one driven that way
is reminded when the user next writes to it, or while it works by the hook
below.

**A Codex session that another one drives, or that may not write to the store:
one more hook, only when asked for.** `basou hook install codex --stop
--while-working` also registers a **PostToolUse hook** that runs `basou hook
post-tool-use --codex`. Codex runs it after a shell command, a patch and an
answer to `request_user_input`, whoever sent the turn's message. It does two
things, both only in a session whose folder is in a workspace registered in
`~/.basou/portfolio.yaml`.

*It reminds the agent while it works*, beside the tool's result, to record
before its final reply and to put the whole answer in that reply. What is owed
is judged as above, with these differences:

- it goes by the command lines Codex recorded as run, each with its outcome. One
  that failed shipped nothing, and one in a part of a script that never ran is no
  command. A line of several commands has the outcome it ends with (`git push &&
  npm test` whose tests fail counts as no push). Whether one recorded something
  is told by what it printed;
- it asks for a record once in a turn, for the work since the newest reminder,
  whichever hook gave it. It asks after a patch, an answer or a command that
  runs `git` or `gh`. A file written through the shell brings a reminder on only
  from the next such command, which is when basou looks at what git shows; a
  reminder that comes for another reason before that counts it as well, so that
  it is not asked for again. When the agent was asked this way and recorded
  nothing, the next message asks once more, or, where the agent tried and could
  not, the next turn's first call does, once. It says that the earlier record
  was not saved where basou's hook said so then, and where the command handed
  its record over and nothing says what became of it, how to look first. The
  line the Stop hook shows at the end of such a turn says that Codex was asked
  already, unless a review that it was not asked for is owed too;
- after the first call of a turn to finish, whatever it is, it asks for what
  earlier turns left owed, and hands over protocols that changed after the
  session started, unless the turn's message brought them. Protocols too long to
  go beside a tool's result (about 24,000 bytes with the rest) wait for the next
  message;
- with `--require-review` it asks for a review once per ship, telling apart two
  pushes that one script made.

It gives no reminder in a subagent, in a session Codex runs for itself (a
review, a compaction), for a tool that Codex says ran on another machine
(0.180.0 does, 0.169.1 does not), or where Codex's approval policy is another
than `never` or `on-request`: there a command it asks for could stop the session
to wait for somebody.

*It records what Codex's sandbox kept a command from recording.* A Codex session
may write only in the folders its sandbox allows, and the workspace's `.basou`
is often not among them. Where a hooks file registers this hook (the user's, or
one in a `.codex` folder of the project), `basou note`, `basou decision
capture`, `basou review record`, `basou task new` and `basou task status` check
what they were given, fail to write it, and then print it on one line of stderr
that opens with `[basou:handoff]`, and exit 1.
Codex hands a command's output to the hook, which runs outside the sandbox. The
hook makes the checks again, records it as the command would have, in a session
of its own, and tells the agent that it did. It writes:

- only what one of those five commands could have recorded, and only from the
  output of the very call that printed the line: the same line in a file or in
  another call's output records nothing;
- only when the command line that ended runs that command, and beside it nothing
  but the five, a look at basou's own `--help`, and the shell's own means of
  giving them text (`cat`, `printf`, `cd`, a pipe), called by name or from
  `/bin` or `/usr/bin`. Another program on the line, such as a test run, one that
  `basou exec` runs, or a file of the repository named `cat`, could have printed
  a line of its own, so the hook records none and asks for the command to be run
  alone. So it does where the line sets a variable that may decide what runs:
  any but `LANG`, `LC_*`, `TZ` and one in lower case that does not end in `path`;
- only from a basou called by its name, or by an absolute path (`~` and `$HOME`
  count) outside the workspace, its source roots and its view included: a file of
  that name inside may be another program. This and the rule above are for the
  lines an agent writes as a matter of course, not proof against one written to
  get past them: whoever decides what an agent runs can have it record anything
  by basou itself;
- once, however often the hook is run on it;
- only to the workspace of the folder the session is in at that turn, only if the
  command was run for that same workspace, and only if that workspace says the
  folder is its own: one in its repository, in a source root of its manifest
  (`import.source_roots`) or in its view (`workspace.view`). A link or a git
  setting in the folder that leads to a workspace is not enough.

The id of a task it made is in what it tells the agent. A task settles neither
reminder: they ask for decisions, a next step and a review.

Otherwise, and when the line did not arrive whole (Codex cuts long output at
about 10,000 tokens) or came from a version of basou that writes it in another
form, it records nothing, tells the agent why, and shows the user one line. It
tells the agent not to run the command again in that turn, or, where that can
help (a line that was cut, one that another program could have printed), to run
it once more by itself. Where the hook cannot tell whether a record was made, as
when another command keeps hold of the task, it says that instead. When Codex
ends the hook before it could say what became of a record (it is given 10
seconds), neither is told, and the command's error asks the agent to leave it
and to say so. This part works under every approval policy and in a subagent.
With `--session`, which adds to a session already in the store, `basou note` and
the two task commands hand nothing over. Without the hook nothing is handed over
or recorded, and the commands fail with the error they always had.

`basou refresh` hands nothing over either: it is too much work for a hook, and all
it writes can be made again. Refused under Codex, with the hook or without it, it
says after its error that the sandbox may be the cause, and that no record is
lost: the next refresh that may write there catches up. With `--portfolio` it says
so once, on stderr, after all the workspaces.

`--while-working` needs `--stop`, and is refused in an install for Claude Code.
An install with `--stop` and without it takes the hook out and says so: `--stop`
alone registers what it always did. Install writes this hook's entry whole each
time, the tools it runs after included. When Codex imported Claude Code's hooks,
basou's PostToolUse command for Claude Code may be in the file as well: it says
nothing in a Codex session, install and uninstall leave it, and `basou hook
status codex` says that it is there.

**The forms without `--notice`.** `basou hook stop --block` in a Codex session
does what it did in 1.8 and 1.9, where `basou hook install codex --stop`
registered it: when something is owed, it holds the turn once with the reminder
as its reason, on every turn that still owes a capture. Codex shows the reason
as a message in the user's place, so it opens with a line saying that it comes
from basou's Stop hook. A hook registered in this form stays in it until `basou
hook install codex --stop` is run again, which rewrites it and adds the
UserPromptSubmit hook; `basou hook status codex` says when it is there. It
leaves one Stop hook of basou's where there were several, since Codex runs
every one registered. For target `codex`, `basou hook install` accepts
`--block`, says on stderr that it has no effect there, and registers the same
hooks. `basou hook stop` with neither flag writes what it writes for Claude
Code, which reaches no Codex session. `--notice` and `--block` together are a
usage error. `basou hook post-tool-use` without `--codex` is for Claude Code
only, and says nothing beside a Codex rollout.

The face paths stay hard-coded: a configurable path would let basou append to
arbitrary files.

## §15.2 Commands considered but not implemented

The following are intentionally **not** implemented. They are listed for
transparency and reconsidered in a future release:

```bash
basou team new
basou review-flow new
basou analytics
```

`basou report generate` graduated from this list: it now ships as a generated
artifact (see §15.1). It is a neutral, point-in-time work-explanation export
that composes the existing read primitives — it is not an audit or billing
product, and it adds no orchestration (the reason `team new` / `review-flow new`
remain deferred).

## §15.3 Portfolio mode (cross-workspace orientation)

`basou view` normally serves the one workspace at the Git repo root. With
`--portfolio` (or one or more `--workspace <path>` flags) it instead serves
several workspaces side by side — the multi-repo generalization of
`basou orient`. A single owner who delegated execution to AI agents across many
repos (private contract / NDA work, public OSS, personal projects) sees each
repo's current position on one screen and drills into any one.

```bash
basou view --portfolio                       # every workspace in ~/.basou/portfolio.yaml
basou view --workspace ../a --workspace ../b  # ad-hoc, resolved against the cwd
```

Discovery. `--portfolio` reads `~/.basou/portfolio.yaml`. This is **the
operator's own list of workspaces, not provenance/trail data**: the portfolio
view shows them, and the SessionStart hook hands over only their positions. It
is not part of the workspace schema bundle and is never written into a monitored repo. Because it is not a committed
manifest, its paths are **absolute** (a leading `~` is expanded); the
`import.source_roots` relative-only rule does not apply here. `--workspace`
paths are ad-hoc and resolved against the cwd. An entry whose `.basou/` is
missing or unreadable shows as a degraded card rather than failing the view.

Each entry is a **planning master** — the repo that owns the `.basou/` store (a
grouped project's `-planning` hub, or a solo project's own repo). It is **not**
the throwaway **workspace view** dir (the symlink aggregator, which has no
`.basou/` of its own) and **not** a member / source-root repo the master
aggregates. Register the master only: listing its view or a member repo
alongside it resolves back to the same workspace and shows a duplicate card,
which `basou view --check` flags as `redundant`. (basou uses "workspace" two
ways — the registered planning master here, and the generated view dir; a
portfolio entry always means the master.)

```yaml
# ~/.basou/portfolio.yaml — each path is a planning master (the .basou-owning
# anchor), never its workspace view dir or a member repo it aggregates.
version: 1
workspaces:
  - path: /abs/path/to/project-a-planning   # absolute (~ allowed); owns .basou/
    label: project-a                        # optional display label
  - path: /abs/path/to/project-b
```

#### Registering a workspace

```bash
basou portfolio add [path] [--label <label>]   # register a workspace (default: the current directory)
basou portfolio remove <path>                  # take one off
```

Registering is a decision of the operator's, apart from `basou init`. The
position of a registered workspace (its next step, decisions, open tracks,
task titles and session labels) reaches, as trusted context, the sessions
opened in it, in the repositories and directories it declares as source roots,
and through its workspace view, wherever the SessionStart hook is installed.
Register one only when you trust everyone, and every agent, that can write its
`.basou/`: whoever can commit to it, the sessions imported into it, and the
hosts listed in `~/.basou/hosts.yaml`.

`basou init` registers nothing. When the workspace it made is not registered,
it says so on stderr with the command to run, except in a linked worktree and
in a repository a registered workspace declares as a source root, which `add`
refuses; its stdout stays one line. `basou orient` in an unregistered
workspace begins its stdout with a line saying so (not
`.basou/orientation.md`, not with `--quiet`, and not where the SessionStart
hook would not call the workspace unregistered: a linked worktree, a source
root of a registered workspace, under the OS temporary directory, or while the
registry cannot be read).

`add` takes the **top folder of a git repository** that holds a `.basou/` laid
out as `basou init` lays it out, and writes its absolute path. It refuses:

- a linked git worktree;
- a copy: a repository whose `workspace.id` is that of a workspace registered
  at another path, when that one's manifest can be read;
- a directory that is not a repository's top folder (a workspace view, a folder
  outside git, a subdirectory), or whose `.basou/` or manifest is a link;
- a repository another registered workspace declares as a source root;
- an empty path, a path beginning or ending with whitespace, and a path with a
  control character, as given or once links are resolved;
- a label that is empty or holds a control character.

A workspace `add` would accept that is already registered is reported, with
exit `0`, and nothing is written: a `--label` given then is not applied. On
success it prints some of what registering brings, for a person to read: the
source roots outside the repository, whose sessions can receive the position
too; that lines naming this folder are now withheld from the other registered
workspaces' sessions; and, when the commit that added `.basou/manifest.yaml`
has an author other than the repository's git `user.email`, that it does. That
last one is a hint: its absence does not show who wrote the `.basou/`, and a
shallow clone can give it wrongly. Not printed: a directory outside git that
holds the repository may stop resolving to another workspace, and in the
sessions opened there the hooks begin to observe file changes, and the Codex
hooks to remind.

`remove` takes the entry that is the given path, by its real path, or by the
path as written when the folder is gone; an empty path, and one that is not
registered, are refused. Taking the last one off removes the file: no file is
the ordinary state of having registered nothing.

Both keep the other entries, and the file's comments but those beside or
inside an entry taken off, with the layout possibly normalized; taking the
last entry off removes the file with everything in it. They replace the file
in one step, under a lock (`~/.basou/portfolio.yaml.lock`, there only while one
of them writes; one left by a command that died is taken over by the next).
They write nothing when another one holds that lock, or when the file changed
meanwhile, is a symlink, or is one basou does not read or cannot rewrite.

`version`, when present, must be the number `1`. Any other value is refused by
every command that needs the registry, and the others go on without it, saying
so ([compatibility](compatibility.md#a-layout-basou-never-creates-may-come-to-be-refused)).
The file's form is described here, not guaranteed; the form for programs to
read is `basou portfolio --json`, one object:

| Field | Value |
|---|---|
| `configPath` | the registry's absolute path |
| `workspaces` | one object for each registered path, in the file's order |
| `workspaces[].label` | the registered label, or `null` |
| `workspaces[].path` | the registered path, absolute, `~` expanded |
| `workspaces[].exists` | whether something is at that path |
| `workspaces[].initialized` | whether it holds a `.basou/` directory |

Routes. Portfolio mode adds `GET /api/portfolio` (the aggregate of per-workspace
"current position" cards) and `/api/ws/<key>/*` (the existing single-workspace
routes, scoped to one workspace by its stable key). The flat `/api/*` routes are
unchanged and target the first workspace, so single mode behaves exactly as
before. The board page opens one workspace's board: a workspace opened from a
card links to `/board?ws=<key>`, which reads that workspace's scoped board
routes, and in portfolio mode the flat board routes serve no board. The cards
carry none of a board's figures. The routes and pages are a local UI, not an API (see
[compatibility](compatibility.md#what-is-not-guaranteed)).

Boundaries (intentional, kept neutral). Aggregation is **read-only**: a
portfolio load runs no import (a stale capture is shown as stale; run a refresh
to re-import). Cards carry structured facts only — latest session/decision,
in-flight count (with whether a task was ever recorded and how many task files
could not be read, so a workspace with none, one that finished them all, and one
whose store is unreadable are not shown as the same thing), pending-approval
risk, suspect count, capture freshness — and
**never** work-stats or per-agent productivity / utilization metrics: this is
the owner orienting across their own work, not surveillance of a fleet. The
server stays **localhost-only and unauthenticated** (do not expose the port);
there is no orchestration, cost tracking, or analytics dashboard.

Safety preflight. Portfolio capture is import-based and writes only to each
**workspace** repo's `.basou/`, never to a monitored repo (basou reads the
agents' logs under `~/.claude/projects` / `~/.codex/sessions`, never the
monitored repo itself). The one residual risk is a misconfiguration — pointing
a workspace at a monitored repo, or a stray `basou init` / `run` / `exec` inside
one — that would leave a `.basou/` in a repo you need kept clean (e.g. a private
/ NDA repo). `basou view --check` makes this mechanical: for each workspace it
derives the monitored repos (its `source_roots` other than the workspace
itself) and verifies none has a `.basou/` footprint (filesystem + `git
ls-files`) and that no workspace sits inside a monitored repo. Each source root
is resolved from the workspace's path as registered. A workspace inside one of
its source roots is that `overlap` unless git finds no repository at the
source root or at the folder directly holding the workspace, and the
workspace's `.basou/` is a plain directory (from `1.9.0`): the folder that
holds a workspace's repositories, declared so the sessions started in it are
imported, puts the workspace's `.basou/` in no repository but its own. When git
cannot tell, or `.basou/` is a link or missing, it is reported as an overlap. It prints a
report and exits non-zero on any finding, and `basou view --portfolio` runs it
on start and refuses to launch on danger (`--skip-safety-check` overrides). The
preflight is read-only — it only stats `.basou` and runs `git ls-files` against
monitored repos. Workspaces should be dedicated planning repos (a sibling of
each monitored repo), never the monitored repo itself.

With `--portfolio` and no `--workspace`, `--check` also prints a **note** for
each directory outside git that a registered workspace declares as a source
root but that does not resolve to a workspace (see [Which workspace a command
works on](#which-workspace-a-command-works-on)), with the reason: more than
one workspace declares it, a registered workspace's manifest is present but
cannot be read, the declaring workspace's `.basou/` or manifest is a link, it
is the root directory `/`, the home directory or above, it holds another
registered workspace or another workspace's source root, or neither the
workspace nor a member repository it declares is directly inside it. The import still takes the sessions started
there. A note is not a finding: it never sets the exit code or gates a start.

The preflight also flags `redundant` entries — a registered path that resolves
to the same planning master as another entry (its workspace view, or a member /
source-root repo the master aggregates), which would show a duplicate card.
Redundancy is registry hygiene, not a write risk: it is reported by `--check`
(non-zero exit) but does **not** gate a `--portfolio` start. The fix is to
register only the planning master and drop the view / member entry.

Capture coverage. `basou view --portfolio --check` also reports which native
session logs on this machine are imported by **no** registered workspace. Both
importers attribute a source log by its own recorded `cwd` and require that
`cwd` to **be** a declared source root: for the Claude Code importer, equal to
it string for string; for the Codex importer, equal to it or resolving through
`realpath` to the same folder, since Codex records the `cwd` as it was given, a
symlink not followed. The check applies the same rule per importer. A log
matching nothing is dropped,
and the drop is invisible from inside any single workspace — dropping a sibling
workspace's log is correct there, so only the whole registry can tell "no
workspace imports this" from "not this one". It therefore runs only for
`--portfolio` with no `--workspace` flag: an ad-hoc `--workspace` list replaces
the registry, so a registry-wide claim would be false against it.

The report groups the unattributed logs by recorded `cwd` and separates three
cases, whose remedies differ. A `cwd` the two importers place differently (a
Codex rollout inside a root reached through a symlink, a Claude Code transcript
under no root) is one group for each case:

- `no_declared_root` — the `cwd` is under no declared root of any registered
  workspace. Usually a project nobody registered. A scratch directory, a temp
  path, or a GUI tool's own working directory has no repo to declare and is
  expected to stay here.
- `below_declared_root` — the `cwd` sits **inside** a declared root without
  being it (for a Codex rollout, under either spelling), so the rule above drops
  it: the enclosing declaration does not cover it. Declaring that subdirectory
  itself as a further `import.source_roots` entry does capture it.
- `dir_not_listed` — Claude Code only. The `cwd` **is** a declared root, but the
  transcript sits in a per-project directory that no declared root encodes to,
  and the importer only ever lists `encodeProjectDir(root)` directories, so the
  file is never read. Usually a sign that the workspace is registered under a
  different path spelling than the sessions ran in.

Rows marked `*` come first: a Codex session started there in the last seven
days (168 hours, by the time its `session_meta` records) **near a basou
workspace**, so its absence is more likely an oversight than a scratch
directory. Near means that the `cwd` is

- in a workspace that is not registered, or in a linked worktree with a
  `.basou/`;
- a directory outside git that directly holds a workspace's repository, but for
  the home directory and the folders above it;
- a directory outside git inside a source root a registered workspace declares,
  a workspace view included: a session started in a view is imported only when
  the view is a source root itself;
- a subdirectory of a declared source root that holds a `.basou/` of its own.

Not near: a directory that no longer exists, one under the OS temporary
directory, a repository without a `.basou/`, a subdirectory of a registered
workspace's repository, and a view outside every source root. A row whose
directory is gone says `(no longer exists)`; it stays listed, because the old
path of a project that moved can still be declared.

`basou orient` counts those sessions, in one line of "Is this current" when
there are any: `N Codex session(s) started near a basou workspace in the last 7
days match no registered workspace's source root`. The SessionStart hook hands
over the same position, so the line reaches the sessions of every registered
workspace. It holds a number and no name or path, and is never
[withheld](#user-global-context-faces-codexagentsmd-claudeclaudemd). It is left out
when there is no registry basou can read, and in the `.basou/orientation.md`
that `basou refresh` writes. The number is of sessions and a row is a directory,
with its older logs and Claude Code's, so the two do not add up to each other.
The count reads only the date folders the seven days can reach, a day added on
each side; a session filed further from the time it records is marked and not
counted.

Only `import.source_roots` starts capture. Registering a path in
`~/.basou/portfolio.yaml` adds a workspace to this view and imports nothing by
itself: `basou import` resolves the git toplevel and asserts an initialized
`.basou/` before reading a log. A registered entry that fails either test
therefore contributes **no** declared roots and is reported separately as inert,
so registering a directory can never move the coverage number without capturing
a log.

Coverage is read-only (it opens source logs to read their `cwd` and writes
nothing) and **never** gates: it does not set the exit code and does not gate a
`--portfolio` start, because uncaptured provenance is a coverage gap, not a
write risk. Every attribution decision runs through the importers' own guards,
shared rather than re-derived — `resolveSourceRoots` for the roots (against the
git toplevel, as `resolveImportTarget` passes it), the Codex importer's rules
for which files are rollouts (plain and compressed, one file per rollout; the
directory walk is coverage's own) and its `inspectRollout` for a rollout's
`cwd` (so a rollout whose first record is not a usable `session_meta` is
reported as uncaptured, not attributed to a `cwd` appearing later in the file,
and a compressed rollout this Node.js cannot read is unreadable, its verdict
unknown), the Codex importer's `CodexRootMatcher` for whether that `cwd` is a
declared root, inside one, or under none, and `encodeProjectDir` for which
transcript directories the Claude importer will list. Claude's per-project
listing is flat, so nested subagent transcripts are not imported and are not counted. A log carrying no usable `cwd`
is dropped by both importers and is counted as uncaptured — just with no
directory to name — so the report never says "OK" on the strength of a log it
could not place.
