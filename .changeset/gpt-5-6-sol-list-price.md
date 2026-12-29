---
"@opengeni/config": patch
---

**Self-hosted installations that charge credits at Opengeni's built-in prices will charge more for GPT-5.6 Sol after upgrading.** The built-in price now matches OpenAI's current list price. Per million tokens: input $5 (was $4), cached input $0.50 (was $0.40), cache writes $6.25 (was $5) and output $30 (was $20). Requests above 272K input tokens cost $10, $1, $12.50 and $45 (were $8, $0.80, $10 and $30). To charge your own price, set `OPENGENI_MODEL_PRICING_JSON`; prices you already set there don't change. GPT-5.6 Sol on Azure keeps its price. Cost estimates for GPT-5.6 Sol on a Codex subscription or your own OpenAI key rise too, but nothing is charged for them.
