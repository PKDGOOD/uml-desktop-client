import { describe, expect, it } from 'vitest';
import { HistoryStore } from './historyStore';
import { memoryHistoryBackend } from './historyBackend';
import { takeSnapshot } from './projectHistory';
import { prepareRestore } from './restoreSnapshot';
import { ProjectSession } from '../projectSession';
import { createExampleProject, createProject } from '../projectFactory';
import { readProjectFile } from '../../parser/project/projectFileIO';

const WRITER = { app: 'UML Studio', version: 'test' };

function setup() {
  const backend = memoryHistoryBackend();
  const store = new HistoryStore(backend);
  const session = new ProjectSession(createExampleProject('Shop'), () => {}, { projectId: 'shop' });
  const id = Object.keys(session.project.diagrams)[0];
  session.getSession(id);
  return { backend, store, session, id };
}

describe('restore from history (A08.07)', () => {
  it('protects the current work first, then returns the snapshot to load as a fresh unsaved session', async () => {
    const { store, session, id } = setup();
    const snapshot = await takeSnapshot(store, session, 'manual', 'Original', WRITER);
    const original = structuredClone(session.project.diagrams);
    session.editText(id, `${session.text(id)}\n// later work`);
    session.getSession(id)!.sync.flushPendingText();
    const laterText = session.text(id);

    const { project, protection } = await prepareRestore(store, session, snapshot, WRITER);
    expect(project.diagrams).toEqual(original);
    expect(protection).toMatchObject({ kind: 'pre-restore', description: 'Before restoring "Original"' });
    const protectedCopy = readProjectFile(await store.read('shop', protection.id), { createId: () => 'x' });
    expect(protectedCopy.success && protectedCopy.data.project.diagramTexts?.[id]).toBe(laterText);

    // The caller opens it as a new session: no undo steps from the old document, and unsaved.
    const restored = new ProjectSession(project, () => {}, { projectId: session.projectId });
    restored.markUnsaved();
    expect(restored.getSession(id)!.history.canUndo()).toBe(false);
    expect(restored.dirty).toBe(true);
  });

  it('refuses a snapshot that fails the Open rules and stores no protection', async () => {
    const { store, session } = setup();
    const bad = await store.put('shop', { kind: 'manual', projectName: 'Shop', content: '{"format":"uml-studio-project","schemaVersion":2}' });
    await expect(prepareRestore(store, session, bad, WRITER)).rejects.toThrow(/cannot be restored/);
    expect((await store.list('shop')).records.map((record) => record.kind)).toEqual(['manual']);
  });

  it('refuses a damaged snapshot', async () => {
    const { backend, store, session } = setup();
    const snapshot = await takeSnapshot(store, session, 'manual', 'Original', WRITER);
    const key = `shop/${snapshot.id}.json`;
    backend.entries.set(key, `${backend.entries.get(key)!} `);
    await expect(prepareRestore(store, session, snapshot, WRITER)).rejects.toThrow(/damaged/);
    expect((await store.list('shop')).records).toEqual([]);
  });

  it('restores nothing when the current work cannot be protected', async () => {
    const { backend, session } = setup();
    const roomy = new HistoryStore(backend);
    const snapshot = await takeSnapshot(roomy, session, 'manual', 'Original', WRITER);
    // Storage is full of protected data: the pre-restore snapshot cannot be written.
    const full = new HistoryStore(backend, { retention: { totalBytes: (await roomy.usage()).totalBytes + 10 } });
    const before = new Map(backend.entries);
    await expect(prepareRestore(full, session, snapshot, WRITER)).rejects.toThrow(/could not be protected, so nothing was restored/);
    expect(backend.entries).toEqual(before);
  });
});

describe('restore of large generated snapshots (review fix)', () => {
  it('restores a snapshot over 16 MiB that it was allowed to create', async () => {
    const store = new HistoryStore(memoryHistoryBackend());
    const session = new ProjectSession(createProject('Big'), () => {}, { projectId: 'big' });
    const texts: Record<string, string> = { ...session.project.diagramTexts };
    for (let i = 0; i < 17; i++) {
      const id = session.addDiagram(`Big ${i}`, 'class');
      texts[id] = `@class-diagram "Big ${i}"\n// ${'x'.repeat(1_000_000)}\n`;
    }
    session.project = { ...session.project, diagramTexts: texts };
    const snapshot = await takeSnapshot(store, session, 'manual', 'Large', WRITER);
    expect(snapshot.bytes).toBeGreaterThan(16 * 1024 * 1024);
    const { project } = await prepareRestore(store, session, snapshot, WRITER);
    expect(Object.keys(project.diagrams)).toHaveLength(Object.keys(session.project.diagrams).length);
    // Hashes and parses over 16 MiB several times; about 1 s locally, over 5 s on a hosted macOS runner.
  }, 60_000);
});
