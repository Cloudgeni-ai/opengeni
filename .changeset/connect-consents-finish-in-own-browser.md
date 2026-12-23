---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
---

Connecting Slack, Fiken, a social account or the GitHub App now finishes only in the browser that started it, or in one signed in to Opengeni as the same person. A browser that isn't signed in is asked to sign in first and then finishes. Connections started with an API key or by a host product work as before.
