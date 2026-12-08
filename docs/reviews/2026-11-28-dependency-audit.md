# Dependency disposition ledger (2026-11-28)

Task A10.01 in the [atomic execution plan](../atomic-execution-plan.md). This ledger records every finding from a fresh audit, where it can be reached, and what is done about it. It replaces counts from older reports; do not reuse them.

- Audit: `npm audit --json` on Node 24.22.3 / npm 11.19.1, from a clean `npm ci` of `main` at `d011ae8` plus A09.01 (which only moved `peggy` to dev dependencies). Dev dependencies are included on purpose: `electron` is declared as a dev dependency but is the shipped runtime.
- Before: **32 packages** (1 critical, 19 high, 11 moderate, 1 low). Machine-readable summary: [audit-before.json](evidence/2026-11-28/audit-before.json).
- Owner of every row: maintainer (`@PKDGOOD`). Next review: **2026-12-28**, or earlier when the weekly dependency-audit workflow reports a new finding.

## What ships

The packaged app contains the Vite bundle (`dist/`), the Electron main/preload (`dist-electron/`) and the Electron runtime. Runtime dependencies that reach the bundle: React, React DOM, Konva, react-konva, Zustand, `@monaco-editor/react` and `monaco-editor` (which bundles DOMPurify and marked). Everything else runs only on a developer or CI machine: dev server, tests, the TypeScript compiler, the parser generator and the packager.

## Findings by family

Each family is one remediation task. A row's "reachable path" says where the vulnerable code can run for this project.

### Electron runtime (A10.02)

| Package | Severity | Reachable path | Disposition |
| --- | --- | --- | --- |
| `electron` 41.2.0 (direct) | high | **Shipped.** 26 advisories below 42.11.16, among them a context-isolation bypass, cross-origin reads through file/HTTP protocol handlers, sandbox inheritance for popups and the eMudhra certificate mitigation. The app uses context isolation, no Node integration, `loadFile` and a preload bridge, so several of them apply directly. | Upgrade to a supported major that is outside the range. |
| `extract-zip` (via `@electron/get`) | high | Install time only: unpacks the downloaded Electron archive into `node_modules`. Not shipped. | Resolved with the Electron family if the new version's installer no longer uses the affected range; otherwise record it here. |

### Monaco editor and DOMPurify (A10.03)

| Package | Severity | Reachable path | Disposition |
| --- | --- | --- | --- |
| `dompurify` 3.2.x (bundled by `monaco-editor`) | moderate | **Shipped** in the renderer. Monaco sanitizes rendered markdown (hovers, completion documentation, links) with it. Our DSL editor shows only text we produce, but error messages quote file content, so a crafted project file can reach the editor. | Upgrade `monaco-editor` to the first release that bundles a fixed DOMPurify. |
| `monaco-editor` 0.55.1 (direct) | moderate | As above. | Same upgrade; `@monaco-editor/react` 4.7.0 accepts any `monaco-editor` below 1.0. |

### Packaging and build chain (A10.04)

Nothing here ships. The packager runs on maintainer and CI machines and reads only this repository and npm/Electron downloads; the dev server binds to `127.0.0.1` only (`dev:browser`) or to Electron's own window.

| Package | Severity | Reachable path | Disposition |
| --- | --- | --- | --- |
| `electron-builder` 26.8.1 (direct) and its tree: `app-builder-lib`, `builder-util`, `builder-util-runtime`, `dmg-builder`, `electron-publish`, `electron-builder-squirrel-windows`, `@electron/rebuild`, `@electron/universal`, `node-gyp`, `make-fetch-happen`, `cacache`, `glob`, `minimatch`, `brace-expansion`, `tar` (critical), `tmp`, `@xmldom/xmldom`, `js-yaml`, `form-data`, `ip-address` | critical/high/moderate | `npm run pack` / `build` on a maintainer or CI machine. `tar`, `tmp` and the archive code handle files the packager makes itself; `form-data`/`ip-address`/`builder-util-runtime` are publish and update paths we do not use (no `publish` config, no `electron-updater`). | Upgrade `electron-builder` within 26.x, then refresh the lockfile so transitive packages pick up fixed versions. |
| `vite` 8.0.8 (direct) with `postcss`, `nanoid`, `source-map-js` | high | Dev server and build on a developer machine. The `launch-editor` and `server.fs` advisories need the dev server to be reachable by an attacker or a Windows UNC path; the dev server listens on localhost only. | Upgrade within 8.x. |
| `vitest` 4.1.3 and `@vitest/mocker` (direct/dev) | moderate | Test runs only; our tests do not register manual or redirect mocks. | Upgrade within 4.x. |
| `esbuild` 0.28.0 (direct) | low | Windows dev server only; we do not run esbuild's server. | Upgrade within 0.28.x. |

## Open pull requests from Dependabot

| PR | Change | Relation to this lane |
| --- | --- | --- |
| #10 | vitest 4.1.3 → 5.0.3 | A major upgrade; A10.04 takes the 4.x fix instead. Superseded for the security fix; the major upgrade stays a separate decision. |
| #11 | electron 41.2.0 → 44.5.1 | Superseded by A10.02. |
| #12 | konva 10.2.3 → 10.7.1 | No finding; outside this lane. |
| #13 | vite 8.0.8 → 8.3.3 | Superseded by A10.04. |
| #14 | @vitejs/plugin-react 6.0.1 → 6.1.2 | No finding; outside this lane. |
| #15 | actions/setup-node 6.3.0 → 7.1.0 | No finding; outside this lane. |

## Results

Filled in by A10.02–A10.04 below; A10.05 re-audits the integrated graph.

### A10.02 Electron runtime

- `electron` 41.2.0 → **45.5.0**, the current stable major (supported majors at this date: 43, 44, 45). Every Electron advisory ends below 42.11.16, so all 26 are resolved. Electron 45 no longer installs `extract-zip`, so that row is resolved too. Dependabot #11 (44.5.1) is superseded.
- No source change was needed: `electron/` typechecks against the new types, and the app still uses context isolation, no Node integration, `loadFile` and the preload bridge.
- Smoke: a Linux package built with `npm run pack` passed `qa:packaged` under Xvfb (startup, real Monaco input, preload/IPC save, a second process opening and resaving with equal model and text, SVG export, blocked browser download). The same harness passed on Electron 41.2.0 first, so the comparison is like for like. Native picker answers are stubbed, as before; native-dialog usability and macOS packaging still need a run on a Mac. Evidence: [packaged-smoke-linux-electron.json](evidence/2026-11-28/packaged-smoke-linux-electron.json).
- The harness itself had fallen behind: it was macOS-only and still read the schema-1 file layout. It now accepts Linux builds (Control instead of Command for select-all, `--no-sandbox` only when running as root) and reads the schema-2 `project`/`diagrams[id].model`/`diagrams[id].text` layout.
- Audit after this step: 30 packages (1 critical, 17 high, 11 moderate, 1 low); none in the Electron family.

### A10.03 Monaco editor and DOMPurify

- `monaco-editor` 0.55.1 → **0.58.0**, which bundles DOMPurify **3.4.17**, outside every DOMPurify advisory (the last ends at 3.4.16). `@monaco-editor/react` stays at 4.7.0 (it accepts any `monaco-editor` below 1.0).
- 0.56.0 reorganized the ESM entry points, so the editor now imports `monaco-editor/editor` (API), `monaco-editor/features/register.all` (the built-in editor features, which `edcore.main.js` used to load) and `monaco-editor/editor/editor.worker?worker`. Languages are still left out; our DSL registers its own.
- 0.58.0 stops loading remote images in rendered markdown by default. We render no remote images, so nothing changes for us, and it narrows what crafted text could make the editor fetch.
- Smoke: the Linux package passed `qa:packaged` (real Monaco input, save, reopen). In the browser build, the editor worker loaded from the local bundle and a Korean composition sequence (ㅈ → 주문) committed once, with no page or console errors. A real OS input method was not used. Evidence: [monaco-editor-smoke.json](evidence/2026-11-28/monaco-editor-smoke.json).
- Audit after this step: 28 packages (1 critical, 17 high, 9 moderate, 1 low); none in the Monaco family.

### A10.04 Packaging and build chain

- Upgraded within their current majors, with no forced or major upgrades: `electron-builder` 26.8.1 → **26.18.0**, `vite` 8.0.8 → **8.4.0**, `vitest` 4.1.3 → **4.1.12**, `esbuild` 0.28.0 → **0.28.2**. The lockfile refresh moved `tar`, `tmp`, `@xmldom/xmldom`, `js-yaml`, `form-data`, `ip-address`, `builder-util-runtime`, `node-gyp`, `cacache`, `glob`, `brace-expansion`, `postcss`, `nanoid` and `source-map-js` to fixed versions. Dependabot #13 (vite 8.3.3) is superseded; #10 (vitest 5) is a major upgrade and stays a separate decision.
- A clean `npm ci`, `npm run check`, `notices:check`, `build:app`, `parser:check` and `npm run pack` all pass, and the Linux package passed `qa:packaged` again.
- Audit after this step: **6 moderate, no high or critical** ([audit-after.json](evidence/2026-11-28/audit-after.json)). `npm audit --audit-level=high`, which the weekly dependency-audit workflow runs, now passes.

Remaining findings, all one chain:

| Package | Severity | Reachable path | Disposition |
| --- | --- | --- | --- |
| `minimatch` 9.0.9 under `@electron/universal` 2.0.3, and the packages that report it: `@electron/universal`, `app-builder-lib`, `dmg-builder`, `electron-builder`, `electron-builder-squirrel-windows` | moderate | Pattern-matching denial of service (GHSA-g3hv-75wg-m249) when matching attacker-chosen glob patterns. `app-builder-lib` 26.18.0 pins `@electron/universal` 2.0.3 exactly; it runs only when merging x64 and arm64 builds into a universal macOS app, which this project does not build, and the patterns come from the packager, not from users. | **Accepted, not reachable.** npm's suggested fix is a downgrade to `electron-builder` 25.1.0, and forcing `minimatch` 11 into `@electron/universal` with an override would be a blind upgrade. Revisit when `electron-builder` updates `@electron/universal`, or at the next review date. |

Notes for later tasks, not findings:

- Vite 8.4 warns that `vite.config.ts` and `build/peggyGrammar.ts` are ESM loaded as CommonJS, which a future major's native config loader will not support. Moving the package to `"type": "module"` (or the configs to `.mts`) is a separate change.
- The Electron main/preload build prints `Invalid output options … "freeze"`, from `vite-plugin-electron` 0.29 passing a Rollup option the bundler no longer accepts. It appeared before these upgrades and does not change the output.

## A10.05 re-audit of the integrated graph (2026-12-08)

- Audit: `npm audit --json` on Node 24.22.3 / npm 11.19.1 from a clean `npm ci` of `main` at `d35f1a0`, which integrates A10.02–A10.04, A06.01–A06.05 and the Dependabot refresh (#63: Konva 10.11, `@vitejs/plugin-react` 6.3, Vitest 5.1.2). Dev dependencies included, as before.
- Before: **15 packages (3 high, 12 moderate)** ([audit-before.json](evidence/2026-12-08/audit-before.json)). Every high and most moderate rows are advisories published after 2026-11-28 against versions this ledger had already recorded; no new dependency family appeared. The rows below are grouped into the existing families.
- After: **14 packages (2 high, 12 moderate), no critical** ([audit-after.json](evidence/2026-12-08/audit-after.json)). `npm audit --audit-level=high` still fails on the two accepted high rows; the weekly workflow keeps reporting them on purpose until they are remediated.
- Owner of every row: maintainer (`@PKDGOOD`). Next review: **2027-01-08**, or earlier when a fixed release named in a row's revisit trigger appears.

### Monaco editor and DOMPurify family

| Package | Severity | Reachable path | Disposition |
| --- | --- | --- | --- |
| `dompurify` 3.4.17, vendored by `monaco-editor` 0.58.0 as `esm/vs/base/browser/dompurify/dompurify.js` (the npm `dompurify` entry only records the version; the bundle uses the vendored copy, so an npm override would not change what ships) | high (GHSA-hrxw-jjj6-2g2j, below 3.5.0) and moderate (GHSA-qm7q-q8h9-jg8q, below 3.4.18) | **Shipped**, but both advisories are bypasses of the `SAFE_FOR_TEMPLATES` option only: template expressions reassemble when sanitized output is parsed again. Monaco's sanitizer callers (`domSanitize.js`, `markdownRenderer.js`) never set `SAFE_FOR_TEMPLATES`, and nothing in the app calls DOMPurify. The new CSP (A09.02) also stops injected inline script from running. | **Accepted, not reachable.** No stable Monaco release bundles DOMPurify 3.5 yet (only `0.59.0-dev` builds). Revisit when a stable `monaco-editor` above 0.58.0 is released. |
| `monaco-editor` 0.58.0 (direct) | high (through `dompurify`) | As above. | Same; npm's suggested "fix" is a downgrade to 0.53.0, which would bring back the earlier DOMPurify advisories. |

### Packaging and build chain family (nothing here ships)

| Package | Severity | Reachable path | Disposition |
| --- | --- | --- | --- |
| `cross-spawn` 7.1.0 under `builder-util` and `@malept/cross-spawn-promise` | high (GHSA-w3gc-668g-rf8f, Windows command injection when the command is not a plain program name) | Packager on a maintainer or CI machine; commands are chosen by `electron-builder`, not by users. | **Fixed:** lockfile refresh to **7.1.2** (`npm update cross-spawn`), within the declared `^7.0.6` range. |
| `tar` 7.5.24 under `app-builder-lib` and `node-gyp` | high (20 advisories below 8.0.0/8.0.2: symlink and path containment escapes, PAX/GNU header parsing, memory and CPU exhaustion) | Packager only. `app-builder-lib` extracts `.tar.*` archives of helper tools that `electron-builder` downloads from its own releases with checksums (`util/electronGet.js`); the Electron runtime is taken from `node_modules/electron/dist` (`electronDist`), not downloaded. `node-gyp` never runs: `npmRebuild` is `false` and the app has no native modules. No path extracts an archive an attacker supplies. | **Accepted, not reachable.** Every fix is `tar` 8, a major version that neither `app-builder-lib` 26.18.0 (`^7.5.7`) nor the newest `node-gyp` (13.1.0, `^7.5.7`) accepts; an override would force an untested major into the packager. Revisit when `electron-builder` or `node-gyp` moves to `tar` 8. |
| `glob` 7.2.3 under `@electron/asar` and `rimraf` (`temp` → `electron-winstaller`), and the packages reporting it: `@electron/asar`, `rimraf`, `temp`, `electron-winstaller`, `electron-builder-squirrel-windows` | moderate (GHSA-c6wh-w8c3-cv3g: an absolute `ignore` pattern is skipped when the root path contains braces) | Packager only. The patterns come from `electron-builder`; the result would be an extra file considered for packaging, which `files` in `package.json` limits to `dist/` and `dist-electron/`. Squirrel/Windows installers are not built. | **Accepted, not reachable.** The first fixed `glob` is 14.0.6; `@electron/asar` 3.x (which `app-builder-lib` 26.18.0 uses) and `rimraf` 2.x require `glob` 7, and an override across six majors would be a blind upgrade. Revisit with the next `electron-builder` minor. |
| `minimatch` 9.0.9 under `@electron/universal` 2.0.3 and 10.2.6 under `app-builder-lib` (with `@electron/universal`, `app-builder-lib`, `dmg-builder`, `electron-builder`) | moderate (GHSA-g3hv-75wg-m249, recorded 2026-11-28; new GHSA-c859-jr93-m5j4: `minimatch.escape()` output can match other input) | Packager only. Neither package calls `minimatch.escape()`; the universal-app merge is not configured (`mac.target` builds the host architecture only). | **Accepted, not reachable**, as recorded on 2026-11-28. Revisit with the next `electron-builder` minor. |

Results: no high or critical row is in a shipped path that the app exercises; the one high row with an in-range fix (`cross-spawn`) is fixed. The Linux package built from the refreshed lockfile passed `qa:packaged`, including the A09.02 CSP and A09.03 navigation checks.
