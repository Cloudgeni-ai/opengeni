---
"@opengeni/api-router": patch
---

A voice call on GPT-Live now starts in a chat that mentions one of the models' own marks, such as `<|endoftext|>`. The provider refuses the whole call when its text contains one, so the voice now gets it as `<| endoftext |>`. The chat itself is unchanged.
