// =============================================================================
// App - Main application component integrating all UI and engine components
// =============================================================================

import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useProjectStore } from './store/projectStore';
import { useDiagramStore } from './store/diagramStore';
import { ProjectTree } from './components/project/ProjectTree';
import { DiagramTabs, type DiagramTabInfo } from './components/tabs/DiagramTabs';
import { SplitView } from './components/layout/SplitView';
import { PropertyPanel } from './components/properties/PropertyPanel';
import { ConnectorPanel } from './components/properties/ConnectorPanel';
import { PendingFormDialog } from './components/properties/PendingFormDialog';
import { resolvePending, type PendingChoice, type PendingFormGuard } from './components/properties/pendingForm';
import { Toolbar } from './components/toolbar/Toolbar';
import { UMLCanvas } from './components/canvas/UMLCanvas';
import { inspectorTarget } from './engine/selection';
import { DSLEditor } from './components/editor/DSLEditor';
import { parentCandidates } from './engine/containment';
import { ProjectSession } from './engine/projectSession';
import { downloadProject, downloadArtifact } from './engine/browserProjectFile';
import { createExampleProject, createProject } from './engine/projectFactory';
import { CreateDialog } from './components/project/CreateDialog';
import { HistoryDialog } from './components/project/HistoryDialog';
import { ConflictDialog } from './components/project/ConflictDialog';
import type { ConflictChoice, TextModelConflict } from './engine/textModelConflicts';
import { openProjectContent } from './engine/openProject';
import { ExportEngine } from './engine/exportEngine';
import { ProjectFiles, saveNotice, type AttachInfo, type DocumentRef, type NativeProjectFiles, type SaveResult } from './engine/projectFiles';
import { describeFileStatus, type FileStatus } from './engine/fileStatus';
import { guardLeave, type LeaveChoice } from './engine/leaveGuard';
import { UnsavedChangesDialog } from './components/project/UnsavedChangesDialog';
import { checkProjectData, writeProjectFile } from './parser/project/projectFileIO';
import { DeleteNodeDialog } from './components/project/DeleteNodeDialog';
import { deleteWithProtection, deletionImpact, type DeletionImpact } from './engine/history/protectedDelete';
import { HistoryStore, type HistoryRecord } from './engine/history/historyStore';
import { checkpointCapture, historyBackendFor, takeSnapshot } from './engine/history/projectHistory';
import { prepareRestore } from './engine/history/restoreSnapshot';
import { RecoveryCheckpoints, type RecoveryState } from './engine/history/recoveryCheckpoints';
import type { HistoryIpc, HistoryLocation } from './engine/history/historyBackend';
import {
  SessionRecorder, createSessionId, deleteRecovery, findInterruptedSessions, readRecoveredProject, releaseInterrupted,
  type InterruptedSession,
} from './engine/history/interruptedSessions';
import type { SessionCheckpoint } from './engine/history/historyStore';
import { RecoveryDialog, type RecoveryChoice } from './components/project/RecoveryDialog';
import { version as appVersion } from '../package.json';
import type {
  ProjectData,
  ProjectTreeNode,
  DiagramType,
  CanvasTool,
  DiagramElement,
  ElementProperties,
  DiagramData,
  CanvasChange,
  ConnectorUpdate,
  DSLError,
} from './types';

// =============================================================================
// Electron API type (exposed via preload)
// =============================================================================

interface ElectronAPI extends NativeProjectFiles {
  saveExport(name: string, format: 'svg' | 'png', data: string): Promise<boolean>;
  openProject(): Promise<(DocumentRef & { content: string }) | null>;
  getRecentProjects(): Promise<string[]>;
  /** The user chose Save in the window's close question (A07.04); returns an unsubscribe function. */
  onSaveBeforeClose(callback: () => void): () => void;
  /** Closes the window; it asks again if the project became unsaved meanwhile. */
  closeWindow(): Promise<void>;
  history: HistoryIpc;
}

const WRITER = { app: 'UML Studio', version: appVersion };

/** Device history for this window: the desktop history folder, or this browser's storage (A08.01). */
const history = (() => {
  const { backend, retention, unavailable } = historyBackendFor({
    history: typeof window === 'undefined' ? undefined : window.electronAPI?.history,
    storage: () => window.localStorage,
  });
  return { store: new HistoryStore(backend, { retention }), unavailable };
})();

/** This window's session (A08.05); its marker tells the next start whether work was left unsaved. */
const SESSION_ID = createSessionId();
const SESSION_LOCK_PREFIX = 'uml-studio-session:';

/**
 * Sessions running in other tabs of this browser, which hold a Web Lock for
 * their whole life; null when that cannot be known. The desktop app runs one
 * instance, and the main process removes the marker of a window that closed.
 */
function startSessionTracking(): Promise<ReadonlySet<string> | null> {
  // Once per page: StrictMode runs the startup effect twice, and the lock is held for the page's life.
  sessionTracking ??= acquireSessionTracking();
  return sessionTracking;
}
let sessionTracking: Promise<ReadonlySet<string> | null> | null = null;

async function acquireSessionTracking(): Promise<ReadonlySet<string> | null> {
  const api = window.electronAPI;
  if (api) {
    await api.history.claimSession(SESSION_ID);
    return new Set();
  }
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return null;
  // Held until the tab closes or crashes; another tab then sees this session as ended.
  await new Promise<void>((granted) => {
    void locks.request(`${SESSION_LOCK_PREFIX}${SESSION_ID}`, () => { granted(); return new Promise<never>(() => {}); });
  });
  const held = (await locks.query()).held ?? [];
  return new Set(held.map((lock) => lock.name ?? '').filter((name) => name.startsWith(SESSION_LOCK_PREFIX))
    .map((name) => name.slice(SESSION_LOCK_PREFIX.length)));
}

/** Tell the main process a handle is no longer used; failures do not matter. */
function releaseDocument(document: DocumentRef | null): void {
  if (document) window.electronAPI?.releaseDocument(document.handle).catch(() => {});
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}

// =============================================================================
// App Component
// =============================================================================

const App: React.FC = () => {
  const projectStore = useProjectStore();
  const diagramStore = useDiagramStore();

  const [projectDocument, setProjectDocument] = useState<DocumentRef | null>(null);
  // Re-renders the file status pill when a save starts or ends (A07.07).
  const [, setFileStatusTick] = useState(0);
  // One owner for the file destination and every save request (A07.01).
  const filesRef = useRef<ProjectFiles | null>(null);
  filesRef.current ??= new ProjectFiles({
    native: window.electronAPI,
    download: downloadProject,
    serialize: (document) => writeProjectFile(document, WRITER),
    onDocumentChange: setProjectDocument,
    onStatusChange: () => setFileStatusTick((tick) => tick + 1),
  });
  const [projectData, setProjectData] = useState<ProjectData | null>(null);
  const [selectedElement, setSelectedElement] = useState<DiagramElement | null>(null);
  const [selectedConnectorId, setSelectedConnectorId] = useState<string | null>(null);
  const [activeTool, setActiveTool] = useState<CanvasTool | null>(null);
  const [diagramType, setDiagramType] = useState<DiagramType>('class');
  const [dslText, setDslText] = useState('');
  const [dslErrors, setDslErrors] = useState<DSLError[]>([]);
  const [canvasSize, setCanvasSize] = useState({ width: 800, height: 600 });
  const [fileBusy, setFileBusy] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  // A08.08: History opens on its storage view after a full-storage or recovery failure.
  const [historyStorageView, setHistoryStorageView] = useState(false);
  const openHistory = useCallback((storage = false) => { setHistoryStorageView(storage); setHistoryOpen(true); }, []);
  const [propertiesOpen, setPropertiesOpen] = useState(false);
  const [createMode, setCreateMode] = useState<'project' | 'diagram' | null>(null);
  const [projectGeneration, setProjectGeneration] = useState(0);
  const [fileNotice, setFileNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const workspaceRef = useRef<ProjectSession | null>(null);
  // A08.04: recovery checkpoints of the open session, shown apart from file status.
  const checkpointsRef = useRef<RecoveryCheckpoints | null>(null);
  const [recovery, setRecovery] = useState<RecoveryState>({ status: 'idle' });
  // A08.05: this session's marker, and the work interrupted sessions left.
  const recorderRef = useRef<SessionRecorder | null>(null);
  // A checkpoint the session was loaded from (recovered or restored), until it stores its own.
  const inheritedRef = useRef<{ session: ProjectSession; checkpoint: SessionCheckpoint } | null>(null);
  const [interrupted, setInterrupted] = useState<{ sessions: InterruptedSession[]; busy: boolean; error?: string } | null>(null);
  const syncMarker = useCallback(() => {
    const recorder = recorderRef.current;
    const workspace = workspaceRef.current;
    if (!recorder || !workspace) return;
    const state = checkpointsRef.current?.state;
    const ack = state && state.status !== 'unavailable' ? state.acknowledged : undefined;
    const inherited = inheritedRef.current?.session === workspace ? inheritedRef.current.checkpoint : undefined;
    // A checkpoint stored under the project ID before Save As does not belong to the copy.
    const checkpoint = ack && ack.projectId === workspace.projectId
      ? { recordId: ack.recordId, at: ack.at, revision: ack.revision } : inherited;
    void recorder.update({
      projectId: workspace.projectId,
      projectName: workspace.project.metadata.name,
      ...(filesRef.current?.document ? { destination: filesRef.current.document.name } : {}),
      unsaved: workspace.dirty,
      ...(checkpoint ? { checkpoint } : {}),
    });
  }, []);
  // A08.09: a pending folder/diagram deletion, bound to the session it was asked for.
  const [deletion, setDeletion] = useState<{ impact: DeletionImpact; session: ProjectSession; busy: boolean; error?: string } | null>(null);
  const fileBusyRef = useRef(false);
  // Open, Export and Save can nest (Save from the unsaved-changes question during Open).
  const busyCountRef = useRef(0);
  const beginBusy = useCallback(() => {
    busyCountRef.current++;
    fileBusyRef.current = true;
    setFileBusy(true);
  }, []);
  const endBusy = useCallback(() => {
    busyCountRef.current = Math.max(0, busyCountRef.current - 1);
    if (busyCountRef.current > 0) return;
    fileBusyRef.current = false;
    setFileBusy(false);
  }, []);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Unapplied property-form input is settled before selection, tab, save or undo move on (A05.02).
  const formGuardRef = useRef<PendingFormGuard | null>(null);
  const registerFormGuard = useCallback((guard: PendingFormGuard | null) => { formGuardRef.current = guard; }, []);
  const [formPrompt, setFormPrompt] = useState<{ label: string; resolve: (choice: PendingChoice) => void } | null>(null);
  const formDecision = useRef<Promise<boolean> | null>(null);
  const resolvePendingForm = useCallback((): Promise<boolean> => {
    // A second operation while the question is open waits for the same answer instead of replacing it.
    if (formDecision.current) return formDecision.current;
    const decision = resolvePending(
      formGuardRef.current,
      (label) => new Promise<PendingChoice>((resolve) => setFormPrompt({ label, resolve })),
    ).finally(() => { formDecision.current = null; });
    formDecision.current = decision;
    return decision;
  }, []);
  const [restoreSelection, setRestoreSelection] = useState<{ ids: string[]; token: number } | undefined>();
  const canvasObserverRef = useRef<ResizeObserver | null>(null);

  const refreshWorkspace = useCallback(() => {
    const workspace = workspaceRef.current;
    if (!workspace) return;
    checkpointsRef.current?.notify(workspace.revision);
    syncMarker();
    const store = useProjectStore.getState();
    setProjectData(workspace.project);
    store.setMetadata(workspace.project.metadata);
    store.setTree(workspace.project.tree);
    store.setDirty(workspace.dirty);
    for (const id of store.openDiagramIds) {
      if (!Object.prototype.hasOwnProperty.call(workspace.project.diagrams, id)) store.closeDiagram(id);
    }
    const id = useProjectStore.getState().activeDiagramId;
    const session = id ? workspace.getSession(id) : undefined;
    const diagram = session?.sync.getDiagram();
    if (id && diagram && session) {
      useDiagramStore.getState().setDiagram(diagram);
      setDslText(workspace.text(id));
      setDslErrors(session.sync.getErrors());
      setDiagramType(diagram.type);
      setSelectedElement((selected) => selected
        ? diagram.elements.find((element) => element.id === selected.id) ?? null : null);
    } else {
      useDiagramStore.getState().reset();
      setDslText('');
      setDslErrors([]);
      setSelectedElement(null);
      setSelectedConnectorId(null);
    }
  }, [syncMarker]);

  /**
   * Swap in another project only after it passes every Open rule (A03.08). On
   * failure the current project, tree and tabs stay exactly as they were.
   */
  const replaceProject = useCallback((
    candidate: ProjectData, document: DocumentRef | null, projectId?: string, info: AttachInfo = {},
  ): string | null => {
    const checked = checkProjectData(candidate);
    if (!checked.success) {
      const shown = checked.errors.slice(0, 3).map((error) => error.message).join('; ');
      const more = checked.errors.length > 3 ? ` (and ${checked.errors.length - 3} more)` : '';
      return `${shown}${more}`;
    }
    const project = checked.data.project;
    workspaceRef.current?.dispose();
    checkpointsRef.current?.dispose();
    setDeletion(null);
    const session = new ProjectSession(project, refreshWorkspace, { projectId });
    workspaceRef.current = session;
    checkpointsRef.current = new RecoveryCheckpoints({
      store: history.store,
      unavailable: history.unavailable,
      onState: (state) => { setRecovery(state); syncMarker(); },
      capture: () => checkpointCapture(session, WRITER),
    });
    setProjectGeneration((generation) => generation + 1);
    const store = useProjectStore.getState();
    store.reset();
    const firstId = Object.keys(project.diagrams)[0];
    if (firstId) store.openDiagram(firstId);
    // A07.08: the old handle is released, and saves still pending for the old
    // project can no longer mark this one saved or give it a destination.
    filesRef.current!.attach(session, document, info);
    formGuardRef.current = null;
    setRestoreSelection(undefined);
    setSelectedElement(null);
    setSelectedConnectorId(null);
    setActiveTool(null);
    refreshWorkspace();
    return null;
  }, [refreshWorkspace, syncMarker]);

  useEffect(() => { syncMarker(); }, [projectDocument, syncMarker]);

  // A08.05: start this session's marker, then offer what interrupted sessions left.
  useEffect(() => {
    if (history.unavailable) return;
    let canceled = false;
    void (async () => {
      let live: ReadonlySet<string> | null;
      try {
        live = await startSessionTracking();
      } catch (error) {
        console.warn('Interrupted-session recovery is off:', (error as Error).message);
        return;
      }
      if (canceled) return;
      recorderRef.current = new SessionRecorder({
        store: history.store, sessionId: SESSION_ID,
        onError: (error) => console.warn('Could not store the session marker:', error.message),
      });
      syncMarker();
      // Without a way to tell other tabs' running sessions apart, offer nothing.
      if (live === null) return;
      try {
        const scan = await findInterruptedSessions(history.store, { currentSessionId: SESSION_ID, liveSessionIds: live });
        if (canceled) return;
        if (scan.sessions.length > 0) setInterrupted({ sessions: scan.sessions, busy: false });
        if (scan.problems.length > 0) {
          setFileNotice({ text: `Some recovery data was damaged or missing and was set aside: ${scan.problems.map((problem) => problem.reason).join('; ')}.`, error: true });
        }
      } catch (error) {
        setFileNotice({ text: `Could not check for interrupted work: ${(error as Error).message}`, error: true });
      }
    })();
    return () => { canceled = true; };
  }, [syncMarker]);

  useEffect(() => {
    replaceProject(createProject('Untitled Project'), null);
    return () => { workspaceRef.current?.dispose(); checkpointsRef.current?.dispose(); };
  }, [replaceProject]);

  // Observe the actual panel, including splitter drags and view-mode changes.
  const canvasContainerRef = useCallback((node: HTMLDivElement | null) => {
    canvasObserverRef.current?.disconnect();
    if (!node) return;
    const updateSize = () => setCanvasSize({ width: node.clientWidth, height: node.clientHeight });
    updateSize();
    canvasObserverRef.current = new ResizeObserver(updateSize);
    canvasObserverRef.current.observe(node);
  }, []);

  const runSave = useCallback(async (mode: 'save' | 'save-as'): Promise<SaveResult> => {
    const files = filesRef.current!;
    beginBusy();
    setFileNotice({ text: 'Saving project…' });
    try {
      const result = await (mode === 'save-as' ? files.saveAs() : files.save());
      setFileNotice(saveNotice(result));
      return result;
    } finally {
      endBusy();
    }
  }, [beginBusy, endBusy]);

  // A07.04: Save / Don't Save / Cancel before New, Open or Examples replace the project.
  const [leavePrompt, setLeavePrompt] = useState<{ action: string; resolve: (choice: LeaveChoice) => void } | null>(null);
  const leaveProject = useCallback(async (action: string): Promise<'continue' | 'saved' | 'stay'> => {
    const decision = await guardLeave({
      isDirty: () => Boolean(workspaceRef.current?.dirty),
      ask: () => new Promise<LeaveChoice>((resolve) => setLeavePrompt({ action, resolve })),
      save: () => runSave('save'),
      formPending: () => Boolean(formGuardRef.current?.isDirty()),
      settleForm: resolvePendingForm,
    });
    if (!decision.proceed) {
      if (decision.notice) setFileNotice(decision.notice);
      return 'stay';
    }
    return decision.saved ? 'saved' : 'continue';
  }, [resolvePendingForm, runSave]);
  const confirmLeave = useCallback(async (action: string) => (await leaveProject(action)) !== 'stay', [leaveProject]);

  // Closing the window: the main process asks Save / Don't Save / Cancel whenever
  // this handler prevents the unload, including for unapplied form input.
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!workspaceRef.current?.dirty && !formGuardRef.current?.isDirty()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, []);

  // Save was chosen in the close question: close only after a confirmed save
  // with nothing newer unsaved; a canceled or failed save keeps the window open.
  useEffect(() => {
    const api = window.electronAPI;
    if (!api) return;
    return api.onSaveBeforeClose(() => {
      void (async () => {
        if (!(await resolvePendingForm())) return;
        if (workspaceRef.current?.dirty) {
          const result = await runSave('save');
          if (result.status !== 'saved' || result.dirty) {
            if (result.status === 'saved') setFileNotice({ text: 'Saved, but newer edits are still unsaved, so the window stayed open.', error: true });
            return;
          }
        }
        // Input typed into the inspector during the save is not in the file.
        if (formGuardRef.current?.isDirty()) {
          setFileNotice({ text: 'Saved, but the property form has unapplied changes, so the window stayed open.', error: true });
          return;
        }
        await api.closeWindow();
      })();
    });
  }, [resolvePendingForm, runSave]);

  const handleNewProject = useCallback(() => {
    if (!fileBusyRef.current) setCreateMode('project');
  }, []);

  const handleCreate = useCallback(async (name: string, type: DiagramType, folder: string) => {
    if (fileBusyRef.current) return;
    if (!(await resolvePendingForm())) return;
    if (createMode === 'project') {
      if (!(await confirmLeave('create a new project'))) return;
      const problem = replaceProject(createProject(name), null);
      if (problem) {
        setFileNotice({ text: `Could not create the project: ${problem}`, error: true });
        return;
      }
    } else {
      const id = workspaceRef.current?.addDiagram(name, type, folder);
      if (id) {
        useProjectStore.getState().openDiagram(id);
        setSelectedElement(null);
        setSelectedConnectorId(null);
        setActiveTool(null);
        refreshWorkspace();
      }
    }
    setCreateMode(null);
    setFileNotice(null);
  }, [createMode, confirmLeave, replaceProject, refreshWorkspace, resolvePendingForm]);

  const handleExamples = useCallback(async () => {
    if (fileBusyRef.current || !(await resolvePendingForm()) || !(await confirmLeave('load the examples'))) return;
    const problem = replaceProject(createExampleProject('Example Project'), null);
    setFileNotice(problem ? { text: `Could not load the examples: ${problem}`, error: true } : null);
  }, [confirmLeave, replaceProject, resolvePendingForm]);

  const handleExport = useCallback(async (format: 'svg' | 'png') => {
    const id = useProjectStore.getState().activeDiagramId;
    const session = id ? workspaceRef.current?.getSession(id) : undefined;
    if (!session || fileBusyRef.current) return;
    if (!(await resolvePendingForm())) return;
    if (!session.sync.flushPendingText()) {
      setFileNotice({ text: 'Fix the DSL errors before exporting. Save still keeps your draft.', error: true });
      return;
    }
    const diagram = session.sync.getDiagram();
    if (!diagram) return;
    beginBusy();
    try {
      const data = format === 'svg' ? ExportEngine.exportSVG(diagram) : await ExportEngine.exportPNG(diagram);
      if (window.electronAPI) {
        const saved = await window.electronAPI.saveExport(diagram.name, format, data);
        if (!saved) return;
      } else downloadArtifact(data, `${diagram.name}.${format}`, format === 'svg' ? 'image/svg+xml' : 'image/png');
      setFileNotice({ text: `${format.toUpperCase()} export ${window.electronAPI ? 'saved' : 'download started'}.` });
    } catch (error) {
      setFileNotice({ text: `Could not export: ${(error as Error).message}`, error: true });
    } finally { endBusy(); }
  }, [beginBusy, endBusy, resolvePendingForm]);

  const handleSaveProject = useCallback(async (mode: 'save' | 'save-as' = 'save') => {
    // A save requested while another runs is queued by ProjectFiles; Open and Export block it.
    if (!workspaceRef.current || (fileBusyRef.current && !filesRef.current!.saving)) return;
    if (!(await resolvePendingForm())) return;
    await runSave(mode);
  }, [resolvePendingForm, runSave]);

  // A08.07: the current work is stored as a pre-restore snapshot before anything is replaced.
  const handleRestoreRecord = useCallback(async (record: HistoryRecord) => {
    const workspace = workspaceRef.current;
    if (!workspace) throw new Error('No project is open');
    const { project } = await prepareRestore(history.store, workspace, record, WRITER);
    if (workspaceRef.current !== workspace) throw new Error('The project changed while restoring; nothing was restored.');
    // A new session: undo history starts empty instead of mixing the two documents.
    const problem = replaceProject(project, filesRef.current!.document, workspace.projectId);
    // The dialog stays open and shows why; the current project is untouched.
    if (problem) throw new Error(`This snapshot cannot be restored: ${problem}`);
    // Until its first checkpoint, the restored work is the snapshot itself (A08.05).
    if (workspaceRef.current) inheritedRef.current = { session: workspaceRef.current, checkpoint: { recordId: record.id, at: record.createdAt } };
    workspaceRef.current?.markUnsaved();
    setHistoryOpen(false);
    setFileNotice({ text: 'Snapshot restored as unsaved changes. Your previous work is in History (Before restore). Save to update your project file.' });
  }, [replaceProject]);

  // A08.05: Recover as unsaved copy / Keep for later / Delete recovery for the first interrupted session.
  const handleRecoveryChoice = useCallback(async (choice: RecoveryChoice) => {
    const current = interrupted;
    const target = current?.sessions[0];
    if (!current || !target || current.busy) return;
    const next = () => setInterrupted(current.sessions.length > 1 ? { sessions: current.sessions.slice(1), busy: false } : null);
    if (choice === 'later') {
      next();
      return;
    }
    setInterrupted({ ...current, busy: true, error: undefined });
    try {
      if (choice === 'delete') {
        await deleteRecovery(history.store, target);
        setFileNotice({ text: `Deleted the recovery copy of ${target.project.projectName}.` });
        next();
        return;
      }
      if (fileBusyRef.current || !(await resolvePendingForm()) || !(await confirmLeave('recover the interrupted work'))) {
        setInterrupted({ ...current, busy: false });
        return;
      }
      const project = await readRecoveredProject(history.store, target);
      // No file destination: Save asks where to save, so the original file is never overwritten by recovery.
      const problem = replaceProject(project, null, target.project.projectId);
      if (problem) throw new Error(`The recovered work cannot be opened: ${problem}`);
      const workspace = workspaceRef.current!;
      inheritedRef.current = { session: workspace, checkpoint: { ...target.project.checkpoint } };
      workspace.markUnsaved();
      // The old marker goes only once this session's marker is stored naming the checkpoint,
      // so the work stays offered and protected if that write fails.
      if (recorderRef.current && await recorderRef.current.flush()) {
        await releaseInterrupted(history.store, target).catch(() => undefined);
      }
      const original = target.project.destination ? ` ${target.project.destination} was not changed.` : '';
      setFileNotice({ text: `Recovered ${target.project.projectName} as an unsaved copy.${original} Save to choose where to keep it.` });
      next();
    } catch (error) {
      setInterrupted({ ...current, busy: false, error: (error as Error).message });
    }
  }, [confirmLeave, interrupted, replaceProject, resolvePendingForm]);

  // A03.09: the open waits here while the user chooses between stored text and diagram.
  const [conflictReview, setConflictReview] = useState<{
    conflicts: TextModelConflict[];
    decide: (choices: Record<string, ConflictChoice> | null) => void;
  } | null>(null);
  const askConflictChoices = useCallback((conflicts: TextModelConflict[]) => (
    new Promise<Record<string, ConflictChoice> | null>((resolve) => {
      setConflictReview({ conflicts, decide: (choices) => { setConflictReview(null); resolve(choices); } });
    })
  ), []);

  /** A07.06: the active project stays as it is unless the candidate opens. */
  const loadProjectContent = useCallback(async (content: string, document: DocumentRef | null): Promise<boolean> => {
    const result = await openProjectContent(content, {
      createId: () => crypto.randomUUID(),
      confirmLeave: () => leaveProject('open another project'),
      askConflictChoices,
      activate: (project, projectId, { invalidDrafts }) => replaceProject(project, document, projectId, { textErrors: invalidDrafts > 0 }),
      markUnsaved: () => workspaceRef.current?.markUnsaved(),
    });
    if (result.status === 'kept') return false;
    setFileNotice({ text: result.notice, error: result.status === 'invalid' });
    return result.status === 'opened';
  }, [askConflictChoices, leaveProject, replaceProject]);

  const handleOpenProject = useCallback(async () => {
    if (fileBusyRef.current) return;
    if (!(await resolvePendingForm())) return;
    const api = window.electronAPI;
    if (!api) {
      fileInputRef.current?.click();
      return;
    }
    beginBusy();
    try {
      // Asked before the picker, so a save chosen here is on disk before the
      // file is read (it may be the same file). The question is asked again
      // after reading only if something changed while the picker was open.
      if (!(await confirmLeave('open another project'))) return;
      const opened = await api.openProject();
      if (opened && !(await loadProjectContent(opened.content, { handle: opened.handle, name: opened.name }))) {
        releaseDocument(opened);
      }
    } catch (error) {
      setFileNotice({ text: `Could not open project: ${(error as Error).message}`, error: true });
    } finally {
      endBusy();
    }
  }, [beginBusy, confirmLeave, endBusy, loadProjectContent, resolvePendingForm]);

  const handleBrowserFile = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || fileBusyRef.current) return;
    if (!(await resolvePendingForm())) return;
    beginBusy();
    try {
      await loadProjectContent(await file.text(), null);
    } catch (error) {
      setFileNotice({ text: `Could not open project: ${(error as Error).message}`, error: true });
    } finally {
      endBusy();
    }
  }, [beginBusy, endBusy, loadProjectContent, resolvePendingForm]);

  const handleDslChange = useCallback((text: string) => {
    const id = useProjectStore.getState().activeDiagramId;
    if (id) workspaceRef.current?.editText(id, text);
  }, []);

  /** Applies a command; returns why it was refused, or null. */
  const applyCanvasChange = useCallback((change: CanvasChange): string | null => {
    const id = useProjectStore.getState().activeDiagramId;
    const result = id ? workspaceRef.current?.tryEditCanvas(id, change) : undefined;
    if (result && !result.ok) {
      const text = result.reason === 'draft'
        ? 'Fix the DSL errors before editing the canvas. Your draft can still be saved.'
        : result.reason === 'rules'
          ? `Not applied: ${result.errors[0].message}.`
          : 'This change cannot be written as valid DSL, so it was not applied.';
      if (result.reason !== 'busy') setFileNotice({ text, error: true });
      refreshWorkspace();
      return text;
    }
    return null;
  }, [refreshWorkspace]);

  const handleCanvasChange = useCallback((change: CanvasChange): boolean => applyCanvasChange(change) === null, [applyCanvasChange]);
  const handleToolCancel = useCallback(() => setActiveTool(null), []);
  const handleCanvasNotice = useCallback((text: string) => setFileNotice({ text, error: true }), []);

  const handleUndo = useCallback(() => {
    void (async () => {
      if (!(await resolvePendingForm())) return;
      const id = useProjectStore.getState().activeDiagramId;
      if (id) workspaceRef.current?.undo(id);
    })();
  }, [resolvePendingForm]);

  const handleRedo = useCallback(() => {
    void (async () => {
      if (!(await resolvePendingForm())) return;
      const id = useProjectStore.getState().activeDiagramId;
      if (id) workspaceRef.current?.redo(id);
    })();
  }, [resolvePendingForm]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 's' || key === 'o') {
        event.preventDefault();
        if (key === 's') void handleSaveProject(event.shiftKey ? 'save-as' : 'save');
        else void handleOpenProject();
        return;
      }
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return;
      if (key === 'z' || key === 'y') {
        event.preventDefault();
        if (key === 'y' || event.shiftKey) handleRedo();
        else handleUndo();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleSaveProject, handleOpenProject, handleUndo, handleRedo]);

  const selectedIdRef = useRef<{ element: string | null; connector: string | null }>({ element: null, connector: null });
  selectedIdRef.current = { element: selectedElement?.id ?? null, connector: selectedConnectorId };
  const handleSelectionChange = useCallback((ids: string[], connectorIds: string[] = []) => {
    // The inspector follows exactly one selected object of the diagram on screen (A05.14).
    const target = inspectorTarget({ elements: new Set(ids), connectors: new Set(connectorIds) });
    const current = useDiagramStore.getState().diagram;
    const next = target?.kind === 'element' ? current?.elements.find((element) => element.id === target.id) ?? null : null;
    const nextConnector = target?.kind === 'connector' && current?.connectors.some((connector) => connector.id === target.id) ? target.id : null;
    const previous = selectedIdRef.current;
    const show = () => { setSelectedElement(next); setSelectedConnectorId(nextConnector); };
    if (((next?.id ?? null) === previous.element && nextConnector === previous.connector) || !formGuardRef.current?.isDirty()) {
      show();
      return;
    }
    // The form has unapplied input: ask first, and put the canvas selection back unless the user lets go of it.
    void resolvePendingForm().then((proceed) => {
      if (proceed) show();
      else setRestoreSelection((current) => ({
        ids: previous.element ? [previous.element] : [],
        connectorIds: previous.connector ? [previous.connector] : [],
        token: (current?.token ?? 0) + 1,
      }));
    });
  }, [resolvePendingForm]);

  const handleConnectorChange = useCallback((connectorId: string, changes: ConnectorUpdate): string | null =>
    applyCanvasChange({ type: 'connector-update', connectorId, changes }), [applyCanvasChange]);

  const handleDiagramOpen = useCallback((id: string) => {
    void (async () => {
      const workspace = workspaceRef.current;
      const store = useProjectStore.getState();
      if (!workspace?.getSession(id) || store.activeDiagramId === id) return;
      if (!(await resolvePendingForm())) return;
      if (store.activeDiagramId) workspace.getSession(store.activeDiagramId)?.sync.flushPendingText();
      store.openDiagram(id);
      setSelectedElement(null);
      setSelectedConnectorId(null);
      setActiveTool(null);
      refreshWorkspace();
    })();
  }, [refreshWorkspace, resolvePendingForm]);

  const handleTabClose = useCallback((id: string) => {
    void (async () => {
      const store = useProjectStore.getState();
      const wasActive = store.activeDiagramId === id;
      if (wasActive && !(await resolvePendingForm())) return;
      workspaceRef.current?.getSession(id)?.sync.flushPendingText();
      store.closeDiagram(id);
      if (wasActive) {
        setSelectedElement(null);
        setSelectedConnectorId(null);
        setActiveTool(null);
        refreshWorkspace();
      }
    })();
  }, [refreshWorkspace, resolvePendingForm]);

  const handleTreeChange = useCallback((tree: ProjectTreeNode[]) => {
    workspaceRef.current?.setTree(tree);
  }, []);

  // A08.09: a folder/diagram is deleted only after a pre-delete snapshot is stored.
  const handleDeleteRequest = useCallback((nodeId: string) => {
    void (async () => {
      if (fileBusyRef.current || !(await resolvePendingForm())) return;
      const workspace = workspaceRef.current;
      const impact = workspace ? deletionImpact(workspace, nodeId) : null;
      if (impact && workspace) setDeletion({ impact, session: workspace, busy: false });
    })();
  }, [resolvePendingForm]);
  const confirmDeletion = useCallback(async () => {
    const workspace = workspaceRef.current;
    if (!workspace || !deletion) return;
    // The dialog belongs to the project it was opened for; another project may have replaced it.
    if (deletion.session !== workspace) {
      setDeletion(null);
      setFileNotice({ text: 'Nothing was deleted: a different project is open now.', error: true });
      return;
    }
    setDeletion({ ...deletion, busy: true, error: undefined });
    try {
      const { impact } = await deleteWithProtection(history.store, workspace, deletion.impact.nodeId, WRITER, { unavailable: history.unavailable });
      if (workspaceRef.current !== workspace) return;
      setDeletion(null);
      setFileNotice({ text: `Deleted ${impact.kind} "${impact.name}". History → Restore before deletion brings the project back as it was.` });
    } catch (error) {
      setDeletion({ ...deletion, busy: false, error: (error as Error).message });
    }
  }, [deletion]);

  const handlePropertyChange = useCallback((elementId: string, properties: Partial<ElementProperties>) => {
    return applyCanvasChange({ type: 'element-update', elementId, properties });
  }, [applyCanvasChange]);

  const handleParentChange = useCallback((elementId: string, parentId: string | null): string | null =>
    applyCanvasChange({ type: 'element-reparent', elementId, parentId }), [applyCanvasChange]);

  const tabs: DiagramTabInfo[] = projectStore.openDiagramIds.map((id) => ({
    id,
    name: projectData?.diagrams[id]?.name ?? id,
    dirty: projectStore.dirty,
  }));
  const activeDiagram = diagramStore.diagram;
  const selectedOwner = useMemo(() => {
    if (!activeDiagram || !selectedElement) return undefined;
    const live = activeDiagram.elements.find((element) => element.id === selectedElement.id);
    if (!live) return undefined;
    return {
      parentId: live.parentId ?? null,
      choices: parentCandidates(activeDiagram, live.id).map((candidate) => ({ id: candidate.id, name: candidate.properties.name })),
    };
  }, [activeDiagram, selectedElement]);
  const selectedConnector = activeDiagram?.connectors.find((connector) => connector.id === selectedConnectorId) ?? null;
  const activeSession = projectStore.activeDiagramId
    ? workspaceRef.current?.getSession(projectStore.activeDiagramId) : undefined;
  const diagramElements = Object.fromEntries(Object.entries(projectData?.diagrams ?? {}).map(([id, diagram]) => [
    id, diagram.elements.map((element) => element.properties.name),
  ]));
  const activeToolLabel = activeTool ? activeTool.type.replace(/-/g, ' ') : 'Select';

  // ==========================================================================
  // Render
  // ==========================================================================

  return (
    <div className="app-shell">
      {interrupted && interrupted.sessions[0] && !leavePrompt && <RecoveryDialog session={interrupted.sessions[0]}
        remaining={interrupted.sessions.length - 1} busy={interrupted.busy} error={interrupted.error}
        browser={!window.electronAPI} onChoose={(choice) => { void handleRecoveryChoice(choice); }} />}
      {leavePrompt && <UnsavedChangesDialog projectName={projectData?.metadata.name ?? ''} action={leavePrompt.action}
        browser={!window.electronAPI} onChoose={(choice) => { leavePrompt.resolve(choice); setLeavePrompt(null); }} />}
      {formPrompt && <PendingFormDialog label={formPrompt.label}
        onChoose={(choice) => { formPrompt.resolve(choice); setFormPrompt(null); }} />}
      {createMode && <CreateDialog mode={createMode} tree={projectStore.tree} onCancel={() => setCreateMode(null)} onCreate={handleCreate} />}
      {conflictReview && <ConflictDialog conflicts={conflictReview.conflicts}
        onCancel={() => conflictReview.decide(null)} onOpen={(choices) => conflictReview.decide(choices)} />}
      {deletion && <DeleteNodeDialog impact={deletion.impact} busy={deletion.busy} error={deletion.error}
        onCancel={() => setDeletion(null)}
        onDelete={() => { void confirmDeletion(); }}
        onOpenHistory={() => { setDeletion(null); openHistory(true); }} />}
      {historyOpen && projectData && workspaceRef.current && <HistoryDialog
        store={history.store}
        unavailable={history.unavailable}
        projectId={workspaceRef.current.projectId}
        legacy={projectData.metadata}
        currentSessionId={SESSION_ID}
        manageStorage={historyStorageView}
        onClose={() => setHistoryOpen(false)}
        onCreate={async (description) => {
          const workspace = workspaceRef.current;
          if (!workspace) throw new Error('No project is open');
          await takeSnapshot(history.store, workspace, 'manual', description, WRITER);
        }}
        onRestore={handleRestoreRecord} />}
      {/* Menu bar */}
      <div className="app-menubar">
        <div className="app-brand" title="UML Studio">
          <div className="app-brand-mark">U</div>
          <span>UML Studio</span>
        </div>
        <button onClick={handleNewProject} disabled={fileBusy} className="menu-button">New</button>
        <button onClick={() => setCreateMode('diagram')} disabled={fileBusy} className="menu-button">+ Diagram</button>
        <button onClick={handleExamples} disabled={fileBusy} className="menu-button">Examples</button>
        <button onClick={handleOpenProject} disabled={fileBusy} title="Open project (Cmd/Ctrl+O)" className="menu-button">Open</button>
        <button onClick={() => handleSaveProject()} disabled={fileBusy} title="Save project (Cmd/Ctrl+S)" className="menu-button">{fileBusy ? 'Working…' : 'Save'}</button>
        {window.electronAPI && <button onClick={() => handleSaveProject('save-as')} disabled={fileBusy}
          title="Save a copy as a separate project (Cmd/Ctrl+Shift+S)" className="menu-button">Save As…</button>}
        <button
          onClick={handleUndo}
          disabled={!activeSession?.history.canUndo()}
          className="menu-button"
          title="Undo (Cmd/Ctrl+Z)"
        >
          Undo
        </button>
        <button
          onClick={handleRedo}
          disabled={!activeSession?.history.canRedo()}
          className="menu-button"
          title="Redo (Cmd/Ctrl+Shift+Z)"
        >
          Redo
        </button>
        <button className="menu-button" disabled={fileBusy} onClick={() => { void resolvePendingForm().then((proceed) => { if (proceed) openHistory(); }); }}>History</button>
        <button className="menu-button properties-toggle" aria-expanded={propertiesOpen} onClick={() => setPropertiesOpen((open) => !open)}>Properties</button>
        <button onClick={() => handleExport('svg')} disabled={fileBusy || !activeDiagram?.elements.length || dslErrors.length > 0} className="menu-button">Export SVG</button>
        <button onClick={() => handleExport('png')} disabled={fileBusy || !activeDiagram?.elements.length || dslErrors.length > 0} className="menu-button">Export PNG</button>
        <div className="app-spacer" />
        <div className="project-chip" title={projectDocument?.name}>
          <span>{projectStore.metadata?.name ?? 'No Project'}</span>
          {projectStore.dirty && <span className="dirty-dot" title="Unsaved changes" />}
        </div>
      </div>

      <input ref={fileInputRef} type="file" accept=".uml.json,.json,application/json" hidden onChange={handleBrowserFile} aria-label="Open UML project file" />
      {fileNotice && (
        <div className={`file-notice${fileNotice.error ? ' is-error' : ''}`} role={fileNotice.error ? 'alert' : 'status'}>
          <span>{fileNotice.text}</span>
          <button onClick={() => setFileNotice(null)} className="tree-action-button" aria-label="Dismiss notification">×</button>
        </div>
      )}

      {/* Toolbar */}
      <Toolbar
        diagramType={diagramType}
        disabled={!activeDiagram || dslErrors.length > 0}
        onToolSelect={(tool) => {
          setActiveTool((current) =>
            current?.kind === tool.kind && current.type === tool.type ? null : tool,
          );
        }}
        activeTool={activeTool}
      />

      {/* Diagram tabs */}
      <DiagramTabs
        tabs={tabs}
        activeTabId={projectStore.activeDiagramId}
        onTabClick={handleDiagramOpen}
        onTabClose={handleTabClose}
      />

      {/* Main content area */}
      <div className="app-main">
        {/* Left sidebar: Project Tree */}
        <div className="sidebar sidebar-left">
          <ProjectTree
            key={projectGeneration}
            tree={projectStore.tree}
            activeDiagramId={projectStore.activeDiagramId}
            onDiagramOpen={handleDiagramOpen}
            onTreeChange={handleTreeChange}
            onDeleteRequest={handleDeleteRequest}
            onSearchResultClick={(diagramId) => handleDiagramOpen(diagramId)}
            diagramElements={diagramElements}
          />
        </div>

        {/* Center: Split View (Editor + Canvas) */}
        <div className="workspace">
          {!activeDiagram ? <div className="workspace-empty">
            <div className="app-brand-mark">U</div>
            <h1>Start your next diagram</h1>
            <p>Create a class, sequence, use case, activity, or state diagram.</p>
            <button className="menu-button" onClick={() => setCreateMode('diagram')}>Create diagram</button>
            <p>Open a saved project or choose Examples to explore.</p>
          </div> : <SplitView
            editorPanel={
              <DSLEditor
                key={`${projectGeneration}:${projectStore.activeDiagramId ?? 'empty'}`}
                readOnly={!activeDiagram}
                value={dslText}
                onChange={handleDslChange}
                errors={dslErrors}
              />
            }
            canvasPanel={
              <div ref={canvasContainerRef} style={{ width: '100%', height: '100%', position: 'relative' }}>
                {dslErrors.length > 0 && (
                  <div className="canvas-stale" role="status">
                    Showing the last valid version. Fix the DSL errors to edit the canvas; your text draft is kept.
                  </div>
                )}
                <UMLCanvas
                  key={projectGeneration}
                  width={canvasSize.width}
                  height={canvasSize.height}
                  readOnly={dslErrors.length > 0 || !activeDiagram}
                  activeTool={activeTool}
                  onToolCancel={handleToolCancel}
                  onCanvasChange={handleCanvasChange}
                  onNotice={handleCanvasNotice}
                  onElementDoubleClick={(id) => { handleSelectionChange([id]); setPropertiesOpen(true); }}
                  onSelectionChange={handleSelectionChange}
                  restoreSelection={restoreSelection}
                />
              </div>
            }
          />}
        </div>

        {/* Right sidebar: Property Panel */}
        <div className={`sidebar sidebar-right${propertiesOpen ? ' is-open' : ''}`}>
          {selectedConnector ? (
            <ConnectorPanel
              key={selectedConnector.id}
              connector={selectedConnector}
              elements={activeDiagram?.elements ?? []}
              diagramType={activeDiagram?.type ?? 'class'}
              connectors={activeDiagram?.connectors ?? []}
              onConnectorChange={handleConnectorChange}
              disabled={dslErrors.length > 0}
              registerGuard={registerFormGuard}
            />
          ) : (
            <PropertyPanel
              element={selectedElement}
              onPropertyChange={handlePropertyChange}
              owner={selectedOwner}
              onParentChange={handleParentChange}
              disabled={dslErrors.length > 0}
              registerGuard={registerFormGuard}
            />
          )}
        </div>
      </div>
      <div className="status-bar">
        <span className="status-pill">{activeDiagram?.name ?? 'No diagram'}</span>
        <span className="status-pill">{activeDiagram?.elements.length ?? 0} elements</span>
        <span className="status-pill">{activeDiagram?.connectors.length ?? 0} connectors</span>
        <span className="status-pill">Tool: {activeToolLabel}</span>
        <span className="app-spacer" />
        <FileStatusPill status={describeFileStatus({
          saving: filesRef.current!.saving,
          dirty: projectStore.dirty,
          revision: workspaceRef.current?.revision ?? 0,
          fileName: projectDocument?.name ?? null,
          record: filesRef.current!.record,
        })} />
        <RecoveryStatus state={recovery} location={history.store.location} onRetry={() => { void checkpointsRef.current?.retry(); }}
          onManage={() => { void resolvePendingForm().then((proceed) => { if (proceed) openHistory(true); }); }} />
        {dslErrors.length > 0 && (
          <span className="status-pill status-error">{dslErrors.length} DSL errors</span>
        )}
      </div>
    </div>
  );
};

/** The project file's status (A07.07); recovery has its own pill. */
function FileStatusPill({ status }: { status: FileStatus }) {
  const tone = status.tone === 'error' ? ' status-error' : status.tone === 'warning' ? ' status-warning' : '';
  return <span className={`status-pill${tone}`} title={status.detail} data-file-status={status.tone}>{status.label}</span>;
}

/** The last acknowledged recovery checkpoint, independent of file status (A08.04). */
function RecoveryStatus({ state, location, onRetry, onManage }: {
  state: RecoveryState; location: HistoryLocation; onRetry: () => void; onManage: () => void;
}) {
  if (state.status === 'unavailable') {
    return <span className="status-pill status-error" title={state.reason}>Recovery unavailable</span>;
  }
  const time = state.acknowledged ? new Date(state.acknowledged.at).toLocaleTimeString() : null;
  if (state.status === 'failed') {
    return <span className="status-pill status-error" role="alert" title={state.error}>
      Recovery unavailable{time ? ` (last ${time})` : ''}: {state.error} <button className="tree-action-button" onClick={onRetry}>Retry</button>
      {' '}<button className="tree-action-button" onClick={onManage}>Manage storage</button>
    </span>;
  }
  // A08.10: a browser checkpoint is only as durable as this browser's site storage.
  const where = location === 'browser' ? ' in this browser' : '';
  const title = location === 'browser'
    ? 'Kept in this browser\'s site storage, apart from your project file. Clearing site data or a private window removes it. Download the project to keep a file.'
    : 'Kept on this device, apart from your project file.';
  return <span className="status-pill" title={title}>
    {time ? `Recovery point${where} ${time}` : 'No recovery point yet'}{state.status === 'idle' ? '' : ' …'}
  </span>;
}

export default App;
