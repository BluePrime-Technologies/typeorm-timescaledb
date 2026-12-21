import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';
import { describe, expect, it } from 'vitest';
import { refused } from './support/refusal.js';

import {
  generateComposedMigrationFile,
  nodeFileWriter,
  type FileWriter,
  type Logger,
} from '../src/cli/index.js';
import type { ComposedMigration, ComposeOptions } from '../src/migrations/index.js';

const TS = 1700000000000;
const ds = {} as DataSource;

function migration(over: Partial<ComposedMigration> = {}): ComposedMigration {
  return {
    name: `Timescale${TS}`,
    timestamp: TS,
    up: [
      { sql: 'CREATE TABLE "readings" ("time" timestamptz NOT NULL)' },
      { sql: "SELECT create_hypertable('public.readings', by_range('time'))" },
    ],
    down: [{ sql: 'DROP TABLE "readings"' }],
    filtered: [],
    ...over,
  };
}

function harness(
  result: ComposedMigration | Error,
  { existing = [] as string[], failOn = undefined as string | undefined, failRemove = false } = {},
) {
  const files = new Map<string, string>(existing.map((p) => [p, 'OLD']));
  const dirs: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const seen: ComposeOptions[] = [];
  const writer: FileWriter = {
    mkdirp: (d) => dirs.push(d),
    create: (p, c) => {
      if (files.has(p)) throw new Error(`EEXIST: ${p}`);
      if (p === failOn) throw new Error(`ENOSPC: ${p}`);
      files.set(p, c);
    },
    exists: (p) => files.has(p),
    remove: (p) => {
      if (failRemove) throw new Error(`EPERM: ${p}`);
      files.delete(p);
    },
  };
  const logger: Logger = { log: (m) => out.push(m), error: (m) => err.push(m) };
  const compose = (_: DataSource, options: ComposeOptions): Promise<ComposedMigration> => {
    seen.push(options);
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  };
  return { files, dirs, out, err, seen, writer, logger, compose };
}

describe('generateComposedMigrationFile (#292)', () => {
  it('writes one .ts file and passes name, timestamp and filter mode through', async () => {
    const h = harness(migration());
    const r = await generateComposedMigrationFile(
      ds,
      { outDir: 'migrations', timestamp: TS },
      h.logger,
      h.writer,
      h.compose,
    );
    const path = join('migrations', `${TS}-Timescale.ts`);
    expect(r).toEqual({ paths: [path], className: `Timescale${TS}` });
    expect([...h.files.keys()]).toEqual([path]);
    // The .ts renderer emits each statement as a JSON string literal.
    expect(h.files.get(path)).toContain(
      JSON.stringify('CREATE TABLE "readings" ("time" timestamptz NOT NULL)'),
    );
    expect(h.files.get(path)).toMatch(/export class Timescale1700000000000/);
    expect(h.dirs).toEqual(['migrations']);
    expect(h.seen).toEqual([{ name: 'Timescale', timestamp: TS }]);
  });

  it('passes mode: strict for --strict, and the aggregate list', async () => {
    class Cagg {}
    const h = harness(migration());
    await generateComposedMigrationFile(
      ds,
      { outDir: 'm', strict: true, continuousAggregates: [Cagg], name: 'Init' },
      h.logger,
      h.writer,
      h.compose,
    );
    expect(h.seen).toEqual([{ name: 'Init', mode: 'strict', continuousAggregates: [Cagg] }]);
  });

  it('writes one .sql file per direction for --output sql', async () => {
    const h = harness(migration());
    const r = await generateComposedMigrationFile(
      ds,
      { outDir: 'm', timestamp: TS, output: 'sql' },
      h.logger,
      h.writer,
      h.compose,
    );
    const up = join('m', `${TS}-Timescale.sql`);
    const down = join('m', `${TS}-Timescale.sql.down`);
    expect(r?.paths).toEqual([up, down]);
    expect(h.files.get(up)).toMatch(/CREATE TABLE "readings"/);
    expect(h.files.get(up)).not.toMatch(/DROP TABLE/);
    expect(h.files.get(down)).toMatch(/DROP TABLE "readings"/);
    expect(h.files.get(down)).not.toMatch(/CREATE TABLE/);
  });

  it('refuses --output sql for a parameterised statement and writes nothing', async () => {
    const h = harness(
      migration({
        up: [{ sql: 'INSERT INTO "typeorm_metadata" VALUES ($1)', parameters: ['VIEW'] }],
      }),
    );
    await expect(
      generateComposedMigrationFile(
        ds,
        { outDir: 'm', output: 'sql' },
        h.logger,
        h.writer,
        h.compose,
      ),
    ).rejects.toMatchObject(refused('sql-bound-parameters', { side: 'up' }));
    expect(h.files.size).toBe(0);
    expect(h.dirs).toEqual([]);
  });

  it('refuses --output sql when only the down section cannot be rendered, writing nothing', async () => {
    const h = harness(
      migration({
        down: [{ sql: 'DELETE FROM "typeorm_metadata" WHERE "name" = $1', parameters: ['v'] }],
      }),
    );
    await expect(
      generateComposedMigrationFile(
        ds,
        { outDir: 'm', output: 'sql' },
        h.logger,
        h.writer,
        h.compose,
      ),
    ).rejects.toMatchObject(refused('sql-bound-parameters', { side: 'down' }));
    expect(h.files.size).toBe(0);
  });

  it('returns null and writes nothing when both halves are empty', async () => {
    const h = harness(migration({ up: [], down: [] }));
    expect(
      await generateComposedMigrationFile(ds, { outDir: 'm' }, h.logger, h.writer, h.compose),
    ).toBeNull();
    expect(h.files.size).toBe(0);
    expect(h.dirs).toEqual([]);
  });

  it('lists every removed TypeORM statement with its side and reason', async () => {
    const h = harness(
      migration({
        filtered: [
          {
            statement: { sql: 'DROP INDEX "public"."readings_time_idx"' },
            side: 'up',
            object: 'public.readings_time_idx',
            reason: 'TimescaleDB created this index; TypeORM does not know it.',
          },
          {
            statement: { sql: 'CREATE INDEX "readings_time_idx" ON "readings" ("time")' },
            side: 'down',
            object: 'public.readings_time_idx',
            reason: 'The inverse of the removed DROP.',
          },
        ],
      }),
    );
    await generateComposedMigrationFile(ds, { outDir: 'm' }, h.logger, h.writer, h.compose);
    const text = h.out.join('\n');
    expect(text).toMatch(/Removed 2 TypeORM statement\(s\)[\s\S]*--strict/);
    expect(text).toMatch(/\[up\] DROP INDEX "public"\."readings_time_idx"\n\s+TimescaleDB created/);
    expect(text).toMatch(/\[down\] CREATE INDEX "readings_time_idx"[\s\S]*The inverse/);
  });

  it('warns about statements that cannot run in a transaction, naming the setting', async () => {
    const sql = 'CREATE INDEX CONCURRENTLY "ix" ON "readings" ("value")';
    const h = harness(migration({ up: [{ sql }] }));
    const r = await generateComposedMigrationFile(
      ds,
      { outDir: 'm' },
      h.logger,
      h.writer,
      h.compose,
    );
    expect(r).not.toBeNull();
    expect(h.err.join('\n')).toMatch(/1 statement\(s\) cannot run inside a transaction/);
    expect(h.err.join('\n')).toMatch(/migrationsTransactionMode: 'none'/);
    expect(h.err.join('\n')).toContain(sql);
  });

  it('prints advisories, even when there is nothing to write', async () => {
    const h = harness(
      migration({
        up: [],
        down: [],
        advisories: [
          { kind: 'not-compared', object: 'continuous aggregates', detail: 'none passed' },
        ],
      }),
    );
    await generateComposedMigrationFile(ds, { outDir: 'm' }, h.logger, h.writer, h.compose);
    expect(h.out.join('\n')).toMatch(/Not compared:\n\s+- continuous aggregates: none passed/);
  });

  it('propagates a refusal from the composer and writes nothing', async () => {
    const h = harness(new Error('Strict mode removes nothing.'));
    await expect(
      generateComposedMigrationFile(
        ds,
        { outDir: 'm', strict: true },
        h.logger,
        h.writer,
        h.compose,
      ),
    ).rejects.toThrow(/Strict mode removes nothing/);
    expect(h.files.size).toBe(0);
  });

  it('reports removed statements even when nothing is left to write (the settled rerun)', async () => {
    const h = harness(
      migration({
        up: [],
        down: [],
        filtered: [
          {
            statement: { sql: 'DROP INDEX "public"."readings_time_idx"' },
            side: 'up',
            object: 'public.readings_time_idx',
            reason: 'TimescaleDB created this index.',
          },
        ],
      }),
    );
    expect(
      await generateComposedMigrationFile(ds, { outDir: 'm' }, h.logger, h.writer, h.compose),
    ).toBeNull();
    expect(h.out.join('\n')).toMatch(
      /Removed 1 TypeORM statement[\s\S]*\[up\] DROP INDEX "public"\."readings_time_idx"\n\s+TimescaleDB created/,
    );
    expect(h.files.size).toBe(0);
  });

  it('reports removed statements before a .sql refusal', async () => {
    const h = harness(
      migration({
        up: [{ sql: 'INSERT INTO "typeorm_metadata" VALUES ($1)', parameters: ['VIEW'] }],
        filtered: [
          {
            statement: { sql: 'DROP INDEX "readings_time_idx"' },
            side: 'up',
            object: 'public.readings_time_idx',
            reason: 'owned',
          },
        ],
      }),
    );
    await expect(
      generateComposedMigrationFile(
        ds,
        { outDir: 'm', output: 'sql' },
        h.logger,
        h.writer,
        h.compose,
      ),
    ).rejects.toMatchObject(refused('sql-bound-parameters'));
    expect(h.out.join('\n')).toMatch(/\[up\] DROP INDEX "readings_time_idx"/);
  });

  it.each(['ts', 'sql'] as const)(
    'refuses to overwrite an existing migration (%s), writing nothing',
    async (output) => {
      const clash =
        output === 'ts' ? join('m', `${TS}-Timescale.ts`) : join('m', `${TS}-Timescale.sql.down`);
      const h = harness(migration(), { existing: [clash] });
      await expect(
        generateComposedMigrationFile(
          ds,
          { outDir: 'm', timestamp: TS, output },
          h.logger,
          h.writer,
          h.compose,
        ),
      ).rejects.toThrow(/Refusing to overwrite an existing migration: .*Timescale/);
      expect([...h.files.entries()]).toEqual([[clash, 'OLD']]);
      expect(h.dirs).toEqual([]);
    },
  );

  it('removes the up file when the rollback file cannot be created', async () => {
    const h = harness(migration(), { failOn: join('m', `${TS}-Timescale.sql.down`) });
    await expect(
      generateComposedMigrationFile(
        ds,
        { outDir: 'm', timestamp: TS, output: 'sql' },
        h.logger,
        h.writer,
        h.compose,
      ),
    ).rejects.toThrow(/ENOSPC/);
    expect(h.files.size).toBe(0);
  });
});

describe('generateComposedMigrationFile — pair cleanup failure (#292)', () => {
  it('keeps the original error and names the file it could not remove', async () => {
    const up = join('m', `${TS}-Timescale.sql`);
    const h = harness(migration(), {
      failOn: join('m', `${TS}-Timescale.sql.down`),
      failRemove: true,
    });
    let thrown: unknown;
    try {
      await generateComposedMigrationFile(
        ds,
        { outDir: 'm', timestamp: TS, output: 'sql' },
        h.logger,
        h.writer,
        h.compose,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    const aggregate = thrown as AggregateError;
    expect(String((aggregate.errors[0] as Error).message)).toMatch(/ENOSPC/);
    expect(aggregate.message).toContain(`could not remove ${up}`);
  });
});

describe('nodeFileWriter — exclusive create (#292)', () => {
  it('creates a new file, refuses an existing one without touching it, and removes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tsdb-writer-'));
    try {
      const path = join(dir, 'm.sql');
      expect(nodeFileWriter.exists(path)).toBe(false);
      nodeFileWriter.create(path, 'NEW');
      expect(readFileSync(path, 'utf8')).toBe('NEW');
      writeFileSync(path, 'KEEP');
      expect(() => nodeFileWriter.create(path, 'CLOBBER')).toThrow(/EEXIST/);
      expect(readFileSync(path, 'utf8')).toBe('KEEP');
      nodeFileWriter.remove(path);
      expect(nodeFileWriter.exists(path)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
