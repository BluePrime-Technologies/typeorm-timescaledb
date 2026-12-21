import { describe, expect, it } from 'vitest';
import { refused, thrownBy } from './support/refusal.js';
import { TimescaleError } from '@blueprime/timescaledb-core';
import {
  classifyAutoIndexes,
  type AutoIndexTarget,
  type CatalogIndexRow,
} from '../src/migrations/auto-indexes.js';

/**
 * #286 — identifying the index `create_hypertable()` made, by shape.
 *
 * Each case mirrors a catalog state measured on timescaledb 2.18.0-pg16 and 2.29.1-pg18 (identical
 * on both); the live counterparts run in `generate-composed.integration.test.ts`.
 */
const target: AutoIndexTarget = {
  schema: 'public',
  table: 'readings',
  timeColumn: 'time',
  spaceColumns: [],
};

function row(
  name: string,
  keys: string[],
  descending: boolean[],
  extra: Partial<CatalogIndexRow> = {},
): CatalogIndexRow {
  return {
    schema: 'public',
    table: 'readings',
    name,
    method: 'btree',
    unique: false,
    primary: false,
    expression: false,
    predicate: false,
    keys,
    totalColumns: keys.length,
    descending,
    ...extra,
  };
}

const pkey = row('readings_pkey', ['time', 'sensor_id'], [false, false], {
  unique: true,
  primary: true,
});
const auto = row('readings_time_idx', ['time'], [true]);
const none = new Set<string>();

/** The protected names only — most cases have nothing declared. */
const owned = (...args: Parameters<typeof classifyAutoIndexes>): readonly string[] =>
  classifyAutoIndexes(...args).owned;

describe('classifyAutoIndexes (#286)', () => {
  it('finds the default time index next to the primary key', () => {
    expect(owned(target, [pkey, auto], none)).toEqual(['public.readings_time_idx']);
  });

  it('finds the COLLIDED name: the user index holding the default name is not it', () => {
    const users = row('readings_time_idx', ['value'], [false]);
    const real = row('readings_time_idx1', ['time'], [true]);
    expect(owned(target, [pkey, users, real], none)).toEqual(['public.readings_time_idx1']);
  });

  it('finds nothing when create_default_indexes => false', () => {
    expect(owned(target, [pkey], none)).toEqual([]);
  });

  it("ignores an ASC time index — TimescaleDB never creates one, so it is the user's", () => {
    expect(owned(target, [pkey, row('my_time_idx', ['time'], [false])], none)).toEqual([]);
  });

  it('ignores a composite that merely starts with time', () => {
    const composite = row('my_time_idx', ['time', 'value'], [false, false]);
    expect(owned(target, [pkey, composite, auto], none)).toEqual(['public.readings_time_idx']);
  });

  it('ignores unique, primary, expression, partial, INCLUDE and non-btree indexes of the right shape', () => {
    const lookalikes = [
      row('u', ['time'], [true], { unique: true }),
      row('p', ['time'], [true], { primary: true }),
      row('e', [null as unknown as string], [true], { expression: true }),
      row('w', ['time'], [true], { predicate: true }),
      row('i', ['time'], [true], { totalColumns: 2 }),
      row('h', ['time'], [true], { method: 'brin' }),
    ];
    expect(owned(target, [pkey, ...lookalikes], none)).toEqual([]);
  });

  it('ignores rows that belong to another table or schema', () => {
    const elsewhere = [
      row('x', ['time'], [true], { table: 'other' }),
      row('y', ['time'], [true], { schema: 'analytics' }),
    ];
    expect(owned(target, [pkey, ...elsewhere], none)).toEqual([]);
  });

  it('sets aside a candidate an entity declares by name; TypeORM decides whether it is touched', () => {
    // Not protected (TypeORM manages it) and not ambiguous; generateComposedMigration refuses later
    // if TypeORM's own diff changes it.
    const declared = row('my_time_idx', ['time'], [true]);
    expect(
      classifyAutoIndexes(target, [pkey, auto, declared], new Set(['public.my_time_idx'])),
    ).toEqual({ owned: ['public.readings_time_idx'], declared: ['public.my_time_idx'] });
    // Declaring the auto index's own name sets IT aside: nothing is protected by name.
    expect(
      classifyAutoIndexes(target, [pkey, auto], new Set(['public.readings_time_idx'])),
    ).toEqual({ owned: [], declared: ['public.readings_time_idx'] });
  });

  it('REFUSES when two undeclared indexes have the auto shape, naming both', () => {
    const twin = row('my_time_idx', ['time'], [true]);
    const thrown = thrownBy(() => classifyAutoIndexes(target, [pkey, auto, twin], none));
    expect(thrown).toBeInstanceOf(TimescaleError);
    expect(thrown).toMatchObject(
      refused('ambiguous-auto-index', {
        hypertable: 'public.readings',
        candidates: ['readings_time_idx', 'my_time_idx'],
      }),
    );
    // The remedy is part of the contract.
    expect((thrown as Error).message).toMatch(/Declare yours with @Index/);
  });

  it('also finds the legacy (space, time DESC) composite when the hypertable has a space dimension', () => {
    const spaced: AutoIndexTarget = { ...target, spaceColumns: ['sensor_id'] };
    const legacy = row('readings_sensor_id_time_idx', ['sensor_id', 'time'], [false, true]);
    expect(owned(spaced, [pkey, auto, legacy], none)).toEqual([
      'public.readings_time_idx',
      'public.readings_sensor_id_time_idx',
    ]);
    // The same composite on a hypertable WITHOUT that space dimension is the user's.
    expect(owned(target, [pkey, auto, legacy], none)).toEqual(['public.readings_time_idx']);
  });

  it('preserves case: a mixed-case hypertable and index name are matched exactly', () => {
    const t: AutoIndexTarget = { ...target, table: 'Readings', timeColumn: 'Time' };
    const r = row('Readings_Time_idx', ['Time'], [true], { table: 'Readings' });
    expect(owned(t, [r], none)).toEqual(['public.Readings_Time_idx']);
  });
});
