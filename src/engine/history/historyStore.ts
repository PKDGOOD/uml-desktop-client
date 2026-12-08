// =============================================================================
// Device history store (A08.01)
//
// Versioned history records keyed by the durable project ID (ADR 0001 §3).
// Each record is one self-describing entry: its metadata, a SHA-256 of the
// stored project file text, and that text. The per-project index lists the
// records for fast display; it can always be rebuilt from the records.
//
//   <project key>/index.json        { format, version, projectId, records }
//   <project key>/<record id>.json  { format, version, projectId, record, content }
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

export interface HistoryRecordFile {
  format: typeof HISTORY_RECORD_FORMAT;
  version: typeof HISTORY_STORE_VERSION;
  projectId: string;
  record: HistoryRecord;
  /** The project file text (schema 2, or schema 1 for imported legacy history). */
  content: string;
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

export interface HistoryStoreOptions {
  now?: () => Date;
  createId?: () => string;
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

  constructor(readonly backend: HistoryBackend, options: HistoryStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ? () => options.createId!() : defaultRecordId;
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
      await this.backend.write(`${key}/${record.id}.json`, file.text);
      const index = await this.readIndex(projectId, key);
      index.records = [record, ...index.records.filter((entry) => entry.id !== record.id)].sort(byNewest);
      await this.writeIndex(key, index);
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
      return (JSON.parse(text) as HistoryRecordFile).content;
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

  protected async readIndex(projectId: string, key: string): Promise<HistoryIndexFile> {
    const text = await this.backend.read(`${key}/index.json`);
    if (text === null) return emptyIndex(projectId);
    return JSON.parse(text) as HistoryIndexFile;
  }

  protected async writeIndex(key: string, index: HistoryIndexFile): Promise<void> {
    await this.backend.write(`${key}/index.json`, JSON.stringify(index));
  }
}

export function emptyIndex(projectId: string): HistoryIndexFile {
  return { format: HISTORY_INDEX_FORMAT, version: HISTORY_STORE_VERSION, projectId, records: [] };
}

/**
 * The record entry's text. `bytes` is stored inside the entry, so the size is
 * found by encoding until the number it contains matches (at most a few rounds).
 */
function encodeRecord(projectId: string, record: HistoryRecord, content: string): { text: string; bytes: number } {
  let bytes = record.bytes;
  for (;;) {
    const file: HistoryRecordFile = {
      format: HISTORY_RECORD_FORMAT, version: HISTORY_STORE_VERSION, projectId, record: { ...record, bytes }, content,
    };
    const text = JSON.stringify(file);
    const size = byteLength(text);
    if (size === bytes) return { text, bytes };
    bytes = size;
  }
}
