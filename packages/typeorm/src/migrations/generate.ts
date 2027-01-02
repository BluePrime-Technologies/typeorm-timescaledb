import type { DataSource, MigrationInterface, QueryRunner } from 'typeorm';
import { resolveContinuousAggregates } from '../runtime/cagg-resolve.js';
import {
  classifyOperation,
  compileOperation,
  compileOperations,
  TimescaleError,
  TimescaleErrorCode,
  unprovenOwnershipNotice,
  validateHypertableMetadata,
  type Operation,
  type Plan,
  type SchemaStateIR,
} from '@blueprime/timescaledb-core';
import {
  getTimescaleMetadata,
  hasTimescaleMetadata,
  assertTypeOrmPrimaryKeyIncludesPartitioning,
} from '../decorators/index.js';
import { sectionOf, type RenderSqlOptions } from './compose.js';
import { refusal, refusalForLiveConflict } from './refusal.js';
import { assertNoRefusedSteps } from './compose-guards.js';
import { propertyToColumn } from '../runtime/column-map.js';
import { generationDefaultSchema } from '../runtime/default-schema.js';

type Ctor = abstract new (...args: never[]) => unknown;

/** A reversible TimescaleDB migration generated from `@Hypertable` metadata. */
export interface GeneratedMigration {
  /** TypeORM migration class name, e.g. `Timescale1700000000000`. */
  readonly name: string;
  /** Timestamp embedded in the name — also TypeORM's ordering key. */
  readonly timestamp: number;
  /** Atomic `up` statements, in apply order. */
  readonly up: readonly string[];
  /**
   * Atomic `down` statements, in apply order. Conversions (hypertable, columnstore) are never
   * reverted. Which policies and continuous aggregates `down` removes depends on
   * {@link GeneratedMigration.ownership}.
   */
  readonly down: readonly string[];
  /**
   * What `down` may remove, stated in the rendered header (#298). Absent means `'asserted'`.
   *
   * - `'asserted'` — `up` creates each policy and continuous aggregate only after asserting it is
   *   absent (`if_not_exists => FALSE`, no `IF NOT EXISTS`): it FAILS rather than skips one that
   *   exists when it runs. So everything `down` removes is provably this migration's.
   * - `'unproven'` — `up` is idempotent and skips what exists, so `down` removes no policy and drops
   *   no continuous aggregate (it raises a NOTICE for each instead).
   */
  readonly ownership?: MigrationOwnership;
}

/** See {@link GeneratedMigration.ownership}. */
export type MigrationOwnership = 'asserted' | 'unproven';

export interface GenerateMigrationOptions {
  /** Class-name prefix (must be a valid identifier). Default `'Timescale'`. */
  readonly name?: string;
  /** Override the timestamp (for reproducible output / tests). Default `Date.now()`. */
  readonly timestamp?: number;
  /**
   * `@ContinuousAggregate` classes to emit CAGG DDL for, after the hypertables. They are
   * NOT TypeORM entities (a CAGG is a view, not a table), so they can't be discovered
   * from `entityMetadatas` — pass them explicitly. Each CAGG's `source` must be a
   * `@Hypertable` entity registered on the DataSource.
   */
  readonly continuousAggregates?: ReadonlyArray<Ctor>;
  /**
   * The database's current TimescaleDB layer (from `introspect()`), so `down` only undoes what
   * `up` actually creates.
   *
   * With it (`ownership: 'asserted'`), objects that already exist are omitted from BOTH
   * directions, and each policy or aggregate `up` does create is created only after asserting it is
   * absent — so if one appears between generating and applying (another environment, a concurrent
   * deploy, an unrelated view of the same name), `up` fails instead of skipping it, and `down`
   * never removes something that already existed when `up` ran. `down` identifies those objects by
   * name, so an object replaced under the same name after `up` ran is removed too.
   *
   * A hypertable already in the database must be partitioned on the declared time column;
   * otherwise generation is refused, since its policies would act on the wrong timestamp.
   * `null` or a value without `hypertables` and `continuousAggregates` arrays is rejected
   * (`INVALID_ARGUMENT`) rather than treated as an empty database.
   *
   * Without it (`ownership: 'unproven'`), every `up` statement is idempotent (`IF NOT EXISTS` /
   * `if_not_exists`) and skips what exists, so an unconditional `down` would drop an aggregate or
   * remove a policy the migration never created (#298): `down` declines (a `RAISE NOTICE`) instead.
   * The CLI's `generate` always passes it.
   */
  readonly existing?: SchemaStateIR;
}

const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Resolve and validate a migration class name + ordering timestamp, shared by every generator
 * ({@link generateTimescaleMigration} desired-state, {@link planToMigration} diff-based). The prefix
 * must be a valid identifier; the timestamp must be a 13-digit millisecond integer because TypeORM's
 * executor derives ordering from `parseInt(className.slice(-13))` and rejects non-numeric tails.
 */
/**
 * Exported for the composer (M4.5 slice 3), which must resolve the name/timestamp PAIR the same way
 * every other generator here does — the 13-digit suffix in the class name is TypeORM's ordering key,
 * so a timestamp that does not reach the name has no effect on ordering.
 */
export function resolveMigrationName(
  base: string,
  timestampOpt?: number,
): { readonly name: string; readonly timestamp: number } {
  if (!VALID_NAME.test(base)) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `migration name prefix must be a valid identifier, got: ${base}`,
      { name: base },
    );
  }
  const timestamp = timestampOpt ?? Date.now();
  if (
    !Number.isInteger(timestamp) ||
    timestamp < 1_000_000_000_000 ||
    timestamp > 9_999_999_999_999
  ) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `timestamp must be a 13-digit millisecond integer (TypeORM parses the last 13 chars of the migration name as its ordering key), got: ${String(timestamp)}`,
      { timestamp },
    );
  }
  return { name: `${base}${timestamp}`, timestamp };
}

/**
 * Generate a TimescaleDB migration from the `@Hypertable` entities registered on a
 * DataSource. For each hypertable entity it emits, in order:
 *   1. `create_hypertable` (+ `add_dimension` for a space partition),
 *   2. columnstore enable (+ `add_columnstore_policy`) if `columnstore` is set,
 *   3. `add_retention_policy` if `retention` is set,
 * then each declared continuous aggregate and its refresh policy.
 *
 * **Retention is refused.** Step 3 is classified `refuse-by-default` — with no policy every chunk
 * is kept, so adding one shortens retention from infinite (#324) — and a committed migration cannot
 * carry an opt-in, so a migration that would add a retention policy throws `MIGRATION_REFUSED`
 * (guard `refused-step`) instead, so step 3 never appears in a generated migration. A table whose
 * policy {@link GenerateMigrationOptions.existing} already lists emits nothing for it, and is fine.
 * Adopt a retention policy with `push --apply --allow-refused`, or a hand-written migration.
 *
 * **The `down` contract.** `down` undoes, in reverse order, only what `up` provably created:
 *   - hypertable and columnstore conversions are never reverted (that would drop or decompress
 *     data) — `down` emits a `RAISE NOTICE` instead;
 *   - with {@link GenerateMigrationOptions.existing}, objects already in the database are omitted
 *     from both directions, and `up` asserts each policy and aggregate it creates is still absent
 *     (failing, not skipping, if it is not), so `down` removes exactly those and nothing that
 *     pre-existed;
 *   - without it, `up` is idempotent and may skip an object that already exists, so `down` cannot
 *     prove ownership and declines (a `RAISE NOTICE`) to remove any policy or drop any continuous
 *     aggregate.
 *
 * `down` is **destructive** where it drops a continuous aggregate `up` created: the materialized
 * rows go with it, including any whose source chunks a retention policy has since dropped (those
 * cannot be recomputed).
 *
 * Ownership is proven at `up` time and identified by **name** at `down` time, like every TypeORM
 * migration's `down` (TypeORM's own `DROP TABLE` works the same way). If, between applying and
 * reverting, someone drops an object this migration created and puts a different one under the same
 * name, reverting removes the replacement. Revert only against the schema the migration left.
 *
 * Entities are processed in a deterministic order (by table name) so regenerating
 * an unchanged schema yields identical SQL. This is migration-driven: the output is
 * a reviewable artifact you commit; nothing is applied here and `synchronize` is
 * never used.
 *
 * The DataSource must be **initialized** (`await dataSource.initialize()`) before
 * calling this — entity metadata is read via `entityMetadatas`, which is empty until
 * then. Generating from an uninitialized DataSource throws rather than silently
 * producing a no-op migration.
 *
 * Schema: an entity without an explicit schema (`@Entity({ schema })` or
 * `DataSource` `schema` option) is targeted in the schema TypeORM itself creates it
 * in — the generating connection's search schema (`public` unless `search_path` says
 * otherwise). The emitted DDL is always schema-qualified, so it does not depend on the
 * `search_path` of whoever later runs it; generate from a connection whose search
 * schema matches the one the migration will run against, or set `schema` explicitly.
 *
 * @throws {TimescaleError} `MIGRATION_REFUSED` when `existing` shows a database the declarations
 *   cannot be migrated onto, with a stable `context.guard`: `time-dimension-changed` (an existing
 *   hypertable partitioned on another time column), `time-dimension-unreadable` (its time dimension
 *   cannot be read), `cagg-source-changed` (a same-named continuous aggregate over another source,
 *   or one hierarchical where the declaration is not, or the reverse), `no-usable-search-schema`
 *   (the connection's `current_schema()` is NULL and an entity has no schema),
 *   `unrepresentable-search-schema` (that search schema is not a plain identifier). `INVALID_ARGUMENT` for an
 *   invalid argument: an uninitialized DataSource, a bad `name`/`timestamp`, or an `existing` that
 *   is not a `SchemaStateIR`. Invalid declarations throw their own codes (`NO_TIME_COLUMN`,
 *   `INVALID_HYPERTABLE_CONFIG`, ...).
 */
export function generateTimescaleMigration(
  dataSource: DataSource,
  options: GenerateMigrationOptions = {},
): GeneratedMigration {
  try {
    return generateFromDecorators(dataSource, options);
  } catch (error) {
    // A connection with no usable search schema is a conflict with the database, not a bad
    // argument (see `connectionSearchSchema`): refused as `no-usable-search-schema`, as the
    // composed generator refuses it.
    throw refusalForLiveConflict(error);
  }
}

function generateFromDecorators(
  dataSource: DataSource,
  options: GenerateMigrationOptions,
): GeneratedMigration {
  const { name, timestamp } = resolveMigrationName(options.name ?? 'Timescale', options.timestamp);

  // entityMetadatas is empty until initialize() builds it; fail loudly rather than
  // silently emitting an empty migration when configured hypertables exist.
  if (!dataSource.isInitialized) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      'DataSource must be initialized (await dataSource.initialize()) before generating a migration — entityMetadatas is empty otherwise',
    );
  }

  const hypertables = dataSource.entityMetadatas
    .filter((em) => typeof em.target === 'function' && hasTimescaleMetadata(em.target as Ctor))
    .sort((a, b) => a.tableName.localeCompare(b.tableName));

  const up: string[] = [];
  const down: string[] = [];

  const existing = options.existing;
  // A nullable introspection result (`existing: null`) must not become "an empty database" — that
  // would claim ownership of everything without having looked (#298).
  if (existing !== undefined) assertSchemaSnapshot(existing);
  const existingTables = new Map(existing?.hypertables.map((h) => [h.table, h]));
  const existingViews = new Map(existing?.continuousAggregates.map((c) => [c.viewName, c]));
  /**
   * With the live state, `up` asserts what it creates is absent (`ifNotExists: false`), so `down`
   * may run its inverse. Without it, `up` stays idempotent and may skip an existing object, so
   * `down` is a notice — removing what `up` skipped is the #298 bug.
   */
  const asserted = existing !== undefined;
  const ownedDown = (own: readonly string[], what: string, ident: string): readonly string[] =>
    asserted ? own : [unprovenOwnershipNotice(what, ident)];
  // Every hypertable operation, so a step classified refuse-by-default is refused once, listing all
  // of them, before anything is returned (#324).
  const planned: Operation[] = [];

  for (const em of hypertables) {
    const meta = getTimescaleMetadata(em.target as Ctor);
    // Unreachable (filtered above), but keeps the type honest.
    if (!meta) continue;
    validateHypertableMetadata(meta, em.tableName);

    const timeColumn = meta.timeColumn ?? meta.options.timeColumn;
    if (timeColumn === undefined) {
      // validateHypertableMetadata already guarantees this; narrow for the type system.
      throw new TimescaleError(
        TimescaleErrorCode.NO_TIME_COLUMN,
        `${em.tableName} has no time column`,
        { table: em.tableName },
      );
    }

    // Decorators capture the entity PROPERTY name; the DDL must reference the physical
    // column. Map property -> databaseName so `@Column({ name })` overrides resolve
    // correctly (falls back to the name as-is when no column metadata is present).
    const toDb = propertyToColumn(em.columns, em.tableName);

    // A schema-less entity is created by TypeORM in the connection's SEARCH schema, so target that,
    // not an assumed `public` (#289). The SQL builder pins a bare name to `public`, so for a
    // `public` search schema this renders exactly what the bare name always did.
    const table = `${em.schema ?? generationDefaultSchema(dataSource)}.${em.tableName}`;
    // The catalog key `introspect()` reports, for the ownership lookup — the same schema-qualified
    // name, so a non-public search schema is matched rather than looked up under `public`.
    const catalogKey = table;
    const current = existingTables.get(catalogKey);
    const space = meta.options.spacePartition;
    // An existing hypertable partitioned on another column is not this declaration: attaching the
    // declared retention/columnstore policy to it would expire or compress chunks by the wrong time.
    const liveTime = current?.dimensions.find((d) => d.kind === 'time');
    if (current !== undefined && liveTime === undefined) {
      // No readable time dimension (none reported, or only a space one): its partitioning cannot be
      // proven to match, so policies are not attached on trust.
      throw refusal(
        'time-dimension-unreadable',
        `${catalogKey} is already a hypertable, but its time dimension could not be read, so it ` +
          `cannot be shown to be partitioned on the declared "${toDb(timeColumn)}". Re-introspect, ` +
          'or check timescaledb_information.dimensions for the table.',
        { table: catalogKey, declaredTimeColumn: toDb(timeColumn) },
      );
    }
    if (liveTime !== undefined && liveTime.column !== toDb(timeColumn)) {
      // The same conflict the drift diff tags `liveConflict: 'time-dimension-changed'` (and the
      // composed generator refuses under that guard), so it carries the same guard here.
      throw refusal(
        'time-dimension-changed',
        `${catalogKey} is already a hypertable partitioned on "${liveTime.column}", but ` +
          `@Hypertable declares time column "${toDb(timeColumn)}". Policies would act on the wrong ` +
          'timestamp; migrate the table to the declared partitioning in a migration of its own first.',
        {
          table: catalogKey,
          liveTimeColumn: liveTime.column,
          declaredTimeColumn: toDb(timeColumn),
        },
      );
    }
    // Catch a plain TypeORM @PrimaryColumn key that omits a partitioning column at codegen time,
    // not at migration-run time with a raw Postgres error. Compared as PHYSICAL columns (#299).
    assertTypeOrmPrimaryKeyIncludesPartitioning(em, [
      toDb(timeColumn),
      ...(space ? [toDb(space.column)] : []),
    ]);
    // Build the per-hypertable operation IR (M4.1), then compile it through the single SQL
    // choke point. Ordering + up/down assembly stay HERE (not in the compile core).
    // Each operation paired with whether `down` may run its inverse (see `ownedDown`).
    const operations: { op: Operation; what?: string }[] = [];
    // Already a hypertable: `up` would skip it, and its `down` is a notice anyway — unless it lacks
    // the declared space dimension, which `add_dimension` (inside the same operation) still adds.
    const missingSpace =
      space !== undefined &&
      current !== undefined &&
      !current.dimensions.some((d) => d.kind === 'space' && d.column === toDb(space.column));
    if (current === undefined || missingSpace) {
      operations.push({
        op: {
          kind: 'createHypertable',
          table,
          timeColumn: toDb(timeColumn),
          ...(meta.options.chunkInterval !== undefined && {
            chunkInterval: meta.options.chunkInterval,
          }),
          ...(space !== undefined && {
            spacePartition: { column: toDb(space.column), partitions: space.partitions },
          }),
        },
      });
    }

    const columnstore = meta.options.columnstore;
    // With a policy threshold, the policy is what `up` creates and `down` removes; without one,
    // `up` only enables the columnstore (never reverted). Either way, skip it when the database
    // already has that object.
    const columnstoreExists =
      columnstore?.compressAfter !== undefined
        ? current?.compressionPolicy !== undefined
        : current?.columnstore !== undefined;
    if (
      columnstore?.compressAfter !== undefined &&
      !columnstoreExists &&
      current?.columnstore !== undefined
    ) {
      // Columnstore already enabled, policy missing: add ONLY the policy. Re-asserting
      // `ALTER TABLE ... SET (segmentby/orderby)` would overwrite the live configuration, and
      // `down` (which never reverts a conversion) would leave it overwritten.
      operations.push({
        what: 'the columnstore policy on',
        op: {
          kind: 'addCompressionPolicy',
          table,
          after: columnstore.compressAfter,
          ...(asserted && { ifNotExists: false }),
        },
      });
    } else if (columnstore && !columnstoreExists) {
      operations.push({
        ...(columnstore.compressAfter !== undefined && { what: 'the columnstore policy on' }),
        op: {
          kind: 'addColumnstorePolicy',
          ...(asserted && { ifNotExists: false }),
          table,
          ...(columnstore.segmentBy !== undefined && {
            segmentBy: columnstore.segmentBy.map(toDb),
          }),
          ...(columnstore.orderBy !== undefined && {
            orderBy: columnstore.orderBy.map((o) => ({
              column: toDb(o.column),
              direction: o.direction,
            })),
          }),
          ...(columnstore.compressAfter !== undefined && {
            after: columnstore.compressAfter,
          }),
        },
      });
    }

    if (meta.options.retention && current?.retentionPolicy === undefined) {
      operations.push({
        what: 'the retention policy on',
        op: {
          kind: 'addRetentionPolicy',
          table,
          dropAfter: meta.options.retention.dropAfter,
          ...(asserted && { ifNotExists: false }),
        },
      });
    }

    planned.push(...operations.map((o) => o.op));
    const statements = compileOperations(operations.map((o) => o.op)).map((st, i) => {
      const what = operations[i]!.what;
      return what === undefined ? st : { ...st, down: ownedDown(st.down, what, catalogKey) };
    });
    for (const st of statements) up.push(...st.up);
    // Reverse builder order so the most-recently-applied change is undone first.
    for (const st of [...statements].reverse()) down.push(...st.down);
  }

  // A committed migration must not carry a step that needs an explicit opt-in to run — the same
  // refusal, with the same guard, as `generate --with-typeorm`. Today that is adding a retention
  // policy: no policy means infinite retention, so adding one is a shortening (#324).
  assertNoRefusedSteps({
    advisories: [],
    steps: planned.map((operation) => ({ operation, ...classifyOperation(operation) })),
  });

  // Continuous aggregates, after the hypertables (a CAGG needs its source to exist).
  // Their `up` is appended after the hypertable `up`; their `down` is prepended before it.
  const caggUp: string[] = [];
  const caggDown: string[] = [];
  // Order the CAGGs so a hierarchical parent (whose source is another CAGG in this set) is
  // created AFTER its child. Independent CAGGs keep a deterministic view-name order. The
  // per-CAGG `down` is `unshift`ed below, so this ordering also drops parents before children.
  for (const resolved of resolveContinuousAggregates(
    dataSource,
    options.continuousAggregates ?? [],
  )) {
    const meta = resolved.meta;
    const view = resolved.qualifiedView;
    const currentView = existingViews.get(view);
    // A same-named aggregate over something else is not this declaration: skipping its CREATE and
    // attaching a refresh policy would schedule work on an unrelated aggregate.
    if (
      currentView !== undefined &&
      (currentView.source !== resolved.qualifiedSource ||
        currentView.hierarchical !== resolved.hierarchical)
    ) {
      throw refusal(
        'cagg-source-changed',
        `continuous aggregate ${view} already exists over ${currentView.source}` +
          `${currentView.hierarchical ? ' (hierarchical)' : ''}, but @ContinuousAggregate declares it ` +
          `over ${resolved.qualifiedSource}${resolved.hierarchical ? ' (hierarchical)' : ''}. Rename ` +
          `one of them, or drop the existing aggregate in a migration of its own first.`,
        {
          view,
          existingSource: currentView.source,
          declaredSource: resolved.qualifiedSource,
          existingHierarchical: currentView.hierarchical,
          declaredHierarchical: resolved.hierarchical,
        },
      );
    }
    // Per-CAGG down: DROP the view (reversed relative to `up`), but only a view `up` provably
    // creates — `CREATE ... IF NOT EXISTS` skips one that exists, and dropping it would destroy an
    // aggregate (and its materialized data) this migration never made. A refresh policy, if any,
    // is removed BEFORE the DROP (true reverse of "create then add policy").
    const caggThisDown: string[] = [];
    if (currentView === undefined) {
      const stmt = compileOperation({
        kind: 'createContinuousAggregate',
        ...resolved.create,
        ...(asserted && { ifNotExists: false }),
      });
      caggUp.push(...stmt.up);
      caggThisDown.push(...ownedDown(stmt.down, 'continuous aggregate', view));
    }

    if (meta.refresh && currentView?.refresh === undefined) {
      // Always pass schedule_interval (default = the bucket width): TimescaleDB 2.18, our
      // supported floor, has no `add_continuous_aggregate_policy` overload that omits it.
      const policy = compileOperation({
        kind: 'addContinuousAggregatePolicy',
        ...resolved.refresh!,
        ...(asserted && { ifNotExists: false }),
      });
      caggUp.push(...policy.up); // add policy AFTER the CREATE MATERIALIZED VIEW
      // remove policy BEFORE the DROP
      caggThisDown.unshift(
        ...ownedDown(policy.down, 'the refresh policy on continuous aggregate', view),
      );
    }

    // Prepend each CAGG's down block so the overall CAGG teardown is the exact reverse of
    // creation order (the CAGG created last is dropped first) while keeping remove-policy
    // before DROP within each. Matters once CAGGs can depend on each other (hierarchical).
    caggDown.unshift(...caggThisDown);
  }
  up.push(...caggUp);
  down.unshift(...caggDown);

  return { name, timestamp, up, down, ownership: asserted ? 'asserted' : 'unproven' };
}

/**
 * Refuse anything that is not a usable {@link SchemaStateIR}, down to each entry. A malformed
 * snapshot (`null`, missing arrays, an entry without its key) would otherwise read as "nothing
 * exists yet" and yield a rollback that claims ownership of objects it never looked for (#298).
 */
function assertSchemaSnapshot(existing: unknown): asserts existing is SchemaStateIR {
  const fail = (detail: string): never => {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      'existing must be the SchemaStateIR introspect() returns ({ hypertables, continuousAggregates }), ' +
        `or omitted for an ownership-unproven migration; ${detail}`,
    );
  };
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v.length > 0;
  if (!isObject(existing)) fail(`got: ${existing === null ? 'null' : typeof existing}`);
  const snap = existing as Record<string, unknown>;
  if (!Array.isArray(snap.hypertables) || !Array.isArray(snap.continuousAggregates)) {
    fail('hypertables and continuousAggregates must both be arrays');
  }
  // Indexed loops, not forEach: forEach skips the holes of a sparse array, which would let an
  // `Array(1)` through validation and then break map construction.
  const hypertables = snap.hypertables as unknown[];
  for (let i = 0; i < hypertables.length; i++) {
    const h = hypertables[i];
    if (!isObject(h) || !nonEmpty(h.table) || !Array.isArray(h.dimensions)) {
      fail(`hypertables[${i}] needs a table name and a dimensions array`);
    }
    const dims = (h as { dimensions: unknown[] }).dimensions;
    for (let j = 0; j < dims.length; j++) {
      const d = dims[j];
      if (!isObject(d) || !nonEmpty(d.column) || (d.kind !== 'time' && d.kind !== 'space')) {
        fail(`hypertables[${i}].dimensions[${j}] needs a column and a kind of 'time' or 'space'`);
      }
    }
  }
  const aggregates = snap.continuousAggregates as unknown[];
  for (let i = 0; i < aggregates.length; i++) {
    const c = aggregates[i];
    if (
      !isObject(c) ||
      !nonEmpty(c.viewName) ||
      !nonEmpty(c.source) ||
      typeof c.hierarchical !== 'boolean' ||
      typeof c.materializedOnly !== 'boolean' ||
      typeof c.definition !== 'string'
    ) {
      fail(
        `continuousAggregates[${i}] needs viewName, source, definition and the hierarchical and ` +
          'materializedOnly booleans',
      );
    }
  }
}

/** Options for {@link planToMigration} — just the name/timestamp knobs (no CAGG discovery: a diff
 * {@link Plan} already carries every operation, including CAGGs, so nothing is discovered here). */
export interface PlanMigrationOptions {
  /** Class-name prefix (must be a valid identifier). Default `'Timescale'`. */
  readonly name?: string;
  /** Override the timestamp (for reproducible output / tests). Default `Date.now()`. */
  readonly timestamp?: number;
  /**
   * What `down` may remove — see {@link GeneratedMigration.ownership}. Default `'asserted'`: a plan
   * diffed against the database it will run on creates only what is absent there, so its `up`
   * asserts that (and fails if something appeared since) and its `down` removes exactly that.
   * Pass `'unproven'` to keep each policy statement idempotent (`if_not_exists => TRUE`): `down`
   * then removes no policy or aggregate. Only a plan that purely creates qualifies — an alter or
   * recreate is refused, since its `down` must remove something. `pull` uses it: it reproduces a
   * database it did not create.
   */
  readonly ownership?: MigrationOwnership;
}

/** The operations an `'unproven'` plan may hold: creations, and conversions `down` never reverts. */
const UNPROVEN_KINDS: ReadonlySet<Operation['kind']> = new Set<Operation['kind']>([
  'createHypertable',
  'addColumnstorePolicy',
  'addCompressionPolicy',
  'addRetentionPolicy',
  'createContinuousAggregate',
  'createContinuousAggregateRaw',
  'addContinuousAggregatePolicy',
]);

/**
 * Whether an operation creates a policy or continuous aggregate that its `down` removes, and how
 * the declining notice names it. `null` for every other operation (conversions, alters, recreates).
 */
function ownedObject(op: Operation): { what: string; ident: string } | null {
  const key = (raw: string): string => (raw.includes('.') ? raw : `public.${raw}`);
  switch (op.kind) {
    case 'addColumnstorePolicy':
      // Without a threshold it only enables the columnstore, which `down` never reverts.
      return op.after === undefined
        ? null
        : { what: 'the columnstore policy on', ident: key(op.table) };
    case 'addCompressionPolicy':
      return { what: 'the columnstore policy on', ident: key(op.table) };
    case 'addRetentionPolicy':
      return { what: 'the retention policy on', ident: key(op.table) };
    case 'createContinuousAggregate':
      return { what: 'continuous aggregate', ident: key(op.view) };
    case 'createContinuousAggregateRaw':
      // `reproduce` (the default) already never drops; only `create` does.
      return op.intent === 'create' ? { what: 'continuous aggregate', ident: key(op.view) } : null;
    case 'addContinuousAggregatePolicy':
      return { what: 'the refresh policy on continuous aggregate', ident: key(op.view) };
    default:
      return null;
  }
}

/**
 * Turn a diff {@link Plan} (from `diffSchemaState`) into a {@link GeneratedMigration} — the bridge
 * that makes the M4.2 diff engine's output committable (today a `Plan` is only previewable via the
 * `check` verb). Compiles through the core `compileOperations` choke point (as `compilePlan` does): `up` in step order, `down`
 * each step's own inverse with the step sequence reversed. An inverse may decline (a `RAISE NOTICE`)
 * where restoring the old state could lose data; dropping an aggregate the plan created discards its
 * materialized rows.
 *
 * Unlike {@link generateTimescaleMigration} (which derives a desired-state migration from decorators),
 * this consumes a ready plan verbatim and does not touch a DataSource — the caller owns diffing.
 * How each created policy and aggregate is owned follows {@link PlanMigrationOptions.ownership}.
 */
export function planToMigration(
  plan: Plan,
  options: PlanMigrationOptions = {},
): GeneratedMigration {
  const { name, timestamp } = resolveMigrationName(options.name ?? 'Timescale', options.timestamp);
  const ownership: unknown = options.ownership === undefined ? 'asserted' : options.ownership;
  if (ownership !== 'asserted' && ownership !== 'unproven') {
    // An unknown value must not fall through to an idempotent up AND a removing down — the #298 bug.
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `ownership must be 'asserted' or 'unproven', got: ${JSON.stringify(ownership)}`,
      { ownership: String(ownership) },
    );
  }
  if (ownership === 'unproven') {
    // 'unproven' promises a down that removes no policy or aggregate. Only a plan that purely
    // creates can keep that promise: an alter's down removes the current policy to restore the old
    // one, a recreate drops the aggregate, and so on.
    const changes = plan.steps
      .map((s) => s.operation.kind)
      .filter((kind) => !UNPROVEN_KINDS.has(kind));
    if (changes.length > 0) {
      throw new TimescaleError(
        TimescaleErrorCode.INVALID_ARGUMENT,
        `ownership 'unproven' only describes a plan that creates; this one also changes existing ` +
          `objects (${[...new Set(changes)].join(', ')}), whose down must remove them. Use 'asserted'.`,
        { kinds: [...new Set(changes)] },
      );
    }
  }
  const steps = plan.steps.map((step) => {
    const owned = ownedObject(step.operation);
    if (owned === null) return step;
    if (ownership === 'asserted') {
      // A raw create has no IF NOT EXISTS to turn off: it already fails on an existing relation.
      return step.operation.kind === 'createContinuousAggregateRaw'
        ? step
        : { ...step, operation: { ...step.operation, ifNotExists: false } as Operation };
    }
    // 'unproven' promises idempotent policy statements: an explicit `ifNotExists: false` on the
    // input would make a replay against a database that has the object fail, contradicting that.
    return step.operation.kind === 'createContinuousAggregateRaw'
      ? step
      : { ...step, operation: { ...step.operation, ifNotExists: true } as Operation };
  });
  const statements = compileOperations(steps.map((s) => s.operation)).map((st, i) => {
    const owned = ownedObject(steps[i]!.operation);
    return ownership === 'unproven' && owned !== null
      ? { ...st, down: [unprovenOwnershipNotice(owned.what, owned.ident)] }
      : st;
  });
  const up = statements.flatMap((st) => st.up);
  const down = [...statements].reverse().flatMap((st) => st.down);
  return { name, timestamp, up, down, ownership };
}

/**
 * The `down` contract, stated in every generated artifact and specific to how the migration owns
 * what it creates. One function so the `.ts` and `.sql` headers cannot drift from each other or from
 * {@link GeneratedMigration.ownership} — the old header claimed "only policies are removed" while
 * `down` also dropped continuous aggregates, and claimed it for every provenance alike.
 */
function downContract(migration: GeneratedMigration): readonly string[] {
  const conversions = [
    'down never reverts a hypertable or columnstore conversion (that would drop or',
    'decompress data).',
  ];
  return migration.ownership === 'unproven'
    ? [
        ...conversions,
        'up may skip a policy or continuous aggregate that already exists, so down cannot',
        'prove this migration created one: it removes none of them (each raises a NOTICE).',
      ]
    : [
        ...conversions,
        'up creates each new policy and continuous aggregate only after asserting it is absent',
        '(it fails rather than skips one that exists), and down removes those, by name: revert',
        'only against the schema this migration left. A step that alters or recreates an',
        'existing object is undone by its own inverse, which declines (raising a NOTICE) where',
        'restoring the old state could lose data. A continuous aggregate reproduced from another',
        'database (pull) is never dropped: down raises a NOTICE. Dropping one this migration created',
        'discards its materialized rows, including any whose source chunks a retention policy has',
        'since dropped.',
      ];
}

/** Render a {@link GeneratedMigration} as TypeORM migration TypeScript source. */
export function renderTimescaleMigration(migration: GeneratedMigration): string {
  const body = (statements: readonly string[]): string =>
    statements.length === 0
      ? '    // no-op'
      : statements.map((sql) => `    await queryRunner.query(${JSON.stringify(sql)});`).join('\n');

  return `// Generated by typeorm-timescaledb — regenerate rather than editing by hand.
${downContract(migration)
  .map((line) => `// ${line}`)
  .join('\n')}
import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ${migration.name} implements MigrationInterface {
  name = '${migration.name}';

  public async up(queryRunner: QueryRunner): Promise<void> {
${body(migration.up)}
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
${body(migration.down)}
  }
}
`;
}

/**
 * Render ONE direction of a {@link GeneratedMigration} as a raw `.sql` artifact — the
 * `output: 'sql'` emit target. One statement per line, so it is reviewable and runnable through
 * psql or any plain-SQL migration runner. The core builders already emit each statement WITH its
 * trailing `;`, so statements are written verbatim (appending another `;` would double-terminate).
 * An empty direction is a `-- no-op` comment. Same `down` contract as
 * {@link renderTimescaleMigration}; the compiled SQL is identical (both go through the single core
 * choke point) — only the wrapper differs.
 *
 * **One direction per artifact (#298).** `-- Down` used to sit below `-- Up` in the same file, but
 * a `--` heading delimits nothing for psql or a plain SQL runner: running the file applied the
 * migration and then immediately reverted it. Each call now emits exactly one direction (default
 * `up`), so the whole file is safe to run end to end. The CLI writes the pair as
 * `{timestamp}-{name}.sql` and `{timestamp}-{name}.sql.down`, the convention
 * {@link renderComposedMigrationSql} established.
 */
export function renderTimescaleMigrationSql(
  migration: GeneratedMigration,
  options: RenderSqlOptions = {},
): string {
  const side = sectionOf(options);
  const statements = side === 'up' ? migration.up : migration.down;
  // Builders already terminate each statement with `;`; guard defensively so a hypothetical
  // unterminated statement is still terminated, without ever double-terminating (`;;`).
  const terminate = (sql: string): string => (sql.endsWith(';') ? sql : `${sql};`);
  // The section runs as ONE transaction.
  //
  // psql is autocommit, so without this every statement committed independently and a failure
  // halfway through left the database in a state no `down` describes. That is tolerable for
  // additive policy work and NOT tolerable for a continuous-aggregate recreate, whose `up` is
  // `DROP` followed by `CREATE`: a CREATE that fails after the DROP succeeded leaves the aggregate
  // permanently gone rather than merely emptied.
  //
  // The other two emit paths already had this. `applyDirect` opens a transaction by default
  // (`runtime/apply.ts`), and TypeORM wraps `.ts` migrations in one — so the raw artifact was the
  // only path without it, which is also the one run by hand under the most pressure.
  //
  // Safe for everything this emitter can produce: the whole Operation union is DDL and policy
  // calls, all of which already run inside `applyDirect`'s transaction in the integration suite.
  // `CALL refresh_continuous_aggregate(...)` genuinely cannot run in a transaction block — it is
  // deliberately NOT an Operation, and must stay out of this path.
  const section =
    statements.length === 0
      ? '-- no-op'
      : ['BEGIN;', ...statements.map(terminate), 'COMMIT;'].join('\n');
  const counterpart = side === 'up' ? 'down' : 'up';

  return `-- Generated by typeorm-timescaledb — regenerate rather than editing by hand.
-- Migration: ${migration.name}  (${side.toUpperCase()})
-- Wrapped in a transaction: a failure part-way through rolls the whole section back
-- rather than leaving a half-applied schema. This matters most for a
-- continuous-aggregate recreate, whose up is DROP followed by CREATE.
${downContract(migration)
  .map((line) => `-- ${line}`)
  .join('\n')}
--
-- This artifact contains the ${side.toUpperCase()} direction ONLY, and is safe to run end to end.
-- Run it with psql -v ON_ERROR_STOP=1 -f <file>: without it psql reports success even when
-- a statement failed and the transaction rolled back.
-- Render the ${counterpart} separately: renderTimescaleMigrationSql(m, { section: '${counterpart}' }).

${section}
`;
}

/**
 * Materialize a {@link GeneratedMigration} as a runnable TypeORM `MigrationInterface`,
 * for programmatic use without writing a file. Each statement runs in its own query.
 */
export function createTimescaleMigration(migration: GeneratedMigration): MigrationInterface {
  return {
    name: migration.name,
    async up(queryRunner: QueryRunner): Promise<void> {
      for (const sql of migration.up) await queryRunner.query(sql);
    },
    async down(queryRunner: QueryRunner): Promise<void> {
      for (const sql of migration.down) await queryRunner.query(sql);
    },
  };
}
