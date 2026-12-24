import type { DataSource } from 'typeorm';
import {
  assertSafeIdentifier,
  TimescaleError,
  TimescaleErrorCode,
} from '@blueprime/timescaledb-core';

/**
 * The connection's search schema — what PostgreSQL resolves an unqualified name against and what
 * TypeORM omits from the SQL it writes — or `undefined` when the driver does not expose one (a
 * DataSource that has not connected, a non-Postgres driver, a test stub).
 *
 * TypeORM fills `driver.searchSchema` from `SELECT current_schema()` on connect, and PostgreSQL
 * returns NULL there when no schema on the `search_path` exists. That NULL used to be interpolated
 * as the literal schema `null` (`null.readings`), which could target an unrelated schema named
 * `"null"`. A connected session without a usable search schema is now refused: unqualified names
 * have no target, so nothing derived from one can be correct. `remedy` is the caller's advice: the
 * DataSource `schema` option only helps callers that consult it first (`defaultSchemaOf`), not
 * composed generation, whose TypeORM half is written relative to the search schema itself.
 */
export function connectionSearchSchema(
  dataSource: DataSource,
  remedy = 'Create the schema, fix search_path, or set the DataSource `schema` option.',
): string | undefined {
  const search = (dataSource.driver as { readonly searchSchema?: string | null } | undefined)
    ?.searchSchema;
  if (typeof search === 'string' && search !== '') return search;
  if (search === null && dataSource.isInitialized === true) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      'The connection has no usable search schema: current_schema() returned NULL because no ' +
        `schema on its search_path exists. Unqualified tables have no target schema. ${remedy}`,
      // A conflict with the database, not a bad argument: the same DataSource works once the schema
      // exists. Tagged like the drift diff's live conflicts, so the migration generators refuse it.
      { liveConflict: 'no-usable-search-schema' },
    );
  }
  return undefined;
}

/**
 * The schema an entity WITHOUT an explicit `schema` actually lives in.
 *
 * TypeORM writes such an entity's DDL unqualified, so PostgreSQL creates it in the connection's
 * search schema — `current_schema()`, which TypeORM's Postgres driver records as `searchSchema`
 * when it connects. Assuming `public` here made desired state, `check` and `push` target
 * `public.<table>` while the table was really in e.g. `analytics` — reporting drift that does not
 * exist, or converting an unrelated `public` table (#289, #299).
 *
 * Precedence: an explicit DataSource `schema` option (TypeORM already copies it onto every entity's
 * metadata, so this only matters for callers holding a bare table name), then the connection's
 * search schema, then `public` for a DataSource that has not connected (or a non-Postgres stub).
 * A connected session whose search schema is NULL is refused (see `connectionSearchSchema`).
 */
export function defaultSchemaOf(dataSource: DataSource): string {
  const configured = (dataSource.options as { readonly schema?: string } | undefined)?.schema;
  if (configured !== undefined && configured !== '') return configured;
  return connectionSearchSchema(dataSource) ?? 'public';
}

/**
 * Refuse a search schema read back from the database that generated DDL cannot name — one with a
 * dot (`"tenant.v2"`, which `schema.table` parsing splits into three parts) or outside the
 * identifier allow-list — when a migration must write it into a schema-qualified statement. That is
 * a conflict with the database, not a bad declaration: the same entities generate fine against a
 * connection whose search schema is an ordinary name. Refused as `unrepresentable-search-schema`
 * rather than surfacing later as an argument or identifier error. `remedy` is the caller's advice.
 */
export function assertRepresentableSearchSchema(search: string, remedy: string): string {
  try {
    return assertSafeIdentifier(search, 'search schema');
  } catch {
    throw new TimescaleError(
      TimescaleErrorCode.MIGRATION_REFUSED,
      `The connection's search schema ${JSON.stringify(search)} cannot be written into a generated ` +
        'migration: it is not a plain identifier (letters, digits, _ and $, not starting with a ' +
        `digit), so schema-qualified TimescaleDB statements cannot name it. ${remedy}`,
      { guard: 'unrepresentable-search-schema', searchSchema: search },
    );
  }
}

/**
 * {@link defaultSchemaOf} for the desired-state migration generator, which writes the schema into
 * DDL: a search schema it cannot name is refused (see {@link assertRepresentableSearchSchema}).
 * Consulted only for an entity with no schema of its own and no DataSource `schema` option.
 */
export function generationDefaultSchema(dataSource: DataSource): string {
  const configured = (dataSource.options as { readonly schema?: string } | undefined)?.schema;
  if (configured !== undefined && configured !== '') return configured;
  const search = connectionSearchSchema(dataSource);
  if (search === undefined) return 'public';
  return assertRepresentableSearchSchema(
    search,
    'Connect with a search_path whose first existing schema is a plain identifier, give the ' +
      'entity an explicit schema, or set the DataSource `schema` option.',
  );
}
