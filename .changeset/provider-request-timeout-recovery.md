---
"@opengeni/worker-bundle": patch
---

A model request that hangs until its connection times out ("Request timed out.") now recovers the same turn after a short delay, like other provider connection failures, instead of failing the turn. This happened when a rate-limited Gemini request on Vertex never answered.
