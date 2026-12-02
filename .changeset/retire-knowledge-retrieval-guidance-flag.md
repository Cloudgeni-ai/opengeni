---
"@opengeni/config": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

`OPENGENI_EXPERIMENT_KNOWLEDGE_RETRIEVAL_GUIDANCE` is retired. The Knowledge retrieval, correction and standing-preference guidance it switched on by default is now always part of the agent instructions, so the default prompt is unchanged. A deployment that still sets the variable keeps booting: the value is ignored and a one-time warning asks the operator to remove it, including when it is set to `false`.

`coreInstructions` and `composeAgentInstructions` in `@opengeni/runtime` no longer take an `experiments` parameter: they are now `coreInstructions(workspaceEnvironment, rig, session)` and `composeAgentInstructions(template, workspaceEnvironment, rig, session)`.
