# Releasing dsh-model-pool

Publishing is tag-driven. `package.json` holds the single source of truth for the version,
and the git tag `vX.Y.Z` must match it exactly. Pushing a `v*` tag runs
`.github/workflows/release.yml`, which verifies the tag against `package.json`, publishes to
npm with **Trusted Publishing** (OIDC) and provenance, and creates the GitHub Release. The
same workflow can be dispatched manually with an existing tag.

## Trusted Publishing (no npm token)

Releases authenticate with **Trusted Publishing**: the workflow declares `id-token: write`,
the npm CLI — upgraded by the workflow to a version that supports OIDC — detects the GitHub
Actions environment, exchanges the OIDC token for a short-lived npm credential, and publishes.
There is no `NPM_TOKEN` secret in this repository and CI needs none. npm signs a provenance
attestation that points back to the workflow run.

Two reasons this is the setup to keep:

- Long-lived tokens can leak, sit in a secret, and need rotation; OIDC credentials exist only
  for the duration of one job.
- npm is retiring bypass-2FA tokens for direct publishing in **January 2027**, so token-based
  CI publishing has a known end date.

### One-time setup

A trusted publisher can only be configured **after the package exists on npm**, which is why
`0.1.0` was bootstrapped with a one-off token publish. Once the package exists, configure the
relationship once:

1. Open the package's access settings:
   <https://www.npmjs.com/package/dsh-model-pool/access>
2. Under **Trusted Publisher**, choose **GitHub Actions** and fill in:
   - **Organization or user**: `BruceZhang1993`
   - **Repository**: `dsh-model-pool`
   - **Workflow filename**: `release.yml` (the filename only, not the path)
   - **Environment name**: leave empty
   - **Allowed actions**: allow `npm publish` (optionally also `npm stage publish`)
3. Save.

Or from the CLI (npm >= 11.15; it prompts for interactive 2FA):

```sh
npm trust github dsh-model-pool --repo BruceZhang1993/dsh-model-pool \
  --file release.yml --allow-publish
npm trust list dsh-model-pool   # verify the configuration
```

Nothing else has to be stored: no secret to add, rotate or revoke for CI.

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
2. Upgrades npm to a Trusted-Publishing-capable version (>= 11.5.1).
3. Reads the version from `package.json` and compares it to the tag (`vX.Y.Z` → `X.Y.Z`),
   and requires an **annotated** tag. A mismatch or a lightweight tag fails the run
   **before** anything is published.
4. Runs `npm publish --access public --provenance`. The publish authenticates through the
   workflow's OIDC token (`id-token: write`), not a token secret; npm attaches the
   provenance attestation. A version that is already on npm is skipped.
5. Creates the GitHub release for that tag with `gh release create --title --generate-notes
   --verify-tag`; an existing release keeps its notes.

One tag therefore produces two artifacts that must agree: `dsh-model-pool@X.Y.Z` on npm with
a provenance attestation, and a GitHub release on `vX.Y.Z`.

If the trust relationship is missing or misconfigured, step 4 fails before anything reaches
npm. Fix the configuration on npmjs.com, then dispatch the workflow with that tag again —
both the publish and the release steps are idempotent, so repeating a release is safe.

## Publish an existing tag

A tag whose release run failed — or that was pushed before Trusted Publishing was configured
— can be published without moving the tag:

```sh
gh workflow run release.yml --repo BruceZhang1993/dsh-model-pool --ref master -f tag=v0.1.0
gh run watch
```

The dispatch checks out `v0.1.0`, verifies it against `package.json`, publishes with
provenance, and leaves an existing release and its notes untouched. No secret setup is
involved.

## Manual fallback

If GitHub Actions is unavailable and a maintainer must publish from a laptop, interactive 2FA
is required. This produces no provenance attestation, so the tag-driven path is the one to
prefer:

```sh
# from a clean checkout of the tagged commit
git checkout vX.Y.Z
npm test
npm run check
npm login                    # interactive browser/2FA login
npm publish --access public --otp <six digit code>
```

Then create the release yourself:

```sh
gh release create vX.Y.Z --title vX.Y.Z --generate-notes --verify-tag
```

## Verify a published release

```sh
npm view dsh-model-pool version dist-tags      # published version + latest tag
npm audit signatures --prefix <scratch dir>    # verifies registry signatures and provenance
```

The provenance statement is also visible from the npm package page and at
<https://registry.npmjs.org/-/npm/v1/attestations/dsh-model-pool@VERSION>.

## Pre-flight checklist

- `npm test` passes (`node --test test/*.test.mjs`).
- `npm run check` passes.
- `npm pack --dry-run` lists the expected files: `index.js`, `client.js`, `lib/`,
  `cordis.patch.yml`, `locale/`, `icon.svg`, `README.md`, `README.zh-CN.md`,
  `CHANGELOG.md`, `LICENSE` and `docs/installation.md` + `docs/installation.zh-CN.md`
  (`package.json` `files` controls this list).
- `CHANGELOG.md` has a dated entry for the version.
- The tag matches `package.json` exactly, and that version is not already on npm.
- The trusted publisher for `release.yml` is still configured (npm package → Access).

There are no runtime dependencies, so no install step is needed before publishing.

## Versioning

Semantic Versioning. While the project is `0.x`, breaking changes may ship in a minor
version; patch releases stay backwards compatible.
