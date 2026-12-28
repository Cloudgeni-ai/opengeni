---
"@opengeni/runtime": minor
---

A model's response stream that closes without its final event is now treated like a dropped connection: the same turn tries again, with the same limit and the same pauses, instead of failing. `IncompleteChatCompletionError` and `INCOMPLETE_CHAT_COMPLETION_CODE` are now `IncompleteModelResponseError` and `INCOMPLETE_MODEL_RESPONSE_CODE`, because the Responses format uses them too; the code's value is unchanged.
