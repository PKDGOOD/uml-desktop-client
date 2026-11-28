import { contextBridge, ipcRenderer } from 'electron';

// The renderer's only route to privileged operations. The main process checks
// the caller and every argument again (electron/ipcPolicy.ts); this file only
// names the operations. Project files are named by opaque document handles
// issued after a native dialog, never by paths (A06.02).

interface DocumentRef { handle: string; name: string }

contextBridge.exposeInMainWorld('electronAPI', {
  saveExport(name: string, format: 'svg' | 'png', data: string): Promise<boolean> {
    return ipcRenderer.invoke('ipc:save-export', name, format, data);
  },
  openProject(): Promise<(DocumentRef & { content: string }) | null> {
    return ipcRenderer.invoke('ipc:open-project');
  },
  saveProjectAs(suggestedName: string, data: string): Promise<DocumentRef | null> {
    return ipcRenderer.invoke('ipc:save-project-as', suggestedName, data);
  },
  saveProject(handle: string, data: string): Promise<void> {
    return ipcRenderer.invoke('ipc:save-project', handle, data);
  },
  releaseDocument(handle: string): Promise<void> {
    return ipcRenderer.invoke('ipc:release-document', handle);
  },
  getRecentProjects(): Promise<string[]> {
    return ipcRenderer.invoke('ipc:get-recent-projects');
  },
});
