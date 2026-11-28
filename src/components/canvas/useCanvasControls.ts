// =============================================================================
// useCanvasControls - Hook for zoom, pan, and fit-all viewport controls
// =============================================================================

import { useState, useCallback, useRef } from 'react';
import type { Connector, DiagramElement, Viewport } from '../../types';
import { clampViewport, fitViewport, zoomAround, zoomStep } from '../../engine/viewport';

export interface CanvasControlsState {
  viewport: Viewport;
  stageRef: React.RefObject<any>;
  /** Handle mouse wheel zoom (25% – 400%) */
  handleWheel: (e: any) => void;
  /** Set viewport directly (kept within the zoom and pan limits) */
  setViewport: (vp: Viewport) => void;
  /** Zoom one step in or out around the canvas centre */
  zoomBy: (direction: 1 | -1, stageWidth: number, stageHeight: number) => void;
  /** Back to 100% around the canvas centre */
  resetZoom: (stageWidth: number, stageHeight: number) => void;
  /** Fit all elements and connector waypoints into view */
  fitAll: (elements: DiagramElement[], connectors: Connector[], stageWidth: number, stageHeight: number) => void;
  /** Handle stage drag end (panning) */
  handleDragEnd: (e: any) => void;
}

/**
 * The view is canvas state only (A05.13): pan, zoom and fit never send a canvas
 * change, so they neither edit the document nor enter the undo history.
 */
export function useCanvasControls(initialViewport?: Viewport): CanvasControlsState {
  const [viewport, setRawViewport] = useState<Viewport>(clampViewport(initialViewport ?? { x: 0, y: 0, zoom: 1 }));
  const stageRef = useRef<any>(null);
  const setViewport = useCallback((next: Viewport) => setRawViewport(clampViewport(next)), []);

  const handleWheel = useCallback((e: any) => {
    e.evt.preventDefault();
    const stage = e.target.getStage();
    const pointer = stage?.getPointerPosition();
    if (!pointer) return;
    setRawViewport((current) => zoomStep(current, pointer, e.evt.deltaY < 0 ? 1 : -1));
  }, []);

  const zoomBy = useCallback((direction: 1 | -1, stageWidth: number, stageHeight: number) => {
    setRawViewport((current) => zoomStep(current, { x: stageWidth / 2, y: stageHeight / 2 }, direction));
  }, []);

  const resetZoom = useCallback((stageWidth: number, stageHeight: number) => {
    setRawViewport((current) => zoomAround(current, { x: stageWidth / 2, y: stageHeight / 2 }, 1));
  }, []);

  const handleDragEnd = useCallback((e: any) => {
    const stage = e.target;
    if (stage === e.target.getStage()) {
      setRawViewport((prev) => clampViewport({ ...prev, x: stage.x(), y: stage.y() }));
    }
  }, []);

  const fitAll = useCallback(
    (elements: DiagramElement[], connectors: Connector[], stageWidth: number, stageHeight: number) => {
      setRawViewport(fitViewport(elements, connectors, stageWidth, stageHeight));
    },
    [],
  );

  return { viewport, stageRef, handleWheel, setViewport, zoomBy, resetZoom, fitAll, handleDragEnd };
}
