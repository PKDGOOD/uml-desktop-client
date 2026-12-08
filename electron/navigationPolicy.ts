// =============================================================================
// Navigation and window policy (A09.03)
//
// The renderer is untrusted. No frame of any web contents may navigate away
// from the app page, no web contents may open a new window or attach a
// <webview>, and the few external pages the app links to are opened in the
// user's browser by the main process. The renderer gets no new privilege: it
// can only ask for a navigation or a window, and the main process decides.
// See docs/architecture.md, "Navigation and windows".
// =============================================================================

/** External pages the app may open in the user's browser: exact origin plus a path prefix. */
export const EXTERNAL_LINKS: readonly { origin: string; pathPrefix: string }[] = [
  { origin: 'https://github.com', pathPrefix: '/PKDGOOD/uml-desktop-client' },
];

/** Longest external URL the main process will hand to the operating system. */
export const MAX_EXTERNAL_URL_LENGTH = 2048;

/**
 * True only for an `https:` URL on an approved origin under an approved path,
 * without credentials or an explicit port. The path must equal the prefix or
 * continue it after a `/`, `?` or `#`, so `/PKDGOOD/uml-desktop-client-evil`
 * is refused. Percent-encoded slashes or dot segments do not escape the prefix
 * because the check reads the URL as parsed (dot segments already resolved).
 */
export function isAllowedExternalUrl(url: string): boolean {
  if (typeof url !== 'string' || url.length > MAX_EXTERNAL_URL_LENGTH) return false;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false;
  if (/%2f|%5c/i.test(parsed.pathname)) return false;
  return EXTERNAL_LINKS.some(({ origin, pathPrefix }) =>
    parsed.origin === origin
    && (parsed.pathname === pathPrefix || parsed.pathname.startsWith(`${pathPrefix}/`)));
}

export type NavigationDecision = 'allow' | 'external' | 'block';

/**
 * What to do when a frame asks to load `url`. Only the app page itself stays
 * in the window; an approved external link goes to the browser when the main
 * frame asked for it; everything else is refused.
 */
export function decideNavigation(url: string, isAppUrl: (url: string) => boolean, isMainFrame: boolean): NavigationDecision {
  if (isAppUrl(url)) return 'allow';
  if (isMainFrame && isAllowedExternalUrl(url)) return 'external';
  return 'block';
}

/** A short description of a refused URL for the log: scheme and host only, never paths or queries. */
export function describeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host ? `${parsed.protocol}//${parsed.host}` : parsed.protocol;
  } catch { return 'an invalid URL'; }
}

/** The subset of an Electron navigation event the guard reads. */
export interface NavigationEvent {
  url: string;
  isMainFrame: boolean;
  preventDefault(): void;
}

/** The subset of Electron's `WebContents` the guard attaches to (a fake in tests). */
export interface GuardedContents {
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
  on(event: 'will-frame-navigate' | 'will-redirect', listener: (event: NavigationEvent) => void): void;
  on(event: 'will-attach-webview', listener: (event: { preventDefault(): void }) => void): void;
}

export interface NavigationGuardOptions {
  isAppUrl(url: string): boolean;
  /** Opens an approved URL in the user's browser; called only from the main process. */
  openExternal(url: string): void;
  /** Records a refusal; receives only `describeUrl` output. */
  refused?(what: string): void;
}

/**
 * Applies the policy to one web contents. Call it for every web contents the
 * app creates (`app.on('web-contents-created')`), not only the main window, so
 * a window created later is covered too.
 */
export function guardWebContents(contents: GuardedContents, options: NavigationGuardOptions): void {
  const refused = options.refused ?? (() => {});

  // New windows: never created. An approved link opens in the browser instead.
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) options.openExternal(url);
    else refused(`new window for ${describeUrl(url)}`);
    return { action: 'deny' };
  });

  // Any frame, renderer-initiated navigation (links, location changes, forms).
  contents.on('will-frame-navigate', (event) => {
    const decision = decideNavigation(event.url, options.isAppUrl, event.isMainFrame);
    if (decision === 'allow') return;
    event.preventDefault();
    if (decision === 'external') options.openExternal(event.url);
    else refused(`navigation to ${describeUrl(event.url)}`);
  });

  // A redirect is a navigation the page did not name; it never leaves for the browser.
  contents.on('will-redirect', (event) => {
    if (options.isAppUrl(event.url)) return;
    event.preventDefault();
    refused(`redirect to ${describeUrl(event.url)}`);
  });

  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
    refused('a webview');
  });
}
