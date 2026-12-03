---
"@opengeni/sdk": minor
"@opengeni/react": minor
---

Billing notices in the inbox can be dismissed, and repeats of one notice show as one row. `dismissBillingCreditNotification(notificationId, { accountId })` calls the new `POST /v1/billing/notifications/:notificationId/dismiss`, which dismisses that notice and every earlier notice of the same kind for the signed-in person, plus the earlier failed top-up or used-up credits notices it resolved; dismissed notices leave `GET /v1/billing/notifications` and the inbox's `billingNotifications`, and a later repeat still arrives. In `@opengeni/react`, `groupBillingNotices`, `isBlockingBillingNotice` and `billingGroupNeedsYou` group an organization's notices by kind (a later top-up or balance resolves a blocking one), `useInbox` returns `dismissBilling`, and `inboxAttentionCount` counts a row of repeats once, and takes an optional predicate for which billing rows need the person. The web inbox lists what needs the person first, with unresolved failed top-ups and used-up credits the person can act on at its top; other billing notices are compact rows last, below replies, read once shown, and open billing from the row.
