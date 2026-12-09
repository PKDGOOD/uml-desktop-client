import { describe, expect, it } from 'vitest';
import { HistoryStore, projectKey, sessionMarkerKey, type SessionMarker } from './historyStore';
import { memoryHistoryBackend } from './historyBackend';
import {
  SessionRecorder, createSessionId, deleteRecovery, findInterruptedSessions, readRecoveredProject, releaseInterrupted,
} from './interruptedSessions';
import { RecoveryCheckpoints } from './recoveryCheckpoints';
import { checkpointCapture } from './projectHistory';
import { ProjectSession } from '../projectSession';
import { createExampleProject } from '../projectFactory';
import { writeProjectFile } from '../../parser/project/projectFileIO';

const WRITER = { app: 'UML Studio', version: 'test' };

/** One app window: a project session, its checkpoints and its session marker, over shared device storage. */
function window(entries: Map<string, string>, options: { projectId?: string; destination?: string } = {}) {
  const store = new HistoryStore(memoryHistoryBackend(entries));
  const projectId = options.projectId ?? 'shop';
  const session = new ProjectSession(createExampleProject('Shop'), () => {}, { projectId });
  const id = Object.keys(session.project.diagrams)[0];
  session.getSession(id);
  const recorder = new SessionRecorder({ store, sessionId: createSessionId() });
  const checkpoints = new RecoveryCheckpoints({ store, onState: () => {}, capture: () => checkpointCapture(session, WRITER) });
  const sync = async () => {
    const state = checkpoints.state;
    const ack = state.status === 'unavailable' ? undefined : state.acknowledged;
    await recorder.update({
      projectId, projectName: 'Shop', unsaved: session.dirty,
      ...(options.destination ? { destination: options.destination } : {}),
      ...(ack ? { checkpoint: { recordId: ack.recordId, at: ack.at, revision: ack.revision } } : {}),
    });
  };
  /** Edit, wait for the acknowledged checkpoint, and record it in the marker. */
  const edit = async (text: string) => {
    session.editText(id, text);
    checkpoints.notify(session.revision);
    await checkpoints.flush();
    await sync();
  };
  return { store, session, id, recorder, checkpoints, sync, edit };
}

/** Forced termination: the window's objects are dropped without any cleanup. */
const restart = (entries: Map<string, string>) => new HistoryStore(memoryHistoryBackend(entries));

describe('interrupted-session recovery (A08.05)', () => {
  it('offers the acknowledged checkpoint after a forced termination, with project, file and time', async () => {
    const entries = new Map<string, string>();
    const first = window(entries, { destination: 'shop.uml.json' });
    await first.edit('class Draft {');
    const acknowledged = first.checkpoints.state;

    const store = restart(entries);
    const scan = await findInterruptedSessions(store, { currentSessionId: createSessionId() });
    expect(scan.problems).toEqual([]);
    expect(scan.sessions).toHaveLength(1);
    const [found] = scan.sessions;
    expect(found.project).toMatchObject({ projectId: 'shop', projectName: 'Shop', destination: 'shop.uml.json', unsaved: true });
    expect(found.project.checkpoint).toMatchObject({ recordId: 'acknowledged' in acknowledged ? acknowledged.acknowledged!.recordId : '' });
    const project = await readRecoveredProject(store, found);
    // The invalid raw draft is recovered as it was acknowledged.
    expect(project.diagramTexts?.[first.id]).toBe('class Draft {');
  });

  it('offers nothing after a clean exit or when nothing was unsaved', async () => {
    const entries = new Map<string, string>();
    const clean = window(entries);
    await clean.edit('class Saved {}');
    await clean.recorder.end();
    expect(entries.has(sessionMarkerKey(clean.recorder.sessionId))).toBe(false);

    const saved = window(entries);
    await saved.edit('class A {}');
    await saved.recorder.update({ projectId: 'shop', projectName: 'Shop', unsaved: false });

    const store = restart(entries);
    expect((await findInterruptedSessions(store, { currentSessionId: 'other' })).sessions).toEqual([]);
    // The stale marker is removed; the checkpoints stay in history.
    expect((await store.listSessions()).sessions).toEqual([]);
    expect((await store.list('shop')).records.length).toBeGreaterThan(0);
  });

  it('a marker written after a clean end is not written again', async () => {
    const entries = new Map<string, string>();
    const ended = window(entries);
    await ended.recorder.end();
    await ended.edit('class Late {}');
    expect((await restart(entries).listSessions()).sessions).toEqual([]);
  });

  it('flush reports whether the newest marker is stored', async () => {
    const entries = new Map<string, string>();
    const backend = memoryHistoryBackend(entries);
    const store = new HistoryStore(backend);
    const recorder = new SessionRecorder({ store, sessionId: 's-flush' });
    await recorder.update({ projectId: 'shop', projectName: 'Shop', unsaved: false });
    expect(await recorder.flush()).toBe(true);
    backend.write = async () => { throw new Error('storage full'); };
    await recorder.update({ projectId: 'shop', projectName: 'Shop', unsaved: true });
    expect(await recorder.flush()).toBe(false);
  });

  it('leaves running sessions and this session alone', async () => {
    const entries = new Map<string, string>();
    const other = window(entries);
    await other.edit('class Other {}');
    const mine = window(entries);
    await mine.edit('class Mine {}');
    const store = restart(entries);
    const scan = await findInterruptedSessions(store, {
      currentSessionId: mine.recorder.sessionId, liveSessionIds: new Set([other.recorder.sessionId]),
    });
    expect(scan.sessions).toEqual([]);
    expect((await store.listSessions()).sessions).toHaveLength(2);
  });

  it('Keep for later: the next start offers it again, and retention keeps its checkpoint meanwhile', async () => {
    const entries = new Map<string, string>();
    const first = window(entries);
    await first.edit('class Kept {}');
    let store = restart(entries);
    const [kept] = (await findInterruptedSessions(store, { currentSessionId: 'second' })).sessions;

    // The same project is edited again in a later session: more checkpoints than the two kept.
    const second = window(entries);
    for (let index = 0; index < 4; index++) await second.edit(`class Later${index} {}`);
    const records = (await second.store.list('shop')).records;
    expect(records.some((record) => record.id === kept.record.id)).toBe(true);
    expect(records.filter((record) => record.kind === 'checkpoint')).toHaveLength(3);
    await second.recorder.end();

    store = restart(entries);
    const again = await findInterruptedSessions(store, { currentSessionId: 'third' });
    expect(again.sessions.map((item) => item.record.id)).toEqual([kept.record.id]);
    expect((await readRecoveredProject(store, again.sessions[0])).diagramTexts?.[first.id]).toBe('class Kept {}');
  });

  it('retention never removes a pinned checkpoint to make room', async () => {
    const entries = new Map<string, string>();
    const first = window(entries);
    await first.edit('class Pinned {}');
    const [pinned] = (await findInterruptedSessions(restart(entries), { currentSessionId: 'x' })).sessions;
    const size = [...entries].reduce((sum, [, value]) => sum + value.length, 0);
    // Room for the pinned data plus one more checkpoint of another project.
    const store = new HistoryStore(memoryHistoryBackend(entries), { retention: { totalBytes: size + 40_000 } });
    const other = new ProjectSession(createExampleProject('Other'), () => {}, { projectId: 'other' });
    const content = writeProjectFile(other.documentSnapshot().document, WRITER);
    await store.put('other', { kind: 'checkpoint', projectName: 'Other', content });
    await expect(store.put('other', { kind: 'pre-delete', projectName: 'Other', content: content + ' '.repeat(40_000) }))
      .rejects.toThrow(/History storage is full/);
    expect((await store.list('shop')).records.some((record) => record.id === pinned.record.id)).toBe(true);
  });

  it('Recover: the new session pins the same checkpoint before the old marker goes', async () => {
    const entries = new Map<string, string>();
    const first = window(entries, { destination: 'shop.uml.json' });
    await first.edit('class Recovered {}');
    const store = restart(entries);
    const [found] = (await findInterruptedSessions(store, { currentSessionId: 'second' })).sessions;
    await readRecoveredProject(store, found);

    // The recovered copy has no file; its marker names the inherited checkpoint until it stores one.
    const recorder = new SessionRecorder({ store, sessionId: createSessionId() });
    await recorder.update({ projectId: 'shop', projectName: 'Shop', unsaved: true, checkpoint: found.project.checkpoint });
    await releaseInterrupted(store, found);

    // Interrupted again before any edit: the same work is offered, without a file destination.
    const again = await findInterruptedSessions(restart(entries), { currentSessionId: 'third' });
    expect(again.sessions).toHaveLength(1);
    expect(again.sessions[0].record.id).toBe(found.record.id);
    expect(again.sessions[0].project.destination).toBeUndefined();
  });

  it('Delete recovery removes the checkpoint and the marker only', async () => {
    const entries = new Map<string, string>();
    const first = window(entries);
    const manual = await first.store.put('shop', { kind: 'manual', projectName: 'Shop', content: writeProjectFile(first.session.documentSnapshot().document, WRITER) });
    await first.edit('class Gone {}');
    const store = restart(entries);
    const [found] = (await findInterruptedSessions(store, { currentSessionId: 'second' })).sessions;
    await deleteRecovery(store, found);
    expect((await findInterruptedSessions(restart(entries), { currentSessionId: 'third' })).sessions).toEqual([]);
    const left = (await store.list('shop')).records;
    expect(left.some((record) => record.id === found.record.id)).toBe(false);
    expect(left.some((record) => record.id === manual.id)).toBe(true);
  });

  it('reports a damaged marker and a missing checkpoint instead of offering nothing silently', async () => {
    const entries = new Map<string, string>();
    entries.set(sessionMarkerKey('s-broken'), '{not json');
    const first = window(entries);
    await first.edit('class Lost {}');
    const firstScan = await findInterruptedSessions(restart(entries), { currentSessionId: 'x' });
    expect(firstScan.problems).toEqual([expect.objectContaining({ entry: '_sessions/s-broken.json', reason: 'it is not valid JSON' })]);
    expect([...entries.keys()].filter((key) => key.startsWith('_sessions/quarantine/'))).toHaveLength(1);
    const [found] = firstScan.sessions;
    entries.delete(`${await projectKey('shop')}/${found.record.id}.json`);

    const scan = await findInterruptedSessions(restart(entries), { currentSessionId: 'y' });
    expect(scan.sessions).toEqual([]);
    expect(scan.problems.map((problem) => problem.reason)).toContain('the recovery copy of an interrupted session is missing or damaged');
    expect((await restart(entries).listSessions()).sessions).toEqual([]);
  });

  it('a recovered checkpoint that fails the Open rules is refused and nothing changes', async () => {
    const entries = new Map<string, string>();
    const store = restart(entries);
    const record = await store.put('shop', { kind: 'checkpoint', projectName: 'Shop', content: '{"format":"nope"}' });
    const marker: SessionMarker = {
      format: 'uml-studio-session', version: 1, sessionId: 's-old', startedAt: record.createdAt, updatedAt: record.createdAt,
      project: { projectId: 'shop', projectName: 'Shop', unsaved: true, checkpoint: { recordId: record.id, at: record.createdAt } },
    };
    await store.writeSession(marker);
    const [found] = (await findInterruptedSessions(store, { currentSessionId: 'x' })).sessions;
    await expect(readRecoveredProject(store, found)).rejects.toThrow(/cannot be opened/);
    expect((await store.listSessions()).sessions).toHaveLength(1);
  });

  it('keeps project history apart from the store’s own entries', async () => {
    expect(await projectKey('_sessions')).toMatch(/^h-/);
    expect(await projectKey('project-1')).toBe('project-1');
  });
});

describe('recovery prompt (A08.05)', () => {
  it('shows the project, its file and the checkpoint time with the three choices', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { RecoveryDialog } = await import('../../components/project/RecoveryDialog');
    const at = '2026-12-09T08:30:00.000Z';
    const session = {
      marker: { format: 'uml-studio-session', version: 1, sessionId: 's-a', startedAt: at, updatedAt: at },
      project: { projectId: 'shop', projectName: 'Shop', destination: 'shop.uml.json', unsaved: true, checkpoint: { recordId: 'r-1', at } },
      record: { id: 'r-1', kind: 'checkpoint', createdAt: at, description: '', projectName: 'Shop', sha256: '', bytes: 1 },
    } as const;
    const html = renderToStaticMarkup(createElement(RecoveryDialog, {
      session: structuredClone(session) as never, remaining: 1, busy: false, browser: false, onChoose: () => {},
    }));
    expect(html).toContain('Shop');
    expect(html).toContain('shop.uml.json is not changed unless you save over it');
    expect(html).toContain(new Date(at).toLocaleString());
    for (const label of ['Recover as unsaved copy', 'Keep for later', 'Delete recovery…', '1 more interrupted session']) expect(html).toContain(label);
  });
});
