import { describe, expect, it } from 'vitest';
import {
  TimescaleErrorCode,
  type HypertableState,
  type Operation,
  type PlanStep,
  type SchemaStateIR,
} from '@blueprime/timescaledb-core';
import {
  COMPOSE_GUARDS,
  assertAutoIndexesUnchanged,
  assertConversionTargetsExist,
  assertConvertedTablesEmpty,
  assertConvertibleTables,
  assertDeclaredAutoIndexesUntouched,
  assertDownFitsHypertables,
  assertNoBlockingAdvisories,
  assertNoConstraintTakesAnIndexName,
  assertNoExclusionUnderColumnstore,
  assertNoRefusedSteps,
  assertRenameSourcesUnused,
  assertRenameStandsAlone,
  assertRenameTargetsFree,
  assertUniquesAllowConversion,
  assertUpFitsHypertables,
  catalogFingerprint,
  enablesColumnstore,
  exclusionColumns,
  mergeStates,
  runCatalogGuards,
  runComposedGuards,
  runPlanGuards,
  CATALOG_FACT_KEYS,
  tablesWithOwnTimeIndex,
  type CatalogBase,
  type CatalogFacts,
  type CatalogLoaders,
  type ComposedFacts,
  type LoadFact,
} from '../src/migrations/compose-guards.js';
import { refused, thrownBy } from './support/refusal.js';

/**
 * Every refusal of generateComposedMigration, unit-tested on hand-built facts (#312). The live
 * suites (generate-composed.integration.test.ts) prove the facts are read correctly; these prove
 * what each guard does with them, without a database.
 */

const ht = (table: string, time = 'time', space: string[] = []): HypertableState =>
  ({
    table,
    dimensions: [
      { kind: 'time', column: time },
      ...space.map((column) => ({ kind: 'space', column })),
    ],
  }) as unknown as HypertableState;

const empty: SchemaStateIR = { hypertables: [], continuousAggregates: [] };
const sql = (...statements: string[]): { sql: string }[] => statements.map((s) => ({ sql: s }));

/** Facts for a database where nothing is wrong; each test overrides what it needs. */
function facts(over: Partial<CatalogFacts> = {}): CatalogFacts {
  return {
    advisories: [],
    steps: [],
    defaultSchema: 'public',
    merged: empty,
    toCreate: new Set(),
    renameSources: [],
    renameTargets: [],
    occupiedRenameTargets: [],
    synchronizedTables: new Set(),
    converting: [],
    fresh: [],
    populated: [],
    convertingRelations: [],
    convertingUniques: [],
    typeorm: { up: [], down: [] },
    catalog: { owned: new Map(), declared: [] },
    catalogAgain: { owned: new Map(), declared: [] },
    ...over,
  };
}

const composedFacts = (over: Partial<ComposedFacts> = {}): ComposedFacts => ({
  ...facts(over),
  composedUp: [],
  exclusions: [],
  ...over,
});

const step = (operation: Record<string, unknown>): PlanStep =>
  ({ operation: operation as unknown as Operation, safety: 'online-safe', reason: '' }) as PlanStep;

/** Loaders that hand back the given facts (defaults from {@link facts}), recording the order. */
function loadersFrom(over: Partial<CatalogFacts>, order: string[] = []): CatalogLoaders {
  const all = facts(over);
  const loaders: Record<string, () => Promise<unknown>> = {};
  for (const key of CATALOG_FACT_KEYS) {
    loaders[key] = async () => {
      order.push(key);
      return all[key];
    };
  }
  return loaders as unknown as CatalogLoaders;
}

/** The catalog-free part of {@link facts}. */
function baseOf(f: CatalogFacts): CatalogBase {
  const base: Record<string, unknown> = { ...f };
  for (const key of CATALOG_FACT_KEYS) delete base[key];
  return base as CatalogBase;
}

const readings = ht('public.readings');
const mergedReadings: SchemaStateIR = { hypertables: [readings], continuousAggregates: [] };

/**
 * One fixture per registered guard that makes exactly that guard refuse, run through the real
 * runner: deleting a guard from COMPOSE_GUARDS, or a guard reading a fact it did not declare in
 * `needs` (the runner gives it no others), fails here.
 */
const FAILING: Record<string, Partial<CatalogFacts>> = {
  'blocking-advisory': { advisories: [{ kind: 'not-expressible', object: 'v', detail: 'd' }] },
  'refused-step': {
    steps: [
      step({
        kind: 'alterRetentionPolicy',
        table: 'public.readings',
        from: '30 days',
        to: '7 days',
      }),
    ],
  },
  'rename-target-occupied': { occupiedRenameTargets: ['public.m'] },
  'rename-source-in-use': {
    renameSources: ['public.readings'],
    renameTargets: ['public.m'],
    synchronizedTables: new Set(['public.readings']),
  },
  'rename-not-alone': {
    renameSources: ['public.readings'],
    renameTargets: ['public.m'],
    typeorm: { up: sql('CREATE TABLE "a" ()'), down: [] },
  },
  'conversion-target-missing': { fresh: [readings] },
  'converted-table-populated': { populated: ['public.readings'] },
  'unconvertible-table': {
    convertingRelations: [{ name: 'public.readings', kind: 'p', persistence: 'p' }],
  },
  'unique-without-partitioning': {
    merged: mergedReadings,
    typeorm: { up: sql('CREATE UNIQUE INDEX "u" ON "readings" ("v")'), down: [] },
  },
  'auto-indexes-unchanged': {
    catalogAgain: { owned: new Map([['public.readings', ['public.x']]]), declared: [] },
  },
  'declared-auto-index-touched': {
    catalog: { owned: new Map(), declared: ['public.readings_time_idx'] },
    catalogAgain: { owned: new Map(), declared: ['public.readings_time_idx'] },
    typeorm: { up: sql('DROP INDEX "public"."readings_time_idx"'), down: [] },
  },
  'constraint-takes-index-name': {
    catalog: { owned: new Map([['public.readings', ['public.readings_time_idx']]]), declared: [] },
    catalogAgain: {
      owned: new Map([['public.readings', ['public.readings_time_idx']]]),
      declared: [],
    },
    typeorm: {
      up: sql('ALTER TABLE "other" ADD CONSTRAINT "readings_time_idx" UNIQUE ("a")'),
      down: [],
    },
  },
  'hypertable-fit-up': {
    merged: mergedReadings,
    typeorm: { up: sql('ALTER TABLE "readings" DROP COLUMN "time"'), down: [] },
  },
  'hypertable-fit-down': {
    merged: mergedReadings,
    typeorm: { up: [], down: sql('ALTER TABLE "readings" DROP COLUMN "time"') },
  },
  'exclusion-under-columnstore': {},
};

describe('COMPOSE_GUARDS', () => {
  it('is exactly this list, in this order', () => {
    // The order is the order of the inline checks it replaced (#312): which refusal a caller sees
    // when several apply, and which reads happen before it, are part of the behaviour.
    expect(COMPOSE_GUARDS.map((g) => `${g.stage}:${g.name}`)).toEqual([
      'plan:blocking-advisory',
      'plan:refused-step',
      'catalog:rename-target-occupied',
      'catalog:rename-source-in-use',
      'catalog:rename-not-alone',
      'catalog:conversion-target-missing',
      'catalog:converted-table-populated',
      'catalog:unconvertible-table',
      'catalog:unique-without-partitioning',
      'catalog:auto-indexes-unchanged',
      'catalog:declared-auto-index-touched',
      'catalog:constraint-takes-index-name',
      'catalog:hypertable-fit-up',
      'catalog:hypertable-fit-down',
      'composed:exclusion-under-columnstore',
    ]);
    expect(Object.keys(FAILING).sort()).toEqual(COMPOSE_GUARDS.map((g) => g.name).sort());
  });

  for (const guard of COMPOSE_GUARDS) {
    it(`refuses through the runner as context.guard "${guard.name}"`, async () => {
      const over = FAILING[guard.name]!;
      const expected =
        guard.name === 'auto-indexes-unchanged'
          ? { code: TimescaleErrorCode.CONCURRENT_SCHEMA_CHANGE, context: { guard: guard.name } }
          : refused(guard.name);
      if (guard.stage === 'plan') {
        expect(thrownBy(() => runPlanGuards(facts(over)))).toMatchObject(expected);
      } else if (guard.stage === 'catalog') {
        await expect(
          runCatalogGuards(baseOf(facts(over)), loadersFrom(over)),
        ).rejects.toMatchObject(expected);
      } else {
        const enable =
          'ALTER TABLE "public"."readings" SET (timescaledb.enable_columnstore = true)';
        expect(
          thrownBy(() =>
            runComposedGuards(
              composedFacts({
                composedUp: sql(enable),
                exclusions: [{ table: 'public.readings', name: 'ex' }],
              }),
            ),
          ),
        ).toMatchObject(expected);
      }
    });
  }

  it('passes clean facts through every stage, and returns every catalog fact', async () => {
    expect(() => runPlanGuards(facts())).not.toThrow();
    const all = await runCatalogGuards(baseOf(facts()), loadersFrom({}));
    for (const key of CATALOG_FACT_KEYS) expect(all).toHaveProperty(key);
    expect(() => runComposedGuards(composedFacts())).not.toThrow();
  });

  it('stops at the first refusal, before reading what later guards need', async () => {
    // Both rename guards would refuse; the earlier wins, and TypeORM's diff is never read.
    const order: string[] = [];
    const over = {
      ...FAILING['rename-target-occupied'],
      ...FAILING['rename-source-in-use'],
    };
    await expect(
      runCatalogGuards(baseOf(facts(over)), loadersFrom(over, order)),
    ).rejects.toMatchObject(refused('rename-target-occupied'));
    expect(order).toEqual(['occupiedRenameTargets']);
  });

  it('reads each fact once, when the first guard that needs it runs', async () => {
    const order: string[] = [];
    await runCatalogGuards(baseOf(facts()), loadersFrom({}, order));
    expect(order).toEqual([
      'occupiedRenameTargets',
      'typeorm',
      'fresh',
      'populated',
      'convertingRelations',
      'convertingUniques',
      'catalog',
      'catalogAgain',
      'converting',
    ]);
  });

  it('lets a loader load what it must follow', async () => {
    const order: string[] = [];
    const loaders = {
      ...loadersFrom({}, order),
      catalogAgain: async (load: LoadFact) => {
        await load('typeorm');
        order.push('catalogAgain');
        return facts().catalogAgain;
      },
    } as CatalogLoaders;
    await runCatalogGuards(baseOf(facts()), loaders);
    expect(order.indexOf('typeorm')).toBeLessThan(order.indexOf('catalogAgain'));
    expect(order.filter((k) => k === 'typeorm')).toHaveLength(1);
  });

  it('runs only the guards of its own stage', () => {
    expect(() => runPlanGuards(facts(FAILING['converted-table-populated']))).not.toThrow();
    expect(() =>
      runComposedGuards(composedFacts(FAILING['converted-table-populated'])),
    ).not.toThrow();
  });
});

describe('plan stage', () => {
  it('refuses a not-expressible advisory, and ignores a not-compared one', () => {
    const blocking = { kind: 'not-expressible' as const, object: 'public.hourly', detail: 'x' };
    const benign = { kind: 'not-compared' as const, object: 'caggs', detail: 'y' };
    expect(() => assertNoBlockingAdvisories(facts({ advisories: [benign] }))).not.toThrow();
    expect(
      thrownBy(() => assertNoBlockingAdvisories(facts({ advisories: [benign, blocking] }))),
    ).toMatchObject(refused('blocking-advisory', { advisories: [blocking] }));
  });

  it('refuses a refuse-by-default step (a shortened retention), and allows a safe one', () => {
    const shorten = step({
      kind: 'alterRetentionPolicy',
      table: 'public.readings',
      from: '30 days',
      to: '7 days',
    });
    const lengthen = step({
      kind: 'alterRetentionPolicy',
      table: 'public.readings',
      from: '7 days',
      to: '30 days',
    });
    expect(() => assertNoRefusedSteps(facts({ steps: [lengthen] }))).not.toThrow();
    expect(
      thrownBy(() => assertNoRefusedSteps(facts({ steps: [lengthen, shorten] }))),
    ).toMatchObject(refused('refused-step', { steps: ['alterRetentionPolicy'] }));
  });

  it('refuses adding a retention policy: no policy is infinite retention (#324)', () => {
    const add = step({
      kind: 'addRetentionPolicy',
      table: 'public.readings',
      dropAfter: '30 days',
    });
    expect(thrownBy(() => assertNoRefusedSteps(facts({ steps: [add] })))).toMatchObject(
      refused('refused-step', { steps: ['addRetentionPolicy'] }),
    );
  });

  it('refuses 30 days -> 1 month: a month can be 28 days (#324)', () => {
    const monthly = step({
      kind: 'alterRetentionPolicy',
      table: 'public.readings',
      from: '30 days',
      to: '1 month',
    });
    expect(thrownBy(() => assertNoRefusedSteps(facts({ steps: [monthly] })))).toMatchObject(
      refused('refused-step', { steps: ['alterRetentionPolicy'] }),
    );
  });
});

describe('catalog stage', () => {
  it('refuses with CONCURRENT_SCHEMA_CHANGE when the auto indexes moved between reads', () => {
    const before = { owned: new Map([['public.readings', ['readings_time_idx']]]), declared: [] };
    const after = { owned: new Map([['public.readings', ['other_idx']]]), declared: [] };
    expect(() =>
      assertAutoIndexesUnchanged(facts({ catalog: before, catalogAgain: before })),
    ).not.toThrow();
    expect(
      thrownBy(() => assertAutoIndexesUnchanged(facts({ catalog: before, catalogAgain: after }))),
    ).toMatchObject({
      code: TimescaleErrorCode.CONCURRENT_SCHEMA_CHANGE,
      context: { guard: 'auto-indexes-unchanged' },
    });
  });

  it('refuses a rename onto an occupied name', () => {
    expect(() => assertRenameTargetsFree(facts())).not.toThrow();
    expect(
      thrownBy(() =>
        assertRenameTargetsFree(facts({ occupiedRenameTargets: ['public.measurements'] })),
      ),
    ).toMatchObject(refused('rename-target-occupied', { tables: ['public.measurements'] }));
  });

  it('refuses renaming away a name an entity still synchronizes', () => {
    const f = { renameSources: ['public.readings'], renameTargets: ['public.measurements'] };
    expect(() =>
      assertRenameSourcesUnused(facts({ ...f, synchronizedTables: new Set(['public.other']) })),
    ).not.toThrow();
    expect(
      thrownBy(() =>
        assertRenameSourcesUnused(
          facts({ ...f, synchronizedTables: new Set(['public.readings']) }),
        ),
      ),
    ).toMatchObject(refused('rename-source-in-use', { tables: ['public.readings'] }));
  });

  it('refuses a rename composed with any TypeORM statement, and allows it alone', () => {
    const f = { renameSources: ['public.readings'], renameTargets: ['public.measurements'] };
    expect(() => assertRenameStandsAlone(facts(f))).not.toThrow();
    // No rename: TypeORM statements alone are fine.
    expect(() =>
      assertRenameStandsAlone(facts({ typeorm: { up: sql('CREATE TABLE "a" ()'), down: [] } })),
    ).not.toThrow();
    const up = sql(...Array.from({ length: 7 }, (_, i) => `CREATE TABLE "t${i}" ()`));
    const err = thrownBy(() => assertRenameStandsAlone(facts({ ...f, typeorm: { up, down: [] } })));
    expect(err).toMatchObject(
      refused('rename-not-alone', {
        renames: '"public.readings" → "public.measurements"',
        statements: 7,
        sql: up.map((s) => s.sql),
      }),
    );
  });

  it('refuses a fresh hypertable TypeORM does not create', () => {
    const fresh = [ht('public.readings')];
    expect(() =>
      assertConversionTargetsExist(
        facts({
          fresh,
          typeorm: { up: sql('CREATE TABLE "readings" ("time" timestamptz)'), down: [] },
        }),
      ),
    ).not.toThrow();
    expect(thrownBy(() => assertConversionTargetsExist(facts({ fresh })))).toMatchObject(
      refused('conversion-target-missing', { tables: ['public.readings'] }),
    );
  });

  it('refuses converting a table that holds rows', () => {
    expect(() => assertConvertedTablesEmpty(facts())).not.toThrow();
    expect(
      thrownBy(() => assertConvertedTablesEmpty(facts({ populated: ['public.readings'] }))),
    ).toMatchObject(refused('converted-table-populated', { tables: ['public.readings'] }));
  });

  it('refuses a partitioned, unlogged or temporary table, and allows an ordinary one', () => {
    const rel = (kind: string, persistence: string) => ({ name: 'public.t', kind, persistence });
    expect(() =>
      assertConvertibleTables(facts({ convertingRelations: [rel('r', 'p')] })),
    ).not.toThrow();
    for (const [kind, persistence, problem] of [
      ['p', 'p', '"public.t" is a partitioned table (PARTITION BY)'],
      ['r', 'u', '"public.t" is UNLOGGED'],
      ['r', 't', '"public.t" is a temporary table'],
    ] as const) {
      expect(
        thrownBy(() =>
          assertConvertibleTables(facts({ convertingRelations: [rel(kind, persistence)] })),
        ),
      ).toMatchObject(refused('unconvertible-table', { problems: [problem] }));
    }
  });

  describe('unique indexes vs partitioning', () => {
    const readings = ht('public.readings');
    const converting = (over: Partial<CatalogFacts>): CatalogFacts =>
      facts({
        merged: { hypertables: [readings], continuousAggregates: [] },
        toCreate: new Set(['public.readings']),
        converting: ['public.readings'],
        ...over,
      });
    const unique = (columns: string[], over: Record<string, unknown> = {}) => ({
      table: 'public.readings',
      name: 'public.uq',
      constraint: 'uq',
      expression: false,
      columns,
      ...over,
    });

    it('is a no-op without hypertables', () => {
      expect(() => assertUniquesAllowConversion(facts())).not.toThrow();
    });

    it('refuses an existing unique without the time column, allows one with it', () => {
      expect(() =>
        assertUniquesAllowConversion(converting({ convertingUniques: [unique(['id', 'time'])] })),
      ).not.toThrow();
      expect(
        thrownBy(() =>
          assertUniquesAllowConversion(converting({ convertingUniques: [unique(['id'])] })),
        ),
      ).toMatchObject(
        refused('unique-without-partitioning', {
          table: 'public.readings',
          index: 'public.uq',
          constraint: 'uq',
          missing: ['time'],
          converting: true,
        }),
      );
    });

    it('refuses an expression index even if it names the column', () => {
      expect(
        thrownBy(() =>
          assertUniquesAllowConversion(
            converting({ convertingUniques: [unique(['time'], { expression: true })] }),
          ),
        ),
      ).toMatchObject(refused('unique-without-partitioning', { missing: ['time'] }));
    });

    it('forgets a unique that up drops (index or constraint)', () => {
      for (const drop of [
        'DROP INDEX "public"."uq"',
        'ALTER TABLE "readings" DROP CONSTRAINT "uq"',
      ]) {
        expect(() =>
          assertUniquesAllowConversion(
            converting({
              convertingUniques: [unique(['id'])],
              typeorm: { up: sql(drop), down: [] },
            }),
          ),
        ).not.toThrow();
      }
    });

    it('sees uniques up creates: CREATE UNIQUE INDEX, inline key, exclusion', () => {
      for (const [statement, index] of [
        ['CREATE UNIQUE INDEX "uq_s" ON "readings" ("sensor")', 'public.uq_s'],
        ['ALTER TABLE "readings" ADD CONSTRAINT "uq_c" UNIQUE ("sensor")', 'public.uq_c'],
        [
          'ALTER TABLE "readings" ADD CONSTRAINT "ex" EXCLUDE USING gist ("sensor" WITH =)',
          'public.ex',
        ],
      ] as const) {
        expect(
          thrownBy(() =>
            assertUniquesAllowConversion(converting({ typeorm: { up: sql(statement), down: [] } })),
          ),
        ).toMatchObject(refused('unique-without-partitioning', { index, missing: ['time'] }));
      }
      // A plain (non-unique) index is not a unique.
      expect(() =>
        assertUniquesAllowConversion(
          converting({
            typeorm: { up: sql('CREATE INDEX "i" ON "readings" ("sensor")'), down: [] },
          }),
        ),
      ).not.toThrow();
    });

    it('explains a column rename the existing index does not follow', () => {
      const err = thrownBy(() =>
        assertUniquesAllowConversion(
          converting({
            convertingUniques: [unique(['recorded_at'])],
            typeorm: {
              up: sql('ALTER TABLE "readings" RENAME COLUMN "recorded_at" TO "time"'),
              down: [],
            },
          }),
        ),
      );
      expect(err).toMatchObject(
        refused('unique-without-partitioning', { renamedColumns: ['"recorded_at" → "time"'] }),
      );
    });

    it('words an existing hypertable as TypeORM adding the index', () => {
      expect(
        thrownBy(() =>
          assertUniquesAllowConversion(
            facts({
              merged: { hypertables: [readings], continuousAggregates: [] },
              typeorm: { up: sql('CREATE UNIQUE INDEX "u" ON "readings" ("sensor")'), down: [] },
            }),
          ),
        ),
      ).toMatchObject(refused('unique-without-partitioning', { converting: false }));
    });
  });

  it('refuses a TypeORM change to a declared auto-shaped index, ignores unrelated statements', () => {
    const catalog = { owned: new Map(), declared: ['public.readings_time_idx'] };
    expect(() => assertDeclaredAutoIndexesUntouched(facts())).not.toThrow();
    expect(() =>
      assertDeclaredAutoIndexesUntouched(
        facts({ catalog, typeorm: { up: sql('CREATE TABLE "x" ("a" int)'), down: [] } }),
      ),
    ).not.toThrow();
    expect(
      thrownBy(() =>
        assertDeclaredAutoIndexesUntouched(
          facts({
            catalog,
            typeorm: { up: sql('DROP INDEX "public"."readings_time_idx"'), down: [] },
          }),
        ),
      ),
    ).toMatchObject(
      refused('declared-auto-index-touched', {
        declared: ['public.readings_time_idx'],
        statements: ['DROP INDEX "public"."readings_time_idx"'],
      }),
    );
  });

  it('refuses a constraint named like a kept auto index, in ALTER or inline CREATE TABLE', () => {
    const catalog = {
      owned: new Map([['public.readings', ['public.readings_time_idx']]]),
      declared: [],
    };
    expect(() => assertNoConstraintTakesAnIndexName(facts())).not.toThrow();
    for (const statement of [
      'ALTER TABLE "readings" ADD CONSTRAINT "readings_time_idx" UNIQUE ("id", "time")',
      'CREATE TABLE "audit" ("id" int, CONSTRAINT "readings_time_idx" UNIQUE ("id"))',
    ]) {
      expect(
        thrownBy(() =>
          assertNoConstraintTakesAnIndexName(
            facts({ catalog, typeorm: { up: sql(statement), down: [] } }),
          ),
        ),
      ).toMatchObject(
        refused('constraint-takes-index-name', {
          constraint: 'public.readings_time_idx',
          statement,
        }),
      );
    }
    // A declared (set-aside) auto-shaped index's name is protected too.
    const declaredOnly = { owned: new Map(), declared: ['public.my_time_idx'] };
    const takesDeclared =
      'ALTER TABLE "readings" ADD CONSTRAINT "my_time_idx" UNIQUE ("id", "time")';
    expect(
      thrownBy(() =>
        assertNoConstraintTakesAnIndexName(
          facts({ catalog: declaredOnly, typeorm: { up: sql(takesDeclared), down: [] } }),
        ),
      ),
    ).toMatchObject(refused('constraint-takes-index-name', { constraint: 'public.my_time_idx' }));
    // Another schema's same name is a different relation.
    expect(() =>
      assertNoConstraintTakesAnIndexName(
        facts({
          catalog,
          typeorm: {
            up: sql('ALTER TABLE "other"."t" ADD CONSTRAINT "readings_time_idx" UNIQUE ("a")'),
            down: [],
          },
        }),
      ),
    ).not.toThrow();
  });

  describe('hypertable fit', () => {
    const merged = {
      hypertables: [ht('public.readings', 'time', ['sensor'])],
      continuousAggregates: [],
    };

    it('refuses up dropping a partitioning column or its NOT NULL on an existing hypertable', () => {
      for (const [statement, column] of [
        ['ALTER TABLE "readings" DROP COLUMN "time"', 'time'],
        ['ALTER TABLE "readings" ALTER COLUMN "sensor" DROP NOT NULL', 'sensor'],
      ] as const) {
        expect(
          thrownBy(() =>
            assertUpFitsHypertables(facts({ merged, typeorm: { up: sql(statement), down: [] } })),
          ),
        ).toMatchObject(
          refused('hypertable-fit-up', {
            problem: 'partitioning-column',
            table: 'public.readings',
            column,
          }),
        );
      }
      // Another column is fine.
      expect(() =>
        assertUpFitsHypertables(
          facts({
            merged,
            typeorm: { up: sql('ALTER TABLE "readings" DROP COLUMN "v"'), down: [] },
          }),
        ),
      ).not.toThrow();
    });

    it('skips up on a hypertable this migration creates (TypeORM builds it first)', () => {
      expect(() =>
        assertUpFitsHypertables(
          facts({
            merged,
            toCreate: new Set(['public.readings']),
            typeorm: { up: sql('ALTER TABLE "readings" DROP COLUMN "time"'), down: [] },
          }),
        ),
      ).not.toThrow();
    });

    it('refuses down restoring a unique without every partitioning column, in each form', () => {
      for (const statement of [
        'CREATE UNIQUE INDEX "u" ON "readings" ("time")',
        'ALTER TABLE "readings" ADD CONSTRAINT "u" UNIQUE ("time")',
        'ALTER TABLE "readings" ADD CONSTRAINT "ex" EXCLUDE USING gist ("time" WITH =)',
      ]) {
        expect(
          thrownBy(() =>
            assertDownFitsHypertables(
              facts({
                merged,
                toCreate: new Set(['public.readings']),
                typeorm: { up: [], down: sql(statement) },
              }),
            ),
          ),
        ).toMatchObject(
          refused('hypertable-fit-down', {
            problem: 'unique-without-partitioning',
            missing: ['sensor'],
            statement,
          }),
        );
      }
      expect(() =>
        assertDownFitsHypertables(
          facts({
            merged,
            typeorm: {
              up: [],
              down: sql('CREATE UNIQUE INDEX "u" ON "readings" ("sensor", "time")'),
            },
          }),
        ),
      ).not.toThrow();
      // Up never checks keys it adds: that is assertUniquesAllowConversion's job, with the catalog.
      expect(() =>
        assertUpFitsHypertables(
          facts({
            merged,
            typeorm: { up: sql('CREATE UNIQUE INDEX "u" ON "readings" ("v")'), down: [] },
          }),
        ),
      ).not.toThrow();
    });

    it('refuses down dropping NOT NULL from a partitioning column', () => {
      expect(
        thrownBy(() =>
          assertDownFitsHypertables(
            facts({
              merged,
              typeorm: {
                up: [],
                down: sql('ALTER TABLE "readings" ALTER COLUMN "sensor" DROP NOT NULL'),
              },
            }),
          ),
        ),
      ).toMatchObject(
        refused('hypertable-fit-down', { problem: 'partitioning-column', column: 'sensor' }),
      );
    });

    it('refuses down dropping a partitioning column', () => {
      expect(
        thrownBy(() =>
          assertDownFitsHypertables(
            facts({
              merged,
              typeorm: { up: [], down: sql('ALTER TABLE "readings" DROP COLUMN "time"') },
            }),
          ),
        ),
      ).toMatchObject(
        refused('hypertable-fit-down', { problem: 'partitioning-column', column: 'time' }),
      );
    });
  });
});

describe('composed stage — exclusion under columnstore', () => {
  const enable =
    'ALTER TABLE "public"."readings" SET (timescaledb.enable_columnstore = true, timescaledb.segmentby = \'s\')';

  it('is a no-op when nothing enables the columnstore', () => {
    expect(() =>
      assertNoExclusionUnderColumnstore(
        composedFacts({ exclusions: [{ table: 'public.readings', name: 'ex' }] }),
      ),
    ).not.toThrow();
  });

  it('refuses enabling it on a table with an existing exclusion', () => {
    expect(
      thrownBy(() =>
        assertNoExclusionUnderColumnstore(
          composedFacts({
            composedUp: sql(enable),
            exclusions: [{ table: 'public.readings', name: 'ex' }],
          }),
        ),
      ),
    ).toMatchObject(
      refused('exclusion-under-columnstore', {
        table: 'public.readings',
        exclusions: ['ex'],
        statement: enable,
      }),
    );
  });

  it('refuses one up adds, and allows one up drops first', () => {
    const add = 'ALTER TABLE "readings" ADD CONSTRAINT "ex2" EXCLUDE USING gist ("s" WITH =)';
    expect(
      thrownBy(() =>
        assertNoExclusionUnderColumnstore(composedFacts({ composedUp: sql(add, enable) })),
      ),
    ).toMatchObject(refused('exclusion-under-columnstore', { exclusions: ['ex2'] }));
    expect(() =>
      assertNoExclusionUnderColumnstore(
        composedFacts({
          composedUp: sql('ALTER TABLE "readings" DROP CONSTRAINT "ex"', enable),
          exclusions: [{ table: 'public.readings', name: 'ex' }],
        }),
      ),
    ).not.toThrow();
  });

  it('follows a table rename', () => {
    const enableNew =
      'ALTER TABLE "public"."measurements" SET (timescaledb.enable_columnstore = true)';
    expect(
      thrownBy(() =>
        assertNoExclusionUnderColumnstore(
          composedFacts({
            composedUp: sql('ALTER TABLE "public"."readings" RENAME TO "measurements"', enableNew),
            exclusions: [{ table: 'public.readings', name: 'ex' }],
          }),
        ),
      ),
    ).toMatchObject(refused('exclusion-under-columnstore', { table: 'public.measurements' }));
  });

  it('detects columnstore enablement, not a mention in a literal', () => {
    expect(enablesColumnstore(sql(enable))).toBe(true);
    expect(
      enablesColumnstore(
        sql('ALTER TABLE "t" SET (timescaledb.compress, timescaledb.compress_segmentby = \'s\')'),
      ),
    ).toBe(true);
    expect(
      enablesColumnstore(sql('COMMENT ON TABLE "t" IS \'timescaledb.enable_columnstore = true\'')),
    ).toBe(false);
    expect(
      enablesColumnstore(sql('ALTER TABLE "t" SET (timescaledb.enable_columnstore = false)')),
    ).toBe(false);
  });
});

describe('pure helpers', () => {
  it('mergeStates keeps current on overlap and adds only new desired hypertables and caggs', () => {
    const current: SchemaStateIR = {
      hypertables: [ht('public.readings', 'ts')],
      continuousAggregates: [{ viewName: 'public.hourly' } as never],
    };
    const desired: SchemaStateIR = {
      hypertables: [ht('readings', 'time'), ht('public.events')],
      continuousAggregates: [
        { viewName: 'public.hourly' } as never,
        { viewName: 'public.daily' } as never,
      ],
    };
    const merged = mergeStates(current, desired, 'public');
    expect(merged.hypertables.map((h) => [h.table, h.dimensions[0]?.column])).toEqual([
      ['public.readings', 'ts'],
      ['public.events', 'time'],
    ]);
    expect(merged.continuousAggregates.map((c) => c.viewName)).toEqual([
      'public.hourly',
      'public.daily',
    ]);
  });

  it('catalogFingerprint ignores order but not content, and cannot be spoofed by separators', () => {
    const a = {
      owned: new Map([
        ['public.b', ['y', 'x']],
        ['public.a', []],
      ]),
      declared: ['d2', 'd1'],
    };
    const b = {
      owned: new Map([
        ['public.a', []],
        ['public.b', ['x', 'y']],
      ]),
      declared: ['d1', 'd2'],
    };
    expect(catalogFingerprint(a)).toBe(catalogFingerprint(b));
    expect(catalogFingerprint(a)).not.toBe(catalogFingerprint({ ...b, declared: ['d1'] }));
    // String assembly joined names with ',' / ';' / '=' / '|': a name holding one of those could
    // make two different reads print alike. JSON cannot.
    const joined = { owned: new Map([['public.t', ['a,b']]]), declared: [] };
    const split = { owned: new Map([['public.t', ['a', 'b']]]), declared: [] };
    expect(catalogFingerprint(joined)).not.toBe(catalogFingerprint(split));
    const piped = { owned: new Map([['public.t', ['x|y']]]), declared: [] };
    const declared = { owned: new Map([['public.t', ['x']]]), declared: ['y'] };
    expect(catalogFingerprint(piped)).not.toBe(catalogFingerprint(declared));
  });

  it('exclusionColumns strips the operators', () => {
    expect(exclusionColumns('"a" WITH =, tstzrange("b", "c") WITH &&')).toBe(
      '"a", tstzrange("b", "c")',
    );
    expect(exclusionColumns(undefined)).toBeUndefined();
  });

  it('tablesWithOwnTimeIndex finds a fresh table whose up indexes time under another name', () => {
    const fresh = [ht('public.readings')];
    const own = (statement: string): string[] =>
      tablesWithOwnTimeIndex(sql(statement), fresh, 'public');
    expect(own('CREATE INDEX "my_time" ON "readings" ("time")')).toEqual(['public.readings']);
    expect(own('CREATE INDEX "readings_time_idx" ON "readings" ("time")')).toEqual([]);
    expect(own('CREATE INDEX "my" ON "readings" ("time", "s")')).toEqual([]);
    expect(
      own('CREATE TABLE "readings" ("time" timestamptz, CONSTRAINT "pk" PRIMARY KEY ("time"))'),
    ).toEqual(['public.readings']);
    expect(
      own(
        'CREATE TABLE "readings" ("time" timestamptz, CONSTRAINT "ex" EXCLUDE USING gist ("time" WITH =))',
      ),
    ).toEqual(['public.readings']);
    expect(own('CREATE INDEX "my_time" ON "other" ("time")')).toEqual([]);
  });
});
