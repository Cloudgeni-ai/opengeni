---
"@opengeni/contracts": minor
"@opengeni/decisions": minor
"@opengeni/sdk": minor
"@opengeni/api-router": minor
---

Decisions can be about pictures. `POST /v1/workspaces/:workspaceId/decisions` and `client.decide` take optional named `assets` (`{ type: "image", format: "jpeg" | "png", dataBase64 }`), referred to by writing the asset's name in `input` or a question. Each image may be up to 4 MiB and a request's images up to 12 MiB in total, decoded. The OpenAI and OpenRouter-shaped decision adapters (including Azure AI Foundry decision models) send them on; a decision model that cannot read images answers 400 `unsupported_parameter` with `param: "assets"` before any provider call. Usage settles exactly as before, with image input counted in input tokens, and HTTP adapters now also read `prompt_tokens`/`completion_tokens` when a host reports usage under those names.
