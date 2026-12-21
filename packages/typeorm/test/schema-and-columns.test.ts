import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { Column, DataSource, Entity, PrimaryColumn } from 'typeorm';
import {
  compileDesiredState,
  generateComposedMigration,
  generateTimescaleMigration,
  Hypertable,
  HypertablePrimaryKey,
  TimeColumn,
  TimescaleError,
  TimescaleErrorCode,
} from '../src/index.js';
import { refused, thrownBy } from './support/refusal.js';
import { connectionSearchSchema, defaultSchemaOf } from '../src/runtime/default-schema.js';
import { propertyToColumn } from '../src/runtime/column-map.js';
import { collectRenames } from '../src/runtime/renames.js';

describe('defaultSchemaOf (#289)', () => {
  const ds = (options: object, driver?: object): DataSource =>
    ({ options, driver }) as unknown as DataSource;

  it('prefers the DataSource schema option', () => {
    expect(defaultSchemaOf(ds({ schema: 'tenant' }, { searchSchema: 'analytics' }))).toBe('tenant');
  });
  it('falls back to the connection search schema', () => {
    expect(defaultSchemaOf(ds({}, { searchSchema: 'analytics' }))).toBe('analytics');
  });
  it('refuses a connected session whose search schema is NULL instead of targeting "null"', () => {
    const connected = (options: object, driver: object): DataSource =>
      ({ options, driver, isInitialized: true }) as unknown as DataSource;
    expect(() => defaultSchemaOf(connected({}, { searchSchema: null }))).toThrow(
      /no usable search schema[\s\S]*current_schema\(\) returned NULL/,
    );
    // Still INVALID_ARGUMENT for check/push/introspection callers, but tagged as a conflict with the
    // database, so the migration generators can refuse it (#320).
    expect(
      thrownBy(() => connectionSearchSchema(connected({}, { searchSchema: null }))),
    ).toMatchObject({
      code: TimescaleErrorCode.INVALID_ARGUMENT,
      context: { liveConflict: 'no-usable-search-schema' },
    });
    // an explicit DataSource schema still wins; an unconnected stub still falls back
    expect(defaultSchemaOf(connected({ schema: 'tenant' }, { searchSchema: null }))).toBe('tenant');
    expect(defaultSchemaOf(ds({}, { searchSchema: null }))).toBe('public');
  });
  it('gives caller-specific advice: the schema option helps defaultSchemaOf, not composed generation', async () => {
    const connected = (options: object, driver: object): DataSource =>
      ({ options, driver, isInitialized: true }) as unknown as DataSource;
    // defaultSchemaOf consults the option first, so recommending it is accurate there
    expect(() => defaultSchemaOf(connected({}, { searchSchema: null }))).toThrow(
      /set the DataSource `schema` option/,
    );
    // composed generation resolves against the search schema even when the option is set, so the
    // advice must not send the user to an option that changes nothing
    const tenant = connected({ schema: 'tenant' }, { searchSchema: null });
    let err: unknown;
    try {
      await generateComposedMigration(tenant, { continuousAggregates: [] });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TimescaleError);
    expect(err).toMatchObject(refused('no-usable-search-schema'));
    const message = (err as Error).message;
    expect(message).toMatch(/no usable search schema[\s\S]*point search_path at an existing one/);
    expect(message).toMatch(/`schema` option does not help here/);
    expect(message).not.toMatch(/or set the DataSource `schema` option/);
  });
  it('falls back to public before connecting / for a stub without a driver', () => {
    expect(defaultSchemaOf(ds({}))).toBe('public');
    expect(defaultSchemaOf(ds({}, {}))).toBe('public');
    expect(defaultSchemaOf(ds({ schema: '' }, { searchSchema: '' }))).toBe('public');
  });
});

describe('propertyToColumn — embedded columns (#299)', () => {
  const cols = [
    { propertyName: 'time', propertyPath: 'time', databaseName: 'time' },
    { propertyName: 'time', propertyPath: 'audit.time', databaseName: 'auditTime' },
    { propertyName: 'value', propertyPath: 'stats.value', databaseName: 'statsValue' },
    { propertyName: 'max', propertyPath: 'a.max', databaseName: 'aMax' },
    { propertyName: 'max', propertyPath: 'b.max', databaseName: 'bMax' },
  ];
  const toDb = propertyToColumn(cols, 'readings');

  it('an exact path wins over a same-named embedded leaf (the collision)', () => {
    expect(toDb('time')).toBe('time');
    expect(toDb('audit.time')).toBe('auditTime');
  });
  it('a uniquely named embedded leaf still resolves by its leaf name', () => {
    expect(toDb('value')).toBe('statsValue');
  });
  it('refuses a leaf shared by several embedded columns rather than guessing', () => {
    expect(() => toDb('max')).toThrow(TimescaleError);
    expect(() => toDb('max')).toThrow(/ambiguous[\s\S]*aMax, bMax[\s\S]*database column name/);
    expect(toDb('b.max')).toBe('bMax');
  });
  it('passes an unknown name through (a DB column given directly)', () => {
    expect(toDb('recorded_at')).toBe('recorded_at');
    expect(propertyToColumn(undefined, 'x')('anything')).toBe('anything');
  });
  it("refuses a name that is one column's property and another column's physical name", () => {
    // top-level `aMax` is stored as other_max; embedded `a.max` is stored as aMax
    const clash = propertyToColumn(
      [
        { propertyName: 'aMax', propertyPath: 'aMax', databaseName: 'other_max' },
        { propertyName: 'max', propertyPath: 'a.max', databaseName: 'aMax' },
        { propertyName: 'max', propertyPath: 'b.max', databaseName: 'bMax' },
      ],
      'readings',
    );
    expect(() => clash('aMax')).toThrow(/"aMax" is ambiguous[\s\S]*other_max, aMax/);
    // the leaf error must not recommend aMax (it would not round-trip); bMax does
    let err: unknown;
    try {
      clash('max');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TimescaleError);
    expect((err as Error).message).toMatch(/e\.g\. "bMax"/);
    expect((err as TimescaleError).context).toMatchObject({ usable: ['bMax'] });
    expect(clash('bMax')).toBe('bMax');
    expect(clash('other_max')).toBe('other_max');
    expect(clash('a.max')).toBe('aMax');
  });
  it('says so when no suggested physical name would round-trip', () => {
    const stuck = propertyToColumn(
      [
        { propertyName: 'aMax', propertyPath: 'aMax', databaseName: 'x1' },
        { propertyName: 'bMax', propertyPath: 'bMax', databaseName: 'x2' },
        { propertyName: 'max', propertyPath: 'a.max', databaseName: 'aMax' },
        { propertyName: 'max', propertyPath: 'b.max', databaseName: 'bMax' },
      ],
      'readings',
    );
    expect(() => stuck('max')).toThrow(
      /None of these database column names can be referenced unambiguously/,
    );
  });
  it('a property whose physical name is itself is not a clash', () => {
    const same = propertyToColumn(
      [{ propertyName: 'time', propertyPath: 'time', databaseName: 'time' }],
      'x',
    );
    expect(same('time')).toBe('time');
  });
  it('works for metadata without propertyPath (stubs / older shapes)', () => {
    expect(propertyToColumn([{ propertyName: 'ts', databaseName: 'ts_col' }], 'x')('ts')).toBe(
      'ts_col',
    );
  });
});

class Audit {
  @Column({ type: 'timestamptz' })
  time!: Date;
}

@Entity({ name: 'embedded_reading' })
class EmbeddedReading {
  @PrimaryColumn({ type: 'timestamptz' })
  time!: Date;

  // An embedded with a property of the SAME name as the hypertable's time column.
  @Column(() => Audit)
  audit!: Audit;

  @Column({ type: 'double precision' })
  value!: number;
}
Hypertable({ chunkInterval: '1 day' })(EmbeddedReading);
TimeColumn()(EmbeddedReading.prototype, 'time');
HypertablePrimaryKey()(EmbeddedReading.prototype, 'time');

async function built(searchSchema?: string): Promise<DataSource> {
  const ds = new DataSource({ type: 'postgres', entities: [EmbeddedReading] });
  await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
  // Pretend to be connected: initialize() would need a database. TypeORM's driver records the
  // connection's current_schema() as `searchSchema` on connect.
  Object.defineProperty(ds, 'isInitialized', { value: true });
  if (searchSchema !== undefined) {
    (ds.driver as unknown as { searchSchema: string }).searchSchema = searchSchema;
  }
  return ds;
}

describe('an embedded column cannot hijack the hypertable time column (#299)', () => {
  it('the fixture really has two columns whose property name is "time"', async () => {
    const ds = await built();
    const times = ds.getMetadata(EmbeddedReading).columns.filter((c) => c.propertyName === 'time');
    expect(times.map((c) => c.databaseName).sort()).toEqual(['auditTime', 'time']);
  });

  it('generate partitions on the top-level column, not the embedded one', async () => {
    const m = generateTimescaleMigration(await built(), { timestamp: 1700000000000 });
    const create = m.up.find((s) => s.includes('create_hypertable'));
    expect(create).toContain("by_range('time'");
    expect(create).not.toContain('auditTime');
  });

  it('desired state uses the top-level column too', async () => {
    const ir = compileDesiredState(await built());
    expect(ir.hypertables[0]?.dimensions[0]?.column).toBe('time');
  });
});

class Stats {
  @Column({ type: 'double precision' })
  max!: number;
}

function twoEmbeds(segmentBy: string): new () => unknown {
  @Entity({ name: `two_embeds_${segmentBy}` })
  class TwoEmbeds {
    @PrimaryColumn({ type: 'timestamptz' })
    ts!: Date;

    @Column(() => Stats)
    a!: Stats;

    @Column(() => Stats)
    b!: Stats;
  }
  Hypertable({ chunkInterval: '1 day', columnstore: { segmentBy: [segmentBy] } })(TwoEmbeds);
  TimeColumn()(TwoEmbeds.prototype, 'ts');
  HypertablePrimaryKey()(TwoEmbeds.prototype, 'ts');
  return TwoEmbeds;
}

async function builtWith(entity: new () => unknown): Promise<DataSource> {
  const ds = new DataSource({ type: 'postgres', entities: [entity] });
  await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
  Object.defineProperty(ds, 'isInitialized', { value: true });
  return ds;
}

describe('ambiguous embedded leaf names, through the public API (#299)', () => {
  it('refuses the shared leaf and names the physical columns to use instead', async () => {
    const ds = await builtWith(twoEmbeds('max'));
    expect(() => generateTimescaleMigration(ds, { timestamp: 1700000000000 })).toThrow(
      /"max" is ambiguous[\s\S]*aMax, bMax[\s\S]*"aMax"/,
    );
  });

  it('the suggested physical column name is accepted and used as-is', async () => {
    const ds = await builtWith(twoEmbeds('bMax'));
    const m = generateTimescaleMigration(ds, { timestamp: 1700000000000 });
    expect(m.up.join('\n')).toMatch(/segmentby[^\n]*bMax/);
  });
});

describe('the primary-key check compares PHYSICAL columns (#299)', () => {
  class Stamp {
    @PrimaryColumn({ type: 'timestamptz' })
    time!: Date;
  }

  @Entity({ name: 'pk_embedded' })
  class PkEmbedded {
    // Top-level `time` is NOT in the key; only the embedded `stamp.time` (stampTime) is.
    @Column({ type: 'timestamptz' })
    time!: Date;

    @Column(() => Stamp)
    stamp!: Stamp;
  }
  Hypertable({ chunkInterval: '1 day' })(PkEmbedded);
  TimeColumn()(PkEmbedded.prototype, 'time');

  it('refuses partitioning on a column the primary key does not contain', async () => {
    const ds = await builtWith(PkEmbedded);
    expect(ds.getMetadata(PkEmbedded).primaryColumns.map((c) => c.databaseName)).toEqual([
      'stampTime',
    ]);
    expect(() => generateTimescaleMigration(ds, { timestamp: 1700000000000 })).toThrow(
      /primary key \[stampTime\][\s\S]*missing: time/,
    );
  });
});

describe('schema-less entities target the search schema (#289)', () => {
  it('desired state, generate and renames all use the connection search schema', async () => {
    const ds = await built('analytics');
    expect(compileDesiredState(ds).hypertables.map((h) => h.table)).toEqual([
      'analytics.embedded_reading',
    ]);
    const m = generateTimescaleMigration(ds, { timestamp: 1700000000000 });
    expect(m.up.find((s) => s.includes('create_hypertable'))).toContain(
      '\'"analytics"."embedded_reading"\'',
    );
    expect(collectRenames(ds).size).toBe(0);
  });

  it('a public search schema renders byte-identically to the previous bare-name output', async () => {
    const withPublic = generateTimescaleMigration(await built('public'), {
      timestamp: 1700000000000,
    });
    const unconnected = generateTimescaleMigration(await built(), { timestamp: 1700000000000 });
    expect(withPublic.up).toEqual(unconnected.up);
    expect(withPublic.up.find((s) => s.includes('create_hypertable'))).toContain(
      '\'"public"."embedded_reading"\'',
    );
  });

  it('refuses a search schema the generated DDL cannot name, but not when the entity does not need it (#320)', async () => {
    for (const searchSchema of ['tenant.v2', 'tenant-v2']) {
      const ds = await built(searchSchema);
      expect(
        thrownBy(() => generateTimescaleMigration(ds, { timestamp: 1700000000000 })),
        searchSchema,
      ).toMatchObject(refused('unrepresentable-search-schema', { searchSchema }));
    }
    // An explicit DataSource schema means the search schema is never consulted.
    const configured = await built('tenant.v2');
    (configured.options as { schema?: string }).schema = 'analytics';
    expect(() =>
      generateTimescaleMigration(configured, { timestamp: 1700000000000 }),
    ).not.toThrow();
    // Other callers are unchanged: defaultSchemaOf still returns it as is.
    expect(defaultSchemaOf(await built('tenant.v2'))).toBe('tenant.v2');
  });

  it('composed generation refuses it only when a hypertable has no schema of its own (#320)', async () => {
    for (const searchSchema of ['tenant.v2', 'tenant-v2', '1tenant']) {
      const err = await generateComposedMigration(await built(searchSchema), {
        continuousAggregates: [],
      }).catch((e: unknown) => e);
      expect(err, searchSchema).toMatchObject(
        refused('unrepresentable-search-schema', { searchSchema }),
      );
    }
    // Every hypertable placed explicitly: the search schema is never written into a statement, so
    // generation gets past the check to its first database read — which this unconnected stub
    // fails with TypeORM's own error, proving the check did not refuse it.
    const placed = await built('tenant.v2');
    for (const em of placed.entityMetadatas) (em as { schema?: string }).schema = 'analytics';
    const err = await generateComposedMigration(placed, { continuousAggregates: [] }).catch(
      (e: unknown) => e,
    );
    expect(err).not.toBeInstanceOf(TimescaleError);
    expect((err as Error).message).toMatch(/Driver not Connected/);
  });

  it('refuses a connection whose search schema is NULL as MIGRATION_REFUSED, like the composed generator (#320)', async () => {
    const ds = await built();
    (ds.driver as unknown as { searchSchema: string | null }).searchSchema = null;
    expect(
      thrownBy(() => generateTimescaleMigration(ds, { timestamp: 1700000000000 })),
    ).toMatchObject(refused('no-usable-search-schema'));
  });
});
