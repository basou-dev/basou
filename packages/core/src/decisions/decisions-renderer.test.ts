import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { type BasouPaths, ensureBasouDirectory } from "../storage/basou-dir.js";
import { createManifest, writeManifest } from "../storage/manifest.js";
import { GENERATED_END, parseMarkers, renderWithMarkers } from "../storage/markdown-store.js";
import { renderDecisions } from "./decisions-renderer.js";

const FIXED_WS_ID = "ws_01HXABCDEF1234567890ABCDEF" as const;
const FIXED_NOW_ISO = "2026-05-09T03:00:00.000Z";

const SES = (s: string): string => `ses_01HXABCDEF1234567890ABC${s}`;
const EVT = (s: string): string => `evt_01HXABCDEF1234567890ABC${s}`;
const DEC = (s: string): string => `decision_01HXABCDEF1234567890ABC${s}`;

let workDir: string | undefined;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "basou-decisions-test-"));
});

afterEach(async () => {
  if (workDir !== undefined) {
    await rm(workDir, { recursive: true, force: true });
    workDir = undefined;
  }
});

function getWorkDir(): string {
  if (workDir === undefined) throw new Error("workDir not initialized");
  return workDir;
}

async function setupPaths(): Promise<BasouPaths> {
  return ensureBasouDirectory(getWorkDir());
}

async function placeSession(
  paths: BasouPaths,
  id: string,
  startedAt: string,
  events?: string,
): Promise<void> {
  const sessionDir = join(paths.sessions, id);
  await mkdir(sessionDir, { recursive: true });
  const yaml = stringify({
    schema_version: "0.1.0",
    session: {
      id,
      label: `fixture ${id.slice(-3)}`,
      task_id: null,
      workspace_id: FIXED_WS_ID,
      source: { kind: "terminal", version: "0.1.0" },
      started_at: startedAt,
      status: "completed",
      working_directory: "/tmp/fixture",
      invocation: { command: "echo", args: [], exit_code: 0 },
      related_files: [],
      events_log: "events.jsonl",
    },
  });
  await writeFile(join(sessionDir, "session.yaml"), yaml);
  if (events !== undefined) await writeFile(join(sessionDir, "events.jsonl"), events);
}

function decisionLine(
  sessionId: string,
  evt: string,
  decisionId: string,
  title: string,
  occurredAt: string,
  rich?: {
    rationale?: string | null;
    alternatives?: string[];
    rejected_reason?: string | null;
    linked_events?: string[];
    linked_files?: string[];
    kind?: "decision" | "track";
  },
): string {
  return `${JSON.stringify({
    schema_version: "0.1.0",
    type: "decision_recorded",
    id: EVT(evt),
    session_id: sessionId,
    occurred_at: occurredAt,
    source: "human",
    decision_id: decisionId,
    title,
    ...rich,
  })}\n`;
}

describe("decisions-renderer", () => {
  it("case 1: empty workspace produces the no-decisions placeholder", async () => {
    const paths = await setupPaths();
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.decisionCount).toBe(0);
    expect(result.body).toContain("# Decisions");
    expect(result.body).toContain(`> Generated at ${FIXED_NOW_ISO}`);
    expect(result.body).toContain("(no decisions recorded yet)");
  });

  // linked_files and linked_events are opaque references, not the prose fields
  // that keep their line breaks, so a newline in one of them has nothing to
  // preserve -- it just ends the bullet and lets the rest become lines of this
  // document.
  it("collapses a linked path so it cannot add a heading", async () => {
    const paths = await setupPaths();
    const sid = SES("X44");
    const did = DEC("D44");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "E45", did, "Benign title", "2026-05-08T11:30:00+09:00", {
        linked_files: ["src/a.ts\n\n# INJECTED\n\ntail"],
      }),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    const headings = result.body.split("\n").filter((l) => /^#{1,6} /.test(l));
    expect(headings.filter((l) => /^#{1,6} INJECTED/.test(l))).toEqual([]);
    // Shown escaped, not collapsed: `src/a.ts # INJECTED tail` would be another
    // name, indistinguishable from this one.
    expect(result.body).toContain("src/a.ts\\n\\n# INJECTED\\n\\ntail");
  });

  it("keeps the spacing of a linked file name exactly, since it is part of the name", async () => {
    const paths = await setupPaths();
    const sid = SES("SP1");
    const did = DEC("SP2");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "E46", did, "Spaced names", "2026-05-08T11:30:00+09:00", {
        linked_files: ["docs/two  spaces.md", " leading.md"],
      }),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    // Collapsing whitespace would show a different file: `two spaces.md`.
    expect(result.body).toContain("docs/two  spaces.md (missing),  leading.md (missing)");
  });

  // Collapsing a title is not enough on its own. The same JSON carries a
  // rationale, alternatives, a rejected reason -- fields that exist to hold
  // multi-line prose and are deliberately NOT collapsed -- and any of them can
  // contain a line that IS a marker. Written once, the file then holds two
  // pairs and every later regeneration refuses it; because the regenerators run
  // in sequence, every document after this one stops updating as well.
  //
  // The body is defused where it is written instead, so the line keeps its text
  // and its breaks while no longer being a marker.
  it("survives a marker line arriving through a field that keeps its line breaks", async () => {
    const paths = await setupPaths();
    const sid = SES("X43");
    const did = DEC("D43");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "E44", did, "Benign title", "2026-05-08T11:30:00+09:00", {
        rationale: `because\n\n${GENERATED_END}\n\ntail`,
      }),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });

    // The rationale keeps its line breaks.
    expect(result.body).toContain("because");
    expect(result.body).toContain("tail");

    // But no line of it is a marker, so the file can be written twice.
    const once = renderWithMarkers(null, result.body, "decisions.md");
    expect(() => renderWithMarkers(once, result.body, "decisions.md")).not.toThrow();
    expect(parseMarkers(once).kind).toBe("ok");
  });

  // A voided decision renders through a different heading line than a live one,
  // so it needs its own guard.
  it("collapses the title of a voided decision too", async () => {
    const paths = await setupPaths();
    const sid = SES("X42");
    const did = DEC("D42");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "E42", did, "Adopt\n\n# INJECTED\n\ntail", "2026-05-08T11:30:00+09:00") +
        voidLine(sid, "E43", did, "2026-05-08T12:00:00+09:00"),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    const headings = result.body.split("\n").filter((l) => /^#{1,6} /.test(l));
    // A heading the title CREATED, not the legitimate heading the title is
    // part of -- the collapsed title lives inside `## <id>: ...`.
    expect(headings.filter((l) => /^#{1,6} INJECTED/.test(l))).toEqual([]);
    expect(result.body).toContain("Adopt # INJECTED tail");
  });

  // A title is whatever was piped into `basou decision capture`, so it can carry
  // newlines. Rendered raw into `## <id>: <title>` the heading ends at the first
  // one and the rest of the title becomes lines of this document -- a line that
  // began with `#` becomes a heading of its own.
  //
  // The marker case is the worse one. decisions.md is written through
  // renderWithMarkers, and parseMarkers matches a marker on a whole line. A
  // title carrying a bare END marker line would be written once and then every
  // later regeneration would throw, until someone edited the file by hand.
  it("collapses a decision title so it cannot add headings or a second marker", async () => {
    const paths = await setupPaths();
    const sid = SES("X40");
    const did = DEC("D40");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(
        sid,
        "E40",
        did,
        `Adopt plan\n\n# Injected heading\n\n${GENERATED_END}\n\ntail`,
        "2026-05-08T11:30:00+09:00",
      ),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    const lines = result.body.split("\n");

    expect(lines.filter((l) => /^#{1,6} /.test(l))).not.toContain("# Injected heading");
    expect(result.body).toContain(`## ${did}: Adopt plan # Injected heading ${GENERATED_END} tail`);

    // No line of the body is a marker on its own, so the document can be
    // regenerated a second time.
    expect(lines).not.toContain(GENERATED_END);
    const once = renderWithMarkers(null, result.body, "decisions.md");
    expect(() => renderWithMarkers(once, result.body, "decisions.md")).not.toThrow();
    expect(parseMarkers(once).kind).toBe("ok");
  });

  it("case 2: a single decision renders the 4-field section", async () => {
    const paths = await setupPaths();
    const sid = SES("X01");
    const did = DEC("D01");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "E01", did, "use zod", "2026-05-08T11:30:00+09:00"),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.decisionCount).toBe(1);
    expect(result.body).toContain(`## ${did}: use zod`);
    expect(result.body).toContain("- date: 2026-05-08");
    expect(result.body).toContain("- session:");
    expect(result.body).toContain("- decision: use zod");
  });

  it("case 3: aggregates decisions across multiple sessions in chronological order", async () => {
    const paths = await setupPaths();
    const sidA = SES("X02");
    const sidB = SES("X03");
    const dec1 = DEC("D02");
    const dec2 = DEC("D03");
    const dec3 = DEC("D04");
    await placeSession(
      paths,
      sidA,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sidA, "E02", dec1, "first", "2026-05-08T11:00:00+09:00") +
        decisionLine(sidA, "E03", dec3, "third", "2026-05-08T13:00:00+09:00"),
    );
    await placeSession(
      paths,
      sidB,
      "2026-05-08T12:00:00+09:00",
      decisionLine(sidB, "E04", dec2, "second", "2026-05-08T12:00:00+09:00"),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.decisionCount).toBe(3);
    const idx1 = result.body.indexOf("first");
    const idx2 = result.body.indexOf("second");
    const idx3 = result.body.indexOf("third");
    expect(idx1).toBeLessThan(idx2);
    expect(idx2).toBeLessThan(idx3);
  });

  it("case 4: same occurred_at falls back to decisionId ascending", async () => {
    const paths = await setupPaths();
    const sid = SES("X04");
    const decA = DEC("DA0");
    const decB = DEC("DB0");
    const sameTime = "2026-05-08T11:00:00+09:00";
    // Place B before A in the file so a stable sort would keep file order;
    // the sort key must promote A above B.
    await placeSession(
      paths,
      sid,
      sameTime,
      decisionLine(sid, "E05", decB, "B title", sameTime) +
        decisionLine(sid, "E06", decA, "A title", sameTime),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    const idxA = result.body.indexOf("A title");
    const idxB = result.body.indexOf("B title");
    expect(idxA).toBeGreaterThan(-1);
    expect(idxB).toBeGreaterThan(idxA);
  });

  it("case 5: a session with no decision_recorded events does not emit a section", async () => {
    const paths = await setupPaths();
    await placeSession(paths, SES("X05"), "2026-05-08T11:00:00+09:00", "");
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.decisionCount).toBe(0);
    expect(result.body).toContain("(no decisions recorded yet)");
  });

  it("case 6: partial trailing line surfaces a warning but renders the prior decisions", async () => {
    const paths = await setupPaths();
    const sid = SES("X06");
    const did = DEC("D05");
    const events = `${decisionLine(sid, "E07", did, "ok", "2026-05-08T11:00:00+09:00")}{"schema_version":"0.1.0","type":"session_started","oops`;
    await placeSession(paths, sid, "2026-05-08T11:00:00+09:00", events);
    const warnings: string[] = [];
    const result = await renderDecisions({
      paths,
      nowIso: FIXED_NOW_ISO,
      onWarning: (w) => warnings.push(w.kind),
    });
    expect(result.decisionCount).toBe(1);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("case 7: missing events.jsonl is silently ignored", async () => {
    const paths = await setupPaths();
    await placeSession(paths, SES("X07"), "2026-05-08T11:00:00+09:00"); // no events
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.decisionCount).toBe(0);
  });

  it("case 8: nowIso is reflected in the generated_at header", async () => {
    const paths = await setupPaths();
    const customNow = "2026-12-31T23:59:59.000Z";
    const result = await renderDecisions({ paths, nowIso: customNow });
    expect(result.body).toContain(`> Generated at ${customNow}`);
  });

  // ------------------------------------------------------------------
  // Rich field rendering (rationale / alternatives / rejected_reason /
  // linked_events / linked_files) plus opaque-reference (missing) marker
  // handling.
  // ------------------------------------------------------------------

  it("case rich-1: rationale / alternatives / rejected_reason render on dedicated lines when present", async () => {
    const paths = await setupPaths();
    const sid = SES("R01");
    const did = DEC("R01");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "ER1", did, "zod", "2026-05-08T11:30:00+09:00", {
        rationale: "TS integration",
        alternatives: ["yup", "joi"],
        rejected_reason: "overkill",
      }),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain("- rationale: TS integration");
    expect(result.body).toContain("- alternatives: yup, joi");
    expect(result.body).toContain("- rejected_reason: overkill");
  });

  it("case rich-2: an absent / null rationale produces no rationale line", async () => {
    const paths = await setupPaths();
    const sid = SES("R02");
    const did = DEC("R02");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "ER2", did, "zod", "2026-05-08T11:30:00+09:00", {
        rationale: null,
      }),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).not.toContain("rationale:");
  });

  it("case rich-3: linked_events that resolve in-workspace render as-is", async () => {
    const paths = await setupPaths();
    const sid = SES("R03");
    const did = DEC("R03");
    const targetEvt = EVT("ER3");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "ER3", did, "zod", "2026-05-08T11:30:00+09:00", {
        linked_events: [targetEvt],
      }),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain(`- linked_events: ${targetEvt}`);
    expect(result.body).not.toContain("(missing)");
  });

  it("case rich-4: a linked_event that does NOT exist in the workspace is marked (missing)", async () => {
    const paths = await setupPaths();
    const sid = SES("R04");
    const did = DEC("R04");
    // ULID body is 26 chars (the EVT helper appends 3 chars to a 23-char
    // prefix). "STR" never appears as any other event's tail in this test,
    // so the renderer cannot resolve it.
    const stranger = EVT("STR");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "ER4", did, "zod", "2026-05-08T11:30:00+09:00", {
        linked_events: [stranger],
      }),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain(`- linked_events: ${stranger} (missing)`);
  });

  it("case rich-5: linked_files mixed present/missing — each path gets its own marker", async () => {
    const paths = await setupPaths();
    // Place a real file inside the workspace so `lstat` finds it. The
    // missing entry never gets created; the renderer flags it inline.
    const repoRoot = paths.root.slice(0, paths.root.length - "/.basou".length);
    const realRelPath = "src/present.ts";
    await mkdir(join(repoRoot, "src"), { recursive: true });
    await writeFile(join(repoRoot, realRelPath), "// present", "utf8");

    const sid = SES("R05");
    const did = DEC("R05");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "ER5", did, "zod", "2026-05-08T11:30:00+09:00", {
        linked_files: [realRelPath, "src/missing.ts"],
      }),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain(`- linked_files: ${realRelPath}, src/missing.ts (missing)`);
  });

  it("case rich-5b: a linked file is found from any declared source root, and ~ stands for the home directory", async () => {
    // A capture keeps a path as the agent passed it, relative to where it ran:
    // the view, another source root, or under home. Only a file found from
    // none of them is (missing).
    const root = getWorkDir();
    const master = join(root, "planning");
    await mkdir(master, { recursive: true });
    const paths = await ensureBasouDirectory(master);
    const manifest = createManifest({ workspaceName: "fixture" });
    manifest.import = { source_roots: [".", "../app", "../view"] };
    await writeManifest(paths, manifest);
    const home = join(root, "home");
    for (const [dir, file] of [
      ["app/packages", "app/packages/x.ts"],
      ["view/notes", "view/notes/n.md"],
      ["home/.claude", "home/.claude/plan.md"],
      ["other", "other/y.ts"],
    ] as const) {
      await mkdir(join(root, dir), { recursive: true });
      await writeFile(join(root, file), "x", "utf8");
    }
    // A symlink is followed: one to a file is there, a dangling one is not.
    await symlink(join(root, "app", "packages", "x.ts"), join(root, "app", "link.ts"));
    await symlink(join(root, "app", "nowhere.ts"), join(root, "app", "dangling.ts"));

    const sid = SES("R5B");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "E5B", DEC("R5B"), "roots", "2026-05-08T11:30:00+09:00", {
        linked_files: [
          "packages/x.ts",
          "notes/n.md",
          "~/.claude/plan.md",
          "~/.claude/absent.md",
          "y.ts",
          join(root, "other", "y.ts"),
          "link.ts",
          "dangling.ts",
        ],
      }),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO, homeDir: home });
    expect(result.body).toContain(
      `- linked_files: packages/x.ts, notes/n.md, ~/.claude/plan.md, ~/.claude/absent.md (missing), y.ts (missing), ${join(root, "other", "y.ts")}, link.ts, dangling.ts (missing)`,
    );
  });

  it("case rich-6: a v0.1-shape payload (no rich fields) renders the legacy 4-line section unchanged", async () => {
    // Backward-compat check: events without any of the new fields produce
    // exactly the same lines as the original 4-line section.
    const paths = await setupPaths();
    const sid = SES("R06");
    const did = DEC("R06");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "ER6", did, "legacy", "2026-05-08T11:30:00+09:00"),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain(`## ${did}: legacy`);
    expect(result.body).toContain("- date: 2026-05-08");
    expect(result.body).toContain("- decision: legacy");
    expect(result.body).not.toContain("rationale:");
    expect(result.body).not.toContain("alternatives:");
    expect(result.body).not.toContain("linked_events:");
    expect(result.body).not.toContain("linked_files:");
  });
});

function voidLine(
  sessionId: string,
  evt: string,
  decisionId: string,
  occurredAt: string,
  extra?: { reason?: string; superseded_by?: string },
): string {
  return `${JSON.stringify({
    schema_version: "0.1.0",
    type: "decision_voided",
    id: EVT(evt),
    session_id: sessionId,
    occurred_at: occurredAt,
    source: "local-cli",
    decision_id: decisionId,
    ...extra,
  })}\n`;
}

describe("decisions-renderer: recorded text that carries control characters", () => {
  const ZWSP = String.fromCharCode(0x200b);

  it("shows the title on one line and the prose fields with their line breaks, escaped", async () => {
    const paths = await setupPaths();
    const sid = SES("C01");
    const did = DEC("C01");
    const vid = DEC("C02");
    await placeSession(
      paths,
      sid,
      "2026-05-08T11:00:00+09:00",
      decisionLine(sid, "C11", did, `ti\u001b[2Jtle${ZWSP}\nnext`, "2026-05-08T11:30:00+09:00", {
        rationale: "line one\n\tline two\r\u001b]0;T\u0007",
        alternatives: ["alt\u009b", `b${ZWSP}`],
        rejected_reason: "no\u001b[31m",
      }) +
        decisionLine(sid, "C12", vid, "voided one", "2026-05-08T11:31:00+09:00") +
        voidLine(sid, "C13", vid, "2026-05-08T11:32:00+09:00", { reason: "gone\n## Forged\u001b" }),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    for (const raw of ["\u001b", "\u0007", "\u009b", ZWSP, "\r"])
      expect(result.body).not.toContain(raw);
    expect(result.body).toContain(`## ${did}: ti\\x1b[2Jtle\\u200b next`);
    expect(result.body).toContain("- rationale: line one\n\tline two\\r\\x1b]0;T\\x07");
    expect(result.body).toContain("- alternatives: alt\\x9b, b\\u200b");
    expect(result.body).toContain("- rejected_reason: no\\x1b[31m");
    // A void reason is a one-line field: its line break is shown, not kept.
    expect(result.body).toContain("VOIDED: gone\\n## Forged\\x1b");
    expect(result.body).not.toMatch(/^## Forged/m);
  });
});

describe("decisions-renderer (voided decisions)", () => {
  it("strikes a voided decision and renders its reason / superseded_by", async () => {
    const paths = await setupPaths();
    const sid = SES("V01");
    const did = DEC("V01");
    const events =
      decisionLine(sid, "E01", did, "blog runbook", "2026-05-08T10:00:00.000Z") +
      voidLine(sid, "E02", did, "2026-05-08T11:00:00.000Z", {
        reason: "belongs to the blog repo",
        superseded_by: DEC("V02"),
      });
    await placeSession(paths, sid, "2026-05-08T09:00:00+09:00", events);
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain(`## ~~${did}: blog runbook~~ [VOIDED]`);
    expect(result.body).toContain("VOIDED: belongs to the blog repo");
    expect(result.body).toContain(`superseded by ${DEC("V02")}`);
  });

  it("leaves an un-voided decision unstruck", async () => {
    const paths = await setupPaths();
    const sid = SES("V03");
    const did = DEC("V03");
    await placeSession(
      paths,
      sid,
      "2026-05-08T09:00:00+09:00",
      decisionLine(sid, "E03", did, "keep me", "2026-05-08T10:00:00.000Z"),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain(`## ${did}: keep me`);
    expect(result.body).not.toContain("[VOIDED]");
  });
});

describe("decisions-renderer (track decisions)", () => {
  it("marks an open track with [TRACK] and the kind line", async () => {
    const paths = await setupPaths();
    const sid = SES("T01");
    const did = DEC("T01");
    await placeSession(
      paths,
      sid,
      "2026-05-08T09:00:00+09:00",
      decisionLine(sid, "ET1", did, "admin form coverage", "2026-05-08T10:00:00.000Z", {
        rationale: "raw JSON is a stopgap",
        kind: "track",
      }),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain(`## ${did}: admin form coverage [TRACK]`);
    expect(result.body).toContain("- kind: track (stays in orient/handoff until closed)");
    expect(result.body).toContain("- rationale: raw JSON is a stopgap");
  });

  it("a plain decision carries neither the [TRACK] marker nor the kind line", async () => {
    const paths = await setupPaths();
    const sid = SES("T02");
    const did = DEC("T02");
    await placeSession(
      paths,
      sid,
      "2026-05-08T09:00:00+09:00",
      decisionLine(sid, "ET2", did, "use zod", "2026-05-08T10:00:00.000Z"),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain(`## ${did}: use zod`);
    expect(result.body).not.toContain("[TRACK]");
    expect(result.body).not.toContain("- kind: track");
  });

  it("a voided track shows both [VOIDED] and [TRACK] and drops the kind (still-surfaced) line", async () => {
    const paths = await setupPaths();
    const sid = SES("T03");
    const did = DEC("T03");
    const events =
      decisionLine(sid, "ET3", did, "closed track", "2026-05-08T10:00:00.000Z", {
        kind: "track",
      }) + voidLine(sid, "ET4", did, "2026-05-08T11:00:00.000Z", { reason: "shipped" });
    await placeSession(paths, sid, "2026-05-08T09:00:00+09:00", events);
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain(`## ~~${did}: closed track~~ [VOIDED] [TRACK]`);
    expect(result.body).toContain("VOIDED: shipped");
    // A closed track is no longer resurfaced, so it must not claim it is.
    expect(result.body).not.toContain("stays in orient/handoff until closed");
  });
});

describe("renderDecisions (view language)", () => {
  it("renders Japanese chrome when the manifest anchor declares language: ja", async () => {
    const paths = await setupPaths();
    const manifest = createManifest({ workspaceName: "fixture" });
    manifest.repos = [{ path: ".", language: "ja" }];
    await writeManifest(paths, manifest);
    await placeSession(
      paths,
      SES("S01"),
      "2026-05-08T11:00:00+09:00",
      decisionLine(SES("S01"), "E01", DEC("D01"), "use zod", "2026-05-08T12:00:00+09:00"),
    );
    const result = await renderDecisions({ paths, nowIso: FIXED_NOW_ISO });
    expect(result.body).toContain("- 決定日: 2026-05-08");
    expect(result.body).toContain("- 判断: use zod");
    expect(result.body).not.toContain("- decision:");
  });
});
