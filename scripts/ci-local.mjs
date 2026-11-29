#!/usr/bin/env node
/**
 * Run this repository's CI locally, because GitHub cannot.
 *
 * Why this exists. While the org's Actions are locked for billing, every job on this repo comes
 * back `conclusion: failure` in about two seconds with an empty `steps[]`. The real reason is only
 * in the check-run annotation: "The job was not started because your account is locked due to a
 * billing issue." Nothing ran. A red check here says nothing about the code.
 *
 * Note for anyone reaching for a self-hosted runner to work around it: it will not help. A runner
 * only executes jobs GitHub DISPATCHES to it, and dispatch is precisely what the lock prevents —
 * "the job was not started". Self-hosting changes who runs the job, not whether it is ever handed
 * out. Running the steps ourselves, as this script does, is the available path.
 *
 * ANTI-DRIFT. The job list and every matrix are read from `.github/workflows/ci.yml` at runtime,
 * never hardcoded here. If a job is added to the workflow and this script has no recipe for it,
 * the run FAILS LOUDLY rather than quietly covering less than it appears to. A local gate that
 * silently stops matching the real pipeline is worse than no local gate, because it is trusted.
 *
 * Usage:
 *   node scripts/ci-local.mjs                 # the fast gates (no Docker, ~1 min)
 *   node scripts/ci-local.mjs --all           # everything, including the integration matrix
 *   node scripts/ci-local.mjs lint-unit       # one named job
 *   node scripts/ci-local.mjs --list          # what the workflow has, and what is covered here
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const WORKFLOW = '.github/workflows/ci.yml';

if (!existsSync(WORKFLOW)) {
  console.error(`ci-local: ${WORKFLOW} not found — run this from the repository root.`);
  process.exit(2);
}

/** Read the workflow through pyyaml; a hand-rolled YAML reader is exactly the drift this avoids. */
function readWorkflow() {
  const r = spawnSync(
    'python3',
    [
      '-c',
      `import yaml,json,sys; print(json.dumps(yaml.safe_load(open(${JSON.stringify(WORKFLOW)}))))`,
    ],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) {
    console.error('ci-local: could not parse the workflow (needs python3 + pyyaml).');
    console.error(r.stderr?.trim());
    process.exit(2);
  }
  return JSON.parse(r.stdout);
}

const wf = readWorkflow();
const workflowJobs = Object.keys(wf.jobs ?? {});

const run = (cmd, args, env = {}) => {
  const started = Date.now();
  const r = spawnSync(cmd, args, { stdio: 'inherit', env: { ...process.env, ...env } });
  return { ok: r.status === 0, ms: Date.now() - started };
};

const matrixOf = (job) => wf.jobs?.[job]?.strategy?.matrix ?? {};
const dockerUp = () => spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

/**
 * One recipe per workflow job. `needsDocker` jobs are skipped (reported, not silently passed)
 * when Docker is unavailable. `scheduled` jobs are excluded from --all, matching the workflow:
 * `integration-latest` only runs on the weekly cron.
 */
const RECIPES = {
  'lint-unit': {
    fast: true,
    steps: () => [
      ['pnpm', ['install', '--frozen-lockfile']],
      ['pnpm', ['format:check']],
      ['pnpm', ['check:version-claims']],
      ['pnpm', ['lint']],
      ['pnpm', ['typecheck']],
      ['pnpm', ['test:unit']],
    ],
  },
  'package-smoke': {
    fast: true,
    steps: () => [
      ['pnpm', ['install', '--frozen-lockfile']],
      ['pnpm', ['build']],
      ['pnpm', ['test:package-smoke']],
    ],
  },
  'node-support': {
    fast: true,
    needsDocker: true,
    // The workflow builds on Node 22 then switches the RUNTIME per matrix cell. Locally the only
    // honest way to be on another Node is a container, so the non-current legs run in one.
    steps: () => {
      const versions = matrixOf('node-support').node ?? [];
      const out = [
        ['pnpm', ['install', '--frozen-lockfile']],
        ['pnpm', ['build']],
      ];
      for (const v of versions) {
        if (String(v) === String(process.versions.node.split('.')[0])) {
          out.push(['pnpm', ['test:node-support']]);
        } else {
          out.push([
            'docker',
            [
              'run',
              '--rm',
              '-v',
              `${process.cwd()}:/repo`,
              '-w',
              '/repo',
              `node:${v}-slim`,
              'bash',
              '-lc',
              'npm i -g pnpm@10 --silent >/dev/null 2>&1 && node scripts/node-support-check.mjs',
            ],
          ]);
        }
      }
      return out;
    },
  },
  integration: {
    fast: false,
    needsDocker: true,
    steps: (opts) => {
      const m = matrixOf('integration');
      const images = m.timescaledb ?? [];
      const picked = opts.fullMatrix ? images : images.slice(0, 1);
      return picked.map((img) => [
        'pnpm',
        ['test'],
        { TIMESCALE_IMAGE: `timescale/timescaledb:${img}` },
      ]);
    },
  },
  'integration-toolkit': {
    fast: false,
    needsDocker: true,
    steps: () => [
      ['pnpm', ['test'], { TIMESCALE_TOOLKIT_IMAGE: 'timescale/timescaledb-ha:pg17.10-ts2.29.1' }],
    ],
  },
  'integration-latest': { scheduled: true },
};

// THE ANTI-DRIFT ASSERTION. Every job the workflow defines must be accounted for here.
const unknown = workflowJobs.filter((j) => RECIPES[j] === undefined);
if (unknown.length > 0) {
  console.error(`\nci-local: ${WORKFLOW} has job(s) this script cannot run: ${unknown.join(', ')}`);
  console.error('Add a recipe (or mark it scheduled). Refusing to report a pass that covers less');
  console.error('than the real pipeline — that is the failure mode this assertion exists for.\n');
  process.exit(2);
}

const argv = process.argv.slice(2);
const fullMatrix = argv.includes('--full-matrix');
const all = argv.includes('--all') || fullMatrix;
const named = argv.filter((a) => !a.startsWith('--'));

if (argv.includes('--list')) {
  console.log(`\njobs in ${WORKFLOW}:`);
  for (const j of workflowJobs) {
    const r = RECIPES[j];
    const tag = r.scheduled ? 'scheduled (cron only)' : r.fast ? 'fast' : 'slow (Docker)';
    console.log(`  ${j.padEnd(22)} ${tag}`);
  }
  console.log('');
  process.exit(0);
}

let selected =
  named.length > 0
    ? named
    : workflowJobs.filter((j) => !RECIPES[j].scheduled && (all || RECIPES[j].fast));

const bad = selected.filter((j) => !workflowJobs.includes(j));
if (bad.length > 0) {
  console.error(`ci-local: no such job: ${bad.join(', ')}`);
  process.exit(2);
}

const haveDocker = dockerUp();
const results = [];

for (const job of selected) {
  const recipe = RECIPES[job];
  if (recipe.scheduled && named.length === 0) continue;
  if (recipe.needsDocker && !haveDocker) {
    results.push({ job, status: 'SKIPPED', note: 'Docker not running', ms: 0 });
    continue;
  }
  console.log(`\n\u001b[1m━━ ${job} ━━\u001b[0m`);
  let ok = true;
  let ms = 0;
  for (const [cmd, args, env] of recipe.steps({ fullMatrix })) {
    console.log(
      `\u001b[2m$ ${cmd} ${args.join(' ')}${env ? ` (${Object.keys(env)[0]})` : ''}\u001b[0m`,
    );
    const r = run(cmd, args, env);
    ms += r.ms;
    if (!r.ok) {
      ok = false;
      break;
    }
  }
  results.push({ job, status: ok ? 'PASS' : 'FAIL', ms });
}

console.log('\n\u001b[1mci-local summary\u001b[0m');
for (const r of results) {
  const mark =
    r.status === 'PASS'
      ? '\u001b[32m✓\u001b[0m'
      : r.status === 'FAIL'
        ? '\u001b[31m✗\u001b[0m'
        : '\u001b[33m-\u001b[0m';
  console.log(
    `  ${mark} ${r.job.padEnd(22)} ${r.status}${r.note ? ` (${r.note})` : ''}  ${(r.ms / 1000).toFixed(1)}s`,
  );
}
const skipped = results.filter((r) => r.status === 'SKIPPED');
if (skipped.length > 0) {
  console.log(`\n  ${skipped.length} job(s) SKIPPED — this run did NOT cover the whole pipeline.`);
}
const failed = results.filter((r) => r.status === 'FAIL');
console.log('');
process.exit(failed.length > 0 ? 1 : 0);
