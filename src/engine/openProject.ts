import type { ProjectData } from '../types';
import { readProjectFile } from '../parser/project/projectFileIO';
import { findTextModelConflicts, resolveTextModelConflicts, type ConflictChoice, type TextModelConflict } from './textModelConflicts';

// =============================================================================
// Opening a project file without risking the active one (A07.06)
//
// Every step that can refuse or be canceled runs before the active project is
// touched: reading and checking the file, the unsaved-changes question, the
// text/model conflict review and the final Open rules. Only then is the
// candidate activated, exactly once. Any other outcome leaves the tabs, drafts,
// history and file destination of the active project as they were.
// =============================================================================

export interface OpenSteps {
  createId(): string;
  /**
   * A07.04: Save / Don't Save / Cancel for the active project. `saved` means
   * the user saved first, which may have rewritten the very file being opened.
   */
  confirmLeave(): Promise<'continue' | 'saved' | 'stay'>;
  /** A03.09: one choice per conflicting diagram, or null when the user cancels. */
  askConflictChoices(conflicts: TextModelConflict[]): Promise<Record<string, ConflictChoice> | null>;
  /**
   * Replaces the active project; returns why it refused, or null. Called at
   * most once. `invalidDrafts` counts diagrams whose saved text has errors.
   */
  activate(project: ProjectData, projectId: string, info: { invalidDrafts: number }): string | null;
  /** Marks the just-activated project unsaved. */
  markUnsaved(): void;
}

export type OpenResult =
  | { status: 'opened'; notice: string }
  | { status: 'invalid'; notice: string }
  | { status: 'kept' }
  | { status: 'canceled'; notice: string };

export async function openProjectContent(content: string, steps: OpenSteps): Promise<OpenResult> {
  const result = readProjectFile(content, { createId: steps.createId });
  if (!result.success) {
    return { status: 'invalid', notice: `Could not open project: ${result.errors.map((error) => error.message).join('; ')}` };
  }
  // Asked after reading, so edits made while the picker or the read was pending are protected too.
  const leave = await steps.confirmLeave();
  if (leave === 'stay') return { status: 'kept' };
  // The file was read before that save; it may be the file just written, so
  // opening this copy could revert the saved edits. Ask for a fresh Open.
  if (leave === 'saved') {
    return { status: 'canceled', notice: 'Project saved. Choose Open again to open the file; it was read before this save.' };
  }
  const { projectId, migrated, invalidDrafts } = result.data;
  let { project } = result.data;
  const conflicts = findTextModelConflicts(project);
  if (conflicts.length > 0) {
    const choices = await steps.askConflictChoices(conflicts);
    if (!choices) return { status: 'canceled', notice: 'Open cancelled. Your current project is unchanged.' };
    try {
      project = resolveTextModelConflicts(project, conflicts, choices);
    } catch (error) {
      return { status: 'invalid', notice: `Could not open project: ${(error as Error).message}` };
    }
  }
  const problem = steps.activate(project, projectId, { invalidDrafts: invalidDrafts.length });
  if (problem) return { status: 'invalid', notice: `Could not open project: ${problem}` };
  // A migrated file is not on disk in the new format yet (ADR 0001 §3), and a
  // resolved conflict is a choice the file does not hold yet.
  if (migrated || conflicts.length > 0) steps.markUnsaved();
  const drafts = invalidDrafts.length > 0
    ? ` ${invalidDrafts.length} diagram${invalidDrafts.length > 1 ? 's have' : ' has'} DSL errors; the canvas shows the last valid diagram.`
    : '';
  const resolved = conflicts.length > 0 && !migrated ? ' Save to keep your text/diagram choice in the file.' : '';
  return {
    status: 'opened',
    notice: (migrated
      ? 'Opened a project saved by an older version. Save to upgrade the file.'
      : 'Project opened.') + resolved + drafts,
  };
}
