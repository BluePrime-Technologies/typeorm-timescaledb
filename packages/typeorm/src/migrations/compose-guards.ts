import {
  TimescaleError,
  TimescaleErrorCode,
  classifyOperation,
  type HypertableState,
  type PlanAdvisory,
  type PlanStep,
  type SchemaStateIR,
} from '@blueprime/timescaledb-core';
import { describeOperation } from '../cli/format-plan.js';
import type { CatalogAutoIndexes } from './auto-indexes.js';
import {
  CREATE_INDEX,
  DROP_COLUMN,
  DROP_CONSTRAINT,
  DROP_INDEX,
  DROP_NOT_NULL,
  EXCLUDE_CONSTRAINT,
  INDEX_BACKED_CONSTRAINT,
  KEY_CONSTRAINT,
  RENAME_COLUMN,
  RENAME_TO,
  TABLE_HEAD,
  blankLiterals,
  indexColumnNames,
  isSingleColumnIndex,
  keySchema,
  parseBlankedQualified as parseQualified,
  qualifiedKey,
  renamesTable,
} from './sql-grammar.js';
import {
  classifyTypeormStatement,
  createdTableKeys,
  makeObjectName,
  timescaleOwnedObjects,
} from './typeorm-filter.js';

/**
 * The refusals `generateComposedMigration` applies, as pure functions over facts it has already
 * read (#312). Nothing here takes a DataSource or does I/O, so every guard is unit-tested directly.
 *
 * Guards run in {@link COMPOSE_GUARDS} order, stage by stage: `plan` guards see only the TimescaleDB
 * plan and run before the catalog is read; `catalog` guards see what was read from the database
 * and TypeORM's diff, each fact read only when the first guard that needs it runs; `composed`
 * guards see the composed migration. The first guard that refuses throws, and nothing is generated.
 * The rollback-collision transform (down-collisions.ts), the statement filter (typeorm-filter.ts)
 * and the auto-index classification (auto-indexes.ts) refuse too, with their own `context.guard`.
 */

/** A statement of either half: only its SQL text matters to the guards. */
export interface Statement {
  readonly sql: string;
}

/** What the `plan` stage knows: the TimescaleDB drift plan alone. */
export interface PlanFacts {
  readonly advisories: readonly PlanAdvisory[];
  readonly steps: readonly PlanStep[];
}

/** A unique (or exclusion) index on a table about to be converted, as the catalog has it. */
export interface CatalogUnique {
  /** Schema-qualified table. */
  readonly table: string;
  /** Schema-qualified index name. */
  readonly name: string;
  /** The constraint the index backs, if any. */
  readonly constraint: string | null;
  /** Whether any key is an expression (which can never contain a partitioning column). */
  readonly expression: boolean;
  /** Key column names, in order. */
  readonly columns: readonly string[];
}

/** How the catalog stores a relation about to be converted. */
export interface ConvertingRelation {
  /** Schema-qualified name. */
  readonly name: string;
  /** `pg_class.relkind`. */
  readonly kind: string;
  /** `pg_class.relpersistence`. */
  readonly persistence: string;
}

/** What the `catalog` stage knows: everything read from the database, and TypeORM's diff. */
export interface CatalogFacts extends PlanFacts {
  /** The schema unqualified names resolve to. */
  readonly defaultSchema: string;
  /** Current hypertables plus desired ones not yet in the database ({@link mergeStates}). */
  readonly merged: SchemaStateIR;
  /** Hypertables the plan creates (`createHypertable`), schema-qualified. */
  readonly toCreate: ReadonlySet<string>;
  /** `renameHypertable` sources and targets, pairwise, schema-qualified. */
  readonly renameSources: readonly string[];
  readonly renameTargets: readonly string[];
  /** Rename targets some relation already occupies. */
  readonly occupiedRenameTargets: readonly string[];
  /** Tables TypeORM keeps in sync, and those the plan creates. */
  readonly synchronizedTables: ReadonlySet<string>;
  /** Hypertables to create that already exist as ordinary tables (converted, not created). */
  readonly converting: readonly string[];
  /** Hypertables to create on a table TypeORM's `up` must create. */
  readonly fresh: readonly HypertableState[];
  /** Converted tables that already hold rows. */
  readonly populated: readonly string[];
  /** How each converted table is stored. */
  readonly convertingRelations: readonly ConvertingRelation[];
  /** Unique and exclusion indexes on converted tables, before TypeORM's `up`. */
  readonly convertingUniques: readonly CatalogUnique[];
  /** TypeORM's own diff, unfiltered. */
  readonly typeorm: { readonly up: readonly Statement[]; readonly down: readonly Statement[] };
  /** The auto indexes, read before TypeORM's diff ... */
  readonly catalog: CatalogAutoIndexes;
  /** ... and again after it. */
  readonly catalogAgain: CatalogAutoIndexes;
}

/** What the `composed` stage knows: the composed migration's `up`, and its catalog reads. */
export interface ComposedFacts extends CatalogFacts {
  readonly composedUp: readonly Statement[];
  /** Exclusion constraints in the database; read only when `composedUp` enables a columnstore. */
  readonly exclusions: readonly { readonly table: string; readonly name: string }[];
}

/** The catalog facts read from the database or TypeORM: loaded only when a guard first needs one. */
export type CatalogFactKey =
  | 'catalog'
  | 'occupiedRenameTargets'
  | 'converting'
  | 'fresh'
  | 'typeorm'
  | 'populated'
  | 'convertingRelations'
  | 'convertingUniques'
  | 'catalogAgain';

/** Every {@link CatalogFactKey}. */
export const CATALOG_FACT_KEYS: readonly CatalogFactKey[] = [
  'catalog',
  'occupiedRenameTargets',
  'converting',
  'fresh',
  'typeorm',
  'populated',
  'convertingRelations',
  'convertingUniques',
  'catalogAgain',
];

/** The catalog facts known without reading anything more than the plan. */
export type CatalogBase = Omit<CatalogFacts, CatalogFactKey>;

/** What a catalog guard that declares `needs: K[]` is given: the base facts and those `K`. */
export type GuardFacts<K extends CatalogFactKey> = CatalogBase & Pick<CatalogFacts, K>;

/** Load one catalog fact (once; later calls share the first read). */
export type LoadFact = <K extends CatalogFactKey>(key: K) => Promise<CatalogFacts[K]>;

/**
 * How to read each catalog fact. A loader may `load` the facts it must follow — the auto indexes
 * are read before TypeORM's diff and again after it, so `catalogAgain` loads `typeorm` first.
 */
export type CatalogLoaders = {
  readonly [K in CatalogFactKey]: (load: LoadFact) => Promise<CatalogFacts[K]>;
};

/**
 * One refusal, in {@link COMPOSE_GUARDS}. `name` is the `context.guard` of the error it throws. A
 * `catalog` guard lists the facts it reads in `needs`: they are loaded just before it runs, and it
 * is given no others, so a refusal never waits on a read it does not depend on.
 */
export type ComposeGuard =
  | { readonly name: string; readonly stage: 'plan'; readonly check: (f: PlanFacts) => void }
  | {
      readonly name: string;
      readonly stage: 'catalog';
      readonly needs: readonly CatalogFactKey[];
      readonly check: (f: CatalogFacts) => void;
    }
  | {
      readonly name: string;
      readonly stage: 'composed';
      readonly check: (f: ComposedFacts) => void;
    };

/**
 * A refusal: generating this migration would produce one that fails on apply, loses data, or
 * misleads. `guard` is stable; the message is for people and may change.
 */
export function refusal(
  guard: string,
  message: string,
  context: Record<string, unknown> = {},
): TimescaleError {
  return new TimescaleError(TimescaleErrorCode.MIGRATION_REFUSED, message, { guard, ...context });
}

// ---------------------------------------------------------------------------------------------
// Shared pure helpers.

/**
 * Current hypertables, plus desired ones not yet in the database.
 *
 * Current wins on overlap: it is what exists, and a hypertable that exists must take its index name
 * from the catalog, not from reconstruction. A hypertable that exists but is no longer declared is
 * KEPT — its index is still there and TypeORM still proposes dropping it.
 */
export function mergeStates(
  current: SchemaStateIR,
  desired: SchemaStateIR,
  defaultSchema: string,
): SchemaStateIR {
  const k = (table: string): string => (table.includes('.') ? table : `${defaultSchema}.${table}`);
  const existing = new Set(current.hypertables.map((h) => k(h.table)));
  const added: HypertableState[] = desired.hypertables.filter((h) => !existing.has(k(h.table)));
  const views = new Set(current.continuousAggregates.map((c) => c.viewName));
  return {
    ...current,
    hypertables: [...current.hypertables, ...added],
    continuousAggregates: [
      ...current.continuousAggregates,
      ...desired.continuousAggregates.filter((c) => !views.has(c.viewName)),
    ],
  };
}

/**
 * Stable comparison key for an auto-index read: the JSON of a canonically ordered snapshot, so no
 * name can collide with a separator the way ad-hoc string assembly allowed.
 */
export function catalogFingerprint(c: CatalogAutoIndexes): string {
  const owned = [...c.owned.entries()]
    .map(([table, names]) => [table, [...names].sort()] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify({ owned, declared: [...c.declared].sort() });
}

/** An EXCLUDE body's elements (`col WITH op, ...`) as a column list; undefined when unparseable. */
export function exclusionColumns(body: string | undefined): string | undefined {
  return body
    ?.split(',')
    .map((e) => e.replace(/\s+WITH\b[\s\S]*$/i, '').trim())
    .join(', ');
}

/** `ALTER TABLE ... SET (timescaledb.enable_columnstore = true ...)` (or legacy `compress`). */
export const ENABLE_COLUMNSTORE =
  /\btimescaledb\.(?:enable_columnstore|compress)\s*(?:=\s*(?:true|on|'true'|'on')\b|[,)])/i;

/** Whether any statement enables the columnstore — the only case the exclusion read is needed. */
export function enablesColumnstore(statements: readonly Statement[]): boolean {
  return statements.some(({ sql }) => ENABLE_COLUMNSTORE.test(blankLiterals(sql)));
}

/** `schema.name` for a raw SQL name, unqualified names resolving to `defaultSchema`. */
function qualifierFor(defaultSchema: string): (raw: string) => string {
  return (raw) => qualifiedKey(parseQualified(raw), defaultSchema);
}

/**
 * New hypertables whose TypeORM `up` creates an index on the time column alone under a name other
 * than the auto index's (a plain index, a UNIQUE / PRIMARY KEY constraint, or a time-only
 * exclusion). create_hypertable() skips its own index then, so an index declared under the auto
 * name is the user's to keep.
 */
export function tablesWithOwnTimeIndex(
  up: readonly Statement[],
  fresh: readonly HypertableState[],
  defaultSchema: string,
): string[] {
  const qualify = qualifierFor(defaultSchema);
  const result: string[] = [];
  for (const ht of fresh) {
    const column = ht.dimensions.find((d) => d.kind === 'time')?.column;
    if (column === undefined) continue;
    const autoName = makeObjectName(ht.table.slice(ht.table.lastIndexOf('.') + 1), column, 'idx');
    const timeOnly = (cols: string | undefined): boolean => isSingleColumnIndex(cols, column);
    const own = up.some(({ sql: raw }) => {
      const sql = blankLiterals(raw);
      const head = TABLE_HEAD.exec(sql);
      if (head?.groups !== undefined) {
        if (qualify(head.groups['table']!) !== ht.table) return false;
        return (
          [...sql.matchAll(KEY_CONSTRAINT)].some((m) => timeOnly(m.groups!['cols'])) ||
          [...sql.matchAll(EXCLUDE_CONSTRAINT)].some((m) =>
            timeOnly(exclusionColumns(m.groups!['body'])),
          )
        );
      }
      const create = CREATE_INDEX.exec(sql);
      if (create?.groups === undefined || qualify(create.groups['table']!) !== ht.table) {
        return false;
      }
      return (
        parseQualified(create.groups['name']!).name !== autoName && timeOnly(create.groups['cols'])
      );
    });
    if (own) result.push(ht.table);
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// plan stage

/** Drift this engine cannot express as a migration: a migration now would leave it in place. */
export function assertNoBlockingAdvisories(f: PlanFacts): void {
  const blocking = f.advisories.filter((a) => a.kind === 'not-expressible');
  if (blocking.length === 0) return;
  throw refusal(
    'blocking-advisory',
    `The database has drift this engine cannot write as a migration, so a migration generated ` +
      `now would leave it in place while looking complete:\n` +
      blocking.map((a) => `  • ${a.object}: ${a.detail}`).join('\n'),
    { advisories: blocking },
  );
}

/** A refuse-by-default step would run from a committed migration without its opt-in. */
export function assertNoRefusedSteps(f: PlanFacts): void {
  const refused = f.steps.filter(
    (s) => classifyOperation(s.operation).safety === 'refuse-by-default',
  );
  if (refused.length === 0) return;
  throw refusal(
    'refused-step',
    `The plan contains ${refused.length} step(s) classified refuse-by-default, which a ` +
      `committed migration would run without the opt-in they require:\n` +
      refused
        .map(
          (s) => `  • ${describeOperation(s.operation)} — ${classifyOperation(s.operation).reason}`,
        )
        .join('\n') +
      `\nApply them deliberately with \`push --apply --allow-refused\`, then generate again.`,
    { steps: refused.map((s) => s.operation.kind) },
  );
}

// ---------------------------------------------------------------------------------------------
// catalog stage

/**
 * The auto indexes must not have moved between the read before TypeORM's diff and the one after:
 * if one was renamed or replaced in between, TypeORM's diff names an index the ownership set does
 * not, and its DROP would survive.
 */
export function assertAutoIndexesUnchanged(f: GuardFacts<'catalog' | 'catalogAgain'>): void {
  if (catalogFingerprint(f.catalogAgain) === catalogFingerprint(f.catalog)) return;
  throw new TimescaleError(
    TimescaleErrorCode.CONCURRENT_SCHEMA_CHANGE,
    'The indexes create_hypertable() made changed while the migration was being generated ' +
      '(another session altered them). Nothing was generated; run it again once the schema is ' +
      'not being changed.',
    { guard: 'auto-indexes-unchanged' },
  );
}

/** A rename onto a name some relation already holds would fail on apply. */
export function assertRenameTargetsFree(f: GuardFacts<'occupiedRenameTargets'>): void {
  const occupied = f.occupiedRenameTargets;
  if (occupied.length === 0) return;
  throw refusal(
    'rename-target-occupied',
    `The migration would rename a hypertable to ${occupied.map((t) => `"${t}"`).join(', ')}, ` +
      `but a table, view or other relation of that name already exists, so the rename would fail on apply. Drop or ` +
      `rename that table first, or remove the stale renamedFrom declaration.`,
    { tables: occupied },
  );
}

/**
 * A table TypeORM keeps in sync under a name this migration renames away: TypeORM sees the existing
 * table and creates nothing, so after the rename that entity has no table (or, for a new
 * hypertable, nothing to convert).
 */
export function assertRenameSourcesUnused(f: GuardFacts<never>): void {
  const reused = f.renameSources.filter((t) => f.synchronizedTables.has(t));
  if (reused.length === 0) return;
  throw refusal(
    'rename-source-in-use',
    `The migration would rename ${reused.map((t) => `"${t}"`).join(', ')} away while an entity ` +
      `still uses that name. TypeORM's diff sees the existing table and creates nothing, so ` +
      `after the rename that entity would have no table. Do the rename in a migration of its ` +
      `own first, then generate again for the new entity.`,
    { tables: reused },
  );
}

/**
 * Refuse a hypertable rename composed with any TypeORM change.
 *
 * The composed `up` runs TypeORM's statements first and the TimescaleDB rename after them, so
 * anything of TypeORM's that names the new table — a foreign key, a view, an `ALTER TABLE` — runs
 * against a table that does not exist yet, and anything naming the old one acts on it just before it
 * is renamed. Spotting every such reference in raw SQL (view bodies, string literals) is not
 * reliable, and the rename only composes for an entity TypeORM does not synchronize anyway (one it
 * does makes TypeORM create the new table, refused by the composer). So a rename stands alone: it is
 * one migration, the TypeORM changes the next.
 */
export function assertRenameStandsAlone(f: GuardFacts<'typeorm'>): void {
  const up = f.typeorm.up;
  if (f.renameSources.length === 0 || up.length === 0) return;
  const pairs = f.renameSources.map((from, i) => `"${from}" → "${f.renameTargets[i]}"`).join(', ');
  throw refusal(
    'rename-not-alone',
    `This migration renames ${pairs}, and TypeORM's diff has changes of its own:\n` +
      up
        .slice(0, 5)
        .map((s) => `  • ${s.sql}`)
        .join('\n') +
      (up.length > 5 ? `\n  … and ${up.length - 5} more` : '') +
      `\nTypeORM's statements run before the rename, so any that name the new table would fail. ` +
      `Generate the rename on its own first (apply it), then generate again for the other changes.`,
    { renames: pairs, statements: up.length, sql: up.map((s) => s.sql) },
  );
}

/**
 * Refuse a hypertable the migration would create on a table that will not exist.
 *
 * Every desired hypertable must already be a hypertable, be an existing ordinary table (converted),
 * or be created by TypeORM's `up`. An entity with `@Entity({ synchronize: false })` is left out of
 * TypeORM's diff but not of the TimescaleDB plan, so on a database without that table the
 * migration would call create_hypertable() on nothing and fail on apply.
 */
export function assertConversionTargetsExist(f: GuardFacts<'typeorm' | 'fresh'>): void {
  const created = createdTableKeys(
    f.typeorm.up.map((s) => s.sql),
    f.defaultSchema,
  );
  const missing = f.fresh.filter((h) => !created.has(h.table)).map((h) => h.table);
  if (missing.length === 0) return;
  throw refusal(
    'conversion-target-missing',
    `The migration would make ${missing.map((t) => `"${t}"`).join(', ')} a hypertable, but no ` +
      `such table exists and TypeORM's diff does not create it — typically an entity with ` +
      `\`synchronize: false\`. create_hypertable() would fail on apply. Create the table first ` +
      `(it is then converted), or let TypeORM synchronize the entity.`,
    { tables: missing },
  );
}

/**
 * Refuse converting an ordinary table that already holds rows.
 *
 * This package's plan creates hypertables with `migrate_data => FALSE`, which fails on a non-empty
 * table. Moving existing rows into chunks is not supported by the plan yet, so a migration that
 * converts a populated table would fail on apply. Checked against the database it is generated
 * from; the table must also be empty where the migration is applied.
 */
export function assertConvertedTablesEmpty(f: GuardFacts<'populated'>): void {
  const populated = f.populated;
  if (populated.length === 0) return;
  throw refusal(
    'converted-table-populated',
    `The migration would convert ${populated.map((t) => `"${t}"`).join(', ')} into a hypertable, ` +
      `but the table already holds rows. Hypertables are created with migrate_data => FALSE, ` +
      `which fails on a non-empty table, so the migration would fail on apply. Convert it while ` +
      `it is empty, or convert it by hand with create_hypertable(..., migrate_data => TRUE). Support is tracked in #290.`,
    { tables: populated },
  );
}

/**
 * Refuse converting a table create_hypertable() cannot convert: a declaratively partitioned table
 * (`PARTITION BY`), or an UNLOGGED or TEMPORARY one. TimescaleDB rejects each on apply.
 */
export function assertConvertibleTables(f: GuardFacts<'convertingRelations'>): void {
  const problems = f.convertingRelations.flatMap((r) =>
    r.kind === 'p'
      ? [`"${r.name}" is a partitioned table (PARTITION BY)`]
      : r.persistence === 'u'
        ? [`"${r.name}" is UNLOGGED`]
        : r.persistence === 't'
          ? [`"${r.name}" is a temporary table`]
          : [],
  );
  if (problems.length === 0) return;
  throw refusal(
    'unconvertible-table',
    `The migration would convert tables that create_hypertable() cannot convert: ` +
      `${problems.join('; ')}. The migration would fail on apply. Recreate the table as an ` +
      `ordinary logged table first (or drop @Hypertable from its entity).`,
    { problems },
  );
}

/**
 * Refuse a conversion that create_hypertable() would reject for an incompatible unique index.
 *
 * TimescaleDB requires every unique index on a hypertable (primary key and UNIQUE constraints
 * included) to contain every partitioning column. What counts is the state right before conversion:
 * for an existing table, its unique indexes that survive TypeORM's `up`; for any table, the unique
 * indexes and UNIQUE / PRIMARY KEY constraints `up` creates (inline in CREATE TABLE or added). An
 * index on an expression cannot satisfy the rule and is refused too. Checked for every hypertable
 * the migration leaves: those it creates, and those that exist (TypeORM may add a unique index to
 * one) — including an existing hypertable mapped by an ordinary entity, which is absent from the
 * desired state, hence the merged state.
 */
export function assertUniquesAllowConversion(f: GuardFacts<'typeorm' | 'convertingUniques'>): void {
  const hypertables = f.merged.hypertables;
  if (hypertables.length === 0) return;
  const qualify = qualifierFor(f.defaultSchema);

  // Unique indexes per table before `up`, keyed by schema-qualified index name.
  // An unread element (expression, operator class) is `undefined` in `columns` and matches nothing.
  type Unique = {
    table: string;
    constraint: string | null;
    columns: readonly (string | undefined)[] | undefined;
  };
  const uniques = new Map<string, Unique>();
  for (const r of f.convertingUniques) {
    uniques.set(r.name, {
      table: r.table,
      constraint: r.constraint,
      columns: r.expression ? undefined : r.columns,
    });
  }

  // Replay `up`.
  const renamedInto = new Map<string, string>(); // `${table}|${newName}` -> old name
  for (const { sql: raw } of f.typeorm.up) {
    const sql = blankLiterals(raw);
    // A column renamed by `up` does NOT carry over into an existing index: Postgres keeps the
    // index's own column names, and create_hypertable() checks unique indexes by those. Measured on
    // timescaledb 2.18.0-pg16 and 2.29.1-pg18: PRIMARY KEY (recorded_at, s), then RENAME COLUMN
    // recorded_at TO time, then create_hypertable(by_range('time')) fails with "cannot create a
    // unique index without the column "time"" — in or out of a transaction. So the index keeps its
    // old column names here; the rename is only recorded to explain the refusal.
    const renameColumn = RENAME_COLUMN.exec(sql);
    if (renameColumn?.groups !== undefined) {
      const table = qualify(renameColumn.groups['table']!);
      renamedInto.set(
        `${table}|${parseQualified(renameColumn.groups['to']!).name}`,
        parseQualified(renameColumn.groups['from']!).name,
      );
      continue;
    }
    const drop = DROP_INDEX.exec(sql);
    if (drop?.groups !== undefined) {
      uniques.delete(qualify(drop.groups['name']!));
      continue;
    }
    const dropConstraint = DROP_CONSTRAINT.exec(sql);
    if (dropConstraint?.groups !== undefined) {
      const table = qualify(dropConstraint.groups['table']!);
      const name = parseQualified(dropConstraint.groups['name']!).name;
      for (const [k, u] of uniques)
        if (u.table === table && u.constraint === name) uniques.delete(k);
      continue;
    }
    const head = TABLE_HEAD.exec(sql);
    if (head?.groups !== undefined) {
      const table = qualify(head.groups['table']!);
      for (const m of sql.matchAll(KEY_CONSTRAINT)) {
        const name = parseQualified(m.groups!['name']!).name;
        uniques.set(`${keySchema(table)}.${name}`, {
          table,
          constraint: name,
          columns: indexColumnNames(m.groups!['cols']),
        });
      }
      // TimescaleDB holds exclusion constraints to the same rule (@Exclusion).
      for (const m of sql.matchAll(EXCLUDE_CONSTRAINT)) {
        const name = parseQualified(m.groups!['name']!).name;
        uniques.set(`${keySchema(table)}.${name}`, {
          table,
          constraint: name,
          columns: indexColumnNames(exclusionColumns(m.groups!['body'])),
        });
      }
      continue;
    }
    const create = CREATE_INDEX.exec(sql);
    if (create?.groups === undefined || !/^\s*CREATE\s+UNIQUE\b/i.test(sql)) continue;
    const table = qualify(create.groups['table']!);
    uniques.set(`${keySchema(table)}.${parseQualified(create.groups['name']!).name}`, {
      table,
      constraint: null,
      columns: indexColumnNames(create.groups['cols']),
    });
  }

  for (const ht of hypertables) {
    const required = ht.dimensions.map((d) => d.column);
    for (const [name, u] of uniques) {
      if (u.table !== ht.table) continue;
      const missing =
        u.columns === undefined ? required : required.filter((c) => !u.columns!.includes(c));
      if (missing.length === 0) continue;
      const renamed = missing.flatMap((c) => {
        const from = renamedInto.get(`${ht.table}|${c}`);
        return from !== undefined && u.columns?.includes(from) === true
          ? [`"${from}" → "${c}"`]
          : [];
      });
      throw refusal(
        'unique-without-partitioning',
        (f.toCreate.has(ht.table)
          ? `The migration would make "${ht.table}" a hypertable, but its unique index "${name}" `
          : `"${ht.table}" is a hypertable, and TypeORM's diff adds the unique index "${name}" `) +
          `${u.constraint !== null ? `(constraint "${u.constraint}") ` : ''}that does not contain ` +
          `the partitioning column(s) ${missing.map((c) => `"${c}"`).join(', ')}. ` +
          `TimescaleDB rejects that, so the migration would fail on apply. Add the ` +
          `column(s) to the unique key, or drop it in a migration of its own first.` +
          (renamed.length > 0
            ? ` The column is renamed in this migration (${renamed.join(', ')}), but an existing ` +
              `index keeps its old column name, which is what create_hypertable() checks: rename ` +
              `the column in a migration of its own, then recreate the index, then convert.`
            : ''),
        {
          table: ht.table,
          index: name,
          constraint: u.constraint,
          missing,
          converting: f.toCreate.has(ht.table),
          renamedColumns: renamed,
        },
      );
    }
  }
}

/**
 * Refuse if TypeORM's diff touches an auto-index-shaped index that an entity declares by name.
 *
 * Such an index was set aside rather than protected, on the assumption that TypeORM manages it. That
 * holds only while TypeORM's diff leaves it alone: a declaration whose definition differs (other
 * columns, `unique`, another access method) makes TypeORM drop the index — which, when the name
 * belongs to the one `create_hypertable()` made, is the time index. TypeORM's own diff is the
 * authority on whether that happens, so it is asked directly instead of re-implementing TypeORM's
 * index comparison (which would miss `synchronize: false`, among others).
 *
 * "Touches" is decided by the same statement classifier the filter uses, with ONLY these names
 * treated as owned; a statement it would filter only because of them is a conflict.
 */
export function assertDeclaredAutoIndexesUntouched(f: GuardFacts<'catalog' | 'typeorm'>): void {
  const declared = f.catalog.declared;
  if (declared.length === 0) return;
  const empty: SchemaStateIR = { hypertables: [], continuousAggregates: [] };
  const baseline = timescaleOwnedObjects(empty, { defaultSchema: f.defaultSchema });
  const probe = timescaleOwnedObjects(empty, {
    defaultSchema: f.defaultSchema,
    catalogAutoIndexes: new Map([['', declared]]),
  });
  const touched = f.typeorm.up.filter((s) => {
    const withNames = classifyTypeormStatement(s.sql, probe).verdict;
    return (
      withNames === 'filtered' && classifyTypeormStatement(s.sql, baseline).verdict !== 'filtered'
    );
  });
  if (touched.length === 0) return;
  throw refusal(
    'declared-auto-index-touched',
    `An entity declares an index whose name belongs, in the database, to an index of the shape ` +
      `create_hypertable() makes (${declared.map((d) => `"${d.replace('.', '"."')}"`).join(', ')}), ` +
      `and TypeORM's diff changes it:\n` +
      touched.map((s) => `  • ${s.sql}`).join('\n') +
      `\nIf that is TimescaleDB's time index, this would drop it. Give your index another name, ` +
      `or make its declaration match the existing index.`,
    { declared, statements: touched.map((s) => s.sql) },
  );
}

/**
 * Refuse a TypeORM constraint that would take the name of an existing auto-shaped index.
 *
 * `@Unique('readings_time_idx', [...])` lives in `metadata.uniques`, not `indices`, and becomes
 * `ALTER TABLE ... ADD CONSTRAINT "readings_time_idx" UNIQUE (...)` — or, on a new table, an inline
 * `CONSTRAINT "readings_time_idx" UNIQUE (...)` inside `CREATE TABLE`. Either way its backing index
 * needs that name, which the protected time index still holds (index names are unique per schema),
 * so the migration would fail on apply. Refused here, where the message can say why.
 */
export function assertNoConstraintTakesAnIndexName(f: GuardFacts<'catalog' | 'typeorm'>): void {
  const indexNames = [...[...f.catalog.owned.values()].flat(), ...f.catalog.declared];
  if (indexNames.length === 0) return;
  const taken = new Set(indexNames);
  for (const { sql: raw } of f.typeorm.up) {
    const sql = blankLiterals(raw);
    const head = TABLE_HEAD.exec(sql);
    if (head?.groups === undefined) continue;
    const schema = parseQualified(head.groups['table']!).schema ?? f.defaultSchema;
    for (const m of sql.matchAll(INDEX_BACKED_CONSTRAINT)) {
      const name = parseQualified(m.groups!['name']!).name;
      if (!taken.has(`${schema}.${name}`)) continue;
      throw refusal(
        'constraint-takes-index-name',
        `TypeORM would add a constraint named "${schema}"."${name}", but that name belongs to an ` +
          `existing index of the shape create_hypertable() makes, which this migration keeps. ` +
          `The constraint's index could not be created:\n  • ${raw}\nGive the constraint another name.`,
        { constraint: `${schema}.${name}`, statement: raw },
      );
    }
  }
}

/**
 * TypeORM's statements must be ones TimescaleDB accepts on a hypertable.
 *
 * Every hypertable the migration leaves stays one through a rollback (conversions are not undone),
 * so this holds for `up` (on hypertables that already exist) and for `down` (on all of them). In
 * `down`, a unique index or a `UNIQUE` / `PRIMARY KEY` / `EXCLUDE` constraint restored without
 * every partitioning column is refused: TimescaleDB rejects it, which is often exactly why `up`
 * drops it, and removing the inverse would silently lose the uniqueness. In both directions,
 * dropping a partitioning column or its NOT NULL is refused.
 */
function assertFitsHypertables(f: GuardFacts<'typeorm' | 'converting'>, side: 'up' | 'down'): void {
  const statements = side === 'up' ? f.typeorm.up : f.typeorm.down;
  const hypertables =
    side === 'up'
      ? f.merged.hypertables.filter((h) => !f.toCreate.has(h.table))
      : f.merged.hypertables;
  const converted = new Set(f.converting);
  const qualify = qualifierFor(f.defaultSchema);
  const partitioning = new Map(
    hypertables.map((h) => [h.table, h.dimensions.map((d) => d.column)]),
  );
  // Why the statement meets a hypertable, for the message.
  const context = (table: string): string =>
    side === 'up'
      ? `"${table}" is a hypertable. TypeORM's diff would`
      : converted.has(table)
        ? `This migration converts ${table} into a hypertable, and rolling it back leaves it one. ` +
          `TypeORM's down would then`
        : `"${table}" is a hypertable, and stays one when this migration is rolled back. ` +
          `TypeORM's down would then`;
  const failing = side === 'up' ? 'the migration' : 'the rollback';
  const check = (table: string, cols: string | undefined, sql: string): void => {
    const required = partitioning.get(table);
    if (required === undefined) return;
    const have = indexColumnNames(cols);
    const missing = have === undefined ? required : required.filter((c) => !have.includes(c));
    if (missing.length === 0) return;
    throw refusal(
      side === 'up' ? 'hypertable-fit-up' : 'hypertable-fit-down',
      `${context(table)} restore a unique index or exclusion constraint without the ` +
        `partitioning column(s) ` +
        `${missing.map((c) => `"${c}"`).join(', ')}, which TimescaleDB rejects on a hypertable, ` +
        `so ${failing} would fail:\n  • ${sql}\nDropping that inverse instead would lose the ` +
        `uniqueness. Drop the index or constraint in a migration of its own first, then convert ` +
        `the table.`,
      { problem: 'unique-without-partitioning', table, missing, statement: sql },
    );
  };
  const refuseColumn = (table: string, column: string, what: string, sql: string): never => {
    throw refusal(
      side === 'up' ? 'hypertable-fit-up' : 'hypertable-fit-down',
      `${context(table)} ${what} "${column}", a partitioning column, which TimescaleDB ` +
        `rejects on a hypertable, so ${failing} would fail:\n  • ${sql}\n` +
        (side === 'up'
          ? `TypeORM changes a column's type by dropping and re-adding it. Change a partitioning ` +
            `column by hand (ALTER COLUMN ... TYPE), or leave its declared type as it is.`
          : `Add or change the column in a migration of its own first, then convert the table.`),
      { problem: 'partitioning-column', table, column, statement: sql },
    );
  };
  for (const { sql: raw } of statements) {
    const sql = blankLiterals(raw);
    const head = TABLE_HEAD.exec(sql);
    if (head?.groups !== undefined) {
      const table = qualify(head.groups['table']!);
      const required = partitioning.get(table);
      if (required === undefined) continue;
      // Keys added in `up` are checked (with the catalog) by assertUniquesAllowConversion.
      if (side === 'down') {
        for (const m of sql.matchAll(KEY_CONSTRAINT)) check(table, m.groups!['cols'], raw);
        // EXCLUDE [USING method] (element WITH operator, ...): TimescaleDB requires the
        // partitioning columns among the elements, as for unique indexes. Unparseable → refused.
        for (const m of sql.matchAll(EXCLUDE_CONSTRAINT)) {
          check(table, exclusionColumns(m.groups!['body']), raw);
        }
      }
      for (const m of sql.matchAll(DROP_COLUMN)) {
        const column = parseQualified(m.groups!['column']!).name;
        if (required.includes(column)) refuseColumn(table, column, 'drop the column', raw);
      }
      for (const m of sql.matchAll(DROP_NOT_NULL)) {
        const column = parseQualified(m.groups!['column']!).name;
        if (required.includes(column)) {
          refuseColumn(table, column, 'remove NOT NULL from the column', raw);
        }
      }
      continue;
    }
    if (side === 'up') continue;
    const create = CREATE_INDEX.exec(sql);
    if (create?.groups === undefined || !/^\s*CREATE\s+UNIQUE\b/i.test(sql)) continue;
    check(qualify(create.groups['table']!), create.groups['cols'], raw);
  }
}

/** {@link assertFitsHypertables} for TypeORM's `up`, on hypertables that already exist. */
export function assertUpFitsHypertables(f: GuardFacts<'typeorm' | 'converting'>): void {
  assertFitsHypertables(f, 'up');
}

/** {@link assertFitsHypertables} for TypeORM's `down`, on every hypertable the migration leaves. */
export function assertDownFitsHypertables(f: GuardFacts<'typeorm' | 'converting'>): void {
  assertFitsHypertables(f, 'down');
}

// ---------------------------------------------------------------------------------------------
// composed stage

/**
 * TimescaleDB refuses to enable the columnstore (compression) on a table that has an exclusion
 * constraint. Replays the composed `up` in order from the catalog's exclusion constraints and
 * refuses when a statement enables the columnstore on a table that has one at that point.
 */
export function assertNoExclusionUnderColumnstore(f: ComposedFacts): void {
  if (!enablesColumnstore(f.composedUp)) return;
  const qualify = qualifierFor(f.defaultSchema);
  const exclusions = new Map<string, Set<string>>();
  const of = (table: string): Set<string> => {
    let set = exclusions.get(table);
    if (set === undefined) exclusions.set(table, (set = new Set()));
    return set;
  };
  for (const r of f.exclusions) of(r.table).add(r.name);
  for (const { sql: raw } of f.composedUp) {
    const sql = blankLiterals(raw);
    const dropConstraint = DROP_CONSTRAINT.exec(sql);
    if (dropConstraint?.groups !== undefined) {
      exclusions
        .get(qualify(dropConstraint.groups['table']!))
        ?.delete(parseQualified(dropConstraint.groups['name']!).name);
      continue;
    }
    const head = TABLE_HEAD.exec(sql);
    if (head?.groups === undefined) continue;
    const table = qualify(head.groups['table']!);
    // A renamed table keeps its constraints (renamedFrom).
    const renamed = RENAME_TO.exec(sql);
    if (renamesTable(renamed) && renamed?.groups !== undefined) {
      const set = exclusions.get(table);
      exclusions.delete(table);
      const to = `${keySchema(table)}.${parseQualified(renamed.groups['to']!).name}`;
      if (set !== undefined) exclusions.set(to, set);
      continue;
    }
    for (const m of sql.matchAll(EXCLUDE_CONSTRAINT)) {
      of(table).add(parseQualified(m.groups!['name']!).name);
    }
    const present = [...(exclusions.get(table) ?? [])];
    if (ENABLE_COLUMNSTORE.test(sql) && present.length > 0) {
      throw refusal(
        'exclusion-under-columnstore',
        `The migration enables the columnstore (compression) on "${table}", which has the ` +
          `exclusion constraint(s) ${present.map((n) => `"${n}"`).join(', ')}. TimescaleDB does ` +
          `not support exclusion constraints on a hypertable with the columnstore, so the ` +
          `migration would fail:\n  • ${raw}\nRemove the @Exclusion, or the columnstore option.`,
        { table, exclusions: present, statement: raw },
      );
    }
  }
}

/**
 * A `catalog` registry entry. `check` is typed against exactly the facts `needs` names, so a guard
 * that reads a fact it did not declare does not compile (`NoInfer`: `needs` alone decides `K`).
 */
function catalogGuard<const K extends CatalogFactKey>(
  name: string,
  needs: readonly K[],
  check: (f: NoInfer<GuardFacts<K>>) => void,
): ComposeGuard {
  return { name, stage: 'catalog', needs, check };
}

/**
 * Every refusal `generateComposedMigration` applies, in the order it applies them. Each `name` is
 * the `context.guard` of the error it throws. The catalog guards keep the order, and with `needs`
 * the reads, of the inline checks they replaced (#312): the first refusal that can be established
 * is the one reported.
 */
export const COMPOSE_GUARDS: readonly ComposeGuard[] = [
  { name: 'blocking-advisory', stage: 'plan', check: assertNoBlockingAdvisories },
  { name: 'refused-step', stage: 'plan', check: assertNoRefusedSteps },
  catalogGuard('rename-target-occupied', ['occupiedRenameTargets'], assertRenameTargetsFree),
  catalogGuard('rename-source-in-use', [], assertRenameSourcesUnused),
  catalogGuard('rename-not-alone', ['typeorm'], assertRenameStandsAlone),
  catalogGuard('conversion-target-missing', ['typeorm', 'fresh'], assertConversionTargetsExist),
  catalogGuard('converted-table-populated', ['populated'], assertConvertedTablesEmpty),
  catalogGuard('unconvertible-table', ['convertingRelations'], assertConvertibleTables),
  catalogGuard(
    'unique-without-partitioning',
    ['typeorm', 'convertingUniques'],
    assertUniquesAllowConversion,
  ),
  catalogGuard('auto-indexes-unchanged', ['catalog', 'catalogAgain'], assertAutoIndexesUnchanged),
  catalogGuard(
    'declared-auto-index-touched',
    ['catalog', 'typeorm'],
    assertDeclaredAutoIndexesUntouched,
  ),
  catalogGuard(
    'constraint-takes-index-name',
    ['catalog', 'typeorm'],
    assertNoConstraintTakesAnIndexName,
  ),
  catalogGuard('hypertable-fit-up', ['typeorm', 'converting'], assertUpFitsHypertables),
  catalogGuard('hypertable-fit-down', ['typeorm', 'converting'], assertDownFitsHypertables),
  {
    name: 'exclusion-under-columnstore',
    stage: 'composed',
    check: assertNoExclusionUnderColumnstore,
  },
];

/** Run the `plan` guards, in {@link COMPOSE_GUARDS} order. The first refusal throws. */
export function runPlanGuards(facts: PlanFacts): void {
  for (const guard of COMPOSE_GUARDS) if (guard.stage === 'plan') guard.check(facts);
}

/**
 * Run the `catalog` guards in {@link COMPOSE_GUARDS} order, loading each fact when the first guard
 * that needs it runs. The first refusal throws. Returns every fact, loading any no guard needed.
 */
export async function runCatalogGuards(
  base: CatalogBase,
  loaders: CatalogLoaders,
): Promise<CatalogFacts> {
  const pending = new Map<CatalogFactKey, Promise<unknown>>();
  const values: Partial<Record<CatalogFactKey, unknown>> = {};
  const load: LoadFact = <K extends CatalogFactKey>(key: K): Promise<CatalogFacts[K]> => {
    let read = pending.get(key);
    if (read === undefined) {
      read = loaders[key](load).then((value) => {
        values[key] = value;
        return value;
      });
      pending.set(key, read);
    }
    return read as Promise<CatalogFacts[K]>;
  };
  for (const guard of COMPOSE_GUARDS) {
    if (guard.stage !== 'catalog') continue;
    const given: Partial<Record<CatalogFactKey, unknown>> = {};
    for (const key of guard.needs) given[key] = await load(key);
    // Only what it declared: a guard that reads an undeclared fact fails its unit test.
    guard.check({ ...base, ...given } as CatalogFacts);
  }
  for (const key of CATALOG_FACT_KEYS) await load(key);
  return { ...base, ...values } as CatalogFacts;
}

/** Run the `composed` guards, in {@link COMPOSE_GUARDS} order. The first refusal throws. */
export function runComposedGuards(facts: ComposedFacts): void {
  for (const guard of COMPOSE_GUARDS) if (guard.stage === 'composed') guard.check(facts);
}
