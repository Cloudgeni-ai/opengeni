---
"@opengeni/react": patch
---

Tailwind v4 bridge hosts now render the session app (meetings, meeting detail, transcript, dictation settings) exactly as `compiled.css` does, even when the host's theme defines the same generic names.

- Components use only og-prefixed theme names (`rounded-og-md`, `border-og-border`, `shadow-og-tw-sm`, `font-og-mono`, `animate-og-tw-spin`, `og-dark:` and so on). `styles.css` no longer defines generic colours, radii, shadows, fonts, animations or a `dark` variant, so a host's `--radius-md`, `--color-border`, `--color-chart-*` or `dark` variant no longer restyles Opengeni, and Opengeni no longer changes the host's.
- `styles.css` now ships the session app's design system (speaker colours, surfaces, brand, markdown, motion) scoped to `.og-root`. A bridge host no longer needs `app.css`, and none of its page-wide rules (focus ring, cursor, scrollbars, selection, reduced motion) reach the host's page.
- `color-scheme` is set on Opengeni's roots, no longer on the document root.
- `cn` merges the og scales, so `rounded-og-md` and `rounded-og-lg` in one call keep only the last, as `rounded-md rounded-lg` did.
