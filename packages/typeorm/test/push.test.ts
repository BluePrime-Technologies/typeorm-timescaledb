import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import type { DataSource } from 'typeorm';
import {
  parseArgs,
  CliError,
  pushCommand,
  checkCommand,
  reportPlan,
  exitCodeForPush,
  type Logger,
} from '../src/cli/index.js';
import {
  pushSchema,
  applyDirect,
  Hypertable,
  TimeColumn,
  HypertablePrimaryKey,
  ContinuousAggregate,
  BucketColumn,
  GroupColumn,
  TimescaleError,
  TimescaleErrorCode,
  AggregateColumn,
} from '../src/index.js';
import { classifyOperation } from '@blueprime/timescaledb-core';

/**
 * `push` argument contract. The load-bearing property is that the DESTRUCTIVE direction is the one
 * you must ask for: no flag combination should ever converge a database implicitly.
 */
describe('push — CLI argument contract', () => {
  it('previews by default: `apply` is false unless --apply is passed', () => {
    const a = parseArgs(['push', '-d', 'ds.ts']);
    expect(a.command).toBe('push');
    expect(a.apply).toBe(false);
    expect(a.allowDrops).toBe(false);
    expect(a.allowRefused).toBe(false);
  });

  it('sets apply only for --apply', () => {
    expect(parseArgs(['push', '-d', 'ds.ts', '--apply']).apply).toBe(true);
  });

  it('keeps the two opt-in gates independent', () => {
    // A reversible policy removal and a refuse-by-default operation are different risks; granting
    // one must never grant the other.
    const drops = parseArgs(['push', '-d', 'ds.ts', '--allow-drops']);
    expect(drops.allowDrops).toBe(true);
    expect(drops.allowRefused).toBe(false);

    const refused = parseArgs(['push', '-d', 'ds.ts', '--allow-refused']);
    expect(refused.allowRefused).toBe(true);
    expect(refused.allowDrops).toBe(false);

    const both = parseArgs(['push', '-d', 'ds.ts', '--allow-drops', '--allow-refused', '--apply']);
    expect([both.allowDrops, both.allowRefused, both.apply]).toEqual([true, true, true]);
  });

  it('does NOT swallow the following token as a boolean flag value', () => {
    // `--apply -d ds.ts` must not read `-d` as the value of `--apply`.
    const a = parseArgs(['push', '--apply', '-d', 'ds.ts']);
    expect(a.apply).toBe(true);
    expect(a.dataSource).toBe('ds.ts');
  });

  it('rejects a value passed to a boolean flag', () => {
    expect(() => parseArgs(['push', '-d', 'ds.ts', '--apply=true'])).toThrow(CliError);
  });

  it('rejects push-only flags on another verb instead of ignoring them', () => {
    // Silently ignoring them would let someone believe they had authorized something they had not.
    for (const flag of ['--apply', '--allow-drops', '--allow-refused']) {
      expect(() => parseArgs(['check', '-d', 'ds.ts', flag])).toThrow(/only valid for 'push'/);
    }
  });

  it('still accepts the pre-existing verbs and options unchanged', () => {
    expect(parseArgs(['generate', '-d', 'ds.ts', '--output', 'sql']).output).toBe('sql');
    expect(parseArgs(['check', '-d', 'ds.ts']).command).toBe('check');
  });
});

describe('pushSchema — preview vs apply', () => {
  /** A DataSource stub that records whether ANY query ran, so "preview mutates nothing" is provable. */
  function stubDs(hypertables: string[] = []): { ds: DataSource; queries: string[] } {
    const queries: string[] = [];
    const rows = (sql: string): unknown[] => {
      if (sql.includes('pg_extension')) return [{ extversion: '2.18.0' }];
      if (sql.includes('timescaledb_information.hypertables') && sql.includes('ORDER BY'))
        return hypertables.map((h) => ({
          hypertable_schema: h.split('.')[0],
          hypertable_name: h.split('.')[1],
        }));
      return [];
    };
    const runner = {
      connect: async () => {},
      startTransaction: async () => {},
      commitTransaction: async () => {},
      rollbackTransaction: async () => {},
      release: async () => {},
      get isTransactionActive() {
        return false;
      },
      query: async (sql: string) => {
        queries.push(sql);
        return rows(sql);
      },
    };
    const ds = {
      isInitialized: true,
      options: {},
      entityMetadatas: [{ target: Metric, tableName: 'metric', columns: [] }],
      createQueryRunner: () => runner,
    } as unknown as DataSource;
    return { ds, queries };
  }

  class Metric {}
  Hypertable({ chunkInterval: '1 day' })(Metric);
  TimeColumn()(Metric.prototype, 'ts');
  HypertablePrimaryKey()(Metric.prototype, 'ts');

  it('computes drift but writes NOTHING without apply', async () => {
    const { ds, queries } = stubDs(); // DB has no hypertables -> the entity is drift
    const result = await pushSchema(ds);

    expect(result.plan.steps.length).toBeGreaterThan(0); // drift detected
    expect(result.applied).toBe(false);
    expect(result.statements).toEqual([]);
    // every query issued was a READ; nothing mutating was sent
    expect(queries.some((q) => /create_hypertable|add_retention|ALTER TABLE/i.test(q))).toBe(false);
  });

  it('applies when asked, routing statements through the engine', async () => {
    const { ds, queries } = stubDs();
    const result = await pushSchema(ds, { apply: true });

    expect(result.applied).toBe(true);
    expect(result.statements.length).toBeGreaterThan(0);
    expect(queries.some((q) => q.includes('create_hypertable'))).toBe(true);
  });

  it('reports no drift and applies nothing when the database already matches', async () => {
    const { ds, queries } = stubDs(['public.metric']);
    const before = queries.length;
    const result = await pushSchema(ds, { apply: true });
    // introspect still reads, but an empty plan must short-circuit before any write
    expect(result.applied).toBe(false);
    expect(result.statements).toEqual([]);
    expect(queries.slice(before).some((q) => /create_hypertable/i.test(q))).toBe(false);
  });
});

// ── Fail fast on a missing timescaledb extension ──────────────────────────────────────────────
// checkCommand -> pushSchema -> introspect() is the actual path a `check` CLI run takes. Before
// introspect()'s fix, this surfaced whatever raw error the first catalog query happened to throw;
// proving it here (not just at the introspect() unit level) pins the behavior a `check` user
// actually sees.
describe('pushSchema / checkCommand — missing timescaledb extension', () => {
  class MissingExt {}
  Hypertable({ chunkInterval: '1 day' })(MissingExt);
  TimeColumn()(MissingExt.prototype, 'ts');
  HypertablePrimaryKey()(MissingExt.prototype, 'ts');

  function dsWithoutExtension(): DataSource {
    const runner = {
      connect: async () => {},
      startTransaction: async () => {},
      rollbackTransaction: async () => {},
      release: async () => {},
      get isTransactionActive() {
        return true;
      },
      query: async (sql: string) => (sql.includes('pg_extension') ? [] : []),
    };
    return {
      isInitialized: true,
      options: {},
      entityMetadatas: [{ target: MissingExt, tableName: 'missing_ext', columns: [] }],
      createQueryRunner: () => runner,
    } as unknown as DataSource;
  }

  it('pushSchema rejects with TimescaleError(TIMESCALEDB_MISSING), not a raw DB error', async () => {
    const ds = dsWithoutExtension();
    try {
      await pushSchema(ds);
      throw new Error('expected TIMESCALEDB_MISSING');
    } catch (e) {
      expect((e as InstanceType<typeof TimescaleError>).code).toBe(
        TimescaleErrorCode.TIMESCALEDB_MISSING,
      );
      expect((e as Error).message).toContain('CREATE EXTENSION timescaledb');
    }
  });

  it('checkCommand propagates the same typed error rather than swallowing it', async () => {
    const logger: Logger = { log: () => {}, error: () => {} };
    await expect(checkCommand(dsWithoutExtension(), logger)).rejects.toMatchObject({
      code: TimescaleErrorCode.TIMESCALEDB_MISSING,
    });
  });
});

describe('pushSchema — the two safety gates are actually forwarded', () => {
  /**
   * These pin the WIRING, not just the parsing. Before them, deleting `allowDrops` from the
   * diffSchemaState call — or inverting the allowRefused spread — left the whole suite green.
   */
  class Bare {}
  Hypertable({ chunkInterval: '1 day' })(Bare); // declares NO retention
  TimeColumn()(Bare.prototype, 'ts');
  HypertablePrimaryKey()(Bare.prototype, 'ts');

  /** A DataSource whose live schema has a hypertable WITH a retention policy. */
  function dsWithRetention(): { ds: DataSource; queries: string[] } {
    const queries: string[] = [];
    const runner = {
      connect: async () => {},
      startTransaction: async () => {},
      commitTransaction: async () => {},
      rollbackTransaction: async () => {},
      release: async () => {},
      get isTransactionActive() {
        return false;
      },
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('pg_extension')) return [{ extversion: '2.18.0' }];
        if (sql.includes('timescaledb_information.hypertables'))
          return [{ hypertable_schema: 'public', hypertable_name: 'bare' }];
        if (sql.includes('timescaledb_information.dimensions'))
          return [
            {
              hypertable_schema: 'public',
              hypertable_name: 'bare',
              dimension_number: 1,
              column_name: 'ts',
              dimension_type: 'Time',
              time_interval: '1 day',
              integer_interval: null,
              num_partitions: null,
            },
          ];
        if (sql.includes('timescaledb_information.jobs'))
          return [
            {
              proc_name: 'policy_retention',
              schedule_interval: '1 day',
              hypertable_schema: 'public',
              hypertable_name: 'bare',
              mat_hypertable_id: null,
              config: { drop_after: '30 days' },
            },
          ];
        return [];
      },
    };
    const ds = {
      isInitialized: true,
      options: {},
      entityMetadatas: [{ target: Bare, tableName: 'bare', columns: [] }],
      createQueryRunner: () => runner,
    } as unknown as DataSource;
    return { ds, queries };
  }

  it('does NOT emit a policy removal without allowDrops', async () => {
    const { ds } = dsWithRetention();
    const { plan } = await pushSchema(ds);
    expect(plan.steps.some((s) => s.operation.kind === 'removeRetentionPolicy')).toBe(false);
  });

  it('DOES emit the removal when allowDrops is forwarded', async () => {
    // Fails if `allowDrops` stops reaching diffSchemaState.
    const { ds } = dsWithRetention();
    const { plan } = await pushSchema(ds, { allowDrops: true });
    expect(plan.steps.some((s) => s.operation.kind === 'removeRetentionPolicy')).toBe(true);
  });

  /** Live DB retains 365 days; the entity declares 30 — a SHORTENING alter, refuse-by-default. */
  class Shrinking {}
  Hypertable({ chunkInterval: '1 day', retention: { dropAfter: '30 days' } })(Shrinking);
  TimeColumn()(Shrinking.prototype, 'ts');
  HypertablePrimaryKey()(Shrinking.prototype, 'ts');

  function dsShrinking(): { ds: DataSource; queries: string[] } {
    const queries: string[] = [];
    const runner = {
      connect: async () => {},
      startTransaction: async () => {},
      commitTransaction: async () => {},
      rollbackTransaction: async () => {},
      release: async () => {},
      get isTransactionActive() {
        return false;
      },
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('pg_extension')) return [{ extversion: '2.18.0' }];
        if (sql.includes('timescaledb_information.hypertables'))
          return [{ hypertable_schema: 'public', hypertable_name: 'shrinking' }];
        if (sql.includes('timescaledb_information.dimensions'))
          return [
            {
              hypertable_schema: 'public',
              hypertable_name: 'shrinking',
              dimension_number: 1,
              column_name: 'ts',
              dimension_type: 'Time',
              time_interval: '1 day',
              integer_interval: null,
              num_partitions: null,
            },
          ];
        if (sql.includes('timescaledb_information.jobs'))
          return [
            {
              proc_name: 'policy_retention',
              schedule_interval: '1 day',
              hypertable_schema: 'public',
              hypertable_name: 'shrinking',
              mat_hypertable_id: null,
              config: { drop_after: '365 days' },
            },
          ];
        return [];
      },
    };
    const ds = {
      isInitialized: true,
      options: {},
      entityMetadatas: [{ target: Shrinking, tableName: 'shrinking', columns: [] }],
      createQueryRunner: () => runner,
    } as unknown as DataSource;
    return { ds, queries };
  }

  it('pushSchema WITHHOLDS the refuse-by-default permission unless allowRefused is passed', async () => {
    // Goes through pushSchema (not applyDirect directly), so inverting the conditional spread in
    // push.ts is caught. Mutation-verified: hardcoding allowRefuseByDefault:true fails this test.
    const { ds, queries } = dsShrinking();
    const preview = await pushSchema(ds);
    expect(preview.plan.steps.map((s) => s.safety)).toContain('refuse-by-default');

    await expect(pushSchema(ds, { apply: true })).rejects.toThrow(/refuse-by-default/);
    expect(queries.some((q) => /add_retention_policy/i.test(q))).toBe(false); // nothing ran
  });

  // #324: a policy ADDED where there was none shortens retention from infinite — the
  // remove-then-add two-step that used to walk around the shortening gate. Same gate, same flag.
  it('pushSchema refuses ADDING a retention policy unless allowRefused is passed (#324)', async () => {
    // The live table has no retention policy; Shrinking declares 30 days.
    const queries: string[] = [];
    const runner = {
      connect: async () => {},
      startTransaction: async () => {},
      commitTransaction: async () => {},
      rollbackTransaction: async () => {},
      release: async () => {},
      get isTransactionActive() {
        return false;
      },
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('pg_extension')) return [{ extversion: '2.18.0' }];
        if (sql.includes('timescaledb_information.hypertables'))
          return [{ hypertable_schema: 'public', hypertable_name: 'shrinking' }];
        if (sql.includes('timescaledb_information.dimensions'))
          return [
            {
              hypertable_schema: 'public',
              hypertable_name: 'shrinking',
              dimension_number: 1,
              column_name: 'ts',
              dimension_type: 'Time',
              time_interval: '1 day',
              integer_interval: null,
              num_partitions: null,
            },
          ];
        return [];
      },
    };
    const ds = {
      isInitialized: true,
      options: {},
      entityMetadatas: [{ target: Shrinking, tableName: 'shrinking', columns: [] }],
      createQueryRunner: () => runner,
    } as unknown as DataSource;

    const preview = await pushSchema(ds);
    expect(preview.plan.steps.map((s) => [s.operation.kind, s.safety])).toEqual([
      ['addRetentionPolicy', 'refuse-by-default'],
    ]);
    await expect(pushSchema(ds, { apply: true })).rejects.toThrow(/addRetentionPolicy/);
    expect(queries.some((q) => /add_retention_policy/i.test(q))).toBe(false); // nothing ran

    const granted = await pushSchema(ds, { apply: true, allowRefused: true });
    expect(granted.applied).toBe(true);
    expect(queries.some((q) => /add_retention_policy/i.test(q))).toBe(true);
  });

  it('pushSchema GRANTS it when allowRefused is passed', async () => {
    const { ds, queries } = dsShrinking();
    const result = await pushSchema(ds, { apply: true, allowRefused: true });
    expect(result.applied).toBe(true);
    expect(queries.some((q) => /add_retention_policy/i.test(q))).toBe(true);
  });

  it('refuses a refuse-by-default step unless allowRefused is forwarded', async () => {
    // A SHORTENING retention alter classifies refuse-by-default (the next run drops retained
    // chunks). applyDirect must reject it — proving `allowRefused` reaches it, and that omitting
    // the flag genuinely withholds the permission.
    const plan = {
      steps: [
        {
          operation: {
            kind: 'alterRetentionPolicy' as const,
            table: 'public.bare',
            from: '365 days',
            to: '30 days',
          },
          ...classifyOperation({
            kind: 'alterRetentionPolicy',
            table: 'public.bare',
            from: '365 days',
            to: '30 days',
          }),
        },
      ],
    };
    expect(plan.steps[0]!.safety).toBe('refuse-by-default'); // premise holds

    const { ds, queries } = dsWithRetention();
    await expect(applyDirect(ds, plan)).rejects.toThrow(/refuse-by-default/);
    expect(queries.some((q) => /add_retention_policy/i.test(q))).toBe(false); // nothing ran

    await expect(applyDirect(ds, plan, { allowRefuseByDefault: true })).resolves.toBeDefined();
  });
});

describe('pushCommand — the exit-code contract', () => {
  const fakeLogger = (): { logger: Logger; lines: string[] } => {
    const lines: string[] = [];
    return { logger: { log: (m) => lines.push(m), error: (m) => lines.push(m) }, lines };
  };

  class Conv {}
  Hypertable({ chunkInterval: '1 day' })(Conv);
  TimeColumn()(Conv.prototype, 'ts');
  HypertablePrimaryKey()(Conv.prototype, 'ts');

  /** `hypertables` non-empty ⇒ the DB already matches the entity ⇒ no drift. */
  function ds(converged: boolean): DataSource {
    const runner = {
      connect: async () => {},
      startTransaction: async () => {},
      commitTransaction: async () => {},
      rollbackTransaction: async () => {},
      release: async () => {},
      get isTransactionActive() {
        return false;
      },
      query: async (sql: string) => {
        if (sql.includes('pg_extension')) return [{ extversion: '2.18.0' }];
        if (sql.includes('timescaledb_information.hypertables'))
          return converged ? [{ hypertable_schema: 'public', hypertable_name: 'conv' }] : [];
        if (converged && sql.includes('timescaledb_information.dimensions'))
          return [
            {
              hypertable_schema: 'public',
              hypertable_name: 'conv',
              dimension_number: 1,
              column_name: 'ts',
              dimension_type: 'Time',
              time_interval: '1 day',
              integer_interval: null,
              num_partitions: null,
            },
          ];
        return [];
      },
    };
    return {
      isInitialized: true,
      options: {},
      entityMetadatas: [{ target: Conv, tableName: 'conv', columns: [] }],
      createQueryRunner: () => runner,
    } as unknown as DataSource;
  }

  it("returns 'no-drift' (exit 0) when the database already matches", async () => {
    const { logger, lines } = fakeLogger();
    expect(await pushCommand(ds(true), logger)).toBe('no-drift');
    expect(lines.join('\n')).toMatch(/No drift detected/);
  });

  it("returns 'previewed' (exit 2) when there is drift and nothing was applied", async () => {
    // Exit 2 is a public, script-facing contract: "there is drift and I did not touch it".
    const { logger, lines } = fakeLogger();
    expect(await pushCommand(ds(false), logger)).toBe('previewed');
    expect(lines.join('\n')).toMatch(/Preview only — nothing was applied/);
    expect(lines.join('\n')).toMatch(/--apply/);
  });

  it("returns 'applied' (exit 0) after converging", async () => {
    const { logger, lines } = fakeLogger();
    expect(await pushCommand(ds(false), logger, { apply: true })).toBe('applied');
    expect(lines.join('\n')).toMatch(/Applied \d+ statement/);
  });

  it("never reports 'applied' for a preview", async () => {
    const { logger } = fakeLogger();
    expect(await pushCommand(ds(false), logger)).not.toBe('applied');
  });
});

// ── The absent-list advisory (the honesty gate for option B) ─────────────────────────────────
// CAGGs cannot be discovered from a DataSource, so `check`/`push` only see them when the list is
// passed. If forgetting to pass it produced a silent clean run, the explicit-list design would just
// relocate the false-green it was chosen to close. So an OMITTED list must say so.
describe('pushSchema / checkCommand — continuous-aggregate advisory', () => {
  class Conv2 {}
  Hypertable({ chunkInterval: '1 day' })(Conv2);
  TimeColumn()(Conv2.prototype, 'ts');
  HypertablePrimaryKey()(Conv2.prototype, 'ts');

  /** A converged database with no CAGGs. */
  function convergedDs(): DataSource {
    const runner = {
      connect: async () => {},
      startTransaction: async () => {},
      commitTransaction: async () => {},
      rollbackTransaction: async () => {},
      release: async () => {},
      get isTransactionActive() {
        return false;
      },
      query: async (sql: string) => {
        if (sql.includes('pg_extension')) return [{ extversion: '2.18.0' }];
        if (sql.includes('timescaledb_information.hypertables'))
          return [{ hypertable_schema: 'public', hypertable_name: 'conv2' }];
        if (sql.includes('timescaledb_information.dimensions'))
          return [
            {
              hypertable_schema: 'public',
              hypertable_name: 'conv2',
              dimension_number: 1,
              column_name: 'ts',
              dimension_type: 'Time',
              time_interval: '1 day',
              integer_interval: null,
              num_partitions: null,
            },
          ];
        return [];
      },
    };
    return {
      isInitialized: true,
      options: {},
      entityMetadatas: [{ target: Conv2, tableName: 'conv2', columns: [] }],
      createQueryRunner: () => runner,
    } as unknown as DataSource;
  }

  const advisoryObjects = (plan: { advisories?: readonly { object: string }[] }): string[] =>
    (plan.advisories ?? []).map((a) => a.object);

  const fakeLogger = (): { logger: Logger; lines: string[] } => {
    const lines: string[] = [];
    return {
      logger: {
        log: (m: string) => lines.push(m),
        // These paths report through `log`; an `error` call would be a change worth failing on.
        error: (m: string) => {
          throw new Error(`unexpected logger.error: ${m}`);
        },
      },
      lines,
    };
  };

  it('warns that NOTHING was compared when the list is omitted', async () => {
    const { plan } = await pushSchema(convergedDs());
    expect(advisoryObjects(plan)).toContain('(all continuous aggregates)');
    expect(plan.advisories?.[0]?.detail).toMatch(/NONE were compared/);
  });

  it('does not repeat itself: the umbrella advisory suppresses the per-view ones', async () => {
    // The diff also names each live-but-undeclared aggregate (for callers composing the pipeline by
    // hand). Through pushSchema with an OMITTED list, both fire and say the same thing — a project
    // with 12 aggregates got 13 paragraphs for one fact.
    const { plan } = await pushSchema(convergedDs());
    const notCompared = (plan.advisories ?? []).filter((a) => a.kind === 'not-compared');
    expect(notCompared).toHaveLength(1);
    expect(notCompared[0]?.object).toBe('(all continuous aggregates)');
  });

  it('does NOT warn when an empty list is passed — that is an affirmative "there are none"', async () => {
    const { plan } = await pushSchema(convergedDs(), { continuousAggregates: [] });
    expect(plan.advisories).toBeUndefined();
  });

  it('does NOT warn when a list is passed', async () => {
    class Reading2 {}
    Hypertable({ chunkInterval: '1 day' })(Reading2);
    TimeColumn()(Reading2.prototype, 'ts');
    HypertablePrimaryKey()(Reading2.prototype, 'ts');

    const ds = convergedDs() as unknown as { entityMetadatas: unknown[] };
    ds.entityMetadatas = [
      ...ds.entityMetadatas,
      { target: Reading2, tableName: 'reading2', columns: [] },
    ];
    class Hourly {}
    ContinuousAggregate({ name: 'hourly2', source: Reading2, bucket: '1 hour' })(Hourly);
    BucketColumn()(Hourly.prototype, 'bucket');
    AggregateColumn({ fn: 'count' })(Hourly.prototype, 'n');

    const { plan } = await pushSchema(ds as unknown as DataSource, {
      continuousAggregates: [Hourly],
    });
    expect(advisoryObjects(plan)).not.toContain('(all continuous aggregates)');
  });

  it('surfaces the advisory through `check`, which still exits clean (it is not drift)', async () => {
    const { logger, lines } = fakeLogger();
    const drift = await checkCommand(convergedDs(), logger);
    expect(drift).toBe(false); // informational only — a missing list is not itself drift
    const out = lines.join('\n');
    expect(out).toMatch(/No drift detected/);
    expect(out).toMatch(/Not compared:/);
    expect(out).toMatch(/NONE were compared/);
  });

  it('exitCodeForPush: applied-with-drift is NOT 0', () => {
    // Found by BOTH external reviewers, independently. Blocking advisories were only treated as
    // drift when the plan was EMPTY; with executable steps present, push applied them, returned
    // 'applied', printed "the database now matches your entities", and exited 0 — while a
    // not-expressible divergence was still there. An affirmative false claim is worse than silence.
    expect(exitCodeForPush('applied-with-drift')).not.toBe(0);
    expect(exitCodeForPush('previewed')).not.toBe(0);
    expect(exitCodeForPush('applied')).toBe(0);
    expect(exitCodeForPush('no-drift')).toBe(0);
  });

  it('reports drift for a not-expressible advisory even with zero steps', () => {
    // The distinction that keeps `check` honest: "I chose not to compare this" exits 0,
    // "this HAS diverged and I cannot fix it" must not.
    const { logger, lines } = fakeLogger();
    const drift = reportPlan(
      {
        steps: [],
        advisories: [
          { kind: 'not-expressible', object: 'public.h', detail: 'refresh policy differs' },
        ],
      },
      logger,
    );
    expect(drift).toBe(true);
    const out = lines.join('\n');
    expect(out).not.toMatch(/No drift detected/);
    expect(out).toMatch(/Not auto-converged:/);
    expect(out).toMatch(/cannot converge automatically/);
  });
});

describe('reportPlan — lint findings reach the user', () => {
  const fakeLogger2 = (): { logger: Logger; lines: string[] } => {
    const lines: string[] = [];
    return {
      logger: { log: (m: string) => lines.push(m), error: (m: string) => lines.push(m) },
      lines,
    };
  };

  it('prints lint findings alongside the plan preview', () => {
    // A linter nobody runs is worthless, so it is wired into the verb people already use rather
    // than hidden behind a separate command they have to remember.
    const { logger, lines } = fakeLogger2();
    const operation = { kind: 'renameHypertable' as const, from: 'public.a', to: 'public.b' };
    reportPlan({ steps: [{ operation, ...classifyOperation(operation) }] }, logger);
    const out = lines.join('\n');
    expect(out).toMatch(/TSDB002/);
    expect(out).toMatch(/ACCESS EXCLUSIVE/);
  });

  it('stays silent on a clean plan rather than printing "no findings" every time', () => {
    // Printing a reassurance on every clean run trains people to skip the section — so when it is
    // NOT empty, they skip that too.
    const { logger, lines } = fakeLogger2();
    reportPlan({ steps: [] }, logger);
    expect(lines.join('\n')).not.toMatch(/lint/i);
  });

  it('does not let a lint finding change the drift verdict', () => {
    // The linter INFORMS; the safety gate BLOCKS. Making findings blocking would either make push
    // unusable or train people to pass an override by reflex.
    const { logger } = fakeLogger2();
    const operation = { kind: 'renameHypertable' as const, from: 'public.a', to: 'public.b' };
    const drift = reportPlan({ steps: [{ operation, ...classifyOperation(operation) }] }, logger);
    expect(drift).toBe(true); // drift because there ARE steps, not because lint complained
    const { logger: l2 } = fakeLogger2();
    expect(reportPlan({ steps: [] }, l2)).toBe(false);
  });
});

describe('lint reaches BOTH verbs, not just check', () => {
  const lg = (): { logger: Logger; lines: string[] } => {
    const lines: string[] = [];
    return {
      logger: { log: (m: string) => lines.push(m), error: (m: string) => lines.push(m) },
      lines,
    };
  };

  it('check prints lint findings with the plan', () => {
    const { logger, lines } = lg();
    const operation = { kind: 'renameHypertable' as const, from: 'public.a', to: 'public.b' };
    reportPlan({ steps: [{ operation, ...classifyOperation(operation) }] }, logger);
    const out = lines.join('\n');
    expect(out).toMatch(/TSDB002/);
    expect(out).toMatch(/ACCESS EXCLUSIVE/);
  });

  it('push prints them too — it was the verb that CHANGES the database and linted nothing', async () => {
    // Red-team CRITICAL. The lint lived inside reportPlan, which only `check` calls; `push` has its
    // own formatPlanPreview path, so the DESTRUCTIVE verb ran no analysis at all — exactly
    // backwards, and the PR claimed the opposite. Both verbs now share one lint-aware formatter, so
    // a third call site cannot quietly skip it either.
    class LintMetric {}
    Hypertable({ chunkInterval: '1 day', retention: { dropAfter: '30 days' } })(LintMetric);
    TimeColumn()(LintMetric.prototype, 'ts');
    HypertablePrimaryKey()(LintMetric.prototype, 'ts');

    const runner = {
      connect: async () => {},
      startTransaction: async () => {},
      commitTransaction: async () => {},
      rollbackTransaction: async () => {},
      release: async () => {},
      get isTransactionActive() {
        return false;
      },
      query: async (sql: string) =>
        sql.includes('pg_extension') ? [{ extversion: '2.18.0' }] : [],
    };
    const ds = {
      isInitialized: true,
      options: {},
      entityMetadatas: [{ target: LintMetric, tableName: 'lint_metric', columns: [] }],
      createQueryRunner: () => runner,
    } as unknown as DataSource;

    const { logger, lines } = lg();
    await pushCommand(ds, logger, { continuousAggregates: [] });
    // Two steps target the same table (create + retention), so TSDB010 fires — proving the lint ran
    // on the push path, not merely that some text was printed.
    expect(lines.join('\n')).toMatch(/TSDB010/);
  });
});

describe('pushCommand — the original failure is never replaced by the diagnostic re-introspect', () => {
  // The recovery call that prints the plan after a failed apply was unguarded. Whenever the
  // original failure had also broken the connection — the common case, since it is usually a
  // database error — the re-introspect threw and THAT error propagated. The user saw a second,
  // unrelated failure and the actual cause was gone.
  it('rethrows the apply error, not the error from the failed recovery introspect', async () => {
    let call = 0;
    const boom = new Error('the real failure: permission denied for schema public');
    const ds = {
      isInitialized: true,
      createQueryRunner: () => {
        call += 1;
        // First call = the apply (fails). Second = the diagnostic re-introspect (also fails,
        // because the connection is gone).
        throw call === 1 ? boom : new Error('Connection terminated unexpectedly');
      },
    } as unknown as Parameters<typeof pushCommand>[0];

    const logger = { log: () => undefined, error: () => undefined };
    await expect(pushCommand(ds, logger, { apply: true })).rejects.toThrow(
      'the real failure: permission denied for schema public',
    );
  });
});

describe('pushSchema — drifted continuous aggregate: advise | plan | apply', () => {
  // A DataSource stub whose CAGG catalog row carries a definition that does NOT match the
  // declaration below (1 day in the database vs 1 hour declared), plus one hypertable of unrelated
  // drift so we can prove the rest of the plan still applies.
  function stubDs(): { ds: DataSource; queries: string[] } {
    const queries: string[] = [];
    const rows = (sql: string): unknown[] => {
      if (sql.includes('pg_extension')) return [{ extversion: '2.29.1' }];
      if (sql.includes('timescaledb_information.hypertables') && sql.includes('ORDER BY')) {
        // `reading` EXISTS (so the cagg's source resolves) but `other` does not -> unrelated drift.
        return [{ hypertable_schema: 'public', hypertable_name: 'reading' }];
      }
      if (sql.includes('timescaledb_information.continuous_aggregates')) {
        return [
          {
            view_schema: 'public',
            view_name: 'reading_hourly',
            materialized_only: false,
            // DRIFTED: a 1-day bucket where the declaration says 1 hour.
            view_definition:
              ' SELECT time_bucket(\'1 day\'::interval, "time") AS bucket,\n    sensor_id,\n    avg(value) AS avg_value\n   FROM reading\n  GROUP BY (time_bucket(\'1 day\'::interval, "time")), sensor_id;',
            mat_hypertable_id: 1,
            parent_schema: null,
            parent_view: null,
            raw_schema: 'public',
            raw_table: 'reading',
          },
        ];
      }
      return [];
    };
    const runner = {
      connect: async () => {},
      startTransaction: async () => {},
      commitTransaction: async () => {},
      rollbackTransaction: async () => {},
      release: async () => {},
      get isTransactionActive() {
        return false;
      },
      query: async (sql: string) => {
        queries.push(sql);
        return rows(sql);
      },
    };
    const ds = {
      isInitialized: true,
      options: {},
      entityMetadatas: [
        { target: Reading, tableName: 'reading', columns: [] },
        { target: Other, tableName: 'other', columns: [] },
      ],
      createQueryRunner: () => runner,
    } as unknown as DataSource;
    return { ds, queries };
  }

  class Reading {}
  Hypertable({ chunkInterval: '1 day' })(Reading);
  TimeColumn()(Reading.prototype, 'time');
  HypertablePrimaryKey()(Reading.prototype, 'time');

  // Unrelated drift: this hypertable is absent from the database, so its create step must still
  // apply even when the cagg step is held back.
  class Other {}
  Hypertable({ chunkInterval: '1 day' })(Other);
  TimeColumn()(Other.prototype, 'ts');
  HypertablePrimaryKey()(Other.prototype, 'ts');

  class ReadingHourly {}
  ContinuousAggregate({ name: 'reading_hourly', source: Reading, bucket: '1 hour' })(ReadingHourly);
  BucketColumn()(ReadingHourly.prototype, 'bucket');
  GroupColumn()(ReadingHourly.prototype, 'sensorId');
  AggregateColumn({ fn: 'avg', column: 'value' })(ReadingHourly.prototype, 'avgValue');

  // Same aggregate, but the DECLARATION carries a refresh policy — the case where a recreate must
  // re-attach the job it dropped along with the view.
  class ReadingHourlyWithPolicy {}
  ContinuousAggregate({
    name: 'reading_hourly',
    source: Reading,
    bucket: '1 hour',
    refresh: { startOffset: '1 month', endOffset: '1 hour', scheduleInterval: '30 minutes' },
  })(ReadingHourlyWithPolicy);
  BucketColumn()(ReadingHourlyWithPolicy.prototype, 'bucket');
  GroupColumn()(ReadingHourlyWithPolicy.prototype, 'sensorId');
  AggregateColumn({ fn: 'avg', column: 'value' })(ReadingHourlyWithPolicy.prototype, 'avgValue');

  const caggs = { continuousAggregates: [ReadingHourly] };

  it("'advise' (default) emits no recreate step — unchanged 0.7.x behaviour", async () => {
    const { ds } = stubDs();
    const result = await pushSchema(ds, caggs);
    expect(result.plan.steps.some((s) => s.operation.kind === 'recreateContinuousAggregate')).toBe(
      false,
    );
    expect(result.plan.advisories?.some((a) => a.kind === 'not-expressible')).toBe(true);
  });

  it("'plan' APPLIES the rest of the plan and holds ONLY the recreate back", async () => {
    // The point of the mode, and the reason it does not just reuse applyDirect's all-or-nothing
    // gate: a drifted aggregate must not block the user's unrelated changes.
    const { ds, queries } = stubDs();
    const result = await pushSchema(ds, {
      ...caggs,
      apply: true,
      continuousAggregateRecreate: 'plan',
    });

    expect(result.applied).toBe(true);
    expect(result.heldBack).toHaveLength(1);
    expect(result.heldBack[0]?.step.operation.kind).toBe('recreateContinuousAggregate');
    expect(result.heldBack[0]?.reason).toContain("'plan' shows this step but never applies it");

    // The unrelated hypertable DID get created...
    expect(queries.some((q) => q.includes('create_hypertable'))).toBe(true);
    // ...and the aggregate was NOT dropped.
    expect(queries.some((q) => /DROP\s+MATERIALIZED\s+VIEW/i.test(q))).toBe(false);
  });

  it("'apply' WITHOUT allowRefused refuses, and the message says which choice caused it", async () => {
    // A failure the user's own configuration caused must name that choice and the ways forward —
    // applyDirect's generic "refused N operations" cannot be traced back to a mode.
    const { ds, queries } = stubDs();
    await expect(
      pushSchema(ds, { ...caggs, apply: true, continuousAggregateRecreate: 'apply' }),
    ).rejects.toThrow(/continuousAggregateRecreate: 'apply'/);

    // and nothing was mutated on the way to refusing
    expect(queries.some((q) => /DROP\s+MATERIALIZED\s+VIEW|create_hypertable/i.test(q))).toBe(
      false,
    );
  });

  it("'plan' re-attaches nothing but still reports the held-back step as DRIFT (#230 review)", async () => {
    // Steps ran, but the database does NOT match the declarations. Reporting `applied` (exit 0)
    // here would tell CI it converged while the drift shown in the preview remains.
    const { ds } = stubDs();
    const result = await pushSchema(ds, {
      ...caggs,
      apply: true,
      continuousAggregateRecreate: 'plan',
    });
    expect(result.applied).toBe(true);
    expect(result.heldBack.length).toBeGreaterThan(0);
  });

  it("'apply' mode RE-ATTACHES the refresh policy after recreating (#230 review)", async () => {
    // The recreate drops the aggregate's refresh job with it. Without re-attachment the aggregate
    // comes back empty AND unmaintained while the run reports success.
    const { ds, queries } = stubDs();
    await pushSchema(ds, {
      continuousAggregates: [ReadingHourlyWithPolicy],
      apply: true,
      continuousAggregateRecreate: 'apply',
      allowRefused: true,
    });
    const createAt = queries.findIndex((q) => /CREATE MATERIALIZED VIEW/i.test(q));
    const policyAt = queries.findIndex((q) => /add_continuous_aggregate_policy/i.test(q));
    expect(createAt).toBeGreaterThanOrEqual(0);
    expect(policyAt).toBeGreaterThan(createAt); // attached, and AFTER the view exists
  });

  it("'apply' WITH allowRefused performs the DROP + CREATE", async () => {
    const { ds, queries } = stubDs();
    const result = await pushSchema(ds, {
      ...caggs,
      apply: true,
      continuousAggregateRecreate: 'apply',
      allowRefused: true,
    });
    expect(result.applied).toBe(true);
    expect(result.heldBack).toEqual([]);
    expect(queries.some((q) => /DROP MATERIALIZED VIEW IF EXISTS/i.test(q))).toBe(true);
    expect(queries.some((q) => /CREATE MATERIALIZED VIEW/i.test(q))).toBe(true);
  });
});
