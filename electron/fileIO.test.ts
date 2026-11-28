import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: {}, dialog: {}, BrowserWindow: {}, webContents: {}, app: {} }));

const { registerFileIOHandlers } = await import('./fileIO');
const { registerRecentProjectsHandlers } = await import('./recentProjects');

describe('A06.01 registered operations', () => {
  it('exposes only the operations the preload names', () => {
    const channels: string[] = [];
    const ipc = { handle: (channel: string) => { channels.push(channel); } };
    const policy = { isAppWindow: () => true, isAppUrl: () => true };
    registerFileIOHandlers(policy, ipc);
    registerRecentProjectsHandlers(policy, ipc);
    expect(channels.sort()).toEqual([
      'ipc:add-recent-project', 'ipc:get-recent-projects', 'ipc:load-project',
      'ipc:save-export', 'ipc:save-project', 'ipc:show-open-dialog', 'ipc:show-save-dialog',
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
    registerFileIOHandlers(policy, ipc);
    registerRecentProjectsHandlers(policy, ipc);
    expect(invoked.length).toBeGreaterThan(0);
    expect(new Set(invoked)).toEqual(new Set(channels));
  });
});
