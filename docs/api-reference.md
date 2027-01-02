# API reference

This page summarizes the public API exported by `typeorm-timescaledb` in the
current pre-1.0 release line. The source of truth remains the package exports in
`packages/typeorm/src/index.ts` and `packages/typeorm/src/nestjs`.

## Import paths

Most users import from the package root:

```ts
import {
  Column,
  DataSource,
  Entity,
  Hypertable,
  HypertablePrimaryKey,
  PrimaryColumn,
  TimeColumn,
  createTimescale,
} from 'typeorm-timescaledb';
```

NestJS helpers are exported from the NestJS subpath:

```ts
import { TimescaleModule } from 'typeorm-timescaledb/nestjs';
```

Low-level SQL builder functions are exported by the core package:

```ts
import { statsAgg1DExpr } from '@blueprime/timescaledb-core';
```

## TypeORM re-exports

`typeorm-timescaledb` re-exports TypeORM's modeling surface so users can keep one
import path for the entity definitions used by this package. Common re-exports
include `DataSource`, `Entity`, `Column`, `PrimaryColumn`, and TypeORM
symbols/types exported by `packages/typeorm/src/orm.ts`.

The package does not globally mutate TypeORM. TypeORM still owns base table
creation and normal TypeORM migration behavior.

## Decorators and metadata helpers

- `Hypertable(options)` — declares TimescaleDB hypertable metadata for a TypeORM
  entity.
- `TimeColumn()` — marks the entity property used as the hypertable time
  dimension.
- `HypertablePrimaryKey()` — records primary-key columns that must include every
  partitioning column.
- `getTimescaleMetadata(target)` — returns stored TimescaleDB metadata for a
  decorated entity class, or `undefined`.
- `hasTimescaleMetadata(target)` — returns whether a class has `@Hypertable`
  metadata.

### Continuous aggregate decorators (0.4.0)

A continuous aggregate (CAGG) is declared on its own class — **not** a TypeORM
`@Entity`, since a CAGG is a materialized view, not a table:

- `ContinuousAggregate(options)` — class decorator declaring a CAGG.
  `options.name` is the view name (optionally `schema.view`); `options.source`
  is the `@Hypertable` entity (or another `@ContinuousAggregate` class, for a
  hierarchical CAGG) it aggregates; `options.bucket` is the bucket width (e.g.
  `'1 hour'`). Optional: `materializedOnly` (default `false` — real-time
  aggregation on), `timeColumn` (defaults to the source's `@TimeColumn`), and
  `refresh` (a `RefreshPolicyOptions` — `startOffset`, `endOffset`, and
  optional `scheduleInterval`, defaulting to the bucket width).
- `BucketColumn()` — property decorator marking the CAGG's `time_bucket(...)`
  output column.
- `GroupColumn()` — property decorator marking an extra `GROUP BY` key. Its
  output name is the **source column's physical name**, not the CAGG property
  name (unlike `@BucketColumn`/`@AggregateColumn`, whose output names are the
  property verbatim).
- `AggregateColumn(options)` — property decorator marking an aggregate output
  column. `options.fn` is an allow-listed aggregate function; `options.column`
  is the source property to aggregate (omit only for `fn: 'count'`).
- `getContinuousAggregateMeta(target)` / `hasContinuousAggregateMeta(target)` —
  metadata accessors mirroring `getTimescaleMetadata`/`hasTimescaleMetadata`
  for CAGG classes.

## Runtime context

### `createTimescale(dataSource)`

Creates a DataSource-scoped TimescaleDB context.

```ts
await AppDataSource.initialize();

const ts = createTimescale(AppDataSource);
const readings = ts.getRepository(Reading);
```

### `TimescaleContext`

```ts
interface TimescaleContext {
  readonly dataSource: DataSource;
  getRepository<T>(entity: EntityTarget<T>): TimescaleRepository<T>;
  assertSchema(options?: AssertSchemaOptions): Promise<DriftItem[]>;
  refreshContinuousAggregate(
    view: string,
    options?: { start?: Date | string; end?: Date | string },
  ): Promise<void>;
  listHypertables(): Promise<HypertableInfo[]>;
  listChunks(options?: ListChunksOptions): Promise<ChunkInfo[]>;
  listContinuousAggregates(): Promise<ContinuousAggregateInfo[]>;
  listJobs(options?: ListJobsOptions): Promise<JobInfo[]>;
  getJobStats(jobId: number): Promise<JobStats | null>;
  runJob(jobId: number): Promise<void>;
  addJob(proc: string, options: AddJobOptions): Promise<number>;
  alterJob(jobId: number, changes: AlterJobChanges): Promise<void>;
  deleteJob(jobId: number): Promise<void>;
}
```

Use `getRepository()` with the entity class, not a string table name. The
non-`getRepository`/`assertSchema` methods (added in 0.4.0) are DataSource-wide
operations — continuous-aggregate refresh and operational introspection — not
scoped to a single entity, which is why they live on the context rather than a
repository. See [Operational introspection](#operational-introspection-and-jobs-040)
below for the informational-view and jobs methods.

### `TimescaleRepository<T>`

A TypeORM repository wrapper augmented with validated hypertable metadata, schema
helpers, and the typed query layer. The augmentation is per repository wrapper;
the package does not mutate `Repository.prototype` or TypeORM's cached repository
singleton.

Important properties and methods include:

- `timescaleMetadata`
- `timescaleQueryBuilder(alias?)`
- `getTimeBucket(options)`
- toolkit-backed helpers such as `getCandlesticks()`, `approxCountDistinct()`,
  `getStats()`, `getRegression()`, `getPercentiles()`, `getTDigestPercentiles()`,
  `getCounterAgg()`, `getTimeWeight()`, `getStateDurations()`,
  `getMostCommonValues()`, `getHeartbeatHealth()`, `downsampleLTTB()`, and
  `downsampleASAP()`

## Continuous aggregates (0.4.0)

See [Decorators and metadata helpers](#continuous-aggregate-decorators-040)
above for `@ContinuousAggregate`/`@BucketColumn`/`@GroupColumn`/`@AggregateColumn`,
and [`TimescaleContext`](#timescalecontext) above for
`refreshContinuousAggregate()`. This section covers the remaining pieces:
migration generation and the re-exported core builders.

### Migration generation for continuous aggregates

`GenerateMigrationOptions.continuousAggregates` (see
[Migration generation](#migration-generation) below) accepts an array of
`@ContinuousAggregate` classes. They are not TypeORM entities, so they can't be
discovered from `entityMetadatas` — pass them explicitly:

```ts
const migration = generateTimescaleMigration(AppDataSource, {
  continuousAggregates: [ReadingHourly],
});
```

Each CAGG's `source` must be a `@Hypertable` entity registered on the
DataSource, or another `@ContinuousAggregate` in the same `continuousAggregates`
array (hierarchical CAGG). Generation topologically orders hierarchical CAGGs
so each is created after the aggregate it reads from (its `source`), and throws
on a circular `source` dependency.

The [migration engine](#migration-engine) below also covers continuous
aggregates, but only the ones you pass it — CAGG classes are not TypeORM
entities, so they cannot be discovered from the DataSource. Pass them as
`compileDesiredState(dataSource, { continuousAggregates })` (or
`pushSchema`'s `continuousAggregates` option); the CLI reads them from a named
`continuousAggregates` export of your DataSource module. With them, the diff:

- creates a declared aggregate the database lacks (plus its refresh policy), and
  attaches a declared refresh policy missing from an existing one (additive,
  since 0.7.0);
- compares an existing aggregate's definition **structurally** (since 0.8.0),
  as parsed facets. A definition the parser cannot read is an informational
  `not-compared` advisory. A difference is, by default, a blocking
  `not-expressible` advisory, so `check` exits `2`. Converging it means DROP +
  CREATE, which discards materialized rows, so a recreate step is emitted only
  on request (`continuousAggregateRecreate: 'plan' | 'apply'`, CLI
  `--cagg-recreate`) — and never for the parent of a hierarchical aggregate,
  which stays an advisory. The step is `refuse-by-default`: `'plan'` shows it
  and nothing will run it (`pushSchema` holds it back, and compiling it throws);
  `'apply'` lets it run through `pushSchema` with `allowRefused: true` (CLI
  `--allow-refused`) or `applyDirect` with `allowRefuseByDefault: true`. Note
  that `planToMigration` / `compilePlan` have no such gate: an `'apply'`-mode
  step is compiled into the migration file as its DROP + CREATE, so review the
  generated migration before running it.
- on an aggregate that is kept (not recreated) and declares a refresh policy,
  reports a changed refresh policy as a blocking advisory rather than
  converging it. An aggregate that declares no refresh policy is not compared on
  that facet, so omitting one does not remove it in an ordinary diff — but a
  recreate drops the aggregate's refresh job with the view and re-attaches only
  a DECLARED policy, so an undeclared one does not survive a recreate.
- one exception to the above: when a recreate is requested but refused because
  hierarchical aggregates depend on the drifted one, that aggregate's other
  facets (`materialized_only`, the refresh policy) are not compared in that run
  — fix the definition drift first.

Without them, nothing about CAGGs is compared. `check`, `push`, `mix` and
`pushSchema` say so with a `not-compared` advisory rather than implying "no
drift"; a direct `diffSchemaState` call cannot tell an omitted list from a
project that declares none, so it only names each live aggregate that is not
declared.

### Re-exported core builders

Unlike the toolkit SQL builders (see
[Core SQL builder exports](#core-sql-builder-exports) below), the
continuous-aggregate core builders **are** re-exported at the `typeorm-timescaledb`
package root, since migration generation needs them directly:

- `createContinuousAggregateSQL`
- `refreshContinuousAggregateSQL`
- `addContinuousAggregatePolicySQL`

Related exported types: `CreateContinuousAggregateInput`,
`ContinuousAggregateColumn`, `ContinuousAggregateFn`,
`ContinuousAggregatePolicyInput`.

### Drift detection

`assertSchema()` (see [Schema assertion](#schema-assertion) below) can also
check that each `@ContinuousAggregate` view exists and, when `refresh` is set,
that its policy is attached — but **only for CAGGs you pass explicitly** via
`AssertSchemaOptions.continuousAggregates`. With no `continuousAggregates`
passed, `assertSchema()` checks `@Hypertable` entities only.

```ts
await ts.assertSchema({ continuousAggregates: [ReadingHourly] });
```

## Query layer

0.2.x introduced the base query layer: time buckets, `first`/`last`, `histogram`,
gap-filling, candlesticks, approximate distinct count, and raw-result coercion.
0.3.0 expanded repository helpers for the stable Toolkit aggregate families
implemented in this package. 0.4.0 adds continuous aggregates (see
[Continuous aggregates](#continuous-aggregates-040) above), downsampling,
T-Digest percentiles, and DataSource-wide operational introspection (see
[Operational introspection](#operational-introspection-and-jobs-040) below).

### `repo.getTimeBucket(options)`

Typed `time_bucket` convenience method. It resolves entity property names to DB
columns — including the entity's default `@TimeColumn` — validates supported
aggregate names, binds range values as parameters, and returns raw rows. `origin`
and gap-fill bounds are refused on a time column that is `timestamp` without time
zone (including a `Date` property with no explicit type), because PostgreSQL would
reinterpret every value in the session time zone.

All repository helpers run against the repository they are called on, so a copy
made with `manager.withRepository(repo)` inside a transaction queries through that
transaction.

Related exported types:

- `GetTimeBucketOptions`
- `TimeBucketMetric`
- `TimeBucketAggFn`
- `TimeBucketRow`

Supported metric functions are `avg`, `sum`, `min`, `max`, `count`, `first`, and
`last`. `getTimeBucket()` also supports timezone/origin/offset variants and
gap-filling through `time_bucket_gapfill` with `locf` or `interpolate` metric
fills.

### `repo.timescaleQueryBuilder(alias?)`

Creates a per-instance fluent wrapper over a TypeORM `SelectQueryBuilder` for
lower-level hyperfunction queries. This is the raw-identifier tier: column
arguments are treated as database column identifiers and are allow-list
validated/quoted. Use `getTimeBucket()` for the higher-level entity-property API.

Related exports:

- `TimescaleQueryBuilder`
- `TimeBucketSelectOptions`
- `StandardAggregate`

The fluent builder exposes `timeBucket()`, `timeBucketGapfill()`, `first()`,
`last()`, `histogram()`, `locf()`, `interpolate()`, `getRawMany()`, `getRawOne()`,
and `getSql()`.

`histogram()` emits TimescaleDB's `histogram(value, min, max, nbuckets)` and
returns an `int[]` raw value; use `toNumberArray()` to coerce it.

### Result coercion helpers

Hyperfunction queries return raw database values. The package exports helpers for
stable JavaScript coercion:

- `toNumber`
- `toNumberOrNull`
- `toBigIntString`
- `toDate`
- `toNumberArray`
- `mapRawRows`

Use `toBigIntString()` for potentially large integer-like values to avoid
JavaScript precision loss. Use `toNumberArray()` for array outputs such as
`histogram()`.

### `assertToolkit(dataSource)`

Checks whether `timescaledb_toolkit` is installed for a DataSource. Toolkit-backed
repository methods call this before emitting toolkit SQL and throw
`TimescaleErrorCode.TOOLKIT_MISSING`; the public error string is
`TSDB_TOOLKIT_MISSING`.

### Toolkit-backed repository methods

The following methods require `timescaledb_toolkit`:

- `getCandlesticks(options): Promise<Candle[]>`
- `approxCountDistinct(options): Promise<string>`
- `getStats(options): Promise<StatsSummary | null>`
- `getRegression(options): Promise<Regression | null>`
- `getPercentiles(options): Promise<PercentileResult | null>`
- `getPercentileRanks(options): Promise<number[] | null>`
- `getTDigestPercentiles(options): Promise<TDigestResult | null>`
- `getTDigestPercentileRanks(options): Promise<number[] | null>`
- `getCounterAgg(options): Promise<CounterSummary | null>`
- `getTimeWeight(options): Promise<TimeWeight | null>`
- `getStateDurations(options): Promise<StateDuration[]>`
- `getStateTimeline(options): Promise<StateInterval[]>`
- `getStateAt(options): Promise<string | null>`
- `getStatePeriods(options): Promise<Period[]>`
- `getMostCommonValues(options): Promise<MostCommonValue[]>`
- `getTopN(options): Promise<string[]>`
- `getHeartbeatHealth(options): Promise<HeartbeatHealth | null>`
- `getLiveRanges(options): Promise<Period[]>`
- `getDeadRanges(options): Promise<Period[]>`
- `isLiveAt(options): Promise<boolean | null>`
- `downsampleLTTB(options): Promise<DownsampledPoint[]>`
- `downsampleASAP(options): Promise<DownsampledPoint[]>`

Related exported option/result types include `Candle`, `GetCandlesticksOptions`,
`ApproxCountDistinctOptions`, `GetStatsOptions`, `StatsSummary`,
`GetRegressionOptions`, `Regression`, `GetPercentilesOptions`,
`PercentileResult`, `GetPercentileRanksOptions`, `GetTDigestPercentilesOptions`,
`GetTDigestPercentileRanksOptions`, `TDigestResult`, `GetCounterAggOptions`,
`CounterSummary`, `GetTimeWeightOptions`, `TimeWeight`,
`GetStateDurationsOptions`, `StateDuration`, `GetStateTimelineOptions`,
`StateInterval`, `GetStateAtOptions`, `GetStatePeriodsOptions`, `Period`,
`GetMostCommonValuesOptions`, `MostCommonValue`, `GetTopNOptions`,
`HeartbeatWindow`, `HeartbeatHealth`, `IsLiveAtOptions`, `DownsampleOptions`,
and `DownsampledPoint`.

Key option fields by family:

- Candlesticks: `interval`, `priceColumn`, `volumeColumn`, optional `timeColumn`,
  optional `range`, optional `order`.
- Approximate distinct count: `column`, optional `range`, optional `timeColumn`.
- Statistics: `valueColumn`, optional `method`, optional `range`, optional
  `timeColumn`.
- Regression: `yColumn`, `xColumn`, optional `method`, optional `range`, optional
  `timeColumn`.
- Percentiles (UddSketch and T-Digest): `valueColumn`, percentile values or rank
  values, optional `range`, optional `timeColumn`; T-Digest also takes an
  optional `buckets` sketch-size (default `100`).
- Counter/time-weight: value columns plus optional `range` and `timeColumn`.
- State tracking: `valueColumn`, optional `range`, optional `timeColumn`; some
  methods also take `at` or `state`.
- Most-common-values: text value column plus sketch/top-N sizing options.
- Heartbeat/liveness: heartbeat/window options and optional `at` for `isLiveAt()`.
- Downsampling: `valueColumn`, `resolution` (target point count, integer 3 to
  1,000,000), optional `timeColumn`, optional `range`.

### Core SQL builder exports

Low-level SQL builders are exported from `@blueprime/timescaledb-core`, not from
`typeorm-timescaledb`. Use this tier when you need raw SQL expression builders
outside the TypeORM repository helpers:

```ts
import { statsAgg1DExpr, statsAccessor1DExpr } from '@blueprime/timescaledb-core';
```

`@blueprime/timescaledb-core` includes core builders/accessors for the same
implemented Toolkit families: stats/regression, UddSketch percentiles, counters,
time-weight, state tracking, most-common-values, and heartbeat helpers (0.3.0),
plus T-Digest (`tdigestExpr`, `tdigestAccessorExpr`) and downsampling
(`lttbExpr`, `asapSmoothExpr`) added in 0.4.0. The TypeORM package root
re-exports the related option types `StatsMethod`, `TimeWeightMethod`, and
`IntegralUnit`, but not these SQL builder functions themselves — unlike the
continuous-aggregate builders, which the root package does re-export (see
[Continuous aggregates](#continuous-aggregates-040) above), since migration
generation needs them directly.

## Operational introspection and jobs (0.4.0)

Read-only accessors over `timescaledb_information.*`, plus the jobs API. All are
methods on `TimescaleContext` (see above) — DataSource-wide, not entity-scoped —
not on a repository.

```ts
const ts = createTimescale(AppDataSource);

const hypertables = await ts.listHypertables();
const chunks = await ts.listChunks({ hypertable: 'reading' });
const caggs = await ts.listContinuousAggregates();
const jobs = await ts.listJobs({ hypertable: 'reading' });
const stats = await ts.getJobStats(jobs[0]!.jobId);
```

- `listHypertables()` — every hypertable, with dimension/chunk counts and
  whether columnstore is enabled.
- `listChunks(options?)` — chunks, optionally filtered to one hypertable
  (`options.hypertable`, bare name or `schema.name`); includes each chunk's
  range and compression state.
- `listContinuousAggregates()` — every CAGG, with its materialized-only and
  compression state.
- `listJobs(options?)` — background jobs (policies you configured, plus any
  user-defined action jobs), optionally filtered to one hypertable/CAGG.
- `getJobStats(jobId)` — one job's run history (last run, successes/failures,
  next scheduled start), or `null` if the id is unknown.

### Running and managing jobs

```ts
await ts.runJob(jobs[0]!.jobId); // run a job now, outside its schedule

const jobId = await ts.addJob('my_schema.my_action_proc', {
  scheduleInterval: '1 hour',
  config: { threshold: 100 },
});

await ts.alterJob(jobId, { scheduleInterval: '30 minutes' });
await ts.deleteJob(jobId);
```

- `runJob(jobId)` — runs a background job immediately via `run_job`. Executes
  standalone (autocommit): a job's action may not run inside a transaction, so
  this is not enrolled in a surrounding `dataSource.transaction(...)` call —
  same rule as `refreshContinuousAggregate()`.
- `addJob(proc, options)` — registers a **user-defined action job** running an
  existing stored procedure `(job_id int, config jsonb)`. Schema-qualify `proc`
  (`my_schema.my_proc`) to avoid relying on `search_path`. Returns the new job
  id.
- `alterJob(jobId, changes)` — changes an existing job. Only the fields you set
  are sent; anything omitted is left unchanged. If you set `config`, it
  **replaces** the whole config — it is not merged with the existing one.
- `deleteJob(jobId)` — deletes a job.

All of the above run on a pooled connection outside any surrounding transaction,
matching `refreshContinuousAggregate()`'s standalone-execution rule.

## Schema assertion

### `assertSchema(dataSource, options?)`

Checks the live database against the `@Hypertable` entities registered on an
initialized TypeORM `DataSource`.

It compares scoped TimescaleDB state such as:

- whether expected tables are hypertables
- dimension columns
- expected columnstore policy presence
- expected retention policy presence

It is a scoped sanity check, not a full database diff engine — for that, see
[Migration engine](#migration-engine) below.

### `AssertSchemaOptions`

```ts
interface AssertSchemaOptions {
  readonly mode?: 'assert' | 'warn';
  readonly logger?: (message: string) => void;
  /** `@ContinuousAggregate` classes to also check for drift (0.4.0). Opt-in — see
   * [Continuous aggregates](#continuous-aggregates-040) above. */
  readonly continuousAggregates?: ReadonlyArray<abstract new (...args: never[]) => unknown>;
}
```

Default behavior is `mode: 'assert'`, which throws on drift. Use `mode: 'warn'`
to log drift and return it instead.

## Migration engine

0.6.0 adds a second way to produce and apply TimescaleDB DDL: instead of only
deriving an additive migration from decorators, the engine reads what a live
database actually has, diffs it against your entities, and can converge it
directly — with every step safety-classified before anything runs. See the
[Migration guide](./migration-guide.md#migration-engine-060-diffing-a-live-database)
for the end-to-end workflow; this section is the API surface.

### Introspection and desired state

- `introspect(dataSource): Promise<SchemaStateIR>` — reduces a live,
  initialized TimescaleDB `DataSource` to a canonical `SchemaStateIR`
  (dimensions, columnstore config, compression/retention/refresh policies,
  continuous aggregates), normalized so Postgres's interval reformatting and
  engine-filled defaults never read as drift.
- `compileDesiredState(dataSource, options?): SchemaStateIR` — reduces the
  `@Hypertable` decorators registered on a `DataSource` to the same
  `SchemaStateIR` shape, so it can be compared against `introspect()`'s output.
  `options.continuousAggregates` lists the `@ContinuousAggregate` classes to
  compile; omit it and no aggregate is compiled (they cannot be discovered from
  the DataSource — see [Continuous aggregates](#continuous-aggregates-040)).
- `collectRenames(dataSource): ReadonlyMap<string, string>` — collects
  `@Hypertable({ renamedFrom })` declarations into the desired-table → old-table
  map that `diffSchemaState`'s `renames` option consumes.

### Diffing: `diffSchemaState`

```ts
import { diffSchemaState, isEmptyPlan, compilePlan } from 'typeorm-timescaledb';

function diffSchemaState(
  current: SchemaStateIR,
  desired: SchemaStateIR,
  options?: DiffOptions,
): Plan;
```

Compares `current` (from `introspect()`) against `desired` (from
`compileDesiredState()`) and returns an ordered `Plan` — the operations needed
to converge current toward desired. An unchanged schema yields an **empty
plan**.

```ts
interface DiffOptions {
  /** Desired table → current table, from `collectRenames()`. */
  readonly renames?: ReadonlyMap<string, string>;
  /**
   * Opt in to emitting the safe, reversible policy removals — `removeRetentionPolicy` /
   * `removeCompressionPolicy` — for a policy present in the database but absent from your
   * entities. Default `false`: no policy removal is emitted, so omitting a decorator option
   * is never silently destructive. Destructive drops (dropping a hypertable, disabling a
   * columnstore) are never emitted even with `allowDrops: true`. `allowDrops` does not
   * govern the continuous-aggregate recreate (DROP + CREATE) — that is
   * `continuousAggregateRecreate`.
   */
  readonly allowDrops?: boolean;
  /**
   * A continuous aggregate whose DEFINITION drifted can only converge by DROP + CREATE, which
   * discards its materialized rows. 'advise' (default): blocking advisory, no step. 'plan': also
   * emit the refuse-by-default recreate step, which is never run (`pushSchema` holds it back and
   * compiling it throws). 'apply': allow it to run — still only with `allowRefused` (pushSchema) /
   * `allowRefuseByDefault` (applyDirect).
   */
  readonly continuousAggregateRecreate?: 'advise' | 'plan' | 'apply';
}

interface Plan {
  readonly steps: readonly PlanStep[];
  /** Facts that are not steps. Omitted when there is nothing to say. */
  readonly advisories?: readonly PlanAdvisory[];
}

interface PlanAdvisory {
  /**
   * 'not-compared' — deliberately unexamined (informational, not drift).
   * 'not-expressible' — a real divergence the engine will not guess at. This IS drift:
   * `check` exits 2 on it even when `steps` is empty.
   */
  readonly kind: 'not-compared' | 'not-expressible';
  readonly object: string;
  readonly detail: string;
}

interface PlanStep {
  readonly operation: Operation;
  readonly safety: SafetyClass;
  readonly reason: string;
}
```

`diffSchemaState` auto-diffs, on an existing hypertable: a missing
columnstore/retention policy, a changed compression or retention threshold, a
changed chunk interval, and a changed columnstore segment-by/order-by
configuration — plus hypertable renames via the `renames` map. It throws
`TimescaleError` rather than silently under-converging on a space-dimension
divergence, an integer-time policy threshold, or an ambiguous/colliding rename.
Continuous aggregates passed in `desired` are diffed as described in
[Continuous aggregates](#continuous-aggregates-040) above.

- `isEmptyPlan(plan): boolean` — `true` when `plan.steps.length === 0`. It
  **ignores `plan.advisories`**, so it is not a drift gate on its own: a plan
  with no steps can still carry a blocking `not-expressible` advisory. A deploy
  gate must check both — `!isEmptyPlan(plan) ||
(plan.advisories ?? []).some((a) => a.kind === 'not-expressible')` is
  exactly the condition `check` exits `2` on.
- `compilePlan(plan): CompiledPlan` — compiles every step's operation to SQL:
  `up` in step order, `down` with the steps reversed. It throws on a
  `'plan'`-mode continuous-aggregate recreate step, which must never be
  compiled into something runnable.

### Safety classification

```ts
type SafetyClass = 'online-safe' | 'needs-recompress' | 'one-way' | 'refuse-by-default';

interface OperationSafety {
  readonly safety: SafetyClass;
  readonly reason: string;
}

function classifyOperation(operation: Operation): OperationSafety; // typeorm-timescaledb
```

- **`online-safe`** — applies without rewriting data or a notable lock, and is
  cleanly reversible (e.g. adding/removing a policy, a chunk-interval change, a
  rename).
- **`needs-recompress`** — not data-losing; applying changes the catalog at once
  and affects only future chunks, so existing compressed chunks keep the old
  layout until a separate decompress/recompress rewrites them (a columnstore
  segment-by/order-by change).
- **`one-way`** — safe to apply but not cleanly reversible; `down()` is a
  non-destructive notice rather than a true undo (hypertable conversion,
  enabling the columnstore, creating a continuous aggregate).
- **`refuse-by-default`** — destructive or data-losing; never applied without
  an explicit opt-in (e.g. shortening a retention threshold).

### Applying: `applyDirect`

```ts
function applyDirect(
  dataSource: DataSource,
  plan: Plan,
  options?: ApplyDirectOptions,
): Promise<ApplyDirectResult>;

interface ApplyDirectOptions {
  /** Converge forward (`'up'`, default) or revert (`'down'`). */
  readonly direction?: 'up' | 'down';
  /** Apply `refuse-by-default` steps too. Default `false` — throws before touching the DB if the
   * plan contains any. */
  readonly allowRefuseByDefault?: boolean;
  /** Run every statement in one transaction (default `true`). */
  readonly transaction?: boolean;
}

interface ApplyDirectResult {
  readonly direction: 'up' | 'down';
  readonly statements: readonly string[];
  readonly stepCount: number;
}
```

Applies a `Plan` straight to a live database, transactionally, through the same
compile path as every other emitter. The `refuse-by-default` gate checks the
plan's operations directly via `classifyOperation` (not a caller-supplied
`step.safety`), so a hand-built `Plan` cannot mislabel a dangerous operation to
slip past it.

### `check`: the CLI drift gate

```sh
npx typeorm-timescaledb check -d src/data-source.ts
```

Introspects the live database, diffs it against your `@Hypertable`
declarations (and the continuous aggregates your DataSource module exports as
`continuousAggregates`), prints a readable drift preview, and exits `2` if
there is drift — a plan step or a blocking advisory — and `1` if the command
itself failed. It is distinct from the `status` verb, which reports pending _TypeORM_
migrations rather than live-schema drift. See [CLI commands](#cli-commands)
below.

### `pushSchema` and `pullSchema`: the programmatic `push`/`pull`

- `pushSchema(dataSource, options?): Promise<PushResult>` — introspect, diff,
  and (only with `apply: true`) converge through `applyDirect`. **Previews by
  default**: without `apply` nothing is written. Options: `apply`,
  `allowDrops`, `allowRefused`, `continuousAggregateRecreate`,
  `continuousAggregates`. The result carries `plan`, `applied`, the
  `statements` that ran, and `heldBack` (steps not applied, each with a
  reason). `applied === false` covers "preview", "already converged" and "every
  step was held back"; `isEmptyPlan(plan)`, the advisories (above) and
  `heldBack` tell them apart, together with whether you passed `apply` (an empty
  plan returns the same result either way).
- `pullSchema(dataSource, options?): Promise<PullResult>` — read-only: reproduce
  the live database's TimescaleDB layer as a migration, ignoring your entity
  decorators entirely (for adopting a schema nobody modelled in code). Returns
  the introspected `ir`, the `plan`, the renderable `migration`, and
  `coverage` (`hypertablesFound`, `continuousAggregatesFound`,
  `operationsEmitted`, `skipped`, `complete`).
- `formatPullCoverage(coverage): string` — the human-readable coverage report
  the CLI prints.
- `PULL_BASE_DDL_CAVEAT: string` — the unconditional limit of `pull`: base
  relational DDL (tables, columns, indexes, constraints, …) is not reproduced,
  nor are a few facets introspection cannot see. The CLI prints it on every
  `pull`; `complete: true` is scoped by it.

### Plan linting: `lintPlan`

- `lintPlan(plan): LintFinding[]` — static analysis of a `Plan` with no
  database: plan-level interactions, lock characterisation, operations that
  apply only to future data, and application-compatibility hazards (a rename
  breaking running apps). Findings come back most-severe first. They **inform,
  never block** — refusal stays with the safety classification and
  `allowRefuseByDefault`.
- `formatLintFindings(findings): string` — the human-readable rendering.
- `ANALYZERS: readonly Analyzer[]` — the full rule set (codes `TSDB…`), exported
  so what is and is not checked is inspectable rather than assumed.
- Types: `LintFinding` (`code`, `severity`, `title`, `detail`, optional
  `remediation`, `object`, `step`), `LintSeverity`
  (`'error' | 'warning' | 'info'`), `Analyzer`.

### Recompressing existing chunks: `planRecompression`

A changed columnstore segment-by/order-by applies to newly compressed chunks
only. These rewrite chunks that were compressed under the old layout:

- `planRecompression(dataSource, table): Promise<RecompressionPlan>` — lists the
  stale compressed chunks. `precision: 'exact'` means the candidate list is
  exact (per-chunk settings were compared, or the table has no compressed
  chunks at all); `'unknown'` means the settings catalog could not be read, so every
  compressed chunk is listed as a candidate (with `imprecisionReason`) rather
  than reporting "nothing to do".
- `applyRecompression(dataSource, plan, { confirm: true, onProgress? }):
Promise<RecompressionResult>` — decompresses and recompresses each listed
  chunk. IO-heavy and potentially hours long, so `confirm: true` is required.
  A failed chunk is recorded in `failed` and the run continues.
- `formatRecompressionPlan(plan): string` — the human-readable plan.

### `assertSingleStatementFragment(fragment, role)`

The statement-stacking guard applied to the trusted raw SQL fragments that the
toolkit and gap-fill helpers wrap verbatim (their `aggExpr` / `aggregateExpr`
argument). It refuses a statement separator (`;`) or comment introducer (`--`,
`/*`) at top level — outside string literals, quoted identifiers, comments and
dollar-quoted blocks — an empty fragment, a fragment that ends inside an
unterminated string literal, quoted identifier, block comment or dollar-quoted
block (which would swallow whatever is composed after it), and a lone UTF-16
surrogate, throwing `TimescaleError` (`UNSAFE_FRAGMENT` / `INVALID_ARGUMENT`);
otherwise it returns the fragment unchanged.

It is **not a sanitizer**. Any other expression passes, including a subquery
over another table or a call to an arbitrary function: it stops a fragment from
ending the statement or commenting out the rest of it, and nothing more. A
fragment that passes is still trusted raw SQL and the caller's responsibility.
Build fragments with the aggregate helpers (`candlestickAggExpr`,
`statsAgg1DExpr`, …), never from user input. See [SECURITY.md](../SECURITY.md)
for which inputs the library validates and which it trusts.

`assertSafeFragment` is the deprecated former name of the same function
(`assertSafeFragment === assertSingleStatementFragment`). It is still exported
from both packages and will be removed in 1.0.

## Migration generation

- `generateTimescaleMigration(dataSource, options?)` — generates an in-memory,
  additive/desired-state TimescaleDB migration from initialized DataSource
  metadata. Pass `existing: await introspect(dataSource)` so `down` undoes only
  what `up` creates: objects already in the database are omitted from both
  directions, and each policy or continuous aggregate `up` creates is asserted
  absent (`if_not_exists => FALSE`, no `IF NOT EXISTS`), so `up` fails rather
  than skips one that appeared since (`ownership: 'asserted'`). Without it,
  `up` stays idempotent, and `down` cannot prove ownership, so it removes no
  policy and drops no continuous aggregate (it raises a `NOTICE` instead;
  `ownership: 'unproven'`). Hypertable and columnstore conversions are never
  reverted either way; dropping an aggregate discards its materialized rows.
- `planToMigration(plan, options?)` — turns a diff `Plan` (from
  `diffSchemaState`, see [Migration engine](#migration-engine) above) into the
  same `GeneratedMigration` shape, so the engine's diff output becomes a
  committable migration rather than only a `check` preview. `ownership`
  defaults to `'asserted'` (as above). `'unproven'` keeps policy statements
  idempotent and its `down` removes no policy or aggregate; it accepts only a
  plan that purely creates (`pull` uses it).
- `renderTimescaleMigration(migration)` — renders a generated migration as
  TypeORM migration TypeScript source.
- `renderTimescaleMigrationSql(migration, { section? })` — renders ONE direction
  (`'up'`, the default, or `'down'`) of a generated migration as a raw,
  reviewable `.sql` artifact (the `generate --output sql` emit target). One
  direction per artifact, so the file is safe to run end to end.
- `createTimescaleMigration(migration)` — creates a runnable TypeORM
  `MigrationInterface` object from an in-memory generated migration.
- `TimescaleSchemaBuilder` — a fluent, hand-authoring alternative to diffing:
  chain typed methods (`createHypertable`, `addRetentionPolicy`,
  `alterColumnstoreConfig`, …) and run the result inside an ordinary TypeORM
  migration via `up(queryRunner)` / `down(queryRunner)`, or call `.toPlan()` /
  `.build()` to inspect the safety-classified `Plan` or compiled SQL directly.
  It routes through the same compile path as every other emitter, so
  hand-authored SQL is byte-identical to the generated/diffed path.

```ts
type MigrationOwnership = 'asserted' | 'unproven';

interface GeneratedMigration {
  readonly name: string;
  readonly timestamp: number;
  readonly up: readonly string[];
  readonly down: readonly string[];
  /** What down may remove; stated in the rendered header. Absent means 'asserted'. */
  readonly ownership?: MigrationOwnership;
}

interface GenerateMigrationOptions {
  readonly name?: string;
  readonly timestamp?: number;
  /** `@ContinuousAggregate` classes to emit CAGG DDL for (0.4.0). See
   * [Continuous aggregates](#continuous-aggregates-040) above. */
  readonly continuousAggregates?: ReadonlyArray<abstract new (...args: never[]) => unknown>;
  /** The live TimescaleDB layer (`await introspect(dataSource)`). With it the
   * migration is 'asserted'; without it, 'unproven'. */
  readonly existing?: SchemaStateIR;
}

interface PlanMigrationOptions {
  readonly name?: string;
  readonly timestamp?: number;
  /** Default 'asserted'. 'unproven' accepts only a plan that purely creates. */
  readonly ownership?: MigrationOwnership;
}
```

### One migration for TypeORM's tables and the TimescaleDB layer (Unreleased)

- `generateComposedMigration(dataSource, options?)` — **async**. Returns ONE
  migration whose `up` creates TypeORM's tables first and then converts them
  (hypertables, policies, continuous aggregates). `down` runs in reverse order:
  the TimescaleDB inverses first, then TypeORM's own `down`. A hypertable or
  columnstore conversion is not undone — rolling back a migration that
  converted an EXISTING table leaves it a hypertable — but the policies and
  continuous aggregates it created are removed, and dropping an aggregate
  discards its materialized rows. Like `generate`, it asserts each one is
  absent when `up` runs.
  Both halves are diffs against the live database: on a fresh database that is
  the whole schema, on a later run only the change. TypeORM statements that
  target objects TimescaleDB owns — above all the time index
  `create_hypertable()` makes, which TypeORM proposes dropping on every run —
  are removed and listed in `filtered`, never silently. For a hypertable that
  already exists, that index's real name is read from the catalog, so a
  collision-suffixed `readings_time_idx1` is protected (#286).

  Converting an EXISTING ordinary table: the table must be empty, both where
  the migration is generated and where it is applied — hypertables are created
  with `migrate_data => FALSE`, which fails on a table that holds rows. Its
  indexes are the user's, so
  TypeORM's drops go through. The generator predicts whether
  `create_hypertable()` will create a time index (it skips its own when an
  index whose only key is the time column survives TypeORM's `up`) and under
  which name (`<table>_<time>_idx`, else `_idx1`, ...). A `down` statement that
  would recreate an ordinary index under that name, and so fail on rollback, is
  removed and listed in `filtered`.

  It refuses (throws `TimescaleError`, nothing generated) rather than return a
  migration that would mislead: drift this engine cannot express (a blocking
  `not-expressible` advisory); a step classified `refuse-by-default` (apply it
  deliberately with `push --apply --allow-refused`); an existing hypertable
  with two indexes of the auto-index shape that no entity declares; an index
  or `@Unique` constraint declared under an auto index's name when TypeORM's
  diff would change or collide with it; the auto indexes
  changing while it runs; a hypertable whose table neither exists nor is
  created by TypeORM's diff (typically `@Entity({ synchronize: false })`); an
  ordinary table to convert that already holds rows, or that is declaratively
  partitioned, `UNLOGGED` or temporary (`create_hypertable()` cannot convert
  those); a unique index,
  `UNIQUE` or `EXCLUDE` constraint (`@Exclusion`) TypeORM adds to an existing
  hypertable without every partitioning column; enabling the columnstore on a table
  that has an exclusion constraint (TimescaleDB does not support the two
  together); TypeORM dropping a
  hypertable's partitioning column or its `NOT NULL` in either direction (a
  type change of the time column is a drop and re-add: change it by hand); a table to convert, or create, whose unique indexes or `UNIQUE` / `PRIMARY KEY` constraints (those
  that exist after TypeORM's `up`) lack a partitioning column, which
  `create_hypertable()` rejects (a unique index keeps its original column
  names, so a key column renamed to the time column in the same migration does
  not count); a `renamedFrom` rename whose destination table already exists,
  or whose source name another entity still uses; a `renamedFrom` rename
  composed with any TypeORM change (TypeORM's statements run before the rename,
  so generate the rename on its own first); a table conversion whose `down` (which leaves the table a hypertable) would
  restore a `UNIQUE` index or a `UNIQUE` / `PRIMARY KEY` / `EXCLUDE` constraint
  under the name the new time index takes, or without every partitioning
  column, or would drop a partitioning column or its `NOT NULL` — TimescaleDB
  rejects each on a hypertable (make that change in a migration of its own
  first); and, in `mode: 'strict'`, any TypeORM statement that targets a
  TimescaleDB-owned object, or that it would remove from `down`. Reads the database; never writes to it.

- `renderComposedMigration(migration)` — renders it as TypeORM migration
  TypeScript, preserving bound parameters.
- `renderComposedMigrationSql(migration, { section? })` — renders one direction
  (`section: 'up' | 'down'`, default `'up'`) as a `.sql` file wrapped in
  `BEGIN`/`COMMIT`. Refuses if the SELECTED section has bound parameters (for
  example a TypeORM view), which a plain-SQL file cannot carry, or a statement
  that cannot run inside a transaction (`CREATE`/`DROP INDEX CONCURRENTLY`,
  `REINDEX ... CONCURRENTLY`, `VACUUM`, `CREATE`/`DROP DATABASE`); the other
  section is not checked. The TypeScript renderer does not fix the second
  case on its own: TypeORM wraps migrations in a transaction by default, so
  run such a statement outside the migration or set
  `migrationsTransactionMode: 'none'` on the DataSource.

```ts
interface ComposeOptions {
  readonly name?: string; // class-name prefix, default 'Timescale'
  readonly timestamp?: number; // 13-digit ms, default Date.now()
  readonly mode?: 'filter' | 'strict'; // default 'filter'
  readonly continuousAggregates?: ReadonlyArray<abstract new (...args: never[]) => unknown>;
  // default: the connection's search schema (current_schema()), then the
  // DataSource's `schema` option, then 'public'. When the driver exposes a
  // search schema, an override that disagrees with it is refused.
  readonly defaultSchema?: string;
}

interface ComposedMigration {
  readonly name: string;
  readonly timestamp: number;
  readonly up: readonly ComposedStatement[];
  readonly down: readonly ComposedStatement[];
  readonly filtered: readonly FilteredStatement[]; // what was removed, and why
  readonly advisories?: readonly PlanAdvisory[]; // non-blocking notes only
}

interface ComposedStatement {
  readonly sql: string;
  readonly parameters?: readonly unknown[];
}
```

## CLI commands

The CLI is exposed through the package binary. It supports:

- `generate` — write a new additive/desired-state migration file from your
  `@Hypertable` entities (`--output ts|sql`, default `ts`). It reads the live
  database and omits what already exists, so `down` never removes an object
  `up` did not create. `--output sql` writes `{timestamp}-{name}.sql` (up) and
  `{timestamp}-{name}.sql.down` (rollback). It never overwrites an existing
  migration file; `pull` (and `mix --apply`) follow the same rules.
  - `--with-typeorm` — write ONE migration holding TypeORM's own schema diff
    (tables, columns, indexes) followed by the TimescaleDB layer, through
    [`generateComposedMigration`](#migration-engine). Unlike plain `generate`
    it reads the live database, so a later run contains only the change; a run
    with no change in either half writes nothing. Every TypeORM statement it
    removes (for example the `DROP INDEX` of the time index
    `create_hypertable()` makes) is printed with its reason. A statement that
    cannot run in a transaction (`CREATE INDEX CONCURRENTLY`) is reported in
    `.ts` output, with the `migrationsTransactionMode: 'none'` setting it needs;
    `--output sql` refuses it instead, because each `.sql` file is wrapped in
    `BEGIN`/`COMMIT` — no DataSource setting changes that. With
    `--output sql` it writes `{timestamp}-{name}.sql` (up) and
    `{timestamp}-{name}.sql.down` (rollback) — one direction per file, because a
    plain SQL runner would run a down section straight after up, and a rollback
    name that does not end in `.sql`, so a `migrations/*.sql` deploy loop never
    runs it (apply it explicitly, e.g. `psql -v ON_ERROR_STOP=1 -f …sql.down`). It never
    overwrites an existing migration file. `--output sql` refuses, writing
    nothing, on two kinds of statement: one carrying bound parameters (a
    `@ViewEntity`; use `--output ts`) and one that cannot run in a transaction
    (above). Also settable as
    `"withTypeorm": true` in `timescaledb.config.json`.
  - `--strict` (with `--with-typeorm` only) — refuse, instead of removing, a
    TypeORM statement that targets a TimescaleDB-owned object
    (`mode: 'strict'`).
- `run` — apply pending migrations through TypeORM's
  `DataSource.runMigrations()`.
- `revert` — revert the most recently applied migration.
- `status` — report whether any _TypeORM_ migrations are pending (a tracking
  question, not a live-schema comparison). Exits `2` when some are pending and
  `0` when all are applied, so it can gate CI like `check`.
- `check` — the migration-engine drift gate: introspect the live database,
  diff it against your `@Hypertable` declarations, print the drift, and exit
  `2` if any is found (a plan step or a blocking advisory). See
  [Migration engine](#migration-engine) above. `--cagg-recreate plan` also
  shows the recreate step a drifted aggregate would need.
  `status` and `check` answer different questions and are not interchangeable:
  a database can have zero pending TypeORM migrations and still have drifted
  from your entities (or vice versa, mid-rollout).
- `push` — converge the live database to your entities through
  [`pushSchema`](#pushschema-and-pullschema-the-programmatic-pushpull).
  **Previews by default**; `--apply` runs it. `--allow-drops` also applies the
  reversible policy removals; `--allow-refused` also applies steps classified
  `refuse-by-default`; `--cagg-recreate advise|plan|apply` controls a drifted
  continuous aggregate (`apply` needs `--allow-refused` too, and discards the
  aggregate's materialized rows).
- `pull` — read-only: reproduce the live database's TimescaleDB layer as a
  migration in `--outDir` (`-n`, `--output ts|sql` as for `generate`), and
  print what could not be reproduced.
- `mix` — `pull` then `push`: first a snapshot of the live database's
  reproducible TimescaleDB layer (everything `pull` would reproduce, whether or
  not your code declares it), then the normal desired-state `push` comparison.
  Preview by default; with `--apply` it converges the push half and writes the
  pulled migration. Accepts `push`'s flags.

Exit codes: `0` success / nothing to do; `1` the command itself failed (bad
arguments, the DataSource module failed to load, a database error); `2` the
command ran but the schema is not converged — `check` found drift; `push`
previewed drift, held a step back, left a blocking advisory, or applied a
`needs-recompress` columnstore change — always, without inspecting chunks,
because already-compressed chunks keep the old layout until rewritten and a
later `check` looks clean either way; `planRecompression` tells you whether any
chunk actually needs it; `pull`'s reproduction is partial; or
`mix` needs attention. `-h`/`--help` prints the full
option list.

For TypeScript DataSource files, run the CLI through a TypeScript loader. For
compiled JavaScript DataSources, call the package binary directly.

The CLI is intentionally not re-exported as part of the root importable library
surface.

## NestJS API

Import NestJS helpers from:

```ts
import { TimescaleModule } from 'typeorm-timescaledb/nestjs';
```

- `TimescaleModule.forRoot(options)` registers a DataSource-scoped Timescale
  context. It is global by default (`global: true`); `global: false` scopes it to
  the importing module, where `forFeature` cannot reach it. `continuousAggregates`
  adds `@ContinuousAggregate` classes to the boot-time drift check.
- `TimescaleModule.forRootAsync(options)` is the async form. `name` and `global`
  go on these options, not in the `useFactory` result (a disagreeing factory
  result is rejected at startup). A factory resolving `undefined` registers a
  no-op context.
- `TimescaleModule.forFeature(entities, name?)` registers one
  `TimescaleRepository` provider per `@Hypertable` entity class. Over a no-op
  context each provider resolves `undefined` (inject it `@Optional()`).
- `InjectTimescaleRepository(entity, name?)` injects a Timescale repository.
- `InjectTimescaleContext(name?)` injects the DataSource-scoped Timescale context.
- `getTimescaleRepositoryToken(entity, name?)` returns a repository provider token.
- `getTimescaleContextToken(name?)` returns a context provider token.
- `DEFAULT_TIMESCALE_NAME` is the default provider namespace.

## Core metadata and query types

The root package re-exports the main metadata/config types from
`@blueprime/timescaledb-core`:

- `HypertableOptions`
- `ColumnstoreOptions`
- `RetentionOptions`
- `SpacePartitionOptions`
- `TimescaleEntityMetadata`
- `DriftItem`
- `StatsMethod`
- `TimeWeightMethod`
- `IntegralUnit`
- `CreateContinuousAggregateInput`
- `ContinuousAggregateColumn`
- `ContinuousAggregateFn`
- `ContinuousAggregatePolicyInput`

Plus the TypeORM-package-level continuous-aggregate metadata types
`ContinuousAggregateMeta`, `CaggAggregate`, and `CaggRefreshPolicy` (the latter
also public as `RefreshPolicyOptions`, see
[Decorators and metadata helpers](#continuous-aggregate-decorators-040) above).

The migration engine's own types — `SchemaStateIR`, `Plan`, `PlanStep`,
`PlanAdvisory`, `DiffOptions`, `CompiledPlan`, `SafetyClass`, `OperationSafety`
and `Operation` — are re-exported from `typeorm-timescaledb`, so the documented
introspect → diff → classify → compile → lint workflow can be written in typed
code without a second dependency. `Operation`'s per-kind variants and the
low-level SQL builders remain core-only;
see [Migration engine](#migration-engine) above.

## Validation and errors

- `parseHypertableOptions(input)` parses and validates raw hypertable options.
- `validateHypertableMetadata(metadata, entityName?)` validates stored metadata.
- `TimescaleError` is the package-specific error class.
- `TimescaleErrorCode` classifies validation, migration generation, runtime,
  query-layer, and schema assertion failures.
- The composed migration generator (`generateComposedMigration`, and the
  `composeMigration`, `filterTypeormDiff` and `renderComposedMigrationSql` it
  uses) refuses with `TimescaleErrorCode.MIGRATION_REFUSED`
  (`TSDB_MIGRATION_REFUSED`) and names the check in `error.context.guard`; an
  auto index changing while it runs throws
  `TimescaleErrorCode.CONCURRENT_SCHEMA_CHANGE`. `INVALID_ARGUMENT` is kept for
  arguments that are invalid in themselves (and, for now, for a catalog read of
  continuous aggregates that fails outright, which is a database failure rather
  than a refusal).
- The desired-state generator (`generateTimescaleMigration`) refuses the same
  way when `existing` shows a database its declarations cannot be migrated
  onto: `MIGRATION_REFUSED` with `context.guard` `time-dimension-changed` (an
  existing hypertable partitioned on another time column — the same guard the
  composed generator uses), `time-dimension-unreadable`, or
  `cagg-source-changed` (a same-named continuous aggregate over another source,
  or hierarchical where the declaration is not, or the reverse). When the
  migration needs the connection's search schema — always for the composed
  generator; for the desired-state generator only for an entity with no schema
  of its own and no DataSource `schema` option — a NULL search schema is refused
  as `no-usable-search-schema`; when a hypertable is placed by it, one that is
  not a plain identifier (for example `"tenant.v2"`) is refused as
  `unrepresentable-search-schema`.
- `check` and `push` still report drift they cannot plan as
  `INVALID_ARGUMENT`: they are not generating a migration, and a caller of
  either already treats that error as "this database cannot be planned". The
  errors `diffSchemaState` raises because of the live database (a rename onto
  an existing hypertable, a changed time dimension, space-partition drift, a
  live threshold or chunk interval the builders cannot express, a hierarchical
  continuous aggregate whose source is declared nowhere) carry
  `error.context.liveConflict`, so they can be told apart from a bad argument.

## What is not part of this API

The current public API does not include automatic destructive migrations
(dropping a hypertable or disabling a columnstore is never emitted, even by the
migration engine's `allowDrops`/`allowRefuseByDefault` opt-ins), `@RollupColumn`
ergonomic sugar for hierarchical continuous-aggregate rollups (expressible
today via `@AggregateColumn`, see [Continuous aggregates](#continuous-aggregates-040)
above), in-place reconciliation of space (hash) dimensions or an automatic
non-destructive change to a continuous aggregate's definition (a drifted
definition is detected, but converging it is an opt-in DROP + CREATE — see
[Continuous aggregates](#continuous-aggregates-040) above), experimental toolkit aggregates
(`gauge_agg`, `freq_agg`, `compact_state_agg`), or stable Toolkit aggregates not
listed above.

`@blueprime/cross-store` (validated cross-**database** `@Resolve` references) is
a separate, independently versioned package — see the root
[README](../README.md#packages) — not part of this API surface.

For unsupported live schema changes, write explicit TypeORM migrations and review
the generated SQL before applying it.
