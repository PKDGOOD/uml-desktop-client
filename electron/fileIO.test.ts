import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: {}, dialog: {}, BrowserWindow: {}, webContents: {}, app: {} }));

const { registerFileIOHandlers } = await import('./fileIO');
const { registerRecentProjectsHandlers } = await import('./recentProjects');
const { registerCloseHandlers } = await import('./closeGuard');
const { DocumentService } = await import('./documentService');
const { HistoryFileStorage, registerHistoryHandlers } = await import('./historyStorage');
const history = new HistoryFileStorage('/nonexistent-history-root');
const documents = new DocumentService({ chooseOpen: async () => null, chooseSave: async () => null });

describe('A06.01 registered operations', () => {
  it('exposes only the operations the preload names', () => {
    const channels: string[] = [];
    const ipc = { handle: (channel: string) => { channels.push(channel); } };
    const policy = { isAppWindow: () => true, isAppUrl: () => true };
    registerFileIOHandlers(policy, documents, ipc);
    registerRecentProjectsHandlers(policy, ipc);
    registerCloseHandlers(policy, () => {}, ipc);
    registerHistoryHandlers(policy, history, ipc);
    expect(channels.sort()).toEqual([
      'ipc:close-window', 'ipc:get-recent-projects', 'ipc:history-list', 'ipc:history-move', 'ipc:history-read',
      'ipc:history-remove', 'ipc:history-session', 'ipc:history-write', 'ipc:open-project', 'ipc:release-document',
      'ipc:save-export', 'ipc:save-project', 'ipc:save-project-as',
    ]);
  });
});

describe('A06.01 preload channels', () => {
  it('invokes only registered operations', async () => {
    const fs = await import('node:fs/promises');
    const source = await fs.readFile(new URL('./preload.ts', import.meta.url), 'utf8');
    const invoked = [...source.matchAll(/invoke\('([^']+)'/g)].map((match) => match[1]);
    const channels: string[] = [];
    const ipc = { handle: (channel: string) => { channels.push(channel); } };
    const policy = { isAppWindow: () => true, isAppUrl: () => true };
    registerFileIOHandlers(policy, documents, ipc);
    registerRecentProjectsHandlers(policy, ipc);
    registerCloseHandlers(policy, () => {}, ipc);
    registerHistoryHandlers(policy, history, ipc);
    expect(invoked.length).toBeGreaterThan(0);
    expect(new Set(invoked)).toEqual(new Set(channels));
  });
});
