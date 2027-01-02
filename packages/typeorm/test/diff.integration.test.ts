import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StartedTestContainer } from 'testcontainers';
import { resolveImage, startTimescale } from './support/timescale.js';
import {
  Column,
  DataSource,
  Entity,
  PrimaryColumn,
  Hypertable,
  TimeColumn,
  HypertablePrimaryKey,
  compileDesiredState,
  collectRenames,
  planToMigration,
  createTimescaleMigration,
  introspect,
} from '../src/index.js';
import { checkCommand, exitCodeForPush, pushCommand, type Logger } from '../src/cli/index.js';
import {
  alterCompressionPolicySQL,
  alterRetentionPolicySQL,
  compileOperations,
  diffSchemaState,
  intervalsEqual,
  isEmptyPlan,
} from '@blueprime/timescaledb-core';

// Env-gated (mirrors the other *.integration.test.ts): runs against both
// timescale/timescaledb:latest-pg17 (2.28.x) AND timescale/timescaledb:2.18.0-pg16.
const IMAGE = resolveImage('any');

// A full hypertable entity: time dim + columnstore (segmentby/orderby + compression) + retention.
class Metric {}
Entity('metric')(Metric);
PrimaryColumn({ type: 'timestamptz' })(Metric.prototype, 'time');
Column({ type: 'text' })(Metric.prototype, 'symbol');
Column({ type: 'double precision' })(Metric.prototype, 'price');
Hypertable({
  chunkInterval: '1 day',
  columnstore: {
    segmentBy: ['symbol'],
    orderBy: [{ column: 'time', direction: 'DESC' }],
    compressAfter: '7 days',
  },
  retention: { dropAfter: '90 days' },
})(Metric);
TimeColumn()(Metric.prototype, 'time');
HypertablePrimaryKey()(Metric.prototype, 'time');

async function runAll(ds: DataSource, statements: readonly string[]): Promise<void> {
  const qr = ds.createQueryRunner();
  try {
    for (const sql of statements) await qr.query(sql);
  } finally {
    await qr.release();
  }
}

describe.skipIf(!IMAGE)('M4.2 diffSchemaState — live-DB additive diff + convergence', () => {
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
      entities: [Metric],
      synchronize: false,
    });
    await ds.initialize();
    await ds.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
    await ds.synchronize(); // create the plain `metric` table

    // Apply the generated migration EXCEPT the retention policy — so the live DB has the hypertable +
    // columnstore + compression but is MISSING the retention the decorators declare. This sets up a
    // real, single-facet drift for the additive diff to detect.
    // Built from the drift plan rather than `generateTimescaleMigration`, which refuses to write the
    // retention add at all since #324 (adding a retention policy is refuse-by-default).
    const initial = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    await runAll(
      ds,
      compileOperations(
        initial.steps.map((st) => st.operation).filter((op) => op.kind !== 'addRetentionPolicy'),
      ).flatMap((st) => st.up),
    );
  }, 240_000);

  afterAll(async () => {
    await ds?.destroy();
    await container?.stop();
  });

  it('detects exactly the missing retention policy (nothing else drifts)', async () => {
    const current = await introspect(ds);
    const desired = compileDesiredState(ds);
    const plan = diffSchemaState(current, desired);
    // The hypertable, columnstore, and compression policy are all present → no drift for them.
    // Only the declared-but-unapplied retention policy is missing.
    expect(plan.steps.map((s) => s.operation)).toEqual([
      { kind: 'addRetentionPolicy', table: 'public.metric', dropAfter: '90 days' },
    ]);
  });

  it('converges to an EMPTY diff after applying the plan, and stays empty (idempotent)', async () => {
    // Compile the plan through the M4.1 choke point and apply it to the live DB.
    const before = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    await runAll(
      ds,
      compileOperations(before.steps.map((s) => s.operation)).flatMap((s) => [...s.up]),
    );

    // Re-introspect: desired == current now → empty plan.
    const afterPlan = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(afterPlan.steps.map((s) => s.operation)).toEqual([]);
    expect(isEmptyPlan(afterPlan)).toBe(true);

    // The retention job really exists in the catalog now.
    const jobs: Array<{ proc_name: string }> = await ds.query(
      `SELECT proc_name FROM timescaledb_information.jobs WHERE hypertable_schema = 'public' AND hypertable_name = 'metric'`,
    );
    expect(jobs.map((j) => j.proc_name)).toContain('policy_retention');

    // Diffing again changes nothing (a no-op plan applied twice stays a no-op).
    const again = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(again.steps.map((s) => s.operation)).toEqual([]);
  });

  it('a fully round-tripped schema (generate → introspect) diffs to empty vs desired', async () => {
    // The whole point of the diff: current (introspected) == desired (decorators) for an unchanged
    // schema, across the M4.0 normalizers — no false drift from system-filled defaults.
    const plan = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(isEmptyPlan(plan)).toBe(true);
  });

  it('planToMigration bridges a diff Plan to a runnable migration: up converges, down reverses (M4.3a)', async () => {
    // Self-restoring: starts from the converged state, drops retention out-of-band to create drift,
    // then drives the whole M4.3a bridge (Plan → GeneratedMigration → runnable MigrationInterface)
    // against the live DB, and finally restores the converged state for the tests that follow.
    await runAll(ds, [`SELECT remove_retention_policy('public.metric', if_exists => TRUE);`]);

    const plan = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(plan.steps.map((s) => s.operation.kind)).toEqual(['addRetentionPolicy']);

    // The bridge under test: a diff Plan becomes a committable, runnable migration.
    const migration = createTimescaleMigration(
      planToMigration(plan, { timestamp: 1_700_000_000_000 }),
    );

    const up = ds.createQueryRunner();
    try {
      await migration.up(up); // apply the plan's up → retention restored
    } finally {
      await up.release();
    }
    expect(isEmptyPlan(diffSchemaState(await introspect(ds), compileDesiredState(ds)))).toBe(true);

    // down() is the plan's reversible inverse — removes the retention job again (non-destructive).
    const down = ds.createQueryRunner();
    try {
      await migration.down(down);
    } finally {
      await down.release();
    }
    const afterDown = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(afterDown.steps.map((s) => s.operation.kind)).toEqual(['addRetentionPolicy']);

    // Restore the converged state for subsequent (order-dependent) tests.
    await runAll(
      ds,
      compileOperations(afterDown.steps.map((s) => s.operation)).flatMap((s) => [...s.up]),
    );
    expect(isEmptyPlan(diffSchemaState(await introspect(ds), compileDesiredState(ds)))).toBe(true);
  });

  it('detects a CHANGED retention threshold as an alter and converges after applying (AS2)', async () => {
    // Drift the live DB: change retention from the declared 90 days to 30 days (out-of-band).
    await runAll(ds, [
      `SELECT remove_retention_policy('public.metric', if_exists => TRUE);`,
      `SELECT add_retention_policy('public.metric', drop_after => INTERVAL '30 days');`,
    ]);

    const plan = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(plan.steps).toHaveLength(1);
    const step = plan.steps[0]!;
    expect(step.operation.kind).toBe('alterRetentionPolicy');
    // 30 days -> 90 days is a LENGTHENING, so it is safe to apply but NOT reversible: down() would
    // restore the 30-day threshold and the next retention run would drop the 60 days of chunks in
    // between. This assertion used to read 'online-safe', which is how the defect survived — this
    // very test is a real instance of it, converging drift by lengthening retention.
    expect(step.safety).toBe('one-way');
    const op = step.operation as { table: string; from: string; to: string };
    expect(op.table).toBe('public.metric');
    // Compare via the normalizers — introspect() may render the interval in a different text form.
    expect(intervalsEqual(op.from, '30 days')).toBe(true);
    expect(intervalsEqual(op.to, '90 days')).toBe(true);

    // Apply the compiled alter (remove-then-add) and confirm convergence back to the declared 90 days.
    await runAll(
      ds,
      compileOperations(plan.steps.map((s) => s.operation)).flatMap((s) => [...s.up]),
    );
    const after = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(isEmptyPlan(after)).toBe(true);

    // The catalog now reflects the desired threshold.
    const rows: Array<{ drop_after: string }> = await ds.query(
      `SELECT (config ->> 'drop_after') AS drop_after FROM timescaledb_information.jobs ` +
        `WHERE proc_name = 'policy_retention' AND hypertable_schema = 'public' AND hypertable_name = 'metric'`,
    );
    expect(rows).toHaveLength(1);
    expect(intervalsEqual(rows[0]!.drop_after, '90 days')).toBe(true);
  });

  it('keeps a schedule_interval tuned with alter_job across a policy alter (#300)', async () => {
    // The alter removes and re-adds the job; before #300 the new job ran at the DEFAULT cadence and
    // down() re-added at the default too, silently discarding the user's tuning.
    await runAll(ds, [
      `SELECT remove_retention_policy('public.metric', if_exists => TRUE);`,
      `SELECT add_retention_policy('public.metric', drop_after => INTERVAL '30 days');`,
      `SELECT alter_job(job_id, schedule_interval => INTERVAL '6 hours') FROM timescaledb_information.jobs ` +
        `WHERE proc_name = 'policy_retention' AND hypertable_schema = 'public' AND hypertable_name = 'metric';`,
    ]);
    const schedule = async (): Promise<string> => {
      const rows: Array<{ s: string }> = await ds.query(
        `SELECT schedule_interval::text AS s FROM timescaledb_information.jobs ` +
          `WHERE proc_name = 'policy_retention' AND hypertable_schema = 'public' AND hypertable_name = 'metric'`,
      );
      expect(rows).toHaveLength(1);
      return rows[0]!.s;
    };
    expect(intervalsEqual(await schedule(), '6 hours')).toBe(true);

    const plan = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(plan.steps.map((s) => s.operation.kind)).toEqual(['alterRetentionPolicy']);
    const [stmt] = compileOperations(plan.steps.map((s) => s.operation));
    await runAll(ds, [...stmt!.up]);
    expect(intervalsEqual(await schedule(), '6 hours')).toBe(true);
    expect(isEmptyPlan(diffSchemaState(await introspect(ds), compileDesiredState(ds)))).toBe(true);
  });

  it('never re-enables a PAUSED policy job (Codex review, #300)', async () => {
    // Remove-then-add creates a new, ENABLED job. For retention that resumes dropping the chunks a
    // pause was holding back — and a schedule-only alter was classified online-safe.
    const where = (proc: string) =>
      `WHERE proc_name = '${proc}' AND hypertable_schema = 'public' AND hypertable_name = 'metric'`;
    const job = async (proc: string) => {
      const rows: Array<{
        job_id: number;
        scheduled: boolean;
        s: string;
        drop_after: string | null;
      }> = await ds.query(
        `SELECT job_id, scheduled, schedule_interval::text AS s, config ->> 'drop_after' AS drop_after ` +
          `FROM timescaledb_information.jobs ${where(proc)}`,
      );
      expect(rows).toHaveLength(1);
      return rows[0]!;
    };
    await runAll(ds, [
      `SELECT remove_retention_policy('public.metric', if_exists => TRUE);`,
      `SELECT add_retention_policy('public.metric', drop_after => INTERVAL '90 days', schedule_interval => INTERVAL '6 hours');`,
      `SELECT alter_job(job_id, scheduled => false) FROM timescaledb_information.jobs ${where('policy_retention')};`,
      `SELECT alter_job(job_id, scheduled => false) FROM timescaledb_information.jobs ${where('policy_compression')};`,
    ]);
    const before = await job('policy_retention');
    expect(before.scheduled).toBe(false);

    try {
      // 1. Schedule-only: rescheduled IN PLACE — same job, still paused — and down() restores it.
      const reschedule = alterRetentionPolicySQL({
        table: 'public.metric',
        from: '90 days',
        to: '90 days',
        scheduleInterval: '12 hours',
        fromScheduleInterval: '06:00:00',
      });
      await runAll(ds, [...reschedule.up]);
      let now = await job('policy_retention');
      expect(now).toMatchObject({ job_id: before.job_id, scheduled: false });
      expect(intervalsEqual(now.s, '12 hours')).toBe(true);
      await runAll(ds, [...reschedule.down]);
      now = await job('policy_retention');
      expect(now).toMatchObject({ job_id: before.job_id, scheduled: false });
      expect(intervalsEqual(now.s, '6 hours')).toBe(true);

      // Same for compression.
      const compBefore = await job('policy_compression');
      const compReschedule = alterCompressionPolicySQL({
        table: 'public.metric',
        from: '7 days',
        to: '7 days',
        scheduleInterval: '3 hours',
      });
      await runAll(ds, [...compReschedule.up]);
      const compNow = await job('policy_compression');
      expect(compNow).toMatchObject({ job_id: compBefore.job_id, scheduled: false });
      expect(intervalsEqual(compNow.s, '3 hours')).toBe(true);

      // 2. A threshold change cannot be done in place: it REFUSES, and nothing was removed.
      const lengthen = alterRetentionPolicySQL({
        table: 'public.metric',
        from: '90 days',
        to: '120 days',
      });
      await expect(runAll(ds, [...lengthen.up])).rejects.toThrow(/is paused \(scheduled = false\)/);
      now = await job('policy_retention');
      expect(now).toMatchObject({ job_id: before.job_id, scheduled: false });
      expect(intervalsEqual(now.drop_after ?? '', '90 days')).toBe(true);
      const recompress = alterCompressionPolicySQL({
        table: 'public.metric',
        from: '7 days',
        to: '30 days',
      });
      await expect(runAll(ds, [...recompress.up])).rejects.toThrow(
        /policy_compression job .* is paused/,
      );

      // 3. Once resumed, the same threshold change goes through.
      await runAll(ds, [
        `SELECT alter_job(job_id, scheduled => true) FROM timescaledb_information.jobs ${where('policy_retention')};`,
      ]);
      await runAll(ds, [...lengthen.up]);
      expect(intervalsEqual((await job('policy_retention')).drop_after ?? '', '120 days')).toBe(
        true,
      );
    } finally {
      // Restore the declared state for the tests that follow.
      await runAll(ds, [
        `SELECT remove_retention_policy('public.metric', if_exists => TRUE);`,
        `SELECT add_retention_policy('public.metric', drop_after => INTERVAL '90 days');`,
        `CALL remove_columnstore_policy('public.metric', if_exists => TRUE);`,
        `CALL add_columnstore_policy('public.metric', after => INTERVAL '7 days');`,
      ]);
    }
  });

  it('a schedule-only alter fails loudly when there is no job to reschedule', async () => {
    const stmt = alterRetentionPolicySQL({
      table: 'public.metric',
      from: '90 days',
      to: '90 days',
      scheduleInterval: '12 hours',
    });
    await runAll(ds, [`SELECT remove_retention_policy('public.metric', if_exists => TRUE);`]);
    try {
      await expect(runAll(ds, [...stmt.up])).rejects.toThrow(/no policy_retention job on/);
    } finally {
      await runAll(ds, [
        `SELECT add_retention_policy('public.metric', drop_after => INTERVAL '90 days');`,
      ]);
    }
  });

  it('re-adds a compression policy dropped out-of-band on an already-columnstore table (gap add)', async () => {
    // Drop just the compression policy job; the columnstore stays enabled.
    await runAll(ds, [`CALL remove_columnstore_policy('public.metric', if_exists => TRUE);`]);

    const plan = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]!.operation.kind).toBe('addCompressionPolicy');
    const op = plan.steps[0]!.operation as { table: string; after: string };
    expect(op.table).toBe('public.metric');
    expect(intervalsEqual(op.after, '7 days')).toBe(true); // Metric declares compressAfter '7 days'

    await runAll(
      ds,
      compileOperations(plan.steps.map((s) => s.operation)).flatMap((s) => [...s.up]),
    );
    expect(isEmptyPlan(diffSchemaState(await introspect(ds), compileDesiredState(ds)))).toBe(true);
    const jobs: Array<{ proc_name: string }> = await ds.query(
      `SELECT proc_name FROM timescaledb_information.jobs WHERE hypertable_schema = 'public' AND hypertable_name = 'metric'`,
    );
    expect(jobs.map((j) => j.proc_name)).toContain('policy_compression');
  });

  it('detects a CHANGED compression threshold as an alter and converges after applying', async () => {
    // Drift compression out-of-band from the declared 7 days to 30 days.
    await runAll(ds, [
      `CALL remove_columnstore_policy('public.metric', if_exists => TRUE);`,
      `CALL add_columnstore_policy('public.metric', after => INTERVAL '30 days');`,
    ]);

    const plan = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(plan.steps).toHaveLength(1);
    const step = plan.steps[0]!;
    expect(step.operation.kind).toBe('alterCompressionPolicy');
    expect(step.safety).toBe('online-safe');
    const op = step.operation as { table: string; from: string; to: string };
    expect(intervalsEqual(op.from, '30 days')).toBe(true);
    expect(intervalsEqual(op.to, '7 days')).toBe(true);

    await runAll(
      ds,
      compileOperations(plan.steps.map((s) => s.operation)).flatMap((s) => [...s.up]),
    );
    expect(isEmptyPlan(diffSchemaState(await introspect(ds), compileDesiredState(ds)))).toBe(true);
    const rows: Array<{ compress_after: string }> = await ds.query(
      `SELECT (config ->> 'compress_after') AS compress_after FROM timescaledb_information.jobs ` +
        `WHERE proc_name = 'policy_compression' AND hypertable_schema = 'public' AND hypertable_name = 'metric'`,
    );
    expect(rows).toHaveLength(1);
    expect(intervalsEqual(rows[0]!.compress_after, '7 days')).toBe(true);
  });

  it('checkCommand: no drift when converged; reports + returns true when drifted (CI-gate signal)', async () => {
    const lines: string[] = [];
    const logger: Logger = { log: (m) => lines.push(m), error: (m) => lines.push(`ERR:${m}`) };

    // Baseline: the prior tests already converged `metric` to the Metric entity's declared config.
    // Assert on the whole output, not `lines.at(-1)`: the verdict is now followed by the
    // "no continuous aggregates were compared" advisory (this call passes no CAGG list), which is
    // deliberate — a clean check must still say what it did not look at.
    expect(await checkCommand(ds, logger)).toBe(false);
    expect(lines.join('\n')).toContain('No drift detected');

    // Drift retention out-of-band (mirrors the earlier "detects a CHANGED retention threshold" test).
    await runAll(ds, [
      `SELECT remove_retention_policy('public.metric', if_exists => TRUE);`,
      `SELECT add_retention_policy('public.metric', drop_after => INTERVAL '30 days');`,
    ]);
    expect(await checkCommand(ds, logger)).toBe(true);
    expect(lines.join('\n')).toContain('Drift detected');
    expect(lines.join('\n')).toContain('alter retention policy on public.metric');

    // Restore convergence — later tests depend on `metric` matching the Metric entity's declared config.
    const plan = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    await runAll(
      ds,
      compileOperations(plan.steps.map((s) => s.operation)).flatMap((s) => [...s.up]),
    );
    expect(await checkCommand(ds, logger)).toBe(false);
  });

  it('detects a CHANGED chunk interval as setChunkInterval and converges after applying (AS3)', async () => {
    // Drift the time-dimension chunk interval out-of-band from the declared 1 day to 7 days.
    await runAll(ds, [`SELECT set_chunk_time_interval('public.metric', INTERVAL '7 days');`]);

    const plan = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(plan.steps).toHaveLength(1);
    const step = plan.steps[0]!;
    expect(step.operation.kind).toBe('setChunkInterval');
    expect(step.safety).toBe('online-safe');
    const op = step.operation as { table: string; from: string; to: string };
    expect(op.table).toBe('public.metric');
    expect(intervalsEqual(op.from, '7 days')).toBe(true);
    expect(intervalsEqual(op.to, '1 day')).toBe(true);

    await runAll(
      ds,
      compileOperations(plan.steps.map((s) => s.operation)).flatMap((s) => [...s.up]),
    );
    expect(isEmptyPlan(diffSchemaState(await introspect(ds), compileDesiredState(ds)))).toBe(true);

    const rows: Array<{ time_interval: string }> = await ds.query(
      // ::text — node-pg parses a bare `interval` column into an object; the text form is what
      // intervalsEqual (and introspect itself) can canonicalize.
      `SELECT time_interval::text AS time_interval FROM timescaledb_information.dimensions ` +
        `WHERE hypertable_schema = 'public' AND hypertable_name = 'metric' AND dimension_type = 'Time' ` +
        `ORDER BY dimension_number LIMIT 1`,
    );
    expect(rows).toHaveLength(1);
    expect(intervalsEqual(rows[0]!.time_interval, '1 day')).toBe(true);
  });

  it('handles a SUB-DAY current chunk interval (introspected HH:MM:SS from) without crashing', async () => {
    // Regression for the AS3a red-team HIGH: drift to a sub-day interval (1 hour), which introspect
    // reads back as the Postgres time form '01:00:00'. The setChunkInterval op then carries
    // from:'01:00:00'; compiling+applying it must NOT throw (the builder accepts Postgres output forms).
    await runAll(ds, [`SELECT set_chunk_time_interval('public.metric', INTERVAL '1 hour');`]);

    const plan = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(plan.steps).toHaveLength(1);
    const op = plan.steps[0]!.operation as { kind: string; from: string; to: string };
    expect(op.kind).toBe('setChunkInterval');
    expect(intervalsEqual(op.from, '1 hour')).toBe(true); // introspected as '01:00:00', equals 1 hour
    expect(intervalsEqual(op.to, '1 day')).toBe(true);

    await runAll(
      ds,
      compileOperations(plan.steps.map((s) => s.operation)).flatMap((s) => [...s.up]),
    );
    expect(isEmptyPlan(diffSchemaState(await introspect(ds), compileDesiredState(ds)))).toBe(true);
  });

  it('detects a CHANGED columnstore config as alterColumnstoreConfig and converges (AS3b)', async () => {
    // Drift segmentby out-of-band (add `price`); desired (Metric) declares only `symbol`.
    await runAll(ds, [
      `ALTER TABLE public.metric SET (timescaledb.segmentby = '"symbol", "price"');`,
    ]);

    const plan = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(plan.steps).toHaveLength(1);
    const step = plan.steps[0]!;
    expect(step.operation.kind).toBe('alterColumnstoreConfig');
    expect(step.safety).toBe('needs-recompress');
    expect((step.operation as { table: string }).table).toBe('public.metric');

    await runAll(
      ds,
      compileOperations(plan.steps.map((s) => s.operation)).flatMap((s) => [...s.up]),
    );
    expect(isEmptyPlan(diffSchemaState(await introspect(ds), compileDesiredState(ds)))).toBe(true);

    // The catalog now reflects the declared segmentby (symbol only).
    const rows: Array<{ segmentby: string[] | null }> = await ds.query(
      `SELECT cs.segmentby FROM _timescaledb_catalog.compression_settings cs ` +
        `JOIN pg_class cl ON cl.oid = cs.relid JOIN pg_namespace n ON n.oid = cl.relnamespace ` +
        `WHERE n.nspname = 'public' AND cl.relname = 'metric'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.segmentby).toEqual(['symbol']);
  });

  it('push --apply does NOT claim convergence for a needs-recompress change (existing chunks keep the old layout)', async () => {
    // A columnstore config alter changes the CATALOG only; chunks already compressed keep the old
    // segmentby until they are rewritten, and the catalog reports the new setting either way.
    // `push --apply` used to print the linter's own TSDB003 warning saying exactly that, then assert
    // on the next line that "the database now matches your entities", and exit 0 for CI.
    await runAll(ds, [
      `ALTER TABLE public.metric SET (timescaledb.segmentby = '"symbol", "price"');`,
    ]);

    const lines: string[] = [];
    const logger: Logger = {
      log: (m: string) => lines.push(m),
      // This path reports through `log`; an `error` call would be a change worth failing on.
      error: (m: string) => {
        throw new Error(`unexpected logger.error: ${m}`);
      },
    };
    const outcome = await pushCommand(ds, logger, { apply: true });

    expect(outcome).toBe('applied-with-drift');
    expect(exitCodeForPush(outcome)).toBe(2);
    const text = lines.join('\n');
    expect(text).not.toMatch(/the database now matches your entities/);
    expect(text).toMatch(/existing compressed chunks/i);
    expect(text).toMatch(/public\.metric/);

    // The catalog did converge even though the stored layout did not — that is the whole point.
    expect(isEmptyPlan(diffSchemaState(await introspect(ds), compileDesiredState(ds)))).toBe(true);
  });

  it('detects a CHANGED columnstore orderby direction as alterColumnstoreConfig and converges (AS3b)', async () => {
    // Drift orderby out-of-band to ASC; desired (Metric) declares `time DESC`.
    await runAll(ds, [`ALTER TABLE public.metric SET (timescaledb.orderby = '"time" ASC');`]);

    const plan = diffSchemaState(await introspect(ds), compileDesiredState(ds));
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]!.operation.kind).toBe('alterColumnstoreConfig');
    const op = plan.steps[0]!.operation;
    if (op.kind !== 'alterColumnstoreConfig') return;
    expect(op.to.orderBy).toEqual([{ column: 'time', direction: 'DESC' }]);

    await runAll(
      ds,
      compileOperations(plan.steps.map((s) => s.operation)).flatMap((s) => [...s.up]),
    );
    expect(isEmptyPlan(diffSchemaState(await introspect(ds), compileDesiredState(ds)))).toBe(true);

    const rows: Array<{ orderby: string[] | null }> = await ds.query(
      `SELECT cs.orderby FROM _timescaledb_catalog.compression_settings cs ` +
        `JOIN pg_class cl ON cl.oid = cs.relid JOIN pg_namespace n ON n.oid = cl.relnamespace ` +
        `WHERE n.nspname = 'public' AND cl.relname = 'metric'`,
    );
    expect(rows).toHaveLength(1);
    // orderby back to the declared time DESC (catalog stores the column; direction via desc flag).
    expect(rows[0]!.orderby).toEqual(['time']);
  });

  it('removes a retention policy under allowDrops, and down() re-adds it (AS3c)', async () => {
    // Build a desired state identical to Metric but WITHOUT retention (simulates deleting the decorator
    // option), without a second DataSource.
    const stripRetention = (h: (typeof desired.hypertables)[number]): typeof h => {
      if (h.table !== 'public.metric') return h;
      const copy = { ...h };
      delete (copy as { retentionPolicy?: unknown }).retentionPolicy;
      return copy;
    };
    const desired = compileDesiredState(ds);
    const desiredNoRetention = { ...desired, hypertables: desired.hypertables.map(stripRetention) };

    // Default (drops off): a policy present in current but not desired is NOT removed → empty plan.
    expect(isEmptyPlan(diffSchemaState(await introspect(ds), desiredNoRetention))).toBe(true);

    // allowDrops: emit the safe removal.
    const plan = diffSchemaState(await introspect(ds), desiredNoRetention, { allowDrops: true });
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]!.operation.kind).toBe('removeRetentionPolicy');
    expect(plan.steps[0]!.safety).toBe('online-safe');

    const compiled = compileOperations(plan.steps.map((s) => s.operation));
    await runAll(
      ds,
      compiled.flatMap((s) => [...s.up]),
    ); // remove the policy
    expect(
      isEmptyPlan(diffSchemaState(await introspect(ds), desiredNoRetention, { allowDrops: true })),
    ).toBe(true);
    const gone: Array<{ proc_name: string }> = await ds.query(
      `SELECT proc_name FROM timescaledb_information.jobs WHERE hypertable_schema = 'public' AND hypertable_name = 'metric'`,
    );
    expect(gone.map((j) => j.proc_name)).not.toContain('policy_retention');

    // down() re-adds the policy → restores the declared retention (so the rename test below sees a
    // fully-converged `metric`).
    await runAll(
      ds,
      compiled.flatMap((s) => [...s.down]),
    );
    expect(isEmptyPlan(diffSchemaState(await introspect(ds), compileDesiredState(ds)))).toBe(true);
    const back: Array<{ proc_name: string }> = await ds.query(
      `SELECT proc_name FROM timescaledb_information.jobs WHERE hypertable_schema = 'public' AND hypertable_name = 'metric'`,
    );
    expect(back.map((j) => j.proc_name)).toContain('policy_retention');
  });

  it('renames a hypertable via renamedFrom → a single renameHypertable op; converges after applying', async () => {
    // MUST BE LAST: renames the live `metric` hypertable to `metric_v2`, so any test operating on
    // `metric` after it would fail. A second entity/DataSource against the SAME container.
    class MetricRenamed {}
    Entity('metric_v2')(MetricRenamed);
    PrimaryColumn({ type: 'timestamptz' })(MetricRenamed.prototype, 'time');
    Column({ type: 'text' })(MetricRenamed.prototype, 'symbol');
    Column({ type: 'double precision' })(MetricRenamed.prototype, 'price');
    Hypertable({
      chunkInterval: '1 day',
      columnstore: {
        segmentBy: ['symbol'],
        orderBy: [{ column: 'time', direction: 'DESC' }],
        compressAfter: '7 days',
      },
      retention: { dropAfter: '90 days' },
      renamedFrom: 'metric',
    })(MetricRenamed);
    TimeColumn()(MetricRenamed.prototype, 'time');
    HypertablePrimaryKey()(MetricRenamed.prototype, 'time');

    const renamedDs = new DataSource({
      type: 'postgres',
      host: container.getHost(),
      port: container.getMappedPort(5432),
      username: 'postgres',
      password: 'test',
      database: 'test',
      entities: [MetricRenamed],
      synchronize: false,
    });
    await renamedDs.initialize();
    try {
      const desired = compileDesiredState(renamedDs);
      const renames = collectRenames(renamedDs);
      expect(renames.get('public.metric_v2')).toBe('public.metric');

      const plan = diffSchemaState(await introspect(renamedDs), desired, { renames });
      expect(plan.steps.map((s) => s.operation)).toEqual([
        { kind: 'renameHypertable', from: 'public.metric', to: 'public.metric_v2' },
      ]);
      expect(plan.steps[0]!.safety).toBe('online-safe');

      await runAll(
        renamedDs,
        compileOperations(plan.steps.map((s) => s.operation)).flatMap((s) => [...s.up]),
      );

      // Re-diff post-rename: columnstore + policies transferred automatically (Postgres RENAME
      // preserves everything but the name) — fully converged, no leftover alters.
      const after = diffSchemaState(await introspect(renamedDs), compileDesiredState(renamedDs), {
        renames: collectRenames(renamedDs),
      });
      expect(isEmptyPlan(after)).toBe(true);

      const hyps: Array<{ hypertable_name: string }> = await renamedDs.query(
        `SELECT hypertable_name FROM timescaledb_information.hypertables WHERE hypertable_schema = 'public'`,
      );
      expect(hyps.map((h) => h.hypertable_name)).toContain('metric_v2');
      expect(hyps.map((h) => h.hypertable_name)).not.toContain('metric');
    } finally {
      await renamedDs.destroy();
    }
  });
});
