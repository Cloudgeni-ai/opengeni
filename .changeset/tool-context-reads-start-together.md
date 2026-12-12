---
"@opengeni/worker-bundle": patch
---

A turn reaches its tool preparation a little sooner. Three database reads of tool-context preparation (the agents whose Can use rules apply to the chat, whether the chat's history holds a tool-search router, and the initiating human used for attribution) used to run one after another, each waiting for the step before it. They now start together with the workspace, video and Skill metadata reads, after the native-link check, and are joined where each was read before, so the first failure, the events and their order, and the prepared tools are the same. This removes one to four sequential database transactions from the path between a turn's credentials and its `tools` phase: about 20 ms in the local benchmark with a 2 ms one-way database delay for a chat without an agent, and more for a chat that runs an agent.
