import React, { useEffect, useRef, useState } from 'react';
import type { InterruptedSession } from '../../engine/history/interruptedSessions';

export type RecoveryChoice = 'recover' | 'later' | 'delete';

const when = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
};

/**
 * Offered at startup for work an interrupted session left (A08.05): Recover as
 * unsaved copy, Keep for later, or Delete recovery after a confirmation.
 * Escape keeps it for later.
 */
export function RecoveryDialog({ session, remaining, busy, error, browser, onChoose }: {
  session: InterruptedSession;
  /** More interrupted sessions waiting after this one. */
  remaining: number;
  busy: boolean;
  error?: string;
  browser: boolean;
  onChoose: (choice: RecoveryChoice) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const recoverRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => { ref.current?.showModal(); }, []);
  useEffect(() => { setConfirmDelete(false); }, [session]);
  // The safe choice has focus: Recover, or Back while deletion is being confirmed.
  useEffect(() => { (confirmDelete ? backRef : recoverRef).current?.focus(); }, [confirmDelete, session]);
  const { projectName, destination, checkpoint } = session.project;
  const name = projectName || 'Untitled project';
  return <dialog ref={ref} className="create-dialog" aria-labelledby="recovery-title"
    onCancel={(event) => { event.preventDefault(); if (!busy) onChoose('later'); }}>
    <h2 id="recovery-title">Recover unsaved work?</h2>
    <p>UML Studio did not close normally while <strong>{name}</strong> had unsaved changes.</p>
    <dl className="recovery-facts">
      <dt>Project file</dt>
      <dd>{destination ?? (browser ? 'No file in this browser session' : 'Never saved to a file')}</dd>
      <dt>Recovered up to</dt>
      <dd>{when(checkpoint.at)}</dd>
    </dl>
    <p className="history-help">Recover opens this work as an unsaved copy{destination ? `; ${destination} is not changed unless you save over it` : ''}. Edits made after this time were not kept.</p>
    {remaining > 0 && <p className="history-help">{remaining} more interrupted {remaining === 1 ? 'session' : 'sessions'} will be offered next.</p>}
    {error && <p role="alert" className="status-error">{error}</p>}
    {confirmDelete
      ? <div role="group" aria-label="Confirm deletion">
        <p>Delete this recovery copy? The unsaved work it holds cannot be brought back afterward.</p>
        <div className="dialog-actions">
          <button ref={backRef} className="menu-button" disabled={busy} onClick={() => setConfirmDelete(false)}>Back</button>
          <button className="menu-button" disabled={busy} onClick={() => onChoose('delete')}>{busy ? 'Deleting…' : 'Delete recovery'}</button>
        </div>
      </div>
      : <div className="dialog-actions">
        <button className="menu-button" disabled={busy} onClick={() => setConfirmDelete(true)}>Delete recovery…</button>
        <button className="menu-button" disabled={busy} onClick={() => onChoose('later')}>Keep for later</button>
        <button ref={recoverRef} className="menu-button" disabled={busy} onClick={() => onChoose('recover')}>{busy ? 'Recovering…' : 'Recover as unsaved copy'}</button>
      </div>}
  </dialog>;
}
