---
"@opengeni/react": patch
---

Mounting or unmounting an embedded root no longer restyles the whole host page. `compiled.css` and the bridge's session-app styles matched a theme or density context (`data-og-theme`, `data-og-density`, `.og-light`, `.og-density-compact`) only while it contained a root (`:has(.og-root)`), so with a context on `<html>` the first root mounting and the last one unmounting recalculated every element on the page. A context now sets its inherited `--og-*` tokens on itself, which renders the roots exactly as before and keeps host overrides on the context authoritative. `compiled.css` also no longer sets `color-scheme: light` on a host element that carries a light context; roots and their content still get the light scheme.
