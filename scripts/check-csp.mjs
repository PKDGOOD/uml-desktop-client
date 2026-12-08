// A09.02: checks the Content Security Policy of the built page.
// Run after `npm run build:app`. The policy must be the first element in
// <head>, before any script or stylesheet; it must not allow eval, inline
// scripts or any network source; the page must carry no inline script; and
// the bundled scripts must not call eval or the Function constructor.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = await fs.readFile(path.join(root, 'dist', 'index.html'), 'utf8').catch(() => {
  throw new Error('No dist/index.html: run `npm run build:app` first');
});
const failures = [];
const head = html.slice(html.indexOf('<head>') + '<head>'.length).trimStart();
const meta = /^<meta http-equiv="Content-Security-Policy" content="([^"]*)"\s*\/?>/.exec(head);
if (!meta) failures.push('The CSP <meta> tag must be the first element in <head>');
const policy = (meta?.[1] ?? '').replaceAll('&#39;', "'").replaceAll('&quot;', '"').replaceAll('&amp;', '&');
const directives = new Map(policy.split(';').map((part) => part.trim().split(/\s+/)).filter((p) => p[0])
  .map(([name, ...sources]) => [name, sources]));
const expect = (name, sources) => {
  const actual = directives.get(name) ?? [];
  if (actual.join(' ') !== sources.join(' ')) failures.push(`${name} must be "${sources.join(' ')}", found "${actual.join(' ')}"`);
};
expect('default-src', ["'none'"]);
expect('script-src', ["'self'"]);
expect('worker-src', ["'self'"]);
expect('connect-src', ["'none'"]);
expect('object-src', ["'none'"]);
expect('frame-src', ["'none'"]);
expect('base-uri', ["'none'"]);
for (const [name, sources] of directives) {
  for (const source of sources) {
    if (/unsafe-eval|wasm-unsafe-eval|unsafe-hashes|strict-dynamic/.test(source)) failures.push(`${name} allows ${source}`);
    if (/^(https?:|wss?:|\*|ftp:|file:|filesystem:)/i.test(source)) failures.push(`${name} allows the network or file source ${source}`);
  }
}
for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
  if (!/\bsrc=/.test(attrs) || body.trim()) failures.push('dist/index.html contains an inline script');
}
const assets = path.join(root, 'dist', 'assets');
for (const name of (await fs.readdir(assets)).filter((file) => file.endsWith('.js'))) {
  const code = await fs.readFile(path.join(assets, name), 'utf8');
  if (/(^|[^\w$.])eval\s*\(/.test(code)) failures.push(`${name} calls eval`);
  if (/new\s+Function\s*\(/.test(code)) failures.push(`${name} calls the Function constructor`);
}
if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log(`CSP: ${policy}`);
