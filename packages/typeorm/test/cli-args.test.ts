import { describe, expect, it } from 'vitest';
import { parseArgs, CliError, USAGE } from '../src/cli/index.js';

describe('parseArgs', () => {
  it('parses a command with the required -d option and defaults outDir', () => {
    const a = parseArgs(['generate', '-d', 'src/data-source.ts']);
    expect(a.command).toBe('generate');
    expect(a.dataSource).toBe('src/data-source.ts');
    expect(a.outDir).toBe('migrations');
    expect(a.name).toBeUndefined();
    expect(a.output).toBe('ts');
  });

  it('parses --output ts|sql and defaults to ts', () => {
    expect(parseArgs(['generate', '-d', 'ds.ts']).output).toBe('ts');
    expect(parseArgs(['generate', '-d', 'ds.ts', '--output', 'sql']).output).toBe('sql');
    expect(parseArgs(['generate', '-d', 'ds.ts', '--output=ts']).output).toBe('ts');
  });

  it('throws on an invalid --output value', () => {
    expect(() => parseArgs(['generate', '-d', 'ds.ts', '--output', 'json'])).toThrow(CliError);
    expect(() => parseArgs(['generate', '-d', 'ds.ts', '--output', 'json'])).toThrow(
      // Message widened from "Invalid --output" now that the value can also come from a
      // config file, where blaming a flag the user never typed would be misleading.
      /Invalid output format/,
    );
  });

  it('supports long flags, -o/-n, and --flag=value', () => {
    const a = parseArgs([
      'generate',
      '--dataSource=src/ds.ts',
      '-o',
      'db/migrations',
      '--name',
      'InitHypertables',
    ]);
    expect(a.dataSource).toBe('src/ds.ts');
    expect(a.outDir).toBe('db/migrations');
    expect(a.name).toBe('InitHypertables');
  });

  it('parses run / revert / status / check', () => {
    for (const c of ['run', 'revert', 'status', 'check'] as const) {
      expect(parseArgs([c, '-d', 'ds.ts']).command).toBe(c);
    }
  });

  it('throws on no command', () => {
    expect(() => parseArgs([])).toThrow(CliError);
  });

  it('throws on an unknown command', () => {
    expect(() => parseArgs(['migrate', '-d', 'ds.ts'])).toThrow(CliError);
  });

  it('throws when -d is missing', () => {
    expect(() => parseArgs(['generate'])).toThrow(/dataSource/);
  });

  it('throws on an unknown option', () => {
    expect(() => parseArgs(['generate', '-d', 'ds.ts', '--bogus', 'x'])).toThrow(CliError);
  });

  it('throws when an option is missing its value', () => {
    expect(() => parseArgs(['generate', '-d'])).toThrow(/requires a value/);
    expect(() => parseArgs(['generate', '--name='])).toThrow(/requires a value/);
  });
});

describe('parseArgs — file-output flags are refused on verbs that write no file', () => {
  // The safety flags already refused to be silently ignored, with the rationale that "silently
  // ignoring them would let someone believe they had authorized something they had not". The same
  // reasoning covers where output GOES: `check -o build/migrations` was accepted and dropped,
  // leaving the user believing they had configured an output location.
  it.each([
    ['-o', 'build/migrations'],
    ['--outDir', 'build/migrations'],
    ['-n', 'MyName'],
    ['--output', 'sql'],
  ])('rejects %s on check', (flag, value) => {
    expect(() => parseArgs(['check', '-d', 'ds.ts', flag, value])).toThrow(CliError);
  });

  it.each([['generate'], ['pull'], ['mix', '--apply']])(
    'still accepts them, and keeps their values, on %s',
    (...verb) => {
      // Asserting only "does not throw" would pass a regression that accepted the flags and then
      // dropped their values — losing -o writes the migration to the default directory.
      expect(
        parseArgs([...verb, '-d', 'ds.ts', '-o', 'out', '-n', 'N', '--output', 'sql']),
      ).toMatchObject({ outDir: 'out', name: 'N', output: 'sql' });
    },
  );

  it.each([
    ['-o', 'out'],
    ['--outDir', 'out'],
    ['-n', 'N'],
    ['--name', 'N'],
    ['--output', 'sql'],
  ])('refuses %s on a mix PREVIEW, which writes no file (#298)', (flag, value) => {
    expect(() => parseArgs(['mix', '-d', 'ds.ts', flag, value])).toThrow(
      /only takes effect on 'mix --apply'/,
    );
  });

  it('does NOT refuse a config-file outDir on a mix preview', () => {
    expect(() =>
      parseArgs(['mix', '-d', 'ds.ts'], { outDir: 'from-config', output: 'sql' }),
    ).not.toThrow();
  });

  it('does NOT reject a value that came from the config file rather than the command line', () => {
    // A project config legitimately sets outDir for `generate`; erroring because the user then ran
    // `check` in that project would be obnoxious. The guard is about what was typed just now.
    expect(() => parseArgs(['check', '-d', 'ds.ts'], { outDir: 'migrations' })).not.toThrow();
  });
});

describe('--cagg-recreate', () => {
  it('defaults to advise', () => {
    expect(parseArgs(['check', '-d', 'ds.ts']).continuousAggregateRecreate).toBe('advise');
  });

  it.each(['advise', 'plan', 'apply'])('accepts %s', (mode) => {
    expect(
      parseArgs(['push', '-d', 'ds.ts', '--cagg-recreate', mode]).continuousAggregateRecreate,
    ).toBe(mode);
  });

  it('THROWS on a typo rather than silently meaning advise', () => {
    // Deliberately stricter than --output, which falls back to `ts`. This flag decides whether a
    // data-discarding step may be emitted, so `--cagg-recreate aply` quietly doing nothing is the
    // failure where the user believes they configured something and did not.
    expect(() => parseArgs(['push', '-d', 'ds.ts', '--cagg-recreate', 'aply'])).toThrow(
      /Unknown --cagg-recreate value/,
    );
  });
});

describe('--cagg-recreate: verbs that ignore it (#230 review)', () => {
  it.each(['generate', 'run', 'revert', 'status', 'pull'])(
    'REJECTS the flag on %s rather than silently ignoring it',
    (cmd) => {
      expect(() => parseArgs([cmd, '-d', 'ds.ts', '--cagg-recreate', 'plan'])).toThrow(
        /--cagg-recreate is not used by/,
      );
    },
  );

  it.each(['check', 'push', 'mix'])('accepts it on %s, which does consult it', (cmd) => {
    expect(
      parseArgs([cmd, '-d', 'ds.ts', '--cagg-recreate', 'plan']).continuousAggregateRecreate,
    ).toBe('plan');
  });

  it('names generate explicitly, since the docs used to claim it could show the step', () => {
    expect(() => parseArgs(['generate', '-d', 'ds.ts', '--cagg-recreate', 'plan'])).toThrow(
      /desired-state-only and never diffs/,
    );
  });
});

describe('a value-taking flag never swallows the following option', () => {
  // Regression: `push --cagg-recreate --allow-refused -d ds.ts` read `--allow-refused` AS the mode.
  // It failed closed on mode validation, so nothing destructive could happen — but it blamed the
  // wrong token and silently dropped the second safety gate from the command line, which is the
  // exact hazard BOOLEAN_FLAGS was introduced to prevent in the other direction.
  it('rejects --cagg-recreate followed by another flag, naming the real culprit', () => {
    expect(() => parseArgs(['push', '--cagg-recreate', '--allow-refused', '-d', 'ds.ts'])).toThrow(
      CliError,
    );
    expect(() => parseArgs(['push', '--cagg-recreate', '--allow-refused', '-d', 'ds.ts'])).toThrow(
      /next token is another option \(--allow-refused\)/,
    );
  });

  it('does not let --cagg-recreate eat -d, which previously orphaned the datasource', () => {
    expect(() => parseArgs(['push', '--cagg-recreate', '-d', 'ds.ts'])).toThrow(
      /next token is another option \(-d\)/,
    );
  });

  it('still accepts a legitimate value, and --flag=-value for one starting with a dash', () => {
    expect(
      parseArgs(['push', '--cagg-recreate', 'plan', '-d', 'ds.ts']).continuousAggregateRecreate,
    ).toBe('plan');
    expect(parseArgs(['generate', '-d', 'ds.ts', '--name=-leading-dash']).name).toBe(
      '-leading-dash',
    );
  });

  it('leaves a bare "-" usable as a value, since it is not an option', () => {
    expect(parseArgs(['generate', '-d', '-']).dataSource).toBe('-');
  });
});

describe('parseArgs — --with-typeorm / --strict (#292)', () => {
  it('defaults both off', () => {
    const a = parseArgs(['generate', '-d', 'ds.ts']);
    expect(a.withTypeorm).toBe(false);
    expect(a.strict).toBe(false);
  });

  it('turns on --with-typeorm for generate, and --strict with it', () => {
    expect(parseArgs(['generate', '-d', 'ds.ts', '--with-typeorm']).withTypeorm).toBe(true);
    const a = parseArgs(['generate', '--with-typeorm', '--strict', '-d', 'ds.ts']);
    expect([a.withTypeorm, a.strict]).toEqual([true, true]);
  });

  it('does not let a boolean flag swallow the next option', () => {
    const a = parseArgs(['generate', '--with-typeorm', '-d', 'ds.ts', '--output', 'sql']);
    expect([a.dataSource, a.output, a.withTypeorm]).toEqual(['ds.ts', 'sql', true]);
  });

  it('rejects --with-typeorm=<value>', () => {
    expect(() => parseArgs(['generate', '-d', 'ds.ts', '--with-typeorm=true'])).toThrow(
      /--with-typeorm does not take a value/,
    );
  });

  it.each(['run', 'revert', 'status', 'check', 'push', 'pull', 'mix'])(
    'rejects --with-typeorm on %s',
    (verb) => {
      expect(() => parseArgs([verb, '-d', 'ds.ts', '--with-typeorm'])).toThrow(
        /--with-typeorm is only valid for 'generate'/,
      );
    },
  );

  it('rejects --strict without --with-typeorm, and on other verbs', () => {
    expect(() => parseArgs(['generate', '-d', 'ds.ts', '--strict'])).toThrow(
      /--strict is only valid for 'generate --with-typeorm'/,
    );
    expect(() => parseArgs(['push', '-d', 'ds.ts', '--strict'])).toThrow(
      /--strict is only valid for 'generate --with-typeorm'/,
    );
  });

  it('takes withTypeorm from the config file for generate only, without rejecting other verbs', () => {
    const config = { dataSource: 'ds.ts', withTypeorm: true };
    expect(parseArgs(['generate'], config).withTypeorm).toBe(true);
    expect(parseArgs(['generate', '--strict'], config).strict).toBe(true);
    expect(parseArgs(['status'], config).withTypeorm).toBe(false);
    expect(() => parseArgs(['status', '--strict'], config)).toThrow(/--strict is only valid/);
  });

  it('lists both flags in the usage text', () => {
    expect(USAGE).toMatch(/--with-typeorm/);
    expect(USAGE).toMatch(/--strict/);
  });
});
