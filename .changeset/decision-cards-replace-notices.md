---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/react": patch
"@opengeni/runtime": minor
"@opengeni/worker-bundle": minor
---

Where a workspace has decision cards on, a person's chats use them instead of notifications: requests no longer offer `notify_user` and `notification_withdraw`, and one line in the turn's notice tells the model once. A call to either still runs: news becomes an FYI card under the same key, while a time-sensitive notification or one to another member is sent as before. An FYI from a schedule's run takes the place of unread ones with the same key from its earlier runs. Sub-sessions, chats started by a key or a service, and agents without `decision_card` keep their notifications. Nothing changes while cards are off.
