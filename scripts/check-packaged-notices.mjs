// A10.06: verifies the license notices inside a packaged app, not only in the
// repository. Run after `npm run pack` (macOS or Linux). Checks that:
// - THIRD_PARTY_NOTICES.md is current for package-lock.json (`notices:check`)
//   and the packaged copy is byte-identical to it;
// - the notices name exactly the locked production packages plus Electron,
//   at their locked versions, and the Electron entry matches the runtime
//   inside the package;
// - the project license and Electron's Chromium licenses are packaged
//   byte-identical to their sources.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mac = process.platform === 'darwin';
const appArg = process.argv.find((arg) => arg.startsWith('--app='))?.slice(6);
const app = appArg ?? (mac ? path.join(root, 'release/mac-arm64/UML Studio.app') : path.join(root, 'release/linux-unpacked'));
const isMacApp = app.endsWith('.app');
const resources = isMacApp ? path.join(app, 'Contents/Resources') : path.join(app, 'resources');
await fs.access(resources).catch(() => { throw new Error(`No packaged app at ${app}: run npm run pack first`); });

execFileSync(process.execPath, [path.join(root, 'scripts/generate-notices.mjs'), '--check'], { stdio: 'inherit' });

const same = async (packaged, source, label) => {
  const [a, b] = await Promise.all([fs.readFile(path.join(resources, packaged)), fs.readFile(source)]);
  assert.ok(a.equals(b), `${label}: the packaged ${packaged} differs from ${path.relative(root, source)}`);
};
await same('THIRD_PARTY_NOTICES.md', path.join(root, 'THIRD_PARTY_NOTICES.md'), 'Third-party notices');
await same('LICENSE.uml-studio', path.join(root, 'LICENSE'), 'Project license');
await same('LICENSES.chromium.html', path.join(root, 'node_modules/electron/dist/LICENSES.chromium.html'), 'Chromium licenses');

const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
const expected = Object.entries(lock.packages)
  .filter(([location, pkg]) => location && (!pkg.dev || location === 'node_modules/electron'))
  .map(([location, pkg]) => `${pkg.name ?? location.slice(location.lastIndexOf('node_modules/') + 13)}@${pkg.version}`).sort();
const notices = await fs.readFile(path.join(resources, 'THIRD_PARTY_NOTICES.md'), 'utf8');
const listed = [...notices.matchAll(/^## (\S+@\S+)$/gm)].map((match) => match[1]).filter((entry) => /@\d/.test(entry)).sort();
assert.deepEqual(listed, expected, 'The packaged notices must list exactly the locked production packages and Electron');

const locked = lock.packages['node_modules/electron'].version;
const runtime = isMacApp
  ? /<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(await fs.readFile(
    path.join(app, 'Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/Info.plist'), 'utf8'))?.[1]
  : (await fs.readFile(path.join(app, 'version'), 'utf8')).trim();
assert.equal(runtime, locked, 'The packaged Electron runtime must be the locked Electron version');
assert.ok(listed.includes(`electron@${runtime}`), 'The notices must cover the packaged Electron runtime');

console.log(`Packaged notices verified in ${path.relative(root, resources)}: ${listed.length} packages, Electron ${runtime}, project and Chromium licenses.`);
