---
"@opengeni/config": patch
"@opengeni/api-router": patch
---

The model catalog upsert stores `modelDefinitions` only when the catalog defines at least one model, so a catalog without definitions stays readable by releases before live definitions during a rolling deploy or after a rollback, and re-storing a catalog they wrote leaves its version unchanged. Retrying a workspace custom-model create with the same definition in a different key order now replays it instead of answering 409.
