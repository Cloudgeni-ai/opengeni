---
"@opengeni/react": patch
---

In the phone app, a presentation opens as slides to look through: one slide at a time, fitted to the screen in portrait or landscape, swiped sideways, with a quiet "3 / 12" counter under it. Download in the viewer's menu now saves documents as DOCX and presentations as PPTX (spreadsheets stay XLSX), as the web's Download does, through the share sheet on iOS and a folder on Android; it is offered only where the server can export.

`EditableArtifactView` takes `presentationDisplay: "slides"` and `EditablePresentationArtifactSurface` takes `display: "slides"` to show that read-only slide viewer instead of the editor.
