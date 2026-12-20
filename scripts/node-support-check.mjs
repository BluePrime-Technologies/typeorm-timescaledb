#!/usr/bin/env node
/**
 * Prove the PUBLISHED artifact works on the Node that is running this script.
 *
 * Why this exists separately from `package-smoke-test.mjs`. The unit matrix cannot run on Node 20:
 * vitest 5 declares `engines: ^22.12.0 || ^24.0.0 || >=26.0.0`, and raising the floor to satisfy a
 * DEVDEPENDENCY is what briefly turned a tooling constraint into a published runtime requirement.
 * The range was restored and the removal scheduled — but "supported" has to mean "verified", not
 * "assumed", or this is exactly the untested public claim the version-claims gate exists to stop.
 *
 * So the deprecated leg is verified the only way it honestly can be: install the real tarballs on
 * that Node and exercise them. No vitest involved, so the toolchain's own floor is irrelevant.
 *
 * Run it under whichever Node you want to certify:
 *   node scripts/node-support-check.mjs        (after `pnpm build`)
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The running subprocess's PROCESS GROUP. Kept apart from the child object on purpose: the direct
 * child exiting does not mean its descendants did (npm's scripts, a postinstall that ignores
 * SIGTERM), so the group — not the child — is what must be gone before anything is removed.
 */
let currentGroup;
let interrupted = false;
const groupAlive = (pgid) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Wait up to the grace period for the group to exit, then SIGKILL what is left and wait for it. */
async function reapGroup(pgid, graceMs = 5000) {
  const deadline = Date.now() + graceMs;
  while (groupAlive(pgid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  if (groupAlive(pgid)) {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // gone between the check and the kill
    }
    while (groupAlive(pgid)) await new Promise((r) => setTimeout(r, 20));
  }
}
/**
 * Run a command ASYNCHRONOUSLY. A synchronous child (execFileSync) blocks the event loop, so a
 * SIGINT/SIGTERM handler cannot run until the child is done — `npm install` would keep going and
 * the script would then carry on and exit 0. Resolves with { code, stdout, stderr } once the child
 * AND every descendant left in its group are gone.
 */
function spawnCollect(cmd, args, opts = {}) {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true, // its own process group, so a signal reaches npm's descendants too
      ...opts,
    });
    currentGroup = child.pid;
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      currentGroup = undefined;
      fail(err);
    });
    child.on('close', async (code, signal) => {
      // Interrupted: the signal handler owns the exit, after the whole group is gone. Never let
      // the caller treat a killed child as a result and carry on.
      if (interrupted) return;
      // A descendant left running (e.g. backgrounded) must not outlive its step.
      if (child.pid && groupAlive(child.pid)) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          // gone
        }
        await reapGroup(child.pid);
      }
      currentGroup = undefined;
      done({ code: code ?? (signal ? 128 : 1), stdout, stderr });
    });
  });
}
/** As execFileSync: the stdout of a successful run, or a thrown error carrying stdout/stderr. */
async function run(cmd, args, opts = {}) {
  const r = await spawnCollect(cmd, args, opts);
  if (r.code !== 0) {
    const err = new Error(`${cmd} ${args.join(' ')} exited ${r.code}\n${r.stderr}`);
    Object.assign(err, r);
    throw err;
  }
  return r.stdout;
}
function assert(cond, message) {
  if (!cond) {
    console.error(`node-support-check FAILED: ${message}`);
    process.exit(1);
  }
}
function tarballName(pkgJsonPath) {
  const { name, version } = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  return `${name.replace('@', '').replace('/', '-')}-${version}.tgz`;
}

// Mirror packages/typeorm/src/cli/node-support.ts. Duplicated on purpose: this script must be
// runnable on a Node the workspace itself cannot install on, so it cannot import from the build.
//
// It mirrors that module's PRERELEASE POLICY too — classify by release LINE, not by
// `semver.satisfies`. A strict check here would refuse to certify a Node 22 RC, and would call a
// Node 23 nightly "outside the declared range" even though it is newer than anything the range
// names. The published `engines` field remains the strict contract; this script certifies the
// runtime behaviour.
const v = /^v?(\d+)\.(\d+)/.exec(process.version);
assert(v !== null, `could not parse process.version ${process.version}`);
const major = Number(v[1]);
const minor = Number(v[2]);
const isDeprecatedLeg = major === 20 && minor >= 19;
const isSupported = isDeprecatedLeg || major > 22 || (major === 22 && minor >= 12);

console.log(`node-support-check on ${process.version} (deprecated leg: ${isDeprecatedLeg})`);
assert(
  isSupported,
  `${process.version} is outside the declared range ^20.19.0 || >=22.12.0 — nothing to certify`,
);

// ONE temporary parent, cleaned up from the moment it exists: on a pass, a failed assertion
// (process.exit), a thrown error, or Ctrl-C / SIGTERM (which otherwise skip 'exit' handlers).
const workDir = mkdtempSync(join(tmpdir(), 'tsdb-nodesupport-'));
process.on('exit', () => {
  if (process.env.KEEP_NODE_SUPPORT_TMP !== '1') rmSync(workDir, { recursive: true, force: true });
});
let stopping;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    interrupted = true;
    // Forward to the subprocess's whole group, wait until every member is gone (SIGKILL after the
    // grace period), and only then exit 130 — so the 'exit' clean-up never removes a directory a
    // signal-resistant descendant is still writing into.
    stopping ??= (async () => {
      const pgid = currentGroup;
      if (pgid) {
        try {
          process.kill(-pgid, sig);
        } catch {
          // already gone
        }
        await reapGroup(pgid);
      }
      process.exit(130);
    })();
  });
}
const packDir = join(workDir, 'pack');
const projectDir = join(workDir, 'proj');
mkdirSync(projectDir);
mkdirSync(packDir, { recursive: true });

const coreTarball = join(packDir, tarballName(join(root, 'packages/core/package.json')));
const typeormTarball = join(packDir, tarballName(join(root, 'packages/typeorm/package.json')));
// @blueprime/cross-store declares the same `engines` range, so its Node 20 claim needs the same proof.
const crossStoreTarball = join(
  packDir,
  tarballName(join(root, 'packages/cross-store/package.json')),
);

await run('pnpm', ['--dir', join(root, 'packages/core'), 'pack', '--pack-destination', packDir]);
await run('pnpm', ['--dir', join(root, 'packages/typeorm'), 'pack', '--pack-destination', packDir]);
await run('pnpm', [
  '--dir',
  join(root, 'packages/cross-store'),
  'pack',
  '--pack-destination',
  packDir,
]);
assert(existsSync(coreTarball), `expected core tarball at ${coreTarball}`);
assert(existsSync(typeormTarball), `expected typeorm tarball at ${typeormTarball}`);
assert(existsSync(crossStoreTarball), `expected cross-store tarball at ${crossStoreTarball}`);

writeFileSync(
  join(projectDir, 'package.json'),
  JSON.stringify({ name: 'node-support-check', private: true, type: 'module' }, null, 2),
);

await run(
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
    // Peers of the ./nestjs entrypoint, so it is exercised on this runtime too.
    '@nestjs/common@11',
    '@nestjs/core@11',
    'rxjs@7',
  ],
  { cwd: projectDir },
);

// Exercise real logic, not just module resolution: a package can import cleanly and still be
// broken by a syntax or API level the runtime does not accept.
writeFileSync(
  join(projectDir, 'check.mjs'),
  `
import 'reflect-metadata';
import * as pkg from 'typeorm-timescaledb';
import * as core from '@blueprime/timescaledb-core';

if (typeof pkg.createTimescale !== 'function') throw new Error('missing createTimescale');
if (typeof pkg.diffSchemaState !== 'function') throw new Error('missing diffSchemaState re-export');
if (typeof core.createHypertableSQL !== 'function') throw new Error('missing core SQL export');
const nest = await import('typeorm-timescaledb/nestjs');
if (typeof nest.TimescaleModule !== 'function') throw new Error('missing NestJS TimescaleModule');

// cross-store: every entrypoint, plus logic that runs on this runtime rather than mere resolution.
const xs = await import('@blueprime/cross-store');
const xsTypeorm = await import('@blueprime/cross-store/typeorm');
const xsPrisma = await import('@blueprime/cross-store/prisma');
if (typeof xs.ReferenceRegistry !== 'function') throw new Error('missing cross-store ReferenceRegistry');
if (typeof xsTypeorm.DataSourceAdapter !== 'function') throw new Error('missing cross-store/typeorm DataSourceAdapter');
if (typeof xsPrisma.PrismaAdapter !== 'function') throw new Error('missing cross-store/prisma PrismaAdapter');
const sql = xsPrisma.buildFindManySql({
  table: 'public.sensor',
  column: 'id',
  columnType: 'uuid',
  ids: ['00000000-0000-0000-0000-000000000001'],
});
if (typeof sql?.text !== 'string' || !sql.text.includes('ANY($1::uuid[])')) {
  throw new Error('cross-store buildFindManySql produced unexpected SQL on this runtime: ' + JSON.stringify(sql));
}

const d = \`SELECT time_bucket('01:00:00'::interval, "time") AS bucket, sensor_id, avg(value) AS avg_value
  FROM sensor_reading GROUP BY (time_bucket('01:00:00'::interval, "time")), sensor_id;\`;
const facets = core.extractCaggFacets(d);
if (facets === undefined) throw new Error('facet parser returned undefined on this runtime');
const wider = core.extractCaggFacets(d.replaceAll('01:00:00', '24:00:00'));
if (core.caggFacetsEqual(facets, wider)) throw new Error('drift not detected on this runtime');
console.log('runtime check OK');
`,
);
const out = await run('node', ['check.mjs'], { cwd: projectDir });
assert(out.includes('runtime check OK'), `runtime check did not report OK: ${out}`);

// The CommonJS build is a separate artifact (dist/cjs); require() it on this runtime as well.
writeFileSync(
  join(projectDir, 'check.cjs'),
  `
require('reflect-metadata');
// Resolution first: Node can require() an ES module too, so the exports alone would not prove the
// CommonJS artifact (dist/cjs) is the one a require() gets.
for (const id of ['typeorm-timescaledb', 'typeorm-timescaledb/nestjs', '@blueprime/timescaledb-core']) {
  const resolved = require.resolve(id);
  if (!/[\\\\/]dist[\\\\/]cjs[\\\\/]/.test(resolved)) {
    throw new Error(id + ' resolved to ' + resolved + ' under require(), not dist/cjs');
  }
}
const pkg = require('typeorm-timescaledb');
const nest = require('typeorm-timescaledb/nestjs');
const core = require('@blueprime/timescaledb-core');
if (typeof pkg.createTimescale !== 'function') throw new Error('missing CJS createTimescale');
if (typeof nest.TimescaleModule !== 'function') throw new Error('missing CJS TimescaleModule');
if (typeof core.createHypertableSQL !== 'function') throw new Error('missing CJS core export');
console.log('cjs check OK');
`,
);
const cjsOut = await run('node', ['check.cjs'], { cwd: projectDir });
assert(cjsOut.includes('cjs check OK'), `CJS check did not report OK: ${cjsOut}`);

// The deprecation notice must fire on the deprecated leg and stay silent elsewhere. A notice that
// never actually prints is the same as not having one.
const binPath = join(projectDir, 'node_modules', '.bin', 'typeorm-timescaledb');

// Capture STDERR specifically: the notice is written there on purpose so that piping `check`
// output into a parser stays unaffected. Reading the two streams separately proves it is on the
// stream we claim, not merely somewhere in the output.
const help = await spawnCollect(binPath, ['--help'], { cwd: projectDir });
const helpStderr = help.stderr;

// The Node 22 leg asserts a NEGATIVE ("no deprecation notice"), which a CLI that printed nothing —
// or did not run at all — would satisfy vacuously. Anchor it on a positive first: the bin must
// actually have produced its usage text on STDOUT. This also proves the notice is on the other
// stream rather than merely absent.
const helpStdout = help.stdout;
assert(
  helpStdout.includes('Usage:'),
  `the CLI produced no usage text on stdout, so the deprecation assertions below would be vacuous: ${JSON.stringify(helpStdout.slice(0, 200))}`,
);
assert(
  !helpStdout.includes('DEPRECATED'),
  'the deprecation notice reached STDOUT; it must go to stderr so `check` output stays parseable',
);

if (isDeprecatedLeg) {
  assert(
    helpStderr.includes('DEPRECATED'),
    `expected the CLI to warn on ${process.version}, got stderr: ${JSON.stringify(helpStderr)}`,
  );
  console.log('deprecation notice present on stderr');
} else {
  assert(
    !helpStderr.includes('DEPRECATED'),
    `CLI warned about deprecation on a current Node (${process.version}): ${JSON.stringify(helpStderr)}`,
  );
  console.log('no deprecation notice on a current Node, as expected');
}

console.log(`node-support-check passed on ${process.version}`);
