import { describe, expect, it, vi } from 'vitest';
import { describeFileStatus, type FileStatusInput } from './fileStatus';
import { createProject } from './projectFactory';
import { ProjectSession } from './projectSession';
import { ProjectFiles, type NativeProjectFiles } from './projectFiles';

const base: FileStatusInput = { saving: false, dirty: false, revision: 3, fileName: 'a.uml.json', record: null };
const label = (input: Partial<FileStatusInput>) => describeFileStatus({ ...base, ...input }).label;

describe('A07.07 distinct file status', () => {
  it('gives every state its own label', () => {
    const labels = [
      label({ record: { kind: 'saved', revision: 3, textErrors: false } }),
      label({ record: { kind: 'saved', revision: 3, textErrors: true } }),
      label({ saving: true, dirty: true }),
      label({ dirty: true, revision: 4, record: { kind: 'saved', revision: 3, textErrors: false } }),
      label({ dirty: true, fileName: null, record: { kind: 'download', revision: 3, textErrors: false } }),
      label({ dirty: true, record: { kind: 'conflict', change: 'modified' } }),
      label({ dirty: true, record: { kind: 'failed', message: 'disk full' } }),
      label({ fileName: null }),
    ];
    expect(labels).toEqual([
      'Saved',
      'Saved · text errors remain',
      'Saving…',
      'Unsaved changes',
      'Download requested — verify the file',
      'File changed outside UML Studio',
      'Unsaved changes · save failed',
      'Not saved to a file',
    ]);
    expect(new Set(labels).size).toBe(labels.length);
    // None of them can be read as the recovery pill (A08.04).
    for (const text of labels) expect(text).not.toMatch(/recover/i);
  });

  it('never says Saved for a download request, a new project or newer edits', () => {
    expect(label({ fileName: null, record: { kind: 'download', revision: 3, textErrors: false } })).not.toMatch(/^Saved/);
    expect(label({ fileName: null, record: null })).not.toMatch(/^Saved/);
    expect(label({ dirty: true, record: { kind: 'saved', revision: 2, textErrors: false } })).toBe('Unsaved changes');
    // A download of an older revision no longer describes the project.
    expect(label({ dirty: true, revision: 5, fileName: null, record: { kind: 'download', revision: 3, textErrors: false } })).toBe('Unsaved changes');
  });

  it('shows the destination and the saved time in the detail', () => {
    const status = describeFileStatus({ ...base, record: { kind: 'saved', revision: 3, at: '2026-12-09T09:30:00.000Z', textErrors: false } });
    expect(status.detail).toMatch(/^In a\.uml\.json, saved at /);
    expect(describeFileStatus({ ...base, record: { kind: 'saved', revision: 3, textErrors: true } }).detail).toMatch(/errors/);
  });

  it('a failed save keeps what the file held for when the project is clean again', () => {
    expect(label({ record: { kind: 'failed', message: 'x', saved: { kind: 'saved', revision: 3, textErrors: false } } })).toBe('Saved');
  });
});

describe('A07.07 ProjectFiles records what happened to the file', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('records an opened file, a saved revision with text errors, a failure and a conflict', async () => {
    let answer: (value: unknown) => void = () => {};
    const native: NativeProjectFiles = {
      saveProject: () => new Promise((resolve, reject) => { answer = (value) => (value instanceof Error ? reject(value) : resolve(value as never)); }),
      saveProjectAs: async () => null,
      releaseDocument: async () => {},
    };
    const onStatusChange = vi.fn();
    const files = new ProjectFiles({ native, download: vi.fn(), serialize: () => '{}', onStatusChange });
    const session = new ProjectSession(createProject('Status'), vi.fn());
    const id = session.addDiagram('One', 'class');
    files.attach(session, { handle: 'h', name: 'a.uml.json' }, { textErrors: false });
    expect(files.record).toEqual({ kind: 'saved', revision: session.revision, textErrors: false });

    session.editText(id, '@class-diagram "One"\nclass {');
    session.getSession(id)?.sync.flushPendingText();
    const saving = files.save();
    expect(files.saving).toBe(true);
    await flush();
    answer({ status: 'saved', sequence: 1, revision: session.revision });
    await saving;
    expect(files.record).toMatchObject({ kind: 'saved', revision: session.revision, textErrors: true });
    expect(describeFileStatus({ saving: files.saving, dirty: session.dirty, revision: session.revision, fileName: 'a.uml.json', record: files.record }).label)
      .toBe('Saved · text errors remain');
    expect(onStatusChange).toHaveBeenCalled();

    session.markUnsaved();
    const failing = files.save();
    await flush();
    answer(new Error('disk full'));
    await failing;
    expect(files.record).toMatchObject({ kind: 'failed', message: 'disk full', saved: { kind: 'saved' } });

    const conflicting = files.save();
    await flush();
    answer({ status: 'conflict', change: 'deleted', sequence: 3, revision: session.revision });
    await conflicting;
    expect(files.record).toEqual({ kind: 'conflict', change: 'deleted' });

    files.attach(new ProjectSession(createProject('Next'), vi.fn()), null);
    expect(files.record).toBeNull();
  });

  it('records a browser download request with its revision, never as saved', async () => {
    const files = new ProjectFiles({ download: vi.fn(), serialize: () => '{}' });
    const session = new ProjectSession(createProject('Browser'), vi.fn());
    session.markUnsaved();
    files.attach(session, null);
    await files.save();
    expect(files.record).toEqual({ kind: 'download', revision: session.revision, textErrors: false });
  });
});
