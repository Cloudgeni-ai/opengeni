---
"@opengeni/config": patch
---

A model on an organization's own Vercel AI Gateway or OpenRouter connection that names a route the deployment has reviewed now takes that route's reviewed capabilities and context limits (image and file input, reasoning, structured output, prompt caching), as an organization Opper model already did. Before, such a model was declared text-only with a fixed 1M-token context window. Other models keep the conservative declaration.
