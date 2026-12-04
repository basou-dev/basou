import { stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { expandTilde } from "../lib/source-root-scope.js";
import type { BasouPaths } from "../storage/basou-dir.js";
import { readManifest } from "../storage/manifest.js";

/**
 * Where a relative linked file is looked for: the repository root (the parent
 * of `.basou/`), then each declared source root, resolved against the
 * repository root as capture resolves them (the manifest admits only relative
 * ones). A manifest that cannot be read leaves the repository root alone.
 *
 * A linked file is kept as the agent passed it, relative to wherever the
 * capture ran, so `decisions.md` and the warnings at capture time both look
 * for it from these bases.
 */
export async function linkedFileBases(paths: BasouPaths): Promise<string[]> {
  const repoRoot = dirname(paths.root);
  const bases = [repoRoot];
  let roots: readonly string[] = [];
  try {
    roots = (await readManifest(paths)).import?.source_roots ?? [];
  } catch {
    return bases;
  }
  for (const root of roots) {
    const base = resolve(repoRoot, root);
    if (!bases.includes(base)) bases.push(base);
  }
  return bases;
}

/**
 * Find a linked file the way `decisions.md` does: a `~` / `~/...` path under
 * the home directory, an absolute path as it is, and a relative one from each
 * of `bases` in turn ({@link linkedFileBases}). Returns the absolute path of
 * the first candidate that exists, or `null` when none does. Existence is
 * checked with `stat`, which follows a symlink, so a dangling symlink is not
 * found.
 */
export async function locateLinkedFile(
  file: string,
  bases: readonly string[],
  homeDir: string,
): Promise<string | null> {
  const expanded = expandTilde(file, homeDir);
  const candidates = isAbsolute(expanded) ? [expanded] : bases.map((b) => resolve(b, expanded));
  for (const abs of candidates) {
    try {
      await stat(abs);
      return abs;
    } catch {
      // Not from this base; try the next.
    }
  }
  return null;
}
