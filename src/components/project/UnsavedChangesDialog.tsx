import React, { useEffect, useRef } from 'react';
import type { LeaveChoice } from '../../engine/leaveGuard';

/** Save / Don't Save / Cancel before an action replaces or closes the project (A07.04). Escape cancels. */
export function UnsavedChangesDialog({ projectName, action, browser, onChoose }: {
  projectName: string; action: string; browser: boolean; onChoose: (choice: LeaveChoice) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="create-dialog" onCancel={(event) => { event.preventDefault(); onChoose('cancel'); }} aria-labelledby="unsaved-title">
    <form method="dialog" onSubmit={(event) => event.preventDefault()}>
      <h2 id="unsaved-title">Unsaved changes</h2>
      <p className="history-help">Save the changes to {projectName || 'this project'} before you {action}?</p>
      {browser && <p className="history-help">In the browser, Save only requests a download. Verify the file, then choose Don&rsquo;t Save to continue.</p>}
      <div className="dialog-actions">
        <button type="button" className="menu-button" onClick={() => onChoose('cancel')}>Cancel</button>
        <button type="button" className="menu-button" onClick={() => onChoose('discard')}>Don&rsquo;t Save</button>
        <button type="button" className="menu-button" autoFocus onClick={() => onChoose('save')}>Save</button>
      </div>
    </form>
  </dialog>;
}
