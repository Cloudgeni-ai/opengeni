---
"@opengeni/api-router": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/react": patch
"@opengeni/worker-bundle": minor
---

Where a workspace has decision cards on, a person's chats use them instead of notifications: `notify_user` and `notification_withdraw` leave the tool list, and one line in the turn's notice tells the model once. Sub-sessions, chats started by a key or a service, and agents without `decision_card` keep their notifications. Nothing changes while cards are off.
