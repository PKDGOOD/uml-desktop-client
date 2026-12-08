// =============================================================================
// Legacy local history import (A08.01)
//
// Builds before A08 kept snapshots in localStorage under a location made from
// the project's creation time and name (`versionManager.ts` over
// `localVersionStorage.ts`), in the schema-1 layout. The first time History is
// shown for a project, those snapshots are copied into the device history store
// under the project's ID, with their original time and note. The originals are
// left exactly as they were (they are never changed or deleted here), so an
// older build still sees them and nothing is lost if the import is interrupted.
// =============================================================================

import type { ProjectMetadata } from '../../types';
import { VersionManager } from '../versionManager';
import { localVersionStorage } from '../localVersionStorage';
import type { KeyValueStorage } from './historyBackend';
import type { HistoryStore } from './historyStore';

/** Where a pre-A08 build kept this project's snapshots. */
export function legacyHistoryLocation(metadata: Pick<ProjectMetadata, 'createdAt' | 'name'>): string {
  return encodeURIComponent(`${metadata.createdAt}:${metadata.name}`);
}

export interface LegacyImportResult {
  imported: number;
  /** Legacy snapshots whose data could not be read; their originals stay in place. */
  unreadable: string[];
}

// Imports in flight, per store and project/location: an overlapping call (React
// StrictMode runs effects twice; History can be reopened mid-import) shares the
// running import instead of reading the same listing and copying twice.
const running = new WeakMap<HistoryStore, Map<string, Promise<LegacyImportResult>>>();

export function importLegacyHistory(
  store: HistoryStore,
  projectId: string,
  metadata: Pick<ProjectMetadata, 'createdAt' | 'name'>,
  storage: KeyValueStorage,
): Promise<LegacyImportResult> {
  const location = legacyHistoryLocation(metadata);
  const key = `${projectId}\n${location}`;
  let perStore = running.get(store);
  if (!perStore) running.set(store, perStore = new Map());
  const existing = perStore.get(key);
  if (existing) return existing.then(() => ({ imported: 0, unreadable: [] }));
  const started = importOnce(store, projectId, metadata, storage, location).finally(() => perStore!.delete(key));
  perStore.set(key, started);
  return started;
}

async function importOnce(
  store: HistoryStore,
  projectId: string,
  metadata: Pick<ProjectMetadata, 'createdAt' | 'name'>,
  storage: KeyValueStorage,
  location: string,
): Promise<LegacyImportResult> {
  const listing = await store.list(projectId);
  if (listing.importedLegacy.includes(location)) return { imported: 0, unreadable: [] };
  const fs = localVersionStorage(storage as Storage);
  const snapshots = await new VersionManager(fs).getHistory(location);
  const result: LegacyImportResult = { imported: 0, unreadable: [] };
  for (const snapshot of snapshots) {
    const createdAt = snapshot.createdAt.toISOString();
    // A rerun after an interrupted import does not copy a snapshot twice.
    if (listing.records.some((record) => record.createdAt === createdAt && record.description === snapshot.message)) continue;
    let content: string;
    try {
      content = await fs.readFile(snapshot.projectDataPath);
    } catch {
      result.unreadable.push(snapshot.message);
      continue;
    }
    await store.put(projectId, {
      kind: 'manual',
      description: snapshot.message,
      projectName: metadata.name,
      content,
      createdAt,
    });
    result.imported++;
  }
  // Mark only after every snapshot is stored, so an interrupted import runs again.
  if (result.unreadable.length === 0) await store.markLegacyImported(projectId, location);
  return result;
}
