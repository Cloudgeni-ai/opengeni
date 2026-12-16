---
"@opengeni/runtime": patch
"@opengeni/db": patch
---

Stop a turn whose tool calls keep failing. After 10 model responses in a row with a failed call of one tool, or 20 with only failed calls, and no successful call in between, the turn ends with a short notice naming the tool instead of letting the model keep trying. A response with many parallel failing calls counts once, and one with any successful call resets the count, whatever order its calls finish in. Arguments `request_human_input` rejects count as failed calls. A polling tool's timeout or "still running" result never counts, and a retried attempt of the turn keeps the count. On a model the workspace brings itself, the notice suggests trying another model. An active goal keeps going on its paced continuations and pauses only after 3 stopped turns in a row.
