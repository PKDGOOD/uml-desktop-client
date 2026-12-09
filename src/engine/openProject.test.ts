import { describe, expect, it, vi } from 'vitest';
import { createExampleProject } from './projectFactory';
import { ProjectSession } from './projectSession';
import { openProjectContent, type OpenSteps } from './openProject';
import { writeProjectFile } from '../parser/project/projectFileIO';

function savedFile() {
  const session = new ProjectSession(createExampleProject('Examples'), vi.fn(), { projectId: 'file-id' });
  return writeProjectFile(session.documentSnapshot().document, { app: 'UML Studio', version: 'test' });
}

/** The same file whose class diagram text gained a class its model does not have (A03.09). */
function conflictedFile() {
  const file = JSON.parse(savedFile());
  const [id, diagram] = Object.entries(file.diagrams as Record<string, { model: { type: string }; text: string }>)
    .find(([, value]) => value.model.type === 'class')!;
  file.diagrams[id].text = `${diagram.text}\nclass Invoice {\n  + total: number\n}\n`;
  return JSON.stringify(file);
}

function steps(overrides: Partial<OpenSteps> = {}) {
  const calls = { activate: 0, leave: 0, review: 0, unsaved: 0 };
  const value: OpenSteps = {
    createId: () => 'new-id',
    confirmLeave: async () => { calls.leave++; return 'continue' as const; },
    askConflictChoices: async (conflicts) => {
      calls.review++;
      return Object.fromEntries(conflicts.map((conflict) => [conflict.diagramId, 'text' as const]));
    },
    activate: () => { calls.activate++; return null; },
    markUnsaved: () => { calls.unsaved++; },
    ...overrides,
  };
  return { value, calls };
}

describe('A07.06 an unsuccessful Open keeps the active workspace', () => {
  it('activates a valid file exactly once with its project ID', async () => {
    const activate = vi.fn((_project: unknown, _projectId: string): string | null => null);
    const { value, calls } = steps({ activate });
    const result = await openProjectContent(savedFile(), value);
    expect(result).toEqual({ status: 'opened', notice: 'Project opened.' });
    expect(activate).toHaveBeenCalledTimes(1);
    expect(activate.mock.calls[0][1]).toBe('file-id');
    expect(calls).toMatchObject({ leave: 1, review: 0, unsaved: 0 });
  });

  it('refuses a damaged or invalid file before asking anything or touching the project', async () => {
    for (const content of ['{', '{"format":"other"}', JSON.stringify({ ...JSON.parse(savedFile()), schemaVersion: 99 })]) {
      const { value, calls } = steps();
      const result = await openProjectContent(content, value);
      expect(result.status).toBe('invalid');
      expect(calls).toEqual({ activate: 0, leave: 0, review: 0, unsaved: 0 });
    }
  });

  it('keeps the project when the unsaved-changes question is canceled', async () => {
    const { value, calls } = steps({ confirmLeave: async () => 'stay' as const });
    expect(await openProjectContent(savedFile(), value)).toEqual({ status: 'kept' });
    expect(calls.activate).toBe(0);
  });

  it('does not open a copy read before a save chosen in the unsaved-changes question', async () => {
    // The save may have rewritten this very file; activating the older copy would revert it.
    const { value, calls } = steps({ confirmLeave: async () => 'saved' as const });
    const result = await openProjectContent(savedFile(), value);
    expect(result.status).toBe('canceled');
    expect(calls.activate).toBe(0);
  });

  it('keeps the project when the conflict review is canceled', async () => {
    const { value, calls } = steps({ askConflictChoices: async () => null });
    const result = await openProjectContent(conflictedFile(), value);
    expect(result.status).toBe('canceled');
    expect(calls.activate).toBe(0);
    expect(calls.unsaved).toBe(0);
  });

  it('reports a refusal from the final Open rules without a second attempt', async () => {
    const activate = vi.fn((): string | null => 'Diagram name is blank');
    const result = await openProjectContent(savedFile(), steps({ activate }).value);
    expect(result).toEqual({ status: 'invalid', notice: 'Could not open project: Diagram name is blank' });
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it('opens a resolved conflict once, as unsaved', async () => {
    const { value, calls } = steps();
    const result = await openProjectContent(conflictedFile(), value);
    expect(result.status).toBe('opened');
    expect(calls).toEqual({ activate: 1, leave: 1, review: 1, unsaved: 1 });
  });
});
