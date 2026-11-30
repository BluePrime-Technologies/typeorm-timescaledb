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
 * Jobs are EXECUTED FROM THE WORKFLOW'S OWN `run:` STEPS — not from recipes written here.
 *
 * The first version of this script hand-wrote one command per job, and that was wrong in exactly
 * the way it warned about. The `integration` job has TEN steps; the recipe had one. It omitted
 * `prisma generate`, so `prisma.integration.test.ts` failed with "Cannot find module
 * '.prisma/client/default'" — a defect in this script reported as a defect in the code. It also
 * omitted the TypeORM version override, which is the entire POINT of that job's matrix, so a
 * "pass" would have meant far less than it appeared to.
 *
 * Job-level drift was guarded; step-level drift was not. Deriving the steps closes it: a step
 * added to the workflow runs here too, with no edit to this file.
 *
 * `uses:` steps are skipped deliberately — checkout, pnpm/action-setup and setup-node provision a
 * runner we already are. The one exception is a setup-node that switches the RUNTIME mid-job
 * (`node-version: ${{ matrix.node }}`): everything after it must run on that Node, so those steps
 * go into a container when the version is not the one we are on.
 */
const ENV_RE = /\$\{\{\s*matrix\.([A-Za-z0-9_]+)\s*\}\}/g;
const subst = (text, cell) => text.replace(ENV_RE, (_, k) => String(cell[k] ?? ''));

/** Every matrix cell for a job: the cartesian product, plus any `include:` entries. */
function cellsFor(job) {
  const m = matrixOf(job);
  const keys = Object.keys(m).filter((k) => k !== 'include' && k !== 'exclude');
  let cells = [{}];
  for (const k of keys) {
    cells = cells.flatMap((c) => (m[k] ?? []).map((v) => ({ ...c, [k]: v })));
  }
  for (const inc of m.include ?? []) cells.push({ ...inc });
  return cells.length > 0 ? cells : [{}];
}

const isSetupNode = (step) =>
  typeof step.uses === 'string' && step.uses.startsWith('actions/setup-node');
const currentMajor = process.versions.node.split('.')[0];

/** Build the command list for one job + one matrix cell. */
function stepsFor(job, cell) {
  const steps = wf.jobs[job].steps ?? [];
  const out = [];
  let runtime = currentMajor; // which Node the following steps must run on
  for (const step of steps) {
    if (step.uses) {
      if (isSetupNode(step)) {
        const want = subst(String(step.with?.['node-version'] ?? ''), cell);
        if (want) runtime = want;
      }
      continue; // other `uses:` steps provision the runner; we already are one
    }
    if (typeof step.run !== 'string') continue;
    const script = subst(step.run, cell);
    const env = Object.fromEntries(
      Object.entries(step.env ?? {}).map(([k, v]) => [k, subst(String(v), cell)]),
    );
    out.push({ name: step.name ?? script.split('\n')[0].slice(0, 60), script, env, runtime });
  }
  return out;
}

const RECIPES = Object.fromEntries(
  workflowJobs.map((j) => {
    const json = JSON.stringify(wf.jobs[j]);
    // Needs a container either to reach a database or to be on another Node.
    const needsDocker =
      json.includes('TIMESCALE') ||
      json.includes('docker') ||
      (matrixOf(j).node ?? []).some((v) => String(v) !== currentMajor);
    const scheduled = j === 'integration-latest';
    // "Fast" is about COST, not Docker. `node-support` runs a container and still finishes in
    // ~20s; classifying it as slow silently dropped it from the default run, which is the kind
    // of quiet coverage loss this script exists to prevent.
    const slow = json.includes('TIMESCALE');
    return [j, { needsDocker, scheduled, fast: !slow && !scheduled }];
  }),
);

// THE ANTI-DRIFT ASSERTION, step level.
//
// The previous version asserted that every workflow job had a hand-written recipe. Deriving the
// steps made that check VACUOUS — every job now gets a recipe automatically, so it could never
// fail. It was left in, claiming a protection it no longer provided, which is worse than not
// having it. This replaces it with the check that is still real.
//
// Derivation covers `run:` steps. It CANNOT reproduce work that lives in a third-party action, a
// `services:` block, or a job `container:`. If a job's substance is in one of those, running its
// `run:` steps locally would cover less than the pipeline while reporting a pass.
const ENV_USES = /^(actions\/checkout|actions\/setup-node|pnpm\/action-setup|actions\/cache)/;
const uncoverable = [];
for (const j of workflowJobs) {
  const job = wf.jobs[j];
  if (job.services) uncoverable.push(`${j}: has a services: block`);
  if (job.container) uncoverable.push(`${j}: runs in a job container:`);
  for (const st of job.steps ?? []) {
    if (typeof st.uses === 'string' && !ENV_USES.test(st.uses)) {
      uncoverable.push(`${j}: step uses ${st.uses.split('@')[0]}`);
    }
  }
}
if (uncoverable.length > 0) {
  console.error(`\nci-local: ${WORKFLOW} contains work this script cannot reproduce locally:\n`);
  for (const u of uncoverable) console.error(`  ${u}`);
  console.error('\nRunning anyway would report a pass covering less than the real pipeline.');
  console.error('Add handling for it, or allow it explicitly in ENV_USES.\n');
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
  const cells = cellsFor(job);
  // Only cells whose Node matches this machine, unless a container can carry them.
  const runnable = cells.filter(
    (c) => c.node === undefined || String(c.node) === currentMajor || haveDocker,
  );
  const notRun = cells.length - runnable.length;
  const chosen = fullMatrix ? runnable : runnable.slice(0, 1);
  const unchosen = runnable.length - chosen.length + notRun;

  console.log(`\n\u001b[1m━━ ${job} ━━\u001b[0m`);
  let ok = true;
  let ms = 0;
  for (const cell of chosen) {
    const label =
      Object.keys(cell).length > 0
        ? ` [${Object.entries(cell)
            .map(([k, v]) => `${k}=${v}`)
            .join(' ')}]`
        : '';
    if (label) console.log(`\u001b[2m  cell${label}\u001b[0m`);
    for (const st of stepsFor(job, cell)) {
      const inContainer = st.runtime !== currentMajor;
      console.log(`\u001b[2m  $ ${st.name}${inContainer ? ` (node:${st.runtime})` : ''}\u001b[0m`);
      const r = inContainer
        ? run(
            'docker',
            [
              'run',
              '--rm',
              '-v',
              `${process.cwd()}:/repo`,
              '-w',
              '/repo',
              `node:${st.runtime}-slim`,
              'bash',
              '-lc',
              `npm i -g pnpm@10 --silent >/dev/null 2>&1; ${st.script}`,
            ],
            st.env,
          )
        : run('bash', ['-lc', st.script], st.env);
      ms += r.ms;
      if (!r.ok) {
        ok = false;
        break;
      }
    }
    if (!ok) break;
  }
  results.push({
    job,
    status: ok ? 'PASS' : 'FAIL',
    ms,
    note: unchosen > 0 ? `${unchosen} matrix cell(s) NOT run` : undefined,
  });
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
