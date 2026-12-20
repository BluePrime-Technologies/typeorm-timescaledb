/**
 * The pure half of `ci-local.mjs`: everything that decides WHAT to run, with no process spawning,
 * so it can be unit-tested (`ci-local.test.mjs`). The CLI in `ci-local.mjs` owns the side effects:
 * reading the workflow, building the throwaway checkouts, and running the steps.
 */
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve, sep } from 'node:path';

/** `${{ matrix.x }}` — the only expression this script can evaluate. */
const MATRIX_EXPR = /\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g;

/** Substitute `${{ matrix.<key> }}` from a matrix cell. Other expressions are left untouched. */
export function subst(text, cell) {
  return text.replace(MATRIX_EXPR, (_, k) => (cell[k] === undefined ? '' : String(cell[k])));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Expand a `strategy.matrix` the way GitHub Actions does
 * (docs.github.com, "Running variations of jobs in a workflow"):
 *
 *  1. the cartesian product of every key other than `include` / `exclude`;
 *  2. `exclude` removes each combination that matches ALL the keys of an exclude entry (a partial
 *     entry matches every combination agreeing on the keys it names);
 *  3. each `include` entry is merged into every ORIGINAL combination it can be added to without
 *     overwriting an original matrix value (values added by an earlier include CAN be overwritten);
 *     an entry that fits no original combination becomes a new combination of its own. Entries
 *     appended that way are never merged into by later includes.
 *
 * Exclusion runs before inclusion. A job with no matrix is one empty cell; a matrix whose every
 * combination is excluded is ZERO cells (not a fabricated empty one) — `findUncoverable` rejects it.
 */
export function expandMatrix(matrix) {
  const m = matrix ?? {};
  const keys = Object.keys(m).filter((k) => k !== 'include' && k !== 'exclude');
  const includes = Array.isArray(m.include) ? m.include : [];
  if (keys.length === 0 && includes.length === 0) return [{}];
  /** @type {{ values: Record<string, unknown>, original: Set<string> }[]} */
  let combos = [];
  if (keys.length > 0) {
    let product = [{}];
    for (const k of keys) {
      const values = Array.isArray(m[k]) ? m[k] : [m[k]];
      product = product.flatMap((c) => values.map((v) => ({ ...c, [k]: v })));
    }
    const excludes = Array.isArray(m.exclude) ? m.exclude : [];
    product = product.filter(
      (c) => !excludes.some((ex) => Object.entries(ex).every(([k, v]) => same(c[k], v))),
    );
    combos = product.map((values) => ({ values, original: new Set(keys) }));
  }
  const appended = [];
  for (const inc of includes) {
    let merged = false;
    for (const c of combos) {
      const fits = Object.entries(inc).every(
        ([k, v]) => !c.original.has(k) || same(c.values[k], v),
      );
      if (fits) {
        Object.assign(c.values, inc);
        merged = true;
      }
    }
    if (!merged) appended.push({ ...inc });
  }
  return [...combos.map((c) => c.values), ...appended];
}

export const isSetupNode = (step) =>
  typeof step.uses === 'string' && step.uses.startsWith('actions/setup-node');

/**
 * The Node MAJOR a `node-version` asks for, or undefined when it is not one this script can honour
 * exactly. Only a bare major (`22`) or `22.x` qualifies: a minor/patch pin (`22.12.0`) would be
 * "satisfied" by whatever 22.x is installed locally — certifying a version the workflow did not
 * ask for — and `lts/*`, ranges and unresolved expressions name no single major at all.
 */
export function nodeMajor(spec) {
  const m = /^(\d+)(?:\.x)?$/.exec(String(spec).trim());
  return m ? m[1] : undefined;
}

/**
 * A HEURISTIC for "this step talks to a Docker daemon": it mentions `docker`, or sets a
 * TIMESCALE/TESTCONTAINERS/DOCKER variable. It is only used to report a cell as not runnable when
 * Docker is down, and misclassification is loud either way: a missed Docker step FAILS (exit 1)
 * instead of being skipped, and a false positive is skipped (exit 3) only when Docker is down.
 */
export function stepNeedsDocker(step) {
  if (/\bdocker\b/.test(step.script)) return true;
  return Object.keys(step.env).some((k) => /TIMESCALE|TESTCONTAINERS|DOCKER/.test(k));
}

const runDefaults = (o) => o?.defaults?.run ?? {};
const substEnv = (env, cell) =>
  Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k, subst(String(v), cell)]));

/**
 * The runnable steps of one job for one matrix cell, with GitHub's precedence applied: env is
 * workflow < job < step, and `shell` / `working-directory` are step > job `defaults.run` >
 * workflow `defaults.run`. `uses:` steps provision a runner we already are and are skipped —
 * except a setup-node, which switches the RUNTIME for every step after it.
 */
export function stepsFor(wf, jobDef, cell, currentMajor) {
  const out = [];
  let runtime = String(currentMajor);
  const inheritedEnv = { ...substEnv(wf.env, cell), ...substEnv(jobDef.env, cell) };
  for (const step of jobDef.steps ?? []) {
    if (step.uses) {
      if (isSetupNode(step)) {
        const want = subst(String(step.with?.['node-version'] ?? ''), cell).trim();
        if (want) runtime = nodeMajor(want) ?? want;
      }
      continue;
    }
    if (typeof step.run !== 'string') continue;
    const script = subst(step.run, cell);
    const env = { ...inheritedEnv, ...substEnv(step.env, cell) };
    const wd =
      step['working-directory'] ??
      runDefaults(jobDef)['working-directory'] ??
      runDefaults(wf)['working-directory'] ??
      '.';
    const shell = step.shell ?? runDefaults(jobDef).shell ?? runDefaults(wf).shell;
    const s = {
      name: step.name ?? script.split('\n')[0].slice(0, 60),
      script,
      env,
      runtime,
      workingDirectory: subst(String(wd), cell),
      // GitHub: an unspecified shell is `bash -e {0}`; an explicit `shell: bash` adds pipefail.
      pipefail: shell === 'bash',
    };
    out.push({ ...s, needsDocker: stepNeedsDocker(s) });
  }
  return out;
}

const SCHEDULE_ONLY = /^\s*github\.event_name\s*==\s*'schedule'\s*$/;

/** Per-job classification. `scheduled` comes from the job's own `if:`, not from its name. */
export function classifyJobs(wf) {
  return Object.fromEntries(
    Object.entries(wf.jobs ?? {}).map(([name, job]) => {
      const scheduled = typeof job.if === 'string' && SCHEDULE_ONLY.test(job.if);
      // "Fast" is about COST, not Docker: node-support finishes in ~20s.
      const slow = JSON.stringify(job).includes('TIMESCALE');
      return [name, { scheduled, fast: !slow && !scheduled }];
    }),
  );
}

/** Actions that only provision the runner — work this script does not need to reproduce. */
export const ENV_USES =
  /^(actions\/checkout|actions\/setup-node|pnpm\/action-setup|actions\/cache)@/;

/**
 * The inputs each provisioning action may carry and still be "a runner we already are". Anything
 * else changes what the action DOES (`actions/checkout` with `repository:` checks out another
 * project; `pnpm/action-setup` with `version:` pins a different pnpm) and is refused.
 */
export const ALLOWED_ACTION_INPUTS = {
  'actions/checkout': ['fetch-depth', 'persist-credentials'],
  'actions/setup-node': ['node-version', 'cache', 'cache-dependency-path'],
  'pnpm/action-setup': [],
  'actions/cache': ['path', 'key', 'restore-keys'],
};

/** Workflow "file commands" carry state between steps; this script does not implement them. */
const FILE_COMMANDS = /\bGITHUB_(ENV|PATH|OUTPUT|STATE|STEP_SUMMARY)\b/;

const isMapping = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Problems with a `strategy.matrix` that `expandMatrix` cannot expand faithfully — above all a
 * DYNAMIC matrix (`matrix: ${{ fromJSON(...) }}`), which would otherwise be read character by
 * character into one fabricated cell and report full coverage of nothing.
 */
export function validateMatrix(matrix) {
  if (matrix === undefined) return [];
  if (!isMapping(matrix)) return ['its matrix is not a literal mapping (a dynamic matrix?)'];
  const problems = [];
  if (JSON.stringify(matrix).includes('${{')) problems.push('its matrix uses an expression');
  for (const [k, v] of Object.entries(matrix)) {
    if (k === 'include' || k === 'exclude') {
      if (!Array.isArray(v) || !v.every(isMapping)) {
        problems.push(`its matrix ${k} is not a list of mappings`);
      }
    } else if (!Array.isArray(v)) {
      problems.push(`its matrix axis "${k}" is not a list`);
    }
  }
  return problems;
}

/**
 * Everything in the workflow this script cannot reproduce locally. Running a job that has any of
 * these would report a pass covering less than the real pipeline, so the CLI refuses instead.
 */
export function findUncoverable(wf, currentMajor = '22') {
  const problems = [];
  const badShell = (sh) => sh !== undefined && sh !== 'bash';
  if (badShell(runDefaults(wf).shell))
    problems.push(`workflow: defaults.run.shell ${runDefaults(wf).shell}`);
  for (const [name, job] of Object.entries(wf.jobs ?? {})) {
    if (job.uses) problems.push(`${name}: calls a reusable workflow (${job.uses})`);
    // Not enforced here, so a job that would time out in CI could pass locally. (Job-level
    // continue-on-error IS accepted: a local failure is still reported as FAIL — stricter, not looser.)
    if ('timeout-minutes' in job) problems.push(`${name}: has timeout-minutes`);
    if (!job.uses && !(typeof job['runs-on'] === 'string' && /^ubuntu-/.test(job['runs-on']))) {
      problems.push(`${name}: runs-on ${JSON.stringify(job['runs-on'])} is not an ubuntu-* runner`);
    }
    if (job.services) problems.push(`${name}: has a services: block`);
    if (job.container) problems.push(`${name}: runs in a job container:`);
    if (badShell(runDefaults(job).shell))
      problems.push(`${name}: defaults.run.shell ${runDefaults(job).shell}`);
    if (job.if !== undefined && !(typeof job.if === 'string' && SCHEDULE_ONLY.test(job.if))) {
      problems.push(`${name}: has a job-level if: this script cannot evaluate`);
    }
    for (const st of job.steps ?? []) {
      const label = st.name ?? st.run ?? st.uses;
      if (typeof st.uses === 'string' && !ENV_USES.test(st.uses)) {
        problems.push(`${name}: step uses ${st.uses.split('@')[0]}`);
      } else if (typeof st.uses === 'string') {
        const action = st.uses.split('@')[0];
        const allowed = ALLOWED_ACTION_INPUTS[action] ?? [];
        for (const input of Object.keys(isMapping(st.with) ? st.with : {})) {
          if (!allowed.includes(input)) problems.push(`${name}: ${action} with "${input}:"`);
        }
        // The checkout is reproduced as a depth-1 shallow clone — what the default `fetch-depth: 1`
        // gives. Any other depth means history a step may rely on (or must not).
        const depth = isMapping(st.with) ? st.with['fetch-depth'] : undefined;
        if (action === 'actions/checkout' && depth !== undefined && String(depth) !== '1') {
          problems.push(
            `${name}: actions/checkout with fetch-depth: ${depth} (only 1 is reproduced)`,
          );
        }
      }
      if ('continue-on-error' in st) {
        problems.push(`${name}: step "${label}" has continue-on-error`);
      }
      if ('timeout-minutes' in st) problems.push(`${name}: step "${label}" has timeout-minutes`);
      if ('run' in st && typeof st.run !== 'string') {
        problems.push(`${name}: step "${label}" has a run: that is not a string`);
      }
      if (typeof st.run === 'string' && FILE_COMMANDS.test(st.run)) {
        problems.push(`${name}: step "${label}" uses a workflow file command (GITHUB_ENV etc.)`);
      }
      if (isSetupNode(st) && st.with?.['node-version-file'] !== undefined) {
        problems.push(`${name}: setup-node uses node-version-file`);
      }
      if (st.if !== undefined) problems.push(`${name}: step "${label}" has an if:`);
      if (badShell(st.shell)) problems.push(`${name}: step "${label}" uses shell: ${st.shell}`);
    }
    if (job.uses) continue;
    const matrixProblems = validateMatrix(job.strategy?.matrix);
    if (matrixProblems.length > 0) {
      for (const m of matrixProblems) problems.push(`${name}: ${m}`);
      continue;
    }
    const cells = expandMatrix(job.strategy?.matrix);
    if (cells.length === 0) problems.push(`${name}: its matrix expands to no cells`);
    for (const cell of cells) {
      for (const st of job.steps ?? []) {
        if (!isSetupNode(st)) continue;
        const want = subst(String(st.with?.['node-version'] ?? ''), cell).trim();
        if (want && nodeMajor(want) === undefined) {
          problems.push(`${name}: setup-node version "${want}" is not a plain Node major`);
        }
      }
      const steps = stepsFor(wf, job, cell, currentMajor);
      if (steps.length === 0) problems.push(`${name}: has no run: steps to execute`);
      for (const st of steps) {
        const text = [st.script, st.workingDirectory, ...Object.values(st.env)].join('\n');
        if (text.includes('${{')) {
          problems.push(`${name}: step "${st.name}" uses an expression other than matrix.*`);
        }
      }
    }
  }
  return [...new Set(problems)];
}

/**
 * Locate a local Node binary directory for a major version, so a runtime switch runs on THIS
 * machine — where Docker, Testcontainers, git and every native binary work exactly as in CI.
 * Order: `CI_LOCAL_NODE_<major>` (a node binary or its directory), then nvm's install tree.
 * `probe(nodePath)` returns that binary's `process.version`; a candidate whose major does not
 * match is rejected, so a mislabelled override cannot silently run the wrong runtime.
 */
export function resolveNodeBinDir(
  major,
  { env, home, probe, cwd = process.cwd(), exists = existsSync, list = readdirSync },
) {
  if (!/^\d+$/.test(String(major))) return undefined;
  const candidates = [];
  const override = env[`CI_LOCAL_NODE_${major}`];
  // Absolute, because steps run in another directory: a relative PATH entry would resolve there.
  if (override) candidates.push(resolve(cwd, override.replace(/\/node$/, '')));
  const nvmDir = env.NVM_DIR ?? (home ? join(home, '.nvm') : undefined);
  const versions = nvmDir ? join(nvmDir, 'versions', 'node') : undefined;
  if (versions && exists(versions)) {
    const numeric = (v) => v.slice(1).split('.').map(Number);
    const mine = list(versions)
      .filter((v) => new RegExp(`^v${major}\\.\\d+\\.\\d+$`).test(v))
      .sort((a, b) => {
        const [x, y] = [numeric(a), numeric(b)];
        return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
      });
    for (const v of mine) candidates.push(join(versions, v, 'bin'));
  }
  for (const dir of candidates) {
    const node = join(dir, 'node');
    if (!exists(node)) continue;
    const version = probe(node);
    if (typeof version === 'string' && version.replace(/^v/, '').split('.')[0] === String(major)) {
      return dir;
    }
  }
  return undefined;
}

/**
 * Decide, for one cell, whether it can run faithfully here — before anything executes, so a cell
 * is never half-run. Every step runs on the host: on this Node, or on a local Node of the major a
 * setup-node asked for. There is deliberately NO container fallback: a `node:<major>` container
 * has no Docker daemon for Testcontainers, no git metadata for a mounted checkout, none of the
 * runner's tools, and Docker Desktop cannot mount every temp path — each of which made a
 * containerised step fail, or pass, for reasons unrelated to the code.
 */
export function planCell(steps, { currentMajor, currentBinDir, resolveNode, haveDocker }) {
  const planned = [];
  for (const st of steps) {
    if (st.needsDocker && !haveDocker) {
      return { unrunnable: `step "${st.name}" needs Docker, which is not running` };
    }
    if (st.runtime === String(currentMajor)) {
      // Pin THIS Node first on PATH too: whatever `node` PATH would find may be another version.
      planned.push({ ...st, binDir: currentBinDir });
      continue;
    }
    const binDir = resolveNode(st.runtime);
    if (!binDir) {
      return {
        unrunnable:
          `step "${st.name}" needs Node ${st.runtime}, which is not installed locally ` +
          `(\`nvm install ${st.runtime}\`, or set CI_LOCAL_NODE_${st.runtime}=<node bin dir>)`,
      };
    }
    planned.push({ ...st, binDir });
  }
  return { steps: planned };
}

/**
 * `env` minus every variable that would point git somewhere other than the directory it runs in
 * (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, … — the list `git rev-parse --local-env-vars`
 * prints). Inherited from a hook or a wrapper, they would redirect the snapshot, the throwaway
 * checkout, or a step's own git commands into the developer's repository.
 */
export function withoutGitLocalEnv(env, localVars) {
  const drop = new Set(localVars);
  return Object.fromEntries(Object.entries(env).filter(([k]) => !drop.has(k)));
}

/**
 * Inherited variables a step must not see: npm/pnpm lifecycle metadata that names this checkout;
 * an outer runner's GITHUB_* / RUNNER_* (GITHUB_WORKSPACE is then set to the clone); bash's
 * BASH_ENV / ENV start-up files, which bash sources even with --noprofile --norc and which could
 * re-order PATH after the runtime is pinned; and output redirections that would write into the
 * checkout (NODE_V8_COVERAGE, GIT_TRACE*).
 */
export const STEP_ENV_DROP =
  /^(npm_.*|INIT_CWD|PNPM_SCRIPT_SRC_DIR|GITHUB_.*|RUNNER_.*|BASH_ENV|ENV|NODE_V8_COVERAGE|GIT_TRACE.*)$/i;

/** True if `p` is `root` or inside it (both absolute). */
/**
 * `p` with every symlink resolved, so a path can be compared with a canonical root. The ORIGINAL
 * string goes to the filesystem: `link/..` is the parent of the link's TARGET, which a lexical
 * `resolve()` first would get wrong. A path that does not exist (yet) is resolved through its
 * longest existing prefix, the missing tail appended.
 */
export function canonicalPath(p) {
  const abs = isAbsolute(p) ? p : `${process.cwd()}${sep}${p}`;
  const parts = abs.split(sep);
  for (let n = parts.length; n > 1; n--) {
    try {
      const head = realpathSync.native(parts.slice(0, n).join(sep) || sep);
      return join(head, ...parts.slice(n));
    } catch {
      // that prefix does not exist; try a shorter one
    }
  }
  return resolve(abs);
}

export const isWithin = (p, root) =>
  p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The environment a step inherits, stripped of everything that points back at the developer's
 * checkout or at an enclosing runner: git-local variables; `PATH` entries inside the checkout
 * (`pnpm ci:local` prepends its `node_modules/.bin`, which would let a step run a binary the clone
 * does not have); npm/pnpm lifecycle metadata (`INIT_CWD`, `npm_*`, `PNPM_SCRIPT_SRC_DIR`), which
 * tools use to locate "the project"; and the Actions file-command paths of an outer runner.
 */
export function stepBaseEnv(env, { gitLocalVars, repoRoot }) {
  const out = withoutGitLocalEnv(env, gitLocalVars);
  for (const k of Object.keys(out)) {
    if (STEP_ENV_DROP.test(k)) delete out[k];
  }
  if (typeof out.PATH === 'string') {
    // Compared both as written and canonicalized: `/tmp/x/node_modules/.bin` IS the checkout's when
    // /tmp is a symlink to the real parent of `repoRoot` (itself canonical), as on macOS.
    out.PATH = out.PATH.split(delimiter)
      .filter(
        (p) => p !== '' && !isWithin(resolve(p), repoRoot) && !isWithin(canonicalPath(p), repoRoot),
      )
      .join(delimiter);
  }
  return out;
}

/**
 * Exit status. 1 if anything failed; 3 if coverage was incomplete — a job skipped, or (with
 * `--full-matrix`) a matrix cell that could not run — unless `--allow-skip`; else 0. A gate that
 * exits 0 having run less than it appears to is the failure this script exists to prevent.
 */
export function exitCodeFor(results, { allowSkip = false } = {}) {
  if (results.some((r) => r.status === 'FAIL')) return 1;
  const incomplete = results.some((r) => r.status === 'SKIPPED' || r.unrunnable.length > 0);
  return incomplete && !allowSkip ? 3 : 0;
}
