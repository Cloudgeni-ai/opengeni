---
"@opengeni/api-router": minor
"@opengeni/contracts": patch
"@opengeni/db": patch
---

Agents can send Slack direct messages to people as the workspace bot: `slack_bot_prepare_message` accepts a person's user ID as `channelId`, refuses bots, deactivated people and people outside the bot's Slack workspace, opens the bot's direct message and posts through the same prepared-message ledger, so retries never double-post. New direct messages link back to the sending chat. New chats also get `slack_bot_list_users` by default, so they can find the person to message.
