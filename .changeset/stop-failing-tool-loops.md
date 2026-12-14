---
"@opengeni/runtime": patch
"@opengeni/db": patch
---

Stop a turn whose tool calls keep failing. After 10 failed calls of one tool, or 20 failed tool calls in a row, with no successful call in between, the turn ends with a short notice naming the tool instead of letting the model keep trying. A polling tool's timeout or "still running" result never counts, and a retried attempt of the turn keeps the count. On a model the workspace brings itself, the notice suggests trying another model. An active goal pauses until the next message.
