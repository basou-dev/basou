import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { basouPaths, viewStrings } from "@basou/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  describeForeignWorkspaceLines,
  findForeignWorkspaceNames,
  findNamedPositionLines,
  loadForeignNameCheck,
  PositionWithholdError,
  positionForeignWorkspaceWarning,
  preparePositionHandover,
  protocolForeignWorkspaceWarning,
  rememberWrittenPosition,
  warnIfPositionNamesOtherWorkspaces,
} from "./foreign-workspace-warn.js";

let dir: string;
let configPath: string;
let selfPath: string;
let otherPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "basou-foreign-warn-test-"));
  selfPath = join(dir, "alpha-planning");
  otherPath = join(dir, "beta-planning");
  configPath = join(dir, "portfolio.yaml");
  await writeFile(
    configPath,
    `workspaces:\n  - path: ${selfPath}\n    label: alpha\n  - path: ${otherPath}\n    label: beta\n`,
  );
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("findForeignWorkspaceNames", () => {
  it("returns null when the registry does not exist", async () => {
    const report = await findForeignWorkspaceNames({
      text: "beta-planning is mentioned here",
      selfPath,
      configPath: join(dir, "absent.yaml"),
    });
    expect(report).toBeNull();
  });

  it("returns null when the registry is malformed", async () => {
    const broken = join(dir, "broken.yaml");
    await writeFile(broken, "workspaces: not-a-list\n");
    const report = await findForeignWorkspaceNames({
      text: "beta-planning is mentioned here",
      selfPath,
      configPath: broken,
    });
    expect(report).toBeNull();
  });

  it("returns null when only the scanning workspace is named", async () => {
    const report = await findForeignWorkspaceNames({
      text: `position of ${selfPath}\nalpha-workspace is its view`,
      selfPath,
      configPath,
    });
    expect(report).toBeNull();
  });

  it("reports the count and the lines when another workspace is named", async () => {
    const report = await findForeignWorkspaceNames({
      text: ["# Position", "nothing here", "- open track: beta-planning has no store"].join("\n"),
      selfPath,
      configPath,
    });
    expect(report).toEqual({ workspaceCount: 1, lines: [3] });
  });

  it("counts the scanning workspace too when no self is given", async () => {
    const report = await findForeignWorkspaceNames({
      text: "alpha-planning and beta-planning",
      configPath,
    });
    expect(report).toEqual({ workspaceCount: 2, lines: [1] });
  });
});

describe("describeForeignWorkspaceLines", () => {
  it("lists the lines it has, with the noun agreeing", () => {
    expect(describeForeignWorkspaceLines([3])).toBe("line 3");
    expect(describeForeignWorkspaceLines([3, 7])).toBe("lines 3, 7");
  });

  it("summarizes the tail past the listing cap", () => {
    expect(describeForeignWorkspaceLines([1, 2, 3, 4, 5, 6, 7])).toBe(
      "lines 1, 2, 3, 4, 5 and 2 more",
    );
  });
});

describe("the warning text", () => {
  // The point of reporting line numbers rather than matches: the warning is
  // printed by a command whose whole subject is a name that should not travel,
  // so the warning must not carry that name itself.
  const report = { workspaceCount: 1, lines: [14] };

  it("names no workspace and quotes no match", () => {
    const position = positionForeignWorkspaceWarning(report, ".basou/orientation.md");
    const protocol = protocolForeignWorkspaceWarning(report);
    for (const line of [position, protocol]) {
      expect(line).not.toContain("alpha");
      expect(line).not.toContain("beta");
      expect(line).toContain("14");
    }
  });

  // The protocol block is written whole, so it withholds nothing and says so.
  // The position's lines are withheld from what a session is handed, and the
  // warning says that, and what the check does not cover.
  it("says what happened to the lines it reports", () => {
    expect(protocolForeignWorkspaceWarning(report)).toContain("nothing was withheld");
    const position = positionForeignWorkspaceWarning(report, ".basou/orientation.md");
    expect(position).not.toContain("nothing was withheld");
    expect(position).toContain("Those lines are withheld from what basou hands an agent session");
    expect(position).toContain("the file keeps them");
    expect(position).toContain("The check matches names");
    expect(position).toContain("`basou task list`");
  });

  it("says so when the lines could not be withheld, and never claims they were", () => {
    const position = positionForeignWorkspaceWarning(
      report,
      ".basou/orientation.md",
      "not_withheld",
    );
    expect(position).toContain("could not be withheld from this output");
    expect(position).not.toContain("are withheld");
    expect(position).not.toContain("alpha");
    expect(position).toContain("14");
  });

  it("pluralizes on the workspace count", () => {
    expect(positionForeignWorkspaceWarning({ workspaceCount: 2, lines: [1] }, "f.md")).toContain(
      "2 other registered workspaces",
    );
  });
});

// A position as the renderer hands it over: the body, and for each line the
// whole recorded texts it was made from. Line 4's title was cut short of the
// name; line 6 names the other workspace in a path no source was given for.
function samplePosition(): { body: string; lineSources: string[][] } {
  const cutTitle = `${"x".repeat(10)}beta-planning notes`;
  return {
    body: [
      "# Orientation",
      "",
      "> Generated at 2026-05-09T03:00:00.000Z · sessions 1 · newest just now · pending 0 · suspect 0",
      `- Latest decision: ${"x".repeat(10)}beta…`,
      "  - 2 decisions total — see decisions.md",
      `- Recently changed files: ${join(dir, "beta-planning", "a.md")}`,
      "- clean line",
    ].join("\n"),
    lineSources: [[], [], [], [cutTitle], [], [], []],
  };
}

describe("findNamedPositionLines", () => {
  it("judges a line by the whole texts it was made from, then by the line as written", async () => {
    const check = await loadForeignNameCheck({ selfPath, configPath });
    if (check === null) throw new Error("registry expected");
    const report = findNamedPositionLines(samplePosition(), check);
    expect(report).toEqual({ workspaceCount: 1, lines: [4, 6] });
  });

  // A line made from a recorded text can be shaped like the board line; only
  // a line made from none is passed over as the board line.
  it("passes over the board line only when it carries no recorded text", async () => {
    await writeFile(
      configPath,
      `workspaces:\n  - path: ${selfPath}\n  - path: ${join(dir, "blue team")}\n`,
    );
    const check = await loadForeignNameCheck({ selfPath, configPath });
    if (check === null) throw new Error("registry expected");
    const shaped = "- 進捗盤: blue team。更新は `basou board guide` の手順で。";
    const body = ["# Orientation", "> Generated at x", shaped, shaped].join("\n");
    const report = findNamedPositionLines(
      { body, lineSources: [[], [], ["進捗盤: blue  team"], []] },
      check,
    );
    expect(report?.lines).toEqual([3]);
  });

  it("passes over the uncaptured count the same way, and not a recorded text shaped like it", async () => {
    await writeFile(
      configPath,
      `workspaces:\n  - path: ${selfPath}\n  - path: ${join(dir, "portfolio")}\n`,
    );
    const line = viewStrings("en").orientation.nearbyUncaptured(3);
    const body = ["# Orientation", "> Generated at x", line, line, `${line} Then portfolio.`];
    const position = {
      body: body.join("\n"),
      lineSources: [[], [], [line], [], []],
      language: "en" as const,
    };
    const handed = await preparePositionHandover({ position, selfPath, configPath });
    if (!handed.checked) throw new Error("registry expected");
    expect(handed.report?.lines).toEqual([3, 5]);
    expect(handed.text.split("\n").filter((l) => l === line)).toHaveLength(1);
  });

  it("passes over the count of repos that may push elsewhere, so the line is not withheld", async () => {
    await writeFile(
      configPath,
      `workspaces:\n  - path: ${selfPath}\n  - path: ${join(dir, "manifest")}\n  - path: ${join(dir, "push_to")}\n`,
    );
    const line = viewStrings("en").orientation.unconfirmedPushes(2);
    const position = {
      body: ["# Orientation", "> Generated at x", line, `${line} Then manifest.`].join("\n"),
      lineSources: [[], [], [], []],
      language: "en" as const,
    };
    const handed = await preparePositionHandover({ position, selfPath, configPath });
    if (!handed.checked) throw new Error("registry expected");
    expect(handed.report?.lines).toEqual([4]);
    expect(handed.text.split("\n")).toContain(line);
  });

  // What goes out is UTF-8: a lone surrogate half is written as a replacement
  // character, and the scan reads it the same way.
  it("reads recorded texts as they are written out", async () => {
    await writeFile(
      configPath,
      `workspaces:\n  - path: ${selfPath}\n  - path: ${join(dir, "kit\ufffd")}\n`,
    );
    const check = await loadForeignNameCheck({ selfPath, configPath });
    if (check === null) throw new Error("registry expected");
    const report = findNamedPositionLines(
      { body: "# Orientation\n- kit\ud800", lineSources: [[], ["kit\ud800"]] },
      check,
    );
    expect(report?.lines).toEqual([2]);
  });

  it("refuses sources that do not match the lines", async () => {
    const check = await loadForeignNameCheck({ selfPath, configPath });
    if (check === null) throw new Error("registry expected");
    const position = samplePosition();
    expect(() =>
      findNamedPositionLines({ body: position.body, lineSources: [[]] }, check),
    ).toThrow();
  });
});

describe("preparePositionHandover", () => {
  it("hands the body over unchecked when there is no registry", async () => {
    const handover = await preparePositionHandover({
      position: { ...samplePosition(), language: "en" },
      selfPath,
      configPath: join(dir, "absent.yaml"),
    });
    expect(handover).toEqual({ checked: false });
  });

  it("withholds the named lines and says how many", async () => {
    const handover = await preparePositionHandover({
      position: { ...samplePosition(), language: "en" },
      selfPath,
      configPath,
    });
    if (!handover.checked) throw new Error("expected a checked handover");
    expect(handover.report).toEqual({ workspaceCount: 1, lines: [4, 6] });
    expect(handover.text.split("\n")).toEqual([
      "# Orientation",
      "",
      "> Generated at 2026-05-09T03:00:00.000Z · sessions 1 · newest just now · pending 0 · suspect 0",
      "> Withheld: 2 lines of this position name another registered workspace and were not passed to this session. Do not go and read them; tell the operator (`basou orient` shows which).",
      "- (withheld: 1 line)",
      "  - 2 decisions total — see decisions.md",
      "- (withheld: 1 line)",
      "- clean line",
    ]);
  });

  // The notice and the replacements are basou's words: a workspace named like
  // one of them would be named by them, so the text going out is scanned once
  // more, and a name that survives is refused with what was judged.
  it("refuses to hand over a text in which a name survives", async () => {
    await writeFile(
      configPath,
      `workspaces:\n  - path: ${selfPath}\n  - path: ${join(dir, "operator")}\n`,
    );
    const body = "# Orientation\n\n> Generated at x\n- see operator/notes.md";
    const attempt = preparePositionHandover({
      position: { body, lineSources: [[], [], [], []], language: "en" },
      selfPath,
      configPath,
    });
    await expect(attempt).rejects.toBeInstanceOf(PositionWithholdError);
    await expect(attempt).rejects.toMatchObject({ report: { workspaceCount: 1, lines: [4] } });
  });

  it("hands the body over as it is when nothing is named", async () => {
    const body = "# Orientation\n\n> Generated at x\n- clean line";
    const handover = await preparePositionHandover({
      position: { body, lineSources: [[], [], [], ["clean"]], language: "en" },
      selfPath,
      configPath,
    });
    expect(handover).toEqual({ checked: true, text: body, report: null });
  });
});

// `basou refresh` reads the position back from the file. When the file holds
// what this process just wrote there, the warning judges lines as the hook
// does -- by their whole sources -- so it names the line a cut hid the name in.
describe("warnIfPositionNamesOtherWorkspaces", () => {
  async function writePosition(body: string): Promise<ReturnType<typeof basouPaths>> {
    const paths = basouPaths(selfPath);
    await mkdir(paths.root, { recursive: true });
    await writeFile(paths.files.orientation, `${body}\n`);
    return paths;
  }

  it("names the line a cut hid the name in, when the file is what was written", async () => {
    const position = samplePosition();
    const paths = await writePosition(position.body);
    rememberWrittenPosition(paths, { ...position, language: "en" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await warnIfPositionNamesOtherWorkspaces({ paths, configPath });
    const stderr = err.mock.calls.flat().join(" ");
    err.mockRestore();
    expect(stderr).toContain("lines 4, 6)");
  });

  it("recognizes what it wrote when the file holds it as UTF-8 wrote it", async () => {
    const position = samplePosition();
    const body = `${position.body}\ud800`;
    const paths = await writePosition(body);
    rememberWrittenPosition(paths, { ...position, body, language: "en" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await warnIfPositionNamesOtherWorkspaces({ paths, configPath });
    const stderr = err.mock.calls.flat().join(" ");
    err.mockRestore();
    expect(stderr).toContain("lines 4, 6)");
  });

  it("says the position was not checked when the registry cannot be used, and nothing with none", async () => {
    const paths = await writePosition(samplePosition().body);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await warnIfPositionNamesOtherWorkspaces({ paths, configPath: join(dir, "absent.yaml") });
    expect(err).not.toHaveBeenCalled();
    await writeFile(configPath, "version: 2\n");
    await warnIfPositionNamesOtherWorkspaces({ paths, configPath });
    const stderr = err.mock.calls.flat().join(" ");
    err.mockRestore();
    expect(stderr).toMatch(
      /^basou: ignoring ~\/.basou\/portfolio.yaml \(.*version 2.*\); this workspace's position was not checked/,
    );
  });

  it("judges the file as written when it is not what was remembered", async () => {
    const position = samplePosition();
    const paths = await writePosition(position.body);
    rememberWrittenPosition(paths, { ...position, body: "something else", language: "en" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await warnIfPositionNamesOtherWorkspaces({ paths, configPath });
    const stderr = err.mock.calls.flat().join(" ");
    err.mockRestore();
    expect(stderr).toContain("line 6)");
  });
});
