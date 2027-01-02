# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities privately via GitHub's
[Private Vulnerability Reporting](https://github.com/BluePrime-Technologies/typeorm-timescaledb/security/advisories/new)
on this repository. Do **not** open a public issue for security problems.

We aim to acknowledge reports within 3 business days.

## Supported versions

This project is pre-1.0; only the latest released version is supported.
Once 1.0 ships, this table will list supported version ranges.

## What the library validates, and what it trusts

The SQL this library generates is assembled from three kinds of input. The
first two are validated. The third is trusted raw SQL and is your
responsibility.

**1. Identifiers — allow-listed and quoted.** Table, schema, column, view and
alias names passed to the SQL builders, decorators, query helpers and
cross-store registry are checked against a conservative allow-list
(`assertSafeIdentifier`: a letter or underscore, then letters, digits, `_` or
`$`; at most 63 bytes; no control characters) and then quoted for their SQL
position: double-quoted as identifiers (`safeIdent`), or escaped with
`quoteLiteral` where TimescaleDB takes the name as a string (for example the
time and space-partition columns of `create_hypertable` / `add_dimension`). Some names the migration tooling reads from your own TypeORM
entity metadata are quoted without the allow-list, since they come from your
code. The public `quoteIdent` and `quoteQualified` helpers only quote (embedded
`"` is doubled); they do not apply the allow-list, so use `safeIdent` for any
name that comes from outside your code.

**2. Values — bound, or escaped inline.** Runtime query values are either
passed as bound parameters or written into the SQL text by the library. Values
written inline (DDL options, policy settings, numeric arguments such as
percentiles, `time_bucket` origin and timezone, gap-fill bounds) are escaped or
restricted to a fixed form so they cannot change the statement.
Escaping is not semantic validation: an escaped timestamp or timezone string
that PostgreSQL cannot parse is left for PostgreSQL to reject.

- intervals are checked in one of two ways, depending on the API: the strict
  `<n> <unit>` shape (`assertInterval`, `INTERVAL_PATTERN`), or, for the
  hypertable, columnstore, retention and continuous-aggregate policy builders,
  parsing as a PostgreSQL interval (`<n> <unit>` pairs and `HH:MM:SS`,
  `intervalstyle=postgres`) with a sign check; either way the value is then
  escaped with `quoteLiteral`;
- numbers must be finite, and integers (positive where required) where an
  integer is expected; some integer arguments are also range-checked, but not
  all of them, so out-of-range values may be left for PostgreSQL to reject;
- strings in literal position are escaped with `quoteLiteral` (quotes doubled,
  `E'…'` form when a backslash is present, control characters rejected);
- accessor, aggregate-function, method and unit names must be one of a fixed
  list;
- arguments documented as bind tokens must be parameter placeholders: `$N`,
  or a TypeORM `:name` placeholder where the API documents it.

**3. Trusted raw SQL — NOT validated.** These inputs reach the generated SQL
as given. The library does not check their content, allow-list what they
reference, or make them safe (the diff engine parses a definition only to
compare it, not to vet it):

- the `aggExpr` / `aggregateExpr` argument of the core expression helpers that
  wrap an existing aggregate (`locfExpr`, `interpolateExpr`,
  `candlestickAccessorExpr`, `statsAccessor1DExpr`, `approxPercentileExpr`, and
  the other accessor helpers in `@blueprime/timescaledb-core`);
- a continuous-aggregate `definition`: the field of a `ContinuousAggregateState`
  passed to `diffSchemaState` or `stateToOperations`, or of a hand-built
  continuous-aggregate create/recreate operation in a plan or operation list you
  build yourself and pass to any API that compiles or applies it
  (`compileOperation`, `compileOperations`, `compilePlan`, `planToMigration`,
  `applyDirect`, …). The library's own callers fill it only from `introspect()`
  or from SQL it rendered itself.

Each has one structural check, which stops the input from escaping the
statement it is placed in and nothing more:

- fragments go through `assertSingleStatementFragment` (formerly
  `assertSafeFragment`, still exported as a deprecated alias). It refuses an
  empty fragment, a top-level `;`, `--` or `/*`, unterminated quoting, and a
  lone UTF-16 surrogate, so a fragment cannot end the statement or comment out
  the rest of it;
- a definition is trimmed of surrounding whitespace and one trailing `;`, then
  refused if it is empty, still contains a top-level `;` (so `SELECT 1;;` is
  refused too), ends inside an unterminated string literal, quoted identifier,
  block comment or dollar-quoted block, or holds a lone UTF-16 surrogate.

Anything else passes through unchanged, including a subquery over another
table or a call to an arbitrary function. Build fragments with the matching
aggregate helpers (`candlestickAggExpr`, `statsAgg1DExpr`, …), which validate
their columns, and never put user input into either kind of input. Likewise,
the library does not make SQL you write yourself safe (TypeORM query builder
strings, hand-written migrations).

## Reporting an injection path

If you find a path where an input in category 1 or 2 reaches SQL without the
validation described above, or where the library itself passes untrusted text
into a category 3 input, treat it as a security issue and report it privately
using the channel above. A category 3 input that a caller fills with untrusted
text is a misuse of the API, not a library vulnerability, but we welcome
reports that the documentation made the trust boundary unclear.
