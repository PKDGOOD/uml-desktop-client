import { describe, expect, it } from 'vitest';
import { HistoryStore, projectKey } from './historyStore';
import { memoryHistoryBackend, localStorageHistoryBackend } from './historyBackend';
import { fakeStorage } from './testStorage';

function clock(start = Date.UTC(2026, 11, 1)) {
  let time = start;
  return () => new Date(time += 1000);
}

const PROJECT = '7f1c2a9e-0d1b-4c5e-9a43-2b8f0e6d1a11';

describe('HistoryStore (A08.01)', () => {
  it('writes, lists, reads and deletes records keyed by project ID, and survives a restart', async () => {
    const backend = memoryHistoryBackend();
    const store = new HistoryStore(backend, { now: clock() });
    const first = await store.put(PROJECT, { kind: 'manual', description: 'Before refactor', projectName: 'Orders', content: '{"a":1}' });
    const second = await store.put(PROJECT, { kind: 'checkpoint', projectName: 'Orders', content: '{"a":2}', revision: 7 });

    // A new store over the same storage is what the app sees after a restart.
    const reopened = new HistoryStore(backend);
    const listing = await reopened.list(PROJECT);
    expect(listing.records.map((record) => record.id)).toEqual([second.id, first.id]);
    expect(listing.records[0]).toMatchObject({ kind: 'checkpoint', revision: 7, projectName: 'Orders' });
    expect(listing.records[1]).toMatchObject({ kind: 'manual', description: 'Before refactor' });
    expect(await reopened.read(PROJECT, first.id)).toBe('{"a":1}');

    await reopened.remove(PROJECT, first.id);
    expect((await new HistoryStore(backend).list(PROJECT)).records.map((record) => record.id)).toEqual([second.id]);
    expect([...backend.entries.keys()].some((key) => key.includes(first.id))).toBe(false);
    await expect(reopened.read(PROJECT, first.id)).rejects.toThrow(/not found/);
  });

  it('keeps projects apart and hashes IDs that are not file-name safe', async () => {
    const backend = memoryHistoryBackend();
    const store = new HistoryStore(backend);
    await store.put('project-a', { kind: 'manual', projectName: 'A', content: 'a' });
    await store.put('../x y', { kind: 'manual', projectName: 'B', content: 'b' });
    expect((await store.list('project-a')).records).toHaveLength(1);
    expect((await store.list('../x y')).records).toHaveLength(1);
    expect((await store.list('project-c')).records).toEqual([]);
    expect(await projectKey('../x y')).toMatch(/^h-[0-9a-f]{48}$/);
    expect([...backend.entries.keys()].every((key) => !key.includes('..'))).toBe(true);
  });

  it('records the stored size and a checksum of the content', async () => {
    const backend = memoryHistoryBackend();
    const store = new HistoryStore(backend);
    const record = await store.put(PROJECT, { kind: 'manual', projectName: '주문', content: '{"name":"주문"}' });
    expect(record.sha256).toMatch(/^[0-9a-f]{64}$/);
    const entry = (await backend.list(`${PROJECT}/${record.id}`))[0];
    expect(record.bytes).toBe(entry.bytes);
    expect((await store.usage()).totalBytes).toBe((await backend.list()).reduce((sum, item) => sum + item.bytes, 0));
  });

  it('serializes concurrent writes so no index update is lost', async () => {
    const store = new HistoryStore(memoryHistoryBackend());
    await Promise.all(Array.from({ length: 10 }, (_, index) => store.put(PROJECT, { kind: 'manual', projectName: 'P', content: String(index) })));
    expect((await store.list(PROJECT)).records).toHaveLength(10);
  });

  it('works the same over browser localStorage', async () => {
    const storage = fakeStorage();
    const store = new HistoryStore(localStorageHistoryBackend(storage));
    const record = await store.put(PROJECT, { kind: 'manual', projectName: 'P', content: 'text' });
    expect(await new HistoryStore(localStorageHistoryBackend(storage)).read(PROJECT, record.id)).toBe('text');
    expect([...storage.values.keys()].every((key) => key.startsWith('uml-studio:history:'))).toBe(true);
  });
});
