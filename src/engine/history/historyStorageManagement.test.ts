import { describe, expect, it } from 'vitest';
import { HistoryStore, HistoryQuotaError, projectKey, sessionMarkerKey, type SessionMarker } from './historyStore';
import { memoryHistoryBackend } from './historyBackend';
import { findInterruptedSessions } from './interruptedSessions';
import { deletionConsequence, protectionOf } from '../../components/project/HistoryDialog';

function marker(sessionId: string, projectId: string, recordId: string, at: string, unsaved = true): SessionMarker {
  return {
    format: 'uml-studio-session', version: 1, sessionId, startedAt: at, updatedAt: at,
    project: { projectId, projectName: 'Shop', unsaved, checkpoint: { recordId, at } },
  };
}

async function populated() {
  const entries = new Map<string, string>();
  let tick = 0;
  const store = new HistoryStore(memoryHistoryBackend(entries), { now: () => new Date(Date.UTC(2026, 11, 9, 0, 0, tick++)) });
  const manual = await store.put('shop', { kind: 'manual', projectName: 'Shop', content: 'm'.repeat(100) });
  const oldCheckpoint = await store.put('shop', { kind: 'checkpoint', projectName: 'Shop', content: 'a'.repeat(200) });
  const latest = await store.put('shop', { kind: 'checkpoint', projectName: 'Shop', content: 'b'.repeat(300) });
  const automatic = await store.put('shop', { kind: 'pre-delete', projectName: 'Shop', content: 'c'.repeat(400) });
  const other = await store.put('other', { kind: 'pre-restore', projectName: 'Other', content: 'd'.repeat(50) });
  // An interrupted session left work in the older checkpoint; this window is session "mine".
  await store.writeSession(marker('s-crashed', 'shop', oldCheckpoint.id, oldCheckpoint.createdAt));
  await store.writeSession(marker('mine', 'shop', latest.id, latest.createdAt));
  return { entries, store, manual, oldCheckpoint, latest, automatic, other };
}

describe('history usage and explicit deletion (A08.08)', () => {
  it('reports storage per project with protected bytes, damage and interrupted work', async () => {
    const { store, entries } = await populated();
    const key = await projectKey('shop');
    entries.set(`${key}/quarantine/123-bad.json`, 'xx');
    const summary = await store.storageSummary('mine');
    const used = [...entries.values()].reduce((sum, value) => sum + new TextEncoder().encode(value).length, 0);
    expect(summary.usedBytes).toBe(used);
    expect(summary.limitBytes).toBe(500 * 1024 * 1024);
    const shop = summary.projects.find((project) => project.projectId === 'shop')!;
    const size = (id: string) => new TextEncoder().encode(entries.get(`${key}/${id}.json`)!).length;
    const listing = await store.list('shop');
    const byKind = (kind: string) => listing.records.filter((record) => record.kind === kind);
    expect(shop).toMatchObject({ projectName: 'Shop', records: 4, quarantined: 1, quarantinedBytes: 2, recoveries: 1, readable: true });
    // Manual, the latest checkpoint and the pinned older checkpoint; not the automatic snapshot.
    expect(shop.protectedBytes).toBe(size(byKind('manual')[0].id) + byKind('checkpoint').reduce((sum, record) => sum + size(record.id), 0));
    expect(summary.projects.find((project) => project.projectId === 'other')).toMatchObject({ records: 1, protectedBytes: 0, recoveries: 0 });
  });

  it('labels why a record is protected and what deleting it costs', async () => {
    const { store, manual, oldCheckpoint, latest, automatic } = await populated();
    const listing = await store.list('shop');
    const find = (id: string) => listing.records.find((record) => record.id === id)!;
    expect(protectionOf(find(manual.id), listing, 'mine')).toBe('manual');
    expect(protectionOf(find(latest.id), listing, 'mine')).toBe('latest');
    expect(protectionOf(find(oldCheckpoint.id), listing, 'mine')).toBe('interrupted');
    expect(protectionOf(find(automatic.id), listing, 'mine')).toBeNull();
    expect(deletionConsequence(find(oldCheckpoint.id), 'interrupted', true)).toMatch(/removes that recovery offer/);
    expect(deletionConsequence(find(latest.id), 'latest', true)).toMatch(/a crash cannot be recovered/);
    expect(deletionConsequence(find(automatic.id), null, true)).toMatch(/automatic protection/);
  });

  it('deleting interrupted work also withdraws its recovery offer, but keeps this session’s marker', async () => {
    const { store, oldCheckpoint, latest, entries } = await populated();
    await store.remove('shop', oldCheckpoint.id);
    await store.releasePins('shop', oldCheckpoint.id, 'mine');
    expect((await findInterruptedSessions(store, { currentSessionId: 'mine' })).sessions).toEqual([]);
    expect(entries.has(sessionMarkerKey('mine'))).toBe(true);
    await store.releasePins('shop', latest.id, 'mine');
    expect(entries.has(sessionMarkerKey('mine'))).toBe(true);
  });

  it('pinned protection never disappears automatically, even when retention needs room', async () => {
    const { store, oldCheckpoint } = await populated();
    const tight = new HistoryStore(store.backend, { retention: { totalBytes: (await store.storageSummary()).usedBytes + 1500 } });
    for (let index = 0; index < 3; index++) await tight.put('shop', { kind: 'checkpoint', projectName: 'Shop', content: `e${index}`.repeat(100) });
    await expect(tight.put('shop', { kind: 'pre-delete', projectName: 'Shop', content: 'f'.repeat(20_000) })).rejects.toBeInstanceOf(HistoryQuotaError);
    expect((await tight.list('shop')).records.some((record) => record.id === oldCheckpoint.id)).toBe(true);
  });

  it('deletes damaged items only when asked, and nothing else', async () => {
    const { store, entries } = await populated();
    const key = await projectKey('shop');
    entries.set(`${key}/quarantine/1-a.json`, 'x');
    entries.set(`${key}/quarantine/2-b.json`, 'y');
    const before = (await store.list('shop')).records;
    expect(await store.removeQuarantined(key)).toBe(2);
    expect((await store.list('shop')).quarantined).toEqual([]);
    expect((await store.list('shop')).records).toEqual(before);
  });

  it('deletes all of one project’s history and the recovery offers for it, leaving other projects', async () => {
    const { store, entries } = await populated();
    const key = await projectKey('shop');
    await store.removeProjectHistory(key, 'mine');
    expect([...entries.keys()].filter((entry) => entry.startsWith(`${key}/`))).toEqual([]);
    expect(entries.has(sessionMarkerKey('s-crashed'))).toBe(false);
    expect(entries.has(sessionMarkerKey('mine'))).toBe(true);
    expect((await store.list('other')).records).toHaveLength(1);
    expect((await store.list('shop')).records).toEqual([]);
  });

  it('refuses keys that are not a project’s history', async () => {
    const { store } = await populated();
    await expect(store.removeProjectHistory('_sessions')).rejects.toThrow(/Invalid project history key/);
    await expect(store.removeQuarantined('../x')).rejects.toThrow(/Invalid project history key/);
  });
});
