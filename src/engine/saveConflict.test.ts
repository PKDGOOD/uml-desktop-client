import { describe, expect, it, vi } from 'vitest';
import { ProjectSession } from './projectSession';
import { createProject } from './projectFactory';
import { handleSaveConflict } from './saveConflict';

describe('A06.05 save conflict leaves the project unsaved', () => {
  it.each(['modified', 'deleted', 'replaced'] as const)('a clean project becomes dirty after a %s file conflict', (change) => {
    const onChange = vi.fn();
    const session = new ProjectSession(createProject('Order'), onChange);
    session.markSaved(session.revision, session.project.metadata.updatedAt);
    expect(session.dirty).toBe(false);
    const notice = handleSaveConflict(session, change);
    expect(session.dirty).toBe(true);
    expect(onChange).toHaveBeenCalled();
    expect(notice).toContain({ modified: 'changed', deleted: 'deleted', replaced: 'replaced' }[change]);
    expect(notice).toContain('not saved to any file');
  });

  it('an already dirty project stays dirty', () => {
    const session = new ProjectSession(createProject('Order'), vi.fn());
    session.markUnsaved();
    handleSaveConflict(session, 'modified');
    expect(session.dirty).toBe(true);
  });
});
