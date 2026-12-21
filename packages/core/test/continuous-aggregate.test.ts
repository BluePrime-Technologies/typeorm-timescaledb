import { describe, expect, it } from 'vitest';
import {
  createContinuousAggregateSQL,
  refreshContinuousAggregateSQL,
  addContinuousAggregatePolicySQL,
  TimescaleError,
} from '../src/index.js';
// Not re-exported from the package root (deliberately internal), so import the module directly.
import {
  classifyDefinitionBody,
  recreateContinuousAggregateSQL,
} from '../src/sql/continuous-aggregate.js';

describe('createContinuousAggregateSQL', () => {
  const base = {
    view: 'reading_hourly',
    source: 'reading',
    timeColumn: 'ts',
    bucketInterval: '1 hour',
    aggregates: [
      { fn: 'avg', column: 'value', as: 'avg_v' },
      { fn: 'count', as: 'n' },
    ],
  } as const;

  it('builds a real-time CAGG (materialized_only=false by default), WITH NO DATA', () => {
    const s = createContinuousAggregateSQL(base);
    expect(s.up).toEqual([
      'CREATE MATERIALIZED VIEW IF NOT EXISTS "public"."reading_hourly" ' +
        'WITH (timescaledb.continuous, timescaledb.materialized_only = FALSE) AS ' +
        `SELECT time_bucket(INTERVAL '1 hour', "ts") AS "bucket", avg("value") AS "avg_v", count(*) AS "n" ` +
        `FROM "public"."reading" GROUP BY time_bucket(INTERVAL '1 hour', "ts") WITH NO DATA;`,
    ]);
  });

  it('ifNotExists: false asserts the view is absent, so a DROP in down cannot hit a stranger (#298)', () => {
    const [strict] = createContinuousAggregateSQL({ ...base, ifNotExists: false }).up;
    expect(strict).toMatch(/^CREATE MATERIALIZED VIEW "public"\."reading_hourly" WITH /);
    expect(strict).not.toContain('IF NOT EXISTS');
    expect(createContinuousAggregateSQL({ ...base, ifNotExists: true }).up[0]).toContain(
      'IF NOT EXISTS',
    );
  });

  it('down drops the derived view (IF EXISTS); inspect reads the catalog', () => {
    const s = createContinuousAggregateSQL(base);
    expect(s.down).toEqual(['DROP MATERIALIZED VIEW IF EXISTS "public"."reading_hourly";']);
    expect(s.inspect).toBe(
      'SELECT view_schema, view_name, materialized_only FROM timescaledb_information.continuous_aggregates ' +
        "WHERE view_schema = 'public' AND view_name = 'reading_hourly';",
    );
  });

  it('honours groupBy columns (in SELECT and GROUP BY) and a custom bucket alias', () => {
    const s = createContinuousAggregateSQL({ ...base, groupBy: ['sensor'], bucketAlias: 'hour' });
    expect(s.up[0]).toBe(
      'CREATE MATERIALIZED VIEW IF NOT EXISTS "public"."reading_hourly" ' +
        'WITH (timescaledb.continuous, timescaledb.materialized_only = FALSE) AS ' +
        `SELECT time_bucket(INTERVAL '1 hour', "ts") AS "hour", "sensor", avg("value") AS "avg_v", count(*) AS "n" ` +
        `FROM "public"."reading" GROUP BY time_bucket(INTERVAL '1 hour', "ts"), "sensor" WITH NO DATA;`,
    );
  });

  it('emits materialized_only = TRUE when requested', () => {
    const s = createContinuousAggregateSQL({ ...base, materializedOnly: true });
    expect(s.up[0]).toContain('timescaledb.materialized_only = TRUE');
  });

  it('supports schema-qualified view + source', () => {
    const s = createContinuousAggregateSQL({
      ...base,
      view: 'rollups.reading_hourly',
      source: 'ts.reading',
    });
    expect(s.up[0]).toContain('CREATE MATERIALIZED VIEW IF NOT EXISTS "rollups"."reading_hourly"');
    expect(s.up[0]).toContain('FROM "ts"."reading"');
    expect(s.inspect).toContain("view_schema = 'rollups'");
  });

  it('rejects an empty aggregate list', () => {
    expect(() => createContinuousAggregateSQL({ ...base, aggregates: [] })).toThrowError(
      TimescaleError,
    );
  });

  it('rejects an unknown aggregate function', () => {
    expect(() =>
      createContinuousAggregateSQL({
        ...base,
        // @ts-expect-error — not an allow-listed fn
        aggregates: [{ fn: 'median', column: 'v', as: 'm' }],
      }),
    ).toThrowError(TimescaleError);
  });

  it('rejects a non-count aggregate without a column', () => {
    expect(() =>
      createContinuousAggregateSQL({ ...base, aggregates: [{ fn: 'avg', as: 'a' }] }),
    ).toThrowError(TimescaleError);
  });

  it('rejects unsafe identifiers (view, source, timeColumn, groupBy, alias, agg column/alias)', () => {
    expect(() => createContinuousAggregateSQL({ ...base, view: 'v);--' })).toThrowError(
      TimescaleError,
    );
    expect(() => createContinuousAggregateSQL({ ...base, source: 's);--' })).toThrowError(
      TimescaleError,
    );
    expect(() => createContinuousAggregateSQL({ ...base, timeColumn: 'ts);--' })).toThrowError(
      TimescaleError,
    );
    expect(() => createContinuousAggregateSQL({ ...base, groupBy: ['s);--'] })).toThrowError(
      TimescaleError,
    );
    expect(() => createContinuousAggregateSQL({ ...base, bucketAlias: 'b);--' })).toThrowError(
      TimescaleError,
    );
    expect(() =>
      createContinuousAggregateSQL({
        ...base,
        aggregates: [{ fn: 'avg', column: 'v);--', as: 'a' }],
      }),
    ).toThrowError(TimescaleError);
    expect(() =>
      createContinuousAggregateSQL({
        ...base,
        aggregates: [{ fn: 'avg', column: 'v', as: 'a);--' }],
      }),
    ).toThrowError(TimescaleError);
  });

  it('rejects a malformed bucket interval', () => {
    expect(() =>
      createContinuousAggregateSQL({ ...base, bucketInterval: '1 fortnight' }),
    ).toThrowError(TimescaleError);
  });
});

describe('refreshContinuousAggregateSQL', () => {
  it('builds a full refresh with NULL bounds', () => {
    expect(refreshContinuousAggregateSQL('reading_hourly', 'NULL', 'NULL')).toBe(
      `CALL refresh_continuous_aggregate('"public"."reading_hourly"', NULL, NULL);`,
    );
  });
  it('builds a bounded refresh with positional placeholders cast to timestamptz', () => {
    expect(refreshContinuousAggregateSQL('reading_hourly', '$1', '$2')).toBe(
      `CALL refresh_continuous_aggregate('"public"."reading_hourly"', $1::timestamptz, $2::timestamptz);`,
    );
  });
  it('casts only placeholder bounds, leaving NULL bounds bare', () => {
    expect(refreshContinuousAggregateSQL('reading_hourly', '$1', 'NULL')).toBe(
      `CALL refresh_continuous_aggregate('"public"."reading_hourly"', $1::timestamptz, NULL);`,
    );
  });
  it('rejects a bound that is neither $N nor NULL', () => {
    expect(() =>
      refreshContinuousAggregateSQL('reading_hourly', "'2024-01-01'", 'NULL'),
    ).toThrowError(TimescaleError);
    expect(() => refreshContinuousAggregateSQL('reading_hourly', '$0', 'NULL')).toThrowError(
      TimescaleError,
    );
  });
});

describe('addContinuousAggregatePolicySQL', () => {
  it('builds add/remove with interval offsets + schedule, always if_not_exists', () => {
    const stmt = addContinuousAggregatePolicySQL({
      view: 'reading_hourly',
      startOffset: '1 month',
      endOffset: '1 hour',
      scheduleInterval: '30 minutes',
    });
    expect(stmt.up).toEqual([
      `SELECT add_continuous_aggregate_policy('"public"."reading_hourly"', ` +
        `start_offset => INTERVAL '1 month', end_offset => INTERVAL '1 hour', ` +
        `schedule_interval => INTERVAL '30 minutes', if_not_exists => TRUE);`,
    ]);
    expect(stmt.down).toEqual([
      `SELECT remove_continuous_aggregate_policy('"public"."reading_hourly"', if_exists => TRUE);`,
    ]);
  });

  it('ifNotExists: false makes a duplicate policy an error instead of a skip (#298)', () => {
    const input = {
      view: 'reading_hourly',
      startOffset: '1 month',
      endOffset: '1 hour',
      scheduleInterval: '30 minutes',
    };
    expect(addContinuousAggregatePolicySQL({ ...input, ifNotExists: false }).up[0]).toMatch(
      /, if_not_exists => FALSE\);$/,
    );
    expect(addContinuousAggregatePolicySQL({ ...input, ifNotExists: true }).up[0]).toMatch(
      /, if_not_exists => TRUE\);$/,
    );
  });

  it('emits NULL for open (null) offsets', () => {
    const stmt = addContinuousAggregatePolicySQL({
      view: 'reading_hourly',
      startOffset: null,
      endOffset: null,
      scheduleInterval: '1 hour',
    });
    expect(stmt.up[0]).toContain('start_offset => NULL, end_offset => NULL');
  });

  it('ALWAYS emits schedule_interval (TimescaleDB 2.18 has no overload without it)', () => {
    // Omitting it produced `function add_continuous_aggregate_policy(...) does not exist` on the
    // package's declared 2.18 floor, so the field is required and always rendered.
    const stmt = addContinuousAggregatePolicySQL({
      view: 'reading_hourly',
      startOffset: '7 days',
      endOffset: '1 hour',
      scheduleInterval: '1 hour',
    });
    expect(stmt.up[0]).toContain("schedule_interval => INTERVAL '1 hour'");
    expect(stmt.up[0]).toContain('if_not_exists => TRUE');
  });

  it('honours a schema-qualified view in add, remove, and inspect', () => {
    const stmt = addContinuousAggregatePolicySQL({
      view: 'analytics.reading_hourly',
      startOffset: '1 month',
      endOffset: '1 hour',
      scheduleInterval: '1 hour',
    });
    expect(stmt.up[0]).toContain(`add_continuous_aggregate_policy('"analytics"."reading_hourly"'`);
    expect(stmt.down[0]).toContain(
      `remove_continuous_aggregate_policy('"analytics"."reading_hourly"'`,
    );
    // inspect matches the view either directly or via its materialization hypertable
    expect(stmt.inspect).toContain("proc_name = 'policy_refresh_continuous_aggregate'");
    expect(stmt.inspect).toContain(`view_schema = 'analytics'`);
    expect(stmt.inspect).toContain(`view_name = 'reading_hourly'`);
  });

  it('rejects a non-positive / invalid interval offset', () => {
    expect(() =>
      addContinuousAggregatePolicySQL({
        view: 'reading_hourly',
        startOffset: 'not-an-interval',
        endOffset: '1 hour',
        scheduleInterval: '1 hour',
      }),
    ).toThrowError(TimescaleError);
    expect(() =>
      addContinuousAggregatePolicySQL({
        view: 'reading_hourly',
        startOffset: '1 month',
        endOffset: '1 hour',
        scheduleInterval: 'nope',
      }),
    ).toThrowError(TimescaleError);
  });

  it('rejects an unsafe view identifier (injection guard)', () => {
    expect(() =>
      addContinuousAggregatePolicySQL({
        view: 'v);--',
        startOffset: '1 month',
        endOffset: '1 hour',
        scheduleInterval: '1 hour',
      }),
    ).toThrowError(TimescaleError);
    // zero-magnitude interval is rejected (a zero-width refresh window is a no-op)
    expect(() =>
      addContinuousAggregatePolicySQL({
        view: 'reading_hourly',
        startOffset: '0 hour',
        endOffset: '0 hour',
        scheduleInterval: '1 hour',
      }),
    ).toThrowError(TimescaleError);
  });
});

describe('classifyDefinitionBody — double-quoted identifiers do not desynchronise the scanner', () => {
  // The scanner skipped string literals, dollar quotes and both comment forms, but NOT quoted
  // identifiers. A single quote inside one flipped it into "string literal" and it stayed there
  // across the real statement separators — so a smuggled statement was classified 'usable' and
  // emitted verbatim into a generated migration. Reachable via `pull` on a brownfield database:
  // pg_get_viewdef happily emits "a'b" for a column name this library would refuse to create.
  it('catches a statement smuggled between quote-containing identifiers', () => {
    const body = `SELECT "a'b" FROM t; DROP TABLE victim; SELECT "c'd" FROM u`;
    expect(classifyDefinitionBody(body)).toBe('multi-statement');
  });

  it('no longer FALSELY rejects a legal identifier containing a quote', () => {
    expect(classifyDefinitionBody(`SELECT "a'b" FROM t`)).toBe('usable');
  });

  it('handles the "" escape inside an identifier', () => {
    expect(classifyDefinitionBody(`SELECT "a""b" FROM t`)).toBe('usable');
  });

  it('treats an unterminated identifier as unterminated, not usable', () => {
    expect(classifyDefinitionBody(`SELECT "abc FROM t`)).toBe('unterminated');
  });

  it('still skips ordinary string literals and still catches a plain multi-statement', () => {
    expect(classifyDefinitionBody(`SELECT 'a;b' FROM t`)).toBe('usable');
    expect(classifyDefinitionBody(`SELECT 'a''b' FROM t`)).toBe('usable');
    expect(classifyDefinitionBody(`SELECT 1; DROP TABLE t`)).toBe('multi-statement');
  });
});

describe('classifyDefinitionBody — a dollar-quote tag cannot begin with a digit', () => {
  // PostgreSQL tags follow unquoted-identifier rules, so `$1$` is not a delimiter. The scanner's
  // character class allowed a leading digit, so it treated `$1$ … $1$` as a quoted block and skipped
  // everything inside — including a real statement separator the server WOULD execute.
  it('no longer skips a separator hidden behind $1$', () => {
    expect(classifyDefinitionBody('SELECT 1 $1$ ; $1$')).toBe('multi-statement');
  });

  it('still skips a legal named tag and a bare $$', () => {
    expect(classifyDefinitionBody('SELECT $tag$ ; $tag$ FROM t')).toBe('usable');
    expect(classifyDefinitionBody('SELECT $$ ; $$ FROM t')).toBe('usable');
    expect(classifyDefinitionBody('SELECT $_a1$ ; $_a1$ FROM t')).toBe('usable');
  });
});

describe('recreateContinuousAggregateSQL — the only path that converges a drifted aggregate', () => {
  const input = {
    view: 'public.reading_hourly',
    definition:
      "SELECT time_bucket('1 hour'::interval, ts) AS bucket, sensor_id, avg(value) AS avg_value FROM readings GROUP BY 1, 2",
  };

  it('DROPs before creating, and creates WITH NO DATA', () => {
    const stmt = recreateContinuousAggregateSQL(input);
    expect(stmt.up).toHaveLength(2);
    // IF EXISTS so a re-run after a partial failure is not itself a failure.
    expect(stmt.up[0]).toBe('DROP MATERIALIZED VIEW IF EXISTS "public"."reading_hourly";');
    expect(stmt.up[1]).toContain('CREATE MATERIALIZED VIEW "public"."reading_hourly"');
    expect(stmt.up[1]).toContain('timescaledb.continuous');
    // WITH NO DATA: materializing the history inside a migration would make its cost unbounded.
    expect(stmt.up[1]).toContain('WITH NO DATA;');
  });

  it('appends WITH NO DATA after a NEWLINE, so a trailing line comment cannot swallow it', () => {
    const stmt = recreateContinuousAggregateSQL(input);
    expect(stmt.up[1]).toContain('\nWITH NO DATA;');
  });

  it('down() does NOT drop the recreated view — the destructive act already happened', () => {
    // up() discarded the materialized rows and down() cannot bring them back. Dropping the
    // REPLACEMENT as well would leave the user with neither the old aggregate nor the new one.
    const stmt = recreateContinuousAggregateSQL(input);
    expect(stmt.down.join(' ')).not.toMatch(/DROP\s+MATERIALIZED\s+VIEW/i);
    expect(stmt.down.join(' ')).toMatch(/continuous aggregate/i);
  });

  it('honours materializedOnly', () => {
    expect(recreateContinuousAggregateSQL({ ...input, materializedOnly: true }).up[1]).toContain(
      'timescaledb.materialized_only = TRUE',
    );
    expect(recreateContinuousAggregateSQL(input).up[1]).toContain(
      'timescaledb.materialized_only = FALSE',
    );
  });

  it('refuses a definition carrying a statement separator, like the raw create does', () => {
    // The definition is passed through UNPARSED, so the same guard must apply — otherwise the
    // opt-in becomes an injection vector that the non-opt-in path does not have.
    expect(() =>
      recreateContinuousAggregateSQL({
        ...input,
        definition: `${input.definition}; DROP TABLE readings`,
      }),
    ).toThrow(TimescaleError);
  });
});
