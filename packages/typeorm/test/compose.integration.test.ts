import 'reflect-metadata';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import {
  Column,
  DataSource,
  Entity,
  Index,
  PrimaryColumn,
  type MigrationInterface,
  type MixedList,
} from 'typeorm';
import {
  AggregateColumn,
  BucketColumn,
  ContinuousAggregate,
  GroupColumn,
  Hypertable,
  HypertablePrimaryKey,
  TimeColumn,
  compileDesiredState,
  generateTimescaleMigration,
  introspect,
  planToMigration,
  pushSchema,
} from '../src/index.js';
import {
  composeMigration,
  renderComposedMigration,
  renderComposedMigrationSql,
  type ComposedMigration,
} from '../src/migrations/compose.js';
import { readTypeormDiff } from '../src/migrations/typeorm-diff.js';
import { timescaleOwnedObjects } from '../src/migrations/typeorm-filter.js';

const IMAGE = process.env.TIMESCALE_IMAGE ?? process.env.TIMESCALE_TOOLKIT_IMAGE;

/**
 * M4.5 slice 5 (#235) — the composed migration against a real TimescaleDB.
 *
 * The unit suites feed the composer hand-written statements, so they can only prove that it handles
 * the SQL we BELIEVE TypeORM and TimescaleDB produce. The property the milestone rests on is about
 * the two real engines: TypeORM proposes dropping the index `create_hypertable` made, and after a
 * composed migration that index must still be in the catalog.
 *
 * Migrations here are therefore RENDERED and then executed the way a user would: the `.ts` artifact
 * through TypeORM's own `MigrationExecutor` (in its default transaction mode), the `.sql` artifact
 * through `psql`. Running the statement array directly would leave both emitters unproven.
 */
type Ctor = abstract new (...args: never[]) => unknown;

interface ReadingOptions {
  readonly table?: string;
  readonly schema?: string;
  readonly timeColumn?: string;
  readonly space?: boolean;
  /** The "second deploy": one more column, and an index the USER declares. */
  readonly evolved?: boolean;
  /** Declare `@Index(name, ['value'])` — used to occupy the auto index's name. */
  readonly valueIndex?: string;
}

/** Decorators are invoked directly so one definition can vary per scenario. */
function readingEntity(options: ReadingOptions = {}): Ctor {
  class Reading {}
  const p = Reading.prototype;
  Entity({
    name: options.table ?? 'readings',
    ...(options.schema !== undefined && { schema: options.schema }),
  })(Reading);
  PrimaryColumn({ type: 'timestamptz', name: options.timeColumn ?? 'time' })(p, 'time');
  PrimaryColumn({ type: 'text', name: 'sensor_id' })(p, 'sensorId');
  Column({ type: 'double precision', nullable: true })(p, 'value');
  if (options.evolved === true) {
    Column({ type: 'text', nullable: true })(p, 'note');
    Index('readings_note_user_idx', ['note'])(Reading);
  }
  if (options.valueIndex !== undefined) Index(options.valueIndex, ['value'])(Reading);

  Hypertable({
    chunkInterval: '1 day',
    ...(options.space === true && { spacePartition: { column: 'sensorId', partitions: 4 } }),
    columnstore: { segmentBy: ['sensorId'], compressAfter: '7 days' },
    retention: { dropAfter: '3650 days' },
  })(Reading);
  TimeColumn()(p, 'time');
  HypertablePrimaryKey()(p, 'time');
  HypertablePrimaryKey()(p, 'sensorId');
  return Reading;
}

function hourlyAggregate(source: Ctor): Ctor {
  class ReadingHourly {}
  const p = ReadingHourly.prototype;
  ContinuousAggregate({
    name: 'readings_hourly',
    source: source as never,
    bucket: '1 hour',
    refresh: { startOffset: '1 month', endOffset: '1 hour', scheduleInterval: '30 minutes' },
  })(ReadingHourly);
  BucketColumn()(p, 'bucket');
  GroupColumn()(p, 'sensorId');
  AggregateColumn({ fn: 'avg', column: 'value' })(p, 'avgValue');
  return ReadingHourly;
}

const TS_FIRST = 1700000000000;
const TS_SECOND = 1700000001000;

describe.skipIf(!IMAGE)('M4.5 composed migration — live', () => {
  let container: StartedTestContainer;
  let admin: DataSource;
  let dir: string;
  let databases = 0;
  const open: DataSource[] = [];

  const connect = async (
    database: string,
    entities: readonly Ctor[] = [],
    migrations: readonly (new () => MigrationInterface)[] = [],
  ): Promise<DataSource> => {
    const ds = new DataSource({
      type: 'postgres',
      host: container.getHost(),
      port: container.getMappedPort(5432),
      username: 'postgres',
      password: 'test',
      database,
      entities: entities as unknown as MixedList<() => void>,
      migrations: migrations as unknown as MixedList<() => void>,
      synchronize: false,
    });
    await ds.initialize();
    open.push(ds);
    return ds;
  };

  /** Each scenario gets its own database, so "fresh" means fresh. */
  const freshDatabase = async (): Promise<string> => {
    const name = `compose_${++databases}`;
    // template0: the image installs the extension into template1, whose background worker can hold
    // a connection and make CREATE DATABASE fail.
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
    const ds = await connect(name);
    await ds.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
    // These tests are about schema, not jobs. `up` schedules policy jobs that start immediately, and
    // a `DROP TABLE` in `down` milliseconds later can deadlock with one on TimescaleDB's catalog.
    // Postgres rolls the migration back, so it is safe to retry, but it made this suite flaky.
    await ds.query('SELECT _timescaledb_functions.stop_background_workers()');
    return name;
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'composed-migration-'));
    container = await new GenericContainer(IMAGE as string)
      .withEnvironment({ POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start();
    admin = await connect('test');
    open.length = 0; // outlives every test; closed in afterAll
  }, 300_000);

  afterEach(async () => {
    await Promise.all(open.splice(0).map((ds) => ds.destroy()));
  });

  afterAll(async () => {
    // Independent: a failed disconnect must not leave the container or the temp files behind.
    try {
      await admin?.destroy();
    } finally {
      try {
        await container?.stop();
      } finally {
        if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  /** First deploy: the database has none of this yet, so the TimescaleDB half is desired state. */
  const composeInitial = async (
    ds: DataSource,
    continuousAggregates: readonly Ctor[] = [],
  ): Promise<ComposedMigration> =>
    composeMigration(
      await readTypeormDiff(ds),
      generateTimescaleMigration(ds, {
        name: 'Initial',
        timestamp: TS_FIRST,
        continuousAggregates,
        existing: await introspect(ds),
      }),
      timescaleOwnedObjects(compileDesiredState(ds, { continuousAggregates })),
    );

  /** Later deploys: both halves are diffs against the live database. */
  const composeNext = async (
    ds: DataSource,
    continuousAggregates: readonly Ctor[] = [],
    knownAutoIndexes?: readonly string[],
  ): Promise<ComposedMigration> => {
    const { plan } = await pushSchema(ds, { continuousAggregates });
    return composeMigration(
      await readTypeormDiff(ds),
      planToMigration(plan, { name: 'Next', timestamp: TS_SECOND }),
      timescaleOwnedObjects(await introspect(ds), {
        ...(knownAutoIndexes !== undefined && {
          catalogAutoIndexes: new Map([['public.readings', knownAutoIndexes]]),
        }),
      }),
    );
  };

  /** Render the `.ts` artifact, compile it, and load the class a user's project would load. */
  const loadRendered = async (
    migration: ComposedMigration,
  ): Promise<new () => MigrationInterface> => {
    const { outputText, diagnostics } = ts.transpileModule(renderComposedMigration(migration), {
      reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    expect(diagnostics).toEqual([]);
    const file = join(mkdtempSync(join(dir, 'm-')), `${migration.name}.mjs`);
    writeFileSync(file, outputText);
    const loaded = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as Record<
      string,
      new () => MigrationInterface
    >;
    return loaded[migration.name]!;
  };

  /** `transpileModule` erases types unchecked, so check the artifact against the installed TypeORM. */
  const typeErrors = (migration: ComposedMigration): string[] => {
    const file = join(mkdtempSync(join(dir, 't-')), `${migration.name}.ts`);
    writeFileSync(file, renderComposedMigration(migration));
    const typeorm = join(dirname(createRequire(import.meta.url).resolve('typeorm')), 'index.d.ts');
    const program = ts.createProgram([file], {
      noEmit: true,
      strict: true,
      skipLibCheck: true,
      types: [],
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      paths: { typeorm: [typeorm] },
    });
    return ts
      .getPreEmitDiagnostics(program, program.getSourceFile(file))
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  };

  const psql = async (database: string, sql: string): Promise<void> => {
    const target = `/tmp/${database}.sql`;
    await container.copyContentToContainer([{ content: sql, target, mode: 0o644 }]);
    const { exitCode, output } = await container.exec(
      ['psql', '-h', 'localhost', '-U', 'postgres', '-d', database]
        .concat(['-v', 'ON_ERROR_STOP=1'])
        .concat(['-f', target]),
      { env: { PGPASSWORD: 'test' } },
    );
    expect(exitCode, output).toBe(0);
  };

  /**
   * Non-primary indexes on a table, by name, from the catalog. The OID is part of the value so that
   * dropping and recreating an identical index does not read as keeping it.
   */
  const indexes = async (
    ds: DataSource,
    table = 'readings',
    schema = 'public',
  ): Promise<Map<string, string>> => {
    const rows: Array<{ name: string; def: string }> = await ds.query(
      `SELECT c.relname AS name, i.indexrelid || ' ' || pg_get_indexdef(i.indexrelid) AS def
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = $1 AND t.relname = $2 AND NOT i.indisprimary AND i.indisvalid
        ORDER BY 1`,
      [schema, table],
    );
    return new Map(rows.map((r) => [r.name, r.def]));
  };

  /** The time index on every chunk, by chunk. A chunk without a valid one maps to `null`. */
  const chunkTimeIndexes = async (ds: DataSource): Promise<Map<string, string | null>> => {
    const rows: Array<{ chunk: string; def: string | null }> = await ds.query(
      `SELECT c.chunk_name AS chunk, (
         SELECT i.indexrelid || ' ' || pg_get_indexdef(i.indexrelid) FROM pg_index i
          WHERE i.indrelid = format('%I.%I', c.chunk_schema, c.chunk_name)::regclass
            AND i.indisvalid AND NOT i.indisprimary
            AND pg_get_indexdef(i.indexrelid) LIKE '%USING btree ("time" DESC)') AS def
         FROM timescaledb_information.chunks c WHERE c.hypertable_name = 'readings' ORDER BY 1`,
    );
    return new Map(rows.map((r) => [r.chunk, r.def]));
  };

  const relationExists = async (ds: DataSource, name: string): Promise<boolean> => {
    const rows: Array<{ found: boolean }> = await ds.query(
      'SELECT to_regclass($1) IS NOT NULL AS found',
      [name],
    );
    return rows[0]!.found;
  };

  const columns = async (ds: DataSource): Promise<string[]> => {
    const rows: Array<{ name: string }> = await ds.query(
      `SELECT column_name AS name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'readings'`,
    );
    return rows.map((r) => r.name);
  };

  const hypertables = async (ds: DataSource): Promise<string[]> =>
    (await introspect(ds)).hypertables.map((h) => h.table);

  /** Two days of rows, so real chunks exist and carry their own copies of the index. */
  const insertRows = async (ds: DataSource): Promise<void> => {
    await ds.query(
      `INSERT INTO readings ("time", sensor_id, value)
       SELECT now() - (g || ' hours')::interval, 's' || (g % 3), g FROM generate_series(1, 48) g`,
    );
  };

  const rowCount = async (ds: DataSource): Promise<number> => {
    const rows: Array<{ n: number }> = await ds.query('SELECT count(*)::int AS n FROM readings');
    return rows[0]!.n;
  };

  /** Matches the drop by verb and target, not by how a given TypeORM version formats it. */
  const DROPS_TIME_INDEX = /^\s*DROP\s+INDEX\b.*\breadings_time_idx\b/i;

  const sqlOf = (statements: readonly { readonly sql: string }[]): string[] =>
    statements.map((s) => s.sql);

  it('creates AND converts the table in one migration, then keeps the time index through the next', async () => {
    const db = await freshDatabase();
    const v1 = readingEntity();
    const cagg1 = hourlyAggregate(v1);

    // ── first deploy ──────────────────────────────────────────────────────────────────────────
    const initial = await composeInitial(await connect(db, [v1]), [cagg1]);
    expect(typeErrors(initial)).toEqual([]);
    const Initial = await loadRendered(initial);
    const first = await connect(db, [v1], [Initial]);
    // No transaction option: this is TypeORM's default ('all'), which is what a user gets.
    expect((await first.runMigrations()).map((m) => m.name)).toEqual([`Initial${TS_FIRST}`]);

    expect(await hypertables(first)).toEqual(['public.readings']);
    expect((await introspect(first)).continuousAggregates.map((c) => c.viewName)).toEqual([
      'public.readings_hourly',
    ]);
    const timeIndex = (await indexes(first)).get('readings_time_idx');
    expect(timeIndex).toContain('("time" DESC)');

    await insertRows(first);
    const chunkIndexes = await chunkTimeIndexes(first);
    expect(chunkIndexes.size).toBeGreaterThan(1);
    expect([...chunkIndexes.values()]).not.toContain(null);

    // ── second deploy ─────────────────────────────────────────────────────────────────────────
    const v2 = readingEntity({ evolved: true });
    const cagg2 = hourlyAggregate(v2);
    const second = await connect(db, [v2]);

    // The hazard, read from the real engine. If a TypeORM release stops proposing this, the
    // survival assertion below would pass for free — so pin the premise as well as the outcome.
    const proposed = sqlOf((await readTypeormDiff(second)).up);
    expect(proposed.filter((s) => DROPS_TIME_INDEX.test(s))).toHaveLength(1);

    const next = await composeNext(second, [cagg2]);
    expect(next.filtered.map((f) => f.side).sort()).toEqual(['down', 'up']);
    expect(typeErrors(next)).toEqual([]);
    const Next = await loadRendered(next);
    const migrated = await connect(db, [v2], [Initial, Next]);
    expect((await migrated.runMigrations()).map((m) => m.name)).toEqual([`Next${TS_SECOND}`]);

    const after = await indexes(migrated);
    expect(after.get('readings_time_idx')).toBe(timeIndex); // ← the milestone
    expect(after.has('readings_note_user_idx')).toBe(true); // the user's own index is untouched
    expect(await columns(migrated)).toContain('note');
    expect(await rowCount(migrated)).toBe(48);

    // The root index can exist while chunks lost their copies, and the chunks are what queries use.
    expect(await chunkTimeIndexes(migrated)).toEqual(chunkIndexes);

    // ── fixed point ───────────────────────────────────────────────────────────────────────────
    // Nothing is left to do, and the drop is proposed — and removed — all over again.
    const settled = await composeNext(migrated, [cagg2]);
    expect(settled.up).toEqual([]);
    expect(settled.down).toEqual([]);
    // An unresolved difference can surface as an advisory with no step, which composing discards.
    const { plan } = await pushSchema(migrated, { continuousAggregates: [cagg2] });
    expect((plan.advisories ?? []).filter((a) => a.kind !== 'not-compared')).toEqual([]);
    expect(settled.filtered.some((f) => DROPS_TIME_INDEX.test(f.statement.sql))).toBe(true);

    // ── and back down ─────────────────────────────────────────────────────────────────────────
    await migrated.undoLastMigration();
    expect((await indexes(migrated)).get('readings_time_idx')).toBe(timeIndex);
    expect(await chunkTimeIndexes(migrated)).toEqual(chunkIndexes);
    expect((await indexes(migrated)).has('readings_note_user_idx')).toBe(false);
    expect(await columns(migrated)).not.toContain('note');
    expect(await rowCount(migrated)).toBe(48);

    await migrated.undoLastMigration();
    expect(await relationExists(migrated, 'public.readings')).toBe(false);
    expect(await relationExists(migrated, 'public.readings_hourly')).toBe(false);
  }, 180_000);

  it('CONTROL: an unfiltered TypeORM diff does destroy the time index', async () => {
    const db = await freshDatabase();
    const entity = readingEntity();
    const Initial = await loadRendered(await composeInitial(await connect(db, [entity])));
    const ds = await connect(db, [entity], [Initial]);
    await ds.runMigrations();
    expect((await indexes(ds)).has('readings_time_idx')).toBe(true);

    for (const { sql } of (await readTypeormDiff(ds)).up) await ds.query(sql);

    expect((await indexes(ds)).has('readings_time_idx')).toBe(false);
  }, 120_000);

  it('applies and reverts as .sql through psql', async () => {
    const db = await freshDatabase();
    const ds = await connect(db, [readingEntity()]);
    const initial = await composeInitial(ds);
    await psql(db, renderComposedMigrationSql(initial));
    expect(await hypertables(ds)).toEqual(['public.readings']);
    const timeIndex = (await indexes(ds)).get('readings_time_idx');
    expect(timeIndex).toBeDefined();

    const next = await composeNext(await connect(db, [readingEntity({ evolved: true })]));
    await psql(db, renderComposedMigrationSql(next));
    expect((await indexes(ds)).get('readings_time_idx')).toBe(timeIndex);
    expect(await columns(ds)).toContain('note');
    expect((await indexes(ds)).has('readings_note_user_idx')).toBe(true);

    await psql(db, renderComposedMigrationSql(next, { section: 'down' }));
    expect((await indexes(ds)).get('readings_time_idx')).toBe(timeIndex);
    expect(await columns(ds)).not.toContain('note');
    expect((await indexes(ds)).has('readings_note_user_idx')).toBe(false);

    await psql(db, renderComposedMigrationSql(initial, { section: 'down' }));
    expect(await relationExists(ds, 'public.readings')).toBe(false);
  }, 120_000);

  /**
   * The filter RECONSTRUCTS the auto index's name; nothing but a live server can say whether the
   * reconstruction is right, and a wrong name fails open — the drop matches nothing and survives.
   */
  it.each<{ shape: string; options: ReadingOptions }>([
    { shape: 'a space partition', options: { space: true } },
    { shape: 'a mixed-case table and column', options: { table: 'Readings', timeColumn: 'At' } },
    { shape: 'a non-public schema', options: { schema: 'analytics' } },
    {
      shape: 'names past the 63-byte identifier limit',
      options: {
        table: 'sensor_readings_from_the_northern_field_station_array',
        timeColumn: 'observed_at_utc_timestamp_value',
      },
    },
  ])(
    'recognises the real auto index for $shape',
    async ({ options }) => {
      const db = await freshDatabase();
      const schema = options.schema ?? 'public';
      const entity = readingEntity(options);
      const ds = await connect(db, [entity]);
      // TypeORM's diff does not create schemas; that is the user's, with or without composing.
      if (options.schema !== undefined) await ds.query(`CREATE SCHEMA "${schema}"`);

      const Initial = await loadRendered(await composeInitial(ds));
      const migrated = await connect(db, [entity], [Initial]);
      await migrated.runMigrations();

      const actual = [...(await indexes(migrated, options.table, schema)).keys()];
      expect(actual).toHaveLength(1);
      const owned = timescaleOwnedObjects(await introspect(migrated));
      expect([...owned.autoIndexes]).toEqual([`${schema}.${actual[0]!}`]);

      const settled = await composeNext(migrated);
      expect(settled.up).toEqual([]);
      expect(settled.filtered.map((f) => f.side).sort()).toEqual(['down', 'up']);
    },
    120_000,
  );

  it("refuses a user's index that takes the auto index's name before the hypertable exists", async () => {
    const ds = await connect(await freshDatabase(), [
      readingEntity({ valueIndex: 'readings_time_idx' }),
    ]);
    await expect(composeInitial(ds)).rejects.toThrow(/has the name create_hypertable\(\) would/);
  }, 120_000);

  /**
   * The catalog names are load-bearing here. Reconstruction yields `readings_time_idx`, which is the
   * USER's index; the real auto index is `readings_time_idx1`, so without catalog names its drop
   * matches nothing, survives the filter and destroys it.
   *
   * This proves the filter acts correctly on the right names. It does NOT prove anything finds them:
   * the test knows which index is whose only because it made both. Finding them is
   * `readCatalogAutoIndexes`, whose regression runs through the public API in
   * `generate-composed.integration.test.ts` (#286).
   */
  it('given catalog names, keeps a renamed auto index and lets the user drop theirs', async () => {
    const db = await freshDatabase();
    // Brownfield: the user's index already held the name when the table was converted.
    const ds = await connect(db, [readingEntity({ valueIndex: 'readings_time_idx' })]);
    for (const { sql } of (await readTypeormDiff(ds)).up) await ds.query(sql);
    for (const sql of generateTimescaleMigration(ds).up) await ds.query(sql);
    const before = await indexes(ds);
    const auto = [...before.keys()].filter((name) => name !== 'readings_time_idx');
    expect(auto).toHaveLength(1);

    // The user stops declaring their index, so TypeORM proposes dropping BOTH. Only one is theirs.
    const evolved = await connect(db, [readingEntity({ evolved: true })]);
    const drops = sqlOf((await readTypeormDiff(evolved)).up).filter((s) => /^DROP INDEX/i.test(s));
    expect(drops).toHaveLength(2);

    const next = await composeNext(evolved, [], [`public.${auto[0]!}`]);
    const migrated = await connect(db, [], [await loadRendered(next)]);
    await migrated.runMigrations();

    const after = await indexes(migrated);
    expect(after.get(auto[0]!)).toBe(before.get(auto[0]!));
    expect(after.has('readings_time_idx')).toBe(false);
    expect(await columns(migrated)).toContain('note');
  }, 120_000);
});
