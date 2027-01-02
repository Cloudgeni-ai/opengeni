---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/api-router": minor
"@opengeni/runtime": patch
---

A person's own Slack direct messages can start their automations. The new source "Slack (your DMs)" (`kind: "slack_personal"`) is ready to use for anyone who connected their Slack account with access to direct messages, and has two events: `message.received` when someone else writes and `message.sent` when the person does. Only that person can see the source and its events, a message is stored only when it starts one of their automations, and conversations with the Opengeni bot are never included. An existing Slack app must subscribe to `message.im` and `message.mpim` on behalf of users, after this version is deployed (`docs/slack-bot.md`); a new app gets them from `bun run slack:manifest`.
