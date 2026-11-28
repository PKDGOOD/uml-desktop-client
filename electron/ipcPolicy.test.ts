import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  appUrlMatcher, integer, IpcRefusal, oneOf, registerOperation, text,
  type CallerEvent, type CallerPolicy, type IpcRegistrar,
} from './ipcPolicy';

const indexFile = path.resolve('/app/dist/index.html');
const appUrl = pathToFileURL(indexFile).href;

function fakeIpc() {
  const handlers = new Map<string, (event: CallerEvent, ...args: unknown[]) => unknown>();
  const ipc: IpcRegistrar = { handle: (channel, listener) => { handlers.set(channel, listener); } };
  return { ipc, handlers };
}

function event(options: { id?: number; url?: string; subframe?: boolean; gone?: boolean } = {}): CallerEvent {
  const mainFrame = { url: options.url ?? appUrl, processId: 7, routingId: 1 };
  const senderFrame = options.gone ? null
    : options.subframe ? { url: options.url ?? appUrl, processId: 7, routingId: 2 }
      // A different wrapper object for the same frame is still the main frame.
      : { ...mainFrame };
  return { sender: { id: options.id ?? 1, mainFrame }, senderFrame };
}

const policy: CallerPolicy = { isAppWindow: (id) => id === 1, isAppUrl: appUrlMatcher({ indexFile }) };

function setup() {
  const { ipc, handlers } = fakeIpc();
  const run = vi.fn(async (_caller: { webContentsId: number }, name: string, format: 'svg' | 'png') => `${name}.${format}`);
  registerOperation(ipc, policy, {
    channel: 'ipc:test', args: [text({ maxBytes: 8 }), oneOf(['svg', 'png'] as const)], names: ['name', 'format'], run,
  });
  const call = (ev: CallerEvent, ...args: unknown[]) => Promise.resolve().then(() => handlers.get('ipc:test')!(ev, ...args));
  return { handlers, run, call };
}

describe('A06.01 caller check', () => {
  it('runs the operation for the app main frame with valid arguments', async () => {
    const { run, call } = setup();
    await expect(call(event(), 'order', 'svg')).resolves.toBe('order.svg');
    expect(run).toHaveBeenCalledWith({ webContentsId: 1 }, 'order', 'svg');
  });

  it.each([
    ['an unknown window', { id: 2 }],
    ['a subframe', { subframe: true }],
    ['a destroyed frame', { gone: true }],
    ['another page in an app window', { url: 'https://example.com/' }],
    ['another local file', { url: pathToFileURL(path.resolve('/tmp/evil.html')).href }],
  ])('refuses %s with no side effect', async (_label, options) => {
    const { run, call } = setup();
    await expect(call(event(options), 'order', 'svg')).rejects.toBeInstanceOf(IpcRefusal);
    expect(run).not.toHaveBeenCalled();
  });

  it('accepts the app page with a hash or query, and the dev server origin', () => {
    expect(policy.isAppUrl(`${appUrl}#/diagram`)).toBe(true);
    const dev = appUrlMatcher({ devServerUrl: 'http://localhost:5173/', indexFile });
    expect(dev('http://localhost:5173/src/main.tsx')).toBe(true);
    expect(dev('http://localhost:5174/')).toBe(false);
    expect(dev('not a url')).toBe(false);
  });
});

describe('A06.01 payload checks', () => {
  it.each([
    ['a wrong type', [42, 'svg']],
    ['an oversized string', ['123456789', 'svg']],
    ['an unexpected enum value', ['order', 'pdf']],
    ['a missing argument', ['order']],
    ['an extra argument', ['order', 'svg', '/etc/passwd']],
    ['an object posing as text', [{ toString: () => 'x' }, 'svg']],
  ])('refuses %s before the operation runs', async (_label, args) => {
    const { run, call } = setup();
    await expect(call(event(), ...args)).rejects.toBeInstanceOf(IpcRefusal);
    expect(run).not.toHaveBeenCalled();
  });

  it('measures text in UTF-8 bytes', () => {
    const check = text({ maxBytes: 6 });
    expect(check('가나', 'x')).toBe('가나');
    expect(() => check('가나다', 'x')).toThrow(IpcRefusal);
  });

  it('applies minimum length and pattern', () => {
    const check = text({ maxBytes: 100, minLength: 1, pattern: /\.uml\.json$/ });
    expect(() => check('', 'path')).toThrow(IpcRefusal);
    expect(() => check('a.txt', 'path')).toThrow(IpcRefusal);
    expect(check('a.uml.json', 'path')).toBe('a.uml.json');
  });

  it('checks whole numbers in range', () => {
    const check = integer(0, 10);
    expect(check(3, 'n')).toBe(3);
    for (const bad of [-1, 11, 1.5, Number.NaN, '3']) expect(() => check(bad, 'n')).toThrow(IpcRefusal);
  });

  it('has no handler for an unregistered operation', () => {
    const { handlers } = setup();
    expect([...handlers.keys()]).toEqual(['ipc:test']);
  });
});
