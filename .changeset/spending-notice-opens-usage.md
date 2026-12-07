---
"@opengeni/contracts": patch
"@opengeni/react": patch
"@opengeni/core": patch
"@opengeni/db": patch
---

Spending notices open where the credits went.

- "Spending is higher than usual", "Credits are running low" and "General credits are used up" now open the organization's usage view, not billing. Their inbox action reads "See usage", and their emails list "See usage" before "Manage billing". Manage billing stays in the notice's menu. Notices about payments and top-ups still open billing.
- The usage view (`?section=insights&view=spend`) shows credits per day for 14 days. A spike's day is marked against a usual day, and its top chats, people, models or agents are listed, with links to the chats. Other people's private chats stay amounts only.
- Billing's Usage row opens the same view.
- `@opengeni/contracts` adds `billingCreditUsagePath` and `isBillingCreditUsageKind`. `@opengeni/react` adds `billingInboxUsagePath`. The notice's public `action` (label "Manage billing") is unchanged.
