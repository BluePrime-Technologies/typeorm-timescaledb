import type { DataSource } from 'typeorm';
import {
  TimescaleError,
  TimescaleErrorCode,
  validateHypertableMetadata,
  renderContinuousAggregateSelect,
  type ColumnstoreState,
  type DimensionState,
  type HypertableState,
  type OrderByElement,
  type PolicyState,
  type SchemaStateIR,
} from '@blueprime/timescaledb-core';
import { getTimescaleMetadata, hasTimescaleMetadata } from '../decorators/index.js';
import { resolveContinuousAggregates } from './cagg-resolve.js';
import { defaultSchemaOf } from './default-schema.js';
import { propertyToColumn } from './column-map.js';

type Ctor = abstract new (...args: never[]) => unknown;

/**
 * Compile the **desired** TimescaleDB schema state from the `@Hypertable` entities registered on a
 * DataSource into the canonical {@link SchemaStateIR} — the same shape `introspect()` produces for the
 * **current** live-DB state (M4.0). The migration diff engine (M4.2) compares the two:
 * `diffSchemaState(introspect(ds), compileDesiredState(ds))`.
 *
 * Producing the identical IR shape on both sides is what makes the diff normalization-comparable: the
 * table is always schema-qualified (default `public`, matching `introspect()`), physical column names
 * are resolved (`@Column({ name })`), and columnstore ORDER BY carries the Postgres per-direction NULLS
 * default (ASC → NULLS LAST, DESC → NULLS FIRST) — the same value `introspect()` reads back.
 *
 * **This encodes ONLY what the decorators declare** — it deliberately does NOT fill the defaults the
 * TimescaleDB engine adds. So identical shape is necessary but NOT sufficient for an unchanged schema to
 * diff to empty: the M4.2 diff engine (S2) MUST reconcile the system-filled defaults `introspect()` reads
 * back but this compiler omits, via `TIMESCALE_DEFAULTS` (see `normalize.ts`). The known divergences —
 * pinned as characterization tests in `desired-state.test.ts` so S2 cannot silently regress them:
 *   1. **time-dim `chunkInterval`** undeclared here → `introspect()` reads a concrete default (`'7 days'`);
 *   2. **columnstore `orderBy`** when only `compressAfter` is set → `[]` here, but the engine auto-fills
 *      the time column DESC → `introspect()` reads that back;
 *   3. **policy `scheduleInterval`** absent here → every background job has one, so `introspect()` reads it.
 * `timescaledbVersion` is likewise omitted here (a read-time pin, not a diffed field — S2 must exclude it).
 *
 * Scope (M4.2 S1): hypertables + dimensions + columnstore + compression/retention policies.
 * **Continuous aggregates are compiled only when passed via `options.continuousAggregates`** — they
 * live in a module-private WeakMap and are not TypeORM entities, so they cannot be discovered from
 * the DataSource. Their STRUCTURE is still never diffed: the catalog reports a parse-tree deparse
 * that an identical CAGG does not textually match, so only presence is comparable (a later slice
 * needs `introspect()`'s `ContinuousAggregateState` enriched with parsed facets).
 * Until then the S2 diff MUST be hypertable-scoped and must NOT act on CAGGs (else it would drop every
 * CAGG in a live DB, which this always-empty list would otherwise imply).
 *
 * @throws {TimescaleError} `INVALID_ARGUMENT` if the DataSource is not initialized (entityMetadatas is
 *   empty until `initialize()`), or `NO_TIME_COLUMN` if a hypertable entity has no resolvable time column.
 */
export interface DesiredStateOptions {
  /**
   * The `@ContinuousAggregate` classes to compile.
   *
   * **Required to compare CAGGs at all.** CAGG metadata lives in a module-private `WeakMap` and
   * CAGG classes are not TypeORM entities, so they can NEVER be discovered from the DataSource —
   * they must be passed, exactly as `generateTimescaleMigration` already requires. Omitting them
   * is not an error (a project may declare none), but it means CAGGs are not compared, which the
   * caller is expected to surface rather than let "no drift" imply otherwise.
   */
  readonly continuousAggregates?: readonly (abstract new (...args: never[]) => unknown)[];
}

export function compileDesiredState(
  dataSource: DataSource,
  options: DesiredStateOptions = {},
): SchemaStateIR {
  // entityMetadatas is empty until initialize() builds it; fail loudly rather than silently
  // producing an empty desired state (which would diff as "drop everything").
  if (!dataSource.isInitialized) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      'DataSource must be initialized (await dataSource.initialize()) before compiling desired state — entityMetadatas is empty otherwise',
    );
  }

  const defaultSchema = defaultSchemaOf(dataSource);
  const entities = dataSource.entityMetadatas
    .filter((em) => typeof em.target === 'function' && hasTimescaleMetadata(em.target as Ctor))
    .sort((a, b) => a.tableName.localeCompare(b.tableName));

  const hypertables: HypertableState[] = [];
  // Guards against TypeORM single-table inheritance emitting one entry per subclass (see below).
  const byTable = new Map<string, HypertableState>();

  for (const em of entities) {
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
        {
          table: em.tableName,
        },
      );
    }

    // Decorators capture the entity PROPERTY name; the IR carries the physical column, so the diff
    // compares against introspect()'s catalog names. Falls back to the name as-is when no column
    // metadata is present (mirrors generate.ts).
    const toDb = propertyToColumn(em.columns, em.tableName);

    // Always schema-qualify so desired state compares directly to introspect(). A schema-less
    // entity lives where TypeORM actually creates it — the connection's search schema — not in an
    // assumed `public` (#289).
    const table = `${em.schema ?? defaultSchema}.${em.tableName}`;
    const space = meta.options.spacePartition;

    // Time dimension first, then space — the order introspect() reports (and the M4.0 round-trip asserts).
    const dimensions: DimensionState[] = [
      {
        column: toDb(timeColumn),
        kind: 'time',
        ...(meta.options.chunkInterval !== undefined && {
          chunkInterval: meta.options.chunkInterval,
        }),
      },
    ];
    if (space !== undefined) {
      dimensions.push({
        column: toDb(space.column),
        kind: 'space',
        numPartitions: space.partitions,
      });
    }

    const cs = meta.options.columnstore;
    const columnstore: ColumnstoreState | undefined =
      cs === undefined
        ? undefined
        : {
            segmentBy: (cs.segmentBy ?? []).map(toDb),
            orderBy: (cs.orderBy ?? []).map((o): OrderByElement => ({
              column: toDb(o.column),
              desc: o.direction === 'DESC',
              // Decorators don't express NULLS placement; use Postgres's per-direction default,
              // matching what introspect() reads back (ASC → NULLS LAST, DESC → NULLS FIRST).
              nullsFirst: o.direction === 'DESC',
            })),
          };

    // The columnstore `compressAfter` becomes the compression POLICY; segmentBy/orderBy are the
    // columnstore state above. Retention becomes the retention policy.
    const compressionPolicy: PolicyState | undefined =
      cs?.compressAfter === undefined
        ? undefined
        : { kind: 'compression', after: cs.compressAfter };
    const retentionPolicy: PolicyState | undefined =
      meta.options.retention === undefined
        ? undefined
        : { kind: 'retention', after: meta.options.retention.dropAfter };

    const state: HypertableState = {
      table,
      dimensions,
      ...(columnstore !== undefined && { columnstore }),
      ...(compressionPolicy !== undefined && { compressionPolicy }),
      ...(retentionPolicy !== undefined && { retentionPolicy }),
    };

    // TypeORM single-table inheritance registers one entity metadata per SUBCLASS, all mapped to the
    // SAME physical table. Emitting one HypertableState each produced N duplicate hypertables — an
    // N-times-repeated migration and a diff comparing the table against itself. De-duplicate by
    // table name (first wins), but refuse when two declarations for one table disagree: silently
    // picking one would apply a configuration the other subclass did not ask for.
    const existing = byTable.get(table);
    if (existing !== undefined) {
      if (JSON.stringify(existing) !== JSON.stringify(state)) {
        throw new TimescaleError(
          TimescaleErrorCode.INVALID_ARGUMENT,
          `hypertable ${table} is declared by more than one entity with CONFLICTING @Hypertable ` +
            `options (single-table inheritance maps every subclass to one physical table) — make the ` +
            `declarations identical, or declare @Hypertable only on the base class`,
          { table },
        );
      }
      continue;
    }
    byTable.set(table, state);
    hypertables.push(state);
  }

  // Continuous aggregates. `definition` is rendered with the SAME renderer the builder embeds, so
  // the desired text is exactly what the engine would emit. It is NOT comparable to the catalog's
  // `view_definition` (a parse-tree deparse), so the diff must never structurally compare it.
  const continuousAggregates = resolveContinuousAggregates(
    dataSource,
    options.continuousAggregates ?? [],
  ).map((r) => ({
    // ALWAYS schema-qualified, exactly as introspect() reports (`view_schema.view_name` and
    // `raw_schema.raw_table` / `parent_schema.parent_view`). The declared name is usually bare, and
    // using it here made every existing CAGG look ABSENT to the diff — which would emit a CREATE for
    // a view that already exists. Same reason the hypertable branch above qualifies with `public`.
    viewName: r.qualifiedView,
    source: r.qualifiedSource,
    hierarchical: r.hierarchical,
    materializedOnly: r.meta.materializedOnly ?? false,
    definition: renderContinuousAggregateSelect(r.create),
    ...(r.refresh && {
      refresh: {
        kind: 'refresh' as const,
        ...(r.refresh.startOffset !== null && { startOffset: r.refresh.startOffset }),
        ...(r.refresh.endOffset !== null && { endOffset: r.refresh.endOffset }),
        scheduleInterval: r.refresh.scheduleInterval,
      },
    }),
  }));

  return { hypertables, continuousAggregates };
}
