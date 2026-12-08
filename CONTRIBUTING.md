# Contributing to Basou

Thanks for your interest in Basou! The scoped `@basou/*` packages are
published to npm, and from `1.0` the CLI, the `@basou/sdk` read API and the
on-disk formats follow semantic versioning (see
[docs/spec/compatibility.md](docs/spec/compatibility.md)). Basou is
maintained by a single author. This document describes how to set up the
project, the change conventions we follow, and the easiest way to report
problems.

## Reporting issues / friction

The fastest path right now is to open an issue on
[github.com/basou-dev/basou/issues](https://github.com/basou-dev/basou/issues)
using one of the templates:

- **Bug report** — when the CLI errors out, prints something
  surprising, or `pnpm test` fails on a fresh checkout. Please run
  through the
  [Quickstart sanity-check checklist](https://basou.dev/quickstart/#sanity-check-checklist)
  first — if any of those four lines fails, mention which one in
  the issue title.
- **Feature request / UX friction** — when something *works* but is
  unintuitive (e.g. `basou status` printed a confusing label, a
  spec section is missing, a command spelling surprised you).

Security-sensitive issues should *not* go through the public tracker
— see [Security policy](#security-policy) below.

## Development setup

```bash
git clone https://github.com/basou-dev/basou.git
cd basou
pnpm install
pnpm -r build
pnpm test       # all green at HEAD; baseline noted in CHANGELOG.md
```

Prerequisites:

- Node.js **22.18 or later on the 22 line, 24.11 or later on 24, or 26 or
  later** to build: the `engines.node` of tsup, which builds the bundles. What
  is built runs on 22.12.0 or later (`engines.node` in the root
  `package.json`), and CI runs the tests on that floor.
- pnpm **>= 8.15.0**
- Git

`@types/node` is pinned to the lowest Node.js release that `engines.node`
admits (22.12.0 today), so `pnpm typecheck` refuses a Node.js API that the
floor does not have, even when the Node.js you develop on has it. Dependabot
does not raise its major or minor. A change that raises the floor (see
[the Node.js policy](docs/spec/compatibility.md#nodejs-a-minor-drops-a-release-line-only-past-its-end-of-life))
moves the pin with it.

After the first build, `pnpm --filter @basou/cli link --global`
exposes a `basou` binary on your `$PATH`. The
[quickstart](https://basou.dev/quickstart/) walks through the rest
end-to-end.

## Coding conventions

- **TypeScript with `strict: true`**. We use `unknown` + type
  guards rather than `any`; `enum` is avoided in favour of union
  literals; `interface` is avoided in favour of `type` for
  consistency.
- **ESM throughout**. Relative imports end in `.js` (per the
  TypeScript ESM contract); external packages are imported without
  an extension.
- **Named exports only** (the CLI entry point is the only
  default-export exception).
- **`pnpm lint`** (= biome) is the source of truth for formatting
  and lint; `pnpm typecheck` for types. Both must pass on every
  pull request.
- **`pnpm test`** (= vitest) runs each package's suite; new
  features land with tests in the same commit. CI runs
  `pnpm test:coverage`, which additionally enforces a per-package
  coverage **ratchet floor**
  (`packages/{core,cli,sdk}/vitest.config.ts`): a PR that drops coverage
  below the floor fails. When your tests raise coverage,
  raise the floor in the same PR — floors only ever move up. The shared
  measurement policy lives in `vitest.coverage.ts`.
- **The SDK's public API is recorded in
  `packages/sdk/etc/sdk.api.md`.** `pnpm -r build` rewrites it from the
  declarations `@basou/sdk` ships (API Extractor), and CI fails when the
  rewritten file differs from the committed one. A change to what the SDK
  exports commits the rewritten report with it, so the change shows in
  review.
- **Error messages stay pathless on the CLI surface.** basou
  maintains a "no absolute paths in stderr" contract, and a
  workspace-write-time path sanitizer follows the same principle. See
  [docs/spec/](docs/spec/) for the full rules.

## Commits and pull requests

- **English-only convention**: Commit messages (subject + body), pull
  request titles and descriptions, issue text, GitHub Discussions, and
  the bundled `.github/` issue / PR templates are all written in
  English. This follows the project's OSS global accessibility stance —
  English as a lingua franca for global contributors and users — and is
  not exclusion of any specific language. The same convention applies
  to comments inside `.github/workflows/*`. The one exception is the
  `AGENTS.md` symlink at the repository root: its target lives in the
  internal planning repository, is git-ignored from this repository, so
  it follows that repository's language conventions (Japanese) rather
  than this one.
- **Commit prefix**: `basou:` for source / behaviour changes, `docs:`
  for documentation. Body explains the *why*, not just the *what*.
- **One commit, one topic**. Avoid bundling unrelated fixes.
- **CHANGELOG.md** entries live in the `## Unreleased` section;
  promote to a versioned section as part of the release commit.
  CI refuses a pull request that edits anything from the first
  released-version heading down — two PRs appending at the same
  position once merged CLEAN and silently left one entry inside an
  already-published section.
- **Pull request titles** should be a single declarative sentence
  ("Fix Lock-is-held message wording" rather than "WIP"). The PR
  body uses the template that auto-populates from
  `.github/PULL_REQUEST_TEMPLATE.md`.
- We do **not** sign commits in this repo today. AGENTS.md tooling
  may attach a Co-Authored-By trailer; that's expected and stays.

### Branching

- `main` is the only long-lived branch.
- Topic branches use `<area>/<short-slug>` (e.g.
  `cli/session-start-label`, `docs/quickstart-sanitize-note`).
- Force-push is allowed on your own topic branch before review;
  never on `main`.

### Tests for new code

- **CLI subcommands**: add an integration test in
  `packages/cli/src/commands/<name>.test.ts` that exercises the
  happy path plus at least one failure mode.
- **Core APIs**: unit-test in
  `packages/core/src/.../*.test.ts` next to the implementation. The
  storage layer in particular has a per-file test fixture pattern
  we ask new code to follow.
- **Schema changes**: round-trip the new shape through its
  `*.schema.test.ts` file with a positive and a strict-mode
  rejection case.

If you're unsure what tests to write, open a draft PR — we'd rather
discuss the test plan than have you guess.

## Release flow (for maintainers)

1. Land all `## Unreleased` items on `main`.
2. Promote the section header (`## Unreleased` → `## X.Y.Z —
   YYYY-MM-DD`).
3. Bump `version` in all four package manifests in lockstep:
   `packages/core/package.json`, `packages/cli/package.json`,
   `packages/sdk/package.json`, and `packages/basou/package.json`
   (the `basou` installer tracks the same version even though it is
   not yet auto-published — see [docs/release-checklist.md](docs/release-checklist.md)).
4. `pnpm install` (refreshes `pnpm-lock.yaml`), then `pnpm -r
   build && pnpm typecheck && pnpm test && pnpm lint`.
5. Commit as `basou: Release vX.Y.Z (<headline>)`.
6. `git tag -a vX.Y.Z -m "..."` with a short summary.
7. Push the branch and land the bump on `main` (through a PR, like any
   other change).
8. **Smoke-test the release workflow while the dry-run window is open** —
   once, from `main`, before the tag is pushed:

   ```bash
   gh workflow run release.yml --ref main -f dry_run=true
   ```

   This runs `verify`, packs each tarball, and completes the npm OIDC
   handshake without publishing anything. It only passes inside that
   window: `pnpm publish --dry-run` still asks the registry, so as soon
   as `main`'s version exists on npm the run fails with `You cannot
   publish over the previously published versions: X.Y.Z`. That is how
   the 2026-09-04 attempt failed — it ran against a `main` still at the
   already-published `0.38.0`, and every step before the registry check
   had passed. There is no way to smoke-test the workflow outside the
   window, so run it here or not at all.
9. Push the tag.
10. (Once npm publish is enabled:) `pnpm -r publish --access public`.
    See [docs/release-checklist.md](docs/release-checklist.md) for the
    dry-run + tarball verification step that should run before this.
11. **Merge the docs-site bump PR the release workflow opened, and read the
    version back off the live site.** The workflow opens that PR on its own but
    nobody merges it on its own, and an unmerged one is invisible: the release
    looks complete from every angle except the site. That happened with `0.36.0`
    -- the PR sat open and basou.dev served the previous version for two days,
    and it was only noticed because the NEXT release's PR happened to overwrite
    the same files. A release is not done until the published version, the
    GitHub release, and the site all say the same thing.

    That job can also fail on a registry propagation race: it retries the
    install four times over about a minute, and npm's CDN sometimes takes
    longer than that to serve the version just published. `0.39.0` failed
    this way with `ERR_PNPM_NO_MATCHING_VERSION ... The latest release of
    @basou/cli is "0.38.0"` while the publish jobs beside it had all
    succeeded. Publishing is already done at that point, so the remedy is
    to re-run the failed job once the registry answers -- never to re-tag:

    ```bash
    npm view @basou/cli@X.Y.Z version   # wait until this answers
    gh run rerun <run-id> --failed
    ```

## Security policy

If you find an issue that allows leaking machine-private paths,
secrets, or local-file contents into `.basou/` — or any other
class of issue that has security implications — please *do not*
open a public issue. Instead, report it privately via GitHub
Security Advisories
(<https://github.com/basou-dev/basou/security/advisories/new>) or
by mailing hello@basou.dev. Acknowledgement within 3 business
days is the goal.

### Advisories in dependencies

The dependencies that reach users are kept apart from those that only run
in this repository:

- **Dependencies of the published packages** are what npm installs on a
  user's machine with `basou`, `@basou/cli`, `@basou/sdk` and `@basou/core`.
  CI gates them: the `audit` job of `.github/workflows/security.yml` runs
  `pnpm audit --prod --audit-level=moderate` and fails on an advisory of
  moderate severity or higher.
- **Development-only dependencies** (the tools that build, test, lint and
  report the API) are not in the published tarballs and do not run on a
  user's machine. Their advisories are tracked through Dependabot alerts
  and fixed on `main`, by updating the dependency or, when the vulnerable
  package is a transitive one, with an entry under `pnpm.overrides` in the
  root `package.json`. Such a fix does not get a release of its own.

If you think an advisory in a development-only dependency does reach users,
report it privately as above.

## Code of Conduct

This project adopts the
[Contributor Covenant 2.1](CODE_OF_CONDUCT.md). By participating
you agree to abide by its terms.

## License

By contributing you agree that your contributions will be licensed
under the [Apache 2.0 license](LICENSE) that covers this project.
