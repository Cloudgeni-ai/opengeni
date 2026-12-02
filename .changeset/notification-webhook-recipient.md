---
"@opengeni/contracts": patch
---

Webhook `session.notification.posted` now names who a notification to the person the session works for is for: `data.recipientSubjectId` and `data.sender` carry that person (the turn's initiating human, or outside a turn the session's person), as the Opengeni inbox routes it. Notifications to another member, ones for nobody (`undeliveredReason`) and withdrawals are unchanged. The webhook event schema documents both fields.
