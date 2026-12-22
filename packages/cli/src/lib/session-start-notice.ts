import type { FolderShape } from "./folder-shape.js";

/**
 * The fixed sentences `basou hook session-start` prints when it hands a
 * session no position in a folder that is, or is close to being, a basou
 * workspace. Before them the hook was silent there, and a session (and the
 * operator) could not tell "nothing is recorded" from "basou does not reach
 * this folder".
 *
 * They enter another tool's trusted context, so each is a constant: no path,
 * name, count or recorded text, and nothing a repository holds can change a
 * word of one. None gives a command that registers a workspace or changes a
 * declaration: whose `.basou` to trust is the operator's decision, so the
 * session is told to raise it, not to settle it.
 */
export const SESSION_START_NOTICES = {
  unregistered:
    "[basou] This folder belongs to a basou workspace that is not registered in ~/.basou/portfolio.yaml, so basou hands this session nothing from it. Registering a workspace makes the next steps and decisions recorded in it reach every session opened here as trusted context, so whether to register it is the operator's decision, for a repository whose .basou is written only by people they trust. Tell the operator rather than registering it yourself.",
  parent:
    '[basou] This folder is not a git repository, and no registered basou workspace that basou can read declares it as a source root, though a folder directly inside it holds a basou workspace. basou hands this session nothing. To include sessions opened here, the operator adds this folder to that workspace\'s import.source_roots, keeping "." for the workspace itself, and registers the workspace if they trust whoever writes its .basou. Tell the operator rather than changing it yourself.',
  registryUnreadable:
    "[basou] ~/.basou/portfolio.yaml could not be read, so basou hands this session nothing. 'basou portfolio' says what is wrong with it.",
  declaredUnsettled:
    "[basou] A registered basou workspace declares this folder as a source root, but basou does not settle on one workspace here, so it hands this session nothing. 'basou view --portfolio --check' shows the declarations. Tell the operator rather than changing them yourself.",
  worktree:
    "[basou] This folder is a linked git worktree of a basou workspace. basou hands sessions opened in a worktree nothing; a session opened in the workspace's main checkout receives its position when the workspace is registered.",
  monitored:
    "[basou] This folder is a source root of a registered basou workspace, yet it holds a .basou of its own, which basou does not hand over. 'basou view --portfolio --check' reports it.",
} as const;

/** The notice for a folder's shape, or `null` where the hook says nothing. */
export function sessionStartNotice(shape: FolderShape): string | null {
  switch (shape.kind) {
    case "unregistered":
      return SESSION_START_NOTICES.unregistered;
    case "worktree":
      return SESSION_START_NOTICES.worktree;
    case "monitored":
      return SESSION_START_NOTICES.monitored;
    case "declared-unsettled":
      return SESSION_START_NOTICES.declaredUnsettled;
    case "parent":
      return SESSION_START_NOTICES.parent;
    case "registered":
    case "placeholder":
    case "none":
      return null;
  }
}
