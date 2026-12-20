# Changelog — @blueprime/cross-store

All notable changes to `@blueprime/cross-store` are documented here. This package is versioned
**independently** of `typeorm-timescaledb` / `@blueprime/timescaledb-core`.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **A `char` reference key no longer truncates every probe to one character.**
  `= ANY($1::char[])` casts to `character(1)`, so a `char(8)` key `'AB'` was looked up as `'A'` and
  reported `not_found`. `char` now canonicalises to `bpchar` (unbounded, same blank-insensitive
  equality); proven against a real container. (#300)
- **Snapshot rows are frozen deeply.** The shallow `Object.freeze` left a `jsonb`
  object or array column writable, so one validator could change what a sibling check sharing the
  deduplicated row read. Plain objects and arrays are now frozen recursively. A `Date`, `Buffer` or
  typed-array value cannot be frozen and is still shared between validators — treat those as
  read-only. (#300)
- **Depends on core as `^<version>`, and refuses to publish against an unreleased core.** The
  dependency was `workspace:*`, published as an exact pin of whatever core version was in the repo
  at tag time — with nothing checking that version was on npm. A tag cut after core was bumped but
  before core was released produced an uninstallable package. The release now packs `^<version>`
  and its publish job refuses unless that range resolves on npm. (#300)
- **The optional `@prisma/client` peer accepts `>=5.0.0`** (was `^5 || ^6`, an install-time
  `ERESOLVE` for Prisma 7 users). The adapter never imports `@prisma/client`; it calls only
  `$queryRawUnsafe` on a structurally typed client. CI exercises Prisma 6; 5 and 7 are not tested.
  (#300)

## [0.2.2] - 2026-07-27

Documentation-only patch. **No source changes** — published so the npm package page documents
`requiredScopeColumns` (added in 0.2.1) and why it makes tenant isolation fail closed.

## [0.2.1] - 2026-07-27

Patch release: correctness fixes from the full-library audit, no new capability.
One **critical** fix — writes were refused outright for an unassigned optional
reference — plus tenant-isolation and key-matching fixes.

### Fixed

- **One malformed id poisoned an entire batch as a retryable outage.** A group resolves in a single
  `= ANY($1::uuid[])`, so one non-uuid value makes PostgreSQL reject the whole statement (`22P02`).
  That was classified as `unavailable` — transient — so the batch retried forever and every
  provably-valid sibling id failed with it. `22P02`/`22003` are now permanent, reported as
  `misconfigured` with a message naming the cause. (The classifier still refuses to read a SQLSTATE
  out of an error _message_ for these codes: `22P02` echoes the offending value, which would let
  hostile data forge a classification.)
- **A row the database matched could be reported `not_found`.** Results were indexed by the driver's
  raw value, but PostgreSQL matches `char(n)`/`bpchar` ignoring trailing blanks (the driver returns
  the value space-padded) and `citext` case-insensitively. Keys are now normalized per column type on
  both the indexing and lookup side.
- **`number` ids past `Number.MAX_SAFE_INTEGER` could resolve against the wrong row** — such a value
  has already lost precision, so two distinct bigint ids collapse onto one double. They are now
  rejected with a message directing callers to `string`/`bigint`.
- **`verifyReferences` could throw despite documenting that it never does** — a non-class row wedged
  a paged reconciliation sweep instead of being reported. In sweep mode it is now an `invalid`
  verdict; the write path still fails closed.
- **Tenant isolation could not be made mandatory.** `scopeColumns` is only an allow-list, so a check
  that omitted the scope entirely resolved across every tenant. Registry entries now accept an
  optional `requiredScopeColumns`, and a check missing one raises `SCOPE_VIOLATION` — additive and
  backward-compatible (entries that do not set it behave exactly as before); it exists purely as the
  mechanism of this fix.

- **Writes were refused for an optional `@Resolve` field that was never assigned.** A nullable
  cross-store reference declared the idiomatic way (`parentId?: string`, left unset) has no own
  property on the instance. `lockValidatedFields` — the save-time TOCTOU guard — required an own
  descriptor, so it threw `INVALID_ARGUMENT` and the entity was never saved, even though the field
  correctly resolved as `not_referenced`. The error also misreported the cause as "an inherited
  getter/setter or a non-configurable field". An absent property is now locked as a non-writable
  `undefined` and removed again on restore, so the guarantee is unchanged (a post-validation
  mutation still throws); genuinely unlockable shapes — an **inherited accessor** or a
  non-configurable field — continue to fail closed. Found by the pre-release audit; covered by
  regression tests for both the absent-property and inherited-accessor paths.

## [0.2.0] - 2026-07-22

Correctness + registry-hardening release (finishing the M3 cross-store milestone). No breaking
changes — all additions are additive and opt-in.

### Added

- **`targetIsUnique` registry invariant** — a new optional flag on `register({ … })` asserting the
  reference target column is unique (PK/UNIQUE). Resolution assumes this (it takes one row per key
  value); a target left undeclared is surfaced by `registry.nonUniqueTargets()` and the new
  `warnNonUniqueTargets(registry, warn)` startup helper.
- **`columnType` — index-preserving param casts** — a new optional base-SQL-type on the registry
  entry (e.g. `'uuid'`, `'bigint'`). When set, the fetch casts the bound **parameter**
  (`col = ANY($1::uuid[])`) instead of the column, keeping the target's btree index usable while
  still working under Prisma's type-strict binding. Allowlist-validated (`safeColumnType`) at
  registration, canonical storage, and the driver boundary — a type name is interpolated as a cast
  target, never bound, so only bare scalar types pass.
- **`ReconciliationResult.misconfigured`** — `verifyReferences` now surfaces a misconfigured target
  in its own bucket (see below) instead of mislabelling it or crashing the sweep.

### Fixed

- **Permanent SQL errors are no longer masked as retryable.** A mis-declared target (an undefined
  table/column/schema — SQLSTATE `42P01` / `42703` / `3F000` / …) previously surfaced as a retryable
  `ADAPTER_UNAVAILABLE` verdict, hiding a permanent wiring bug that a reconciliation sweep would
  re-queue forever. It now surfaces as a distinct **`misconfigured`** verdict carrying the new
  `REFERENCE_MISCONFIGURED` error code. The write path still fails loud (`assertAllResolved` throws),
  while `verifyReferences` keeps its "never crash" contract by partitioning it into the new
  `misconfigured` bucket. Transient failures and permission/syntax errors stay `ADAPTER_UNAVAILABLE`.

### Notes

- `ResolveStatus` gains a `'misconfigured'` member and `CrossStoreErrorCode` gains
  `REFERENCE_MISCONFIGURED` — additive to the public taxonomy.
- Verdicts remain mode-invariant across the native / `compareAsText` / `columnType` fetch strategies
  (the engine's post-fetch `String()` match is the backstop), so a non-canonical input resolves to
  the same `not_found` in every mode.

## [0.1.0] - 2026-07-21

First published release. Application-level validated cross-**database** `@Resolve` references —
referential integrity between two separate database instances that cannot share a SQL foreign key.

### Added

- **`ReferenceRegistry`** — anti-injection allowlist of `(store, table, column)` triples (+ scope
  columns), with deep-frozen entries and conflict-detecting registration.
- **`resolveReferences` + `assertAllResolved`** — batch-first resolve engine (one `findMany` per
  `(store, table, column, scope)` group); adapter failure surfaces `ADAPTER_UNAVAILABLE` and is never
  collapsed into `REFERENCE_NOT_FOUND`; validators fail closed; verdicts returned in input order.
- **Adapters** (structural; ORM is an optional peer, never imported by the core):
  `@blueprime/cross-store/typeorm` `DataSourceAdapter` (native index-friendly `= ANY($1)` over any
  `SqlRunner`) and `@blueprime/cross-store/prisma` `PrismaAdapter` (`col::text = ANY($1)` for Prisma's
  type-strict binding).
- **`@Resolve('store.table.column', { scope, validators, required })`** decorator + `resolveEntities`
  — the ORM-agnostic entity declaration surface (module-private metadata; no prototype mutation).
- **`createManyResolved` / `createResolved` / `verifyReferences`** (`./typeorm`) — validate-then-write
  inside the caller's transaction with a save-time re-check that closes the value **and** scope TOCTOU
  windows (issue #140), and a reconciliation sweep partitioning `{ dangling, unavailable }`.
- **`CrossStoreError`** taxonomy separating `REFERENCE_NOT_FOUND` from `ADAPTER_UNAVAILABLE`.

### Notes

- Depends on `@blueprime/timescaledb-core` for identifier-safety primitives.
- ESM-only; Node `^20.19.0 || >=22.12.0`. Cross-database integrity is best-effort with an honest,
  documented TOCTOU window, mitigated by append-only targets, caller-transaction validate-then-write,
  and the reconciliation sweep.

[0.2.0]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/compare/cross-store-v0.1.0...cross-store-v0.2.0
[0.1.0]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/releases/tag/cross-store-v0.1.0
