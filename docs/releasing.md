# Releasing dsh-model-pool

Publishing is tag-driven. `package.json` holds the single source of truth for the version,
and the git tag `vX.Y.Z` must match it exactly. Pushing a `v*` tag runs
`.github/workflows/release.yml`, which verifies the tag against `package.json`, publishes to
npm with provenance, and creates the GitHub Release. The normal flow has no manual publish
step; the same workflow can also be dispatched manually with an existing tag when that tag was
pushed before npm was configured.

## One-time maintainer setup

1. **Create an npm token.** On npmjs.com → Access Tokens → Generate New Token →
   *Granular Access Token*. Give it *Read and write* access to the `dsh-model-pool` package
   (or to all packages, if you prefer) and allow publishing. Copy the token once — npm will
   not show it again.
2. **Store it as `NPM_TOKEN`.** GitHub repo → Settings → Secrets and variables → Actions →
   New repository secret, name `NPM_TOKEN`, value the token from step 1. The release
   workflow authenticates with it against `registry.npmjs.org`.
3. **Check `repository` in `package.json`.** It must point at
   `github.com/BruceZhang1993/dsh-model-pool`. npm provenance binds the published artifact to
   that repository and to the workflow run that built it; a wrong or missing URL weakens the
   attestation.
4. **Leave the workflow permissions alone.** It needs `contents: write` to create the GitHub
   release and `id-token: write` for the OIDC token provenance is generated from. Both are
   already declared in `release.yml`.

## Cut a release

1. Update `CHANGELOG.md`: move the `Unreleased` entries under a new `## [X.Y.Z] - YYYY-MM-DD`
   heading.
2. Bump the version in `package.json`.
3. Commit.
4. Create an **annotated** tag named `vX.Y.Z`.
5. Push the branch, then push the tag — the tag push is what triggers the release.
6. Watch the Actions run; npm and the GitHub release are the output.

```sh
# 1. changelog + version (this edits package.json but does not tag)
$EDITOR CHANGELOG.md
npm version 0.2.0 --no-git-tag-version

# 2. commit the release
git add package.json CHANGELOG.md
git commit -m "release: v0.2.0"

# 3. annotated tag, matching package.json exactly
git tag -a v0.2.0 -m "v0.2.0"

# 4. publish: pushing the tag triggers the release workflow
git push origin master
git push origin v0.2.0
```

Never move, reuse or force-push a release tag. npm has already stored that version and the
GitHub release is bound to the tag; a bad release is fixed by publishing a new version, not
by rewriting history.

## What the workflow does

`.github/workflows/release.yml` runs on `push` of any `v*` tag, or on a manual dispatch that
names one:

1. Checks out the tagged commit and sets up Node.js.
2. Reads the version from `package.json` and compares it to the tag (`vX.Y.Z` → `X.Y.Z`),
   and requires an **annotated** tag. A mismatch or a lightweight tag fails the run
   **before** anything is published.
3. Runs `npm publish --access public --provenance`, authenticating with the `NPM_TOKEN`
   secret against `registry.npmjs.org`. Provenance works because the job has `id-token:
   write`.
4. Creates the GitHub release for that tag with `gh release create --title --generate-notes
   --verify-tag`.

One tag therefore produces two artifacts that must agree: `dsh-model-pool@X.Y.Z` on npm with
a provenance attestation, and a GitHub release on `vX.Y.Z` with generated notes.

If the `NPM_TOKEN` secret is missing, step 3 is skipped with a warning annotation and the run
still succeeds, so the tag and the GitHub release exist even before npm is configured. Add the
secret and publish that tag with a manual dispatch (below). Steps 3 and 4 are idempotent — a
version already on npm is skipped and an existing release keeps its notes — so re-running a
release is always safe.

## Publish an existing tag

A tag pushed before the `NPM_TOKEN` secret existed already has its GitHub release, but its
run skipped the npm publish. After storing the secret, dispatch the same workflow with that
tag:

```sh
gh secret set NPM_TOKEN   # paste the token when prompted
gh workflow run release.yml --ref master -f tag=v0.1.0
gh run watch
```

The dispatch checks out `v0.1.0`, verifies it against `package.json`, publishes with
provenance, and leaves the existing release and its notes untouched.

## Manual fallback

If GitHub Actions is unavailable, or a maintainer must publish from a laptop:

```sh
# from a clean checkout of the tagged commit
git checkout vX.Y.Z
npm test
npm run check
npm publish --access public
```

That publishes without provenance — the attestation comes from the workflow's OIDC token, so
the tag-driven path is the one to prefer. Then create the release yourself:

```sh
gh release create vX.Y.Z --title vX.Y.Z --generate-notes --verify-tag
```

## Pre-flight checklist

- `npm test` passes (`node --test test/*.test.mjs`).
- `npm run check` passes.
- `npm pack --dry-run` lists the expected files: `index.js`, `client.js`, `lib/`,
  `cordis.patch.yml`, `locale/`, `icon.svg`, `README.md`, `README.zh-CN.md`,
  `CHANGELOG.md`, `LICENSE` and `docs/installation.md` + `docs/installation.zh-CN.md`
  (`package.json` `files` controls this list).
- `CHANGELOG.md` has a dated entry for the version.
- The tag matches `package.json` exactly, and that version is not already on npm.

There are no runtime dependencies, so no install step is needed before publishing.

## Versioning

Semantic Versioning. While the project is `0.x`, breaking changes may ship in a minor
version; patch releases stay backwards compatible.
