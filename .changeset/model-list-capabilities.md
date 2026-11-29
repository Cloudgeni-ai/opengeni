---
"@opengeni/core": patch
---

`GET /v1/workspaces/:workspaceId/models` now gives each model its `capabilities`: `input_modalities` and whether `structured_output` (JSON-schema response format) is accepted, so a client can check at startup what a model takes.
