#!/usr/bin/env node
/**
 * Fail the build when a public "what ships" surface still advertises an older release line.
 *
 * Why this exists. Four separate public surfaces were found advertising a superseded version, each
 * by accident rather than by a check: the README said "What's in 0.6.x" on the npm page for 0.7.0;
 * the 0.7.0 CHANGELOG entry claimed "no new feature surface" while the range held ten feature
 * commits; `docs/feature-status.md` — the file that calls itself "the public source of truth for
 * what typeorm-timescaledb ships" — stopped at 0.4.0 and never mentioned `push`/`pull`/`mix`; and
 * the docs site still carries 0.1–0.6 claims.
 *
 * `feature-status.md` is the conclusive case: it contains its own `## Review rule` section telling
 * maintainers to keep it current, and it drifted three releases anyway. A documented review rule is
 * not a control. This is the control.
 *
 * What it checks, per surface:
 *   - the page makes a SPECIFIC current-line claim naming the MAJOR.MINOR from
 *     packages/typeorm/package.json (e.g. the `## What's in 0.8.x` heading), and
 *   - EVERY occurrence of a current-line phrasing names that line — the phrasings that actually
 *     caused the misses (`## What's in 0.6.x`, `**Works today (…)`, `0.1.x foundation release`,
 *     `the current published release line (…)`) — and the newest `## Shipped in X.Y` heading is the
 *     current line. Any MAJOR.MINOR that is not the current one fails, so a major bump is covered
 *     too, not only older minors of the same major.
 *
 * Deliberately not a spell-check of prose. It answers one question — "does this page know which
 * release line is current?" — because that is the question every one of the four misses got wrong.
 * Historical references are fine and expected: a CHANGELOG must mention 0.1.0, and a release-scope
 * section for an old version should stay. Only a stale CURRENT-line claim fails.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = (rel) => readFileSync(join(root, rel), 'utf8');

/** Escape every regex metacharacter, not just the dot — a prerelease like `0.8.0-rc.1+build` puts a
 *  quantifier in the middle otherwise, and the heading check silently stops matching. */
function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Strict semver 2.0.0 grammar: no leading zeros in numeric components or numeric prerelease
// identifiers, no empty identifiers. A loose pattern accepted `^0.08.0` and `-rc..1`.
const NUM = '(?:0|[1-9]\\d*)';
const PRE_ID = `(?:${NUM}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const BUILD = '[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*';
const VERSION_BODY = `(${NUM})\\.(${NUM})\\.(${NUM})(?:-(${PRE_ID}(?:\\.${PRE_ID})*))?(?:\\+${BUILD})?`;
const SEMVER = new RegExp(`^${VERSION_BODY}$`);

/**
 * Parse `X.Y.Z[-pre][+build]`. Build metadata is ignored, as semver requires.
 *
 * PRERELEASE POLICY: prereleases are supported. The release LINE is always `MAJOR.MINOR`, so
 * `0.9.0-rc.1` must be described by pages that claim `0.9.x`; the quickstart range must actually
 * ADMIT the prerelease (npm only matches a prerelease when the range names the same `X.Y.Z` with a
 * prerelease tag), so `^0.9.0` is refused for `0.9.0-rc.1` and `^0.9.0-rc.1` accepted.
 *
 * Deliberately NOT using `semver`: it resolves here, but only as an undeclared hoisted transitive.
 * Depending on one from a script CI runs is the same defect this repo spent #222 and #228 removing,
 * and a lockfile change could take it away without warning. The subset needed is small and tested.
 */
export function parseVersion(version) {
  const m = SEMVER.exec(version);
  if (m === null) throw new Error(`not a semver version: ${JSON.stringify(version)}`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] };
}

/** Semver precedence: <0, 0, >0. */
export function compareVersions(a, b) {
  const x = typeof a === 'string' ? parseVersion(a) : a;
  const y = typeof b === 'string' ? parseVersion(b) : b;
  for (const k of ['major', 'minor', 'patch']) if (x[k] !== y[k]) return x[k] - y[k];
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1; // a release outranks its prereleases
  if (y.pre === undefined) return -1;
  const xs = x.pre.split('.');
  const ys = y.pre.split('.');
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    if (xs[i] === undefined) return -1;
    if (ys[i] === undefined) return 1;
    const xn = /^\d+$/.test(xs[i]);
    const yn = /^\d+$/.test(ys[i]);
    if (xn && yn && Number(xs[i]) !== Number(ys[i])) return Number(xs[i]) - Number(ys[i]);
    if (xn !== yn) return xn ? -1 : 1; // numeric identifiers sort before alphanumeric
    if (xs[i] !== ys[i]) return xs[i] < ys[i] ? -1 : 1;
  }
  return 0;
}

/**
 * The ONLY dependency-range forms the quickstart check will vouch for: `^X.Y.Z`, `~X.Y.Z`, or a
 * bare `X.Y.Z`, each optionally with a prerelease tag and build metadata (ignored, as npm does).
 *
 * This replaced "read the first numeric pair out of the range", which passed `<0.7.0`: that string
 * contains `0.7`, so it read as current while npm could only install 0.6.x — the gate reporting
 * success on exactly the staleness it exists to catch. Comparators, unions (`>=0.7.0 <0.9.0`) and
 * dist-tags are REFUSED rather than interpreted: there is no legitimate reason for this repo's own
 * example to depend on its own library through a comparator.
 */
const PINNED_RANGE = new RegExp(`^([\\^~]?)(${VERSION_BODY.replace(/\((?!\?)/g, '(?:')})$`);

/**
 * Does `range` (a {@link PINNED_RANGE} form) admit `version`, under npm's rules? Matching only the
 * MAJOR.MINOR was not enough: `^0.9.99` names the 0.9 line and still excludes 0.9.0.
 * @returns {string | undefined} why not, or undefined when it does
 */
export function rangeRefusal(range, version) {
  const m = PINNED_RANGE.exec(range.trim());
  if (m === null) return 'is not a form this gate will vouch for (see PINNED_RANGE)';
  const [, op, floorText] = m;
  const floor = parseVersion(floorText);
  const v = parseVersion(version);
  if (op === '') {
    return compareVersions(floor, v) === 0 ? undefined : `pins a different version`;
  }
  // Upper bound. `~` locks MAJOR.MINOR; `^` locks the left-most non-zero component.
  const locked =
    op === '~' || floor.major === 0
      ? op === '^' && floor.major === 0 && floor.minor === 0
        ? ['major', 'minor', 'patch']
        : ['major', 'minor']
      : ['major'];
  if (locked.some((k) => floor[k] !== v[k])) return `does not reach the ${version} release line`;
  if (compareVersions(floor, v) > 0) return `has a floor above ${version}`;
  if (
    v.pre !== undefined &&
    (floor.pre === undefined ||
      floor.major !== v.major ||
      floor.minor !== v.minor ||
      floor.patch !== v.patch)
  ) {
    return `cannot match the prerelease ${version} (npm only matches a prerelease when the range names the same X.Y.Z with a prerelease tag)`;
  }
  return undefined;
}

/**
 * A current-line PHRASING. `line` captures the `MAJOR.MINOR` it names; the trailing `.x` and a word
 * boundary are required. Every hit must name the current line, and `required` phrasings must hit at
 * least once.
 *
 * This replaced `text.includes(line)`, which passed vacuously: at 0.9 the README and feature-status
 * already contained `0.9` inside "removed in 0.9.0", and `0.1` matches inside `20.19`. A page now
 * passes only if it names the line in a phrasing that asserts it is current, so an unrelated
 * version mention can never satisfy the gate, and a historical mention in prose can never fail it.
 */
const claim = (source, required = false) => ({
  pattern: new RegExp(source.replace('LINE', '(?<line>\\d+\\.\\d+)\\.x\\b'), 'gm'),
  required,
});

/**
 * The Markdown a READER sees: HTML comments and fenced code blocks removed. A claim hidden in
 * `<!-- ## What's in 0.9.x -->` or shown inside a code example is not a claim the page makes, and it
 * must not satisfy (or fail) the gate.
 */
export function visibleMarkdown(text) {
  // One pass that tracks fences AND HTML comments together, so neither can swallow the other: a
  // literal `<!--` inside a fenced HTML example is code, not the start of a comment, and a fence
  // marker inside a comment is hidden text, not a fence. Line endings are normalized first — a CRLF
  // checkout must not turn every closing fence into "not a closer".
  //
  // Fences per CommonMark: an opening run of >= 3 backticks or tildes (indented <= 3 spaces) is
  // closed only by a run of the SAME character at least as long, with nothing but spaces after it.
  // An unclosed fence or comment runs to the end of the document.
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let fence; // { ch, len } while inside a fenced block
  let inComment = false;
  // Indented code block: a line indented 4+ columns past the current container's content column,
  // after a blank line (indented code cannot interrupt a paragraph). Inside a list item the
  // container is the item's content column, so `- item` + blank + 6-space line is code, while a
  // 4-space line is the item's continuation paragraph.
  let inIndentedCode = false;
  let codeBase = 0;
  let previousBlank = true;
  let listContent; // content column of the innermost open list item, or undefined
  // A code span may run across lines of one paragraph: { closeLine, closeOffset } while inside one.
  let span;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    let line = rawLine;
    if (span !== undefined) {
      if (i < span.closeLine) {
        out.push('');
        continue;
      }
      line = rawLine.slice(span.closeOffset);
      span = undefined;
      previousBlank = false;
    } else if (fence !== undefined) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine);
      if (close !== null && close[1][0] === fence.ch && close[1].length >= fence.len) {
        fence = undefined;
      }
      continue;
    } else if (!inComment) {
      const blank = rawLine.trim() === '';
      if (!blank) {
        const indent = indentWidth(rawLine);
        if (inIndentedCode && indent >= codeBase + 4) {
          previousBlank = false;
          continue;
        }
        inIndentedCode = false;
        // A list item ends at a blank line followed by a line indented less than its content.
        if (listContent !== undefined && previousBlank && indent < listContent) {
          listContent = undefined;
        }
        const base = listContent ?? 0;
        const item = listItemContent(rawLine);
        if (previousBlank && indent >= base + 4) {
          inIndentedCode = true;
          codeBase = base;
          previousBlank = false;
          continue;
        }
        if (item !== undefined && indent < base + 4) listContent = item;
      }
      previousBlank = blank;
    }
    // A fence opens only on a line that starts outside a comment and outside a code span; the
    // whole line (info string included — a `<!--` there is code) is then hidden.
    const open = inComment || line !== rawLine ? null : /^ {0,3}(`{3,}|~{3,})/.exec(rawLine);
    if (open !== null && !(open[1][0] === '`' && rawLine.slice(open[0].length).includes('`'))) {
      fence = { ch: open[1][0], len: open[1].length };
      inIndentedCode = false;
      continue;
    }
    let visible = '';
    while (line.length > 0) {
      if (inComment) {
        const close = line.indexOf('-->');
        if (close === -1) {
          line = '';
        } else {
          line = line.slice(close + 3);
          inComment = false;
        }
        continue;
      }
      // Whichever comes first: a code span (dropped — code is not a claim, and a `<!--` inside one
      // is not a comment) or a comment opener. A backtick run with no matching run in the rest of
      // its paragraph is literal.
      const tick = /`+/.exec(line);
      const comment = line.indexOf('<!--');
      if (tick !== null && (comment === -1 || tick.index < comment)) {
        const after = line.slice(tick.index + tick[0].length);
        const closerRe = new RegExp(`(?<!\`)${tick[0]}(?!\`)`);
        const closer = closerRe.exec(after);
        visible += line.slice(0, tick.index);
        if (closer !== null) {
          line = after.slice(closer.index + tick[0].length);
          continue;
        }
        const ahead = findSpanCloser(lines, i + 1, closerRe);
        if (ahead === undefined) {
          visible += tick[0];
          line = after;
        } else {
          span = { closeLine: ahead.line, closeOffset: ahead.offset + tick[0].length };
          line = '';
        }
      } else if (comment !== -1) {
        visible += line.slice(0, comment);
        line = line.slice(comment + 4);
        inComment = true;
      } else {
        visible += line;
        line = '';
      }
    }
    out.push(visible);
  }
  return out.join('\n');
}

/** Leading indentation in columns, tabs advancing to the next multiple of four (CommonMark). */
function indentWidth(line) {
  let col = 0;
  for (const ch of line) {
    if (ch === ' ') col += 1;
    else if (ch === '\t') col += 4 - (col % 4);
    else break;
  }
  return col;
}

/** The content column of a list item line (`- x`, `1. x`), or undefined if it is not one. */
function listItemContent(line) {
  const m = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+|$)/.exec(line);
  if (m === null) return undefined;
  const markerEnd = indentWidth(m[1]) + m[2].length;
  const gap = m[3].length;
  // 1–4 spaces after the marker set the content column; 5+ means 1 space then indented code.
  return markerEnd + (gap >= 1 && gap <= 4 ? gap : 1);
}

/**
 * The closing backtick run of a code span that opened on an earlier line, searched through the
 * rest of its paragraph (it ends at a blank line or a fence). Returns { line, offset } or undefined.
 */
function findSpanCloser(lines, from, closerRe) {
  for (let j = from; j < lines.length; j++) {
    if (lines[j].trim() === '' || /^ {0,3}(`{3,}|~{3,})/.test(lines[j])) return undefined;
    const m = closerRe.exec(lines[j]);
    if (m !== null) return { line: j, offset: m.index };
  }
  return undefined;
}

/**
 * Surfaces that state what the package currently ships. Adding a new such page means adding it
 * here — an unlisted page is exactly how `feature-status.md` drifted unnoticed.
 */
export function surfacesFor(version) {
  return [
    {
      file: 'README.md',
      // The npm package page renders this file (copied in by packages/typeorm prepack), so a stale
      // heading here is the most publicly visible instance of this bug. Anchored to a heading:
      // "see What's in 0.6.x for history" in prose is history, not a claim.
      claims: [
        claim("^ {0,3}#{1,6}[ \\t]+What's in LINE", true),
        claim('\\*\\*Works today \\(LINE'),
      ],
    },
    {
      file: 'CHANGELOG.md',
      // Must carry an entry for the version about to ship, or the release has no notes at all. The
      // heading IS the current-line claim here.
      requireHeading: new RegExp(`^ {0,3}##[ \\t]+\\[${escapeRegExp(version)}\\]`, 'm'),
    },
    {
      file: 'docs/feature-status.md',
      claims: [
        claim('the current published release line \\(LINE', true),
        claim('shipped for the current LINE'),
      ],
      // The page records each release under `## Shipped in X.Y…`. It drifted three releases once
      // with its newest such heading stuck at 0.4.0, so the NEWEST one must be the current line.
      // `X.Y.x` or a complete, valid semver token (prereleases included) — validated in
      // checkVersionClaims, so `0.8.xyz` or `0.08.0` is not a heading for any line.
      newestHeading: /^ {0,3}##[ \t]+Shipped in (\d+\.\d+\.\S+)/gm,
    },
    {
      file: 'docs/overview.md',
      claims: [claim('current release line \\(LINE', true), claim('LINE foundation release')],
    },
    {
      // The quickstart is the first thing a newcomer runs, and it is the ONE surface nothing else can
      // notice rotting: `pnpm-workspace.yaml` excludes it (`- '!examples/quickstart'`), so it is never
      // installed, built, type-checked or exercised by CI. It sat on `^0.1.1` — six minor releases
      // behind, predating the migration engine its own scripts invoke — until a human happened to read
      // it. A prose check is the wrong instrument here; what matters is the dependency RANGE.
      file: 'examples/quickstart/package.json',
      requireDependencyRange: 'typeorm-timescaledb',
    },
  ];
}

/**
 * Run every check. Pure apart from `read`, so the tests drive it with in-memory pages.
 * @returns {string[]} failures (empty = pass)
 */
export function checkVersionClaims({ version, read, surfaces = surfacesFor(version) }) {
  const v = parseVersion(version);
  const line = `${v.major}.${v.minor}`;
  const failures = [];

  for (const surface of surfaces) {
    let text;
    try {
      text = read(surface.file);
    } catch {
      failures.push(`${surface.file}: listed as a version-claim surface but missing from the repo`);
      continue;
    }

    const visible = surface.file.endsWith('.md') ? visibleMarkdown(text) : text;

    for (const { pattern, required } of surface.claims ?? []) {
      const named = [...visible.matchAll(pattern)].map((m) => m.groups.line);
      if (required && !named.includes(line)) {
        failures.push(
          `${surface.file}: makes no current-line claim for ${line}.x (expected ${pattern.source}) — ` +
            `it cannot be describing what ${version} ships`,
        );
      }
      const other = [...new Set(named.filter((l) => l !== line))];
      if (other.length > 0) {
        failures.push(
          `${surface.file}: presents another line as current — ${other.map((l) => `${l}.x`).join(', ')} ` +
            `via ${pattern.source} (current is ${line}.x)`,
        );
      }
    }

    if (surface.newestHeading !== undefined) {
      const lines = [...visible.matchAll(surface.newestHeading)].flatMap((m) => {
        const token = m[1];
        const xLine = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.x$/.exec(token);
        if (xLine !== null) return [[Number(xLine[1]), Number(xLine[2])]];
        try {
          const h = parseVersion(token);
          return [[h.major, h.minor]];
        } catch {
          return []; // not a version heading
        }
      });
      const newest = lines.sort((a, b) => b[0] - a[0] || b[1] - a[1])[0];
      if (newest === undefined || newest[0] !== v.major || newest[1] !== v.minor) {
        failures.push(
          `${surface.file}: its newest "Shipped in" heading is ${newest ? newest.join('.') : 'missing'}, ` +
            `not the current line ${line}`,
        );
      }
    }

    if (surface.requireHeading && !surface.requireHeading.test(visible)) {
      failures.push(
        `${surface.file}: has no "## [${version}]" entry for the version being released`,
      );
    }

    if (surface.requireDependencyRange !== undefined) {
      const name = surface.requireDependencyRange;
      let pkg;
      try {
        pkg = JSON.parse(text);
      } catch {
        failures.push(`${surface.file}: is not valid JSON, so its ${name} range cannot be checked`);
        continue;
      }
      const runtime = pkg.dependencies?.[name];
      const dev = pkg.devDependencies?.[name];
      const optional = pkg.optionalDependencies?.[name];
      if (optional !== undefined) {
        failures.push(
          `${surface.file}: declares ${name} in optionalDependencies, which npm lets override the ` +
            `ordinary declaration — the range this gate checks would not be the one installed`,
        );
      } else if (runtime === undefined) {
        failures.push(
          `${surface.file}: declares no runtime dependency on ${name}` +
            (dev !== undefined ? ' (only a devDependency, which a production install skips)' : ''),
        );
      } else if (dev !== undefined) {
        failures.push(
          `${surface.file}: declares ${name} in both dependencies and devDependencies — which one ` +
            `installs is not something this gate should guess`,
        );
      } else {
        const why = rangeRefusal(runtime, version);
        if (why !== undefined) {
          failures.push(
            `${surface.file}: depends on ${name} ${JSON.stringify(runtime)}, which ${why} — ` +
              `anyone following the quickstart would not install ${version}. Use ^${version.replace(/\+.*$/, '')}`,
          );
        }
      }
    }
  }
  return failures;
}

// Compare REAL paths: `import.meta.url` is symlink-resolved and `process.argv[1]` may not be (e.g.
// macOS `/tmp` -> `/private/tmp`). A plain URL comparison made the gate silently do nothing and exit 0
// when invoked through a symlinked path — a release gate that can pass without running.
function invokedDirectly() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const version = JSON.parse(readRepo('packages/typeorm/package.json')).version;
  const { major, minor } = parseVersion(version);
  const surfaces = surfacesFor(version);
  const failures = checkVersionClaims({ version, read: readRepo, surfaces });
  if (failures.length > 0) {
    console.error(`\nversion-claim check FAILED for ${version}:\n`);
    for (const f of failures) console.error(`  ✕ ${f}`);
    console.error(
      `\nThese pages tell users what the package does. Shipping a release whose own docs\n` +
        `describe an older one is how the npm page for 0.7.0 came to advertise 0.6.x.\n` +
        `Update the page, or update surfacesFor() in scripts/check-version-claims.mjs if a page\n` +
        `genuinely no longer makes a current-line claim.\n`,
    );
    process.exit(1);
  }
  console.log(
    `version-claim check OK — ${surfaces.length} surfaces all describe ${major}.${minor}.x (v${version})`,
  );
}
