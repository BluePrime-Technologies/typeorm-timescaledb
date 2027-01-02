# Migration guide

`typeorm-timescaledb` is migration-driven. It generates reviewable TimescaleDB
migrations from supported entity metadata, and — since **0.6.0** — can also read
a live database, diff it against your entities, and converge it directly.

## Responsibility split

TypeORM is responsible for the base table:

- Entity definition.
- Base `CREATE TABLE`.
- Regular TypeORM schema changes.

`typeorm-timescaledb` is responsible for the TimescaleDB layer:

- Converting the table into a hypertable.
- Applying chunk interval configuration.
- Applying columnstore configuration and policies.
- Applying retention policies.
- Applying space/hash partitioning.

## Database prerequisite

The target database must have the TimescaleDB extension enabled before the
generated migration calls TimescaleDB functions:

```sql
CREATE EXTENSION IF NOT EXISTS timescaledb;
```

Create the extension through your database setup, an earlier migration, or a
manual administrative step.

## DataSource migrations configuration

The `generate` command writes a migration file to the output directory you pass
with `-o`. The `run` command does not read `-o`; it delegates to TypeORM's
`dataSource.runMigrations()`.

That means the generated path must also be included in the DataSource
`migrations` option, or the run step can report no pending migrations.

```ts
export const AppDataSource = new DataSource({
  // ...the rest of your DataSource options
  migrations: ['src/migrations/*.{ts,js}'],
});
```

## Generate

Compiled JavaScript DataSource:

```sh
npx typeorm-timescaledb generate -d dist/data-source.js -o dist/migrations
```

TypeScript DataSource with a loader:

```sh
npx tsx node_modules/typeorm-timescaledb/dist/cli/main.js generate -d src/data-source.ts -o src/migrations
```

`generate` derives an **additive / desired-state** migration from your
`@Hypertable` entities. It reads the database first and writes only what is
missing: the hypertable conversion (idempotent, `if_not_exists`), and each
policy and continuous aggregate created only after asserting it is still
absent, so the migration's `down()` undoes exactly what its `up()` creates (see
[Revert](#revert)). Pass `--output sql` to emit reviewable raw SQL instead of a
TypeORM migration class (default `ts`):

```sh
npx typeorm-timescaledb generate -d src/data-source.ts -o src/migrations --output sql
```

That writes two files: `{timestamp}-{name}.sql` (up) and
`{timestamp}-{name}.sql.down` (rollback). One direction per file, because psql
or a plain SQL runner would execute a `-- Down` section straight after the up
one; and the rollback does not end in `.sql`, so a `migrations/*.sql` deploy
loop never picks it up — run it explicitly when you mean to roll back. Each file
is wrapped in `BEGIN`/`COMMIT`; run both with `ON_ERROR_STOP`, because without
it psql exits 0 even when a statement failed and the transaction rolled back:

```sh
psql -v ON_ERROR_STOP=1 -f src/migrations/1700000000000-Timescale.sql       # up
psql -v ON_ERROR_STOP=1 -f src/migrations/1700000000000-Timescale.sql.down  # rollback
```

`generate` and
`pull` never overwrite an existing migration file: pick another `-n/--name`, or
remove the leftover.

### TypeORM's tables and the TimescaleDB layer in one migration

`generate` on its own assumes the table already exists: TypeORM's
`migration:generate` (or `synchronize`) creates it, and this migration converts
it. `--with-typeorm` does both in one file, in the order that works — tables
first, then `create_hypertable` and the policies:

```sh
npx tsx node_modules/typeorm-timescaledb/dist/cli/main.js generate --with-typeorm -d src/data-source.ts -o src/migrations
```

That writes a `.ts` migration into `src/migrations`, which the
`migrations: ['src/migrations/*.{ts,js}']` glob above finds. If you deploy
compiled JavaScript, build it and point the DataSource's `migrations` glob at the
compiled directory, as for plain `generate`.

It diffs the live database, so the first run creates and converts the tables
and later runs contain only what changed. TypeORM statements that would damage a
hypertable — above all the `DROP INDEX` of the time index TimescaleDB creates,
which TypeORM proposes on every run — are removed and printed with the reason;
add `--strict` to refuse instead. When neither half has a change it prints
`Nothing to generate` and writes nothing. An existing ordinary table can be
converted only while it is empty
([#290](https://github.com/BluePrime-Technologies/typeorm-timescaledb/issues/290)).

## Run

Compiled JavaScript DataSource:

```sh
npx typeorm-timescaledb run -d dist/data-source.js
```

TypeScript DataSource with a loader:

```sh
npx tsx node_modules/typeorm-timescaledb/dist/cli/main.js run -d src/data-source.ts
```

## Revert

```sh
npx typeorm-timescaledb revert -d dist/data-source.js
```

The TimescaleDB layer's `down()` never undoes a hypertable or columnstore
conversion, so the rows in your hypertables survive a revert. It removes only
the policies and continuous aggregates its own `up()` created:

- `generate` reads the database first. Anything that already exists is left out
  of both directions, and `up()` creates the rest only after asserting each is
  still absent: if an aggregate or policy appears between generating and
  running (another environment, a concurrent deploy, an unrelated view with the
  same name), `up()` fails rather than skips it. So reverting a migration that
  added a second aggregate never drops the first.
- A migration built with `generateTimescaleMigration()` without `existing`
  keeps an idempotent `up()` that skips what exists, so its `down()` cannot
  prove ownership: it removes no policy and drops no aggregate, and raises a
  `NOTICE` saying why instead. A `pull` migration's `down()` likewise removes no
  policy (its policy statements stay idempotent) and, as before, never drops a
  reproduced aggregate.

Dropping an aggregate the migration did create discards its materialized rows,
including any whose source chunks a retention policy has dropped since; those
cannot be recomputed.

Ownership is proven when `up()` runs; `down()` then finds those objects by name,
as every TypeORM migration's `down()` does. If someone drops an aggregate or
policy this migration created and puts a different one under the same name
before you revert, the revert removes the replacement. Revert only against the
schema the migration left behind. `generate` also refuses an existing hypertable
partitioned on a different time column than the entity declares, since its
policies would expire or compress chunks by the wrong timestamp.

That guarantee does **not** extend to TypeORM's half of a `generate --with-typeorm`
migration. Its `down()` keeps TypeORM's own inverses, so reverting a migration
that created a table runs `DROP TABLE` — with whatever rows it holds by then —
and reverting one that added a column drops that column. Review the `down()`
before reverting anything that has received data.

## Empty-table assumption for generated hypertable conversion

Generated hypertable conversion assumes the base table is empty. If the TypeORM
base table already contains rows, do not rely on the generated conversion as the
safe path.

For existing data, write a hand-authored migration and data-migration plan that
explicitly handles TimescaleDB conversion and data movement for your table.

## Migration engine (0.6.0): diffing a live database

Where plain `generate` (no `--with-typeorm`, and no `withTypeorm: true` in the
config file) emits desired-state DDL without reading the live schema — guarded
creates plus a re-asserted columnstore `ALTER TABLE … SET` — the migration engine reads
what the database actually has and converges it toward your entities — reporting
what changed, not just what's missing.

### `check`: the CI drift gate

```sh
npx typeorm-timescaledb check -d src/data-source.ts
```

`check` introspects the live database, diffs it against your `@Hypertable`
declarations, prints a readable preview of any drift, and exits non-zero if
drift is found — a schema gate for CI. It reports drift; it does not apply
anything.

### `timescaledb.config.json`: the common path in one command

Set the options you repeat once, and the commands get shorter:

```json
{
  "dataSource": "src/data-source.ts",
  "outDir": "src/migrations",
  "output": "sql"
}
```

```sh
npx typeorm-timescaledb check      # no -d needed
```

The file is found by searching **upward** from the current directory, stopping at the nearest
directory that holds a `package.json` or `.git` (the root's own config still counts). In a monorepo,
a package with its own `package.json` therefore does NOT see a config at the repository root — put
the file in the package, or pass `--config <path>` to share the root one. `--config <path>` picks a specific one. Precedence is **CLI flag > config file >
built-in default**, applied per key — so a flag overrides just that setting, not the whole file.

An unknown key is an **error**, not a silent no-op: a typo'd `datasource` that quietly did nothing
is how you end up running against the wrong DataSource believing you had configured it.

**`--apply`, `--allow-drops` and `--allow-refused` cannot be set here.** `push` previews by default
so that converging a database is something you ask for _per invocation, in the shell_. A file
committed to the repository would pre-authorise that for everyone who later types the command —
including on a database it was never written for. Setting them in the config is rejected with an
explanation rather than ignored.

`"withTypeorm": true` makes `generate` behave as `generate --with-typeorm`. It is the one boolean
key (`true`/`false`; anything else is rejected) and it only affects `generate` — other verbs ignore
it, so one config file serves every verb.

Continuous aggregates are also not configurable here — they are class references, which JSON cannot
hold. Keep exporting them from the DataSource module, as below.

### Making `check` and `push` see your continuous aggregates

Continuous aggregates **cannot be discovered automatically.** A
`@ContinuousAggregate` class is not a TypeORM entity, and its metadata lives in a
module-private `WeakMap`, so nothing reachable from a `DataSource` can enumerate
them. Export them by name from your DataSource module and both verbs pick them
up:

```ts
// src/data-source.ts
export default new DataSource({ entities: [Reading] });
export const continuousAggregates = [ReadingHourly];
```

If you omit the export, `check` and `push` compare **no** aggregates — and say
so, rather than reporting a clean run:

```
No drift detected — schema matches the @Hypertable declarations.

Not compared:
  - (all continuous aggregates): No continuous aggregates were passed, so NONE
    were compared — a declared aggregate missing from this database would not be
    reported. …
```

Export an empty array to state affirmatively that your project has none; that
suppresses the umbrella warning above. Any aggregate that does exist in the
database is still named individually (`exists in the database but is not
declared`) — informational, never dropped. (Calling `diffSchemaState` directly
has no umbrella advisory at all: only `check`/`push`/`pushSchema` know whether
the list was omitted.)

**What is compared, and what is not.** An aggregate you declare that the database
lacks is created (with its refresh policy), and a declared refresh policy missing
from an existing aggregate is attached. An aggregate that **already exists** is
never dropped or recreated by default — only with `--cagg-recreate apply` plus
`--allow-refused` (see below) — but its definition **is** compared — structurally,
not textually. The catalog reports a parse-tree deparse (`INTERVAL '1 hour'` reads
back as `'01:00:00'::interval`, identifiers lose their quoting, `GROUP BY 1, 2` is
expanded into full expressions), so a text comparison would report drift on an
aggregate nobody touched. Instead both sides are parsed into the facets that
define the aggregate — bucket width and time column, the group-key set, the
aggregate list, the output-column names, and the source relation — and those are
compared.

A difference in any of them is reported as drift naming the facet that moved, and
**`check` exits non-zero**. By default it is not converged: TimescaleDB cannot
`ALTER` a continuous aggregate's SELECT, so converging means DROP + CREATE, which
discards materialized rows that may be the only surviving copy of data whose
source chunks retention has already dropped.

#### Converging it anyway: `--cagg-recreate`

Because that trade is yours and not the engine's, convergence is a mode rather
than something the engine decides:

| mode               | reports the drift | shows the recreate step   | runs it                         |
| ------------------ | ----------------- | ------------------------- | ------------------------------- |
| `advise` (default) | yes               | no                        | no                              |
| `plan`             | —                 | yes, in `check` and `mix` | **never**                       |
| `apply`            | —                 | yes                       | only with `--allow-refused` too |

```sh
# see exactly what convergence would take, without any risk of running it
npx typeorm-timescaledb check -d ./src/data-source.ts --cagg-recreate plan

# actually recreate it — TWO opt-ins, because this discards the materialized rows
npx typeorm-timescaledb push -d ./src/data-source.ts --apply \
  --cagg-recreate apply --allow-refused
```

Two independent gates on purpose: `--allow-refused` is a flag you may already
pass to shorten a retention window, and it must not by itself authorise
discarding an aggregate's history.

**What a recreate does and does not carry over.** The declared refresh policy is
re-attached automatically — dropping an aggregate drops its refresh job with it,
so without that the view would come back not just empty but unmaintained. What is
**not** preserved is the view's **owner and GRANTs**: the `DROP` removes them and
the `CREATE` assigns ownership to the migration role with default privileges, so
application roles that read the aggregate may start failing with permission
errors. Re-grant afterwards.

**A parent of a hierarchical aggregate is refused, not recreated.** PostgreSQL
records each child as dependent on the parent's materialized view, so a
non-`CASCADE` drop fails and `CASCADE` would destroy the children. Those are
reported as drift naming the dependents, and the hierarchy must be rebuilt by
hand: drop the dependent aggregates before the one they read from, then create
the source aggregate before its dependents.

**A `plan`-mode plan cannot be compiled.** Passing one to `compilePlan` or
`planToMigration` throws rather than emitting the `DROP`. Without that, a
generated migration would have run it later having passed neither gate — so the
guarantee is enforced at the SQL choke point, not left to each caller.

**`plan` mode never blocks your other changes.** `push --apply` applies the rest
of the plan and reports the recreate step it held back — a drifted aggregate does
not stop an unrelated retention or columnstore change from landing.

`'apply'` is deliberately **not** settable in `timescaledb.config.json`. A file
committed to the repository must never pre-authorise a destructive run for
everyone who later types the command; `advise` and `plan` are non-destructive and
may live there.

A definition the parser cannot read — a `WHERE` clause, a join, a nested
expression, a table alias in `FROM` — is still listed under `Not compared:`.
That fallback is deliberate: an aggregate we cannot read is no worse off than
before, and refusing to guess is what keeps the gate from firing on a converged
database. A refresh policy whose threshold has changed is reported under
`Not auto-converged:` and **counts as drift**, so `check` still exits non-zero.

### Linting a plan for destructive and lock-taking changes

Every plan is linted, and findings print with the preview:

```
✖ TSDB002 Rename breaks clients still using the old name — public.readings
    public.readings becomes public.metrics. The rename takes an ACCESS EXCLUSIVE lock …
    → Deploy the application change that uses the new name in the same window …
```

Or programmatically:

```ts
import { lintPlan, formatLintFindings, ANALYZERS } from 'typeorm-timescaledb';

const findings = lintPlan(plan); // pure — no database, usable in CI
console.log(formatLintFindings(findings));
console.log(ANALYZERS.map((a) => a.code)); // exactly what IS and is not covered
```

**Findings inform; they do not block.** Even an `error` finding will not stop an apply, because it
describes a consequence of a change you are deliberately making. Refusal stays with the safety class
and `--allow-refused` — one decision, in one place. A linter that blocked would either make `push`
unusable or train you to pass an override by reflex, which is worse than no linter.

**What it adds over the safety classes.** Those are per-operation; the linter covers what that
structurally cannot — plan-level interactions (a step targeting a table an earlier step renames),
_which_ lock is taken and what it blocks, changes that apply to future data but not existing data,
and compatibility with a running application.

`ANALYZERS` is exported deliberately: an analyzer suite whose contents are opaque invites you to
assume a check exists that does not. This is the first tranche, not a finished set.

### `mix`: both directions at once, for adopting on an existing database

```sh
npx typeorm-timescaledb mix        # preview both halves
```

A preview writes no file, so `-o`/`-n`/`--output` are refused unless you pass
`--apply` (which also writes the pulled migration).

Adopting this library on a database you did not model means answering two questions together:
_what is in my database that my entities do not describe?_ and _what do my entities declare that my
database lacks?_ `mix` answers both in one run — it **pulls first**, then shows the push plan.

The pull runs first on purpose: it records the database as it _was_, not as a convergence left it.
If the pull is incomplete, `mix` says so **before** showing the push plan, because converging toward
code that does not yet describe your database is how something gets dropped.

Its push half previews by default and takes the same `--apply` / `--allow-drops` /
`--allow-refused` flags, with the same meanings.

**Exit codes.** `0` when the pull described the database fully (or there was nothing to pull) _and_
the push found no drift or applied it successfully. `2` when either half needs you — drift left
unapplied, drift that cannot be auto-converged, or a **partial pull**.

A partial pull is never a success, _even if the push applied cleanly_: it means your code does not
yet describe everything the database contains, and converging toward code like that is how something
gets dropped. In that case `mix` applies what you asked for, says so plainly, and still exits `2`.

> **There is no `sync` verb.** `push --apply` _is_ the synchronize mode: it converges the database
> to your code, refuses `refuse-by-default` steps unless you pass `--allow-refused`, never removes a
> retention or compression policy your code no longer declares without `--allow-drops` (changing a
> declared policy's threshold still _replaces_ it — remove, then re-add — with no flag), and never recreates a continuous
> aggregate without `--cagg-recreate apply` as well as `--allow-refused`. A recreate drops the
> aggregate's refresh job with it and re-attaches only a DECLARED refresh policy — an undeclared one
> is gone afterwards. A second verb doing the same job would be surface without behaviour.

### Applying a columnstore change to chunks that are already compressed

`ALTER TABLE ... SET (timescaledb.segmentby = ...)` is online, and applies to **future** chunks.
Chunks already compressed keep the old layout — and the catalog reports the new table-level setting,
so `check` agrees with your declaration while the stored data does not match it.

`planRecompression` finds exactly which chunks are affected, and `applyRecompression` rewrites them:

```ts
import {
  planRecompression,
  applyRecompression,
  formatRecompressionPlan,
} from 'typeorm-timescaledb';

const plan = await planRecompression(dataSource, 'readings');
console.log(formatRecompressionPlan(plan));

if (plan.chunks.length > 0) {
  await applyRecompression(dataSource, plan, {
    confirm: true, // required — this rewrites chunk storage
    onProgress: (p) => console.log(`${p.chunk}: ${p.phase} (${p.index + 1}/${p.total})`),
  });
}
```

**It is deliberately not part of `push --apply`.** Rewriting chunk storage is IO-heavy and can take
hours on a large hypertable; it must be something you schedule, not something a schema command does
to you. Hence the explicit `confirm`.

**It is resumable.** Each chunk is processed independently and both primitives are idempotent, so an
interrupted run is _re-run_, not restarted. A chunk that fails is recorded and the run continues —
one unrewritable chunk should not leave the rest in the old layout.

**Check `plan.precision`.** `exact` means the list is exact: per-chunk settings were read and only
genuinely stale chunks are listed (or the table has no compressed chunks at all). `unknown` means the internal catalog could not be interpreted on your version, so
**every** compressed chunk is listed as a candidate — over-doing the work rather than reporting a
clean database it could not actually verify.

### The programmatic API: read → diff → apply

The same engine is three calls, each telling you how risky the next one is
before you run it. This simplified form applies straight away and passes no
`renames` (pass `{ renames: collectRenames(dataSource) }` to `diffSchemaState`
to match `pushSchema`, which also previews by default):

```ts
import { introspect, compileDesiredState, applyDirect } from 'typeorm-timescaledb';
import { diffSchemaState, isEmptyPlan } from 'typeorm-timescaledb';

const plan = diffSchemaState(await introspect(dataSource), compileDesiredState(dataSource));

if (!isEmptyPlan(plan)) {
  for (const step of plan.steps) {
    console.log(`[${step.safety}] ${step.operation.kind} — ${step.reason}`);
  }
  // Refuses any refuse-by-default step unless you opt in; runs in one transaction.
  await applyDirect(dataSource, plan);
}
```

Every `Plan` step carries a safety class: `online-safe`, `needs-recompress`,
`one-way`, or `refuse-by-default` (the last is never applied unless you pass
`{ allowRefuseByDefault: true }` to `applyDirect`). See
[API reference](./api-reference.md#migration-engine) for the full surface.

Prefer a reviewable artifact over a direct apply? Turn a `Plan` into a
committable migration with `planToMigration(plan)`, or hand-author one with the
fluent `TimescaleSchemaBuilder` instead of diffing at all:

```ts
import { TimescaleSchemaBuilder } from 'typeorm-timescaledb';

export class AddRetention1700000000000 implements MigrationInterface {
  private readonly schema = new TimescaleSchemaBuilder().addRetentionPolicy({
    table: 'reading',
    dropAfter: '90 days',
  });

  up = (qr: QueryRunner) => this.schema.up(qr);
  down = (qr: QueryRunner) => this.schema.down(qr); // removes the policy up added
}
```

### What the engine auto-diffs

`diffSchemaState` detects and converges, on an existing hypertable:

- A missing columnstore policy (additive), and a missing retention policy (refused
  unless you opt in — see below).
- A changed compression or retention **threshold**.
- A changed **chunk interval**.
- A changed columnstore **segment-by / order-by** configuration.
- A renamed hypertable (`@Hypertable({ renamedFrom })`) — one `ALTER TABLE ...
RENAME` instead of a drop-then-create.

Removing a retention or compression policy that's present in the database but
absent from your entities is a **guarded drop**: pass `{ allowDrops: true }` to
`diffSchemaState` to opt in. It is reversible (`down()` re-adds the policy at
its prior threshold) and is never emitted by default.

### Manual migrations: what still needs a hand-written migration

Two areas still need manual work in specific cases, regardless of `allowDrops`:

- **Continuous aggregates** — a missing CAGG, and a declared refresh policy
  missing from an existing one, are handled; a CHANGED refresh policy is
  reported, not converged; a drifted DEFINITION is DETECTED structurally and is
  converged only behind the explicit `--cagg-recreate` opt-in described above,
  never as part of an ordinary `push`. Without that opt-in, write the DROP +
  CREATE as a hand-written migration (`generateTimescaleMigration` will not do
  it: its `CREATE MATERIALIZED VIEW IF NOT EXISTS` skips a view that already
  exists, whatever its definition). An aggregate that other (hierarchical)
  aggregates read from cannot be recreated automatically at all — rebuild the
  hierarchy by hand: drop the dependents first, recreate the source, then the
  dependents.
  A changed refresh policy on a kept aggregate is reported, not converged, so
  reconcile it by hand too.
- **Space (hash) dimensions** — adding, removing, or re-partitioning an
  existing space dimension is not reconcilable in place; a divergence is
  reported as an error naming the required manual migration.

One operation is never auto-generated at all, by design:

- **Destructive drops** — dropping a hypertable or disabling a columnstore is
  always a hand-written migration.

And two are generated but refused unless you opt in — see
[Adding or shortening a retention policy](#adding-or-shortening-a-retention-policy):

- **Adding a retention policy** where there is none (`addRetentionPolicy`).
- **Shortening a retention threshold** (`alterRetentionPolicy`).

### Adding or shortening a retention policy

No retention policy means every chunk is kept, so **adding** one shortens
retention from infinite to its `drop_after` — exactly like **shortening** an
existing policy. Both are classified `refuse-by-default`: the apply itself
deletes nothing, but the next retention run drops chunks that were being kept,
and `down()` cannot bring them back. Because a policy can be removed and then
re-added, treating the add as safe would let a shortening through in two steps.

- `applyDirect` and `push` refuse such a plan as a whole unless
  `allowRefuseByDefault` / `--allow-refused` is passed.
- `generate` and `generate --with-typeorm` refuse to write one into a migration
  (`MIGRATION_REFUSED`, guard `refused-step`): a committed migration would run
  it without anyone passing the opt-in.
- `check` and `lint` show it (`[refuse-by-default]`, `TSDB001`).

To adopt a retention policy deliberately, either run
`push --apply --allow-refused`, or write the migration by hand with
`TimescaleSchemaBuilder.addRetentionPolicy(...)` and review it. `planToMigration`
compiles whatever plan it is given, including these steps, so review its output.

Thresholds are compared conservatively. A month is 28 to 31 days, and on a
`timestamptz` its elapsed length also moves with the session's UTC offset
(daylight saving, or a custom time-zone spec). So an `alterRetentionPolicy` that
trades months against days or hours (`30 days -> 1 month`, `1 month -> 30 days`,
even `360 days -> 1 year`) is never provably a lengthening and is classified as
possibly shortening. Changes where months, days and hours all move the same way
(`1 month -> 2 months`, `6 months -> 1 year 1 day`) compare exactly. Drift detection is a separate
question: `check` and `push` compare the live threshold with PostgreSQL's own
interval equality, which treats `30 days` and `1 month` as equal, so changing a
declaration between the two reports no drift and emits no step.

**A threshold change re-checks the live policy when it runs.** The emitted
`up` raises, before it removes anything, unless the live `drop_after` is exactly
the threshold the change was planned against (and `down` checks for the
threshold `up` installed). A migration generated against one database therefore
cannot shorten retention on another whose policy differs, and a policy changed
between `push` reading the database and applying is not overwritten. The check
is structural — `1 month` and `30 days` are different thresholds here — and it
runs inside the migration's own transaction. Regenerate against the database
you are migrating if it raises.

The check is a read, not a lock: it does not serialize against another session
changing the same policy at the same moment, between the check and the
replacement a few statements later. Do not run policy changes for one table
from two places at once.

For any of the above, write an explicit TypeORM migration (optionally using
`TimescaleSchemaBuilder` for the DDL you already have covered) and review the
generated SQL before applying it.
