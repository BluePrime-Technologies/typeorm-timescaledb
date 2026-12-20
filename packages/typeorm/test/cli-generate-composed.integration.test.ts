import 'reflect-metadata';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { DataSource, type MigrationInterface } from 'typeorm';

const IMAGE = process.env.TIMESCALE_IMAGE ?? process.env.TIMESCALE_TOOLKIT_IMAGE;
const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(PACKAGE, 'dist', 'cli', 'main.js');

/**
 * `generate --with-typeorm` (#292) end to end: the BUILT CLI binary, a DataSource module a user
 * would write, a live TimescaleDB, and the generated migration actually applied.
 *
 * The module lives inside the package so `typeorm` and the package itself resolve the way they do
 * for a user (node_modules lookup), rather than through vitest's transform.
 */
const DATA_SOURCE_MODULE = `
import 'reflect-metadata';
import { Column, DataSource, Entity, Index, PrimaryColumn, ViewColumn, ViewEntity } from 'typeorm';
import { Hypertable, HypertablePrimaryKey, TimeColumn } from '../../dist/index.js';

class Reading {}
const p = Reading.prototype;
Entity({ name: 'readings' })(Reading);
PrimaryColumn({ type: 'timestamptz', name: 'time' })(p, 'time');
PrimaryColumn({ type: 'text', name: 'sensor_id' })(p, 'sensorId');
Column({ type: 'double precision', nullable: true })(p, 'value');
if (process.env.EVOLVED === '1') {
  Column({ type: 'text', nullable: true })(p, 'note');
  Index('idx_readings_value', ['value'])(Reading);
}
Hypertable({ chunkInterval: '1 day' })(Reading);
TimeColumn()(p, 'time');
HypertablePrimaryKey()(p, 'time');
HypertablePrimaryKey()(p, 'sensorId');

const entities = [Reading];
if (process.env.WITH_VIEW === '1') {
  class Latest {}
  ViewEntity({ name: 'latest_readings', expression: 'SELECT sensor_id FROM readings' })(Latest);
  ViewColumn({ name: 'sensor_id' })(Latest.prototype, 'sensorId');
  entities.push(Latest);
}

export default new DataSource({
  type: 'postgres',
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT),
  username: 'postgres',
  password: 'test',
  database: process.env.PGDATABASE,
  entities,
});
`;

describe.skipIf(!IMAGE)('generate --with-typeorm — CLI, live (#292)', () => {
  let container: StartedTestContainer;
  let admin: DataSource;
  let work: string;
  let module: string;
  let databases = 0;

  const connect = async (
    database: string,
    migrations: (new () => MigrationInterface)[] = [],
  ): Promise<DataSource> => {
    const ds = new DataSource({
      type: 'postgres',
      host: container.getHost(),
      port: container.getMappedPort(5432),
      username: 'postgres',
      password: 'test',
      database,
      migrations,
    });
    return ds.initialize();
  };

  const freshDatabase = async (): Promise<string> => {
    const name = `cli_${++databases}`;
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
    const ds = await connect(name);
    try {
      await ds.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
      await ds.query('SELECT _timescaledb_functions.stop_background_workers()');
    } finally {
      await ds.destroy();
    }
    return name;
  };

  /** Run the built CLI. */
  const cli = (
    database: string,
    args: readonly string[],
    env: Record<string, string> = {},
  ): { status: number | null; stdout: string; stderr: string } => {
    const r = spawnSync(process.execPath, [CLI, ...args, '-d', module], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        // The fixture's switches: reset so an inherited value cannot change what a test builds.
        EVOLVED: '0',
        WITH_VIEW: '0',
        PGHOST: container.getHost(),
        PGPORT: String(container.getMappedPort(5432)),
        PGDATABASE: database,
        ...env,
      },
      timeout: 120_000,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  /** Transpile a generated `.ts` migration and run it, as a user's build would. */
  const apply = async (database: string, file: string): Promise<void> => {
    const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    const js = join(mkdtempSync(join(work, 'run-')), 'migration.mjs');
    writeFileSync(js, outputText);
    const loaded = (await import(/* @vite-ignore */ pathToFileURL(js).href)) as Record<
      string,
      new () => MigrationInterface
    >;
    const runner = await connect(database, Object.values(loaded));
    try {
      expect(await runner.runMigrations()).toHaveLength(1);
    } finally {
      await runner.destroy();
    }
  };

  /** The SQL of every `queryRunner.query("...")` in a generated `.ts` migration. */
  const statementsOf = (source: string): string[] =>
    [...source.matchAll(/query\(("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1]!) as string);

  const filesIn = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

  beforeAll(async () => {
    // This suite runs the BUILT binary, so a stale dist/ would test old code and pass. Build it
    // here: `tsc -b` is incremental (a no-op when current) and re-emits exactly what changed. An
    // mtime comparison was tried and rejected — tsc does not re-emit a file whose content did not
    // change, so a touched-but-identical source would fail the suite forever.
    const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    const build = spawnSync(process.execPath, [tsc, '-b', PACKAGE], { encoding: 'utf8' });
    expect(build.status, `${build.stdout}${build.stderr}`).toBe(0);
    expect(existsSync(CLI), `build did not produce ${CLI}`).toBe(true);
    const tmp = join(PACKAGE, 'test', '.tmp');
    mkdirSync(tmp, { recursive: true });
    work = mkdtempSync(join(tmp, 'cli-composed-'));
    module = join(work, 'data-source.mjs');
    writeFileSync(module, DATA_SOURCE_MODULE.replace('../../dist/', '../../../dist/'));
    container = await new GenericContainer(IMAGE as string)
      .withEnvironment({ POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start();
    admin = await connect('test');
  }, 300_000);

  afterAll(async () => {
    try {
      await admin?.destroy();
    } finally {
      try {
        await container?.stop();
      } finally {
        if (work !== undefined) rmSync(work, { recursive: true, force: true });
      }
    }
  });

  it('first deploy, a no-change rerun, then a delta that keeps the time index', async () => {
    const db = await freshDatabase();
    const out = join(work, `m-${db}`);

    const first = cli(db, ['generate', '--with-typeorm', '-o', out, '-n', 'Init']);
    expect(first.stderr).not.toMatch(/Error/);
    expect(first.status).toBe(0);
    expect(first.stdout).toMatch(/Generated migration: .*-Init\.ts/);
    const [initFile] = filesIn(out);
    const init = readFileSync(join(out, initFile!), 'utf8');
    expect(statementsOf(init).some((q) => /^CREATE TABLE "readings"/.test(q))).toBe(true);
    expect(statementsOf(init).some((q) => /^SELECT create_hypertable\(/.test(q))).toBe(true);
    await apply(db, join(out, initFile!));

    const check = await connect(db);
    try {
      const hypertables = (await check.query(
        `SELECT hypertable_name FROM timescaledb_information.hypertables`,
      )) as { hypertable_name: string }[];
      expect(hypertables.map((h) => h.hypertable_name)).toEqual(['readings']);
      const timeIndex = `SELECT indexname FROM pg_indexes WHERE tablename = 'readings' AND indexname = 'readings_time_idx'`;
      expect(await check.query(timeIndex)).toHaveLength(1);

      const again = cli(db, ['generate', '--with-typeorm', '-o', out, '-n', 'Again']);
      expect(again.status).toBe(0);
      expect(again.stdout).toMatch(/Nothing to generate/);
      // The settled rerun: TypeORM still proposes dropping the time index; the removal is reported.
      expect(again.stdout).toMatch(/\[up\] DROP INDEX "public"\."readings_time_idx"/);
      expect(filesIn(out)).toEqual([initFile]);

      const delta = cli(db, ['generate', '--with-typeorm', '-o', out, '-n', 'Evolve'], {
        EVOLVED: '1',
      });
      expect(delta.status).toBe(0);
      const evolveFile = filesIn(out).find((f) => f.endsWith('-Evolve.ts'))!;
      const evolve = readFileSync(join(out, evolveFile), 'utf8');
      const evolveSql = statementsOf(evolve);
      expect(evolveSql).toContain('ALTER TABLE "readings" ADD "note" text');
      expect(evolveSql.some((q) => /^CREATE INDEX "idx_readings_value"/.test(q))).toBe(true);
      expect(evolveSql.some((q) => /create_hypertable\(|^CREATE TABLE/.test(q))).toBe(false);
      // TypeORM's DROP of the time index is removed (listed in the file's review comment), so no
      // statement touches it — and the CLI says so.
      expect(evolveSql.some((q) => q.includes('readings_time_idx'))).toBe(false);
      expect(evolve).toMatch(/\/\/\s+DROP INDEX "public"\."readings_time_idx"/);
      expect(delta.stdout).toMatch(/\[up\] DROP INDEX "public"\."readings_time_idx"/);
      await apply(db, join(out, evolveFile));
      expect(await check.query(timeIndex)).toHaveLength(1);
    } finally {
      await check.destroy();
    }
  }, 300_000);

  it('writes one .sql file per direction, and refuses a parameterised statement', async () => {
    const db = await freshDatabase();
    const out = join(work, `m-${db}`);
    const sql = cli(db, ['generate', '--with-typeorm', '--output', 'sql', '-o', out]);
    expect(sql.status).toBe(0);
    const files = filesIn(out);
    expect(files).toHaveLength(2);
    expect(files.some((f) => f.endsWith('-Timescale.sql'))).toBe(true);
    // The rollback must not match a `*.sql` deploy glob.
    expect(files.some((f) => f.endsWith('-Timescale.sql.down'))).toBe(true);
    expect(files.filter((f) => f.endsWith('.sql'))).toHaveLength(1);

    const db2 = await freshDatabase();
    const out2 = join(work, `m-${db2}`);
    const refused = cli(db2, ['generate', '--with-typeorm', '--output', 'sql', '-o', out2], {
      WITH_VIEW: '1',
    });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/bound parameters/);
    expect(filesIn(out2)).toEqual([]);
  }, 300_000);

  it('removes and lists the conversion collision by default, refuses it with --strict', async () => {
    const db = await freshDatabase();
    const plain = await connect(db);
    try {
      await plain.query(
        `CREATE TABLE readings ("time" timestamptz NOT NULL, sensor_id text NOT NULL,
         value double precision, PRIMARY KEY ("time", sensor_id))`,
      );
      await plain.query('CREATE INDEX readings_time_idx ON readings ("time")');
    } finally {
      await plain.destroy();
    }
    const out = join(work, `m-${db}`);

    const strict = cli(db, ['generate', '--with-typeorm', '--strict', '-o', out]);
    expect(strict.status).toBe(1);
    expect(strict.stderr).toMatch(/Strict mode removes nothing/);
    expect(filesIn(out)).toEqual([]);

    const filtered = cli(db, ['generate', '--with-typeorm', '-o', out]);
    expect(filtered.status).toBe(0);
    expect(filtered.stdout).toMatch(/Removed 1 TypeORM statement\(s\)/);
    expect(filtered.stdout).toMatch(/\[down\] CREATE INDEX "readings_time_idx"/);
    expect(filesIn(out)).toHaveLength(1);
  }, 300_000);

  it('rejects --strict without --with-typeorm before touching the database', () => {
    const r = spawnSync(process.execPath, [CLI, 'generate', '--strict', '-d', module], {
      cwd: work,
      encoding: 'utf8',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--strict is only valid for 'generate --with-typeorm'/);
  });
});
