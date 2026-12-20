import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkVersionClaims,
  compareVersions,
  rangeRefusal,
  surfacesFor,
} from './check-version-claims.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'check-version-claims.mjs');

/** A full set of pages that correctly describe `version`'s line, overridable per file. */
function pages(version, overrides = {}) {
  const line = version.split('.').slice(0, 2).join('.');
  return {
    'README.md': `# typeorm-timescaledb\n\n## What's in ${line}.x\n\n**Works today (${line}.x):** stuff\n`,
    'CHANGELOG.md': `# Changelog\n\n## [Unreleased]\n\n## [${version}] - 2027-01-01\n`,
    'docs/feature-status.md':
      `Covers the current published release line (${line}.x).\n\n` +
      `## Shipped in 0.2.x\n\n## Shipped in ${line}.0\n`,
    'docs/overview.md': `The current release line (${line}.x) supports:\n`,
    'examples/quickstart/package.json': JSON.stringify({
      dependencies: { 'typeorm-timescaledb': `^${version}` },
    }),
    ...overrides,
  };
}

const run = (version, files) =>
  checkVersionClaims({
    version,
    read: (f) => {
      if (!(f in files)) throw new Error(`ENOENT ${f}`);
      return files[f];
    },
  });
const has = (failures, prefix) => failures.some((m) => m.startsWith(prefix));

describe('checkVersionClaims', () => {
  it('passes when every surface claims the current line', () => {
    expect(run('0.9.0', pages('0.9.0'))).toEqual([]);
  });

  it('REGRESSION: an unrelated "0.9.0" mention no longer satisfies the positive check', () => {
    // The old positive assertion was `text.includes("0.9")`. A page with NO current-line phrasing at
    // all — so none of the stale-phrasing checks could fire either — passed a 0.9.0 release because
    // it mentioned "removed in 0.9.0". Each fixture here carries nothing but that mention.
    const f = run(
      '0.9.0',
      pages('0.9.0', {
        'README.md': '# typeorm-timescaledb\n\nNode 20 support is removed in 0.9.0.\n',
        'docs/overview.md': 'Node 20 support is removed in 0.9.0.\n',
      }),
    );
    expect(has(f, 'README.md: makes no current-line claim for 0.9.x')).toBe(true);
    expect(has(f, 'docs/overview.md: makes no current-line claim for 0.9.x')).toBe(true);
  });

  it('does not let "20.19" stand in for the 0.1 line', () => {
    const f = run(
      '0.1.0',
      pages('0.1.0', { 'docs/overview.md': 'Requires Node ^20.19.0 || >=22.12.0.\n' }),
    );
    expect(has(f, 'docs/overview.md: makes no current-line claim')).toBe(true);
  });

  it('requires the README claim to be a heading; prose naming a line is neither claim nor failure', () => {
    const notHeading = run(
      '0.9.0',
      pages('0.9.0', { 'README.md': "We will ship What's in 0.9.x later.\n" }),
    );
    expect(has(notHeading, 'README.md: makes no current-line claim')).toBe(true);

    // Historical prose next to a valid current heading is fine.
    expect(
      run(
        '0.9.0',
        pages('0.9.0', {
          'README.md': "## What's in 0.9.x\n\nSee What's in 0.8.x in the archive for history.\n",
        }),
      ),
    ).toEqual([]);
  });

  it('is word-bounded: 0.9.xyz is not a 0.9.x claim, and 0.1 is not satisfied by 0.10', () => {
    expect(
      run('0.9.0', pages('0.9.0', { 'docs/overview.md': 'current release line (0.9.xyz)\n' })),
    ).toHaveLength(1);
    const f = run(
      '0.1.0',
      pages('0.1.0', { 'docs/overview.md': 'current release line (0.10.x)\n' }),
    );
    expect(has(f, 'docs/overview.md: makes no current-line claim for 0.1.x')).toBe(true);
    expect(has(f, 'docs/overview.md: presents another line as current — 0.10.x')).toBe(true);
  });

  it('fails a page that claims the current line AND another one (contradiction)', () => {
    const f = run(
      '0.9.0',
      pages('0.9.0', {
        'docs/overview.md': 'current release line (0.8.x) … current release line (0.9.x)\n',
      }),
    );
    expect(f).toEqual([
      expect.stringContaining('docs/overview.md: presents another line as current — 0.8.x'),
    ]);
  });

  it('catches a stale line across a MAJOR bump, not only older minors', () => {
    const f = run(
      '1.0.0',
      pages('1.0.0', { 'README.md': "## What's in 1.0.x\n\n**Works today (0.8.x):**\n" }),
    );
    expect(has(f, 'README.md: presents another line as current — 0.8.x')).toBe(true);
  });

  it('requires the newest "Shipped in" heading to be the current line', () => {
    const f = run(
      '0.9.0',
      pages('0.9.0', {
        'docs/feature-status.md':
          'the current published release line (0.9.x)\n\n## Shipped in 0.8.0\n## Shipped in 0.4.0\n',
      }),
    );
    expect(f).toEqual([
      'docs/feature-status.md: its newest "Shipped in" heading is 0.8, not the current line 0.9',
    ]);
    // Ordering is numeric: 0.10 is newer than 0.9.
    expect(
      run(
        '0.10.0',
        pages('0.10.0', {
          'docs/feature-status.md':
            'the current published release line (0.10.x)\n## Shipped in 0.10.0\n## Shipped in 0.9.0\n',
        }),
      ),
    ).toEqual([]);
  });

  it('requires a CHANGELOG entry and a quickstart range that admits the release', () => {
    const f = run(
      '0.9.0',
      pages('0.9.0', {
        'CHANGELOG.md': '## [0.8.0] - 2026-11-18\n',
        'examples/quickstart/package.json': JSON.stringify({
          dependencies: { 'typeorm-timescaledb': '^0.8.0' },
        }),
      }),
    );
    expect(has(f, 'CHANGELOG.md: has no "## [0.9.0]"')).toBe(true);
    expect(has(f, 'examples/quickstart/package.json: depends on')).toBe(true);
  });

  it('refuses a quickstart range that names the line but excludes the release (^0.9.99)', () => {
    const f = run(
      '0.9.0',
      pages('0.9.0', {
        'examples/quickstart/package.json': JSON.stringify({
          dependencies: { 'typeorm-timescaledb': '^0.9.99' },
        }),
      }),
    );
    expect(f).toEqual([expect.stringContaining('has a floor above 0.9.0')]);
  });

  it('reads the RUNTIME dependency and refuses a dev-only or duplicate declaration', () => {
    const devOnly = run(
      '0.9.0',
      pages('0.9.0', {
        'examples/quickstart/package.json': JSON.stringify({
          devDependencies: { 'typeorm-timescaledb': '^0.9.0' },
        }),
      }),
    );
    expect(devOnly).toEqual([expect.stringContaining('declares no runtime dependency')]);
    const both = run(
      '0.9.0',
      pages('0.9.0', {
        'examples/quickstart/package.json': JSON.stringify({
          dependencies: { 'typeorm-timescaledb': '^0.8.0' },
          devDependencies: { 'typeorm-timescaledb': '^0.9.0' },
        }),
      }),
    );
    expect(both).toEqual([expect.stringContaining('in both dependencies and devDependencies')]);
  });

  it('handles a prerelease: the line is MAJOR.MINOR and the range must admit the prerelease', () => {
    const rc = '0.9.0-rc.1';
    expect(run(rc, pages(rc))).toEqual([]); // ^0.9.0-rc.1, pages claim 0.9.x
    const f = run(
      rc,
      pages(rc, {
        'examples/quickstart/package.json': JSON.stringify({
          dependencies: { 'typeorm-timescaledb': '^0.9.0' },
        }),
      }),
    );
    // npm's ^0.9.0 excludes 0.9.0-rc.1 (a prerelease ranks below its release).
    expect(f).toEqual([expect.stringContaining('has a floor above 0.9.0-rc.1')]);
    // …and a range with a prerelease on a DIFFERENT X.Y.Z never matches one either.
    expect(rangeRefusal('^0.9.0-alpha', '0.9.1-rc.1')).toMatch(/cannot match the prerelease/);
    // Build metadata is ignored, and the CHANGELOG heading is escaped.
    expect(
      run(
        '0.9.0+build.7',
        pages('0.9.0+build.7', {
          'examples/quickstart/package.json': JSON.stringify({
            dependencies: { 'typeorm-timescaledb': '^0.9.0' },
          }),
        }),
      ),
    ).toEqual([]);
  });

  it('ignores claims a reader cannot see: HTML comments and fenced code', () => {
    const hidden = run(
      '0.9.0',
      pages('0.9.0', {
        'README.md': "# x\n<!--\n## What's in 0.9.x\n-->\n```md\n## What's in 0.9.x\n```\n",
      }),
    );
    expect(has(hidden, 'README.md: makes no current-line claim for 0.9.x')).toBe(true);
    // …and a stale line inside a fenced EXAMPLE does not fail a page whose real heading is current.
    expect(
      run(
        '0.9.0',
        pages('0.9.0', { 'README.md': "## What's in 0.9.x\n\n~~~\n## What's in 0.8.x\n~~~\n" }),
      ),
    ).toEqual([]);
  });

  it.each([
    // A shorter run of the same character inside a longer fence does NOT close it.
    ['shorter tilde run', "~~~~md\n~~~\n## What's in 0.9.x\n~~~~\n"],
    ['shorter backtick run', "````md\n```\n## What's in 0.9.x\n````\n"],
    // A run of the OTHER character does not close it either.
    ['other character', "````\n~~~~\n## What's in 0.9.x\n````\n"],
    ['unclosed', "```md\n## What's in 0.9.x\n"],
    ['closer with trailing text', "```\n```not-a-closer\n## What's in 0.9.x\n"],
  ])('a heading inside a nested/unclosed %s fence is not visible', (_name, readme) => {
    const f = run('0.9.0', pages('0.9.0', { 'README.md': readme }));
    expect(has(f, 'README.md: makes no current-line claim for 0.9.x')).toBe(true);
  });

  it('a CRLF checkout is read like an LF one (fences still close)', () => {
    const readme = "```sh\r\nnpm i\r\n```\r\n\r\n## What's in 0.9.x\r\n";
    expect(run('0.9.0', pages('0.9.0', { 'README.md': readme }))).toEqual([]);
  });

  it('a `<!--` inside a fenced example is code: it hides neither stale nor current headings', () => {
    const example = '```html\n<!-- a comment in an example\n```\n';
    const stale = run(
      '0.9.0',
      pages('0.9.0', { 'README.md': `## What's in 0.9.x\n${example}## What's in 0.7.x\n` }),
    );
    expect(has(stale, 'README.md: presents another line as current')).toBe(true);
    expect(run('0.9.0', pages('0.9.0', { 'README.md': `${example}## What's in 0.9.x\n` }))).toEqual(
      [],
    );
  });

  it('a fence marker inside an HTML comment does not open a fence', () => {
    const readme = "<!--\n```\n-->\n## What's in 0.9.x\n";
    expect(run('0.9.0', pages('0.9.0', { 'README.md': readme }))).toEqual([]);
  });

  it('headings indented up to three spaces count, both as claims and as contradictions', () => {
    expect(run('0.9.0', pages('0.9.0', { 'README.md': "   ## What's in 0.9.x\n" }))).toEqual([]);
    const f = run(
      '0.9.0',
      pages('0.9.0', { 'README.md': "## What's in 0.9.x\n  ## What's in 0.7.x\n" }),
    );
    expect(has(f, 'README.md: presents another line as current')).toBe(true);
  });

  it('a claim inside an inline code span or an indented code block is not a claim', () => {
    const overview = (body) => run('0.9.0', pages('0.9.0', { 'docs/overview.md': body }));
    const missing = 'docs/overview.md: makes no current-line claim for 0.9.x';
    expect(has(overview('Example: `current release line (0.9.x)`\n'), missing)).toBe(true);
    expect(has(overview('Intro.\n\n    current release line (0.9.x)\n'), missing)).toBe(true);
    // …but a list item's indented continuation is prose, not code.
    expect(overview('- item\n\n    the current release line (0.9.x) is here\n')).toEqual([]);
  });

  it('a code span that runs across lines of one paragraph is still code', () => {
    const overview = (body) => run('0.9.0', pages('0.9.0', { 'docs/overview.md': body }));
    const missing = 'docs/overview.md: makes no current-line claim for 0.9.x';
    expect(has(overview('Example: `the\ncurrent release line (0.9.x)`\n'), missing)).toBe(true);
    expect(has(overview('A `span\nover\ncurrent release line (0.9.x) here` ok\n'), missing)).toBe(
      true,
    );
    // Text after the span's closing run is prose again.
    expect(overview('A `span\nends` then the current release line (0.9.x)\n')).toEqual([]);
    // An unmatched backtick is literal: a blank line ends the paragraph, so no span opens.
    expect(overview('A stray ` tick\n\nthe current release line (0.9.x)\n')).toEqual([]);
    expect(overview('A stray ` tick, the current release line (0.9.x)\n')).toEqual([]);
    // A fence line cannot close a span opened in a paragraph.
    expect(overview('A ` tick\n```\ncode\n```\nthe current release line (0.9.x)\n')).toEqual([]);
  });

  it('block boundaries and fence rules from CommonMark, not a line scanner (confirmation round)', () => {
    const overview = (body) => run('0.9.0', pages('0.9.0', { 'docs/overview.md': body }));
    // A code span cannot cross list items: the stale claim in the middle item is visible prose.
    const f = overview(
      '- stray `\n- current release line (0.8.x)\n- `end\n\ncurrent release line (0.9.x)\n',
    );
    expect(has(f, 'docs/overview.md: presents another line as current')).toBe(true);
    // Five+ spaces after a list marker start indented code on the marker line itself.
    expect(
      has(
        overview('-     current release line (0.9.x)\n'),
        'docs/overview.md: makes no current-line claim for 0.9.x',
      ),
    ).toBe(true);
    // A ``` line with backticks in its info string is not a fence, so it closes the span.
    expect(
      has(
        overview('Example: ```the\ncurrent release line (0.9.x)\n``` end`more`\n'),
        'docs/overview.md: makes no current-line claim for 0.9.x',
      ),
    ).toBe(true);
  });

  it('HTML is never interpreted: a stale claim anywhere in HTML fails (stale view keeps it verbatim)', () => {
    const overview = (body) => run('0.9.0', pages('0.9.0', { 'docs/overview.md': body }));
    const stale = 'docs/overview.md: presents another line as current';
    const ok = 'current release line (0.9.x)\n';
    const X = 'current release line (0.8.x)';
    // Every HTML case raised across the review rounds, each hiding a stale claim some way.
    for (const html of [
      `<p>${X}</p>`,
      `Text <span>${X}</span>`,
      `<div><code-sample>${X}</code-sample></div>`,
      `<div title="<!--">${X}</div>`, // seventh round: `<!--` inside an attribute
      `<div title="<script>">${X}</div>`,
      `Text <a href="x<style>">${X}</a>`,
      `<p title="a > ${X}">OK</p>`, // even inside an attribute value
      `<!-- ${X} -->`, // even inside a comment
      `a <!-- ${X} --> b`,
      `<pre>\n${X}\n</pre>`,
      `<div>\n<pre>\n\n${X}\n\n</pre>\n</div>`,
      `Text <code>${X}</code> end`,
      `**Text <code>${X}</code>**`,
      `<script>var s = "${X}";</script>`,
      `<style>/* ${X} */</style>`,
      `Text <script>*a</script>b* ${X}`,
      `<div><scripté-x>${X}</scripté-x></div>`,
      `<café-x title="${X}">ok</café-x>`,
      `Text \\<script> ${X}`, // escaped Markdown is prose
      `Text &lt;script&gt; ${X}`,
    ]) {
      expect(has(overview(`${ok}\n${html}\n`), stale), html).toBe(true);
    }
    // Markdown code IS hidden from the stale view — the way to show an old version as code.
    expect(overview(`${ok}\nText \`${X}\` end\n`)).toEqual([]);
    expect(overview(`${ok}\n\`\`\`\n${X}\n\`\`\`\n`)).toEqual([]);
  });

  it('a required current claim must be in Markdown prose: HTML never satisfies it', () => {
    const overview = (body) => run('0.9.0', pages('0.9.0', { 'docs/overview.md': body }));
    const missing = 'docs/overview.md: makes no current-line claim for 0.9.x';
    const C = 'current release line (0.9.x)';
    for (const html of [
      `<p>${C}</p>`,
      `Text <span>${C}</span>`,
      `<div title="${C}">ok</div>`,
      `<!-- ${C} -->`,
      `<pre>${C}</pre>`,
      `Text <code>${C}</code>`,
      `<script>var s = "${C}";</script>`,
      `<style>/* ${C} */</style>`,
      `<SCRIPT type="a>b">${C}</SCRIPT>`,
      `**a <style>${C}</style> b**`,
      `<div>\n<script>\n${C}\n</script>\n</div>`,
    ]) {
      expect(has(overview(`${html}\n`), missing), html).toBe(true);
    }
    // Markdown prose next to HTML still counts, and an escaped tag is prose too.
    expect(overview(`<div>x</div>\n\n${C}\n`)).toEqual([]);
    expect(overview(`Text \\<script> ${C}\n`)).toEqual([]);
    // Seventh round: `<café-x …>` is NOT an HTML tag under CommonMark (tag names are ASCII), so it is
    // literal prose — rendered as visible text, claim included — and counts like any prose.
    expect(overview(`<café-x title="${C}">ok</café-x>\n`)).toEqual([]);
    // …but a paragraph containing inline HTML does not count at all: the text between inline tags
    // cannot be told apart from them. Put the claim in its own paragraph.
    expect(has(overview(`**${C}** <span>x</span>\n`), missing)).toBe(true);
    expect(overview(`**${C}**\n\n<span>x</span>\n`)).toEqual([]);
    // A heading claim inside an HTML block is not a heading in prose.
    const r = run('0.9.0', pages('0.9.0', { 'README.md': "<div>\n## What's in 0.9.x\n</div>\n" }));
    expect(has(r, 'README.md: makes no current-line claim for 0.9.x')).toBe(true);
  });

  it('"Shipped in" headings: newest in prose must be current, and HTML cannot hold a newer one', () => {
    const fs = (body) => run('0.9.0', pages('0.9.0', { 'docs/feature-status.md': body }));
    const base =
      'the current published release line (0.9.x)\n\n## Shipped in 0.9.x\n\n## Shipped in 0.8.0\n';
    expect(fs(base)).toEqual([]);
    const newer = fs(`${base}\n<div>\n## Shipped in 0.12.0\n</div>\n`);
    expect(has(newer, 'docs/feature-status.md: its newest "Shipped in" heading is 0.12')).toBe(
      true,
    );
    const onlyHtml = fs(
      'the current published release line (0.9.x)\n\n<div>\n## Shipped in 0.9.x\n</div>\n\n## Shipped in 0.8.0\n',
    );
    expect(has(onlyHtml, 'docs/feature-status.md: its newest "Shipped in" heading is 0.8')).toBe(
      true,
    );
  });

  it('keeps Markdown syntax the claim patterns match: strong markers and linked headings', () => {
    const readme = (body) => run('0.9.0', pages('0.9.0', { 'README.md': body }));
    expect(readme("## What's in 0.9.x\n\n**Works today (0.9.x)** — x\n")).toEqual([]);
    const f = readme("## What's in 0.9.x\n\n**Works today (0.8.x)** — x\n");
    expect(has(f, 'README.md: presents another line as current')).toBe(true);
    // A heading nested in a list item or a quote is not a top-level heading claim.
    expect(has(readme("## What's in 0.9.x\n\n- ## What's in 0.7.x\n"), 'another line')).toBe(false);
    const cl = run(
      '0.9.0',
      pages('0.9.0', {
        'CHANGELOG.md': '## [0.9.0] - 2026-12-20\n\n[0.9.0]: https://example.test\n',
      }),
    );
    expect(cl).toEqual([]);
  });

  it('indentation inside a list is measured from the item content column', () => {
    const overview = (body) => run('0.9.0', pages('0.9.0', { 'docs/overview.md': body }));
    const missing = 'docs/overview.md: makes no current-line claim for 0.9.x';
    // `- ` puts content at column 2, so 6 spaces after a blank line is indented code in the item.
    expect(has(overview('- item\n\n      current release line (0.9.x)\n'), missing)).toBe(true);
    // `1. ` puts content at column 3: 7 spaces is code, 3–6 spaces is the item's paragraph.
    expect(has(overview('1. item\n\n       current release line (0.9.x)\n'), missing)).toBe(true);
    expect(overview('1. item\n\n   the current release line (0.9.x)\n')).toEqual([]);
    // A tab after `- ` content advances to column 4+: two tabs of indent is code.
    expect(has(overview('- item\n\n\t\t  current release line (0.9.x)\n'), missing)).toBe(true);
    // Nested item: content column 4, so 8 spaces is code and 4 is prose.
    expect(has(overview('- a\n  - b\n\n        current release line (0.9.x)\n'), missing)).toBe(
      true,
    );
    expect(overview('- a\n  - b\n\n    the current release line (0.9.x)\n')).toEqual([]);
    // A lazy continuation line (no blank before it) is paragraph text, however indented.
    expect(overview('- item\n          the current release line (0.9.x)\n')).toEqual([]);
    // After the list ends, top-level indented code is code again.
    expect(has(overview('- item\n\ntext\n\n    current release line (0.9.x)\n'), missing)).toBe(
      true,
    );
  });

  it('a `<!--` inside an inline code span does not hide the rest of the page', () => {
    const f = run(
      '0.9.0',
      pages('0.9.0', {
        'README.md': "## What's in 0.9.x\nUse `<!--` to start a comment.\n## What's in 0.8.x\n",
      }),
    );
    expect(has(f, 'README.md: presents another line as current')).toBe(true);
  });

  it('text after a properly closed fence is visible again', () => {
    expect(
      run(
        '0.9.0',
        pages('0.9.0', { 'README.md': "~~~~\n~~~\nexample\n~~~\n~~~~\n\n## What's in 0.9.x\n" }),
      ),
    ).toEqual([]);
  });

  it('accepts a prerelease "Shipped in" heading for the current line', () => {
    const rc = '0.9.0-rc.1';
    expect(
      run(
        rc,
        pages(rc, {
          'docs/feature-status.md':
            'the current published release line (0.9.x)\n## Shipped in 0.9.0-rc.1\n## Shipped in 0.8.0\n',
        }),
      ),
    ).toEqual([]);
  });

  it('a "Shipped in" heading must be a whole version token (0.9.xyz is not one)', () => {
    const f = run(
      '0.9.0',
      pages('0.9.0', {
        'docs/feature-status.md':
          'the current published release line (0.9.x)\n## Shipped in 0.9.xyz\n## Shipped in 0.09.0\n## Shipped in 0.8.0\n',
      }),
    );
    expect(f).toEqual([
      'docs/feature-status.md: its newest "Shipped in" heading is 0.8, not the current line 0.9',
    ]);
  });

  it('refuses an optionalDependencies declaration, which npm lets override the ordinary one', () => {
    const f = run(
      '0.9.0',
      pages('0.9.0', {
        'examples/quickstart/package.json': JSON.stringify({
          dependencies: { 'typeorm-timescaledb': '^0.9.0' },
          optionalDependencies: { 'typeorm-timescaledb': '^0.1.0' },
        }),
      }),
    );
    expect(f).toEqual([expect.stringContaining('optionalDependencies')]);
  });

  it('reports a listed surface that is missing', () => {
    const files = pages('0.9.0');
    delete files['docs/overview.md'];
    expect(run('0.9.0', files)).toEqual([
      'docs/overview.md: listed as a version-claim surface but missing from the repo',
    ]);
  });

  it('every surface carries a required current-line assertion', () => {
    for (const s of surfacesFor('0.9.0')) {
      const required =
        (s.claims ?? []).some((c) => c.required) ||
        s.requireHeading !== undefined ||
        s.requireDependencyRange !== undefined;
      expect(required, `${s.file} has no required current-line assertion`).toBe(true);
    }
  });
});

describe('rangeRefusal / compareVersions', () => {
  it.each([
    ['^0.9.0', '0.9.0', true],
    ['^0.9.0', '0.9.5', true],
    ['^0.9.0', '0.10.0', false],
    ['~0.9.0', '0.9.3', true],
    ['0.9.0', '0.9.0', true],
    ['0.9.0', '0.9.1', false],
    ['^1.2.0', '1.9.0', true],
    ['^1.2.0', '2.0.0', false],
    ['^0.0.3', '0.0.4', false],
    ['>=0.9.0', '0.9.0', false],
    ['^0.9.0-rc.1', '0.9.0-rc.2', true],
    ['^0.9.0-rc.2', '0.9.0-rc.1', false],
    ['latest', '0.9.0', false],
    ['^0.8.0+build.2', '0.8.0', true], // build metadata is ignored, as npm does
    // Malformed versions are refused, not interpreted.
    ['^0.08.0', '0.8.0', false],
    ['^0.8.0-rc..1', '0.8.0-rc.1', false],
    ['^0.8.0-01', '0.8.0-1', false],
  ])('%s admits %s: %s', (range, version, admits) => {
    expect(rangeRefusal(range, version) === undefined).toBe(admits);
  });

  it('orders prereleases by semver precedence', () => {
    expect(compareVersions('0.9.0-rc.1', '0.9.0')).toBeLessThan(0);
    expect(compareVersions('0.9.0-rc.10', '0.9.0-rc.2')).toBeGreaterThan(0);
    expect(compareVersions('0.9.0-alpha', '0.9.0-1')).toBeGreaterThan(0);
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
  });

  it('refuses malformed versions outright', () => {
    for (const bad of ['0.08.0', '0.8', '0.8.0-', '0.8.0-rc..1', '0.8.0-01', 'v0.8.0', '0.8.0+']) {
      expect(() => compareVersions(bad, '0.8.0'), bad).toThrow(/not a semver version/);
    }
  });
});

describe('the CLI entry point', () => {
  let dir;
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  it('passes against the real repository and SAYS so', () => {
    const out = execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    expect(out).toMatch(/^version-claim check OK — 5 surfaces/m);
  });

  it('still runs when invoked through a symlink (it used to exit 0 having checked nothing)', () => {
    dir = mkdtempSync(join(tmpdir(), 'vc-'));
    const link = join(dir, 'check-version-claims.mjs');
    symlinkSync(SCRIPT, link);
    const out = execFileSync(process.execPath, [link], { encoding: 'utf8' });
    expect(out).toMatch(/version-claim check OK/);
  });
});
