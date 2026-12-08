import { registerOperation, type CallerPolicy, type IpcRegistrar } from './ipcPolicy';

// =============================================================================
// Closing a window with unsaved work (A07.04)
//
// The renderer blocks the unload while the project or a property form has
// unsaved input; the main process then asks Save / Don't Save / Cancel. Save
// hands the decision back to the renderer, which closes the window through
// `ipc:close-window` only after a confirmed save. A failed or canceled save
// leaves the window open.
// =============================================================================

/** Renderer event: the user chose Save in the close question. */
export const SAVE_BEFORE_CLOSE = 'app:save-before-close';

export const CLOSE_BUTTONS = ['Save', 'Don’t Save', 'Cancel'] as const;

export type CloseDecision = 'save' | 'close' | 'stay';

/** Maps the message box answer; anything unexpected keeps the window open. */
export function closeDecision(button: number): CloseDecision {
  if (button === 0) return 'save';
  if (button === 1) return 'close';
  return 'stay';
}

/** Lets the app window close itself once its project is saved. */
export function registerCloseHandlers(
  policy: CallerPolicy,
  closeWindow: (webContentsId: number) => void,
  ipc: IpcRegistrar,
): void {
  registerOperation(ipc, policy, {
    channel: 'ipc:close-window', args: [], names: [],
    run(caller) {
      closeWindow(caller.webContentsId);
    },
  });
}
