---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
"@opengeni/react": patch
---

When a model server keeps closing its response stream without the final event, the retry status and the error after the last retry now say that the response was cut off. Before, they said that the model was temporarily unavailable at the provider, which hid the reason from whoever runs that server. The recovery events carry it as `providerCondition: "incomplete"`. Interrupted responses on Claude, SuperGrok, Codex and Antigravity subscriptions now also say whether the stream ended early or went silent.
