import type { ExternalChange } from './saveConflict';

// =============================================================================
// What the status bar says about the project file (A07.07, P-07)
//
// One label at a time, from facts the save path recorded, so states that mean
// different things never share wording: Saved, Saved · text errors remain,
// Saving…, Unsaved changes, Download requested, File changed outside UML
// Studio. Recovery status is a separate pill (A08.04) and never uses these words.
// =============================================================================

/** The last thing known about the file, recorded by ProjectFiles. */
export type FileRecord =
  /** The file holds `revision` (opened from it, or a confirmed save). */
  | { kind: 'saved'; revision: number; at?: string; textErrors: boolean }
  /** A browser download of `revision` was requested; nothing confirms it was kept. */
  | { kind: 'download'; revision: number; textErrors: boolean }
  /** The last save found the file changed outside the app and wrote nothing. */
  | { kind: 'conflict'; change: ExternalChange }
  /** The last save failed; the project stays unsaved. `saved` is what the file held before. */
  | { kind: 'failed'; message: string; saved?: SavedRecord };

export type SavedRecord = { kind: 'saved'; revision: number; at?: string; textErrors: boolean };

export interface FileStatusInput {
  saving: boolean;
  dirty: boolean;
  revision: number;
  /** Display name of the destination file, if the project has one. */
  fileName: string | null;
  record: FileRecord | null;
}

export type FileStatusTone = 'ok' | 'pending' | 'warning' | 'error';

export interface FileStatus {
  label: string;
  tone: FileStatusTone;
  /** Longer explanation (tooltip). */
  detail: string;
}

const time = (iso?: string) => {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

export function describeFileStatus({ saving, dirty, revision, fileName, record }: FileStatusInput): FileStatus {
  if (saving) return { label: 'Saving…', tone: 'pending', detail: 'Edits made now stay unsaved until a later save.' };
  if (record?.kind === 'conflict') {
    return {
      label: 'File changed outside UML Studio',
      tone: 'error',
      detail: 'Nothing was written. This version is not saved to any file: Save to choose where to keep it.',
    };
  }
  if (record?.kind === 'download' && record.revision === revision) {
    return {
      label: 'Download requested — verify the file',
      tone: 'warning',
      detail: (record.textErrors ? 'The file keeps DSL text that still has errors. ' : '')
        + 'The browser does not confirm downloads, so the project still counts as unsaved.',
    };
  }
  if (dirty) {
    if (record?.kind === 'failed') {
      return { label: 'Unsaved changes · save failed', tone: 'error', detail: `The last save failed: ${record.message}` };
    }
    return { label: 'Unsaved changes', tone: 'warning', detail: 'Changes since the last confirmed save are not in a file.' };
  }
  const saved = record?.kind === 'saved' ? record : record?.kind === 'failed' ? record.saved : undefined;
  if (saved && fileName) {
    const at = time(saved.at);
    const where = `In ${fileName}${at ? `, saved at ${at}` : ''}.`;
    return saved.textErrors
      ? { label: 'Saved · text errors remain', tone: 'warning', detail: `${where} The file keeps DSL text that still has errors; the diagram shows its last valid version.` }
      : { label: 'Saved', tone: 'ok', detail: where };
  }
  return { label: 'Not saved to a file', tone: 'pending', detail: 'This project has no file yet. Save to choose one.' };
}
