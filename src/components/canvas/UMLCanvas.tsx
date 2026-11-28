// =============================================================================
// UMLCanvas - Main canvas component with Konva Stage
// =============================================================================

import React, { useState, useCallback, useRef, useEffect } from 'react';
import { Stage, Layer, Rect, Line } from 'react-konva';
import { useDiagramStore } from '../../store/diagramStore';
import { useCanvasControls } from './useCanvasControls';
import { ElementRenderer } from './ElementRenderer';
import { ConnectorRenderer } from './ConnectorRenderer';
import { createCanvasElement } from '../../engine/elementFactory';
import { connectorToolClick, toolProblem } from '../../engine/toolRules';
import { MAX_ZOOM, MIN_ZOOM } from '../../engine/viewport';
import { ClipboardManager, collectClipboardContent, cutToClipboard } from '../../engine/clipboardManager';
import { deletionPrompt, withoutSelectedOwners } from '../../engine/containment';
import { messageRows } from '../../parser/dsl/messageOrder';
import type { CanvasTool, Position, Size, CanvasChange } from '../../types';

export interface UMLCanvasProps {
  width: number;
  height: number;
  /** Called when a canvas change occurs (for SyncEngine integration); returning false means the app refused it. */
  onCanvasChange?: (change: CanvasChange) => boolean | void;
  /** Tells the user why a canvas action did nothing (for example a paste into another diagram kind). */
  onNotice?: (message: string) => void;
  /** Asks before a container is deleted with its contents; true goes ahead. Defaults to the browser's confirm. */
  confirmDelete?: (question: string) => boolean;
  /** Called when an element is double-clicked (for Property Panel) */
  onElementDoubleClick?: (elementId: string) => void;
  /** Called when selection changes */
  /** The selected element ids and, second, the selected connector ids. */
  onSelectionChange?: (selectedIds: string[], selectedConnectorIds: string[]) => void;
  /** Puts the selection back after the app refused a change (new `token` each time). */
  restoreSelection?: { ids: string[]; connectorIds?: string[]; token: number };
  /** Active element placement tool */
  activeTool?: CanvasTool | null;
  /** Escape with no connection in progress puts the active tool down (A05.12). */
  onToolCancel?: () => void;
  readOnly?: boolean;
}

export const UMLCanvas: React.FC<UMLCanvasProps> = ({
  width,
  height,
  onCanvasChange,
  onNotice,
  confirmDelete,
  onElementDoubleClick,
  onSelectionChange,
  restoreSelection,
  activeTool = null,
  onToolCancel,
  readOnly = false,
}) => {
  const diagram = useDiagramStore((s) => s.diagram);
  const { viewport, stageRef, handleWheel, setViewport, zoomBy, resetZoom, fitAll, handleDragEnd } =
    useCanvasControls(diagram?.viewport);

  const [selectedElementIds, setSelectedElementIds] = useState<Set<string>>(new Set());
  const [selectedConnectorIds, setSelectedConnectorIds] = useState<Set<string>>(new Set());
  const [connectorSourceId, setConnectorSourceId] = useState<string | null>(null);
  const [selectionRect, setSelectionRect] = useState<{
    start: Position;
    end: Position;
  } | null>(null);
  const isSelecting = useRef(false);
  const clipboard = useRef(new ClipboardManager());
  const [copiedType, setCopiedType] = useState<string | null>(null);
  const pasteOffset = useRef(24);

  const elements = diagram?.elements ?? [];
  const connectors = diagram?.connectors ?? [];
  const messageRowById = React.useMemo(() => messageRows(connectors), [connectors]);
  const gridSize = 40;
  const gridLines = React.useMemo(() => {
    const lines: { points: number[]; major: boolean }[] = [];
    const worldLeft = -viewport.x / viewport.zoom;
    const worldTop = -viewport.y / viewport.zoom;
    const worldRight = worldLeft + width / viewport.zoom;
    const worldBottom = worldTop + height / viewport.zoom;
    const startX = Math.floor(worldLeft / gridSize) * gridSize;
    const endX = Math.ceil(worldRight / gridSize) * gridSize;
    const startY = Math.floor(worldTop / gridSize) * gridSize;
    const endY = Math.ceil(worldBottom / gridSize) * gridSize;

    for (let x = startX; x <= endX; x += gridSize) {
      lines.push({ points: [x, worldTop, x, worldBottom], major: x % (gridSize * 4) === 0 });
    }
    for (let y = startY; y <= endY; y += gridSize) {
      lines.push({ points: [worldLeft, y, worldRight, y], major: y % (gridSize * 4) === 0 });
    }
    return lines;
  }, [height, viewport.x, viewport.y, viewport.zoom, width]);

  // Notify parent of selection changes
  useEffect(() => {
    onSelectionChange?.(Array.from(selectedElementIds), Array.from(selectedConnectorIds));
  }, [selectedElementIds, selectedConnectorIds, onSelectionChange]);

  // Sync viewport from diagram store
  useEffect(() => {
    if (diagram?.viewport) {
      setViewport(diagram.viewport);
    }
    setConnectorSourceId(null);
    clearSelection();
  }, [diagram?.id]);

  useEffect(() => {
    if (activeTool?.kind !== 'connector') {
      setConnectorSourceId(null);
    }
  }, [activeTool]);

  // --- Selection ---

  const handleElementSelect = useCallback(
    (elementId: string, shiftKey: boolean) => {
      if (activeTool?.kind === 'connector' && diagram) {
        // Source, then target: only a pair the rules accept creates exactly one connection (A05.12).
        const step = connectorToolClick(diagram, activeTool, connectorSourceId, elementId);
        if (step.kind === 'source') {
          setConnectorSourceId(step.sourceId);
          setSelectedElementIds(new Set([step.sourceId]));
          setSelectedConnectorIds(new Set());
        } else if (step.kind === 'refuse') {
          setConnectorSourceId(step.sourceId);
          onNotice?.(step.message);
        } else {
          setConnectorSourceId(null);
          if (onCanvasChange?.({ type: 'connector-add', connector: step.connector }) !== false) {
            setSelectedElementIds(new Set());
            setSelectedConnectorIds(new Set([step.connector.id]));
          }
        }
        return;
      }

      setSelectedConnectorIds(new Set());
      setSelectedElementIds((prev) => {
        const next = new Set(shiftKey ? prev : []);
        if (next.has(elementId) && shiftKey) {
          next.delete(elementId);
        } else {
          next.add(elementId);
        }
        return next;
      });
    },
    [activeTool, connectorSourceId, diagram, onCanvasChange, onNotice],
  );

  const handleConnectorSelect = useCallback(
    (connectorId: string, shiftKey: boolean) => {
      setSelectedElementIds(new Set());
      setSelectedConnectorIds((prev) => {
        const next = new Set(shiftKey ? prev : []);
        if (next.has(connectorId) && shiftKey) {
          next.delete(connectorId);
        } else {
          next.add(connectorId);
        }
        return next;
      });
    },
    [],
  );

  const clearSelection = useCallback(() => {
    setSelectedElementIds(new Set());
    setSelectedConnectorIds(new Set());
  }, []);

  const restoredToken = useRef(restoreSelection?.token);
  useEffect(() => {
    if (!restoreSelection || restoreSelection.token === restoredToken.current) return;
    restoredToken.current = restoreSelection.token;
    setSelectedElementIds(new Set(restoreSelection.ids));
    setSelectedConnectorIds(new Set(restoreSelection.connectorIds ?? []));
  }, [restoreSelection]);

  // Selection belongs to one diagram: never carry it over to another (A04.11).
  const diagramId = diagram?.id;
  useEffect(() => { clearSelection(); setConnectorSourceId(null); }, [diagramId, clearSelection]);

  /** Deletes elements and connections as one step; a container's contents are listed and confirmed first (A05.10). */
  const deleteItems = useCallback((elementIds: string[], connectorIds: string[]): boolean => {
    if (diagram) {
      const question = deletionPrompt(diagram, elementIds);
      if (question && !(confirmDelete ?? ((text: string) => window.confirm(text)))(question)) return false;
    }
    const changes: CanvasChange[] = [
      ...connectorIds.map((connectorId): CanvasChange => ({ type: 'connector-delete', connectorId })),
      ...elementIds.map((elementId): CanvasChange => ({ type: 'element-delete', elementId })),
    ];
    if (changes.length > 0 && onCanvasChange?.({ type: 'batch', changes }) === false) return false;
    clearSelection();
    return true;
  }, [diagram, confirmDelete, onCanvasChange, clearSelection]);

  /**
   * Copy takes the selection with everything it owns and the connections among them (A05.11).
   * Cut fills the clipboard only once the originals are gone: a canceled or refused delete keeps both.
   */
  const copySelection = useCallback((cut = false) => {
    if (readOnly || !diagram) return;
    const ids = [...selectedElementIds];
    if (cut) {
      if (!cutToClipboard(clipboard.current, diagram, ids, (chosen) => deleteItems(chosen, []))) return;
    } else {
      const content = collectClipboardContent(diagram, ids);
      if (!content) return;
      clipboard.current.store(content);
    }
    setCopiedType(diagram.type);
    pasteOffset.current = 24;
  }, [readOnly, diagram, selectedElementIds, deleteItems]);

  /** Pastes fresh copies as one undo step; content from another diagram kind is refused (A05.11). */
  const pasteSelection = useCallback(() => {
    if (readOnly || !diagram) return;
    const plan = clipboard.current.pasteInto(diagram, {
      x: Math.round(-viewport.x / viewport.zoom + pasteOffset.current),
      y: Math.round(-viewport.y / viewport.zoom + pasteOffset.current),
    });
    if (!plan.ok) {
      if (plan.reason === 'diagram-type') onNotice?.(plan.message);
      return;
    }
    if (onCanvasChange?.(plan.change) === false) return;
    pasteOffset.current += 24;
    setSelectedElementIds(new Set(plan.elementIds));
    setSelectedConnectorIds(new Set());
  }, [readOnly, diagram, viewport, onCanvasChange, onNotice]);

  const isTypingTarget = (target: EventTarget | null): boolean => {
    if (!(target instanceof HTMLElement)) return false;
    return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return;
      if (event.key === 'Escape' && activeTool) {
        // First Escape drops a connection in progress, the next one puts the tool down.
        event.preventDefault();
        if (connectorSourceId) setConnectorSourceId(null);
        else onToolCancel?.();
        return;
      }
      if (readOnly) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey) {
        const key = event.key.toLowerCase();
        if ((key === 'c' || key === 'x') && selectedElementIds.size) {
          event.preventDefault(); copySelection(key === 'x'); return;
        }
        if (key === 'v' && clipboard.current.hasContent()) {
          event.preventDefault(); pasteSelection(); return;
        }
      }
      if ((event.key !== 'Delete' && event.key !== 'Backspace') || isTypingTarget(event.target)) {
        return;
      }

      if (selectedElementIds.size === 0 && selectedConnectorIds.size === 0) return;

      event.preventDefault();
      deleteItems([...selectedElementIds], [...selectedConnectorIds]);
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [deleteItems, readOnly, selectedConnectorIds, selectedElementIds, copySelection, pasteSelection, activeTool, connectorSourceId, onToolCancel]);

  // --- Drag selection box ---

  const handleStageMouseDown = useCallback(
    (e: any) => {
      if (readOnly) return;
      // Only start selection if clicking on the stage background
      if (e.target !== e.target.getStage()) return;
      const stage = e.target.getStage();
      const pos = stage.getPointerPosition();
      if (!pos) return;

      // Transform pointer to diagram coordinates
      const x = (pos.x - viewport.x) / viewport.zoom;
      const y = (pos.y - viewport.y) / viewport.zoom;

      if (activeTool && diagram) {
        const problem = toolProblem(diagram.type, activeTool);
        if (problem) {
          onNotice?.(problem);
          return;
        }
        if (activeTool.kind === 'element') {
          const element = createCanvasElement(diagram.type, activeTool.type, { x: Math.round(x), y: Math.round(y) }, elements);
          if (element && onCanvasChange?.({ type: 'element-add', element }) !== false) {
            setSelectedElementIds(new Set([element.id]));
            setSelectedConnectorIds(new Set());
          }
          return;
        }
        // An empty spot is no target: a connection in progress is dropped, nothing is created.
        setConnectorSourceId(null);
        return;
      }

      if (!e.evt.shiftKey) {
        clearSelection();
      }

      isSelecting.current = true;
      setSelectionRect({ start: { x, y }, end: { x, y } });
    },
    [activeTool, clearSelection, diagram, elements, onCanvasChange, onNotice, readOnly, viewport],
  );

  const handleStageMouseMove = useCallback(
    (e: any) => {
      if (!isSelecting.current) return;
      const stage = e.target.getStage();
      const pos = stage.getPointerPosition();
      if (!pos) return;

      const x = (pos.x - viewport.x) / viewport.zoom;
      const y = (pos.y - viewport.y) / viewport.zoom;

      setSelectionRect((prev) => (prev ? { ...prev, end: { x, y } } : null));
    },
    [viewport],
  );

  const handleStageMouseUp = useCallback(() => {
    if (!isSelecting.current || !selectionRect) {
      isSelecting.current = false;
      setSelectionRect(null);
      return;
    }

    isSelecting.current = false;

    const { start, end } = selectionRect;
    const minX = Math.min(start.x, end.x);
    const maxX = Math.max(start.x, end.x);
    const minY = Math.min(start.y, end.y);
    const maxY = Math.max(start.y, end.y);

    // Only select if the rect is big enough (avoid accidental clicks)
    if (maxX - minX > 5 || maxY - minY > 5) {
      const selected = new Set<string>();
      for (const el of elements) {
        const elRight = el.position.x + el.size.width;
        const elBottom = el.position.y + el.size.height;
        if (
          el.position.x < maxX &&
          elRight > minX &&
          el.position.y < maxY &&
          elBottom > minY
        ) {
          selected.add(el.id);
        }
      }
      setSelectedElementIds(selected);
      setSelectedConnectorIds(new Set());
    }

    setSelectionRect(null);
  }, [selectionRect, elements]);

  // --- Element actions ---

  const handleElementDragEnd = useCallback(
    (elementId: string, position: Position) => {
      const change: CanvasChange = { type: 'element-move', elementId, position };
      onCanvasChange?.(change);

      // Auto-recalculate connector paths is implicit since connectors
      // reference element positions from the store
    },
    [onCanvasChange],
  );

  const handleElementResize = useCallback(
    (elementId: string, size: Size, position: Position) => {
      onCanvasChange?.({ type: 'element-resize', elementId, size });
    },
    [onCanvasChange],
  );

  const handleElementDoubleClick = useCallback(
    (elementId: string) => {
      onElementDoubleClick?.(elementId);
    },
    [onElementDoubleClick],
  );

  // --- Connector waypoint drag ---

  const handleWaypointDragEnd = useCallback(
    (connectorId: string, waypoints: Position[]) => {
      onCanvasChange?.({ type: 'connector-waypoint', connectorId, waypoints });
    },
    [onCanvasChange],
  );

  // --- Fit all ---

  const handleFitAll = useCallback(() => {
    fitAll(elements, connectors, width, height);
  }, [fitAll, elements, connectors, width, height]);

  // --- Alignment helpers ---

  const alignElements = useCallback(
    (alignment: 'left' | 'center-h' | 'right' | 'top' | 'center-v' | 'bottom') => {
      const selected = withoutSelectedOwners(elements, elements.filter((el) => selectedElementIds.has(el.id)));
      if (selected.length < 2) return;
      const moves: CanvasChange[] = [];

      for (const el of selected) {
        let newPos: Position | null = null;
        switch (alignment) {
          case 'left':
            newPos = { x: Math.min(...selected.map((e) => e.position.x)), y: el.position.y };
            break;
          case 'right': {
            const maxRight = Math.max(...selected.map((e) => e.position.x + e.size.width));
            newPos = { x: maxRight - el.size.width, y: el.position.y };
            break;
          }
          case 'center-h': {
            const avgX = selected.reduce((s, e) => s + e.position.x + e.size.width / 2, 0) / selected.length;
            newPos = { x: avgX - el.size.width / 2, y: el.position.y };
            break;
          }
          case 'top':
            newPos = { x: el.position.x, y: Math.min(...selected.map((e) => e.position.y)) };
            break;
          case 'bottom': {
            const maxBottom = Math.max(...selected.map((e) => e.position.y + e.size.height));
            newPos = { x: el.position.x, y: maxBottom - el.size.height };
            break;
          }
          case 'center-v': {
            const avgY = selected.reduce((s, e) => s + e.position.y + e.size.height / 2, 0) / selected.length;
            newPos = { x: el.position.x, y: avgY - el.size.height / 2 };
            break;
          }
        }
        if (newPos && (newPos.x !== el.position.x || newPos.y !== el.position.y)) {
          moves.push({ type: 'element-move', elementId: el.id, position: newPos });
        }
      }
      // One gesture, one undo step.
      if (moves.length === 1) onCanvasChange?.(moves[0]);
      else if (moves.length > 1) onCanvasChange?.({ type: 'batch', changes: moves });
    },
    [elements, selectedElementIds, onCanvasChange],
  );

  const distributeElements = useCallback(
    (direction: 'horizontal' | 'vertical') => {
      const selected = withoutSelectedOwners(elements, elements.filter((el) => selectedElementIds.has(el.id)));
      if (selected.length < 3) return;
      const moves: CanvasChange[] = [];

      const sorted = [...selected].sort((a, b) =>
        direction === 'horizontal' ? a.position.x - b.position.x : a.position.y - b.position.y,
      );

      const first = sorted[0];
      const last = sorted[sorted.length - 1];

      if (direction === 'horizontal') {
        const totalSpace = last.position.x + last.size.width - first.position.x;
        const totalElementWidth = sorted.reduce((s, e) => s + e.size.width, 0);
        const gap = (totalSpace - totalElementWidth) / (sorted.length - 1);
        let currentX = first.position.x;
        for (const el of sorted) {
          if (el.position.x !== currentX) {
            moves.push({ type: 'element-move', elementId: el.id, position: { x: currentX, y: el.position.y } });
          }
          currentX += el.size.width + gap;
        }
      } else {
        const totalSpace = last.position.y + last.size.height - first.position.y;
        const totalElementHeight = sorted.reduce((s, e) => s + e.size.height, 0);
        const gap = (totalSpace - totalElementHeight) / (sorted.length - 1);
        let currentY = first.position.y;
        for (const el of sorted) {
          if (el.position.y !== currentY) {
            moves.push({ type: 'element-move', elementId: el.id, position: { x: el.position.x, y: currentY } });
          }
          currentY += el.size.height + gap;
        }
      }
      // One gesture, one undo step.
      if (moves.length === 1) onCanvasChange?.(moves[0]);
      else if (moves.length > 1) onCanvasChange?.({ type: 'batch', changes: moves });
    },
    [elements, selectedElementIds, onCanvasChange],
  );

  // --- Selection rect rendering ---
  const selectionRectCoords = selectionRect
    ? {
        x: Math.min(selectionRect.start.x, selectionRect.end.x),
        y: Math.min(selectionRect.start.y, selectionRect.end.y),
        width: Math.abs(selectionRect.end.x - selectionRect.start.x),
        height: Math.abs(selectionRect.end.y - selectionRect.start.y),
      }
    : null;

  return (
    <div className="canvas-shell" style={{ width, height }}>
      <Stage
        ref={stageRef}
        width={width}
        height={height}
        scaleX={viewport.zoom}
        scaleY={viewport.zoom}
        x={viewport.x}
        y={viewport.y}
        draggable={!activeTool}
        onWheel={handleWheel}
        onDragEnd={handleDragEnd}
        onMouseDown={handleStageMouseDown}
        onMouseMove={handleStageMouseMove}
        onMouseUp={handleStageMouseUp}
      >
        <Layer listening={false}>
          <Rect
            x={-viewport.x / viewport.zoom}
            y={-viewport.y / viewport.zoom}
            width={width / viewport.zoom}
            height={height / viewport.zoom}
            fill="#f8fafc"
          />
          {gridLines.map((line, index) => (
            <Line
              key={index}
              points={line.points}
              stroke={line.major ? '#dbe4ef' : '#edf2f7'}
              strokeWidth={line.major ? 1 : 0.7}
            />
          ))}
        </Layer>
        <Layer listening={!readOnly}>
          {/* Connectors rendered below elements */}
          {connectors.map((conn) => (
            <ConnectorRenderer
              key={conn.id}
              connector={conn}
              sequenceIndex={diagram?.type === 'sequence' ? messageRowById.get(conn.id) : undefined}
              elements={elements}
              isSelected={selectedConnectorIds.has(conn.id)}
              onSelect={handleConnectorSelect}
              onWaypointDragEnd={handleWaypointDragEnd}
            />
          ))}

          {/* Elements */}
          {elements.map((el) => (
            <ElementRenderer
              key={el.id}
              element={el}
              isSelected={selectedElementIds.has(el.id)}
              onSelect={handleElementSelect}
              onDragEnd={handleElementDragEnd}
              onResize={handleElementResize}
              onDoubleClick={handleElementDoubleClick}
            />
          ))}

          {/* Selection rectangle */}
          {selectionRectCoords && (
            <Rect
              x={selectionRectCoords.x}
              y={selectionRectCoords.y}
              width={selectionRectCoords.width}
              height={selectionRectCoords.height}
              fill="rgba(25, 118, 210, 0.1)"
              stroke="#1976D2"
              strokeWidth={1}
              dash={[4, 4]}
            />
          )}
        </Layer>
      </Stage>

      {activeTool?.kind === 'connector' && (
        <div className="canvas-hint">
          {connectorSourceId ? 'Choose the target element to finish the connector, or press Escape to start over.' : 'Choose a source element to start the connector. Escape puts the tool down.'}
        </div>
      )}

      {/* Fit-all button */}
      <div className="canvas-controls">
        <button className="canvas-floating-button" disabled={readOnly || !selectedElementIds.size} onClick={() => copySelection()} title="Copy selected shapes (Cmd/Ctrl+C)">Copy</button>
        <button className="canvas-floating-button" disabled={readOnly || !selectedElementIds.size} onClick={() => copySelection(true)} title="Cut selected shapes (Cmd/Ctrl+X)">Cut</button>
        <button className="canvas-floating-button" disabled={readOnly || copiedType !== diagram?.type} onClick={pasteSelection} title={copiedType && copiedType !== diagram?.type ? `Copied shapes belong to a ${copiedType} diagram` : 'Paste shapes (Cmd/Ctrl+V)'}>Paste</button>
        <button
          onClick={handleFitAll}
          className="canvas-floating-button"
          title="Fit all elements in view"
        >
          Fit All
        </button>
      </div>

      {/* Zoom: view only, never an edit (A05.13) */}
      <div className="zoom-badge">
        <button className="zoom-button" onClick={() => zoomBy(-1, width, height)} disabled={viewport.zoom <= MIN_ZOOM} title="Zoom out" aria-label="Zoom out">−</button>
        <button className="zoom-button" onClick={() => resetZoom(width, height)} title="Reset zoom to 100%">{Math.round(viewport.zoom * 100)}%</button>
        <button className="zoom-button" onClick={() => zoomBy(1, width, height)} disabled={viewport.zoom >= MAX_ZOOM} title="Zoom in" aria-label="Zoom in">+</button>
      </div>
    </div>
  );
};

// Re-export helpers for external use (alignment/distribution)
export type AlignmentType = 'left' | 'center-h' | 'right' | 'top' | 'center-v' | 'bottom';
export type DistributeType = 'horizontal' | 'vertical';
