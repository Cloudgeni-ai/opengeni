---
"@opengeni/runtime": patch
"@opengeni/observability": patch
---

A context checkpoint on Claude that takes more than five minutes to write is no longer cut off and started again. It is streamed like ordinary requests, so only a connection that goes silent ends it.
