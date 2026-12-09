import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectMetadata } from '../../types';
import {
  HistoryQuotaError, formatBytes, isProtectiveKind, projectKey,
  type HistoryListing, type HistoryRecord, type HistoryStore, type ProjectStorage, type StorageSummary,
} from '../../engine/history/historyStore';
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

/** Storage use at or above this share of the limit shows the management view (A08.08). */
export const STORAGE_WARNING_SHARE = 0.9;

/** Why a record stays until it is deleted by hand, if it does. */
export function protectionOf(record: HistoryRecord, listing: HistoryListing, currentSessionId?: string): 'manual' | 'latest' | 'interrupted' | null {
  if (listing.pins.some((pin) => pin.recordId === record.id && pin.sessionId !== currentSessionId)) return 'interrupted';
  if (record.kind === 'manual') return 'manual';
  const latest = listing.records.filter((entry) => entry.kind === 'checkpoint')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0];
  return record === latest || record.id === latest?.id ? 'latest' : null;
}

const PROTECTION_LABELS = {
  manual: 'Kept until you delete it',
  latest: 'Latest recovery point',
  interrupted: 'Unsaved work from an interrupted session',
} as const;

/** What deleting a record costs, shown before it is deleted. */
export function deletionConsequence(record: HistoryRecord, protection: ReturnType<typeof protectionOf>, open: boolean): string {
  if (protection === 'interrupted') return 'It holds unsaved work from a session that ended unexpectedly. Deleting it also removes that recovery offer.';
  if (protection === 'latest') {
    return open
      ? 'It is the latest recovery point of this project. Until your next edit stores a new one, a crash cannot be recovered.'
      : 'It is the latest recovery point of this project.';
  }
  if (record.kind === 'manual') return 'It is a manual snapshot, which is never removed automatically.';
  if (isProtectiveKind(record.kind)) return 'It is automatic protection taken before a risky change; deleting it removes the way back to that state.';
  return 'It is an older recovery point.';
}

export function HistoryDialog({
  store, unavailable, projectId, legacy, currentSessionId, manageStorage = false, onCreate, onRestore, onClose,
}: {
  store: HistoryStore;
  /** Why history cannot be stored here, when it cannot. */
  unavailable?: string;
  projectId: string;
  /** Where builds before A08 kept this project's snapshots. */
  legacy: Pick<ProjectMetadata, 'createdAt' | 'name'>;
  /** This window's session; its own recovery point is not "interrupted work". */
  currentSessionId?: string;
  /** Open with the storage management view shown (for example after a full-storage error). */
  manageStorage?: boolean;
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
  const [summary, setSummary] = useState<StorageSummary | null>(null);
  const [showStorage, setShowStorage] = useState(manageStorage);
  const [openKey, setOpenKey] = useState<string | null>(null);
  // An explicit deletion waits for a second click on its consequences.
  const [confirming, setConfirming] = useState<{ id: string; text: string; run: () => Promise<void> } | null>(null);

  const reload = useCallback(async () => {
    try {
      setOpenKey(await projectKey(projectId));
      setListing(await store.list(projectId));
      const usage = await store.storageSummary(currentSessionId);
      setSummary(usage);
      if (usage.usedBytes >= usage.limitBytes * STORAGE_WARNING_SHARE) setShowStorage(true);
      setLoadError('');
    } catch (caught) {
      // A failure to read history is never shown as "no snapshots".
      setListing(null);
      setLoadError(`History could not be read: ${(caught as Error).message}`);
    }
  }, [store, projectId, currentSessionId]);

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
    setBusy(true); setError(''); setNotice(''); setConfirming(null);
    try { await action(); }
    catch (caught) {
      setError(`${failure}: ${(caught as Error).message}`);
      // A full storage needs a way out: show what uses it and what can be deleted.
      if (caught instanceof HistoryQuotaError) setShowStorage(true);
    }
    finally { await reload(); setBusy(false); }
  };
  const ask = (id: string, text: string, action: () => Promise<void>, failure: string) => {
    setConfirming({ id, text, run: () => run(action, failure) });
  };
  const confirmation = (id: string) => confirming?.id === id && <div role="group" aria-label="Confirm deletion" className="history-confirm">
    <p>{confirming.text} This cannot be undone.</p>
    <button className="menu-button" disabled={busy} autoFocus onClick={() => setConfirming(null)}>Keep</button>
    <button className="menu-button" disabled={busy} onClick={() => void confirming.run()}>Delete</button>
  </div>;
  const projectRow = (project: ProjectStorage) => {
    const open = project.key === openKey;
    const name = project.readable ? `${project.projectName ?? 'Unnamed project'}${open ? ' (open)' : ''}` : `Unreadable history (${project.key})`;
    const protectedNote = project.protectedBytes > 0 ? `, ${formatBytes(project.protectedBytes)} protected` : '';
    const recoveryNote = project.recoveries > 0 ? ` and ${project.recoveries} interrupted-session recovery cop${project.recoveries === 1 ? 'y' : 'ies'}` : '';
    return <li key={project.key} className="history-entry">
      <div>
        <strong>{name}</strong>
        <small>{project.records} item{project.records === 1 ? '' : 's'} · {formatBytes(project.bytes)}{protectedNote}
          {project.quarantined > 0 ? ` · ${project.quarantined} damaged (${formatBytes(project.quarantinedBytes)})` : ''}
          {project.recoveries > 0 ? ` · holds interrupted work` : ''}
          {project.latestAt ? ` · last ${new Date(project.latestAt).toLocaleString()}` : ''}</small>
      </div>
      {project.quarantined > 0 && <button className="menu-button" disabled={busy} onClick={() => ask(`q:${project.key}`,
        `Delete ${project.quarantined} damaged item${project.quarantined === 1 ? '' : 's'} (${formatBytes(project.quarantinedBytes)}) set aside for inspection?`,
        async () => { const count = await store.removeQuarantined(project.key); setNotice(`Deleted ${count} damaged item${count === 1 ? '' : 's'}.`); },
        'Could not delete the damaged items')}>Delete damaged items</button>}
      <button className="menu-button" disabled={busy} onClick={() => ask(`p:${project.key}`,
        `Delete all ${formatBytes(project.bytes)} of history for ${name}: ${project.records} item${project.records === 1 ? '' : 's'}${protectedNote}${recoveryNote}?${open ? ' The open project is not changed, but it has no recovery point until your next edit.' : ''}`,
        async () => { await store.removeProjectHistory(project.key, currentSessionId); setNotice(`Deleted the history of ${name}.`); },
        'Could not delete the history')}>Delete all history…</button>
      {confirmation(`q:${project.key}`)}
      {confirmation(`p:${project.key}`)}
    </li>;
  };

  const shown = listing?.records.filter(FILTERS[filter].matches) ?? [];
  const damaged = (listing?.problems.length ?? 0) > 0 || (listing?.quarantined.length ?? 0) > 0;

  return <dialog ref={ref} className="create-dialog history-dialog" onCancel={(event) => { if (busy) event.preventDefault(); else onClose(); }} aria-labelledby="history-title">
    <h2 id="history-title">Project history</h2>
    <p className="history-help">
      <strong>{HISTORY_LOCATION_LABELS[store.location]}.</strong> History is not part of the project file and is not shared with it. Save a project file for a portable copy.
    </p>
    {summary && <div className="history-usage">
      <meter min={0} max={summary.limitBytes} value={Math.min(summary.usedBytes, summary.limitBytes)} high={summary.limitBytes * STORAGE_WARNING_SHARE}
        aria-label="History storage used" />
      <span>{formatBytes(summary.usedBytes)} of {formatBytes(summary.limitBytes)} used
        {openKey && summary.projects.some((project) => project.key === openKey)
          ? ` (this project ${formatBytes(summary.projects.find((project) => project.key === openKey)!.bytes)})` : ''}
        {store.location === 'browser' ? ', as this browser counts it (about twice the file size)' : ''}</span>
      <button className="menu-button" aria-expanded={showStorage} onClick={() => setShowStorage((shown) => !shown)}>Manage storage</button>
    </div>}
    {summary && summary.usedBytes >= summary.limitBytes * STORAGE_WARNING_SHARE && <p role="alert" className="status-error">
      History storage is nearly full. Older automatic snapshots are removed first; protected snapshots and recovery points are not, so new snapshots can be refused. Delete what you no longer need below.
    </p>}
    {showStorage && summary && <section aria-label="History storage" className="history-storage">
      <h3>Storage by project</h3>
      {summary.projects.length === 0 ? <p>No history is stored.</p> : <ul className="history-list">{summary.projects.map(projectRow)}</ul>}
    </section>}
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
      {listing.quarantined.length > 0 && openKey && <>
        <button className="menu-button" disabled={busy} onClick={() => ask(`q:${openKey}`,
          `Delete ${listing.quarantined.length} damaged item${listing.quarantined.length === 1 ? '' : 's'} set aside for inspection?`,
          async () => { const count = await store.removeQuarantined(openKey); setNotice(`Deleted ${count} damaged item${count === 1 ? '' : 's'}.`); },
          'Could not delete the damaged items')}>Delete damaged items</button>
        {!showStorage && confirmation(`q:${openKey}`)}
      </>}
    </div>}
    <label htmlFor="history-filter" className="field-label">Show</label>
    <select id="history-filter" className="field-input" value={filter} onChange={(event) => setFilter(event.target.value as Filter)}>
      {(Object.keys(FILTERS) as Filter[]).map((key) => <option key={key} value={key}>{FILTERS[key].label}</option>)}
    </select>
    <div className="history-list">
      {listing && !shown.length && <p>{listing.records.length ? 'Nothing of this type.' : 'No snapshots yet.'}</p>}
      {listing && shown.map((record) => {
        const protection = protectionOf(record, listing, currentSessionId);
        const title = record.description || HISTORY_KIND_LABELS[record.kind];
        return <div className="history-entry" key={record.id}>
        <div>
          <strong>{title}</strong>
          <small>{HISTORY_KIND_LABELS[record.kind]} · {new Date(record.createdAt).toLocaleString()} · {formatBytes(record.bytes)}
            {protection ? ` · ${PROTECTION_LABELS[protection]}` : ''}</small>
        </div>
        <button className="menu-button" disabled={busy} onClick={() => void run(async () => {
          await onRestore(record);
        }, 'Could not restore')}>{record.kind === 'pre-delete' ? 'Restore before deletion' : 'Restore'}</button>
        <button className="menu-button" disabled={busy} onClick={() => ask(`r:${record.id}`,
          `Delete "${title}" (${formatBytes(record.bytes)}) from ${store.location === 'browser' ? 'this browser' : 'this device'}? ${deletionConsequence(record, protection, true)}`,
          async () => {
            await store.remove(projectId, record.id);
            await store.releasePins(projectId, record.id, currentSessionId);
          }, 'Could not delete')}>Delete</button>
        {confirmation(`r:${record.id}`)}
      </div>;
      })}
    </div>
    <p className="history-help">Restoring first stores a snapshot of your current work, then opens the selected version as unsaved. Restore before deletion brings back the whole project as it was, not only the deleted item.</p>
    <div className="dialog-actions"><button className="menu-button" disabled={busy} onClick={onClose}>Close</button></div>
  </dialog>;
}
