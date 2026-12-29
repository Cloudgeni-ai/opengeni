---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

A file edit the agent got wrong (its patch does not fit the file, the file is missing, or a new file already exists) counts as `rejected` in the sandbox operation metric instead of `failed`, so it no longer raises the sandbox failure alert. What the model reads is unchanged.
