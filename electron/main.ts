import { app, BrowserWindow, dialog, shell, type WebContents } from 'electron';
import path from 'path';
import { nativeDocumentDialogs, registerFileIOHandlers } from './fileIO';
import { registerRecentProjectsHandlers, rememberRecentProject } from './recentProjects';
import { DocumentService } from './documentService';
import { DocumentHandles } from './documentHandles';
import { appUrlMatcher, type CallerPolicy } from './ipcPolicy';
import { guardWebContents, isAllowedExternalUrl } from './navigationPolicy';
import { HistoryFileStorage, registerHistoryHandlers } from './historyStorage';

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

  mainWindow.webContents.on('will-prevent-unload', (event) => {
    if (!mainWindow) return;
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning', title: 'Unsaved changes',
      message: 'Close without saving your changes?',
      detail: 'Choose Keep editing to return to the project and save it.',
      buttons: ['Keep editing', 'Close without saving'], defaultId: 0, cancelId: 0,
    });
    if (choice === 1) event.preventDefault();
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

app.whenReady().then(() => {
  registerFileIOHandlers(callerPolicy, documents);
  registerRecentProjectsHandlers(callerPolicy);
  // A08.01: device history lives in the app's own user data folder, keyed by project ID.
  registerHistoryHandlers(callerPolicy, new HistoryFileStorage(path.join(app.getPath('userData'), 'history')));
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
