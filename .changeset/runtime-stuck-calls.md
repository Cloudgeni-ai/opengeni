---
"@opengeni/runtime": patch
---

Four calls no longer hang or fail for the wrong reason: a command whose background hand-off fails while its machine is offline ends and can be stopped; a web search whose provider stalls or drops while sending its answer moves on to the next provider; one abandoned call to a machine no longer fails the calls waiting beside it; and overlapping checks of a model route can no longer leave a call waiting.
