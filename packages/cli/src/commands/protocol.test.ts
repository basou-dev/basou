import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROTOCOL_END,
  PROTOCOL_START,
  type ProtocolStamp,
  parseMarkers,
  parseProtocolStamp,
  protocolBlockHash,
  protocolSectionsFrom,
} from "@basou/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  doRunProtocolList,
  doRunProtocolSync,
  doRunProtocolUnsync,
  MANAGED_NOTE,
  registerProtocolCommand,
  runProtocolList,
} from "./protocol.js";

let dir: string;
let configPath: string;
let sourcePath: string;
let targetPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "basou-protocol-test-"));
  sourcePath = join(dir, "review.md");
  configPath = join(dir, "protocols.yaml");
  targetPath = join(dir, "CLAUDE.md");
  await writeFile(sourcePath, "## Review protocol\n\nConsult before applying.\n");
  await writeFile(configPath, `protocols:\n  - source: ${sourcePath}\n`);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  process.exitCode = 0;
  vi.restoreAllMocks();
});

// Vitest 4 hands back the spy already on a console method rather than a new
// one, so each capture clears it and starts from an empty record.
function captureStdout(): MockInstance<(...args: unknown[]) => void> {
  return vi
    .spyOn(console, "log")
    .mockImplementation(() => undefined)
    .mockClear();
}

function captureStderr(): MockInstance<(...args: unknown[]) => void> {
  return vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined)
    .mockClear();
}

function joinCalls(spy: MockInstance<(...args: unknown[]) => void>): string {
  return spy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
}

/** The sync stamp carried by the managed block in a written target. */
function readStamp(body: string): ProtocolStamp {
  const stamp = parseProtocolStamp(body);
  if (stamp === null) throw new Error("expected the block to carry a stamp");
  return stamp;
}

describe("basou protocol sync", () => {
  it("creates the target with a wrapped block when it is absent", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const body = await readFile(targetPath, "utf8");
    expect(body.startsWith(PROTOCOL_START)).toBe(true);
    expect(body).toContain(PROTOCOL_END);
    expect(body).toContain("Consult before applying.");
  });

  it("replaces an existing block while preserving surrounding user content", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const created = await readFile(targetPath, "utf8");
    await writeFile(targetPath, `# My CLAUDE.md\n\n${created}\nfooter note\n`);

    await writeFile(sourcePath, "## Review protocol\n\nUpdated rule.\n");
    await doRunProtocolSync({ config: configPath, target: targetPath });

    const body = await readFile(targetPath, "utf8");
    expect(body).toContain("# My CLAUDE.md");
    expect(body).toContain("footer note");
    expect(body).toContain("Updated rule.");
    expect(body).not.toContain("Consult before applying.");
    expect(body.split(PROTOCOL_START).length - 1).toBe(1);
  });

  it("appends the block to a file with existing content but no block", async () => {
    await writeFile(targetPath, "# Existing user instructions\n\nkeep me\n");
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });

    const body = await readFile(targetPath, "utf8");
    expect(body).toContain("keep me");
    expect(body).toContain(PROTOCOL_START);
    expect(body.indexOf("keep me")).toBeLessThan(body.indexOf(PROTOCOL_START));
  });

  it("is idempotent: a second sync reports up to date and does not duplicate", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const first = await readFile(targetPath, "utf8");
    const out = captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    expect(await readFile(targetPath, "utf8")).toBe(first);
    expect(joinCalls(out)).toContain("already up to date");
  });

  it("refuses a malformed block (only a start marker present)", async () => {
    await writeFile(targetPath, `prose\n${PROTOCOL_START}\nbody\n`);
    await expect(doRunProtocolSync({ config: configPath, target: targetPath })).rejects.toThrow(
      /malformed/,
    );
  });

  it("refuses a source that contains a marker line", async () => {
    await writeFile(sourcePath, `## bad\n${PROTOCOL_START}\nx\n`);
    await expect(doRunProtocolSync({ config: configPath, target: targetPath })).rejects.toThrow(
      /marker line/,
    );
  });

  it("refuses a missing source file", async () => {
    await writeFile(configPath, `protocols:\n  - source: ${join(dir, "missing.md")}\n`);
    await expect(doRunProtocolSync({ config: configPath, target: targetPath })).rejects.toThrow(
      /does not exist/,
    );
  });

  it("refuses a symlinked target", async () => {
    const real = join(dir, "real.md");
    await writeFile(real, "x\n");
    await symlink(real, targetPath);
    await expect(doRunProtocolSync({ config: configPath, target: targetPath })).rejects.toThrow(
      /symlink/,
    );
  });

  it("--dry-run does not create the target", async () => {
    const out = captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath, dryRun: true });
    expect(joinCalls(out)).toContain("[dry-run]");
    await expect(lstat(targetPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("backs up the original content once on first modification", async () => {
    await writeFile(targetPath, "# original\n");
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    expect(await readFile(`${targetPath}.basou-bak`, "utf8")).toBe("# original\n");
  });

  it("creates without leading blank lines when the target is empty", async () => {
    await writeFile(targetPath, "");
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const body = await readFile(targetPath, "utf8");
    expect(body.startsWith(PROTOCOL_START)).toBe(true);
    expect(body.startsWith("\n")).toBe(false);
  });

  it("replaces in place (no duplication) when the target has a leading BOM", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const created = await readFile(targetPath, "utf8");
    // Put the block at the very top behind a BOM, keep user content after it.
    await writeFile(targetPath, `\uFEFF${created}# trailing note\n`);
    await writeFile(sourcePath, "## Review protocol\n\nBOM-updated rule.\n");
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const body = await readFile(targetPath, "utf8");
    expect(body.split(PROTOCOL_START).length - 1).toBe(1); // exactly one block
    expect(body.startsWith("\uFEFF")).toBe(true); // BOM preserved
    expect(body).toContain("BOM-updated rule.");
    expect(body).toContain("# trailing note");
  });

  it("reports Installed (not Updated) when marker text appears only in prose", async () => {
    await writeFile(targetPath, `see ${PROTOCOL_START} inline\n`);
    const out = captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    expect(joinCalls(out)).toContain("Installed");
  });
});

describe("basou protocol unsync", () => {
  it("removes the block and preserves surrounding content", async () => {
    await writeFile(targetPath, "# keep\n\n");
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    await doRunProtocolUnsync({ target: targetPath });
    const body = await readFile(targetPath, "utf8");
    expect(body).toContain("# keep");
    expect(body).not.toContain(PROTOCOL_START);
  });

  it("reports nothing to remove when no block is present", async () => {
    await writeFile(targetPath, "# no block\n");
    const out = captureStdout();
    await doRunProtocolUnsync({ target: targetPath });
    expect(joinCalls(out)).toContain("nothing removed");
  });
});

describe("basou protocol list", () => {
  it("lists declared protocols and the block install state", async () => {
    const out = captureStdout();
    await doRunProtocolList(
      { config: configPath, target: targetPath },
      { claudeSettingsPath: join(dir, "settings.json") },
    );
    const stdout = joinCalls(out);
    expect(stdout).toContain("Declared protocols (1)");
    expect(stdout).toContain("not installed");
  });
});

// The protocol block is the one thing basou still renders into a USER-GLOBAL
// file, and it reads no manifest: a standing protocol that names one workspace
// reaches every workspace's sessions. The advisory says so; it does not refuse.
describe("basou protocol sync (foreign-workspace advisory)", () => {
  let portfolioPath: string;

  beforeEach(async () => {
    portfolioPath = join(dir, "portfolio.yaml");
    await writeFile(portfolioPath, `workspaces:\n  - path: ${join(dir, "beta-planning")}\n`);
  });

  it("warns when the block names a registered workspace, and writes it anyway", async () => {
    captureStdout();
    const err = captureStderr();
    await writeFile(sourcePath, "## Review protocol\n\nAlways check beta-planning first.\n");

    await doRunProtocolSync(
      { config: configPath, target: targetPath },
      { portfolioConfigPath: portfolioPath },
    );

    const stderr = joinCalls(err);
    expect(stderr).toContain("the protocol block names a registered workspace");
    expect(stderr).toContain("nothing was withheld");
    expect(stderr).not.toContain("beta-planning");
    const body = await readFile(targetPath, "utf8");
    expect(body).toContain("Always check beta-planning first.");
  });

  it("warns under --dry-run too, when nothing is written", async () => {
    captureStdout();
    const err = captureStderr();
    await writeFile(sourcePath, "## Review protocol\n\nAlways check beta-planning first.\n");

    await doRunProtocolSync(
      { config: configPath, target: targetPath, dryRun: true },
      { portfolioConfigPath: portfolioPath },
    );

    expect(joinCalls(err)).toContain("the protocol block names a registered workspace");
    await expect(readFile(targetPath, "utf8")).rejects.toThrow();
  });

  it("stays silent for a protocol that names no registered workspace", async () => {
    captureStdout();
    const err = captureStderr();

    await doRunProtocolSync(
      { config: configPath, target: targetPath },
      { portfolioConfigPath: portfolioPath },
    );

    expect(joinCalls(err)).toBe("");
  });

  // The warning says the name reaches the user-global file, so it must not be
  // printed by a run that failed before writing anything.
  it("does not warn when the sync fails and writes nothing", async () => {
    captureStdout();
    const err = captureStderr();
    await writeFile(sourcePath, "## Review protocol\n\nAlways check beta-planning first.\n");
    await writeFile(targetPath, `prose\n${PROTOCOL_START}\nbody\n`);

    await expect(
      doRunProtocolSync(
        { config: configPath, target: targetPath },
        { portfolioConfigPath: portfolioPath },
      ),
    ).rejects.toThrow(/malformed/);

    expect(joinCalls(err)).toBe("");
  });

  it("stays silent when there is no portfolio registry", async () => {
    captureStdout();
    const err = captureStderr();
    await writeFile(sourcePath, "## Review protocol\n\nAlways check beta-planning first.\n");

    await doRunProtocolSync(
      { config: configPath, target: targetPath },
      { portfolioConfigPath: join(dir, "absent.yaml") },
    );

    expect(joinCalls(err)).toBe("");
  });
});

describe("register", () => {
  it("exposes 'protocol' with sync/list/unsync subcommands", () => {
    const program = new Command();
    registerProtocolCommand(program);
    const protocol = program.commands.find((c) => c.name() === "protocol");
    expect(protocol).toBeDefined();
    const subs = protocol?.commands.map((c) => c.name()) ?? [];
    expect(subs).toEqual(expect.arrayContaining(["sync", "list", "unsync"]));
  });
});

describe("basou protocol sync — the sync stamp", () => {
  it("writes a stamp whose digest covers the rendered protocol text", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const body = await readFile(targetPath, "utf8");
    const sections = protocolSectionsFrom(body);
    expect(sections).not.toBeNull();
    expect(readStamp(body).contentHash).toBe(protocolBlockHash(sections ?? ""));
  });

  it("does not move the date for an edit that changes no rendered text", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const before = readStamp(await readFile(targetPath, "utf8"));

    // Trailing whitespace is trimmed when the body is rendered, so this reaches
    // no session and must not be announced to one.
    await writeFile(sourcePath, "## Review protocol\n\nConsult before applying.\n\n\n");
    const out = captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });

    expect(readStamp(await readFile(targetPath, "utf8"))).toEqual(before);
    expect(joinCalls(out)).toContain("already up to date");
  });

  it("moves the date when the rendered text changes", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const before = readStamp(await readFile(targetPath, "utf8"));

    await writeFile(sourcePath, "## Review protocol\n\nConsult, then apply.\n");
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const after = readStamp(await readFile(targetPath, "utf8"));

    expect(after.changedAt).not.toBe(before.changedAt);
    expect(after.contentHash).not.toBe(before.contentHash);
  });

  it("moves the date when a protocol is withdrawn, even though no source changed", async () => {
    const second = join(dir, "other.md");
    await writeFile(second, "## Other\n\nkeep this.\n");
    await writeFile(configPath, `protocols:\n  - source: ${sourcePath}\n  - source: ${second}\n`);
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const before = readStamp(await readFile(targetPath, "utf8"));

    await writeFile(configPath, `protocols:\n  - source: ${sourcePath}\n`);
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });

    expect(readStamp(await readFile(targetPath, "utf8")).changedAt).not.toBe(before.changedAt);
  });

  it("carries nothing operator-authored onto the stamp line", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const line = (await readFile(targetPath, "utf8"))
      .split("\n")
      .find((l) => l.startsWith("<!-- basou:protocols"));
    expect(line).toBeDefined();
    expect(line).not.toContain(dir);
    expect(line).toContain("changed=");
    expect(line).toContain("content=");
  });

  it("leaves the date alone when an older stamp-less block already held the same text", async () => {
    // Every existing installation takes this path once. The rendered text is
    // identical, so no running session is owed an update -- the new stamp's
    // digest must match what a fresh render produces.
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const stamped = await readFile(targetPath, "utf8");
    const sections = protocolSectionsFrom(stamped) ?? "";
    await writeFile(
      targetPath,
      `${PROTOCOL_START}\n${MANAGED_NOTE}\n\n${sections}\n${PROTOCOL_END}\n`,
    );

    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    expect(readStamp(await readFile(targetPath, "utf8")).contentHash).toBe(
      protocolBlockHash(sections),
    );
  });
});

/** The block between the markers of a written target. */
function blockIn(body: string): string {
  const section = parseMarkers(body, { start: PROTOCOL_START, end: PROTOCOL_END });
  if (section.kind !== "ok") throw new Error("expected a well-formed block");
  return section.generated;
}

/** The kept copies of edited blocks beside the target, by file name. */
async function keptCopies(): Promise<string[]> {
  return (await readdir(dir)).filter((n) => n.startsWith("CLAUDE.md.basou-edited-")).sort();
}

describe("basou protocol sync -- the stamp matches the block as it reads back", () => {
  /** A small seeded generator, so every run tries the same cases. */
  function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
  }

  // Line ends, blank and whitespace-only lines, a BOM, trailing spaces: the
  // shapes a reader may not hand back unchanged. No marker line (refused) and
  // no lone CR (not a line end in this channel).
  const FRAGMENTS = [
    "",
    "\n",
    "\r\n",
    "\n\n",
    "\r\n\r\n",
    "   ",
    "\t",
    "\uFEFF",
    "rule text",
    "## A heading",
    "trailing   ",
  ];

  function sourceText(next: () => number): string {
    let out = "";
    const count = Math.floor(next() * 7);
    for (let i = 0; i < count; i++) out += FRAGMENTS[Math.floor(next() * FRAGMENTS.length)] ?? "";
    return out;
  }

  it("never reports an untouched block as edited, over varied sources", async () => {
    const next = seeded(7);
    const settings = { claudeSettingsPath: join(dir, "settings.json") };
    for (let round = 0; round < 40; round++) {
      const count = 1 + Math.floor(next() * 3);
      const lines: string[] = [];
      const contents: string[] = [];
      for (let i = 0; i < count; i++) {
        const source = join(dir, `round-${round}-${i}.md`);
        const content = sourceText(next);
        contents.push(content);
        await writeFile(source, content);
        lines.push(`  - source: ${source}`);
        if (next() < 0.5) lines.push(`    title: Title ${i}`);
      }
      await writeFile(configPath, `protocols:\n${lines.join("\n")}\n`);
      await rm(targetPath, { force: true });
      const label = JSON.stringify(contents);

      captureStdout();
      await doRunProtocolSync({ config: configPath, target: targetPath });
      const generated = blockIn(await readFile(targetPath, "utf8"));
      expect(protocolBlockHash(protocolSectionsFrom(generated) ?? ""), label).toBe(
        readStamp(generated).contentHash,
      );

      const out = captureStdout();
      await doRunProtocolList({ config: configPath, target: targetPath }, settings);
      expect(joinCalls(out), label).toContain("Text: as basou last wrote it.");
      expect(joinCalls(out), label).toContain("Sources: the block's text is what they render.");

      const again = captureStdout();
      await doRunProtocolSync({ config: configPath, target: targetPath });
      expect(joinCalls(again), label).toContain("already up to date");
    }
    expect(await keptCopies()).toEqual([]);
  });

  it("keeps the digest of LF sources as every earlier basou wrote it", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    expect(readStamp(await readFile(targetPath, "utf8")).contentHash).toBe("e0d35c7c1eefb28a");
  });

  it("does not take an untouched block an earlier basou stamped over CRLF text for an edit", async () => {
    // An earlier basou took the digest of the CRLF text as written.
    const raw = "## Review protocol\r\n\r\nConsult before applying.";
    const earlier: ProtocolStamp = {
      changedAt: "2026-12-01T00:00:00.000Z",
      contentHash: protocolBlockHash(raw),
    };
    await writeFile(sourcePath, `${raw}\r\n`);
    await writeFile(
      targetPath,
      `${PROTOCOL_START}\n${MANAGED_NOTE}\n<!-- basou:protocols v1 changed=${earlier.changedAt} content=${earlier.contentHash} -->\n\n${raw}\n${PROTOCOL_END}\n`,
    );
    const out = captureStdout();
    await doRunProtocolList(
      { config: configPath, target: targetPath },
      { claudeSettingsPath: join(dir, "settings.json") },
    );
    expect(joinCalls(out)).toContain("Text: as basou last wrote it.");

    // The first sync moves the digest to the read-back form and dates it now.
    const err = captureStderr();
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const after = readStamp(await readFile(targetPath, "utf8"));
    expect(after.contentHash).toBe(
      protocolBlockHash("## Review protocol\n\nConsult before applying."),
    );
    expect(Date.parse(after.changedAt)).toBeGreaterThan(Date.parse(earlier.changedAt));
    expect(joinCalls(err)).toBe("");
    expect(await keptCopies()).toEqual([]);
  });
});

describe("basou protocol -- an edit made inside the block", () => {
  const settingsCtx = () => ({ claudeSettingsPath: join(dir, "settings.json") });

  async function list(): Promise<string> {
    const out = captureStdout();
    await doRunProtocolList({ config: configPath, target: targetPath }, settingsCtx());
    return joinCalls(out);
  }

  async function syncCapturing(dryRun = false): Promise<{ stdout: string; stderr: string }> {
    const out = captureStdout();
    const err = captureStderr();
    await doRunProtocolSync({
      config: configPath,
      target: targetPath,
      ...(dryRun ? { dryRun } : {}),
    });
    return { stdout: joinCalls(out), stderr: joinCalls(err) };
  }

  /** Replace text inside the written target, as an editor would. */
  async function edit(from: string, to: string): Promise<void> {
    const body = await readFile(targetPath, "utf8");
    if (!body.includes(from)) throw new Error(`the target does not contain ${from}`);
    await writeFile(targetPath, body.replace(from, to));
  }

  beforeEach(async () => {
    await writeFile(targetPath, "# My CLAUDE.md\n\n");
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
  });

  it("is reported by list, and named by a dry run that writes nothing", async () => {
    await edit("Consult before applying.", "Consult before applying, EXCEPT on Fridays.");
    const edited = await readFile(targetPath, "utf8");

    const listed = await list();
    expect(listed).toContain("Text: differs from what basou last wrote");
    expect(listed).toContain("the Stop hook hands it to no running session");
    expect(listed).toContain("A sync or an unsync would discard it");
    expect(listed).toContain("Sources: a sync would change the block's text");

    const { stdout } = await syncCapturing(true);
    expect(stdout).toContain("[dry-run] Would update");
    expect(stdout).toContain(
      "[dry-run] The block has text that differs from what basou last wrote",
    );
    expect(stdout).toContain(join(dir, "CLAUDE.md.basou-edited-"));
    expect(await readFile(targetPath, "utf8")).toBe(edited);
    expect(await keptCopies()).toEqual([]);
  });

  it("is kept beside the file by the sync that discards it, with the file's mode", async () => {
    await edit("Consult before applying.", "Consult before applying, EXCEPT on Fridays.");
    await chmod(targetPath, 0o600);
    const before = readStamp(await readFile(targetPath, "utf8"));

    const { stdout, stderr } = await syncCapturing();
    expect(stdout).toContain("Updated the basou:protocols block");
    expect(stderr).toContain("had text that differs from what basou last wrote");
    expect(stderr).toContain("put the change in the source file and sync again");

    const copies = await keptCopies();
    expect(copies).toHaveLength(1);
    const copyPath = join(dir, copies[0] ?? "");
    const keptAt = new Date((await stat(copyPath)).mtimeMs).toISOString();
    expect(stderr).toContain(`is kept at ${copyPath} (kept ${keptAt}).`);
    const copy = await readFile(copyPath, "utf8");
    expect(copy).toContain("EXCEPT on Fridays.");
    expect(copy).toContain(MANAGED_NOTE);
    expect(copy).not.toContain(PROTOCOL_START);
    expect(copy).not.toContain(PROTOCOL_END);
    expect((await stat(copyPath)).mode & 0o777).toBe(0o600);

    // The block is the synced text again, dated now so a session that read
    // the edit is handed the synced set once.
    const body = await readFile(targetPath, "utf8");
    expect(body).not.toContain("EXCEPT on Fridays.");
    expect(body).toContain("# My CLAUDE.md");
    const after = readStamp(body);
    expect(after.contentHash).toBe(before.contentHash);
    expect(Date.parse(after.changedAt)).toBeGreaterThan(Date.parse(before.changedAt));
  });

  it("keeps naming the copy in list and in every sync until it is removed", async () => {
    await edit("Consult before applying.", "Consult, then apply.");
    await syncCapturing();
    const copyPath = join(dir, (await keptCopies())[0] ?? "");

    const listed = await list();
    expect(listed).toContain(`Kept copy of an edited block: ${copyPath} (kept `);

    const again = await syncCapturing();
    expect(again.stdout).toContain("already up to date");
    expect(again.stderr).toContain(`is still kept at ${copyPath} (kept `);

    const preview = await syncCapturing(true);
    expect(preview.stderr).toContain(`is still kept at ${copyPath}`);

    await rm(copyPath);
    expect(await list()).not.toContain("Kept copy");
    expect((await syncCapturing()).stderr).toBe("");
  });

  it("keeps one file per discarded text and overwrites none", async () => {
    await edit("Consult before applying.", "Consult, then apply.");
    const edited = await readFile(targetPath, "utf8");
    await syncCapturing();
    const kept = join(dir, (await keptCopies())[0] ?? "");
    const keptAt = new Date((await stat(kept)).mtimeMs).toISOString();
    // The very same block discarded again finds its copy already there, and
    // says when it was kept, once.
    await writeFile(targetPath, edited);
    const preview = await syncCapturing(true);
    expect(preview.stdout).toContain(`was already kept at ${kept} (kept ${keptAt}).`);
    await writeFile(targetPath, edited);
    const again = await syncCapturing();
    expect(again.stderr).toContain(`The same block was already kept at ${kept} (kept ${keptAt}).`);
    expect(again.stderr.split(kept).length - 1).toBe(1);
    const first = await keptCopies();
    expect(first).toHaveLength(1);
    const firstText = await readFile(join(dir, first[0] ?? ""), "utf8");

    await edit("Consult before applying.", "Apply, then consult.");
    await syncCapturing();
    const both = await keptCopies();
    expect(both).toHaveLength(2);
    expect(await readFile(join(dir, first[0] ?? ""), "utf8")).toBe(firstText);
  });

  it("is not discarded when the sources already say the same", async () => {
    await edit("Consult before applying.", "Consult, then apply.");
    await writeFile(sourcePath, "## Review protocol\n\nConsult, then apply.\n");
    expect(await list()).toContain("A sync keeps that text");
    const { stderr } = await syncCapturing();
    expect(stderr).toBe("");
    expect(await keptCopies()).toEqual([]);
  });

  it("treats lines added above the stamp line as text a sync may discard", async () => {
    await edit(`${MANAGED_NOTE}\n`, `${MANAGED_NOTE}\nAlso: never push on Fridays.\n`);
    const listed = await list();
    expect(listed).toContain("lines above its stamp line that basou does not write");
    expect(listed).not.toContain("differs from what basou last wrote");

    const { stderr } = await syncCapturing();
    expect(stderr).toContain("had lines above its stamp line that basou does not write");
    const copies = await keptCopies();
    expect(copies).toHaveLength(1);
    expect(await readFile(join(dir, copies[0] ?? ""), "utf8")).toContain("never push on Fridays");
  });

  it("treats a block whose stamp was removed and text rewritten as one it cannot judge, and keeps it", async () => {
    const body = await readFile(targetPath, "utf8");
    await writeFile(
      targetPath,
      body
        .split("\n")
        .filter((l) => !l.startsWith("<!-- basou:protocols v1 "))
        .join("\n")
        .replace("Consult before applying.", "Rewritten by hand."),
    );
    const listed = await list();
    expect(listed).toContain("Stamp: none readable");
    expect(listed).toContain("cannot tell whether it changed");
    expect(listed).not.toContain("differs from what basou last wrote");

    const { stderr } = await syncCapturing();
    expect(stderr).toContain("carried no readable stamp");
    expect(await keptCopies()).toHaveLength(1);
  });

  it("keeps nothing when a block without a stamp holds what the sources render", async () => {
    const body = await readFile(targetPath, "utf8");
    await writeFile(
      targetPath,
      body
        .split("\n")
        .filter((l) => !l.startsWith("<!-- basou:protocols v1 "))
        .join("\n"),
    );
    const { stderr } = await syncCapturing();
    expect(stderr).toBe("");
    expect(await keptCopies()).toEqual([]);
  });

  it("writes nothing when the copy's name is taken by a different file", async () => {
    await edit("Consult before applying.", "Consult, then apply.");
    // Learn the name the copy would take, then put something else there.
    const preview = await syncCapturing(true);
    const name = /CLAUDE\.md\.basou-edited-[0-9a-f]{16}/.exec(preview.stdout)?.[0];
    expect(name).toBeDefined();
    const taken = join(dir, name ?? "");
    await writeFile(taken, "something the operator wrote\n");
    const edited = await readFile(targetPath, "utf8");

    await expect(doRunProtocolSync({ config: configPath, target: targetPath })).rejects.toThrow(
      /already holds the name/,
    );
    expect(await readFile(targetPath, "utf8")).toBe(edited);
    expect(await readFile(taken, "utf8")).toBe("something the operator wrote\n");
  });

  it("does not write through a symlink at the copy's name", async () => {
    await edit("Consult before applying.", "Consult, then apply.");
    const preview = await syncCapturing(true);
    const name = /CLAUDE\.md\.basou-edited-[0-9a-f]{16}/.exec(preview.stdout)?.[0] ?? "";
    const elsewhere = join(dir, "elsewhere.md");
    await writeFile(elsewhere, "not to be touched\n");
    await symlink(elsewhere, join(dir, name));

    await expect(doRunProtocolSync({ config: configPath, target: targetPath })).rejects.toThrow(
      /already holds the name/,
    );
    expect(await readFile(elsewhere, "utf8")).toBe("not to be touched\n");
  });

  /** Rewrite the stamp line of the written target. */
  async function rewriteStampLine(rewrite: (line: string) => string): Promise<void> {
    const body = await readFile(targetPath, "utf8");
    await writeFile(
      targetPath,
      body
        .split("\n")
        .map((l) => (l.startsWith("<!-- basou:protocols v1 ") ? rewrite(l) : l))
        .join("\n"),
    );
  }

  // Words typed on the stamp line itself: the stamp may still parse (words
  // after the closing `-->`, an extra field) or not (words in place of the
  // fields). The text below is untouched either way, and a write still
  // replaces the line.
  const stampLineEdits: { name: string; rewrite: (line: string) => string; words: string }[] = [
    {
      name: "words after the closing -->",
      rewrite: (l) => `${l} remember the Friday rule`,
      words: "remember the Friday rule",
    },
    {
      name: "an extra field",
      rewrite: (l) => l.replace(" -->", " note=friday-rule -->"),
      words: "note=friday-rule",
    },
    {
      name: "words in place of the fields",
      rewrite: () => "<!-- basou:protocols v1 TODO: move the Friday rule -->",
      words: "TODO: move the Friday rule",
    },
  ];

  for (const variant of stampLineEdits) {
    it(`keeps ${variant.name} on the stamp line when a sync replaces it`, async () => {
      await rewriteStampLine(variant.rewrite);
      const listed = await list();
      expect(listed).toContain(
        "Text: the block's stamp line is not as basou wrote it, so basou cannot tell what it last wrote.",
      );
      expect(listed).toContain("A sync or an unsync would discard it");
      expect(listed).not.toContain("Text: as basou last wrote it.");

      const { stderr } = await syncCapturing();
      expect(stderr).toContain("had a stamp line that is not as basou wrote it");
      const copies = await keptCopies();
      expect(copies).toHaveLength(1);
      expect(await readFile(join(dir, copies[0] ?? ""), "utf8")).toContain(variant.words);
      expect(await readFile(targetPath, "utf8")).not.toContain(variant.words);
    });

    it(`keeps ${variant.name} on the stamp line when an unsync removes it`, async () => {
      await rewriteStampLine(variant.rewrite);
      const err = captureStderr();
      captureStdout();
      await doRunProtocolUnsync({ target: targetPath });
      expect(joinCalls(err)).toContain("had a stamp line that is not as basou wrote it");
      const copies = await keptCopies();
      expect(copies).toHaveLength(1);
      expect(await readFile(join(dir, copies[0] ?? ""), "utf8")).toContain(variant.words);
      expect(await readFile(targetPath, "utf8")).not.toContain(PROTOCOL_START);
    });
  }

  it("names a new copy once when the target is spelled with . or .. segments", async () => {
    await mkdir(join(dir, "sub"));
    const spelled = `${dir}/sub/../CLAUDE.md`;
    await edit("Consult before applying.", "Consult, then apply.");
    const err = captureStderr();
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: spelled });
    const copies = await keptCopies();
    expect(copies).toHaveLength(1);
    expect(joinCalls(err).split(copies[0] ?? "").length - 1).toBe(1);
    expect(joinCalls(err)).toContain(join(dir, copies[0] ?? ""));
  });

  it("is kept by unsync too, which still removes the block", async () => {
    await edit("Consult before applying.", "Consult, then apply.");
    await chmod(targetPath, 0o600);

    const preview = captureStdout();
    await doRunProtocolUnsync({ target: targetPath, dryRun: true });
    expect(joinCalls(preview)).toContain(
      "[dry-run] The block has text that differs from what basou last wrote (it was edited after the last sync); unsync would discard it",
    );
    expect(await keptCopies()).toEqual([]);

    const out = captureStdout();
    const err = captureStderr();
    await doRunProtocolUnsync({ target: targetPath });
    expect(joinCalls(out)).toContain("Removed the basou:protocols block");
    expect(joinCalls(err)).toContain("and this unsync removed it");
    expect(joinCalls(err)).toContain("put the change in the source file and sync again");
    const body = await readFile(targetPath, "utf8");
    expect(body).not.toContain(PROTOCOL_START);
    expect(body).toContain("# My CLAUDE.md");
    const copies = await keptCopies();
    expect(copies).toHaveLength(1);
    const copyPath = join(dir, copies[0] ?? "");
    expect(await readFile(copyPath, "utf8")).toContain("Consult, then apply.");
    expect((await stat(copyPath)).mode & 0o777).toBe(0o600);
    expect(await list()).toContain(`Kept copy of an edited block: ${copyPath}`);
  });

  it("keeps nothing when unsync removes an untouched block", async () => {
    const err = captureStderr();
    captureStdout();
    await doRunProtocolUnsync({ target: targetPath });
    expect(joinCalls(err)).toBe("");
    expect(await keptCopies()).toEqual([]);
  });
});

describe("basou protocol list -- the delivery gate's state", () => {
  const settingsPath = () => join(dir, "settings.json");

  async function list(): Promise<string> {
    const out = captureStdout();
    await doRunProtocolList(
      { config: configPath, target: targetPath },
      { claudeSettingsPath: settingsPath() },
    );
    return joinCalls(out);
  }

  it("names when the text last changed and the token a delivery carries", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    const stamp = readStamp(await readFile(targetPath, "utf8"));
    const out = await list();
    expect(out).toContain("Block: installed in the global CLAUDE.md.");
    expect(out).toContain(`the text last changed ${stamp.changedAt}`);
    expect(out).toContain(`delivery token basou:protocol-updated:${stamp.contentHash}`);
    expect(out).toContain("Text: as basou last wrote it.");
  });

  it("says markers are malformed, not that the block is not installed", async () => {
    await writeFile(targetPath, `prose\n${PROTOCOL_START}\nbody\n`);
    const out = await list();
    expect(out).toContain("Block: markers malformed");
    expect(out).not.toContain("not installed");
  });

  it("says a block without a stamp hands running sessions nothing until the next sync", async () => {
    await writeFile(
      targetPath,
      `${PROTOCOL_START}\n${MANAGED_NOTE}\n\n## Review protocol\n\nConsult before applying.\n${PROTOCOL_END}\n`,
    );
    expect(await list()).toContain(
      "Stamp: none readable, so running sessions are not handed an update until the next 'basou protocol sync'.",
    );
  });

  it("says an empty block has nothing to hand", async () => {
    await writeFile(sourcePath, "\n");
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    expect(await list()).toContain("Text: empty, so there is nothing to hand a session.");
  });

  it("says when a sync would change the text", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    await writeFile(sourcePath, "## Review protocol\n\nA new rule, not yet synced.\n");
    const out = await list();
    expect(out).toContain("Text: as basou last wrote it.");
    expect(out).toContain(
      "Sources: a sync would change the block's text; until it runs, that change reaches no session.",
    );
  });

  it("exits as before and says the sources could not be compared when one is missing", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    await rm(sourcePath);
    const out = captureStdout();
    const err = captureStderr();
    process.exitCode = undefined;
    await runProtocolList(
      { config: configPath, target: targetPath },
      { claudeSettingsPath: settingsPath() },
    );
    expect(joinCalls(out)).toContain("Sources: could not be compared with the block.");
    expect(joinCalls(out)).toContain("does not exist");
    expect(joinCalls(err)).toBe("");
    expect(process.exitCode).toBeUndefined();

    // The same path does set a failure's exit code: a missing config is one.
    await runProtocolList(
      { config: join(dir, "absent.yaml"), target: targetPath },
      { claudeSettingsPath: settingsPath() },
    );
    expect(process.exitCode).toBe(1);
  });

  it("says the sources could not be compared when one holds a marker line", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    await writeFile(sourcePath, `## bad\n${PROTOCOL_END}\n`);
    expect(await list()).toContain("Sources: could not be compared with the block.");
  });

  it("names as kept copies only the regular files basou names that way", async () => {
    captureStdout();
    await doRunProtocolSync({ config: configPath, target: targetPath });
    await mkdir(join(dir, "CLAUDE.md.basou-edited-0123456789abcdef"));
    await writeFile(join(dir, "CLAUDE.md.basou-edited-notes"), "mine\n");
    await writeFile(join(dir, "CLAUDE.md.basou-edited-AAAABBBBCCCCDDDD"), "mine\n");
    await writeFile(join(dir, "CLAUDE.md.basou-edited-0123456789abcdef0"), "mine\n");
    await writeFile(join(dir, "elsewhere.md"), "mine\n");
    await symlink(join(dir, "elsewhere.md"), join(dir, "CLAUDE.md.basou-edited-fedcba9876543210"));
    const real = join(dir, "CLAUDE.md.basou-edited-00112233445566ff");
    await writeFile(real, "a kept block\n");

    const out = await list();
    expect(out.split("Kept copy of an edited block:").length - 1).toBe(1);
    expect(out).toContain(`Kept copy of an edited block: ${real} (kept `);
  });

  it("says whether the Stop hook is registered, as hook status reads it", async () => {
    expect(await list()).toContain(
      "Stop hook: not registered, so running sessions are never handed an update.",
    );
    await writeFile(
      settingsPath(),
      JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: "command", command: "basou hook stop" }] }] },
      }),
    );
    expect(await list()).toContain("Stop hook: registered");
    await writeFile(settingsPath(), "{ not json");
    expect(await list()).toContain("Stop hook: could not tell whether it is registered");
  });
});
