---
"@opengeni/worker-bundle": patch
"@opengeni/config": patch
---

New sessions on the built-in OpenAI/Azure route can now reuse a prompt prefix that their workspace's other sessions already cached. For GPT-5.6 and later models (including GPT-6.x), the built-in route now sends `prompt_cache_key` as a one-way hash of the workspace id instead of the session id. OpenAI's prompt-caching guide says the key is not needed to optimize caching on those models and only separates cache accounting, so with a key per session every new session had to write its whole prompt to the cache again. Different workspaces keep different keys and the raw id is never sent. Older models, registry providers, Codex and Claude are unchanged, and so is everything the model sees. Set `OPENGENI_OPENAI_PROMPT_CACHE_KEY_SCOPE=session` to restore per-session keys.
