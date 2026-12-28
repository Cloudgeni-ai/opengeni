---
"@opengeni/config": patch
"@opengeni/core": patch
"@opengeni/runtime": patch
---

**Self-hosted installations that use only `OPENGENI_OPENROUTER_API_KEY` must add a model provider or list their own models.** Opengeni no longer includes the free OpenRouter model Nemotron 3 Ultra, and nothing replaces it, so the key alone offers no models. Opengeni still starts and logs what to do: for example, set `OPENGENI_OPENAI_API_KEY`, or list `:free` models as `openrouterModels` in `OPENGENI_MANAGED_MODELS_JSON`. If `OPENGENI_OPENAI_MODEL` names Nemotron, change it to a model you offer. Until then, scheduled tasks are refused with a clear reason. Chats and scheduled tasks that name Nemotron ask for another model and are never switched on their own. A workspace's own OpenRouter connection is unchanged. `DEFAULT_OPENROUTER_MODEL_ID` is deprecated but still exported.
