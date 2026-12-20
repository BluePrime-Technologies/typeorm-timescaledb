import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { Column, DataSource, DefaultNamingStrategy, Entity, PrimaryColumn } from 'typeorm';
import type { NamingStrategyInterface, ObjectLiteral, Repository } from 'typeorm';
import { TimescaleError } from '@blueprime/timescaledb-core';
import { getTimeBucket } from '../src/query/getTimeBucket.js';

/** snake_case column names, the way typeorm-naming-strategies' SnakeNamingStrategy produces them. */
class SnakeNamingStrategy extends DefaultNamingStrategy implements NamingStrategyInterface {
  override columnName(
    propertyName: string,
    customName: string | undefined,
    prefixes: string[],
  ): string {
    const base = customName ?? propertyName.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    return prefixes.length > 0 ? `${prefixes.join('_')}_${base}` : base;
  }
}

@Entity({ name: 'renamed_reading' })
class RenamedReading {
  @PrimaryColumn({ type: 'timestamptz', name: 'recorded_at' })
  observedAt!: Date;

  @Column({ type: 'double precision', name: 'reading_value' })
  value!: number;
}

@Entity({ name: 'snake_reading' })
class SnakeReading {
  @PrimaryColumn({ type: 'timestamptz' })
  observedAt!: Date;

  @Column({ type: 'double precision' })
  meterValue!: number;
}

@Entity({ name: 'naive_reading' })
class NaiveReading {
  @PrimaryColumn({ type: 'timestamp' })
  observedAt!: Date;

  @Column({ type: 'double precision' })
  value!: number;
}

@Entity({ name: 'reflected_reading' })
class ReflectedReading {
  // No explicit type: reflected as the Date constructor → Postgres `timestamp WITHOUT time zone`.
  @PrimaryColumn()
  observedAt!: Date;

  @Column({ type: 'double precision' })
  value!: number;
}

async function repoFor<T extends ObjectLiteral>(
  entity: new () => T,
  namingStrategy?: NamingStrategyInterface,
): Promise<{ repo: Repository<T>; sql: () => string }> {
  const ds = new DataSource({
    type: 'postgres',
    entities: [RenamedReading, SnakeReading, NaiveReading, ReflectedReading],
    ...(namingStrategy !== undefined && { namingStrategy }),
  });
  // Build entity metadata without connecting (initialize() would need a database).
  await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
  const real = ds.getRepository(entity);
  let captured = '';
  // Record the SQL instead of executing it.
  const repo = Object.create(real) as Repository<T>;
  repo.createQueryBuilder = (alias?: string) => {
    const qb = real.createQueryBuilder(alias);
    qb.getRawMany = async () => {
      captured = qb.getQuery();
      return [];
    };
    return qb;
  };
  return { repo, sql: () => captured };
}

const metric = { alias: 'v', fn: 'avg' as const, column: 'value' };

describe('getTimeBucket resolves the DEFAULT time column to its DB name (#299)', () => {
  it('uses the @Column({ name }) of the default time property', async () => {
    const { repo, sql } = await repoFor(RenamedReading);
    await getTimeBucket(repo, 'observedAt', { interval: '1 hour', metrics: [metric] });
    expect(sql()).toContain('"recorded_at"');
    expect(sql()).not.toContain('observedAt');
    // the metric column resolves too (it always did)
    expect(sql()).toContain('"reading_value"');
  });

  it('honours a naming strategy for the default time property', async () => {
    const { repo, sql } = await repoFor(SnakeReading, new SnakeNamingStrategy());
    await getTimeBucket(repo, 'observedAt', {
      interval: '1 hour',
      metrics: [{ alias: 'v', fn: 'avg', column: 'meterValue' }],
    });
    expect(sql()).toContain('"observed_at"');
    expect(sql()).not.toContain('observedAt');
  });

  it('an explicit timeColumn property still resolves the same way', async () => {
    const { repo, sql } = await repoFor(RenamedReading);
    await getTimeBucket(repo, 'unused', {
      interval: '1 hour',
      timeColumn: 'observedAt',
      metrics: [metric],
    });
    expect(sql()).toContain('"recorded_at"');
  });

  it('a DB column name passed directly is still accepted', async () => {
    const { repo, sql } = await repoFor(RenamedReading);
    await getTimeBucket(repo, 'recorded_at', { interval: '1 hour', metrics: [metric] });
    expect(sql()).toContain('"recorded_at"');
  });
});

describe('getTimeBucket refuses origin/gapfill on a naive DEFAULT time column (#299)', () => {
  const gapfill = { start: '2026-01-01T00:00:00Z', finish: '2026-01-02T00:00:00Z' };

  it('refuses gapfill on an explicitly `timestamp` default column', async () => {
    const { repo } = await repoFor(NaiveReading);
    // getTimeBucket validates synchronously (before any query is built).
    expect(() =>
      getTimeBucket(repo, 'observedAt', { interval: '1 hour', gapfill, metrics: [metric] }),
    ).toThrow(TimescaleError);
  });

  it('refuses origin on a Date-reflected (timestamp without time zone) default column', async () => {
    const { repo } = await repoFor(ReflectedReading);
    expect(() =>
      getTimeBucket(repo, 'observedAt', {
        interval: '1 hour',
        origin: '2026-01-01T00:00:00Z',
        metrics: [metric],
      }),
    ).toThrow(/timestamp without time zone/);
  });

  it('allows gapfill on a timestamptz default column', async () => {
    const { repo, sql } = await repoFor(RenamedReading);
    await getTimeBucket(repo, 'observedAt', { interval: '1 hour', gapfill, metrics: [metric] });
    expect(sql()).toContain('time_bucket_gapfill');
  });

  it('recognises a naive column given by its DB name', async () => {
    const naive = await repoFor(NaiveReading, new SnakeNamingStrategy());
    expect(() =>
      getTimeBucket(naive.repo, 'observed_at', { interval: '1 hour', gapfill, metrics: [metric] }),
    ).toThrow(TimescaleError);
  });

  it('leaves an unknown column alone (only a POSITIVELY naive type is refused)', async () => {
    const { repo } = await repoFor(NaiveReading);
    await expect(
      getTimeBucket(repo, 'not_a_column', { interval: '1 hour', gapfill, metrics: [metric] }),
    ).resolves.toEqual([]);
  });
});
