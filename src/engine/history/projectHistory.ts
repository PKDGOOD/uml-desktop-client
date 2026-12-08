// =============================================================================
// Project history actions (A08.06)
//
// The app's entry points to device history: pick the storage for this
// environment, and take typed snapshots of the open project. A snapshot is
// validated as a project file before it is written, and the returned promise
// resolves only after the record and index are stored, so a caller that waits
// for it knows the protection exists before it changes anything.
// =============================================================================

import type { ProjectSession } from '../projectSession';
import { readProjectFile, writeProjectFile } from '../../parser/project/projectFileIO';
import type { ProjectFileWriter } from '../../types';
import {
  ipcHistoryBackend, localStorageHistoryBackend, memoryHistoryBackend, type HistoryBackend, type HistoryIpc,
} from './historyBackend';
import { HistoryStore, type HistoryKind, type HistoryRecord, type HistoryRetention } from './historyStore';

export const HISTORY_KIND_LABELS: Record<HistoryKind, string> = {
  manual: 'Manual snapshot',
  checkpoint: 'Recovery checkpoint',
  'pre-delete': 'Before deletion',
  'pre-restore': 'Before restore',
  'pre-conflict': 'Before conflict',
};

export interface HistoryEnvironment {
  history?: HistoryIpc;
  storage?: () => Storage;
}

/**
 * Browser storage is a few megabytes per site (A08.10). History there keeps
 * well under it, so old automatic snapshots are pruned before the browser
 * refuses a write; protected data that still does not fit is reported.
 */
export const BROWSER_HISTORY_RETENTION: Partial<HistoryRetention> = { totalBytes: 8 * 1024 * 1024 };

export interface HistoryEnvironmentChoice {
  backend: HistoryBackend;
  retention?: Partial<HistoryRetention>;
  /** Why nothing can be stored here; the UI says so instead of claiming recovery. */
  unavailable?: string;
}

/**
 * Desktop: the main process's history folder. Browser: localStorage, when the
 * browser allows it. Otherwise memory only, which the UI reports as unavailable.
 */
export function historyBackendFor(environment: HistoryEnvironment): HistoryEnvironmentChoice {
  if (environment.history) return { backend: ipcHistoryBackend(environment.history) };
  try {
    const storage = environment.storage?.();
    if (storage) {
      // Some browsers expose localStorage but refuse to use it (privacy modes, policies).
      const probe = 'uml-studio:history-probe';
      storage.setItem(probe, '1');
      storage.removeItem(probe);
      return { backend: localStorageHistoryBackend(storage), retention: BROWSER_HISTORY_RETENTION };
    }
    return { backend: memoryHistoryBackend(), unavailable: 'This browser provides no local storage.' };
  } catch (error) {
    return { backend: memoryHistoryBackend(), unavailable: `This browser refused local storage: ${(error as Error).message}` };
  }
}

/** The project file text of the session, checked to reopen exactly as Open would read it. */
export function validatedProjectContent(session: ProjectSession, writer: ProjectFileWriter): { content: string; revision: number; name: string } {
  const snapshot = session.documentSnapshot();
  const content = writeProjectFile(snapshot.document, writer);
  const check = readProjectFile(content, { createId: () => snapshot.document.project.id, checkFileSize: false });
  if (!check.success) {
    throw new Error(`The project cannot be stored as a snapshot: ${check.errors.slice(0, 3).map((error) => error.message).join('; ')}`);
  }
  return { content, revision: snapshot.revision, name: snapshot.document.project.name };
}

/** Store a typed snapshot of the open project. Resolves once it is stored. */
export async function takeSnapshot(
  store: HistoryStore, session: ProjectSession, kind: HistoryKind, description: string, writer: ProjectFileWriter,
): Promise<HistoryRecord> {
  const { content, revision, name } = validatedProjectContent(session, writer);
  return store.put(session.projectId, { kind, description, projectName: name, content, revision });
}

/**
 * Store bytes that are not the open project (for example the external version
 * of a file before it is overwritten, A07.05) exactly as given, unvalidated.
 */
export function storeExternalBackup(
  store: HistoryStore, projectId: string, projectName: string, content: string, description: string,
): Promise<HistoryRecord> {
  return store.put(projectId, { kind: 'pre-conflict', description, projectName, content });
}
