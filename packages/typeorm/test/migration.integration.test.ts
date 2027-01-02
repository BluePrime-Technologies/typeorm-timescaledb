import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedTestContainer } from 'testcontainers';
import { resolveImage, startTimescale } from './support/timescale.js';
import {
  Column,
  DataSource,
  Entity,
  PrimaryColumn,
  Hypertable,
  TimeColumn,
  HypertablePrimaryKey,
  applyDirect,
  assertSchema,
  createTimescaleMigration,
  generateTimescaleMigration,
  introspect,
  pushSchema,
  TimescaleError,
} from '../src/index.js';
import { refused, thrownBy } from './support/refusal.js';

const NOTHING_YET = { hypertables: [], continuousAggregates: [] };

const IMAGE = resolveImage('stock');

// A real hypertable entity, decorated by direct invocation (explicit column types,
// since there is no compiler-emitted design:type without decorator syntax).
class Metric {}
Entity('metric')(Metric);
PrimaryColumn({ type: 'timestamptz' })(Metric.prototype, 'time');
Column({ type: 'text' })(Metric.prototype, 'symbol');
Column({ type: 'double precision' })(Metric.prototype, 'price');
Hypertable({
  chunkInterval: '1 day',
  columnstore: {
    segmentBy: ['symbol'],
    orderBy: [{ column: 'time', direction: 'DESC' }],
    compressAfter: '7 days',
  },
  retention: { dropAfter: '90 days' },
})(Metric);
TimeColumn()(Metric.prototype, 'time');
HypertablePrimaryKey()(Metric.prototype, 'time');

// The same shape without a retention policy: a generated migration for it needs no opt-in, so it
// keeps the generate -> createTimescaleMigration up/down/re-up round trip covered end to end (#324
// moved Metric's retention add behind the opt-in, which a generated migration cannot carry).
class CompressedMetric {}
Entity('cmetric')(CompressedMetric);
PrimaryColumn({ type: 'timestamptz' })(CompressedMetric.prototype, 'time');
Column({ type: 'text' })(CompressedMetric.prototype, 'symbol');
Column({ type: 'double precision' })(CompressedMetric.prototype, 'price');
Hypertable({
  chunkInterval: '1 day',
  columnstore: {
    segmentBy: ['symbol'],
    orderBy: [{ column: 'time', direction: 'DESC' }],
    compressAfter: '7 days',
  },
})(CompressedMetric);
TimeColumn()(CompressedMetric.prototype, 'time');
HypertablePrimaryKey()(CompressedMetric.prototype, 'time');

const TS = 1700000000000;

describe.skipIf(!IMAGE)('TimescaleDB migration integration', () => {
  let container: StartedTestContainer;
  let ds: DataSource;

  beforeAll(async () => {
    container = await startTimescale(IMAGE as string);

    ds = new DataSource({
      type: 'postgres',
      host: container.getHost(),
      port: container.getMappedPort(5432),
      username: 'postgres',
      password: 'test',
      database: 'test',
      entities: [Metric],
      synchronize: false,
    });
    await ds.initialize();
    await ds.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
    // create the plain `metric` table (as TypeORM normally would) before converting it
    await ds.synchronize();
  }, 180_000);

  afterAll(async () => {
    await ds?.destroy();
    await container?.stop();
  });

  // Filter on schema + name, matching the predicates the builders' `inspect` SQL uses.
  const procNames = async (): Promise<string[]> => {
    const rows: Array<{ proc_name: string }> = await ds.query(
      `SELECT proc_name FROM timescaledb_information.jobs WHERE hypertable_schema = 'public' AND hypertable_name = 'metric'`,
    );
    return rows.map((r) => r.proc_name);
  };

  const isHypertable = async (): Promise<boolean> => {
    const rows: unknown[] = await ds.query(
      `SELECT 1 FROM timescaledb_information.hypertables WHERE hypertable_schema = 'public' AND hypertable_name = 'metric'`,
    );
    return rows.length === 1;
  };

  it('a generated migration applies up, reverts non-destructively, and re-applies idempotently', async () => {
    const cds = new DataSource({
      ...ds.options,
      entities: [CompressedMetric],
    } as typeof ds.options);
    await cds.initialize();
    const qr = cds.createQueryRunner();
    const jobs = async (): Promise<string[]> =>
      (
        (await cds.query(
          `SELECT proc_name FROM timescaledb_information.jobs WHERE hypertable_schema = 'public' AND hypertable_name = 'cmetric'`,
        )) as Array<{ proc_name: string }>
      ).map((r) => r.proc_name);
    const converted = async (): Promise<boolean> =>
      (
        (await cds.query(
          `SELECT 1 FROM timescaledb_information.hypertables WHERE hypertable_schema = 'public' AND hypertable_name = 'cmetric'`,
        )) as unknown[]
      ).length === 1;
    try {
      await cds.synchronize();
      // Generated against the live schema, so down knows these policies are its own (#298).
      const migration = createTimescaleMigration(
        generateTimescaleMigration(cds, { timestamp: TS, existing: await introspect(cds) }),
      );
      await migration.up(qr);
      expect(await converted()).toBe(true);
      expect(await jobs()).toContain('policy_compression');

      await migration.down(qr);
      expect(await jobs()).not.toContain('policy_compression');
      expect(await converted()).toBe(true); // conversion is intentionally not reverted

      await migration.up(qr);
      expect(await jobs()).toContain('policy_compression');
    } finally {
      await qr.release();
      await cds.destroy();
    }
  }, 120_000);

  it('refuses to generate a retention add; push with the opt-in converges, then reverts', async () => {
    // #324: Metric declares a retention policy the table does not have. No policy means infinite
    // retention, so adding one is refuse-by-default, and a committed migration cannot carry the
    // opt-in — `generate` refuses (before this change it emitted the add here unconditionally).
    expect(
      thrownBy(() => generateTimescaleMigration(ds, { timestamp: TS, existing: NOTHING_YET })),
    ).toMatchObject(refused('refused-step', { steps: ['addRetentionPolicy'] }));
    expect(await isHypertable()).toBe(false);

    // The explicit route: push, with the opt-in.
    const pushed = await pushSchema(ds, { apply: true, allowRefused: true });
    expect(await isHypertable()).toBe(true);
    const afterUp = await procNames();
    // live-verifies the proc_name filters used by the builders' inspect queries
    expect(afterUp).toContain('policy_compression'); // columnstore policy
    expect(afterUp).toContain('policy_retention');

    // --- down (non-destructive): policies gone, hypertable stays ---
    await applyDirect(ds, pushed.plan, { direction: 'down', allowRefuseByDefault: true });
    const afterDown = await procNames();
    expect(afterDown).not.toContain('policy_compression');
    expect(afterDown).not.toContain('policy_retention');
    expect(await isHypertable()).toBe(true); // conversion is intentionally not reverted

    // Once the retention policy exists, `generate` has nothing to refuse for it.
    await pushSchema(ds, { apply: true, allowRefused: true });
    const regenerated = generateTimescaleMigration(ds, {
      timestamp: TS,
      existing: await introspect(ds),
    });
    expect(regenerated.up).toEqual([]);
  }, 120_000);

  it('assertSchema passes when in sync and detects drift when a policy is dropped', async () => {
    // ensure the migration is applied (idempotent) so we start in sync
    await pushSchema(ds, { apply: true, allowRefused: true }); // idempotent: converged already

    // in sync → no drift
    expect(await assertSchema(ds)).toEqual([]);

    // introduce drift: drop the retention policy out from under the entity
    await ds.query(`SELECT remove_retention_policy('"public"."metric"', if_exists => TRUE)`);

    // warn mode reports it...
    const drift = await assertSchema(ds, { mode: 'warn', logger: () => {} });
    expect(drift.some((d) => d.message.includes('retention policy is missing'))).toBe(true);

    // ...and assert mode throws
    await expect(assertSchema(ds)).rejects.toBeInstanceOf(TimescaleError);
  }, 120_000);
});
