import type { DiagramData, Position } from '../types';

/** What the canvas has selected: elements and connectors of one diagram (A05.14). */
export interface CanvasSelection {
  elements: ReadonlySet<string>;
  connectors: ReadonlySet<string>;
}

export const EMPTY_SELECTION: CanvasSelection = { elements: new Set(), connectors: new Set() };

/**
 * The selection limited to objects the diagram still has. Returns the same object
 * when nothing was dropped, so a caller can skip a state update.
 */
export function pruneSelection(diagram: DiagramData | null | undefined, selection: CanvasSelection): CanvasSelection {
  if (!diagram) return selection.elements.size || selection.connectors.size ? EMPTY_SELECTION : selection;
  const elementIds = new Set(diagram.elements.map((element) => element.id));
  const connectorIds = new Set(diagram.connectors.map((connector) => connector.id));
  const elements = [...selection.elements].filter((id) => elementIds.has(id));
  const connectors = [...selection.connectors].filter((id) => connectorIds.has(id));
  if (elements.length === selection.elements.size && connectors.length === selection.connectors.size) return selection;
  return { elements: new Set(elements), connectors: new Set(connectors) };
}

/**
 * A click on an element or a connector. A plain click selects only that object;
 * an additive click (Shift) toggles it and keeps everything else, elements and
 * connectors alike. Objects the diagram does not have are ignored.
 */
export function clickSelection(
  diagram: DiagramData,
  selection: CanvasSelection,
  target: { kind: 'element' | 'connector'; id: string },
  additive: boolean,
): CanvasSelection {
  const exists = target.kind === 'element'
    ? diagram.elements.some((element) => element.id === target.id)
    : diagram.connectors.some((connector) => connector.id === target.id);
  if (!exists) return pruneSelection(diagram, selection);
  if (!additive) {
    return target.kind === 'element'
      ? { elements: new Set([target.id]), connectors: new Set() }
      : { elements: new Set(), connectors: new Set([target.id]) };
  }
  const base = pruneSelection(diagram, selection);
  const elements = new Set(base.elements);
  const connectors = new Set(base.connectors);
  const set = target.kind === 'element' ? elements : connectors;
  if (set.has(target.id)) set.delete(target.id);
  else set.add(target.id);
  return { elements, connectors };
}

/**
 * Marquee selection over diagram coordinates: every element the rectangle touches,
 * and every connector whose both ends are then selected. Additive (Shift) adds to
 * the current selection instead of replacing it.
 */
export function marqueeSelection(
  diagram: DiagramData,
  selection: CanvasSelection,
  start: Position,
  end: Position,
  additive: boolean,
): CanvasSelection {
  const minX = Math.min(start.x, end.x);
  const maxX = Math.max(start.x, end.x);
  const minY = Math.min(start.y, end.y);
  const maxY = Math.max(start.y, end.y);
  const base = additive ? pruneSelection(diagram, selection) : EMPTY_SELECTION;
  const elements = new Set(base.elements);
  for (const element of diagram.elements) {
    if (element.position.x < maxX && element.position.x + element.size.width > minX
      && element.position.y < maxY && element.position.y + element.size.height > minY) {
      elements.add(element.id);
    }
  }
  const connectors = new Set(base.connectors);
  for (const connector of diagram.connectors) {
    if (elements.has(connector.sourceId) && elements.has(connector.targetId)) connectors.add(connector.id);
  }
  return { elements, connectors };
}

/** What the inspector shows: one element, one connector, or nothing for none or several. */
export function inspectorTarget(selection: CanvasSelection): { kind: 'element' | 'connector'; id: string } | null {
  const total = selection.elements.size + selection.connectors.size;
  if (total !== 1) return null;
  const [element] = selection.elements;
  if (element) return { kind: 'element', id: element };
  const [connector] = selection.connectors;
  return { kind: 'connector', id: connector };
}
