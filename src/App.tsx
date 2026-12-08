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
import { DeleteNodeDialog } from './components/project/DeleteNodeDialog';
import { deleteWithProtection, deletionImpact, type DeletionImpact } from './engine/history/protectedDelete';
import { findTextModelConflicts, resolveTextModelConflicts, type ConflictChoice, type TextModelConflict } from './engine/textModelConflicts';
import { ExportEngine } from './engine/exportEngine';
import { handleSaveConflict } from './engine/saveConflict';
import { checkProjectData, readProjectFile, writeProjectFile } from './parser/project/projectFileIO';
import { HistoryStore, type HistoryRecord } from './engine/history/historyStore';
import { checkpointCapture, historyBackendFor, takeSnapshot } from './engine/history/projectHistory';
import { prepareRestore } from './engine/history/restoreSnapshot';
import { RecoveryCheckpoints, type RecoveryState } from './engine/history/recoveryCheckpoints';
import type { HistoryIpc, HistoryLocation } from './engine/history/historyBackend';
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

/** A project file the main process approved through a native dialog (A06.02). */
interface DocumentRef {
  handle: string;
  name: string;
}

/** The main process's answer to one save (A06.04): it names the exact request. */
type SaveOutcome =
  | { status: 'saved'; sequence: number; revision: number }
  | { status: 'superseded'; newerSequence: number; sequence: number; revision: number }
  | { status: 'conflict'; change: 'modified' | 'deleted' | 'replaced'; sequence: number; revision: number };

interface ElectronAPI {
  saveExport(name: string, format: 'svg' | 'png', data: string): Promise<boolean>;
  openProject(): Promise<(DocumentRef & { content: string }) | null>;
  saveProjectAs(suggestedName: string, data: string, sequence: number, revision: number):
    Promise<(DocumentRef & { saved: SaveOutcome }) | null>;
  saveProject(handle: string, data: string, sequence: number, revision: number): Promise<SaveOutcome>;
  releaseDocument(handle: string): Promise<void>;
  getRecentProjects(): Promise<string[]>;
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
  const projectDocumentRef = useRef<DocumentRef | null>(null);
  /** Orders this window's save requests; never reset, so it outlives project sessions. */
  const saveSequenceRef = useRef(0);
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
  const [propertiesOpen, setPropertiesOpen] = useState(false);
  const [createMode, setCreateMode] = useState<'project' | 'diagram' | null>(null);
  const [projectGeneration, setProjectGeneration] = useState(0);
  const [fileNotice, setFileNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const workspaceRef = useRef<ProjectSession | null>(null);
  // A08.04: recovery checkpoints of the open session, shown apart from file status.
  const checkpointsRef = useRef<RecoveryCheckpoints | null>(null);
  const [recovery, setRecovery] = useState<RecoveryState>({ status: 'idle' });
  // A08.09: a pending folder/diagram deletion, bound to the session it was asked for.
  const [deletion, setDeletion] = useState<{ impact: DeletionImpact; session: ProjectSession; busy: boolean; error?: string } | null>(null);
  const fileBusyRef = useRef(false);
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
  }, []);

  /**
   * Swap in another project only after it passes every Open rule (A03.08). On
   * failure the current project, tree and tabs stay exactly as they were.
   */
  const replaceProject = useCallback((candidate: ProjectData, document: DocumentRef | null, projectId?: string): string | null => {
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
      onState: setRecovery,
      capture: () => checkpointCapture(session, WRITER),
    });
    setProjectGeneration((generation) => generation + 1);
    const store = useProjectStore.getState();
    store.reset();
    const firstId = Object.keys(project.diagrams)[0];
    if (firstId) store.openDiagram(firstId);
    if (projectDocumentRef.current?.handle !== document?.handle) releaseDocument(projectDocumentRef.current);
    projectDocumentRef.current = document;
    setProjectDocument(document);
    setSelectedElement(null);
    setSelectedConnectorId(null);
    setActiveTool(null);
    refreshWorkspace();
    return null;
  }, [refreshWorkspace]);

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

  const confirmUnsavedChanges = useCallback(() => !workspaceRef.current?.dirty || window.confirm(
    'You have unsaved changes. Continue without saving?',
  ), []);

  useEffect(() => {
    if (!projectStore.dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [projectStore.dirty]);

  const handleNewProject = useCallback(() => {
    if (!fileBusyRef.current) setCreateMode('project');
  }, []);

  const handleCreate = useCallback(async (name: string, type: DiagramType, folder: string) => {
    if (fileBusyRef.current) return;
    if (!(await resolvePendingForm())) return;
    if (createMode === 'project') {
      if (!confirmUnsavedChanges()) return;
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
  }, [createMode, confirmUnsavedChanges, replaceProject, refreshWorkspace, resolvePendingForm]);

  const handleExamples = useCallback(async () => {
    if (fileBusyRef.current || !(await resolvePendingForm()) || !confirmUnsavedChanges()) return;
    const problem = replaceProject(createExampleProject('Example Project'), null);
    setFileNotice(problem ? { text: `Could not load the examples: ${problem}`, error: true } : null);
  }, [confirmUnsavedChanges, replaceProject, resolvePendingForm]);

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
    fileBusyRef.current = true;
    setFileBusy(true);
    try {
      const data = format === 'svg' ? ExportEngine.exportSVG(diagram) : await ExportEngine.exportPNG(diagram);
      if (window.electronAPI) {
        const saved = await window.electronAPI.saveExport(diagram.name, format, data);
        if (!saved) return;
      } else downloadArtifact(data, `${diagram.name}.${format}`, format === 'svg' ? 'image/svg+xml' : 'image/png');
      setFileNotice({ text: `${format.toUpperCase()} export ${window.electronAPI ? 'saved' : 'download started'}.` });
    } catch (error) {
      setFileNotice({ text: `Could not export: ${(error as Error).message}`, error: true });
    } finally { fileBusyRef.current = false; setFileBusy(false); }
  }, [resolvePendingForm]);

  const handleSaveProject = useCallback(async () => {
    const workspace = workspaceRef.current;
    if (!workspace || fileBusyRef.current) return;
    if (!(await resolvePendingForm())) return;
    fileBusyRef.current = true;
    setFileBusy(true);
    setFileNotice({ text: 'Saving project…' });
    try {
      const api = window.electronAPI;
      const snapshot = workspace.documentSnapshot();
      const serialized = writeProjectFile(snapshot.document, WRITER);
      if (api) {
        const sequence = ++saveSequenceRef.current;
        const current = projectDocumentRef.current;
        let outcome: SaveOutcome;
        if (current) {
          outcome = await api.saveProject(current.handle, serialized, sequence, snapshot.revision);
        } else {
          const saved = await api.saveProjectAs(workspace.project.metadata.name, serialized, sequence, snapshot.revision);
          if (!saved) {
            setFileNotice(null);
            return;
          }
          // The project may have been replaced while the dialog was open.
          if (workspaceRef.current !== workspace) {
            releaseDocument(saved);
            setFileNotice(null);
            return;
          }
          projectDocumentRef.current = { handle: saved.handle, name: saved.name };
          setProjectDocument(projectDocumentRef.current);
          outcome = saved.saved;
        }
        if (outcome.status === 'conflict') {
          // A06.05: the file is not the one this project was opened from or last saved
          // to. Nothing was written; the next Save asks where to keep this version.
          // (Reload/overwrite choices are A07.05.)
          if (projectDocumentRef.current?.handle === current?.handle) {
            releaseDocument(projectDocumentRef.current);
            projectDocumentRef.current = null;
            setProjectDocument(null);
          }
          setFileNotice({ text: handleSaveConflict(workspace, outcome.change), error: true });
          return;
        }
        // Only an acknowledgment of exactly this request marks its revision saved.
        if (outcome.status !== 'saved' || outcome.sequence !== sequence || outcome.revision !== snapshot.revision) {
          setFileNotice({ text: 'A newer save replaced this one. Changes remain unsaved until it finishes.', error: true });
          return;
        }
      } else {
        downloadProject(serialized, snapshot.document.project.name);
        // A browser request has no persistence acknowledgement. Keep the saved
        // revision unchanged so blocked/cancelled downloads retain dirty guards.
        setFileNotice({ text: workspace.dirty
          ? 'Download requested (.uml.json). Verify the file; changes remain unsaved.'
          : 'Download requested (.uml.json). Verify the file before closing.' });
        return;
      }
      workspace.markSaved(snapshot.revision, snapshot.document.project.updatedAt);
      setFileNotice({ text: workspace.dirty
        ? 'Saved. Newer edits are still unsaved.'
        : 'Project saved.' });
    } catch (error) {
      setFileNotice({ text: `Could not save project: ${(error as Error).message}`, error: true });
    } finally {
      fileBusyRef.current = false;
      setFileBusy(false);
    }
  }, []);

  // A08.07: the current work is stored as a pre-restore snapshot before anything is replaced.
  const handleRestoreRecord = useCallback(async (record: HistoryRecord) => {
    const workspace = workspaceRef.current;
    if (!workspace) throw new Error('No project is open');
    const { project } = await prepareRestore(history.store, workspace, record, WRITER);
    if (workspaceRef.current !== workspace) throw new Error('The project changed while restoring; nothing was restored.');
    // A new session: undo history starts empty instead of mixing the two documents.
    const problem = replaceProject(project, projectDocumentRef.current, workspace.projectId);
    // The dialog stays open and shows why; the current project is untouched.
    if (problem) throw new Error(`This snapshot cannot be restored: ${problem}`);
    workspaceRef.current?.markUnsaved();
    setHistoryOpen(false);
    setFileNotice({ text: 'Snapshot restored as unsaved changes. Your previous work is in History (Before restore). Save to update your project file.' });
  }, [replaceProject]);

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

  const loadProjectContent = useCallback(async (content: string, document: DocumentRef | null): Promise<boolean> => {
    const result = readProjectFile(content, { createId: () => crypto.randomUUID() });
    if (!result.success) {
      setFileNotice({ text: `Could not open project: ${result.errors.map((error) => error.message).join('; ')}`, error: true });
      return false;
    }
    // Check after reading so edits made while the picker/read was pending are protected.
    if (!confirmUnsavedChanges()) return false;
    const { projectId, migrated, invalidDrafts } = result.data;
    let { project } = result.data;
    const conflicts = findTextModelConflicts(project);
    if (conflicts.length > 0) {
      const choices = await askConflictChoices(conflicts);
      if (!choices) {
        setFileNotice({ text: 'Open cancelled. Your current project is unchanged.' });
        return false;
      }
      project = resolveTextModelConflicts(project, conflicts, choices);
    }
    const problem = replaceProject(project, document, projectId);
    if (problem) {
      setFileNotice({ text: `Could not open project: ${problem}`, error: true });
      return false;
    }
    // A migrated file is not on disk in the new format yet (ADR 0001 §3), and a
    // resolved conflict is a choice the file does not hold yet.
    if (migrated || conflicts.length > 0) workspaceRef.current?.markUnsaved();
    const drafts = invalidDrafts.length > 0
      ? ` ${invalidDrafts.length} diagram${invalidDrafts.length > 1 ? 's have' : ' has'} DSL errors; the canvas shows the last valid diagram.`
      : '';
    const resolved = conflicts.length > 0 && !migrated ? ' Save to keep your text/diagram choice in the file.' : '';
    setFileNotice({ text: (migrated
      ? 'Opened a project saved by an older version. Save to upgrade the file.'
      : 'Project opened.') + resolved + drafts });
    return true;
  }, [askConflictChoices, confirmUnsavedChanges, replaceProject]);

  const handleOpenProject = useCallback(async () => {
    if (fileBusyRef.current) return;
    if (!(await resolvePendingForm())) return;
    const api = window.electronAPI;
    if (!api) {
      fileInputRef.current?.click();
      return;
    }
    fileBusyRef.current = true;
    setFileBusy(true);
    try {
      const opened = await api.openProject();
      if (opened && !(await loadProjectContent(opened.content, { handle: opened.handle, name: opened.name }))) {
        releaseDocument(opened);
      }
    } catch (error) {
      setFileNotice({ text: `Could not open project: ${(error as Error).message}`, error: true });
    } finally {
      fileBusyRef.current = false;
      setFileBusy(false);
    }
  }, [loadProjectContent, resolvePendingForm]);

  const handleBrowserFile = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || fileBusyRef.current) return;
    if (!(await resolvePendingForm())) return;
    fileBusyRef.current = true;
    setFileBusy(true);
    try {
      await loadProjectContent(await file.text(), null);
    } catch (error) {
      setFileNotice({ text: `Could not open project: ${(error as Error).message}`, error: true });
    } finally {
      fileBusyRef.current = false;
      setFileBusy(false);
    }
  }, [loadProjectContent, resolvePendingForm]);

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
        if (key === 's') void handleSaveProject();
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
      {formPrompt && <PendingFormDialog label={formPrompt.label}
        onChoose={(choice) => { formPrompt.resolve(choice); setFormPrompt(null); }} />}
      {createMode && <CreateDialog mode={createMode} tree={projectStore.tree} onCancel={() => setCreateMode(null)} onCreate={handleCreate} />}
      {conflictReview && <ConflictDialog conflicts={conflictReview.conflicts}
        onCancel={() => conflictReview.decide(null)} onOpen={(choices) => conflictReview.decide(choices)} />}
      {deletion && <DeleteNodeDialog impact={deletion.impact} busy={deletion.busy} error={deletion.error}
        onCancel={() => setDeletion(null)}
        onDelete={() => { void confirmDeletion(); }}
        onOpenHistory={() => { setDeletion(null); setHistoryOpen(true); }} />}
      {historyOpen && projectData && workspaceRef.current && <HistoryDialog
        store={history.store}
        unavailable={history.unavailable}
        projectId={workspaceRef.current.projectId}
        legacy={projectData.metadata}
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
        <button onClick={handleSaveProject} disabled={fileBusy} title="Save project (Cmd/Ctrl+S)" className="menu-button">{fileBusy ? 'Working…' : 'Save'}</button>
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
        <button className="menu-button" disabled={fileBusy} onClick={() => { void resolvePendingForm().then((proceed) => { if (proceed) setHistoryOpen(true); }); }}>History</button>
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
        <span className="status-pill">{projectStore.dirty ? 'Unsaved changes' : 'No unsaved changes'}</span>
        <RecoveryStatus state={recovery} location={history.store.location} onRetry={() => { void checkpointsRef.current?.retry(); }} />
        {dslErrors.length > 0 && (
          <span className="status-pill status-error">{dslErrors.length} DSL errors</span>
        )}
      </div>
    </div>
  );
};

/** The last acknowledged recovery checkpoint, independent of file status (A08.04). */
function RecoveryStatus({ state, location, onRetry }: { state: RecoveryState; location: HistoryLocation; onRetry: () => void }) {
  if (state.status === 'unavailable') {
    return <span className="status-pill status-error" title={state.reason}>Recovery unavailable</span>;
  }
  const time = state.acknowledged ? new Date(state.acknowledged.at).toLocaleTimeString() : null;
  if (state.status === 'failed') {
    return <span className="status-pill status-error" role="alert" title={state.error}>
      Recovery unavailable{time ? ` (last ${time})` : ''}: {state.error} <button className="tree-action-button" onClick={onRetry}>Retry</button>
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
