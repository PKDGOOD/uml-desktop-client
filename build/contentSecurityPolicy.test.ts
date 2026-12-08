import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy, CSP_DIRECTIVES, cspMetaTag } from './contentSecurityPolicy';

describe('content security policy (A09.02)', () => {
  const policy = contentSecurityPolicy();

  it('denies by default and allows scripts and workers only from the app files', () => {
    expect(policy.startsWith("default-src 'none'; ")).toBe(true);
    expect(CSP_DIRECTIVES['script-src']).toEqual(["'self'"]);
    expect(CSP_DIRECTIVES['worker-src']).toEqual(["'self'"]);
  });

  it('grants no eval, inline script or network exemption', () => {
    expect(policy).not.toMatch(/unsafe-eval|wasm-unsafe-eval|unsafe-hashes|strict-dynamic/);
    expect(policy).not.toMatch(/https?:|wss?:|\*|file:/);
    for (const name of ['connect-src', 'frame-src', 'object-src', 'media-src', 'base-uri', 'form-action']) {
      expect(CSP_DIRECTIVES[name], name).toEqual(["'none'"]);
    }
    expect(CSP_DIRECTIVES['script-src']).not.toContain("'unsafe-inline'");
  });

  it('is written first into the head of the built page only', () => {
    const plugin = cspMetaTag();
    expect(plugin.apply).toBe('build');
    const hook = plugin.transformIndexHtml as { order: string; handler: () => unknown };
    expect(hook.order).toBe('post');
    expect(hook.handler()).toEqual([{
      tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: policy }, injectTo: 'head-prepend',
    }]);
  });
});
