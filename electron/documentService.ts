import path from 'node:path';
import { atomicWrite } from './atomicWrite';
import { externalChange, fingerprintOf, readWithFingerprint, type ExternalChange, type FileFingerprint } from './fileFingerprint';
import { DocumentHandles } from './documentHandles';
import { IPC_LIMITS } from './ipcLimits';
import { WriteQueue } from './writeQueue';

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

/**
 * Identifies one save request (A06.04). `sequence` increases with every save a
 * window asks for and orders requests for the same document; `revision` is the
 * editing revision of the snapshot that was serialized, echoed back unchanged.
 */
export interface SaveTicket {
  sequence: number;
  revision: number;
}

/**
 * `saved`: exactly this ticket's data is now the file. `superseded`: a newer
 * save of the same document was requested first or while this one waited, so
 * this older data was not written (the newer request carries newer data).
 * `conflict`: the file on disk is not the one this app last read or wrote
 * (A06.05), so nothing was written.
 */
export type SaveOutcome =
  | ({ status: 'saved' } & SaveTicket)
  | ({ status: 'superseded'; newerSequence: number } & SaveTicket)
  | ({ status: 'conflict'; change: ExternalChange } & SaveTicket);

/** Replaces a file and returns the fingerprint of what it wrote. */
export type DocumentWriter = (filePath: string, data: string) => Promise<FileFingerprint>;

export const atomicDocumentWriter: DocumentWriter = async (filePath, data) =>
  fingerprintOf(await atomicWrite(filePath, data), data);

export class DocumentService {
  /** Highest save sequence requested per handle. */
  private readonly newest = new Map<string, number>();
  /** What each handle's file held when this app last read or wrote it (A06.05). */
  private readonly fingerprints = new Map<string, FileFingerprint>();
  private readonly queue = new WriteQueue();

  constructor(
    private readonly dialogs: DocumentDialogs,
    readonly handles: DocumentHandles = new DocumentHandles(),
    /** Called with an approved path after a successful open or save (recent projects). */
    private readonly remember: (filePath: string) => void = () => {},
    /** Replaces a file's contents; tests delay or fail it. */
    private readonly write: DocumentWriter = atomicDocumentWriter,
  ) {}

  async open(owner: number): Promise<OpenedDocument | null> {
    const filePath = await this.dialogs.chooseOpen(owner);
    if (!filePath) return null;
    const read = await readWithFingerprint(filePath, IPC_LIMITS.projectBytes);
    if (!read) throw new Error('The file no longer exists');
    if (!read.content) throw new Error('File is larger than 16 MiB');
    const ref = this.issue(owner, filePath);
    this.fingerprints.set(ref.handle, read.fingerprint);
    return { ...ref, content: read.content.toString('utf8') };
  }

  async saveAs(
    owner: number, suggestedName: string, data: string, ticket: SaveTicket,
  ): Promise<(DocumentRef & { saved: SaveOutcome }) | null> {
    const filePath = await this.dialogs.chooseSave(owner, suggestedName);
    if (!filePath) return null;
    const written = await this.queue.run(filePath, () => this.write(filePath, data));
    const ref = this.issue(owner, filePath);
    this.newest.set(ref.handle, ticket.sequence);
    this.fingerprints.set(ref.handle, written);
    return { ...ref, saved: { status: 'saved', ...ticket } };
  }

  /**
   * Writes are serialized per file, and a request older than one already made
   * for the same handle is never written, so a delayed older save cannot
   * replace newer data. The outcome names the exact ticket it acknowledges.
   */
  async save(owner: number, handle: string, data: string, ticket: SaveTicket): Promise<SaveOutcome> {
    const filePath = this.handles.resolve(owner, handle);
    const newest = this.newest.get(handle);
    if (newest !== undefined && ticket.sequence <= newest) {
      return { status: 'superseded', newerSequence: newest, ...ticket };
    }
    this.newest.set(handle, ticket.sequence);
    return this.queue.run(filePath, async (): Promise<SaveOutcome> => {
      // The handle may have been released, or its window reloaded or closed,
      // while this request waited: a revoked request must not write.
      this.handles.resolve(owner, handle);
      const latest = this.newest.get(handle) ?? ticket.sequence;
      if (latest !== ticket.sequence) return { status: 'superseded', newerSequence: latest, ...ticket };
      // A06.05: never write over a file someone else changed, deleted or replaced.
      const expected = this.fingerprints.get(handle);
      if (expected) {
        const current = await readWithFingerprint(filePath, IPC_LIMITS.projectBytes);
        const change = externalChange(expected, current?.fingerprint ?? null);
        if (change) return { status: 'conflict', change, ...ticket };
      }
      this.fingerprints.set(handle, await this.write(filePath, data));
      this.remember(filePath);
      return { status: 'saved', ...ticket };
    });
  }

  release(owner: number, handle: string): void {
    this.handles.release(owner, handle);
    this.dropStale();
  }

  /** The window closed, reloaded or navigated: its handles are stale. */
  forget(owner: number): void {
    this.handles.releaseAll(owner);
    this.dropStale();
  }

  private dropStale(): void {
    for (const handle of this.newest.keys()) if (!this.handles.has(handle)) this.newest.delete(handle);
    for (const handle of this.fingerprints.keys()) if (!this.handles.has(handle)) this.fingerprints.delete(handle);
  }

  private issue(owner: number, filePath: string): DocumentRef {
    this.remember(filePath);
    return { handle: this.handles.issue(owner, filePath), name: path.basename(filePath) };
  }
}
