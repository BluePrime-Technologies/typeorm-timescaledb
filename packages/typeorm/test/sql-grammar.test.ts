import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TimescaleError } from '@blueprime/timescaledb-core';
import { describe, expect, it } from 'vitest';
import {
  CREATE_INDEX,
  CREATE_INDEX_TAIL,
  DROP_CONSTRAINT,
  QUALIFIED,
  RENAME_COLUMN,
  RENAME_TO,
  TABLE_HEAD,
  VIEW_HEAD,
  blankLiterals,
  indexColumnNames,
  isSingleColumnIndex,
  parseBlankedQualified,
  parseIndexElements,
  parseQualified,
  qualifiedKey,
  renamesTable,
  splitCatalogKey,
} from '../src/migrations/sql-grammar.js';

const whole = (pattern: string) => new RegExp(String.raw`^(?:${pattern})$`);

describe('sql-grammar: identifiers', () => {
  it.each([
    'readings',
    '"Readings"',
    'public.readings',
    '"public"."Readings"',
    '"s".t', // mixed: quoted schema, bare name
    's."T"', // mixed: bare schema, quoted name
    '"a.b"."c""d"', // a dot and a doubled quote INSIDE quoted parts
    'db.s.t',
  ])('QUALIFIED matches %s whole', (name) => {
    expect(whole(QUALIFIED).test(name)).toBe(true);
  });

  it('reads the mixed-quoted "s".t as schema s, table t — not the table "s" (#310)', () => {
    const m = TABLE_HEAD.exec('ALTER TABLE "s".t ADD COLUMN x int');
    expect(m?.groups?.['table']).toBe('"s".t');
    expect(parseQualified(m!.groups!['table']!)).toEqual({ schema: 's', name: 't' });
  });

  it('parseQualified folds bare parts, keeps quoted case, understands "" and dots in quotes', () => {
    expect(parseQualified('Public.Readings')).toEqual({ schema: 'public', name: 'readings' });
    expect(parseQualified('"Public"."Readings"')).toEqual({ schema: 'Public', name: 'Readings' });
    expect(parseQualified('"a.b"."c""d"')).toEqual({ schema: 'a.b', name: 'c"d' });
    expect(parseQualified('a.b.c', { dropLast: 1 })).toEqual({ schema: 'a', name: 'b' });
  });

  it('splitCatalogKey keeps catalog case and splits on the last dot', () => {
    expect(splitCatalogKey('public.Readings')).toEqual({ schema: 'public', name: 'Readings' });
    expect(splitCatalogKey('"x"."Y"')).toEqual({ schema: 'x', name: 'Y' });
    expect(splitCatalogKey('Readings')).toEqual({ name: 'Readings' });
    expect(qualifiedKey(splitCatalogKey('Readings'), 'app')).toBe('app.Readings');
  });
});

describe('sql-grammar: RENAME TO (one grammar for three former copies)', () => {
  it.each([
    ['ALTER TABLE "public"."a" RENAME TO "b"', 'TABLE', '"public"."a"', '"b"'],
    ['ALTER TABLE IF EXISTS ONLY s.a RENAME TO b', 'TABLE', 's.a', 'b'],
    ['ALTER TABLE ONLY "s".a RENAME TO "b"', 'TABLE', '"s".a', '"b"'],
    ['ALTER INDEX "s"."i" RENAME TO "j"', 'INDEX', '"s"."i"', '"j"'],
    ['alter materialized view v rename to w', 'materialized view', 'v', 'w'],
  ])('%s', (sql, kind, from, to) => {
    const m = RENAME_TO.exec(sql);
    expect(m?.groups?.['kind']).toBe(kind);
    expect(m?.groups?.['from']).toBe(from);
    expect(m?.groups?.['to']).toBe(to);
    expect(renamesTable(m)).toBe(kind.toUpperCase() === 'TABLE');
  });

  it('is anchored: a RENAME TO inside a later clause is not a rename', () => {
    expect(RENAME_TO.exec(`CREATE VIEW "notes" AS SELECT 'RENAME TO "x"'`)).toBeNull();
    expect(RENAME_TO.exec('ALTER TABLE "a" RENAME COLUMN "b" TO "c"')).toBeNull();
  });

  it('RENAME_COLUMN reads table, from and to', () => {
    const m = RENAME_COLUMN.exec('ALTER TABLE "public"."r" RENAME COLUMN "a b" TO "c""d";');
    expect(m?.groups).toMatchObject({ table: '"public"."r"', from: '"a b"', to: '"c""d"' });
  });
});

describe('sql-grammar: CREATE INDEX', () => {
  it('reads name, table, method, columns and the rest', () => {
    const m = CREATE_INDEX.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS "i" ON ONLY "s"."t" USING btree ("a", "b" DESC) WHERE x',
    );
    expect(m?.groups).toMatchObject({
      unique: 'UNIQUE ',
      name: '"i"',
      table: '"s"."t"',
      using: 'btree',
      cols: '"a", "b" DESC',
      rest: ' WHERE x',
    });
  });

  it('never reads an ON inside a quoted index name as the table clause', () => {
    const m = CREATE_INDEX.exec('CREATE INDEX "foo ON _timescaledb_internal.x" ON "a"."e" ("ts")');
    expect(m?.groups?.['table']).toBe('"a"."e"');
    const tail = CREATE_INDEX_TAIL.exec(' ON "a"."e" ("ts")');
    expect(tail?.groups?.['table']).toBe('"a"."e"');
  });

  it('leaves cols unread for an expression index', () => {
    const m = CREATE_INDEX.exec('CREATE INDEX i ON t (lower(name))');
    expect(m?.groups?.['cols']).toBeUndefined();
    expect(m?.groups?.['rest']).toBe('(lower(name))');
  });

  it('other statement heads use the same qualified-name grammar', () => {
    expect(TABLE_HEAD.exec('ALTER TABLE IF EXISTS ONLY "s".t ADD x int')?.groups?.['table']).toBe(
      '"s".t',
    );
    expect(
      DROP_CONSTRAINT.exec('ALTER TABLE s."T" DROP CONSTRAINT IF EXISTS "c"')?.groups,
    ).toMatchObject({ table: 's."T"', name: '"c"' });
    expect(VIEW_HEAD.exec('DROP MATERIALIZED VIEW IF EXISTS "s".v')?.groups).toMatchObject({
      drop: 'DROP',
      name: '"s".v',
    });
  });
});

describe('sql-grammar: index column lists (one parser)', () => {
  it('parses direction and NULLS ordering', () => {
    expect(parseIndexElements('"time" DESC NULLS LAST, b, "C" asc, d nulls first')).toEqual([
      { raw: '"time" DESC NULLS LAST', column: 'time', direction: 'DESC', nulls: 'LAST' },
      { raw: 'b', column: 'b' },
      { raw: '"C" asc', column: 'C', direction: 'ASC' },
      { raw: 'd nulls first', column: 'd', nulls: 'FIRST' },
    ]);
  });

  it('leaves an expression, operator class or COLLATE unread rather than guessing', () => {
    expect(parseIndexElements('lower(x), "t" text_pattern_ops, "u" COLLATE "C"')).toEqual([
      { raw: 'lower(x)', column: undefined },
      { raw: '"t" text_pattern_ops', column: undefined },
      { raw: '"u" COLLATE "C"', column: undefined },
    ]);
  });

  it('"time" NULLS FIRST is the time column — both former parsers now agree (#310)', () => {
    expect(isSingleColumnIndex('"time" NULLS FIRST', 'time')).toBe(true);
    expect(isSingleColumnIndex('"time" DESC NULLS LAST', 'time')).toBe(true);
    expect(isSingleColumnIndex('"time" ASC', 'time')).toBe(true);
    expect(isSingleColumnIndex('"time"', 'time')).toBe(true);
    expect(isSingleColumnIndex('"time", "id"', 'time')).toBe(false);
    expect(isSingleColumnIndex('"time" text_pattern_ops', 'time')).toBe(false);
    expect(isSingleColumnIndex(undefined, 'time')).toBe(false);
  });

  it('an unread element is undefined, never its raw text (Codex review)', () => {
    // A quoted column may be named `x INT8_OPS`; returning raw text for the opclass element
    // `x INT8_OPS` would certify a partitioning column the element does not contain.
    expect(indexColumnNames('x INT8_OPS')).toEqual([undefined]);
    expect(indexColumnNames(blankLiterals('"x INT8_OPS"'))).toEqual(['x INT8_OPS']);
    expect(isSingleColumnIndex('x INT8_OPS', 'x INT8_OPS')).toBe(false);
  });

  it('reads blanked quoted names: a comma or space inside the quotes is not a separator', () => {
    const cols = blankLiterals('"a, b" DESC, "c d"');
    expect(indexColumnNames(cols)).toEqual(['a, b', 'c d']);
    expect(parseBlankedQualified(blankLiterals('"s.x"."t (1)"'))).toEqual({
      schema: 's.x',
      name: 't (1)',
    });
  });
});

describe('sql-grammar: blankLiterals follows core sql-lex', () => {
  it('ends a -- comment at a carriage return as well as a line feed', () => {
    expect(blankLiterals('a -- CONSTRAINT s UNIQUE (time)\rb')).toBe('a  \rb');
  });

  it('refuses a lone surrogate instead of blanking text the server will read differently', () => {
    // `$\uD800$` and `$\uFFFD$` are different tags here and the same one on the wire.
    const sql = 'DEFAULT $\uD800$ x $\uFFFD$, CONSTRAINT "c" UNIQUE ("time")';
    expect(() => blankLiterals(sql)).toThrow(TimescaleError);
    expect(() => blankLiterals(sql)).toThrow(/lone surrogate at index 9/);
    expect(() => blankLiterals('"\uDC00"')).toThrow(TimescaleError);
  });

  it('keeps well-formed supplementary-plane characters', () => {
    expect(blankLiterals('"😀" int, \'😀\'')).toBe('"😀" int, \'\'');
  });
});

describe('sql-grammar: is the only place migration SQL is pattern-matched', () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '../src/migrations');
  const sources = readdirSync(dir).filter((f) => f.endsWith('.ts') && f !== 'sql-grammar.ts');

  it.each(sources)('%s carries no identifier or index-column regex of its own', (file) => {
    const text = readFileSync(join(dir, file), 'utf8');
    expect(text).not.toContain(String.raw`[^"]|""`); // a quoted-identifier pattern
    expect(text).not.toMatch(/ASC\|DESC/); // an index column-list parser
    expect(text).not.toMatch(/RENAME\\s\+TO/); // a rename grammar
  });
});
