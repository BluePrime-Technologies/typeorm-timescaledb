import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedTestContainer } from 'testcontainers';
import { resolveImage, startTimescale } from './support/timescale.js';
import { Column, DataSource, Entity, PrimaryColumn } from 'typeorm';
import {
  classifyOperation,
  isEmptyPlan,
  diffSchemaState,
  type HypertableState,
  type SchemaStateIR,
} from '@blueprime/timescaledb-core';
import {
  pushSchema,
  introspect,
  compileDesiredState,
  applyDirect,
  createTimescaleMigration,
  planToMigration,
  Hypertable,
  TimeColumn,
  HypertablePrimaryKey,
} from '../src/index.js';

const IMAGE = resolveImage('any');

@Entity('pushed')
class Pushed {
  @PrimaryColumn({ type: 'timestamptz' })
  time!: Date;

  @Column({ type: 'double precision' })
  value!: number;
}
Hypertable({ chunkInterval: '1 day', retention: { dropAfter: '90 days' } })(Pushed);
TimeColumn()(Pushed.prototype, 'time');
HypertablePrimaryKey()(Pushed.prototype, 'time');

describe.skipIf(!IMAGE)('M4.4a push — live convergence', () => {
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
      entities: [Pushed],
      synchronize: false,
    });
    await ds.initialize();
    await ds.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
    await ds.synchronize(); // plain table only — the TimescaleDB layer is what push converges
  }, 240_000);

  afterAll(async () => {
    await ds?.destroy();
    await container?.stop();
  });

  const isHypertable = async (): Promise<boolean> => {
    const r: Array<{ n: string }> = await ds.query(
      `SELECT count(*)::text AS n FROM timescaledb_information.hypertables
        WHERE hypertable_schema='public' AND hypertable_name='pushed'`,
    );
    return r[0]!.n === '1';
  };

  it('previews drift WITHOUT touching the database', async () => {
    const result = await pushSchema(ds);
    expect(isEmptyPlan(result.plan)).toBe(false); // there is drift
    expect(result.applied).toBe(false);
    // the decisive assertion: the live database is unchanged after a preview
    expect(await isHypertable()).toBe(false);
  });

  it('converges the database when apply is requested', async () => {
    // #324: the entity declares a retention policy the table does not have — adding one shortens
    // retention from infinite, so apply refuses it (atomically: nothing runs) without allowRefused.
    await expect(pushSchema(ds, { apply: true })).rejects.toThrow(/addRetentionPolicy/);
    expect(await isHypertable()).toBe(false);

    const result = await pushSchema(ds, { apply: true, allowRefused: true });
    expect(result.applied).toBe(true);
    expect(result.statements.length).toBeGreaterThan(0);
    expect(await isHypertable()).toBe(true);

    const jobs: Array<{ proc_name: string }> = await ds.query(
      `SELECT proc_name FROM timescaledb_information.jobs
        WHERE hypertable_schema='public' AND hypertable_name='pushed'`,
    );
    expect(jobs.map((j) => j.proc_name)).toContain('policy_retention');
  });

  it('is idempotent: a second push reports no drift and applies nothing', async () => {
    const result = await pushSchema(ds, { apply: true });
    expect(isEmptyPlan(result.plan)).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.statements).toEqual([]);
  });

  it('detects an out-of-band threshold change as an ALTER and converges it', async () => {
    // NOTE: `add_retention_policy(..., if_not_exists => TRUE)` on an EXISTING policy does NOT
    // replace it — TimescaleDB warns "a policy already exists with different arguments", returns
    // -1, and leaves the old threshold. Verified on 2.18. The policy must be REMOVED first, or
    // this test asserts a state it never reaches.
    await ds.query(`SELECT remove_retention_policy('public.pushed', if_exists => TRUE)`);
    await ds.query(`SELECT add_retention_policy('public.pushed', INTERVAL '30 days')`);

    const live = async (): Promise<string> => {
      const r: Array<{ v: string }> = await ds.query(
        `SELECT config->>'drop_after' AS v FROM timescaledb_information.jobs
          WHERE proc_name='policy_retention' AND hypertable_name='pushed'`,
      );
      return r[0]!.v;
    };
    expect(await live()).toBe('30 days'); // the drift is real before we start

    // The entity declares 90 days, so this is an ALTER — never a drop.
    const preview = await pushSchema(ds);
    expect(preview.plan.steps.map((s) => s.operation.kind)).toEqual(['alterRetentionPolicy']);
    expect(preview.applied).toBe(false);
    expect(await live()).toBe('30 days'); // preview really did not touch it

    const applied = await pushSchema(ds, { apply: true });
    expect(applied.applied).toBe(true);
    expect(await live()).toBe('90 days'); // converged to the declared value
  });

  it('emits a policy removal ONLY when drops are opted into', async () => {
    // A hypertable the entity set does not declare retention for, while the database has one.
    await ds.query(`CREATE TABLE dropme(time timestamptz NOT NULL, value double precision)`);
    await ds.query(`SELECT create_hypertable('public.dropme','time')`);
    await ds.query(`SELECT add_retention_policy('public.dropme', INTERVAL '30 days')`);

    const ir = await introspect(ds);
    const desired = compileDesiredState(ds);
    const liveDropme = ir.hypertables.find((h) => h.table === 'public.dropme')!;
    const desiredPlus = {
      ...desired,
      hypertables: [
        ...desired.hypertables,
        { table: liveDropme.table, dimensions: liveDropme.dimensions },
      ],
    };

    expect(
      diffSchemaState(ir, desiredPlus).steps.some(
        (s) => s.operation.kind === 'removeRetentionPolicy',
      ),
    ).toBe(false);
    expect(
      diffSchemaState(ir, desiredPlus, { allowDrops: true }).steps.some(
        (s) => s.operation.kind === 'removeRetentionPolicy',
      ),
    ).toBe(true);
  });
});

/**
 * #324 — the retention guards against a REAL TimescaleDB:
 *
 * - a threshold alter checks, inside the applying transaction, that the live `drop_after` is the one
 *   it was classified against, in both directions — so a migration generated against one database
 *   cannot shorten retention on another whose policy differs;
 * - adding a policy and a month-based shortening are refused without the opt-in.
 *
 * Tables are created with SQL and the IRs built from `introspect`, so each case controls exactly
 * which threshold the migration was planned against and which one is live when it runs.
 */
describe.skipIf(!IMAGE)('#324 retention guards — live', () => {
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
      entities: [],
      synchronize: false,
    });
    await ds.initialize();
    await ds.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
  }, 240_000);

  afterAll(async () => {
    await ds?.destroy();
    await container?.stop();
  });

  /** A fresh hypertable, with a retention policy at `dropAfter` when given. Jobs are paused-free. */
  const table = async (name: string, dropAfter?: string): Promise<void> => {
    await ds.query(`CREATE TABLE ${name}(time timestamptz NOT NULL, value double precision)`);
    await ds.query(`SELECT create_hypertable('public.${name}', 'time')`);
    if (dropAfter !== undefined) {
      await ds.query(`SELECT add_retention_policy('public.${name}', INTERVAL '${dropAfter}')`);
    }
  };

  /** The live drop_after as interval text, or null when there is no retention policy. */
  const live = async (name: string): Promise<string | null> => {
    const rows: Array<{ v: string }> = await ds.query(
      `SELECT (config->>'drop_after')::interval::text AS v FROM timescaledb_information.jobs
        WHERE proc_name = 'policy_retention' AND hypertable_schema = 'public' AND hypertable_name = $1`,
      [name],
    );
    return rows[0]?.v ?? null;
  };

  /** Replace the live policy out of band — another environment, a DBA, a concurrent deploy. */
  const setLive = async (name: string, dropAfter: string | null): Promise<void> => {
    await ds.query(`SELECT remove_retention_policy('public.${name}', if_exists => TRUE)`);
    if (dropAfter !== null) {
      await ds.query(`SELECT add_retention_policy('public.${name}', INTERVAL '${dropAfter}')`);
    }
  };

  /** The plan from the LIVE state of `name` to the same hypertable with retention `to`. */
  const planTo = async (name: string, to: string) => {
    const current = await introspect(ds);
    const cur = current.hypertables.find((h) => h.table === `public.${name}`) as HypertableState;
    const only = (h: HypertableState): SchemaStateIR => ({
      hypertables: [h],
      continuousAggregates: [],
    });
    const desired: HypertableState = { ...cur, retentionPolicy: { kind: 'retention', after: to } };
    return diffSchemaState(only(cur), only(desired));
  };

  /** Run one direction of a committed migration, in a transaction, as TypeORM's runner does. */
  const run = async (plan: Awaited<ReturnType<typeof planTo>>, direction: 'up' | 'down') => {
    const migration = createTimescaleMigration(planToMigration(plan, { timestamp: 1700000000000 }));
    const qr = ds.createQueryRunner();
    try {
      await qr.startTransaction();
      try {
        await migration[direction](qr);
        await qr.commitTransaction();
      } catch (error) {
        await qr.rollbackTransaction();
        throw error;
      }
    } finally {
      await qr.release();
    }
  };

  it('a committed shortening raises instead of altering when the live threshold moved', async () => {
    await table('stale_up', '365 days');
    const plan = await planTo('stale_up', '30 days'); // classified: 365 days -> 30 days
    expect(plan.steps.map((s) => [s.operation.kind, s.safety])).toEqual([
      ['alterRetentionPolicy', 'refuse-by-default'],
    ]);

    await setLive('stale_up', '60 days'); // the database changed after generation
    await expect(run(plan, 'up')).rejects.toThrow(
      /retention policy on "public"\."stale_up" has drop_after 60 days, but this change was planned against 365 days/,
    );
    expect(await live('stale_up')).toBe('60 days'); // untouched — the remove never ran
  }, 120_000);

  it('raises — and creates no policy — when the planned policy is gone entirely', async () => {
    await table('stale_gone', '365 days');
    const plan = await planTo('stale_gone', '30 days');
    await setLive('stale_gone', null);
    await expect(run(plan, 'up')).rejects.toThrow(/has drop_after \(no retention policy\)/);
    expect(await live('stale_gone')).toBeNull();
  }, 120_000);

  it('applies when the live threshold matches, and down re-checks before restoring', async () => {
    await table('stale_down', '365 days');
    const plan = await planTo('stale_down', '30 days');
    await run(plan, 'up'); // live matches `from`: the guard passes
    expect(await live('stale_down')).toBe('30 days');

    await setLive('stale_down', '45 days'); // moved again before the rollback
    await expect(run(plan, 'down')).rejects.toThrow(
      /has drop_after 45 days, but this change was planned against 30 days/,
    );
    expect(await live('stale_down')).toBe('45 days');

    await setLive('stale_down', '30 days');
    await run(plan, 'down'); // matches `to` again: restores 365 days
    expect(await live('stale_down')).toBe('365 days');
  }, 120_000);

  it('compares structurally: 1 month planned, 30 days live, raises', async () => {
    await table('stale_month', '1 month');
    const plan = await planTo('stale_month', '7 days');
    await setLive('stale_month', '30 days'); // PostgreSQL `=` calls these equal
    await expect(run(plan, 'up')).rejects.toThrow(
      /has drop_after 30 days, but this change was planned against 1 mon/,
    );
    expect(await live('stale_month')).toBe('30 days');
  }, 120_000);

  it('the guard accepts every introspected form it was planned from (month, sub-day)', async () => {
    // `from` comes back from the catalog in intervalstyle=postgres output form (`1 mon`,
    // `36:00:00`); the guard must recognise it as the live value, or every alter would fail.
    for (const [name, from, to] of [
      ['form_month', '1 month', '2 months'],
      ['form_hours', '36 hours', '7 days'],
    ] as const) {
      await table(name, from);
      await pushSchemaPlan(name, to);
      expect(await live(name)).toBe(to === '2 months' ? '2 mons' : '7 days');
    }
  }, 120_000);

  /** Apply a (lengthening, so not refused) plan through applyDirect, as push does. */
  const pushSchemaPlan = async (name: string, to: string): Promise<void> => {
    const plan = await planTo(name, to);
    expect(plan.steps.map((s) => s.safety)).toEqual(['one-way']);
    await applyDirect(ds, plan);
  };

  it('applyDirect refuses 30 days -> 1 month without the opt-in (a month can be 28 days)', async () => {
    // The drift diff compares with PostgreSQL `=` and calls these equal, so it never emits this
    // alter; a hand-built plan (TimescaleSchemaBuilder.toPlan, or a Plan passed to applyDirect) can.
    await table('monthly', '30 days');
    const operation = {
      kind: 'alterRetentionPolicy',
      table: 'public.monthly',
      from: '30 days',
      to: '1 month',
    } as const;
    const plan = { steps: [{ operation, ...classifyOperation(operation) }] };
    expect(plan.steps.map((s) => s.safety)).toEqual(['refuse-by-default']);
    await expect(applyDirect(ds, plan)).rejects.toThrow(/refuse-by-default/);
    expect(await live('monthly')).toBe('30 days');
    await applyDirect(ds, plan, { allowRefuseByDefault: true });
    expect(await live('monthly')).toBe('1 mon');
  }, 120_000);

  it('adding a policy where there is none is refused without the opt-in', async () => {
    await table('bare');
    const current = await introspect(ds);
    const cur = current.hypertables.find((h) => h.table === 'public.bare') as HypertableState;
    const plan = diffSchemaState(
      { hypertables: [cur], continuousAggregates: [] },
      {
        hypertables: [{ ...cur, retentionPolicy: { kind: 'retention', after: '10 years' } }],
        continuousAggregates: [],
      },
    );
    expect(plan.steps.map((s) => [s.operation.kind, s.safety])).toEqual([
      ['addRetentionPolicy', 'refuse-by-default'],
    ]);
    await expect(applyDirect(ds, plan)).rejects.toThrow(/addRetentionPolicy/);
    expect(await live('bare')).toBeNull();
  }, 120_000);
});
