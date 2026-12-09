import { describe, expect, it, vi } from 'vitest';
import { createProject } from './projectFactory';
import { ProjectSession } from './projectSession';
import { ProjectFiles, saveNotice, type NativeProjectFiles, type SaveOutcome } from './projectFiles';
import { readProjectFile, writeProjectFile } from '../parser/project/projectFileIO';

interface Call { kind: 'save' | 'save-as'; data: string; sequence: number; revision: number; resolve: (value: unknown) => void; reject: (error: Error) => void }

/** A desktop bridge whose answers the test releases one by one. */
function fakeNative() {
  const calls: Call[] = [];
  const released: string[] = [];
  let handles = 0;
  const pending = <T,>(kind: Call['kind'], data: string, sequence: number, revision: number) =>
    new Promise<T>((resolve, reject) => calls.push({ kind, data, sequence, revision, resolve: resolve as (value: unknown) => void, reject }));
  const native: NativeProjectFiles = {
    saveProject: (_handle, data, sequence, revision) => pending<SaveOutcome>('save', data, sequence, revision),
    saveProjectAs: (_name, data, sequence, revision) => pending('save-as', data, sequence, revision),
    releaseDocument: async (handle) => { released.push(handle); },
  };
  const ack = (call: Call): SaveOutcome => ({ status: 'saved', sequence: call.sequence, revision: call.revision });
  const answerAs = (call: Call, outcome: SaveOutcome = ack(call)) =>
    call.resolve({ handle: `handle-${++handles}`, name: `file-${handles}.uml.json`, saved: outcome });
  return { native, calls, released, ack, answerAs };
}

function setup(document: { handle: string; name: string } | null = { handle: 'opened', name: 'a.uml.json' }) {
  const bridge = fakeNative();
  const download = vi.fn();
  let ids = 0;
  const files = new ProjectFiles({
    native: bridge.native,
    download,
    createId: () => `copy-${++ids}`,
    serialize: (doc) => writeProjectFile(doc, { app: 'UML Studio', version: 'test' }),
  });
  const session = new ProjectSession(createProject('Saving'), vi.fn());
  session.addDiagram('One', 'class');
  files.attach(session, document);
  return { ...bridge, files, session, download };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('A07.01 acknowledged save revisions', () => {
  it('marks only the acknowledged revision saved and keeps later edits dirty', async () => {
    const { files, session, calls, ack } = setup();
    const saving = files.save();
    await flush();
    session.markUnsaved(); // an edit while the write runs
    calls[0].resolve(ack(calls[0]));
    expect(await saving).toEqual({ status: 'saved', dirty: true });
    expect(session.dirty).toBe(true);
    const again = files.save();
    await flush();
    calls[1].resolve(ack(calls[1]));
    expect(await again).toEqual({ status: 'saved', dirty: false });
    expect(session.dirty).toBe(false);
  });

  it('leaves the project dirty when the save dialog is canceled or the write fails', async () => {
    const cancel = setup(null);
    const canceled = cancel.files.save();
    await flush();
    cancel.calls[0].resolve(null);
    expect(await canceled).toEqual({ status: 'canceled' });
    expect(cancel.session.dirty).toBe(true);
    expect(cancel.files.document).toBeNull();

    const fail = setup();
    const failed = fail.files.save();
    await flush();
    fail.calls[0].reject(new Error('disk full'));
    expect(await failed).toEqual({ status: 'failed', message: 'disk full' });
    expect(fail.session.dirty).toBe(true);
    expect(saveNotice(await failed)?.error).toBe(true);
  });

  it('does not mark anything saved from an answer for another request or a superseded one', async () => {
    const { files, session, calls } = setup();
    const first = files.save();
    await flush();
    calls[0].resolve({ status: 'saved', sequence: calls[0].sequence + 1, revision: calls[0].revision });
    expect(await first).toEqual({ status: 'superseded' });
    const second = files.save();
    await flush();
    calls[1].resolve({ status: 'superseded', newerSequence: 99, sequence: calls[1].sequence, revision: calls[1].revision });
    expect(await second).toEqual({ status: 'superseded' });
    expect(session.dirty).toBe(true);
  });

  it('runs one save at a time; requests during a save share one follow-up with a fresh snapshot', async () => {
    const { files, session, calls, ack } = setup();
    const first = files.save();
    await flush();
    session.markUnsaved();
    const second = files.save();
    const third = files.save();
    expect(third).toBe(second);
    await flush();
    expect(calls).toHaveLength(1); // the follow-up waits for the running write
    calls[0].resolve(ack(calls[0]));
    await first;
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[1].sequence).toBeGreaterThan(calls[0].sequence);
    expect(calls[1].revision).toBe(session.revision);
    calls[1].resolve(ack(calls[1]));
    expect(await second).toEqual({ status: 'saved', dirty: false });
  });

  it('never moves the saved point backwards for a late acknowledgment', () => {
    const session = new ProjectSession(createProject('Order'), vi.fn());
    session.markUnsaved();
    const older = session.revision;
    session.markUnsaved();
    expect(session.markSaved(session.revision, 'now')).toBe(true);
    expect(session.markSaved(older, 'later')).toBe(false);
    expect(session.dirty).toBe(false);
    expect(session.markSaved(session.revision + 1, 'future')).toBe(false);
  });

  it('a first save adopts the chosen destination only on success', async () => {
    const { files, calls, answerAs } = setup(null);
    const saving = files.save();
    await flush();
    expect(calls[0].kind).toBe('save-as');
    answerAs(calls[0]);
    expect((await saving).status).toBe('saved');
    expect(files.document?.handle).toBe('handle-1');
  });

  it('a conflict leaves the file alone, drops the destination and keeps the project unsaved', async () => {
    const { files, session, calls, released } = setup();
    session.markSaved(session.revision, 'now');
    const saving = files.save();
    await flush();
    calls[0].resolve({ status: 'conflict', change: 'modified', sequence: calls[0].sequence, revision: calls[0].revision });
    const result = await saving;
    expect(result.status).toBe('conflict');
    expect(session.dirty).toBe(true);
    expect(files.document).toBeNull();
    expect(released).toEqual(['opened']);
  });
});

describe('A07.03 browser download requests', () => {
  it('requests a download without acknowledging persistence', async () => {
    const download = vi.fn();
    const files = new ProjectFiles({ download, serialize: () => '{}' });
    const session = new ProjectSession(createProject('Browser'), vi.fn());
    session.markUnsaved();
    files.attach(session, null);
    expect(await files.save()).toEqual({ status: 'download-requested', dirty: true });
    expect(download).toHaveBeenCalledWith('{}', 'Browser');
    expect(session.dirty).toBe(true);
  });
});

describe('A07.02 Save As forks the project', () => {
  const reopen = (data: string) => {
    const opened = readProjectFile(data, { createId: () => 'unused' });
    if (!opened.success) throw new Error(opened.errors[0].message);
    return opened.data;
  };

  it('writes a copy with a new identity and switches to it only after success', async () => {
    const { files, session, calls, ack, answerAs, released } = setup();
    const original = session.projectId;
    session.project.metadata.createdAt = '2020-01-01T00:00:00.000Z';
    const first = files.save();
    await flush();
    calls[0].resolve(ack(calls[0]));
    await first;

    session.markUnsaved();
    const copying = files.saveAs();
    await flush();
    expect(calls[1].kind).toBe('save-as');
    expect(session.projectId).toBe(original); // nothing switches before the answer
    expect(files.document?.handle).toBe('opened');
    answerAs(calls[1]);
    expect(await copying).toEqual({ status: 'saved', dirty: false });
    expect(session.projectId).toBe('copy-1');
    expect(files.document?.handle).toBe('handle-1');
    expect(released).toEqual(['opened']);

    // Both files reopen; same diagrams, different project identities.
    const before = reopen(calls[0].data);
    const copy = reopen(calls[1].data);
    expect(before.projectId).toBe(original);
    expect(copy.projectId).toBe('copy-1');
    expect(Object.keys(copy.project.diagrams)).toEqual(Object.keys(before.project.diagrams));
    // Device history is keyed by creation time and name today: the copy gets its own.
    expect(copy.project.metadata.createdAt).not.toBe(before.project.metadata.createdAt);
    expect(session.project.metadata.createdAt).toBe(copy.project.metadata.createdAt);

    // Later saves go to the copy under its identity.
    const next = files.save();
    await flush();
    expect(calls[2].kind).toBe('save');
    expect(reopen(calls[2].data).projectId).toBe('copy-1');
    calls[2].resolve(ack(calls[2]));
    await next;
  });

  it('keeps the original identity, destination and unsaved state when canceled or failed', async () => {
    const { files, session, calls, released } = setup();
    const original = session.projectId;
    const canceled = files.saveAs();
    await flush();
    calls[0].resolve(null);
    expect(await canceled).toEqual({ status: 'canceled' });
    const failed = files.saveAs();
    await flush();
    calls[1].reject(new Error('permission denied'));
    expect((await failed).status).toBe('failed');
    expect(session.projectId).toBe(original);
    expect(files.document?.handle).toBe('opened');
    expect(session.dirty).toBe(true);
    expect(released).toEqual([]);
  });

  it('still forks when the file was dropped after an external-change conflict', async () => {
    const { files, session, calls, answerAs } = setup();
    const original = session.projectId;
    const conflicted = files.save();
    await flush();
    calls[0].resolve({ status: 'conflict', change: 'modified', sequence: calls[0].sequence, revision: calls[0].revision });
    await conflicted;
    expect(files.document).toBeNull();
    // Both a plain Save (which now asks for a file) and Save As write a copy.
    const saving = files.save();
    await flush();
    expect(calls[1].kind).toBe('save-as');
    answerAs(calls[1]);
    await saving;
    expect(session.projectId).not.toBe(original);
    const forked = session.projectId;
    const copying = files.saveAs();
    await flush();
    answerAs(calls[2]);
    await copying;
    expect(session.projectId).not.toBe(forked);
  });

  it('keeps the identity when the project never had a file', async () => {
    const { files, session, calls, answerAs } = setup(null);
    const original = session.projectId;
    const saving = files.saveAs();
    await flush();
    answerAs(calls[0]);
    await saving;
    expect(session.projectId).toBe(original);
    expect(reopen(calls[0].data).projectId).toBe(original);
  });

  it('waits for a running save before asking for the copy', async () => {
    const { files, calls, ack, answerAs } = setup();
    const saving = files.save();
    const copying = files.saveAs();
    const after = files.save();
    await flush();
    expect(calls.map((call) => call.kind)).toEqual(['save']);
    calls[0].resolve(ack(calls[0]));
    await saving;
    await flush();
    expect(calls.map((call) => call.kind)).toEqual(['save', 'save-as']);
    answerAs(calls[1]);
    await copying;
    await flush();
    expect(calls.map((call) => call.kind)).toEqual(['save', 'save-as', 'save']);
    calls[2].resolve(ack(calls[2]));
    expect((await after).status).toBe('saved');
  });
});

describe('A07.08 replacing the project clears what belonged to the old one', () => {
  const replacement = () => {
    const next = new ProjectSession(createProject('Next'), vi.fn());
    next.markUnsaved();
    return next;
  };

  it('releases the old handle and ignores the old save when it finishes', async () => {
    const { files, calls, ack, released } = setup();
    const saving = files.save();
    await flush();
    const next = replacement();
    files.attach(next, null);
    expect(released).toEqual(['opened']);
    calls[0].resolve(ack(calls[0]));
    expect(await saving).toEqual({ status: 'stale' });
    expect(next.dirty).toBe(true);
    expect(files.document).toBeNull();
    expect(saveNotice({ status: 'stale' })).toBeNull();
  });

  it('drops a save queued for the old project instead of writing the new one', async () => {
    const { files, calls, ack } = setup();
    const first = files.save();
    const queued = files.save();
    await flush();
    files.attach(replacement(), null);
    calls[0].resolve(ack(calls[0]));
    await first;
    expect(await queued).toEqual({ status: 'stale' });
    expect(calls).toHaveLength(1);
  });

  it('releases the file a pending first save created for the old project', async () => {
    const { files, calls, answerAs, released } = setup(null);
    const saving = files.save();
    await flush();
    files.attach(replacement(), null);
    answerAs(calls[0]);
    expect(await saving).toEqual({ status: 'stale' });
    expect(released).toEqual(['handle-1']);
    expect(files.document).toBeNull();
  });

  it('does not report the old project’s revoked handle as a failure of the new one', async () => {
    const { files, calls } = setup();
    const saving = files.save();
    await flush();
    files.attach(replacement(), null);
    calls[0].reject(new Error('Refused: unknown document'));
    expect(await saving).toEqual({ status: 'stale' });
  });

  it('keeps the handle when the replacement continues the same file (restored snapshot)', async () => {
    const { files, released } = setup();
    files.attach(replacement(), { handle: 'opened', name: 'a.uml.json' });
    expect(released).toEqual([]);
    expect(files.document?.handle).toBe('opened');
  });
});
