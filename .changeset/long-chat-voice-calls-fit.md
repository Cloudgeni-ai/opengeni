---
"@opengeni/api-router": patch
---

A voice call on GPT-Live, or on OpenAI's realtime models through the AI Gateway, now starts in a long chat too. The provider refuses instructions over 16,384 tokens, and a long chat together with a long agent definition could pass that, above all in languages with fewer characters per token than English. The text is now counted before it is sent, and when it is too long the oldest of the earlier conversation is left out. The agent definition always stays whole, and a call that already fitted by more than 128 tokens starts exactly as before.
