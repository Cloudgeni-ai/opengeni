---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
---

Connecting Slack, Fiken, a social account or the GitHub App from the web now finishes only in the browser that started it. Started from the desktop app or a native app, it finishes in a browser signed in to Opengeni as the same person; one that isn't signed in is asked to sign in first. Connections started with an API key or by a host product work as before.
