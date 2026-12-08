import React, { useEffect, useRef } from 'react';
import type { DeletionImpact } from '../../engine/history/protectedDelete';

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Lists what a folder/diagram deletion removes, and that a snapshot is stored first (A08.09). */
export function DeleteNodeDialog({ impact, busy, error, onCancel, onDelete, onOpenHistory }: {
  impact: DeletionImpact;
  busy: boolean;
  /** Why the last attempt was blocked. */
  error?: string;
  onCancel: () => void;
  onDelete: () => void;
  onOpenHistory: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  const contents = impact.kind === 'folder'
    ? `${plural(impact.diagramIds.length, 'diagram')}${impact.folders ? ` and ${plural(impact.folders, 'subfolder')}` : ''}`
    : 'this diagram';
  return <dialog ref={ref} className="create-dialog" onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }} aria-labelledby="delete-title">
    <h2 id="delete-title">Delete {impact.kind} “{impact.name}”?</h2>
    <p>This deletes {contents} ({plural(impact.elements, 'element')}, {plural(impact.connectors, 'connection')}).</p>
    <p className="history-help">A snapshot of the whole project is stored on this device first. History → <strong>Restore before deletion</strong> brings back the whole project as it was, not only this {impact.kind}.</p>
    {error && <div role="alert" className="status-error">
      <p>{error}</p>
      <button className="menu-button" onClick={onOpenHistory}>Manage history storage</button>
    </div>}
    <div className="dialog-actions">
      <button className="menu-button" disabled={busy} onClick={onCancel}>Cancel</button>
      <button className="menu-button" disabled={busy} onClick={onDelete}>{busy ? 'Storing snapshot…' : 'Delete'}</button>
    </div>
  </dialog>;
}
