---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/core": patch
"@opengeni/db": patch
---

Spending notices open where the credits went.

- "Spending is higher than usual", "Credits are running low" and "General credits are used up" now open the organization's usage view, not billing. Their inbox action reads "See usage", with Manage billing as a quiet second action, and their emails list "See usage" before "Manage billing". Notices about payments and top-ups still open billing.
- The usage view (`?section=insights&view=credits`) shows credits per day for 14 days against a usual day (the median of earlier days). A spike's link carries the instant it was noticed, so the view states the hour before it in the notice's own figure and lists that hour's top chats, people, models or agents, with links to the chats. Images, video, voice and search count in the figures and are named as an amount. Other people's private chats stay amounts only.
- Billing's Usage row opens the same view.
- New `GET /v1/billing/credit-spend` (billing:read): credits spent per UTC day, up to 31 days, and optionally in one hour, counted like the notices count them. `@opengeni/sdk` adds `getBillingCreditDailySpend`; `@opengeni/contracts` adds `BillingCreditDailySpend` and `BillingCreditDailySpendQuery` (at `@opengeni/contracts/billing-credit-spend`), and `billingCreditUsagePath` and `isBillingCreditUsageKind`. `@opengeni/react` adds `billingInboxUsagePath`. The notice's public `action` (label "Manage billing") is unchanged.
