import { contextBridge, ipcRenderer } from 'electron';

// The renderer's only route to privileged operations. The main process checks
// the caller and every argument again (electron/ipcPolicy.ts); this file only
// names the operations.
contextBridge.exposeInMainWorld('electronAPI', {
  saveExport(name: string, format: 'svg' | 'png', data: string): Promise<boolean> {
    return ipcRenderer.invoke('ipc:save-export', name, format, data);
  },
  saveProject(filePath: string, data: string): Promise<void> {
    return ipcRenderer.invoke('ipc:save-project', filePath, data);
  },
  loadProject(filePath: string): Promise<string> {
    return ipcRenderer.invoke('ipc:load-project', filePath);
  },
  showSaveDialog(suggestedName: string): Promise<string | null> {
    return ipcRenderer.invoke('ipc:show-save-dialog', suggestedName);
  },
  showOpenDialog(): Promise<string | null> {
    return ipcRenderer.invoke('ipc:show-open-dialog');
  },
  getRecentProjects(): Promise<string[]> {
    return ipcRenderer.invoke('ipc:get-recent-projects');
  },
  addRecentProject(projectPath: string): Promise<void> {
    return ipcRenderer.invoke('ipc:add-recent-project', projectPath);
  },
});
