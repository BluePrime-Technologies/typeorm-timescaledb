import { execFileSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'typeorm-timescaledb-package-smoke-'));
const packDir = join(tmp, 'packs');
const projectDir = join(tmp, 'project');

function run(command, args, options = {}) {
  console.log(`$ ${[command, ...args].join(' ')}`);
  execFileSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: 'inherit',
    ...options,
  });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function packageTarballName(packageJsonPath) {
  const packageJson = readJson(packageJsonPath);
  const normalizedName = packageJson.name.replace(/^@/, '').replace('/', '-');
  return `${normalizedName}-${packageJson.version}.tgz`;
}

function listTarball(tarballPath) {
  const output = execFileSync('tar', ['-tzf', tarballPath], {
    encoding: 'utf8',
  });

  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function assertTarballShape(label, tarballPath, requiredEntries) {
  const entries = listTarball(tarballPath);

  for (const entry of requiredEntries) {
    assert(entries.includes(entry), `${label} tarball is missing ${entry}`);
  }

  const forbiddenEntries = entries.filter(
    (entry) => entry.startsWith('package/src/') || entry.includes('/src/'),
  );

  assert(
    forbiddenEntries.length === 0,
    `${label} tarball contains source files: ${forbiddenEntries.join(', ')}`,
  );
}

function writeSmokeFile(path, content) {
  writeFileSync(path, `${content.trim()}\n`);
}

mkdirSync(packDir, { recursive: true });
mkdirSync(projectDir, { recursive: true });

try {
  const coreTarball = join(packDir, packageTarballName(join(root, 'packages/core/package.json')));
  const typeormTarball = join(
    packDir,
    packageTarballName(join(root, 'packages/typeorm/package.json')),
  );
  // `@blueprime/cross-store` is the THIRD published package and was absent from this script, while
  // RELEASING.md told maintainers that pre-publish quality was validated by "the test:package-smoke
  // script that imports every built entrypoint". It was not: a tarball-shape or exports-map
  // regression in cross-store could reach npm with every gate green.
  const crossStoreTarball = join(
    packDir,
    packageTarballName(join(root, 'packages/cross-store/package.json')),
  );

  run('pnpm', ['--dir', join(root, 'packages/core'), 'pack', '--pack-destination', packDir]);
  run('pnpm', ['--dir', join(root, 'packages/typeorm'), 'pack', '--pack-destination', packDir]);
  run('pnpm', ['--dir', join(root, 'packages/cross-store'), 'pack', '--pack-destination', packDir]);

  assert(existsSync(coreTarball), `Expected core tarball at ${coreTarball}`);
  assert(existsSync(typeormTarball), `Expected TypeORM tarball at ${typeormTarball}`);
  assert(existsSync(crossStoreTarball), `Expected cross-store tarball at ${crossStoreTarball}`);

  assertTarballShape('core', coreTarball, [
    'package/package.json',
    'package/dist/index.js',
    'package/dist/index.d.ts',
    'package/dist/cjs/index.js',
    'package/dist/cjs/index.d.ts',
  ]);

  assertTarballShape('typeorm', typeormTarball, [
    'package/package.json',
    'package/dist/index.js',
    'package/dist/index.d.ts',
    'package/dist/cjs/index.js',
    'package/dist/cjs/index.d.ts',
    'package/dist/nestjs/index.js',
    'package/dist/nestjs/index.d.ts',
    'package/dist/cjs/nestjs/index.js',
    'package/dist/cjs/nestjs/index.d.ts',
    'package/dist/cli/main.js',
  ]);

  // ESM-only by design: there is no dist/cjs here, and asserting the three documented subpaths
  // keeps the exports map honest.
  assertTarballShape('cross-store', crossStoreTarball, [
    'package/package.json',
    'package/dist/index.js',
    'package/dist/index.d.ts',
    'package/dist/typeorm.js',
    'package/dist/typeorm.d.ts',
    'package/dist/prisma.js',
    'package/dist/prisma.d.ts',
  ]);

  writeFileSync(
    join(projectDir, 'package.json'),
    JSON.stringify(
      {
        name: 'typeorm-timescaledb-package-smoke',
        private: true,
        type: 'module',
      },
      null,
      2,
    ),
  );

  run(
    'npm',
    [
      'install',
      '--silent',
      '--no-audit',
      '--no-fund',
      coreTarball,
      typeormTarball,
      crossStoreTarball,
      'typeorm@0.3.20',
      'pg@8',
      'reflect-metadata@0.2.2',
      '@nestjs/common@11',
      '@nestjs/core@11',
      'rxjs@7',
    ],
    { cwd: projectDir },
  );

  writeSmokeFile(
    join(projectDir, 'esm-smoke.mjs'),
    `
      import * as pkg from 'typeorm-timescaledb';
      import * as nest from 'typeorm-timescaledb/nestjs';
      import * as core from '@blueprime/timescaledb-core';

      if (typeof pkg.createTimescale !== 'function') throw new Error('missing createTimescale export');
      if (typeof pkg.Hypertable !== 'function') throw new Error('missing Hypertable export');
      if (typeof pkg.TimeColumn !== 'function') throw new Error('missing TimeColumn export');
      if (typeof pkg.assertSchema !== 'function') throw new Error('missing assertSchema export');
      if (typeof pkg.toNumber !== 'function') throw new Error('missing query result helper export');
      if (typeof pkg.lintPlan !== 'function') throw new Error('missing lintPlan re-export (#222)');
      if (typeof pkg.assertSafeFragment !== 'function') throw new Error('missing assertSafeFragment re-export (#222)');
      if (typeof pkg.assertSingleStatementFragment !== 'function') throw new Error('missing assertSingleStatementFragment re-export (#326)');
      if (pkg.assertSafeFragment !== pkg.assertSingleStatementFragment) throw new Error('assertSafeFragment must alias assertSingleStatementFragment (#326)');
      if (typeof pkg.formatLintFindings !== 'function') throw new Error('missing formatLintFindings re-export (#222)');
      if (typeof pkg.isEmptyPlan !== 'function') throw new Error('missing isEmptyPlan re-export (#228)');
      if (!Array.isArray(pkg.ANALYZERS)) throw new Error('missing ANALYZERS re-export (#228)');
      if (typeof pkg.compilePlan !== 'function') throw new Error('missing compilePlan re-export (#228)');
      if (typeof pkg.classifyOperation !== 'function') throw new Error('missing classifyOperation re-export (#228)');
      if (typeof pkg.diffSchemaState !== 'function') throw new Error('missing diffSchemaState re-export (#228)');
      if (pkg.ANALYZERS.length === 0) throw new Error('ANALYZERS re-export is empty (#228)');
      if (typeof nest.TimescaleModule !== 'function') throw new Error('missing NestJS module export');
      if (typeof core.createHypertableSQL !== 'function') throw new Error('missing core SQL export');

      const xs = await import('@blueprime/cross-store');
      const xsTypeorm = await import('@blueprime/cross-store/typeorm');
      const xsPrisma = await import('@blueprime/cross-store/prisma');
      if (typeof xs.resolveReferences !== 'function') throw new Error('missing cross-store resolveReferences export');
      if (typeof xs.ReferenceRegistry !== 'function') throw new Error('missing cross-store ReferenceRegistry export');
      if (typeof xs.CrossStoreError !== 'function') throw new Error('missing cross-store CrossStoreError export');
      if (typeof xsTypeorm.DataSourceAdapter !== 'function') throw new Error('missing cross-store/typeorm DataSourceAdapter export');
      if (typeof xsTypeorm.verifyReferences !== 'function') throw new Error('missing cross-store/typeorm verifyReferences export');
      if (typeof xsPrisma.PrismaAdapter !== 'function') throw new Error('missing cross-store/prisma PrismaAdapter export');
      if (typeof xsPrisma.buildFindManySql !== 'function') throw new Error('missing cross-store/prisma buildFindManySql export');
    `,
  );

  writeSmokeFile(
    join(projectDir, 'cjs-smoke.cjs'),
    `
      const pkg = require('typeorm-timescaledb');
      const nest = require('typeorm-timescaledb/nestjs');
      const core = require('@blueprime/timescaledb-core');

      if (typeof pkg.createTimescale !== 'function') throw new Error('missing createTimescale export');
      if (typeof pkg.Hypertable !== 'function') throw new Error('missing Hypertable export');
      if (typeof pkg.TimeColumn !== 'function') throw new Error('missing TimeColumn export');
      if (typeof pkg.assertSchema !== 'function') throw new Error('missing assertSchema export');
      if (typeof pkg.toNumber !== 'function') throw new Error('missing query result helper export');
      if (typeof pkg.lintPlan !== 'function') throw new Error('missing lintPlan re-export (#222)');
      if (typeof pkg.assertSafeFragment !== 'function') throw new Error('missing assertSafeFragment re-export (#222)');
      if (typeof pkg.assertSingleStatementFragment !== 'function') throw new Error('missing assertSingleStatementFragment re-export (#326)');
      if (pkg.assertSafeFragment !== pkg.assertSingleStatementFragment) throw new Error('assertSafeFragment must alias assertSingleStatementFragment (#326)');
      if (typeof pkg.formatLintFindings !== 'function') throw new Error('missing formatLintFindings re-export (#222)');
      if (typeof pkg.isEmptyPlan !== 'function') throw new Error('missing isEmptyPlan re-export (#228)');
      if (!Array.isArray(pkg.ANALYZERS)) throw new Error('missing ANALYZERS re-export (#228)');
      if (typeof pkg.compilePlan !== 'function') throw new Error('missing compilePlan re-export (#228)');
      if (typeof pkg.classifyOperation !== 'function') throw new Error('missing classifyOperation re-export (#228)');
      if (typeof pkg.diffSchemaState !== 'function') throw new Error('missing diffSchemaState re-export (#228)');
      if (pkg.ANALYZERS.length === 0) throw new Error('ANALYZERS re-export is empty (#228)');
      if (typeof nest.TimescaleModule !== 'function') throw new Error('missing NestJS module export');
      if (typeof core.createHypertableSQL !== 'function') throw new Error('missing core SQL export');
    `,
  );

  writeSmokeFile(
    join(projectDir, 'cross-store-esm-only.cjs'),
    `
      // cross-store is ESM-only ON PURPOSE (no dist/cjs, no "require" condition). Asserting the
      // NEGATIVE matters: if a future build started emitting CJS, or the exports map grew a
      // "require" condition by accident, the package's documented shape would have changed
      // silently. A passing import would not notice; this does.
      try {
        require('@blueprime/cross-store');
      } catch (err) {
        if (err && (err.code === 'ERR_REQUIRE_ESM' || err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')) {
          process.exit(0);
        }
        throw err;
      }
      throw new Error('@blueprime/cross-store became require()-able — it is documented as ESM-only');
    `,
  );

  // Dual-package hazard (#299). The CLI bin is ESM, but a CommonJS project's entity module
  // `require`s the CJS build, so ONE process holds both copies. Decorator metadata written through
  // the CJS copy must be visible to the ESM copy the CLI reads — before the shared registry it was
  // not, and check/push/generate silently saw no hypertables. This drives the same module
  // graph the bin uses: an ESM caller loading a CommonJS DataSource module, then generating.
  writeSmokeFile(
    join(projectDir, 'cjs-datasource.cjs'),
    `
      require('reflect-metadata');
      const { DataSource, Entity, PrimaryColumn, Column } = require('typeorm');
      const { Hypertable, TimeColumn } = require('typeorm-timescaledb');

      class Reading {}
      // Decorators applied by hand: what tsc emits for a CommonJS build of a decorated class.
      Hypertable({ chunkInterval: '1 day' })(Reading);
      Entity({ name: 'cjs_reading' })(Reading);
      PrimaryColumn({ type: 'timestamptz' })(Reading.prototype, 'time');
      TimeColumn()(Reading.prototype, 'time');
      Column({ type: 'double precision' })(Reading.prototype, 'value');

      module.exports = new DataSource({ type: 'postgres', entities: [Reading] });
      module.exports.Reading = Reading;
    `,
  );
  writeSmokeFile(
    join(projectDir, 'dual-package-smoke.mjs'),
    `
      import { createRequire } from 'node:module';
      import { pathToFileURL } from 'node:url';
      import { resolve } from 'node:path';
      import * as esm from 'typeorm-timescaledb';
      import * as esmCore from '@blueprime/timescaledb-core';

      const require = createRequire(import.meta.url);
      const cjsCore = require('@blueprime/timescaledb-core');
      if (cjsCore === esmCore || cjsCore.TimescaleError === esmCore.TimescaleError) {
        throw new Error('expected two distinct copies of core; the smoke is not exercising the hazard');
      }

      // Loaded exactly as the CLI loads a DataSource module: dynamic import of the file URL.
      const mod = await import(pathToFileURL(resolve('cjs-datasource.cjs')).href);
      const ds = mod.default;
      if (!esm.hasTimescaleMetadata(ds.options.entities[0])) {
        throw new Error('ESM copy cannot see @Hypertable metadata written by the CJS copy (#299)');
      }
      // Build entity metadata without a connection (initialize() would need a database).
      await ds.buildMetadatas();
      const migration = esm.generateTimescaleMigration(
        Object.assign(Object.create(ds), { isInitialized: true }),
        { timestamp: 1700000000000 },
      );
      if (!migration.up.some((sql) => sql.includes('create_hypertable') && sql.includes('cjs_reading'))) {
        throw new Error('generate from the ESM copy emitted no create_hypertable for a CJS entity (#299)');
      }

      const thrownByCjs = new cjsCore.TimescaleError(cjsCore.TimescaleErrorCode.INVALID_ARGUMENT, 'x');
      if (!(thrownByCjs instanceof esmCore.TimescaleError)) {
        throw new Error('TimescaleError from the CJS copy is not instanceof the ESM class (#299)');
      }
      if (new Error('plain') instanceof esmCore.TimescaleError) {
        throw new Error('a plain Error passed the TimescaleError brand check');
      }
    `,
  );

  run('node', ['esm-smoke.mjs'], { cwd: projectDir });
  run('node', ['dual-package-smoke.mjs'], { cwd: projectDir });
  run('node', ['cjs-smoke.cjs'], { cwd: projectDir });
  run('node', ['cross-store-esm-only.cjs'], { cwd: projectDir });

  const binPath = join(
    projectDir,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'typeorm-timescaledb.cmd' : 'typeorm-timescaledb',
  );

  assert(existsSync(binPath), `Expected CLI bin at ${binPath}`);
  // The INSTALLED CLI must be executable by the current user, checked directly. (npm may set the
  // mode while linking bins, so this proves the installed command works, not the tarball's mode.
  // On Windows .bin holds a .cmd shim and there is no execute bit.)
  if (process.platform !== 'win32') {
    try {
      accessSync(binPath, constants.X_OK);
    } catch {
      assert(false, `CLI bin is not executable: ${binPath}`);
    }
  }
  run(binPath, ['--help'], { cwd: projectDir });

  // TYPE re-exports, checked against the .d.ts a consumer actually installs.
  //
  // This is here rather than in a test file because a test file typechecks against `src`, not the
  // published `.d.ts`: dropping `PlanAdvisory` from the re-export produced zero errors until this
  // check existed. Types are erased at runtime, so the shipped declaration is the only place the
  // claim can be proven. (Test files themselves are typechecked since #305.)
  const typeExports = [
    'Plan',
    'PlanStep',
    'PlanAdvisory',
    'LintFinding',
    'LintSeverity',
    'Analyzer',
    'DiffOptions',
    'CompiledPlan',
    'OperationSafety',
    'SafetyClass',
    'SchemaStateIR',
    'Operation',
    'OperationKind',
    // #299 — the options compileDesiredState takes (how CAGGs get into the diff).
    'DesiredStateOptions',
    // M4.5 (#288) — the composed-migration surface.
    'ComposeOptions',
    'ComposedMigration',
    'ComposedStatement',
    'FilteredStatement',
  ];
  // BOTH declarations: package.json routes `require` types to dist/cjs/index.d.ts, which this gate
  // previously never inspected — so a drift between the ESM and CJS declarations would have gone
  // unnoticed even though both ship.
  for (const rel of [join('dist', 'index.d.ts'), join('dist', 'cjs', 'index.d.ts')]) {
    const dts = readFileSync(join(projectDir, 'node_modules', 'typeorm-timescaledb', rel), 'utf8');
    for (const name of typeExports) {
      assert(
        new RegExp(`\\b${name}\\b`).test(dts),
        `installed typeorm-timescaledb/${rel} does not re-export type ${name} (#228)`,
      );
    }
  }

  // COMPILE FIXTURE — the gate that proves exports are USABLE, not merely present.
  //
  // The .d.ts token check above proves a name appears. It cannot prove a consumer can actually
  // annotate the workflow, and that distinction is not academic: `SchemaStateIR` and `Operation`
  // shipped "exported" while `diffSchemaState`'s own parameters and `PlanStep.operation` remained
  // unnameable from this package. Twice during this work a grep for a symbol matched a COMMENT in
  // index.ts and was misread as an export. Only a compiler settles it.
  //
  // This typechecks a consumer that imports ONLY the facade (plus the separately published
  // @blueprime/cross-store subpaths) — never @blueprime/timescaledb-core —
  // so any symbol still needing the transitive dependency is a build failure here.
  run('npm', ['install', '--silent', '--no-audit', '--no-fund', 'typescript@5'], {
    cwd: projectDir,
  });

  writeSmokeFile(
    join(projectDir, 'tsconfig.smoke.json'),
    JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          module: 'nodenext',
          moduleResolution: 'nodenext',
          target: 'es2022',
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
        },
        files: ['type-smoke.ts'],
      },
      null,
      2,
    ),
  );

  writeSmokeFile(
    join(projectDir, 'type-smoke.ts'),
    `
      // Every symbol below MUST come from the one package a user installs.
      import type {
        SchemaStateIR, Plan, PlanStep, PlanAdvisory, DiffOptions, CompiledPlan,
        Operation, OperationKind, OperationSafety, SafetyClass,
        LintFinding, LintSeverity, Analyzer,
        ComposeOptions, ComposedMigration, ComposedStatement, FilteredStatement,
      } from 'typeorm-timescaledb';
      import { generateComposedMigration, renderComposedMigration, renderComposedMigrationSql } from 'typeorm-timescaledb';
      import type { DataSource } from 'typeorm';
      import { diffSchemaState, isEmptyPlan, classifyOperation, compilePlan, lintPlan, ANALYZERS } from 'typeorm-timescaledb';
      // The cross-store subpaths must resolve WITH their types under NodeNext, not only at runtime.
      import { PrismaAdapter, buildFindManySql } from '@blueprime/cross-store/prisma';
      import type { PrismaAdapterOptions, PrismaClientLike } from '@blueprime/cross-store/prisma';
      import { DataSourceAdapter } from '@blueprime/cross-store/typeorm';

      // The documented introspect -> diff -> classify -> compile -> lint workflow, fully annotated.
      declare const current: SchemaStateIR;
      declare const desired: SchemaStateIR;
      const options: DiffOptions = {};

      const plan: Plan = diffSchemaState(current, desired, options);
      const empty: boolean = isEmptyPlan(plan);

      // The sharp edge: naming what is INSIDE a Plan, one level deeper than Plan itself.
      const step: PlanStep | undefined = plan.steps[0];
      const op: Operation | undefined = step?.operation;
      const kind: OperationKind | undefined = op?.kind;
      const safety: OperationSafety | undefined = op ? classifyOperation(op) : undefined;
      const cls: SafetyClass | undefined = safety?.safety;

      // Advisories drive the exit code, so a deploy gate must be able to type them.
      const advisories: readonly PlanAdvisory[] = plan.advisories ?? [];
      const blocking = advisories.filter((a) => a.kind === 'not-expressible');

      const compiled: CompiledPlan = compilePlan(plan);
      const findings: LintFinding[] = lintPlan(plan);
      const sev: LintSeverity | undefined = findings[0]?.severity;
      const rules: readonly Analyzer[] = ANALYZERS;

      void empty; void kind; void cls; void blocking; void compiled; void sev; void rules;

      type XsOpts = PrismaAdapterOptions;
      type XsClient = PrismaClientLike;
      const xsCtors: [typeof PrismaAdapter, typeof DataSourceAdapter, typeof buildFindManySql] = [
        PrismaAdapter, DataSourceAdapter, buildFindManySql,
      ];
      void xsCtors; void (null as unknown as XsOpts | XsClient);

      // M4.5 (#288): the composed migration, annotated end to end from the facade alone.
      async function composed(ds: DataSource): Promise<string> {
        const opts: ComposeOptions = { name: 'Init', mode: 'filter', continuousAggregates: [] };
        const m: ComposedMigration = await generateComposedMigration(ds, opts);
        const first: ComposedStatement | undefined = m.up[0];
        const removed: readonly FilteredStatement[] = m.filtered;
        const notes: readonly PlanAdvisory[] = m.advisories ?? [];
        void first; void removed; void notes;
        return renderComposedMigration(m) + renderComposedMigrationSql(m);
      }
      void composed;
    `,
  );

  run('npx', ['tsc', '-p', 'tsconfig.smoke.json'], { cwd: projectDir });
  console.log('Type-level compile fixture passed (facade-only imports + cross-store subpaths).');

  console.log('Package smoke test passed.');
} finally {
  if (process.env.KEEP_PACKAGE_SMOKE_TMP !== '1') {
    rmSync(tmp, { recursive: true, force: true });
  } else {
    console.log(`Kept package smoke temp directory: ${tmp}`);
  }
}
