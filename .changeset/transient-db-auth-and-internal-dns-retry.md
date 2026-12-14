---
"@opengeni/network": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Two transient failures before the first model call no longer leave a message unanswered. A database login refused with 28P01 (invalid password, as during an app-role password rotation) now retries the turn with backoff instead of parking the session until someone acts or failing the turn. One failed lookup of the internal tools address (`OPENGENI_MCP_INTERNAL_URL`) is looked up again with a short bounded backoff instead of failing the turn; a persistent failure still fails as before. Both orchestrator engines get both fixes.
