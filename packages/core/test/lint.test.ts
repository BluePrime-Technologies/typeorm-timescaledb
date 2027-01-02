import { describe, expect, it } from 'vitest';
import {
  ANALYZERS,
  classifyOperation,
  formatLintFindings,
  lintPlan,
  type Operation,
  type Plan,
} from '../src/index.js';

const plan = (...operations: Operation[]): Plan => ({
  steps: operations.map((operation) => ({ operation, ...classifyOperation(operation) })),
});
const codes = (p: Plan): string[] => lintPlan(p).map((f) => f.code);

describe('lintPlan — analyzer set', () => {
  it('says nothing about an empty plan', () => {
    expect(lintPlan({ steps: [] })).toEqual([]);
    expect(formatLintFindings([])).toBe('No lint findings.');
  });

  it('TSDB002: flags a rename as breaking clients on the old name', () => {
    const found = lintPlan(plan({ kind: 'renameHypertable', from: 'public.a', to: 'public.b' }));
    const f = found.find((x) => x.code === 'TSDB002');
    expect(f?.severity).toBe('error');
    // The value is the CONSEQUENCE, not the restatement — a rename is safe for the database and
    // fatal for an app still querying the old name, which nothing else in the engine looks at.
    expect(f?.detail).toMatch(/ACCESS EXCLUSIVE/);
    expect(f?.detail).toMatch(/still referencing public\.a fails/);
    expect(f?.remediation).toMatch(/same window/);
  });

  it('TSDB003: flags that a columnstore change leaves existing chunks stale', () => {
    const f = lintPlan(
      plan({
        kind: 'alterColumnstoreConfig',
        table: 'public.m',
        from: { segmentBy: ['a'], orderBy: [] },
        to: { segmentBy: ['b'], orderBy: [] },
      }),
    ).find((x) => x.code === 'TSDB003');
    // The exact silent-wrongness the recompression planner exists for — named, with the remedy.
    expect(f?.detail).toMatch(/drift check will look clean while the stored data does not match/);
    expect(f?.remediation).toMatch(/planRecompression/);
  });

  it('TSDB004: corrects the common belief that a chunk-interval change is retroactive', () => {
    const f = lintPlan(
      plan({ kind: 'setChunkInterval', table: 'public.m', from: '1 day', to: '1 hour' }),
    ).find((x) => x.code === 'TSDB004');
    expect(f?.severity).toBe('info');
    expect(f?.detail).toMatch(/existing chunks keep 1 day/);
  });

  it('TSDB009: catches a step targeting a name renamed EARLIER in the same plan', () => {
    // The plan-level catch a per-operation classification structurally cannot make.
    const found = lintPlan(
      plan(
        { kind: 'renameHypertable', from: 'public.old', to: 'public.new' },
        { kind: 'addRetentionPolicy', table: 'public.old', dropAfter: '30 days' },
      ),
    );
    const f = found.find((x) => x.code === 'TSDB009');
    expect(f?.severity).toBe('error');
    expect(f?.detail).toMatch(/no longer exists and the statement will fail/);
  });

  it('TSDB009: does NOT fire when the step precedes the rename', () => {
    // Order is the whole point of the rule; firing regardless would make it noise.
    const found = lintPlan(
      plan(
        { kind: 'addRetentionPolicy', table: 'public.old', dropAfter: '30 days' },
        { kind: 'renameHypertable', from: 'public.old', to: 'public.new' },
      ),
    );
    expect(found.map((f) => f.code)).not.toContain('TSDB009');
  });

  it('TSDB010: reports a repeated object ONCE, not per step', () => {
    const found = lintPlan(
      plan(
        { kind: 'addRetentionPolicy', table: 'public.m', dropAfter: '30 days' },
        { kind: 'setChunkInterval', table: 'public.m', from: '1 day', to: '1 hour' },
        { kind: 'addCompressionPolicy', table: 'public.m', after: '7 days' },
      ),
    ).filter((f) => f.code === 'TSDB010');
    expect(found).toHaveLength(1);
    expect(found[0]?.detail).toMatch(/3 steps/);
  });

  it('orders findings most-severe first, then by step', () => {
    const found = lintPlan(
      plan(
        { kind: 'setChunkInterval', table: 'public.m', from: '1 day', to: '1 hour' }, // info
        { kind: 'renameHypertable', from: 'public.a', to: 'public.b' }, // error
      ),
    );
    expect(found[0]?.severity).toBe('error');
  });

  it('every analyzer has a unique, stable code', () => {
    const all = ANALYZERS.map((a) => a.code);
    expect(new Set(all).size).toBe(all.length);
    // TSDB005 is deliberately absent — reserved for the chunk-rewrite rule arriving with #195. A
    // reused code would mean two different things across versions, which is worse than a gap.
    expect(all).not.toContain('TSDB005');
    expect(all.every((c) => /^TSDB\d{3}$/.test(c))).toBe(true);
  });

  it('TSDB009 sees a rename even when the two steps spell the table differently', () => {
    // Raw string equality made `public.old` and `old` different tables to the linter — the quietest
    // possible way for a rule to fail, since it simply reports nothing.
    const found = lintPlan(
      plan(
        { kind: 'renameHypertable', from: 'public.old', to: 'public.new' },
        { kind: 'addRetentionPolicy', table: 'old', dropAfter: '30 days' },
      ),
    );
    expect(found.map((f) => f.code)).toContain('TSDB009');
  });

  it('names the table on a rename finding, rather than leaving object undefined', () => {
    // objectOf had no case for renameHypertable (it has from/to, no `table`), so every plan-level
    // rule skipped renames and the finding itself carried no object.
    const f = lintPlan(plan({ kind: 'renameHypertable', from: 'public.a', to: 'public.b' })).find(
      (x) => x.code === 'TSDB002',
    );
    expect(f?.object).toBe('public.a');
  });

  it('TSDB006 fires on removing a retention policy', () => {
    const f = lintPlan(
      plan({ kind: 'removeRetentionPolicy', table: 'public.m', restoreAfter: '30 days' }),
    ).find((x) => x.code === 'TSDB006');
    expect(f?.severity).toBe('warning');
    expect(f?.detail).toMatch(/grows without bound/);
  });

  it('TSDB007 fires on removing a compression policy', () => {
    const f = lintPlan(
      plan({ kind: 'removeCompressionPolicy', table: 'public.m', restoreAfter: '7 days' }),
    ).find((x) => x.code === 'TSDB007');
    expect(f?.severity).toBe('warning');
    expect(f?.detail).toMatch(/new ones will not be/);
  });

  it('TSDB008 fires when enabling a columnstore with a threshold', () => {
    const f = lintPlan(
      plan({ kind: 'addColumnstorePolicy', table: 'public.m', after: '7 days' }),
    ).find((x) => x.code === 'TSDB008');
    expect(f?.severity).toBe('info');
    expect(f?.detail).toMatch(/one-off IO burst/);
  });

  it('TSDB001 fires on a refuse-by-default step', () => {
    // Shortening a retention threshold is the reachable refuse-by-default operation.
    const found = lintPlan(
      plan({
        kind: 'alterRetentionPolicy',
        table: 'public.m',
        from: '90 days',
        to: '30 days',
      }),
    );
    expect(found.map((f) => f.code)).toContain('TSDB001');
  });

  it('TSDB001 fires on adding a retention policy — infinite retention becomes finite (#324)', () => {
    const found = lintPlan(
      plan({ kind: 'addRetentionPolicy', table: 'public.m', dropAfter: '90 days' }),
    );
    const tsdb001 = found.find((f) => f.code === 'TSDB001');
    expect(tsdb001?.detail).toContain('shortens retention from infinite');
  });

  it('does not fire on a plain, unremarkable plan', () => {
    // A linter that flags everything gets ignored, which is the same as not having one.
    const quiet = plan({
      kind: 'createHypertable',
      table: 'public.m',
      timeColumn: 'ts',
      chunkInterval: '1 day',
    });
    expect(codes(quiet).filter((c) => c !== 'TSDB010')).toEqual([]);
  });
});

describe('formatLintFindings', () => {
  it('states that findings do NOT block, so a clean lint is not read as approval', () => {
    const text = formatLintFindings(
      lintPlan(plan({ kind: 'renameHypertable', from: 'a', to: 'b' })),
    );
    expect(text).toMatch(/do not block/);
    expect(text).toMatch(/safety gate/);
    expect(text).toMatch(/✖ TSDB002/);
    expect(text).toMatch(/→ /); // the remediation is rendered, not just stored
  });
});

describe('TSDB010 — a rename and its follow-up steps are ONE object', () => {
  // `objectOf` returns `from` for a renameHypertable (deliberately — the step acts on the name that
  // exists when it runs), while every later step targets `to`. So the plan shape where this rule is
  // most useful — "you renamed this table AND changed things on it" — was the one shape it never
  // fired for.
  const step = (operation: Operation) => ({ operation, ...classifyOperation(operation) });

  it('fires for a rename plus a follow-up on the new name', () => {
    const plan: Plan = {
      steps: [
        step({ kind: 'renameHypertable', from: 'public.old', to: 'public.new' }),
        step({ kind: 'alterRetentionPolicy', table: 'public.new', from: '30 days', to: '90 days' }),
      ],
    };
    expect(lintPlan(plan).map((f) => f.code)).toContain('TSDB010');
  });

  it('does not merge two unrelated tables', () => {
    const plan: Plan = {
      steps: [
        step({ kind: 'alterRetentionPolicy', table: 'public.a', from: '30 days', to: '90 days' }),
        step({ kind: 'alterRetentionPolicy', table: 'public.b', from: '30 days', to: '90 days' }),
      ],
    };
    expect(lintPlan(plan).map((f) => f.code)).not.toContain('TSDB010');
  });
});
