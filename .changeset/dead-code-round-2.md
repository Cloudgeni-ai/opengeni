---
"@opengeni/runtime": patch
"@opengeni/react": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

Remove unused internal helpers. When Skills learning is off but workspace instructions can still be saved, the agent's standing-preference guidance now says "Review first saves the rule as pending" instead of "saves it". The worker and API images now check that their shared-library scan runs on every file, including a batch of one, and that it flags the Mesa GLX driver it is told to ignore.
