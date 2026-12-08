// Content Security Policy for the built app page (A09.02).
//
// The packaged app loads dist/index.html from file://, where no response
// headers exist, so the policy is a <meta http-equiv> tag that Vite writes
// into the built page. The dev server page gets none: Vite's hot reload needs
// inline scripts and a websocket that the packaged app must not allow.
import type { Plugin } from 'vite';

/**
 * Directive → sources. Everything not listed falls back to `default-src 'none'`.
 * - Scripts and workers only from the app's own files: no inline script,
 *   no eval or `new Function` ('unsafe-eval'), no blob: or data: scripts.
 *   Monaco's editor worker is a bundled file (`new Worker(new URL(...))`).
 * - Styles allow inline: Monaco and the app insert <style> elements and the
 *   page carries a small inline stylesheet. Style cannot run code.
 * - Images: data: and blob: for exported PNG/SVG previews; fonts: the bundled
 *   codicon font.
 * - No network: connect-src, frame-src, object-src, media-src and form
 *   targets are all 'none'.
 */
export const CSP_DIRECTIVES: Readonly<Record<string, readonly string[]>> = {
  'default-src': ["'none'"],
  'script-src': ["'self'"],
  'worker-src': ["'self'"],
  'style-src': ["'self'", "'unsafe-inline'"],
  'img-src': ["'self'", 'data:', 'blob:'],
  'font-src': ["'self'"],
  'connect-src': ["'none'"],
  'frame-src': ["'none'"],
  'object-src': ["'none'"],
  'media-src': ["'none'"],
  'base-uri': ["'none'"],
  'form-action': ["'none'"],
};

export function contentSecurityPolicy(directives = CSP_DIRECTIVES): string {
  return Object.entries(directives).map(([name, sources]) => `${name} ${sources.join(' ')}`).join('; ');
}

/** Puts the policy first in <head> of the built page, before any script or stylesheet. */
export function cspMetaTag(): Plugin {
  return {
    name: 'uml-content-security-policy',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: () => [{
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', content: contentSecurityPolicy() },
        injectTo: 'head-prepend',
      }],
    },
  };
}
