---
"@opengeni/api-router": patch
---

The realtime voice's instructions cover two cases it got wrong. When speech recognition turns the agent's name into a similar-sounding one, the voice now treats it as being addressed and just answers, instead of saying that isn't its name. A request that seems to reach beyond the conversation, such as passing feedback to the developers, is now explicitly passed on like any other: the voice never says it can't do something it passes on, and may say it is passing it on. Only the voice's own fixed instructions change; a call's instructions stay constant for that call.
