---
"@opengeni/config": patch
"@opengeni/runtime": patch
---

Claude models that don't support mid-conversation system messages no longer fail a turn after a background command result, a tool load or another runtime notice arrives. Before, Opengeni sent those notices as `role: "system"` messages to every Claude model. Claude Sonnet 4.6, Opus 4.6 and 4.7, Haiku 4.5 and Sonnet 5 reject that with HTTP 400 ("role 'system' is not supported on this model"), on Amazon Bedrock and the Claude API alike, and the chat then stayed broken. The model profile now says which models accept them (Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5, Opus 5 and Opus 4.8). Every other model, including models without a profile, gets those notices as user content where they arrived, after a fixed "Opengeni system message" lead-in, so the prompt cache keeps working. A chat that already failed this way recovers on its next turn.
