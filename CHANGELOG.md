# Changelog

Changes are documented here before a tagged release. The package version `0.1.0` is not evidence of a published or supported binary release.

## Unreleased

### Added

- Blank projects and creation tools for five diagram types.
- Per-diagram editing sessions, local snapshot UI, clipboard actions, and SVG/PNG export.
- Project-file validation and workflow regression tests.
- Open-source contribution, security, governance, issue/PR, and release guidance.
- CI configuration, dependency update configuration, and reproducible third-party notices.
- `parseDSLWithSpans` reports where each element, member and connector sits in the DSL text (UTF-16 offsets), the groundwork for edits that change only the affected text.
- Inspector and canvas edits to one element (rename, stereotype, visibility, members, move, resize) change only the affected part of the DSL text, so comments, spacing and untouched members stay.
- Synthetic five-type fixtures, explicit known-failure regressions, reference engine measurements and a macOS packaged save/restart/open smoke harness.
- Device history store keyed by the project ID: snapshots are kept in the app's user data folder on the desktop (localStorage in the browser) with a checksum each, and snapshots from earlier builds are copied in without changing the originals.
- Bounded device history: two recovery checkpoints and 20 automatic snapshots per project, 500 MiB in total. Manual snapshots and the latest checkpoint are never removed automatically; when only they are left, the new snapshot is refused with the storage numbers instead.
- Damaged history is reported and set aside unchanged instead of looking like empty history: a broken index is rebuilt from the snapshots, and a snapshot whose checksum no longer matches cannot be restored.
- Recovery checkpoints: about a second after an edit (and at least every second during continuous typing) the open project, including invalid text drafts, is stored in device history; the status bar shows the last recovery point, or **Recovery unavailable** with a Retry button when storing fails. Unapplied property-form input is labeled **Not applied**.
- After the app closes unexpectedly with unsaved changes, the next start offers the last recovery point: **Recover as unsaved copy** (the project file is not changed; Save asks where to save), **Keep for later** (asked again next start) or **Delete recovery** after a confirmation. The prompt shows the project, its file and the time. Recovery points of interrupted sessions are never removed automatically. The desktop app now runs a single instance.
- History shows how much device storage it uses and, when storage is nearly full or a snapshot is refused, what each project's history uses, with explicit deletion of damaged items or a whole project's history. Every deletion first shows its size and what is lost; snapshots say why they are protected.

### Changed

- Preserve raw DSL drafts when switching diagrams and saving projects.
- Replace desktop files through a temporary-file rename.
- Use one DSL grammar source and separate browser and Electron development commands.
- Keep browser projects unsaved after a download request; show an explicit file-verification notice instead of confirming persistence (F5).
- Save projects in the schema-2 file format (ADR 0001): a durable project ID and, per diagram, the DSL text, last valid model and whether the text parses. Older files open as unsaved and are upgraded on save; old files whose nesting cannot be recovered are refused with an explanation.
- Check names, members, multiplicity, labels and connector ends against the five diagram kinds when opening a file, after each text edit and before each canvas change. A draft that breaks a rule stays as typed and is reported on its line; the diagram keeps its last valid model.
- When a file's stored text and diagram disagree, Open asks which to keep for each diagram instead of picking one; the project opens unsaved.
- Compile the DSL parser from the grammar at build time; the app no longer ships Peggy or generates a parser at startup.
- Update Electron from 41.2.0 to 45.5.0, which fixes the Electron security advisories reported against 41.x.
- Update the Monaco editor from 0.55.1 to 0.58.0, which bundles a DOMPurify release without the reported sanitizer bypasses.
- Update electron-builder, Vite, Vitest and esbuild within their current major versions; the dependency audit no longer reports high or critical findings.
- The desktop app no longer navigates away from its own page or opens new windows; links to the project repository open in the default browser.
- The built app page has a Content Security Policy: no eval, no inline or remote scripts and no network requests.
- `npm run notices:packaged` checks the license notices inside a built package against the lockfile and the packaged Electron runtime.
- Re-audit dependencies after the upgrades: `cross-spawn` refreshed to 7.1.2; newer advisories in Monaco's bundled DOMPurify and the packager's `tar` are recorded as not reachable until upstream releases fix them.
- Update Konva to 10.11.0, @vitejs/plugin-react to 6.3.0, Vitest to 5.1.2 and actions/setup-node to 7.1.0.
- History lists snapshots by type (manual, before deletion, before restore, before conflict, recovery checkpoint) with an optional description, time and size, says where it is stored, and reports damaged history instead of showing it as empty.
- Restoring a snapshot checks it first, then stores the current work as a Before restore snapshot; if either step fails nothing changes. The restored version opens as unsaved with a fresh undo history.
- Deleting a folder or diagram lists what will be deleted and stores a snapshot of the whole project first; if the snapshot cannot be stored, nothing is deleted. History offers it as **Restore before deletion**.
- In the browser, recovery data is kept in this browser's site storage with a smaller budget; when the browser's storage is full or refused, the app says recovery is unavailable instead of claiming it, and the last stored draft is kept.

### Known issues
- Class associations, aggregations and compositions show From and To multiplicity fields in the connection form; invalid ranges are refused before anything changes.
- Selecting a sequence message offers Move earlier and Move later in the connection form; each move is one undo step and the message keeps its identity.
- The element form has a Parent choice for states and use cases: only valid owners are listed, the element and its subtree are laid out with the new owner, and one undo restores both. Loops and wrong kinds are refused with the reason.
- Moving a container on the canvas moves everything it owns by the same amount in one undo step; ownership does not change, and DSL comments are kept.
- Each drag, resize, align or distribute is one undo step, and Escape cancels a drag or resize in progress. Positions and sizes that are not finite, are out of range or are not above zero are refused; dropped values are rounded to whole numbers and `@pos` accepts negative values.
- Deleting a container removes what it owns and every connection to it in one undo step, after a confirmation that lists what goes; undo restores all of it. Deleted containers no longer leave children pointing at a missing parent.
- Copy, cut and paste carry a container's contents and the connections among the copied shapes with fresh identities; a paste is one undo step, a paste into another diagram kind is refused with a notice, and a canceled or refused cut keeps the originals and the previous clipboard.
- The toolbar offers only the shapes and connections the diagram kind accepts; a connection to an invalid target creates nothing and explains why, and Escape drops a connection in progress, then the tool.
- Zoom has −, 100% and + controls; zoom stays within 25%–400% without drift, panning stays finite, Fit All also includes connector bends and fits a single element, and none of these changes the document or its undo history.
- Selection works the same for shapes and connections: Shift-click toggles either kind, a Shift marquee adds and also picks the connections between selected shapes, removed objects leave the selection immediately, and a command naming something not in the diagram is refused instead of changing another diagram.
- Selecting a connector shows its direction, endpoints and label in the right panel; edits are applied as one undoable change, and an incompatible endpoint is refused while the original connection stays.
- Methods with several parameters can be read from DSL text (a type no longer swallows the next parameter), and the property form edits visibility, parameters and member order.
- Unapplied property edits are no longer lost silently: changing selection, switching tabs, saving, exporting or undoing asks whether to apply, discard or keep editing.
- The property form now buffers typing: Apply commits all changed fields as one undoable edit, Cancel restores the saved values, and a refused Apply explains why next to the form.
- Undo and redo cover text edits, including invalid drafts, and canvas edits in one order per diagram.
- While the DSL text has errors, the canvas is labeled as the last valid version and the property panel is disabled with a note; the draft itself is kept and saved.
- Sequence messages keep one order in the DSL and the model: the text order is the message order, and moving a message moves its line in place with its comment, label and identity.
- Desktop file operations accept calls only from the app's own window and page, and check every argument's type and size before opening a dialog or touching a file; the renderer no longer chooses dialog titles, filters or options.
- The desktop app no longer lets the page name a file path: Open and Save As return a handle for the file you chose, and Save writes only to that file. Handles from another window, from before a reload or that were released are refused.
- Desktop saves flush the new file to disk before it replaces the old one and flush the folder afterwards; a permission error, full disk or interrupted write leaves the previous file unchanged and removes the partial copy. Windows retries a briefly locked file.
- Desktop saves to the same file run one at a time in order, and an older save can no longer finish after, and overwrite, a newer one. Each save is acknowledged with the exact revision written, and only that revision is marked saved; a save still waiting when its window closes or reloads writes nothing.
- Desktop Save no longer overwrites a project file that another program changed, deleted or replaced since it was opened or last saved. It reports the conflict, writes nothing and marks the project unsaved (even with no edits, so closing or opening another project still warns), and the next Save asks where to keep it.

- Saving marks the project saved only when the desktop app confirms that exact save: edits made during a save stay unsaved, a canceled or failed save never clears the unsaved state, and a second Save during a save waits and then saves the newer edits.
- Save As (desktop, Cmd/Ctrl+Shift+S) saves a copy as a separate project with its own identity; the original file stays as it was, and a canceled or failed Save As keeps working on the original.
- New, Open, Examples and closing the window ask Save / Don't Save / Cancel when there are unsaved changes. Save continues only after the save is confirmed; a failed or canceled save keeps the project (and the window) open, and in the browser a download request never continues on its own.
- An Open that fails, is refused or is canceled at any step leaves the current project, its tabs, drafts and file exactly as they were.
- Replacing the project releases the old file, and a save still finishing for the old project can no longer mark the new one saved or write it.
- The status bar names the file state precisely: Saved (with file name and time in the tooltip), Saved · text errors remain, Saving…, Unsaved changes, a failed save, Download requested — verify the file, or File changed outside UML Studio.
Model/DSL information loss, containment changes, invalid property inputs, reference validation and security hardening remain open. See [known limitations](docs/known-limitations.md). These are not claimed fixed by repository preparation.
