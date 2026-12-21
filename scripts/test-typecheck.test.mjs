import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Test files are typechecked (#305).
 *
 * Each package's `tsconfig.json` includes `src/**` only, and vitest strips types without checking
 * them, so a test could assert against a type that no longer exists (a removed field, a missing
 * required property) and stay green forever. Each package now has a `tsconfig.test.json` that its
 * `typecheck` script runs after `tsc -b`. These checks keep that wiring from quietly coming apart:
 * a package added without one, a script that stops running it, or an `include` that stops covering
 * a test file.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const requireFromRoot = createRequire(join(ROOT, 'package.json'));
const tsc = requireFromRoot.resolve('typescript/bin/tsc');
const ts = requireFromRoot('typescript');

const packages = readdirSync(join(ROOT, 'packages'), { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(ROOT, 'packages', d.name, 'tsconfig.json')))
  .map((d) => d.name)
  .sort();

/** Every `.ts` file under `dir`, recursively, as absolute paths. */
function tsFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return tsFiles(p);
    return e.name.endsWith('.ts') ? [p] : [];
  });
}

describe('test files are typechecked (#305)', () => {
  it('finds the packages (the checks below cannot pass vacuously)', () => {
    expect(packages).toEqual(['core', 'cross-store', 'typeorm']);
  });

  it('the root typecheck runs every package typecheck through turbo', () => {
    expect(readJson(join(ROOT, 'package.json')).scripts.typecheck).toBe('turbo run typecheck');
    const turbo = readJson(join(ROOT, 'turbo.json'));
    expect(turbo.tasks.typecheck).toBeDefined();
    // Every package tsconfig extends the shared base, which lives outside each package; without
    // this a changed compiler option would be answered from turbo's cache.
    expect(turbo.globalDependencies).toContain('tsconfig.base.json');
    // The CI job (and ci-local, which runs the same steps) calls it.
    expect(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')).toMatch(
      /^\s+- run: pnpm typecheck$/m,
    );
  });

  for (const pkg of packages) {
    describe(pkg, () => {
      const dir = join(ROOT, 'packages', pkg);

      it('has a no-emit tsconfig.test.json covering src and test', () => {
        const cfg = readJson(join(dir, 'tsconfig.test.json'));
        expect(cfg.extends).toBe('../../tsconfig.base.json');
        expect(cfg.compilerOptions.noEmit).toBe(true);
        expect(cfg.include).toEqual(expect.arrayContaining(['src/**/*', 'test/**/*']));
        expect(cfg.exclude).toBeUndefined();
      });

      it('runs it from the package typecheck script, after the build check', () => {
        expect(readJson(join(dir, 'package.json')).scripts.typecheck).toBe(
          'tsc -b && tsc -p tsconfig.test.json',
        );
      });

      it('lists every file its tests import from another package as a turbo typecheck input', () => {
        // Turbo's `^build` dependency only covers workspace dependencies. A test that reaches into
        // another package's test helpers by relative path would otherwise get a cached green
        // typecheck after that helper's signature changed.
        const outside = new Set();
        for (const f of tsFiles(join(dir, 'test'))) {
          const src = readFileSync(f, 'utf8');
          // TypeScript's own import scanner, so a `from '...'` inside a template string (generated
          // code some tests write to disk) is not mistaken for an import.
          for (const { fileName: spec } of ts.preProcessFile(src, true, true).importedFiles) {
            if (!spec.startsWith('.')) continue;
            const target = relative(ROOT, join(dirname(f), spec))
              .split(sep)
              .join('/');
            if (!target.startsWith(`packages/${pkg}/`)) outside.add(dirname(target));
          }
        }
        if (outside.size === 0) return;
        const turbo = readJson(join(dir, 'turbo.json'));
        expect(turbo.extends).toEqual(['//']);
        const inputs = turbo.tasks.typecheck.inputs;
        expect(inputs).toContain('$TURBO_DEFAULT$');
        for (const d of outside) expect(inputs).toContain(`$TURBO_ROOT$/${d}/**`);
      });

      it('puts every test file, support files included, into the checked program', () => {
        const listed = new Set(
          execFileSync(process.execPath, [tsc, '-p', 'tsconfig.test.json', '--listFilesOnly'], {
            cwd: dir,
            encoding: 'utf8',
          })
            .split(/\r?\n/)
            .filter(Boolean)
            .map((f) => relative(ROOT, f).split(sep).join('/')),
        );
        const tests = tsFiles(join(dir, 'test')).map((f) => relative(ROOT, f).split(sep).join('/'));
        expect(tests.length).toBeGreaterThan(0);
        expect(tests.filter((t) => !listed.has(t))).toEqual([]);
      });
    });
  }
});
