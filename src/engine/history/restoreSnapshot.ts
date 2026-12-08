// =============================================================================
// Restore from history (A08.07)
//
// 1. Read the record (header and checksum, A08.03) and check it with every rule
//    Open applies (A03.08). A record that fails stops here; nothing is written.
// 2. Store a `pre-restore` snapshot of the current work. If that fails (for
//    example storage is full), stop; the current project is untouched.
// 3. Only then return the project to load. The caller replaces the session, so
//    undo history starts empty instead of mixing two documents, and marks the
//    project unsaved; the project file is not written.
// =============================================================================

import type { ProjectData, ProjectFileWriter } from '../../types';
import type { ProjectSession } from '../projectSession';
import { checkProjectData, readProjectFile } from '../../parser/project/projectFileIO';
import type { HistoryRecord, HistoryStore } from './historyStore';
import { takeSnapshot } from './projectHistory';
import { HISTORY_KIND_LABELS } from './projectHistory';

export interface PreparedRestore {
  project: ProjectData;
  /** The snapshot of the work that was open before the restore. */
  protection: HistoryRecord;
}

const describe = (record: HistoryRecord) => record.description || `${HISTORY_KIND_LABELS[record.kind]} ${record.createdAt}`;

export async function prepareRestore(
  store: HistoryStore, session: ProjectSession, record: HistoryRecord, writer: ProjectFileWriter,
): Promise<PreparedRestore> {
  const content = await store.read(session.projectId, record.id);
  // Snapshots are generated from open projects, so the same rules as creating one
  // apply: every structural and reference rule, but not the file byte ceiling.
  const read = readProjectFile(content, { createId: () => session.projectId, checkFileSize: false });
  if (!read.success) throw new Error(`This snapshot cannot be restored: ${summarize(read.errors)}`);
  const checked = checkProjectData(read.data.project);
  if (!checked.success) throw new Error(`This snapshot cannot be restored: ${summarize(checked.errors)}`);
  let protection: HistoryRecord;
  try {
    protection = await takeSnapshot(store, session, 'pre-restore', `Before restoring "${describe(record)}"`, writer);
  } catch (error) {
    throw new Error(`Your current work could not be protected, so nothing was restored. ${(error as Error).message}`);
  }
  return { project: checked.data.project, protection };
}

function summarize(errors: { message: string }[]): string {
  const shown = errors.slice(0, 3).map((error) => error.message).join('; ');
  return errors.length > 3 ? `${shown} (and ${errors.length - 3} more)` : shown;
}
