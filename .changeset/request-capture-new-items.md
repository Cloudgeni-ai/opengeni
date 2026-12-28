---
"@opengeni/runtime": patch
---

Recording a model request for the inspector parses and measures only the messages that are new since the request before it, so a long chat no longer copies its whole text several times per model call.
