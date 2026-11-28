// =============================================================================
// After a desktop save conflict (A06.05)
//
// The file on disk is not the one the project was opened from or last saved
// to, so nothing was written and the app stops pointing at that file. The
// project in memory is now the only copy of this version: it must count as
// unsaved even if it had no edits, so the dirty indicator, the discard
// question and the close guard all protect it.
// =============================================================================

export type ExternalChange = 'modified' | 'deleted' | 'replaced';

/** Marks the project unsaved and returns the notice to show. */
export function handleSaveConflict(workspace: { markUnsaved(): void }, change: ExternalChange): string {
  workspace.markUnsaved();
  const how = { modified: 'changed', deleted: 'deleted', replaced: 'replaced' }[change];
  return `The project file was ${how} outside UML Studio since it was opened or last saved, so it was not overwritten. `
    + 'This version is not saved to any file: Save again to choose where to keep it.';
}
