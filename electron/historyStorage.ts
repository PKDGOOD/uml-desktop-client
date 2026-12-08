import nodeFs from 'node:fs/promises';
import path from 'node:path';
import { ipcMain } from 'electron';
import { atomicWrite } from './atomicWrite';
import { registerOperation, text, type CallerPolicy, type IpcRegistrar } from './ipcPolicy';
import { IPC_LIMITS } from './ipcLimits';
import { HISTORY_KEY_PATTERN } from '../src/engine/history/historyBackend';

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

const historyKey = text({ maxBytes: 256, pattern: HISTORY_KEY_PATTERN });
const keyPrefix = text({ maxBytes: 256, pattern: /^[A-Za-z0-9_./-]{0,256}$/ });
// A record holds one project file plus its metadata.
const entryText = text({ maxBytes: IPC_LIMITS.projectBytes * 2 });

/** IPC channels for the renderer's history store. Callers are checked like every other operation (A06.01). */
export function registerHistoryHandlers(
  policy: CallerPolicy,
  storage: HistoryFileStorage,
  ipc: IpcRegistrar = ipcMain as unknown as IpcRegistrar,
): void {
  registerOperation(ipc, policy, {
    channel: 'ipc:history-read', args: [historyKey], names: ['key'],
    run: (_caller, key: string) => storage.read(key),
  });
  registerOperation(ipc, policy, {
    channel: 'ipc:history-write', args: [historyKey, entryText], names: ['key', 'content'],
    run: (_caller, key: string, content: string) => storage.write(key, content),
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
}
