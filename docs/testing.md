# Baseline and packaged checks

Use Node.js 24 and the locked dependencies (`npm ci`). The [execution ledger](execution-status.md) records completed local tasks; the [dated baseline](reviews/2026-09-27-execution-baseline.md) records actual results and remaining gaps.

```bash
npm run check
npm run notices:check
npm run pack
npm run notices:packaged
npm run qa:packaged
```

`pack` includes `build:app`. `qa:packaged` runs on macOS and Linux. On macOS it defaults to `release/mac-arm64/UML Studio.app/Contents/MacOS/UML Studio`; on Linux, `npm run pack` produces `release/linux-unpacked/uml-desktop-client`, which is the default there, and a machine without a display can run `xvfb-run -a npm run qa:packaged`. Pass another package with `--app=/absolute/path/to/binary`. Build first: the harness tests the existing package, not an automatically rebuilt working tree.

`notices:packaged` reads the package itself (`release/mac-arm64/UML Studio.app` or `release/linux-unpacked`; pass `--app=` for another): the packaged THIRD_PARTY_NOTICES.md must be current for the lockfile and byte-identical to the repository copy, list exactly the locked production packages and Electron at their locked versions, and name the Electron version the package actually runs; the project license and Chromium licenses must be byte-identical to their sources.

The harness creates its own app processes, user-data directory, synthetic projects and SVG under ignored `.artifacts.local/`. It never connects to your running editing session. It uses the packaged renderer, preload and IPC with real file writes; the native picker answers are supplied automatically. It checks create/paste/save/restart/open/resave, compares persisted model/draft, checks that the app page runs under its CSP without violations and that the policy blocks eval, inline scripts and network requests, that it cannot navigate away, open windows or load a remote iframe (approved links reach a stubbed `shell.openExternal` instead of the browser), and verifies blocked browser downloads keep unsaved state. It saves JSON reports, screenshots and process logs; the report includes the tested `app.asar` hash. Do not run it against an untrusted binary. It does not establish native-dialog usability, signed installer support or crash recovery.

The historical F5 reproduction is `npm run qa:packaged -- --expect-f5` against the pre-fix package. That mode must fail on a fixed package. Normal checks must use the default mode; never set the expected-bug flag to hide a regression.

## Focused fixtures and known failures

```bash
npm run test:readiness
npm run qa:baseline
```

`test:readiness` runs five positive fixture tests and the F1–F4 regressions, which all pass now that their fixes have landed. Add a new reproduction as an `it.fails` test only until its fix lands, then convert it to an ordinary regression. Do not add blanket skips/retries. Reproduction completion is not defect resolution.

`qa:baseline` measures the actual headless parser/serializer/SVG engine with synthetic 200/300 and 1,000/2,000 element/connector diagrams, plus a 20-diagram project. It records runtime/machine, byte counts, warm p95 and engine bundle hash in ignored `.artifacts.local/engine-baseline-*/metrics.json`. This is not a browser FPS, GUI response-time or native file benchmark.

## Evidence hygiene

Keep raw logs, profiles, builds and local backup archives ignored. Public evidence in `docs/reviews/evidence/` uses relative repository paths, synthetic labels and recorded hashes; review it for private paths before committing. Changing the binary or relevant source invalidates its old acceptance record. Re-run affected checks and attach the new build hash.
