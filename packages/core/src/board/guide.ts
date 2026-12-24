import { createHash } from "node:crypto";
import { type PageMilestone, pageCourseSchema } from "./course.js";
import {
  BOARD_HTTP_CAPTURE_FLAGS,
  BOARD_HTTP_COUNT_FLAGS,
  BOARD_HTTP_MAX_REDIRECTS,
  BOARD_OBSERVE_KINDS,
  BOARD_STAGE_IDS,
  type BoardDeclaration,
  type BoardObserve,
  isCalendarDate,
} from "./declaration.js";
import { daysBetween, todayIn } from "./effort.js";
import { BOARD_INIT_SAVE } from "./init.js";
import type { BoardPreviousRecords } from "./previous.js";
import { escapeHidden, HIDDEN, shownText as shown } from "./shown-text.js";

/**
 * The steps an agent follows to judge a board and record it, filled in with
 * one workspace's values: where the board is, the commands that measure,
 * observe, record and show it, what each stage is judged by, and the input a
 * record takes, with the previous record's cells beside each one. It is
 * prose for an agent to read, not input for a program, so its shape is not
 * promised. Building it reads nothing and writes nothing; the caller hands
 * in what it read.
 */
export type BoardGuideInput = {
  /** The real absolute path of the workspace's own repo, where the board is kept. */
  anchor: string;
  /** The paths of the manifest's other repos, as the manifest writes them. */
  otherRepos: readonly string[];
  /** The language the prose and reasons are written in: the anchor's. */
  language: "en" | "ja";
  /** The command that printed the guide, to call when `basou` is not the same basou. */
  basouCommand: string;
  /** The version of basou printing the guide. */
  basouVersion: string;
  /** The commit its build was made from, or null when it has no build stamp. */
  basouBuild: string | null;
  now: Date;
  board:
    | { status: "undeclared" }
    | {
        status: "declared";
        declaration: BoardDeclaration;
        /** How many records `records/` holds. */
        recordCount: number;
        previous: BoardPreviousRecords;
      };
};

/** The ports the board page is opened on: none of them is basou view's default (4319). */
export const BOARD_GUIDE_PORTS = { first: 4400, count: 600 } as const;

function anchorHash(anchor: string): Buffer {
  return createHash("sha256").update(anchor).digest();
}

/**
 * The port a workspace's board page is opened on: the same for the same
 * path, chosen from {@link BOARD_GUIDE_PORTS} by the path's hash, so two
 * workspaces rarely meet and one that does moves to the next port.
 */
export function boardGuidePort(anchor: string): number {
  return BOARD_GUIDE_PORTS.first + (anchorHash(anchor).readUInt32BE(0) % BOARD_GUIDE_PORTS.count);
}

/** The directory, under the temporary one, that one workspace's working files go in. */
export function boardGuideWorkDir(anchor: string): string {
  return `\${TMPDIR:-/tmp}/basou-board-${anchorHash(anchor).toString("hex").slice(0, 12)}`;
}

/** A word for a POSIX shell: single quotes, with each quote in it closed and reopened. */
export function shellWord(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

// JSON with what a terminal would act on, or hides, escaped as well:
// JSON.stringify leaves those as they are.
function jsonText(value: unknown, indent?: number): string {
  return JSON.stringify(value, null, indent).replace(HIDDEN, escapeHidden);
}

const LANGUAGE_NAMES = { en: "English (en)", ja: "Japanese (ja)" } as const;

// How step 6 says to write `course`.
const COURSE_RULES = [
  "- `course` (from basou 1.6.0): the milestones the operator decided, as they stand on the day of the record. Leave it out when the work has none. A basou before 1.6.0 refuses it: where this board is shared through git with hosts that record it too, keep every one of them at 1.6.0 or later to keep writing it. It is a copy of the operator's rulings, not a priority you argue:",
  "  - Copy the milestones, their order and the conditions of their end only from the operator's rulings (a decision, the work's plan, a pull request), and give each a `source` saying where it was decided (a decision id in full, a document's path and section, a pull request); for a closed or dropped one, name too the ruling that closed or dropped it. Never make up a milestone or change their order. What to do next (the next step, today's order of work) is not a milestone.",
  "  - `id`: lowercase letters, digits, `_` and `-`, starting with a letter, once in the list. The same id names the same milestone in every record of this board: keep it when a milestone is renamed (change `name`), never give a dropped one's id to another, and when the plan reuses a name (it counts its milestones up, and one was dropped), give the new milestone another id.",
  "  - `state`: `closed` when the operator closed it as reached (a condition may be left not met); `dropped` when it stopped being current or next without being reached: given up, replaced by another, split, or put back for later (a milestone split or merged into others is dropped, and its `result` names them); `current`; `next`. basou holds no order of moves among them: a dropped one may come back as next.",
  "  - `stream`: only when the source names the streams the milestones run in, as the source writes it, the very same string for each milestone of one stream (milestones are of one stream when their names are the same string; record refuses white space at an end or twice in a row, a character that does not show and a form other than NFC). Never split or name streams yourself. A stream is not a lane: do not use a lane's name for one. A milestone with no stream is of no named stream. When record refuses a stream's name as naming another workspace, do not reword it: ask the operator.",
  '  - `why`, and `done_when`: a list of `{ "text", "state", "note" }`, each `state` `met`, `not_met` or `unverified`, judged as a cell is, by what you can confirm now; an `unverified` one needs a `note` saying who or what could confirm it. Shorten a condition as the source words it, but never change what it means. When the source\'s condition is not one a yes or a no can judge, do not rewrite it: make it `unverified` and put in `operator_turns` that the condition is to be made one a yes or a no can judge. Only the operator decides conditions.',
  "  - `closed_on` and `result`, only and always for a closed or dropped one. `closed_on` is the day it ended (reached or dropped), in the board's time zone, not after the day of the record: when the source gives no day a milestone was dropped, take the day of the ruling that dropped it, and failing that ask the operator; never make a day up. `result` is what came of it; for a dropped one, why, and what replaced it.",
  "  - Write each name, why, condition, note and result as it can be heard: no ids, paths, signs or key names in them (those go in `source`), one or two sentences a milestone.",
  "  - Order, in each stream: the closed and dropped ones (oldest first), then the current, then the next (in the order they come). The order means something only among the milestones of one stream.",
  "  - What to keep: in each stream, the last milestone closed as reached; a dropped one while what replaced it is current or next, and otherwise until the next milestone of its stream closes; and each that closed or was dropped since the last record that held `course` (which `This board` names). A stream left with neither a current nor a next milestone is written once, and left out from the next record on.",
  "  - With no current milestone (the operator has not decided the next), write none and put in `operator_turns` that the next milestone is to be decided. An operator's turn about the current milestone (who it waits on, the question to decide) goes in `operator_turns` with the milestone's name, not in the milestone.",
  "  - The template gives each milestone of the last record that held `course` as a `previous`: open the sources, write each milestone again, judge each condition again, and delete each `previous` (record refuses a milestone with one).",
  "  - When the list differs from that record's (an id, the order, a state, a stream, the text of a condition), show the operator both before you record, and record only once they approve.",
  "  - Record the board again when a milestone closes and when one is raised; when the next is raised on the day one closes, record once, after it is raised.",
];

/** Print the guide. */
export function boardGuide(input: BoardGuideInput): string {
  const anchor = shellWord(input.anchor);
  const work = boardGuideWorkDir(input.anchor);
  // The working directory may sit in a /tmp other users share: it is used
  // only when it is no link and this user's own, and only this user can
  // read it (it holds what the trail holds).
  const go = `cd ${anchor} && W="${work}" && mkdir -p "$W" && { { [ ! -L "$W" ] && [ -O "$W" ]; } || { echo "not a directory of your own, so not used: $W" >&2; false; }; } && chmod 700 "$W"`;
  const out: string[] = [];
  const line = (...lines: string[]) => out.push(...lines);
  const fenced = (lang: string, ...lines: string[]) =>
    out.push("", `\`\`\`${lang}`, ...lines, "```", "");
  const block = (...lines: string[]) => fenced("sh", ...lines);

  line(
    "# How to update this workspace's progress board",
    "",
    `Printed by \`basou board guide\` (basou ${input.basouVersion}). This command wrote nothing and sent nothing.`,
    "",
    "The board answers what can be used now, and what is stuck; not what was built. When the operator has decided milestones, it also says where the work is heading now: a copy of what they decided, as of the record. basou measures, records and draws it. You, the agent, judge each lane at each stage, write the prose and make the observations outside basou. basou never judges and never goes on the network.",
    "",
  );

  if (input.board.status === "undeclared") {
    line(basouLine(input), "");
    undeclared(input, go, line, block);
    return `${out.join("\n").replace(/\n{3,}/g, "\n\n")}\n`;
  }
  const { declaration: d, previous, recordCount } = input.board;
  const port = boardGuidePort(input.anchor);
  const lastId = previous.last.status === "found" ? previous.last.id : null;

  line("## This board", "");
  line(`- Workspace (its own repo): ${shown(input.anchor)}`);
  line(
    `- Declaration: board/board.yaml, "${shown(d.title)}", board_version ${d.board_version}, ${count(d.lanes.length, "lane")}, ${count(d.observe.length, "observation")} outside basou`,
  );
  line(`- Records: board/records/, ${recordsLine(input, recordCount)}`);
  line(`- Axis: ${axisLine(input)}`);
  line(
    `- Milestones: ${milestonesLine(d)} under effort.milestones, each \`{ date, label, ref }\`: only days on which something happened (a release, a launch, the start of the work), never a plan or a target date, each with \`ref\` saying where it can be checked (a tag and its commit, or a decision id in full). \`date\` is the day in the board's time zone (effort.time_zone, or this host's when it declares none); .basou/decisions.md dates a decision by its day in UTC, which can be a day apart. The page marks them on the period and effort chart from the next record on: a record draws the declaration it kept. Add one with the operator's approval, before the measure of step 2 or after the record of step 7, never between: the digest covers board.yaml.`,
  );
  line(`- Course: ${courseLine(previous)}`);
  line(
    `- Language: write every prose string and reason in ${LANGUAGE_NAMES[input.language]}, the language this board's page is drawn in (Japanese when the manifest declares ja for this repo, English otherwise)`,
  );
  line(`- Board page port: ${port}`);
  line(`- Working files: ${work} (W in the commands below)`);
  line(`- ${basouLine(input)}`);
  line("");

  line(
    "## Rules for every step",
    "",
    "- Run each block on its own: a shell variable does not carry over to the next call. Each block that uses W goes to the workspace and names W first.",
    "- Keep working files in W, never in a repo. A block stops before using W unless it is a directory of your own and not a link (it says so on stderr), and makes it readable by you alone: it holds what the trail holds.",
    "- From the measure of step 2 to the record of step 7, write nothing to basou (`decision capture`, `note`, `task`, `review record`, `refresh`), put no file in and change no file of any repo the manifest declares, do not rebuild or upgrade basou, and do not change `~/.basou/portfolio.yaml`. Each of these can move what the measurement's digest covers (the trail, the repos' commits and their counts of files and of uncommitted paths, the basou that measured, the portfolio's counts), and record refuses a digest that moved; not every change moves it, so do not count on record to catch one. The digest covers board.yaml as read too, so any change to what it declares moves it.",
    "- A hook of basou's may ask you, beside a tool's result, with the next message or as a turn ends, to capture decisions or a note. From the measure of step 2 to the record of step 7, write nothing it asks for: say that the board is between its measure and its record. After step 7, capture what is worth capturing. This rule comes first while a board is being judged.",
    '- The model name is your own report of yourself. Use the same name every time, as measure\'s `--model` and as `judged_by.model`. In the commands, `$MODEL` stands for it: put the name in its place, or set `MODEL="<name>"` at the start of each block. A block run with it unset stops: measure refuses an empty `--model`.',
    "- Isolation, both ways: read and write only this workspace. Do not open another project's repos, planning, `.basou/` or transcripts (other directories under `~/.claude/projects`, `~/.codex/sessions`), not even to read. Write the board only under board/ of this repo; never write it, its numbers or this work into a public repo or one whose contents are published (no file, `.gitignore` comment, commit message, issue or pull request). Do not bring other projects' names, paths, numbers or ids into what you write for the board (board.yaml, the prose, the reasons, the observations), nor take this one's out (record refuses an input whose words name another workspace the portfolio registers, and says where without naming it). The record's `portfolio` section is basou's own measure: how many workspaces this machine's portfolio registers, with no names. Asked about another project, decline and suggest a session of its own.",
    "",
  );

  line("## Steps", "");

  line("### 0. Take the before of the other repos", "");
  if (input.otherRepos.length === 0) {
    line(
      "The manifest declares no repo but this one: nothing to take. Gate (d) of step 9 is not needed.",
      "",
    );
  } else {
    line(
      "Gate (d) of step 9 compares the other repos with this. If a repo cannot be read, stop: a repo left out of the comparison would change unseen.",
    );
    block(`${go} && ( ${snapshotLoop(input.otherRepos)} ) > "$W/before.txt"; echo "exit=$?"`);
    line(
      "It keeps each repo's HEAD (or that it has no commit yet) and a hash of what its working tree holds beyond HEAD: the changes to tracked files and the content of untracked ones that are not ignored.",
      "",
    );
  }

  line(
    "### 1. Check how fresh the trail is (the operator's turn)",
    "",
    "Sessions not yet imported leave the active time and the decisions as of the last import.",
  );
  block(`${go} && basou board measure --model "$MODEL" > "$W/measure.txt"; echo "exit=$?"`);
  line(
    "Under `Freshness:` in `$W/measure.txt`, `not imported N new, N updated, N unverifiable`: when any is above 0, show the operator this line to run, and do not run it yourself (it writes the trail):",
  );
  block(`cd ${anchor} && basou refresh`);
  line(
    "`basou orient`, and what a session is shown as it starts, may say to run `basou refresh`: in this work it is still the operator's to run. Never suggest `--force` without a reason you can state. This session counts among the new or updated ones, so 0 is not to be expected. If the operator does not run it, say so in a footnote.",
    "",
  );

  line("### 2. Measure");
  block(
    `${go} && basou board measure --json --model "$MODEL" > "$W/measure.json"; echo "exit=$?"`,
    `${go} && basou board measure --model "$MODEL" > "$W/measure.txt"; echo "exit=$?"`,
  );
  line(
    "- Exit 0: everything was measured. Exit 1 with JSON on stdout: measured with gaps (`complete: false`, a null for each, its reason under `not_found`). Exit 1 with nothing on stdout: read stderr and stop. The declaration or the manifest cannot be read (fix board.yaml through step 2b), `--model` was empty, or W was not used.",
    "- An empty file means it did not run, not that it passed: check that measure.json reads as JSON.",
    '- Never read a null as 0. Write "not confirmed" for it and do not judge by it.',
    "- What moved is the point: the top of measure.txt (`Since the previous record <ULID>:`) and `diff` in the JSON. A value marked `method_changed` may have moved because basou measures it another way now. The top of measure.txt also lists each place where board.yaml changed since that record (`declaration <where>: added`, `removed` or `changed`, and `declaration lanes: the order changed`), or says `declaration: not compared` when that record holds no declaration basou can compare with, which the JSON does not hold: write an `axis_review`'s summary from these lines, not from memory.",
    "- A `total` measure's value is what its `plus` adds up to less what its `minus` adds up to, and may be below 0. It is null when a measure it takes was not measured, and when it is out of the range a number holds exactly (-9007199254740991 to 9007199254740991).",
    "- A `file_paths` measure's value is the list of paths it found. `Measures:` in measure.txt gives it as a count: read the paths in the JSON. `diff` lists each path that came in (`added`) or went out (`removed`) when both records hold a list, and the list whole when only one does.",
    "- `repos[].base` is the branch of origin a repo is compared with (`origin/<branch>`: the one origin/HEAD names, or origin/main when origin/HEAD names none), `behind` counts the commits on it HEAD does not have, and `ahead` those HEAD has that it does not, as of the last fetch; measure does not fetch. `fetched_at` is when FETCH_HEAD was last written, given that it holds that branch fetched from origin at the commit it is at now (a later `git fetch --append` moves it too), and null when it does not (no fetch since the clone, a failed fetch, a fetch of something else since, or a push since). When it is null or old, `behind` and `ahead` may be old too.",
    "",
  );

  line(
    "### 2b. Review the axis (only when `axis.review_needed` is true; apply nothing yourself)",
    "",
    "The axis (the lanes, what each stage means, the measures, the observations and the registry of components) was cut once by a model at a time. The components change and models move on, so a fixed axis pours right numbers into old boxes. `axis.reasons` says what fired:",
    "",
    "- (a) the components changed (unacknowledged, gone or of other kinds): required, before judging",
    "- (b) `review_due_days` passed since the last review: advised",
    "- (c) the model judging is not the one that reviewed last: advised",
    "- (d) the operator asked: by hand",
    "- (e) a built-in section measures another way than at the previous record: advised",
    "",
    "Read board.yaml, the commits that changed it (`git log --format='%ad %h %s' --date=short -- board/board.yaml`), the last review, the components in measure.json and the decisions recorded since (`.basou/decisions.md`, which is as of the last `basou refresh` or `basou decisions generate`: when step 1 found sessions not imported and the operator did not refresh, the latest decisions may be missing from it, and the proposal says so). Then write one proposal to `$W/axis-proposal.md`: (A) what stays, with why; (B) what changes, as a diff of board.yaml; (C) what to ask the operator. Answer:",
    "",
    "1. Each lane: does it still stand as who uses what? Do its stages' conditions fit what is built now? Merge, split, retire or keep, with one sentence why even for keep.",
    "2. Each unacknowledged component: does it change a lane's conditions, make a new lane, or count in no lane (and why)? For the first two, what to measure or observe for it.",
    "3. Each gone component: done with, or a repo in another state? If done with, take it off the registry and fix the lane's conditions. If it is still there and no built-in marker finds it (a directory of content or of scripts), give it a `marker` (board_version 3 on): a glob from its directory, written as an `include` is, of the files that mark it (`**` for any file under it, `*.py` for a Python file right in it). It is then found, with the kind `marker`, while such a file is there; a repo itself takes none.",
    "4. Do the decisions recorded hold anything that should move the axis (a new surface, a new base, something decided not to build)?",
    "5. If the last review was by another model: does anything in how the lanes are cut or worded need fixing now? Change nothing only to make it look new; change only what is worth losing the comparison with past records.",
    "",
    "board_version 4 (basou 1.2.0 on) lets an observation name the lanes whose section of the board page draws it (`lane`, as a measure's), gives several observations notes once (`observe_groups`, each group naming them by `keys`), and lets an `http` observation read a body that is JSON (`json_count_pointer` and `json_capture_pointer`). A board of an earlier version that needs one of them raises its `board_version` to 4 in this review: an earlier basou refuses a board of version 4, so where the board is shared through git with other hosts, check first that each has basou 1.2.0 or later. Raising it moves the digest, and the next measurement shows `board_version` among the values that moved. A board that needs none of them may stay at its version.",
    "",
    referenceLine(input),
    "",
    'Apply nothing until the operator approves. Then edit board.yaml, measure again from step 2 (the digest moves with the declaration), and give the record an `axis_review`: `{ "triggers": [every letter that led to it], "summary": "what was reviewed and decided" }`. Raise `axis.version` when a lane is added or removed or a stage\'s condition changes, and name the commit `axis review v<version>`. Give `axis_review` even when nothing changed: the next (b) counts from it. Registering a component only to silence (a) is not a review. The model is part of what is measured: when the model that judges changes after step 2, measure again with its `--model`. When that measurement no longer asks for a review (the new model is the one that reviewed last), a review already made still goes in `axis_review` with the letters that led to it, and its summary says the model changed: the page shows it beside an axis that needs no review.',
    "",
  );

  line("### 3. Observe outside basou", "");
  observeSteps(d.observe, d.observe_groups ?? [], go, line, block);

  line("### 4. Judge every lane at every stage", "");
  judging(d, line);

  line("### 5. Compare with the previous record", "");
  if (lastId === null) {
    line(
      previous.last.status === "unreadable"
        ? `The previous record cannot be read (${shown(previous.last.reason)}). Judge with no record to compare with, and say so in a footnote.`
        : "There is no record yet: this is the first. Nothing is compared, and an observation not made is drawn as not confirmed, with no previous value.",
      "",
    );
  } else {
    line(
      `The previous record is ${lastId}. Its state, reason and unconfirmed are beside each cell of the template in step 6, for reference only: judge each cell again. A cell that moved needs a reason the prose can state; if you cannot state it, the judgement is early. \`record --dry-run\` (step 7) lists the cells that moved.`,
      "",
    );
  }

  line(
    "### 6. Write the record's input",
    "",
    "Write it to `$W/input.json` from a file you edit, not a heredoc (a shell expands backquotes in one and drops words), starting from the template below:",
    "",
    "- `measure_digest`: the `digest` of `$W/measure.json`.",
    '- `observed`: when the board declares observations, one entry per declared observation, under its key, each as step 3 says; nothing else and nothing left out, or record refuses it. An observation made has no `error`; one not made has `"value": null`, an `error` and the `observed_at` of when it was tried. The template leaves each `observed_at` empty: fill every one. With none declared, `observed` may stay empty.',
    "- `cells`: every lane at every stage. Set each `state` and delete each `previous`: record refuses a cell with an empty state or a `previous`. `blocked`, `shelved` and `unverified` need a `reason`. Only a `part` cell takes an `unconfirmed` (from basou 1.2.0): what of the condition could not be confirmed, and who or what could confirm it. A basou before 1.2.0 refuses it, and its template does not carry it over: where this board is shared through git with hosts that record it too, keep every one of them at 1.2.0 or later to keep writing it.",
    `- \`prose\`: \`summary\`, \`lanes\`, \`operator_turns\` as \`{ "text", "source" }\` and \`footnotes\`, all plain strings (HTML is shown as text; only \`\` \`code\` \`\` is drawn as code). Do not repeat what basou draws (the heading, the tiles, the period and effort, the matrix, the measures, the ratios, the repos, the components, the axis version and the model). Do not start a lane's prose with its \`about\`: the page draws the about right before it. Give \`lanes\` an entry only for a lane you have something to say about (an empty string is drawn as an empty paragraph); the lane ids are ${d.lanes.map((l) => `\`${l.id}\``).join(", ")}. Write a decision or task id in full, all 26 characters after \`decision_\` or \`task_\`: basou prints some of them short, and a short one can match more than one, a voided decision among them.`,
    ...COURSE_RULES,
    '- `axis_review`: null, or `{ "triggers": [...], "summary": "..." }` as step 2b says.',
    "",
  );
  fenced("json", templateOf(d, previous));

  line(
    "### 7. Record",
    "",
    "First check without writing (where it goes, the input's shape, every cell, the reasons, the measurement again and what moved):",
  );
  block(`${go} && basou board record --file "$W/input.json" --dry-run; echo "exit=$?"`);
  line(
    "A refusal lists every reason on stderr. A digest that differs means something measured or board.yaml changed since step 2, basou was rebuilt or upgraded, or the day turned in the board's time zone (the day that was today is then counted): measure again from step 2 (the judgement can be kept where nothing it rests on moved). When it checks out, write it:",
  );
  block(`${go} && basou board record --file "$W/input.json"; echo "exit=$?"`);
  line(
    "It prints where the record is and what moved since the previous one. A record cannot be taken back (only a later one added), and nothing goes to the trail: what moved is recorded in step 10.",
    "",
  );

  line(
    "### 8. Open the board",
    "",
    `Start the view in the background (run_in_background, or append \`&\`) and open http://127.0.0.1:${port}/board (\`?record=<ULID>\` opens a past record):`,
  );
  block(`cd ${anchor} && basou view --port ${port} --no-open`);
  line(
    `If it stops with \`Port ${port} is already in use.\`, do not query that port (another board may be there): start it on ${port + 1}, and so on. Once it runs, check that it is this board (it prints the title, or why there is none to draw):`,
  );
  block(
    `curl -s http://127.0.0.1:${port}/api/board | node -e 'let t="";process.stdin.on("data",(d)=>{t+=d}).on("end",()=>{const p=JSON.parse(t).page;console.log(JSON.stringify(p.status==="ok"?p.board.heading.title:"unavailable: "+p.why))})'`,
  );
  line(`(On the port it did start on, if not ${port}.)`);
  line(
    "Look at the page before committing: a record cannot be taken back. Stop the view when done.",
    "",
  );

  line(
    "### 9. Commit",
    "",
    "Commit only when every gate passes; if one fails, stop and ask the operator.",
    "",
  );
  if (input.otherRepos.length > 0) {
    line("(d) The other repos are as they were at step 0 (it prints `(d) same`):");
    block(
      `${go} && ( ${snapshotLoop(input.otherRepos)} ) > "$W/after.txt" && diff "$W/before.txt" "$W/after.txt" && echo "(d) same"`,
    );
  }
  line(
    "(e) Only board/ is staged: add it alone; it prints `(e) only board/`, or what else is staged.",
  );
  block(
    `cd ${anchor} && git add -- board && if git diff --cached --name-only | grep -v '^board/'; then echo "(e) more than board/ is staged"; false; else echo "(e) only board/"; fi`,
  );
  line(
    "(f) No one outside can read this repo. On GitHub: visibility PRIVATE, no collaborator but the owner and you (the account gh is signed in as), no invitation. Look at the numbers only, never the names:",
  );
  block(
    `cd ${anchor} && SLUG=$(git remote get-url origin | sed -E 's#.*github.com[:/]##; s#\\.git$##') && gh repo view "$SLUG" --json visibility -q .visibility && ME=$(gh api user --jq .login) && gh api "repos/$SLUG/collaborators?affiliation=all" --jq "[.[] | select(.login != \\"\${SLUG%%/*}\\" and .login != \\"$ME\\")] | length" && gh api "repos/$SLUG/invitations" --jq length`,
  );
  line(
    "It should print PRIVATE, 0 and 0: neither the owner nor you is counted, so a repo an organization owns prints 0 too when no one else can read it. Anything else: ask the operator who can read it. Not on GitHub: ask the operator. Then commit:",
  );
  block(`cd ${anchor} && git commit -m "board: record of $(date +%Y-%m-%d)"`);
  line(
    "Name it `axis review v<version>` after an axis review. Push it the way this repo is kept. A commit keeps the board's history: three weeks later, the board of then can still be opened.",
    "",
  );

  line(
    "### 10. Record what moved (after step 7)",
    "",
    '- A cell moved (blocked to done, and so on): `basou decision capture` with `"kind": "decision"`.',
    '- Something newly stuck that only a person can settle: the same with `"kind": "track"`.',
    "- What to do next: `basou note`, with the text on stdin through a quoted heredoc.",
    "",
    "Nothing moved: write nothing. Pass JSON and long text through a file; `alternatives` and `linked_files` are lists, not strings.",
    "",
  );

  line(
    "## What the board page draws, and what you write",
    "",
    "1. Heading: basou draws it (title, when recorded, the model, whether everything was measured).",
    "2. Summary: `prose.summary`, what matters this time and what moved since the last record. basou draws the tiles.",
    "3. Course, now and next: your `course`, as a copy of the day of the record. basou draws each stream headed by its line (closed, now, next), then each milestone, when the current and next milestones last changed, and a mark on each condition judged otherwise than in the record before.",
    "4. Reach matrix: your `cells`. basou draws the legend, the order anomalies, the cells that moved and how many lanes are done at each stage.",
    "5. Each lane: `prose.lanes`. For a stuck lane, one sentence on what would move it, with the measured values it rests on.",
    "6. Observed outside: your `observed`. basou draws each value as its kind reads, with what it looks at, its notes, the notes of its groups and whether it moved since the last record, and one with a `lane` in each of those lanes' sections too.",
    "7. Period and effort: basou draws it. Write nothing that gives the numbers a meaning.",
    "8. Operator's turns: `prose.operator_turns`, the items waiting for a ruling (not for implementation), the ones that move most first, each with its source (a decision or task id, a pull request) in `source`. This is what is read most: what the operator can do to move the board.",
    "9. Measures: basou draws every measure, its value and how it moved since the last record.",
    "10. Ratios: basou draws them.",
    "11. Repositories: basou draws each repo as it was measured, and how its counts moved since the last record.",
    "12. Components: basou draws the components as they were found, against the registry.",
    "13. Footnotes: `prose.footnotes`, what was not confirmed, what is estimated, whether the trail was refreshed, a build that is not the repo's main. basou adds the axis, the model, what was not measured, the sections measured another way since the last record (and marks them where they are drawn) and which basou measured.",
    "",
    "## Do not",
    "",
    "- Write the trail: `basou refresh` is the operator's.",
    "- Write to basou between measure and record.",
    "- Argue priorities: the board lists facts, and the operator's turns list what waits for a ruling.",
    "- Make up a milestone, its order, a condition of its end or a stream: `course` copies the operator's rulings.",
    "- Write a deadline, an expected day or a rough time for a milestone, or how far along it is as a percentage.",
    "- Write an estimate as a measurement, or let a number you could not get pass as blank or 0.",
    "- Put money on the board, or read effort as progress: reach is shown by the matrix alone.",
    "- Change the axis silently, or register a component, or give one a marker, only to silence (a).",
    "- Write the board's HTML: basou draws it.",
    "- Touch another project's repos.",
    "",
    "## The operator's turns in this work",
    "",
    "- Running `basou refresh` when step 1 finds sessions not imported.",
    "- Approving an axis review (step 2b) before anything in board.yaml changes.",
    "- Approving a milestone before it is added to board.yaml.",
    "- Approving the list of milestones of `course` before it is recorded, when it differs from the previous record's (an id, the order, a state, a stream, the text of a condition).",
  );
  const manual = d.observe.filter((o) => o.kind === "manual");
  if (manual.length > 0) {
    line("- Making the manual observations, asked for together in one message:");
    for (const o of manual) line(`  - \`${o.key}\`: ${shown(o.how)}`);
  }
  line("- A gate of step 9 that does not pass.", "");
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n")}\n`;
}

/**
 * Where the keys each kind of measure and observation takes, and the shapes
 * of their values, are described for a version of basou: the reference in
 * its source, which the package does not carry.
 */
export function boardReferenceUrl(version: string): string {
  return `https://github.com/basou-dev/basou/blob/v${version}/docs/spec/board.md`;
}

function referenceLine(input: BoardGuideInput): string {
  return `The keys each kind of measure and observation takes at each \`board_version\`, their defaults and the shapes of their values are described in the reference for basou ${input.basouVersion}: ${boardReferenceUrl(input.basouVersion)}. A key that no \`board_version\` of its kind takes is refused with the keys the kind takes; one a later version takes is told which version reads it.`;
}

function basouLine(input: BoardGuideInput): string {
  const self =
    input.basouBuild === null
      ? `version ${input.basouVersion} (source)`
      : `version ${input.basouVersion}, build ${input.basouBuild}`;
  return `basou: \`${shown(input.basouCommand)}\` printed this. Where \`basou --version\` prints ${self}, as this one is, call \`basou\` as the commands below do (an alias of your shell is as good). Otherwise (another version or build, or no \`basou\`), write that command in place of \`basou\` in every block. Use the same one at every step: a measurement records which basou measured it.`;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

// Each other repo's HEAD (or no-commit) and a hash of what its working tree
// holds beyond it: the diff of tracked files against HEAD (or, with no commit
// yet, against the index and the index against nothing), the names of the
// untracked files that are not ignored and their contents. Hashed, never
// written: git hash-object without -w stores nothing. A repo that is not a
// git repo, or cannot be read, stops it.
function snapshotLoop(repos: readonly string[]): string {
  return `for d in ${repos.map(shellWord).join(" ")}; do git -C "$d" rev-parse --git-dir >/dev/null 2>&1 || { echo "cannot read $d" >&2; exit 1; }; h=$(git -C "$d" rev-parse -q --verify HEAD || echo no-commit); s=$(cd "$d" && { if [ "$h" = no-commit ]; then git diff --binary --cached && git diff --binary; else git diff --binary HEAD; fi && git ls-files -o --exclude-standard && git ls-files -o --exclude-standard | git hash-object --stdin-paths; } | git hash-object --stdin) || { echo "cannot read $d" >&2; exit 1; }; echo "$d $h $s"; done`;
}

function ago(from: string, to: string): string {
  const days = daysBetween(from, to);
  return days === 0 ? "today" : `${count(days, "day")} ago`;
}

function recordsLine(input: BoardGuideInput, recordCount: number): string {
  if (input.board.status !== "declared") return "";
  const { last } = input.board.previous;
  if (recordCount === 0 && last.status === "none") return "none yet; this will be the first";
  const today = todayIn(input.board.declaration.effort.time_zone, input.now);
  if (last.status === "found") {
    // Its own time: a record written before 0.70.1 has a name of another.
    const at = new Date(last.record.recorded_at);
    const day = todayIn(input.board.declaration.effort.time_zone, at);
    const when = day !== undefined && today !== undefined ? `, ${ago(day, today)}` : "";
    return `${count(recordCount, "record")}; the last is ${last.id}, recorded ${at.toISOString()}${when}`;
  }
  if (last.status === "unreadable") {
    return `${count(recordCount, "record")}; the last cannot be read (${shown(last.reason)})`;
  }
  return count(recordCount, "record");
}

// The milestones of the last record that held a course, as This board names
// them: the current and the next, by stream when one is named.
function courseLine(previous: BoardPreviousRecords): string {
  const last = previous.lastCourse;
  if (last === undefined || last.status === "none") {
    return "none to carry over: no record holds milestones, or a record written by basou 1.6.0 or later left them out after the last that held them";
  }
  if (last.status === "unreadable") {
    return `the records could not be read back to the last that holds milestones (${shown(last.reason)})`;
  }
  const course = pageCourseSchema.parse(last.record.course);
  if (course === undefined) {
    return `the last record that holds milestones, ${last.id}, holds them in a shape this basou does not read`;
  }
  const names = (state: string, ms: readonly PageMilestone[]) => {
    const of = ms.filter((m) => m.state === state);
    return of.length === 0
      ? "none"
      : of.map((m) => `${shown(m.name)} (source: ${shown(m.source)})`).join("; ");
  };
  const streams: { name: string | null; course: PageMilestone[] }[] = [];
  for (const m of course) {
    const name = m.stream ?? null;
    const stream = streams.find((st) => st.name === name);
    if (stream === undefined) streams.push({ name, course: [m] });
    else stream.course.push(m);
  }
  const named = streams.some((st) => st.name !== null);
  const parts = streams.map((st) => {
    const head = named
      ? st.name === null
        ? "of no named stream: "
        : `stream ${shown(st.name)}: `
      : "";
    return `${head}now ${names("current", st.course)}; next ${names("next", st.course)}`;
  });
  return `the last record that holds milestones is ${last.id}, recorded ${last.record.recorded_at}: ${parts.join(" / ")}`;
}

function milestonesLine(d: BoardDeclaration): string {
  const n = d.effort.milestones?.length ?? 0;
  return n === 0 ? "none declared" : `${count(n, "milestone")} declared`;
}

function axisLine(input: BoardGuideInput): string {
  if (input.board.status !== "declared") return "";
  const { declaration: d, previous } = input.board;
  const head = `version ${d.axis.version}, due a review every ${count(d.axis.review_due_days, "day")}`;
  const { lastReview } = previous;
  if (lastReview.status === "found") {
    const day =
      todayIn(d.effort.time_zone, new Date(lastReview.record.recorded_at)) ??
      new Date(lastReview.record.recorded_at).toISOString().slice(0, 10);
    return `${head}; last reviewed ${day} by ${shown(lastReview.record.judged_by.model)} (record ${lastReview.id})`;
  }
  if (lastReview.status === "unreadable") {
    return `${head}; the last review is not known (a record cannot be read)`;
  }
  const seed = d.axis.seed_review;
  if (seed !== undefined && isCalendarDate(seed.date)) {
    return `${head}; last reviewed ${seed.date} by ${shown(seed.model)} (seed_review in board.yaml)`;
  }
  return input.board.recordCount === 0 && previous.last.status === "none"
    ? `${head}; no review on record (the first record is the first review: give it an axis_review, step 2b; its triggers are the letters axis.reasons gives, and "a" too when the components were registered for it: registering clears (a), but (a) led to the review)`
    : `${head}; no review on record (measure's axis section says whether one is due)`;
}

// How each declared observation is made, and how it is written down.
function observeSteps(
  observe: readonly BoardObserve[],
  groups: NonNullable<BoardDeclaration["observe_groups"]>,
  go: string,
  line: (...lines: string[]) => void,
  block: (...lines: string[]) => void,
): void {
  if (observe.length === 0) {
    line(
      "This board declares nothing to observe outside basou. If a lane reaches its users through something outside the repos (a package registry, a release, a site, a production database), declare it under `observe` (board_version 2 on, 3 for `http`, `github_check`, an observation's `notes` and a key with `.`, and 4 for an observation's `lane`, `observe_groups` and an `http` observation's `json_count_pointer` and `json_capture_pointer`) through an axis review (step 2b).",
      "",
    );
    return;
  }
  line(
    `Read only: these commands write nothing and change nothing. Make each one, and write it under its key in \`observed\` as \`{ "value": <value>, "observed_at": <when>, "source": <what you asked> }\`${observe.some((o) => o.kind === "http") ? "; the block of the `http` observations prints these whole entries, by key" : ""}. \`observed_at\` is when you made it, or tried to, with its offset, such as \`date -u +%Y-%m-%dT%H:%M:%SZ\` prints. Record takes a date alone too, but a date keeps no time, and the board page shows it as written, which can read a day apart from when the board was recorded: write the time, for an observation not made as well. When it cannot be made (a command failed, nothing to read, no answer), write \`"value": null\` and an \`"error"\` saying why, and still the \`observed_at\` of when you tried: record refuses one left empty. The board then shows it as not confirmed, with the previous record's value. Never carry an old value forward as today's. Keep the keys: they join each value to the previous record's.`,
    "",
    "Write a value as the command printed it, in the shape its kind gives it below: record refuses another, such as a number given as a string, a string with a space or a line break at either end, or an `http` status that is not a response's (100 to 599). A `manual` value is the operator's answer, as any JSON value.",
    "",
    "What each kind gives:",
    "",
  );
  const kinds = BOARD_OBSERVE_KINDS.filter((kind) => observe.some((o) => o.kind === kind));
  for (const kind of kinds) line(`- \`${kind}\`: ${kindText(kind)}`);
  line("");
  const http = observe.filter(
    (o): o is Extract<BoardObserve, { kind: "http" }> => o.kind === "http",
  );
  if (http.length > 0) httpBlock(http, go, line, block);
  // The notes a group gives several observations, said once, and pointed to
  // from each observation the group names.
  const groupsOf = new Map<string, string[]>();
  if (groups.length > 0) {
    line("What to mind when making several of them, said once for those it names:", "");
    for (const group of groups) {
      const named = group.keys.map(codeSpan).join(", ");
      const [first, ...rest] = group.notes;
      if (rest.length === 0) line(`- mind, for ${named}: ${shown(first ?? "")}`);
      else {
        line(`- mind, for ${named}:`);
        for (const note of group.notes) line(`  - ${shown(note)}`);
      }
      for (const key of new Set(group.keys)) {
        groupsOf.set(key, [...(groupsOf.get(key) ?? []), named]);
      }
    }
    line("");
  }
  for (const o of observe) {
    line(`#### \`${o.key}\` (${o.kind})`, "");
    switch (o.kind) {
      case "npm_version":
        line(`The version of ${codeSpan(o.package)} published on npm (its \`latest\` tag):`);
        block(`npm view ${shellWord(o.package)} version; echo "exit=$?"`);
        line(`Source: ${codeSpan(sourceOf(o))}.`, "");
        break;
      case "github_release":
        line(`The latest release of ${codeSpan(o.repo)} on GitHub:`);
        block(
          `gh release view --repo ${shellWord(o.repo)} --json tagName -q .tagName; echo "exit=$?"`,
        );
        line(`Source: ${codeSpan(sourceOf(o))}.`, "");
        break;
      case "github_open_issues":
      case "github_open_prs": {
        const what = o.kind === "github_open_issues" ? "issue" : "pr";
        line(
          `How many ${what === "issue" ? "issues" : "pull requests"} of ${codeSpan(o.repo)} are open:`,
        );
        block(
          `gh ${what} list --repo ${shellWord(o.repo)} --state open --limit 1000 --json number -q length; echo "exit=$?"`,
        );
        line(`Source: ${codeSpan(sourceOf(o))}.`, "");
        break;
      }
      case "github_ci":
        line(
          `How the latest run of the workflow ${codeSpan(o.workflow)} on ${codeSpan(o.branch)} of ${codeSpan(o.repo)} ended:`,
        );
        block(
          `gh run list --repo ${shellWord(o.repo)} --workflow ${shellWord(o.workflow)} --branch ${shellWord(o.branch)} --limit 1 --json status,conclusion -q '.[0] | if .status == "completed" then .conclusion else .status end'; echo "exit=$?"`,
        );
        line(`Source: ${codeSpan(sourceOf(o))}.`, "");
        break;
      case "github_check":
        line(
          `How the latest check run named ${codeSpan(o.check)} on the head commit of ${codeSpan(o.branch)} of ${codeSpan(o.repo)} ended:`,
        );
        block(
          `gh api ${shellWord(githubCheckEndpoint(o))} -q ${shellWord(CHECK_RUN_STATE)}; echo "exit=$?"`,
        );
        line(
          `An empty line: the head commit of ${codeSpan(o.branch)} has no check run named ${codeSpan(o.check)}. Source: ${codeSpan(sourceOf(o))}.`,
          "",
        );
        break;
      case "page_version":
        line(`The version ${codeSpan(o.url)} shows:`);
        block(
          `${go} && curl -g -fsS --max-time 20 ${shellWord(o.url)} > "$W/page-${o.key}.html"; echo "curl exit=$?"`,
          `${go} && node -e 'let t="";process.stdin.on("data",(d)=>{t+=d}).on("end",()=>{const m=t.replace(/<meta\\b[^>]*\\bname\\s*=\\s*["\\x27]?generator\\b[^>]*>/gi,"").match(/(?<![\\w.])v[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?/);if(m===null){process.exitCode=1}else{console.log(m[0])}})' < "$W/page-${o.key}.html"; echo "exit=$?"`,
        );
        line(`Source: ${codeSpan(sourceOf(o))}.`, "");
        break;
      case "http":
        httpSteps(o, http, line);
        break;
      case "manual":
        line(`Only the operator can make this one: ${shown(o.how)}`, "");
        break;
    }
    if (o.lane !== undefined) {
      line(`- drawn in the lane(s) ${o.lane.map((id) => `\`${id}\``).join(", ")}`);
    }
    for (const note of o.notes ?? []) line(`- mind: ${shown(note)}`);
    for (const named of groupsOf.get(o.key) ?? []) line(`- mind: the notes for ${named} above`);
    line("");
  }
}

// What a kind of observation gives, and how its value is written: said once
// for all the observations of the kind.
function kindText(kind: BoardObserve["kind"]): string {
  switch (kind) {
    case "npm_version":
      return 'the version a package\'s `latest` tag names on npm. Value: the last line of the output, as a string (such as "1.2.3"), with nothing around it.';
    case "github_release":
      return "the tag of a repository's latest release on GitHub. Value: the tag, as a string. No release yet is a null with that as the error.";
    case "github_open_issues":
    case "github_open_prs":
      return "how many are open. Value: the number, as a number. At 1000 there may be more: say so in a footnote.";
    case "github_ci":
      return "how the latest run of a workflow on a branch ended. Value: what it prints, as a string (`success`, `failure`, or the status of a run not finished, such as `in_progress`). Nothing printed (no run) is a null with that as the error.";
    case "github_check":
      return `how the newest check run of a name on the head commit of a branch ended: a check run of a GitHub App, such as a deploy, as well as a job of a workflow. Value: the first line it prints, as a string (\`success\`, \`failure\`, \`cancelled\`, \`skipped\`, or the status of a run not finished, such as \`queued\` or \`in_progress\`). A second line, \`more than ${CHECK_RUNS_PER_PAGE} runs: <n>\`, says the newest run may be on a page not read: keep the first line as the value, and say so in a footnote. An empty line is no check run of that name on the head commit: a null, with the error saying so. A head commit that never started the check (a path filter, \`[skip ci]\` in its commit message, or the app's own rules) gives this too, even when what the check looks after is fine; a job a workflow skipped with \`if:\` is a check run, concluded \`skipped\`. A branch that does not exist exits 1 (HTTP 422): a null with that as the error.`;
    case "page_version":
      return "the first `v<major>.<minor>.<patch>` (with what follows a `-`) a page shows, not right after a letter, digit, underscore or dot, once its generator meta tags are taken out, however they are quoted or cased (they name the site builder's version, not the product's). Value: the version it prints, as a string (such as \"v1.2.3\"). A failed fetch, or no version on the page (exit 1), is a null with that as the error.";
    case "http":
      return `a GET, following up to ${BOARD_HTTP_MAX_REDIRECTS} redirects, with no \`-f\`: a 4xx or 5xx is a value, not an observation not made (the status is what was observed). The block keeps, for each URL, curl's status line and its exit code in W beside the body, and the script reads them: for each observation it prints the whole entry on one line, which the block puts under the observation's key. The value holds \`status\`, \`redirects\` and \`final_url\` (the URL it ended at, with no user, query or fragment: they can carry a token that changes each time, and record refuses a \`final_url\` that has one; a token in the path itself, such as \`;jsessionid=\`, is kept, so make an observation that ends at such a URL \`manual\` instead), and what the observation reads off the body: \`words\`, whether the body holds each word, true or false in the order declared, found as written, character for character, with HTML entities not decoded; \`count\`, how many times the count_pattern matches (0 when it does not); \`capture\`, what the first group of the first match of the capture_pattern holds (null when nothing matches, or when the group takes no part). The patterns are matched against the whole body at once, not line by line as a measure's \`pattern\` is, so \`^\` and \`$\` are the body's start and end. A \`json_count_pointer\` or a \`json_capture_pointer\` (board_version 4 on) reads the body as JSON, once: each is a JSON pointer (RFC 6901), written as a \`json_length\` measure's \`pointer\` is, and points at one place in it, with no filter and no sum. \`json_count\` is how many entries the array, or members the object, it points at has (0 for an empty one); \`json_capture\` is the string (as it is), the number, or the true or false it points at. Each is null, and the other reads are kept, when the body is not JSON, or the pointer points at nothing, at JSON's null, or at what the read does not take: for \`json_count\` anything but an array or an object, for \`json_capture\` an array, an object, a number beyond -9007199254740991 to 9007199254740991 (a large id is better taken as a string by a \`capture_pattern\`), or a string with a control character or one a terminal hides. When the status is not 2xx the body is not read, and each read is a null, not a list of nulls: an error page's text is not the page's. When curl exits other than 0 (the name does not resolve, TLS fails, 20 seconds pass, more than ${BOARD_HTTP_MAX_REDIRECTS} redirects: exit 47), its status is not one of an HTTP response (100 to 599, such as a server answering 600), the URL it ended at is not an http or https one, or the body cannot be read, the value is null and the error says why. An entry escapes what a terminal would act on or hide (a line separator, a direction mark), as JSON does a line break: the value read is the same.`;
    case "manual":
      return "only the operator can make it. Ask the operator, and do not make it yourself. Ask once, in one message, for all the manual observations of this record: for each key, what they can do as it is written (the line to run and where to run it, or the page to open) and what to send back; when one line answers several keys, give it once and say which keys it answers. With no answer this time, write a null, say so as the error, and give the time you asked as `observed_at`. Source: `the operator`. When the operator tells you to make it yourself, make it as they said and write that in the source instead, such as `ran <the command> as the operator asked`.";
  }
}

// The stages and lanes as the declaration has them, and the principles of judging.
function judging(d: BoardDeclaration, line: (...lines: string[]) => void): void {
  line(
    "The six stages come in order: a stage is not reached before the one before it, so the board shows where each lane stops. What each means on this board, and what to look at:",
    "",
  );
  for (const id of BOARD_STAGE_IDS) {
    const stage = d.stages[id];
    line(`- ${id}: ${shown(stage.meaning)}`);
    for (const look of stage.look ?? []) line(`  - look at: ${shown(look)}`);
    for (const note of stage.notes ?? []) line(`  - mind: ${shown(note)}`);
  }
  line(
    "",
    "04 (merged) and 05 (open, in users' hands) are apart on purpose: what is merged but not published is used by no one. There is more than one way out, and one closed is enough to make 05 `part` or `blocked`.",
    "",
    "The states of a cell, and when to give each (what each state means is fixed in basou's board.md, docs/spec/board.md in its repository, section 3.3):",
    "",
    "- `done` (drawn \u25cf): when the stage's condition is met",
    "- `part` (\u25d0): when it is met for some of the lane's surfaces or features, not all: when you confirmed it met for at least one surface (or feature). When what is left could not be confirmed, rather than found not met, write in the cell's `unconfirmed` what of it could not be confirmed and who or what could confirm it",
    "- `blocked` (\u25a0): when it is stuck here, what the next step needs missing. Give a reason saying what",
    "- `shelved` (\u2298): when it was stopped on purpose, by a settled decision. Give a reason naming that decision. Not a failure",
    "- `none` (\u25cb): when it is not started",
    "- `unverified` (?): when you confirmed it met for no surface, and a surface is left that you cannot confirm from where you judge (a run only another workspace can make, or a screen only the operator can see and did not check this time), a surface you checked and found not met included. Give a reason saying who or what could confirm it. Not when this board could check it and you did not: measure it, or say in a footnote why not. When the operator did check, judge by what they saw. A screen the operator would check at every record is better declared as a `manual` observation (through step 2b): their answer is then kept in the record",
    "",
    "Principles:",
    "",
    '1. Do not judge a stage generously. "Mostly works" is `part`, not `done`: the board is worth what it says about what has not arrived.',
    "2. What is not committed is not 04. Work left in a working tree stops at 03: written is not merged. A repo's `ahead` above 0 is commits not in its `base`, which are not only commits not pushed: a branch pushed and not merged has them, and so has one merged as other commits (a squash or a rebase). Read it with `branch` before judging 04; when `fetched_at` is null or old, it may be old too.",
    "3. Give a stuck cell its reason in one sentence. A reason you cannot write means the judgement is early.",
    "4. Do not paint a shelved cell red. Shelving is a decision; blaming it makes stopping harder and bends judgement.",
    "5. Do not mix estimates and measurements. Plans and estimates are not results: name them in a footnote. The milestones of `course` are no plan of yours: they are a copy of what the operator decided, written where step 6 says.",
    "6. When a number falls, find out why. Counts of files or commands rarely fall: the measuring may have broken, or a repo is in another state. Decisions and output tokens fall when `basou refresh` re-imports sessions and leaves out what their transcripts copied from an older one: its line says how many fewer. When you know why a number fell, say so in `prose.footnotes`: the next one to judge cannot see the views the refresh overwrote.",
    "7. Do not bend a stage to get a record through. A stage left behind before a later one done is recorded as an order anomaly and shown, not refused: if that is the fact, write it.",
    "",
    "Where judging goes wrong most: 04 taken for 05; uncommitted work counted as 04; `blocked` and `shelved` mixed up (stuck, or stopped on purpose); `unverified` given where a surface was confirmed met (that is `part`, with `unconfirmed`); `part` given where no surface was confirmed met; what cannot be confirmed pushed into `blocked`; a stage given generously.",
    "",
    "The lanes, in the board's order, with what to mind for each:",
    "",
  );
  for (const lane of d.lanes) {
    const about = lane.about === undefined ? "" : `: ${shown(lane.about)}`;
    line(`- \`${lane.id}\` ${shown(lane.name)}${about}`);
    for (const note of lane.notes ?? []) line(`  - mind: ${shown(note)}`);
  }
  line("");
}

// A word of a source as a shell reads it: as it is when it holds only what a
// shell takes literally, so that a plain name reads as before, and quoted as
// the command quotes it otherwise (a github_check endpoint, with '?' and '&').
function sourceWord(text: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : shellWord(text);
}

// What an observation's source says: the command, the page, or the operator.
// A command's arguments are quoted where the command quotes them to ask the
// same thing.
function sourceOf(o: BoardObserve): string {
  switch (o.kind) {
    case "npm_version":
      return `npm view ${sourceWord(o.package)} version`;
    case "github_release":
      return `gh release view --repo ${sourceWord(o.repo)}`;
    case "github_open_issues":
      return `gh issue list --repo ${sourceWord(o.repo)} --state open`;
    case "github_open_prs":
      return `gh pr list --repo ${sourceWord(o.repo)} --state open`;
    case "github_ci":
      return `gh run list --repo ${sourceWord(o.repo)} --workflow ${sourceWord(o.workflow)} --branch ${sourceWord(o.branch)}`;
    case "github_check":
      return `gh api ${sourceWord(githubCheckEndpoint(o))}`;
    case "page_version":
    case "http":
      return o.url;
    case "manual":
      return "the operator";
  }
}

// What reads what an http observation's GET got, from the files the block of
// the http observations leaves in W for its URL (curl's exit code, its status
// line and the body), and prints the observation's entry for the record's
// input on one line: the value, or a null and why. The arguments come after
// `--`, so none is read as an option of node's: where the files are, the URL (the source), the count_pattern, the
// capture_pattern, the json_count_pointer and the json_capture_pointer (each
// '' when not declared; a pointer as a JSON string, so that the whole body's
// pointer "" is not taken for none), and the words. Curl's status
// line is read from a file, never passed as an argument: the URL it ended at
// is not a value of the declaration's. Of that URL only the scheme, the host
// (with a port that is not the scheme's own) and the path are kept: a user, a
// query or a fragment may carry a token made anew each time, as one behind a
// sign-in does, which would move the value at every record and put the token
// in the record. The body is read only when the status is 2xx, decoded once
// all of it is read, so a character is never cut where a chunk ends, and with
// a leading BOM taken off; nothing else of it is decoded.
// An empty match would count positions, not matches: it is no observation,
// and so is a status no response has (curl prints what a server answers, 600
// too). A pointer reads a body that is JSON, parsed once, as a json_length
// reads a file: an array by a position written as a whole number with no
// leading 0, an object by a member of its own; a body that is not JSON, or a
// pointer that points at nothing or at what the value does not take, gives a
// null for that read alone. What a json_capture takes: a string with no
// control character and none a terminal hides, a number a double holds as
// exactly as an integer, and true or false; anything else is null, so that
// what the script prints is what record takes. The line escapes what a
// terminal would act on or hide, as jsonText does. Written with no ' and no
// backslash, so that it is one single-quoted word.
const HTTP_SCRIPT = [
  'const fs = require("fs");',
  'const [at, url, count, capture, jsonCount, jsonCapture, ...words] = process.argv.slice(process.argv.indexOf("--") + 1);',
  "const hidden = (n) => (n >= 0x7f && n <= 0x9f) || n === 0x61c || (n >= 0x200b && n <= 0x200f) || (n >= 0x2028 && n <= 0x202e) || (n >= 0x2060 && n <= 0x2069) || n === 0xfeff;",
  "const plain = (s) => [...s].every((c) => c.codePointAt(0) > 0x1f && !hidden(c.codePointAt(0)));",
  'const point = (doc, p) => { if (p === "") return doc; let c = doc; for (const raw of p.slice(1).split("/")) { const k = raw.replace(/~1/g, "/").replace(/~0/g, "~"); if (Array.isArray(c)) { if (!/^(0|[1-9][0-9]*)$/.test(k)) return undefined; c = c[Number(k)]; } else if (c !== null && typeof c === "object") { if (!Object.hasOwn(c, k)) return undefined; c = c[k]; } else return undefined; } return c; };',
  'const shown = (s) => [...s].map((c) => (hidden(c.codePointAt(0)) ? String.fromCharCode(92) + "u" + c.codePointAt(0).toString(16).padStart(4, "0") : c)).join("");',
  "const print = (value, error) => console.log(shown(JSON.stringify({ value, observed_at: new Date().toISOString(), source: url, ...(error === undefined ? {} : { error }) })));",
  "const read = () => {",
  'const exit = fs.readFileSync(at + ".exit", "utf8").trim();',
  `if (exit !== "0") return print(null, "curl exit " + exit + (exit === "47" ? ": more than ${BOARD_HTTP_MAX_REDIRECTS} redirects" : exit === "28" ? ": no answer in 20 seconds" : exit === "6" ? ": the name does not resolve" : exit === "7" ? ": no connection" : exit === "3" ? ": the URL is malformed" : exit === "56" ? ": receiving failed, as through a proxy that refuses the host: whether the name resolves is not known" : ""));`,
  'const m = /^([0-9]{3}) ([0-9]+) (.*)$/.exec(fs.readFileSync(at + ".meta", "utf8").trimEnd());',
  'if (m === null) return print(null, "curl printed no status line");',
  "const status = Number(m[1]);",
  'if (status < 100 || status > 599) return print(null, "the status " + m[1] + " is not one of an HTTP response (100 to 599)");',
  "let u; try { u = new URL(m[3]); } catch { u = null; }",
  'if (u === null || (u.protocol !== "http:" && u.protocol !== "https:") || u.host === "") return print(null, "the URL curl ended at is not an absolute http or https URL");',
  'const v = { status, redirects: Number(m[2]), final_url: u.protocol + "//" + u.host + u.pathname };',
  "const ok = status >= 200 && status <= 299;",
  'let t = "";',
  'if (ok && (words.length > 0 || count !== "" || capture !== "" || jsonCount !== "" || jsonCapture !== "")) { try { t = fs.readFileSync(at + ".body", "utf8"); } catch (e) { if (e.code !== "ENOENT") throw e; } if (t.charCodeAt(0) === 0xfeff) t = t.slice(1); }',
  "if (words.length > 0) v.words = ok ? words.map((w) => t.includes(w)) : null;",
  `if (count !== "") { if (!ok) v.count = null; else { let n = 0; for (const x of t.matchAll(new RegExp(count, "${BOARD_HTTP_COUNT_FLAGS}"))) { if (x[0] === "") return print(null, "the count_pattern matched an empty string at " + x.index); n++; } v.count = n; } }`,
  `if (capture !== "") { const x = ok ? new RegExp(capture, "${BOARD_HTTP_CAPTURE_FLAGS}").exec(t) : null; v.capture = x === null || x[1] === undefined ? null : x[1]; }`,
  'let doc; let json = false; if (ok && (jsonCount !== "" || jsonCapture !== "")) { try { doc = JSON.parse(t); json = true; } catch { json = false; } }',
  'if (jsonCount !== "") { const x = json ? point(doc, JSON.parse(jsonCount)) : undefined; v.json_count = Array.isArray(x) ? x.length : x !== null && typeof x === "object" ? Object.keys(x).length : null; }',
  'if (jsonCapture !== "") { const x = json ? point(doc, JSON.parse(jsonCapture)) : undefined; v.json_capture = typeof x === "boolean" || (typeof x === "number" && Math.abs(x) <= Number.MAX_SAFE_INTEGER) || (typeof x === "string" && plain(x)) ? x : null; }',
  "return print(v);",
  "};",
  'try { read(); } catch { print(null, "what curl left in W could not be read"); }',
].join(" ");

// The file the script is written to in W: named by what it holds, so that one
// a basou of another version wrote there is never run instead.
const HTTP_SCRIPT_FILE = `http-read-${createHash("sha256").update(HTTP_SCRIPT).digest("hex").slice(0, 12)}.cjs`;

// A text as Markdown code, as it is: fenced by more backquotes than it
// holds in a row, and padded with a space when it starts or ends with a
// backquote or a space, which the fence would otherwise eat.
function codeSpan(text: string): string {
  const visible = shown(text);
  const longest = Math.max(0, ...(visible.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = /^[` ]|[` ]$/.test(visible) ? " " : "";
  return `${fence}${pad}${visible}${pad}${fence}`;
}

// The API endpoint of the check runs of a github_check observation's name on
// the head commit of its branch. `heads/` names the branch, as the API
// documents it, so a tag or a commit of the same name is never read instead.
// The name and the page size are in the endpoint's query rather than given
// as `-f` fields: gh then takes neither `-f` nor `-X GET`, flags that a
// request writing to the API takes as well, so the command reads as a read
// to whatever approves commands by their flags.
function githubCheckEndpoint(o: Extract<BoardObserve, { kind: "github_check" }>): string {
  return `repos/${o.repo}/commits/heads/${o.branch}/check-runs?check_name=${queryValue(o.check)}&per_page=${CHECK_RUNS_PER_PAGE}`;
}

// A text as a value in the query of a URL: each byte of its UTF-8
// percent-encoded but the letters, digits, '-', '.', '_' and '~' (what
// RFC 3986 leaves unreserved), so that nothing in a check name (a space, '&',
// '#', '%', '+') reads as part of the URL. The API decodes it to the name
// itself. A lone surrogate becomes U+FFFD, as it would be printed as it is.
function queryValue(text: string): string {
  let value = "";
  for (const byte of Buffer.from(text, "utf8")) {
    const c = String.fromCharCode(byte);
    value += /[A-Za-z0-9._~-]/.test(c) ? c : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return value;
}

// How many check runs a github_check observation reads, as one page.
const CHECK_RUNS_PER_PAGE = 100;

// What prints the state of the newest check run listed, as its conclusion
// once it is completed and its status before. The API lists one run for each
// check suite that ran the check, in an order it does not document; with no
// run it prints an empty line. When there are more runs of the name than a
// page holds, a second line says so: the newest may be on a page not read.
const CHECK_RUN_STATE = `(.check_runs | max_by(.id) | if .status == "completed" then .conclusion else .status end), (if .total_count > ${CHECK_RUNS_PER_PAGE} then "more than ${CHECK_RUNS_PER_PAGE} runs: \\(.total_count)" else empty end)`;

// What an http observation reads off a 2xx body, said in its section.
function httpReads(o: Extract<BoardObserve, { kind: "http" }>): string[] {
  const pointed = (pointer: string) =>
    pointer === "" ? "the whole body" : `the pointer ${codeSpan(pointer)}`;
  return [
    ...(o.words === undefined ? [] : [`\`words\` ${o.words.map(codeSpan).join(", ")}`]),
    ...(o.count_pattern === undefined ? [] : [`\`count\` of ${codeSpan(o.count_pattern)}`]),
    ...(o.capture_pattern === undefined ? [] : [`\`capture\` of ${codeSpan(o.capture_pattern)}`]),
    ...(o.json_count_pointer === undefined
      ? []
      : [`\`json_count\` at ${pointed(o.json_count_pointer)}`]),
    ...(o.json_capture_pointer === undefined
      ? []
      : [`\`json_capture\` at ${pointed(o.json_capture_pointer)}`]),
  ];
}

// The observation whose key names the files in W of a URL: the first one
// declared with it, so that a URL several observations declare is got once.
function httpFirstOf(
  o: Extract<BoardObserve, { kind: "http" }>,
  http: readonly Extract<BoardObserve, { kind: "http" }>[],
): Extract<BoardObserve, { kind: "http" }> {
  return http.find((x) => x.url === o.url) ?? o;
}

// How every http observation is made, in one block: the script written to
// W, then, for each URL in the order it is first declared, its GET (its
// status line and exit code kept in W beside the body) and right after it the
// script reading what it got for each observation that declares the URL, so
// that each is stamped when its GET was made; last, the entries the script
// printed, as one JSON object by key. The GETs are made one after another,
// never at once. An observation whose read printed nothing is left out of the
// object. No line fails, so a shell that stops at a failure (set -e) still
// makes every observation: curl's exit code is kept, not returned.
function httpBlock(
  http: readonly Extract<BoardObserve, { kind: "http" }>[],
  go: string,
  line: (...lines: string[]) => void,
  block: (...lines: string[]) => void,
): void {
  const urls = [...new Set(http.map((o) => o.url))];
  line(
    `The \`http\` observations are made by one block, below. It writes the script that reads what a GET got (basou's own, the same for every \`http\` observation, its name changing with what it holds), then, for each URL in the order it is first declared, makes its GET, once for all the observations that declare it, and right after it reads what it got for each of them. It prints one JSON object, the entry of each observation under its key, then \`exit=\`: add its entries to \`observed\`, each as it is.`,
    "",
    `- The GETs are never made at once: requests made at once to one host can be answered 429 (too many requests), which would then be the value. Each GET may take up to 20 seconds, so the block may take a little over ${urls.length * 20} seconds (${count(urls.length, "URL")}): run it with a time limit longer than that where your shell tool stops a command sooner.`,
    "- An observation the object does not hold printed nothing: write it with a null value and an error saying so.",
  );
  const run = (o: Extract<BoardObserve, { kind: "http" }>) => {
    const at = `"$W/http-${httpFirstOf(o, http).key}`;
    // A pointer as a JSON string: the whole body's "" is then not '' (none).
    const pointer = (p: string | undefined) => (p === undefined ? "" : jsonText(p));
    const args = [
      o.url,
      o.count_pattern ?? "",
      o.capture_pattern ?? "",
      pointer(o.json_count_pointer),
      pointer(o.json_capture_pointer),
      ...(o.words ?? []),
    ];
    return `e=$(node "$W/${HTTP_SCRIPT_FILE}" -- ${at}" ${args.map(shellWord).join(" ")}) || true; [ -z "$e" ] || o="$o\${o:+, }"${shellWord(`${jsonText(o.key)}: `)}"$e"`;
  };
  const steps: string[] = [];
  for (const url of urls) {
    const at = `"$W/http-${(http.find((o) => o.url === url) as { key: string }).key}`;
    steps.push(
      `rm -f ${at}.body"; curl -g -sS -L --max-redirs ${BOARD_HTTP_MAX_REDIRECTS} --max-time 20 -o ${at}.body" -w '%{http_code} %{num_redirects} %{url_effective}\\n' ${shellWord(url)} > ${at}.meta" && c=0 || c=$?; echo "$c" > ${at}.exit"`,
    );
    for (const o of http) if (o.url === url) steps.push(run(o));
  }
  block(
    `${go} && printf '%s\\n' '${HTTP_SCRIPT}' > "$W/${HTTP_SCRIPT_FILE}" && o='' && {`,
    ...steps,
    `printf '{%s}\\n' "$o"; }; echo "exit=$?"`,
  );
}

// An http observation's section: what it reads, and that the block above
// makes it.
function httpSteps(
  o: Extract<BoardObserve, { kind: "http" }>,
  http: readonly Extract<BoardObserve, { kind: "http" }>[],
  line: (...lines: string[]) => void,
): void {
  const reads = httpReads(o);
  const first = httpFirstOf(o, http);
  line(
    `A GET of ${codeSpan(o.url)}${reads.length > 0 ? `, reading off a 2xx body ${reads.join(", ")}` : ""}: made by the block of the \`http\` observations above${first === o ? "" : `, with the GET of ${codeSpan(first.key)}`}. Its entry is the one under ${codeSpan(o.key)} in what the block printed. Source: ${codeSpan(sourceOf(o))}.`,
    "",
  );
}

// The record's input to fill in: the previous record's cells beside each
// (null where it has none), or no `previous` with no previous record.
function templateOf(d: BoardDeclaration, previous: BoardPreviousRecords): string {
  const before = new Map<string, { state: string; reason?: string; unconfirmed?: string }>();
  if (previous.last.status === "found") {
    for (const cell of previous.last.record.cells) {
      const { reason, unconfirmed } = cell as { reason?: unknown; unconfirmed?: unknown };
      before.set(`${cell.lane}\0${cell.stage}`, {
        state: cell.state,
        ...(typeof reason === "string" ? { reason } : {}),
        ...(typeof unconfirmed === "string" ? { unconfirmed } : {}),
      });
    }
  }
  const observed = d.observe.map(
    (o) =>
      `    ${jsonText(o.key)}: ${jsonText({ value: null, observed_at: "", source: sourceOf(o) })}`,
  );
  const cells = d.lanes.flatMap((lane) =>
    BOARD_STAGE_IDS.map((stage) => {
      const cell =
        previous.last.status === "found"
          ? {
              lane: lane.id,
              stage,
              state: "",
              previous: before.get(`${lane.id}\0${stage}`) ?? null,
            }
          : { lane: lane.id, stage, state: "" };
      return `    ${jsonText(cell)}`;
    }),
  );
  return [
    "{",
    '  "measure_digest": "",',
    `  "observed": {${observed.length === 0 ? "}," : `\n${observed.join(",\n")}\n  },`}`,
    `  "cells": [\n${cells.join(",\n")}\n  ],`,
    '  "prose": {',
    '    "summary": "",',
    '    "lanes": {},',
    '    "operator_turns": [],',
    '    "footnotes": []',
    `  },${courseTemplate(previous)}`,
    '  "judged_by": { "model": "", "self_reported": true },',
    '  "axis_review": null',
    "}",
  ].join("\n");
}

// The course of the template: each milestone of the last record that held
// one, as a previous to write again and delete, or nothing when there is none.
function courseTemplate(previous: BoardPreviousRecords): string {
  const last = previous.lastCourse;
  if (last?.status !== "found") return "";
  const course = pageCourseSchema.parse(last.record.course);
  if (course === undefined) return "";
  const entries = course.map((m) => {
    const { id, name, state, stream, why, done_when, closed_on, result, source } = m;
    const before = Object.fromEntries(
      Object.entries({ id, name, state, stream, why, done_when, closed_on, result, source }).filter(
        ([, v]) => v !== undefined,
      ),
    );
    return `    ${jsonText({ id: "", name: "", state: "", source: "", previous: before })}`;
  });
  return `\n  "course": [\n${entries.join(",\n")}\n  ],`;
}

// What the guide says when no board is declared yet.
function undeclared(
  input: BoardGuideInput,
  go: string,
  line: (...lines: string[]) => void,
  block: (...lines: string[]) => void,
): void {
  line(
    "## No board is declared yet",
    "",
    `This workspace (${shown(input.anchor)}) declares no board at board/board.yaml. \`basou view\`'s /board page already draws what can be measured without one (the period and effort, the repos, the trail, the components). A judged board (the reach matrix, the lanes, the operator's turns) needs a declaration first.`,
    "",
    "1. Check that no one outside can read this repo: records hold what the trail holds (open tracks, time worked, model names). Step 9 (f) of this guide, once a board is declared, says how; on GitHub it is visibility PRIVATE, no collaborator but the owner and you (the account gh is signed in as), and no invitation. Never keep a board in a repo shared with a client. When this repo is also what a public site or package is built from, check too that board/ stays out of what is built and published (a generator that copies the repo's root into the site publishes the records); when it cannot be checked, ask the operator before going on.",
    "2. Print a board to start from, and save it only where no board is. Never print it straight into board/board.yaml: the shell empties that file before init runs. It is of board_version 4, which a basou before 1.2.0 refuses: a board that uses nothing version 4 adds (an observation's `lane`, `observe_groups`, an `http` observation's `json_count_pointer` and `json_capture_pointer`) can say `board_version: 3`, and is then read by those too.",
  );
  block(`${go} && ${BOARD_INIT_SAVE}; echo "exit=$?"`);
  line(
    "3. Cut the axis, with the operator. The board asks what can be used now and what is stuck, not what was built, and, once the operator decides milestones, where the work is heading (step 6 of the guide, once a board is declared, says how to write them). Replace the sample lane with lanes cut by who uses what, not by repo. Fix what each of the six stages means for this product, keeping 04 (merged) apart from 05 (in users' hands): merged but closed to users is used by no one. Declare under `observe` what is reached outside the repos (a registry, a release, a site). Declare under `effort.milestones` the days to mark on the period and effort chart: only days on which something happened (a release, a launch, the start of the work), each with a `ref` saying where it can be checked, never a plan or a target date, its `date` the day in the board's time zone (.basou/decisions.md dates a decision by its day in UTC); a board moved from another keeps there the milestones it had that happened, and leaves out any that were only planned. Measures, ratios and components may stay empty at first. Every measure is drawn in the board page's table of measures, and one with `lane:` (a lane id, or a list of them) in each of those lanes' sections too.",
    `   ${referenceLine(input)}`,
    "4. Check it until it reads (every problem with it is listed at once):",
  );
  block(`${go} && basou board measure --model "$MODEL" > "$W/measure.txt"; echo "exit=$?"`);
  line(
    '5. Register the components: at first every component the markers find is unacknowledged, and the axis review (a) fires. Give each the lanes it counts in, or `"-"` with a note saying why it counts in none. A directory no built-in marker finds (content, scripts) is registered with a `marker` of its own: a glob, from it, of the files that mark it.',
    "6. Run `basou board guide` again: with a board declared, it prints the steps that judge and record it. The first record is the first review of the axis: give it an `axis_review`.",
    "",
  );
}
