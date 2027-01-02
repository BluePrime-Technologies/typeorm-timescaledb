import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import type { DataSource, QueryRunner } from 'typeorm';
import { diffSchemaState, type Plan, type SchemaStateIR } from '@blueprime/timescaledb-core';
import {
  generateTimescaleMigration,
  planToMigration,
  renderTimescaleMigration,
  renderTimescaleMigrationSql,
  createTimescaleMigration,
  Hypertable,
  TimeColumn,
  HypertablePrimaryKey,
  ContinuousAggregate,
  BucketColumn,
  GroupColumn,
  AggregateColumn,
  getContinuousAggregateMeta,
  TimescaleError,
  TimescaleErrorCode,
} from '../src/index.js';
import { refused, thrownBy } from './support/refusal.js';

/**
 * A database with no TimescaleDB objects yet. Most tests here assert what `up` creates and how
 * `down` undoes it; with this state every object is provably `up`'s own, so `down` is its exact
 * inverse. The ownership contract itself (#298) is tested in its own block below.
 */
const NOTHING_YET: SchemaStateIR = { hypertables: [], continuousAggregates: [] };

// A valid 13-digit (JS millisecond) timestamp — TypeORM parses the last 13 chars
// of the migration class name as its ordering key.
const TS = 1700000000000;

// --- Fixtures: decorate classes via direct invocation (no decorator syntax) ---

class Trade {}
Hypertable({
  chunkInterval: '1 day',
  columnstore: {
    segmentBy: ['symbol'],
    orderBy: [{ column: 'time', direction: 'DESC' }],
    compressAfter: '7 days',
  },
  retention: { dropAfter: '90 days' },
})(Trade);
TimeColumn()(Trade.prototype, 'time');
HypertablePrimaryKey()(Trade.prototype, 'time');

// Trade without a retention policy. Adding a retention policy is refuse-by-default since #324 (no
// policy = infinite retention, so adding one is a shortening), and `generate` refuses to write a
// migration containing it. Tests about ordering, ownership and the assembled output use this
// fixture; the refusal itself is tested on Trade.
class CompressedTrade {}
Hypertable({
  chunkInterval: '1 day',
  columnstore: {
    segmentBy: ['symbol'],
    orderBy: [{ column: 'time', direction: 'DESC' }],
    compressAfter: '7 days',
  },
})(CompressedTrade);
TimeColumn()(CompressedTrade.prototype, 'time');
HypertablePrimaryKey()(CompressedTrade.prototype, 'time');

class Event {}
Hypertable({ chunkInterval: '1 hour' })(Event);
TimeColumn()(Event.prototype, 'ts');
HypertablePrimaryKey()(Event.prototype, 'ts');

// An entity whose property names differ from physical column names (@Column({ name })).
class Sensor {}
Hypertable({
  chunkInterval: '1 day',
  columnstore: { segmentBy: ['deviceId'], orderBy: [{ column: 'measuredAt', direction: 'DESC' }] },
})(Sensor);
TimeColumn()(Sensor.prototype, 'measuredAt');
HypertablePrimaryKey()(Sensor.prototype, 'measuredAt');

class Plain {}

interface StubEntity {
  target: unknown;
  tableName: string;
  schema?: string;
  columns?: Array<{ propertyName: string; databaseName: string }>;
}

/** Build a stub of an initialized DataSource exposing entityMetadatas. */
function stubDataSource(entities: StubEntity[]): DataSource {
  return {
    isInitialized: true,
    entityMetadatas: entities.map((e) => ({ columns: [], ...e })),
  } as unknown as DataSource;
}

describe('generateTimescaleMigration', () => {
  it('emits hypertable → columnstore in up, and the reverse in down', () => {
    const ds = stubDataSource([{ target: CompressedTrade, tableName: 'trades' }]);
    const gen = generateTimescaleMigration(ds, { existing: NOTHING_YET, timestamp: TS });

    expect(gen.name).toBe(`Timescale${TS}`);
    expect(gen.timestamp).toBe(TS);
    expect(gen.up).toEqual([
      `SELECT create_hypertable('"public"."trades"', by_range('time', INTERVAL '1 day'), if_not_exists => TRUE, migrate_data => FALSE);`,
      `ALTER TABLE "public"."trades" SET (timescaledb.enable_columnstore = true, timescaledb.segmentby = '"symbol"', timescaledb.orderby = '"time" DESC');`,
      `CALL add_columnstore_policy('"public"."trades"', after => INTERVAL '7 days', if_not_exists => FALSE);`,
    ]);
    expect(gen.down[0]).toBe(
      `CALL remove_columnstore_policy('"public"."trades"', if_exists => TRUE);`,
    );
    expect(gen.down[1]).toContain('RAISE NOTICE');
    expect(gen.down).toHaveLength(2);
  });

  // #324: no retention policy means every chunk is kept, so adding one shortens retention from
  // infinite — the same data loss as shortening an existing policy, and the same opt-in. A
  // committed migration cannot carry that opt-in, so `generate` refuses, as `--with-typeorm` does.
  it('refuses to write a migration that adds a retention policy (refuse-by-default, #324)', () => {
    const ds = stubDataSource([{ target: Trade, tableName: 'trades' }]);
    for (const existing of [NOTHING_YET, undefined]) {
      const error = thrownBy(() =>
        generateTimescaleMigration(ds, {
          timestamp: TS,
          ...(existing !== undefined && { existing }),
        }),
      );
      expect(error).toMatchObject(refused('refused-step', { steps: ['addRetentionPolicy'] }));
    }
  });

  it('lists every retention policy it refuses, across hypertables, in one refusal', () => {
    class Quote {}
    Hypertable({ retention: { dropAfter: '30 days' } })(Quote);
    TimeColumn()(Quote.prototype, 'time');
    HypertablePrimaryKey()(Quote.prototype, 'time');
    const ds = stubDataSource([
      { target: Trade, tableName: 'trades' },
      { target: Quote, tableName: 'quotes' },
    ]);
    const error = thrownBy(() =>
      generateTimescaleMigration(ds, { existing: NOTHING_YET, timestamp: TS }),
    );
    expect(error).toMatchObject(
      refused('refused-step', { steps: ['addRetentionPolicy', 'addRetentionPolicy'] }),
    );
  });

  it('does not refuse when the declared retention policy already exists (nothing is added)', () => {
    const ds = stubDataSource([{ target: Trade, tableName: 'trades' }]);
    const gen = generateTimescaleMigration(ds, {
      timestamp: TS,
      existing: {
        hypertables: [
          {
            table: 'public.trades',
            dimensions: [{ column: 'time', kind: 'time' }],
            retentionPolicy: { kind: 'retention', after: '90 days' },
          },
        ],
        continuousAggregates: [],
      },
    });
    expect(gen.up.join('\n')).not.toMatch(/retention/);
  });

  it('maps entity property names to physical column names (@Column({ name }))', () => {
    const ds = stubDataSource([
      {
        target: Sensor,
        tableName: 'sensors',
        columns: [
          { propertyName: 'measuredAt', databaseName: 'measured_at' },
          { propertyName: 'deviceId', databaseName: 'device_id' },
        ],
      },
    ]);
    const gen = generateTimescaleMigration(ds, { existing: NOTHING_YET, timestamp: TS });
    expect(gen.up[0]).toContain(`by_range('measured_at', INTERVAL '1 day')`);
    expect(gen.up.join('\n')).toContain(`timescaledb.segmentby = '"device_id"'`);
    expect(gen.up.join('\n')).toContain(`timescaledb.orderby = '"measured_at" DESC'`);
    // the property names must NOT leak into the SQL
    expect(gen.up.join('\n')).not.toContain('measuredAt');
    expect(gen.up.join('\n')).not.toContain('deviceId');
  });

  it('skips non-hypertable entities', () => {
    const ds = stubDataSource([
      { target: Plain, tableName: 'plain' },
      { target: Event, tableName: 'events' },
    ]);
    const gen = generateTimescaleMigration(ds, { existing: NOTHING_YET, timestamp: TS });
    expect(gen.up.join('\n')).not.toContain('plain');
    expect(gen.up.join('\n')).toContain('"public"."events"');
  });

  it('processes entities deterministically (sorted by table name)', () => {
    const ds = stubDataSource([
      { target: CompressedTrade, tableName: 'trades' },
      { target: Event, tableName: 'events' },
    ]);
    const gen = generateTimescaleMigration(ds, { existing: NOTHING_YET, timestamp: TS });
    const firstEvents = gen.up.findIndex((s) => s.includes('"events"'));
    const firstTrades = gen.up.findIndex((s) => s.includes('"trades"'));
    expect(firstEvents).toBeLessThan(firstTrades); // 'events' < 'trades'
  });

  it('honors a non-default schema', () => {
    const ds = stubDataSource([{ target: Event, tableName: 'events', schema: 'analytics' }]);
    const gen = generateTimescaleMigration(ds, { existing: NOTHING_YET, timestamp: TS });
    expect(gen.up[0]).toContain(`create_hypertable('"analytics"."events"'`);
  });

  it('supports a custom name prefix and rejects an invalid one', () => {
    const ds = stubDataSource([{ target: Event, tableName: 'events' }]);
    expect(
      generateTimescaleMigration(ds, {
        existing: NOTHING_YET,
        name: 'InitHypertables',
        timestamp: TS,
      }).name,
    ).toBe(`InitHypertables${TS}`);
    expect(
      thrownBy(() => generateTimescaleMigration(ds, { existing: NOTHING_YET, name: '9 bad-name' })),
    ).toMatchObject({ code: TimescaleErrorCode.INVALID_ARGUMENT });
  });

  it('rejects a timestamp that is not a 13-digit integer (TypeORM ordering key)', () => {
    const ds = stubDataSource([{ target: Event, tableName: 'events' }]);
    for (const bad of [1, -1, 1.5, 999_999_999_999, 10_000_000_000_000]) {
      expect(
        thrownBy(() => generateTimescaleMigration(ds, { existing: NOTHING_YET, timestamp: bad })),
      ).toMatchObject({ code: TimescaleErrorCode.INVALID_ARGUMENT });
    }
    // a real millisecond timestamp is accepted
    expect(generateTimescaleMigration(ds, { existing: NOTHING_YET, timestamp: TS }).timestamp).toBe(
      TS,
    );
  });

  it('throws on an uninitialized DataSource instead of silently emitting an empty migration', () => {
    const uninitialized = {
      isInitialized: false,
      entityMetadatas: [],
    } as unknown as DataSource;
    // A bad argument, not a refusal: it stays INVALID_ARGUMENT (#320).
    expect(
      thrownBy(() =>
        generateTimescaleMigration(uninitialized, { existing: NOTHING_YET, timestamp: TS }),
      ),
    ).toMatchObject({ code: TimescaleErrorCode.INVALID_ARGUMENT });
  });

  it('returns empty statement lists when there are no hypertables', () => {
    const gen = generateTimescaleMigration(stubDataSource([{ target: Plain, tableName: 'p' }]), {
      existing: NOTHING_YET,
      timestamp: TS,
    });
    expect(gen.up).toEqual([]);
    expect(gen.down).toEqual([]);
  });
});

describe('renderTimescaleMigration', () => {
  it('renders a valid TypeORM migration class with one query() per statement', () => {
    const ds = stubDataSource([{ target: Event, tableName: 'events' }]);
    const gen = generateTimescaleMigration(ds, { existing: NOTHING_YET, timestamp: TS });
    const src = renderTimescaleMigration(gen);

    expect(src).toContain('Generated by typeorm-timescaledb');
    // The header states the TRUE down contract (#298): it used to say "only policies are removed"
    // while down also dropped continuous aggregates.
    expect(src).toContain('// down never reverts a hypertable or columnstore conversion');
    expect(src).toContain('continuous');
    expect(src).not.toContain('only policies are removed');
    // type-only import — required under verbatimModuleSyntax
    expect(src).toContain("import type { MigrationInterface, QueryRunner } from 'typeorm';");
    expect(src).toContain(`export class Timescale${TS} implements MigrationInterface {`);
    expect(src).toContain(`name = 'Timescale${TS}';`);
    expect(src).toContain('public async up(queryRunner: QueryRunner): Promise<void> {');
    for (const sql of gen.up) {
      expect(src).toContain(`await queryRunner.query(${JSON.stringify(sql)});`);
    }
  });

  it('renders a no-op body when there is nothing to do', () => {
    const gen = generateTimescaleMigration(stubDataSource([]), {
      existing: NOTHING_YET,
      timestamp: TS,
    });
    expect(renderTimescaleMigration(gen)).toContain('// no-op');
  });
});

// A small hand-built desired IR → an additive plan (createHypertable + retention), used to exercise
// the diff-Plan → migration bridge without a live DB (diffSchemaState is pure).
const ir = (...hypertables: SchemaStateIR['hypertables']): SchemaStateIR => ({
  hypertables,
  continuousAggregates: [],
});
const samplePlan = (): Plan =>
  diffSchemaState(
    ir(),
    ir({
      table: 'public.metric',
      dimensions: [{ column: 'ts', kind: 'time', chunkInterval: '1 day' }],
      retentionPolicy: { kind: 'retention', after: '30 days' },
    }),
  );

describe('planToMigration — diff Plan → GeneratedMigration bridge', () => {
  it('by default asserts what it creates is absent, so its down owns it (#298)', () => {
    const gen = planToMigration(samplePlan(), { timestamp: TS });
    expect(gen.ownership).toBe('asserted');
    expect(gen.up.join('\n')).toContain(
      `add_retention_policy('"public"."metric"', drop_after => INTERVAL '30 days', if_not_exists => FALSE)`,
    );
    expect(gen.down.join('\n')).toMatch(/remove_retention_policy/);
  });

  it('rejects an ownership it does not know instead of mixing idempotent up and removing down', () => {
    for (const ownership of ['assert', 'Asserted', null, '']) {
      expect(() =>
        planToMigration(samplePlan(), {
          timestamp: TS,
          ownership: ownership as unknown as 'asserted',
        }),
      ).toThrow(/ownership must be 'asserted' or 'unproven'/);
    }
  });

  it("'unproven' refuses a plan that changes an existing policy (its down must remove it)", () => {
    const alter = diffSchemaState(
      ir({
        table: 'public.metric',
        dimensions: [{ column: 'ts', kind: 'time', chunkInterval: '1 day' }],
        retentionPolicy: { kind: 'retention', after: '30 days' },
      }),
      ir({
        table: 'public.metric',
        dimensions: [{ column: 'ts', kind: 'time', chunkInterval: '1 day' }],
        retentionPolicy: { kind: 'retention', after: '90 days' },
      }),
    );
    expect(alter.steps.map((s) => s.operation.kind)).toContain('alterRetentionPolicy');
    expect(() => planToMigration(alter, { timestamp: TS, ownership: 'unproven' })).toThrow(
      /'unproven' only describes a plan that creates.*alterRetentionPolicy/,
    );
    // 'asserted' is the contract an alter actually has.
    expect(planToMigration(alter, { timestamp: TS }).ownership).toBe('asserted');
  });

  it("'unproven' keeps up idempotent and removes nothing it cannot prove it created (#298)", () => {
    const gen = planToMigration(samplePlan(), { timestamp: TS, ownership: 'unproven' });
    expect(gen.ownership).toBe('unproven');
    expect(gen.up.join('\n')).toContain('if_not_exists => TRUE');
    expect(gen.down.join('\n')).not.toMatch(/remove_/);
    expect(gen.down.join('\n')).toContain(
      `not removing the retention policy on % — up leaves an existing one in place`,
    );
    expect(gen.down.join('\n')).toContain(`, 'public.metric'; END`);
    // The header says so, instead of promising an exact down.
    const header = renderTimescaleMigration(gen);
    expect(header).toContain('already exists, so down cannot');
    expect(header).toContain('prove this migration created one: it removes none of them');
    expect(renderTimescaleMigration(planToMigration(samplePlan(), { timestamp: TS }))).toContain(
      'and down removes those, by name',
    );
  });

  it("'unproven' makes an explicitly strict input step idempotent, as its contract promises", () => {
    const plan = samplePlan();
    const strict: Plan = {
      steps: plan.steps.map((s) =>
        s.operation.kind === 'addRetentionPolicy'
          ? { ...s, operation: { ...s.operation, ifNotExists: false } }
          : s,
      ),
    };
    const gen = planToMigration(strict, { timestamp: TS, ownership: 'unproven' });
    expect(gen.up.join('\n')).toContain('if_not_exists => TRUE');
    expect(gen.up.join('\n')).not.toContain('if_not_exists => FALSE');
  });

  it('the asserted header exempts a reproduced raw aggregate, whose down only raises a NOTICE', () => {
    const reproduce = {
      steps: [
        {
          operation: {
            kind: 'createContinuousAggregateRaw',
            view: 'public.metric_hourly',
            definition:
              "SELECT time_bucket('1 hour', ts) AS bucket, count(*) AS n FROM public.metric GROUP BY 1",
          },
          safety: 'online-safe',
          reason: 'reproduce',
        },
      ],
    } as unknown as Plan;
    const gen = planToMigration(reproduce, { timestamp: TS });
    expect(gen.ownership).toBe('asserted');
    expect(gen.down.join('\n')).not.toContain('DROP MATERIALIZED VIEW');
    expect(gen.down.join('\n')).toContain('RAISE NOTICE');
    for (const rendered of [renderTimescaleMigration(gen), renderTimescaleMigrationSql(gen)]) {
      expect(rendered).toContain('A continuous aggregate reproduced from another');
      expect(rendered).toContain('database (pull) is never dropped: down raises a NOTICE.');
    }
  });

  it('the asserted header distinguishes new objects from alterations whose inverse declines', () => {
    const alter = diffSchemaState(
      ir({
        table: 'public.metric',
        dimensions: [{ column: 'ts', kind: 'time', chunkInterval: '1 day' }],
        retentionPolicy: { kind: 'retention', after: '30 days' },
      }),
      ir({
        table: 'public.metric',
        dimensions: [{ column: 'ts', kind: 'time', chunkInterval: '1 day' }],
        retentionPolicy: { kind: 'retention', after: '365 days' },
      }),
    );
    const gen = planToMigration(alter, { timestamp: TS });
    // Widening retention: restoring 30 days on rollback could delete data, so the inverse declines.
    expect(gen.down.join('\n')).toContain('RAISE NOTICE');
    expect(gen.down.join('\n')).not.toMatch(/add_retention_policy/);
    for (const rendered of [renderTimescaleMigration(gen), renderTimescaleMigrationSql(gen)]) {
      expect(rendered).toContain('A step that alters or recreates an');
      expect(rendered).toContain('declines (raising a NOTICE) where');
      expect(rendered).not.toContain('exactly those');
      expect(rendered).not.toMatch(/never destructive/);
    }
  });

  it('maps a plan to a GeneratedMigration with the resolved name/timestamp and reversible up/down', () => {
    const plan = samplePlan();
    const gen = planToMigration(plan, { timestamp: TS });
    expect(gen.name).toBe(`Timescale${TS}`);
    expect(gen.timestamp).toBe(TS);
    // up carries the create + policy; down (reversed) removes the retention policy (non-destructive).
    expect(gen.up.join('\n')).toMatch(/create_hypertable/);
    expect(gen.up.join('\n')).toMatch(/add_retention_policy/);
    expect(gen.down.join('\n')).toMatch(/remove_retention_policy/);
  });

  it('defaults the class-name prefix to Timescale', () => {
    const gen = planToMigration(samplePlan(), { timestamp: TS });
    expect(gen.name).toBe(`Timescale${TS}`);
  });

  it('honours a custom name prefix', () => {
    const gen = planToMigration(samplePlan(), { name: 'AddRetention', timestamp: TS });
    expect(gen.name).toBe(`AddRetention${TS}`);
  });

  it('rejects an invalid name prefix (shared validation with generateTimescaleMigration)', () => {
    expect(() => planToMigration(samplePlan(), { name: '1bad', timestamp: TS })).toThrow(
      TimescaleError,
    );
  });

  it('rejects a non-13-digit timestamp', () => {
    expect(thrownBy(() => planToMigration(samplePlan(), { timestamp: 123 }))).toMatchObject({
      code: TimescaleErrorCode.INVALID_ARGUMENT,
    });
  });

  it('emits empty up/down for an empty plan', () => {
    const gen = planToMigration({ steps: [] }, { timestamp: TS });
    expect(gen.up).toEqual([]);
    expect(gen.down).toEqual([]);
  });
});

describe('renderTimescaleMigrationSql — raw .sql emit target', () => {
  it('refuses a direction it does not know instead of falling through to the rollback', () => {
    const gen = planToMigration(samplePlan(), { timestamp: TS });
    for (const section of ['UP', 'upp', '', 'both', null]) {
      expect(() =>
        renderTimescaleMigrationSql(gen, { section } as unknown as { section: 'up' }),
      ).toThrow(/section must be 'up' or 'down'/);
    }
  });

  it('renders ONE direction per artifact, never a runnable -- Up / -- Down pair (#298)', () => {
    const gen = planToMigration(samplePlan(), { timestamp: TS });
    const up = renderTimescaleMigrationSql(gen);
    const down = renderTimescaleMigrationSql(gen, { section: 'down' });

    for (const [side, sql, own, other] of [
      ['UP', up, gen.up, gen.down],
      ['DOWN', down, gen.down, gen.up],
    ] as const) {
      expect(sql).toContain('Generated by typeorm-timescaledb');
      expect(sql).toContain('-- down never reverts a hypertable or columnstore conversion');
      expect(sql).toContain(`-- Migration: Timescale${TS}  (${side})`);
      expect(sql).toContain(`contains the ${side} direction ONLY`);
      // Statements are written verbatim — the builders already carry a trailing `;`, so the emitter
      // must NOT append another (no `;;`).
      for (const stmt of own) {
        expect(stmt.endsWith(';')).toBe(true);
        expect(sql).toContain(stmt);
      }
      // The other direction is NOT in this file: psql would run it straight after this one.
      for (const stmt of other) expect(sql).not.toContain(stmt);
      expect(sql).not.toContain(';;');
      expect(sql).toMatch(/\nBEGIN;\n[\s\S]*\nCOMMIT;\n$/);
    }
    // Default is up.
    expect(renderTimescaleMigrationSql(gen, { section: 'up' })).toBe(up);
  });

  it('renders a -- no-op section when a side is empty', () => {
    const sql = renderTimescaleMigrationSql({
      name: `Timescale${TS}`,
      timestamp: TS,
      up: [],
      down: [],
    });
    expect(sql).toContain('-- no-op');
    expect(sql).not.toContain('BEGIN;');
  });
});

describe('generateTimescaleMigration — rollback ownership (#298)', () => {
  // Every up statement is idempotent, so on a database that already has an object `up` SKIPS it.
  // An unconditional down would then destroy something this migration never created.
  const tradesDs = (): DataSource => stubDataSource([{ target: Trade, tableName: 'trades' }]);
  const reading = (): DataSource =>
    stubDataSource([
      {
        target: Reading,
        tableName: 'reading',
        columns: [
          { propertyName: 'time', databaseName: 'time' },
          { propertyName: 'sensor', databaseName: 'sensor' },
          { propertyName: 'value', databaseName: 'value' },
        ],
      },
    ]);
  const REMOVES =
    /remove_(?:retention|columnstore|continuous_aggregate)_policy|DROP MATERIALIZED VIEW/;
  const timeDim = { column: 'time', kind: 'time' as const };

  it('without the live schema, down removes no policy and drops no aggregate — it says why', () => {
    const offline = generateTimescaleMigration(reading(), {
      timestamp: TS,
      continuousAggregates: [ReadingHourlyRefreshed],
    });
    const known = generateTimescaleMigration(reading(), {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingHourlyRefreshed],
    });
    // Same objects either way. With the live schema up ASSERTS each is absent (fails rather than
    // skips), which is what lets its down remove them; offline it stays idempotent.
    const relaxed = (sql: string): string =>
      sql
        .replace('CREATE MATERIALIZED VIEW "', 'CREATE MATERIALIZED VIEW IF NOT EXISTS "')
        .replace('if_not_exists => FALSE', 'if_not_exists => TRUE');
    expect(offline.up).toEqual(known.up.map(relaxed));
    // (create_hypertable stays idempotent: its down is a notice either way.)
    const claimed = known.up.filter((sql) => !sql.startsWith('SELECT create_hypertable('));
    expect(claimed).toHaveLength(2); // the aggregate and its refresh policy
    expect(claimed.join('\n')).not.toMatch(/IF NOT EXISTS|if_not_exists => TRUE/);
    expect(offline.ownership).toBe('unproven');
    expect(known.ownership).toBe('asserted');
    expect(known.down.some((s) => REMOVES.test(s))).toBe(true);
    expect(offline.down.filter((s) => REMOVES.test(s))).toEqual([]);
    expect(offline.down).toHaveLength(known.down.length);
    expect(offline.down.join('\n')).toContain(
      'not removing continuous aggregate % — up leaves an existing one in place, so down cannot prove',
    );
    expect(offline.down.join('\n')).toContain(
      'not removing the refresh policy on continuous aggregate %',
    );
  });

  it('without the live schema, hypertable policies are left in place too', () => {
    // CompressedTrade: a retention add is refused outright since #324 (see the refusal tests); the
    // ownership notice is the same builder for every policy kind.
    const offline = generateTimescaleMigration(
      stubDataSource([{ target: CompressedTrade, tableName: 'trades' }]),
      { timestamp: TS },
    );
    expect(offline.down.filter((s) => REMOVES.test(s))).toEqual([]);
    expect(offline.down).toHaveLength(2);
    expect(offline.down[0]).toContain(
      `not removing the columnstore policy on % — up leaves an existing one in place, so down cannot prove`,
    );
    expect(offline.down[0]).toContain(`', 'public.trades'; END`);
  });

  it('omits, from BOTH directions, every hypertable object that already exists', () => {
    const gen = generateTimescaleMigration(tradesDs(), {
      timestamp: TS,
      existing: {
        hypertables: [
          {
            table: 'public.trades',
            dimensions: [timeDim],
            columnstore: { segmentBy: ['symbol'], orderBy: [] },
            compressionPolicy: { kind: 'compression', after: '7 days' },
            retentionPolicy: { kind: 'retention', after: '90 days' },
          },
        ],
        continuousAggregates: [],
      },
    });
    expect(gen.up).toEqual([]);
    expect(gen.down).toEqual([]);
  });

  it('adds — and on rollback removes — only the policy that is missing', () => {
    const gen = generateTimescaleMigration(tradesDs(), {
      timestamp: TS,
      existing: {
        hypertables: [
          {
            table: 'public.trades',
            dimensions: [timeDim],
            // The user's own retention policy: up must not touch it, and down must NOT remove it.
            retentionPolicy: { kind: 'retention', after: '30 days' },
          },
        ],
        continuousAggregates: [],
      },
    });
    expect(gen.up).toEqual([
      `ALTER TABLE "public"."trades" SET (timescaledb.enable_columnstore = true, timescaledb.segmentby = '"symbol"', timescaledb.orderby = '"time" DESC');`,
      `CALL add_columnstore_policy('"public"."trades"', after => INTERVAL '7 days', if_not_exists => FALSE);`,
    ]);
    expect(gen.down).toEqual([
      `CALL remove_columnstore_policy('"public"."trades"', if_exists => TRUE);`,
    ]);
  });

  it('re-enables the columnstore when it exists but the policy it declares does not', () => {
    // compressAfter is set, so the POLICY is the owned object — an enabled columnstore alone does
    // not make the declaration satisfied.
    const gen = generateTimescaleMigration(tradesDs(), {
      timestamp: TS,
      existing: {
        hypertables: [
          {
            table: 'public.trades',
            dimensions: [timeDim],
            columnstore: { segmentBy: ['symbol'], orderBy: [] },
            retentionPolicy: { kind: 'retention', after: '90 days' },
          },
        ],
        continuousAggregates: [],
      },
    });
    // ONLY the policy: re-asserting ALTER TABLE ... SET would overwrite the live segmentby/orderby,
    // and down (which never reverts a conversion) would leave it overwritten.
    expect(gen.up).toEqual([
      `CALL add_columnstore_policy('"public"."trades"', after => INTERVAL '7 days', if_not_exists => FALSE);`,
    ]);
    expect(gen.up.join('\n')).not.toContain('ALTER TABLE');
    expect(gen.down).toEqual([
      `CALL remove_columnstore_policy('"public"."trades"', if_exists => TRUE);`,
    ]);
  });

  it('adds a declared space dimension an existing hypertable lacks, and nothing it already has', () => {
    class Spaced {}
    Hypertable({ chunkInterval: '1 day', spacePartition: { column: 'deviceId', partitions: 4 } })(
      Spaced,
    );
    TimeColumn()(Spaced.prototype, 'ts');
    HypertablePrimaryKey()(Spaced.prototype, 'ts');
    HypertablePrimaryKey()(Spaced.prototype, 'deviceId');
    const ds = stubDataSource([
      {
        target: Spaced,
        tableName: 'spaced',
        columns: [{ propertyName: 'deviceId', databaseName: 'device_id' }],
      },
    ]);
    const at = (dimensions: SchemaStateIR['hypertables'][number]['dimensions']) =>
      generateTimescaleMigration(ds, {
        timestamp: TS,
        existing: {
          hypertables: [{ table: 'public.spaced', dimensions }],
          continuousAggregates: [],
        },
      });

    const missing = at([{ column: 'ts', kind: 'time' }]);
    expect(missing.up.join('\n')).toContain(
      `SELECT add_dimension('"public"."spaced"', by_hash('device_id', 4), if_not_exists => TRUE);`,
    );
    // The conversion's down is a notice: adding a dimension is never reverted.
    expect(missing.down.filter((s) => REMOVES.test(s))).toEqual([]);

    const present = at([
      { column: 'ts', kind: 'time' },
      { column: 'device_id', kind: 'space' },
    ]);
    expect(present.up).toEqual([]);
  });

  it('skips a policy-less columnstore that is already enabled', () => {
    const ds = stubDataSource([
      {
        target: Sensor,
        tableName: 'sensors',
        columns: [
          { propertyName: 'measuredAt', databaseName: 'measured_at' },
          { propertyName: 'deviceId', databaseName: 'device_id' },
        ],
      },
    ]);
    const gen = generateTimescaleMigration(ds, {
      timestamp: TS,
      existing: {
        hypertables: [
          {
            table: 'public.sensors',
            dimensions: [{ column: 'measured_at', kind: 'time' }],
            columnstore: { segmentBy: ['device_id'], orderBy: [] },
          },
        ],
        continuousAggregates: [],
      },
    });
    expect(gen.up).toEqual([]);
    expect(gen.down).toEqual([]);
  });

  it('refuses a same-named existing aggregate over a different source instead of adopting it', () => {
    const elsewhere = (source: string, hierarchical = false): SchemaStateIR => ({
      hypertables: [{ table: 'public.reading', dimensions: [timeDim] }],
      continuousAggregates: [
        {
          viewName: 'public.reading_hourly_refreshed',
          source,
          hierarchical,
          materializedOnly: false,
          definition: 'SELECT …',
        },
      ],
    });
    const gen = (existing: SchemaStateIR) => () =>
      generateTimescaleMigration(reading(), {
        timestamp: TS,
        continuousAggregates: [ReadingHourlyRefreshed],
        existing,
      });
    // Attaching a refresh policy would schedule work on an unrelated aggregate.
    expect(thrownBy(gen(elsewhere('public.billing_events')))).toMatchObject(
      refused('cagg-source-changed', {
        view: 'public.reading_hourly_refreshed',
        existingSource: 'public.billing_events',
        declaredSource: 'public.reading',
      }),
    );
    // Same source, but the existing one is hierarchical and the declaration is not.
    expect(thrownBy(gen(elsewhere('public.reading', true)))).toMatchObject(
      refused('cagg-source-changed', {
        existingSource: 'public.reading',
        existingHierarchical: true,
        declaredHierarchical: false,
      }),
    );
    expect(gen(elsewhere('public.reading'))).not.toThrow();
  });

  it('never drops a continuous aggregate that already existed — even when it adds its policy', () => {
    const gen = generateTimescaleMigration(reading(), {
      timestamp: TS,
      continuousAggregates: [ReadingHourlyRefreshed],
      existing: {
        hypertables: [{ table: 'public.reading', dimensions: [timeDim] }],
        continuousAggregates: [
          {
            viewName: 'public.reading_hourly_refreshed',
            source: 'public.reading',
            hierarchical: false,
            materializedOnly: false,
            definition: 'SELECT …',
          },
        ],
      },
    });
    expect(gen.up).toHaveLength(1);
    expect(gen.up[0]).toContain(
      `add_continuous_aggregate_policy('"public"."reading_hourly_refreshed"'`,
    );
    expect(gen.down).toEqual([
      `SELECT remove_continuous_aggregate_policy('"public"."reading_hourly_refreshed"', if_exists => TRUE);`,
    ]);
  });

  it('contributes nothing for an aggregate that exists with its refresh policy', () => {
    const gen = generateTimescaleMigration(reading(), {
      timestamp: TS,
      continuousAggregates: [ReadingHourlyRefreshed],
      existing: {
        hypertables: [{ table: 'public.reading', dimensions: [timeDim] }],
        continuousAggregates: [
          {
            viewName: 'public.reading_hourly_refreshed',
            source: 'public.reading',
            hierarchical: false,
            materializedOnly: false,
            definition: 'SELECT …',
            refresh: { kind: 'refresh', startOffset: '1 mon', endOffset: '01:00:00' },
          },
        ],
      },
    });
    expect(gen.up).toEqual([]);
    expect(gen.down).toEqual([]);
  });

  it('drops a NEW aggregate on rollback, and only that one', () => {
    const gen = generateTimescaleMigration(reading(), {
      timestamp: TS,
      continuousAggregates: [ReadingHourly, ReadingHourlyRefreshed],
      existing: {
        hypertables: [{ table: 'public.reading', dimensions: [timeDim] }],
        continuousAggregates: [
          {
            viewName: 'public.reading_hourly',
            source: 'public.reading',
            hierarchical: false,
            materializedOnly: false,
            definition: 'SELECT …',
          },
        ],
      },
    });
    const drops = gen.down.filter((s) => s.startsWith('DROP MATERIALIZED VIEW'));
    expect(drops).toEqual([
      'DROP MATERIALIZED VIEW IF EXISTS "public"."reading_hourly_refreshed";',
    ]);
    expect(gen.up.some((s) => s.includes('"public"."reading_hourly" '))).toBe(false);
  });

  it('matches a schema-qualified entity by its own schema, not public', () => {
    const ds = stubDataSource([{ target: Event, tableName: 'events', schema: 'metrics' }]);
    const exists = generateTimescaleMigration(ds, {
      timestamp: TS,
      existing: {
        hypertables: [{ table: 'metrics.events', dimensions: [{ column: 'ts', kind: 'time' }] }],
        continuousAggregates: [],
      },
    });
    expect(exists.up).toEqual([]);
    const elsewhere = generateTimescaleMigration(ds, {
      timestamp: TS,
      existing: {
        hypertables: [{ table: 'public.events', dimensions: [{ column: 'ts', kind: 'time' }] }],
        continuousAggregates: [],
      },
    });
    expect(elsewhere.up).toHaveLength(1);
  });

  const validAggregate = {
    viewName: 'public.other',
    source: 'public.metrics',
    hierarchical: false,
    materializedOnly: true,
    definition: 'SELECT 1',
  };

  it('rejects a null or malformed existing snapshot instead of claiming ownership of everything', () => {
    const empty = { hypertables: [], continuousAggregates: [] };
    for (const bad of [
      null,
      {},
      { hypertables: [] },
      { continuousAggregates: [] },
      'x',
      // Entry-level: each of these would otherwise read as "nothing exists yet".
      { ...empty, hypertables: [{}] },
      { ...empty, hypertables: [null] },
      { ...empty, hypertables: [{ table: 'public.trades' }] },
      { ...empty, hypertables: [{ table: 'public.trades', dimensions: [null] }] },
      { ...empty, hypertables: [{ table: 'public.trades', dimensions: [{ column: 'time' }] }] },
      { ...empty, continuousAggregates: [{}] },
      { ...empty, continuousAggregates: [null] },
      { ...empty, continuousAggregates: [{ viewName: 'public.v' }] },
      // An aggregate entry is complete only with its booleans and definition.
      { ...empty, continuousAggregates: [{ viewName: 'public.other', source: 'public.metrics' }] },
      {
        ...empty,
        continuousAggregates: [{ ...validAggregate, hierarchical: 'false' as unknown as boolean }],
      },
      {
        ...empty,
        continuousAggregates: [{ ...validAggregate, materializedOnly: undefined }],
      },
      { ...empty, continuousAggregates: [{ ...validAggregate, definition: null }] },
      // Sparse arrays: forEach would skip the hole and let it through to map construction.
      { ...empty, hypertables: new Array(1) },
      { ...empty, continuousAggregates: new Array(1) },
      {
        ...empty,
        hypertables: [{ table: 'public.trades', dimensions: new Array(1) }],
      },
    ]) {
      let thrown: unknown;
      try {
        generateTimescaleMigration(tradesDs(), {
          timestamp: TS,
          existing: bad as unknown as SchemaStateIR,
        });
      } catch (e) {
        thrown = e;
      }
      expect(thrown, JSON.stringify(bad)).toBeInstanceOf(TimescaleError);
      expect((thrown as TimescaleError).code).toBe(TimescaleErrorCode.INVALID_ARGUMENT);
    }
  });

  it('accepts a complete aggregate entry (the validator is not over-strict)', () => {
    expect(() =>
      generateTimescaleMigration(
        stubDataSource([{ target: CompressedTrade, tableName: 'trades' }]),
        {
          timestamp: TS,
          existing: { hypertables: [], continuousAggregates: [validAggregate] },
        },
      ),
    ).not.toThrow();
  });

  it('refuses to attach policies to an existing hypertable partitioned on another column', () => {
    const generate = () =>
      generateTimescaleMigration(tradesDs(), {
        timestamp: TS,
        existing: {
          hypertables: [
            { table: 'public.trades', dimensions: [{ column: 'created_at', kind: 'time' }] },
          ],
          continuousAggregates: [],
        },
      });
    expect(thrownBy(generate)).toBeInstanceOf(TimescaleError);
    expect(thrownBy(generate)).toMatchObject(
      refused('time-dimension-changed', {
        table: 'public.trades',
        liveTimeColumn: 'created_at',
        declaredTimeColumn: 'time',
      }),
    );
  });

  it.each([
    ['no dimensions', []],
    ['only a space dimension', [{ column: 'symbol', kind: 'space' as const, numPartitions: 4 }]],
  ])('refuses an existing hypertable with %s: its partitioning cannot be proven', (_, dims) => {
    const generate = () =>
      generateTimescaleMigration(tradesDs(), {
        timestamp: TS,
        existing: {
          hypertables: [{ table: 'public.trades', dimensions: dims }],
          continuousAggregates: [],
        },
      });
    expect(thrownBy(generate)).toBeInstanceOf(TimescaleError);
    expect(thrownBy(generate)).toMatchObject(
      refused('time-dimension-unreadable', { table: 'public.trades', declaredTimeColumn: 'time' }),
    );
  });

  it('down finds what up created by name: a same-named replacement made after up is removed too', () => {
    // Pins the documented boundary of the ownership guarantee: it is proven when up runs, and down
    // (like every TypeORM migration down) identifies objects by name, not by catalog identity.
    const gen = generateTimescaleMigration(reading(), {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingHourlyRefreshed],
    });
    const drop = gen.down.find((s) => s.startsWith('DROP MATERIALIZED VIEW'));
    expect(drop).toMatch(
      /^DROP MATERIALIZED VIEW IF EXISTS "public"\."reading_hourly_refreshed";$/,
    );
    const header = renderTimescaleMigration(gen);
    expect(header).toContain('by name: revert');
    expect(header).toContain('only against the schema this migration left');
  });
});

describe('createTimescaleMigration', () => {
  it('runs each statement in order against a query runner', async () => {
    const ds = stubDataSource([{ target: CompressedTrade, tableName: 'trades' }]);
    const gen = generateTimescaleMigration(ds, { existing: NOTHING_YET, timestamp: TS });
    const migration = createTimescaleMigration(gen);

    const calls: string[] = [];
    const runner = {
      query: async (q: string): Promise<unknown[]> => {
        calls.push(q);
        return [];
      },
    } as unknown as QueryRunner;

    await migration.up(runner);
    expect(calls).toEqual([...gen.up]);

    calls.length = 0;
    await migration.down(runner);
    expect(calls).toEqual([...gen.down]);

    expect(migration.name).toBe(`Timescale${TS}`);
  });
});

// --- Continuous-aggregate fixtures (M2.5b) ---

class Reading {}
Hypertable({ chunkInterval: '1 day' })(Reading);
TimeColumn()(Reading.prototype, 'time');
HypertablePrimaryKey()(Reading.prototype, 'time');

class ReadingHourly {}
ContinuousAggregate({ name: 'reading_hourly', source: Reading, bucket: '1 hour' })(ReadingHourly);
BucketColumn()(ReadingHourly.prototype, 'bucket');
GroupColumn()(ReadingHourly.prototype, 'sensor');
AggregateColumn({ fn: 'avg', column: 'value' })(ReadingHourly.prototype, 'avgValue');
AggregateColumn({ fn: 'count' })(ReadingHourly.prototype, 'samples');

// A CAGG whose source maps property -> physical column via @Column({ name }).
class Mapped {}
Hypertable({ chunkInterval: '1 day' })(Mapped);
TimeColumn()(Mapped.prototype, 'measuredAt');
HypertablePrimaryKey()(Mapped.prototype, 'measuredAt');

class MappedDaily {}
ContinuousAggregate({
  name: 'mapped_daily',
  source: Mapped,
  bucket: '1 day',
  materializedOnly: true,
})(MappedDaily);
BucketColumn()(MappedDaily.prototype, 'day');
AggregateColumn({ fn: 'sum', column: 'reading' })(MappedDaily.prototype, 'total');

// A CAGG that groups by a source column remapped via @Column({ name }) — exercises
// group-column property -> physical-name resolution (and the unaliased output name).
class MappedByDevice {}
ContinuousAggregate({ name: 'mapped_by_device', source: Mapped, bucket: '1 day' })(MappedByDevice);
BucketColumn()(MappedByDevice.prototype, 'day');
GroupColumn()(MappedByDevice.prototype, 'deviceId');
AggregateColumn({ fn: 'sum', column: 'reading' })(MappedByDevice.prototype, 'total');

// A source hypertable whose @TimeColumn ('createdAt') is deliberately NOT the column the
// CAGG buckets on — the CAGG overrides it with `timeColumn: 'eventTime'`.
class Multi {}
Hypertable({ chunkInterval: '1 day' })(Multi);
TimeColumn()(Multi.prototype, 'createdAt');
HypertablePrimaryKey()(Multi.prototype, 'createdAt');

class MultiByEvent {}
ContinuousAggregate({
  name: 'multi_by_event',
  source: Multi,
  bucket: '1 hour',
  timeColumn: 'eventTime',
})(MultiByEvent);
BucketColumn()(MultiByEvent.prototype, 'bucket');
AggregateColumn({ fn: 'count' })(MultiByEvent.prototype, 'n');

// A CAGG whose source is a registered entity that is NOT a @Hypertable → NOT_A_HYPERTABLE.
class CaggOnPlain {}
ContinuousAggregate({ name: 'cagg_on_plain', source: Plain, bucket: '1 hour' })(CaggOnPlain);
BucketColumn()(CaggOnPlain.prototype, 'bucket');
AggregateColumn({ fn: 'count' })(CaggOnPlain.prototype, 'n');

// Structurally-incomplete CAGGs (validated lazily by getContinuousAggregateMeta).
class NoBucket {}
ContinuousAggregate({ name: 'no_bucket', source: Reading, bucket: '1 hour' })(NoBucket);
AggregateColumn({ fn: 'count' })(NoBucket.prototype, 'n');

class NoAggregate {}
ContinuousAggregate({ name: 'no_aggregate', source: Reading, bucket: '1 hour' })(NoAggregate);
BucketColumn()(NoAggregate.prototype, 'bucket');

// A CAGG whose bucket output name collides with an aggregate output name.
class DupCols {}
ContinuousAggregate({ name: 'dup_cols', source: Reading, bucket: '1 hour' })(DupCols);
BucketColumn()(DupCols.prototype, 'total');
AggregateColumn({ fn: 'sum', column: 'value' })(DupCols.prototype, 'total');

// A CAGG with an explicit refresh policy (all three offsets set).
class ReadingHourlyRefreshed {}
ContinuousAggregate({
  name: 'reading_hourly_refreshed',
  source: Reading,
  bucket: '1 hour',
  refresh: { startOffset: '1 month', endOffset: '1 hour', scheduleInterval: '30 minutes' },
})(ReadingHourlyRefreshed);
BucketColumn()(ReadingHourlyRefreshed.prototype, 'bucket');
AggregateColumn({ fn: 'avg', column: 'value' })(ReadingHourlyRefreshed.prototype, 'avgValue');

// A CAGG whose refresh omits scheduleInterval → codegen defaults it to the bucket width.
class ReadingHourlyDefaultSchedule {}
ContinuousAggregate({
  name: 'reading_hourly_defsched',
  source: Reading,
  bucket: '2 hours',
  refresh: { startOffset: '7 days', endOffset: '1 hour' },
})(ReadingHourlyDefaultSchedule);
BucketColumn()(ReadingHourlyDefaultSchedule.prototype, 'bucket');
AggregateColumn({ fn: 'count' })(ReadingHourlyDefaultSchedule.prototype, 'n');

// M2.5d — a hierarchical CAGG: a daily rollup built FROM an hourly CAGG (not the hypertable).
// The child exposes rollup-friendly aggregates (sum + count) so the parent can re-aggregate.
class ReadingHourlyRollup {}
ContinuousAggregate({ name: 'reading_hourly_rollup', source: Reading, bucket: '1 hour' })(
  ReadingHourlyRollup,
);
BucketColumn()(ReadingHourlyRollup.prototype, 'bucket');
GroupColumn()(ReadingHourlyRollup.prototype, 'sensor');
AggregateColumn({ fn: 'sum', column: 'value' })(ReadingHourlyRollup.prototype, 'sumValue');
AggregateColumn({ fn: 'count' })(ReadingHourlyRollup.prototype, 'samples');

class ReadingDailyRollup {}
ContinuousAggregate({ name: 'reading_daily_rollup', source: ReadingHourlyRollup, bucket: '1 day' })(
  ReadingDailyRollup,
);
BucketColumn()(ReadingDailyRollup.prototype, 'bucket');
GroupColumn()(ReadingDailyRollup.prototype, 'sensor'); // child's projected group column
AggregateColumn({ fn: 'sum', column: 'sumValue' })(ReadingDailyRollup.prototype, 'sumValue'); // roll up child sums
AggregateColumn({ fn: 'sum', column: 'samples' })(ReadingDailyRollup.prototype, 'samples'); // roll up child counts

// A circular pair (A sources B, B sources A) — must be rejected at codegen.
class CyclicA {}
class CyclicB {}
ContinuousAggregate({ name: 'cyclic_a', source: CyclicB, bucket: '1 hour' })(CyclicA);
ContinuousAggregate({ name: 'cyclic_b', source: CyclicA, bucket: '1 hour' })(CyclicB);
BucketColumn()(CyclicA.prototype, 'bucket');
AggregateColumn({ fn: 'count' })(CyclicA.prototype, 'n');
BucketColumn()(CyclicB.prototype, 'bucket');
AggregateColumn({ fn: 'count' })(CyclicB.prototype, 'n');

// A 3-level chain whose view names sort in the REVERSE of dependency order, so a correct
// topological sort cannot be faked by alphabetical ordering: base(zzz) → mid(mmm) → top(aaa).
class ChainBase {}
ContinuousAggregate({ name: 'zzz_chain_base', source: Reading, bucket: '1 minute' })(ChainBase);
BucketColumn()(ChainBase.prototype, 'bucket');
GroupColumn()(ChainBase.prototype, 'sensor');
AggregateColumn({ fn: 'sum', column: 'value' })(ChainBase.prototype, 'sum_v');

class ChainMid {}
ContinuousAggregate({ name: 'mmm_chain_mid', source: ChainBase, bucket: '1 hour' })(ChainMid);
BucketColumn()(ChainMid.prototype, 'bucket');
GroupColumn()(ChainMid.prototype, 'sensor');
AggregateColumn({ fn: 'sum', column: 'sum_v' })(ChainMid.prototype, 'sum_v');

class ChainTop {}
ContinuousAggregate({ name: 'aaa_chain_top', source: ChainMid, bucket: '1 day' })(ChainTop);
BucketColumn()(ChainTop.prototype, 'bucket');
GroupColumn()(ChainTop.prototype, 'sensor');
AggregateColumn({ fn: 'sum', column: 'sum_v' })(ChainTop.prototype, 'sum_v');

describe('generateTimescaleMigration — continuous aggregates', () => {
  it('emits CAGG DDL from decorators (after the hypertables), reversed on down', () => {
    const ds = stubDataSource([
      {
        target: Reading,
        tableName: 'reading',
        columns: [
          { propertyName: 'time', databaseName: 'time' },
          { propertyName: 'sensor', databaseName: 'sensor' },
          { propertyName: 'value', databaseName: 'value' },
        ],
      },
    ]);
    const gen = generateTimescaleMigration(ds, {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingHourly],
    });
    expect(gen.up).toContain(
      'CREATE MATERIALIZED VIEW "public"."reading_hourly" ' +
        'WITH (timescaledb.continuous, timescaledb.materialized_only = FALSE) AS ' +
        `SELECT time_bucket(INTERVAL '1 hour', "time") AS "bucket", "sensor", ` +
        'avg("value") AS "avgValue", count(*) AS "samples" ' +
        `FROM "public"."reading" GROUP BY time_bucket(INTERVAL '1 hour', "time"), "sensor" WITH NO DATA;`,
    );
    expect(gen.down).toContain('DROP MATERIALIZED VIEW IF EXISTS "public"."reading_hourly";');
  });

  it('resolves source columns via @Column({ name }) and honours materializedOnly', () => {
    const ds = stubDataSource([
      {
        target: Mapped,
        tableName: 'mapped',
        columns: [
          { propertyName: 'measuredAt', databaseName: 'measured_at' },
          { propertyName: 'reading', databaseName: 'reading_val' },
        ],
      },
    ]);
    const gen = generateTimescaleMigration(ds, {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [MappedDaily],
    });
    expect(gen.up).toContain(
      'CREATE MATERIALIZED VIEW "public"."mapped_daily" ' +
        'WITH (timescaledb.continuous, timescaledb.materialized_only = TRUE) AS ' +
        `SELECT time_bucket(INTERVAL '1 day', "measured_at") AS "day", ` +
        'sum("reading_val") AS "total" ' +
        `FROM "public"."mapped" GROUP BY time_bucket(INTERVAL '1 day', "measured_at") WITH NO DATA;`,
    );
  });

  it('rejects a non-@ContinuousAggregate class passed as a CAGG', () => {
    const ds = stubDataSource([{ target: Reading, tableName: 'reading' }]);
    expect(() =>
      generateTimescaleMigration(ds, {
        existing: NOTHING_YET,
        timestamp: TS,
        continuousAggregates: [Plain],
      }),
    ).toThrowError(TimescaleError);
  });

  it('rejects a CAGG whose source is not a registered @Hypertable entity', () => {
    // Reading is not in entityMetadatas here.
    const ds = stubDataSource([{ target: Event, tableName: 'events' }]);
    expect(() =>
      generateTimescaleMigration(ds, {
        existing: NOTHING_YET,
        timestamp: TS,
        continuousAggregates: [ReadingHourly],
      }),
    ).toThrowError(TimescaleError);
  });

  it('rejects more than one @BucketColumn on a continuous aggregate', () => {
    class TwoBuckets {}
    ContinuousAggregate({ name: 'two_buckets', source: Reading, bucket: '1 hour' })(TwoBuckets);
    BucketColumn()(TwoBuckets.prototype, 'a');
    expect(() => BucketColumn()(TwoBuckets.prototype, 'b')).toThrowError(TimescaleError);
  });

  it('throws NOT_A_HYPERTABLE when the source is a registered non-hypertable entity', () => {
    // Plain IS in entityMetadatas here (so the "unregistered" branch is skipped) but is
    // not decorated @Hypertable → the NOT_A_HYPERTABLE branch must fire.
    const ds = stubDataSource([{ target: Plain, tableName: 'plain' }]);
    expect(() =>
      generateTimescaleMigration(ds, {
        existing: NOTHING_YET,
        timestamp: TS,
        continuousAggregates: [CaggOnPlain],
      }),
    ).toThrowError(/not a @Hypertable/);
  });

  it('honours an explicit timeColumn override (bucketing on a non-@TimeColumn source column)', () => {
    const ds = stubDataSource([
      {
        target: Multi,
        tableName: 'multi',
        columns: [
          { propertyName: 'createdAt', databaseName: 'created_at' },
          { propertyName: 'eventTime', databaseName: 'event_time' },
        ],
      },
    ]);
    const gen = generateTimescaleMigration(ds, {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [MultiByEvent],
    });
    const caggStmt = gen.up.find((s) => s.includes('"public"."multi_by_event"')) ?? '';
    expect(caggStmt).toContain(`time_bucket(INTERVAL '1 hour', "event_time")`);
    // The override must win: the CAGG must NOT bucket on the source @TimeColumn's column.
    // (`created_at` still appears in Multi's own create_hypertable DDL — that's expected.)
    expect(caggStmt).not.toContain('created_at');
  });

  it('resolves a @GroupColumn through @Column({ name }) and projects the physical name', () => {
    const ds = stubDataSource([
      {
        target: Mapped,
        tableName: 'mapped',
        columns: [
          { propertyName: 'measuredAt', databaseName: 'measured_at' },
          { propertyName: 'reading', databaseName: 'reading_val' },
          { propertyName: 'deviceId', databaseName: 'device_id' },
        ],
      },
    ]);
    const gen = generateTimescaleMigration(ds, {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [MappedByDevice],
    });
    expect(gen.up).toContain(
      'CREATE MATERIALIZED VIEW "public"."mapped_by_device" ' +
        'WITH (timescaledb.continuous, timescaledb.materialized_only = FALSE) AS ' +
        `SELECT time_bucket(INTERVAL '1 day', "measured_at") AS "day", "device_id", ` +
        'sum("reading_val") AS "total" ' +
        `FROM "public"."mapped" GROUP BY time_bucket(INTERVAL '1 day', "measured_at"), "device_id" WITH NO DATA;`,
    );
    expect(gen.up.join('\n')).not.toContain('deviceId'); // property name must not leak
  });

  it('processes multiple continuous aggregates deterministically (sorted by view name)', () => {
    const ds = stubDataSource([
      {
        target: Reading,
        tableName: 'reading',
        columns: [
          { propertyName: 'time', databaseName: 'time' },
          { propertyName: 'sensor', databaseName: 'sensor' },
          { propertyName: 'value', databaseName: 'value' },
        ],
      },
      {
        target: Mapped,
        tableName: 'mapped',
        columns: [
          { propertyName: 'measuredAt', databaseName: 'measured_at' },
          { propertyName: 'reading', databaseName: 'reading_val' },
        ],
      },
    ]);
    // Pass in reverse-sorted order; output must still be mapped_daily before reading_hourly.
    const gen = generateTimescaleMigration(ds, {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingHourly, MappedDaily],
    });
    const mappedIdx = gen.up.findIndex((s) => s.includes('"public"."mapped_daily"'));
    const readingIdx = gen.up.findIndex((s) => s.includes('"public"."reading_hourly"'));
    expect(mappedIdx).toBeGreaterThanOrEqual(0);
    expect(readingIdx).toBeGreaterThan(mappedIdx); // 'mapped_daily' < 'reading_hourly'
  });

  it('rejects duplicate output column names across bucket/group/aggregate', () => {
    const ds = stubDataSource([
      {
        target: Reading,
        tableName: 'reading',
        columns: [
          { propertyName: 'time', databaseName: 'time' },
          { propertyName: 'value', databaseName: 'value' },
        ],
      },
    ]);
    expect(() =>
      generateTimescaleMigration(ds, {
        existing: NOTHING_YET,
        timestamp: TS,
        continuousAggregates: [DupCols],
      }),
    ).toThrowError(/duplicate output column "total"/);
  });

  it('getContinuousAggregateMeta throws for a CAGG missing its @BucketColumn', () => {
    expect(() => getContinuousAggregateMeta(NoBucket)).toThrowError(/@BucketColumn/);
  });

  it('getContinuousAggregateMeta throws for a CAGG with no @AggregateColumn', () => {
    expect(() => getContinuousAggregateMeta(NoAggregate)).toThrowError(/@AggregateColumn/);
  });

  it('getContinuousAggregateMeta returns undefined for a non-CAGG class', () => {
    expect(getContinuousAggregateMeta(Plain)).toBeUndefined();
  });

  const readingDs = (): DataSource =>
    stubDataSource([
      {
        target: Reading,
        tableName: 'reading',
        columns: [
          { propertyName: 'time', databaseName: 'time' },
          { propertyName: 'sensor', databaseName: 'sensor' },
          { propertyName: 'value', databaseName: 'value' },
        ],
      },
    ]);

  it('emits add_continuous_aggregate_policy after CREATE, and removes it before DROP', () => {
    const gen = generateTimescaleMigration(readingDs(), {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingHourlyRefreshed],
    });
    const createIdx = gen.up.findIndex((s) =>
      s.includes('CREATE MATERIALIZED VIEW "public"."reading_hourly_refreshed"'),
    );
    const addIdx = gen.up.findIndex((s) => s.includes('add_continuous_aggregate_policy'));
    expect(createIdx).toBeGreaterThanOrEqual(0);
    expect(addIdx).toBeGreaterThan(createIdx); // policy added AFTER the view exists
    expect(gen.up[addIdx]).toContain(
      `add_continuous_aggregate_policy('"public"."reading_hourly_refreshed"', ` +
        `start_offset => INTERVAL '1 month', end_offset => INTERVAL '1 hour', ` +
        `schedule_interval => INTERVAL '30 minutes', if_not_exists => FALSE);`,
    );
    // down: remove policy BEFORE dropping the view
    const removeIdx = gen.down.findIndex((s) => s.includes('remove_continuous_aggregate_policy'));
    const dropIdx = gen.down.findIndex((s) =>
      s.includes('DROP MATERIALIZED VIEW IF EXISTS "public"."reading_hourly_refreshed"'),
    );
    expect(removeIdx).toBeGreaterThanOrEqual(0);
    expect(dropIdx).toBeGreaterThan(removeIdx);
  });

  it('defaults schedule_interval to the bucket width when refresh omits it', () => {
    const gen = generateTimescaleMigration(readingDs(), {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingHourlyDefaultSchedule],
    });
    const add = gen.up.find((s) => s.includes('add_continuous_aggregate_policy')) ?? '';
    // bucket is '2 hours' → schedule_interval defaults to it (always emitted for 2.18 compat)
    expect(add).toContain(`schedule_interval => INTERVAL '2 hours'`);
  });

  it('emits no refresh policy when the CAGG has no refresh option', () => {
    const gen = generateTimescaleMigration(readingDs(), {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingHourly],
    });
    expect(gen.up.join('\n')).not.toContain('add_continuous_aggregate_policy');
    expect(gen.down.join('\n')).not.toContain('remove_continuous_aggregate_policy');
  });

  it('tears multiple CAGGs down in the exact reverse of creation order (remove before drop)', () => {
    // Sorted by view name, 'reading_hourly_defsched' is created before 'reading_hourly_refreshed'.
    // A true reverse drops 'refreshed' first; and within each CAGG the policy is removed
    // BEFORE the view is dropped (a flat reverse would wrongly invert that inner order).
    const gen = generateTimescaleMigration(readingDs(), {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingHourlyDefaultSchedule, ReadingHourlyRefreshed],
    });
    const d = gen.down;
    const at = (needle: string, view: string): number =>
      d.findIndex((s) => s.includes(needle) && s.includes(view));
    const refreshedRemove = at('remove_continuous_aggregate_policy', 'reading_hourly_refreshed');
    const refreshedDrop = at('DROP MATERIALIZED VIEW', 'reading_hourly_refreshed');
    const defschedRemove = at('remove_continuous_aggregate_policy', 'reading_hourly_defsched');
    const defschedDrop = at('DROP MATERIALIZED VIEW', 'reading_hourly_defsched');

    expect(
      Math.min(refreshedRemove, refreshedDrop, defschedRemove, defschedDrop),
    ).toBeGreaterThanOrEqual(0);
    expect(refreshedRemove).toBeLessThan(refreshedDrop); // remove policy before DROP
    expect(defschedRemove).toBeLessThan(defschedDrop);
    expect(refreshedDrop).toBeLessThan(defschedRemove); // 'refreshed' (created last) torn down first
  });

  it('drops the continuous aggregate before the (no-op) hypertable down', () => {
    const ds = stubDataSource([
      {
        target: Reading,
        tableName: 'reading',
        columns: [
          { propertyName: 'time', databaseName: 'time' },
          { propertyName: 'sensor', databaseName: 'sensor' },
          { propertyName: 'value', databaseName: 'value' },
        ],
      },
    ]);
    const gen = generateTimescaleMigration(ds, {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingHourly],
    });
    const dropIdx = gen.down.findIndex((s) =>
      s.includes('DROP MATERIALIZED VIEW IF EXISTS "public"."reading_hourly"'),
    );
    const noticeIdx = gen.down.findIndex((s) => s.includes('RAISE NOTICE'));
    expect(dropIdx).toBe(0);
    expect(noticeIdx).toBeGreaterThan(dropIdx);
  });

  it('builds a hierarchical CAGG that selects FROM the child CAGG view', () => {
    const gen = generateTimescaleMigration(readingDs(), {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingDailyRollup, ReadingHourlyRollup],
    });
    const parent = gen.up.find((s) => s.includes('"public"."reading_daily_rollup"')) ?? '';
    expect(parent).toContain('CREATE MATERIALIZED VIEW "public"."reading_daily_rollup"');
    // buckets on the child's @BucketColumn output, FROM the child's view (not the hypertable)
    expect(parent).toContain(`time_bucket(INTERVAL '1 day', "bucket")`);
    expect(parent).toContain('FROM "public"."reading_hourly_rollup"');
    // rolls up the child's output columns verbatim (identity resolution — no @Column remap)
    expect(parent).toContain('sum("sumValue") AS "sumValue"');
    expect(parent).toContain('sum("samples") AS "samples"');
    expect(parent).toContain('"sensor"'); // grouped child column
  });

  it('creates the child CAGG before its parent even when the parent sorts first alphabetically', () => {
    // 'reading_daily_rollup' < 'reading_hourly_rollup' alphabetically, so a naive sort would
    // emit the parent first; topological ordering must still create the child (hourly) first.
    const gen = generateTimescaleMigration(readingDs(), {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingDailyRollup, ReadingHourlyRollup],
    });
    const childCreate = gen.up.findIndex((s) =>
      s.includes('CREATE MATERIALIZED VIEW "public"."reading_hourly_rollup"'),
    );
    const parentCreate = gen.up.findIndex((s) =>
      s.includes('CREATE MATERIALIZED VIEW "public"."reading_daily_rollup"'),
    );
    expect(childCreate).toBeGreaterThanOrEqual(0);
    expect(childCreate).toBeLessThan(parentCreate);
    // down drops the parent before the child
    const childDrop = gen.down.findIndex((s) => s.includes('"public"."reading_hourly_rollup"'));
    const parentDrop = gen.down.findIndex((s) => s.includes('"public"."reading_daily_rollup"'));
    expect(parentDrop).toBeLessThan(childDrop);
  });

  it('resolves a CAGG source not in the set (cross-migration parent) without ordering', () => {
    // Only the parent is passed; its child CAGG already exists from an earlier migration.
    const gen = generateTimescaleMigration(readingDs(), {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingDailyRollup],
    });
    const parent = gen.up.find((s) => s.includes('"public"."reading_daily_rollup"')) ?? '';
    expect(parent).toContain('FROM "public"."reading_hourly_rollup"');
    // the child is NOT (re)created in this migration
    expect(
      gen.up.some((s) => s.includes('CREATE MATERIALIZED VIEW "public"."reading_hourly_rollup"')),
    ).toBe(false);
  });

  it('rejects a circular source dependency between continuous aggregates', () => {
    expect(() =>
      generateTimescaleMigration(readingDs(), {
        existing: NOTHING_YET,
        timestamp: TS,
        continuousAggregates: [CyclicA, CyclicB],
      }),
    ).toThrowError(/circular/);
  });

  it('orders an N-level CAGG chain by dependency, not alphabetically', () => {
    // View names sort top < mid < base, the reverse of the base → mid → top dependency.
    const gen = generateTimescaleMigration(readingDs(), {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ChainTop, ChainMid, ChainBase], // deliberately unsorted
    });
    const up = (v: string): number =>
      gen.up.findIndex((s) => s.includes(`CREATE MATERIALIZED VIEW "public"."${v}"`));
    expect(up('zzz_chain_base')).toBeGreaterThanOrEqual(0);
    expect(up('zzz_chain_base')).toBeLessThan(up('mmm_chain_mid')); // base before mid
    expect(up('mmm_chain_mid')).toBeLessThan(up('aaa_chain_top')); // mid before top
    // down is the strict reverse: top dropped first, base last
    const down = (v: string): number => gen.down.findIndex((s) => s.includes(`"public"."${v}"`));
    expect(down('aaa_chain_top')).toBeLessThan(down('mmm_chain_mid'));
    expect(down('mmm_chain_mid')).toBeLessThan(down('zzz_chain_base'));
  });

  it('dedupes a continuous aggregate passed more than once (no double create, no false cycle)', () => {
    const gen = generateTimescaleMigration(readingDs(), {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingHourlyRollup, ReadingHourlyRollup],
    });
    const creates = gen.up.filter((s) =>
      s.includes('CREATE MATERIALIZED VIEW "public"."reading_hourly_rollup"'),
    );
    expect(creates).toHaveLength(1);
  });

  // M4.1 S2 — byte-identical golden lock. generateTimescaleMigration now routes every statement
  // through the core Operation IR + compileOperation(s) choke point instead of calling the builders
  // directly. This pins the COMPLETE assembled up/down (hypertable → columnstore, then CAGG + refresh
  // policy; reversed on down) so the IR routing is provably output-preserving. The retention lines
  // left this golden in #324 — `generate` now refuses to add a retention policy — and every other
  // statement is unchanged byte for byte.
  it('produces byte-identical full up/down through the operation IR (golden)', () => {
    const ds = stubDataSource([
      {
        target: CompressedTrade,
        tableName: 'trades',
        columns: [
          { propertyName: 'time', databaseName: 'time' },
          { propertyName: 'symbol', databaseName: 'symbol' },
        ],
      },
      {
        target: Reading,
        tableName: 'reading',
        columns: [
          { propertyName: 'time', databaseName: 'time' },
          { propertyName: 'sensor', databaseName: 'sensor' },
          { propertyName: 'value', databaseName: 'value' },
        ],
      },
    ]);
    const gen = generateTimescaleMigration(ds, {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [ReadingHourlyRefreshed],
    });

    expect(gen.up).toEqual([
      // 'reading' sorts before 'trades' → its hypertable DDL comes first.
      `SELECT create_hypertable('"public"."reading"', by_range('time', INTERVAL '1 day'), if_not_exists => TRUE, migrate_data => FALSE);`,
      `SELECT create_hypertable('"public"."trades"', by_range('time', INTERVAL '1 day'), if_not_exists => TRUE, migrate_data => FALSE);`,
      `ALTER TABLE "public"."trades" SET (timescaledb.enable_columnstore = true, timescaledb.segmentby = '"symbol"', timescaledb.orderby = '"time" DESC');`,
      `CALL add_columnstore_policy('"public"."trades"', after => INTERVAL '7 days', if_not_exists => FALSE);`,
      // CAGGs after the hypertables: CREATE then add-policy.
      'CREATE MATERIALIZED VIEW "public"."reading_hourly_refreshed" ' +
        'WITH (timescaledb.continuous, timescaledb.materialized_only = FALSE) AS ' +
        `SELECT time_bucket(INTERVAL '1 hour', "time") AS "bucket", avg("value") AS "avgValue" ` +
        `FROM "public"."reading" GROUP BY time_bucket(INTERVAL '1 hour', "time") WITH NO DATA;`,
      `SELECT add_continuous_aggregate_policy('"public"."reading_hourly_refreshed"', ` +
        `start_offset => INTERVAL '1 month', end_offset => INTERVAL '1 hour', ` +
        `schedule_interval => INTERVAL '30 minutes', if_not_exists => FALSE);`,
    ]);

    // The non-destructive hypertable-down NOTICE, reconstructed independently from the builder's
    // format (nonDestructiveNotice) so the golden byte-locks the FULL string, not a self-reference.
    const htNotice = (ident: string): string =>
      `DO $tsdb_notice$ BEGIN RAISE NOTICE 'timescaledb: not reverting hypertable on % — reverting would lose data (non-destructive down)', '${ident}'; END $tsdb_notice$;`;
    expect(gen.down).toEqual([
      // CAGG teardown is unshifted to the front (remove policy before DROP).
      `SELECT remove_continuous_aggregate_policy('"public"."reading_hourly_refreshed"', if_exists => TRUE);`,
      `DROP MATERIALIZED VIEW IF EXISTS "public"."reading_hourly_refreshed";`,
      // Then the hypertable downs in ENTITY order (reading before trades); each entity's own
      // statements are reversed. reading has only its non-destructive hypertable notice.
      htNotice('"public"."reading"'),
      // trades' statements reversed: columnstore, then its hypertable notice.
      `CALL remove_columnstore_policy('"public"."trades"', if_exists => TRUE);`,
      htNotice('"public"."trades"'),
    ]);
    expect(gen.down).toHaveLength(5);
  });
});

// ── Pre-release audit regression ───────────────────────────────────────────────────────────────
describe('hierarchical CAGG column resolution (audit)', () => {
  // A hypertable whose group column is REMAPPED via @Column({ name }).
  class AuditReading {}
  Hypertable({ chunkInterval: '1 day' })(AuditReading);
  TimeColumn()(AuditReading.prototype, 'measuredAt');
  HypertablePrimaryKey()(AuditReading.prototype, 'measuredAt');

  // Child CAGG: a @GroupColumn is projected UNALIASED, so its output name is the SOURCE
  // physical column (`sensor_id`), not the property (`sensorId`).
  class AuditHourly {}
  ContinuousAggregate({ name: 'audit_hourly', source: AuditReading, bucket: '1 hour' })(
    AuditHourly,
  );
  BucketColumn()(AuditHourly.prototype, 'bucket');
  GroupColumn()(AuditHourly.prototype, 'sensorId');
  AggregateColumn({ fn: 'avg', column: 'value' })(AuditHourly.prototype, 'avgValue');

  // Parent hierarchical CAGG selecting FROM the child view.
  class AuditDaily {}
  ContinuousAggregate({ name: 'audit_daily', source: AuditHourly, bucket: '1 day' })(AuditDaily);
  BucketColumn()(AuditDaily.prototype, 'bucket');
  GroupColumn()(AuditDaily.prototype, 'sensorId');
  AggregateColumn({ fn: 'avg', column: 'avgValue' })(AuditDaily.prototype, 'avgValue');

  const ds = (): DataSource =>
    stubDataSource([
      {
        target: AuditReading,
        tableName: 'audit_reading',
        columns: [
          { propertyName: 'measuredAt', databaseName: 'measured_at' },
          { propertyName: 'sensorId', databaseName: 'sensor_id' },
          { propertyName: 'value', databaseName: 'value' },
        ],
      },
    ]);

  it('references the child view by its ACTUAL output column, not the parent property name', () => {
    // Resolving hierarchical columns by identity emitted "sensorId", a column that does not exist
    // on the child view — `column "sensorId" does not exist`, rolling back the whole migration.
    const gen = generateTimescaleMigration(ds(), {
      existing: NOTHING_YET,
      timestamp: TS,
      continuousAggregates: [AuditHourly, AuditDaily],
    });
    const daily = gen.up.find((s) => s.includes('audit_daily'));
    expect(daily).toBeDefined();
    expect(daily).toContain('"sensor_id"');
    expect(daily).not.toContain('"sensorId"');
  });
});
