/**
 * Process-group lifecycle shared by ci-local and node-support-check: is a group still running, and
 * stop it — bounded, so a group that cannot be reaped is reported instead of waited on forever.
 *
 * Plain Node built-ins only: node-support-check imports this on Node 20, outside the workspace.
 */
import { spawnSync } from 'node:child_process';

/**
 * Classify a process group from `ps -A -o pid=,pgid=,stat=` output. A group whose every member is
 * a ZOMBIE (stat `Z…`) is finished: it is waiting for a parent to reap it, which in a container
 * whose PID 1 does not reap orphans may never happen — yet `kill(-pgid, 0)` still succeeds.
 * @returns {'gone' | 'zombie' | 'alive'}
 */
export function classifyGroup(pgid, psText) {
  const states = [];
  for (const line of psText.split('\n')) {
    const [, groupId, stat] = line.trim().split(/\s+/);
    if (Number(groupId) === pgid && stat) states.push(stat);
  }
  if (states.length === 0) return 'gone';
  return states.every((s) => s.startsWith('Z')) ? 'zombie' : 'alive';
}

/** Whether the group still has a member that is not a zombie. */
export function groupRunning(pgid) {
  try {
    process.kill(-pgid, 0);
  } catch {
    return false;
  }
  // kill(0) cannot tell a zombie from a live process; ps can. Without ps, trust kill.
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8' });
  if (ps.status !== 0) return true;
  return classifyGroup(pgid, ps.stdout) === 'alive';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait up to `graceMs` for the group to exit, then SIGKILL it and wait up to `killWaitMs` more.
 * Resolves `true` once nothing but zombies (or nothing) is left, `false` if live members survived
 * even SIGKILL (uninterruptible sleep) — the caller must report that, not assume it is gone.
 */
export async function reapGroup(
  pgid,
  { graceMs = 5000, killWaitMs = 5000, pollMs = 50, isRunning = groupRunning } = {},
) {
  const deadline = Date.now() + graceMs;
  while (isRunning(pgid) && Date.now() < deadline) await sleep(pollMs);
  if (!isRunning(pgid)) return true;
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    return true; // gone between the check and the kill
  }
  const killDeadline = Date.now() + killWaitMs;
  while (isRunning(pgid) && Date.now() < killDeadline) await sleep(pollMs);
  return !isRunning(pgid);
}

/** SIGTERM a group if it is still running, then reap it. Resolves as reapGroup does. */
export async function stopGroup(pgid, sig = 'SIGTERM', opts) {
  if (!groupRunning(pgid)) return true;
  try {
    process.kill(-pgid, sig);
  } catch {
    return true;
  }
  return reapGroup(pgid, opts);
}
