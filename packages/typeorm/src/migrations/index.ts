export {
  generateTimescaleMigration,
  planToMigration,
  renderTimescaleMigration,
  renderTimescaleMigrationSql,
  createTimescaleMigration,
} from './generate.js';
export type {
  GeneratedMigration,
  GenerateMigrationOptions,
  PlanMigrationOptions,
  MigrationOwnership,
} from './generate.js';
export { TimescaleSchemaBuilder } from './schema-builder.js';
// M4.5 (#235) — one migration for TypeORM's base DDL and the TimescaleDB layer. Only the entry point
// and the two renderers are public; the reader, the filter and the owned-object derivation stay
// internal (exporting later is additive, un-exporting is a major).
export { generateComposedMigration } from './generate-composed.js';
export type { ComposeOptions } from './generate-composed.js';
export { renderComposedMigration, renderComposedMigrationSql } from './compose.js';
export type { ComposedMigration, ComposedStatement, RenderSqlOptions } from './compose.js';
export type { FilteredStatement, FilterMode } from './typeorm-filter.js';
export type { TypeormStatement } from './typeorm-diff.js';
