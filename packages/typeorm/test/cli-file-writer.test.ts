import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * #292 round 2: `nodeFileWriter.create` must not leave a truncated file behind when the write fails
 * AFTER the exclusive open succeeded (ENOSPC), and must never remove a file it did not create.
 * `writeFileSync` is replaced so the failure happens at exactly that point; `openSync` stays real.
 */
const failWrite = { on: false };
const failClose = { on: false };
const failUnlink = { on: false };
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    writeFileSync: ((...args: Parameters<typeof real.writeFileSync>) => {
      if (failWrite.on) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      real.writeFileSync(...args);
    }) as typeof real.writeFileSync,
    // Really close first, so the test leaks no descriptor, then report the failure.
    closeSync: ((fd: number) => {
      real.closeSync(fd);
      if (failClose.on) throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
    }) as typeof real.closeSync,
    unlinkSync: ((...args: Parameters<typeof real.unlinkSync>) => {
      if (failUnlink.on) throw Object.assign(new Error('EPERM: unlink'), { code: 'EPERM' });
      real.unlinkSync(...args);
    }) as typeof real.unlinkSync,
  };
});

const { nodeFileWriter } = await import('../src/cli/index.js');

const dir = mkdtempSync(join(tmpdir(), 'tsdb-writer-fail-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('nodeFileWriter.create — failure after creation (#292)', () => {
  it('removes the file it created when the write fails, and rethrows', () => {
    const path = join(dir, 'partial.sql');
    failWrite.on = true;
    try {
      expect(() => nodeFileWriter.create?.(path, 'CREATE TABLE x ()')).toThrow(/ENOSPC/);
    } finally {
      failWrite.on = false;
    }
    expect(existsSync(path)).toBe(false);
  });

  it('leaves a file another invocation created untouched (EEXIST is thrown before ownership)', () => {
    const path = join(dir, 'theirs.sql');
    writeFileSync(path, 'THEIRS');
    failWrite.on = true;
    try {
      expect(() => nodeFileWriter.create?.(path, 'MINE')).toThrow(/EEXIST/);
    } finally {
      failWrite.on = false;
    }
    expect(readFileSync(path, 'utf8')).toBe('THEIRS');
  });

  it('writes the full content when nothing fails', () => {
    const path = join(dir, 'ok.sql');
    const content = 'SELECT 1;\n'.repeat(10_000);
    nodeFileWriter.create?.(path, content);
    expect(readFileSync(path, 'utf8')).toBe(content);
  });

  const withFailures = (flags: { on: boolean }[], run: () => void): void => {
    for (const f of flags) f.on = true;
    try {
      run();
    } finally {
      for (const f of flags) f.on = false;
    }
  };

  it('removes the file when the write succeeds but close fails', () => {
    const path = join(dir, 'close-fails.sql');
    withFailures([failClose], () => {
      expect(() => nodeFileWriter.create?.(path, 'SELECT 1;')).toThrow(/EIO/);
    });
    expect(existsSync(path)).toBe(false);
  });

  it('reports the WRITE error, not the close error, when both fail, and still removes the file', () => {
    const path = join(dir, 'both-fail.sql');
    withFailures([failWrite, failClose], () => {
      expect(() => nodeFileWriter.create?.(path, 'SELECT 1;')).toThrow(/ENOSPC/);
    });
    expect(existsSync(path)).toBe(false);
  });

  it('says the partial file is still there when it cannot be removed', () => {
    const path = join(dir, 'stuck.sql');
    let thrown: unknown;
    withFailures([failWrite, failUnlink], () => {
      try {
        nodeFileWriter.create?.(path, 'SELECT 1;');
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).message).toMatch(/could not remove the partial file/);
    expect((thrown as AggregateError).errors[0]).toMatchObject({ code: 'ENOSPC' });
  });
});
