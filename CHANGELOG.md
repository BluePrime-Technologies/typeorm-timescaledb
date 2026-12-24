# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Both packages (`typeorm-timescaledb` and `@blueprime/timescaledb-core`) are versioned
and released in lockstep. `@blueprime/cross-store` is versioned **independently** and keeps its own
[CHANGELOG](packages/cross-store/CHANGELOG.md); cross-store changes recorded below before it split
out are kept as history.

## [Unreleased]

### Added

- **`generateComposedMigration(dataSource, options?)` — one migration for TypeORM's tables AND the
  TimescaleDB layer** (M4.5, #235). Until now a new hypertable needed two generators run by hand
  and merged: TypeORM's `migration:generate` for the table, this package for the conversion, and the
  conversion only works once the table exists. The composed migration creates the tables first and
  converts them after, and removes the statements TypeORM should never run against a hypertable —
  above all the `DROP INDEX` of the time index `create_hypertable()` makes, which TypeORM proposes
  on every run. Removed statements are returned in `filtered`, never dropped silently. Both halves
  diff the live database, so a later run contains only the change. It refuses rather than return a
  migration that would mislead: inexpressible drift, a `refuse-by-default` step, or an ambiguous
  index. Rendered with `renderComposedMigration` (`.ts`) or `renderComposedMigrationSql` (`.sql`).
  An existing ordinary table can be converted when it is empty; TimescaleDB's new time index name
  is predicted, and a rollback that would collide with it, or that TimescaleDB would reject on the
  hypertable the table stays, is refused or (outside `mode: 'strict'`) has the colliding inverse
  removed and reported. Converting a table that already holds rows is not supported yet (#290).
  (#288)
- **`generate --with-typeorm` and `--strict`** — the composed migration from the CLI (#292). Writes
  one `.ts` file, or with `--output sql` the forward `.sql` file plus a `.sql.down` rollback — named
  so that no `*.sql` deploy loop can pick the rollback up as a forward migration. Never overwrites an
  existing migration. Prints every TypeORM statement it removed with the reason (also on a no-change
  run), reports statements that cannot run in a transaction and the `migrationsTransactionMode:
'none'` setting they need, and writes nothing when neither half has a change. `--strict` refuses
  instead of removing. The composed `down()` keeps TypeORM's own inverses, so rolling back a
  migration that created a table drops it. Also `"withTypeorm": true` in
  `timescaledb.config.json`. `pull`'s base-DDL caveat now points here.
- **Two error codes for migration generation: `TSDB_MIGRATION_REFUSED` and
  `TSDB_CONCURRENT_SCHEMA_CHANGE`** (#312). Every refusal of the composed migration —
  `generateComposedMigration`, `composeMigration`, `filterTypeormDiff`, `classifyAutoIndexes` and
  `renderComposedMigrationSql` — now throws `MIGRATION_REFUSED` with a stable `context.guard` naming
  the check (for example `rename-target-occupied`, `down-collision`, `strict-filter`), and an auto
  index changing while the migration is generated (including a second auto-shaped index appearing
  between the two reads) throws `CONCURRENT_SCHEMA_CHANGE`. They were
  `INVALID_ARGUMENT`, which callers could not tell apart from a real argument error; that code is now
  kept for genuinely invalid arguments (an uninitialized DataSource, a `defaultSchema` that
  disagrees with the connection). Drift the live database makes impossible to plan is refused the same way, `context.guard` being
  the new `context.liveConflict` tag `diffSchemaState` puts on those errors: `rename-onto-existing-hypertable`,
  `time-dimension-changed`, `space-partition-drift`, `unexpressible-live-threshold`,
  `missing-cagg-source`; a live threshold the statement builders reject (a negative one set by
  hand) is `unexpressible-live-threshold` too, and a live job schedule they reject (kept because none
  is declared) is `unexpressible-live-schedule` (`check` and `push` still report them as
  `INVALID_ARGUMENT`). Callers that branch on `code` should match the new codes; none of the composed APIs is in a release yet.

### Changed

- **`generateTimescaleMigration` refuses with `TSDB_MIGRATION_REFUSED`, not `TSDB_INVALID_ARGUMENT`**
  (#320), as the composed generator does since #312. Its refusals now throw `MIGRATION_REFUSED` with
  a stable `context.guard`: `time-dimension-changed` (an existing hypertable partitioned on another
  time column — the guard the composed generator uses for the same conflict),
  `time-dimension-unreadable` (its time dimension cannot be read), `cagg-source-changed` (a
  same-named continuous aggregate over another source, or one whose hierarchical-ness differs from
  the declaration). Where a migration needs the connection's search schema, both
  generators now refuse a NULL one as `no-usable-search-schema` — the underlying error keeps
  `INVALID_ARGUMENT` for `check`, `push` and the other callers and gains
  `context.liveConflict: 'no-usable-search-schema'` — and, where a hypertable has no schema of its own
  (and, for this generator, there is no DataSource `schema` option), one that is not a plain
  identifier (`"tenant.v2"`, which used to fail later as an argument or identifier error) as
  `unrepresentable-search-schema`. The CLI
  `generate` command reports all of them as before (exit 1, the message). `INVALID_ARGUMENT` stays
  for invalid arguments: an uninitialized DataSource, a bad `name`/`timestamp`, or an `existing` that
  is not a `SchemaStateIR`. None of these refusals is in a release yet (#298, #299), so no released
  behaviour changes.

- **`generate --output sql` and `pull --output sql` write one direction per file** (#298):
  `{timestamp}-{name}.sql` (up) and `{timestamp}-{name}.sql.down` (rollback), the convention
  `generate --with-typeorm` already used. `renderTimescaleMigrationSql(migration, { section })`
  renders one direction (default `up`).
- **`generateTimescaleMigration` takes `existing`** (the `introspect()` state), and `generate`
  passes it: objects already in the database are omitted from both `up` and `down`, and `up`
  creates each policy and continuous aggregate only after asserting it is absent
  (`if_not_exists => FALSE`, no `IF NOT EXISTS`) — it fails, rather than skips, one that appeared
  between generating and running, so `down` never removes what it did not create. Without
  `existing`, `up` stays idempotent and `down` no longer removes any policy or drops any continuous
  aggregate — it raises a `NOTICE` instead. `GeneratedMigration.ownership` (`'asserted'` /
  `'unproven'`) records which, and the rendered header states it. `planToMigration` takes the same
  `ownership` option; `generate --with-typeorm` asserts, while `pull` keeps its policy statements
  idempotent and so removes no policy on rollback (#298). A same-named existing continuous aggregate
  over a different source is refused instead of silently adopted.
- **`renderTimescaleMigrationSql` / `renderComposedMigrationSql` reject an unknown `section`**
  instead of treating anything but `'up'` as the rollback (#298).
- **`status` exits `2` when migrations are pending** (`0` when all are applied), so it can gate CI
  like `check` (#298).
- **`mix` refuses `-o`/`-n`/`--output` without `--apply`.** A preview writes no file, so the flags
  were accepted and silently did nothing (#298).
- **Node 20 support is now removed in 0.10.0, not 0.9.0.** 0.8.0 announced removal "in 0.9.0", but
  0.9.0 still declares `^20.19.0 || >=22.12.0` and installs and runs on Node 20 — the CLI notice and
  the docs would have told Node 20 users that the release they were running had dropped them. Node
  20 stays deprecated (EOL 2026-04-30) and the CLI still warns; the notice, the docs and the
  `NODE_SUPPORT_REMOVED_IN` constant now name 0.10.0, and a test fails if that constant ever names a
  release that is not newer than the package. (#301)

- **NestJS: `forRoot`/`forRootAsync` register the context globally by default** (`global: true`),
  the `@nestjs/typeorm` convention. `forFeature` is always a separate dynamic module and could never
  resolve a context registered with the old default `global: false` — not even when the two were
  imported side by side, as the docs showed. `global: false` still scopes the context to the
  importing module for apps that rely on it. (#299)
- **NestJS: a `forRootAsync` factory result may no longer carry a disagreeing `name` or
  `global`.** Both are read from the async options because the DI tokens exist before the factory
  runs; a factory-returned `name: 'timeseries'` used to be ignored silently, registering the
  context as `'default'`. It is now rejected at startup with the fix in the message. (#299)
- **A schema-less entity is targeted in the connection's search schema, not an assumed `public`**
  — in `check`, `push`, `mix`, `generate`, `assertSchema`, rename resolution and the
  `listChunks` filter. TypeORM creates such a table in the search schema, so with a non-`public`
  `search_path` these used to report drift that did not exist or target an unrelated `public`
  table. Output for a `public` search schema is byte-identical. `generate --with-typeorm` no longer
  needs to refuse this case: a composed migration generated under a non-`public` search schema
  starts `up` and `down` with a guard that refuses to run under any other `current_schema()`,
  because TypeORM's statements in it use unqualified names. A `defaultSchema` option that
  disagrees with the connection's search schema is refused rather than guarded, and a connection
  whose `search_path` names no existing schema (`current_schema()` is NULL) is refused instead of
  targeting a schema literally named `null`. (#289, #299)

### Fixed

- **`generate --with-typeorm` reads SQL through one grammar** (#310). The composer's guards and its
  filter now share one module for names, statement heads and index column lists. Before, each call
  site had its own pattern, and some disagreed. Fixed along the way:
  - **The filter kept `ALTER TABLE IF EXISTS` statements against TimescaleDB's internal tables.**
    It read the word `IF` as the table name, so a rename or `DROP COLUMN` on a chunk was not
    recognised as TimescaleDB's and was kept. `ALTER TABLE` now reads `IF EXISTS` and `ONLY` in any
    combination, in the filter and in the composer's guards.
  - **An index on the time column with a `NULLS FIRST|LAST` clause counts as the time index.**
    That matches TimescaleDB, measured on 2.18 and 2.29: `create_hypertable()` adds no index of its
    own. The composer's catalog checks already counted it; two of its SQL-text checks did not.
  - **A name that quotes some parts and not others (`"s".t`) reads as schema `s`, table `t`.** It
    used to read as a table named `s`.
  - **An index element that is not a plain column is never taken as one.** This covers an
    expression, an operator class or `COLLATE`.

  TypeORM writes every name quoted and no index ordering, so the ordinary CREATE/ALTER/DROP
  statements it generates read exactly as before. Statements whose text TypeORM passes through
  from your entities can now read differently, notably an `@Exclusion` expression. A statement
  containing a lone UTF-16 surrogate is refused, as core's SQL lexer already refuses it (#300). A
  `--` comment now ends at a carriage return as well as a line feed. `@blueprime/timescaledb-core`
  now exports `firstLoneSurrogate`, the check both use.

- **A `.sql` migration no longer rolls itself back.** `generate`/`pull --output sql` wrote `-- Up` and
  `-- Down` into one file, and psql or any plain SQL runner executed both: running the file applied
  the migration and then immediately reverted it. Shipped in 0.8.0 (#298).
- **Rolling back a generated migration no longer destroys objects it did not create.** `up` uses
  `CREATE MATERIALIZED VIEW IF NOT EXISTS` / `if_not_exists`, so it skips an aggregate or policy
  that already exists, but `down` dropped and removed unconditionally: reverting a migration that
  added a second continuous aggregate dropped the first, materialized data included. The same held
  for refresh, retention and columnstore policies. The generated header also wrongly said `down`
  "only removes policies" (#298).
- **`generate` and `pull` never overwrite an existing migration file.** They created files with a
  plain write; they now create exclusively, like `generate --with-typeorm`, and remove the first file
  of a `.sql` pair if the second cannot be written (#298).
- **`generate --with-typeorm` no longer silently discards a rollback index that is not the time
  index.** A `down` `CREATE INDEX` holding the name `create_hypertable()` gives its time index was
  always removed; that is only lossless for a plain b-tree on the time column alone. Another
  column, an expression, a partial, `INCLUDE` or non-b-tree index is now refused with guidance
  instead. The check reads the index from the catalog, since TypeORM's rebuilt statement omits
  expression columns (#298).
- **`generate` adds a declared space dimension to an existing hypertable** instead of skipping the
  table, and on a hypertable whose columnstore is already enabled adds only the missing policy,
  without re-asserting (and overwriting) its `segmentby`/`orderby` (#298).
- **`generate` refuses an existing hypertable partitioned on another time column** than the entity
  declares, instead of attaching retention or columnstore policies that would act on the wrong
  timestamp, or one whose time dimension cannot be read; and `existing: null` (or any
  non-`SchemaStateIR` value, down to a malformed entry) is rejected rather than read as an empty
  database that the migration then claims to own (#298).
- **`planToMigration(plan, { ownership: 'unproven' })` keeps every policy statement idempotent**,
  even when an input step sets `ifNotExists: false` (#298).
- **Generated headers state the rollback guarantee precisely**: `down` removes what `up` created by
  name (so revert against the schema the migration left), an alteration's inverse may decline with a
  `NOTICE`, and dropping an aggregate discards its materialized rows. The composed `.sql` header now
  also carries the `psql -v ON_ERROR_STOP=1` guidance (#298).
- **A composed migration name that ends in 13 digits keeps them.** Any 13-digit tail was stripped as
  if it were the timestamp; now only the migration's own timestamp is (#298).
- **CommonJS projects were invisible to the CLI.** The package ships ESM and CommonJS builds, and
  the decorators kept their metadata in a module-scoped map: a CommonJS project's entities
  (`require`d — the usual NestJS build) wrote into the CJS copy while the ESM CLI read the empty ESM
  copy, so `check`, `push` and `generate` silently saw no hypertables. Metadata now lives in one
  process-wide registry, and `instanceof TimescaleError` holds for an error thrown by either copy.
  (#299)
- **`getTimeBucket` used the default time column's PROPERTY name as SQL.** Under `@Column({ name })`
  or a naming strategy the query referenced a column that does not exist (or the wrong one). It now
  resolves the default exactly like an explicit `timeColumn`. Its refusal of `origin`/gap-fill on a
  `timestamp without time zone` column now also covers the default column and a `Date` property
  with no explicit type. (#299)
- **Repository helpers ran outside the transaction under `manager.withRepository(repo)`.** They
  captured the original repository, so `txRepo.getTimeBucket(...)` and every other hyperfunction
  helper queried through the non-transactional manager. They now run against their receiver. (#299)
- **Toolkit helpers no longer take a second pooled connection inside a transaction.** The
  toolkit-presence check ran through `dataSource.query()`, so the first toolkit helper called in a
  transaction waited for another connection and, on a small pool, timed out. It now runs on the
  calling repository's manager. A probe that succeeds inside a transaction is not cached for the
  DataSource, since that transaction may have created the extension and then roll back. (#299)
- **The primary-key check compares physical columns**, so an embedded primary column that shares a
  property name with the time column no longer satisfies it by name alone. (#299)
- **NestJS: `forFeature` crashed the boot over a no-op context** (`forRootAsync` factory returning
  `undefined`). Each repository now resolves `undefined`, as documented. The boot-time drift check
  can also cover continuous aggregates via a new `continuousAggregates` option. (#299)
- **`introspect()`'s continuous-aggregate fallback could never run.** The enriched catalog query and
  its public-view fallback shared one transaction, so a server-side failure aborted it and the
  fallback always died with `25P02`, while a bare `catch` discarded the real cause. The enriched
  read now runs under a savepoint; if both fail, the error names both causes. (#299)
- **An embedded column could hijack a hypertable column.** Property→column maps were keyed by the
  leaf property name, so an embedded `audit.time` overwrote the top-level `time` and the hypertable
  was partitioned on `auditTime`. Resolution is now by full property path; a leaf name shared by
  several embedded columns is refused as ambiguous, as is a name that is one column's property and
  another column's physical name. The error only suggests names that resolve back to themselves.
  (#299)
- `DesiredStateOptions` (the `compileDesiredState` options type) is exported. (#299)
- **`-n --config <file>` no longer silently ignores the config file.** The CLI's config pre-scan
  consumed an option-like token as the previous flag's value, so in `generate -n --config cfg.json`
  `-n` swallowed `--config` and the file was never loaded. It now follows the same arity rule as the
  argument parser, and a malformed `--config` is reported by the parser, naming the flag that is
  actually missing its value. (#266)
- **The version-claims release gate could pass vacuously.** It accepted any occurrence of the
  current `MAJOR.MINOR` in a page, so a page that still described 0.8.x passed a 0.9 release because
  it mentioned "removed in 0.9.0" (and `0.1` matches inside `20.19`). Each surface must now make a
  specific, word-bounded current-line claim — the `What's in X.Y.x` heading, the
  `current published release line (X.Y.x)` sentence. (#301)
- **Documentation drift**: the API reference now documents continuous-aggregate diffing,
  `DiffOptions.continuousAggregateRecreate`, `Plan.advisories` (and that `isEmptyPlan` ignores
  them), `compileDesiredState`'s options, the `push`/`pull`/`mix` verbs and exit codes, and the
  lint, push/pull and recompression exports; the README engine example imports from this package;
  guides no longer send already auto-diffed changes to hand-written SQL; the "never destructive"
  claims now name the opt-in continuous-aggregate recreate; and the 0.7.0 entry below no longer
  describes the recompression planner as "decompress → alter → recompress" (the `ALTER` is applied
  first and separately). (#301, #267)
- **A collision-suffixed auto index (`readings_time_idx1`) is protected, and the user's index that
  took the plain name is not.** When a user's index already held `<table>_<time>_idx` at conversion
  time, Postgres named TimescaleDB's index `..._idx1`; the composer protected the reconstructed name
  instead, so TypeORM's `DROP` of the real time index survived. For hypertables that already exist,
  the name is now read from the catalog. (#286)
- **Policy alter/remove keeps a tuned `schedule_interval`.** These ops remove and re-add the job,
  which reset a cadence set with `alter_job` to TimescaleDB's default; the diff now carries the
  current schedule through. When a declared schedule replaces it, `up` installs the new one and a
  reversible `down` restores the original (new `fromScheduleInterval` on the alter inputs); a
  retention lengthening keeps its non-destructive notice-only `down`. A schedule-only retention
  change — the threshold identical, not merely equal under PostgreSQL `=` (`1 month` ≠ `30 days`,
  whose current text is now kept) — is `online-safe` and rolled back exactly. It is applied in place
  with `alter_job`, so the job keeps its id and a paused job stays paused. Declared schedules are
  compared structurally too: `1 month` → `30 days` or `24:00:00` → `1 day` used to produce an empty
  plan. (#300)
- **A threshold alter refuses to replace a paused policy job.** Changing a retention or compression
  threshold removes and re-adds the job, and the new job is enabled — a retention job paused with
  `alter_job(…, scheduled => false)` came back and dropped the chunks the pause was holding. The
  generated SQL now raises an exception first when the job is paused. (#300)
- **One threshold rule per meaning.** `addRetentionPolicySQL` accepted a zero `dropAfter` (drop
  every chunk on each run) that `alterRetentionPolicySQL` refused, and the alter/remove builders
  refused a zero they had to read back — so such a policy could be installed but never changed or
  removed. Installed retention must now be positive (compression may be zero); a value read back
  from the database only has to be non-negative. **Breaking for a zero `dropAfter`.** (#300)
- **`typeorm-timescaledb` depends on core as `^<version>`, not an exact pin** (`workspace:^`), so a
  core patch release dedupes instead of installing a second copy. (#300)

### Security

- **The SQL lexer no longer assumes `standard_conforming_strings = on`.** With the setting `off`, a
  backslash escapes a quote in a plain literal, so `'a\'';DROP TABLE x;--'` is a literal followed by
  a real `;` — demonstrated on a live server — while the scan saw two harmless literals and passed
  it. `findUnquotedToken` (behind `assertSafeFragment` and the continuous-aggregate body check) now
  scans under both settings and refuses text that exposes a dangerous token, or ends unterminated,
  under either reading. The cost: some valid text with a backslash before a quote inside a plain
  literal is now refused — only where the two readings disagree about it, since its meaning depends
  on a setting the library cannot see. (#300)
- **The SQL lexer recognises non-ASCII dollar-quote tags.** PostgreSQL accepts `$é$…$é$` (its
  tag start is `[A-Za-z\200-\377_]`); the ASCII-only pattern missed the tag, opened a `'` literal
  inside it and hid a real separator. (#300)
- **The SQL lexer follows a string continued across a newline.** PostgreSQL joins `'a'<newline>'b'`
  and the continuation keeps the escape mode of the string it continues, so with
  `standard_conforming_strings = on`, `E'x'<newline>'a\'' || 'b\'; SELECT …` ran the second
  statement (verified on PG16) while both lexer passes scanned it clean. (#300)
- **The SQL lexer refuses text with a lone UTF-16 surrogate.** Encoding the SQL as UTF-8 replaces
  one with U+FFFD after the scan, so `$\uFFFD$ … $\uD800$` were two different dollar-quote tags to
  the scan and the same tag on the wire — `$\uFFFD$x$\uD800$::text); SELECT 42; --$\uFFFD$` scanned
  clean and ran a second statement. `findUnquotedToken` now returns `{ kind: 'malformed', index }`
  (a new `LexResult` member) and `assertSafeFragment` throws `UNSAFE_FRAGMENT`; well-formed
  supplementary-plane characters are unaffected. (#300)
- **Eleven toolkit helpers now validate the fragment they wrap.** `candlestickAccessorExpr`,
  `statsAccessor1DExpr`, `statsAccessor2DExpr`, `approxPercentileExpr`, `approxPercentileRankExpr`,
  `percentileSketchAccessorExpr`, `tdigestAccessorExpr`, `counterAccessorExpr`,
  `timeWeightAccessorExpr`, `timeWeightIntegralExpr` and `heartbeatAccessorExpr` interpolated
  `aggExpr` verbatim while their siblings ran `assertSafeFragment`. A source-level test now fails if
  any helper taking an `aggExpr` skips the check. (#300)
- **Release workflows split into an unprivileged build job and a publish-only job.**
  `id-token: write` was granted to the whole workflow, so install, build and test steps — which run
  third-party devDependency code — could mint the OIDC token npm accepts for publishing. Only the
  `publish` job holds it now, and it checks out and installs nothing. Before publishing anything it
  checks every downloaded tarball against the tag: it reads the raw tar headers and accepts only
  regular files and directories named `package/` plus single-`/`-separated segments (none empty,
  `.` or `..`), each unique, and reads the manifest with npm's own `pacote` (npm strips the top
  directory, so an `other/package.json` would otherwise replace the checked one). It publishes only
  the paths it verified, because the build job's tag check reads the repository before install and
  build run, and a compromised build dependency could otherwise rewrite the packed version. The
  build job also runs the CI gates (format, version claims, lint, typecheck, unit, package smoke)
  instead of assuming the tagged commit passed CI. (#300)
- **Supply-chain gates that could not fail now can.** Dependency review blocks a PR that adds a
  dependency with a high-severity advisory (it was `warn-only`); the malware guard runs before
  `pnpm install` and `eslint` in CI's `lint-unit` job and in the root `lint` script, as its header
  always claimed. (#300)

### Internal

- **Test files are typechecked** (#305). Each package's `typecheck` now also runs
  `tsc -p tsconfig.test.json` (no emit, `src` + `test`), so `pnpm typecheck` and the CI
  `lint-unit` job fail on a type error in a test, not only in `src`. Vitest strips types without
  checking them, and 45 errors had built up: fixtures missing a field the type now requires
  (`continuousAggregates`, a refresh policy's `scheduleInterval`, an `orderBy` direction), a
  field that no longer exists (`policies` on a hypertable), a status literal the engine never
  returns (`'found'` for `'resolved'`), a misplaced `@ts-expect-error`, and loggers without
  `error`. None of them hid a failing behaviour; the refresh-policy rejection tests were checked
  to still fail on the offset or view they name, not on the missing interval. The
  `exitCodeForMix` test now covers all four outcomes, enforced by the type, where it listed three.
  cross-store's typecheck lists the typeorm test helpers its integration tests import as a turbo
  input, and `tsconfig.base.json` is a turbo global dependency, so a change to either is not
  answered from cache. `scripts/test-typecheck.test.mjs` keeps the
  wiring, the file coverage and those inputs from regressing.
- **The composed migration's refusals are pure guards** (#312). The checks that were inline in the
  1,400-line `generate-composed.ts` are now pure functions in `compose-guards.ts`, over facts
  `generateComposedMigration` reads, run from one ordered `COMPOSE_GUARDS` array (plan, catalog and
  composed stages); the rollback-collision logic is pure in `down-collisions.ts`. Each is
  unit-tested without a database. Every catalog fact is read when the first guard that needs it
  runs, so the order of refusals and of reads is unchanged. The merged current/desired state is
  computed once per generation (it was computed three times), and the concurrent-change
  fingerprint is the JSON of a canonically ordered snapshot instead of ad-hoc string assembly.
  Generated migrations are byte-identical.
- **`ci:local` no longer reports a pass for work it did not do, and no longer edits your checkout**
  (#302). A job that cannot run (e.g. Docker is down), or with `--full-matrix` a matrix cell that
  cannot, now exits 3 instead of 0 (`--allow-skip` to accept partial coverage); Ctrl-C exits 130.
  The working tree is snapshotted into a separate temporary repository and every job and cell runs
  in its own fresh clone of it, so the integration job's `pnpm add -D typeorm@<matrix>` no longer
  rewrites both `package.json` files and `pnpm-lock.yaml`, and nothing in your repository — index,
  refs, stash, config, hooks, worktrees, object store — is written by a step (ci-local's own Node
  process still honours `NODE_V8_COVERAGE`, so keep that outside the checkout). Each clone is a genuine
  depth-1 shallow clone, as the default `actions/checkout` gives (`HEAD^` unreachable,
  `--is-shallow-repository` true), and any other `fetch-depth` is refused. A mid-job Node switch runs on a
  local Node of that major (nvm or `CI_LOCAL_NODE_<major>`); the container fallback, which could not
  reach Docker or carry the runner's tools, is gone, and a cell without its Node is reported with
  the command to fix it. Matrices follow GitHub's `exclude` / `include` semantics; workflow and job
  `env` and `defaults.run` apply. Anything it cannot reproduce faithfully is refused (exit 2) rather
  than half-run: reusable workflows, dynamic matrices, `if:`, non-bash shells, non-ubuntu runners,
  non-`matrix` expressions, Node pins finer than a major, `GITHUB_ENV`-style file commands, step
  `continue-on-error`, `timeout-minutes`, sparse checkouts. Steps no longer inherit the checkout's
  `node_modules/.bin` (also when reached through a symlinked path), npm lifecycle variables or
  `BASH_ENV`; Ctrl-C stops the whole process tree, and a background process a step leaves behind is
  stopped when its cell ends. `test:node-support` runs its installs asynchronously, so Ctrl-C /
  SIGTERM reach them and it exits 130 instead of carrying on. The logic is in `ci-local-lib.mjs`, covered by `ci-local.test.mjs`.
- **Release smoke checks cover what they claim** (#302). `test:package-smoke` imports and
  typechecks `@blueprime/cross-store/prisma` (previously only its files were listed) and checks the
  CLI's execute bit with `accessSync(X_OK)` — the old assertion could not fail. `test:node-support`
  now installs and exercises `@blueprime/cross-store` on Node 20 and 22, which declares the same
  `engines` range but was never run there, plus the `./nestjs` entrypoint and the CommonJS build.

## [0.8.0] - 2026-11-18

### Added

- **A changed continuous-aggregate definition can now be CONVERGED, behind an explicit opt-in**
  (`--cagg-recreate`, `DiffOptions.continuousAggregateRecreate`). Structural diffing (below, also
  new in 0.8.0 — 0.7.x did not structurally compare an aggregate's `SELECT`) on its own only
  _reports_ the drift; TimescaleDB cannot `ALTER` a continuous aggregate's `SELECT`, so
  converging means DROP + CREATE and discards the materialized rows — which may be the only
  surviving copy of data whose source chunks retention has already dropped.

  Three modes, defaulting to today's behaviour: `advise` (report only — **unchanged**), `plan` (also
  SHOW the recreate step in `check` and `mix`, but never run it), `apply` (run it, and only with
  `--allow-refused` as well). Two independent gates, so the flag you may already pass to shorten a
  retention window cannot by itself discard an aggregate's history.

  `plan` mode does not block anything else: `push --apply` applies the rest of the plan and reports
  the step it held back. And `apply` is not settable from `timescaledb.config.json` — a committed
  file must never pre-authorise a destructive run for whoever types the command next. (#216)

  The recreate re-attaches the declared refresh policy (dropping an aggregate drops its refresh job
  with it, so otherwise it returns empty AND unmaintained), refuses outright for a parent of a
  hierarchical aggregate (a non-`CASCADE` drop cannot succeed and `CASCADE` would destroy the
  children), and does NOT preserve the view's owner or GRANTs — re-grant afterwards. A `plan`-mode
  plan throws if compiled, so a generated migration cannot run the `DROP` having passed neither
  gate. Generated `.sql` sections are now wrapped in a transaction, so a `CREATE` that fails after
  its `DROP` rolls back instead of leaving the aggregate permanently gone. (#216)

- **The rest of the plan/lint surface is exported from `typeorm-timescaledb`** — `ANALYZERS`,
  `isEmptyPlan`, and the `Analyzer` / `PlanStep` / `PlanAdvisory` types. The previous release moved
  `lintPlan`, `formatLintFindings` and `assertSafeFragment`, which split the documented linter
  example across two packages: `ANALYZERS` sat in the _same import statement_ and still resolved
  only from `@blueprime/timescaledb-core`, a transitive dependency consumers never declare.
  `PlanAdvisory` matters most — `Plan` was already re-exported, but `Plan.advisories` is what makes
  `check` exit **2**, so a deploy gate inspecting it could not name the type. Low-level SQL builders
  (`statsAgg1DExpr` and friends) stay in core by design — see the next entry, which deliberately
  reverses the original scope for the engine functions. (#228)

- **The whole migration-engine workflow now resolves from `typeorm-timescaledb` alone.** This
  DELIBERATELY REVERSES #228's original "engine internals stay in core" scope, on the package's
  stated premise that a user should import few things and be able to do a great deal. The exports are
  `diffSchemaState`, `compilePlan`, `classifyOperation`, plus the `DiffOptions`, `CompiledPlan`,
  `OperationSafety` and `SafetyClass` types. `diffSchemaState` — the entry point the engine is named
  after, and one both `docs/api-reference.md` and `docs/migration-guide.md` document calling — had
  never been re-exported at all; the only mention of it in the facade was a comment. A user could
  therefore not run introspect → diff → classify → compile → lint without adding a second, undeclared
  dependency to their `package.json`. (#228)

- **Continuous-aggregate definitions are now compared structurally.** `check` previously answered
  "I did not look" for every existing aggregate, raising a blanket `not-compared` advisory. Both
  sides are now parsed into the facets that define the aggregate — bucket width and time column,
  the group-key set, the aggregate list, the output-column names, and the source relation — and
  those are compared. Text comparison was not a cheaper option but a broken one: the catalog
  deparses the definition (`INTERVAL '1 hour'` reads back as `'01:00:00'::interval`, quoting is
  stripped, `GROUP BY 1, 2` is expanded into full expressions), so it would report drift on an
  aggregate nobody touched.
- **`lintPlan`, `formatLintFindings` and `assertSafeFragment` are now exported from
  `typeorm-timescaledb`.** The 0.7.0 changelog listed all three under **Added** without naming a
  package, but they were only ever reachable from `@blueprime/timescaledb-core` — a transitive
  dependency consumers do not declare. A consumer following the changelog with
  `import { lintPlan } from 'typeorm-timescaledb'` got `undefined`, and the obvious workaround
  (importing from `@blueprime/timescaledb-core` directly) depends on a package not in their
  `package.json`. All three — plus the `LintFinding` / `LintSeverity` / `Plan` types the linter
  surface uses — are now re-exported from the package you install. `assertSafeFragment` guards a
  hand-built expression fragment against statement/comment breakout — it rejects a top-level `;`,
  `--` or `/*` — and is **not** a general injection sanitiser, so it is not a licence to pass
  untrusted input. (#222)

- **`node-support` CI job — the deprecated Node leg is tested, not merely advertised.** It builds
  on Node 22, then installs the real packed tarballs under both Node 20 and Node 22, exercises the
  published API, and asserts the deprecation notice fires on the former and stays **silent** on the
  latter. A one-sided check would pass with the notice hard-coded either on or off. Runnable
  locally as `pnpm test:node-support`.

- **`@blueprime/cross-store` is covered by the package smoke test.** It is the third published
  package and was never packed, installed or imported by `test:package-smoke`, while `RELEASING.md`
  claimed that script validated every built entrypoint. A tarball-shape or exports-map regression
  there could have reached npm with every gate green. The check also asserts the package stays
  **ESM-only** — a negative an import test cannot catch, since a package that gained a `require`
  condition by accident would still import fine.

### Changed

- **BREAKING for CI: `check` can now exit non-zero on a continuous aggregate it previously ignored.**
  A detected definition difference is reported as a blocking `not-expressible` advisory. It is
  deliberately NOT auto-converged — TimescaleDB cannot `ALTER` a continuous aggregate's SELECT, so
  converging means DROP + CREATE, discarding materialized rows that may be the only surviving copy
  of data whose source chunks retention has already dropped. No plan step is emitted; only the exit
  code changes.

  If you have an aggregate whose live definition has drifted from your declaration, `check` will
  now tell you instead of staying silent. A definition the parser cannot read — a `WHERE` clause, a
  join, a nested expression, a table alias in `FROM` — still falls back to `Not compared:`.

- Docs corrected accordingly: `docs/feature-status.md`, `docs/limitations.md` and
  `docs/migration-guide.md` each stated that an existing aggregate's definition "is not compared",
  which this release falsifies.

### Deprecated

- **Node 20 is deprecated; support is removed in 0.9.0.** Node 20 reached end of life on
  **2026-04-30** and receives no security patches. The supported range stays
  `^20.19.0 || >=22.12.0` for this release and the CLI now prints a notice on **stderr** when it
  runs on Node 20.

  This reverses an unreleased change. The floor had been narrowed to `>=22.12.0` to unblock
  vitest 5, which declares `engines: ^22.12.0 || ^24.0.0 || >=26.0.0` — but vitest is a
  **devDependency**, and nothing in the shipped runtime needs Node 22: the build targets ES2022 and
  uses no 22-only API. Publishing a build-tooling constraint as a consumer-facing requirement would
  have broken every Node 20 consumer for a reason unrelated to anything they use. Verified rather
  than assumed: the packed tarballs install and run on Node 20.20.2, including the continuous
  aggregate facet parser and drift detection.

  Because the unit suite cannot run on Node 20 (vitest 5 again), the deprecated leg is certified by
  a dedicated `node-support` CI job rather than left as an untested claim — see **Added** below.

### Fixed

- **A value-taking CLI flag no longer swallows the following option.**
  `push --cagg-recreate --allow-refused -d ds.ts` read `--allow-refused` as the _mode_. It failed
  closed on validation, so nothing destructive could occur — but it blamed the wrong token and
  silently dropped the second safety gate from the command line, which is precisely the hazard the
  existing `BOOLEAN_FLAGS` list was introduced to prevent in the other direction. A value that
  genuinely begins with `-` is still expressible as `--flag=-value`.

### Internal

- **M4.5 (#235) is 3 of 5 slices and is NOT reachable by consumers.** The TypeORM diff reader, the
  protective filter and the composer are merged and tested, but nothing exports them: no module in
  `src/` imports them, no CLI command references them, and `compose` does not appear in the public
  type surface. The "one command, one migration" workflow is **not** available in 0.8.0 — slice 4
  adds the CLI flag and the public function, slice 5 the integration proof that a composed
  migration leaves the hypertable's time index intact. Stated here because "the composer landed"
  reads as "the feature works".

## [0.7.1] - 2026-08-13

Documentation-only patch. **No source changes** — published so the npm package pages describe what
0.7.0 actually ships. npm renders a README only at publish time, so a corrected README cannot reach
the package page without a release.

### Changed

- README: `What's in 0.6.x` → `0.7.x`, plus a real **0.7.0 release scope** section. The published
  page advertised 0.6.x, and still listed the `push`/`pull`/`mix` verbs under "not in this release"
  — they shipped in 0.7.0.
- CHANGELOG: corrected the 0.7.0 entry below on two counts, both from writing it against the audit
  reports instead of `git log v0.6.1..v0.7.0`. It claimed "no new feature surface" when the range
  holds ten feature commits — the **Added** section is that correction. Its **Fixed** list also
  stopped at the audit's own findings, omitting the six defects the entry's own opening promises
  ("plus 6 more found by adversarially reviewing the fixes"), including three SQL-lexer bypasses
  that could hide a statement separator.

## [0.7.0] - 2026-08-12

Minor release: **one-command migration verbs, continuous aggregates in the diff, and a full
correctness and safety audit of everything 0.6.0 shipped.**

The engine that landed in 0.6.0 could read, diff and converge a database, but only via `check` +
`generate` or the programmatic API. This release puts one command in front of it, adds continuous
aggregates to the comparison, and audits the whole surface — 41 numbered findings across seven
review reports, plus 6 more found by adversarially reviewing the fixes. Several of those made the
engine report success while doing the wrong thing, which is the failure mode this release exists to
remove.

One behaviour change is **breaking for CI scripts**; see below.

### Added

- **`push`** — converge the live database to your entities behind one command. Previews by default;
  mutates only with `--apply`, and refuses `refuse-by-default` operations unless you opt in.
- **`pull`** — adopt an existing database into a migration, reproducing its TimescaleDB layer as
  operations and reporting per object whatever it could not reproduce.
- **`mix`** — pull then push, for adopting a database you did not create.
- **`timescaledb.config.json`** — keep `dataSource` / `outDir` / `output` in a file so the common
  path is one command. The safety flags (`--apply`, `--allow-drops`, `--allow-refused`) are
  deliberately **not** configurable: a file committed to the repository must never pre-authorise a
  destructive run for everyone who later types the command.
- **Continuous aggregates in the diff** — CAGGs are compiled into the desired state and diffed
  additively, wired into `check` and `push`, with an explicit advisory for what was _not_ compared.
- **Recompression planner** — after a columnstore change (which applies to future chunks only),
  `planRecompression` lists the chunks still compressed under the old layout and
  `applyRecompression` rewrites them (decompress, then compress under the current settings) as an
  explicit, confirmed operation.
- **Static plan linter** — `lintPlan(plan)` flags destructive and lock-taking steps (`TSDB001`…)
  before anything runs, with `formatLintFindings` for CLI output.
- **`assertSafeFragment`** — validates the ~25 pass-through expression builders that previously
  documented "must already be safe" in prose only.

### Breaking

- **`check` now exits `2` on drift, not `1`.** Exit `1` collided with "the command failed",
  so a connection error and a schema difference were indistinguishable to a CI gate — a
  broken pipeline read as drift, and a script that treated `1` as drift would "detect" drift
  when the database was simply unreachable. Drift is now `2`, failure stays `1`, clean stays
  `0`. Update any pipeline that tests for `1`.

### Fixed

Safety and correctness of the diff engine:

- `diffSchemaState` was **silently blind to a changed time-dimension column** and returned an
  empty plan — a clean bill of health for a database whose partitioning key had moved. It now
  throws, because there is no safe automatic conversion.
- An **undeclared `chunkInterval` reset a tuned interval to the 7-day default.** Absent now
  means "leave it alone", which is what every other undeclared field already meant.
- **`down()` of a lengthening retention alter destroyed data**, and the operation was
  classified `online-safe`. Re-shortening a retention window drops chunks; reverting it
  cannot be lossless. Lengthening is now `one-way`, an unprovable comparison is `one-way`,
  and the `down()` emits a notice instead of a destructive statement. Interval comparison
  moved to BigInt, which also fixes a precision loss on large intervals.
- `removeRetentionPolicySQL.down()` **re-installed a data-dropping policy** on rollback.
- A partially-declared `continuousAggregates` list **silenced every aggregate you forgot to
  list**, reporting a clean diff for objects it had never looked at.
- `push --apply` **claimed convergence for a change that only applies to future chunks**, and
  an unknown-precision recompression plan with no chunks printed "already match".

Reads that were wrong rather than absent:

- `listJobs({ hypertable })` **returned `[]` for continuous-aggregate policies** on
  TimescaleDB 2.18, where `jobs.hypertable_*` names the internal materialization hypertable
  rather than the user-facing view.
- `introspect()`'s continuous-aggregate query had **no fallback**, so one unavailable catalog
  column failed the entire read; it now degrades to public views and flags the result.
- `listChunks` **reported null ranges for every chunk of an integer-time hypertable**,
  because it selected only the timestamp pair.
- `recompress` **checked precision after an empty-chunk shortcut** and a bare `catch {}` hid
  real failures; it now absorbs only "column/table does not exist".

Injection and path handling:

- Config discovery **walked to the filesystem root**, so a `timescaledb.config.json` in any
  ancestor directory — a shared parent, `$HOME`, `/tmp`, `/` — chose which module the CLI
  imported, and importing executes. The walk now stops at the project root.
- A discovered config's **`outDir` was an unconstrained write path**; relative path values
  now resolve against the config file and must stay inside its directory.
- The single-statement guard on raw continuous-aggregate definitions was **bypassable**, and
  a digit-leading dollar-quote tag was accepted where PostgreSQL would not read one.
- The ~25 pass-through expression builders now validate their fragment (`assertSafeFragment`,
  exported) instead of documenting "must already be safe" in prose only.

Found by reviewing the fixes, not by the audit — three of these **hid a statement separator**:

- The quote/comment walk was **duplicated**: `assertSafeFragment` shipped a naive regex over `;`,
  `--` and `/*` while `classifyDefinitionBody` already carried a proper scanner. The naive form
  **rejected legal SQL** — `string_agg(message, '--')`, `count(*) FILTER (WHERE tag <> 'a;b')` — a
  regression for callers, since those builders previously accepted anything. Both now share one
  lexer, so they cannot drift.
- **Block comments nest in PostgreSQL**, and the scan stopped at the first `*/`; an `E'…'` string
  escapes a quote with a backslash as well as by doubling. Both left the scan at top level while
  the server was still inside a comment or literal. (Conservative direction: they refused valid
  input.)
- **A `$` that follows an identifier character does not open a dollar quote.** `$` is legal inside
  an identifier, so PostgreSQL reads `x$t$ ; $t$` as the identifier `x$t$` followed by a **real**
  separator — while the scan treated it as a quoted block and called the input clean.
- **Non-ASCII letters are identifier characters**, so the same hole reopened via `α$t$ ; $t$`; and
  **a line comment ends at a bare CR**, not only LF, so `-- x\r; DROP` hid a real separator.
- `runtime/introspect.ts` contained three raw NUL bytes (a `\0` Map-key separator written as
  literal bytes), which made **git classify the file as binary** — so changes to the core
  introspection path produced _no reviewable diff at all_. Written as escapes; guarded by a test.
- `introspect()` now **fails fast** with `TSDB_TIMESCALEDB_MISSING` when the `timescaledb`
  extension is absent, instead of surfacing a raw `relation "timescaledb_information.hypertables"
does not exist` from the first catalog query.
- `listChunks`/`introspect` stopped reading a **catalog column TimescaleDB 2.29 removed**.

Version compatibility, which was untested where it mattered most:

- The CI matrix **floated on `latest`** and skipped the entire 2.19–2.28 band, where both
  catalog boundaries this library depends on actually moved. Pinned to 2.18.0, 2.19.0,
  2.26.0, 2.29.1 across PostgreSQL 16/17/18, with a separate scheduled job on `latest` as an
  early warning. PostgreSQL support is now declared in `docs/compatibility.md`, with a
  statement of what "tested" means.
- New integration suite asserts that **every catalog column this library reads exists on the
  running server**, per matrix leg, and fails the build if a `SELECT *` against a catalog
  relation is reintroduced.

CLI contract:

- `pushCommand`'s error path **replaced the real failure with a second, unrelated error**.
- `mix` reported a mutating run identically to a preview, and **wrote a migration file on a
  preview run**.
- A recompression rollback failure aborted the whole run and discarded its result.
- `formatPlanPreview` rendered the caller-supplied safety class rather than
  `classifyOperation`'s, so a preview could disagree with the engine.
- Misplaced non-safety flags (`-o`, `-n`, `--output`) were silently ignored.
- `loadDataSourceModule` awaited every export while hunting for a DataSource.

### Changed

- Source maps and declaration maps are no longer published. They referenced sources the
  tarball deliberately does not ship, so every map pointed at nothing; the package is 153
  files / 0.83 MB, down from 264 / 1.19 MB.
- All GitHub Actions are pinned to commit SHAs, with a Dependabot config to advance them.

### Known limitations

Unchanged from 0.6.x and stated so they are not mistaken for fixed: continuous aggregates are
not structurally diffed; space dimensions are not reconciled in place; a policy's
`schedule_interval` is not reproduced by `pull` and is deliberately not reported per object,
because introspection cannot distinguish a tuned cadence from the engine default it always
fills in (see `PULL_BASE_DDL_CAVEAT`).

## [0.6.1] - 2026-07-27

Documentation-only patch. **No source changes** — published solely so the npm package pages
reflect what 0.6.0 actually ships (npm renders a README only at publish time).

### Changed

- README: documented the migration engine — `introspect` → `diffSchemaState` → `applyDirect`,
  the `check` CI drift gate, `generate --output <ts|sql>`, `@Hypertable({ renamedFrom })`,
  opt-in guarded drops, and `TimescaleSchemaBuilder` — with runnable examples.
- README: corrected claims that were false as of 0.6.0, notably that a full diff engine was
  "planned but not shipped" and that altering existing TimescaleDB configuration "still requires a
  hand-written migration". Replaced with a precise statement of what the engine does and does not
  reconcile, plus the real remaining limitations (continuous aggregates are not structurally
  diffed; space dimensions are not reconciled in place; no `push`/`pull`/`sync` verbs yet).
- README: added `@blueprime/cross-store` to the packages table — it was published but unlisted.
- `@blueprime/timescaledb-core` README: expanded from a stub to describe the operation IR, the
  single compile choke point, the diff/plan engine, and the normalization layer.

## [0.6.0] - 2026-07-27

Minor release: **the unified migration engine**. The package can now read a live
TimescaleDB, diff it against your entity declarations, and converge it — where
previously it could only emit desired-state DDL in one direction. Also lands a
full-library correctness audit (see **Fixed**). No breaking API changes to the
existing query/decorator surface.

### Added

- **Live-database introspection** — `introspect(dataSource)` reduces a running
  TimescaleDB to a canonical `SchemaStateIR` (dimensions, columnstore config,
  compression/retention/refresh policies, continuous aggregates), normalized so
  Postgres's interval reformatting and engine-filled defaults never read as drift.
- **A typed diff engine** — `diffSchemaState(current, desired, options?)` returns an
  ordered `Plan` whose every step carries a **safety class** (`online-safe`,
  `needs-recompress`, `refuse-by-default`, `one-way`) and a human-readable reason.
  It detects a missing hypertable/columnstore/policy, a changed compression or
  retention threshold, a changed chunk interval, and a changed columnstore
  segment-by/order-by configuration.
- **`check` CLI verb** — diff the live database against your entities, print a
  readable drift preview, and exit non-zero on drift (a CI schema gate).
- **Rename support** — `@Hypertable({ renamedFrom })` resolves a renamed hypertable
  to a single `ALTER TABLE ... RENAME` instead of a drop-then-create.
- **Guarded drops** (opt-in, `allowDrops`) — removes a retention or compression
  policy that is present in the database but absent from your entities. Reversible;
  destructive drops (dropping a hypertable, disabling a columnstore) are never emitted.
- **Emitters** — `generate --output <ts|sql>` writes either a TypeORM migration class
  or a reviewable raw `.sql` artifact; `planToMigration(plan)` turns a diff `Plan`
  into a committable migration; `compilePlan(plan)` exposes its `up`/`down` SQL.
- **`TimescaleSchemaBuilder`** — a fluent, hand-authoring surface for Timescale DDL
  that runs inside an ordinary TypeORM migration via `queryRunner`, producing SQL
  byte-identical to the generated path.
- **`applyDirect(dataSource, plan, options?)`** — apply a plan straight to a live
  database, in one transaction, refusing `refuse-by-default` operations unless
  explicitly opted in. Classification is derived from the operation itself, so a
  hand-built plan cannot mislabel a dangerous change past the gate.

### Known limitations

- Continuous aggregates are **not** structurally diffed (the diff is
  hypertable-scoped), so `check` does not cover CAGG drift.
- Space (hash) dimensions cannot be reconciled in place; a divergence is reported as
  an error naming the required manual migration rather than silently ignored.
- The one-command `push`/`pull`/`sync` verbs are not in this release — use `check`
  plus `generate`, or the programmatic API.

### Fixed

Pre-release audit of the whole library. The entries below are defects in
**previously released** code (0.5.0 and earlier); each ships with a regression test and
was reproduced and verified against live TimescaleDB 2.18-pg16 and latest-pg17.

- **SQL injection via output aliases (query layer)** — `getTimeBucket`'s `bucketAlias` /
  `metrics[].alias` and every `TimescaleQueryBuilder` alias (`timeBucket`, `timeBucketGapfill`,
  `first`, `last`, `histogram`, `locf`, `interpolate`) were passed to TypeORM unvalidated. TypeORM
  0.3.x — inside this package's supported peer range — quotes an alias without escaping embedded
  double quotes, so an alias derived from user input (a chart label, a saved-dashboard field) could
  inject arbitrary select-list SQL. Aliases are now allow-listed like every other identifier in the
  layer. **Applications that pass caller-controlled aliases should treat this as a security fix.**
- **Cross-schema data leak in `listChunks` / `listJobs`** — an unqualified `hypertable` filter
  applied only `hypertable_name = $1`, with no schema predicate, so in a schema-per-tenant database
  a tenant-scoped call returned other tenants' chunks and jobs. An unqualified name now resolves
  against the DataSource's configured schema (falling back to `public`), matching how the migration
  generator already pins unqualified entities. **Behaviour change:** callers who relied on a bare
  name matching every schema must now pass `schema.name` explicitly.
- **Duplicate output aliases silently dropped a column** — `getTimeBucket` never checked that the
  bucket alias and metric aliases were distinct. PostgreSQL permits duplicate output names but a row
  object keeps only the last, so a metric aliased `bucket` erased the time axis from every row, and
  two metrics sharing an alias silently plotted one series under the other's label — with no error.
  Colliding aliases are now rejected.
- **Hierarchical continuous aggregates generated invalid SQL** — a parent CAGG resolved the child
  view's columns by identity, emitting the `@GroupColumn` **property** name. When the child's source
  hypertable remapped that column with `@Column({ name })` (`sensorId` → `sensor_id`), the generated
  `CREATE MATERIALIZED VIEW` failed with `column "sensorId" does not exist`, rolling back the whole
  migration. The parent now resolves group columns through the child's own output naming.
- **`time_bucket` with a `timezone` failed on `timestamp` columns** — the timezone argument was emitted
  as an untyped literal, so PostgreSQL could not choose between the origin overload
  `time_bucket(interval, timestamp, timestamp)` and the timezone overload
  `time_bucket(interval, timestamptz, text)`, and every such query failed with
  `function time_bucket(...) is not unique`. It is now cast to `text`.
- **A generated `down()` was unparseable for identifiers containing `$$`** — `$` is a legal
  PostgreSQL identifier character, so a table named e.g. `a$$b` closed the `DO $$ … $$` block early
  and made the rollback a syntax error. The blocks now use a named dollar-quote tag.
- **`origin` / gapfill bounds silently shifted buckets on a `timestamp` time column** — the bounds are
  emitted as `TIMESTAMPTZ`, which made PostgreSQL coerce the column and reinterpret every naive value
  in the session time zone. `getTimeBucket` now refuses that combination instead of returning
  quietly-wrong buckets.
- **`assertToolkit` cached a missing toolkit forever** — installing `timescaledb_toolkit` after the
  first failed check could not be picked up without restarting the process. Only positive results are
  cached now; every failure is evicted and re-checked.
- **`-h`/`--help` was matched anywhere in argv** — `check -d ds.ts --help` printed usage and exited 0,
  turning a CI drift gate into a silent pass. Help is now only recognised as the first argument.
- **"DataSource file not found" was unreachable for `.js`/`.mjs`/`.cjs` paths** — a typo'd compiled
  path surfaced Node's raw `ERR_MODULE_NOT_FOUND` instead of the actionable message. (A genuinely
  missing npm dependency is still reported as itself.)
- **The docs claimed the `generate` CLI emits continuous-aggregate DDL.** It does not — a CAGG is not
  a TypeORM entity, so the classes must be passed to `generateTimescaleMigration` programmatically.
  Corrected in `docs/query-layer.md`.
- **Writes were refused for an unassigned optional cross-store reference** (`@blueprime/cross-store`)
  — an optional `@Resolve` field declared as `parentId?: string` and never assigned has no own
  property, which the save-time TOCTOU guard treated as unlockable: it threw `INVALID_ARGUMENT` and
  the entity was never written, with an error that misreported the cause as an inherited accessor.
  An absent property is now locked (and restored) correctly; genuinely unlockable shapes — inherited
  accessors and non-configurable fields — still fail closed.

## [0.5.0] - 2026-07-20

Minor release: adds async/deferred NestJS configuration and a fail-fast
TimescaleDB-presence check, and lands a correctness/hardening pass across the
core SQL builders and the TypeORM result/CLI layers. No breaking API changes.

### Added

- **`TimescaleModule.forRootAsync(...)`** — deferred/async DataSource configuration
  for NestJS (`useFactory` + `inject` + `imports`), including an optional no-op mode
  when the factory resolves no configuration (register an `@Optional()` context for
  environments where TimescaleDB isn't wired).
- **Fail-fast TimescaleDB presence check** — `assertSchema()` now raises the stable
  `TSDB_TIMESCALEDB_MISSING` error when the `timescaledb` extension is not installed,
  instead of surfacing a confusing downstream failure. The underlying
  `TIMESCALEDB_PRESENCE_SQL` catalog check is exported from `@blueprime/timescaledb-core`.

### Fixed

- **CLI DataSource loading** — `generate` / `run` / `revert` / `status` now discriminate a
  missing `-d` file/path and a missing npm dependency from Node's native TypeScript
  type-stripping `ERR_MODULE_NOT_FOUND`, so the reported error points at the real cause
  instead of misclassifying it as a type-stripping problem.
- **Numeric result coercion (typeorm)** — the result mapper now throws on a value that would
  silently lose precision (a `bigint` outside JavaScript's safe-integer range, or a
  non-safe-integer number where a bigint string is expected) instead of returning a wrong
  number.
- **Hardening (core SQL builders)** — interval strings accept only a single ASCII space
  between the count and unit (a tab, non-breaking space, or Unicode line separator no longer
  slips through); positive-integer inputs such as histogram `nbuckets` are validated with
  `Number.isSafeInteger` (values like `1e21` are rejected); `orderBy` direction is restricted
  to `ASC` / `DESC`; qualified identifiers reject three-or-more parts; and numeric-literal
  emission is shared and injection-safe across the hyperfunction and toolkit builders.
- **Hardening (typeorm)** — `getTopN(n)` validates that `n` is a positive integer before use,
  and `@Hypertable` migration generation / `assertSchema()` cross-check that the entity's
  primary key includes the time (and space) partitioning column.

### Notes

- The validation tightenings above can surface as errors on inputs that were previously
  accepted but were already incorrect (e.g. an interval separated by a tab, or an
  out-of-safe-range numeric result). This is intentional pre-1.0 correctness hardening, not
  a behavioral regression.
- `@blueprime/cross-store` (validated cross-database `@Resolve` references) is developed in
  this repository but remains **unpublished / private** and is not part of this release.

## [0.4.0] - 2026-07-09

Minor release: completes the continuous-aggregate story and adds downsampling,
operational introspection (informational views + jobs), and T-Digest percentiles.
No breaking changes.

### Added

- **Continuous aggregates (typed)** — `@ContinuousAggregate` / `@BucketColumn` /
  `@GroupColumn` / `@AggregateColumn` decorators with migration codegen, the core
  `createContinuousAggregateSQL` builder, and `createTimescale(ds).refreshContinuousAggregate(...)`.
- **Automatic refresh policies** — `@ContinuousAggregate({ refresh })` and
  `addContinuousAggregatePolicySQL` (`add_continuous_aggregate_policy`).
- **Hierarchical continuous aggregates** — a `@ContinuousAggregate` whose `source` is
  another CAGG, with topological create/drop ordering.
- **CAGG drift detection** — `assertSchema()` now covers continuous aggregates and their
  refresh policies.
- **Downsampling** — `repo.downsampleLTTB(...)` and `repo.downsampleASAP(...)` via toolkit
  `lttb` / `asap_smooth`, returning typed `{ time, value }[]`.
- **Informational views** — `createTimescale(ds).listHypertables(...)`, `listChunks(...)`,
  `listContinuousAggregates(...)`, `listJobs(...)`, and `getJobStats(...)` over
  `timescaledb_information.*`.
- **Jobs API** — `runJob(...)`, plus the user-defined action jobs API `addJob(...)` /
  `alterJob(...)` / `deleteJob(...)`.
- **T-Digest percentiles** — `repo.getTDigestPercentiles(...)` / `getTDigestPercentileRanks(...)`
  via toolkit `tdigest`, with mean/min/max/count.
- Corresponding core SQL builders are exported for the raw escape-hatch tier.

### Fixed

- **`approxCountDistinct` over an empty set** now returns `"0"` (the distinct count of
  no rows) instead of throwing on the `NULL` the toolkit accessor returns — matching the
  empty-set handling of every other typed aggregate helper. Present since `0.2.0` (when
  `approxCountDistinct` was introduced).

### Notes

- Downsampling and T-Digest require `timescaledb_toolkit` (fail fast with
  `TSDB_TOOLKIT_MISSING`); continuous aggregates, informational views, and the jobs API are
  base TimescaleDB. Verified against TimescaleDB 2.18 and latest on the CI matrix (Node
  20/22/24, TypeORM 0.3.20 / 1.0.0).
- `alterJob` sends only the fields you set (omitted fields are unchanged); `config`, when
  set, replaces the whole config (not merged).
- Not yet covered: `@RollupColumn` sugar for hierarchical rollups (expressible today via
  `@AggregateColumn`), the still-`toolkit_experimental` aggregates (`gauge_agg`, `freq_agg`,
  `compact_state_agg`), and a full safe entity-to-database diff engine.

## [0.3.0] - 2026-06-28

Minor release: expanded typed `timescaledb_toolkit` aggregate coverage for the
stable aggregate families implemented in this package, on top of the 0.2.x query
layer. No breaking changes.

### Added

- **Statistics** — `repo.getStats(...)` (1D: average/sum/stddev/variance/skewness/kurtosis,
  `sample` or `population`) and `repo.getRegression(...)` (2D: slope/intercept/x-intercept/
  correlation/covariance/R² plus per-axis means/sums) via `stats_agg`.
- **Percentiles** — `repo.getPercentiles(...)` and `repo.getPercentileRanks(...)`
  via `percentile_agg` / uddsketch, including mean/error/count metadata.
- **Counters** — `repo.getCounterAgg(...)` via `counter_agg` for monotonic counters
  that may reset.
- **Time-weighted average** — `repo.getTimeWeight(...)` via `time_weight`
  (`Linear`/`LOCF` average plus integral). `average` is `null` for a single-sample
  zero-duration window.
- **State tracking** — `repo.getStateDurations(...)`, `repo.getStateTimeline(...)`,
  `repo.getStateAt(...)`, and `repo.getStatePeriods(...)` via `state_agg`.
- **Most-common values** — `repo.getMostCommonValues(...)` and `repo.getTopN(...)`
  via `mcv_agg`.
- **Liveness / uptime** — `repo.getHeartbeatHealth(...)`, `repo.getLiveRanges(...)`,
  `repo.getDeadRanges(...)`, and `repo.isLiveAt(...)` via `heartbeat_agg`; input is
  auto-windowed to `[start, start + duration)`.
- Corresponding core SQL builders are exported for the raw escape-hatch tier.

### Fixed

- **Default time-column resolution** — toolkit helpers now resolve the default time
  column (`@TimeColumn` property name) to its database column name in every helper,
  so entities that map time through `@Column({ name })` no longer emit SQL for a
  nonexistent property-name column when `timeColumn` is omitted.

### Notes

- All toolkit aggregates require `timescaledb_toolkit`; absence fails fast with
  `TSDB_TOOLKIT_MISSING`. Signatures and behavior were verified against
  `timescaledb_toolkit 1.23.0`.
- Not yet covered: continuous aggregates, the still-`toolkit_experimental`
  aggregates (`gauge_agg`, `freq_agg`, `compact_state_agg`), stable Toolkit
  aggregates not listed above (including T-Digest), and a full safe
  entity-to-database diff engine.

## [0.2.0] - 2026-06-12

Minor release: a backward-compatible **typed query layer (hyperfunctions)** on top of
the 0.1.x schema foundation. No breaking changes.

### Added

- **Typed time-bucket queries** — `repo.getTimeBucket(...)` and a fluent
  `repo.timescaleQueryBuilder(...)` wrapper (per-instance; no prototype mutation).
- **Core hyperfunctions** — `time_bucket` (including timezone / origin / offset
  variants), `first` / `last`, and `histogram`.
- **Gap-filling** — `time_bucket_gapfill` with `locf` (last-observation-carried-forward)
  and `interpolate`, with validation (forward-fill requires ascending buckets; bounds
  required; incompatible with timezone/origin/offset).
- **Initial `timescaledb_toolkit` helpers** — `repo.getCandlesticks(...)` returning
  typed OHLCV (open/high/low/close/volume/vwap) and `repo.approxCountDistinct(...)`.
- **Toolkit-presence detection** — toolkit-backed methods fail fast with the stable
  `TSDB_TOOLKIT_MISSING` error when the extension is not installed.
- **Typed raw-result coercion helpers** for hyperfunction outputs (`toNumber`,
  `toNumberOrNull`, `toBigIntString`, `toDate`, `toNumberArray`, `mapRawRows`).

### Changed

- README and `docs/feature-status.md` updated for the 0.2.x scope (the query layer
  moves from _planned_ to _shipped_). `docs/feature-status-0.1.x.md` was renamed to
  `docs/feature-status.md` (version-neutral).
- CI GitHub Actions bumped to Node-24-compatible majors; release workflow re-asserts
  public access after the scoped-package publish.

### Notes

- `candlestick_agg` is computed once per bucket (the OHLCV accessors are applied over a
  single aggregate), and `vwap` is `null` when a bucket's total volume is 0.
- Requires `timescaledb_toolkit` for candlesticks and `approxCountDistinct`; base
  hyperfunctions run on TimescaleDB ≥ 2.18.

## [0.1.1] - 2026-06-11

### Changed

- Documentation only — rewrote the README "Why this exists" section to focus on the
  problem the package solves, and clarified pre-1.0 scope. No code changes.

## [0.1.0] - 2026-06-11

Initial public release — the schema foundation (M1).

### Added

- `@Hypertable`, `@TimeColumn`, and `@HypertablePrimaryKey` decorators — hypertables with
  chunk interval, columnstore (segmentby/orderby + policy), retention policy, and
  space (hash) partitioning.
- Migration generation + CLI (`generate` | `run` | `revert` | `status`) — reviewable,
  reversible migrations; generated `down()` methods are never destructive.
- Per-DataSource runtime access via `createTimescale(dataSource)` and boot-time schema
  drift detection via `assertSchema()`.
- NestJS module with optional-peer wiring and named multi-DataSource contexts.
- Unified import surface (one package, never raw `typeorm`); dual ESM + CJS builds with
  TypeScript declarations.
- `@blueprime/timescaledb-core` — ORM-agnostic SQL/DDL generation, metadata model, and
  identifier safety.

[Unreleased]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/compare/v0.8.0...HEAD
[0.8.0]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/BluePrime-Technologies/typeorm-timescaledb/releases/tag/v0.1.0
