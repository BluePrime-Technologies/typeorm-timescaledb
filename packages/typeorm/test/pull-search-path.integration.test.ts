import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedTestContainer } from 'testcontainers';
import { resolveImage, startTimescale } from './support/timescale.js';
import { Column, DataSource, Entity, PrimaryColumn } from 'typeorm';
import {
  AggregateColumn,
  BucketColumn,
  ContinuousAggregate,
  GroupColumn,
  Hypertable,
  HypertablePrimaryKey,
  TimeColumn,
  introspect,
  pullSchema,
  pushSchema,
} from '../src/index.js';

const IMAGE = resolveImage('any');

/**
 * #325 — `pull` must reproduce continuous-aggregate definitions that do not depend on the
 * search_path of the session that later runs the migration.
 *
 * `view_definition` is a `pg_get_viewdef` deparse, which omits the schema of any relation or
 * function visible on the CURRENT search_path. `pull` embeds that text verbatim, so a definition read
 * under `search_path = metrics, public` came back as `FROM readings` and, replayed by a session whose
 * path puts another schema first, bound to that schema's `readings` instead. `introspect()` now pins
 * `search_path = pg_catalog, pg_temp` for its transaction so the text is always fully qualified.
 *
 * The second half guards the comparison: a fully qualified definition renders `public.time_bucket(…)`,
 * while the declared side renders `time_bucket(…)`. If the facet parser did not normalise that, every
 * existing aggregate would silently fall back to `not-compared` after this change.
 */

@Entity('sp_readings')
class SpReading {
  @PrimaryColumn({ type: 'timestamptz' })
  time!: Date;

  @PrimaryColumn({ type: 'text', name: 'sensor_id' })
  sensorId!: string;

  @Column({ type: 'double precision', nullable: true })
  value!: number | null;
}
Hypertable({ chunkInterval: '1 day' })(SpReading);
TimeColumn()(SpReading.prototype, 'time');
HypertablePrimaryKey()(SpReading.prototype, 'time');
HypertablePrimaryKey()(SpReading.prototype, 'sensorId');

class SpReadingHourly {}
ContinuousAggregate({ name: 'sp_reading_hourly', source: SpReading, bucket: '1 hour' })(
  SpReadingHourly,
);
BucketColumn()(SpReadingHourly.prototype, 'bucket');
GroupColumn()(SpReadingHourly.prototype, 'sensorId');
AggregateColumn({ fn: 'avg', column: 'value' })(SpReadingHourly.prototype, 'avgValue');
AggregateColumn({ fn: 'count' })(SpReadingHourly.prototype, 'samples');

/** Same view and source, different bucket — a real definition change the comparison must catch. */
class SpReadingHourlyWider {}
ContinuousAggregate({ name: 'sp_reading_hourly', source: SpReading, bucket: '2 hours' })(
  SpReadingHourlyWider,
);
BucketColumn()(SpReadingHourlyWider.prototype, 'bucket');
GroupColumn()(SpReadingHourlyWider.prototype, 'sensorId');
AggregateColumn({ fn: 'avg', column: 'value' })(SpReadingHourlyWider.prototype, 'avgValue');
AggregateColumn({ fn: 'count' })(SpReadingHourlyWider.prototype, 'samples');

const PUBLIC_BASE_DDL = `
  CREATE TABLE IF NOT EXISTS sp_readings (
    time      TIMESTAMPTZ NOT NULL,
    sensor_id TEXT        NOT NULL,
    value     DOUBLE PRECISION,
    PRIMARY KEY (time, sensor_id)
  );
`;

// A hypertable in a non-public schema, and a same-named table in a schema that the MIGRATING
// session puts earlier on its search_path. Both exist in source and target alike.
const SHADOW_BASE_DDL = `
  CREATE SCHEMA IF NOT EXISTS metrics;
  CREATE SCHEMA IF NOT EXISTS shadow;
  CREATE TABLE IF NOT EXISTS metrics.readings (ts TIMESTAMPTZ NOT NULL, device TEXT, value DOUBLE PRECISION);
  CREATE TABLE IF NOT EXISTS shadow.readings  (ts TIMESTAMPTZ NOT NULL, device TEXT, value DOUBLE PRECISION);
`;

describe.skipIf(!IMAGE)('#325 pull — schema-qualified aggregate definitions', () => {
  let container: StartedTestContainer;
  const open: DataSource[] = [];

  const connect = async (
    database: string,
    searchPath?: string,
    entities: Array<new () => unknown> = [],
  ): Promise<DataSource> => {
    const ds = new DataSource({
      type: 'postgres',
      host: container.getHost(),
      port: container.getMappedPort(5432),
      username: 'postgres',
      password: 'test',
      database,
      entities,
      synchronize: false,
      // One connection, so a session setting observed after introspect() is provably the SAME
      // session introspect() ran on.
      extra: { max: 1, ...(searchPath ? { options: `-c search_path=${searchPath}` } : {}) },
    });
    await ds.initialize();
    open.push(ds);
    return ds;
  };

  beforeAll(async () => {
    container = await startTimescale(IMAGE as string);
    const bootstrap = await connect('test');
    for (const db of ['sp_src', 'sp_dst', 'sp_pub_src', 'sp_pub_dst']) {
      await bootstrap.query(`CREATE DATABASE ${db}`);
    }
    for (const db of ['sp_src', 'sp_dst', 'sp_pub_src', 'sp_pub_dst']) {
      const ds = await connect(db);
      await ds.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
    }
  }, 300_000);

  afterAll(async () => {
    for (const ds of open) if (ds.isInitialized) await ds.destroy();
    await container?.stop();
  });

  it('replays a non-public aggregate against its original source, not a shadowing table', async () => {
    // The pulling session has `metrics` on its path, so an unpinned deparse omitted the schema.
    const src = await connect('sp_src', 'metrics,public');
    await src.query(SHADOW_BASE_DDL);
    await src.query("SELECT create_hypertable('metrics.readings', 'ts')");
    await src.query("SELECT create_hypertable('shadow.readings', 'ts')");
    await src.query(`
      CREATE MATERIALIZED VIEW metrics.readings_hourly WITH (timescaledb.continuous) AS
        SELECT time_bucket(INTERVAL '1 hour', ts) AS bucket, device, avg(value) AS avg_value
          FROM metrics.readings GROUP BY 1, 2 WITH NO DATA
    `);

    const { migration, ir } = await pullSchema(src);
    const pulled = ir.continuousAggregates.find((c) => c.viewName === 'metrics.readings_hourly');
    expect(pulled?.definition).toMatch(/FROM metrics\.readings\b/);
    // Functions are qualified too, so a same-named function earlier on the path cannot capture it.
    expect(pulled?.definition).toMatch(/\.time_bucket\(/);
    expect(pulled?.definition).not.toMatch(/(^|[\s(])time_bucket\(/);

    // The migrating session puts `shadow` FIRST: an unqualified `readings` would bind there.
    const dst = await connect('sp_dst', 'shadow,metrics,public');
    await dst.query(SHADOW_BASE_DDL);
    await dst.query("SELECT create_hypertable('metrics.readings', 'ts')");
    await dst.query("SELECT create_hypertable('shadow.readings', 'ts')");
    for (const statement of migration.up) await dst.query(statement);

    const rows: Array<{ hypertable_schema: string; hypertable_name: string }> = await dst.query(
      `SELECT hypertable_schema, hypertable_name
         FROM timescaledb_information.continuous_aggregates
        WHERE view_schema = 'metrics' AND view_name = 'readings_hourly'`,
    );
    expect(rows).toEqual([{ hypertable_schema: 'metrics', hypertable_name: 'readings' }]);

    // And the reproduction is faithful: the two databases introspect to the same aggregates.
    expect((await introspect(dst)).continuousAggregates).toEqual(
      (await introspect(src)).continuousAggregates,
    );
  }, 300_000);

  it("leaves the caller's search_path untouched — the pin is transaction-scoped", async () => {
    const src = await connect('sp_src', 'metrics,public');
    const before: Array<{ search_path: string }> = await src.query('SHOW search_path');
    await introspect(src);
    const after: Array<{ search_path: string }> = await src.query('SHOW search_path');
    expect(after).toEqual(before);
    expect(after[0]?.search_path).toBe('metrics,public');
  }, 120_000);

  it('reports no drift on a public-schema aggregate after pull and replay, yet still sees real drift', async () => {
    // Build the source the ordinary way: declare, then push.
    const src = await connect('sp_pub_src', undefined, [SpReading]);
    await src.query(PUBLIC_BASE_DDL);
    const pushed = await pushSchema(src, {
      continuousAggregates: [SpReadingHourly],
      apply: true,
    });
    expect(pushed.applied).toBe(true);

    const { migration, coverage } = await pullSchema(src);
    expect(coverage.complete).toBe(true);

    const dst = await connect('sp_pub_dst', undefined, [SpReading]);
    await dst.query(PUBLIC_BASE_DDL);
    for (const statement of migration.up) await dst.query(statement);

    // `check` against the declaration must be clean AND must actually have compared the aggregate:
    // a `not-compared` advisory here means the qualified `public.time_bucket(…)` defeated the facet
    // parser, which would quietly switch definition-drift detection off for every aggregate.
    const { plan } = await pushSchema(dst, { continuousAggregates: [SpReadingHourly] });
    expect(plan.steps).toEqual([]);
    expect((plan.advisories ?? []).filter((a) => a.object === 'public.sp_reading_hourly')).toEqual(
      [],
    );
    // The extension schema the diff reconciles `public.time_bucket` against was recorded.
    expect((await introspect(dst)).timescaledbSchema).toBe('public');

    // And the comparison is live, not vacuous: a real definition change on the SAME pulled database
    // is still reported as blocking drift.
    const wider = await pushSchema(dst, { continuousAggregates: [SpReadingHourlyWider] });
    const advisory = (wider.plan.advisories ?? []).find(
      (a) => a.object === 'public.sp_reading_hourly',
    );
    expect(advisory?.kind).toBe('not-expressible');
    expect(advisory?.detail).toContain('bucket width');
    expect(advisory?.detail).not.toContain('bucket function');
  }, 300_000);
});
