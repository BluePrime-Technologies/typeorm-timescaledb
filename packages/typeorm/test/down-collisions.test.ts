import { describe, expect, it } from 'vitest';
import type { HypertableState } from '@blueprime/timescaledb-core';
import type { ComposedMigration } from '../src/migrations/compose.js';
import {
  equivalentToAutoIndex,
  liveEquivalentToAutoIndex,
  predictAutoIndexNames,
  withoutDownCollisions,
  type DownCollisionCatalog,
  type LiveIndex,
} from '../src/migrations/down-collisions.js';
import { CREATE_INDEX } from '../src/migrations/sql-grammar.js';
import { refused, thrownBy } from './support/refusal.js';

/**
 * The rollback-collision logic for converted tables, on hand-built catalog facts (#312). The live
 * suite proves the facts are read correctly and the predictions match Postgres; these pin every
 * branch without a database.
 */

const readings = {
  table: 'public.readings',
  dimensions: [{ kind: 'time', column: 'time' }],
} as unknown as HypertableState;
const sql = (...statements: string[]): { sql: string }[] => statements.map((s) => ({ sql: s }));
const catalog = (over: Partial<DownCollisionCatalog> = {}): DownCollisionCatalog => ({
  relations: ['public.readings'],
  constraintIndexes: [],
  timeIndexes: new Map(),
  ...over,
});
const predict = (up: string[], over: Partial<DownCollisionCatalog> = {}) =>
  predictAutoIndexNames(sql(...up), [readings], catalog(over), 'public');

describe('predictAutoIndexNames', () => {
  it('names the time index <table>_<time>_idx when the name is free', () => {
    expect([...predict([])]).toEqual([
      ['public.readings_time_idx', { table: 'public.readings', column: 'time' }],
    ]);
  });

  it('skips to _idx1, _idx2 when names are taken (ChooseRelationName)', () => {
    expect([
      ...predict([], { relations: ['public.readings', 'public.readings_time_idx'] }).keys(),
    ]).toEqual(['public.readings_time_idx1']);
    expect([
      ...predict([], {
        relations: ['public.readings', 'public.readings_time_idx', 'public.readings_time_idx1'],
      }).keys(),
    ]).toEqual(['public.readings_time_idx2']);
  });

  it('frees a name up drops, by DROP INDEX or by dropping the constraint behind it', () => {
    const taken = { relations: ['public.readings', 'public.readings_time_idx'] };
    expect([...predict(['DROP INDEX "public"."readings_time_idx"'], taken).keys()]).toEqual([
      'public.readings_time_idx',
    ]);
    expect([
      ...predict(['ALTER TABLE "readings" DROP CONSTRAINT "uq"'], {
        ...taken,
        constraintIndexes: [
          { table: 'public.readings', constraint: 'uq', index: 'public.readings_time_idx' },
        ],
      }).keys(),
    ]).toEqual(['public.readings_time_idx']);
  });

  it('predicts an index when up drops the constraint behind the only time-only index', () => {
    // The table's time-only index backs a constraint. While it survives, create_hypertable()
    // skips its own index; dropping the constraint drops it, so one will be created.
    const backed = {
      relations: ['public.readings', 'public.readings_pkey'],
      constraintIndexes: [
        { table: 'public.readings', constraint: 'readings_pkey', index: 'public.readings_pkey' },
      ],
      timeIndexes: new Map([['public.readings', ['public.readings_pkey']]]),
    };
    expect(predict([], backed).size).toBe(0);
    expect([
      ...predict(['ALTER TABLE "readings" DROP CONSTRAINT "readings_pkey"'], backed).keys(),
    ]).toEqual(['public.readings_time_idx']);
  });

  it('counts names up takes: CREATE INDEX, key and exclusion constraints, views', () => {
    for (const statement of [
      'CREATE INDEX "readings_time_idx" ON "readings" ("v")',
      'ALTER TABLE "readings" ADD CONSTRAINT "readings_time_idx" UNIQUE ("v", "time")',
      'ALTER TABLE "readings" ADD CONSTRAINT "readings_time_idx" EXCLUDE USING gist ("v" WITH =)',
      'CREATE VIEW "readings_time_idx" AS SELECT 1',
    ]) {
      expect([...predict([statement]).keys()]).toEqual(['public.readings_time_idx1']);
    }
    // A dropped view frees its name again.
    expect([
      ...predict(['DROP VIEW "readings_time_idx"'], {
        relations: ['public.readings', 'public.readings_time_idx'],
      }).keys(),
    ]).toEqual(['public.readings_time_idx']);
  });

  it('predicts no index when a time-only index survives up or up creates one', () => {
    const existing = { timeIndexes: new Map([['public.readings', ['public.my_time']]]) };
    expect(predict([], existing).size).toBe(0);
    // ...unless up drops it.
    expect(predict(['DROP INDEX "my_time"'], existing).size).toBe(1);
    for (const statement of [
      'CREATE INDEX "my_time" ON "readings" ("time")',
      'ALTER TABLE "readings" ADD CONSTRAINT "pk" PRIMARY KEY ("time")',
      'ALTER TABLE "readings" ADD CONSTRAINT "ex" EXCLUDE USING gist ("time" WITH =)',
    ]) {
      expect(predict([statement]).size).toBe(0);
    }
    // A multi-column index does not make create_hypertable() skip its own.
    expect(predict(['CREATE INDEX "i" ON "readings" ("time", "v")']).size).toBe(1);
  });

  it('ignores a converted table without a time dimension', () => {
    const noTime = { table: 'public.x', dimensions: [] } as unknown as HypertableState;
    expect(predictAutoIndexNames([], [noTime], catalog(), 'public').size).toBe(0);
  });
});

describe('withoutDownCollisions', () => {
  const auto = new Map([
    ['public.readings_time_idx', { table: 'public.readings', column: 'time' }],
  ]);
  const plain: LiveIndex = {
    name: 'public.readings_time_idx',
    table: 'public.readings',
    method: 'btree',
    natts: 1,
    unique: false,
    expression: false,
    partial: false,
    defaultOpclass: true,
    column: 'time',
  };
  const live = new Map([[plain.name, plain]]);
  const migration = (...down: string[]): ComposedMigration =>
    ({
      name: 'M',
      timestamp: 1,
      up: [],
      down: sql(...down),
      filtered: [],
    }) as unknown as ComposedMigration;
  const recreate = 'CREATE INDEX "readings_time_idx" ON "readings" ("time")';

  it('returns the migration untouched when no name is predicted or nothing collides', () => {
    const m = migration(recreate);
    expect(withoutDownCollisions(m, new Map(), live, 'public', 'filter')).toBe(m);
    const other = migration('CREATE INDEX "other" ON "readings" ("time")');
    expect(withoutDownCollisions(other, auto, live, 'public', 'filter')).toBe(other);
  });

  it('removes an equivalent plain inverse and reports it in filtered', () => {
    const out = withoutDownCollisions(
      migration(recreate, 'DROP TABLE "x"'),
      auto,
      live,
      'public',
      'filter',
    );
    expect(out.down.map((s) => s.sql)).toEqual(['DROP TABLE "x"']);
    expect(out.filtered).toEqual([
      expect.objectContaining({ side: 'down', object: 'public.readings_time_idx' }),
    ]);
  });

  it('refuses in strict mode instead of removing', () => {
    expect(
      thrownBy(() => withoutDownCollisions(migration(recreate), auto, live, 'public', 'strict')),
    ).toMatchObject(
      refused('down-collision', {
        cause: 'strict',
        table: 'public.readings',
        index: 'public.readings_time_idx',
        statement: recreate,
      }),
    );
  });

  it('always refuses a unique inverse or an index-backed constraint', () => {
    expect(
      thrownBy(() =>
        withoutDownCollisions(
          migration('CREATE UNIQUE INDEX "readings_time_idx" ON "readings" ("time")'),
          auto,
          live,
          'public',
          'filter',
        ),
      ),
    ).toMatchObject(refused('down-collision', { cause: 'unique-index' }));
    for (const constraint of [
      'ALTER TABLE "readings" ADD CONSTRAINT "readings_time_idx" UNIQUE ("time")',
      'ALTER TABLE "readings" ADD CONSTRAINT "readings_time_idx" PRIMARY KEY ("time")',
      'ALTER TABLE "readings" ADD CONSTRAINT "readings_time_idx" EXCLUDE USING gist ("time" WITH =)',
    ]) {
      expect(
        thrownBy(() =>
          withoutDownCollisions(migration(constraint), auto, live, 'public', 'filter'),
        ),
      ).toMatchObject(refused('down-collision', { cause: 'constraint', statement: constraint }));
    }
  });

  it('refuses an inverse that is not equivalent, by its text or by the catalog', () => {
    for (const text of [
      'CREATE INDEX "readings_time_idx" ON "readings" ("time", "v")',
      'CREATE INDEX "readings_time_idx" ON "readings" USING brin ("time")',
      'CREATE INDEX "readings_time_idx" ON "readings" ("time") WHERE "v" > 0',
    ]) {
      expect(
        thrownBy(() => withoutDownCollisions(migration(text), auto, live, 'public', 'filter')),
      ).toMatchObject(refused('down-collision', { cause: 'not-equivalent' }));
    }
    // The text looks plain, but the catalog shows an expression index (TypeORM's text is lossy).
    const expression = new Map([[plain.name, { ...plain, expression: true }]]);
    expect(
      thrownBy(() =>
        withoutDownCollisions(migration(recreate), auto, expression, 'public', 'filter'),
      ),
    ).toMatchObject(refused('down-collision', { cause: 'not-equivalent' }));
    // An index the catalog does not show cannot be proven equivalent.
    expect(
      thrownBy(() =>
        withoutDownCollisions(migration(recreate), auto, new Map(), 'public', 'filter'),
      ),
    ).toMatchObject(refused('down-collision', { cause: 'not-equivalent' }));
  });
});

describe('equivalence', () => {
  const owner = { table: 'public.readings', column: 'time' };
  const q = (raw: string): string =>
    raw.includes('.') ? raw.replace(/"/g, '') : `public.${raw.replace(/"/g, '')}`;
  const groups = (statement: string) => CREATE_INDEX.exec(statement)!.groups!;

  it('accepts a b-tree on the time column alone, in either direction', () => {
    expect(equivalentToAutoIndex(groups('CREATE INDEX "i" ON "readings" ("time")'), owner, q)).toBe(
      true,
    );
    expect(
      equivalentToAutoIndex(
        groups('CREATE INDEX "i" ON "readings" USING btree ("time" DESC)'),
        owner,
        q,
      ),
    ).toBe(true);
  });

  it('rejects another table, method, column set, predicate or INCLUDE', () => {
    for (const statement of [
      'CREATE INDEX "i" ON "other" ("time")',
      'CREATE INDEX "i" ON "readings" USING hash ("time")',
      'CREATE INDEX "i" ON "readings" ("v")',
      'CREATE INDEX "i" ON "readings" ("time") INCLUDE ("v")',
      'CREATE INDEX "i" ON "readings" ("time") WHERE "v" IS NOT NULL',
    ]) {
      expect(equivalentToAutoIndex(groups(statement), owner, q)).toBe(false);
    }
  });

  it('liveEquivalentToAutoIndex demands every catalog property', () => {
    const base: LiveIndex = {
      name: 'public.i',
      table: 'public.readings',
      method: 'btree',
      natts: 1,
      unique: false,
      expression: false,
      partial: false,
      defaultOpclass: true,
      column: 'time',
    };
    expect(liveEquivalentToAutoIndex(base, owner)).toBe(true);
    expect(liveEquivalentToAutoIndex(undefined, owner)).toBe(false);
    for (const change of [
      { table: 'public.other' },
      { method: 'gist' },
      { natts: 2 },
      { unique: true },
      { expression: true },
      { partial: true },
      { defaultOpclass: false },
      { defaultOpclass: null },
      { column: 'v' },
    ]) {
      expect(liveEquivalentToAutoIndex({ ...base, ...change }, owner)).toBe(false);
    }
  });
});
