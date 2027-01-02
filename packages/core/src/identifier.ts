import { TimescaleError, TimescaleErrorCode } from './errors.js';
import { findUnquotedToken } from './sql-lex.js';

/** PostgreSQL identifiers are limited to 63 bytes (NAMEDATALEN - 1). */
const MAX_IDENTIFIER_BYTES = 63;

/** Conservative unquoted-identifier shape: letter/underscore, then word chars or `$`. */
const SAFE_UNQUOTED = /^[A-Za-z_][A-Za-z0-9_$]*$/;

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** True if the string contains any ASCII control character (0x00–0x1F) or DEL (0x7F). */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertString(value: string, role: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TimescaleError(
      TimescaleErrorCode.UNSAFE_IDENTIFIER,
      `${role} must be a non-empty string`,
      { role },
    );
  }
  if (hasControlChar(value)) {
    throw new TimescaleError(
      TimescaleErrorCode.UNSAFE_IDENTIFIER,
      `${role} must not contain control characters or null bytes`,
      { role },
    );
  }
  if (byteLength(value) > MAX_IDENTIFIER_BYTES) {
    throw new TimescaleError(
      TimescaleErrorCode.UNSAFE_IDENTIFIER,
      `${role} exceeds PostgreSQL's ${MAX_IDENTIFIER_BYTES}-byte identifier limit`,
      { role, identifier: value },
    );
  }
}

/**
 * Throws if `identifier` is not a safe, conservative SQL identifier.
 *
 * This is the anti-injection boundary: dynamic table/column names CANNOT be
 * passed as bound parameters, so every identifier that reaches SQL must pass
 * through here (or {@link quoteIdent}) — never string concatenation of raw input.
 */
export function assertSafeIdentifier(identifier: string, role = 'identifier'): string {
  assertString(identifier, role);
  if (!SAFE_UNQUOTED.test(identifier)) {
    throw new TimescaleError(
      TimescaleErrorCode.UNSAFE_IDENTIFIER,
      `${role} "${identifier}" is not a safe identifier (allowed: letters, digits, underscore, $; must not start with a digit)`,
      { role, identifier },
    );
  }
  return identifier;
}

/**
 * Returns a safely double-quoted identifier, equivalent to PostgreSQL's
 * `quote_ident()` / `format('%I', ...)`. Embedded double-quotes are doubled.
 * Rejects control characters and over-length identifiers.
 *
 * ⚠️ This only QUOTES — it does NOT enforce the conservative allow-list. Quoting
 * neutralizes injection, but a string like `id, (SELECT …)` becomes a single
 * (bizarre) quoted identifier rather than being rejected. For any **untrusted /
 * user-supplied** identifier use {@link safeIdent}; reserve `quoteIdent` for
 * identifiers you already trust but that need quoting (mixed case, reserved words).
 */
export function quoteIdent(identifier: string, role = 'identifier'): string {
  assertString(identifier, role);
  return `"${identifier.replace(/"/g, '""')}"`;
}

/**
 * Quotes a possibly-qualified identifier (`schema.table`) part-by-part.
 * Each part is validated/quoted independently so a dot inside a part cannot
 * smuggle extra qualification. Rejects 3+ parts: no PostgreSQL object in this
 * library is more qualified than `schema.table`, so `a.b.c` is a malformed input,
 * not a valid identifier (mirrors the cap in `parseTable`).
 */
export function quoteQualified(qualified: string, role = 'identifier'): string {
  const parts = qualified.split('.');
  if (parts.length > 2) {
    throw new TimescaleError(
      TimescaleErrorCode.UNSAFE_IDENTIFIER,
      `${role} must be "name" or "schema.name", got: ${qualified}`,
      { role, identifier: qualified },
    );
  }
  return parts.map((part) => quoteIdent(part, role)).join('.');
}

/**
 * The safe-by-default primitive for an **untrusted / user-supplied** dynamic
 * identifier (table, column, or scope name): validate against the conservative
 * allow-list ({@link assertSafeIdentifier}) AND quote the result.
 *
 * Dynamic identifiers cannot be bound SQL parameters, so every user-supplied
 * identifier that reaches SQL must pass through here — never `quoteIdent` alone
 * (which quotes but does not allow-list) and never string concatenation.
 *
 * @throws {TimescaleError} `TSDB_UNSAFE_IDENTIFIER` if the identifier is not allow-listed.
 */
export function safeIdent(identifier: string, role = 'identifier'): string {
  return quoteIdent(assertSafeIdentifier(identifier, role), role);
}

/**
 * Tokens that must not appear at TOP LEVEL in an expression fragment: a statement separator, and
 * both comment openers. Order is not significant — the lexer tests every token at each position.
 */
const DANGEROUS_FRAGMENT_TOKENS = [';', '--', '/*'] as const;

/**
 * Refuses an expression fragment that could break out of the single statement it is composed into.
 * It is a statement-stacking and comment-swallowing guard, NOT a sanitizer: a fragment that passes
 * is still trusted raw SQL, and the caller remains responsible for where it came from.
 *
 * What it rejects, and nothing else:
 * - an empty or non-string fragment (`TSDB_INVALID_ARGUMENT`);
 * - a top-level `;`, `--` or `/*` — outside string literals, quoted identifiers, comments and
 *   dollar-quoted blocks — which would end the statement or comment out the rest of it;
 * - a fragment ending inside an unterminated literal, quoted identifier, block comment or
 *   dollar-quoted block, which would swallow whatever is composed after it;
 * - a lone UTF-16 surrogate, which the scan cannot vouch for once the text is encoded for the wire.
 *
 * What it passes through unchanged: ANY other text, including an arbitrary single expression such
 * as a subquery over another table, a function call with side effects, or an unbalanced
 * parenthesis. It does not parse SQL, check identifiers, or restrict which functions or tables a
 * fragment references. Never build a fragment from user input; build it with the aggregate helpers
 * (`candlestickAggExpr`, `statsAgg1DExpr`, …), which run every column through {@link safeIdent}.
 *
 * Used by the ~25 public expression helpers that wrap an already-built fragment verbatim
 * (`locfExpr(expr)`, `candlestickAccessorExpr(accessor, agg)`, …), so a caller who passes stacked
 * statements or a trailing comment gets an error instead of a surprise in their database. The
 * compile-time version of this is a branded `SafeSqlFragment` returned by the agg builders and
 * required by the accessors; that is a breaking change to ~25 signatures, so it belongs to 1.0.
 *
 * @param fragment Trusted raw SQL expression text.
 * @param role Name of the argument, used in error messages.
 * @returns `fragment`, unchanged.
 * @throws {TimescaleError} `TSDB_UNSAFE_FRAGMENT` or `TSDB_INVALID_ARGUMENT` as listed above.
 */
export function assertSingleStatementFragment(fragment: string, role: string): string {
  if (typeof fragment !== 'string' || fragment.length === 0) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `${role} must be a non-empty SQL expression fragment`,
      { role },
    );
  }
  // `;` ends a statement; the two comment openers each swallow the rest of the generated expression.
  //
  // Scanned with the shared lexer rather than tested against the raw text, because these three CAN
  // appear in a legitimate expression — inside a literal. `string_agg(message, '--')` and
  // `count(*) FILTER (WHERE tag <> 'a;b')` are valid SQL, and the first version of this guard
  // rejected both while reporting a reason that was false. Only a top-level occurrence is dangerous.
  const found = findUnquotedToken(fragment, DANGEROUS_FRAGMENT_TOKENS);
  if (found.kind === 'found') {
    throw new TimescaleError(
      TimescaleErrorCode.UNSAFE_FRAGMENT,
      `${role} contains ${JSON.stringify(found.token)} at offset ${found.index}, outside any ` +
        `literal or comment, where it would ${found.token === ';' ? 'end the statement' : 'comment out the rest of the expression'}. ` +
        `Build it from the aggregate helpers (e.g. candlestickAggExpr, statsAgg1DExpr) rather than ` +
        `assembling SQL text by hand.`,
      { role, value: fragment },
    );
  }
  if (found.kind === 'malformed') {
    throw new TimescaleError(
      TimescaleErrorCode.UNSAFE_FRAGMENT,
      `${role} contains a lone UTF-16 surrogate at offset ${found.index}. It is replaced with ` +
        `U+FFFD when the SQL is encoded for the server, after the literal/comment scan, so the scan ` +
        `cannot vouch for it. Remove the unpaired surrogate.`,
      { role, value: fragment },
    );
  }
  if (found.kind === 'unterminated') {
    // An unterminated literal or block comment hides whatever this fragment is composed into, which
    // is the same swallowing failure by a different route.
    throw new TimescaleError(
      TimescaleErrorCode.UNSAFE_FRAGMENT,
      `${role} ends inside an unterminated string literal, quoted identifier, block comment or ` +
        `dollar-quoted block, so anything composed after it would be swallowed.`,
      { role, value: fragment },
    );
  }
  return fragment;
}

/**
 * @deprecated Since 0.9.0. Use {@link assertSingleStatementFragment}, the same function under a name
 * that says what it checks (see that function for the exact list of what it refuses). "Safe"
 * overstated it: it only stops a fragment from escaping its statement, and a fragment that passes
 * is still trusted raw SQL. This alias will be removed in 1.0.
 */
export const assertSafeFragment: typeof assertSingleStatementFragment =
  assertSingleStatementFragment;
