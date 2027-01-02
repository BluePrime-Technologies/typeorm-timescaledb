/**
 * The one place this library decides whether a piece of SQL text is "in a literal or comment".
 *
 * There were two implementations of this walk, and that is the bug this module exists to prevent.
 * `classifyDefinitionBody` had a carefully-built scanner — single-quoted literals with `''`
 * escapes, double-quoted identifiers with `""` escapes, both comment forms, dollar quotes with the
 * correct unquoted-identifier tag rule — arrived at by fixing three separate smuggling bugs. Then
 * `assertSafeFragment` (now `assertSingleStatementFragment`) was added later and tested the raw
 * text with a bare three-alternative regex over semicolon and both comment openers — the naive form whose wrongness the other scanner's own
 * docstring already spells out: `string_agg(x, ';')` and
 * `string_agg(message, '--')` are legal SQL, and rejecting them refuses valid input while claiming
 * a reason that is false.
 *
 * `config.ts` names this failure mode exactly, about a different pair of parsers: "two parsers
 * disagreeing about what a token IS, which is the classic bug in this shape. Sharing the tables
 * means they cannot drift apart rather than merely happening to agree today." Same fix here — one
 * walk, two callers, no second opinion to keep in sync.
 */

/** Where the first requested token appears outside any literal or comment, if it does at all. */
export type LexResult =
  | { readonly kind: 'found'; readonly token: string; readonly index: number }
  /**
   * The text ends inside an unterminated string literal, quoted identifier, block comment or
   * dollar-quoted block, so anything a caller appends lands INSIDE it. An unterminated LINE comment
   * is deliberately not this: a caller that appends after a newline clears it, which is why
   * `createContinuousAggregateRawSQL` appends `\nWITH NO DATA;` rather than ` WITH NO DATA;`.
   */
  | { readonly kind: 'unterminated' }
  /**
   * The text is not well-formed UTF-16: it holds a lone surrogate at `index`. Nothing about it is
   * scanned. JavaScript compares a lone surrogate as itself, but encoding the string as UTF-8 for
   * the wire replaces it with U+FFFD, so two dollar-quote tags this scan sees as DIFFERENT can be
   * the SAME tag to the server — `$\uFFFD$ … $\uD800$ ; DROP … $\uFFFD$` closes early on the wire
   * and exposes the separator. The scan cannot model a transformation that happens after it.
   */
  | { readonly kind: 'malformed'; readonly index: number }
  | { readonly kind: 'clean' };

/**
 * Find the first of `tokens` that appears in `text` at top level — not inside a string literal,
 * quoted identifier, or comment.
 *
 * `tokens` are matched BEFORE the skip states, so a caller can ask about the comment OPENERS
 * themselves (an expression fragment must reject a comment that would swallow the rest of the
 * generated expression) while another caller treats those as regions to skip (a view body may
 * legally contain comments). That ordering is the whole reason one walk can serve both.
 */
/**
 * True if the quote at `quoteIndex` opens an E-prefixed escape string (`E'…'`), where a backslash
 * escapes the following character.
 *
 * The character before the quote must be `E`/`e` AND must itself not be part of a longer word —
 * otherwise a column called `value` followed by a literal (`value'x'`, or any identifier ending in
 * `e`) would be misread as an escape string, and a backslash inside it would then be treated as an
 * escape rather than the ordinary character it is.
 */
function isEscapeStringPrefix(text: string, quoteIndex: number): boolean {
  const prev = text[quoteIndex - 1];
  if (prev !== 'E' && prev !== 'e') return false;
  return !isIdentifierChar(text[quoteIndex - 2]);
}

/**
 * Index of the first line-feed or carriage-return at or after `from`, or `-1`.
 *
 * Both, because PostgreSQL ends a `--` comment at either — see the note at the line-comment state.
 * Landing on the `\r` of a CRLF pair is harmless: the scan resumes on the `\n`, which is ordinary
 * whitespace at top level.
 */
function indexOfLineEnd(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return i;
  }
  return -1;
}

/**
 * True if `ch` can appear inside a PostgreSQL identifier. `$` is included: it is legal in an
 * identifier everywhere except the first position, which is exactly why a `$` following one does not
 * open a dollar-quoted string.
 *
 * `undefined` (start of input) is not an identifier character, so a construct at position 0 is
 * treated as opening one.
 */
function isIdentifierChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  // Non-ASCII counts. PostgreSQL allows non-ASCII letters in an UNQUOTED identifier, and an
  // ASCII-only test was a bypass: `SELECT 1 AS α$t$ ; $t$` produces the same "unterminated
  // dollar-quoted string" error against the SECOND `$t$` as its ASCII twin (measured on 17), so `α`
  // is an identifier character and the `;` is a real separator — but the scan saw `α` as a
  // non-identifier, opened a `$t$…$t$` block, and swallowed the separator.
  //
  // Treating every byte >= 0x80 as an identifier character is the CONSERVATIVE side of the
  // remaining ambiguity: it can only make the scan open FEWER dollar quotes and classify FEWER
  // E-strings, i.e. stay at top level more often, which refuses valid SQL rather than hiding a
  // separator. Getting the exact set right would mean encoding-aware character classification.
  return /[A-Za-z0-9_$]/.test(ch) || (ch.codePointAt(0) ?? 0) >= 0x80;
}

/** Index of the first lone (unpaired) UTF-16 surrogate in `text`, or -1 when it is well formed. */
export function firstLoneSurrogate(text: string): number {
  // String.prototype.isWellFormed() would answer yes/no, but it is ES2024 and the index makes the
  // refusal actionable. Supplementary-plane characters (a high surrogate followed by a low one)
  // are well formed and pass.
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return i;
    }
    if (c >= 0xdc00 && c <= 0xdfff) return i;
  }
  return -1;
}

export function findUnquotedToken(text: string, tokens: readonly string[]): LexResult {
  // Refused before either scan: a lone surrogate becomes U+FFFD when the SQL is encoded as UTF-8,
  // AFTER this function has decided what is quoted, so its verdict would describe text the server
  // never receives (Codex review, #300). Checked first because it overrides any other answer.
  const malformed = firstLoneSurrogate(text);
  if (malformed !== -1) return { kind: 'malformed', index: malformed };
  // Scanned under BOTH settings of `standard_conforming_strings`, and the more alarming answer wins.
  //
  // This library cannot see the server's setting (it is a pure function, no connection), and the
  // two settings disagree about exactly one thing: whether a backslash escapes the next character
  // inside a PLAIN (non-E) literal. Assuming `on` alone was not safe in either direction it claimed:
  // with the setting `off`, `'a\'';DROP TABLE x;--'` is the literal `a'` followed by a REAL `;` and
  // a DROP, while the `on` scan reads two harmless literals and calls it clean. So: a token found
  // under either reading is found; otherwise text unterminated under either reading is
  // unterminated. Valid input is refused only when it puts a backslash before a quote in a plain
  // literal — the one construct whose meaning depends on a setting nobody here can observe.
  const on = scan(text, tokens, false);
  const off = scan(text, tokens, true);
  if (on.kind === 'found' && off.kind === 'found') return on.index <= off.index ? on : off;
  if (on.kind === 'found') return on;
  if (off.kind === 'found') return off;
  if (on.kind === 'unterminated' || off.kind === 'unterminated') return { kind: 'unterminated' };
  return { kind: 'clean' };
}

/**
 * One pass of the walk. `plainBackslashEscapes` is `standard_conforming_strings = off`: a backslash
 * escapes the next character in a plain literal as well as in an E-string.
 */
function scan(text: string, tokens: readonly string[], plainBackslashEscapes: boolean): LexResult {
  let i = 0;
  // The literal just closed, while only whitespace and `--` comments follow it: PostgreSQL CONTINUES
  // a string across a newline (`'a'<newline>'b'` is `'ab'`) and the continuation keeps the escape
  // mode of the literal it continues — scan.l's `quotecontinue`, which restores the prior string
  // state. Measured on PG16 with standard_conforming_strings ON:
  //   SELECT E'x'<newline>'a\'' || 'b\'; SELECT 'INJECTED'; --'
  // runs the second SELECT: the continuation `'a\''` is read as an E-string (`a'`), the plain
  // `'b\'` closes at its second quote, and the `;` is real. Reading every quote's mode from its
  // own prefix scanned that clean under BOTH settings (#300).
  let cont: { escape: boolean; newline: boolean } | undefined;
  while (i < text.length) {
    // Caller's tokens win over the skip states — see the note above.
    for (const token of tokens) {
      if (text.startsWith(token, i)) return { kind: 'found', token, index: i };
    }

    const ch = text[i]!;

    // Whitespace keeps a pending continuation alive; a newline arms it (`whitespace_with_newline`).
    // \v counts: it is whitespace to PostgreSQL 16+, and an error to older servers.
    if (' \t\n\r\f\v'.includes(ch)) {
      if (cont !== undefined && (ch === '\n' || ch === '\r')) cont.newline = true;
      i++;
      continue;
    }
    // Anything but a quote or a `--` comment ends the chance of a continuation.
    if (ch !== "'" && !(ch === '-' && text[i + 1] === '-')) cont = undefined;

    // Single-quoted literal. A quote is escaped by doubling (`''`) and, in an E-prefixed escape
    // string, ALSO by a backslash. Measured on PostgreSQL 17: `SELECT E'foo\'--bar'` is the single
    // string `foo'--bar`. Without the backslash rule the scan closed the literal at that inner
    // quote, saw the following `--` at top level, and refused a legal fragment.
    //
    // In a PLAIN literal a backslash is an ordinary character when `standard_conforming_strings`
    // is `on` (the default since 9.1) and an escape when it is `off`. This pass takes the reading
    // it was told to; {@link findUnquotedToken} runs both and keeps the more alarming result, so no
    // assumption about the server's setting is needed.
    if (ch === "'") {
      const escapeString =
        cont?.newline === true
          ? cont.escape
          : plainBackslashEscapes || isEscapeStringPrefix(text, i);
      i++;
      let closed = false;
      while (i < text.length) {
        if (escapeString && text[i] === '\\') {
          i += 2; // the backslash and whatever it escapes, quote included
          continue;
        }
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return { kind: 'unterminated' };
      cont = { escape: escapeString, newline: false };
      continue;
    }

    // Double-quoted IDENTIFIER, its own state, `""` escaping an embedded quote. Omitting this
    // desynchronised the scanner on a legal identifier containing a single quote: in
    // `SELECT "a'b" FROM t; DROP TABLE victim; SELECT "c'd" FROM u` it entered "string literal" at
    // the quote inside "a'b", stayed there past both real separators, and left at the one inside
    // "c'd" — so the text scanned clean and the DROP TABLE was emitted verbatim. Reachable, because
    // `pull` feeds `pg_get_viewdef` output straight back in.
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < text.length) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return { kind: 'unterminated' };
      continue;
    }

    // Line comment. Ends at a CARRIAGE RETURN as well as a line feed: measured on 17,
    // `SELECT 'first' -- comment\r; SELECT 'SECOND_RAN'` runs BOTH statements, so a bare CR
    // terminates the comment and the `;` after it is a real separator. Searching only for `\n`
    // treated the rest of the input as commented out and hid that separator — the same bypass
    // shape as the dollar-tag case, one lexer state over. (CRLF was always fine; it contains a
    // `\n`. It is the classic-Mac lone CR that was not.)
    //
    // Running to end-of-input is clean, not unterminated — see {@link LexResult}.
    if (ch === '-' && text[i + 1] === '-') {
      const nl = indexOfLineEnd(text, i);
      if (nl === -1) return { kind: 'clean' };
      if (cont !== undefined) cont.newline = true; // the comment's line end is the newline
      i = nl + 1;
      continue;
    }

    // Block comment. PostgreSQL NESTS these, unlike C — measured on 17:
    // `SELECT /* a /* b */ still_comment */ 42` returns 42, and
    // `SELECT 1 /* a /* b */ ; */ + 1` returns 2, so the `;` inside is inert.
    //
    // Stopping at the first `*/` therefore left the scan at top level while the server was still
    // inside the comment, which reported an inert `;` as a real separator and refused a legal view
    // body. Depth-tracked instead.
    if (ch === '/' && text[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < text.length && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') {
          depth++;
          i += 2;
          continue;
        }
        if (text[i] === '*' && text[i + 1] === '/') {
          depth--;
          i += 2;
          continue;
        }
        i++;
      }
      if (depth > 0) return { kind: 'unterminated' };
      continue;
    }

    // A dollar-quote tag OPENS a quoted block only when the `$` does not continue an identifier.
    // `$` is legal inside a PostgreSQL identifier (just not first), so in `x$t$ ; $t$` the server
    // lexes `x$t$` as the identifier `x$t$` — measured on 17, which reports "unterminated
    // dollar-quoted string" against the SECOND `$t$`, proving the `;` between them was read as a
    // real separator. Without this check the scan treated `$t$ … $t$` as a quoted block and called
    // that input clean, staying "inside a quote" while the server was at top level. That is the
    // dangerous direction: it would pass a statement separator, and a DROP after it, as inert.
    //
    // Third instance of this same family, after the digit-leading tag and the quoted-identifier
    // desync — every one of them a state the scan entered when PostgreSQL did not.
    if (ch === '$' && !isIdentifierChar(text[i - 1])) {
      // The tag itself follows UNQUOTED-IDENTIFIER rules, so it cannot begin with a digit: `$$` and
      // `$tag$` are the only legal forms. Allowing a leading digit treated `$1$ … $1$` as a quoted
      // block and skipped a separator inside it that PostgreSQL reads as real.
      //
      // NON-ASCII counts, as it does for identifiers (see isIdentifierChar): PostgreSQL's scanner
      // defines `dolq_start` as `[A-Za-z\200-\377_]`, so `$é$` is a tag — measured on PG16,
      // `SELECT $_é9$a;b$_é9$` returns `a;b`. An ASCII-only pattern missed the tag, fell through to
      // the next `'`, and hid a real separator: `$é$'$é$; DROP …` scanned clean (#300).
      const tag = /^\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z_0-9\u0080-\uFFFF]*)?\$/.exec(
        text.slice(i),
      )?.[0];
      if (tag !== undefined) {
        const end = text.indexOf(tag, i + tag.length);
        if (end === -1) return { kind: 'unterminated' };
        i = end + tag.length;
        continue;
      }
    }

    i++;
  }
  return { kind: 'clean' };
}
