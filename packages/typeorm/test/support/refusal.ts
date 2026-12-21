import { TimescaleErrorCode } from '@blueprime/timescaledb-core';

/**
 * Tests identify a refusal by its code and stable `context.guard`, never by message text (#312):
 * messages are for people and get reworded.
 *
 *   expect(thrownBy(() => compose(...))).toMatchObject(refused('strict-filter', { side: 'up' }));
 *   await expect(generate(ds)).rejects.toMatchObject(refused('rename-target-occupied'));
 */
export function refused(
  guard: string,
  context: Record<string, unknown> = {},
): { code: string; context: Record<string, unknown> } {
  return { code: TimescaleErrorCode.MIGRATION_REFUSED, context: { guard, ...context } };
}

/** What `fn` throws; fails the test when it returns normally. */
export function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}
