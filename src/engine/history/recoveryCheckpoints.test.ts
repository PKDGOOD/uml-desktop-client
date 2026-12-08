import { describe, expect, it } from 'vitest';
import { HistoryStore } from './historyStore';
import { memoryHistoryBackend, type HistoryBackend } from './historyBackend';
import { RecoveryCheckpoints, type RecoveryState, type TimerApi } from './recoveryCheckpoints';
import { ProjectSession } from '../projectSession';
import { createExampleProject } from '../projectFactory';
import { readProjectFile, writeProjectFile } from '../../parser/project/projectFileIO';

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

class ManualTimers implements TimerApi {
  now = 0;
  private items: { at: number; callback: () => void; id: number }[] = [];
  private next = 1;
  set(callback: () => void, ms: number) { const id = this.next++; this.items.push({ at: this.now + ms, callback, id }); return id; }
  clear(handle: unknown) { this.items = this.items.filter((item) => item.id !== handle); }
  async advance(ms: number) {
    const target = this.now + ms;
    for (;;) {
      const due = this.items.filter((item) => item.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.items = this.items.filter((item) => item !== due);
      this.now = due.at;
      due.callback();
      await settle();
    }
    this.now = target;
  }
}

function setup(backend: HistoryBackend = memoryHistoryBackend()) {
  const store = new HistoryStore(backend);
  const session = new ProjectSession(createExampleProject('Shop'), () => {}, { projectId: 'shop' });
  const id = Object.keys(session.project.diagrams)[0];
  session.getSession(id);
  const timers = new ManualTimers();
  const states: { at: number; state: RecoveryState }[] = [];
  const checkpoints = new RecoveryCheckpoints({
    store,
    timers,
    onState: (state) => states.push({ at: timers.now, state }),
    capture: () => {
      const { document, revision } = session.recoverySnapshot();
      return { projectId: session.projectId, projectName: document.project.name, content: writeProjectFile(document, { app: 'UML Studio', version: 'test' }), revision };
    },
  });
  const edit = (suffix: string) => {
    session.editText(id, `${session.text(id)}\n// ${suffix}`);
    checkpoints.notify(session.revision);
  };
  return { store, session, id, timers, states, checkpoints, edit };
}

const acks = (states: { at: number; state: RecoveryState }[]) => states
  .map(({ at, state }) => ({ at, revision: 'acknowledged' in state ? state.acknowledged?.revision ?? 0 : 0 }))
  .filter((entry, index, all) => entry.revision > 0 && (index === 0 || all[index - 1].revision !== entry.revision));

describe('recovery checkpoints (A08.04)', () => {
  it('stores a checkpoint within two seconds of an edit, and none without edits', async () => {
    const { store, timers, states, edit } = setup();
    await timers.advance(5000);
    expect((await store.list('shop')).records).toEqual([]);
    edit('one');
    await timers.advance(2000);
    const [record] = (await store.list('shop')).records;
    expect(record).toMatchObject({ kind: 'checkpoint', revision: 1 });
    expect(acks(states)).toEqual([{ at: 6000, revision: 1 }]);
  });

  it('keeps checkpointing during continuous typing; each edit is acknowledged within two seconds', async () => {
    const { timers, states, edit, session } = setup();
    const edits: { at: number; revision: number }[] = [];
    for (let i = 0; i < 100; i++) {
      edit(`keystroke ${i}`);
      edits.push({ at: timers.now, revision: session.revision });
      await timers.advance(100);
    }
    await timers.advance(2000);
    const acknowledged = acks(states);
    expect(acknowledged.length).toBeGreaterThanOrEqual(9);
    for (const { at, revision } of edits) {
      const covered = acknowledged.find((ack) => ack.revision >= revision);
      expect(covered && covered.at - at).toBeLessThanOrEqual(2000);
    }
    // Retention keeps the two latest.
  });

  it('advances the acknowledged time only after the store has the record', async () => {
    let release!: () => void;
    const backend = memoryHistoryBackend();
    const slow: HistoryBackend = { ...backend, write: async (key, content) => { await new Promise<void>((resolve) => { release = resolve; }); return backend.write(key, content); } };
    const { timers, edit, checkpoints } = setup(slow);
    edit('slow');
    await timers.advance(1000);
    expect(checkpoints.state).toEqual({ status: 'writing', acknowledged: undefined });
    release();
    await settle();
    release(); // the index write
    await settle();
    expect(checkpoints.state).toMatchObject({ status: 'idle', acknowledged: { revision: 1 } });
  });

  it('reports a failed write without advancing, and recovers on the next edit or retry', async () => {
    const backend = memoryHistoryBackend();
    let fail = true;
    const flaky: HistoryBackend = { ...backend, write: async (key, content) => { if (fail) throw new Error('disk full'); return backend.write(key, content); } };
    const { timers, edit, checkpoints, store } = setup(flaky);
    edit('one');
    await timers.advance(1000);
    expect(checkpoints.state).toEqual({ status: 'failed', acknowledged: undefined, error: 'disk full' });
    await timers.advance(5000);
    expect((await store.list('shop')).records).toEqual([]);
    fail = false;
    await checkpoints.retry();
    expect(checkpoints.state).toMatchObject({ status: 'idle', acknowledged: { revision: 1 } });
    fail = true;
    edit('two');
    await timers.advance(1000);
    expect(checkpoints.state).toMatchObject({ status: 'failed', acknowledged: { revision: 1 } });
    fail = false;
    edit('three');
    await timers.advance(1000);
    expect(checkpoints.state).toMatchObject({ status: 'idle', acknowledged: { revision: 3 } });
  });

  it('writes nothing when history is unavailable and says so', () => {
    const states: RecoveryState[] = [];
    const checkpoints = new RecoveryCheckpoints({
      store: new HistoryStore(memoryHistoryBackend()), unavailable: 'no storage', onState: (state) => states.push(state),
      capture: () => { throw new Error('not called'); },
    });
    checkpoints.notify(5);
    expect(states).toEqual([{ status: 'unavailable', reason: 'no storage' }]);
  });

  it('stops after dispose', async () => {
    const { timers, edit, checkpoints, store } = setup();
    edit('one');
    checkpoints.dispose();
    await timers.advance(3000);
    expect((await store.list('shop')).records).toEqual([]);
  });
});

describe('ProjectSession.recoverySnapshot (A08.04)', () => {
  it('includes keystrokes still inside the debounce without committing them', () => {
    const session = new ProjectSession(createExampleProject('Shop'), () => {}, { projectId: 'shop' });
    const id = Object.keys(session.project.diagrams)[0];
    const sync = session.getSession(id)!;
    const text = `${session.text(id)}\nclass Invoice {\n}\n`;
    session.editText(id, text);
    const { document } = session.recoverySnapshot();
    expect(document.diagrams[id]).toMatchObject({ text, textStatus: 'in-sync' });
    expect(document.diagrams[id].model.elements.some((element) => element.properties.name === 'Invoice')).toBe(true);
    // Nothing was committed: the keystroke is still one pending undo step.
    expect(sync.history.canUndo()).toBe(false);
    expect(sync.sync.previewPendingText()).not.toBeNull();
    const reopened = readProjectFile(writeProjectFile(document, { app: 'UML Studio', version: 'test' }), { createId: () => 'x' });
    expect(reopened.success).toBe(true);
  });

  it('keeps an invalid pending draft verbatim with the last valid model', () => {
    const session = new ProjectSession(createExampleProject('Shop'), () => {}, { projectId: 'shop' });
    const id = Object.keys(session.project.diagrams)[0];
    session.getSession(id);
    const model = structuredClone(session.project.diagrams[id]);
    session.editText(id, 'classDiagram "Shop" {\n  class {');
    const { document } = session.recoverySnapshot();
    expect(document.diagrams[id]).toEqual({ model, text: 'classDiagram "Shop" {\n  class {', textStatus: 'invalid' });
  });
});

describe('checkpoint of a pending diagram type change (review fix)', () => {
  it('keeps the tree type in step with the previewed model so the checkpoint reopens', () => {
    const session = new ProjectSession(createExampleProject('Shop'), () => {}, { projectId: 'shop' });
    const id = Object.keys(session.project.diagrams)[0];
    session.getSession(id);
    const name = session.project.diagrams[id].name;
    session.editText(id, `@usecase-diagram "${name}"\nactor Customer\nusecase Order\nCustomer -- Order\n`);
    const { document } = session.recoverySnapshot();
    expect(document.diagrams[id].textStatus).toBe('in-sync');
    expect(document.diagrams[id].model.type).toBe('usecase');
    const reopened = readProjectFile(writeProjectFile(document, { app: 'UML Studio', version: 'test' }), { createId: () => 'x' });
    expect(reopened.success ? 'ok' : reopened.errors.map((error) => error.message)).toBe('ok');
  });
});

describe('checkpoints that could not be restored (review fix)', () => {
  it('reports a draft over the text limit as a failed checkpoint and keeps the restorable one', async () => {
    const { checkpointCapture } = await import('./projectHistory');
    const store = new HistoryStore(memoryHistoryBackend());
    const session = new ProjectSession(createExampleProject('Shop'), () => {}, { projectId: 'shop' });
    const id = Object.keys(session.project.diagrams)[0];
    session.getSession(id);
    const checkpoints = new RecoveryCheckpoints({
      store, onState: () => {}, capture: () => checkpointCapture(session, { app: 'UML Studio', version: 'test' }),
    });
    session.editText(id, `${session.text(id)}\n// small`);
    checkpoints.notify(session.revision);
    await checkpoints.flush();
    const good = session.revision;
    expect(checkpoints.state).toMatchObject({ status: 'idle', acknowledged: { revision: good } });

    for (let i = 0; i < 3; i++) {
      session.editText(id, `${session.text(id)}\n// ${'x'.repeat(1024 * 1024)}`);
      checkpoints.notify(session.revision);
      await checkpoints.flush();
    }
    expect(checkpoints.state).toMatchObject({ status: 'failed', acknowledged: { revision: good }, error: expect.stringMatching(/cannot be kept for recovery/) });
    expect((await store.list('shop')).records.map((record) => record.revision)).toEqual([good]);
  });
});

describe('checkpoint of a pending diagram rename (review fix)', () => {
  it('keeps the previewed name in the model and the tree', () => {
    const session = new ProjectSession(createExampleProject('Shop'), () => {}, { projectId: 'shop' });
    const id = Object.keys(session.project.diagrams)[0];
    session.getSession(id);
    const text = session.text(id).replace(/^@class-diagram "[^"]*"/, '@class-diagram "Renamed"');
    session.editText(id, text);
    const { document } = session.recoverySnapshot();
    expect(document.diagrams[id].model.name).toBe('Renamed');
    const find = (nodes: typeof document.tree): string | undefined => {
      for (const node of nodes) { if (node.id === id) return node.name; const inner = node.children && find(node.children); if (inner) return inner; }
      return undefined;
    };
    expect(find(document.tree)).toBe('Renamed');
    const reopened = readProjectFile(writeProjectFile(document, { app: 'UML Studio', version: 'test' }), { createId: () => 'x' });
    expect(reopened.success && reopened.data.project.diagrams[id].name).toBe('Renamed');
  });
});
