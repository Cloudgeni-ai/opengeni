---
"@opengeni/react": patch
---

An HTML file now opens as the page it is, not as source code. On its artifact page, in a chat's side panel and where a chat embeds it, the page renders in the same opaque-origin sandboxed frame as an app (on the HTML frame host, with no Site bridge), so slide decks and interactive pages work while the page still reaches neither the console, its cookies or tokens, nor the workspace. "View source" shows the source and "View page" goes back to the same, still-running page; Download is unchanged. The phone app shows an HTML file the same way, through the web app's new chromeless `/native-view/workspaces/<id>/artifacts/files/<fileId>` page, and falls back to its file view when the server doesn't have that page yet. `ArtifactSandbox` gains a `showFullScreen` prop (default `true`).
