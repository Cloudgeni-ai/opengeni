---
"@opengeni/config": minor
---

Built-in models whose price has a long-context tier (GPT-6.3 Astra, GPT-6.2 Astra and Sol, GPT-6 Astra, Sol and Luna) now default to a 272,000-token context window, with 258,400 effective input and automatic compaction at 244,800. Chats compact before a request crosses OpenAI's 272K boundary, above which the whole request is billed at about 2×. A lower configured window is unchanged; a deployment that wants the full window can declare the model through a registry provider.
