import { describe, expect, it, vi } from 'vitest';
import {
  DeadlineError,
  ProbeTimeoutError,
  probeWith,
  withDeadline,
  isTransientStartError,
  resolveImage,
  startWithRetry,
  waitUntil,
  type PgClient,
  type StartDeps,
  type StartedLike,
  type Timer,
} from './support/timescale.js';

const never: Timer = { done: new Promise<void>(() => undefined), cancel: () => undefined };

/** A fake timer that fires (advancing the fake clock) only when `fires(ms, n)` says so. */
function firing(
  c: { advance: (ms: number) => void },
  fires: (ms: number, n: number) => boolean,
): (ms: number) => Timer {
  let n = 0;
  return (ms) => {
    n++;
    if (!fires(ms, n)) return never;
    return { done: Promise.resolve().then(() => c.advance(ms)), cancel: () => undefined };
  };
}

const PORT_BIND =
  'Timed out after 10000ms while waiting for container ports to be bound to the host';
const TERMINATED = 'Connection terminated unexpectedly';
const AUTH = 'password authentication failed for user "postgres"';

describe('resolveImage (#311)', () => {
  const both = { TIMESCALE_IMAGE: 'stock:1', TIMESCALE_TOOLKIT_IMAGE: 'tk:1' };

  it('stock reads only TIMESCALE_IMAGE', () => {
    expect(resolveImage('stock', both)).toBe('stock:1');
    expect(resolveImage('stock', { TIMESCALE_TOOLKIT_IMAGE: 'tk:1' })).toBeUndefined();
  });

  it('toolkit reads only TIMESCALE_TOOLKIT_IMAGE', () => {
    expect(resolveImage('toolkit', both)).toBe('tk:1');
    expect(resolveImage('toolkit', { TIMESCALE_IMAGE: 'stock:1' })).toBeUndefined();
  });

  it('any prefers the stock image and falls back to the toolkit image', () => {
    expect(resolveImage('any', both)).toBe('stock:1');
    expect(resolveImage('any', { TIMESCALE_TOOLKIT_IMAGE: 'tk:1' })).toBe('tk:1');
    expect(resolveImage('any', {})).toBeUndefined();
  });

  it('treats an empty variable as unset', () => {
    expect(resolveImage('stock', { TIMESCALE_IMAGE: '' })).toBeUndefined();
    expect(resolveImage('any', { TIMESCALE_IMAGE: '', TIMESCALE_TOOLKIT_IMAGE: 'tk:1' })).toBe(
      'tk:1',
    );
  });
});

describe('isTransientStartError (#311)', () => {
  it.each([
    PORT_BIND,
    'Port 5432 not bound after 60000ms',
    TERMINATED,
    'Connection terminated due to connection timeout',
    'Query read timeout',
    'connect ECONNREFUSED 127.0.0.1:55001',
    'read ECONNRESET',
    'FATAL: the database system is starting up',
    'Log message "/database system is ready/" not received after 60000ms',
  ])('retries %s', (message) => {
    expect(isTransientStartError(new Error(message))).toBe(true);
  });

  it.each([
    '(HTTP code 404) no such image - timescale/timescaledb:nope',
    AUTH,
    'database "test" does not exist',
    'syntax error at or near "SELEC"',
  ])('does not retry %s', (message) => {
    expect(isTransientStartError(new Error(message))).toBe(false);
  });

  it('accepts non-Error values', () => {
    expect(isTransientStartError(TERMINATED)).toBe(true);
    expect(isTransientStartError(undefined)).toBe(false);
  });
});

/** A fake clock: sleep advances time instead of waiting. */
function clock(): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  advance: (ms: number) => void;
} {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => void (t += ms),
    advance: (ms) => void (t += ms),
  };
}

describe('waitUntil (#311)', () => {
  it('resolves once the probe succeeds, passing the time left to each call', async () => {
    const c = clock();
    const remaining: number[] = [];
    let calls = 0;
    await waitUntil(
      async (ms) => {
        remaining.push(ms);
        if (++calls < 3) throw new Error('ECONNREFUSED');
      },
      { timeoutMs: 1_000, intervalMs: 100, ...c },
    );
    expect(calls).toBe(3);
    expect(remaining).toEqual([1_000, 900, 800]);
  });

  it('rethrows a non-retryable error at once', async () => {
    const probe = vi.fn(async () => {
      throw new Error(AUTH);
    });
    await expect(
      waitUntil(probe, {
        timeoutMs: 1_000,
        intervalMs: 100,
        isRetryable: isTransientStartError,
        ...clock(),
      }),
    ).rejects.toThrow(AUTH);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('throws ProbeTimeoutError with the last cause once the deadline passes', async () => {
    const err = await waitUntil(
      async () => {
        throw new Error(TERMINATED);
      },
      { timeoutMs: 1_000, intervalMs: 250, ...clock() },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProbeTimeoutError);
    expect((err as ProbeTimeoutError).message).toBe(
      `no successful connection after 4 attempt(s) in 1000ms: ${TERMINATED}`,
    );
    expect(((err as ProbeTimeoutError).lastError as Error).message).toBe(TERMINATED);
  });

  it('does not sleep past the deadline', async () => {
    const c = clock();
    const sleeps: number[] = [];
    await waitUntil(
      async () => {
        throw new Error(TERMINATED);
      },
      {
        timeoutMs: 600,
        intervalMs: 250,
        now: c.now,
        sleep: async (ms) => (sleeps.push(ms), c.sleep(ms)),
      },
    ).catch(() => undefined);
    expect(sleeps).toEqual([250, 250, 100]);
  });

  it('starts no attempt once the deadline has passed', async () => {
    const c = clock();
    const probe = vi.fn(async () => {
      throw new Error(TERMINATED);
    });
    await waitUntil(probe, { timeoutMs: 600, intervalMs: 250, ...c }).catch(() => undefined);
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['timeoutMs', { timeoutMs: Number.NaN, intervalMs: 1 }],
    ['timeoutMs', { timeoutMs: 0, intervalMs: 1 }],
    ['intervalMs', { timeoutMs: 1, intervalMs: Number.POSITIVE_INFINITY }],
  ])('rejects an invalid %s', async (name, o) => {
    await expect(waitUntil(async () => undefined, o)).rejects.toThrow(
      new RegExp(`${name} must be`),
    );
  });
});

interface FakeContainer extends StartedLike {
  id: string;
  stopped: boolean;
}

/**
 * Fake dependencies. `script` lists, per attempt, what `launch` does: `ok` starts a container,
 * otherwise an error message is thrown (after `onCreated` when `created` is set). `probes` lists,
 * per probe call across all attempts, an error message or `ok`.
 */
function fakes(
  script: ({ ok: true } | { error: string; created?: boolean })[],
  probes: string[],
): {
  deps: StartDeps<FakeContainer>;
  containers: FakeContainer[];
  removed: string[];
  warnings: string[];
  launchTimeouts: number[];
  c: ReturnType<typeof clock>;
} {
  const c = clock();
  const containers: FakeContainer[] = [];
  const removed: string[] = [];
  const warnings: string[] = [];
  const launchTimeouts: number[] = [];
  let launches = 0;
  let probeCalls = 0;
  const deps: StartDeps<FakeContainer> = {
    launch: async (timeoutMs, onCreated) => {
      launchTimeouts.push(timeoutMs);
      const step = script[launches++];
      if (!step) throw new Error('unexpected launch');
      const id = `c${launches}`;
      if ('error' in step) {
        if (step.created) onCreated(id);
        throw new Error(step.error);
      }
      onCreated(id);
      const container: FakeContainer = {
        id,
        stopped: false,
        getHost: () => 'localhost',
        getMappedPort: () => 5432,
        stop: async () => {
          container.stopped = true;
        },
      };
      containers.push(container);
      return container;
    },
    probe: async () => {
      const r = probes[probeCalls++] ?? 'ok';
      if (r !== 'ok') throw new Error(r);
    },
    removeById: async (id) => void removed.push(id),
    warn: (m) => void warnings.push(m),
    now: c.now,
    sleep: c.sleep,
    timer: () => never,
  };
  return { deps, containers, removed, warnings, launchTimeouts, c };
}

describe('startWithRetry (#311)', () => {
  it('returns the first container once the host connects', async () => {
    const f = fakes([{ ok: true }], ['ok']);
    const container = await startWithRetry(f.deps);
    expect(container.id).toBe('c1');
    expect(container.stopped).toBe(false);
    expect(f.warnings).toEqual([]);
  });

  it('keeps probing the same container through transient connection errors', async () => {
    const f = fakes([{ ok: true }], [TERMINATED, 'connect ECONNREFUSED 127.0.0.1:1', 'ok']);
    const container = await startWithRetry(f.deps);
    expect(container.id).toBe('c1');
    expect(f.containers).toHaveLength(1);
  });

  it('removes a container whose start failed after creation, then retries', async () => {
    const f = fakes([{ error: PORT_BIND, created: true }, { ok: true }], ['ok']);
    const container = await startWithRetry(f.deps);
    expect(container.id).toBe('c2');
    expect(f.removed).toEqual(['c1']);
    expect(f.warnings).toEqual([expect.stringContaining('start attempt 1 failed')]);
  });

  it('stops a started container whose probe timed out on transient errors, then retries', async () => {
    const probes = Array.from({ length: 200 }, () => TERMINATED);
    const f = fakes([{ ok: true }, { ok: true }], probes);
    f.deps.probe = vi
      .fn<StartDeps<FakeContainer>['probe']>()
      .mockImplementation(async (_h, _p, ms) => {
        f.c.advance(ms > 1_000 ? 1_000 : ms);
        if (f.containers.length === 1) throw new Error(TERMINATED);
      });
    const container = await startWithRetry(f.deps, { connectTimeoutMs: 5_000 });
    expect(container.id).toBe('c2');
    expect(f.containers[0]!.stopped).toBe(true);
  });

  it('does not retry a permanent launch failure', async () => {
    const f = fakes([{ error: '(HTTP code 404) no such image - x' }], []);
    await expect(startWithRetry(f.deps)).rejects.toThrow('no such image');
    expect(f.launchTimeouts).toHaveLength(1);
  });

  it('does not retry, and stops the container, on a permanent probe failure', async () => {
    const f = fakes([{ ok: true }, { ok: true }], [AUTH]);
    await expect(startWithRetry(f.deps)).rejects.toThrow(AUTH);
    expect(f.containers).toHaveLength(1);
    expect(f.containers[0]!.stopped).toBe(true);
  });

  it('gives up after the last attempt with the last error', async () => {
    const f = fakes(
      [
        { error: PORT_BIND, created: true },
        { error: PORT_BIND, created: true },
        { error: PORT_BIND, created: true },
      ],
      [],
    );
    await expect(startWithRetry(f.deps)).rejects.toThrow(PORT_BIND);
    expect(f.removed).toEqual(['c1', 'c2', 'c3']);
  });

  it('caps each launch by the time left and starts no attempt past the budget', async () => {
    const f = fakes(
      [{ error: PORT_BIND, created: true }, { error: PORT_BIND, created: true }, { ok: true }],
      [],
    );
    const launch = f.deps.launch;
    f.deps.launch = async (ms, onCreated) => {
      f.c.advance(50_000); // each failed start burns 50 s
      return launch(ms, onCreated);
    };
    await expect(startWithRetry(f.deps, { budgetMs: 100_000, attempts: 5 })).rejects.toThrow(
      PORT_BIND,
    );
    expect(f.launchTimeouts[0]).toBe(95_000); // budget minus the 5 s reserve
    expect(f.launchTimeouts[1]).toBe(44_000); // 100 - 50 - 1 (retry delay) - 5
    expect(f.launchTimeouts).toHaveLength(2); // 101 s spent of 100 s: no third attempt
  });

  it('abandons a launch that outlives its share of the budget, removes it, and retries', async () => {
    const f = fakes([{ ok: true }], ['ok']);
    const launch = f.deps.launch;
    let first = true;
    f.deps.launch = (ms, onCreated) => {
      if (first) {
        first = false;
        onCreated('stalled');
        return new Promise(() => undefined); // never settles: a stuck pull or create
      }
      return launch(ms, onCreated);
    };
    f.deps.timer = firing(f.c, (_ms, n) => n === 1); // only the first race (the stalled launch) expires
    const container = await startWithRetry(f.deps);
    expect(container.id).toBe('c1');
    expect(f.removed).toEqual(['stalled']);
    expect(f.warnings).toEqual([
      expect.stringContaining('container start did not finish within 120000ms'),
    ]);
  });

  it('removes a container created only after its launch was abandoned', async () => {
    const f = fakes([{ ok: true }], ['ok']);
    const launch = f.deps.launch;
    let lateCreate!: () => void;
    let first = true;
    f.deps.launch = (ms, onCreated) => {
      if (!first) return launch(ms, onCreated);
      first = false;
      return new Promise((_resolve, reject) => {
        lateCreate = () => {
          onCreated('late-id'); // Docker finally creates it...
          reject(new Error(PORT_BIND)); // ...and the abandoned start then fails
        };
      });
    };
    f.deps.timer = firing(f.c, (_ms, n) => n === 1);
    await startWithRetry(f.deps);
    expect(f.removed).toEqual([]); // nothing was created when the attempt was given up
    lateCreate();
    await new Promise((r) => setTimeout(r, 0));
    expect(f.removed).toEqual(['late-id']);
  });

  it('stops a container whose launch succeeded only after its deadline', async () => {
    let resolveLate!: (c: FakeContainer) => void;
    const lateStop = vi.fn(async () => undefined);
    const f = fakes([{ ok: true }], ['ok']);
    const launch = f.deps.launch;
    let first = true;
    f.deps.launch = (ms, onCreated) => {
      if (!first) return launch(ms, onCreated);
      first = false;
      return new Promise((r) => {
        resolveLate = r;
      });
    };
    f.deps.timer = firing(f.c, (_ms, n) => n === 1);
    await startWithRetry(f.deps);
    resolveLate({
      id: 'late',
      stopped: false,
      stop: lateStop,
      getHost: () => 'h',
      getMappedPort: () => 1,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(lateStop).toHaveBeenCalledTimes(1);
  });

  it('caps one stalled probe attempt and retries it on the same container', async () => {
    const f = fakes([{ ok: true }], []);
    const caps: number[] = [];
    let calls = 0;
    f.deps.probe = (_h, _p, ms) => {
      caps.push(ms);
      return ++calls === 1 ? new Promise(() => undefined) : Promise.resolve();
    };
    f.deps.timer = firing(f.c, (ms) => ms <= 5_000); // probe races only
    const container = await startWithRetry(f.deps);
    expect(container.id).toBe('c1');
    expect(calls).toBe(2);
    expect(caps[0]).toBe(5_000);
  });

  it('restarts the container when every probe attempt stalls until the window closes', async () => {
    const f = fakes([{ ok: true }, { ok: true }], []);
    f.deps.probe = () =>
      f.containers.length === 1 ? new Promise(() => undefined) : Promise.resolve();
    f.deps.timer = firing(f.c, (ms) => ms <= 5_000);
    const container = await startWithRetry(f.deps);
    expect(container.id).toBe('c2');
    expect(f.containers[0]!.stopped).toBe(true);
    expect(f.warnings).toEqual([
      expect.stringMatching(
        /^start attempt 1 failed \(no successful connection after \d+ attempt\(s\) in 30000ms: connection probe did not finish/,
      ),
    ]);
  });

  it('bounds a cleanup that never settles', async () => {
    const f = fakes([{ error: PORT_BIND, created: true }, { ok: true }], ['ok']);
    f.deps.removeById = () => new Promise(() => undefined);
    // race 1: the failed launch (settles first); race 2: the cleanup.
    f.deps.timer = firing(f.c, (_ms, n) => n === 2);
    const container = await startWithRetry(f.deps);
    expect(container.id).toBe('c2');
    expect(f.warnings).toContain('removing c1: removing c1 did not finish within 10000ms');
  });

  it('reports, but survives, a failed cleanup', async () => {
    const f = fakes([{ error: PORT_BIND, created: true }, { ok: true }], ['ok']);
    f.deps.removeById = async () => {
      throw new Error('docker gone');
    };
    const container = await startWithRetry(f.deps);
    expect(container.id).toBe('c2');
    expect(f.warnings).toContain('removing c1: docker gone');
  });

  it.each([
    [{ attempts: 0 }, /attempts must be a positive integer/],
    [{ attempts: 1.5 }, /attempts must be a positive integer/],
    [{ budgetMs: Number.NaN }, /budgetMs must be/],
    [{ connectTimeoutMs: -1 }, /connectTimeoutMs must be/],
  ])('rejects invalid options %o', async (o, re) => {
    await expect(startWithRetry(fakes([{ ok: true }], []).deps, o)).rejects.toThrow(re);
  });
});

describe('withDeadline (#311)', () => {
  it('returns the work when it settles first, and cancels the timer', async () => {
    const cancel = vi.fn();
    const timer = (): Timer => ({ done: new Promise<void>(() => undefined), cancel });
    await expect(withDeadline(Promise.resolve(7), 10, 'x', timer)).resolves.toBe(7);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels the timer when the work fails first', async () => {
    const cancel = vi.fn();
    const timer = (): Timer => ({ done: new Promise<void>(() => undefined), cancel });
    await expect(withDeadline(Promise.reject(new Error('boom')), 10, 'x', timer)).rejects.toThrow(
      'boom',
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('rejects with DeadlineError when the timer fires first, and hands a late value to onLate', async () => {
    let finish!: (v: number) => void;
    const late = vi.fn();
    const timer = (): Timer => ({ done: Promise.resolve(), cancel: () => undefined });
    const p = withDeadline(new Promise<number>((r) => (finish = r)), 10, 'work', timer, late);
    await expect(p).rejects.toBeInstanceOf(DeadlineError);
    await expect(p).rejects.toThrow('work did not finish within 10ms');
    finish(3);
    await new Promise((r) => setTimeout(r, 0));
    expect(late).toHaveBeenCalledWith(3);
  });
});

describe('probeWith (#311)', () => {
  function fakeClient(o: { connect?: () => Promise<void>; end?: () => Promise<void> } = {}) {
    const destroy = vi.fn();
    const calls: string[] = [];
    let config: Record<string, unknown> = {};
    const client: PgClient = {
      on: (event) => void calls.push(`on:${event}`),
      connect: async () => {
        calls.push('connect');
        await o.connect?.();
      },
      query: async (sql) => void calls.push(sql),
      end: async () => {
        calls.push('end');
        await o.end?.();
      },
      connection: { stream: { destroy } },
    };
    const make = (c: Record<string, unknown>): PgClient => {
      config = c;
      return client;
    };
    return { make, calls, destroy, config: () => config };
  }

  it('connects, runs SELECT 1, ends, and bounds each step by the time it was given', async () => {
    const f = fakeClient();
    await probeWith(f.make, 'h', 5, 1_234.9);
    expect(f.calls).toEqual(['on:error', 'connect', 'SELECT 1', 'end']);
    expect(f.config()).toMatchObject({
      host: 'h',
      port: 5,
      connectionTimeoutMillis: 1_234,
      query_timeout: 1_234,
    });
    expect(f.destroy).not.toHaveBeenCalled();
  });

  it('ends the client even when connecting fails', async () => {
    const f = fakeClient({ connect: () => Promise.reject(new Error(TERMINATED)) });
    await expect(probeWith(f.make, 'h', 5, 100)).rejects.toThrow(TERMINATED);
    expect(f.calls).toContain('end');
  });

  it('destroys the socket when a graceful end stalls', async () => {
    const f = fakeClient({ end: () => new Promise(() => undefined) });
    await probeWith(f.make, 'h', 5, 100, 5);
    expect(f.destroy).toHaveBeenCalledTimes(1);
  });
});
