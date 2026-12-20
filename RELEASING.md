# Releasing

Releases are cut by **pushing a version tag**. The [`release`](.github/workflows/release.yml)
workflow then publishes both packages to npm.

## One-time setup (npmjs.com)

1. Create/confirm the **`@blueprime`** npm org (owns `@blueprime/timescaledb-core`).
2. Pick an auth method for the `release` workflow:
   - **Automation token (recommended — reliable today):** create a granular npm automation
     token scoped to both packages and add it as the repo secret **`NPM_TOKEN`**. The
     workflow still emits npm **provenance** via `id-token: write`.
   - **Trusted Publishing (tokenless OIDC):** add a trusted publisher for **both** packages
     → GitHub Actions, repo `BluePrime-Technologies/typeorm-timescaledb`, workflow
     `release.yml`, and leave `NPM_TOKEN` unset. Tokenless publishing needs npm ≥ 11.5.1; the
     `publish` job runs on Node 24 (bundled npm 11.x) and refuses up front if its npm is older.
     If a release still fails to authenticate, use the token method.

Both package names (`typeorm-timescaledb`, `@blueprime/timescaledb-core`) are PUBLISHED and owned
by the `@blueprime` org — they have been since 0.1.0. The one-time setup below applies only to a
fresh environment or a credential rotation, not to an ordinary release.

## Public claims gate

Before publishing a release, updating npm-facing documentation, or preparing public
release notes, run the [public claims checklist](docs/public-claims-checklist.md).
Use [feature status](docs/feature-status.md) as the source of truth
for what is shipped, planned, experimental, or unsupported.

Do not publish release copy that presents planned features as shipped functionality.

## Cutting a release

1. Bump the version in **both** `packages/core/package.json` and `packages/typeorm/package.json`
   to the same value (they release in lockstep), add a dated `CHANGELOG.md` section for the
   version (and update its compare links), bump the `typeorm-timescaledb` range in
   `examples/quickstart/package.json` to the new version — `^X.Y.Z` for a release, `^X.Y.Z-rc.N`
   for a prerelease (npm only matches a prerelease from a range naming the same `X.Y.Z` with a
   prerelease tag). On 0.x a caret never crosses a minor, so the example would otherwise keep
   installing the previous release; `pnpm check:version-claims` fails until the range admits the
   version being released. Open a PR, and merge it once CI is green.
2. From an up-to-date `main`:
   ```sh
   git tag v0.1.0        # must equal the package version
   git push origin v0.1.0
   ```
3. The `release` workflow runs in two jobs. **`build`** (read-only token, no OIDC) verifies the
   tag is on `main` and matches the package versions, runs the malware guard, then the same gates
   CI runs — format, version claims, lint, build, typecheck, unit tests and the package smoke test
   — and packs the two tarballs. **`publish`** (the only job with `id-token: write`) checks out and
   installs nothing: it downloads those tarballs, checks each one's layout and the `name` and
   `version` npm will read from it against the tag (refusing a missing, extra or mismatched tarball before publishing anything),
   and `npm publish`es **core first**, then **typeorm-timescaledb**, with provenance. Packing
   rewrites the `workspace:^` core dependency to `^<core version>`.

## Releasing `@blueprime/cross-store` (independent version line)

`@blueprime/cross-store` versions **independently** of `typeorm-timescaledb` /
`@blueprime/timescaledb-core` (it is on `0.2.x` while they are on `0.8.x`). It has its own
workflow ([`release-cross-store.yml`](.github/workflows/release-cross-store.yml)) triggered by a
distinct tag prefix:

```sh
# after bumping packages/cross-store/package.json + its CHANGELOG on a merged main:
git tag cross-store-v0.1.0   # must equal packages/cross-store version
git push origin cross-store-v0.1.0
```

It has the same two-job shape. The `build` job verifies the tag is on `main` and matches the
cross-store version, runs the same gates, and packs the tarball; packing rewrites its `workspace:^`
core dependency to `^<the core version in the repo at that commit>` — the REPO's version, not
necessarily one that is published. So the `publish` job first checks the tarball's packed name and
version against the tag, then that the range resolves on npm, refusing if it does not (release core
with its `v*` tag first), and only then publishes with provenance.
Idempotent — re-run the tag if it half-fails.

On 0.x a caret range pins the minor (`^0.8.0` is `>=0.8.0 <0.9.0`), so a cross-store cut against
core 0.8 and a `typeorm-timescaledb` 0.9 still install two copies of core, and `instanceof
TimescaleError` does not hold across them. Cut a cross-store release after each core minor.

## If a release half-publishes

Publishing is sequential (core, then typeorm-timescaledb) and **idempotent** — each step
skips a version already on npm. So if core publishes but typeorm-timescaledb fails (e.g. a
transient npm outage), just **re-run the `release` workflow on the same tag**: it skips the
already-published core and publishes the rest.

## Scoped-package "published but 404" (first publish under a new org)

A scoped package's **first** publish under a freshly created npm org can report success
(`+ @blueprime/...`, "public access") yet still return **404** to anonymous `npm view` /
`npm install` until access is re-asserted. The `release` workflow now defends against this by
running `npm access set status=public @blueprime/timescaledb-core` after the core publish
(idempotent; skipped under tokenless OIDC since there's no token for the access call). If you
ever hit it manually, the fix is the same one-liner, authenticated as the publishing account.

## Notes

- The published `typeorm-timescaledb` README is the repo root `README.md` (copied in via the
  package `prepack` step); `@blueprime/timescaledb-core` ships its own README.
- Pre-publish quality is already validated on every PR (lint, typecheck, unit, the integration
  matrix on pinned TimescaleDB versions — `2.18.0-pg16` and `2.29.1-pg17` across the Node/TypeORM
  cross, plus `2.19.0-pg16`, `2.26.0-pg17` and `2.29.1-pg18` legs — and the `test:package-smoke`
  script). Floating `latest-pg17`/`latest-pg18` run only in the weekly scheduled
  `integration-latest` job, which is `continue-on-error`: an early warning, not a merge gate and not
  a compatibility claim. That script packs and imports every entrypoint of ALL THREE published
  packages, typechecks a consumer against them, and checks the CLI bin's execute bit. This note
  overstated that coverage twice before it was true: `@blueprime/cross-store` was absent until
  0.8.0, and its `./prisma` subpath was only checked for file presence, never imported, until #302.
- The DEPRECATED Node leg (`^20.19.0`) is certified by the `node-support` CI job rather than the
  unit matrix, which cannot run on Node 20 (vitest 5 requires >=22.12). It installs the real
  tarballs of all three packages on Node 20 and on Node 22, imports every entrypoint, and asserts
  the CLI deprecation notice fires on the former and stays silent on the latter.
- The release workflows no longer assume the tagged commit passed CI: their `build` jobs re-run
  the CI gates listed above (not the Docker integration matrix). (Adding `publint` and
  `@arethetypeswrong/cli` to catch exports-map regressions the smoke test can miss is a tracked
  follow-up — they are NOT wired yet.)
