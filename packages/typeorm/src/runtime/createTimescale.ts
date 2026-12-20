import type { DataSource, EntityTarget, ObjectLiteral, Repository } from 'typeorm';
import {
  refreshContinuousAggregateSQL,
  TimescaleError,
  TimescaleErrorCode,
  validateHypertableMetadata,
} from '@blueprime/timescaledb-core';
import type { DriftItem, TimescaleEntityMetadata } from '@blueprime/timescaledb-core';
import { getTimescaleMetadata } from '../decorators/index.js';
import { TimescaleQueryBuilder } from '../query/TimescaleQueryBuilder.js';
import {
  getTimeBucket,
  type GetTimeBucketOptions,
  type TimeBucketRow,
} from '../query/getTimeBucket.js';
import {
  approxCountDistinct,
  downsampleASAP,
  downsampleLTTB,
  getCandlesticks,
  getCounterAgg,
  getPercentileRanks,
  getPercentiles,
  getRegression,
  getDeadRanges,
  getHeartbeatHealth,
  getLiveRanges,
  getMostCommonValues,
  getStateAt,
  getStateDurations,
  getStatePeriods,
  getStateTimeline,
  getStats,
  getTDigestPercentiles,
  getTDigestPercentileRanks,
  getTimeWeight,
  getTopN,
  isLiveAt,
  type ApproxCountDistinctOptions,
  type Candle,
  type CounterSummary,
  type DownsampleOptions,
  type DownsampledPoint,
  type GetCandlesticksOptions,
  type GetCounterAggOptions,
  type GetPercentileRanksOptions,
  type GetPercentilesOptions,
  type GetRegressionOptions,
  type GetStateAtOptions,
  type GetStateDurationsOptions,
  type GetStatePeriodsOptions,
  type GetStateTimelineOptions,
  type GetStatsOptions,
  type GetTimeWeightOptions,
  type GetTopNOptions,
  type GetMostCommonValuesOptions,
  type HeartbeatHealth,
  type HeartbeatWindow,
  type IsLiveAtOptions,
  type MostCommonValue,
  type PercentileResult,
  type Period,
  type Regression,
  type StateDuration,
  type StateInterval,
  type StatsSummary,
  type TDigestResult,
  type GetTDigestPercentilesOptions,
  type GetTDigestPercentileRanksOptions,
  type TimeWeight,
} from '../query/toolkit.js';
import { assertSchema, type AssertSchemaOptions } from './assertSchema.js';
import {
  listHypertables,
  listChunks,
  listContinuousAggregates,
  listJobs,
  getJobStats,
  runJob,
  addJob,
  alterJob,
  deleteJob,
  type HypertableInfo,
  type ChunkInfo,
  type ContinuousAggregateInfo,
  type JobInfo,
  type JobStats,
  type ListChunksOptions,
  type ListJobsOptions,
  type AddJobOptions,
  type AlterJobChanges,
} from './info.js';

/** A TypeORM repository augmented (per instance) with its validated hypertable metadata. */
export interface TimescaleRepository<T extends ObjectLiteral> extends Repository<T> {
  /** Validated hypertable metadata for this entity. */
  readonly timescaleMetadata: TimescaleEntityMetadata;
  /**
   * A fluent {@link TimescaleQueryBuilder} over this repository for ad-hoc
   * hyperfunction queries (raw-identifier tier).
   */
  timescaleQueryBuilder(alias?: string): TimescaleQueryBuilder<T>;
  /**
   * Typed `time_bucket` convenience: aggregate rows into time buckets. Resolves
   * entity property names to DB columns; returns raw rows (coerce with the
   * `result-mapper` helpers).
   */
  getTimeBucket(options: GetTimeBucketOptions): Promise<TimeBucketRow[]>;
  /**
   * Typed OHLCV candlesticks (`candlestick_agg`). Requires `timescaledb_toolkit`
   * (throws `TSDB_TOOLKIT_MISSING` if absent).
   */
  getCandlesticks(options: GetCandlesticksOptions): Promise<Candle[]>;
  /**
   * Approximate distinct count via toolkit HyperLogLog
   * (`distinct_count(approx_count_distinct(col))`), returned as a string. Requires
   * `timescaledb_toolkit` (throws `TSDB_TOOLKIT_MISSING` if absent).
   */
  approxCountDistinct(options: ApproxCountDistinctOptions): Promise<string>;
  /**
   * Typed 1D statistics (`stats_agg`) — average/sum and sample/population moments.
   * `null` when the set is empty. Requires `timescaledb_toolkit`.
   */
  getStats(options: GetStatsOptions): Promise<StatsSummary | null>;
  /**
   * Typed 2D linear regression (`stats_agg(y, x)`) — slope/intercept/correlation/R².
   * `null` when the set is empty. Requires `timescaledb_toolkit`.
   */
  getRegression(options: GetRegressionOptions): Promise<Regression | null>;
  /**
   * Typed approximate percentiles (`percentile_agg`, uddsketch). `null` when the set
   * is empty. Requires `timescaledb_toolkit`.
   */
  getPercentiles(options: GetPercentilesOptions): Promise<PercentileResult | null>;
  /**
   * Typed approximate percentile ranks (`approx_percentile_rank`). `null` when the set
   * is empty. Requires `timescaledb_toolkit`.
   */
  getPercentileRanks(options: GetPercentileRanksOptions): Promise<number[] | null>;
  /**
   * Typed approximate percentiles via a **T-Digest** sketch (`tdigest`) — higher tail
   * accuracy than uddsketch; returns the values plus mean/min/max/count, or `null` when
   * the set is empty. Requires `timescaledb_toolkit`.
   */
  getTDigestPercentiles(options: GetTDigestPercentilesOptions): Promise<TDigestResult | null>;
  /**
   * Typed T-Digest percentile ranks (`approx_percentile_rank`). `null` when the set is
   * empty. Requires `timescaledb_toolkit`.
   */
  getTDigestPercentileRanks(options: GetTDigestPercentileRanksOptions): Promise<number[] | null>;
  /**
   * Typed `counter_agg` summary (delta/rate/resets for a monotonic counter). `null`
   * when the set is empty. Requires `timescaledb_toolkit`.
   */
  getCounterAgg(options: GetCounterAggOptions): Promise<CounterSummary | null>;
  /**
   * Typed `time_weight` summary (time-weighted average + integral). `null` when the
   * set is empty. Requires `timescaledb_toolkit`.
   */
  getTimeWeight(options: GetTimeWeightOptions): Promise<TimeWeight | null>;
  /**
   * Time spent in each state (`state_agg` + `into_values`), in seconds. Requires
   * `timescaledb_toolkit`.
   */
  getStateDurations(options: GetStateDurationsOptions): Promise<StateDuration[]>;
  /**
   * Ordered timeline of state intervals (`state_agg` + `state_timeline`). Requires
   * `timescaledb_toolkit`.
   */
  getStateTimeline(options: GetStateTimelineOptions): Promise<StateInterval[]>;
  /**
   * The state in effect at a given instant (`state_agg` + `state_at`). `null` when out
   * of range / empty. Requires `timescaledb_toolkit`.
   */
  getStateAt(options: GetStateAtOptions): Promise<string | null>;
  /**
   * The periods during which a given state was in effect (`state_agg` +
   * `state_periods`). Requires `timescaledb_toolkit`.
   */
  getStatePeriods(options: GetStatePeriodsOptions): Promise<Period[]>;
  /**
   * The most common values with estimated frequency bounds (`mcv_agg` + `into_values`).
   * Requires `timescaledb_toolkit`.
   */
  getMostCommonValues(options: GetMostCommonValuesOptions): Promise<MostCommonValue[]>;
  /**
   * The top `n` most common values (`mcv_agg` + `topn`). Requires `timescaledb_toolkit`.
   */
  getTopN(options: GetTopNOptions): Promise<string[]>;
  /**
   * Liveness/uptime summary over a window (`heartbeat_agg`). `null` when there are no
   * heartbeats in the window. Requires `timescaledb_toolkit`.
   */
  getHeartbeatHealth(options: HeartbeatWindow): Promise<HeartbeatHealth | null>;
  /** The live `[startTime, endTime)` ranges (`heartbeat_agg` + `live_ranges`). */
  getLiveRanges(options: HeartbeatWindow): Promise<Period[]>;
  /** The dead `[startTime, endTime)` ranges (`heartbeat_agg` + `dead_ranges`). */
  getDeadRanges(options: HeartbeatWindow): Promise<Period[]>;
  /**
   * Whether the system was live at `at` (`heartbeat_agg` + `live_at`). `null` when there
   * are no heartbeats in the window. Requires `timescaledb_toolkit`.
   */
  isLiveAt(options: IsLiveAtOptions): Promise<boolean | null>;
  /**
   * Largest-Triangle-Three-Buckets downsample (`lttb`) — `resolution` points that best
   * preserve the series' visual shape. Requires `timescaledb_toolkit`.
   */
  downsampleLTTB(options: DownsampleOptions): Promise<DownsampledPoint[]>;
  /**
   * ASAP-smoothing downsample (`asap_smooth`) to `resolution` points. Requires
   * `timescaledb_toolkit`.
   */
  downsampleASAP(options: DownsampleOptions): Promise<DownsampledPoint[]>;
}

/** A DataSource-scoped TimescaleDB context. Bound to ONE DataSource — never global. */
export interface TimescaleContext {
  readonly dataSource: DataSource;
  /** Get a hypertable repository. Throws if the entity is not a `@Hypertable`. */
  getRepository<T extends ObjectLiteral>(entity: EntityTarget<T>): TimescaleRepository<T>;
  /**
   * Verify the live database matches the `@Hypertable` entities on this DataSource.
   * Throws `TimescaleError(SCHEMA_DRIFT)` on drift (`mode: 'assert'`, default) or
   * logs and returns it (`mode: 'warn'`). Returns `[]` when in sync.
   */
  assertSchema(options?: AssertSchemaOptions): Promise<DriftItem[]>;
  /**
   * Refresh a continuous aggregate over `[start, end)` (both optional → open bound /
   * full refresh) via `refresh_continuous_aggregate`. Runs **standalone** (this
   * procedure cannot run inside a transaction block). `view` is the CAGG name,
   * optionally `schema.view`.
   *
   * Note: it executes on its own pooled connection via `dataSource.query()`, so it is
   * NOT enrolled in any surrounding `dataSource.transaction(...)` callback — the refresh
   * commits independently and is not undone if that outer transaction later rolls back
   * (by necessity: the refresh cannot run inside a transaction). Call it outside a txn.
   */
  refreshContinuousAggregate(
    view: string,
    options?: { readonly start?: Date | string; readonly end?: Date | string },
  ): Promise<void>;
  /** All hypertables on this database (`timescaledb_information.hypertables`). */
  listHypertables(): Promise<HypertableInfo[]>;
  /** Chunks, optionally filtered to one hypertable (`timescaledb_information.chunks`). */
  listChunks(options?: ListChunksOptions): Promise<ChunkInfo[]>;
  /** All continuous aggregates (`timescaledb_information.continuous_aggregates`). */
  listContinuousAggregates(): Promise<ContinuousAggregateInfo[]>;
  /** Background jobs, optionally filtered to one hypertable (`timescaledb_information.jobs`). */
  listJobs(options?: ListJobsOptions): Promise<JobInfo[]>;
  /** One job's execution stats (`timescaledb_information.job_stats`), or `null` if unknown. */
  getJobStats(jobId: number): Promise<JobStats | null>;
  /**
   * Run a background job now via `run_job(<id>)`. Executes standalone (a job's action may
   * not run inside a transaction), so it is not enrolled in a surrounding transaction.
   */
  runJob(jobId: number): Promise<void>;
  /**
   * Register a user-defined action job (`add_job(<proc>, …)`), returning its id. `proc` is
   * an existing stored procedure `(job_id int, config jsonb)` name.
   */
  addJob(proc: string, options: AddJobOptions): Promise<number>;
  /**
   * Change an existing job (`alter_job`). Only the fields you set are sent; omitted fields
   * are unchanged. `config`, when set, replaces the whole config (not merged).
   */
  alterJob(jobId: number, changes: AlterJobChanges): Promise<void>;
  /** Delete a job (`delete_job(<id>)`). */
  deleteJob(jobId: number): Promise<void>;
}

/**
 * Create a TimescaleDB context scoped to a single `DataSource`.
 *
 * This is the structural fix for the predecessor's fatal bug: there is NO global
 * state and NO prototype mutation. Repositories are augmented **per instance**
 * (`Object.assign` on the returned repository), so importing or using this package
 * can never alter `DataSource.prototype` / `Repository.prototype`, and two
 * DataSources in one process stay fully isolated.
 */
export function createTimescale(dataSource: DataSource): TimescaleContext {
  return {
    dataSource,
    getRepository<T extends ObjectLiteral>(entity: EntityTarget<T>): TimescaleRepository<T> {
      if (typeof entity !== 'function') {
        throw new TimescaleError(
          TimescaleErrorCode.INVALID_ARGUMENT,
          'getRepository requires the entity CLASS (so its @Hypertable metadata can be resolved), not a name or schema',
          { entity: String(entity) },
        );
      }
      const ctor = entity as (abstract new (...args: never[]) => unknown) & {
        readonly name: string;
      };
      const meta = getTimescaleMetadata(ctor);
      if (!meta) {
        throw new TimescaleError(
          TimescaleErrorCode.NOT_A_HYPERTABLE,
          `${ctor.name} is not a @Hypertable entity — decorate it with @Hypertable() to use a Timescale repository`,
          { entity: ctor.name },
        );
      }
      validateHypertableMetadata(meta, ctor.name);

      const repo = dataSource.getRepository<T>(entity);
      // validateHypertableMetadata guarantees a time column exists (from @TimeColumn
      // or options.timeColumn). It is the PROPERTY name; every helper maps it to the DB column.
      const timeColumn = meta.timeColumn ?? meta.options.timeColumn;
      if (timeColumn === undefined) {
        throw new TimescaleError(
          TimescaleErrorCode.NO_TIME_COLUMN,
          `${ctor.name} has no resolvable time column`,
          { entity: ctor.name },
        );
      }
      // Augment a DELEGATING wrapper (Object.create), NOT the repository itself.
      // `dataSource.getRepository()` returns a cached singleton, so mutating it with
      // Object.assign would leak `getTimeBucket`/`timescaleMetadata` onto every later
      // plain `getRepository(Entity)`. Object.create keeps the cached repo untouched
      // (the wrapper inherits its methods via the prototype chain) — and we still
      // never touch Repository.prototype.
      // Every method runs against its RECEIVER, not the repository captured here. TypeORM's
      // `manager.withRepository(repo)` (the documented way to use a custom repository inside a
      // transaction) builds a NEW Repository bound to the transaction's manager and copies these own
      // properties onto it. A method that closed over `repo` kept querying through the ORIGINAL
      // manager, so a transactional `getTimeBucket` silently ran outside the transaction (#299).
      // A detached call (`const { getTimeBucket } = repo`) has no usable receiver and falls back
      // to the captured repository, which is what it always used.
      const self = (receiver: unknown): Repository<T> =>
        typeof receiver === 'object' &&
        receiver !== null &&
        typeof (receiver as { createQueryBuilder?: unknown }).createQueryBuilder === 'function' &&
        (receiver as { manager?: unknown }).manager !== undefined
          ? (receiver as Repository<T>)
          : repo;
      const augmented = Object.create(repo) as TimescaleRepository<T>;
      return Object.assign(augmented, {
        timescaleMetadata: meta,
        timescaleQueryBuilder(alias = 'e'): TimescaleQueryBuilder<T> {
          return new TimescaleQueryBuilder<T>(self(this).createQueryBuilder(alias));
        },
        getTimeBucket(options: GetTimeBucketOptions): Promise<TimeBucketRow[]> {
          return getTimeBucket(self(this), timeColumn, options);
        },
        getCandlesticks(options: GetCandlesticksOptions): Promise<Candle[]> {
          return getCandlesticks(self(this), timeColumn, options);
        },
        approxCountDistinct(options: ApproxCountDistinctOptions): Promise<string> {
          return approxCountDistinct(self(this), timeColumn, options);
        },
        getStats(options: GetStatsOptions): Promise<StatsSummary | null> {
          return getStats(self(this), timeColumn, options);
        },
        getRegression(options: GetRegressionOptions): Promise<Regression | null> {
          return getRegression(self(this), timeColumn, options);
        },
        getPercentiles(options: GetPercentilesOptions): Promise<PercentileResult | null> {
          return getPercentiles(self(this), timeColumn, options);
        },
        getPercentileRanks(options: GetPercentileRanksOptions): Promise<number[] | null> {
          return getPercentileRanks(self(this), timeColumn, options);
        },
        getTDigestPercentiles(
          options: GetTDigestPercentilesOptions,
        ): Promise<TDigestResult | null> {
          return getTDigestPercentiles(self(this), timeColumn, options);
        },
        getTDigestPercentileRanks(
          options: GetTDigestPercentileRanksOptions,
        ): Promise<number[] | null> {
          return getTDigestPercentileRanks(self(this), timeColumn, options);
        },
        getCounterAgg(options: GetCounterAggOptions): Promise<CounterSummary | null> {
          return getCounterAgg(self(this), timeColumn, options);
        },
        getTimeWeight(options: GetTimeWeightOptions): Promise<TimeWeight | null> {
          return getTimeWeight(self(this), timeColumn, options);
        },
        getStateDurations(options: GetStateDurationsOptions): Promise<StateDuration[]> {
          return getStateDurations(self(this), timeColumn, options);
        },
        getStateTimeline(options: GetStateTimelineOptions): Promise<StateInterval[]> {
          return getStateTimeline(self(this), timeColumn, options);
        },
        getStateAt(options: GetStateAtOptions): Promise<string | null> {
          return getStateAt(self(this), timeColumn, options);
        },
        getStatePeriods(options: GetStatePeriodsOptions): Promise<Period[]> {
          return getStatePeriods(self(this), timeColumn, options);
        },
        getMostCommonValues(options: GetMostCommonValuesOptions): Promise<MostCommonValue[]> {
          return getMostCommonValues(self(this), timeColumn, options);
        },
        getTopN(options: GetTopNOptions): Promise<string[]> {
          return getTopN(self(this), timeColumn, options);
        },
        getHeartbeatHealth(options: HeartbeatWindow): Promise<HeartbeatHealth | null> {
          return getHeartbeatHealth(self(this), timeColumn, options);
        },
        getLiveRanges(options: HeartbeatWindow): Promise<Period[]> {
          return getLiveRanges(self(this), timeColumn, options);
        },
        getDeadRanges(options: HeartbeatWindow): Promise<Period[]> {
          return getDeadRanges(self(this), timeColumn, options);
        },
        isLiveAt(options: IsLiveAtOptions): Promise<boolean | null> {
          return isLiveAt(self(this), timeColumn, options);
        },
        downsampleLTTB(options: DownsampleOptions): Promise<DownsampledPoint[]> {
          return downsampleLTTB(self(this), timeColumn, options);
        },
        downsampleASAP(options: DownsampleOptions): Promise<DownsampledPoint[]> {
          return downsampleASAP(self(this), timeColumn, options);
        },
      });
    },
    assertSchema(options?: AssertSchemaOptions): Promise<DriftItem[]> {
      return assertSchema(dataSource, options);
    },
    async refreshContinuousAggregate(
      view: string,
      options?: { readonly start?: Date | string; readonly end?: Date | string },
    ): Promise<void> {
      // Bind start/end positionally only when provided; an omitted bound is NULL (open).
      const params: unknown[] = [];
      const startToken = options?.start != null ? `$${params.push(options.start)}` : 'NULL';
      const endToken = options?.end != null ? `$${params.push(options.end)}` : 'NULL';
      // Plain query() runs on a pooled connection in autocommit (no BEGIN/COMMIT), which
      // is required — refresh_continuous_aggregate() cannot run inside a transaction block.
      await dataSource.query(refreshContinuousAggregateSQL(view, startToken, endToken), params);
    },
    listHypertables(): Promise<HypertableInfo[]> {
      return listHypertables(dataSource);
    },
    listChunks(options?: ListChunksOptions): Promise<ChunkInfo[]> {
      return listChunks(dataSource, options);
    },
    listContinuousAggregates(): Promise<ContinuousAggregateInfo[]> {
      return listContinuousAggregates(dataSource);
    },
    listJobs(options?: ListJobsOptions): Promise<JobInfo[]> {
      return listJobs(dataSource, options);
    },
    getJobStats(jobId: number): Promise<JobStats | null> {
      return getJobStats(dataSource, jobId);
    },
    runJob(jobId: number): Promise<void> {
      return runJob(dataSource, jobId);
    },
    addJob(proc: string, options: AddJobOptions): Promise<number> {
      return addJob(dataSource, proc, options);
    },
    alterJob(jobId: number, changes: AlterJobChanges): Promise<void> {
      return alterJob(dataSource, jobId, changes);
    },
    deleteJob(jobId: number): Promise<void> {
      return deleteJob(dataSource, jobId);
    },
  };
}
