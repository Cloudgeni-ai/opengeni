---
"@opengeni/worker-bundle": patch
---

A turn of a chat that runs an agent reaches its tool preparation a little sooner. Two database reads of tool-context preparation (the agents whose Can use rules apply to the chat, and whether the chat's history holds a tool-search router) used to run one after another, each waiting for the step before it. They now start together with the workspace, video and Skill metadata reads, after the native-link check, and are joined where each was read before, so the first failure, the events and their order, and the prepared tools are the same. This removes one or two sequential database transactions from the path between a turn's credentials and its `tools` phase for a chat that runs an agent, was started by another chat, belongs to a Slack agent, or carries an agent configuration. A chat with none of those is unchanged.
