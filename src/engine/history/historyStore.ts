// =============================================================================
// Device history store (A08.01)
//
// Versioned history records keyed by the durable project ID (ADR 0001 §3).
// Each record is one self-describing entry: its metadata, a SHA-256 of the
// stored project file text, and that text. The per-project index lists the
// records for fast display; it can always be rebuilt from the records.
//
//   <project key>/index.json        { format, version, projectId, records }
//   <project key>/<record id>.json  one JSON header line { format, version, projectId, record },
//                                   a newline, then the content bytes unchanged
//
// The record is written before the index, so an interrupted write leaves at
// most a record the index does not name yet, never an index entry without data.
// See docs/architecture.md, "Device history".
// =============================================================================

import { byteLength, type HistoryBackend, type HistoryEntryInfo, type HistoryLocation } from './historyBackend';

export const HISTORY_INDEX_FORMAT = 'uml-studio-history-index';
export const HISTORY_RECORD_FORMAT = 'uml-studio-history-record';
export const HISTORY_STORE_VERSION = 1;

/**
 * `manual`: created by the user. `checkpoint`: automatic recovery checkpoint.
 * The `pre-*` kinds are automatic protection taken before a risky action.
 */
export type HistoryKind = 'manual' | 'checkpoint' | 'pre-delete' | 'pre-restore' | 'pre-conflict';
export const HISTORY_KINDS: readonly HistoryKind[] = ['manual', 'checkpoint', 'pre-delete', 'pre-restore', 'pre-conflict'];

export interface HistoryRecord {
  id: string;
  kind: HistoryKind;
  /** ISO 8601 time the record was written. */
  createdAt: string;
  description: string;
  /** The project name at the time, for display. */
  projectName: string;
  /** Session revision captured, when the record came from a live session. */
  revision?: number;
  /** SHA-256 (hex) of `content`. */
  sha256: string;
  /** Size of the stored record entry. */
  bytes: number;
}

export interface HistoryIndexFile {
  format: typeof HISTORY_INDEX_FORMAT;
  version: typeof HISTORY_STORE_VERSION;
  projectId: string;
  records: HistoryRecord[];
  /** Legacy history locations already imported (legacyHistory.ts). */
  importedLegacy?: string[];
}

/** The first line of a record entry; the project file text follows the newline. */
export interface HistoryRecordHeader {
  format: typeof HISTORY_RECORD_FORMAT;
  version: typeof HISTORY_STORE_VERSION;
  projectId: string;
  record: HistoryRecord;
}

export interface NewHistoryRecord {
  kind: HistoryKind;
  description?: string;
  projectName: string;
  content: string;
  revision?: number;
  /** Original time of an imported record; new records use the current time. */
  createdAt?: string;
}

/** A damaged history entry found by this call (A08.03). */
export interface HistoryProblem {
  /** The entry name within the project's history, such as `index.json`. */
  entry: string;
  reason: string;
  /** Where the original bytes were moved, unchanged, for inspection. */
  quarantinedAs?: string;
}

export interface HistoryListing {
  records: HistoryRecord[];
  importedLegacy: string[];
  /** Damage found and set aside by this listing. */
  problems: HistoryProblem[];
  /**
   * Everything set aside for this project so far, including by earlier
   * listings. Non-empty means history was damaged: it is never shown as empty.
   */
  quarantined: HistoryEntryInfo[];
  /** Records a session marker names (A08.05): retention never removes them. */
  pins: { recordId: string; sessionId: string }[];
}

/** One project's share of history storage (A08.08). */
export interface ProjectStorage {
  key: string;
  /** From the project's index; missing when the index cannot be read. */
  projectId?: string;
  projectName?: string;
  latestAt?: string;
  records: number;
  bytes: number;
  /** Bytes retention will never remove: manual snapshots, the latest checkpoint and pinned records. */
  protectedBytes: number;
  quarantined: number;
  quarantinedBytes: number;
  /** Session markers of other sessions that name this project's records (interrupted work). */
  recoveries: number;
  readable: boolean;
}

export interface StorageSummary {
  usedBytes: number;
  limitBytes: number;
  projects: ProjectStorage[];
}

/** A record whose data is damaged. It was set aside and cannot be restored. */
export class HistoryCorruptError extends Error {
  constructor(readonly recordId: string, readonly reason: string, readonly quarantinedAs?: string) {
    super(`History record ${recordId} is damaged (${reason}) and was set aside; it cannot be restored.`);
    this.name = 'HistoryCorruptError';
  }
}

/**
 * Retention (A08.02, P-08). Proposed defaults: the two latest recovery
 * checkpoints and up to 20 automatic snapshots per project, 500 MiB in total.
 * Manual snapshots and each project's latest checkpoint are protected: they
 * are never removed to make room. A write that cannot fit without removing
 * protected data is refused with `HistoryQuotaError` and changes nothing.
 */
export interface HistoryRetention {
  checkpointsPerProject: number;
  automaticPerProject: number;
  totalBytes: number;
}

export const DEFAULT_HISTORY_RETENTION: HistoryRetention = {
  checkpointsPerProject: 2,
  automaticPerProject: 20,
  totalBytes: 500 * 1024 * 1024,
};

/** The pre-action protection kinds; with `checkpoint`, these are the automatic records. */
export const isProtectiveKind = (kind: HistoryKind) => kind === 'pre-delete' || kind === 'pre-restore' || kind === 'pre-conflict';

/** A write that would need protected history removed. Nothing was written or removed. */
export class HistoryQuotaError extends Error {
  constructor(readonly neededBytes: number, readonly usedBytes: number, readonly limitBytes: number, readonly protectedBytes: number) {
    super(`History storage is full: ${formatBytes(usedBytes)} of ${formatBytes(limitBytes)} used, ${formatBytes(protectedBytes)} of it protected; `
      + `${formatBytes(neededBytes)} more is needed. Delete snapshots you no longer need.`);
    this.name = 'HistoryQuotaError';
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export interface HistoryStoreOptions {
  now?: () => Date;
  createId?: () => string;
  retention?: Partial<HistoryRetention>;
}

/** A record removed by retention, reported so callers can tell the user. */
/**
 * Session markers (A08.05). Each running window keeps one entry under
 * `_sessions/` naming the project it has open, its destination file, whether
 * it has unsaved work and its latest acknowledged recovery checkpoint. A clean
 * exit removes the entry; one left behind by an interrupted session is how the
 * next start finds work to offer. While a marker names a checkpoint, retention
 * never removes that record (it is pinned); only an explicit deletion does.
 */
export const SESSION_MARKER_FORMAT = 'uml-studio-session';
export const SESSIONS_KEY = '_sessions';
export const SESSION_ID_PATTERN = /^[A-Za-z0-9-]{1,80}$/;

export interface SessionCheckpoint {
  recordId: string;
  /** ISO time the checkpoint was stored. */
  at: string;
  revision?: number;
}

export interface SessionProject {
  projectId: string;
  projectName: string;
  /** The project file's name, when the project has one; never a path. */
  destination?: string;
  /** True while the project has changes that are not in its file. */
  unsaved: boolean;
  checkpoint?: SessionCheckpoint;
}

export interface SessionMarker {
  format: typeof SESSION_MARKER_FORMAT;
  version: typeof HISTORY_STORE_VERSION;
  sessionId: string;
  startedAt: string;
  updatedAt: string;
  project?: SessionProject;
}

export interface SessionListing {
  sessions: SessionMarker[];
  /** Damaged markers found by this call; they were set aside unchanged. */
  problems: HistoryProblem[];
}

export function sessionMarkerKey(sessionId: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error(`Invalid session ID: ${sessionId}`);
  return `${SESSIONS_KEY}/${sessionId}.json`;
}

export function parseSessionMarker(text: string, sessionId: string): SessionMarker | string {
  let json: unknown;
  try { json = JSON.parse(text); } catch { return 'it is not valid JSON'; }
  if (!isPlainObject(json) || json.format !== SESSION_MARKER_FORMAT || json.version !== HISTORY_STORE_VERSION) return 'it is not a session marker';
  if (json.sessionId !== sessionId) return 'it names another session';
  if (typeof json.startedAt !== 'string' || typeof json.updatedAt !== 'string') return 'its times are missing';
  const project = json.project;
  if (project !== undefined) {
    if (!isPlainObject(project) || typeof project.projectId !== 'string' || project.projectId.length === 0
      || typeof project.projectName !== 'string' || typeof project.unsaved !== 'boolean'
      || (project.destination !== undefined && typeof project.destination !== 'string')) return 'its project is malformed';
    const checkpoint = project.checkpoint;
    if (checkpoint !== undefined && (!isPlainObject(checkpoint) || typeof checkpoint.recordId !== 'string'
      || typeof checkpoint.at !== 'string' || (checkpoint.revision !== undefined && typeof checkpoint.revision !== 'number'))) {
      return 'its checkpoint is malformed';
    }
  }
  return json as unknown as SessionMarker;
}

const STORAGE_KEY = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,79}$/;
function checkStorageKey(key: string): string {
  if (!STORAGE_KEY.test(key)) throw new Error(`Invalid project history key: ${key}`);
  return key;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export interface PrunedRecord {
  projectId: string;
  record: HistoryRecord;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Keys starting with `_` are reserved for the store's own entries (`_sessions`).
const SAFE_PROJECT_KEY = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;

/** A file-name-safe key for a project ID; other IDs (and IDs starting with `_`) are hashed. */
export async function projectKey(projectId: string): Promise<string> {
  if (projectId.length === 0) throw new Error('A project ID is required for history');
  return SAFE_PROJECT_KEY.test(projectId) ? projectId : `h-${(await sha256Hex(projectId)).slice(0, 48)}`;
}

function defaultRecordId(now: Date): string {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `r-${now.getTime().toString(36)}-${random}`;
}

const byNewest = (a: HistoryRecord, b: HistoryRecord) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);

export class HistoryStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => Date;
  private readonly createId: (now: Date) => string;
  readonly retention: HistoryRetention;
  /** Records removed by retention during the last `put`. */
  lastPruned: PrunedRecord[] = [];

  constructor(readonly backend: HistoryBackend, options: HistoryStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ? () => options.createId!() : defaultRecordId;
    this.retention = { ...DEFAULT_HISTORY_RETENTION, ...options.retention };
  }

  get location(): HistoryLocation {
    return this.backend.location;
  }

  /** Operations run one at a time, so index updates never interleave. */
  protected exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Write a record and add it to the project's index. Resolves once both are stored. */
  put(projectId: string, input: NewHistoryRecord): Promise<HistoryRecord> {
    return this.exclusive(async () => {
      const key = await projectKey(projectId);
      const now = this.now();
      const record: HistoryRecord = {
        id: this.createId(now),
        kind: input.kind,
        createdAt: input.createdAt ?? now.toISOString(),
        description: input.description ?? '',
        projectName: input.projectName,
        ...(input.revision === undefined ? {} : { revision: input.revision }),
        sha256: await sha256Hex(input.content),
        bytes: 0,
      };
      const file = encodeRecord(projectId, record, input.content);
      record.bytes = file.bytes;
      const index = await this.loadIndex(projectId, key, []);
      // Retention runs before the write and removes only unprotected records.
      const pruned = await this.planRetention(key, index, record, this.backend.measure(file.text));
      // Keep the victims' bytes until the new record is acknowledged, so a failed
      // write (for example a browser quota) does not cost existing restore points.
      const removed: { key: string; record: HistoryRecord; text: string }[] = [];
      try {
        for (const victim of pruned) {
          const text = await this.backend.read(`${victim.key}/${victim.record.id}.json`);
          await this.removeRecord(victim.key, victim.record.id, victim.key === key ? index : undefined);
          if (text !== null) removed.push({ key: victim.key, record: victim.record, text });
        }
        await this.backend.write(`${key}/${record.id}.json`, file.text);
        index.records = [record, ...index.records.filter((entry) => entry.id !== record.id)].sort(byNewest);
        try {
          await this.writeIndex(key, index);
        } catch (error) {
          // Not acknowledged: take the record back out so it is not left for every later call to repair.
          index.records = index.records.filter((entry) => entry.id !== record.id);
          await this.backend.remove(`${key}/${record.id}.json`).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        // Put the pruned records back. Their entries are self-describing, so an
        // index that cannot be rewritten now finds them again on the next load.
        for (const victim of removed) {
          await this.backend.write(`${victim.key}/${victim.record.id}.json`, victim.text).catch(() => undefined);
          if (victim.key === key) index.records = [...index.records, victim.record].sort(byNewest);
        }
        if (removed.some((victim) => victim.key === key)) await this.writeIndex(key, index).catch(() => undefined);
        throw error;
      }
      // Older checkpoints beyond the kept number go once the new one is stored,
      // except one a session marker still names (an interrupted session's work).
      const pinned = await this.pinnedRecords();
      const later = index.records.filter((entry) => entry.kind === 'checkpoint').slice(this.retention.checkpointsPerProject)
        .filter((entry) => !pinned.has(`${key}/${entry.id}`));
      for (const old of later) await this.removeRecord(key, old.id, index);
      this.lastPruned = [
        ...pruned.map((victim) => ({ projectId: victim.projectId, record: victim.record })),
        ...later.map((old) => ({ projectId, record: old })),
      ];
      return { ...record };
    });
  }

  /**
   * The project's records, newest first. Damaged entries are moved aside
   * unchanged and reported (A08.03); valid records stay listed, and records
   * the index lost are found again from their own headers.
   */
  list(projectId: string): Promise<HistoryListing> {
    return this.exclusive(async () => {
      const key = await projectKey(projectId);
      const problems: HistoryProblem[] = [];
      const index = await this.loadIndex(projectId, key, problems);
      return {
        records: index.records.map((record) => ({ ...record })),
        importedLegacy: [...(index.importedLegacy ?? [])],
        problems,
        quarantined: (await this.backend.list(`${key}/quarantine/`)).map((entry) => ({ ...entry, key: entry.key.slice(key.length + 1) })),
        pins: await this.pinsOf(key),
      };
    });
  }

  /**
   * The stored project file text of one record, after checking its header and
   * checksum. A damaged record is set aside and `HistoryCorruptError` thrown, so
   * it can never replace an open project.
   */
  read(projectId: string, recordId: string): Promise<string> {
    return this.exclusive(async () => {
      const key = await projectKey(projectId);
      const index = await this.loadIndex(projectId, key, []);
      const record = index.records.find((entry) => entry.id === recordId);
      if (!record) throw new Error(`History record not found: ${recordId}`);
      const text = await this.backend.read(`${key}/${record.id}.json`);
      const checked = text === null ? 'its data is missing' : await checkRecordEntry(text, projectId, record.id, record.sha256);
      if (typeof checked !== 'string') return checked.content;
      let quarantinedAs: string | undefined;
      if (text !== null) quarantinedAs = await this.quarantine(key, `${record.id}.json`);
      index.records = index.records.filter((entry) => entry.id !== record.id);
      await this.writeIndex(key, index).catch(() => undefined);
      throw new HistoryCorruptError(record.id, checked, quarantinedAs);
    });
  }

  /** Delete one record and its data. */
  remove(projectId: string, recordId: string): Promise<void> {
    return this.exclusive(async () => {
      const key = await projectKey(projectId);
      const index = await this.loadIndex(projectId, key, []);
      if (!index.records.some((entry) => entry.id === recordId)) throw new Error(`History record not found: ${recordId}`);
      index.records = index.records.filter((entry) => entry.id !== recordId);
      try {
        await this.writeIndex(key, index);
        await this.backend.remove(`${key}/${recordId}.json`);
      } catch {
        // Storage full: free the data first, then shrink the index. If the index still
        // cannot be written, the next listing drops the entry whose data is gone.
        await this.backend.remove(`${key}/${recordId}.json`);
        await this.writeIndex(key, index).catch(() => undefined);
      }
    });
  }

  /** Remember that a legacy history location was imported for this project. */
  markLegacyImported(projectId: string, location: string): Promise<void> {
    return this.exclusive(async () => {
      const key = await projectKey(projectId);
      const index = await this.loadIndex(projectId, key, []);
      index.importedLegacy = [...new Set([...(index.importedLegacy ?? []), location])];
      await this.writeIndex(key, index);
    });
  }

  /** Store this session's marker, replacing the previous one. */
  writeSession(marker: SessionMarker): Promise<void> {
    return this.exclusive(async () => {
      await this.backend.write(sessionMarkerKey(marker.sessionId), JSON.stringify(marker));
    });
  }

  /** Remove a session's marker; the records it pinned stay, unpinned. */
  removeSession(sessionId: string): Promise<void> {
    return this.exclusive(async () => { await this.backend.remove(sessionMarkerKey(sessionId)); });
  }

  /** Every stored session marker. A damaged one is set aside under `_sessions/quarantine/` and reported. */
  listSessions(): Promise<SessionListing> {
    return this.exclusive(async () => {
      const { markers, damaged } = await this.readSessions();
      const problems: HistoryProblem[] = [];
      for (const { name, reason } of damaged) {
        problems.push({ entry: `${SESSIONS_KEY}/${name}`, reason, quarantinedAs: await this.quarantine(SESSIONS_KEY, name) });
      }
      return { sessions: markers, problems };
    });
  }

  private async readSessions(): Promise<{ markers: SessionMarker[]; damaged: { name: string; reason: string }[] }> {
    const markers: SessionMarker[] = [];
    const damaged: { name: string; reason: string }[] = [];
    for (const entry of await this.backend.list(`${SESSIONS_KEY}/`)) {
      const name = entry.key.slice(SESSIONS_KEY.length + 1);
      if (name.startsWith('quarantine/')) continue;
      const id = name.endsWith('.json') ? name.slice(0, -'.json'.length) : '';
      const text = await this.backend.read(entry.key);
      if (text === null) continue;
      const parsed = SESSION_ID_PATTERN.test(id) ? parseSessionMarker(text, id) : 'its name is not a session ID';
      if (typeof parsed === 'string') damaged.push({ name, reason: parsed });
      else markers.push(parsed);
    }
    return { markers, damaged };
  }

  private async pinsOf(key: string): Promise<{ recordId: string; sessionId: string }[]> {
    const pins: { recordId: string; sessionId: string }[] = [];
    for (const marker of (await this.readSessions()).markers) {
      const project = marker.project;
      if (project?.checkpoint && await projectKey(project.projectId) === key) pins.push({ recordId: project.checkpoint.recordId, sessionId: marker.sessionId });
    }
    return pins;
  }

  /**
   * After an explicit deletion: remove the markers of other sessions that named
   * the record, so their (now gone) work is no longer offered for recovery.
   */
  releasePins(projectId: string, recordId: string, keepSessionId?: string): Promise<void> {
    return this.exclusive(async () => {
      const key = await projectKey(projectId);
      for (const pin of await this.pinsOf(key)) {
        if (pin.recordId === recordId && pin.sessionId !== keepSessionId) await this.backend.remove(sessionMarkerKey(pin.sessionId));
      }
    });
  }

  /** Every project's share of storage, for the management view (A08.08). Reads only; repairs nothing. */
  storageSummary(currentSessionId?: string): Promise<StorageSummary> {
    return this.exclusive(async () => {
      const entries = await this.backend.list();
      const pinned = await this.pinnedRecords();
      const markers = (await this.readSessions()).markers;
      const byKey = new Map<string, HistoryEntryInfo[]>();
      for (const entry of entries) {
        const key = entry.key.split('/')[0];
        if (key.startsWith('_')) continue;
        byKey.set(key, [...(byKey.get(key) ?? []), entry]);
      }
      const projects: ProjectStorage[] = [];
      for (const [key, own] of byKey) {
        const index = await this.tryReadIndex(key);
        const sizes = new Map(own.map((entry) => [entry.key, entry.bytes]));
        const quarantined = own.filter((entry) => entry.key.startsWith(`${key}/quarantine/`));
        const latestCheckpoint = index?.records.filter((entry) => entry.kind === 'checkpoint').sort(byNewest)[0];
        const protectedBytes = (index?.records ?? [])
          .filter((entry) => entry.kind === 'manual' || entry === latestCheckpoint || pinned.has(`${key}/${entry.id}`))
          .reduce((sum, entry) => sum + (sizes.get(`${key}/${entry.id}.json`) ?? 0), 0);
        let recoveries = 0;
        for (const marker of markers) {
          if (marker.sessionId !== currentSessionId && marker.project?.unsaved && marker.project.checkpoint
            && await projectKey(marker.project.projectId) === key) recoveries++;
        }
        const newest = index?.records.slice().sort(byNewest)[0];
        projects.push({
          key,
          ...(index ? { projectId: index.projectId } : {}),
          ...(newest ? { projectName: newest.projectName, latestAt: newest.createdAt } : {}),
          records: index?.records.length ?? 0,
          bytes: own.reduce((sum, entry) => sum + entry.bytes, 0),
          protectedBytes,
          quarantined: quarantined.length,
          quarantinedBytes: quarantined.reduce((sum, entry) => sum + entry.bytes, 0),
          recoveries,
          readable: index !== null,
        });
      }
      projects.sort((a, b) => b.bytes - a.bytes || a.key.localeCompare(b.key));
      return { usedBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0), limitBytes: this.retention.totalBytes, projects };
    });
  }

  /** Delete the damaged items set aside for a project (A08.08). Explicit only; nothing else is touched. */
  removeQuarantined(key: string): Promise<number> {
    return this.exclusive(async () => {
      const entries = await this.backend.list(`${checkStorageKey(key)}/quarantine/`);
      for (const entry of entries) await this.backend.remove(entry.key);
      return entries.length;
    });
  }

  /**
   * Delete all history of one project, including protected snapshots and
   * recovery copies of other sessions (their markers go too). Explicit only.
   */
  removeProjectHistory(key: string, keepSessionId?: string): Promise<void> {
    return this.exclusive(async () => {
      checkStorageKey(key);
      for (const marker of (await this.readSessions()).markers) {
        if (marker.sessionId !== keepSessionId && marker.project && await projectKey(marker.project.projectId) === key) {
          await this.backend.remove(sessionMarkerKey(marker.sessionId));
        }
      }
      // Records before the index, so an interruption leaves an index the next listing repairs.
      const entries = await this.backend.list(`${key}/`);
      for (const entry of entries.filter((item) => item.key !== `${key}/index.json`)) await this.backend.remove(entry.key);
      await this.backend.remove(`${key}/index.json`);
    });
  }

  /** `<project key>/<record id>` of every checkpoint a session marker names; retention keeps them. */
  private async pinnedRecords(): Promise<Set<string>> {
    const pinned = new Set<string>();
    for (const marker of (await this.readSessions()).markers) {
      const project = marker.project;
      if (project?.checkpoint) pinned.add(`${await projectKey(project.projectId)}/${project.checkpoint.recordId}`);
    }
    return pinned;
  }

  /** Bytes used by all history on this backend, and per project key. */
  async usage(): Promise<{ totalBytes: number; byProject: Record<string, number> }> {
    const entries = await this.backend.list();
    const byProject: Record<string, number> = {};
    let totalBytes = 0;
    for (const entry of entries) {
      totalBytes += entry.bytes;
      const project = entry.key.split('/')[0];
      byProject[project] = (byProject[project] ?? 0) + entry.bytes;
    }
    return { totalBytes, byProject };
  }

  /**
   * Which unprotected records must go before `record` is written: the oldest
   * automatic snapshots beyond the per-project count, then the oldest
   * unprotected records of any project until the total fits. Throws
   * `HistoryQuotaError` (and removes nothing) when protected data leaves no room.
   */
  private async planRetention(key: string, index: HistoryIndexFile, record: HistoryRecord, storedBytes: number): Promise<PlannedRemoval[]> {
    const planned: PlannedRemoval[] = [];
    const pinned = await this.pinnedRecords();
    const isPinned = (projectKeyValue: string, entry: HistoryRecord) => pinned.has(`${projectKeyValue}/${entry.id}`);
    if (isProtectiveKind(record.kind)) {
      const automatic = index.records.filter((entry) => isProtectiveKind(entry.kind) && !isPinned(key, entry)).sort(byNewest);
      for (const old of automatic.slice(Math.max(0, this.retention.automaticPerProject - 1))) {
        planned.push({ key, projectId: index.projectId, record: old });
      }
    }
    const entries = await this.backend.list();
    const used = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    // Sizes as the backend counts them (UTF-16 in a browser), never mixed with UTF-8 record sizes.
    const sizes = new Map(entries.map((entry) => [entry.key, entry.bytes]));
    const sizeOf = (victim: PlannedRemoval) => sizes.get(`${victim.key}/${victim.record.id}.json`) ?? 0;
    const plannedBytes = () => planned.reduce((sum, victim) => sum + sizeOf(victim), 0);
    // The index grows by about one record's metadata; leave room for it.
    const needed = storedBytes + this.backend.measure(' '.repeat(1024));
    if (used - plannedBytes() + needed <= this.retention.totalBytes) return planned;

    const candidates: PlannedRemoval[] = [];
    // `_`-prefixed keys are the store's own entries, not projects.
    const projects = new Set(entries.map((entry) => entry.key.split('/')[0]).filter((name) => !name.startsWith('_')));
    for (const other of projects) {
      const otherIndex = other === key ? index : await this.tryReadIndex(other);
      if (!otherIndex) continue; // an unreadable index is never pruned from
      const latestCheckpoint = otherIndex.records.filter((entry) => entry.kind === 'checkpoint').sort(byNewest)[0];
      for (const entry of otherIndex.records) {
        if (entry.kind === 'manual' || entry === latestCheckpoint || isPinned(other, entry)) continue;
        if (planned.some((victim) => victim.key === other && victim.record.id === entry.id)) continue;
        candidates.push({ key: other, projectId: otherIndex.projectId, record: entry });
      }
    }
    candidates.sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt) || a.record.id.localeCompare(b.record.id));
    for (const candidate of candidates) {
      if (used - plannedBytes() + needed <= this.retention.totalBytes) break;
      planned.push(candidate);
    }
    if (used - plannedBytes() + needed > this.retention.totalBytes) {
      // Every removable record is planned by now; the rest is protected.
      throw new HistoryQuotaError(needed, used, this.retention.totalBytes, used - plannedBytes());
    }
    return planned;
  }

  /** Remove one record: index first, so an interrupted removal leaves an unindexed record, not a dangling entry. */
  private async removeRecord(key: string, recordId: string, index?: HistoryIndexFile): Promise<void> {
    const target = index ?? await this.tryReadIndex(key);
    if (target) {
      target.records = target.records.filter((entry) => entry.id !== recordId);
      await this.writeIndex(key, target);
    }
    await this.backend.remove(`${key}/${recordId}.json`);
  }

  /** Another project's index, or null when it is missing or damaged (then nothing is pruned from it). */
  private async tryReadIndex(key: string): Promise<HistoryIndexFile | null> {
    try {
      const text = await this.backend.read(`${key}/index.json`);
      if (text === null) return null;
      const json = JSON.parse(text) as { projectId?: unknown } | null;
      if (typeof json?.projectId !== 'string') return null;
      const parsed = parseIndex(text, json.projectId);
      return typeof parsed === 'string' ? null : parsed;
    } catch {
      return null;
    }
  }

  /**
   * The project's index, checked against the stored entries (A08.03). A damaged
   * index is set aside and rebuilt from the record headers; a record the index
   * does not name is checked and added back, or set aside when damaged; an
   * index entry whose data is gone is dropped and a note of it kept. Every
   * finding is appended to `problems`.
   */
  private async loadIndex(projectId: string, key: string, problems: HistoryProblem[]): Promise<HistoryIndexFile> {
    const text = await this.backend.read(`${key}/index.json`);
    let index = emptyIndex(projectId);
    let changed = false;
    if (text !== null) {
      const parsed = parseIndex(text, projectId);
      if (typeof parsed === 'string') {
        problems.push({ entry: 'index.json', reason: parsed, quarantinedAs: await this.quarantine(key, 'index.json') });
        changed = true;
      } else index = parsed;
    }
    const stored = new Set((await this.backend.list(`${key}/`))
      .map((entry) => entry.key.slice(key.length + 1))
      .filter((name) => !name.startsWith('quarantine/') && name !== 'index.json'));

    const kept: HistoryRecord[] = [];
    for (const record of index.records) {
      if (stored.delete(`${record.id}.json`)) {
        kept.push(record);
        continue;
      }
      changed = true;
      const note = await this.quarantineNote(key, `${record.id}.missing.json`, JSON.stringify({ missing: record }));
      problems.push({ entry: `${record.id}.json`, reason: 'its data is missing', quarantinedAs: note });
    }
    for (const name of stored) {
      changed = true;
      const entryText = await this.backend.read(`${key}/${name}`);
      const id = name.endsWith('.json') ? name.slice(0, -'.json'.length) : '';
      const checked = entryText === null ? 'its data is missing' : await checkRecordEntry(entryText, projectId, id);
      if (typeof checked === 'string') {
        problems.push({ entry: name, reason: checked, quarantinedAs: entryText === null ? undefined : await this.quarantine(key, name) });
      } else kept.push(checked.record);
    }
    index.records = kept.sort(byNewest);
    // A repair that cannot be stored (storage full) is used as is and tried again
    // next time, so stored history stays readable and deletable.
    if (changed) await this.writeIndex(key, index).catch(() => undefined);
    return index;
  }

  /** Move an entry, bytes unchanged, under `quarantine/`; returns its new name. */
  private async quarantine(key: string, name: string): Promise<string | undefined> {
    const target = `quarantine/${this.now().getTime()}-${name}`;
    try {
      await this.backend.move(`${key}/${name}`, `${key}/${target}`);
      return target;
    } catch {
      // Left in place (storage full); it stays excluded and is reported again next time.
      return undefined;
    }
  }

  private async quarantineNote(key: string, name: string, content: string): Promise<string | undefined> {
    const target = `quarantine/${this.now().getTime()}-${name}`;
    try {
      await this.backend.write(`${key}/${target}`, content);
      return target;
    } catch {
      return undefined;
    }
  }

  protected async writeIndex(key: string, index: HistoryIndexFile): Promise<void> {
    await this.backend.write(`${key}/index.json`, JSON.stringify(index));
  }
}

const RECORD_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,100}$/;
const SHA256 = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is HistoryRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && RECORD_ID.test(record.id)
    && HISTORY_KINDS.includes(record.kind as HistoryKind)
    && typeof record.createdAt === 'string' && !Number.isNaN(Date.parse(record.createdAt))
    && typeof record.description === 'string' && typeof record.projectName === 'string'
    && typeof record.sha256 === 'string' && SHA256.test(record.sha256)
    && Number.isSafeInteger(record.bytes) && (record.bytes as number) >= 0
    && (record.revision === undefined || (Number.isSafeInteger(record.revision) && (record.revision as number) >= 0));
}

/** The index, or why it cannot be used. */
function parseIndex(text: string, projectId: string): HistoryIndexFile | string {
  let json: unknown;
  try { json = JSON.parse(text); } catch { return 'the index is not valid JSON'; }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return 'the index is not an object';
  const index = json as Record<string, unknown>;
  if (index.format !== HISTORY_INDEX_FORMAT) return 'the index has an unknown format';
  if (index.version !== HISTORY_STORE_VERSION) return `the index has unsupported version ${String(index.version)}`;
  if (index.projectId !== projectId) return 'the index belongs to another project';
  if (!Array.isArray(index.records) || !index.records.every(isRecord)) return 'the index lists a malformed record';
  if (new Set(index.records.map((record) => record.id)).size !== index.records.length) return 'the index lists a record twice';
  if (index.importedLegacy !== undefined && !(Array.isArray(index.importedLegacy) && index.importedLegacy.every((item) => typeof item === 'string'))) {
    return 'the index has a malformed import list';
  }
  return json as HistoryIndexFile;
}

/** A record entry's header and content, or why it cannot be trusted. */
async function checkRecordEntry(text: string, projectId: string, id: string, expectedSha?: string):
  Promise<{ record: HistoryRecord; content: string } | string> {
  const newline = text.indexOf('\n');
  if (newline < 0) return 'the record has no header';
  let header: unknown;
  try { header = JSON.parse(text.slice(0, newline)); } catch { return 'the record header is not valid JSON'; }
  const value = header as Partial<HistoryRecordHeader> | null;
  if (!value || value.format !== HISTORY_RECORD_FORMAT || value.version !== HISTORY_STORE_VERSION) return 'the record has an unknown format';
  if (value.projectId !== projectId) return 'the record belongs to another project';
  if (!isRecord(value.record) || value.record.id !== id) return 'the record header is malformed';
  const content = text.slice(newline + 1);
  const sha = await sha256Hex(content);
  if (sha !== value.record.sha256 || (expectedSha !== undefined && sha !== expectedSha)) return 'the content does not match its checksum';
  return { record: value.record, content };
}

interface PlannedRemoval {
  key: string;
  projectId: string;
  record: HistoryRecord;
}

export function emptyIndex(projectId: string): HistoryIndexFile {
  return { format: HISTORY_INDEX_FORMAT, version: HISTORY_STORE_VERSION, projectId, records: [] };
}

/**
 * The record entry's text: a JSON header line, then the content unchanged (no
 * escaping, so a record costs about what the project file costs). `bytes` is
 * stored inside the header, so the size is found by encoding until the number
 * it contains matches (at most a few rounds).
 */
function encodeRecord(projectId: string, record: HistoryRecord, content: string): { text: string; bytes: number } {
  const contentBytes = byteLength(content) + 1;
  let bytes = record.bytes;
  for (;;) {
    const header: HistoryRecordHeader = {
      format: HISTORY_RECORD_FORMAT, version: HISTORY_STORE_VERSION, projectId, record: { ...record, bytes },
    };
    const line = JSON.stringify(header);
    const size = byteLength(line) + contentBytes;
    if (size === bytes) return { text: `${line}\n${content}`, bytes };
    bytes = size;
  }
}
