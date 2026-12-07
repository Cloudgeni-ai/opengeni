---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/runtime": minor
"@opengeni/db": minor
---

The organization identity and the workspace agent identity are retired. The Instructions page, workspace Agent defaults and organization settings no longer show their editors, and neither reaches a prompt: new chats take no identity from `settings.sessionAgentDefaults.identity`, and workspace governance no longer includes the company profile. A migration moves each workspace's existing identity text into its workspace instructions and clears the setting. A chat that started with an identity keeps its system prompt unchanged and gets a short note once. For chats with an agent configuration, the earlier-settings workspace `agentInstructions` persona now applies as it does for other chats: only while no workspace instructions are active. The agent tools `company_profile_propose` and `company_profile_confirm` are no longer offered. `sessionAgentDefaults.identity` stays accepted but is deprecated and ignored, and the company-profile REST routes and SDK methods are deprecated; set a distinct agent's identity per session or through Agents.
