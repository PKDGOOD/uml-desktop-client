import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { externalChange, fingerprintOf, readWithFingerprint, sha256, type FileFingerprint } from './fileFingerprint';

const base: FileFingerprint = { dev: '1', ino: '42', size: 4, sha256: sha256('ours') };

describe('A06.05 externalChange', () => {
  it('classifies the file on disk against the saved fingerprint', () => {
    expect(externalChange(base, { ...base })).toBeNull();
    expect(externalChange(base, null)).toBe('deleted');
    expect(externalChange(base, { ...base, ino: '43' })).toBe('replaced');
    expect(externalChange(base, { ...base, dev: '2' })).toBe('replaced');
    expect(externalChange(base, { ...base, sha256: sha256('ourz') })).toBe('modified');
    expect(externalChange(base, { ...base, size: 5 })).toBe('modified');
  });

  it('falls back to contents when the file system has no inode numbers', () => {
    const noInode = { ...base, ino: '0' };
    expect(externalChange(noInode, { ...noInode })).toBeNull();
    expect(externalChange(noInode, { ...noInode, sha256: 'x' })).toBe('modified');
  });

  it('fingerprints written text by its UTF-8 bytes', () => {
    expect(fingerprintOf({ dev: 1n, ino: 2n }, '가')).toEqual({ dev: '1', ino: '2', size: 3, sha256: sha256('가') });
  });
});

describe('A06.05 readWithFingerprint', () => {
  it('reads contents and identity through one handle, null when missing', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'uml-fp-'));
    try {
      const file = path.join(dir, 'a.uml.json');
      await fs.writeFile(file, 'ours');
      const read = await readWithFingerprint(file, 100);
      expect(read?.content?.toString()).toBe('ours');
      expect(read?.fingerprint).toMatchObject({ size: 4, sha256: sha256('ours') });
      expect(await readWithFingerprint(path.join(dir, 'missing'), 100)).toBeNull();
      const big = await readWithFingerprint(file, 2);
      expect(big).toMatchObject({ content: null, fingerprint: { size: 4, sha256: '' } });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
