import { Logger, Module } from '@nestjs/common';
import type {
  DynamicModule,
  FactoryProvider,
  ModuleMetadata,
  OnApplicationBootstrap,
  Provider,
  Type,
} from '@nestjs/common';
import type { DataSource, ObjectLiteral } from 'typeorm';
import { TimescaleError, TimescaleErrorCode } from '@blueprime/timescaledb-core';
import { createTimescale, type TimescaleContext } from '../runtime/createTimescale.js';
import {
  DEFAULT_TIMESCALE_NAME,
  getTimescaleBootstrapToken,
  getTimescaleContextToken,
  getTimescaleOptionsToken,
  getTimescaleRepositoryToken,
} from './tokens.js';

export interface TimescaleModuleOptions {
  /** The (already-configured) DataSource to scope the Timescale context to. */
  readonly dataSource: DataSource;
  /** Context name — set a distinct one per DataSource for multi-DataSource apps. Default `'default'`. */
  readonly name?: string;
  /**
   * Boot-time drift check run on `onApplicationBootstrap`: `'assert'` (default)
   * throws on drift, `'warn'` logs it, `false` skips the check entirely.
   */
  readonly assert?: 'assert' | 'warn' | false;
  /** Sink for `'warn'`-mode drift. Defaults to the NestJS `Logger`. */
  readonly logger?: (message: string) => void;
  /**
   * `@ContinuousAggregate` classes the boot-time check should ALSO verify. Continuous aggregates are
   * not TypeORM entities, so they cannot be discovered from the DataSource — without this the boot
   * check covers `@Hypertable` entities only (same contract as `assertSchema`).
   */
  readonly continuousAggregates?: ReadonlyArray<abstract new (...args: never[]) => unknown>;
  /**
   * Register the context globally. **Default `true`**, so `forFeature` (always a separate dynamic
   * module) can resolve it from any module — the same convention as `@nestjs/typeorm`. Set `false`
   * only to scope the context to the importing module; `forFeature` and `@InjectTimescaleContext`
   * then cannot see it from elsewhere.
   */
  readonly global?: boolean;
}

/**
 * Options for {@link TimescaleModule.forRootAsync}, mirroring the standard NestJS
 * async-module pattern (`imports` + `inject` + `useFactory`). `Args` is inferred
 * from the `useFactory` signature so injected providers keep their real types.
 */
export interface TimescaleModuleAsyncOptions<Args extends unknown[] = unknown[]> extends Pick<
  ModuleMetadata,
  'imports'
> {
  /**
   * Context name — same as `forRoot`'s `name`. Default `'default'`. It MUST be set here, on the
   * async options: the DI tokens are created before `useFactory` runs, so a `name` returned BY the
   * factory cannot rename the context. A factory result whose `name` disagrees is rejected.
   */
  readonly name?: string;
  /** Same as `forRoot`'s `global` — default `true`. Set here, not in the factory result. */
  readonly global?: boolean;
  /**
   * Resolve the options, typically from an async source (`ConfigService`, a
   * remote config fetch, etc.). Return `undefined` to register a **no-op**
   * context — no `DataSource`, no bootstrap drift check — for environments
   * where TimescaleDB isn't configured (local dev, tests). Any consumer that
   * injects the context or repositories in that case must mark the
   * dependency `@Optional()`, since nothing is provided under the token.
   */
  readonly useFactory: (
    ...args: Args
  ) => Promise<TimescaleModuleOptions | undefined> | TimescaleModuleOptions | undefined;
  /** Providers injected into `useFactory`, in order — matches `Args` positionally. */
  readonly inject?: FactoryProvider['inject'];
}

/**
 * Runs the boot-time schema-drift check for one context. Exported for testing — not
 * part of the public `./nestjs` surface; resolve it via `getTimescaleBootstrapToken`.
 */
export class TimescaleBootstrap implements OnApplicationBootstrap {
  private readonly nestLogger = new Logger('TimescaleModule');

  constructor(
    private readonly context: TimescaleContext,
    private readonly options: TimescaleModuleOptions,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.options.assert === false) return;
    await this.context.assertSchema({
      mode: this.options.assert ?? 'assert',
      // route warn-mode drift through Nest's logger by default, not raw console
      logger: this.options.logger ?? ((m) => this.nestLogger.warn(m)),
      ...(this.options.continuousAggregates !== undefined && {
        continuousAggregates: this.options.continuousAggregates,
      }),
    });
  }
}

/**
 * NestJS integration for TimescaleDB. Built on the per-instance `createTimescale`,
 * so it never mutates `DataSource`/`Repository` prototypes — other DataSources in the
 * app are unaffected. Multiple DataSources are supported via the `name` option.
 */
@Module({})
export class TimescaleModule {
  /**
   * Register the Timescale context for a DataSource and (by default) verify the live
   * schema matches the `@Hypertable` entities at application bootstrap.
   */
  static forRoot(options: TimescaleModuleOptions): DynamicModule {
    const name = options.name ?? DEFAULT_TIMESCALE_NAME;
    const contextToken = getTimescaleContextToken(name);
    const optionsToken = getTimescaleOptionsToken(name);
    const providers: Provider[] = [
      { provide: optionsToken, useValue: options },
      {
        provide: contextToken,
        useFactory: (): TimescaleContext => createTimescale(options.dataSource),
      },
      {
        provide: getTimescaleBootstrapToken(name),
        useFactory: (context: TimescaleContext, opts: TimescaleModuleOptions) =>
          new TimescaleBootstrap(context, opts),
        inject: [contextToken, optionsToken],
      },
    ];
    return {
      module: TimescaleModule,
      global: options.global ?? true,
      providers,
      exports: [contextToken],
    };
  }

  /**
   * Register the Timescale context asynchronously — the `DataSource` (and rest of
   * {@link TimescaleModuleOptions}) is resolved via `useFactory`/`inject`/`imports`,
   * mirroring the standard NestJS async-module pattern. Useful when connection config
   * comes from `ConfigService` or another async source at runtime.
   *
   * If `useFactory` resolves `undefined`, this registers a no-op context (no
   * `DataSource`, no bootstrap drift check) instead of failing module construction —
   * for environments where TimescaleDB isn't configured. Consumers must inject the
   * context/`forFeature` repositories as `@Optional()` when a no-op is possible.
   */
  static forRootAsync<Args extends unknown[] = unknown[]>(
    options: TimescaleModuleAsyncOptions<Args>,
  ): DynamicModule {
    const name = options.name ?? DEFAULT_TIMESCALE_NAME;
    const contextToken = getTimescaleContextToken(name);
    const optionsToken = getTimescaleOptionsToken(name);
    const providers: Provider[] = [
      {
        provide: optionsToken,
        useFactory: async (...args: Args): Promise<TimescaleModuleOptions | undefined> => {
          const resolved = await options.useFactory(...args);
          assertFactoryResultAgrees(resolved, name, options.global ?? true);
          return resolved;
        },
        inject: options.inject ?? [],
      },
      {
        provide: contextToken,
        useFactory: (resolved?: TimescaleModuleOptions): TimescaleContext | undefined =>
          resolved ? createTimescale(resolved.dataSource) : undefined,
        inject: [optionsToken],
      },
      {
        provide: getTimescaleBootstrapToken(name),
        useFactory: (
          context: TimescaleContext | undefined,
          resolved: TimescaleModuleOptions | undefined,
        ): TimescaleBootstrap | undefined =>
          context && resolved ? new TimescaleBootstrap(context, resolved) : undefined,
        inject: [contextToken, optionsToken],
      },
    ];
    return {
      module: TimescaleModule,
      global: options.global ?? true,
      imports: options.imports ?? [],
      providers,
      exports: [contextToken],
    };
  }

  /**
   * Register one `TimescaleRepository` provider per `@Hypertable` entity class,
   * injectable with `@InjectTimescaleRepository(Entity, name?)`. `name` selects which context.
   *
   * Requires the matching `forRoot`/`forRootAsync` to be registered **globally** — the default.
   * `forFeature` is its own dynamic module, so it can never see a context registered with
   * `global: false`, even when both are imported side by side in one module.
   *
   * When the context is a no-op (`forRootAsync`'s factory returned `undefined`), each repository
   * provider resolves to `undefined` rather than crashing the boot; inject it `@Optional()`.
   */
  static forFeature(
    entities: ReadonlyArray<Type<ObjectLiteral>>,
    name: string = DEFAULT_TIMESCALE_NAME,
  ): DynamicModule {
    const contextToken = getTimescaleContextToken(name);
    const providers: Provider[] = entities.map((entity) => ({
      provide: getTimescaleRepositoryToken(entity, name),
      // `context` is undefined for a no-op forRootAsync. Calling getRepository on it crashed the
      // whole application at boot, contradicting the documented `@Optional()` contract (#299).
      useFactory: (context: TimescaleContext | undefined) => context?.getRepository(entity),
      inject: [contextToken],
    }));
    return {
      module: TimescaleModule,
      providers,
      exports: providers.map((p) => (p as { provide: string }).provide),
    };
  }
}

/**
 * `name` and `global` are read from the forRootAsync OPTIONS, because the DI tokens and the module's
 * scope are fixed before `useFactory` runs. A factory that also returns them used to be silently
 * ignored: `name: 'timeseries'` returned by the factory still registered `'default'`, so
 * `@InjectTimescaleRepository(X, 'timeseries')` failed far from the cause (#299). Reject a
 * disagreeing value at boot instead; an agreeing (redundant) one is harmless.
 */
function assertFactoryResultAgrees(
  resolved: TimescaleModuleOptions | undefined,
  name: string,
  global: boolean,
): void {
  if (resolved === undefined) return;
  if (resolved.name !== undefined && resolved.name !== name) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `TimescaleModule.forRootAsync: useFactory returned name '${resolved.name}', but the context is ` +
        `registered as '${name}'. Move name: '${resolved.name}' onto the forRootAsync options ` +
        `(next to useFactory) — the factory result cannot rename the context.`,
      { returned: resolved.name, registered: name },
    );
  }
  if (resolved.global !== undefined && resolved.global !== global) {
    throw new TimescaleError(
      TimescaleErrorCode.INVALID_ARGUMENT,
      `TimescaleModule.forRootAsync: useFactory returned global: ${String(resolved.global)}, but the ` +
        `module is registered with global: ${String(global)}. Set global on the forRootAsync ` +
        `options — the factory result cannot change the module's scope.`,
      { returned: resolved.global, registered: global },
    );
  }
}
