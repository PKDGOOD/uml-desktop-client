import type { CanvasChange, Connector, DiagramData, DiagramElement, DiagramType, Position } from '../types';
import { descendantsOf } from './containment';
import { isMessage } from '../parser/dsl/messageOrder';

let idCounter = 0;

function generateId(prefix: string, taken: ReadonlySet<string>): string {
  let id: string;
  do id = `${prefix}-${Date.now().toString(36)}-${(++idCounter).toString(36)}`; while (taken.has(id));
  return id;
}

function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

/** What a copy or cut put aside: detached elements and the connections among them, from one diagram kind. */
export interface ClipboardContent {
  diagramType: DiagramType;
  elements: DiagramElement[];
  connectors: Connector[];
}

/** A paste is one batch command, or a reason it cannot happen (A05.11). */
export type PastePlan =
  | { ok: true; change: CanvasChange; elementIds: string[]; connectorIds: string[] }
  | { ok: false; reason: 'empty' | 'diagram-type'; message: string };

/**
 * Collects a selection for the clipboard (A05.11): the chosen elements, everything
 * they own, and only the connections whose both ends are collected. Returns null
 * when nothing is selected. The result is detached from the diagram.
 */
export function collectClipboardContent(diagram: DiagramData, elementIds: Iterable<string>): ClipboardContent | null {
  const wanted = new Set(elementIds);
  const ids = new Set<string>();
  for (const element of diagram.elements) {
    if (!wanted.has(element.id)) continue;
    ids.add(element.id);
    for (const below of descendantsOf(diagram, element.id)) ids.add(below.id);
  }
  if (ids.size === 0) return null;
  return deepClone({
    diagramType: diagram.type,
    // Diagram order is kept, so owners come back before what they own wherever they were declared.
    elements: diagram.elements.filter((element) => ids.has(element.id)),
    connectors: diagram.connectors.filter((connector) => ids.has(connector.sourceId) && ids.has(connector.targetId)),
  });
}

export class ClipboardManager {
  private clipboard: ClipboardContent | null = null;

  /** Keeps a detached copy; a later change to the diagram does not reach it. */
  store(content: ClipboardContent): void {
    this.clipboard = content.elements.length > 0 ? deepClone(content) : null;
  }

  /** Low-level copy of plain elements and connectors, for one diagram kind (class by default). */
  copy(elements: DiagramElement[], connectors: Connector[], diagramType: DiagramType = 'class'): void {
    this.store({ diagramType, elements, connectors });
  }

  /** True when something can be pasted; with a diagram kind, only content from that kind counts. */
  hasContent(diagramType?: DiagramType): boolean {
    return this.clipboard !== null && (diagramType === undefined || this.clipboard.diagramType === diagramType);
  }

  /** The diagram kind the content came from, or null when empty. */
  sourceType(): DiagramType | null {
    return this.clipboard?.diagramType ?? null;
  }

  /**
   * Fresh copies placed with their top-left corner at `targetPosition`: every element
   * and connector gets a new ID that `taken` does not hold, contents point at their
   * copied owner, an element whose owner was not copied lands at the top level, and
   * only connections among the copies are kept, with waypoints moved along.
   */
  paste(targetPosition: Position, taken: ReadonlySet<string> = new Set()): { elements: DiagramElement[]; connectors: Connector[] } {
    if (!this.clipboard) {
      return { elements: [], connectors: [] };
    }

    const { elements: storedElements, connectors: storedConnectors } = this.clipboard;
    const used = new Set(taken);
    const fresh = (prefix: string): string => {
      const id = generateId(prefix, used);
      used.add(id);
      return id;
    };

    const idMap = new Map<string, string>();
    for (const el of storedElements) idMap.set(el.id, fresh(el.type));

    let minX = Infinity;
    let minY = Infinity;
    for (const el of storedElements) {
      if (el.position.x < minX) minX = el.position.x;
      if (el.position.y < minY) minY = el.position.y;
    }
    const offsetX = targetPosition.x - minX;
    const offsetY = targetPosition.y - minY;

    const newElements: DiagramElement[] = storedElements.map((el) => {
      const cloned = deepClone(el);
      cloned.id = idMap.get(el.id)!;
      // A copied container's contents follow their copied owner, never the original.
      if (el.parentId !== undefined) {
        const owner = idMap.get(el.parentId);
        if (owner) cloned.parentId = owner;
        else delete cloned.parentId;
      }
      cloned.position = { x: el.position.x + offsetX, y: el.position.y + offsetY };
      return cloned;
    });

    const newConnectors: Connector[] = [];
    for (const conn of storedConnectors) {
      const newSourceId = idMap.get(conn.sourceId);
      const newTargetId = idMap.get(conn.targetId);
      if (newSourceId && newTargetId) {
        const cloned = deepClone(conn);
        cloned.id = fresh(conn.type);
        cloned.sourceId = newSourceId;
        cloned.targetId = newTargetId;
        cloned.waypoints = cloned.waypoints?.map((point) => ({ x: point.x + offsetX, y: point.y + offsetY }));
        newConnectors.push(cloned);
      }
    }

    return { elements: newElements, connectors: newConnectors };
  }

  /**
   * Plans a paste into `diagram` as one batch command (one undo step). Content from
   * another diagram kind is refused. Copies get IDs the diagram does not use, names
   * made unique with a number suffix, and pasted sequence messages follow the
   * existing ones in their copied order.
   */
  pasteInto(diagram: DiagramData, targetPosition: Position): PastePlan {
    if (!this.clipboard) return { ok: false, reason: 'empty', message: 'Nothing to paste.' };
    if (this.clipboard.diagramType !== diagram.type) {
      return {
        ok: false,
        reason: 'diagram-type',
        message: `Shapes copied from a ${this.clipboard.diagramType} diagram cannot be pasted into a ${diagram.type} diagram.`,
      };
    }
    const taken = new Set([...diagram.elements.map((e) => e.id), ...diagram.connectors.map((c) => c.id)]);
    const pasted = this.paste(targetPosition, taken);

    const names = new Set(diagram.elements.map((element) => element.properties.name));
    for (const element of pasted.elements) {
      const base = element.properties.name;
      let name = base;
      let suffix = 2;
      while (names.has(name)) name = `${base}${suffix++}`;
      element.properties.name = name;
      names.add(name);
    }

    if (diagram.type === 'sequence') {
      let next = diagram.connectors.filter(isMessage).length;
      const messages = pasted.connectors
        .filter(isMessage)
        .sort((a, b) => (a.messageOrder ?? Infinity) - (b.messageOrder ?? Infinity));
      for (const message of messages) message.messageOrder = ++next;
      // Added one by one, each message is placed by its order, so they must arrive in that order.
      pasted.connectors.sort((a, b) => (a.messageOrder ?? Infinity) - (b.messageOrder ?? Infinity));
    }

    return {
      ok: true,
      change: {
        type: 'batch',
        changes: [
          ...pasted.elements.map((element): CanvasChange => ({ type: 'element-add', element })),
          ...pasted.connectors.map((connector): CanvasChange => ({ type: 'connector-add', connector })),
        ],
      },
      elementIds: pasted.elements.map((element) => element.id),
      connectorIds: pasted.connectors.map((connector) => connector.id),
    };
  }
}

/**
 * Cuts as one transaction (A05.11): the content is collected first, and the
 * clipboard takes it only after `remove` reports that the originals were deleted.
 * A canceled confirmation or a refused delete leaves both the diagram and the
 * previous clipboard content as they were.
 */
export function cutToClipboard(
  clipboard: ClipboardManager,
  diagram: DiagramData,
  elementIds: readonly string[],
  remove: (elementIds: string[]) => boolean,
): boolean {
  const content = collectClipboardContent(diagram, elementIds);
  if (!content) return false;
  if (!remove(diagram.elements.filter((element) => elementIds.includes(element.id)).map((element) => element.id))) return false;
  clipboard.store(content);
  return true;
}
