---
"@opengeni/api-router": minor
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A person's reply in the thread of a Slack direct message an agent sent as the workspace bot now reaches the chat that sent it, under that chat's usual Slack authority; only the person messaged can reply into it, and a refused reply says so in the thread. The bot-send approval card names the person being messaged. Agents can read a direct message only if their chat started there, or the thread of a direct message the chat sent, which `slack_bot_thread_replies` reads by the person's user ID.
