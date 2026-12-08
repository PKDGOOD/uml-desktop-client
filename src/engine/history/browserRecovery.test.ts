import { describe, expect, it } from 'vitest';
import { HistoryStore } from './historyStore';
import { BrowserStorageFullError, localStorageHistoryBackend, type KeyValueStorage } from './historyBackend';
import { BROWSER_HISTORY_RETENTION, historyBackendFor } from './projectHistory';
import { RecoveryCheckpoints, type RecoveryState } from './recoveryCheckpoints';
import { ProjectSession } from '../projectSession';
import { createExampleProject } from '../projectFactory';
import { readProjectFile, writeProjectFile } from '../../parser/project/projectFileIO';
import { fakeStorage } from './testStorage';

/** localStorage with a character budget, like a browser's per-site quota. */
function limitedStorage(capacity: number): KeyValueStorage & { values: Map<string, string> } {
  const base = fakeStorage();
  return {
    ...base,
    get length() { return base.values.size; },
    setItem(key: string, value: string) {
      const used = [...base.values].reduce((sum, [k, v]) => sum + (k === key ? 0 : k.length + v.length), 0);
      if (used + key.length + value.length > capacity) throw new DOMException('quota', 'QuotaExceededError');
      base.values.set(key, value);
    },
  };
}

function browserSession(storage: KeyValueStorage) {
  const choice = historyBackendFor({ storage: () => storage as Storage });
  const store = new HistoryStore(choice.backend, { retention: choice.retention });
  const session = new ProjectSession(createExampleProject('Shop'), () => {}, { projectId: 'shop' });
  const id = Object.keys(session.project.diagrams)[0];
  session.getSession(id);
  const states: RecoveryState[] = [];
  const checkpoints = new RecoveryCheckpoints({
    store, unavailable: choice.unavailable, onState: (state) => states.push(state),
    capture: () => {
      const { document, revision } = session.recoverySnapshot();
      return { projectId: 'shop', projectName: 'Shop', content: writeProjectFile(document, { app: 'UML Studio', version: 'test' }), revision };
    },
  });
  return { choice, store, session, id, checkpoints, states };
}

describe('browser evaluation drafts (A08.10)', () => {
  it('keeps an acknowledged invalid draft across a reload', async () => {
    const storage = fakeStorage();
    const { session, id, checkpoints, choice } = browserSession(storage);
    expect(choice.backend.location).toBe('browser');
    expect(choice.retention).toEqual(BROWSER_HISTORY_RETENTION);
    session.editText(id, 'not valid DSL {');
    checkpoints.notify(session.revision);
    await checkpoints.flush();
    expect(checkpoints.state).toMatchObject({ status: 'idle', acknowledged: { revision: session.revision } });

    // A reload starts with nothing but the browser's storage.
    const reloaded = new HistoryStore(localStorageHistoryBackend(storage));
    const [checkpoint] = (await reloaded.list('shop')).records;
    const opened = readProjectFile(await reloaded.read('shop', checkpoint.id), { createId: () => 'x' });
    expect(opened.success && opened.data.project.diagramTexts?.[id]).toBe('not valid DSL {');
    expect(opened.success && opened.data.invalidDrafts).toEqual([id]);
  });

  it('reports a full browser storage and keeps the last acknowledged draft', async () => {
    const storage = limitedStorage(60_000);
    const { session, id, checkpoints, store } = browserSession(storage);
    session.editText(id, `${session.text(id)}\n// first`);
    checkpoints.notify(session.revision);
    await checkpoints.flush();
    const first = checkpoints.state;
    expect(first.status).toBe('idle');
    const firstRevision = 'acknowledged' in first ? first.acknowledged!.revision : -1;

    session.editText(id, `${session.text(id)}\n// ${'x'.repeat(40_000)}`);
    checkpoints.notify(session.revision);
    await checkpoints.flush();
    expect(checkpoints.state).toMatchObject({ status: 'failed', acknowledged: { revision: firstRevision }, error: new BrowserStorageFullError().message });

    const listing = await new HistoryStore(localStorageHistoryBackend(storage)).list('shop');
    expect(listing.records.map((record) => record.revision)).toEqual([firstRevision]);
    const kept = readProjectFile(await store.read('shop', listing.records[0].id), { createId: () => 'x' });
    expect(kept.success && kept.data.project.diagramTexts?.[id]?.endsWith('// first')).toBe(true);
  });

  it('says recovery is unavailable when the browser denies storage, and claims nothing', async () => {
    const denied = { ...fakeStorage(), setItem() { throw new DOMException('denied', 'SecurityError'); } };
    const { checkpoints, session, id, states } = browserSession(denied);
    session.editText(id, `${session.text(id)}\n// lost on close`);
    checkpoints.notify(session.revision);
    await checkpoints.flush();
    expect(states.every((state) => state.status === 'unavailable')).toBe(true);
    expect(checkpoints.state).toEqual({ status: 'unavailable', reason: expect.stringMatching(/refused local storage/) });
  });
});

describe('browser storage already full at startup (review fix)', () => {
  it('keeps stored history listed and deletable instead of switching to memory', async () => {
    const storage = fakeStorage();
    const earlier = new HistoryStore(localStorageHistoryBackend(storage));
    const record = await earlier.put('shop', { kind: 'manual', projectName: 'Shop', content: '{}' });
    const full = { ...storage, get length() { return storage.values.size; }, setItem() { throw new DOMException('quota', 'QuotaExceededError'); } };
    const choice = historyBackendFor({ storage: () => full as unknown as Storage });
    expect(choice.backend.location).toBe('browser');
    expect(choice.unavailable).toBeUndefined();
    const store = new HistoryStore(choice.backend);
    expect((await store.list('shop')).records.map((entry) => entry.id)).toEqual([record.id]);
    await expect(store.put('shop', { kind: 'manual', projectName: 'Shop', content: '{}' })).rejects.toBeInstanceOf(BrowserStorageFullError);
  });
});
