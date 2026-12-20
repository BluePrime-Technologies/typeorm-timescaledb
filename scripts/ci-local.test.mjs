import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canonicalPath,
  classifyJobs,
  exitCodeFor,
  expandMatrix,
  findUncoverable,
  nodeMajor,
  planCell,
  resolveNodeBinDir,
  stepBaseEnv,
  stepNeedsDocker,
  stepsFor,
  subst,
  validateMatrix,
  withoutGitLocalEnv,
} from './ci-local-lib.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'ci-local.mjs');
const MAJOR = process.versions.node.split('.')[0];
const sortCells = (cells) => cells.map((c) => JSON.stringify(c)).sort();
const GIT_LOCAL_VARS = spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' })
  .stdout.split('\n')
  .filter(Boolean);
// The test's own git calls must not be redirected by an inherited GIT_DIR either.
const cleanEnv = withoutGitLocalEnv(process.env, GIT_LOCAL_VARS);

describe('expandMatrix (GitHub semantics)', () => {
  it('is the cartesian product of the non-include/exclude keys', () => {
    expect(sortCells(expandMatrix({ os: ['a', 'b'], node: [20, 22] }))).toEqual(
      sortCells([
        { os: 'a', node: 20 },
        { os: 'a', node: 22 },
        { os: 'b', node: 20 },
        { os: 'b', node: 22 },
      ]),
    );
  });

  it('applies exclude, including partial entries', () => {
    const cells = expandMatrix({
      os: ['a', 'b'],
      node: [20, 22],
      exclude: [{ os: 'a', node: 20 }, { os: 'b' }],
    });
    expect(cells).toEqual([{ os: 'a', node: 22 }]);
  });

  it('reproduces the GitHub documentation example for include', () => {
    // docs.github.com — "Expanding or adding matrix configurations".
    const cells = expandMatrix({
      fruit: ['apple', 'pear'],
      animal: ['cat', 'dog'],
      include: [
        { color: 'green' },
        { color: 'pink', animal: 'cat' },
        { fruit: 'apple', shape: 'circle' },
        { fruit: 'banana' },
        { fruit: 'banana', animal: 'cat' },
      ],
    });
    expect(sortCells(cells)).toEqual(
      sortCells([
        { fruit: 'apple', animal: 'cat', color: 'pink', shape: 'circle' },
        { fruit: 'apple', animal: 'dog', color: 'green', shape: 'circle' },
        { fruit: 'pear', animal: 'cat', color: 'pink' },
        { fruit: 'pear', animal: 'dog', color: 'green' },
        { fruit: 'banana' },
        { fruit: 'banana', animal: 'cat' },
      ]),
    );
  });

  it('merges an include into matching cells instead of appending a partial cell', () => {
    const cells = expandMatrix({ node: [20, 22], include: [{ node: 22, experimental: true }] });
    expect(cells).toEqual([{ node: 20 }, { node: 22, experimental: true }]);
  });

  it('appends an include that conflicts with every original value', () => {
    const cells = expandMatrix({ node: [22], db: ['x'], include: [{ node: 22, db: 'y' }] });
    expect(cells).toEqual([
      { node: 22, db: 'x' },
      { node: 22, db: 'y' },
    ]);
  });

  it('lets an include add back a combination that exclude removed', () => {
    expect(expandMatrix({ node: [22], exclude: [{ node: 22 }], include: [{ node: 22 }] })).toEqual([
      { node: 22 },
    ]);
  });

  it('is ZERO cells, not a fabricated empty one, when everything is excluded or an axis is empty', () => {
    expect(expandMatrix({ node: [22], exclude: [{ node: 22 }] })).toEqual([]);
    expect(expandMatrix({ node: [] })).toEqual([]);
  });

  it('treats an include-only matrix as one cell per entry', () => {
    expect(expandMatrix({ include: [{ a: 1 }, { a: 2 }] })).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it('is a single empty cell for a job without a matrix', () => {
    expect(expandMatrix(undefined)).toEqual([{}]);
    expect(expandMatrix({})).toEqual([{}]);
  });

  it('expands an integration-style matrix (3 axes + 3 non-merging includes) to 11 cells', () => {
    const cells = expandMatrix({
      node: [22, 24],
      typeorm: ['0.3.20', '1.0.0'],
      timescaledb: ['2.18.0-pg16', '2.29.1-pg17'],
      include: [
        { node: 22, typeorm: '1.0.0', timescaledb: '2.19.0-pg16' },
        { node: 22, typeorm: '1.0.0', timescaledb: '2.26.0-pg17' },
        { node: 22, typeorm: '1.0.0', timescaledb: '2.29.1-pg18' },
      ],
    });
    expect(cells).toHaveLength(11);
  });
});

describe('subst / nodeMajor', () => {
  it('replaces matrix expressions and leaves others alone', () => {
    expect(subst('v${{ matrix.node }} ${{matrix.x}} ${{ github.sha }}', { node: 22 })).toBe(
      'v22  ${{ github.sha }}',
    );
  });

  it('accepts only specs that name one major exactly', () => {
    expect(['22', '22.x', ' 20 '].map(nodeMajor)).toEqual(['22', '22', '20']);
    // A minor/patch pin would be "satisfied" by any local 22.x — refused rather than mis-certified.
    for (const spec of ['22.12', '22.12.0', 'lts/*', 'node', '>=22', '${{ inputs.node }}', '']) {
      expect(nodeMajor(spec), spec).toBeUndefined();
    }
  });
});

describe('stepsFor', () => {
  const job = {
    env: { JOB: 'j', OVERRIDE: 'job' },
    defaults: { run: { 'working-directory': 'from-job' } },
    steps: [
      { uses: 'actions/checkout@v4' },
      { uses: 'actions/setup-node@v4', with: { 'node-version': 22 } },
      { run: 'pnpm build' },
      { uses: 'actions/setup-node@v4', with: { 'node-version': '${{ matrix.node }}.x' } },
      { name: 'pull', run: 'docker pull img:${{ matrix.db }}', 'working-directory': 'pkg' },
      { run: 'pnpm test', env: { TIMESCALE_IMAGE: 'img:${{ matrix.db }}', OVERRIDE: 'step' } },
    ],
  };
  const wf = { env: { WF: 'w', OVERRIDE: 'wf' }, defaults: { run: { shell: 'bash' } } };

  it('switches the runtime at each setup-node and substitutes the cell', () => {
    const steps = stepsFor(wf, job, { node: 20, db: 'x' }, '26');
    expect(steps.map((s) => s.runtime)).toEqual(['22', '20', '20']);
    expect(steps[1]).toMatchObject({ name: 'pull', script: 'docker pull img:x' });
  });

  it('applies env precedence workflow < job < step', () => {
    const steps = stepsFor(wf, job, { node: 20, db: 'x' }, '26');
    expect(steps[0].env).toEqual({ WF: 'w', JOB: 'j', OVERRIDE: 'job' });
    expect(steps[2].env).toEqual({
      WF: 'w',
      JOB: 'j',
      OVERRIDE: 'step',
      TIMESCALE_IMAGE: 'img:x',
    });
  });

  it('applies defaults.run precedence step > job > workflow', () => {
    const steps = stepsFor(wf, job, { node: 20, db: 'x' }, '26');
    expect(steps.map((s) => s.workingDirectory)).toEqual(['from-job', 'pkg', 'from-job']);
    // The workflow default `shell: bash` means pipefail, exactly as GitHub runs it.
    expect(steps.map((s) => s.pipefail)).toEqual([true, true, true]);
    expect(stepsFor({}, { steps: [{ run: 'x' }] }, {}, '22')[0].pipefail).toBe(false);
  });

  it('marks the Docker-dependent steps (a heuristic)', () => {
    expect(stepsFor(wf, job, { node: 20, db: 'x' }, '26').map((s) => s.needsDocker)).toEqual([
      false,
      true,
      true,
    ]);
    expect(stepNeedsDocker({ script: 'echo dockerfile', env: {} })).toBe(false);
  });
});

describe('classifyJobs', () => {
  it('derives scheduled from the job if:, and fast from cost', () => {
    const r = classifyJobs({
      jobs: {
        a: { steps: [{ run: 'x' }] },
        b: { steps: [{ run: 'x', env: { TIMESCALE_IMAGE: 'i' } }] },
        c: { if: "github.event_name == 'schedule'", steps: [] },
      },
    });
    expect(r).toEqual({
      a: { scheduled: false, fast: true },
      b: { scheduled: false, fast: false },
      c: { scheduled: true, fast: false },
    });
  });
});

describe('findUncoverable', () => {
  it("is empty for this repository's workflow", () => {
    const r = spawnSync(
      'python3',
      [
        '-c',
        'import yaml,json,sys; print(json.dumps(yaml.load(open(sys.argv[1]), Loader=yaml.BaseLoader)))',
        join(dirname(SCRIPT), '..', '.github/workflows/ci.yml'),
      ],
      { encoding: 'utf8' },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(findUncoverable(JSON.parse(r.stdout))).toEqual([]);
  });

  it('reports work it cannot reproduce', () => {
    const U = 'ubuntu-latest';
    const problems = findUncoverable({
      defaults: { run: { shell: 'sh' } },
      jobs: {
        a: { 'runs-on': U, services: { db: {} }, steps: [{ run: 'x' }] },
        b: { 'runs-on': U, container: 'x', steps: [{ run: 'x' }] },
        c: { 'runs-on': U, steps: [{ uses: 'some/action@v1' }, { run: 'x', if: 'always()' }] },
        d: {
          'runs-on': U,
          steps: [{ run: 'echo ${{ github.sha }}' }, { run: 'x', shell: 'pwsh' }],
        },
        e: { 'runs-on': U, if: "github.ref == 'refs/heads/main'", steps: [{ run: 'x' }] },
        f: { uses: './.github/workflows/other.yml' },
        g: { 'runs-on': U, steps: [{ uses: 'actions/checkout@v4' }] },
        h: {
          'runs-on': U,
          strategy: { matrix: { n: [1], exclude: [{ n: 1 }] } },
          steps: [{ run: 'x' }],
        },
        i: {
          'runs-on': U,
          steps: [
            { uses: 'actions/setup-node@v4', with: { 'node-version': '${{ inputs.node }}' } },
            { run: 'x' },
          ],
        },
        j: {
          'runs-on': U,
          steps: [{ uses: 'actions/setup-node@v4', with: { 'node-version-file': '.nvmrc' } }],
        },
        k: { 'runs-on': U, defaults: { run: { shell: 'python' } }, steps: [{ run: 'x' }] },
        l: {
          'runs-on': U,
          strategy: { matrix: '${{ fromJSON(needs.plan.outputs.matrix) }}' },
          steps: [{ run: 'x' }],
        },
        m: {
          'runs-on': U,
          steps: [
            { uses: 'actions/checkout@v4', with: { repository: 'other/repo', 'fetch-depth': 0 } },
            { run: 'x' },
          ],
        },
        n: { 'runs-on': 'macos-latest', steps: [{ run: 'x' }] },
        o: { 'runs-on': U, steps: [{ run: 'echo v=1 >> "$GITHUB_ENV"' }, { run: false }] },
        p: {
          'runs-on': U,
          'timeout-minutes': '5',
          'continue-on-error': 'true',
          steps: [{ run: 'x', 'continue-on-error': 'true', 'timeout-minutes': '1' }],
        },
      },
    });
    expect(problems).toEqual([
      'workflow: defaults.run.shell sh',
      'a: has a services: block',
      'b: runs in a job container:',
      'c: step uses some/action',
      'c: step "x" has an if:',
      'd: step "x" uses shell: pwsh',
      'd: step "echo ${{ github.sha }}" uses an expression other than matrix.*',
      'e: has a job-level if: this script cannot evaluate',
      'f: calls a reusable workflow (./.github/workflows/other.yml)',
      'g: has no run: steps to execute',
      'h: its matrix expands to no cells',
      'i: setup-node version "${{ inputs.node }}" is not a plain Node major',
      'j: actions/setup-node with "node-version-file:"',
      'j: setup-node uses node-version-file',
      'j: has no run: steps to execute',
      'k: defaults.run.shell python',
      'l: its matrix is not a literal mapping (a dynamic matrix?)',
      'm: actions/checkout with "repository:"',
      'm: actions/checkout with fetch-depth: 0 (only 1 is reproduced)',
      'n: runs-on "macos-latest" is not an ubuntu-* runner',
      'o: step "echo v=1 >> "$GITHUB_ENV"" uses a workflow file command (GITHUB_ENV etc.)',
      'o: step "false" has a run: that is not a string',
      'p: has timeout-minutes',
      'p: step "x" has continue-on-error',
      'p: step "x" has timeout-minutes',
    ]);
  });
});

describe('actions/checkout fetch-depth', () => {
  const wf = (withInputs) => ({
    jobs: {
      a: {
        'runs-on': 'ubuntu-latest',
        steps: [{ uses: 'actions/checkout@v4', with: withInputs }, { run: 'x' }],
      },
    },
  });
  it('accepts the default depth, which is what the parentless snapshot reproduces', () => {
    expect(findUncoverable(wf(undefined))).toEqual([]);
    expect(findUncoverable(wf({ 'fetch-depth': 1 }))).toEqual([]);
    expect(findUncoverable(wf({ 'fetch-depth': '1' }))).toEqual([]);
  });
  it('refuses any other depth: full or deeper history is not reproduced', () => {
    for (const depth of [0, '0', 2, 50]) {
      expect(findUncoverable(wf({ 'fetch-depth': depth }))).toEqual([
        `a: actions/checkout with fetch-depth: ${depth} (only 1 is reproduced)`,
      ]);
    }
  });
});

describe('validateMatrix', () => {
  it('accepts a literal matrix and rejects every dynamic or malformed form', () => {
    expect(validateMatrix(undefined)).toEqual([]);
    expect(validateMatrix({ a: [1], include: [{ a: 2 }], exclude: [{ a: 1 }] })).toEqual([]);
    expect(validateMatrix('${{ fromJSON(x) }}')).toEqual([
      'its matrix is not a literal mapping (a dynamic matrix?)',
    ]);
    expect(validateMatrix({ a: '${{ fromJSON(x) }}' })).toEqual([
      'its matrix uses an expression',
      'its matrix axis "a" is not a list',
    ]);
    expect(validateMatrix({ a: [1], include: '${{ x }}' })).toEqual([
      'its matrix uses an expression',
      'its matrix include is not a list of mappings',
    ]);
    expect(validateMatrix({ a: [1], exclude: [1] })).toEqual([
      'its matrix exclude is not a list of mappings',
    ]);
  });
});

describe('resolveNodeBinDir', () => {
  const fsOf = (files) => ({
    exists: (p) => files.some((f) => f === p || f.startsWith(`${p}/`)),
    list: (dir) => [
      ...new Set(
        files
          .filter((f) => f.startsWith(`${dir}/`))
          .map((f) => f.slice(dir.length + 1).split('/')[0]),
      ),
    ],
  });
  const probe = (p) => `v${/v(\d+\.\d+\.\d+)/.exec(p)[1]}`;

  it('prefers the override, then the newest nvm install of that major', () => {
    const files = [
      '/n/versions/node/v20.1.0/bin/node',
      '/n/versions/node/v20.19.2/bin/node',
      '/n/versions/node/v22.1.0/bin/node',
    ];
    expect(resolveNodeBinDir('20', { env: { NVM_DIR: '/n' }, probe, ...fsOf(files) })).toBe(
      '/n/versions/node/v20.19.2/bin',
    );
    expect(
      resolveNodeBinDir('20', {
        env: { NVM_DIR: '/n', CI_LOCAL_NODE_20: '/o/bin/node' },
        probe: (p) => (p === '/o/bin/node' ? 'v20.20.0' : probe(p)),
        ...fsOf([...files, '/o/bin/node']),
      }),
    ).toBe('/o/bin');
  });

  it('makes a relative override absolute against the repository, not the step directory', () => {
    expect(
      resolveNodeBinDir('20', {
        env: { CI_LOCAL_NODE_20: 'tools/node20/bin' },
        cwd: '/repo',
        probe: () => 'v20.1.0',
        ...fsOf(['/repo/tools/node20/bin/node']),
      }),
    ).toBe('/repo/tools/node20/bin');
  });

  it('rejects a binary whose real major differs from its label, and a non-numeric major', () => {
    expect(
      resolveNodeBinDir('24', {
        env: { CI_LOCAL_NODE_24: '/o/bin' },
        probe: () => 'v26.0.0',
        ...fsOf(['/o/bin/node']),
      }),
    ).toBeUndefined();
    expect(resolveNodeBinDir('.*', { env: {}, probe, ...fsOf([]) })).toBeUndefined();
  });
});

describe('planCell', () => {
  const step = (o) => ({
    name: 's',
    script: 'x',
    env: {},
    needsDocker: false,
    runtime: '22',
    ...o,
  });

  it('runs on the host, on this Node or a local Node of the requested major', () => {
    const plan = planCell([step({}), step({ runtime: '20', needsDocker: true })], {
      currentMajor: '22',
      currentBinDir: '/n22/bin',
      resolveNode: (m) => (m === '20' ? '/n20/bin' : undefined),
      haveDocker: true,
    });
    // The current Node is pinned on PATH too, not left to whatever `node` PATH finds first.
    expect(plan.steps.map((s) => s.binDir)).toEqual(['/n22/bin', '/n20/bin']);
  });

  it('is unrunnable, never half-run or containerised, when a runtime or Docker is missing', () => {
    const noNode = planCell([step({}), step({ runtime: '24' })], {
      currentMajor: '22',
      resolveNode: () => undefined,
      haveDocker: true,
    });
    expect(noNode.unrunnable).toMatch(/needs Node 24.*nvm install 24.*CI_LOCAL_NODE_24/);
    const noDocker = planCell([step({}), step({ needsDocker: true })], {
      currentMajor: '22',
      resolveNode: () => undefined,
      haveDocker: false,
    });
    expect(noDocker.unrunnable).toMatch(/Docker, which is not running/);
  });
});

describe('canonicalPath', () => {
  it('resolves symlinks, through the nearest existing ancestor for a missing tail', () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), 'ci-local-canon-')));
    const link = `${real}-link`;
    symlinkSync(real, link);
    try {
      expect(canonicalPath(link)).toBe(real);
      expect(canonicalPath(join(link, 'not', 'yet'))).toBe(join(real, 'not', 'yet'));
    } finally {
      rmSync(link, { force: true });
      rmSync(real, { recursive: true, force: true });
    }
  });
});

describe('stepBaseEnv', () => {
  it('resolves `link/..` against the link TARGET, as the filesystem does', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'ci-local-dotdot-')));
    const repo = join(base, 'repo');
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
    mkdirSync(join(base, 'tools'));
    symlinkSync(join(repo, 'scripts'), join(base, 'tools/link'));
    try {
      const sneaky = `${base}/tools/link/../node_modules/.bin`;
      expect(canonicalPath(sneaky)).toBe(join(repo, 'node_modules/.bin'));
      const env = stepBaseEnv({ PATH: `${sneaky}:/usr/bin` }, { gitLocalVars: [], repoRoot: repo });
      expect(env.PATH).toBe('/usr/bin');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('drops a PATH entry that reaches the checkout through a symlink', () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), 'ci-local-symrepo-')));
    const link = `${real}-link`;
    symlinkSync(real, link);
    try {
      const env = stepBaseEnv(
        {
          PATH: [join(link, 'node_modules/.bin'), join(link, 'missing/bin'), '/usr/bin'].join(':'),
        },
        { gitLocalVars: [], repoRoot: real },
      );
      expect(env.PATH).toBe('/usr/bin');
    } finally {
      rmSync(link, { force: true });
      rmSync(real, { recursive: true, force: true });
    }
  });

  it('strips everything that points back at the checkout or an outer runner', () => {
    const env = stepBaseEnv(
      {
        PATH: ['/repo/node_modules/.bin', '/repo', '/usr/bin', '', '/repo-other/bin'].join(':'),
        INIT_CWD: '/repo',
        npm_package_json: '/repo/package.json',
        npm_config_local_prefix: '/repo',
        PNPM_SCRIPT_SRC_DIR: '/repo',
        PNPM_HOME: '/home/u/.pnpm',
        GITHUB_ENV: '/runner/env',
        GITHUB_OUTPUT: '/runner/out',
        GIT_DIR: '/repo/.git',
        GITHUB_WORKSPACE: '/repo',
        RUNNER_TEMP: '/runner/tmp',
        BASH_ENV: '/repo/init.sh',
        ENV: '/repo/init.sh',
        NODE_V8_COVERAGE: '/repo/coverage',
        GIT_TRACE: '/repo/git.log',
        GIT_TRACE2_EVENT: '/repo/trace2',
        HOME: '/home/u',
      },
      { gitLocalVars: ['GIT_DIR'], repoRoot: '/repo' },
    );
    expect(env).toEqual({
      PATH: '/usr/bin:/repo-other/bin',
      PNPM_HOME: '/home/u/.pnpm',
      HOME: '/home/u',
    });
  });
});

describe('withoutGitLocalEnv / exitCodeFor', () => {
  it('drops the variables that would redirect git', () => {
    expect(
      withoutGitLocalEnv({ GIT_DIR: '/x', GIT_INDEX_FILE: '/i', PATH: '/p' }, [
        'GIT_DIR',
        'GIT_INDEX_FILE',
      ]),
    ).toEqual({ PATH: '/p' });
  });

  it('fails on FAIL, is 3 on incomplete coverage unless allowed, else 0', () => {
    const r = (status, unrunnable = []) => ({ status, unrunnable });
    expect(exitCodeFor([r('PASS'), r('FAIL')])).toBe(1);
    expect(exitCodeFor([r('PASS'), r('SKIPPED')])).toBe(3);
    expect(exitCodeFor([r('PASS', [{ cell: 'x', reason: 'y' }])])).toBe(3);
    expect(exitCodeFor([r('SKIPPED')], { allowSkip: true })).toBe(0);
    expect(exitCodeFor([r('FAIL'), r('SKIPPED')], { allowSkip: true })).toBe(1);
    expect(exitCodeFor([r('PASS')])).toBe(0);
  });
});

// End to end, against a throwaway repository with a fixture workflow.
describe('ci-local CLI', () => {
  const dirs = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const tmp = (prefix) => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(d);
    return d;
  };
  // Hermetic git for the TEST's own calls: no system/global config, no templates, no hooks — the
  // developer's setup must neither break the fixture nor trip the hook sentinels below.
  const hermetic = { ...cleanEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const gitIn = (cwd, ...args) => {
    const r = spawnSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd, encoding: 'utf8', env: hermetic },
    );
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };
  const fixture = (workflowYaml) => {
    const dir = tmp('ci-local-test-');
    mkdirSync(join(dir, '.github/workflows'), { recursive: true });
    writeFileSync(join(dir, '.github/workflows/ci.yml'), workflowYaml);
    writeFileSync(join(dir, 'tracked.txt'), 'clean\n');
    writeFileSync(join(dir, '.gitignore'), 'ignored*\n');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub/keep'), '');
    gitIn(dir, 'init', '-q', '--template=');
    mkdirSync(join(dir, '.git/hooks'), { recursive: true });
    gitIn(dir, 'add', '-A');
    gitIn(dir, 'commit', '-q', '-m', 'init');
    return dir;
  };
  /** A one-job workflow running `script` (YAML block scalar, so any shell text is safe). */
  const oneJob = (script, extra = '') => `jobs:
  a:
    runs-on: ubuntu-latest
${extra}    steps:
      - run: |
${script
  .split('\n')
  .map((l) => `          ${l}`)
  .join('\n')}
`;
  /** Everything about a repository a run must leave exactly as it found it. */
  const repoState = (dir) => ({
    status: gitIn(dir, 'status', '--porcelain', '--untracked-files=all', '--ignored'),
    staged: gitIn(dir, 'diff', '--cached'),
    unstaged: gitIn(dir, 'diff'),
    refs: gitIn(dir, 'for-each-ref'),
    stash: gitIn(dir, 'stash', 'list'),
    worktrees: gitIn(dir, 'worktree', 'list', '--porcelain'),
    config: readFileSync(join(dir, '.git/config'), 'utf8'),
    objects: gitIn(dir, 'count-objects', '-v'),
    files: readdirSync(dir).sort().join(','),
  });
  const runCli = (cwd, args = [], env = {}) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd,
      encoding: 'utf8',
      env: {
        ...hermetic,
        CI_LOCAL_DOCKER: '0',
        CI_LOCAL_WORKDIR: tmp('ci-local-work-'),
        ...env,
      },
    });

  it('runs the working tree as git would commit it and leaves the repository exactly as it was', () => {
    const dir = fixture(
      oneJob(`grep -q WORKTREE tracked.txt
test -f untracked.txt
test ! -e ignored.txt
test "$(cat ignored-but-forced.txt)" = forced
if git remote | grep -q .; then exit 1; fi
echo changed > tracked.txt; touch made-by-ci.txt; git add -A
git -c user.name=x -c user.email=x@x commit -qm ci; git tag ci-tag
git stash list; git config --local ci.touched yes; git branch ci-branch`),
    );
    // Staged and unstaged versions of the same file differ; the run must use the working tree's.
    writeFileSync(join(dir, 'tracked.txt'), 'STAGED\n');
    gitIn(dir, 'add', 'tracked.txt');
    writeFileSync(join(dir, 'tracked.txt'), 'WORKTREE\n');
    writeFileSync(join(dir, 'untracked.txt'), 'u\n');
    writeFileSync(join(dir, 'ignored.txt'), 'secret\n');
    // Tracked in the index (forced past .gitignore) but absent from HEAD: still part of the tree.
    writeFileSync(join(dir, 'ignored-but-forced.txt'), 'forced\n');
    gitIn(dir, 'add', '-f', 'ignored-but-forced.txt');
    writeFileSync(join(dir, 'stashed.txt'), 's\n');
    gitIn(dir, 'stash', 'push', '-q', '--include-untracked', '--', 'stashed.txt');
    const other = join(tmp('ci-local-other-'), 'wt');
    gitIn(dir, 'worktree', 'add', '-q', '--detach', other);
    // Hooks that would record that they ran. No hook of the developer's may run.
    const marker = join(tmp('ci-local-marker-'), 'hook-ran');
    const hooks = tmp('ci-local-globalhooks-');
    for (const hookDir of [join(dir, '.git/hooks'), hooks]) {
      for (const hook of ['post-checkout', 'post-commit', 'post-index-change', 'pre-commit']) {
        writeFileSync(join(hookDir, hook), `#!/bin/sh\necho "${hookDir}" >> ${marker}\n`);
        chmodSync(join(hookDir, hook), 0o755);
      }
    }
    const globalConfig = join(tmp('ci-local-gitconfig-'), 'gitconfig');
    writeFileSync(globalConfig, `[core]\n\thooksPath = ${hooks}\n`);

    const before = repoState(dir);
    const r = runCli(dir, [], { GIT_CONFIG_GLOBAL: globalConfig });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(repoState(dir)).toEqual(before);
    expect(readFileSync(join(dir, 'tracked.txt'), 'utf8')).toBe('WORKTREE\n');
    expect(existsSync(marker) ? readFileSync(marker, 'utf8') : '').toBe('');
  });

  it('starts every matrix cell from a clean copy', () => {
    const dir = fixture(
      oneJob(
        'test ! -e leak.txt && touch leak.txt && echo x >> tracked.txt && test "$(grep -c x tracked.txt)" = 1',
        `    strategy:
      matrix:
        n: [1, 2, 3]
`,
      ),
    );
    const r = runCli(dir, ['--full-matrix']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('runs a step whose command is the literal `false` (YAML must not turn it into a boolean)', () => {
    const dir = fixture(`jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo preparing
      - run: false
`);
    expect(runCli(dir).status).toBe(1);
  });

  it('applies workflow defaults and env, and runs bash with pipefail when shell: bash', () => {
    const dir = fixture(`env:
  FROM_WF: wf
defaults:
  run:
    shell: bash
    working-directory: sub
jobs:
  ok:
    runs-on: ubuntu-latest
    steps:
      - run: test "$(basename "$PWD")" = sub && test "$FROM_WF" = wf
  pipe:
    runs-on: ubuntu-latest
    steps:
      - run: false | true
`);
    const r = runCli(dir, ['ok']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(runCli(dir, ['pipe']).status).toBe(1);
  });

  it('refuses a working-directory that is missing, absolute or escapes the checkout', () => {
    for (const wd of ['missing', '/tmp', '..']) {
      const dir = fixture(`jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
        working-directory: ${wd}
`);
      const r = runCli(dir);
      expect(r.status, wd).toBe(1);
      expect(r.stderr).toMatch(/working-directory/);
    }
  });

  it('ignores an inherited GIT_DIR / GIT_INDEX_FILE pointing at another repository', () => {
    const dir = fixture(oneJob('test -z "${GIT_DIR:-}" && grep -q clean tracked.txt'));
    const sentinel = fixture(oneJob('true'));
    const before = repoState(sentinel);
    const r = runCli(dir, [], {
      GIT_DIR: join(sentinel, '.git'),
      GIT_WORK_TREE: sentinel,
      GIT_INDEX_FILE: join(sentinel, '.git/index'),
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(repoState(sentinel)).toEqual(before);
  });

  it("does not let a step reach the checkout's binaries or npm lifecycle paths", () => {
    const dir = fixture(
      oneJob(`if command -v ci-local-sentinel; then exit 1; fi
test -z "\${INIT_CWD:-}"
test -z "\${npm_package_json:-}"
test "$TMPDIR" != "${tmpdir()}"
test "$GITHUB_WORKSPACE" = "$PWD"
test "$(node -p process.version)" = ${process.version}
test -z "\${NODE_V8_COVERAGE:-}"`),
    );
    mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
    writeFileSync(join(dir, 'node_modules/.bin/ci-local-sentinel'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'node_modules/.bin/ci-local-sentinel'), 0o755);
    // A BASH_ENV start-up file that puts a decoy `node` first — bash sources it even with
    // --noprofile --norc, which would silently swap the runtime after it was pinned.
    const decoy = tmp('ci-local-decoy-');
    writeFileSync(join(decoy, 'node'), '#!/bin/sh\necho v1.0.0\n');
    chmodSync(join(decoy, 'node'), 0o755);
    writeFileSync(join(dir, 'init.sh'), `export PATH="${decoy}:$PATH"\n`);
    const before = repoState(dir);
    const r = runCli(dir, [], {
      PATH: `${join(dir, 'node_modules/.bin')}:${process.env.PATH}`,
      INIT_CWD: dir,
      npm_package_json: join(dir, 'package.json'),
      BASH_ENV: join(dir, 'init.sh'),
      GITHUB_WORKSPACE: dir,
      // ci-local itself is a Node process and writes its OWN coverage here, so it points outside
      // the checkout; the step must still see it unset (Node re-adds it to children by default).
      NODE_V8_COVERAGE: tmp('ci-local-cov-'),
      GIT_TRACE: join(dir, 'git-trace.log'),
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(repoState(dir)).toEqual(before);
  });

  it('does not let one cell push into the next', () => {
    const dir = fixture(
      oneJob(
        `if git tag -l | grep -q pushed-by-cell; then exit 1; fi
git tag pushed-by-cell
if git push origin pushed-by-cell 2>/dev/null; then exit 1; fi`,
        `    strategy:
      matrix:
        n: [1, 2]
`,
      ),
    );
    const r = runCli(dir, ['--full-matrix']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('refuses a sparse checkout instead of snapshotting it with files missing', () => {
    const dir = fixture(oneJob('true'));
    gitIn(dir, 'update-index', '--skip-worktree', 'tracked.txt');
    const r = runCli(dir);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/skip-worktree/);
  });

  it('refuses a CI_LOCAL_WORKDIR inside the repository', () => {
    const dir = fixture(oneJob('true'));
    const r = runCli(dir, [], { CI_LOCAL_WORKDIR: '.' });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/inside the repository/);
    expect(readdirSync(dir).filter((f) => f.startsWith('ci-local-'))).toEqual([]);
  });

  it('exits 1 when a step fails, and still removes everything it created', () => {
    const dir = fixture(oneJob('touch "$TMPDIR/left-behind"; exit 7'));
    const work = tmp('ci-local-work-');
    const before = repoState(dir);
    expect(runCli(dir, [], { CI_LOCAL_WORKDIR: work }).status).toBe(1);
    expect(readdirSync(work)).toEqual([]);
    expect(repoState(dir)).toEqual(before);
  });

  it('exits 3 when a job is skipped for want of Docker, 0 with --allow-skip', () => {
    const dir = fixture(`jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
  b:
    runs-on: ubuntu-latest
    steps:
      - run: docker pull x
`);
    const r = runCli(dir, ['--all']);
    expect(r.status).toBe(3);
    expect(r.stdout).toMatch(/b\s+SKIPPED \(1 cell\(s\) COULD NOT RUN\)/);
    expect(r.stdout).toMatch(/Coverage INCOMPLETE/);
    const allowed = runCli(dir, ['--all', '--allow-skip']);
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toMatch(/accepted by --allow-skip/);
  });

  it('does not claim --allow-skip when a failure and a skip coincide', () => {
    const dir = fixture(`jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: exit 1
  b:
    runs-on: ubuntu-latest
    steps:
      - run: docker pull x
`);
    const r = runCli(dir, ['--all']);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toMatch(/accepted by --allow-skip/);
  });

  it('exits 3 under --full-matrix when a cell cannot run, and samples otherwise', () => {
    const dir = fixture(`jobs:
  a:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        node: [99, ${MAJOR}]
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node }}
      - run: node --version
`);
    const sampled = runCli(dir);
    expect(sampled.status, sampled.stdout).toBe(0);
    expect(sampled.stdout).toMatch(/1 cell\(s\) passed over/);
    const full = runCli(dir, ['--full-matrix']);
    expect(full.status).toBe(3);
    expect(full.stdout).toMatch(/node=99\]: .*nvm install 99/);
  });

  it('runs a switched runtime on the local Node it was pointed at, and this Node otherwise', () => {
    const dir = fixture(`jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: test "$(node -p process.version)" = ${process.version}
      - uses: actions/setup-node@v4
        with:
          node-version: 98
      - run: test "$(node -p 'process.version')" = v98.0.0
`);
    const bin = tmp('ci-local-fakenode-');
    writeFileSync(join(bin, 'node'), '#!/bin/sh\necho v98.0.0\n');
    chmodSync(join(bin, 'node'), 0o755);
    // A different `node` first on PATH must not displace the Node running ci-local.
    const decoy = tmp('ci-local-decoy-');
    writeFileSync(join(decoy, 'node'), '#!/bin/sh\necho v1.0.0\n');
    chmodSync(join(decoy, 'node'), 0o755);
    const r = runCli(dir, [], {
      CI_LOCAL_NODE_98: bin,
      PATH: `${decoy}:${process.env.PATH}`,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('refuses (exit 2) a workflow it cannot reproduce, and unknown options', () => {
    const dir = fixture(`jobs:
  a:
    runs-on: ubuntu-latest
    services:
      db:
        image: postgres
    steps:
      - run: echo ok
`);
    expect(runCli(dir).status).toBe(2);
    expect(runCli(fixture(oneJob('true')), ['--ful-matrix']).status).toBe(2);
  });

  it("keeps the checkout's binaries out of reach through a symlinked `..` PATH entry", () => {
    const dir = fixture(oneJob('if command -v ci-local-sentinel; then exit 1; fi'));
    mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
    writeFileSync(join(dir, 'node_modules/.bin/ci-local-sentinel'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'node_modules/.bin/ci-local-sentinel'), 0o755);
    const tools = tmp('ci-local-tools-');
    symlinkSync(join(dir, 'sub'), join(tools, 'link'));
    const r = runCli(dir, [], {
      PATH: `${tools}/link/../node_modules/.bin:${process.env.PATH}`,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('clones correctly from a work directory whose path contains a literal %20', () => {
    const work = join(tmp('ci-local-pct-'), 'a%20b');
    mkdirSync(work);
    const dir = fixture(oneJob('grep -q clean tracked.txt'));
    const r = runCli(dir, [], { CI_LOCAL_WORKDIR: work });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readdirSync(work)).toEqual([]);
  });

  it('checks out a genuine depth-1 shallow clone, as the default actions/checkout does', () => {
    const dir = fixture(
      oneJob(`if git rev-parse -q --verify HEAD^ >/dev/null; then exit 1; fi
test "$(git rev-parse --is-shallow-repository)" = true
test "$(git rev-list --count HEAD)" = 1
grep -q clean tracked.txt`),
    );
    gitIn(dir, 'commit', '-q', '--allow-empty', '-m', 'second');
    const r = runCli(dir);
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  for (const outcome of ['passes', 'fails']) {
    it(`stops a background process a step left behind when the cell ${outcome}`, async () => {
      const pidFile = join(tmp('ci-local-bgpid-'), 'pid');
      // Backgrounded, ignoring SIGTERM, and detached from the step's stdio: only the cell-end
      // reaping (SIGTERM, then SIGKILL after the grace period) can stop it.
      const dir = fixture(
        oneJob(
          `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; while :; do sleep 1; done' >/dev/null 2>&1 &
while ! test -s "${pidFile}"; do sleep 0.05; done
${outcome === 'passes' ? 'true' : 'exit 4'}`,
        ),
      );
      const work = tmp('ci-local-work-');
      const r = runCli(dir, [], { CI_LOCAL_WORKDIR: work });
      expect(r.status, r.stdout + r.stderr).toBe(outcome === 'passes' ? 0 : 1);
      expect(r.stdout).toMatch(/stopped 1 background process group/);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      let alive = true;
      for (let i = 0; i < 40 && alive; i++) {
        try {
          process.kill(pid, 0);
          await new Promise((res) => setTimeout(res, 50));
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
      expect(readdirSync(work)).toEqual([]);
    }, 30_000);
  }

  for (const sig of ['SIGINT', 'SIGTERM']) {
    it(`stops the step's whole process tree and cleans up on ${sig}`, async () => {
      const pidFile = join(tmp('ci-local-pid-'), 'pid');
      // The long-running grandchild is NOT bash's last command, so bash cannot exec into it.
      // It also IGNORES SIGINT/SIGTERM, so only the SIGKILL escalation can stop it.
      const dir = fixture(
        oneJob(
          `sh -c 'trap "" INT TERM; echo $$ > "${pidFile}"; while :; do sleep 1; done'\necho after`,
        ),
      );
      const work = tmp('ci-local-work-');
      const before = repoState(dir);
      const child = spawn(process.execPath, [SCRIPT], {
        cwd: dir,
        env: { ...hermetic, CI_LOCAL_DOCKER: '0', CI_LOCAL_WORKDIR: work },
        stdio: 'ignore',
      });
      const closed = new Promise((done) => child.on('close', (c) => done(c)));
      while (!existsSync(pidFile) || readFileSync(pidFile, 'utf8').trim() === '') {
        await new Promise((r) => setTimeout(r, 50));
      }
      const grandchild = Number(readFileSync(pidFile, 'utf8'));
      child.kill(sig);
      expect(await closed).toBe(130);
      // ci-local only exits after the group is gone (grace period, then SIGKILL), so this is
      // immediate; the short poll only absorbs the kernel reaping the orphan.
      let alive = true;
      for (let i = 0; i < 40 && alive; i++) {
        try {
          process.kill(grandchild, 0);
          await new Promise((r) => setTimeout(r, 50));
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
      expect(readdirSync(work)).toEqual([]);
      expect(repoState(dir)).toEqual(before);
    }, 20_000);
  }
});
