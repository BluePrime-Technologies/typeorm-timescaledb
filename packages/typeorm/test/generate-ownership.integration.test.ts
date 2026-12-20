import 'reflect-metadata';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { Column, DataSource, Entity, PrimaryColumn } from 'typeorm';
import { generateMigrationFile, readExistingTimescaleLayer } from '../src/cli/index.js';
import {
  AggregateColumn,
  BucketColumn,
  ContinuousAggregate,
  GroupColumn,
  Hypertable,
  HypertablePrimaryKey,
  TimeColumn,
  generateTimescaleMigration,
  introspect,
  type GeneratedMigration,
} from '../src/index.js';

const IMAGE = process.env.TIMESCALE_IMAGE ?? process.env.TIMESCALE_TOOLKIT_IMAGE;

/**
 * #298 — a generated `down` must never destroy what its `up` did not create.
 *
 * Every `up` here is idempotent (`IF NOT EXISTS` / `if_not_exists`), so it SKIPS an object the
 * database already has. Before the fix, `down` dropped/removed unconditionally — rolling back a
 * migration that added a second aggregate destroyed the first one, materialized data included.
 * Only a live database can show what actually survives a rollback, so these replay real SQL.
 */
@Entity('readings')
class Reading {
  @PrimaryColumn({ type: 'timestamptz' })
  time!: Date;

  @PrimaryColumn({ type: 'text', name: 'sensor_id' })
  sensorId!: string;

  @Column({ type: 'double precision', nullable: true })
  value!: number | null;
}
Hypertable({ chunkInterval: '1 day', retention: { dropAfter: '90 days' } })(Reading);
TimeColumn()(Reading.prototype, 'time');
HypertablePrimaryKey()(Reading.prototype, 'time');
HypertablePrimaryKey()(Reading.prototype, 'sensorId');

class ReadingHourly {}
ContinuousAggregate({
  name: 'reading_hourly',
  source: Reading,
  bucket: '1 hour',
  refresh: { startOffset: '1 month', endOffset: '1 hour', scheduleInterval: '30 minutes' },
})(ReadingHourly);
BucketColumn()(ReadingHourly.prototype, 'bucket');
GroupColumn()(ReadingHourly.prototype, 'sensorId');
AggregateColumn({ fn: 'avg', column: 'value' })(ReadingHourly.prototype, 'avgValue');

class ReadingDaily {}
ContinuousAggregate({
  name: 'reading_daily',
  source: Reading,
  bucket: '1 day',
  refresh: { startOffset: '1 month', endOffset: '1 day', scheduleInterval: '1 hour' },
})(ReadingDaily);
BucketColumn()(ReadingDaily.prototype, 'bucket');
GroupColumn()(ReadingDaily.prototype, 'sensorId');
AggregateColumn({ fn: 'count' })(ReadingDaily.prototype, 'samples');

const BASE_DDL = `
  CREATE TABLE readings (
    time      TIMESTAMPTZ NOT NULL,
    sensor_id TEXT        NOT NULL,
    value     DOUBLE PRECISION,
    PRIMARY KEY (time, sensor_id)
  );
`;

describe.skipIf(!IMAGE)('generated down never removes what up did not create (#298)', () => {
  let container: StartedTestContainer;
  let admin: DataSource;
  let seq = 0;

  const connect = async (database: string): Promise<DataSource> => {
    const ds = new DataSource({
      type: 'postgres',
      host: container.getHost(),
      port: container.getMappedPort(5432),
      username: 'postgres',
      password: 'test',
      database,
      entities: [Reading],
      synchronize: false,
    });
    await ds.initialize();
    return ds;
  };

  /** A database of its own per test, with (or without) the extension and the base table. */
  const freshDatabase = async (extension = true): Promise<DataSource> => {
    const name = `own_${++seq}`;
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
    const ds = await connect(name);
    if (extension) {
      await ds.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
      // Keep background jobs from racing the DDL under test.
      await ds.query('SELECT _timescaledb_functions.stop_background_workers()');
    }
    await ds.query(BASE_DDL);
    return ds;
  };

  const run = async (ds: DataSource, statements: readonly string[]): Promise<void> => {
    for (const sql of statements) await ds.query(sql);
  };

  const views = async (ds: DataSource): Promise<string[]> =>
    (
      (await ds.query(
        'SELECT view_name FROM timescaledb_information.continuous_aggregates ORDER BY view_name',
      )) as { view_name: string }[]
    ).map((r) => r.view_name);

  /**
   * Every user policy job, as `proc:object`. A CAGG's refresh job names the materialization
   * hypertable on 2.18 and the view on newer servers; joining both ways reports the view either way.
   * Job ids under 1000 are TimescaleDB's own background jobs.
   */
  const policies = async (ds: DataSource): Promise<string[]> =>
    (
      (await ds.query(
        `SELECT j.proc_name || ':' || coalesce(c.view_name, j.hypertable_name) AS p
           FROM timescaledb_information.jobs j
           LEFT JOIN timescaledb_information.continuous_aggregates c
             ON c.materialization_hypertable_schema = j.hypertable_schema
            AND c.materialization_hypertable_name = j.hypertable_name
          WHERE j.job_id >= 1000
          ORDER BY 1`,
      )) as { p: string }[]
    ).map((r) => r.p);

  const generate = async (
    ds: DataSource,
    continuousAggregates: (abstract new (...args: never[]) => unknown)[],
  ): Promise<GeneratedMigration> =>
    generateTimescaleMigration(ds, {
      timestamp: 1_700_000_000_000,
      continuousAggregates,
      existing: await introspect(ds),
    });

  beforeAll(async () => {
    container = await new GenericContainer(IMAGE as string)
      .withEnvironment({ POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start();
    admin = await connect('test');
  }, 180_000);

  afterAll(async () => {
    if (admin?.isInitialized) await admin.destroy();
    await container?.stop();
  });

  it('rolling back a migration that ADDED an aggregate keeps the one that already existed', async () => {
    const ds = await freshDatabase();
    try {
      // First deploy: everything is new, so down owns everything.
      const first = await generate(ds, [ReadingHourly]);
      await run(ds, first.up);
      expect(await views(ds)).toEqual(['reading_hourly']);
      const before = await policies(ds);
      expect(before).toHaveLength(2); // hourly refresh + readings retention

      // Second migration declares both aggregates. Only reading_daily (and its policy) is new.
      const second = await generate(ds, [ReadingHourly, ReadingDaily]);
      expect(second.up.join('\n')).not.toContain('"reading_hourly"');
      expect(second.up.join('\n')).not.toContain('add_retention_policy');
      await run(ds, second.up);
      expect(await views(ds)).toEqual(['reading_daily', 'reading_hourly']);
      expect(await policies(ds)).toHaveLength(3);

      // Rollback of the second migration: reading_daily goes, everything that pre-existed stays.
      await run(ds, second.down);
      expect(await views(ds)).toEqual(['reading_hourly']);
      expect(await policies(ds)).toEqual(before);

      // Rollback of the first: it created the aggregate and both policies, so it removes them.
      await run(ds, first.down);
      expect(await views(ds)).toEqual([]);
      expect(await policies(ds)).toEqual([]);
    } finally {
      await ds.destroy();
    }
  }, 180_000);

  it('documented boundary: down finds by name, so a same-named replacement made after up is removed', async () => {
    // Ownership is proven when up runs. If an operator later drops what the migration created and
    // puts their own aggregate under the same name, reverting removes the replacement — the same
    // name-based identity every TypeORM migration down uses. This pins that documented limit.
    const ds = await freshDatabase();
    try {
      const first = await generate(ds, [ReadingHourly]);
      await run(ds, first.up);
      await ds.query('DROP MATERIALIZED VIEW reading_hourly');
      await ds.query(
        `CREATE MATERIALIZED VIEW reading_hourly WITH (timescaledb.continuous) AS
           SELECT time_bucket('2 hours', time) AS bucket, count(*) AS n FROM readings
           GROUP BY 1 WITH NO DATA`,
      );
      expect(await views(ds)).toEqual(['reading_hourly']);
      await run(ds, first.down);
      expect(await views(ds)).toEqual([]);
    } finally {
      await ds.destroy();
    }
  }, 180_000);

  /** Run `statements` as ONE transaction, the way TypeORM and the `.sql` artifact run a migration. */
  const runAtomically = async (ds: DataSource, statements: readonly string[]): Promise<void> => {
    const qr = ds.createQueryRunner();
    await qr.startTransaction();
    try {
      for (const sql of statements) await qr.query(sql);
      await qr.commitTransaction();
    } catch (error) {
      await qr.rollbackTransaction();
      throw error;
    } finally {
      await qr.release();
    }
  };

  it('generated against one database, it refuses to run where the aggregate already exists', async () => {
    // Generate against a database that has the hypertable and its policy but not the aggregate (a
    // dev box, CI), so the candidate holds ONLY the aggregate and its refresh policy ...
    const dev = await freshDatabase();
    const prod = await freshDatabase();
    try {
      await run(dev, (await generate(dev, [])).up);
      const migration = await generate(dev, [ReadingHourly]);
      expect(migration.up).toHaveLength(2);
      expect(migration.up[0]).toMatch(/^CREATE MATERIALIZED VIEW "public"\."reading_hourly" /);

      // ... then apply it where someone already created the aggregate. Skipping it would hand that
      // aggregate — and its materialized rows — to this migration's down.
      await run(prod, (await generate(prod, [ReadingHourly])).up);
      await prod.query(`INSERT INTO readings VALUES ('2026-01-01T00:00:00Z', 's1', 1)`);
      await prod.query(`CALL refresh_continuous_aggregate('reading_hourly', NULL, NULL)`);
      const rows = async (): Promise<number> =>
        Number(
          (
            (await prod.query('SELECT count(*)::int AS n FROM reading_hourly')) as { n: number }[]
          )[0]!.n,
        );
      expect(await rows()).toBe(1);

      await expect(runAtomically(prod, migration.up)).rejects.toThrow(
        /"reading_hourly" already exists/,
      );
      // Nothing ran, so there is nothing for a rollback to take.
      expect(await views(prod)).toEqual(['reading_hourly']);
      expect(await rows()).toBe(1);
    } finally {
      await dev.destroy();
      await prod.destroy();
    }
  }, 180_000);

  it('generated against one database, it refuses to run where the policy already exists', async () => {
    const dev = await freshDatabase();
    const prod = await freshDatabase();
    try {
      const migration = await generate(dev, []); // hypertable + retention policy, both new on dev
      await run(prod, (await generate(prod, [])).up); // prod already has both
      const before = await policies(prod);
      expect(before).toEqual(['policy_retention:readings']);

      await expect(runAtomically(prod, migration.up)).rejects.toThrow(
        /retention policy already exists/i,
      );
      expect(await policies(prod)).toEqual(before);
    } finally {
      await dev.destroy();
      await prod.destroy();
    }
  }, 180_000);

  it('refuses, rather than adopts, an ORDINARY materialized view holding the aggregate name', async () => {
    const ds = await freshDatabase();
    try {
      await run(ds, (await generate(ds, [])).up);
      // introspect() lists continuous aggregates only, so this view is invisible to `existing`.
      await ds.query('CREATE MATERIALIZED VIEW reading_hourly AS SELECT 1 AS x');
      const migration = await generate(ds, [ReadingHourly]);
      expect(migration.up).toHaveLength(2);
      await expect(runAtomically(ds, migration.up)).rejects.toThrow(
        /"reading_hourly" already exists/,
      );
      const kept = (await ds.query(
        `SELECT 1 FROM pg_matviews WHERE schemaname = 'public' AND matviewname = 'reading_hourly'`,
      )) as unknown[];
      expect(kept).toHaveLength(1);
    } finally {
      await ds.destroy();
    }
  }, 180_000);

  it('a migration generated WITHOUT the live schema removes nothing on rollback', async () => {
    const ds = await freshDatabase();
    try {
      await run(ds, (await generate(ds, [ReadingHourly, ReadingDaily])).up);
      const views0 = await views(ds);
      const policies0 = await policies(ds);

      // The offline generator cannot tell its up would have skipped all of this.
      const offline = generateTimescaleMigration(ds, {
        timestamp: 1_700_000_000_001,
        continuousAggregates: [ReadingHourly, ReadingDaily],
      });
      await run(ds, offline.up); // every statement is a no-op here
      await run(ds, offline.down); // and so must every inverse be
      expect(await views(ds)).toEqual(views0);
      expect(await policies(ds)).toEqual(policies0);
    } finally {
      await ds.destroy();
    }
  }, 180_000);

  it('generate --output sql writes a pair, and psql running the .sql does not roll it back', async () => {
    const ds = await freshDatabase();
    const dir = mkdtempSync(join(tmpdir(), 'tsdb-own-'));
    try {
      const result = generateMigrationFile(ds, {
        outDir: dir,
        output: 'sql',
        timestamp: 1_700_000_000_000,
        continuousAggregates: [ReadingHourly],
        existing: await readExistingTimescaleLayer(ds),
      });
      if (result === null) throw new Error('expected a migration');
      expect(result.paths.map((p) => p.slice(dir.length + 1))).toEqual([
        '1700000000000-Timescale.sql',
        '1700000000000-Timescale.sql.down',
      ]);

      // Run the up artifact exactly as an operator would: the whole file, through psql.
      const database = ds.options.database as string;
      const psql = async (path: string): Promise<void> => {
        await container.copyContentToContainer([
          { content: readFileSync(path, 'utf8'), target: '/tmp/m.sql' },
        ]);
        const r = await container.exec([
          'psql',
          '-v',
          'ON_ERROR_STOP=1',
          '-U',
          'postgres',
          '-d',
          database,
          '-f',
          '/tmp/m.sql',
        ]);
        expect(r.exitCode, r.output).toBe(0);
      };
      await psql(result.paths[0]!);
      expect(await views(ds)).toEqual(['reading_hourly']); // NOT rolled back by its own file
      expect(await policies(ds)).toHaveLength(2);

      await psql(result.paths[1]!);
      expect(await views(ds)).toEqual([]);
      expect(await policies(ds)).toEqual([]);

      // A second generate with the same name refuses instead of overwriting.
      expect(() =>
        generateMigrationFile(ds, {
          outDir: dir,
          output: 'sql',
          timestamp: 1_700_000_000_000,
          continuousAggregates: [ReadingHourly],
        }),
      ).toThrow(/Refusing to overwrite an existing migration/);
    } finally {
      await ds.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('reads a database without the extension as having no TimescaleDB objects', async () => {
    const ds = await freshDatabase(false);
    try {
      expect(await readExistingTimescaleLayer(ds)).toEqual({
        hypertables: [],
        continuousAggregates: [],
      });
    } finally {
      await ds.destroy();
    }
  }, 120_000);
});
