import { spawn } from 'node:child_process';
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

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
});
