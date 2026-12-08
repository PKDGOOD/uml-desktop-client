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

import { byteLength, type HistoryBackend, type HistoryLocation } from './historyBackend';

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

export interface HistoryListing {
  records: HistoryRecord[];
  importedLegacy: string[];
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
export interface PrunedRecord {
  projectId: string;
  record: HistoryRecord;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const SAFE_PROJECT_KEY = /^[A-Za-z0-9_-]{1,64}$/;

/** A file-name-safe key for a project ID; other IDs are hashed. */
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
      const index = await this.readIndex(projectId, key);
      // Retention runs before the write and removes only unprotected records.
      const pruned = await this.planRetention(key, index, record);
      for (const victim of pruned) await this.removeRecord(victim.key, victim.record.id, victim.key === key ? index : undefined);
      await this.backend.write(`${key}/${record.id}.json`, file.text);
      index.records = [record, ...index.records.filter((entry) => entry.id !== record.id)].sort(byNewest);
      await this.writeIndex(key, index);
      // Older checkpoints beyond the kept number go once the new one is stored.
      const later = index.records.filter((entry) => entry.kind === 'checkpoint').slice(this.retention.checkpointsPerProject);
      for (const old of later) await this.removeRecord(key, old.id, index);
      this.lastPruned = [
        ...pruned.map((victim) => ({ projectId: victim.projectId, record: victim.record })),
        ...later.map((old) => ({ projectId, record: old })),
      ];
      return { ...record };
    });
  }

  /** The project's records, newest first. */
  list(projectId: string): Promise<HistoryListing> {
    return this.exclusive(async () => {
      const key = await projectKey(projectId);
      const index = await this.readIndex(projectId, key);
      return { records: index.records.map((record) => ({ ...record })), importedLegacy: [...(index.importedLegacy ?? [])] };
    });
  }

  /** The stored project file text of one record. */
  read(projectId: string, recordId: string): Promise<string> {
    return this.exclusive(async () => {
      const key = await projectKey(projectId);
      const index = await this.readIndex(projectId, key);
      const record = index.records.find((entry) => entry.id === recordId);
      if (!record) throw new Error(`History record not found: ${recordId}`);
      const text = await this.backend.read(`${key}/${record.id}.json`);
      if (text === null) throw new Error(`History record data is missing: ${recordId}`);
      return text.slice(text.indexOf('\n') + 1);
    });
  }

  /** Delete one record and its data. */
  remove(projectId: string, recordId: string): Promise<void> {
    return this.exclusive(async () => {
      const key = await projectKey(projectId);
      const index = await this.readIndex(projectId, key);
      if (!index.records.some((entry) => entry.id === recordId)) throw new Error(`History record not found: ${recordId}`);
      index.records = index.records.filter((entry) => entry.id !== recordId);
      await this.writeIndex(key, index);
      await this.backend.remove(`${key}/${recordId}.json`);
    });
  }

  /** Remember that a legacy history location was imported for this project. */
  markLegacyImported(projectId: string, location: string): Promise<void> {
    return this.exclusive(async () => {
      const key = await projectKey(projectId);
      const index = await this.readIndex(projectId, key);
      index.importedLegacy = [...new Set([...(index.importedLegacy ?? []), location])];
      await this.writeIndex(key, index);
    });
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
  private async planRetention(key: string, index: HistoryIndexFile, record: HistoryRecord): Promise<PlannedRemoval[]> {
    const planned: PlannedRemoval[] = [];
    if (isProtectiveKind(record.kind)) {
      const automatic = index.records.filter((entry) => isProtectiveKind(entry.kind)).sort(byNewest);
      for (const old of automatic.slice(Math.max(0, this.retention.automaticPerProject - 1))) {
        planned.push({ key, projectId: index.projectId, record: old });
      }
    }
    const entries = await this.backend.list();
    const used = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    const plannedBytes = () => planned.reduce((sum, victim) => sum + victim.record.bytes, 0);
    // The index grows by about one record's metadata; leave room for it.
    const needed = record.bytes + 1024;
    if (used - plannedBytes() + needed <= this.retention.totalBytes) return planned;

    const candidates: PlannedRemoval[] = [];
    const projects = new Set(entries.map((entry) => entry.key.split('/')[0]));
    for (const other of projects) {
      const otherIndex = other === key ? index : await this.tryReadIndex(other);
      if (!otherIndex) continue; // an unreadable index is never pruned from
      const latestCheckpoint = otherIndex.records.filter((entry) => entry.kind === 'checkpoint').sort(byNewest)[0];
      for (const entry of otherIndex.records) {
        if (entry.kind === 'manual' || entry === latestCheckpoint) continue;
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

  private async tryReadIndex(key: string): Promise<HistoryIndexFile | null> {
    try {
      const text = await this.backend.read(`${key}/index.json`);
      return text === null ? null : JSON.parse(text) as HistoryIndexFile;
    } catch {
      return null;
    }
  }

  protected async readIndex(projectId: string, key: string): Promise<HistoryIndexFile> {
    const text = await this.backend.read(`${key}/index.json`);
    if (text === null) return emptyIndex(projectId);
    return JSON.parse(text) as HistoryIndexFile;
  }

  protected async writeIndex(key: string, index: HistoryIndexFile): Promise<void> {
    await this.backend.write(`${key}/index.json`, JSON.stringify(index));
  }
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
