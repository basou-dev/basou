# Changelog

All notable changes to **basou** are recorded here. The project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html) starting with v0.1.0.

## Unreleased

### Added

- **`basou hook install codex --stop --while-working` registers a Codex
  PostToolUse hook**, `basou hook post-tool-use --codex`, for two things the
  other hooks cannot do. It reminds the agent while it works, so that a session
  another thread or agent drives, and one that gets a single message, are asked
  to record their decisions and next step too, before the final reply; with
  `--require-review` also a review. And it records what Codex's sandbox kept
  `basou note`, `basou decision capture`, `basou review record`, `basou task
  new` or `basou task status` from recording, in the workspace of the folder the
  session is in. Only a workspace registered in `~/.basou/portfolio.yaml` is
  reminded or written to, and written to only where it declares that folder
  (`import.source_roots` or `workspace.view`, or a folder of its repository).
  Without `--while-working` install registers what it did, and Codex asks you to
  review the new hook once. [CLI
  commands](docs/spec/cli-commands.md#151-top-level-command-groups) has the
  rules, and `docs/spec/compatibility.md` what bounds them ("Reminders that hold
  no turn: when one is given may improve").

### Changed

- **Where that hook is registered, the five commands it records for say more when
  Codex's sandbox does not let them write.** They still exit 1 and record nothing
  by themselves, but the error names the sandbox as the cause and carries the
  record on a line for the hook, in place of `Failed to acquire lock`. Nothing
  changes for them without the hook, outside Codex, or when the write is allowed.
- `basou refresh`, when a command that Codex runs is refused the write, adds to
  the error that the sandbox may be the cause and that no record is lost.
- `basou task status` refuses a change that is not allowed before it takes the
  task's lock, so that it says so where the store cannot be written too.
- The line the Codex Stop hook shows says that Codex was asked already, when that
  hook asked it in the turn that ends and it recorded nothing.
- `basou hook status codex` also reports the PostToolUse hook, or that it can be
  registered.
- In a session where that hook recorded something, the Codex Stop and
  UserPromptSubmit hooks take it for recorded.

## 1.12.0 — 2026-12-26

### Added

- **`push_to` in the manifest says where a repository is meant to be pushed**,
  as `<host>/<owner>` (`push_to: github.com/my-org` under an entry of `repos`),
  and basou says when git would push it somewhere else. A person writes it;
  basou never does. `basou project check` lists, for every declared repository,
  where a plain `git push` goes, from the branch checked out and from a new one,
  and whether that agrees, with a `push` field in its `--json` output. The
  position a session starts with holds one line with the number of repositories
  that do not agree or could not be compared. No push is stopped, and no host is
  asked anything. Until the two agree, `basou project wiring` judges such a
  repository as public and `basou board record` refuses to write into it, into one
  it could not compare, or into a repository inside it that the manifest does not
  list and that does not agree either, without `--not-private`, whatever its
  `visibility` says. A manifest without `push_to` behaves as before, but for the
  new part of `basou project check`. [Schemas
  §4.3](docs/spec/schemas.md#43-where-a-repository-is-pushed-push_to) has the
  rules.

## 1.11.0 — 2026-12-25

### Added

- **`basou hook post-tool-use`, a Claude Code PostToolUse hook.** While the
  agent is still working, it adds the reminder to record decisions and the next
  step beside the result of a tool it called, and with `--require-review` the
  review reminder. It looks at file edits, answers to `AskUserQuestion` and
  `Bash` commands that push, merge or open a pull request. It asks for a record
  once in a turn, and in a later turn only after as much again was done, and for
  a review once per ship. Inside a subagent it says nothing. `basou hook install`
  registers it.
- **`basou hook user-prompt-submit` works in a Claude Code session too.** When
  the session recorded nothing, it asks once more with the next message, and it
  hands over protocols that changed after the session started. It said nothing
  there before.
- **`basou hook stop --notice` shows the user of a Claude Code session one
  line** when a turn that edited a file, had a free-form answer or shipped ends
  with something owed and not recorded, and tells the agent nothing. It said
  nothing there before.

### Changed

- **`basou hook install` no longer registers a Stop hook that speaks to the
  agent.** `basou hook stop` with neither flag, which it registered, makes Claude
  Code have the agent write one more message after its answer, and the desktop
  app folds the answer away above that one. basou called that form
  "non-blocking", which was not so. Install now registers the three hooks above
  (the Stop hook with `--notice`) and the SessionStart hook, and rewrites a hook
  an earlier basou registered. **Run it again with the same flags after
  upgrading**; until then the hook already registered goes on as before. `basou
  hook stop` with `--block`, or with neither flag, does what it did.
  `docs/spec/compatibility.md` bounds the change ("Reminders that hold no turn:
  when one is given may improve").
- **`basou hook install --block` takes the other two reminder hooks out**, since
  the Stop hook that holds the turn asks for everything itself.
- **`basou hook install` leaves one Stop hook of basou's where there were
  several**, as it does for Codex, and it and `basou hook uninstall` leave a hook
  whose command only holds basou's words, such as `other-basou hook stop`.
- **For the new hooks a push, or a pull request opened or merged, is work to
  record by itself.** A push that only deletes a branch or only takes tags along
  is not. `basou hook stop` with `--block`, or with neither flag, still asks for
  `--min-edits` edits or a free-form answer.
- **The new hooks remind only where basou can record**: in a workspace, or in a
  directory that leads to one. The Stop hook registered before spoke in every
  directory, where the commands it asked for failed. A protocol update still
  goes to every session.
- **`basou hook status` reports the PostToolUse and UserPromptSubmit hooks**, and
  says when the registered Stop hook is the form that has the agent write one
  more message. `basou protocol list` names the hook that hands a Claude Code
  session an update. Where several Stop hooks of basou's are registered, both go
  by the one that reaches the agent, and status says how many there are.
- **An install that drops `--require-review` or `--min-edits` says so**, for
  Claude Code and for Codex, and the install command that `basou hook status` and
  `basou protocol list` name keeps the flags of the hooks registered.

### Fixed

- **Three more ways to run a record are counted**: `node
  "/path/to/cli/dist/index.js" note` with the path quoted, `command basou note`,
  and `/path/to/basou note` with the path not quoted. They record as `basou note`
  does, but the hooks did not count them, and went on reminding a session that
  had recorded. This holds for decisions and reviews too, and in Codex sessions.
- **In a Claude Code session, a call that failed counts for nothing.** An edit
  that was refused, a push that was rejected and a call the user denied counted
  as work done, and a `basou note` that failed silenced the reminder for good.
  This holds for every form of `basou hook stop`. A command line that recorded
  and then failed at something else still counts as a record when its output says
  that it recorded.

## 1.10.0 — 2026-12-23

### Added

- **`basou hook user-prompt-submit`, a Codex UserPromptSubmit hook.** When the
  user sends a Codex session its next message, it hands the agent what the last
  turns left owed: the reminder to record decisions and the next step, the
  review reminder under `--require-review`, and protocols synced into
  `~/.codex/AGENTS.md` after the session started. The text says that it is
  basou's, that the user's message comes first, and that the final reply must
  hold the whole answer to it. The capture reminder is given once for the work
  it covers, and again only after another open-ended answer, or once at least
  `--min-edits` files have changed since (one, for `--min-edits 0`), each
  counted once. Files git shows changed count too, whoever changed them, once
  the session has run a tool again. `basou hook install codex --stop` registers
  it, `basou hook uninstall codex` removes it, and `basou hook status codex`
  and `basou protocol list` report it and whether Codex trusts it. It says
  nothing to a Claude Code session.
- **`basou hook stop --notice` shows the user of a Codex session one line**
  when a turn that changed a file, had a free-form answer or shipped ends, and
  the session has done work that calls for a reminder without recording a
  decision or next step, or a review. It tells the agent nothing and holds no
  turn. The line says whether Codex is reminded with the next message, and
  after such a turn it still comes when Codex was reminded and recorded
  nothing. A file that only git shows, seen changed before, is not one the turn
  changed. It is in Japanese where the workspace's anchor repository declares
  `language: ja`, in English otherwise. In a Claude Code session it says
  nothing. With `--block` it is a usage error.

### Changed

- **`basou hook install codex --stop` no longer registers the form that holds
  the turn.** It registered `basou hook stop --block`, which made Codex write
  one more message after its answer, and the Codex desktop app shows a turn's
  last message in place of the ones before it, so the answer went out of sight.
  It now registers `basou hook stop --notice` and `basou hook
  user-prompt-submit`, and rewrites a hook an earlier basou registered, leaving
  one Stop hook of basou's where there were several. **After upgrading, run it
  again with the same flags, then review both hooks in Codex**, which skips a
  new or changed hook until it is trusted, and start a new conversation. Until
  then the hook already registered goes on as before: `basou hook stop` with
  `--block`, or with neither flag, does in a Codex session what it did.
  `docs/spec/compatibility.md` bounds the change ("Reminders to a Codex
  session: no turn is held, when one is given may improve").
- **`basou hook install codex --block` says on stderr that `--block` has no
  effect there.** It had none before, and nothing said so.
- **`basou hook install codex` and `basou hook uninstall codex` leave a hook
  whose command only holds basou's words**, such as `other-basou hook stop` or a
  `printf` of `basou hook stop`. They took it for basou's own, and rewrote or
  removed it.
- **`basou hook status codex` says when the registered Stop hook is the form
  that holds the turn, or one that reaches no Codex session**, and how to leave
  it. `basou protocol list` names the hook that hands a Codex session an
  update: the UserPromptSubmit hook, or a Stop hook in the `--block` form where
  that is the one Codex runs.
- `basou board guide` tells the agent what to do with a reminder that comes with
  the user's next message, as it did for one that comes when a turn ends.
- basou's hooks do in a Claude Code session what they did. `basou protocol list`
  words one line otherwise, for a block edited by hand: its text "is handed to
  no running session", with no mention of the Stop hook.

## 1.9.0 — 2026-12-22

### Added

- **`basou portfolio add [path] [--label <label>]` and `basou portfolio
  remove <path>`** register a workspace in `~/.basou/portfolio.yaml` and take
  one off. Until now the file was edited by hand, and no command wrote it.
  `add` refuses a linked git worktree, a copy of a registered workspace (the
  same `workspace.id` at another path), a directory that is not a repository's
  top folder, a `.basou/` or manifest that is a link, a repository another
  registered workspace declares as a source root, and a path that is empty or
  holds a control character; it says some of what registering hands over, and
  to whom. The other entries are kept, and so are the file's comments but
  those beside or inside an entry taken off; taking the last entry off removes
  the file. The file is replaced in one step, under a lock, so that two
  commands run at once cannot drop each other's entry. `basou portfolio`,
  `basou portfolio list` and `--json` are unchanged for a registry basou
  reads.
- **The SessionStart hook says why it hands a session no position**, with one
  fixed notice, where it was silent: in a workspace that is not registered, a
  linked worktree with a `.basou/`, a source root holding a `.basou/` of its
  own, a folder outside git that holds a workspace's repository and that no
  registered workspace declares, a declared one that does not resolve, and,
  wherever it is not always silent (`/`, the OS temporary directory), while
  `~/.basou/portfolio.yaml` is there but cannot be read. The notices hold no
  path of a workspace, no name and no recorded text; those that leave the
  operator something to decide ask the session to tell them. The same hook
  serves Codex and Claude Code. The Stop hook gives none of these notices.
- **`basou orient` says how many recent Codex sessions no workspace imports.**
  "Is this current" gains one line when Codex sessions started in the last
  seven days near a basou workspace (in one that is not registered, a linked
  worktree with a `.basou/`, the folder holding a workspace's repository, a
  folder outside git inside a declared source root, or a subdirectory of a
  declared one that holds a `.basou/` of its own) match no registered
  workspace's source roots. The SessionStart hook hands it over with the rest of
  the position. The line holds a number and no name or path, and is never
  withheld. It takes its room from the note that other hosts' freshness cannot
  be judged here, which is left out where both do not fit. It is not shown
  without a registry basou can read.
- **`basou view --portfolio --check` marks those directories with `*` and lists
  them first**, and says `(no longer exists)` of a listed directory that is
  gone. The counts and the exit code are unchanged.
- **`basou init` and `basou orient` say when a workspace is not registered**:
  `init` on stderr, with the command that registers it, where `add` would not
  refuse it as a worktree or a declared source root (its stdout is still one
  line), `orient` in a first line on stdout.

### Changed

- **A registry whose `version` is not `1` is refused.** basou read
  `~/.basou/portfolio.yaml` without looking at `version`; one that is present
  and is not the number `1` (a quoted `"1"` and an empty value included) is now
  refused, naming it. basou writes only `version: 1`, and a file without one
  is still read. `docs/spec/compatibility.md` lists this under "A layout basou
  never creates may come to be refused". With such a file:
    - `basou portfolio` (`--json` too), `basou view --portfolio` and `basou
      refresh --portfolio` exit non-zero;
    - in a member repository without a `.basou/` of its own, the commands that
      work on a workspace's store say the file is ignored and, as with no
      registry, most of them fail (`basou orient`, `status`, `note`,
      `refresh`, `verify`, `task`, `decision capture` and the like);
    - `basou board measure` reports the portfolio under `not_found` and exits
      non-zero;
    - `basou orient`, `basou refresh`, `basou protocol sync` and `basou board
      record` go on without checking for the names of other registered
      workspaces, and say so on stderr: `basou orient` withholds no line, and
      `basou board record` records an input it would have refused;
    - the SessionStart hook hands over no position and says the file could not
      be read, and the hooks still exit `0`.
- **A registry that is there but cannot be used is said on stderr** by `basou
  orient`, `basou refresh` and `basou protocol sync`, with the reason. They
  went on without a word, `basou orient` printing the lines it would have
  withheld. `basou board record` gives the reason too. A registry that cannot
  be opened is reported by its name, where the error named no file.
- **A folder outside git that directly holds a workspace's repository is no
  longer told to run `git init`.** The error says to run the command inside
  the repository instead and, for a command that works on a workspace's store,
  how the operator declares the folder. The home directory and the folders
  above it are told as before. The exit code is unchanged.
- **A folder outside git that a registered workspace declares as a source
  root now resolves to that workspace.** The folder that holds a workspace's
  repositories, declared in `import.source_roots` so the sessions started in
  it are imported, is now also where a session or a command opened there goes:
  `basou orient`, `note`, `decision capture`, `task new`, `refresh`, `status`
  and every other command that works on a workspace work on the declaring
  workspace there, and the SessionStart and Stop hooks speak for it, where
  before they failed with "Not a git repository" (the commands exiting
  non-zero) and the hooks said nothing. It applies only when the workspace is
  registered in `~/.basou/portfolio.yaml`, exactly one registered workspace
  declares the folder through its own manifest (not a linked `.basou/` or
  manifest), every registered workspace's manifest that is present can be
  read, the folder is not the root directory `/`, the home directory or a
  folder above it, it holds no other registered workspace and no source root
  another one declares, and the workspace or a member repository it declares
  (a declared source root that is the top folder of a git repository) is
  directly inside it. A folder outside git below a declared one does not
  resolve, and a workspace view still takes precedence. Commands other than
  the hooks say on stderr where the folder resolved. A folder a readable
  manifest declares that does not resolve gets a message saying so instead of
  the advice to run `git init`, and so do `basou init`, `exec`, `run` and
  `project new`, which never resolve elsewhere. This is a move from a non-zero exit to `0` that
  `docs/spec/compatibility.md` now bounds ("A directory outside git may come
  to resolve to a registered workspace").
- **`basou view --check` no longer reports an overlap that puts a
  workspace's `.basou/` in no repository but its own.** A workspace inside one
  of its source roots was always an `overlap`, which exits non-zero and stops
  `basou view --portfolio` from starting. It is not one when git finds no
  repository at the source root or at the folder directly holding the
  workspace, and the workspace's `.basou/` is a plain directory — the folder
  of repositories above, once declared. Where git cannot tell, or `.basou/` is
  a link or missing, it is still reported as an overlap.
  `docs/spec/compatibility.md` bounds this in one direction only ("The
  portfolio safety check may stop reporting an overlap where it can show there
  is none"). With `--portfolio` and no
  `--workspace`, `--check` also notes each declared folder outside git that
  does not resolve to a workspace, and why; a note never sets the exit code or
  stops a start.
- **The hooks resolve their workspace quietly, and the member lookup names no
  other workspace.** The notes saying where a view or a member resolved, and
  the notes that `~/.basou/portfolio.yaml` is being ignored or that a
  registered workspace's manifest could not be read, are no longer written to
  stderr by the hooks. A repository that two registered
  workspaces declare is reported with how many declare it, not their names,
  and a registered workspace whose manifest cannot be read is skipped without
  naming it (`basou view --portfolio --check` names it).

## 1.8.0 — 2026-12-10

### Added

- **`basou import codex` and `basou refresh` say what the Codex sessions tree
  held.** The import prints a `Codex rollouts:` line counting the rollouts
  found, plain and compressed, how many started outside the source roots, and
  how many in a directory below one, which are not imported either;
  `basou refresh` prints the same on a `codex rollouts:` line. When a rollout
  could not be read, does not open with a `session_meta` record naming a
  session id and a cwd, or was recorded in a source root by a Codex newer
  than the newest version basou was checked against (0.169.1), a line says so,
  as the rollout format may have changed. Nothing stops. `basou import codex
  --json` carries the counts as `rollouts` (`plain`, `compressed`,
  `unreadable`, `unrecognized`, `outside_roots`, `below_roots`,
  `newer_than_checked`, `newest_version`), and `basou refresh --json` as `rollouts` on the Codex
  import's result, with the keys in camelCase. Before, nothing said how many
  rollouts the import passed over, or why.
- **`basou import codex` (and `basou refresh`) records the files a Codex
  session changed with `apply_patch`, and the decisions its questions
  settled.** Codex writes a `FileChange` record when `apply_patch` changes
  files; from each one whose status is `completed` the import derives a
  `file_changed` event for every file it lists: an `add` is `added`, an
  `update` is `modified`, a `delete` is `deleted`, and an `update` with a
  `move_path` is `renamed`, its `old_path` the previous path
  (`docs/spec/schemas.md` §7.2). The paths join the session's
  `related_files`, so the import's warning about files outside the source
  roots, `basou orient`, the handoff and the report see what Codex edited. A
  `request_user_input` question whose answer is one of its own options, word
  for word, becomes a decision titled `<question> -> <answer>`, as a Claude
  Code question does; an answer given in other words does not. The Codex
  import also reads the hooks' observations now, so a file a Codex session
  changed through the shell joins its `related_files` once its hooks observed
  it, and when `.basou/tmp` is refused it says so, as the Claude Code import
  does. A Codex session's label counts commands and files apart
  (`codex <span>: N commands, M files`). Before, a Codex session recorded only
  its commands, and a rollout with no command was not imported.
  `rollouts` gains three counts, each said on a line of its own when it is not
  zero: `unread_file_changes` (file changes a record held that were not
  recorded: the record is not completed, or the change is in a shape basou was
  not checked against), `patches_without_file_changes` (rollouts that call
  `apply_patch` with no `FileChange` record, as an older Codex, or Codex run
  from another tool, may write none, and a patch that failed leaves none) and
  `unread_user_inputs`
  (`request_user_input` calls that were not read, or only in part), in
  camelCase in `basou refresh --json`. They count within the rollouts the
  import read that time.
  Past sessions can change on the next refresh. A rollout passed over before
  for having no command is imported when it holds such a file change or
  decision. A Codex session already imported gains them only when it is
  re-derived: in place, when its rollout grows, keeping its ids, or under
  `--force`, which replaces it and its events under new ids, breaking every
  reference to them, and is not a way to fill in past sessions. Nothing on
  disk tells a session imported before from one that changed no file. The
  counts drawn from sessions (`basou stats`, a board's effort) can grow for
  past days as these sessions arrive.
  A Codex desktop-app thread can go on under one session id for days, until
  it is archived. Its observation is measured from its first start, so what
  anyone else changed or committed in the same repository meanwhile (the
  operator, a Claude Code session) is in it too (`docs/spec/schemas.md`
  §5.2).
- **`basou hook install codex --stop` registers a Codex Stop hook.** It runs
  `basou hook stop --block` from `~/.codex/hooks.json`, beside the SessionStart
  hook, and reminds a Codex session to record its decisions and next step as
  the Claude Code Stop hook does: a session that changed at least
  `--min-edits` files (2 by default) or answered a `request_user_input`
  question in words other than its options, and ran no capture command.
  `--require-review` and `--min-edits` pass through to it. It is always the
  blocking form, since Codex takes a Stop hook's message only as a block, and
  the message opens with a line saying it comes from basou's Stop hook, not
  from the user. The rollout is read as the import reads it: commands, the
  files each `completed` `FileChange` lists, and the free-form answers. A
  review reminder is given once per ship, found again by its mark in the
  rollout, where Codex records what the hook said. Codex alone also counts
  toward the capture reminder the files the git observation recorded as
  changed since the session started, since a session that writes through the
  shell leaves only commands in its rollout. That count covers the workspace's
  repositories, so a change someone else made in that time is counted too and
  a session that only read can be reminded; the reminder then says git shows
  the files changed, not that the session edited them. The review reminder
  counts patched files only, and a ship a script makes is taken to follow the
  edits the same script made. Protocols
  synced into `~/.codex/AGENTS.md` after a session started are handed to it
  once. The hook speaks only for a workspace registered in
  `~/.basou/portfolio.yaml`, records the session's file changes through git
  as in Claude Code, and passes a session the desktop app runs on its own
  (`transcript_path` null) without reminding or observing it. `basou hook
  status codex` reports the Stop hook, its mode and whether Codex has trusted
  it, and `basou hook uninstall codex` removes it with the SessionStart hook.
  Codex asks you to review and trust the new hook once. Without `--stop`, the
  install does what it did and leaves a Stop hook already there as it is.
- **`basou protocol sync codex` renders the standing protocols into
  `~/.codex/AGENTS.md`.** `basou protocol sync`, `list` and `unsync` take the
  tool as a positional argument: `claude` (the default, `~/.claude/CLAUDE.md`,
  as before) or `codex`. The block is the one Claude Code's file gets, so a
  Codex session reads the same protocols at its start. `--target` still
  replaces the file only, now of the tool chosen. `basou protocol list` with
  no tool reports both files, Claude Code's first as before, then Codex's on
  lines that start with `Codex` (the indented details under its block line
  aside), with whether the Codex Stop hook is registered in the blocking form
  and trusted; a tool, or `--target` alone (Claude Code's file), lists one. It
  also says when `AGENTS.override.md` beside Codex's file holds text: Codex
  then reads that file instead, so a Codex session does not read the block at
  its start (checked against Codex 0.169.1, which passes over an empty or blank
  override). `protocol sync codex` refuses when
  `~/.codex` does not exist. `basou channel clear codex` leaves a protocols
  block in the file as it is, and its message no longer says that nothing
  basou wrote remains there. `docs/spec/schemas.md` §4.2 no longer says that
  nothing renders into that file, and neither does the published
  `manifest.schema.json` in the description of the retired `channels.codex`;
  the description of `policies.confidential` there now names a future writer
  of a workspace's provenance as the one that must consult it. Both are
  descriptions only, so the schema keeps its `$id`.

### Changed

- **`basou review-gaps` no longer binds a unit of work to a Codex session
  that committed in the same repository itself.** A Codex session is read as
  a cross-model review and its own commits form no unit of work, so one that
  examined the diff and then committed its own work was taken as a review of
  a later Claude Code commit in the same repository: the unit was listed to
  confirm (`candidate`) with no review having happened, and the more code
  Codex wrote, the further the gap count fell. A Codex session that ran a
  `git commit` of its own within the window (the `--window` hours up to the
  unit's first commit) in the unit's repository now never binds that unit. A
  commit is recognised as a committing session's is, by a line containing
  `git commit`; one observed to fail does not count, one whose outcome was
  never recorded does, and one whose repository basou cannot read from the
  command line (a heredoc, a `$(...)`), which a committing session would
  report as `unknown`, counts in every repository the session examined. Such
  a session is still cited when it is nearby, having ended before the unit's
  first commit as a review must: when no other session binds the unit, the
  unit is `near_unbound`, a gap, and the session is cited with `alsoAuthor:
  true`; the text report marks it `(also committed)` and says why. When
  another session binds the unit, it stays a `candidate` and its reviews
  cite only the sessions that bind it, so such a session drops out of them.
  Every `--json` payload states the rule as `reviewerRule`: `sources`, the
  session sources read as a review (`codex-import`, as before), and
  `alsoAuthorBinds` (`false`). No count is renamed; for the same trail a unit
  can move from `candidate` to `near_unbound`. The `review_gaps` method of
  `basou board measure` is now 3, so on every board the next measure fires
  the axis review's trigger (e) once, as a raised method does, and the next
  record marks the `review_gaps` section `method_changed`.
- **`docs/spec/generated-markdown.md` now describes open tracks and voided
  decisions.** Its templates showed neither, though `decisions.md` has
  rendered a voided decision since 0.18.0 and the generated views have
  carried tracks since 0.19.0.
  `handoff.md` lists the open tracks after the latest decision, newest first:
  each with its full decision id and, when recorded, its rationale on one
  line, at most ten, then the line that says how to close one. The
  orientation opens its forward section with the tracks chosen the same way,
  adding those of any host joined through `~/.basou/hosts.yaml`.
  `decisions.md` marks a track `[TRACK]`, and keeps a voided decision, its
  heading struck through and marked `[VOIDED]`, with the void's reason and
  the decision that superseded it when the void recorded them. The spec now
  shows each of these. What basou writes is unchanged.
- **The compatibility policy states when the import envelope's version
  moves.** What `basou session import` accepts, meaning the payloads the
  published `session-import.schema.json` accepts, may narrow within `1.x` only
  as the consequence of a durable format narrowing under the gated rules of
  `docs/spec/schemas.md` §7.3. A narrowing of the envelope alone, or a new
  required field in it, waits for `2.0`. When what it accepts narrows, the
  version moves, whether the narrowing is in the envelope's own fields or in
  the event union it embeds; when it only widens, the version stays. A
  release that moves the version names what is newly refused. The policy also
  states what the importer does today: a payload holding a value the envelope
  does not accept is refused as an invalid payload, whatever version it
  names, and a `command_executed` event at `0.2.0` or above whose
  `duration_ms` is `0` is refused by the import, but not by its `--dry-run`,
  without moving the version. What the importer does is unchanged.
- **The compatibility policy covers the SDK's diagnostics.** The shape of a
  `WorkspaceDiagnostic`, the fact that a diagnostic changes nothing about the
  read, and the reports of the entries a read does not follow are guaranteed;
  the wording of `message`, and any other condition a read reports, are not.
  A diagnostic does not mean that a record was dropped. The SDK's
  documentation says the same, and what the SDK does is unchanged.
- **`docs/spec/schemas.md` states how the `.basou/` YAML files are typed.**
  They are YAML 1.2, typed by the core schema, and each field has the type
  the published JSON Schema gives it. A reader that resolves YAML 1.1 types
  reads some values as dates, booleans or numbers, and a writer of these
  files, such as a producer placing approvals or a hand edit of
  `manifest.yaml`, writes timestamps as strings. Directives, tags and how a
  value is written are outside the format. What basou writes and reads is
  unchanged.
- **`docs/spec/schemas.md` states what a change to a shared constraint
  moves.** A constraint defined once and used by several formats, such as the
  shape of a timestamp, is part of each of them, so changing it moves the
  version and `$id` of every durable format that uses it, as the timestamp
  narrowing did. A rebuildable cache that uses it does not move.

### Fixed

- **`basou import codex` reads the rollouts Codex compressed.** Codex
  replaces a rollout some days old with a zstd-compressed copy
  (`rollout-*.jsonl.zst`), which the import did not see, so a session whose
  rollout was compressed before the next import was never imported, and
  `basou import codex --session <id>` said it was not found. A rollout is
  read now in either form, the plain one when both are present. A compressed
  one is decompressed in memory only, every zstd frame of it, and one cut
  short is counted as unreadable rather than read in part. A session imported from a compressed rollout records the size it
  decompresses to as `source.source_size_bytes`. Codex trims a rollout as it
  compresses it, so a compressed rollout that decompresses smaller than its
  session recorded is counted as already imported, not reported as shrunk;
  one that decompresses larger is re-imported in place, as a grown rollout
  is. Decompressing needs the zstd that Node.js has from 22.15. On an older
  Node.js, which basou still supports, no compressed rollout is read: the
  import and `basou refresh` count them as unreadable and say Node.js 22.15 or
  later reads them. `basou refresh --watch` notices a newly compressed
  rollout, and the capture coverage of `basou view --portfolio --check` counts
  compressed rollouts as the import reads them.
- **A Codex rollout that cannot be read is counted as unreadable.** Before,
  the import skipped a rollout it could not open without a word, and the
  capture coverage counted it as uncaptured. It is counted as unreadable now,
  so the coverage withholds its verdict on it instead. When it is the one
  `basou import codex --session <id>` asks for, the import fails, as it does
  for one not found.
- **`basou import codex` takes a session started in a source root spelled
  another way.** Codex records the cwd as it was given, a symlink not
  followed, and the import took a rollout only when that cwd equalled a
  source root string for string, so a session started in `/tmp/x` was passed
  over without a word for a root declared as `/private/tmp/x`. A rollout's cwd
  is now a source root also when both resolve, through `realpath`, to the
  same folder; `--project` follows the same rule. A cwd inside a source root
  is still not imported, and the string match still takes a root that no
  longer resolves. A session passed over this way is imported on the next
  refresh, keeping the cwd as Codex recorded it. The capture coverage of
  `basou view --portfolio --check` applies the same rule to Codex rollouts,
  and a Claude Code transcript is still matched string for string; a cwd the
  two place differently is reported once for each reason.

## 1.7.0 — 2026-12-07

### Added

- **An edit made by hand inside the protocol block is kept, not silently
  overwritten.** `basou protocol sync` regenerates the block and
  `basou protocol unsync` removes it, and either used to lose an edit made
  inside it without a word. When the block's text no longer matches its stamp,
  or basou cannot tell (the stamp line is missing, or is not exactly what
  basou writes, or the block holds lines above it that basou does not write),
  and the command would discard that text, it first keeps the block as it was,
  between the markers, in `<target>.basou-edited-<digest>` beside the file,
  with the file's permission bits. It then says on stderr where the copy is
  and when it was kept, and to put the change in the source file and sync
  again. The same text is kept once and no file is overwritten. The command
  still writes, and its exit code is unchanged; when the copy cannot be kept,
  nothing is written and the command fails as on any failed write.
  `basou protocol sync --dry-run` says when a sync would discard such an edit,
  and while a copy exists, `basou protocol list` and every
  `basou protocol sync` name it and when it was kept.
- **`basou protocol list` says what a delivery to a running session depends
  on.** Under an installed block it says when the text last changed and the
  token a delivery of it carries, or, for a block without a readable stamp,
  that running sessions are handed nothing until the next sync; that an
  empty block has nothing to hand; whether the text is what basou last wrote,
  and whether a sync or an unsync would discard it; whether the sources
  render the same text, and when they do not, that the change reaches no
  session until a sync; and whether basou's Stop hook is registered, read as
  `basou hook status` reads it. A source that is missing, unreadable or holds
  a marker line is reported as not compared, and list exits as it did. What
  depends on a session (when it started, whether the file changed since,
  whether it was already handed this text) is not shown.

### Changed

- **The stamp's digest is taken of the protocol text as it reads back from
  the block**: LF line ends, without the blank lines that open it or the
  whitespace that ends it. Before, it was taken of the text as written, so
  with a CRLF source an untouched block did not match its own stamp. The
  digest is unchanged for rendered text with LF line ends that opens and ends
  with a non-blank line. It changes when a source has CRLF line ends, when an
  untitled first source is empty or opens with a blank line (a line holding
  only a BOM counts as blank), or when the last declared source is empty or
  whitespace-only: then the first sync after upgrading changes the stamp's
  digest and dates it now, so running sessions are handed the set once.
  Until then a block an earlier basou stamped is still taken as untouched.
- **The Stop hook hands no session a protocol block edited by hand.** A block
  whose text does not match its stamp is unsynced, as an edit to a source
  file is, and is not delivered until a sync rewrites it. A sync that discards
  such an edit dates the stamp now, even when the synced text is the stamped
  one, so a session that read the edited text at its start is handed the
  synced set once.

### Fixed

- **Recorded text can no longer act on the terminal, or hide from the reader,
  wherever basou shows it.** 0.51.0 showed a recorded file path with its
  control characters as visible escapes and left the rest of the recorded text
  as it was. A command line, a session label, a task or decision title, a
  note, a decision's rationale or a working directory imported from a
  transcript could still carry an ESC byte, which a terminal reads as an
  instruction (change the colour, clear the screen, rewrite the window title);
  a line break that printed a line reading as one of basou's own; or a
  zero-width or direction mark that made two different names look the same.
  Every place basou shows recorded text now applies one rule:

  - **The characters.** C0 and C1 controls, DEL, U+2028 / U+2029 and the
    bidirectional controls (U+202A-U+202E, U+2066-U+2069), as for file paths
    before; and, for file paths too, the characters a terminal does not show
    (U+061C, U+200B-U+200F, U+2060-U+2065, U+FEFF) and a surrogate not in a
    pair. This is the set the board page already used. Each is shown as an
    escape: `\n`, `\x1b`, `\u200b`. The zero-width joiner and non-joiner are
    escaped as well, also inside an emoji sequence or a script that uses them.
  - **One-line fields in the terminal** (the titles, labels and working
    directories `session`, `task` and `approval` print, and the replies of
    commands) show a line break as `\n`.
  - **One-line fields in a generated document and in the position** (the
    headings, titles, labels and table cells of `handoff.md`,
    `decisions.md` and `basou report`, and the lines of `basou orient`)
    collapse white space -- a line break, a tab, U+2028 / U+2029, a byte
    order mark -- into one space first, as before, and show the rest of the
    set as escapes. A file path and a decision's void reason are not
    collapsed: a line break in them is shown as `\n`.
  - **Text whose line breaks are part of it** (a command line in
    `basou session show`, a task's body, and in `decisions.md` a decision's
    rationale, alternatives and rejected reason) keeps its line feeds and
    tabs. In `session show` its later lines are indented, so a recorded
    command can no longer print a line that reads as an event of the
    timeline. A track's rationale in `handoff.md` and in the position is
    still collapsed onto one line and shortened.
  - **A shortened text** (an approval's reason in `approval list`, a note in
    `session show`) is cut between characters, never inside an emoji.

  Where: `basou session show` and `session list`; `basou task list`, `show`
  and the replies of `task new`, `task delete` and `task archive`;
  `basou approval list` and `show`; the previews and results of
  `basou decision capture` and `basou review record`, and the reply of
  `basou decision record`; `basou decision gaps` and `basou review-gaps`
  (including a repository named after a recorded working directory);
  `basou orient` and the
  position a session reads at start; `handoff.md`, `decisions.md` and
  `basou report`; the `basou view` page (session list and detail, timeline,
  tasks, portfolio cards); and the capture-coverage lines of
  `basou view --check --portfolio`, which printed a recorded cwd as it was.
  The stored records and every `--json` output keep the text as it was given.
  The display is still not reversible: a backslash is not escaped.

- **`basou protocol list` says when the block's markers are malformed.**
  Before, it said the block was not installed.

## 1.6.0 — 2026-12-06

### Added

- **A board's record can hold the milestones the operator decided:
  `course`.** `basou board record` takes an optional `course` in its input:
  a list of milestones, each with an `id`, a `name`, a `state` (`closed`,
  `dropped`, `current` or `next`), a `source` saying where it was decided,
  and optionally a `stream`, a `why`, the conditions of its end
  (`done_when`, each `met`, `not_met` or `unverified`) and, for a closed or
  dropped one, the day it ended (`closed_on`) and what came of it
  (`result`). The record holds it as given; a record of an input that leaves
  it out holds none. It is not covered by the digest, and the `diff` of
  `basou board record --json` does not list it. A milestone's state and a
  condition's state may grow, as a cell's state may. A basou before 1.6.0
  refuses `course` in the input and reads a record that holds it.
- **The board page draws the course** under the summary, as a copy of the
  day of the record: each stream headed by its line (closed, now, next),
  then each milestone with its conditions and source, when the current and
  next milestones last changed, and a mark on each condition judged
  otherwise than in the record before. `basou board guide` names the
  current and next milestones of the last record that holds them, carries
  each into the template as a `previous` to write again, and says how to
  copy them from the operator's rulings.

### Changed

- **The words at the top of the board page say when the board was recorded
  and how to make a new one.** On a record's page they read "This board is
  the record of <time>. To make a new one, send this to the AI working on
  this project:", and the request to copy stands apart from them, with its
  button. On the board measured now they name the time of the latest
  record. The time is the one the record holds, and none is named where the
  record could not be read. Beside "Measure now", the page says what it
  counts before it is followed: commits, sessions and the like, now,
  without waiting for a record, with no AI judging anything and nothing
  recorded; the footnote of the board measured now says the same. Before,
  the top began with "This page records nothing".

## 1.5.0 — 2026-12-05

### Changed

- **`handoff.md` no longer says no task is pending when a task file could not
  be read.** "Work to do next" says `(tasks on record, some unreadable --
  pending unknown)` when no readable task is open but a task file could not be
  read, and adds `(and N task files could not be read -- what they hold is
  unknown)` under a list of pending tasks, as `basou orient` does for tasks in
  flight. Before, handoff folded this state into `(no pending tasks)`, as
  orient did before 0.45.0; a task file that cannot be read may hold an open
  task, and `handoff.md` is read by others who cannot tell. Where every task
  file is read and none is open, handoff still says `(no pending tasks)` and
  orient `(tasks on record, none in flight)`: 0.45.0 kept that difference on
  purpose, and it stays.
- **An import that finds its source log shrank no longer recommends
  `--force`.** It says the session keeps what it recorded, and that `--force`
  would rebuild it from the shorter log under a new id, losing what the log no
  longer holds. The count of shrunk sources, `--json`, and what `--force` does
  are unchanged.

### Fixed

- **A decision's linked file is looked for where `decisions.md` looks for
  it.** `basou decision record --linked-file` and `basou decision capture`
  judge whether a relative linked file lies outside the project's
  `source_roots` from where `decisions.md` finds it (the repository root,
  then each declared source root), not from the directory the command ran
  in. A relative file found only from that directory, which `decisions.md`
  shows as `(missing)`, now gets a line on stderr saying so, while it can
  still be passed again. The path is stored as passed, as before. Both
  warnings count and list each path once, however often it is passed.
- **A file under a source root that is itself a symlink pointing elsewhere
  is no longer taken for another project's file.** The import warning, the
  note in `basou orient`, and the linked-file warning count a file that is a
  symlink in-root when either where it sits or what it points at is under a
  source root; before, only what it pointed at counted. A file below a
  directory symlink is still judged by where the directory points.
- **Observing a session and taking a git snapshot no longer rewrite the
  repository's git index.** Since simple-git 4, a `GIT_OPTIONAL_LOCKS=0` the
  caller had set did not reach the git basou runs, so a `git status` (the
  snapshots of `basou exec` and `basou run`, and the start of a session's
  observation) refreshed the index and wrote it back, taking the
  `index.lock` a `git commit` running at the same time needs. basou now
  passes `GIT_OPTIONAL_LOCKS=0` itself. The observation's diff against the
  working tree writes the index it reads even so; it now reads a copy made in
  `.basou/tmp` and removed after the diff, with `core.splitIndex` off so that
  no shared index is written into the git directory either. The copy keeps
  the index's modification time, so git reads the content of the same entries
  it would read from the index itself, and a copy a stopped hook left behind
  is removed by a later diff. What is observed is unchanged. A file whose
  content is unchanged but whose stat data is stale is now read again at each
  observation, until the repository's own git refreshes the index. A copy that
  cannot be made fails the diff that needed it: at the `stop` hook that pass
  of the observation fails and keeps the files it observed before; at the
  `session-start` hook the files already dirty are recorded from the other
  two readings (`git status` and the untracked files). The other `GIT_*`
  variables a caller has set still do not reach git. The `session-start` hook
  now checks `.basou/tmp` before it runs git, as the write at its end did.
- **`basou run` records a file the run copied when `diff.renames` is `copy`
  or `copies` and the file it came from changed too.** git reports such a
  file as a copy (`C`) of the one it came from, and a copy was dropped, so
  the new file was in neither the run's `file_changed` events nor its
  `related_files`. A copy whose original did not change was recorded
  already: git reports it as an addition (`A`). It is now recorded as
  `added` at its new name, which is what `added` already means: the path is
  new. The set of `change_type` values is unchanged.
- **`basou import claude-code` (and `basou refresh`) no longer records a file
  change for an edit that failed.** An `Edit`, `Write` or `NotebookEdit` call
  produced a `file_changed` event, and its path joined the session's
  `related_files`, whatever its result: a call that failed (an `old_string`
  not found, a write before a read, a refusal) was recorded as if it had
  touched the file. Now one comes only from a call whose result arrived
  without an error. A call whose result has not arrived (it waits for
  approval, or the session stopped) produces none until a result without an
  error arrives, so a transcript that grows only adds them. The event still
  says that a call named the path, not that it changed the file
  (`docs/spec/schemas.md`). A session an earlier basou imported may hold such
  events. When it is re-derived in place (its transcript grew, or it held
  copies), they go, one for each call the re-derivation leaves out with the
  same time, path and change type, and its id and the ids of its other events
  are kept. `basou import claude-code` and `basou refresh` say how many file
  changes went, and `--json` carries the count, of events rather than of
  sessions as the copies' count is: `dropped_file_changes_count` on the
  import, `droppedFileChangesCount` on its result in `basou refresh --json`.
  A session whose transcript does not change is not re-derived and keeps
  them, and so does one with no command or decision whose every file change
  came from such a call, which now derives nothing and is left as it is;
  nothing on disk says which basou derived a session.
  `@basou/core` adds `claudeTranscriptToImportDerivation`, which returns the
  file changes it left out beside the payload, and a `withheldDerived` option
  on `reimportPreservingId`, whose result counts what it dropped under it in
  `droppedWithheldCount`.

## 1.4.0 — 2026-12-04

### Changed

- **A record's board page counts more of what it holds.** The tiles at the
  top add the cells shelved, the cells partly done, and the decisions of the
  trail with those not voided under them. The open tracks and the decisions
  say how much they moved since the previous record. Under the matrix a row
  says how many lanes are done, and partly done, at each stage. Every lane
  gets a mark: in operation, or else the furthest stage it reached with its
  state (`03 partly`, titled with what the stage means), or not started; a
  lane with a shelved cell is marked so. A ratio under the composition is
  drawn as a percentage (`138.5%`), the ratio itself in its title.
- **The milestones' labels no longer run into each other or into the running
  total.** Each milestone is numbered as in the list under the charts, which
  is now an ordered list. A label that finds no row with room is drawn by
  that number instead, and one that finds no room even for that is not drawn
  (the title of its mark names it, on the running total the title of its
  day, and the list keeps it); before, it was drawn in the last row over
  another. On the running total the labels go in a band of
  their own above the plot, where the line and the dashed milestone lines do
  not reach.
- **A record's board page marks what was measured another way since the
  previous record.** A section of the measurement whose method (`methods`)
  differs from the previous record's gets a mark on its heading (the repos,
  the components, the effort) or under its tile (the open tracks and the
  decisions for `trail`, the sessions for `integrity`), and the footnotes list
  each such section with the version it was and the one it is: what moved in
  it may be the method's doing as well as the work's. The repos table says, in brackets after a repo's commits, files and
  uncommitted, how much each moved since the previous record, by the repo's
  path.
  - These are drawn from the record and the previous one as the page reads
    them; nothing is added to a record, to `board.yaml`, or to what `basou
    board measure` and `basou board record` print. The board measured on the
    spot (`/board?live=1`) has no previous record and draws none of the
    moves or the marks.

- **`basou board guide` makes every `http` observation in one block.** It
  used to give each observation a block of its own, after a block that wrote
  the script that reads what a GET got, so a board of many such observations
  asked for as many runs, and each asked for its URL again even when another
  observation had just got it. Now one block writes the script, then, for
  each URL in the order it is first declared, makes its GET once and right
  after it reads what it got for each observation that declares it, and
  prints one JSON object of the entries by key, whose entries go under
  `observed` as they are. The GETs are made one after another, never at
  once, since requests made at once to one host can be answered 429; the
  guide says how long the block may take (20 seconds for each URL) so that
  the shell tool's time limit can be set longer. A shell that stops at a
  failing command still makes every observation, and an observation whose
  read printed nothing is left out of the object, the guide saying to write
  it with a null and why. The script itself, its name, and each entry are
  the same as before; each observation's section still says what it reads.

## 1.3.1 — 2026-12-03

### Changed

- **`basou hook stop --require-review` reminds about a ship once.** The
  reminder that a session shipped code without recording a review used to
  come at the end of every later turn until a review was recorded, including
  turns that shipped nothing, because the hook counted every ship and every
  file edit in the part of the session it reads. Now the reminder names the
  newest ship it covers, with a `basou:review-reminded:` mark carrying that
  ship's tool-use id, and the hook reads the mark back from the transcript: it
  reminds again only for a ship made after the one the last reminder covered.
  The file edits counted against `--min-edits` are those made after that
  earlier ship and before the newest one; an edit made after a ship counts
  toward the next ship. So a later turn that shipped nothing gets no reminder,
  and neither does a ship made after fewer than `--min-edits` further edits,
  such as merging the pull request a reminder was about with no file edits in
  between.
  - Only edits made with the file-edit tools count, as before: a change made
    through the shell (a heredoc, sed, a script) does not. The old rule
    counted every file-tool edit in the session, so a ship whose changes were
    all made through the shell was sometimes reminded about on the strength of
    earlier edits; now the edits made before a ship already reminded about no
    longer count toward a later one.
  - Since a ship is reminded about once, a review that returns after the
    reminder is not prompted again: the reminder now says to record it when it
    returns. A review recorded in the part of the session the hook reads still
    silences the reminder for every ship, before or after it.
  - The mark is read from the records the agent was shown, where Claude Code
    records a blocking hook's reason (`--block`, the form `basou hook install
    --block` registers). Where a reminder is not recorded there, as may be the
    case without `--block`, it is given again on later turns, as before. A
    ship whose tool use carries no id is also reminded about as before, and a
    session already reminded before this version may be reminded once more,
    since that reminder carries no mark.
  - For a given session record, the hook gives a reminder only where the old
    rule would have given it too. This is a change to when the reminder is
    given, which `docs/spec/compatibility.md` lets change within `1.x`: the
    gate stays opt-in, `--block` and the hook's exit code are unchanged, and
    so are the capture reminder and the protocol delivery.

## 1.3.0 — 2026-12-03

### Changed

- **The session-start hook withholds the lines that name another registered
  workspace, not the whole position.** It used to print nothing at all when
  any line of the position named one, so a session lost its next step and its
  freshness verdict over a single path or title -- and nothing told it so. Now
  each run of such lines is replaced by one line saying how many
  (`- (withheld: 2 lines)`, indented as the first of them), and a line under
  the generated line says how many were withheld in all and that the session
  should tell the operator rather than go and read them. Neither names the
  workspace or the text that matched. A line is judged by the recorded texts it
  was made from, whole -- a title cut to fit can keep only the start of a name
  -- and then by the line as written, once more after the replacement (a
  workspace named like a word of the notice would be named by it). When the
  lines cannot be judged or replaced, or a name survives, the hook still prints
  nothing. The notice points at `basou orient`, whose stderr names the lines
  judged as the hook judges them.
- **`basou orient` prints the same withheld form on stdout**, since what it
  prints is mostly read by an agent in a session and the whole position now
  fits in what a session takes in. `.basou/orientation.md` keeps every line.
  With no registry to check against (`~/.basou/portfolio.yaml` missing or
  unreadable), stdout is the file's text, as before; when the lines cannot be
  withheld, stdout carries them and the warning says so.
- **The warning from `basou orient` and `basou refresh`** no longer says
  "Advisory only: nothing was withheld" -- untrue of the hook, which withheld
  the whole position. It names the file and its line numbers as before, then
  says those lines are withheld from what basou hands an agent session, that
  the file keeps them, and that the check matches names: a line describing
  another workspace without naming it is not withheld, and commands that print
  records as stored (`basou task list`, for instance) are not filtered.
  `basou refresh` now finds a name a cut hid in the file the way the hook does.
  The protocol block's warning is unchanged.
- `basou hook install`, replacing a hand-registered `basou orient`
  SessionStart hook, names two differences rather than three: both now
  withhold the same lines.

- **`basou orient` holds the position to a budget of 8,000 UTF-16 code units**
  (a JavaScript string's length, trailing newline included; the telemetry
  `--verbose` appends is outside it), and so to 24,000 UTF-8 bytes. A
  session-start hook hands this text to an agent session (with the lines that
  name another registered workspace withheld, it stays within 9,200), and
  Claude Code was observed to pass a hook's output whole only up to 10,000
  code units: past that it saved the output to a file and passed the session
  its first two kilobytes or so, which left out the forward section and the
  freshness verdict. A workspace with some eighty planned tasks had reached
  more than 54,000.
  - **Planned tasks are counted, not listed.** They were listed twice -- under
    "What is in flight" and again under "Where you are heading" -- and were
    nine tenths of such a position. The tasks heading now counts both kinds,
    `### In-flight tasks (in_progress 1, planned 80)`, and lists only the
    tasks in progress; the forward section says how many are planned and that
    `basou task list --status planned` lists them. With none in progress and
    some planned, the line under the heading is `(no tasks in progress)`.
    What the forward section falls back to when nothing gives a direction is
    decided as before, by whether any task is planned.
  - **Each section has a share of the budget** and fills it in a fixed order
    -- paths, recent sessions, tasks in progress, pending approvals, suspect
    sessions, open tracks, host names. Each list stops at its first entry
    that does not fit and says how many it left out (`... +3 more`, with the
    command that lists them where there is one); the next list takes what
    room is left. The recent-direction digest of a session now also counts
    the changed files past the three it shows. The lines a section always
    carries stay whatever the share: the headings and their counts, the latest
    session and decision with their notes, the newest recent session, the
    recorded next step, and the freshness verdict.
  - **Recorded texts are cut where they were not.** A session label, a
    decision or track title, a task title and an approval's kind and reason
    are shown up to 200 code units, a host label up to 40; a list, host
    labels included, shows up to ten entries before it says how many more. A cut never ends inside a
    surrogate pair.
  - **The recorded next step is shown up to 1,000 code units** in the forward
    section, where it was cut at 200. The recent-direction digest still cuts
    notes and decision titles at 200.
  - Unchanged: the in-flight count `basou orient --quiet` and `basou refresh`
    print and `refresh --json` carries as `orientation.inFlightTaskCount`, and
    the count `basou view` shows, still add planned and in-progress tasks
    together; the sections keep their order; `handoff.md` still lists every
    planned and in-progress task under "Work to do next", and `decisions.md`
    every decision.

## 1.2.0 — 2026-11-30

### Added

- **`board_version` 4 of `basou board`'s `board.yaml`**, as
  [board.md](docs/spec/board.md) describes it:
  - an observation's `lane`: the lanes whose section of the board page draws
    it, one lane id or a list of them, as a measure's `lane`. It says where
    the observation is drawn, and nothing of a cell. A record holds it as a
    list.
  - `observe_groups`: notes shared by several observations, each group naming
    them by `keys`. The guide prints each group's notes once and points to
    them from each observation it names; the board page draws them once
    under the table of observations. An empty list is refused, and so is a
    group that names the same keys as an earlier one, in whatever order.
  - an `http` observation's `json_count_pointer` and `json_capture_pointer`:
    JSON pointers (RFC 6901, written as a `json_length` measure's `pointer`)
    into a body that is JSON. The value then holds `json_count`, how many
    entries the array or members the object it points at has, and
    `json_capture`, the string, number, `true` or `false` it points at; each
    is null when the body is not JSON, the pointer points at nothing or at
    JSON's `null`, or at what the read does not take. A pointer points at one
    place: it neither filters nor adds up.
- **A `part` cell's `unconfirmed`** in the input of `basou board record`:
  what of the stage's condition could not be confirmed from where the board
  is judged, and who or what could confirm it. Only a `part` cell takes one;
  it is not gated by `board_version`, so a board of any version can use it.
  `part` means and counts as before.

### Changed

- **`basou board init` prints a board of `board_version` 4**, so that what its
  comments name can be written in it.
- **`basou board guide`** judges a cell by whether the stage's condition was
  confirmed met for a surface: `part` (with `unconfirmed` for what is left
  that could not be confirmed) when it was for at least one, `unverified`
  when it was for none and a surface is left that cannot be confirmed (one
  checked and found not met included). Its template carries the previous
  record's `unconfirmed` beside each cell. It says which lanes draw an
  observation, prints the notes of `observe_groups`, and passes an `http`
  observation's pointers to its script, whose file name changes with what it
  holds.
- **The board page** draws an observation with a `lane` in each of those
  lanes' sections too, after the measures; names its lanes and its groups in
  the table of observations, with each group's notes once under it; draws
  `json_count` and `json_capture` as parts of an `http` value; and marks a
  `part` cell with an `unconfirmed` (its title says what). The tile and the
  lane's mark that counted the unverified cells count the cells to confirm,
  those `part` with an `unconfirmed` too, and say so: "Cells to confirm" and
  "has cells to confirm".

### Notes

- **A basou before 1.2.0 refuses a board of `board_version` 4**, the one
  `basou board init` prints from this release included. A board that uses
  none of what version 4 adds can say `board_version: 3`, and is read by
  1.1 too. Where a board is shared through git with hosts that run an
  earlier basou, keep it at 3, or bring every host to 1.2.0 or later before
  using what version 4 adds. A board whose version does not move changes in
  nothing. Moving a board from 3 to 4 moves its digest, which covers the
  version, and the first measurement after it shows `board_version` among
  the values that moved.
- **Where hosts of different releases record one board, `unconfirmed` is
  lost** in a record an earlier basou makes: it refuses the key in the input
  and does not carry it into its template. Bring every host to 1.2.0 or
  later to keep writing it.
- **`json_capture` takes a number only from -9007199254740991 to
  9007199254740991** (a larger one would be rounded as it is read; take a
  large id as a string with a `capture_pattern`), and a string only when it
  holds no control character and none a terminal hides. `basou board record`
  refuses another, and the guide's script gives a null for it.
- `record_version` stays 3: a record may hold these fields without its
  version moving, and an earlier basou reads it, passing over what it does
  not know.

## 1.1.0 — 2026-11-24

### Promoted

- **`basou board` is no longer experimental.** It was experimental from
  `0.65.0`. Its `--help` no longer marks it `[experimental]`, it no longer
  prints `basou board is experimental; its formats may change.` on stderr
  each time it runs, and `basou board guide` no longer calls it experimental.
  No shape changes with the promotion: `board_version` 3 and `record_version`
  3, as `0.71.0` gave them and `0.72.0` and `0.73.0` checked them, are what is
  now guaranteed.
- **What is guaranteed from this release**, as
  [compatibility.md](docs/spec/compatibility.md#the-progress-board-every-version-is-read-and-what-may-grow)
  states it: what [board.md](docs/spec/board.md) describes of `board.yaml`
  (`board_version` 1, 2 and 3), of the input `basou board record` reads, of
  the records it writes and has written (`record_version` 1, 2 and 3), and of
  what `basou board measure --json` and `basou board record --json` print. The
  four subcommands and their flags now follow the normal rules: they are not
  removed and do not change meaning within `1.x`. compatibility.md now names
  four guaranteed surfaces: a board's `board.yaml` and records are the fourth,
  files a command reads or writes outside `.basou/` where the document names
  them, and `basou board record` joins the commands whose JSON input is
  guaranteed.
- **What is not guaranteed:** what the commands print without `--json`, what
  `basou board guide` and `basou board init` print (the `board.yaml` init
  prints included), the words of a refusal and of anything on stderr, the
  strings a `--json` output holds for a person to read (a `not_found` entry's
  `reason`, and `detail` and `why` under `axis`; that each is there, and is a
  string, is guaranteed), the commands the guide prints to make an
  observation and their limits (how many items a listing reads, how long a
  request may take; what an observation's value is, board.md defines and is
  guaranteed), how the digest is computed from what it covers, the board page
  of `basou view`, and what `@basou/core` exports for the board.
- **Exit codes.** The four subcommands now follow the rule every guaranteed
  command does: `0` is success, and any other value is a failure, whose value
  may be refined within `1.x` ([exit
  codes](docs/spec/compatibility.md#exit-codes-zero-is-success-and-a-failures-value-may-be-refined)).
  They still exit `1` on every failure today. Their `--help` and board.md now
  say "not 0 (1 today)" where they said `1`. Because `basou board measure`
  exits non-zero when something was not measured, a field a later release
  adds, or a method it raises, can move a board's measurement across `0`
  either way, and a wider refusal by `basou board record` of an input that
  names another workspace moves an invocation from `0` to non-zero: the
  changelog says when a release does either.
- **What may grow within `1.x`** (compatibility.md's progress board section,
  items 1 to 8, and board.md's new section 7, What may grow): every
  `board_version` and every `record_version` is read, with the meaning it was
  written with, and a record is never rewritten; a new key or kind of
  `board.yaml`, or a new value of `kind`, `pick`, `of`, `on_missing` or
  `status`, comes with a new `board_version`; a record and each `--json`
  output may gain fields without its version moving (a built-in section added
  so fires the axis review's trigger (e) once on every board, and again
  whenever a basou of another release measures a board after the one that
  recorded it); a cell's
  `state`, an axis review's `triggers`, a component's `kinds`, the keys of
  `integrity.by_status`, and those of `review_gaps.by_verdict` (which may also
  lose one, with the `review_gaps` method rising) may gain values, with no
  value changing meaning; a built-in section's method rises whenever a value
  of it would be computed another way, a fix included, and a `trail_count`
  measure moves with the `trail` method; what `basou board record` refuses as
  naming another workspace may change with the rule it is judged by; and what
  basou never creates in a board's `records/` may come to be refused or
  passed over. A `not_found` entry's `at`, and an `at` under `diff`, name a
  place rather than a value of an enumeration. Anything else that would
  change these shapes waits for `2.0`.
- **A `trail_count`'s `status` takes the four task statuses it takes today**
  (`planned`, `in_progress`, `done`, `cancelled`) as the board's own list: a
  status the task format of `.basou/` gains is read in `board.yaml` only from
  a new `board_version`, as any new value of a key that enumerates its values
  is.
- **`--file -` and `--board -`.** `--file` on `basou board record` reads
  standard input for `-`, as it does with no `--file`. `--board` is not an
  input-file flag: it names the declaration, and `--board -` reads a file
  named `-`. compatibility.md's paragraph on `-` now says both.
- **What each state of a cell means is now in board.md** (section 3.3), where
  it is guaranteed; `basou board guide` says when to give each and points
  there. board.md also says how a basou reads a value it does not know: it
  draws it as written, and counts it as neither reaching a stage nor leaving
  one behind, as `unverified` does.

### Changed

- **A record of a board is a regular file, for every reader of the
  records.** An entry of a board's `records/` named as a record (a ULID with
  `.json`) that is a symlink or a directory is now passed over by `basou board
  measure`, `basou board record` and `basou board guide`, and each names it on
  stderr (`basou: records/<name> beside the board is not a regular file ...`).
  basou never creates such an entry. Before, `measure` and `record` read a
  symlink named as a record as the previous record, and took a directory so
  named as a record that could not be read, so a measurement was not
  complete and exited `1`; the board page listed both, and the guide counted
  both. The guide now also counts no record in a `records/` that is a
  symlink, which no reader reads. This is made in the release that promotes
  the board, before its guarantee applies, so that every reader of the
  records follows one rule from the start.
- **The board page draws a state of a cell it does not know by its name**,
  in the cell, where it drew an empty cell; a state named as something every
  JavaScript object has (`toString`, `constructor`) is drawn as that name too.
- **compatibility.md counts the rule a `repos` entry of `basou review record`
  is judged by among the ways an invocation crosses zero within `1.x`**, in
  "A value a flag refuses" and "A layout basou never creates may come to be
  refused", where it was left out though item 1 of the guaranteed surfaces
  already said that rule may change.

## 1.0.1 — 2026-11-20

### Changed

- **`basou board guide` asks for a `github_check` observation with neither
  `-X GET` nor `-f`.** The check name and the page size are now in the query
  of the endpoint the command gives `gh api`
  (`gh api 'repos/<owner>/<name>/commits/heads/<branch>/check-runs?check_name=<name>&per_page=100' -q ...`),
  the name percent-encoded as UTF-8, which the API reads back as the name.
  The request is the same GET, but `-X` and `-f` are flags a request that
  writes takes as well, so a permission rule or a hook that approves `gh api`
  by its flags asked for approval each time the board was recorded. The
  observation's `Source:` and the template's `source` change with it, for
  every `github_check` observation; sources already recorded stay as they are.
- **`@basou/cli` now depends on commander 15, the library that parses basou's
  command line, in place of commander 14.** Compared with 1.0.0 command by
  command, `--help` is the same byte for byte for every command, and so are
  the flags each command declares and the exit codes of the command lines the
  parser rejects (an unknown command or option, a missing or an extra
  argument, an option without its value). A `--no-*` flag that is not given still reaches the command
  as `true`, and as `false` when it is (`--no-snapshot`, `--no-open`,
  `--no-session-start`). One error message reads differently: too many
  arguments now names the ones that were not expected (`error: too many
  arguments for 'status'. Expected 0 arguments but got 2: a, b.`), still on
  stderr and still with exit code 1. `buildProgram()` from
  `@basou/cli/program` now returns a commander 15 `Command`, on which a lone
  `--no-*` flag's default of `true` is set when the command line is parsed,
  so its `opts()` read before parsing no longer shows it.

### Fixed

- **Orientation and handoff no longer say that a decision captured from
  inside the last session comes from a different session.** `basou decision
  capture` and `basou decision record` without `--session` write the decision
  into an ad-hoc session of their own, and while any session that did work
  exists, that session is not the one shown as the last session. The note
  "this decision comes from a different session" was therefore attached to
  every such decision, including one recorded while the last session was
  running. A decision held by an ad-hoc session now gets the note only when it was recorded before the last session
  started. A decision imported from an agent's transcript, or attached with
  `--session`, is compared by session as before. A decision captured from a
  second session running alongside the last one, after the last one started,
  cannot be told apart and gets no note.

## 1.0.0 — 2026-11-13

### Removed

- **`basou init --repo-url` is removed.** The flag has been a deprecated
  no-op since `0.31.0`, when `project.repository_url` left the manifest: it
  was accepted, ignored, and warned about, and each of its messages said it
  would be removed at `1.0`. Passing it is now an unknown-option error
  (`error: unknown option '--repo-url'`, exit 1), raised before `basou init`
  writes anything. Drop the flag from any script that still passes it;
  nothing else about `basou init` changes. It was the only deprecated no-op
  flag.

### Changed

- **[compatibility.md](docs/spec/compatibility.md) states its guarantees as
  committed from `1.0.0`**, where it used to describe the policy `1.0` would
  freeze. The guaranteed surfaces and their rules are unchanged. The
  deprecation policy now says what holds within a `1.x` line: a command or
  flag that becomes obsolete stays, still accepted and still doing what it
  did (it is not turned into a no-op), and may be marked deprecated in its
  `--help` and by a warning on stderr, which changes neither the exit code
  nor stdout; removing it waits for the next major. The `0.x` rule (an obsolete
  flag became a no-op and was removed at `1.0`) is kept there as history.
  The README's status section and the introduction of CONTRIBUTING.md no
  longer call basou pre-1.0.

## 0.76.0 — 2026-11-12

### Changed

- **basou requires Node.js 22.12.0 or later.** Node.js 20 reached its
  end-of-life on 2026-04-30. The `engines.node` of every package moves from
  `>=20.10.0` to `>=22.12.0`, and the bundles are built for Node.js 22. CI
  now runs the tests on 22.12.0 and on the latest releases of 22, 24 and 26,
  and no longer on Node.js 20. 22.12.0 is the oldest release that
  commander 15, the next major of the argument parser basou uses, supports.
  Installing on Node.js 20 prints npm's engine warning, or fails where npm's
  `engine-strict` is set; Yarn 1 refuses the install by default.
  [compatibility.md](docs/spec/compatibility.md) now says which Node.js
  release lines a release runs on from `1.0`, and when a minor may stop
  admitting one: only once the line has reached its end-of-life. A minor may
  also require a later release of a line it keeps, once that release is six
  months old, and a patch never narrows the range.
- **The type declarations of `@basou/core` and `@basou/cli` are written one
  file per module.** Each entry's declarations used to be bundled into one
  file; the TypeScript compiler now writes them, one beside each module, and
  `dist/index.d.ts` (with `dist/program.d.ts` for `@basou/cli/program`) is
  still the file `exports` names. The two packages carry more files as a
  result, about 130 and 50 declaration files, and their tarballs grow by
  about 4 and 7 percent. `@basou/sdk` still ships its declarations as one
  `dist/index.d.ts`, now rolled up by API Extractor. The exported types of
  all four entries are unchanged: every export was checked to be identical to
  the previous build's. The bundler's own declaration build needs the
  TypeScript compiler API, which TypeScript 7 no longer provides.
- **Building from source needs Node.js 22.18 or later on the 22 line, 24.11
  or later on 24, or 26 or later.** That is the floor of tsup 9, which builds
  the bundles. The packages it builds still run on 22.12.0 or later.
- **`docs/spec/compatibility.md` now says that when the Stop hook's review
  reminder is given may change within `1.x`.** `basou hook stop
  --require-review` reminds the agent that a session shipped code without
  recording a review, and deciding that a session owes one is an ongoing
  judgement: which commands count as shipping work, which file edits count
  toward the `--min-edits` threshold, which part of the session is read,
  whether a ship already reminded about is reminded about again, and what
  counts as a review having been recorded. Today, within the part of the
  session the hook reads, the reminder keeps coming at the end of later turns
  after a push until a review is recorded, including after a push that
  changed no code, while a review recorded for one push also silences a later
  one. Without the carve-out, changing either after `1.0` would need `2.0`.
  It is bounded: the gate stays opt-in, the reminder is only about the
  session's own shipping, it holds the agent only under `--block` and never
  twice in a row, it never changes the hook's exit code, the changelog lists
  each change to when it is given, and the command, its flags and its exit
  code stay under the additive rule.

### Fixed

- **`basou hook stop` exits 0 when whatever reads its output has stopped
  reading.** If the reader of the hook's stdout went away before the hook
  wrote its reminder, the failed write ended the hook with exit 1 and a stack
  trace on stderr, though the hook handlers exit 0 once their command line
  parses. A registration made by `basou hook install` hid it, as it ends in
  `2>/dev/null || true`. The write is now dropped and the hook exits 0 with
  nothing on stderr. `basou hook session-start` wrote its output the same
  way, and on Node.js 22 it exited 1 the same way; it now drops a failed
  write too.
- **`basou hook stop --help` says what `--block` and `--require-review` do.**
  Its summary said the hook never blocks, though `--block` holds the agent in
  its turn. Its help said the review reminder comes when the session shipped
  "substantive code", a term it defines as file edits or an answered
  question, while the reminder counts file edits only. It now says the
  reminder comes when the session shipped work and made at least as many file
  edits as `--min-edits` sets, in either order.
- **The commands `basou board guide` prints ask for a URL with brackets or
  braces in it as it is written.** A declaration takes `[ ]` and `{ }` in the
  URL of an `http` or a `page_version` observation, but curl read them as its
  own patterns: some stopped it with exit 3 (`[slug]`, `{}`), and others were
  asked for as other URLs, with no error (`{b}` as `b`, a range such as
  `[1-2]` or a set such as `{b,c}` as one request for each).
  The commands now give curl `-g`. The script that reads an `http`
  observation also says why for exit 3 (the URL is malformed) and for exit 56
  (receiving failed, as through a proxy that refuses the host, so whether the
  name resolves is not known).
- **The board page draws the value of a measure or an observation level with
  the cells beside it.** The padding of the page's frame also applied to the
  cells that hold those values, which share its class name, and drew their
  text 12px lower than the name and the change beside them. This was so from
  0.72.0.
- **`basou orient` no longer lists the files in the working directory of
  `basou board guide`, or flags them as outside the declared source roots.**
  The directory the guide names for its working files (`basou-board-` and
  twelve hex digits, under the temp directory) holds the measurement and the
  record's input, which the guide tells the agent to write there. Its files
  are now left out of the position as other scratch files are, and counted
  with them, where it is under a temp root `basou orient` knows: `/tmp`,
  `/var/tmp`, or the temp directory of the process that draws the position.
  One under another temp directory, as when the session that wrote it had a
  `TMPDIR` the drawing process does not, is still listed.
- **`basou board guide` says what else keeps a judgement from being
  recorded, and whose turn the trail stays.** Step 7 and the refusal of
  `basou board record` add that the day turning in the board's time zone
  since the measurement also moves the digest: the day that was today is then
  counted. Step 2b says that the model is part of what is measured, and how to
  record a review made before the model that judges changed. Step 3 says that
  `observed_at` given as a date alone is taken but keeps no time, and can read
  a day apart from when the board was recorded. Step 1 says that `basou
  orient`, or what a session is shown as it starts, may say to run `basou
  refresh`, and that in this work it is still the operator's to run. Its list
  of what the board page draws now has the measures, the repositories and the
  components, which the page draws and the list left out.
- **The board reference says three more things the measures do.** A
  `file_name` measure's byte order is not the order of versions, so `pick:
  last` over names that carry a version picks `1.9.0` over `1.10.0`. A
  `line_count` or `match_count` measure reads a binary file matched as lines
  too, which `exclude` leaves out. basou gives a pattern no flag but `u`
  (and `g` to an `http` observation's `count_pattern`, to count each match):
  Node.js 24 and later also read an inline modifier such as `(?i:select)`,
  which Node.js 22 refuses with the declaration, so a letter that may be
  either is written as a class to match either case wherever basou runs.

## 0.75.0 — 2026-11-02

### Added

- **The board page of `basou view` says that it records nothing, and gives
  the request that has the board recorded again.** Its "Measure now" link
  measures on the spot and records nothing, but read as a way to bring the
  board up to date. Where the workspace has records, the page now says, under
  its links, that it records nothing and that an agent in a session of the
  workspace records the board again, with the request to give it
  ("Record the progress board again, following the steps basou board guide
  prints.", in the workspace's language) and a button that copies it. Where
  the browser refuses to let the page write to the clipboard, as one built
  into an app can, the request is copied as a selection is; where neither
  copies, the page says so next to the button, and the request stays on the
  page to select. Recording still takes an agent: basou judges nothing.

### Changed

- **`@basou/core` now depends on zod 4.6.7 or later, for an advisory against
  the versions before 4.6.6.** GHSA-mrhx-c7xc-m3w5: zod before 4.6.6 can
  exhaust memory while validating oversized constrained collections. The
  declared range already admitted the fixed versions, so a fresh install of
  `0.74.1` resolves to them; this release makes the declared floor say so.
  No source changed, and the committed JSON Schema artifacts are
  byte-identical when regenerated with zod 4.6.7.

## 0.74.1 — 2026-10-23

### Fixed

- **`basou refresh` and `basou import` say what a re-import took out.** When
  sessions are re-imported in place and their transcripts no longer bring the
  records an older transcript was copied with, a board's decisions and output
  tokens fell with nothing to say why. The result line now names it, beside
  the sessions left without those records: `9 re-imported (7 without records
  copied from an older transcript; 48 fewer decisions, 1,050,123 fewer output
  tokens)`. Only a fall is named; a source that grew brings a rise. No
  `--json` result changes. `basou board guide`'s principle on a falling
  number says this is one reason and asks for it in `prose.footnotes`, as the
  views the refresh overwrote are gone.
- **decisions.md finds a linked file where it was written from.** A linked
  file is kept as the agent passed it, relative to where the capture ran.
  decisions.md looked for it from the repository root alone and never read
  `~`, so most files captured from the workspace view, from another source
  root or under home were marked `(missing)` though they exist. A file is now
  `(missing)` only when found from neither the repository root nor any
  declared `import.source_roots` entry, `~` standing for the home directory.
  It is checked through a symlink, so a dangling one is `(missing)`.
- **`basou board measure` and `basou board record` say a set's change as what
  happened to the list.** A name that came into or went out of
  `components.gone`, `components.unacknowledged` or a `file_paths` measure
  was printed as `- components.gone["app/scripts"]: true`, which reads as the
  component being gone. It is now `- components.gone: no longer lists
  "app/scripts"`, or `+ ...: now lists ...`. The JSON diff is unchanged.
- **`basou view`'s portfolio card counts what measure's freshness does.** Its
  badge dropped the updated sessions whenever one was not captured; it now
  says both (`1 uncaptured, 1 updated`).
- **The board page reads as it is on a narrow screen and without hovering.**
  - In the table of measures, how much a number moved sits beside it and
    never breaks, so a cut-off column cannot turn +135 into +13. Lane names,
    and the heads of the repos' table, break between words only.
  - A table wider than its box shows a shade at the edge it scrolls toward,
    also where scrollbars are overlaid and hidden.
  - The cells that moved since the previous record have their mark in the
    legend, and they are listed under the reach matrix with the state each
    had, which was only in a cell's title.
  - Below about 600px an observation's source is drawn in a row of its own,
    not in a column off the screen that made its row tall.
  - An observation the previous record did not have is marked new, not
    changed.
  - When an observation was made is drawn as a time, as the heading is; a day
    alone as it is.
  - An http value leaves out where it landed when that is the url its
    declaration gives, which is drawn under its name. A record written before
    0.73.0 with a query or credentials in it still shows them.
  - The operator's turns come right after the period and effort, before the
    tables of every value, and the guide lists them in that order.
  - The board measured now says how a record comes to be drawn only where the
    workspace has no record.

## 0.74.0 — 2026-10-23

### Added

- **`basou view` in portfolio mode leads to each workspace's board.** A
  workspace opened from a card shows the Board link, to `/board?ws=<key>`:
  the board page then reads that workspace's own routes
  (`/api/ws/<key>/board`, `/api/ws/<key>/board/<id>`,
  `/api/ws/<key>/board/live`) and keeps the workspace in every link it
  draws. Its records are drawn when the workspace's manifest declares its
  own repo private, and it is measured on the spot otherwise, as in single
  mode; the measurement runs only when its board page asks for it. Until
  now the board page was served in single mode only, though a portfolio's
  workspace screens served every other single-mode route. The cards stay as
  they were: they carry none of a board's figures, and no page draws the
  boards of several workspaces together. In portfolio mode the flat board
  routes (`/api/board...`) serve no board, so a board page opened without a
  workspace draws none rather than the first workspace's.

## 0.73.1 — 2026-10-23

### Fixed

- **`basou board guide` names stage 04 merged, not production.** Its rule
  for the stages said "04 (merged, in production)": where a merge deploys
  at once, production is what users can reach, which is 05. It now says
  "04 (merged)", as its steps for a board not declared yet, `basou board
  init`'s English meaning of 04 and the reference do. `basou board init`'s
  Japanese meaning of 04, and its comment above the stages, now use the
  word for merged instead of the one for production. A board declared
  before keeps the meanings it wrote.
- **With no board declared, `basou board guide` asks to keep board/ out of
  a public build.** Its first step checked only who can read the repository
  on GitHub. When the repository is also what a public site or package is
  built from, it now asks too that board/ stays out of what is built and
  published, since a generator that copies the repository's root into the
  site publishes the records, and to ask the operator before going on when
  that cannot be checked.
- **A milestone's date is said to be a day in the board's time zone.**
  `basou board guide`, the comment `basou board init` prints above
  milestones, and the reference say that a milestone's `date` is a day in
  `effort.time_zone`, or in this host's zone when the board declares none,
  and that `.basou/decisions.md` dates a decision by its day in UTC, which
  can be a day apart from a milestone that refs it.
- **`basou board guide` says what a first record's axis review triggers.**
  Its axis line for a board with no record yet says the triggers are the
  letters `axis.reasons` gives, and `a` too when the components were
  registered for the record: registering clears (a), but (a) led to the
  review.
- **The board page names a repo by its name in "Commits since the start"**,
  as its repos table does. A workspace that is one repository drew it by
  its path, as `. 205`. A repo with no name, or a record whose repos cannot
  be read, is drawn by its path as before.
- **Below 600px, an observation's notes on the board page stay in view.**
  The notes row spans the observations table, which scrolls inside the page
  on a narrow screen, so the right part of each note was cut off (173px at
  375px on a board measured for this). A scroll is now a size container
  there, and a note is as wide as the scroll it is in and stays at its left
  edge while the table scrolls, with an overlay scrollbar or a classic one.
  A browser that knows no container units sizes it by the page's width.
- **The reference (`docs/spec/board.md`) says that `**/` matches no
  directory too** (`src/**/*.ts` matches `src/a.ts`), **and how to write a
  regular expression in board.yaml**: in single quotes, where a `\` is
  itself. In double quotes YAML refuses `"\d"`, and turns `"\b"` or `"\t"`
  into a control character, which a measure's `pattern` and a section's
  `start` and `end` take without a word and an `http` observation's patterns
  refuse.

## 0.73.0 — 2026-10-20

### Added

- **The board page draws each repo's files in its repos table**, after the
  commits, on the board measured on the spot and on a record's page: the
  files a measure sees in the working tree, as `repos[].files` counts them.
  The measurement and every version of the record held them, and no table
  drew them. One not measured is drawn as not measured.
- **The board page says under Claude's and Codex's time that each is a
  union**: the time two sessions of the tool overlap counts once, so either
  is less than the sum of its sessions' times when they overlap, as the
  active time beside them is. `no Codex session` is drawn as before.

### Changed

- **`basou board measure` leaves out of `repos[].files` a symlink that
  leaves the repository.** One such symlink in a repo's working tree,
  tracked or untracked and not ignored, as an agent's instruction file
  linked in from another repo is (`AGENTS.md -> ../<repo>/AGENTS.md`, with
  `CLAUDE.md -> AGENTS.md` beside it), made `files` null at every
  measurement, with `'AGENTS.md' is a symlink to outside the repository`,
  and a built-in value takes no `exclude`. `files` now counts the other
  files, and is a number on a repo that holds such symlinks. A path that
  cannot be read, or a directory git could not list in full, still makes it
  null with its reason, and a measure the board declares (a `file_count` of
  `**`) is still not measured for such a symlink, which its `exclude` can
  leave out. A symlink whose end cannot be reached (a directory on the way
  that may not be entered) is left out too when its text, or that of a link
  in the repository it leads to, leaves the repository. The `repos` method
  is now 3, so on every board the next measure fires the axis review's
  trigger (e) once, as a raised method does, and the next record marks the
  repos section `method_changed`.
- **`basou board record` refuses an `http` value's `final_url` that has a
  user, a query, a fragment or a hidden character, and the script
  `basou board guide` writes leaves them out.** Behind a sign-in (a redirect to a login page) the URL
  curl ended at carries a token signed anew each time: the observation
  showed as moved at every record, and the record, kept in git, held a token
  a secret scanner may flag. The script prints `final_url` as that URL's
  scheme, host (with a port that is not the scheme's own) and path, and a
  null with the error `the URL curl ended at is not an absolute http or
  https URL` when it is not one. Record refuses a `final_url` that holds a
  `?` or a `#`, a user name or a password, or a character a terminal hides
  (as it refuses one in a string of the other kinds):
  `observed.shop.value.final_url: must be an absolute http or https URL with no user, query, fragment or hidden character, received "https://example.com/login?token=..."`.
  The script prints the URL as `new URL` reads it, so on the next record an
  observation shows as moved once wherever the `final_url` it held differs
  from that: a query, a fragment (curl keeps one of the declared URL) or a
  user dropped, a port that is the scheme's own (`:443`) dropped, a scheme
  or host in capitals made lower case, a host outside ASCII in its ASCII
  form (`xn--`), a character such as `{` escaped. A token in the path
  itself (`/login;jsessionid=...`) is kept. Records already written are not
  checked again, and the board page draws an `http` value they hold as its
  parts as before.
- **`basou board guide` asks for every `manual` observation of a record in
  one message**: for each key, what the operator can do as it is written
  (the line to run and where, or the page to open) and what to send back,
  with a line that answers several keys given once, naming the keys it
  answers. A board of ten `manual` observations that one query answers had
  the agent ask ten times. The operator's turns in the guide list them as
  one item, with each key under it.
- **`basou board guide`, and the comment `basou board init` prints above
  `milestones`, say a milestone is a day on which something happened** (a
  release, a launch, the start of the work), never a plan or a target date.
  They said only what was reached, and also that a board moved from another
  keeps its milestones, which a start among them did not fit. A moved board
  keeps the milestones it had that happened, and leaves out those that were
  only planned.
- **A record's board page draws the reach matrix right after the summary's
  tiles**, then where each lane is, then the observations outside in a
  section of their own, then the period and effort and the rest as before.
  The summary held the observations, and the matrix came after them and
  after the charts of the effort, about 4,500px down a page 800px wide. The
  summary keeps its prose and its tiles, and the observations their rows,
  their notes and their `reported` mark, now on their section's heading. The
  board measured on the spot, which draws no matrix, keeps its order. The
  list in `basou board guide` of what the page draws, and what the agent
  writes for it, follows the new order.
- **A record's board page folds the components counted in no lane** under
  one line that says how many they are (`Counted in no lane (123)`), closed
  until it is opened. A board that registers most of its components with
  `lane: "-"` had them fill about a third of the page. When there is none,
  the page says so as before; the components of each lane, those found and
  not registered, and those gone are drawn open as before.

### Fixed

- **The board page says what its per-day time is divided by.** It is the
  active time over the days from the start to today, both included (the
  rows of the daily chart), one more than the elapsed days in the tile
  beside it, so a page showing `Elapsed 105 days` and `Per day 3h 22m` for
  358h 17m could not be checked by hand. The tile now says `over 106 days,
  today included`, beside the time a day worked. `docs/spec/board.md`
  defines it.
- **`basou board guide` quotes an observation's `Source:` as its command
  does.** A `github_check` source wrote the check name as it is
  (`-f check_name=Workers Builds: my-app`), which a shell reads as other
  words than the command's `-f check_name='Workers Builds: my-app'`. Each
  argument of a source is now quoted when a shell would read it otherwise,
  as the command quotes it, and a plain name (`owner/repo`, `quality.yml`,
  `main`) is written as before, so the sources of existing boards change
  only where a name needed quoting.
- **The board page's reach matrix fits a narrow screen.** On a screen 600px
  wide or less, each stage's head shows its id alone, the stages' meanings
  are listed under the matrix, the cells take less room, and a long lane name
  wraps, so that the six stages and a lane name of 16 characters fit a phone
  375px wide. The matrix was 479px wide in the 343px left for it there, with
  stages 05 and 06 out of sight to the right. Each stage's head also carries
  its meaning as its title at every width, which a screen reader reads once
  and a pointer that hovers shows. A wider screen draws the matrix as before.

## 0.72.0 — 2026-10-20

### Added

- **`basou board measure` and `basou board record` say where the declaration
  changed since the previous record**, in the text they print without
  `--json`: under `Since the previous record <ULID>:`, one line for each
  place where board.yaml differs from the declaration that record holds,
  named as a diff names a value (`declaration stages.03.look: changed`,
  `declaration observe["site.top"]: added`, `declaration lanes: the order
  changed`). A changed `look` or `notes` moved the digest, and nothing said
  where. Both declarations are compared as a record holds them, so the first
  record after a board moves to version 3 lists nothing for that alone, and
  what the diff of the measurement shows already (the title, a measure's
  unit and lanes, a ratio's numerator and denominator, the effort's start, a
  time zone declared in both, a measure or a ratio added or removed) is not
  listed again. The JSON of both commands is unchanged. The guide asks for
  an axis review's summary from these lines.
- **The board page of `basou view` reads each observation outside as its
  kind does, and marks what moved.** An `http` value in the shape its
  declaration gives it is drawn as its parts: the status, the redirects,
  where it landed, each word found or not, the count and the capture, or
  that the body was not read when the status is not 2xx. A value of another
  shape, as a record written before 0.72.0 may hold, is drawn as before.
  Under each name are its kind and what it looks at, and under each row its
  notes, from the declaration the record holds. An observation made whose
  value or error moved since the previous record (as `basou board record`
  compares them) is marked, with the previous record's value drawn by that
  record's declaration; one whose type alone moved (`"12"` and `12`) is drawn
  as JSON. One not made is drawn as before, as not observed with the previous
  record's value, unmarked. Nothing is marked when there is no previous
  record, or it cannot be read (a line under the table says so) or compared.
- **The board page draws every measure in a table of its own**, with its
  unit (none for a string, and the paths of a `file_paths` by how many), the
  lanes it is drawn in, and, for a number, how much it moved since the
  previous record. A measure with no lane was drawn nowhere on the page.
- **A record's board page draws the repos and the components it measured**,
  as the page measured on the spot draws them: the repos by the record's
  version (one of version 1 or 2 measured no base, commits ahead or fetch
  time, and its `behind_main` is drawn as behind), and the components by
  the lanes the registry counts them in, then those counted in no lane with
  their notes, those found and not registered, and those gone, with a
  change of kinds marked.

### Changed

- **`basou board record` (and `--dry-run`) refuses an observation's value
  that is not in the shape its kind gives it.** A value was kept as any JSON
  value, so a number given as a string (`"200"`) or a version copied with its
  line break was recorded, and read as a change from the previous record's
  value. Now, on a board that declares observations, a string of
  `npm_version`, `github_release`, `github_ci`, `github_check` or
  `page_version` must be non-empty, with no white space at either end and no
  control character or one a terminal hides (a zero-width or direction mark,
  a line separator, a byte order mark); a count of `github_open_issues` or `github_open_prs` a
  whole number from 0 to 9007199254740991; and an `http` value an object of
  `status` (a whole number from 100 to 599: a response's, never curl's
  `000`), `redirects` (0 to 10), `final_url` (an absolute `http://` or
  `https://` URL) and exactly the reads the observation declares (`words` as
  many true or false as its words, `count` a whole number, `capture` a string
  or null), each null when the status is not 2xx. What a string says is not
  held to a grammar, and a `capture` is kept as the group holds it. A null
  value with its error, a `manual` value, and the values of a board that
  declares no observation are not checked, and records already written are
  not checked again. A refusal names where in the value, and one of what a
  key holds shows up to 60 characters of the JSON it received:
  `observed["site.top"].value.status: must be a whole number from 100 to 599, the status of a response, received "200"`.
- **`basou board guide` makes an `http` observation in one block that prints
  its whole entry for the record's input**, `{"value": ..., "observed_at":
  ..., "source": ...}` on one line, in place of curl's status line to copy
  into a value by hand. The block keeps curl's status line and exit code in
  the working directory beside the body, and a script the guide has written
  there once reads them: when curl exits other than 0 (no connection, more
  than 10 redirects), the status is not from 100 to 599 (a server answering
  600), or what it left cannot be read, the entry is a null with the error,
  such as `curl exit 47: more than 10 redirects`. The line escapes what a
  terminal would act on or hide, as JSON escapes a line break. An empty match
  of a `count_pattern` gives a null with its error too, where the command
  exited 1. Every `http` observation is made this way, also one that reads
  nothing off its body.
- **`basou board guide` says what each kind of observation gives once**, before
  the observations, and each observation gives only what it looks at, its
  command and its source. A board of 39 `http` observations, each with two
  words and a `count_pattern`, had a guide of 143,708 bytes in one workspace;
  it is now 71,275 (the bytes vary with the length of the workspace's path).

## 0.71.2 — 2026-10-19

### Fixed

- **`basou import claude-code` (and `basou refresh`) no longer counts a
  forked Claude Code session's copied history again.** A transcript that
  forks another (a session resumed into a new session id, or one started
  from another session's conversation) opens with copies of the records it
  took over, under their original uuids and timestamps, and each transcript
  was imported as a session of its own. The shared history was therefore
  counted once per transcript: its commands, decisions, file changes, output
  tokens and per-session active time, with every fork's session starting at
  the original's first record. The import now groups the transcripts of the
  source roots by the conversation they hold (every transcript of one
  conversation opens with the same first record). The transcript whose file
  was created first keeps the shared records, and each later one is imported
  with only what it added: its session begins at its own first record. A
  fork that added no command, file change or decision is not imported.
  A session imported with the copies before is re-derived in place on the
  next import, though its transcript did not change: the events from before
  its new start go, and its id and the ids of its other events are kept. A
  fork that added no action of its own, and a session imported before basou
  recorded source sizes (which waits for `--force`), keep their copies.
  `basou import claude-code` counts these sessions among the re-imported
  ones and says how many of them dropped copies, and so does
  `basou refresh`. A re-import, with `--force`
  too, does not take back records from before the start of the session an
  earlier import made, so the copies stay out after the original transcript
  is deleted. The active time `basou stats` bills and the board's active
  time are unions of time, which the copies overlapped, so they hardly
  change; the per-session sums of active time and the output tokens do. The
  birth times are read from the files on every import and can change after
  one (restored from a backup, or copied to another disk), so the
  transcripts already imported keep the order in which their sessions begin,
  and a transcript not imported yet that holds a copy of what an imported
  fork's session counts comes after that fork. Three cases are left, which
  `docs/spec/terminal-and-import.md` describes: two sessions an earlier
  basou imported with the shared records are still ordered by birth time
  (counted once either way); a fork not imported yet whose birth time
  becomes earlier than its imported original's takes the shared records from
  it; and an original never imported whose birth time becomes later than its
  fork's is imported without them, so they count in neither session.
- **A key no version of its kind takes, in a measure or an observation of
  a board, is refused with the keys the kind takes**, in the version the
  board is read by:
  `observe[0]: unknown keys 'count', 'capture' (kind 'http' takes: key, kind, url, words, count_pattern, capture_pattern, notes)`.
  Until now only the key was named, and the names of a kind's keys were
  found by guessing from one refusal after another.
- **`basou board guide` says where the keys of each kind are described**:
  the reference for its own version (`docs/spec/board.md` at that version's
  tag), when the axis is cut before a board is declared and when it is
  reviewed. Nothing basou printed named the keys of an `http`, a
  `github_check`, a `file_name` or a `total`.
- **A measure whose value is a string (`file_name`, `regex_capture`) is
  printed and drawn without its unit** (`latest  README.md`, not
  `latest  README.md name`): a name is no amount. A number keeps its unit,
  and so does the count of a `file_paths`. A measure still declares `unit`.
- **The board page's list of records and the last record in
  `basou board guide` give each record's own `recorded_at`**, as the
  heading of the page does. A record written before 0.70.1 has a name of
  another time, a second or so apart, which they gave.
- **`basou board record` takes `recorded_at` after it measures the board
  again**, so a record is no longer recorded a few milliseconds before the
  measurement it holds. Records written by 0.71.1 or earlier keep the time
  taken before.

## 0.71.1 — 2026-10-19

### Added

- **`docs/spec/board.md` describes the shapes of `basou board`
  (experimental), as of `board_version` 3 and `record_version` 3.** It says
  what each key of `board.yaml`, of the input `basou board record` reads, of
  a record and of the measurement `basou board measure --json` prints holds,
  which keys are required and what their defaults are, the rules each kind of
  measure and observation follows, what each `null` means, what the digest
  covers and what the difference from the previous record compares, and how a
  record of version 1 or 2 differs. Until now these shapes were described only
  in this changelog, in `--help`, and in what `basou board guide` and
  `basou board init` print. They stay outside every guarantee, as the
  command does, and the page says so; `docs/spec/compatibility.md` and
  `docs/spec/cli-commands.md` point to it.

## 0.71.0 — 2026-10-18

### Added

- **A board can observe the response to an HTTP GET (`http`, from
  `board_version: 3`, experimental).** An `http` observation names an
  `https://` URL, held to the same shape as a `page_version`'s, and may
  declare what to read off the body: `words` (whether the body holds each,
  as written), a `count_pattern` (how many times it matches) and a
  `capture_pattern` (what its first group holds in the first match). It is
  a GET only, with no method to declare. basou does not make it and sends
  nothing: `basou board guide` gives the commands, a `curl` without `-f`
  that prints the status of the last response, how many redirects led to
  it and the URL it ended at, and, when the board reads the body, a `node`
  line that reads it whole as UTF-8 (without a leading BOM, decoding
  nothing else) and is given the patterns and words after `--`. The value
  is `{ status, redirects, final_url }`, with `words` (true or false in the
  order declared), `count` and `capture` as declared; a 4xx or 5xx is a
  value, not an observation not made, and when the status is not 2xx what
  the body would give is null. Both patterns are matched against the whole
  body (`^` and `$` are its start and end), not line by line as a measure's
  `pattern` is: `count_pattern` with the flags `gu`, `capture_pattern` with
  `u`. A word or a pattern that is empty, holds a control character or a
  `'`, or starts with `-` is refused, as is a word given twice, a
  `count_pattern` that matches the empty string and a `capture_pattern`
  with no capturing group; the guide's line stops, rather than count, at an
  empty match the declaration could not see. The keys of the value are
  basou's words, so `basou board record`'s check for the names of other
  workspaces looks at what they hold, not at them. The board page draws
  `words` with each word the record's declaration lists beside its answer
  (`"words":{"in stock":true}`); the record holds the list as it was.
- **A board can observe a check run by its name (`github_check`, from
  `board_version: 3`, experimental).** A `github_check` observation names a
  GitHub repository, the name of a check run (`check`: one a GitHub App
  reports, such as a deploy, as well as a job of a workflow) and a `branch`
  (`main` when it names none). Its value is the conclusion of the newest
  check run of that name on the head commit of the branch, or its status
  while it has not finished; `github_ci`, which takes the file name of a
  workflow, looks at the latest run of the workflow on the branch instead.
  basou does not make it and sends nothing: `basou board guide` gives a
  `gh api` command that asks for the check runs of `heads/<branch>` and
  takes the one with the highest id (the API lists one for each check suite
  that ran the check, in an order it does not document), and prints a second
  line when there are more than the 100 it reads, which the guide says to
  put in a footnote. No check run of that name on the head commit, as when
  a path filter, `[skip ci]` or the app's own rules kept the check from
  starting, is a null with that as the error; a job a workflow skipped with
  `if:` is a check run concluded `skipped`. A check name that is empty,
  longer than 255 characters, holds a control character or a `'`, or starts
  with `-` is refused.
- **Every observation can say what to mind when making it (`notes`, from
  `board_version: 3`, experimental),** in the shape of a stage's or a lane's
  `notes`. `basou board guide` prints them under the observation's commands,
  and a record keeps them with the declaration it holds.
- **A board can measure the name of a file and the paths of files
  (`file_name` and `file_paths`, from `board_version: 3`, experimental).**
  Both take a `repo`, `include`, `exclude` and `at` as a `file_count` does,
  and are not measured where it is not (a fixed directory with nothing under
  it, a symlink that leaves the repository). A `file_name` picks the first or
  the last of the files matched (`pick`), in the byte order of their paths in
  the repository, as git orders them, and its value is that file's name.
  With a `pattern`, it picks only among the files whose name the pattern
  matches, and the value is what the pattern's `group` holds (1 when it
  names none; a `group` without a `pattern` is refused). No file to pick is
  a null with that as the reason: a string has no zero. A `file_paths`
  value is the list of the paths matched, in byte order, up to 1000; more
  is a null with that as the reason. A ratio takes neither. The difference
  from the previous record lists each path that came in or went out when
  both records hold a list, and the list whole when only one does. The
  `Measures:` section of `basou board measure` gives the list as a count,
  and the board page draws it as a count with the paths folded under it.
- **A board can add up measures and integers, and take some away (`total`,
  from `board_version: 3`, experimental).** A `total` measure lists what it
  adds (`plus`, at least one) and what it takes away (`minus`, which it may
  leave out), each an integer written in the declaration (from
  -9007199254740991 to 9007199254740991, the integers a number holds
  exactly) or the id of a measure whose value is one, so measures of
  several repos can be added up.
  Its value is the difference, and may be below 0. When a measure it takes
  was not measured, the total is null and says which (`'hand_count' is not
  measured`); one out of the range a number holds exactly is null too. A
  total takes no total, itself included, and no measure whose value is not a
  number (`regex_capture`, `file_name`, `file_paths`); a ratio may take a
  total.
- **A measure can be drawn in more than one lane (`lane` as a list, from
  `board_version: 3`, experimental).** `lane` is one lane id, as before, or
  a non-empty list of them, each a lane of the board and none twice. The
  board page draws the measure in each of its lanes' sections, and
  `basou board measure` lists its lanes (`[cockpit, distribution]`).
- **A measure's id and an observation's key may be words joined by `.`
  (from `board_version: 3`, experimental),** each word written as an id is
  (`site.pages`), and a ratio and a total name such a measure so. `:` and
  `/` are still refused: the guide names working files by a key. Where such
  a measure is not measured, `not_found` names it as
  `measures["site.pages"]`, as the difference from the previous record
  already did, so it is not read as a measure `pages` inside `site`.
- **A registered component can name the files that mark it (`marker`, from
  `board_version: 3`, experimental).** A directory no built-in marker finds,
  such as one of content or of scripts, was gone at every measure and fired
  the axis review's (a) each time. `components.<key>.marker` is a glob from
  the component's directory, written and checked as an `include` is (`*`
  does not cross `/`; an absolute path, a `..` segment, a leading `:` and a
  control character are refused). When a file the working tree lists under
  that directory matches it, the component is found, with `marker` among its
  kinds; when none does, it is gone, as before. `**` takes any file under
  it, `*.py` a Python file right in it. The directories the built-in markers
  skip (such as `node_modules`) are not skipped for it. A key that is a repo
  itself, with nothing after the repo's name, takes no marker, and a key
  that names a file finds nothing. The `components` method stays 2: a
  registry without a marker measures as before. A component the built-in
  markers already found has `marker` added to its kinds when it is given
  one, which the next measure reports as a change of kinds.

### Changed

- **Boards are declared in version 3 and records written in version 3
  (`board_version: 3`, `record_version: 3`, experimental).**
  `basou board init` prints version 3. A board of version 1 or 2 is read as
  before, and every record is now written as version 3, whatever the
  version of its board; records of version 1 and 2 are still read,
  compared with and drawn. A board of version 1 or 2 that uses what a later
  version reads is told so on a line of its own (`observe[0].kind: 'http'
  is read from board_version 3 on; this file is board_version 2`) for a
  kind or a value as for a key: until now only a key was told so.
- **A record holds a measure's `lane` as a list (`record_version: 3`,
  experimental),** in its measurement and in the declaration it keeps,
  whatever the version of its board; a measure with no lane has none, as
  before. A record of version 1 or 2 holds one lane id, which the board page
  and the difference from the previous record read as a list of that one,
  so a lane written either way is not a change.
- **A record's repos name the branch they are compared with, count the
  commits ahead of it, and say when it was last fetched
  (`record_version: 3`, experimental).** `behind_main` is now `behind`,
  counted as before, and `base` names the branch of origin it counts against
  (`origin/<branch>`: the one `origin/HEAD` names, or `origin/main` when it
  names none; null when there is neither). `ahead` counts the commits HEAD
  has that the base does not: not only commits not pushed, but those of a
  branch pushed and not merged, and those that came into the base as other
  commits (by a squash or a rebase). `fetched_at` is when FETCH_HEAD was
  last written, in UTC, when it holds the line of the base's branch fetched
  from origin's URL (as git writes it there, without a user or a password)
  at the commit the base is at now; it is null when it does not, as after a
  fetch that failed, which empties FETCH_HEAD but still moves its time, a
  fetch since from another URL or of other branches only, or a push or a
  fetch in another worktree that moved the base since. A later fetch with
  `--append` moves the time and leaves the line, and a remote whose URL is
  origin's writes the same line as origin. `fetched_at` is not in the digest
  and not compared with the previous record: a fetch that brings nothing
  moves it too. basou still does not fetch. The `repos` method stays 2. A
  record of version 1 or 2 keeps `behind_main`, so the first difference from
  one shows `behind_main` gone and `base`, `behind` and `ahead` come.
  `basou board measure` prints them on each repo's line (or that there is no
  base), the board page measured on the spot draws them as columns, and
  `basou board guide` says how to read them: `ahead` with `branch` before
  judging 04, and both counts as maybe old when `fetched_at` is null or old.
- **A branch a `github_ci` or `github_check` observation names may not have
  a part that starts with `.`** (in a board of any version). git takes no
  such branch, and GitHub reads `a/./b` in the path of a request as `a/b`,
  another branch. A branch refused now says what is wrong with it: a
  character it may not use, a start with `-`, `.` or `/`, a `..`, a `//`, a
  part that starts with `.`, or an end with `.` or `/`.
- **`basou board guide` writes what a board declares as code in its prose**
  (a repo, a branch, a workflow, a package and a URL), as it already did
  for a `github_check`, so a name such as `_x_` is not read as emphasis.
  In its prose and sources it now escapes what its template of the record
  already escaped (the Arabic letter mark, the zero-width and direction
  marks, the word joiner and the invisible operators, the byte order mark,
  and a surrogate not in a pair), so a value reads the same in both.

## 0.70.1 — 2026-10-17

### Fixed

- **`basou board measure` (experimental) counts how far HEAD is behind
  origin's default branch, not always `origin/main`.** It read only
  `refs/remotes/origin/main`, so a repository whose default branch is
  `master`, or any other name, never had a `behind_main`, and the
  measurement still said it was complete, as it does for a repository with
  no origin. It now counts against the branch of origin that
  `refs/remotes/origin/HEAD` names (a clone sets it, and
  `git remote set-head origin --auto` sets it later), and against
  `origin/main` when `origin/HEAD` names none (it is not set, or is not a
  symbolic ref), as before. The value is not measured, and `not_found` says
  why, when `origin/HEAD` names a branch that is not there (as after the
  default branch is renamed and a fetch prunes the old one), names a ref
  outside `refs/remotes/origin/`, or cannot be read by git; it then does not
  fall back to `origin/main`. The `repos` method is now 2, so the next record
  marks `behind_main` as measured another way. `board measure` and the board
  page say "behind origin's default branch".
- **`basou board record` (experimental) names a record by its own time.**
  The record's ULID took the time it was written, after the board was
  measured again, while `recorded_at` took the time the command started, so
  the board page's list of records and the guide gave a time a second or so
  later than the record's heading. The ULID now carries `recorded_at`, from
  a monotonic factory of its own, so records with the same `recorded_at`
  still sort in the order they were written. Records written before keep
  their names.
- **`basou board guide` (experimental) says how to ask for a manual
  observation, and what to write when the operator hands it over.** It said
  only to ask the operator and not to make it. It now asks for one thing the
  operator can do as it is written (the line to run and where to run it, or
  the page to open, and what to send back), and, when the operator says to
  make it, to make it and say so in the source.
- **`basou board guide` and `basou board init` (experimental) ask for
  decision and task ids in full.** A shortened id in a board's declaration
  matched two decisions, the first of them voided. The guide asks for
  decision and task ids with all 26 characters in the prose, and for a
  decision id in full in a milestone's `ref`; the comment `init` prints on
  milestones says the same.

## 0.70.0 — 2026-10-16

### Changed

- **`@basou/core`: `replayEvents` and `readAllEvents` take the store's paths
  and a session id, and check the entry at the session's name themselves.**
  They took the session's directory and relied on their caller to have
  checked it. They now refuse an entry that is a symlink, whatever it points
  to, or a file, with `SessionNotADirectoryError`, and an id that is not a
  session id with `Invalid session id`, before reading anything. They do not
  check `.basou/sessions` itself, so they still read a federated mirror whose
  `.basou/sessions` is a symlink. No command reads anything differently:
  every caller already passed an id from a listing or a check.
- **`@basou/core` exports `SessionNotADirectoryError`**, which carries the
  `sessionId` and the `kind` of the entry (`symlink` or `not_a_directory`).
  `assertSessionDirSafe` and `resolveSessionId` throw it where they threw a
  plain `Error`; its message is the one they gave.
  `enumerateSessionEntries` also returns `symlinks`, the entries of
  `notDirectories` that are symlinks.
- **`@basou/sdk` tells such an entry apart by the error's class instead of
  its message.** `getSession`, `readEvents` and `streamEvents` return `null`,
  an empty list and nothing for it, as before.
- **A session's `events.jsonl` or `session.yaml` that is a symlink, whatever
  it points to, or anything but a regular file is not followed.** basou read
  through such a file, reading a log or a `session.yaml` from outside the
  store, and a FIFO there made `basou verify`, `basou board measure` and every
  command that reads the session's events wait without end. basou never
  creates either form. Nothing is now read through it or waits on it, and
  nothing is appended or written through it:
  - `basou verify` reports the session `tampered` with a new `reason`,
    `events_not_a_file` or `yaml_not_a_file`, and `event_count` `0`. It used
    to follow the file and report what it found behind it — `verified`, exit
    `0`, for an intact log behind a symlink — or wait on a FIFO. A
    `session.yaml` that is a regular file is still read beside an
    `events.jsonl` that is not, so a newer basou's session is `unsupported`
    as before, and `session_yaml_invalid` is reported as on any row. `session
    rechain` skips such a session with the same reasons and exits non-zero,
    and an in-place re-import skips it as a prior whose chain fails
    verification.
  - The commands that read the session by its id stop with `<file> of session
    <id> is not a regular file; a symlink or anything else there is not
    followed`: `session show`, `approval show`, `approve` and `reject` (which
    leave the approval pending), `session note`, `decision record`, a `task`
    command attaching to the session, and `exec` and `run` for the session
    they started. `approve` and `reject` went on when they could not read the
    `session.yaml`; they stop for one that is not a regular file. `basou
    view`'s session page answers `404` with the message for a `session.yaml`,
    and shows the session without its events for an `events.jsonl`.
  - The commands that list or summarize sessions leave out a session whose
    `session.yaml` is such, with a warning naming its full id
    (`session_yaml_not_a_file`); one whose `events.jsonl` is such is kept, its
    events unreadable (`events_jsonl_unreadable`). `import` warns that a
    session whose `session.yaml` is such may be imported again, and `task
    refresh-linkage` keeps a link to it.
  - A directory where `events.jsonl` should be, which these commands reported
    as a failure to read it, is one of these cases: `basou verify` reports the
    session `tampered` instead of stopping without output, and `report
    generate` counts it `tampered` instead of leaving it out of the integrity
    tally.
- **`docs/spec/compatibility.md` bounds a command coming to refuse a layout
  basou never creates,** the one way an invocation moves from `0` to a
  non-zero exit within `1.x`, as this change does: nothing changes on a
  layout basou creates, the refusal names what it refuses, and the changelog
  lists it. A `basou verify` row that passed may come to fail as `tampered`
  under that bound, beside the existing rule that a new `reason` only refines
  a status.
- **`basou board measure` raises the method of `integrity`, `trail`,
  `review_gaps`, `freshness` and `effort` to 2,** as each counts such a
  session differently: `integrity` counts it as `basou verify` judges it, and
  each other section is not measured when a file it reads is such — `trail`,
  `review_gaps` and `effort` read the `events.jsonl`, and `review_gaps`,
  `freshness` and `effort` the `session.yaml`.
- **`@basou/core` exports `SessionFileNotAFileError`, `lstatSessionFile` and
  the types `SessionFileName` and `SessionFileKind`.** The event readers,
  `readSessionYaml` and the chained append throw the error, which carries the
  `sessionId`, the `file` and the `kind` (`symlink` or `not_a_file`).
  `SessionSkipReason` gains `session_yaml_not_a_file`, and `RechainResult`
  gains `events_not_a_file` and `yaml_not_a_file`.
- **`@basou/sdk` does not follow such a file either.** `listSessions` and
  `getSession` leave out a session whose `session.yaml` is such, as one whose
  `session.yaml` cannot be read; `readEvents` and `streamEvents` return no
  events for an `events.jsonl` that is such, where they read through it or
  waited on it, and report it to `onDiagnostic` as an unreadable log
  (`events_jsonl_unreadable`), as `stats` and the renderers do.

## 0.69.0 — 2026-10-16

### Changed

- **`-` as the file of `--file`, `--from-file` or `--from` is refused: it is
  reserved for standard input.** `basou decision capture`, `basou review
  record` and `basou note` read `--file -` as a file named `-`, and so did
  `basou session import --from -`. They now refuse it before reading
  anything. The first three say to omit `--file` to read stdin or to pass
  `--file ./-` to read a file named `-`. `session import` says that it does
  not read stdin, to write the JSON to a file and pass its path, and that a
  file named `-` is read with `--from ./-`. `basou task new` and `basou
  session note` already refused `--from-file -`, saying that stdin was not
  supported in v0.1; they now give the same reason, say that they do not read
  stdin, and point at a file, then at `--description` or `--body`, and at
  `--from-file ./-` for a file named `-`. With `-` refused by all six flags,
  a later release can read stdin for it by adding to what they accept,
  without changing what any of them means.
- **`docs/spec/compatibility.md` reserves `-` for standard input, guarantees
  `basou review record`'s input shape, and says what a signal's exit code
  means across platforms.** Within `1.x` a flag may come to accept a value it
  refuses, as an addition, only when every invocation accepted before parses
  and behaves as before. If an input-file flag, one of today's six or one
  added later, comes to accept `-`, it will read standard input. `basou review
  record`'s JSON input is now a documented input shape, like `basou decision
  capture`'s: the fields, types, required fields and enumerated values of the
  `Input format` section of `--help`, while whether a `repos` entry names a
  repository root follows `basou review-gaps`. The envelope of `basou session
  import` is named among the input shapes, under its own version rule. For a
  child of `basou exec` or `basou run` that a signal ended, any signal but the
  five with fixed values gives `128` plus its number on the POSIX platform
  basou runs on, comparable only there. A signal sent to basou itself counts
  only if it is `SIGINT` or `SIGTERM`; any other ends basou before the run is
  recorded. A signal Node has no name for is outside the promise, and today's
  exit `0` for it is described, not promised (`docs/spec/schemas.md` says the
  same of the event). The deprecation policy records refusing `-` as the one
  exception, since the policy was adopted in `0.31.0`, to a flag keeping what
  it accepts through `0.x`, and the README says so.
  `docs/spec/terminal-and-import.md` points `session import`'s refusal of
  `--from -` at the reservation.

### Fixed

- **`basou exec` and `basou run` exit as the platform's shell reports a child
  a signal ended, for every signal Node names.** A signal other than
  `SIGHUP`, `SIGINT`, `SIGQUIT`, `SIGKILL` and `SIGTERM` gave `129`,
  `SIGHUP`'s value, whatever it was. It now gives `128` plus the signal's
  number on the platform basou runs on: `SIGSEGV` gives `139` and `SIGPIPE`
  `141` on Linux and macOS, while `SIGUSR1` gives `138` on Linux and `158` on
  macOS, so such a value is comparable only on one platform, and the recorded
  signal name says which signal it was. `docs/spec/compatibility.md` now
  promises this (see Changed). A signal Node has no name for (`SIGEMT` on
  macOS, the real-time signals on Linux) still reaches basou as an exit code
  of `0`, so basou still exits `0` for it.
- **`basou decision capture` and `basou review record` no longer print the
  path of a `--file` they cannot read.** `Input file not found: <path>`
  carried the path as given, which can be absolute, and most other failures
  to read it (a file without read permission, say) passed on Node's own
  message, which names the path. They now say `--file names a file that does not exist`,
  `--file names a directory, not a file` or `Could not read the file --file
  names`, as `basou note` does, and `--verbose` adds the cause's code.

## 0.68.4 — 2026-10-15

### Fixed

- **`basou board guide` (experimental) says that an observation not made
  still takes the time it was tried.** It said to write a null value and an
  error for an observation that could not be made, and its template leaves
  every `observed_at` empty, but `basou board record` refuses an empty
  `observed_at` whatever the value. Step 3, the steps for a manual
  observation and the description of the record's input now say to give the
  time it was tried (for a manual one, the time the operator was asked).
- **`basou board init` and `basou board guide` (experimental) say where a
  board's milestones go.** `effort.milestones` was declared nowhere but the
  schema, so a board moved from another could lose its milestones. `init`
  now prints an empty `milestones` under `effort` with a comment saying what
  one holds, and its help says so. The guide says how many a board declares,
  what one holds, that one is drawn from the next record on, and that one is
  added with the operator's approval before the measure or after the record,
  never between.
- **`basou board guide` (experimental) says what to judge a cell that only
  the operator can see.** `unverified` was described as a run only another
  workspace can make, so a cell only the operator's own screen can confirm
  was judged `part` with a footnote on one board and `unverified` on
  another. It now covers both, asks for a reason saying who could confirm
  it, and suggests a `manual` observation for a screen checked at every
  record.
- **`basou board guide` (experimental) no longer contradicts the record's
  `portfolio` section.** Its isolation rule told the agent to bring no other
  project's numbers into the board, while every record holds how many
  workspaces the portfolio registers. The rule now covers what the agent
  writes (board.yaml, the prose, the reasons, the observations), and says
  that the `portfolio` section is basou's own measure, with no names.
- **The review gate of `basou hook stop` names the shape `basou review
  record` takes.** It listed `verdict`, `findings` and `blocked` as optional
  with no shape, so a review written with findings as strings was refused.
  It now names the values of `verdict`, says that `findings` and `blocked`
  are lists of objects with their fields, and points to
  `basou review record --help`.

## 0.68.3 — 2026-10-13

### Fixed

- **`basou board guide` (experimental) no longer counts the operator as
  someone who can read the repo from outside.** Its gate (f) counted every
  collaborator but the repo's owner, so on a repo an organization owns the
  operator, an admin of it, made a repo no one else can read print 1 where
  the guide says 0. It now leaves out the account gh is signed in as too.
- **`basou board guide` says which comes first when a Stop hook asks for a
  capture between measure and record.** A Stop hook may ask, as a turn ends,
  for decisions or a note, while the guide says to write nothing to basou
  from the measure to the record. The guide now says to write nothing it
  asks for then, to say that the board is between its measure and its
  record, and to capture after the record what is worth capturing.
- **`basou view`'s board page names its tab after the board, and the board
  measured now no longer says that no milestones are declared.** The tab
  read "Progress board" whatever board it drew, so boards open in other tabs
  could not be told apart; it now reads the heading's title. The board
  measured now (`/board?live=1`, or a workspace with no record) reads no
  `board.yaml`, yet its period said "No milestones declared." where
  `board.yaml` declares some; it now says that it does not read
  `board.yaml`.
- **`basou board init` and `basou board guide` say which measures the board
  page draws.** A measure with `lane:` is drawn in that lane's section of
  the page, and one without is kept only in the records and their
  differences, but neither said so. `basou board init` now prints
  `measures: []` with that and the kinds a measure can be, and the guide's
  steps for declaring a board say it too.

## 0.68.2 — 2026-10-13

### Fixed

- **`basou board record` (experimental) refuses a judgement made before
  `board.yaml` changed.** The digest a judgement names covered what basou
  measured but not the declaration itself, and the repos' uncommitted paths
  are counted, not listed, so editing a `board.yaml` that was already
  uncommitted moved nothing the digest covered. A lane's notes, an
  observation or anything else nothing measures could then change between
  `basou board measure` and `basou board record`, and the record kept the
  changed declaration as the one its judgement saw. The digest now covers
  the declaration as read (its defaults filled in), so it moves with any
  change to what `board.yaml` declares. Its comments and layout are not part
  of the declaration, though editing them can still move the repos' counts,
  as editing any file can. A record's digest is now
  `boardDigest(record.measure, record.declaration)` (`@basou/core`'s
  `boardDigest` takes the declaration as a second argument, and
  `boardDeclarationSnapshot` gives it). A digest an earlier basou gave
  differs from this one's, as after any upgrade: measure again.
- **`basou board guide` (experimental) no longer sends an agent around a
  working alias.** It told an agent to call the command that printed it
  wherever `basou` is an alias of an interactive shell, which led one to
  replace the alias by hand where it worked. It now says to call `basou` as
  it is, an alias included, where `basou --version` prints the version and
  build that printed the guide, and that command otherwise. It also says
  that the digest covers `board.yaml`, and that the repos' uncommitted paths
  are counted.

## 0.68.1 — 2026-10-10

### Fixed

- **`basou view`'s board page draws a record's own review of the axis.** A
  record that reviews the axis (`axis_review` in the input of the
  experimental `basou board record`) said so nowhere on the page: the
  footnotes gave the last review, and whether one was needed, as measured
  before the record was written, so the record's own review was left out and
  the one before it was called the last. For such a record the footnotes now
  add its review (the triggers and the summary, marked as reported), call the
  measured one the previous review, and the need the one before this record.
  The page's data (`GET /api/board`) gives it as `footnotes.axis.this_review`,
  null for a record that reviews nothing. Those are drawn as before.

## 0.68.0 — 2026-10-09

### Added

- **`basou board record` (experimental) refuses an input whose words name
  another workspace the portfolio registers.** A board holds one workspace's
  own work. Every text of the input, keys included, is checked against the
  directory names `~/.basou/portfolio.yaml` registers, the workspace's own
  excepted, as `basou orient` checks a position: the prose (summary, each
  lane's, the operator's turns and their sources, the footnotes), each
  observation's name, value (however nested), source and error, each cell's
  lane, stage and reason, the axis review's summary, the model the judge
  names, and any key the input should not have. One that names another is
  refused, nothing written, `--dry-run` too, before anything else about the
  input is checked (a refusal of its shape would quote it): the refusal
  lists where, naming only the words of the input's shape and saying of a
  name someone chose that it is one, never which workspace. With no
  `~/.basou/portfolio.yaml` there is nothing to check against; one that
  cannot be read, or does not list workspaces as basou reads them, is said
  to be so on stderr, and the record goes on.
- **`basou orient` says when the workspace keeps a progress board, and how
  to update it.** When the manifest declares the workspace's own repo
  private and `board/board.yaml` is there, the position's "where you are
  now" ends with one line: when the last record was written (from its name,
  the day on this host's clock) and how long ago, or that there is none yet;
  the axis's version the declaration gives; and to follow `basou board
  guide`. `basou refresh` writes the same position, and the SessionStart
  hooks hand it to a Claude Code or Codex session, so an agent learns of the
  board, and where its steps are, with no skill of its own. Only the
  records' names and the declaration's `axis.version` are read, as `basou
  board` reads YAML (a board.yaml larger than 128 KiB is not read): a board
  that cannot be read is said to be so (the records cannot be read, the axis
  version is unknown), and never fails the position, changes an exit code or
  the hooks' output beyond that line. The line is basou's own words around a
  date and a version, so the check for other workspaces' names passes it
  over. A workspace with no board gets no line.
- **`basou board init` (experimental) prints a board.yaml to start a board
  from.** It is of the newest `board_version`, in the language the manifest
  declares for the workspace's own repo: a title from the workspace's name,
  the six stages with a meaning each (concept, spec, built, merged, open,
  live), one sample lane to cut again (a board needs one), nothing to
  observe, no component registered (the first measurement names every one it
  finds, which fires the axis review that registers them), an axis of
  version 1 reviewed every 60 days, and the effort from the day of the first
  session in this host's time zone, as the board page counts it with no
  board (today when there is none). Where the host's zone has no name a
  board can declare (none, or an offset such as `+00:00`), the time zone is
  left out and a comment and stderr say to write it, and with no name at all
  the start is today in UTC, said so. It writes nothing, and runs only from
  the top of the workspace's own repo: its help and `basou board guide` say
  to save it through a file of its own inside `board/`, linked into place
  only where no `board.yaml` is (a link never replaces one) and removed
  either way, never by printing straight into `board/board.yaml`, which the
  shell empties before init runs. It exits 1, printing nothing, where a
  board is already declared (a link to nothing included), the workspace's
  own repo is not declared private, or it is run from elsewhere.
- **`basou board guide` (experimental) prints the steps an agent follows to
  judge the board and record it, so a workspace needs no skill of its own
  for that.** The steps are filled in with the workspace's default board
  (`board/board.yaml`, read only when the manifest declares the workspace's
  own repo private): where it is, its last record and when, the axis's
  version and last review, the language the prose is written in, the port
  its page opens on (chosen from the workspace's path, never `basou view`'s
  default) and a working directory of its own; the commands that take the
  other repos' state before and after (each one's HEAD and a hash of what
  its working tree holds beyond it), measure, record and open the board,
  runnable as printed once the judging model's name is put in (they stop
  without it); how to make each observation the board declares
  (the read-only command, the value to take from it, its source, and how to
  write one that could not be made), the manual ones listed as the
  operator's; the principles of judging, with each stage's meaning, `look`
  and `notes` and each lane's notes; the record's input to fill in, with
  every cell's state left empty and the previous record's state and reason
  beside it (record refuses the template as printed, so it cannot be passed
  on unjudged); the gates before a commit; and what not to do. With no
  board declared, it says how to declare one. It writes nothing and sends
  nothing, and has no `--json`: the text is for an agent to read and its
  shape is not promised. It exits 1, saying why on stderr, when the
  workspace's own repo is not declared private or its `board.yaml` does
  not read.
- **A board can declare what to observe outside basou, and what to look at
  when judging each stage (`board_version: 2`, experimental).** `observe`
  lists observations, each under the `key` its record holds it by, of seven
  kinds: an npm package's published version (`npm_version`, `package`), a
  GitHub repository's latest release, open issues or open pull requests
  (`github_release`, `github_open_issues`, `github_open_prs`, `repo` as
  `owner/name`), the conclusion of a workflow's latest run on a branch
  (`github_ci`, `repo`, `workflow` as its file name, `branch`, by default
  `main`), the version a web page shows (`page_version`, an `https://` URL
  with no user name or password), and one only a person can make (`manual`,
  `how`, in words). basou does not make them and sends nothing; each value is
  held to its shape when the board is read, since the steps a judge follows
  turn it into a command. A stage may add `look` (what to look at) and
  `notes` (what to mind when judging it). A version 1 board is read as
  before, and is told that version 2 reads these keys when it has them. A
  record of a board that declares observations must give exactly those, one
  not made as `null` with its error: one left out, or one the board does not
  declare, is refused, nothing written. Records are now `record_version: 2`,
  holding the observations and the stages' `look` and `notes` the board
  declared; a record of version 1 is still read, compared with and drawn.

## 0.67.0 — 2026-10-08

### Added

- **`basou view`'s board page measures the workspace on the spot when there
  is no record to draw.** With no record yet, or no `board/board.yaml` read
  (the manifest does not declare the workspace's own repo private), `/board`
  now measures what `basou board measure` measures without a declaration and
  draws it, saying it was measured now and is not a record: the period and
  effort, from the day of the first session in this host's time zone; each
  repository the manifest declares (the workspace's own repo when it declares
  none), with HEAD, its branch, the last commit, the commits, the uncommitted
  paths and the commits behind `origin/main` as of the last fetch; the
  decisions and open tracks; how many sessions there are and how many
  `basou verify` does not find verified; the review gaps; the newest session
  and the sessions not yet imported, counted by the dry run `basou orient`
  runs; and the components the markers find. A page drawing a record links
  to the same measurement (`/board?live=1`), and a button measures again.
  Nothing on it is judged (no reach matrix, lanes or operator's turns), it
  writes nothing, so it needs no private repo, and it is not served in
  portfolio mode. Like every page of `basou view`, it is a local UI and not
  an API.

### Fixed

- **`basou view` no longer lets two imports, or dry runs of one, spoil each
  other.** An import the view runs, and the dry run that counts the sessions
  a refresh would import for a portfolio card, capture the console the
  import writes to, which only one can do at a time. Two at once (the
  portfolio opened in two tabs, or while a refresh or import runs) could
  leave a card saying its freshness could not be checked, a refresh failing
  with `Import produced no parseable result`, or the import's JSON result
  printed by the view. Every capture now waits its turn, the board page's
  measurement included.

### Internal

- **`@basou/core` measures a workspace with no board declared.**
  `measureBoardLive` runs the built-in sections of a board's measurement that
  need nothing from a declaration, and `boardLivePage` lays the result out for
  the board page. The effort section's start may be left out: the days then
  start on the day of the first session, or today when there is none or the
  sessions cannot be read (which is said under `not_found`). With no time zone
  declared and none named for this host, the effort is not measured, as
  before, and such a start is only a label: today in UTC. A declared start is
  measured as before.

## 0.66.0 — 2026-10-08

### Fixed

- **The commands that read or write a workspace's trail now work from its
  workspace view.** From a workspace view (a directory outside git that links
  its planning repo), `basou verify`, `view`, `status`, `stats`, `report
  generate`, `decisions generate`, `approval list`, `show`, `approve` and
  `reject`, `decision record`, and `import claude-code` and `import codex`
  stopped with `Not a git repository. Run 'git init' first, then re-run
  'basou <command>'.`, advice that would have made the view a repository. They
  now resolve to the repository the view links, as `orient`, `refresh`,
  `note`, `decision capture`, `task` and the other commands already did, and
  say so on stderr (`Resolved workspace view to ...`). Run from a portfolio
  member (a repository whose trail another workspace aggregates through its
  `import.source_roots`), they now resolve to that workspace too, as those
  commands do. A directory that is neither keeps the `git init` advice.
- **`init`, `project new`, `exec` and `run` say so when they are run from a
  workspace view.** They work on the repository they run in, so they still
  stop outside git, but from a workspace view they now print `Not a git
  repository: this is a workspace view (it links <name>). Run 'basou
  <command>' inside a repository instead.` rather than advising `git init`.
  A directory that is not a view keeps the `git init` advice.
- **`basou view --portfolio --check` counts a registered workspace view or
  portfolio member as the workspace it resolves to.** Its capture-coverage
  report listed such an entry among those `import cannot run in` (`not a git
  repository`, or `no .basou store`) and counted the logs under the roots of
  the workspace it resolves to as imported by no registered workspace, although
  `basou refresh --portfolio` already imported them and `basou import` now
  does too. It now resolves each entry as those commands do, against the
  registry it checks.

## 0.65.0 — 2026-10-08

### Added

- **`basou board measure` (experimental) measures a progress board.** A
  board is declared in a `board.yaml`: its lanes and stages, and what to
  measure in the workspace's repos (counts of files, directories, lines and
  matching lines, a value captured from a file, the length of a JSON array or
  object) and in its own trail (decisions, open tracks, tasks), with ratios
  between them. `measure` reads the declaration, measures it at the working
  tree or at a revision, and prints the result, or JSON with `--json`. It
  also measures each repo the manifest declares: HEAD and its branch, the
  committer time of HEAD's commit, the commits reachable from HEAD, the files
  in the working tree, the paths `git status` names, and the commits behind
  `origin/main` as of the last fetch (a detached HEAD, a branch with no
  commit yet and a missing `origin/main` are nulls that mean so); and the
  workspace's own decisions, live decisions and open tracks with their ids
  and titles, newest first as `basou orient` lists them, read from the
  events (a decision recorded twice under one id counts once); and how many
  of the workspace's own sessions have each status `basou verify` gives,
  every status listed, and how many are not verified; and how many units of
  work (one session's commits in one repository, or those of one session
  that could not be placed in any repository) `basou review-gaps` finds of
  each verdict, every verdict listed, and how many are gaps, over every
  repository and with its default window; and how many workspaces
  `~/.basou/portfolio.yaml` registers and how many of them are initialized,
  as `basou portfolio` lists them, as counts only (no name or path; no
  `~/.basou/portfolio.yaml` is a null that means so); and, as `basou orient`
  judges freshness, when the newest session that is not archived started (no
  such session is a null that means so) and how many sessions a `basou
  refresh` would newly import, import again, or, their native log having
  grown, could not import again safely (a session whose log shrank is in
  none of them), counted by a dry run that reads this host's Claude Code and
  Codex logs; and the work since the board's declared start, by day in its
  time zone: the active time as `basou stats` measures it (every session's
  intervals merged, and Claude Code's and Codex's each merged apart, an
  interval that crosses a midnight split between the days; no Codex session
  at all is a null that means so), the output tokens of the sessions that
  recorded them, with how many Claude Code and Codex imports recorded none,
  and in each repository the manifest declares, the commits reachable from
  HEAD authored each day; and the components that built-in markers (a
  package manifest, a build file, a container, an edge or hosting config, an
  env example, infrastructure as code, a CI workflow, a database schema or
  migrations, SQL) find in the working tree of each repository, each keyed
  by the name of the repository's directory and the component's directory,
  and held against the declaration's `components`: those it does not
  register, those it registers or the previous record found that were not
  found now, and those whose kinds are not the previous record's (with no
  previous record, `kind_changed` is a null that means so); and whether the
  board's axis is due a review, by the triggers it can judge: the components
  found unacknowledged, gone or with changed kinds, `review_due_days` passed
  since the last review (that of the last record with an axis review, its
  day in the effort's time zone, or else the declaration's `seed_review`) by
  the effort's time zone, with `--model`, a model other than the one that
  reviewed last (names compared lower case, each run of anything but an
  ASCII letter or digit as one `-`, or as written when one has no such
  letter or digit; an empty `--model` is refused), and a built-in section's
  method that is not the previous record's, each with what it rests on, and
  the triggers it did not judge. With no review on record, the time trigger
  fires, and the model trigger too when `--model` is given.
  `review_needed` is null when nothing fired and the components or a time
  zone to count days in were not measured, or a record could not be read.
  The previous record is, for a declaration named `board.yaml`, the last by
  name in the `records/` beside it of the files named as a ULID with
  `.json`. Against it the result also says what moved (`diff`): each value
  that moved, a number with its change, marked when its section's method
  changed; the methods that changed; and the values there only now or only
  then (the clock, the freshness, the axis and its not_found entries,
  `measured_with` and the daily rows of the effort are not compared). The text summary puts it first. A
  record that cannot be read is not taken as no record: the diff, what the
  components it alone found and the triggers it bears on are then null or
  not judged, with a reason under `not_found`. It
  writes nothing (not even the task index or a stale git index), sends
  nothing (a partial clone is not fetched from), starts no file system
  monitor, and runs no import. Counting the uncommitted paths runs `git
  status`, which runs the clean filters a repo configures and looks into
  its submodules as any `git status` does (git-lfs may then store objects
  under `.git/lfs`). Include and exclude patterns are
  matched as git matches a `:(glob)` pathspec. A value that cannot be
  measured (a missing repo, revision or file, a file or blob that cannot be
  read, a directory git could not open or whose ignore file it could not
  read, a symlink out of the repository, sessions that cannot be listed or a
  `.basou/sessions` that is a symlink or not a directory, an event line that
  cannot be read, a session `basou verify` cannot read, for the review gaps,
  the newest session and the effort's time and tokens a `session.yaml` that
  cannot be read, for the review gaps and the effort's time and tokens an
  `events.jsonl` that cannot be read, a
  `~/.basou/portfolio.yaml` that `basou portfolio` refuses, a dry run of an
  import that cannot run, a previous record that cannot be read, commit
  dates git cannot give, no declared time zone
  for the effort where this host's cannot be named, for the components two
  repositories in directories of the same name or a directory whose name is
  not valid UTF-8, and for the trail, the
  review gaps, the newest
  session and the effort's time and tokens an entry named as a session that
  is not a directory, which the integrity counts as tampered as `basou
  verify` does)
  is `null`, with a reason under `not_found`, and is never counted as zero. The result carries a digest of its values but the
  freshness, which moves as work goes on, the measuring session's own included,
  the axis, which rests on the day, the model and the records rather than on
  what was measured, the diff, derived from the previous record, and the
  days elapsed and today's row of the effort,
  which move with the clock. The
  declaration is read from `board/board.yaml` in the workspace only when the
  manifest declares the workspace's own repo private; otherwise `--board` is
  required. Exit codes: `0` when everything was measured, `1` when something
  was not (the result is printed) or when the declaration or manifest cannot
  be read (nothing is printed on stdout). `basou board` is the first command
  on the experimental list of `docs/spec/compatibility.md`: its flags, output
  and files may change at any release, `--help` marks it `[experimental]`, and
  each time one of its subcommands starts it says so on stderr (a command
  line that does not parse stops before that).

- **`basou board record` (experimental) records a board with a judgement of
  it.** It reads a JSON object from stdin or `--file` (`-` is stdin): the
  digest of the measurement the judgement saw, observations from outside,
  a cell for every lane at every stage (`done`, `part`, `blocked`,
  `shelved`, `none` or `unverified`, with a reason for the last three),
  prose, who judged (`judged_by.self_reported` is always true), and the
  triggers of an axis review, if there was one. It measures the board
  again, as the judge's model, and writes nothing unless the digest is the
  one the judgement saw. The input is checked whole first: an unknown key
  anywhere but the names of observations, a lane or stage the board does
  not have, a missing or doubled cell, a missing reason, and an
  observation whose time is not a date of the calendar or whose value is
  not a JSON value or nests more than 100 deep are each reported, and
  nothing is written. Stages left behind (not started,
  blocked or shelved before one done or begun) are recorded, not refused.
  The record (the declaration as parsed, defaults filled in, the
  measurement, the input and the stages left behind) is written whole to
  `records/<ULID>.json` beside the `board.yaml`, through a file whose name
  is not a ULID's. It reads only a file named `board.yaml`, so that one
  `records/` holds one board's records, never writes under a `.basou/`
  directory, and, since a record holds what the trail holds, refuses a
  `records/` that no repo the manifest declares private holds unless
  `--not-private` is given. It says what moved since the previous record,
  in the measurement, the cells and the observations, in its text and under
  `diff` with `--json`, and what the measurement recorded could not measure
  (`not_found`); the record does not hold the diff, which the previous
  record derives. `--dry-run` checks where the record would go
  and the input, and measures, but writes nothing. Exit codes: `0` when the
  record was written (or, with `--dry-run`, everything checked out), `1`
  when it was refused, saying why and that nothing was written. The README
  and the local-first invariant of `docs/spec/compatibility.md` now say
  that an experimental command may write beside a file of yours that it
  reads, never under `.basou/`, and that what it writes is not part of the
  trail.

- **`basou view` shows the experimental board at `/board`, in single mode.**
  The page draws one record of `board/board.yaml` (read only when the
  manifest declares the workspace's own repo private) from the record
  alone, by the declaration it was judged by: its title and judge, a
  summary with six counts (lanes in operation, blocked and unverified
  cells, open tracks, sessions, the operator's turns) and the observations
  from outside (one not made shows the previous record's value), the period
  and effort (six counts, the commits, and charts of the milestones, the
  active time by day with Claude's and the rest not at the same time
  stacked, and the running total, with a table by week; a day or a week
  part of which was not measured is not totalled), the reach matrix with the cells that moved since the previous
  record marked and the stages left behind above it, where each lane is,
  the ratios, the operator's turns, and footnotes. What the judge reported
  is marked as such. Its fixed strings are in the language the anchor
  declares. A link in the header leads to it, and earlier records open from
  it. It draws from the records, never from the board.yaml as it is now
  (the manifest says whether there is a board and in which language), takes
  no new flag, and is not served in portfolio mode. Like every page of `basou view`, it is a local
  UI and not an API.

### Changed

- **`@basou/core` now depends on simple-git 4, for four advisories against
  3.36.0 and earlier, and the git basou runs through it no longer sees part
  of the caller's environment.** simple-git 4 leaves every variable whose
  name starts with `GIT_`, in any case, and `EDITOR`, `VISUAL`, `PAGER`,
  `PREFIX` and `SSH_ASKPASS`, out of the environment of the git it runs, and
  sets `GIT_TEST_DISALLOW_ABBREVIATED_OPTIONS=true` there, which the
  programs git starts (a clean filter, say) inherit. basou runs git through
  it to find the repository (nearly every command does, `basou board
  measure` included), for the snapshots of `basou run` and `basou exec` and
  the diff of `basou run`, to observe the files a session changed (the hooks
  and the imports), to check the files `basou project wiring` reports, for
  the remote URL `basou view` shows, and in `@basou/sdk`'s
  `resolveWorkspaceRoot`. So, for instance, `GIT_CEILING_DIRECTORIES` no
  longer stops basou from finding a repository above the working directory,
  `GIT_CONFIG_GLOBAL` no longer points that git at another global config,
  and `GIT_OPTIONAL_LOCKS=0` no longer keeps its `git status` from
  refreshing the index. basou starts the git that `basou board measure`
  measures with, and the git of `basou view`'s portfolio safety check,
  itself, and those see the caller's environment as before. The advisories
  are GHSA-v5rq-49vh-5v5c, GHSA-x6jw-m9v5-85vh, GHSA-g4wm-2vf7-vfgr and
  GHSA-858h-whjf-mvg5.
- **A refused `.basou/tmp` is said instead of costing sessions their
  observed files without a sign.** With `.basou/tmp` or
  `.basou/tmp/observations` a symlink or a file, the hooks write no
  observation and an import reads none, so a session imported there records
  only the files its transcript names, and nothing said why. `basou import
  claude-code` and `basou refresh` now say so in one line on stderr, naming
  the directory and the workspace: `basou: .basou/tmp is a symlink; refusing
  to operate (in <workspace>). ...`. `refresh --portfolio` says it for each
  workspace concerned and `refresh --watch` once, when it starts. `--json`
  output is unchanged.
- **`docs/spec/compatibility.md` now has a list of experimental commands, and
  states that `basou view`'s routes and pages are not an API.** Each row names
  a top-level command, which is experimental together with every subcommand
  under it. Such a command is outside every guarantee of the document,
  including the `0.x` freeze of the deprecation policy, except four things:
  it exits `0` when it succeeds and `1` on every failure it reports, taking
  no value from the CLI-wide exit-code allocation; the invariants hold for
  it; it writes nothing under `.basou/`; and a guaranteed command keeps every
  guarantee whatever an experimental command has written. A command can join
  only in the release that introduces it, so no existing command can be moved
  off the guaranteed surface this way. Leaving the list is a one-way
  promotion in a minor release, which guarantees only the files and shapes
  that release names; a command may instead be removed at any release.
  `--help` marks these commands `[experimental]`, but the table decides. The
  first command on it is `basou board`. `basou view`'s HTTP routes and pages
  are a local UI; read the trail through `@basou/sdk` or the `--json` output
  of a command that is not experimental. The README and the portfolio section
  of `docs/spec/cli-commands.md` say the same.

### Internal

- **`@basou/core` reads the declaration file of a progress board.**
  `parseBoardDeclaration` checks the text of a `board.yaml` (its lanes,
  stages, measures, ratios, components, axis and effort) against the
  manifest's repo paths, and reports every problem it finds at once, each
  starting with where it is. An unknown key anywhere is refused, and an
  unknown `board_version` stops the reading at once. The file is read as YAML
  1.2 only, and a key that is not a string is refused rather than renamed.
  The shape has no published JSON Schema.
- **`@basou/core` reads `~/.basou/portfolio.yaml`.** `loadPortfolioConfig`
  moves from the CLI into `@basou/core`, with `PortfolioConfigMissingError`
  for a config that is not there and the two checks `basou portfolio` makes
  of each workspace (whether its path is there, and whether it owns a
  `.basou/` directory), so that `basou board measure` counts what `basou
  portfolio` lists. The commands that read the portfolio read it as before.

## 0.64.0 — 2026-10-04

### Fixed

- **`exec` and `run` no longer leave a session behind when no lock can be
  taken.** When `.basou/locks` could not be written (a permission error, for
  instance), `basou exec` and `basou run` wrote the session's directory and
  `session.yaml` before taking their first lock, then failed with `Failed to
  acquire lock` and left a session in `initialized` with no events, which
  `session list` listed and `orient` showed as the last session. They now take
  the session lock before writing anything, and stop with the same error
  without a session. When `.basou/sessions` cannot be written either, they
  now print `Failed to acquire lock` where they printed the native error,
  which named an absolute path. A `.basou/locks` that is a symlink was
  already refused before anything was written, and still is.
- **`exec` and `run` no longer print an absolute path when they cannot
  create the session's directory.** With `.basou/sessions` not writable (a
  permission error, for instance), they printed the native error, `EACCES:
  permission denied, mkdir '<absolute path>/.basou/sessions/<session id>'`.
  They now print `Failed to create session directory`, as `note`, `decision
  capture`, `review record`, `task new` and the other commands that start a
  session already did.
- **`exec` and `run` no longer leave an empty session directory behind when
  they cannot write its `session.yaml`.** When that first write failed (a
  session directory created read-only under `umask 222`, for instance), they
  stopped with `Failed to write YAML file` and left the directory without
  it, and every later `session list` printed `Skipped <id>: session.yaml not
  found`. They now remove the directory before they stop, as the other
  commands that start a session already did.
- **`init` no longer creates directories through a symlinked
  `.basou/approvals`.** When `.basou/approvals` was a symlink to a directory,
  `basou init` and `basou project new --apply` created `pending/` and
  `resolved/` where it pointed, outside the store. On a store without a
  manifest, or with `--force`, they then initialized the workspace;
  otherwise they stopped with `Already initialized`. A symlink that pointed
  nowhere, or at a file, had nothing created through it, and they stopped
  with an error naming `.basou/approvals/pending` or
  `.basou/approvals/resolved`. In every case they now stop first, with
  `.basou/approvals is a symlink; refusing to operate`, and create nothing.
  A `.basou/approvals` that is a file is now reported as `.basou/approvals
  exists but is not a directory` before anything is created, where the error
  named `pending` or `resolved`, whichever failed first. A `.basou` that
  cannot be searched is now reported as `Failed to inspect .basou/approvals`,
  where it was `Failed to create` and one of the directories. A symlink at
  any other directory of the layout had nothing created through it, and
  still has not.

### Internal

- **`@basou/sdk`: a store refusal is retyped by every method of a
  `Workspace`, from one place.** The retyping was attached by hand to each of
  the twelve methods that read a store today, so a method added later, or a
  `manifest` or `status` whose path in `@basou/core` came to check a store,
  would have let core's untyped `Error` through. It is now applied to every
  method when the workspace is opened, and an error the SDK has already
  retyped is not retyped again. The tests list every method with the stores
  it reads, keyed by the `Workspace` interface, so a method left out does not
  compile. No change in behavior.

## 0.63.0 — 2026-10-03

### Fixed

- **A lock that cannot be taken no longer prints an absolute path.** When
  `.basou/locks` could not be written (a permission error, for instance), the
  commands that take a lock and print its error as it is — `task new`, `task
  status`, `note`, `decision record`, `exec` and others — printed the native
  error, such as `EACCES: permission denied, open '<absolute
  path>/.basou/locks/...'`, even without `--verbose`. They now print `Failed
  to acquire lock`, as `session rechain` already did; `--verbose` adds the
  error code as the cause, as for other errors.
- **`@basou/sdk`: `getApproval` no longer reads an approval file through a
  symlink.** An `approvals/pending/<id>.yaml` or `approvals/resolved/<id>.yaml`
  that is a symlink was left out of `listApprovals` and of every `basou
  approval` command, but `getApproval` read the file it points to, outside the
  store. It now returns `null` for it, and `listApprovals` reports it to
  `onDiagnostic` as a skipped approval file, with its side: `skipped:
  approval_file_not_a_file (pending)`.
- **A symlink at an approval's resolved name no longer stands in for the
  approval, and `approve` no longer records a resolution it cannot finish.**
  With a pending file and an `approvals/resolved/<id>.yaml` that is a symlink,
  `approval show`, `orient` and the SDK's `getApproval` showed the file behind
  the symlink instead of the pending one, and `approval approve` recorded
  `approval_approved`, failed with `Approval already resolved at the same
  time`, left the approval pending and refused every later attempt as already
  resolved. With a directory there instead, `approval show`, `orient` and
  `getApproval` failed with `Failed to read approval`. They now read the
  pending file, and `approve` and `reject` stop before recording anything:
  `Approval <id> cannot be resolved: its entry in resolved is not a file (a
  symlink or a directory is not followed)`.
- **`basou status` no longer reports the approval directories as present
  behind a symlinked `.basou/approvals`.** With `.basou/approvals` a symlink
  to a directory holding `pending/` and `resolved/`, `basou status` printed
  `Subdirectories present: 7/7`, and `approvals_pending` and
  `approvals_resolved` were `true` in `--json` and in the SDK's `status`. Both
  are now reported as missing (`5/7`), as they already were when `pending` or
  `resolved` itself is a symlink.
- **No lockfile is created behind a symlinked `.basou/locks`.** Every command
  that takes a lock created and removed its lockfile in the directory the
  symlink points to, outside the store, and one placed there (a live pid, a
  recent time) made those commands fail as `Lock is held by another process`.
  They now stop with `.basou/locks is a symlink; refusing to operate` (or
  `exists but is not a directory`) before they write anything: `exec` and
  `run` before they start a session, `task new` before it creates
  `.basou/tasks`, `approval approve` and `reject` before they create
  `resolved/`, `basou import`, `refresh`, `orient --refresh` and each cycle of
  `refresh --watch` before they import anything (whether or not there is
  anything to import), and `session rechain` and `task reconcile` once rather
  than on every row.
- **The hooks no longer write a session's observation behind a symlinked
  `.basou/tmp`.** With `.basou/tmp` or `.basou/tmp/observations` a symlink,
  the `session-start` hook wrote the observation, which names the session's
  repositories and files by absolute path, into the directory it points to
  and left it there, and an import read it back. Nothing is written or read
  there now; as for any observation the hooks cannot write, the session goes
  on and its import has no observed files. An observation file that is a
  symlink is not read either.

### Changed

- **An approval file that is not followed is named instead of vanishing.**
  `basou approval list` prints `Skipped <id> in <pending|resolved>: not a file
  (a symlink or a directory is not followed)` on stderr for an approval file
  that is a symlink or not a file, and `approval show` adds a warning naming
  it when the approval it shows has one on the other side. `approval
  show`, `approve` and `reject` given an id that names only such an entry stop
  with `Approval <id> is not a file; a symlink or a directory there is not
  followed` instead of `Approval not found`, and a prefix it shares with an
  approval is now ambiguous rather than resolved to the approval.

## 0.62.0 — 2026-10-02

### Changed

- **Breaking (types):** `@basou/sdk`'s error classes are nominal to
  TypeScript (SDK API `0.8.0`). `BasouSdkError`, `WorkspaceNotFoundError`,
  `AmbiguousIdError`, `StoreUnsafeError` and its three subclasses each carry a
  type-only brand, so one is no longer assignable where another is typed: a
  `TaskStoreUnsafeError` where a `SessionStoreUnsafeError` is expected, a
  `StoreUnsafeError` where a `WorkspaceNotFoundError` is (the two had the same
  shape), or a plain `Error` or an object literal where any SDK error is. Code
  that did any of these no longer compiles, and neither does code that passes
  an error from one installed copy of `@basou/sdk` where a class of another
  copy at a different version is typed; at runtime that error already failed
  `instanceof` against the other copy's class. A subclass is still assignable
  to its parents, and `instanceof` works as before. Without the brand, adding
  a field to any of these classes would have broken such code at a minor.
- **`@basou/sdk`: an error's `name` is set from a string per class**, so a
  build that renames classes (a minifier, or a bundler that resolves a name
  collision) no longer changes it. The values are the same class names as
  before; a consumer's subclass still takes its own class name.
- **`docs/spec/compatibility.md` states what an SDK error guarantees**: its
  class, its `name`, the fields its class documents and which reads throw it.
  Its message, its constructor, its `cause` and extending its class are not
  covered. It also states how the errors may grow within `1.x`: a failure that
  propagates from `@basou/core` today may get an SDK class of its own, a
  condition may come to throw a subclass of today's class, a store the SDK
  comes to read gets a `StoreUnsafeError` subclass, and a read may come to
  refuse or stop following an entry under `.basou/` in a form basou never
  creates — only for an error a call already throws or a layout basou never
  creates, with a brand on every new class, and listed here. Catch
  `StoreUnsafeError` to handle every store, and keep a default branch in a
  switch on `name`. `docs/spec/workspace.md` now states that basou creates no
  symlink under `.basou/`, except in a view that `workspace.view` places
  there.

## 0.61.0 — 2026-10-02

### Fixed

- **Tasks and approvals are no longer written through a symlinked store.**
  With a `.basou/tasks` that is a symlink, `basou task new`, `status`, `edit`,
  `archive` and `delete` wrote, moved and removed the task files behind it,
  and `archive` did the same through a symlinked `.basou/tasks/archive`. With
  a `.basou/approvals`, `.basou/approvals/pending` or
  `.basou/approvals/resolved` that is a symlink, `basou approval approve` and
  `reject` removed the pending file and wrote the resolved one behind it. All
  of them exited `0`. They now stop with `<directory> is a symlink; refusing
  to operate` before they read anything from it, take a lock or record an
  event, and the approval stays pending.
- **`basou task new` no longer records a `task_created` event for a task it
  then fails to write.** With a `.basou/tasks` that is a file, it recorded the
  event and then failed with `Failed to write task file after event was
  persisted`; it now stops with `.basou/tasks exists but is not a directory`
  and records nothing. With no `.basou/tasks` at all, it failed the same way
  after recording the event; it now creates the directory before recording
  anything.
- **`basou task archive` no longer records a `task_archived` event for a task
  it then fails to move.** With a `.basou/tasks/archive` that is a file, it
  recorded the event and then failed; it now stops with
  `.basou/tasks/archive exists but is not a directory` and records nothing.
- **`basou approval approve` and `reject` no longer record a resolution that
  leaves the approval pending** when `.basou/approvals/resolved` is missing.
  They appended the resolution event and then failed to write the resolved
  file, and every later attempt was refused as already resolved. They now
  create the directory before recording anything.
- **`@basou/sdk`: `getApproval` no longer reads a file outside the store.** The
  id became a file name as given, so `getApproval("../../x")` opened and
  parsed a YAML file outside `.basou/approvals`. A string that is not an
  approval id (`appr_` and a ULID) now returns `null` without reading
  anything.

### Changed

- **A `.basou/tasks`, `.basou/tasks/archive`, `.basou/approvals`,
  `.basou/approvals/pending` or `.basou/approvals/resolved` that is a symlink
  or a file stops the commands that read or write what it holds**, as 0.59.0
  did for `.basou/sessions`, with `<directory> is a symlink; refusing to
  operate` or `<directory> exists but is not a directory`. For the task store
  these are every `basou task` subcommand, `orient`, `handoff generate`,
  `report generate`, `decision gaps` and `session import` of a session that
  names a task; for the approval store, every `basou approval` subcommand,
  `orient`, `handoff generate` and `report generate`. Either store also stops
  `refresh`, `orient --refresh` and each cycle of `refresh --watch`, before
  they import anything; `refresh --dry-run` is not stopped. These commands read through a symlink before.
  With a file, most of them already failed (`Failed to enumerate tasks`,
  `Failed to enumerate approvals`). A `.basou/tasks/archive` that was a file
  failed only `task show` (`Failed to enumerate archived tasks`), `decision
  gaps` and `task archive`, and left `task list`, `orient`, `handoff
  generate`, `report generate` and the other task commands working; they now
  all stop. `basou view` answers `500` with the error on the pages that read
  the store, and the portfolio page shows it on the workspace's card. basou
  never creates such an entry, and an absent directory is not refused.
  `basou status` does not stop. A task file or an approval file that is
  itself a symlink is handled as before.
- **`@basou/sdk`: the reads of the tasks and the approvals throw
  `TaskStoreUnsafeError` and `ApprovalStoreUnsafeError` for that layout**, and
  `SessionStoreUnsafeError` is now a subclass of a new `StoreUnsafeError`, the
  parent of all three, which carries the workspace's root on `.root` (SDK API
  `0.7.0`). `listTasks` and `getTask` throw `TaskStoreUnsafeError` for
  `.basou/tasks` or `.basou/tasks/archive`; `listApprovals` and `getApproval`
  throw `ApprovalStoreUnsafeError` for `.basou/approvals` or the directories in
  it; `renderHandoff` and `renderReport` read all three stores and throw for
  the first refused directory they reach. They read through a symlink before.
  The message is core's, naming the directory, and core's error is the cause.
  As for sessions, a task lookup given an id that is empty once trimmed, or
  `task_` alone, returns `null` without reading. `manifest`, `status`,
  `renderDecisions`, `stats` and the session reads do not read these stores
  and work as before.
- **`@basou/core`** exports `assertTaskStoreSafe` and `assertApprovalStoreSafe`,
  the checks above. The functions that read or write the task store —
  `readTaskFile`, `writeTaskFile`, `enumerateTaskIds`,
  `enumerateArchivedTaskIds`, `loadTaskEntries`, `resolveTaskId` and every task
  operation — and `loadApproval` and `enumerateApprovals` throw their errors.
  `writeTaskFile` creates `.basou/tasks` when it is absent.

## 0.60.0 — 2026-10-01

### Changed

- **`@basou/sdk`: a `.basou/sessions` that is a symlink or a file makes the
  reads of the sessions throw `SessionStoreUnsafeError`**, a new
  `BasouSdkError` with the workspace's root on `.root` (SDK API `0.6.0`),
  where they threw a plain `Error`. The message is the same, `.basou/sessions
  is a symlink; refusing to operate` or `.basou/sessions exists but is not a
  directory`, and the original error is its `cause`. The reads that throw it
  are the same as in 0.59.0 — `listSessions`, `getSession`, `readEvents`,
  `streamEvents` (from the stream, when it is read), `stats`,
  `renderHandoff`, `renderDecisions` and `renderReport` — and each checks
  the entry when it reads, so a workspace opened before the entry was
  replaced throws it too. As in 0.59.0, a session lookup given an id that is
  empty once trimmed, or `ses_` alone, returns `null` or nothing without
  reading. `openWorkspace` still opens such a workspace, and `manifest`,
  `status`, `listTasks`, `getTask`, `listApprovals` and `getApproval` work as
  before; `status` reports the entry as a missing directory. A failure to
  inspect the entry at all, such as a permission error, still propagates
  from `@basou/core` unchanged.

## 0.59.0 — 2026-10-01

### Fixed

- **A session whose directory is a symlink or a file is no longer read or
  written through it by a command handed its id from elsewhere.** 0.58.0
  stopped following such an entry in `basou verify`, the commands that list
  sessions and `--session`, but the others still did: `basou approval approve`
  and `reject` appended the resolution to the `events.jsonl` behind the
  symlink, and `basou approval show` and `basou view`'s session page read the
  log there. `approve` and `reject` now stop with the error `--session` gives,
  `Session <id> is not a directory; a symlink or a file there is not
  followed`, and the approval stays pending; `approval show` shows the
  approval without the session's events, with a warning naming the entry;
  the view's session page answers `404` with the error.

### Changed

- **A `.basou/sessions` that is a symlink stops every command that reads or
  writes the workspace's sessions**, with `.basou/sessions is a symlink;
  refusing to operate`, where they read and wrote through it. One that is a
  file, which already made most of them fail (`basou exec` with an error
  naming an absolute path), now stops them with `.basou/sessions exists but
  is not a directory`; `basou import --dry-run`, which succeeded with one,
  stops too. basou never creates either. `basou verify` stops with the error
  instead of printing rows, and `basou import` checks the store before it
  reads or writes any session, `--dry-run` included, though it may list and
  read the source logs first. A federated mirror registered in
  `~/.basou/hosts.yaml` is read as before, its `.basou/sessions` a symlink or
  not; an entry in it that is not a directory is still not followed.
- **`basou session rechain --all` gives a symlink or a file named as a session
  a row and exits `1` on it**, where it left the entry out and exited `0`. The
  row is `skipped` with the `reason` `symlink` or `not_a_directory`, matching
  `basou verify`, which reports such an entry `tampered`; nothing is followed
  or rewritten.
- **`basou import` warns when it cannot check such an entry for an earlier
  import.** The entry is not followed, so an earlier import of a source held
  there is not seen and the source is imported again as a new session. Before
  importing a session as new, `basou import` now says so once, naming every
  such entry by its full id.
- **`@basou/sdk`: with a `.basou/sessions` that is a symlink or a file,**
  `listSessions`, `getSession`, `readEvents`, `streamEvents`, `stats`,
  `renderHandoff`, `renderDecisions` and `renderReport` throw an `Error`
  carrying the message above, where they read through a symlink.
  `manifest`, `status`, `listTasks`, `getTask`, `listApprovals` and
  `getApproval` work as before.
- **`@basou/core`** exports `assertSessionStoreSafe`, `assertSessionDirSafe`,
  `inspectSessionEntry` and the type `SessionEntryKind`, the checks above. The
  functions that read or write a session by id — `readSessionYaml`,
  `classifySuspect` (for a running session), `inspectChainTail`,
  `appendChainedEvent` / `appendChainedEventLocked` and `finalizeSessionYaml`
  — throw `Session <id> is not a directory; a symlink or a file there is not
  followed` for such an entry, where they read or wrote through it, and so
  `appendEventToExistingSession` and a task attach refuse it too. Those
  functions, `verifyEventsChain`, `rechainSessionInPlace` and `acquireLock`
  for a `session` lock throw `Invalid session id` for a name that is not a
  session id, where they took the name as a path
  (`appendEventToExistingSession` and a task attach already rejected such a
  name with a schema error, and still do). `rechainSessionInPlace` returns
  `skipped` with the new reasons `symlink` and `not_a_directory`.
  `enumerateSessionEntries`, `enumerateSessionDirs`, `loadSessionEntries`,
  `verifyEventsChain`, `rechainSessionInPlace`, `createAdHocSessionWithEvent`
  and `importSessionFromJson` (except with `dryRun`, which writes nothing)
  throw the store errors above; `loadFederatedSessionEntries` checks the local
  store only.

## 0.58.0 — 2026-10-01

### Fixed

- **An entry under `.basou/sessions/` whose name is not a session id is no
  longer treated as a session.** Every command took every directory there as
  one, whatever its name, so a copy such as `ses_<id>.bak` shadowed the
  original: `--session` with the original's full id reported it ambiguous, so
  `basou verify`, `basou session show` and the other commands that take a
  session id could not reach it; `basou session list` listed the session twice;
  `basou report generate` listed it twice and counted the copy as tampered;
  `basou verify` failed on the copy; `basou view` served the copy by its name;
  and `basou import --force` deleted the copy along with the prior import it
  resembled. A directory such as `notes/` became a `basou verify` row reading
  `empty`. Only an entry named `ses_` followed by 26 uppercase Crockford base32
  characters, the first of them `0` to `7` — the form basou gives every
  session — is a session now, and no command lists, counts, verifies, resolves
  or serves anything else as one.
- **`basou task reconcile --write` no longer rewrites a task's reference to a
  session whose directory is a symlink.** Such a session counted as deleted, so
  `created_in_session` was replaced with a new session and the link was
  dropped, while the session's files were still behind the symlink. The
  reference is now left as it is, and `basou task refresh-linkage` keeps such a
  link too.

### Changed

- **A symlink or a file where a session's directory should be is reported
  instead of disappearing, and `basou verify` exits `1` on it where it exited
  `0`.** Such an entry is still not followed by `basou verify`, by the
  commands that list sessions, or by `--session`; a command handed its id from
  elsewhere, such as a recorded approval or `basou view`'s session page, still
  reads through it. `basou verify` used to leave it out; it now gives it a row,
  `tampered` with the new `reason` `symlink` or `not_a_directory` and
  `event_count` `0`. The row judges the store's layout, not the log: moving the
  session's directory back repairs it. `--session` naming such an entry gives
  that row in `basou verify`, and on the other commands stops with an error
  saying the entry is not a directory instead of "Session not found"; a prefix
  it shares with a session is now ambiguous rather than resolving to the
  session. `basou session list`, `basou orient`, `basou stats`, `basou handoff
  generate`, `basou decisions generate`, `basou report generate`, `basou
  review-gaps` and `basou decision gaps` skip it with a warning naming its full
  id, and `basou decision gaps` counts it among the sessions it could not read
  in full. `@basou/sdk`'s lookups still return `null` for it, and throw
  `AmbiguousIdError` for a prefix it shares with a session, where they returned
  the session.

## 0.57.1 — 2026-10-01

### Changed

- **`docs/spec/schemas.md` §7.5 documents the output of `basou verify
  --json`**, which `docs/spec/compatibility.md` guarantees only as far as it is
  documented. The top level is an array of rows, one per directory under
  `.basou/sessions/` sorted by name, and stays an array within `1.x`, so it has
  no place for anything about the run as a whole; an array that is printed is
  complete. Which directories get a row is left open: today any directory does,
  whatever its name, and a session directory that is a symlink gets none. A row always has `session_id`,
  `status` and `event_count`; `reason` is always on `tampered` and `incomplete`
  and today on no other status, `line` is there when one line of the log broke,
  and `session_yaml_invalid` only ever appears as `true`. The section lists the
  seven `status` values with their exit codes and the twelve `reason` values
  with the `status` each belongs to today, and says how to read the output:
  ignore a field you do not know (an added field never changes what the others
  mean or whether a row passes), read a `status` or `reason` you do not know as
  not verified (an unknown `status` fails; an unknown `reason` leaves its
  status passing or failing as it would), and take a pass from the exit code — which says no session
  failed, not that every session was `verified`. The shape itself is
  unchanged.
- **`basou verify` decides its exit code from the statuses that pass**, rather
  than from the ones that fail, so a status added later fails the command
  unless it is listed as passing — the rule `docs/spec/compatibility.md` sets.
  Every status exits as before. Typecheck now fails when a row field, `status`
  or `reason` value is added to or removed from the code without the test's
  lists, and a test fails when those lists, or the exit codes, differ from the
  ones §7.5 documents.

### Fixed

- **`basou verify` no longer crashes on a chained log with a line that is
  JSON `null`.** Verify read `prev_hash` from each line without checking that
  the line was a JSON object, so a line that parses to `null` — with or
  without whitespace around it, a trailing `\r` included — threw an error,
  which stopped the command: it printed no verdict for any session, with
  `--all` or `--json` included, and exited `1` as an operational error. Such a
  line is now `tampered` / `missing_prev_hash` at that line, like a line that
  is a number, a string or an array, and every other session is reported as
  usual. The exit code is unchanged: `1` before and after. Three other paths
  run the same check and change with it: `basou report generate` (and
  `@basou/sdk`'s report) counts such a session as tampered instead of skipping
  it as `events_jsonl_unreadable`; an in-place re-import (`basou import`,
  `basou refresh`) skips it as `prior_chain_broken` instead of stopping the
  import of every remaining source; and `basou session rechain` reports it
  skipped as tampered instead of as an error row.

## 0.57.0 — 2026-09-30

### Added

- **`basou verify` reports a session a newer basou wrote as `unsupported`,
  not as tampered.** A newer writer may have changed rules verify relies on,
  so a result that looks like tampering there may not be. When `session.yaml`'s
  format major is not 0, verify judges nothing, the log included. When its
  version is a `0.x.y` newer than the one this basou writes, verify judges the
  session as usual and reports `unsupported` wherever it would have reported
  `tampered` — an anchor or status it cannot read, an anchor that does not
  match, a chain it cannot follow; `verified`, `unchained`, `empty` and
  `in_progress` stand. The line reads `unsupported (session.yaml written by a
  newer basou; upgrade basou to verify it)`, the tally gains an `unsupported`
  count, and the command fails, because the session was not verified.
  `basou report generate` does not count it: the report only verifies sessions
  whose `session.yaml` loads, and skips one that stops loading as
  `session_yaml_invalid`.

### Changed

- **A change to what `basou verify` reads from `session.yaml` moves the
  session's `schema_version`** (`docs/spec/schemas.md` §7.3): the keys of
  `integrity`, the values of `status`, and what the anchor means — even a
  change the extension rules would otherwise allow without a version, such as
  an optional key added to `integrity`, which rejects keys it does not know.
  That is what lets verify tell a newer writer's document from a damaged one.
  A test now pins the version together with the status values, the anchor's
  keys and the chain's hashing, and fails when one changes alone.
- **`docs/spec/compatibility.md` lets `basou verify`'s `status` and `reason`
  gain values within `1.x`**, on the failing side only: a new `status` always
  exits non-zero, a new `reason` never changes whether its status fails, and a
  consumer reads a value it does not know as not verified.
- **Three cases that exited `0` now exit `1`.** In each, `0.56.0` and earlier
  reported `unchained` or `empty`:
    - a format major other than 0 over an unchained, empty or missing log,
      now `unsupported`;
    - an `integrity` key left under an unchained or empty log when the anchor,
      the status, the `session` mapping or the `schema_version` (including one
      that is not a version, or none) failed validation — `integrity: null`,
      for instance — now `tampered` / `anchor_without_chain`, or `unsupported`
      at a newer version. The key's presence decides it now, not whether its
      value validates;
    - an I/O failure reading `session.yaml` (a permission error, say) under an
      unchained or empty log, which now aborts the command.

  Over a chained log that I/O failure already failed the command, reported as
  `tampered` / `yaml_unreadable`; it now aborts too, with `Failed to read
  session.yaml of <session id>`, as a failure reading `events.jsonl` already
  did.
- **Over a chained log, a format major other than 0, or a newer `0.x.y`
  that verify would have reported `tampered`, is now `unsupported`.** Both
  exit `1`. A `schema_version` with a leading zero (`0.03.0`) is not read as a
  newer version, and a pre-release of a foreign major (`1.0.0-rc.1`) is read
  as that major.

## 0.56.0 — 2026-09-30

### Fixed

- **`basou verify` no longer reports tampering because a field it does not
  read fails validation.** From `session.yaml` the verifier needs three
  things: the `schema_version` format gate, the `integrity` anchor, and the
  `status` that decides whether the anchor is due yet. It parsed the whole
  document instead, and when anything in it failed validation it treated the
  anchor as unreadable, so a chained session whose log and anchor were intact
  was reported `TAMPERED (yaml_unreadable)` and the command exited `1`. That
  is what happened from `0.45.0` through `0.54.0` to sessions a producer had
  imported with seconds-less timestamps, and a later narrowing of any other
  field would have done it again. Reproduced with `0.55.0`: a finalized
  session whose events and anchor were untouched, with only
  `session.source.version` changed to `0.2.0`, was reported tampered. The
  verifier now reads those three fields against their own schemas and decides
  the verdict on them, and the same session verifies.

  On a chained log, `yaml_unreadable` now means that `session.yaml` cannot be
  read (an I/O failure other than a missing file, such as a permission error)
  or does not parse, that it has no `session` mapping, or that its format
  version, anchor or status fails validation. A format major this basou does
  not read is still reported that way, as before.

  Whether the whole `session.yaml` loads is now reported beside the verdict:
  `basou verify --json` adds `"session_yaml_invalid": true` to the row, the
  human-readable line ends with `session.yaml does not load as a whole
  document (session_yaml_invalid)`, and `verifyEventsChain` in `@basou/core`
  returns `sessionYamlInvalid: true`. It is set whenever the file exists but
  cannot be read, does not parse, or fails the full session schema, which is
  when `session list` and the other commands that read the whole document skip
  the session with the same code; it appears on `yaml_unreadable` rows too. The
  verdict, the tally and the exit code do not depend on it.

  One verdict moves the other way. An unchained log under a `session.yaml`
  that still carries an anchor means the chain was stripped
  (`anchor_without_chain`), but when another field of that `session.yaml`
  failed validation the anchor went unread and the log was reported
  `unchained`, exit `0`. It is now reported `tampered`.

  `reimportPreservingId` in `@basou/core` used to refuse such a prior session
  as `prior_chain_broken`, because its verdict was `tampered`. Its chain now
  verifies, so it returns the new skip `prior_yaml_invalid` instead of
  throwing when it reads the document; `basou import` reports it as `prior
  session.yaml does not load as a whole document`. `basou import` does not
  normally reach this, because it only re-imports sessions whose `session.yaml`
  loads.

## 0.55.0 — 2026-09-30

### Added

- **The read rule for a stored timestamp without seconds is exported.**
  `normalizeIsoTimestamp` reads `2026-09-16T01:23Z` as `2026-09-16T01:23:00Z`,
  keeping the offset, and returns every other string unchanged. `@basou/core`
  exports it together with `normalizeEventTimestamps`,
  `normalizeSessionTimestamps` and `normalizeApprovalTimestamps`, which apply
  it to the fields `docs/spec/schemas.md` §7.3 lists, and `@basou/sdk`
  re-exports `normalizeIsoTimestamp` (SDK API `0.5.0`). A consumer that reads a
  store's files itself needs the rule, on every document; the SDK's own
  readers already apply it.

### Changed

- **`docs/spec/compatibility.md` now states what `1.0` freezes in three places
  it left open, and corrects three passages that promised more than basou
  does.**
    - **Exit codes.** What is guaranteed is that `0` means success and anything
      else means failure, with two kinds of command following their own rule.
      `basou hook stop` and `basou hook session-start` exit `0` once their
      command line parses, because a hook that fails must not stop the agent.
      `basou exec` and `basou run` pass their child's exit code through, and
      that is now a promise: `128`
      plus a signal's number when a signal ends the child (the signal basou
      received, when one reached it, otherwise the child's; exact for five
      signals, some value above `128` for the rest), and `1` when basou itself
      fails, including after a child that exited `0`; only `basou exec` has
      `--timeout`. Every other command exits `1` on a failure it reports
      (`basou view` and `basou refresh --watch` exit `0` on the `SIGINT` or
      `SIGTERM` that stops them), and within `1.x` those values may be
      split so a failure can say more, bounded by four rules: a split never
      moves an invocation across zero; a new value only divides an existing
      failure and states whether anything had been written; values are
      allocated once for the whole CLI, between `2` and `125`; and flags and
      `--json` shapes stay additive. Only one thing about stdout is left open:
      a failed command is not promised to print nothing.
    - **The on-disk format's gated changes may be made within `1.x`.** Schemas
      §7.3 allows widening a required field's domain, and narrowing one to
      refuse an empty set, behind a `schema_version` bump and a read rule. The
      compatibility policy did not say whether a `1.x` line may use that gate.
      It may, bounded by five rules: the version and the `$id` move and the
      previous artifact is kept; a read rule that interprets a value has one
      implementation exported from `@basou/core` and `@basou/sdk`; no value on
      disk changes meaning; the changelog names the releases that cannot read
      what is newly written and what they do instead; and the carve-out
      reaches the format, the SDK types re-exported from it, and `--json`
      payloads that print stored values as they are stored. Forbidding the
      gate would not have protected an older reader: a new event type, or a new
      optional field on a strict event variant, is dropped by a basou that does
      not know it just as a widened value is. The accepted costs are that a
      type the SDK re-exports, such as `FileChangedEvent`'s `change_type`, can
      gain a member or become nullable at a minor, and that an SDK older than
      the CLI writing a store skips or fails on what it cannot read.
    - **Observed `related_files`: six properties are guaranteed, and how the
      session's own commits are told apart may improve within `1.x`.** Changes
      to that attribution are listed in the changelog, which is the only place
      that says so: the stored list does not record the release that derived
      it.
    - **The warning release before an input field becomes required is a
      chance to be told, not a guarantee of being told.** The policy said the
      warning release "lets the eventual error be introduced without
      discarding work"; a producer that upgrades straight past it, or never
      reads stderr, sees only the error. A producer should keep its input until
      the command exits `0`, and a non-zero exit does not by itself say that
      nothing was written. Within `1.x`, making an input field required waits
      for `2.0`. The `"kind"` example now names `0.48.0`, released the day
      after the warning release, as the one that began refusing.
    - **Unknown fields.** The policy said most durable records keep them, so a
      newer minor's fields survive a round-trip. That holds for the manifest,
      task and approval records, apart from `basou init --force`, which
      replaces the manifest. `session.yaml`'s `integrity` rejects a key it does
      not know, and an imported session's `session.yaml` is rebuilt on every
      re-import, keeping only `task_id` and `summary`. Events
      keep one only inside `approval_requested.action`; at the top level an
      event variant either rejects a key it does not know (the few strict ones)
      or drops it from what it reads, and a re-import writes back what it read.
    - The policy no longer says its sections list every exception to the
      additive rule; the extension rules of schemas §7.3 hold exceptions too.
- **`docs/spec/schemas.md` lists the six properties of the observed
  `related_files`, and says what each `file_changed.change_type` value means.**
    - §5.2 names five things the observed half never holds -- a name spelled
      other than git spells it with `-z`, a path whose first component is
      `.basou`, a path already dirty at the start, a path that is neither a
      tracked net change since the start's commit nor an untracked file git does
      not ignore, and an emptied or partly read list after a failed observation
      -- and the one thing it always holds: every net change git reports in the
      working tree, uncommitted or untracked. It also states what they do not
      cover: a change git is told to ignore (`assume-unchanged`,
      `skip-worktree`), an untracked nested repository, an observation file
      that is missing or unreadable (the next import then builds
      `related_files` without the observed half), and the paths the
      transcript's tool calls add to the same list. The claim above it said
      "every untracked file"; files already there at the start and the store
      are left out, and it now says so.
    - §7.2 states each value per writer. From git (`basou run`), the events are
      every path that differs between the run's first and last HEAD, including
      a checkout or a pull during the run; `modified` covers a typechange and
      `renamed` follows `diff.renames`; copies, unmerged and unknown entries are
      not recorded today. From a Claude Code transcript, `added` is a call that
      writes a whole file (today `Write`), which may have overwritten an
      existing one, and `modified` is a call that changes part of a file (today
      `Edit` and `NotebookEdit`). The event says that a call named the path, not
      that it succeeded; today a call that reported an error produces one too.
      §5.2 had described these events as witnessing an edit, and no longer
      does. A source comment claimed the transcript cannot tell an overwrite
      from a creation; it can (`toolUseResult.type`), and `added` keeps its
      meaning because a value may not change it.

### Tests

- The six properties of the observed `related_files` are each asserted in one
  session that exercises all of them: a pulled commit, the session's own
  commits (one undone by the next, one undone in the working tree), an
  uncommitted edit to a file the pull changed, an uncommitted deletion and
  rename, names git would quote or that start or end with a space, a file whose
  name starts like the store's, a store the workspace commits, files dirty at
  the start, an ignored file, and an untracked listing that fails once. They
  are checked against what git itself reports, except the store (against its
  name), the dirty paths (against what was recorded at the start) and the
  failure cases (against the previous list). They assert properties rather
  than an exact list, so a change to how commits are attributed is held to the
  contract and not to today's answer.

### Fixed

- **A session a producer imported before `0.45.0` with timestamps that omit
  seconds can be read again, and so can such an approval everywhere.** Until
  `0.45.0` the accepted shape let seconds be omitted, and `basou session
  import` stored a producer's values as given. `0.45.0` began requiring
  seconds, and from then on such a session was skipped by every listing
  (`session list` printed `Skipped ...: invalid session schema`), refused by
  `basou session show`, and reported by `basou verify` as tampered, because its
  `session.yaml` anchor could not be read; its seconds-less events were
  dropped. Reproduced with `0.44.0`: a payload whose `started_at`, `ended_at`
  and three of four `occurred_at` values omitted seconds lost the whole
  session, and with only the events affected three of the four lines were
  dropped. The readers of `session.yaml` and events now restore the `:00`
  before parsing, as `loadApproval` already did. So do `approval list`, which
  skipped such an approval, and `approval approve` / `reject`, which refused
  it, while `orient` reported it as pending. Reading changes nothing on disk,
  so the hash chain still verifies, and a value the normalizer does not
  recognize is still refused.

  What basou prints from such a document is now the restored value:
  `basou session show --json` prints `2026-09-16T01:23:00Z` for a stored
  `2026-09-16T01:23Z`. A record basou rewrites from what it read carries the
  restored seconds: a re-import writes its `session.yaml` and the events it
  keeps that way, and a rechain writes `session.yaml` that way while its event
  lines keep theirs. A basou from `0.45.0` through `0.54.0` reading such a
  rechained session lists and verifies it but still drops those event lines
  (measured with `0.54.0`: three of four); upgrade every host that shares the
  store.

  `docs/spec/schemas.md` §7.3 corrects the worked example that counted these
  values as ones basou writes. It now decides the writer per value, says that
  "empty by construction" covers every release whose documents may still be on
  disk, adds "by repair" — a normalizer that brings the whole refused set back
  — as a route a narrowing may qualify by, counts a false `tampered` verdict
  among the refusal paths a narrowing must account for, lists the fields the
  seconds rule covers, and allows a read rule to be revised at a minor when it
  only turns a refusal into a read.
- **A path that changed its object type -- a tracked file replaced by a
  symlink, a symlink replaced by a file, or either swapped with a submodule --
  is no longer left out of the files a session changed.** git reports such a
  change as a typechange (`T`), and the parser shared by the two git readers
  skipped it, because the `file_changed` event has no value for it. The path was
  therefore missing from an imported session's observed `related_files`,
  whether or not the change was committed; from `basou run`'s `file_changed`
  events when it was committed during the run; and from that run's
  `related_files` too, unless it was dirty when the run started or ended. A
  typechange is now reported as `modified`: the path exists on both sides and
  what it holds changed. The event schema is unchanged. Copy and unmerged
  entries are still skipped. `getWorkingTreeChanges` in `@basou/core` also
  dropped a typechange, staged or not; it now reports one as `modified`, or as
  `added`, `renamed` or `deleted` when the path was also added to the index,
  renamed in it, or deleted from the working tree.

## 0.54.0 — 2026-09-25

### Added

- **`basou note` reads the note text from stdin or `--file`.** The text could
  only be passed as an argument, and the Stop hook told agents to write
  `basou note "<what you would do next>"`. Agents write in Markdown, so the text
  often held backticks -- and inside double quotes the shell runs backticks and
  `$(...)` as commands and puts their output in place of the text, with no
  error. Notes lost those words, and whatever they named ran in the agent's
  working directory. When the argument is omitted, the text is now read from
  stdin, or from the file `--file <path>` names, the way `basou decision
  capture` and `basou review record` already read their input. Through a
  heredoc whose delimiter is quoted, with the text on its own lines, the shell
  passes the text through untouched:

  ```sh
  basou note <<'EOF'
  <your note>
  EOF
  ```

  Trailing newlines are dropped from text read this way, since a heredoc always
  ends with one; everything else is recorded as read. An argument is recorded
  exactly as before, and passing one together with `--file` is refused. A
  `--file` that cannot be read is reported with a fixed message that names no
  path.

### Changed

- **The Stop hook recommends the quoted heredoc for the next step.** Its nudge
  now shows the heredoc above on three lines and says why the delimiter must be
  quoted and the text kept off the `<<'EOF'` line, instead of showing the
  double-quoted argument form. Typed on one line, the words after `<<'EOF'` are
  ordinary shell words again, so the one-line form would repeat the failure.
  `basou note`'s own hints point at the same three-line form.
- **`basou note -` is refused.** It looks like "read stdin", but recorded `-`
  as the note, which then surfaced as the next step. It now fails and shows the
  heredoc form; to read stdin, omit the argument.

## 0.53.0 — 2026-09-25

### Changed

- **A session's observed file changes no longer include commits it only
  pulled.** Since 0.49.0 an imported Claude Code session's `related_files`
  includes the files git shows changed since the session started, so that
  edits made through the shell are not invisible. That counted every commit
  HEAD moved over, including ones that only arrived by a pull or a
  fast-forward merge: a session that merged and pulled a bot's documentation
  pull request was recorded as having changed that documentation, and the
  orientation listed those files first as its most recent work. The observed
  files are now limited to paths the repository's own activity touched since
  the start -- commits created there, including on a branch in another of its
  worktrees until that branch is deleted; a merge commit only for the paths
  where it differs from all of its parents; and uncommitted changes. Which
  reflog entries count as creating a commit follows what git writes, as
  checked with git 2.53. The session's own work still counts after it comes
  back through a squash merge, since its commits were created there first.
  Renames are no longer paired in the observed files, so a file the session
  deleted cannot bring in a similar one that arrived by a pull: a renamed file
  appears under both of its names, whatever `diff.renames` says. Files dirty
  at the start are now every path `git status` names together with every path
  the session's own reading of changes would name, so a file with a conflict
  at the start, both names of a staged rename, a type change, an untracked
  nested repository, and a name with leading or trailing spaces stay out of
  the session's files. When HEAD does not resolve, or moved while no reflog
  recorded anything, the own-activity limit is not applied; when git fails
  while working out the limit, the files observed last are kept.
  `observeSessionChanges` and `recordSessionBaseline` in `@basou/core` behave
  the same way, and `getChangesSince` takes a `detectRenames` option.
  `docs/spec/schemas.md` now states what the observed half claims and its
  limits: it observes a repository rather than an actor, counts only what is
  still in the net change, sees a commit only through a reflog entry it reads,
  measures a resumed session from its first start, leaves out files already
  dirty at the start, and keys observations by the vendor's session id without
  a namespace. A session observed before the upgrade keeps the files its last
  observation recorded, re-imported or not: the list is recomputed only when
  that session's Stop hook runs again. A session whose start was recorded
  before the upgrade also keeps the dirty files read then, so a conflict, a
  type change, an untracked nested repository, or a name with leading or
  trailing spaces can still count for it, and the old name of a rename staged
  before it started now can.

### Fixed

- **A path whose first part below its base begins with two dots is no longer
  read as a step out of it in three more places.** 0.52.0 fixed this in the
  path sanitizer; the same test (a `relative` result starting with `..`) was
  also used elsewhere. As in the sanitizer, only `..` itself and a `../`
  prefix count as outside now:
  - The cross-project warning of `basou import`, `basou decision capture`,
    `basou decision record` and the orientation flagged a file inside the
    project, such as `..notes` or `..cache/x.ts`, as resolving outside its
    `source_roots`. The same change applies to `classifyFilesBySourceRoot` in
    `@basou/core`, whose `outOfRoot` no longer lists such a file.
  - `basou view --check` missed an overlap when the workspace sat inside a
    monitored repo under a first-level directory whose name begins with two
    dots (`<repo>/..ws`, `<repo>/..a/ws`). It is found now and `--check`
    exits 1 for that layout, so a `basou view --portfolio` or
    `basou view --workspace` start that passed before now stops on the
    overlap, which is what the check is for. `--skip-safety-check` still
    overrides it.
  - `basou session show` printed a working directory recorded as an absolute
    path, such as `<repo>/..notes`, as `..notes`, which reads as outside the
    repository; it prints `./..notes` now. A working directory under the home
    directory is recorded as `~/...` and is printed as recorded, as before.
    Only this Working dir line changed: the Related files line and the
    orientation still print such names as recorded.

- **A working directory or home directory written with a trailing slash is
  still recognised as itself.** The path sanitizer compared a recorded path
  with the working directory and the home directory as strings, after a
  normalisation that keeps a trailing slash. So `/Users/<user>/`, as a
  related file or as a session's `working_directory`, was stored as given --
  the absolute home path -- instead of `~`, and a related file `<wd>/` was
  stored as the working directory's `~/...` form instead of `.`. The same
  happened when the trailing slash was on the directory the sanitizer was
  given, such as a `$HOME` that ends in `/`. Both sides are now compared
  through `relative`, which reads the two spellings as one directory. With an
  absolute working directory and home directory, a path that is not one of
  the two keeps the output it had (`/etc/foo/` stays `/etc/foo/`, `src/`
  stays `src/`). `classifyFilesBySourceRoot` in `@basou/core` likewise reads a
  root spelled with a trailing slash as the root itself; that could differ
  only when realpath failed for a reason other than a missing path, such as a
  permission error.

- **A working directory or home directory that is not an absolute path is no
  longer resolved against the directory basou runs in.** With an empty
  `$HOME` the sanitizer's home directory was `""`, which `relative` read as
  the current directory, so a file below it, `<cwd>/f.ts`, was stored as
  `~/f.ts`. A hand-written `basou session import` payload with a relative
  `working_directory`, such as `rel`, had its absolute related files below
  `<cwd>/rel` made relative to that directory. A base that is not absolute now
  matches nothing: such a path is matched against the other base only, and
  stored as given when that does not match either.

## 0.52.0 — 2026-09-24

### Fixed

- **A recorded file name that contains a backslash keeps it.** On macOS and
  Linux a backslash is an ordinary character in a file name, but the path
  sanitizer that every `related_files` entry and `working_directory` passes
  through turned each one into a `/`, as if it were a Windows separator. So
  `back\slash.txt` was recorded in `session.yaml` as `back/slash.txt` -- a
  different file in another directory -- while its `file_changed` event kept
  the real name, and a file named `a\..\..\b` was resolved as two parent steps
  and recorded as a file outside the repository. A backslash is now kept as
  part of the name. The same applies to the `--file` path that
  `basou review record` and `basou decision capture` record with the session,
  and to `sanitizePath`, `sanitizeRelatedFiles` and `sanitizeWorkingDirectory`
  in `@basou/core`; `basou session import` no longer reports such a name as
  sanitized.

  What else changes. A backslash in a Windows-style path is no longer read as
  a separator either; `/`-separated segments are still normalised, so
  `C:\x/../y` becomes `y`. A path with a drive letter (`C:\Users\...`) was
  never made relative or shortened to `~/` before either -- Windows is not
  supported -- but one that starts with a backslash and has no drive letter
  was: `\Users\<user>\x.ts` became `~/x.ts`, and is now stored as given,
  user name included. And a session already recorded keeps the folded
  spelling until it is rebuilt: a `basou run` session never is, and an
  imported one is rebuilt only when it is re-imported -- because its
  transcript grew, or by a forced import or refresh
  (`basou import claude-code --force`, `basou import codex --force`,
  `basou refresh --force`, or the same actions in `basou view`). So one file
  can appear under both spellings across the upgrade, and `basou report`,
  which unions `related_files` across sessions by exact string, counts it
  twice.

- **A path whose first part below the working directory or the home
  directory begins with two dots is recognised as inside it.** The sanitizer
  read any relative result starting with `..` as a step out of the
  directory, so `<wd>/..notes` or `<wd>/..cache/x.ts` was not made relative,
  and `/Users/<user>/..notes` was stored with the absolute home path instead
  of `~/..notes`. Only `..` itself and a `../` prefix count as outside now.

## 0.51.0 — 2026-09-23

### Fixed

- **A changed file whose name git would quote is recorded under its real
  name.** `git diff --name-status` renders such a path as a double-quoted,
  backslash-escaped string -- every non-ASCII byte as an octal escape
  (`"\346\227\245.md"`), and a `"`, `\`, tab or newline always -- and
  `getDiff` returned that string as the path. So `basou run` wrote
  `file_changed` events naming files that do not exist. Both diff readers now
  ask git with `-z`, which quotes nothing and keeps a path containing a tab or a
  newline in one piece. `getChangesSince`, which 0.49.0's git observation of
  shell edits uses, had set `core.quotePath=false`; that fixes non-ASCII only,
  so a `"`, `\`, tab or newline in a name still came back quoted there.

  Three limits remain. Events already written with a quoted path are left as
  they are -- rewriting them would break their hash chain, and guessing which
  strings are quoted would corrupt names that really contain a quote or a
  backslash -- so one file can appear under both spellings across the upgrade,
  and `basou report`, which unions `related_files` across sessions by exact
  string, counts it twice. A name that is not valid UTF-8 (which a macOS disk
  cannot hold, but a commit made on Linux can) now reads with replacement
  characters, so two such names can collapse into one path where the quoted
  form kept them apart. And a name with a leading or trailing space is still not
  subtracted when it was already dirty at session start: the working-tree side
  of that comparison goes through a status parser that trims each record.

- **A recorded file name can no longer break out of its line.** Paths are
  stored exactly as the filesystem names them, and a name may contain a newline
  -- so `new\n\n## Forged section\n...` became a heading of `handoff.md`,
  `decisions.md`, `basou report` and the position a session reads at start, and
  an ESC byte in a name reached the terminal through `basou session show`,
  `basou import` or `basou decision capture` as an instruction rather than a
  character. Wherever a recorded FILE path is shown -- orientation, handoff,
  report, decisions.md, `session show`, the `basou view` timeline, and the
  out-of-root warnings of `import` and `decision` -- its control characters (C0,
  DEL, C1, U+2028 / U+2029) and bidirectional controls (U+202A-U+202E,
  U+2066-U+2069) are now shown as visible escapes (`\n`, `\x1b`, `\u202e`, ...).
  The stored value and every `--json` output keep the real name.

  The display is not reversible: a backslash is not escaped, so a name with a
  real newline and a name with the two characters `\` and `n` look the same;
  the stored value is what identifies the file. Not covered yet: recorded
  command lines and session labels in `session show` (a heredoc's newlines are
  meant to be shown), recorded working directories, zero-width characters, and
  Markdown syntax that stays on the one line (`# `, `[..](..)`).

## 0.50.0 — 2026-09-23

### Changed

- **`basou hook install` (target `claude`) now registers the SessionStart hook
  as well as the Stop hook.** In 0.49.0 the SessionStart registration had to be
  added by hand, and without it the Stop hook had no baseline to measure a
  session's file changes against, so the git observation 0.49.0 shipped did
  nothing anywhere it was not hand-configured. The hook is `basou hook
  session-start` -- the same command, matcher (`startup|resume|clear`) and
  timeout as the Codex registration. `--no-session-start` registers the Stop
  hook alone and leaves any SessionStart hook as it is; `uninstall` removes both
  and `status` reports both.

  **A hand-registered `basou orient` SessionStart hook is replaced.** Until now
  the command reference told Claude Code users to add exactly that, so leaving
  it would put the position into every session twice. Install recognizes the
  documented shape only -- `basou orient`, or `node <entry> orient` whose entry
  path ends in `@basou/cli/dist/index.js` or `packages/cli/dist/index.js`, with
  no flags and the optional `2>/dev/null || true` wrapper -- and rewrites it in
  place, keeping its group's matcher. It says how the replacement differs: it
  speaks only for a workspace registered in `~/.basou/portfolio.yaml`, it does
  not rewrite `.basou/orientation.md` at session start, and it stays silent when
  the position names another registered workspace.

  **Anything else is left as written.** A recognized entry is rewritten
  wholesale, so `basou orient` or `basou hook session-start` inside a longer
  command, and `basou orient` with a flag (`--quiet` never delivered a position
  at all), are not touched; when one sits beside basou's own hook, install and
  status say the position may arrive twice. Several basou entries are collapsed
  only when they fire under the same matcher -- entries under different matchers
  are kept so that no session source stops firing, and are named.

  Install writes `settings.json` only when a hook actually changed, as the Codex
  install does, so a file whose hooks are already right is never rewritten for
  its formatting. A `hooks.SessionStart` that is not a list no longer costs the
  Stop hook: the Stop hook is installed and the SessionStart half is skipped
  with the reason. `basou hook install codex --no-session-start` is refused
  rather than installing the one hook the flag names.

## 0.49.0 — 2026-09-23

### Added

- **basou now sees the files a session changes through the shell.** A transcript
  names a file only when the agent edited it with an editing tool, so a session
  that works through a heredoc, a `sed -i` or a script reads as having touched
  nothing -- and the orientation's changed-files line, which is built from those
  names, says `(none recorded)` about real work. The two hooks now observe the
  work through git instead: `basou hook session-start` records where each
  declared repository stood, and `basou hook stop` recomputes, every turn, what
  differs from that base -- committed and uncommitted alike, in one question to
  git, so a file changed and then committed is one entry and not two. The import
  merges the result into the session's `related_files`.

  **Registering the SessionStart hook is still manual.** `basou hook install
  claude` writes the Stop hook only, so until that line is added by hand no
  baseline is recorded and every import behaves exactly as it did before.

  Merged into `related_files` and into nothing else: an observation is a
  SNAPSHOT that each pass recomputes, while the event stream is append-only and
  a re-import preserves every event it did not derive itself. Writing snapshots
  there would duplicate them on every re-import of a growing transcript, and
  leave events contradicting the session record rebuilt beside them.

  Bounded on purpose. The base is a COMMIT recorded at session start, never a
  time window over commits -- attributing by proximity is a design this project
  has already rejected once. A repository with no commits yet is measured
  against the empty tree, so work committed there is still seen. Files already
  dirty when the session opened are subtracted, because they are not its work.
  Nothing inside `.basou/` is ever reported, including the observation file
  itself. An observation enriches a session the transcript already established;
  it never conjures one. What it cannot separate: two sessions editing the same
  repository in the same window both claim the change, which is the same
  imprecision `basou run` has always had; and a file the session KEEPS working
  on after finding it dirty stays subtracted.

  The observation lives in `.basou/tmp/observations/<external_id>.json` --
  under `tmp/` because `basou init` only appends its ignore block to a file that
  carries none, so a store initialized earlier never learns to ignore a new
  top-level entry, and these files hold absolute machine paths. Unreadable, or
  written by a version it does not know, it is dropped and the import falls back
  to the transcript alone. Nothing deletes these files: an observation not yet
  imported is the only record of what its session changed.

### Changed

- **The session `handoff.md` and orientation name as the latest is now the
  latest session that did WORK, measured by commands as well as files.** It was
  measured by `related_files` alone, and the importer fills that field from
  `Edit` / `Write` / `NotebookEdit` tool calls only -- so a session whose agent
  edits through the shell (a heredoc, `sed -i`, a script) recorded commands and
  no files, counted as empty, and lost to any older session that happened to
  touch one. On a 1205-session store, 307 sessions ran commands with zero
  `related_files` while zero sessions touched files without running commands, so
  the command count strictly contains the old signal. A session counts as work
  when it touched files or ran more than one command; exactly one command and no
  files is a `basou exec` / `run` wrapper, which is the case this ranking has
  always existed to skip.

- **A session that ran entirely inside another working session's window is no
  longer a candidate.** A `codex exec` review launched from inside a session is
  imported as its own session and starts later, so recency alone handed the
  answer to the subagent rather than to the work it was part of. Containment
  must be proper -- strictly wider on at least one side -- or two sessions
  sharing a window would exclude each other. A session with no known end is
  neither container nor contained.

- **A session whose `events.jsonl` cannot be replayed keeps its candidacy.** Its
  command count is unknown, not zero, and reading that absence as proof the
  session did nothing would state a fact the capture never established.

## 0.48.1 — 2026-09-21

### Changed

- **`zod` moves to 4.6.5 and `yaml` to 2.9.1.** Both are patch releases, and
  neither moves anything this package publishes: no source changed, and the
  committed JSON Schema artifacts are byte-identical under the drift guard that
  compares them against what the installed `zod` emits. The declared ranges
  already admitted these versions, so an install of `0.48.0` resolved to them
  too; this release only makes the declared floors say so.

## 0.48.0 — 2026-09-21

### Changed

- **`"kind"` is now REQUIRED on `basou decision capture`, and omitting it on any
  item refuses the whole batch.** `0.47.0` shipped the warning release the
  deprecation policy asks for; this closes it. The field selects the vessel, and
  getting it wrong fails with no symptom — a track filed as a point-in-time
  decision is written, reported as a success, and never enters the open-track
  list, so the next decision simply takes its place.

  The batch is refused **atomically**, which is the same thing every other
  validation in this command has always done — a malformed field has never
  written a partial batch. Writing the valid items and reporting the rejected
  indices was considered and rejected: it reports success while holding fewer
  items than the caller handed over, which is the same shape of silent miscount
  the requirement exists to remove, and it would give the exit code a new
  The error names the offending indices (an agent that forgot the field forgot
  it on every item, and failing on the first would make it re-pipe the batch
  once per item to learn that), up to ten with the rest collapsed into a stated
  count, and it ends with the number of items NOT written. **Every** capture
  refusal now ends with that disposition, not just this one: a malformed title
  has always refused the whole batch too, and naming the bad item without saying
  what became of the others is what let "decision[1] is bad" be read as "the
  rest landed".

  `--dry-run` refuses too and prints no preview: a dry run that listed the items
  would read as "this is what will be written".

  The `[NO KIND]` marker is gone from both the preview and the written receipt,
  leaving the two-state line it was always meant to be, and the parsed item type
  now carries `kind` as a required field so the undeclared arm cannot creep back
  as an unreachable `undefined` branch.

  **`basou decision record` is unchanged**, and is still not held to a declared
  vessel. Its vessel is the `--track` flag, which cannot be omitted in the same
  sense; `decision_recorded` has three writers and the largest of them — the
  transcript importer, 1157 of 1684 events measured on a real store — cannot
  declare one at all.

- **`basou decision record` now names the vessel on its non-track receipt.**
  `--track` already named its own (`Recorded track decision_...`); the other arm
  named nothing, so the one command that cannot state "explicitly not a track"
  was also the one that never reported which vessel it had used. That arm is
  what an agent reaches for after `decision capture` refuses an undeclared
  `"kind"`, and a silent re-filing there would be the same failure the
  deprecation exists to remove. The line is appended to, so everything up to the
  rationale is unchanged, and `--json` output is untouched: an absent `kind`
  must keep meaning "nobody said", in the summary as on the event.

  `record` is deliberately NOT held to a declared vessel. `decision_recorded`
  has three writers and the largest of them cannot declare one at all — measured
  over a real store of 1684 such events, the transcript importer wrote 1157
  (69%), always without a `kind` and always meaning a decision; `capture` wrote
  513 (30%); `record` wrote 14 (0.8%). "Every writer declares its vessel" was
  therefore never on the table, and requiring it of `record` alone would mean a
  new flag on a CLI surface the `0.x` line treats as frozen, to guard the
  thinnest of the three writers while leaving the widest one untouched.
  `docs/spec/compatibility.md` now states this next to the deprecation path it
  governs.

### Fixed

- **Three places said a point-in-time decision does not come back in `orient`.
  It does.** The `decision capture` warning on an omitted `"kind"` said it
  "will NOT resurface in orient", the command's own help said such an item
  "simply never comes back", and `docs/spec/compatibility.md` said it "never
  resurfaced". `orient` selects the latest non-voided decision **whatever its
  kind** and prints it on every run, and the recent-session digest lists a
  session's decisions the same way; `handoff` behaves likewise. What is actually
  true is narrower: a decision never enters the open-track list, so the next
  decision takes its place instead of it being held until closed. Note the
  subject: it is a newer DECISION that displaces it, not activity in general.
  Work that records no decision leaves it sitting in the latest slot, gaining
  only a staleness note. All three texts now say that, and nothing more.

  The wording mattered because it is what the deprecation is FOR. An agent told
  that a mis-filed track "never comes back" is being told the record is lost,
  when it is really only unheld — a different thing to act on, and the one the
  `"kind"` field exists to let it choose. The five tests that pinned the warning
  by a fragment of its prose now pin it by its signature, so a later rewording
  cannot quietly unpin them.

  The `0.47.0` notes below carry the same overstatement and are deliberately
  left as they were: they record what that release shipped, and rewriting a
  released section is what the CHANGELOG history guard exists to prevent.

## 0.47.0 — 2026-09-20

### Deprecated

- **Omitting `"kind"` on `basou decision capture` now warns, and becomes an
  error in a later release.** The field selects the vessel, and getting it
  wrong fails with no symptom: a track filed as a point-in-time decision is
  written, reported as a success, and then never resurfaces in `orient`. An
  omitted optional field cannot be caught the way a misspelled one is, so
  nothing stood between the miss and that outcome.

  0.42.1 covered it with a heuristic on the title — warn when a bracketed
  `TRACK` marker (ASCII, full-width, lenticular or round, or a leading `TRACK:`)
  appeared while `kind` was absent. That heuristic is now retired, and the
  reason is not that it misfired: once the omission itself is what warns, the
  heuristic is unreachable — every title it could have matched is already
  covered, and so is every title it could not. Measuring it happens to show it
  was doing nothing here (it reads `TRACK` in Latin letters only, and this
  workspace writes its titles in Japanese), but the removal does not rest on
  that.

  The warning names the offending index and both vessels, fires under
  `--dry-run` too, and **the item is still written**. Refusing the batch would
  trade a silent mis-filing for a silent total loss: capture is what an agent
  runs at the end of a session, often from a hook that fires once, and a batch
  that errors is a batch that may simply never be retried.

  `basou decision record` is unchanged. Its vessel is the `--track` flag, which
  cannot be omitted in the same sense — there is no way to state "explicitly not
  a track" — so the same warning could never be silenced there.

### Changed

- **An explicit `"kind": "decision"` is now carried onto the event instead of
  being normalized away.** Dropping it is what made the two cases
  indistinguishable on disk: nothing could tell a decision someone MEANT from
  one whose `kind` was forgotten — not a reader, not a later audit, not the
  command's own `--json` output. Absence now means "nobody said", which is what
  makes the deprecated form findable while the warning release is in effect
  rather than merely tolerated. Every reader branches on `kind === "track"`
  only, so nothing else changes; events written before this release keep their
  old meaning, where an absent `kind` says only that none was recorded.

- **`decision capture` output names the undeclared case.** `--dry-run` marks all
  three states (`[TRACK]`, `[DECISION]`, `[NO KIND]`); after the write a track
  and an undeclared item are marked and a declared decision is left bare, the
  convention `decisions.md` uses. Marking the undeclared item after the write is
  what the `[DECISION]` marker added in 0.42.1 was reaching for and could not
  do: the default flow pipes JSON with no dry run, so the written line is the
  only receipt the operator ever sees. The `[NO KIND]` arm goes away with the
  deprecation.

- **`docs/spec/compatibility.md` now names JSON *input* shapes as a guaranteed
  surface**, and states the deprecation path for a field that becomes required
  on one. The list covered flags, exit codes and `--json` output shapes, so the
  shape `decision capture` reads on stdin was governed by nothing — which left
  "can this be tightened, and on what notice" unanswerable from the document.

### Added

- **CI refuses a change that edits CHANGELOG notes for a version that already
  shipped.** Two pull requests each appended to `## Unreleased` at the same
  position; GitHub did not call it a conflict, both stayed mergeable, and after
  the second squash one entry had landed inside the shipped `## 0.43.0` section
  — a published version whose notes would then have described a change it did
  not contain. It was caught only because someone counted the Unreleased
  entries before the bump, and counting is a step a person can skip.

  The guard reads the boundary from the pull request's BASE revision, so the
  release commit — which renames `## Unreleased` to `## <version> — <date>`, a
  line above the first released heading — passes, as does any append to the
  Unreleased section. There is deliberately no opt-out: one that an automated
  squash could set would reopen the hole.

### Fixed

- **A `basou view` portfolio card no longer collapses three different task
  states into `in-flight 0`.** A workspace that has never recorded a task, one
  whose tasks are all finished, and one whose task files cannot be READ all
  rendered identically — the third being the worst, since a loader blind spot
  was reported as an empty record. The card now carries `anyTaskEverRecorded`
  and `unreadableTaskCount` and renders `no tasks recorded` /
  `in-flight <n>` / `in-flight unknown (<n> unreadable)`, matching the three-way
  branch `orient` already makes.

## 0.46.0 — 2026-09-19

### Added

- **A protocol updated mid-session now reaches the session it was meant to
  correct.** `basou protocol sync` renders the operator's standing protocols
  into a file the tool auto-loads at SESSION START, so an update made while a
  session is running never arrived: the agent went on following the text it
  read at the start. That is not disobedience — the new text simply never
  reached it — and no SessionStart hook can fix it, because it fires at the one
  moment the copy is already fresh. The Stop hook is the one channel basou owns
  that reaches a session still running, so the delivery rides it.

  What is delivered is the protocol TEXT, not a pointer to it. basou is a
  read-only reader and cannot observe whether an agent re-read a file, so a "go
  re-read this" notice would put the step that decides the outcome outside
  anything basou can see; carrying the text makes the delivery and the reading
  one act. It does not make the ADOPTION observable — nothing would — but it
  removes the step that was avoidably invisible.

  It sends the COMPLETE current set, not a diff. That is what lets the message
  say truthfully that it supersedes the copy read at session start, and it is
  the only shape under which a WITHDRAWN protocol can be announced at all — the
  case that matters most, because a rule is usually deleted while it is doing
  harm in the session running right now. A diff of source files could not say
  it, and neither could anything that names only what moved.

  `protocol sync` records inside the block when the rendered protocol text last
  changed — a timestamp and a digest, with nothing the operator wrote on that
  line, so a source path or a body containing a space or a `-->` cannot break
  it. The digest covers the RENDERED text rather than the source bytes, so an
  editor adding a trailing newline moves nothing, and upgrading from a basou
  that wrote no stamp announces nothing to the sessions running at that moment.
  The timestamp is carried forward whenever the text is unchanged, so a sync
  that changes nothing writes the same bytes and still reports "already up to
  date", and it is forced strictly forward when it does change, so a clock
  corrected backwards cannot silently drop a delivery.

  The hook reads the rendered block and nothing else — not the protocols
  config, not the source files, which could move and take the feature quietly
  dead with them. One consequence is worth stating plainly: an edit the
  operator has NOT synced cannot reach a session, because unpublished text is
  simply not in the block.

  Delivery happens once per block STATE, not once per session. The token
  carries the content digest, so a second update inside one session — usually
  the correction of the first, written after watching an agent misapply it —
  still lands, while the same text is never sent twice. The transcript is what
  remembers, since the tool records a hook's output there, so nothing new is
  written to disk and nothing is left for a teardown to miss.

  The scope is the protocol block alone. The other instruction text basou
  generates changes when basou itself is upgraded, and the session doing that
  upgrade already knows; the blind spot being closed here is the operator
  changing the rules underneath a session that cannot see it happen.

### Fixed

- **A corrupt task file is reported until someone acts on it, not just once.**
  `tasks/index.json` is a cache of what the tasks directory holds, and it was
  returned unchecked. Rebuilding it dropped any file it could not parse, so the
  FIRST render after a task file was corrupted said "tasks on record, some
  unreadable -- in flight unknown" and every render after that said nothing.
  The file stayed on disk and its status stayed `in_progress`; in a workspace
  with no other task, `orient` fell all the way to "no tasks recorded" —
  basou stating the absence of a fact it had merely stopped enumerating, which
  is the claim 0.42.1 shipped to stop making.

  The index is now reconciled against the directory before it is trusted, by
  comparing id sets rather than counts so a file swapped for another id is
  caught too. Listing the directory also stopped requiring each entry to report
  itself as a regular file: `readTaskFile` follows symlinks, so that bit was
  narrower than the predicate deciding whether a task can be read, and it is
  false for every entry on a filesystem that does not report dirent types.
  Under the old behaviour the index covered for that; under reconciliation it
  would have refuted a task that reads perfectly well. That costs one `readdir`; what the index exists to save is
  READING N task files, and it still saves that whenever it agrees with disk.
  While a file is unreadable the index is deliberately left alone: rewriting it
  without that file is what made the condition vanish, and it would also put a
  write on every read path. Two consequences worth naming: an index entry with
  no file behind it is no longer returned (it would have been reported as an
  unreadable task that does not exist), and the warning clears by itself as
  soon as the file is repaired or removed.

  `orient` also names an unreadable file when it DID find tasks to list. A
  non-empty list can be incomplete and the heading count cannot say so — it
  counts what was readable — so without this line "unreadable" was something
  basou mentioned only when it had nothing else to show.

## 0.45.0

### Added

- **`basou decision gaps` lists the decisions no task is carrying** — the plans
  that were agreed and then never became work. A ratified plan lands in
  `decisions.md` and is never surfaced again, so the next session starts from
  whatever is nearest to hand and recommends something else; one workspace
  watched a milestone sit still while each session proposed a different next
  thing. Nothing was lost, and nothing pointed at it either.

  The rule is the reported one: a decision that changes what gets built should
  have a task carrying it, and the ones without are listed. The question is a
  RELATION — "is any task carrying this" — and a decision id appearing in a task
  file is today's way of answering it; a `task_created` field naming the
  decision would answer it better later without redefining the question. Nothing
  reads what a decision MEANS, so the answer does not depend on a model. An
  abbreviated id matches nothing, and that is correct rather than merely safe:
  a batch written by one `decision capture` shares a millisecond, so its ids
  differ only at the end and an abbreviation genuinely names no one of them —
  measured, one abbreviation in a real task file prefix-matches seven distinct
  decisions. An id no decision has does not count as carrying anything either,
  so a plausible string typed into a markdown file cannot take an entry off the
  list with no event recording that it happened.

  Fail-closed only pays for itself if the list is drainable, so the population
  is cut on four structural grounds, each reported as a count so the cut is
  never silent. Decisions recorded before a fixed instant this
  release carries are out of scope — applying the rule to a whole history
  measured ~1450 entries, which buries the signal on day one — and `--since`
  moves that boundary, so a store that had been running before the release can
  still look back. Decisions an importer derived from a
  transcript's in-conversation questions are out (what stays is what basou
  itself recorded, from `decision capture` or `decision record`): they were 70% of that store's
  decisions and 0 of the ones any task carried. Tracks are out, because a track
  is already resurfaced by `basou orient` every session until it is closed, so
  the premise "recorded, then never surfaced again" is false for exactly them.
  And a decision closed with `basou decision void` is out, because `void` is the
  closing verb this product tells the operator to use and a direction no longer
  in force is not waiting for anyone — without that, the list would be drainable
  only by writing a sham task.

  It says what it could not read. A session whose log or `session.yaml` is
  unreadable is counted and named, rather than leaving a store that could only
  be partly read indistinguishable from one that holds nothing; one corrupt log
  no longer takes the whole command down. The zero case reports what was checked
  instead of declaring a clear, because the answer rests on task files that are
  hand-editable and carry no events.

  `basou orient` gains one line — a count and the command that expands it — so
  the list reaches the next session instead of waiting to be remembered. The
  list itself is capped by default, with the remainder as a count and
  `--limit 0` to see everything. Read-only: it writes nothing and enforces
  nothing.

- **`handoff.md` now has a route to it, and `basou handoff generate` works from
  a workspace view.** The file is generated on every `refresh` and pointed at by
  nothing: `orient` names `decisions.md` in its own output and a SessionStart
  hook delivers orientation, but nothing named `handoff.md`. A workspace read
  its first screen, took it for a restatement of `orient`, and proposed that
  basou stop generating it — withdrawing that once they read further down.

  What makes it worth opening is the **complete session roster**: which session
  did what, and when. Other artifacts carry a slice — `orient` shows the newest
  few, the report's markdown the newest 30, `basou session list` the same table,
  and `report generate --json` every session structured, which is the better
  source for a machine. `handoff.md` is the one that renders them all as a
  document. Measured in bytes on a workspace with 1,057 sessions: 299,489 B
  total, the roster 288,269 B of it (96.3%), everything above it 11.0 KB.

  The route now says both halves — consult the roster, do not read the file
  through — in the README, in a new `§10.8` routing each question to the
  artifact that answers it, and in the workspace block and anchor starter that
  basou generates. Pointing an agent at the file without the second half would
  spend a context window on a roster it almost never needs, which is also why
  the roster is not folded into `orient`.

  And the address now resolves from where it is published. `handoff` used the
  plain git resolver while `orient`, `refresh` and the rest went through the
  shared one, so in a workspace view — a non-git directory that symlinks its
  planning repo — `basou handoff generate` failed with "Not a git repository"
  while `basou refresh`, which regenerates the same file, worked from that same
  directory. It now behaves like its siblings.

- **`docs/spec/compatibility.md` now gives advisory surfacers their own
  stability tier.** `review-gaps` and `decision gaps` answer "what looks like it
  was missed", and what reads as a gap is an ongoing judgement — a population
  boundary, a ground for excluding an entry. Freezing today's answer at 1.0
  would mean either never improving it or bumping the major to do so. Their
  commands and flags stay under the additive rule; their `--json` field set and
  count meanings may change within a `1.x` line, against a guarantee that the
  payload stays self-describing — every boundary the run applied is in the
  payload, and a ground that changes meaning gets a new name rather than keeping
  an old one.

### Fixed

- **`basou --version` now answers for the code that is running, not for the
  file next to it.** It read `package.json` at runtime, which reports what the
  SOURCE says — and source moves without a rebuild. A `git pull` or
  `git checkout` leaves `dist` untouched while `package.json` advances, so the
  two readings came from different places and the answer was confidently wrong.
  One workspace ran a build a release and a half behind for a full day while
  `--version` reported the newest release; the drift was invisible because the
  number and the behaviour had no common source.

  Each build now freezes its own identity — version, commit, build time — into
  its bundle, and `--version` reports that. It cannot drift: editing
  `package.json` afterwards does not change what a built `basou` says. The
  version stays the FIRST token, so anything parsing the old single-token
  output keeps working, and the commit follows it — because two builds of one
  version number differ only by commit, which is exactly the case that went
  unnoticed. `@basou/core` is stamped separately, since the CLI does not bundle
  it and a partial rebuild can leave the two at different commits; a
  disagreement is printed, a match is not.

  The test that called itself a release drift guard could not have been one: it
  compared the built entry's output to the same `package.json` the entry read,
  so both sides came from one file and it passed for any dist, however old. The
  two sides now have independent origins, and bumping `package.json` without
  rebuilding fails it.

- **`basou hook status` says which build the hook will actually execute.** The
  Stop hook runs a node entry path with a `2>/dev/null || true` wrapper that is
  deliberately fail-open, so a stale or broken entry never blocks a turn — the
  right default for every turn, and the wrong one for the moment somebody asks
  whether their hook is current. `hook status` now prints the running basou's
  build AND the hook entry's, because "is my hook current" needs both and the
  two are allowed to differ — a source build in the hook, the npm global on
  `PATH`. It makes no verdict; it stops asking for a second command. The
  entry's build comes from asking it (`--version`), not from a path or an
  mtime, because the entry is the only thing that knows what it is.

  It never guesses. The registered command is tokenized rather than
  pattern-matched, so a quoted path, an env prefix, a `node` flag or an
  absolute interpreter are read correctly; anything it cannot parse with
  confidence — including the alias registration form, where no path exists —
  says that no answer is possible rather than printing a plausible one. An
  entry that cannot be executed says so.

  The **Codex** SessionStart hook gets the same report. It carries the identical
  fail-open wrapper and is the more consequential of the two: it is the channel
  where a build too old to parse a newer event drops it line by line.

  One posture change, stated rather than slipped in: `hook status` was
  read-only and now **executes** the entry named in the hooks file, to ask it
  its version. There is no shell — `execFile` with `process.execPath` and an
  argument array — so no interpolation path exists, and the file is the user's
  own. It is still a command that reads turning into a command that runs, which
  is worth knowing about a tool whose trust model is read-only.

  Nothing was added to what a session start injects — the question is answered
  where it is asked.

### Changed

- **Every timestamp basou writes now carries seconds, and the schemas that
  describe them say so.** The accepted shape had made seconds optional — not
  by decision, but because it began as the expression zod emitted for
  `.datetime({ offset: true })`, which was pinned as a literal and then
  promoted to the sole published contract without anyone asking whether the
  shape was right. Nothing exercised the tolerance: measured before the change,
  all 39,070 timestamps in one store, all 226,077 in the vendor logs both
  adapters read, and every sample in the spec carried seconds, while basou's
  own `--completed-at` already refused a value without them.

  Narrowing what a format accepts is otherwise forbidden, because a line that
  fails validation is dropped rather than reported — so `docs/spec/schemas.md`
  now states the one exception this landed under, with this change as its
  worked example. Where basou is the writer the refused set must be empty **by
  construction** — no code path can emit it, which a test can assert — rather
  than merely absent from somebody's disk. Where basou is not the writer, the
  read rule must name the population and its size, the measurement must be
  taken upstream of any normalizer, a normalizer must be installed at that
  boundary, and the boundary's refusal path must be stated — because a boundary
  that throws rather than dropping one line is worse than the case the rule was
  written around.

  Approvals are that boundary. They are placed by an outside orchestrator, and
  `loadApproval` threw on a document it could not parse while neither `orient`
  nor `report` caught it, so one refused approval would have taken both
  commands down and hidden a pending approval from `approval list`. Their three
  timestamp fields are now normalized before the document is parsed.

  The narrowing is shared, so every durable format moved: `event` to `0.3.0`,
  and `manifest`, `session`, `task`, `approval` and `session-import` to
  `0.2.0`. Each one's previous artifact is kept verbatim under
  `schemas/retired/`, because the `$id` it published still describes every
  document written under it. `status` and `task-index` did not move: they are
  rebuildable caches, so nothing stored outlives a change to their shape.

  **Nothing on disk is reinterpreted or rewritten.** A document at the earlier
  version means exactly what it meant. What changed is what a writer may newly
  produce — and, at the import boundary, adapters now restore an omitted `:00`
  and preserve the offset instead of folding it to UTC, so a vendor that starts
  writing seconds-less timestamps is brought into the accepted set rather than
  having its trace silently dropped.

  `basou session import` requires `schema_version: "0.2.0"` on the envelope, and
  the refusal now names the value expected and the artifact to read, not only
  the value received. `docs/spec/compatibility.md` states the matching policy:
  the envelope's version MAY move within a `1.x` line — the general additive
  rule would otherwise freeze it until `2.0`, which is not the intent — bounded
  by the refusal being loud, the version being readable from the installed
  `@basou/core` rather than hard-coded, and the carve-out reaching the
  envelope's own version and nothing else about the CLI. The envelope's own fields — `session.started_at`, `session.ended_at`
  and both `active_intervals` bounds — carry the narrowed shape, which is why
  its `$id` moved this time and did not when the events it embeds changed.

- **A published declaration the runtime never enforced can be removed without
  moving a `$id`.** The rule that lets an artifact be re-published with a more
  faithful description of the same format gave two examples, both additive, so
  removing a keyword had no stated precedent. The test is now written down: if
  every document that validated before still validates, the keyword was
  describing the format wrongly and dropping it is the same act as adding a
  missing `description`.

### Fixed

- **Orientation no longer answers "is anything in flight?" with a word that
  sounds like "nothing is happening".** Three different situations produced the
  same `### In-flight tasks (0)`, and two of them printed a bare `- (none)`.
  The count is honest -- no task is open -- but the word was read as a claim
  about the work, and work can be under way and simply not filed as a task. A
  workspace that recorded a handful of tasks, closed them all, and then ran for
  two months on decisions and notes alone saw `(none)` at every session start,
  and agents read it as "nothing in progress" and moved on.

  Each of the three states now says only what its render could see:
  `(no tasks recorded)` where no task was filed or is still indexed,
  `(tasks on record, none in flight)` where every task file it read parsed and
  none is open, and `(tasks on record, some unreadable -- in flight unknown)`
  where a task file could not be read on this pass, so its status is not known.
  That last state used to be folded into the second, which asserted something
  the renderer could not see; the unreadable file was reported only on stderr,
  and hooks ship the body alone.

  **The unreadable line reports the skips of the render that emitted it, and
  does not persist.** Reading the tasks directory rebuilds `tasks/index.json`
  when it is missing or version-mismatched, and that rebuild drops the file it
  could not read. The next render no longer attempts it, no longer skips it,
  and falls back to the sibling line -- while the file is still on disk. A test
  holds that behaviour so it is a known limit rather than a surprise. Whether
  basou should keep forgetting an unreadable task file is a separate question
  and is recorded as one.

  Orientation drew the first distinction already, in 0.42.1 -- what it lacked
  was a named string, so the second state was a literal. Handoff answers that
  second state with `(no pending tasks)`, a claim about the work rather than
  the record. **The two documents word this state differently on purpose:**
  handoff's phrasing was reasoned out and tested in 0.42.1, and reversing it
  here on a wording argument alone is not warranted. Whether the two should
  converge is left open.

  Naming the absence is all this does. A store where decisions and notes keep
  moving while tasks sit still is a separate question, and these lines do not
  answer it.

## 0.44.0 — 2026-09-17

### Fixed

- **The timestamp gate is the expression itself, and every boundary it draws is
  now held by a test.** `IsoTimestampSchema` validated through a `.refine` and
  restated the same expression in `.meta`, so the runtime check and the
  published `pattern` were two copies kept in step by hand. It is a `.regex`
  now: zod emits that as the `pattern`, so there is one expression and nowhere
  for a second to drift.

  Two boundaries had been pinned before -- that seconds are optional, and that
  an offset or `Z` is required -- and the rest were implied by a few examples.
  Admitting lowercase designators, or dropping the pattern from the artifact
  entirely, passed the whole suite: the drift guard compares generated bytes
  against committed bytes, so a source edit moves both sides together and the
  guard stays green. Tests now hold each boundary by name, in the schema and
  again in the published artifact: the hour, minute and offset ranges, the days
  a month actually has including the century and 400-year rules, the leading
  anchor, and that a time of day is required at all.

  The published bytes move in key order and in the description, which now scopes
  its claim to ECMA-262 pattern semantics. **The accepted set is unchanged**, so
  no `$id` and no `schema_version` moves.

- **A session label can no longer break the generated documents.** A label is
  whatever was recorded for the session, and an ad-hoc session's label is the
  command line, so `basou run codex exec <prompt>` puts a whole prompt there.
  Rendered raw it broke the document twice: the newline ended the table row or
  the bullet early, and a prompt line beginning with `#` became a heading of the
  document itself. Measured on one store, 206 lines of the handoff session table
  had turned into headings.

  Orientation had the same defect on its latest-session and recent-direction
  lines. It collapsed whitespace for a note and for a track's rationale, but
  never for a label -- and orientation is the document a SessionStart hook
  injects, so those stray headings landed inside what an agent reads. Both
  documents now collapse a label before rendering it, and the handoff table
  escapes the backslash before the column delimiter, so a label already
  containing `\|` cannot gain a cell and lose its tail when displayed.

- **Nor can a recorded title, and a generated document can no longer be written
  into a state that stops `basou refresh`.** A decision or track title is
  whatever was piped into `basou decision capture`, and a task title comes from
  `--title`, so both carry newlines the same way a label does. Every title the
  handoff, orientation, decisions and report documents render is collapsed now,
  as is an approval's reason.

  Collapsing titles alone would not have been enough. The generated block is
  delimited by markers matched on a whole line, and the same JSON carries a
  rationale, alternatives and a rejected reason — fields that exist to hold
  multi-line prose and are deliberately left intact. A marker line arriving
  through any of them was written once and refused on every render after that,
  and since the regenerators run in sequence, every document after the failing
  one stopped updating too. The body is defused where it is written instead: a
  line that is a marker gets one leading space, which keeps the text and its
  breaks while no longer delimiting anything.

## 0.43.0 — 2026-09-16

### Changed

- **The accepted shape of a timestamp is basou's own, so a dependency's minor
  release cannot move it.** `IsoTimestampSchema` was zod's
  `.datetime({ offset: true })`, which meant the expression published in every
  JSON Schema artifact was whatever the installed zod happened to emit. zod 4.6
  narrowed that expression to require seconds, which would have shrunk what
  already-published artifacts accept under an unchanged `$id`, and the
  extension rules in `docs/spec/schemas.md` forbid narrowing a domain. The
  expression is now pinned as a constant here, the runtime check and the
  emitted `pattern` are built from that one constant, and the accepted set is
  unchanged: seconds stay optional, an offset or `Z` stays required. Changing
  it is a change to the event format, gated by the rules in that document.

- **The live artifacts no longer declare a format the timestamps do not
  match.** Every timestamp node carried `format: "date-time"` next to a
  `pattern` that makes seconds optional, and RFC 3339, which that format names,
  requires them. One artifact therefore described two accepted sets: a
  validator treating `format` as an assertion rejected `2026-09-16T01:23Z`,
  while one treating it as an annotation, the JSON Schema 2020-12 default,
  accepted it from the same bytes. The declaration is dropped and a
  `description` carries the meaning instead. What basou accepts does not
  change, and under ECMA-262 pattern semantics both kinds of validator now
  agree with it. The retired `0.1.0` artifact keeps the contradiction: its
  bytes are frozen by construction, and it stays published as it was.

- **zod moves to 4.6.4.** The emitted artifacts spell a nullable string as
  `"type": ["string", "null"]` where 4.4 emitted a two-branch `anyOf`. The two
  accept exactly the same values, and no `$id` moves.

## 0.42.2 — 2026-09-16

### Fixed

- **Decision ids are printed in full, so the id a line shows is the id its
  instruction accepts.** `handoff.md` and `basou orient` listed open tracks with
  a short id and then said "close it with `basou decision void <decision_id>`" —
  but that command accepts only a complete `decision_<ULID>` and refuses a short
  one, so the section asked for a command it did not supply.

  A longer short id would not have fixed it. `basou decision capture` mints a
  whole batch inside one millisecond, and monotonic ULIDs increment by one, so
  adjacent ids in a batch differ only in the final character — and the ten
  characters the short form showed are exactly the ULID timestamp. Measured on
  one workspace, five tracks captured together all rendered as
  `[decision_01M2KYJ7JX]`.

  The latest-decision line changed too, and for a second reason: a track is
  routinely also the latest decision, so leaving that line short would have
  spelled one decision two ways in a single document. Session and task ids stay
  short — one is minted per command, so they do not collide.

- **The capture-coverage report no longer reads as advice about a directory that
  is gone.** The paths it lists are the ones the sessions ran in, so for a
  project that moved or was renamed the remedy pointed at a path that no longer
  exists and looked like nothing could be done. It now says that such a path is
  still worth declaring, where to declare it (the workspace the project moved
  into, written relative to that workspace), and that it does not have to exist
  for the sessions recorded under it to be captured.

## 0.42.1 — 2026-09-16

### Fixed

- **A workspace with no tasks no longer reads as a workspace with nothing
  pending.** `handoff.md` and `basou orient` reported zero in-flight tasks as
  `(no pending tasks)` / `- (none)` whether every task was closed or none had
  ever been recorded. Those are different facts: the first is a claim about the
  work, the second a claim about the record. Stated with one line, the second
  reads as the first, and the reader is told nothing is in flight by a
  mechanism nobody is using. Both views now say `(no tasks recorded)` when the
  record is empty.

  The workspace that reported this had regenerated its handoff 147 times over
  three months, each time under `(no pending tasks)`, while the work actually
  in flight sat in 13 open decision tracks. handoff already drew the
  distinction two sections earlier (`Last task: (no tasks recorded yet)`); the
  section an agent acts on did not.

  "Empty" is decided by every trace that survives, not by the live task files:
  a task that was archived, deleted, corrupted on disk, or dropped by a stale
  `tasks/index.json` leaves no live entry and was still recorded. The line
  appears only when the live entries, the replayed `task_created` events, the
  archive directory and the skipped-file count all agree — and anything that
  cannot be enumerated counts as a trace, so the fallback is silence rather
  than a claim. Reporting a loader's blind spot as an empty record would be the
  same mistake one level down.

  The line states the fact and stops there: no modal about what the workspace
  "may" be doing, and no command to run. `orient`'s existing vessel hint
  (`trackNudge`) is shown only when no open track, note or planned task already
  gives direction; an ungated pointer in a view that an agent reads every
  session is noise it cannot silence.

- **`decision capture` names the vessel it wrote to, and speaks up when a title
  says track but `kind` is absent.** The confirmation line marked `[TRACK]` and
  left a point-in-time decision unmarked, so that case had to be read off an
  absent marker; it now prints `[DECISION]`. A misspelled field was already a
  hard error, but an OMITTED optional one cannot be caught that way — so a
  title carrying a track marker (`TRACK` in ASCII, full-width, lenticular or
  round brackets, or a leading `TRACK:`) with no `kind` key now warns on
  stderr.

  It fires on omission only. An explicit `kind: "decision"` is normalized away
  before the write (the event omits a default `kind`), so the parser reports
  whether the key was PRESENT — otherwise a deliberate decision whose title
  names the marker ("Drop the `[TRACK]` marker from decisions.md") would be
  warned about with no way to say otherwise. `basou decision record` has no
  counterpart guard for the same reason: `--track` sits next to `--title` in
  its option list, and it offers no way to declare "explicitly not a track".
  Warn-only, and marker forms only: a bare "track" inside a sentence is prose,
  and a warning that fires on prose stops being read.

### Changed

- **The `handoff.md` "work to do next" placeholder is now translated in a
  Japanese workspace** (`(no pending tasks)` → `(未完了の task はありません)`).
  It was the one line in that view still emitted in English regardless of the
  anchor's declared language. `orient`'s `- (none)` placeholders are unchanged.

## 0.42.0 — 2026-09-11

### Changed

- **Breaking (event format):** A command's duration now says whether it was
  observed.
  `command_executed.duration_ms` is nullable, and events written from this
  release carry `schema_version: "0.2.0"`. null means basou did not observe a
  duration. Widening a required field's domain is a breaking change, which is
  what the bump records.

  This completes the rule 0.38.0 introduced for `command`, `cwd` and
  `exit_code`: null is an absent observation, never a default and never a
  benign value. Until now the same event carried two conventions, one per
  field.

  **The bump does not change what any value already on disk means.** `0` meant
  "not observed" before and still does; what changed is that a writer now says
  so with `null` instead of storing the floor, and a writer at 0.2.0 or above
  never writes `0` at all. So the read rule needs no version branch:

  > Read `duration_ms` as unobserved when it is `null` or `0`, on any version.

  `0` is not a duration a command can have had, whoever wrote it: a spawned
  process cannot run in under half a millisecond, and the field is whole
  milliseconds, so anything faster rounds to `0` regardless. No migration
  rewrites anything on disk in place — that would break the tamper-evidence
  chain, and `basou session rechain` is the one command that rewrites a log in
  place, on request and by rebuilding the chain as it goes — though a session
  whose source log grows is re-derived and restamped, which is how the stored
  zeros drain away; re-deriving still cannot recover a duration the source
  never reported. The schema still accepts `0` so that the 19,592 such events
  measured on one store keep validating.
  Every other `.basou/` document stays at `0.1.0` because those formats did not
  change.

  For `@basou/sdk` and `@basou/core` consumers:
  `CommandExecutedEvent.duration_ms` is now `number | null`, so a `number` is no
  longer guaranteed by the type. Read it through `readObservedDuration(event)`,
  exported from `@basou/core` and re-exported from `@basou/sdk`, rather than off
  the field — the field's `0` is not a duration.  `BASOU_SDK_VERSION` goes to
  `0.4.0` (the facade gained that export, and the nullability reaches consumers
  through its re-exported types). `@basou/core` also replaces the single
  `JSON_SCHEMA_VERSION` export with the per-document `JSON_SCHEMA_VERSIONS` map.

  Four writers now record null where they recorded `0`: the Claude Code importer
  (a transcript reports no timing at all), the Codex importer for a scripted
  program that made several tool calls (the program's single wall time belongs
  to the program, and splitting or duplicating it across its commands would put
  an inference inside the hash chain — 958 of one host's 4,621 such calls,
  accounting for 3,015 of its 6,678 scripted command events), the Codex importer
  for a `Wall time` banner it cannot read as the command's duration (see below),
  and `basou exec` / `basou run` when a run ended before a duration could be
  measured, the spawn itself failed, or the measurement came back as something
  that is not a duration — non-positive across a spawn that cannot cost zero
  (which is why the clock behind it is now monotonic rather than the wall
  clock), or beyond the field's integer domain, which used to fail validation
  deep inside a batch import and abort the candidates behind it.

- **The Codex importer no longer reads a `Wall time` banner as the command's
  duration unless the command finished.** On the per-command `exec_command` path
  that banner is the interval *codex* waited on the tool call, bounded by the
  caller-supplied `yield_time_ms`, not the child process's duration. Measured
  2026-09-11 on one host's rollouts: no banner from a process that EXITED
  exceeds the yield it was given, in any bucket (yield 1000 → 1,498 exited
  calls, max 999 ms; 4000 → 34, max 3,536 ms; 9000 → 11, max 7,911 ms; 30000 →
  126, max 17,319 ms), and `sleep 8` reports 7.8757 s at `yield_time_ms: 9000`
  against 1.0018 s at 1000. Overshoot exists but only in the other population:
  1,366 of the 3,153 positive banners that declared a yield exceed it, and every
  one of them had NOT exited. A positive banner from an unfinished call is
  therefore `min(duration, yield)` plus overhead — right-censored.

  Two shapes are now recorded as unobserved:

  - A banner rounding to 0 ms, on 26,591 of 29,897 paired `exec_command` calls
    (88.9%). All 26,591 also carry `Process exited with code N`, so the process
    demonstrably ran, and four decimals assert under 50 microseconds — less
    than a `fork` + `exec` costs — on commands including `curl` over TCP.
  - A positive banner whose output does not report that the process ENDED. The
    duration is gated on the same token as `exit_code`, because an output
    reading `Process running with session ID N` means codex handed the turn back
    mid-command; recording its wall time asserted "outcome unknown" and
    "duration observed" on the same event. 1,393 of 3,232 positive banners are
    this case, and for the 1,237 that demonstrably end later in the same log,
    the banner at spawn understated their own later banners by 11.7x
    (1,672,329 ms against 19,597,309 ms; worst case 1,002 ms against
    943,300 ms).

  The 1,839 `exec_command` banners whose output reports an exit are kept, and
  those are not censored: a process that exited did so inside the wait window.
  Measured, of the positive banners that declared a yield, 1,392 of the 1,393
  still-running ones (99.9%) sit within 30 ms of it, against 24 of the 1,760
  exited ones (1.4%) — median duration/yield ratio 1.002 versus 0.259. Those 24
  are the residual: they exited within a whisker of the timeout, where the two
  cannot be told apart. The scripted path is kept too, on separate evidence:
  its programs DO declare `yield_time_ms` (1,960 of 4,661 such calls), but the
  banner is not bounded by it — 0 of the 1,952 comparable banners land within
  30 ms of the declared yield, the median banner is 1.0% of it, and some exceed
  it outright (max 1.200x) — and none of the 4,661 outputs ever reported a
  still-running process. Its banner is the program's own elapsed time rather
  than a wait that was cut short.

  Net effect on one host's rollouts, on ONE metric throughout — the share of
  derived commands carrying a duration basou will report: 15.1% after this gate
  (1.5% for 2026-05, 56.0% for 2026-08), against 18.90% before it. That 18.90%
  is v0.41.0's value and is unchanged by the commits in this release that
  precede the gate: rewriting a never-reportable `0` as `null` moves no command
  from timed to untimed, because the read rule already reported neither. The
  large drop people may expect — from ~92% — comes
  from counting the 26,591 stored zeros as observations, which is the
  proposition this release denies, so it is not a like-for-like comparison and
  is not claimed here.

- **`basou stats` decides whether a session's command time rests on a real
  observation from the session, not from its source kind.**
  `availability.commandTime` was `source.kind !== "claude-code-import"`, which
  reported every Codex session as timed. It is now true when the session
  observed a duration for at least one command — or ran none, where 0ms is the
  truth — and false when its event stream was incomplete (unreadable, or with
  lines dropped as malformed / schema-invalid), since "ran no commands" is then
  unbacked. Measured on one host's rollouts, the share of Codex commands
  carrying an observed duration went from 1.5% in 2026-05 to 56.0% in 2026-08 as
  the vendor's log format changed, so the same source kind is sometimes timed
  and sometimes not.

  The flag says the total rests on at least one real observation. It does not
  say every command was timed: when only some were, `commandTimeMs` is a floor
  and one boolean cannot carry "all", "some" and "none" (measured: 292 of 818
  importable rollouts are partly timed, at 15.1% of commands overall). The
  `basou stats` line now says "at least" rather than implying completeness, and
  `--by-source` prints such a source as `>=<duration>` rather than `n/a`, which
  was hiding milliseconds the workspace total already counted.

### Added

- **The `0.2.0` invariant is now enforced, not just stated.** A writer at 0.2.0
  or above never emits `duration_ms: 0`, and the write boundary (`appendEvent`,
  `writeEventsBulk`, `appendChainedEvent`) now refuses one, scoped to the
  event's own version so a genuine 0.1.0 event still round-trips through
  `basou session import`. On the read side such a value is NOT dropped — the
  line is valid and is yielded, and the read rule treats it as unobserved either
  way — but replay emits a new advisory `retired_zero_duration` warning, so a
  value that should not exist is visible rather than silently reinterpreted.
  This matters for events written elsewhere: another host reached through the
  federation reader, or a third party using `@basou/core`'s writers.
  `ReplayWarning` gains that variant, and `@basou/core` exports
  `hasRetiredZeroDuration` and `ZERO_DURATION_RETIRED_SINCE`.

- **The published JSON Schema says what null means.** `command_executed`'s
  `command`, `cwd`, `exit_code` and `duration_ms` carry descriptions in the
  emitted schema, so a reader outside this repository can tell an absent
  observation from a value. The event schema's `$id` moves with its format
  version (`https://basou.dev/schemas/0.2.0/event.schema.json`), so the URL that
  describes the nullable duration is not the URL that described the
  non-nullable one.

  `$id` versions are now per document rather than workspace-wide. The seven
  formats that did not change keep their `0.1.0` URLs, and each document's
  published `$id` agrees with the `schema_version` its writers stamp — `status`
  was briefly serving an `$id` of `0.2.0` alongside a `schema_version` const of
  `0.1.0`.

  **A superseded artifact is kept, not deleted.** When a document's `$id`
  version moves, the bytes it used to describe are still on disk everywhere,
  and the old URL is one basou published and told people to point a validator
  at. The 0.1.0 event schema is therefore retained verbatim at
  `@basou/core/schemas/retired/0.1.0/event.schema.json` and keeps serving at its
  own `$id`, beside the 0.2.0 artifact. Nothing regenerates it — the Zod source
  that produced it is gone — so it is frozen by construction.

- **The published import envelope pins the one version its importer accepts.**
  `session-import.schema.json` described `schema_version` as any string while
  `basou session import` accepts exactly `0.1.0`, so a third party could
  validate a payload against the published artifact, pass, and be rejected at
  run time. Both sides now read `SESSION_IMPORT_SCHEMA_VERSION`, exported from
  `@basou/core`. The envelope's version is unrelated to the version of the
  events it carries, which is what moved to `0.2.0`; the runtime keeps emitting
  its specific `Unsupported import schema_version` message rather than a generic
  parse failure.

## 0.41.0 — 2026-09-09

### Added

- **A workspace's position and the standing-protocol block are now checked for
  other workspaces' names.** 0.40.0 closed the Codex face in both directions,
  which scoped *which* session receives a position; it left the *content* of
  what is delivered unchecked. Two texts basou hands to an agent can name a
  workspace other than the one reading them: a position, whose body is
  assembled from recorded paths and captured decisions, and the
  standing-protocol block, which `basou protocol sync` renders into the
  user-global `~/.claude/CLAUDE.md` that every project on the machine loads.

  `basou orient`, `basou refresh` and the view server's refresh route scan the
  position they just rendered, and `basou protocol sync` scans the block it is
  about to write, against the workspaces registered in
  `~/.basou/portfolio.yaml`. A match prints one line on **stderr** naming no
  workspace and quoting no match — only how many were found, which lines to
  look at, and which position file those line numbers belong to — so the
  warning cannot become the leak it is reporting. On these commands nothing is
  withheld, rewritten or refused: a name in a position may be exactly what the operator
  meant, and refusing would stop the command they run many times a day.

  Matching is on paths and **directory names**, never on the portfolio's
  display labels: a label is a product name, a product name appears throughout
  its own workspace's documents, and a warning that fires on every line is one
  nobody reads. Three spellings of a registered directory name count — its own,
  the `-planning` / `-workspace` sibling basou's convention pairs it with, and
  the all-non-alphanumerics-to-`-` encoding an agent tool uses for a
  per-project directory, which is how a workspace name reaches a position in
  practice (a scratchpad path carrying a session's `cwd`). A registered name
  nested inside the scanning workspace's own is deliberately not reported:
  on a line naming the self the two cannot be told apart, and this design would
  rather miss such a name than warn on every line.

  **What is not checked.** Only the basou-managed block of `~/.claude/CLAUDE.md`
  is scanned, not the rest of that file: basou renders nothing there and does
  not inspect the operator's own prose, so a name written outside the markers
  is not reported. Matching is a case-sensitive substring test on directory
  spellings, so a workspace referred to any other way — a product name, a
  client's name, a paraphrase — is not seen. `basou hook session-start` prints no warning either
  (no one is at a keyboard to read it), but it does not hand over a position
  that names another workspace: see the next entry. A missing, unreadable or empty
  registry is silent, and `basou refresh --dry-run` regenerates no position and
  so warns about none (`basou protocol sync --dry-run` does warn: previewing is
  when the operator wants to hear it).

- **`basou hook session-start` withholds a position that names another
  registered workspace.** The hook is the one path where a position goes
  straight into a session's context with no one reading stderr, so the advisory
  the interactive commands print cannot do its job there. Instead the hook
  stays silent — the same outcome as an unregistered workspace — and the next
  `basou refresh` or `basou orient` says which lines are responsible. With
  this, a session receives only its own workspace's position (0.40.0) and never
  one that carries another workspace's name, on both faces: Codex through the
  installed hook, and Claude Code when its SessionStart hook runs `basou hook
  session-start` in place of `basou orient` (the handler reads only the
  payload's `cwd`, which both tools send; `basou orient` itself keeps printing,
  with the advisory, because it is also the command a person runs).

- **A position and a handoff no longer list per-session scratch paths.** An
  agent tool gives each session a scratch directory under a temp root and names
  it after the session's own working directory, every non-alphanumeric
  character replaced. Files written there are recorded like any other, and
  because such a path is under neither the working directory nor the home
  directory the path sanitizer keeps it verbatim — so a summary can fill with
  temp files that outlive nothing. On the store this was measured against, 27
  of the 109 sessions that record files carry at least one, and `basou report`'s
  changed-files section shows nothing else at all.

  This is a **noise filter, not a containment measure**, and it should not be
  read as one. The encoded name in those directories also appears in paths the
  filter deliberately leaves alone — an agent's own per-project directory under
  the home directory — so dropping the temp-root ones closes no route by
  itself. What keeps a workspace's name out of another workspace's session is
  the registry-based check on the rendered text and the hook that withholds a
  position on a hit (both above); this change only stops those summaries from
  being crowded out.

  Dropped from the position's recent-files line, its recent-activity digest and
  its out-of-root advisory, and from the handoff's "Recently changed files". The
  position now says how many it left out (`(+3 scratch omitted)`), because the
  session label carries a file count minted at import over the unfiltered set —
  without the note a shorter list would read as a contradiction, and "this
  session touched nothing" would be indistinguishable from "everything it
  touched was scratch". `basou report`, `basou session show` and `session list`
  are unchanged and still show everything.

  The filter is on the rendered view only; the trail keeps every recorded path
  exactly as written. A path is dropped only when it is under a temp root
  (`/tmp`, `/var/tmp` or the platform temp directory, each also matched through
  the `/private` alias macOS resolves them by) **and** one of its segments is an
  encoded working directory — a name that began as an absolute path, so it
  starts where the leading separator was and carries a dash for every separator
  after it. Being under a temp root is not on its own enough: a workspace can
  legitimately live under one, and emptying its summary would defeat the
  summary.

## 0.40.0 — 2026-09-08

### Changed

- **Breaking (behaviour):** basou no longer writes a workspace's orientation
  into the user-global `~/.codex/AGENTS.md`. `basou refresh` and `basou run
  codex` do not render it, under any manifest declaration. The manifest key
  `channels.codex` is **retired**: still parsed so existing manifests load,
  but ignored, and `basou refresh` says so once when a manifest still declares
  it. `policies.confidential` is kept as a declaration but gates nothing today.

  That file is read by Codex for every project on the machine, so the opt-in
  gate 0.39.0 added closed only the write side: a block one opted-in workspace
  rendered was still in the context of every other workspace's next Codex
  session until something removed it. The position now travels a path that
  has no shared file at all (below), so there is nothing left to gate. The
  retirement notice is printed only for a manifest that declares
  `channels.codex: true`; `false` never did anything and says nothing.

  What this closes, and what it does not. Closed: the Codex face, in both
  directions — no workspace's position is written where another workspace's
  Codex reads it, and no Codex session receives a position other than its own
  workspace's. Still open, and unchanged by this release: a position's *text*
  can name another workspace (a changed-file path outside the workspace's
  source roots, for instance), and `basou protocol sync` still renders
  operator-authored protocols into the user-global `~/.claude/CLAUDE.md` with
  no check that they name no workspace. Detecting other workspaces' names in
  a position or a protocol is a separate change.

  `basou refresh --json` keeps the `codexChannel` field for one release with
  the single value `{ "status": "retired" }`, so a consumer that read it sees
  the retirement rather than a missing key; the field is removed in the next
  release. `basou channel clear codex` stays, to remove a block an older basou
  left in the face.

### Added

- **`basou hook install codex`** registers, once, in the user-global
  `~/.codex/hooks.json`, a Codex **SessionStart hook** that runs `basou hook
  session-start`. Codex runs it when a session starts and hands it the
  session's `cwd`; basou resolves the workspace from that `cwd` and prints the
  workspace's position — the same text as `basou orient` — which Codex adds to
  **that session's** context as developer text.

  The position is computed at that moment and stored nowhere. A Codex opened
  in another workspace gets that workspace's position; one opened outside any
  basou workspace, or before the desktop app has bound a folder (its `cwd` is
  then `/`), gets nothing, silently. One hook serves every workspace while no
  workspace's position is ever written where another workspace's session reads
  it. The handler is fail-open: any error — an unreadable payload, a `cwd`
  that is not a workspace — exits cleanly with no output, so a hook never
  breaks or pollutes a session. Verified end to end on codex-cli 0.153.4 in
  both the CLI and the desktop app: the hook's stdout appears in the session
  as a developer message.

  The registered handler sets `additionalContextLimit: 0`, because Codex
  otherwise truncates hook output past roughly 2,500 tokens to a head-and-tail
  preview — and a position's open tracks and next step sit at the end. Its
  matcher is `startup|resume|clear`; `compact` is left out so a ~10 KB
  position is not re-injected after every compaction.

  The hook speaks only for a workspace **registered in
  `~/.basou/portfolio.yaml`** — the resolved root (a member repo resolves to
  its planning master) must be one of the registered paths. That file is the
  operator's own allowlist and nothing inside a repository can add to it. The
  hook is user-global, so without that gate it would render the `.basou/` of
  any repository the user opens, including a clone whose author committed one
  (the default `basou init` ignore rules track the manifest and per-session
  metadata), and a checked-in "next step" would arrive as developer context.
  An unregistered workspace — a clone, or a greenfield `basou init` not yet
  registered — gets silence. The hook also does not write
  `.basou/orientation.md`: a session-start hook must not leave a file in a
  repository it only read, and a read-only store must still yield its position.

  Codex trusts hooks by hash and skips a new or changed one until you review
  it once (the CLI asks at startup; the desktop app lists it under Settings →
  Hooks; non-interactive `codex exec` skips silently). **`basou hook status
  codex`** and the end of **`basou hook install codex`** report whether Codex
  has trusted the installed handler, by reproducing Codex's identity hash for
  it and comparing it with the record Codex keeps in `~/.codex/config.toml`; a
  record basou cannot read is reported as unknown, never as a verdict. Both
  also say when `~/.codex/AGENTS.md` still carries an orientation block an
  earlier basou rendered — retiring the writer does not remove what it wrote —
  and name `basou channel clear codex` as the remedy. **`basou hook uninstall
  codex`** removes the hook and leaves every other hook in the file intact.
  `basou hook install` / `uninstall` / `status` without a target keep their
  meaning (the Claude Code Stop hook).
- `basou run codex` says before launch when the SessionStart hook is not
  registered, or is registered but not trusted by Codex, so a session that
  starts without a position does not look like one that has it.
- Docs: `basou refresh --help`, `basou protocol sync --help`, the CLI catalog
  and README now say which files are user-global and what that means.

## 0.39.0 — 2026-09-08

### Changed

- **Breaking (behaviour):** `basou refresh` and `basou run codex` no longer
  render the workspace's orientation into `~/.codex/AGENTS.md` unless the
  workspace's manifest opts in with `channels.codex: true`, and never when it
  declares `policies.confidential: true`.

  That file is user-global: Codex auto-loads it at startup for every project on
  the machine. So the render, which was unconditional, put the last-refreshed
  workspace's position — its latest decisions with their rationale, its open
  tracks, its changed-file paths — into the context of the next Codex session
  of *any* other workspace, and the file held it until another workspace's
  refresh overwrote it. Across workspaces that must never mix, that is a leak in
  both directions, and it was silent: nothing about it appeared on the
  `--json` result at all.

  Writing is now a per-workspace declaration. A workspace that declares nothing
  writes nothing (default off). `policies.confidential: true` outranks the
  opt-in — it states that the workspace's provenance must not persist where
  another workspace's tool reads it, so a second declaration in the same file
  cannot re-enable the render. A top-level `confidential` is rejected rather
  than ignored, because a safety key that is not honoured must fail loudly.
  Whichever way it goes, the outcome is
  stated: a `codex channel: skipped (...)` line for humans, and a new
  `codexChannel` field on the `refresh --json` result (`written` with the
  action, or `skipped` with the reason). `--dry-run` behaves as before and
  renders nothing. The face path stays hard-coded — the gate decides whether a
  workspace writes, not where.

  The gate governs writing only; it cannot keep a block another workspace
  already rendered out of this one's Codex. That is what `basou channel clear`
  is for.

### Added

- `basou channel clear codex` removes the basou:orientation block from
  `~/.codex/AGENTS.md` on the spot, leaving any other content of the file
  intact — the manual remedy when a block from another workspace is found in
  the user-global face. It writes no `.basou-bak`: the block is being removed
  because it should not be on the machine, and a backup would park a copy
  beside the file. `--dry-run` reports without writing; `--json` emits the
  result. (The protocol block in `~/.claude/CLAUDE.md` keeps its own verb,
  `basou protocol unsync`.)
- Manifest: `channels.codex` (boolean, default off) and `policies.confidential`
  (boolean, default off) — the example in `docs/spec/schemas.md` §4.1, the
  notes in §4.2. `policies:` was reserved by the spec for this class of key.
  `policies.confidential` governs the orientation render into
  `~/.codex/AGENTS.md` today; it does not yet govern `basou protocol sync`.
- `basou view --portfolio --check` now reports **capture coverage**: which
  native session logs on this machine are imported by no registered workspace.

  Both importers attribute a source log by its own recorded `cwd` and require
  that `cwd` to equal a declared source root; a log matching nothing is dropped.
  The Codex path dropped it before it became an import candidate, so it appeared
  in no skip counter and raised no warning — silent. Dropping is usually right
  (a sibling workspace's log must not be imported here), and that is exactly why
  the drop could not be reported from inside one workspace: only the whole
  registry can tell "no workspace imports this" from "not this one". It
  therefore runs for `--portfolio` alone; an ad-hoc `--workspace` list replaces
  the registry, so a registry-wide claim would be false against it.

  The report groups unattributed logs by recorded `cwd` and separates three
  cases, whose remedies differ. `no_declared_root` is under no declared root of
  any registered workspace — usually a project nobody registered; a scratch
  path, a temp path, or a GUI tool's own working directory has no repo to
  declare and stays there by design. `below_declared_root` sits inside a
  declared root without equalling it, so the exact-match rule drops it: the
  enclosing declaration does not cover it, while declaring that subdirectory
  itself does capture it. `dir_not_listed` (Claude Code only) has a `cwd` that
  IS declared, but the transcript sits in a per-project directory no declared
  root encodes to, so the importer never lists the file.

  Only `import.source_roots` starts capture. Registering a path in
  `~/.basou/portfolio.yaml` imports nothing by itself, because `basou import`
  resolves the git toplevel and asserts an initialized `.basou/` before reading
  a log; an entry failing either test contributes no declared roots and is
  reported separately as inert, so registering a directory cannot move the
  coverage number without capturing a log.

  Coverage is read-only and never gates. It does not set the exit code and does
  not gate a `--portfolio` start, because uncaptured provenance is a coverage
  gap, not a write risk — unlike the footprint / overlap findings beside it.
  Every attribution decision runs through the importers' own guards, shared
  rather than re-derived: `resolveSourceRoots` against the git toplevel (the
  spelling `resolveImportTarget` passes), `readRolloutMeta` for a rollout's
  `cwd`, and `encodeProjectDir` for which transcript directories the Claude
  importer will list. Claude's listing is flat, so nested subagent transcripts —
  which no import reads — are not counted. A log with no usable `cwd` is dropped
  by both importers and counted as uncaptured with no directory to name, so the
  report never says "OK" about a log it could not place. Each log is streamed
  only as far as its first recorded `cwd`.

### Fixed

- `.basou-bak` no longer preserves basou's own block as the "pre-basou
  original". When basou created a face file that did not exist, the first write
  took no backup, so the *next* write — whose existing content was basou's own
  block — was backed up as the original and kept forever; a workspace's position
  survived on disk after the block itself was removed. Creating a face now
  records an empty backup, which says truthfully that there was no original.

## 0.38.0 — 2026-08-28

### Changed

- **Breaking (event format):** `command_executed.command` and
  `command_executed.cwd` are now nullable, and null means one thing in both, and
  in `exit_code` beside them: basou did not observe the value.

  The field that forced this was `command`. Both importers wrote the literal
  string `bash` for every captured shell command without observing it, and for
  codex it was not merely unverified but wrong — codex runs its commands through
  `/bin/zsh -lc`. The value sits inside the hash chain and is covered by `basou
  verify`, so an inference was carrying an integrity guarantee, which is the
  inverse of what the trail is for. An imported command now records
  `command: null`: the source log holds the shell LINE, never what ran it.

  Nothing was written in its place. Codex's rollout does report
  `environments.local.shell`, but that describes the environment rather than what
  ran a given command, so writing `zsh` would have been a better-informed guess
  rather than an observation. A sentinel string is impossible for the same reason
  from the other side: `"unknown"` cannot be told apart from a real program name.

  This costs no attribution. `review-gaps` takes exactly one bit from the
  executor — "is this argv a shell program" — and an `args` of `["-c", script]`
  carries that bit alone; the grammar that reads the script never asks which
  shell ran it. Measured against the 18,096 captured commands in the workspace
  this was built on, 18,049 of them imported: 12,850 confident answers before and
  12,850 after, **no answer changed**, and all 135 commit-bearing answers kept.
  A live-captured command keeps the executor `basou exec` / `basou run` actually
  observed. What the unknown executor does still cost is unchanged and already
  recorded as #192: which WORDS a shell treats specially is a per-shell list, and
  that was equally true while the field claimed `bash`.

  `cwd` became nullable to stop a second loss. A codex script that passes its
  `workdir` by variable, by shorthand, or as an expression could not be recorded
  at all — the command was readable, the directory was not, and an event had to
  name one — so 15 observed commands were discarded to avoid misplacing them.
  Such a command is now kept with `cwd: null`, and `review-gaps` abstains on the
  directory instead of the importer abstaining on the command. The `.` that used
  to be the last-resort working directory is gone with it: a relative path
  resolves against wherever a later READER stands, which is a directory nobody
  observed. It had never actually been written — 0 events in a store of 18,096.

  One thing `args` asserts that was never observed is now documented rather than
  changed, because it is load-bearing: on an imported event `args[0]` is the `-c`
  basou adds to frame a script as a shell program, and only `args[1]` came from
  the source log.

### Fixed

- `basou refresh` re-imports a session whose native log grew, instead of
  refusing it. The key that matches a freshly-derived event to its counterpart in
  the prior import included `command_executed.command`; when the importers
  stopped writing an unobserved `"bash"` there and started writing `null`, every
  historical event stopped matching its own re-derivation. The prior event went
  unconsumed, and the re-import was refused for the whole session. Nothing
  crashed and nothing was logged as wrong — a refusal to re-import reads exactly
  like "nothing new to import", so capture would have gone stale across every
  workspace, silently, as soon as a source log grew.

  The key now holds only what the SOURCE record determines, never a value basou
  infers from it. Dropping `command` costs no matching power: across the 18,049
  imported `command_executed` events in the workspace this was built against it
  held one single value, so it separated nothing. `cwd` stays, because it does
  separate — a script that runs two commands from one record shares their
  timestamp, and the directory is then the only thing between them.

- The codex script scanner keeps a command written after a spread. It treated any
  spread as making the command unreadable, but JavaScript resolves a later
  property over a spread: `{...job, cmd: "git status"}` runs `git status`
  whatever `job` holds. Only the directory is genuinely hidden, and the event can
  now say so with `cwd: null`, so there is nothing left to trade. A spread that
  comes AFTER the command still discards it, because there it can override it.

- `basou review-gaps` no longer reports an unverified commit as landed work. A
  captured command with no recorded exit code was read as "did not fail", so a
  `git commit` whose outcome nobody observed was counted as work that landed, and
  a `git diff` nobody watched succeed was counted as a review that happened.
  `exit_code: null` now means UNKNOWN throughout — not a signal termination, not
  a success.

  A command whose outcome is unknown is still considered, because refusing it
  would discard most of the trail: no exit code reaches the event today, and on
  this workspace 98 of the 110 commits `review-gaps` reports on are in that
  state. (A claude-code transcript does carry a failure signal on a tool result,
  and the numeric code with it; reading it is filed as separate work, so for now
  those commands arrive here as unknown.) What changes is that the report stops asserting they landed.
  Each unit now carries how many of its commits ran without a recorded status,
  and says so — while `commitCount` and the top-line gap count stay exactly as
  they were, for the same reason a self-reported review cannot lower them: a
  commit that cannot be verified must not be able to leave the report by being
  unverifiable. A command observed to FAIL is still dropped.

- `basou session show` no longer prints `exit=signal` for every command with no
  exit code. A terminating signal is one cause of a null; a source that records
  no outcome is the far more common one, and the line now reads `exit=unknown`.
  A command with no observed executor prints `(executor unrecorded)` rather than
  the string `null`.

## 0.37.0 — 2026-08-04

### Fixed

- `basou review-gaps` now answers only for a command it positively recognises.
  Deciding which repository a captured command ran in was a list of shapes to
  refuse — a substitution, a heredoc, a second `cd`, and so on — with a
  confident answer for everything else. A list of shell shapes is never
  finished, and every entry missing from it was not a missing refusal but a
  wrong repository, which is the one verdict this surfacer must never reach by
  accident. Four review rounds each found another: a `cd` inside `$(…)`, an
  assignment prefix bash reads and dash does not, a subscript with brackets
  inside it, a non-ASCII variable name, an `alias` that rewrites what a later
  word means.

  The rule is inverted. A word in command position must be a program name or a
  path to one — `git`, `node_modules/.bin/biome`, `/usr/bin/env`, `./script.sh`,
  `~/bin/tool` — and anything else is refused. Characters that make a word mean
  something other than "run this program" (`[`, `=`, `$`, quotes, non-ASCII
  names) are simply outside the shape, so a reading nobody enumerated costs
  reach rather than correctness. `alias` joins the programs already refused for
  changing what later words mean, alongside `trap` and `eval`.

  Three places the same question is asked outside command position are answered
  the same way. An assignment's VALUE is now read as well as its name, because an
  expansion inside it can assign to a second variable: `A=${CDPATH:=/}` sets
  `CDPATH`, after which a later `cd repos` does not resolve against the working
  directory at all — measured, bash, zsh and dash all land under the new
  `CDPATH`. A `~user` in a value is refused for the same reason from the other
  direction: it aborts zsh before the `cd` ever runs.

  A redirection's target is read rather than discarded, because whether the shell
  could open it decides whether the command ran at all: `2>&foo` is a bad
  descriptor in bash, dash and ksh, while zsh takes it as a filename and runs the
  command. A target only has to be readable as ONE word, so `> "$SP/build.log"`
  stays readable and an unquoted glob or expansion does not. Closing a descriptor
  is refused although every shell accepts it, because a close changes what a later
  redirection does and each one is read independently: `1>&- 2>&1 && …` runs
  nothing in any of the four shells. `&>` is refused outright — bash and zsh read
  it as redirecting both streams, dash and ksh read the `&` as backgrounding the
  command, and a backgrounded `cd` does not move the shell at all, so the old
  answer was a wrong repository for half the shells.

  Finally, a word that names a DIRECTORY by spelling alone — a trailing `/`, or a
  last segment of `.` or `..` — is no longer a program name: no shell will
  execute a directory, so the `&&` after it never ran, and `cwd` was a confident
  answer about work that did not happen. That floor now also applies to a
  directly executed program, not only to words inside a shell line.

  Measured across the 17,904 captured shell commands in the workspace this was
  built against, 778 of them carrying a `git commit`: 12,704 answered confidently
  before and 12,700 after, no answer changed, and every one of the 115
  commit-bearing answers is kept. The four withdrawn are assignments whose value
  only READS a variable (`rc=$?`), which cannot be told from one that assigns
  without enumerating the expansion forms that do. Other known losses go the same
  way: `[` is the test builtin and `:` does nothing at all, so neither can move
  the shell, but admitting them means keeping a list of the builtins that are
  safe, which is the kind of list this exists to stop depending on.

  What this does NOT do is stop depending on the recorded executor. Both
  importers write `command: "bash"` for every captured shell command without
  observing it, and codex in fact runs its commands through `/bin/zsh -lc`. A
  word can pass as a plain program name and still move the shell in the shell
  that actually ran it: `chdir /x` moves zsh and dash while bash and ksh run
  nothing, and `noglob cd /x` and `repeat 1 cd /x` move zsh alone. The inversion
  closed the enumeration of word SHAPES; which words MEAN what is still a list,
  and it is still a list per shell.

- `basou review-gaps` no longer credits a commit to a repository it can only
  guess at. Deciding which repository a captured command ran in was one regex
  looking for `cd <target> &&`, with the session's working directory as the
  answer whenever it did not match — so a construct the regex could not read
  became a WRONG repository rather than an admission of ignorance. Ten such
  mis-attributions were confirmed against bash: a second `cd`, a `cd` inside
  `$(…)` or a subshell, a `cd` written inside a commit message's escaped quote
  or after a `#`, a backslash-escaped path, a `cd` separated by `;` instead of
  `&&`, `cd -- <path>`, `sh -c 'cd …'`, and `env -C`.

  A wrong repository is the expensive error here: it can manufacture a
  `candidate`, the one verdict this surfacer must never reach by accident. So
  the regex is replaced by a deliberately narrow accepted grammar — not a shell
  parser — whose result can say "I cannot read this". Lines it does not accept
  become `unknown`, which `review-gaps` already reports honestly, instead of
  being attributed somewhere plausible. Two further collisions go with it: a
  relative `cd ../app` is now resolved against the working directory rather than
  keyed by its spelling, which had let the same line run beside two different
  repositories collapse onto one key; and an unexpanded `$` disqualifies a path
  wherever it appears, not only in its final segment.

  This trades reach for truthfulness, and the trade is visible: on a real store
  of 17,264 captured commands, 28.6% of all commands and 86.7% of `git commit`
  lines are now reported as undeterminable, mostly for command substitution and
  heredocs. Widening the grammar is safe to do later — every shape it does not
  accept today is already reported as unread, so accepting more can only move
  lines out of `unknown`, never silently change an answer already given.

## 0.36.0 — 2026-08-02

### Added

- `basou review record` accepts `repos` and `commits`. A recorded review lands
  in an ad-hoc session whose only location is the planning repo it was written
  from — not the repo under review — so until now nothing tied a record to the
  work it covered. Naming the repository paths in `repos` gives
  `basou review-gaps` something to bind to; `commits` records the SHAs the
  review claims to have covered. Both are optional and additive, so existing
  records stay valid and `schema_version` is unchanged.

  A `repos` entry must be an absolute path (or `~/…`) to a repository **root**,
  checked against the same definition of a repository key that `review-gaps`
  binds with. A relative path, a path that is not there, or a subdirectory is
  rejected with the reason, naming the entry. Storing one would be worse than
  storing nothing: the record would count as a review having been written down
  while never appearing against any work.

  The record also carries `repos_resolved`, what those paths resolved to at the
  moment it was written. `repos` keeps the author's spelling, which may be a
  symlink whose target later changes; the resolved form is the stable binding
  key. It is derived by basou and rejected as input, for the same reason basou
  does not accept a claimed review time: what a path resolves to is something
  basou observes, not something the reviewed party asserts.

### Fixed

- Work that `basou review-gaps` cannot place is no longer hidden by `--repo`,
  and no longer sits under a success line. An abstention belongs to no
  repository, so a scope cannot attribute it — but suppressing it made a scoped
  report show zero gaps, zero undeterminable units and a green line for work the
  tool had simply stopped being able to examine. A count that falls because the
  tool stopped looking is the same false reassurance as a count that falls
  because a claim was believed.

  For the same reason it stays out of that report's other numbers: under a
  scope, an undeterminable unit is listed in its own section — with its session
  id, so there is something to go and look at — but does not become a row in a
  tally headed "By repository", nor the scoped report's "newest captured
  commit".

- `basou review-gaps` reports pairings it could not check. A recorded review
  that landed on one unit of work while being refused against another used to
  leave that refusal invisible, because the record itself had not "changed
  nothing". Refusals are counted per pairing.

### Changed

- `basou review-gaps` reads `review_recorded` events. A unit of work whose repo
  was named by a record in the window is labelled **self-reported**, the record's
  claimed commits are shown as a claim, and the per-repository tally counts it.
  The label appears on units that already have a review trace too, so a claim is
  never silently dropped just because something else already vouched for the
  work. Recorded text is flattened onto one line and capped before rendering:
  what an agent wrote down must not be able to restructure the report.

  The label re-classifies; it does not clear. A self-reported unit keeps its
  verdict — so a unit that was a gap is still a gap, and one that already had a
  review trace is still a candidate — because a self-report is exactly that: the
  agent's own claim, with nothing corroborating it. Were a record able to move a
  unit out of the gap count, writing an empty one would become a way to make the
  number go down, which is the weakness the Stop-gate already has.

  A record written after the commit is shown too, marked as written after the
  fact. It cannot have gated the work, but `occurred_at` is when basou persisted
  the record, not when the review ran — a review, then the commit, then the
  record is an ordinary sequence. Since the label can never reduce the count,
  hiding the claim only discarded the operator's own note.

- `basou review-gaps` reports every recorded review that changed nothing, with
  the cause of each: no repository named, a path that does not resolve to a
  repository root on this machine, or a repository with no unit of work in the
  window. The causes are listed separately because they are different mistakes,
  and basou should not assert a reason it has not established. The count is
  global and stays visible under a `--repo` scope — it is a caveat about the
  tool's own input handling, and a completeness caveat that vanishes under a
  filter is how silence starts looking like success again.

  A record binds only to work in a repository that is **present on this machine**,
  with both sides resolving to the same canonical root — every commit in the
  unit and every repository the record names, not merely one of them. A record
  naming both a live repository and one that has gone is refused whole: pooling
  it on the strength of the live half attached it there and said nothing about
  the half that could not be checked. If the repository has moved or gone, or a
  commit's key survived only through the `*-workspace` name collapse (a
  heuristic on a directory name), the pairing is refused and reported as
  unverifiable. That is kept distinct from "no work in the window": work was
  captured, and saying otherwise would deny the operator a unit they can go and
  look at.

  This is narrower than the key a commit gets, on purpose. A commit's path was
  observed by basou when the command ran, so a moved repository's recorded path
  is still evidence of where the work happened. A record's path is a claim about
  where a review looked, and pairing it with work by string resemblance — when
  nothing on disk can confirm the two name the same repository — is a guess.
  `review-gaps` exists because a guess about whether a protocol was followed is
  worse than an admission of ignorance.

## 0.35.1 — 2026-08-01

### Fixed

- The Codex adapter reads the CLI's **scripted** tool calls, so sessions
  recorded by a newer Codex are captured again. Codex moved from one
  `function_call` per command (`name: "exec_command"`, JSON arguments) to a
  single scripted `custom_tool_call` whose input is a JS program calling
  `tools.exec_command({ cmd, workdir })` — possibly several times per call. The
  importer only read the older shape, so every session written the new way
  derived zero commands and was dropped whole as "no actions": `basou refresh`
  reported a healthy, quiet line while the entire Codex side of the trail went
  missing (and with it the cross-model review evidence `basou review-gaps`
  looks for). Both shapes are now read, so a `~/.codex/sessions` holding a mix
  across a CLI upgrade imports completely.

  Only the script tool's own input is read as a program: other custom tools
  share the same envelope (`apply_patch` carries a patch body, which can
  legitimately contain the text of an exec call), and the scan itself is at code
  level — string literals, template literals and both comment forms are skipped
  — so a call site sitting inside a heredoc, a patch body, or a commented-out
  line never fabricates a command that did not run.

  Values are read only where the text alone decides them. A call is skipped
  rather than guessed when its command is passed by variable or shorthand, built
  by an expression, accompanied by a spread (which can supply the command or its
  directory invisibly), or given twice; an unresolved `${...}` interpolation is
  kept verbatim, and a malformed escape keeps its literal text. A command nested
  in another tool call's arguments is read, since it ran before the outer call.
  A truncated script — impossible in one that actually ran — stops the scan
  instead of being re-walked from every later call site, and no input can make
  the scan throw. The scripted format records no
  per-command exit code, so those commands import with `exit_code: null`
  ("unknown", not "0"), and the script's single wall time is credited as a
  duration only when that script made exactly one tool call — a script that also
  searched the web would otherwise charge that time to the command.

### Changed

- `basou refresh` now names **every** discovered-but-dropped source, not only
  the benign already-imported ones: sources it could derive nothing from
  (`N with no actions`), a truncated source (`N shrank`), an anomalously
  duplicated one (`N duplicated`), and one whose in-place re-import was refused
  (`N unverifiable`). `basou import <adapter>` always printed these; refresh
  hid them, so a silent drop was indistinguishable from "nothing new happened"
  — which is how the Codex format change above stayed invisible.

## 0.35.0 — 2026-07-15

### Added

- `basou portfolio` — a read-only, headless listing of the workspaces
  registered in `~/.basou/portfolio.yaml` (each entry's label, path, and
  whether it exists / is an initialized planning master), with `--json`. It is
  the text/JSON counterpart to the `basou view --portfolio` GUI: an agent
  oriented in one project can now discover where a sibling project lives
  without opening a browser or reading the config file by hand. It reads only
  the config and probes existence + `.basou` presence — it never runs the
  `basou view --check` redundancy/footprint safety preflight, which stays its
  own surface. Both `basou portfolio` and `basou portfolio list` list; passing
  `--check` (which belongs to `basou view`) prints a pointer to
  `basou view --portfolio --check` instead of a bare `unknown option` error.

## 0.34.0 — 2026-07-14

### Added

- The generated instruction files now localize their content from the
  declaration, completing the i18n pass that v0.33.0 started for the views. A
  repo's preset block (`basou project preset` / `derive` / `retrofit`) follows
  the **repo's own** declared `language`: `ja` renders the Japanese content
  byte-identical to previous releases; `en`, `en+ja`, or an undeclared language
  render English. The workspace view's generated AGENTS.md block and the
  anchor's create-only starter follow the **anchor entry's** language,
  mirroring the views' "the workspace speaks the anchor's language" rule. All
  instruction-file strings moved into the single `@basou/core` locale table
  (`presetStrings` / `resolveRepoContentLanguage` /
  `resolveAnchorContentLanguage`, all exported), shrinking the language-lint
  E-5 allowlist from three files to that one module.

### Changed

- **Default instruction-file language is now English.** A repo that declares no
  `language` (or declares `en` / `en+ja`) previously received Japanese preset
  blocks, view blocks, and anchor starters; it now receives English. To keep
  the Japanese content, declare `language: ja` on the repo entry (for its
  preset block) or on the anchor entry (for the view block and anchor starter)
  in `.basou/manifest.yaml`. Blocks committed by earlier releases surface as an
  ordinary preset `update` plan on the next `basou project preset` / `derive`
  run when their language resolution changed (`basou project check` inspects
  wiring structure, not generated-region content, so it does not detect this).
  Rendered prose is presentation, not contract (see
  `docs/spec/compatibility.md`).

## 0.33.0 — 2026-07-13

### Added

- The generated views — `handoff.md`, `orientation.md`, `decisions.md`, and
  `basou report generate` — now localize their tool-generated chrome (section
  headings, labels, freshness-verdict prose) per workspace: the view language
  follows the manifest anchor repo's declared `language` ("the workspace speaks
  the anchor's language"). `language: ja` on the anchor (the `repos[]` entry
  whose `path` is `.`) renders the Japanese chrome exactly as before; `en`,
  `en+ja`, an undeclared language, or no roster render English (the new
  default). User data — decision titles, notes, labels, file paths — always
  passes through verbatim; only the chrome is localized, and there is no
  env-var / CLI-flag override (committed team artifacts speak the project's
  declared language, not the caller's). All view strings now live in a single
  `@basou/core` locale table (`viewStrings` / `resolveViewLanguage`, both
  exported), which also shrinks the language-lint E-5 allowlist from four
  renderers to that one module. The Codex context channel (`~/.codex/AGENTS.md`)
  follows automatically since it carries the orientation body.

### Changed

- **Default view language is now English.** A workspace that never declared a
  roster (or whose anchor has no `language`) previously rendered Japanese
  headings; it now renders English. To keep the Japanese chrome, declare
  `language: ja` on the anchor entry (`path: "."`) under `repos:` in
  `.basou/manifest.yaml`. Rendered prose is presentation, not contract
  (see `docs/spec/compatibility.md`).

- `basou view --check` now flags `redundant` portfolio entries — a registered
  `~/.basou/portfolio.yaml` path that resolves to the same planning master as
  another entry (its workspace view, or a member / source-root repo the master
  aggregates), which otherwise shows a duplicate card. Each entry resolves to a
  master identity (a `.basou`-owning master is its own; a storeless entry inherits
  any listed master whose `source_roots` / `workspace.view` claim its root), and
  entries grouped under one identity beyond the first are flagged. Redundancy is
  registry hygiene, not a `.basou`-write risk: the preflight reports it (non-zero
  exit) but does NOT gate a `--portfolio` start (only `footprint` / `overlap` do).
  The report reads `WARNING` when only redundant entries are present and `DANGER`
  when a footprint / overlap / unverifiable item is also found. The portfolio-config
  doc and the CLI spec now state that a portfolio entry is a planning master (the
  `.basou`-owning anchor), never its workspace view dir or a member repo it
  aggregates, fixing the two-meaning "workspace" ambiguity.

## 0.32.0 — 2026-07-07

### Added

- `basou project new --project-name <name>` — an explicit product name for a
  scaffolded project (matching `basou init --project-name`). When given it is
  written to `manifest.project.name` and becomes the default workspace-view stem
  (`../<name>-workspace`), so a project whose anchor is a `<product>-planning`-style
  repo can name its view after the product rather than the anchor directory.
  Validated as a simple name (letters, digits, `.`, `-`, `_`; no blanks or path
  separators) since it drives a filesystem path. Omitting `--project-name` is
  unchanged: the view still defaults to `../<anchor-dir>-workspace` and
  `project.name` is left unset (no product name is inferred from the anchor
  directory or the roster). `--view <path>` still overrides the full view path;
  when it does, the scaffold report notes that `--project-name` did not drive the
  view.
- Workspace view instruction files. The workspace view now gets its own
  generated `AGENTS.md`, treated as a second instruction target alongside the
  roster repos: `basou project preset` renders a view preset block (the
  aggregated roster table with visibility / language / instruction-ownership
  columns, commit and reading guidance, and a self-description naming its
  canonical `agents/<view>/AGENTS.md`) into the view's canonical at the anchor,
  and `basou project symlinks` wires the view's own AGENTS.md / CLAUDE.md /
  Copilot spokes into the view directory. Both run as part of
  `basou project derive`. The view-workspace stray-prune ownership model
  already excludes the view's own instruction symlinks, so `workspace --prune`
  never removes them. An empty roster is a whole no-op: the view is neither
  inspected nor written. The `ok` verdict of `preset` / `symlinks` now also
  covers the view target, so a pending view plan / conflict denies the clean
  "nothing to generate" claim.
- `basou project retrofit` — workspace-view auto-migration and an optional repo
  argument. A hand-written, markerless view canonical (the one class `preset`
  refuses to touch) is migrated by prepending the generated block while keeping
  the prose verbatim. The repo argument is now optional: the bare form
  (`basou project retrofit`) performs only that view migration, while a
  repo-argument run reports the pending migration without writing it — one
  invocation writes at most one target.
- `seedMarkers` (`@basou/core`): seed a `BASOU:GENERATED` marker region into a
  markerless markdown file by prepending the block and preserving the existing
  content verbatim (a leading UTF-8 BOM stays at the file head); a well-formed
  file is region-replaced and a malformed marker pair still throws.
- View↔repo canonical-name collision guard. When the view directory's basename
  equals a roster repo's resolved canonical name — both would own the same
  `agents/<name>/AGENTS.md` — nothing is written into the shared canonical:
  `preset` suppresses BOTH sides (the repo is surfaced as a `view`-flagged
  collision), `symlinks` skips the view spokes, and `retrofit` refuses the
  relocate (`view-collision`), each reporting the rename remedy.
- `--json` additions (additive; existing fields keep their shape):
  `project retrofit` results carry a `kind` discriminant (`"repo"` /
  `"view-only"`), and `preset` / `symlinks` / `retrofit` results carry the
  workspace-view outcome in a `view` field (absent when the roster is empty).
- Anchor instruction-file seed. `basou project derive` now seeds the project
  anchor's (the planning master's) own root `AGENTS.md` when it is absent — the
  one instruction file basou otherwise never generates (preset skips the anchor;
  its canonical lives at the anchor root, never under `agents/`). A greenfield
  project (`new` → declare → `derive`) previously ended up with no conventions
  doc for its planning master; this seeds a minimal, hand-maintainable starter
  (identity, commit-routing, per-repo AGENTS.md pointers, a pointer to the
  workspace view for the live roster, and `<!-- TODO -->` stubs for the facts
  basou cannot derive). It is **create-only**: written once via an exclusive
  `wx` write when the file is absent, and never rewritten or resynced (no
  `BASOU:GENERATED` markers) — the operator owns it thereafter. It runs as
  step 3/6 of `derive`; an existing anchor doc (or an empty roster) is a no-op.
  New `@basou/core` export: `renderAnchorStarter`.
- Anchor instruction-file spokes. `basou project symlinks` (and `derive`) now
  wire the anchor's OWN `CLAUDE.md` / Copilot spokes → its root `AGENTS.md`,
  once that AGENTS.md exists — the anchor was previously skipped entirely, so its
  planning master carried an AGENTS.md but no cross-tool spokes (unlike every
  other repo). The anchor is treated self-style: only the two spokes are wired
  (never an `AGENTS.md` hub link — its root AGENTS.md IS the canonical), the
  committed spokes are not gitignored (the anchor is private), and an un-seeded
  anchor (no root AGENTS.md yet) is left alone rather than reported missing. This
  completes the anchor's instruction-file topology so a basou-wired planning
  master matches the hub-and-spoke shape of every other repo.

## 0.31.0 — 2026-07-02

### Removed

- `project.repository_url` (manifest, pre-1.0-freeze cleanup). It was a
  write-once copy of git's `remote.origin.url` that nothing read and that
  drifted silently on an org move or rename — a second source of truth for a
  fact git already owns. The manifest holds only declarative intent; the remote
  is an observed git fact, derived live where it is actually needed (the
  portfolio view already does this). `basou init` no longer captures it; the
  `--repo-url` flag is kept as a **deprecated no-op** (accepted so the `0.x` CLI
  surface stays stable, warns that it is ignored, and is removed at `1.0`). The
  field is removed from the schema, but `ProjectSchema` stays loose, so a legacy
  value is not rejected on read — `writeManifest` strips it so any manifest
  rewrite self-heals.

### Added

- Compatibility and stability policy (`docs/spec/compatibility.md`). Documents
  the semver contract basou commits to at `1.0`: the three guaranteed surfaces
  (the `basou` CLI — including the `--json` output shapes of the commands that
  offer one — the `@basou/sdk` read API, and the `.basou/` on-disk format), the
  explicit exclusion of `@basou/core` from the guarantee, the decoupling of the
  on-disk format major from the product version and its forward-compatible gate,
  and the deprecated-no-op flag deprecation policy. Published before the freeze
  because the format gate cannot be retrofitted onto a frozen literal.
- Portfolio view — live repo links. The workspace overview now lists each
  declared roster repo with a clickable link to where it is hosted, derived
  live from the repo's local git config (`remote.origin.url`) at request time
  and normalized to a host-agnostic `https://` URL (GitHub / GitLab / self-
  hosted). Nothing is stored — the link tracks a GitHub-org move or rename with
  no manifest state and no drift — and reading local git config is not a network
  call (the browser only navigates when you click). A repo with no remote, or a
  URL that cannot be normalized, shows "local only" instead of a link.

### Changed

- `.basou` format version gate (pre-1.0-freeze). The on-disk `schema_version` /
  `basou_version` fields are now validated as a forward-compatible **format
  major** rather than the exact literal `0.1.0`: any `0.x.y` is accepted (a newer
  minor/patch parses, since the entity schemas are loose and preserve unknown
  fields), while a higher/unknown major (`1.x.y`+) is gated with an explicit
  "upgrade basou" error instead of a cryptic field-level parse failure. The
  format major is decoupled from the npm/product version — shipping product
  `1.0.0` does not bump the format major; it stays `0` until the format itself
  changes incompatibly. Defined before the semver-1.0 freeze because the gate
  behavior is itself part of the frozen format contract and cannot be
  retrofitted onto a frozen literal. The published JSON Schemas now carry a
  `pattern` (`^0\.\d+\.\d+$`) in place of the old `const`, so cross-language
  validators enforce the same major.

## 0.30.0 — 2026-07-01

### Added

- `basou run codex` — wrap the Codex CLI as a Basou-tracked session, the twin of
  `basou run claude-code`. Two grips beyond plain tracking: it injects
  `-c shell_environment_policy.inherit=all` so Codex's own tool calls can reach
  `basou` on PATH, and just before spawn it re-renders THIS workspace's
  orientation into the Codex context face (`~/.codex/AGENTS.md`) so the
  about-to-start interactive Codex auto-loads the current position even when the
  global channel last reflected a different workspace. The pre-spawn render is
  best-effort (a failure never blocks the launch) and surfaces the
  last-refreshed orientation without re-importing. The session is attributed to
  the new `codex-adapter` source kind.

- Codex context channel — `basou refresh` now renders the regenerated
  orientation into `~/.codex/AGENTS.md` (a marker-delimited `BASOU:ORIENTATION`
  block), the file Codex auto-loads at startup. Codex exposes no SessionStart
  hook, so this static channel is the only vendor-neutral way a "where am I"
  reaches an interactive Codex — the floor of the Codex adapter that lets basou
  steer more than just its maintainer's Claude Code. The orientation block is
  transient (it changes every refresh) and lives in its own marker pair, so it
  never disturbs a protocol block in the same file; the pre-basou original is
  backed up once to `~/.codex/AGENTS.md.basou-bak`. The render is best-effort: a
  channel failure never fails the refresh, and `--dry-run` writes nothing.

- `basou review record` — record that an adversarial / second-opinion review
  ran, from a JSON object piped on stdin (or `--file`). The in-loop agent runs
  the review with its own vendor-specific command, then pipes a description —
  required `reviewer` + `target`, plus optional `verdict` / `findings[]` /
  `blocked[]` — and basou writes one `review_recorded` event deterministically
  (no runtime LLM), the twin of `basou decision capture`. `blocked[]` (a
  spec-deviation / design-reversal the reviewer's finding was held back as) gives
  the adversarial-review protocol's "always report what you blocked" a durable
  trail home; an explicit empty `blocked: []` records that nothing was blocked.
  It is a self-report — basou records that a review happened, it does not verify
  the review executed. It is the signal source for the opt-in review gate below.

- `basou hook stop --require-review` — an opt-in review gate for the Stop hook,
  the twin of the capture reminder. Off by default; when enabled (register it via
  `basou hook install --require-review`), basou also reminds the agent when the
  session SHIPPED substantive code — a `git push` / `git merge` /
  `gh pr create|merge` after enough file edits — without recording a review
  (`basou review record`). The capture and review reminders compose into one Stop
  envelope, and `--block` (opt-in enforcement) applies to both. `hook status`
  reports which gates are active (`capture` vs `capture + review`). The default
  capture-only output is byte-identical.

### Internal

- Added the `codex-adapter` session-source kind to `SessionSourceKindSchema`
  (and the regenerated published JSON Schema) for live `basou run codex`
  sessions — distinct from the after-the-fact `codex-import`. Added
  `codexAdapterMetadata` / `resolveCodexCommand` to the core codex adapter, and
  generalized `runClaudeCode`'s lifecycle into a shared `runTrackedTool(args,
  options, ctx, adapter)` parametrized by per-tool seams (command resolver,
  source metadata, arg transform, pre-spawn hook); `runClaudeCode` / `runCodex`
  are thin wrappers. Claude-code behavior is preserved (its run tests are
  unchanged and pass).
- Added `ORIENTATION_START` / `ORIENTATION_END` markers to core and a shared
  `context-channel` lib (`syncMarkerBlock` / `removeMarkerBlock` /
  `assertNoMarkerLine`) that owns the symlink guard, append/replace, one-time
  backup, marker-line screen, and optimistic-concurrency recheck for managed
  marker blocks in foreign auto-load files. `basou protocol` now delegates its
  block mechanics to this helper: functional behavior is preserved (install /
  update / unchanged / dry-run / symlink / backup / concurrency all match), while
  the rare error and status messages are now shared and slightly more generic.
  The protocol channel and the new orientation channel share one code path — the
  vendor-neutral generalization of the protocol channel (Claude Code's
  SessionStart hook is just its dynamic, Claude-specific counterpart).
- Added the `review_recorded` event variant to the event schema (and its
  regenerated published JSON Schema), plus a deterministic writer in core
  (`parseReviewRecordInput` / `buildReviewRecordedEvent`).
- `evaluateStopHook` now also computes a review-gate verdict (`ReviewGateResult`)
  in the same transcript pass — detecting ship acts and `basou review record`,
  independently of the capture verdict. Ship detection is hyphen-safe (the
  read-only `git merge-base` / `merge-tree` are not mistaken for `git merge`) and
  excludes a dry-run push (`--dry-run` / `-n`).

## 0.29.0 — 2026-06-30

### Added

- `basou hook install` / `hook uninstall` / `hook status` — register, remove, and
  inspect the Stop-hook capture reminder in `~/.claude/settings.json` instead of
  hand-editing it. `install` is idempotent (it upgrades an existing entry in
  place rather than duplicating), writes the node-path form so a shell alias is
  not required, preserves all other settings and hooks, and keeps a one-time
  backup. It registers the CLI's own resolved entry, so the same command works
  whether basou runs from an npm install or a source build.
- `basou hook stop --block` — an opt-in enforcement tier for the capture
  reminder. By default the Stop hook stays non-blocking (advisory); with
  `--block` (register it via `basou hook install --block`) a warranted reminder
  is returned as a blocking `decision:"block"`, holding the agent in-turn to act
  on it, bounded to a single turn by the loop guard. The default advisory output
  is unchanged.

### Internal

- Added a per-package coverage gate (`pnpm test:coverage`, wired into the CI
  quality scan as `Test + coverage gate`). Each package's `vitest.config.ts`
  carries a ratchet floor — the measured baseline rounded down ~a point to
  absorb cross-runner noise, not an aspirational target — and coverage falling
  below it fails CI. The shared measurement policy (v8 provider, whole-`src`
  denominator via `all`) lives in `vitest.coverage.ts`, so each package
  declares only its own floor. Floors only ever move up: raise them in the same
  PR when coverage improves; they are never lowered to make a red build pass.
  No runtime behavior change.

## 0.28.0 — 2026-06-27

### Added

- Per-repo `instructions: hub | self` on a manifest `repos` entry — an additive
  instruction-source axis, independent of `visibility` / `language` / `publishes`.
  `hub` (the default when absent, so existing rosters are unchanged) is basou's
  native hub-and-spoke topology: the canonical `AGENTS.md` lives in the project
  anchor (`agents/<repo>/AGENTS.md`) and each repo carries gitignored symlinks to
  it. `self` is the opt-in for a repo that owns its instructions in its own git
  history: the canonical `AGENTS.md` is a regular, committed file in the repo, with
  `CLAUDE.md` / Copilot as committed spoke symlinks to it. For a `self` repo the
  `project` generators adapt — `symlinks` wires only the spokes (never the
  `AGENTS.md` hub link, and reports `selfAgentsMissing` until the repo authors its
  `AGENTS.md`); `gitignore` never ignores its shared instruction files; `preset`
  is hands-off (it never writes the repo's `AGENTS.md`); `wiring` treats its
  committed instruction files as intentional (never a privacy risk); and
  `retrofit` refuses it (the `AGENTS.md` stays in the repo). `check`, `derive`,
  and capture are unchanged.

## 0.27.0 — 2026-06-27

### Added

- `basou project retrofit <repo>` — fold an existing repo's hand-authored
  `AGENTS.md` into the project topology. It moves the repo's regular-file
  `AGENTS.md` to the anchor canonical (`agents/<repo>/AGENTS.md`) and replaces it
  with a symlink, so the prose lives at the single source of truth. Dry-run by
  default; `--apply` relocates. The onboarding counterpart to `new` for a repo
  that already carries its own `AGENTS.md` — run it before `basou project
  derive`, which then adds the preset block, the `CLAUDE.md` / Copilot spokes,
  and the `.gitignore`. Non-destructive: it refuses when the destination
  canonical already exists (never clobbering it) and skips a repo whose
  `AGENTS.md` is already a symlink or absent; the anchor is refused.

## 0.26.0 — 2026-06-26

### Added

- `basou project new [repos…]` — the greenfield entry point for standing up a
  new multi-repo project from a declaration. At the anchor git repository it
  scaffolds `.basou/` and seeds the manifest with a candidate `repos` roster
  (the anchor plus any given repos, which must already be git repositories) and
  a `workspace.view` placeholder; `source_roots` are derived (roster + view).
  Dry-run by default; `--apply` writes. Supports `--view` / `--no-view` /
  `--force` / `--local-only`. The declaration lives in the manifest's own
  vocabulary, so the same shape drives both bootstrap and maintenance.
- `basou project derive` — materialize a project's full wiring from the declared
  manifest: sync `source_roots`, generate each repo's preset canonical and
  instruction-file symlinks, the workspace view, and each public repo's
  `.gitignore`, in dependency order. Dry-run by default; `--apply` writes.
  Re-runnable (idempotent) — the greenfield counterpart to `new` and a one-shot
  maintenance pass.
- `basou project teardown <repo>` — remove the basou-generated wiring for one
  repo (its instruction symlinks, `.gitignore` patterns, workspace-view symlink,
  and the generated block in the anchor's canonical). Dry-run by default (a
  classified removable / foreign / blocked plan); `--apply` removes only the
  verified-basou artifacts, re-checking each just before it acts. The
  destructive counterpart to `archive`; the anchor is refused and removal is not
  reversible.

### Changed

- The `project` and `review-gaps` command output is now **English**, matching
  basou's English-only public-surface convention. Report output (`orient`,
  handoff, decisions) is unchanged. Command behavior is unchanged and `--json`
  output is byte-identical.

### Internal

- Added a language lint (`pnpm lint:lang`, wired into CI) that fails on Japanese
  in `packages/*/src` (excluding tests) outside a small allowlist of report
  renderers — guarding the English-only convention that the formatter cannot
  detect.

## 0.25.0 — 2026-06-25

### Fixed

- The `basou hook stop` Stop-hook no longer falsely nudges a session that
  recorded its intent through the CLI's **node path** —
  `node …/cli/dist/index.js decision capture|record|note` — instead of the
  `basou` alias. That node-path form is how a non-interactive context (the hook
  itself, an agent's Bash) invokes the CLI when `basou` is a shell alias not on
  PATH, the same form the documented SessionStart hook uses; the capture-verb
  detection missed it and nagged a session that had in fact captured. Detection
  now recognizes both forms, the node arm anchored to the `cli/dist/index.js`
  tail (shared by the source build and the `@basou/cli` npm install) so an
  unrelated `node …/index.js` is not mistaken for a capture.

### Changed

- The CLI's top-line description (`basou --help`) now reads **"A harness for
  steering AI coding agents"**, replacing the earlier "provenance layer"
  framing so the declarative-workspace and orientation foundations are visible.
  The README is updated to match and its version badge is now a dynamic npm
  badge.

### Internal

- Added a read-side performance budget: a synthetic-store benchmark (opt-in via
  `BASOU_PERF=1`) plus an always-on scaling-regression guard, establishing that
  `orient` / `decisions` / `handoff` render near-linearly with store size. No
  shipped runtime change.

## 0.24.0 — 2026-06-25

### Changed

- The `basou hook stop` Stop-hook nudge now uses a **content-aware trigger** instead
  of a raw command+edit count. A session reads as substantive — and so worth a
  capture nudge — only when it did decision-worthy work: enough **file edits**
  (`--min-edits`, default 2) or a **free-form AskUserQuestion answer** (a reply
  matching no offered option — an uncaptured conversational decision). Read-only
  Bash (`ls` / `grep` / `git status`) no longer counts, so pure exploration
  sessions are left alone (the false-fire the old count caused). The `--min-actions`
  flag is renamed `--min-edits` to reflect that it gates file edits. The reminder
  stays non-blocking (enforcement strength is unchanged). The AskUserQuestion
  option-matching rule is now shared with the importer so the set it auto-derives
  and the set the hook treats as uncaptured stay exact complements.
- `basou orient`'s freshness gate no longer fires an unsatisfiable 「必ず `basou refresh`」
  for the **live session you are in**. A merely *grown* (`更新`) session — which the
  active session always is, since its transcript advances past the last import —
  now renders a **non-imperative** verdict that still offers `basou refresh` (a grown
  *finished* session is real, refresh-clearable backlog) but explains the live-session
  residual is normal, and shows **no top banner** — instead of the imperative that a
  refresh could never satisfy (the learned-helplessness dbp_wp reported). The assertive
  「古いです…必ず refresh」 is reserved for genuinely **never-imported** (`新規`) sessions,
  which a refresh will actually clear. Separately, the unverifiable-source wording now points only at
  `basou refresh --force` and names `basou verify` as a *separate* integrity axis
  (a clean verify does not mean there is nothing to import), resolving the apparent
  contradiction with the header's `suspect 0`. (dbp_wp dogfeedback.)

## 0.23.0 — 2026-06-24

### Added

- `basou orient --refresh` imports every adapter first (writing provenance), then
  renders a guaranteed-fresh position — a one-command way for a SessionStart hook
  to close the freshness gate. Bare `basou orient` stays **read-only** (it never
  imports; the dry-run probe only reports staleness), preserving the invariant
  that a plain orient never mutates the store.

### Changed

- When `basou orient` has **confirmed** staleness (the probe counted uncaptured /
  grown native sessions), the warning is now asserted, not hedged: 「古いです（未取り込み N 件）—
  着手前に必ず `basou refresh`」instead of 「古いかもしれません」. basou knows there is
  uncaptured work, so it states it plainly with an imperative remediation rather
  than understating the urgency. The genuinely-uncertain cases keep their hedged
  wording (an un-re-importable grown session: 「最新か確認できません」; an unrun probe:
  「最新か確認するには…」).

## 0.22.0 — 2026-06-24

### Added

- `basou orient` now includes a **「最近の流れ」 (recent direction)** section: the
  last 5 non-archived sessions, newest first, each condensed to the decision
  titles and next-step notes it recorded (voided decisions filtered out). This
  surfaces the *arc* of recent intent rather than only the single latest
  decision/note — the read-side safety net for the intent-leak gap. When a
  session recorded neither a decision nor a note, its top changed files stand in
  as the activity signal, so the recent trajectory stays visible even when
  explicit capture was missed. Deterministic and read-only (no LLM); ties on
  session boundary break by session id so the arc never depends on on-disk order.

## 0.21.0 — 2026-06-24

### Added

- `basou orient` now surfaces a concise **staleness banner at the top** of the
  output (right after the header) whenever there is uncaptured or un-re-importable
  native work — not only in the "これは最新か" verdict at the very bottom. A reader
  grounding top-down now meets "⚠️ 古いかもしれません … 着手前に `basou refresh`"
  before the direction / next-step sections, instead of starting work above the
  warning. The banner shows only for actionable-stale states; the full verdict
  still renders at the bottom.

### Fixed

- `basou task` subcommands now resolve the workspace the same view-aware way as
  `orient` / `note` / `decision` / `refresh`: from a non-git workspace-view
  directory they redirect to the linked planning repo (or portfolio master)
  instead of failing with "Not a git repository". A genuinely non-git, non-view
  directory still gets the same git-init hint.
- `basou note` now refuses a body that is exactly a single subcommand-like word
  (`list`, `ls`, `show`, `add`, …) with a hint, instead of silently recording it
  as a note. `basou note` takes the note text positionally and has no
  subcommands, so `basou note list` previously created a note whose body was
  "list" — which then surfaced as orientation's next step. Multi-word bodies, or
  those words inside a phrase, are unaffected.
- `AskUserQuestion` answers are now derived into a `decision_recorded` only when
  the answer is a **confirmed selection of an offered option** (it matches an
  option label the question presented). A free-text "Other" reply — a
  counter-question, guidance, or other meta answer — matches no offered option
  and is no longer recorded as a decision. Previously every answer became a
  decision, so a meta reply could land in `decisions.md` and even surface as
  orientation's "直近の判断" (latest decision), misrepresenting the current
  direction on resume. A genuine free-text choice can still be recorded
  explicitly with `basou decision capture`. Existing noisy decisions clear on the
  next `basou refresh --force` re-import.

## 0.20.0 — 2026-06-24

### Added

- `basou hook stop` — a Claude Code **Stop-hook** that nudges the agent to
  capture a session's intent before the turn ends. It reads the Stop hook JSON
  payload on stdin and, when a session did substantive work (≥ 5 commands +
  file edits by default, tunable with `--min-actions`) but ran no capture verb
  (`basou decision capture` / `decision record` / `note`), emits a non-blocking
  `hookSpecificOutput.additionalContext` reminder pointing at the capture
  commands. It is **advisory, not coercive**: the reminder lets the model act or
  stop and never blocks; the `stop_hook_active` flag is honored so it can never
  loop; and it is **fail-open** — any error (missing/unreadable transcript,
  malformed stdin) results in no output and a clean exit, so a hook failure can
  never disrupt a session. Install by adding `basou hook stop` as a `Stop` hook
  in `~/.claude/settings.json` (see `basou hook stop --help`). This is the
  write-side companion to the v0.19.0 track-level decisions: where tracks make a
  captured intent resurface, the Stop-hook makes the capture itself more likely
  to happen, closing the "capture never fired" gap that buried intent between
  sessions.

## 0.19.0 — 2026-06-24

### Added

- Decisions can now be recorded as a **track** — a strategic, unfinished
  direction (the next essential thing to build, and *why*) — with
  `basou decision record --track` or a `"kind": "track"` field on a
  `basou decision capture` item. Unlike a point-in-time decision (only ever
  surfaced as the single latest one), an open track resurfaces in the
  "どこへ向かう" / 未完トラック section of `basou orient` and `basou handoff`
  **every session until it is explicitly closed** with `basou decision void`
  (or superseded). This is the intent-continuity layer: a direction agreed in
  conversation no longer sinks into the flat decision list and fails to carry to
  the next session. `decisions.md` marks tracks `[TRACK]`; the rationale (the
  why) rides alongside the title wherever a track is surfaced. Additive and
  backward-compatible — a decision with no `kind` is a plain decision, and all
  pre-existing `decision_recorded` events round-trip unchanged.

## 0.18.0 — 2026-06-24

### Added

- `basou decision void <decision_id> [--reason <text>] [--superseded-by <id>]`
  marks a recorded decision no longer in force. Append-only: a new
  `decision_voided` event is recorded; the original `decision_recorded` line is
  never mutated. The void is then reflected everywhere a decision surfaces:
  `decisions.md` renders it struck-through with its reason (and the superseding
  decision, if any); `basou orient` and `basou handoff` skip it when choosing
  the latest direction; and `basou report` annotates it `(voided)`. So a
  decision that was wrong or recorded against the wrong project is structurally
  correctable instead of needing a free-text correction note. The target must
  exist (a typo'd id fails loudly).
- `basou decision capture` / `basou decision record` now warn (read-only,
  advisory) when a decision's `linked_files` resolve OUTSIDE the project's
  declared `import.source_roots` — the write-side companion to the v0.17.0
  cross-project surfacing, so a decision captured from a session that wandered
  into another repo is flagged before it is recorded against the wrong
  project's master. Gated to a declared `source_roots` list (a multi-repo
  workspace); warn-only (capture is agent-facing and must not be blocked).
  Relative links resolve against the invocation cwd; the agent's own tooling
  dirs are exempt. `basou note` is not covered — it carries no `linked_files`.

## 0.17.0 — 2026-06-23

### Added

- Cross-project boundary surfacing (read-only, advisory). A Claude Code / Codex
  session is attributed to a project by its recorded cwd, but it can still edit
  files outside the project's declared `import.source_roots` (e.g. an unrelated
  sibling repo). Those paths used to surface unmarked in `basou orient`'s recent
  files and could mislead a resuming agent into continuing another project's
  work. Now, for a workspace that declares `source_roots`:
  - `basou orient` flags the latest local session's recent files that resolve
    outside the source roots with a `⚠ … source_roots 外` advisory line.
  - `basou import` (and `basou refresh`) warns on stderr when an imported
    session edited files outside the source roots.

  Classification is realpath-aware (a file reached through a workspace-view
  symlink is not mis-flagged) and biased against false alarms (an unresolvable
  path stays in-root); the agent's own tooling dirs (`~/.claude`, `~/.codex`,
  `~/.basou`) are treated as in-root so routine plan / memory edits are not
  flagged. No event schema or write-behavior changes — the trail is unchanged.

## 0.16.0 — 2026-06-23

### Added

- `basou orient` can now merge sessions from other hosts' trail stores listed in
  `~/.basou/hosts.yaml`, giving a unified current-position view across machines
  (a laptop plus SSH-host / Remote-SSH boxes, where Claude Code runs remotely
  and its transcripts never reach the laptop). Each registry entry is a LOCAL
  path — an SSHFS mount or an rsync / Syncthing mirror of another host's
  `.basou`, kept in sync by your own tooling over the SSH you already use; basou
  itself performs no network I/O (it owns the merge, not the transport). Merged
  sessions are attributed to their host (an ` @host` suffix on the latest
  session / decision / next-step / suspect lines, and a `> hosts:` banner),
  de-duped by session id then source-namespaced external id; the freshness
  verdict is scoped to the local host, since a remote host's freshness is only
  knowable by running `basou refresh` there. With no `~/.basou/hosts.yaml`,
  behaviour is byte-identical to before. Handoff, decisions, `basou view`, and
  the `refresh`-written `orientation.md` remain local-only for now.

## 0.15.0 — 2026-06-23

### Added

- `basou protocol` (sync / list / unsync) — a managed standing-protocol channel.
  It renders operator-declared protocols from `~/.basou/protocols.yaml` into a
  marker-delimited block (`BASOU:PROTOCOLS`) inside the user-global
  `~/.claude/CLAUDE.md`, which Claude Code auto-loads every session. Only the
  bytes between the markers are ever touched; the rest of the file is preserved
  (durable temp+rename write, symlink guard, optimistic compare-and-set
  recheck). This is the standing-protocol foundation for systematically
  reminding the in-loop agent to capture conversational decisions and next-steps
  at session end — declaring the protocol that a later enforcement hook can
  build on.

### Fixed

- A portfolio *member* repo — itself a git repo but holding no `.basou` store
  because its trail aggregates into a separate planning master (declared via the
  master's `import.source_roots`) — no longer fails with "Workspace not
  initialized" when running `orient` / `refresh` / `note` / `decision capture` /
  `project*` / `review-gaps` / `session` (or the SessionStart orient hook) from
  inside it. When a resolved git repo owns no store, command resolution now
  reverse-looks-up the portfolio registry (`~/.basou/portfolio.yaml`): a single
  master whose realpath-resolved `source_roots` claim the repo redirects to it
  (mirroring the view-symlink fallback), two or more distinct masters raise an
  ambiguity error, and none preserves the original message. Claimants are
  de-duped by canonical root so a master registered under an alias spelling does
  not become a false ambiguity, and a present-but-malformed registry is surfaced
  on stderr rather than silently swallowed. Normal repos and view directories
  short-circuit on the store probe and pay nothing.

## 0.14.1 — 2026-06-23

### Changed

- Resume coherence: orientation and handoff no longer present a *stale* recorded
  decision as the current direction. When captured activity continued well past
  the latest decision, the forward section asks you to confirm the continuation
  point and demotes the decision to a labelled reference instead of inferring
  direction from it; `handoff.md` now carries the same staleness caveat on its
  `直近の判断` (it previously had none). This closes a resume failure where an
  agent treated an already-resolved "open question" as the next task.
- `最終 session` now represents the most recent *substantive* session (one that
  touched files) rather than a bare resume/refresh session (e.g. 1 command, 0
  files) that merely happens to be newest, in both orientation and handoff.
- Orientation and handoff now flag when the latest recorded decision comes from a
  different session than `最終 session`, so the "latest" pointers do not silently
  disagree.

## 0.14.0 — 2026-06-22

### Added

- `basou decision capture` — record a batch of decisions from a JSON array on
  stdin (or `--file`). The auto-derived decision signal is narrow (Claude Code
  derives one only from `AskUserQuestion`; Codex derives none), so a session's
  real conversational decisions — and their rationale, alternatives, and
  rejected reasons — are otherwise lost. This command lets the in-loop agent,
  which still has the conversation in context, extract those decisions and pipe
  them in; basou writes them deterministically (it runs no LLM itself) into one
  ad-hoc session timestamped now, so orientation surfaces them as the latest
  decisions. Validation errors name the offending array index and field
  (e.g. `decision[2].title must be a non-empty string`) so the agent can
  self-correct. `--dry-run` previews without writing; `--json` emits a
  structured summary. Like `orient` / `refresh` / `note`, it is view-aware and
  resolves a workspace-view directory to its planning repo.

### Changed

- Orientation and `basou refresh` now point at `basou decision capture` when a
  decision is stale or none were auto-recorded, so the surface that detects the
  why-capture gap also names the way to close it.
- `basou decision record` now rejects a whitespace-only `--title` / `--rationale`
  / `--rejected-reason` / `--alternative` / `--linked-file` and a malformed
  `--linked-event` id up front (previously a malformed id was accepted here and
  only failed later inside the event-schema write with a generic error). This
  hardening is shared with the new `basou decision capture`.

## 0.13.1 — 2026-06-22

### Fixed

- `basou import claude-code` / `basou refresh` now locate Claude Code
  transcripts using Claude's full per-project directory encoding — every
  non-alphanumeric path character maps to `-`, not just `/`. A workspace whose
  path contains `_` (or `.` / space), e.g. `.../spectrum_chisel-workspace`, was
  looked up under an underscore-preserving directory name, missed, and silently
  skipped as "no source logs"; its sessions are now discovered. Each transcript
  is additionally attributed by its own recorded `cwd` and skipped when it does
  not belong to a requested project, so the lossy directory encoding cannot
  import a colliding sibling project's transcripts under the wrong project.

## 0.13.0 — 2026-06-22

### Added

- `basou review-gaps` — a read-only check that surfaces commits with no bound
  cross-model review, so a declared "review before commit" protocol can be seen
  to hold rather than silently eroding. Review-gap repos are bound by `realpath`
  (not a workspace-view directory name) and require a git repo root, so a
  worktree / view does not mis-bind or false-clear.
- `basou project` — a declarative workspace toolkit. The project is a list of
  repos and each repo's `source` (visibility / language); symlinks, source
  roots, views, and `.gitignore` lines are derived from that manifest rather
  than hand-maintained. Subcommands (read-only inspectors first, generators
  behind `--apply` with a dry-run default): `check` (declared roster vs
  `source_roots` drift), `sync` (reconcile `source_roots` to the roster),
  `adopt` (bootstrap the roster from existing `source_roots`), `wiring`
  (inspect agent instruction-file wiring), `gitignore` (exclude instruction
  files in public repos), `symlinks` (generate instruction-file symlinks),
  `workspace` (generate the workspace view; `--prune` removes stray view
  symlinks), `preset` (generate the canonical instruction-file preset block),
  `archive` (fold a repo out of the roster), and `rename` (re-path a repo).
- `basou note "<text>"` — record a free-text next step. It creates an ad-hoc
  session by default (so it works even though imported sessions are not
  attachable); `--session` attaches to an existing attachable session. The
  `note_added` event gains an optional `kind`; `basou note` sets
  `kind: "next_step"` to mark a deliberate resume hint, and orientation surfaces
  only the latest such note as the recorded starting point — a plain
  `basou session note` annotation is never mislabeled as the next step.

### Changed

- `basou orient` now anchors the latest decision to captured activity: the
  decision line carries its relative age, and a note is appended when captured
  activity continued past the latest recorded decision, so a mid-session
  decision is not presented as the current direction. The forward section
  surfaces the latest recorded next-step note ahead of planned tasks (with the
  same staleness caveat). `OrientationSummary.freshness` gains `latestActivityAt`.
- Session labels for a session that spans a day boundary render as a
  `start..end` date range instead of only the start day, so late-finishing work
  is not buried under the older date.
- `basou session` commands resolve the repository with the workspace-view
  fallback (matching `orient` / `refresh`), so they no longer fail with "Not a
  git repository" when run from a git-untracked view directory.
- `basou refresh` surfaces a decisions=0 gap when there is captured work and
  nudges recording decisions manually, instead of printing a success-looking
  `regenerated (0)`.
- The manifest parser preserves unknown top-level fields (a loose schema) and
  surfaces them on read/write commands, so a field written by a newer basou is
  not silently dropped.
- Project commands share one lexical relative-path normalizer.

### Fixed

- `basou orient`'s freshness verdict no longer over-claims completeness: it
  states exactly what it checks (uncaptured native sessions + suspect sessions)
  and notes what it does not detect (plan/impl drift, unrecorded decisions),
  rather than implying a clean bill of health.

## 0.12.0 — 2026-06-20

### Added

- `basou orient` — a read-first "current position" command for a supervisor who
  delegated execution to AI agents. It answers four orientation questions (where
  am I now / what is in flight / where am I heading / is this current) and leads
  with structured facts an LLM cannot reliably derive from raw transcripts: the
  pending-approval list (risk / action / reason, not just a count), suspect
  sessions, in-flight task linkage, and capture freshness / coverage. It prints
  to stdout by default and also writes `.basou/orientation.md` — a transient,
  gitignored, markerless snapshot overwritten whole on each run; `--quiet` writes
  the file only. `basou orient` runs no import, so the freshness section reflects
  already-captured state (run `basou refresh` to re-import). `basou refresh` now
  regenerates `.basou/orientation.md` alongside handoff and decisions.
- `@basou/core` exposes `summarizeOrientation()` returning a serializable
  `OrientationSummary` — the structured facts behind orientation (latest
  session, latest decision, in-flight tasks with linkage, the pending-approval
  list with risk/reason, suspect sessions, and capture freshness / source
  breakdown). `renderOrientation` now formats this summary, so its markdown is
  unchanged; programmatic consumers read the facts without parsing prose. The
  summary carries no work-stats and no per-agent / productivity / utilization
  metrics — orientation shows product state, not surveillance.
- `basou view --portfolio` (and ad-hoc `basou view --workspace <path>`) — a
  multi-workspace portfolio: the cross-repo generalization of `basou orient`. A
  single owner sees the current position of several workspaces (separate repos)
  on one localhost screen and drills into any one. `--portfolio` reads
  `~/.basou/portfolio.yaml` (local GUI config, not trail data; absolute paths);
  `--workspace` is ad-hoc and resolved against the cwd; a missing / uninitialized
  path shows as a degraded card. New endpoints `GET /api/portfolio` (aggregate
  cards) and `/api/ws/<key>/*` (workspace-scoped) are additive — the flat
  `/api/*` routes and single-mode behavior are unchanged. Aggregation is
  read-only (no import on load; stale capture shown as stale), cards carry
  structured facts only (no work-stats / productivity metrics), and the server
  stays localhost-only and unauthenticated. Monitored repos are never written
  to (capture is import-based, from the agents' own logs).
- `basou view --check` — a read-only safety preflight for portfolio mode. For
  each workspace it derives the monitored repos (its `import.source_roots` other
  than the workspace itself) and verifies none carries a `.basou/` footprint
  (filesystem + `git ls-files`) and that no workspace's `.basou/` would land
  inside a monitored repo, then prints a report and exits non-zero on any
  finding. `basou view --portfolio` runs this preflight on start and aborts
  before binding the port if it finds danger (override with
  `--skip-safety-check`), so an irreversible footprint in an NDA / private repo
  is caught up front.
- `basou init --local-only` — write a single `.basou/` full-exclude `.gitignore`
  block instead of the default ignore+commit block, so the trail is kept out of
  version control (personal/local state, regenerable by re-importing). The
  default is unchanged; the flag is opt-in. The `.gitignore` append is now
  idempotent against a standalone `.basou/` line as well as the `# Basou`
  marker, so it no longer double-appends on a repo that already excludes
  `.basou/`.
- `basou refresh --portfolio` — refresh every workspace listed in
  `~/.basou/portfolio.yaml` in one invocation (best-effort: a failing workspace
  is reported and skipped, the rest continue, and the process exits non-zero if
  any failed). The `basou view --portfolio` cards gain a read-only staleness
  badge — the uncaptured / grown / unverifiable native sessions a real refresh
  would pick up — so an out-of-date capture is visible instead of silently
  stale. The probe writes nothing.
- `basou orient` gains a plain one-line "is this current" verdict (current /
  maybe-stale / cannot-confirm) driven by a read-only dry-run staleness probe,
  with the raw freshness telemetry moved under `--verbose`. A grown source that
  cannot be re-imported safely (broken prior hash chain, unreadable prior
  events, or a non-append change) is surfaced as "cannot confirm" pointing at
  `basou verify` / `basou refresh --force`, never as a false "current".
- `basou orient` / `basou refresh` now run from an agents-workspace "view"
  directory (a git-untracked dir that symlinks its planning repo): they resolve
  to the single linked sibling repo whose git toplevel holds a `.basou/` store,
  or report an ambiguity error naming the candidates. A git failure other than a
  genuine "not a git repository" (e.g. a corrupt repo) surfaces as an error
  rather than triggering the view fallback.

## 0.11.0 — 2026-06-12

### Added

- `basou report generate` — a neutral, point-in-time **work report**: a
  human-readable export explaining the work captured in a workspace (volume and
  active time, decisions, approvals, tasks, changed files, and per-session
  integrity verdicts). It composes the existing read primitives only and
  introduces no new persisted schema. Markdown to stdout by default; `--out
  <path>` writes a file (confirmation on stderr); `--json` emits a curated,
  pipe-safe structured shape; `--title <text>` sets a subject line. A successful
  render always exits 0 — integrity verdicts inside it are informational and
  never fail the command (unlike `basou verify`). The report is an
  "explain your own work" export, not an audit or billing product: the word
  "billable" never appears and the integrity section states internal hash-chain
  consistency only, not a third-party cryptographic proof.
- `@basou/sdk` exposes `Workspace.renderReport(options?)` (returning the report
  markdown), alongside the existing `renderHandoff` / `renderDecisions`
  (`BASOU_SDK_VERSION` → `0.3.0`).

## 0.10.0 — 2026-06-12

### Changed

- **Live event logs are now tamper-evident.** Sessions written through the
  append path — `basou exec` / `run`, ad-hoc `decision` / `note` / `task`, and
  the attach and approval-resolution paths — now hash-chain their
  `events.jsonl` like imported logs do. Each append derives its `prev_hash`
  from the real on-disk tail under a short-lived session lock, and the
  `integrity` head anchor is stamped once, at the terminal-status finalize.
  Sessions created before this change keep their plain unchained logs (never
  half-chained) and still verify as `unchained`. No schema-version bump — the
  `prev_hash` and `integrity` fields already existed.

### Added

- `basou verify` gains the `in_progress` verdict for a still-live (non-terminal)
  session: its internal chain is fully verified while the legitimately growing
  tail and not-yet-written anchor are forgiven (exit 0). A crashed live append
  (an unterminated final line) is benign on a live session and abandons it; a
  later append refuses rather than corrupting the chain.

### Notes

- `verify` stays read-only and lock-free; it re-snapshots once before returning
  a strict `anchor_mismatch`, so verifying a session that is being finalized
  concurrently is not mistaken for tampering.
- Resolving an approval now holds the session lock across the duplicate-check
  fence and the resolution append, closing a pre-existing double-resolution
  race in addition to chaining the resolution line. It also refuses a session
  that is not active (any non-attachable status, not just `imported`), matching
  every other attach path, so a resolution line is never chained onto a
  finalized log.

## 0.9.0 — 2026-06-11

### Added

- **Tamper-evident imported event logs.** `events.jsonl` written by the import
  paths (`basou import`, `basou refresh`, in-place re-import of a grown
  source) now carries a per-line hash chain: each event records `prev_hash`,
  the sha-256 of the previous line's written bytes, with a session-bound
  genesis hash on the first line. `session.yaml` gains an `integrity` head
  anchor (`head_hash` + `event_count`) so tail truncation is detected
  independently. Both fields are additive optional — no schema-version bump;
  existing sessions are unaffected until their next re-import.
- `basou verify [--session <id>] [--all] [--json]` — read-only integrity
  checker. Reports `verified` / `unchained` / `empty` / `incomplete` /
  `tampered` per session and exits non-zero only when something is
  `tampered`. Live / ad-hoc and pre-feature sessions are `unchained`
  (informational).
- The in-place re-import refuses to rebuild a session whose prior chain fails
  verification (skip reason `prior_chain_broken`), so a broken chain cannot be
  laundered into a freshly valid one. `--force` remains the explicit override.
- `basou session rechain (--session <id> | --all) [--dry-run] [--json]` — migrate
  imported sessions created **before** chaining existed: adds the hash chain
  and head anchor **in place**, preserving event ids, order, field sets and
  key order exactly (each original line is re-emitted with only `prev_hash`
  appended), so cross-session references survive — unlike a `--force`
  re-import. Only `imported` sessions are eligible; a `tampered` log is
  refused (no laundering), and any line that cannot be preserved byte-exactly
  skips the session untouched. Rechaining asserts tamper-evidence from now
  on; it does not retroactively prove the prior history.

### Notes

- The chain is **non-cryptographic** tamper-evidence, not a signature: an
  attacker rewriting both `events.jsonl` and `session.yaml` consistently is
  not detected. It raises the bar from "edit one line" to "recompute and
  rewrite two coordinated files". Signing / external anchoring is a possible
  follow-up.
- v1 scope is import-only: live `exec` / `run` / ad-hoc sessions stay
  unchained for now; chaining the live append path is a planned follow-up.

## 0.8.0 — 2026-06-10

### Changed

- Import now keeps an already-imported source **current** instead of skipping it
  unconditionally. When a native log has **grown** since it was imported (an
  append-only transcript the AI resumed), `basou import` / `basou refresh` /
  `basou refresh --watch` re-import it **in place**: the Basou session id is
  preserved, the adapter's events are re-derived, and any human-authored or
  other-source events are kept and merged back in chronological order. Prior
  derived event ids are reused for unchanged derivations, so cross-session
  references (a decision's `linked_events`) stay valid across the re-import.
  Previously a grown source stayed stale until a global `basou refresh --force`.

### Added

- `session.source.source_size_bytes` — the byte size of the source native log at
  import time (additive optional field; no schema-version bump). It is the
  baseline that detects a grown source for in-place re-import.

### Notes

- Change detection is by source byte size: a source that **shrank** (truncated /
  rotated) is not auto-replaced (use `--force`), and a rewrite that leaves the
  size unchanged is not detected. Sessions imported before `source_size_bytes`
  existed carry no baseline and are left untouched until the next `--force`. An
  external id mapped to more than one session (anomalous) is skipped for in-place
  re-import rather than replaced. `--force` is unchanged (full delete + recreate
  under a fresh id).

## 0.7.0 — 2026-06-08

### Added

- `basou refresh --watch [--interval <seconds>]` — keep the workspace current
  automatically instead of re-running `basou refresh` by hand. It does one
  catch-up refresh on start, then polls the native-log stores (`~/.codex/sessions`,
  `~/.claude/projects`) and re-imports + regenerates only when they have settled
  (unchanged since the previous poll, so no session is captured mid-write) AND
  changed since the last import. Handoff / decisions are regenerated only when
  something was actually imported, so unrelated AI work elsewhere never rewrites
  this workspace's files. Polling (default 30s, min 5s) is dependency-free and
  cross-platform; latency is the interval, not real-time. Ctrl-C / SIGTERM stops
  after the in-flight cycle. `--watch` cannot be combined with `--dry-run`,
  `--json`, or `--force`. Because import is idempotent, a session that was
  already imported is not re-imported in watch mode — so a session still active
  when the watcher starts (caught by the start-up catch-up) or one that resumes
  after it settled is captured only up to that point; run `basou refresh --force`
  to rebuild those from the latest logs.
- Multi-root capture — one `.basou/` workspace can now aggregate the native
  logs of several sibling repositories. This matters when a single logical
  project spans multiple checkouts (e.g. an implementation repo, a planning
  repo, and a shared agent working directory): the AI's sessions are recorded
  under whichever directory it ran in, but the provenance belongs to one
  workspace. Two ways to drive it, applied symmetrically to both the
  `claude-code` and `codex` importers (and to `basou refresh`):
  - `--project <path>` is now **repeatable** on `basou import claude-code`,
    `basou import codex`, and `basou refresh`. Each path is a source root to
    scan; passing several unions their sessions into the current workspace
    (deduplicated, so a root listed twice is scanned once). Explicit
    `--project` flags take precedence over the manifest setting below.
  - `manifest.import.source_roots` — an optional, ordered list of source roots
    **relative to the repository root** (e.g. `[".", "../basou-workspace"]`),
    so `basou refresh` with no arguments aggregates every listed repo. The list
    is complete: include `"."` to keep the host repository itself. Absent means
    "the host repository only" (the prior behaviour, unchanged). Absolute
    paths, `~`-expansion, and empty entries are rejected by the schema so the
    committed manifest stays path-clean and machine-portable.
  - `basou init --source-root <path>` (repeatable) seeds `import.source_roots`
    for a new workspace, normalizing each value to a repo-root-relative path.

### Fixed

- `basou import claude-code` and `basou import codex` now reject `--session`
  and `--all` together instead of silently honouring `--session` and ignoring
  `--all`. The selector must be unambiguous: import exactly one transcript or
  every one, never both at once.
- The published `session-import` JSON Schema description no longer mentions a
  `basou session export` command, which does not exist. It now documents only
  `basou session import` as the consumer of the payload.

## 0.6.0 — 2026-06-05

### Added

- `@basou/core` now ships JSON Schema artifacts for the on-disk `.basou/`
  document formats, generated from the canonical Zod schemas (so they cannot
  drift from validation). One schema per document — `manifest`, `session`,
  `event` (a `oneOf` over the event type), `task`, `approval`, `status`,
  `task-index`, and `session-import` — each a draft 2020-12 document with a
  stable `$id` (`https://basou.dev/schemas/0.1.0/<name>.schema.json`). They let
  non-JavaScript / cross-language tooling and editors validate `.basou/` files
  directly. Published under the package's `./schemas/*` export (e.g.
  `@basou/core/schemas/session.schema.json`). Prefixed-id fields carry a faithful
  ULID `pattern`; other refinement-only constraints are not expressible in JSON
  Schema and are omitted. Regenerate with `pnpm --filter @basou/core
  gen:schemas`; a drift-guard test fails CI if the committed files fall behind
  the Zod source.
- `@basou/sdk` v0.2 — the package gains a runtime, read-only programmatic API
  for reading a workspace's provenance (it was types-only before). It is a
  thin, ergonomic, semver-stable facade over `@basou/core`'s readers, so
  third-party tooling can read `.basou/` without stitching low-level calls
  together and without any risk of mutating provenance (no writers are
  exposed). `openWorkspace(repoRoot, options?)` returns a `Workspace` handle —
  `repoRoot` is any directory holding a `.basou/` (no git required);
  `resolveWorkspaceRoot(cwd)` is a git-based convenience for finding it. The
  handle exposes `manifest()`, `status()`, `listSessions()` /
  `getSession(idOrPrefix)`, `readEvents(idOrPrefix)` /
  `streamEvents(idOrPrefix)`, `listTasks()` / `getTask(idOrPrefix)`,
  `listApprovals()` / `getApproval(id)`, `stats(options?)`, and
  `renderHandoff()` / `renderDecisions()`. Session, task, and event lookups
  accept a unique prefix (matching nothing yields `null`, matching more than
  one throws `AmbiguousIdError`); `getApproval` takes an exact id. A missing or
  invalid `.basou/` throws `WorkspaceNotFoundError`. A `now` clock is injectable
  for deterministic reads.
  Read types (`Session`, `Event`, `Task`, `WorkStatsResult`, etc.) are
  re-exported so consumers import only from `@basou/sdk`. `BASOU_SDK_VERSION`
  is now `0.2.0`.
- `session.metrics.machine_active_time_ms` (additive, optional) — model compute
  time: the summed duration of a source's per-turn spans (Codex
  `task_complete.duration_ms`). A SUBSET of a session's active time, kept as a
  separate labeled measure. Unlike `active_intervals` it is a plain sum, NOT
  wall-clock-deduplicated, so two concurrent sessions can sum past their
  billable (union) active wall-clock — intended, as two models working at once
  did two machine-hours in one wall-clock hour. Captured only for sources that
  record per-turn duration (Codex today); absent otherwise. Surfaced as a
  `Model working` line in `basou stats` (and `--by-source` / `--by-day` /
  `--json`), as a `machine` segment on the `basou session show` `Work:` line,
  and in the `basou view` Stats tab. Re-import (`--force`, or `basou refresh`)
  to backfill existing Codex sessions.

### Changed

- Codex active time is now derived from the rollout's real per-turn intervals
  (`task_started` → `task_complete`) for the in-turn portion — the log's true
  wall-clock span, uncapped, and crediting the session's final turn — unioned
  with the gap-capped engagement series for between-turn bridging.
  `active_time_method` is `turn-intervals` for these sessions. The active-time
  SEMANTICS are unchanged (still human-engaged time with idle gaps over 5
  minutes excluded); only the in-turn precision improves, so a re-imported Codex
  session's active time typically rises (long turns are no longer truncated at
  the gap cap, and the final turn is counted). Claude imports are unchanged
  (their transcripts carry no explicit per-turn duration).

## 0.5.0 — 2026-06-04

### Added

- `basou stats` — report how much the AI worked across the workspace's
  sessions. It leads with output VOLUME (model output tokens, plus command /
  file / decision counts), which is the most direct "how much work" signal,
  and reports TIME measures as labeled proxies for billable human harness
  labor, with active time as the billing primary. `Billable active` is the
  UNION of every session's active intervals, so two sessions run concurrently
  do not bill the same wall-clock twice; the naive per-session `Summed` is
  shown alongside only when sessions overlapped. Per-session active time comes
  from each session's genuine engagement series (conversation turns plus action
  events), so design discussion that produced few tool calls is still counted;
  idle gaps over 5 minutes are not credited. `span` (total elapsed) and
  `command` (real shell-execution time) remain as context. Availability is
  tracked per source so the output never silently misleads:
  `claude-code-import` sessions report no shell time, sessions without captured
  engagement fall back to the event stream, and token totals are absent until a
  session is (re-)imported. `--by-source` breaks the totals down by source
  kind; `--by-day` shows the per-day time x volume billing view (bucketed in
  the host timezone); `--json` emits the full structured result. The same
  per-session summary appears as a `Work:` line in `basou session show`, and a
  Stats tab in `basou view`.
- `session.metrics` (additive, optional) — a per-session rollup on
  `session.yaml`. Model usage: `output_tokens` / `input_tokens` /
  `cached_input_tokens` / `reasoning_output_tokens` (Codex-only). Engaged time:
  `active_time_ms`, the merged wall-clock `active_intervals`, and the
  `active_gap_cap_ms` / `active_time_method` methodology lock. Populated at
  import time by the Claude and Codex adapters from the native log (token usage,
  and the engagement timestamps the event stream otherwise discards); absent for
  live `run` / `exec` sessions and for sessions imported before a field existed
  (re-import with `--force`, or `basou refresh`, to backfill).
- `basou refresh` — one command that imports every adapter's native logs for
  the project and regenerates `handoff.md` + `decisions.md`, instead of running
  four commands by hand. Best-effort: an adapter whose source-log directory is
  absent for the project is skipped, not an error (a present-but-empty source
  imports zero sessions). `--project <path>` targets a different project,
  `--force` re-imports, `--dry-run` previews imports and leaves the markdown
  untouched, `--json` prints the structured result.
- `basou view` — a localhost-only web UI (default `http://127.0.0.1:4319`) to
  browse sessions and their event timeline, tasks, decisions, approvals, and
  handoff, and to run imports / regeneration by clicking (the buttons share the
  `refresh` pipeline). `--port <n>` chooses the port, `--no-open` suppresses the
  browser launch. It binds to 127.0.0.1, validates the Host / Origin headers,
  and ships no authentication: a personal cockpit for the author, never to be
  exposed beyond the local machine.
- `basou import claude-code` — derive Basou sessions from Claude Code native
  transcripts (`~/.claude/projects/<encoded-cwd>/*.jsonl`) after the fact,
  rather than wrapping a live process. Each transcript becomes one imported
  session carrying `session_started` / `session_ended`, `command_executed`
  (from `Bash` tool uses, recorded as `bash -c "<line>"`), and `file_changed`
  (from `Edit` / `Write` / `NotebookEdit` tool uses). `--all` imports every
  transcript for a project, `--session <id>` imports one, and `--dry-run`
  previews without writing. Transcripts with no observable command / file
  action are skipped. Imports reuse the existing `session import` pipeline,
  so path sanitization and id minting are unchanged. Re-running an import is
  idempotent: a transcript already imported is skipped rather than duplicated.
  Imported sessions are labelled with a human summary
  (`claude-code <date>: <n> commands, <m> files`) instead of the raw session
  id, so they read as content in `basou session list` and the handoff.
- `claude-code-import` session `source.kind` (additive enum value) to
  distinguish transcript-derived sessions from live `claude-code-adapter`
  runs and Basou-format `import`s.
- `session.source.external_id` (additive, optional) — records the originating
  session id in the source tool's namespace (e.g. the Claude Code session
  UUID), the key that makes re-imports idempotent.
- `basou import codex` — derive Basou sessions from OpenAI Codex native
  rollout logs (`~/.codex/sessions/<date>/rollout-*.jsonl`) after the fact.
  Each rollout becomes one imported session carrying `session_started` /
  `session_ended` and `command_executed` (from `exec_command` calls, recorded
  as `bash -c "<line>"`) with the real `exit_code` and `duration_ms` parsed
  from the paired command output. Because Codex stores rollouts by date rather
  than per project, discovery walks the tree and matches each rollout's
  recorded working directory against `--project` (default: the current
  repository root); only sessions started in that project are imported.
  `--all`, `--session <id>`, `--force`, `--dry-run`, and `--json` behave as
  for `import claude-code`. File changes and decisions are not derived: Codex
  applies edits inside `exec_command` (no dedicated edit tool) and has no
  structured question / answer record, so neither has a clean signal to map.
- `codex-import` session `source.kind` (additive enum value) to distinguish
  Codex-rollout-derived sessions from Claude imports and live adapter runs.
- `@basou/cli/program` — a side-effect-free `buildProgram()` (and
  `BASOU_CLI_VERSION`) export. Importing it builds the full command tree
  without parsing `argv` or running the CLI, so tooling can introspect the
  command surface — for example to generate the command reference on
  basou.dev — instead of scraping `--help`.

## 0.4.0 — 2026-05-27

The release that turns the repository into a properly operated public OSS
project. No CLI commands, flags, or on-disk data formats changed; this is
continuous integration, publishing, governance, and dependency hardening on top
of v0.3.1.

### Added

- **Quality CI workflow** — typecheck, build, test, and lint run on every pull
  request.
- **Security CI workflow** — secret scanning (gitleaks), a dependency
  vulnerability audit, and guards against absolute-path and internal-identifier
  leaks in tracked files.
- **OIDC trusted-publishing release workflow** — tag-driven npm publishing with
  provenance and no long-lived tokens, plus a cosign-signed GitHub Release that
  attaches the packed tarballs. Each package's metadata and the pinned Node
  version were prepared for it.
- **Dependabot** for the GitHub Actions and npm ecosystems.
- **ASCII-only commit-message enforcement** in CI.
- **Contributor governance**: `CONTRIBUTING.md` (including the English-only
  convention for commits, pull requests, and issues), `CODE_OF_CONDUCT.md`
  (Contributor Covenant 2.1), bug-report and feature-request issue templates,
  and a pull request template.
- **`docs/release-checklist.md`** with the publish dry-run procedure and the
  first scoped-release evidence.
- The bare-name `basou` redirect package (prepared, not yet published).

### Changed

- Migrated the Biome configuration and reformatted the tree for Biome 2.4.15;
  bumped TypeScript to 6.0.3 and silenced its `baseUrl` deprecation.
- Bumped pinned GitHub Actions (checkout, setup-node, pnpm/action-setup,
  cosign-installer, action-gh-release) via Dependabot.
- Tightened the three published packages' metadata ahead of the first scoped npm
  publish, pointed the README and CONTRIBUTING links at basou.dev (the
  quickstart became a redirect stub), and made the governance-doc security
  contact concrete — a live email, with GitHub Security Advisories documented as
  the private reporting channel.

### Fixed

- Sanitized public-facing internal identifiers and non-English comments out of
  the source and tests ahead of the public publish, and added the CI leak guard
  that scans for them.
- Fixed a pre-existing `package.json` keyword-format lint violation and an
  initial-run failure in the security workflow.

### Tests

Baseline unchanged at 1015 (v0.3.1 close → v0.4.0 close); this release adds CI,
publishing, and governance scaffolding rather than feature tests.

## 0.3.1 — 2026-05-21

A small follow-up that picks two paper-cut issues out of the v0.3.0
post-release observation lane. No CLI surface or data-format changes;
upgrading from v0.3.0 is a `pnpm install && pnpm -r build` away.

### Fixed

- `basou --version` now reads from `packages/cli/package.json` at
  runtime instead of a hardcoded constant. The v0.2.0 and v0.3.0
  releases both shipped with `basou --version` still printing `0.1.0`
  because the constant was never bumped alongside the package version;
  the dynamic read closes that drift class permanently, and a new
  `src/index.test.ts` integration test now exec's the built CLI and
  asserts the printed version matches `package.json`.

### Changed

- `basou status` renames the human-readable label `Basou version:` to
  `Spec version:` so it no longer collides with the release-version
  semantics of `basou --version`. The underlying JSON field
  (`workspace.basou_version`) is unchanged, so JSON consumers are
  unaffected; only the text-mode label moves.

### Tests

Baseline grew from 1014 (v0.3.0 close) → 1015 (v0.3.1 close), +1 for
the version-drift guard test.

## 0.3.0 — 2026-05-21

This release focuses on the three workflow gaps surfaced during v0.2
dogfooding: handoff rendering rough edges, the lack of strict isolation
between concurrent writers, and the absolute paths v0.2 was happy to write
into `.basou/`. UX, concurrency, and security each ship as a self-contained
cluster so a downstream consumer can opt out of any one without breaking
the rest.

### Improved handoff rendering (UX)

- `handoff.md` "latest task" line is now driven by the most recent
  `task_status_changed` event rather than the most recent
  `task_created`. A `done` task that finished after a long-running
  `planned` task no longer disappears from the latest-activity slot;
  the fallback to `task_created` still applies when no status-change
  event exists yet.
- The latest task line gains a `(linked_sessions: N)` suffix when more
  than one session has touched the task, so the operator sees breadth
  at a glance.
- The footer's `Sessions: N` is split by status: `Sessions: N
  (completed K, failed M, running L, ...)` for any status with a
  non-zero count.
- Import sessions (`session.source.kind === "import"`) are now broken
  out into their own `### Imported sessions` table and excluded from
  the `## 直近の変更ファイル` union so live work is not buried under
  a back-fill.

### Concurrency

- Added an advisory lockfile helper at `packages/core/src/storage/
  lockfile.ts` (POSIX `link(2)` atomic create, PID-based stale
  detection with a 1h age fallback). Lockfiles live at
  `.basou/locks/<scope>_<ulid>.lock` and are gitignored.
- Per-task lock now guards the read-modify-write window of
  `updateTaskStatusWithEvent`, `reconcileTask`,
  `refreshTaskLinkedSessions`, `editTask`, `deleteTask`, and
  `archiveTask`. `createTaskWithEvent` is intentionally not locked
  (= a fresh task id is a fresh ULID; no two creates can race for the
  same id).
- Per-session lock now guards the events.jsonl append + surrounding
  session.yaml mutation at every caller of
  `appendEventToExistingSession` (= attach-flavoured task commands,
  `basou decision record --session`, `basou session note`). The lock
  is caller-owned to avoid re-entrant deadlock against
  `appendEventToExistingSession` itself.
- `task → session` is the fixed acquisition order whenever both locks
  are held (= attach-flavoured task paths). Cross-API deadlocks are
  thereby impossible by construction.
- Added a workspace-scoped task index at `.basou/tasks/index.json`
  (small JSON cache of id / status / label / updated_at). Maintained
  write-through on every task mutation; rebuilt from disk on missing,
  parse-broken, or version-mismatched index. `enumerateTaskIds` now
  reads the index on the hot path so `basou task list` no longer
  re-parses every front matter for the id list alone.
- Index updates are best-effort: a write failure (disk full, EACCES)
  surfaces as a single `Index update failed; rebuild on next read`
  warning and the task mutation still returns success. The next
  enumerate rebuilds from disk. Concurrent `createTask` calls can
  produce a stale-but-valid index (= the lazy-rebuild trigger does
  not fire on a structurally valid cache); `rm
  .basou/tasks/index.json && basou task list` force-rebuilds. See
  `docs/spec/workspace.md` §1.2 for the recovery procedure.

### Security

- Added a path sanitizer at `packages/core/src/lib/path-sanitizer.ts`
  with three exports: `sanitizePath`,
  `sanitizeWorkingDirectory` (sentinel-based variant for the field
  itself), and `sanitizeRelatedFiles`.
- The two-rule rewrite is: workingDirectory-internal paths become
  repo-relative; homedir-internal paths become tilde-prefixed
  (`/Users/<u>/projects/foo/x.ts` → `~/projects/foo/x.ts`). System
  paths outside both bases (e.g. `/etc/...`) are preserved verbatim
  so an operator that deliberately recorded a system file is not
  redacted by surprise.
- Hardening: null-byte input is rejected with `Invalid path:
  contains null byte`; backslashes are folded to forward slashes
  (v0.3 targets macOS / Linux; full Windows support is a v0.4+
  task). `..`-escapes are normalised purely before prefix matching
  so an input like `<wd>/../escape/x.ts` cannot masquerade as
  workspace-internal.
- Sanitization is applied on the write side at every caller —
  `basou run claude-code`, `basou exec`, every ad-hoc session path
  (task new / status / reconcile / refresh-linkage / delete /
  archive / decision / note), and `basou session import`.
- `basou session import` emits a single `Imported session: N
  path(s) sanitized (related_files: K, working_directory: 0|1)`
  warning to stderr when at least one field was rewritten. The
  import itself still succeeds; the warning fires for `--dry-run`
  too so the operator can preview the rewrite before committing.
- `basou session show` displays sanitized relative
  `working_directory` values verbatim instead of trying to make
  them relative against the repo root a second time, with the one
  literal `.` collapsing to `<repository_root>`.
- Backward compatibility: existing `session.yaml` files written
  before v0.3 are NOT retroactively rewritten. A future v0.4+
  release may introduce `basou session migrate` for that.

### New CLI surface

- (No new top-level commands; v0.3 is an internal hardening pass.
  The new behaviour is reachable through the existing CLI surface.)

### Spec updates

- `docs/spec/workspace.md` §1.2 — documents `tasks/index.json`
  semantics (write-through, lazy rebuild, source-of-truth invariant,
  concurrent-create caveat with the force-rebuild recovery procedure).
- `docs/spec/workspace.md` §1.3 — `.basou/locks/` added to the
  default ignore block.
- `docs/spec/workspace.md` §1.5 (new) — per-task and per-session
  lock scopes, PID-based stale detection with the 1h age fallback,
  the fixed task → session acquisition order, and the
  `createTask` exemption.
- `docs/spec/schemas.md` §5.1 / §5.2 — the `working_directory`
  example flips to a sanitized form; §5.2 documents the two-rule
  sanitizer, the working-directory-specific sentinel skip, the
  null-byte / backslash hardening, the session-import warning
  format, and the backward-compat invariant.

### Tests

Baseline grew from 923 (v0.2.0 close) → 1014 (v0.3.0 close), a
`+91` spread across the three clusters:

- UX: `+9` covering the four handoff renderer changes
  plus a `task_status_changed`-without-`task_created` fallback case.
- Concurrency: `+53` covering the lockfile helper
  (PID / age / EPERM / null / null-bytes), per-task and per-session
  lock contention, the task-index schema and helper, and the
  write-through integration with the existing task APIs.
- Security: `+29` covering each rewrite rule (with
  `..`-escape and prefix-preference cases), the sanitize-then-
  warn flow on import, `--dry-run` warning visibility, and the
  display-side `~/...` / `.` / repo-relative formatting.

`pnpm typecheck` / `pnpm -r build` / `pnpm -r test` / `pnpm lint`
are green at the tip of `main`.

### Notes

- v0.3.0 is OSS-publish ready as a standalone release. NDA case
  introduction is independently gated on out-of-tree feedback from
  external dogfood (5 sessions); release notes for downstream users
  should wait on that lane.
- Adapter UX (claude-code wrap, terminal-recording precmd hook,
  session pause/resume) was sized for this release but deferred
  pending further dogfood signal. It is a v0.3.x candidate rather
  than a v0.4 prerequisite.

## 0.2.0 — 2026-05-18

This release strengthens the v0.1 task-lifecycle foundation with broken-ref
recovery, snapshot-vs-events sync, full task-lifecycle CLI surface, audit-rich
decisions, and the validation needed to safely import sessions across
workspaces. Two small internal-API renames are flagged as breaking.

### Breaking changes

- `FailedToFinalizeError.decisionEventId` was renamed to `targetEventId` in
  v0.2 development, then further generalised to `targetEventIds` (a
  non-empty `ReadonlyArray<EventId>`) so a single ad-hoc session that fires
  multiple target events (e.g. `task new --status done`) carries every
  minted id on the error. CLI callers that read the first anchor should use
  `targetEventIds[0]`.
- `createAdHocSessionWithEvent`'s `targetEventBuilder: (sessionId, eventId)
  => Event` is replaced by `targetEventBuilders:
  ReadonlyArray<(sessionId, eventId) => Event>`. Existing single-target
  callers wrap their builder in a one-element array (`[builder]`).
  `CreateAdHocSessionResult.targetEventId` is similarly renamed to
  `targetEventIds: PrefixedId<"evt">[]`.

Both renames are observable only on direct programmatic users of
`@basou/core`; CLI users are unaffected.

### New CLI surface

- **Broken-ref recovery**: `basou task reconcile [--task <id>] [--write]
  [--json] [-v]` — dry-run audit of `task.md.created_in_session` and
  `linked_sessions[]` against the live session directory; `--write` mints
  an ad-hoc reconcile session, fires `task_reconciled`, and repairs the
  task.md snapshot. `--task` limits the scan to one task; the default
  scans every task and exits 1 on any per-task failure.
- **Forward sync (events → task.md)**: `basou task refresh-linkage
  <task_id> [--write]` re-derives `linked_sessions[]` from
  `session.yaml.task_id` matches across the workspace plus the
  `created_in_session` anchor, fires `task_linkage_refreshed`, and
  overwrites the snapshot. Distinct from reconcile so each audit event
  carries a single, focused story.
- **Lifecycle CLI**: `basou task edit <task_id> [--title <text>] [--status
  <status>]` (title rewrite without an event; status routed through
  `task_status_changed`), `basou task delete <task_id> [--yes]` (hard
  delete with `task_deleted` audit event), `basou task archive <task_id>
  [--yes]` (move to `.basou/tasks/archive/` with `task_archived` audit
  event). Both destructive subcommands prompt for confirmation by default
  and refuse to run on a non-TTY stdin without `--yes`.
- **Retroactive task creation**: `basou task new --status done|cancelled
  [--completed-at <iso>]` records terminal-status tasks in one call. The
  orchestrator emits `task_created` plus a follow-up
  `task_status_changed (planned → terminal)` in the same ad-hoc session
  so the audit trail captures the implicit transition. `--completed-at`
  affects only `task.md.updated_at`; event timestamps stay at recording
  time so the lifecycle ordering invariant holds.
- **Status transition shortcuts**: `basou task status <id> done` and
  `basou task status <id> cancelled` now succeed directly from
  `planned`. The 1 transition = 1 event invariant is preserved.
- **Read-only archive surface**: `basou task list --include-archived`
  scans `<paths.tasks>/archive/` in addition to the main directory and
  prefixes rows with `[archived]`. `basou task show <task_id>` falls
  back to the archive directory and tags the header with `[archived]`.
- **Decision rich fields**: `basou decision record --rationale <text>
  --alternatives <text>... --rejected-reason <text> --linked-events
  <id>... --linked-files <path>...` (all optional) persist into the
  `decision_recorded` event and render into `.basou/decisions.md`.
  Linked-events / linked-files are treated as opaque references —
  missing targets surface inline as `(missing)` so cross-workspace
  round-trips never reject parse-time.

### New events

- `task_reconciled` (`.strict()`) — fired by `task reconcile --write`,
  carries `task_id`, optional `removed_created_in_session`,
  `created_in_session_replacement`, `removed_linked_sessions`.
- `task_linkage_refreshed` (`.strict()`) — fired by `task
  refresh-linkage --write`, carries `task_id`, optional
  `added_linked_sessions`, `removed_linked_sessions`, `final_count`.
- `task_deleted` (`.strict()`) — fired by `task delete --yes`, carries
  `task_id` + last-known `title`. No tombstone; this event is the only
  persistent record after the unlink succeeds.
- `task_archived` (`.strict()`) — fired by `task archive --yes`,
  carries `task_id` + last-known `title`. Session.yaml's `task_id` is
  pinned because the task continues to exist at the new path.
- `decision_recorded` schema gains five optional rich fields described
  above; v0.1-shape payloads (= core 4 fields only) round-trip
  unchanged.

### Stricter validation

- `basou session import` now refuses any payload whose `task_id` carrier
  events (`task_created` / `task_status_changed` / `task_reconciled` /
  `task_linkage_refreshed` / `task_deleted` / `task_archived`) — and the
  effective `session.task_id` override-wins value — reference a task
  that does not exist in the target workspace. Pathless rejection
  message: `Imported session references unknown task_id`.
- Direct programmatic callers of `createTaskWithEvent` get a boundary
  parse on `completedAt` (ISO-8601 shape) before any event is written,
  so a malformed timestamp cannot leave durable events with no valid
  task.md.

### Internal refactor

- Atomic file helpers `atomicCreate` / `atomicReplace` extracted into
  `packages/core/src/storage/atomic.ts` and reused across the storage
  layer (tasks, manifest, status, markdown).
- CLI `render*Error` wrappers consolidated into
  `packages/cli/src/lib/error-render.ts`, dedup-ing the pathless-contract
  surface across `task` / `session` / `approval` / `decision` / `exec` /
  `run` / `handoff` / `decisions` / `init` / `status`.
- ad-hoc label cap raised from 40 to 80 characters so long task and
  reconcile titles retain their core information; the cap applies
  consistently across `Ad-hoc task:`, `Ad-hoc task status:`, `Ad-hoc
  task reconcile:`, `Ad-hoc task refresh-linkage:`, `Ad-hoc task
  delete:`, `Ad-hoc task archive:`, and `Ad-hoc decision:` labels.
- Multi-target event support inside `createAdHocSessionWithEvent` (= the
  one-pass atomic write now accepts N target events between the lifecycle
  status-change pair).
- Planning-document identifiers removed from public source / tests /
  comments so the public repository stays independent of the private
  planning repository.

### Tests

Baseline grew from 720 → 923 (v0.2.0 close), a `+203`
spread across the new events, the new CLI subcommands, the validation
strengthening, and the refactors above. `pnpm typecheck` / `pnpm -r
build` / `pnpm -r test` / `pnpm lint` are green at the tip of `main`.

## 0.1.0 — 2026-05-13

Initial release covering the v0.1 MVP scope:

- `basou init` workspace bootstrap (`.basou/` directory layout,
  `manifest.yaml`).
- Session lifecycle CLI (`basou session start` / `session list` /
  `session show` / `session note`).
- Task lifecycle CLI (`basou task new` / `task list` / `task show` /
  `task status`).
- Decision recording CLI (`basou decision record`) with the v0.1
  4-field shape.
- Approval CLI (`basou approval list` / `approval show` /
  `approval approve` / `approval reject`).
- Command execution recording (`basou exec`) and adapter passthrough
  (`basou run claude-code`).
- Markdown handoff and decisions auto-generation (`basou handoff
  generate`, `basou decisions generate`).
- Session import (`basou session import --format json`).
- Status snapshot (`basou status`).

This repository is intended to operate as a standalone codebase.
