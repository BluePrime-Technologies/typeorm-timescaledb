import { describe, expect, it, vi } from 'vitest';

/**
 * #299 — ESM and CommonJS builds mean a process can hold two copies of TimescaleError. `instanceof`
 * must recognise an error thrown by either copy; `vi.resetModules()` gives a second copy.
 */
describe('TimescaleError instanceof across module copies (#299)', () => {
  it('recognises an error constructed by another copy of the class', async () => {
    const a = await import('../src/errors.js');
    vi.resetModules();
    const b = await import('../src/errors.js');
    expect(b.TimescaleError).not.toBe(a.TimescaleError);

    const fromA = new a.TimescaleError(a.TimescaleErrorCode.INVALID_ARGUMENT, 'boom');
    expect(fromA instanceof b.TimescaleError).toBe(true);
    expect(fromA instanceof a.TimescaleError).toBe(true);
    expect(fromA instanceof Error).toBe(true);
  });

  it('rejects look-alikes: plain errors, objects with the same name/code, null, primitives', async () => {
    const { TimescaleError } = await import('../src/errors.js');
    expect(new Error('x') instanceof TimescaleError).toBe(false);
    const fake = Object.assign(new Error('x'), { name: 'TimescaleError', code: 'TSDB_X' });
    expect(fake instanceof TimescaleError).toBe(false);
    expect((null as unknown) instanceof TimescaleError).toBe(false);
    expect(('TimescaleError' as unknown) instanceof TimescaleError).toBe(false);
  });

  it('a subclass keeps ordinary prototype-chain semantics', async () => {
    const { TimescaleError, TimescaleErrorCode } = await import('../src/errors.js');
    class Narrower extends TimescaleError {}
    const base = new TimescaleError(TimescaleErrorCode.INVALID_ARGUMENT, 'x');
    const narrow = new Narrower(TimescaleErrorCode.INVALID_ARGUMENT, 'y');
    expect(narrow instanceof TimescaleError).toBe(true);
    expect(narrow instanceof Narrower).toBe(true);
    expect(base instanceof Narrower).toBe(false);
  });

  it('the brand is not enumerable, so it never leaks into serialised errors', async () => {
    const { TimescaleError, TimescaleErrorCode } = await import('../src/errors.js');
    const e = new TimescaleError(TimescaleErrorCode.INVALID_ARGUMENT, 'x', { a: 1 });
    expect(Object.keys(e)).not.toContain(
      String(Symbol.for('@blueprime/timescaledb-core.TimescaleError')),
    );
    expect(JSON.parse(JSON.stringify({ ...e }))).toEqual({
      code: e.code,
      context: { a: 1 },
      name: 'TimescaleError',
    });
  });
});
