/**
 * The one place the migration composer reads SQL text: identifiers, object names, the statement
 * heads its guards recognise, index column lists, and the literal/comment blanking that runs first.
 *
 * Before this module the same grammar was written out at each call site — the quoted-identifier
 * pattern about two dozen times, three `RENAME TO` grammars, four ways to qualify a name, two copies
 * of the catalog-name split, and two index column-list parsers that disagreed about `NULLS`. Parsers
 * that disagree are how a guard reads a statement differently from the code it guards (#310).
 * Everything here is pure: no connection, no TypeORM.
 */
import {
  TimescaleError,
  TimescaleErrorCode,
  firstLoneSurrogate,
} from '@blueprime/timescaledb-core';

/** A possibly schema-qualified object name. */
export interface QualifiedName {
  readonly schema?: string;
  readonly name: string;
}

// ---------------------------------------------------------------------------------------------
// Identifier patterns (regex SOURCE strings, to be embedded in larger patterns)
// ---------------------------------------------------------------------------------------------

/**
 * A double-quoted identifier, understanding Postgres's doubled-quote escape: `"a""b"` is ONE
 * identifier (`a"b`), not `"a"` followed by junk.
 */
export const QUOTED = String.raw`"(?:[^"]|"")*"`;

/** One unquoted component of a dotted name. Stops at whitespace, `(`, `;`, `,`, `.` and `"`. */
const BARE_PART = String.raw`[^\s(;,."]+`;

/**
 * An UNQUALIFIED name — an index, constraint or column name, or a rename's destination.
 *
 * The bare form keeps `.`: Postgres rejects a qualified name in these positions, and reading
 * `s.idx` whole (then taking its last part) is what every caller did before this module existed.
 */
export const NAME = String.raw`${QUOTED}|[^\s(;,]+`;

/**
 * A possibly schema-qualified object name: dot-separated parts, each quoted or bare, in any mix.
 *
 * Part by part rather than "all quoted, or one bare token". The old form matched only the leading
 * `"s"` of the mixed `"s".t` when nothing after it forced the regex engine to backtrack — `TABLE_HEAD`
 * and the filter's statement recogniser read `ALTER TABLE "s".t ...` as a table named `s` (#310).
 * TypeORM quotes every part, so no generated statement was affected; a hand-edited one could be.
 */
export const QUALIFIED = String.raw`(?:${QUOTED}|${BARE_PART})(?:\.(?:${QUOTED}|${BARE_PART}))*`;

// ---------------------------------------------------------------------------------------------
// Statement grammars
// ---------------------------------------------------------------------------------------------

/**
 * The `ON [ONLY] table [USING method] [(cols)] rest` tail of a `CREATE INDEX`.
 *
 * `cols` deliberately refuses nested parentheses: an expression index such as `(lower(name))`
 * yields no column list, and callers treat "unread" as "cannot prove", never as a match.
 */
const INDEX_TAIL =
  String.raw`\s*ON\s+(?:ONLY\s+)?(?<table>${QUALIFIED})(?:\s+USING\s+(?<using>\w+))?` +
  String.raw`\s*(?:\((?<cols>[^()]*)\))?(?<rest>[\s\S]*)$`;

/**
 * `CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] name ON [ONLY] table [USING m] (cols) ...`.
 *
 * Groups: `unique` (present when UNIQUE), `name`, `table`, `using`, `cols`, `rest`.
 */
export const CREATE_INDEX = new RegExp(
  String.raw`^\s*CREATE\s+(?<unique>UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?` +
    String.raw`(?<name>${QUALIFIED})\s` +
    INDEX_TAIL,
  'i',
);

/**
 * {@link CREATE_INDEX}'s tail alone, for text AFTER the index name was consumed by another matcher.
 * Anchored at the start of that remainder, so an `ON` inside a quoted index name is never read as
 * the table clause.
 */
export const CREATE_INDEX_TAIL = new RegExp(String.raw`^` + INDEX_TAIL, 'i');

/**
 * `ALTER INDEX|TABLE|[MATERIALIZED] VIEW [IF EXISTS] [ONLY] from RENAME TO to` — the one rename
 * grammar. Groups: `kind`, `from`, `to`.
 *
 * Anchored to the head of the statement: a free `RENAME TO` scan also matches inside literals and
 * comments. Replaces three grammars that disagreed: the composer's accepted neither `IF EXISTS` nor
 * other object kinds, the guard's accepted `IF EXISTS` and `ONLY` together, and the filter's accepted
 * one or the other but not both — though `ALTER TABLE IF EXISTS ONLY t RENAME TO u` is valid SQL.
 * Callers that care about the kind check the `kind` group.
 */
export const RENAME_TO = new RegExp(
  String.raw`^\s*ALTER\s+(?<kind>INDEX|TABLE|(?:MATERIALIZED\s+)?VIEW)\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?` +
    String.raw`(?<from>${QUALIFIED})\s+RENAME\s+TO\s+(?<to>${NAME})`,
  'i',
);

/** Whether a {@link RENAME_TO} match renames a table (not an index or view). */
export function renamesTable(m: RegExpExecArray | null): boolean {
  return m?.groups?.['kind']?.toUpperCase() === 'TABLE';
}

/** The table an `ALTER TABLE` or `CREATE [UNLOGGED] TABLE [IF NOT EXISTS]` statement acts on. */
export const TABLE_HEAD = new RegExp(
  String.raw`^\s*(?:ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?|CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?)` +
    String.raw`(?<table>${QUALIFIED})`,
  'i',
);

/** `ALTER TABLE [ONLY] table DROP CONSTRAINT [IF EXISTS] name`. */
export const DROP_CONSTRAINT = new RegExp(
  String.raw`^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?<table>${QUALIFIED})\s+DROP\s+CONSTRAINT\s+` +
    String.raw`(?:IF\s+EXISTS\s+)?(?<name>${NAME})`,
  'i',
);

/** Every `CONSTRAINT name UNIQUE|PRIMARY KEY (cols)` in a statement: each creates index `name`. */
export const KEY_CONSTRAINT = new RegExp(
  String.raw`\bCONSTRAINT\s+(?<name>${NAME})\s+(?:UNIQUE|PRIMARY\s+KEY)\s*\((?<cols>[^()]*)\)`,
  'gi',
);

/** `CONSTRAINT name EXCLUDE [USING method] (elements)`; `body` absent when it nests parentheses. */
export const EXCLUDE_CONSTRAINT = new RegExp(
  String.raw`\bCONSTRAINT\s+(?<name>${NAME})\s+EXCLUDE\b(?:\s+USING\s+\w+)?\s*(?:\((?<body>[^()]*)\)(?!\s*\())?`,
  'gi',
);

/**
 * A named constraint that is backed by an index of the same name: UNIQUE, PRIMARY KEY, EXCLUDE.
 * CHECK and FOREIGN KEY constraints create no index, so their names cannot collide with one.
 */
export const INDEX_BACKED_CONSTRAINT = new RegExp(
  String.raw`\bCONSTRAINT\s+(?<name>${NAME})\s+(?:UNIQUE|PRIMARY\s+KEY|EXCLUDE)\b`,
  'gi',
);

/** `CREATE [OR REPLACE] [MATERIALIZED] VIEW name` or `DROP [MATERIALIZED] VIEW [IF EXISTS] name`. */
export const VIEW_HEAD = new RegExp(
  String.raw`^\s*(?:CREATE\s+(?:OR\s+REPLACE\s+)?|(?<drop>DROP)\s+)(?:MATERIALIZED\s+)?VIEW\s+` +
    String.raw`(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?<name>${QUALIFIED})`,
  'i',
);

/** `DROP COLUMN [IF EXISTS] column` (one per clause of an ALTER TABLE). */
export const DROP_COLUMN = new RegExp(
  String.raw`\bDROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?(?<column>${NAME})`,
  'gi',
);

/** `ALTER [COLUMN] column DROP NOT NULL`. */
export const DROP_NOT_NULL = new RegExp(
  String.raw`\bALTER\s+(?:COLUMN\s+)?(?<column>${NAME})\s+DROP\s+NOT\s+NULL\b`,
  'gi',
);

/** `ALTER TABLE [ONLY] table RENAME [COLUMN] from TO to` — the whole statement. */
export const RENAME_COLUMN = new RegExp(
  String.raw`^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?<table>${QUALIFIED})\s+RENAME\s+(?:COLUMN\s+)?` +
    String.raw`(?<from>${NAME})\s+TO\s+(?<to>${NAME})\s*;?\s*$`,
  'i',
);

/** `DROP INDEX [CONCURRENTLY] [IF EXISTS] name`. */
export const DROP_INDEX = new RegExp(
  String.raw`^\s*DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(?<name>${QUALIFIED})`,
  'i',
);

// ---------------------------------------------------------------------------------------------
// Index column lists
// ---------------------------------------------------------------------------------------------

/** One element of an index (or `UNIQUE` / `PRIMARY KEY`) column list. */
export interface IndexElement {
  /** The element text as written, trimmed. */
  readonly raw: string;
  /**
   * The column it names, resolved with the caller's identifier parser; `undefined` for anything
   * that is not a plain column with an optional ordering — an expression, an operator class, a
   * `COLLATE` clause. Callers treat `undefined` as "cannot prove", never as a match.
   */
  readonly column: string | undefined;
  /** `ASC` or `DESC` when written explicitly. */
  readonly direction?: 'ASC' | 'DESC';
  /** `FIRST` or `LAST` when a `NULLS` clause is written. */
  readonly nulls?: 'FIRST' | 'LAST';
}

const ELEMENT = new RegExp(
  String.raw`^(?<ident>${QUOTED}|[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*)` +
    String.raw`(?:\s+(?<dir>ASC|DESC))?(?:\s+NULLS\s+(?<nulls>FIRST|LAST))?$`,
  'i',
);

/**
 * Parse an index column list (the text between the parentheses) into its elements.
 *
 * One parser for every caller. Two copies used to disagree: one stripped `ASC|DESC` and everything
 * after it, the other also `NULLS`, so `"time" NULLS FIRST` was the time column to one guard and an
 * unknown name to the other (#310). A `NULLS` or direction clause does not change which column an
 * element names — callers that must refuse an ordering (the filter proving an index IS the auto
 * index) read `direction` / `nulls` themselves.
 *
 * `resolve` turns the identifier text into a column name ({@link parseQualified} by default; the
 * composer passes its blank-aware variant).
 */
export function parseIndexElements(
  cols: string,
  resolve: (ident: string) => string = (ident) => parseQualified(ident).name,
): IndexElement[] {
  return cols.split(',').map((part) => {
    const raw = part.trim();
    const m = ELEMENT.exec(raw);
    if (m === null) return { raw, column: undefined };
    const g = m.groups!;
    return {
      raw,
      column: resolve(g['ident']!),
      ...(g['dir'] !== undefined && { direction: g['dir'].toUpperCase() as 'ASC' | 'DESC' }),
      ...(g['nulls'] !== undefined && { nulls: g['nulls'].toUpperCase() as 'FIRST' | 'LAST' }),
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------

/**
 * Parse a possibly-qualified identifier the way Postgres reads one.
 *
 * Quoted parts keep their case and may contain dots or doubled quotes (`"a""b"` is the single
 * identifier `a"b`); unquoted parts fold to lower case. A naive `split('.')` gets all three wrong,
 * and each mistake resolves to no owned object — which falls through to `keep`, the destructive
 * direction for the filter.
 */
export function parseQualified(raw: string, options: { dropLast?: number } = {}): QualifiedName {
  const parts: string[] = [];
  let i = 0;

  while (i < raw.length) {
    if (raw[i] === '"') {
      let out = '';
      let j = i + 1;
      while (j < raw.length) {
        if (raw[j] === '"') {
          if (raw[j + 1] !== '"') break;
          out += '"';
          j += 2;
          continue;
        }
        out += raw[j];
        j++;
      }
      parts.push(out);
      i = j + 1; // past the closing quote
      if (raw[i] === '.') i++;
    } else {
      let j = i;
      while (j < raw.length && raw[j] !== '.') j++;
      parts.push(raw.slice(i, j).toLowerCase());
      i = j + 1;
    }
  }

  const kept = options.dropLast === undefined ? parts : parts.slice(0, -options.dropLast);
  const name = kept[kept.length - 1] ?? '';
  const schema = kept.length > 1 ? kept[kept.length - 2] : undefined;
  return schema !== undefined ? { schema, name } : { name };
}

/**
 * Split a name that came from the CATALOG rather than from SQL text (`SchemaStateIR` keys).
 *
 * `public.Readings` there means a table genuinely named `Readings`, not an unquoted token to be
 * case-folded, so this splits on the LAST dot, strips surrounding quotes defensively, and preserves
 * case exactly. Replaces two identical copies (`parseCatalogName`, `splitCatalog`).
 */
export function splitCatalogKey(raw: string): QualifiedName {
  const unquote = (s: string): string => s.replace(/^"(.*)"$/s, '$1');
  const dot = raw.lastIndexOf('.');
  if (dot === -1) return { name: unquote(raw) };
  return { schema: unquote(raw.slice(0, dot)), name: unquote(raw.slice(dot + 1)) };
}

/** `{ schema, name }` → the `schema.name` key every comparison in the composer uses. */
export function qualifiedKey(n: QualifiedName, defaultSchema: string): string {
  return `${n.schema ?? defaultSchema}.${n.name}`;
}

/** Schema part of a `schema.name` key (everything before the last dot). */
export function keySchema(key: string): string {
  return key.slice(0, key.lastIndexOf('.'));
}

/** Name part of a `schema.name` key (everything after the last dot). */
export function keyName(key: string): string {
  return key.slice(key.lastIndexOf('.') + 1);
}

// ---------------------------------------------------------------------------------------------
// Literal and comment blanking
// ---------------------------------------------------------------------------------------------

/** Postgres identifier characters (scan.l `ident_start` / `ident_cont`); bytes >= 0x80 count. */
const isIdentStart = (c: string | undefined): boolean =>
  c !== undefined && (/[A-Za-z_]/.test(c) || c.charCodeAt(0) > 0x7f);
const isIdentCont = (c: string | undefined): boolean =>
  isIdentStart(c) || (c !== undefined && /[0-9$]/.test(c));

/** First private-use code unit {@link blankLiterals} shifts identifier punctuation into. */
const SHIFT = 0xe000;

/**
 * The statement with every string literal blanked (`''`) and every comment replaced by a space,
 * so that the SQL matchers above never read a default, CHECK text or comment as DDL.
 *
 * Follows the Postgres lexer, as core's `sql-lex.ts` does: quoted identifiers are kept whole (they
 * may contain quotes or comment markers); E'...' strings honour backslash escapes, standard strings
 * only double their quotes; `$tag$...$tag$` runs to its own closing tag (Unicode tags included);
 * `--` comments end at a line feed OR a carriage return; block comments nest. An unterminated literal
 * or comment runs to the end.
 *
 * Punctuation inside a quoted identifier is shifted into the private-use area, so no matcher reads
 * `"CONSTRAINT x UNIQUE (time)"` or `"value (raw)"` as syntax; {@link unshift} reverses it.
 *
 * Text that is not well-formed UTF-16 is refused, as `findUnquotedToken` refuses it: a lone
 * surrogate becomes U+FFFD when the SQL is encoded for the wire, so two dollar-quote tags this scan
 * sees as DIFFERENT can be the SAME tag to the server, and the blanking would describe a statement
 * the server never receives (#300, #310).
 */
export function blankLiterals(sql: string): string {
  const malformed = firstLoneSurrogate(sql);
  if (malformed !== -1) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `A migration statement is not well-formed UTF-16 (a lone surrogate at index ${malformed}), ` +
        `so it cannot be read reliably. Check the entity and column names it was generated from.`,
      { index: malformed },
    );
  }
  let out = '';
  let i = 0;
  const n = sql.length;
  const skipQuoted = (from: number, quote: string, backslash: boolean): number => {
    let j = from;
    while (j < n) {
      const c = sql[j]!;
      if (backslash && c === '\\') j += 2;
      else if (c === quote && sql[j + 1] === quote) j += 2;
      else if (c === quote) return j + 1;
      else j++;
    }
    return n;
  };
  const lineEnd = (from: number): number => {
    for (let j = from; j < n; j++) if (sql[j] === '\n' || sql[j] === '\r') return j;
    return -1;
  };
  while (i < n) {
    const c = sql[i]!;
    const afterIdent = i > 0 && isIdentCont(sql[i - 1]);
    if (c === '"') {
      const end = skipQuoted(i + 1, '"', false);
      out += sql
        .slice(i, end)
        .replace(/(?<=.)[^A-Za-z0-9_"\u0080-\uffff](?=[\s\S])/g, (ch) =>
          String.fromCharCode(SHIFT + ch.charCodeAt(0)),
        );
      i = end;
    } else if (c === '-' && sql[i + 1] === '-') {
      const eol = lineEnd(i);
      out += ' ';
      i = eol < 0 ? n : eol;
    } else if (c === '/' && sql[i + 1] === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql.startsWith('/*', j)) {
          depth++;
          j += 2;
        } else if (sql.startsWith('*/', j)) {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      out += ' ';
      i = j;
    } else if (c === '$' && !afterIdent && (sql[i + 1] === '$' || isIdentStart(sql[i + 1]))) {
      let j = i + 1;
      while (j < n && sql[j] !== '$' && isIdentCont(sql[j])) j++;
      if (sql[j] !== '$') {
        out += c; // not a dollar quote, e.g. a positional parameter
        i++;
        continue;
      }
      const tag = sql.slice(i, j + 1);
      const close = sql.indexOf(tag, j + 1);
      out += "''";
      i = close < 0 ? n : close + tag.length;
    } else if ((c === 'e' || c === 'E') && sql[i + 1] === "'" && !afterIdent) {
      out += "''";
      i = skipQuoted(i + 2, "'", true);
    } else if (c === "'") {
      out += "''";
      i = skipQuoted(i + 1, "'", false);
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Undo {@link blankLiterals}' shift of punctuation inside quoted identifiers. */
export function unshift(text: string): string {
  return text.replace(/[\ue000-\ue07f]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - SHIFT));
}

/** {@link parseQualified} over text that may have passed through {@link blankLiterals}. */
export function parseBlankedQualified(raw: string, options?: { dropLast?: number }): QualifiedName {
  const q = parseQualified(raw, options);
  return q.schema === undefined
    ? { name: unshift(q.name) }
    : { schema: unshift(q.schema), name: unshift(q.name) };
}

/**
 * The column each element of an index or key column list (as left by {@link blankLiterals}) names,
 * or `undefined` for an element that is not a plain column — an expression, an operator class,
 * `COLLATE`. Never the element's raw text: a quoted column may legally be named `x INT8_OPS`, so raw
 * text could match a real column and certify an element it never read (Codex review, #310).
 */
export function indexColumnNames(cols: string | undefined): (string | undefined)[] | undefined {
  if (cols === undefined) return undefined;
  return parseIndexElements(cols, (ident) => parseBlankedQualified(ident).name).map(
    (e) => e.column,
  );
}

/**
 * Whether a column list is exactly `column`, in any direction and `NULLS` ordering.
 *
 * Measured on TimescaleDB 2.18.0-pg16 and 2.29.1-pg17: an existing index on `(time NULLS FIRST)`,
 * `(time DESC NULLS LAST)` or `(time ASC)` each stops `create_hypertable()` from adding its own
 * `<table>_time_idx`, exactly as `(time)` does. The composer's catalog checks already counted them
 * (`indnkeyatts = 1`); its two SQL-text checks stripped `ASC|DESC` but not a lone `NULLS` clause and
 * disagreed (#310).
 */
export function isSingleColumnIndex(cols: string | undefined, column: string): boolean {
  const list = indexColumnNames(cols);
  return list?.length === 1 && list[0] === column;
}
