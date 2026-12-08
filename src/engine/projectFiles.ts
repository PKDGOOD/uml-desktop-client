import type { ProjectDocument } from '../types';
import type { SessionSnapshot } from './projectSession';
import { handleSaveConflict, type ExternalChange } from './saveConflict';

// =============================================================================
// Save contract between the editor and the project file (A07)
//
// One controller per window owns the project's file destination and every
// save request. Only the main process's acknowledgment of exactly one request
// moves the saved point, and only to the revision that request serialized, so
// edits made while a save is running stay unsaved (A07.01). A browser download
// is a request, never an acknowledgment (A07.03).
// =============================================================================

/** A project file the main process approved through a native dialog (A06.02). */
export interface DocumentRef {
  handle: string;
  name: string;
}

/** The main process's answer to one save (A06.04): it names the exact request. */
export type SaveOutcome =
  | { status: 'saved'; sequence: number; revision: number }
  | { status: 'superseded'; newerSequence: number; sequence: number; revision: number }
  | { status: 'conflict'; change: ExternalChange; sequence: number; revision: number };

/** The project-file part of the preload bridge. */
export interface NativeProjectFiles {
  saveProjectAs(suggestedName: string, data: string, sequence: number, revision: number):
    Promise<(DocumentRef & { saved: SaveOutcome }) | null>;
  saveProject(handle: string, data: string, sequence: number, revision: number): Promise<SaveOutcome>;
  releaseDocument(handle: string): Promise<void>;
}

/** What a save needs from the project session. */
export interface SaveTarget {
  readonly dirty: boolean;
  readonly project: { metadata: { name: string } };
  documentSnapshot(): SessionSnapshot;
  markSaved(revision: number, updatedAt: string): boolean;
  markUnsaved(): void;
}

/**
 * `saved`: the file holds the revision this request serialized; `dirty` tells
 * whether newer edits exist. Every other result leaves the saved point alone.
 */
export type SaveResult =
  | { status: 'saved'; dirty: boolean }
  | { status: 'download-requested'; dirty: boolean }
  | { status: 'canceled' }
  | { status: 'superseded' }
  | { status: 'conflict'; change: ExternalChange; message: string }
  | { status: 'failed'; message: string }
  | { status: 'stale' };

export interface ProjectFilesOptions {
  /** The desktop bridge; absent in the browser evaluation build. */
  native?: NativeProjectFiles;
  /** Browser fallback: asks the browser to download the file. */
  download(data: string, projectName: string): void;
  serialize(document: ProjectDocument): string;
  /** Told whenever the destination changes, for display. */
  onDocumentChange?(document: DocumentRef | null): void;
}

export class ProjectFiles {
  private target: SaveTarget | null = null;
  private destination: DocumentRef | null = null;
  /** Orders this window's save requests; never reset, so it outlives projects. */
  private sequence = 0;
  private running: Promise<SaveResult> | null = null;
  private queued: Promise<SaveResult> | null = null;

  constructor(private readonly options: ProjectFilesOptions) {}

  get document(): DocumentRef | null {
    return this.destination;
  }

  /** True while a save request is waiting for its answer. */
  get saving(): boolean {
    return this.running !== null;
  }

  /** The project now being edited and the file it came from, if any. */
  attach(target: SaveTarget, document: DocumentRef | null): void {
    if (this.destination && this.destination.handle !== document?.handle) this.release(this.destination);
    this.target = target;
    this.setDestination(document);
  }

  /**
   * Saves the current project. A request made while another is running waits
   * for it and then saves a fresh snapshot, so two saves never race and the
   * later request carries the later edits. Requests made during that wait share it.
   */
  save(): Promise<SaveResult> {
    if (!this.running) return this.start();
    if (!this.queued) {
      this.queued = this.running.then(() => {
        this.queued = null;
        return this.start();
      });
    }
    return this.queued;
  }

  private start(): Promise<SaveResult> {
    const running: Promise<SaveResult> = this.write().finally(() => {
      if (this.running === running) this.running = null;
    });
    this.running = running;
    return running;
  }

  private async write(): Promise<SaveResult> {
    const target = this.target;
    if (!target) return { status: 'failed', message: 'No project is open.' };
    try {
      const snapshot = target.documentSnapshot();
      const data = this.options.serialize(snapshot.document);
      const native = this.options.native;
      if (!native) {
        this.options.download(data, snapshot.document.project.name);
        // A download request has no persistence acknowledgment: the saved point stays.
        return { status: 'download-requested', dirty: target.dirty };
      }
      const sequence = ++this.sequence;
      const current = this.destination;
      let outcome: SaveOutcome;
      let written: DocumentRef;
      if (current) {
        outcome = await native.saveProject(current.handle, data, sequence, snapshot.revision);
        written = current;
      } else {
        const saved = await native.saveProjectAs(target.project.metadata.name, data, sequence, snapshot.revision);
        if (!saved) return { status: 'canceled' };
        written = { handle: saved.handle, name: saved.name };
        // The project may have been replaced while the dialog was open.
        if (this.target !== target) {
          this.release(written);
          return { status: 'stale' };
        }
        this.setDestination(written);
        outcome = saved.saved;
      }
      if (this.target !== target) return { status: 'stale' };
      if (outcome.status === 'conflict') {
        // A06.05: nothing was written; the next Save asks where to keep this version.
        if (this.destination?.handle === written.handle) {
          this.release(written);
          this.setDestination(null);
        }
        return { status: 'conflict', change: outcome.change, message: handleSaveConflict(target, outcome.change) };
      }
      // Only an acknowledgment of exactly this request marks its revision saved.
      if (outcome.status !== 'saved' || outcome.sequence !== sequence || outcome.revision !== snapshot.revision) {
        return { status: 'superseded' };
      }
      target.markSaved(snapshot.revision, snapshot.document.project.updatedAt);
      return { status: 'saved', dirty: target.dirty };
    } catch (error) {
      return { status: 'failed', message: (error as Error).message };
    }
  }

  private setDestination(document: DocumentRef | null): void {
    this.destination = document;
    this.options.onDocumentChange?.(document);
  }

  /** Tell the main process a handle is no longer used; failures do not matter. */
  private release(document: DocumentRef): void {
    this.options.native?.releaseDocument(document.handle).catch(() => {});
  }
}

/** The status-line notice for a save result, or null when there is nothing to say. */
export function saveNotice(result: SaveResult): { text: string; error?: boolean } | null {
  switch (result.status) {
    case 'saved':
      return { text: result.dirty ? 'Saved. Newer edits are still unsaved.' : 'Project saved.' };
    case 'download-requested':
      return { text: result.dirty
        ? 'Download requested (.uml.json). Verify the file; changes remain unsaved.'
        : 'Download requested (.uml.json). Verify the file before closing.' };
    case 'superseded':
      return { text: 'A newer save replaced this one. Changes remain unsaved until it finishes.', error: true };
    case 'conflict':
      return { text: result.message, error: true };
    case 'failed':
      return { text: `Could not save project (${result.message}). Your changes remain unsaved.`, error: true };
    case 'canceled':
    case 'stale':
      return null;
  }
}
