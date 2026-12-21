import { TimescaleError, TimescaleErrorCode } from '@blueprime/timescaledb-core';

/**
 * A refusal: generating this migration would produce one that fails on apply, loses data, or
 * misleads. `guard` is stable and is what callers branch on; the message is for people and may
 * change. Shared by every migration generator so the same situation is refused the same way.
 */
export function refusal(
  guard: string,
  message: string,
  context: Record<string, unknown> = {},
): TimescaleError {
  return new TimescaleError(TimescaleErrorCode.MIGRATION_REFUSED, message, { guard, ...context });
}

/**
 * The drift diff (core's `diffSchemaState`) and the search-schema lookup throw `INVALID_ARGUMENT`
 * when the LIVE database conflicts with valid declarations, and tag each with
 * `context.liveConflict`. For a migration generator that is a refusal — the same declarations
 * generate fine against another database — so it is reported as one, with the tag as its
 * `context.guard`. Anything else (a genuinely invalid declaration or argument) is returned as is.
 */
export function refusalForLiveConflict(error: unknown): unknown {
  if (
    error instanceof TimescaleError &&
    error.code === TimescaleErrorCode.INVALID_ARGUMENT &&
    typeof error.context['liveConflict'] === 'string'
  ) {
    return refusal(error.context['liveConflict'], error.message, { ...error.context });
  }
  return error;
}
