import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyGroup,
  groupRunning,
  reapGroup,
  stopGroup,
  workspaceGuard,
} from './process-group.mjs';

const ps = (rows) => rows.map(([pid, pgid, stat]) => `  ${pid}  ${pgid} ${stat}`).join('\n');

describe('classifyGroup', () => {
  it('is gone when no process carries the group id', () => {
    expect(
      classifyGroup(
        500,
        ps([
          [1, 1, 'Ss'],
          [600, 600, 'S'],
        ]),
      ),
    ).toBe('gone');
  });
  it('is a zombie group when every member is a zombie — kill(0) alone would wait forever', () => {
    expect(
      classifyGroup(
        500,
        ps([
          [500, 500, 'Z'],
          [501, 500, 'Z+'],
          [1, 1, 'Ss'],
        ]),
      ),
    ).toBe('zombie');
  });
  it('is alive while any member is not a zombie', () => {
    expect(
      classifyGroup(
        500,
        ps([
          [500, 500, 'Z'],
          [501, 500, 'S+'],
        ]),
      ),
    ).toBe('alive');
  });
  it('does not match a pid or a group id that merely shares digits', () => {
    expect(
      classifyGroup(
        50,
        ps([
          [50, 5000, 'S'],
          [5000, 500, 'S'],
        ]),
      ),
    ).toBe('gone');
  });
});

const detachedSleep = (script = 'sleep 30') => {
  const child = spawn('sh', ['-c', script], { detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid;
};

describe('reapGroup / stopGroup', () => {
  it('stops a live group, escalating to SIGKILL when SIGTERM is ignored', async () => {
    const pgid = detachedSleep('trap "" TERM; while :; do sleep 1; done');
    await new Promise((r) => setTimeout(r, 100));
    expect(groupRunning(pgid)).toBe(true);
    expect(await stopGroup(pgid, 'SIGTERM', { graceMs: 200 })).toBe(true);
    expect(groupRunning(pgid)).toBe(false);
  });

  it('gives up after the post-SIGKILL bound instead of polling forever, and says so', async () => {
    const pgid = detachedSleep();
    const started = Date.now();
    // A group that never stops looking alive (a member stuck in uninterruptible sleep).
    const ok = await reapGroup(pgid, {
      graceMs: 50,
      killWaitMs: 200,
      pollMs: 10,
      isRunning: () => true,
    });
    expect(ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    // The real group did receive the SIGKILL.
    for (let i = 0; i < 50 && groupRunning(pgid); i++) await new Promise((r) => setTimeout(r, 20));
    expect(groupRunning(pgid)).toBe(false);
  });

  it('treats a group that is already gone as stopped', async () => {
    const pgid = detachedSleep('exit 0');
    for (let i = 0; i < 50 && groupRunning(pgid); i++) await new Promise((r) => setTimeout(r, 20));
    expect(await stopGroup(pgid)).toBe(true);
  });
});

describe('workspaceGuard', () => {
  const workspace = () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg-guard-'));
    writeFileSync(join(dir, 'in-use'), 'x');
    return dir;
  };

  it('removes the workspace when nothing kept it', () => {
    const dir = workspace();
    const guard = workspaceGuard(dir, { log: () => {} });
    expect(guard.cleanup()).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it('leaves the workspace in place, and prints its path, when a reap timed out', async () => {
    const dir = workspace();
    const logged = [];
    const guard = workspaceGuard(dir, { log: (m) => logged.push(m) });
    const pgid = detachedSleep();
    // A member that never stops looking alive: the reap times out after SIGKILL.
    const ok = await reapGroup(pgid, {
      graceMs: 20,
      killWaitMs: 50,
      pollMs: 5,
      isRunning: () => true,
    });
    if (!ok) guard.keep(`process group ${pgid} survived SIGKILL`);
    try {
      expect(guard.kept).toBe(true);
      expect(guard.cleanup()).toBe(false);
      expect(existsSync(join(dir, 'in-use'))).toBe(true);
      expect(logged).toEqual([`left ${dir} in place: process group ${pgid} survived SIGKILL`]);
      // Idempotent: a second clean-up (the 'exit' handler after finally) still keeps it.
      expect(guard.cleanup()).toBe(false);
      expect(existsSync(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
