import { describe, expect, it, vi } from 'vitest';
import { guardLeave, type LeaveChoice } from './leaveGuard';
import type { SaveResult } from './projectFiles';
import { closeDecision, CLOSE_BUTTONS } from '../../electron/closeGuard';

function guard(choice: LeaveChoice, result: SaveResult = { status: 'saved', dirty: false }, dirty = true) {
  const ask = vi.fn(async () => choice);
  const save = vi.fn(async () => result);
  return { ask, save, run: () => guardLeave({ isDirty: () => dirty, ask, save }) };
}

describe('A07.04 protecting unsaved work before New, Open and close', () => {
  it('continues without asking when nothing is unsaved', async () => {
    const { ask, save, run } = guard('cancel', undefined, false);
    expect(await run()).toEqual({ proceed: true });
    expect(ask).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('Cancel keeps the project; Don’t Save continues without saving', async () => {
    const cancel = guard('cancel');
    expect(await cancel.run()).toEqual({ proceed: false });
    expect(cancel.save).not.toHaveBeenCalled();
    const discard = guard('discard');
    expect(await discard.run()).toEqual({ proceed: true });
    expect(discard.save).not.toHaveBeenCalled();
  });

  it('Save continues only after a confirmed save with nothing newer unsaved', async () => {
    expect(await guard('save').run()).toEqual({ proceed: true, saved: true });
    const newer = await guard('save', { status: 'saved', dirty: true }).run();
    expect(newer.proceed).toBe(false);
  });

  it('a canceled, failed, superseded or conflicting save cancels the action', async () => {
    const results: SaveResult[] = [
      { status: 'canceled' },
      { status: 'failed', message: 'disk full' },
      { status: 'superseded' },
      { status: 'conflict', change: 'deleted', message: 'deleted outside' },
      { status: 'stale' },
    ];
    for (const result of results) {
      const decision = await guard('save', result).run();
      expect(decision.proceed).toBe(false);
      if (result.status === 'failed' && !decision.proceed) expect(decision.notice?.text).toContain('disk full');
    }
  });

  it('a browser download request alone never continues the action', async () => {
    const decision = await guard('save', { status: 'download-requested', dirty: true }).run();
    expect(decision.proceed).toBe(false);
    if (!decision.proceed) expect(decision.notice?.text).toMatch(/verify the file/i);
    expect((await guard('save', { status: 'download-requested', dirty: false }).run()).proceed).toBe(false);
  });

  it('settles property input typed during the save before continuing, and asks again if it applied', async () => {
    let dirty = true;
    let pending = false;
    const ask = vi.fn(async (): Promise<LeaveChoice> => 'save');
    const save = vi.fn(async (): Promise<SaveResult> => {
      if (save.mock.calls.length === 1) pending = true; // typed into the inspector while the first write ran
      dirty = false;
      return { status: 'saved', dirty: false };
    });
    const settleForm = vi.fn(async () => { pending = false; dirty = true; return true; }); // Apply
    const decision = await guardLeave({ isDirty: () => dirty, ask, save, formPending: () => pending, settleForm });
    expect(settleForm).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledTimes(2); // the applied input made the project unsaved again
    expect(save).toHaveBeenCalledTimes(2);
    expect(decision).toEqual({ proceed: true, saved: true });

    const keep = await guardLeave({
      isDirty: () => false, ask, save, formPending: () => true, settleForm: async () => false,
    });
    expect(keep).toEqual({ proceed: false });
  });

  it('maps the window close question: Save hands back, Don’t Save closes, Cancel and anything else stay', () => {
    expect(CLOSE_BUTTONS).toEqual(['Save', 'Don’t Save', 'Cancel']);
    expect(closeDecision(0)).toBe('save');
    expect(closeDecision(1)).toBe('close');
    expect(closeDecision(2)).toBe('stay');
    expect(closeDecision(-1)).toBe('stay');
  });

  it('a reload or navigation never takes the save-then-close path', () => {
    // Its question is Keep editing / Leave without saving.
    expect(closeDecision(0, false)).toBe('stay');
    expect(closeDecision(1, false)).toBe('close');
    expect(closeDecision(2, false)).toBe('stay');
  });
});
