# typeorm-timescaledb

> A pre-1.0, multi-DataSource-safe [TimescaleDB](https://www.tigerdata.com/) integration for [TypeORM](https://typeorm.io/) — define hypertables, columnstore, and retention as typed entities, and generate/apply reviewable migrations for them.

**The vision:** every TimescaleDB capability expressed through typed ORM constructs, so you never hand-write TimescaleDB SQL. **0.2.x** introduced the query layer (time buckets, gap-filling, candlesticks); **0.3.0** expanded the stable `timescaledb_toolkit` aggregate coverage; **0.4.0** completes continuous aggregates (typed decorators, refresh policies, hierarchical, drift) and adds downsampling, informational views + jobs, and T-Digest percentiles; **0.5.0** adds async/deferred NestJS configuration (`forRootAsync`) and a fail-fast TimescaleDB-presence check; **0.6.0** ships the **migration engine** — it reads your live database, diffs it against your entities, and converges it, with every step safety-classified; **0.7.0** turns that engine into one-command verbs (`push` / `pull` / `mix`), adds continuous aggregates to the diff (additively: missing aggregates and refresh policies), a recompression planner for chunks compressed under an older columnstore layout, a static plan linter, and a config file — on top of a full correctness and safety audit; **0.8.0** compares an existing aggregate's definition structurally, reports a drifted one as drift, and can recreate it behind an explicit opt-in.

## Status and scope

`typeorm-timescaledb` is an actively maintained **pre-1.0** package for TypeORM users who want typed TimescaleDB hypertables, columnstore, retention, reviewable migrations, DataSource-scoped repositories, drift detection, NestJS integration, a typed hyperfunction query layer, and stable toolkit aggregate helpers.

It is **not** a complete TimescaleDB abstraction yet. Experimental (non-stable) toolkit aggregates are planned but not shipped. (Continuous aggregates and stable Toolkit aggregates including T-Digest shipped in 0.4.0; the migration engine shipped in 0.6.0; the `push`/`pull`/`mix` verbs plus additive CAGG diffing in 0.7.0; structural detection of a drifted CAGG definition, with an opt-in recreate, in 0.8.0 — see below.)

**What the engine does and does not change for you:** it auto-diffs compression/retention thresholds, the chunk interval, a declared columnstore segment-by/order-by configuration (clearing one is not reconciled), and renames — and, only when you opt in, removes a retention or compression policy (reversibly). It never drops a hypertable or disables a columnstore — those are always yours to write by hand — and a space-dimension divergence is reported as an error rather than silently ignored. Adding a retention policy or shortening one is refused unless you opt in (`--allow-refused`), because the next retention run drops data that was being kept; a retention threshold change also re-checks the live policy when it runs. The one schema-destructive step it can emit is recreating a continuous aggregate whose definition drifted (DROP + CREATE, which discards its materialized rows), and only when asked (`--cagg-recreate apply`); `push` then still refuses to run it without `--allow-refused`, while a migration generated from that plan (`planToMigration`) contains the DROP and must be reviewed. The base `CREATE TABLE` remains TypeORM's responsibility; this package adds the TimescaleDB layer on top.

## Why this exists

Modeling TimescaleDB in TypeScript should be as simple as modeling any other table. Today, getting hypertables, columnstore, and retention into a TypeORM project means dropping into raw SQL and hand-managing migrations. `typeorm-timescaledb` closes that gap: you express supported TimescaleDB features as typed ORM constructs on your entities, the package generates and applies the migrations for those features, and a typed query layer runs the hyperfunctions for you — so working with time-series in TypeORM feels native, minimal, and obvious.

It's built on one hard rule:

> **No global mutation. Ever.** Everything is scoped to the `DataSource` you pass in — so an app can safely run multiple DataSources side by side (e.g. a NestJS "Postgres + TimescaleDB" setup). Enforced by a CI gate that boots two DataSources and asserts the plain one is untouched.

## Install

```sh
npm install typeorm-timescaledb typeorm pg reflect-metadata
```

Ships **dual ESM + CJS** with full type definitions. Requires **TimescaleDB ≥ 2.18**, TypeORM `^0.3.20 || ^1.0.0`, Node `^20.19.0 || >=22.12.0`.
Node 20 is **deprecated** (end of life 2026-04-30) and support is removed in 0.10.0; the CLI warns when it runs on it.

## Quick start

Define your schema with one import — entities, columns, relations, and the TimescaleDB extensions all come from `typeorm-timescaledb` (you never reach for raw `typeorm`):

```ts
import {
  Entity,
  PrimaryColumn,
  Column,
  Hypertable,
  TimeColumn,
  HypertablePrimaryKey,
} from 'typeorm-timescaledb';

@Entity('reading')
@Hypertable({
  chunkInterval: '1 day',
  columnstore: {
    segmentBy: ['sensorId'],
    orderBy: [{ column: 'time', direction: 'DESC' }],
    compressAfter: '7 days',
  },
})
export class Reading {
  @PrimaryColumn({ type: 'timestamptz' })
  @TimeColumn()
  @HypertablePrimaryKey()
  time!: Date;

  @Column({ type: 'text' })
  sensorId!: string;

  @Column({ type: 'double precision' })
  value!: number;
}
```

A retention policy (`retention: { dropAfter: '90 days' }`) is declared the same way, but adding one
deletes data — with no policy every chunk is kept — so `generate` (with or without `--with-typeorm`)
refuses to write it into a migration, and it needs an explicit opt-in (`push --apply --allow-refused`, or a hand-written migration). See
[Adding or shortening a retention policy](docs/migration-guide.md#adding-or-shortening-a-retention-policy).

Generate and run a migration with the CLI (point `-d` at your DataSource module):

```sh
# 1. your DataSource/TypeORM creates the plain table (synchronize or a TypeORM migration)
# 2. generate the TimescaleDB migration from your @Hypertable entities:
npx typeorm-timescaledb generate -d src/data-source.ts -o src/migrations
# 3. apply it (also: revert | status):
npx typeorm-timescaledb run -d src/data-source.ts

# emit raw SQL instead of a TypeORM migration class — <ts>-Timescale.sql (up) and
# <ts>-Timescale.sql.down (rollback), one direction per file:
npx typeorm-timescaledb generate -d src/data-source.ts -o src/migrations --output sql

# or skip step 1: ONE migration that creates TypeORM's tables and then converts them
npx typeorm-timescaledb generate --with-typeorm -d src/data-source.ts -o src/migrations

# CI drift gate: prints what would change and exits non-zero if the DB has drifted
npx typeorm-timescaledb check -d src/data-source.ts

# converge the database to your entities — PREVIEWS by default, applies nothing:
npx typeorm-timescaledb push -d src/data-source.ts
# ...and actually run it:
npx typeorm-timescaledb push -d src/data-source.ts --apply
```

`push` exits **0** when the database already matches (or after converging it) and **2** when drift
or follow-up work remains — a preview that changed nothing, or an `--apply` that committed what it
could but left a held-back step, an inexpressible difference, or chunks to recompress — so a script
can tell "not converged" apart from "the command failed" (**1**). Two further opt-ins, kept separate on purpose because they are
different risks: `--allow-drops` also applies the reversible policy _removals_ the diff can emit,
and `--allow-refused` permits steps classified `refuse-by-default` — without it, a plan that still
contains one is refused as a whole and nothing is applied. (`--cagg-recreate plan` holds its
continuous-aggregate recreate steps back _before_ that check, so the rest of such a plan applies.)

> **TypeScript DataSource?** The CLI uses native `import()`, so a `.ts` `-d` file needs a TypeScript loader. Run it under [`tsx`](https://tsx.is) (`npx tsx node_modules/typeorm-timescaledb/dist/cli/main.js generate -d src/data-source.ts -o src/migrations`) or [`ts-node`](https://typestrong.org/ts-node/) (`node --import ts-node/esm`), or point `-d` at a compiled `.js` DataSource.

Get a typed, hypertable-aware repository — scoped to your DataSource, no globals:

```ts
import { createTimescale } from 'typeorm-timescaledb';

const ts = createTimescale(dataSource);
const readings = ts.getRepository(Reading);
await ts.assertSchema(); // fail fast if the live DB drifted from your entities
```

### Keeping the database in step with your entities

`check` is the one-liner for CI. Programmatically, the same engine is three calls — read, diff,
apply — and every step tells you how risky it is before you run it:

`pushSchema()` is the one-call form — preview by default; it also collects declared renames,
refuses the whole apply if any step is `refuse-by-default` unless `allowRefused: true` (only a
`'plan'`-mode aggregate recreate is held back while the rest proceeds), and reports what it did not
compare:

```ts
import { pushSchema } from 'typeorm-timescaledb';

const { plan, applied } = await pushSchema(dataSource); // preview: writes nothing
await pushSchema(dataSource, { apply: true }); // converge
```

Or drive the steps yourself when you want to inspect or filter the plan first. This simplified
form applies straight away (no preview switch) and passes no `renames`, so a renamed hypertable is
not recognised as a rename — pass `{ renames: collectRenames(dataSource) }` to
`diffSchemaState` to match `pushSchema`:

```ts
import {
  introspect,
  compileDesiredState,
  applyDirect,
  diffSchemaState,
  isEmptyPlan,
} from 'typeorm-timescaledb';

const plan = diffSchemaState(await introspect(dataSource), compileDesiredState(dataSource));

if (!isEmptyPlan(plan)) {
  for (const step of plan.steps) {
    console.log(`[${step.safety}] ${step.operation.kind} — ${step.reason}`);
  }
  // Refuses anything classified `refuse-by-default` unless you opt in; runs in one transaction.
  await applyDirect(dataSource, plan);
}
```

Prefer a reviewable artifact? Turn the same plan into a committable migration with
`planToMigration(plan)`, or hand-author one with the fluent builder:

```ts
import { TimescaleSchemaBuilder } from 'typeorm-timescaledb';

export class AddRetention1700000000000 implements MigrationInterface {
  private readonly schema = new TimescaleSchemaBuilder().addRetentionPolicy({
    table: 'reading',
    dropAfter: '90 days',
  });

  up = (qr: QueryRunner) => this.schema.up(qr);
  down = (qr: QueryRunner) => this.schema.down(qr); // removes the retention policy up added; deletes no rows
}
```

### NestJS

```ts
import { TimescaleModule, InjectTimescaleRepository } from 'typeorm-timescaledb/nestjs';

@Module({
  imports: [
    // `dataSource` must already be initialized (await dataSource.initialize()) — forRoot() does not do this for you
    TimescaleModule.forRoot({ dataSource, assert: 'assert' }), // boot-time drift check
    TimescaleModule.forFeature([Reading]),
  ],
})
export class AppModule {}
```

Multiple TimescaleDB DataSources? Pass a `name` to `forRoot` / `forFeature` / `@InjectTimescaleRepository`.
The context is registered globally by default, so `forFeature` works from any module.

Need the `DataSource` resolved asynchronously (e.g. from `ConfigService`)? Use `forRootAsync`:

```ts
TimescaleModule.forRootAsync({
  imports: [ConfigModule],
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    dataSource: buildDataSource(config),
    assert: 'warn',
  }),
});
```

Return `undefined` from `useFactory` to register a no-op context (no `DataSource`, no
boot-time drift check) for environments where TimescaleDB isn't configured — mark any
`@InjectTimescaleContext()` / `@InjectTimescaleRepository()` consumer `@Optional()` in that case.

## What's in 0.8.x

**New in 0.8.0:**

- **A drifted continuous-aggregate definition is detected structurally** — bucket width, group
  keys, aggregate list, output column names and source relation are compared as parsed facets, not
  as text, so the server's own reformatting is not mistaken for drift. A definition the parser
  cannot read falls back to `not-compared` rather than guessing.
- **…and can be converged, behind two independent opt-ins** — `--cagg-recreate plan|apply`, where
  `apply` additionally requires `--allow-refused`. Converging means DROP + CREATE and discards the
  aggregate's materialized rows, so it is never the default and cannot be pre-authorised from a
  committed config file.
- **The whole documented engine workflow imports from this one package** — `diffSchemaState`,
  `compilePlan`, `classifyOperation`, `isEmptyPlan`, `ANALYZERS` and their types were previously
  reachable only through an undeclared transitive dependency.
- **Node 20 is deprecated** (EOL 2026-04-30), still supported, removed in 0.10.0.

**Works today (0.8.x):**

- **Migration engine** — read the live database, diff it against your entities, converge it:
  - `introspect(dataSource)` → a canonical `SchemaStateIR` of what the database actually has.
  - `diffSchemaState(current, desired, opts?)` → an ordered `Plan`, each step carrying a **safety
    class** (`online-safe` · `needs-recompress` · `refuse-by-default` · `one-way`) and a reason.
  - **`check` CLI verb** → readable drift preview, non-zero exit on drift (a CI schema gate).
  - `@Hypertable({ renamedFrom })` → a rename resolves to one `ALTER TABLE ... RENAME`, not a
    drop-then-create.
  - **Opt-in guarded drops** (`allowDrops`) → removes a retention/compression policy present in the
    database but absent from your entities. Reversible; no option emits a hypertable drop or a
    columnstore disable. (A continuous-aggregate _recreate_ — DROP + CREATE of the view — is a
    separate, independent opt-in: `continuousAggregateRecreate` plus `allowRefused`.)
  - **Emitters** → `generate --output <ts|sql>`, `planToMigration(plan)`, `compilePlan(plan)`.
  - **`TimescaleSchemaBuilder`** → a fluent hand-authoring surface that runs inside an ordinary
    TypeORM migration via `queryRunner`, producing SQL byte-identical to the generated path.
  - **`applyDirect(dataSource, plan, opts?)`** → apply a plan straight to a live database in one
    transaction, refusing `refuse-by-default` operations unless you explicitly opt in.
  - **One-command verbs** → **`push`** converges the database to your entities (previews by default,
    mutates only with `--apply`), **`pull`** adopts an existing database into a migration, and
    **`mix`** does pull-then-push for adopting a database you did not create.
  - **`timescaledb.config.json`** → keep `dataSource`/`outDir`/`output` in a file so the common path
    is one command. Safety flags (`--apply`, `--allow-drops`, `--allow-refused`) are deliberately
    **not** configurable — a file committed to the repo must never pre-authorise a destructive run.
  - **Continuous aggregates in the diff** → CAGGs are compiled into the desired state and diffed
    additively, and `check`/`push` refuse to be quiet about what they did not compare.
  - **Recompress planner** → the columnstore `ALTER` applies to future chunks only, so after it
    `planRecompression` lists the chunks still compressed under the old layout and
    `applyRecompression` (explicitly confirmed) decompresses and recompresses them.
  - **Plan linter** → `lintPlan(plan)` statically flags destructive and lock-taking steps
    (`TSDB001`…) before anything runs.

- `@Hypertable` / `@TimeColumn` / `@HypertablePrimaryKey` — hypertables with chunk interval, **columnstore** (segmentby/orderby + policy), **retention** policy, and **space (hash) partitioning**.
- **Migration generation + CLI** (`generate | run | revert | status`) — reviewable, reversible migrations; a generated `down()` removes only what its `up` created, by name, and declines with a `NOTICE` where an inverse would lose data — dropping a continuous aggregate it created discards that aggregate's materialized rows.
- **Per-DataSource repositories** (`createTimescale`) and **boot-time drift detection** (`assertSchema`), which **fails fast** (`TSDB_TIMESCALEDB_MISSING`) when the `timescaledb` extension isn't installed.
- **Base typed query layer** — `repo.getTimeBucket(...)` and a fluent `repo.timescaleQueryBuilder()` covering `time_bucket` (timezone/origin/offset), `first`/`last`, `histogram`, and the gap-filling family (`time_bucket_gapfill` + `locf` / `interpolate`). Results come back through typed coercion helpers.
- **Stable `timescaledb_toolkit` aggregate helpers** — `repo.getCandlesticks(...)`, `repo.approxCountDistinct(...)`, `repo.getStats(...)`, `repo.getRegression(...)`, `repo.getPercentiles(...)`, `repo.getPercentileRanks(...)`, `repo.getCounterAgg(...)`, `repo.getTimeWeight(...)`, `repo.getStateDurations(...)`, `repo.getStateTimeline(...)`, `repo.getStateAt(...)`, `repo.getStatePeriods(...)`, `repo.getMostCommonValues(...)`, `repo.getTopN(...)`, `repo.getHeartbeatHealth(...)`, `repo.getLiveRanges(...)`, `repo.getDeadRanges(...)`, and `repo.isLiveAt(...)`, all with a presence check that fails fast (`TSDB_TOOLKIT_MISSING`) when the extension is not installed.
- **Continuous aggregates** — `@ContinuousAggregate` / `@BucketColumn` / `@GroupColumn` / `@AggregateColumn` decorators with migration codegen, **automatic refresh policies** (`@ContinuousAggregate({ refresh })`), **hierarchical** CAGGs (a CAGG whose `source` is another CAGG), runtime `refreshContinuousAggregate(...)`, and **drift detection** for CAGGs + policies via `assertSchema()`.
- **Downsampling** — `repo.downsampleLTTB(...)` / `repo.downsampleASAP(...)` (toolkit `lttb` / `asap_smooth`), typed `{ time, value }[]`.
- **Informational views + jobs** — `createTimescale(ds).listHypertables(...)`, `listChunks(...)`, `listContinuousAggregates(...)`, `listJobs(...)`, `getJobStats(...)`, `runJob(...)`, and the action jobs API `addJob(...)` / `alterJob(...)` / `deleteJob(...)`.
- **T-Digest percentiles** — `repo.getTDigestPercentiles(...)` / `repo.getTDigestPercentileRanks(...)` (toolkit `tdigest`).
- **NestJS module** with optional-peer wiring, named multi-DataSource contexts, and **async/deferred configuration** (`TimescaleModule.forRootAsync` — `useFactory` + `inject` + `imports`, with an optional no-op mode).
- Unified import surface (one package, never raw `typeorm`); dual ESM + CJS.

## 0.7.0 release scope

The 0.7.0 release makes the migration engine usable in one command and audits everything under it.

**Added:** the **`push`**, **`pull`** and **`mix`** verbs; **`timescaledb.config.json`**;
**continuous aggregates in the diff** (compiled into the desired state, diffed additively, wired
into `check`/`push`); a **recompression planner** that rewrites chunks still compressed under the old columnstore layout
after the `ALTER`; and a **static plan linter** (`lintPlan`) for destructive and lock-taking steps.

**Audited:** 41 numbered findings across seven review reports, plus 6 more found by adversarially
reviewing the fixes. Most were silent wrongness rather than crashes — `diffSchemaState` returning an
empty plan for a moved time dimension, `down()` destroying data on a lengthened retention window
while classified `online-safe`, `listJobs` returning `[]` for continuous-aggregate policies on
TimescaleDB 2.18, config discovery importing a module from any ancestor directory, and `pull`
reporting a complete copy of a database it demonstrably had not copied. See the
[CHANGELOG](./CHANGELOG.md) for the full list.

**⚠️ Breaking:** **`check` now exits `2` on drift, not `1`.** Exit `1` collided with "the command
failed", so an unreachable database was indistinguishable from real drift. Update any CI script that
tests for `1`.

**Verified on** TimescaleDB 2.18.0, 2.19.0, 2.26.0 and 2.29.1 across PostgreSQL 16, 17 and 18.

**Known limitations in 0.8.0:** a continuous aggregate whose definition has drifted IS detected
structurally, and converging it is available only behind an explicit opt-in
(`--cagg-recreate plan|apply`) because it means DROP + CREATE and discards the materialized rows;
a definition the parser cannot read falls back to `not-compared` rather than guessing; space (hash)
dimensions cannot be reconciled in place — a divergence is reported as an error naming the required
manual migration; and a compression or retention policy's `schedule_interval` is not reproduced by `pull`, because
introspection cannot distinguish a tuned cadence from the engine default it always fills in.

## 0.6.0 release scope

The 0.6.0 release ships the **unified migration engine** (listed under **Works today** above):
introspection, a safety-classified diff, the `check` drift gate, rename resolution, opt-in guarded
drops, the SQL/TS emitters, the fluent schema builder, and guarded direct apply. It also lands a
full-library correctness audit — 40 findings resolved, including an output-alias SQL-injection
reachable on TypeORM 0.3.x, a cross-schema data leak in `listChunks`/`listJobs`, and a
hierarchical-CAGG migration that failed outright when the source column was `@Column({ name })`-remapped.
See the [CHANGELOG](./CHANGELOG.md) for the full list. No breaking API changes.

**Known limitations in 0.6.0:** continuous aggregates are not structurally diffed (the diff is
hypertable-scoped, so `check` does not cover CAGG drift); space (hash) dimensions cannot be
reconciled in place — a divergence is reported as an error naming the required manual migration;
and the one-command `push` / `pull` / `mix` verbs were not in that release (they shipped in
0.7.0 — see above).

## 0.5.0 release scope

The 0.5.0 release adds **`TimescaleModule.forRootAsync`** (deferred/async DataSource
configuration for NestJS) and a **fail-fast TimescaleDB-presence check** in `assertSchema()`
(`TSDB_TIMESCALEDB_MISSING`), plus a correctness/hardening pass across the core SQL builders
(interval whitespace, safe-integer bounds, `orderBy`/identifier validation) and the TypeORM
result mapper and CLI DataSource loader. No breaking API changes. It builds on the 0.4.0
continuous-aggregate, downsampling, introspection, and T-Digest work below.

## 0.4.0 release scope

The 0.4.0 release completes the continuous-aggregate story and adds downsampling,
operational introspection, and T-Digest percentiles (all listed under **Works today**
above). It builds on the 0.3.0 toolkit-aggregate helpers (stats/regression, UddSketch
percentiles, counters, time-weight, state tracking, MCV/top-N, heartbeat/liveness).

**Migration model (important):** `generate` emits an **additive / desired-state** migration — the full hypertable setup, idempotently (`if_not_exists`). Separately, the **migration engine** (`check`, `introspect` + `diffSchemaState`, `applyDirect`) reconciles a live database against your entities and _does_ auto-diff altered configuration: compression/retention thresholds, the chunk interval, the columnstore segment-by/order-by, and renames — plus, behind `allowDrops`, reversible policy removals. What still needs a hand-written migration: dropping a hypertable or disabling a columnstore (never auto-generated), adding/removing/re-partitioning a space dimension, and a non-destructive change to a continuous aggregate's definition (a drifted definition is detected; converging it is an opt-in DROP + CREATE that discards materialized rows). (The base `CREATE TABLE` is TypeORM's job — via `synchronize` or its own migration; this package adds the TimescaleDB layer on top.)

**Not yet (planned):** `@RollupColumn` sugar for hierarchical rollups (expressible today via `@AggregateColumn`), the still-`toolkit_experimental` aggregates (`gauge_agg`/`freq_agg`/`compact_state_agg`), stable Toolkit aggregates not listed above, and in-place reconciliation of space dimensions. (The one-command `push`/`pull`/`mix` verbs shipped in 0.7.0 and structural CAGG drift detection in 0.8.0.) **Unsupported by design:** automatic destructive migrations — dropping a hypertable or disabling a columnstore is never generated for you.

## Design principles

1. **Multi-DataSource safe** — no prototype patching, no global singletons; per-DataSource factories only.
2. **Migration-driven DDL** — never `synchronize: true` for TimescaleDB objects; generated rollbacks never destroy data.
3. **Tested against real TimescaleDB** — integration + deep E2E tests run against a real container and assert against `timescaledb_information.*`, not SQL strings.

## Packages

| Package                       | Description                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `typeorm-timescaledb`         | The TypeORM integration: decorators, repository, migrations, CLI, NestJS module.                       |
| `@blueprime/timescaledb-core` | ORM-agnostic SQL/DDL generation, the operation IR, the diff/plan engine, identifier safety.            |
| `@blueprime/cross-store`      | Validated cross-**database** `@Resolve` references (separate opt-in package, versioned independently). |

## License

Apache-2.0 © BluePrime Technologies. Maintained by Miracle Adebunmi ([@madebunmi-prime](https://github.com/madebunmi-prime)). See [MAINTAINERS.md](./MAINTAINERS.md).
