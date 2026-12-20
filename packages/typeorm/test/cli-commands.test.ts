import 'reflect-metadata';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DataSource } from 'typeorm';
import type { Plan } from '@blueprime/timescaledb-core';
import {
  generateMigrationFile,
  runMigrationsCommand,
  revertMigrationCommand,
  statusCommand,
  exitCodeForStatus,
  readExistingTimescaleLayer,
  reportPlan,
  type FileWriter,
  type Logger,
} from '../src/cli/index.js';
import { Hypertable, TimeColumn, HypertablePrimaryKey } from '../src/index.js';

const TS = 1700000000000;

class Metric {}
Hypertable({ chunkInterval: '1 day' })(Metric);
TimeColumn()(Metric.prototype, 'time');
HypertablePrimaryKey()(Metric.prototype, 'time');

function initializedDataSource(): DataSource {
  return {
    isInitialized: true,
    entityMetadatas: [{ target: Metric, tableName: 'metrics', columns: [] }],
  } as unknown as DataSource;
}

function recordingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    logger: { log: (m) => lines.push(m), error: (m) => lines.push(`ERR:${m}`) },
  };
}

/** An in-memory exclusive writer: refuses an existing path, records every operation. */
function memoryWriter(preexisting: Record<string, string> = {}): {
  writer: FileWriter;
  files: Map<string, string>;
  dirs: string[];
  failOn?: string;
} {
  const files = new Map<string, string>(Object.entries(preexisting));
  const dirs: string[] = [];
  const state: { writer: FileWriter; files: Map<string, string>; dirs: string[]; failOn?: string } =
    {
      files,
      dirs,
      writer: {
        mkdirp: (d) => dirs.push(d),
        exists: (p) => files.has(p),
        create: (p, c) => {
          if (files.has(p)) throw Object.assign(new Error(`EEXIST: ${p}`), { code: 'EEXIST' });
          if (state.failOn === p) throw new Error(`ENOSPC: ${p}`);
          files.set(p, c);
        },
        remove: (p) => files.delete(p),
      },
    };
  return state;
}

describe('generateMigrationFile', () => {
  it('writes the rendered migration to {outDir}/{ts}-{name}.ts', () => {
    const { writer, files, dirs } = memoryWriter();

    const result = generateMigrationFile(
      initializedDataSource(),
      { outDir: 'migrations', timestamp: TS },
      writer,
    );
    if (result === null) throw new Error('expected a migration to be generated');

    const expectedPath = join('migrations', `${TS}-Timescale.ts`);
    expect(result.paths).toEqual([expectedPath]);
    expect(result.className).toBe(`Timescale${TS}`);
    expect(dirs).toContain('migrations');

    const content = files.get(expectedPath);
    expect(content).toContain(`export class Timescale${TS} implements MigrationInterface`);
    expect(content).toContain('create_hypertable');
    expect(content).toContain("import type { MigrationInterface, QueryRunner } from 'typeorm';");
  });

  it('uses a custom name prefix in both the file name and class', () => {
    const { writer } = memoryWriter();
    const result = generateMigrationFile(
      initializedDataSource(),
      { outDir: 'm', name: 'InitHypertables', timestamp: TS },
      writer,
    );
    if (result === null) throw new Error('expected a migration to be generated');
    expect(result.paths).toEqual([join('m', `${TS}-InitHypertables.ts`)]);
    expect(result.className).toBe(`InitHypertables${TS}`);
  });

  it('returns null and writes nothing when the DataSource has no hypertables', () => {
    const { writer, files } = memoryWriter();
    const ds = { isInitialized: true, entityMetadatas: [] } as unknown as DataSource;
    const result = generateMigrationFile(ds, { outDir: 'migrations', timestamp: TS }, writer);
    expect(result).toBeNull();
    expect(files.size).toBe(0);
  });

  it('returns null and writes nothing when everything declared already exists (#298)', () => {
    const { writer, files } = memoryWriter();
    const result = generateMigrationFile(
      initializedDataSource(),
      {
        outDir: 'migrations',
        timestamp: TS,
        existing: {
          hypertables: [
            { table: 'public.metrics', dimensions: [{ column: 'time', kind: 'time' }] },
          ],
          continuousAggregates: [],
        },
      },
      writer,
    );
    expect(result).toBeNull();
    expect(files.size).toBe(0);
  });

  it('writes output=sql as an up file and a separate .sql.down rollback (#298)', () => {
    const { writer, files } = memoryWriter();
    const result = generateMigrationFile(
      initializedDataSource(),
      { outDir: 'migrations', timestamp: TS, output: 'sql' },
      writer,
    );
    if (result === null) throw new Error('expected a migration to be generated');

    const up = join('migrations', `${TS}-Timescale.sql`);
    const down = join('migrations', `${TS}-Timescale.sql.down`);
    expect(result.paths).toEqual([up, down]);
    expect(result.className).toBe(`Timescale${TS}`);

    // One direction per file: running the .sql with psql must not also run the rollback.
    expect(files.get(up)).toContain('(UP)');
    expect(files.get(up)).toContain('create_hypertable');
    expect(files.get(up)).not.toContain('RAISE NOTICE');
    expect(files.get(down)).toContain('(DOWN)');
    expect(files.get(down)).not.toContain('create_hypertable');
    // Not a TS class — no import / class declaration.
    expect(files.get(up)).not.toContain('implements MigrationInterface');
  });

  it('defaults to a .ts file when output is omitted', () => {
    const { writer } = memoryWriter();
    const result = generateMigrationFile(
      initializedDataSource(),
      { outDir: 'migrations', timestamp: TS },
      writer,
    );
    if (result === null) throw new Error('expected a migration to be generated');
    expect(result.paths).toEqual([join('migrations', `${TS}-Timescale.ts`)]);
  });

  it('refuses to overwrite an existing migration, and leaves it untouched (#298)', () => {
    for (const output of ['ts', 'sql'] as const) {
      const path = join('migrations', `${TS}-Timescale.${output === 'ts' ? 'ts' : 'sql.down'}`);
      const { writer, files } = memoryWriter({ [path]: 'MINE' });
      expect(() =>
        generateMigrationFile(
          initializedDataSource(),
          { outDir: 'migrations', timestamp: TS, output },
          writer,
        ),
      ).toThrow(/Refusing to overwrite an existing migration/);
      // Nothing written, nothing clobbered — not even the half of the pair that was free.
      expect([...files.entries()]).toEqual([[path, 'MINE']]);
    }
  });

  it('removes the up file when its rollback cannot be created (#298)', () => {
    const state = memoryWriter();
    state.failOn = join('migrations', `${TS}-Timescale.sql.down`);
    expect(() =>
      generateMigrationFile(
        initializedDataSource(),
        { outDir: 'migrations', timestamp: TS, output: 'sql' },
        state.writer,
      ),
    ).toThrow(/ENOSPC/);
    expect(state.files.size).toBe(0);
  });
});

describe('runMigrationsCommand', () => {
  it('reports applied migrations', async () => {
    const { logger, lines } = recordingLogger();
    const ds = {
      runMigrations: async () => [{ name: 'CreateMetrics1700000000000' }],
    } as unknown as DataSource;
    await runMigrationsCommand(ds, logger);
    expect(lines[0]).toContain('Applied 1 migration(s)');
    expect(lines[0]).toContain('CreateMetrics1700000000000');
  });

  it('reports when nothing is pending', async () => {
    const { logger, lines } = recordingLogger();
    const ds = { runMigrations: async () => [] } as unknown as DataSource;
    await runMigrationsCommand(ds, logger);
    expect(lines[0]).toBe('No pending migrations.');
  });
});

describe('revertMigrationCommand', () => {
  it('calls undoLastMigration and logs', async () => {
    const { logger, lines } = recordingLogger();
    let called = false;
    const ds = {
      undoLastMigration: async () => {
        called = true;
      },
    } as unknown as DataSource;
    await revertMigrationCommand(ds, logger);
    expect(called).toBe(true);
    expect(lines[0]).toContain('Reverted');
  });
});

describe('statusCommand', () => {
  it('returns and reports pending state', async () => {
    const { logger, lines } = recordingLogger();
    const pendingDs = { showMigrations: async () => true } as unknown as DataSource;
    expect(await statusCommand(pendingDs, logger)).toBe(true);
    expect(lines[0]).toContain('pending');

    const cleanDs = { showMigrations: async () => false } as unknown as DataSource;
    const { logger: l2, lines: lines2 } = recordingLogger();
    expect(await statusCommand(cleanDs, l2)).toBe(false);
    expect(lines2[0]).toContain('applied');
  });

  it('maps pending migrations to exit 2, so status works as a CI gate (#298)', () => {
    expect(exitCodeForStatus(true)).toBe(2);
    expect(exitCodeForStatus(false)).toBe(0);
  });
});

describe('readExistingTimescaleLayer (#298)', () => {
  /** A DataSource whose query runner answers the extension probe with `extension`, then `next`. */
  const fakeDs = (extension: unknown[], next: () => unknown): DataSource => {
    const runner = {
      connect: async () => undefined,
      startTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      release: async () => undefined,
      query: async (sql: string) =>
        sql.startsWith('SET ') ? [] : sql.includes('pg_extension') ? extension : next(),
    };
    return { isInitialized: true, createQueryRunner: () => runner } as unknown as DataSource;
  };

  it('reads a database without the extension as having no TimescaleDB objects', async () => {
    const ds = fakeDs([], () => {
      throw new Error('must not read the catalog');
    });
    await expect(readExistingTimescaleLayer(ds)).resolves.toEqual({
      hypertables: [],
      continuousAggregates: [],
    });
  });

  it('propagates every other failure rather than reading it as an empty database', async () => {
    // An empty state would make every down claim objects it never created, so a permission or
    // connection error must stop generation, not be swallowed.
    const denied = Object.assign(new Error('permission denied for schema _timescaledb_catalog'), {
      code: '42501',
    });
    const ds = fakeDs([{ extversion: '2.18.0' }], () => {
      throw denied;
    });
    await expect(readExistingTimescaleLayer(ds)).rejects.toThrow(/permission denied/);
  });
});

describe('reportPlan', () => {
  it('reports no drift and returns false for an empty plan', () => {
    const { logger, lines } = recordingLogger();
    const plan: Plan = { steps: [] };
    expect(reportPlan(plan, logger)).toBe(false);
    expect(lines[0]).toContain('No drift detected');
  });

  it('prints the drift preview and returns true for a non-empty plan (the CI-gate signal)', () => {
    const { logger, lines } = recordingLogger();
    const plan: Plan = {
      steps: [
        {
          operation: { kind: 'renameHypertable', from: 'public.old_m', to: 'public.m' },
          safety: 'online-safe',
          reason: 'catalog-only, reversible',
        },
      ],
    };
    expect(reportPlan(plan, logger)).toBe(true);
    expect(lines[0]).toContain('Drift detected');
    expect(lines[0]).toContain('public.old_m');
  });
});
