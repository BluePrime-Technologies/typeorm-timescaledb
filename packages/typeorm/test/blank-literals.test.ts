import { describe, expect, it } from 'vitest';

import { blankLiterals } from '../src/migrations/generate-composed.js';

describe('blankLiterals', () => {
  it('blanks a standard string, including doubled quotes', () => {
    expect(blankLiterals(`"note" text DEFAULT 'Rename to archive'`)).toBe(`"note" text DEFAULT ''`);
    expect(blankLiterals(`CHECK ("v" <> 'it''s DROP COLUMN "time"')`)).toBe(`CHECK ("v" <> '')`);
  });

  it('ends a standard string at its quote even after a backslash', () => {
    expect(blankLiterals(`DEFAULT 'C:\\' , DROP COLUMN "time"`)).toBe(
      `DEFAULT '' , DROP COLUMN "time"`,
    );
  });

  it('honours backslash escapes in an E string', () => {
    expect(blankLiterals(`DEFAULT E'a\\' DROP' , CONSTRAINT "x"`)).toBe(
      `DEFAULT '' , CONSTRAINT "x"`,
    );
  });

  it('blanks dollar-quoted strings to their matching delimiter', () => {
    expect(blankLiterals(`DEFAULT $$CONSTRAINT sample UNIQUE (time)$$, "x" int`)).toBe(
      `DEFAULT '', "x" int`,
    );
    expect(
      blankLiterals(
        `DEFAULT $q$it's $$ CONSTRAINT "s" UNIQUE ("time")$q$, CONSTRAINT "pk" PRIMARY KEY`,
      ),
    ).toBe(`DEFAULT '', CONSTRAINT "pk" PRIMARY KEY`);
  });

  it('does not read a positional parameter or an identifier with $ as a dollar quote', () => {
    const sql = `"a" = $1 AND "b" = $2, col$x$ int, CONSTRAINT "k" UNIQUE ("time")`;
    expect(blankLiterals(sql)).toBe(sql);
  });

  it('blanks a dollar quote with a non-ASCII tag', () => {
    expect(blankLiterals(`DEFAULT $é$CONSTRAINT sample UNIQUE (time)$é$, "x" int`)).toBe(
      `DEFAULT '', "x" int`,
    );
  });

  it('removes line and nested block comments', () => {
    expect(blankLiterals(`DEFAULT NULL /* CONSTRAINT s UNIQUE (time) */, "x" int`)).toBe(
      `DEFAULT NULL  , "x" int`,
    );
    expect(blankLiterals(`a /* x /* CONSTRAINT s UNIQUE (time) */ y */ b`)).toBe(`a   b`);
    expect(blankLiterals(`a -- CONSTRAINT s UNIQUE (time)\nb`)).toBe(`a  \nb`);
  });

  it('keeps comment markers inside literals and identifiers as data', () => {
    const out = blankLiterals(`'--' "a/*b" '/*' "c--d" x`);
    expect(out).toMatch(/^'' "a..b" '' "c..d" x$/);
    expect(out).not.toMatch(/--|\/\*/);
  });

  it('keeps quoted identifiers whole, with no punctuation a matcher could read as syntax', () => {
    const out = blankLiterals(`"col'name" text, "CONSTRAINT s UNIQUE (time)" int, "a""b" x`);
    expect(out.startsWith('"col')).toBe(true);
    expect(out).not.toMatch(/'|\(|\)|UNIQUE \(/);
    expect(out).toContain('"a""b" x');
    expect(out.length).toBe(`"col'name" text, "CONSTRAINT s UNIQUE (time)" int, "a""b" x`.length);
  });

  it('leaves DDL without literals unchanged', () => {
    const sql = `ALTER TABLE "public"."readings" RENAME TO "measurements"`;
    expect(blankLiterals(sql)).toBe(sql);
  });
});
