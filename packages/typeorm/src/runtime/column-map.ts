import { TimescaleError, TimescaleErrorCode } from '@blueprime/timescaledb-core';

/** The slice of TypeORM `ColumnMetadata` the mapping needs. */
interface ColumnLike {
  readonly propertyName: string;
  readonly propertyPath?: string;
  readonly databaseName: string;
}

/**
 * Map a decorator-captured entity PROPERTY to its physical DB column, for one entity.
 *
 * Keyed by `propertyPath`, which is unique per entity. It used to be keyed by `propertyName`, which
 * is only the LEAF of an embedded column's path: an entity with a top-level `time` and an embedded
 * `audit: { time }` produced two entries for `time`, the last one won, and the hypertable was
 * created on `auditTime` — the wrong column (#299).
 *
 * Resolution, in order:
 * 1. an exact `propertyPath` (top-level `time`, or embedded `audit.time`);
 * 2. a leaf `propertyName` shared by EXACTLY ONE column — so a uniquely named embedded leaf keeps
 *    resolving as it always did;
 * 3. the name as given — so the PHYSICAL column name (`auditTime`) also works, and is how an
 *    embedded column is referenced when its leaf name is not unique: decorator options are
 *    validated as plain SQL identifiers, so a dotted path cannot be written there.
 *
 * A leaf name shared by several columns with no exact path match is refused rather than guessed.
 */
export function propertyToColumn(
  columns: readonly ColumnLike[] | undefined,
  owner: string,
): (property: string) => string {
  const byPath = new Map<string, string>();
  const byLeaf = new Map<string, string[]>();
  for (const c of columns ?? []) {
    byPath.set(c.propertyPath ?? c.propertyName, c.databaseName);
    const list = byLeaf.get(c.propertyName);
    if (list === undefined) byLeaf.set(c.propertyName, [c.databaseName]);
    else list.push(c.databaseName);
  }
  return (property: string): string => {
    const exact = byPath.get(property);
    if (exact !== undefined) return exact;
    const leaf = byLeaf.get(property);
    if (leaf === undefined) return property;
    if (leaf.length === 1) return leaf[0]!;
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `${owner}: property "${property}" is ambiguous — ${String(leaf.length)} columns share that ` +
        `name (${leaf.join(', ')}). Name the column you mean by its database column name instead, ` +
        `e.g. "${leaf[0]!}".`,
      { entity: owner, property, columns: leaf },
    );
  };
}
