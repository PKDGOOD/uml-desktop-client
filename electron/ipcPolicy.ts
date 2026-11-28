import { pathToFileURL } from 'node:url';

// =============================================================================
// Privileged IPC boundary (A06.01)
//
// Every renderer → main operation goes through `registerOperation`. Before the
// handler runs, the caller must be the main frame of a window this app created,
// showing the app's own page, and every argument must pass its declared check.
// A refusal throws before the handler is called, so it has no side effect.
// See docs/architecture.md, "Privileged IPC boundary".
// =============================================================================

/** The subset of an Electron frame the caller check reads. */
export interface CallerFrame {
  url: string;
  processId: number;
  routingId: number;
}

/** The subset of an `IpcMainInvokeEvent` the caller check reads. */
export interface CallerEvent {
  sender: { id: number; mainFrame: CallerFrame | null };
  senderFrame: CallerFrame | null;
}

/** The subset of `ipcMain` used to register operations (a fake in tests). */
export interface IpcRegistrar {
  handle(channel: string, listener: (event: CallerEvent, ...args: unknown[]) => unknown): void;
}

/** A refused call. The message names the reason, never file contents. */
export class IpcRefusal extends Error {
  constructor(message: string) {
    super(`Refused: ${message}`);
    this.name = 'IpcRefusal';
  }
}

export interface CallerPolicy {
  /** True for webContents ids of windows the app created and has not destroyed. */
  isAppWindow(webContentsId: number): boolean;
  /** True for the URL of the app's own page. */
  isAppUrl(url: string): boolean;
}

/** Accepts only the app's own entry page: the dev server origin, or the packaged index.html. */
export function appUrlMatcher(entry: { devServerUrl?: string; indexFile: string }): (url: string) => boolean {
  if (entry.devServerUrl) {
    const origin = new URL(entry.devServerUrl).origin;
    return (url) => {
      try { return new URL(url).origin === origin; } catch { return false; }
    };
  }
  const expected = pathToFileURL(entry.indexFile).href;
  return (url) => {
    try {
      const parsed = new URL(url);
      parsed.hash = '';
      parsed.search = '';
      return parsed.href === expected;
    } catch { return false; }
  };
}

/** Throws unless the call comes from the main frame of an app window showing the app page. */
export function checkCaller(event: CallerEvent, policy: CallerPolicy): void {
  const frame = event.senderFrame;
  if (!frame) throw new IpcRefusal('the calling frame is gone');
  if (!policy.isAppWindow(event.sender.id)) throw new IpcRefusal('the caller is not an app window');
  // Compare frame identities, not wrapper objects.
  const main = event.sender.mainFrame;
  if (!main || frame.processId !== main.processId || frame.routingId !== main.routingId) {
    throw new IpcRefusal('the caller is not the main frame');
  }
  if (!policy.isAppUrl(frame.url)) throw new IpcRefusal('the caller is not the app page');
}

// -----------------------------------------------------------------------------
// Payload checks
// -----------------------------------------------------------------------------

/** Validates one argument; throws `IpcRefusal` or returns the typed value. */
export type Check<T> = (value: unknown, name: string) => T;

const utf8 = new TextEncoder();

/** A string of at most `maxBytes` UTF-8 bytes (and optionally a minimum length and pattern). */
export function text(options: { maxBytes: number; minLength?: number; pattern?: RegExp }): Check<string> {
  return (value, name) => {
    if (typeof value !== 'string') throw new IpcRefusal(`${name} must be text`);
    // A UTF-16 code unit is at most 3 UTF-8 bytes: skip encoding when it cannot exceed the limit.
    if (value.length > options.maxBytes
      || (value.length * 3 > options.maxBytes && utf8.encode(value).length > options.maxBytes)) {
      throw new IpcRefusal(`${name} is larger than ${options.maxBytes} bytes`);
    }
    if (value.length < (options.minLength ?? 0)) throw new IpcRefusal(`${name} is too short`);
    if (options.pattern && !options.pattern.test(value)) throw new IpcRefusal(`${name} has an unexpected form`);
    return value;
  };
}

/** One of a fixed set of strings. */
export function oneOf<const T extends string>(values: readonly T[]): Check<T> {
  return (value, name) => {
    if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
      throw new IpcRefusal(`${name} must be one of ${values.join(', ')}`);
    }
    return value as T;
  };
}

/** A safe integer within [min, max]. */
export function integer(min: number, max: number): Check<number> {
  return (value, name) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new IpcRefusal(`${name} must be a whole number from ${min} to ${max}`);
    }
    return value;
  };
}

export interface Operation<A extends unknown[], R> {
  channel: string;
  /** One check per argument, in order. */
  args: { [K in keyof A]: Check<A[K]> };
  /** Argument names used in refusal messages. */
  names: { [K in keyof A]: string };
  run(caller: { webContentsId: number }, ...args: A): R | Promise<R>;
}

/**
 * Registers one privileged operation. The caller and every argument are checked
 * first; an extra or missing argument is refused. Only registered channels exist,
 * so an unexpected operation has no handler.
 */
export function registerOperation<A extends unknown[], R>(
  ipc: IpcRegistrar, policy: CallerPolicy, operation: Operation<A, R>,
): void {
  ipc.handle(operation.channel, (event, ...raw) => {
    checkCaller(event, policy);
    if (raw.length !== operation.args.length) {
      throw new IpcRefusal(`${operation.channel} takes ${operation.args.length} argument(s), got ${raw.length}`);
    }
    const checks = operation.args as Check<unknown>[];
    const names = operation.names as string[];
    const parsed = checks.map((check, index) => check(raw[index], names[index])) as A;
    return operation.run({ webContentsId: event.sender.id }, ...parsed);
  });
}
