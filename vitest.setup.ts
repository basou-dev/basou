import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

/**
 * Test-wide isolation from the developer's home directory.
 *
 * Every package's vitest.config.ts lists this file in `setupFiles`, so it runs
 * before each test file. It points HOME (and USERPROFILE, which `os.homedir()`
 * reads on Windows) at a fresh empty directory for the duration of that file,
 * then restores both and removes the directory.
 *
 * Without it, a command that resolves a repository with no store of its own
 * reads the real `~/.basou/portfolio.yaml` and the manifest of every workspace
 * registered there, and orient and the session-start hook read the real
 * `~/.basou/hosts.yaml`. A test then passes or fails on the state of the
 * developer's machine, which CI (whose home has no `~/.basou`) never sees. Git
 * child processes inherit the variable too, so they read no global gitconfig
 * from the developer's home (XDG_CONFIG_HOME or GIT_CONFIG_GLOBAL, if set,
 * still apply).
 *
 * A test that needs a home of its own still sets one up itself, or mocks
 * `node:os`; that takes precedence over this default.
 */
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const isolatedHome = mkdtempSync(join(tmpdir(), "basou-test-home-"));
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;

const removeIsolatedHome = (): void => {
  rmSync(isolatedHome, { recursive: true, force: true });
};
const restoreHome = (): void => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
};
// afterAll does not run for a file that fails while it is being collected, so
// the directory is also removed when the worker exits.
process.once("exit", removeIsolatedHome);

// In a worker thread, process.env is a copy that os.homedir() does not read, so
// the assignment above would not isolate anything. The default pool (forks)
// runs test files in child processes, where it does. Refuse to run otherwise.
if (homedir() !== isolatedHome) {
  restoreHome();
  removeIsolatedHome();
  process.off("exit", removeIsolatedHome);
  throw new Error(
    "vitest.setup.ts could not isolate HOME: os.homedir() does not follow process.env.HOME in this pool. Run the tests with the forks pool.",
  );
}

afterAll(() => {
  restoreHome();
  removeIsolatedHome();
  process.off("exit", removeIsolatedHome);
});
