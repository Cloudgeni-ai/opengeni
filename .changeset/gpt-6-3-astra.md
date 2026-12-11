---
"@opengeni/config": minor
"@opengeni/codex": minor
"@opengeni/deployment": patch
"@opengeni/react": patch
---

Add GPT-6.3 Astra (`gpt-6.3-astra`) as the default built-in public OpenAI model and the first built-in Codex subscription choice (`codex/gpt-6.3-astra`). GPT-6.2 Astra remains selectable. Configured defaults and database-managed catalog membership are not rewritten.

GPT-6.3 Astra supports Standard and Fast (2× Standard), not Ultrafast. Standard pricing is $8 input, $0.40 cached input, $10 for 30-minute cache writes and $40 output per million tokens; above 272,000 input tokens the whole request is priced at $16, $0.80, $20 and $60 respectively. Native audio and video input and Persistent mode are not added.
