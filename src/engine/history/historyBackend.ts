// =============================================================================
// Device history storage backends (A08.01)
//
// The history store (historyStore.ts) keeps its data as named text entries.
// A backend only stores and lists them; it knows nothing about projects,
// records or retention. The desktop app uses a directory under the app's user
// data folder (electron/historyStorage.ts, reached over IPC); the browser
// evaluation mode uses localStorage; tests use memory.
// =============================================================================

/** One stored entry and its size in bytes as the backend counts them. */
export interface HistoryEntryInfo {
  key: string;
  bytes: number;
}

/** Where the data lives, so the UI never claims more durability than it has. */
export type HistoryLocation = 'device' | 'browser' | 'memory';

export interface HistoryBackend {
  readonly location: HistoryLocation;
  /** The entry's text, or null when it does not exist. */
  read(key: string): Promise<string | null>;
  /** Replace the entry as a whole: a reader sees the old text or the new text. */
  write(key: string, content: string): Promise<void>;
  /** Delete the entry; deleting a missing entry is not an error. */
  remove(key: string): Promise<void>;
  /** Rename an entry without reading or changing its bytes. */
  move(from: string, to: string): Promise<void>;
  /** Every entry under `prefix` (all entries when omitted). */
  list(prefix?: string): Promise<HistoryEntryInfo[]>;
  /** The size `list` would report for an entry holding `content`, so retention compares like with like. */
  measure(content: string): number;
}

/**
 * Keys are `<project key>/<name>` or `<project key>/quarantine/<name>`, made of
 * letters, digits, `_`, `-` and `.` only. The desktop main process checks the
 * same pattern before it touches the file system.
 */
export const HISTORY_KEY_PATTERN = /^[A-Za-z0-9_-]{1,80}(?:\/quarantine)?\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}$/;

export function checkHistoryKey(key: string): string {
  if (!HISTORY_KEY_PATTERN.test(key) || key.includes('..')) throw new Error(`Invalid history key: ${key}`);
  return key;
}

const utf8 = new TextEncoder();
export const byteLength = (text: string): number => utf8.encode(text).length;

/** In-memory backend for tests and for sessions without any device storage. */
export function memoryHistoryBackend(entries = new Map<string, string>()): HistoryBackend & { entries: Map<string, string> } {
  return {
    location: 'memory',
    entries,
    async read(key) { return entries.get(checkHistoryKey(key)) ?? null; },
    async write(key, content) { entries.set(checkHistoryKey(key), content); },
    async remove(key) { entries.delete(checkHistoryKey(key)); },
    async move(from, to) {
      const value = entries.get(checkHistoryKey(from));
      if (value === undefined) throw new Error(`History entry is missing: ${from}`);
      entries.set(checkHistoryKey(to), value);
      entries.delete(from);
    },
    async list(prefix = '') {
      return [...entries].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, bytes: byteLength(value) }));
    },
    measure: byteLength,
  };
}

/** localStorage keeps UTF-16 strings; count what it holds, not the UTF-8 size. */
const utf16Bytes = (text: string): number => text.length * 2;

/** The part of the Web Storage API the browser backend uses. */
export type KeyValueStorage = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;

/** The browser refused to store more (A08.10). Nothing was written for that entry. */
export class BrowserStorageFullError extends Error {
  constructor() {
    super("This browser's storage for UML Studio is full. Delete snapshots in History or save a project file.");
    this.name = 'BrowserStorageFullError';
  }
}

function setItem(storage: KeyValueStorage, key: string, value: string): void {
  try {
    storage.setItem(key, value);
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') throw new BrowserStorageFullError();
    throw error;
  }
}

/** Browser evaluation backend: entries live in this browser profile's localStorage. */
export function localStorageHistoryBackend(storage: KeyValueStorage): HistoryBackend {
  const prefix = 'uml-studio:history:';
  const keys = () => Array.from({ length: storage.length }, (_, index) => storage.key(index))
    .filter((key): key is string => key !== null && key.startsWith(prefix));
  return {
    location: 'browser',
    async read(key) { return storage.getItem(prefix + checkHistoryKey(key)); },
    async write(key, content) { setItem(storage, prefix + checkHistoryKey(key), content); },
    async remove(key) { storage.removeItem(prefix + checkHistoryKey(key)); },
    async move(from, to) {
      const value = storage.getItem(prefix + checkHistoryKey(from));
      if (value === null) throw new Error(`History entry is missing: ${from}`);
      setItem(storage, prefix + checkHistoryKey(to), value);
      storage.removeItem(prefix + from);
    },
    async list(listPrefix = '') {
      return keys()
        .map((key) => key.slice(prefix.length))
        .filter((key) => key.startsWith(listPrefix))
        .map((key) => ({ key, bytes: utf16Bytes(storage.getItem(prefix + key) ?? '') }));
    },
    measure: utf16Bytes,
  };
}

/** The desktop preload's history channels (electron/preload.ts). */
export interface HistoryIpc {
  read(key: string): Promise<string | null>;
  write(key: string, content: string): Promise<void>;
  remove(key: string): Promise<void>;
  move(from: string, to: string): Promise<void>;
  list(prefix: string): Promise<HistoryEntryInfo[]>;
  /** Claim this window's session marker, which the main process removes on a clean exit (A08.05). */
  claimSession(sessionId: string): Promise<void>;
}

/** Desktop backend: files in the app's user data folder, written by the main process. */
export function ipcHistoryBackend(ipc: HistoryIpc): HistoryBackend {
  return {
    location: 'device',
    read: (key) => ipc.read(checkHistoryKey(key)),
    write: (key, content) => ipc.write(checkHistoryKey(key), content),
    remove: (key) => ipc.remove(checkHistoryKey(key)),
    move: (from, to) => ipc.move(checkHistoryKey(from), checkHistoryKey(to)),
    list: (prefix = '') => ipc.list(prefix),
    // The main process reports file sizes, and files hold UTF-8.
    measure: byteLength,
  };
}
