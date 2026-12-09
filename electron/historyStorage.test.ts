import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HistoryFileStorage, SessionLeases, registerHistoryHandlers } from './historyStorage';
import { HistoryStore } from '../src/engine/history/historyStore';
import { byteLength, type HistoryBackend } from '../src/engine/history/historyBackend';
import type { CallerEvent, CallerPolicy, IpcRegistrar } from './ipcPolicy';

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'uml-history-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

const asBackend = (storage: HistoryFileStorage): HistoryBackend => ({
  location: 'device',
  read: (key) => storage.read(key),
  write: (key, content) => storage.write(key, content),
  remove: (key) => storage.remove(key),
  move: (from, to) => storage.move(from, to),
  list: (prefix) => storage.list(prefix),
  measure: byteLength,
});

describe('HistoryFileStorage (A08.01)', () => {
  it('keeps records and the index on disk across a restart', async () => {
    const store = new HistoryStore(asBackend(new HistoryFileStorage(root)));
    const record = await store.put('project-1', { kind: 'manual', description: 'Note', projectName: 'P', content: '{"x":1}' });
    const restarted = new HistoryStore(asBackend(new HistoryFileStorage(root)));
    expect((await restarted.list('project-1')).records).toEqual([record]);
    expect(await restarted.read('project-1', record.id)).toBe('{"x":1}');
    await restarted.remove('project-1', record.id);
    await expect(fs.stat(path.join(root, 'project-1', `${record.id}.json`))).rejects.toThrow();
    expect((await new HistoryStore(asBackend(new HistoryFileStorage(root))).list('project-1')).records).toEqual([]);
  });

  it('lists entries with their sizes and ignores temporary files', async () => {
    const storage = new HistoryFileStorage(root);
    await storage.write('p/a.json', 'abc');
    await storage.write('p/quarantine/b.json', 'de');
    await fs.writeFile(path.join(root, 'p', '.a.json.123.tmp'), 'partial');
    // The name atomicWrite gives its temporary file.
    await fs.writeFile(path.join(root, 'p', 'a.json.0f8e2c1a-4b6d-4e2f-9a7c-3d5b1e0f2a44.tmp'), 'partial');
    expect(await storage.list()).toEqual([{ key: 'p/a.json', bytes: 3 }, { key: 'p/quarantine/b.json', bytes: 2 }]);
    expect(await storage.list('p/q')).toEqual([{ key: 'p/quarantine/b.json', bytes: 2 }]);
    expect(await new HistoryFileStorage(path.join(root, 'missing')).list()).toEqual([]);
  });

  it('moves an entry without changing its bytes and reads a missing one as null', async () => {
    const storage = new HistoryFileStorage(root);
    await storage.write('p/a.json', '\u0000broken{');
    await storage.move('p/a.json', 'p/quarantine/a.json');
    expect(await storage.read('p/a.json')).toBeNull();
    expect(await storage.read('p/quarantine/a.json')).toBe('\u0000broken{');
  });

  it('refuses keys that could leave the history folder', async () => {
    const storage = new HistoryFileStorage(root);
    for (const key of ['../escape.json', 'p/../../x.json', '/abs/x.json', 'p\\x.json', 'p/a/b/c.json', 'p/..json']) {
      await expect(storage.write(key, 'x')).rejects.toThrow(/Invalid history key/);
    }
  });

  it('registers checked IPC channels', async () => {
    const handlers = new Map<string, (event: CallerEvent, ...args: unknown[]) => unknown>();
    const ipc: IpcRegistrar = { handle: (channel, listener) => { handlers.set(channel, listener); } };
    const policy: CallerPolicy = { isAppWindow: () => true, isAppUrl: () => true };
    registerHistoryHandlers(policy, new HistoryFileStorage(root), ipc);
    expect([...handlers.keys()].sort()).toEqual(['ipc:history-list', 'ipc:history-move', 'ipc:history-read', 'ipc:history-remove', 'ipc:history-session', 'ipc:history-write']);
    const frame = { url: 'app://index.html', processId: 1, routingId: 1 };
    const event: CallerEvent = { sender: { id: 1, mainFrame: frame }, senderFrame: frame };
    await handlers.get('ipc:history-write')!(event, 'p/a.json', 'hello');
    expect(await handlers.get('ipc:history-read')!(event, 'p/a.json')).toBe('hello');
    expect(() => handlers.get('ipc:history-read')!(event, '../a.json')).toThrow(/Refused/);
    const outsider: CallerEvent = { sender: { id: 2, mainFrame: frame }, senderFrame: { ...frame, routingId: 9 } };
    expect(() => handlers.get('ipc:history-read')!(outsider, 'p/a.json')).toThrow(/Refused/);
  });
});

describe('session markers of app windows (A08.05)', () => {
  function setup() {
    const storage = new HistoryFileStorage(root);
    const leases = new SessionLeases(storage);
    const handlers = new Map<string, (event: CallerEvent, ...args: unknown[]) => unknown>();
    const ipc: IpcRegistrar = { handle: (channel, listener) => { handlers.set(channel, listener); } };
    registerHistoryHandlers({ isAppWindow: () => true, isAppUrl: () => true }, storage, ipc, leases);
    const frame = { url: 'app://index.html', processId: 1, routingId: 1 };
    const event: CallerEvent = { sender: { id: 7, mainFrame: frame }, senderFrame: frame };
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args);
    return { storage, leases, call };
  }

  it('removes the marker when the user discards the work, and refuses a late write', async () => {
    const { storage, leases, call } = setup();
    await call('ipc:history-session', 's-one');
    await call('ipc:history-write', '_sessions/s-one.json', '{}');
    await leases.discard(7);
    expect(await storage.read('_sessions/s-one.json')).toBeNull();
    await call('ipc:history-write', '_sessions/s-one.json', '{"late":true}');
    expect(await storage.read('_sessions/s-one.json')).toBeNull();
    await expect(Promise.resolve().then(() => call('ipc:history-session', 's-one'))).rejects.toThrow(/ended/);
  });

  it('keeps the marker of any other exit, so a crash or kill can be recovered', async () => {
    const { storage, leases, call } = setup();
    await call('ipc:history-session', 's-crash');
    await call('ipc:history-write', '_sessions/s-crash.json', '{}');
    await leases.discard(8);
    expect(await storage.read('_sessions/s-crash.json')).toBe('{}');
  });

  it('a discard waits for a marker write already in flight and removes what it wrote', async () => {
    const storage = new HistoryFileStorage(root);
    const leases = new SessionLeases(storage);
    leases.claim(7, 's-race');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const inFlight = leases.write('_sessions/s-race.json', async () => { await gate; await storage.write('_sessions/s-race.json', '{}'); });
    const discarded = leases.discard(7);
    release();
    await Promise.all([inFlight, discarded]);
    expect(await storage.read('_sessions/s-race.json')).toBeNull();
  });

  it('refuses session IDs that are not file-name safe', () => {
    const { call } = setup();
    expect(() => call('ipc:history-session', '../x')).toThrow(/Refused/);
  });
});
