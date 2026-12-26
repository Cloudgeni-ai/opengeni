---
"@opengeni/network": patch
"@opengeni/codex": patch
"@opengeni/runtime": patch
---

A chat that changes model is answered by the new model at once. OpenAI and Azure OpenAI requests share one WebSocket connection per chat, and the provider could keep answering with the model that connection started on for as long as it stayed open, while the usage was recorded and priced as the newly chosen model. A connection now carries requests for one model only.
