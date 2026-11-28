import type { CanvasTool, Connector, DiagramData, DiagramType } from '../types';
import { CONNECTOR_TYPES, ELEMENT_TYPES, createCanvasConnector } from './elementFactory';
import { connectorEndProblem } from './diagramRules';

/**
 * Creation tools follow the capability matrix (A05.12): a diagram offers only the
 * element and connection kinds its rules accept, and a tool from another kind is
 * refused with a reason instead of creating something the rules would reject later.
 */
export function toolProblem(diagramType: DiagramType, tool: CanvasTool): string | null {
  const offered: readonly string[] = tool.kind === 'element' ? ELEMENT_TYPES[diagramType] : CONNECTOR_TYPES[diagramType];
  if (offered.includes(tool.type)) return null;
  return `A ${diagramType} diagram has no ${tool.type.replace(/-/g, ' ')} ${tool.kind === 'element' ? 'shape' : 'connection'}.`;
}

/** What one click with a connection tool does. */
export type ConnectorToolStep =
  /** The clicked element is the source; the next click picks the target. */
  | { kind: 'source'; sourceId: string }
  /** Exactly one connection from the pending source to the clicked target. */
  | { kind: 'create'; connector: Connector }
  /** Nothing is created; the pending source (if any) stays so another target can be chosen. */
  | { kind: 'refuse'; message: string; sourceId: string | null };

/**
 * The connection tool as a two-click gesture: source, then target. An invalid target
 * (itself, a missing element, a pair the rules refuse) creates nothing and says why.
 */
export function connectorToolClick(
  diagram: DiagramData,
  tool: Extract<CanvasTool, { kind: 'connector' }>,
  pendingSourceId: string | null,
  clickedId: string,
): ConnectorToolStep {
  const unavailable = toolProblem(diagram.type, tool);
  if (unavailable) return { kind: 'refuse', message: unavailable, sourceId: null };
  const clicked = diagram.elements.find((element) => element.id === clickedId);
  if (!clicked) return { kind: 'refuse', message: 'That shape is no longer in the diagram.', sourceId: null };
  const source = pendingSourceId ? diagram.elements.find((element) => element.id === pendingSourceId) : undefined;
  if (!source) return { kind: 'source', sourceId: clicked.id };
  const problem = connectorEndProblem(diagram.type, tool.type, source, clicked);
  if (problem) {
    return { kind: 'refuse', message: `No ${tool.type.replace(/-/g, ' ')} from "${source.properties.name}" to "${clicked.properties.name}": ${problem}.`, sourceId: source.id };
  }
  const connector = createCanvasConnector(diagram.type, tool.type, source.id, clicked.id);
  return connector
    ? { kind: 'create', connector }
    : { kind: 'refuse', message: 'This connection cannot be created.', sourceId: source.id };
}
