import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

// Wiring tests for the publish path (#300). The workflows cannot run here, so these pin the
// properties that make them safe: who can mint the npm OIDC token, and what runs before a publish.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const load = (name) =>
  JSON.parse(
    execFileSync(
      'python3',
      [
        '-c',
        'import yaml,json,sys; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))',
        join(ROOT, '.github/workflows', name),
      ],
      { encoding: 'utf8' },
    ),
  );
const runs = (job) => (job.steps ?? []).map((s) => s.run ?? '').join('\n');
const uses = (job) => (job.steps ?? []).map((s) => s.uses ?? '').filter(Boolean);

const RELEASES = {
  'release.yml': {
    pack: ['blueprime-timescaledb-core-0.0.1.tgz', 'typeorm-timescaledb-0.0.1.tgz'],
  },
  'release-cross-store.yml': { pack: ['blueprime-cross-store-0.0.1.tgz'] },
};

describe.each(Object.entries(RELEASES))('%s', (file, { pack }) => {
  const wf = load(file);

  it('collects exactly one smoke-tested tarball per package, and refuses 0 or 2', () => {
    const script = wf.jobs.build.steps.find((st) =>
      /^Collect the smoke-tested/.test(st.name ?? ''),
    ).run;
    const runCollect = (files) => {
      const rt = mkdtempSync(join(tmpdir(), 'collect-'));
      const packs = join(rt, 'package-smoke', 'typeorm-timescaledb-package-smoke-abc', 'packs');
      mkdirSync(packs, { recursive: true });
      for (const f of files) writeFileSync(join(packs, f), 'x');
      const work = join(rt, 'work');
      mkdirSync(work);
      const r = spawnSync('sh', ['-c', script], {
        cwd: work,
        env: { ...process.env, RUNNER_TEMP: rt },
      });
      const out = r.status === 0 ? readdirSync(join(work, 'release-tarballs')).sort() : [];
      rmSync(rt, { recursive: true, force: true });
      return { status: r.status, out };
    };
    expect(runCollect(pack)).toEqual({ status: 0, out: [...pack].sort() });
    expect(runCollect(pack.slice(1)).status).not.toBe(0); // a package missing
    const dup = pack[0].replace('0.0.1', '0.0.2');
    expect(runCollect([...pack, dup]).status).not.toBe(0); // ambiguous
  });
  const jobs = Object.entries(wf.jobs);

  it('grants id-token: write to NO job except publish, and not at workflow level', () => {
    expect(wf.permissions).toEqual({ contents: 'read' });
    const minting = jobs.filter(([, j]) => j.permissions?.['id-token'] === 'write');
    expect(minting.map(([n]) => n)).toEqual(['publish']);
  });

  it('runs no repository or dependency code in the job that holds the publish credentials', () => {
    const publish = wf.jobs.publish;
    expect(publish.needs).toBe('build');
    expect(uses(publish).some((u) => u.startsWith('actions/checkout@'))).toBe(false);
    expect(uses(publish).some((u) => u.startsWith('pnpm/action-setup@'))).toBe(false);
    expect(runs(publish)).not.toMatch(
      /\bpnpm\b|npm (ci|install|run|test|exec)\b|\bnpx\b|\bnode (?!-[pe] )/,
    );
    expect(runs(publish)).toMatch(/npm publish "\$TGZ" --access public --provenance/);
  });

  it('publishes with an npm new enough for trusted publishing, checked before any publish', () => {
    // Node 22 bundles npm 10.x; tokenless OIDC needs npm >= 11.5.1 (Codex review).
    const steps = wf.jobs.publish.steps;
    const setup = steps.find((s) => s.uses?.startsWith('actions/setup-node@'));
    expect(Number(setup.with['node-version'])).toBeGreaterThanOrEqual(24);
    const gate = steps.findIndex((s) => /11\.5\.1/.test(s.run ?? ''));
    const firstPublish = steps.findIndex((s) => /npm publish/.test(s.run ?? ''));
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(gate).toBeLessThan(firstPublish);
  });

  it('runs the CI gates before packing, guard first, then publishes only the uploaded artifact', () => {
    const build = wf.jobs.build;
    expect(build.permissions).toEqual({ contents: 'read' });
    const steps = runs(build);
    const order = [
      'sh scripts/malware-guard.sh .',
      'pnpm install --frozen-lockfile',
      'pnpm format:check',
      'pnpm check:version-claims',
      'pnpm check:turbo-env',
      'pnpm test:scripts',
      'pnpm lint',
      'pnpm build',
      'pnpm typecheck',
      'pnpm test:unit',
      'pnpm test:package-smoke',
    ].map((cmd) => steps.indexOf(cmd));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Codex review: publish the tarballs the smoke test TESTED, never a second pack.
    expect(steps).not.toMatch(/\bpack\b.*--pack-destination|\bnpm pack\b/);
    const smoke = build.steps.find((s) => s.run === 'pnpm test:package-smoke');
    expect(smoke.env).toEqual({
      TMPDIR: '${{ runner.temp }}/package-smoke',
      KEEP_PACKAGE_SMOKE_TMP: '1',
    });
    const collect = build.steps.findIndex((s) => /^Collect the smoke-tested/.test(s.name ?? ''));
    expect(collect).toBeGreaterThan(build.steps.indexOf(smoke));
    const up = build.steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
    const down = wf.jobs.publish.steps.find((s) =>
      s.uses?.startsWith('actions/download-artifact@'),
    );
    expect(up?.with?.name).toBeTruthy();
    expect(down?.with?.name).toBe(up?.with?.name);
  });

  it('still refuses a tag that is not on main or does not match the version', () => {
    const steps = runs(wf.jobs.build);
    expect(steps).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/main');
    expect(steps).toMatch(/GITHUB_REF_NAME#/);
  });

  it('pins every action to a full commit SHA', () => {
    for (const [, job] of jobs) {
      for (const u of uses(job)) expect(u).toMatch(/@[0-9a-f]{40}$/);
    }
  });
});

describe('release-cross-store.yml core pre-check', () => {
  const publishSteps = load('release-cross-store.yml').jobs.publish.steps;
  const step = publishSteps.find((s) => /installable from npm/.test(s.name ?? ''));

  it('runs before the publish step', () => {
    const pre = publishSteps.indexOf(step);
    const pub = publishSteps.findIndex((s) => /^Publish /.test(s.name ?? ''));
    expect(pre).toBeGreaterThanOrEqual(0);
    expect(pre).toBeLessThan(pub);
  });

  // Exercise the actual shell with a stubbed `npm` and `tar`, so the exit-status logic is tested,
  // not just present. `npm view --json` prints its E404 object to STDOUT; the step must not be
  // fooled by output, only by exit status.
  const runStep = (range, npmExit, npmOut) => {
    const script = step.run;
    const stub = `
      tar() { printf '%s' '{"version":"0.3.0","dependencies":{"@blueprime/timescaledb-core":${JSON.stringify(range)}}}'; }
      npm() { printf '%s' ${JSON.stringify(npmOut)}; return ${npmExit}; }
      node() { command node "$@"; }
      TGZ=release-tarballs/blueprime-cross-store-0.3.0.tgz
    `;
    try {
      execFileSync('bash', ['-ec', `${stub}\n${script}`], { encoding: 'utf8', stdio: 'pipe' });
      return 'ok';
    } catch {
      return 'refused';
    }
  };

  it('passes when npm resolves the range', () => {
    expect(runStep('^0.8.0', 0, '0.8.0')).toBe('ok');
  });
  it('refuses a range npm cannot resolve, even though npm printed something', () => {
    expect(runStep('^0.9.0', 1, '{"error":{"code":"E404"}}')).toBe('refused');
  });
  it('refuses empty output', () => {
    expect(runStep('^0.9.0', 0, '')).toBe('refused');
  });
  it('refuses an un-rewritten workspace specifier', () => {
    expect(runStep('workspace:^', 0, '0.8.0')).toBe('refused');
    expect(runStep('workspace:*', 0, '0.8.0')).toBe('refused');
  });
});

// Codex review (#300): the build job checks the tag against the REPOSITORY manifests before
// install/build, so a compromised build dependency could still rewrite the packed manifest. The
// publish job re-checks the tarballs it is about to publish. Run the real step against real tarballs.
// A minimal ustar writer, so a test controls the RAW entry name byte for byte. Host `tar` tidies
// names (bsdtar drops a file's trailing slash), which would hide exactly the shapes under test.
const ustar = (entries) => {
  const blocks = [];
  for (const { name, body = '', type = '0', prefix, size, checksum } of entries) {
    const data = Buffer.from(body);
    const h = Buffer.alloc(512);
    // A Buffer name is written as raw bytes (for invalid-UTF-8 cases).
    if (Buffer.isBuffer(name)) name.copy(h, 0, 0, 100);
    else h.write(name, 0, 100, 'utf8');
    h.write(type === '5' ? '0000755\0' : '0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    // `size` / `checksum` (Buffers) overwrite the field raw, for malformed-number cases.
    h.write(`${(type === '5' ? 0 : data.length).toString(8).padStart(11, '0')}\0`, 124);
    if (size) size.copy(h, 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write(type, 156);
    h.write('ustar\0', 257);
    if (prefix !== undefined) h.write(prefix, 345, 155, 'utf8');
    h.write('00', 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    if (checksum) checksum(sum).copy(h, 148);
    blocks.push(h);
    if (type !== '5' && data.length > 0) {
      blocks.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
};

// One PAX record: "<len> <key>=<value>\n", where <len> counts the BYTES of the whole record,
// itself included.
const paxRecord = (key, value) => {
  const body = Buffer.concat([Buffer.from(` ${key}=`), Buffer.from(value), Buffer.from('\n')]);
  let len = body.length + 1;
  while (String(len).length + body.length !== len) len = String(len).length + body.length;
  return Buffer.concat([Buffer.from(String(len)), body]);
};

const VERIFY_CASES = {
  'release.yml': {
    tag: 'v0.9.0',
    good: {
      'blueprime-timescaledb-core-0.9.0.tgz': {
        name: '@blueprime/timescaledb-core',
        version: '0.9.0',
      },
      'typeorm-timescaledb-0.9.0.tgz': { name: 'typeorm-timescaledb', version: '0.9.0' },
    },
    outputs: ['core_tgz', 'typeorm_tgz'],
  },
  'release-cross-store.yml': {
    tag: 'cross-store-v0.3.0',
    good: {
      'blueprime-cross-store-0.3.0.tgz': { name: '@blueprime/cross-store', version: '0.3.0' },
    },
    outputs: ['cross_store_tgz'],
  },
};

describe.each(Object.entries(VERIFY_CASES))('%s publish-side manifest check', (file, c) => {
  const wf = load(file);
  const steps = wf.jobs.publish.steps;
  const idx = steps.findIndex((s) => s.id === 'verified');
  const step = steps[idx];

  // Build a tarball, one archive entry per item, appended in order. A manifest object becomes a
  // `package/package.json` entry; `{ path, body }` an arbitrary file and `{ path, link }` a symlink.
  // An empty list leaves only package/index.js.
  const pack = (dir, fileName, items) => {
    const raw = join(dir, `${fileName}.tar`);
    const srcs = [];
    try {
      const add = (item) => {
        const src = mkdtempSync(join(tmpdir(), 'verify-src-'));
        srcs.push(src);
        const target = join(src, item.path);
        // Both the resolved parent and the literal one, so `package/a/../x` can be archived as-is.
        mkdirSync(dirname(target), { recursive: true });
        const literal = item.path.split('/').filter((x) => x !== '.' && x !== '..');
        mkdirSync(join(src, ...literal.slice(0, -1)), { recursive: true });
        if (item.link !== undefined) symlinkSync(item.link, target);
        else writeFileSync(target, item.body);
        // COPYFILE_DISABLE: macOS bsdtar would otherwise add AppleDouble `._*` entries and xattr
        // pax records, which the publish check (rightly) refuses.
        execFileSync(
          'tar',
          ['--no-xattrs', srcs.length === 1 ? '-cf' : '-rf', raw, '-C', src, item.path],
          {
            env: { ...process.env, COPYFILE_DISABLE: '1' },
          },
        );
      };
      if (items.length === 0) add({ path: 'package/index.js', body: '' });
      for (const it of items) {
        add('path' in it ? it : { path: 'package/package.json', body: JSON.stringify(it) });
      }
      execFileSync('sh', ['-c', 'gzip -c "$1" > "$2"', 'sh', raw, join(dir, fileName)]);
    } finally {
      rmSync(raw, { force: true });
      for (const src of srcs) rmSync(src, { recursive: true, force: true });
    }
  };

  const run = (files, tag = c.tag) => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-pub-'));
    try {
      mkdirSync(join(dir, 'release-tarballs'));
      for (const [name, manifests] of Object.entries(files)) {
        if (manifests?.file) {
          writeFileSync(join(dir, 'release-tarballs', name), readFileSync(manifests.file));
        } else if (manifests?.raw) {
          writeFileSync(join(dir, 'release-tarballs', name), gzipSync(ustar(manifests.raw)));
        } else {
          pack(join(dir, 'release-tarballs'), name, [manifests].flat());
        }
      }
      const out = join(dir, 'gh-output');
      writeFileSync(out, '');
      const r = spawnSync('bash', ['-e', '-c', step.run], {
        cwd: dir,
        env: { ...process.env, GITHUB_REF_NAME: tag, GITHUB_OUTPUT: out },
        encoding: 'utf8',
      });
      return { status: r.status, stdout: r.stdout, output: readFileSync(out, 'utf8') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('decodes names with ONE fatal, BOM-preserving decoder and keys uniqueness on bytes', () => {
    // Any second decoding path (a default TextDecoder, Buffer#toString as UTF-8) could normalise
    // a name differently from the one the grammar saw — the class of bug behind the BOM collision.
    const code = step.run;
    expect(code.match(/new TextDecoder\(/g)).toHaveLength(1);
    expect(code).toContain('new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })');
    expect(code).not.toMatch(/toString\(\s*\)|toString\(\s*["']utf-?8["']\s*\)/i);
    expect(code).not.toMatch(/Buffer\.from\([^)]*\)\.toString\(\s*\)/);
    expect(code).toContain('restBytes.toString("hex")');
  });

  it('runs before every publish step, and the publish steps use only its outputs', () => {
    expect(idx).toBeGreaterThanOrEqual(0);
    const firstPublish = steps.findIndex((s) => /npm publish/.test(s.run ?? ''));
    expect(idx).toBeLessThan(firstPublish);
    for (const s of steps.slice(idx + 1)) {
      // Nothing after the check re-derives a path or version from the artifact by itself.
      expect(s.run ?? '').not.toMatch(/\bls release-tarballs|TGZ=\$\(|\bV=\$\(/);
    }
    for (const s of steps.filter((x) => /npm publish/.test(x.run ?? ''))) {
      expect(s.env.TGZ).toMatch(/^\$\{\{ steps\.verified\.outputs\.[a-z_]+_tgz \}\}$/);
      expect(s.env.V).toBe('${{ steps.verified.outputs.version }}');
    }
  });

  it('passes tarballs whose manifests match the tag, and outputs their paths and version', () => {
    const r = run(c.good);
    expect(r.status).toBe(0);
    for (const key of c.outputs)
      expect(r.output).toMatch(new RegExp(`^${key}=release-tarballs/`, 'm'));
    expect(r.output).toContain(`version=${c.tag.replace(/^(cross-store-)?v/, '')}`);
  });

  it('refuses a manifest whose version differs from the tag (e.g. 9.0.0 under v0.9.0)', () => {
    const [first, m] = Object.entries(c.good)[0];
    expect(run({ ...c.good, [first]: { ...m, version: '9.0.0' } }).status).not.toBe(0);
  });

  it('refuses a manifest whose package name was swapped', () => {
    const [first, m] = Object.entries(c.good)[0];
    expect(run({ ...c.good, [first]: { ...m, name: 'some-other-package' } }).status).not.toBe(0);
  });

  it('refuses a tag that does not carry this workflow prefix', () => {
    expect(run(c.good, 'release-0.9.0').status).not.toBe(0);
  });

  it('refuses a missing tarball, and an extra unexpected file', () => {
    const [first] = Object.keys(c.good);
    const rest = Object.fromEntries(Object.entries(c.good).filter(([k]) => k !== first));
    expect(run(rest).status).not.toBe(0);
    expect(
      run({ ...c.good, 'evil-1.0.0.tgz': { name: 'evil', version: '1.0.0' } }).status,
    ).not.toBe(0);
  });

  // Codex confirmation round (#300): npm extracts with the top directory STRIPPED, so a later
  // `other/package.json` replaces the manifest npm publishes, while `package/package.json` alone
  // still read the honest one. Reproduced with npm's bundled pacote before the fix.
  it.each(['other', 'Package', 'x'])(
    'refuses a second manifest under a different top-level directory (%s/)',
    (top) => {
      const [first, m] = Object.entries(c.good)[0];
      const evil = {
        path: `${top}/package.json`,
        body: JSON.stringify({ ...m, version: '9.0.0' }),
      };
      expect(run({ ...c.good, [first]: [m, evil] }).status).not.toBe(0);
    },
  );

  it('refuses any entry outside package/, even a harmless-looking one', () => {
    const [first, m] = Object.entries(c.good)[0];
    expect(
      run({ ...c.good, [first]: [m, { path: 'other/README.md', body: 'x' }] }).status,
    ).not.toBe(0);
  });

  it('refuses a path that duplicates another only after normalising (./package/…)', () => {
    const [first, m] = Object.entries(c.good)[0];
    const dup = {
      path: './package/package.json',
      body: JSON.stringify({ ...m, version: '9.0.0' }),
    };
    expect(run({ ...c.good, [first]: [m, dup] }).status).not.toBe(0);
  });

  // Codex second confirmation (#300): npm STRIPS the first component and only then normalises, so
  // `./package/index.js` and `package/package/index.js` both extract to `package/index.js` —
  // reproduced with npm's bundled tar (the second overwrote the first). Uniqueness checked after
  // dropping `.` segments missed it.
  it('refuses ./package/x next to package/package/x (same file once npm strips and normalises)', () => {
    const [first, m] = Object.entries(c.good)[0];
    const items = [
      m,
      { path: './package/index.js', body: 'honest' },
      { path: 'package/package/index.js', body: 'EVIL' },
    ];
    expect(run({ ...c.good, [first]: items }).status).not.toBe(0);
  });

  it.each(['./package/index.js', 'package/./index.js', 'package/a/../index.js'])(
    'refuses a non-canonical entry name on its own (%s)',
    (path) => {
      const [first, m] = Object.entries(c.good)[0];
      expect(run({ ...c.good, [first]: [m, { path, body: '' }] }).status).not.toBe(0);
    },
  );

  it('still passes a nested package/package/ directory that collides with nothing', () => {
    const [first, m] = Object.entries(c.good)[0];
    const items = [m, { path: 'package/package/index.js', body: '' }];
    expect(run({ ...c.good, [first]: items }).status).toBe(0);
  });

  // Codex third confirmation (#300): `package//index.js` kept a leading `/` in the stripped key, so
  // it differed from `package/index.js` — but npm's tar strips that slash too, and the second entry
  // overwrote the first (reproduced). The rule is now an allow-list grammar, tested shape by shape.
  describe('entry-name grammar (raw ustar names)', () => {
    const withManifest = (...extra) => {
      const [first, m] = Object.entries(c.good)[0];
      return {
        ...c.good,
        [first]: { raw: [{ name: 'package/package.json', body: JSON.stringify(m) }, ...extra] },
      };
    };

    it('refuses package//index.js next to package/index.js (same file once npm strips)', () => {
      const r = run(
        withManifest(
          { name: 'package/index.js', body: 'honest' },
          { name: 'package//index.js', body: 'EVIL' },
        ),
      );
      expect(r.status).not.toBe(0);
    });

    it.each([
      ['package//x', '0', 'refused'],
      ['package/x//y', '0', 'refused'],
      ['package/x/', '0', 'refused'], // a FILE with a trailing slash
      ['package/x/', '5', 'passed'], // a directory may carry one
      ['package/x//', '5', 'refused'],
      ['package/x', '5', 'passed'], // a directory without one is fine too
      ['package/./x', '0', 'refused'],
      ['package/x/..', '0', 'refused'],
      ['package/a\\b', '0', 'refused'],
      ['./package/x', '0', 'refused'],
      ['/package/x', '0', 'refused'],
      ['package', '5', 'refused'],
      ['package/', '5', 'passed'],
      ['package/dist/index.js', '0', 'passed'],
      ['package/x', '1', 'refused'], // hard link
      ['package/x', '2', 'refused'], // symlink
    ])('%s (type %s) is %s', (name, type, verdict) => {
      const r = run(withManifest({ name, type, body: type === '0' ? 'x' : '' }));
      expect(r.status === 0 ? 'passed' : 'refused').toBe(verdict);
    });

    // Codex fourth confirmation (#300): PAX lengths are BYTES, but the parser sliced a decoded
    // string by them, so a multibyte path followed by another record was misread and a legitimate
    // tarball refused.
    it('accepts a multibyte PAX path followed by another record', () => {
      const pax = Buffer.concat([paxRecord('path', 'package/ééééé.js'), paxRecord('mtime', '10')]);
      expect(pax.subarray(0, 3).toString()).toBe('30 '); // the byte length, as tar writes it
      const r = run(
        withManifest(
          { name: 'PaxHeaders/x', type: 'x', body: pax },
          { name: 'package/placeholder.js', body: 'x' },
        ),
      );
      expect(r.status).toBe(0);
    });

    it('still refuses a PAX path that collides, or is not canonical, when multibyte', () => {
      const dup = (path) =>
        run(
          withManifest(
            { name: 'package/é.js', body: 'a' },
            { name: 'PaxHeaders/x', type: 'x', body: paxRecord('path', path) },
            { name: 'package/other.js', body: 'b' },
          ),
        ).status;
      expect(dup('package/é.js')).not.toBe(0);
      expect(dup('package//é.js')).not.toBe(0);
      expect(dup('package/ü/ä.js')).toBe(0);
    });

    it('refuses invalid UTF-8 in a PAX path and in a header name', () => {
      const badPax = Buffer.concat([
        Buffer.from('22 path=package/'),
        Buffer.from([0xc3, 0x28]), // invalid continuation byte
        Buffer.from('.js\n'),
      ]);
      expect(badPax.length).toBe(22);
      expect(
        run(
          withManifest(
            { name: 'PaxHeaders/x', type: 'x', body: badPax },
            { name: 'package/a.js', body: 'x' },
          ),
        ).status,
      ).not.toBe(0);
      // An encoded lone surrogate (ED A0 80) is invalid UTF-8 too.
      const name = Buffer.concat([Buffer.from('package/'), Buffer.from([0xed, 0xa0, 0x80])]);
      expect(run(withManifest({ name, body: 'x' })).status).not.toBe(0);
    });

    it.each([
      ['a length that is not a number', Buffer.from('xx path=package/a.js\n')],
      ['a length past the end', Buffer.from('99 path=package/a.js\n')],
      ['a record without its newline', Buffer.from('19 path=package/a.js ')],
      ['an unsupported key', paxRecord('size', '1')],
    ])('refuses a PAX header with %s', (_, body) => {
      const r = run(
        withManifest(
          { name: 'PaxHeaders/x', type: 'x', body },
          { name: 'package/a.js', body: 'x' },
        ),
      );
      expect(r.status).not.toBe(0);
    });

    it('accepts a real `tar --format=pax` archive with a multibyte file name', () => {
      const [first, m] = Object.entries(c.good)[0];
      const src = mkdtempSync(join(tmpdir(), 'verify-pax-'));
      try {
        mkdirSync(join(src, 'package'));
        writeFileSync(join(src, 'package', 'package.json'), JSON.stringify(m));
        writeFileSync(join(src, 'package', 'ééééé.js'), 'x');
        const tgz = join(src, 'real.tgz');
        execFileSync(
          'tar',
          [
            '--no-xattrs',
            '--format=pax',
            '-czf',
            tgz,
            '-C',
            src,
            'package/package.json',
            'package/ééééé.js',
          ],
          { env: { ...process.env, COPYFILE_DISABLE: '1' } },
        );
        // Prove the fixture really carries a multibyte PAX path record.
        const raw = gunzipSync(readFileSync(tgz)).toString('utf8');
        expect(raw).toContain('30 path=package/ééééé.js\n');
        const r = run({ ...c.good, [first]: { file: tgz } });
        expect(r.status).toBe(0);
      } finally {
        rmSync(src, { recursive: true, force: true });
      }
    });

    // Codex fifth round (#300): TextDecoder strips a LEADING BOM by default, so ustar prefix
    // `package` + name `\uFEFFx` decoded to `package/x`, while `package/\uFEFFx` kept its BOM.
    // Uniqueness is now keyed on the raw bytes and the decoder keeps the BOM.
    it('refuses package/\\uFEFFx next to prefix package + name \\uFEFFx (same bytes)', () => {
      const r = run(
        withManifest(
          { name: 'package/\uFEFFx', body: 'a' },
          { prefix: 'package', name: '\uFEFFx', body: 'b' },
        ),
      );
      expect(r.status).not.toBe(0);
    });

    it('keeps a BOM-led name distinct from the plain one, and accepts each alone', () => {
      expect(run(withManifest({ prefix: 'package', name: '\uFEFFx', body: 'b' })).status).toBe(0);
      const both = withManifest(
        { name: 'package/x', body: 'a' },
        { name: 'package/\uFEFFx', body: 'b' },
      );
      expect(run(both).status).toBe(0);
    });

    it('a prefix + name that join to an already-seen path is a duplicate', () => {
      const r = run(
        withManifest(
          { name: 'package/a/b.js', body: 'a' },
          { prefix: 'package/a', name: 'b.js', body: 'b' },
        ),
      );
      expect(r.status).not.toBe(0);
    });

    // Codex sixth round (#300): numeric fields went through latin1 + String#trim(), which also
    // strips U+00A0, so a 0xA0 byte inside an octal field was accepted. Parsed byte by byte now.
    const sizeField = (...bytes) => Buffer.concat([Buffer.from('0000000000'), Buffer.from(bytes)]);
    it.each([
      [
        'a 0xA0 byte after the size digits',
        { size: Buffer.from([...Buffer.from('00000000001'), 0xa0]) },
      ],
      ['a stray letter in the size', { size: Buffer.from('0000000z001\0') }],
      ['a base-256 (GNU) size', { size: Buffer.from([0x80, ...Buffer.alloc(10), 0x01]) }],
      [
        'a 0xA0 byte in the checksum',
        {
          checksum: (sum) =>
            Buffer.from([...Buffer.from(sum.toString(8).padStart(6, '0')), 0xa0, 0]),
        },
      ],
      ['a digit after the terminator', { size: sizeField(0x20, 0x31) }],
    ])('refuses %s', (_, fields) => {
      const r = run(withManifest({ name: 'package/a.js', body: 'x', ...fields }));
      expect(r.status).not.toBe(0);
    });

    it('accepts octal fields padded the ways real tars write them', () => {
      const ok = [
        { size: Buffer.from('00000000001\0') }, // ustar: NUL-terminated
        { size: Buffer.from('          1') }, // leading spaces
        { size: Buffer.from('1 \0\0\0\0\0\0\0\0\0') }, // trailing space then NULs
        { checksum: (sum) => Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `) },
        { checksum: (sum) => Buffer.from(` ${sum.toString(8).padStart(6, ' ')}\0`) },
      ];
      for (const fields of ok) {
        expect(run(withManifest({ name: 'package/a.js', body: 'x', ...fields })).status).toBe(0);
      }
    });

    it('refuses a file and a directory with the same path', () => {
      const r = run(
        withManifest({ name: 'package/x', body: 'x' }, { name: 'package/x/', type: '5' }),
      );
      expect(r.status).not.toBe(0);
    });
  });

  it('refuses a symlink entry', () => {
    const [first, m] = Object.entries(c.good)[0];
    expect(
      run({ ...c.good, [first]: [m, { path: 'package/README.md', link: '/etc/passwd' }] }).status,
    ).not.toBe(0);
  });

  it('still passes a normal multi-file package', () => {
    const [first, m] = Object.entries(c.good)[0];
    const files = [
      m,
      { path: 'package/dist/index.js', body: '' },
      { path: 'package/README.md', body: '' },
    ];
    expect(run({ ...c.good, [first]: files }).status).toBe(0);
  });

  it('refuses a tarball with no package.json, or with two (either could be what npm reads)', () => {
    const [first, m] = Object.entries(c.good)[0];
    expect(run({ ...c.good, [first]: [] }).status).not.toBe(0);
    expect(run({ ...c.good, [first]: [m, { ...m, version: '9.0.0' }] }).status).not.toBe(0);
  });
});

describe('supply-chain gates that used to be advisory only (#300)', () => {
  it('every workflow job that installs dependencies runs the malware guard first', () => {
    // Codex review: guarding only lint-unit left five independent jobs installing unguarded.
    const files = ['ci.yml', 'release.yml', 'release-cross-store.yml'];
    let checked = 0;
    for (const file of files) {
      for (const [name, job] of Object.entries(load(file).jobs)) {
        const steps = (job.steps ?? []).map((s) => (s.run ?? '').trim());
        const install = steps.findIndex((r) => /\bpnpm (install|i)\b|\bnpm (ci|install)\b/.test(r));
        if (install === -1) continue;
        checked++;
        const guard = steps.findIndex((r) => r.startsWith('sh scripts/malware-guard.sh .'));
        expect(guard, `${file} ${name}`).toBeGreaterThanOrEqual(0);
        expect(guard, `${file} ${name}`).toBeLessThan(install);
      }
    }
    expect(checked).toBeGreaterThanOrEqual(8); // 6 ci jobs + 2 release build jobs
  });

  it('ci.yml lint-unit guards before eslint runs', () => {
    const steps = load('ci.yml')
      .jobs['lint-unit'].steps.map((s) => s.run)
      .filter(Boolean);
    expect(steps.indexOf('sh scripts/malware-guard.sh .')).toBeLessThan(steps.indexOf('pnpm lint'));
  });

  it('the root lint script runs the guard before eslint', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts.lint).toMatch(/^sh scripts\/malware-guard\.sh \. && eslint \.$/);
  });

  it('dependency review can actually fail a PR', () => {
    const step = load('dependency-review.yml').jobs['dependency-review'].steps.find((s) =>
      s.uses?.startsWith('actions/dependency-review-action@'),
    );
    expect(step.with['fail-on-severity']).toBe('high');
    expect(step.with['warn-only']).not.toBe(true);
  });

  it("the guard's header names only places it is really wired", () => {
    const header = readFileSync(join(ROOT, 'scripts/malware-guard.sh'), 'utf8');
    expect(header).not.toMatch(/husky/i);
    expect(header).not.toMatch(/every downstream job `needs:`/);
  });

  it('the guard passes on this repository and fails on a planted dropper marker', () => {
    expect(() =>
      execFileSync('sh', [join(ROOT, 'scripts/malware-guard.sh'), ROOT], { stdio: 'pipe' }),
    ).not.toThrow();
    const dir = mkdtempSync(join(tmpdir(), 'malware-guard-'));
    try {
      // A C2 host marker inside a build config — one of the worm's injection targets.
      writeFileSync(join(dir, 'eslint.config.mjs'), "fetch('https://api.' + 'trongrid.io/x');\n");
      expect(() =>
        execFileSync('sh', [join(ROOT, 'scripts/malware-guard.sh'), dir], { stdio: 'pipe' }),
      ).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
