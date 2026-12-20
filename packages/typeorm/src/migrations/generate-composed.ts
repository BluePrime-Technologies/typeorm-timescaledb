import type { DataSource } from 'typeorm';
import {
  TimescaleError,
  TimescaleErrorCode,
  classifyOperation,
  quoteIdent,
  type HypertableState,
  type SchemaStateIR,
} from '@blueprime/timescaledb-core';
import { describeOperation } from '../cli/format-plan.js';
import { connectionSearchSchema } from '../runtime/default-schema.js';
import { previewPushPlan } from '../runtime/push.js';
import { readCatalogAutoIndexes } from './auto-indexes.js';
import { composeMigration, type ComposedMigration } from './compose.js';
import { planToMigration } from './generate.js';
import { readTypeormDiff } from './typeorm-diff.js';
import type { FilterMode } from './typeorm-filter.js';
import {
  classifyTypeormStatement,
  createdTableKeys,
  makeObjectName,
  parseQualified as parseQualifiedName,
  timescaleOwnedObjects,
} from './typeorm-filter.js';
import type { QualifiedName } from './typeorm-filter.js';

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
 * @throws {TimescaleError} `INVALID_ARGUMENT` for every refusal above, or an uninitialized DataSource.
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
  const defaultSchema = resolveComposeSchema(dataSource, options.defaultSchema);

  // TimescaleDB's half: the same plan `check` shows, so the two can never disagree. Ownership below
  // is derived from the SAME current/desired states the plan came from — one view of the database.
  const { plan, current, desired } = await previewPushPlan(dataSource, caggOption);
  const advisories = plan.advisories ?? [];

  const blocking = advisories.filter((a) => a.kind === 'not-expressible');
  if (blocking.length > 0) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `The database has drift this engine cannot write as a migration, so a migration generated ` +
        `now would leave it in place while looking complete:\n` +
        blocking.map((a) => `  • ${a.object}: ${a.detail}`).join('\n'),
      { advisories: blocking },
    );
  }

  const refused = plan.steps.filter(
    (s) => classifyOperation(s.operation).safety === 'refuse-by-default',
  );
  if (refused.length > 0) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `The plan contains ${refused.length} step(s) classified refuse-by-default, which a ` +
        `committed migration would run without the opt-in they require:\n` +
        refused
          .map(
            (s) =>
              `  • ${describeOperation(s.operation)} — ${classifyOperation(s.operation).reason}`,
          )
          .join('\n') +
        `\nApply them deliberately with \`push --apply --allow-refused\`, then generate again.`,
      { steps: refused.map((s) => s.operation.kind) },
    );
  }

  const timescale = planToMigration(plan, {
    ...(options.name !== undefined && { name: options.name }),
    ...(options.timestamp !== undefined && { timestamp: options.timestamp }),
  });

  // What TimescaleDB owns: every hypertable that exists OR is about to. Existing ones take their
  // auto-index names from the catalog (#286); new ones are reconstructed.
  const declared = declaredIndexNames(dataSource, defaultSchema);
  const catalog = await readCatalogAutoIndexes(
    dataSource,
    current.hypertables,
    declared,
    defaultSchema,
  );
  // A hypertable about to be created from a table that ALREADY exists has no auto index yet: record
  // "asked, none" so reconstruction cannot claim the user's index (see existingOrdinaryTables).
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
  const occupied = await existingRelations(dataSource, renameTargets);
  if (occupied.length > 0) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `The migration would rename a hypertable to ${occupied.map((t) => `"${t}"`).join(', ')}, ` +
        `but a table, view or other relation of that name already exists, so the rename would fail on apply. Drop or ` +
        `rename that table first, or remove the stale renamedFrom declaration.`,
      { tables: occupied },
    );
  }
  const renameSources = operations.flatMap((o) =>
    o.kind === 'renameHypertable' ? [planKey(o.from)] : [],
  );
  // A table TypeORM keeps in sync under a name this migration renames away: TypeORM sees the
  // existing table and creates nothing, so after the rename that entity has no table (or, for a
  // new hypertable, nothing to convert).
  const synchronized = new Set([
    ...toCreate,
    ...dataSource.entityMetadatas
      .filter((m) => m.synchronize !== false && m.tableType !== 'view')
      .map((m) => `${m.schema ?? defaultSchema}.${m.tableName}`),
  ]);
  const reused = renameSources.filter((t) => synchronized.has(t));
  if (reused.length > 0) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `The migration would rename ${reused.map((t) => `"${t}"`).join(', ')} away while an entity ` +
        `still uses that name. TypeORM's diff sees the existing table and creates nothing, so ` +
        `after the rename that entity would have no table. Do the rename in a migration of its ` +
        `own first, then generate again for the new entity.`,
      { tables: reused },
    );
  }
  const converting = await existingOrdinaryTables(dataSource, [...toCreate]);
  const typeorm = await readTypeormDiff(dataSource);
  assertRenameStandsAlone(typeorm.up, renameSources, renameTargets);
  const fresh = desired.hypertables.filter(
    (h) => toCreate.has(h.table) && !converting.includes(h.table),
  );
  assertConversionTargetsExist(typeorm.up, fresh, defaultSchema);
  await assertConvertedTablesEmpty(dataSource, converting);
  await assertConvertibleTables(dataSource, converting);
  // Every hypertable the migration leaves: those it creates, and those that exist (TypeORM may add
  // a unique index to one).
  await assertUniquesAllowConversion(
    dataSource,
    typeorm.up,
    // Merged: an existing hypertable mapped by an ordinary entity (no @Hypertable) is absent from
    // the desired state but is still a hypertable TypeORM may add a unique index to.
    mergeStates(current, desired, defaultSchema).hypertables,
    toCreate,
    converting,
    defaultSchema,
  );

  const catalogAutoIndexes = new Map(catalog.owned);
  for (const t of converting) catalogAutoIndexes.set(t, []);
  // A NEW table whose TypeORM `up` already creates another index on the time column alone gets no
  // auto index (create_hypertable() skips its own): nothing of that name is TimescaleDB's.
  for (const t of tablesWithOwnTimeIndex(typeorm.up, fresh, defaultSchema)) {
    catalogAutoIndexes.set(t, []);
  }
  const owned = timescaleOwnedObjects(mergeStates(current, desired, defaultSchema), {
    defaultSchema,
    catalogAutoIndexes,
  });

  // The catalog and TypeORM's diff are separate reads. If an auto index was renamed or replaced in
  // between, TypeORM's diff names an index the ownership set does not, and its DROP would survive.
  // One re-read closes that window cheaply: the identities must not have moved.
  const again = await readCatalogAutoIndexes(
    dataSource,
    current.hypertables,
    declared,
    defaultSchema,
  );
  if (fingerprint(again) !== fingerprint(catalog)) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      'The indexes create_hypertable() made changed while the migration was being generated ' +
        '(another session altered them). Nothing was generated; run it again once the schema is ' +
        'not being changed.',
    );
  }

  assertDeclaredAutoIndexesUntouched(typeorm.up, catalog.declared, defaultSchema);
  assertNoConstraintTakesAnIndexName(
    typeorm.up,
    [...[...catalog.owned.values()].flat(), ...catalog.declared],
    defaultSchema,
  );

  // Every hypertable the migration leaves stays one through a rollback (conversions are not undone),
  // so TypeORM's statements in BOTH directions must be ones TimescaleDB accepts on a hypertable.
  const allHypertables = mergeStates(current, desired, defaultSchema).hypertables;
  const convertedSet = new Set(converting);
  const qualifySql = (raw: string): string => {
    const q = parseQualified(raw);
    return `${q.schema ?? defaultSchema}.${q.name}`;
  };
  assertFitsHypertables(
    typeorm.up,
    allHypertables.filter((h) => !toCreate.has(h.table)),
    convertedSet,
    qualifySql,
    'up',
  );
  assertFitsHypertables(typeorm.down, allHypertables, convertedSet, qualifySql, 'down');

  const composed = await withoutDownCollisions(
    dataSource,
    composeMigration(typeorm, timescale, owned, {
      ...(options.mode !== undefined && { mode: options.mode }),
    }),
    desired.hypertables.filter((h) => converting.includes(h.table)),
    defaultSchema,
    options.mode ?? 'filter',
  );
  await assertNoExclusionUnderColumnstore(dataSource, composed.up, qualifySql);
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

/**
 * TimescaleDB refuses to enable the columnstore (compression) on a table that has an exclusion
 * constraint. Replays `up` in order from the catalog's exclusion constraints and refuses when a
 * statement enables the columnstore on a table that has one at that point.
 */
async function assertNoExclusionUnderColumnstore(
  dataSource: DataSource,
  up: readonly { readonly sql: string }[],
  qualify: (raw: string) => string,
): Promise<void> {
  if (!up.some(({ sql }) => ENABLE_COLUMNSTORE.test(blankLiterals(sql)))) return;
  const rows = (await dataSource.query(
    `SELECT n.nspname || '.' || t.relname AS "table", c.conname AS "name"
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE c.contype = 'x'`,
  )) as { table: string; name: string }[];
  const exclusions = new Map<string, Set<string>>();
  const of = (table: string): Set<string> => {
    let set = exclusions.get(table);
    if (set === undefined) exclusions.set(table, (set = new Set()));
    return set;
  };
  for (const r of rows) of(r.table).add(r.name);
  for (const { sql: raw } of up) {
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
    const renamed = RENAME_TABLE_TO.exec(sql);
    if (renamed?.groups !== undefined) {
      const set = exclusions.get(table);
      exclusions.delete(table);
      const to = `${table.slice(0, table.lastIndexOf('.'))}.${parseQualified(renamed.groups['to']!).name}`;
      if (set !== undefined) exclusions.set(to, set);
      continue;
    }
    for (const m of sql.matchAll(EXCLUDE_CONSTRAINT)) {
      of(table).add(parseQualified(m.groups!['name']!).name);
    }
    const present = [...(exclusions.get(table) ?? [])];
    if (ENABLE_COLUMNSTORE.test(sql) && present.length > 0) {
      throw new TimescaleError(
        TimescaleErrorCode.INVALID_ARGUMENT,
        `The migration enables the columnstore (compression) on "${table}", which has the ` +
          `exclusion constraint(s) ${present.map((n) => `"${n}"`).join(', ')}. TimescaleDB does ` +
          `not support exclusion constraints on a hypertable with the columnstore, so the ` +
          `migration would fail:\n  • ${raw}\nRemove the @Exclusion, or the columnstore option.`,
        { table, exclusions: present, statement: raw },
      );
    }
  }
}

/** `CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] "name" ON [ONLY] table`. */
const CREATE_INDEX_HEAD =
  /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?<name>"(?:[^"]|"")*"|[^\s(;]+)\s+ON\s+(?:ONLY\s+)?(?<table>"(?:[^"]|"")*"(?:\."(?:[^"]|"")*")*|[^\s(;]+)(?:\s+USING\s+\w+)?\s*(?:\((?<cols>[^()]*)\))?/i;
/** `ALTER TABLE [ONLY] table DROP CONSTRAINT [IF EXISTS] name`. */
const DROP_CONSTRAINT =
  /^\s*ALTER\s+TABLE\s+(?:ONLY\s+)?(?<table>"(?:[^"]|"")*"(?:\."(?:[^"]|"")*")*|[^\s(;]+)\s+DROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?(?<name>"(?:[^"]|"")*"|[^\s(;,]+)/i;
/** Every `CONSTRAINT name UNIQUE|PRIMARY KEY (cols)` in a statement: each creates index `name`. */
const KEY_CONSTRAINT =
  /\bCONSTRAINT\s+(?<name>"(?:[^"]|"")*"|[^\s(;,]+)\s+(?:UNIQUE|PRIMARY\s+KEY)\s*\((?<cols>[^()]*)\)/gi;
/** `CONSTRAINT name EXCLUDE [USING method] (elements)`; `body` absent when it nests parentheses. */
const EXCLUDE_CONSTRAINT =
  /\bCONSTRAINT\s+(?<name>"(?:[^"]|"")*"|[^\s(;,]+)\s+EXCLUDE\b(?:\s+USING\s+\w+)?\s*(?:\((?<body>[^()]*)\)(?!\s*\())?/gi;
/** Undoes blankLiterals()' shift of punctuation inside quoted identifiers. */
function unshift(text: string): string {
  return text.replace(/[\ue000-\ue07f]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xe000));
}

/** parseQualified() over text that may have passed through blankLiterals(). */
function parseQualified(raw: string, options?: { dropLast?: number }): QualifiedName {
  const q = parseQualifiedName(raw, options);
  return q.schema === undefined
    ? { name: unshift(q.name) }
    : { schema: unshift(q.schema), name: unshift(q.name) };
}

/** Postgres identifier characters (scan.l `ident_start` / `ident_cont`); bytes >= 0x80 count. */
const isIdentStart = (c: string | undefined): boolean =>
  c !== undefined && (/[A-Za-z_]/.test(c) || c.charCodeAt(0) > 0x7f);
const isIdentCont = (c: string | undefined): boolean =>
  isIdentStart(c) || (c !== undefined && /[0-9$]/.test(c));

/**
 * The statement with every string literal blanked (`''`) and every comment replaced by a space,
 * so that the SQL matchers below never read a default, CHECK text or comment as DDL. Follows the
 * Postgres lexer: quoted identifiers are kept whole (they may contain quotes or comment markers);
 * E'...' strings honour backslash escapes, standard strings only double their quotes;
 * `$tag$...$tag$` runs to its own closing tag (Unicode tags included); `--` comments end at the
 * line, and block comments nest. An unterminated literal or comment runs to the end.
 */
export function blankLiterals(sql: string): string {
  let out = '';
  let i = 0;
  const n = sql.length;
  const skipQuoted = (from: number, quote: string, backslash: boolean): number => {
    let j = from;
    while (j < n) {
      const c = sql[j]!;
      if (backslash && c === '\\') j += 2;
      else if (c === quote && sql[j + 1] === quote) j += 2;
      else if (c === quote) return j + 1;
      else j++;
    }
    return n;
  };
  while (i < n) {
    const c = sql[i]!;
    const afterIdent = i > 0 && isIdentCont(sql[i - 1]);
    if (c === '"') {
      const end = skipQuoted(i + 1, '"', false);
      // Punctuation inside the identifier is shifted into the private-use area, so no matcher
      // reads `"CONSTRAINT x UNIQUE (time)"` or `"value (raw)"` as syntax; parseQualified() below
      // shifts it back.
      out += sql
        .slice(i, end)
        .replace(/(?<=.)[^A-Za-z0-9_"\u0080-\uffff](?=[\s\S])/g, (ch) =>
          String.fromCharCode(0xe000 + ch.charCodeAt(0)),
        );
      i = end;
    } else if (c === '-' && sql[i + 1] === '-') {
      const eol = sql.indexOf('\n', i);
      out += ' ';
      i = eol < 0 ? n : eol;
    } else if (c === '/' && sql[i + 1] === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql.startsWith('/*', j)) {
          depth++;
          j += 2;
        } else if (sql.startsWith('*/', j)) {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      out += ' ';
      i = j;
    } else if (c === '$' && !afterIdent && (sql[i + 1] === '$' || isIdentStart(sql[i + 1]))) {
      let j = i + 1;
      while (j < n && sql[j] !== '$' && isIdentCont(sql[j])) j++;
      if (sql[j] !== '$') {
        out += c; // not a dollar quote, e.g. a positional parameter
        i++;
        continue;
      }
      const tag = sql.slice(i, j + 1);
      const close = sql.indexOf(tag, j + 1);
      out += "''";
      i = close < 0 ? n : close + tag.length;
    } else if ((c === 'e' || c === 'E') && sql[i + 1] === "'" && !afterIdent) {
      out += "''";
      i = skipQuoted(i + 2, "'", true);
    } else if (c === "'") {
      out += "''";
      i = skipQuoted(i + 1, "'", false);
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** An EXCLUDE body's elements (`col WITH op, ...`) as a column list; undefined when unparseable. */
function exclusionColumns(body: string | undefined): string | undefined {
  return body
    ?.split(',')
    .map((e) => e.replace(/\s+WITH\b[\s\S]*$/i, '').trim())
    .join(', ');
}
/** `CREATE [OR REPLACE] [MATERIALIZED] VIEW name` or `DROP [MATERIALIZED] VIEW [IF EXISTS] name`. */
const VIEW_HEAD =
  /^\s*(?:CREATE\s+(?:OR\s+REPLACE\s+)?|(?<drop>DROP)\s+)(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?<name>(?:"(?:[^"]|"")*"|[^\s(."]+)(?:\.(?:"(?:[^"]|"")*"|[^\s(."]+))?)/i;
/** `ALTER TABLE ... SET (timescaledb.enable_columnstore = true ...)` (or legacy `compress`). */
const ENABLE_COLUMNSTORE =
  /\btimescaledb\.(?:enable_columnstore|compress)\s*(?:=\s*(?:true|on|'true'|'on')\b|[,)])/i;
/** `... RENAME TO name` of an ALTER TABLE (not RENAME COLUMN / CONSTRAINT). */
const RENAME_TABLE_TO = new RegExp(
  String.raw`^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?` +
    String.raw`(?:"(?:[^"]|"")*"(?:\."(?:[^"]|"")*")*|[^\s(;]+)\s+RENAME\s+TO\s+(?<to>"(?:[^"]|"")*"|[^\s;,]+)`,
  'i',
);
/** `DROP COLUMN [IF EXISTS] column` (one per clause of an ALTER TABLE). */
const DROP_COLUMN = /\bDROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?(?<column>"(?:[^"]|"")*"|[^\s(;,]+)/gi;
/** `ALTER [COLUMN] column DROP NOT NULL`. */
const DROP_NOT_NULL =
  /\bALTER\s+(?:COLUMN\s+)?(?<column>"(?:[^"]|"")*"|[^\s(;,]+)\s+DROP\s+NOT\s+NULL\b/gi;
/** `ALTER TABLE [ONLY] table RENAME [COLUMN] from TO to`. */
const RENAME_COLUMN =
  /^\s*ALTER\s+TABLE\s+(?:ONLY\s+)?(?<table>"(?:[^"]|"")*"(?:\."(?:[^"]|"")*")*|[^\s(;]+)\s+RENAME\s+(?:COLUMN\s+)?(?<from>"(?:[^"]|"")*"|[^\s(;]+)\s+TO\s+(?<to>"(?:[^"]|"")*"|[^\s(;]+)\s*;?\s*$/i;
/** `DROP INDEX [CONCURRENTLY] [IF EXISTS] name`. */
const DROP_INDEX_HEAD =
  /^\s*DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(?<name>"(?:[^"]|"")*"(?:\."(?:[^"]|"")*")*|[^\s(;]+)/i;

/**
 * Make `down` safe against the time index a CONVERTED table gets.
 *
 * Converting an existing table: TypeORM's `up` runs first, then `create_hypertable()` creates its
 * time index. `down` never undoes the conversion (this package's TimescaleDB inverses are
 * non-destructive), so that index is still there when TypeORM's inverses run. Any inverse that
 * creates an index under the SAME name fails, and with it the rollback. Typically the user's own
 * `readings_time_idx` (or a `UNIQUE` constraint of that name), dropped by `up`, recreated by `down`.
 *
 * So for each converted table this predicts, from the catalog and TypeORM's `up`:
 *   1. WHETHER create_hypertable() makes an index: not if an index whose only key is the time column
 *      survives `up` or is created by it (plain or constraint-backed; `DROP CONSTRAINT` removes a
 *      constraint's index, `ADD CONSTRAINT ... UNIQUE|PRIMARY KEY` creates one);
 *   2. its exact NAME: Postgres's ChooseRelationName — `<table>_<time>_idx`, else `_idx1`, `_idx2`,
 *      ... — against the relation names `up` leaves taken in that schema.
 *
 * Independently of names, a unique index or `UNIQUE` / `PRIMARY KEY` constraint that `down` restores
 * on a converted table must include every partitioning column — the table is still a hypertable
 * then (see assertFitsHypertables).
 *
 * An inverse that creates an index under that name is then:
 *   - a plain (non-unique) `CREATE INDEX`: removed and reported in `filtered` — rolling back keeps
 *     the hypertable's time index in its place; `'strict'` mode refuses instead of removing;
 *   - a `CREATE UNIQUE INDEX` or a `UNIQUE` / `PRIMARY KEY` / `EXCLUDE` constraint: always refused.
 *     Removing it would silently drop a uniqueness guarantee on rollback.
 */
async function withoutDownCollisions(
  dataSource: DataSource,
  migration: ComposedMigration,
  converted: readonly HypertableState[],
  defaultSchema: string,
  mode: FilterMode,
): Promise<ComposedMigration> {
  if (converted.length === 0) return migration;
  const qualify = (raw: string): string => {
    const q = parseQualified(raw);
    return `${q.schema ?? defaultSchema}.${q.name}`;
  };
  const schemaOf = (key: string): string => key.slice(0, key.lastIndexOf('.'));
  const nameOf = (key: string): string => key.slice(key.lastIndexOf('.') + 1);

  // Relation names taken in each schema involved, and the index behind each constraint.
  const schemas = [...new Set(converted.map((h) => schemaOf(h.table)))];
  const relations = (await dataSource.query(
    `SELECT n.nspname || '.' || c.relname AS "name"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1::text[])`,
    [schemas],
  )) as { name: string }[];
  const constraintRows = (await dataSource.query(
    `SELECT n.nspname || '.' || t.relname AS "table", con.conname AS "constraint",
            n.nspname || '.' || ic.relname AS "index"
       FROM pg_constraint con
       JOIN pg_class t ON t.oid = con.conrelid
       JOIN pg_class ic ON ic.oid = con.conindid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = ANY($1::text[]) AND con.contype IN ('p', 'u', 'x') AND con.conindid <> 0`,
    [schemas],
  )) as { table: string; constraint: string; index: string }[];
  const constraintIndex = new Map(
    constraintRows.map((r) => [`${r.table}|${r.constraint}`, r.index]),
  );

  // Replay `up`: which names stay taken, which indexes go, which time indexes are created.
  const taken = new Set(relations.map((r) => r.name));
  const droppedIndexes = new Set<string>();
  const createdIndexes: { table: string; name: string; cols: string | undefined }[] = [];
  for (const { sql: raw } of migration.up) {
    const sql = blankLiterals(raw);
    const drop = DROP_INDEX_HEAD.exec(sql);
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
        const name = `${schemaOf(table)}.${parseQualified(m.groups!['name']!).name}`;
        taken.add(name);
        createdIndexes.push({ table, name, cols: m.groups!['cols'] });
      }
      // An exclusion constraint's backing index takes its name in the schema's relation
      // namespace, and one on the time column alone makes create_hypertable() skip its own.
      for (const m of sql.matchAll(EXCLUDE_CONSTRAINT)) {
        const name = `${schemaOf(table)}.${parseQualified(m.groups!['name']!).name}`;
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
    const create = CREATE_INDEX_HEAD.exec(sql);
    if (create?.groups !== undefined) {
      const table = qualify(create.groups['table']!);
      const name = `${schemaOf(table)}.${parseQualified(create.groups['name']!).name}`;
      taken.add(name);
      createdIndexes.push({ table, name, cols: create.groups['cols'] });
    }
  }

  // The name each converted table's time index will get, when create_hypertable() makes one.
  // schema-qualified index name -> the converted table that will own it, and its time column
  const autoNames = new Map<string, { readonly table: string; readonly column: string }>();
  for (const ht of converted) {
    const column = ht.dimensions.find((d) => d.kind === 'time')?.column;
    if (column === undefined) continue;
    const isTimeOnly = (cols: string | undefined): boolean => {
      const list = cols?.split(',').map((c) => c.trim().replace(/\s+(ASC|DESC)\b.*$/i, ''));
      return list?.length === 1 && parseQualified(list[0]!).name === column;
    };
    const schema = schemaOf(ht.table);
    const existing = (await dataSource.query(
      `SELECT n.nspname || '.' || c.relname AS "name"
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
        WHERE n.nspname = $1 AND t.relname = $2 AND i.indnkeyatts = 1 AND a.attname = $3`,
      [schema, nameOf(ht.table), column],
    )) as { name: string }[];
    const survives = existing.some((i) => !droppedIndexes.has(i.name));
    const created = createdIndexes.some((c) => c.table === ht.table && isTimeOnly(c.cols));
    if (survives || created) continue; // create_hypertable() skips its own index

    // Postgres ChooseRelationName(): label "idx", then "idx1", "idx2", ... until the name is free.
    for (let pass = 0; ; pass++) {
      const name = `${schema}.${makeObjectName(nameOf(ht.table), column, pass === 0 ? 'idx' : `idx${pass}`)}`;
      if (!taken.has(name)) {
        autoNames.set(name, { table: ht.table, column });
        taken.add(name);
        break;
      }
    }
  }
  if (autoNames.size === 0) return migration;

  // The index each down `CREATE INDEX` under an auto name would restore, read from the catalog.
  // TypeORM rebuilds that statement from its own index metadata, which is lossy (an expression
  // column is simply absent from its pg_attribute join), so its text alone cannot prove the index
  // is the plain time index; the catalog can. Up drops the index, so it exists live now.
  const liveIndexes = new Map(
    (
      (await dataSource.query(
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
        [[...autoNames.keys()]],
      )) as LiveIndex[]
    ).map((row) => [row.name, row]),
  );

  const removed: ComposedMigration['filtered'][number][] = [];
  const refuse = (owner: string, name: string, sql: string, why: string): never => {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `This migration converts ${owner}, and create_hypertable() will create its time index as ` +
        `"${name}". TypeORM's down would create an index under that same name, so the rollback ` +
        `would fail:\n  • ${sql}\n${why}`,
      { table: owner, index: name, statement: sql },
    );
  };
  const down = migration.down.filter((statement) => {
    const raw = statement.sql;
    const sql = blankLiterals(raw);
    const head = TABLE_HEAD.exec(sql);
    if (head?.groups !== undefined) {
      const schema = schemaOf(qualify(head.groups['table']!));
      for (const m of sql.matchAll(INDEX_BACKED_CONSTRAINT)) {
        const name = `${schema}.${parseQualified(m.groups!['name']!).name}`;
        const owner = autoNames.get(name)?.table;
        if (owner === undefined) continue;
        refuse(
          owner,
          name,
          raw,
          'Dropping that inverse would lose the constraint on rollback. Rename the constraint in ' +
            'a migration of its own first, then convert the table.',
        );
      }
      return true;
    }
    const create = CREATE_INDEX_HEAD.exec(sql);
    if (create?.groups === undefined) return true;
    const schema = schemaOf(qualify(create.groups['table']!));
    const name = `${schema}.${parseQualified(create.groups['name']!).name}`;
    const auto = autoNames.get(name);
    if (auto === undefined) return true;
    const owner = auto.table;
    if (/^\s*CREATE\s+UNIQUE\b/i.test(sql)) {
      refuse(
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
      !equivalentToAutoIndex(sql, create.groups, auto, qualify) ||
      !liveEquivalentToAutoIndex(liveIndexes.get(name), auto)
    ) {
      refuse(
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

/**
 * Refuse a `down` that restores, on a table this migration converts, a unique index or a `UNIQUE` /
 * `PRIMARY KEY` constraint without every partitioning column.
 *
 * TimescaleDB rejects such an index on a hypertable, which is often exactly why `up` drops it: an
 * ordinary table's `UNIQUE (sensor_id)` must go before `create_hypertable()` can run. `down` keeps
 * the table a hypertable, so TypeORM's inverse recreating that index would fail the rollback, and
 * removing the inverse would silently lose the uniqueness. Neither is acceptable: the user must
 * decide, so generation stops with the statement named.
 */
function assertFitsHypertables(
  statements: readonly { readonly sql: string }[],
  hypertables: readonly HypertableState[],
  converted: ReadonlySet<string>,
  qualify: (raw: string) => string,
  side: 'up' | 'down',
): void {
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
  const columnsOf = (cols: string | undefined): string[] | undefined =>
    cols
      ?.split(',')
      .map((c) => parseQualified(c.trim().replace(/\s+(ASC|DESC|NULLS)\b.*$/i, '')).name);
  const check = (table: string, cols: string | undefined, sql: string): void => {
    const required = partitioning.get(table);
    if (required === undefined) return;
    const have = columnsOf(cols);
    const missing = have === undefined ? required : required.filter((c) => !have.includes(c));
    if (missing.length === 0) return;
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `${context(table)} restore a unique index or exclusion constraint without the ` +
        `partitioning column(s) ` +
        `${missing.map((c) => `"${c}"`).join(', ')}, which TimescaleDB rejects on a hypertable, ` +
        `so ${failing} would fail:\n  • ${sql}\nDropping that inverse instead would lose the ` +
        `uniqueness. Drop the index or constraint in a migration of its own first, then convert ` +
        `the table.`,
      { table, missing, statement: sql },
    );
  };
  const refuseColumn = (table: string, column: string, what: string, sql: string): never => {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `${context(table)} ${what} "${column}", a partitioning column, which TimescaleDB ` +
        `rejects on a hypertable, so ${failing} would fail:\n  • ${sql}\n` +
        (side === 'up'
          ? `TypeORM changes a column's type by dropping and re-adding it. Change a partitioning ` +
            `column by hand (ALTER COLUMN ... TYPE), or leave its declared type as it is.`
          : `Add or change the column in a migration of its own first, then convert the table.`),
      { table, column, statement: sql },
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
    const create = CREATE_INDEX_HEAD.exec(sql);
    if (create?.groups === undefined || !/^\s*CREATE\s+UNIQUE\b/i.test(sql)) continue;
    check(qualify(create.groups['table']!), create.groups['cols'], raw);
  }
}

/**
 * Refuse a hypertable the migration would create on a table that will not exist.
 *
 * Every desired hypertable must already be a hypertable, be an existing ordinary table (converted),
 * or be created by TypeORM's `up`. An entity with `@Entity({ synchronize: false })` is left out of
 * TypeORM's diff but not of the TimescaleDB plan, so on a database without that table the
 * migration would call create_hypertable() on nothing and fail on apply.
 */
function assertConversionTargetsExist(
  up: readonly { readonly sql: string }[],
  fresh: readonly HypertableState[],
  defaultSchema: string,
): void {
  const created = createdTableKeys(
    up.map((s) => s.sql),
    defaultSchema,
  );
  const missing = fresh.filter((h) => !created.has(h.table)).map((h) => h.table);
  if (missing.length === 0) return;
  throw new TimescaleError(
    TimescaleErrorCode.INVALID_ARGUMENT,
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
async function assertConvertedTablesEmpty(
  dataSource: DataSource,
  tables: readonly string[],
): Promise<void> {
  const populated: string[] = [];
  for (const t of tables) {
    const dot = t.lastIndexOf('.');
    const rows = (await dataSource.query(
      `SELECT EXISTS (SELECT 1 FROM ${quoteIdent(t.slice(0, dot))}.${quoteIdent(t.slice(dot + 1))}) AS "any"`,
    )) as { any: boolean }[];
    if (rows[0]?.any === true) populated.push(t);
  }
  if (populated.length === 0) return;
  throw new TimescaleError(
    TimescaleErrorCode.INVALID_ARGUMENT,
    `The migration would convert ${populated.map((t) => `"${t}"`).join(', ')} into a hypertable, ` +
      `but the table already holds rows. Hypertables are created with migrate_data => FALSE, ` +
      `which fails on a non-empty table, so the migration would fail on apply. Convert it while ` +
      `it is empty, or convert it by hand with create_hypertable(..., migrate_data => TRUE). Support is tracked in #290.`,
    { tables: populated },
  );
}

/**
 * New hypertables whose TypeORM `up` creates an index on the time column alone under a name other
 * than the auto index's (a plain index or a UNIQUE / PRIMARY KEY constraint). create_hypertable()
 * skips its own index then, so an index declared under the auto name is the user's to keep.
 */
/**
 * Whether a `CREATE INDEX` (blanked by {@link blankLiterals}) builds what create_hypertable()
 * leaves under the auto name: a non-unique b-tree on exactly the owner's time column, with no
 * predicate and no `INCLUDE`. Direction and NULLS ordering do not matter — a b-tree scans both ways.
 */
function equivalentToAutoIndex(
  sql: string,
  groups: Record<string, string | undefined>,
  auto: { readonly table: string; readonly column: string },
  qualify: (raw: string) => string,
): boolean {
  if (qualify(groups['table']!) !== auto.table) return false;
  const using =
    /\bON\s+(?:ONLY\s+)?(?:"(?:[^"]|"")*"(?:\."(?:[^"]|"")*")*|[^\s(;]+)\s+USING\s+(\w+)/i.exec(
      sql,
    )?.[1];
  if (using !== undefined && using.toLowerCase() !== 'btree') return false;
  const cols = groups['cols'];
  if (cols === undefined) return false;
  // Everything after the column list: a predicate, INCLUDE, or storage options change what it is.
  const tail = sql.slice(sql.indexOf(`(${cols})`) + cols.length + 2);
  if (/\b(?:WHERE|INCLUDE)\b/i.test(tail)) return false;
  const list = cols.split(',').map((c) => c.trim().replace(/\s+(?:ASC|DESC|NULLS)\b.*$/i, ''));
  return list.length === 1 && parseQualified(list[0]!).name === auto.column;
}

/** One row of the catalog read in {@link withoutDownCollisions}. */
interface LiveIndex {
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
 * The catalog half of {@link equivalentToAutoIndex}: the live index is a non-unique b-tree on the
 * owner's time column alone — one attribute in total (so no `INCLUDE`), no expression, no
 * predicate, the default operator class (TypeORM's rebuilt statement drops a custom one). An index
 * the catalog does not show cannot be proven equivalent.
 */
function liveEquivalentToAutoIndex(
  live: LiveIndex | undefined,
  auto: { readonly table: string; readonly column: string },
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

function tablesWithOwnTimeIndex(
  up: readonly { readonly sql: string }[],
  fresh: readonly HypertableState[],
  defaultSchema: string,
): string[] {
  const qualify = (raw: string): string => {
    const q = parseQualified(raw);
    return `${q.schema ?? defaultSchema}.${q.name}`;
  };
  const result: string[] = [];
  for (const ht of fresh) {
    const column = ht.dimensions.find((d) => d.kind === 'time')?.column;
    if (column === undefined) continue;
    const autoName = makeObjectName(ht.table.slice(ht.table.lastIndexOf('.') + 1), column, 'idx');
    const timeOnly = (cols: string | undefined): boolean => {
      const list = cols?.split(',').map((c) => c.trim().replace(/\s+(ASC|DESC)\b.*$/i, ''));
      return list?.length === 1 && parseQualified(list[0]!).name === column;
    };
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
      const create = CREATE_INDEX_HEAD.exec(sql);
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

/**
 * Refuse a conversion that create_hypertable() would reject for an incompatible unique index.
 *
 * TimescaleDB requires every unique index on a hypertable (primary key and UNIQUE constraints
 * included) to contain every partitioning column. What counts is the state right before conversion:
 * for an existing table, its unique indexes that survive TypeORM's `up`; for any table, the unique
 * indexes and UNIQUE / PRIMARY KEY constraints `up` creates (inline in CREATE TABLE or added). An
 * index on an expression cannot satisfy the rule and is refused too.
 */
async function assertUniquesAllowConversion(
  dataSource: DataSource,
  up: readonly { readonly sql: string }[],
  hypertables: readonly HypertableState[],
  toCreate: ReadonlySet<string>,
  converting: readonly string[],
  defaultSchema: string,
): Promise<void> {
  if (hypertables.length === 0) return;
  const qualify = (raw: string): string => {
    const q = parseQualified(raw);
    return `${q.schema ?? defaultSchema}.${q.name}`;
  };
  const schemaOf = (key: string): string => key.slice(0, key.lastIndexOf('.'));
  const columnsOf = (cols: string | undefined): string[] | undefined =>
    cols
      ?.split(',')
      .map((c) => parseQualified(c.trim().replace(/\s+(ASC|DESC|NULLS)\b.*$/i, '')).name);

  // Unique indexes per table before `up`, keyed by schema-qualified index name.
  type Unique = { table: string; constraint: string | null; columns: string[] | undefined };
  const uniques = new Map<string, Unique>();
  for (const t of converting) {
    const dot = t.lastIndexOf('.');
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
      [t.slice(0, dot), t.slice(dot + 1)],
    )) as {
      name: string;
      constraint: string | null;
      expression: boolean;
      columns: string[] | null;
    }[];
    for (const r of rows) {
      uniques.set(r.name, {
        table: t,
        constraint: r.constraint,
        columns: r.expression ? undefined : (r.columns ?? []),
      });
    }
  }

  // Replay `up`.
  const renamedInto = new Map<string, string>(); // `${table}|${newName}` -> old name
  for (const { sql: raw } of up) {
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
    const drop = DROP_INDEX_HEAD.exec(sql);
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
        uniques.set(`${schemaOf(table)}.${name}`, {
          table,
          constraint: name,
          columns: columnsOf(m.groups!['cols']),
        });
      }
      // TimescaleDB holds exclusion constraints to the same rule (@Exclusion).
      for (const m of sql.matchAll(EXCLUDE_CONSTRAINT)) {
        const name = parseQualified(m.groups!['name']!).name;
        uniques.set(`${schemaOf(table)}.${name}`, {
          table,
          constraint: name,
          columns: columnsOf(exclusionColumns(m.groups!['body'])),
        });
      }
      continue;
    }
    const create = CREATE_INDEX_HEAD.exec(sql);
    if (create?.groups === undefined || !/^\s*CREATE\s+UNIQUE\b/i.test(sql)) continue;
    const table = qualify(create.groups['table']!);
    uniques.set(`${schemaOf(table)}.${parseQualified(create.groups['name']!).name}`, {
      table,
      constraint: null,
      columns: columnsOf(create.groups['cols']),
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
      throw new TimescaleError(
        TimescaleErrorCode.INVALID_ARGUMENT,
        (toCreate.has(ht.table)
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
        { table: ht.table, index: name, missing },
      );
    }
  }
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
function assertRenameStandsAlone(
  up: readonly { readonly sql: string }[],
  sources: readonly string[],
  targets: readonly string[],
): void {
  if (sources.length === 0 || up.length === 0) return;
  const pairs = sources.map((from, i) => `"${from}" → "${targets[i]}"`).join(', ');
  throw new TimescaleError(
    TimescaleErrorCode.INVALID_ARGUMENT,
    `This migration renames ${pairs}, and TypeORM's diff has changes of its own:\n` +
      up
        .slice(0, 5)
        .map((s) => `  • ${s.sql}`)
        .join('\n') +
      (up.length > 5 ? `\n  … and ${up.length - 5} more` : '') +
      `\nTypeORM's statements run before the rename, so any that name the new table would fail. ` +
      `Generate the rename on its own first (apply it), then generate again for the other changes.`,
    { renames: pairs, statements: up.length },
  );
}

/**
 * Refuse converting a table create_hypertable() cannot convert: a declaratively partitioned table
 * (`PARTITION BY`), or an UNLOGGED or TEMPORARY one. TimescaleDB rejects each on apply.
 */
async function assertConvertibleTables(
  dataSource: DataSource,
  tables: readonly string[],
): Promise<void> {
  if (tables.length === 0) return;
  const rows = (await dataSource.query(
    `SELECT n.nspname || '.' || c.relname AS "name", c.relkind AS "kind",
            c.relpersistence AS "persistence"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE (n.nspname, c.relname) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [
      tables.map((t) => t.slice(0, t.lastIndexOf('.'))),
      tables.map((t) => t.slice(t.lastIndexOf('.') + 1)),
    ],
  )) as { name: string; kind: string; persistence: string }[];
  const problems = rows.flatMap((r) =>
    r.kind === 'p'
      ? [`"${r.name}" is a partitioned table (PARTITION BY)`]
      : r.persistence === 'u'
        ? [`"${r.name}" is UNLOGGED`]
        : r.persistence === 't'
          ? [`"${r.name}" is a temporary table`]
          : [],
  );
  if (problems.length === 0) return;
  throw new TimescaleError(
    TimescaleErrorCode.INVALID_ARGUMENT,
    `The migration would convert tables that create_hypertable() cannot convert: ` +
      `${problems.join('; ')}. The migration would fail on apply. Recreate the table as an ` +
      `ordinary logged table first (or drop @Hypertable from its entity).`,
    { problems },
  );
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
    [
      names.map((t) => t.slice(0, t.lastIndexOf('.'))),
      names.map((t) => t.slice(t.lastIndexOf('.') + 1)),
    ],
  )) as { name: string }[];
  return rows.map((r) => r.name);
}

/** Stable comparison key for a catalog read. */
function fingerprint(c: Awaited<ReturnType<typeof readCatalogAutoIndexes>>): string {
  const owned = [...c.owned.entries()]
    .map(([k, v]) => `${k}=${[...v].sort().join(',')}`)
    .sort()
    .join(';');
  return `${owned}|${[...c.declared].sort().join(',')}`;
}

const IDENT = String.raw`"(?:[^"]|"")*"|[^\s(;,]+`;
/** The table an `ALTER TABLE` or `CREATE TABLE` statement acts on. */
const TABLE_HEAD = new RegExp(
  String.raw`^\s*(?:ALTER\s+TABLE\s+(?:ONLY\s+)?|CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?)` +
    String.raw`(?<table>"(?:[^"]|"")*"(?:\."(?:[^"]|"")*")*|[^\s(;]+)`,
  'i',
);
/**
 * A named constraint that is backed by an index of the same name: UNIQUE, PRIMARY KEY, EXCLUDE.
 * CHECK and FOREIGN KEY constraints create no index, so their names cannot collide with one.
 */
const INDEX_BACKED_CONSTRAINT = new RegExp(
  String.raw`\bCONSTRAINT\s+(?<name>${IDENT})\s+(?:UNIQUE|PRIMARY\s+KEY|EXCLUDE)\b`,
  'gi',
);

/**
 * Refuse a TypeORM constraint that would take the name of an existing auto-shaped index.
 *
 * `@Unique('readings_time_idx', [...])` lives in `metadata.uniques`, not `indices`, and becomes
 * `ALTER TABLE ... ADD CONSTRAINT "readings_time_idx" UNIQUE (...)` — or, on a new table, an inline
 * `CONSTRAINT "readings_time_idx" UNIQUE (...)` inside `CREATE TABLE`. Either way its backing index
 * needs that name, which the protected time index still holds (index names are unique per schema),
 * so the migration would fail on apply. Refused here, where the message can say why.
 */
function assertNoConstraintTakesAnIndexName(
  up: readonly { readonly sql: string }[],
  indexNames: readonly string[],
  defaultSchema: string,
): void {
  if (indexNames.length === 0) return;
  const taken = new Set(indexNames);
  for (const { sql: raw } of up) {
    const sql = blankLiterals(raw);
    const head = TABLE_HEAD.exec(sql);
    if (head?.groups === undefined) continue;
    const schema = parseQualified(head.groups['table']!).schema ?? defaultSchema;
    for (const m of sql.matchAll(INDEX_BACKED_CONSTRAINT)) {
      const name = parseQualified(m.groups!['name']!).name;
      if (!taken.has(`${schema}.${name}`)) continue;
      throw new TimescaleError(
        TimescaleErrorCode.INVALID_ARGUMENT,
        `TypeORM would add a constraint named "${schema}"."${name}", but that name belongs to an ` +
          `existing index of the shape create_hypertable() makes, which this migration keeps. ` +
          `The constraint's index could not be created:\n  • ${raw}\nGive the constraint another name.`,
        { constraint: `${schema}.${name}`, statement: raw },
      );
    }
  }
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
  const parts = tables.map((t) => {
    const dot = t.lastIndexOf('.');
    return { schema: t.slice(0, dot), table: t.slice(dot + 1) };
  });
  const rows = (await dataSource.query(
    `SELECT n.nspname AS "schema", c.relname AS "table"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND (n.nspname, c.relname) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [parts.map((p) => p.schema), parts.map((p) => p.table)],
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
function assertDeclaredAutoIndexesUntouched(
  up: readonly { readonly sql: string }[],
  declared: readonly string[],
  defaultSchema: string,
): void {
  if (declared.length === 0) return;
  const empty: SchemaStateIR = { hypertables: [], continuousAggregates: [] };
  const baseline = timescaleOwnedObjects(empty, { defaultSchema });
  const probe = timescaleOwnedObjects(empty, {
    defaultSchema,
    catalogAutoIndexes: new Map([['', declared]]),
  });
  const touched = up.filter((s) => {
    const withNames = classifyTypeormStatement(s.sql, probe).verdict;
    return (
      withNames === 'filtered' && classifyTypeormStatement(s.sql, baseline).verdict !== 'filtered'
    );
  });
  if (touched.length === 0) return;
  throw new TimescaleError(
    TimescaleErrorCode.INVALID_ARGUMENT,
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
 * Current hypertables, plus desired ones not yet in the database.
 *
 * Current wins on overlap: it is what exists, and a hypertable that exists must take its index name
 * from the catalog, not from reconstruction. A hypertable that exists but is no longer declared is
 * KEPT — its index is still there and TypeORM still proposes dropping it.
 */
function mergeStates(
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
