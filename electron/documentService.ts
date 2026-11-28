import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from './atomicWrite';
import { DocumentHandles } from './documentHandles';
import { IPC_LIMITS } from './ipcLimits';

// =============================================================================
// Project document operations behind the IPC boundary (A06.02)
//
// Electron-free so it can be tested with real files: dialogs are injected.
// Every path comes from a dialog answer and is used only through its handle.
// =============================================================================

export interface DocumentDialogs {
  /** Asks the user for a project to open; null when cancelled. */
  chooseOpen(owner: number): Promise<string | null>;
  /** Asks the user where to save; null when cancelled. */
  chooseSave(owner: number, suggestedName: string): Promise<string | null>;
}

/** What the renderer learns about a document: a handle and a display name, never the path. */
export interface DocumentRef {
  handle: string;
  name: string;
}

export interface OpenedDocument extends DocumentRef {
  content: string;
}

export class DocumentService {
  constructor(
    private readonly dialogs: DocumentDialogs,
    readonly handles: DocumentHandles = new DocumentHandles(),
    /** Called with an approved path after a successful open or save (recent projects). */
    private readonly remember: (filePath: string) => void = () => {},
  ) {}

  async open(owner: number): Promise<OpenedDocument | null> {
    const filePath = await this.dialogs.chooseOpen(owner);
    if (!filePath) return null;
    const { size } = await fs.stat(filePath);
    if (size > IPC_LIMITS.projectBytes) throw new Error('File is larger than 16 MiB');
    const content = await fs.readFile(filePath, 'utf-8');
    const ref = this.issue(owner, filePath);
    return { ...ref, content };
  }

  async saveAs(owner: number, suggestedName: string, data: string): Promise<DocumentRef | null> {
    const filePath = await this.dialogs.chooseSave(owner, suggestedName);
    if (!filePath) return null;
    await atomicWrite(filePath, data);
    return this.issue(owner, filePath);
  }

  async save(owner: number, handle: string, data: string): Promise<void> {
    const filePath = this.handles.resolve(owner, handle);
    await atomicWrite(filePath, data);
    this.remember(filePath);
  }

  release(owner: number, handle: string): void {
    this.handles.release(owner, handle);
  }

  /** The window closed, reloaded or navigated: its handles are stale. */
  forget(owner: number): void {
    this.handles.releaseAll(owner);
  }

  private issue(owner: number, filePath: string): DocumentRef {
    this.remember(filePath);
    return { handle: this.handles.issue(owner, filePath), name: path.basename(filePath) };
  }
}
