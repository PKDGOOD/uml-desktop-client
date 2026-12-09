import { app, BrowserWindow, dialog, ipcMain, shell, type WebContents } from 'electron';
import path from 'path';
import { nativeDocumentDialogs, registerFileIOHandlers } from './fileIO';
import { registerRecentProjectsHandlers, rememberRecentProject } from './recentProjects';
import { DocumentService } from './documentService';
import { DocumentHandles } from './documentHandles';
import { appUrlMatcher, type CallerPolicy, type IpcRegistrar } from './ipcPolicy';
import { CLOSE_BUTTONS, SAVE_BEFORE_CLOSE, UNLOAD_BUTTONS, closeDecision, registerCloseHandlers } from './closeGuard';
import { guardWebContents, isAllowedExternalUrl } from './navigationPolicy';
import { HistoryFileStorage, SessionLeases, registerHistoryHandlers } from './historyStorage';

let mainWindow: BrowserWindow | null = null;

// A06.01: only windows created here, showing the app page, may call privileged IPC.
const appWindows = new Set<number>();
const callerPolicy: CallerPolicy = {
  isAppWindow: (id) => appWindows.has(id),
  isAppUrl: appUrlMatcher({
    devServerUrl: process.env.VITE_DEV_SERVER_URL,
    indexFile: path.join(__dirname, '../dist/index.html'),
  }),
};
// A06.02: project files are reached only through dialog-approved handles.
const documents = new DocumentService(nativeDocumentDialogs, new DocumentHandles(), rememberRecentProject);
// A08.05: session markers of the app's windows; created with the history folder once the app is ready.
let sessionLeases: SessionLeases | null = null;

// A09.03: every web contents the app creates stays on the app page, opens no
// windows and attaches no webviews; approved links open in the user's browser.
function guard(contents: WebContents) {
  guardWebContents({
    setWindowOpenHandler: (handler) => contents.setWindowOpenHandler(handler),
    on: (event: string, listener: (event: never) => void) => { contents.on(event as 'will-redirect', listener as never); },
  }, {
    isAppUrl: callerPolicy.isAppUrl,
    openExternal: (url) => {
      // Checked again here: nothing reaches the operating system unless it passed the allow-list.
      if (!isAllowedExternalUrl(url)) return;
      shell.openExternal(url).catch((error: unknown) => console.warn('Could not open the link:', (error as Error).message));
    },
    refused: (what) => console.warn(`Blocked ${what}.`),
  });
}
app.on('web-contents-created', (_event, contents) => guard(contents));

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const contentsId = mainWindow.webContents.id;
  appWindows.add(contentsId);
  mainWindow.webContents.once('destroyed', () => {
    appWindows.delete(contentsId);
    documents.forget(contentsId);
  });
  // A reload or navigation starts a renderer that never received the old handles.
  mainWindow.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) documents.forget(contentsId);
  });

  // A07.04: a window close asks Save / Don't Save / Cancel. Save lets the
  // renderer save and then close through ipc:close-window; a canceled or failed
  // save keeps the window. Any other unload (reload, navigation) only offers to
  // stay or leave, because Save would close the window instead of continuing it.
  let closing = false;
  mainWindow.on('close', () => { closing = true; });
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    if (!mainWindow) return;
    const forClose = closing;
    closing = false;
    const decision = closeDecision(dialog.showMessageBoxSync(mainWindow, forClose ? {
      type: 'warning', title: 'Unsaved changes',
      message: 'Save your changes before closing?',
      detail: 'Your changes are lost if you close without saving.',
      buttons: [...CLOSE_BUTTONS], defaultId: 0, cancelId: 2,
    } : {
      type: 'warning', title: 'Unsaved changes',
      message: 'Leave this page without saving your changes?',
      detail: 'Choose Keep editing to return to the project and save it.',
      buttons: [...UNLOAD_BUTTONS], defaultId: 0, cancelId: 0,
    }), forClose);
    if (decision === 'close') {
      // A08.05: the user discarded the unsaved work, so the next start does not offer it.
      sessionLeases?.discard(contentsId).catch((error: unknown) => console.warn('Could not remove the session marker:', (error as Error).message));
      event.preventDefault();
    }
    else if (decision === 'save') mainWindow.webContents.send(SAVE_BEFORE_CLOSE);
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
}

app.whenReady().then(() => {
  if (!app.hasSingleInstanceLock()) return;
  registerFileIOHandlers(callerPolicy, documents);
  registerRecentProjectsHandlers(callerPolicy);
  registerCloseHandlers(callerPolicy, (id) => {
    for (const win of BrowserWindow.getAllWindows()) if (win.webContents.id === id) win.close();
  }, ipcMain as unknown as IpcRegistrar);
  // A08.01: device history lives in the app's own user data folder, keyed by project ID.
  // A08.05: one running instance owns that folder, so a session marker found at
  // startup belongs to a session that is no longer running.
  const historyStorage = new HistoryFileStorage(path.join(app.getPath('userData'), 'history'));
  sessionLeases = new SessionLeases(historyStorage);
  registerHistoryHandlers(callerPolicy, historyStorage, ipcMain as unknown as IpcRegistrar, sessionLeases);
  createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
