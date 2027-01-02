import { describe, expect, it } from 'vitest';
import {
  TimescaleError,
  TimescaleErrorCode,
  assertSafeFragment,
  assertSingleStatementFragment,
  assertSafeIdentifier,
  locfExpr,
  quoteIdent,
  quoteQualified,
} from '../src/index.js';

describe('assertSafeIdentifier', () => {
  it('accepts conservative identifiers', () => {
    for (const id of ['time', 'created_at', '_private', 'col$1', 'CanonicalRecords']) {
      expect(assertSafeIdentifier(id)).toBe(id);
    }
  });

  it('rejects empty input', () => {
    expect(() => assertSafeIdentifier('')).toThrowError(TimescaleError);
  });

  it('rejects identifiers starting with a digit', () => {
    expect(() => assertSafeIdentifier('1col')).toThrowError(/not a safe identifier/);
  });

  it('rejects injection attempts', () => {
    for (const bad of ['a; DROP TABLE x', 'a"b', 'a b', 'a-b', 'a)b']) {
      expect(() => assertSafeIdentifier(bad)).toThrowError(TimescaleError);
    }
  });

  it('rejects control characters (built without embedding raw control chars)', () => {
    const withNul = `a${String.fromCharCode(0)}b`;
    const withNewline = `a${String.fromCharCode(10)}b`;
    expect(() => assertSafeIdentifier(withNul)).toThrowError(/control characters/);
    expect(() => assertSafeIdentifier(withNewline)).toThrowError(/control characters/);
  });

  it('rejects identifiers longer than 63 bytes', () => {
    expect(() => assertSafeIdentifier('a'.repeat(64))).toThrowError(/63-byte/);
  });

  it('tags errors with a stable code', () => {
    try {
      assertSafeIdentifier('bad;name');
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(TimescaleError);
      expect((err as TimescaleError).code).toBe(TimescaleErrorCode.UNSAFE_IDENTIFIER);
    }
  });
});

describe('quoteIdent', () => {
  it('double-quotes and escapes embedded quotes (format %I parity)', () => {
    expect(quoteIdent('time')).toBe('"time"');
    expect(quoteIdent('weird name')).toBe('"weird name"');
    expect(quoteIdent('a"b')).toBe('"a""b"');
  });

  it('rejects control characters', () => {
    expect(() => quoteIdent(`a${String.fromCharCode(0)}`)).toThrowError(/control characters/);
  });
});

describe('quoteQualified', () => {
  it('quotes each part of a qualified name independently', () => {
    expect(quoteQualified('public.canonical_records')).toBe('"public"."canonical_records"');
  });

  it('rejects 3+ parts (no object is more qualified than schema.name)', () => {
    // A dot never smuggles raw SQL (each part is quoted), but 3+ parts is a malformed identifier
    // and is rejected outright — mirroring parseTable's cap.
    expect(() => quoteQualified('a.b.c')).toThrowError(/schema\.name/);
    expect(() => quoteQualified('a.b.c')).toThrowError(TimescaleError);
  });
});

describe('assertSingleStatementFragment — the composed-fragment surface has a runtime floor', () => {
  // ~25 public helpers wrap an already-built SQL fragment verbatim. No internal caller violates the
  // contract, but it is the largest raw-string surface in the library and until now the contract
  // lived only in prose. This is not a SQL parser: it refuses the constructs that let a fragment
  // stop being an expression, and nothing else.
  it.each([';', '--', '/*'])('refuses a fragment containing %s', (bad) => {
    expect(() => assertSingleStatementFragment(`avg("v") ${bad} rest`, 'aggregateExpr')).toThrow(
      TimescaleError,
    );
  });

  it('refuses an empty fragment', () => {
    expect(() => assertSingleStatementFragment('', 'aggregateExpr')).toThrow(TimescaleError);
  });

  it.each([
    'avg("value")',
    'sum("v")::numeric',
    'count(*) + 1',
    'first("v", "ts")',
    'avg("v" * 2.5)',
    'string_agg("v", \', \')',
  ])('accepts the legitimate expression %s', (good) => {
    expect(assertSingleStatementFragment(good, 'aggregateExpr')).toBe(good);
  });

  it('is applied by the accessor helpers, not just available to callers', () => {
    expect(() => locfExpr('x); DROP TABLE t; --')).toThrow(TimescaleError);
    expect(locfExpr('avg("value")')).toBe('locf(avg("value"))');
  });
});

describe('assertSingleStatementFragment — exactly what it checks, and what it does not (#326)', () => {
  // Pins the guard's real contract so neither its name nor the docs can drift back to implying it
  // sanitizes. It refuses what would let a fragment escape the single statement it is composed
  // into; every other piece of text passes through unchanged, and stays the caller's responsibility.
  const codeOf = (fn: () => unknown): string | undefined => {
    try {
      fn();
    } catch (err) {
      return err instanceof TimescaleError ? err.code : 'not-a-TimescaleError';
    }
    return undefined;
  };

  it.each([
    ['a statement separator', 'avg("v"); SELECT 1'],
    ['a trailing statement separator', 'avg("v");'],
    ['a line comment opener', 'avg("v") -- rest'],
    ['a block comment opener', 'avg("v") /* rest */'],
    ['an unterminated string literal', "avg('v"],
    ['an unterminated quoted identifier', 'avg("v'],
    ['an unterminated dollar-quoted block', 'avg($$v'],
    ['a lone UTF-16 surrogate', 'avg("v\uD800")'],
  ])('rejects %s with TSDB_UNSAFE_FRAGMENT', (_label, fragment) => {
    expect(codeOf(() => assertSingleStatementFragment(fragment, 'aggExpr'))).toBe(
      TimescaleErrorCode.UNSAFE_FRAGMENT,
    );
  });

  it.each([
    ['an empty string', ''],
    ['a non-string', 42 as unknown as string],
  ])('rejects %s with TSDB_INVALID_ARGUMENT', (_label, fragment) => {
    expect(codeOf(() => assertSingleStatementFragment(fragment, 'aggExpr'))).toBe(
      TimescaleErrorCode.INVALID_ARGUMENT,
    );
  });

  it('allows the three tokens inside a literal, where they cannot end the statement', () => {
    const fragment = 'string_agg("v", \'; -- /*\')';
    expect(assertSingleStatementFragment(fragment, 'aggExpr')).toBe(fragment);
  });

  it.each([
    // None of these is something a caller should ever send. They pass because the guard is NOT a
    // sanitizer: it does not parse SQL, allow-list identifiers or functions, or restrict which
    // tables a fragment reads. This test exists so nobody mistakes "passed the guard" for "safe".
    ['a scalar subquery over another table', '(SELECT secret FROM other_table LIMIT 1)'],
    ['a side-effecting function call', "pg_sleep(10) IS NULL OR set_config('x', 'y', false) <> ''"],
    ['a qualified name outside the identifier allow-list', 'other_schema.other_table.secret'],
    ['an unbalanced parenthesis', 'avg("v")) OR (true'],
  ])('passes through %s unchanged (it is not a sanitizer)', (_label, fragment) => {
    expect(assertSingleStatementFragment(fragment, 'aggExpr')).toBe(fragment);
  });

  it('keeps assertSafeFragment as a deprecated alias of the same function', () => {
    // The old name is public API (exported from the core and the typeorm facade), so it is kept
    // until 1.0 — as the same reference, not a wrapper that could drift.
    expect(assertSafeFragment).toBe(assertSingleStatementFragment);
    expect(assertSafeFragment('avg("v")', 'aggExpr')).toBe('avg("v")');
    expect(codeOf(() => assertSafeFragment('avg("v"); SELECT 1', 'aggExpr'))).toBe(
      TimescaleErrorCode.UNSAFE_FRAGMENT,
    );
  });
});
