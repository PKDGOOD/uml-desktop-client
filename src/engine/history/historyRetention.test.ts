import { describe, expect, it } from 'vitest';
import { DEFAULT_HISTORY_RETENTION, HistoryQuotaError, HistoryStore, type HistoryKind } from './historyStore';
import { memoryHistoryBackend } from './historyBackend';
import { ProjectSession } from '../projectSession';
import { createProject } from '../projectFactory';
import { writeProjectFile } from '../../parser/project/projectFileIO';
import type { DiagramData } from '../../types';

function clock() {
  let time = Date.UTC(2026, 11, 1);
  return () => new Date(time += 1000);
}

const put = (store: HistoryStore, project: string, kind: HistoryKind, content = 'x') =>
  store.put(project, { kind, projectName: project, content, description: kind });

describe('history retention (A08.02)', () => {
  it('keeps the two latest checkpoints per project', async () => {
    const store = new HistoryStore(memoryHistoryBackend(), { now: clock() });
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await put(store, 'p', 'checkpoint')).id);
    expect((await store.list('p')).records.map((record) => record.id)).toEqual([ids[4], ids[3]]);
    expect(store.lastPruned.map((pruned) => pruned.record.id)).toEqual([ids[2]]);
  });

  it('keeps at most 20 automatic snapshots per project and never prunes manual ones for it', async () => {
    const store = new HistoryStore(memoryHistoryBackend(), { now: clock() });
    const manual = await put(store, 'p', 'manual');
    const automatic = [];
    for (let i = 0; i < 25; i++) automatic.push((await put(store, 'p', i % 2 ? 'pre-delete' : 'pre-restore')).id);
    const { records } = await store.list('p');
    expect(records.filter((record) => record.kind !== 'manual').map((record) => record.id)).toEqual(automatic.slice(5).reverse());
    expect(records.some((record) => record.id === manual.id)).toBe(true);
    expect(records).toHaveLength(21);
  });

  it('frees space by removing the oldest unprotected records of any project first', async () => {
    const backend = memoryHistoryBackend();
    const tick = clock();
    const roomy = new HistoryStore(backend, { now: tick });
    const big = 'y'.repeat(900);
    const oldAuto = await put(roomy, 'a', 'pre-delete', big);
    const manual = await put(roomy, 'a', 'manual', big);
    const olderCheckpoint = await put(roomy, 'b', 'checkpoint', big);
    const latestCheckpoint = await put(roomy, 'b', 'checkpoint', big);
    const newerAuto = await put(roomy, 'c', 'pre-restore', big);
    const used = (await roomy.usage()).totalBytes;

    // Room for the new record only after two old records go.
    const store = new HistoryStore(backend, { now: tick, retention: { totalBytes: used + 300 } });
    await put(store, 'c', 'manual', big);
    expect(store.lastPruned.map((entry) => entry.record.id)).toEqual([oldAuto.id, olderCheckpoint.id]);
    expect((await store.usage()).totalBytes).toBeLessThanOrEqual(used + 300);
    expect((await store.list('a')).records.map((record) => record.id)).toEqual([manual.id]);
    expect((await store.list('b')).records.map((record) => record.id)).toEqual([latestCheckpoint.id]);
    expect((await store.list('c')).records.map((record) => record.id)).toContain(newerAuto.id);
  });

  it('refuses a write that would need protected history removed, and changes nothing', async () => {
    const backend = memoryHistoryBackend();
    const store = new HistoryStore(backend, { now: clock(), retention: { totalBytes: 5200 } });
    const big = 'z'.repeat(1200);
    await put(store, 'a', 'manual', big);
    await put(store, 'a', 'checkpoint', big);
    await put(store, 'b', 'pre-delete', big.slice(0, 200));
    const before = new Map(backend.entries);

    const error = await put(store, 'b', 'manual', big).catch((caught) => caught);
    expect(error).toBeInstanceOf(HistoryQuotaError);
    expect((error as HistoryQuotaError).protectedBytes).toBeGreaterThan(2400);
    expect((error as Error).message).toMatch(/History storage is full/);
    expect(backend.entries).toEqual(before);
  });

  it('fits the proposed defaults for a typical and a maximum-size project (measured)', async () => {
    // 20 diagrams of the A01.10 "typical" size: 200 elements, 300 connectors each.
    const project = createProject('Typical');
    const session = new ProjectSession(project, () => {}, { projectId: 'typical' });
    for (let d = 0; d < 20; d++) {
      const id = session.addDiagram(`Diagram ${d}`, 'class');
      const diagram: DiagramData = {
        ...session.project.diagrams[id],
        elements: Array.from({ length: 200 }, (_, i) => ({
          id: `e-${d}-${i}`, type: 'class' as const, position: { x: (i % 20) * 240, y: Math.floor(i / 20) * 180 },
          size: { width: 200, height: 140 },
          properties: { name: `Class${i}`, attributes: [{ name: 'id', type: 'String', visibility: 'private' as const }], methods: [] },
        })),
        connectors: Array.from({ length: 300 }, (_, i) => ({
          id: `c-${d}-${i}`, type: 'association' as const, sourceId: `e-${d}-${i % 200}`, targetId: `e-${d}-${(i + 1 + Math.floor(i / 200)) % 200}`,
          label: `relation ${i}`, properties: {},
        })),
      };
      session.project = { ...session.project, diagrams: { ...session.project.diagrams, [id]: diagram } };
    }
    const content = writeProjectFile(session.documentSnapshot().document, { app: 'UML Studio', version: 'test' });
    const store = new HistoryStore(memoryHistoryBackend());
    const record = await store.put('typical', { kind: 'checkpoint', projectName: 'Typical', content });
    const { checkpointsPerProject, automaticPerProject, totalBytes } = DEFAULT_HISTORY_RETENTION;
    const perProject = (checkpointsPerProject + automaticPerProject) * record.bytes;
    // Recorded in docs/execution-status.md (A08.02).
    expect(record.bytes).toBeGreaterThan(1_500_000);
    expect(record.bytes).toBeLessThan(5_000_000);
    expect(perProject).toBeLessThan(totalBytes / 4);
    // A project at the 16 MiB file ceiling still fits its automatic history alone.
    expect((checkpointsPerProject + automaticPerProject) * 16 * 1024 * 1024 * 1.05).toBeLessThan(totalBytes);
    console.info(`A08.02 measurement: typical 20-diagram record ${record.bytes} bytes; full automatic history ${perProject} bytes`);
  });
});

describe('retention in browser storage units (review fix)', () => {
  it('keeps replacing checkpoints within a budget counted in UTF-16 bytes', async () => {
    const { localStorageHistoryBackend } = await import('./historyBackend');
    const { fakeStorage } = await import('./testStorage');
    const store = new HistoryStore(localStorageHistoryBackend(fakeStorage()), { now: clock(), retention: { totalBytes: 16000 } });
    for (let i = 0; i < 6; i++) {
      await store.put('p', { kind: 'checkpoint', projectName: 'P', content: String(i % 10).repeat(2000), revision: i + 1 });
      expect((await store.usage()).totalBytes).toBeLessThanOrEqual(16000);
    }
    expect((await store.list('p')).records.map((record) => record.revision)).toEqual([6, 5]);
  });
});

describe('pruning rolled back when the new record cannot be stored (review fix)', () => {
  it('keeps the pruned snapshot when the replacement write fails', async () => {
    const backend = memoryHistoryBackend();
    const store = new HistoryStore(backend, { now: clock(), retention: { automaticPerProject: 1 } });
    const old = await put(store, 'p', 'pre-delete', 'old snapshot');
    const realWrite = backend.write;
    backend.write = async (key, content) => {
      if (key.endsWith('.json') && !key.endsWith('index.json') && content.includes('too big')) throw new Error('quota');
      return realWrite(key, content);
    };
    await expect(put(store, 'p', 'pre-delete', 'too big')).rejects.toThrow('quota');
    backend.write = realWrite;
    const { records } = await store.list('p');
    expect(records.map((record) => record.id)).toEqual([old.id]);
    expect(await store.read('p', old.id)).toBe('old snapshot');
  });

  it('puts back records pruned from other projects too', async () => {
    const backend = memoryHistoryBackend();
    const tick = clock();
    const roomy = new HistoryStore(backend, { now: tick });
    const other = await put(roomy, 'a', 'pre-delete', 'x'.repeat(900));
    const used = (await roomy.usage()).totalBytes;
    const tight = new HistoryStore(backend, { now: tick, retention: { totalBytes: used + 1300 } });
    const realWrite = backend.write;
    backend.write = async (key, content) => {
      if (key.startsWith('b/r-')) throw new Error('quota');
      return realWrite(key, content);
    };
    await expect(put(tight, 'b', 'manual', 'y'.repeat(900))).rejects.toThrow('quota');
    backend.write = realWrite;
    expect((await tight.list('a')).records.map((record) => record.id)).toEqual([other.id]);
  });
});
