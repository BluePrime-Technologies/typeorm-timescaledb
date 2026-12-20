import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'node-support-check.mjs');

const made = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
};

// Zombie-aware, as the code under test: where PID 1 does not reap orphans (a bare Linux
// container), a killed process lingers as a zombie and kill(pid, 0) still succeeds.
const alive = (pid) => {
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  const stat = ps.stdout.trim();
  return ps.status === 0 && stat !== '' && !stat.startsWith('Z');
};

describe('node-support-check interruption', () => {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    it(`forwards ${sig} to the running subprocess, exits 130 and removes its temp dir`, async () => {
      // A `pnpm` that never finishes, standing in for a long `pnpm pack` / `npm install`. With a
      // synchronous child the handler could not run until it ended, and the script went on to 0.
      const bin = tmp('nsc-bin-');
      const pidFile = join(tmp('nsc-pid-'), 'pid');
      writeFileSync(
        join(bin, 'pnpm'),
        `#!/bin/sh\necho $$ > "${pidFile}"\nwhile :; do sleep 1; done\n`,
      );
      chmodSync(join(bin, 'pnpm'), 0o755);
      const scratch = tmp('nsc-tmp-');
      const child = spawn(process.execPath, [SCRIPT], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: scratch },
        stdio: 'ignore',
      });
      const closed = new Promise((done) => child.on('close', (code) => done(code)));
      while (!existsSync(pidFile) || readFileSync(pidFile, 'utf8').trim() === '') {
        await new Promise((r) => setTimeout(r, 50));
      }
      const fake = Number(readFileSync(pidFile, 'utf8'));
      child.kill(sig);
      expect(await closed).toBe(130);
      let still = alive(fake);
      for (let i = 0; i < 40 && still; i++) {
        await new Promise((r) => setTimeout(r, 50));
        still = alive(fake);
      }
      expect(still).toBe(false);
      expect(readdirSync(scratch).filter((f) => f.startsWith('tsdb-nodesupport-'))).toEqual([]);
    }, 20_000);
  }
  it('waits for a signal-resistant grandchild with redirected stdio before cleaning up', async () => {
    // The direct child exits on SIGTERM at once (so its 'close' fires immediately); the grandchild
    // ignores SIGTERM and holds no stdio of ours — only reaping the GROUP can stop it.
    const bin = tmp('nsc-bin-');
    const pids = tmp('nsc-pid-');
    const gpidFile = join(pids, 'gpid');
    const writes = join(pids, 'writes');
    writeFileSync(
      join(bin, 'pnpm'),
      `#!/bin/sh
sh -c 'trap "" TERM INT; echo $$ > "${gpidFile}"; while :; do touch "${writes}"; sleep 0.2; done' >/dev/null 2>&1 </dev/null &
while :; do sleep 1; done
`,
    );
    chmodSync(join(bin, 'pnpm'), 0o755);
    const scratch = tmp('nsc-tmp-');
    const child = spawn(process.execPath, [SCRIPT], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: scratch },
      stdio: 'ignore',
    });
    const closed = new Promise((done) => child.on('close', (code) => done(code)));
    while (!existsSync(gpidFile) || readFileSync(gpidFile, 'utf8').trim() === '') {
      await new Promise((r) => setTimeout(r, 50));
    }
    const grandchild = Number(readFileSync(gpidFile, 'utf8'));
    child.kill('SIGTERM');
    expect(await closed).toBe(130);
    // Gone BEFORE the script exited — no polling grace here beyond the kernel reaping the orphan.
    let still = alive(grandchild);
    for (let i = 0; i < 10 && still; i++) {
      await new Promise((r) => setTimeout(r, 20));
      still = alive(grandchild);
    }
    expect(still).toBe(false);
    expect(readdirSync(scratch).filter((f) => f.startsWith('tsdb-nodesupport-'))).toEqual([]);
  }, 30_000);
  it('starts no further subprocess when a signal arrives while a finished step is being reaped', async () => {
    // The first `pnpm` exits 0 but leaves a SIGTERM-ignoring descendant, so the close handler is
    // inside its 5s grace wait when the signal lands. Resuming from that wait must not start the
    // next `pnpm` (which would record itself in `later`).
    const bin = tmp('nsc-bin-');
    const pids = tmp('nsc-pid-');
    const gpidFile = join(pids, 'gpid');
    const later = join(pids, 'later');
    writeFileSync(
      join(bin, 'pnpm'),
      `#!/bin/sh
case "$*" in
  *packages/core*)
    sh -c 'trap "" TERM INT; echo $$ > "${gpidFile}"; while :; do sleep 1; done' >/dev/null 2>&1 </dev/null &
    exit 0 ;;
  *) echo "$*" >> "${later}"; exit 0 ;;
esac
`,
    );
    chmodSync(join(bin, 'pnpm'), 0o755);
    const scratch = tmp('nsc-tmp-');
    const child = spawn(process.execPath, [SCRIPT], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: scratch },
      stdio: 'ignore',
    });
    const closed = new Promise((done) => child.on('close', (code) => done(code)));
    while (!existsSync(gpidFile) || readFileSync(gpidFile, 'utf8').trim() === '') {
      await new Promise((r) => setTimeout(r, 50));
    }
    const grandchild = Number(readFileSync(gpidFile, 'utf8'));
    await new Promise((r) => setTimeout(r, 300)); // the close handler is now waiting on the group
    child.kill('SIGTERM');
    expect(await closed).toBe(130);
    await new Promise((r) => setTimeout(r, 500)); // a wrongly started `pnpm` would have run by now
    expect(existsSync(later) ? readFileSync(later, 'utf8') : '').toBe('');
    expect(alive(grandchild)).toBe(false);
    expect(readdirSync(scratch).filter((f) => f.startsWith('tsdb-nodesupport-'))).toEqual([]);
  }, 30_000);
});
