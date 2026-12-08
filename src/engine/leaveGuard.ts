import { saveNotice, type SaveResult } from './projectFiles';

// =============================================================================
// Leaving a project with unsaved work (A07.04)
//
// New, Open, Examples and closing the window ask Save / Don't Save / Cancel
// when the project has unsaved changes. Save continues the original action only
// when the desktop app confirmed the save and nothing newer is unsaved. A
// browser download request is not a confirmation, so it never continues on its
// own: the user verifies the file and then chooses Don't Save.
// =============================================================================

export type LeaveChoice = 'save' | 'discard' | 'cancel';

export interface LeaveGuard {
  isDirty(): boolean;
  /** Shows the question; resolves with the user's answer. */
  ask(): Promise<LeaveChoice>;
  save(): Promise<SaveResult>;
  /** True while the property form holds unapplied input (A05.02). */
  formPending?(): boolean;
  /** Apply / Discard / Keep editing for that input; true to continue. */
  settleForm?(): Promise<boolean>;
}

/** `saved`: the action continues after a save the user chose in the question. */
export type LeaveDecision =
  | { proceed: true; saved?: true }
  | { proceed: false; notice?: { text: string; error?: boolean } };

/**
 * The property form stays usable while a save runs, and unapplied input does
 * not make the project dirty, so input typed during the save is settled after
 * it; if applying it made the project dirty, the question is asked again.
 */
export async function guardLeave(guard: LeaveGuard): Promise<LeaveDecision> {
  let saved = false;
  for (;;) {
    const decision = await askOnce(guard);
    if (!decision.proceed) return decision;
    saved ||= Boolean(decision.saved);
    if (!guard.formPending?.()) return saved ? { proceed: true, saved: true } : { proceed: true };
    if (!(await guard.settleForm!())) return { proceed: false };
  }
}

async function askOnce(guard: LeaveGuard): Promise<LeaveDecision> {
  if (!guard.isDirty()) return { proceed: true };
  const choice = await guard.ask();
  if (choice === 'cancel') return { proceed: false };
  if (choice === 'discard') return { proceed: true };
  const result = await guard.save();
  if (result.status === 'saved' && !result.dirty) return { proceed: true, saved: true };
  if (result.status === 'saved') {
    return { proceed: false, notice: { text: 'Saved, but newer edits are still unsaved, so the project was kept open.', error: true } };
  }
  if (result.status === 'download-requested') {
    return { proceed: false, notice: { text: 'Download requested (.uml.json). The browser does not confirm downloads, so the project was kept open: '
      + 'verify the file, then choose Don’t Save to continue.' } };
  }
  if (result.status === 'canceled' || result.status === 'stale') return { proceed: false };
  const shown = saveNotice(result);
  return { proceed: false, notice: shown ? { text: `${shown.text} The project was kept open.`, error: true } : undefined };
}
