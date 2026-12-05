---
"@opengeni/artifact-tool": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": patch
"@opengeni/sdk": minor
"@opengeni/react": patch
"@opengeni/runtime": patch
"@opengeni/api-router": minor
"@opengeni/worker-bundle": patch
---

Documents and presentations download as DOCX and PPTX. The artifact materializer now exports every editable artifact type: documents through the DOCX codec and presentations through the PPTX writer, each re-imported and compared with the source before the file is kept (for presentations, every element's kind, position, turn, text and chart numbers, in paint order). Presentation images export as placeholder frames, since media bytes live outside the snapshot. A deck the PPTX writer would silently change (a table or chart turned or mirrored by its group, a chart with no series, a pie with several series, a bubble without a positive size, or a scatter or bubble chart whose series have their own X values) fails to export instead. Document and presentation export jobs, whose sources carry no CRDT versions, are now claimed and checked against the kernel's per-type versions (an additive `modalityVersions` in the materializer identity; older kernels still serve spreadsheets only). A claimed job a worker can't read is left for another worker instead of failing the rest of its batch. Materializer children keep the JIT on under their address-space limit, so large exports no longer run in the interpreter.

Editable artifact results and artifact catalog items gain an optional `exportFormats` list: the formats a download of that artifact can produce on this deployment. It is empty when the deployment has no materializer or the artifact is archived, and absent from older servers. The editor view and the mobile artifact menu offer Download only when the server lists the artifact's format.
