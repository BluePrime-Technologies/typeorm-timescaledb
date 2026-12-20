import { closeSync, existsSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';
import {
  formatLintFindings,
  isEmptyPlan,
  lintPlan,
  type Plan,
  type PlanAdvisory,
  TimescaleError,
  TimescaleErrorCode,
  type SchemaStateIR,
} from '@blueprime/timescaledb-core';
import { introspect } from '../runtime/introspect.js';
import {
  generateComposedMigration,
  generateTimescaleMigration,
  renderComposedMigration,
  renderComposedMigrationSql,
  renderTimescaleMigration,
  renderTimescaleMigrationSql,
  type ComposedMigration,
  type ComposeOptions,
  type GeneratedMigration,
} from '../migrations/index.js';
import { nonTransactionalStatements } from '../migrations/compose.js';
import { CliError, type OutputFormat } from './args.js';
import { pushSchema, type PushOptions } from '../runtime/push.js';
import { pullSchema, formatPullCoverage } from '../runtime/pull.js';
import { formatPlanPreview, describeOperation } from './format-plan.js';

/** Minimal output sink — injectable so commands are testable without touching the console. */
export interface Logger {
  log(message: string): void;
  error(message: string): void;
}

/**
 * Side-effecting file operations, injectable for tests.
 *
 * There is deliberately no overwriting `write`: every migration the CLI emits goes through
 * {@link writeMigrationFiles}, which must never replace an existing file (#298). All four
 * operations are required — the optional variants once had silent fallbacks (`write` for `create`,
 * a skipped existence check, a cleanup that did nothing) that no caller could ever reach correctly.
 */
export interface FileWriter {
  mkdirp(dir: string): void;
  /** Create `path`, failing if it already exists (`O_CREAT | O_EXCL`). */
  create(path: string, content: string): void;
  /** Whether `path` exists. */
  exists(path: string): boolean;
  /** Remove a file this invocation created (rollback of a half-written pair). */
  remove(path: string): void;
}

/** The default {@link FileWriter}, backed by `node:fs`. */
export const nodeFileWriter: FileWriter = {
  mkdirp(dir: string): void {
    mkdirSync(dir, { recursive: true });
  },
  create(path: string, content: string): void {
    // 'wx': O_CREAT | O_EXCL — atomic, so two concurrent generations cannot both win a name. An
    // EEXIST throws HERE, before this call owns anything, so a file another invocation created is
    // never removed below.
    const fd = openSync(path, 'wx');
    // From here this call owns `path`. Creation only counts once the content is written AND the
    // descriptor closed; if either fails the file goes, because a truncated .sql is still picked up
    // by a deploy loop. Each step runs once (a failed close is not retried) and the FIRST error is
    // the one reported.
    let failure: { error: unknown } | undefined;
    try {
      // writeFileSync on an fd loops until every byte is written; a bare writeSync may not.
      writeFileSync(fd, content, 'utf8');
    } catch (error) {
      failure = { error };
    }
    try {
      closeSync(fd);
    } catch (error) {
      failure ??= { error };
    }
    if (failure === undefined) return;
    try {
      unlinkSync(path);
    } catch (cleanupError) {
      throw new AggregateError(
        [failure.error, cleanupError],
        `Could not write ${path}, and could not remove the partial file — delete it by hand ` +
          `before deploying.`,
      );
    }
    throw failure.error;
  },
  exists(path: string): boolean {
    return existsSync(path);
  },
  remove(path: string): void {
    unlinkSync(path);
  },
};

/**
 * Write a migration's files — one `.ts`, or a `.sql` / `.sql.down` pair — exclusively.
 *
 * Every path is checked first, so an existing migration with the same name is refused before
 * anything is written; each file is then created with `O_EXCL`, so a concurrent run cannot win the
 * name in between. If a later file of a pair cannot be created, the earlier ones are removed: an up
 * file must never survive without its rollback (or the reverse). A cleanup failure never replaces
 * the original error, and any surviving file is named.
 */
export function writeMigrationFiles(
  outDir: string,
  files: readonly (readonly [path: string, content: string])[],
  writer: FileWriter,
): void {
  for (const [path] of files) {
    if (writer.exists(path)) {
      throw new CliError(
        `Refusing to overwrite an existing migration: ${path}. Pass a different -n/--name, or ` +
          `remove the file if it is a leftover.`,
      );
    }
  }
  writer.mkdirp(outDir);
  const created: string[] = [];
  try {
    for (const [path, content] of files) {
      writer.create(path, content);
      created.push(path);
    }
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    const survivors: string[] = [];
    for (const path of created) {
      try {
        writer.remove(path);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
        survivors.push(path);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        `Could not write the migration, and could not remove ${survivors.join(', ')} — delete ` +
          `it by hand before deploying.`,
      );
    }
    throw error;
  }
}

/**
 * The files for a desired-state or pulled migration: `{stem}.ts`, or for `sql` the up artifact
 * `{stem}.sql` and its rollback `{stem}.sql.down` — one direction per file (#298), the same
 * convention as {@link generateComposedMigrationFile}.
 */
function timescaleMigrationFiles(
  migration: GeneratedMigration,
  stem: string,
  output: OutputFormat,
): [string, string][] {
  return output === 'sql'
    ? [
        [`${stem}.sql`, renderTimescaleMigrationSql(migration, { section: 'up' })],
        [`${stem}.sql.down`, renderTimescaleMigrationSql(migration, { section: 'down' })],
      ]
    : [[`${stem}.ts`, renderTimescaleMigration(migration)]];
}

/**
 * The live database's TimescaleDB layer, for {@link GenerateFileOptions.existing}. A database
 * without the extension has no TimescaleDB objects, so everything `up` creates is its own — the
 * empty state, rather than a failed `generate` on a database whose `CREATE EXTENSION` is still in
 * an unapplied migration.
 */
export async function readExistingTimescaleLayer(dataSource: DataSource): Promise<SchemaStateIR> {
  try {
    return await introspect(dataSource);
  } catch (error) {
    if (error instanceof TimescaleError && error.code === TimescaleErrorCode.TIMESCALEDB_MISSING) {
      return { hypertables: [], continuousAggregates: [] };
    }
    throw error;
  }
}

export interface GenerateFileOptions {
  /** Directory to write the migration file into. */
  readonly outDir: string;
  /** Migration class-name prefix. Default `'Timescale'`. */
  readonly name?: string;
  /** Override the timestamp (for reproducible output / tests). Default `Date.now()`. */
  readonly timestamp?: number;
  /** Emit format: `ts` (TypeORM class, default) or `sql` (raw `.sql`). */
  readonly output?: OutputFormat;
  /**
   * The `@ContinuousAggregate` classes to include. Must be kept in step with what `check` compares:
   * if `check` can see an aggregate that `generate` cannot emit, drift becomes unfixable through
   * the migration workflow.
   */
  readonly continuousAggregates?: readonly (abstract new (...args: never[]) => unknown)[];
  /**
   * The database's current TimescaleDB layer, so `down` only undoes what `up` creates (see
   * `GenerateMigrationOptions.existing`). The CLI introspects and passes it.
   */
  readonly existing?: SchemaStateIR;
}

/**
 * Generate a migration and write it to `{outDir}/{timestamp}-{name}.ts`, or for `sql` the pair
 * `{timestamp}-{name}.sql` (up) and `{timestamp}-{name}.sql.down` (rollback) — TypeORM's
 * file-naming convention. Files are created exclusively (see {@link writeMigrationFiles}): an
 * existing migration is never overwritten.
 *
 * Returns the written paths and class name, or `null` when there is nothing to do — no
 * `@Hypertable` entities, or (with `existing`) every declared object already exists. No file is
 * written then, so a typo'd/empty DataSource never produces a silent no-op file.
 */
export function generateMigrationFile(
  dataSource: DataSource,
  options: GenerateFileOptions,
  writer: FileWriter = nodeFileWriter,
): { paths: string[]; className: string } | null {
  const base = options.name ?? 'Timescale';
  const output = options.output ?? 'ts';
  const migration = generateTimescaleMigration(dataSource, {
    name: base,
    ...(options.timestamp !== undefined && { timestamp: options.timestamp }),
    // Thread the CAGG list through. Without it `generate` was blind to aggregates while `check`
    // could see them, which is a CLOSED LOOP the user cannot exit: check reports drift, generate
    // writes a migration without the CAGG, the migration runs, check reports the same drift —
    // forever. Being consistently blind was bad; being inconsistently blind is worse.
    ...(options.continuousAggregates !== undefined && {
      continuousAggregates: options.continuousAggregates,
    }),
    ...(options.existing !== undefined && { existing: options.existing }),
  });
  if (migration.up.length === 0) return null;
  const files = timescaleMigrationFiles(
    migration,
    join(options.outDir, `${migration.timestamp}-${base}`),
    output,
  );
  writeMigrationFiles(options.outDir, files, writer);
  return { paths: files.map(([path]) => path), className: migration.name };
}

export interface GenerateComposedFileOptions {
  /** Directory to write the migration file(s) into. */
  readonly outDir: string;
  /** Migration class-name prefix. Default `'Timescale'`. */
  readonly name?: string;
  /** Override the timestamp (for reproducible output / tests). Default `Date.now()`. */
  readonly timestamp?: number;
  /** Emit format: `ts` (TypeORM class, default) or `sql` (one `.sql` file per direction). */
  readonly output?: OutputFormat;
  /** Refuse, instead of removing, a TypeORM statement that targets a TimescaleDB-owned object. */
  readonly strict?: boolean;
  /** The `@ContinuousAggregate` classes, as for {@link GenerateFileOptions}. */
  readonly continuousAggregates?: readonly (abstract new (...args: never[]) => unknown)[];
}

/**
 * `generate --with-typeorm`: compose TypeORM's schema diff and the TimescaleDB layer into one
 * migration and write it.
 *
 * - `ts`: `{outDir}/{timestamp}-{name}.ts`.
 * - `sql`: `{timestamp}-{name}.sql` (up) and `{timestamp}-{name}.sql.down` (rollback). One
 *   direction per file because a plain SQL runner would execute a `-- Down` section straight after
 *   `up`, dropping the tables it had just created (see `renderComposedMigrationSql`). The rollback
 *   deliberately does NOT end in `.sql`: a deploy loop over `migrations/*.sql` (or `**\/*.sql`)
 *   would otherwise pick it up as a forward migration — and `X.down.sql` even sorts before
 *   `X.sql`. Run it explicitly (`psql -f ….sql.down`) when you mean to roll back.
 *
 * Both are rendered before either is written, so a refusal leaves no partial output. Files are
 * created exclusively: an existing migration with the same name is never overwritten, and if the
 * second file of a pair cannot be created the first is removed.
 *
 * Every statement removed from TypeORM's diff is listed, with its reason, and advisories are
 * printed — both BEFORE anything can stop the command, so a no-change run or a refusal still shows
 * them. Statements that cannot run inside a transaction are reported. Returns `null`, writing
 * nothing, when neither half has a change.
 *
 * @param compose Injected for tests; the real generator reads the live database.
 */
export async function generateComposedMigrationFile(
  dataSource: DataSource,
  options: GenerateComposedFileOptions,
  logger: Logger,
  writer: FileWriter = nodeFileWriter,
  compose: (
    dataSource: DataSource,
    options: ComposeOptions,
  ) => Promise<ComposedMigration> = generateComposedMigration,
): Promise<{ paths: string[]; className: string } | null> {
  const base = options.name ?? 'Timescale';
  const output = options.output ?? 'ts';
  const migration = await compose(dataSource, {
    name: base,
    ...(options.timestamp !== undefined && { timestamp: options.timestamp }),
    ...(options.strict === true && { mode: 'strict' }),
    ...(options.continuousAggregates !== undefined && {
      continuousAggregates: options.continuousAggregates,
    }),
  });

  const advisories = migration.advisories ?? [];
  if (advisories.length > 0) logger.log(formatAdvisories(advisories).trimStart());
  // Reported first: after a settled first deploy, TypeORM still proposes dropping the time index on
  // every run, the composer removes it, and BOTH halves come back empty. The user must still see
  // what was removed, or the protection is invisible exactly when it is doing its job.
  if (migration.filtered.length > 0) {
    logger.log(
      `Removed ${migration.filtered.length} TypeORM statement(s) that target TimescaleDB-owned ` +
        `objects (pass --strict to refuse instead):`,
    );
    for (const f of migration.filtered) {
      logger.log(`  • [${f.side}] ${f.statement.sql}\n      ${f.reason}`);
    }
  }
  if (migration.up.length === 0 && migration.down.length === 0) return null;

  const stem = join(options.outDir, `${migration.timestamp}-${base}`);
  // Render everything first: renderComposedMigrationSql throws on a statement a .sql file cannot
  // carry, and nothing should be written until every file is known to render.
  const files: [string, string][] =
    output === 'sql'
      ? [
          [`${stem}.sql`, renderComposedMigrationSql(migration, { section: 'up' })],
          [`${stem}.sql.down`, renderComposedMigrationSql(migration, { section: 'down' })],
        ]
      : [[`${stem}.ts`, renderComposedMigration(migration)]];
  writeMigrationFiles(options.outDir, files, writer);

  const untransacted = nonTransactionalStatements(migration);
  if (untransacted.length > 0) {
    logger.error(
      `Warning: ${untransacted.length} statement(s) cannot run inside a transaction, and TypeORM ` +
        `runs migrations in one by default. Set migrationsTransactionMode: 'none' on the ` +
        `DataSource, or run these outside the migration:\n` +
        untransacted.map((s) => `  • ${s.sql}`).join('\n'),
    );
  }
  return { paths: files.map(([path]) => path), className: migration.name };
}

/** Apply all pending migrations. */
export async function runMigrationsCommand(dataSource: DataSource, logger: Logger): Promise<void> {
  const ran = await dataSource.runMigrations();
  logger.log(
    ran.length === 0
      ? 'No pending migrations.'
      : `Applied ${ran.length} migration(s): ${ran.map((m) => m.name).join(', ')}`,
  );
}

/** Revert the most recently applied migration. */
export async function revertMigrationCommand(
  dataSource: DataSource,
  logger: Logger,
): Promise<void> {
  await dataSource.undoLastMigration();
  logger.log('Reverted the last migration.');
}

/** Report whether any migrations are pending. Returns `true` if there are pending migrations. */
export async function statusCommand(dataSource: DataSource, logger: Logger): Promise<boolean> {
  const pending = await dataSource.showMigrations();
  logger.log(pending ? 'There are pending migrations.' : 'All migrations are applied.');
  return pending;
}

/**
 * Map `status` to a process exit code: `2` when migrations are pending, so `status` works as a CI
 * gate ("is this database behind?") in the same way `check`/`push`/`pull` do. `0` = all applied;
 * `1` stays reserved for the command itself failing.
 */
export function exitCodeForStatus(pending: boolean): number {
  return pending ? 2 : 0;
}

/**
 * Report a {@link Plan} to the logger and return whether it represents drift — the CLI-facing half
 * of the `check` verb, split out from {@link checkCommand} so it is unit-testable without a live
 * DataSource (a canned `Plan` is enough; no DB round-trip needed).
 */
export function reportPlan(plan: Plan, logger: Logger): boolean {
  const advisories = plan.advisories ?? [];
  // `not-expressible` advisories are REAL divergence the engine declined to guess at. Reporting them
  // and still exiting clean would be a false green — the failure mode this whole slice exists to
  // close — so they count as drift for the gate even though they produce no step.
  const blocking = advisories.filter((a) => a.kind === 'not-expressible');
  const hasSteps = !isEmptyPlan(plan);

  if (hasSteps) {
    logger.log(formatPlanWithLint(plan));
  } else if (blocking.length === 0) {
    logger.log('No drift detected — schema matches the @Hypertable declarations.');
  }

  if (advisories.length > 0) logger.log(formatAdvisories(advisories));

  if (!hasSteps && blocking.length > 0) {
    logger.log(
      '\nDrift was found that this engine cannot converge automatically (see above). Resolve it by ' +
        'hand, or align the declarations with the database.',
    );
  }
  return hasSteps || blocking.length > 0;
}

/**
 * Render a plan preview WITH its lint findings.
 *
 * Exists because the lint was originally inside `reportPlan`, which only `check` calls — `push` has
 * its own `formatPlanPreview` path, so the verb that actually CHANGES the database was the one
 * running no analysis at all. Exactly backwards, and the PR claimed otherwise. Both verbs now go
 * through here, so a third caller cannot quietly skip it either.
 */
function formatPlanWithLint(plan: Plan): string {
  const findings = lintPlan(plan);
  return findings.length > 0
    ? `${formatPlanPreview(plan)}\n\n${formatLintFindings(findings)}`
    : formatPlanPreview(plan);
}

/** Render advisories, loudest first, so a clean-looking run still shows what was NOT verified. */
function formatAdvisories(advisories: readonly PlanAdvisory[]): string {
  const render = (a: PlanAdvisory): string => `  - ${a.object}: ${a.detail}`;
  const notExpressible = advisories.filter((a) => a.kind === 'not-expressible');
  const notCompared = advisories.filter((a) => a.kind === 'not-compared');
  const sections: string[] = [];
  if (notExpressible.length > 0) {
    sections.push(`\nNot auto-converged:\n${notExpressible.map(render).join('\n')}`);
  }
  if (notCompared.length > 0) {
    sections.push(`\nNot compared:\n${notCompared.map(render).join('\n')}`);
  }
  return sections.join('\n');
}

/**
 * Diff the live-DB schema (`introspect()`) against the `@Hypertable` decorators
 * (`compileDesiredState()` + `collectRenames()`) and report the result — the `check` CLI verb (a CI
 * drift gate). Returns `true` when drift was found, so the caller (`main.ts`) can set a non-zero
 * exit code without this function reaching into `process` itself.
 */
export async function checkCommand(
  dataSource: DataSource,
  logger: Logger,
  options: Pick<PushOptions, 'continuousAggregates' | 'continuousAggregateRecreate'> = {},
): Promise<boolean> {
  // Delegate to `pushSchema` in preview mode rather than re-composing introspect → compile → diff
  // here. The two used to be parallel implementations, which is how `check` and `push` could drift
  // apart; sharing one path also means the "no aggregates were compared" advisory is raised
  // identically for both.
  const { plan } = await pushSchema(dataSource, { ...options, apply: false });
  return reportPlan(plan, logger);
}

/** The disposition of a {@link pushCommand} run, so `main.ts` can pick an exit code without
 * reaching into `process` itself. */
export type PushOutcome = 'no-drift' | 'previewed' | 'applied' | 'applied-with-drift';

/**
 * CLI half of the `push` verb: report the plan, apply it when asked, and say which happened.
 * Returns the outcome so the caller maps it to an exit code (`previewed` is the script-detectable
 * "there is drift and I did not touch it" signal).
 */
export async function pushCommand(
  dataSource: DataSource,
  logger: Logger,
  options: PushOptions = {},
): Promise<PushOutcome> {
  // Print the plan even when the apply is REFUSED: `applyDirect` throws on a refuse-by-default
  // step, and the computed plan is the most useful thing the user can see at that moment.
  let result;
  try {
    result = await pushSchema(dataSource, options);
  } catch (err) {
    // Best-effort diagnostic, and it must stay best-effort. This recovery call was unguarded, so
    // whenever the original failure had also broken the connection — the common case, since it is
    // usually a database error — the re-introspect threw and THAT error propagated instead of the
    // real one. The user was shown a second, unrelated failure and the actual cause was lost.
    try {
      const { plan } = await pushSchema(dataSource, { ...options, apply: false });
      if (!isEmptyPlan(plan)) logger.log(formatPlanWithLint(plan));
    } catch {
      // Deliberately swallowed: the original error is the one worth reporting.
    }
    throw err;
  }
  const { plan, applied, statements } = result;
  const advisories = plan.advisories ?? [];
  // `push` had its OWN empty-plan branch, so the advisory handling added to `reportPlan` for
  // `check` did not cover it: a database whose only divergence is unconvergeable (a changed refresh
  // threshold, say) produced zero steps, printed "No drift detected", and exited 0 — the same false
  // green, on the other verb. Blocking advisories are drift here too.
  const blocking = advisories.filter((a) => a.kind === 'not-expressible');

  if (isEmptyPlan(plan) && blocking.length === 0) {
    logger.log('No drift detected — the database already matches your @Hypertable declarations.');
    if (advisories.length > 0) logger.log(formatAdvisories(advisories));
    return 'no-drift';
  }

  if (isEmptyPlan(plan)) {
    // Blocking advisories only: there is nothing to apply, but this is NOT a clean run.
    logger.log(formatAdvisories(advisories));
    logger.log(
      '\nDrift was found that this engine cannot converge automatically (see above). Resolve it by ' +
        'hand, or align the declarations with the database.',
    );
    return 'previewed';
  }

  logger.log(formatPlanWithLint(plan));
  if (advisories.length > 0) logger.log(formatAdvisories(advisories));

  // Steps deliberately not applied. This has to be reported even on the success path: the plan
  // above LISTS the step, so silence here would read as "it ran".
  if (result.heldBack.length > 0) {
    logger.log(
      `\nHELD BACK — ${result.heldBack.length} step(s) shown above were NOT applied:\n` +
        result.heldBack
          .map((h) => `  • ${describeOperation(h.step.operation)}\n    ${h.reason}`)
          .join('\n'),
    );
  }

  if (!applied) {
    // Telling someone who just passed --apply to "re-run with --apply" is nonsense, and pointing
    // them at --allow-refused is a dead end here: `plan` mode forbids the step under every flag.
    // It also directly contradicts the HELD BACK block printed immediately above.
    if (options.apply === true && result.heldBack.length > 0) {
      logger.log(
        `\nNothing was applied — every step in this plan is held back by ` +
          `continuousAggregateRecreate: 'plan', which shows the step and never runs it.` +
          `\nTo apply it: --cagg-recreate apply --allow-refused (it DROPs and recreates the ` +
          `aggregate, discarding its materialized rows).`,
      );
      return 'previewed'; // exit 2 — the drift is real and still there
    }
    logger.log(
      '\nPreview only — nothing was applied. Re-run with --apply to converge the database.' +
        '\nIf the plan is missing a change you expected, see --allow-drops (reversible policy ' +
        'removals) and --allow-refused (operations classified refuse-by-default).',
    );
    return 'previewed';
  }

  // Steps ran, but a held-back one means the database still does NOT match the declarations.
  // Returning 'applied' (exit 0) here would tell CI it converged while the drift shown above
  // remains — the same affirmative false claim the blocking-advisory branch below exists to avoid.
  if (result.heldBack.length > 0) {
    logger.log(
      `\nApplied ${statements.length} statement(s), but ${result.heldBack.length} step(s) were ` +
        `HELD BACK (see above). The database does NOT yet match your declarations.`,
    );
    return 'applied-with-drift';
  }

  if (blocking.length > 0) {
    // Applied what could be applied, but divergence REMAINS. Returning 'applied' here (exit 0) with
    // "the database now matches your entities" would be an affirmative false claim — worse than the
    // silence this slice set out to fix, because the user is told convergence happened. Blocking
    // advisories are drift whether or not the plan also had executable steps.
    logger.log(
      `\nApplied ${statements.length} statement(s), but drift REMAINS that this engine cannot ` +
        `converge automatically (see above). The database does NOT yet match your declarations.`,
    );
    return 'applied-with-drift';
  }

  // A `needs-recompress` step changes the CATALOG only. Existing compressed chunks keep the old
  // segmentby/orderby layout until they are rewritten, and the catalog reports the new setting
  // either way — so a later `check` looks clean while the stored data does not match.
  //
  // Without this branch `push --apply` printed the linter's own TSDB003 warning saying exactly that,
  // and then asserted on the very next line that "the database now matches your entities", exiting
  // 0 for CI. Two contradictory claims in one run, and the confident one was wrong.
  const needsRecompress = plan.steps.filter((s) => s.safety === 'needs-recompress');
  if (needsRecompress.length > 0) {
    const tables = [
      ...new Set(
        needsRecompress.map((s) =>
          'table' in s.operation ? String(s.operation.table) : 'unknown table',
        ),
      ),
    ];
    logger.log(
      `\nApplied ${statements.length} statement(s). The CATALOG now matches your entities, but ` +
        `${needsRecompress.length} change(s) do not touch data already written: existing compressed ` +
        `chunks on ${tables.join(', ')} still carry the previous columnstore layout.\n` +
        `Rewrite them with planRecompression()/applyRecompression() — a later drift check will look ` +
        `clean before you do, because the catalog already reports the new setting.`,
    );
    return 'applied-with-drift';
  }

  logger.log(
    `\nApplied ${statements.length} statement(s) — the database now matches your entities.`,
  );
  return 'applied';
}

/** The disposition of a {@link mixCommand} run. */
export type MixOutcome = 'clean' | 'attention' | 'applied' | 'applied-with-attention';

/**
 * Decide a {@link mixCommand} outcome from its two halves.
 *
 * Pure and exported so the whole 3x4 matrix is testable without a database. It was previously
 * inline, and the two defects below both lived in a branch no test could reach — the integration
 * test only ever ran preview mode, so `--apply` combinations were structurally unreachable.
 */
export function mixOutcome(pulled: PullOutcome, pushed: PushOutcome): MixOutcome {
  // A PARTIAL pull is never a success, whatever the push did.
  //
  // This function used to start with `if (pushed === 'applied') return 'applied'`, so a partial pull
  // followed by a successful apply exited 0. That is precisely the false green mixCommand's own
  // warning describes twelve lines above it — "converging toward code that does not yet describe the
  // database is how something gets dropped". The doctrine was written in prose and then not encoded.
  if (pulled === 'partial') {
    return pushed === 'applied' ? 'applied-with-attention' : 'attention';
  }

  if (pushed === 'applied') return 'applied';

  // A push that RAN statements and still left unconvergeable drift used to collapse to plain
  // 'attention' — the identical value a preview-only run produces — so the "the push was applied,
  // but…" warning never printed and the report hid that the database had been changed. The exit
  // code was 2 either way, so the gate was right and only the report was wrong; that is still worth
  // fixing, because the operator reads the report to decide what to do next.
  if (pushed === 'applied-with-drift') return 'applied-with-attention';

  // `complete` means the pull SUCCEEDED in reproducing what the database has — it is a good outcome,
  // not a problem. Requiring `nothing-to-pull` for `clean` (as this once did) meant only a database
  // with NO TimescaleDB objects could ever be clean, so `mix` exited 2 on every real database. That
  // makes the exit code meaningless, which is the same disease as exiting 0 when it should not.
  return pushed === 'no-drift' ? 'clean' : 'attention';
}

/**
 * `mix` — pull, then push, in one command.
 *
 * Adopting this library on an existing database means answering two questions at once: what is in
 * the DB that the entities do not describe, and what do the entities declare that the DB lacks.
 * That is where someone converges the wrong direction, so `mix` answers both together.
 *
 * Deliberately ORCHESTRATION, not new logic: it calls `pullCommand` then `pushCommand` and reuses
 * their guards, reporting and exit-code semantics wholesale. A reimplementation here would be a
 * second place for "preview by default" to be got wrong.
 *
 * ORDER IS LOAD-BEARING. The pull runs FIRST, capturing the database as it is *before* any
 * convergence. Running it after an `--apply` would describe a database the engine had just changed,
 * which is not a record of what was there — and that record is the whole point when you are adopting
 * against a schema nobody has modelled yet.
 */
export async function mixCommand(
  dataSource: DataSource,
  logger: Logger,
  fileOptions: PullFileOptions,
  pushOptions: PushOptions = {},
): Promise<MixOutcome> {
  logger.log('── pull: what the database has that your code does not ──');
  // Only write the migration when the caller explicitly asked for the artifact. `mix` is
  // preview-by-default for the DATABASE, but it used to write a file on EVERY run — including a
  // read-only CI drift check — so repeated runs accumulated near-identical migrations in the working
  // tree. Previewing should not leave litter behind.
  const pulled = await pullCommand(dataSource, logger, {
    ...fileOptions,
    write: fileOptions.write ?? false,
  });

  if (pulled === 'partial') {
    // Said BEFORE the push plan, not after. Converging toward code that does not yet describe the
    // database is how something gets dropped, and a caveat printed underneath the plan is a caveat
    // read second.
    logger.log(
      '\n⚠  The pull above is INCOMPLETE (see the coverage report). Your code cannot yet describe ' +
        'everything this database contains — review that before acting on the plan below.',
    );
  }

  logger.log('\n── push: what your code declares that the database lacks ──');
  const pushed = await pushCommand(dataSource, logger, pushOptions);

  const outcome = mixOutcome(pulled, pushed);
  if (outcome === 'applied-with-attention') {
    // Say plainly that a mutation HAPPENED and the run is still not clean. Collapsing this into
    // plain 'attention' would exit correctly while hiding that the database was changed.
    logger.log(
      '\n⚠  The push was applied, but the pull above was INCOMPLETE — your code still does not ' +
        'describe everything this database contains. Exiting non-zero.',
    );
  }
  return outcome;
}

/**
 * `clean` and `applied` are the only zeros.
 *
 * `applied-with-attention` MUST be non-zero: statements ran, but the pull could not fully describe
 * the database, so the run is not something automation should treat as success.
 */
export function exitCodeForMix(outcome: MixOutcome): number {
  return outcome === 'clean' || outcome === 'applied' ? 0 : 2;
}

/** The disposition of a {@link pullCommand} run, so `main.ts` can pick an exit code. */
export type PullOutcome = 'nothing-to-pull' | 'complete' | 'partial';

export interface PullFileOptions {
  /** Directory to write the reproduced migration into. */
  readonly outDir: string;
  /** Migration class-name prefix. Default `'Timescale'`. */
  readonly name?: string;
  /** Emit format: `ts` (TypeORM class, default) or `sql` (raw `.sql`). */
  readonly output?: OutputFormat;
  /** Override the timestamp (for reproducible output / tests). */
  readonly timestamp?: number;
  /**
   * Write the migration file. Default `true`.
   *
   * `mix` passes `false` unless the artifact was asked for. `mix` is preview-by-default for the
   * DATABASE, but every invocation — including a read-only CI drift check — used to drop a
   * timestamped file into `outDir`, so repeated CI runs accumulated near-identical migrations in the
   * working tree. Previewing should not leave litter behind.
   */
  readonly write?: boolean;
}

/**
 * CLI half of the `pull` verb: reproduce the live database's TimescaleDB layer as a migration file
 * and report coverage.
 *
 * The coverage report is printed on EVERY path, including the fully-successful one — a report that
 * appeared only on failure would let a silent partial read as a complete copy. The outcome is
 * returned so `main.ts` maps `partial` to a non-zero exit without this function touching `process`.
 */
export async function pullCommand(
  dataSource: DataSource,
  logger: Logger,
  options: PullFileOptions,
  writer: FileWriter = nodeFileWriter,
): Promise<PullOutcome> {
  const base = options.name ?? 'Timescale';
  const output = options.output ?? 'ts';
  const { migration, coverage } = await pullSchema(dataSource, {
    name: base,
    ...(options.timestamp !== undefined && { timestamp: options.timestamp }),
  });

  if (migration.up.length === 0) {
    // Nothing reproducible. Write no file (same "no silent empty migration" rule as `generate`),
    // but still say WHY — an empty pull with skips is a very different situation from an empty
    // pull of a database that genuinely has no Timescale objects.
    logger.log(
      coverage.skipped.length > 0
        ? 'Nothing could be reproduced from this database — see the coverage report below.'
        : 'No TimescaleDB objects found on this database — nothing to pull.',
    );
    logger.log(formatPullCoverage(coverage));
    return coverage.skipped.length > 0 ? 'partial' : 'nothing-to-pull';
  }

  if (options.write ?? true) {
    const files = timescaleMigrationFiles(
      migration,
      join(options.outDir, `${migration.timestamp}-${base}`),
      output,
    );
    writeMigrationFiles(options.outDir, files, writer);
    logger.log(`Reproduced migration: ${files.map(([path]) => path).join(', ')}`);
  } else {
    logger.log(
      `Reproduced ${migration.up.length} statement(s) — no file written (preview). ` +
        `Run \`pull\` to write the migration.`,
    );
  }
  logger.log(formatPullCoverage(coverage));

  if (!coverage.complete) {
    logger.log(
      '\nThis is a PARTIAL reproduction — the objects listed above are not in the generated ' +
        'migration. Applying it to an empty database will NOT yield an identical schema.',
    );
    return 'partial';
  }
  return 'complete';
}

/**
 * Map a {@link PushOutcome} to a process exit code.
 *
 * Extracted from `main.ts` purely so it is testable: the bin's dispatch had no test, so the
 * mapping that makes `pull`/`push` usable as CI gates ("did this find drift?") was asserted
 * nowhere, and silently returning 0 on drift would make a gate that never fails.
 *
 * `2` rather than `1` for the found-but-not-applied case, so a script can tell "there is drift"
 * apart from "the command itself failed" (which exits 1).
 */
export function exitCodeForPush(outcome: PushOutcome): number {
  // 'applied-with-drift' must NOT be 0: statements ran, but divergence the engine cannot express
  // is still there. Exiting 0 would tell CI the schema converged when it did not.
  return outcome === 'previewed' || outcome === 'applied-with-drift' ? 2 : 0;
}

/**
 * Map a {@link PullOutcome} to a process exit code. `2` = the reproduction is PARTIAL — exiting 0
 * there would let CI treat an incomplete schema copy as a faithful one.
 */
export function exitCodeForPull(outcome: PullOutcome): number {
  return outcome === 'partial' ? 2 : 0;
}
