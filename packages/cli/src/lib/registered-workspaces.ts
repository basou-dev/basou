import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import {
  basouPaths,
  loadPortfolioConfig,
  PortfolioConfigMissingError,
  readManifest,
} from "@basou/core";

/**
 * One workspace registered in `~/.basou/portfolio.yaml`, as the resolution of a
 * folder outside git reads it. Only registered workspaces are ever read: a
 * manifest no registry entry names is never opened.
 */
export type RegisteredWorkspace = {
  /** The registered path, through `realpath`. */
  root: string;
  /** The registry label, or the folder's name. */
  label: string;
  /**
   * The source roots its own manifest declares, each resolved against
   * {@link root} and through `realpath` (a root that does not resolve is left
   * out). `undefined` when the manifest is absent or cannot be read.
   */
  sourceRoots: string[] | undefined;
  /**
   * Whether `.basou` is a plain directory and `manifest.yaml` a plain file.
   * Only then may the manifest's declarations resolve a folder to this
   * workspace: a linked manifest could be one no registry entry names.
   */
  plainStore: boolean;
};

export type RegistryRead =
  | { state: "absent" }
  | { state: "unreadable"; detail: string }
  | { state: "readable"; workspaces: RegisteredWorkspace[] };

/**
 * Read the portfolio registry and the manifest of each workspace it names,
 * de-duplicated by `realpath` (the first spelling's label wins). An entry
 * whose path does not resolve is left out. Never throws: an absent registry and
 * one that cannot be read are reported as states, for the caller to word.
 */
export async function readRegisteredWorkspaces(configPath: string): Promise<RegistryRead> {
  let entries: Awaited<ReturnType<typeof loadPortfolioConfig>>;
  try {
    entries = await loadPortfolioConfig(configPath);
  } catch (error: unknown) {
    if (error instanceof PortfolioConfigMissingError) return { state: "absent" };
    return { state: "unreadable", detail: error instanceof Error ? error.message : String(error) };
  }
  const workspaces: RegisteredWorkspace[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const root = await realpathOrNull(entry.path);
    if (root === null || seen.has(root)) continue;
    seen.add(root);
    const paths = basouPaths(root);
    const plainStore =
      (await lstatKind(paths.root)) === "directory" &&
      (await lstatKind(paths.files.manifest)) === "file";
    let sourceRoots: string[] | undefined;
    try {
      const manifest = await readManifest(paths);
      sourceRoots = [];
      for (const declared of manifest.import?.source_roots ?? ["."]) {
        const real = await realpathOrNull(resolve(root, declared));
        if (real !== null && !sourceRoots.includes(real)) sourceRoots.push(real);
      }
    } catch {
      sourceRoots = undefined;
    }
    workspaces.push({ root, label: entry.label ?? basename(root), sourceRoots, plainStore });
  }
  return { state: "readable", workspaces };
}

/** Why a declared folder outside git does not resolve to a workspace. */
export type UnsettledReason =
  /** Two or more registered workspaces declare it. */
  | "declared_more_than_once"
  /** The one workspace that declares it has a linked `.basou` or manifest. */
  | "linked_store"
  /** It is the filesystem root, the home directory, or a folder above it. */
  | "home_or_above"
  /** It holds another registered workspace, or a source root another declares. */
  | "holds_another_workspace"
  /** Neither the workspace nor a repository it declares is directly inside it. */
  | "nothing_directly_inside";

export type DeclaredFolderVerdict =
  | { kind: "undeclared" }
  | { kind: "settled"; workspace: RegisteredWorkspace }
  | { kind: "unsettled"; claimants: RegisteredWorkspace[]; reason: UnsettledReason };

/**
 * Settle a folder outside git (and not a workspace view) on the registered
 * workspace whose own manifest declares it as a source root, under three
 * conditions that keep a declaration from reaching further than the folder of
 * repositories it names:
 *
 *  (a) the folder is not the filesystem root, the home directory, or a folder
 *      above the home directory;
 *  (b) it holds no other registered workspace, and no source root another
 *      registered workspace declares;
 *  (c) the workspace itself, or a source root it declares, is directly inside
 *      it.
 *
 * Exactly one registered workspace may declare it, and that workspace's
 * `.basou` and manifest must be plain (not linked). A folder some workspace
 * declares that fails any of this is `unsettled`, with the first reason that
 * applies; a folder no readable manifest declares is `undeclared`.
 *
 * `folder` and `home` are expected through `realpath`. Pure: it reads nothing.
 */
export function settleDeclaredFolder(
  folder: string,
  workspaces: ReadonlyArray<RegisteredWorkspace>,
  home: string,
): DeclaredFolderVerdict {
  const claimants = workspaces.filter(
    (ws) => ws.root !== folder && (ws.sourceRoots ?? []).includes(folder),
  );
  const only = claimants[0];
  if (only === undefined) return { kind: "undeclared" };
  if (claimants.length > 1) {
    return { kind: "unsettled", claimants, reason: "declared_more_than_once" };
  }
  if (!only.plainStore) return { kind: "unsettled", claimants, reason: "linked_store" };
  if (parse(folder).root === folder || folder === home || isInside(home, folder)) {
    return { kind: "unsettled", claimants, reason: "home_or_above" };
  }
  const holdsAnother = workspaces.some(
    (ws) =>
      ws !== only &&
      (isInside(ws.root, folder) || (ws.sourceRoots ?? []).some((s) => isInside(s, folder))),
  );
  if (holdsAnother) return { kind: "unsettled", claimants, reason: "holds_another_workspace" };
  const directlyInside =
    dirname(only.root) === folder ||
    (only.sourceRoots ?? []).some((s) => s !== folder && dirname(s) === folder);
  if (!directlyInside) return { kind: "unsettled", claimants, reason: "nothing_directly_inside" };
  return { kind: "settled", workspace: only };
}

/**
 * True when `child` is `parent` itself or nested inside it (both expected
 * canonical). Outside is `..` or `../...`, not any name beginning with two dots.
 */
export function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export async function realpathOrNull(p: string): Promise<string | null> {
  try {
    return await realpath(p);
  } catch {
    return null;
  }
}

async function lstatKind(p: string): Promise<"directory" | "file" | "other" | "missing"> {
  try {
    const s = await lstat(p);
    if (s.isDirectory()) return "directory";
    if (s.isFile()) return "file";
    return "other";
  } catch {
    return "missing";
  }
}
