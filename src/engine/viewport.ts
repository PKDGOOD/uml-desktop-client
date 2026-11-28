import type { Connector, DiagramElement, Position, Viewport } from '../types';

/** Canvas zoom limits (A05.13): 25% to 400%. */
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 4;
/** One wheel notch or zoom button press. */
export const ZOOM_STEP = 0.1;
/** Coordinates the file format accepts (A01.10); the view never pans further than content can sit. */
const COORDINATE_LIMIT = 1_000_000;
const FIT_PADDING = 40;

const DEFAULT_VIEWPORT: Viewport = { x: 0, y: 0, zoom: 1 };

/** A zoom within the limits, rounded to whole percent so repeated steps do not drift. */
export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(zoom * 100) / 100));
}

/** A finite view whose pan cannot leave the area content can occupy. */
export function clampViewport(viewport: Viewport): Viewport {
  const zoom = clampZoom(viewport.zoom);
  const reach = (COORDINATE_LIMIT + 100_000) * zoom;
  const pan = (value: number) => (Number.isFinite(value) ? Math.min(reach, Math.max(-reach, value)) : 0);
  return { x: pan(viewport.x), y: pan(viewport.y), zoom };
}

/** Zoom to `zoom` keeping the diagram point under `anchor` (screen pixels) in place. */
export function zoomAround(viewport: Viewport, anchor: Position, zoom: number): Viewport {
  const next = clampZoom(zoom);
  const world = { x: (anchor.x - viewport.x) / viewport.zoom, y: (anchor.y - viewport.y) / viewport.zoom };
  return clampViewport({ x: anchor.x - world.x * next, y: anchor.y - world.y * next, zoom: next });
}

/** One zoom step in (`+1`) or out (`-1`) around `anchor`. */
export function zoomStep(viewport: Viewport, anchor: Position, direction: 1 | -1): Viewport {
  return zoomAround(viewport, anchor, viewport.zoom + direction * ZOOM_STEP);
}

/** The bounds of everything drawn: every element and every connector waypoint. Null when empty. */
export function contentBounds(elements: readonly DiagramElement[], connectors: readonly Connector[] = []): { minX: number; minY: number; maxX: number; maxY: number } | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const take = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  };
  for (const element of elements) {
    take(element.position.x, element.position.y);
    take(element.position.x + element.size.width, element.position.y + element.size.height);
  }
  for (const connector of connectors) for (const point of connector.waypoints ?? []) take(point.x, point.y);
  return minX === Infinity ? null : { minX, minY, maxX, maxY };
}

/**
 * A view that shows all content centered with padding, at the largest zoom within
 * the limits. An empty diagram gets the default view. Below 25% some content may
 * stay outside a very small canvas; the zoom never leaves the limits.
 */
export function fitViewport(elements: readonly DiagramElement[], connectors: readonly Connector[], stageWidth: number, stageHeight: number): Viewport {
  const bounds = contentBounds(elements, connectors);
  if (!bounds || stageWidth <= 0 || stageHeight <= 0) return { ...DEFAULT_VIEWPORT };
  const width = Math.max(bounds.maxX - bounds.minX, 1);
  const height = Math.max(bounds.maxY - bounds.minY, 1);
  const room = (size: number) => Math.max(size - FIT_PADDING * 2, 1);
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.floor(Math.min(room(stageWidth) / width, room(stageHeight) / height) * 100) / 100));
  return clampViewport({
    x: (stageWidth - width * zoom) / 2 - bounds.minX * zoom,
    y: (stageHeight - height * zoom) / 2 - bounds.minY * zoom,
    zoom,
  });
}
