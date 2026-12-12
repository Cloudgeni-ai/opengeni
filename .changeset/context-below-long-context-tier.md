---
"@opengeni/config": minor
---

Built-in GPT-6, GPT-6.2 and GPT-6.3 Astra on the direct OpenAI API now default to 272,000 context tokens, with 258,400 effective input and automatic compaction at 244,800. This reduces exposure to long-context pricing, at the cost of earlier summarization. Lower limits are respected. Other routes and model families are unchanged.
