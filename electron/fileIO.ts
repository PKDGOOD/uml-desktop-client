import { ipcMain, dialog, BrowserWindow, webContents } from 'electron';
import { atomicWrite } from './atomicWrite';
import { HANDLE_PATTERN } from './documentHandles';
import type { DocumentDialogs, DocumentService } from './documentService';
import { registerOperation, text, oneOf, integer, type CallerPolicy, type IpcRegistrar } from './ipcPolicy';
import { IPC_LIMITS } from './ipcLimits';

/**
 * Project and export file operations for the renderer. Every channel is
 * registered through `registerOperation`, which checks the caller and the
 * payload before anything touches a dialog or the file system (A06.01).
 * Project files are named by dialog-approved handles, never by renderer
 * paths (A06.02).
 */

const projectData = text({ maxBytes: IPC_LIMITS.projectBytes });
const documentHandle = text({ maxBytes: 36, pattern: HANDLE_PATTERN });
const counter = integer(0, Number.MAX_SAFE_INTEGER);

function windowOf(webContentsId: number): BrowserWindow | null {
  const sender = webContents.fromId(webContentsId);
  return sender ? BrowserWindow.fromWebContents(sender) : null;
}

const safeFileName = (name: string) => name.replace(/[\\/:*?"<>|\0]/g, '_');

/** Native dialogs for project documents, opened on the calling window. */
export const nativeDocumentDialogs: DocumentDialogs = {
  async chooseOpen(owner) {
    const win = windowOf(owner);
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      title: 'Open Project',
      filters: [{ name: 'UML Project', extensions: ['uml.json'] }],
      properties: ['openFile'],
    });
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
  },
  async chooseSave(owner, suggestedName) {
    const win = windowOf(owner);
    if (!win) return null;
    const result = await dialog.showSaveDialog(win, {
      title: 'Save Project',
      defaultPath: `${safeFileName(suggestedName)}.uml.json`,
      filters: [{ name: 'UML Project', extensions: ['uml.json'] }],
    });
    return result.canceled || !result.filePath ? null : result.filePath;
  },
};

export function registerFileIOHandlers(
  policy: CallerPolicy,
  documents: DocumentService,
  ipc: IpcRegistrar = ipcMain as unknown as IpcRegistrar,
): void {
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
        title: 'Export diagram', defaultPath: `${safeFileName(name)}.${format}`,
        filters: [{ name: format.toUpperCase(), extensions: [format] }],
      });
      if (result.canceled || !result.filePath) return false;
      await atomicWrite(result.filePath, format === 'png' ? Buffer.from(data.slice('data:image/png;base64,'.length), 'base64') : data);
      return true;
    },
  });

  registerOperation(ipc, policy, {
    channel: 'ipc:open-project', args: [], names: [],
    async run(caller) {
      try {
        return await documents.open(caller.webContentsId);
      } catch (err) {
        throw new Error(`Failed to load project: ${(err as Error).message}`);
      }
    },
  });

  registerOperation(ipc, policy, {
    channel: 'ipc:save-project-as',
    args: [text({ maxBytes: IPC_LIMITS.nameBytes }), projectData, counter, counter],
    names: ['suggested name', 'data', 'sequence', 'revision'],
    async run(caller, suggestedName: string, data: string, sequence: number, revision: number) {
      try {
        return await documents.saveAs(caller.webContentsId, suggestedName, data, { sequence, revision });
      } catch (err) {
        throw new Error(`Failed to save project: ${(err as Error).message}`);
      }
    },
  });

  registerOperation(ipc, policy, {
    channel: 'ipc:save-project',
    args: [documentHandle, projectData, counter, counter],
    names: ['document', 'data', 'sequence', 'revision'],
    async run(caller, handle: string, data: string, sequence: number, revision: number) {
      try {
        return await documents.save(caller.webContentsId, handle, data, { sequence, revision });
      } catch (err) {
        throw new Error(`Failed to save project: ${(err as Error).message}`);
      }
    },
  });

  registerOperation(ipc, policy, {
    channel: 'ipc:release-document',
    args: [documentHandle],
    names: ['document'],
    run(caller, handle: string) {
      documents.release(caller.webContentsId, handle);
    },
  });
}
