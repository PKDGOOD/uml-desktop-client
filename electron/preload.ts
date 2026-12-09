import { contextBridge, ipcRenderer } from 'electron';

// The renderer's only route to privileged operations. The main process checks
// the caller and every argument again (electron/ipcPolicy.ts); this file only
// names the operations. Project files are named by opaque document handles
// issued after a native dialog, never by paths (A06.02).

interface DocumentRef { handle: string; name: string }
type SaveOutcome =
  | { status: 'saved'; sequence: number; revision: number }
  | { status: 'superseded'; newerSequence: number; sequence: number; revision: number }
  | { status: 'conflict'; change: 'modified' | 'deleted' | 'replaced'; sequence: number; revision: number };

contextBridge.exposeInMainWorld('electronAPI', {
  saveExport(name: string, format: 'svg' | 'png', data: string): Promise<boolean> {
    return ipcRenderer.invoke('ipc:save-export', name, format, data);
  },
  openProject(): Promise<(DocumentRef & { content: string }) | null> {
    return ipcRenderer.invoke('ipc:open-project');
  },
  saveProjectAs(suggestedName: string, data: string, sequence: number, revision: number):
    Promise<(DocumentRef & { saved: SaveOutcome }) | null> {
    return ipcRenderer.invoke('ipc:save-project-as', suggestedName, data, sequence, revision);
  },
  saveProject(handle: string, data: string, sequence: number, revision: number): Promise<SaveOutcome> {
    return ipcRenderer.invoke('ipc:save-project', handle, data, sequence, revision);
  },
  releaseDocument(handle: string): Promise<void> {
    return ipcRenderer.invoke('ipc:release-document', handle);
  },
  getRecentProjects(): Promise<string[]> {
    return ipcRenderer.invoke('ipc:get-recent-projects');
  },
  // A07.04: the user chose Save in the close question; the page saves, then closes.
  onSaveBeforeClose(callback: () => void): () => void {
    const listener = () => callback();
    ipcRenderer.on('app:save-before-close', listener);
    return () => { ipcRenderer.removeListener('app:save-before-close', listener); };
  },
  closeWindow(): Promise<void> {
    return ipcRenderer.invoke('ipc:close-window');
  },
  // Device history entries (A08.01), named by key inside the app's history folder.
  history: {
    read(key: string): Promise<string | null> { return ipcRenderer.invoke('ipc:history-read', key); },
    write(key: string, content: string): Promise<void> { return ipcRenderer.invoke('ipc:history-write', key, content); },
    remove(key: string): Promise<void> { return ipcRenderer.invoke('ipc:history-remove', key); },
    move(from: string, to: string): Promise<void> { return ipcRenderer.invoke('ipc:history-move', from, to); },
    list(prefix: string): Promise<{ key: string; bytes: number }[]> { return ipcRenderer.invoke('ipc:history-list', prefix); },
    claimSession(sessionId: string): Promise<void> { return ipcRenderer.invoke('ipc:history-session', sessionId); },
  },
});
