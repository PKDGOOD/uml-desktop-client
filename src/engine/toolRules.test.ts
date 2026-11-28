import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CanvasTool, DiagramData, DiagramType } from '../types';
import { parseDSL } from '../parser/dsl';
import { SyncEngine } from './syncEngine';
import { UndoManager } from './undoManager';
import { CONNECTOR_TYPES, ELEMENT_TYPES } from './elementFactory';
import { connectorToolClick, toolProblem } from './toolRules';
import { DIAGRAM_TOOLS, Toolbar } from '../components/toolbar/Toolbar';

const CLASS = `@class-diagram "C"
class Order @pos(0, 0) @size(200, 150) {
}
interface Payable @pos(300, 0) @size(200, 150) {
}
enum Status @pos(600, 0) @size(180, 120) {
  OPEN
}
`;

function setup(src: string) {
  const state = { diagram: null as DiagramData | null, text: src };
  const history = new UndoManager();
  const engine = new SyncEngine({
    onDiagramUpdate: (d) => { state.diagram = d; }, onTextUpdate: (t) => { state.text = t; },
    onErrors: vi.fn(), undoManager: history, debounceMs: 0,
  });
  const parsed = parseDSL(src);
  if (!parsed.success) throw new Error('fixture');
  engine.setDiagram(parsed.diagram, src);
  state.diagram = engine.getDiagram();
  const id = (name: string) => state.diagram!.elements.find((e) => e.properties.name === name)!.id;
  return { engine, state, history, id };
}

const tool = (type: Extract<CanvasTool, { kind: 'connector' }>['type']): Extract<CanvasTool, { kind: 'connector' }> => ({ kind: 'connector', type });

describe('A05.12 creation tools follow the capability matrix', () => {
  it('offers exactly the shapes and connections each diagram kind accepts', () => {
    for (const diagramType of Object.keys(ELEMENT_TYPES) as DiagramType[]) {
      expect(DIAGRAM_TOOLS[diagramType].map((t) => t.type)).toEqual(ELEMENT_TYPES[diagramType]);
      const html = renderToStaticMarkup(createElement(Toolbar, { diagramType, onToolSelect: () => {} }));
      for (const type of CONNECTOR_TYPES[diagramType]) expect(html).toContain(`title="${type.replace(/-/g, ' ')}"`);
      for (const other of ['note', 'package', 'activation', 'usage']) expect(html).not.toContain(`title="${other}"`);
    }
    expect(DIAGRAM_TOOLS.class.map((t) => t.label)).toEqual(['Class', 'Interface', 'Abstract Class', 'Enum']);
    expect(DIAGRAM_TOOLS.usecase.map((t) => t.label)).toEqual(['Actor', 'Use Case', 'System Boundary']);
  });

  it('refuses a tool from another diagram kind with a reason', () => {
    expect(toolProblem('class', { kind: 'element', type: 'class' })).toBeNull();
    expect(toolProblem('class', { kind: 'element', type: 'lifeline' })).toMatch(/class diagram has no lifeline shape/);
    expect(toolProblem('sequence', { kind: 'connector', type: 'inheritance' })).toMatch(/sequence diagram has no inheritance connection/);
    const { state, id } = setup(CLASS);
    expect(connectorToolClick(state.diagram!, tool('sync-message'), null, id('Order'))).toMatchObject({ kind: 'refuse', sourceId: null });
  });

  it('creates exactly one valid link from source to target as one undo step', () => {
    const { engine, state, history, id } = setup(CLASS);
    const first = connectorToolClick(state.diagram!, tool('realization'), null, id('Order'));
    expect(first).toEqual({ kind: 'source', sourceId: id('Order') });
    const second = connectorToolClick(state.diagram!, tool('realization'), id('Order'), id('Payable'));
    if (second.kind !== 'create') throw new Error('expected a connection');
    expect(engine.applyCanvasChange({ type: 'connector-add', connector: second.connector }).ok).toBe(true);
    expect(state.diagram!.connectors).toHaveLength(1);
    expect(state.diagram!.connectors[0]).toMatchObject({ type: 'realization', sourceId: id('Order'), targetId: id('Payable') });
    history.undo();
    expect(state.diagram!.connectors).toHaveLength(0);
  });

  it('creates nothing for an invalid target and keeps the source for another try', () => {
    const { state, id } = setup(CLASS);
    const self = connectorToolClick(state.diagram!, tool('association'), id('Order'), id('Order'));
    expect(self).toMatchObject({ kind: 'refuse', sourceId: id('Order') });
    const wrongPair = connectorToolClick(state.diagram!, tool('inheritance'), id('Order'), id('Payable'));
    expect(wrongPair.kind).toBe('refuse');
    if (wrongPair.kind === 'refuse') {
      expect(wrongPair.message).toContain('"Order" to "Payable"');
      expect(wrongPair.sourceId).toBe(id('Order'));
    }
    expect(connectorToolClick(state.diagram!, tool('association'), id('Order'), 'gone')).toMatchObject({ kind: 'refuse', sourceId: null });
    // A pending source that disappeared (undo, text edit) restarts the gesture instead of linking to nothing.
    expect(connectorToolClick(state.diagram!, tool('association'), 'gone', id('Order'))).toEqual({ kind: 'source', sourceId: id('Order') });
    expect(state.diagram!.connectors).toHaveLength(0);
  });

  it('agrees with the diagram rules on every pair', () => {
    const { engine, state } = setup(CLASS);
    for (const type of CONNECTOR_TYPES.class) {
      for (const source of state.diagram!.elements) {
        for (const target of state.diagram!.elements) {
          const step = connectorToolClick(state.diagram!, tool(type), source.id, target.id);
          const before = state.diagram!.connectors.length;
          if (step.kind === 'create') {
            expect(engine.applyCanvasChange({ type: 'connector-add', connector: step.connector }).ok, `${type} ${source.properties.name}→${target.properties.name}`).toBe(true);
            expect(state.diagram!.connectors).toHaveLength(before + 1);
            engine.applyCanvasChange({ type: 'connector-delete', connectorId: step.connector.id });
          } else {
            expect(step.kind).toBe('refuse');
          }
        }
      }
    }
  });
});
