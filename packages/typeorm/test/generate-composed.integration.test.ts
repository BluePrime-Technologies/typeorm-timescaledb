import 'reflect-metadata';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { StartedTestContainer } from 'testcontainers';
import { refused } from './support/refusal.js';
import { psql as runPsql, resolveImage, startTimescale } from './support/timescale.js';
import {
  Check,
  Column,
  Exclusion,
  ViewColumn,
  ViewEntity,
  DataSource,
  Entity,
  Index,
  PrimaryColumn,
  Unique,
  type MigrationInterface,
  type MixedList,
} from 'typeorm';
// PUBLIC API ONLY. This file is the contract the package ships; anything it needs that is not
// exported from the package root is a gap in the API, not a reason to reach into src/migrations.
import {
  AggregateColumn,
  BucketColumn,
  ContinuousAggregate,
  GroupColumn,
  Hypertable,
  HypertablePrimaryKey,
  TimeColumn,
  TimescaleErrorCode,
  generateComposedMigration,
  generateTimescaleMigration,
  pushSchema,
  renderComposedMigration,
  renderComposedMigrationSql,
  type ComposedMigration,
} from '../src/index.js';

const IMAGE = resolveImage('any');

/**
 * M4.5 slice 4a (#288) — `generateComposedMigration` against a real TimescaleDB, through the public
 * API, rendered and executed the way a user would run it. Includes the #286 regression: the real
 * auto-index name is read from the catalog with NO option passed.
 */
type Ctor = abstract new (...args: never[]) => unknown;

interface ReadingOptions {
  /** One more column and an index the USER declares — the "second deploy". */
  readonly evolved?: boolean;
  /** Declare `@Index(name, ['value'])`. */
  readonly valueIndex?: string;
  /**
   * Declare a retention policy. Off by default since #324: adding a retention policy is
   * refuse-by-default (no policy = infinite retention), so a composed migration refuses it, and
   * these tests are about the TypeORM/TimescaleDB composition, not retention.
   */
  readonly dropAfter?: string;
  /** Explicit entity schema. */
  readonly schema?: string;
  /** Declare `readings_time_idx` — the auto index's own name — on `time`. */
  readonly timeIndex?: 'unique' | 'unsynchronized';
  /** Declare a composite `@Unique` constraint under this name. */
  readonly uniqueName?: string;
  /** Declare a single-column index on `time` under this (non-auto) name. */
  readonly ownTimeIndex?: string;
  /** Declare a `@Unique` constraint on `time` alone under this name. */
  readonly uniqueTime?: string;
  /** `@Entity({ synchronize: false })`: an externally managed table. */
  readonly external?: boolean;
  /** Table name (default `readings`). */
  readonly name?: string;
  /** `@Hypertable({ renamedFrom })`. */
  readonly renamedFrom?: string;
  /** Declare a `@Unique` on (sensorId, value): no time column, so incompatible with a hypertable. */
  readonly badUnique?: string;
  /** Add an `event_time` column and a `@Unique` on (eventTime, value) under this name. */
  readonly eventTimeUnique?: string;
  /** `@Exclusion('ex_readings', <expression>)`. */
  readonly exclusion?: string;
  /** Adds a text column `note` with this default. */
  readonly noteDefault?: string;
  /** Adds a nullable text column under this database name. */
  readonly oddColumn?: string;
  /** With `oddColumn`: a UNIQUE on that column alone. */
  readonly oddUnique?: boolean;
  /** Adds a text column `note` whose default is this raw SQL expression. */
  readonly noteDefaultSql?: string;
  /** Leave out the columnstore (compression). */
  readonly noColumnstore?: boolean;
  /** Type of the time column (default `timestamptz`). */
  readonly timeType?: 'timestamptz' | 'timestamp';
}

function readingEntity(options: ReadingOptions = {}): Ctor {
  class Reading {}
  const p = Reading.prototype;
  Entity({
    name: options.name ?? 'readings',
    ...(options.schema !== undefined && { schema: options.schema }),
    ...(options.external === true && { synchronize: false }),
  })(Reading);
  PrimaryColumn({ type: options.timeType ?? 'timestamptz', name: 'time' })(p, 'time');
  PrimaryColumn({ type: 'text', name: 'sensor_id' })(p, 'sensorId');
  Column({ type: 'double precision', nullable: true })(p, 'value');
  if (options.exclusion !== undefined) Exclusion('ex_readings', options.exclusion)(Reading);
  if (options.noteDefault !== undefined) {
    Column({ type: 'text', default: options.noteDefault })(p, 'note');
  }
  if (options.oddColumn !== undefined) {
    Column({ type: 'text', name: options.oddColumn, nullable: true })(p, 'odd');
    if (options.oddUnique === true) Unique('uq_readings_odd', ['odd'])(Reading);
  }
  if (options.noteDefaultSql !== undefined) {
    const expression = options.noteDefaultSql;
    Column({ type: 'text', default: () => expression })(p, 'note');
  }
  if (options.evolved === true) {
    Column({ type: 'text', nullable: true })(p, 'note');
    Index('readings_note_user_idx', ['note'])(Reading);
  }
  if (options.valueIndex !== undefined) Index(options.valueIndex, ['value'])(Reading);
  if (options.timeIndex === 'unique')
    Index('readings_time_idx', ['time'], { unique: true })(Reading);
  if (options.uniqueName !== undefined) Unique(options.uniqueName, ['time', 'value'])(Reading);
  if (options.ownTimeIndex !== undefined) Index(options.ownTimeIndex, ['time'])(Reading);
  if (options.uniqueTime !== undefined) Unique(options.uniqueTime, ['time'])(Reading);
  if (options.badUnique !== undefined) Unique(options.badUnique, ['sensorId', 'value'])(Reading);
  if (options.eventTimeUnique !== undefined) {
    Column({ type: 'timestamptz', name: 'event_time', nullable: true })(p, 'eventTime');
    Unique(options.eventTimeUnique, ['eventTime', 'value'])(Reading);
  }
  if (options.timeIndex === 'unsynchronized') {
    Index('readings_time_idx', { synchronize: false })(Reading);
  }
  Hypertable({
    chunkInterval: '1 day',
    ...(options.noColumnstore !== true && {
      columnstore: { segmentBy: ['sensorId'], compressAfter: '7 days' },
    }),
    ...(options.dropAfter !== undefined && { retention: { dropAfter: options.dropAfter } }),
    ...(options.renamedFrom !== undefined && { renamedFrom: options.renamedFrom }),
  })(Reading);
  TimeColumn()(p, 'time');
  HypertablePrimaryKey()(p, 'time');
  HypertablePrimaryKey()(p, 'sensorId');
  return Reading;
}

/** An ordinary (non-hypertable) table, optionally with a named constraint. */
function auditEntity(constraint?: {
  readonly kind: 'unique' | 'check' | 'exclusion';
  readonly name: string;
}): Ctor {
  class Audit {}
  const p = Audit.prototype;
  Entity({ name: 'audit' })(Audit);
  PrimaryColumn({ type: 'int', name: 'id' })(p, 'id');
  Column({ type: 'int', name: 'v' })(p, 'v');
  if (constraint?.kind === 'unique') Unique(constraint.name, ['v'])(Audit);
  if (constraint?.kind === 'check') Check(constraint.name, '"v" >= 0')(Audit);
  if (constraint?.kind === 'exclusion') {
    Exclusion(constraint.name, 'USING btree ("v" WITH =)')(Audit);
  }
  return Audit;
}

/** `readings` as a plain TypeORM table — before anyone added @Hypertable. */
function plainReadings(
  unique?: { readonly name: string; readonly columns: string[] },
  timeName = 'time',
): Ctor {
  class Reading {}
  const p = Reading.prototype;
  Entity({ name: 'readings' })(Reading);
  if (unique !== undefined) Unique(unique.name, unique.columns)(Reading);
  PrimaryColumn({ type: 'timestamptz', name: timeName })(p, 'time');
  PrimaryColumn({ type: 'text', name: 'sensor_id' })(p, 'sensorId');
  Column({ type: 'double precision', nullable: true })(p, 'value');
  return Reading;
}

function hourlyAggregate(source: Ctor, bucket = '1 hour'): Ctor {
  class ReadingHourly {}
  const p = ReadingHourly.prototype;
  ContinuousAggregate({
    name: 'readings_hourly',
    source: source as never,
    bucket,
    refresh: { startOffset: '1 month', endOffset: '1 hour', scheduleInterval: '30 minutes' },
  })(ReadingHourly);
  BucketColumn()(p, 'bucket');
  GroupColumn()(p, 'sensorId');
  AggregateColumn({ fn: 'avg', column: 'value' })(p, 'avgValue');
  return ReadingHourly;
}

const TS = 1700000000000;

describe.skipIf(!IMAGE)('generateComposedMigration — live (#288, #286)', () => {
  let container: StartedTestContainer;
  let admin: DataSource;
  let dir: string;
  let databases = 0;
  let stamp = TS;
  const open: DataSource[] = [];

  const connect = async (
    database: string,
    entities: readonly Ctor[] = [],
    migrations: readonly (new () => MigrationInterface)[] = [],
    schema?: string,
  ): Promise<DataSource> => {
    const ds = new DataSource({
      ...(schema !== undefined && { schema }),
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

  const freshDatabase = async (): Promise<string> => {
    const name = `gencomp_${++databases}`;
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
    const ds = await connect(name);
    await ds.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
    // Schema, not jobs: see compose.integration.test.ts for the deadlock this avoids.
    await ds.query('SELECT _timescaledb_functions.stop_background_workers()');
    return name;
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'generate-composed-'));
    container = await startTimescale(IMAGE as string);
    admin = await connect('test');
    open.length = 0;
  }, 300_000);

  afterEach(async () => {
    await Promise.all(open.splice(0).map((ds) => ds.destroy()));
  });

  afterAll(async () => {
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

  /** Generate through the public API with a unique, valid timestamp. */
  const generate = (
    ds: DataSource,
    extra: Parameters<typeof generateComposedMigration>[1] = {},
  ): Promise<ComposedMigration> =>
    generateComposedMigration(ds, { name: 'Composed', timestamp: ++stamp, ...extra });

  /** Render the `.ts` artifact, transpile it, and load the class a user's project would load. */
  const loadRendered = async (m: ComposedMigration): Promise<new () => MigrationInterface> => {
    const { outputText, diagnostics } = ts.transpileModule(renderComposedMigration(m), {
      reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    expect(diagnostics).toEqual([]);
    const file = join(mkdtempSync(join(dir, 'm-')), `${m.name}.mjs`);
    writeFileSync(file, outputText);
    const loaded = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as Record<
      string,
      new () => MigrationInterface
    >;
    return loaded[m.name]!;
  };

  /** Generate, render, and run one composed migration as a user would. */
  const deploy = async (
    db: string,
    entities: readonly Ctor[],
    caggs: readonly Ctor[] = [],
  ): Promise<ComposedMigration> => {
    const m = await generate(await connect(db, entities), { continuousAggregates: caggs });
    const runner = await connect(db, entities, [await loadRendered(m)]);
    await runner.runMigrations();
    return m;
  };

  const psql = async (database: string, sql: string): Promise<void> => {
    const { exitCode, output } = await runPsql(container, database, sql);
    expect(exitCode, output).toBe(0);
  };

  /** Non-primary index name → OID + definition, so a drop-and-recreate never reads as "kept". */
  const indexes = async (ds: DataSource): Promise<Map<string, string>> => {
    const rows: Array<{ name: string; def: string }> = await ds.query(
      `SELECT c.relname AS name, i.indexrelid || ' ' || pg_get_indexdef(i.indexrelid) AS def
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public' AND t.relname = 'readings' AND NOT i.indisprimary
        ORDER BY 1`,
    );
    return new Map(rows.map((r) => [r.name, r.def]));
  };

  const isHypertable = async (ds: DataSource): Promise<boolean> =>
    (
      await ds.query(
        `SELECT 1 FROM timescaledb_information.hypertables
          WHERE hypertable_schema = 'public' AND hypertable_name = 'readings'`,
      )
    ).length === 1;

  it('first deploy, unchanged redeploy, then a delta that keeps the time index', async () => {
    const db = await freshDatabase();
    const v1 = readingEntity();
    const cagg = hourlyAggregate(v1);

    // ── first deploy: one migration creates the table AND converts it ──────────────────────
    const initial = await deploy(db, [v1], [cagg]);
    expect(initial.filtered).toEqual([]);
    expect(initial.advisories).toBeUndefined();
    const createTable = initial.up.findIndex((s) => /^CREATE TABLE "readings"/.test(s.sql));
    const convert = initial.up.findIndex((s) => /create_hypertable/.test(s.sql));
    expect(createTable).toBeGreaterThanOrEqual(0);
    expect(convert).toBeGreaterThan(createTable);

    const after1 = await connect(db, [v1]);
    expect(await isHypertable(after1)).toBe(true);
    const before = await indexes(after1);
    expect([...before.keys()]).toEqual(['readings_time_idx']);

    // ── unchanged: nothing to do in EITHER half ─────────────────────────────────────────────
    const again = await generate(after1, { continuousAggregates: [cagg] });
    expect(again.up).toEqual([]);
    expect(again.down).toEqual([]);
    // TypeORM proposes dropping the auto index on every run; that is the statement removed.
    expect(again.filtered.map((f) => f.statement.sql)).toEqual(
      expect.arrayContaining([expect.stringMatching(/DROP INDEX "public"\."readings_time_idx"/)]),
    );

    // ── delta: only the change, and the time index survives ────────────────────────────────
    const v2 = readingEntity({ evolved: true });
    const next = await deploy(db, [v2], [hourlyAggregate(v2)]);
    expect(next.up.some((s) => /create_hypertable/.test(s.sql))).toBe(false);
    expect(next.up.some((s) => /ADD "note"/.test(s.sql))).toBe(true);
    const after2 = await indexes(await connect(db, [v2]));
    expect(after2.get('readings_time_idx')).toBe(before.get('readings_time_idx'));
    expect(after2.has('readings_note_user_idx')).toBe(true);

    // ── rollback of the delta: TypeORM's change is undone, the time index is untouched ─────
    const undo = await connect(db, [v2], [await loadRendered(next)]);
    await undo.undoLastMigration();
    const rolled = await indexes(undo);
    expect(rolled.get('readings_time_idx')).toBe(before.get('readings_time_idx'));
    expect(rolled.has('readings_note_user_idx')).toBe(false);
    expect(
      await undo.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'readings' AND column_name = 'note'`,
      ),
    ).toEqual([]);
  }, 180_000);

  it('the .sql artifact composes and runs through psql', async () => {
    const db = await freshDatabase();
    const m = await generate(await connect(db, [readingEntity()]), { continuousAggregates: [] });
    await psql(db, renderComposedMigrationSql(m));
    const ds = await connect(db, [readingEntity()]);
    expect(await isHypertable(ds)).toBe(true);
    expect([...(await indexes(ds)).keys()]).toEqual(['readings_time_idx']);
  }, 180_000);

  /**
   * #286. The user's index already held `readings_time_idx` when the table was converted, so
   * Postgres named TimescaleDB's `readings_time_idx1`. When the user stops declaring theirs,
   * TypeORM proposes dropping BOTH. Reconstruction would protect the wrong one; the catalog read
   * must protect the real one — with no option passed.
   */
  it('#286 — protects the collided auto index read from the catalog, with no option', async () => {
    const db = await freshDatabase();
    const brownfield = await connect(db, [readingEntity({ valueIndex: 'readings_time_idx' })]);
    // Built the pre-composition way: TypeORM's DDL, then the TimescaleDB layer.
    await brownfield.synchronize();
    for (const sql of generateTimescaleMigration(brownfield).up) await brownfield.query(sql);
    const before = await indexes(brownfield);
    expect(before.has('readings_time_idx1')).toBe(true);

    const evolved = readingEntity({ evolved: true });
    const m = await deploy(db, [evolved]);
    // Both halves of TypeORM's proposal are removed: the drop, and the down that would recreate it.
    expect(m.filtered.map((f) => [f.side, f.statement.sql])).toEqual([
      ['up', expect.stringMatching(/^DROP INDEX "public"\."readings_time_idx1"$/)],
      ['down', expect.stringMatching(/^CREATE INDEX "readings_time_idx1"/)],
    ]);
    expect(m.up.map((s) => s.sql)).toEqual(
      expect.arrayContaining([expect.stringMatching(/DROP INDEX "public"\."readings_time_idx"$/)]),
    );

    const after = await indexes(await connect(db, [evolved]));
    expect(after.get('readings_time_idx1')).toBe(before.get('readings_time_idx1'));
    expect(after.has('readings_time_idx')).toBe(false);

    // Rollback restores the user's index and still never touches TimescaleDB's.
    const undo = await connect(db, [evolved], [await loadRendered(m)]);
    await undo.undoLastMigration();
    const rolled = await indexes(undo);
    expect(rolled.get('readings_time_idx1')).toBe(before.get('readings_time_idx1'));
    expect(rolled.get('readings_time_idx')).toMatch(/\("value"\)|\(value\)/);
  }, 180_000);

  it("refuses when an entity declares the auto index's name and TypeORM's diff changes it", async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    // Other columns, and same columns but UNIQUE: TypeORM replaces both, dropping the time index.
    for (const entity of [
      readingEntity({ valueIndex: 'readings_time_idx' }),
      readingEntity({ timeIndex: 'unique' }),
    ]) {
      const ds = await connect(db, [entity]);
      await expect(generate(ds, { continuousAggregates: [] })).rejects.toMatchObject(
        refused('declared-auto-index-touched', {
          statements: expect.arrayContaining([
            expect.stringMatching(/^DROP INDEX "public"\."readings_time_idx"/),
          ]),
        }),
      );
    }
  }, 180_000);

  it("refuses a @Unique constraint that would take the protected auto index's name", async () => {
    // `@Unique` lives in metadata.uniques and becomes ALTER TABLE ... ADD CONSTRAINT, whose backing
    // index needs a name the kept time index still holds: the migration would fail on apply.
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    const ds = await connect(db, [readingEntity({ uniqueName: 'readings_time_idx' })]);
    await expect(generate(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('constraint-takes-index-name', { constraint: 'public.readings_time_idx' }),
    );
  }, 180_000);

  it('targets the search schema for a schema-less entity — both halves agree (#289)', async () => {
    // TypeORM creates a schema-less entity in the connection's search schema. Desired state used
    // to assume `public`, so the two halves disagreed and this case had to be refused. Now the
    // TimescaleDB half targets the same schema: deploy, then nothing is left to generate.
    const db = await freshDatabase();
    const setup = await connect(db);
    await setup.query('CREATE SCHEMA analytics');
    await setup.query(`ALTER DATABASE ${db} SET search_path = analytics, public`);
    await deploy(db, [readingEntity()]);

    const check = await connect(db);
    const rows = (await check.query(
      `SELECT hypertable_schema FROM timescaledb_information.hypertables WHERE hypertable_name = 'readings'`,
    )) as { hypertable_schema: string }[];
    expect(rows).toEqual([{ hypertable_schema: 'analytics' }]);
    const strays = (await check.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'readings'`,
    )) as unknown[];
    expect(strays).toEqual([]);

    // Converged: `check`'s view of the world sees no drift on the analytics table.
    const again = await generate(await connect(db, [readingEntity()]), {
      continuousAggregates: [],
    });
    expect(again.up).toEqual([]);
  }, 180_000);

  it('a migration generated for a non-public search schema refuses to run under another (#289)', async () => {
    // TypeORM's half uses unqualified names (it omits the schema that equals the search schema),
    // the TimescaleDB half is qualified. Under a different search_path the two would split across
    // schemas, so the migration pins itself to the schema it was generated for.
    const db = await freshDatabase();
    const setup = await connect(db);
    await setup.query('CREATE SCHEMA analytics');
    await setup.query(`ALTER DATABASE ${db} SET search_path = analytics, public`);
    const m = await generate(await connect(db, [readingEntity()]), { continuousAggregates: [] });
    expect(m.up[0]?.sql).toMatch(
      /^DO \$tsdb_schema_guard\$[\s\S]*current_schema\(\)[\s\S]*'analytics'/,
    );
    expect(m.down[0]?.sql).toMatch(/^DO \$tsdb_schema_guard\$/);

    await setup.query(`ALTER DATABASE ${db} SET search_path = public`);
    const runner = await connect(db, [readingEntity()], [await loadRendered(m)]);
    await expect(runner.runMigrations()).rejects.toThrow(
      /generated for search schema analytics[\s\S]*running with search schema public/,
    );
    // Refused before anything ran: no table in either schema.
    const tables = (await runner.query(
      `SELECT table_schema FROM information_schema.tables WHERE table_name = 'readings'`,
    )) as unknown[];
    expect(tables).toEqual([]);
  }, 180_000);

  it('a public search schema gets no guard — output unchanged from earlier releases', async () => {
    const db = await freshDatabase();
    const m = await generate(await connect(db, [readingEntity()]), { continuousAggregates: [] });
    expect(m.up.length).toBeGreaterThan(0);
    expect([...m.up, ...m.down].some((s) => s.sql.includes('tsdb_schema_guard'))).toBe(false);
  }, 180_000);

  it('refuses a defaultSchema override that disagrees with the connection search schema', async () => {
    // TypeORM's half is unqualified relative to the REAL search schema (analytics); honouring an
    // override of `public` would guard `public` and convert `public.readings` while TypeORM's
    // ALTERs touched `analytics.readings`.
    const db = await freshDatabase();
    const setup = await connect(db);
    await setup.query('CREATE SCHEMA analytics');
    await setup.query(`ALTER DATABASE ${db} SET search_path = analytics, public`);
    const ds = await connect(db, [readingEntity()]);
    await expect(
      generate(ds, { continuousAggregates: [], defaultSchema: 'public' }),
    ).rejects.toMatchObject({
      code: TimescaleErrorCode.INVALID_ARGUMENT,
      context: { defaultSchema: 'public', searchSchema: 'analytics' },
    });
    // agreeing with it is fine (and still guarded)
    const m = await generate(ds, { continuousAggregates: [], defaultSchema: 'analytics' });
    expect(m.up[0]?.sql).toMatch(/^DO \$tsdb_schema_guard\$[\s\S]*'analytics'/);
  }, 180_000);

  it('refuses a connection whose search_path names no existing schema (NULL current_schema)', async () => {
    const db = await freshDatabase();
    const setup = await connect(db);
    await setup.query(`ALTER DATABASE ${db} SET search_path = nowhere_at_all`);
    const ds = await connect(db, [readingEntity()]);
    expect((ds.driver as unknown as { searchSchema: unknown }).searchSchema).toBeNull();
    await expect(generate(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('no-usable-search-schema'),
    );
  }, 180_000);

  it("refuses when the auto index changes between the catalog read and TypeORM's diff", async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    const ds = await connect(db, [readingEntity()]);
    // Another session renames the auto index exactly between the two reads.
    const driver = ds.driver as unknown as {
      createSchemaBuilder: () => { log: () => Promise<unknown> };
    };
    const original = driver.createSchemaBuilder.bind(driver);
    driver.createSchemaBuilder = () => {
      const builder = original();
      const log = builder.log.bind(builder);
      builder.log = async () => {
        await ds.query('ALTER INDEX readings_time_idx RENAME TO readings_time_moved');
        return log();
      };
      return builder;
    };
    await expect(generate(ds, { continuousAggregates: [] })).rejects.toMatchObject({
      code: TimescaleErrorCode.CONCURRENT_SCHEMA_CHANGE,
      context: { guard: 'auto-indexes-unchanged' },
    });
  }, 180_000);

  it("refuses an inline UNIQUE constraint in a new table that takes the auto index's name", async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    const ds = await connect(db, [
      readingEntity(),
      auditEntity({ kind: 'unique', name: 'readings_time_idx' }),
    ]);
    await expect(generate(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('constraint-takes-index-name', {
        constraint: 'public.readings_time_idx',
        statement: expect.stringMatching(/^CREATE TABLE "audit"/),
      }),
    );
  }, 180_000);

  it('allows a same-named CHECK constraint, which creates no index', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity(), auditEntity()]);
    const entities = [readingEntity(), auditEntity({ kind: 'check', name: 'readings_time_idx' })];
    const m = await deploy(db, entities);
    expect(m.up.some((x) => /ADD CONSTRAINT "readings_time_idx" CHECK/.test(x.sql))).toBe(true);
    expect([...(await indexes(await connect(db, entities))).keys()]).toEqual(['readings_time_idx']);
  }, 180_000);

  /**
   * Converting a table that already exists: its index named like the auto index is the USER's,
   * because no create_hypertable() has run yet. Reconstruction protected it from TypeORM's DROP,
   * create_hypertable() then skipped its own index, and the next run proposed the drop again.
   */
  it("converts an existing table without protecting the user's same-named index", async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query('CREATE INDEX readings_time_idx ON readings (time)'); // ASC, the user's

    const m = await deploy(db, [readingEntity()]);
    // The inverse that would recreate the user's index under the auto index's name is removed.
    expect(m.filtered.map((f) => [f.side, f.statement.sql])).toEqual([
      ['down', expect.stringMatching(/^CREATE INDEX "readings_time_idx" ON "readings"/)],
    ]);
    const after = await connect(db, [readingEntity()]);
    expect(await isHypertable(after)).toBe(true);
    // TypeORM dropped the user's ASC index first, so create_hypertable() made its own DESC one.
    expect([...(await indexes(after)).entries()]).toEqual([
      ['readings_time_idx', expect.stringMatching(/\("time" DESC\)|\(time DESC\)/)],
    ]);
    // Converged: the next run has nothing to do.
    const next = await generate(after, { continuousAggregates: [] });
    expect(next.up).toEqual([]);

    // Rollback succeeds: the table stays a hypertable (conversions are not undone) with its index.
    const undo = await connect(db, [readingEntity()], [await loadRendered(m)]);
    await undo.undoLastMigration();
    expect(await isHypertable(undo)).toBe(true);
    expect([...(await indexes(undo)).keys()]).toEqual(['readings_time_idx']);
  }, 180_000);

  it('keeps the inverse when a replacement time index makes create_hypertable() skip its own', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query('CREATE INDEX readings_time_idx ON readings (time)');

    const entity = readingEntity({ ownTimeIndex: 'idx_readings_timestamp' });
    const m = await deploy(db, [entity]);
    expect(m.filtered).toEqual([]);
    const after = await connect(db, [entity]);
    // TypeORM's replacement exists before the conversion, so TimescaleDB made no index of its own.
    expect([...(await indexes(after)).keys()]).toEqual(['idx_readings_timestamp']);

    const undo = await connect(db, [entity], [await loadRendered(m)]);
    await undo.undoLastMigration();
    // The user's original index is back; the replacement is gone.
    expect([...(await indexes(undo)).keys()]).toEqual(['readings_time_idx']);
  }, 180_000);

  it('strict mode refuses the conversion rollback collision instead of removing the inverse', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query('CREATE INDEX readings_time_idx ON readings (time)');
    await expect(
      generate(await connect(db, [readingEntity()]), { mode: 'strict', continuousAggregates: [] }),
    ).rejects.toMatchObject(refused('down-collision', { cause: 'strict' }));
  }, 180_000);

  /**
   * #298 (Codex #10): the rollback filter removed ANY down `CREATE INDEX` holding the auto index's
   * name. That is only lossless when the index is what create_hypertable() leaves there anyway — a
   * plain b-tree on the time column alone. Anything else vanished on rollback with no equivalent
   * left behind, reported as if it were the harmless case.
   */
  it('refuses, instead of removing, a rollback index that is not equivalent to the time index', async () => {
    for (const userIndex of [
      'CREATE INDEX readings_time_idx ON readings (value)', // other columns
      'CREATE INDEX readings_time_idx ON readings (time) WHERE value > 0', // partial
      'CREATE INDEX readings_time_idx ON readings USING brin (time)', // not a b-tree
      'CREATE INDEX readings_time_idx ON readings (time) INCLUDE (value)', // covering
      // TypeORM's index metadata drops the expression column, so its rebuilt inverse reads as a
      // plain `(time)` index; only the catalog shows otherwise.
      'CREATE INDEX readings_time_idx ON readings (time, (value + 1))', // mixed expression
      // A non-default operator class: same column, different sort semantics. TypeORM's rebuilt
      // inverse drops the operator class too.
      'CREATE OPERATOR CLASS p2_ts_ops FOR TYPE timestamptz USING btree AS ' +
        'OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >, ' +
        'FUNCTION 1 timestamptz_cmp(timestamptz, timestamptz); ' +
        'CREATE INDEX readings_time_idx ON readings (time p2_ts_ops)',
    ]) {
      const db = await freshDatabase();
      const plain = await connect(db, [plainReadings()]);
      await plain.synchronize();
      await plain.query(userIndex);
      await expect(
        generate(await connect(db, [readingEntity()]), { continuousAggregates: [] }),
        userIndex,
      ).rejects.toMatchObject(refused('down-collision', { cause: 'not-equivalent' }));
    }
  }, 300_000);

  it('still removes the inverse of an equivalent DESC time-only b-tree', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query(
      'CREATE INDEX readings_time_idx ON readings USING btree (time DESC NULLS LAST)',
    );
    const m = await generate(await connect(db, [readingEntity()]), { continuousAggregates: [] });
    expect(m.filtered.map((f) => f.side)).toEqual(['down']);
  }, 180_000);

  it('is not misled by DDL inside a dollar-quoted or commented default', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query('CREATE INDEX readings_time_idx ON readings (time)');
    // Read as DDL, the default would look like a UNIQUE (time) key that makes
    // create_hypertable() skip its index, hiding the rollback collision.
    for (const noteDefaultSql of [
      '$$CONSTRAINT sample UNIQUE (time)$$',
      '$é$CONSTRAINT sample UNIQUE (time)$é$',
      'NULL /* CONSTRAINT sample UNIQUE (time) */',
    ]) {
      const entity = readingEntity({ noteDefaultSql });
      await expect(
        generate(await connect(db, [entity]), { mode: 'strict', continuousAggregates: [] }),
      ).rejects.toMatchObject(refused('down-collision', { cause: 'strict' }));
    }
  }, 180_000);

  it('is not misled by DDL inside a quoted column name', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query('CREATE INDEX readings_time_idx ON readings (time)');
    const entity = readingEntity({ oddColumn: 'CONSTRAINT sample UNIQUE (time)' });
    await expect(
      generate(await connect(db, [entity]), { mode: 'strict', continuousAggregates: [] }),
    ).rejects.toMatchObject(refused('down-collision', { cause: 'strict' }));
  }, 180_000);

  /** An ordinary `readings` with a `UNIQUE (time)` constraint and the user's `readings_time_idx`. */
  const plainWithUniqueTime = async (db: string): Promise<void> => {
    const plain = await connect(db, [
      plainReadings({ name: 'uq_readings_time', columns: ['time'] }),
    ]);
    await plain.synchronize();
    await plain.query('CREATE INDEX readings_time_idx ON readings (time)');
  };

  it('counts a dropped UNIQUE (time) constraint as gone when converting', async () => {
    const db = await freshDatabase();
    await plainWithUniqueTime(db);

    // The entity drops both the constraint and the user's index, so create_hypertable() WILL
    // create readings_time_idx: the inverse that recreates the user's index must go.
    const m = await deploy(db, [readingEntity()]);
    expect(m.up.some((x) => /DROP CONSTRAINT "uq_readings_time"/.test(x.sql))).toBe(true);
    expect(m.filtered.map((f) => [f.side, f.statement.sql])).toEqual([
      ['down', expect.stringMatching(/^CREATE INDEX "readings_time_idx" ON "readings"/)],
    ]);
    const after = await connect(db, [readingEntity()]);
    expect([...(await indexes(after)).keys()]).toEqual(['readings_time_idx']);

    const undo = await connect(db, [readingEntity()], [await loadRendered(m)]);
    await undo.undoLastMigration();
    expect(await isHypertable(undo)).toBe(true);
    expect([...(await indexes(undo)).keys()].sort()).toEqual([
      'readings_time_idx',
      'uq_readings_time',
    ]);
  }, 180_000);

  it('strict mode refuses the dropped-constraint conversion collision', async () => {
    const db = await freshDatabase();
    await plainWithUniqueTime(db);
    await expect(
      generate(await connect(db, [readingEntity()]), { mode: 'strict', continuousAggregates: [] }),
    ).rejects.toMatchObject(refused('down-collision', { cause: 'strict' }));
  }, 180_000);

  it('keeps the inverse when a new UNIQUE (time) constraint makes create_hypertable() skip', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query('CREATE INDEX readings_time_idx ON readings (time)');

    const entity = readingEntity({ uniqueTime: 'uq_readings_time' });
    const m = await deploy(db, [entity]);
    expect(m.filtered).toEqual([]);
    const after = await connect(db, [entity]);
    // TypeORM names a single-column @Unique itself (UQ_<hash>); what matters is that the only
    // index is that constraint's, so create_hypertable() made none of its own.
    const only = [...(await indexes(after)).entries()];
    expect(only).toHaveLength(1);
    expect(only[0]).toEqual([
      expect.stringMatching(/^UQ_/),
      expect.stringMatching(/UNIQUE INDEX .*\("?time"?\)/),
    ]);

    const undo = await connect(db, [entity], [await loadRendered(m)]);
    await undo.undoLastMigration();
    expect([...(await indexes(undo)).keys()]).toEqual(['readings_time_idx']);
  }, 180_000);

  it("refuses when the rollback would restore a constraint under the auto index's name", async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [
      plainReadings({ name: 'readings_time_idx', columns: ['time', 'value'] }),
    ]);
    await plain.synchronize();
    // The entity drops the constraint, freeing the name create_hypertable() then takes; down's
    // ADD CONSTRAINT "readings_time_idx" would fail, and dropping it would lose the uniqueness.
    for (const mode of ['filter', 'strict'] as const) {
      await expect(
        generate(await connect(db, [readingEntity()]), { mode, continuousAggregates: [] }),
      ).rejects.toMatchObject(
        refused('down-collision', {
          cause: 'constraint',
          statement: expect.stringMatching(/ADD CONSTRAINT "readings_time_idx" UNIQUE/),
        }),
      );
    }
  }, 180_000);

  it("refuses when the rollback would recreate a UNIQUE index under the auto index's name", async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query('CREATE UNIQUE INDEX readings_time_idx ON readings (time, value)');
    for (const mode of ['filter', 'strict'] as const) {
      await expect(
        generate(await connect(db, [readingEntity()]), { mode, continuousAggregates: [] }),
      ).rejects.toMatchObject(
        refused('down-collision', { cause: 'unique-index', index: 'public.readings_time_idx' }),
      );
    }
  }, 180_000);

  /**
   * TypeORM's `up` re-uses the name for an index on another column, so create_hypertable() gets
   * `readings_time_idx1` (#286). The inverse recreating the user's `readings_time_idx` then collides
   * with nothing and must be kept.
   */
  it('predicts the suffixed auto index name and keeps an inverse that does not collide', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query('CREATE INDEX readings_time_idx ON readings (time)');

    const entity = readingEntity({ valueIndex: 'readings_time_idx' });
    const strict = await generate(await connect(db, [entity]), {
      mode: 'strict',
      continuousAggregates: [],
    });
    expect(strict.filtered).toEqual([]);
    const m = await deploy(db, [entity]);
    expect(m.filtered).toEqual([]);
    const after = await connect(db, [entity]);
    expect([...(await indexes(after)).entries()].sort()).toEqual([
      ['readings_time_idx', expect.stringMatching(/\("?value"?\)/)],
      ['readings_time_idx1', expect.stringMatching(/\("?time"? DESC\)/)],
    ]);

    const undo = await connect(db, [entity], [await loadRendered(m)]);
    await undo.undoLastMigration();
    expect([...(await indexes(undo)).entries()].sort()).toEqual([
      ['readings_time_idx', expect.stringMatching(/\("?time"?\)/)],
      ['readings_time_idx1', expect.stringMatching(/\("?time"? DESC\)/)],
    ]);
  }, 180_000);

  it('counts an exclusion constraint TypeORM adds as taking the auto index name', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings(), auditEntity()]);
    await plain.synchronize();
    // TypeORM drops this unknown index in up and recreates it in down; the new exclusion
    // constraint takes readings_time_idx, so create_hypertable() names its index _idx1.
    await plain.query('CREATE INDEX readings_time_idx1 ON readings (time)');
    const entities = [
      readingEntity(),
      auditEntity({ kind: 'exclusion', name: 'readings_time_idx' }),
    ];

    await expect(
      generate(await connect(db, entities), { mode: 'strict', continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('down-collision', { cause: 'strict', index: 'public.readings_time_idx1' }),
    );
    const m = await deploy(db, entities);
    expect(m.filtered.map((f) => [f.side, f.statement.sql])).toEqual([
      ['down', expect.stringMatching(/^CREATE INDEX "readings_time_idx1"/)],
    ]);
    const after = await connect(db, entities);
    expect((await indexes(after)).get('readings_time_idx1')).toMatch(/\("?time"? DESC\)/);
    const undo = await connect(db, entities, [await loadRendered(m)]);
    await undo.undoLastMigration();
    expect((await indexes(undo)).get('readings_time_idx1')).toMatch(/\("?time"? DESC\)/);
  }, 180_000);

  it('counts a view TypeORM creates as taking the auto index name', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query('CREATE INDEX readings_time_idx1 ON readings (time)');
    class Clash {}
    ViewEntity({ name: 'readings_time_idx', expression: 'SELECT 1 AS "x"' })(Clash);
    ViewColumn()(Clash.prototype, 'x');
    const entities = [readingEntity(), Clash];

    await expect(
      generate(await connect(db, entities), { mode: 'strict', continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('down-collision', { cause: 'strict', index: 'public.readings_time_idx1' }),
    );
    const m = await deploy(db, entities);
    expect(m.filtered.map((f) => [f.side, f.statement.sql])).toEqual([
      ['down', expect.stringMatching(/^CREATE INDEX "readings_time_idx1"/)],
    ]);
    const undo = await connect(db, entities, [await loadRendered(m)]);
    await undo.undoLastMigration();
    expect((await indexes(undo)).get('readings_time_idx1')).toMatch(/\("?time"? DESC\)/);
  }, 180_000);

  it('treats an @Exclusion on the time column alone as replacing the auto index', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query('CREATE INDEX readings_time_idx ON readings (value)');
    const entity = readingEntity({
      exclusion: 'USING btree ("time" WITH =)',
      noColumnstore: true,
    });

    const strict = await generate(await connect(db, [entity]), {
      mode: 'strict',
      continuousAggregates: [],
    });
    expect(strict.filtered).toEqual([]);
    const m = await deploy(db, [entity]);
    expect(m.filtered).toEqual([]);
    const after = await indexes(await connect(db, [entity]));
    expect(after.has('readings_time_idx')).toBe(false);
    expect(after.has('ex_readings')).toBe(true);
    const undo = await connect(db, [entity], [await loadRendered(m)]);
    await undo.undoLastMigration();
    expect((await indexes(undo)).get('readings_time_idx')).toMatch(/\("?value"?\)/);
  }, 180_000);

  it('does not count a dropped foreign key as dropping the unique index it references', async () => {
    const db = await freshDatabase();
    const entity = readingEntity({ uniqueTime: 'uq_readings_time' });
    const plain = await connect(db, [
      plainReadings({ name: 'uq_readings_time', columns: ['time'] }),
      auditEntity(),
    ]);
    await plain.synchronize();
    await plain.query('CREATE INDEX readings_time_idx ON readings (time)');
    // A foreign key on an entity table that TypeORM will drop; pg_constraint gives it a conindid
    // pointing at the referenced UNIQUE (time) index, which survives.
    await plain.query('ALTER TABLE audit ADD COLUMN t timestamptz');
    await plain.query(
      'ALTER TABLE audit ADD CONSTRAINT fk_audit_time FOREIGN KEY (t) REFERENCES readings (time)',
    );

    for (const mode of ['filter', 'strict'] as const) {
      const m = await generate(await connect(db, [entity, auditEntity()]), {
        mode,
        continuousAggregates: [],
      });
      expect(m.up.some((x) => /DROP CONSTRAINT "fk_audit_time"/.test(x.sql))).toBe(true);
      // The UNIQUE (time) index survives, so create_hypertable() makes no index of its own and
      // restoring the user's readings_time_idx collides with nothing.
      expect(m.filtered).toEqual([]);
      expect(m.down.some((x) => /^CREATE INDEX "readings_time_idx"/.test(x.sql))).toBe(true);
    }
  }, 180_000);

  it('refuses a rollback that would restore a unique index without the time column', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    // Must be dropped before create_hypertable() can run; down would restore it on the hypertable.
    await plain.query('CREATE UNIQUE INDEX uq_sensor ON readings (sensor_id)');
    await expect(
      generate(await connect(db, [readingEntity()]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('hypertable-fit-down', {
        problem: 'unique-without-partitioning',
        missing: ['time'],
        statement: expect.stringMatching(/CREATE UNIQUE INDEX "uq_sensor"/),
      }),
    );
  }, 180_000);

  it('refuses a rollback that would restore a UNIQUE constraint without the time column', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [
      plainReadings({ name: 'uq_sensor_value', columns: ['sensorId', 'value'] }),
    ]);
    await plain.synchronize();
    await expect(
      generate(await connect(db, [readingEntity()]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('hypertable-fit-down', {
        problem: 'unique-without-partitioning',
        missing: ['time'],
        statement: expect.stringMatching(/"uq_sensor_value" UNIQUE/),
      }),
    );
  }, 180_000);

  it('refuses converting an ordinary table that already holds rows', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query(`INSERT INTO readings (time, sensor_id, value) VALUES (now(), 's1', 1)`);
    await expect(
      generate(await connect(db, [readingEntity()]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(refused('converted-table-populated', { tables: ['public.readings'] }));
  }, 180_000);

  it('refuses a hypertable on a synchronize:false entity whose table does not exist', async () => {
    const db = await freshDatabase();
    await expect(
      generate(await connect(db, [readingEntity({ external: true })]), {
        continuousAggregates: [],
      }),
    ).rejects.toMatchObject(refused('conversion-target-missing', { tables: ['public.readings'] }));
  }, 180_000);

  it('converts an existing externally managed (synchronize:false) table', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    const m = await deploy(db, [readingEntity({ external: true })]);
    expect(m.up.some((x) => /create_hypertable/.test(x.sql))).toBe(true);
    expect(await isHypertable(await connect(db, [readingEntity({ external: true })]))).toBe(true);
  }, 180_000);

  /**
   * A fresh hypertable with a UNIQUE (time) constraint AND an index declared under the auto name:
   * the constraint's index makes create_hypertable() skip its own, so the declared index must be
   * created by TypeORM, not filtered as if TimescaleDB would make it.
   */
  it('keeps a declared auto-named index when another time index makes create_hypertable() skip', async () => {
    const db = await freshDatabase();
    const entity = readingEntity({
      uniqueTime: 'uq_readings_time',
      ownTimeIndex: 'readings_time_idx',
    });
    const m = await deploy(db, [entity]);
    expect(m.filtered).toEqual([]);
    const after = await connect(db, [entity]);
    const names = [...(await indexes(after)).keys()].sort();
    expect(names).toHaveLength(2);
    expect(names).toContain('readings_time_idx');
    // Converged: nothing left to create.
    const next = await generate(after, { continuousAggregates: [] });
    expect(next.up).toEqual([]);
  }, 180_000);

  it('generates a rename of an externally managed hypertable (no CREATE TABLE needed)', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    const renamed = readingEntity({
      name: 'measurements',
      renamedFrom: 'readings',
      external: true,
    });
    const m = await generate(await connect(db, [renamed]), { continuousAggregates: [] });
    expect(m.up.some((x) => /RENAME TO "measurements"/.test(x.sql))).toBe(true);
    expect(m.up.some((x) => /create_hypertable/.test(x.sql))).toBe(false);
  }, 180_000);

  it('refuses a rename whose destination table already exists', async () => {
    const db = await freshDatabase();
    const ds = await deploy(db, [readingEntity()]).then(() => connect(db, [readingEntity()]));
    await ds.query(
      'CREATE TABLE measurements (time timestamptz NOT NULL, sensor_id text NOT NULL)',
    );
    const renamed = readingEntity({
      name: 'measurements',
      renamedFrom: 'readings',
      external: true,
    });
    await expect(
      generate(await connect(db, [renamed]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(refused('rename-target-occupied', { tables: ['public.measurements'] }));
  }, 180_000);

  it('refuses a rename whose destination is an existing view', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    await (await connect(db, [])).query('CREATE VIEW measurements AS SELECT * FROM readings');
    const renamed = readingEntity({
      name: 'measurements',
      renamedFrom: 'readings',
      external: true,
    });
    await expect(
      generate(await connect(db, [renamed]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(refused('rename-target-occupied', { tables: ['public.measurements'] }));
  }, 180_000);

  it('refuses a fresh hypertable whose @Unique lacks the time column', async () => {
    const db = await freshDatabase();
    await expect(
      generate(await connect(db, [readingEntity({ badUnique: 'uq_sensor_value' })]), {
        continuousAggregates: [],
      }),
    ).rejects.toMatchObject(
      refused('unique-without-partitioning', {
        index: 'public.uq_sensor_value',
        missing: ['time'],
      }),
    );
  }, 180_000);

  it('refuses converting a table whose kept UNIQUE constraint lacks the time column', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [
      plainReadings({ name: 'uq_sensor_value', columns: ['sensorId', 'value'] }),
    ]);
    await plain.synchronize();
    await expect(
      generate(await connect(db, [readingEntity({ badUnique: 'uq_sensor_value' })]), {
        continuousAggregates: [],
      }),
    ).rejects.toMatchObject(
      refused('unique-without-partitioning', {
        index: 'public.uq_sensor_value',
        constraint: 'uq_sensor_value',
      }),
    );
  }, 180_000);

  it('converts a table whose kept UNIQUE constraint includes the time column', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [
      plainReadings({ name: 'uq_time_value', columns: ['time', 'value'] }),
    ]);
    await plain.synchronize();
    const entity = readingEntity({ uniqueName: 'uq_time_value' });
    await deploy(db, [entity]);
    expect(await isHypertable(await connect(db, [entity]))).toBe(true);
  }, 180_000);

  it('matches catalog unique columns exactly, not as substrings (event_time is not time)', async () => {
    const db = await freshDatabase();
    const entity = readingEntity({ eventTimeUnique: 'uq_event_value' });
    // TypeORM's own synchronize makes the ordinary table (no hypertable) with that constraint.
    const plain = await connect(db, [entity]);
    await plain.synchronize();
    await expect(
      generate(await connect(db, [entity]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('unique-without-partitioning', {
        index: 'public.uq_event_value',
        missing: ['time'],
      }),
    );
  }, 180_000);

  it('validates a mixed-case table name (no case folding of plan names)', async () => {
    const db = await freshDatabase();
    await expect(
      generate(await connect(db, [readingEntity({ name: 'Readings', badUnique: 'uq_sv' })]), {
        continuousAggregates: [],
      }),
    ).rejects.toMatchObject(
      refused('unique-without-partitioning', {
        table: 'public.Readings',
        index: 'public.uq_sv',
        converting: true,
      }),
    );
  }, 180_000);

  /**
   * TypeORM renames recorded_at -> time; the primary key survives the rename, but its index keeps
   * the column name "recorded_at", and create_hypertable() rejects it (measured on 2.18 and 2.29).
   */
  it('refuses converting when the key column is renamed to the time column in the same migration', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings(undefined, 'recorded_at')]);
    await plain.synchronize();
    await expect(
      generate(await connect(db, [readingEntity()]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('unique-without-partitioning', {
        renamedColumns: ['"recorded_at" → "time"'],
      }),
    );
  }, 180_000);

  it('refuses renaming a hypertable away while a new entity reuses its name', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    const entities = [
      readingEntity({ name: 'measurements', renamedFrom: 'readings', external: true }),
      readingEntity(),
    ];
    await expect(
      generate(await connect(db, entities), { continuousAggregates: [] }),
    ).rejects.toMatchObject(refused('rename-source-in-use', { tables: ['public.readings'] }));
  }, 180_000);

  it('refuses renaming a hypertable away while an ordinary entity reuses its name', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    const entities = [
      readingEntity({ name: 'measurements', renamedFrom: 'readings', external: true }),
      plainReadings(),
    ];
    await expect(
      generate(await connect(db, entities), { continuousAggregates: [] }),
    ).rejects.toMatchObject(refused('rename-source-in-use', { tables: ['public.readings'] }));
  }, 180_000);

  it('refuses a rename composed with TypeORM changes (e.g. a foreign key onto the new name)', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity(), auditEntity()]);
    const renamed = readingEntity({
      name: 'measurements',
      renamedFrom: 'readings',
      external: true,
    });
    const ds = await connect(db, [renamed, auditEntity()]);
    // What TypeORM emits for a @ManyToOne onto the renamed entity: a foreign key that runs BEFORE the
    // TimescaleDB rename, so "measurements" does not exist yet.
    const fk =
      'ALTER TABLE "audit" ADD CONSTRAINT "FK_audit_measurement" FOREIGN KEY ("v") ' +
      'REFERENCES "measurements"("time") ON DELETE NO ACTION ON UPDATE NO ACTION';
    const driver = ds.driver as unknown as {
      createSchemaBuilder: () => {
        log: () => Promise<{ upQueries: { query: string }[]; downQueries: { query: string }[] }>;
      };
    };
    const original = driver.createSchemaBuilder.bind(driver);
    driver.createSchemaBuilder = () => {
      const builder = original();
      const log = builder.log.bind(builder);
      builder.log = async () => {
        const sql = await log();
        sql.upQueries.push({ query: fk });
        sql.downQueries.push({
          query: 'ALTER TABLE "audit" DROP CONSTRAINT "FK_audit_measurement"',
        });
        return sql;
      };
      return builder;
    };
    await expect(generate(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('rename-not-alone', {
        renames: '"public.readings" → "public.measurements"',
        sql: expect.arrayContaining([expect.stringMatching(/FK_audit_measurement/)]),
      }),
    );
  }, 180_000);

  it('refuses adding a @Unique without the time column to an existing hypertable', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    await expect(
      generate(await connect(db, [readingEntity({ badUnique: 'uq_sensor_value' })]), {
        continuousAggregates: [],
      }),
    ).rejects.toMatchObject(
      refused('unique-without-partitioning', {
        table: 'public.readings',
        index: 'public.uq_sensor_value',
        converting: false,
        missing: expect.arrayContaining(['time']),
      }),
    );
  }, 180_000);

  it('refuses a @Unique without the time column on a hypertable mapped by an ordinary entity', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    const ordinary = plainReadings({ name: 'uq_sensor_value', columns: ['sensorId', 'value'] });
    await expect(
      generate(await connect(db, [ordinary]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('unique-without-partitioning', {
        table: 'public.readings',
        index: 'public.uq_sensor_value',
        converting: false,
        missing: expect.arrayContaining(['time']),
      }),
    );
  }, 180_000);

  it('refuses a conversion whose rollback would drop the time column TypeORM adds', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, []);
    await plain.query('CREATE TABLE readings (sensor_id text NOT NULL, value double precision)');
    // TypeORM adds "time" and the primary key; down drops the column, but the table stays a
    // hypertable partitioned on it.
    await expect(
      generate(await connect(db, [readingEntity()]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('hypertable-fit-down', { problem: 'partitioning-column', column: 'time' }),
    );
  }, 180_000);

  it('refuses a conversion whose rollback restores an exclusion constraint without time', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query(
      'ALTER TABLE readings ADD CONSTRAINT ex_sensor EXCLUDE USING btree (sensor_id WITH =)',
    );
    await expect(
      generate(await connect(db, [readingEntity()]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('hypertable-fit-down', {
        problem: 'unique-without-partitioning',
        missing: ['time'],
        statement: expect.stringMatching(/ex_sensor/),
      }),
    );
  }, 180_000);

  it('allows a rollback that restores an exclusion constraint including time', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    await plain.query(
      'ALTER TABLE readings ADD CONSTRAINT ex_sensor_time EXCLUDE USING btree (sensor_id WITH =, "time" WITH =)',
    );
    const m = await generate(await connect(db, [readingEntity()]), { continuousAggregates: [] });
    expect(m.down.some((x) => /ex_sensor_time/.test(x.sql))).toBe(true);
  }, 180_000);

  it('refuses an @Exclusion without the time column on an existing hypertable', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    const entity = readingEntity({ exclusion: 'USING btree ("sensor_id" WITH =)' });
    await expect(
      generate(await connect(db, [entity]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('unique-without-partitioning', {
        index: 'public.ex_readings',
        constraint: 'ex_readings',
        missing: expect.arrayContaining(['time']),
      }),
    );
  }, 180_000);

  it('applies an @Exclusion that includes the time column to an existing hypertable', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    const entity = readingEntity({ exclusion: 'USING btree ("sensor_id" WITH =, "time" WITH =)' });
    const m = await deploy(db, [entity]);
    expect(m.up.some((x) => /EXCLUDE/.test(x.sql))).toBe(true);
  }, 180_000);

  it('refuses enabling the columnstore on a table with an exclusion constraint', async () => {
    const db = await freshDatabase();
    const plain = await connect(db, [plainReadings()]);
    await plain.synchronize();
    // Codex's scenario plus the columnstore: TimescaleDB rejects compression with an EXCLUDE.
    await expect(
      generate(
        await connect(db, [
          readingEntity({ exclusion: 'USING btree ("sensor_id" WITH =, "time" WITH =)' }),
        ]),
        { continuousAggregates: [] },
      ),
    ).rejects.toMatchObject(
      refused('exclusion-under-columnstore', {
        exclusions: expect.arrayContaining(['ex_readings']),
      }),
    );
  }, 180_000);

  it('follows a rename when refusing the columnstore on a table with an exclusion', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity({ noColumnstore: true })]);
    await (
      await connect(db, [])
    ).query(
      'ALTER TABLE readings ADD CONSTRAINT ex_readings EXCLUDE USING btree (sensor_id WITH =, "time" WITH =)',
    );
    const renamed = readingEntity({
      name: 'measurements',
      renamedFrom: 'readings',
      external: true,
    });
    await expect(
      generate(await connect(db, [renamed]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('exclusion-under-columnstore', {
        table: 'public.measurements',
        exclusions: expect.arrayContaining(['ex_readings']),
      }),
    );
  }, 180_000);

  it('is not misled by "RENAME TO" inside a string literal', async () => {
    const db = await freshDatabase();
    const entity = readingEntity({
      exclusion: 'USING btree ("time" WITH =)',
      noteDefault: 'Rename to archive',
    });
    await expect(
      generate(await connect(db, [entity]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('exclusion-under-columnstore', {
        exclusions: expect.arrayContaining(['ex_readings']),
      }),
    );
  }, 180_000);

  it('treats a fresh table with a time-only @Exclusion as having its own time index', async () => {
    const db = await freshDatabase();
    const entity = readingEntity({
      exclusion: 'USING btree ("time" WITH =)',
      ownTimeIndex: 'readings_time_idx',
      noColumnstore: true,
    });
    const strict = await generate(await connect(db, [entity]), {
      mode: 'strict',
      continuousAggregates: [],
    });
    expect(strict.filtered).toEqual([]);
    const m = await deploy(db, [entity]);
    expect(m.filtered).toEqual([]);
    const after = await indexes(await connect(db, [entity]));
    expect(after.get('readings_time_idx')).toMatch(/\("?time"?\)/);
    expect(after.has('ex_readings')).toBe(true);
    const next = await generate(await connect(db, [entity]), { continuousAggregates: [] });
    expect(next.up).toEqual([]);
  }, 180_000);

  it('refuses a unique on a column whose name has parentheses on an existing hypertable', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity({ oddColumn: 'value (raw)' })]);
    await expect(
      generate(await connect(db, [readingEntity({ oddColumn: 'value (raw)', oddUnique: true })]), {
        continuousAggregates: [],
      }),
    ).rejects.toMatchObject(refused('unique-without-partitioning', { missing: ['time'] }));
  }, 180_000);

  it('refuses a type change that makes TypeORM drop and re-add the time column', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity({ timeType: 'timestamp' })]);
    await expect(
      generate(await connect(db, [readingEntity()]), { continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('hypertable-fit-up', {
        problem: 'partitioning-column',
        table: 'public.readings',
        column: 'time',
      }),
    );
  }, 180_000);

  it('refuses converting a declaratively partitioned or UNLOGGED table', async () => {
    for (const ddl of [
      'CREATE TABLE readings (time timestamptz NOT NULL, sensor_id text NOT NULL, value double precision, PRIMARY KEY (time, sensor_id)) PARTITION BY RANGE (time)',
      'CREATE UNLOGGED TABLE readings (time timestamptz NOT NULL, sensor_id text NOT NULL, value double precision, PRIMARY KEY (time, sensor_id))',
    ]) {
      const db = await freshDatabase();
      await (await connect(db, [])).query(ddl);
      await expect(
        generate(await connect(db, [readingEntity({ external: true })]), {
          continuousAggregates: [],
        }),
      ).rejects.toMatchObject(
        refused('unconvertible-table', {
          problems: [
            expect.stringMatching(/^"public\.readings" is (a partitioned table|UNLOGGED)/),
          ],
        }),
      );
    }
  }, 180_000);

  it('accepts a declaration with synchronize: false — TypeORM leaves that index alone', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    const ds = await connect(db, [readingEntity({ timeIndex: 'unsynchronized' })]);
    const m = await generate(ds, { continuousAggregates: [] });
    expect(m.up).toEqual([]);
    expect(m.down).toEqual([]);
    expect(m.filtered).toEqual([]);
  }, 180_000);

  /**
   * TypeORM writes an unqualified table name when it equals the connection's SEARCH schema, and a
   * qualified one otherwise — independently of the DataSource `schema` option. Resolving
   * unqualified SQL against that option filtered the `DROP` (qualified) but kept its `down`
   * (unqualified), so a rollback recreated an index that was never dropped.
   */
  it('resolves unqualified SQL against the search schema, not the DataSource schema option', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    await (await connect(db)).query('CREATE SCHEMA analytics');
    const ds = await connect(db, [readingEntity({ schema: 'public' })], [], 'analytics');
    const m = await generate(ds, { continuousAggregates: [] });
    expect(m.up).toEqual([]);
    expect(m.down).toEqual([]);
    expect(m.filtered.map((f) => f.side).sort()).toEqual(['down', 'up']);
  }, 180_000);

  it('refuses when two undeclared indexes have the auto-index shape', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    const ds = await connect(db, [readingEntity()]);
    await ds.query('CREATE INDEX my_time_idx ON readings (time DESC)');
    await expect(generate(ds, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('ambiguous-auto-index', {
        candidates: expect.arrayContaining(['my_time_idx']),
      }),
    );
  }, 180_000);

  it('strict mode refuses instead of filtering', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    await expect(
      generate(await connect(db, [readingEntity()]), { mode: 'strict', continuousAggregates: [] }),
    ).rejects.toMatchObject(
      refused('strict-filter', { object: expect.stringMatching(/readings_time_idx/) }),
    );
  }, 180_000);

  it('refuses a refuse-by-default step rather than commit it', async () => {
    const db = await freshDatabase();
    await deploy(db, [readingEntity()]);
    // #324: ADDING a retention policy shortens retention from infinite — refused like any shortening.
    const adding = await connect(db, [readingEntity({ dropAfter: '3650 days' })]);
    await expect(generate(adding, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('refused-step', { steps: ['addRetentionPolicy'] }),
    );
    // Installed through the explicit opt-in, the same declaration then generates nothing for it.
    await pushSchema(adding, { apply: true, allowRefused: true, continuousAggregates: [] });
    const again = await generate(adding, { continuousAggregates: [] });
    expect(again.up.map((st) => st.sql).join('\n')).not.toMatch(/retention_policy/);
    // Shortening retention would delete data that is still inside the old window.
    const shorter = await connect(db, [readingEntity({ dropAfter: '30 days' })]);
    await expect(generate(shorter, { continuousAggregates: [] })).rejects.toMatchObject(
      refused('refused-step', { steps: ['alterRetentionPolicy'] }),
    );
  }, 180_000);

  it('refuses drift it cannot write as a migration (a changed aggregate bucket)', async () => {
    const db = await freshDatabase();
    const v1 = readingEntity();
    await deploy(db, [v1], [hourlyAggregate(v1)]);
    const ds = await connect(db, [v1]);
    // Default `continuousAggregateRecreate: 'advise'`: a blocking not-expressible advisory, no step.
    await expect(
      generate(ds, { continuousAggregates: [hourlyAggregate(v1, '2 hours')] }),
    ).rejects.toMatchObject(
      refused('blocking-advisory', {
        advisories: [expect.objectContaining({ object: expect.stringMatching(/readings_hourly/) })],
      }),
    );
  }, 180_000);

  it('returns the not-compared advisory when no continuousAggregates list is passed', async () => {
    const db = await freshDatabase();
    const ds = await connect(db, [readingEntity()]);
    const m = await generateComposedMigration(ds, { name: 'Composed', timestamp: ++stamp });
    expect(m.advisories?.map((a) => a.kind)).toEqual(['not-compared']);
  }, 180_000);

  it('rejects an uninitialized DataSource', async () => {
    const ds = new DataSource({ type: 'postgres' });
    await expect(generateComposedMigration(ds)).rejects.toMatchObject({
      code: TimescaleErrorCode.INVALID_ARGUMENT,
    });
  });
});
