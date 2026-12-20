import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Wiring tests for the publish path (#300). The workflows cannot run here, so these pin the
// properties that make them safe: who can mint the npm OIDC token, and what runs before a publish.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const load = (name) =>
  JSON.parse(
    execFileSync(
      'python3',
      [
        '-c',
        'import yaml,json,sys; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))',
        join(ROOT, '.github/workflows', name),
      ],
      { encoding: 'utf8' },
    ),
  );
const runs = (job) => (job.steps ?? []).map((s) => s.run ?? '').join('\n');
const uses = (job) => (job.steps ?? []).map((s) => s.uses ?? '').filter(Boolean);

const RELEASES = {
  'release.yml': {
    pack: ['blueprime-timescaledb-core-0.0.1.tgz', 'typeorm-timescaledb-0.0.1.tgz'],
  },
  'release-cross-store.yml': { pack: ['blueprime-cross-store-0.0.1.tgz'] },
};

describe.each(Object.entries(RELEASES))('%s', (file, { pack }) => {
  const wf = load(file);

  it('collects exactly one smoke-tested tarball per package, and refuses 0 or 2', () => {
    const script = wf.jobs.build.steps.find((st) =>
      /^Collect the smoke-tested/.test(st.name ?? ''),
    ).run;
    const runCollect = (files) => {
      const rt = mkdtempSync(join(tmpdir(), 'collect-'));
      const packs = join(rt, 'package-smoke', 'typeorm-timescaledb-package-smoke-abc', 'packs');
      mkdirSync(packs, { recursive: true });
      for (const f of files) writeFileSync(join(packs, f), 'x');
      const work = join(rt, 'work');
      mkdirSync(work);
      const r = spawnSync('sh', ['-c', script], {
        cwd: work,
        env: { ...process.env, RUNNER_TEMP: rt },
      });
      const out = r.status === 0 ? readdirSync(join(work, 'release-tarballs')).sort() : [];
      rmSync(rt, { recursive: true, force: true });
      return { status: r.status, out };
    };
    expect(runCollect(pack)).toEqual({ status: 0, out: [...pack].sort() });
    expect(runCollect(pack.slice(1)).status).not.toBe(0); // a package missing
    const dup = pack[0].replace('0.0.1', '0.0.2');
    expect(runCollect([...pack, dup]).status).not.toBe(0); // ambiguous
  });
  const jobs = Object.entries(wf.jobs);

  it('grants id-token: write to NO job except publish, and not at workflow level', () => {
    expect(wf.permissions).toEqual({ contents: 'read' });
    const minting = jobs.filter(([, j]) => j.permissions?.['id-token'] === 'write');
    expect(minting.map(([n]) => n)).toEqual(['publish']);
  });

  it('runs no repository or dependency code in the job that holds the publish credentials', () => {
    const publish = wf.jobs.publish;
    expect(publish.needs).toBe('build');
    expect(uses(publish).some((u) => u.startsWith('actions/checkout@'))).toBe(false);
    expect(uses(publish).some((u) => u.startsWith('pnpm/action-setup@'))).toBe(false);
    expect(runs(publish)).not.toMatch(
      /\bpnpm\b|npm (ci|install|run|test|exec)\b|\bnpx\b|\bnode (?!-[pe] )/,
    );
    expect(runs(publish)).toMatch(/npm publish "\$TGZ" --access public --provenance/);
  });

  it('publishes with an npm new enough for trusted publishing, checked before any publish', () => {
    // Node 22 bundles npm 10.x; tokenless OIDC needs npm >= 11.5.1 (Codex review).
    const steps = wf.jobs.publish.steps;
    const setup = steps.find((s) => s.uses?.startsWith('actions/setup-node@'));
    expect(Number(setup.with['node-version'])).toBeGreaterThanOrEqual(24);
    const gate = steps.findIndex((s) => /11\.5\.1/.test(s.run ?? ''));
    const firstPublish = steps.findIndex((s) => /npm publish/.test(s.run ?? ''));
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(gate).toBeLessThan(firstPublish);
  });

  it('runs the CI gates before packing, guard first, then publishes only the uploaded artifact', () => {
    const build = wf.jobs.build;
    expect(build.permissions).toEqual({ contents: 'read' });
    const steps = runs(build);
    const order = [
      'sh scripts/malware-guard.sh .',
      'pnpm install --frozen-lockfile',
      'pnpm format:check',
      'pnpm check:version-claims',
      'pnpm check:turbo-env',
      'pnpm test:scripts',
      'pnpm lint',
      'pnpm build',
      'pnpm typecheck',
      'pnpm test:unit',
      'pnpm test:package-smoke',
    ].map((cmd) => steps.indexOf(cmd));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Codex review: publish the tarballs the smoke test TESTED, never a second pack.
    expect(steps).not.toMatch(/\bpack\b.*--pack-destination|\bnpm pack\b/);
    const smoke = build.steps.find((s) => s.run === 'pnpm test:package-smoke');
    expect(smoke.env).toEqual({
      TMPDIR: '${{ runner.temp }}/package-smoke',
      KEEP_PACKAGE_SMOKE_TMP: '1',
    });
    const collect = build.steps.findIndex((s) => /^Collect the smoke-tested/.test(s.name ?? ''));
    expect(collect).toBeGreaterThan(build.steps.indexOf(smoke));
    const up = build.steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
    const down = wf.jobs.publish.steps.find((s) =>
      s.uses?.startsWith('actions/download-artifact@'),
    );
    expect(up?.with?.name).toBeTruthy();
    expect(down?.with?.name).toBe(up?.with?.name);
  });

  it('still refuses a tag that is not on main or does not match the version', () => {
    const steps = runs(wf.jobs.build);
    expect(steps).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/main');
    expect(steps).toMatch(/GITHUB_REF_NAME#/);
  });

  it('pins every action to a full commit SHA', () => {
    for (const [, job] of jobs) {
      for (const u of uses(job)) expect(u).toMatch(/@[0-9a-f]{40}$/);
    }
  });
});

describe('release-cross-store.yml core pre-check', () => {
  const publishSteps = load('release-cross-store.yml').jobs.publish.steps;
  const step = publishSteps.find((s) => /installable from npm/.test(s.name ?? ''));

  it('runs before the publish step', () => {
    const pre = publishSteps.indexOf(step);
    const pub = publishSteps.findIndex((s) => /^Publish /.test(s.name ?? ''));
    expect(pre).toBeGreaterThanOrEqual(0);
    expect(pre).toBeLessThan(pub);
  });

  // Exercise the actual shell with a stubbed `npm` and `tar`, so the exit-status logic is tested,
  // not just present. `npm view --json` prints its E404 object to STDOUT; the step must not be
  // fooled by output, only by exit status.
  const runStep = (range, npmExit, npmOut) => {
    const script = step.run;
    const stub = `
      tar() { printf '%s' '{"version":"0.3.0","dependencies":{"@blueprime/timescaledb-core":${JSON.stringify(range)}}}'; }
      npm() { printf '%s' ${JSON.stringify(npmOut)}; return ${npmExit}; }
      node() { command node "$@"; }
      ls() { echo release-tarballs/blueprime-cross-store-0.3.0.tgz; }
    `;
    try {
      execFileSync('bash', ['-ec', `${stub}\n${script}`], { encoding: 'utf8', stdio: 'pipe' });
      return 'ok';
    } catch {
      return 'refused';
    }
  };

  it('passes when npm resolves the range', () => {
    expect(runStep('^0.8.0', 0, '0.8.0')).toBe('ok');
  });
  it('refuses a range npm cannot resolve, even though npm printed something', () => {
    expect(runStep('^0.9.0', 1, '{"error":{"code":"E404"}}')).toBe('refused');
  });
  it('refuses empty output', () => {
    expect(runStep('^0.9.0', 0, '')).toBe('refused');
  });
  it('refuses an un-rewritten workspace specifier', () => {
    expect(runStep('workspace:^', 0, '0.8.0')).toBe('refused');
    expect(runStep('workspace:*', 0, '0.8.0')).toBe('refused');
  });
});

describe('supply-chain gates that used to be advisory only (#300)', () => {
  it('every workflow job that installs dependencies runs the malware guard first', () => {
    // Codex review: guarding only lint-unit left five independent jobs installing unguarded.
    const files = ['ci.yml', 'release.yml', 'release-cross-store.yml'];
    let checked = 0;
    for (const file of files) {
      for (const [name, job] of Object.entries(load(file).jobs)) {
        const steps = (job.steps ?? []).map((s) => (s.run ?? '').trim());
        const install = steps.findIndex((r) => /\bpnpm (install|i)\b|\bnpm (ci|install)\b/.test(r));
        if (install === -1) continue;
        checked++;
        const guard = steps.findIndex((r) => r.startsWith('sh scripts/malware-guard.sh .'));
        expect(guard, `${file} ${name}`).toBeGreaterThanOrEqual(0);
        expect(guard, `${file} ${name}`).toBeLessThan(install);
      }
    }
    expect(checked).toBeGreaterThanOrEqual(8); // 6 ci jobs + 2 release build jobs
  });

  it('ci.yml lint-unit guards before eslint runs', () => {
    const steps = load('ci.yml')
      .jobs['lint-unit'].steps.map((s) => s.run)
      .filter(Boolean);
    expect(steps.indexOf('sh scripts/malware-guard.sh .')).toBeLessThan(steps.indexOf('pnpm lint'));
  });

  it('the root lint script runs the guard before eslint', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts.lint).toMatch(/^sh scripts\/malware-guard\.sh \. && eslint \.$/);
  });

  it('dependency review can actually fail a PR', () => {
    const step = load('dependency-review.yml').jobs['dependency-review'].steps.find((s) =>
      s.uses?.startsWith('actions/dependency-review-action@'),
    );
    expect(step.with['fail-on-severity']).toBe('high');
    expect(step.with['warn-only']).not.toBe(true);
  });

  it("the guard's header names only places it is really wired", () => {
    const header = readFileSync(join(ROOT, 'scripts/malware-guard.sh'), 'utf8');
    expect(header).not.toMatch(/husky/i);
    expect(header).not.toMatch(/every downstream job `needs:`/);
  });

  it('the guard passes on this repository and fails on a planted dropper marker', () => {
    expect(() =>
      execFileSync('sh', [join(ROOT, 'scripts/malware-guard.sh'), ROOT], { stdio: 'pipe' }),
    ).not.toThrow();
    const dir = mkdtempSync(join(tmpdir(), 'malware-guard-'));
    try {
      // A C2 host marker inside a build config — one of the worm's injection targets.
      writeFileSync(join(dir, 'eslint.config.mjs'), "fetch('https://api.' + 'trongrid.io/x');\n");
      expect(() =>
        execFileSync('sh', [join(ROOT, 'scripts/malware-guard.sh'), dir], { stdio: 'pipe' }),
      ).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
