---
"@opengeni/runtime": patch
---

Claude chats with many large pictures start each request sooner. A run now keeps the pictures it has already shrunk for its latest request, instead of shrinking them all again when other chats on the same worker fill the shared cache, and a first request shrinks up to four at a time. What is sent to the model is unchanged.
