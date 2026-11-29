---
"@opengeni/react": patch
---

Polish the browser viewer and make its live view recover on its own.

- The live view keeps retrying with backoff (250 ms up to 15 s) after the
  browser's machine or control channel drops out, retries at once when the
  device comes back online, and stops only when the server refuses the view or
  the browser moves elsewhere. Failures surface as a typed `failure` instead of
  server text.
- Errors are shown as calm, localized messages mapped from failure codes;
  server and transport message text is never rendered.
- Real tabs (tablist semantics, visible active state, stable close buttons),
  a compact address pill with icon navigation buttons, an inline connection
  badge in place of the status footer, and proper loading, sleeping and
  disconnected states.
- Tab switches select optimistically and show the tab's last picture while the
  new frame arrives; navigations keep the previous picture dimmed instead of
  blanking the canvas.
- New `toolbarEnd` and `pageHint` props let hosts place their own actions in the
  tab row and show a quiet take-over hint over the page.
- Viewer roots now carry `og-root`, so compiled styles apply in host apps.
