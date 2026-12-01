---
"@opengeni/core": patch
"@opengeni/react": patch
---

Removed unused code and dependencies. `@opengeni/core` no longer depends on `@modelcontextprotocol/sdk`, which it never imported, and the repository drops the unused `streamdown` and `@pierre/trees` packages: 114 fewer packages in the lockfile (including mermaid, cytoscape and d3) and about 150 MB less on install. The web server's `/demo-api` proxy, which only served the React demo that the web image no longer ships, is gone with its Helm values `web.demoApiBaseUrl` and `web.demoApiCredentialsSecret`; `/demo-api` now answers 404, and the chart ignores those values if set. The React demo's own dev server still provides `/demo-api` locally. Agent bakes also remove standalone helper binaries left in the bake directory by older bakes.
