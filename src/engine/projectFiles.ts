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
  readonly projectId: string;
  adoptIdentity(projectId: string, createdAt?: string): void;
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
  /** New project IDs for Save As copies. */
  createId?(): string;
  /** Told whenever the destination changes, for display. */
  onDocumentChange?(document: DocumentRef | null): void;
}

export class ProjectFiles {
  private target: SaveTarget | null = null;
  private destination: DocumentRef | null = null;
  /**
   * Whether this project has been in a file, even if that handle was dropped
   * since (after an external-change conflict). Writing it to a newly chosen
   * file then makes a copy with its own identity, never a second file that
   * shares the original's project ID and device history.
   */
  private hadFile = false;
  /** Orders this window's save requests; never reset, so it outlives projects. */
  private sequence = 0;
  private running: Promise<SaveResult> | null = null;
  private queued: Promise<SaveResult> | null = null;
  private queuedMode: 'save' | 'save-as' = 'save';
  private queuedTarget: SaveTarget | null = null;

  constructor(private readonly options: ProjectFilesOptions) {}

  get document(): DocumentRef | null {
    return this.destination;
  }

  /** True while a save request is running or waiting to run. */
  get saving(): boolean {
    return this.running !== null || this.queued !== null;
  }

  /**
   * The project now being edited and the file it came from, if any (A07.08).
   * The previous project's handle is released unless the new one keeps it (a
   * restored snapshot), and anything still pending for the previous project
   * settles as `stale`: it cannot mark the new project saved, give it a
   * destination, or write it unasked.
   */
  attach(target: SaveTarget, document: DocumentRef | null): void {
    if (this.destination && this.destination.handle !== document?.handle) this.release(this.destination);
    this.target = target;
    this.hadFile = document !== null;
    this.setDestination(document);
  }

  /**
   * Saves the current project. A request made while another is running waits
   * for it and then saves a fresh snapshot, so two saves never race and the
   * later request carries the later edits. Requests made during that wait share it.
   */
  save(): Promise<SaveResult> {
    return this.enqueue('save');
  }

  /**
   * Saves a copy to a newly chosen file (A07.02). When the project already has
   * a file, the copy gets a new project identity, so it is a separate project
   * with its own device history; the original file is not touched. Only a
   * successful write switches the destination and identity; cancel or failure
   * keeps both. Waits for earlier requests first.
   */
  saveAs(): Promise<SaveResult> {
    return this.enqueue('save-as');
  }

  /** Requests run strictly one after another; a waiting plain save absorbs later ones. */
  private enqueue(mode: 'save' | 'save-as'): Promise<SaveResult> {
    const target = this.target;
    if (!this.running && !this.queued) return this.start(mode, target);
    if (mode === 'save' && this.queued && this.queuedMode === 'save' && this.queuedTarget === target) return this.queued;
    const after = this.queued ?? this.running!;
    const next: Promise<SaveResult> = after.then(() => {
      if (this.queued === next) this.queued = null;
      return this.start(mode, target);
    });
    this.queued = next;
    this.queuedMode = mode;
    this.queuedTarget = target;
    return next;
  }

  private start(mode: 'save' | 'save-as', target: SaveTarget | null): Promise<SaveResult> {
    const running: Promise<SaveResult> = this.write(mode, target).finally(() => {
      if (this.running === running) this.running = null;
    });
    this.running = running;
    return running;
  }

  private async write(mode: 'save' | 'save-as', target: SaveTarget | null): Promise<SaveResult> {
    if (!target) return { status: 'failed', message: 'No project is open.' };
    // A request queued for a project that has since been replaced is dropped.
    if (this.target !== target) return { status: 'stale' };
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
      if (current && mode === 'save') {
        outcome = await native.saveProject(current.handle, data, sequence, snapshot.revision);
        written = current;
      } else {
        // A copy of a project that already has (or had) a file is a new project (P-06).
        const identity = this.hadFile ? this.newId() : target.projectId;
        const fork = identity !== target.projectId;
        // The copy is created now. Device history is keyed by creation time and
        // name today (A08.01 will key it by project ID), so this also starts
        // the copy's own history instead of sharing the original's.
        if (fork) snapshot.document.project = { ...snapshot.document.project, id: identity, createdAt: new Date().toISOString() };
        const copy = fork ? this.options.serialize(snapshot.document) : data;
        const saved = await native.saveProjectAs(target.project.metadata.name, copy, sequence, snapshot.revision);
        if (!saved) return { status: 'canceled' };
        written = { handle: saved.handle, name: saved.name };
        // The project may have been replaced while the dialog was open.
        if (this.target !== target) {
          this.release(written);
          return { status: 'stale' };
        }
        // The new file exists now: the session edits it from here on.
        if (this.destination && this.destination.handle !== written.handle) this.release(this.destination);
        this.setDestination(written);
        this.hadFile = true;
        if (fork) target.adoptIdentity(identity, snapshot.document.project.createdAt);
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
      // A replaced project's handle is revoked; its failure is not the new project's.
      if (this.target !== target) return { status: 'stale' };
      return { status: 'failed', message: (error as Error).message };
    }
  }

  private newId(): string {
    return this.options.createId?.() ?? crypto.randomUUID();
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
