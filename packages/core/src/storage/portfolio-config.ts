import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Document, isMap, isNode, isSeq, parse, parseDocument, type YAMLSeq } from "yaml";
import { findErrorCode } from "../lib/error-codes.js";
import { readYamlFile } from "./yaml-store.js";

/**
 * GUI configuration for `basou view --portfolio`: the set of workspaces a single
 * owner wants to orient across in one screen. This is local GUI config, NOT
 * provenance/trail data — it is not part of the workspace schema bundle and is
 * never committed into a monitored repo. Because it is not a committed manifest,
 * absolute paths are required here (the `import.source_roots` relative-only rule
 * exists to keep committed manifests path-clean; that constraint does not apply
 * to a user-level config under $HOME).
 *
 * Each entry's `path` must be a **planning master** — the repo that OWNS the
 * `.basou/` store (a grouped project's `-planning` hub, or a solo project's own
 * repo). It is NOT the throwaway **workspace view** dir (the symlink aggregator,
 * which has no `.basou/` of its own) and NOT a member / source-root repo the
 * master aggregates. Listing a master's view or a member repo alongside the
 * master resolves back to that same master and shows a duplicate card; `basou
 * view --check` flags it as `redundant`. ("workspace" is used two ways in basou —
 * the registered planning master here, and the generated view dir; a portfolio
 * entry always means the former.)
 *
 * Shape:
 *   version: 1            # optional; a file with any other value is refused
 *   workspaces:
 *     - path: /abs/path/to/planning-master   # required, absolute (~ allowed); the .basou-owning anchor
 *       label: my-project                    # optional display label
 */
export type PortfolioWorkspace = { path: string; label?: string };

/**
 * Canonical location of the portfolio config. Worked out when it is asked
 * for, not when the package is imported: `os.homedir()` can throw where there
 * is neither a HOME nor a passwd entry, and importing must not.
 */
export function defaultPortfolioConfigPath(): string {
  return join(homedir(), ".basou", "portfolio.yaml");
}

/** Thrown by {@link loadPortfolioConfig} when there is no config file at all. */
export class PortfolioConfigMissingError extends Error {}

/** Expand a leading `~` / `~/` to the user's home directory. */
function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/** Why a read failed, as far as its error code says, for the end of a sentence. */
function readFailure(cause: unknown): string {
  if (findErrorCode(cause, "EACCES") || findErrorCode(cause, "EPERM")) return ": not permitted";
  if (findErrorCode(cause, "EISDIR")) return ": it is a directory";
  return "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read and validate `~/.basou/portfolio.yaml` (or an injected path for tests),
 * returning the workspace list with each `path` expanded and made absolute, and
 * de-duplicated by resolved path (first occurrence wins, preserving its label
 * and order). Throws an Error with a pathless, user-facing message on a missing
 * file, invalid YAML, a malformed shape, a non-absolute path, or an empty list.
 */
export async function loadPortfolioConfig(
  configPath: string = defaultPortfolioConfigPath(),
): Promise<PortfolioWorkspace[]> {
  let raw: unknown;
  try {
    raw = await readYamlFile(configPath);
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "YAML file not found") {
      throw new PortfolioConfigMissingError(
        "No portfolio config at ~/.basou/portfolio.yaml. The operator registers a workspace there with 'basou portfolio add <path>'; or pass --workspace <path>.",
      );
    }
    if (error instanceof Error && error.message === "Failed to parse YAML content") {
      throw new Error("~/.basou/portfolio.yaml is not valid YAML.");
    }
    if (error instanceof Error && error.message === "Failed to read YAML file") {
      throw new Error(`~/.basou/portfolio.yaml could not be read${readFailure(error.cause)}.`, {
        cause: error,
      });
    }
    throw error;
  }
  return parsePortfolioConfig(raw);
}

/**
 * The validation {@link loadPortfolioConfig} applies to a parsed registry,
 * for a writer that must check the document it is about to put in place
 * against exactly what the reader accepts. Same errors, same result.
 *
 * A `version` other than `1` is refused, naming the value: basou writes only
 * `version: 1` (or none), and a reader that skipped a key it does not know
 * could not later be narrowed by a version that adds one.
 */
export function parsePortfolioConfig(raw: unknown): PortfolioWorkspace[] {
  // The version first: a file of another version may not hold a list at all,
  // and that is what its reader has to be told.
  if (isRecord(raw) && raw.version !== undefined && raw.version !== 1) {
    throw new Error(
      `~/.basou/portfolio.yaml has version ${describeVersion(raw.version)}; this basou reads only version 1.`,
    );
  }
  if (!isRecord(raw) || !Array.isArray(raw.workspaces)) {
    throw new Error("~/.basou/portfolio.yaml must contain a 'workspaces:' list.");
  }

  const seen = new Set<string>();
  const result: PortfolioWorkspace[] = [];
  for (const entry of raw.workspaces) {
    if (!isRecord(entry) || typeof entry.path !== "string" || entry.path.trim().length === 0) {
      throw new Error("Each portfolio workspace needs a non-empty string 'path'.");
    }
    if (entry.label !== undefined && typeof entry.label !== "string") {
      throw new Error("A portfolio workspace 'label' must be a string when present.");
    }
    const expanded = expandTilde(entry.path.trim());
    if (!isAbsolute(expanded)) {
      throw new Error(
        "Portfolio workspace paths must be absolute (or start with '~'); use --workspace for relative ad-hoc paths.",
      );
    }
    const abs = resolvePortfolioPath(entry.path);
    if (seen.has(abs)) continue;
    seen.add(abs);
    result.push(entry.label !== undefined ? { path: abs, label: entry.label } : { path: abs });
  }

  if (result.length === 0) {
    throw new Error("~/.basou/portfolio.yaml has no workspaces.");
  }
  return result;
}

/**
 * Spell a `version` value for an error message: a number or a short string as
 * written, anything else by its kind, so the message stays one short line and
 * carries nothing but the value itself.
 */
function describeVersion(value: unknown): string {
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: replacing control characters is the point.
    const printable = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
    return JSON.stringify(printable.length > 32 ? `${printable.slice(0, 32)}...` : printable);
  }
  if (value === null) return "null (empty)";
  if (Array.isArray(value)) return "a list";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/** An entry's `path` as the reader resolves it: trimmed, `~`-expanded, absolute. */
function resolvePortfolioPath(path: string): string {
  return resolve(expandTilde(path.trim()));
}

/**
 * Parse registry text for a rewrite: the document (comments and all) and the
 * list the reader takes from it. Refuses, with the reader's own errors, a text
 * the reader would refuse, so a rewrite never starts from a registry basou
 * does not read.
 */
function parseRegistryForRewrite(current: string): {
  doc: Document;
  list: PortfolioWorkspace[];
  seq: YAMLSeq;
} {
  const doc = parseDocument(current);
  if (doc.errors.length > 0) throw new Error("~/.basou/portfolio.yaml is not valid YAML.");
  const list = parsePortfolioConfig(doc.toJS());
  const seq = doc.get("workspaces", true);
  if (!isSeq(seq)) {
    // The reader took a list from it, so the list is spelled as an alias.
    throw new Error(
      "~/.basou/portfolio.yaml spells its 'workspaces:' list as a YAML alias, which basou reads but does not rewrite; edit the file by hand.",
    );
  }
  return { doc, list, seq };
}

/** The document as text. An alias whose anchor is gone cannot be written. */
function registryText(doc: Document): string {
  try {
    return doc.toString();
  } catch (error: unknown) {
    throw new Error(
      "~/.basou/portfolio.yaml could not be rewritten: a YAML alias in it refers to what this would take out. Nothing was written; edit the file by hand.",
      { cause: error },
    );
  }
}

/**
 * Put `above`, the comment lines that stood over an entry being taken out, in
 * front of `below`, the comment that stands where they go: over the next entry,
 * or at the end of the list. A comment can head the entries after it, or keep
 * one the operator disabled, and which it does cannot be told.
 */
function joinComments(above: string, below: string | null | undefined, gap: boolean): string {
  if (below === null || below === undefined) return above;
  return `${above}${gap ? "\n\n" : "\n"}${below}`;
}

/**
 * Throw unless `text` reads back, through the same validation the reader
 * applies, as exactly `expected`.
 */
function assertReadsBackAs(text: string, expected: PortfolioWorkspace[]): void {
  let actual: PortfolioWorkspace[];
  try {
    actual = parsePortfolioConfig(parse(text));
  } catch {
    actual = [];
  }
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      "~/.basou/portfolio.yaml could not be rewritten to read back as intended; nothing was written.",
    );
  }
}

/**
 * The registry text with `entry` appended to its `workspaces:` list, for
 * `basou portfolio add`. `current` is the file's text, or `null` when there is
 * none, in which case a new registry is written with `version: 1`. Comments
 * and entries are kept, though the layout may be normalized; the label is
 * written as a string. Throws when `current` is not a registry the reader
 * accepts, or when the result would not read back as the old list plus
 * `entry` -- an entry whose path the list already holds included.
 */
export function addPortfolioEntryText(current: string | null, entry: PortfolioWorkspace): string {
  const value =
    entry.label !== undefined ? { path: entry.path, label: entry.label } : { path: entry.path };
  let text: string;
  let expected: PortfolioWorkspace[];
  if (current === null) {
    text = new Document({ version: 1, workspaces: [value] }).toString();
    expected = [value];
  } else {
    const { doc, list, seq } = parseRegistryForRewrite(current);
    seq.add(doc.createNode(value));
    text = registryText(doc);
    expected = [...list, value];
  }
  assertReadsBackAs(text, expected);
  return text;
}

/**
 * The registry text without the entries whose resolved path is in `paths`, for
 * `basou portfolio remove`, or `null` when no entry would remain: the reader
 * refuses an empty list, and no registry file is the ordinary state of having
 * registered nothing. Every entry that resolves to one of `paths` is removed,
 * a duplicate spelling included. The comment lines above a removed entry stay,
 * over the next entry or at the end of the list; those beside or inside it go
 * with it. Throws as {@link addPortfolioEntryText} does.
 */
export function removePortfolioEntriesText(
  current: string,
  paths: ReadonlySet<string>,
): { text: string | null; removed: number } {
  const { doc, list, seq } = parseRegistryForRewrite(current);
  const kept: unknown[] = [];
  let above: string | null = null;
  for (const item of seq.items) {
    const path = isMap(item) ? item.get("path") : undefined;
    if (isMap(item) && typeof path === "string" && paths.has(resolvePortfolioPath(path))) {
      if (item.commentBefore) {
        above =
          above === null
            ? item.commentBefore
            : joinComments(above, item.commentBefore, item.spaceBefore === true);
      }
      continue;
    }
    if (above !== null && isNode(item)) {
      item.commentBefore = joinComments(above, item.commentBefore, item.spaceBefore === true);
      above = null;
    }
    kept.push(item);
  }
  if (above !== null) seq.comment = joinComments(above, seq.comment, false);
  const removed = seq.items.length - kept.length;
  seq.items = kept;
  const expected = list.filter((entry) => !paths.has(entry.path));
  if (expected.length === 0) return { text: null, removed };
  const text = registryText(doc);
  assertReadsBackAs(text, expected);
  return { text, removed };
}

/** Whether a portfolio workspace's path resolves to something on disk. */
export function portfolioPathExists(path: string): boolean {
  return existsSync(path);
}

/**
 * Whether a portfolio workspace's path owns a `.basou/` store, i.e. is an
 * initialized planning master. A store is a DIRECTORY, as basou's own resolver
 * requires, so a stray regular file named `.basou` does not count.
 */
export function portfolioPathInitialized(path: string): boolean {
  try {
    return statSync(join(path, ".basou")).isDirectory();
  } catch {
    return false;
  }
}
