// =============================================================================
// Recovery checkpoints (A08.04, P-08)
//
// After an edit, the open project is written to device history as a
// `checkpoint` record within two seconds. The first edit that is not yet
// stored starts one timer (`delayMs`, 1 s by default); later edits do not
// restart it, so continuous typing cannot postpone a checkpoint. Edits made
// while a checkpoint is being written start the next timer when it finishes.
// The acknowledged revision and time move only when the store has the record.
// A failed write is reported and retried on the next edit or by `retry()`.
//
// The checkpoint is captured from the session (`ProjectSession.recoverySnapshot`),
// so raw text drafts and accepted canvas/property changes are included, and
// unapplied property-form input, which only lives in the form, is not.
// =============================================================================

import type { HistoryStore } from './historyStore';

export interface RecoveryAck {
  /** The project the checkpoint was stored under (Save As gives the session a new one). */
  projectId: string;
  revision: number;
  /** ISO time the checkpoint was stored. */
  at: string;
  recordId: string;
}

export type RecoveryState =
  | { status: 'idle'; acknowledged?: RecoveryAck }
  | { status: 'pending' | 'writing'; acknowledged?: RecoveryAck }
  | { status: 'failed'; acknowledged?: RecoveryAck; error: string }
  | { status: 'unavailable'; reason: string };

export interface CheckpointCapture {
  projectId: string;
  projectName: string;
  content: string;
  revision: number;
}

export interface TimerApi {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const DEFAULT_CHECKPOINT_DELAY_MS = 1000;

export interface RecoveryCheckpointOptions {
  store: HistoryStore;
  /** The project as it is now; called when the timer fires. */
  capture: () => CheckpointCapture;
  onState: (state: RecoveryState) => void;
  /** Why checkpoints cannot be stored here; when set, nothing is ever written. */
  unavailable?: string;
  delayMs?: number;
  timers?: TimerApi;
}

const realTimers: TimerApi = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class RecoveryCheckpoints {
  private timer: unknown = null;
  private writing: Promise<void> | null = null;
  private latest = 0;
  private acknowledged?: RecoveryAck;
  private error?: string;
  private disposed = false;
  private readonly delayMs: number;
  private readonly timers: TimerApi;

  constructor(private readonly options: RecoveryCheckpointOptions) {
    this.delayMs = options.delayMs ?? DEFAULT_CHECKPOINT_DELAY_MS;
    this.timers = options.timers ?? realTimers;
    this.emit();
  }

  get state(): RecoveryState {
    if (this.options.unavailable) return { status: 'unavailable', reason: this.options.unavailable };
    if (this.error !== undefined) return { status: 'failed', acknowledged: this.acknowledged, error: this.error };
    if (this.writing) return { status: 'writing', acknowledged: this.acknowledged };
    if (this.timer !== null) return { status: 'pending', acknowledged: this.acknowledged };
    return { status: 'idle', acknowledged: this.acknowledged };
  }

  /** Call after every session change with the session's revision. */
  notify(revision: number): void {
    if (this.disposed || this.options.unavailable) return;
    this.latest = Math.max(this.latest, revision);
    this.schedule();
  }

  /** Try again now after a failure. */
  retry(): Promise<void> {
    if (this.disposed || this.options.unavailable) return Promise.resolve();
    this.cancelTimer();
    return this.write();
  }

  /** Write any unacknowledged revision now (tests, orderly shutdown). */
  async flush(): Promise<void> {
    if (this.writing) await this.writing;
    if (this.timer !== null || this.needsCheckpoint()) {
      this.cancelTimer();
      await this.write();
    }
  }

  /** Stop: no timer fires and no state is reported afterward. A write in flight still finishes. */
  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
  }

  private needsCheckpoint(): boolean {
    return this.latest > (this.acknowledged?.revision ?? 0);
  }

  private schedule(): void {
    if (this.timer !== null || this.writing || !this.needsCheckpoint()) return;
    this.timer = this.timers.set(() => { this.timer = null; void this.write(); }, this.delayMs);
    this.emit();
  }

  private cancelTimer(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }

  private write(): Promise<void> {
    if (this.writing) return this.writing;
    const run = (async () => {
      try {
        const capture = this.options.capture();
        this.latest = Math.max(this.latest, capture.revision);
        if (capture.revision <= (this.acknowledged?.revision ?? 0)) return;
        const record = await this.options.store.put(capture.projectId, {
          kind: 'checkpoint',
          description: 'Recovery checkpoint',
          projectName: capture.projectName,
          content: capture.content,
          revision: capture.revision,
        });
        this.acknowledged = { projectId: capture.projectId, revision: capture.revision, at: record.createdAt, recordId: record.id };
        this.error = undefined;
      } catch (error) {
        this.error = (error as Error).message;
      }
    })();
    this.writing = run.finally(() => {
      this.writing = null;
      if (this.disposed) return;
      // Edits made during the write get their own checkpoint; a failure waits for the next edit or retry().
      if (this.error === undefined) this.schedule();
      this.emit();
    });
    this.emit();
    return this.writing;
  }

  private emit(): void {
    if (!this.disposed) this.options.onState(this.state);
  }
}
