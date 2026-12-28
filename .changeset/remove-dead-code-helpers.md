---
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
"@opengeni/db": patch
"@opengeni/react": patch
---

Remove unused internal helpers, worker barrel modules, styles and dependencies, and share one deterministic UUID helper per package. No exported name, stored identifier or behavior changes. Slack bots installed under the older product spelling now show as "Opengeni" in connection choices.
