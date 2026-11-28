import { describe, expect, it } from 'vitest';
import { WriteQueue } from './writeQueue';

describe('A06.04 WriteQueue', () => {
  it('runs tasks for one file in order, one at a time, even after a failure', async () => {
    const queue = new WriteQueue();
    const log: string[] = [];
    const task = (name: string, fail = false) => async () => {
      log.push(`start ${name}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      log.push(`end ${name}`);
      if (fail) throw new Error(name);
      return name;
    };
    const results = await Promise.allSettled([
      queue.run('/a/file', task('1')),
      queue.run('/a/./file', task('2', true)),
      queue.run('/a/file', task('3')),
    ]);
    expect(log).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(queue.pending).toBe(0);
  });

  it('does not make different files wait for each other', async () => {
    const queue = new WriteQueue();
    const log: string[] = [];
    let release!: () => void;
    const blocked = queue.run('/a', () => new Promise<void>((resolve) => { release = resolve; }));
    await queue.run('/b', async () => { log.push('b'); });
    expect(log).toEqual(['b']);
    release();
    await blocked;
  });
});
