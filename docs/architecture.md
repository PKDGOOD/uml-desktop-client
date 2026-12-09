# Architecture

## Repository map

```text
src/
  App.tsx                 Workspace composition and file actions
  components/             React canvas, editor, properties, project tree, tabs
  engine/                 Sessions, synchronization, undo, export, snapshots
  parser/dsl/             Canonical grammar, build-time generated parser, serializer
  parser/project/         Project JSON parser and serializer
  store/                  Zustand UI state
  types/                  Shared models and command types
electron/                 Main process, preload, file I/O, recent project paths
scripts/                  Repository validation and license-notice generation
examples/                 Synthetic DSL examples that repository checks parse
docs/                     Current architecture, roadmap, process, review records
docs/ko/                  Korean translations and the archived Korean-only initial specs
.github/                  CI, dependency updates, contribution forms, ownership
```

Tests are colocated with source as `*.test.ts`.

## Editing and state

`App → ProjectSession → per-diagram SyncEngine + UndoManager` owns editing lifetime. React and Zustand hold UI state; `refreshWorkspace` mirrors session state into the UI. Multiple representations still need stronger consistency guarantees; a central semantic validator has not yet been implemented.

- Text → `parseDSL` → model → canvas
- Canvas/property command → `CanvasChange` → model → `serializeDSL` → text
- Public DSL API: `src/parser/dsl/index.ts`
- Grammar source: `src/parser/dsl/uml.pegjs`; `build/peggyGrammar.ts` compiles it to an ES module when Vite or Vitest builds, so the app ships only the generated parser (no Peggy, no grammar text). Do not duplicate it
- Persisted structure: `ProjectData`, including text drafts in `diagramTexts`

The current representation is not lossless. Read [known limitations](known-limitations.md) before changing the model or describing supported semantics.

## Persistence and trust boundaries

Desktop: `App → preload → IPC → fileIO → atomicWrite`. Browser: file input and Blob download. A completed native write and a browser download request provide different guarantees.

### Device history

History is kept per project, keyed by `project.id` (ADR 0001 §3), in `HistoryStore` (`src/engine/history/historyStore.ts`). A record is one entry holding its metadata (kind, time, description, project name, captured revision, SHA-256 of the content, stored size) and the project file text; `<project>/index.json` lists the records and is written after the record, so an interrupted write never leaves an index entry without data. The store talks to a `HistoryBackend`:

- Desktop: `ipcHistoryBackend` → `ipc:history-read|write|remove|move|list` (and `ipc:history-session`, A08.05) → `HistoryFileStorage` (`electron/historyStorage.ts`), files under `<userData>/history`. Keys match `HISTORY_KEY_PATTERN`, so the renderer cannot name a path outside that folder; writes use `atomicWrite`.
- Browser evaluation: `localStorageHistoryBackend`, keys prefixed `uml-studio:history:`.

Retention (A08.02): two checkpoints and 20 automatic snapshots per project, 500 MiB in total (8 MiB in a browser). Manual snapshots and each project's latest checkpoint are never pruned; a write that would need them is refused with `HistoryQuotaError`. Damage (A08.03) is moved unchanged to `<project>/quarantine/` and reported; the index is rebuilt from record headers, and `read` checks each record's SHA-256.

Writers: `RecoveryCheckpoints` (A08.04) stores a `checkpoint` within two seconds of an edit from `ProjectSession.recoverySnapshot()`, which reads unparsed keystrokes without committing them. `takeSnapshot` (`projectHistory.ts`) stores validated `manual` and `pre-*` snapshots and resolves only once stored; `prepareRestore` (A08.07) and `deleteWithProtection` (A08.09) call it before they change anything and stop when it fails.

Interrupted sessions (A08.05): each window keeps a marker in `_sessions/` (keys starting with `_` are the store's own; project IDs starting with `_` are hashed) naming its project, file name, unsaved state and latest acknowledged checkpoint; a checkpoint named by any marker is pinned against retention. At startup, markers of sessions that are not running are scanned (`interruptedSessions.ts`): unsaved work with a checkpoint is offered as Recover as unsaved copy / Keep for later / Delete recovery, the rest is removed. A marker survives every exit except the user discarding unsaved work in the close/reload question, when the main process removes it (`SessionLeases`, `ipc:history-session`). The desktop app holds a single-instance lock, so one process owns the history folder; browser tabs hold a Web Lock per session so a running tab is never offered.

Management (A08.08): `storageSummary` reports each project's records, bytes, protected bytes (manual, latest checkpoint, pinned), damaged items and interrupted work without repairing anything; `removeQuarantined`, `removeProjectHistory` and `releasePins` are the only ways protected or damaged data leaves, each after a confirmation in `HistoryDialog`.

History stays on this device and is not included in `.uml.json` files. Snapshots made by builds before A08 (`VersionManager + localVersionStorage`, keyed by creation time and name) are copied in once by `legacyHistory.ts`; the originals are left in place.

Imported JSON, DSL, renderer IPC payloads, and paths require validation. Context isolation and disabled Node integration are present, navigation and new windows are restricted, and the built page has a Content Security Policy (both below).

### Privileged IPC boundary

The renderer is treated as untrusted input. Data flow: renderer → `window.electronAPI` (`electron/preload.ts`, names operations only) → `ipcRenderer.invoke(channel, ...args)` → `registerOperation` (`electron/ipcPolicy.ts`) → operation in `electron/fileIO.ts` or `electron/recentProjects.ts` → dialog or file system.

`registerOperation` runs these checks, in order, before the operation is called, so a refused call has no privileged side effect:

1. **Caller.** The sending frame still exists, belongs to a window created in `electron/main.ts` (tracked by webContents id until it is destroyed), is that window's main frame (no subframes), and shows the app page: the packaged `dist/index.html` file URL, or the dev server origin in development.
2. **Arity.** Exactly the declared number of arguments; extra or missing arguments are refused.
3. **Payload.** Each argument passes its declared check: type, UTF-8 byte ceiling (`electron/ipcLimits.ts`: 16 MiB project, which matches `PROJECT_LIMITS.fileBytes`, 64 MiB export, 1 KiB names, 4 KiB paths), allowed values and pattern.

**Document handles (A06.02).** The renderer never sends a file path. `ipc:open-project` and `ipc:save-project-as` show the native dialog on the calling window; the path the user chose stays in the main process (`electron/documentService.ts`), and the renderer gets an opaque random handle plus the file name for display. `ipc:save-project` writes only to the path behind a handle. A handle belongs to the window it was issued to, and is dropped when the renderer releases it (another project replaced it, or an open was not accepted), when the window reloads or navigates, and when it closes. A fabricated, released, stale or other-window handle gets the same `unknown document` refusal. Recent projects are recorded by the main process from approved paths.

**Atomic replacement (A06.03).** `electron/atomicWrite.ts` writes the whole file to `<target>.<uuid>.tmp` in the same directory, fsyncs it, renames it over the target, then fsyncs the directory (POSIX; Windows cannot open a directory for fsync, and NTFS journals the rename). The replaced file's permission bits are kept. A permission error, a full disk, a failed flush or a failed rename removes the temporary file and leaves the original byte-for-byte unchanged; on Windows a rename refused with `EPERM`/`EACCES`/`EBUSY` (antivirus or indexer locks) is retried five times over about a second before failing. A process killed mid-write can leave a `*.tmp` file beside the target; the original is intact and the leftover is never read. The containing folder is not created: a missing folder fails the save. CI runs these checks on Linux, macOS and Windows (`electron/atomicWrite.test.ts`); the real read-only-directory case runs where the user is not root and not on Windows, and the rest inject the error.

**Save ordering (A06.04).** Writes to one file run one at a time in request order (`electron/writeQueue.ts`); different files do not wait for each other. Each save carries a ticket: a per-window `sequence` that only increases (it survives project replacement) and the editing `revision` of the serialized snapshot. The main process never writes a request whose sequence is not newer than one already requested for the same handle, and skips a queued request once a newer one arrives, answering `superseded` for it; otherwise it answers `saved` with the same sequence and revision after the atomic write completes. The renderer marks a revision saved only when the answer is `saved` for exactly the request it sent, so edits made during a save stay dirty and a superseded save never marks anything saved.

**External changes (A06.05).** When the app opens or writes a project file it records a fingerprint (`electron/fileFingerprint.ts`): device and inode (which file) plus size and SHA-256 (which bytes), read through one file handle. Modification times are not used. Inside the write queue, before replacing the file, it fingerprints the file on disk again: a missing file is `deleted`, another device/inode is `replaced` (even with identical bytes), other bytes are `modified`. Any of these answers `conflict` and writes nothing; a successful write records the new fingerprint, taken from the temporary file before the rename, so the app's own saves never look external. A save from another window of the app is external to this one. A file system without inode numbers falls back to comparing bytes. Not covered: a change made in the instant between the check and the rename. The renderer forgets the file handle after a conflict, so the next Save asks where to save; protected overwrite and the Reload/Overwrite/Save Copy choices are A06.06 and A07.05.

Only registered channels exist, and a test keeps the preload's channel list equal to the registered set. Dialogs open on the calling window, with titles, filters and properties chosen by the main process, not the renderer. Every new privileged operation, including history and recovery storage, must be added through `registerOperation`.

### Navigation and windows

`electron/navigationPolicy.ts` guards every web contents the app creates, attached from `app.on('web-contents-created')` so a window created later is covered too (A09.03):

- **Navigation.** A renderer-initiated navigation in any frame (`will-frame-navigate`) and any redirect (`will-redirect`) is allowed only to the app page, matched by the same rule as the IPC caller check. Everything else, including other files and web pages, is cancelled.
- **New windows.** `setWindowOpenHandler` always denies. The renderer never gets a second window, so it never gets a window without the guard.
- **Webviews.** `will-attach-webview` is cancelled.
- **External links.** An allow-list in the main process (`EXTERNAL_LINKS`: an exact `https` origin plus a path prefix, today the project repository) decides which pages may open in the user's browser. A main-frame navigation or `window.open` to an allowed URL is denied in the app and passed to `shell.openExternal` by the main process, after the allow-list is checked again. Subframes and redirects never reach the browser. The renderer has no IPC operation for opening links, so adding a link means changing the allow-list.

Refusals are logged with the scheme and host only, never a path or query.

### Content Security Policy

The built page (`dist/index.html`) starts with a CSP `<meta>` tag written by the Vite plugin in `build/contentSecurityPolicy.ts` (A09.02); the packaged app loads the page from `file://`, which has no response headers. The policy is `default-src 'none'` plus: scripts and workers from the app's own files only (`'self'`, so no inline script, no `eval` or `new Function`, no `blob:`/`data:` scripts), styles from the app and inline (Monaco and the app insert `<style>` elements; styles cannot run code), images from the app, `data:` and `blob:`, the bundled font, and nothing for connect, frame, object, media, base URI or form targets. Monaco's editor worker is a bundled file and runs under `worker-src 'self'`. The dev server page has no policy: Vite's hot reload needs inline scripts and a websocket. `npm run csp:check` verifies the built page and bundle after every CI build; adding a source to the policy is a security review item.

## Build and development

Default Vite mode enables Electron main/preload and renderer plugins. `--mode browser` excludes Electron plugins. Production bundles load relative assets for the packaged `file://` entry. The parser currently compiles its grammar at runtime; precompilation is tracked as security/build work.

## Implemented modules outside the current product flow

| Module | Current integration |
| --- | --- |
| `lazyLoader`, `lruCache` | Unit-tested, not used by App's project loading path |
| `sharedElementRegistry` | Engine/tests exist; shared editing flow is not connected |
| `SharedElementContextMenu` | Not used by the current canvas |
| `VersionManager` | Read only to copy pre-A08 snapshots into device history (`legacyHistory.ts`); its diff is not exposed |
| Recent-project IPC | Main process records dialog-approved paths; no recent-project picker UI |

These modules are retained for review and future design. Unused older parsers/tokenizers and duplicate grammars were removed; Git history retains them.
