---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/runtime": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

Personal instructions: each person has their own short instruction text in a workspace, under Knowledge > Instructions > Personal. Only they can read or change it (row-level security on their own subject; admins can't read it). It joins the workspace governance of the turns they start, and of the agents those chats start, after the workspace's rules, which win on conflict. When the agent learns a lasting preference such as "write me shorter", it saves it there with `instruction_policy_save` and target `"personal"`, following the Instructions learning mode: Automatic applies it with an Undo card in chat, Review first leaves an Apply/Dismiss card, Off saves nothing. New SDK methods `getPersonalInstructions`, `savePersonalInstructions`, `listPersonalInstructionHistory`, `getPersonalInstructionChange` and `decidePersonalInstructionChange` back the tab and the card. Existing personal preference Skills are unchanged; a person can ask the agent to move one.

Instruction edits no longer rewrite a running chat's prompt. A chat now pins the workspace agent identity and earlier-settings workspace instructions its system prompt was built with; an edit reaches it as a short note appended before its next message, and new chats use the new text. Prompt caching of running chats survives instruction changes.
