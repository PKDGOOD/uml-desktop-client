import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { appUrlMatcher } from './ipcPolicy';
import {
  decideNavigation, describeUrl, guardWebContents, isAllowedExternalUrl, MAX_EXTERNAL_URL_LENGTH,
  type GuardedContents, type NavigationEvent,
} from './navigationPolicy';

const indexFile = path.resolve('/app/dist/index.html');
const appUrl = pathToFileURL(indexFile).href;
const isAppUrl = appUrlMatcher({ indexFile });
const repo = 'https://github.com/PKDGOOD/uml-desktop-client';

function fakeContents() {
  let openHandler: ((details: { url: string }) => { action: 'deny' }) | undefined;
  const listeners = new Map<string, (event: never) => void>();
  const contents: GuardedContents = {
    setWindowOpenHandler: (handler) => { openHandler = handler; },
    on: (event: string, listener: (event: never) => void) => { listeners.set(event, listener); },
  };
  const openExternal = vi.fn<(url: string) => void>();
  const refused = vi.fn<(what: string) => void>();
  guardWebContents(contents, { isAppUrl, openExternal, refused });
  const navigate = (event: string, url: string, isMainFrame = true) => {
    const nav: NavigationEvent & { prevented: boolean } = {
      url, isMainFrame, prevented: false, preventDefault() { this.prevented = true; },
    };
    listeners.get(event)!(nav as never);
    return nav.prevented;
  };
  return { openHandler: () => openHandler!, listeners, navigate, openExternal, refused };
}

describe('isAllowedExternalUrl', () => {
  it('accepts the project repository and pages under it', () => {
    expect(isAllowedExternalUrl(repo)).toBe(true);
    expect(isAllowedExternalUrl(`${repo}/issues`)).toBe(true);
    expect(isAllowedExternalUrl(`${repo}/blob/main/README.md#usage`)).toBe(true);
    expect(isAllowedExternalUrl(`${repo}?tab=readme`)).toBe(true);
  });

  it.each([
    ['plain http', 'http://github.com/PKDGOOD/uml-desktop-client'],
    ['another origin', 'https://example.com/PKDGOOD/uml-desktop-client'],
    ['a look-alike host', 'https://github.com.evil.test/PKDGOOD/uml-desktop-client'],
    ['a subdomain', 'https://gist.github.com/PKDGOOD/uml-desktop-client'],
    ['a sibling repository', 'https://github.com/PKDGOOD/uml-desktop-client-evil'],
    ['another repository', 'https://github.com/someone/else'],
    ['dot segments out of the prefix', `${repo}/../../someone/else`],
    ['an encoded slash', `${repo}%2F..%2F..%2Fsomeone`],
    ['credentials', 'https://user:pass@github.com/PKDGOOD/uml-desktop-client'],
    ['a username only', 'https://user@github.com/PKDGOOD/uml-desktop-client'],
    ['an explicit port', 'https://github.com:8443/PKDGOOD/uml-desktop-client'],
    ['a file URL', 'file:///etc/passwd'],
    ['a javascript URL', 'javascript:alert(1)'],
    ['a data URL', 'data:text/html,<script>alert(1)</script>'],
    ['a custom scheme', 'smb://github.com/PKDGOOD/uml-desktop-client'],
    ['an invalid URL', 'not a url'],
    ['an empty string', ''],
  ])('refuses %s', (_label, url) => {
    expect(isAllowedExternalUrl(url)).toBe(false);
  });

  it('refuses an over-long URL and a non-string', () => {
    expect(isAllowedExternalUrl(`${repo}/${'a'.repeat(MAX_EXTERNAL_URL_LENGTH)}`)).toBe(false);
    expect(isAllowedExternalUrl(42 as unknown as string)).toBe(false);
  });

  it('accepts dot segments that stay inside the prefix', () => {
    expect(isAllowedExternalUrl(`${repo}/issues/../pulls`)).toBe(true);
  });
});

describe('decideNavigation', () => {
  it('keeps the app page, sends approved main-frame links out and blocks the rest', () => {
    expect(decideNavigation(appUrl, isAppUrl, true)).toBe('allow');
    expect(decideNavigation(`${appUrl}#diagram`, isAppUrl, true)).toBe('allow');
    expect(decideNavigation(repo, isAppUrl, true)).toBe('external');
    expect(decideNavigation(repo, isAppUrl, false)).toBe('block');
    expect(decideNavigation('https://example.com/', isAppUrl, true)).toBe('block');
    expect(decideNavigation(pathToFileURL(path.resolve('/app/dist/other.html')).href, isAppUrl, true)).toBe('block');
    expect(decideNavigation('file:///etc/passwd', isAppUrl, true)).toBe('block');
    expect(decideNavigation('about:blank', isAppUrl, false)).toBe('block');
  });

  it('allows the dev server origin only in development', () => {
    const dev = appUrlMatcher({ devServerUrl: 'http://localhost:5173/', indexFile });
    expect(decideNavigation('http://localhost:5173/src/main.tsx', dev, true)).toBe('allow');
    expect(decideNavigation('http://localhost:5174/', dev, true)).toBe('block');
  });
});

describe('describeUrl', () => {
  it('names only the scheme and host', () => {
    expect(describeUrl('https://example.com/secret/path?token=1')).toBe('https://example.com');
    expect(describeUrl('file:///Users/me/project.uml.json')).toBe('file:');
    expect(describeUrl('nonsense')).toBe('an invalid URL');
  });
});

describe('guardWebContents', () => {
  it('denies every new window and opens only approved links externally', () => {
    const fake = fakeContents();
    expect(fake.openHandler()({ url: 'https://example.com/' })).toEqual({ action: 'deny' });
    expect(fake.openHandler()({ url: appUrl })).toEqual({ action: 'deny' });
    expect(fake.openExternal).not.toHaveBeenCalled();
    expect(fake.openHandler()({ url: `${repo}/issues` })).toEqual({ action: 'deny' });
    expect(fake.openExternal).toHaveBeenCalledExactlyOnceWith(`${repo}/issues`);
    expect(fake.refused).toHaveBeenCalledWith('new window for https://example.com');
  });

  it('blocks navigation away from the app page in any frame', () => {
    const fake = fakeContents();
    expect(fake.navigate('will-frame-navigate', appUrl)).toBe(false);
    expect(fake.navigate('will-frame-navigate', 'https://example.com/')).toBe(true);
    expect(fake.navigate('will-frame-navigate', 'file:///etc/passwd')).toBe(true);
    expect(fake.navigate('will-frame-navigate', 'https://example.com/', false)).toBe(true);
    expect(fake.openExternal).not.toHaveBeenCalled();
    expect(fake.refused).toHaveBeenCalledTimes(3);
  });

  it('turns an approved main-frame link into an external open and keeps the page', () => {
    const fake = fakeContents();
    expect(fake.navigate('will-frame-navigate', repo)).toBe(true);
    expect(fake.openExternal).toHaveBeenCalledExactlyOnceWith(repo);
    expect(fake.navigate('will-frame-navigate', repo, false)).toBe(true);
    expect(fake.openExternal).toHaveBeenCalledTimes(1);
  });

  it('blocks redirects that leave the app page, even to an approved link', () => {
    const fake = fakeContents();
    expect(fake.navigate('will-redirect', appUrl)).toBe(false);
    expect(fake.navigate('will-redirect', repo)).toBe(true);
    expect(fake.openExternal).not.toHaveBeenCalled();
  });

  it('refuses webviews', () => {
    const fake = fakeContents();
    let prevented = false;
    fake.listeners.get('will-attach-webview')!({ preventDefault: () => { prevented = true; } } as never);
    expect(prevented).toBe(true);
  });
});
