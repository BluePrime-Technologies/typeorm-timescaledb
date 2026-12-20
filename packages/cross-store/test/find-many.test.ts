import { describe, expect, it } from 'vitest';
import { buildFindManySql } from '../src/typeorm.js';
import type { FindManyInput } from '../src/index.js';

function input(over: Partial<FindManyInput> = {}): FindManyInput {
  return { table: 'canonical_records', column: 'id', ids: ['a', 'b'], ...over };
}

describe('buildFindManySql', () => {
  it('builds a batched ANY($1) query with the ids bound as the first parameter', () => {
    const { text, params } = buildFindManySql(input());
    expect(text).toBe('SELECT * FROM "canonical_records" WHERE "id" = ANY($1)');
    expect(params).toEqual([['a', 'b']]);
  });

  it('quotes a schema-qualified table part-by-part', () => {
    const { text } = buildFindManySql(input({ table: 'billing.invoices' }));
    expect(text).toBe('SELECT * FROM "billing"."invoices" WHERE "id" = ANY($1)');
  });

  it('binds each scope value and appends an allow-listed AND clause per scope column', () => {
    const { text, params } = buildFindManySql(
      input({ scope: { workspace_id: 'w1', region: 'eu' } }),
    );
    expect(text).toBe(
      'SELECT * FROM "canonical_records" WHERE "id" = ANY($1) AND "workspace_id" = $2 AND "region" = $3',
    );
    expect(params).toEqual([['a', 'b'], 'w1', 'eu']);
  });

  it('quotes identifiers (mixed case / reserved words survive as quoted)', () => {
    const { text } = buildFindManySql(input({ table: 'Orders', column: 'Id' }));
    expect(text).toBe('SELECT * FROM "Orders" WHERE "Id" = ANY($1)');
  });

  it('rejects an unsafe table identifier (anti-injection allow-list)', () => {
    expect(() => buildFindManySql(input({ table: 'records); DROP TABLE users; --' }))).toThrow();
  });

  it('rejects an unsafe reference column', () => {
    expect(() => buildFindManySql(input({ column: 'id) OR 1=1 --' }))).toThrow();
  });

  it('rejects an unsafe scope column', () => {
    expect(() => buildFindManySql(input({ scope: { 'ws); --': 'x' } }))).toThrow();
  });

  it('rejects a 3+-part table (would parse as a composite-attribute reference, not a table)', () => {
    expect(() => buildFindManySql(input({ table: 'a.b.c' }))).toThrow();
    expect(() => buildFindManySql(input({ table: 'a..b' }))).toThrow(); // empty middle part
  });

  it('rejects every quoted-identifier breakout / cast-smuggling attempt (safeIdent allow-lists)', () => {
    // safeIdent validates against ^[A-Za-z_][A-Za-z0-9_$]*$ BEFORE quoting, so none of these can
    // terminate the quoted identifier or append SQL. Each must throw, never produce SQL.
    const evilTables = [
      'accounts"::regclass',
      'a"."b', // the quote-doubling-defeat vector: rejected before quoteIdent runs
      'a".',
      'a"b',
      'accounts";DROP TABLE users;--',
      'accounts" WHERE "1"="1',
      'ac counts', // whitespace
      '', // empty
      '   ', // whitespace-only
      'accounts\u0000', // null byte
      '1accounts', // leading digit
      'schema."tbl', // embedded quote in a part
    ];
    for (const table of evilTables) {
      expect(() => buildFindManySql(input({ table })), `table: ${JSON.stringify(table)}`).toThrow();
    }
    for (const column of ['id"::int', 'id;--', '', 'id )']) {
      expect(
        () => buildFindManySql(input({ column })),
        `column: ${JSON.stringify(column)}`,
      ).toThrow();
    }
  });

  it('never interpolates a scope value into SQL text (values are always bound)', () => {
    const evil = "x'; DROP TABLE users; --";
    const { text, params } = buildFindManySql(input({ scope: { workspace_id: evil } }));
    expect(text).not.toContain('DROP TABLE');
    expect(text).toBe(
      'SELECT * FROM "canonical_records" WHERE "id" = ANY($1) AND "workspace_id" = $2',
    );
    expect(params).toEqual([['a', 'b'], evil]);
  });

  describe('compareAsText (Prisma / type-strict drivers)', () => {
    it('casts the key column to text and binds ids as strings', () => {
      const { text, params } = buildFindManySql(input({ ids: [1, 2] }), { compareAsText: true });
      expect(text).toBe('SELECT * FROM "canonical_records" WHERE "id"::text = ANY($1)');
      expect(params).toEqual([['1', '2']]);
    });

    it('casts scope columns to text and binds scope values as strings', () => {
      const { text, params } = buildFindManySql(input({ scope: { workspace_id: 42 } }), {
        compareAsText: true,
      });
      expect(text).toBe(
        'SELECT * FROM "canonical_records" WHERE "id"::text = ANY($1) AND "workspace_id"::text = $2',
      );
      expect(params).toEqual([['a', 'b'], '42']);
    });

    it('still allow-lists identifiers under compareAsText', () => {
      expect(() =>
        buildFindManySql(input({ table: 'accounts); DROP TABLE x; --' }), { compareAsText: true }),
      ).toThrow();
      expect(() =>
        buildFindManySql(input({ scope: { 'ws); --': 'x' } }), { compareAsText: true }),
      ).toThrow();
    });
  });

  describe('columnType (index-preserving param cast)', () => {
    it('casts the PARAM not the column (`= ANY($1::uuid[])`) and binds ids as strings', () => {
      const { text, params } = buildFindManySql(input({ ids: ['A', 'B'], columnType: 'uuid' }));
      expect(text).toBe('SELECT * FROM "canonical_records" WHERE "id" = ANY($1::uuid[])');
      expect(params).toEqual([['A', 'B']]); // bare column → index stays usable
    });

    it('takes precedence over compareAsText for the key; scope stays text-cast (Prisma path)', () => {
      const { text, params } = buildFindManySql(
        input({ ids: [1, 2], columnType: 'bigint', scope: { workspace_id: 7 } }),
        { compareAsText: true },
      );
      expect(text).toBe(
        'SELECT * FROM "canonical_records" WHERE "id" = ANY($1::bigint[]) AND "workspace_id"::text = $2',
      );
      expect(params).toEqual([['1', '2'], '7']);
    });

    it('canonicalizes the type token (case-insensitive allowlist)', () => {
      expect(buildFindManySql(input({ columnType: 'UUID' })).text).toContain('= ANY($1::uuid[])');
    });

    it('never casts to `char`, which truncates every key to one character (#300)', () => {
      // `ARRAY['AB']::char[]` is `{A}` — the probe for a char(8) key 'AB' would look up 'A'.
      for (const columnType of ['char', 'CHAR', ' Char ', 'bpchar']) {
        const { text } = buildFindManySql(input({ ids: ['AB'], columnType }));
        expect(text).toContain('= ANY($1::bpchar[])');
        expect(text).not.toMatch(/::char\[/i);
      }
    });

    it('rejects a columnType that is not an allowlisted base scalar type (anti-injection)', () => {
      for (const columnType of [
        'uuid[]); DROP TABLE x;--',
        'varchar(255)', // modifiers not accepted — pass the base type
        'text; DROP',
        'bogus',
        'int4range',
        '',
      ]) {
        expect(
          () => buildFindManySql(input({ columnType })),
          `columnType: ${JSON.stringify(columnType)}`,
        ).toThrow();
      }
    });
  });
});
