import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as core from '../src/index.js';

// Every toolkit helper that wraps a caller-supplied aggregate fragment (#300). Eleven of them used
// to interpolate `aggExpr` verbatim, trusting the JSDoc's "must already be safe" — while their
// siblings ran it through assertSingleStatementFragment. A helper is only as safe as its weakest caller.
const WRAPPERS: ReadonlyArray<readonly [string, (frag: string) => string]> = [
  ['candlestickAccessorExpr', (f) => core.candlestickAccessorExpr('open', f)],
  ['distinctCountExpr', (f) => core.distinctCountExpr(f)],
  ['statsAccessor1DExpr', (f) => core.statsAccessor1DExpr('average', f)],
  ['statsAccessor1DExpr (method)', (f) => core.statsAccessor1DExpr('stddev', f, 'population')],
  ['statsAccessor2DExpr', (f) => core.statsAccessor2DExpr('slope', f)],
  ['statsAccessor2DExpr (method)', (f) => core.statsAccessor2DExpr('covariance', f, 'sample')],
  ['approxPercentileExpr', (f) => core.approxPercentileExpr(0.5, f)],
  ['approxPercentileRankExpr', (f) => core.approxPercentileRankExpr(10, f)],
  ['percentileSketchAccessorExpr', (f) => core.percentileSketchAccessorExpr('mean', f)],
  ['tdigestAccessorExpr', (f) => core.tdigestAccessorExpr('mean', f)],
  ['counterAccessorExpr', (f) => core.counterAccessorExpr('rate', f)],
  ['timeWeightAccessorExpr', (f) => core.timeWeightAccessorExpr('average', f)],
  ['timeWeightIntegralExpr', (f) => core.timeWeightIntegralExpr(f, 'hour')],
  ['stateIntoValuesExpr', (f) => core.stateIntoValuesExpr(f)],
  ['stateTimelineExpr', (f) => core.stateTimelineExpr(f)],
  ['statePeriodsExpr', (f) => core.statePeriodsExpr(f, '$1')],
  ['stateAtExpr', (f) => core.stateAtExpr(f, '$1')],
  ['mcvIntoValuesExpr', (f) => core.mcvIntoValuesExpr(f)],
  ['mcvTopNExpr', (f) => core.mcvTopNExpr(f, 3)],
  ['mcvMaxFrequencyExpr', (f) => core.mcvMaxFrequencyExpr(f, '$1')],
  ['mcvMinFrequencyExpr', (f) => core.mcvMinFrequencyExpr(f, '$1')],
  ['heartbeatAccessorExpr', (f) => core.heartbeatAccessorExpr('uptime', f)],
  ['heartbeatLiveAtExpr', (f) => core.heartbeatLiveAtExpr(f, '$1')],
  ['heartbeatLiveRangesExpr', (f) => core.heartbeatLiveRangesExpr(f)],
  ['heartbeatDeadRangesExpr', (f) => core.heartbeatDeadRangesExpr(f)],
];

const HOSTILE = [
  'stats_agg("v")); DROP TABLE victim; --',
  'stats_agg("v") -- swallow the rest',
  'stats_agg("v") /* swallow',
  "stats_agg('x\\''); DROP TABLE victim; --')", // only dangerous with standard_conforming_strings=off
];

describe('toolkit helpers refuse an unsafe aggregate fragment (#300)', () => {
  describe.each(WRAPPERS)('%s', (_name, build) => {
    it.each(HOSTILE)('refuses %j', (frag) => {
      expect(() => build(frag)).toThrow(core.TimescaleError);
    });
    it('still wraps a legal fragment verbatim', () => {
      const legal = `string_agg("v", ';')`;
      expect(build(legal)).toContain(legal);
    });
  });

  it('covers every exported helper that takes an aggExpr (no future helper can skip the guard)', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../src/sql/toolkit.ts', import.meta.url)),
      'utf8',
    );
    // Every `export function name(...aggExpr: string...)` must call assertSingleStatementFragment in its body.
    const fn = /export function (\w+)\(([^)]*)\)[^{]*\{([\s\S]*?)\n\}/g;
    const unguarded: string[] = [];
    const takesAgg: string[] = [];
    for (const [, name, params, body] of src.matchAll(fn)) {
      // All three groups are mandatory in the pattern; a miss means the regex itself changed.
      if (name === undefined || params === undefined || body === undefined) {
        throw new Error('export-function scan lost a capture group');
      }
      if (!/\baggExpr\s*:\s*string/.test(params)) continue;
      takesAgg.push(name);
      if (!/assertSingleStatementFragment\(aggExpr\b/.test(body)) unguarded.push(name);
    }
    expect(unguarded).toEqual([]);
    // Both directions, so the scan cannot pass vacuously: if it ever found NOTHING (a regex
    // regression, a reshaped declaration) this equality fails instead of staying green.
    const covered = [...new Set(WRAPPERS.map(([n]) => n.split(' ')[0]!))].sort();
    expect([...new Set(takesAgg)].sort()).toEqual(covered);
    // And no helper may hide from the scan by being declared as an arrow function.
    expect(src).not.toMatch(/export const \w+\s*=\s*\([^)]*\baggExpr\b/);
  });
});
