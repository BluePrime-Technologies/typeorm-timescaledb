import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import type { DataSource, ObjectLiteral, Repository } from 'typeorm';
import { TimescaleError } from '@blueprime/timescaledb-core';
import { getTimeBucket } from '../src/query/getTimeBucket.js';
import { listChunks, listJobs } from '../src/runtime/info.js';

/**
 * Regressions for defects found in the pre-release audit. Each test pins a behaviour that was
 * previously wrong in a way no existing test covered.
 */

/** A repository stub that records the SQL/aliases a query would project, without a database. */
function stubRepo(): { repo: Repository<ObjectLiteral>; selects: Array<[string, string]> } {
  const selects: Array<[string, string]> = [];
  const qb = {
    select(expr: string, alias: string) {
      selects.push([expr, alias]);
      return this;
    },
    addSelect(expr: string, alias: string) {
      selects.push([expr, alias]);
      return this;
    },
    groupBy() {
      return this;
    },
    addGroupBy() {
      return this;
    },
    orderBy() {
      return this;
    },
    andWhere() {
      return this;
    },
    setParameters() {
      return this;
    },
    getRawMany: async () => [],
  };
  const repo = {
    metadata: { findColumnWithPropertyName: (p: string) => ({ databaseName: p }) },
    createQueryBuilder: () => qb,
  } as unknown as Repository<ObjectLiteral>;
  return { repo, selects };
}

describe('getTimeBucket — output alias hardening (audit)', () => {
  it('rejects an alias that would break out of TypeORM 0.3.x alias quoting (injection)', () => {
    // TypeORM 0.3.x quotes an alias WITHOUT escaping embedded double quotes, so an unvalidated
    // alias injected arbitrary select-list SQL. Aliases are now allow-listed like every other
    // identifier in this layer.
    const { repo } = stubRepo();
    const payload = `bucket" , (SELECT current_setting('is_superuser')) AS "pwned`;
    expect(() =>
      getTimeBucket(repo, 'ts', {
        interval: '1 hour',
        bucketAlias: payload,
        metrics: [{ alias: 'v', fn: 'avg', column: 'val' }],
      }),
    ).toThrow(TimescaleError);
  });

  it('rejects an injected METRIC alias too', () => {
    const { repo } = stubRepo();
    expect(() =>
      getTimeBucket(repo, 'ts', {
        interval: '1 hour',
        metrics: [{ alias: `x" , version() AS "leak`, fn: 'avg', column: 'val' }],
      }),
    ).toThrow(TimescaleError);
  });

  it('still accepts ordinary aliases', () => {
    const { repo, selects } = stubRepo();
    void getTimeBucket(repo, 'ts', {
      interval: '1 hour',
      bucketAlias: 'bucket',
      metrics: [{ alias: 'avg_value', fn: 'avg', column: 'val' }],
    });
    expect(selects.map(([, a]) => a)).toEqual(['bucket', 'avg_value']);
  });

  it('rejects a metric alias that collides with the bucket alias (silent column loss)', () => {
    // Postgres allows duplicate output names but a row object keeps only the last — the bucket
    // timestamp silently vanished from every row, with no error.
    const { repo } = stubRepo();
    expect(() =>
      getTimeBucket(repo, 'ts', {
        interval: '1 hour',
        bucketAlias: 'v',
        metrics: [{ alias: 'v', fn: 'avg', column: 'val' }],
      }),
    ).toThrow(/duplicate output alias/);
  });

  it('rejects two metrics sharing an alias', () => {
    const { repo } = stubRepo();
    expect(() =>
      getTimeBucket(repo, 'ts', {
        interval: '1 hour',
        metrics: [
          { alias: 'dup', fn: 'avg', column: 'a' },
          { alias: 'dup', fn: 'max', column: 'b' },
        ],
      }),
    ).toThrow(/duplicate output alias/);
  });
});

describe('info filters — schema scoping (audit)', () => {
  /** Capture the SQL + bound params a listing would run. */
  function captureDs(schema?: string): { ds: DataSource; calls: Array<[string, unknown[]]> } {
    const calls: Array<[string, unknown[]]> = [];
    const ds = {
      options: schema === undefined ? {} : { schema },
      query: async (sql: string, params: unknown[] = []) => {
        calls.push([sql, params]);
        return [];
      },
    } as unknown as DataSource;
    return { ds, calls };
  }

  it('scopes an UNQUALIFIED hypertable filter to the default schema, not every schema', async () => {
    // Previously only `hypertable_name = $1` was applied, so in a schema-per-tenant layout
    // listChunks({ hypertable: 'metrics' }) returned another tenant's chunks.
    const { ds, calls } = captureDs();
    await listChunks(ds, { hypertable: 'metrics' });
    const [sql, params] = calls[0]!;
    expect(sql).toContain('hypertable_schema =');
    expect(params).toEqual(['metrics', 'public']);
  });

  it('honours the DataSource schema for an unqualified name', async () => {
    const { ds, calls } = captureDs('tenant_a');
    await listJobs(ds, { hypertable: 'metrics' });
    expect(calls[0]![1]).toEqual(['metrics', 'tenant_a']);
  });

  it('still respects an explicitly qualified name', async () => {
    const { ds, calls } = captureDs('tenant_a');
    await listChunks(ds, { hypertable: 'other.metrics' });
    expect(calls[0]![1]).toEqual(['metrics', 'other']);
  });
});

describe('CLI argument handling (audit)', () => {
  it('treats -h/--help as help only when it LEADS the command line', async () => {
    // `check -d ds.ts -n --help` printed usage and exited 0, silently passing a CI drift gate.
    const { parseArgs } = await import('../src/cli/args.js');
    // A trailing --help must NOT be swallowed as help: it reaches parseArgs, which rejects it as an
    // unknown option rather than letting the command exit 0 without running.
    expect(() => parseArgs(['check', '-d', 'ds.ts', '--help'])).toThrow();
  });

  it('reports a missing -d file for a .js path, not only for .ts', async () => {
    const { classifyLoadError } = await import('../src/cli/load.js');
    const err = Object.assign(new Error(`Cannot find module 'dist/nope.js'`), {
      code: 'ERR_MODULE_NOT_FOUND',
    });
    const cliError = classifyLoadError(err, 'dist/nope.js');
    expect(cliError?.message).toMatch(/DataSource file not found/);
  });

  it('still does NOT claim "file not found" when the error is a missing npm package', async () => {
    const { classifyLoadError } = await import('../src/cli/load.js');
    // No path in the message → the -d file exists, a dependency it imports does not.
    const err = Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND' });
    expect(classifyLoadError(err, 'dist/data-source.js')).toBeUndefined();
  });
});

describe('runtime + query guards without prior coverage (audit)', () => {
  it('refuses origin/gapfill on a naive `timestamp` time column', async () => {
    // The bounds are emitted as TIMESTAMPTZ; PostgreSQL would coerce the column and reinterpret
    // every value in the session time zone, silently shifting bucket boundaries.
    const repo = {
      metadata: {
        findColumnWithPropertyName: (p: string) => ({ databaseName: p, type: 'timestamp' }),
      },
      createQueryBuilder: () => ({}),
    } as unknown as Repository<ObjectLiteral>;
    expect(() =>
      getTimeBucket(repo, 'ts', {
        interval: '1 hour',
        timeColumn: 'ts',
        metrics: [{ alias: 'v', fn: 'avg', column: 'val' }],
        origin: '2024-01-01',
      }),
    ).toThrow(/TIMESTAMPTZ/);
  });

  it('allows origin on a timestamptz time column', () => {
    const { repo } = stubRepo();
    expect(() =>
      getTimeBucket(repo, 'ts', {
        interval: '1 hour',
        metrics: [{ alias: 'v', fn: 'avg', column: 'val' }],
        origin: '2024-01-01',
      }),
    ).not.toThrow();
  });

  it('re-checks toolkit presence after a failure instead of caching "missing" forever', async () => {
    // Installing timescaledb_toolkit could not be picked up without restarting the process.
    const { assertToolkit } = await import('../src/query/toolkit.js');
    let calls = 0;
    const ds = {
      query: async () => {
        calls++;
        return calls === 1 ? [] : [{ '?column?': 1 }]; // absent, then installed
      },
    } as unknown as DataSource;

    await expect(assertToolkit(ds)).rejects.toThrow();
    await expect(assertToolkit(ds)).resolves.toBeUndefined(); // re-checked, now present
    expect(calls).toBe(2);
  });

  it("probes the toolkit on the CALLER's transaction, not a second pooled connection (#299)", async () => {
    const { assertToolkit } = await import('../src/query/toolkit.js');
    let pooled = 0;
    let onTx = 0;
    const ds = {
      query: async () => {
        pooled++;
        return [{ '?column?': 1 }];
      },
    } as unknown as DataSource;
    const txManager = {
      queryRunner: { isTransactionActive: true },
      query: async () => {
        onTx++;
        return [{ '?column?': 1 }];
      },
    };
    await assertToolkit(ds, txManager);
    expect([pooled, onTx]).toEqual([0, 1]);
    // a transactional success is NOT a DataSource-wide fact: the next call re-checks
    await assertToolkit(ds, txManager);
    expect([pooled, onTx]).toEqual([0, 2]);
    // a pooled success IS, and then serves every caller, transactional or not
    await assertToolkit(ds);
    await assertToolkit(ds);
    await assertToolkit(ds, txManager);
    expect([pooled, onTx]).toEqual([1, 2]);
  });

  it('a toolkit found only inside a rolled-back transaction does not poison the cache (#299)', async () => {
    const { assertToolkit } = await import('../src/query/toolkit.js');
    // The transaction ran CREATE EXTENSION timescaledb_toolkit, so its probe sees the extension;
    // then it rolls back and the pool (correctly) does not.
    const ds = { query: async () => [] } as unknown as DataSource;
    const txManager = {
      queryRunner: { isTransactionActive: true },
      query: async () => [{ '?column?': 1 }],
    };
    await expect(assertToolkit(ds, txManager)).resolves.toBeUndefined();
    await expect(assertToolkit(ds)).rejects.toMatchObject({ code: 'TSDB_TOOLKIT_MISSING' });
  });

  it('does not share an in-transaction probe with other callers, nor cache its failure', async () => {
    const { assertToolkit } = await import('../src/query/toolkit.js');
    let pooled = 0;
    const ds = {
      query: async () => {
        pooled++;
        return [{ '?column?': 1 }];
      },
    } as unknown as DataSource;
    const abortedTx = {
      queryRunner: { isTransactionActive: true },
      query: async () => {
        throw new Error('current transaction is aborted (25P02)');
      },
    };
    const inTx = assertToolkit(ds, abortedTx);
    const outside = assertToolkit(ds); // concurrent, NOT joined to the doomed transactional probe
    await expect(inTx).rejects.toThrow(/25P02/);
    await expect(outside).resolves.toBeUndefined();
    expect(pooled).toBe(1);
  });

  it('a manager outside a transaction still uses the shared, de-duplicated probe', async () => {
    const { assertToolkit } = await import('../src/query/toolkit.js');
    let pooled = 0;
    const ds = {
      query: async () => {
        pooled++;
        return [{ '?column?': 1 }];
      },
    } as unknown as DataSource;
    const plainManager = { queryRunner: undefined, query: async () => [] };
    await Promise.all([assertToolkit(ds, plainManager), assertToolkit(ds), assertToolkit(ds)]);
    expect(pooled).toBe(1);
  });

  it('rejects introspect() on an uninitialized DataSource with a typed error', async () => {
    const { introspect } = await import('../src/runtime/introspect.js');
    const ds = { isInitialized: false } as unknown as DataSource;
    await expect(introspect(ds)).rejects.toThrow(/must be initialized/);
  });
});
