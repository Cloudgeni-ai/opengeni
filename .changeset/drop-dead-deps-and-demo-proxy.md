---
"@opengeni/core": patch
"@opengeni/react": patch
"@opengeni/worker-bundle": patch
---

Removed unused code and dependencies. `@opengeni/core` no longer depends on `@modelcontextprotocol/sdk`, which it never imported, and the repository drops the unused `streamdown` and `@pierre/trees` packages: 114 fewer packages in the lockfile (including mermaid, cytoscape and d3) and about 150 MB less on install. The web server's `/demo-api` proxy, which only served the React demo that the web image no longer ships, is gone with its Helm values `web.demoApiBaseUrl` and `web.demoApiCredentialsSecret`; `/demo-api` now answers 404, and the chart ignores those values if set. The React demo's own dev server still provides `/demo-api` locally. Agent bakes also remove standalone helper binaries left in the bake directory by older bakes.

The meeting word aligner no longer competes with the control worker's own work: it uses every CPU the worker may use but one (3 of the chart's 4), and it and speaker detection run at a lower CPU priority, so workflow tasks and heartbeats get the CPU first. The chart's control worker memory limit rises from 1Gi to 2Gi (requests unchanged, in both the default and small profiles), since the loaded aligner peaks near 900 MiB beside the worker's own ~640 MiB.
