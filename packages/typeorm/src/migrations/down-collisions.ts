import type { HypertableState } from '@blueprime/timescaledb-core';
import type { ComposedMigration } from './compose.js';
import { exclusionColumns, type Statement } from './compose-guards.js';
import { refusal } from './refusal.js';
import {
  CREATE_INDEX,
  DROP_CONSTRAINT,
  DROP_INDEX,
  EXCLUDE_CONSTRAINT,
  INDEX_BACKED_CONSTRAINT,
  KEY_CONSTRAINT,
  TABLE_HEAD,
  VIEW_HEAD,
  blankLiterals,
  isSingleColumnIndex,
  keyName,
  keySchema,
  parseBlankedQualified as parseQualified,
  qualifiedKey,
} from './sql-grammar.js';
import type { FilterMode } from './typeorm-filter.js';
import { makeObjectName } from './typeorm-filter.js';

/**
 * Make `down` safe against the time index a CONVERTED table gets — pure, over catalog facts the
 * caller has read (#312).
 *
 * Converting an existing table: TypeORM's `up` runs first, then `create_hypertable()` creates its
 * time index. `down` never undoes the conversion (this package's TimescaleDB inverses are
 * non-destructive), so that index is still there when TypeORM's inverses run. Any inverse that
 * creates an index under the SAME name fails, and with it the rollback. Typically the user's own
 * `readings_time_idx` (or a `UNIQUE` constraint of that name), dropped by `up`, recreated by `down`.
 *
 * {@link predictAutoIndexNames} predicts, from the catalog and TypeORM's `up`, for each converted
 * table:
 *   1. WHETHER create_hypertable() makes an index: not if an index whose only key is the time column
 *      survives `up` or is created by it (plain or constraint-backed; `DROP CONSTRAINT` removes a
 *      constraint's index, `ADD CONSTRAINT ... UNIQUE|PRIMARY KEY` creates one);
 *   2. its exact NAME: Postgres's ChooseRelationName — `<table>_<time>_idx`, else `_idx1`, `_idx2`,
 *      ... — against the relation names `up` leaves taken in that schema.
 *
 * {@link withoutDownCollisions} then treats an inverse that creates an index under that name as:
 *   - a plain (non-unique) `CREATE INDEX`: removed and reported in `filtered` — rolling back keeps
 *     the hypertable's time index in its place; `'strict'` mode refuses instead of removing;
 *   - a `CREATE UNIQUE INDEX` or a `UNIQUE` / `PRIMARY KEY` / `EXCLUDE` constraint: always refused.
 *     Removing it would silently lose a uniqueness guarantee on rollback.
 */

/** Catalog facts {@link predictAutoIndexNames} needs. */
export interface DownCollisionCatalog {
  /** Every relation name (`schema.name`) in the schemas of the converted tables. */
  readonly relations: readonly string[];
  /** The index behind each primary-key, unique and exclusion constraint in those schemas. */
  readonly constraintIndexes: readonly {
    readonly table: string;
    readonly constraint: string;
    readonly index: string;
  }[];
  /** Per converted table, its existing indexes whose only key is the time column. */
  readonly timeIndexes: ReadonlyMap<string, readonly string[]>;
}

/** The converted table a predicted auto index belongs to, and its time column. */
export interface AutoIndexOwner {
  readonly table: string;
  readonly column: string;
}

/** One index as the catalog has it, read for each predicted auto-index name. */
export interface LiveIndex {
  readonly name: string;
  readonly table: string;
  readonly method: string;
  readonly natts: number;
  readonly unique: boolean;
  readonly expression: boolean;
  readonly partial: boolean;
  /** Whether the key column uses its type's default b-tree operator class (its sort order). */
  readonly defaultOpclass: boolean | null;
  readonly column: string | null;
}

/**
 * The name each converted table's time index will get, when create_hypertable() makes one:
 * schema-qualified index name → the converted table that will own it.
 */
export function predictAutoIndexNames(
  up: readonly Statement[],
  converted: readonly HypertableState[],
  catalog: DownCollisionCatalog,
  defaultSchema: string,
): Map<string, AutoIndexOwner> {
  const qualify = (raw: string): string => qualifiedKey(parseQualified(raw), defaultSchema);
  const constraintIndex = new Map(
    catalog.constraintIndexes.map((r) => [`${r.table}|${r.constraint}`, r.index]),
  );

  // Replay `up`: which names stay taken, which indexes go, which time indexes are created.
  const taken = new Set(catalog.relations);
  const droppedIndexes = new Set<string>();
  const createdIndexes: { table: string; name: string; cols: string | undefined }[] = [];
  for (const { sql: raw } of up) {
    const sql = blankLiterals(raw);
    const drop = DROP_INDEX.exec(sql);
    if (drop?.groups !== undefined) {
      const name = qualify(drop.groups['name']!);
      taken.delete(name);
      droppedIndexes.add(name);
      continue;
    }
    const dropConstraint = DROP_CONSTRAINT.exec(sql);
    if (dropConstraint?.groups !== undefined) {
      const table = qualify(dropConstraint.groups['table']!);
      const index = constraintIndex.get(
        `${table}|${parseQualified(dropConstraint.groups['name']!).name}`,
      );
      if (index !== undefined) {
        taken.delete(index);
        droppedIndexes.add(index);
      }
      continue;
    }
    const head = TABLE_HEAD.exec(sql);
    if (head?.groups !== undefined) {
      const table = qualify(head.groups['table']!);
      if (/^\s*CREATE\b/i.test(sql)) taken.add(table);
      for (const m of sql.matchAll(KEY_CONSTRAINT)) {
        const name = `${keySchema(table)}.${parseQualified(m.groups!['name']!).name}`;
        taken.add(name);
        createdIndexes.push({ table, name, cols: m.groups!['cols'] });
      }
      // An exclusion constraint's backing index takes its name in the schema's relation
      // namespace, and one on the time column alone makes create_hypertable() skip its own.
      for (const m of sql.matchAll(EXCLUDE_CONSTRAINT)) {
        const name = `${keySchema(table)}.${parseQualified(m.groups!['name']!).name}`;
        taken.add(name);
        createdIndexes.push({ table, name, cols: exclusionColumns(m.groups!['body']) });
      }
      continue;
    }
    // Views share the relation namespace with indexes (@ViewEntity).
    const view = VIEW_HEAD.exec(sql);
    if (view?.groups !== undefined) {
      const name = qualify(view.groups['name']!);
      if (view.groups['drop'] === undefined) taken.add(name);
      else taken.delete(name);
      continue;
    }
    const create = CREATE_INDEX.exec(sql);
    if (create?.groups !== undefined) {
      const table = qualify(create.groups['table']!);
      const name = `${keySchema(table)}.${parseQualified(create.groups['name']!).name}`;
      taken.add(name);
      createdIndexes.push({ table, name, cols: create.groups['cols'] });
    }
  }

  const autoNames = new Map<string, AutoIndexOwner>();
  for (const ht of converted) {
    const column = ht.dimensions.find((d) => d.kind === 'time')?.column;
    if (column === undefined) continue;
    const isTimeOnly = (cols: string | undefined): boolean => isSingleColumnIndex(cols, column);
    const existing = catalog.timeIndexes.get(ht.table) ?? [];
    const survives = existing.some((name) => !droppedIndexes.has(name));
    const created = createdIndexes.some((c) => c.table === ht.table && isTimeOnly(c.cols));
    if (survives || created) continue; // create_hypertable() skips its own index

    // Postgres ChooseRelationName(): label "idx", then "idx1", "idx2", ... until the name is free.
    const schema = keySchema(ht.table);
    for (let pass = 0; ; pass++) {
      const name = `${schema}.${makeObjectName(keyName(ht.table), column, pass === 0 ? 'idx' : `idx${pass}`)}`;
      if (!taken.has(name)) {
        autoNames.set(name, { table: ht.table, column });
        taken.add(name);
        break;
      }
    }
  }
  return autoNames;
}

/**
 * Whether a `CREATE INDEX` (blanked by {@link blankLiterals}) builds what create_hypertable()
 * leaves under the auto name: a non-unique b-tree on exactly the owner's time column, with no
 * predicate and no `INCLUDE`. Direction and NULLS ordering do not matter — a b-tree scans both ways.
 */
export function equivalentToAutoIndex(
  groups: Record<string, string | undefined>,
  auto: AutoIndexOwner,
  qualify: (raw: string) => string,
): boolean {
  if (qualify(groups['table']!) !== auto.table) return false;
  const using = groups['using'];
  if (using !== undefined && using.toLowerCase() !== 'btree') return false;
  const cols = groups['cols'];
  if (cols === undefined) return false;
  // Everything after the column list: a predicate, INCLUDE, or storage options change what it is.
  if (/\b(?:WHERE|INCLUDE)\b/i.test(groups['rest'] ?? '')) return false;
  return isSingleColumnIndex(cols, auto.column);
}

/**
 * The catalog half of {@link equivalentToAutoIndex}: the live index is a non-unique b-tree on the
 * owner's time column alone — one attribute in total (so no `INCLUDE`), no expression, no
 * predicate, the default operator class (TypeORM's rebuilt statement drops a custom one). An index
 * the catalog does not show cannot be proven equivalent.
 */
export function liveEquivalentToAutoIndex(
  live: LiveIndex | undefined,
  auto: AutoIndexOwner,
): boolean {
  return (
    live !== undefined &&
    live.table === auto.table &&
    live.method === 'btree' &&
    Number(live.natts) === 1 &&
    !live.unique &&
    !live.expression &&
    !live.partial &&
    live.defaultOpclass === true &&
    live.column === auto.column
  );
}

/**
 * Remove, or refuse, each `down` statement that would recreate an index under a predicted
 * auto-index name (see the module comment). `liveIndexes` is the catalog's view of each such name:
 * TypeORM rebuilds the inverse from its own index metadata, which is lossy (an expression column is
 * simply absent from its pg_attribute join), so its text alone cannot prove the index is the plain
 * time index; the catalog can. `up` drops the index, so it exists live when this is generated.
 */
export function withoutDownCollisions(
  migration: ComposedMigration,
  autoNames: ReadonlyMap<string, AutoIndexOwner>,
  liveIndexes: ReadonlyMap<string, LiveIndex>,
  defaultSchema: string,
  mode: FilterMode,
): ComposedMigration {
  if (autoNames.size === 0) return migration;
  const qualify = (raw: string): string => qualifiedKey(parseQualified(raw), defaultSchema);

  const removed: ComposedMigration['filtered'][number][] = [];
  const refuse = (
    cause: 'constraint' | 'unique-index' | 'not-equivalent' | 'strict',
    owner: string,
    name: string,
    sql: string,
    why: string,
  ): never => {
    throw refusal(
      'down-collision',
      `This migration converts ${owner}, and create_hypertable() will create its time index as ` +
        `"${name}". TypeORM's down would create an index under that same name, so the rollback ` +
        `would fail:\n  • ${sql}\n${why}`,
      { cause, table: owner, index: name, statement: sql },
    );
  };
  const down = migration.down.filter((statement) => {
    const raw = statement.sql;
    const sql = blankLiterals(raw);
    const head = TABLE_HEAD.exec(sql);
    if (head?.groups !== undefined) {
      const schema = keySchema(qualify(head.groups['table']!));
      for (const m of sql.matchAll(INDEX_BACKED_CONSTRAINT)) {
        const name = `${schema}.${parseQualified(m.groups!['name']!).name}`;
        const owner = autoNames.get(name)?.table;
        if (owner === undefined) continue;
        refuse(
          'constraint',
          owner,
          name,
          raw,
          'Dropping that inverse would lose the constraint on rollback. Rename the constraint in ' +
            'a migration of its own first, then convert the table.',
        );
      }
      return true;
    }
    const create = CREATE_INDEX.exec(sql);
    if (create?.groups === undefined) return true;
    const schema = keySchema(qualify(create.groups['table']!));
    const name = `${schema}.${parseQualified(create.groups['name']!).name}`;
    const auto = autoNames.get(name);
    if (auto === undefined) return true;
    const owner = auto.table;
    if (/^\s*CREATE\s+UNIQUE\b/i.test(sql)) {
      refuse(
        'unique-index',
        owner,
        name,
        raw,
        'Dropping that inverse would lose a unique index on rollback. Rename the index in a ' +
          'migration of its own first, then convert the table.',
      );
    }
    // Removing the inverse is only lossless when the index it recreates is the one create_hypertable()
    // will leave under that name anyway: a plain b-tree on the owner's time column alone. Anything
    // else — another table's index that happens to hold the name, other columns, a partial, INCLUDE
    // or non-b-tree index — would vanish on rollback without an equivalent left behind (#298).
    if (
      !equivalentToAutoIndex(create.groups, auto, qualify) ||
      !liveEquivalentToAutoIndex(liveIndexes.get(name), auto)
    ) {
      refuse(
        'not-equivalent',
        owner,
        name,
        raw,
        'Dropping that inverse would lose an index that is not equivalent to the time index ' +
          'create_hypertable() creates. Rename the index in a migration of its own first, then ' +
          'convert the table.',
      );
    }
    if (mode === 'strict') {
      refuse(
        'strict',
        owner,
        name,
        raw,
        'Strict mode removes nothing. Rename your index first, or generate without strict mode ' +
          'to drop that inverse.',
      );
    }
    removed.push({
      statement,
      side: 'down',
      object: name,
      reason:
        'would recreate an index under the name create_hypertable() gives the time index of a ' +
        'table this migration converts; down does not undo the conversion, so the name stays taken',
    });
    return false;
  });
  return removed.length === 0
    ? migration
    : { ...migration, down, filtered: [...migration.filtered, ...removed] };
}
