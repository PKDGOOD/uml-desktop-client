import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HistoryStore } from './historyStore';
import { memoryHistoryBackend, type HistoryIpc } from './historyBackend';
import { historyBackendFor, storeExternalBackup, takeSnapshot } from './projectHistory';
import { ProjectSession } from '../projectSession';
import { createExampleProject, createProject } from '../projectFactory';
import { readProjectFile } from '../../parser/project/projectFileIO';
import { HistoryDialog } from '../../components/project/HistoryDialog';
import { fakeStorage } from './testStorage';

const WRITER = { app: 'UML Studio', version: 'test' };

describe('typed snapshots (A08.06)', () => {
  it('stores a validated manual snapshot with its description, type and revision before resolving', async () => {
    const backend = memoryHistoryBackend();
    const store = new HistoryStore(backend);
    const session = new ProjectSession(createExampleProject('Shop'), () => {}, { projectId: 'shop-1' });
    const record = await takeSnapshot(store, session, 'manual', 'Before refactor', WRITER);
    expect(record).toMatchObject({ kind: 'manual', description: 'Before refactor', projectName: 'Shop', revision: session.revision });
    // Already stored when the promise resolved.
    expect(backend.entries.has(`shop-1/${record.id}.json`)).toBe(true);
    const reopened = readProjectFile(await store.read('shop-1', record.id), { createId: () => 'x' });
    expect(reopened.success && reopened.data.projectId).toBe('shop-1');
    expect(reopened.success && reopened.data.project.diagrams).toEqual(session.project.diagrams);
  });

  it('keeps an invalid draft verbatim in a snapshot', async () => {
    const store = new HistoryStore(memoryHistoryBackend());
    const session = new ProjectSession(createExampleProject('Drafts'), () => {}, { projectId: 'd' });
    const id = Object.keys(session.project.diagrams)[0];
    session.getSession(id);
    session.editText(id, 'classDiagram "Broken" {\n  class {');
    const record = await takeSnapshot(store, session, 'pre-delete', 'Before deleting', WRITER);
    const reopened = readProjectFile(await store.read('d', record.id), { createId: () => 'x' });
    expect(reopened.success && reopened.data.invalidDrafts).toEqual([id]);
    expect(reopened.success && reopened.data.project.diagramTexts?.[id]).toBe('classDiagram "Broken" {\n  class {');
  });

  it('refuses to store a project that would not reopen, and stores nothing', async () => {
    const backend = memoryHistoryBackend();
    const store = new HistoryStore(backend);
    const session = new ProjectSession(createProject('Too big'), () => {}, { projectId: 'big' });
    const id = session.addDiagram('Huge', 'class');
    session.project = { ...session.project, diagramTexts: { [id]: `classDiagram "Huge" {\n// ${'x'.repeat(1024 * 1024)}\n}` } };
    await expect(takeSnapshot(store, session, 'manual', '', WRITER)).rejects.toThrow(/cannot be stored as a snapshot/);
    expect(backend.entries.size).toBe(0);
  });

  it('stores an external file backup byte for byte without validating it', async () => {
    const store = new HistoryStore(memoryHistoryBackend());
    const record = await storeExternalBackup(store, 'p', 'P', '{ not a project', 'External version');
    expect(record.kind).toBe('pre-conflict');
    expect(await store.read('p', record.id)).toBe('{ not a project');
  });
});

describe('history storage choice', () => {
  const ipc = {} as HistoryIpc;
  it('uses the desktop history folder when the preload offers it', () => {
    expect(historyBackendFor({ history: ipc, storage: () => fakeStorage() as unknown as Storage }).backend.location).toBe('device');
  });
  it('uses browser storage when it works', () => {
    const result = historyBackendFor({ storage: () => fakeStorage() as unknown as Storage });
    expect(result).toMatchObject({ backend: { location: 'browser' } });
    expect(result.unavailable).toBeUndefined();
  });
  it('reports history as unavailable when the browser refuses storage', () => {
    const refusing = { ...fakeStorage(), setItem() { throw new DOMException('denied', 'SecurityError'); } } as unknown as Storage;
    const result = historyBackendFor({ storage: () => refusing });
    expect(result.backend.location).toBe('memory');
    expect(result.unavailable).toMatch(/refused local storage: denied/);
  });
});

describe('History dialog', () => {
  const props = { projectId: 'p', legacy: { createdAt: '', name: 'P' }, onCreate: async () => {}, onRestore: async () => {}, onClose: () => {} };
  it('labels where history is kept', () => {
    expect(renderToStaticMarkup(createElement(HistoryDialog, { ...props, store: new HistoryStore(historyBackendFor({ history: {} as HistoryIpc }).backend) })))
      .toContain('On this device');
  });
  it('says when history cannot be stored', () => {
    const html = renderToStaticMarkup(createElement(HistoryDialog, { ...props, store: new HistoryStore(memoryHistoryBackend()), unavailable: 'No storage.' }));
    expect(html).toContain('Not stored');
    expect(html).toContain('History is unavailable: No storage.');
  });
});
