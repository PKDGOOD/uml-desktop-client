import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DocumentHandles, HANDLE_PATTERN } from './documentHandles';
import { DocumentService, type DocumentDialogs } from './documentService';
import { IpcRefusal } from './ipcPolicy';
import { IPC_LIMITS } from './ipcLimits';

const WINDOW = 1;
const OTHER_WINDOW = 2;

let dir: string;
let answer: string | null;
let remembered: string[];
let service: DocumentService;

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
    await service.save(WINDOW, opened!.handle, 'new');
    expect(await fs.readFile(file, 'utf8')).toBe('new');
    await expect(fs.access(answer)).rejects.toThrow();
  });

  it('save-as writes the chosen file and issues a handle for later saves', async () => {
    answer = path.join(dir, 'new.uml.json');
    const saved = await service.saveAs(WINDOW, 'new', 'first');
    expect(saved?.name).toBe('new.uml.json');
    await service.save(WINDOW, saved!.handle, 'second');
    expect(await fs.readFile(answer, 'utf8')).toBe('second');
  });

  it('returns null and issues nothing when a dialog is cancelled', async () => {
    expect(await service.open(WINDOW)).toBeNull();
    expect(await service.saveAs(WINDOW, 'x', 'data')).toBeNull();
    expect(service.handles.size).toBe(0);
  });

  it('refuses a fabricated handle', async () => {
    await expect(service.save(WINDOW, '00000000-0000-4000-8000-000000000000', 'x')).rejects.toBeInstanceOf(IpcRefusal);
  });

  it('refuses another window\'s handle and leaves the file alone', async () => {
    const file = path.join(dir, 'order.uml.json');
    await fs.writeFile(file, 'old');
    answer = file;
    const opened = await service.open(WINDOW);
    await expect(service.save(OTHER_WINDOW, opened!.handle, 'stolen')).rejects.toBeInstanceOf(IpcRefusal);
    service.release(OTHER_WINDOW, opened!.handle);
    await service.save(WINDOW, opened!.handle, 'mine');
    expect(await fs.readFile(file, 'utf8')).toBe('mine');
  });

  it('refuses a released handle and handles from before a reload', async () => {
    answer = path.join(dir, 'a.uml.json');
    const first = await service.saveAs(WINDOW, 'a', 'x');
    service.release(WINDOW, first!.handle);
    await expect(service.save(WINDOW, first!.handle, 'y')).rejects.toBeInstanceOf(IpcRefusal);

    const second = await service.saveAs(WINDOW, 'a', 'x');
    const other = await service.saveAs(OTHER_WINDOW, 'a', 'x');
    service.forget(WINDOW);
    await expect(service.save(WINDOW, second!.handle, 'y')).rejects.toBeInstanceOf(IpcRefusal);
    await service.save(OTHER_WINDOW, other!.handle, 'z');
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
