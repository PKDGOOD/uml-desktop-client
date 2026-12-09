# Known limitations

This page separates open-source project infrastructure from product readiness. The repository can accept contributions while the application remains an early alpha. Do not use it as the only copy of an important specification.

The following issues were identified in the [2026-09-26 review](reviews/2026-09-26-commercial-readiness.md). Current status is updated from the [2026-09-27 execution evidence](reviews/2026-09-27-execution-baseline.md):

| ID | Problem | Consequence |
| --- | --- | --- |
| F1 — fixed | Stereotype/element visibility are now written to the DSL (`- class Order <<entity>> { ... }`) and survive text round trips | Text edits no longer discard these UI properties; stereotypes containing `<`, `>` or line breaks are still not representable |
| F2 — fixed | Composite-state and system-boundary children carry an explicit `parentId`; the serializer nests by it instead of array order | Diagrams saved before `parentId` still use the old order until migrated (A02.06); composite states nested inside composite states are not representable in the DSL |
| F3 — fixed | Canvas and property commands whose result the DSL cannot represent are now rejected before they change the diagram, text or undo history | The rejected edit is not applied and the app names the broken rule in a notice; the property panel does not yet mark the field (A05.01) |
| F4 — fixed | Opening a schema-1 file now rejects unknown versions, duplicate tree/element/connector IDs, missing connector endpoints and parents, and a tree that disagrees with the diagrams or `diagramIndex` | Unknown-key rejection and the A01.10 size, count and geometry ceilings are enforced on open (A03.01); member, connector-compatibility and containment-cycle rules remain A03.03–A03.05 |
| F5 — fixed locally | Browser downloads now report a request and retain unsaved state | A blocked-download regression passes; the user still needs to verify the downloaded file |
| F6 — partly fixed | Desktop IPC now checks the caller window/frame/page and every argument (A06.01), project files are reached only through dialog-approved per-window handles (A06.02), navigation and new windows are restricted to the app page and an external-link allow-list (A09.03), and the built page has a Content Security Policy without eval or network access (A09.02) | A packaged negative test of the whole boundary (A13.10) remains, so renderer compromise is not yet shown to be contained |
| F7 | Dependency audit has unresolved findings | Runtime and build-chain exposure need individual triage and updates |

F1–F4 are now ordinary regression tests; no expected-failure tests remain. F5 was reproduced and corrected through the actual renderer save handler. F6 remains based on code inspection, not an exploit test. Audit totals change over time; run the audit workflow instead of treating the historical count as current.

Additional gaps include managing history storage beyond per-snapshot deletion (A08.08); recovery after an unclean exit offers only edits up to the last acknowledged checkpoint (about two seconds), and in the browser a reload after choosing Leave also offers the work; conflict resolution choices (external changes are detected and never overwritten, but there is no Reload/Overwrite dialog yet, A07.05), enforced input limits, measured GUI capacity, and externally trusted signing/notarization. A macOS class-diagram packaged save/restart/reopen smoke now passes with picker answers stubbed; native-dialog usability and the full five-type acceptance flow remain unverified. A passing CI build is not evidence that these risks are resolved.

PDF export, collaboration, shared-element UI, version-diff UI, code generation, and contract tests are not available. See the [roadmap](roadmap.md) for acceptance criteria and priority.
