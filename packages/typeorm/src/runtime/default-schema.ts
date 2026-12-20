import type { DataSource } from 'typeorm';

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
 */
export function defaultSchemaOf(dataSource: DataSource): string {
  const configured = (dataSource.options as { readonly schema?: string } | undefined)?.schema;
  if (configured !== undefined && configured !== '') return configured;
  const search = (dataSource.driver as { readonly searchSchema?: string } | undefined)
    ?.searchSchema;
  if (search !== undefined && search !== '') return search;
  return 'public';
}
