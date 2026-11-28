import { ipcMain, dialog, BrowserWindow, webContents } from 'electron';
import fs from 'fs/promises';
import path from 'path';
import { atomicWrite } from './atomicWrite';
import { registerOperation, text, oneOf, type CallerPolicy, type IpcRegistrar } from './ipcPolicy';
import { IPC_LIMITS } from './ipcLimits';

/**
 * Project and export file operations for the renderer. Every channel is
 * registered through `registerOperation`, which checks the caller and the
 * payload before anything touches a dialog or the file system (A06.01).
 */

const projectPath = text({ maxBytes: IPC_LIMITS.pathBytes, minLength: 1, pattern: /^[^\0]*\.uml\.json$/i });

function windowOf(webContentsId: number): BrowserWindow | null {
  const sender = webContents.fromId(webContentsId);
  return sender ? BrowserWindow.fromWebContents(sender) : null;
}

function requireAbsolute(filePath: string): string {
  if (!path.isAbsolute(filePath)) throw new Error('Refused: path must be absolute');
  return filePath;
}

export function registerFileIOHandlers(policy: CallerPolicy, ipc: IpcRegistrar = ipcMain as unknown as IpcRegistrar): void {
  registerOperation(ipc, policy, {
    channel: 'ipc:save-export',
    args: [
      text({ maxBytes: IPC_LIMITS.nameBytes }),
      oneOf(['svg', 'png'] as const),
      text({ maxBytes: IPC_LIMITS.exportBytes }),
    ],
    names: ['name', 'format', 'data'],
    async run(caller, name: string, format: 'svg' | 'png', data: string) {
      if (format === 'png' && !data.startsWith('data:image/png;base64,')) throw new Error('Invalid PNG data');
      const win = windowOf(caller.webContentsId);
      if (!win) return false;
      const result = await dialog.showSaveDialog(win, {
        title: 'Export diagram', defaultPath: `${name.replace(/[\\/:*?"<>|]/g, '_')}.${format}`,
        filters: [{ name: format.toUpperCase(), extensions: [format] }],
      });
      if (result.canceled || !result.filePath) return false;
      await atomicWrite(result.filePath, format === 'png' ? Buffer.from(data.slice('data:image/png;base64,'.length), 'base64') : data);
      return true;
    },
  });

  registerOperation(ipc, policy, {
    channel: 'ipc:save-project',
    args: [projectPath, text({ maxBytes: IPC_LIMITS.projectBytes })],
    names: ['path', 'data'],
    async run(_caller, filePath: string, data: string) {
      try {
        await atomicWrite(requireAbsolute(filePath), data);
      } catch (err) {
        throw new Error(`Failed to save project: ${(err as Error).message}`);
      }
    },
  });

  registerOperation(ipc, policy, {
    channel: 'ipc:load-project',
    args: [projectPath],
    names: ['path'],
    async run(_caller, filePath: string) {
      try {
        const file = requireAbsolute(filePath);
        const { size } = await fs.stat(file);
        if (size > IPC_LIMITS.projectBytes) throw new Error('File is larger than 16 MiB');
        return await fs.readFile(file, 'utf-8');
      } catch (err) {
        throw new Error(`Failed to load project: ${(err as Error).message}`);
      }
    },
  });

  registerOperation(ipc, policy, {
    channel: 'ipc:show-save-dialog',
    args: [text({ maxBytes: IPC_LIMITS.nameBytes })],
    names: ['suggested name'],
    async run(caller, suggestedName: string) {
      const win = windowOf(caller.webContentsId);
      if (!win) return null;
      const result = await dialog.showSaveDialog(win, {
        title: 'Save Project',
        defaultPath: `${suggestedName.replace(/[\\/:*?"<>|]/g, '_')}.uml.json`,
        filters: [{ name: 'UML Project', extensions: ['uml.json'] }],
      });
      return result.canceled || !result.filePath ? null : result.filePath;
    },
  });

  registerOperation(ipc, policy, {
    channel: 'ipc:show-open-dialog',
    args: [],
    names: [],
    async run(caller) {
      const win = windowOf(caller.webContentsId);
      if (!win) return null;
      const result = await dialog.showOpenDialog(win, {
        title: 'Open Project',
        filters: [{ name: 'UML Project', extensions: ['uml.json'] }],
        properties: ['openFile'],
      });
      return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
    },
  });
}
