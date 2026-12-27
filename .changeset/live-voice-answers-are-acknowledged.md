---
"@opengeni/sdk": patch
---

In voice calls with GPT-Live, on OpenAI or Azure, an answer the voice provider refuses is now sent again instead of being lost, and an answer that arrives while the session is on standby waits until it resumes. An answer only counts as delivered when the provider has accepted it.
