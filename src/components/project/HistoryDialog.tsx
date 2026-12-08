import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectMetadata } from '../../types';
import { formatBytes, isProtectiveKind, type HistoryListing, type HistoryRecord, type HistoryStore } from '../../engine/history/historyStore';
import { HISTORY_KIND_LABELS } from '../../engine/history/projectHistory';
import { importLegacyHistory } from '../../engine/history/legacyHistory';

type Filter = 'snapshots' | 'manual' | 'automatic' | 'checkpoint';

const FILTERS: Record<Filter, { label: string; matches: (record: HistoryRecord) => boolean }> = {
  snapshots: { label: 'All snapshots', matches: (record) => record.kind !== 'checkpoint' },
  manual: { label: 'Manual', matches: (record) => record.kind === 'manual' },
  automatic: { label: 'Automatic protection', matches: (record) => isProtectiveKind(record.kind) },
  checkpoint: { label: 'Recovery checkpoints', matches: (record) => record.kind === 'checkpoint' },
};

export const HISTORY_LOCATION_LABELS = {
  device: 'On this device',
  browser: 'In this browser only',
  memory: 'Not stored',
} as const;

export function HistoryDialog({ store, unavailable, projectId, legacy, onCreate, onRestore, onClose }: {
  store: HistoryStore;
  /** Why history cannot be stored here, when it cannot. */
  unavailable?: string;
  projectId: string;
  /** Where builds before A08 kept this project's snapshots. */
  legacy: Pick<ProjectMetadata, 'createdAt' | 'name'>;
  onCreate: (description: string) => Promise<void>;
  /** Restores the record; throws with the reason when it cannot. */
  onRestore: (record: HistoryRecord) => Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [listing, setListing] = useState<HistoryListing | null>(null);
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const [filter, setFilter] = useState<Filter>('snapshots');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const reload = useCallback(async () => {
    try {
      setListing(await store.list(projectId));
      setLoadError('');
    } catch (caught) {
      // A failure to read history is never shown as "no snapshots".
      setListing(null);
      setLoadError(`History could not be read: ${(caught as Error).message}`);
    }
  }, [store, projectId]);

  useEffect(() => {
    ref.current?.showModal();
    void (async () => {
      if (!unavailable) {
        try {
          const imported = await importLegacyHistory(store, projectId, legacy, localStorage);
          if (imported.imported > 0) setNotice(`Copied ${imported.imported} snapshot${imported.imported > 1 ? 's' : ''} from an earlier version of UML Studio.`);
          if (imported.unreadable.length > 0) setError(`Some earlier snapshots could not be read and were left in place: ${imported.unreadable.join(', ')}`);
        } catch (caught) {
          setError(`Earlier snapshots could not be copied: ${(caught as Error).message}`);
        }
      }
      await reload();
    })();
    // The legacy location is read once, when the dialog opens.
  }, [store, projectId, reload, unavailable]);

  const run = async (action: () => Promise<void>, failure: string) => {
    setBusy(true); setError(''); setNotice('');
    try { await action(); }
    catch (caught) { setError(`${failure}: ${(caught as Error).message}`); }
    finally { await reload(); setBusy(false); }
  };

  const shown = listing?.records.filter(FILTERS[filter].matches) ?? [];
  const damaged = (listing?.problems.length ?? 0) > 0 || (listing?.quarantined.length ?? 0) > 0;

  return <dialog ref={ref} className="create-dialog history-dialog" onCancel={(event) => { if (busy) event.preventDefault(); else onClose(); }} aria-labelledby="history-title">
    <h2 id="history-title">Project history</h2>
    <p className="history-help">
      <strong>{HISTORY_LOCATION_LABELS[store.location]}.</strong> History is not part of the project file and is not shared with it. Save a project file for a portable copy.
    </p>
    {unavailable && <p role="alert" className="status-error">History is unavailable: {unavailable} Snapshots taken now last only until the app is closed.</p>}
    <form onSubmit={(event) => {
      event.preventDefault();
      void run(async () => { await onCreate(message.trim()); setMessage(''); setNotice('Snapshot stored.'); }, 'Could not create the snapshot');
    }}>
      <label htmlFor="snapshot-name" className="field-label">Snapshot description (optional)</label>
      <input id="snapshot-name" autoFocus className="field-input" value={message} onChange={(event) => setMessage(event.target.value)} maxLength={120} placeholder="Before changing the order flow" />
      <button disabled={busy} className="menu-button" type="submit">Create snapshot</button>
    </form>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="status-error">{error}</p>}
    {loadError && <p role="alert" className="status-error">{loadError}</p>}
    {damaged && listing && <div role="alert" className="status-error history-damaged">
      <p>Some history for this project is damaged. It was set aside unchanged and is not offered for restore.</p>
      <ul>
        {listing.problems.map((problem) => <li key={problem.entry}>{problem.entry}: {problem.reason}</li>)}
        {listing.problems.length === 0 && <li>{listing.quarantined.length} damaged item{listing.quarantined.length > 1 ? 's' : ''} kept for inspection ({formatBytes(listing.quarantined.reduce((sum, item) => sum + item.bytes, 0))}).</li>}
      </ul>
    </div>}
    <label htmlFor="history-filter" className="field-label">Show</label>
    <select id="history-filter" className="field-input" value={filter} onChange={(event) => setFilter(event.target.value as Filter)}>
      {(Object.keys(FILTERS) as Filter[]).map((key) => <option key={key} value={key}>{FILTERS[key].label}</option>)}
    </select>
    <div className="history-list">
      {listing && !shown.length && <p>{listing.records.length ? 'Nothing of this type.' : 'No snapshots yet.'}</p>}
      {shown.map((record) => <div className="history-entry" key={record.id}>
        <div>
          <strong>{record.description || HISTORY_KIND_LABELS[record.kind]}</strong>
          <small>{HISTORY_KIND_LABELS[record.kind]} · {new Date(record.createdAt).toLocaleString()} · {formatBytes(record.bytes)}</small>
        </div>
        <button className="menu-button" disabled={busy} onClick={() => void run(async () => {
          await onRestore(record);
        }, 'Could not restore')}>{record.kind === 'pre-delete' ? 'Restore before deletion' : 'Restore'}</button>
        <button className="menu-button" disabled={busy} onClick={() => {
          if (window.confirm(`Delete "${record.description || HISTORY_KIND_LABELS[record.kind]}" from this device? It cannot be restored afterward.`)) {
            void run(() => store.remove(projectId, record.id), 'Could not delete');
          }
        }}>Delete</button>
      </div>)}
    </div>
    <p className="history-help">Restoring first stores a snapshot of your current work, then opens the selected version as unsaved. Restore before deletion brings back the whole project as it was, not only the deleted item.</p>
    <div className="dialog-actions"><button className="menu-button" disabled={busy} onClick={onClose}>Close</button></div>
  </dialog>;
}
