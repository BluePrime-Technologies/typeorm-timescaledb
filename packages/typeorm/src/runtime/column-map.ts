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
 * Refused rather than guessed:
 * - a leaf name shared by several columns with no exact path match;
 * - a name that resolves through 1 or 2 to one column while being the PHYSICAL name of a different
 *   column (top-level `aMax` stored as `other_max`, next to embedded `a.max` stored as `aMax`):
 *   either reading is plausible, and picking one silently partitions or aggregates the wrong data.
 *
 * The ambiguity error only suggests physical names that resolve back to themselves, so following
 * its advice can never land on yet another column.
 */
export function propertyToColumn(
  columns: readonly ColumnLike[] | undefined,
  owner: string,
): (property: string) => string {
  const byPath = new Map<string, string>();
  const byLeaf = new Map<string, string[]>();
  const physical = new Set<string>();
  for (const c of columns ?? []) {
    byPath.set(c.propertyPath ?? c.propertyName, c.databaseName);
    physical.add(c.databaseName);
    const list = byLeaf.get(c.propertyName);
    if (list === undefined) byLeaf.set(c.propertyName, [c.databaseName]);
    else list.push(c.databaseName);
  }

  type Resolution =
    | { readonly kind: 'column'; readonly name: string }
    | { readonly kind: 'ambiguous'; readonly columns: readonly string[] };

  const resolveRaw = (property: string): Resolution => {
    const viaProperty =
      byPath.get(property) ??
      (byLeaf.get(property)?.length === 1 ? byLeaf.get(property)![0] : undefined);
    if (viaProperty !== undefined) {
      if (physical.has(property) && property !== viaProperty) {
        return { kind: 'ambiguous', columns: [viaProperty, property] };
      }
      return { kind: 'column', name: viaProperty };
    }
    const leaf = byLeaf.get(property);
    if (leaf !== undefined && leaf.length > 1) return { kind: 'ambiguous', columns: leaf };
    return { kind: 'column', name: property };
  };

  return (property: string): string => {
    const r = resolveRaw(property);
    if (r.kind === 'column') return r.name;
    const usable = r.columns.filter((n) => {
      const back = resolveRaw(n);
      return back.kind === 'column' && back.name === n;
    });
    const advice =
      usable.length > 0
        ? `Name the column you mean by its database column name instead, e.g. "${usable[0]!}".`
        : 'None of these database column names can be referenced unambiguously either; give the ' +
          'columns distinct names (e.g. `@Column({ name })`) so each one has a unique reference.';
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `${owner}: property "${property}" is ambiguous — it can mean ${String(r.columns.length)} ` +
        `columns (${r.columns.join(', ')}). ${advice}`,
      { entity: owner, property, columns: [...r.columns], usable },
    );
  };
}
