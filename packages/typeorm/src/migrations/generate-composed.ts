import type { DataSource } from 'typeorm';
import {
  TimescaleError,
  TimescaleErrorCode,
  quoteIdent,
  type HypertableState,
  type SchemaStateIR,
} from '@blueprime/timescaledb-core';
import { hasTimescaleMetadata } from '../decorators/index.js';
import {
  assertRepresentableSearchSchema,
  connectionSearchSchema,
} from '../runtime/default-schema.js';
import { previewPushPlan } from '../runtime/push.js';
import { readCatalogAutoIndexes } from './auto-indexes.js';
import { composeMigration, type ComposedMigration } from './compose.js';
import {
  enablesColumnstore,
  mergeStates,
  refusal,
  runCatalogGuards,
  runComposedGuards,
  runPlanGuards,
  tablesWithOwnTimeIndex,
  type CatalogUnique,
  type ConvertingRelation,
} from './compose-guards.js';
import {
  predictAutoIndexNames,
  withoutDownCollisions,
  type DownCollisionCatalog,
  type LiveIndex,
} from './down-collisions.js';
import { planToMigration } from './generate.js';
import { refusalForLiveConflict } from './refusal.js';
import { keyName, keySchema } from './sql-grammar.js';
import { readTypeormDiff } from './typeorm-diff.js';
import type { FilterMode } from './typeorm-filter.js';
import { timescaleOwnedObjects } from './typeorm-filter.js';

type Ctor = abstract new (...args: never[]) => unknown;

/** Options for {@link generateComposedMigration}. */
export interface ComposeOptions {
  /** Class-name prefix. Default `'Timescale'`; the 13-digit timestamp is appended. */
  readonly name?: string;
  /** Timestamp override (TypeORM's ordering key, 13-digit ms). Default `Date.now()`. */
  readonly timestamp?: number;
  /**
   * What to do with a TypeORM statement that targets an object TimescaleDB owns.
   *
   * - `'filter'` (default) — remove it from the migration and report it in `filtered`.
   * - `'strict'` — refuse: throw instead of removing anything.
   */
  readonly mode?: FilterMode;
  /**
   * The `@ContinuousAggregate` classes. They are not TypeORM entities, so the DataSource cannot
   * discover them. Omitting the list is not silent: the result's `advisories` says no aggregate was
   * compared.
   */
  readonly continuousAggregates?: readonly Ctor[];
  /**
   * The schema an unqualified TypeORM statement resolves to. Default: the connection's search
   * schema (`current_schema()`, which is what Postgres itself resolves an unqualified name against
   * and what TypeORM omits from the SQL it writes), else the DataSource's `schema` option, else
   * `public`. Only meaningful for a driver that does not expose its search schema: when it does,
   * TypeORM's SQL and the TimescaleDB half are both derived from the real one, so an override that
   * disagrees with it is refused (it would guard and target a different schema than the statements
   * actually touch).
   */
  readonly defaultSchema?: string;
}

/**
 * Generate ONE migration holding both TypeORM's base DDL and the TimescaleDB layer — M4.5 (#235).
 *
 * Both halves are diffs against the live database, so the result is what this database needs, not
 * a re-statement of the whole schema:
 *
 * - **TypeORM's half** is exactly what `migration:generate` would write, minus the statements that
 *   target objects TimescaleDB owns. Those are listed in `filtered`, never dropped silently.
 * - **TimescaleDB's half** is the drift plan `check`/`push` compute. On a fresh database that is
 *   every hypertable, policy and aggregate; on a later run, only the change.
 *
 * `up` creates the tables first and converts them after. `down` runs in the reverse order: the
 * TimescaleDB inverses first, then TypeORM's own `down`. Like every migration this package writes,
 * it is non-destructive on the TimescaleDB side — a hypertable conversion is not undone (that would
 * mean dropping or rewriting data), so converting an EXISTING table is not reverted by `down`.
 *
 * Refuses (throws, nothing generated) rather than write a migration that would mislead:
 *
 * - drift this engine cannot express as a migration (a blocking `not-expressible` advisory);
 * - a step classified `refuse-by-default` (it would lose data — apply it deliberately with
 *   `push --allow-refused` instead);
 * - an existing hypertable whose TimescaleDB index cannot be told apart from a user's;
 * - an index or constraint an entity declares under the name of an auto-shaped index, when TypeORM's
 *   diff would change or collide with it;
 * - the auto indexes changing while the migration is being generated;
 * - in `'strict'` mode, any TypeORM statement that targets a TimescaleDB-owned object.
 *
 * Non-blocking advisories (for example `not-compared` when `continuousAggregates` is omitted) are
 * returned in `advisories`.
 *
 * Reads the database; never writes to it.
 *
 * The refusals live in `compose-guards.ts` as pure functions over what this function reads, run in
 * `COMPOSE_GUARDS` order (#312).
 *
 * @throws {TimescaleError} `MIGRATION_REFUSED` for every refusal above, and for drift the live
 *   database makes impossible to plan (a rename onto an existing hypertable, a changed time or space
 *   dimension), with a stable `context.guard` naming it; `CONCURRENT_SCHEMA_CHANGE` when the auto indexes change while the
 *   migration is being generated; `INVALID_ARGUMENT` for an uninitialized DataSource or a
 *   `defaultSchema` that disagrees with the connection's search schema.
 */
export async function generateComposedMigration(
  dataSource: DataSource,
  options: ComposeOptions = {},
): Promise<ComposedMigration> {
  if (!dataSource.isInitialized) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      'DataSource must be initialized (await dataSource.initialize()) before generating a ' +
        'composed migration — both halves are diffs against the live database',
    );
  }

  const caggOption =
    options.continuousAggregates !== undefined
      ? { continuousAggregates: options.continuousAggregates }
      : {};
  let defaultSchema: string;
  try {
    defaultSchema = resolveComposeSchema(dataSource, options.defaultSchema);
  } catch (error) {
    throw refusalForLiveConflict(error);
  }

  // TimescaleDB's half: the same plan `check` shows, so the two can never disagree. Ownership below
  // is derived from the SAME current/desired states the plan came from — one view of the database.
  const { plan, current, desired } = await refusingLiveConflicts(
    previewPushPlan(dataSource, caggOption),
  );
  const advisories = plan.advisories ?? [];
  // Refuse on the plan alone before reading anything else.
  runPlanGuards({ advisories, steps: plan.steps });

  const timescale = refusingLiveValues(liveOnlySchedules(current, desired), () =>
    planToMigration(plan, {
      ...(options.name !== undefined && { name: options.name }),
      ...(options.timestamp !== undefined && { timestamp: options.timestamp }),
    }),
  );

  // Every hypertable that exists OR is about to, computed once (#312). An existing hypertable mapped
  // by an ordinary entity (no @Hypertable) is absent from the desired state but is still one.
  const merged = mergeStates(current, desired, defaultSchema);

  // What the plan actually creates or renames — not "desired minus current": a `renamedFrom`
  // destination is reached by renaming, never by conversion.
  // Plan operations carry catalog names (case preserved, as the desired state builds them), not SQL
  // tokens: parseQualified() would fold an unquoted `Readings` to `readings` and lose the match.
  const planKey = (t: string): string => (t.includes('.') ? t : `${defaultSchema}.${t}`);
  const operations = plan.steps.map((s) => s.operation);
  const toCreate = new Set(
    operations.flatMap((o) => (o.kind === 'createHypertable' ? [planKey(o.table)] : [])),
  );
  const renameTargets = operations.flatMap((o) =>
    o.kind === 'renameHypertable' ? [planKey(o.to)] : [],
  );
  const renameSources = operations.flatMap((o) =>
    o.kind === 'renameHypertable' ? [planKey(o.from)] : [],
  );
  const synchronizedTables = new Set([
    ...toCreate,
    ...dataSource.entityMetadatas
      .filter((m) => m.synchronize !== false && m.tableType !== 'view')
      .map((m) => `${m.schema ?? defaultSchema}.${m.tableName}`),
  ]);

  // What TimescaleDB owns: every hypertable that exists OR is about to. Existing ones take their
  // auto-index names from the catalog (#286); new ones are reconstructed.
  const declared = declaredIndexNames(dataSource, defaultSchema);
  const readAutoIndexes = (): ReturnType<typeof readCatalogAutoIndexes> =>
    readCatalogAutoIndexes(dataSource, current.hypertables, declared, defaultSchema);

  // Each read runs when the first guard that needs it does, in the order the guards run: a refusal
  // never waits on, or is masked by, a read it does not depend on.
  const facts = await runCatalogGuards(
    {
      advisories,
      steps: plan.steps,
      defaultSchema,
      merged,
      toCreate,
      renameSources,
      renameTargets,
      synchronizedTables,
    },
    {
      catalog: readAutoIndexes,
      occupiedRenameTargets: async (load) => {
        await load('catalog');
        return existingRelations(dataSource, renameTargets);
      },
      converting: async (load) => {
        await load('catalog');
        return existingOrdinaryTables(dataSource, [...toCreate]);
      },
      typeorm: async (load) => {
        await load('catalog');
        await load('converting');
        return readTypeormDiff(dataSource);
      },
      fresh: async (load) => {
        const converting = await load('converting');
        return desired.hypertables.filter(
          (h) => toCreate.has(h.table) && !converting.includes(h.table),
        );
      },
      populated: async (load) => populatedTables(dataSource, await load('converting')),
      convertingRelations: async (load) =>
        readConvertingRelations(dataSource, await load('converting')),
      convertingUniques: async (load) =>
        readConvertingUniques(dataSource, await load('converting')),
      // The catalog and TypeORM's diff are separate reads. If an auto index was renamed or replaced
      // in between, TypeORM's diff names an index the ownership set does not, and its DROP would
      // survive. One re-read AFTER the diff closes that window cheaply: the identities must not
      // have moved (the auto-indexes-unchanged guard).
      catalogAgain: async (load) => {
        await load('catalog');
        await load('typeorm');
        return rereadAutoIndexes(readAutoIndexes);
      },
    },
  );
  const { catalog, converting, typeorm, fresh } = facts;

  // A hypertable about to be created from a table that ALREADY exists has no auto index yet: record
  // "asked, none" so reconstruction cannot claim the user's index (see existingOrdinaryTables).
  const catalogAutoIndexes = new Map(catalog.owned);
  for (const t of converting) catalogAutoIndexes.set(t, []);
  // A NEW table whose TypeORM `up` already creates another index on the time column alone gets no
  // auto index (create_hypertable() skips its own): nothing of that name is TimescaleDB's.
  for (const t of tablesWithOwnTimeIndex(typeorm.up, fresh, defaultSchema)) {
    catalogAutoIndexes.set(t, []);
  }
  const owned = timescaleOwnedObjects(merged, { defaultSchema, catalogAutoIndexes });

  const mode: FilterMode = options.mode ?? 'filter';
  const composed = await withoutConvertedDownCollisions(
    dataSource,
    composeMigration(typeorm, timescale, owned, {
      ...(options.mode !== undefined && { mode: options.mode }),
    }),
    desired.hypertables.filter((h) => converting.includes(h.table)),
    defaultSchema,
    mode,
  );
  runComposedGuards({
    ...facts,
    composedUp: composed.up,
    exclusions: enablesColumnstore(composed.up) ? await readExclusions(dataSource) : [],
  });
  const guarded = withSearchSchemaGuard(composed, defaultSchema);
  return advisories.length > 0 ? { ...guarded, advisories } : guarded;
}

/**
 * The schema unqualified names in this migration resolve to. TypeORM omits the schema from its SQL
 * exactly when it equals `driver.searchSchema` (`PostgresQueryRunner.escapePath`), and desired state
 * is compiled from the same connection — so when the driver exposes a search schema, that is the
 * only correct answer. An explicit `defaultSchema` that disagrees would make the search-schema guard
 * and the schema-qualified TimescaleDB statements point at a schema the TypeORM half does not
 * touch; it is refused rather than honoured.
 */
function resolveComposeSchema(dataSource: DataSource, override: string | undefined): string {
  const search = connectionSearchSchema(
    dataSource,
    "Create a schema on the connection's search_path, or point search_path at an existing one. " +
      "The DataSource `schema` option does not help here: TypeORM writes this migration's " +
      'unqualified SQL relative to the search schema, not to that option.',
  );
  if (search !== undefined) {
    if (override !== undefined && override !== search) {
      throw new TimescaleError(
        TimescaleErrorCode.INVALID_ARGUMENT,
        `defaultSchema "${override}" disagrees with the connection's search schema "${search}". ` +
          'TypeORM writes unqualified SQL relative to the search schema, so the migration would ' +
          'alter tables in one schema and convert them in another. Connect with the intended ' +
          'search_path (or drop the defaultSchema option).',
        { defaultSchema: override, searchSchema: search },
      );
    }
    // A hypertable with no schema of its own is converted in the search schema, which the
    // TimescaleDB statements must then name. (The TypeORM half and the search-schema guard handle
    // any name; only this needs a plain identifier.)
    const placedBySearchSchema = dataSource.entityMetadatas.some(
      (em) =>
        typeof em.target === 'function' &&
        hasTimescaleMetadata(em.target as abstract new (...args: never[]) => unknown) &&
        em.schema === undefined,
    );
    if (placedBySearchSchema) {
      assertRepresentableSearchSchema(
        search,
        'Connect with a search_path whose first existing schema is a plain identifier, or give ' +
          'every @Hypertable entity an explicit schema.',
      );
    }
    return search;
  }
  if (override !== undefined && override !== '') return override;
  const configured = (dataSource.options as { readonly schema?: string }).schema;
  return configured !== undefined && configured !== '' ? configured : 'public';
}

/**
 * Pin a migration generated under a non-`public` search schema to that schema at run time (#289).
 *
 * The two halves name a schema-less table differently: TypeORM omits the schema whenever it equals
 * the connection's search schema (`PostgresQueryRunner.escapePath`), so its `CREATE TABLE "readings"`
 * lands wherever the RUNNING connection's `search_path` points, while the TimescaleDB half names the
 * table it was generated for, `"analytics"."readings"`. Run under a different `search_path`, the
 * table would be created in one schema and converted (or not found) in another. So `up` and `down`
 * both start by refusing to run under any other `current_schema()`.
 *
 * Not emitted for `public`: that output is unchanged from earlier releases (byte-identical), and the
 * TimescaleDB half has always targeted `public` for schema-less entities. Not emitted for an empty
 * migration either, so a no-change run still writes nothing.
 */
function withSearchSchemaGuard(migration: ComposedMigration, schema: string): ComposedMigration {
  if (schema === 'public') return migration;
  const literal = `'${schema.replace(/'/g, "''")}'`;
  const message = (direction: string): string =>
    `'This migration was generated for search schema %, but its ${direction} is running with ` +
    `search schema %. TypeORM''s statements in it use unqualified table names; run it with ` +
    `search_path = %.'`;
  let tag = 'tsdb_schema_guard';
  while (schema.includes(`$${tag}$`)) tag += '_';
  const guard = (direction: string): { readonly sql: string } => ({
    sql:
      `DO $${tag}$ BEGIN IF current_schema() IS DISTINCT FROM ${literal} THEN ` +
      `RAISE EXCEPTION ${message(direction)}, ${literal}, current_schema(), ${literal}; ` +
      `END IF; END $${tag}$`,
  });
  return {
    ...migration,
    up: migration.up.length > 0 ? [guard('up'), ...migration.up] : migration.up,
    down: migration.down.length > 0 ? [guard('down'), ...migration.down] : migration.down,
  };
}

/** The live-conflict errors planning throws, as refusals (see {@link refusalForLiveConflict}). */
async function refusingLiveConflicts<T>(planning: Promise<T>): Promise<T> {
  try {
    return await planning;
  } catch (error) {
    throw refusalForLiveConflict(error);
  }
}

/**
 * A statement builder validates the values it reads back from the database — a policy's current
 * threshold (`from`), the one a removal restores (`restoreAfter`) — as well as the declared ones. A
 * live value it cannot express (a negative threshold set by hand) is a conflict with the database,
 * not a bad declaration: the same declarations generate fine elsewhere. Refused as
 * `unexpressible-live-threshold`, as the drift diff tags a non-interval live value.
 */
const READ_BACK_ROLES: ReadonlySet<unknown> = new Set(['from', 'restoreAfter']);

/** Every policy and refresh schedule a state carries. */
function schedulesOf(state: SchemaStateIR): Set<string> {
  const out = new Set<string>();
  const add = (p: { readonly scheduleInterval?: unknown } | undefined): void => {
    if (typeof p?.scheduleInterval === 'string') out.add(p.scheduleInterval);
  };
  for (const h of state.hypertables) {
    add(h.compressionPolicy);
    add(h.retentionPolicy);
  }
  for (const c of state.continuousAggregates) add(c.refresh);
  return out;
}

/**
 * The schedules only the LIVE database holds. A policy alter keeps the job's current schedule when
 * the declaration names none, so a schedule the builders reject can come from the database alone.
 */
function liveOnlySchedules(current: SchemaStateIR, desired: SchemaStateIR): ReadonlySet<string> {
  const declared = schedulesOf(desired);
  return new Set([...schedulesOf(current)].filter((s) => !declared.has(s)));
}

function refusingLiveValues<T>(liveSchedules: ReadonlySet<string>, build: () => T): T {
  try {
    return build();
  } catch (error) {
    if (!(error instanceof TimescaleError) || error.code !== TimescaleErrorCode.INVALID_ARGUMENT) {
      throw error;
    }
    const { role, value } = error.context;
    if (READ_BACK_ROLES.has(role)) {
      throw refusal('unexpressible-live-threshold', error.message, { ...error.context });
    }
    if (role === 'scheduleInterval' && typeof value === 'string' && liveSchedules.has(value)) {
      throw refusal('unexpressible-live-schedule', error.message, { ...error.context });
    }
    throw error;
  }
}

/**
 * The auto indexes, read again after TypeORM's diff. The first read was not ambiguous, so an
 * ambiguity now (a second auto-shaped index appeared) is another session changing the schema
 * mid-generation, not a refusal of the declared schema.
 */
async function rereadAutoIndexes(
  read: () => ReturnType<typeof readCatalogAutoIndexes>,
): ReturnType<typeof readCatalogAutoIndexes> {
  try {
    return await read();
  } catch (error) {
    if (
      error instanceof TimescaleError &&
      error.code === TimescaleErrorCode.MIGRATION_REFUSED &&
      error.context['guard'] === 'ambiguous-auto-index'
    ) {
      throw new TimescaleError(
        TimescaleErrorCode.CONCURRENT_SCHEMA_CHANGE,
        'The indexes create_hypertable() made changed while the migration was being generated ' +
          '(another session added one of the same shape). Nothing was generated; run it again ' +
          'once the schema is not being changed.\n' +
          error.message,
        { ...error.context, guard: 'auto-indexes-unchanged' },
      );
    }
    throw error;
  }
}

/**
 * {@link withoutDownCollisions} for the tables this migration converts: reads the catalog facts it
 * needs, predicts each converted table's time-index name, then reads the live index under each
 * predicted name.
 */
async function withoutConvertedDownCollisions(
  dataSource: DataSource,
  migration: ComposedMigration,
  converted: readonly HypertableState[],
  defaultSchema: string,
  mode: FilterMode,
): Promise<ComposedMigration> {
  if (converted.length === 0) return migration;
  const catalog = await readDownCollisionCatalog(dataSource, converted);
  const autoNames = predictAutoIndexNames(migration.up, converted, catalog, defaultSchema);
  if (autoNames.size === 0) return migration;
  const liveIndexes = await readLiveIndexes(dataSource, [...autoNames.keys()]);
  return withoutDownCollisions(migration, autoNames, liveIndexes, defaultSchema, mode);
}

/** Relation names, constraint indexes and existing time-only indexes for the converted tables. */
async function readDownCollisionCatalog(
  dataSource: DataSource,
  converted: readonly HypertableState[],
): Promise<DownCollisionCatalog> {
  const schemas = [...new Set(converted.map((h) => keySchema(h.table)))];
  const relations = (await dataSource.query(
    `SELECT n.nspname || '.' || c.relname AS "name"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1::text[])`,
    [schemas],
  )) as { name: string }[];
  const constraintIndexes = (await dataSource.query(
    `SELECT n.nspname || '.' || t.relname AS "table", con.conname AS "constraint",
            n.nspname || '.' || ic.relname AS "index"
       FROM pg_constraint con
       JOIN pg_class t ON t.oid = con.conrelid
       JOIN pg_class ic ON ic.oid = con.conindid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = ANY($1::text[]) AND con.contype IN ('p', 'u', 'x') AND con.conindid <> 0`,
    [schemas],
  )) as { table: string; constraint: string; index: string }[];
  const timeIndexes = new Map<string, readonly string[]>();
  for (const ht of converted) {
    const column = ht.dimensions.find((d) => d.kind === 'time')?.column;
    if (column === undefined) continue;
    const rows = (await dataSource.query(
      `SELECT n.nspname || '.' || c.relname AS "name"
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
        WHERE n.nspname = $1 AND t.relname = $2 AND i.indnkeyatts = 1 AND a.attname = $3`,
      [keySchema(ht.table), keyName(ht.table), column],
    )) as { name: string }[];
    timeIndexes.set(
      ht.table,
      rows.map((r) => r.name),
    );
  }
  return { relations: relations.map((r) => r.name), constraintIndexes, timeIndexes };
}

/** The catalog's view of each named index (schema-qualified), for the equivalence check. */
async function readLiveIndexes(
  dataSource: DataSource,
  names: readonly string[],
): Promise<Map<string, LiveIndex>> {
  const rows = (await dataSource.query(
    `SELECT n.nspname || '.' || c.relname AS "name", tn.nspname || '.' || t.relname AS "table",
            am.amname AS "method", i.indnatts AS "natts", i.indisunique AS "unique",
            i.indexprs IS NOT NULL AS "expression", i.indpred IS NOT NULL AS "partial",
            opc.opcdefault AS "defaultOpclass", a.attname AS "column"
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class t ON t.oid = i.indrelid
       JOIN pg_namespace tn ON tn.oid = t.relnamespace
       JOIN pg_am am ON am.oid = c.relam
       LEFT JOIN pg_opclass opc ON opc.oid = i.indclass[0]
       LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
      WHERE n.nspname || '.' || c.relname = ANY($1::text[])`,
    [names],
  )) as LiveIndex[];
  return new Map(rows.map((row) => [row.name, row]));
}

/** Every exclusion constraint in the database, by schema-qualified table. */
async function readExclusions(
  dataSource: DataSource,
): Promise<{ readonly table: string; readonly name: string }[]> {
  return (await dataSource.query(
    `SELECT n.nspname || '.' || t.relname AS "table", c.conname AS "name"
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE c.contype = 'x'`,
  )) as { table: string; name: string }[];
}

/** The converted tables that already hold rows. */
async function populatedTables(
  dataSource: DataSource,
  tables: readonly string[],
): Promise<string[]> {
  const populated: string[] = [];
  for (const t of tables) {
    const rows = (await dataSource.query(
      `SELECT EXISTS (SELECT 1 FROM ${quoteIdent(keySchema(t))}.${quoteIdent(keyName(t))}) AS "any"`,
    )) as { any: boolean }[];
    if (rows[0]?.any === true) populated.push(t);
  }
  return populated;
}

/** How the catalog stores each converted table (kind and persistence). */
async function readConvertingRelations(
  dataSource: DataSource,
  tables: readonly string[],
): Promise<ConvertingRelation[]> {
  if (tables.length === 0) return [];
  return (await dataSource.query(
    `SELECT n.nspname || '.' || c.relname AS "name", c.relkind AS "kind",
            c.relpersistence AS "persistence"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE (n.nspname, c.relname) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [tables.map(keySchema), tables.map(keyName)],
  )) as ConvertingRelation[];
}

/** Unique and exclusion indexes on each converted table, before TypeORM's `up` runs. */
async function readConvertingUniques(
  dataSource: DataSource,
  tables: readonly string[],
): Promise<CatalogUnique[]> {
  const result: CatalogUnique[] = [];
  for (const t of tables) {
    const rows = (await dataSource.query(
      `SELECT n.nspname || '.' || ic.relname AS "name", con.conname AS "constraint",
              bool_or(k.attnum = 0) AS "expression",
              array_agg(a.attname::text ORDER BY k.ord) FILTER (WHERE a.attname IS NOT NULL) AS "columns"
         FROM pg_index i
         JOIN pg_class ic ON ic.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
         LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
         LEFT JOIN pg_constraint con
           ON con.conindid = i.indexrelid AND con.conrelid = i.indrelid
          AND con.contype IN ('p', 'u', 'x')
        WHERE n.nspname = $1 AND t.relname = $2 AND (i.indisunique OR i.indisexclusion) AND k.ord <= i.indnkeyatts
        GROUP BY ic.relname, n.nspname, con.conname`,
      [keySchema(t), keyName(t)],
    )) as {
      name: string;
      constraint: string | null;
      expression: boolean;
      columns: string[] | null;
    }[];
    for (const r of rows) {
      result.push({
        table: t,
        name: r.name,
        constraint: r.constraint,
        expression: r.expression,
        columns: r.columns ?? [],
      });
    }
  }
  return result;
}

/** The given `schema.name` keys that any relation (table, view, sequence, index, ...) occupies. */
async function existingRelations(
  dataSource: DataSource,
  names: readonly string[],
): Promise<string[]> {
  if (names.length === 0) return [];
  const rows = (await dataSource.query(
    `SELECT n.nspname || '.' || c.relname AS "name"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE (n.nspname, c.relname) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [names.map(keySchema), names.map(keyName)],
  )) as { name: string }[];
  return rows.map((r) => r.name);
}

/**
 * Hypertables this migration CONVERTS from a table that already exists as an ordinary table.
 *
 * No `create_hypertable()` has run on them, so no index of theirs is TimescaleDB's yet — and an
 * index there that happens to have the reconstructed name is the user's. Reconstruction would
 * protect it from TypeORM's `DROP`, it would survive, `create_hypertable()` would then skip its own
 * index (an index on the time column already exists), and the next run would propose the drop again.
 */
async function existingOrdinaryTables(
  dataSource: DataSource,
  tables: readonly string[],
): Promise<string[]> {
  if (tables.length === 0) return [];
  const rows = (await dataSource.query(
    `SELECT n.nspname AS "schema", c.relname AS "table"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND (n.nspname, c.relname) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [tables.map(keySchema), tables.map(keyName)],
  )) as { schema: string; table: string }[];
  return rows.map((r) => `${r.schema}.${r.table}`);
}

/** Schema-qualified names of every index an entity declares. */
function declaredIndexNames(dataSource: DataSource, defaultSchema: string): Set<string> {
  const names = new Set<string>();
  for (const meta of dataSource.entityMetadatas) {
    const schema = meta.schema ?? defaultSchema;
    for (const index of meta.indices) if (index.name) names.add(`${schema}.${index.name}`);
  }
  return names;
}
