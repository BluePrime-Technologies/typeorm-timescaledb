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
 * ANTI-DRIFT. The job list, every matrix (with GitHub's include/exclude semantics), every `run:`
 * step and the env / defaults they inherit are read from `.github/workflows/ci.yml` at runtime,
 * never hardcoded here (parsed with YAML's string-only loader, so `run: false` stays a command).
 * Work this script cannot reproduce — a third-party action or a provisioning action with inputs
 * that change what it does, a reusable workflow, a dynamic matrix, `services:`, a job container,
 * a non-ubuntu runner, an `if:`, a non-bash shell, a workflow file command (`GITHUB_ENV`, …), an
 * expression other than `matrix.*`, a Node pin finer than a major — makes the run refuse (exit 2)
 * rather than quietly cover less than it appears to.
 *
 * ISOLATION. The working tree is snapshotted once — tracked edits and untracked, non-ignored files
 * included, as git would commit them now — into a SEPARATE temporary repository (it borrows your
 * objects read-only through `alternates`; nothing is written to your repository). Each job and
 * matrix cell then runs in its own fresh depth-1 (shallow, as actions/checkout's default) clone of that snapshot, with its own refs, index, stash,
 * config and (no) hooks. Steps such as the integration job's `pnpm add -D typeorm@<matrix>` rewrite
 * package.json and pnpm-lock.yaml in that clone, as CI does in its fresh checkout; your checkout,
 * index, refs, stash, worktrees and node_modules are never touched, and one cell cannot leak into
 * the next (each clone has no remote to push back to). Steps get their own TMPDIR,
 * GITHUB_WORKSPACE set to their clone, a PATH without this checkout's `node_modules/.bin`, and none
 * of the inherited variables that point back here or re-route the run: npm/pnpm lifecycle metadata
 * (`INIT_CWD`, `npm_*`), an outer runner's `GITHUB_*` / `RUNNER_*`, `BASH_ENV` / `ENV`,
 * `NODE_V8_COVERAGE`, `GIT_TRACE*`. A sparse (skip-worktree) checkout is refused. Everything lives
 * under one temporary directory (CI_LOCAL_WORKDIR, which must be outside the repository) that is
 * removed on exit, failure or Ctrl-C; Ctrl-C stops the step's whole process group, escalating to
 * SIGKILL after 5s, before anything is removed; a background process a step leaves behind is
 * stopped the same way when its cell ends, as the runner's orphan clean-up does. The steps never see
 * NODE_V8_COVERAGE, but ci-local is itself a Node program and, like any, writes its OWN coverage
 * wherever that variable points — keep it outside the checkout. Trust boundary: the steps are the workflow's own
 * shell commands and run as you — this isolates the checkout, it is not a sandbox.
 *
 * RUNTIMES. A `setup-node` that switches Node mid-job is honoured by running the following steps on
 * a local Node of that major (`CI_LOCAL_NODE_<major>=<bin dir>`, else nvm). If none is installed,
 * the cell is reported as not runnable with the command to fix it. There is no container fallback:
 * containers could not reach Docker for Testcontainers or carry the runner's tools, so they failed
 * — or passed — for reasons unrelated to the code.
 *
 * EXIT STATUS. 0 everything selected ran and passed; 1 a step failed; 2 usage or workflow error;
 * 3 coverage incomplete — a job could not run at all (e.g. Docker not running) or, with
 * `--full-matrix`, a matrix cell could not run. `--allow-skip` turns 3 into 0 when partial coverage
 * is intended; 130 interrupted. Without `--full-matrix` each job runs ONE cell (the first that can
 * run) by design, and the summary says how many were sampled out.
 *
 * Usage:
 *   node scripts/ci-local.mjs                 # the fast gates (~1-2 min)
 *   node scripts/ci-local.mjs --all           # every non-scheduled job, one matrix cell each
 *   node scripts/ci-local.mjs --full-matrix   # every non-scheduled job, every matrix cell
 *   node scripts/ci-local.mjs lint-unit       # named job(s), scheduled ones included
 *   node scripts/ci-local.mjs --list          # what the workflow has, and what is covered here
 *   --allow-skip                              # exit 0 even if coverage was incomplete
 *
 * Environment: CI_LOCAL_NODE_<major> (a local Node bin dir), CI_LOCAL_WORKDIR (parent directory for
 * the temporary repositories; default the OS temp dir), CI_LOCAL_DOCKER=0 (behave as if Docker
 * were not running — for tests).
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  classifyJobs,
  exitCodeFor,
  expandMatrix,
  findUncoverable,
  isWithin,
  planCell,
  resolveNodeBinDir,
  stepBaseEnv,
  stepsFor,
  withoutGitLocalEnv,
} from './ci-local-lib.mjs';
import { groupRunning, reapGroup, stopGroup, workspaceGuard } from './process-group.mjs';

const WORKFLOW = '.github/workflows/ci.yml';

if (!existsSync(WORKFLOW)) {
  console.error(`ci-local: ${WORKFLOW} not found — run this from the repository root.`);
  process.exit(2);
}

/**
 * Read the workflow through pyyaml; a hand-rolled YAML reader is exactly the drift this avoids.
 * BaseLoader, not safe_load: it keeps every scalar a STRING. safe_load turns `run: false` into a
 * boolean (and `on`/`yes` into true, `22.10` into 22.1) — a step whose command was "false" would
 * then be silently dropped and its job reported green.
 */
function readWorkflow() {
  const r = spawnSync(
    'python3',
    [
      '-c',
      `import yaml,json,sys; print(json.dumps(yaml.load(open(${JSON.stringify(WORKFLOW)}), Loader=yaml.BaseLoader)))`,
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
const currentMajor = process.versions.node.split('.')[0];
const RECIPES = classifyJobs(wf);

const uncoverable = findUncoverable(wf, currentMajor);
if (uncoverable.length > 0) {
  console.error(`\nci-local: ${WORKFLOW} contains work this script cannot reproduce locally:\n`);
  for (const u of uncoverable) console.error(`  ${u}`);
  console.error('\nRunning anyway would report a pass covering less than the real pipeline.');
  console.error('Add handling for it in scripts/ci-local-lib.mjs.\n');
  process.exit(2);
}

const argv = process.argv.slice(2);
const KNOWN_FLAGS = new Set(['--all', '--full-matrix', '--list', '--allow-skip']);
const unknownFlags = argv.filter((a) => a.startsWith('--') && !KNOWN_FLAGS.has(a));
if (unknownFlags.length > 0) {
  console.error(`ci-local: unknown option(s): ${unknownFlags.join(', ')}`);
  process.exit(2);
}
const fullMatrix = argv.includes('--full-matrix');
const all = argv.includes('--all') || fullMatrix;
const allowSkip = argv.includes('--allow-skip');
const named = argv.filter((a) => !a.startsWith('--'));

if (argv.includes('--list')) {
  console.log(`\njobs in ${WORKFLOW}:`);
  for (const j of workflowJobs) {
    const r = RECIPES[j];
    const cells = expandMatrix(wf.jobs[j].strategy?.matrix).length;
    const tag = r.scheduled ? 'scheduled (cron only)' : r.fast ? 'fast' : 'slow (Docker)';
    console.log(`  ${j.padEnd(22)} ${tag}, ${cells} matrix cell(s)`);
  }
  console.log('');
  process.exit(0);
}

const selected =
  named.length > 0
    ? named
    : workflowJobs.filter((j) => !RECIPES[j].scheduled && (all || RECIPES[j].fast));

const bad = selected.filter((j) => !workflowJobs.includes(j));
if (bad.length > 0) {
  console.error(`ci-local: no such job: ${bad.join(', ')}`);
  process.exit(2);
}

// ---------- environment hygiene ----------

const NO_TRACE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^GIT_TRACE/i.test(k)),
);
const GIT_LOCAL_VARS = spawnSync('git', ['rev-parse', '--local-env-vars'], {
  encoding: 'utf8',
  env: NO_TRACE_ENV,
})
  .stdout.split('\n')
  .filter(Boolean);
/**
 * The caller's environment, minus anything that would aim git at another repository or make the
 * runner's own git calls write elsewhere (GIT_TRACE=<file in the checkout>).
 */
const baseEnv = withoutGitLocalEnv(NO_TRACE_ENV, GIT_LOCAL_VARS);

const git = (args, { cwd, env = {}, isolated = false, input } = {}) => {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8',
    cwd,
    input,
    maxBuffer: 1 << 30, // the index listing of a large repository is far over the 1 MiB default
    env: {
      ...baseEnv,
      // Snapshot and clone ignore the user's system/global config: no clean/smudge filters, no
      // signing, no templates, no hooks directory from YOUR config shaping the copy.
      ...(isolated ? { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } : {}),
      ...env,
    },
  });
  if (r.error) throw new Error(`git ${args.join(' ')}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout.trim();
};

const haveDocker =
  process.env.CI_LOCAL_DOCKER !== '0' &&
  spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

const probeNode = (nodePath) => {
  const r = spawnSync(nodePath, ['--version'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : undefined;
};
const nodeDirs = new Map();
const resolveNode = (major) => {
  if (!nodeDirs.has(major)) {
    nodeDirs.set(
      major,
      resolveNodeBinDir(major, {
        env: process.env,
        home: homedir(),
        probe: probeNode,
        cwd: repoRoot,
      }),
    );
  }
  return nodeDirs.get(major);
};

// ---------- the temporary snapshot repository ----------

let repoRoot;
let commonDir;
try {
  repoRoot = realpathSync(git(['rev-parse', '--show-toplevel']));
  commonDir = realpathSync(resolve(repoRoot, git(['rev-parse', '--git-common-dir'])));
} catch (err) {
  console.error(`ci-local: not a git checkout: ${err.message}`);
  process.exit(2);
}
/** What steps inherit: no git redirection, no paths back into this checkout. */
const stepEnvBase = stepBaseEnv(process.env, { gitLocalVars: GIT_LOCAL_VARS, repoRoot });
const currentBinDir = dirname(process.execPath);

const workParent = realpathSync(resolve(process.env.CI_LOCAL_WORKDIR ?? tmpdir()));
if (isWithin(workParent, repoRoot) || isWithin(workParent, commonDir)) {
  console.error(
    `ci-local: CI_LOCAL_WORKDIR (${workParent}) is inside the repository; it must be outside it.`,
  );
  process.exit(2);
}
const runRoot = realpathSync(mkdtempSync(join(workParent, 'ci-local-')));
// Kept, not deleted, if a step's process group survives SIGKILL: it may still be using the files.
const runGuard = workspaceGuard(runRoot, { log: (m) => console.error(`ci-local: ${m}`) });
function cleanup() {
  runGuard.cleanup();
}
process.on('exit', cleanup);

/**
 * Build, in a separate repository under `runRoot`, one commit holding the working tree as git
 * would commit it — tracked edits, deletions and untracked files that are not ignored (the repo's
 * .gitignore files, its info/exclude and your global excludes file all apply). It is what CI would
 * check out if you committed now: the repository's own .gitattributes still apply (e.g. `text`
 * normalises CRLF to LF), exactly as they would on the commit; your global/system config does not. The developer's repository is
 * only READ: its objects are borrowed through `alternates`; its index, refs, stash, config and
 * object store are never written. Taken once, so every cell tests the same code.
 */
function snapshotWorkingTree() {
  // A sparse checkout leaves tracked files off disk on purpose; `add -A` against a copied index
  // would record them as deleted. Refuse rather than test a tree with packages missing.
  const flagged = git(['ls-files', '-v', '-z'], { cwd: repoRoot })
    .split('\0')
    .some((l) => /^[sS] /.test(l));
  if (flagged) {
    throw new Error(
      'the checkout has skip-worktree (sparse) entries; ci-local needs a full checkout',
    );
  }
  const headProbe = spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: baseEnv,
  });
  const head = headProbe.status === 0 ? headProbe.stdout.trim() : undefined; // none before the first commit
  // The developer's INDEX, read (never written): it says which paths are tracked — including a
  // file force-added past .gitignore, which a HEAD-based index would treat as ignored and drop.
  const staged = git(['ls-files', '--stage', '-z'], { cwd: repoRoot });
  // Read the user's global excludes BEFORE isolating config, so "ignored" means what it means to them.
  let excludesFile = spawnSync('git', ['config', '--path', 'core.excludesFile'], {
    encoding: 'utf8',
    env: baseEnv,
  }).stdout.trim();
  if (!excludesFile) {
    const xdg = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
    excludesFile = join(xdg, 'git', 'ignore');
  }

  const snap = join(runRoot, 'snapshot');
  git(['init', '--quiet', '--template=', snap], { isolated: true });
  const snapGit = join(snap, '.git');
  mkdirSync(join(snapGit, 'objects', 'info'), { recursive: true });
  writeFileSync(join(snapGit, 'objects', 'info', 'alternates'), `${join(commonDir, 'objects')}\n`);
  mkdirSync(join(snapGit, 'info'), { recursive: true });
  const exclude = join(commonDir, 'info', 'exclude');
  if (existsSync(exclude)) copyFileSync(exclude, join(snapGit, 'info', 'exclude'));

  const opts = {
    cwd: repoRoot,
    isolated: true,
    env: { GIT_DIR: snapGit, GIT_WORK_TREE: repoRoot, GIT_INDEX_FILE: join(runRoot, 'index') },
  };
  const excl = existsSync(excludesFile) ? ['-c', `core.excludesFile=${excludesFile}`] : [];
  git(['update-index', '-z', '--index-info'], { ...opts, input: staged });
  git([...excl, 'add', '-A', '--', '.'], opts);
  const tree = git(['write-tree'], opts);
  const commit = git(
    [
      '-c',
      'user.name=ci-local',
      '-c',
      'user.email=ci-local@localhost',
      'commit-tree',
      '--no-gpg-sign',
      tree,
      // Parented on your HEAD, so the depth-1 clone each cell gets (createWorkspace) has a real
      // shallow boundary, as actions/checkout's default `fetch-depth: 1` does.
      ...(head ? ['-p', head] : []),
      '-m',
      'ci-local snapshot',
    ],
    opts,
  );
  git(['update-ref', 'refs/heads/snapshot', commit], { ...opts, env: { GIT_DIR: snapGit } });
  git(['symbolic-ref', 'HEAD', 'refs/heads/snapshot'], { ...opts, env: { GIT_DIR: snapGit } });
  return snap;
}

let workspaceCount = 0;
/** A fresh, independent clone of the snapshot: own refs, index, stash, config; no hooks. */
function createWorkspace(snap) {
  const n = ++workspaceCount;
  const dir = join(runRoot, `ws-${n}`);
  // A genuine shallow clone at depth 1 — what actions/checkout gives by default: `HEAD^` is
  // unreachable and `git rev-parse --is-shallow-repository` says true. file:// forces the real
  // transport (a plain path would hard-link and ignore --depth); only the snapshot's tree is copied.
  // pathToFileURL, not `file://${snap}`: git percent-DECODES the URL, so a literal `%20` in the
  // path (CI_LOCAL_WORKDIR) would name a different directory.
  git(['clone', '--quiet', '--depth=1', '--template=', pathToFileURL(snap).href, dir], {
    isolated: true,
  });
  // In the clone's own config, so a step's `git commit` cannot reach a GLOBAL hooks directory.
  git(['config', 'core.hooksPath', '/dev/null'], { cwd: dir, isolated: true });
  // No way back to the shared snapshot: a step's `git push` must not reach the next cell.
  git(['remote', 'remove', 'origin'], { cwd: dir, isolated: true });
  // Its own TMPDIR under runRoot: whatever a step leaves in temp goes when the run ends.
  const tmp = join(runRoot, `tmp-${n}`);
  mkdirSync(tmp);
  return { dir, tmp };
}

// ---------- running ----------

let interrupted = false;
let currentChild;
/** The running SIGKILL escalation for the current step's group, once a signal has arrived. */
let reaping;
/**
 * Signal the step's whole PROCESS GROUP, not just bash: bash is usually waiting on pnpm, vitest or
 * docker, which a signal to bash alone would leave running against a checkout about to be deleted.
 * The escalation starts NOW, not when bash exits: non-interactive bash waits for a foreground child
 * that ignores SIGINT, so it may never exit on its own. runStep waits for this before cleaning up.
 */
function stopStep(sig) {
  const pid = currentChild?.pid;
  if (!pid) return;
  try {
    process.kill(-pid, sig);
  } catch {
    // already gone
  }
  reaping ??= reapGroup(pid).then((ok) => {
    if (!ok) runGuard.keep(`process group ${pid} survived SIGKILL`);
  });
}
/**
 * SIGTERM, then (after the grace period) SIGKILL, every step group of a cell still running.
 * Returns how many there were; throws if one survived SIGKILL, rather than delete its workspace.
 */
async function reapOrphans(groups) {
  const running = groups.filter(groupRunning);
  const results = await Promise.all(running.map((pid) => stopGroup(pid)));
  const stuck = running.filter((_, i) => !results[i]);
  if (stuck.length > 0) {
    throw Object.assign(
      new Error(`process group(s) ${stuck.join(', ')} survived SIGKILL (uninterruptible?)`),
      { stuck: true },
    );
  }
  return running.length;
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    interrupted = true;
    stopStep(sig);
  });
}

/** The step's working directory, refused if it is absolute or resolves outside the checkout. */
function stepDir(ws, workingDirectory) {
  if (isAbsolute(workingDirectory)) {
    return { error: `working-directory "${workingDirectory}" is absolute` };
  }
  const target = resolve(ws, workingDirectory);
  if (!existsSync(target) || !statSync(target).isDirectory()) {
    return { error: `working-directory "${workingDirectory}" does not exist` };
  }
  const real = realpathSync(target);
  if (!isWithin(real, ws)) {
    return { error: `working-directory "${workingDirectory}" escapes the checkout` };
  }
  return { dir: real };
}

function runStep(ws, st) {
  const started = Date.now();
  const where = stepDir(ws.dir, st.workingDirectory);
  if (where.error) {
    console.error(`ci-local: ${where.error}`);
    return Promise.resolve({ ok: false, ms: 0 });
  }
  const env = {
    ...stepEnvBase,
    CI: 'true',
    GITHUB_WORKSPACE: ws.dir,
    // Dropping it is not enough: Node re-adds its own NODE_V8_COVERAGE to a child's env unless the
    // key is present. Empty disables coverage, so no step writes into the directory it named.
    NODE_V8_COVERAGE: '',
    TMPDIR: ws.tmp,
    TMP: ws.tmp,
    TEMP: ws.tmp,
    ...st.env,
  };
  if (st.binDir) env.PATH = `${st.binDir}:${env.PATH ?? ''}`;
  // --noprofile/--norc as GitHub does: a login profile (nvm, asdf) must not switch the runtime.
  const flags = st.pipefail ? ['-e', '-o', 'pipefail'] : ['-e'];
  return new Promise((done) => {
    const child = spawn('bash', ['--noprofile', '--norc', ...flags, '-c', st.script], {
      stdio: 'inherit',
      env,
      cwd: where.dir,
      detached: true, // its own process group, so stopStep reaches every descendant
    });
    currentChild = child;
    if (child.pid) ws.groups.push(child.pid);
    child.on('error', () => done({ ok: false, ms: Date.now() - started }));
    child.on('close', async (code) => {
      currentChild = undefined;
      // bash exiting is not the group exiting: a descendant that ignores SIGTERM would outlive it
      // and keep writing into a workspace about to be deleted. Wait for the group, then SIGKILL.
      if (reaping) await reaping;
      done({ ok: code === 0, ms: Date.now() - started });
    });
  });
}

const cellLabel = (cell) =>
  Object.keys(cell).length > 0
    ? `[${Object.entries(cell)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')}]`
    : '';

const results = [];
let exitCode = 0;
try {
  let snap;
  try {
    snap = snapshotWorkingTree();
  } catch (err) {
    throw new Error(`could not snapshot the working tree: ${err.message}`);
  }

  for (const job of selected) {
    if (interrupted) break;
    const jobDef = wf.jobs[job];
    const cells = expandMatrix(jobDef.strategy?.matrix);
    const wanted = fullMatrix ? cells.length : 1;
    console.log(`\n\u001b[1m━━ ${job} ━━\u001b[0m`);

    const result = {
      job,
      status: 'PASS',
      ms: 0,
      ran: 0,
      failedCells: [],
      unrunnable: [],
      passedOver: [],
    };
    // Like the workflow's `fail-fast: false`, a failing cell does not stop the others.
    for (const cell of cells) {
      if (result.ran >= wanted || interrupted) break;
      const label = cellLabel(cell);
      const plan = planCell(stepsFor(wf, jobDef, cell, currentMajor), {
        currentMajor,
        currentBinDir,
        resolveNode,
        haveDocker,
      });
      if (plan.unrunnable) {
        (fullMatrix ? result.unrunnable : result.passedOver).push({
          cell: label,
          reason: plan.unrunnable,
        });
        console.log(
          `\u001b[33m  cell ${label || '(single)'} cannot run here: ${plan.unrunnable}\u001b[0m`,
        );
        continue;
      }
      if (label) console.log(`\u001b[2m  cell ${label}\u001b[0m`);
      const ws = { ...createWorkspace(snap), groups: [] };
      try {
        for (const st of plan.steps) {
          const where = st.binDir ? ` (node ${st.runtime}, ${st.binDir})` : '';
          console.log(`\u001b[2m  $ ${st.name}${where}\u001b[0m`);
          const r = await runStep(ws, st);
          result.ms += r.ms;
          if (interrupted) break;
          if (!r.ok) {
            result.status = 'FAIL';
            result.failedCells.push(label || '(single)');
            break;
          }
        }
      } finally {
        // As the runner's "Cleaning up orphan processes" at the end of a job: a step may leave a
        // background process (`server &`) for later steps, but none may outlive the cell and keep
        // running against — or writing into — a workspace that is about to be deleted.
        let orphans;
        try {
          orphans = await reapOrphans(ws.groups);
        } catch (err) {
          // Leave this cell's files where a surviving process may still be using them.
          if (err.stuck) runGuard.keep(err.message);
          throw err;
        }
        if (orphans > 0) {
          console.log(
            `\u001b[2m  stopped ${orphans} background process group(s) left by the cell\u001b[0m`,
          );
        }
        if (!runGuard.kept) {
          rmSync(ws.dir, { recursive: true, force: true });
          rmSync(ws.tmp, { recursive: true, force: true });
        }
      }
      result.ran += 1;
    }
    if (result.ran === 0 && !interrupted) {
      result.status = 'SKIPPED';
      if (!fullMatrix) result.unrunnable = result.passedOver.splice(0);
    }
    // Cells deliberately not run because one was enough (default / --all). A job that ran nothing
    // sampled nothing: its cells are reported as unrunnable instead.
    result.sampledOut =
      fullMatrix || result.ran === 0 ? 0 : cells.length - result.ran - result.passedOver.length;
    results.push(result);
  }

  if (interrupted) {
    console.error('\nci-local: interrupted.');
    exitCode = 130;
  } else {
    console.log('\n\u001b[1mci-local summary\u001b[0m');
    for (const r of results) {
      const mark =
        r.status === 'PASS'
          ? '\u001b[32m✓\u001b[0m'
          : r.status === 'FAIL'
            ? '\u001b[31m✗\u001b[0m'
            : '\u001b[33m-\u001b[0m';
      const notes = [];
      if (r.failedCells.length > 0) notes.push(`failed in ${r.failedCells.join(', ')}`);
      if (r.unrunnable.length > 0) notes.push(`${r.unrunnable.length} cell(s) COULD NOT RUN`);
      if (r.passedOver.length > 0) notes.push(`${r.passedOver.length} cell(s) passed over`);
      if (r.sampledOut > 0) {
        notes.push(`${r.ran} of ${r.ran + r.sampledOut + r.passedOver.length} cell(s) sampled`);
      }
      console.log(
        `  ${mark} ${r.job.padEnd(22)} ${r.status}${notes.length ? ` (${notes.join('; ')})` : ''}  ${(r.ms / 1000).toFixed(1)}s`,
      );
      for (const u of r.unrunnable) console.log(`      ${u.cell || '(single)'}: ${u.reason}`);
    }
    exitCode = exitCodeFor(results, { allowSkip });
    const incomplete = results.some((r) => r.status === 'SKIPPED' || r.unrunnable.length > 0);
    if (incomplete && !allowSkip) {
      console.log(
        '\n  Coverage INCOMPLETE — this run did NOT cover what it was asked to (--allow-skip to accept).',
      );
    } else if (incomplete) {
      console.log('\n  Coverage incomplete, accepted by --allow-skip.');
    }
    if (!fullMatrix && results.some((r) => r.sampledOut > 0)) {
      console.log('  Matrix cells were sampled; run with --full-matrix for every cell.');
    }
    console.log('');
  }
} catch (err) {
  console.error(`ci-local: ${err.message}`);
  exitCode = err.stuck ? 1 : 2; // a step that will not die is a failed run, not a usage error
} finally {
  cleanup();
}
// A run that had to leave files behind (a process survived SIGKILL) did not finish cleanly.
if (runGuard.kept && exitCode === 0) exitCode = 1;
process.exit(exitCode);
