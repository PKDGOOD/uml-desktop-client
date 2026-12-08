// =============================================================================
// Protected folder/diagram deletion (A08.09, P-02)
//
// Deleting a tree item first stores a `pre-delete` snapshot of the whole
// project. Only after it is stored is the item removed. If the snapshot cannot
// be stored (storage full, unavailable, a project that would not reopen), the
// deletion is blocked and the project is unchanged. History offers the
// snapshot as "Restore before deletion", which restores the whole project as
// it was, not only the deleted item.
// =============================================================================

import type { ProjectFileWriter, ProjectTreeNode } from '../../types';
import type { ProjectSession } from '../projectSession';
import type { HistoryRecord, HistoryStore } from './historyStore';
import { takeSnapshot } from './projectHistory';

export interface DeletionImpact {
  nodeId: string;
  name: string;
  kind: 'folder' | 'diagram';
  /** Diagrams that will be deleted, the item itself included. */
  diagramIds: string[];
  /** Folders below the item. */
  folders: number;
  /** Elements and connections in the deleted diagrams. */
  elements: number;
  connectors: number;
}

function find(nodes: ProjectTreeNode[], id: string): ProjectTreeNode | null {
  for (const node of nodes) {
    if (node.id === id) return node;
    const inner = node.children ? find(node.children, id) : null;
    if (inner) return inner;
  }
  return null;
}

export function deletionImpact(session: ProjectSession, nodeId: string): DeletionImpact | null {
  const node = find(session.project.tree, nodeId);
  if (!node) return null;
  const diagramIds: string[] = [];
  let folders = -1;
  const visit = (item: ProjectTreeNode) => {
    if (item.type === 'diagram') diagramIds.push(item.id);
    else folders++;
    item.children?.forEach(visit);
  };
  visit(node);
  const diagrams = diagramIds.map((id) => session.project.diagrams[id]).filter(Boolean);
  return {
    nodeId,
    name: node.name,
    kind: node.type,
    diagramIds,
    folders: Math.max(0, folders),
    elements: diagrams.reduce((sum, diagram) => sum + diagram.elements.length, 0),
    connectors: diagrams.reduce((sum, diagram) => sum + diagram.connectors.length, 0),
  };
}

export function treeWithout(nodes: ProjectTreeNode[], id: string): ProjectTreeNode[] {
  return nodes
    .filter((node) => node.id !== id)
    .map((node) => (node.children ? { ...node, children: treeWithout(node.children, id) } : node));
}

/** Deletion did not happen because the project could not be protected first. */
export class DeletionBlockedError extends Error {
  constructor(readonly cause: unknown) {
    super(`Nothing was deleted: a snapshot of the project could not be stored first. ${(cause as Error)?.message ?? String(cause)}`);
    this.name = 'DeletionBlockedError';
  }
}

/** Store a pre-delete snapshot, then remove the item. Throws `DeletionBlockedError` and changes nothing when protection fails. */
export async function deleteWithProtection(
  store: HistoryStore, session: ProjectSession, nodeId: string, writer: ProjectFileWriter,
  options: { unavailable?: string } = {},
): Promise<{ impact: DeletionImpact; protection: HistoryRecord }> {
  const impact = deletionImpact(session, nodeId);
  if (!impact) throw new Error('The item to delete no longer exists.');
  // A snapshot kept only in memory is gone after a reload, so it protects nothing.
  if (options.unavailable) throw new DeletionBlockedError(new Error(`History cannot be stored here: ${options.unavailable}`));
  let protection: HistoryRecord;
  try {
    protection = await takeSnapshot(store, session, 'pre-delete', `Before deleting ${impact.kind} "${impact.name}"`, writer);
  } catch (error) {
    throw new DeletionBlockedError(error);
  }
  // The tree may have changed while the snapshot was written; delete only what still exists.
  if (!find(session.project.tree, nodeId)) throw new Error('The item was removed while its snapshot was stored.');
  session.setTree(treeWithout(session.project.tree, nodeId));
  return { impact, protection };
}
