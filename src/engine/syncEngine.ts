// =============================================================================
// Sync Engine - Bidirectional synchronization between Text Editor and Canvas
// =============================================================================

import type {
  DiagramData,
  CanvasChange,
  DSLError,
  Command,
  DiagramElement,
  Connector,
  Position,
  Size,
  ElementProperties,
} from '../types';
import { parseDSL } from '../parser/dsl';
import { applyReparent, descendantsOf, coordinateProblem, reparentProblem } from './containment';
import { isMessage, renumberMessages } from '../parser/dsl/messageOrder';
import { serializeDSL } from '../parser/dsl/serializer';
import { UndoManager } from './undoManager';
import { parseCheckedDSL, validateDiagramRules, type DiagramRuleError } from './diagramRules';
import {
  patchAddConnectorInText, patchAddElementInText, patchConnectorInText, patchDeleteConnectorInText, patchDeleteElementInText, patchElementInText, patchMessageOrderInText, patchMovesInText,
} from './textEdits';

export interface SyncEngineOptions {
  onDiagramUpdate: (diagram: DiagramData) => void;
  onTextUpdate: (text: string) => void;
  onErrors: (errors: DSLError[]) => void;
  undoManager?: UndoManager;
  debounceMs?: number;
}

/**
 * Outcome of a canvas or inspector command (A03.07). A refused command changes
 * neither the model, the text nor the undo history.
 */
export type CanvasChangeResult =
  | { ok: true }
  | {
    ok: false;
    /** `busy`: no diagram, paused or mid-sync; `draft`: the text has errors; `rules`: a diagram rule; `dsl`: the DSL cannot write it. */
    reason: 'busy' | 'draft' | 'rules' | 'dsl';
    errors: DiagramRuleError[];
  };

export class SyncEngine {
  private currentDiagram: DiagramData | null = null;
  private lastValidDiagram: DiagramData | null = null;
  private paused = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly debounceMs: number;
  private syncing = false;
  private pendingText: string | null = null;
  private currentText = '';
  private currentErrors: DSLError[] = [];

  private readonly onDiagramUpdate: (diagram: DiagramData) => void;
  private readonly onTextUpdate: (text: string) => void;
  private readonly onErrors: (errors: DSLError[]) => void;
  private readonly undoManager?: UndoManager;

  constructor(options: SyncEngineOptions) {
    this.onDiagramUpdate = options.onDiagramUpdate;
    this.onTextUpdate = options.onTextUpdate;
    this.onErrors = options.onErrors;
    this.undoManager = options.undoManager;
    this.debounceMs = options.debounceMs ?? 300;
  }

  /**
   * Set the current diagram directly (e.g. when loading a diagram).
   */
  setDiagram(diagram: DiagramData, text = serializeDSL(diagram)): void {
    this.cancelPendingText();
    this.currentDiagram = deepClone(diagram);
    this.lastValidDiagram = deepClone(diagram);
    this.currentText = text;
    const result = parseCheckedDSL(text);
    this.currentErrors = result.success ? [] : result.errors;
  }

  getDiagram(): DiagramData | null {
    return this.currentDiagram;
  }

  getText(): string {
    return this.currentText;
  }

  getErrors(): DSLError[] {
    return this.currentErrors;
  }

  /** Commit the latest keystroke before saving, switching tabs or editing the canvas. */
  flushPendingText(): boolean {
    const text = this.pendingText;
    this.cancelPendingText();
    if (text !== null) this.processTextChange(text);
    return this.currentErrors.length === 0;
  }

  /**
   * What the keystrokes not yet parsed would produce, without committing them:
   * no undo step, no callback, no change to the debounce (A08.04 checkpoints).
   * Null when nothing is pending.
   */
  previewPendingText(): { text: string; diagram: DiagramData | null; errors: DSLError[] } | null {
    const text = this.pendingText;
    if (text === null) return null;
    const result = parseCheckedDSL(text);
    if (!result.success) return { text, diagram: null, errors: result.errors };
    const diagram = deepClone(result.diagram);
    if (this.currentDiagram) preserveIds(deepClone(this.currentDiagram), diagram);
    return { text, diagram, errors: [] };
  }

  private cancelPendingText(): void {
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    this.pendingText = null;
  }

  dispose(): void {
    this.cancelPendingText();
    this.paused = true;
  }

  private reportErrors(errors: DSLError[]): void {
    this.currentErrors = errors;
    this.onErrors(errors);
  }

  private restore(diagram: DiagramData, text: string): void {
    this.cancelPendingText();
    this.currentDiagram = deepClone(diagram);
    this.lastValidDiagram = deepClone(diagram);
    this.currentText = text;
    this.onDiagramUpdate(deepClone(diagram));
    this.onTextUpdate(text);
    // The text may be an invalid draft that an undo step brings back (A04.10).
    const parsed = parseCheckedDSL(text);
    this.reportErrors(parsed.success ? [] : parsed.errors);
  }

  /**
   * Text Editor changed → parse DSL → update model → notify Canvas.
   * Debounced by default (300ms).
   */
  onTextChange(newText: string): void {
    if (this.paused) return;

    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }

    this.pendingText = newText;
    this.debounceTimer = setTimeout(() => {
      this.flushPendingText();
    }, this.debounceMs);
  }

  private processTextChange(newText: string): void {
    if (this.syncing) return;
    this.syncing = true;

    try {
      // Syntax and rule errors both keep the raw text and the last valid model (A03.06).
      const result = parseCheckedDSL(newText);
      const oldText = this.currentText;
      this.currentText = newText;

      if (result.success) {
        const oldDiagram = this.currentDiagram ? deepClone(this.currentDiagram) : null;
        const newDiagram = result.diagram;

        // Preserve IDs from current diagram where element names match
        if (this.currentDiagram) {
          preserveIds(this.currentDiagram, newDiagram);
        }

        if (this.undoManager) {
          const diagramForUndo = deepClone(newDiagram);
          const command: Command = {
            description: 'Text edit',
            execute: () => this.restore(diagramForUndo, newText),
            undo: () => { if (oldDiagram) this.restore(oldDiagram, oldText); },
          };
          this.undoManager.execute(command);
        } else {
          this.currentDiagram = newDiagram;
          this.lastValidDiagram = deepClone(newDiagram);
          this.onDiagramUpdate(deepClone(newDiagram));
        }

        // Clear errors on success
        this.reportErrors([]);
      } else {
        // Syntax or rule error: keep last valid state, report errors. The draft is an undo step
        // too, so a bad paste can be taken back without first being fixed (A04.10).
        const lastValid = this.currentDiagram ? deepClone(this.currentDiagram) : null;
        if (this.undoManager && lastValid && newText !== oldText) {
          const command: Command = {
            description: 'Text edit (invalid)',
            execute: () => this.restore(lastValid, newText),
            undo: () => this.restore(lastValid, oldText),
          };
          this.undoManager.record(command);
        }
        this.reportErrors(result.errors);
      }
    } finally {
      this.syncing = false;
    }
  }

  /**
   * Canvas changed → update model → serialize to DSL → notify Text Editor.
   * Canvas changes are applied immediately (no debouncing).
   */
  onCanvasChange(change: CanvasChange): boolean {
    return this.applyCanvasChange(change).ok;
  }

  /** Like `onCanvasChange`, but says why a command was refused. */
  applyCanvasChange(change: CanvasChange): CanvasChangeResult {
    const refuse = (reason: 'busy' | 'draft' | 'rules' | 'dsl', errors: DiagramRuleError[] = []): CanvasChangeResult => (
      { ok: false, reason, errors }
    );
    if (this.paused || this.syncing || !this.currentDiagram) return refuse('busy');
    // Keep an invalid draft intact instead of replacing it with generated text.
    if (!this.flushPendingText()) return refuse('draft');

    this.syncing = true;

    try {
      const oldDiagram = deepClone(this.currentDiagram);
      const oldText = this.currentText;

      let reparentFault: string | null = null;
      // A command may only name objects of this diagram as the batch has left it (A05.14), so a stale
      // selection or one from another diagram cannot change anything. A delete may name something an
      // earlier delete of the same batch already took along.
      let staleFault: string | null = null;
      const known = new Set([...oldDiagram.elements.map(e => e.id), ...oldDiagram.connectors.map(c => c.id)]);
      const stale = (d: DiagramData, ch: CanvasChange): string | null => {
        const hasElement = (id: string) => d.elements.some(e => e.id === id);
        const hasConnector = (id: string) => d.connectors.some(c => c.id === id);
        switch (ch.type) {
          case 'element-add':
            return hasElement(ch.element.id) || hasConnector(ch.element.id) ? `Element ${ch.element.id} is already in this diagram` : null;
          case 'connector-add':
            if (hasElement(ch.connector.id) || hasConnector(ch.connector.id)) return `Connector ${ch.connector.id} is already in this diagram`;
            return hasElement(ch.connector.sourceId) && hasElement(ch.connector.targetId) ? null : `Connector ${ch.connector.id} ends on an element that is not in this diagram`;
          case 'element-delete':
            return hasElement(ch.elementId) || known.has(ch.elementId) ? null : `Element ${ch.elementId} is not in this diagram`;
          case 'connector-delete':
            return hasConnector(ch.connectorId) || known.has(ch.connectorId) ? null : `Connector ${ch.connectorId} is not in this diagram`;
          case 'element-move': case 'element-resize': case 'element-reparent': case 'element-update':
            return hasElement(ch.elementId) ? null : `Element ${ch.elementId} is not in this diagram`;
          case 'connector-update': case 'connector-waypoint':
            return hasConnector(ch.connectorId) ? null : `Connector ${ch.connectorId} is not in this diagram`;
          default:
            return null;
        }
      };

      const applyChange = (diagram: DiagramData, ch: CanvasChange): DiagramData => {
        if (ch.type !== 'batch') {
          staleFault ??= stale(diagram, ch);
          if (ch.type === 'element-add') known.add(ch.element.id);
          if (ch.type === 'connector-add') known.add(ch.connector.id);
        }
        const d = deepClone(diagram);
        switch (ch.type) {
          case 'batch':
            return ch.changes.reduce((current, item) => applyChange(current, item), d);
          case 'element-add':
            d.elements.push(deepClone(ch.element));
            break;
          case 'element-move': {
            const el = d.elements.find(e => e.id === ch.elementId);
            if (el) {
              // The DSL holds whole numbers, so a dropped position is rounded (a non-number is left for the limits to refuse).
              const target = whole(ch.position);
              // What the element owns moves by the same amount (A05.08); ownership itself never changes.
              const dx = target.x - el.position.x;
              const dy = target.y - el.position.y;
              for (const below of descendantsOf(d, el.id)) below.position = { x: below.position.x + dx, y: below.position.y + dy };
              el.position = target;
            }
            break;
          }
          case 'element-resize': {
            const el = d.elements.find(e => e.id === ch.elementId);
            if (el) el.size = { width: whole1(ch.size.width), height: whole1(ch.size.height) };
            break;
          }
          case 'element-reparent':
            // Each reparent is judged against the diagram as the batch has left it so far.
            reparentFault ??= reparentProblem(d, ch.elementId, ch.parentId);
            if (!reparentFault) applyReparent(d, ch.elementId, ch.parentId);
            break;
          case 'element-delete': {
            // An element takes what it owns with it, and every connection to any of them (A05.10).
            const gone = new Set([ch.elementId, ...descendantsOf(d, ch.elementId).map(e => e.id)]);
            d.elements = d.elements.filter(e => !gone.has(e.id));
            d.connectors = d.connectors.filter(c => !gone.has(c.sourceId) && !gone.has(c.targetId));
            break;
          }
          case 'element-update': {
            const el = d.elements.find(e => e.id === ch.elementId);
            if (el) {
              el.properties = { ...el.properties, ...ch.properties };
            }
            break;
          }
          case 'connector-add': {
            const added = deepClone(ch.connector);
            d.connectors.push(added);
            if (isMessage(added) && added.messageOrder !== undefined) renumberMessages(d, { id: added.id, to: added.messageOrder });
            break;
          }
          case 'connector-delete':
            d.connectors = d.connectors.filter(c => c.id !== ch.connectorId);
            break;
          case 'connector-update': {
            const conn = d.connectors.find(c => c.id === ch.connectorId);
            if (conn) {
              // A key present with `undefined` clears the value; an absent key keeps it.
              const { messageOrder, ...fields } = ch.changes;
              for (const key of Object.keys(fields) as Array<keyof typeof fields>) {
                const value = fields[key];
                if (value === undefined) delete conn[key];
                else conn[key] = value;
              }
              if (messageOrder !== undefined && isMessage(conn)) renumberMessages(d, { id: conn.id, to: messageOrder });
            }
            break;
          }
          case 'connector-waypoint': {
            const conn = d.connectors.find(c => c.id === ch.connectorId);
            if (conn) conn.waypoints = ch.waypoints.map(w => ({ ...w }));
            break;
          }
        }
        return d;
      };

      const newDiagram = applyChange(this.currentDiagram, change);
      if (staleFault) return refuse('rules', [{ message: staleFault, path: 'elements' }]);
      reparentFault ??= change.type === 'element-reparent' || change.type === 'element-move' || change.type === 'element-resize' || change.type === 'batch' ? coordinateProblem(newDiagram, oldDiagram) : null;
      if (reparentFault) return refuse('rules', [{ message: reparentFault, path: 'elements' }]);
      renumberMessages(newDiagram);
      // Reject commands that break a diagram rule the model did not already break,
      // before touching state or history (A03.07).
      const before = new Set(validateDiagramRules(oldDiagram).map((error) => error.message));
      const added = validateDiagramRules(newDiagram).filter((error) => !before.has(error.message));
      if (added.length > 0) return refuse('rules', added);
      // Then anything else the DSL cannot write and read back.
      const newText = this.patchedText(change, oldDiagram, oldText, newDiagram) ?? serializeDSL(newDiagram);
      const written = parseDSL(newText);
      if (!written.success) return refuse('dsl');
      // The text must also put every element under the parent the model says (ADR 0001 §6, F2).
      if (!sameContainment(newDiagram, written.diagram)) return refuse('dsl');

      if (this.undoManager) {
        const diagramForUndo = deepClone(newDiagram);
        const oldDiagramCopy = deepClone(oldDiagram);
        const command: Command = {
          description: `Canvas: ${change.type}`,
          execute: () => this.restore(diagramForUndo, newText),
          undo: () => this.restore(oldDiagramCopy, oldText),
        };
        this.undoManager.execute(command);
      } else {
        this.restore(newDiagram, newText);
      }
      return { ok: true };
    } finally {
      this.syncing = false;
    }
  }

  /**
   * A change to one element or connector (rename, properties, members, move, resize, add, delete) edits
   * only the affected tokens of the current text (ADR 0002 §5), so comments and
   * spacing survive. Used only when the patched text means exactly what the new
   * model says; otherwise null, and the caller regenerates the text.
   */
  private patchedText(change: CanvasChange, oldDiagram: DiagramData, oldText: string, newDiagram: DiagramData): string | null {
    let patched: string | null = null;
    if (change.type === 'batch' && change.changes.length > 0 && change.changes.every((item) => item.type === 'element-move')) {
      // Align/distribute: only positions changed, so patch each `@pos` in place.
      const moved = newDiagram.elements.filter((element) => {
        const was = oldDiagram.elements.find((candidate) => candidate.id === element.id);
        return was && (was.position.x !== element.position.x || was.position.y !== element.position.y);
      });
      patched = patchMovesInText(oldText, oldDiagram, moved);
    } else if (change.type === 'element-move') {
      const moved = newDiagram.elements.filter((element) => {
        const was = oldDiagram.elements.find((candidate) => candidate.id === element.id);
        return was && (was.position.x !== element.position.x || was.position.y !== element.position.y);
      });
      patched = moved.length > 1 ? patchMovesInText(oldText, oldDiagram, moved) : null;
      if (patched === null && moved.length <= 1) {
        const after = newDiagram.elements.find((element) => element.id === change.elementId);
        if (after) patched = patchElementInText(oldText, oldDiagram, after);
      }
    } else if (change.type === 'element-update' || change.type === 'element-resize') {
      const after = newDiagram.elements.find((element) => element.id === change.elementId);
      if (after) patched = patchElementInText(oldText, oldDiagram, after);
    } else if (change.type === 'element-add') {
      const added = newDiagram.elements.find((element) => element.id === change.element.id);
      if (added) patched = patchAddElementInText(oldText, oldDiagram, added);
    } else if (change.type === 'element-delete') {
      patched = patchDeleteElementInText(oldText, oldDiagram, change.elementId);
    } else if (change.type === 'connector-add') {
      const added = newDiagram.connectors.find((connector) => connector.id === change.connector.id);
      if (added) patched = patchAddConnectorInText(oldText, oldDiagram, added, newDiagram);
    } else if (change.type === 'connector-delete') {
      patched = patchDeleteConnectorInText(oldText, oldDiagram, change.connectorId);
    } else if (change.type === 'connector-update') {
      const after = newDiagram.connectors.find((connector) => connector.id === change.connectorId);
      if (after) {
        const keys = Object.keys(change.changes);
        patched = keys.length === 1 && keys[0] === 'messageOrder'
          ? patchMessageOrderInText(oldText, oldDiagram, after, newDiagram)
          : keys.includes('messageOrder') ? null : patchConnectorInText(oldText, oldDiagram, after, newDiagram);
      }
    }
    if (patched === null) return null;
    const check = parseCheckedDSL(patched);
    if (!check.success) return null;
    preserveIds(newDiagram, check.diagram);
    check.diagram.name = newDiagram.name;
    return serializeDSL(check.diagram) === serializeDSL(newDiagram) ? patched : null;
  }

  /**
   * Pause synchronization (for bulk operations like paste).
   */
  pause(): void {
    this.paused = true;
    this.cancelPendingText();
  }

  /**
   * Resume synchronization.
   */
  resume(): void {
    this.paused = false;
  }

  isPaused(): boolean {
    return this.paused;
  }
}

// =============================================================================
// Helpers
// =============================================================================

/** True when both diagrams give every named element the same parent name. */
function sameContainment(a: DiagramData, b: DiagramData): boolean {
  const parents = (d: DiagramData) => new Map(d.elements.map((element) => [
    element.properties.name, d.elements.find((candidate) => candidate.id === element.parentId)?.properties.name ?? null,
  ]));
  const left = parents(a);
  const right = parents(b);
  return left.size === right.size && [...left].every(([name, parent]) => right.get(name) === parent);
}

/** Whole numbers for the DSL; anything that is not a finite number is left as it is for the limits to refuse. */
const whole1 = (value: number): number => (Number.isFinite(value) ? Math.round(value) : value);
const whole = (point: { x: number; y: number }) => ({ x: whole1(point.x), y: whole1(point.y) });

function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * Preserve element/connector IDs from the old diagram when names match,
 * so that canvas changes don't lose identity after a text edit round-trip.
 */
export function preserveIds(oldDiagram: DiagramData, newDiagram: DiagramData): void {
  // Preserve diagram-level fields
  newDiagram.id = oldDiagram.id;
  newDiagram.viewport = oldDiagram.viewport;

  const oldByName = new Map<string, DiagramElement[]>();
  for (const el of oldDiagram.elements) {
    const key = `${el.type}:${el.properties.name}`;
    oldByName.set(key, [...(oldByName.get(key) ?? []), el]);
  }

  const idMap = new Map<string, string>();
  for (const el of newDiagram.elements) {
    const old = oldByName.get(`${el.type}:${el.properties.name}`)?.shift();
    if (old) {
      idMap.set(el.id, old.id);
      el.id = old.id;
      el.sharedRefId = old.sharedRefId;
    }
  }

  for (const el of newDiagram.elements) {
    if (el.parentId) el.parentId = idMap.get(el.parentId) ?? el.parentId;
  }

  // Remap endpoints before matching connectors, including parallel sequence messages.
  const remaining = [...oldDiagram.connectors];
  for (const connector of newDiagram.connectors) {
    connector.sourceId = idMap.get(connector.sourceId) ?? connector.sourceId;
    connector.targetId = idMap.get(connector.targetId) ?? connector.targetId;
    const matches = (old: Connector) => old.type === connector.type
      && old.sourceId === connector.sourceId && old.targetId === connector.targetId;
    let index = remaining.findIndex((old) => matches(old) && old.label === connector.label);
    if (index < 0) index = remaining.findIndex(matches);
    if (index >= 0) {
      const [old] = remaining.splice(index, 1);
      connector.id = old.id;
      connector.waypoints = old.waypoints;
      connector.properties = { ...old.properties, ...connector.properties };
    }
  }
}
