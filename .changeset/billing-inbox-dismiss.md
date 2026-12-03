---
"@opengeni/sdk": minor
"@opengeni/react": minor
---

Billing notices in the inbox can be dismissed, and repeats of one notice show as one row. `dismissBillingCreditNotification(notificationId, { accountId })` calls the new `POST /v1/billing/notifications/:notificationId/dismiss`, which dismisses that notice and every earlier notice of the same kind for the signed-in person; dismissed notices leave `GET /v1/billing/notifications` and the inbox's `billingNotifications`, and a later repeat still arrives. In `@opengeni/react`, `groupBillingNotices` and `isBlockingBillingNotice` group an organization's notices by kind, `useInbox` returns `dismissBilling`, and the rail's attention count counts a row of repeats once (a failed top-up or used-up credits until dismissed). The web inbox lists what needs the person first, with failed top-ups and used-up credits at its top; other billing notices are compact rows below the agents' updates, read once shown, and open billing from the row.
