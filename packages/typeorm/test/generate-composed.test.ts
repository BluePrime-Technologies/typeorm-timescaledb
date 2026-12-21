import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataSource } from 'typeorm';
import {
  TimescaleErrorCode,
  type HypertableState,
  type Plan,
  type SchemaStateIR,
} from '@blueprime/timescaledb-core';
import { refused, thrownBy } from './support/refusal.js';

/**
 * generateComposedMigration's orchestration, with its reads stubbed (#312): what it reads, in which
 * stage the guards run, and that the merged state is computed once. Each guard's own behaviour is
 * pinned in compose-guards.test.ts; the live suite runs the whole thing against TimescaleDB.
 */

const mocks = vi.hoisted(() => ({
  previewPushPlan: vi.fn(),
  readTypeormDiff: vi.fn(),
  readCatalogAutoIndexes: vi.fn(),
  planToMigration: vi.fn(),
  mergeStates: vi.fn(),
}));

vi.mock('../src/runtime/push.js', () => ({ previewPushPlan: mocks.previewPushPlan }));
vi.mock('../src/migrations/typeorm-diff.js', () => ({ readTypeormDiff: mocks.readTypeormDiff }));
vi.mock('../src/migrations/auto-indexes.js', () => ({
  readCatalogAutoIndexes: mocks.readCatalogAutoIndexes,
}));
vi.mock('../src/migrations/generate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/migrations/generate.js')>()),
  planToMigration: mocks.planToMigration,
}));
vi.mock('../src/migrations/compose-guards.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/migrations/compose-guards.js')>();
  mocks.mergeStates.mockImplementation(actual.mergeStates);
  return { ...actual, mergeStates: mocks.mergeStates };
});

const { generateComposedMigration } = await import('../src/migrations/generate-composed.js');

const ht = (table: string): HypertableState =>
  ({ table, dimensions: [{ kind: 'time', column: 'time' }] }) as unknown as HypertableState;

const events = ht('public.events');
const readings = ht('public.readings');

/** Existing `events` hypertable; `readings` exists as an ordinary table and is converted. */
function scenario(over: { plan?: Partial<Plan>; current?: SchemaStateIR } = {}): void {
  mocks.previewPushPlan.mockResolvedValue({
    plan: {
      steps: [
        {
          operation: { kind: 'createHypertable', table: 'public.readings' },
          safety: 'online-safe',
          reason: '',
        },
      ],
      advisories: [],
      ...over.plan,
    },
    current: over.current ?? { hypertables: [events], continuousAggregates: [] },
    desired: { hypertables: [events, readings], continuousAggregates: [] },
  });
  mocks.planToMigration.mockReturnValue({
    name: 'Timescale1700000000000',
    timestamp: 1_700_000_000_000,
    up: ["SELECT create_hypertable('public.readings', by_range('time'));"],
    down: [],
  });
  mocks.readTypeormDiff.mockResolvedValue({ up: [], down: [] });
  mocks.readCatalogAutoIndexes.mockResolvedValue({
    owned: new Map([['public.events', ['public.events_time_idx']]]),
    declared: [],
  });
}

/** A DataSource whose catalog answers by query shape; every query is recorded. */
function dataSource(answers: { populated?: boolean; exclusions?: object[] } = {}): {
  ds: DataSource;
  queries: string[];
} {
  const queries: string[] = [];
  const query = vi.fn(async (sql: string) => {
    queries.push(sql);
    if (sql.includes("c.relkind IN ('r', 'p')")) return [{ schema: 'public', table: 'readings' }];
    if (sql.includes('SELECT EXISTS')) return [{ any: answers.populated === true }];
    if (sql.includes('relpersistence')) {
      return [{ name: 'public.readings', kind: 'r', persistence: 'p' }];
    }
    if (sql.includes("c.contype = 'x'")) return answers.exclusions ?? [];
    return [];
  });
  const ds = {
    isInitialized: true,
    driver: { searchSchema: 'public' },
    options: {},
    entityMetadatas: [],
    query,
  } as unknown as DataSource;
  return { ds, queries };
}

beforeEach(() => {
  mocks.mergeStates.mockClear();
  mocks.readCatalogAutoIndexes.mockReset();
  mocks.readTypeormDiff.mockReset();
  scenario();
});

describe('generateComposedMigration — orchestration (#312)', () => {
  it('computes the merged state exactly once per generation', async () => {
    const { ds, queries } = dataSource();
    const m = await generateComposedMigration(ds, { continuousAggregates: [] });
    expect(m.up.map((s) => s.sql)).toEqual([
      "SELECT create_hypertable('public.readings', by_range('time'));",
    ]);
    // A conversion exercises every consumer of the merged state: the unique check, ownership, and
    // both hypertable-fit checks. Before #312 each recomputed it (three calls).
    expect(queries.some((q) => q.includes('indisunique OR i.indisexclusion'))).toBe(true);
    expect(mocks.mergeStates).toHaveBeenCalledTimes(1);
  });

  it('refuses on the plan alone, before reading the catalog or TypeORM', async () => {
    scenario({
      plan: { advisories: [{ kind: 'not-expressible', object: 'public.hourly', detail: 'x' }] },
    });
    const { ds, queries } = dataSource();
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('blocking-advisory'),
    );
    expect(queries).toEqual([]);
    expect(mocks.readCatalogAutoIndexes).not.toHaveBeenCalled();
    expect(mocks.readTypeormDiff).not.toHaveBeenCalled();
  });

  it('reads the auto indexes before and after TypeORM, and refuses when they moved', async () => {
    const order: string[] = [];
    mocks.readCatalogAutoIndexes
      .mockImplementationOnce(async () => {
        order.push('catalog');
        return { owned: new Map([['public.events', ['public.events_time_idx']]]), declared: [] };
      })
      .mockImplementationOnce(async () => {
        order.push('catalog-again');
        return { owned: new Map([['public.events', ['public.renamed_idx']]]), declared: [] };
      });
    mocks.readTypeormDiff.mockImplementation(async () => {
      order.push('typeorm');
      return { up: [], down: [] };
    });
    const { ds } = dataSource();
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      {
        code: TimescaleErrorCode.CONCURRENT_SCHEMA_CHANGE,
        context: { guard: 'auto-indexes-unchanged' },
      },
    );
    expect(order).toEqual(['catalog', 'typeorm', 'catalog-again']);
  });

  it('refuses an occupied rename target before reading TypeORM or the converted tables', async () => {
    scenario({
      plan: {
        steps: [
          {
            operation: { kind: 'renameHypertable', from: 'public.events', to: 'public.taken' },
            safety: 'online-safe',
            reason: '',
          },
        ],
      },
    });
    const { ds, queries } = dataSource();
    (ds.query as ReturnType<typeof vi.fn>).mockImplementation(async (sql: string) => {
      queries.push(sql);
      return sql.includes('unnest') ? [{ name: 'public.taken' }] : [];
    });
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('rename-target-occupied', { tables: ['public.taken'] }),
    );
    // The refusal does not wait on (or get masked by) a read it does not depend on.
    expect(mocks.readTypeormDiff).not.toHaveBeenCalled();
    expect(mocks.readCatalogAutoIndexes).toHaveBeenCalledTimes(1);
  });

  it('reports an ambiguity that appears only on the re-read as a concurrent change', async () => {
    const { TimescaleError } = await import('@blueprime/timescaledb-core');
    mocks.readCatalogAutoIndexes
      .mockResolvedValueOnce({
        owned: new Map([['public.events', ['public.events_time_idx']]]),
        declared: [],
      })
      .mockRejectedValueOnce(
        new TimescaleError(TimescaleErrorCode.MIGRATION_REFUSED, 'Cannot tell which index', {
          guard: 'ambiguous-auto-index',
          hypertable: 'public.events',
          candidates: ['events_time_idx', 'other_idx'],
        }),
      );
    const { ds } = dataSource();
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      {
        code: TimescaleErrorCode.CONCURRENT_SCHEMA_CHANGE,
        context: { guard: 'auto-indexes-unchanged', hypertable: 'public.events' },
      },
    );
  });

  it('still refuses an ambiguity found on the first read', async () => {
    const { TimescaleError } = await import('@blueprime/timescaledb-core');
    mocks.readCatalogAutoIndexes.mockRejectedValue(
      new TimescaleError(TimescaleErrorCode.MIGRATION_REFUSED, 'Cannot tell which index', {
        guard: 'ambiguous-auto-index',
      }),
    );
    const { ds } = dataSource();
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('ambiguous-auto-index'),
    );
  });

  it('runs the catalog guards on what it read (a populated table is refused)', async () => {
    const { ds } = dataSource({ populated: true });
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('converted-table-populated', { tables: ['public.readings'] }),
    );
  });

  it('reads exclusion constraints only when the composed up enables the columnstore', async () => {
    const plain = dataSource();
    await generateComposedMigration(plain.ds, { continuousAggregates: [] });
    expect(plain.queries.some((q) => q.includes("c.contype = 'x'"))).toBe(false);

    mocks.planToMigration.mockReturnValue({
      name: 'Timescale1700000000000',
      timestamp: 1_700_000_000_000,
      up: ['ALTER TABLE "public"."events" SET (timescaledb.enable_columnstore = true);'],
      down: [],
    });
    const enabling = dataSource({ exclusions: [{ table: 'public.events', name: 'ex' }] });
    await expect(
      generateComposedMigration(enabling.ds, { continuousAggregates: [] }),
    ).rejects.toMatchObject(refused('exclusion-under-columnstore', { table: 'public.events' }));
  });

  it('reports a live-database conflict from the drift diff as a refusal', async () => {
    const { TimescaleError } = await import('@blueprime/timescaledb-core');
    mocks.previewPushPlan.mockRejectedValueOnce(
      new TimescaleError(TimescaleErrorCode.INVALID_ARGUMENT, 'time dimension changed', {
        table: 'public.events',
        liveConflict: 'time-dimension-changed',
      }),
    );
    const { ds } = dataSource();
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('time-dimension-changed', { table: 'public.events' }),
    );
    // A declaration invalid on its own (no liveConflict tag) stays INVALID_ARGUMENT.
    mocks.previewPushPlan.mockRejectedValueOnce(
      new TimescaleError(TimescaleErrorCode.INVALID_ARGUMENT, 'needs a columnstore', {
        table: 'public.events',
      }),
    );
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      { code: TimescaleErrorCode.INVALID_ARGUMENT, context: { table: 'public.events' } },
    );
  });

  it('refuses a live threshold the statement builders cannot express', async () => {
    // The real builder: a negative CURRENT retention threshold (set by hand) is a read-back value.
    const { alterRetentionPolicySQL, TimescaleError } = await import('@blueprime/timescaledb-core');
    const live = thrownBy(() =>
      alterRetentionPolicySQL({ table: 'public.events', from: '-30 days', to: '90 days' }),
    );
    expect(live).toMatchObject({
      code: TimescaleErrorCode.INVALID_ARGUMENT,
      context: { role: 'from' },
    });
    mocks.planToMigration.mockImplementationOnce(() => {
      throw live;
    });
    const { ds } = dataSource();
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('unexpressible-live-threshold', { role: 'from', value: '-30 days' }),
    );
    // A DECLARED value the builder rejects stays INVALID_ARGUMENT.
    mocks.planToMigration.mockImplementationOnce(() => {
      throw new TimescaleError(TimescaleErrorCode.INVALID_ARGUMENT, 'bad', { role: 'to' });
    });
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      { code: TimescaleErrorCode.INVALID_ARGUMENT, context: { role: 'to' } },
    );
  });

  it('refuses a live schedule the builders cannot express, but not a declared one', async () => {
    // The alter keeps the job's live schedule when none is declared; the real builder rejects a
    // mixed-sign interval Postgres can hold.
    const { alterRetentionPolicySQL } = await import('@blueprime/timescaledb-core');
    const odd = '-1 mons +40 days';
    const rejected = thrownBy(() =>
      alterRetentionPolicySQL({
        table: 'public.events',
        from: '30 days',
        to: '90 days',
        scheduleInterval: odd,
      }),
    );
    expect(rejected).toMatchObject({ context: { role: 'scheduleInterval', value: odd } });
    const withSchedule = (s: string): HypertableState =>
      ({
        ...events,
        retentionPolicy: { kind: 'retention', after: '30 days', scheduleInterval: s },
      }) as unknown as HypertableState;
    scenario({ current: { hypertables: [withSchedule(odd)], continuousAggregates: [] } });
    mocks.planToMigration.mockImplementation(() => {
      throw rejected;
    });
    const { ds } = dataSource();
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('unexpressible-live-schedule', { role: 'scheduleInterval', value: odd }),
    );
    // Declared as well as live: the declaration is what the builder rejected.
    mocks.previewPushPlan.mockResolvedValueOnce({
      plan: { steps: [], advisories: [] },
      current: { hypertables: [withSchedule(odd)], continuousAggregates: [] },
      desired: { hypertables: [withSchedule(odd)], continuousAggregates: [] },
    });
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      { code: TimescaleErrorCode.INVALID_ARGUMENT, context: { role: 'scheduleInterval' } },
    );
    // Not in the database: the value came from the declarations, so it stays INVALID_ARGUMENT.
    scenario();
    mocks.planToMigration.mockImplementation(() => {
      throw rejected;
    });
    await expect(generateComposedMigration(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      { code: TimescaleErrorCode.INVALID_ARGUMENT, context: { role: 'scheduleInterval' } },
    );
  });

  it('keeps INVALID_ARGUMENT for a genuinely invalid argument', async () => {
    const { ds } = dataSource();
    await expect(
      generateComposedMigration({ ...ds, isInitialized: false } as unknown as DataSource),
    ).rejects.toMatchObject({ code: TimescaleErrorCode.INVALID_ARGUMENT });
    await expect(
      generateComposedMigration(ds, { defaultSchema: 'analytics' }),
    ).rejects.toMatchObject({ code: TimescaleErrorCode.INVALID_ARGUMENT });
  });
});
