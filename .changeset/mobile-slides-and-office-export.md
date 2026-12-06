---
"@opengeni/react": patch
"@opengeni/sdk": minor
---

`EditableArtifactView` takes `presentationDisplay: "slides"` and `EditablePresentationArtifactSurface` takes `display: "slides"` to show a presentation as a read-only slide viewer instead of the editor: one slide at a time, fitted to the frame in portrait or landscape, swiped or stepped with the arrow keys, with a quiet "3 / 12" counter, and each slide's text available to screen readers. The default stays the editor.

`exportEditableArtifact` exports an editable artifact as its Office file (XLSX, and DOCX or PPTX where the deployment serves them): it pins the saved head, has the server make the file, waits for it and downloads it, and can be cancelled with an `AbortSignal`. `EDITABLE_ARTIFACT_OFFICE_FORMAT` lists the format for each kind.
