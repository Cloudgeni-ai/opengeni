---
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
---

An agent can have its own model and its own reasoning level. Its Settings page has a new **Model** section with both: choose either or both for the agent, or leave them on the workspace default as before. A reasoning level works without a model, so an agent can stay on the workspace default model and still have its own level. A chat started with the agent, a Slack chat with it and every run of its triggers use them when they name no model; a chat or an automation that names its own model keeps its own choice. Agents gain `model` and `reasoningEffort` (both null by default), and `createAgent` and `updateAgent` accept them. A model must be one the workspace offers; if the workspace later drops it, or whoever starts the chat can't run it, the workspace default is used instead. A level the model that runs doesn't offer comes down to the highest it offers.
