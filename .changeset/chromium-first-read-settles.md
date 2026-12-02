---
"@opengeni/browserd": patch
---

On macOS, the first reading of a Chromium-based app's window (Chrome, Edge, Electron apps) is now read again until two readings agree, for up to 5 seconds, before it is returned. Chromium builds its page accessibility only once something first reads the app and keeps rebuilding it for a few seconds; a page element pressed in that time reported the press delivered while the page never acted on it. Each app process pays this once; other apps and later readings are read once, as before.
