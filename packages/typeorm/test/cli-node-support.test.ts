import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEPRECATED_NODE_MAJOR,
  NODE_20_EOL,
  NODE_SUPPORT_REMOVED_IN,
  deprecatedNodeNotice,
  isSupportedNode,
  nodeMajor,
  warnIfDeprecatedNode,
} from '../src/cli/node-support.js';

describe('nodeMajor', () => {
  it('reads the major from a process.version-shaped string, with or without the v', () => {
    expect(nodeMajor('v20.19.0')).toBe(20);
    expect(nodeMajor('22.12.0')).toBe(22);
    expect(nodeMajor('v24.3.1')).toBe(24);
  });

  it('returns undefined rather than guessing on anything unparseable', () => {
    // A deprecation notice aimed at a runtime we failed to identify is worse than silence, so
    // every one of these must yield NO warning rather than a defaulted major.
    for (const v of ['', 'v', 'node', 'vX.1.0', '20', 'v-1.0.0']) {
      expect(nodeMajor(v)).toBeUndefined();
    }
  });
});

describe('deprecatedNodeNotice', () => {
  it('warns on Node 20 and names the EOL date and the removing release', () => {
    const notice = deprecatedNodeNotice('v20.19.0');
    expect(notice).toBeDefined();
    expect(notice).toContain('DEPRECATED');
    // The date and the version are the whole point: "deprecated, upgrade sometime" is not
    // actionable, and if either drifts from the docs the notice becomes a lie.
    expect(notice).toContain(NODE_20_EOL);
    expect(notice).toContain(NODE_SUPPORT_REMOVED_IN);
  });

  it('is silent on every supported Node', () => {
    expect(deprecatedNodeNotice('v22.12.0')).toBeUndefined();
    expect(deprecatedNodeNotice('v22.19.0')).toBeUndefined();
    expect(deprecatedNodeNotice('v24.0.0')).toBeUndefined();
    expect(deprecatedNodeNotice('v26.1.0')).toBeUndefined();
  });

  it('is silent on an unidentifiable runtime', () => {
    expect(deprecatedNodeNotice('not-a-version')).toBeUndefined();
  });

  it('says NOT SUPPORTED, not merely deprecated, below the deprecated floor', () => {
    const notice = deprecatedNodeNotice('v18.20.0');
    expect(notice).toBeDefined();
    expect(notice).toContain('NOT supported');
    expect(notice).not.toContain('is DEPRECATED');
  });

  it('follows the engines range exactly at every boundary, minors included', () => {
    // `^20.19.0 || >=22.12.0`. Comparing majors alone got three of these wrong: it called Node 21
    // "deprecated" though it was never supported, and admitted 20.1.0 and 22.11.0 though both sit
    // outside the range while sharing a major with versions inside it.
    expect(deprecatedNodeNotice(`v${String(DEPRECATED_NODE_MAJOR)}.19.0`)).toContain('DEPRECATED');
    expect(deprecatedNodeNotice('v20.20.2')).toContain('DEPRECATED');
    expect(deprecatedNodeNotice('v20.18.9')).toContain('NOT supported');
    expect(deprecatedNodeNotice('v21.7.3')).toContain('NOT supported');
    expect(deprecatedNodeNotice('v22.11.0')).toContain('NOT supported');
    expect(deprecatedNodeNotice('v22.12.0')).toBeUndefined();
    expect(deprecatedNodeNotice('v23.0.0')).toBeUndefined();
  });

  it('isSupportedNode agrees with the declared range', () => {
    for (const ok of ['v20.19.0', 'v20.20.2', 'v22.12.0', 'v24.3.1', 'v26.0.0']) {
      expect(isSupportedNode(ok)).toBe(true);
    }
    for (const no of ['v18.20.0', 'v20.18.9', 'v21.7.3', 'v22.11.0', 'garbage']) {
      expect(isSupportedNode(no)).toBe(false);
    }
  });
});

describe('warnIfDeprecatedNode', () => {
  it('emits through the injected sink and reports that it warned', () => {
    const lines: string[] = [];
    expect(warnIfDeprecatedNode('v20.19.0', (m) => lines.push(m))).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Node v20.19.0');
  });

  it('emits nothing and reports false on a supported Node', () => {
    const lines: string[] = [];
    expect(warnIfDeprecatedNode('v22.12.0', (m) => lines.push(m))).toBe(false);
    expect(lines).toEqual([]);
  });
});

describe('prereleases are classified by release LINE, not by semver.satisfies', () => {
  // A DELIBERATE divergence, pinned here so it cannot silently flip to the strict reading.
  //
  // `semver.satisfies` excludes every prerelease from a range that does not name one — verified:
  // satisfies('22.12.0-rc.1', '^20.19.0 || >=22.12.0') === false, and so is '23.0.0-nightly…'.
  // npm applies exactly that to `engines` at install time.
  //
  // This notice must NOT, because the strict reading would tell someone on a Node 23 nightly —
  // NEWER than anything the range names — that their runtime is unsupported. A false alarm on a
  // capable runtime is the failure this module exists to avoid.
  it('warns on a Node 20 prerelease, because the Node 20 LINE is deprecated', () => {
    expect(deprecatedNodeNotice('v20.19.0-rc.1')).toContain('DEPRECATED');
    expect(isSupportedNode('v20.19.0-rc.1')).toBe(true);
  });

  it('stays silent on a current-or-newer prerelease', () => {
    expect(deprecatedNodeNotice('v22.12.0-rc.1')).toBeUndefined();
    expect(deprecatedNodeNotice('v23.0.0-nightly20260101')).toBeUndefined();
    expect(deprecatedNodeNotice('v24.0.0-rc.2')).toBeUndefined();
  });

  it('still reports unsupported when the LINE itself is unsupported', () => {
    expect(deprecatedNodeNotice('v20.18.9-rc.1')).toContain('NOT supported');
    expect(deprecatedNodeNotice('v21.0.0-rc.1')).toContain('NOT supported');
    expect(deprecatedNodeNotice('v22.11.0-rc.1')).toContain('NOT supported');
  });

  it('build metadata does not change the classification', () => {
    expect(deprecatedNodeNotice('v20.19.0+build.5')).toContain('DEPRECATED');
    expect(deprecatedNodeNotice('v22.12.0+build.5')).toBeUndefined();
  });
});

describe('NODE_SUPPORT_REMOVED_IN names a release that has not shipped yet', () => {
  // The notice tells Node 20 users "support is removed in X". If X is the version they are already
  // running (or older), the notice contradicts itself: that release installs and runs on Node 20.
  // This is what 0.8.0 nearly shipped into 0.9.0, so pin it: X must be STRICTLY greater than the
  // version of the package that prints the notice. Bump X (and the docs) or drop the leg.
  //
  // Compared by X.Y.Z CORE, ignoring prerelease and build metadata: a `0.10.0-rc.1` is a candidate
  // FOR the release that removes the leg, so it must already have removed it. (Strict semver would
  // rank `0.10.0-rc.1` below `0.10.0` and let a Node-20-supporting rc through.)
  const core = (v: string): [number, number, number] => {
    // Strict semver 2.0.0: no leading zeros, no empty prerelease/build identifiers.
    const n = '(0|[1-9]\\d*)';
    const id = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
    const m = new RegExp(
      `^${n}\\.${n}\\.${n}(?:-${id}(?:\\.${id})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
    ).exec(v);
    if (!m) throw new Error(`not a semver version: ${v}`);
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  };
  const greater = (a: string, b: string): boolean => {
    const [x, y] = [core(a), core(b)];
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
    return false;
  };

  it('is strictly greater than the packages/typeorm version', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    expect(
      greater(NODE_SUPPORT_REMOVED_IN, pkg.version),
      `NODE_SUPPORT_REMOVED_IN (${NODE_SUPPORT_REMOVED_IN}) must be > package version (${pkg.version})`,
    ).toBe(true);
  });

  it('the comparator itself is not vacuous', () => {
    expect(greater('0.10.0', '0.9.0')).toBe(true); // numeric, not lexicographic
    expect(greater('0.9.0', '0.9.0')).toBe(false);
    expect(greater('0.9.0', '0.10.0')).toBe(false);
    expect(greater('1.0.0', '0.99.99')).toBe(true);
    expect(greater('0.10.0', '0.9.0-rc.1')).toBe(true);
    expect(greater('0.10.0', '0.10.0-rc.1')).toBe(false); // an rc of the removing release counts
    expect(greater('0.10.0', '0.9.0+build.3')).toBe(true);
    for (const bad of ['0.10', '0.010.0', '0.10.0-', '0.10.0-rc..1', '0.10.0-01']) {
      expect(() => core(bad), bad).toThrow();
    }
  });
});
