---
"@opengeni/antigravity-subscription": minor
"@opengeni/api-router": minor
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/observability": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
"@opengeni/runtime": minor
"@opengeni/sdk": minor
"@opengeni/subscriptions": minor
"@opengeni/worker-bundle": minor
---

Add a default-off personal Google Antigravity subscription adapter for managed deployments. Sign-in uses the OAuth client of Google's Antigravity CLI (the deployment supplies its id, secret and redirect) and the person pastes back the code Google shows; every request is then written the way that CLI writes it. Opengeni owns Gemini tool calls and history. A missing grant or model never routes the request to a paid Gemini API.
