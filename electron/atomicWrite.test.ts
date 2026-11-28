import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { atomicWrite, type AtomicWriteFs } from './atomicWrite';

let dir: string;
let target: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'uml-atomic-'));
  target = path.join(dir, 'project.uml.json');
  await fs.writeFile(target, 'ORIGINAL');
});

afterEach(async () => {
  await fs.chmod(dir, 0o700).catch(() => {});
  await fs.rm(dir, { recursive: true, force: true });
});

const leftovers = async () => (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));
const errno = (code: string) => Object.assign(new Error(code), { code });

/** Real file system calls, with some replaced. */
function faultyFs(overrides: Partial<AtomicWriteFs>): AtomicWriteFs {
  return { open: fs.open, stat: fs.stat, rename: fs.rename, rm: fs.rm, ...overrides };
}

/** Opens real files but swaps methods on the temporary file's handle. */
function faultyHandle(change: (handle: fs.FileHandle) => Partial<fs.FileHandle>): AtomicWriteFs['open'] {
  return (async (file: string, flags?: string, mode?: number) => {
    const handle = await fs.open(file, flags, mode);
    return flags === 'wx' ? Object.assign(handle, change(handle)) : handle;
  }) as AtomicWriteFs['open'];
}

async function expectOriginalKept(): Promise<void> {
  expect(await fs.readFile(target, 'utf8')).toBe('ORIGINAL');
  expect(await leftovers()).toEqual([]);
}

describe('A06.03 atomic replacement', () => {
  it('replaces the contents and leaves no temporary file', async () => {
    await atomicWrite(target, 'NEW');
    expect(await fs.readFile(target, 'utf8')).toBe('NEW');
    expect(await leftovers()).toEqual([]);
  });

  it('creates a file that did not exist', async () => {
    const fresh = path.join(dir, 'fresh.uml.json');
    await atomicWrite(fresh, Buffer.from('DATA'));
    expect(await fs.readFile(fresh, 'utf8')).toBe('DATA');
  });

  it.skipIf(process.platform === 'win32')('keeps the permission bits of the replaced file', async () => {
    await fs.chmod(target, 0o600);
    await atomicWrite(target, 'NEW');
    expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('flushes the file before the rename and the directory after it', async () => {
    const calls: string[] = [];
    const open = (async (file: string, flags?: string, mode?: number) => {
      const handle = await fs.open(file, flags, mode);
      const sync = handle.sync.bind(handle);
      return Object.assign(handle, { sync: async () => { calls.push(`sync ${file === dir ? 'dir' : 'file'}`); await sync(); } });
    }) as AtomicWriteFs['open'];
    const rename: AtomicWriteFs['rename'] = async (from, to) => { calls.push('rename'); await fs.rename(from, to); };
    await atomicWrite(target, 'NEW', { fs: faultyFs({ open, rename }), platform: 'linux' });
    expect(calls).toEqual(['sync file', 'rename', 'sync dir']);
  });
});

describe('A06.03 failures preserve the original', () => {
  it('permission denied creating the temporary file', async () => {
    const open = (async () => { throw errno('EACCES'); }) as unknown as AtomicWriteFs['open'];
    await expect(atomicWrite(target, 'NEW', { fs: faultyFs({ open }) })).rejects.toMatchObject({ code: 'EACCES' });
    await expectOriginalKept();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a read-only directory on the real file system', async () => {
    await fs.chmod(dir, 0o500);
    await expect(atomicWrite(target, 'NEW')).rejects.toMatchObject({ code: 'EACCES' });
    await fs.chmod(dir, 0o700);
    await expectOriginalKept();
  });

  it('disk full after part of the data was written', async () => {
    const open = faultyHandle((handle) => ({
      writeFile: (async (data: string | Uint8Array) => {
        await handle.write(String(data).slice(0, 2));
        throw errno('ENOSPC');
      }) as fs.FileHandle['writeFile'],
    }));
    await expect(atomicWrite(target, 'NEW CONTENT', { fs: faultyFs({ open }) })).rejects.toMatchObject({ code: 'ENOSPC' });
    await expectOriginalKept();
  });

  it('the flush fails (interrupted write)', async () => {
    const open = faultyHandle(() => ({ sync: async () => { throw errno('EIO'); } }));
    await expect(atomicWrite(target, 'NEW', { fs: faultyFs({ open }) })).rejects.toMatchObject({ code: 'EIO' });
    await expectOriginalKept();
  });

  it('the rename fails', async () => {
    const rename = async () => { throw errno('EXDEV'); };
    await expect(atomicWrite(target, 'NEW', { fs: faultyFs({ rename }) })).rejects.toMatchObject({ code: 'EXDEV' });
    await expectOriginalKept();
  });

  it('a write killed mid-way leaves the original and does not block the next save', async () => {
    // What a crash leaves behind: a partial temporary file, never renamed.
    await fs.writeFile(`${target}.00000000-0000-4000-8000-000000000000.tmp`, 'PART');
    expect(await fs.readFile(target, 'utf8')).toBe('ORIGINAL');
    await atomicWrite(target, 'NEW');
    expect(await fs.readFile(target, 'utf8')).toBe('NEW');
  });
});

describe('A06.03 Windows rename retries', () => {
  it('retries a briefly locked target, then succeeds', async () => {
    let failures = 2;
    const rename: AtomicWriteFs['rename'] = async (from, to) => {
      if (failures-- > 0) throw errno('EPERM');
      await fs.rename(from, to);
    };
    await atomicWrite(target, 'NEW', { fs: faultyFs({ rename }), platform: 'win32', renameRetryDelays: [0, 0, 0] });
    expect(await fs.readFile(target, 'utf8')).toBe('NEW');
  });

  it('gives up after the retries and keeps the original', async () => {
    let attempts = 0;
    const rename = async () => { attempts++; throw errno('EBUSY'); };
    await expect(atomicWrite(target, 'NEW', { fs: faultyFs({ rename }), platform: 'win32', renameRetryDelays: [0, 0] }))
      .rejects.toMatchObject({ code: 'EBUSY' });
    expect(attempts).toBe(3);
    await expectOriginalKept();
  });

  it('does not retry on other platforms', async () => {
    let attempts = 0;
    const rename = async () => { attempts++; throw errno('EPERM'); };
    await expect(atomicWrite(target, 'NEW', { fs: faultyFs({ rename }), platform: 'darwin' })).rejects.toMatchObject({ code: 'EPERM' });
    expect(attempts).toBe(1);
    await expectOriginalKept();
  });
});
