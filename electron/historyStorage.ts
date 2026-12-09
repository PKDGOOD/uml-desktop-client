import nodeFs from 'node:fs/promises';
import path from 'node:path';
import { ipcMain } from 'electron';
import { atomicWrite } from './atomicWrite';
import { registerOperation, text, type CallerPolicy, type IpcRegistrar } from './ipcPolicy';
import { IPC_LIMITS } from './ipcLimits';
import { HISTORY_KEY_PATTERN } from '../src/engine/history/historyBackend';
import { SESSION_ID_PATTERN, sessionMarkerKey } from '../src/engine/history/historyStore';

// =============================================================================
// Device history storage (A08.01)
//
// Stores the renderer's history entries as files under one root directory in
// the app's user data folder. The renderer names entries by key only; every key
// is checked against HISTORY_KEY_PATTERN, so it maps to a path inside the root
// and nowhere else. Writes go through atomicWrite (A06.03): a crash leaves the
// old entry or the new one. The store logic (records, index, retention) lives
// in src/engine/history/historyStore.ts.
// =============================================================================

export interface HistoryEntryInfo { key: string; bytes: number }

function checkKey(key: string): string {
  if (!HISTORY_KEY_PATTERN.test(key) || key.includes('..')) throw new Error('Invalid history key');
  return key;
}

export class HistoryFileStorage {
  constructor(private readonly root: string) {}

  private file(key: string): string {
    return path.join(this.root, ...checkKey(key).split('/'));
  }

  async read(key: string): Promise<string | null> {
    try {
      return await nodeFs.readFile(this.file(key), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async write(key: string, content: string): Promise<void> {
    const file = this.file(key);
    await nodeFs.mkdir(path.dirname(file), { recursive: true });
    await atomicWrite(file, content);
  }

  async remove(key: string): Promise<void> {
    await nodeFs.rm(this.file(key), { force: true });
  }

  async move(from: string, to: string): Promise<void> {
    const target = this.file(to);
    await nodeFs.mkdir(path.dirname(target), { recursive: true });
    await nodeFs.rename(this.file(from), target);
  }

  /** Every entry whose key starts with `prefix`; leftover `*.tmp` files are not entries. */
  async list(prefix = ''): Promise<HistoryEntryInfo[]> {
    const entries: HistoryEntryInfo[] = [];
    const walk = async (directory: string, keyPrefix: string, depth: number): Promise<void> => {
      let names: import('node:fs').Dirent[];
      try {
        names = await nodeFs.readdir(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const entry of names) {
        const key = keyPrefix ? `${keyPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory() && depth < 2) await walk(path.join(directory, entry.name), key, depth + 1);
        // atomicWrite's leftovers (`<target>.<uuid>.tmp`) after a crash are not entries.
        else if (entry.isFile() && !entry.name.endsWith('.tmp') && HISTORY_KEY_PATTERN.test(key) && key.startsWith(prefix)) {
          const stat = await nodeFs.stat(path.join(directory, entry.name));
          entries.push({ key, bytes: stat.size });
        }
      }
    };
    await walk(this.root, '', 0);
    return entries.sort((a, b) => a.key.localeCompare(b.key));
  }
}

/**
 * Session markers (A08.05) of the app's windows. A window claims its session
 * when it starts. A marker left behind tells the next start that the session
 * did not end cleanly; one that recorded no unsaved work is removed there
 * without a prompt. The only exit that must remove a marker with unsaved work
 * is the user's own choice to discard it (Don't Save / Leave without saving in
 * the A07.04 question), so that is when `discard` runs. A crash, a kill or a
 * shutdown that skips the question leaves the marker, and the work is offered.
 * A discarded session's marker cannot be written again by a late renderer write.
 */
export class SessionLeases {
  private readonly claims = new Map<number, string>();
  private readonly discarded = new Set<string>();
  /** Marker writes still running, so a discard can wait for them and remove what they wrote. */
  private readonly writing = new Map<string, Set<Promise<unknown>>>();

  constructor(private readonly storage: Pick<HistoryFileStorage, 'remove'>) {}

  claim(webContentsId: number, sessionId: string): void {
    const key = sessionMarkerKey(sessionId);
    if (this.discarded.has(key)) throw new Error('This session has ended');
    this.claims.set(webContentsId, key);
  }

  /** The user chose to leave the window's unsaved work: nothing is offered for it later. */
  async discard(webContentsId: number): Promise<void> {
    const key = this.claims.get(webContentsId);
    this.claims.delete(webContentsId);
    if (!key) return;
    this.discarded.add(key);
    // A write that passed `writable` before this point would otherwise land after the removal.
    await Promise.allSettled([...(this.writing.get(key) ?? [])]);
    await this.storage.remove(key);
  }

  /** False for the marker of a session whose work was discarded. */
  writable(key: string): boolean {
    return !this.discarded.has(key);
  }

  /** Run a write of `key` that a later `discard` waits for. Refused (skipped) once discarded. */
  async write(key: string, run: () => Promise<void>): Promise<void> {
    if (!this.writable(key)) return;
    const pending = run();
    const set = this.writing.get(key) ?? new Set<Promise<unknown>>();
    set.add(pending);
    this.writing.set(key, set);
    try {
      await pending;
    } finally {
      set.delete(pending);
      if (set.size === 0) this.writing.delete(key);
    }
  }
}

const sessionId = text({ maxBytes: 80, pattern: SESSION_ID_PATTERN });
const historyKey = text({ maxBytes: 256, pattern: HISTORY_KEY_PATTERN });
const keyPrefix = text({ maxBytes: 256, pattern: /^[A-Za-z0-9_./-]{0,256}$/ });
// A record holds one project file plus its metadata.
const entryText = text({ maxBytes: IPC_LIMITS.projectBytes * 2 });

/** IPC channels for the renderer's history store. Callers are checked like every other operation (A06.01). */
export function registerHistoryHandlers(
  policy: CallerPolicy,
  storage: HistoryFileStorage,
  ipc: IpcRegistrar = ipcMain as unknown as IpcRegistrar,
  leases: SessionLeases = new SessionLeases(storage),
): void {
  registerOperation(ipc, policy, {
    channel: 'ipc:history-read', args: [historyKey], names: ['key'],
    run: (_caller, key: string) => storage.read(key),
  });
  registerOperation(ipc, policy, {
    channel: 'ipc:history-write', args: [historyKey, entryText], names: ['key', 'content'],
    run: async (_caller, key: string, content: string) => {
      // A late write from a session whose work was discarded must not bring its marker back.
      await leases.write(key, () => storage.write(key, content));
    },
  });
  registerOperation(ipc, policy, {
    channel: 'ipc:history-remove', args: [historyKey], names: ['key'],
    run: (_caller, key: string) => storage.remove(key),
  });
  registerOperation(ipc, policy, {
    channel: 'ipc:history-move', args: [historyKey, historyKey], names: ['from', 'to'],
    run: (_caller, from: string, to: string) => storage.move(from, to),
  });
  registerOperation(ipc, policy, {
    channel: 'ipc:history-list', args: [keyPrefix], names: ['prefix'],
    run: (_caller, prefix: string) => storage.list(prefix),
  });
  registerOperation(ipc, policy, {
    channel: 'ipc:history-session', args: [sessionId], names: ['sessionId'],
    run: (caller, id: string) => leases.claim(caller.webContentsId, id),
  });
}
