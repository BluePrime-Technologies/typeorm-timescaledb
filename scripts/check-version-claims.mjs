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
import { lexer } from 'marked';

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
 * The Markdown a READER sees: HTML comments, fenced and indented code blocks, and inline code spans
 * removed; HTML tags stripped to the text around them. A claim hidden in
 * `<!-- ## What's in 0.9.x -->` or shown inside a Markdown code example is not a claim the page
 * makes, and it must not satisfy (or fail) the gate.
 *
 * HTML is handled CONSERVATIVELY, on purpose. Hidden: comments, and the contents of `<script>` and
 * `<style>` (exact element names, case-insensitive) — a browser never displays either, so a current
 * claim inside one must not PASS. Everything else inside HTML counts as visible, including the
 * contents of `<pre>` and `<code>`. Tracking which other elements hide what (custom elements like
 * `<code-sample>`, nesting across Markdown containers, `<pre>` split by blank lines into separate
 * HTML blocks) kept producing edge cases in both directions, and for a release gate the directions
 * are not equal: a false FAIL costs the author a rewording or a switch to a Markdown code fence; a
 * false PASS ships a stale claim. So a stale version inside HTML `<pre>`/`<code>` fails the gate, by
 * design — put code examples in Markdown fences or code spans, which ARE hidden. (A current claim
 * inside HTML `<pre>` does satisfy the gate: a browser displays that text.) Script/style hiding works
 * per HTML block: one split by a blank line inside a `<div>` hides only up to that line, so keep
 * such blocks contiguous. Tags are stripped with a quote-aware pattern, so attribute values
 * (`title="a > b"`) never leak into the visible text.
 *
 * Block and inline structure come from a real CommonMark parser (`marked`). A hand-rolled scanner
 * kept leaking edge cases — code spans across list items, indented code on a list marker line,
 * backtick fences with backticks in the info string — each a way for code to pass as a claim.
 *
 * The result keeps the SOURCE spelling of everything visible (`**`, `[x]`, escapes) because the
 * claim patterns match Markdown syntax (`\*\*Works today`), and puts each heading at the start of a
 * line as `## text` so heading-anchored patterns still work. List-item and blockquote content is
 * prefixed (`- `, `> `), so a heading nested in either is not a top-level heading.
 */
export function visibleMarkdown(text) {
  return renderBlocks(lexer(text.replace(/\r\n?/g, '\n'))).join('\n');
}

/** @returns {string[]} visible lines of a block-token list */
function renderBlocks(tokens) {
  const out = [];
  for (const t of tokens) {
    switch (t.type) {
      case 'html':
        out.push(...htmlVisible(t.raw).split('\n'));
        break;
      case 'code':
      case 'space':
      case 'hr':
      case 'def':
        break;
      case 'heading':
        out.push(`${'#'.repeat(t.depth)} ${renderInline(t.tokens)}`);
        break;
      case 'paragraph':
      case 'text':
        out.push(...(t.tokens ? renderInline(t.tokens) : t.raw).split('\n'));
        break;
      case 'list':
        for (const item of t.items) out.push(...prefixed('- ', renderBlocks(item.tokens)));
        break;
      case 'blockquote':
        out.push(...prefixed('> ', renderBlocks(t.tokens)));
        break;
      case 'table':
        for (const row of [t.header, ...t.rows]) {
          out.push(row.map((cell) => renderInline(cell.tokens)).join(' | '));
        }
        break;
      default:
        if (Array.isArray(t.tokens)) out.push(...renderBlocks(t.tokens));
    }
  }
  return out;
}

const prefixed = (prefix, lines) => lines.map((l) => prefix + l);

/**
 * Inline tokens back to their source text, minus code spans; inline HTML reduced to its text. One
 * HTML scanner state is shared across the paragraph, because an inline `<script>` arrives as its own
 * token with the contents in the tokens after it. Only marked's real `html` tokens feed the scanner,
 * so escaped Markdown (`\<script>`) or entity text (`&lt;script&gt;`) can never start suppression.
 */
function renderInline(tokens, state = newHtmlState()) {
  return tokens.map((t) => inlineVisible(t, state)).join('');
}

function inlineVisible(t, state) {
  if (t.type === 'html') return scanHtml(t.raw, state);
  if (state.hidden !== undefined) return ''; // inside an inline <script>/<style>
  if (t.type === 'codespan') return '';
  if (!Array.isArray(t.tokens) || t.tokens.length === 0) return t.raw;
  // A container (strong, em, link, del): keep its own delimiters from `raw`, replace each child's
  // span of `raw` by that child's visible text.
  let out = '';
  let cursor = 0;
  for (const child of t.tokens) {
    const at = t.raw.indexOf(child.raw, cursor);
    if (at === -1) return renderInline(t.tokens, state); // raw not reconstructible: children alone
    const between = t.raw.slice(cursor, at);
    out += (state.hidden === undefined ? between : '') + inlineVisible(child, state);
    cursor = at + child.raw.length;
  }
  return out + (state.hidden === undefined ? t.raw.slice(cursor) : '');
}

const newHtmlState = () => ({ hidden: undefined });

/** Elements whose contents a browser never displays. */
const NEVER_DISPLAYED = new Set(['script', 'style']);

/**
 * The text an HTML fragment shows, conservatively — see {@link visibleMarkdown}. A fresh state per
 * call, so an unclosed `<script>`/`<style>`/comment runs to the end of this fragment only.
 */
export function htmlVisible(html) {
  return scanHtml(html, newHtmlState());
}

/**
 * Left-to-right HTML scan. In text: a comment is dropped (unclosed: to the end); a tag — recognised
 * only at a `<` followed by a letter or `/` — is consumed whole with `'`/`"` quote tracking, so a `>`
 * or a `<script>` inside an attribute value is just part of that attribute; an opening `<script>` or
 * `<style>` (exact name) switches to hidden. Hidden: everything up to the matching `</script>` /
 * `</style>` end tag (raw-text rule: quotes do not matter there) is dropped. Everything else is kept.
 * `state.hidden` persists across calls that share the state object.
 */
function scanHtml(html, state) {
  let out = '';
  let i = 0;
  while (i < html.length) {
    if (state.hidden !== undefined) {
      const close = new RegExp(`</${state.hidden}(?=[\\s/>])`, 'i').exec(html.slice(i));
      if (close === null) return out; // unclosed: hidden to the end of this fragment
      i = skipTag(html, i + close.index).end;
      state.hidden = undefined;
      continue;
    }
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      if (end === -1) return out;
      i = end + 3;
      continue;
    }
    if (html[i] === '<' && /[A-Za-z/]/.test(html[i + 1] ?? '')) {
      const tag = skipTag(html, i);
      if (tag.name !== undefined) {
        if (!tag.closing && NEVER_DISPLAYED.has(tag.name)) state.hidden = tag.name;
        i = tag.end;
        continue;
      }
    }
    out += html[i];
    i += 1;
  }
  return out;
}

/**
 * The tag starting at `html[start] === '<'`: its lower-case name (undefined if `<` does not start a
 * tag), whether it is a closing tag, and the index just past it. Quote-aware: `>` inside `'…'` or
 * `"…"` does not end the tag. An unterminated tag runs to the end of the fragment.
 */
function skipTag(html, start) {
  const m = /^<(\/?)([A-Za-z][\w:.-]*)/.exec(html.slice(start, start + 256));
  if (m === null) return { name: undefined, closing: false, end: start + 1 };
  let i = start + m[0].length;
  let quote;
  for (; i < html.length; i++) {
    const ch = html[i];
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return { name: m[2].toLowerCase(), closing: m[1] === '/', end: i + 1 };
    }
  }
  return { name: m[2].toLowerCase(), closing: m[1] === '/', end: html.length };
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
