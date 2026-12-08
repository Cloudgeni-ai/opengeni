---
"@opengeni/react": patch
"@opengeni/runtime": patch
---

Chat visualizations no longer load scripts from a public CDN. The helpers' Floating UI (tooltips) and Lucide (icons) libraries are inlined from exact npm versions pinned in the repository, so a deployment whose users' browsers cannot reach unpkg.com still shows tooltips and icons, and the stock visualization document makes no third-party request. Lucide is inlined only into documents that use it. The bundled `visualize` Skill's `assets/helpers.html` inlines Floating UI the same way and ships Lucide as `assets/lucide.html` for previews and standalone exports, and its guidance notes that some deployments block external resources. `@opengeni/react` now publishes `THIRD_PARTY_NOTICES` for the inlined libraries.
