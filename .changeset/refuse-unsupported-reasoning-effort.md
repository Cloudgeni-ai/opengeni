---
"@opengeni/config": minor
"@opengeni/core": minor
"@opengeni/runtime": patch
---

A reasoning effort the chosen model does not offer is now refused with a 422 that names the efforts it does offer, when a chat, message, model change, retry or schedule names it. Before, it was accepted and every turn failed. An effort saved earlier, or carried over to another model, is brought down to the nearest one the model offers, so those chats and schedules run again. `none`, `minimal` and models that fit the effort themselves work as before.
