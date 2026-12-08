import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HistoryStore } from './historyStore';
import { memoryHistoryBackend } from './historyBackend';
import { DeletionBlockedError, deleteWithProtection, deletionImpact } from './protectedDelete';
import { prepareRestore } from './restoreSnapshot';
import { ProjectSession } from '../projectSession';
import { createProject } from '../projectFactory';
import { DeleteNodeDialog } from '../../components/project/DeleteNodeDialog';

const WRITER = { app: 'UML Studio', version: 'test' };

function project() {
  const session = new ProjectSession(createProject('Shop'), () => {}, { projectId: 'shop' });
  const folder = { id: 'folder-1', name: 'Orders', type: 'folder' as const, children: [] };
  session.setTree([...session.project.tree, folder]);
  const inside = session.addDiagram('Order model', 'class', 'folder-1');
  session.editText(inside, `@class-diagram "Order model"\n\nclass Order {\n}\n\nclass Item {\n}\n\nOrder --> Item\n`);
  session.getSession(inside)!.sync.flushPendingText();
  const outside = session.addDiagram('Login', 'usecase');
  return { session, inside, outside };
}

describe('protected deletion (A08.09)', () => {
  it('reports what a folder deletion removes', () => {
    const { session, inside } = project();
    expect(deletionImpact(session, 'folder-1')).toEqual({
      nodeId: 'folder-1', name: 'Orders', kind: 'folder', diagramIds: [inside], folders: 0, elements: 2, connectors: 1,
    });
    expect(deletionImpact(session, 'missing')).toBeNull();
  });

  it('stores a pre-delete snapshot first, then deletes; restoring it brings the whole project back', async () => {
    const { session, inside, outside } = project();
    const store = new HistoryStore(memoryHistoryBackend());
    const before = structuredClone(session.project.diagrams);
    const { protection } = await deleteWithProtection(store, session, 'folder-1', WRITER);
    expect(protection).toMatchObject({ kind: 'pre-delete', description: 'Before deleting folder "Orders"' });
    expect(session.project.diagrams[inside]).toBeUndefined();
    expect(session.project.diagrams[outside]).toBeDefined();
    expect(session.project.tree.some((node) => node.id === 'folder-1')).toBe(false);

    const { project: restored } = await prepareRestore(store, session, protection, WRITER);
    expect(restored.diagrams).toEqual(before);
    expect(restored.tree.some((node) => node.id === 'folder-1')).toBe(true);
  });

  it('blocks the deletion and changes nothing when the snapshot cannot be stored', async () => {
    const { session } = project();
    const backend = memoryHistoryBackend();
    const full = new HistoryStore(backend, { retention: { totalBytes: 100 } });
    const tree = structuredClone(session.project.tree);
    const revision = session.revision;
    const error = await deleteWithProtection(full, session, 'folder-1', WRITER).catch((caught) => caught);
    expect(error).toBeInstanceOf(DeletionBlockedError);
    expect((error as Error).message).toMatch(/Nothing was deleted.*History storage is full/);
    expect(session.project.tree).toEqual(tree);
    expect(session.revision).toBe(revision);
    expect(backend.entries.size).toBe(0);
  });

  it('dialog states the impact and what Restore before deletion does', () => {
    const { session } = project();
    const html = renderToStaticMarkup(createElement(DeleteNodeDialog, {
      impact: deletionImpact(session, 'folder-1')!, busy: false, error: 'Nothing was deleted: full.',
      onCancel: () => {}, onDelete: () => {}, onOpenHistory: () => {},
    }));
    expect(html).toContain('This deletes 1 diagram (2 elements, 1 connection).');
    expect(html).toContain('Restore before deletion');
    expect(html).toContain('not only this folder');
    expect(html).toContain('Nothing was deleted: full.');
    expect(html).toContain('Manage history storage');
  });
});

describe('protected deletion without durable history (review fix)', () => {
  it('blocks deletion when history would only be kept in memory', async () => {
    const { session } = project();
    const backend = memoryHistoryBackend();
    const tree = structuredClone(session.project.tree);
    const error = await deleteWithProtection(new HistoryStore(backend), session, 'folder-1', WRITER, { unavailable: 'This browser refused local storage.' })
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(DeletionBlockedError);
    expect((error as Error).message).toMatch(/History cannot be stored here: This browser refused local storage/);
    expect(session.project.tree).toEqual(tree);
    expect(backend.entries.size).toBe(0);
  });
});
