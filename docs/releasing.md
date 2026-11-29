# Release Process

## Overview

Optimystic uses [bumpp](https://github.com/antfu/bumpp) for version bumping and follows semver.
Tags use the `v` prefix (e.g. `v0.7.0`).

## Prerequisites

- `yarn check` passes — the full gate (see below)
- Clean working tree (`git status` shows no uncommitted changes)

### `yarn check`

One command, run before every release:

```bash
yarn check
```

It runs, in order:

| Step | What it covers |
|------|----------------|
| `yarn lint` | eslint across the monorepo |
| `yarn lint:docs` | documentation citations still point at code that exists |
| `yarn lint:deps` | shared libp2p packages stay on one major — in declared ranges and in the installed tree; peer ranges match the dev ranges they are tested against |
| `yarn build` | every package compiles |
| `yarn typecheck` | `tsc --noEmit` for the packages whose build does not type-check |
| `yarn check:rn` | the React Native entry and the Quereus plugin bundle with Metro and compile with Hermes, as a phone app's build does |
| `yarn test` | unit suites — fast, no sockets |
| `yarn test:integration` | real-socket libp2p suites |

`yarn check:rn` bundles compiled `dist/` output, so it runs after the build. It never runs the
bundle: globals, polyfills, native modules and behaviour on a device stay unchecked — see
[packages/rn-bundle-check/readme.md](../packages/rn-bundle-check/readme.md).

`yarn lint:docs` and `yarn lint:deps` need no build, so they run first: a broken citation or a
package installed at a second major is reported in seconds rather than after a full compile. What
`yarn lint:deps` guards, and what it cannot see, is in
[AGENTS.md § Dependencies](../AGENTS.md#dependencies).

`yarn typecheck` exists because two packages (`quereus-plugin-optimystic`, `quereus-plugin-crypto`)
build with **tsup/esbuild**, which strips types without checking them — every other package builds
with `tsc` and is checked by `yarn build` itself. It must run **after** `yarn build`: those two
packages' specs import their own `dist/index.js`, whose `.d.ts` only exists once the build has run,
so `yarn typecheck` on a clean tree fails with unresolved-module errors rather than real ones.

`yarn test` includes one suite that no other step can stand in for: `packages/upgrade-check` starts the
working tree's build over data that earlier *published* releases wrote, and checks that it reads all of
it and writes on top of it. Every other suite writes and reads with one build. It needs no network — the
older data is checked in, one fixture per release — so it only covers the releases someone recorded; see
step 4 below and [packages/upgrade-check/readme.md](../packages/upgrade-check/readme.md).

`yarn test:integration` is the step that matters most and is the easiest to skip by accident: the
integration specs are **env-gated** (`OPTIMYSTIC_INTEGRATION=1`) and live in a separate per-package
`test:integration` script, so **plain `yarn test` does not run them**. They cover real TCP meshes,
FRET cohort assembly, threshold-signed membership certificates, and cross-node reactivity and
matchmaking over real sockets — the behaviour that only appears once packets actually move.

## Quick Release

```bash
yarn check      # run this first
yarn release
```

`yarn release` runs a preflight prompt (`scripts/release-preflight.mjs`) that restates the checklist,
reports the working-tree and upstream state, and waits for you to type `release` to confirm — then
`yarn bump` (interactive version prompt, commits, tags, pushes), then `yarn pub` (build + publish each
package), then `yarn await-published` (waits until npm serves every package at its new version — see
[When the release is finished](#when-the-release-is-finished)), then `yarn release:finish`
(`scripts/release-finish.mjs`), which creates the GitHub release page ([step 5](#5-create-the-github-release))
and records the release's upgrade fixture ([step 4](#4-record-what-the-release-writes)).

`yarn release:finish` runs after an irreversible publish, so a failing step is an unfinished release,
not a failed one. It attempts every step even when one fails, then names the commands still left to
run and exits non-zero. `yarn release:finish --only gh-release` or `--only fixture` runs one step; the
fixture step skips recording when the version's fixture directory already exists, so it is safe to
re-run. Before it existed, `yarn release` stopped at the release page and the fixture was a step a
person had to remember, which is how 1.29.1 and 1.30.0 went out without one until they were recorded
afterwards.

The preflight is a **reminder, not a substitute**: it does not run `yarn check` for you. Publishing
is irreversible for a given version number, so the confirmation is deliberate rather than a
y/N keypress.

For automation, `node scripts/release-preflight.mjs --yes` (or `CI=1`) bypasses the prompt. Without a
terminal and without an explicit bypass the preflight aborts rather than assuming consent.

### When the release is finished

`yarn pub` returns once `npm publish` has returned for every package, but npm starts serving each new
version at its own moment: for 1.3.0, `@optimystic/db-core` and `@optimystic/db-p2p` appeared 30–90 s
after the other packages, and a downstream upgrade run in that gap installed a mix of old and new
versions. So `yarn release` ends with `yarn await-published` (`scripts/await-published.mjs`), which
asks npm for every public package at the version in its `package.json` every 5 s, with the npm
configuration `npm publish` used, until all of them are served.

"Served" means two things, checked in order. npm must list the version, and the version's tarball —
the file `npm install` downloads, at the `dist.tarball` URL npm gives — must answer a request with
200. The registry makes the tarball available separately from the version listing, and later: for
sereus 1.8.0 every version was listed while three tarballs still answered 404 several minutes
afterwards, so an install run on the listing alone would have failed.

The script's last line is the one to wait for:

```
all 9 packages published and visible on npm at 1.3.0
```

**Upgrade downstream repositories only after that line.** Before it, an upgrade can resolve a mix of
versions, or fail to download one.

If ten minutes pass first, it lists each package still missing, with the reason — not listed yet,
listed but its tarball not downloadable yet, or the error npm or the tarball request reported — and
exits non-zero: the release is not finished. `OPTIMYSTIC_PUBLISH_WAIT_SECONDS` changes the deadline.
The script can be run on its own at any time — after an interrupted `yarn release`, or after
publishing a package that failed — and reports on the versions currently in the manifests.

## Step by Step

### 1. Ensure a clean working tree

```bash
git status          # no uncommitted changes
git pull origin main
```

### 2. Bump, commit, tag, and push

```bash
# Interactive — prompts for version type (major / minor / patch / prerelease)
yarn bump

# Or specify the release type directly
yarn bump --release patch
yarn bump --release minor
yarn bump --release major
```

`bumpp` will:
1. Update `version` in all `package.json` files (recursive)
2. Commit the changes
3. Create an annotated tag: `v{version}`
4. Push the commit and tag to `origin`

### 3. Publish to npm, and wait until npm serves it

```bash
# Publish all public packages (build + publish each)
yarn pub

# Wait until npm serves every one of them at the new version
yarn await-published
```

See [When the release is finished](#when-the-release-is-finished) for what the wait's last line means.

### 4. Record what the release writes

```bash
yarn release:finish --only fixture        # yarn release runs this
# or by hand: yarn workspace @optimystic/upgrade-check write-fixture {version}, then commit and push
```

Installs the packages just published into a scratch directory, has them write the upgrade-check
scenario to each storage backend a deployment runs on, and packs the result into
`packages/upgrade-check/fixtures/{version}/`, which the finish step commits and pushes. From then on `yarn test` checks that every
later build still reads what this release wrote. Needs the network, and the packages must already be
on npm: run it after `yarn await-published` has reported them all visible.

### 5. Create the GitHub release

```bash
yarn release:finish --only gh-release   # yarn release runs this
yarn gh-release              # the same step on its own
yarn gh-release --dry-run    # print the title and body; change nothing
```

`scripts/gh-release.mjs` creates the release page for the tag `v{version}`, taking the version from
the root `package.json` and refusing a tag that does not exist (`--verify-tag`). The body is that
version's section of `.release-notes.pending.md`: the section titled `# v{version}`, or else the
first section when it is the cycle's `# Unreleased — since …` one. Its links to files in this
repository are pointed at the tag, since a release page resolves no relative link. Once the page
exists the section is removed from the file, and the removal is committed and pushed. With no
section for the version, the page takes GitHub's generated notes and the file is left alone.

It needs `gh` logged in with permission to create releases. If it fails after `yarn
await-published`, the packages are published and only the page is missing: run `yarn gh-release`
again once the cause is fixed.

## Prerelease / RC

```bash
yarn bump --release prerelease --preid rc    # e.g. 0.7.0-rc.0
yarn bump --release prerelease --preid beta  # e.g. 0.7.0-beta.0
```

Publish prereleases with a dist-tag so they don't become `latest`:

```bash
# Manually publish each package with --tag next
```

## Version Alignment

All packages in the monorepo share the same version number. The `--recursive` flag in the bump script ensures this stays in sync. Do not manually edit version numbers in individual `package.json` files.

- NOTE: sharing a version number does not make a host install them together. Our packages name each other with `workspace:^`, which publishes as a caret range, so a host that pins one package at an older version gets the newest matching siblings beneath it — installing `@optimystic/quereus-plugin-optimystic@1.0.0-beta.3` today resolves `@optimystic/db-core@1.2.0` and `@optimystic/db-p2p@1.2.0`. The upgrade-check scenario runs without error on exactly that mix (checked by hand when that suite was added; nothing runs it routinely). If a release ever changes a contract one of our packages relies on in another — a return value's meaning, a thrown error's type — such hosts break at runtime, where types cannot see it; that is the point to publish exact internal versions (`workspace:*`) instead of caret ranges.

## Checklist

- [ ] `yarn check` passes (lint + lint:docs + lint:deps + build + typecheck + check:rn + test + **test:integration**)
- [ ] Clean working tree
- [ ] `yarn release` (or `yarn bump` + `yarn pub` + `yarn await-published` + `yarn release:finish` separately); `await-published` ends with `all N packages published and visible on npm at {version}`
- [ ] Only then: tell downstream repositories to upgrade
- [ ] `yarn release:finish` ended with `v{version} is finished` — release page created, upgrade fixture recorded, committed and pushed (otherwise run the commands it names)
