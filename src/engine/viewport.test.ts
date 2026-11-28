import { describe, expect, it, vi } from 'vitest';
import type { Connector, DiagramData, DiagramElement } from '../types';
import { parseDSL } from '../parser/dsl';
import { SyncEngine } from './syncEngine';
import { UndoManager } from './undoManager';
import { MAX_ZOOM, MIN_ZOOM, clampViewport, clampZoom, contentBounds, fitViewport, zoomAround, zoomStep } from './viewport';

const el = (id: string, x: number, y: number, width = 100, height = 50): DiagramElement => ({
  id, type: 'class', position: { x, y }, size: { width, height }, properties: { name: id },
});

/** Where a diagram point lands on screen. */
const screen = (v: { x: number; y: number; zoom: number }, x: number, y: number) => ({ x: x * v.zoom + v.x, y: y * v.zoom + v.y });

describe('A05.13 bounded pan, zoom and fit', () => {
  it('clamps zoom to 25%–400% without drift', () => {
    expect(clampZoom(0.01)).toBe(MIN_ZOOM);
    expect(clampZoom(99)).toBe(MAX_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(1);
    let v = { x: 0, y: 0, zoom: 1 };
    for (let i = 0; i < 100; i++) v = zoomStep(v, { x: 0, y: 0 }, 1);
    expect(v.zoom).toBe(4);
    for (let i = 0; i < 100; i++) v = zoomStep(v, { x: 0, y: 0 }, -1);
    expect(v.zoom).toBe(0.25);
    v = zoomStep(zoomStep(zoomStep({ x: 0, y: 0, zoom: 1 }, { x: 0, y: 0 }, -1), { x: 0, y: 0 }, -1), { x: 0, y: 0 }, -1);
    expect(v.zoom).toBe(0.7);
  });

  it('keeps the point under the pointer in place while zooming', () => {
    const before = { x: 30, y: -20, zoom: 1.5 };
    const after = zoomAround(before, { x: 400, y: 300 }, 2);
    const world = { x: (400 - before.x) / before.zoom, y: (300 - before.y) / before.zoom };
    const back = screen(after, world.x, world.y);
    expect(back.x).toBeCloseTo(400);
    expect(back.y).toBeCloseTo(300);
  });

  it('keeps panning finite and within reach of content', () => {
    expect(clampViewport({ x: Infinity, y: Number.NaN, zoom: 1 })).toEqual({ x: 0, y: 0, zoom: 1 });
    const far = clampViewport({ x: 1e12, y: -1e12, zoom: 1 });
    expect(Math.abs(far.x)).toBeLessThanOrEqual(1_100_000);
    expect(Math.abs(far.y)).toBeLessThanOrEqual(1_100_000);
  });

  it('fits every element and connector waypoint inside the canvas', () => {
    const elements = [el('a', -500, 200), el('b', 900, 1200, 300, 200)];
    const connectors: Connector[] = [{ id: 'c', type: 'association', sourceId: 'a', targetId: 'b', properties: {}, waypoints: [{ x: 1600, y: -300 }] }];
    const v = fitViewport(elements, connectors, 1000, 700);
    expect(v.zoom).toBeGreaterThanOrEqual(MIN_ZOOM);
    const b = contentBounds(elements, connectors)!;
    expect(b).toEqual({ minX: -500, minY: -300, maxX: 1600, maxY: 1400 });
    for (const [x, y] of [[b.minX, b.minY], [b.maxX, b.maxY]]) {
      const p = screen(v, x, y);
      expect(p.x).toBeGreaterThanOrEqual(0); expect(p.x).toBeLessThanOrEqual(1000);
      expect(p.y).toBeGreaterThanOrEqual(0); expect(p.y).toBeLessThanOrEqual(700);
    }
  });

  it('fits one small or far-away element instead of resetting the view', () => {
    const v = fitViewport([el('a', 50_000, 50_000, 10, 10)], [], 800, 600);
    expect(v.zoom).toBe(MAX_ZOOM);
    const centre = screen(v, 50_005, 50_005);
    expect(centre.x).toBeCloseTo(400);
    expect(centre.y).toBeCloseTo(300);
    expect(fitViewport([], [], 800, 600)).toEqual({ x: 0, y: 0, zoom: 1 });
    expect(fitViewport([el('a', 0, 0)], [], 0, 0)).toEqual({ x: 0, y: 0, zoom: 1 });
  });

  it('changes neither the document nor the undo order', () => {
    const src = `@class-diagram "C"\nclass A @pos(0, 0) @size(100, 50) {\n}\nclass B @pos(300, 0) @size(100, 50) {\n}\n`;
    const state = { diagram: null as DiagramData | null, text: src };
    const history = new UndoManager();
    const engine = new SyncEngine({
      onDiagramUpdate: (d) => { state.diagram = d; }, onTextUpdate: (t) => { state.text = t; },
      onErrors: vi.fn(), undoManager: history, debounceMs: 0,
    });
    const parsed = parseDSL(src);
    if (!parsed.success) throw new Error('fixture');
    engine.setDiagram(parsed.diagram, src);
    const a = engine.getDiagram()!.elements[0];
    expect(engine.applyCanvasChange({ type: 'element-move', elementId: a.id, position: { x: 40, y: 40 } }).ok).toBe(true);
    const text = state.text;
    const frozen = structuredClone(engine.getDiagram()!);
    Object.freeze(frozen.elements); frozen.elements.forEach((e) => Object.freeze(e.position));

    // Navigation between edits: fit, zoom and pan read the diagram but never write it.
    let v = fitViewport(frozen.elements, frozen.connectors, 800, 600);
    v = zoomStep(v, { x: 10, y: 10 }, 1);
    v = clampViewport({ ...v, x: v.x - 200 });
    expect(state.text).toBe(text);
    expect(engine.getDiagram()).toEqual(frozen);

    history.undo();
    expect(engine.getDiagram()!.elements[0].position).toEqual({ x: 0, y: 0 });
    expect(history.canUndo()).toBe(false);
    history.redo();
    expect(state.text).toBe(text);
  });
});
