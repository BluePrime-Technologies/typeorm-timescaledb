/**
 * Shared TimescaleDB container harness for the integration suites (#311).
 *
 * Every `*.integration.test.ts` used to start its own container with the same chain, and an
 * occasional start failed the whole file. Two failure modes showed up in `ci-local --full-matrix`,
 * roughly one cell in eleven:
 *
 * - `Timed out after 10000ms while waiting for container ports to be bound to the host`.
 *   Testcontainers 12 polls `docker inspect` for the port binding with a HARD-CODED 10 s limit
 *   (`inspectContainerUntilPortsExposed`, not reachable through `withStartupTimeout`) and never
 *   retries. A run starts up to ~14 containers at once, and under that burst Docker can take longer.
 * - `Connection terminated unexpectedly` on the first connection, after the wait strategy had
 *   already seen the server's second "ready to accept connections" line inside the container. The
 *   log line proves the server is up, not that the host-side port forward is passing traffic yet.
 *
 * `startTimescale` therefore retries a start that failed for one of those transient reasons, and
 * does not return until a real client connection from the host has succeeded. A permanent failure
 * (a missing image, bad credentials) is thrown at once. Everything runs inside one overall budget
 * that is below the shortest `beforeAll` timeout of the suites (180 s), so a hook never times out
 * while a start is still in flight, and a container whose start failed is removed before the next
 * attempt rather than left running until Ryuk reaps it.
 *
 * `packages/cross-store` imports this file by relative path, so its integration suites need the
 * full workspace install that CI and `ci-local` do (this file resolves `pg` and
 * `testcontainers` from `packages/typeorm`).
 */
import { createRequire } from 'node:module';
import {
  GenericContainer,
  Wait,
  getContainerRuntimeClient,
  type StartedTestContainer,
} from 'testcontainers';

export const PG_USER = 'postgres';
export const PG_PASSWORD = 'test';
export const PG_DATABASE = 'test';

/**
 * Which environment variable a suite runs under.
 *
 * - `stock`: `TIMESCALE_IMAGE` only, for suites that need the stock image's behaviour (or that are
 *   not meant to run in the toolkit job).
 * - `toolkit`: `TIMESCALE_TOOLKIT_IMAGE` only.
 * - `any`: `TIMESCALE_IMAGE`, else `TIMESCALE_TOOLKIT_IMAGE`, for suites that run in both jobs.
 */
export type ImageKind = 'stock' | 'toolkit' | 'any';

/** The image a suite should use, or `undefined` to skip it. Empty strings count as unset. */
export function resolveImage(
  kind: ImageKind,
  // Literal names, so scripts/check-turbo-env.mjs can see them declared in turbo.json.
  env: Readonly<Record<string, string | undefined>> = {
    TIMESCALE_IMAGE: process.env.TIMESCALE_IMAGE,
    TIMESCALE_TOOLKIT_IMAGE: process.env.TIMESCALE_TOOLKIT_IMAGE,
  },
): string | undefined {
  const stock = env.TIMESCALE_IMAGE || undefined;
  const toolkit = env.TIMESCALE_TOOLKIT_IMAGE || undefined;
  if (kind === 'stock') return stock;
  if (kind === 'toolkit') return toolkit;
  return stock ?? toolkit;
}

/** Failures of the host-side plumbing, not of the image, the credentials or the server. */
const TRANSIENT = [
  /waiting for container ports to be bound/i,
  /Port \d+ not bound after/i,
  /Connection terminated unexpectedly/i,
  /Connection terminated due to connection timeout/i,
  /timeout expired/i,
  /Query read timeout/i,
  /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT/,
  /the database system is (starting up|shutting down)/i,
  /Log message ".*" not received after/i,
];

export function isTransientStartError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT.some((re) => re.test(message));
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A deadline timer that can be cancelled once the work it guards has settled. */
export interface Timer {
  done: Promise<void>;
  cancel(): void;
}

/** A real timer that never keeps the worker alive and is cleared on `cancel()`. */
const realTimer = (ms: number): Timer => {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<void>((r) => {
    handle = setTimeout(r, ms);
    handle.unref?.();
  });
  return { done, cancel: () => clearTimeout(handle) };
};

function assertPositive(name: string, value: number, integer = false): void {
  if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    throw new Error(
      `${name} must be a positive ${integer ? 'integer' : 'finite number'}, got ${value}`,
    );
  }
}

/** Thrown when a probe kept failing with transient errors until its deadline. */
export class ProbeTimeoutError extends Error {
  constructor(
    readonly attempts: number,
    readonly timeoutMs: number,
    readonly lastError: unknown,
  ) {
    const cause = lastError instanceof Error ? lastError.message : String(lastError);
    super(`no successful connection after ${attempts} attempt(s) in ${timeoutMs}ms: ${cause}`, {
      cause: lastError,
    });
  }
}

/** Thrown when an operation outlived its share of the start-up deadline. */
export class DeadlineError extends Error {
  constructor(what: string, ms: number) {
    super(`${what} did not finish within ${ms}ms`);
  }
}

/**
 * Settle with `work`, or reject with `DeadlineError` once the timer fires. The timer is cancelled
 * as soon as `work` settles. If `work` settles after the deadline, `onLate` receives its value so
 * a resource it produced can be released.
 */
export async function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  what: string,
  timer: (ms: number) => Timer,
  onLate?: (value: T) => void,
): Promise<T> {
  let late = false;
  const t = timer(ms);
  const expired = t.done.then(() => {
    late = true;
    throw new DeadlineError(what, ms);
  });
  // Nobody may be listening once `work` wins; never surface this as an unhandled rejection.
  expired.catch(() => undefined);
  void work.then(
    (value) => {
      if (late) onLate?.(value);
    },
    () => undefined,
  );
  try {
    return await Promise.race([work, expired]);
  } finally {
    if (!late) t.cancel();
  }
}

export interface WaitOptions {
  timeoutMs: number;
  intervalMs: number;
  /** Only these errors are retried; any other is rethrown at once. Default: all. */
  isRetryable?: (error: unknown) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Call `probe(remainingMs)` until it resolves. A non-retryable error is rethrown at once. No
 * attempt starts once `timeoutMs` has passed; then a `ProbeTimeoutError` carrying the last error is
 * thrown. Each call is given the time left and must not run past it.
 */
export async function waitUntil(
  probe: (remainingMs: number) => Promise<void>,
  o: WaitOptions,
): Promise<void> {
  assertPositive('timeoutMs', o.timeoutMs);
  assertPositive('intervalMs', o.intervalMs);
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? realSleep;
  const isRetryable = o.isRetryable ?? (() => true);
  const deadline = now() + o.timeoutMs;
  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      await probe(deadline - now());
      return;
    } catch (error) {
      if (!isRetryable(error)) throw error;
      const remaining = deadline - now();
      if (remaining <= 0) throw new ProbeTimeoutError(attempts, o.timeoutMs, error);
      await sleep(Math.min(o.intervalMs, remaining));
      if (deadline - now() <= 0) throw new ProbeTimeoutError(attempts, o.timeoutMs, error);
    }
  }
}

/** The part of a started container the harness uses. */
export interface StartedLike {
  getHost(): string;
  getMappedPort(port: number): number;
  stop(): Promise<unknown>;
}

/** Everything `startTimescale` touches outside its own logic, so it can be unit-tested. */
export interface StartDeps<C extends StartedLike> {
  /** Start one container; call `onCreated` with its id as soon as Docker has created it. */
  launch(startupTimeoutMs: number, onCreated: (id: string) => void): Promise<C>;
  /** One connection attempt from the host, settling within `timeoutMs`. */
  probe(host: string, port: number, timeoutMs: number): Promise<void>;
  /** Force-remove a container that was created but whose start failed (it may be running). */
  removeById(id: string): Promise<void>;
  warn(message: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** A cancellable timer that fires after `ms`; races each step against the deadline. */
  timer(ms: number): Timer;
}

export interface StartOptions {
  /** Container starts to try before giving up on a transient failure. Default 3. */
  attempts?: number;
  /**
   * Hard limit for the whole start: every attempt, its image pull, container creation, readiness
   * wait, connection probe and cleanup. Default 150 s, under the suites' 180 s hooks.
   */
  budgetMs?: number;
  /** Cap on one attempt's launch (pull, create, start, ready log). Default 120 s. */
  startupTimeoutMs?: number;
  /** Cap on one attempt's wait for the first host connection. Default 30 s. */
  connectTimeoutMs?: number;
}

/** Time kept back from each launch for probing and cleanup. */
const RESERVE_MS = 5_000;
/** Cap on one cleanup step, so a stuck Docker call cannot eat the deadline. */
const CLEANUP_MS = 10_000;
const RETRY_DELAY_MS = 1_000;
/** Cap on one connection attempt, so a stalled attempt is retried within the probe window. */
const PROBE_ATTEMPT_MS = 5_000;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Retry decision for one failed attempt: was the underlying cause transient? */
function shouldRestart(error: unknown): boolean {
  if (error instanceof ProbeTimeoutError) {
    return error.lastError instanceof DeadlineError || isTransientStartError(error.lastError);
  }
  // A launch that ran out of time under load is the flake this harness exists for.
  if (error instanceof DeadlineError) return true;
  return isTransientStartError(error);
}

/** The orchestration behind `startTimescale`, with its dependencies injected. */
export async function startWithRetry<C extends StartedLike>(
  deps: StartDeps<C>,
  o: StartOptions = {},
): Promise<C> {
  const attempts = o.attempts ?? 3;
  const budgetMs = o.budgetMs ?? 150_000;
  const startupCap = o.startupTimeoutMs ?? 120_000;
  const connectCap = o.connectTimeoutMs ?? 30_000;
  assertPositive('attempts', attempts, true);
  assertPositive('budgetMs', budgetMs);
  assertPositive('startupTimeoutMs', startupCap);
  assertPositive('connectTimeoutMs', connectCap);

  const deadline = deps.now() + budgetMs;
  const left = (): number => deadline - deps.now();
  const release = (c: C): void => {
    void c.stop().catch((e: unknown) => deps.warn(`stopping a late start: ${messageOf(e)}`));
  };
  const cleanup = async (what: string, work: () => Promise<unknown>): Promise<void> => {
    const ms = Math.max(1, Math.min(CLEANUP_MS, left()));
    await withDeadline(work(), ms, what, deps.timer).catch((e: unknown) =>
      deps.warn(`${what}: ${messageOf(e)}`),
    );
  };

  for (let attempt = 1; ; attempt++) {
    const launchMs = Math.min(startupCap, left() - RESERVE_MS);
    if (launchMs <= 0) throw new Error(`TimescaleDB did not start within ${budgetMs}ms`);
    let created: string | undefined;
    let abandoned = false;
    let container: C | undefined;
    const forceRemove = (id: string): void => {
      void withDeadline(deps.removeById(id), CLEANUP_MS, `removing ${id}`, deps.timer).catch(
        (e: unknown) => deps.warn(`removing ${id}: ${messageOf(e)}`),
      );
    };
    try {
      container = await withDeadline(
        deps.launch(launchMs, (id) => {
          created = id;
          // Created after this attempt was given up on: nobody will stop it, so remove it now.
          if (abandoned) forceRemove(id);
        }),
        launchMs,
        'container start',
        deps.timer,
        release,
      );
      const host = container.getHost();
      const port = container.getMappedPort(5432);
      const probeMs = Math.min(connectCap, left() - RESERVE_MS);
      if (probeMs <= 0) throw new DeadlineError('connection probe', 0);
      await waitUntil(
        (ms) => {
          const cap = Math.max(1, Math.min(PROBE_ATTEMPT_MS, ms));
          return withDeadline(deps.probe(host, port, cap), cap, 'connection probe', deps.timer);
        },
        {
          timeoutMs: probeMs,
          intervalMs: 250,
          isRetryable: (e) => e instanceof DeadlineError || isTransientStartError(e),
          now: deps.now,
          sleep: deps.sleep,
        },
      );
      return container;
    } catch (error) {
      abandoned = true;
      // Never leave a failed start running: it is exactly the load that made it fail.
      const started = container;
      if (started) {
        await cleanup('stopping a failed start', () => started.stop());
      } else if (created) {
        const id = created;
        await cleanup(`removing ${id}`, () => deps.removeById(id));
      }
      const timeLeft = left() - RESERVE_MS - RETRY_DELAY_MS > 0;
      if (attempt >= attempts || !shouldRestart(error) || !timeLeft) throw error;
      deps.warn(`start attempt ${attempt} failed (${messageOf(error)}); retrying`);
      await deps.sleep(RETRY_DELAY_MS);
    }
  }
}

/** The slice of `pg`'s client the probe uses (`pg` ships no types; `@types/pg` is not installed). */
export interface PgClient {
  on(event: 'error', listener: (error: Error) => void): void;
  connect(): Promise<void>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
  /** pg's internal connection; its socket is destroyed when a graceful end stalls. */
  connection?: { stream?: { destroy(): void } };
}
interface PgModule {
  Client: new (config: Record<string, unknown>) => PgClient;
}

/**
 * One connection attempt: connect, `SELECT 1`, and always close the client, so a failed attempt
 * leaves no connection behind. Each step is bounded by `timeoutMs` (the caller bounds the attempt
 * as a whole). Closing is graceful for up to `endGraceMs`; after that the socket is destroyed, so
 * a stalled port forward cannot keep it open.
 */
export async function probeWith(
  makeClient: (config: Record<string, unknown>) => PgClient,
  host: string,
  port: number,
  timeoutMs: number,
  endGraceMs = 1_000,
): Promise<void> {
  const ms = Math.max(1, Math.floor(timeoutMs));
  const client = makeClient({
    host,
    port,
    user: PG_USER,
    password: PG_PASSWORD,
    database: PG_DATABASE,
    connectionTimeoutMillis: ms,
    query_timeout: ms,
  });
  // A failed or dropped connection can still emit 'error' later; never let that crash the worker.
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.query('SELECT 1');
  } finally {
    let ended = false;
    const grace = realTimer(endGraceMs);
    await Promise.race([
      client
        .end()
        .catch(() => undefined)
        .then(() => {
          ended = true;
        }),
      grace.done,
    ]);
    grace.cancel();
    if (!ended) client.connection?.stream?.destroy();
  }
}

const probeConnection = (host: string, port: number, timeoutMs: number): Promise<void> => {
  const pg = createRequire(import.meta.url)('pg') as PgModule;
  return probeWith((config) => new pg.Client(config), host, port, timeoutMs);
};

/** GenericContainer that reports its id as soon as Docker has created it. */
class TrackedContainer extends GenericContainer {
  constructor(
    image: string,
    private readonly onCreated: (id: string) => void,
  ) {
    super(image);
  }

  protected override async containerCreated(containerId: string): Promise<void> {
    this.onCreated(containerId);
  }
}

/**
 * Start a TimescaleDB container (user `postgres`, password `test`, database `test`) and return it
 * once the host can actually connect. Callers own `stop()`.
 */
export function startTimescale(image: string, o: StartOptions = {}): Promise<StartedTestContainer> {
  return startWithRetry<StartedTestContainer>(
    {
      launch: (startupTimeoutMs, onCreated) =>
        new TrackedContainer(image, onCreated)
          .withEnvironment({ POSTGRES_PASSWORD: PG_PASSWORD, POSTGRES_DB: PG_DATABASE })
          .withExposedPorts(5432)
          // The image logs "ready to accept connections" twice (the init bootstrap, then the real
          // start); wait for the second so nothing connects to the throwaway bootstrap instance.
          .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
          .withStartupTimeout(startupTimeoutMs)
          .start(),
      probe: probeConnection,
      removeById: async (id) => {
        // Testcontainers' own remove() does not force, and the container is usually running here
        // (the port-binding timeout fires after start), so go to the Docker API directly.
        const client = await getContainerRuntimeClient();
        await client.container.getById(id).remove({ force: true, v: true });
      },
      warn: (message) => console.warn(`[timescale harness] ${message}`),
      now: Date.now,
      sleep: realSleep,
      timer: realTimer,
    },
    o,
  );
}

export interface PsqlOptions {
  /** Where the script is written inside the container. Default `/tmp/<database>.sql`. */
  target?: string;
  /**
   * `tcp` (default) connects with `-h localhost` and the password; `socket` uses the server's
   * local Unix socket, as `psql` run inside the container does by default.
   */
  connection?: 'tcp' | 'socket';
}

/**
 * Run a SQL script through `psql` inside the container, as an operator would, with
 * `ON_ERROR_STOP=1`. Returns the exit code and combined output; callers assert on them.
 */
export async function psql(
  container: StartedTestContainer,
  database: string,
  sql: string,
  o: PsqlOptions = {},
): Promise<{ exitCode: number; output: string }> {
  const target = o.target ?? `/tmp/${database}.sql`;
  await container.copyContentToContainer([{ content: sql, target, mode: 0o644 }]);
  const host = o.connection === 'socket' ? [] : ['-h', 'localhost'];
  const command = [
    'psql',
    ...host,
    '-U',
    PG_USER,
    '-d',
    database,
    '-v',
    'ON_ERROR_STOP=1',
    '-f',
    target,
  ];
  const { exitCode, output } =
    o.connection === 'socket'
      ? await container.exec(command)
      : await container.exec(command, { env: { PGPASSWORD: PG_PASSWORD } });
  return { exitCode, output };
}
