import path from 'node:path';

// =============================================================================
// One write at a time per file (A06.04)
//
// Tasks for the same file run strictly in the order they were queued, each
// after the previous one settles (success or failure). Different files do not
// wait for each other.
// =============================================================================

export class WriteQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(filePath: string, task: () => Promise<T>): Promise<T> {
    const key = path.resolve(filePath);
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail = next.catch(() => {});
    this.tails.set(key, tail);
    // Forget the file once its last queued task is done.
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return next;
  }

  /** Files with queued or running writes (for tests and diagnostics). */
  get pending(): number {
    return this.tails.size;
  }
}
