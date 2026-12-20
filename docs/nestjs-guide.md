# NestJS guide

The package exposes an optional NestJS integration through the `typeorm-timescaledb/nestjs` subpath.

## What this guide will cover

This guide is the starting point for NestJS users. It will explain how to:

- Register a TimescaleDB DataSource in a NestJS app.
- Register entities with TimescaleDB metadata.
- Inject hypertable-aware repositories.
- Use named contexts for multiple DataSources.
- Run a boot-time schema drift check.

## Basic setup outline

A typical NestJS setup uses:

- `TimescaleModule.forRoot(...)` to register the DataSource.
- `TimescaleModule.forFeature(...)` to register entities.
- A repository injection helper for services that need hypertable-aware access.

`forRoot` and `forRootAsync` register the context **globally by default** (`global: true`), the
same convention as `@nestjs/typeorm`, so `forFeature` resolves it from any module. `forFeature` is
always its own dynamic module: with `global: false` it cannot see the context — not even when both
are imported side by side in one module — so only set `global: false` when nothing outside the
importing module needs the context.

The boot-time drift check covers `@Hypertable` entities. Continuous aggregates are not TypeORM
entities and cannot be discovered from the DataSource; pass them as
`continuousAggregates: [ReadingHourly, ...]` to have the boot check verify them too.

## Async setup with `forRootAsync`

`forRoot` requires an already-built `DataSource` at module-definition time. When
connection config comes from an async source instead — `ConfigService`, environment
loaded at runtime, a secrets fetch — use `forRootAsync`, which mirrors the standard
NestJS async-module pattern:

```ts
TimescaleModule.forRootAsync({
  name: 'timeseries',
  imports: [ConfigModule],
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    dataSource: buildDataSource(config),
    assert: 'warn',
  }),
});
```

- `useFactory` may be synchronous or return a `Promise`.
- `inject` lists the providers passed positionally to `useFactory`, resolved from the
  module's own providers plus whatever `imports` brings in.
- `name` and `global` behave exactly as they do for `forRoot`, but they belong on the
  `forRootAsync` options themselves, not in the object `useFactory` returns: the context's DI
  token and scope are fixed before the factory runs. A factory result whose `name` or `global`
  disagrees with the options is rejected at startup rather than silently ignored.

### Optional / no-op registration

Some environments (local dev, unit tests) don't have a live TimescaleDB. Instead of
failing module construction, `useFactory` can resolve `undefined` to register a no-op
context: no `DataSource` is built, and the boot-time drift check does not run.

```ts
TimescaleModule.forRootAsync({
  inject: [ConfigService],
  useFactory: (config: ConfigService) => {
    const url = config.get('TIMESCALE_URL');
    if (!url) return undefined; // no-op: nothing registered under the context token
    return { dataSource: buildDataSource(url) };
  },
});
```

In no-op mode the context token resolves to `undefined`, and so does every `forFeature`
repository registered against it (they no longer crash the boot). Mark those dependencies
`@Optional()` and type them as possibly `undefined`:

```ts
constructor(
  @Optional() @InjectTimescaleContext() private readonly context?: TimescaleContext,
) {}
```

## Multiple DataSources

When an application has more than one TimescaleDB connection, use a shared name across module registration and repository injection. This preserves the package's no-global-mutation model.

## Peer dependencies

NestJS packages are optional peer dependencies. Install `@nestjs/common` and `@nestjs/core` only when using this integration.

## Next

A later expanded guide should include a complete NestJS module, service, and multi-DataSource example.
