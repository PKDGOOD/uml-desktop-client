import { describe, expect, it, vi } from 'vitest';
import type { CanvasChange, DiagramData } from '../types';
import { parseDSL } from '../parser/dsl';
import { SyncEngine } from './syncEngine';
import { UndoManager } from './undoManager';
import { EMPTY_SELECTION, clickSelection, inspectorTarget, marqueeSelection, pruneSelection, type CanvasSelection } from './selection';

const CLASS = `@class-diagram "C"
class A @pos(0, 0) @size(100, 50) {
}
class B @pos(200, 0) @size(100, 50) {
}
class C @pos(0, 300) @size(100, 50) {
}
A --> B : ab
B --> C : bc
`;
const STATE = `@state-diagram "S"
state Idle @pos(0, 0) @size(100, 50)
state Busy @pos(200, 0) @size(100, 50)
Idle --> Busy : go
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
  const el = (name: string) => state.diagram!.elements.find((e) => e.properties.name === name)!.id;
  const conn = (label: string) => state.diagram!.connectors.find((c) => c.label === label)!.id;
  return { engine, state, history, el, conn };
}

const sel = (elements: string[], connectors: string[] = []): CanvasSelection => ({ elements: new Set(elements), connectors: new Set(connectors) });
const ids = (s: CanvasSelection) => ({ elements: [...s.elements].sort(), connectors: [...s.connectors].sort() });

describe('A05.14 consistent selection', () => {
  it('selects one object on click and toggles with an additive click across kinds', () => {
    const { state, el, conn } = setup(CLASS);
    const d = state.diagram!;
    let s = clickSelection(d, EMPTY_SELECTION, { kind: 'element', id: el('A') }, false);
    expect(ids(s)).toEqual({ elements: [el('A')], connectors: [] });
    s = clickSelection(d, s, { kind: 'connector', id: conn('ab') }, true);
    expect(ids(s)).toEqual({ elements: [el('A')], connectors: [conn('ab')] });
    s = clickSelection(d, s, { kind: 'element', id: el('A') }, true);
    expect(ids(s)).toEqual({ elements: [], connectors: [conn('ab')] });
    s = clickSelection(d, s, { kind: 'element', id: el('B') }, false);
    expect(ids(s)).toEqual({ elements: [el('B')], connectors: [] });
  });

  it('ignores a click on an object the diagram no longer has', () => {
    const { state, el } = setup(CLASS);
    const s = sel([el('A')]);
    expect(ids(clickSelection(state.diagram!, s, { kind: 'element', id: 'gone' }, false))).toEqual({ elements: [el('A')], connectors: [] });
  });

  it('marquee picks touched elements and the connectors between them, adding on Shift', () => {
    const { state, el, conn } = setup(CLASS);
    const d = state.diagram!;
    const top = marqueeSelection(d, EMPTY_SELECTION, { x: -10, y: -10 }, { x: 350, y: 60 }, false);
    expect(ids(top)).toEqual({ elements: [el('A'), el('B')].sort(), connectors: [conn('ab')] });
    const replaced = marqueeSelection(d, top, { x: -10, y: 290 }, { x: 150, y: 400 }, false);
    expect(ids(replaced)).toEqual({ elements: [el('C')], connectors: [] });
    const added = marqueeSelection(d, top, { x: -10, y: 290 }, { x: 150, y: 400 }, true);
    expect(ids(added)).toEqual({ elements: [el('A'), el('B'), el('C')].sort(), connectors: [conn('ab'), conn('bc')].sort() });
  });

  it('drops objects that undo or a text edit removed, keeping the same object when nothing changed', () => {
    const { engine, state, history, el, conn } = setup(CLASS);
    const s = sel([el('A'), el('C')], [conn('bc')]);
    expect(pruneSelection(state.diagram!, s)).toBe(s);
    expect(engine.applyCanvasChange({ type: 'element-delete', elementId: el('C') }).ok).toBe(true);
    expect(ids(pruneSelection(state.diagram!, s))).toEqual({ elements: [el('A')], connectors: [] });
    history.undo();
    expect(pruneSelection(null, s)).toBe(EMPTY_SELECTION);
  });

  it('shows the inspector only for exactly one selected object', () => {
    expect(inspectorTarget(sel(['a']))).toEqual({ kind: 'element', id: 'a' });
    expect(inspectorTarget(sel([], ['c']))).toEqual({ kind: 'connector', id: 'c' });
    expect(inspectorTarget(sel(['a'], ['c']))).toBeNull();
    expect(inspectorTarget(sel(['a', 'b']))).toBeNull();
    expect(inspectorTarget(EMPTY_SELECTION)).toBeNull();
  });

  it('refuses commands naming objects of another diagram, changing nothing there', () => {
    const cls = setup(CLASS);
    const st = setup(STATE);
    const text = st.state.text;
    const foreign: CanvasChange[] = [
      { type: 'element-delete', elementId: cls.el('A') },
      { type: 'element-move', elementId: cls.el('A'), position: { x: 5, y: 5 } },
      { type: 'element-update', elementId: cls.el('A'), properties: { name: 'X' } },
      { type: 'connector-delete', connectorId: cls.conn('ab') },
      { type: 'connector-update', connectorId: cls.conn('ab'), changes: { label: 'x' } },
      { type: 'connector-waypoint', connectorId: cls.conn('ab'), waypoints: [] },
      { type: 'batch', changes: [{ type: 'element-delete', elementId: st.el('Idle') }, { type: 'element-delete', elementId: cls.el('B') }] },
    ];
    for (const change of foreign) {
      const result = st.engine.applyCanvasChange(change);
      expect(result.ok, change.type).toBe(false);
      if (!result.ok) expect(result.reason).toBe('rules');
    }
    expect(st.state.text).toBe(text);
    expect(st.history.canUndo()).toBe(false);
  });

  it('still deletes a container and its contents when both are selected', () => {
    const src = `@state-diagram "S"\ncomposite-state Box @pos(0, 0) @size(300, 200) {\n  state In @pos(20, 40) @size(100, 50)\n}\nstate Out @pos(400, 0) @size(100, 50)\nIn --> Out : leave\n`;
    const { engine, state, el, conn } = setup(src);
    const result = engine.applyCanvasChange({ type: 'batch', changes: [
      { type: 'connector-delete', connectorId: conn('leave') },
      { type: 'element-delete', elementId: el('Box') },
      { type: 'element-delete', elementId: el('In') },
    ] });
    expect(result.ok).toBe(true);
    expect(state.diagram!.elements.map((e) => e.properties.name)).toEqual(['Out']);
  });
});
