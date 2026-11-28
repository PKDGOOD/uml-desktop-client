// =============================================================================
// Toolbar - Diagram type selector + dynamic tool palette
// =============================================================================

import React from 'react';
import { CONNECTOR_TYPES, ELEMENT_TYPES } from '../../engine/elementFactory';
import type { CanvasTool, ConnectorType, DiagramType, ElementType } from '../../types';

const ELEMENT_LABELS: Partial<Record<ElementType, string>> = { usecase: 'Use Case' };

/** A readable label for a tool kind: `abstract-class` → "Abstract Class". */
export const toolLabel = (type: ElementType | ConnectorType): string =>
  ELEMENT_LABELS[type as ElementType] ?? type.split('-').map((part) => part[0].toUpperCase() + part.slice(1)).join(' ');

/**
 * Tools available per diagram type. They come from the same capability lists the
 * rules use (A05.12), so the toolbar never offers a shape the diagram would refuse.
 */
export const DIAGRAM_TOOLS: Record<DiagramType, { type: ElementType; label: string }[]> = Object.fromEntries(
  (Object.keys(ELEMENT_TYPES) as DiagramType[]).map((diagramType) => [
    diagramType,
    ELEMENT_TYPES[diagramType].map((type) => ({ type, label: toolLabel(type) })),
  ]),
) as Record<DiagramType, { type: ElementType; label: string }[]>;

const DIAGRAM_TYPE_LABELS: Record<DiagramType, string> = {
  class: 'Class Diagram',
  sequence: 'Sequence Diagram',
  usecase: 'Use Case Diagram',
  activity: 'Activity Diagram',
  state: 'State Diagram',
};

export interface ToolbarProps {
  /** Currently selected diagram type */
  diagramType: DiagramType;
  /** Called when diagram type changes */
  disabled?: boolean;
  /** Called when a tool is clicked to activate canvas creation mode */
  onToolSelect: (tool: CanvasTool) => void;
  /** Currently active tool (for highlighting) */
  activeTool?: CanvasTool | null;
}

export const Toolbar: React.FC<ToolbarProps> = ({
  diagramType,
  disabled = false,
  onToolSelect,
  activeTool = null,
}) => {
  const tools = DIAGRAM_TOOLS[diagramType] ?? [];

  return (
    <div className="toolbar">
      <span className="diagram-type-label">{DIAGRAM_TYPE_LABELS[diagramType]}</span>
      {/* Separator */}
      <div className="toolbar-separator" />

      {/* Tool palette */}
      <div className="toolbar-group">
        {tools.map((tool) => (
          <button
            disabled={disabled}
            key={tool.type}
            onClick={() => onToolSelect({ kind: 'element', type: tool.type })}
            title={tool.label}
            className={`tool-button${
              activeTool?.kind === 'element' && activeTool.type === tool.type ? ' is-active' : ''
            }`}
          >
            {tool.label}
          </button>
        ))}
      </div>

      {!disabled && (
        <>
          <div className="toolbar-separator" />
          <div className="toolbar-group">
            {CONNECTOR_TYPES[diagramType].map((type) => ({ type, label: type.replace(/-/g, ' ') })).map((tool) => (
              <button
                disabled={disabled}
                key={tool.type}
                onClick={() => onToolSelect({ kind: 'connector', type: tool.type })}
                title={tool.label}
                className={`tool-button${
                  activeTool?.kind === 'connector' && activeTool.type === tool.type ? ' is-active' : ''
                }`}
              >
                {tool.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
};
