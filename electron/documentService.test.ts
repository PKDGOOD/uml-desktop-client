import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentHandles, HANDLE_PATTERN } from './documentHandles';
import { DocumentService, type DocumentDialogs } from './documentService';
import { IpcRefusal } from './ipcPolicy';
import { IPC_LIMITS } from './ipcLimits';
import { readWithFingerprint } from './fileFingerprint';

/** A plain (non-atomic) writer that reports what it wrote, for queue tests. */
async function plainWrite(file: string, data: string) {
  await fs.writeFile(file, data);
  return (await readWithFingerprint(file, IPC_LIMITS.projectBytes))!.fingerprint;
}

const WINDOW = 1;
const OTHER_WINDOW = 2;

let dir: string;
let answer: string | null;
let remembered: string[];
let service: DocumentService;
let sequence = 0;
/** A new save ticket; sequences only increase. */
const t = (revision = 0) => ({ sequence: ++sequence, revision });

const dialogs: DocumentDialogs = {
  chooseOpen: async () => answer,
  chooseSave: async () => answer,
};

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'uml-docs-'));
  answer = null;
  remembered = [];
  service = new DocumentService(dialogs, new DocumentHandles(), (file) => remembered.push(file));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('A06.02 dialog-approved document handles', () => {
  it('opens the chosen file and returns a handle and a name, not the path', async () => {
    const file = path.join(dir, 'order.uml.json');
    await fs.writeFile(file, '{"a":1}');
    answer = file;
    const opened = await service.open(WINDOW);
    expect(opened).toMatchObject({ name: 'order.uml.json', content: '{"a":1}' });
    expect(opened!.handle).toMatch(HANDLE_PATTERN);
    expect(JSON.stringify(opened)).not.toContain(dir);
    expect(remembered).toEqual([file]);
  });

  it('saves through the handle to the approved file only', async () => {
    const file = path.join(dir, 'order.uml.json');
    await fs.writeFile(file, 'old');
    answer = file;
    const opened = await service.open(WINDOW);
    answer = path.join(dir, 'elsewhere.uml.json');
    await service.save(WINDOW, opened!.handle, 'new', t());
    expect(await fs.readFile(file, 'utf8')).toBe('new');
    await expect(fs.access(answer)).rejects.toThrow();
  });

  it('save-as writes the chosen file and issues a handle for later saves', async () => {
    answer = path.join(dir, 'new.uml.json');
    const saved = await service.saveAs(WINDOW, 'new', 'first', t());
    expect(saved?.name).toBe('new.uml.json');
    await service.save(WINDOW, saved!.handle, 'second', t());
    expect(await fs.readFile(answer, 'utf8')).toBe('second');
  });

  it('returns null and issues nothing when a dialog is cancelled', async () => {
    expect(await service.open(WINDOW)).toBeNull();
    expect(await service.saveAs(WINDOW, 'x', 'data', t())).toBeNull();
    expect(service.handles.size).toBe(0);
  });

  it('refuses a fabricated handle', async () => {
    await expect(service.save(WINDOW, '00000000-0000-4000-8000-000000000000', 'x', t())).rejects.toBeInstanceOf(IpcRefusal);
  });

  it('refuses another window\'s handle and leaves the file alone', async () => {
    const file = path.join(dir, 'order.uml.json');
    await fs.writeFile(file, 'old');
    answer = file;
    const opened = await service.open(WINDOW);
    await expect(service.save(OTHER_WINDOW, opened!.handle, 'stolen', t())).rejects.toBeInstanceOf(IpcRefusal);
    service.release(OTHER_WINDOW, opened!.handle);
    await service.save(WINDOW, opened!.handle, 'mine', t());
    expect(await fs.readFile(file, 'utf8')).toBe('mine');
  });

  it('refuses a released handle and handles from before a reload', async () => {
    answer = path.join(dir, 'a.uml.json');
    const first = await service.saveAs(WINDOW, 'a', 'x', t());
    service.release(WINDOW, first!.handle);
    await expect(service.save(WINDOW, first!.handle, 'y', t())).rejects.toBeInstanceOf(IpcRefusal);

    const second = await service.saveAs(WINDOW, 'a', 'x', t());
    const other = await service.saveAs(OTHER_WINDOW, 'a', 'x', t());
    service.forget(WINDOW);
    await expect(service.save(WINDOW, second!.handle, 'y', t())).rejects.toBeInstanceOf(IpcRefusal);
    await service.save(OTHER_WINDOW, other!.handle, 'z', t());
    expect(await fs.readFile(answer, 'utf8')).toBe('z');
  });

  it('refuses an oversized file before reading it and issues no handle', async () => {
    const file = path.join(dir, 'big.uml.json');
    const handle = await fs.open(file, 'w');
    await handle.truncate(IPC_LIMITS.projectBytes + 1);
    await handle.close();
    answer = file;
    await expect(service.open(WINDOW)).rejects.toThrow(/larger than 16 MiB/);
    expect(service.handles.size).toBe(0);
  });
});

describe('A06.04 serialized saves with acknowledged revisions', () => {
  /** A writer whose writes finish only when the test says so. */
  function gatedWriter() {
    const started: string[] = [];
    const gates: Array<{ data: string; open: () => void; fail: (error: Error) => void }> = [];
    const write = async (file: string, data: string) => {
      started.push(data);
      await new Promise<void>((resolve, reject) => gates.push({ data, open: resolve, fail: reject }));
      return plainWrite(file, data);
    };
    /** Waits until write `index` has started, then returns its gate. */
    const gate = async (index: number) => {
      await vi.waitFor(() => expect(gates.length).toBeGreaterThan(index));
      return gates[index];
    };
    return { write, started, gates, gate };
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  async function openWith(write: typeof plainWrite) {
    const file = path.join(dir, 'order.uml.json');
    await fs.writeFile(file, 'v0');
    const gated = new DocumentService(dialogs, new DocumentHandles(), () => {}, write);
    answer = file;
    const opened = await gated.open(WINDOW);
    return { file, gated, handle: opened!.handle };
  }

  it('acknowledges the exact ticket that was written', async () => {
    answer = path.join(dir, 'a.uml.json');
    const saved = await service.saveAs(WINDOW, 'a', 'one', { sequence: 10, revision: 4 });
    expect(saved?.saved).toEqual({ status: 'saved', sequence: 10, revision: 4 });
    expect(await service.save(WINDOW, saved!.handle, 'two', { sequence: 11, revision: 7 }))
      .toEqual({ status: 'saved', sequence: 11, revision: 7 });
  });

  it('a newer save waits for the running one, so the newer data is the file', async () => {
    const writer = gatedWriter();
    const { file, gated, handle } = await openWith(writer.write);
    const first = gated.save(WINDOW, handle, 'v1', { sequence: 1, revision: 1 });
    const running = await writer.gate(0);
    const second = gated.save(WINDOW, handle, 'v2', { sequence: 2, revision: 2 });
    await tick();
    expect(writer.started).toEqual(['v1']);
    running.open();
    expect(await first).toMatchObject({ status: 'saved', revision: 1 });
    const next = await writer.gate(1);
    expect(writer.started).toEqual(['v1', 'v2']);
    next.open();
    expect(await second).toMatchObject({ status: 'saved', revision: 2 });
    expect(await fs.readFile(file, 'utf8')).toBe('v2');
  });

  it('a queued older save is skipped when a newer one is requested', async () => {
    const writer = gatedWriter();
    const { file, gated, handle } = await openWith(writer.write);
    const first = gated.save(WINDOW, handle, 'v1', { sequence: 1, revision: 1 });
    const running = await writer.gate(0);
    const second = gated.save(WINDOW, handle, 'v2', { sequence: 2, revision: 2 });
    const third = gated.save(WINDOW, handle, 'v3', { sequence: 3, revision: 3 });
    running.open();
    await first;
    expect(await second).toEqual({ status: 'superseded', newerSequence: 3, sequence: 2, revision: 2 });
    (await writer.gate(1)).open();
    expect(await third).toMatchObject({ status: 'saved', sequence: 3 });
    expect(writer.started).toEqual(['v1', 'v3']);
    expect(await fs.readFile(file, 'utf8')).toBe('v3');
  });

  it('a delayed older request arriving after a newer one never overwrites it', async () => {
    const { file, gated, handle } = await openWith(plainWrite);
    await gated.save(WINDOW, handle, 'new', { sequence: 5, revision: 9 });
    expect(await gated.save(WINDOW, handle, 'old', { sequence: 4, revision: 8 }))
      .toEqual({ status: 'superseded', newerSequence: 5, sequence: 4, revision: 8 });
    expect(await gated.save(WINDOW, handle, 'same', { sequence: 5, revision: 9 }))
      .toMatchObject({ status: 'superseded' });
    expect(await fs.readFile(file, 'utf8')).toBe('new');
  });

  it('a queued save is refused if its handle is revoked while it waits', async () => {
    const writer = gatedWriter();
    const { file, gated, handle } = await openWith(writer.write);
    const first = gated.save(WINDOW, handle, 'v1', { sequence: 1, revision: 1 });
    const running = await writer.gate(0);
    const second = gated.save(WINDOW, handle, 'v2', { sequence: 2, revision: 2 });
    gated.forget(WINDOW);
    running.open();
    await first;
    await expect(second).rejects.toBeInstanceOf(IpcRefusal);
    expect(writer.started).toEqual(['v1']);
    expect(await fs.readFile(file, 'utf8')).toBe('v1');
  });

  it('a save revoked before its queued turn writes nothing', async () => {
    const { file, gated, handle } = await openWith(plainWrite);
    const pending = gated.save(WINDOW, handle, 'late', { sequence: 1, revision: 1 });
    gated.release(WINDOW, handle);
    await expect(pending).rejects.toBeInstanceOf(IpcRefusal);
    expect(await fs.readFile(file, 'utf8')).toBe('v0');
  });

  it('a failed write is reported and does not block the next one', async () => {
    const writer = gatedWriter();
    const { file, gated, handle } = await openWith(writer.write);
    const first = gated.save(WINDOW, handle, 'v1', { sequence: 1, revision: 1 });
    const running = await writer.gate(0);
    const second = gated.save(WINDOW, handle, 'v2', { sequence: 2, revision: 2 });
    running.fail(new Error('ENOSPC'));
    await expect(first).rejects.toThrow('ENOSPC');
    (await writer.gate(1)).open();
    expect(await second).toMatchObject({ status: 'saved', sequence: 2 });
    expect(await fs.readFile(file, 'utf8')).toBe('v2');
  });
});

describe('A06.05 external changes are conflicts, not overwrites', () => {
  async function openDocument(owner = WINDOW) {
    const file = path.join(dir, 'order.uml.json');
    await fs.writeFile(file, 'ours').catch(() => {});
    answer = file;
    const opened = await service.open(owner);
    return { file, handle: opened!.handle };
  }

  it('an edit in place by another program', async () => {
    const { file, handle } = await openDocument();
    await fs.writeFile(file, 'theirs');
    expect(await service.save(WINDOW, handle, 'mine', t(1))).toMatchObject({ status: 'conflict', change: 'modified', revision: 1 });
    expect(await fs.readFile(file, 'utf8')).toBe('theirs');
  });

  it('deletion', async () => {
    const { file, handle } = await openDocument();
    await fs.rm(file);
    expect(await service.save(WINDOW, handle, 'mine', t())).toMatchObject({ status: 'conflict', change: 'deleted' });
    await expect(fs.access(file)).rejects.toThrow();
  });

  it('replacement by another file, even with the same bytes', async () => {
    const { file, handle } = await openDocument();
    const other = path.join(dir, 'other.tmp');
    await fs.writeFile(other, 'ours');
    await fs.rm(file);
    await fs.rename(other, file);
    const outcome = await service.save(WINDOW, handle, 'mine', t());
    // File systems without inode numbers can only see a content change.
    if (outcome.status === 'conflict') expect(outcome.change).toBe('replaced');
    else expect((await fs.stat(file, { bigint: true })).ino).toBe(0n);
  });

  it('own successful writes refresh the fingerprint, so consecutive saves succeed', async () => {
    const { file, handle } = await openDocument();
    for (const data of ['one', 'two', 'three']) {
      expect(await service.save(WINDOW, handle, data, t())).toMatchObject({ status: 'saved' });
    }
    expect(await fs.readFile(file, 'utf8')).toBe('three');
    await fs.writeFile(file, 'theirs');
    expect(await service.save(WINDOW, handle, 'four', t())).toMatchObject({ status: 'conflict', change: 'modified' });
  });

  it('a file created by Save As is protected the same way', async () => {
    answer = path.join(dir, 'new.uml.json');
    const saved = await service.saveAs(WINDOW, 'new', 'ours', t());
    expect(await service.save(WINDOW, saved!.handle, 'again', t())).toMatchObject({ status: 'saved' });
    await fs.writeFile(answer, 'theirs');
    expect(await service.save(WINDOW, saved!.handle, 'mine', t())).toMatchObject({ status: 'conflict' });
  });

  it('a changed modification time alone is not a conflict', async () => {
    const { file, handle } = await openDocument();
    await fs.utimes(file, new Date(2000, 0, 1), new Date(2000, 0, 1));
    expect(await service.save(WINDOW, handle, 'mine', t())).toMatchObject({ status: 'saved' });
  });

  it('a save from another window is an external change for this one', async () => {
    const { file, handle } = await openDocument(WINDOW);
    const second = await service.open(OTHER_WINDOW);
    expect(await service.save(OTHER_WINDOW, second!.handle, 'from B', t())).toMatchObject({ status: 'saved' });
    expect(await service.save(WINDOW, handle, 'from A', t())).toMatchObject({ status: 'conflict' });
    expect(await fs.readFile(file, 'utf8')).toBe('from B');
  });

  it('a conflicted save does not count as written: the next save still conflicts', async () => {
    const { file, handle } = await openDocument();
    await fs.writeFile(file, 'theirs');
    await service.save(WINDOW, handle, 'mine', t());
    expect(await service.save(WINDOW, handle, 'mine again', t())).toMatchObject({ status: 'conflict' });
  });
});
