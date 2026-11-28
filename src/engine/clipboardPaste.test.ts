import { describe, expect, it, vi } from 'vitest';
import type { CanvasChange, DiagramData } from '../types';
import { parseDSL } from '../parser/dsl';
import { SyncEngine } from './syncEngine';
import { UndoManager } from './undoManager';
import { ClipboardManager, collectClipboardContent, cutToClipboard } from './clipboardManager';

const STATE = `@state-diagram "S"
composite-state Active @pos(40, 40) @size(300, 200) {
  state Inside @pos(60, 100) @size(100, 50)
  composite-state Nested @pos(180, 100) @size(120, 80) {
    state Deep @pos(190, 130) @size(60, 30)
  }
}
state Outside @pos(400, 40) @size(100, 50)
Inside --> Deep : down
Outside --> Inside : in
`;

const SEQUENCE = `@sequence-diagram "Q"
lifeline A @pos(40, 40) @size(120, 400)
lifeline B @pos(240, 40) @size(120, 400)
A -> B : first()
A ->> B : second()
`;

function setup(src: string) {
  const state = { text: src, diagram: null as DiagramData | null };
  const history = new UndoManager();
  const engine = new SyncEngine({
    onDiagramUpdate: (d) => { state.diagram = d; }, onTextUpdate: (t) => { state.text = t; },
    onErrors: vi.fn(), undoManager: history, debounceMs: 0,
  });
  const parsed = parseDSL(src);
  if (!parsed.success) throw new Error('fixture');
  engine.setDiagram(parsed.diagram, src);
  state.diagram = engine.getDiagram();
  const find = (name: string) => state.diagram!.elements.find((e) => e.properties.name === name)!;
  const apply = (change: CanvasChange) => engine.applyCanvasChange(change).ok;
  return { engine, state, history, find, apply };
}

describe('A05.11 copy, cut and paste', () => {
  it('copies a container with everything it owns and only the connections inside', () => {
    const { state, find } = setup(STATE);
    const content = collectClipboardContent(state.diagram!, [find('Active').id])!;
    expect(content.diagramType).toBe('state');
    expect(content.elements.map((e) => e.properties.name)).toEqual(['Active', 'Inside', 'Nested', 'Deep']);
    expect(content.connectors.map((c) => c.label)).toEqual(['down']);
    expect(collectClipboardContent(state.diagram!, [])).toBeNull();
  });

  it('pastes fresh identities with remapped owners and links as one undo step', () => {
    const { state, find, apply, history } = setup(STATE);
    const clipboard = new ClipboardManager();
    clipboard.store(collectClipboardContent(state.diagram!, [find('Active').id])!);
    const before = { text: state.text, diagram: structuredClone(state.diagram!) };
    const plan = clipboard.pasteInto(state.diagram!, { x: 600, y: 300 });
    if (!plan.ok) throw new Error(plan.message);
    expect(apply(plan.change)).toBe(true);

    const d = state.diagram!;
    const oldIds = new Set(before.diagram.elements.map((e) => e.id).concat(before.diagram.connectors.map((c) => c.id)));
    expect(plan.elementIds).toHaveLength(4);
    for (const id of [...plan.elementIds, ...plan.connectorIds]) expect(oldIds.has(id)).toBe(false);
    const byName = (name: string) => d.elements.find((e) => e.properties.name === name)!;
    expect(byName('Active2').position).toEqual({ x: 600, y: 300 });
    expect(byName('Inside2').parentId).toBe(byName('Active2').id);
    expect(byName('Deep2').parentId).toBe(byName('Nested2').id);
    expect(byName('Deep2').position).toEqual({ x: 750, y: 390 });
    const link = d.connectors.find((c) => c.id === plan.connectorIds[0])!;
    expect([link.sourceId, link.targetId]).toEqual([byName('Inside2').id, byName('Deep2').id]);
    // Originals untouched; the text reads back as the same containment.
    expect(byName('Inside').parentId).toBe(find('Active').id);
    const reread = parseDSL(state.text);
    if (!reread.success) throw new Error('text');
    expect(reread.diagram.elements.find((e) => e.properties.name === 'Deep2')!.parentId)
      .toBe(reread.diagram.elements.find((e) => e.properties.name === 'Nested2')!.id);

    expect(history.canUndo()).toBe(true);
    history.undo();
    expect(history.canUndo()).toBe(false);
    expect(state.text).toBe(before.text);
    expect(state.diagram!.elements).toHaveLength(before.diagram.elements.length);
  });

  it('lands a copied child at the top level when its owner was not copied', () => {
    const { state, find, apply } = setup(STATE);
    const clipboard = new ClipboardManager();
    clipboard.store(collectClipboardContent(state.diagram!, [find('Inside').id])!);
    const plan = clipboard.pasteInto(state.diagram!, { x: 700, y: 700 });
    if (!plan.ok) throw new Error(plan.message);
    expect(apply(plan.change)).toBe(true);
    expect(state.diagram!.elements.find((e) => e.id === plan.elementIds[0])!.parentId).toBeUndefined();
  });

  it('refuses a paste into another diagram kind without changing it', () => {
    const states = setup(STATE);
    const seq = setup(SEQUENCE);
    const clipboard = new ClipboardManager();
    clipboard.store(collectClipboardContent(states.state.diagram!, [states.find('Outside').id])!);
    const plan = clipboard.pasteInto(seq.state.diagram!, { x: 0, y: 0 });
    expect(plan).toMatchObject({ ok: false, reason: 'diagram-type' });
    expect(seq.history.canUndo()).toBe(false);
    expect(new ClipboardManager().pasteInto(seq.state.diagram!, { x: 0, y: 0 })).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('appends pasted sequence messages after the existing ones in their order', () => {
    const { state, find, apply } = setup(SEQUENCE);
    const clipboard = new ClipboardManager();
    clipboard.store(collectClipboardContent(state.diagram!, [find('A').id, find('B').id])!);
    const plan = clipboard.pasteInto(state.diagram!, { x: 500, y: 40 });
    if (!plan.ok) throw new Error(plan.message);
    expect(apply(plan.change)).toBe(true);
    const orders = state.diagram!.connectors
      .map((c) => [c.label, c.messageOrder, c.id === plan.connectorIds[0] || c.id === plan.connectorIds[1]]);
    expect(orders).toEqual([['first()', 1, false], ['second()', 2, false], ['first()', 3, true], ['second()', 4, true]]);
    expect(state.text).toMatch(/A2 -> B2 : first\(\)\nA2 ->> B2 : second\(\)/);
  });

  it('keeps the display order of messages that were reordered before copying', () => {
    const { state, find, apply } = setup(SEQUENCE.replace('A ->> B : second()\n', 'A ->> B : second()\nB -> A : third()\n'));
    const third = state.diagram!.connectors.find((c) => c.label === 'third()')!;
    const second = state.diagram!.connectors.find((c) => c.label === 'second()')!;
    // Display order now runs against storage order: third, second, first.
    expect(apply({ type: 'connector-update', connectorId: third.id, changes: { messageOrder: 1 } })).toBe(true);
    expect(apply({ type: 'connector-update', connectorId: second.id, changes: { messageOrder: 2 } })).toBe(true);
    const clipboard = new ClipboardManager();
    clipboard.store(collectClipboardContent(state.diagram!, [find('A').id, find('B').id])!);
    const plan = clipboard.pasteInto(state.diagram!, { x: 500, y: 40 });
    if (!plan.ok) throw new Error(plan.message);
    expect(apply(plan.change)).toBe(true);
    const pasted = new Set(plan.connectorIds);
    const order = (copies: boolean) => state.diagram!.connectors
      .filter((c) => pasted.has(c.id) === copies)
      .sort((a, b) => a.messageOrder! - b.messageOrder!)
      .map((c) => c.label);
    expect(order(false)).toEqual(['third()', 'second()', 'first()']);
    expect(order(true)).toEqual(['third()', 'second()', 'first()']);
  });

  it('keeps the originals and the previous clipboard when a cut is canceled or refused', () => {
    const { state, find, apply } = setup(STATE);
    const clipboard = new ClipboardManager();
    clipboard.store(collectClipboardContent(state.diagram!, [find('Outside').id])!);
    const text = state.text;

    expect(cutToClipboard(clipboard, state.diagram!, [find('Active').id], () => false)).toBe(false);
    expect(state.text).toBe(text);
    const kept = clipboard.pasteInto(state.diagram!, { x: 0, y: 0 });
    expect(kept.ok && kept.elementIds).toHaveLength(1);

    const id = find('Active').id;
    expect(cutToClipboard(clipboard, state.diagram!, [id], (ids) => apply({ type: 'batch', changes: ids.map((elementId): CanvasChange => ({ type: 'element-delete', elementId })) }))).toBe(true);
    expect(state.diagram!.elements.map((e) => e.properties.name)).toEqual(['Outside']);
    const back = clipboard.pasteInto(state.diagram!, { x: 40, y: 40 });
    if (!back.ok) throw new Error(back.message);
    expect(apply(back.change)).toBe(true);
    expect(state.diagram!.elements.map((e) => e.properties.name).sort()).toEqual(['Active', 'Deep', 'Inside', 'Nested', 'Outside']);
  });

  it('refuses a paste the engine cannot accept as a whole, leaving nothing behind', () => {
    const { state, find, apply } = setup(STATE);
    const clipboard = new ClipboardManager();
    clipboard.store(collectClipboardContent(state.diagram!, [find('Active').id])!);
    const text = state.text;
    const plan = clipboard.pasteInto(state.diagram!, { x: 2_000_000, y: 0 });
    if (!plan.ok) throw new Error(plan.message);
    expect(apply(plan.change)).toBe(false);
    expect(state.text).toBe(text);
  });
});
