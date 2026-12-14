---
"@opengeni/browserd": patch
---

Clicks on controls built with components that emulate slots without a shadow root (Stencil's scoped components, for example a design system's tabs) are no longer refused as "covered by tab at its center". Such libraries define `parentNode` on each relocated child to answer with the component's host, so the click's hit test walked from the label straight to the host and missed the button the label is drawn in. Every flat-tree walk in the page-side helpers (hit tests, cover descriptions, nested-control and decoration checks, scroll position and scroll-container lookup) now reads parents, slots and shadow hosts through the DOM's own getters, which a page cannot override on a node.
