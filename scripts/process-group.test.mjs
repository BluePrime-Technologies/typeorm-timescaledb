import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { classifyGroup, groupRunning, reapGroup, stopGroup } from './process-group.mjs';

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
