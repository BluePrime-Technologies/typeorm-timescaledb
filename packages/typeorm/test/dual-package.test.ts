import { describe, expect, it, vi } from 'vitest';

/**
 * #299 — the package ships separate ESM and CommonJS builds, so one process can hold two copies of
 * the metadata module (the ESM CLI bin + a CommonJS project's `require`). `vi.resetModules()` yields
 * a second, independent module instance — the same situation without needing two builds.
 */
describe('decorator metadata is shared across module copies (#299)', () => {
  it('a hypertable registered through one copy is visible through another', async () => {
    const first = await import('../src/decorators/metadata-store.js');
    vi.resetModules();
    const second = await import('../src/decorators/metadata-store.js');
    expect(second).not.toBe(first); // genuinely two copies, or the test proves nothing

    class Reading {}
    first.setHypertableOptions(Reading, { chunkInterval: '1 day' });
    first.setTimeColumn(Reading, 'time');

    expect(second.hasTimescaleMetadata(Reading)).toBe(true);
    expect(second.getTimescaleMetadata(Reading)).toMatchObject({
      timeColumn: 'time',
      options: { chunkInterval: '1 day' },
    });
  });

  it('continuous-aggregate metadata is shared the same way', async () => {
    const first = await import('../src/decorators/metadata-store.js');
    vi.resetModules();
    const second = await import('../src/decorators/metadata-store.js');

    class Source {}
    class Hourly {}
    first.setContinuousAggregate(Hourly, {
      viewName: 'hourly',
      source: Source,
      bucketInterval: '1 hour',
    });
    first.setBucketColumn(Hourly, 'bucket');
    first.addAggregateColumn(Hourly, 'avg', 'avg', 'value');

    expect(second.hasContinuousAggregateMeta(Hourly)).toBe(true);
    expect(second.getContinuousAggregateMeta(Hourly)?.viewName).toBe('hourly');
  });

  it('the shared registry is one non-enumerable global, not a visible globalThis key', async () => {
    await import('../src/decorators/metadata-store.js');
    const key = Symbol.for('typeorm-timescaledb.metadata.v1');
    const desc = Object.getOwnPropertyDescriptor(globalThis, key);
    expect(desc).toBeDefined();
    expect(desc?.enumerable).toBe(false);
    expect(desc?.writable).toBe(false);
    expect(Object.keys(globalThis)).not.toContain(String(key));
  });
});
