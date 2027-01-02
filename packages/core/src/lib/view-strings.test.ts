import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Manifest } from "../schemas/manifest.schema.js";
import { type BasouPaths, ensureBasouDirectory } from "../storage/basou-dir.js";
import { createManifest, writeManifest } from "../storage/manifest.js";
import {
  boardPageStrings,
  hookNoticeStrings,
  isPositionBoardLine,
  isPositionNearbyLine,
  isPositionPushLine,
  presetStrings,
  resolveAnchorContentLanguage,
  resolveRepoContentLanguage,
  resolveViewLanguage,
  resolveViewLanguageFromPaths,
  viewStrings,
} from "./view-strings.js";

type RepoEntry = NonNullable<Manifest["repos"]>[number];

function manifestWithRepos(repos: RepoEntry[]): Pick<Manifest, "repos"> {
  return { repos };
}

describe("resolveViewLanguage", () => {
  it("defaults to en when there is no manifest", () => {
    expect(resolveViewLanguage(null)).toBe("en");
  });

  it("defaults to en when the manifest declares no roster", () => {
    expect(resolveViewLanguage({})).toBe("en");
  });

  it("defaults to en when the anchor declares no language", () => {
    expect(resolveViewLanguage(manifestWithRepos([{ path: "." }]))).toBe("en");
  });

  it("resolves ja from the anchor repo's declared language", () => {
    expect(resolveViewLanguage(manifestWithRepos([{ path: ".", language: "ja" }]))).toBe("ja");
  });

  it("normalizes the anchor path before matching (./ is the anchor)", () => {
    expect(resolveViewLanguage(manifestWithRepos([{ path: "./", language: "ja" }]))).toBe("ja");
  });

  it("resolves en from an en anchor", () => {
    expect(resolveViewLanguage(manifestWithRepos([{ path: ".", language: "en" }]))).toBe("en");
  });

  it("resolves en+ja to en (one chrome language; en is the shared floor)", () => {
    expect(resolveViewLanguage(manifestWithRepos([{ path: ".", language: "en+ja" }]))).toBe("en");
  });

  it("ignores non-anchor repos' languages (the workspace speaks the anchor's language)", () => {
    expect(
      resolveViewLanguage(
        manifestWithRepos([
          { path: ".", language: "en" },
          { path: "../sibling", language: "ja" },
        ]),
      ),
    ).toBe("en");
    expect(resolveViewLanguage(manifestWithRepos([{ path: "../sibling", language: "ja" }]))).toBe(
      "en",
    );
  });
});

describe("resolveViewLanguageFromPaths", () => {
  let workDir: string | undefined;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "basou-view-strings-test-"));
  });

  afterEach(async () => {
    if (workDir !== undefined) {
      await rm(workDir, { recursive: true, force: true });
      workDir = undefined;
    }
  });

  async function setupPaths(): Promise<BasouPaths> {
    if (workDir === undefined) throw new Error("workDir not initialized");
    return ensureBasouDirectory(workDir);
  }

  it("defaults to en when the manifest is missing (never breaks a render)", async () => {
    const paths = await setupPaths();
    expect(await resolveViewLanguageFromPaths(paths)).toBe("en");
  });

  it("resolves ja from a manifest whose anchor declares ja", async () => {
    const paths = await setupPaths();
    const manifest = createManifest({ workspaceName: "fixture" });
    manifest.repos = [{ path: ".", language: "ja" }];
    await writeManifest(paths, manifest);
    expect(await resolveViewLanguageFromPaths(paths)).toBe("ja");
  });
});

describe("viewStrings", () => {
  it("returns distinct chrome per language while sharing the key shape", () => {
    const en = viewStrings("en");
    const ja = viewStrings("ja");
    expect(en.orientation.headingWhere).toBe("## Where you are now");
    expect(ja.orientation.headingWhere).toBe("## 今どこにいる");
    expect(en.handoff.headingSessions).toBe("## Sessions");
    expect(ja.handoff.headingSessions).toBe("## セッション一覧");
  });

  it("localizes relative ages", () => {
    const now = new Date("2026-05-09T03:00:00.000Z");
    const en = viewStrings("en");
    const ja = viewStrings("ja");
    expect(en.relativeAge("2026-05-08T00:30:00.000Z", now)).toBe("1d 2h ago");
    expect(ja.relativeAge("2026-05-08T00:30:00.000Z", now)).toBe("1日2時間前");
    expect(en.relativeAge(null, now)).toBe("(unknown)");
    expect(ja.relativeAge(null, now)).toBe("(不明)");
    expect(en.relativeAge("2026-05-09T02:59:30.000Z", now)).toBe("just now");
    expect(ja.relativeAge("2026-05-09T02:59:30.000Z", now)).toBe("たった今");
  });

  // Sweep every parameterized table entry in BOTH languages: a table entry that
  // throws or renders empty would corrupt a view at runtime, and the renderers
  // only exercise the branches a given fixture hits. This also keeps the two
  // tables honest — each function must produce a non-empty line for plausible
  // inputs, whichever language is selected.
  it("every parameterized entry renders a non-empty line in both languages", () => {
    const now = new Date("2026-05-09T03:00:00.000Z");
    for (const lang of ["en", "ja"] as const) {
      const t = viewStrings(lang);
      const rendered: string[] = [
        // relativeAge branch matrix: unknown / future / just-now / m / h / h+m / d / d+h
        t.relativeAge(null, now),
        t.relativeAge("2026-05-09T04:00:00.000Z", now),
        t.relativeAge("2026-05-09T02:59:30.000Z", now),
        t.relativeAge("2026-05-09T02:30:00.000Z", now),
        t.relativeAge("2026-05-09T01:00:00.000Z", now),
        t.relativeAge("2026-05-09T01:30:30.000Z", now),
        t.relativeAge("2026-05-07T03:00:00.000Z", now),
        t.relativeAge("2026-05-07T01:00:00.000Z", now),
        t.common.decisionOtherSessionNote("ses_0123456789"),
        t.orientation.headingRecent(5),
        t.orientation.inFlightTasksHeading(1, 2),
        t.orientation.plannedTasksLine(1),
        t.orientation.plannedTasksLine(2),
        t.orientation.listOverflow(1, null),
        t.orientation.listOverflow(2, "basou approval list"),
        t.orientation.recentOverflow(1),
        t.orientation.recentOverflow(2),
        t.orientation.withheldNotice(1),
        t.orientation.withheldNotice(2),
        t.orientation.withheldLines(1),
        t.orientation.withheldLines(2),
        t.orientation.pendingApprovalsHeading(1),
        t.orientation.suspectSessionsHeading(1),
        t.orientation.openTracksHeading(1),
        t.orientation.decisionStaleNote("1h ago"),
        t.orientation.outOfRootWarning(1, "a.ts"),
        t.orientation.nextStepRecordedLabel("1h ago"),
        t.orientation.noteStaleNote("1h ago"),
        t.orientation.bannerUnverifiable(1),
        t.orientation.bannerStale("2 new"),
        t.orientation.partNew(2),
        t.orientation.partUpdated(1),
        ...t.orientation.verdictUnverifiable(1),
        ...t.orientation.verdictStale("2 new"),
        ...t.orientation.verdictUpdatedOnly(1),
        t.orientation.verdictSuspectsAlso(1),
        ...t.orientation.verdictEmpty,
        ...t.orientation.verdictUnprobed("1h ago", "terminal"),
        t.orientation.verdictCurrent("1h ago", "terminal", false),
        t.orientation.verdictCurrent("1h ago", "terminal", true),
        t.orientation.verdictSuspectsCaveat(1),
        t.orientation.boardLine(undefined, null),
        t.orientation.boardLine(null, 1),
        t.orientation.boardLine({ date: "2026-05-08", age: "1d ago" }, 2),
      ];
      for (const line of rendered) {
        expect(typeof line).toBe("string");
        expect(line.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("resolveRepoContentLanguage", () => {
  it("resolves ja only from an explicit ja declaration", () => {
    expect(resolveRepoContentLanguage("ja")).toBe("ja");
    expect(resolveRepoContentLanguage("en")).toBe("en");
    expect(resolveRepoContentLanguage("en+ja")).toBe("en");
    expect(resolveRepoContentLanguage(undefined)).toBe("en");
  });
});

describe("resolveAnchorContentLanguage", () => {
  it("follows the anchor-flagged entry's language", () => {
    expect(
      resolveAnchorContentLanguage([{ anchor: true, language: "ja" }, { language: "en" }]),
    ).toBe("ja");
    expect(
      resolveAnchorContentLanguage([{ anchor: true, language: "en+ja" }, { language: "ja" }]),
    ).toBe("en");
  });

  it("defaults to en with no anchor entry or no anchor language", () => {
    expect(resolveAnchorContentLanguage([])).toBe("en");
    expect(resolveAnchorContentLanguage([{ language: "ja" }])).toBe("en");
    expect(resolveAnchorContentLanguage([{ anchor: true }])).toBe("en");
  });

  it("first-wins when more than one entry carries the anchor flag (declared order)", () => {
    expect(
      resolveAnchorContentLanguage([
        { anchor: true, language: "ja" },
        { anchor: true, language: "en" },
      ]),
    ).toBe("ja");
    expect(resolveAnchorContentLanguage([{ anchor: true }, { anchor: true, language: "ja" }])).toBe(
      "en",
    );
  });
});

describe("boardPageStrings", () => {
  it("says under Claude's and Codex's time that each counts an overlap once, in both languages", () => {
    expect(boardPageStrings("en").effort.toolUnion).toBe(
      "overlaps counted once, not a sum of sessions",
    );
    expect(boardPageStrings("ja").effort.toolUnion).toBe(
      "重なりは 1 回だけ数えた時間（session ごとの合計ではない）",
    );
  });
});

describe("presetStrings", () => {
  // Same rationale as the viewStrings sweep: exercise every parameterized entry
  // in BOTH languages so a table entry that throws or renders empty cannot ship,
  // and the label maps cover every enum branch.
  it("every parameterized entry renders a non-empty string in both languages", () => {
    for (const lang of ["en", "ja"] as const) {
      const t = presetStrings(lang);
      const rendered: string[] = [
        t.repoBlock.visibilityLabel("public"),
        t.repoBlock.visibilityLabel("private"),
        t.repoBlock.visibilityLabel("future-public"),
        t.repoBlock.visibilityLabel(undefined),
        t.repoBlock.sourceLanguageLabel("en"),
        t.repoBlock.sourceLanguageLabel("ja"),
        t.repoBlock.sourceLanguageLabel("en+ja"),
        t.repoBlock.sourceLanguageLabel(undefined),
        t.repoBlock.publishKindLabel("web"),
        t.repoBlock.publishKindLabel("npm"),
        t.repoBlock.publishVisibilityLabel("public"),
        t.repoBlock.publishVisibilityLabel("private"),
        t.repoBlock.publishVisibilityLabel("future-public"),
        t.repoBlock.publishVisibilityLabel(undefined),
        t.repoBlock.contentLanguageLabel("en+ja"),
        t.repoBlock.contentLanguageLabel(undefined),
        t.viewBlock.selfNote("ws"),
        t.viewBlock.aggregates(0),
        t.viewBlock.aggregates(3),
        t.anchorStarter.identityLine("Acme"),
        t.anchorStarter.viewPointerLine("acme-workspace"),
        ...t.anchorStarter.policyTodo,
      ];
      for (const line of rendered) {
        expect(typeof line).toBe("string");
        expect(line.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("hookNoticeStrings", () => {
  const cases = [
    { decisions: true, review: false },
    { decisions: false, review: true },
    { decisions: true, review: true },
  ];

  it("names what is missing, and only that, in each language", () => {
    const words = {
      en: { decisions: "no decisions or next step", review: "no review of what it shipped" },
      ja: { decisions: "判断も次の一手も", review: "出荷した変更のレビュー" },
    };
    for (const language of ["en", "ja"] as const) {
      for (const missing of cases) {
        for (const reminder of ["next_message", "not_running", "given"] as const) {
          const text = hookNoticeStrings(language).unrecorded(missing, reminder);
          expect(text.startsWith("basou: ")).toBe(true);
          expect(text).not.toContain("\n");
          expect(text.includes(words[language].decisions)).toBe(missing.decisions);
          expect(text.includes(words[language].review)).toBe(missing.review);
          // Where Codex does not run the hook, the notice says where to look.
          expect(text.includes("basou hook status codex")).toBe(reminder === "not_running");
        }
      }
    }
  });

  it("reads as whole sentences", () => {
    const both = { decisions: true, review: true };
    expect(hookNoticeStrings("en").unrecorded(both, "next_message")).toBe(
      "basou: this session has recorded no decisions or next step, and no review of what it shipped. Codex is reminded with your next message; if you are finishing here, ask it to record that now.",
    );
    expect(hookNoticeStrings("ja").unrecorded(both, "next_message")).toBe(
      "basou: この会話では、判断も次の一手も、出荷した変更のレビューも、まだ記録されていません。次のメッセージを送ると、記録のお願いが Codex に渡ります。ここで終えるなら、今 Codex に記録を頼んでください。",
    );
    // Alone, the review is not one thing more that is missing.
    const review = { decisions: false, review: true };
    expect(hookNoticeStrings("ja").unrecorded(review, "next_message")).toContain(
      "この会話では、出荷した変更のレビューが、まだ記録されていません。",
    );
    const decisions = { decisions: true, review: false };
    expect(hookNoticeStrings("en").unrecorded(decisions, "given")).toBe(
      "basou: this session has recorded no decisions or next step. Codex was reminded once and is not reminded again for the same work; if there is something to keep, ask it to record that.",
    );
    expect(hookNoticeStrings("ja").unrecorded(decisions, "given")).toBe(
      "basou: この会話では、判断も次の一手も、まだ記録されていません。記録のお願いは一度 Codex に渡したので、同じ作業についてはもう渡りません。残したいことがあれば、Codex に記録を頼んでください。",
    );
  });

  it("leads with the asking when Codex was asked already", () => {
    expect(hookNoticeStrings("en").askedInTurn).toBe(
      "basou: Codex was already asked, while it worked, to record its decisions and next step, and it recorded neither. If there is nothing to keep, leave it at that; if there is, ask it to record that. It is asked once more with your next message.",
    );
    expect(hookNoticeStrings("ja").askedInTurn).toBe(
      "basou: 判断と次の一手の記録は、作業の途中で Codex にお願い済みです。Codex はどちらも記録しませんでした。残すものが無ければ、このままで構いません。残したいものがあれば、Codex に記録を頼んでください。次のメッセージのときにも、もう一度だけお願いします。",
    );
  });

  it("names the agent whose turn it was", () => {
    const missing = { decisions: true, review: false };
    // Claude may have been reminded in its turn and with a message.
    const texts = {
      en: {
        next_message:
          "basou: this session has recorded no decisions or next step. Claude is reminded with your next message; if you are finishing here, ask it to record that now.",
        given:
          "basou: this session has recorded no decisions or next step. Claude was reminded already and is not reminded again for the same work; if there is something to keep, ask it to record that.",
      },
      ja: {
        next_message:
          "basou: この会話では、判断も次の一手も、まだ記録されていません。次のメッセージを送ると、記録のお願いが Claude に渡ります。ここで終えるなら、今 Claude に記録を頼んでください。",
        given:
          "basou: この会話では、判断も次の一手も、まだ記録されていません。記録のお願いはもう Claude に渡したので、同じ作業についてはもう渡りません。残したいことがあれば、Claude に記録を頼んでください。",
      },
    };
    for (const language of ["en", "ja"] as const) {
      const { unrecorded } = hookNoticeStrings(language);
      for (const reminder of ["next_message", "given"] as const) {
        expect(unrecorded(missing, reminder, "Claude")).toBe(texts[language][reminder]);
        expect(unrecorded(missing, reminder, "Codex")).toBe(unrecorded(missing, reminder));
      }
    }
  });
});

describe("isPositionNearbyLine", () => {
  it("knows the line on uncaptured Codex sessions, to the letter, in either language", () => {
    for (const lang of ["en", "ja"] as const) {
      for (const n of [1, 7, 12, 9_999]) {
        const line = viewStrings(lang).orientation.nearbyUncaptured(n);
        const digits = new RegExp(`${n}(?= (?:Codex|本))`);
        expect(line).toMatch(digits);
        expect(isPositionNearbyLine(line)).toBe(true);
        for (const other of [`- ${line}`, `${line} and more`, line.replace(digits, "0x1")]) {
          expect(isPositionNearbyLine(other)).toBe(false);
        }
      }
    }
    expect(isPositionNearbyLine("")).toBe(false);
    expect(isPositionNearbyLine("⚠️ 3 Codex session(s) of a project")).toBe(false);
  });
});

describe("isPositionPushLine", () => {
  it("knows the line on repos that may push elsewhere, to the letter, in either language", () => {
    for (const lang of ["en", "ja"] as const) {
      for (const n of [1, 12, 9_999]) {
        const line = viewStrings(lang).orientation.unconfirmedPushes(n);
        const digits = new RegExp(`${n}(?= (?:repo|個))`);
        expect(line).toMatch(digits);
        expect(isPositionPushLine(line)).toBe(true);
        for (const other of [line.slice(2), `${line} and more`, line.replace(digits, "0x1")]) {
          expect(isPositionPushLine(other)).toBe(false);
        }
      }
    }
    expect(isPositionPushLine("")).toBe(false);
    expect(isPositionPushLine("- ⚠️ 3 repo(s) of a project")).toBe(false);
  });
});

describe("isPositionBoardLine", () => {
  it("knows the progress-board line in either language, as the position bullets it", () => {
    for (const lang of ["en", "ja"] as const) {
      const t = viewStrings(lang);
      for (const line of [
        t.orientation.boardLine(undefined, null),
        t.orientation.boardLine(null, 1),
        t.orientation.boardLine({ date: "2026-05-08", age: "3d ago" }, 12),
      ]) {
        expect(isPositionBoardLine(`- ${line}`)).toBe(true);
        expect(isPositionBoardLine(line)).toBe(false);
        expect(isPositionBoardLine(`  - ${line}`)).toBe(false);
      }
    }
  });

  it("does not take a line that only begins or ends like it, or holds more code", () => {
    const line = viewStrings("en").orientation.boardLine(null, 1);
    expect(isPositionBoardLine(`- ${line} and more`)).toBe(false);
    expect(isPositionBoardLine(`- Latest decision: ${line}`)).toBe(false);
    expect(
      isPositionBoardLine("- Progress board: `x`. To update it, follow `basou board guide`."),
    ).toBe(false);
  });
});
