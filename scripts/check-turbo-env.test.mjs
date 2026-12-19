import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { envReads, findUndeclared, isDeclaredForTest, run } from './check-turbo-env.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'check-turbo-env.mjs');
const turbo = (env, extra = {}) => ({ tasks: { test: { env } }, ...extra });
const file = (source, name = 'packages/a/test/x.test.ts') => ({ file: name, source });
const names = (src) => [...envReads(src).names].sort();

describe('envReads', () => {
  it('sees every literal access form', () => {
    const src = `
      process.env.A;
      process.env?.B;
      process.env['C'];
      process.env?.["D"];
      (process.env).E;
      const { F, G: renamed, 'H': h } = process.env;
    `;
    expect(names(src)).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
  });

  it('ignores comments, strings and unrelated objects', () => {
    const src = `
      // process.env.IN_COMMENT
      /* process.env.IN_BLOCK */
      const s = 'process.env.IN_STRING';
      const t = \`process.env.IN_TEMPLATE\`;
      other.env.NOPE; env.NOPE2; processes.env.NOPE3;
    `;
    expect(names(src)).toEqual([]);
  });

  it('sees destructuring assignments and reads through type assertions', () => {
    const src = `
      let A, B;
      ({ A, 'B': B } = process.env);
      (process.env as NodeJS.ProcessEnv).C;
      (<any>process.env)['D'];
      (process.env satisfies object).E;
      process.env.F ??= 'x';
      process.env.G += 'y';
    `;
    expect(names(src)).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G']);
  });

  it('does not count writes and deletes as reads', () => {
    const src = `
      process.env.W1 = 'x';
      process.env['W2'] = 'x';
      (process.env as any).W3 = 'x';
      delete process.env.W4;
      delete process.env['W5'];
    `;
    expect(envReads(src)).toEqual({ names: new Set(), unverifiable: [] });
  });

  it('allows a spread copy of the environment for a child process', () => {
    const src = `spawn('node', [], { env: { ...process.env, X_SET: '1' } });`;
    expect(envReads(src)).toEqual({ names: new Set(), unverifiable: [] });
  });

  it('recognises other spellings of process.env as named reads', () => {
    const src = `
      global.process.env.E;
      (process).env.A;
      process['env'].B;
      globalThis.process.env.C;
      (process as any)?.env?.D;
    `;
    expect(names(src)).toEqual(['A', 'B', 'C', 'D', 'E']);
  });

  it('allows unrelated process imports, destructuring and restoring the environment', () => {
    const src = `
      import { cwd } from 'node:process';
      import process from 'node:process';
      const { platform, argv } = process;
      const savedEnv = { ...process.env };
      afterEach(() => { process.env = savedEnv; });
    `;
    expect(envReads(src)).toEqual({ names: new Set(), unverifiable: [] });
  });

  it('fails closed on every other way to reach the environment', () => {
    const cases = [
      'Reflect.get(process.env, "X");',
      'Object.hasOwn(process.env, "X");',
      'execFileSync("node", [], { env: process.env });',
      'const opts = { env: process.env }; opts.env.X;',
      '({} = process.env).X;',
      'const x = ({ A } = process.env).X;',
      'const { env: { X } } = process;',
      'const { env } = process; env.X;',
      'import { env } from "node:process"; env.X;',
      'import * as p from "process"; p.env.X;',
      'import proc from "node:process"; proc.env.X;',
      'const { env } = require("node:process"); env.X;',
      'const proc = require("process"); proc.env.X;',
      'const { ...rest } = process;',
    ];
    for (const src of cases) expect(envReads(src).unverifiable.length, src).toBeGreaterThan(0);
  });

  it('fails closed on aliases and computed keys, however they are wrapped', () => {
    const cases = [
      'const env = process.env; env[key];',
      '(process.env as NodeJS.ProcessEnv)[key];',
      'process.env[key];',
      'const { ...all } = process.env;',
      '({ ...all } = process.env);',
      'const { [k]: v } = process.env;',
    ];
    for (const src of cases) expect(envReads(src).unverifiable, src).toHaveLength(1);
  });

  it('marks computed and rest reads as unverifiable instead of skipping them', () => {
    const { unverifiable } = envReads(
      'const k = "X"; process.env[k]; const { ...all } = process.env;',
    );
    expect(unverifiable).toHaveLength(2);
  });
});

describe('isDeclaredForTest (turbo include/exclude semantics)', () => {
  it('matches exact names and wildcards anywhere in the pattern', () => {
    const t = turbo(['EXACT', 'TIMESCALE_*', '*_URL']);
    expect(isDeclaredForTest(t, 'EXACT')).toBe(true);
    expect(isDeclaredForTest(t, 'TIMESCALE_TOOLKIT_IMAGE')).toBe(true);
    expect(isDeclaredForTest(t, 'DATABASE_URL')).toBe(true);
    expect(isDeclaredForTest(t, 'EXACTLY')).toBe(false);
  });

  it('lets an exclusion beat a wildcard in the same list', () => {
    const t = turbo(['TIMESCALE_*', '!TIMESCALE_TOOLKIT_IMAGE']);
    expect(isDeclaredForTest(t, 'TIMESCALE_TOOLKIT_IMAGE')).toBe(false);
    expect(isDeclaredForTest(t, 'TIMESCALE_IMAGE')).toBe(true);
  });

  it('never treats an exclusion alone as a declaration', () => {
    expect(isDeclaredForTest(turbo(['!SECRET']), 'SECRET')).toBe(false);
  });

  it('honours passThroughEnv and the global lists', () => {
    const t = {
      globalEnv: ['G'],
      globalPassThroughEnv: ['GP'],
      tasks: { test: { env: [], passThroughEnv: ['PT'] } },
    };
    for (const n of ['G', 'GP', 'PT']) expect(isDeclaredForTest(t, n)).toBe(true);
    expect(isDeclaredForTest({}, 'G')).toBe(false);
  });
});

describe('findUndeclared', () => {
  it('reports the #285 case', () => {
    const files = [
      file('const I = process.env.TIMESCALE_IMAGE ?? process.env.TIMESCALE_TOOLKIT_IMAGE;'),
    ];
    expect(findUndeclared(turbo(['TIMESCALE_IMAGE']), files).undeclared).toEqual([
      { name: 'TIMESCALE_TOOLKIT_IMAGE', files: ['packages/a/test/x.test.ts'] },
    ]);
  });

  it('reports a destructured read the regex version missed', () => {
    const files = [file('const { TIMESCALE_TOOLKIT_IMAGE } = process.env;')];
    expect(findUndeclared(turbo(['TIMESCALE_IMAGE']), files).undeclared).toHaveLength(1);
  });

  it('passes once every read is declared', () => {
    const files = [file('process.env.TIMESCALE_IMAGE; process.env.TIMESCALE_TOOLKIT_IMAGE')];
    const result = findUndeclared(turbo(['TIMESCALE_IMAGE', 'TIMESCALE_TOOLKIT_IMAGE']), files);
    expect(result).toEqual({ undeclared: [], unverifiable: [] });
  });

  it('groups files per variable and sorts deterministically', () => {
    const files = [
      file('process.env.B; process.env.A', 'packages/z/test/z.test.ts'),
      file('process.env.A', 'packages/a/test/a.test.ts'),
    ];
    expect(findUndeclared(turbo([]), files).undeclared).toEqual([
      { name: 'A', files: ['packages/a/test/a.test.ts', 'packages/z/test/z.test.ts'] },
      { name: 'B', files: ['packages/z/test/z.test.ts'] },
    ]);
  });
});

describe('run (against a fixture repo)', () => {
  let dir;
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  const fixture = (env, files) => {
    dir = mkdtempSync(join(tmpdir(), 'turbo-env-'));
    writeFileSync(join(dir, 'turbo.json'), JSON.stringify(turbo(env)));
    for (const [rel, src] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), src);
    }
    return dir;
  };
  const quiet = () => {};

  it('scans helpers and configs, not only *.test.* files', () => {
    const root = fixture(['TIMESCALE_IMAGE'], {
      'packages/a/test/helpers/image.ts': 'export const I = process.env.HELPER_ONLY;',
      'packages/a/vitest.config.ts': 'export default { x: process.env.CONFIG_ONLY };',
    });
    const errors = [];
    expect(run(root, quiet, (m) => errors.push(m))).toBe(1);
    expect(errors.join('\n')).toMatch(/CONFIG_ONLY/);
    expect(errors.join('\n')).toMatch(/HELPER_ONLY/);
  });

  it('refuses to pass when there is nothing to scan', () => {
    expect(run(fixture([], { 'packages/.keep': '' }), quiet, quiet)).toBe(1);
  });

  it('fails on a computed read', () => {
    const root = fixture([], { 'packages/a/x.ts': 'const k = "A"; process.env[k];' });
    expect(run(root, quiet, quiet)).toBe(1);
  });
});

describe('CLI entry point', () => {
  let linkDir;
  afterEach(() => linkDir && rmSync(linkDir, { recursive: true, force: true }));

  it('actually runs when invoked through a symlink', (ctx) => {
    linkDir = mkdtempSync(join(tmpdir(), 'turbo-env-link-'));
    const link = join(linkDir, 'check.mjs');
    try {
      symlinkSync(SCRIPT, link);
    } catch (err) {
      // Some platforms (Windows without developer mode) refuse file symlinks; that is not a defect.
      if (err.code === 'EPERM' || err.code === 'EACCES') return ctx.skip();
      throw err;
    }
    const out = execFileSync(process.execPath, [link], { encoding: 'utf8' });
    expect(out).toMatch(/every env read is declared/);
  });

  it('runs and checks the real repository', () => {
    const out = execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    expect(out).toMatch(/^check-turbo-env: \d+ files, every env read is declared/);
  });
});
