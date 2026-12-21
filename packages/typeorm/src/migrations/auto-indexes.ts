import type { DataSource } from 'typeorm';
import type { HypertableState } from '@blueprime/timescaledb-core';
import { TimescaleError, TimescaleErrorCode } from '@blueprime/timescaledb-core';
import { splitCatalogKey } from './sql-grammar.js';

/**
 * Read the REAL names of the indexes `create_hypertable()` made — #286.
 *
 * Reconstructing the name (`<table>_<time>_idx`) is right for a hypertable this migration creates,
 * because nothing exists yet to read. For a hypertable that already exists it can be wrong: when a
 * user's index already held `readings_time_idx`, Postgres named TimescaleDB's `readings_time_idx1`,
 * so the reconstructed name protects the user's index and leaves the real one to TypeORM's `DROP`.
 * Only the catalog knows, so for existing hypertables this module asks it.
 *
 * TimescaleDB records no flag on the index it made, so the index is identified by SHAPE. Measured on
 * 2.18.0-pg16 and 2.29.1-pg18 (identical), `create_hypertable` creates:
 *
 * - `(time DESC)` — unless an index whose only key is the time column already exists, in which
 *   case it creates nothing;
 * - `(space ASC, time DESC)` as well, but only for the legacy `partitioning_column =>` form.
 *
 * A candidate is therefore a plain btree index — not unique, not the primary key, no expression,
 * predicate or INCLUDE column — whose keys are exactly one of those shapes.
 *
 * A candidate whose NAME an entity declares is set aside, not protected: TypeORM manages a declared
 * index, so it is neither TimescaleDB's to defend nor ambiguous. But "declared" does not mean
 * "TypeORM will leave it alone" — `RdbmsSchemaBuilder` REPLACES a declared index whose definition
 * differs (columns, uniqueness, spatial, access method), and ignores one marked
 * `synchronize: false`. Re-implementing that comparison here would drift from TypeORM's, so the
 * question goes to TypeORM itself: `generateComposedMigration` refuses if TypeORM's own diff touches
 * a set-aside candidate. Then `@Index('readings_time_idx', ['value'])` on a hypertable whose auto
 * index holds that name is refused, while a matching or non-synchronized declaration passes.
 *
 * - One candidate per shape: that is the auto index.
 * - None: nothing to protect (`create_default_indexes => false`).
 * - Two or more: REFUSE. Guessing wrong either drops TimescaleDB's index or silently keeps one of
 *   the user's; refusing is the only answer that is visible.
 *
 * One case is indistinguishable by design: an undeclared `(time DESC)` index the user created BEFORE
 * `create_hypertable`. TimescaleDB itself treats it as the time index and skips its own, so it is
 * protected here too — and the composer reports it among the filtered statements, never silently.
 */

/** One index row as read from `pg_index`. Exported for the unit tests of {@link classifyAutoIndexes}. */
export interface CatalogIndexRow {
  readonly schema: string;
  readonly table: string;
  readonly name: string;
  readonly method: string;
  readonly unique: boolean;
  readonly primary: boolean;
  readonly expression: boolean;
  readonly predicate: boolean;
  /** Key columns, in order. `null` for an expression key. */
  readonly keys: readonly (string | null)[];
  /** Total columns including INCLUDE columns. */
  readonly totalColumns: number;
  /** Per key: `true` when DESC. */
  readonly descending: readonly boolean[];
}

const INDEX_SQL = `
SELECT n.nspname AS "schema", t.relname AS "table", c.relname AS "name", am.amname AS "method",
       i.indisunique AS "unique", i.indisprimary AS "primary",
       (i.indexprs IS NOT NULL) AS "expression", (i.indpred IS NOT NULL) AS "predicate",
       i.indnatts::int AS "totalColumns",
       -- int2vector subscripts start at 0; only the first indnkeyatts entries are KEY columns.
       ARRAY(SELECT a.attname::text
               FROM generate_series(0, i.indnkeyatts - 1) AS s(k)
               LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[s.k]
              ORDER BY s.k) AS "keys",
       ARRAY(SELECT (i.indoption[s.k] & 1) = 1
               FROM generate_series(0, i.indnkeyatts - 1) AS s(k)
              ORDER BY s.k) AS "descending"
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_class t ON t.oid = i.indrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  JOIN pg_am am ON am.oid = c.relam
 WHERE (n.nspname, t.relname) IN (SELECT * FROM unnest($1::text[], $2::text[]))
 ORDER BY n.nspname, t.relname, c.relname`;

/** What {@link classifyAutoIndexes} found on one hypertable. */
export interface AutoIndexClassification {
  /** Schema-qualified auto-index names, to protect. */
  readonly owned: readonly string[];
  /**
   * Schema-qualified candidates whose name an entity declares — set aside, and safe only while
   * TypeORM's diff leaves them untouched.
   */
  readonly declared: readonly string[];
}

/** A hypertable as {@link classifyAutoIndexes} needs it: qualified, with its dimension columns. */
export interface AutoIndexTarget {
  readonly schema: string;
  readonly table: string;
  readonly timeColumn: string;
  readonly spaceColumns: readonly string[];
}

/**
 * Pick the auto indexes out of one hypertable's catalog rows. Pure, so every shape the spike
 * observed is pinned by a unit test without a database.
 *
 * @param declared Schema-qualified names (`schema.name`) of indexes some entity declares.
 * @throws {TimescaleError} `MIGRATION_REFUSED` (guard `ambiguous-auto-index`) when one shape has two
 *   or more undeclared candidates.
 */
export function classifyAutoIndexes(
  target: AutoIndexTarget,
  rows: readonly CatalogIndexRow[],
  declared: ReadonlySet<string>,
): AutoIndexClassification {
  const plain = rows.filter(
    (r) =>
      r.schema === target.schema &&
      r.table === target.table &&
      r.method === 'btree' &&
      !r.unique &&
      !r.primary &&
      !r.expression &&
      !r.predicate &&
      r.totalColumns === r.keys.length,
  );

  const shapes: {
    readonly label: string;
    readonly keys: readonly string[];
    readonly desc: readonly boolean[];
  }[] = [
    { label: `(${target.timeColumn} DESC)`, keys: [target.timeColumn], desc: [true] },
    ...target.spaceColumns.map((space) => ({
      label: `(${space}, ${target.timeColumn} DESC)`,
      keys: [space, target.timeColumn],
      desc: [false, true],
    })),
  ];

  const found: string[] = [];
  const setAside: string[] = [];
  for (const shape of shapes) {
    const shaped = plain.filter(
      (r) =>
        r.keys.length === shape.keys.length &&
        r.keys.every((k, i) => k === shape.keys[i]) &&
        r.descending.every((d, i) => d === shape.desc[i]),
    );
    const matches: CatalogIndexRow[] = [];
    for (const r of shaped) {
      const qualified = `${r.schema}.${r.name}`;
      if (declared.has(qualified)) setAside.push(qualified);
      else matches.push(r);
    }
    if (matches.length > 1) {
      const names = matches.map((m) => `"${m.schema}"."${m.name}"`).join(', ');
      throw new TimescaleError(
        TimescaleErrorCode.MIGRATION_REFUSED,
        `Cannot tell which index on hypertable "${target.schema}"."${target.table}" ` +
          `create_hypertable() made: ${names} all have the shape ${shape.label} and no entity ` +
          `declares them. Composing would either let TypeORM drop TimescaleDB's index or keep one ` +
          `of yours without saying so. Declare yours with @Index (or drop the duplicate) and re-run.`,
        {
          guard: 'ambiguous-auto-index',
          hypertable: `${target.schema}.${target.table}`,
          candidates: matches.map((m) => m.name),
        },
      );
    }
    if (matches.length === 1) found.push(`${matches[0]!.schema}.${matches[0]!.name}`);
  }
  return { owned: found, declared: setAside };
}

/** What {@link readCatalogAutoIndexes} found. */
export interface CatalogAutoIndexes {
  /** Auto-index names per schema-qualified hypertable; an entry means "the catalog was asked". */
  readonly owned: ReadonlyMap<string, readonly string[]>;
  /** Auto-shaped indexes an entity declares by name, set aside rather than protected. */
  readonly declared: readonly string[];
}

/**
 * Read the auto-index names of every EXISTING hypertable, keyed by schema-qualified hypertable.
 *
 * Every hypertable passed in gets an entry, even an empty one: an entry means "the catalog was
 * asked", which is what stops the caller falling back to reconstruction for it.
 */
export async function readCatalogAutoIndexes(
  dataSource: DataSource,
  hypertables: readonly HypertableState[],
  declared: ReadonlySet<string>,
  defaultSchema: string,
): Promise<CatalogAutoIndexes> {
  const result = new Map<string, readonly string[]>();
  const setAside: string[] = [];
  if (hypertables.length === 0) return { owned: result, declared: setAside };

  const targets: AutoIndexTarget[] = hypertables.map((ht) => {
    const parsed = splitCatalogKey(ht.table);
    const schema = parsed.schema ?? defaultSchema;
    const table = parsed.name;
    const time = ht.dimensions.find((d) => d.kind === 'time');
    return {
      schema,
      table,
      timeColumn: time?.column ?? '',
      spaceColumns: ht.dimensions.filter((d) => d.kind === 'space').map((d) => d.column),
    };
  });

  const rows = (await dataSource.query(INDEX_SQL, [
    targets.map((t) => t.schema),
    targets.map((t) => t.table),
  ])) as CatalogIndexRow[];

  for (const target of targets) {
    // No time dimension cannot happen for a real hypertable; record "asked, nothing found".
    if (target.timeColumn === '') {
      result.set(`${target.schema}.${target.table}`, []);
      continue;
    }
    const found = classifyAutoIndexes(target, rows, declared);
    result.set(`${target.schema}.${target.table}`, found.owned);
    setAside.push(...found.declared);
  }
  return { owned: result, declared: setAside };
}
