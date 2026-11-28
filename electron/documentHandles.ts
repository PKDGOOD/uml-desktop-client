import { randomUUID } from 'node:crypto';
import { IpcRefusal } from './ipcPolicy';

// =============================================================================
// Approved document handles (A06.02)
//
// The renderer never names a file path. A path enters the main process only
// from a native dialog the user answered; the renderer receives an opaque,
// unguessable handle that is valid only for the window it was issued to and
// only until it is released or that window navigates or closes.
// =============================================================================

export const HANDLE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Entry {
  owner: number;
  filePath: string;
}

export class DocumentHandles {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly createId: () => string = randomUUID) {}

  /** Issues a handle for a dialog-approved path, owned by one window (webContents id). */
  issue(owner: number, filePath: string): string {
    const handle = this.createId();
    this.entries.set(handle, { owner, filePath });
    return handle;
  }

  /**
   * The approved path behind a handle. A fabricated, released, stale or
   * other-window handle gets the same refusal, so the answer does not reveal
   * whether the handle exists elsewhere.
   */
  resolve(owner: number, handle: string): string {
    const entry = this.entries.get(handle);
    if (!entry || entry.owner !== owner) throw new IpcRefusal('unknown document');
    return entry.filePath;
  }

  /** Drops one handle of this window; other windows' handles are untouched. */
  release(owner: number, handle: string): void {
    if (this.entries.get(handle)?.owner === owner) this.entries.delete(handle);
  }

  /** Drops every handle of a window that closed, reloaded or navigated away. */
  releaseAll(owner: number): void {
    for (const [handle, entry] of this.entries) if (entry.owner === owner) this.entries.delete(handle);
  }

  has(handle: string): boolean {
    return this.entries.has(handle);
  }

  /** Number of live handles (for tests and diagnostics). */
  get size(): number {
    return this.entries.size;
  }
}
